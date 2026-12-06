import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, databaseKind, resetStoreForTests, transaction } = await import('./db');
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
