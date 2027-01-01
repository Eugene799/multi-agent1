import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeDatabaseChanges,
  isEmptyStylesheet,
  publishBuildPreview,
  verifyPublishedPreview,
} from './deploy-publish';
import {
  applyPublishedMigrations,
  collectPublishedMigrations,
  publishedMigrationFingerprint,
  publishedProjectSchema,
  type MigrationClient,
} from './published-db';
import { INITIAL_AGENTS } from './config';
import { createInitialProjects } from './demo-fixtures';
import { publishedAppEnvToken } from './app-settings';

test('a stylesheet with no bytes is empty', () => {
  assert.equal(isEmptyStylesheet(''), true);
});

test('whitespace alone is still an empty stylesheet', () => {
  assert.equal(isEmptyStylesheet('  \n\t\n'), true);
});

test('comments alone style nothing, so the sheet counts as empty', () => {
  assert.equal(isEmptyStylesheet('/* built by forgepilot */\n'), true);
});

test('any rule at all means the sheet is not empty', () => {
  assert.equal(isEmptyStylesheet('body { margin: 0; }'), false);
  assert.equal(
    isEmptyStylesheet('/* reset */\n*, *::before { box-sizing: border-box; }'),
    false,
    'a comment in front of a rule is not an empty sheet'
  );
});

test('published migrations run once in the project schema, in path order', async () => {
  const migrations = collectPublishedMigrations({
    name: 'Migrated app',
    files: [
      { path: 'drizzle/0001_second.sql', content: 'CREATE TABLE second (id int);' },
      { path: 'README.md', content: '# not sql' },
      { path: 'drizzle/0000_first.sql', content: 'CREATE TABLE first (id int);' },
      { path: 'drizzle/empty.sql', content: '   ' },
    ],
  });
  assert.deepEqual(
    migrations.map((migration) => migration.path),
    ['drizzle/0000_first.sql', 'drizzle/0001_second.sql']
  );

  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const client: MigrationClient = {
    async query(text, values) {
      queries.push({ text, values });
      return { rows: [] };
    },
  };
  const first = await applyPublishedMigrations('proj-migrate-test', migrations, { client });

  assert.equal(first.schema, publishedProjectSchema('proj-migrate-test'));
  assert.match(first.schema, /^fp_app_[0-9a-f]{16}_proj_migrate_test$/);
  assert.deepEqual(first.applied, [
    'drizzle/0000_first.sql',
    'drizzle/0001_second.sql',
  ]);
  assert.deepEqual(first.alreadyApplied, []);
  assert.ok(
    queries.some((entry) => entry.text === `CREATE SCHEMA IF NOT EXISTS "${first.schema}"`)
  );
  assert.ok(
    queries.some(
      (entry) =>
        entry.text === "SELECT set_config('search_path', $1, true)" &&
        Array.isArray(entry.values) &&
        entry.values[0] === `"${first.schema}"`
    ),
    'the schema is selected with a transaction-local search_path'
  );
  assert.equal(
    queries.some((entry) => /^SET search_path/.test(entry.text)),
    false,
    'no session-level search_path is left on a pooled connection'
  );
  assert.ok(queries.some((entry) => entry.text === 'CREATE TABLE first (id int);'));
  assert.ok(queries.some((entry) => entry.text === 'CREATE TABLE second (id int);'));
  const insert = queries.find((entry) =>
    entry.text.includes(`INSERT INTO "${first.schema}"."_forgepilot_migrations"`)
  );
  assert.ok(insert, 'each applied migration is recorded');
  assert.deepEqual(insert?.values, [
    'drizzle/0000_first.sql',
    publishedMigrationFingerprint('CREATE TABLE first (id int);'),
  ]);

  const secondQueries: Array<{ text: string; values?: unknown[] }> = [];
  const secondClient: MigrationClient = {
    async query(text, values) {
      secondQueries.push({ text, values });
      if (/^SELECT "path", "fingerprint" FROM/.test(text)) {
        return {
          rows: migrations.map((migration) => ({
            path: migration.path,
            fingerprint: publishedMigrationFingerprint(migration.sql),
          })),
        };
      }
      return { rows: [] };
    },
  };
  const second = await applyPublishedMigrations('proj-migrate-test', migrations, {
    client: secondClient,
  });
  assert.deepEqual(second.applied, [], 'an applied migration is not run twice');
  assert.deepEqual(second.alreadyApplied, [
    'drizzle/0000_first.sql',
    'drizzle/0001_second.sql',
  ]);
  assert.equal(
    secondQueries.some((entry) => /CREATE TABLE (first|second)/.test(entry.text)),
    false,
    'existing tables are left untouched'
  );
});

test('a changed applied migration fails before its SQL runs again', async () => {
  const applied = {
    path: 'drizzle/0001_init.sql',
    sql: 'CREATE TABLE items (id int);',
  };
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const client: MigrationClient = {
    async query(text, values) {
      queries.push({ text, values });
      if (/^SELECT "path", "fingerprint" FROM/.test(text)) {
        return {
          rows: [
            { path: applied.path, fingerprint: publishedMigrationFingerprint(applied.sql) },
          ],
        };
      }
      return { rows: [] };
    },
  };

  await assert.rejects(
    () =>
      applyPublishedMigrations(
        'proj-migrate-drift',
        [{ path: applied.path, sql: 'CREATE TABLE items (id int, name text);' }],
        { client }
      ),
    /drizzle\/0001_init\.sql.*changed after it was applied/
  );
  assert.equal(
    queries.some((entry) => entry.text.includes('CREATE TABLE items (id int, name text)')),
    false,
    'the changed migration must not run against the live schema'
  );
  assert.equal(queries.some((entry) => entry.text === 'BEGIN'), false);
});

test('an applied migration recorded before fingerprints gets one on the next publish', async () => {
  const migration = {
    path: 'drizzle/0001_legacy.sql',
    sql: 'CREATE TABLE items (id int);',
  };
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const client: MigrationClient = {
    async query(text, values) {
      queries.push({ text, values });
      if (/^SELECT "path", "fingerprint" FROM/.test(text)) {
        return { rows: [{ path: migration.path, fingerprint: null }] };
      }
      return { rows: [] };
    },
  };

  const result = await applyPublishedMigrations('proj-migrate-legacy', [migration], { client });
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.alreadyApplied, [migration.path]);
  const backfill = queries.find((entry) => entry.text.includes('UPDATE') && entry.text.includes('SET "fingerprint"'));
  assert.deepEqual(backfill?.values, [publishedMigrationFingerprint(migration.sql), migration.path]);
  assert.equal(queries.some((entry) => entry.text === 'BEGIN'), false);
});

const BASE = 'https://preview.example.workers.dev';
const CREDENTIALS = { token: 'tkn', accountId: 'acct' };
const SHELL =
  '<!doctype html><html><body><div id="root"></div><script src="/assets/app.js"></script></body></html>';
const APP_JS = 'createRoot(document.getElementById("root")).render(page);';
const CSS = '.p-4 { padding: 1rem; }\n.font-bold { font-weight: 700; }';

/** Serves the preview's assets and answers the render check from `render`. */
function previewFetch(render: () => Response, calls: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/browser-run/script')) return render();
    if (url.endsWith('/assets/app.js')) {
      return new Response(APP_JS, {
        status: 200,
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    if (url.endsWith('/assets/app.css')) {
      return new Response(CSS, {
        status: 200,
        headers: { 'content-type': 'text/css; charset=utf-8' },
      });
    }
    return new Response(SHELL, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }) as typeof fetch;
}

function renderedAs(
  elements: number,
  rules: number,
  matched: number,
  text = '',
  blanket = 0
): Response {
  return new Response(
    JSON.stringify({ success: true, result: { elements, text, rules, matched, blanket } }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

test('a preview the platform cannot read is pending, with no browser render', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }) as typeof fetch;

  const verification = await verifyPublishedPreview(BASE, fetchImpl, CREDENTIALS);

  assert.equal(verification.verified, false, 'an unread page is not a verified page');
  assert.equal(verification.pending, true, 'the upload is waiting, not failed');
  assert.match(
    verification.detail,
    /a Worker's fetch to a workers.dev preview does not reach it/,
    'the record names why the platform read nothing'
  );
  assert.equal(
    calls.some((url) => url.includes('/browser-run')),
    false,
    'no billed browser render is started on a publish'
  );
});

test('without browser credentials an unread preview is pending too', async () => {
  const fetchImpl = (async () =>
    new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })) as typeof fetch;

  const verification = await verifyPublishedPreview(BASE, fetchImpl);

  assert.equal(verification.verified, false);
  assert.equal(verification.pending, true);
  assert.match(verification.detail, /does not reach it/);
});

test('a page a browser rendered is verified with what the browser saw', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(() => renderedAs(6, 5, 3), calls),
    CREDENTIALS
  );

  assert.equal(verification.verified, true);
  assert.match(
    verification.detail,
    /A headless browser rendered 6 element\(s\) inside #root/
  );
  assert.match(
    verification.detail,
    /3 of its 5 style rule\(s\) matched them/,
    'the detail reports the page-facing rules that reached the rendered DOM'
  );
  assert.doesNotMatch(
    verification.detail,
    /universal reset/,
    'a sheet without resets says nothing about them'
  );
});

test('universal resets are left out of the matched count in the record', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(() => renderedAs(6, 4, 3, '', 2), calls),
    CREDENTIALS
  );

  assert.equal(verification.verified, true);
  assert.match(
    verification.detail,
    /3 of its 4 style rule\(s\) matched them, leaving out 2 universal reset rule\(s\) that match every page/,
    'both numbers leave the resets out, and the record says how many'
  );
});

test('a stylesheet that is only a universal reset is recorded, not failed', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(() => renderedAs(5, 0, 0, '', 3), calls),
    CREDENTIALS
  );

  assert.equal(verification.verified, true);
  assert.match(
    verification.detail,
    /holds only 3 universal reset rule\(s\), which match every page/,
    'the record says the sheet styles nothing particular, without calling the page broken'
  );
});

test('a page whose app mounted nothing is not verified', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(
      () => renderedAs(0, 4, 0, 'This preview could not start: boom'),
      calls
    ),
    CREDENTIALS
  );

  assert.equal(verification.verified, false);
  assert.match(verification.detail, /mounted nothing inside #root/);
  assert.match(
    verification.detail,
    /This preview could not start: boom/,
    'the record carries the error the preview itself showed'
  );
});

test('a stylesheet no rule of which matched is recorded, not failed', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(() => renderedAs(4, 9, 0), calls),
    CREDENTIALS
  );

  assert.equal(
    verification.verified,
    true,
    'a low count can be class names built at runtime, not an unstyled page'
  );
  assert.match(
    verification.detail,
    /0 of its 9 style rule\(s\) matched them/,
    'the record still carries what the browser measured'
  );
});

test('a render check that could not run leaves the byte evidence standing', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(
      () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 9109, message: 'Unauthorized' }],
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        ),
      calls
    ),
    CREDENTIALS
  );

  assert.equal(verification.verified, true, 'the served assets still answered');
  assert.match(verification.detail, /The rendered check did not run: /);
  assert.doesNotMatch(
    verification.detail,
    /headless browser rendered/,
    'an unavailable browser must not be described as a render'
  );
});

test('without browser credentials verification claims only what the bytes show', async () => {
  const calls: string[] = [];
  const verification = await verifyPublishedPreview(
    BASE,
    previewFetch(() => renderedAs(0, 0, 0), calls)
  );

  assert.equal(verification.verified, true);
  assert.match(verification.detail, /answered with the app shell/);
  assert.equal(
    calls.some((url) => url.includes('/browser-run')),
    false,
    'no browser is asked for when none is configured'
  );
});

test('a failure after migrations names what remains and says retry is safe', () => {
  const changes = describeDatabaseChanges({
    schema: 'fp_app_demo',
    applied: ['drizzle/0000_init.sql'],
    alreadyApplied: [],
    publishFailed: true,
  });

  assert.equal(changes.retrySafe, true);
  assert.deepEqual(changes.applied, ['drizzle/0000_init.sql']);
  assert.match(changes.detail, /publish failed after the database migrations ran/);
  assert.match(changes.detail, /drizzle\/0000_init\.sql/);
  assert.match(changes.detail, /these database changes remain/);
  assert.match(changes.detail, /Retry is safe/);
  assert.match(changes.detail, /will not run applied migrations again/);
});

test('a partial migration failure names the failed file and what already ran', () => {
  const changes = describeDatabaseChanges({
    schema: 'fp_app_demo',
    applied: ['drizzle/0000_init.sql'],
    alreadyApplied: ['drizzle/0000_seed.sql'],
    failedMigration: 'drizzle/0001_more.sql',
  });

  assert.equal(changes.failedMigration, 'drizzle/0001_more.sql');
  assert.equal(changes.retrySafe, true);
  assert.deepEqual(changes.alreadyApplied, ['drizzle/0000_seed.sql']);
  assert.match(changes.detail, /0000_init\.sql/);
  assert.match(changes.detail, /0000_seed\.sql/);
  assert.match(changes.detail, /0001_more\.sql/);
  assert.match(changes.detail, /did not complete/);
  assert.match(changes.detail, /Retry is safe/);
});

function publishApiStub(url: string, init?: RequestInit, failUpload = false): Response {
  if (init?.method === 'PUT' && url.includes('/workers/scripts/')) {
    return failUpload
      ? new Response(
          JSON.stringify({ success: false, errors: [{ message: 'Authentication error' }] }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
      : new Response(JSON.stringify({ success: true, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
  }
  if (init?.method === 'POST' && url.endsWith('/subdomain')) {
    return new Response(JSON.stringify({ success: true, result: { enabled: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (init?.method === 'GET' && url.endsWith('/workers/subdomain')) {
    return new Response(
      JSON.stringify({ success: true, result: { subdomain: 'acme-team' } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.includes('.workers.dev/')) {
    if (url.endsWith('/assets/app.js')) {
      return new Response('createRoot(document.getElementById("root"));', {
        status: 200,
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    if (url.endsWith('/assets/app.css')) {
      return new Response('.x { color: red; }', {
        status: 200,
        headers: { 'content-type': 'text/css; charset=utf-8' },
      });
    }
    if (url.endsWith('/api/items')) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    return new Response('<!doctype html><div id="root"></div>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  return new Response('not found', { status: 404 });
}

test('a failed upload after migrations returns the remaining database changes', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const project = { ...seed, id: 'proj-publish-migration-fail' };
  const migrations = collectPublishedMigrations(project);
  assert.ok(migrations[0], 'the seed build carries a migration');
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
    publishApiStub(String(input), init, true)) as typeof fetch;

  const result = await publishBuildPreview(
    project,
    CREDENTIALS,
    fetchImpl,
    {
      databaseSecret: async () => 'secret',
      migrate: async () => ({
        schema: 'fp_app_publish_fail_demo',
        applied: [migrations[0].path],
        alreadyApplied: [],
      }),
    }
  );

  assert.equal(result.published, false);
  assert.equal(result.databaseChanges?.schema, 'fp_app_publish_fail_demo');
  assert.deepEqual(result.databaseChanges?.applied, [migrations[0].path]);
  assert.equal(result.databaseChanges?.retrySafe, true);
  assert.match(result.detail, /publish failed after the database migrations ran/);
  assert.match(result.detail, /Retry is safe/);
  assert.match(result.detail, /will not run applied migrations again/);
});

test('a retry after migrations skips them and says the schema is reused', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const project = { ...seed, id: 'proj-publish-migration-retry' };
  const migrations = collectPublishedMigrations(project);
  assert.ok(migrations[0], 'the seed build carries a migration');
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
    publishApiStub(String(input), init)) as typeof fetch;

  const result = await publishBuildPreview(project, CREDENTIALS, fetchImpl, {
    databaseSecret: async () => 'secret',
    migrate: async () => ({
      schema: 'fp_app_publish_retry_demo',
      applied: [],
      alreadyApplied: [migrations[0].path],
    }),
  });

  assert.equal(result.published, true);
  assert.equal(result.verification?.verified, true);
  assert.deepEqual(result.databaseChanges?.applied, []);
  assert.deepEqual(result.databaseChanges?.alreadyApplied, [migrations[0].path]);
  assert.match(result.apiDetail ?? '', /0 migration\(s\) applied, 1 already applied/);
  assert.match(result.apiDetail ?? '', /Retry reuses this schema and will not run applied migrations again/);
  assert.match(result.databaseChanges?.detail ?? '', /retry will not run applied migrations again/);
});

test('publishing an API app embeds a signed app env token, never the key or setting values', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const project = { ...seed, id: 'proj-publish-app-env' };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
    publishApiStub(String(input), init)) as typeof fetch;
  const key = 'publish-app-settings-key-1234567890';
  const result = await publishBuildPreview(project, CREDENTIALS, fetchImpl, {
    databaseSecret: async () => 'secret',
    appSettingsKey: async () => key,
    migrate: async () => ({
      schema: 'fp_app_publish_app_env',
      applied: [],
      alreadyApplied: [],
    }),
    captureArtifact: true,
  });

  assert.equal(result.published, true);
  assert.ok(result.artifact, 'the release artifact is captured');
  const token = publishedAppEnvToken(project.id, key);
  assert.ok(result.artifact.module.includes(token), 'the module carries the signed project token');
  assert.ok(result.artifact.module.includes('https://platform.internal/api/deploy/app-env'));
  assert.equal(result.artifact.module.includes(key), false, 'the encryption key never enters the Worker');
  assert.equal(result.artifact.metadata.includes(token), false, 'metadata holds no token');
  assert.doesNotMatch(
    result.apiDetail ?? '',
    /FORGEPILOT_APP_SECRETS_KEY is not configured/
  );

  const withoutKey = await publishBuildPreview(project, CREDENTIALS, fetchImpl, {
    databaseSecret: async () => 'secret',
    migrate: async () => ({
      schema: 'fp_app_publish_app_env',
      applied: [],
      alreadyApplied: [],
    }),
  });
  assert.equal(withoutKey.published, true);
  assert.match(
    withoutKey.apiDetail ?? '',
    /Saved app settings and secret keys did not load into this build's API routes: FORGEPILOT_APP_SECRETS_KEY is not set/
  );

  const savedKey = process.env.FORGEPILOT_APP_SECRETS_KEY;
  process.env.FORGEPILOT_APP_SECRETS_KEY = 'short';
  try {
    const shortKey = await publishBuildPreview(project, CREDENTIALS, fetchImpl, {
      databaseSecret: async () => 'secret',
      migrate: async () => ({
        schema: 'fp_app_publish_app_env',
        applied: [],
        alreadyApplied: [],
      }),
    });
    assert.equal(shortKey.published, true);
    assert.match(shortKey.apiDetail ?? '', /at least 16 characters/);
  } finally {
    if (savedKey === undefined) delete process.env.FORGEPILOT_APP_SECRETS_KEY;
    else process.env.FORGEPILOT_APP_SECRETS_KEY = savedKey;
  }
});
