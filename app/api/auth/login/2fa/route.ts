import { NextResponse } from 'next/server';
import {
  clearTwoFactorSignInRateLimit,
  consumeTwoFactorSignInRateLimit,
  signInRateLimitResponseBody,
} from '@/lib/forgepilot/account-rate-limit';
import {
  createSession,
  findSessionUser,
  recordUserAudit,
  sessionCookieName,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import {
  findLoginChallengeUserId,
  verifyLoginChallenge,
} from '@/lib/forgepilot/account-security';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/**
 * Second step of sign-in. Exchanges a password-verified challenge and an
 * authenticator or recovery code for a session cookie.
 */
export async function POST(request: Request) {
  let body: { challengeToken?: unknown; code?: unknown };
  try {
    body = (await request.json()) as { challengeToken?: unknown; code?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }

  const challengeToken = typeof body.challengeToken === 'string' ? body.challengeToken : '';
  const code = typeof body.code === 'string' ? body.code : '';

  try {
    const now = Date.now();
    const accountId = await findLoginChallengeUserId(challengeToken, { now });
    const limit = await consumeTwoFactorSignInRateLimit({ accountId, request, now });
    if (!limit.allowed) {
      return NextResponse.json(signInRateLimitResponseBody(limit.retryAfterSeconds), {
        status: 429,
        headers: {
          ...headers,
          'Retry-After': String(limit.retryAfterSeconds),
        },
      });
    }

    const result = await verifyLoginChallenge(challengeToken, code, { now });
    if (!result.ok) {
      const status =
        result.code === 'too_many_attempts' ? 429 : result.code === 'invalid_challenge' ? 401 : 400;
      return NextResponse.json(
        {
          error: result.message,
          code: result.code,
          ...(result.attemptsRemaining !== undefined
            ? { attemptsRemaining: result.attemptsRemaining }
            : {}),
        },
        { status, headers }
      );
    }

    const user = await findSessionUser(result.userId);
    if (!user) {
      return NextResponse.json(
        {
          error: 'This sign-in attempt expired or is not valid. Sign in with your password again.',
          code: 'invalid_challenge',
        },
        { status: 401, headers }
      );
    }

    await clearTwoFactorSignInRateLimit(result.userId);
    const token = await createSession(result.userId);
    await recordUserAudit(
      result.userId,
      'account.two_factor_verified',
      result.method === 'recovery_code'
        ? 'Signed in with a two-step recovery code'
        : 'Signed in with a two-step code'
    );
    const response = NextResponse.json({ user }, { headers });
    response.cookies.set(sessionCookieName(), token, sessionCookieOptions(request));
    return response;
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('auth.login_two_factor_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        {
          error:
            'Sign-in is unavailable until DATABASE_URL is configured for this Cloudflare Worker.',
          code: 'database_not_configured',
        },
        { status: 503, headers }
      );
    }
    return NextResponse.json(
      { error: 'Could not finish sign-in. Please retry.', code: 'two_factor_failed' },
      { status: 503, headers }
    );
  }
}
