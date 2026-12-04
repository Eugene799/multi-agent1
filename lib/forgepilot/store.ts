import { INITIAL_AGENTS, PLATFORM_CONFIG } from './config';
import { all, run, transaction, LEGACY_WORKSPACE_ID, resetStoreForTests } from './db';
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

export interface CheckpointSnapshot {
  projectId: string;
  checkpointVersion: number;
  savedAt: string;
}

export interface DeploymentHistoryEntry extends AuditEntry {
  projectId: string;
  status: string;
  notes: string;
  timestamp: string;
}

const DEFAULT_RETENTION_DAYS = 90;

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
    'SELECT data FROM projects WHERE workspace_id = ? ORDER BY id ASC',
    [workspaceId]
  );
  const projects = projectRows.map((row) => JSON.parse(String(row.data)) as BuildProject);

  const updatedRows = await all<{ value: string }>(
    "SELECT value FROM settings WHERE workspace_id = ? AND key = 'updatedAt'",
    [workspaceId]
  );
  const newestProject = await all<{ value: string | null }>(
    'SELECT MAX(updated_at) AS value FROM projects WHERE workspace_id = ?',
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

export async function writePlatformState(
  workspaceId: string,
  input: Omit<PlatformState, 'updatedAt'>
): Promise<PlatformState> {
  const updatedAt = new Date().toISOString();

  await transaction(async (tx) => {
    const existingProjects = await tx.all<{ id: string; data: string }>(
      'SELECT id, data FROM projects WHERE workspace_id = ?',
      [workspaceId]
    );
    const previousVersions = new Map(
      existingProjects.map((row) => [String(row.id), Number((JSON.parse(row.data) as BuildProject).checkpointVersion)])
    );

    await tx.run('DELETE FROM agents WHERE workspace_id = ?', [workspaceId]);
    for (const agent of input.agents) {
      await tx.run(
        `INSERT INTO agents (workspace_id, id, data) VALUES (?, ?, ?)
         ON CONFLICT (workspace_id, id) DO UPDATE SET data = excluded.data`,
        [workspaceId, agent.id, JSON.stringify(agent)]
      );
    }

    await tx.run('DELETE FROM projects WHERE workspace_id = ?', [workspaceId]);
    for (const project of input.projects) {
      await tx.run(
        `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           status = excluded.status,
           profile = excluded.profile,
           updated_at = excluded.updated_at,
           data = excluded.data,
           workspace_id = excluded.workspace_id`,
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

      const previousVersion = previousVersions.get(project.id);
      if (previousVersion !== project.checkpointVersion) {
        await tx.run(
          `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (workspace_id, project_id, checkpoint_version) DO NOTHING`,
          [workspaceId, project.id, project.checkpointVersion, updatedAt, JSON.stringify(project)]
        );
      }
    }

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
  });

  return { ...input, updatedAt };
}

export async function listProjectCheckpoints(
  workspaceId: string,
  projectId: string
): Promise<CheckpointSnapshot[]> {
  const rows = await all<{
    project_id: string;
    checkpoint_version: number;
    saved_at: string;
  }>(
    `SELECT project_id, checkpoint_version, saved_at
     FROM checkpoint_snapshots
     WHERE workspace_id = ? AND project_id = ?
     ORDER BY checkpoint_version DESC`,
    [workspaceId, projectId]
  );
  return rows.map((row) => ({
    projectId: String(row.project_id),
    checkpointVersion: Number(row.checkpoint_version),
    savedAt: String(row.saved_at),
  }));
}

export async function restoreProjectCheckpoint(
  workspaceId: string,
  projectId: string,
  checkpointVersion: number
): Promise<BuildProject | null> {
  const rows = await all<{ data: string }>(
    `SELECT data FROM checkpoint_snapshots
     WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = ?`,
    [workspaceId, projectId, checkpointVersion]
  );
  if (!rows[0]) return null;

  const restored = JSON.parse(rows[0].data) as BuildProject;
  const state = await readPlatformState(workspaceId);
  const projects = state.projects.map((project) =>
    project.id === projectId
      ? { ...restored, checkpointVersion: Math.max(project.checkpointVersion, checkpointVersion) + 1 }
      : project
  );
  if (!state.projects.some((project) => project.id === projectId)) return null;

  await writePlatformState(workspaceId, {
    agents: state.agents,
    projects,
    concurrencyLimit: state.concurrencyLimit,
    retentionDays: state.retentionDays,
  });
  return projects.find((project) => project.id === projectId) ?? null;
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

export async function recordDeployment(
  workspaceId: string,
  userId: string,
  projectId: string,
  record: DeploymentRecord
): Promise<void> {
  await recordAudit(
    workspaceId,
    userId,
    'deployment.status',
    JSON.stringify({ projectId, record })
  );
}

export async function listDeploymentHistory(
  workspaceId: string,
  projectId: string,
  limit = 30
): Promise<DeploymentHistoryEntry[]> {
  const entries = await listAudit(workspaceId, Math.max(limit * 4, 50));
  return entries.flatMap((entry) => {
    if (entry.action !== 'deployment.status') return [];
    try {
      const payload = JSON.parse(entry.detail) as {
        projectId?: string;
        record?: DeploymentRecord;
      };
      if (payload.projectId !== projectId || !payload.record) return [];
      return [{
        ...entry,
        projectId,
        status: payload.record.status,
        notes: payload.record.notes,
        timestamp: payload.record.timestamp,
      }];
    } catch {
      return [];
    }
  }).slice(0, limit);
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
