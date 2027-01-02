import {
  BUILD_CREDIT_CHARGES_INDEX_SQL,
  BUILD_CREDIT_CHARGES_TABLE_SQL,
} from './build-credit-schema';
import type { Db } from './db';
import {
  cleanupLegacyStoredData,
  LEGACY_WORKSPACE_ID,
} from './legacy-data-cleanup';
import { repairStoredProjectTypeDrift } from './stored-record-drift';
import { runStoredDataV33 } from './stored-data-v33';
import { runStoredDataV35 } from './stored-data-v35';

export const STORED_DATA_MIGRATION_VERSION = 35;

export interface StoredDataMigrationApplied {
  version: number;
  name: string;
  result: Record<string, unknown>;
}

export interface StoredDataMigration {
  version: number;
  name: string;
  run(tx: Db): Promise<Record<string, unknown>>;
  /** Reports what the migration would change without writing. */
  dryRun?(tx: Db): Promise<Record<string, unknown>>;
}

function parseProject(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function repairStoredProjectRecords(
  tx: Db,
  options: { dryRun?: boolean } = {}
): Promise<Record<string, unknown>> {
  const dryRun = options.dryRun === true;
  let repairedProjects = 0;
  let repairedSnapshots = 0;
  let warningCount = 0;

  const projects = await tx.all<{ id: string; workspace_id: string; data: string }>(
    'SELECT id, workspace_id, data FROM projects'
  );
  for (const row of projects) {
    const parsed = parseProject(String(row.data));
    if (!parsed) continue;
    const repaired = repairStoredProjectTypeDrift(parsed);
    if (!repaired.changed) continue;
    if (!dryRun) {
      await tx.run(
        'UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?',
        [JSON.stringify(repaired.project), row.workspace_id, row.id]
      );
    }
    repairedProjects += 1;
    warningCount += repaired.warnings.length;
  }

  const checkpoints = await tx.all<{
    workspace_id: string;
    project_id: string;
    checkpoint_version: number | string;
    data: string;
  }>(
    'SELECT workspace_id, project_id, checkpoint_version, data FROM checkpoint_snapshots'
  );
  for (const row of checkpoints) {
    const parsed = parseProject(String(row.data));
    if (!parsed) continue;
    const repaired = repairStoredProjectTypeDrift(parsed);
    if (!repaired.changed) continue;
    if (!dryRun) {
      await tx.run(
        `UPDATE checkpoint_snapshots SET data = ?
          WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = ?`,
        [
          JSON.stringify(repaired.project),
          row.workspace_id,
          row.project_id,
          row.checkpoint_version,
        ]
      );
    }
    repairedSnapshots += 1;
    warningCount += repaired.warnings.length;
  }

  const reviewLinks = await tx.all<{
    id: string;
    snapshot_data: string;
  }>('SELECT id, snapshot_data FROM project_review_links');
  for (const row of reviewLinks) {
    const parsed = parseProject(String(row.snapshot_data));
    if (!parsed) continue;
    const repaired = repairStoredProjectTypeDrift(parsed);
    if (!repaired.changed) continue;
    if (!dryRun) {
      await tx.run(
        'UPDATE project_review_links SET snapshot_data = ? WHERE id = ?',
        [JSON.stringify(repaired.project), row.id]
      );
    }
    repairedSnapshots += 1;
    warningCount += repaired.warnings.length;
  }

  return { repairedProjects, repairedSnapshots, warningCount };
}

async function hasLegacyCleanupMarker(tx: Db): Promise<boolean> {
  const rows = await tx.all<{ key: string }>(
    "SELECT key FROM meta WHERE key = 'legacyDemoCleanup'"
  );
  return rows.length > 0;
}

async function runLegacyCleanupMigration(
  tx: Db
): Promise<Record<string, unknown>> {
  const result = await cleanupLegacyStoredData(tx, LEGACY_WORKSPACE_ID);
  const legacyMarkerRemoved = await hasLegacyCleanupMarker(tx);
  // The old separate marker is replaced by the shared schema version.
  await tx.run("DELETE FROM meta WHERE key = 'legacyDemoCleanup'");
  return { ...result, legacyMarkerRemoved };
}

async function previewLegacyCleanupMigration(
  tx: Db
): Promise<Record<string, unknown>> {
  const result = await cleanupLegacyStoredData(tx, LEGACY_WORKSPACE_ID, {
    dryRun: true,
  });
  const legacyMarkerRemoved = await hasLegacyCleanupMarker(tx);
  return { ...result, legacyMarkerRemoved, dryRun: true };
}

/**
 * Ordered one-time data repairs. Each entry shares the schema version number
 * so SQLite's user_version and Postgres's schema_version record one migration
 * order for both schema changes and stored-data repairs.
 */
export const STORED_DATA_MIGRATIONS: StoredDataMigration[] = [
  {
    version: 31,
    name: 'legacy-demo-and-preview-cleanup',
    run: runLegacyCleanupMigration,
    dryRun: previewLegacyCleanupMigration,
  },
  {
    version: 32,
    name: 'stored-record-type-drift',
    run: async (tx) => repairStoredProjectRecords(tx),
    dryRun: async (tx) => ({
      ...(await repairStoredProjectRecords(tx, { dryRun: true })),
      dryRun: true,
    }),
  },
  {
    version: 33,
    name: 'legacy-claims-and-preview-repair',
    run: async (tx) => ({ ...(await runStoredDataV33(tx)) }),
    dryRun: async (tx) => ({ ...(await runStoredDataV33(tx, { dryRun: true })) }),
  },
  {
    // One row for each charged model-backed build, so sandbox verification can
    // refund the same credit bucket and Stripe mode exactly once.
    version: 34,
    name: 'build-credit-charge-ledger',
    run: async (tx) => {
      await tx.run(BUILD_CREDIT_CHARGES_TABLE_SQL);
      await tx.run(BUILD_CREDIT_CHARGES_INDEX_SQL);
      return { createdTable: 'build_credit_charges' };
    },
    dryRun: async () => ({ createdTable: 'build_credit_charges' }),
  },
  {
    version: 35,
    name: 'elapsed-source-and-orphan-snapshots',
    run: async (tx) => ({ ...(await runStoredDataV35(tx)) }),
    dryRun: async (tx) => ({
      ...(await runStoredDataV35(tx, { dryRun: true })),
    }),
  },
];

export interface StoredDataMigrationDryRun {
  version: number;
  name: string;
  supported: boolean;
  result: Record<string, unknown> | null;
}

/**
 * Reports pending stored-data migrations without writing. Migrations without
 * a dryRun hook are listed as unsupported and are not run.
 */
export async function dryRunStoredDataMigrations(
  tx: Db,
  fromVersion: number,
  toVersion = STORED_DATA_MIGRATION_VERSION,
  migrations: StoredDataMigration[] = STORED_DATA_MIGRATIONS
): Promise<StoredDataMigrationDryRun[]> {
  const report: StoredDataMigrationDryRun[] = [];
  for (const migration of migrations) {
    if (migration.version <= fromVersion || migration.version > toVersion) continue;
    if (!migration.dryRun) {
      report.push({
        version: migration.version,
        name: migration.name,
        supported: false,
        result: null,
      });
      continue;
    }
    report.push({
      version: migration.version,
      name: migration.name,
      supported: true,
      result: await migration.dryRun(tx),
    });
  }
  return report;
}

/** Runs every stored-data migration newer than `fromVersion`, in order. */
export async function runStoredDataMigrations(
  tx: Db,
  fromVersion: number,
  toVersion = STORED_DATA_MIGRATION_VERSION,
  migrations: StoredDataMigration[] = STORED_DATA_MIGRATIONS
): Promise<StoredDataMigrationApplied[]> {
  const applied: StoredDataMigrationApplied[] = [];
  for (const migration of migrations) {
    if (migration.version <= fromVersion || migration.version > toVersion) continue;
    const result = await migration.run(tx);
    applied.push({ version: migration.version, name: migration.name, result });
  }
  return applied;
}

export interface VersionedUpgradeOptions {
  lock: boolean;
  readVersion(tx: Db): Promise<number>;
  writeVersion(tx: Db, version: number): Promise<void>;
  toVersion?: number;
  /** Test hook; the real migrations are used when omitted. */
  migrations?: StoredDataMigration[];
}

/**
 * Runs pending stored-data migrations once under a shared lock. On Postgres
 * `pg_advisory_xact_lock` makes two starting Workers queue; the second one
 * reads the updated version and skips the work. SQLite serializes through its
 * single transaction queue.
 */
export async function applyVersionedStoredDataUpgrade(
  tx: Db,
  options: VersionedUpgradeOptions
): Promise<{
  fromVersion: number;
  toVersion: number;
  applied: StoredDataMigrationApplied[];
}> {
  if (options.lock) {
    await tx.run(
      'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
      ['forgepilot:schema_version']
    );
  }
  const target = options.toVersion ?? STORED_DATA_MIGRATION_VERSION;
  const fromVersion = await options.readVersion(tx);
  if (fromVersion >= target) {
    return { fromVersion, toVersion: fromVersion, applied: [] };
  }
  const applied = await runStoredDataMigrations(
    tx,
    fromVersion,
    target,
    options.migrations ?? STORED_DATA_MIGRATIONS
  );
  await options.writeVersion(tx, target);
  return { fromVersion, toVersion: target, applied };
}
