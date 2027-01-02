import { INITIAL_AGENTS, PLATFORM_CONFIG } from './config';
import { refundFailedModelBuildCreditsInTransaction } from './credits';
import {
  all,
  isPostgres,
  run,
  transaction,
  LEGACY_WORKSPACE_ID,
  resetStoreForTests,
  type Db,
} from './db';
import { isLegacySeededDemoProjectId } from './legacy-data-cleanup';
import { sanitizeStoredProject } from './stored-record-drift';
import { logError } from './logger';
import type { AgentDefinition, BuildProject, DeploymentRecord } from './types';

export interface PlatformState {
  agents: AgentDefinition[];
  projects: BuildProject[];
  concurrencyLimit: number;
  retentionDays: number;
  updatedAt: string;
}

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface AuditEntry {
  id: number;
  workspaceId: string;
  userId: string;
  action: string;
  detail: string;
  createdAt: string;
}

const DEFAULT_RETENTION_DAYS = 90;

/**
 * How many deletion stamps a workspace keeps, and how old one may get. Both
 * are limits on the stamps themselves, not on the retention setting: a stamp
 * pruned here only stops a tab older than the horizon from reviving its build
 * by saving it, which an explicit restore still can.
 */
export const PROJECT_TOMBSTONE_LIMIT = 100;
export const PROJECT_TOMBSTONE_MAX_AGE_DAYS = 90;

export { LEGACY_WORKSPACE_ID, resetStoreForTests };

async function readSetting(workspaceId: string, key: string, fallback: number): Promise<number> {
  const rows = await all<{ value: string }>(
    'SELECT value FROM settings WHERE workspace_id = ? AND key = ?',
    [workspaceId, key]
  );
  const parsed = Number(rows[0]?.value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function readPlatformState(workspaceId: string): Promise<PlatformState> {
  const agentRows = await all<{ data: string }>(
    'SELECT data FROM agents WHERE workspace_id = ? ORDER BY id ASC',
    [workspaceId]
  );
  const agents = agentRows.map((row) => JSON.parse(String(row.data)) as AgentDefinition);

  const projectRows = await all<{ data: string }>(
    'SELECT data FROM projects WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [workspaceId]
  );
  const projects = projectRows.map((row) =>
    sanitizeStoredProject(JSON.parse(String(row.data)) as BuildProject)
  );

  const updatedRows = await all<{ value: string }>(
    "SELECT value FROM settings WHERE workspace_id = ? AND key = 'updatedAt'",
    [workspaceId]
  );
  const newestProject = await all<{ value: string | null }>(
    'SELECT MAX(updated_at) AS value FROM projects WHERE workspace_id = ? AND deleted_at IS NULL',
    [workspaceId]
  );

  return {
    agents: agents.length > 0 ? agents : INITIAL_AGENTS,
    projects,
    concurrencyLimit: await readSetting(
      workspaceId,
      'concurrencyLimit',
      PLATFORM_CONFIG.defaultConcurrency
    ),
    retentionDays: await readSetting(workspaceId, 'retentionDays', DEFAULT_RETENTION_DAYS),
    updatedAt: updatedRows[0]?.value
      ? String(updatedRows[0].value)
      : newestProject[0]?.value
        ? String(newestProject[0].value)
        : new Date().toISOString(),
  };
}

/**
 * Every project this workspace has ever saved, including deleted ones: a
 * tombstone keeps its id, so the preview a deleted build published is still
 * owned by the workspace that can clean it up.
 */
/**
 * Builds whose stored record names a pending deployment, read in one query.
 *
 * The stored JSON is parsed, never matched as text: a match would stop finding
 * every publish the day the JSON is written with different whitespace, and
 * nothing would report it. Reading every workspace one by one took 21 seconds
 * with 70 workspaces, so the rows come back in one query; all 56 of them, with
 * 1.5 MB of JSON, parsed in 109 ms.
 */
export async function findProjectsWithPendingRecord(): Promise<
  Array<{ workspaceId: string; project: BuildProject }>
> {
  const rows = await all<{ id: string; workspace_id: string; data: string }>(
    'SELECT id, workspace_id, data FROM projects WHERE deleted_at IS NULL'
  );
  const found: Array<{ workspaceId: string; project: BuildProject }> = [];
  for (const row of rows) {
    let project: BuildProject;
    try {
      project = JSON.parse(row.data) as BuildProject;
    } catch (error) {
      // A row that cannot be read may hold a pending publish, so the sweep
      // reports it. Skipping it in silence would hide the publish for good.
      logError('preview_sweep.project_unreadable', error, {
        projectId: String(row.id),
        workspaceId: String(row.workspace_id),
      });
      continue;
    }
    const pending = (project.deployments ?? []).some((entry) => entry?.status === 'pending');
    if (!pending) continue;
    found.push({ workspaceId: String(row.workspace_id), project });
  }
  return found;
}

export async function listProjectCheckpoints(workspaceId: string, projectId: string): Promise<Array<{ projectId: string; checkpointVersion: number; savedAt: string }>> {
  const rows = await all<{ project_id: string; checkpoint_version: number; saved_at: string }>(
    'SELECT project_id, checkpoint_version, saved_at FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ? ORDER BY checkpoint_version DESC',
    [workspaceId, projectId]
  );
  return rows.map((row) => ({ projectId: String(row.project_id), checkpointVersion: Number(row.checkpoint_version), savedAt: String(row.saved_at) }));
}

export async function restoreProjectCheckpoint(workspaceId: string, projectId: string, checkpointVersion: number): Promise<BuildProject | null> {
  const rows = await all<{ data: string }>(
    'SELECT data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = ?',
    [workspaceId, projectId, checkpointVersion]
  );
  if (!rows[0]) return null;
  const restored = sanitizeStoredProject(
    JSON.parse(rows[0].data) as BuildProject
  );
  const state = await readPlatformState(workspaceId);
  const existing = state.projects.find((project) => project.id === projectId);
  if (!existing) return null;
  const project = { ...restored, checkpointVersion: Math.max(existing.checkpointVersion, checkpointVersion) + 1 };
  await writePlatformState(workspaceId, { ...state, projects: state.projects.map((item) => item.id === projectId ? project : item) });
  return project;
}

/**
 * Every saved project row in every workspace, including deletion stamps. The
 * scheduled preview cleanup uses this to tell a live preview from one whose
 * project is gone. A read failure throws, so the caller skips cleanup.
 */
export async function listAllProjectStates(): Promise<
  Array<{ id: string; deleted: boolean }>
> {
  const rows = await all<{ id: string; deleted_at: string | null }>(
    'SELECT id, deleted_at FROM projects'
  );
  return rows.map((row) => ({
    id: String(row.id),
    deleted: row.deleted_at !== null && row.deleted_at !== undefined,
  }));
}

export async function listWorkspaceProjectStates(
  workspaceId: string
): Promise<Array<{ id: string; deleted: boolean }>> {
  const rows = await all<{ id: string; deleted_at: string | null }>(
    'SELECT id, deleted_at FROM projects WHERE workspace_id = ?',
    [workspaceId]
  );
  return rows.map((row) => ({
    id: String(row.id),
    deleted: row.deleted_at !== null && row.deleted_at !== undefined,
  }));
}

export async function listWorkspaceProjectIds(
  workspaceId: string
): Promise<string[]> {
  const projects = await listWorkspaceProjectStates(workspaceId);
  return projects.map((project) => project.id);
}

export async function getProjectById(
  projectId: string,
  workspaceId?: string
): Promise<BuildProject | null> {
  // A caller that already knows the workspace scopes the lookup to it, so a
  // project id from another workspace reads as no project at all.
  const rows = workspaceId
    ? await all<{ data: string }>(
        'SELECT data FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
        [projectId, workspaceId]
      )
    : await all<{ data: string }>(
        'SELECT data FROM projects WHERE id = ? AND deleted_at IS NULL',
        [projectId]
      );
  if (rows.length === 0) return null;
  return sanitizeStoredProject(JSON.parse(String(rows[0].data)) as BuildProject);
}

/**
 * Writes one deployment record onto a saved project from the server's own
 * outcome, so the ledger the Deployment and Settings views read is produced by
 * the request that ran the publish instead of a record a client posts back.
 * Returns the updated project, or null when it is not in this workspace.
 */
export async function recordDeployment(
  workspaceId: string,
  projectId: string,
  record: DeploymentRecord
): Promise<BuildProject | null> {
  return transaction(async (tx) => {
    if (await isPostgres()) {
      await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [workspaceId]);
    }

    const rows = await tx.all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
      [projectId, workspaceId]
    );
    if (rows.length === 0) return null;

    const project = sanitizeStoredProject(
      JSON.parse(String(rows[0].data)) as BuildProject
    );
    const updated: BuildProject = {
      ...project,
      // The record id is derived per request, so re-writing one replaces it
      // instead of stacking a duplicate.
      deployments: [
        record,
        ...project.deployments.filter((deployment) => deployment.id !== record.id),
      ],
      updatedAt: record.timestamp,
    };

    await tx.run(
      'UPDATE projects SET data = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      [JSON.stringify(updated), record.timestamp, workspaceId, projectId]
    );
    return updated;
  });
}

function isLegacyDemoWrite(workspaceId: string, projectId: string): boolean {
  return (
    workspaceId === LEGACY_WORKSPACE_ID && isLegacySeededDemoProjectId(projectId)
  );
}

export type PlatformStateInput = Omit<PlatformState, 'updatedAt'> & {
  /** Projects this save deletes on purpose; saves otherwise only merge. */
  removedProjectIds?: string[];
  /** Deleted projects this save restores on purpose. */
  restoredProjectIds?: string[];
};

/**
 * Writes workspace state on a caller-owned transaction, so a larger operation
 * such as a Founding 100 claim save can commit or roll back every row together.
 */
export async function writePlatformStateInTransaction(
  tx: Db,
  workspaceId: string,
  input: PlatformStateInput,
  updatedAt: string = new Date().toISOString()
): Promise<void> {
  // A save rewrites the workspace's agents and then merges its projects, so
  // two saves from different tabs can reach the same rows in opposite
  // orders and Postgres fails one with a deadlock. The workspace lock makes
  // them queue instead; SQLite already runs one transaction at a time.
  if (await isPostgres()) {
    await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [workspaceId]);
  }
  // Saving a failed model build is the single persistence point for its
  // refund, so every route that writes state returns the credit once in the
  // same transaction as the failed status.
  await refundFailedModelBuildCreditsInTransaction(tx, workspaceId, input.projects);
  await tx.run('DELETE FROM agents WHERE workspace_id = ?', [workspaceId]);
  for (const agent of input.agents) {
    await tx.run(
      `INSERT INTO agents (workspace_id, id, data) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, id) DO UPDATE SET data = excluded.data`,
      [workspaceId, agent.id, JSON.stringify(agent)]
    );
  }

  // Projects merge by id instead of replacing the workspace's list. A save
  // carries only the builds its client knows about, so clearing the stored
  // rows first would drop a build another client saved at the same moment.
  // Deletions and restores are explicit, by id.
  for (const projectId of input.restoredProjectIds ?? []) {
    if (isLegacyDemoWrite(workspaceId, projectId)) continue;
    await tx.run(
      'UPDATE projects SET deleted_at = NULL WHERE workspace_id = ? AND id = ?',
      [workspaceId, projectId]
    );
  }

  for (const inputProject of input.projects) {
    // The old seeded demo IDs must never return to the legacy workspace.
    if (isLegacyDemoWrite(workspaceId, inputProject.id)) continue;
    const project = sanitizeStoredProject(inputProject);
    const previous = await tx.all<{ data: string }>(
      'SELECT data FROM projects WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL',
      [workspaceId, project.id]
    );
    let previousProject: BuildProject | null = null;
    // Deleted rows intentionally have an empty data field until an explicit
    // restore provides a fresh project object. A damaged record is likewise
    // replaceable by a valid client save; it must not turn restoration or
    // repair into a 503 for the whole workspace.
    if (previous[0]?.data) {
      try {
        previousProject = JSON.parse(previous[0].data) as BuildProject;
      } catch (error) {
        logError('state.project_unreadable_on_save', error, { projectId: project.id, workspaceId });
      }
    }
    if (!previousProject || previousProject.checkpointVersion !== project.checkpointVersion) {
      await tx.run(
        `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, project_id, checkpoint_version) DO NOTHING`,
        [workspaceId, project.id, project.checkpointVersion, updatedAt, JSON.stringify(project)]
      );
    }
    await tx.run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         profile = excluded.profile,
         updated_at = excluded.updated_at,
         data = excluded.data,
         workspace_id = excluded.workspace_id
       WHERE projects.deleted_at IS NULL`,
      [
        project.id,
        project.name,
        project.status,
        project.profile,
        updatedAt,
        JSON.stringify(project),
        workspaceId,
      ]
    );
  }

  // The row stays as the deletion stamp, so a save from a tab that still
  // holds the build conflicts with it and cannot write it back.
  for (const projectId of input.removedProjectIds ?? []) {
    await tx.run(
      'UPDATE projects SET deleted_at = ?, data = ? WHERE workspace_id = ? AND id = ?',
      [updatedAt, '', workspaceId, projectId]
    );
  }

  // Stamps do not linger: one past the horizon, or one beyond the newest
  // stamps, is pruned on every save, including saves that delete nothing.
  const expiredBefore = new Date(
    Date.now() - PROJECT_TOMBSTONE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  await tx.run(
    `DELETE FROM projects
      WHERE workspace_id = ?
        AND deleted_at IS NOT NULL
        AND (
          deleted_at <= ?
          OR id NOT IN (
            SELECT id FROM projects
             WHERE workspace_id = ? AND deleted_at IS NOT NULL
             ORDER BY deleted_at DESC, id DESC
             LIMIT ?
          )
        )`,
    [workspaceId, expiredBefore, workspaceId, PROJECT_TOMBSTONE_LIMIT]
  );
  await tx.run(
    `DELETE FROM github_repo_links
      WHERE workspace_id = ?
        AND project_id NOT IN (
          SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL
        )`,
    [workspaceId, workspaceId]
  );
  // A removed app loses its saved secrets at once, even if a tombstone or a
  // release row lingers.
  await tx.run(
    `DELETE FROM project_app_settings
      WHERE workspace_id = ?
        AND project_id NOT IN (
          SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL
        )`,
    [workspaceId, workspaceId]
  );
  // A deleted build must stop being shareable, so its frozen snapshots,
  // comments and links are removed together with the project tombstone.
  await tx.run(
    `DELETE FROM project_review_comments
      WHERE link_id IN (
        SELECT id FROM project_review_links
         WHERE workspace_id = ?
           AND project_id NOT IN (
             SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL
           )
      )`,
    [workspaceId, workspaceId]
  );
  await tx.run(
    `DELETE FROM project_review_links
      WHERE workspace_id = ?
        AND project_id NOT IN (
          SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL
        )`,
    [workspaceId, workspaceId]
  );

  for (const [key, value] of [
    ['concurrencyLimit', String(input.concurrencyLimit)],
    ['retentionDays', String(input.retentionDays)],
    ['updatedAt', updatedAt],
  ]) {
    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
      [workspaceId, key, value]
    );
  }

  await tx.run(
    `INSERT INTO meta (key, value) VALUES ('updatedAt', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [updatedAt]
  );
}

export async function writePlatformState(
  workspaceId: string,
  input: PlatformStateInput
): Promise<PlatformState> {
  const updatedAt = new Date().toISOString();
  await transaction(async (tx) => {
    await writePlatformStateInTransaction(tx, workspaceId, input, updatedAt);
  });
  return { ...input, updatedAt };
}

/**
 * A publish is a read-modify-write against Cloudflare followed by a ledger
 * write, so two clicks (or two tabs) must not both run it. The claim is a
 * settings row per project, locked with `FOR UPDATE` on Postgres and by the
 * queued transaction on SQLite.
 */
export const DEPLOY_LEASE_TTL_MS = 90_000;
/** How long a finished publish may be reused instead of uploaded again. */
export const DEPLOY_REPLAY_WINDOW_MS = 120_000;

export type DeployClaim =
  | { kind: 'acquired'; owner: string }
  | { kind: 'busy'; retryAfterSeconds: number }
  | { kind: 'replay'; record: DeploymentRecord };

interface DeployLeaseRow {
  owner?: string;
  expiresAt?: number;
}

interface DeployResultRow {
  buildKey?: string;
  completedAt?: number;
  record?: DeploymentRecord;
}

function deployLeaseKey(projectId: string): string {
  return `deployLease.${projectId}`;
}

function deployResultKey(projectId: string): string {
  return `deployResult.${projectId}`;
}

function parseRow<T>(value: unknown): T | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/**
 * Takes the per-project publish lease, or reports why this request must not
 * publish: another request holds it, or this checkpoint finished publishing so
 * recently that its result is reused instead of uploading the Worker again.
 */
export async function claimProjectDeploy(
  workspaceId: string,
  projectId: string,
  buildKey: string,
  owner: string,
  options: { ttlMs?: number; replayWindowMs?: number } = {}
): Promise<DeployClaim> {
  const now = Date.now();
  const ttlMs = options.ttlMs ?? DEPLOY_LEASE_TTL_MS;
  const replayWindowMs = options.replayWindowMs ?? DEPLOY_REPLAY_WINDOW_MS;
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  const leaseKey = deployLeaseKey(projectId);

  return transaction(async (tx) => {
    // Create the lease row before locking it, so two requests that both find
    // no row cannot both see an unlocked slot.
    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO NOTHING`,
      [workspaceId, leaseKey, '{}']
    );

    const rows = await tx.all<{ value: string }>(
      `SELECT value FROM settings WHERE workspace_id = ? AND key = ?${lockClause}`,
      [workspaceId, leaseKey]
    );
    const lease = parseRow<DeployLeaseRow>(rows[0]?.value) ?? {};

    if (typeof lease.expiresAt === 'number' && lease.expiresAt > now) {
      return {
        kind: 'busy',
        retryAfterSeconds: Math.max(1, Math.ceil((lease.expiresAt - now) / 1000)),
      };
    }

    const resultRows = await tx.all<{ value: string }>(
      'SELECT value FROM settings WHERE workspace_id = ? AND key = ?',
      [workspaceId, deployResultKey(projectId)]
    );
    const result = parseRow<DeployResultRow>(resultRows[0]?.value);
    if (
      result?.record &&
      result.buildKey === buildKey &&
      typeof result.completedAt === 'number' &&
      result.completedAt > now - replayWindowMs
    ) {
      return { kind: 'replay', record: result.record };
    }

    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
      [workspaceId, leaseKey, JSON.stringify({ owner, expiresAt: now + ttlMs })]
    );

    return { kind: 'acquired', owner };
  });
}

/**
 * Releases the lease this request took. A request whose lease already expired
 * must not clear a newer one, so the owner is checked under the same lock.
 */
export async function releaseProjectDeployLease(
  workspaceId: string,
  projectId: string,
  owner: string
): Promise<void> {
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  const leaseKey = deployLeaseKey(projectId);

  await transaction(async (tx) => {
    const rows = await tx.all<{ value: string }>(
      `SELECT value FROM settings WHERE workspace_id = ? AND key = ?${lockClause}`,
      [workspaceId, leaseKey]
    );
    const lease = parseRow<DeployLeaseRow>(rows[0]?.value) ?? {};
    if (lease.owner !== owner) return;

    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
      [workspaceId, leaseKey, '{}']
    );
  });
}

/**
 * Remembers a successful publish so the same checkpoint reuses its result
 * instead of uploading the Worker again. Only a deployed record is remembered:
 * a failure leaves the next attempt free to retry.
 */
export async function rememberProjectDeployResult(
  workspaceId: string,
  projectId: string,
  buildKey: string,
  record: DeploymentRecord
): Promise<void> {
  // A failed or pending attempt must stay retryable; only a deployed record is
  // reused for a rapid second click.
  if (record.status !== 'deployed') return;
  const value = JSON.stringify({
    buildKey,
    completedAt: Date.now(),
    record,
  });

  await run(
    `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
    [workspaceId, deployResultKey(projectId), value]
  );
}

/**
 * Marks a Composio action approval as used before its action runs. The nonce is
 * the primary key, so a repeated or parallel execute of the same approval loses
 * the insert and must not run the action again.
 */
export async function consumeComposioApproval(params: {
  workspaceId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
  now?: number;
}): Promise<boolean> {
  const now = params.now ?? Date.now();
  await run('DELETE FROM composio_approval_uses WHERE expires_at <= ?', [now]);
  const inserted = await all<{ nonce: string }>(
    `INSERT INTO composio_approval_uses (nonce, workspace_id, user_id, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (nonce) DO NOTHING
     RETURNING nonce`,
    [params.nonce, params.workspaceId, params.userId, params.expiresAt, new Date(now).toISOString()]
  );
  return inserted.length > 0;
}

export async function recordAudit(
  workspaceId: string,
  userId: string,
  action: string,
  detail: string
): Promise<void> {
  await run(
    'INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
    [workspaceId, userId, action, detail, new Date().toISOString()]
  );
}

export async function listAudit(workspaceId: string, limit = 50): Promise<AuditEntry[]> {
  const rows = await all<{
    id: number;
    workspace_id: string;
    user_id: string;
    action: string;
    detail: string;
    created_at: string;
  }>(
    'SELECT id, workspace_id, user_id, action, detail, created_at FROM audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ?',
    [workspaceId, limit]
  );

  return rows.map((row) => ({
    id: Number(row.id),
    workspaceId: String(row.workspace_id),
    userId: String(row.user_id),
    action: String(row.action),
    detail: String(row.detail),
    createdAt: String(row.created_at),
  }));
}
