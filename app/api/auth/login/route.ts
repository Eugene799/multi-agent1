import { NextResponse } from 'next/server';
import {
  clearPasswordSignInRateLimit,
  consumePasswordSignInRateLimit,
  signInRateLimitResponseBody,
} from '@/lib/forgepilot/account-rate-limit';
import {
  authenticate,
  createSession,
  emailIsVerified,
  sessionCookieName,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import { createLoginChallenge, twoFactorEnabled } from '@/lib/forgepilot/account-security';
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

  const email = String(body.email ?? '');
  const password = String(body.password ?? '');

  try {
    const limit = await consumePasswordSignInRateLimit(email, { request });
    if (!limit.allowed) {
      return NextResponse.json(signInRateLimitResponseBody(limit.retryAfterSeconds), {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(limit.retryAfterSeconds),
        },
      });
    }

    const user = await authenticate(email, password);
    if (!user) {
      return NextResponse.json(
        { error: 'Email or password is incorrect.', code: 'invalid_credentials' },
        { status: 401 }
      );
    }
    await clearPasswordSignInRateLimit(email);

    if (!(await emailIsVerified(user.id))) {
      return NextResponse.json(
        {
          error:
            'Verify your email before signing in. Check your inbox and Spam or Junk for the verification link.',
          code: 'email_not_verified',
        },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (await twoFactorEnabled(user.id)) {
      const challenge = await createLoginChallenge(user.id);
      return NextResponse.json(
        {
          twoFactorRequired: true,
          challengeToken: challenge.token,
          expiresAt: challenge.expiresAt,
          message: 'Enter the 6-digit code from your authenticator app, or one recovery code.',
        },
        { headers: { 'Cache-Control': 'no-store' } }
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
