import { createEmailVerificationToken, createPasswordResetToken } from './auth';
import {
  accountMailConfig,
  loadAccountEnvironment,
  resolveAppOrigin,
  sendAccountEmail,
  type AccountMailConfig,
  type AccountMailResult,
  type AccountMailSendOptions,
} from './account-email';
import {
  reserveAccountMailSendSlot,
  type AccountMailSendSlot,
} from './account-rate-limit';
import { logError } from './logger';

export interface VerificationMailInput {
  to: string;
  verificationUrl: string;
  expiresAt: number;
}

export type VerificationMailConfig = AccountMailConfig;
export type VerificationMailResult = AccountMailResult;

export function verificationMailConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): VerificationMailConfig {
  return accountMailConfig(env);
}

export function loadVerificationEnvironment(): Promise<Record<string, string | undefined>> {
  return loadAccountEnvironment();
}

export function resolveVerificationOrigin(
  requestUrl: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string {
  return resolveAppOrigin(requestUrl, env);
}

export function buildVerificationEmail(input: {
  verificationUrl: string;
  expiresAt: number;
}): { subject: string; text: string } {
  return {
    subject: 'Verify your ForgePilot email',
    text: [
      'Welcome to ForgePilot.',
      '',
      'Open this link to verify your email address:',
      input.verificationUrl,
      '',
      `This link works once and expires at ${new Date(input.expiresAt).toISOString()}.`,
      'If you did not create this account, ignore this email.',
    ].join('\n'),
  };
}

export function buildAccountExistsEmail(input: {
  origin: string;
  resetUrl: string;
  expiresAt: number;
}): { subject: string; text: string } {
  return {
    subject: 'Your ForgePilot account already exists',
    text: [
      'You already have a ForgePilot account with this email address, so no new verification link is needed.',
      '',
      `Sign in here: ${input.origin}/?mode=signin`,
      '',
      'If you forgot your password, open this link to choose a new one:',
      input.resetUrl,
      '',
      `This link works once and expires at ${new Date(input.expiresAt).toISOString()}.`,
      'If you did not request this, ignore this email. Your password will not change.',
    ].join('\n'),
  };
}

async function releaseSlotQuietly(slot: AccountMailSendSlot | undefined): Promise<void> {
  if (!slot) return;
  try {
    await slot.release();
  } catch (error) {
    logError('email_verification.mail_slot_release_failed', error);
  }
}

export async function sendVerificationEmail(
  input: VerificationMailInput,
  config: VerificationMailConfig = verificationMailConfig(),
  send: typeof fetch = fetch,
  options: AccountMailSendOptions = {}
): Promise<VerificationMailResult> {
  const message = buildVerificationEmail(input);
  return sendAccountEmail(
    {
      kind: 'email_verification',
      to: input.to,
      subject: message.subject,
      text: message.text,
    },
    config,
    send,
    undefined,
    options
  );
}

export async function sendAccountExistsEmail(
  input: { to: string; origin: string; resetUrl: string; expiresAt: number },
  config: VerificationMailConfig = verificationMailConfig(),
  send: typeof fetch = fetch,
  options: AccountMailSendOptions = {}
): Promise<VerificationMailResult> {
  const message = buildAccountExistsEmail(input);
  return sendAccountEmail(
    {
      kind: 'account_exists',
      to: input.to,
      subject: message.subject,
      text: message.text,
    },
    config,
    send,
    undefined,
    options
  );
}

export interface IssueVerificationResult {
  issued: boolean;
  /** True when the address belongs to an account that is already verified. */
  accountExists?: boolean;
  mail?: VerificationMailResult;
  capped?: boolean;
  retryAfterSeconds?: number;
}

export interface IssueVerificationOptions {
  inviteToken?: string;
  slot?: AccountMailSendSlot;
}

/**
 * Creates a fresh link and mails it only for an unverified account. A verified
 * account gets sign-in help with a one-time password reset link instead, so its
 * owner still receives a useful email. Unknown addresses return issued: false
 * and send nothing, so routes keep one reply for every address.
 * The hourly mail slot is reserved before the old link is replaced, so a full
 * cap leaves the current link valid and returns the same reply for any address.
 */
export async function issueEmailVerification(
  requestUrl: string,
  email: string,
  env?: Record<string, string | undefined>,
  options: IssueVerificationOptions = {}
): Promise<IssueVerificationResult> {
  const resolvedEnv = env ?? (await loadAccountEnvironment());
  const config = verificationMailConfig(resolvedEnv);
  let slot = options.slot;

  if (!slot && config.apiKey) {
    const reservation = await reserveAccountMailSendSlot(email, { cap: config.hourlyCap });
    if (!reservation.allowed) {
      return {
        issued: false,
        capped: true,
        retryAfterSeconds: reservation.retryAfterSeconds,
      };
    }
    slot = reservation.slot;
  }

  let handedOff = false;
  try {
    const verification = await createEmailVerificationToken(email);
    if (!verification) {
      const reset = await createPasswordResetToken(email);
      if (!reset) {
        await releaseSlotQuietly(slot);
        return { issued: false };
      }

      const origin = resolveVerificationOrigin(requestUrl, resolvedEnv);
      const resetUrl = `${origin}/?reset_token=${encodeURIComponent(reset.token)}`;
      handedOff = true;
      const mail = await sendAccountExistsEmail(
        { to: reset.email, origin, resetUrl, expiresAt: reset.expiresAt },
        config,
        fetch,
        { reservedSlot: slot }
      );
      return { issued: false, accountExists: true, mail };
    }

    const origin = resolveVerificationOrigin(requestUrl, resolvedEnv);
    const params = new URLSearchParams({ verify_email_token: verification.token });
    const inviteToken = String(options.inviteToken ?? '').trim();
    if (/^[a-f0-9]{32,128}$/i.test(inviteToken)) {
      params.set('invite_token', inviteToken.toLowerCase());
    }
    const verificationUrl = `${origin}/?${params.toString()}`;
    handedOff = true;
    const mail = await sendVerificationEmail(
      { to: verification.email, verificationUrl, expiresAt: verification.expiresAt },
      config,
      fetch,
      { reservedSlot: slot }
    );
    return { issued: true, mail };
  } catch (error) {
    if (!handedOff) await releaseSlotQuietly(slot);
    throw error;
  }
}
