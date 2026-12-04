import { NextResponse } from 'next/server';
import type { BuildProject, DeploymentRecord } from '@/lib/forgepilot/types';
import {
  CLOUDFLARE_WORKER_NAME,
  resolveCloudflareCredentials,
  verifyCloudflareToken,
} from '@/lib/forgepilot/deploy-credentials';
import { evaluateVerificationGate } from '@/lib/forgepilot/engine';
import { getProjectById } from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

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
      return NextResponse.json({
        deployed: false,
        record: blockedRecord,
        message: blockedRecord.notes,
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
      project = await getProjectById(projectId);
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
          error: `No saved project matches id "${projectId}". Save the project before deploying.`,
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
      return NextResponse.json({
        deployed: false,
        record: missingCredsRecord,
        message: missingCredsRecord.notes,
      });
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
        ? `${verification.detail}. Checkpoint v${project.checkpointVersion} (${project.files.length} files) is staged for the Cloudflare Worker "${CLOUDFLARE_WORKER_NAME}". Release with the OpenNext build and the deploy approval flow; this request does not create a deployment by itself.`
        : `${verification.detail}. Set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID) in the Worker secrets and retry.`,
    };

    return NextResponse.json({
      deployed: false,
      record: handoffRecord,
      message: handoffRecord.notes,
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
