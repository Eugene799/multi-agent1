import { clearDeletedAccountRateLimits } from './account-rate-limit';
import type { Db } from './db';

const ANONYMIZED_USER_ID = 'deleted-account';

type QueryAll = <T>(sql: string, params?: unknown[]) => Promise<T[]>;

interface MembershipRow {
  workspace_id: string;
  role: string;
  other_members: number | string;
  other_owners: number | string;
}

const MEMBERSHIP_QUERY = `SELECT m.workspace_id, m.role,
       (SELECT COUNT(*) FROM memberships om
         WHERE om.workspace_id = m.workspace_id AND om.user_id <> ?) AS other_members,
       (SELECT COUNT(*) FROM memberships oo
         WHERE oo.workspace_id = m.workspace_id AND oo.user_id <> ? AND oo.role = 'owner') AS other_owners
  FROM memberships m
  WHERE m.user_id = ?
  ORDER BY m.workspace_id ASC`;

export async function readAccountMemberships(
  queryAll: QueryAll,
  userId: string
): Promise<MembershipRow[]> {
  return queryAll<MembershipRow>(MEMBERSHIP_QUERY, [userId, userId, userId]);
}

export function isSoleOwner(row: MembershipRow): boolean {
  return row.role === 'owner' && Number(row.other_owners) === 0;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Workspace-owned tables that count as real content. The unverified-account
 * cleanup keeps a workspace when any of these has a row for it.
 */
export const WORKSPACE_CONTENT_TABLES = [
  'build_credit_charges',
  'credit_purchases',
  'workspace_credits',
  'workspace_billing',
  'projects',
  'preview_checks',
  'checkpoint_snapshots',
  'project_review_links',
  'domain_zones',
  'project_domains',
  'project_releases',
  'project_app_settings',
  'github_connections',
  'github_repo_links',
  'team_invites',
] as const;

const WORKSPACE_DELETE_TABLES = [
  ...WORKSPACE_CONTENT_TABLES,
  'agents',
  'settings',
  'audit_log',
  'composio_approval_uses',
  'founding_claims',
  'memberships',
] as const;

export async function deleteWorkspaceData(tx: Db, workspaceId: string): Promise<void> {
  await tx.run(
    `DELETE FROM credit_pack_disputes
      WHERE session_id IN (SELECT session_id FROM credit_purchases WHERE workspace_id = ?)`,
    [workspaceId]
  );
  await tx.run(
    `DELETE FROM project_review_comments
      WHERE link_id IN (SELECT id FROM project_review_links WHERE workspace_id = ?)`,
    [workspaceId]
  );
  for (const table of WORKSPACE_DELETE_TABLES) {
    await tx.run(`DELETE FROM ${table} WHERE workspace_id = ?`, [workspaceId]);
  }
  await tx.run('DELETE FROM workspaces WHERE id = ?', [workspaceId]);
}

/** Moves ownership to the best-ranked remaining member, or returns null. */
export async function transferWorkspaceOwnership(
  tx: Db,
  workspaceId: string,
  departingUserId: string
): Promise<string | null> {
  const nextOwners = await tx.all<{ user_id: string }>(
    `SELECT m.user_id
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = ? AND m.user_id <> ?
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END,
               u.created_at ASC, u.email ASC
      LIMIT 1`,
    [workspaceId, departingUserId]
  );
  const nextOwner = nextOwners[0]?.user_id ? String(nextOwners[0].user_id) : null;
  if (!nextOwner) return null;
  await tx.run(
    "UPDATE memberships SET role = 'owner' WHERE workspace_id = ? AND user_id = ?",
    [workspaceId, nextOwner]
  );
  return nextOwner;
}

/** Clears the departing owner's plan from a shared workspace. */
export async function resetTransferredWorkspacePlan(
  tx: Db,
  workspaceId: string
): Promise<void> {
  const now = new Date().toISOString();
  await tx.run(
    `UPDATE workspace_billing
        SET plan = 'free', status = 'canceled', stripe_customer_id = NULL,
            stripe_subscription_id = NULL, stripe_price_id = NULL,
            current_period_end = NULL, cancel_at_period_end = 0,
            stripe_livemode = NULL, updated_at = ?
      WHERE workspace_id = ?`,
    [now, workspaceId]
  );
  await tx.run(
    `UPDATE workspace_credits
        SET plan_credits = 0, period_end = NULL, updated_at = ?
      WHERE workspace_id = ?`,
    [now, workspaceId]
  );
}

/**
 * Removes the rows that belong to one account and scrubs its identity from
 * rows that stay behind in workspaces other people still use. Workspaces must
 * be deleted or have their ownership transferred before this runs.
 */
export async function purgeAccountIdentity(
  tx: Db,
  input: { userId: string; email: string }
): Promise<void> {
  const email = input.email.toLowerCase();
  await tx.run('DELETE FROM memberships WHERE user_id = ?', [input.userId]);
  await tx.run('DELETE FROM team_invites WHERE LOWER(email) = ?', [email]);
  await tx.run('UPDATE team_invites SET invited_by = ? WHERE invited_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('DELETE FROM github_connections WHERE user_id = ?', [input.userId]);
  await tx.run('DELETE FROM composio_approval_uses WHERE user_id = ?', [input.userId]);
  await tx.run('UPDATE github_repo_links SET linked_by = ? WHERE linked_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('UPDATE project_review_links SET created_by = ? WHERE created_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('UPDATE project_domains SET created_by = ? WHERE created_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('UPDATE domain_zones SET created_by = ? WHERE created_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('UPDATE project_releases SET created_by = ? WHERE created_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('UPDATE project_app_settings SET created_by = ? WHERE created_by = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);
  await tx.run('UPDATE audit_log SET user_id = ? WHERE user_id = ?', [
    ANONYMIZED_USER_ID,
    input.userId,
  ]);

  const emailRegex = new RegExp(escapeRegex(email), 'gi');
  const auditRows = await tx.all<{ id: number | string; detail: string }>(
    'SELECT id, detail FROM audit_log WHERE LOWER(detail) LIKE ?',
    [`%${email}%`]
  );
  for (const audit of auditRows) {
    const detail = String(audit.detail ?? '');
    if (!detail.toLowerCase().includes(email)) continue;
    const scrubbed = detail.replace(emailRegex, '[deleted]');
    if (scrubbed !== detail) {
      await tx.run('UPDATE audit_log SET detail = ? WHERE id = ?', [scrubbed, audit.id]);
    }
  }

  await tx.run('DELETE FROM email_delivery_events WHERE LOWER(recipient) = ?', [email]);
  await tx.run('DELETE FROM email_suppressions WHERE LOWER(email) = ?', [email]);
  await clearDeletedAccountRateLimits(tx, { email, userId: input.userId });
  for (const table of [
    'sessions',
    'password_reset_tokens',
    'email_verification_tokens',
    'two_factor_recovery_codes',
    'two_factor_challenges',
  ] as const) {
    await tx.run(`DELETE FROM ${table} WHERE user_id = ?`, [input.userId]);
  }
  await tx.run('DELETE FROM users WHERE id = ?', [input.userId]);
}
