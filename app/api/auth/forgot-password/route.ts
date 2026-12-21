import { NextResponse } from 'next/server';
import {
  accountMailHourlyCapResponse,
  consumeAccountEmailRateLimit,
  rateLimitResponseBody,
  reserveAccountMailSendSlot,
  type AccountMailSendSlot,
} from '@/lib/forgepilot/account-rate-limit';
import { createPasswordResetToken } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import {
  PASSWORD_RESET_MAIL_TIMEOUT_MS,
  loadPasswordResetEnvironment,
  passwordResetMailConfig,
  resolvePasswordResetOrigin,
  sendPasswordResetEmail,
} from '@/lib/forgepilot/password-reset';
import { checkTurnstile, TURNSTILE_ACTIONS } from '@/lib/forgepilot/turnstile';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const GENERIC_MESSAGE =
  'If an account exists for that email, we sent a password reset link. Check your inbox.';

export async function POST(request: Request) {
  let body: { email?: string; turnstileToken?: unknown };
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

  let slot: AccountMailSendSlot | undefined;

  try {
    const botCheck = await checkTurnstile({
      request,
      token: body.turnstileToken,
      action: TURNSTILE_ACTIONS.forgotPassword,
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

    const env = await loadPasswordResetEnvironment();
    const config = passwordResetMailConfig(env);
    if (config.apiKey) {
      const reservation = await reserveAccountMailSendSlot(email, { cap: config.hourlyCap });
      if (!reservation.allowed) {
        const capped = accountMailHourlyCapResponse(reservation.retryAfterSeconds);
        return NextResponse.json(capped.body, capped.init);
      }
      slot = reservation.slot;
    }

    const reset = await createPasswordResetToken(email);
    if (reset) {
      const origin = resolvePasswordResetOrigin(request.url, env);
      const resetUrl = `${origin}/?reset_token=${encodeURIComponent(reset.token)}`;
      const handoff = slot;
      slot = undefined;
      const mail = await sendPasswordResetEmail(
        { to: reset.email, resetUrl, expiresAt: reset.expiresAt },
        config,
        fetch,
        PASSWORD_RESET_MAIL_TIMEOUT_MS,
        { reservedSlot: handoff }
      );
      if (mail.outcome === 'failed') {
        return NextResponse.json(
          {
            error: 'Could not send the password reset email. Please retry.',
            code: 'reset_mail_failed',
          },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    return NextResponse.json(
      { ok: true, message: GENERIC_MESSAGE },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('auth.password_reset_request_failed', error);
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
      { error: 'Could not request a password reset. Please retry.' },
      { status: 503 }
    );
  } finally {
    if (slot) {
      try {
        await slot.release();
      } catch (releaseError) {
        logError('auth.password_reset_mail_slot_release_failed', releaseError);
      }
    }
  }
}
