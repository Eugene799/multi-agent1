import { NextResponse } from 'next/server';
import {
  consumeAccountEmailRateLimit,
  rateLimitResponseBody,
} from '@/lib/forgepilot/account-rate-limit';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { issueEmailVerification } from '@/lib/forgepilot/email-verification';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const GENERIC_MESSAGE =
  'If an unverified account exists for that email, we sent a new verification link.';

export async function POST(request: Request) {
  let body: { email?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  const email = String(body.email ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json(
      { error: 'Enter a valid email address.', code: 'invalid_email' },
      { status: 400 }
    );
  }

  try {
    const limit = await consumeAccountEmailRateLimit(email, { request });
    if (!limit.allowed) {
      return NextResponse.json(rateLimitResponseBody(limit.retryAfterSeconds), {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(limit.retryAfterSeconds),
        },
      });
    }

    const result = await issueEmailVerification(request.url, email);
    if (result.issued && result.mail?.outcome === 'failed') {
      return NextResponse.json(
        {
          error: 'Could not send the verification email. Please retry.',
          code: 'verification_mail_failed',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const verificationSent = result.issued ? result.mail?.outcome === 'sent' : true;
    return NextResponse.json(
      { ok: true, verificationSent, message: GENERIC_MESSAGE },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('auth.resend_verification_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        {
          error:
            'Email verification is unavailable until DATABASE_URL is configured for this Cloudflare Worker.',
          code: 'database_not_configured',
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: 'Could not send a verification email. Please retry.' },
      { status: 503 }
    );
  }
}
