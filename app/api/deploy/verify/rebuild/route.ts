import { NextResponse } from 'next/server';

import { logError, logInfo } from '@/lib/forgepilot/logger';
import { latestPreviewCheck, restorePreviewCheck } from '@/lib/forgepilot/preview-checks';
import { readPlatformState, writePlatformState } from '@/lib/forgepilot/store';
import { verifyAuth, verifyWorkspace } from '@/lib/forgepilot/verify-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * A rebuild for one publish. The kept check of the outside runner is copied back
 * onto the build, so a note or verify time that a later save damaged comes back
 * from the record the app wrote, not from a log and not from a guess.
 */

function denied(request: Request) {
  const auth = verifyAuth(request);
  if (auth === 'missing') {
    return NextResponse.json(
      {
        error:
          'Set FORGEPILOT_VERIFY_TOKEN as a Worker secret so a damaged note can be rebuilt.',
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

export async function POST(request: Request) {
  const noAccess = denied(request);
  if (noAccess) return noAccess;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'The body must be JSON.' }, { status: 400 });
  }
  const fields = (body ?? {}) as Record<string, unknown>;
  const projectId = typeof fields.projectId === 'string' ? fields.projectId.trim() : '';
  const deploymentId = typeof fields.deploymentId === 'string' ? fields.deploymentId.trim() : '';
  // A rebuild names one publish, and its workspace comes with it or in the header.
  const workspaceId =
    (typeof fields.workspaceId === 'string' ? fields.workspaceId.trim() : '') ||
    verifyWorkspace(request);
  if (!projectId || !deploymentId) {
    return NextResponse.json(
      { error: 'Send projectId and deploymentId of the publish to rebuild.' },
      { status: 400 }
    );
  }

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
