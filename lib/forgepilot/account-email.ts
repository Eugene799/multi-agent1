import { getCloudflareContext } from '@opennextjs/cloudflare';
import { ALERT_FROM_DEFAULT, RESEND_ENDPOINT } from './alerts';
import {
  accountMailHourlyCap,
  consumeAccountMailSendLimit,
  type AccountMailSendSlot,
} from './account-rate-limit';
import { emailSuppressionFor } from './email-delivery';
import { logError, logInfo, logWarn } from './logger';

export const ACCOUNT_MAIL_TIMEOUT_MS = 5_000;

export interface AccountMailConfig {
  apiKey?: string;
  from?: string;
  hourlyCap?: number;
}

export interface AccountMailResult {
  outcome: 'sent' | 'skipped' | 'suppressed' | 'capped' | 'failed';
  id?: string;
  reason?: string;
  retryAfterSeconds?: number;
}

export interface AccountMailInput {
  kind: 'password_reset' | 'email_verification' | 'account_exists' | 'team_invite';
  to: string;
  subject: string;
  text: string;
}

export interface AccountMailSendOptions {
  /** A slot already reserved before token or account changes. */
  reservedSlot?: AccountMailSendSlot;
}

export function cleanEnvValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (/^MY_/i.test(value) || /^your[-_ ]/i.test(value) || /^placeholder/i.test(value)) {
    return undefined;
  }
  return value;
}

export function accountMailConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): AccountMailConfig {
  return {
    apiKey: cleanEnvValue(env.RESEND_API_KEY),
    from: cleanEnvValue(env.ALERT_EMAIL_FROM),
    hourlyCap: accountMailHourlyCap(env),
  };
}

export async function loadAccountEnvironment(): Promise<Record<string, string | undefined>> {
  try {
    const context = await getCloudflareContext({ async: true });
    return { ...process.env, ...context.env } as Record<string, string | undefined>;
  } catch {
    return process.env as Record<string, string | undefined>;
  }
}

function publicOrigin(raw: string | undefined): string | null {
  const value = cleanEnvValue(raw);
  if (!value) return null;
  try {
    const url = new URL(value);
    const allowed =
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'));
    return allowed ? url.origin : null;
  } catch {
    return null;
  }
}

export function resolveAppOrigin(
  requestUrl: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string {
  const configured = publicOrigin(env.APP_URL);
  if (configured) return configured;
  try {
    return new URL(requestUrl).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

function sentId(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { id?: unknown };
    return typeof parsed.id === 'string' ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sends one account email through Resend. A missing key is not an error: the
 * request route still gives its generic reply, and the operator sees the
 * skipped send in the log.
 */
async function releaseSlotQuietly(
  slot: AccountMailSendSlot | undefined,
  kind: AccountMailInput['kind']
): Promise<void> {
  if (!slot) return;
  try {
    await slot.release();
  } catch (error) {
    logError(`${kind}.mail_slot_release_failed`, error);
  }
}

export async function sendAccountEmail(
  input: AccountMailInput,
  config: AccountMailConfig = accountMailConfig(),
  send: typeof fetch = fetch,
  timeoutMs: number = ACCOUNT_MAIL_TIMEOUT_MS,
  options: AccountMailSendOptions = {}
): Promise<AccountMailResult> {
  if (!config.apiKey) {
    await releaseSlotQuietly(options.reservedSlot, input.kind);
    const reason = 'RESEND_API_KEY is not set';
    logWarn(`${input.kind}.mail_skipped`, { reason });
    return { outcome: 'skipped', reason };
  }

  let suppression;
  try {
    suppression = await emailSuppressionFor(input.to);
  } catch (error) {
    await releaseSlotQuietly(options.reservedSlot, input.kind);
    const reason = 'the suppression list could not be checked';
    logError(`${input.kind}.mail_failed`, error, { reason });
    return { outcome: 'failed', reason };
  }
  if (suppression) {
    await releaseSlotQuietly(options.reservedSlot, input.kind);
    const reason = `the address is blocked after ${
      suppression.reason === 'complaint' ? 'a spam complaint' : 'a hard bounce'
    }`;
    logWarn(`${input.kind}.mail_suppressed`, { reason: suppression.reason });
    return { outcome: 'suppressed', reason };
  }

  if (!options.reservedSlot) {
    let sendLimit;
    try {
      sendLimit = await consumeAccountMailSendLimit(input.to, { cap: config.hourlyCap });
    } catch (error) {
      const reason = 'the hourly account mail limit could not be checked';
      logError(`${input.kind}.mail_failed`, error, { reason });
      return { outcome: 'failed', reason };
    }
    if (!sendLimit.allowed) {
      const reason = 'the hourly account mail limit was reached';
      logWarn(`${input.kind}.mail_capped`, {
        retryAfterSeconds: sendLimit.retryAfterSeconds,
      });
      return {
        outcome: 'capped',
        reason,
        retryAfterSeconds: sendLimit.retryAfterSeconds,
      };
    }
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`the mail sender did not answer in ${timeoutMs / 1000} s`));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    const response = await Promise.race([
      send(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: config.from ?? ALERT_FROM_DEFAULT,
          to: [input.to],
          subject: input.subject,
          text: input.text,
        }),
        signal: controller.signal,
      }),
      timedOut,
    ]);

    const body = await response.text();
    if (!response.ok) {
      const reason = `the mail sender answered ${response.status}`;
      logError(`${input.kind}.mail_failed`, new Error(reason), {
        status: response.status,
        body: body.slice(0, 300),
      });
      return { outcome: 'failed', reason };
    }

    const id = sentId(body);
    logInfo(`${input.kind}.mail_sent`, { id });
    return { outcome: 'sent', id };
  } catch (error) {
    const reason = controller.signal.aborted
      ? `the mail sender did not answer in ${timeoutMs / 1000} s`
      : 'the request did not finish';
    logError(`${input.kind}.mail_failed`, error, {
      timeout: controller.signal.aborted,
    });
    return { outcome: 'failed', reason };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
