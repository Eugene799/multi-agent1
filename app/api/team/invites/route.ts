import { NextResponse } from 'next/server';
import {
  accountMailConfig,
  loadAccountEnvironment,
  resolveAppOrigin,
} from '@/lib/forgepilot/account-email';
import {
  consumeAccountEmailRateLimit,
  rateLimitResponseBody,
} from '@/lib/forgepilot/account-rate-limit';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { recordAudit } from '@/lib/forgepilot/store';
import {
  TeamError,
  createTeamInvite,
  isTeamInviteRole,
  normalizeTeamEmail,
  workspaceMemberExists,
} from '@/lib/forgepilot/team';
import { sendTeamInviteEmail } from '@/lib/forgepilot/team-email';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

function inviteMessage(email: string, outcome: string): string {
  if (outcome === 'sent') {
    return `Invite emailed to ${email}. You can also copy the link below.`;
  }
  if (outcome === 'suppressed') {
    return `Invite created. The email was not sent because this address is blocked after a bounce or complaint. Copy the link below.`;
  }
  if (outcome === 'skipped') {
    return 'Invite created. Email is not set up on this server, so share the invite link below.';
  }
  if (outcome === 'capped') {
    return 'Invite created. The email was not sent because the hourly account mail limit was reached. Share the invite link below.';
  }
  return 'Invite created, but the email could not be sent. Share the invite link below.';
}

/**
 * Creates a single-use invite and mails its link. The reply also carries the
 * link so an owner or admin can share it when mail is off or slow.
 */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to invite people.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (user.role !== 'owner' && user.role !== 'admin') {
    return NextResponse.json(
      { error: 'Only the workspace owner or an admin can invite people.', code: 'forbidden' },
      { status: 403, headers }
    );
  }

  let body: { email?: unknown; role?: unknown };
  try {
    body = (await request.json()) as { email?: unknown; role?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }

  const email = normalizeTeamEmail(typeof body.email === 'string' ? body.email : '');
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json(
      { error: 'Enter a valid email address.', code: 'invalid_email' },
      { status: 400, headers }
    );
  }
  if (!isTeamInviteRole(body.role)) {
    return NextResponse.json(
      { error: 'Choose the admin, member or viewer role.', code: 'invalid_role' },
      { status: 400, headers }
    );
  }
  const role = body.role;

  try {
    if (await workspaceMemberExists(user.workspaceId, email)) {
      return NextResponse.json(
        {
          error: 'That email already belongs to a member of this workspace.',
          code: 'already_member',
        },
        { status: 409, headers }
      );
    }

    const limit = await consumeAccountEmailRateLimit(email, { request });
    if (!limit.allowed) {
      return NextResponse.json(rateLimitResponseBody(limit.retryAfterSeconds), {
        status: 429,
        headers: {
          ...headers,
          'Retry-After': String(limit.retryAfterSeconds),
        },
      });
    }

    const { invite, token } = await createTeamInvite({
      workspaceId: user.workspaceId,
      invitedBy: user.id,
      email,
      role,
    });
    await recordAudit(
      user.workspaceId,
      user.id,
      'team.invite_created',
      `Invited ${invite.email} as ${invite.role}`
    );

    const env = await loadAccountEnvironment();
    const origin = resolveAppOrigin(request.url, env);
    const inviteUrl = `${origin}/?invite_token=${encodeURIComponent(token)}`;
    let mailOutcome = 'failed';
    try {
      const mail = await sendTeamInviteEmail(
        {
          to: invite.email,
          workspaceName: user.workspaceName,
          inviterName: user.name || user.email,
          role: invite.role,
          inviteUrl,
          expiresAt: invite.expiresAt,
        },
        accountMailConfig(env)
      );
      mailOutcome = mail.outcome;
    } catch (error) {
      logError('team.invite_mail_failed', error, { workspaceId: user.workspaceId });
    }

    return NextResponse.json(
      {
        ok: true,
        invite,
        inviteUrl,
        mail: { outcome: mailOutcome },
        message: inviteMessage(invite.email, mailOutcome),
      },
      { status: 201, headers }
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
    logError('team.invite_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not create the invite. Please retry.' },
      { status: 503, headers }
    );
  }
}
