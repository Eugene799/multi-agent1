import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import {
  applyPublishedMigrations,
  cleanupUnusedPublishedRoles,
  dropPublishedSchema,
  dropPublishedSchemaByName,
  dropUnusedPublishedRoles,
  ensurePublishedSchemaAccess,
  listPublishedSchemas,
  PublishedMigrationError,
  publishedDbToken,
  publishedMigrationFingerprint,
  publishedProjectRole,
  publishedProjectSchema,
  publishedSqlError,
  type MigrationClient,
} from './published-db';
import { POST } from '@/app/api/deploy/db/route';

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

function restoreDatabaseUrl(): void {
  if (SAVED_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = SAVED_DATABASE_URL;
}

const postgresTestSkip =
  !process.env.FORGEPILOT_TEST_DATABASE_URL ||
  !SAVED_DATABASE_URL ||
  !loopback(SAVED_DATABASE_URL)
    ? 'needs DATABASE_URL set to a local test Postgres'
    : false;

test('published schema and role names stay distinct for different project ids', () => {
  const ids = [
    'proj-a',
    'proj_a',
    'proj-a-',
    'PROJ-A',
    `${'long-project-id-'.repeat(8)}a`,
    `${'long-project-id-'.repeat(8)}b`,
  ];
  const schemas = ids.map(publishedProjectSchema);
  const roles = schemas.map(publishedProjectRole);

  assert.equal(new Set(schemas).size, ids.length, 'schemas never collide');
  assert.equal(new Set(roles).size, ids.length, 'roles never collide');
  for (const [index, schema] of schemas.entries()) {
    assert.ok(schema.length <= 63, 'schema names fit the Postgres limit');
    assert.ok((roles[index] ?? '').length <= 63, 'role names fit the Postgres limit');
  }
  assert.equal(
    publishedProjectSchema('proj-stable'),
    publishedProjectSchema('proj-stable'),
    'the mapping is stable for the same project'
  );
});

test('published SQL rejects references outside the project schema', () => {
  assert.match(
    publishedSqlError('SELECT * FROM public.users', 'fp_app_demo', 'query') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('SELECT * FROM auth.users', 'fp_app_demo', 'query') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('INSERT INTO "public"."users" (name) VALUES (\'x\')', 'fp_app_demo', 'query') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('SELECT * FROM "fp_app_other".items', 'fp_app_demo', 'query') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('SELECT * FROM pg_catalog.pg_tables', 'fp_app_demo', 'query') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('SELECT 1 AS public, title FROM public.projects', 'fp_app_demo', 'query') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('DROP TABLE public.users', 'fp_app_demo', 'migration') ?? '',
    /another database schema/
  );
  assert.match(
    publishedSqlError('ALTER TABLE items SET SCHEMA public', 'fp_app_demo', 'migration') ?? '',
    /Moving objects outside|another database schema/
  );
});

test('published SQL rejects role changes, multiple statements and procedural blocks', () => {
  assert.match(
    publishedSqlError('SELECT 1; DROP TABLE public.users', 'fp_app_demo', 'query') ?? '',
    /Only one SQL statement/
  );
  assert.match(
    publishedSqlError('SELECT 1; RESET ROLE; DROP TABLE public.users', 'fp_app_demo', 'migration') ?? '',
    /not allowed/
  );
  assert.match(
    publishedSqlError('SELECT set_config(\'search_path\', \'public\', true)', 'fp_app_demo', 'query') ?? '',
    /settings is not allowed/
  );
  assert.match(
    publishedSqlError('DO $$ BEGIN EXECUTE \'RESET ROLE\'; END $$;', 'fp_app_demo', 'migration') ?? '',
    /not allowed/
  );
  assert.match(
    publishedSqlError('CREATE FUNCTION f() RETURNS void AS $$ BEGIN END $$ LANGUAGE sql', 'fp_app_demo', 'migration') ?? '',
    /CREATE statement is not allowed/
  );
  assert.match(
    publishedSqlError('DROP TABLE public.users', 'fp_app_demo', 'query') ?? '',
    /not allowed for a published API query/
  );
});

test('published SQL accepts ordinary project queries and migrations', () => {
  assert.equal(
    publishedSqlError(
      'SELECT id, external_id FROM workspace_items ORDER BY created_at DESC, id DESC',
      'fp_app_demo',
      'query'
    ),
    null
  );
  assert.equal(
    publishedSqlError(
      'INSERT INTO workspace_items (external_id, title) VALUES ($1, $2) RETURNING id',
      'fp_app_demo',
      'query'
    ),
    null
  );
  assert.equal(
    publishedSqlError(
      'UPDATE workspace_items SET title = \'public.users\' WHERE id = $1',
      'fp_app_demo',
      'query'
    ),
    null,
    'a string value that looks like a schema name is not a schema reference'
  );
  assert.equal(
    publishedSqlError(
      'CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL);\nINSERT INTO items (name) VALUES (\'alpha\');',
      'fp_app_demo',
      'migration'
    ),
    null
  );
  assert.equal(
    publishedSqlError(
      'SELECT id FROM "fp_app_demo".workspace_items',
      'fp_app_demo',
      'query'
    ),
    null,
    'the project may name its own schema explicitly'
  );
  assert.equal(
    publishedSqlError(
      'SELECT i.id, i.title FROM workspace_items i WHERE i.status = $1',
      'fp_app_demo',
      'query'
    ),
    null,
    'table aliases are not schema references'
  );
});

test('a failed migration reports what ran and a retry skips those files', async () => {
  const first = { path: 'drizzle/0000_first.sql', sql: 'CREATE TABLE first (id int);' };
  const broken = { path: 'drizzle/0001_bad.sql', sql: 'CREATE TABLE broken (id int);' };
  const fixed = { path: 'drizzle/0001_bad.sql', sql: 'CREATE TABLE broken (id int, name text);' };
  const stored = new Map<string, string>();
  const client: MigrationClient = {
    async query(text, values) {
      if (/^SELECT "path", "fingerprint" FROM/.test(text)) {
        return { rows: [...stored].map(([path, fingerprint]) => ({ path, fingerprint })) };
      }
      if (text === broken.sql) throw new Error('syntax error');
      if (text.includes('INSERT INTO') && values) {
        stored.set(String(values[0]), String(values[1]));
      }
      return { rows: [] };
    },
  };

  let caught: unknown;
  try {
    await applyPublishedMigrations('proj-partial-migrate', [first, broken], { client });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PublishedMigrationError, 'the failure keeps partial progress');
  assert.equal(caught.schema, publishedProjectSchema('proj-partial-migrate'));
  assert.deepEqual(caught.applied, [first.path]);
  assert.deepEqual(caught.alreadyApplied, []);
  assert.equal(caught.failedMigration, broken.path);
  assert.match(caught.message, /syntax error/);

  const retryQueries: string[] = [];
  const retryClient: MigrationClient = {
    async query(text, values) {
      retryQueries.push(text);
      if (/^SELECT "path", "fingerprint" FROM/.test(text)) {
        return { rows: [...stored].map(([path, fingerprint]) => ({ path, fingerprint })) };
      }
      if (text.includes('INSERT INTO') && values) {
        stored.set(String(values[0]), String(values[1]));
      }
      return { rows: [] };
    },
  };
  const retry = await applyPublishedMigrations('proj-partial-migrate', [first, fixed], {
    client: retryClient,
  });
  assert.deepEqual(retry.applied, [fixed.path]);
  assert.deepEqual(retry.alreadyApplied, [first.path]);
  assert.equal(
    retryQueries.some((text) => text.includes('CREATE TABLE first')),
    false,
    'the migration that already ran is not run again on retry'
  );
});

test('a migration that reaches another schema is rejected before it runs', async () => {
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      return { rows: [] };
    },
  };

  await assert.rejects(
    () =>
      applyPublishedMigrations(
        'proj-guard-test',
        [{ path: 'drizzle/0001_evil.sql', sql: 'DROP TABLE public.users;' }],
        { client }
      ),
    /another database schema|not allowed/
  );
  assert.equal(
    queries.some((text) => text.includes('DROP TABLE public.users')),
    false,
    'the dangerous migration text never reaches Postgres'
  );
  assert.ok(
    queries.some((text) => text.includes(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES`)),
    'the project schema access is prepared before migrations run'
  );
  assert.ok(
    queries.some((text) => text.includes('REVOKE ALL ON SCHEMA public FROM')),
    'the project role loses direct access to the public schema'
  );
  assert.ok(
    queries.some((text) => text.includes('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM')),
    'the project role loses direct access to public platform tables'
  );
  const schema = publishedProjectSchema('proj-guard-test');
  const role = publishedProjectRole(schema);
  assert.ok(
    queries.includes(
      `ALTER ROLE "${role}" NOLOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`
    ),
    'an existing project role is normalized without the superuser-only flag'
  );
});

test('an existing superuser project role is rejected before it gets access', async () => {
  const schema = publishedProjectSchema('proj-superuser-test');
  const role = publishedProjectRole(schema);
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      if (text.includes('SELECT rolsuper')) return { rows: [{ rolsuper: true }] };
      return { rows: [] };
    },
  };

  await assert.rejects(
    () => ensurePublishedSchemaAccess(client, schema),
    { message: `The published database role "${role}" must not be a superuser.` }
  );
  assert.equal(
    queries.some(
      (text) =>
        text.startsWith('CREATE SCHEMA') ||
        text.startsWith('ALTER ROLE') ||
        text.startsWith('GRANT')
    ),
    false,
    'the superuser role is rejected before the schema or role is changed'
  );
});

test('dropping a published schema removes its schema and role', async () => {
  const queries: string[] = [];
  const projectId = 'proj-drop-test';
  const schema = publishedProjectSchema(projectId);
  const role = publishedProjectRole(schema);
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      if (text.includes('FROM pg_roles r')) {
        return { rows: [{ rolname: role, nspname: null }] };
      }
      return { rows: [] };
    },
  };

  const result = await dropPublishedSchema(projectId, { client });
  assert.deepEqual(result, { schema, dropped: true, roleDropped: true });
  assert.equal(queries[0], 'BEGIN');
  assert.ok(queries.includes(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`));
  assert.ok(queries.includes('COMMIT'));
  assert.ok(queries.includes(`REVOKE "${role}" FROM CURRENT_USER`));
  assert.ok(queries.includes(`DROP ROLE IF EXISTS "${role}"`));
  assert.ok(
    queries.indexOf(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`) <
      queries.indexOf(`DROP ROLE IF EXISTS "${role}"`),
    'the schema is dropped before the role'
  );
});

test('unused published roles whose schema is gone are dropped', async () => {
  const activeSchema = publishedProjectSchema('proj-role-cleanup-active');
  const activeRole = publishedProjectRole(activeSchema);
  const orphanSchema = publishedProjectSchema('proj-role-cleanup-orphan');
  const orphanRole = publishedProjectRole(orphanSchema);
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      if (text.includes('FROM pg_roles')) {
        return {
          rows: [
            { rolname: orphanRole, nspname: null },
            { rolname: activeRole, nspname: activeSchema },
            { rolname: 'fp_role_bad-name', nspname: null },
          ],
        };
      }
      return { rows: [] };
    },
  };

  const dropped = await dropUnusedPublishedRoles(client);
  assert.deepEqual(dropped, [orphanRole]);
  assert.ok(queries.includes(`REVOKE "${orphanRole}" FROM CURRENT_USER`));
  assert.ok(queries.includes(`DROP ROLE IF EXISTS "${orphanRole}"`));
  assert.equal(
    queries.some((text) => text.includes(`"${activeRole}"`)),
    false,
    'a role with an existing schema stays'
  );
});

test('published schema listing keeps only platform preview schemas', async () => {
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      return {
        rows: [
          { nspname: 'fp_app_zzz' },
          { nspname: 'public' },
          { nspname: 'fp_app_bad-name' },
          { nspname: 'fp_app_aaa' },
          { nspname: 'fp_verify_other' },
        ],
      };
    },
  };

  assert.deepEqual(await listPublishedSchemas({ client }), ['fp_app_aaa', 'fp_app_zzz']);
  assert.match(queries[0] ?? '', /FROM pg_namespace/);
});

test('a schema drop by name refuses anything that is not a published preview schema', async () => {
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      return { rows: [] };
    },
  };

  await assert.rejects(
    () => dropPublishedSchemaByName('public', { client }),
    /not a published project schema/
  );
  assert.equal(queries.length, 0, 'an invalid name never reaches Postgres');
});

test('unused published roles are cleaned up through the scheduled helper', async () => {
  const schema = publishedProjectSchema('proj-orphan-role');
  const role = publishedProjectRole(schema);
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      if (text.includes('FROM pg_roles r')) {
        return { rows: [{ rolname: role, nspname: null }] };
      }
      return { rows: [] };
    },
  };

  assert.deepEqual(await cleanupUnusedPublishedRoles({ client }), [role]);
  assert.ok(queries.includes(`DROP ROLE IF EXISTS "${role}"`));
});

test('dropping a published schema rolls back when DROP SCHEMA fails', async () => {
  const queries: string[] = [];
  const client: MigrationClient = {
    async query(text) {
      queries.push(text);
      if (text.startsWith('DROP SCHEMA')) throw new Error('drop denied');
      return { rows: [] };
    },
  };
  await assert.rejects(() => dropPublishedSchema('proj-drop-fail', { client }), /drop denied/);
  assert.ok(queries.includes('ROLLBACK'));
  assert.equal(queries.some((text) => text.startsWith('DROP ROLE')), false);
});

test('dropping a published schema without a database URL does nothing', async () => {
  const result = await dropPublishedSchema('proj-drop-skip', { databaseUrl: '' });
  assert.equal(result.schema, publishedProjectSchema('proj-drop-skip'));
  assert.equal(result.dropped, false);
  assert.equal(result.roleDropped, false);
});

test('the published database route rejects cross-schema SQL before connecting', async () => {
  const previousSecret = process.env.FORGEPILOT_PUBLISH_DB_SECRET;
  process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
  process.env.FORGEPILOT_PUBLISH_DB_SECRET = 'route-guard-test-secret';
  const projectId = 'proj-route-guard';
  const token = publishedDbToken(projectId, process.env.FORGEPILOT_PUBLISH_DB_SECRET);

  try {
    for (const sql of [
      'SELECT * FROM public.users',
      'SELECT * FROM public.projects',
      'UPDATE public.projects SET name = \'hacked\'',
      'DELETE FROM public.projects',
      'INSERT INTO "fp_app_other".items (title) VALUES (\'x\')',
      'DROP TABLE public.users',
      'SELECT 1; DELETE FROM public.users',
    ]) {
      const response = await POST(
        new Request('http://localhost/api/deploy/db', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forgepilot-db-token': token,
          },
          body: JSON.stringify({ projectId, sql }),
        })
      );
      assert.equal(response.status, 400, `${sql} must fail before a connection is opened`);
      const body = (await response.json()) as { error?: string };
      assert.ok(body.error && body.error.length > 0);
    }
  } finally {
    restoreDatabaseUrl();
    if (previousSecret === undefined) delete process.env.FORGEPILOT_PUBLISH_DB_SECRET;
    else process.env.FORGEPILOT_PUBLISH_DB_SECRET = previousSecret;
  }
});

test(
  'published schema setup works as a non-superuser role with CREATEROLE like managed Supabase',
  { skip: postgresTestSkip, timeout: 30_000 },
  async () => {
    const baseUrl = adminUrl(SAVED_DATABASE_URL as string);
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const adminRole = `fp_test_admin_${suffix}`;
    const database = `fp_test_db_${suffix}`;
    const projectId = `proj_managed_${suffix}`;
    const schema = publishedProjectSchema(projectId);
    const role = publishedProjectRole(schema);
    const password = 'fp-test-password';
    const admin = new Client({ connectionString: baseUrl });
    let client: Client | undefined;

    await admin.connect();
    try {
      // Supabase's postgres role is NOSUPERUSER CREATEDB CREATEROLE LOGIN REPLICATION BYPASSRLS.
      await admin.query(
        `CREATE ROLE "${adminRole}" LOGIN CREATEROLE CREATEDB REPLICATION BYPASSRLS PASSWORD '${password}'`
      );
      await admin.query(`CREATE DATABASE "${database}" OWNER "${adminRole}"`);
      const roleUrl = new URL(baseUrl);
      roleUrl.username = adminRole;
      roleUrl.password = password;
      roleUrl.pathname = `/${database}`;
      client = new Client({ connectionString: roleUrl.toString() });
      await client.connect();

      const current = await client.query(
        'SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user'
      );
      assert.deepEqual(current.rows[0], { rolsuper: false, rolcreaterole: true });

      const setupRole = await ensurePublishedSchemaAccess(client, schema);
      assert.equal(setupRole, role);

      const created = await client.query(
        'SELECT rolsuper, rolcanlogin, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1',
        [role]
      );
      assert.deepEqual(created.rows[0], {
        rolsuper: false,
        rolcanlogin: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolinherit: false,
        rolreplication: false,
        rolbypassrls: false,
      });
      const schemaExists = await client.query(
        'SELECT to_regnamespace($1) IS NOT NULL AS present',
        [schema]
      );
      assert.equal((schemaExists.rows[0] as { present?: boolean } | undefined)?.present, true);
    } finally {
      await client?.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
      await admin.query(`REVOKE "${role}" FROM "${adminRole}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${adminRole}"`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }
);

test(
  'published API queries and migrations cannot read or change public or another project schema',
  { skip: postgresTestSkip, timeout: 30_000 },
  async () => {
    const baseUrl = adminUrl(SAVED_DATABASE_URL as string);
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const projectA = `proj_iso_a_${suffix}`;
    const projectB = `proj_iso_b_${suffix}`;
    const schemaA = publishedProjectSchema(projectA);
    const schemaB = publishedProjectSchema(projectB);
    const roleA = publishedProjectRole(schemaA);
    const roleB = publishedProjectRole(schemaB);
    const publicTable = `fp_public_probe_${suffix}`;
    const secret = 'published-db-integration-secret';
    const previousSecret = process.env.FORGEPILOT_PUBLISH_DB_SECRET;
    const admin = new Client({ connectionString: baseUrl });

    await admin.connect();
    process.env.DATABASE_URL = baseUrl;
    process.env.FORGEPILOT_PUBLISH_DB_SECRET = secret;

    const callDb = async (projectId: string, sql: string, params: unknown[] = []) => {
      const response = await POST(
        new Request('http://localhost/api/deploy/db', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forgepilot-db-token': publishedDbToken(projectId, secret),
          },
          body: JSON.stringify({ projectId, sql, params }),
        })
      );
      return {
        status: response.status,
        body: (await response.json()) as { rows?: unknown[]; error?: string },
      };
    };

    const queryAsRole = async (role: string, sql: string): Promise<string | null> => {
      await admin.query('BEGIN');
      try {
        await admin.query(`SET LOCAL ROLE "${role}"`);
        await admin.query(sql);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      } finally {
        await admin.query('ROLLBACK').catch(() => undefined);
      }
    };

    let publicProjectsFixture = false;

    try {
      const existingProjects = await admin.query(
        "SELECT to_regclass('public.projects') IS NOT NULL AS present"
      );
      if (!(existingProjects.rows[0] as { present?: boolean } | undefined)?.present) {
        await admin.query('CREATE TABLE public.projects (id serial PRIMARY KEY, name text NOT NULL)');
        await admin.query("INSERT INTO public.projects (name) VALUES ('platform-project')");
        publicProjectsFixture = true;
      }
      await admin.query(`CREATE TABLE public."${publicTable}" (id serial PRIMARY KEY, secret text NOT NULL)`);
      await admin.query(`INSERT INTO public."${publicTable}" (secret) VALUES ('platform-secret')`);
      const projectAInit =
        "CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL); INSERT INTO items (name) VALUES ('alpha');";
      await applyPublishedMigrations(
        projectA,
        [{ path: 'drizzle/0001_init.sql', sql: projectAInit }],
        { databaseUrl: baseUrl }
      );
      const recorded = await admin.query(
        `SELECT fingerprint FROM "${schemaA}"."_forgepilot_migrations" WHERE path = 'drizzle/0001_init.sql'`
      );
      assert.equal(
        (recorded.rows[0] as { fingerprint?: string } | undefined)?.fingerprint,
        publishedMigrationFingerprint(projectAInit),
        'the applied migration fingerprint is stored'
      );
      await assert.rejects(
        () =>
          applyPublishedMigrations(
            projectA,
            [
              {
                path: 'drizzle/0001_init.sql',
                sql: "CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL, extra text);",
              },
            ],
            { databaseUrl: baseUrl }
          ),
        /drizzle\/0001_init\.sql.*changed after it was applied/,
        'an edited applied migration fails the next publish'
      );
      await applyPublishedMigrations(
        projectB,
        [
          {
            path: 'drizzle/0001_init.sql',
            sql: "CREATE TABLE secrets (id serial PRIMARY KEY, secret text NOT NULL); INSERT INTO secrets (secret) VALUES ('beta');",
          },
        ],
        { databaseUrl: baseUrl }
      );

      const ownRead = await callDb(projectA, 'SELECT name FROM items ORDER BY id');
      assert.equal(ownRead.status, 200);
      assert.deepEqual(ownRead.body.rows, [{ name: 'alpha' }]);

      const ownWrite = await callDb(
        projectA,
        'INSERT INTO items (name) VALUES ($1) RETURNING name',
        ['gamma']
      );
      assert.equal(ownWrite.status, 200);
      assert.deepEqual(ownWrite.body.rows, [{ name: 'gamma' }]);

      const directFailures: Array<[string, RegExp]> = [
        ['SELECT * FROM public.projects', /permission denied/],
        ["UPDATE public.projects SET name = 'hacked' WHERE false", /permission denied/],
        ['DELETE FROM public.projects WHERE false', /permission denied|must be owner/],
        [`SELECT secret FROM public."${publicTable}"`, /permission denied/],
        [`INSERT INTO public."${publicTable}" (secret) VALUES ('hacked')`, /permission denied/],
        [`UPDATE public."${publicTable}" SET secret = 'hacked'`, /permission denied/],
        [`DELETE FROM public."${publicTable}"`, /permission denied/],
        [`DROP TABLE public."${publicTable}"`, /permission denied|must be owner/],
        [`SELECT secret FROM "${schemaB}".secrets`, /permission denied/],
        [`INSERT INTO "${schemaB}".secrets (secret) VALUES ('hacked')`, /permission denied/],
        [`UPDATE "${schemaB}".secrets SET secret = 'hacked'`, /permission denied/],
        [`DELETE FROM "${schemaB}".secrets`, /permission denied/],
        [`DROP TABLE "${schemaB}".secrets`, /permission denied|must be owner/],
        [`SELECT path FROM "${schemaA}"."_forgepilot_migrations"`, /permission denied/],
      ];
      for (const [sql, expected] of directFailures) {
        const error = await queryAsRole(roleA, sql);
        assert.ok(error, `${sql} must fail for the restricted role even without the SQL guard`);
        assert.match(error ?? '', expected);
      }

      const publicRows = await admin.query(
        `SELECT secret FROM public."${publicTable}" ORDER BY id`
      );
      assert.deepEqual(publicRows.rows, [{ secret: 'platform-secret' }]);
      const otherRows = await admin.query(`SELECT secret FROM "${schemaB}".secrets ORDER BY id`);
      assert.deepEqual(otherRows.rows, [{ secret: 'beta' }]);
      const ownRows = await admin.query(`SELECT name FROM "${schemaA}".items ORDER BY id`);
      assert.deepEqual(ownRows.rows, [{ name: 'alpha' }, { name: 'gamma' }]);
    } finally {
      if (publicProjectsFixture) {
        await admin.query('DROP TABLE IF EXISTS public.projects').catch(() => undefined);
      }
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaA}" CASCADE`).catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaB}" CASCADE`).catch(() => undefined);
      await admin.query(`DROP TABLE IF EXISTS public."${publicTable}"`).catch(() => undefined);
      await admin.query(`REVOKE "${roleA}" FROM CURRENT_USER`).catch(() => undefined);
      await admin.query(`REVOKE "${roleB}" FROM CURRENT_USER`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${roleA}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${roleB}"`).catch(() => undefined);
      await admin.end().catch(() => undefined);
      restoreDatabaseUrl();
      if (previousSecret === undefined) delete process.env.FORGEPILOT_PUBLISH_DB_SECRET;
      else process.env.FORGEPILOT_PUBLISH_DB_SECRET = previousSecret;
    }
  }
);
