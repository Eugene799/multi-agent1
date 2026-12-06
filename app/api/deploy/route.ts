import { NextResponse } from 'next/server';
import type { BuildProject, DeploymentRecord } from '@/lib/forgepilot/types';
import {
  CLOUDFLARE_WORKER_NAME,
  resolveCloudflareCredentials,
  verifyCloudflareToken,
  verifyCloudflareTokenCached,
} from '@/lib/forgepilot/deploy-credentials';
import { publishBuildPreview } from '@/lib/forgepilot/deploy-publish';
import { evaluateVerificationGate } from '@/lib/forgepilot/engine';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  getProjectById,
  recordAudit,
  recordDeployment,
} from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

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

  const status: DeploymentCheckStatus = {
    provider: 'Cloudflare Workers',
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
    };

    const projectId =
      typeof body.project?.id === 'string' ? body.project.id.trim() : '';
    const userAuthorized = Boolean(body.userAuthorized);
    const gitRepoUrl =
      body.gitRepoUrl ||
      `https://github.com/organization/${projectId || 'forgepilot-app'}.git`;
    const provider = 'Cloudflare Workers' as const;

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

    const gate = evaluateVerificationGate(project.checks);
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

    const credentials = resolveCloudflareCredentials();

    if (!credentials.configured || !credentials.accountId) {
      const missingCredsRecord: DeploymentRecord = {
        id: `dep-${Date.now()}`,
        environment: 'preview',
        provider,
        status: 'blocked-missing-credentials',
        timestamp: new Date().toISOString(),
        userAuthorized: true,
        credentialsConfigured: credentials.configured,
        notes: credentials.configured
          ? `User authorized publishing the verified build (${gitRepoUrl}) to Cloudflare Workers, awaiting CLOUDFLARE_ACCOUNT_ID in the project settings.`
          : `User authorized publishing the verified build (${gitRepoUrl}) to Cloudflare Workers, awaiting CLOUDFLARE_API_TOKEN in the project settings.`,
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
      credentials.token,
      credentials.accountId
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

    // The verification gate above opened, so the finished build is published
    // as its own Worker: its checkpoint file tree is the site, never the
    // platform's own Worker.
    const preview = await publishBuildPreview(project, {
      token: credentials.token,
      accountId: credentials.accountId,
    });

    const previewRecord: DeploymentRecord = {
      id: `dep-${Date.now()}`,
      environment: 'preview',
      provider,
      status: preview.published ? 'deployed' : 'failed',
      url: preview.url,
      timestamp: new Date().toISOString(),
      userAuthorized: true,
      credentialsConfigured: true,
      notes: preview.published
        ? `${verification.detail} Checkpoint v${project.checkpointVersion} (${project.files.length} files) is live on the Worker "${preview.workerName}" behind the verification gate. ${preview.detail}`
        : `${verification.detail} ${preview.detail}`,
    };

    const saved = await persistOutcome(
      user.workspaceId,
      user.id,
      project.id,
      previewRecord
    );

    return NextResponse.json({
      deployed: preview.published,
      record: previewRecord,
      persisted: saved.persisted,
      liveUrl: previewRecord.url,
      message: saved.warning
        ? `${previewRecord.notes} ${saved.warning}`
        : previewRecord.notes,
    });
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
