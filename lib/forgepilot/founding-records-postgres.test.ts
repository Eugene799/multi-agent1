import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, Pool } from 'pg';
import { FOUNDING_APPS } from './founding-hundred';
import { buildFoundingProjectFiles } from './founding-app-files';

const testDatabaseUrl = process.env.FOUNDING_RECORDS_TEST_DATABASE_URL?.trim() ?? '';
const postgresTestSkip = testDatabaseUrl
  ? false
  : 'needs FOUNDING_RECORDS_TEST_DATABASE_URL set to a disposable PostgreSQL database';

interface LoadedRecordsRoute {
  get: () => Promise<Response>;
  post: (request: Request) => Promise<Response>;
  patch: (request: Request) => Promise<Response>;
  del: (request: Request) => Promise<Response>;
  put: () => Promise<Response>;
  cleanup: () => void;
}

function adminDatabaseUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('options');
  return parsed.toString();
}

function scopedDatabaseUrl(url: string, schema: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('options', `-c search_path=${schema}`);
  return parsed.toString();
}

async function loadRealRecordsRoute(app: (typeof FOUNDING_APPS)[number]): Promise<LoadedRecordsRoute> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `founding-records-pg-${app.id}-`));
  for (const file of buildFoundingProjectFiles(app)) {
    if (!/\.(ts|tsx)$/.test(file.path)) continue;
    const dest = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content);
  }
  const nodeModules = path.join(dir, 'node_modules');
  fs.symlinkSync(path.resolve('node_modules'), nodeModules);
  const routePath = path.join(dir, 'src/app/api/records/route.ts');
  const loaded = (await import(pathToFileURL(routePath).href)) as {
    GET: () => Promise<Response>;
    POST: (request: Request) => Promise<Response>;
    PATCH: (request: Request) => Promise<Response>;
    DELETE: (request: Request) => Promise<Response>;
    PUT: () => Promise<Response>;
  };
  return {
    get: loaded.GET,
    post: loaded.POST,
    patch: loaded.PATCH,
    del: loaded.DELETE,
    put: loaded.PUT,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test(
  'generated records route saves, updates, restores, deletes, rolls back and serializes resets in real PostgreSQL',
  { skip: postgresTestSkip, timeout: 60_000 },
  async () => {
    const app = FOUNDING_APPS.find((item) => item.id === 'taxvault-organizer');
    assert.ok(app);
    const files = buildFoundingProjectFiles(app);
    const migration = files.find((file) => file.path === 'drizzle/0001_initial.sql')?.content ?? '';
    const recordsTable = 'founding_taxvault_organizer_records';
    const notesTable = `${recordsTable}_notes`;
    const hiddenNotesTable = `${notesTable}_hidden`;
    const seedIds = [1, 2, 3].map((index) => `${app.id}-sample-${index}`);
    const summary = app.summary;
    const schema = `founding_records_test_${Date.now().toString(36)}_${process.pid}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const scopedUrl = scopedDatabaseUrl(testDatabaseUrl, schema);
    const route = await loadRealRecordsRoute(app);
    const admin = new Client({ connectionString: adminDatabaseUrl(testDatabaseUrl) });
    const client = new Client({ connectionString: scopedUrl });
    const pool = new Pool({ connectionString: scopedUrl });
    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = scopedUrl;

    const jsonRequest = (method: string, body: unknown): Request =>
      new Request('http://localhost/api/records', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const dbState = async (): Promise<{
      records: Array<{ external_id: string; status: string }>;
      notes: string | undefined;
    }> => {
      const records = await pool.query<{ external_id: string; status: string }>(
        `SELECT external_id, status FROM "${recordsTable}" ORDER BY created_at DESC, external_id ASC`
      );
      const notes = await pool.query<{ notes: string }>(
        `SELECT notes FROM "${notesTable}" WHERE id = 1`
      );
      return { records: records.rows, notes: notes.rows[0]?.notes };
    };

    let schemaCreated = false;
    try {
      await admin.connect();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await client.connect();
      await client.query(migration);

      let response = await route.get();
      assert.equal(response.status, 200);
      let body = (await response.json()) as {
        configured?: boolean;
        storage?: string;
        records?: Array<{ id: string; status: string }>;
        notes?: string;
      };
      assert.equal(body.configured, true);
      assert.equal(body.storage, 'postgres');
      assert.deepEqual(body.records?.map((record) => record.id).sort(), [...seedIds].sort());
      assert.equal(body.notes, summary);

      response = await route.post(
        jsonRequest('POST', {
          id: 'pg-test-record-1',
          title: 'PostgreSQL test record',
          detail: 'Saved in a real database',
          value: 'Test',
          status: 'Missing',
          createdAt: '2026-12-24T10:00:00.000Z',
        })
      );
      assert.equal(response.status, 201);
      response = await route.patch(
        jsonRequest('PATCH', { id: 'pg-test-record-1', status: 'Collected' })
      );
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { record?: { status?: string } }).record?.status, 'Collected');

      response = await route.patch(jsonRequest('PATCH', { notes: 'Saved notes in PostgreSQL' }));
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { notes?: string }).notes, 'Saved notes in PostgreSQL');
      response = await route.patch(jsonRequest('PATCH', { notes: 'Updated notes in PostgreSQL' }));
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { notes?: string }).notes, 'Updated notes in PostgreSQL');
      response = await route.patch(jsonRequest('PATCH', { notes: '' }));
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { notes?: string }).notes, '');
      assert.equal((await dbState()).notes, '');

      response = await route.del(
        new Request('http://localhost/api/records?id=pg-test-record-1', { method: 'DELETE' })
      );
      assert.equal(response.status, 200);
      assert.equal((await dbState()).records.some((record) => record.external_id === 'pg-test-record-1'), false);
      response = await route.del(
        new Request('http://localhost/api/records?id=pg-test-record-1', { method: 'DELETE' })
      );
      assert.equal(response.status, 404);

      response = await route.put();
      assert.equal(response.status, 200);
      body = (await response.json()) as typeof body;
      assert.equal(body.storage, 'postgres');
      assert.deepEqual(body.records?.map((record) => record.id), seedIds);
      assert.equal(body.notes, summary);

      const concurrent = await Promise.all([route.put(), route.put(), route.put()]);
      assert.deepEqual(
        concurrent.map((item) => item.status),
        [200, 200, 200],
        'concurrent resets serialize without duplicate-key errors'
      );
      let state = await dbState();
      assert.deepEqual(state.records.map((record) => record.external_id).sort(), [...seedIds].sort());
      assert.equal(state.records.length, 3);
      assert.equal(state.notes, summary);

      response = await route.patch(
        jsonRequest('PATCH', { id: `${app.id}-sample-2`, status: 'Collected' })
      );
      assert.equal(response.status, 200);
      response = await route.patch(jsonRequest('PATCH', { notes: 'Keep notes on a failed reset' }));
      assert.equal(response.status, 200);
      await client.query(`ALTER TABLE "${notesTable}" RENAME TO "${hiddenNotesTable}"`);
      const failedReset = await route.put();
      assert.equal(failedReset.status, 500);
      await client.query(`ALTER TABLE "${hiddenNotesTable}" RENAME TO "${notesTable}"`);
      state = await dbState();
      const kept = state.records.find((record) => record.external_id === `${app.id}-sample-2`);
      assert.equal(kept?.status, 'Collected', 'failed reset rolls back the records delete and seed insert');
      assert.equal(state.notes, 'Keep notes on a failed reset');

      const restored = await route.put();
      assert.equal(restored.status, 200);
      state = await dbState();
      assert.equal(state.records.length, 3);
      assert.deepEqual(state.records.map((record) => record.external_id).sort(), [...seedIds].sort());
      assert.equal(state.notes, summary);
    } finally {
      try {
        await pool.end().catch(() => undefined);
      } finally {
        try {
          await client.end().catch(() => undefined);
        } finally {
          try {
            if (schemaCreated) {
              await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
              const remaining = await admin.query<{ present: string | null }>(
                'SELECT to_regnamespace($1) AS present',
                [schema]
              );
              assert.equal(remaining.rows[0]?.present ?? null, null, 'the isolated test schema is removed');
            }
          } finally {
            await admin.end().catch(() => undefined);
            if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = previousDatabaseUrl;
            route.cleanup();
          }
        }
      }
    }
  }
);
