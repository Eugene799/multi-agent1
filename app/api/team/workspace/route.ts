import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { switchActiveWorkspace } from '@/lib/forgepilot/team';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/** Switches the signed-in account to another workspace it belongs to. */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to switch workspaces.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  let body: { workspaceId?: unknown };
  try {
    body = (await request.json()) as { workspaceId?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
  if (!workspaceId) {
    return NextResponse.json(
      { error: 'Choose a workspace.', code: 'invalid_workspace' },
      { status: 400, headers }
    );
  }
  try {
    const switched = await switchActiveWorkspace(user.id, workspaceId);
    if (!switched) {
      return NextResponse.json(
        { error: 'You are not a member of that workspace.', code: 'not_a_member' },
        { status: 404, headers }
      );
    }
    const updated = await resolveSession(readSessionCookie(request.headers.get('cookie')));
    return NextResponse.json({ ok: true, user: updated }, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('team.workspace_switch_failed', error, { userId: user.id });
    return NextResponse.json(
      { error: 'Could not switch workspaces. Please retry.' },
      { status: 503, headers }
    );
  }
}
