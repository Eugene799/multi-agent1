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

const DEFAULT_RETENTION_DAYS = 90;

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
];

const globalForStore = globalThis as unknown as {
  __forgepilotDb?: DatabaseSync | null;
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

function seedIfEmpty(db: DatabaseSync) {
  const seeded = db.prepare("SELECT value FROM meta WHERE key = 'seeded'").get();
  if (seeded) return;

  const projects = createInitialProjects(INITIAL_AGENTS);
  const now = new Date().toISOString();

  db.exec('BEGIN;');
  try {
    const insertAgent = db.prepare('INSERT OR REPLACE INTO agents (id, data) VALUES (?, ?)');
    for (const agent of INITIAL_AGENTS) {
      insertAgent.run(agent.id, JSON.stringify(agent));
    }

    const insertProject = db.prepare(
      'INSERT OR REPLACE INTO projects (id, name, status, profile, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const project of projects) {
      insertProject.run(
        project.id,
        project.name,
        project.status,
        project.profile,
        now,
        JSON.stringify(project)
      );
    }

    const insertSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    insertSetting.run('concurrencyLimit', String(PLATFORM_CONFIG.defaultConcurrency));
    insertSetting.run('retentionDays', String(DEFAULT_RETENTION_DAYS));
    insertSetting.run('updatedAt', now);

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('updatedAt', ?)").run(now);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', ?)").run(now);
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}

function getDatabase(): DatabaseSync {
  if (globalForStore.__forgepilotDb) return globalForStore.__forgepilotDb;

  const db = new DatabaseSync(resolveDatabasePath());
  migrate(db);
  seedIfEmpty(db);
  globalForStore.__forgepilotDb = db;
  return db;
}

function readSetting(db: DatabaseSync, key: string, fallback: number): number {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  const parsed = Number(row?.value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readPlatformState(): PlatformState {
  const db = getDatabase();

  const agents = db
    .prepare('SELECT data FROM agents ORDER BY rowid ASC')
    .all()
    .map((row) => JSON.parse(String(row.data)) as AgentDefinition);

  const projects = db
    .prepare('SELECT data FROM projects ORDER BY rowid ASC')
    .all()
    .map((row) => JSON.parse(String(row.data)) as BuildProject);

  const updated = db.prepare("SELECT value FROM meta WHERE key = 'updatedAt'").get();
  const newestProject = db.prepare('SELECT MAX(updated_at) AS value FROM projects').get();

  return {
    agents: agents.length > 0 ? agents : INITIAL_AGENTS,
    projects,
    concurrencyLimit: readSetting(db, 'concurrencyLimit', PLATFORM_CONFIG.defaultConcurrency),
    retentionDays: readSetting(db, 'retentionDays', DEFAULT_RETENTION_DAYS),
    updatedAt: updated?.value
      ? String(updated.value)
      : newestProject?.value
        ? String(newestProject.value)
        : new Date().toISOString(),
  };
}

export function writePlatformState(input: Omit<PlatformState, 'updatedAt'>): PlatformState {
  const db = getDatabase();
  const updatedAt = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const upsertAgent = db.prepare(
      'INSERT INTO agents (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'
    );
    const deleteAgents = db.prepare('DELETE FROM agents WHERE id NOT IN (SELECT value FROM json_each(?))');
    deleteAgents.run(JSON.stringify(input.agents.map((agent) => agent.id)));
    for (const agent of input.agents) {
      upsertAgent.run(agent.id, JSON.stringify(agent));
    }

    const upsertProject = db.prepare(
      `INSERT INTO projects (id, name, status, profile, updated_at, data)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         profile = excluded.profile,
         updated_at = excluded.updated_at,
         data = excluded.data`
    );
    const deleteProjects = db.prepare(
      'DELETE FROM projects WHERE id NOT IN (SELECT value FROM json_each(?))'
    );
    deleteProjects.run(JSON.stringify(input.projects.map((project) => project.id)));
    for (const project of input.projects) {
      upsertProject.run(
        project.id,
        project.name,
        project.status,
        project.profile,
        updatedAt,
        JSON.stringify(project)
      );
    }

    const upsertSetting = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    upsertSetting.run('concurrencyLimit', String(input.concurrencyLimit));
    upsertSetting.run('retentionDays', String(input.retentionDays));
    upsertSetting.run('updatedAt', updatedAt);

    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('updatedAt', updatedAt);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('seeded', updatedAt);
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }

  return { ...input, updatedAt };
}
