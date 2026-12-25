import { NextResponse } from 'next/server';
import {
  accountMailHourlyCapResponse,
  consumeAccountEmailRateLimit,
  rateLimitResponseBody,
} from '@/lib/forgepilot/account-rate-limit';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { issueEmailVerification } from '@/lib/forgepilot/email-verification';
import { logError } from '@/lib/forgepilot/logger';
import { checkTurnstile, TURNSTILE_ACTIONS } from '@/lib/forgepilot/turnstile';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const GENERIC_MESSAGE =
  'If an account exists for that email, we sent an email with the next step.';

export async function POST(request: Request) {
  let body: { email?: string; inviteToken?: string; turnstileToken?: unknown };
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
  const inviteToken = String(body.inviteToken ?? '');

  try {
    const botCheck = await checkTurnstile({
      request,
      token: body.turnstileToken,
      action: TURNSTILE_ACTIONS.resendVerification,
    });
    if (!botCheck.ok) {
      return NextResponse.json(
        { error: botCheck.error, code: botCheck.code },
        { status: botCheck.status, headers: { 'Cache-Control': 'no-store' } }
      );
    }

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

    const result = await issueEmailVerification(request.url, email, undefined, { inviteToken });
    if (result.capped) {
      const capped = accountMailHourlyCapResponse(result.retryAfterSeconds ?? 3600);
      return NextResponse.json(capped.body, capped.init);
    }
    const attempted = result.issued || result.accountExists === true;
    if (attempted && result.mail?.outcome === 'failed') {
      return NextResponse.json(
        {
          error: 'Could not send the email. Please retry.',
          code: 'verification_mail_failed',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const verificationSent = attempted ? result.mail?.outcome === 'sent' : true;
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
