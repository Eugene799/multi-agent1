import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { twoFactorStatus } from '@/lib/forgepilot/account-security';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view two-step sign-in settings.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  try {
    const status = await twoFactorStatus(user.id);
    return NextResponse.json(status, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('security.two_factor_status_failed', error, { userId: user.id });
    return NextResponse.json(
      { error: 'Could not load two-step sign-in settings. Please retry.' },
      { status: 503, headers }
    );
  }
}
