import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';

let dbDir = '';
let cookie = '';
let viewerCookie = '';
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CF_API_TOKEN;
delete process.env.CLOUDFLARE_ACCOUNT_ID;

const { GET, DELETE, POST } = await import('@/app/api/deploy/previews/route');
const { LEGACY_WORKSPACE_ID, listAudit, writePlatformState } = await import(
  './store'
);
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { previewWorkerName } = await import('./deploy-publish');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { run } = await import('./db');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { applyPublishedMigrations, publishedProjectRole, publishedProjectSchema } = await import(
  './published-db'
);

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

const ACCOUNT_ID = 'acct-previews-test';
const PREVIEW = 'multi-agent1-preview-proj-demo';

// The caller's own project, saved before the route runs so its preview is
// recognisably this workspace's.
async function saveOwnedProject(projectId: string, workspaceId = LEGACY_WORKSPACE_ID) {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [{ ...seed, id: projectId, name: `Owned ${projectId}` }],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type CloudflareCall = { url: string; method: string };

async function withCloudflareStub(
  handler: (url: string, init?: RequestInit) => Response,
  body: () => Promise<Response>
): Promise<{ response: Response; calls: CloudflareCall[] }> {
  const original = globalThis.fetch;
  const calls: CloudflareCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET' });
    return handler(String(input), init);
  }) as typeof fetch;
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
  try {
    return { response: await body(), calls };
  } finally {
    globalThis.fetch = original;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  }
}

function request(method: 'GET' | 'DELETE' | 'POST', payload?: unknown, as: string = cookie): Request {
  return new Request('http://localhost/api/deploy/previews', {
    method,
    headers: { 'Content-Type': 'application/json', cookie: as },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-previews-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  await saveOwnedProject('proj-demo');
  const owner = await createAccount({
    email: 'previews@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Previews',
  });
  assert.equal(owner.workspaceId, LEGACY_WORKSPACE_ID);
  cookie = `${sessionCookieName()}=${await createSession(owner.id)}`;

  const viewer = await createAccount({
    email: 'previews-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Viewer',
  });
  // The viewer is a read-only member of its own workspace, which is the role
  // the route must refuse.
  await run('UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?', [
    'viewer',
    viewer.workspaceId,
    viewer.id,
  ]);
  viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('GET lists only the Workers this platform published', async () => {
  const { response, calls } = await withCloudflareStub(
    () =>
      jsonResponse({
        success: true,
        result: [
          { id: PREVIEW, modified_on: '2026-12-05T00:00:00Z' },
          { id: 'multi-agent1', modified_on: '2026-12-05T00:00:00Z' },
          { id: 'operator-hand-made', modified_on: '2026-12-05T00:00:00Z' },
        ],
      }),
    () => GET(request('GET'))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { workers?: string[] };
  assert.deepEqual(
    body.workers,
    [PREVIEW],
    'the platform Worker and a hand-made Worker are not previews'
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'GET');
});

test('DELETE removes a preview Worker and audits it', async () => {
  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () => DELETE(request('DELETE', { workerName: PREVIEW }))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deleted?: boolean;
    workerName?: string;
    auditRecorded?: boolean;
  };
  assert.equal(body.deleted, true);
  assert.equal(body.workerName, PREVIEW);
  assert.equal(
    body.auditRecorded,
    true,
    'the reply says the audit entry was written'
  );
  assert.equal(calls[0]?.method, 'DELETE');
  assert.match(calls[0]?.url ?? '', new RegExp(`/workers/scripts/${PREVIEW}$`));

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 5);
  assert.ok(
    audit.some((row) => row.action === 'deploy.preview_deleted'),
    'a delete is audited'
  );
});

test('the sweep deletes stale and deleted-project previews, never another workspace\'s', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const removed = { ...seed, id: 'proj-sweep-removed' };
  const stale = { ...seed, id: 'proj-sweep-stale' };
  const fresh = { ...seed, id: 'proj-sweep-fresh' };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [removed, stale, fresh],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  // The removed project keeps only its tombstone, which still owns its preview.
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [stale, fresh],
    removedProjectIds: [removed.id],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const day = 24 * 60 * 60 * 1000;
  const shownAt = new Date(Date.now() - 40 * day).toISOString();
  const foreignPreview = 'multi-agent1-preview-proj-sweep-foreign';

  const { response, calls } = await withCloudflareStub(
    (url, init) => {
      if (init?.method === 'GET') {
        return jsonResponse({
          success: true,
          result: [
            { id: PREVIEW, modified_on: new Date().toISOString() },
            { id: 'multi-agent1-preview-proj-sweep-stale', modified_on: shownAt },
            { id: 'multi-agent1-preview-proj-sweep-removed', modified_on: new Date().toISOString() },
            { id: 'multi-agent1-preview-proj-sweep-fresh', modified_on: new Date().toISOString() },
            { id: foreignPreview, modified_on: shownAt },
          ],
        });
      }
      return jsonResponse({ success: true, result: {} });
    },
    () =>
      POST(
        new Request('http://localhost/api/deploy/previews', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
        })
      )
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deleted?: string[];
    failed?: string[];
    maxAgeDays?: number;
  };
  assert.deepEqual(body.deleted, [
    'multi-agent1-preview-proj-sweep-removed',
    'multi-agent1-preview-proj-sweep-stale',
  ]);
  assert.deepEqual(body.failed, []);
  assert.equal(body.maxAgeDays, 30);
  assert.deepEqual(
    calls
      .filter((call) => call.method === 'DELETE')
      .map((call) => call.url.split('/').pop()),
    [
      'multi-agent1-preview-proj-sweep-removed',
      'multi-agent1-preview-proj-sweep-stale',
    ],
    'only this workspace\'s deleted-project and stale previews are deleted'
  );
  assert.equal(
    calls.some((call) => call.url.includes(foreignPreview)),
    false,
    "another workspace's preview is never touched"
  );

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 5);
  assert.equal(
    audit.filter((row) => row.action === 'deploy.preview_swept').length,
    2
  );
});

test("another workspace's preview is neither listed nor deleted", async () => {
  // A second account gets its own workspace; the first workspace's preview is
  // the one it must not reach.
  const neighbour = await createAccount({
    email: 'previews-neighbour@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Neighbour',
  });
  assert.notEqual(neighbour.workspaceId, LEGACY_WORKSPACE_ID);
  const neighbourCookie = `${sessionCookieName()}=${await createSession(
    neighbour.id
  )}`;
  await saveOwnedProject('proj-neighbour', neighbour.workspaceId);
  const neighbourPreview = 'multi-agent1-preview-proj-neighbour';

  const list = await withCloudflareStub(
    () =>
      jsonResponse({
        success: true,
        result: [{ id: PREVIEW }, { id: neighbourPreview }],
      }),
    () => GET(request('GET', undefined, neighbourCookie))
  );
  assert.equal(list.response.status, 200);
  assert.deepEqual(
    ((await list.response.json()) as { workers?: string[] }).workers,
    [neighbourPreview],
    'the list shows only the caller workspace\'s preview'
  );

  const foreignDelete = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () => DELETE(request('DELETE', { workerName: PREVIEW }, neighbourCookie))
  );
  assert.equal(
    foreignDelete.response.status,
    404,
    "another workspace's preview is not deletable"
  );
  const body = (await foreignDelete.response.json()) as { code?: string };
  assert.equal(body.code, 'preview_not_found');
  assert.equal(
    foreignDelete.calls.length,
    0,
    'nothing is sent to Cloudflare for a Worker this workspace does not own'
  );
});

test('a preview of a deleted project is still owned and deletable', async () => {
  await saveOwnedProject('proj-removed');
  const removedPreview = 'multi-agent1-preview-proj-removed';

  // Deleting the project leaves its tombstone, which is what keeps the id
  // owned so its published preview can still be cleaned up.
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [],
    removedProjectIds: ['proj-removed'],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () => DELETE(request('DELETE', { workerName: removedPreview }))
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
});

test('the preview name is the only gate: anything else never reaches Cloudflare', async () => {
  const refused = [
    'multi-agent1',
    'some-other-worker',
    '',
    // A prefix alone is not enough: these could steer the request path.
    'multi-agent1-preview-proj-demo/../../multi-agent1',
    'multi-agent1-preview-proj-demo/versions',
    'multi-agent1-preview-',
    'Multi-agent1-preview-demo',
  ];

  for (const name of refused) {
    const { response, calls } = await withCloudflareStub(
      () => jsonResponse({ success: true, result: {} }),
      () => DELETE(request('DELETE', { workerName: name }))
    );

    assert.equal(calls.length, 0, `"${name}" must not reach Cloudflare`);
    assert.equal(response.status, 400, `"${name}" is refused as a bad request`);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, 'not_a_preview_worker');
  }
});

test('DELETE accepts a name at the 63-character Worker limit', async () => {
  // A project id long enough that its preview name fills the Worker limit.
  const longId = `proj-${'x'.repeat(60)}`;
  await saveOwnedProject(longId);
  const longest = previewWorkerName(longId);
  assert.equal(longest.length, 63);

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () => DELETE(request('DELETE', { workerName: longest }))
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1, 'a legal preview name reaches Cloudflare');
});

test('a rejected delete reports Cloudflare guidance and does not claim success', async () => {
  const { response } = await withCloudflareStub(
    () =>
      jsonResponse(
        { success: false, errors: [{ code: 9109, message: 'Unauthorized' }] },
        403
      ),
    () => DELETE(request('DELETE', { workerName: PREVIEW }))
  );

  assert.equal(response.status, 502);
  const body = (await response.json()) as { error?: string; deleted?: boolean; code?: string };
  assert.equal(body.deleted, undefined);
  assert.equal(body.code, 'cloudflare_delete_failed');
  assert.match(body.error ?? '', /Workers Scripts: Edit/);
});

test('the preview routes require a session and the write role', async () => {
  const anonymous = await GET(request('GET', undefined, ''));
  assert.equal(anonymous.status, 401);

  const viewer = await DELETE(request('DELETE', { workerName: PREVIEW }, viewerCookie));
  assert.equal(viewer.status, 403);
});

test(
  'DELETE and sweep drop the published database schema of removed previews',
  { skip: postgresTestSkip, timeout: 30_000 },
  async () => {
    const baseUrl = adminUrl(SAVED_DATABASE_URL as string);
    const admin = new Client({ connectionString: baseUrl });
    await admin.connect();
    const deletedId = 'proj-schema-delete';
    const sweptId = 'proj-schema-sweep';
    const deletedSchema = publishedProjectSchema(deletedId);
    const sweptSchema = publishedProjectSchema(sweptId);
    const deletedRole = publishedProjectRole(deletedSchema);
    const sweptRole = publishedProjectRole(sweptSchema);
    const migrations = [
      {
        path: 'drizzle/0001_init.sql',
        sql: 'CREATE TABLE items (id serial PRIMARY KEY);',
      },
    ];

    const schemaExists = async (schema: string): Promise<boolean> => {
      const result = await admin.query(
        'SELECT to_regnamespace($1) IS NOT NULL AS present',
        [schema]
      );
      return (result.rows[0] as { present: boolean }).present;
    };
    const roleExists = async (role: string): Promise<boolean> => {
      const result = await admin.query(
        'SELECT count(*)::int AS count FROM pg_roles WHERE rolname = $1',
        [role]
      );
      return (result.rows[0] as { count: number }).count > 0;
    };

    try {
      await saveOwnedProject(deletedId);
      await applyPublishedMigrations(deletedId, migrations, { databaseUrl: baseUrl });
      const removed = await withCloudflareStub(
        () => jsonResponse({ success: true, result: {} }),
        () =>
          DELETE(
            request('DELETE', { workerName: previewWorkerName(deletedId) })
          )
      );
      assert.equal(removed.response.status, 200);
      const removedBody = (await removed.response.json()) as { message?: string };
      assert.match(removedBody.message ?? '', /published database schema was removed/);
      assert.equal(await schemaExists(deletedSchema), false);
      assert.equal(await roleExists(deletedRole), false);

      await saveOwnedProject(sweptId);
      await applyPublishedMigrations(sweptId, migrations, { databaseUrl: baseUrl });
      const sweptPreview = previewWorkerName(sweptId);
      const swept = await withCloudflareStub(
        () =>
          jsonResponse({
            success: true,
            result: [
              {
                id: sweptPreview,
                modified_on: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(),
              },
            ],
          }),
        () => POST(request('POST'))
      );
      assert.equal(swept.response.status, 200);
      const sweptBody = (await swept.response.json()) as { deleted?: string[] };
      assert.deepEqual(sweptBody.deleted, [sweptPreview]);
      assert.equal(await schemaExists(sweptSchema), false);
      assert.equal(await roleExists(sweptRole), false);
    } finally {
      for (const schema of [deletedSchema, sweptSchema]) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      }
      for (const role of [deletedRole, sweptRole]) {
        await admin.query(`REVOKE "${role}" FROM CURRENT_USER`).catch(() => undefined);
        await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      }
      await admin.end().catch(() => undefined);
    }
  }
);
