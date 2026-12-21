import { createHash } from 'node:crypto';
import { all, isPostgres, run, transaction, type Db } from './db';

export const ACCOUNT_EMAIL_COOLDOWN_MS = 60 * 1000;
export const ACCOUNT_EMAIL_WINDOW_MS = 15 * 60 * 1000;
export const ACCOUNT_EMAIL_ADDRESS_LIMIT = 3;
export const ACCOUNT_EMAIL_IP_WINDOW_MS = 10 * 60 * 1000;
export const ACCOUNT_EMAIL_IP_LIMIT = 20;
const ACCOUNT_EMAIL_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;

// Outbound account-mail ceiling. The global cap protects the sender's
// reputation when many addresses are hit; the per-address ceiling stops one
// inbox from being flooded. Both count sends, not requests.
export const ACCOUNT_MAIL_HOURLY_WINDOW_MS = 60 * 60 * 1000;
export const ACCOUNT_MAIL_HOURLY_CAP_DEFAULT = 60;
export const ACCOUNT_MAIL_RECIPIENT_HOURLY_LIMIT = 6;
const ACCOUNT_MAIL_GLOBAL_KEY = 'mail:hourly:global';

// Password and two-step sign-in budgets. A correct password or code clears the
// address or account counter, so a real sign-in starts fresh; the IP counter
// still sees every request.
export const SIGN_IN_EMAIL_WINDOW_MS = 15 * 60 * 1000;
export const SIGN_IN_EMAIL_ATTEMPT_LIMIT = 10;
export const SIGN_IN_IP_WINDOW_MS = 10 * 60 * 1000;
export const SIGN_IN_IP_ATTEMPT_LIMIT = 30;
export const TWO_FACTOR_ACCOUNT_WINDOW_MS = 15 * 60 * 1000;
export const TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT = 10;
const SIGN_IN_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;

type RateLimitTable = 'account_email_limits' | 'login_rate_limits';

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

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function rateLimitResponseBody(retryAfterSeconds: number, error?: string) {
  return {
    error: error ?? `Too many requests. Try again in ${retryAfterSeconds} seconds.`,
    code: 'rate_limited',
    retryAfterSeconds,
  };
}

export function signInRateLimitResponseBody(retryAfterSeconds: number) {
  return rateLimitResponseBody(
    retryAfterSeconds,
    `Too many sign-in attempts. Try again in ${retryAfterSeconds} seconds.`
  );
}

export function accountMailHourlyCapResponseBody(retryAfterSeconds: number) {
  return {
    error: `The hourly account email limit was reached. Try again in ${retryAfterSeconds} seconds.`,
    code: 'account_mail_hourly_cap',
    retryAfterSeconds,
  };
}

export function accountMailHourlyCapResponse(retryAfterSeconds: number) {
  const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  return {
    retryAfterSeconds: retryAfter,
    body: accountMailHourlyCapResponseBody(retryAfter),
    init: {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfter),
      },
    },
  };
}

export function accountMailHourlyCap(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): number {
  const raw = String(env.ACCOUNT_MAIL_HOURLY_CAP ?? '').trim();
  if (!/^\d+$/.test(raw)) return ACCOUNT_MAIL_HOURLY_CAP_DEFAULT;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : ACCOUNT_MAIL_HOURLY_CAP_DEFAULT;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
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

export interface RateLimitOptions {
  request?: Request;
  ip?: string;
  now?: number;
}

function clientIp(options: { request?: Request; ip?: string }): string {
  return options.ip ?? (options.request ? accountEmailClientIp(options.request) : 'local');
}

function emailLimitRules(email: string, ip: string): LimitRule[] {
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

function accountMailRecipientKey(email: string): string {
  return `mail:hourly:to:${digest(normalizeEmail(email))}`;
}

function passwordEmailKey(email: string): string {
  return `signin:password:email:${digest(normalizeEmail(email))}`;
}

function twoFactorAccountKey(accountId: string): string {
  return `signin:two_factor:account:${digest(accountId)}`;
}

function signInIpRule(scope: 'password' | 'two_factor', ip: string): LimitRule {
  return {
    key: `signin:${scope}:ip:${digest(ip)}`,
    max: SIGN_IN_IP_ATTEMPT_LIMIT,
    windowMs: SIGN_IN_IP_WINDOW_MS,
    cooldownMs: 0,
  };
}

/**
 * Atomically checks and records one request against every rule. A blocked
 * request changes nothing. Keys hold hashes, never the raw address, account
 * id or IP.
 */
async function consumeRateLimitRules(
  table: RateLimitTable,
  rules: LimitRule[],
  now: number,
  retentionMs: number
): Promise<RateLimitResult> {
  return transaction(async (tx) => {
    const keys = rules.map((rule) => rule.key);
    for (const key of keys) {
      await tx.run(
        `INSERT INTO ${table} (key, window_started_at, window_count, last_request_at)
         VALUES (?, 0, 0, 0)
         ON CONFLICT (key) DO NOTHING`,
        [key]
      );
    }

    const placeholders = keys.map(() => '?').join(', ');
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const rows = await tx.all<LimitRow>(
      `SELECT key, window_started_at, window_count, last_request_at
       FROM ${table}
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
        `UPDATE ${table}
         SET window_started_at = ?, window_count = ?, last_request_at = ?
         WHERE key = ?`,
        [update.windowStartedAt, update.windowCount, now, update.key]
      );
    }
    await tx.run(`DELETE FROM ${table} WHERE last_request_at < ?`, [now - retentionMs]);

    return { allowed: true, retryAfterSeconds: 0 };
  });
}

export interface AccountMailSendLimitOptions {
  cap?: number;
  now?: number;
}

export interface AccountMailSendSlot {
  email: string;
  release: () => Promise<void>;
}

export type AccountMailSlotResult =
  | { allowed: true; slot: AccountMailSendSlot }
  | { allowed: false; retryAfterSeconds: number };

function accountMailSendRules(email: string, cap: number): LimitRule[] {
  return [
    {
      key: ACCOUNT_MAIL_GLOBAL_KEY,
      max: cap,
      windowMs: ACCOUNT_MAIL_HOURLY_WINDOW_MS,
      cooldownMs: 0,
    },
    {
      key: accountMailRecipientKey(email),
      max: ACCOUNT_MAIL_RECIPIENT_HOURLY_LIMIT,
      windowMs: ACCOUNT_MAIL_HOURLY_WINDOW_MS,
      cooldownMs: 0,
    },
  ];
}

/** Checks the hourly send limits without recording a send. */
export async function peekAccountMailSendLimit(
  email: string,
  options: AccountMailSendLimitOptions = {}
): Promise<RateLimitResult> {
  const now = options.now ?? Date.now();
  const cap = options.cap ?? accountMailHourlyCap();
  const rules = accountMailSendRules(email, cap);
  const rows = await all<LimitRow>(
    `SELECT key, window_started_at, window_count, last_request_at
     FROM account_email_limits
     WHERE key IN (?, ?)`,
    rules.map((rule) => rule.key)
  );
  const byKey = new Map(rows.map((row) => [String(row.key), row]));
  let retryAfterSeconds = 0;

  for (const rule of rules) {
    const row = byKey.get(rule.key);
    const started = Number(row?.window_started_at ?? 0);
    const count = Number(row?.window_count ?? 0);
    if (started > 0 && now - started < rule.windowMs && count >= rule.max) {
      retryAfterSeconds = Math.max(
        retryAfterSeconds,
        Math.ceil((rule.windowMs - (now - started)) / 1000)
      );
    }
  }

  return retryAfterSeconds > 0
    ? { allowed: false, retryAfterSeconds: Math.max(1, retryAfterSeconds) }
    : { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Checks and records one outbound account email against the global hourly cap
 * and the per-address hourly ceiling. A blocked send changes nothing.
 */
export async function consumeAccountMailSendLimit(
  email: string,
  options: AccountMailSendLimitOptions = {}
): Promise<RateLimitResult> {
  const now = options.now ?? Date.now();
  const cap = options.cap ?? accountMailHourlyCap();
  return consumeRateLimitRules(
    'account_email_limits',
    accountMailSendRules(email, cap),
    now,
    ACCOUNT_EMAIL_LIMIT_RETENTION_MS
  );
}

/** Returns a reserved send slot when no email is sent. */
export async function releaseAccountMailSendLimit(
  email: string,
  options: AccountMailSendLimitOptions = {}
): Promise<void> {
  const cap = options.cap ?? accountMailHourlyCap();
  const rules = accountMailSendRules(email, cap);
  await transaction(async (tx) => {
    for (const rule of rules) {
      await tx.run(
        `UPDATE account_email_limits
         SET window_count = window_count - 1
         WHERE key = ? AND window_count > 0`,
        [rule.key]
      );
    }
  });
}

/**
 * Atomically reserves one hourly mail slot before an account or token changes.
 * Released sends return the slot; the caller releases the slot when no email is
 * actually handed to the sender.
 */
export async function reserveAccountMailSendSlot(
  email: string,
  options: AccountMailSendLimitOptions = {}
): Promise<AccountMailSlotResult> {
  const cap = options.cap ?? accountMailHourlyCap();
  const peek = await peekAccountMailSendLimit(email, { ...options, cap });
  if (!peek.allowed) {
    return { allowed: false, retryAfterSeconds: peek.retryAfterSeconds };
  }
  const consumed = await consumeAccountMailSendLimit(email, { ...options, cap });
  if (!consumed.allowed) {
    return { allowed: false, retryAfterSeconds: consumed.retryAfterSeconds };
  }

  let released = false;
  return {
    allowed: true,
    slot: {
      email,
      release: async () => {
        if (released) return;
        released = true;
        await releaseAccountMailSendLimit(email, { cap });
      },
    },
  };
}

/**
 * Checks and records one account-email request for an address and client IP.
 * A blocked request changes nothing, so the newest link stays valid.
 */
export async function consumeAccountEmailRateLimit(
  email: string,
  options: RateLimitOptions = {}
): Promise<RateLimitResult> {
  const ip = clientIp(options);
  const now = options.now ?? Date.now();
  return consumeRateLimitRules(
    'account_email_limits',
    emailLimitRules(email, ip),
    now,
    ACCOUNT_EMAIL_LIMIT_RETENTION_MS
  );
}

/** Records one password sign-in try for this address and client IP. */
export async function consumePasswordSignInRateLimit(
  email: string,
  options: RateLimitOptions = {}
): Promise<RateLimitResult> {
  const ip = clientIp(options);
  const now = options.now ?? Date.now();
  return consumeRateLimitRules(
    'login_rate_limits',
    [
      {
        key: passwordEmailKey(email),
        max: SIGN_IN_EMAIL_ATTEMPT_LIMIT,
        windowMs: SIGN_IN_EMAIL_WINDOW_MS,
        cooldownMs: 0,
      },
      signInIpRule('password', ip),
    ],
    now,
    SIGN_IN_LIMIT_RETENTION_MS
  );
}

/** Gives one address a new password budget after its password was correct. */
export async function clearPasswordSignInRateLimit(email: string): Promise<void> {
  await run('DELETE FROM login_rate_limits WHERE key = ?', [passwordEmailKey(email)]);
}

/**
 * Records one two-step code try for the challenge's account (when the token
 * names one) and the client IP. The challenge still caps wrong codes at five;
 * this caps attempts across new challenges.
 */
export async function consumeTwoFactorSignInRateLimit(
  input: RateLimitOptions & { accountId?: string | null } = {}
): Promise<RateLimitResult> {
  const ip = clientIp(input);
  const now = input.now ?? Date.now();
  const rules: LimitRule[] = [signInIpRule('two_factor', ip)];
  const accountId = String(input.accountId ?? '').trim();
  if (accountId) {
    rules.push({
      key: twoFactorAccountKey(accountId),
      max: TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
      windowMs: TWO_FACTOR_ACCOUNT_WINDOW_MS,
      cooldownMs: 0,
    });
  }
  return consumeRateLimitRules(
    'login_rate_limits',
    rules,
    now,
    SIGN_IN_LIMIT_RETENTION_MS
  );
}

/** Gives one account a new two-step budget after a correct code. */
export async function clearTwoFactorSignInRateLimit(accountId: string): Promise<void> {
  await run('DELETE FROM login_rate_limits WHERE key = ?', [twoFactorAccountKey(accountId)]);
}

/**
 * Removes the hashed rate-limit keys that belong to a closed account. IP keys
 * cannot be tied to one account and expire on their own.
 */
export async function clearDeletedAccountRateLimits(
  tx: Db,
  input: { email: string; userId: string }
): Promise<void> {
  await tx.run('DELETE FROM account_email_limits WHERE key IN (?, ?)', [
    `email:${digest(normalizeEmail(input.email))}`,
    accountMailRecipientKey(input.email),
  ]);
  await tx.run('DELETE FROM login_rate_limits WHERE key IN (?, ?)', [
    passwordEmailKey(input.email),
    twoFactorAccountKey(input.userId),
  ]);
}
