import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-db-'));
process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, resetStoreForTests, transaction } = await import('./db');
const { cleanUpTestRun } = await import('./test-run');

before(async () => {
  await resetStoreForTests();
});

after(async () => {
  await cleanUpTestRun();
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
