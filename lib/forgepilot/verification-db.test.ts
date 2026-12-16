import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import {
  applyVerificationMigrations,
  dropVerificationSchema,
  prepareVerificationSchema,
  verificationAppDatabaseUrl,
  verificationRoleName,
} from './verification-db';
import { fullStackSchemaName } from './full-stack-check';
import type { MigrationClient } from './published-db';

const SAVED_DATABASE_URL = process.env.DATABASE_URL;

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

const postgresTestSkip =
  !process.env.FORGEPILOT_TEST_DATABASE_URL ||
  !SAVED_DATABASE_URL ||
  !loopback(SAVED_DATABASE_URL)
    ? 'needs DATABASE_URL set to a local test Postgres'
    : false;

test('verification role names are deterministic and distinct from published roles', () => {
  const schema = fullStackSchemaName('proj-1');
  const role = verificationRoleName(schema);
  assert.equal(verificationRoleName(schema), role);
  assert.match(role, /^fp_vrole_/);
  assert.ok(role.length <= 63);
  assert.equal(role.startsWith('fp_role_'), false);
  assert.throws(() => verificationRoleName('fp_app_proj_1'), /not a verification schema/);
  assert.throws(() => verificationRoleName('public'), /not a verification schema/);
});

test('verification app URL uses the restricted role and search_path', () => {
  const scoped = new URL(
    verificationAppDatabaseUrl(
      'postgresql://admin:admin-pass@db.example.test:5432/app?sslmode=require',
      'fp_verify_proj_1',
      'fp_vrole_proj_1',
      'app-password'
    )
  );
  assert.equal(scoped.hostname, 'db.example.test');
  assert.equal(scoped.username, 'fp_vrole_proj_1');
  assert.equal(scoped.password, 'app-password');
  assert.equal(scoped.searchParams.get('sslmode'), 'require');
  assert.equal(scoped.searchParams.get('options'), '-c search_path=fp_verify_proj_1');
});

test('verification migrations reject cross-schema SQL before running', async () => {
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      return { rows: [] };
    },
  };

  await assert.rejects(
    () =>
      applyVerificationMigrations(client, 'fp_verify_proj_guard', [
        { path: 'drizzle/0001_evil.sql', sql: 'DROP TABLE public.users;' },
      ]),
    /another database schema/
  );
  assert.equal(
    queries.some((text) => text.includes('DROP TABLE public.users')),
    false,
    'the dangerous migration text never reaches Postgres'
  );
});

test(
  'verification migrations and app queries cannot reach public or another schema',
  { skip: postgresTestSkip, timeout: 30_000 },
  async () => {
    const baseUrl = adminUrl(SAVED_DATABASE_URL as string);
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const projectId = `proj_verify_iso_${suffix}`;
    const schema = fullStackSchemaName(projectId);
    const otherSchema = fullStackSchemaName(`proj_verify_other_${suffix}`);
    const role = verificationRoleName(schema);
    const publicTable = `fp_verify_probe_${suffix}`;
    const admin = new Client({ connectionString: baseUrl });
    let appClient: Client | undefined;

    await admin.connect();
    try {
      await admin.query(`CREATE TABLE public."${publicTable}" (secret text NOT NULL)`);
      await admin.query(`INSERT INTO public."${publicTable}" (secret) VALUES ('platform-secret')`);
      await admin.query(`CREATE SCHEMA "${otherSchema}"`);
      await admin.query(`CREATE TABLE "${otherSchema}".secrets (secret text NOT NULL)`);
      await admin.query(`INSERT INTO "${otherSchema}".secrets (secret) VALUES ('other-secret')`);

      const setup = new Client({ connectionString: baseUrl });
      await setup.connect();
      let prepared;
      try {
        await setup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        prepared = await prepareVerificationSchema(setup, schema);
        assert.equal(prepared.role, role);
        await applyVerificationMigrations(setup, schema, [
          {
            path: 'drizzle/0001_init.sql',
            sql: "CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL); INSERT INTO items (name) VALUES ('alpha');",
          },
        ]);
      } finally {
        await setup.end().catch(() => undefined);
      }

      const attrs = await admin.query(
        'SELECT rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = $1',
        [role]
      );
      assert.deepEqual(attrs.rows[0], {
        rolcanlogin: true,
        rolsuper: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
      });

      appClient = new Client({
        connectionString: verificationAppDatabaseUrl(
          baseUrl,
          schema,
          prepared.role,
          prepared.password
        ),
      });
      await appClient.connect();
      const ownRows = await appClient.query('SELECT name FROM items ORDER BY id');
      assert.deepEqual(ownRows.rows, [{ name: 'alpha' }]);
      await appClient.query("INSERT INTO items (name) VALUES ('beta')");

      const failures: Array<[string, RegExp]> = [
        [`SELECT secret FROM public."${publicTable}"`, /permission denied/],
        [`INSERT INTO public."${publicTable}" (secret) VALUES ('hacked')`, /permission denied/],
        [`DELETE FROM public."${publicTable}"`, /permission denied/],
        [`SELECT secret FROM "${otherSchema}".secrets`, /permission denied/],
      ];
      for (const [sql, expected] of failures) {
        await assert.rejects(() => appClient!.query(sql), expected, sql);
      }
      await appClient.end();
      appClient = undefined;

      const setupAgain = new Client({ connectionString: baseUrl });
      await setupAgain.connect();
      try {
        await assert.rejects(
          () =>
            applyVerificationMigrations(setupAgain, schema, [
              {
                path: 'drizzle/0002_evil.sql',
                sql: `DROP TABLE public."${publicTable}"`,
              },
            ]),
          /another database schema/
        );
      } finally {
        await setupAgain.end().catch(() => undefined);
      }
      const publicRows = await admin.query(
        `SELECT secret FROM public."${publicTable}" ORDER BY secret`
      );
      assert.deepEqual(publicRows.rows, [{ secret: 'platform-secret' }]);

      await dropVerificationSchema(baseUrl, schema);
      const schemaLeft = await admin.query(
        'SELECT to_regnamespace($1) IS NOT NULL AS present',
        [schema]
      );
      assert.equal((schemaLeft.rows[0] as { present: boolean }).present, false);
      const roleLeft = await admin.query(
        'SELECT count(*)::int AS count FROM pg_roles WHERE rolname = $1',
        [role]
      );
      assert.equal((roleLeft.rows[0] as { count: number }).count, 0);
    } finally {
      if (appClient) await appClient.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${otherSchema}" CASCADE`).catch(() => undefined);
      await admin.query(`DROP TABLE IF EXISTS public."${publicTable}"`).catch(() => undefined);
      await admin.query(`REVOKE "${role}" FROM CURRENT_USER`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }
);
