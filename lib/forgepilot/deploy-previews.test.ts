import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
let cookie = '';
let viewerCookie = '';
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CF_API_TOKEN;
delete process.env.CLOUDFLARE_ACCOUNT_ID;

const { GET, DELETE } = await import('@/app/api/deploy/previews/route');
const { LEGACY_WORKSPACE_ID, listAudit } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { run } = await import('./db');
const { createAccount, createSession, sessionCookieName } = await import('./auth');

const ACCOUNT_ID = 'acct-previews-test';
const PREVIEW = 'multi-agent1-preview-proj-demo';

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

function request(method: 'GET' | 'DELETE', payload?: unknown, as: string = cookie): Request {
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
  const body = (await response.json()) as { workers?: Array<{ name: string }> };
  assert.deepEqual(
    body.workers?.map((worker) => worker.name),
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
  const body = (await response.json()) as { deleted?: boolean; workerName?: string };
  assert.equal(body.deleted, true);
  assert.equal(body.workerName, PREVIEW);
  assert.equal(calls[0]?.method, 'DELETE');
  assert.match(calls[0]?.url ?? '', new RegExp(`/workers/scripts/${PREVIEW}$`));

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 5);
  assert.ok(
    audit.some((row) => row.action === 'deploy.preview_deleted'),
    'a delete is audited'
  );
});

test('DELETE refuses a Worker this platform did not publish, without calling Cloudflare', async () => {
  for (const name of ['multi-agent1', 'some-other-worker', '']) {
    const { response, calls } = await withCloudflareStub(
      () => jsonResponse({ success: true, result: {} }),
      () => DELETE(request('DELETE', { workerName: name }))
    );

    assert.equal(calls.length, 0, `"${name}" must not reach Cloudflare`);
    assert.equal(response.status, 400, `"${name}" is refused as a bad request`);
  }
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
  const body = (await response.json()) as { error?: string; deleted?: boolean };
  assert.equal(body.deleted, undefined);
  assert.match(body.error ?? '', /Workers Scripts: Edit/);
});

test('the preview routes require a session and the write role', async () => {
  const anonymous = await GET(request('GET', undefined, ''));
  assert.equal(anonymous.status, 401);

  const viewer = await DELETE(request('DELETE', { workerName: PREVIEW }, viewerCookie));
  assert.equal(viewer.status, 403);
});
