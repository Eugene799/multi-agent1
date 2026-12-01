import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { INITIAL_AGENTS, PLATFORM_CONFIG } from './config';
import { createInitialProjects } from './engine';
import type { AgentDefinition, BuildProject } from './types';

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
export const LEGACY_WORKSPACE_ID = 'ws-default';

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        profile TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS projects_status_idx ON projects (status);
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memberships (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
        PRIMARY KEY (workspace_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_workspace_idx ON audit_log (workspace_id, id);

      INSERT OR IGNORE INTO workspaces (id, name, created_at)
        VALUES ('${LEGACY_WORKSPACE_ID}', 'Default workspace', datetime('now'));

      ALTER TABLE projects ADD COLUMN workspace_id TEXT;
      UPDATE projects SET workspace_id = '${LEGACY_WORKSPACE_ID}' WHERE workspace_id IS NULL;

      CREATE TABLE IF NOT EXISTS agents_scoped (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      INSERT OR IGNORE INTO agents_scoped (workspace_id, id, data)
        SELECT '${LEGACY_WORKSPACE_ID}', id, data FROM agents;
      DROP TABLE agents;
      ALTER TABLE agents_scoped RENAME TO agents;

      CREATE TABLE IF NOT EXISTS settings_scoped (
        workspace_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (workspace_id, key)
      );
      INSERT OR IGNORE INTO settings_scoped (workspace_id, key, value)
        SELECT '${LEGACY_WORKSPACE_ID}', key, value FROM settings;
      DROP TABLE settings;
      ALTER TABLE settings_scoped RENAME TO settings;
    `,
  },
];

const globalForStore = globalThis as unknown as {
  __forgepilotDb?: DatabaseSync | null;
  __forgepilotDbPath?: string;
};

function resolveDatabasePath(): string {
  const configured = process.env.FORGEPILOT_DB_PATH;
  if (configured) return configured;

  const preferredDir = path.join(process.cwd(), 'data');
  try {
    fs.mkdirSync(preferredDir, { recursive: true });
    return path.join(preferredDir, 'forgepilot.db');
  } catch {
    // Serverless and other read-only roots: keep a working (ephemeral) store
    // instead of failing every request. Phase 4 moves this to hosted Postgres.
    const fallbackDir = path.join(os.tmpdir(), 'forgepilot');
    fs.mkdirSync(fallbackDir, { recursive: true });
    return path.join(fallbackDir, 'forgepilot.db');
  }
}

function migrate(db: DatabaseSync) {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  const row = db.prepare('PRAGMA user_version;').get();
  const current = Number(row?.user_version ?? 0);

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec('BEGIN;');
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version};`);
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  }
}

export function seedWorkspace(db: DatabaseSync, workspaceId: string) {
  const projects = createInitialProjects(INITIAL_AGENTS);
  const now = new Date().toISOString();

  const insertAgent = db.prepare(
    'INSERT OR REPLACE INTO agents (workspace_id, id, data) VALUES (?, ?, ?)'
  );
  for (const agent of INITIAL_AGENTS) {
    insertAgent.run(workspaceId, agent.id, JSON.stringify(agent));
  }

  const insertProject = db.prepare(
    'INSERT OR REPLACE INTO projects (id, name, status, profile, updated_at, data, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const project of projects) {
    insertProject.run(
      project.id,
      project.name,
      project.status,
      project.profile,
      now,
      JSON.stringify(project),
      workspaceId
    );
  }

  const insertSetting = db.prepare(
    'INSERT OR REPLACE INTO settings (workspace_id, key, value) VALUES (?, ?, ?)'
  );
  insertSetting.run(workspaceId, 'concurrencyLimit', String(PLATFORM_CONFIG.defaultConcurrency));
  insertSetting.run(workspaceId, 'retentionDays', String(DEFAULT_RETENTION_DAYS));
  insertSetting.run(workspaceId, 'updatedAt', now);
}

function seedIfEmpty(db: DatabaseSync) {
  const seeded = db.prepare("SELECT value FROM meta WHERE key = 'seeded'").get();
  if (seeded) return;

  db.exec('BEGIN;');
  try {
    seedWorkspace(db, LEGACY_WORKSPACE_ID);
    const now = new Date().toISOString();
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('updatedAt', now);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('seeded', now);
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}

export function getDatabase(): DatabaseSync {
  const dbPath = resolveDatabasePath();
  if (globalForStore.__forgepilotDb && globalForStore.__forgepilotDbPath === dbPath) {
    return globalForStore.__forgepilotDb;
  }

  globalForStore.__forgepilotDb?.close();
  const db = new DatabaseSync(dbPath);
  migrate(db);
  seedIfEmpty(db);
  globalForStore.__forgepilotDb = db;
  globalForStore.__forgepilotDbPath = dbPath;
  return db;
}

export function resetStoreForTests() {
  globalForStore.__forgepilotDb?.close();
  globalForStore.__forgepilotDb = null;
  globalForStore.__forgepilotDbPath = undefined;
}

function readSetting(db: DatabaseSync, workspaceId: string, key: string, fallback: number): number {
  const row = db
    .prepare('SELECT value FROM settings WHERE workspace_id = ? AND key = ?')
    .get(workspaceId, key);
  const parsed = Number(row?.value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readPlatformState(workspaceId: string): PlatformState {
  const db = getDatabase();

  const agents = db
    .prepare('SELECT data FROM agents WHERE workspace_id = ? ORDER BY rowid ASC')
    .all(workspaceId)
    .map((row) => JSON.parse(String(row.data)) as AgentDefinition);

  const projects = db
    .prepare('SELECT data FROM projects WHERE workspace_id = ? ORDER BY rowid ASC')
    .all(workspaceId)
    .map((row) => JSON.parse(String(row.data)) as BuildProject);

  const updated = db
    .prepare("SELECT value FROM settings WHERE workspace_id = ? AND key = 'updatedAt'")
    .get(workspaceId);
  const newestProject = db
    .prepare('SELECT MAX(updated_at) AS value FROM projects WHERE workspace_id = ?')
    .get(workspaceId);

  return {
    agents: agents.length > 0 ? agents : INITIAL_AGENTS,
    projects,
    concurrencyLimit: readSetting(
      db,
      workspaceId,
      'concurrencyLimit',
      PLATFORM_CONFIG.defaultConcurrency
    ),
    retentionDays: readSetting(db, workspaceId, 'retentionDays', DEFAULT_RETENTION_DAYS),
    updatedAt: updated?.value
      ? String(updated.value)
      : newestProject?.value
        ? String(newestProject.value)
        : new Date().toISOString(),
  };
}

export function writePlatformState(
  workspaceId: string,
  input: Omit<PlatformState, 'updatedAt'>
): PlatformState {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const upsertAgent = db.prepare(
      `INSERT INTO agents (workspace_id, id, data) VALUES (?, ?, ?)
       ON CONFLICT(workspace_id, id) DO UPDATE SET data = excluded.data`
    );
    const deleteAgents = db.prepare(
      'DELETE FROM agents WHERE workspace_id = ? AND id NOT IN (SELECT value FROM json_each(?))'
    );
    deleteAgents.run(workspaceId, JSON.stringify(input.agents.map((agent) => agent.id)));
    for (const agent of input.agents) {
      upsertAgent.run(workspaceId, agent.id, JSON.stringify(agent));
    }

    const upsertProject = db.prepare(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         profile = excluded.profile,
         updated_at = excluded.updated_at,
         data = excluded.data`
    );
    const deleteProjects = db.prepare(
      'DELETE FROM projects WHERE workspace_id = ? AND id NOT IN (SELECT value FROM json_each(?))'
    );
    deleteProjects.run(workspaceId, JSON.stringify(input.projects.map((project) => project.id)));
    for (const project of input.projects) {
      upsertProject.run(
        project.id,
        project.name,
        project.status,
        project.profile,
        updatedAt,
        JSON.stringify(project),
        workspaceId
      );
    }

    const upsertSetting = db.prepare(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT(workspace_id, key) DO UPDATE SET value = excluded.value`
    );
    upsertSetting.run(workspaceId, 'concurrencyLimit', String(input.concurrencyLimit));
    upsertSetting.run(workspaceId, 'retentionDays', String(input.retentionDays));
    upsertSetting.run(workspaceId, 'updatedAt', updatedAt);

    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('updatedAt', updatedAt);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('seeded', updatedAt);
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }

  return { ...input, updatedAt };
}

export function recordAudit(
  workspaceId: string,
  userId: string,
  action: string,
  detail: string
): void {
  const db = getDatabase();
  db.prepare(
    'INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(workspaceId, userId, action, detail, new Date().toISOString());
}

export function listAudit(workspaceId: string, limit = 50): AuditEntry[] {
  const db = getDatabase();
  return db
    .prepare(
      'SELECT id, workspace_id, user_id, action, detail, created_at FROM audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ?'
    )
    .all(workspaceId, limit)
    .map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      userId: String(row.user_id),
      action: String(row.action),
      detail: String(row.detail),
      createdAt: String(row.created_at),
    }));
}
