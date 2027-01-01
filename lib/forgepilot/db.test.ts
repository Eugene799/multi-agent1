import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, databaseKind, resetStoreForTests, run, transaction } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-db-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const UPSERT_META = `INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

async function readMeta(keys: string[]): Promise<Array<{ key: string; value: string }>> {
  const rows = await all<{ key: string; value: string }>(
    `SELECT key, value FROM meta WHERE key IN (${keys.map(() => '?').join(', ')}) ORDER BY key`,
    keys
  );
  return rows.map((row) => ({ key: String(row.key), value: String(row.value) }));
}

test(
  'a transaction started inside a transaction runs inline and commits with it',
  { timeout: 10_000 },
  async () => {
    const outcome = await transaction(async (tx) => {
      await tx.run(UPSERT_META, ['queue-nested', 'outer']);
      return transaction(async (inner) => {
        await inner.run(UPSERT_META, ['queue-nested-inner', 'inner']);
        return 'inner-done';
      });
    });

    assert.equal(outcome, 'inner-done');
    assert.deepEqual(await readMeta(['queue-nested', 'queue-nested-inner']), [
      { key: 'queue-nested', value: 'outer' },
      { key: 'queue-nested-inner', value: 'inner' },
    ]);
  }
);

test(
  'a concurrent transaction stays independent of the one it queued behind',
  { timeout: 10_000 },
  async () => {
    const failing = transaction(async (tx) => {
      await tx.run(UPSERT_META, ['queue-independent', 'rolled-back']);
      await new Promise((resolve) => setTimeout(resolve, 25));
      throw new Error('roll back the outer transaction');
    });

    const concurrent = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await transaction(async (tx) => {
        await tx.run(UPSERT_META, ['queue-independent', 'committed']);
      });
    })();

    await assert.rejects(failing, /roll back the outer transaction/);
    await concurrent;

    assert.deepEqual(
      await readMeta(['queue-independent']),
      [{ key: 'queue-independent', value: 'committed' }],
      'the queued transaction commits on its own, not inside the rolled-back one'
    );
  }
);

test('the store opens the database its configuration names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-paths-'));
  const first = path.join(dir, 'first.db');
  const second = path.join(dir, 'second.db');
  const file = process.env.FORGEPILOT_DB_PATH;
  const postgres = (await databaseKind()) === 'postgres';

  try {
    process.env.FORGEPILOT_DB_PATH = first;
    await resetStoreForTests();
    await all(UPSERT_META, ['path-first', 'a']);

    process.env.FORGEPILOT_DB_PATH = second;
    await resetStoreForTests();
    await all(UPSERT_META, ['path-second', 'b']);
    // Postgres names its database in DATABASE_URL, so the file path means
    // nothing there and the same store still holds the first row.
    assert.deepEqual(
      await readMeta(['path-first']),
      postgres ? [{ key: 'path-first', value: 'a' }] : [],
      postgres ? 'Postgres follows the URL' : 'another file is another database'
    );

    process.env.FORGEPILOT_DB_PATH = first;
    await resetStoreForTests();
    assert.deepEqual(
      await readMeta(['path-first']),
      [{ key: 'path-first', value: 'a' }],
      'the first database kept its row'
    );
  } finally {
    if (file) process.env.FORGEPILOT_DB_PATH = file;
    await resetStoreForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh database seeds no demo projects and stored projects survive opening it again', async () => {
  const { LEGACY_WORKSPACE_ID } = await import('./db');
  const { readPlatformState, writePlatformState } = await import('./store');
  const { INITIAL_AGENTS } = await import('./config');
  const { createBuildProject } = await import('./engine');

  await resetStoreForTests();
  const legacy = await readPlatformState(LEGACY_WORKSPACE_ID);
  assert.equal(
    legacy.projects.length,
    0,
    'the legacy workspace is not seeded with demo projects'
  );

  const project = createBuildProject({
    id: 'proj-stored-projects',
    name: 'Stored Project Test App',
    prompt: 'Build an app to check that stored projects are kept.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  await writePlatformState('ws-stored-projects', {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: 6,
    retentionDays: 30,
  });

  await resetStoreForTests();
  const reopened = await readPlatformState('ws-stored-projects');
  assert.deepEqual(
    reopened.projects.map((entry) => entry.id),
    [project.id],
    'a stored project survives opening the database again'
  );
  const legacyAfter = await readPlatformState(LEGACY_WORKSPACE_ID);
  assert.equal(legacyAfter.projects.length, 0, 'no demo projects were added on reopen');
});

test('migration version 31 removes old seeded demo projects and preview.forgepilot.internal deployment records on SQLite and Postgres', { timeout: 20_000 }, async () => {
  const postgres = (await databaseKind()) === 'postgres';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-legacy-cleanup-'));
  const file = process.env.FORGEPILOT_DB_PATH;
  const cleanupDb = path.join(dir, 'legacy.db');

  try {
    process.env.FORGEPILOT_DB_PATH = cleanupDb;
    await resetStoreForTests();
    await all('SELECT 1');
    const { LEGACY_DEMO_CLEANUP_META_KEY } = await import('./legacy-data-cleanup');
    const { INITIAL_AGENTS } = await import('./config');
    const { createBuildProject } = await import('./engine');
    const now = new Date().toISOString();
    const makeProject = (id: string, name: string) => {
      const project = createBuildProject({
        id,
        name,
        prompt: 'Build a stored project for the legacy cleanup test.',
        projectType: 'fullstack-web-app',
        profile: 'quick',
        concurrencyLimit: 6,
        agentsCatalog: INITIAL_AGENTS,
      });
      return {
        ...project,
        deployments: [
          {
            id: `dep-preview-${id}`,
            environment: 'preview' as const,
            provider: 'ForgePilot Preview Sandbox' as const,
            status: 'ready-for-preview' as const,
            timestamp: now,
            userAuthorized: false,
            credentialsConfigured: false,
            notes: 'Old internal preview record.',
            url: `https://preview.forgepilot.internal/${id}`,
          },
          {
            id: `dep-real-${id}`,
            environment: 'preview' as const,
            provider: 'Cloudflare Workers' as const,
            status: 'deployed' as const,
            timestamp: now,
            userAuthorized: true,
            credentialsConfigured: true,
            notes: 'Real preview deployment.',
            url: `https://${id}.example.workers.dev`,
          },
          ...project.deployments,
        ],
      };
    };
    const insertProject = async (
      workspaceId: string,
      project: ReturnType<typeof makeProject>
    ) => {
      await run(
        `INSERT INTO projects
           (id, name, status, profile, updated_at, data, workspace_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          project.id,
          project.name,
          project.status,
          project.profile,
          now,
          JSON.stringify(project),
          workspaceId,
        ]
      );
    };

    // Other test cases share the Postgres schema, so this case starts with no
    // project content rows of its own.
    await run('DELETE FROM preview_checks');
    await run('DELETE FROM project_review_comments').catch(() => undefined);
    await run('DELETE FROM project_review_links');
    await run('DELETE FROM checkpoint_snapshots');
    await run('DELETE FROM projects');

    const demo = makeProject('proj-sla-portal', 'Sentinel SLA & Incident Portal');
    const keptLegacy = makeProject('proj-kept-legacy', 'Kept Legacy Build');
    const keptOther = makeProject('proj-kept-other', 'Kept Other Workspace Build');
    // A removed deployment provider from an old stored record: migration 32
    // must remove it and leave a visible warning on the project.
    keptLegacy.deployments = [
      ...keptLegacy.deployments,
      {
        id: 'dep-cloudrun-legacy',
        environment: 'production',
        provider: 'Cloud Run' as never,
        status: 'deployed',
        timestamp: now,
        userAuthorized: true,
        credentialsConfigured: true,
        notes: 'Removed provider from an old stored record.',
      },
    ];
    await insertProject('ws-default', demo);
    await insertProject('ws-default', keptLegacy);
    await insertProject('ws-other', keptOther);
    await run(
      `INSERT INTO checkpoint_snapshots
         (workspace_id, project_id, checkpoint_version, saved_at, data)
       VALUES (?, ?, ?, ?, ?)`,
      ['ws-default', demo.id, 1, now, JSON.stringify(demo)]
    );
    await run(
      `INSERT INTO checkpoint_snapshots
         (workspace_id, project_id, checkpoint_version, saved_at, data)
       VALUES (?, ?, ?, ?, ?)`,
      ['ws-default', keptLegacy.id, 1, now, JSON.stringify(keptLegacy)]
    );
    const insertCheck = async (
      projectId: string,
      deploymentId: string,
      note: string
    ) => {
      await run(
        `INSERT INTO preview_checks
           (workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['ws-default', projectId, deploymentId, now, 1, note, now]
      );
    };
    await insertCheck(demo.id, `dep-preview-${demo.id}`, 'Demo preview check');
    await insertCheck(
      keptLegacy.id,
      `dep-preview-${keptLegacy.id}`,
      'Old internal preview check'
    );
    await insertCheck(
      keptLegacy.id,
      `dep-real-${keptLegacy.id}`,
      'Real preview check'
    );
    await run(
      `INSERT INTO project_review_links
         (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
          snapshot_data, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'link-kept-legacy',
        'ws-default',
        keptLegacy.id,
        'hash-kept-legacy',
        1,
        'build-key-kept-legacy',
        JSON.stringify(keptLegacy),
        'test-user',
        now,
      ]
    );

    // Put the shared schema version back to 30 and leave the old separate
    // marker present, so opening the store runs version 31 and removes it.
    await run(UPSERT_META, [LEGACY_DEMO_CLEANUP_META_KEY, JSON.stringify({ version: 2 })]);
    if (postgres) {
      await run(UPSERT_META, ['schema_version', '30']);
    } else {
      await resetStoreForTests();
      const { DatabaseSync } = await import('node:sqlite');
      const raw = new DatabaseSync(cleanupDb);
      raw.exec('PRAGMA user_version = 30;');
      raw.close();
    }
    await resetStoreForTests();
    await all('SELECT 1');

    const remaining = await all<{ id: string; data: string }>(
      'SELECT id, data FROM projects ORDER BY id'
    );
    assert.deepEqual(
      remaining.map((row) => row.id),
      [keptLegacy.id, keptOther.id],
      'only the old seeded demo project is deleted'
    );
    for (const row of remaining) {
      const project = JSON.parse(String(row.data)) as {
        deployments: Array<{ id?: string; url?: string }>;
        storedDataWarnings?: string[];
      };
      const urls = project.deployments.map((entry) => entry.url ?? '');
      assert.equal(
        project.deployments.some((entry) => entry.id === 'dep-cloudrun-legacy'),
        false,
        'migration 32 removes a deployment from a removed provider'
      );
      if (row.id === keptLegacy.id) {
        assert.match(
          (project.storedDataWarnings ?? []).join(' '),
          /unsupported provider "Cloud Run"/,
          'migration 32 flags the removed provider on the project'
        );
      }
      assert.equal(
        urls.some((url) => url.includes('preview.forgepilot.internal')),
        false,
        `${row.id} keeps no old internal preview record`
      );
      assert.equal(
        urls.some((url) => url.includes('.example.workers.dev')),
        true,
        `${row.id} keeps its real preview record`
      );
    }
    const checks = await all<{ project_id: string; deployment_id: string }>(
      'SELECT project_id, deployment_id FROM preview_checks ORDER BY deployment_id'
    );
    assert.deepEqual(
      checks.map((row) => ({
        projectId: row.project_id,
        deploymentId: row.deployment_id,
      })),
      [
        {
          projectId: keptLegacy.id,
          deploymentId: `dep-real-${keptLegacy.id}`,
        },
      ],
      'checks for removed projects or old preview records are gone'
    );
    const snapshots = await all<{ project_id: string }>(
      'SELECT project_id FROM checkpoint_snapshots'
    );
    assert.deepEqual(
      snapshots.map((row) => row.project_id),
      [keptLegacy.id],
      'the demo checkpoint is deleted and the kept checkpoint stays'
    );
    const reviewRows = await all<{ snapshot_data: string }>(
      'SELECT snapshot_data FROM project_review_links'
    );
    assert.equal(reviewRows.length, 1);
    const reviewProject = JSON.parse(String(reviewRows[0].snapshot_data)) as {
      deployments: Array<{ url?: string }>;
    };
    assert.equal(
      reviewProject.deployments.some((entry) =>
        (entry.url ?? '').includes('preview.forgepilot.internal')
      ),
      false,
      'the shared review snapshot keeps no old internal preview record'
    );
    assert.equal(
      reviewProject.deployments.some((entry) =>
        (entry.url ?? '').includes('.example.workers.dev')
      ),
      true,
      'the shared review snapshot keeps its real preview record'
    );
    const snapshotted = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots'
    );
    assert.equal(
      (JSON.parse(String(snapshotted[0].data)) as {
        deployments: Array<{ url?: string }>;
      }).deployments.some((entry) =>
        (entry.url ?? '').includes('preview.forgepilot.internal')
      ),
      false,
      'the kept checkpoint keeps no old internal preview record'
    );
    const marker = await readMeta([LEGACY_DEMO_CLEANUP_META_KEY]);
    assert.equal(marker.length, 0, 'the old separate cleanup marker is removed');
    if (postgres) {
      const version = await readMeta(['schema_version']);
      assert.equal(version[0]?.value, '34', 'Postgres records the shared migration version');
    } else {
      const version = await all<{ user_version: number | string }>('PRAGMA user_version');
      assert.equal(Number(version[0]?.user_version), 34, 'SQLite records the shared migration version');
    }
  } finally {
    if (file) process.env.FORGEPILOT_DB_PATH = file;
    await resetStoreForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plan credit migration updates active paid balances and keeps pack credits', async () => {
  if ((await databaseKind()) === 'postgres') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-plan-credits-'));
  const file = process.env.FORGEPILOT_DB_PATH;
  const migrationDb = path.join(dir, 'migration.db');
  const fixtures = [
    { id: 'ws-migrate-basic', mode: 0, plan: 'basic', status: 'active', oldCredits: 20, pack: 10, expected: 5 },
    { id: 'ws-migrate-pro', mode: 1, plan: 'pro', status: 'active', oldCredits: 700, pack: 5, expected: 99 },
    { id: 'ws-migrate-canceled', mode: 0, plan: 'starter', status: 'canceled', oldCredits: 0, pack: 7, expected: 0 },
    { id: 'ws-migrate-free', mode: 0, plan: 'free', status: 'inactive', oldCredits: 0, pack: 4, expected: 0 },
    { id: 'ws-migrate-plus', mode: 0, plan: 'plus', status: 'past_due', oldCredits: 75, pack: 3, expected: 15 },
    { id: 'ws-migrate-starter', mode: 0, plan: 'starter', status: 'trialing', oldCredits: 175, pack: 0, expected: 29 },
  ];

  try {
    process.env.FORGEPILOT_DB_PATH = migrationDb;
    await resetStoreForTests();
    await all('SELECT 1');
    const now = new Date().toISOString();
    for (const row of fixtures) {
      await run(
        `INSERT INTO workspace_billing
           (workspace_id, plan, status, stripe_livemode, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [row.id, row.plan, row.status, row.mode, now]
      );
      await run(
        `INSERT INTO workspace_credits
           (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [row.id, row.mode, row.oldCredits, row.pack, null, now]
      );
    }

    await resetStoreForTests();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(migrationDb);
    raw.exec('PRAGMA user_version = 18;');
    raw.close();
    const migrated = await all<{
      workspace_id: string;
      plan_credits: number | string;
      pack_credits: number | string;
    }>('SELECT workspace_id, plan_credits, pack_credits FROM workspace_credits');
    const balances = Object.fromEntries(
      migrated.map((row) => [
        row.workspace_id,
        { planCredits: Number(row.plan_credits), packCredits: Number(row.pack_credits) },
      ])
    );
    assert.deepEqual(
      balances,
      Object.fromEntries(
        fixtures.map((row) => [row.id, { planCredits: row.expected, packCredits: row.pack }])
      )
    );
  } finally {
    if (file) process.env.FORGEPILOT_DB_PATH = file;
    await resetStoreForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
