import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import {
  resolvePostgresConnection,
  toPostgresSql,
  type Db,
} from './db';
import {
  STORED_DATA_MIGRATION_VERSION,
  STORED_DATA_MIGRATIONS,
  dryRunStoredDataMigrations,
  type StoredDataMigrationDryRun,
} from './stored-data-migrations';

export interface StoredDataDryRunReport {
  dryRun: true;
  database: 'sqlite' | 'postgres';
  currentVersion: number;
  targetVersion: number;
  pendingVersions: number[];
  migrations: StoredDataMigrationDryRun[];
  warnings: string[];
}

export interface StoredDataDryRunReportOptions {
  database: 'sqlite' | 'postgres';
  /** Read version instead of asking the database. For tests. */
  currentVersion?: number;
}

export interface StoredDataDryRunSource {
  databaseUrl?: string;
  /** When set, selects SQLite even when DATABASE_URL is set. */
  sqlitePath?: string;
}

interface ReadOnlySqlite {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

function readOnlyWriteError(): Promise<never> {
  return Promise.reject(
    new Error('The dry-run report cannot write to the database.')
  );
}

async function readCurrentVersion(
  db: Db,
  database: 'sqlite' | 'postgres'
): Promise<number> {
  if (database === 'sqlite') {
    const rows = await db.all<{ user_version?: number | string }>(
      'PRAGMA user_version'
    );
    return Number(rows[0]?.user_version ?? 0);
  }
  const rows = await db.all<{ value?: string }>(
    "SELECT value FROM meta WHERE key = 'schema_version'"
  );
  return Number(rows[0]?.value ?? 0);
}

/**
 * Builds the dry-run report from a read-only connection. It runs each
 * supported pending migration in report mode and never runs a real migration.
 */
export async function buildStoredDataDryRunReport(
  db: Db,
  options: StoredDataDryRunReportOptions
): Promise<StoredDataDryRunReport> {
  const targetVersion = STORED_DATA_MIGRATION_VERSION;
  const currentVersion =
    options.currentVersion ?? (await readCurrentVersion(db, options.database));
  const pendingVersions = STORED_DATA_MIGRATIONS.filter(
    (migration) =>
      migration.version > currentVersion && migration.version <= targetVersion
  ).map((migration) => migration.version);
  const migrations = await dryRunStoredDataMigrations(
    db,
    currentVersion,
    targetVersion
  );
  const warnings: string[] = [];
  const unsupported = migrations
    .filter((migration) => !migration.supported)
    .map((migration) => migration.version);
  if (unsupported.length > 0) {
    warnings.push(
      `No dry-run report exists for migration(s) ${unsupported.join(', ')}. The report leaves them out.`
    );
  }
  if (
    currentVersion < 32 &&
    migrations.some((migration) => migration.version === 33)
  ) {
    warnings.push(
      'Migrations 31 and 32 are also pending. Every preview reads the current stored rows; a real upgrade runs the migrations in order, so later previews can differ.'
    );
  }
  return {
    dryRun: true,
    database: options.database,
    currentVersion,
    targetVersion,
    pendingVersions,
    migrations,
    warnings,
  };
}

async function runPostgresDryRun(
  databaseUrl: string
): Promise<StoredDataDryRunReport> {
  const { connectionString, ssl } = resolvePostgresConnection(databaseUrl);
  const client = new Client({ connectionString, ssl });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const db: Db = {
      all: async <T>(sql: string, params: unknown[] = []) =>
        (await client.query(toPostgresSql(sql, params), params)).rows as T[],
      run: readOnlyWriteError,
    };
    const report = await buildStoredDataDryRunReport(db, {
      database: 'postgres',
    });
    await client.query('ROLLBACK');
    return report;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Copies the SQLite database and its sidecars to a private temp folder first.
 * Opening SQLite creates or changes -shm/-wal files, so reading a copy keeps
 * the source folder byte-for-byte unchanged.
 */
async function runSqliteDryRun(
  sqlitePath: string
): Promise<StoredDataDryRunReport> {
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`No database file exists at ${sqlitePath}.`);
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-report-'));
  const copyPath = path.join(tempDir, 'report.db');
  let raw: ReadOnlySqlite | undefined;
  try {
    fs.copyFileSync(sqlitePath, copyPath);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = `${sqlitePath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        fs.copyFileSync(sidecar, `${copyPath}${suffix}`);
      }
    }
    const { DatabaseSync } = await import('node:sqlite');
    const handle = new DatabaseSync(copyPath, {
      readOnly: true,
    } as never) as unknown as ReadOnlySqlite;
    raw = handle;
    const db: Db = {
      all: async <T>(sql: string, params: unknown[] = []) =>
        handle.prepare(sql).all(...(params as never[])) as T[],
      run: readOnlyWriteError,
    };
    return await buildStoredDataDryRunReport(db, { database: 'sqlite' });
  } finally {
    raw?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Returns the dry-run report without writing to the database.
 *
 * `sqlitePath` selects SQLite and takes priority over `databaseUrl`, so a
 * local `.env` DATABASE_URL cannot redirect an explicit SQLite report. Without
 * `sqlitePath`, `databaseUrl` selects Postgres; without either, the default
 * local SQLite path is used. Postgres runs in a READ ONLY transaction.
 */
export async function runStoredDataDryRunReport(
  source: StoredDataDryRunSource = {}
): Promise<StoredDataDryRunReport> {
  const sqlitePath = source.sqlitePath?.trim();
  if (sqlitePath) return runSqliteDryRun(sqlitePath);
  const databaseUrl = source.databaseUrl?.trim();
  if (databaseUrl) return runPostgresDryRun(databaseUrl);
  return runSqliteDryRun(path.join(process.cwd(), 'data', 'forgepilot.db'));
}
