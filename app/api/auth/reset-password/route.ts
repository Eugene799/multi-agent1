import { NextResponse } from 'next/server';
import { AuthError, resetPasswordWithToken } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const INVALID_RESET_MESSAGE = 'This reset link is invalid or has expired. Request a new link.';

export async function POST(request: Request) {
  let body: { token?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  try {
    const changed = await resetPasswordWithToken(
      String(body.token ?? ''),
      String(body.password ?? '')
    );
    if (!changed) {
      return NextResponse.json(
        { error: INVALID_RESET_MESSAGE, code: 'invalid_reset_token' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { ok: true, message: 'Password updated. Sign in with your new password.' },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('auth.password_reset_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        {
          error:
            'Password reset is unavailable until DATABASE_URL is configured for this Cloudflare Worker.',
          code: 'database_not_configured',
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: 'Could not reset the password. Please retry.' },
      { status: 503 }
    );
  }
}
