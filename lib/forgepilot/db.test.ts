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
