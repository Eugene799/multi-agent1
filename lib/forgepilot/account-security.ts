import { randomBytes } from 'node:crypto';
import { AuthError, recordUserAudit, verifyUserPassword } from './auth';
import { all, isPostgres, run, transaction } from './db';
import {
  buildOtpauthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashChallengeToken,
  hashRecoveryCode,
  LOGIN_CHALLENGE_MAX_ATTEMPTS,
  LOGIN_CHALLENGE_TTL_MS,
  looksLikeTotpCode,
  normalizeRecoveryCode,
  verifyTotpCode,
} from './two-factor';

export interface TwoFactorStatus {
  enabled: boolean;
  recoveryCodesRemaining: number;
}

export async function twoFactorStatus(userId: string): Promise<TwoFactorStatus> {
  const rows = await all<{
    two_factor_secret: string | null;
    two_factor_enabled_at: string | null;
  }>('SELECT two_factor_secret, two_factor_enabled_at FROM users WHERE id = ?', [userId]);
  const row = rows[0];
  const enabled = Boolean(row?.two_factor_secret && row.two_factor_enabled_at);
  if (!enabled) return { enabled: false, recoveryCodesRemaining: 0 };
  const counts = await all<{ count: string | number }>(
    'SELECT COUNT(*) AS count FROM two_factor_recovery_codes WHERE user_id = ? AND used_at IS NULL',
    [userId]
  );
  return { enabled: true, recoveryCodesRemaining: Number(counts[0]?.count ?? 0) };
}

export async function twoFactorEnabled(userId: string): Promise<boolean> {
  const rows = await all<{
    two_factor_secret: string | null;
    two_factor_enabled_at: string | null;
  }>('SELECT two_factor_secret, two_factor_enabled_at FROM users WHERE id = ?', [userId]);
  const row = rows[0];
  return Boolean(row?.two_factor_secret && row.two_factor_enabled_at);
}

export interface TwoFactorSetup {
  secret: string;
  otpauthUri: string;
  account: string;
}

/**
 * Makes a fresh authenticator secret and holds it as pending until the person
 * proves they can generate a code from it. The pending secret is never sent
 * again after this reply.
 */
export async function startTwoFactorSetup(userId: string): Promise<TwoFactorSetup> {
  const rows = await all<{
    email: string;
    two_factor_secret: string | null;
    two_factor_enabled_at: string | null;
  }>('SELECT email, two_factor_secret, two_factor_enabled_at FROM users WHERE id = ?', [userId]);
  const user = rows[0];
  if (!user) throw new AuthError('Sign in to set up two-step sign-in.', 'unauthenticated', 401);
  if (user.two_factor_secret && user.two_factor_enabled_at) {
    throw new AuthError(
      'Two-step sign-in is already on for this account.',
      'two_factor_already_enabled',
      409
    );
  }
  const secret = generateTotpSecret();
  await run('UPDATE users SET two_factor_pending_secret = ? WHERE id = ?', [secret, userId]);
  return {
    secret,
    otpauthUri: buildOtpauthUri(String(user.email), secret),
    account: String(user.email),
  };
}

/**
 * Turns on two-step sign-in after checking the first code from the pending
 * secret. Recovery codes are returned once in plain text; only their hashes
 * are stored, and every code works one time.
 */
export async function enableTwoFactor(
  userId: string,
  rawCode: string,
  options: { now?: number } = {}
): Promise<{ recoveryCodes: string[] }> {
  const now = options.now ?? Date.now();
  const rows = await all<{
    two_factor_secret: string | null;
    two_factor_enabled_at: string | null;
    two_factor_pending_secret: string | null;
  }>(
    'SELECT two_factor_secret, two_factor_enabled_at, two_factor_pending_secret FROM users WHERE id = ?',
    [userId]
  );
  const user = rows[0];
  if (!user) throw new AuthError('Sign in to set up two-step sign-in.', 'unauthenticated', 401);
  if (user.two_factor_secret && user.two_factor_enabled_at) {
    throw new AuthError(
      'Two-step sign-in is already on for this account.',
      'two_factor_already_enabled',
      409
    );
  }
  const pending = user.two_factor_pending_secret ? String(user.two_factor_pending_secret) : '';
  if (!pending) {
    throw new AuthError(
      'Start the two-step sign-in setup first.',
      'two_factor_setup_missing',
      400
    );
  }
  const step = verifyTotpCode(pending, rawCode, { time: now });
  if (step === null) {
    throw new AuthError(
      'That code did not match. Enter the newest 6-digit code from your authenticator app.',
      'invalid_two_factor_code',
      400
    );
  }

  const recoveryCodes = generateRecoveryCodes();
  const enabledAt = new Date(now).toISOString();
  await transaction(async (tx) => {
    await tx.run(
      `UPDATE users
       SET two_factor_secret = ?, two_factor_pending_secret = NULL,
           two_factor_enabled_at = ?, two_factor_last_used_step = NULL
       WHERE id = ?`,
      [pending, enabledAt, userId]
    );
    await tx.run('DELETE FROM two_factor_recovery_codes WHERE user_id = ?', [userId]);
    await tx.run('DELETE FROM two_factor_challenges WHERE user_id = ?', [userId]);
    for (const code of recoveryCodes) {
      await tx.run(
        'INSERT INTO two_factor_recovery_codes (code_hash, user_id, created_at) VALUES (?, ?, ?)',
        [hashRecoveryCode(userId, code), userId, enabledAt]
      );
    }
  });

  await recordUserAudit(userId, 'security.two_factor_enabled', 'Two-step sign-in turned on');
  return { recoveryCodes };
}

/** Turns off two-step sign-in after the account password is confirmed again. */
export async function disableTwoFactor(userId: string, password: string): Promise<void> {
  if (!(await verifyUserPassword(userId, password))) {
    throw new AuthError('The password is not correct.', 'invalid_password', 400);
  }
  await transaction(async (tx) => {
    await tx.run(
      `UPDATE users
       SET two_factor_secret = NULL, two_factor_pending_secret = NULL,
           two_factor_enabled_at = NULL, two_factor_last_used_step = NULL
       WHERE id = ?`,
      [userId]
    );
    await tx.run('DELETE FROM two_factor_recovery_codes WHERE user_id = ?', [userId]);
    await tx.run('DELETE FROM two_factor_challenges WHERE user_id = ?', [userId]);
  });
  await recordUserAudit(userId, 'security.two_factor_disabled', 'Two-step sign-in turned off');
}

export interface LoginChallenge {
  token: string;
  expiresAt: number;
}

/**
 * Issues a short-lived second-step ticket after the password was correct.
 * The ticket is not a session: it only allows code checks for one account.
 */
export async function createLoginChallenge(
  userId: string,
  options: { now?: number } = {}
): Promise<LoginChallenge> {
  const now = options.now ?? Date.now();
  const expiresAt = now + LOGIN_CHALLENGE_TTL_MS;
  const token = randomBytes(32).toString('hex');
  const tokenHash = hashChallengeToken(token);
  await transaction(async (tx) => {
    await tx.run('DELETE FROM two_factor_challenges WHERE expires_at <= ?', [now]);
    await tx.run(
      `INSERT INTO two_factor_challenges (token_hash, user_id, expires_at, attempts, created_at)
       VALUES (?, ?, ?, 0, ?)`,
      [tokenHash, userId, expiresAt, new Date(now).toISOString()]
    );
  });
  return { token, expiresAt };
}

/** Returns the account behind a live sign-in challenge token, without using a code. */
export async function findLoginChallengeUserId(
  rawToken: string,
  options: { now?: number } = {}
): Promise<string | null> {
  const token = String(rawToken ?? '').trim();
  if (!token) return null;
  const now = options.now ?? Date.now();
  const rows = await all<{ user_id: string }>(
    'SELECT user_id FROM two_factor_challenges WHERE token_hash = ? AND expires_at > ?',
    [hashChallengeToken(token), now]
  );
  return rows[0] ? String(rows[0].user_id) : null;
}

export type LoginChallengeResult =
  | { ok: true; userId: string; method: 'totp' | 'recovery_code' }
  | {
      ok: false;
      code: 'invalid_challenge' | 'invalid_code' | 'too_many_attempts';
      message: string;
      attemptsRemaining?: number;
    };

/**
 * Checks the second step: a 6-digit authenticator code or one unused recovery
 * code. A challenge works once, expires after 10 minutes, and stops after 5
 * wrong codes. An authenticator code already used before is refused.
 */
export async function verifyLoginChallenge(
  rawToken: string,
  rawCode: string,
  options: { now?: number } = {}
): Promise<LoginChallengeResult> {
  const token = String(rawToken ?? '').trim();
  const now = options.now ?? Date.now();
  const invalid: LoginChallengeResult = {
    ok: false,
    code: 'invalid_challenge',
    message: 'This sign-in attempt expired or is not valid. Sign in with your password again.',
  };
  if (!token) return invalid;
  const tokenHash = hashChallengeToken(token);

  return transaction(async (tx) => {
    // Lock the challenge and account rows on Postgres so parallel guesses
    // share one attempt count and parallel uses of one code see the new step.
    // SQLite transactions are already serialized by the store queue.
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const rows = await tx.all<{
      user_id: string;
      expires_at: number | string;
      attempts: number | string;
      two_factor_secret: string | null;
      two_factor_last_used_step: number | string | null;
    }>(
      `SELECT c.user_id, c.expires_at, c.attempts, u.two_factor_secret, u.two_factor_last_used_step
       FROM two_factor_challenges c
       JOIN users u ON u.id = c.user_id
       WHERE c.token_hash = ?${lock}`,
      [tokenHash]
    );
    const row = rows[0];
    if (!row) return invalid;
    if (Number(row.expires_at) <= now || !row.two_factor_secret) {
      await tx.run('DELETE FROM two_factor_challenges WHERE token_hash = ?', [tokenHash]);
      return invalid;
    }

    const userId = String(row.user_id);
    const attempts = Number(row.attempts ?? 0);
    const secret = String(row.two_factor_secret);
    const lastStep =
      row.two_factor_last_used_step === null || row.two_factor_last_used_step === undefined
        ? undefined
        : Number(row.two_factor_last_used_step);
    const code = String(rawCode ?? '').trim();

    const step = verifyTotpCode(secret, code, { time: now, minStep: lastStep });
    if (step !== null) {
      await tx.run('DELETE FROM two_factor_challenges WHERE token_hash = ?', [tokenHash]);
      await tx.run('UPDATE users SET two_factor_last_used_step = ? WHERE id = ?', [step, userId]);
      return { ok: true, userId, method: 'totp' };
    }

    if (!looksLikeTotpCode(code)) {
      const normalized = normalizeRecoveryCode(code);
      if (normalized.length >= 8) {
        const deleted = await tx.all<{ code_hash: string }>(
          `DELETE FROM two_factor_recovery_codes
           WHERE code_hash = ? AND user_id = ? AND used_at IS NULL
           RETURNING code_hash`,
          [hashRecoveryCode(userId, normalized), userId]
        );
        if (deleted.length > 0) {
          await tx.run('DELETE FROM two_factor_challenges WHERE token_hash = ?', [tokenHash]);
          return { ok: true, userId, method: 'recovery_code' };
        }
      }
    }

    const nextAttempts = attempts + 1;
    if (nextAttempts >= LOGIN_CHALLENGE_MAX_ATTEMPTS) {
      await tx.run('DELETE FROM two_factor_challenges WHERE token_hash = ?', [tokenHash]);
      return {
        ok: false,
        code: 'too_many_attempts',
        message: 'Too many wrong codes. Sign in with your password again to get a new prompt.',
      };
    }
    await tx.run('UPDATE two_factor_challenges SET attempts = ? WHERE token_hash = ?', [
      nextAttempts,
      tokenHash,
    ]);
    return {
      ok: false,
      code: 'invalid_code',
      message: `That code did not match. ${LOGIN_CHALLENGE_MAX_ATTEMPTS - nextAttempts} tries left.`,
      attemptsRemaining: LOGIN_CHALLENGE_MAX_ATTEMPTS - nextAttempts,
    };
  });
}
