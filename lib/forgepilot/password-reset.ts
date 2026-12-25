import {
  ACCOUNT_MAIL_TIMEOUT_MS,
  accountMailConfig,
  loadAccountEnvironment,
  resolveAppOrigin,
  sendAccountEmail,
  type AccountMailConfig,
  type AccountMailResult,
  type AccountMailSendOptions,
} from './account-email';

export const PASSWORD_RESET_MAIL_TIMEOUT_MS = ACCOUNT_MAIL_TIMEOUT_MS;

export interface PasswordResetMailInput {
  to: string;
  resetUrl: string;
  expiresAt: number;
}

export type PasswordResetMailConfig = AccountMailConfig;
export type PasswordResetMailResult = AccountMailResult;

export function passwordResetMailConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): PasswordResetMailConfig {
  return accountMailConfig(env);
}

export function loadPasswordResetEnvironment(): Promise<Record<string, string | undefined>> {
  return loadAccountEnvironment();
}

export function resolvePasswordResetOrigin(
  requestUrl: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string {
  return resolveAppOrigin(requestUrl, env);
}

export function buildPasswordResetEmail(input: {
  resetUrl: string;
  expiresAt: number;
}): { subject: string; text: string } {
  return {
    subject: 'Reset your ForgePilot password',
    text: [
      'We received a request to reset the password for your ForgePilot account.',
      '',
      'Open this link to choose a new password:',
      input.resetUrl,
      '',
      `This link works once and expires at ${new Date(input.expiresAt).toISOString()}.`,
      'If you did not ask for this, ignore this email. Your password will not change.',
    ].join('\n'),
  };
}

export async function sendPasswordResetEmail(
  input: PasswordResetMailInput,
  config: PasswordResetMailConfig = passwordResetMailConfig(),
  send: typeof fetch = fetch,
  timeoutMs: number = PASSWORD_RESET_MAIL_TIMEOUT_MS,
  options: AccountMailSendOptions = {}
): Promise<PasswordResetMailResult> {
  const message = buildPasswordResetEmail(input);
  return sendAccountEmail(
    {
      kind: 'password_reset',
      to: input.to,
      subject: message.subject,
      text: message.text,
    },
    config,
    send,
    timeoutMs,
    options
  );
}
