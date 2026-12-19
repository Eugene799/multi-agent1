import { NextResponse } from 'next/server';
import { AuthError, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { enableTwoFactor } from '@/lib/forgepilot/account-security';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/**
 * Turns on two-step sign-in after checking one code from the pending secret.
 * Recovery codes are returned in this reply only.
 */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to set up two-step sign-in.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  let body: { code?: unknown };
  try {
    body = (await request.json()) as { code?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  try {
    const result = await enableTwoFactor(user.id, typeof body.code === 'string' ? body.code : '');
    return NextResponse.json(
      {
        ok: true,
        enabled: true,
        recoveryCodes: result.recoveryCodes,
        message:
          'Two-step sign-in is on. Save these recovery codes now; they are shown only once.',
      },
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
    logError('security.two_factor_enable_failed', error, { userId: user.id });
    return NextResponse.json(
      { error: 'Could not turn on two-step sign-in. Please retry.' },
      { status: 503, headers }
    );
  }
}
