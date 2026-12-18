import { NextResponse } from 'next/server';
import {
  authenticate,
  createSession,
  emailIsVerified,
  sessionCookieName,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  let body: { email?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  try {
    const user = await authenticate(String(body.email ?? ''), String(body.password ?? ''));
    if (!user) {
      return NextResponse.json(
        { error: 'Email or password is incorrect.', code: 'invalid_credentials' },
        { status: 401 }
      );
    }

    if (!(await emailIsVerified(user.id))) {
      return NextResponse.json(
        {
          error: 'Verify your email before signing in. Check your inbox for the verification link.',
          code: 'email_not_verified',
        },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const token = await createSession(user.id);
    const response = NextResponse.json({ user });
    response.cookies.set(sessionCookieName(), token, sessionCookieOptions(request));
    return response;
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('auth.login_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        {
          error:
            'Sign-in is unavailable until DATABASE_URL is configured for this Cloudflare Worker.',
          code: 'database_not_configured',
        },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: 'Could not sign in. Please retry.' }, { status: 503 });
  }
}
