import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-run-'));
process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, databaseKind, ensureStoreReady, getDatabaseUrl, run } = await import('./db');
const { LEGACY_WORKSPACE_ID } = await import('./db');
const { cleanUpTestRun, isLoopbackUrl } = await import('./test-run');

const loopbackPostgres =
  (await databaseKind()) === 'postgres' && isLoopbackUrl(await getDatabaseUrl());
const skip = loopbackPostgres ? false : 'the cleanup only removes rows from a loopback Postgres';

before(async () => {
  await cleanUpTestRun();
});

after(async () => {
  await cleanUpTestRun();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('the cleanup at the start of a file removes the rows a crashed run left', { skip }, async () => {
  await ensureStoreReady();
  const count = async (clause: string, params: unknown[] = []): Promise<number> => {
    const rows = await all<{ count: string | number }>(
      `SELECT COUNT(*) AS count ${clause}`,
      params
    );
    return Number(rows[0]?.count ?? 0);
  };

  assert.equal(
    await count('FROM projects WHERE workspace_id = ?', [LEGACY_WORKSPACE_ID]),
    4,
    'the seed starts with its four projects'
  );

  // The rows a run leaves behind when it dies before its cleanup: an account
  // with its own workspace, a membership and an audit entry.
  const now = new Date().toISOString();
  await run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
    'usr_leftover',
    'leftover+abc123-1@team.dev',
    'Leftover',
    'x',
    now,
  ]);
  await run('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)', [
    'ws_leftover',
    'Leftover workspace',
    now,
  ]);
  await run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [
    'ws_leftover',
    'usr_leftover',
    'owner',
  ]);
  await run(
    'INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
    ['ws_leftover', 'usr_leftover', 'account.created', 'Signed up as leftover', now]
  );

  assert.equal(
    await count('FROM users WHERE email = ?', ['leftover+abc123-1@team.dev']),
    1,
    'the leftover account is planted'
  );
  assert.equal(
    await count('FROM audit_log WHERE workspace_id = ?', ['ws_leftover']),
    1,
    'the leftover audit row is planted'
  );

  // This is what the next test file's before hook calls: the sweep.
  await cleanUpTestRun();

  assert.equal(
    await count('FROM users WHERE email = ?', ['leftover+abc123-1@team.dev']),
    0,
    'the cleanup removes the leftover account'
  );
  assert.equal(
    await count('FROM memberships WHERE workspace_id = ?', ['ws_leftover']),
    0,
    'the cleanup removes its membership'
  );
  assert.equal(
    await count('FROM workspaces WHERE id = ?', ['ws_leftover']),
    0,
    'the cleanup removes its empty workspace'
  );
  assert.equal(
    await count('FROM audit_log WHERE workspace_id = ?', ['ws_leftover']),
    0,
    'the cleanup removes its audit row'
  );
  assert.equal(
    await count('FROM workspaces WHERE id = ?', [LEGACY_WORKSPACE_ID]),
    1,
    'the seeded workspace stays'
  );
  assert.equal(
    await count('FROM projects WHERE workspace_id = ?', [LEGACY_WORKSPACE_ID]),
    4,
    'the seeded projects stay'
  );
});
