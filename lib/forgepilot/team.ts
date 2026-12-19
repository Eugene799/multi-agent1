import { createHash, randomBytes } from 'node:crypto';
import { all, isPostgres, run, transaction } from './db';
import { recordAudit, type WorkspaceRole } from './store';

export const TEAM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export type TeamInviteRole = 'admin' | 'member' | 'viewer';
export const TEAM_INVITE_ROLES: TeamInviteRole[] = ['admin', 'member', 'viewer'];

export class TeamError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'TeamError';
  }
}

export function isTeamInviteRole(value: unknown): value is TeamInviteRole {
  return value === 'admin' || value === 'member' || value === 'viewer';
}

export function normalizeTeamEmail(email: string): string {
  return String(email ?? '')
    .trim()
    .toLowerCase();
}

function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newInviteId(): string {
  return `inv_${randomBytes(9).toString('hex')}`;
}

export interface TeamMember {
  userId: string;
  email: string;
  name: string | null;
  role: WorkspaceRole;
}

export async function listTeamMembers(workspaceId: string): Promise<TeamMember[]> {
  const rows = await all<{
    user_id: string;
    email: string;
    name: string | null;
    role: string;
  }>(
    `SELECT u.id AS user_id, u.email, u.name, m.role
     FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ?
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END,
              u.email ASC`,
    [workspaceId]
  );
  return rows.map((row) => ({
    userId: String(row.user_id),
    email: String(row.email),
    name: row.name ? String(row.name) : null,
    role: String(row.role) as WorkspaceRole,
  }));
}

export async function workspaceMemberExists(workspaceId: string, email: string): Promise<boolean> {
  const rows = await all<{ id: string }>(
    `SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? AND LOWER(u.email) = ? LIMIT 1`,
    [workspaceId, normalizeTeamEmail(email)]
  );
  return rows.length > 0;
}

export interface TeamInviteSummary {
  id: string;
  email: string;
  role: TeamInviteRole;
  expiresAt: number;
  createdAt: string;
  invitedByEmail: string | null;
  invitedByName: string | null;
}

export async function listTeamInvites(
  workspaceId: string,
  now: number = Date.now()
): Promise<TeamInviteSummary[]> {
  const rows = await all<{
    id: string;
    email: string;
    role: string;
    expires_at: number | string;
    created_at: string;
    invited_by_email: string | null;
    invited_by_name: string | null;
  }>(
    `SELECT i.id, i.email, i.role, i.expires_at, i.created_at,
            u.email AS invited_by_email, u.name AS invited_by_name
     FROM team_invites i LEFT JOIN users u ON u.id = i.invited_by
     WHERE i.workspace_id = ? AND i.expires_at > ?
     ORDER BY i.created_at DESC, i.id ASC`,
    [workspaceId, now]
  );
  return rows.map((row) => ({
    id: String(row.id),
    email: String(row.email),
    role: String(row.role) as TeamInviteRole,
    expiresAt: Number(row.expires_at),
    createdAt: String(row.created_at),
    invitedByEmail: row.invited_by_email ? String(row.invited_by_email) : null,
    invitedByName: row.invited_by_name ? String(row.invited_by_name) : null,
  }));
}

/**
 * Creates a single-use invite for an email address and role. A new invite for
 * the same address replaces the earlier pending one. Only the token hash is
 * stored; the plain token goes into the invite link and the email.
 */
export async function createTeamInvite(input: {
  workspaceId: string;
  invitedBy: string;
  email: string;
  role: TeamInviteRole;
  now?: number;
}): Promise<{ invite: TeamInviteSummary; token: string }> {
  const email = normalizeTeamEmail(input.email);
  const now = input.now ?? Date.now();
  const expiresAt = now + TEAM_INVITE_TTL_MS;
  const createdAt = new Date(now).toISOString();
  const id = newInviteId();
  const token = randomBytes(32).toString('hex');

  await transaction(async (tx) => {
    // Serialize invite changes for one workspace on Postgres so two parallel
    // requests cannot both pass the checks and leave two pending invites.
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    await tx.all(`SELECT id FROM workspaces WHERE id = ?${lock}`, [input.workspaceId]);
    const member = await tx.all<{ id: string }>(
      `SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? AND LOWER(u.email) = ? LIMIT 1`,
      [input.workspaceId, email]
    );
    if (member.length > 0) {
      throw new TeamError(
        'That email already belongs to a member of this workspace.',
        'already_member',
        409
      );
    }
    await tx.run(
      'DELETE FROM team_invites WHERE workspace_id = ? AND (email = ? OR expires_at <= ?)',
      [input.workspaceId, email, now]
    );
    await tx.run(
      `INSERT INTO team_invites (id, workspace_id, email, role, token_hash, invited_by, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, input.workspaceId, email, input.role, hashInviteToken(token), input.invitedBy, expiresAt, createdAt]
    );
  });

  const inviter = await all<{ email: string; name: string | null }>(
    'SELECT email, name FROM users WHERE id = ?',
    [input.invitedBy]
  );
  return {
    token,
    invite: {
      id,
      email,
      role: input.role,
      expiresAt,
      createdAt,
      invitedByEmail: inviter[0]?.email ? String(inviter[0].email) : null,
      invitedByName: inviter[0]?.name ? String(inviter[0].name) : null,
    },
  };
}

/** Removes one pending invite from this workspace and returns its email. */
export async function revokeTeamInvite(
  workspaceId: string,
  inviteId: string
): Promise<string | null> {
  const rows = await all<{ email: string }>(
    'DELETE FROM team_invites WHERE id = ? AND workspace_id = ? RETURNING email',
    [inviteId, workspaceId]
  );
  return rows[0] ? String(rows[0].email) : null;
}

export interface TeamInviteLookup {
  email: string;
  role: TeamInviteRole;
  workspaceName: string;
  expiresAt: number;
}

/** Public lookup for an invite link: shows only the address, role and workspace. */
export async function lookupTeamInvite(
  rawToken: string,
  now: number = Date.now()
): Promise<TeamInviteLookup | null> {
  const token = String(rawToken ?? '').trim();
  if (!token) return null;
  const tokenHash = hashInviteToken(token);
  const rows = await all<{
    email: string;
    role: string;
    expires_at: number | string;
    workspace_name: string;
  }>(
    `SELECT i.email, i.role, i.expires_at, w.name AS workspace_name
     FROM team_invites i JOIN workspaces w ON w.id = i.workspace_id
     WHERE i.token_hash = ?`,
    [tokenHash]
  );
  const row = rows[0];
  if (!row) return null;
  if (Number(row.expires_at) <= now) {
    await run('DELETE FROM team_invites WHERE token_hash = ?', [tokenHash]);
    return null;
  }
  return {
    email: String(row.email),
    role: String(row.role) as TeamInviteRole,
    workspaceName: String(row.workspace_name),
    expiresAt: Number(row.expires_at),
  };
}

export interface AcceptedTeamInvite {
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
  email: string;
}

/**
 * Accepts an invite for the signed-in account. The invite email must match
 * the account email. The invite is consumed in the same transaction that adds
 * the membership, and the workspace becomes the account's active workspace.
 */
export async function acceptTeamInvite(input: {
  token: string;
  userId: string;
  userEmail: string;
  now?: number;
}): Promise<AcceptedTeamInvite> {
  const rawToken = String(input.token ?? '').trim();
  if (!rawToken) {
    throw new TeamError('This invite link is invalid or has expired.', 'invalid_invite', 400);
  }
  const now = input.now ?? Date.now();
  const tokenHash = hashInviteToken(rawToken);
  const userEmail = normalizeTeamEmail(input.userEmail);

  const accepted = await transaction<AcceptedTeamInvite | null>(async (tx) => {
    const rows = await tx.all<{
      workspace_id: string;
      email: string;
      role: string;
      expires_at: number | string;
    }>(
      'SELECT workspace_id, email, role, expires_at FROM team_invites WHERE token_hash = ?',
      [tokenHash]
    );
    const invite = rows[0];
    if (!invite) return null;
    if (Number(invite.expires_at) <= now) {
      await tx.run('DELETE FROM team_invites WHERE token_hash = ?', [tokenHash]);
      return null;
    }
    if (normalizeTeamEmail(String(invite.email)) !== userEmail) {
      throw new TeamError(
        `This invite is for ${String(invite.email)}. Sign in with that email to accept it.`,
        'invite_email_mismatch',
        403
      );
    }
    const deleted = await tx.all<{ id: string }>(
      'DELETE FROM team_invites WHERE token_hash = ? RETURNING id',
      [tokenHash]
    );
    if (deleted.length === 0) return null;

    const workspaceId = String(invite.workspace_id);
    const existing = await tx.all<{ role: string }>(
      'SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?',
      [workspaceId, input.userId]
    );
    let role = String(invite.role);
    if (existing.length === 0) {
      await tx.run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [
        workspaceId,
        input.userId,
        role,
      ]);
    } else {
      role = String(existing[0].role);
    }
    await tx.run('UPDATE users SET active_workspace_id = ? WHERE id = ?', [
      workspaceId,
      input.userId,
    ]);
    const workspaces = await tx.all<{ name: string }>(
      'SELECT name FROM workspaces WHERE id = ?',
      [workspaceId]
    );
    return {
      workspaceId,
      workspaceName: String(workspaces[0]?.name ?? 'Workspace'),
      role: role as WorkspaceRole,
      email: String(invite.email),
    };
  });

  if (!accepted) {
    throw new TeamError(
      'This invite link is invalid or has expired. Ask the workspace owner for a new invite.',
      'invalid_invite',
      400
    );
  }
  await recordAudit(
    accepted.workspaceId,
    input.userId,
    'team.invite_accepted',
    `Joined ${accepted.email} as ${accepted.role}`
  );
  return accepted;
}

export interface UserWorkspace {
  id: string;
  name: string;
  role: WorkspaceRole;
}

export async function listUserWorkspaces(userId: string): Promise<UserWorkspace[]> {
  const rows = await all<{ id: string; name: string; role: string }>(
    `SELECT w.id, w.name, m.role
     FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.user_id = ?
     ORDER BY w.created_at ASC, w.id ASC`,
    [userId]
  );
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    role: String(row.role) as WorkspaceRole,
  }));
}

/** Makes another workspace of this account active after checking membership. */
export async function switchActiveWorkspace(
  userId: string,
  workspaceId: string
): Promise<boolean> {
  const rows = await all<{ workspace_id: string }>(
    'SELECT workspace_id FROM memberships WHERE user_id = ? AND workspace_id = ?',
    [userId, workspaceId]
  );
  if (rows.length === 0) return false;
  await run('UPDATE users SET active_workspace_id = ? WHERE id = ?', [workspaceId, userId]);
  return true;
}
