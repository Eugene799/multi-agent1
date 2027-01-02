import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, databaseKind, run, transaction } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createBuildProject } = await import('./engine');
const { repairStoredRecordV35 } = await import('./stored-data-v35');
const { dryRunStoredDataMigrations, runStoredDataMigrations } = await import('./stored-data-migrations');
const { runStoredDataDryRunReport } = await import('./stored-data-report');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');

let dbDir = '';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-v35-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function snapshotFiles(dir: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) {
      snapshot[name] = createHash('sha256')
        .update(fs.readFileSync(full))
        .digest('hex');
    }
  }
  return snapshot;
}

function projectRecord(
  id: string,
  fields: Record<string, unknown> = {}
): Record<string, unknown> {
  const record = {
    ...(createBuildProject({
      id,
      name: 'V35 fixture build',
      prompt: 'Build a fixture app for stored-data migration v35 tests.',
      projectType: 'fullstack-web-app',
      profile: 'quick',
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      agentsCatalog: INITIAL_AGENTS,
    }) as unknown as Record<string, unknown>),
    ...fields,
  };
  if (!('elapsedSource' in fields)) delete record.elapsedSource;
  return record;
}

async function insertProject(input: {
  id: string;
  workspaceId: string;
  data: string;
  deletedAt?: string | null;
}) {
  const now = new Date().toISOString();
  await run(
    `INSERT INTO projects
       (id, name, status, profile, updated_at, data, workspace_id, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      'V35 fixture build',
      'completed',
      'quick',
      now,
      input.data,
      input.workspaceId,
      input.deletedAt ?? null,
    ]
  );
}

async function insertCheckpoint(
  workspaceId: string,
  projectId: string,
  version: number,
  data: string
) {
  await run(
    `INSERT INTO checkpoint_snapshots
       (workspace_id, project_id, checkpoint_version, saved_at, data)
     VALUES (?, ?, ?, ?, ?)`,
    [workspaceId, projectId, version, new Date().toISOString(), data]
  );
}

async function insertReviewLink(
  id: string,
  workspaceId: string,
  projectId: string,
  snapshotData: string
) {
  await run(
    `INSERT INTO project_review_links
       (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
        snapshot_data, created_by, created_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, 'test-user', ?)`,
    [
      id,
      workspaceId,
      projectId,
      `hash-${id}`,
      `key-${id}`,
      snapshotData,
      new Date().toISOString(),
    ]
  );
}

test('v35 repair clears elapsed time without a valid source and keeps measured timing', () => {
  const missing = projectRecord('proj-v35-unit-missing', {
    elapsedSeconds: 11,
    metFastBuildTarget: true,
    targetMissReason: 'old preset',
  });
  const repaired = repairStoredRecordV35(missing);
  const out = repaired.project;
  assert.equal(repaired.changed, true);
  assert.equal(out.elapsedSeconds, null);
  assert.equal(out.metFastBuildTarget, null);
  assert.equal('elapsedSource' in out, false);
  assert.equal('targetMissReason' in out, false);
  assert.match(
    (out.storedDataWarnings as string[]).join(' '),
    /Stored-data migration v35 repaired this record: cleared elapsed time with no recorded source; reset fast-build target result; removed target miss reason\./
  );
  assert.deepEqual(repaired.counts, {
    clearedElapsed: 1,
    clearedElapsedSources: 0,
    missingElapsedSource: 1,
    invalidElapsedSource: 0,
    recomputedTargets: 1,
  });
  assert.equal(missing.elapsedSeconds, 11, 'the input record is not changed');

  const second = repairStoredRecordV35(out);
  assert.equal(second.changed, false);
  assert.deepEqual(second.counts, {
    clearedElapsed: 0,
    clearedElapsedSources: 0,
    missingElapsedSource: 0,
    invalidElapsedSource: 0,
    recomputedTargets: 0,
  });

  const zero = repairStoredRecordV35(
    projectRecord('proj-v35-unit-zero', {
      elapsedSeconds: 0,
      metFastBuildTarget: true,
    })
  );
  assert.equal(zero.changed, true);
  assert.equal(zero.project.elapsedSeconds, null, 'zero seconds without a source is cleared');
  assert.equal(zero.project.metFastBuildTarget, null);

  for (const elapsedSource of ['measured-build', 'sandbox-command-time']) {
    const kept = repairStoredRecordV35(
      projectRecord(`proj-v35-unit-valid-${elapsedSource}`, {
        elapsedSeconds: 45,
        elapsedSource,
        metFastBuildTarget: true,
      })
    );
    assert.equal(kept.changed, false, `${elapsedSource} keeps the elapsed time`);
    assert.equal(kept.project.elapsedSeconds, 45);
    assert.equal(kept.project.elapsedSource, elapsedSource);
    assert.equal(kept.project.metFastBuildTarget, true);
  }

  const invalid = repairStoredRecordV35(
    projectRecord('proj-v35-unit-invalid', {
      elapsedSeconds: 90,
      elapsedSource: 'legacy-canned',
      metFastBuildTarget: true,
      targetMissReason: 'old',
    })
  );
  assert.equal(invalid.changed, true);
  assert.equal(invalid.project.elapsedSeconds, null);
  assert.equal('elapsedSource' in invalid.project, false);
  assert.equal(invalid.project.metFastBuildTarget, null);
  assert.equal('targetMissReason' in invalid.project, false);
  assert.match(
    (invalid.project.storedDataWarnings as string[]).join(' '),
    /cleared elapsed time with an invalid source/
  );
  assert.deepEqual(invalid.counts, {
    clearedElapsed: 1,
    clearedElapsedSources: 1,
    missingElapsedSource: 0,
    invalidElapsedSource: 1,
    recomputedTargets: 1,
  });

  const sourceOnly = repairStoredRecordV35(
    projectRecord('proj-v35-unit-source-only', {
      elapsedSeconds: null,
      elapsedSource: 'legacy-canned',
      metFastBuildTarget: null,
    })
  );
  assert.equal(sourceOnly.changed, true);
  assert.equal(sourceOnly.project.elapsedSeconds, null);
  assert.equal('elapsedSource' in sourceOnly.project, false);
  assert.match(
    (sourceOnly.project.storedDataWarnings as string[]).join(' '),
    /removed invalid elapsed source/
  );
  assert.deepEqual(sourceOnly.counts, {
    clearedElapsed: 0,
    clearedElapsedSources: 1,
    missingElapsedSource: 0,
    invalidElapsedSource: 0,
    recomputedTargets: 0,
  });

  const staleTarget = repairStoredRecordV35(
    projectRecord('proj-v35-unit-stale-target', {
      elapsedSeconds: null,
      metFastBuildTarget: true,
      targetMissReason: 'old',
    })
  );
  assert.equal(staleTarget.changed, true);
  assert.equal(staleTarget.project.elapsedSeconds, null);
  assert.equal(staleTarget.project.metFastBuildTarget, null);
  assert.equal('targetMissReason' in staleTarget.project, false);
  assert.deepEqual(staleTarget.counts, {
    clearedElapsed: 0,
    clearedElapsedSources: 0,
    missingElapsedSource: 0,
    invalidElapsedSource: 0,
    recomputedTargets: 1,
  });
});

test('v35 dry-run report matches the real run and leaves orphan snapshots in place', async () => {
  if ((await databaseKind()) === 'postgres') return;
  const suffix = randomUUID().slice(0, 12);
  const workspaceId = `ws-v35-report-${suffix}`;
  const projectId = `proj-v35-report-active-${suffix}`;
  const deletedProjectId = `proj-v35-report-deleted-${suffix}`;
  const missingProjectId = `proj-v35-report-missing-${suffix}`;
  const reviewLinkId = `link-v35-report-${suffix}`;
  const now = new Date().toISOString();
  const activeRaw = JSON.stringify(
    projectRecord(projectId, {
      status: 'completed',
      elapsedSeconds: 11,
      metFastBuildTarget: true,
      targetMissReason: 'old preset',
    })
  );
  const activeSnapshotV1Raw = JSON.stringify(
    projectRecord(projectId, {
      elapsedSeconds: 0,
      metFastBuildTarget: false,
    })
  );
  const activeSnapshotV2Raw = JSON.stringify(
    projectRecord(projectId, {
      elapsedSeconds: 45,
      elapsedSource: 'sandbox-command-time',
      metFastBuildTarget: true,
    })
  );
  const deletedSnapshotV1Raw = JSON.stringify(
    projectRecord(deletedProjectId, {
      elapsedSeconds: 20,
      elapsedSource: 'measured-build',
      metFastBuildTarget: true,
    })
  );
  const deletedSnapshotV2Raw = JSON.stringify(
    projectRecord(deletedProjectId, {
      elapsedSeconds: 0,
      metFastBuildTarget: true,
    })
  );
  const missingSnapshotRaw = JSON.stringify(
    projectRecord(missingProjectId, {
      elapsedSeconds: 10,
      elapsedSource: 'measured-build',
      metFastBuildTarget: true,
    })
  );
  const reviewRaw = JSON.stringify(
    projectRecord(projectId, {
      elapsedSeconds: 30,
      elapsedSource: 'legacy-canned',
      metFastBuildTarget: true,
      targetMissReason: 'old',
    })
  );

  try {
    await insertProject({ id: projectId, workspaceId, data: activeRaw });
    await insertProject({
      id: deletedProjectId,
      workspaceId,
      data: '',
      deletedAt: now,
    });
    await insertCheckpoint(workspaceId, projectId, 1, activeSnapshotV1Raw);
    await insertCheckpoint(workspaceId, projectId, 2, activeSnapshotV2Raw);
    await insertCheckpoint(workspaceId, deletedProjectId, 1, deletedSnapshotV1Raw);
    await insertCheckpoint(workspaceId, deletedProjectId, 2, deletedSnapshotV2Raw);
    await insertCheckpoint(workspaceId, missingProjectId, 1, missingSnapshotRaw);
    await insertReviewLink(reviewLinkId, workspaceId, projectId, reviewRaw);
    await run('PRAGMA user_version = 34');

    const beforeReport = snapshotFiles(dbDir);
    const report = await runStoredDataDryRunReport({
      sqlitePath: process.env.FORGEPILOT_DB_PATH,
      databaseUrl: 'postgres://invalid.invalid/never-opened',
    });
    const afterReport = snapshotFiles(dbDir);
    assert.deepEqual(
      afterReport,
      beforeReport,
      'the dry-run report changes no file in the SQLite folder'
    );
    assert.equal(report.dryRun, true);
    assert.equal(report.database, 'sqlite');
    assert.equal(report.currentVersion, 34);
    assert.equal(report.targetVersion, 35);
    assert.deepEqual(report.pendingVersions, [35]);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.migrations.length, 1);
    assert.equal(report.migrations[0]?.version, 35);
    assert.equal(report.migrations[0]?.name, 'elapsed-source-and-orphan-snapshots');
    assert.equal(report.migrations[0]?.supported, true);
    const reportResult = report.migrations[0]?.result as Record<string, unknown>;
    assert.ok(reportResult);
    assert.equal(reportResult.dryRun, true);
    assert.equal(reportResult.repairedProjects, 1);
    assert.equal(reportResult.repairedSnapshots, 3);
    assert.equal(reportResult.clearedElapsed, 4);
    assert.equal(reportResult.missingElapsedSource, 3);
    assert.equal(reportResult.invalidElapsedSource, 1);
    assert.equal(reportResult.clearedElapsedSources, 1);
    assert.equal(reportResult.recomputedTargets, 4);
    assert.equal(reportResult.orphanSnapshots, 3);
    assert.deepEqual(reportResult.orphanSnapshotRefs, [
      {
        workspaceId,
        projectId: deletedProjectId,
        checkpointVersion: 1,
        reason: 'soft-deleted',
      },
      {
        workspaceId,
        projectId: deletedProjectId,
        checkpointVersion: 2,
        reason: 'soft-deleted',
      },
      {
        workspaceId,
        projectId: missingProjectId,
        checkpointVersion: 1,
        reason: 'missing-project',
      },
    ]);

    const versionRows = await all<{ user_version: number | string }>(
      'PRAGMA user_version'
    );
    assert.equal(Number(versionRows[0]?.user_version), 34, 'report leaves user_version unchanged');
    const activeBefore = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    assert.equal(activeBefore[0]?.data, activeRaw, 'report leaves project data unchanged');
    const snapshotsBefore = await all<{ project_id: string; checkpoint_version: number; data: string }>(
      'SELECT project_id, checkpoint_version, data FROM checkpoint_snapshots WHERE workspace_id = ? ORDER BY project_id, checkpoint_version',
      [workspaceId]
    );
    assert.equal(snapshotsBefore.length, 5, 'report leaves every checkpoint snapshot in place');
    const reviewBefore = await all<{ snapshot_data: string }>(
      'SELECT snapshot_data FROM project_review_links WHERE id = ?',
      [reviewLinkId]
    );
    assert.equal(reviewBefore[0]?.snapshot_data, reviewRaw, 'report leaves the review snapshot unchanged');

    const applied = await transaction((tx) => runStoredDataMigrations(tx, 34));
    assert.deepEqual(
      applied.map((entry) => entry.version),
      [35]
    );
    const realResult = applied[0]?.result as Record<string, unknown>;
    assert.equal(realResult.dryRun, false);
    assert.deepEqual(
      { ...realResult, dryRun: true },
      reportResult,
      'the dry-run report matches the real v35 migration'
    );

    const activeAfter = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    const repairedProject = JSON.parse(String(activeAfter[0]?.data)) as Record<string, unknown>;
    assert.equal(repairedProject.elapsedSeconds, null);
    assert.equal(repairedProject.metFastBuildTarget, null);
    assert.equal('elapsedSource' in repairedProject, false);
    assert.equal('targetMissReason' in repairedProject, false);
    assert.match(
      (repairedProject.storedDataWarnings as string[]).join(' '),
      /Stored-data migration v35 repaired this record/
    );

    const activeSnapshotV1 = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = 1',
      [workspaceId, projectId]
    );
    const repairedActiveSnapshot = JSON.parse(String(activeSnapshotV1[0]?.data)) as Record<string, unknown>;
    assert.equal(repairedActiveSnapshot.elapsedSeconds, null);
    assert.equal(repairedActiveSnapshot.metFastBuildTarget, null);
    const activeSnapshotV2 = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = 2',
      [workspaceId, projectId]
    );
    assert.equal(
      activeSnapshotV2[0]?.data,
      activeSnapshotV2Raw,
      'a snapshot with a valid elapsed source is unchanged'
    );
    const reviewAfter = await all<{ snapshot_data: string }>(
      'SELECT snapshot_data FROM project_review_links WHERE id = ?',
      [reviewLinkId]
    );
    const repairedReview = JSON.parse(String(reviewAfter[0]?.snapshot_data)) as Record<string, unknown>;
    assert.equal(repairedReview.elapsedSeconds, null);
    assert.equal('elapsedSource' in repairedReview, false);

    const deletedProject = await all<{ data: string; deleted_at: string | null }>(
      'SELECT data, deleted_at FROM projects WHERE workspace_id = ? AND id = ?',
      [workspaceId, deletedProjectId]
    );
    assert.equal(deletedProject.length, 1, 'the soft-deleted project row stays');
    assert.equal(deletedProject[0]?.data, '', 'the soft-deleted project row keeps its empty data');
    assert.equal(deletedProject[0]?.deleted_at, now);
    const deletedSnapshots = await all<{ checkpoint_version: number; data: string }>(
      'SELECT checkpoint_version, data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ? ORDER BY checkpoint_version',
      [workspaceId, deletedProjectId]
    );
    assert.equal(deletedSnapshots.length, 2, 'both orphan snapshots stay after the migration');
    assert.equal(
      deletedSnapshots[0]?.data,
      deletedSnapshotV1Raw,
      'an orphan snapshot with a valid elapsed source is unchanged'
    );
    const repairedOrphan = JSON.parse(String(deletedSnapshots[1]?.data)) as Record<string, unknown>;
    assert.equal(repairedOrphan.elapsedSeconds, null, 'an orphan snapshot without a source is cleared');
    assert.equal(repairedOrphan.metFastBuildTarget, null);
    const missingSnapshot = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ?',
      [workspaceId, missingProjectId]
    );
    assert.equal(missingSnapshot.length, 1, 'a snapshot with no project row stays');
    assert.equal(missingSnapshot[0]?.data, missingSnapshotRaw);
    const allSnapshots = await all<{ project_id: string }>(
      'SELECT project_id FROM checkpoint_snapshots WHERE workspace_id = ?',
      [workspaceId]
    );
    assert.equal(allSnapshots.length, 5, 'no checkpoint snapshot is deleted');

    const secondRun = await transaction((tx) => runStoredDataMigrations(tx, 34));
    const secondResult = secondRun[0]?.result as Record<string, unknown>;
    assert.equal(secondResult.dryRun, false);
    assert.equal(secondResult.repairedProjects, 0);
    assert.equal(secondResult.repairedSnapshots, 0);
    assert.equal(secondResult.clearedElapsed, 0);
    assert.equal(secondResult.clearedElapsedSources, 0);
    assert.equal(secondResult.orphanSnapshots, 3);
    assert.deepEqual(secondResult.orphanSnapshotRefs, reportResult.orphanSnapshotRefs);
    const snapshotsAfterSecond = await all<{ project_id: string }>(
      'SELECT project_id FROM checkpoint_snapshots WHERE workspace_id = ?',
      [workspaceId]
    );
    assert.equal(snapshotsAfterSecond.length, 5, 'a second run deletes no checkpoint snapshot');
  } finally {
    await run('PRAGMA user_version = 35').catch(() => undefined);
    await run('DELETE FROM project_review_links WHERE id = ?', [reviewLinkId]);
    await run('DELETE FROM checkpoint_snapshots WHERE workspace_id = ?', [workspaceId]);
    await run('DELETE FROM projects WHERE workspace_id = ?', [workspaceId]);
  }
});

test('v35 migration runs on the configured database and keeps soft-deleted rows', async () => {
  const suffix = randomUUID().slice(0, 12);
  const workspaceId = `ws-v35-db-${suffix}`;
  const projectId = `proj-v35-db-active-${suffix}`;
  const deletedProjectId = `proj-v35-db-deleted-${suffix}`;
  const deletedDataProjectId = `proj-v35-db-deleted-data-${suffix}`;
  const now = new Date().toISOString();
  const activeRaw = JSON.stringify(
    projectRecord(projectId, {
      elapsedSeconds: 11,
      metFastBuildTarget: true,
    })
  );
  const activeSnapshotRaw = JSON.stringify(
    projectRecord(projectId, {
      elapsedSeconds: 0,
      metFastBuildTarget: true,
    })
  );
  const deletedSnapshotV1Raw = JSON.stringify(
    projectRecord(deletedProjectId, {
      elapsedSeconds: 0,
      metFastBuildTarget: true,
    })
  );
  const deletedSnapshotV2Raw = JSON.stringify(
    projectRecord(deletedProjectId, {
      elapsedSeconds: 12,
      elapsedSource: 'measured-build',
      metFastBuildTarget: true,
    })
  );
  const deletedDataRaw = JSON.stringify(
    projectRecord(deletedDataProjectId, {
      elapsedSeconds: 5,
      metFastBuildTarget: true,
    })
  );

  try {
    await insertProject({ id: projectId, workspaceId, data: activeRaw });
    await insertProject({
      id: deletedProjectId,
      workspaceId,
      data: '',
      deletedAt: now,
    });
    await insertProject({
      id: deletedDataProjectId,
      workspaceId,
      data: deletedDataRaw,
      deletedAt: now,
    });
    await insertCheckpoint(workspaceId, projectId, 1, activeSnapshotRaw);
    await insertCheckpoint(workspaceId, deletedProjectId, 1, deletedSnapshotV1Raw);
    await insertCheckpoint(workspaceId, deletedProjectId, 2, deletedSnapshotV2Raw);

    const dryRun = await transaction((tx) => dryRunStoredDataMigrations(tx, 34));
    assert.deepEqual(
      dryRun.map((entry) => entry.version),
      [35]
    );
    assert.equal(dryRun[0]?.supported, true);
    const dryResult = dryRun[0]?.result as Record<string, unknown>;
    assert.equal(dryResult.dryRun, true);
    assert.equal(dryResult.repairedProjects, 2);
    assert.equal(dryResult.repairedSnapshots, 2);
    assert.equal(dryResult.clearedElapsed, 4);
    assert.equal(dryResult.missingElapsedSource, 4);
    assert.equal(dryResult.invalidElapsedSource, 0);
    assert.equal(dryResult.orphanSnapshots, 2);
    const activeAfterDry = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    assert.equal(activeAfterDry[0]?.data, activeRaw, 'dry run leaves the project row unchanged');
    const deletedAfterDry = await all<{ id: string }>(
      'SELECT id FROM projects WHERE workspace_id = ? AND id = ?',
      [workspaceId, deletedProjectId]
    );
    assert.equal(deletedAfterDry.length, 1, 'dry run leaves the soft-deleted row');

    const real = await transaction((tx) => runStoredDataMigrations(tx, 34));
    const realResult = real[0]?.result as Record<string, unknown>;
    assert.equal(realResult.dryRun, false);
    assert.deepEqual({ ...realResult, dryRun: true }, dryResult);

    const activeAfterReal = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    const repairedProject = JSON.parse(String(activeAfterReal[0]?.data)) as Record<string, unknown>;
    assert.equal(repairedProject.elapsedSeconds, null);
    assert.equal(repairedProject.metFastBuildTarget, null);
    assert.equal('elapsedSource' in repairedProject, false);
    const activeSnapshotAfter = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ?',
      [workspaceId, projectId]
    );
    const repairedSnapshot = JSON.parse(String(activeSnapshotAfter[0]?.data)) as Record<string, unknown>;
    assert.equal(repairedSnapshot.elapsedSeconds, null);
    const deletedRows = await all<{ id: string; data: string }>(
      'SELECT id, data FROM projects WHERE workspace_id = ? AND id = ?',
      [workspaceId, deletedProjectId]
    );
    assert.equal(deletedRows.length, 1, 'the real run keeps the soft-deleted project row');
    assert.equal(deletedRows[0]?.data, '');
    const deletedDataRow = await all<{ data: string; deleted_at: string | null }>(
      'SELECT data, deleted_at FROM projects WHERE workspace_id = ? AND id = ?',
      [workspaceId, deletedDataProjectId]
    );
    assert.equal(deletedDataRow.length, 1, 'a soft-deleted row with stored data stays');
    assert.equal(deletedDataRow[0]?.deleted_at, now);
    const repairedDeletedData = JSON.parse(String(deletedDataRow[0]?.data)) as Record<string, unknown>;
    assert.equal(repairedDeletedData.elapsedSeconds, null);
    assert.equal(repairedDeletedData.metFastBuildTarget, null);
    const orphanSnapshots = await all<{ checkpoint_version: number; data: string }>(
      'SELECT checkpoint_version, data FROM checkpoint_snapshots WHERE workspace_id = ? AND project_id = ? ORDER BY checkpoint_version',
      [workspaceId, deletedProjectId]
    );
    assert.equal(orphanSnapshots.length, 2, 'the real run keeps both orphan snapshots');
    assert.equal(orphanSnapshots[1]?.data, deletedSnapshotV2Raw);
    const repairedOrphan = JSON.parse(String(orphanSnapshots[0]?.data)) as Record<string, unknown>;
    assert.equal(repairedOrphan.elapsedSeconds, null);
  } finally {
    await run('DELETE FROM checkpoint_snapshots WHERE workspace_id = ?', [workspaceId]);
    await run('DELETE FROM projects WHERE workspace_id = ?', [workspaceId]);
  }
});
