import { NextResponse } from 'next/server';
import { AuthError, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { startTwoFactorSetup } from '@/lib/forgepilot/account-security';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/** Starts setup: returns a new authenticator secret and otpauth link once. */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to set up two-step sign-in.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  try {
    const setup = await startTwoFactorSetup(user.id);
    return NextResponse.json(setup, { headers });
  } catch (error) {
    if (error instanceof AuthError) {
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
    logError('security.two_factor_setup_failed', error, { userId: user.id });
    return NextResponse.json(
      { error: 'Could not start two-step sign-in setup. Please retry.' },
      { status: 503, headers }
    );
  }
}
