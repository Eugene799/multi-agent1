import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Client } from 'pg';

const { all, databaseKind, getDatabaseUrl, resolvePostgresConnection, run } = await import('./db');
const { createInitialProjects } = await import('./engine');
const { isLoopbackUrl } = await import('./test-env');
const { cleanUpTestRun, dropTestSchema, testSchema } = await import('./test-run');

// The schema only exists on a loopback Postgres.
const skip =
  (await databaseKind()) === 'postgres' && isLoopbackUrl(await getDatabaseUrl())
    ? false
    : 'the cleanup only runs on a loopback Postgres';

before(async () => {
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
});

// The database itself, without the run's search_path, as a developer sees it.
async function withDatabaseClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(process.env.DATABASE_URL ?? '');
  url.searchParams.delete('options');
  const { connectionString, ssl } = resolvePostgresConnection(url.toString());
  const client = new Client({ connectionString, ssl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

test('a start-of-file cleanup replaces the rows a crashed run left', { skip }, async () => {
  const count = async (clause: string, params: unknown[] = []) =>
    Number((await all<{ n: string | number }>(`SELECT COUNT(*) AS n ${clause}`, params))[0]?.n ?? 0);
  const leftover = 'leftover+abc123-1@team.dev';
  const now = new Date().toISOString();

  // The rows a run leaves when it dies before its after hook.
  await run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
    'usr_leftover',
    leftover,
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
  assert.equal(await count('FROM users WHERE email = ?', [leftover]), 1);

  // This is the call the next test file's before hook makes.
  await cleanUpTestRun();

  assert.equal(await count('FROM users WHERE email = ?', [leftover]), 0);
  assert.equal(await count('FROM workspaces WHERE id = ?', ['ws_leftover']), 0);
  assert.equal(await count('FROM audit_log WHERE workspace_id = ?', ['ws_leftover']), 0);
  assert.equal(
    await count('FROM projects'),
    createInitialProjects().length,
    'the fresh schema holds just the seed'
  );
});

test('a cleanup leaves the tables outside the run schema alone', { skip }, async () => {
  await withDatabaseClient(async (client) => {
    await client.query('CREATE TABLE IF NOT EXISTS public.kept (id TEXT PRIMARY KEY)');
    await client.query("INSERT INTO public.kept (id) VALUES ('kept') ON CONFLICT DO NOTHING");
  });

  await run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
    'usr_scoped',
    'scoped+abc123-1@team.dev',
    'Scoped',
    'x',
    new Date().toISOString(),
  ]);

  await cleanUpTestRun();

  await withDatabaseClient(async (client) => {
    const kept = await client.query('SELECT COUNT(*)::int AS n FROM public.kept');
    assert.equal(kept.rows[0].n, 1, 'the database keeps its own tables');
    await client.query('DROP TABLE public.kept');
  });
  const scoped = await all<{ n: string | number }>(
    'SELECT COUNT(*) AS n FROM users WHERE email = ?',
    ['scoped+abc123-1@team.dev']
  );
  assert.equal(Number(scoped[0]?.n), 0, 'the run schema went with its rows');
});

test('a start-of-file cleanup drops the schema an abandoned run left', { skip }, async () => {
  const abandoned = `forgepilot_test_${Date.now() - 2 * 60 * 60 * 1000}_1`;
  const recent = `forgepilot_test_${Date.now()}_999999`;
  await withDatabaseClient(async (client) => {
    await client.query(`CREATE SCHEMA ${abandoned}`);
    await client.query(`CREATE SCHEMA ${recent}`);
  });

  await cleanUpTestRun();

  await withDatabaseClient(async (client) => {
    const { rows } = await client.query<{ nspname: string }>('SELECT nspname FROM pg_namespace');
    const names = rows.map((row) => row.nspname);
    await client.query(`DROP SCHEMA IF EXISTS ${recent} CASCADE`);
    assert.equal(names.includes(abandoned), false, 'the abandoned schema is gone');
    assert.equal(names.includes(recent), true, 'a recent schema stays for its run');
  });
});

test('the end-of-file cleanup drops the run schema and everything in it', { skip }, async () => {
  // This is the call each test file's after hook makes.
  await dropTestSchema();

  await withDatabaseClient(async (client) => {
    const { rows } = await client.query<{ nspname: string }>(
      'SELECT nspname FROM pg_namespace WHERE nspname = $1',
      [testSchema]
    );
    assert.equal(rows.length, 0, 'the run schema is gone from the database');
  });

  // The next file's before hook starts over from an empty schema.
  await cleanUpTestRun();
  const seeded = await all<{ n: string | number }>('SELECT COUNT(*) AS n FROM projects');
  assert.equal(
    Number(seeded[0]?.n),
    createInitialProjects().length,
    'a fresh schema seeds its own builds'
  );
});

test('a cleanup refuses a database the run did not opt into', { skip }, async () => {
  const optedIn = process.env.FORGEPILOT_TEST_DATABASE_URL;
  const row = 'unopted+abc123-1@team.dev';
  await run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
    'usr_unopted',
    row,
    'Unopted',
    'x',
    new Date().toISOString(),
  ]);

  try {
    // A plain `bun test` against a local dev database looks the same as the
    // suite's own, so the cleanup only runs when a run opted in.
    delete process.env.FORGEPILOT_TEST_DATABASE_URL;
    await cleanUpTestRun();
    const kept = await all<{ n: string | number }>(
      'SELECT COUNT(*) AS n FROM users WHERE email = ?',
      [row]
    );
    assert.equal(Number(kept[0]?.n), 1, 'the cleanup kept the row');
  } finally {
    if (optedIn) process.env.FORGEPILOT_TEST_DATABASE_URL = optedIn;
  }
});
