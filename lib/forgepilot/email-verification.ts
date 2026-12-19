import { createEmailVerificationToken } from './auth';
import {
  accountMailConfig,
  loadAccountEnvironment,
  resolveAppOrigin,
  sendAccountEmail,
  type AccountMailConfig,
  type AccountMailResult,
} from './account-email';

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

export async function sendVerificationEmail(
  input: VerificationMailInput,
  config: VerificationMailConfig = verificationMailConfig(),
  send: typeof fetch = fetch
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
    send
  );
}

export interface IssueVerificationResult {
  issued: boolean;
  mail?: VerificationMailResult;
}

/**
 * Creates a fresh link and mails it only for an unverified account. Unknown or
 * already verified addresses return issued: false so routes keep one reply.
 */
export async function issueEmailVerification(
  requestUrl: string,
  email: string,
  env?: Record<string, string | undefined>,
  options: { inviteToken?: string } = {}
): Promise<IssueVerificationResult> {
  const resolvedEnv = env ?? (await loadAccountEnvironment());
  const verification = await createEmailVerificationToken(email);
  if (!verification) return { issued: false };

  const origin = resolveVerificationOrigin(requestUrl, resolvedEnv);
  const params = new URLSearchParams({ verify_email_token: verification.token });
  const inviteToken = String(options.inviteToken ?? '').trim();
  if (/^[a-f0-9]{32,128}$/i.test(inviteToken)) {
    params.set('invite_token', inviteToken.toLowerCase());
  }
  const verificationUrl = `${origin}/?${params.toString()}`;
  const mail = await sendVerificationEmail(
    { to: verification.email, verificationUrl, expiresAt: verification.expiresAt },
    verificationMailConfig(resolvedEnv)
  );
  return { issued: true, mail };
}
