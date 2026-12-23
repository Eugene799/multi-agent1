import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.COMPOSIO_API_KEY;

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { GET } = await import('@/app/api/composio/route');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { COMPOSIO_API_BASE } = await import('./composio');
const { resetCloudflareTokenCheckCacheForTests } = await import('./composio-cloudflare');

let dbDir = '';
let cookie = '';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-composio-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  resetCloudflareTokenCheckCacheForTests();
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'composio-route@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Composio Route',
  });
  cookie = `${sessionCookieName()}=${await createSession(user.id)}`;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('GET /api/composio reports a connected read-only Cloudflare token right after connect', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  const savedAuth = process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
  const savedAppUrl = process.env.APP_URL;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = 'ac_route_cloudflare';
  process.env.APP_URL = 'https://network-x-ai.win';
  const originalFetch = globalThis.fetch;
  const proxyCalls: Array<{ method: string; endpoint: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [
          { id: 'ca_cf_route', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/proxy`) {
      const payload = JSON.parse(String(init?.body)) as { method: string; endpoint: string };
      proxyCalls.push({ method: payload.method, endpoint: payload.endpoint });
      if (payload.method === 'GET' && payload.endpoint === '/accounts') {
        return jsonResponse({
          status: 200,
          data: { success: true, result: [{ id: 'acct_route', name: 'Route Account' }] },
        });
      }
      if (
        payload.method === 'POST' &&
        payload.endpoint.startsWith(
          '/accounts/acct_route/workers/scripts/multi-agent1-permission-probe-'
        ) &&
        payload.endpoint.endsWith('/subdomain')
      ) {
        return jsonResponse({
          status: 403,
          data: {
            success: false,
            errors: [{ message: 'No access to the specified resource.' }],
          },
        });
      }
    }
    throw new Error(`Unexpected request ${url}`);
  }) as typeof fetch;
  try {
    const response = await GET(
      new Request('http://localhost/api/composio', { headers: { cookie } })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      accounts?: Array<{ toolkit?: string; status?: string }>;
      cloudflareTokenCheck?: {
        ok?: boolean;
        missingPermissions?: string[];
        detail?: string;
      } | null;
    };
    assert.equal(body.accounts?.[0]?.toolkit, 'cloudflare');
    assert.equal(body.cloudflareTokenCheck?.ok, false);
    assert.deepEqual(body.cloudflareTokenCheck?.missingPermissions, [
      'Workers Scripts: Edit',
    ]);
    assert.match(body.cloudflareTokenCheck?.detail ?? '', /missing Workers Scripts: Edit/);
    assert.match(body.cloudflareTokenCheck?.detail ?? '', /Click Reconnect Cloudflare/);
    assert.equal(proxyCalls.length, 2, 'the account lookup and the permission probe ran once each');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
    if (savedAuth === undefined) delete process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
    else process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = savedAuth;
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }
});

test('GET /api/composio leaves the Cloudflare token check unset without a Cloudflare connection', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_gh_route', toolkit: { slug: 'github' }, status: 'ACTIVE' }],
      });
    }
    throw new Error(`Unexpected request ${url}`);
  }) as typeof fetch;
  try {
    const response = await GET(
      new Request('http://localhost/api/composio', { headers: { cookie } })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { cloudflareTokenCheck?: unknown };
    assert.equal(body.cloudflareTokenCheck, null);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});
