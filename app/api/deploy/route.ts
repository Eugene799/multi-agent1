import { NextResponse } from 'next/server';
import type { DeploymentRecord } from '@/lib/forgepilot/types';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { readPlatformState, recordDeployment } from '@/lib/forgepilot/store';
import {
  CLOUDFLARE_WORKER_NAME,
  resolveCloudflareCredentials,
  verifyCloudflareToken,
} from '@/lib/forgepilot/deploy-credentials';

export interface DeploymentCheckStatus {
  provider: 'Cloudflare Workers';
  cloudflareConfigured: boolean;
  cloudflareAccountId: string;
  workerName: string;
  ollamaConfigured: boolean;
  maxConcurrency: number;
  fastBuildTargetSeconds: number;
}

export async function GET() {
  const cloudflare = resolveCloudflareCredentials();
  const ollamaKey = (process.env.OLLAMA_API_KEY || '').trim();
  const maxConcurrency = Number(process.env.FORGEPILOT_MAX_CONCURRENCY || 6);
  const fastBuildTargetSeconds = Number(
    process.env.FORGEPILOT_FAST_BUILD_TARGET_SECONDS || 180
  );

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
  };

  return NextResponse.json(status);
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      projectId?: string;
      userAuthorized?: boolean;
      gitRepoUrl?: string;
    };
    const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
    if (!user) {
      return NextResponse.json({ deployed: false, message: 'Sign in before staging a production release.' }, { status: 401 });
    }
    if (!canWrite(user.role)) {
      return NextResponse.json({ deployed: false, message: 'Read-only workspace members cannot stage production releases.' }, { status: 403 });
    }
    const project = (await readPlatformState(user.workspaceId)).projects.find(
      (candidate) => candidate.id === body.projectId
    );
    if (!project) {
      return NextResponse.json({ deployed: false, message: 'The selected saved project was not found in this workspace.' }, { status: 404 });
    }
    const userAuthorized = Boolean(body.userAuthorized);
    const gitRepoUrl =
      body.gitRepoUrl ||
      `https://github.com/organization/${project.id}.git`;
    const provider = 'Cloudflare Workers' as const;
    const respondWithRecord = async (record: DeploymentRecord, status = 200) => {
      await recordDeployment(user.workspaceId, user.id, project.id, record);
      return NextResponse.json({ deployed: false, record, message: record.notes }, { status });
    };

    const passedChecks = project.checks.filter(
      (check) => check.status === 'passed' || check.status === 'repaired'
    ).length;
    if (project.checks.length === 0 || passedChecks !== project.checks.length) {
      const blockedRecord: DeploymentRecord = {
        id: `dep-${Date.now()}`,
        environment: 'production',
        provider,
        status: 'failed',
        timestamp: new Date().toISOString(),
        userAuthorized,
        credentialsConfigured: false,
        notes: `Production staging blocked: ${passedChecks}/${project.checks.length} saved verification checks passed. Resolve all checks and save the project before retrying.`,
      };
      return respondWithRecord(blockedRecord, 409);
    }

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
      return respondWithRecord(blockedRecord);
    }

    const credentials = resolveCloudflareCredentials();

    if (!credentials.configured) {
      const missingCredsRecord: DeploymentRecord = {
        id: `dep-${Date.now()}`,
        environment: 'production',
        provider,
        status: 'blocked-missing-credentials',
        timestamp: new Date().toISOString(),
        userAuthorized: true,
        credentialsConfigured: false,
        notes: `User authorized production promotion (${gitRepoUrl}) to Cloudflare Workers, awaiting server-side CLOUDFLARE_API_TOKEN.`,
      };
      return respondWithRecord(missingCredsRecord);
    }

    const verification = await verifyCloudflareToken(
      credentials.token,
      credentials.accountId
    );

    const handoffRecord: DeploymentRecord = {
      id: `dep-${Date.now()}`,
      environment: 'production',
      provider,
      status: verification.verified ? 'ready-for-preview' : 'failed',
      timestamp: new Date().toISOString(),
      userAuthorized: true,
      credentialsConfigured: verification.verified,
      notes: verification.verified
        ? `${verification.detail}. Checkpoint v${project?.checkpointVersion ?? 1} (${project?.files.length ?? 0} files) is staged for the Cloudflare Worker "${CLOUDFLARE_WORKER_NAME}". Release with the OpenNext build and the deploy approval flow; this request does not create a deployment by itself.`
        : `${verification.detail}. Set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID) in the Worker secrets and retry.`,
    };

    return respondWithRecord(handoffRecord);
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
