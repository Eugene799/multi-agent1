import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let dbDir = '';
let savedAppKey: string | undefined;
const TEST_APP_KEY = 'founding-hundred-test-app-secrets-key-1234567890';

// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
// Never let a real model key make these route tests call the network.
delete process.env.OLLAMA_API_KEY;

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { GET: readFounding } = await import('@/app/api/founding/route');
const { POST: claimFoundingApp } = await import('@/app/api/founding/claim/route');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const {
  FOUNDING_APP_LIMIT,
  FOUNDING_APPS,
} = await import('./founding-hundred');
const {
  decryptAppSettingValue,
  appSettingNameProblem,
} = await import('./app-settings');
const { alignFoundingTasks, buildFoundingProjectFiles } = await import('./founding-app-files');
const { FOUNDING_APP_SPECS, foundingSpecFor } = await import('./founding-app-specs');
const { verifyByokKey, verifyFoundingKeys } = await import('./byok-verify');
const {
  FOUNDING_CLAIM_BUILDING_TTL_MS,
  listFoundingClaims,
  releaseStaleFoundingClaims,
} = await import('./founding-claims');
const { createBuildProject, runVerificationPipeline } = await import('./engine');
const { compilePreviewApp } = await import('./preview-build');
const { publishedSqlError } = await import('./published-db');
const { all, run, isPostgres } = await import('./db');
const { listAudit, readPlatformState } = await import('./store');
const {
  BUILD_PROMPT_MAX_CHARS,
  INITIAL_AGENTS,
  PLATFORM_CONFIG,
  PROJECT_TYPE_CATALOG,
} = await import('./config');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-founding-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  savedAppKey = process.env.FORGEPILOT_APP_SECRETS_KEY;
  process.env.FORGEPILOT_APP_SECRETS_KEY = TEST_APP_KEY;
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  if (savedAppKey === undefined) delete process.env.FORGEPILOT_APP_SECRETS_KEY;
  else process.env.FORGEPILOT_APP_SECRETS_KEY = savedAppKey;
  fs.rmSync(dbDir, { recursive: true, force: true });
});

async function createTestUser(
  email: string,
  role: 'owner' | 'viewer' = 'owner'
): Promise<{ id: string; workspaceId: string; cookie: string }> {
  const account = await createAccount({
    email,
    password: 'correct-horse-battery-staple',
    name: 'Founding Test User',
  });
  if (role !== 'owner') {
    await run('UPDATE memberships SET role = ? WHERE user_id = ?', [role, account.id]);
  }
  const token = await createSession(account.id);
  return {
    id: account.id,
    workspaceId: account.workspaceId,
    cookie: `${sessionCookieName()}=${token}`,
  };
}

function claimRequest(body: unknown, cookieHeader?: string): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookieHeader) headers.cookie = cookieHeader;
  return new Request('http://localhost/api/founding/claim', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function supabaseTestKey(label: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      role: 'service_role',
      ref: 'projtestref',
      exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
      label,
    })
  ).toString('base64url');
  return `test-header.${payload}.test-signature`;
}

// Test keys pass the provider format checks the claim route runs before a
// slot is reserved. The server still asks the mocked provider about them.
function keysFor(app: (typeof FOUNDING_APPS)[number]): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [index, integration] of app.integrations.entries()) {
    const value = `own-key-${app.number}-${index}-not-for-logs`;
    switch (integration.envVar) {
      case 'SUPABASE_SERVICE_ROLE_KEY':
        keys[integration.envVar] = supabaseTestKey(value);
        break;
      case 'SHOPIFY_STORE_DOMAIN':
        keys[integration.envVar] = `store-${app.number}-${index}.myshopify.com`;
        break;
      case 'TWILIO_ACCOUNT_SID':
        keys[integration.envVar] = `AC${app.number}${index}testaccount`;
        break;
      case 'ZENDESK_SUBDOMAIN':
        keys[integration.envVar] = `support-${app.number}-${index}`;
        break;
      case 'QUICKBOOKS_REALM_ID':
        keys[integration.envVar] = `QB${app.number}${index}`;
        break;
      case 'CLOUDINARY_CLOUD_NAME':
        keys[integration.envVar] = `cloud-${app.number}-${index}`;
        break;
      case 'ALGOLIA_APPLICATION_ID':
        keys[integration.envVar] = `APPID${app.number}${index}`;
        break;
      case 'MAILCHIMP_API_KEY':
        keys[integration.envVar] = `ownkey${app.number}${index}-us21`;
        break;
      case 'TWILIO_FROM_NUMBER':
        keys[integration.envVar] = `+1555${String(app.number).padStart(4, '0')}${index}`;
        break;
      case 'TWILIO_TO_NUMBER':
        keys[integration.envVar] = `+1556${String(app.number).padStart(4, '0')}${index}`;
        break;
      default:
        keys[integration.envVar] = value;
    }
  }
  return keys;
}

function allIntegrationKeys(): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const app of FOUNDING_APPS) {
    for (const [name, value] of Object.entries(keysFor(app))) {
      if (!(name in keys)) keys[name] = value;
    }
  }
  return keys;
}

interface ProviderCheckCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function providerCheckOkResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      status: 'OK',
      results: [],
      data: { viewer: { id: 'viewer-1' } },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

// Replaces fetch for provider key checks. A handler can return a response for
// one provider call; every other call gets a generic body that passes each
// provider check (Slack ok, Google Maps status OK, Linear data and no errors).
function installProviderCheckMock(
  handler?: (request: {
    url: string;
    method: string;
    headers: Headers;
    body: string;
  }) => Response | null
): { calls: ProviderCheckCall[]; restore: () => void } {
  const originalFetch = globalThis.fetch;
  const calls: ProviderCheckCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    const call: ProviderCheckCall = {
      url,
      method,
      headers: Object.fromEntries(headers.entries()),
      body,
    };
    calls.push(call);
    const handled = handler?.({ url, method, headers, body });
    return handled ?? providerCheckOkResponse();
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

async function loadGeneratedActionsRoute(app: (typeof FOUNDING_APPS)[number]): Promise<{
  dir: string;
  post: (request: Request) => Promise<Response>;
  cleanup: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `founding-route-${app.id}-`));
  for (const file of buildFoundingProjectFiles(app)) {
    if (!/\.(ts|tsx)$/.test(file.path)) continue;
    const dest = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content);
  }
  const nodeModules = path.join(dir, 'node_modules');
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), nodeModules);
  const routePath = path.join(dir, 'src/app/api/actions/route.ts');
  const loaded = (await import(pathToFileURL(routePath).href)) as {
    POST: (request: Request) => Promise<Response>;
  };
  return {
    dir,
    post: loaded.POST,
    cleanup: () => {
      fs.unlinkSync(nodeModules);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function loadGeneratedRecordsRoute(app: (typeof FOUNDING_APPS)[number]): Promise<{
  get: () => Promise<Response>;
  post: (request: Request) => Promise<Response>;
  patch: (request: Request) => Promise<Response>;
  del: (request: Request) => Promise<Response>;
  put: () => Promise<Response>;
  cleanup: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `founding-records-${app.id}-`));
  for (const file of buildFoundingProjectFiles(app)) {
    if (!/\.(ts|tsx)$/.test(file.path)) continue;
    const dest = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content);
  }
  const modules = path.join(dir, 'node_modules');
  fs.mkdirSync(modules);
  fs.symlinkSync(path.join(process.cwd(), 'node_modules', 'next'), path.join(modules, 'next'));
  const pgDir = path.join(modules, 'pg');
  fs.mkdirSync(pgDir);
  fs.writeFileSync(
    path.join(pgDir, 'package.json'),
    JSON.stringify({ name: 'pg', version: '0.0.0', type: 'module', main: 'index.js' })
  );
  fs.writeFileSync(
    path.join(pgDir, 'index.js'),
    `const state = globalThis.__foundingRecordStore || (globalThis.__foundingRecordStore = { rows: [], nextId: 1, fail: false, notes: null });
async function runQuery(textOrConfig, values = []) {
  if (state.fail) throw new Error('database down');
  const sql = typeof textOrConfig === 'string' ? textOrConfig : String(textOrConfig.text || '');
  const params = Array.isArray(values) ? values : [];
  const upper = sql.trim().toUpperCase();
  if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK' || upper.startsWith('LOCK')) {
    return { rows: [], rowCount: 0 };
  }
  if (upper.startsWith('SELECT')) {
    if (upper.startsWith('SELECT NOTES FROM')) {
      const notesRows = state.notes === null ? [] : [{ notes: state.notes }];
      return { rows: notesRows, rowCount: notesRows.length };
    }
    const rows = state.rows.slice().sort((a, b) => {
      const diff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      return diff !== 0 ? diff : String(a.external_id).localeCompare(String(b.external_id));
    });
    return { rows, rowCount: rows.length };
  }
  if (upper.startsWith('INSERT')) {
    if (upper.includes('ON CONFLICT (ID)')) {
      state.notes = params[0];
      return { rows: [{ notes: params[0] }], rowCount: 1 };
    }
    const inserted = [];
    for (let i = 0; i + 5 < params.length; i += 6) {
      if (state.rows.some((row) => row.external_id === params[i])) throw new Error('duplicate key');
      const row = { id: state.nextId++, external_id: params[i], title: params[i + 1], detail: params[i + 2], value: params[i + 3], status: params[i + 4], created_at: new Date(params[i + 5]) };
      state.rows.push(row);
      inserted.push(row);
    }
    return { rows: inserted, rowCount: inserted.length };
  }
  if (upper.startsWith('UPDATE')) {
    const row = state.rows.find((item) => item.external_id === params[0]);
    if (!row) return { rows: [], rowCount: 0 };
    row.status = params[1];
    return { rows: [row], rowCount: 1 };
  }
  if (upper.startsWith('DELETE')) {
    if (params.length === 0) {
      const count = state.rows.length;
      state.rows = [];
      return { rows: [], rowCount: count };
    }
    const index = state.rows.findIndex((item) => item.external_id === params[0]);
    if (index < 0) return { rows: [], rowCount: 0 };
    const removed = state.rows.splice(index, 1)[0];
    return { rows: [{ id: removed.id }], rowCount: 1 };
  }
  throw new Error('unexpected SQL: ' + sql);
}
export class Pool {
  constructor(config) { this.config = config; }
  async query(textOrConfig, values = []) { return runQuery(textOrConfig, values); }
  async connect() {
    return {
      query: (textOrConfig, values = []) => runQuery(textOrConfig, values),
      release() {},
    };
  }
  async end() {}
}
`
  );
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
      fs.unlinkSync(path.join(modules, 'next'));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('the Founding 100 catalog has 100 different apps with valid BYOK keys', () => {
  assert.equal(FOUNDING_APP_LIMIT, 100);
  assert.equal(FOUNDING_APPS.length, 100);
  assert.deepEqual(
    FOUNDING_APPS.map((app) => app.number),
    Array.from({ length: 100 }, (_, index) => index + 1)
  );
  assert.equal(new Set(FOUNDING_APPS.map((app) => app.id)).size, 100);
  assert.equal(new Set(FOUNDING_APPS.map((app) => app.name)).size, 100);
  assert.equal(new Set(FOUNDING_APPS.map((app) => app.tagline)).size, 100);
  assert.equal(new Set(FOUNDING_APPS.map((app) => app.prompt)).size, 100);

  for (const app of FOUNDING_APPS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(PROJECT_TYPE_CATALOG, app.projectType),
      `${app.name} has a known project type`
    );
    assert.ok(app.prompt.length <= BUILD_PROMPT_MAX_CHARS, `${app.name} prompt fits the shared limit`);
    assert.ok(app.integrations.length > 0, `${app.name} requires at least one BYOK integration`);
    for (const integration of app.integrations) {
      assert.equal(
        appSettingNameProblem(integration.envVar),
        null,
        `${app.name} key ${integration.envVar} is a valid app secret name`
      );
      assert.match(integration.setupUrl, /^https:\/\//, `${app.name} has a setup link`);
    }
  }
});

test('each of the 100 Founding apps builds its own working app and reads its BYOK keys on the server', { timeout: 30000 }, () => {
  assert.equal(Object.keys(FOUNDING_APP_SPECS).length, 100);
  assert.equal(
    Object.keys(FOUNDING_APP_SPECS).sort().join(','),
    FOUNDING_APPS.map((app) => app.id).sort().join(',')
  );
  const pages = new Set<string>();
  const archetypes = new Set<string>();
  for (const app of FOUNDING_APPS) {
    const spec = foundingSpecFor(app.id);
    assert.ok(spec, `${app.name} has its own domain spec`);
    assert.ok(app.summary.length > 20, `${app.name} has a plain summary`);
    assert.equal(spec.records.length, 3, `${app.name} has sample records`);
    for (const record of spec.records) {
      assert.ok(spec.statuses.includes(record.status), `${app.name} record uses a real status`);
    }
    archetypes.add(spec.archetype);

    const recordsTable = `founding_${app.id.replace(/[^a-z0-9]+/g, '_')}_records`;
    const files = buildFoundingProjectFiles(app);
    const failing = runVerificationPipeline(files, false).filter((check) => check.status === 'failed');
    assert.deepEqual(failing, [], `${app.name} passes the ForgePilot verification gate`);

    const page = files.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';
    const route = files.find((file) => file.path === 'src/app/api/integrations/status/route.ts')?.content ?? '';
    const actionsRoute = files.find((file) => file.path === 'src/app/api/actions/route.ts')?.content ?? '';
    const recordsRoute = files.find((file) => file.path === 'src/app/api/records/route.ts')?.content ?? '';
    const schema = files.find((file) => file.path === 'src/db/schema.ts')?.content ?? '';
    const sqlMigration = files.find((file) => file.path === 'drizzle/0001_initial.sql')?.content ?? '';
    const envExample = files.find((file) => file.path === '.env.example')?.content ?? '';
    const types = files.find((file) => file.path === 'src/types/index.ts')?.content ?? '';
    const layout = files.find((file) => file.path === 'src/app/layout.tsx')?.content ?? '';
    const globals = files.find((file) => file.path === 'src/app/globals.css')?.content ?? '';
    const postcss = files.find((file) => file.path === 'postcss.config.mjs')?.content ?? '';
    const providers = files.find((file) => file.path === 'src/lib/integrations/providers.ts')?.content ?? '';
    const packageJson = JSON.parse(
      files.find((file) => file.path === 'package.json')?.content ?? '{}'
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    assert.ok(page.includes(app.name), `${app.name} page names the app`);
    assert.ok(page.includes(app.tagline), `${app.name} page uses its tagline`);
    assert.ok(page.includes(spec.records[0].title), `${app.name} page uses its own sample data`);
    assert.ok(page.includes(spec.records[1].title), `${app.name} page uses its second sample row`);
    assert.ok(page.includes(spec.fields[0]), `${app.name} page uses its own field labels`);
    assert.ok(page.includes(spec.statuses[0]), `${app.name} page uses its own statuses`);
    assert.equal(files.some((file) => file.path === 'src/app/api/items/route.ts'), false);
    assert.ok(recordsRoute.includes('export async function GET'), `${app.name} records route reads rows`);
    assert.ok(recordsRoute.includes('export async function POST'), `${app.name} records route saves rows`);
    assert.ok(recordsRoute.includes('export async function PATCH'), `${app.name} records route updates status`);
    assert.ok(recordsRoute.includes('export async function DELETE'), `${app.name} records route removes rows`);
    assert.ok(recordsRoute.includes('export async function PUT'), `${app.name} records route resets sample rows`);
    assert.ok(recordsRoute.includes("import { Pool } from 'pg'"), `${app.name} records route uses pg`);
    assert.ok(recordsRoute.includes('DATABASE_URL'), `${app.name} records route checks DATABASE_URL`);
    assert.ok(recordsRoute.includes('configured: false'), `${app.name} records route reports browser fallback`);
    assert.ok(recordsRoute.includes('APP_NOTES_TABLE'), `${app.name} records route reads its notes table`);
    assert.ok(schema.includes('APP_RECORDS_TABLE'), `${app.name} schema exports its table name`);
    assert.ok(schema.includes(recordsTable), `${app.name} schema names its own table`);
    assert.ok(schema.includes('APP_NOTES_TABLE'), `${app.name} schema exports its notes table`);
    assert.ok(schema.includes(`${recordsTable}_notes`), `${app.name} schema names its own notes table`);
    assert.ok(schema.includes('INITIAL_RECORD_SEED'), `${app.name} schema exports seed rows`);
    assert.ok(schema.includes(`${app.id}-sample-1`), `${app.name} schema uses the workspace sample id`);
    assert.ok(sqlMigration.includes('CREATE TABLE IF NOT EXISTS'), `${app.name} has a PostgreSQL migration`);
    assert.ok(sqlMigration.includes(recordsTable), `${app.name} migration uses its own table`);
    assert.ok(sqlMigration.includes(`${recordsTable}_notes`), `${app.name} migration creates its notes table`);
    assert.ok(sqlMigration.includes(`${app.id}-sample-1`), `${app.name} migration seeds its own sample row`);
    assert.equal(
      publishedSqlError(sqlMigration, 'fp_verify_founding_test', 'migration'),
      null,
      `${app.name} migration passes published SQL validation`
    );
    const notesTable = `${recordsTable}_notes`;
    const generatedQueries = [
      `SELECT id, external_id, title, detail, value, status, created_at FROM "${recordsTable}" ORDER BY created_at DESC, external_id ASC`,
      `INSERT INTO "${recordsTable}" (external_id, title, detail, value, status, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, external_id, title, detail, value, status, created_at`,
      `SELECT notes FROM "${notesTable}" WHERE id = 1`,
      `INSERT INTO "${notesTable}" (id, notes, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET notes = $1, updated_at = now() RETURNING notes`,
      `DELETE FROM "${recordsTable}"`,
      `INSERT INTO "${recordsTable}" (external_id, title, detail, value, status, created_at) VALUES ($1, $2, $3, $4, $5, $6), ($7, $8, $9, $10, $11, $12), ($13, $14, $15, $16, $17, $18) RETURNING id, external_id, title, detail, value, status, created_at`,
      `UPDATE "${recordsTable}" SET status = $2 WHERE external_id = $1 RETURNING id, external_id, title, detail, value, status, created_at`,
      `DELETE FROM "${recordsTable}" WHERE external_id = $1 RETURNING id`,
    ];
    for (const sql of generatedQueries) {
      assert.equal(
        publishedSqlError(sql, 'fp_verify_founding_test', 'query'),
        null,
        `${app.name} records route query passes published SQL validation`
      );
    }
    assert.ok(recordsRoute.includes('pool.connect()'), `${app.name} records reset uses one transaction connection`);
    assert.ok(recordsRoute.includes("client.query('BEGIN')"), `${app.name} records reset starts a transaction`);
    assert.ok(recordsRoute.includes('LOCK TABLE'), `${app.name} records reset locks the records table`);
    assert.ok(recordsRoute.includes('IN EXCLUSIVE MODE'), `${app.name} records reset uses an exclusive table lock`);
    assert.ok(recordsRoute.includes("client.query('COMMIT')"), `${app.name} records reset commits a transaction`);
    assert.ok(recordsRoute.includes("client.query('ROLLBACK')"), `${app.name} records reset rolls back a failed transaction`);
    assert.ok(recordsRoute.includes('client.release()'), `${app.name} records reset releases its client`);
    assert.ok(envExample.includes('DATABASE_URL'), `${app.name} env example lists optional DATABASE_URL`);
    assert.equal('drizzle-orm' in (packageJson.dependencies ?? {}), false);
    assert.ok(packageJson.dependencies?.pg, `${app.name} depends on pg for optional records storage`);
    assert.ok(packageJson.devDependencies?.['@types/pg'], `${app.name} has pg type definitions`);
    assert.equal('lucide-react' in (packageJson.dependencies ?? {}), false);
    assert.equal(types.includes('CreateAppRecordInput'), false);

    assert.ok(layout.includes("import './globals.css'"), `${app.name} layout imports its stylesheet`);
    assert.ok(globals.includes('@import "tailwindcss"'), `${app.name} has Tailwind entry styles`);
    assert.ok(postcss.includes('@tailwindcss/postcss'), `${app.name} configures the Tailwind PostCSS plugin`);
    assert.ok(packageJson.devDependencies?.tailwindcss, `${app.name} depends on Tailwind CSS`);
    assert.equal(page.includes('setRecordStatus'), false, `${app.name} keeps no unused status helper`);
    assert.ok(page.includes('useIntegrationKeys'), `${app.name} page wires the integration key panel`);
    assert.ok(page.includes('Test keys'), `${app.name} page lets the subscriber test keys on the server`);
    assert.ok(page.includes("fetch('/api/actions'"), `${app.name} page sends its main action to the server`);
    assert.ok(page.includes('callServerAction'), `${app.name} page calls the server action runner`);
    assert.equal(page.includes('const record: AppRecord = {'), false, `${app.name} main action is not local-only`);
    if (spec.archetype === 'studio') {
      assert.ok(page.includes("mode: 'generate'"), `${app.name} draft action calls the server`);
    } else if (spec.archetype === 'workspace') {
      assert.ok(page.includes('const addItem = async'), `${app.name} checklist add calls the server`);
    } else {
      assert.ok(page.includes('await createRecord('), `${app.name} main form action calls the server`);
    }
    assert.ok(actionsRoute.includes('export async function POST'), `${app.name} has a keyed action route`);
    assert.ok(actionsRoute.includes('runProviderAction'), `${app.name} action route uses provider keys`);
    assert.ok(route.includes('export async function POST'), `${app.name} route tests keys on the server`);
    assert.ok(route.includes('verifyProviderKey'), `${app.name} route calls the provider check helper`);
    assert.ok(providers.includes('export async function verifyProviderKey'), `${app.name} provider helper exists`);
    assert.ok(providers.includes('export async function runProviderAction'), `${app.name} provider action helper exists`);
    assert.ok(actionsRoute.includes('The server action could not use your saved keys'));
    assert.ok(actionsRoute.includes("item.status !== 'connected'"));
    assert.ok(page.includes("fetch('/api/records'"), `${app.name} workspace loads records from the records route`);
    assert.ok(page.includes('useWorkspaceRecords'), `${app.name} workspace has a records storage hook`);
    assert.ok(page.includes("setStorageMode('postgres')"), `${app.name} workspace switches to PostgreSQL when configured`);
    assert.ok(page.includes("fetch('/api/records?id='"), `${app.name} workspace deletes records through the records route`);
    assert.ok(page.includes('browser storage'), `${app.name} workspace labels the local fallback`);
    assert.ok(page.includes(':notes'), `${app.name} workspace keeps notes in storage`);
    assert.ok(page.includes('saveNotes'), `${app.name} workspace saves notes through the records route`);
    assert.ok(page.includes('loading storage'), `${app.name} workspace shows a loading storage state`);
    assert.ok(page.includes('p-3 sm:p-6'), `${app.name} page adapts its padding to narrow preview frames`);
    assert.ok(page.includes('sm:grid-cols-3'), `${app.name} page stacks its three-column grids on narrow frames`);
    assert.ok(page.includes('sm:flex-row'), `${app.name} page stacks rows on narrow frames`);
    if (spec.archetype === 'workspace') {
      assert.ok(page.includes('onBlur={() => { void saveNotes(notes); }}'), `${app.name} workspace saves notes when the editor loses focus`);
    }
    if (spec.archetype === 'portal') {
      assert.ok(page.includes('reference ID'), `${app.name} portal uses reference ID wording for its record ID`);
      assert.ok(page.includes('Reference: {record.id}'), `${app.name} portal shows the submission reference it promises`);
    }
    if (spec.archetype === 'dashboard') {
      assert.ok(page.includes('sm:grid-cols-4'), `${app.name} dashboard table gets four columns on wide frames`);
      assert.ok(page.includes('sm:hidden'), `${app.name} dashboard rows show field labels on narrow frames`);
    }
    if (spec.archetype === 'showcase') {
      assert.ok(page.includes('if (resetTick > 0) setPicked([]);'), `${app.name} showcase clears its local selection on reset`);
    }
    assert.ok(page.includes('isPreviewSurface'), `${app.name} preview detects the sandbox frame`);
    assert.ok(page.includes("window.origin === 'null'"), `${app.name} preview detects the opaque sandbox origin`);
    assert.ok(page.includes('previewFallback'), `${app.name} preview has a local fallback`);
    assert.ok(page.includes('Preview mode:'), `${app.name} preview fallback marks local results`);
    assert.ok(providers.includes('https://api.openai.com/v1/chat/completions'));
    assert.ok(providers.includes('https://api.stripe.com/v1/customers'));
    for (const endpoint of [
      'api.twilio.com/2010-04-01/Accounts/',
      '.zendesk.com/api/v2/users/me.json',
      'quickbooks.api.intuit.com/v3/company/',
      'api.cloudinary.com/v1_1/',
      '-dsn.algolia.net/1/indexes',
      'api.cal.com/v2/me',
      'us.posthog.com/api/projects/',
      '.supabase.co/rest/v1/',
    ]) {
      assert.ok(providers.includes(endpoint), `${app.name} provider key check calls ${endpoint}`);
    }
    for (const endpoint of [
      'https://api.openai.com/v1/chat/completions',
      'https://api.anthropic.com/v1/messages',
      'https://api.stripe.com/v1/customers',
      'https://api.resend.com/emails',
      'https://slack.com/api/chat.postMessage',
      'https://api.notion.com/v1/pages',
      'https://api.airtable.com/v0/meta/bases',
      'https://maps.googleapis.com/maps/api/geocode/json',
      'https://api.github.com/user/repos',
      '/admin/api/2026-10/customers.json',
      '/Messages.json',
      'https://api.hubapi.com/crm/v3/objects/companies',
      '.zendesk.com/api/v2/tickets.json',
      '/customer?minorversion=70',
      'https://identity.xero.com/connect/token',
      'https://api.openweathermap.org/data/2.5/weather',
      'https://api.tavily.com/search',
      'https://api.deepgram.com/v1/speak',
      'https://api.elevenlabs.io/v1/text-to-speech/',
      'https://api.cal.com/v2/event-types',
      'https://discord.com/api/v10/users/@me/guilds',
      '/image/upload',
      '-dsn.algolia.net/1/indexes/',
      'https://us.posthog.com/api/projects/',
      'https://api.linear.app/graphql',
      'https://api.vercel.com/v13/deployments',
      '/storage/v1/object/',
      '.api.mailchimp.com/3.0/templates',
    ]) {
      assert.ok(providers.includes(endpoint), `${app.name} main action calls ${endpoint}`);
    }

    for (const integration of app.integrations) {
      assert.ok(route.includes(`process.env.${integration.envVar}`), `${app.name} status route reads ${integration.envVar}`);
      assert.ok(actionsRoute.includes(`process.env.${integration.envVar}`), `${app.name} action route reads ${integration.envVar}`);
      assert.ok(page.includes(integration.envVar), `${app.name} page shows ${integration.envVar}`);
      assert.ok(envExample.includes(integration.envVar), `${app.name} env example lists ${integration.envVar}`);
    }

    const project = createBuildProject({
      id: `proj-test-${app.id}`,
      name: app.name,
      prompt: app.prompt,
      projectType: app.projectType,
      profile: 'quick',
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      agentsCatalog: INITIAL_AGENTS,
      generatedFiles: files,
    });
    alignFoundingTasks(project, app, spec);
    const filePaths = new Set(files.map((file) => file.path));
    assert.ok(project.tasks.length > 0, `${app.name} has build tasks`);
    for (const task of project.tasks) {
      assert.ok(task.targetFiles.length > 0, `${app.name} task ${task.id} has a real target`);
      for (const target of task.targetFiles) {
        assert.ok(filePaths.has(target), `${app.name} task ${task.id} targets existing file ${target}`);
      }
      assert.equal(task.status, 'planned', `${app.name} task ${task.id} is planned, not completed`);
      assert.equal(task.durationMs, 0, `${app.name} task ${task.id} has no invented duration`);
      assert.equal(task.outputSummary, undefined, `${app.name} task ${task.id} has no canned summary`);
      assert.equal('acceptancePassed' in task, false, `${app.name} task ${task.id} has no acceptance flag`);
    }
    assert.equal(
      project.tasks.some((task) => task.targetFiles.includes('src/lib/auth/guard.ts')),
      false,
      `${app.name} task graph has no removed scaffold targets`
    );

    const preview = compilePreviewApp({
      name: app.name,
      files: files.map((file) => ({ path: file.path, content: file.content })),
    });
    assert.equal(preview.ok, true, `${app.name} page compiles in the preview builder`);
    if (preview.ok) {
      assert.deepEqual(preview.app.styleGaps, [], `${app.name} preview has no missing styles`);
      assert.deepEqual(preview.app.runtimeClassNames, [], `${app.name} preview uses literal class names`);
    }
    pages.add(page);
  }
  assert.equal(pages.size, 100, 'all 100 app pages are different');
  assert.ok(archetypes.size >= 10, 'the catalog uses all ten working app layouts');
});

test('generated main action routes use subscriber keys on the server and never return them', async () => {
  const originalFetch = globalThis.fetch;
  const envBackup = new Map<string, string | undefined>();
  const setEnv = (name: string, value: string): void => {
    if (!envBackup.has(name)) envBackup.set(name, process.env[name]);
    process.env[name] = value;
  };
  const calls: Array<{ url: string; authorization: string | null; apiKey: string | null; body: string }> = [];
  const jsonResponse = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      authorization: headers.get('authorization'),
      apiKey: headers.get('apikey'),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    if (url === 'https://api.stripe.com/v1/customers') return jsonResponse({ id: 'cus_action_test' });
    if (url === 'https://api.resend.com/emails') return jsonResponse({ id: 'email_action_test' });
    if (url.endsWith('.supabase.co/storage/v1/bucket')) return jsonResponse({ name: 'founding-100' });
    if (url.includes('.supabase.co/storage/v1/object/founding-100/')) {
      return jsonResponse({ Key: 'founding-100/saved.json' });
    }
    if (url === 'https://api.openai.com/v1/chat/completions') {
      return jsonResponse({ choices: [{ message: { content: 'Mocked OpenAI draft for the studio item.' } }] });
    }
    return jsonResponse({ object: 'ok' });
  }) as typeof fetch;

  try {
    const invoiceApp = FOUNDING_APPS[0];
    const invoiceKeys = keysFor(invoiceApp);
    for (const [name, value] of Object.entries(invoiceKeys)) setEnv(name, value);
    const invoiceRoute = await loadGeneratedActionsRoute(invoiceApp);
    let invoiceResponse: Response;
    try {
      invoiceResponse = await invoiceRoute.post(
        new Request('http://localhost/api/actions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'create', title: 'Server action invoice', detail: 'Net 30', value: '$250' }),
        })
      );
    } finally {
      invoiceRoute.cleanup();
    }
    assert.equal(invoiceResponse.status, 200);
    const invoiceText = await invoiceResponse.text();
    for (const value of Object.values(invoiceKeys)) {
      assert.equal(invoiceText.includes(value), false, 'the action response never returns a key');
    }
    const invoiceBody = JSON.parse(invoiceText) as {
      ok?: boolean;
      record?: { title?: string; status?: string };
      notice?: string;
    };
    assert.equal(invoiceBody.ok, true);
    assert.equal(invoiceBody.record?.title, 'Server action invoice');
    assert.equal(invoiceBody.record?.status, 'Draft');
    assert.match(invoiceBody.notice ?? '', /Stripe: connected/);
    assert.match(invoiceBody.notice ?? '', /Resend: connected/);
    const stripeCall = calls.find((call) => call.url === 'https://api.stripe.com/v1/customers');
    assert.ok(stripeCall, 'the main action calls Stripe on the server');
    assert.equal(stripeCall?.authorization, `Bearer ${invoiceKeys.STRIPE_SECRET_KEY}`);
    assert.ok((stripeCall?.body ?? '').includes('Server+action+invoice'));
    assert.match(invoiceBody.notice ?? '', /Resend sent email email_action_test/);
    const resendCall = calls.find((call) => call.url === 'https://api.resend.com/emails');
    assert.ok(resendCall, 'the main action sends email with the Resend key');
    assert.equal(resendCall?.authorization, `Bearer ${invoiceKeys.RESEND_API_KEY}`);
    assert.ok((resendCall?.body ?? '').includes('delivered@resend.dev'));
    assert.ok((resendCall?.body ?? '').includes('Server action invoice'));

    calls.length = 0;
    const studioApp = FOUNDING_APPS.find(
      (app) =>
        foundingSpecFor(app.id)?.archetype === 'studio' &&
        app.integrations.some((integration) => integration.envVar === 'OPENAI_API_KEY')
    );
    assert.ok(studioApp, 'a studio app uses OpenAI');
    const studioKeys = keysFor(studioApp);
    for (const [name, value] of Object.entries(studioKeys)) setEnv(name, value);
    const studioRoute = await loadGeneratedActionsRoute(studioApp);
    let studioResponse: Response;
    try {
      studioResponse = await studioRoute.post(
        new Request('http://localhost/api/actions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'generate',
            brief: 'Spring launch email',
            tone: 'warm',
            format: 'email',
            sourceTitle: 'Homepage',
            sourceDetail: 'New feature',
          }),
        })
      );
    } finally {
      studioRoute.cleanup();
    }
    assert.equal(studioResponse.status, 200);
    const studioText = await studioResponse.text();
    for (const value of Object.values(studioKeys)) {
      assert.equal(studioText.includes(value), false, 'the draft response never returns a key');
    }
    const studioBody = JSON.parse(studioText) as { ok?: boolean; output?: string[]; notice?: string };
    assert.equal(studioBody.ok, true);
    assert.ok(studioBody.output?.some((line) => line.includes('Mocked OpenAI draft')));
    assert.match(studioBody.notice ?? '', /OpenAI: connected/);
    const openAiCall = calls.find((call) => call.url === 'https://api.openai.com/v1/chat/completions');
    assert.ok(openAiCall, 'the studio main action calls OpenAI on the server');
    assert.equal(openAiCall?.authorization, `Bearer ${studioKeys.OPENAI_API_KEY}`);
    assert.ok((openAiCall?.body ?? '').includes('Spring launch email'));

    calls.length = 0;
    const supabaseApp = FOUNDING_APPS.find((app) => app.id === 'coloraccess-auditor');
    assert.ok(supabaseApp, 'a catalog app uses Supabase alone');
    const supabasePayload = Buffer.from(
      JSON.stringify({
        role: 'service_role',
        ref: 'projtestref',
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString('base64url');
    const supabaseKey = `header.${supabasePayload}.signature`;
    setEnv('SUPABASE_SERVICE_ROLE_KEY', supabaseKey);
    const supabaseRoute = await loadGeneratedActionsRoute(supabaseApp);
    let supabaseResponse: Response;
    try {
      supabaseResponse = await supabaseRoute.post(
        new Request('http://localhost/api/actions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'create',
            title: 'Supabase action check',
            detail: 'Contrast 4.5:1',
            value: '4.5:1',
          }),
        })
      );
    } finally {
      supabaseRoute.cleanup();
    }
    assert.equal(supabaseResponse.status, 200);
    const supabaseText = await supabaseResponse.text();
    assert.equal(supabaseText.includes(supabaseKey), false);
    const supabaseBody = JSON.parse(supabaseText) as { ok?: boolean; notice?: string };
    assert.equal(supabaseBody.ok, true);
    assert.match(supabaseBody.notice ?? '', /Supabase: connected/);
    assert.match(supabaseBody.notice ?? '', /stored this record at founding-100/);
    const supabaseBucketCall = calls.find((call) =>
      call.url === 'https://projtestref.supabase.co/storage/v1/bucket'
    );
    assert.ok(supabaseBucketCall, 'the main action prepares a Supabase Storage bucket');
    assert.equal(supabaseBucketCall?.apiKey, supabaseKey);
    const supabaseCall = calls.find((call) =>
      call.url.startsWith('https://projtestref.supabase.co/storage/v1/object/founding-100/')
    );
    assert.ok(supabaseCall, 'the main action stores the record in Supabase Storage');
    assert.equal(supabaseCall?.apiKey, supabaseKey);

    calls.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, authorization: null, apiKey: null, body: '' });
      return jsonResponse({ error: { message: 'Invalid API Key' } }, 401);
    }) as typeof fetch;
    const rejectedRoute = await loadGeneratedActionsRoute(invoiceApp);
    let rejectedResponse: Response;
    try {
      rejectedResponse = await rejectedRoute.post(
        new Request('http://localhost/api/actions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'create', title: 'Rejected key invoice' }),
        })
      );
    } finally {
      rejectedRoute.cleanup();
    }
    assert.equal(rejectedResponse.status, 502);
    const rejectedText = await rejectedResponse.text();
    for (const value of Object.values(invoiceKeys)) {
      assert.equal(rejectedText.includes(value), false);
    }
    const rejectedBody = JSON.parse(rejectedText) as { ok?: boolean; error?: string; record?: unknown };
    assert.equal(rejectedBody.ok, false);
    assert.equal(rejectedBody.record, undefined, 'a rejected key does not save a record');
    assert.match(rejectedBody.error ?? '', /could not use your saved keys/);
    assert.match(rejectedBody.error ?? '', /Stripe/);
    assert.ok(calls.some((call) => call.url === 'https://api.stripe.com/v1/customers'));

    const missingApp = FOUNDING_APPS.find((app) => app.id === 'receiptsorter');
    assert.ok(missingApp);
    for (const integration of missingApp.integrations) {
      if (!envBackup.has(integration.envVar)) envBackup.set(integration.envVar, process.env[integration.envVar]);
      delete process.env[integration.envVar];
    }
    calls.length = 0;
    const missingRoute = await loadGeneratedActionsRoute(missingApp);
    let missingResponse: Response;
    try {
      missingResponse = await missingRoute.post(
        new Request('http://localhost/api/actions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'create', title: 'No key receipt' }),
        })
      );
    } finally {
      missingRoute.cleanup();
    }
    assert.equal(missingResponse.status, 412);
    assert.match(await missingResponse.text(), /Add your saved keys/);
    assert.equal(calls.length, 0, 'a missing key stops the main action before it calls a provider');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of envBackup) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('the main action makes every integration key do real provider work on the server', async () => {
  const app = FOUNDING_APPS[0];
  const providerFile = buildFoundingProjectFiles(app).find(
    (file) => file.path === 'src/lib/integrations/providers.ts'
  );
  assert.ok(providerFile, 'the generated app has a provider helper file');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'founding-provider-work-'));
  const providerPath = path.join(dir, 'providers.ts');
  fs.writeFileSync(providerPath, providerFile.content);

  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const json = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const audio = (): Response => new Response(new Uint8Array([1, 2, 3, 4]).buffer);
  const supabasePayload = Buffer.from(
    JSON.stringify({
      role: 'service_role',
      ref: 'projtestref',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url');
  const keys: Record<string, string> = {
    OPENAI_API_KEY: 'test-openai-key',
    ANTHROPIC_API_KEY: 'test-anthropic-key',
    STRIPE_SECRET_KEY: 'test-stripe-key',
    RESEND_API_KEY: 'test-resend-key',
    SLACK_BOT_TOKEN: 'test-slack-token',
    NOTION_API_KEY: 'test-notion-key',
    AIRTABLE_API_KEY: 'test-airtable-key',
    GOOGLE_MAPS_API_KEY: 'test-google-maps-key',
    GITHUB_TOKEN: 'test-github-token',
    SHOPIFY_ACCESS_TOKEN: 'test-shopify-token',
    SHOPIFY_STORE_DOMAIN: 'demo-store.myshopify.com',
    TWILIO_ACCOUNT_SID: 'ACtesttwilioaccount',
    TWILIO_AUTH_TOKEN: 'test-twilio-token',
    TWILIO_FROM_NUMBER: '+15550001111',
    TWILIO_TO_NUMBER: '+15550002222',
    HUBSPOT_API_KEY: 'test-hubspot-key',
    ZENDESK_SUBDOMAIN: 'demo-support',
    ZENDESK_EMAIL: 'agent@example.com',
    ZENDESK_API_KEY: 'test-zendesk-token',
    QUICKBOOKS_REALM_ID: '123456789',
    QUICKBOOKS_ACCESS_TOKEN: 'test-quickbooks-token',
    XERO_CLIENT_ID: 'test-xero-client-id',
    XERO_CLIENT_SECRET: 'test-xero-client-secret',
    OPENWEATHER_API_KEY: 'test-openweather-key',
    TAVILY_API_KEY: 'test-tavily-key',
    DEEPGRAM_API_KEY: 'test-deepgram-key',
    ELEVENLABS_API_KEY: 'test-elevenlabs-key',
    CAL_COM_API_KEY: 'test-cal-com-key',
    DISCORD_BOT_TOKEN: 'test-discord-token',
    CLOUDINARY_CLOUD_NAME: 'demo-cloud',
    CLOUDINARY_API_KEY: '1234567890',
    CLOUDINARY_API_SECRET: 'test-cloudinary-secret',
    ALGOLIA_APPLICATION_ID: 'APPID123',
    ALGOLIA_ADMIN_KEY: 'test-algolia-admin-key',
    POSTHOG_API_KEY: 'test-posthog-key',
    LINEAR_API_KEY: 'test-linear-key',
    VERCEL_TOKEN: 'test-vercel-token',
    SUPABASE_SERVICE_ROLE_KEY: `header.${supabasePayload}.signature`,
    MAILCHIMP_API_KEY: 'abc123-us21',
  };
  const context = {
    appName: app.name,
    action: `${app.name}: Add invoice`,
    brief: 'Spring launch',
    tone: 'warm',
    format: 'email',
    sourceTitle: 'Homepage',
    sourceDetail: 'New plan',
    title: 'Acme invoice',
    detail: 'Net 30 for Acme acme@example.com',
    value: '$250',
    labels: { title: 'Client', detail: 'Description', value: 'Amount' } as {
      brief?: string;
      tone?: string;
      format?: string;
      title?: string;
      detail?: string;
      value?: string;
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, method, body });
    if (url === 'https://api.openai.com/v1/chat/completions') {
      return json({ choices: [{ message: { content: 'OpenAI provider work draft.' } }] });
    }
    if (url === 'https://api.anthropic.com/v1/messages') {
      return json({ content: [{ type: 'text', text: 'Anthropic provider work draft.' }] });
    }
    if (url === 'https://api.stripe.com/v1/customers') return json({ id: 'cus_work' });
    if (url === 'https://api.resend.com/emails') return json({ id: 'email_work' });
    if (url.startsWith('https://slack.com/api/conversations.list')) {
      return json({ ok: true, channels: [{ id: 'C123', name: 'general', is_member: true }] });
    }
    if (url === 'https://slack.com/api/chat.postMessage') {
      return json({ ok: true, ts: '1700.1', channel: 'C123' });
    }
    if (url === 'https://api.notion.com/v1/search') return json({ results: [{ id: 'page-parent' }] });
    if (url === 'https://api.notion.com/v1/pages') {
      return json({ id: 'page-new', url: 'https://www.notion.so/page-new' });
    }
    if (url.startsWith('https://api.airtable.com/v0/meta/bases?')) {
      return json({ bases: [{ id: 'appBase', name: 'Base' }] });
    }
    if (url === 'https://api.airtable.com/v0/meta/bases/appBase/tables') {
      return json({
        tables: [{ id: 'tblTasks', name: 'Tasks', primaryFieldId: 'fldName', fields: [{ id: 'fldName', name: 'Name' }] }],
      });
    }
    if (url === 'https://api.airtable.com/v0/appBase/tblTasks') return json({ id: 'recAir' });
    if (url.startsWith('https://maps.googleapis.com/maps/api/geocode/json')) {
      return json({ status: 'OK', results: [{ formatted_address: 'London, UK' }] });
    }
    if (url.startsWith('https://api.github.com/user/repos')) {
      return json([{ full_name: 'octo/demo' }]);
    }
    if (url === 'https://api.github.com/repos/octo/demo/issues') {
      return json({ number: 7, html_url: 'https://github.com/octo/demo/issues/7' });
    }
    if (url === 'https://demo-store.myshopify.com/admin/api/2026-10/customers.json') {
      return json({ customer: { id: 55 } });
    }
    if (url.startsWith('https://api.twilio.com/2010-04-01/Accounts/')) {
      return json({ sid: 'SM123', status: 'queued' });
    }
    if (url === 'https://api.hubapi.com/crm/v3/objects/contacts') return json({ id: 'contact-1' });
    if (url === 'https://api.hubapi.com/crm/v3/objects/companies') return json({ id: 'company-1' });
    if (url === 'https://demo-support.zendesk.com/api/v2/tickets.json') {
      return json({ ticket: { id: 321, status: 'new' } });
    }
    if (url === 'https://quickbooks.api.intuit.com/v3/company/123456789/customer?minorversion=70') {
      return json({ Customer: { Id: 'QB-9' } });
    }
    if (url === 'https://identity.xero.com/connect/token') return json({ access_token: 'xero-access' });
    if (url === 'https://api.xero.com/connections') {
      return json([{ tenantId: 'tenant-1', tenantName: 'Demo Org' }]);
    }
    if (url === 'https://api.xero.com/api.xro/2.0/Contacts') {
      return json({ Contacts: [{ ContactID: 'xero-contact-1' }] });
    }
    if (url.startsWith('https://api.openweathermap.org/data/2.5/weather')) {
      return json({ name: 'London', weather: [{ description: 'light rain' }], main: { temp: 12 } });
    }
    if (url === 'https://api.tavily.com/search') {
      return json({ results: [{ title: 'Tavily result', url: 'https://example.com' }] });
    }
    if (url.startsWith('https://api.deepgram.com/v1/speak')) return audio();
    if (url.startsWith('https://api.elevenlabs.io/v1/text-to-speech/')) return audio();
    if (url === 'https://api.cal.com/v2/event-types') {
      return json({ status: 'success', data: [{ id: 42, title: 'Intro call' }] });
    }
    if (url.startsWith('https://api.cal.com/v2/slots')) {
      return json({ status: 'success', data: { '2026-12-25': [{ start: '2026-12-25T09:00:00.000Z' }] } });
    }
    if (url === 'https://discord.com/api/v10/users/@me/guilds') {
      return json([{ id: 'guild-1', name: 'Demo' }]);
    }
    if (url === 'https://discord.com/api/v10/guilds/guild-1/channels') {
      return json([{ id: 'chan-1', name: 'general', type: 0 }]);
    }
    if (url === 'https://discord.com/api/v10/channels/chan-1/messages') {
      return json({ id: 'discord-msg-1' });
    }
    if (url === 'https://api.cloudinary.com/v1_1/demo-cloud/image/upload') {
      return json({
        public_id: 'founding-100/invoicepilot/abc',
        secure_url: 'https://res.cloudinary.com/demo-cloud/image/upload/abc.svg',
      });
    }
    if (url.startsWith('https://appid123-dsn.algolia.net/1/indexes/founding_invoicepilot/')) {
      return json({ objectID: 'rec-1', taskID: 1 });
    }
    if (url === 'https://us.posthog.com/api/projects/') {
      return json({ results: [{ id: 99, name: 'Default project' }] });
    }
    if (url === 'https://us.posthog.com/api/projects/99/annotations/') return json({ id: 77 });
    if (url === 'https://api.linear.app/graphql') {
      const parsed = JSON.parse(body) as { query?: string };
      if ((parsed.query ?? '').includes('teams')) {
        return json({ data: { teams: { nodes: [{ id: 'team-1', name: 'Core', key: 'CORE' }] } } });
      }
      return json({
        data: { issueCreate: { success: true, issue: { id: 'issue-1', identifier: 'CORE-12', url: 'https://linear.app/issue' } } },
      });
    }
    if (url === 'https://api.vercel.com/v13/deployments') {
      return json({ id: 'dpl_1', url: 'demo.vercel.app' });
    }
    if (url === 'https://projtestref.supabase.co/storage/v1/bucket') {
      return json({ name: 'founding-100' });
    }
    if (url.startsWith('https://projtestref.supabase.co/storage/v1/object/founding-100/')) {
      return json({ Key: 'founding-100/invoicepilot/rec.json' });
    }
    if (url === 'https://us21.api.mailchimp.com/3.0/templates') return json({ id: 88 });
    return json({ error: 'unexpected URL ' + url }, 500);
  }) as typeof fetch;

  const expected: Array<{ env: string; endpoint: string; detail: string; method?: string }> = [
    { env: 'OPENAI_API_KEY', endpoint: 'https://api.openai.com/v1/chat/completions', detail: 'OpenAI wrote: OpenAI provider work draft.', method: 'POST' },
    { env: 'ANTHROPIC_API_KEY', endpoint: 'https://api.anthropic.com/v1/messages', detail: 'Anthropic wrote: Anthropic provider work draft.', method: 'POST' },
    { env: 'STRIPE_SECRET_KEY', endpoint: 'https://api.stripe.com/v1/customers', detail: 'Stripe customer cus_work created', method: 'POST' },
    { env: 'RESEND_API_KEY', endpoint: 'https://api.resend.com/emails', detail: 'Resend sent email email_work to acme@example.com', method: 'POST' },
    { env: 'SLACK_BOT_TOKEN', endpoint: 'https://slack.com/api/chat.postMessage', detail: 'Slack posted the update in #general', method: 'POST' },
    { env: 'NOTION_API_KEY', endpoint: 'https://api.notion.com/v1/pages', detail: 'Notion created page page-new', method: 'POST' },
    { env: 'AIRTABLE_API_KEY', endpoint: 'https://api.airtable.com/v0/appBase/tblTasks', detail: 'Airtable created record recAir in Tasks', method: 'POST' },
    { env: 'GOOGLE_MAPS_API_KEY', endpoint: 'https://maps.googleapis.com/maps/api/geocode/json', detail: 'Google Maps found London, UK' },
    { env: 'GITHUB_TOKEN', endpoint: 'https://api.github.com/repos/octo/demo/issues', detail: 'GitHub created issue #7 in octo/demo', method: 'POST' },
    { env: 'SHOPIFY_ACCESS_TOKEN', endpoint: 'https://demo-store.myshopify.com/admin/api/2026-10/customers.json', detail: 'Shopify created customer 55 in demo-store.myshopify.com', method: 'POST' },
    { env: 'TWILIO_AUTH_TOKEN', endpoint: '/2010-04-01/Accounts/ACtesttwilioaccount/Messages.json', detail: 'Twilio sent SMS SM123 to +15550002222 (queued)', method: 'POST' },
    { env: 'HUBSPOT_API_KEY', endpoint: 'https://api.hubapi.com/crm/v3/objects/contacts', detail: 'HubSpot created contact record contact-1', method: 'POST' },
    { env: 'ZENDESK_API_KEY', endpoint: 'https://demo-support.zendesk.com/api/v2/tickets.json', detail: 'Zendesk created ticket #321', method: 'POST' },
    { env: 'QUICKBOOKS_ACCESS_TOKEN', endpoint: 'https://quickbooks.api.intuit.com/v3/company/123456789/customer?minorversion=70', detail: 'QuickBooks created customer QB-9', method: 'POST' },
    { env: 'XERO_CLIENT_ID', endpoint: 'https://api.xero.com/api.xro/2.0/Contacts', detail: 'Xero created contact xero-contact-1', method: 'POST' },
    { env: 'OPENWEATHER_API_KEY', endpoint: 'https://api.openweathermap.org/data/2.5/weather', detail: 'OpenWeather reports light rain, 12 C for London' },
    { env: 'TAVILY_API_KEY', endpoint: 'https://api.tavily.com/search', detail: 'Tavily found 1 results; top result: Tavily result', method: 'POST' },
    { env: 'DEEPGRAM_API_KEY', endpoint: 'https://api.deepgram.com/v1/speak', detail: 'Deepgram generated a 4-byte speech clip', method: 'POST' },
    { env: 'ELEVENLABS_API_KEY', endpoint: 'https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM', detail: 'ElevenLabs generated a 4-byte voice clip', method: 'POST' },
    { env: 'CAL_COM_API_KEY', endpoint: 'https://api.cal.com/v2/slots?', detail: 'Cal.com found the next available slot at 2026-12-25T09:00:00.000Z' },
    { env: 'DISCORD_BOT_TOKEN', endpoint: 'https://discord.com/api/v10/channels/chan-1/messages', detail: 'Discord posted message discord-msg-1 in #general', method: 'POST' },
    { env: 'CLOUDINARY_API_SECRET', endpoint: 'https://api.cloudinary.com/v1_1/demo-cloud/image/upload', detail: 'Cloudinary uploaded image founding-100/invoicepilot/abc', method: 'POST' },
    { env: 'ALGOLIA_ADMIN_KEY', endpoint: '-dsn.algolia.net/1/indexes/founding_invoicepilot/rec-', detail: 'Algolia indexed record rec-', method: 'PUT' },
    { env: 'POSTHOG_API_KEY', endpoint: 'https://us.posthog.com/api/projects/99/annotations/', detail: 'PostHog created annotation 77 in project 99', method: 'POST' },
    { env: 'LINEAR_API_KEY', endpoint: 'https://api.linear.app/graphql', detail: 'Linear created issue CORE-12', method: 'POST' },
    { env: 'VERCEL_TOKEN', endpoint: 'https://api.vercel.com/v13/deployments', detail: 'Vercel started deployment dpl_1 at https://demo.vercel.app', method: 'POST' },
    { env: 'SUPABASE_SERVICE_ROLE_KEY', endpoint: 'https://projtestref.supabase.co/storage/v1/object/founding-100/', detail: 'Supabase stored this record at founding-100/invoicepilot/rec-', method: 'POST' },
    { env: 'MAILCHIMP_API_KEY', endpoint: 'https://us21.api.mailchimp.com/3.0/templates', detail: 'Mailchimp created newsletter template 88', method: 'POST' },
  ];

  try {
    const loaded = (await import(pathToFileURL(providerPath).href)) as {
      runProviderAction: (
        envVar: string,
        value: string,
        keys: Readonly<Record<string, string>>,
        providerContext: typeof context
      ) => Promise<{ ok: boolean; status: string; detail: string; output?: string }>;
    };
    for (const item of expected) {
      calls.length = 0;
      const outcome = await loaded.runProviderAction(item.env, keys[item.env], keys, context);
      assert.equal(outcome.ok, true, `${item.env} real provider work failed: ${outcome.detail}`);
      assert.equal(outcome.status, 'connected', `${item.env} reports connected`);
      assert.ok(
        outcome.detail.includes(item.detail),
        `${item.env} detail should include "${item.detail}" but was "${outcome.detail}"`
      );
      assert.equal(outcome.detail.includes(keys[item.env]), false, `${item.env} detail never returns the key`);
      const matching = calls.filter((call) => call.url.includes(item.endpoint));
      assert.ok(matching.length > 0, `${item.env} calls ${item.endpoint}`);
      if (item.method) {
        assert.ok(
          matching.some((call) => call.method === item.method),
          `${item.env} uses ${item.method} for real work`
        );
      }
      if (item.env === 'CAL_COM_API_KEY') {
        assert.ok(calls.some((call) => call.url === 'https://api.cal.com/v2/event-types'));
      }
      if (item.env === 'LINEAR_API_KEY') {
        assert.ok(calls.some((call) => call.body.includes('IssueCreate')));
      }
      if (item.env === 'ANTHROPIC_API_KEY') {
        assert.ok(
          calls.some((call) => call.body.includes('"model":"claude-haiku-4-5-20251001"')),
          'Anthropic uses an active model'
        );
      }
      if (item.env === 'SUPABASE_SERVICE_ROLE_KEY') {
        assert.ok(calls.some((call) => call.url.endsWith('/storage/v1/bucket')));
      }
    }

    const companions = [
      'SHOPIFY_STORE_DOMAIN',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_FROM_NUMBER',
      'TWILIO_TO_NUMBER',
      'ZENDESK_SUBDOMAIN',
      'ZENDESK_EMAIL',
      'QUICKBOOKS_REALM_ID',
      'XERO_CLIENT_SECRET',
      'CLOUDINARY_CLOUD_NAME',
      'CLOUDINARY_API_KEY',
      'ALGOLIA_APPLICATION_ID',
    ];
    for (const envVar of companions) {
      calls.length = 0;
      const outcome = await loaded.runProviderAction(envVar, keys[envVar], keys, context);
      assert.equal(outcome.ok, true, `${envVar} is used by its provider`);
      assert.match(outcome.detail, /^Used with /);
      assert.equal(calls.length, 0, `${envVar} does not repeat its provider request`);
    }

    calls.length = 0;
    const companyOutcome = await loaded.runProviderAction('HUBSPOT_API_KEY', keys.HUBSPOT_API_KEY, keys, {
      ...context,
      detail: 'Lead with no email address',
    });
    assert.equal(companyOutcome.ok, true);
    assert.ok(companyOutcome.detail.includes('HubSpot created company record company-1'));
    assert.ok(calls.some((call) => call.url === 'https://api.hubapi.com/crm/v3/objects/companies'));

    const mainFetch = globalThis.fetch;
    calls.length = 0;
    const mapsOutcome = await loaded.runProviderAction('GOOGLE_MAPS_API_KEY', keys.GOOGLE_MAPS_API_KEY, keys, {
      ...context,
      title: 'Downtown Seattle',
      detail: 'Local note only',
      value: 'Rank 4',
      labels: { title: 'Service area', detail: 'Local note', value: 'Rank' },
    });
    assert.equal(mapsOutcome.ok, true, mapsOutcome.detail);
    assert.equal(calls[0]?.url.includes('address=Downtown%20Seattle'), true, 'Google Maps geocodes the location field, not the note');

    calls.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body: '' });
      if (url.includes('q=Seattle')) {
        return json({ name: 'Seattle', weather: [{ description: 'light rain' }], main: { temp: 12 } });
      }
      return json({ cod: '404', message: 'city not found' }, 404);
    }) as typeof fetch;
    try {
      const weatherOutcome = await loaded.runProviderAction('OPENWEATHER_API_KEY', keys.OPENWEATHER_API_KEY, keys, {
        ...context,
        brief: 'Rainy week in Seattle',
        title: 'Rainy week in Seattle',
        detail: 'Water weekly',
        value: 'Monday',
        labels: { brief: 'Outfit brief', detail: 'Care note', value: 'When' },
      });
      assert.equal(weatherOutcome.ok, true, weatherOutcome.detail);
      assert.ok(weatherOutcome.detail.includes('for Seattle'));
      assert.ok(calls.some((call) => call.url.includes('q=Seattle')), 'OpenWeather extracts the city from the item');
      assert.equal(calls.some((call) => call.url.includes('q=London')), false, 'OpenWeather does not silently query London');

      calls.length = 0;
      const missingCity = await loaded.runProviderAction('OPENWEATHER_API_KEY', keys.OPENWEATHER_API_KEY, keys, {
        ...context,
        brief: '',
        tone: '',
        format: '',
        title: 'Monstera plant',
        detail: 'Water weekly',
        value: 'Monday',
        labels: { title: 'Plant', detail: 'Care note', value: 'When' },
      });
      assert.equal(missingCity.ok, false);
      assert.match(missingCity.detail, /could not find a city/);
      assert.equal(calls.some((call) => call.url.includes('q=London')), false);
    } finally {
      globalThis.fetch = mainFetch;
    }

    calls.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body });
      if (body.includes('"to":["acme@example.com"]')) {
        return json(
          {
            statusCode: 403,
            name: 'validation_error',
            message: 'You can only send testing emails to your own email address. Verify a domain first.',
          },
          403
        );
      }
      if (body.includes('"to":["delivered@resend.dev"]')) return json({ id: 'email_fallback' });
      return json({ error: 'unexpected body' }, 500);
    }) as typeof fetch;
    try {
      const resendFallback = await loaded.runProviderAction('RESEND_API_KEY', keys.RESEND_API_KEY, keys, context);
      assert.equal(resendFallback.ok, true, resendFallback.detail);
      assert.ok(resendFallback.detail.includes('email_fallback'));
      assert.ok(resendFallback.detail.includes('delivered@resend.dev'));
      assert.ok(resendFallback.detail.includes('test inbox'));
      assert.equal(calls.length, 2, 'Resend retries once in the test inbox when the sender domain is not verified');
    } finally {
      globalThis.fetch = mainFetch;
    }

    globalThis.fetch = (async () => json({ ok: false, error: 'invalid_auth' })) as typeof fetch;
    const slackFailure = await loaded.runProviderAction('SLACK_BOT_TOKEN', keys.SLACK_BOT_TOKEN, keys, context);
    assert.equal(slackFailure.ok, false);
    assert.equal(slackFailure.status, 'rejected');
    assert.match(slackFailure.detail, /Slack did not complete/);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the generated records route uses PostgreSQL when DATABASE_URL is set and falls back to browser storage when it is not', async () => {
  const app = FOUNDING_APPS[0];
  const spec = foundingSpecFor(app.id);
  assert.ok(spec);
  const route = await loadGeneratedRecordsRoute(app);
  type FakeStore = { rows: Array<Record<string, unknown>>; nextId: number; fail: boolean; notes: string | null };
  const storeRef = globalThis as unknown as { __foundingRecordStore?: FakeStore };
  if (!storeRef.__foundingRecordStore) {
    storeRef.__foundingRecordStore = { rows: [], nextId: 1, fail: false, notes: null };
  }
  const resetStore = (): void => {
    const store = storeRef.__foundingRecordStore;
    if (!store) return;
    store.rows = [];
    store.nextId = 1;
    store.fail = false;
    store.notes = null;
  };
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const jsonRequest = (method: string, url: string, body: unknown): Request =>
    new Request(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    delete process.env.DATABASE_URL;
    const browserGet = await route.get();
    assert.equal(browserGet.status, 200);
    const browserBody = (await browserGet.json()) as {
      configured?: boolean;
      storage?: string;
      records?: unknown[];
    };
    assert.equal(browserBody.configured, false, 'the route reports browser fallback without DATABASE_URL');
    assert.equal(browserBody.storage, 'browser');
    assert.deepEqual(browserBody.records, []);
    const browserPost = await route.post(
      jsonRequest('POST', 'http://localhost/api/records', { title: 'Local record' })
    );
    assert.equal(browserPost.status, 503);
    assert.match(JSON.stringify(await browserPost.json()), /DATABASE_URL is not configured/);
    const browserPatch = await route.patch(
      jsonRequest('PATCH', 'http://localhost/api/records', { id: 'local-1', status: spec.statuses[1] })
    );
    assert.equal(browserPatch.status, 503);
    assert.equal((await route.del(new Request('http://localhost/api/records?id=local-1', { method: 'DELETE' }))).status, 503);
    assert.equal((await route.put()).status, 503);

    resetStore();
    process.env.DATABASE_URL = 'postgres://founding:test@localhost:5432/founding_records_test';
    const emptyGet = await route.get();
    assert.equal(emptyGet.status, 200);
    const emptyBody = (await emptyGet.json()) as {
      configured?: boolean;
      storage?: string;
      records?: unknown[];
      notes?: string;
    };
    assert.equal(emptyBody.configured, true);
    assert.equal(emptyBody.storage, 'postgres');
    assert.deepEqual(emptyBody.records, []);
    assert.equal(emptyBody.notes, app.summary);

    const created = await route.post(
      jsonRequest('POST', 'http://localhost/api/records', {
        id: 'rec-postgres-1',
        title: 'Stored in PostgreSQL',
        detail: 'Net 30 for Acme',
        value: '$250',
        status: spec.statuses[0],
        createdAt: '2026-12-24T10:00:00.000Z',
      })
    );
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as {
      record?: { id?: string; title?: string; detail?: string; value?: string; status?: string };
    };
    assert.equal(createdBody.record?.id, 'rec-postgres-1');
    assert.equal(createdBody.record?.title, 'Stored in PostgreSQL');
    assert.equal(createdBody.record?.status, spec.statuses[0]);
    const secondCreated = await route.post(
      jsonRequest('POST', 'http://localhost/api/records', {
        title: 'Second PostgreSQL record',
        detail: 'Saved through the records route',
      })
    );
    assert.equal(secondCreated.status, 201);
    const secondBody = (await secondCreated.json()) as { record?: { id?: string; status?: string; value?: string } };
    assert.match(secondBody.record?.id ?? '', /^rec-/);
    assert.equal(secondBody.record?.status, spec.statuses[0]);
    assert.equal(secondBody.record?.value, spec.statuses[0]);

    const listed = await route.get();
    const listedBody = (await listed.json()) as { records?: Array<{ id: string; title: string }>; notes?: string };
    assert.equal(listedBody.records?.length, 2);
    assert.deepEqual(
      listedBody.records?.map((record) => record.title).sort(),
      ['Second PostgreSQL record', 'Stored in PostgreSQL']
    );
    assert.equal(listedBody.notes, app.summary);

    const savedNotes = await route.patch(
      jsonRequest('PATCH', 'http://localhost/api/records', { notes: 'PostgreSQL workspace notes' })
    );
    assert.equal(savedNotes.status, 200);
    const savedNotesBody = (await savedNotes.json()) as { notes?: string };
    assert.equal(savedNotesBody.notes, 'PostgreSQL workspace notes');
    const notesListed = await route.get();
    const notesListedBody = (await notesListed.json()) as { notes?: string };
    assert.equal(notesListedBody.notes, 'PostgreSQL workspace notes');

    const patched = await route.patch(
      jsonRequest('PATCH', 'http://localhost/api/records', {
        id: 'rec-postgres-1',
        status: spec.statuses[1],
      })
    );
    assert.equal(patched.status, 200);
    const patchedBody = (await patched.json()) as { record?: { id?: string; status?: string } };
    assert.equal(patchedBody.record?.id, 'rec-postgres-1');
    assert.equal(patchedBody.record?.status, spec.statuses[1]);
    const badStatus = await route.patch(
      jsonRequest('PATCH', 'http://localhost/api/records', { id: 'rec-postgres-1', status: 'Not a real status' })
    );
    assert.equal(badStatus.status, 400);
    const missingPatch = await route.patch(
      jsonRequest('PATCH', 'http://localhost/api/records', { id: 'rec-missing', status: spec.statuses[0] })
    );
    assert.equal(missingPatch.status, 404);

    const deleted = await route.del(
      new Request('http://localhost/api/records?id=rec-postgres-1', { method: 'DELETE' })
    );
    assert.equal(deleted.status, 200);
    const deletedBody = (await deleted.json()) as { ok?: boolean; id?: string };
    assert.equal(deletedBody.ok, true);
    assert.equal(deletedBody.id, 'rec-postgres-1');
    const missingDelete = await route.del(
      new Request('http://localhost/api/records?id=rec-postgres-1', { method: 'DELETE' })
    );
    assert.equal(missingDelete.status, 404);
    const afterDelete = await route.get();
    const afterDeleteBody = (await afterDelete.json()) as { records?: Array<{ id: string }> };
    assert.equal(afterDeleteBody.records?.length, 1);

    const reset = await route.put();
    assert.equal(reset.status, 200);
    const resetBody = (await reset.json()) as {
      configured?: boolean;
      records?: Array<{ id: string }>;
      notes?: string;
    };
    assert.equal(resetBody.configured, true);
    assert.deepEqual(
      resetBody.records?.map((record) => record.id),
      [1, 2, 3].map((index) => `${app.id}-sample-${index}`)
    );
    assert.equal(resetBody.notes, app.summary);
    const afterReset = await route.get();
    const afterResetBody = (await afterReset.json()) as { records?: Array<{ id: string }>; notes?: string };
    assert.deepEqual(
      afterResetBody.records?.map((record) => record.id),
      [1, 2, 3].map((index) => `${app.id}-sample-${index}`)
    );
    assert.equal(afterResetBody.notes, app.summary);

    const store = storeRef.__foundingRecordStore;
    assert.ok(store);
    store.fail = true;
    const failedGet = await route.get();
    assert.equal(failedGet.status, 500);
    assert.match(JSON.stringify(await failedGet.json()), /Could not read records from PostgreSQL/);
    const failedPost = await route.post(
      jsonRequest('POST', 'http://localhost/api/records', { title: 'Should fail' })
    );
    assert.equal(failedPost.status, 500);
    const failedNotes = await route.patch(
      jsonRequest('PATCH', 'http://localhost/api/records', { notes: 'Should fail' })
    );
    assert.equal(failedNotes.status, 500);
    assert.match(JSON.stringify(await failedNotes.json()), /workspace notes/);
  } finally {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    route.cleanup();
  }
});

test('GET /api/founding requires a session and lists 100 available apps', async () => {
  const unauthenticated = await readFounding(new Request('http://localhost/api/founding'));
  assert.equal(unauthenticated.status, 401);

  const user = await createTestUser('founding-reader@example.com');
  const response = await readFounding(
    new Request('http://localhost/api/founding', { headers: { cookie: user.cookie } })
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = (await response.json()) as {
    limit?: number;
    claimed?: number;
    remaining?: number;
    claim?: unknown;
    apps?: Array<Record<string, unknown>>;
  };
  assert.equal(body.limit, 100);
  assert.equal(body.claimed, 0);
  assert.equal(body.remaining, 100);
  assert.equal(body.claim, null);
  assert.equal(body.apps?.length, 100);
  assert.ok(
    Array.isArray(body.apps?.[0]?.integrations) && (body.apps[0].integrations as unknown[]).length > 0
  );
  assert.equal('prompt' in (body.apps?.[0] ?? {}), false, 'the catalog read does not ship build prompts');
});

test('POST /api/founding/claim enforces sign-in, write access, and every BYOK key', async () => {
  const app = FOUNDING_APPS[0];
  const unauthenticated = await claimFoundingApp(
    claimRequest({ appId: app.id, keys: keysFor(app) })
  );
  assert.equal(unauthenticated.status, 401);

  const viewer = await createTestUser('founding-viewer@example.com', 'viewer');
  const forbidden = await claimFoundingApp(
    claimRequest({ appId: app.id, keys: keysFor(app) }, viewer.cookie)
  );
  assert.equal(forbidden.status, 403);

  const user = await createTestUser('founding-missing-keys@example.com');
  const unknown = await claimFoundingApp(
    claimRequest({ appId: 'not-a-real-founding-app', keys: {} }, user.cookie)
  );
  assert.equal(unknown.status, 404);
  assert.equal(((await unknown.json()) as { code?: string }).code, 'unknown_app');

  const firstKey = app.integrations[0].envVar;
  const secondKey = app.integrations[1]?.envVar;
  assert.ok(secondKey, 'the first catalog app has two BYOK integrations');
  const partial = await claimFoundingApp(
    claimRequest(
      { appId: app.id, keys: { [firstKey]: 'own-key-not-for-logs' } },
      user.cookie
    )
  );
  assert.equal(partial.status, 400);
  const partialBody = (await partial.json()) as {
    code?: string;
    missingKeys?: string[];
  };
  assert.equal(partialBody.code, 'byok_keys_required');
  assert.deepEqual(partialBody.missingKeys, [secondKey]);

  const savedKey = process.env.FORGEPILOT_APP_SECRETS_KEY;
  try {
    delete process.env.FORGEPILOT_APP_SECRETS_KEY;
    const unconfigured = await claimFoundingApp(
      claimRequest({ appId: app.id, keys: keysFor(app) }, user.cookie)
    );
    assert.equal(unconfigured.status, 503);
    assert.equal(
      ((await unconfigured.json()) as { code?: string }).code,
      'byok_storage_not_configured'
    );
  } finally {
    process.env.FORGEPILOT_APP_SECRETS_KEY = savedKey;
  }

  assert.equal((await listFoundingClaims()).length, 0, 'invalid claims reserve no slot');
});

test('a stale building claim releases its slot and app', async () => {
  const user = await createTestUser('founding-stale@example.com');
  const old = new Date(
    Date.now() - FOUNDING_CLAIM_BUILDING_TTL_MS - 60_000
  ).toISOString();
  await run(
    `INSERT INTO founding_claims
       (slot, app_id, user_id, workspace_id, status, project_id, claimed_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [1, FOUNDING_APPS[0].id, user.id, user.workspaceId, 'building', null, old, null]
  );
  assert.equal((await listFoundingClaims()).length, 1);
  await releaseStaleFoundingClaims();
  assert.equal((await listFoundingClaims()).length, 0);
});

async function installClaimReadyFailure(): Promise<() => Promise<void>> {
  if (await isPostgres()) {
    await run(
      `CREATE OR REPLACE FUNCTION founding_test_block_ready()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.status = 'ready' THEN
           RAISE EXCEPTION 'test failure during claim completion';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`
    );
    await run(
      `CREATE TRIGGER founding_test_block_ready
       BEFORE UPDATE ON founding_claims
       FOR EACH ROW EXECUTE FUNCTION founding_test_block_ready()`
    );
    return async () => {
      await run('DROP TRIGGER IF EXISTS founding_test_block_ready ON founding_claims');
      await run('DROP FUNCTION IF EXISTS founding_test_block_ready()');
    };
  }
  await run(
    `CREATE TRIGGER founding_test_block_ready
     BEFORE UPDATE ON founding_claims
     WHEN NEW.status = 'ready'
     BEGIN
       SELECT RAISE(ABORT, 'test failure during claim completion');
     END`
  );
  return async () => {
    await run('DROP TRIGGER IF EXISTS founding_test_block_ready');
  };
}

async function installKeyInsertFailure(keyName: string): Promise<() => Promise<void>> {
  if (await isPostgres()) {
    await run(
      `CREATE OR REPLACE FUNCTION founding_test_block_key()
       RETURNS trigger AS $$
       BEGIN
         IF NEW.name = '${keyName}' THEN
           RAISE EXCEPTION 'test failure during key save';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`
    );
    await run(
      `CREATE TRIGGER founding_test_block_key
       BEFORE INSERT ON project_app_settings
       FOR EACH ROW EXECUTE FUNCTION founding_test_block_key()`
    );
    return async () => {
      await run('DROP TRIGGER IF EXISTS founding_test_block_key ON project_app_settings');
      await run('DROP FUNCTION IF EXISTS founding_test_block_key()');
    };
  }
  await run(
    `CREATE TRIGGER founding_test_block_key
     BEFORE INSERT ON project_app_settings
     WHEN NEW.name = '${keyName}'
     BEGIN
       SELECT RAISE(ABORT, 'test failure during key save');
     END`
  );
  return async () => {
    await run('DROP TRIGGER IF EXISTS founding_test_block_key');
  };
}

test('a failed Founding 100 claim save rolls back the app, keys, checkpoints and slot', async () => {
  const app = FOUNDING_APPS[0];
  assert.equal(app.integrations.length, 2, 'the test app has two keys to save');
  const assertNothingSaved = async (workspaceId: string) => {
    assert.equal(
      (
        await all<{ slot: number }>('SELECT slot FROM founding_claims WHERE workspace_id = ?', [
          workspaceId,
        ])
      ).length,
      0,
      'the building claim is released'
    );
    assert.equal(
      (
        await all<{ id: string }>('SELECT id FROM projects WHERE workspace_id = ?', [workspaceId])
      ).length,
      0,
      'no project row or deletion stamp is left'
    );
    assert.equal(
      (
        await all<{ name: string }>(
          'SELECT name FROM project_app_settings WHERE workspace_id = ?',
          [workspaceId]
        )
      ).length,
      0,
      'no saved key is left'
    );
    assert.equal(
      (
        await all<{ project_id: string }>(
          'SELECT project_id FROM checkpoint_snapshots WHERE workspace_id = ?',
          [workspaceId]
        )
      ).length,
      0,
      'no checkpoint snapshot is left'
    );
    assert.equal((await readPlatformState(workspaceId)).projects.length, 0);
    assert.equal(
      (await listAudit(workspaceId, 10)).some((entry) => entry.action === 'founding.app_claimed'),
      false,
      'a failed save writes no claim audit row'
    );
  };

  // Failure 1: the claim update fails before any app row is saved.
  const readyUser = await createTestUser('founding-save-fail-ready@example.com');
  let readyResponse: Response;
  {
    const restore = await installClaimReadyFailure();
    const checks = installProviderCheckMock();
    try {
      readyResponse = await claimFoundingApp(
        claimRequest({ appId: app.id, keys: keysFor(app) }, readyUser.cookie)
      );
    } finally {
      checks.restore();
      await restore();
    }
  }
  assert.equal(readyResponse.status, 503);
  const readyBody = (await readyResponse.json()) as { code?: string; error?: string };
  assert.equal(readyBody.code, 'save_failed');
  assert.match(readyBody.error ?? '', /free slot was released/i);
  await assertNothingSaved(readyUser.workspaceId);

  // Failure 2: the second key insert fails after the claim update, project
  // row, checkpoint and first key were written in the same transaction.
  const keyUser = await createTestUser('founding-save-fail-key@example.com');
  let keyResponse: Response;
  {
    const restore = await installKeyInsertFailure(app.integrations[1].envVar);
    const checks = installProviderCheckMock();
    try {
      keyResponse = await claimFoundingApp(
        claimRequest({ appId: app.id, keys: keysFor(app) }, keyUser.cookie)
      );
    } finally {
      checks.restore();
      await restore();
    }
  }
  assert.equal(keyResponse.status, 503);
  assert.equal(((await keyResponse.json()) as { code?: string }).code, 'save_failed');
  await assertNothingSaved(keyUser.workspaceId);
  assert.equal(
    (await listFoundingClaims()).length,
    0,
    'failed saves leave the catalog slot and app free'
  );
});

test('POST /api/founding/claim builds one free app, saves BYOK keys encrypted, and audits it', async () => {
  const app = FOUNDING_APPS[0];
  const user = await createTestUser('founding-winner@example.com');
  const keys = keysFor(app);

  // A fresh workspace has no paid plan and no credits; the free give-away must
  // still build and deliver the app.
  const billingBefore = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM workspace_billing WHERE workspace_id = ?',
    [user.workspaceId]
  );
  assert.equal(Number(billingBefore[0]?.count ?? 0), 0);

  const checks = installProviderCheckMock();
  let response: Response;
  try {
    response = await claimFoundingApp(
      claimRequest({ appId: app.id, keys }, user.cookie)
    );
  } finally {
    checks.restore();
  }
  assert.equal(response.status, 201);
  assert.equal(checks.calls.length, 2, 'Stripe and Resend are each checked once before the claim');
  const bodyText = await response.text();
  for (const value of Object.values(keys)) {
    assert.equal(bodyText.includes(value), false, 'the claim response never returns a BYOK key');
  }
  const body = JSON.parse(bodyText) as {
    ok?: boolean;
    claim?: {
      slot?: number;
      appId?: string;
      appName?: string;
      status?: string;
      projectId?: string;
    };
    project?: {
      id?: string;
      name?: string;
      prompt?: string;
      generationSource?: string;
      generationNote?: string;
      elapsedSeconds?: number | null;
      files?: Array<{ path?: string; content?: string }>;
      tasks?: unknown[];
      checks?: unknown[];
    };
    message?: string;
  };
  assert.equal(body.ok, true);
  assert.equal(body.claim?.slot, 1);
  assert.equal(body.claim?.appId, app.id);
  assert.equal(body.claim?.appName, app.name);
  assert.equal(body.claim?.status, 'ready');
  assert.equal(body.claim?.projectId, body.project?.id);
  assert.equal(body.project?.name, app.name);
  assert.equal(body.project?.prompt, app.prompt);
  assert.equal(
    typeof body.project?.elapsedSeconds,
    'number',
    'the founding build records measured elapsed time'
  );
  assert.ok((body.project?.elapsedSeconds ?? -1) >= 0);
  assert.ok(Array.isArray(body.project?.files) && body.project.files.length > 0);
  assert.ok(Array.isArray(body.project?.tasks) && body.project.tasks.length > 0);
  const deliveredPaths = new Set((body.project?.files ?? []).map((file) => file.path));
  for (const task of (body.project?.tasks ?? []) as Array<{ id?: string; targetFiles?: string[] }>) {
    for (const target of task.targetFiles ?? []) {
      assert.ok(
        deliveredPaths.has(target),
        `claim response task ${task.id ?? 'unknown'} targets existing file ${target}`
      );
    }
  }
  assert.ok(Array.isArray(body.project?.checks) && body.project.checks.length > 0);
  assert.equal(body.project?.generationSource, 'deterministic-fallback');
  assert.match(body.project?.generationNote ?? '', /Founding 100 generator/i);
  assert.match(body.message ?? '', /encrypted app secrets/i);
  assert.match(body.message ?? '', /ForgePilot built your tracker workspace/i);

  const appSpec = foundingSpecFor(app.id);
  assert.ok(appSpec);
  const statusRoute = body.project?.files?.find(
    (file) => file.path === 'src/app/api/integrations/status/route.ts'
  )?.content ?? '';
  const actionsRoute = body.project?.files?.find(
    (file) => file.path === 'src/app/api/actions/route.ts'
  )?.content ?? '';
  assert.ok(statusRoute.length > 0, 'the app has a server route that reads its BYOK keys');
  assert.ok(actionsRoute.length > 0, 'the app has a server action route for its main action');
  for (const integration of app.integrations) {
    assert.ok(statusRoute.includes(`process.env.${integration.envVar}`));
    assert.ok(actionsRoute.includes(`process.env.${integration.envVar}`));
  }
  const page = body.project?.files?.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';
  assert.ok(page.includes("fetch('/api/actions'"));
  assert.ok(page.includes(app.name));
  assert.ok(page.includes(app.tagline));
  assert.ok(page.includes(appSpec.records[0].title), 'the delivered app has its own workspace data');
  assert.ok(page.includes(appSpec.fields[0]), 'the delivered app has its own field labels');
  assert.equal(page.includes('Primary SLA Compliance Queue'), false, 'the app is not the generic template');
  const allFiles = body.project?.files ?? [];
  assert.equal(
    allFiles.some((file) => (file.content ?? '').includes('Primary SLA Compliance Queue')),
    false,
    'no delivered file keeps the generic SLA seed'
  );
  for (const value of Object.values(keys)) {
    assert.equal(
      allFiles.some((file) => (file.content ?? '').includes(value)),
      false,
      'a BYOK key never enters a project file'
    );
  }

  const state = await readPlatformState(user.workspaceId);
  assert.ok(
    state.projects.some((project) => project.id === body.project?.id),
    'the built app is saved in the subscriber workspace'
  );

  const settingRows = await all<{
    name: string;
    kind: string;
    value_encrypted: string;
  }>(
    'SELECT name, kind, value_encrypted FROM project_app_settings WHERE workspace_id = ? AND project_id = ? ORDER BY name ASC',
    [user.workspaceId, body.project?.id]
  );
  assert.equal(settingRows.length, app.integrations.length);
  for (const row of settingRows) {
    assert.equal(row.kind, 'secret');
    const decrypted = decryptAppSettingValue(
      row.value_encrypted,
      TEST_APP_KEY,
      { projectId: body.project!.id!, name: row.name, kind: 'secret' }
    );
    assert.equal(decrypted, keys[row.name]);
    assert.notEqual(row.value_encrypted, keys[row.name]);
  }

  const audit = await listAudit(user.workspaceId, 10);
  const claimAudit = audit.find((entry) => entry.action === 'founding.app_claimed');
  assert.ok(claimAudit, 'the free claim writes an audit row');
  assert.match(claimAudit.detail, /Founding 100 slot 1/);
  assert.match(claimAudit.detail, new RegExp(app.name));
  for (const value of Object.values(keys)) {
    assert.equal(claimAudit.detail.includes(value), false, 'the audit row never includes a BYOK key');
  }

  const read = await readFounding(
    new Request('http://localhost/api/founding', { headers: { cookie: user.cookie } })
  );
  assert.equal(read.status, 200);
  const catalog = (await read.json()) as {
    claimed?: number;
    remaining?: number;
    apps?: Array<{ id: string; claimed: boolean; claimedByYou: boolean }>;
    claim?: { slot: number; appId: string; projectId: string | null; status: string };
  };
  assert.equal(catalog.claimed, 1);
  assert.equal(catalog.remaining, 99);
  assert.equal(catalog.claim?.slot, 1);
  assert.equal(catalog.claim?.appId, app.id);
  assert.equal(catalog.claim?.projectId, body.project?.id);
  assert.equal(catalog.claim?.status, 'ready');
  const readApp = catalog.apps?.find((item) => item.id === app.id);
  assert.equal(readApp?.claimed, true);
  assert.equal(readApp?.claimedByYou, true);

  const repeatChecks = installProviderCheckMock(() => new Response('', { status: 401 }));
  let repeat: Response;
  try {
    repeat = await claimFoundingApp(
      claimRequest({ appId: FOUNDING_APPS[1].id, keys: keysFor(FOUNDING_APPS[1]) }, user.cookie)
    );
  } finally {
    repeatChecks.restore();
  }
  assert.equal(repeat.status, 409);
  assert.equal(((await repeat.json()) as { code?: string }).code, 'already_claimed');
  assert.equal(
    repeatChecks.calls.length,
    0,
    'an existing claim is refused before any provider key check'
  );
});

test('POST /api/founding/claim delivers a different working app for the next subscriber', async () => {
  const user = await createTestUser('founding-second-builder@example.com');
  const app = FOUNDING_APPS[2];
  const spec = foundingSpecFor(app.id);
  assert.ok(spec);
  assert.equal(spec.archetype, 'calculator');
  const before = (await listFoundingClaims()).length;
  const checks = installProviderCheckMock();
  let response: Response;
  try {
    response = await claimFoundingApp(
      claimRequest({ appId: app.id, keys: keysFor(app) }, user.cookie)
    );
  } finally {
    checks.restore();
  }
  assert.equal(response.status, 201);
  assert.equal(checks.calls.length, 2, 'QuickBooks and Xero are each checked once before the claim');
  const body = (await response.json()) as {
    claim?: { slot?: number; status?: string; projectId?: string };
    project?: {
      id?: string;
      files?: Array<{ path?: string; content?: string }>;
    };
    message?: string;
  };
  assert.equal((await listFoundingClaims()).length, before + 1);
  assert.equal(body.claim?.slot, before + 1);
  assert.equal(body.claim?.status, 'ready');
  assert.equal(body.claim?.projectId, body.project?.id);
  assert.match(body.message ?? '', /calculator workspace/i);
  const page = body.project?.files?.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';
  const route = body.project?.files?.find(
    (file) => file.path === 'src/app/api/integrations/status/route.ts'
  )?.content ?? '';
  assert.ok(page.includes(app.name));
  assert.ok(page.includes(spec.records[0].title));
  assert.ok(page.includes('Net cashflow'));
  assert.ok(page.includes('firstNumber - secondNumber'), 'the calculator app computes its own forecast');
  assert.equal(page.includes('visible.map((record)'), false, 'the calculator is not the tracker layout');
  for (const integration of app.integrations) {
    assert.ok(route.includes(`process.env.${integration.envVar}`));
  }
  const state = await readPlatformState(user.workspaceId);
  assert.ok(state.projects.some((project) => project.id === body.project?.id));
});

test('POST /api/founding/claim checks BYOK keys before a slot is used', async () => {
  const app = FOUNDING_APPS[3];
  const user = await createTestUser('founding-key-check@example.com');
  const keys = keysFor(app);
  const stripeKey = keys.STRIPE_SECRET_KEY;
  const claimsBefore = await listFoundingClaims();

  const rejectedChecks = installProviderCheckMock(({ url }) =>
    url === 'https://api.stripe.com/v1/balance'
      ? new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      : null
  );
  let rejectedResponse: Response;
  let rejectedText: string;
  try {
    rejectedResponse = await claimFoundingApp(
      claimRequest({ appId: app.id, keys }, user.cookie)
    );
    rejectedText = await rejectedResponse.text();
  } finally {
    rejectedChecks.restore();
  }

  assert.equal(rejectedResponse.status, 400);
  const rejectedBody = JSON.parse(rejectedText) as {
    code?: string;
    error?: string;
    keyFailures?: Array<{
      envVar?: string;
      envVars?: string[];
      label?: string;
      status?: string;
      detail?: string;
    }>;
  };
  assert.equal(rejectedBody.code, 'byok_key_rejected');
  assert.match(rejectedBody.error ?? '', /Founding 100 key check failed\./);
  assert.match(rejectedBody.error ?? '', /Stripe: Provider rejected the key\./);
  assert.match(rejectedBody.error ?? '', /Fix the key and try again\./);
  assert.match(rejectedBody.error ?? '', /No free app slot was used\./);
  assert.equal(rejectedBody.keyFailures?.length, 1);
  assert.equal(rejectedBody.keyFailures?.[0]?.envVar, 'STRIPE_SECRET_KEY');
  assert.deepEqual(rejectedBody.keyFailures?.[0]?.envVars, ['STRIPE_SECRET_KEY']);
  assert.equal(rejectedBody.keyFailures?.[0]?.label, 'Stripe');
  assert.equal(rejectedBody.keyFailures?.[0]?.status, 'rejected');
  assert.equal(rejectedBody.keyFailures?.[0]?.detail, 'Provider rejected the key.');
  assert.equal(
    rejectedText.includes(stripeKey),
    false,
    'the rejected response never returns the submitted key'
  );
  assert.ok(
    rejectedChecks.calls.some(
      (call) =>
        call.url === 'https://api.stripe.com/v1/balance' &&
        call.headers.authorization === `Bearer ${stripeKey}`
    ),
    'the server asks the provider about the submitted key'
  );

  const claimsAfterReject = await listFoundingClaims();
  assert.equal(claimsAfterReject.length, claimsBefore.length, 'a rejected key uses no slot');
  assert.equal(
    claimsAfterReject.some((claim) => claim.userId === user.id),
    false,
    'a rejected key leaves the subscriber without a claim'
  );
  const stateAfterReject = await readPlatformState(user.workspaceId);
  assert.equal(stateAfterReject.projects.length, 0, 'a rejected key saves no app');
  const secretsAfterReject = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM project_app_settings WHERE workspace_id = ?',
    [user.workspaceId]
  );
  assert.equal(Number(secretsAfterReject[0]?.count ?? 0), 0, 'a rejected key saves no secret');

  const fixedKeys = {
    ...keys,
    STRIPE_SECRET_KEY: `${stripeKey}-fixed-with-a-real-provider-key-format`,
  };
  const acceptedChecks = installProviderCheckMock();
  let acceptedResponse: Response;
  let acceptedBody: { ok?: boolean; claim?: { slot?: number; appId?: string } };
  try {
    acceptedResponse = await claimFoundingApp(
      claimRequest({ appId: app.id, keys: fixedKeys }, user.cookie)
    );
    acceptedBody = (await acceptedResponse.json()) as typeof acceptedBody;
  } finally {
    acceptedChecks.restore();
  }
  assert.equal(acceptedResponse.status, 201);
  assert.equal(acceptedBody.ok, true);
  assert.equal(acceptedBody.claim?.appId, app.id);
  assert.equal(acceptedBody.claim?.slot, claimsBefore.length + 1);
  assert.ok(
    acceptedChecks.calls.some(
      (call) =>
        call.url === 'https://api.stripe.com/v1/balance' &&
        call.headers.authorization === `Bearer ${fixedKeys.STRIPE_SECRET_KEY}`
    ),
    'the fixed key is checked before the claim is saved'
  );
  const claimsAfterFix = await listFoundingClaims();
  assert.equal(claimsAfterFix.length, claimsBefore.length + 1);
  assert.equal(
    claimsAfterFix.some((claim) => claim.userId === user.id && claim.appId === app.id),
    true,
    'the same subscriber can still claim the app after fixing the key'
  );
});

test('POST /api/founding/claim uses no slot when a provider cannot confirm a key', async () => {
  const app = FOUNDING_APPS[4];
  const user = await createTestUser('founding-key-unconfirmed@example.com');
  const keys = keysFor(app);
  const claimsBefore = await listFoundingClaims();
  const scenarios: Array<{
    status: 'unreachable' | 'unverified';
    detail: string;
    handler: () => Response | null;
  }> = [
    {
      status: 'unreachable',
      detail: 'Could not reach the provider from this server.',
      handler: () => {
        throw new Error('connect ECONNREFUSED');
      },
    },
    {
      status: 'unverified',
      detail: 'Provider returned HTTP 500.',
      handler: () => new Response('upstream error', { status: 500 }),
    },
  ];
  for (const scenario of scenarios) {
    const checks = installProviderCheckMock(scenario.handler);
    let response!: Response;
    let body!: {
      code?: string;
      error?: string;
      keyFailures?: Array<{
        envVar?: string;
        envVars?: string[];
        label?: string;
        status?: string;
        detail?: string;
      }>;
    };
    try {
      response = await claimFoundingApp(
        claimRequest({ appId: app.id, keys }, user.cookie)
      );
      body = (await response.json()) as typeof body;
    } finally {
      checks.restore();
    }
    assert.equal(response.status, 503, scenario.status);
    assert.equal(body.code, 'byok_check_failed');
    assert.ok(body.error?.includes(`Supabase: ${scenario.detail}`), body.error);
    assert.ok(
      body.error?.includes('Check the key value, or try again in a moment.'),
      body.error
    );
    assert.ok(body.error?.includes('No free app slot was used.'), body.error);
    assert.equal(body.keyFailures?.length, 1);
    assert.equal(body.keyFailures?.[0]?.envVar, 'SUPABASE_SERVICE_ROLE_KEY');
    assert.equal(body.keyFailures?.[0]?.status, scenario.status);
    assert.equal(checks.calls.length, 1, 'one provider request checks the key');
  }
  const claimsAfter = await listFoundingClaims();
  assert.equal(claimsAfter.length, claimsBefore.length);
  assert.equal(claimsAfter.some((claim) => claim.userId === user.id), false);
  const state = await readPlatformState(user.workspaceId);
  assert.equal(state.projects.length, 0);
});

test('platform BYOK checks match the generated provider checks for every integration key', async () => {
  const app = FOUNDING_APPS[0];
  const providerFile = buildFoundingProjectFiles(app).find(
    (file) => file.path === 'src/lib/integrations/providers.ts'
  );
  assert.ok(providerFile, 'the generated app has a provider helper file');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'founding-byok-parity-'));
  const providerPath = path.join(dir, 'providers.ts');
  fs.writeFileSync(providerPath, providerFile.content);
  const keys = allIntegrationKeys();
  assert.equal(Object.keys(keys).length, 39, 'the catalog uses 39 integration key names');

  const calls: ProviderCheckCall[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return providerCheckOkResponse();
  }) as typeof fetch;

  try {
    const loaded = (await import(pathToFileURL(providerPath).href)) as {
      verifyProviderKey: (
        envVar: string,
        value: string,
        keyValues: Readonly<Record<string, string>>
      ) => Promise<{ ok: boolean; status: string; detail: string }>;
    };
    for (const envVar of Object.keys(keys).sort()) {
      calls.length = 0;
      const platform = await verifyByokKey(envVar, keys[envVar], keys);
      const platformCalls = [...calls];
      calls.length = 0;
      const generated = await loaded.verifyProviderKey(envVar, keys[envVar], keys);
      const generatedCalls = [...calls];
      assert.equal(platform.ok, true, `${envVar} platform check: ${platform.detail}`);
      assert.equal(platform.status, 'connected', `${envVar} platform status`);
      assert.equal(generated.ok, true, `${envVar} generated check: ${generated.detail}`);
      assert.equal(generated.status, 'connected', `${envVar} generated status`);
      assert.equal(platform.detail, generated.detail, `${envVar} detail matches`);
      assert.ok(platformCalls.length > 0, `${envVar} has an automatic provider check`);
      assert.deepEqual(
        platformCalls,
        generatedCalls,
        `${envVar} uses the same provider request in the platform and the generated app`
      );
      if (envVar === 'XERO_CLIENT_ID') {
        assert.ok(
          platformCalls.some((call) => call.body.includes('scope=accounting.contacts')),
          'the Xero check asks for the contacts scope the app action needs'
        );
      }
      if (envVar === 'TWILIO_FROM_NUMBER') {
        assert.ok(
          platformCalls.some((call) => call.url.includes('/Accounts/')),
          'the Twilio check calls the account endpoint with valid phone values'
        );
      }
    }

    calls.length = 0;
    const multi = FOUNDING_APPS[32];
    assert.ok(multi.integrations.some((item) => item.envVar === 'CLOUDINARY_API_SECRET'));
    assert.ok(multi.integrations.some((item) => item.envVar === 'RESEND_API_KEY'));
    const grouped = await verifyFoundingKeys(multi.integrations, keys);
    assert.equal(grouped.ok, true, JSON.stringify(grouped.failures));
    assert.equal(
      calls.filter((call) => call.url.startsWith('https://api.cloudinary.com/')).length,
      1,
      'the three Cloudinary keys are checked with one provider request'
    );
    assert.equal(calls.length, 2, 'Cloudinary and Resend each get one check request');

    const twilioApp = FOUNDING_APPS.find(
      (item) =>
        item.integrations.some((integration) => integration.envVar === 'TWILIO_TO_NUMBER') &&
        item.integrations.every((integration) => integration.envVar.startsWith('TWILIO_'))
    );
    assert.ok(twilioApp, 'a catalog app uses Twilio');
    calls.length = 0;
    const badNumber = await verifyFoundingKeys(twilioApp.integrations, {
      ...keys,
      ...keysFor(twilioApp),
      TWILIO_TO_NUMBER: '555-0100',
    });
    assert.equal(badNumber.ok, false);
    assert.equal(badNumber.failures.length, 1);
    assert.equal(badNumber.failures[0].label, 'Twilio');
    assert.match(badNumber.failures[0].detail, /E\.164/);
    assert.equal(calls.length, 0, 'a malformed Twilio number fails before the provider is called');

    const rejectedChecks = installProviderCheckMock(({ url }) =>
      url.startsWith('https://api.cloudinary.com/')
        ? new Response('', { status: 403 })
        : null
    );
    let failed: Awaited<ReturnType<typeof verifyFoundingKeys>>;
    try {
      failed = await verifyFoundingKeys(multi.integrations, keys);
    } finally {
      rejectedChecks.restore();
    }
    assert.equal(failed.ok, false);
    assert.equal(failed.failures.length, 1);
    assert.equal(failed.failures[0].label, 'Cloudinary');
    assert.equal(failed.failures[0].envVar, 'CLOUDINARY_API_KEY');
    assert.deepEqual(
      [...failed.failures[0].envVars].sort(),
      ['CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'CLOUDINARY_CLOUD_NAME']
    );
    assert.equal(failed.failures[0].status, 'rejected');
    assert.equal(
      rejectedChecks.calls.filter((call) => call.url.startsWith('https://api.cloudinary.com/')).length,
      1,
      'a rejected Cloudinary group makes one request'
    );
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/founding/claim rejects a taken app and stops at the 100-slot cap', async () => {
  const takenApp = FOUNDING_APPS[0];
  const other = await createTestUser('founding-second@example.com');
  const takenChecks = installProviderCheckMock(() => new Response('', { status: 401 }));
  let taken: Response;
  try {
    taken = await claimFoundingApp(
      claimRequest({ appId: takenApp.id, keys: keysFor(takenApp) }, other.cookie)
    );
  } finally {
    takenChecks.restore();
  }
  assert.equal(taken.status, 409);
  assert.equal(((await taken.json()) as { code?: string }).code, 'app_claimed');
  assert.equal(
    takenChecks.calls.length,
    0,
    'a taken app is refused before any provider key check'
  );

  const secondApp = FOUNDING_APPS[1];
  const secondChecks = installProviderCheckMock();
  let second: Response;
  try {
    second = await claimFoundingApp(
      claimRequest({ appId: secondApp.id, keys: keysFor(secondApp) }, other.cookie)
    );
  } finally {
    secondChecks.restore();
  }
  assert.equal(second.status, 201);
  const secondBody = (await second.json()) as { claim?: { slot?: number } };
  assert.equal(secondBody.claim?.slot, 4);

  const existing = await listFoundingClaims();
  const takenApps = new Set(existing.map((claim) => claim.appId));
  const takenSlots = new Set(existing.map((claim) => claim.slot));
  const freeApps = FOUNDING_APPS.filter((app) => !takenApps.has(app.id));
  const freeSlots: number[] = [];
  for (let slot = 1; slot <= FOUNDING_APP_LIMIT; slot += 1) {
    if (!takenSlots.has(slot)) freeSlots.push(slot);
  }
  assert.equal(freeApps.length, freeSlots.length);
  const now = new Date().toISOString();
  for (let index = 0; index < freeApps.length; index += 1) {
    await run(
      `INSERT INTO founding_claims
         (slot, app_id, user_id, workspace_id, status, project_id, claimed_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        freeSlots[index],
        freeApps[index].id,
        `filler-user-${index}`,
        `filler-workspace-${index}`,
        'ready',
        `filler-project-${index}`,
        now,
        now,
      ]
    );
  }
  assert.equal((await listFoundingClaims()).length, 100);

  const late = await createTestUser('founding-late@example.com');
  const fullChecks = installProviderCheckMock(() => new Response('', { status: 401 }));
  let full: Response;
  try {
    full = await claimFoundingApp(
      claimRequest({ appId: FOUNDING_APPS[99].id, keys: keysFor(FOUNDING_APPS[99]) }, late.cookie)
    );
  } finally {
    fullChecks.restore();
  }
  assert.equal(full.status, 409);
  assert.equal(((await full.json()) as { code?: string }).code, 'limit_reached');
  assert.equal(
    fullChecks.calls.length,
    0,
    'a full catalog is refused before any provider key check'
  );
  assert.equal((await listFoundingClaims()).length, 100);
  const lateState = await readPlatformState(late.workspaceId);
  assert.equal(lateState.projects.length, 0, 'a full catalog builds no app');
});
