import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { TeamError, acceptTeamInvite } from '@/lib/forgepilot/team';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/**
 * Accepts an invite for the signed-in account. The invite email must match
 * the account email. On success the joined workspace becomes the active one.
 */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in or create an account to accept this invite.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  let body: { token?: unknown };
  try {
    body = (await request.json()) as { token?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  try {
    const accepted = await acceptTeamInvite({
      token: typeof body.token === 'string' ? body.token : '',
      userId: user.id,
      userEmail: user.email,
    });
    const updated = await resolveSession(readSessionCookie(request.headers.get('cookie')));
    return NextResponse.json(
      {
        ok: true,
        user: updated,
        workspace: {
          id: accepted.workspaceId,
          name: accepted.workspaceName,
          role: accepted.role,
        },
        message: `You joined ${accepted.workspaceName} as ${accepted.role}.`,
      },
      { headers }
    );
  } catch (error) {
    if (error instanceof TeamError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status, headers }
      );
    }
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('team.invite_accept_failed', error, { userId: user.id });
    return NextResponse.json(
      { error: 'Could not accept the invite. Please retry.' },
      { status: 503, headers }
    );
  }
}
