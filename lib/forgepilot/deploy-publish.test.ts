import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEmptyStylesheet, verifyPublishedPreview } from './deploy-publish';
import {
  applyPublishedMigrations,
  collectPublishedMigrations,
  publishedProjectSchema,
  type MigrationClient,
} from './published-db';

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
  assert.ok(
    queries.some((entry) =>
      entry.text.includes(`INSERT INTO "${first.schema}"."_forgepilot_migrations"`)
    )
  );

  const secondQueries: Array<{ text: string; values?: unknown[] }> = [];
  const secondClient: MigrationClient = {
    async query(text, values) {
      secondQueries.push({ text, values });
      if (/^SELECT "path" FROM/.test(text)) {
        return { rows: migrations.map((migration) => ({ path: migration.path })) };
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
