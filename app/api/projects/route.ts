import { NextResponse } from 'next/server';
import { readPlatformState, recordAudit, writePlatformState } from '@/lib/forgepilot/store';
import { validatePlatformState } from '@/lib/forgepilot/state-validation';
import { canWrite, readSessionCookie, resolveSession, type SessionUser } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';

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
    return NextResponse.json({ ok: true, updatedAt: saved.updatedAt });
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
