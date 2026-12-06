import { Client } from 'pg';
import {
  databaseKind,
  getDatabaseUrl,
  resetStoreForTests,
  resolvePostgresConnection,
} from './db';

// The Postgres suite can run twice against the same database, so every run
// needs its own rows instead of colliding with the accounts and builds a
// previous run left behind. The token is fixed per process, which keeps an
// email or id that a test reuses the same within one run.
const runStartedAt = Date.now();
const runToken = `${runStartedAt.toString(36)}-${process.pid}`;

// A run's tables live in its own schema, so two runs on one database never
// meet and a finished run leaves nothing behind. Postgres reads the schema
// from the connection URL, so the name uses only [a-z0-9_], and the epoch
// lets the next run tell an abandoned schema from a live one.
const SCHEMA_PREFIX = 'forgepilot_test_';
const STALE_SCHEMA_MS = 60 * 60 * 1000;
export const testSchema = `${SCHEMA_PREFIX}${runStartedAt}_${process.pid}`;

export function testEmail(address: string): string {
  const at = address.indexOf('@');
  if (at === -1) return address;
  return `${address.slice(0, at)}+${runToken}${address.slice(at)}`;
}

export function testId(id: string): string {
  return `${id}-${runToken}`;
}

export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function scopedUrl(url: string, schema: string): string {
  // libpq passes options to the server as startup switches, so every client
  // the app opens resolves its tables inside the run's schema.
  const parsed = new URL(url);
  parsed.searchParams.set('options', `-c search_path=${schema}`);
  return parsed.toString();
}

function adminUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('options');
  return parsed.toString();
}

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const { connectionString, ssl } = resolvePostgresConnection(url);
  const client = new Client({ connectionString, ssl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// A run that dies before its after hook leaves its schema behind, and a
// younger one may belong to a run that is still going.
async function dropAbandonedSchemas(client: Client): Promise<void> {
  const { rows } = await client.query<{ nspname: string }>('SELECT nspname FROM pg_namespace');
  for (const { nspname } of rows) {
    const started = /^forgepilot_test_(\d+)_\d+$/.exec(nspname)?.[1];
    if (started && Number(started) < runStartedAt - STALE_SCHEMA_MS) {
      await client.query(`DROP SCHEMA IF EXISTS ${nspname} CASCADE`);
    }
  }
}

async function dropSchema(url: string): Promise<void> {
  await withClient(adminUrl(url), async (client) => {
    await client.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`);
  });
}

async function testDatabaseUrl(): Promise<string | null> {
  // A run opts in to the cleanup: a plain `bun test` against a developer's
  // local database keeps its rows, however the URL looks.
  if (!process.env.FORGEPILOT_TEST_DATABASE_URL) return null;
  const url = await getDatabaseUrl();
  if ((await databaseKind()) !== 'postgres' || !isLoopbackUrl(url)) return null;
  return url ?? null;
}

/**
 * Gives the test file that is about to run a fresh schema: its tables and the
 * seed are created on the first query, so nothing a previous file or a run
 * that crashed left behind is visible. Only a loopback Postgres a run opted
 * into is touched, so a configured remote database and a developer's local
 * database keep their rows.
 */
export async function cleanUpTestRun(): Promise<void> {
  const url = await testDatabaseUrl();
  if (url) {
    await withClient(adminUrl(url), async (client) => {
      await dropAbandonedSchemas(client);
      await client.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`);
      await client.query(`CREATE SCHEMA ${testSchema}`);
    });
    process.env.DATABASE_URL = scopedUrl(url, testSchema);
  }
  await resetStoreForTests();
}

/**
 * Drops the run's schema after a test file, so the database keeps no test
 * tables once the suite finishes.
 */
export async function dropTestSchema(): Promise<void> {
  const url = await testDatabaseUrl();
  if (url) await dropSchema(url);
  await resetStoreForTests();
}
