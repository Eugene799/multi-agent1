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

type Authorized =
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      user: SessionUser;
      credentials: { token: string; accountId: string };
    };

/** Publishing reaches Cloudflare with the server's token, so both verbs need a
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
  if (!credentials.configured || !credentials.accountId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: credentials.configured
            ? 'CLOUDFLARE_ACCOUNT_ID is not configured in the project settings.'
            : 'CLOUDFLARE_API_TOKEN is not configured in the project settings.',
          code: 'missing_credentials',
        },
        { status: 503 }
      ),
    };
  }
  return {
    ok: true,
    user,
    credentials: { token: credentials.token, accountId: credentials.accountId },
  };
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

  const listed = await listBuildPreviews(auth.credentials);
  if (!listed.ok) {
    return NextResponse.json(
      { error: listed.detail, code: 'cloudflare_list_failed' },
      { status: 502 }
    );
  }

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

  const workers = listed.workers.filter((name) => owned.has(name));
  return NextResponse.json({
    workers,
    detail: `Found ${workers.length} preview Worker(s) owned by this workspace.`,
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

  let domainDetach: { detached: number; failed: number; note: string };
  try {
    domainDetach = await detachCustomDomainsForProjects(
      auth.user.workspaceId,
      projectIds,
      auth.credentials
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

  const result = await deleteBuildPreview(name, auth.credentials);
  if (!result.deleted) {
    return NextResponse.json(
      { error: result.detail, code: 'cloudflare_delete_failed' },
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
  try {
    const released = await releaseRemovedProjectDomains(
      auth.user.workspaceId,
      projectIds,
      auth.credentials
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
  let retirementNote = '';
  try {
    const states = await listWorkspaceProjectStates(auth.user.workspaceId);
    const deletedIds = states
      .filter((state) => state.deleted && projectIds.includes(state.id))
      .map((state) => state.id);
    if (deletedIds.length > 0) {
      const retired = await retireDeletedProjectProduction({
        workspaceId: auth.user.workspaceId,
        projectIds: deletedIds,
        credentials: auth.credentials,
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

  const listed = await listBuildPreviewScripts(auth.credentials);
  if (!listed.ok) {
    return NextResponse.json(
      { error: listed.detail, code: 'cloudflare_list_failed' },
      { status: 502 }
    );
  }

  const deletedProjectIds = new Set(
    projects.filter((project) => project.deleted).map((project) => project.id)
  );
  const ownedByWorker = previewProjectsByWorker(projects.map((project) => project.id));

  const targets = selectPreviewSweep({
    owned: new Set(ownedByWorker.keys()),
    live: new Set(
      projects
        .filter((project) => !project.deleted)
        .map((project) => previewWorkerName(project.id))
    ),
    scripts: listed.scripts,
    maxAgeDays,
    now: Date.now(),
  });

  const deleted: string[] = [];
  const failed: string[] = [];
  for (const name of targets) {
    const projectIds = ownedByWorker.get(name) ?? [];
    let domainDetach: { detached: number; failed: number; note: string };
    try {
      domainDetach = await detachCustomDomainsForProjects(
        auth.user.workspaceId,
        projectIds,
        auth.credentials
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
    const result = await deleteBuildPreview(name, auth.credentials);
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
    try {
      const released = await releaseRemovedProjectDomains(
        auth.user.workspaceId,
        projectIds,
        auth.credentials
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
    let retirementNote = '';
    const retiredIds = projectIds.filter((projectId) =>
      deletedProjectIds.has(projectId)
    );
    if (retiredIds.length > 0) {
      try {
        const retired = await retireDeletedProjectProduction({
          workspaceId: auth.user.workspaceId,
          projectIds: retiredIds,
          credentials: auth.credentials,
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

  return NextResponse.json({ deleted, failed, maxAgeDays });
}
