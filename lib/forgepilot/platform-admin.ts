import { all } from './db';

/**
 * Platform owner accounts get complimentary access to every feature and can
 * open the platform admin dashboard. The address is a fixed default so the
 * owner keeps access before the first sign-in creates a database row; extra
 * operator addresses can be added with FORGEPILOT_ADMIN_EMAILS.
 */
export const PLATFORM_OWNER_EMAILS: readonly string[] = [
  'eugenemcmillian26@gmail.com',
];

export const COMPLIMENTARY_PLAN = 'pro' as const;

type AdminEnv = Record<string, string | undefined>;

function normalizeAdminEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function platformAdminEmails(env: AdminEnv = process.env): Set<string> {
  const emails = new Set<string>();
  for (const email of PLATFORM_OWNER_EMAILS) emails.add(normalizeAdminEmail(email));
  const extra = typeof env.FORGEPILOT_ADMIN_EMAILS === 'string'
    ? env.FORGEPILOT_ADMIN_EMAILS
    : '';
  for (const part of extra.split(/[;,\s]+/)) {
    const email = normalizeAdminEmail(part);
    if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) emails.add(email);
  }
  return emails;
}

/** True when the email is a platform owner or operator account. */
export function isPlatformAdminEmail(
  email: string | null | undefined,
  env: AdminEnv = process.env
): boolean {
  if (!email) return false;
  return platformAdminEmails(env).has(normalizeAdminEmail(email));
}

/**
 * True when a workspace belongs to a platform admin. The whole workspace gets
 * complimentary access, so members invited by the owner share the same plan.
 */
export async function isWorkspacePlatformAdmin(
  workspaceId: string,
  env: AdminEnv = process.env
): Promise<boolean> {
  if (!workspaceId) return false;
  const emails = [...platformAdminEmails(env)];
  if (emails.length === 0) return false;
  const placeholders = emails.map(() => '?').join(', ');
  const rows = await all<{ count: string | number }>(
    `SELECT COUNT(*) AS count
     FROM memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? AND LOWER(u.email) IN (${placeholders})`,
    [workspaceId, ...emails]
  );
  return Number(rows[0]?.count ?? 0) > 0;
}
