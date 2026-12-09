import { NextResponse } from 'next/server';
import { readPlatformState, recordAudit, writePlatformState } from '@/lib/forgepilot/store';
import { validatePlatformState } from '@/lib/forgepilot/state-validation';
import { canWrite, readSessionCookie, resolveSession, type SessionUser } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { dispatchVerifyRun, projectIdsNeedingVerify } from '@/lib/forgepilot/verify-dispatch';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function currentUser(request: Request): Promise<SessionUser | null> {
  return resolveSession(readSessionCookie(request.headers.get('cookie')));
}

function unauthenticated() {
  return NextResponse.json(
    { error: 'Sign in to use this workspace.', code: 'unauthenticated' },
    { status: 401 }
  );
}

export async function GET(request: Request) {
  const user = await currentUser(request);
  if (!user) return unauthenticated();

  try {
    const state = await readPlatformState(user.workspaceId);
    return NextResponse.json(state, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    logError('state.read_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not load the workspace state. Please retry.' },
      { status: 503 }
    );
  }
}

export async function POST(request: Request) {
  const user = await currentUser(request);
  if (!user) return unauthenticated();
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'This account has read-only access to the workspace.', code: 'forbidden' },
      { status: 403 }
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  const result = validatePlatformState(payload);
  if (!result.ok) {
    return NextResponse.json(
      { error: 'Workspace state failed validation.', issues: result.issues },
      { status: 400 }
    );
  }

  try {
    const saved = await writePlatformState(user.workspaceId, result.state);
    await recordAudit(
      user.workspaceId,
      user.id,
      'state.saved',
      `${result.state.projects.length} builds, ${result.state.agents.length} agents`
    );
    // A new or changed build has no real tsc and build rows yet. Ask GitHub to
    // run the sandbox now; a failure here must not fail the save.
    const wanting = projectIdsNeedingVerify(result.state.projects);
    let verifyRequested = false;
    if (wanting.length > 0 && (await dispatchVerifyRun()) === 'sent') {
      verifyRequested = true;
      // Mark those builds, so the table says a run is coming until it lands.
      const requestedAt = new Date().toISOString();
      const ids = new Set(wanting);
      const marked = {
        ...saved,
        projects: saved.projects.map((project) =>
          ids.has(project.id) ? { ...project, sandboxRunRequestedAt: requestedAt } : project
        ),
      };
      await writePlatformState(user.workspaceId, marked);
    }

    return NextResponse.json({ ok: true, updatedAt: saved.updatedAt, verifyRequested });
  } catch (error) {
    logError('state.write_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return NextResponse.json(
      { error: 'Could not save the workspace state. Please retry.' },
      { status: 503 }
    );
  }
}
