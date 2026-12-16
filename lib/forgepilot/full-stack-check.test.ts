import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseApiProbe,
  collectSqlMigrations,
  fullStackSchemaName,
  isFullStackSchema,
  scopedVerificationDatabaseUrl,
} from './full-stack-check';
import type { GeneratedProjectFile } from './types';

function file(path: string, content: string): GeneratedProjectFile {
  return {
    path,
    content,
    language: path.endsWith('.sql') ? 'sql' : 'typescript',
    ownerAgentId: 'backend-engineer',
    sizeBytes: content.length,
    version: 1,
    lastModifiedAt: new Date(0).toISOString(),
    secretScanClean: true,
    patches: [],
  };
}

test('SQL migrations are collected in natural path order and skip empty files', () => {
  const migrations = collectSqlMigrations([
    file('drizzle/0010_later.sql', 'CREATE TABLE later (id int);'),
    file('README.md', '# not sql'),
    file('drizzle/0002_first.sql', 'CREATE TABLE first (id int);'),
    file('drizzle/empty.sql', '   '),
  ]);

  assert.deepEqual(
    migrations.map((migration) => migration.path),
    ['drizzle/0002_first.sql', 'drizzle/0010_later.sql']
  );
});

test('the schema name is isolated, valid and derived from the project id', () => {
  assert.equal(fullStackSchemaName('proj-ABC_123'), 'fp_verify_proj_abc_123');
  assert.match(fullStackSchemaName('weird id with spaces!'), /^fp_verify_[a-z0-9_]+$/);
  assert.equal(fullStackSchemaName(''), 'fp_verify_app');
  assert.ok(fullStackSchemaName('a'.repeat(120)).length <= 63);
  assert.equal(isFullStackSchema(fullStackSchemaName('proj-1')), true);
  assert.equal(isFullStackSchema('fp_app_proj_1'), false);
});

test('the API probe prefers a static database-backed GET route', () => {
  const probe = chooseApiProbe([
    file(
      'src/app/api/health/route.ts',
      `import { NextResponse } from 'next/server';\nexport async function GET() { return NextResponse.json({ ok: true }); }`
    ),
    file(
      'src/app/api/items/route.ts',
      `import { Pool } from 'pg';\nexport async function GET() { const pool = new Pool(); return Response.json(await pool.query('select 1')); }`
    ),
    file(
      'src/app/api/items/[id]/route.ts',
      `import { Pool } from 'pg';\nexport async function GET() { return Response.json({}); }`
    ),
  ]);

  assert.deepEqual(probe, { path: '/api/items', usesDatabase: true });
});

test('the API probe skips dynamic routes and routes without GET', () => {
  assert.equal(
    chooseApiProbe([
      file(
        'src/app/api/records/[id]/route.ts',
        `export async function GET() { return new Response('ok'); }`
      ),
    ]),
    null
  );
  assert.equal(
    chooseApiProbe([
      file(
        'src/app/api/records/route.ts',
        `export async function POST(request: Request) { return Response.json({ ok: true }); }`
      ),
    ]),
    null
  );
});

test('the app database URL keeps the host and sets a schema search_path', () => {
  const scoped = new URL(
    scopedVerificationDatabaseUrl(
      'postgresql://user:pass@db.example.test:5432/app?sslmode=require',
      'fp_verify_proj_1'
    )
  );

  assert.equal(scoped.hostname, 'db.example.test');
  assert.equal(scoped.username, 'user');
  assert.equal(scoped.password, 'pass');
  assert.equal(scoped.searchParams.get('sslmode'), 'require');
  assert.equal(scoped.searchParams.get('options'), '-c search_path=fp_verify_proj_1');
});
