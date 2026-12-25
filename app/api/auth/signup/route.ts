import { NextResponse } from 'next/server';
import {
  accountMailHourlyCapResponse,
  consumeAccountEmailRateLimit,
  rateLimitResponseBody,
  reserveAccountMailSendSlot,
  type AccountMailSendSlot,
} from '@/lib/forgepilot/account-rate-limit';
import { AuthError, createAccount } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import {
  issueEmailVerification,
  loadVerificationEnvironment,
  verificationMailConfig,
} from '@/lib/forgepilot/email-verification';
import { logError } from '@/lib/forgepilot/logger';
import { checkTurnstile, TURNSTILE_ACTIONS } from '@/lib/forgepilot/turnstile';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SIGNUP_MESSAGE = 'Check your email for the next step to verify your account or sign in.';

export async function POST(request: Request) {
  let body: {
    email?: string;
    password?: string;
    name?: string;
    inviteToken?: string;
    turnstileToken?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  const email = String(body.email ?? '').trim();
  const inviteToken = String(body.inviteToken ?? '').trim();
  const inviteOption = /^[a-f0-9]{32,128}$/i.test(inviteToken)
    ? { inviteToken: inviteToken.toLowerCase() }
    : {};
  let slot: AccountMailSendSlot | undefined;

  try {
    const botCheck = await checkTurnstile({
      request,
      token: body.turnstileToken,
      action: TURNSTILE_ACTIONS.signup,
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

    const env = await loadVerificationEnvironment();
    const mailConfig = verificationMailConfig(env);
    if (mailConfig.apiKey) {
      const reservation = await reserveAccountMailSendSlot(email, { cap: mailConfig.hourlyCap });
      if (!reservation.allowed) {
        const capped = accountMailHourlyCapResponse(reservation.retryAfterSeconds);
        return NextResponse.json(capped.body, capped.init);
      }
      slot = reservation.slot;
    }

    let accountEmail = email;
    try {
      const user = await createAccount({
        email,
        password: String(body.password ?? ''),
        name: body.name ? String(body.name) : undefined,
      });
      accountEmail = user.email;
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== 'email_taken') throw error;
      // Do not reveal whether an account exists. An unverified account gets a
      // fresh verification link; a verified account gets sign-in help and a
      // reset link. Every address keeps the same reply.
    }

    const handoff = slot;
    slot = undefined;
    let result: Awaited<ReturnType<typeof issueEmailVerification>>;
    try {
      result = await issueEmailVerification(request.url, accountEmail, env, {
        ...inviteOption,
        slot: handoff,
      });
    } catch (error) {
      logError('auth.signup_verification_failed', error);
      return NextResponse.json(
        {
          error: 'We could not send the email. Please retry.',
          code: 'verification_mail_failed',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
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
    const suppressed = attempted && result.mail?.outcome === 'suppressed';
    // Use one reply for every address so the response cannot reveal whether an
    // account exists.
    let message: string;
    if (verificationSent) {
      message = SIGNUP_MESSAGE;
    } else if (suppressed) {
      message = 'The email was not sent because this address is blocked after a bounce or complaint.';
    } else {
      message = 'The email was not sent because mail is not configured. Retry after mail settings are fixed.';
    }
    return NextResponse.json(
      {
        ok: true,
        verificationRequired: true,
        verificationSent,
        message,
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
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
    logError('auth.signup_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        {
          error:
            'Account creation is unavailable until DATABASE_URL is configured for this Cloudflare Worker.',
          code: 'database_not_configured',
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: 'Could not create the account. Please retry.' },
      { status: 503 }
    );
  } finally {
    if (slot) {
      try {
        await slot.release();
      } catch (releaseError) {
        logError('auth.signup_mail_slot_release_failed', releaseError);
      }
    }
  }
}
