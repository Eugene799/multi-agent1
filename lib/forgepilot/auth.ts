import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  clearPasswordSignInRateLimit,
  clearTwoFactorSignInRateLimit,
} from './account-rate-limit';
import { INITIAL_AGENTS } from './config';
import { all, run, transaction, LEGACY_WORKSPACE_ID } from './db';
import { isPlatformAdminEmail } from './platform-admin';
import { recordAudit, type WorkspaceRole } from './store';

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
  /** True for platform owner/operator accounts that can open the admin dashboard. */
  isAdmin: boolean;
}

export class AuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_COOKIE = 'fp_session';

export function sessionCookieName() {
  return SESSION_COOKIE;
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, expected] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !expected) return false;
  const derived = scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (expectedBuffer.length !== derived.length) return false;
  return timingSafeEqual(derived, expectedBuffer);
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('hex')}`;
}

async function firstMembership(userId: string) {
  const rows = await all<{ workspace_id: string; role: string; name: string }>(
    `SELECT m.workspace_id, m.role, w.name
     FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.user_id = ?
     ORDER BY CASE WHEN m.workspace_id = (SELECT active_workspace_id FROM users WHERE id = ?) THEN 0 ELSE 1 END,
              w.created_at ASC, m.workspace_id ASC
     LIMIT 1`,
    [userId, userId]
  );
  return rows[0];
}

/** Builds the signed-in profile for the account's active workspace. */
export async function findSessionUser(userId: string): Promise<SessionUser | null> {
  const rows = await all<{ id: string; email: string; name: string | null }>(
    'SELECT id, email, name FROM users WHERE id = ?',
    [userId]
  );
  const row = rows[0];
  if (!row) return null;
  const membership = await firstMembership(userId);
  if (!membership) return null;
  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    workspaceId: String(membership.workspace_id),
    workspaceName: String(membership.name),
    role: String(membership.role) as WorkspaceRole,
    isAdmin: isPlatformAdminEmail(String(row.email)),
  };
}

/** Checks an account password without creating a session. */
export async function verifyUserPassword(userId: string, password: string): Promise<boolean> {
  const rows = await all<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = ?',
    [userId]
  );
  const row = rows[0];
  if (!row) return false;
  return verifyPassword(password ?? '', String(row.password_hash));
}

/** Records an account-level audit entry in the account's active workspace. */
export async function recordUserAudit(
  userId: string,
  action: string,
  detail: string
): Promise<void> {
  const membership = await firstMembership(userId);
  if (!membership) return;
  await recordAudit(String(membership.workspace_id), userId, action, detail);
}

export async function createAccount(input: {
  email: string;
  password: string;
  name?: string;
}, options: { emailVerified?: boolean } = {}): Promise<SessionUser> {
  const email = normalizeEmail(input.email ?? '');
  const password = input.password ?? '';
  const name = input.name?.trim() || null;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthError('Enter a valid email address.', 'invalid_email', 400);
  }
  if (password.length < 8) {
    throw new AuthError('Use a password of at least 8 characters.', 'weak_password', 400);
  }

  const existing = await all('SELECT id FROM users WHERE email = ?', [email]);
  if (existing.length > 0) {
    throw new AuthError('An account with that email already exists.', 'email_taken', 409);
  }

  const userId = newId('usr');
  const now = new Date().toISOString();
  const verifiedAt = options.emailVerified ? now : null;
  let workspaceId = '';

  await transaction(async (tx) => {
    await tx.run(
      'INSERT INTO users (id, email, name, password_hash, created_at, email_verified_at) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, email, name, hashPassword(password), now, verifiedAt]
    );

    const countRows = await tx.all<{ count: string | number }>(
      'SELECT COUNT(*) AS count FROM memberships'
    );
    const membershipCount = Number(countRows[0]?.count ?? 0);

    if (membershipCount === 0) {
      workspaceId = LEGACY_WORKSPACE_ID;
    } else {
      workspaceId = newId('ws');
      const workspaceName = name
        ? `${name}'s workspace`
        : email.split('@')[0] + "'s workspace";
      await tx.run('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)', [
        workspaceId,
        workspaceName,
        now,
      ]);
      for (const agent of INITIAL_AGENTS) {
        await tx.run(
          `INSERT INTO agents (workspace_id, id, data) VALUES (?, ?, ?)
           ON CONFLICT (workspace_id, id) DO NOTHING`,
          [workspaceId, agent.id, JSON.stringify(agent)]
        );
      }
    }

    await tx.run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [
      workspaceId,
      userId,
      'owner',
    ]);
  });

  await recordAudit(workspaceId, userId, 'account.created', `Signed up as ${email}`);

  const membership = await firstMembership(userId);

  return {
    id: userId,
    email,
    name,
    workspaceId,
    workspaceName: String(membership?.name ?? 'Workspace'),
    role: 'owner',
    isAdmin: isPlatformAdminEmail(email),
  };
}

export async function authenticate(email: string, password: string): Promise<SessionUser | null> {
  const rows = await all<{ id: string; email: string; name: string | null; password_hash: string }>(
    'SELECT id, email, name, password_hash FROM users WHERE email = ?',
    [normalizeEmail(email)]
  );
  const row = rows[0];
  if (!row) return null;
  if (!verifyPassword(password ?? '', String(row.password_hash))) return null;

  const membership = await firstMembership(String(row.id));
  if (!membership) return null;

  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    workspaceId: String(membership.workspace_id),
    workspaceName: String(membership.name),
    role: String(membership.role) as WorkspaceRole,
    isAdmin: isPlatformAdminEmail(String(row.email)),
  };
}

export async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  await run(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [hashToken(token), userId, now + SESSION_TTL_MS, new Date(now).toISOString()]
  );
  await run('DELETE FROM sessions WHERE expires_at < ?', [now]);
  return token;
}

export async function resolveSession(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const rows = await all<{
    id: string;
    email: string;
    name: string | null;
    workspace_id: string;
    role: string;
    workspace_name: string;
  }>(
    `SELECT u.id, u.email, u.name, m.workspace_id, m.role, w.name AS workspace_name
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN memberships m ON m.user_id = u.id
     JOIN workspaces w ON w.id = m.workspace_id
     WHERE s.token_hash = ? AND s.expires_at > ?
     ORDER BY CASE WHEN m.workspace_id = u.active_workspace_id THEN 0 ELSE 1 END,
              w.created_at ASC, m.workspace_id ASC
     LIMIT 1`,
    [hashToken(token), Date.now()]
  );
  const row = rows[0];
  if (!row) return null;

  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    workspaceId: String(row.workspace_id),
    workspaceName: String(row.workspace_name),
    role: String(row.role) as WorkspaceRole,
    isAdmin: isPlatformAdminEmail(String(row.email)),
  };
}

export async function destroySession(token: string | undefined): Promise<void> {
  if (!token) return;
  await run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
}

export interface PasswordResetRequest {
  token: string;
  email: string;
  name: string | null;
  expiresAt: number;
}

/**
 * Creates one reset link for the account with this email. Returns null when no
 * account exists, so the route can give the same reply for a known or unknown
 * address. Earlier tokens for the account stop working when a new one is made.
 */
export async function createPasswordResetToken(
  email: string,
  options: { now?: number; ttlMs?: number } = {}
): Promise<PasswordResetRequest | null> {
  const normalized = normalizeEmail(email);
  const rows = await all<{ id: string; email: string; name: string | null }>(
    'SELECT id, email, name FROM users WHERE email = ?',
    [normalized]
  );
  const user = rows[0];
  if (!user) return null;

  const now = options.now ?? Date.now();
  const expiresAt = now + (options.ttlMs ?? PASSWORD_RESET_TTL_MS);
  const token = randomBytes(32).toString('hex');

  await transaction(async (tx) => {
    await tx.run(
      'DELETE FROM password_reset_tokens WHERE user_id = ? OR expires_at <= ?',
      [String(user.id), now]
    );
    await tx.run(
      'INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [hashToken(token), String(user.id), expiresAt, new Date(now).toISOString()]
    );
  });

  return {
    token,
    email: String(user.email),
    name: user.name ? String(user.name) : null,
    expiresAt,
  };
}

/**
 * Uses one reset token to set a new password. The token is removed in the same
 * transaction, so a second use fails. Every existing session for the account is
 * removed so a stolen session cannot stay signed in after recovery.
 */
export async function resetPasswordWithToken(
  token: string,
  newPassword: string
): Promise<boolean> {
  const password = newPassword ?? '';
  if (password.length < 8) {
    throw new AuthError('Use a password of at least 8 characters.', 'weak_password', 400);
  }

  const rawToken = String(token ?? '').trim();
  if (!rawToken) return false;
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  let userId = '';
  let userEmail = '';
  let workspaceId = '';

  const changed = await transaction(async (tx) => {
    const rows = await tx.all<{ user_id: string; expires_at: number | string }>(
      'DELETE FROM password_reset_tokens WHERE token_hash = ? RETURNING user_id, expires_at',
      [tokenHash]
    );
    const row = rows[0];
    if (!row) return false;
    if (Number(row.expires_at) <= now) return false;

    userId = String(row.user_id);
    await tx.run(
      'UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?',
      [hashPassword(password), new Date(now).toISOString(), userId]
    );
    await tx.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
    const users = await tx.all<{ email: string }>('SELECT email FROM users WHERE id = ?', [
      userId,
    ]);
    userEmail = users[0] ? String(users[0].email) : '';
    const memberships = await tx.all<{ workspace_id: string }>(
      `SELECT m.workspace_id FROM memberships m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = ? ORDER BY w.created_at ASC LIMIT 1`,
      [userId]
    );
    workspaceId = memberships[0] ? String(memberships[0].workspace_id) : '';
    return true;
  });

  if (changed) {
    // Proving mailbox control with a reset link should end any sign-in lockout.
    if (userEmail) await clearPasswordSignInRateLimit(userEmail);
    await clearTwoFactorSignInRateLimit(userId);
  }
  if (changed && workspaceId) {
    await recordAudit(workspaceId, userId, 'account.password_reset', 'Password changed by reset link');
  }
  return changed;
}

export async function emailIsVerified(userId: string): Promise<boolean> {
  const rows = await all<{ email_verified_at: string | null }>(
    'SELECT email_verified_at FROM users WHERE id = ?',
    [userId]
  );
  return Boolean(rows[0]?.email_verified_at);
}

export interface EmailVerificationRequest {
  token: string;
  email: string;
  name: string | null;
  expiresAt: number;
}

/**
 * Creates one verification link for an unverified account. Returns null for an
 * unknown or already verified address, so callers give the same generic reply.
 */
export async function createEmailVerificationToken(
  email: string,
  options: { now?: number; ttlMs?: number } = {}
): Promise<EmailVerificationRequest | null> {
  const normalized = normalizeEmail(email);
  const rows = await all<{
    id: string;
    email: string;
    name: string | null;
    email_verified_at: string | null;
  }>('SELECT id, email, name, email_verified_at FROM users WHERE email = ?', [normalized]);
  const user = rows[0];
  if (!user || user.email_verified_at) return null;

  const now = options.now ?? Date.now();
  const expiresAt = now + (options.ttlMs ?? EMAIL_VERIFICATION_TTL_MS);
  const token = randomBytes(32).toString('hex');

  await transaction(async (tx) => {
    await tx.run('DELETE FROM email_verification_tokens WHERE user_id = ? OR expires_at <= ?', [
      String(user.id),
      now,
    ]);
    await tx.run(
      'INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [hashToken(token), String(user.id), expiresAt, new Date(now).toISOString()]
    );
  });

  return {
    token,
    email: String(user.email),
    name: user.name ? String(user.name) : null,
    expiresAt,
  };
}

export interface VerifiedEmailAccount {
  userId: string;
  email: string;
  workspaceId: string;
}

/**
 * Marks the account verified with a single-use token. The token is removed in
 * the same transaction, so a second use fails.
 */
export async function verifyEmailWithToken(
  token: string
): Promise<VerifiedEmailAccount | null> {
  const rawToken = String(token ?? '').trim();
  if (!rawToken) return null;
  const now = Date.now();

  const verified = await transaction<VerifiedEmailAccount | null>(async (tx) => {
    const rows = await tx.all<{ user_id: string; expires_at: number | string }>(
      'DELETE FROM email_verification_tokens WHERE token_hash = ? RETURNING user_id, expires_at',
      [hashToken(rawToken)]
    );
    const row = rows[0];
    if (!row || Number(row.expires_at) <= now) return null;

    const userId = String(row.user_id);
    await tx.run(
      'UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?',
      [new Date(now).toISOString(), userId]
    );
    const users = await tx.all<{ email: string }>('SELECT email FROM users WHERE id = ?', [
      userId,
    ]);
    const memberships = await tx.all<{ workspace_id: string }>(
      `SELECT m.workspace_id FROM memberships m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = ? ORDER BY w.created_at ASC LIMIT 1`,
      [userId]
    );
    return {
      userId,
      email: String(users[0]?.email ?? ''),
      workspaceId: memberships[0] ? String(memberships[0].workspace_id) : '',
    };
  });

  if (!verified) return null;
  if (verified.workspaceId) {
    await recordAudit(
      verified.workspaceId,
      verified.userId,
      'account.email_verified',
      `Verified ${verified.email}`
    );
  }
  return verified;
}

export function canWrite(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export function readSessionCookie(cookieHeader: string | null): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === SESSION_COOKIE) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

export function sessionCookieOptions(request: Request) {
  // A proxy can report https while the browser is on http (TLS terminated in front of
  // a plain-http origin). The Origin header is the browser's own scheme, so it wins.
  const origin = request.headers.get('origin');
  let clientProtocol: string | null = null;
  if (origin && origin !== 'null') {
    try {
      clientProtocol = new URL(origin).protocol;
    } catch {
      clientProtocol = null;
    }
  }

  const forwarded = request.headers.get('x-forwarded-proto');
  const https = clientProtocol
    ? clientProtocol === 'https:'
    : forwarded
      ? forwarded.split(',')[0].trim() === 'https'
      : new URL(request.url).protocol === 'https:';

  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure: https,
    maxAge: 60 * 60 * 24 * 30,
  };
}
