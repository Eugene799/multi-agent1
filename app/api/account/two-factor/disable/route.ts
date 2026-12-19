import { NextResponse } from 'next/server';
import { AuthError, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { disableTwoFactor } from '@/lib/forgepilot/account-security';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/** Turns off two-step sign-in after the account password is confirmed again. */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to change two-step sign-in.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  let body: { password?: unknown };
  try {
    body = (await request.json()) as { password?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  try {
    await disableTwoFactor(user.id, typeof body.password === 'string' ? body.password : '');
    return NextResponse.json(
      { ok: true, enabled: false, message: 'Two-step sign-in is off for this account.' },
      { headers }
    );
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
    logError('security.two_factor_disable_failed', error, { userId: user.id });
    return NextResponse.json(
      { error: 'Could not turn off two-step sign-in. Please retry.' },
      { status: 503, headers }
    );
  }
}
