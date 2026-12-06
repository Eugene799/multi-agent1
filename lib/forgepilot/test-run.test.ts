import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

const { all, databaseKind, getDatabaseUrl, run, LEGACY_WORKSPACE_ID } = await import('./db');
const { cleanUpTestRun, isLoopbackUrl } = await import('./test-run');

// A remote Postgres keeps its rows, since the cleanup only runs on a loopback
// test database.
const skip =
  (await databaseKind()) === 'postgres' && isLoopbackUrl(await getDatabaseUrl())
    ? false
    : 'the cleanup only removes rows from a loopback Postgres';

before(async () => {
  await cleanUpTestRun();
});

after(async () => {
  await cleanUpTestRun();
});

test('a start-of-file cleanup sweeps the rows a crashed run left', { skip }, async () => {
  const count = async (clause: string, params: unknown[] = []) =>
    Number((await all<{ n: string | number }>(`SELECT COUNT(*) AS n ${clause}`, params))[0]?.n ?? 0);
  const leftoverEmail = 'leftover+abc123-1@team.dev';
  const now = new Date().toISOString();

  // The rows a run leaves when it dies before its after hook.
  await run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
    'usr_leftover',
    leftoverEmail,
    'Leftover',
    'x',
    now,
  ]);
  await run('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)', [
    'ws_leftover',
    'Leftover workspace',
    now,
  ]);
  await run(
    'INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
    ['ws_leftover', 'usr_leftover', 'account.created', 'Signed up as leftover', now]
  );
  assert.equal(await count('FROM users WHERE email = ?', [leftoverEmail]), 1);

  // This is the call the next test file's before hook makes.
  await cleanUpTestRun();

  assert.equal(await count('FROM users WHERE email = ?', [leftoverEmail]), 0);
  assert.equal(await count('FROM workspaces WHERE id = ?', ['ws_leftover']), 0);
  assert.equal(await count('FROM audit_log WHERE workspace_id = ?', ['ws_leftover']), 0);
  // The seeded workspace's own projects survive the sweep.
  assert.equal(await count('FROM projects WHERE workspace_id = ?', [LEGACY_WORKSPACE_ID]), 4);
});
