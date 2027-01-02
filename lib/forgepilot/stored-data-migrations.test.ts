import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Db } from './db';

let dbDir = '';
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, databaseKind, resetStoreForTests, run, transaction } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createBuildProject } = await import('./engine');
const {
  applyVersionedStoredDataUpgrade,
  dryRunStoredDataMigrations,
  runStoredDataMigrations,
  STORED_DATA_MIGRATION_VERSION,
} = await import('./stored-data-migrations');
const { repairStoredProjectTypeDrift } = await import('./stored-record-drift');
const {
  readPlatformState,
  restoreProjectCheckpoint,
  writePlatformState,
} = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
type BuildProject = import('./types').BuildProject;

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-migrations-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const UPSERT_META = `INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

function driftedProject(id: string): BuildProject {
  const base = createBuildProject({
    id,
    name: 'Drift Guard',
    prompt: 'A test build',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    agentsCatalog: INITIAL_AGENTS,
  });
  const withFields = base as unknown as Record<string, unknown>;
  withFields.id = id;
  withFields.profile = 'turbo';
  withFields.projectType = 'legacy-type';
  withFields.status = 'queued';
  withFields.targetSeconds = 0;
  withFields.elapsedSeconds = -4;
  withFields.selectedAgents = ['frontend', 'gone-agent'];
  withFields.deployments = [
    {
      id: 'dep-cloudrun',
      environment: 'production',
      provider: 'Cloud Run',
      status: 'deployed',
      timestamp: new Date(0).toISOString(),
      userAuthorized: true,
      credentialsConfigured: true,
      notes: 'Old provider',
    },
    {
      id: 'dep-valid',
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'ready-for-preview',
      timestamp: new Date(0).toISOString(),
      userAuthorized: false,
      credentialsConfigured: true,
      notes: 'Kept record',
    },
    {
      id: 'dep-old-sandbox',
      environment: 'preview',
      provider: 'ForgePilot Preview Sandbox',
      status: 'ready-for-preview',
      timestamp: new Date(0).toISOString(),
      userAuthorized: false,
      credentialsConfigured: true,
      notes: 'Old provider record',
    },
    {
      id: 'dep-internal-preview',
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'ready-for-preview',
      timestamp: new Date(0).toISOString(),
      userAuthorized: false,
      credentialsConfigured: true,
      notes: 'Internal preview record',
      url: 'https://preview.forgepilot.internal/drift',
    },
  ];
  const firstTask = base.tasks[0];
  if (firstTask) {
    Object.assign(firstTask as unknown as Record<string, unknown>, {
      status: 'mystery',
      priority: 'urgent',
      agentId: 'gone-agent',
      assignedModel: '',
      wave: -2,
    });
  }
  const firstCheck = base.checks[0];
  if (firstCheck) {
    Object.assign(firstCheck as unknown as Record<string, unknown>, {
      status: 'legacy-pass',
    });
  }
  base.checks.push({ id: 'unknown-check', name: 'Unknown' } as never);
  base.tasks.push(null as never, 'not-a-task' as never);
  base.files.push(42 as never, 'not-a-file' as never);
  base.repairs.push(null as never, 'not-a-repair' as never);
  base.logs.push(7 as never, null as never);
  return base;
}

test('type drift repair removes old providers, fixes enums and is idempotent', () => {
  const drifted = driftedProject('proj-drift-unit');
  const first = repairStoredProjectTypeDrift(drifted);

  assert.equal(first.changed, true);
  assert.deepEqual(
    first.project.deployments.map((entry) => entry.id),
    ['dep-valid']
  );
  assert.equal(first.project.profile, 'standard');
  assert.equal(first.project.projectType, 'fullstack-web-app');
  assert.equal(first.project.targetSeconds, 180);
  assert.equal(first.project.elapsedSeconds, null);
  assert.equal(first.project.status, 'running');
  assert.deepEqual(first.project.selectedAgents, [
    'frontend-engineer',
    'review-repair-agent',
  ]);
  assert.equal(first.project.tasks[0]?.status, 'planned');
  assert.equal(first.project.tasks[0]?.priority, 'normal');
  assert.equal(first.project.tasks[0]?.agentId, 'review-repair-agent');
  assert.equal(first.project.tasks[0]?.assignedModel, 'glm-5.3-flash');
  assert.equal(first.project.checks.some((check) => (check.id as string) === 'unknown-check'), false);
  assert.equal(first.project.checks[0]?.status, 'not-run');
  assert.match((first.project.storedDataWarnings ?? []).join(' '), /Cloud Run/);
  assert.match((first.project.storedDataWarnings ?? []).join(' '), /ForgePilot Preview Sandbox/);
  assert.match((first.project.storedDataWarnings ?? []).join(' '), /preview\.forgepilot\.internal/);
  assert.match((first.project.storedDataWarnings ?? []).join(' '), /Unsupported build profile/);
  assert.equal(first.project.tasks.every((entry) => typeof entry === 'object' && entry !== null), true);
  assert.equal(first.project.files.every((entry) => typeof entry === 'object' && entry !== null), true);
  assert.equal(first.project.repairs.every((entry) => typeof entry === 'object' && entry !== null), true);
  assert.equal(first.project.logs.every((entry) => typeof entry === 'object' && entry !== null), true);
  const warnings = (first.project.storedDataWarnings ?? []).join(' ');
  assert.match(warnings, /Removed 2 task record\(s\) that were not objects/);
  assert.match(warnings, /Removed 2 file record\(s\) that were not objects/);
  assert.match(warnings, /Removed 2 repairs record\(s\) that were not objects/);
  assert.match(warnings, /Removed 2 logs record\(s\) that were not objects/);

  const second = repairStoredProjectTypeDrift(first.project);
  assert.equal(second.changed, false, 'a repaired project does not change again');
  assert.deepEqual(second.project.storedDataWarnings, first.project.storedDataWarnings);
});

test(
  'a failed migration rolls back its writes and version, then a retry applies once',
  { timeout: 15_000 },
  async () => {
    await run(UPSERT_META, ['migration-rollback-version', '30']);
    await run('DELETE FROM meta WHERE key = ?', ['migration-rollback-row']);
    const readVersion = async (tx: Db) => {
      const rows = await tx.all<{ value: string }>(
        'SELECT value FROM meta WHERE key = ?',
        ['migration-rollback-version']
      );
      return Number(rows[0]?.value ?? 0);
    };
    const writeVersion = async (tx: Db, version: number) => {
      await tx.run(UPSERT_META, ['migration-rollback-version', String(version)]);
    };
    const firstMigration = {
      version: 31,
      name: 'write-marker',
      run: async (tx: Db) => {
        await tx.run(UPSERT_META, ['migration-rollback-row', 'written']);
        return {};
      },
    };
    const failingMigration = {
      version: 32,
      name: 'fail-after-write',
      run: async () => {
        throw new Error('simulated migration failure');
      },
    };

    await assert.rejects(
      transaction(async (tx) => {
        await applyVersionedStoredDataUpgrade(tx, {
          lock: false,
          readVersion,
          writeVersion,
          toVersion: 32,
          migrations: [firstMigration, failingMigration],
        });
      }),
      /simulated migration failure/
    );
    const rolledBack = await all<{ key: string; value: string }>(
      'SELECT key, value FROM meta WHERE key IN (?, ?) ORDER BY key',
      ['migration-rollback-version', 'migration-rollback-row']
    );
    assert.deepEqual(
      rolledBack.map((row) => ({ key: row.key, value: row.value })),
      [{ key: 'migration-rollback-version', value: '30' }],
      'the version and the migration writes roll back together'
    );

    const fixedMigration = {
      version: 32,
      name: 'fixed',
      run: async (tx: Db) => {
        await tx.run(UPSERT_META, ['migration-rollback-row', 'written']);
        return {};
      },
    };
    const retried = await transaction((tx) =>
      applyVersionedStoredDataUpgrade(tx, {
        lock: false,
        readVersion,
        writeVersion,
        toVersion: 32,
        migrations: [firstMigration, fixedMigration],
      })
    );
    assert.equal(retried.fromVersion, 30);
    assert.equal(retried.toVersion, 32);
    assert.deepEqual(
      retried.applied.map((entry) => entry.version),
      [31, 32]
    );
    const afterRetry = await all<{ key: string; value: string }>(
      'SELECT key, value FROM meta WHERE key IN (?, ?) ORDER BY key',
      ['migration-rollback-version', 'migration-rollback-row']
    );
    assert.deepEqual(
      afterRetry.map((row) => ({ key: row.key, value: row.value })),
      [
        { key: 'migration-rollback-row', value: 'written' },
        { key: 'migration-rollback-version', value: '32' },
      ]
    );

    const skipped = await transaction((tx) =>
      applyVersionedStoredDataUpgrade(tx, {
        lock: false,
        readVersion,
        writeVersion,
        toVersion: 32,
        migrations: [firstMigration, fixedMigration],
      })
    );
    assert.equal(skipped.applied.length, 0);
  }
);

test(
  'concurrent migration starts apply the versioned upgrade only once',
  { timeout: 20_000 },
  async () => {
    const postgres = (await databaseKind()) === 'postgres';
    await run(UPSERT_META, ['migration-concurrent-version', '30']);
    await run(UPSERT_META, ['migration-concurrent-count', '0']);
    const migrations = [
      {
        version: 31,
        name: 'count-once',
        run: async (tx: Db) => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const rows = await tx.all<{ value: string }>(
            'SELECT value FROM meta WHERE key = ?',
            ['migration-concurrent-count']
          );
          const next = Number(rows[0]?.value ?? 0) + 1;
          await tx.run(UPSERT_META, ['migration-concurrent-count', String(next)]);
          return { next };
        },
      },
    ];
    async function readVersion(tx: Db) {
      const rows = await tx.all<{ value: string }>(
        'SELECT value FROM meta WHERE key = ?',
        ['migration-concurrent-version']
      );
      return Number(rows[0]?.value ?? 0);
    }
    async function writeVersion(tx: Db, version: number) {
      await tx.run(UPSERT_META, ['migration-concurrent-version', String(version)]);
    }
    const options = {
      lock: postgres,
      readVersion,
      writeVersion,
      migrations,
    };

    const results = await Promise.all([
      transaction((tx) => applyVersionedStoredDataUpgrade(tx, options)),
      transaction((tx) => applyVersionedStoredDataUpgrade(tx, options)),
    ]);
    const appliedCounts = results
      .map((result) => result.applied.length)
      .sort((a, b) => a - b);
    assert.deepEqual(appliedCounts, [0, 1], 'one starter migrates and one skips');
    const count = await all<{ value: string }>(
      'SELECT value FROM meta WHERE key = ?',
      ['migration-concurrent-count']
    );
    assert.equal(Number(count[0]?.value), 1, 'the migration body runs once');
    const version = await all<{ value: string }>(
      'SELECT value FROM meta WHERE key = ?',
      ['migration-concurrent-version']
    );
    assert.equal(version[0]?.value, String(STORED_DATA_MIGRATION_VERSION));
  }
);

test('stored-data migrations repair stored projects, checkpoints and review snapshots', async () => {
  const suffix = randomUUID().slice(0, 12);
  const workspaceId = `ws-drift-migration-${suffix}`;
  const projectId = `proj-drift-migration-${suffix}`;
  const raw = JSON.stringify(driftedProject(projectId));
  const now = new Date().toISOString();
  try {
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [projectId, 'Drift Migration', 'queued', 'turbo', now, raw, workspaceId]
    );
    await run(
      `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
       VALUES (?, ?, 1, ?, ?)`,
      [workspaceId, projectId, now, raw]
    );
    await run(
      `INSERT INTO project_review_links
         (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
          snapshot_data, created_by, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, 'test-user', ?)`,
      [`link-${suffix}`, workspaceId, projectId, `hash-${suffix}`, `key-${suffix}`, raw, now]
    );

    const applied = await transaction((tx) => runStoredDataMigrations(tx, 30));
    assert.deepEqual(
      applied.map((entry) => entry.version),
      [31, 32, 33, 34, 35]
    );
    assert.equal(STORED_DATA_MIGRATION_VERSION, 35);

    const projectRow = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    const checkpointRow = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots WHERE project_id = ?',
      [projectId]
    );
    const reviewRow = await all<{ snapshot_data: string }>(
      'SELECT snapshot_data FROM project_review_links WHERE id = ?',
      [`link-${suffix}`]
    );
    for (const data of [
      projectRow[0]?.data,
      checkpointRow[0]?.data,
      reviewRow[0]?.snapshot_data,
    ]) {
      const parsed = JSON.parse(String(data)) as BuildProject;
      assert.equal(
        parsed.deployments.some((entry) => entry.id === 'dep-cloudrun'),
        false
      );
      assert.match((parsed.storedDataWarnings ?? []).join(' '), /Cloud Run/);
    }
    const project = JSON.parse(String(projectRow[0]?.data)) as BuildProject;
    assert.equal(project.profile, 'standard');
    assert.equal(project.targetSeconds, 180);
  } finally {
    await run('DELETE FROM project_review_links WHERE id = ?', [`link-${suffix}`]);
    await run('DELETE FROM checkpoint_snapshots WHERE project_id = ?', [projectId]);
    await run('DELETE FROM projects WHERE id = ?', [projectId]);
  }
});

test('store write, read, checkpoint restore and review snapshots sanitize drifted records', async () => {
  const suffix = randomUUID().slice(0, 12);
  const workspaceId = `ws-drift-guard-${suffix}`;
  const project = driftedProject(`proj-drift-guard-${suffix}`);
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 30,
  });

  const stored = await all<{ data: string }>(
    'SELECT data FROM projects WHERE workspace_id = ? AND id = ?',
    [workspaceId, project.id]
  );
  const storedProject = JSON.parse(String(stored[0]?.data)) as BuildProject;
  assert.equal(storedProject.deployments.some((entry) => entry.id === 'dep-cloudrun'), false);
  assert.match((storedProject.storedDataWarnings ?? []).join(' '), /Cloud Run/);

  const state = await readPlatformState(workspaceId);
  const readProject = state.projects.find((entry) => entry.id === project.id);
  assert.equal(readProject?.deployments.some((entry) => entry.id === 'dep-cloudrun'), false);
  assert.match((readProject?.storedDataWarnings ?? []).join(' '), /Cloud Run/);

  // A raw legacy checkpoint that bypasses the write sanitizer must still be
  // repaired by restore.
  await run(
    `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
     VALUES (?, ?, 77, ?, ?)`,
    [workspaceId, project.id, new Date().toISOString(), JSON.stringify(project)]
  );
  const restored = await restoreProjectCheckpoint(workspaceId, project.id, 77);
  assert.ok(restored);
  assert.equal(restored.deployments.some((entry) => entry.id === 'dep-cloudrun'), false);
  assert.equal(restored.profile, 'standard');
  assert.match((restored.storedDataWarnings ?? []).join(' '), /Cloud Run/);
});

function projectWithInternalPreview(id: string, name: string): BuildProject {
  const base = createBuildProject({
    id,
    name,
    prompt: 'A legacy build with an internal preview record.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    agentsCatalog: INITIAL_AGENTS,
  });
  return {
    ...base,
    deployments: [
      {
        id: `dep-internal-${id}`,
        environment: 'preview',
        provider: 'ForgePilot Preview Sandbox',
        status: 'ready-for-preview',
        timestamp: new Date(0).toISOString(),
        userAuthorized: false,
        credentialsConfigured: true,
        notes: 'Old internal preview record',
        url: `https://preview.forgepilot.internal/${id}`,
      },
    ],
  };
}

test(
  'dry-run previews migration 31 and matches the real run without writing',
  { timeout: 15_000 },
  async () => {
    const suffix = randomUUID().slice(0, 12);
    const workspaceId = `ws-legacy-preview-${suffix}`;
    const projectId = `proj-legacy-preview-${suffix}`;
    const demoId = 'proj-global-erp';
    const linkId = `link-legacy-preview-${suffix}`;
    const now = new Date().toISOString();
    const keptRaw = JSON.stringify(projectWithInternalPreview(projectId, 'Kept build'));
    const demoRaw = JSON.stringify(
      projectWithInternalPreview(demoId, 'OmniSupply Global Procurement Suite')
    );

    try {
      await run(UPSERT_META, ['legacyDemoCleanup', 'pending']);
      // Capture rows that other tests in this file leave behind so the test
      // can assert the exact counts added by its own fixture.
      const baselineDry = await transaction((tx) =>
        dryRunStoredDataMigrations(tx, 30, 31)
      );
      const baseline = baselineDry[0]?.result ?? {};
      await run(
        `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [projectId, 'Kept build', 'running', 'quick', now, keptRaw, workspaceId]
      );
      await run(
        `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [demoId, 'OmniSupply Global Procurement Suite', 'completed', 'quick', now, demoRaw, 'ws-default']
      );
      await run(
        `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
         VALUES (?, ?, 1, ?, ?)`,
        [workspaceId, projectId, now, keptRaw]
      );
      await run(
        `INSERT INTO project_review_links
           (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
            snapshot_data, created_by, created_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, 'test-user', ?)`,
        [linkId, workspaceId, projectId, `hash-${suffix}`, `key-${suffix}`, keptRaw, now]
      );
      await run(
        `INSERT INTO preview_checks
           (workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
         VALUES (?, ?, ?, ?, 1, 'old', ?), (?, ?, ?, ?, 1, 'old', ?)`,
        [
          workspaceId,
          projectId,
          `dep-internal-${projectId}`,
          now,
          now,
          'ws-default',
          demoId,
          `dep-internal-${demoId}`,
          now,
          now,
        ]
      );

      const dry = await transaction((tx) => dryRunStoredDataMigrations(tx, 30, 31));
      assert.deepEqual(
        dry.map((entry) => [entry.version, entry.supported]),
        [[31, true]]
      );
      const preview = dry[0]?.result;
      assert.ok(preview);
      assert.equal(preview.dryRun, true);
      assert.equal(
        Number(preview.deletedProjects) - Number(baseline.deletedProjects ?? 0),
        1
      );
      assert.equal(
        Number(preview.cleanedProjects) - Number(baseline.cleanedProjects ?? 0),
        1
      );
      assert.equal(
        Number(preview.removedDeployments) -
          Number(baseline.removedDeployments ?? 0),
        4
      );
      assert.equal(
        Number(preview.cleanedSnapshots) - Number(baseline.cleanedSnapshots ?? 0),
        2
      );
      assert.equal(preview.legacyMarkerRemoved, true);

      const keptBefore = await all<{ data: string }>(
        'SELECT data FROM projects WHERE id = ?',
        [projectId]
      );
      assert.equal(keptBefore[0]?.data, keptRaw, 'preview leaves the project row unchanged');
      const demoBefore = await all<{ id: string }>(
        'SELECT id FROM projects WHERE id = ?',
        [demoId]
      );
      assert.equal(demoBefore.length, 1, 'preview leaves the demo row in place');
      const checkpointBefore = await all<{ data: string }>(
        'SELECT data FROM checkpoint_snapshots WHERE project_id = ?',
        [projectId]
      );
      assert.equal(checkpointBefore[0]?.data, keptRaw);
      const linkBefore = await all<{ snapshot_data: string }>(
        'SELECT snapshot_data FROM project_review_links WHERE id = ?',
        [linkId]
      );
      assert.equal(linkBefore[0]?.snapshot_data, keptRaw);
      const checksBefore = await all<{ n: number | string }>(
        'SELECT COUNT(*) AS n FROM preview_checks WHERE project_id IN (?, ?)',
        [projectId, demoId]
      );
      assert.equal(Number(checksBefore[0]?.n), 2);
      const markerBefore = await all<{ key: string }>(
        "SELECT key FROM meta WHERE key = 'legacyDemoCleanup'"
      );
      assert.equal(markerBefore.length, 1);

      const applied = await transaction((tx) => runStoredDataMigrations(tx, 30, 31));
      assert.deepEqual(
        applied.map((entry) => entry.version),
        [31]
      );
      assert.deepEqual(
        preview,
        { ...applied[0]?.result, dryRun: true },
        'the v31 preview counts match the real migration'
      );

      const demoAfter = await all<{ id: string }>(
        'SELECT id FROM projects WHERE id = ?',
        [demoId]
      );
      assert.equal(demoAfter.length, 0, 'the real v31 run deletes the demo row');
      const keptAfter = await all<{ data: string }>(
        'SELECT data FROM projects WHERE id = ?',
        [projectId]
      );
      const cleaned = JSON.parse(String(keptAfter[0]?.data)) as BuildProject;
      assert.equal(cleaned.deployments.length, 0);
      const checksAfter = await all<{ n: number | string }>(
        'SELECT COUNT(*) AS n FROM preview_checks WHERE project_id IN (?, ?)',
        [projectId, demoId]
      );
      assert.equal(Number(checksAfter[0]?.n), 0);
      const markerAfter = await all<{ key: string }>(
        "SELECT key FROM meta WHERE key = 'legacyDemoCleanup'"
      );
      assert.equal(markerAfter.length, 0);
    } finally {
      await run('DELETE FROM preview_checks WHERE project_id IN (?, ?)', [projectId, demoId]);
      await run('DELETE FROM project_review_links WHERE id = ?', [linkId]);
      await run('DELETE FROM checkpoint_snapshots WHERE project_id IN (?, ?)', [projectId, demoId]);
      await run('DELETE FROM projects WHERE id IN (?, ?)', [projectId, demoId]);
      await run("DELETE FROM meta WHERE key = 'legacyDemoCleanup'");
    }
  }
);

test(
  'dry-run previews migration 32 and matches the real run without writing',
  { timeout: 15_000 },
  async () => {
    const suffix = randomUUID().slice(0, 12);
    const workspaceId = `ws-drift-preview-${suffix}`;
    const projectId = `proj-drift-preview-${suffix}`;
    const linkId = `link-drift-preview-${suffix}`;
    const now = new Date().toISOString();
    const drifted = driftedProject(projectId);
    // Migration 31 runs before 32. Keep its internal preview rows out of this
    // fixture, so the preview and the real v32 run see the same stored rows.
    const baseRaw = JSON.stringify({
      ...drifted,
      deployments: drifted.deployments.filter(
        (entry) => !String(entry.url ?? '').includes('preview.forgepilot.internal')
      ),
    });

    try {
      // Capture rows that other tests in this file leave behind so the test
      // can assert the exact counts added by its own fixture.
      const baselineDry = await transaction((tx) =>
        dryRunStoredDataMigrations(tx, 31, 32)
      );
      const baseline = baselineDry[0]?.result ?? {};
      await run(
        `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [projectId, 'Drift preview build', 'queued', 'turbo', now, baseRaw, workspaceId]
      );
      await run(
        `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
         VALUES (?, ?, 1, ?, ?)`,
        [workspaceId, projectId, now, baseRaw]
      );
      await run(
        `INSERT INTO project_review_links
           (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
            snapshot_data, created_by, created_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, 'test-user', ?)`,
        [linkId, workspaceId, projectId, `hash-${suffix}`, `key-${suffix}`, baseRaw, now]
      );

      const dry = await transaction((tx) => dryRunStoredDataMigrations(tx, 31, 32));
      assert.deepEqual(
        dry.map((entry) => [entry.version, entry.supported]),
        [[32, true]]
      );
      const preview = dry[0]?.result;
      assert.ok(preview);
      assert.equal(preview.dryRun, true);
      assert.equal(
        Number(preview.repairedProjects) - Number(baseline.repairedProjects ?? 0),
        1
      );
      assert.equal(
        Number(preview.repairedSnapshots) -
          Number(baseline.repairedSnapshots ?? 0),
        2
      );
      assert.ok(
        Number(preview.warningCount) > Number(baseline.warningCount ?? 0),
        'the fixture adds stored-data warnings'
      );

      const beforeRows = await all<{ data: string }>(
        'SELECT data FROM projects WHERE id = ?',
        [projectId]
      );
      assert.equal(beforeRows[0]?.data, baseRaw, 'preview leaves the project row unchanged');
      const checkpointBefore = await all<{ data: string }>(
        'SELECT data FROM checkpoint_snapshots WHERE project_id = ?',
        [projectId]
      );
      assert.equal(checkpointBefore[0]?.data, baseRaw);
      const linkBefore = await all<{ snapshot_data: string }>(
        'SELECT snapshot_data FROM project_review_links WHERE id = ?',
        [linkId]
      );
      assert.equal(linkBefore[0]?.snapshot_data, baseRaw);

      const applied = await transaction((tx) => runStoredDataMigrations(tx, 31, 32));
      assert.deepEqual(
        applied.map((entry) => entry.version),
        [32]
      );
      assert.deepEqual(
        preview,
        { ...applied[0]?.result, dryRun: true },
        'the v32 preview counts match the real migration'
      );
      const afterRows = await all<{ data: string }>(
        'SELECT data FROM projects WHERE id = ?',
        [projectId]
      );
      const repaired = JSON.parse(String(afterRows[0]?.data)) as BuildProject;
      assert.equal(repaired.profile, 'standard');
      assert.equal(repaired.deployments.some((entry) => entry.id === 'dep-cloudrun'), false);
    } finally {
      await run('DELETE FROM project_review_links WHERE id = ?', [linkId]);
      await run('DELETE FROM checkpoint_snapshots WHERE project_id = ?', [projectId]);
      await run('DELETE FROM projects WHERE id = ?', [projectId]);
    }
  }
);
