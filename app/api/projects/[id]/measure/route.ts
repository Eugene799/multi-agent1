import { NextResponse } from 'next/server';

import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { deriveBuildStatusFromChecks, runVerificationPipeline } from '@/lib/forgepilot/engine';
import { readPlatformState, recordAudit, writePlatformState } from '@/lib/forgepilot/store';
import { dispatchVerifyRun } from '@/lib/forgepilot/verify-dispatch';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Re-runs the in-process checks with measured timing and asks GitHub for a real
 * sandbox run when a dispatch token is set. It never sets elapsedSeconds from
 * the in-process checks: only a real build path or sandbox timings may fill the
 * build time.
 */
export async function POST(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to use this workspace.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'This account has read-only access to the workspace.', code: 'forbidden' },
      { status: 403 }
    );
  }

  const { id } = await context.params;
  try {
    const state = await readPlatformState(user.workspaceId);
    const project = state.projects.find((entry) => entry.id === id);
    if (!project) {
      return NextResponse.json({ error: 'No such build.' }, { status: 404 });
    }

    const startedAtMs = Date.now();
    // Count only the in-process rows this endpoint really re-runs. A saved
    // sandbox result for the current files is kept for the gate, but it is not
    // reported as a check that ran again in this request.
    const inProcessChecks = runVerificationPipeline(project.files);
    const freshChecks = runVerificationPipeline(
      project.files,
      false,
      project.sandboxVerification
    );
    const checkDurationMs = Math.max(1, Date.now() - startedAtMs);
    const ranChecks = inProcessChecks.filter((check) => check.status !== 'not-run').length;
    const status = deriveBuildStatusFromChecks(freshChecks);
    const now = new Date().toISOString();

    let updated = {
      ...project,
      checks: freshChecks,
      status,
      updatedAt: now,
      logs: [
        ...project.logs,
        {
          id: `log-measure-${Date.now()}`,
          timestamp: now,
          level: 'info' as const,
          agentId: 'testing-agent' as const,
          durationMs: checkDurationMs,
          message: `Re-ran ${ranChecks} of ${freshChecks.length} in-process checks in ${checkDurationMs} ms. The original build time is not changed by this check run.`,
        },
      ],
    };

    const dispatch = await dispatchVerifyRun(user.workspaceId, [project.id]);
    let notice: string;
    if (dispatch.outcome === 'sent') {
      updated = {
        ...updated,
        sandboxRunRequestedAt: now,
        sandboxDispatchError: undefined,
      };
      notice = `Re-ran ${ranChecks} in-process check(s) in ${checkDurationMs} ms and asked the sandbox to run the real install, tsc, build, tests and full-stack checks. The original build time is unchanged until a real sandbox result arrives.`;
    } else if (dispatch.outcome === 'failed') {
      updated = {
        ...updated,
        sandboxRunRequestedAt: undefined,
        sandboxDispatchError: dispatch.reason,
      };
      notice = `Re-ran ${ranChecks} in-process check(s) in ${checkDurationMs} ms. The sandbox run was not started: ${dispatch.reason ?? 'GitHub refused the request'}.`;
    } else {
      notice = `Re-ran ${ranChecks} in-process check(s) in ${checkDurationMs} ms. No sandbox run was requested because GITHUB_ACTIONS_TOKEN is not set. The original build time is unchanged.`;
    }

    await writePlatformState(user.workspaceId, {
      ...state,
      projects: state.projects.map((entry) =>
        entry.id === id ? updated : entry
      ),
    });
    await recordAudit(
      user.workspaceId,
      user.id,
      'project.measure',
      `${id} · ${ranChecks} in-process checks · ${checkDurationMs} ms · sandbox ${dispatch.outcome}`
    );

    return NextResponse.json(
      {
        project: updated,
        notice,
        checkDurationMs,
        checksRan: ranChecks,
        sandboxDispatch: dispatch.outcome,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    logError('project.measure_failed', error, {
      workspaceId: user.workspaceId,
      projectId: id,
    });
    return NextResponse.json(
      { error: 'Could not measure this build. Please retry.' },
      { status: 503 }
    );
  }
}
