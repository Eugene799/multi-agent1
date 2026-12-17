import { all, isPostgres, run, transaction } from './db';
import { decryptGithubSecret, encryptGithubSecret } from './github-oauth';

export interface GithubConnection {
  workspaceId: string;
  userId: string;
  githubUserId: string;
  githubLogin: string;
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: string;
  scopes: string[];
}

export interface GithubConnectionInput {
  workspaceId: string;
  userId: string;
  githubUserId: string;
  githubLogin: string;
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: string;
  scopes: string[];
  encryptionSecret: string;
}

export interface GithubRepoLink {
  workspaceId: string;
  projectId: string;
  repoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  htmlUrl: string;
  privateRepo: boolean;
  linkedBy: string;
  linkedAt: string;
  branchName?: string;
  lastCommitSha?: string;
  lastCommitUrl?: string;
  lastPrUrl?: string;
  lastPrNumber?: number;
  lastPushedAt?: string;
  pushedPaths: string[];
}

export interface GithubRepoLinkInput {
  workspaceId: string;
  projectId: string;
  repoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  htmlUrl: string;
  privateRepo: boolean;
  linkedBy: string;
}

interface ConnectionRow {
  workspace_id: string;
  user_id: string;
  github_user_id: string;
  github_login: string;
  token_encrypted: string;
  refresh_encrypted: string | null;
  token_expires_at: string | null;
  scopes: string;
}

interface RepoLinkRow {
  workspace_id: string;
  project_id: string;
  repo_id: string;
  owner: string;
  name: string;
  default_branch: string;
  html_url: string;
  private: number | string | boolean;
  linked_by: string;
  linked_at: string;
  branch_name: string | null;
  last_commit_sha: string | null;
  last_commit_url: string | null;
  last_pr_url: string | null;
  last_pr_number: number | string | null;
  last_pushed_at: string | null;
  pushed_paths: string | null;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

function optionalString(value: string | null | undefined): string | undefined {
  return value === null || value === undefined || value === '' ? undefined : value;
}

function rowToRepoLink(row: RepoLinkRow): GithubRepoLink {
  return {
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    repoId: String(row.repo_id),
    owner: String(row.owner),
    name: String(row.name),
    defaultBranch: String(row.default_branch),
    htmlUrl: String(row.html_url),
    privateRepo: Boolean(Number(row.private)),
    linkedBy: String(row.linked_by),
    linkedAt: String(row.linked_at),
    branchName: optionalString(row.branch_name),
    lastCommitSha: optionalString(row.last_commit_sha),
    lastCommitUrl: optionalString(row.last_commit_url),
    lastPrUrl: optionalString(row.last_pr_url),
    lastPrNumber:
      row.last_pr_number === null || row.last_pr_number === undefined
        ? undefined
        : Number(row.last_pr_number),
    lastPushedAt: optionalString(row.last_pushed_at),
    pushedPaths: parseStringArray(row.pushed_paths),
  };
}

export async function saveGithubConnection(
  input: GithubConnectionInput
): Promise<void> {
  const now = new Date().toISOString();
  const tokenEncrypted = encryptGithubSecret(input.accessToken, input.encryptionSecret);
  const refreshEncrypted = input.refreshToken
    ? encryptGithubSecret(input.refreshToken, input.encryptionSecret)
    : null;
  await run(
    `INSERT INTO github_connections
       (workspace_id, user_id, github_user_id, github_login, token_encrypted,
        refresh_encrypted, token_expires_at, scopes, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET
       github_user_id = excluded.github_user_id,
       github_login = excluded.github_login,
       token_encrypted = excluded.token_encrypted,
       refresh_encrypted = excluded.refresh_encrypted,
       token_expires_at = excluded.token_expires_at,
       scopes = excluded.scopes,
       updated_at = excluded.updated_at`,
    [
      input.workspaceId,
      input.userId,
      input.githubUserId,
      input.githubLogin,
      tokenEncrypted,
      refreshEncrypted,
      input.tokenExpiresAt ?? null,
      JSON.stringify(input.scopes),
      now,
      now,
    ]
  );
}

export async function getGithubConnection(
  workspaceId: string,
  userId: string,
  encryptionSecret: string
): Promise<GithubConnection | null> {
  const rows = await all<ConnectionRow>(
    `SELECT workspace_id, user_id, github_user_id, github_login, token_encrypted,
            refresh_encrypted, token_expires_at, scopes
     FROM github_connections
     WHERE workspace_id = ? AND user_id = ?`,
    [workspaceId, userId]
  );
  const row = rows[0];
  if (!row) return null;
  try {
    const accessToken = decryptGithubSecret(String(row.token_encrypted), encryptionSecret);
    const refreshToken = row.refresh_encrypted
      ? decryptGithubSecret(String(row.refresh_encrypted), encryptionSecret)
      : undefined;
    return {
      workspaceId: String(row.workspace_id),
      userId: String(row.user_id),
      githubUserId: String(row.github_user_id),
      githubLogin: String(row.github_login),
      accessToken,
      refreshToken,
      tokenExpiresAt: optionalString(row.token_expires_at),
      scopes: parseStringArray(row.scopes),
    };
  } catch {
    // A key change or damaged row must not crash the page. The user can
    // reconnect GitHub, which replaces the unreadable token.
    return null;
  }
}

export async function deleteGithubConnection(
  workspaceId: string,
  userId: string
): Promise<void> {
  await run('DELETE FROM github_connections WHERE workspace_id = ? AND user_id = ?', [
    workspaceId,
    userId,
  ]);
}

export async function getGithubRepoLink(
  workspaceId: string,
  projectId: string
): Promise<GithubRepoLink | null> {
  const rows = await all<RepoLinkRow>(
    `SELECT * FROM github_repo_links WHERE workspace_id = ? AND project_id = ?`,
    [workspaceId, projectId]
  );
  return rows[0] ? rowToRepoLink(rows[0]) : null;
}

export async function saveGithubRepoLink(
  input: GithubRepoLinkInput
): Promise<GithubRepoLink> {
  const now = new Date().toISOString();
  const keepHistory = 'CASE WHEN github_repo_links.repo_id = excluded.repo_id';
  return transaction(async (tx) => {
    await tx.run(
      `INSERT INTO github_repo_links
         (workspace_id, project_id, repo_id, owner, name, default_branch, html_url,
          private, linked_by, linked_at, branch_name, last_commit_sha,
          last_commit_url, last_pr_url, last_pr_number, last_pushed_at, pushed_paths)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, '[]')
       ON CONFLICT (workspace_id, project_id) DO UPDATE SET
         repo_id = excluded.repo_id,
         owner = excluded.owner,
         name = excluded.name,
         default_branch = excluded.default_branch,
         html_url = excluded.html_url,
         private = excluded.private,
         linked_by = excluded.linked_by,
         linked_at = excluded.linked_at,
         branch_name = ${keepHistory} THEN github_repo_links.branch_name ELSE NULL END,
         last_commit_sha = ${keepHistory} THEN github_repo_links.last_commit_sha ELSE NULL END,
         last_commit_url = ${keepHistory} THEN github_repo_links.last_commit_url ELSE NULL END,
         last_pr_url = ${keepHistory} THEN github_repo_links.last_pr_url ELSE NULL END,
         last_pr_number = ${keepHistory} THEN github_repo_links.last_pr_number ELSE NULL END,
         last_pushed_at = ${keepHistory} THEN github_repo_links.last_pushed_at ELSE NULL END,
         pushed_paths = ${keepHistory} THEN github_repo_links.pushed_paths ELSE '[]' END`,
      [
        input.workspaceId,
        input.projectId,
        input.repoId,
        input.owner,
        input.name,
        input.defaultBranch,
        input.htmlUrl,
        input.privateRepo ? 1 : 0,
        input.linkedBy,
        now,
      ]
    );
    const saved = await tx.all<RepoLinkRow>(
      `SELECT * FROM github_repo_links WHERE workspace_id = ? AND project_id = ?`,
      [input.workspaceId, input.projectId]
    );
    return rowToRepoLink(saved[0]);
  });
}

export async function deleteGithubRepoLink(
  workspaceId: string,
  projectId: string
): Promise<void> {
  await run('DELETE FROM github_repo_links WHERE workspace_id = ? AND project_id = ?', [
    workspaceId,
    projectId,
  ]);
}

export async function recordGithubPush(input: {
  workspaceId: string;
  projectId: string;
  repoId: string;
  branchName: string;
  commitSha: string;
  commitUrl?: string;
  prUrl?: string;
  prNumber?: number;
  pushedAt: string;
  pushedPaths: string[];
}): Promise<boolean> {
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  return transaction(async (tx) => {
    const rows = await tx.all<{ repo_id: string }>(
      `SELECT repo_id FROM github_repo_links
       WHERE workspace_id = ? AND project_id = ?${lockClause}`,
      [input.workspaceId, input.projectId]
    );
    if (!rows[0] || String(rows[0].repo_id) !== input.repoId) return false;
    await tx.run(
      `UPDATE github_repo_links
       SET branch_name = ?, last_commit_sha = ?, last_commit_url = ?, last_pr_url = ?,
           last_pr_number = ?, last_pushed_at = ?, pushed_paths = ?
       WHERE workspace_id = ? AND project_id = ? AND repo_id = ?`,
      [
        input.branchName,
        input.commitSha,
        input.commitUrl ?? null,
        input.prUrl ?? null,
        input.prNumber ?? null,
        input.pushedAt,
        JSON.stringify(input.pushedPaths),
        input.workspaceId,
        input.projectId,
        input.repoId,
      ]
    );
    return true;
  });
}

// A large push can upload hundreds of blobs one after another. Keep the lease
// longer than the slowest normal push so a second request cannot start early.
export const GITHUB_PUSH_LEASE_TTL_MS = 15 * 60_000;

export interface GithubPushClaim {
  acquired: boolean;
  retryAfterSeconds: number;
}

interface PushLeaseRow {
  owner?: string;
  expiresAt?: number;
}

function pushLeaseKey(projectId: string): string {
  return `githubPushLease.${projectId}`;
}

function parseLease(value: unknown): PushLeaseRow {
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as PushLeaseRow) : {};
  } catch {
    return {};
  }
}

export async function claimGithubPush(
  workspaceId: string,
  projectId: string,
  owner: string
): Promise<GithubPushClaim> {
  const now = Date.now();
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  const key = pushLeaseKey(projectId);
  return transaction(async (tx) => {
    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO NOTHING`,
      [workspaceId, key, '{}']
    );
    const rows = await tx.all<{ value: string }>(
      `SELECT value FROM settings WHERE workspace_id = ? AND key = ?${lockClause}`,
      [workspaceId, key]
    );
    const lease = parseLease(rows[0]?.value);
    if (typeof lease.expiresAt === 'number' && lease.expiresAt > now) {
      return {
        acquired: false,
        retryAfterSeconds: Math.max(1, Math.ceil((lease.expiresAt - now) / 1000)),
      };
    }
    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
      [workspaceId, key, JSON.stringify({ owner, expiresAt: now + GITHUB_PUSH_LEASE_TTL_MS })]
    );
    return { acquired: true, retryAfterSeconds: 0 };
  });
}

export async function releaseGithubPushLease(
  workspaceId: string,
  projectId: string,
  owner: string
): Promise<void> {
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  const key = pushLeaseKey(projectId);
  await transaction(async (tx) => {
    const rows = await tx.all<{ value: string }>(
      `SELECT value FROM settings WHERE workspace_id = ? AND key = ?${lockClause}`,
      [workspaceId, key]
    );
    const lease = parseLease(rows[0]?.value);
    if (lease.owner !== owner) return;
    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
      [workspaceId, key, '{}']
    );
  });
}
