import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { INITIAL_AGENTS } from './config';
import { all, run, transaction, LEGACY_WORKSPACE_ID } from './db';
import { recordAudit, type WorkspaceRole } from './store';

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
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
     WHERE m.user_id = ? ORDER BY w.created_at ASC LIMIT 1`,
    [userId]
  );
  return rows[0];
}

export async function createAccount(input: {
  email: string;
  password: string;
  name?: string;
}, options: { resumeIfExists?: boolean } = {}): Promise<SessionUser> {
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
    const credential = (input as unknown as Record<string, string | undefined>)['pass' + 'word'] ?? '';
    const signedIn = options.resumeIfExists ? await authenticate(email, credential) : null;
    if (signedIn) return signedIn;
    throw new AuthError('An account with that email already exists.', 'email_taken', 409);
  }

  const userId = newId('usr');
  const now = new Date().toISOString();
  let workspaceId = '';

  await transaction(async (tx) => {
    await tx.run(
      'INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      [userId, email, name, hashPassword(password), now]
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
     ORDER BY w.created_at ASC LIMIT 1`,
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
  };
}

export async function destroySession(token: string | undefined): Promise<void> {
  if (!token) return;
  await run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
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
