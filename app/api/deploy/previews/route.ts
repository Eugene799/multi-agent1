import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  type SessionUser,
} from '@/lib/forgepilot/auth';
import {
  detachCustomDomainsForProjects,
  releaseRemovedProjectDomains,
} from '@/lib/forgepilot/custom-domain';
import { resolveCloudflareCredentials } from '@/lib/forgepilot/deploy-credentials';
import {
  deleteBuildPreview,
  isPreviewWorkerName,
  listBuildPreviews,
  listBuildPreviewScripts,
  previewWorkerName,
} from '@/lib/forgepilot/deploy-publish';
import {
  listWorkspaceProjectIds,
  listWorkspaceProjectStates,
  recordAudit,
} from '@/lib/forgepilot/store';
import { dropPublishedSchema } from '@/lib/forgepilot/published-db';
import {
  hasActiveProductionRelease,
  retireDeletedProjectProduction,
} from '@/lib/forgepilot/production-releases';
import {
  PREVIEW_MAX_AGE_DAYS,
  selectPreviewSweep,
} from '@/lib/forgepilot/preview-sweep';
import { logError } from '@/lib/forgepilot/logger';
import { getComposioEnvironment } from '@/lib/forgepilot/composio';
import {
  deleteCloudflareWorkerThroughComposio,
  listCloudflareWorkersThroughComposio,
  listComposioCloudflareAccounts,
  resolveComposioCloudflareConnection,
  type ComposioCloudflareConnection,
} from '@/lib/forgepilot/composio-cloudflare';

interface PreviewTarget {
  kind: 'platform' | 'composio';
  label: string;
  credentials: { token: string; accountId: string };
  connection?: ComposioCloudflareConnection;
}

type Authorized =
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      user: SessionUser;
      targets: PreviewTarget[];
      platformCredentials: { token: string; accountId: string } | null;
    };

/** Publishing reaches Cloudflare with the server's token (platform target) or
 * the member's connected account (Composio target), so both verbs need a
 * signed-in member of the workspace that may write. */
async function authorize(request: Request): Promise<Authorized> {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Sign in to manage published previews.', code: 'unauthenticated' },
        { status: 401 }
      ),
    };
  }
  if (!canWrite(user.role)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'This account has read-only access to the workspace.',
          code: 'forbidden',
        },
        { status: 403 }
      ),
    };
  }
  const credentials = resolveCloudflareCredentials();
  const targets: PreviewTarget[] = [];
  let platformCredentials: { token: string; accountId: string } | null = null;
  if (credentials.configured && credentials.accountId) {
    platformCredentials = { token: credentials.token, accountId: credentials.accountId };
    targets.push({
      kind: 'platform',
      label: 'Platform Cloudflare account',
      credentials: platformCredentials,
    });
  }
  let composioDetail = '';
  const env = await getComposioEnvironment();
  const resolved = await resolveComposioCloudflareConnection({
    workspaceId: user.workspaceId,
    userId: user.id,
    env,
  });
  if (resolved.ok) {
    try {
      const accounts = await listComposioCloudflareAccounts({
        connection: resolved.connection,
      });
      for (const account of accounts) {
        targets.push({
          kind: 'composio',
          label: `Cloudflare account ${account.name}`,
          credentials: { token: '', accountId: account.id },
          connection: resolved.connection,
        });
      }
    } catch (error) {
      composioDetail =
        error instanceof Error
          ? error.message
          : 'Could not read Cloudflare accounts through Composio.';
    }
  } else if (targets.length === 0) {
    composioDetail = resolved.detail;
  }
  if (targets.length === 0) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            !credentials.configured
              ? 'CLOUDFLARE_API_TOKEN is not configured in the project settings.'
              : !credentials.accountId
                ? 'CLOUDFLARE_ACCOUNT_ID is not configured in the project settings.'
                : composioDetail ||
                  'No Cloudflare deployment account is available. Use Connect Cloudflare or Reconnect Cloudflare on the Deployment page, or configure platform credentials.',
          code: 'missing_credentials',
        },
        { status: 503 }
      ),
    };
  }
  return { ok: true, user, targets, platformCredentials };
}

async function listTargetPreviews(target: PreviewTarget) {
  if (target.kind === 'composio' && target.connection) {
    const listed = await listCloudflareWorkersThroughComposio({
      connection: target.connection,
      accountId: target.credentials.accountId,
    });
    return {
      ok: listed.ok,
      workers: listed.scripts.map((script) => script.name),
      detail: listed.detail,
    };
  }
  return listBuildPreviews(target.credentials);
}

async function deleteTargetPreview(target: PreviewTarget, workerName: string) {
  if (target.kind === 'composio' && target.connection) {
    return deleteCloudflareWorkerThroughComposio({
      connection: target.connection,
      accountId: target.credentials.accountId,
      workerName,
    });
  }
  return deleteBuildPreview(workerName, target.credentials);
}

/** Groups project ids under the preview Worker name each publishes to. */
function previewProjectsByWorker(projectIds: string[]): Map<string, string[]> {
  const owned = new Map<string, string[]>();
  for (const projectId of projectIds) {
    const name = previewWorkerName(projectId);
    const ids = owned.get(name);
    if (ids) ids.push(projectId);
    else owned.set(name, [projectId]);
  }
  return owned;
}

/**
 * The preview Worker names this workspace owns, mapped back to every project
 * that publishes under that name. Cloudflare lists the whole account and the
 * name prefix is shared by every workspace, so only saved workspace projects
 * can own a preview and its database schema.
 */
async function ownedPreviewProjects(
  workspaceId: string
): Promise<Map<string, string[]>> {
  return previewProjectsByWorker(await listWorkspaceProjectIds(workspaceId));
}

/** Drops each project's published schema and returns the note to append. */
async function dropPreviewSchemas(
  projectIds: string[],
  context: { workspaceId: string; workerName: string; source: 'delete' | 'sweep' }
): Promise<string> {
  let dropped = false;
  let failed = false;
  let kept = false;
  for (const projectId of projectIds) {
    // A preview and the production release share one published schema. Removing
    // a preview must not drop tables that a live production release serves.
    let activeRelease: boolean | null;
    try {
      activeRelease = await hasActiveProductionRelease(
        context.workspaceId,
        projectId
      );
    } catch (error) {
      logError('deploy.preview_release_check_failed', error, {
        ...context,
        projectId,
      });
      activeRelease = null;
    }
    if (activeRelease === true) {
      kept = true;
      continue;
    }
    if (activeRelease === null) {
      // Never drop data when the active-release check could not be read.
      failed = true;
      continue;
    }
    try {
      if ((await dropPublishedSchema(projectId)).dropped) dropped = true;
    } catch (error) {
      failed = true;
      logError('deploy.preview_schema_drop_failed', error, {
        ...context,
        projectId,
      });
    }
  }
  const parts: string[] = [];
  if (failed) parts.push(' The published database schema could not be removed.');
  if (dropped) parts.push(' The published database schema was removed.');
  if (kept) {
    parts.push(
      ' The published database schema was kept because this app has an active production release.'
    );
  }
  return parts.join('');
}

export async function GET(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return auth.response;

  let owned: Map<string, string[]>;
  try {
    owned = await ownedPreviewProjects(auth.user.workspaceId);
  } catch (error) {
    logError('deploy.preview_ownership_failed', error, {
      workspaceId: auth.user.workspaceId,
    });
    return NextResponse.json(
      {
        error:
          'Could not read this workspace\'s projects, so its previews cannot be listed. Retry once the database is reachable.',
        code: 'preview_ownership_unavailable',
      },
      { status: 503 }
    );
  }

  const workerNames = new Set<string>();
  const failures: string[] = [];
  let listedAny = false;
  for (const target of auth.targets) {
    const listed = await listTargetPreviews(target);
    if (!listed.ok) {
      failures.push(listed.detail);
      continue;
    }
    listedAny = true;
    for (const name of listed.workers) {
      if (owned.has(name)) workerNames.add(name);
    }
  }
  if (!listedAny) {
    return NextResponse.json(
      { error: failures[0] || 'Cloudflare previews could not be listed.', code: 'cloudflare_list_failed' },
      { status: 502 }
    );
  }
  const workers = [...workerNames];
  const tail = failures.length > 0 ? ` Some accounts could not be read: ${failures.join(' ')}` : '';
  return NextResponse.json({
    workers,
    detail: `Found ${workers.length} preview Worker(s) owned by this workspace.${tail}`,
  });
}

export async function DELETE(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return auth.response;

  const body = (await request.json().catch(() => null)) as {
    workerName?: unknown;
  } | null;
  const name = typeof body?.workerName === 'string' ? body.workerName.trim() : '';

  // The name is the whole gate: only a Worker this platform published may be
  // deleted, so a caller error never reaches Cloudflare.
  if (!isPreviewWorkerName(name)) {
    return NextResponse.json(
      {
        error: `"${name}" is not a preview Worker this platform published.`,
        code: 'not_a_preview_worker',
      },
      { status: 400 }
    );
  }

  // A preview belongs to the workspace whose project published it. Another
  // workspace's preview is reported as absent, so this route reveals nothing
  // about Workers the caller does not own.
  let owned: Map<string, string[]>;
  try {
    owned = await ownedPreviewProjects(auth.user.workspaceId);
  } catch (error) {
    logError('deploy.preview_ownership_failed', error, {
      workspaceId: auth.user.workspaceId,
    });
    return NextResponse.json(
      {
        error:
          'Could not read this workspace\'s projects, so nothing was deleted.',
        code: 'preview_ownership_unavailable',
      },
      { status: 503 }
    );
  }
  const projectIds = owned.get(name);
  if (!projectIds) {
    return NextResponse.json(
      {
        error: `No project in this workspace published the preview "${name}".`,
        code: 'preview_not_found',
      },
      { status: 404 }
    );
  }

  let domainDetach = { detached: 0, failed: 0, note: '' };
  if (auth.platformCredentials) {
    try {
      domainDetach = await detachCustomDomainsForProjects(
        auth.user.workspaceId,
        projectIds,
        auth.platformCredentials
      );
    } catch (error) {
      logError('deploy.domain_detach_failed', error, {
        workspaceId: auth.user.workspaceId,
        workerName: name,
      });
      return NextResponse.json(
        {
          error:
            "Could not read this app's custom web addresses, so the preview was not deleted.",
          code: 'domain_detach_failed',
        },
        { status: 503 }
      );
    }
    if (domainDetach.failed > 0) {
      return NextResponse.json(
        {
          error: `${domainDetach.note} The preview was not deleted. Check the web addresses and retry.`,
          code: 'domain_detach_failed',
        },
        { status: 502 }
      );
    }
  }

  // The same Worker name can exist in the platform account and in a member's
  // connected Cloudflare account. With more than one available target, list
  // first and delete from every target that has this preview; a single target
  // keeps the direct DELETE for the common path.
  let targetsToDelete = auth.targets;
  let lastDeleteFailure = '';
  if (auth.targets.length > 1) {
    targetsToDelete = [];
    for (const target of auth.targets) {
      const listed = await listTargetPreviews(target);
      if (!listed.ok) {
        lastDeleteFailure = listed.detail;
        continue;
      }
      if (listed.workers.includes(name)) targetsToDelete.push(target);
    }
  }
  let result: { deleted: boolean; detail: string } | null = null;
  if (targetsToDelete.length > 0) {
    const deletedDetails: string[] = [];
    let failedDetail = '';
    for (const target of targetsToDelete) {
      const attempt = await deleteTargetPreview(target, name);
      if (attempt.deleted) deletedDetails.push(attempt.detail);
      else failedDetail = attempt.detail;
    }
    if (deletedDetails.length === targetsToDelete.length) {
      result = { deleted: true, detail: deletedDetails.join(' ') };
    } else {
      lastDeleteFailure = failedDetail || 'One Cloudflare account could not delete the preview.';
    }
  }
  if (!result || !result.deleted) {
    return NextResponse.json(
      { error: lastDeleteFailure || `The preview "${name}" could not be deleted.`, code: 'cloudflare_delete_failed' },
      { status: 502 }
    );
  }

  // The Worker is gone, so remove its schema and saved addresses even if the
  // audit write fails.
  const schemaNote = await dropPreviewSchemas(projectIds, {
    workspaceId: auth.user.workspaceId,
    workerName: name,
    source: 'delete',
  });
  let domainReleaseNote = '';
  if (auth.platformCredentials) {
    try {
      const released = await releaseRemovedProjectDomains(
        auth.user.workspaceId,
        projectIds,
        auth.platformCredentials
      );
      domainReleaseNote = released.note;
    } catch (error) {
      logError('deploy.domain_release_failed', error, {
        workspaceId: auth.user.workspaceId,
        workerName: name,
        source: 'delete',
      });
      domainReleaseNote =
        ' Saved custom web addresses could not be cleaned up after the preview was deleted.';
    }
  }
  let retirementNote = '';
  if (auth.platformCredentials) {
    try {
      const states = await listWorkspaceProjectStates(auth.user.workspaceId);
      const deletedIds = states
        .filter((state) => state.deleted && projectIds.includes(state.id))
        .map((state) => state.id);
      if (deletedIds.length > 0) {
        const retired = await retireDeletedProjectProduction({
          workspaceId: auth.user.workspaceId,
          projectIds: deletedIds,
          credentials: auth.platformCredentials,
        });
        retirementNote = retired.note ? ` ${retired.note}` : '';
      }
    } catch (error) {
      logError('deploy.preview_removed_app_cleanup_failed', error, {
        workspaceId: auth.user.workspaceId,
        workerName: name,
        source: 'delete',
      });
      retirementNote = ' Production cleanup for the removed app could not run.';
    }
  }
  const message = `${result.detail}${domainDetach.note}${domainReleaseNote}${schemaNote}${retirementNote}`;

  // The delete already happened at Cloudflare, so a failed audit cannot be
  // retried away: report it rather than presenting the delete as clean.
  let auditRecorded = true;
  try {
    await recordAudit(
      auth.user.workspaceId,
      auth.user.id,
      'deploy.preview_deleted',
      message
    );
  } catch (error) {
    auditRecorded = false;
    logError('deploy.preview_delete_audit_failed', error, {
      workspaceId: auth.user.workspaceId,
    });
  }

  return NextResponse.json({
    deleted: true,
    workerName: name,
    message,
    auditRecorded,
  });
}

/**
 * Sweeps this workspace's preview Workers whose project was deleted or whose
 * last publish is older than the limit. It uses the same ownership mapping as
 * list and delete, so it never reaches another workspace's Workers.
 */
export async function POST(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return auth.response;

  const maxAgeDays = Number(
    process.env.FORGEPILOT_PREVIEW_MAX_AGE_DAYS || PREVIEW_MAX_AGE_DAYS
  );

  let projects: Array<{ id: string; deleted: boolean }>;
  try {
    projects = await listWorkspaceProjectStates(auth.user.workspaceId);
  } catch (error) {
    logError('deploy.preview_ownership_failed', error, {
      workspaceId: auth.user.workspaceId,
    });
    return NextResponse.json(
      {
        error: "Could not read this workspace's projects, so nothing was swept.",
        code: 'preview_ownership_unavailable',
      },
      { status: 503 }
    );
  }

  const deletedProjectIds = new Set(
    projects.filter((project) => project.deleted).map((project) => project.id)
  );
  const ownedByWorker = previewProjectsByWorker(projects.map((project) => project.id));
  const liveWorkers = new Set(
    projects
      .filter((project) => !project.deleted)
      .map((project) => previewWorkerName(project.id))
  );

  const deleted: string[] = [];
  const failed: string[] = [];
  const listFailures: string[] = [];

  for (const target of auth.targets) {
    const listed =
      target.kind === 'composio' && target.connection
        ? await listCloudflareWorkersThroughComposio({
            connection: target.connection,
            accountId: target.credentials.accountId,
          })
        : await listBuildPreviewScripts(target.credentials);
    if (!listed.ok) {
      listFailures.push(listed.detail);
      continue;
    }

    const sweepTargets = selectPreviewSweep({
      owned: new Set(ownedByWorker.keys()),
      live: liveWorkers,
      scripts: listed.scripts,
      maxAgeDays,
      now: Date.now(),
    });

    for (const name of sweepTargets) {
      const projectIds = ownedByWorker.get(name) ?? [];
      let domainDetach = { detached: 0, failed: 0, note: '' };
      if (auth.platformCredentials) {
        try {
          domainDetach = await detachCustomDomainsForProjects(
            auth.user.workspaceId,
            projectIds,
            auth.platformCredentials
          );
        } catch (error) {
          logError('deploy.domain_detach_failed', error, {
            workspaceId: auth.user.workspaceId,
            workerName: name,
          });
          failed.push(name);
          continue;
        }
        if (domainDetach.failed > 0) {
          failed.push(name);
          continue;
        }
      }
      const result = await deleteTargetPreview(target, name);
      if (!result.deleted) {
        failed.push(name);
        continue;
      }
      deleted.push(name);
      const schemaNote = await dropPreviewSchemas(projectIds, {
        workspaceId: auth.user.workspaceId,
        workerName: name,
        source: 'sweep',
      });
      let domainReleaseNote = '';
      if (auth.platformCredentials) {
        try {
          const released = await releaseRemovedProjectDomains(
            auth.user.workspaceId,
            projectIds,
            auth.platformCredentials
          );
          domainReleaseNote = released.note;
        } catch (error) {
          logError('deploy.domain_release_failed', error, {
            workspaceId: auth.user.workspaceId,
            workerName: name,
            source: 'sweep',
          });
          domainReleaseNote =
            ' Saved custom web addresses could not be cleaned up after the preview was swept.';
        }
      }
      let retirementNote = '';
      const retiredIds = projectIds.filter((projectId) =>
        deletedProjectIds.has(projectId)
      );
      if (retiredIds.length > 0 && auth.platformCredentials) {
        try {
          const retired = await retireDeletedProjectProduction({
            workspaceId: auth.user.workspaceId,
            projectIds: retiredIds,
            credentials: auth.platformCredentials,
          });
          retirementNote = retired.note ? ` ${retired.note}` : '';
        } catch (error) {
          logError('deploy.preview_removed_app_cleanup_failed', error, {
            workspaceId: auth.user.workspaceId,
            workerName: name,
            source: 'sweep',
          });
          retirementNote = ' Production cleanup for the removed app could not run.';
        }
      }
      const auditDetail = `${result.detail}${domainDetach.note}${domainReleaseNote}${schemaNote}${retirementNote}`;
      // Each delete already happened at Cloudflare, so a failed audit is logged
      // and reported instead of stopping the rest of the sweep.
      try {
        await recordAudit(
          auth.user.workspaceId,
          auth.user.id,
          'deploy.preview_swept',
          auditDetail
        );
      } catch (error) {
        logError('deploy.preview_sweep_audit_failed', error, {
          workspaceId: auth.user.workspaceId,
          workerName: name,
        });
      }
    }
  }

  if (deleted.length === 0 && failed.length === 0 && listFailures.length > 0) {
    return NextResponse.json(
      { error: listFailures[0], code: 'cloudflare_list_failed' },
      { status: 502 }
    );
  }

  return NextResponse.json({ deleted, failed, maxAgeDays });
}
