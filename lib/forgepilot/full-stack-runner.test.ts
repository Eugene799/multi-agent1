import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { runFullStackCheck } from '../../scripts/verify-project';
import {
  dropVerificationSchema,
  verificationRoleName,
} from './verification-db';
import { fullStackSchemaName } from './full-stack-check';
import type { GeneratedProjectFile } from './types';

const SAVED_DATABASE_URL = process.env.DATABASE_URL;
const require = createRequire(import.meta.url);

function loopback(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function adminUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('options');
  return parsed.toString();
}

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

const postgresTestSkip =
  !process.env.FORGEPILOT_TEST_DATABASE_URL ||
  !SAVED_DATABASE_URL ||
  !loopback(SAVED_DATABASE_URL)
    ? 'needs DATABASE_URL set to a local test Postgres'
    : false;

test(
  'the full-stack runner applies migrations, probes the static GET API, and cleans up its schema',
  { skip: postgresTestSkip, timeout: 30_000 },
  async () => {
    const baseUrl = adminUrl(SAVED_DATABASE_URL as string);
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const projectId = `proj_runner_${suffix}`;
    const schema = fullStackSchemaName(projectId);
    const role = verificationRoleName(schema);
    const root = mkdtempSync(join(tmpdir(), 'forgepilot-full-stack-runner-'));
    const binDir = join(root, 'node_modules', '.bin');
    const nextBin = join(binDir, 'next');
    const savedVerifyUrl = process.env.FORGEPILOT_VERIFY_DATABASE_URL;
    process.env.FORGEPILOT_VERIFY_DATABASE_URL = baseUrl;

    try {
      mkdirSync(binDir, { recursive: true });
      // A small stand-in for `next start`: it serves the page and answers the
      // API route by querying the schema the runner injected through DATABASE_URL.
      writeFileSync(
        nextBin,
        `#!${process.execPath}\n` +
          `const http = require('node:http');\n` +
          `const { Client } = require(${JSON.stringify(require.resolve('pg'))});\n` +
          `const args = process.argv.slice(2);\n` +
          `const port = Number(args[args.indexOf('-p') + 1] || process.env.PORT);\n` +
          `http.createServer((req, res) => {\n` +
          `  if (req.url === '/') {\n` +
          `    res.writeHead(200, { 'content-type': 'text/html' });\n` +
          `    res.end('<main>ready</main>');\n` +
          `    return;\n` +
          `  }\n` +
          `  if (req.url === '/api/items') {\n` +
          `    const client = new Client({ connectionString: process.env.DATABASE_URL });\n` +
          `    client.connect().then(async () => {\n` +
          `      try {\n` +
          `        const result = await client.query('SELECT name FROM items ORDER BY id');\n` +
          `        const names = result.rows.map((row) => row.name);\n` +
          `        if (names.length !== 1 || names[0] !== 'alpha') throw new Error('unexpected rows');\n` +
          `        res.writeHead(200, { 'content-type': 'application/json' });\n` +
          `        res.end(JSON.stringify({ items: names }));\n` +
          `      } catch (error) {\n` +
          `        res.writeHead(500, { 'content-type': 'application/json' });\n` +
          `        res.end(JSON.stringify({ error: String(error) }));\n` +
          `      } finally {\n` +
          `        await client.end().catch(() => undefined);\n` +
          `      }\n` +
          `    }).catch((error) => {\n` +
          `      res.writeHead(500);\n` +
          `      res.end(String(error));\n` +
          `    });\n` +
          `    return;\n` +
          `  }\n` +
          `  res.writeHead(404);\n` +
          `  res.end('not found');\n` +
          `}).listen(port, '127.0.0.1');\n`
      );
      chmodSync(nextBin, 0o755);

      const result = await runFullStackCheck(root, projectId, [
        file(
          'src/app/api/health/route.ts',
          `export async function GET() { return Response.json({ ok: true }); }`
        ),
        file(
          'src/app/api/items/route.ts',
          `import { Pool } from 'pg';\nexport async function GET() { const pool = new Pool({ connectionString: process.env.DATABASE_URL }); return Response.json(await pool.query('SELECT name FROM items')); }`
        ),
        file(
          'drizzle/0001_items.sql',
          'CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL);'
        ),
        file('drizzle/0002_seed.sql', "INSERT INTO items (name) VALUES ('alpha');"),
      ]);

      assert.equal(result.migrations.ok, true, result.migrations.output);
      assert.match(
        result.migrations.output,
        new RegExp(`2 SQL migration file\\(s\\) applied to Postgres schema ${schema}; 1 table\\(s\\) present\\.`)
      );
      assert.equal(result.api.ok, true, result.api.output);
      assert.match(result.api.output, /next start answered GET \/ with HTTP 200/);
      assert.match(result.api.output, /Called GET \/api\/items against Postgres: HTTP 200/);

      const admin = new Client({ connectionString: baseUrl });
      await admin.connect();
      try {
        const schemaLeft = await admin.query(
          'SELECT to_regnamespace($1) IS NOT NULL AS present',
          [schema]
        );
        assert.equal(
          (schemaLeft.rows[0] as { present: boolean }).present,
          false,
          'the verification schema is removed after the run'
        );
        const roleLeft = await admin.query(
          'SELECT count(*)::int AS count FROM pg_roles WHERE rolname = $1',
          [role]
        );
        assert.equal(
          (roleLeft.rows[0] as { count: number }).count,
          0,
          'the verification role is removed after the run'
        );
      } finally {
        await admin.end().catch(() => undefined);
      }
    } finally {
      if (savedVerifyUrl === undefined) delete process.env.FORGEPILOT_VERIFY_DATABASE_URL;
      else process.env.FORGEPILOT_VERIFY_DATABASE_URL = savedVerifyUrl;
      await dropVerificationSchema(baseUrl, schema).catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test('the full-stack runner reports a missing database URL without starting the app', async () => {
  const savedVerifyUrl = process.env.FORGEPILOT_VERIFY_DATABASE_URL;
  delete process.env.FORGEPILOT_VERIFY_DATABASE_URL;
  try {
    const result = await runFullStackCheck(
      join(tmpdir(), 'forgepilot-missing-database-url'),
      'proj_missing_database_url',
      []
    );

    assert.equal(result.migrations.ok, false);
    assert.match(result.migrations.output, /FORGEPILOT_VERIFY_DATABASE_URL is not set/);
    assert.equal(result.api.ok, false);
    assert.match(result.api.output, /Postgres is not configured for the sandbox/);
  } finally {
    if (savedVerifyUrl === undefined) delete process.env.FORGEPILOT_VERIFY_DATABASE_URL;
    else process.env.FORGEPILOT_VERIFY_DATABASE_URL = savedVerifyUrl;
  }
});
