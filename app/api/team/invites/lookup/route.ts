import { NextResponse } from 'next/server';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { lookupTeamInvite } from '@/lib/forgepilot/team';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/** Shows the address, role and workspace behind an invite link. */
export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  try {
    const invite = await lookupTeamInvite(token);
    if (!invite) {
      return NextResponse.json(
        {
          error: 'This invite link is invalid or has expired. Ask the workspace owner for a new invite.',
          code: 'invalid_invite',
        },
        { status: 404, headers }
      );
    }
    return NextResponse.json({ invite }, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('team.invite_lookup_failed', error);
    return NextResponse.json(
      { error: 'Could not check the invite link. Please retry.' },
      { status: 503, headers }
    );
  }
}
