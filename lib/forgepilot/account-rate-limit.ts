import { createHash } from 'node:crypto';
import { isPostgres, transaction } from './db';

export const ACCOUNT_EMAIL_COOLDOWN_MS = 60 * 1000;
export const ACCOUNT_EMAIL_WINDOW_MS = 15 * 60 * 1000;
export const ACCOUNT_EMAIL_ADDRESS_LIMIT = 3;
export const ACCOUNT_EMAIL_IP_WINDOW_MS = 10 * 60 * 1000;
export const ACCOUNT_EMAIL_IP_LIMIT = 20;
const ACCOUNT_EMAIL_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;

interface LimitRule {
  key: string;
  max: number;
  windowMs: number;
  cooldownMs: number;
}

interface LimitRow {
  key: string;
  window_started_at: number | string;
  window_count: number | string;
  last_request_at: number | string;
}

export interface AccountEmailRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function rateLimitResponseBody(retryAfterSeconds: number) {
  return {
    error: `Too many requests. Try again in ${retryAfterSeconds} seconds.`,
    code: 'rate_limited',
    retryAfterSeconds,
  };
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function accountEmailClientIp(request: Request): string {
  const cf = request.headers.get('cf-connecting-ip')?.trim();
  if (cf) return cf;
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  const real = request.headers.get('x-real-ip')?.trim();
  if (real) return real;
  return 'local';
}

function limitRules(email: string, ip: string): LimitRule[] {
  return [
    {
      key: `email:${digest(normalizeEmail(email))}`,
      max: ACCOUNT_EMAIL_ADDRESS_LIMIT,
      windowMs: ACCOUNT_EMAIL_WINDOW_MS,
      cooldownMs: ACCOUNT_EMAIL_COOLDOWN_MS,
    },
    {
      key: `ip:${digest(ip)}`,
      max: ACCOUNT_EMAIL_IP_LIMIT,
      windowMs: ACCOUNT_EMAIL_IP_WINDOW_MS,
      cooldownMs: 0,
    },
  ];
}

/**
 * Atomically checks and records one account-email request for an address and
 * client IP. A blocked request changes nothing, so the newest link stays valid.
 * Keys hold hashes, never the raw address or IP.
 */
export async function consumeAccountEmailRateLimit(
  email: string,
  options: { request?: Request; ip?: string; now?: number } = {}
): Promise<AccountEmailRateLimitResult> {
  const ip =
    options.ip ?? (options.request ? accountEmailClientIp(options.request) : 'local');
  const now = options.now ?? Date.now();
  const rules = limitRules(email, ip);

  return transaction(async (tx) => {
    const keys = rules.map((rule) => rule.key);
    for (const key of keys) {
      await tx.run(
        `INSERT INTO account_email_limits (key, window_started_at, window_count, last_request_at)
         VALUES (?, 0, 0, 0)
         ON CONFLICT (key) DO NOTHING`,
        [key]
      );
    }

    const placeholders = keys.map(() => '?').join(', ');
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const rows = await tx.all<LimitRow>(
      `SELECT key, window_started_at, window_count, last_request_at
       FROM account_email_limits
       WHERE key IN (${placeholders})${lock}`,
      keys
    );
    const byKey = new Map(rows.map((row) => [String(row.key), row]));
    const updates: Array<LimitRule & { windowStartedAt: number; windowCount: number }> = [];
    let retryAfterSeconds = 0;

    for (const rule of rules) {
      const row = byKey.get(rule.key);
      const started = Number(row?.window_started_at ?? 0);
      const count = Number(row?.window_count ?? 0);
      const last = Number(row?.last_request_at ?? 0);

      if (rule.cooldownMs > 0 && last > 0 && now - last < rule.cooldownMs) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.ceil((rule.cooldownMs - (now - last)) / 1000)
        );
        continue;
      }
      if (started > 0 && now - started < rule.windowMs && count >= rule.max) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.ceil((rule.windowMs - (now - started)) / 1000)
        );
        continue;
      }

      const windowActive = started > 0 && now - started < rule.windowMs;
      updates.push({
        ...rule,
        windowStartedAt: windowActive ? started : now,
        windowCount: windowActive ? count + 1 : 1,
      });
    }

    if (retryAfterSeconds > 0) {
      return { allowed: false, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
    }

    for (const update of updates) {
      await tx.run(
        `UPDATE account_email_limits
         SET window_started_at = ?, window_count = ?, last_request_at = ?
         WHERE key = ?`,
        [update.windowStartedAt, update.windowCount, now, update.key]
      );
    }
    await tx.run('DELETE FROM account_email_limits WHERE last_request_at < ?', [
      now - ACCOUNT_EMAIL_LIMIT_RETENTION_MS,
    ]);

    return { allowed: true, retryAfterSeconds: 0 };
  });
}
