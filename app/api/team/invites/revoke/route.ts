import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { recordAudit } from '@/lib/forgepilot/store';
import { revokeTeamInvite } from '@/lib/forgepilot/team';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/** Cancels a pending invite in the signed-in manager's workspace. */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to manage invites.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (user.role !== 'owner' && user.role !== 'admin') {
    return NextResponse.json(
      { error: 'Only the workspace owner or an admin can revoke invites.', code: 'forbidden' },
      { status: 403, headers }
    );
  }
  let body: { id?: unknown };
  try {
    body = (await request.json()) as { id?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id) {
    return NextResponse.json(
      { error: 'Choose the invite to revoke.', code: 'invalid_invite_id' },
      { status: 400, headers }
    );
  }
  try {
    const email = await revokeTeamInvite(user.workspaceId, id);
    if (!email) {
      return NextResponse.json(
        { error: 'That invite was not found. It may already be accepted or revoked.', code: 'invite_not_found' },
        { status: 404, headers }
      );
    }
    await recordAudit(user.workspaceId, user.id, 'team.invite_revoked', `Revoked invite for ${email}`);
    return NextResponse.json(
      { ok: true, message: `Invite for ${email} revoked.` },
      { headers }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('team.invite_revoke_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not revoke the invite. Please retry.' },
      { status: 503, headers }
    );
  }
}
