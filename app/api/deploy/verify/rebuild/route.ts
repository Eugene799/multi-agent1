import { NextResponse } from 'next/server';

import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError, logInfo } from '@/lib/forgepilot/logger';
import {
  findDamagedChecks,
  latestPreviewCheck,
  restorePreviewCheck,
} from '@/lib/forgepilot/preview-checks';
import { readPlatformState, writePlatformState } from '@/lib/forgepilot/store';
import { verifyAuth, verifyWorkspace } from '@/lib/forgepilot/verify-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * A rebuild for one publish. The kept check of the outside runner is copied back
 * onto the build, so a note or verify time that a later save damaged comes back
 * from the record the app wrote, not from a log and not from a guess.
 *
 * Two callers may repair a publish: the runner with its token, or a signed-in
 * person from the app. A person is always held to their own workspace, whatever
 * the body says, so one workspace cannot repair another.
 */

type Caller = { workspaceId: string } | { response: NextResponse };

async function callerWorkspace(request: Request, namedWorkspace: string): Promise<Caller> {
  if (verifyAuth(request) === 'ok') {
    return { workspaceId: namedWorkspace || verifyWorkspace(request) };
  }

  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return {
      response: NextResponse.json(
        { error: 'Sign in to rebuild a publish, or send the runner token.', code: 'unauthorized' },
        { status: 401 }
      ),
    };
  }
  if (!canWrite(user.role)) {
    return {
      response: NextResponse.json(
        { error: 'Your role cannot change builds.', code: 'forbidden' },
        { status: 403 }
      ),
    };
  }
  return { workspaceId: user.workspaceId };
}

/**
 * The publishes of the caller's workspace whose note or verify time no longer
 * matches the check that settled them. The app marks those rows with it.
 */
export async function GET(request: Request) {
  const caller = await callerWorkspace(request, '');
  if ('response' in caller) return caller.response;

  try {
    const damaged = await findDamagedChecks(
      async (workspaceId) => (await readPlatformState(workspaceId)).projects
    );
    return NextResponse.json(
      {
        damaged: damaged
          .filter((entry) => entry.workspaceId === caller.workspaceId)
          .map((entry) => ({
            projectId: entry.projectId,
            deploymentId: entry.deploymentId,
            reason: entry.reason,
          })),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    logError('preview_check.list_failed', error);
    return NextResponse.json({ error: 'Could not read the kept checks.' }, { status: 503 });
  }
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'The body must be JSON.' }, { status: 400 });
  }
  const fields = (body ?? {}) as Record<string, unknown>;
  const projectId = typeof fields.projectId === 'string' ? fields.projectId.trim() : '';
  const deploymentId = typeof fields.deploymentId === 'string' ? fields.deploymentId.trim() : '';
  if (!projectId || !deploymentId) {
    return NextResponse.json(
      { error: 'Send projectId and deploymentId of the publish to rebuild.' },
      { status: 400 }
    );
  }

  const namedWorkspace =
    typeof fields.workspaceId === 'string' ? fields.workspaceId.trim() : '';
  const caller = await callerWorkspace(request, namedWorkspace);
  if ('response' in caller) return caller.response;
  const workspaceId = caller.workspaceId;

  try {
    const check = await latestPreviewCheck(workspaceId, projectId, deploymentId);
    if (!check) {
      return NextResponse.json(
        { error: 'No kept check for that publish, so there is nothing to copy back.', code: 'no_check' },
        { status: 404 }
      );
    }

    const state = await readPlatformState(workspaceId);
    const project = state.projects.find((entry) => entry.id === projectId);
    if (!project) {
      return NextResponse.json({ error: 'No such build.', code: 'not_found' }, { status: 404 });
    }

    const rebuilt = restorePreviewCheck(project, check);
    if (!rebuilt) {
      return NextResponse.json(
        { error: 'No such publish in that build.', code: 'not_found' },
        { status: 404 }
      );
    }

    await writePlatformState(workspaceId, {
      ...state,
      projects: state.projects.map((entry) => (entry.id === projectId ? rebuilt : entry)),
    });

    const saved = (rebuilt.deployments ?? []).find((entry) => entry.id === deploymentId);
    logInfo('preview_check.rebuilt', {
      workspaceId,
      projectId,
      deploymentId,
      checkedAt: check.checkedAt,
      verified: check.verified,
    });
    return NextResponse.json({
      restored: true,
      status: saved?.status,
      verifiedAt: saved?.verifiedAt,
      notes: saved?.notes,
      checkedAt: check.checkedAt,
    });
  } catch (error) {
    logError('preview_check.rebuild_failed', error, { projectId, deploymentId });
    return NextResponse.json({ error: 'Could not rebuild that publish.' }, { status: 503 });
  }
}
