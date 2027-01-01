import { NextResponse } from 'next/server';
import type { BuildProject, DeploymentRecord } from '@/lib/forgepilot/types';
import {
  CLOUDFLARE_WORKER_NAME,
  resolveCloudflareCredentials,
  verifyCloudflareToken,
  verifyCloudflareTokenCached,
} from '@/lib/forgepilot/deploy-credentials';
import {
  deployFingerprint,
  listBuildPreviewScripts,
  previewWorkerName,
  publishBuildPreview,
} from '@/lib/forgepilot/deploy-publish';
import {
  PREVIEW_MAX_AGE_DAYS,
  previewCeiling,
} from '@/lib/forgepilot/preview-sweep';
import { describeRuntimeClasses, describeStyleGaps } from '@/lib/forgepilot/preview-build';
import {
  loadBillingConfig,
  previewLimitForWorkspace,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import { evaluatePreviewGate } from '@/lib/forgepilot/engine';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  claimProjectDeploy,
  getProjectById,
  listWorkspaceProjectStates,
  recordAudit,
  recordDeployment,
  releaseProjectDeployLease,
  rememberProjectDeployResult,
  type DeployClaim,
} from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';
import { hasApprovedClientReview } from '@/lib/forgepilot/client-review';
import { dispatchVerifyRun } from '@/lib/forgepilot/verify-dispatch';
import { resolveAppOrigin } from '@/lib/forgepilot/account-email';
import {
  getComposioEnvironment,
  resolveComposioApiKey,
  resolveComposioAuthConfig,
} from '@/lib/forgepilot/composio';
import {
  inspectComposioCloudflareConnection,
  listCloudflareWorkersThroughComposio,
  listComposioCloudflareAccounts,
  resolveComposioCloudflareConnection,
  type CloudflareComposioAccount,
  type ComposioCloudflareConnection,
} from '@/lib/forgepilot/composio-cloudflare';

/**
 * Persists the record the route itself just produced and audits it. The client
 * only mirrors what comes back, so a tampered tab cannot invent a deployment
 * the badge would then trust. A failed write is logged and reported, never
 * silently dropped, because the publish has already happened.
 */
async function persistOutcome(
  workspaceId: string,
  userId: string,
  projectId: string | null,
  record: DeploymentRecord
): Promise<{ persisted: boolean; warning?: string }> {
  if (!projectId) return { persisted: false };
  try {
    const updated = await recordDeployment(workspaceId, projectId, record);
    if (!updated) return { persisted: false };
    await recordAudit(
      workspaceId,
      userId,
      `deploy.${record.status}`,
      `${record.environment} publish of ${projectId}: ${record.notes}`
    );
    return { persisted: true };
  } catch (error) {
    logError('deploy.record_write_failed', error, { workspaceId, userId, projectId });
    return {
      persisted: false,
      warning:
        'The publish outcome could not be saved to the deployment ledger; reload before relying on it.',
    };
  }
}

export interface DeploymentCheckStatus {
  provider: 'Cloudflare Workers';
  cloudflareConfigured: boolean;
  cloudflareAccountId: string;
  workerName: string;
  ollamaConfigured: boolean;
  maxConcurrency: number;
  fastBuildTargetSeconds: number;
  /** Read-only token-verify result; null while credentials are incomplete. */
  cloudflareTokenVerified: boolean | null;
  cloudflareTokenDetail: string;
  /** Status of the signed-in member's own Cloudflare connection through Composio. */
  composio: {
    configured: boolean;
    cloudflareAuthConfigured: boolean;
    connected: boolean;
    connectionId: string | null;
    accounts: CloudflareComposioAccount[];
    detail: string;
  };
}

async function readComposioDeploymentStatus(user: {
  workspaceId: string;
  userId: string;
} | null): Promise<DeploymentCheckStatus['composio']> {
  const env = await getComposioEnvironment();
  const configured = Boolean(resolveComposioApiKey(env));
  const cloudflareAuthConfigured = Boolean(resolveComposioAuthConfig('cloudflare', env));
  const empty = {
    configured,
    cloudflareAuthConfigured,
    connected: false,
    connectionId: null,
    accounts: [] as CloudflareComposioAccount[],
  };
  if (!user) {
    return {
      ...empty,
      detail: 'Sign in to check your Cloudflare connection through Composio.',
    };
  }
  if (!configured) {
    return {
      ...empty,
      detail:
        'Composio is not configured on the server. Add COMPOSIO_API_KEY to enable Cloudflare deployment through Composio.',
    };
  }
  const resolved = await resolveComposioCloudflareConnection({
    workspaceId: user.workspaceId,
    userId: user.userId,
    env,
  });
  if (!resolved.ok) {
    return { ...empty, detail: resolved.detail };
  }
  let accounts: CloudflareComposioAccount[] = [];
  let detail = 'Connected Cloudflare account is ready.';
  try {
    // The status path checks the token permissions on every Deployment page
    // load, so a read-only token shows its missing permission before a publish.
    const inspected = await inspectComposioCloudflareConnection({
      connection: resolved.connection,
    });
    accounts = inspected.accounts;
    detail = inspected.detail;
  } catch (error) {
    detail =
      error instanceof Error
        ? error.message
        : 'Could not read Cloudflare accounts through Composio.';
  }
  return {
    ...empty,
    connected: true,
    connectionId: resolved.connection.connectedAccountId,
    accounts,
    detail,
  };
}

export async function GET(request: Request) {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  const cloudflare = resolveCloudflareCredentials();
  const ollamaKey = (process.env.OLLAMA_API_KEY || '').trim();
  const maxConcurrency = Number(process.env.FORGEPILOT_MAX_CONCURRENCY || 6);
  const fastBuildTargetSeconds = Number(
    process.env.FORGEPILOT_FAST_BUILD_TARGET_SECONDS || 180
  );

  // Proving the stored token with Cloudflare's read-only token-verify endpoint
  // lets the Deployment screen report a rejection before any publish attempt.
  // Nothing is uploaded here, it only runs for a signed-in member, and a short
  // cache keeps repeated mounts from each issuing a live call.
  const verification =
    user && cloudflare.configured && cloudflare.accountId
      ? await verifyCloudflareTokenCached(
          cloudflare.token,
          cloudflare.accountId
        )
      : null;

  const composio = await readComposioDeploymentStatus(
    user ? { workspaceId: user.workspaceId, userId: user.id } : null
  );

  const status: DeploymentCheckStatus = {
    provider: 'Cloudflare Workers',
    composio,
    cloudflareConfigured: cloudflare.configured,
    cloudflareAccountId: cloudflare.accountId,
    workerName: CLOUDFLARE_WORKER_NAME,
    ollamaConfigured: Boolean(
      ollamaKey && ollamaKey !== 'MY_OLLAMA_API_KEY'
    ),
    maxConcurrency,
    fastBuildTargetSeconds,
    cloudflareTokenVerified: verification ? verification.verified : null,
    cloudflareTokenDetail: verification
      ? verification.detail
      : !user
        ? 'Sign in to check the stored Cloudflare token.'
        : cloudflare.configured
          ? 'CLOUDFLARE_ACCOUNT_ID is not configured in the project settings, so the stored token cannot be verified.'
          : 'CLOUDFLARE_API_TOKEN is not configured in the project settings, so no verification has run.',
  };

  return NextResponse.json(status);
}

export async function POST(request: Request) {
  // Publishing reaches Cloudflare with the server's token, so only a member of
  // the project's workspace may ask for it.
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to deploy a build.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      {
        error: 'This account has read-only access to the workspace.',
        code: 'forbidden',
      },
      { status: 403 }
    );
  }

  try {
    const body = (await request.json()) as {
      // Only the id is read from the request; posted checks are never trusted.
      project?: { id?: string };
      userAuthorized?: boolean;
      gitRepoUrl?: string;
      target?: unknown;
      cloudflareAccountId?: unknown;
    };

    const projectId =
      typeof body.project?.id === 'string' ? body.project.id.trim() : '';
    const userAuthorized = Boolean(body.userAuthorized);
    const gitRepoUrl =
      typeof body.gitRepoUrl === 'string' ? body.gitRepoUrl.trim() : '';
    const repoNote = gitRepoUrl ? ` (${gitRepoUrl})` : '';
    const provider = 'Cloudflare Workers' as const;
    const isPlatformAdmin = user.isAdmin === true;
    const requestedTarget =
      body.target === undefined || body.target === null || body.target === ''
        ? null
        : body.target;
    if (
      requestedTarget !== null &&
      requestedTarget !== 'platform' &&
      requestedTarget !== 'composio'
    ) {
      return NextResponse.json(
        {
          deployed: false,
          code: 'invalid_target',
          error: 'Deployment target must be "platform" or "composio".',
        },
        { status: 400 }
      );
    }
    // Platform owner Cloudflare credentials are never used for other members.
    // A non-admin caller deploys to their own connected Cloudflare account
    // through Composio; an explicit platform request is refused.
    const target: 'platform' | 'composio' =
      requestedTarget ?? (isPlatformAdmin ? 'platform' : 'composio');
    if (target === 'platform' && !isPlatformAdmin) {
      return NextResponse.json(
        {
          deployed: false,
          code: 'platform_target_forbidden',
          error:
            'Platform Cloudflare deployments are available only to the platform owner account. Use Connect Cloudflare or Reconnect Cloudflare on the Deployment page to deploy through Composio.',
        },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const requestedCloudflareAccountId =
      typeof body.cloudflareAccountId === 'string'
        ? body.cloudflareAccountId.trim()
        : '';

    if (!userAuthorized) {
      const blockedRecord: DeploymentRecord = {
        id: `dep-${Date.now()}`,
        environment: 'production',
        provider,
        status: 'awaiting-authorization',
        timestamp: new Date().toISOString(),
        userAuthorized: false,
        credentialsConfigured: false,
        notes:
          'Production deployment blocked: Explicit user authorization checkbox was not confirmed.',
      };
      const saved = await persistOutcome(
        user.workspaceId,
        user.id,
        projectId || null,
        blockedRecord
      );
      return NextResponse.json({
        deployed: false,
        record: blockedRecord,
        persisted: saved.persisted,
        message: saved.warning
          ? `${blockedRecord.notes} ${saved.warning}`
          : blockedRecord.notes,
      });
    }

    if (!projectId) {
      return NextResponse.json(
        {
          deployed: false,
          error:
            'A saved project id is required; posted verification checks are not accepted.',
        },
        { status: 400 }
      );
    }

    let project: BuildProject | null;
    try {
      project = await getProjectById(projectId, user.workspaceId);
    } catch (error) {
      logError('deploy.project_lookup_failed', error);
      return NextResponse.json(
        {
          deployed: false,
          error:
            'Could not read the saved project. Confirm DATABASE_URL on the server, then retry.',
        },
        { status: 503 }
      );
    }

    if (!project) {
      return NextResponse.json(
        {
          deployed: false,
          error: `No saved project matches id "${projectId}" in this workspace. Save the project before deploying.`,
        },
        { status: 404 }
      );
    }

    const gate = evaluatePreviewGate(project.checks, {
      files: project.files,
      sandbox: project.sandboxVerification,
    });
    if (!gate.open) {
      return NextResponse.json(
        {
          deployed: false,
          error: gate.reason,
          code: 'verification_checks_failed',
          blockingChecks: gate.blockingChecks,
        },
        { status: 409 }
      );
    }

    // Publishing waits for the client to approve this exact build through an
    // active review link. The fingerprint covers the checkpoint version, name
    // and every file, so an edit needs a fresh approval.
    let clientApproved: boolean;
    try {
      clientApproved = await hasApprovedClientReview(
        user.workspaceId,
        project.id,
        deployFingerprint(project)
      );
    } catch (error) {
      logError('deploy.review_approval_check_failed', error, {
        workspaceId: user.workspaceId,
        projectId: project.id,
      });
      return NextResponse.json(
        {
          deployed: false,
          code: 'review_approval_unavailable',
          error:
            'Could not check client approval for this build, so nothing was published. Retry once the database is reachable.',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (!clientApproved) {
      return NextResponse.json(
        {
          deployed: false,
          code: 'client_approval_required',
          error:
            'Client approval is required before publishing this build. Create a review link and wait for the client to approve this exact build.',
        },
        { status: 409, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // Cloudflare caps the account's Workers, so one workspace must not fill the
    // cap and leave every other workspace unable to publish. The plan sets the
    // ceiling; the count is a plain check of Cloudflare's list, and a refusal
    // names when a sweep could free a slot instead of promising an immediate
    // retry. This check runs before any provider credentials are resolved, so
    // a workspace without a plan never contacts Cloudflare or Composio.
    let previewLimit: number;
    let testModeBlocked = false;
    let platformOrigin: string | undefined;
    try {
      const { config, env } = await loadBillingConfig();
      platformOrigin = resolveAppOrigin(request.url, env);
      testModeBlocked = testBillingBlockedForRequest(config, request.url);
      previewLimit = await previewLimitForWorkspace(user.workspaceId, env, {
        config,
        testModeBlocked,
        env,
      });
    } catch (error) {
      logError('deploy.preview_plan_failed', error, {
        workspaceId: user.workspaceId,
      });
      return NextResponse.json(
        {
          deployed: false,
          code: 'preview_ownership_unavailable',
          error:
            'Could not read this workspace\'s plan, so nothing was published. Retry once the database is reachable.',
        },
        { status: 503 }
      );
    }
    if (previewLimit <= 0) {
      return NextResponse.json(
        {
          deployed: false,
          code: 'plan_required',
          error: testModeBlocked
            ? 'Paid plans are off while the live site uses a Stripe test key. Set a live Stripe key before publishing live previews.'
            : 'This workspace has no active plan. Choose a plan in Settings before publishing live previews.',
        },
        { status: 402, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // Resolve the deployment account: the platform owner's Cloudflare
    // credentials for the platform target, or the member's own connected
    // Cloudflare account through Composio.
    let credentials: { token: string; accountId: string } = { token: '', accountId: '' };
    let connectionDetail = '';
    let composioConnection: ComposioCloudflareConnection | null = null;

    if (target === 'composio') {
      const composioEnv = await getComposioEnvironment();
      const apiKey = resolveComposioApiKey(composioEnv);
      if (!apiKey) {
        const record: DeploymentRecord = {
          id: `dep-${Date.now()}`,
          environment: 'preview',
          provider,
          status: 'blocked-missing-credentials',
          timestamp: new Date().toISOString(),
          userAuthorized: true,
          credentialsConfigured: false,
          notes: `User authorized publishing the verified build${repoNote} to their Cloudflare account through Composio, awaiting COMPOSIO_API_KEY in the project settings.`,
        };
        const saved = await persistOutcome(user.workspaceId, user.id, project.id, record);
        return NextResponse.json(
          {
            deployed: false,
            code: 'composio_not_configured',
            error: record.notes,
            record,
            persisted: saved.persisted,
            message: saved.warning ? `${record.notes} ${saved.warning}` : record.notes,
          },
          { status: 503 }
        );
      }
      const resolved = await resolveComposioCloudflareConnection({
        workspaceId: user.workspaceId,
        userId: user.id,
        env: composioEnv,
      });
      if (!resolved.ok) {
        const record: DeploymentRecord = {
          id: `dep-${Date.now()}`,
          environment: 'preview',
          provider,
          status: resolved.code === 'connection_error' ? 'failed' : 'blocked-missing-credentials',
          timestamp: new Date().toISOString(),
          userAuthorized: true,
          credentialsConfigured: false,
          notes: `${resolved.detail} Nothing was published.`,
        };
        const saved = await persistOutcome(user.workspaceId, user.id, project.id, record);
        return NextResponse.json(
          {
            deployed: false,
            code: resolved.code === 'connection_error' ? 'composio_unavailable' : resolved.code,
            error: record.notes,
            record,
            persisted: saved.persisted,
            message: saved.warning ? `${record.notes} ${saved.warning}` : record.notes,
          },
          { status: resolved.code === 'connection_error' ? 502 : resolved.code === 'not_connected' ? 409 : 503 }
        );
      }
      let accounts: CloudflareComposioAccount[];
      try {
        accounts = await listComposioCloudflareAccounts({ connection: resolved.connection });
      } catch (error) {
        const detail =
          error instanceof Error
            ? error.message
            : 'Could not read Cloudflare accounts through Composio.';
        const record: DeploymentRecord = {
          id: `dep-${Date.now()}`,
          environment: 'preview',
          provider,
          status: 'failed',
          timestamp: new Date().toISOString(),
          userAuthorized: true,
          credentialsConfigured: true,
          notes: `${detail} Nothing was published.`,
        };
        const saved = await persistOutcome(user.workspaceId, user.id, project.id, record);
        return NextResponse.json(
          {
            deployed: false,
            code: 'cloudflare_list_failed',
            error: record.notes,
            record,
            persisted: saved.persisted,
            message: saved.warning ? `${record.notes} ${saved.warning}` : record.notes,
          },
          { status: 502 }
        );
      }
      if (accounts.length === 0) {
        const record: DeploymentRecord = {
          id: `dep-${Date.now()}`,
          environment: 'preview',
          provider,
          status: 'blocked-missing-credentials',
          timestamp: new Date().toISOString(),
          userAuthorized: true,
          credentialsConfigured: true,
          notes:
            'The connected Cloudflare account did not return any Cloudflare accounts to deploy to. Click Reconnect Cloudflare on the Deployment page and retry; nothing was published.',
        };
        const saved = await persistOutcome(user.workspaceId, user.id, project.id, record);
        return NextResponse.json(
          {
            deployed: false,
            code: 'cloudflare_account_unavailable',
            error: record.notes,
            record,
            persisted: saved.persisted,
            message: saved.warning ? `${record.notes} ${saved.warning}` : record.notes,
          },
          { status: 409 }
        );
      }
      let account = accounts[0];
      if (requestedCloudflareAccountId) {
        const selected = accounts.find(
          (candidate) => candidate.id === requestedCloudflareAccountId
        );
        if (!selected) {
          return NextResponse.json(
            {
              deployed: false,
              code: 'cloudflare_account_invalid',
              error:
                'The selected Cloudflare account is not available to this connection. Refresh the Deployment page and choose an account again.',
            },
            { status: 400 }
          );
        }
        account = selected;
      }
      composioConnection = resolved.connection;
      credentials = { token: '', accountId: account.id };
      connectionDetail = `Composio connected Cloudflare account "${account.name}" (${account.id}) accepted the request.`;
    } else {
      const platformCredentials = resolveCloudflareCredentials();

      if (!platformCredentials.configured || !platformCredentials.accountId) {
        const missingCredsRecord: DeploymentRecord = {
          id: `dep-${Date.now()}`,
          environment: 'preview',
          provider,
          status: 'blocked-missing-credentials',
          timestamp: new Date().toISOString(),
          userAuthorized: true,
          credentialsConfigured: platformCredentials.configured,
          notes: platformCredentials.configured
            ? `User authorized publishing the verified build${repoNote} to Cloudflare Workers, awaiting CLOUDFLARE_ACCOUNT_ID in the project settings.`
            : `User authorized publishing the verified build${repoNote} to Cloudflare Workers, awaiting CLOUDFLARE_API_TOKEN in the project settings.`,
        };
        const saved = await persistOutcome(
          user.workspaceId,
          user.id,
          project.id,
          missingCredsRecord
        );
        return NextResponse.json({
          deployed: false,
          record: missingCredsRecord,
          persisted: saved.persisted,
          message: saved.warning
            ? `${missingCredsRecord.notes} ${saved.warning}`
            : missingCredsRecord.notes,
        });
      }

      const verification = await verifyCloudflareToken(
        platformCredentials.token,
        platformCredentials.accountId
      );

      if (!verification.verified) {
        const failedRecord: DeploymentRecord = {
          id: `dep-${Date.now()}`,
          environment: 'preview',
          provider,
          status: 'failed',
          timestamp: new Date().toISOString(),
          userAuthorized: true,
          credentialsConfigured: true,
          notes: `${verification.detail}. Set a valid CLOUDFLARE_API_TOKEN in the project settings and retry; nothing was published.`,
        };
        const saved = await persistOutcome(
          user.workspaceId,
          user.id,
          project.id,
          failedRecord
        );
        return NextResponse.json({
          deployed: false,
          record: failedRecord,
          persisted: saved.persisted,
          message: saved.warning
            ? `${failedRecord.notes} ${saved.warning}`
            : failedRecord.notes,
        });
      }
      credentials = {
        token: platformCredentials.token,
        accountId: platformCredentials.accountId,
      };
      connectionDetail = verification.detail;
    }

    if (previewLimit > 0) {
      let owned: Set<string>;
      try {
        const projects = await listWorkspaceProjectStates(user.workspaceId);
        owned = new Set(
          projects.map((saved) => previewWorkerName(saved.id))
        );
      } catch (error) {
        logError('deploy.preview_ownership_failed', error, {
          workspaceId: user.workspaceId,
        });
        return NextResponse.json(
          {
            deployed: false,
            code: 'preview_ownership_unavailable',
            error:
              'Could not count this workspace\'s previews, so nothing was published. Retry once the database is reachable.',
          },
          { status: 503 }
        );
      }

      const listed =
        target === 'composio' && composioConnection
          ? await listCloudflareWorkersThroughComposio({
              connection: composioConnection,
              accountId: credentials.accountId,
            })
          : await listBuildPreviewScripts(credentials);
      if (!listed.ok) {
        return NextResponse.json(
          {
            deployed: false,
            code: 'cloudflare_list_failed',
            error: `${listed.detail} The workspace preview count could not be read, so nothing was published.`,
          },
          { status: 502 }
        );
      }

      const quota = previewCeiling({
        scripts: listed.scripts,
        owned,
        limit: previewLimit,
        maxAgeDays: PREVIEW_MAX_AGE_DAYS,
        now: Date.now(),
      });

      if (!quota.allowed) {
        return NextResponse.json(
          {
            deployed: false,
            code: 'preview_limit_reached',
            error: `This workspace already keeps ${quota.used} of ${quota.limit} preview Workers. Delete an old preview, or sweep the stale ones, before publishing another. The workspace owner can raise this limit with a paid plan in Settings.`,
            retryAfterSeconds: quota.retryAfterSeconds,
            used: quota.used,
            limit: quota.limit,
          },
          {
            status: 429,
            headers: { 'retry-after': String(quota.retryAfterSeconds) },
          }
        );
      }
    }

    // One publish per build at a time. A double-click or a second tab would
    // otherwise upload the same Worker twice and write two records for one
    // checkpoint, so the request takes a per-project lease first.
    const owner = crypto.randomUUID();
    // The fingerprint, not just the checkpoint number, identifies the publish:
    // an edited build kept at the same version must still reach Cloudflare.
    // The target is part of the claim key, so a platform publish never replays
    // as a publish to a user's own connected Cloudflare account.
    const buildKey = deployFingerprint(project);
    const claimKey =
      target === 'composio'
        ? `composio:${composioConnection?.connectedAccountId ?? ''}:${credentials.accountId}:${buildKey}`
        : buildKey;
    let claim: DeployClaim;
    try {
      claim = await claimProjectDeploy(
        user.workspaceId,
        project.id,
        claimKey,
        owner
      );
    } catch (error) {
      logError('deploy.lease_claim_failed', error, {
        workspaceId: user.workspaceId,
        projectId: project.id,
      });
      return NextResponse.json(
        {
          deployed: false,
          code: 'deploy_lock_unavailable',
          error:
            'Could not lock this build for publishing, so nothing was uploaded. Retry once the database is reachable.',
        },
        { status: 503 }
      );
    }

    if (claim.kind === 'busy') {
      return NextResponse.json(
        {
          deployed: false,
          code: 'deploy_in_progress',
          error: `A publish of this build is already running. Retry in ${claim.retryAfterSeconds}s.`,
          retryAfterSeconds: claim.retryAfterSeconds,
        },
        {
          status: 409,
          headers: { 'retry-after': String(claim.retryAfterSeconds) },
        }
      );
    }

    if (claim.kind === 'replay') {
      return NextResponse.json({
        deployed: true,
        record: claim.record,
        persisted: true,
        replayed: true,
        liveUrl: claim.record.url,
        message: `${claim.record.notes} This checkpoint was published moments ago, so the request reused that result instead of uploading the Worker again.`,
      });
    }

    try {
      // The gate can change while the lease is being claimed, so check the
      // active approval again immediately before any upload starts.
      let stillApproved: boolean;
      try {
        stillApproved = await hasApprovedClientReview(
          user.workspaceId,
          project.id,
          buildKey
        );
      } catch (error) {
        logError('deploy.review_approval_recheck_failed', error, {
          workspaceId: user.workspaceId,
          projectId: project.id,
        });
        return NextResponse.json(
          {
            deployed: false,
            code: 'review_approval_unavailable',
            error:
              'Could not confirm client approval for this build, so nothing was published. Retry once the database is reachable.',
          },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (!stillApproved) {
        return NextResponse.json(
          {
            deployed: false,
            code: 'client_approval_required',
            error:
              'Client approval is no longer active for this build, so nothing was published. Share a review link and wait for the client to approve again.',
          },
          { status: 409, headers: { 'Cache-Control': 'no-store' } }
        );
      }

      // The verification gate above opened, so the built checkpoint is
      // published as its own Worker, never over the platform's Worker.
      const preview = await publishBuildPreview(
        project,
        credentials,
        fetch,
        target === 'composio' && composioConnection
          ? {
              composioCloudflare: {
                apiKey: composioConnection.apiKey,
                userId: composioConnection.userId,
                connectedAccountId: composioConnection.connectedAccountId,
                accountId: credentials.accountId,
                toolkit: composioConnection.toolkit,
              },
              platformOrigin,
            }
          : {}
      );

      // A model-generated page can use classes the preview's fixed stylesheet
      // does not define, and can choose a class at runtime, so the record says
      // what will look plain and why.
      const styleNote = [
        describeStyleGaps(preview.styleGaps ?? []),
        describeRuntimeClasses(preview.runtimeClassNames ?? []),
      ]
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .join(' ');
      // The note is a sentence, so it starts after a space and never runs into
      // the sentence before it.
      const styleTail = styleNote ? ` ${styleNote}` : '';

      // A deployed record means the URL answered with the app, not just that
      // Cloudflare accepted an upload: an upload with a dead or broken URL is
      // recorded as a failure.
      const appVerified =
        preview.published && preview.verification?.verified === true;
      // The upload happened but only a check from outside this Worker can read
      // the preview, so the record waits for one instead of calling it failed.
      const appPending =
        preview.published && preview.verification?.pending === true;

      const previewRecord: DeploymentRecord = {
        id: `dep-${Date.now()}`,
        environment: 'preview',
        provider,
        status: appVerified ? 'deployed' : appPending ? 'pending' : 'failed',
        url: preview.published ? preview.url : undefined,
        verifiedAt: appVerified ? preview.verification?.verifiedAt : undefined,
        timestamp: new Date().toISOString(),
        userAuthorized: true,
        credentialsConfigured: true,
        ...(preview.postPublishCheck ? { postPublishCheck: preview.postPublishCheck } : {}),
        ...(preview.databaseChanges ? { databaseChanges: preview.databaseChanges } : {}),
        notes: appVerified
          ? `${connectionDetail} Checkpoint v${project.checkpointVersion} (${project.files.length} files) is live on the Worker "${preview.workerName}" behind the verification gate. ${preview.detail}${styleTail}`
          : appPending
            ? `${connectionDetail} Checkpoint v${project.checkpointVersion} (${project.files.length} files) is on the Worker "${preview.workerName}".${preview.apiDetail ?? ''} ${preview.verification?.detail ?? 'The published URL was not read.'} Only a check from outside this Worker can confirm the page.${styleTail}`
            : preview.published
              ? `${connectionDetail} The build reached Cloudflare, but it is not a working preview: ${preview.verification?.detail ?? 'the published URL was not verified.'} ${preview.detail}${styleTail}`
              : `${connectionDetail} ${preview.detail}${styleTail}`,
      };

      const saved = await persistOutcome(
        user.workspaceId,
        user.id,
        project.id,
        previewRecord
      );

      if (appPending) {
        // Only a runner outside Cloudflare can read the preview, so ask for a
        // run now instead of leaving the publish pending until the 15-minute
        // cron. A refused or skipped dispatch never fails the publish.
        await dispatchVerifyRun(user.workspaceId, [project.id]).catch(() => undefined);
      }

      if (appVerified) {
        // Recorded before the reply, so a second click that lands right after
        // this one replays the result instead of publishing again. A failed or
        // pending attempt stays retryable.
        try {
          await rememberProjectDeployResult(
            user.workspaceId,
            project.id,
            claimKey,
            previewRecord
          );
        } catch (error) {
          logError('deploy.replay_marker_failed', error, {
            workspaceId: user.workspaceId,
            projectId: project.id,
          });
        }
      }

      return NextResponse.json({
        deployed: appVerified,
        record: previewRecord,
        persisted: saved.persisted,
        liveUrl: previewRecord.url,
        message: saved.warning
          ? `${previewRecord.notes} ${saved.warning}`
          : previewRecord.notes,
      });
    } finally {
      await releaseProjectDeployLease(user.workspaceId, project.id, owner).catch(
        (error: unknown) =>
          logError('deploy.lease_release_failed', error, {
            workspaceId: user.workspaceId,
            projectId: project.id,
          })
      );
    }
  } catch {
    return NextResponse.json(
      {
        deployed: false,
        error: 'Deployment route encountered an unexpected error.',
      },
      { status: 500 }
    );
  }
}
