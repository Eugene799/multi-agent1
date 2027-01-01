import { NextResponse } from 'next/server';

import { transaction } from '@/lib/forgepilot/db';
import { refundBuildCreditForFailedProjectInTransaction } from '@/lib/forgepilot/credits';
import { logError } from '@/lib/forgepilot/logger';
import {
  sandboxCheckRows,
  withSandboxVerification,
  type SandboxCommandResult,
  type SandboxFullStackResult,
  type SandboxRunResult,
} from '@/lib/forgepilot/sandbox-verify';
import { readPlatformState, writePlatformStateInTransaction } from '@/lib/forgepilot/store';
import { verifyAuth, verifyWorkspace } from '@/lib/forgepilot/verify-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function denied(request: Request) {
  const auth = verifyAuth(request);
  if (auth === 'missing') {
    return NextResponse.json(
      {
        error:
          'Set FORGEPILOT_VERIFY_TOKEN as a Worker secret so the CI runner can save results.',
        code: 'verify_token_missing',
      },
      { status: 503 }
    );
  }
  if (auth === 'denied') {
    return NextResponse.json({ error: 'Not authorized.', code: 'unauthorized' }, { status: 401 });
  }
  return null;
}

function isCommand(value: unknown): value is SandboxCommandResult {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.ok === 'boolean' &&
    typeof record.durationMs === 'number' &&
    typeof record.output === 'string'
  );
}

function isFullStack(value: unknown): value is SandboxFullStackResult {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return isCommand(record.migrations) && isCommand(record.api);
}

/** One build's files, so the runner can write them into its sandbox. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const noAccess = denied(request);
  if (noAccess) return noAccess;

  const { id } = await context.params;
  try {
    const state = await readPlatformState(verifyWorkspace(request));
    const project = state.projects.find((entry) => entry.id === id);
    if (!project) {
      return NextResponse.json({ error: 'No such build.', code: 'not_found' }, { status: 404 });
    }
    return NextResponse.json(
      {
        project: {
          id: project.id,
          name: project.name,
          files: project.files,
          checks: project.checks,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    logError('verify.read_failed', error, { projectId: id });
    return NextResponse.json({ error: 'Could not read the build.' }, { status: 503 });
  }
}

/** The real tsc and build results for one build, saved with their files' hash. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const noAccess = denied(request);
  if (noAccess) return noAccess;

  const { id } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'The body must be JSON.' }, { status: 400 });
  }
  const record = (body ?? {}) as Record<string, unknown>;
  if (!isCommand(record.tsc) || !isCommand(record.build)) {
    return NextResponse.json(
      { error: 'Send tsc and build, each with ok, durationMs and output.' },
      { status: 400 }
    );
  }
  if (record.install !== undefined && !isCommand(record.install)) {
    return NextResponse.json(
      { error: 'Send install with ok, durationMs and output.' },
      { status: 400 }
    );
  }
  if (record.tests !== undefined && !isCommand(record.tests)) {
    return NextResponse.json(
      { error: 'Send tests with ok, durationMs and output.' },
      { status: 400 }
    );
  }
  if (record.fullStack !== undefined && !isFullStack(record.fullStack)) {
    return NextResponse.json(
      {
        error:
          'Send fullStack with migrations and api, each with ok, durationMs and output.',
      },
      { status: 400 }
    );
  }

  try {
    const workspaceId = verifyWorkspace(request);
    const state = await readPlatformState(workspaceId);
    const project = state.projects.find((entry) => entry.id === id);
    if (!project) {
      return NextResponse.json({ error: 'No such build.', code: 'not_found' }, { status: 404 });
    }

    const run: SandboxRunResult = {
      ...(record.install !== undefined ? { install: record.install } : {}),
      tsc: record.tsc,
      build: record.build,
      ...(record.tests !== undefined ? { tests: record.tests } : {}),
      ...(record.fullStack !== undefined ? { fullStack: record.fullStack } : {}),
    };
    const updated = withSandboxVerification(project, sandboxCheckRows(run));
    const becameFailed = project.status !== 'failed' && updated.status === 'failed';
    await transaction(async (tx) => {
      if (becameFailed && project.generationSource === 'model') {
        // The refund and the failed status commit together. A retry after a
        // failure sees no unrefunded charge and never refunds twice.
        await refundBuildCreditForFailedProjectInTransaction(tx, workspaceId, project.id);
      }
      await writePlatformStateInTransaction(tx, workspaceId, {
        agents: state.agents,
        projects: state.projects.map((entry) => (entry.id === id ? updated : entry)),
        concurrencyLimit: state.concurrencyLimit,
        retentionDays: state.retentionDays,
      });
    });

    const rows = updated.sandboxVerification?.rows ?? [];
    return NextResponse.json({
      saved: true,
      fingerprint: updated.sandboxVerification?.fingerprint,
      status: updated.status,
      elapsedSeconds: updated.elapsedSeconds,
      elapsedSource: updated.elapsedSource,
      rows: rows.map((row) => ({ id: row.id, status: row.status, details: row.details })),
    });
  } catch (error) {
    logError('verify.save_failed', error, { projectId: id });
    return NextResponse.json({ error: 'Could not save the result.' }, { status: 503 });
  }
}
