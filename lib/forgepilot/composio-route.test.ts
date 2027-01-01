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
const { GET, POST } = await import('@/app/api/composio/route');
const { GET: composioCallbackGET } = await import('@/app/api/composio/callback/route');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const {
  COMPOSIO_API_BASE,
  COMPOSIO_CONNECT_STATE_COOKIE,
  composioUserId,
  createComposioApprovalToken,
  createComposioConnectState,
  verifyComposioConnectState,
} = await import('./composio');
const { resetCloudflareTokenCheckCacheForTests } = await import('./composio-cloudflare');
const { createInitialProjects } = await import('./demo-fixtures');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { listAudit, recordAudit, writePlatformState } = await import('./store');
const { GET: auditGET } = await import('@/app/api/audit/route');
const { run } = await import('./db');
const { errorSummary } = await import('./logger');

let dbDir = '';
let cookie = '';
let projectId = '';
let testUser: Awaited<ReturnType<typeof createAccount>>;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseAuditDetail(detail: string): Record<string, unknown> {
  return JSON.parse(detail) as Record<string, unknown>;
}

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-composio-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  resetCloudflareTokenCheckCacheForTests();
  await cleanUpTestRun();
  testUser = await createAccount({
    email: 'composio-route@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Composio Route',
  });
  cookie = `${sessionCookieName()}=${await createSession(testUser.id)}`;
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'a seed project should exist');
  projectId = 'proj-route-execute';
  await writePlatformState(testUser.workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [{ ...seed, id: projectId, name: 'Route execute project' }],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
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

test('POST /api/composio sends Cloudflare callbacks to the cleanup route and sets signed state', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  const savedAuth = process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
  const savedAppUrl = process.env.APP_URL;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = 'ac_route_cloudflare';
  process.env.APP_URL = 'https://network-x-ai.win';
  const originalFetch = globalThis.fetch;
  let linkBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${COMPOSIO_API_BASE}/connected_accounts/link`) {
      linkBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ redirect_url: 'https://connect.composio.dev/link/route-test' });
    }
    throw new Error(`Unexpected request ${url}`);
  }) as typeof fetch;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({ action: 'connect', toolkit: 'cloudflare' }),
      })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { redirectUrl?: string };
    assert.equal(body.redirectUrl, 'https://connect.composio.dev/link/route-test');
    const sent = linkBody as Record<string, unknown> | null;
    const callbackUrl = new URL(String(sent?.callback_url));
    assert.equal(callbackUrl.origin, 'https://network-x-ai.win');
    assert.equal(callbackUrl.pathname, '/api/composio/callback');
    assert.equal(callbackUrl.searchParams.get('toolkit'), 'cloudflare');
    const callbackState = callbackUrl.searchParams.get('state') ?? '';
    assert.ok(callbackState, 'the callback URL carries the signed state');
    assert.equal(sent?.user_id, composioUserId(testUser.workspaceId, testUser.id));
    const setCookie = response.headers.get('set-cookie') ?? '';
    const stateMatch = setCookie.match(new RegExp(`${COMPOSIO_CONNECT_STATE_COOKIE}=([^;]+)`));
    assert.ok(stateMatch, 'the response sets the connect state cookie');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Path=\/api\/composio/);
    assert.match(setCookie, /SameSite=lax/i);
    assert.equal(decodeURIComponent(stateMatch[1]), callbackState);
    const verified = verifyComposioConnectState({
      state: callbackState,
      secret: 'composio-route-key',
      userId: testUser.id,
      workspaceId: testUser.workspaceId,
      toolkit: 'cloudflare',
    });
    assert.equal(verified?.toolkit, 'cloudflare');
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

test('POST /api/composio connects other toolkits without Cloudflare cleanup state', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  const savedNetlify = process.env.COMPOSIO_AUTH_CONFIG_NETLIFY;
  const savedAppUrl = process.env.APP_URL;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  process.env.COMPOSIO_AUTH_CONFIG_NETLIFY = 'ac_route_netlify';
  process.env.APP_URL = 'https://network-x-ai.win';
  const originalFetch = globalThis.fetch;
  let linkBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${COMPOSIO_API_BASE}/connected_accounts/link`) {
      linkBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ redirect_url: 'https://connect.composio.dev/link/route-netlify' });
    }
    throw new Error(`Unexpected request ${url}`);
  }) as typeof fetch;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({ action: 'connect', toolkit: 'netlify' }),
      })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { redirectUrl?: string };
    assert.equal(body.redirectUrl, 'https://connect.composio.dev/link/route-netlify');
    const sent = linkBody as Record<string, unknown> | null;
    assert.equal(sent?.auth_config_id, 'ac_route_netlify');
    const callbackUrl = new URL(String(sent?.callback_url));
    assert.equal(callbackUrl.origin, 'https://network-x-ai.win');
    assert.equal(callbackUrl.pathname, '/api/composio/callback');
    assert.equal(callbackUrl.search, '', 'other toolkits need no Cloudflare cleanup state');
    assert.equal(response.headers.get('set-cookie'), null, 'other toolkits set no connect state cookie');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
    if (savedNetlify === undefined) delete process.env.COMPOSIO_AUTH_CONFIG_NETLIFY;
    else process.env.COMPOSIO_AUTH_CONFIG_NETLIFY = savedNetlify;
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }
});

test('POST /api/composio disconnect requires explicit confirmation before revoking tokens', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  try {
    for (const payload of [
      { action: 'disconnect', toolkit: 'vercel' },
      { action: 'disconnect', toolkit: 'vercel', confirmed: false },
      { action: 'disconnect', toolkit: 'vercel', confirmed: 'true' },
    ]) {
      const response = await POST(
        new Request('http://localhost/api/composio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
          body: JSON.stringify(payload),
        })
      );
      assert.equal(response.status, 403);
      const body = (await response.json()) as { error?: string };
      assert.match(body.error ?? '', /confirm the disconnect/i);
    }
    assert.equal(fetchCalls, 0, 'no confirmation leaves Composio untouched');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio disconnect removes every account for the service and revokes tokens', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletions: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts?`) && method === 'GET') {
      return jsonResponse({
        items: [
          { id: 'ca_vercel_active', toolkit: { slug: 'vercel' }, status: 'ACTIVE' },
          { id: 'ca_vercel_waiting', toolkit: { slug: 'vercel' }, status: 'INITIALIZING' },
          { id: 'ca_github_keep', toolkit: { slug: 'github' }, status: 'ACTIVE' },
          { id: 'ca_cf_keep', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts/`) && method === 'DELETE') {
      deletions.push(url);
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({ action: 'disconnect', toolkit: 'vercel', confirmed: true }),
      })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { disconnected?: boolean; removed?: number };
    assert.equal(body.disconnected, true);
    assert.equal(body.removed, 2);
    assert.equal(deletions.length, 2, 'both Vercel accounts were removed');
    const expected = [
      new URL(`${COMPOSIO_API_BASE}/connected_accounts/ca_vercel_active`).pathname,
      new URL(`${COMPOSIO_API_BASE}/connected_accounts/ca_vercel_waiting`).pathname,
    ].sort();
    const deleted = deletions.map((url) => {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('revoke_on_delete'), 'true', 'each delete revokes the token');
      return parsed.pathname;
    }).sort();
    assert.deepEqual(deleted, expected);
    assert.equal(
      deletions.some((url) => url.includes('ca_github_keep') || url.includes('ca_cf_keep')),
      false,
      'other services stay connected'
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio disconnect reports partial failure and keeps the successful removals', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletions: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts?`) && method === 'GET') {
      return jsonResponse({
        items: [
          { id: 'ca_vercel_ok', toolkit: { slug: 'vercel' }, status: 'ACTIVE' },
          { id: 'ca_vercel_stuck', toolkit: { slug: 'vercel' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts/`) && method === 'DELETE') {
      deletions.push(url);
      if (url.includes('ca_vercel_stuck')) return jsonResponse({ error: 'Composio is unavailable' }, 500);
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({ action: 'disconnect', toolkit: 'vercel', confirmed: true }),
      })
    );
    assert.equal(response.status, 502);
    const body = (await response.json()) as { error?: string };
    assert.match(body.error ?? '', /could not remove 1 of 2 Vercel connections/i);
    assert.equal(deletions.length, 2, 'both accounts are tried before reporting the failure');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio disconnect uses mapped toolkit slugs for Cloudflare and Netlify', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletedIds = new Set<string>();
  const deletions: string[] = [];
  const accounts = [
    { id: 'ca_cf_token', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
    { id: 'ca_cf_legacy', toolkit: { slug: 'cloudflare' }, status: 'ACTIVE' },
    { id: 'ca_netlify', toolkit: { slug: 'netlify_mcp' }, status: 'ACTIVE' },
    { id: 'ca_github_keep', toolkit: { slug: 'github' }, status: 'ACTIVE' },
  ];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts?`) && method === 'GET') {
      return jsonResponse({ items: accounts.filter((account) => !deletedIds.has(account.id)) });
    }
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts/`) && method === 'DELETE') {
      deletions.push(url);
      const parsed = new URL(url);
      const id = parsed.pathname.split('/').pop() ?? '';
      deletedIds.add(id);
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  const disconnect = (toolkit: string) =>
    POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({ action: 'disconnect', toolkit, confirmed: true }),
      })
    );
  try {
    const cloudflare = await disconnect('cloudflare');
    assert.equal(cloudflare.status, 200);
    assert.equal(((await cloudflare.json()) as { removed?: number }).removed, 2);
    assert.deepEqual([...deletedIds].sort(), ['ca_cf_legacy', 'ca_cf_token']);

    const netlify = await disconnect('netlify');
    assert.equal(netlify.status, 200);
    assert.equal(((await netlify.json()) as { removed?: number }).removed, 1);
    assert.deepEqual([...deletedIds].sort(), ['ca_cf_legacy', 'ca_cf_token', 'ca_netlify']);
    assert.equal(deletions.every((url) => new URL(url).searchParams.get('revoke_on_delete') === 'true'), true);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio disconnect refuses a read-only viewer before calling Composio', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  try {
    const viewer = await createAccount({
      email: 'composio-route-viewer@example.com',
      password: 'correct-horse-battery-staple',
      name: 'Composio Route Viewer',
    });
    await run('UPDATE memberships SET role = ? WHERE user_id = ?', ['viewer', viewer.id]);
    const viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: viewerCookie, origin: 'http://localhost' },
        body: JSON.stringify({ action: 'disconnect', toolkit: 'vercel', confirmed: true }),
      })
    );
    assert.equal(response.status, 403);
    const body = (await response.json()) as { error?: string };
    assert.match(body.error ?? '', /read-only members cannot disconnect/i);
    assert.equal(fetchCalls, 0, 'a viewer never reaches Composio');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback removes the old Cloudflare connection after a signed reconnect', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletes: string[] = [];
  const listedUserIds: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const apiPath = new URL(COMPOSIO_API_BASE).pathname;
    if (url.pathname === `${apiPath}/connected_accounts` && (!init?.method || init.method === 'GET')) {
      listedUserIds.push(url.searchParams.get('user_ids') ?? '');
      return jsonResponse({
        items: [
          { id: 'ca_cf_new', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
          { id: 'ca_cf_old', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
          { id: 'ca_cf_legacy', toolkit: { slug: 'cloudflare' }, status: 'ACTIVE' },
          { id: 'ca_gh_route', toolkit: { slug: 'github' }, status: 'ACTIVE' },
        ],
      });
    }
    if (
      url.pathname.startsWith(`${apiPath}/connected_accounts/`) &&
      init?.method === 'DELETE'
    ) {
      assert.equal(url.searchParams.get('revoke_on_delete'), 'true');
      deletes.push(url.pathname.split('/').pop() ?? '');
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected request ${url.toString()}`);
  }) as typeof fetch;
  const state = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    const response = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_new&state=${encodeURIComponent(state)}`,
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(state)}` } }
      )
    );
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(location.origin, 'http://localhost');
    assert.equal(location.pathname, '/');
    assert.equal(location.searchParams.get('tab'), 'deployment');
    assert.equal(location.searchParams.get('cloudflare'), 'reconnected');
    assert.equal(location.searchParams.get('composio'), null);
    assert.equal(location.searchParams.get('status'), 'success');
    assert.equal(location.searchParams.get('connected_account_id'), 'ca_cf_new');
    assert.equal(location.searchParams.get('state'), null);
    assert.equal(location.searchParams.get('cloudflare_cleanup'), null);
    assert.deepEqual(deletes, ['ca_cf_old', 'ca_cf_legacy']);
    assert.deepEqual(listedUserIds, [composioUserId(testUser.workspaceId, testUser.id)]);
    const cleared = response.headers.get('set-cookie') ?? '';
    assert.match(cleared, new RegExp(`${COMPOSIO_CONNECT_STATE_COOKIE}=;`));
    assert.match(cleared, /Max-Age=0/i);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback marks a failed old-connection cleanup so Deployment can explain it', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletes: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const apiPath = new URL(COMPOSIO_API_BASE).pathname;
    if (url.pathname === `${apiPath}/connected_accounts` && (!init?.method || init.method === 'GET')) {
      return jsonResponse({
        items: [
          { id: 'ca_cf_new', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
          { id: 'ca_cf_old', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url.pathname.startsWith(`${apiPath}/connected_accounts/`) && init?.method === 'DELETE') {
      deletes.push(url.pathname.split('/').pop() ?? '');
      return jsonResponse({ error: 'delete failed' }, 500);
    }
    throw new Error(`Unexpected request ${url.toString()}`);
  }) as typeof fetch;
  const state = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    const response = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_new&state=${encodeURIComponent(state)}`,
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(state)}` } }
      )
    );
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(location.searchParams.get('tab'), 'deployment');
    assert.equal(location.searchParams.get('cloudflare'), 'failed');
    assert.equal(location.searchParams.get('cloudflare_cleanup'), 'failed');
    assert.equal(location.searchParams.get('composio'), null);
    assert.equal(location.searchParams.get('state'), null);
    assert.equal(location.searchParams.get('connected_account_id'), 'ca_cf_new');
    assert.deepEqual(deletes, ['ca_cf_old']);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback keeps the generic failure note when the new connection was not found', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletes: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const apiPath = new URL(COMPOSIO_API_BASE).pathname;
    if (url.pathname === `${apiPath}/connected_accounts` && (!init?.method || init.method === 'GET')) {
      return jsonResponse({
        items: [{ id: 'ca_cf_old', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' }],
      });
    }
    if (url.pathname.startsWith(`${apiPath}/connected_accounts/`) && init?.method === 'DELETE') {
      deletes.push(url.pathname.split('/').pop() ?? '');
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected request ${url.toString()}`);
  }) as typeof fetch;
  const state = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    const response = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_missing&toolkit=cloudflare&state=${encodeURIComponent(state)}`,
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(state)}` } }
      )
    );
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(location.searchParams.get('tab'), 'deployment');
    assert.equal(location.searchParams.get('cloudflare'), 'failed');
    assert.equal(location.searchParams.get('cloudflare_cleanup'), null);
    assert.equal(location.searchParams.get('composio'), null);
    assert.deepEqual(deletes, [], 'no connection is removed when the replacement is not found');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback keeps the newest active Cloudflare connection when the id is omitted', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const deletes: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const apiPath = new URL(COMPOSIO_API_BASE).pathname;
    if (url.pathname === `${apiPath}/connected_accounts` && (!init?.method || init.method === 'GET')) {
      return jsonResponse({
        items: [
          { id: 'ca_cf_old', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE', created_at: '2026-12-23T01:00:00.000Z' },
          { id: 'ca_cf_new', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE', created_at: '2026-12-23T02:00:00.000Z' },
        ],
      });
    }
    if (url.pathname.startsWith(`${apiPath}/connected_accounts/`) && init?.method === 'DELETE') {
      deletes.push(url.pathname.split('/').pop() ?? '');
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected request ${url.toString()}`);
  }) as typeof fetch;
  const state = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    const response = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=success&state=${encodeURIComponent(state)}`,
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(state)}` } }
      )
    );
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(location.searchParams.get('tab'), 'deployment');
    assert.equal(location.searchParams.get('cloudflare'), 'reconnected');
    assert.equal(location.searchParams.get('cloudflare_cleanup'), null);
    assert.equal(location.searchParams.get('composio'), null);
    assert.deepEqual(deletes, ['ca_cf_old']);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback does not remove connections without a matching signed connect state', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  const validState = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  const foreignState = createComposioConnectState({
    userId: 'usr_someone_else',
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    const noState = await composioCallbackGET(
      new Request(
        'http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_new&toolkit=cloudflare',
        { headers: { cookie } }
      )
    );
    assert.equal(noState.status, 302);
    const noStateLocation = new URL(noState.headers.get('location') ?? '');
    assert.equal(noStateLocation.searchParams.get('tab'), 'deployment');
    assert.equal(noStateLocation.searchParams.get('cloudflare'), 'failed');
    assert.equal(noStateLocation.searchParams.get('composio'), null);
    assert.equal(noStateLocation.searchParams.get('toolkit'), null);
    assert.equal(noStateLocation.searchParams.get('connected_account_id'), 'ca_cf_new');

    const foreign = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_new&toolkit=cloudflare&state=${encodeURIComponent(validState)}`,
        {
          headers: {
            cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(foreignState)}`,
          },
        }
      )
    );
    assert.equal(foreign.status, 302);
    const foreignLocation = new URL(foreign.headers.get('location') ?? '');
    assert.equal(foreignLocation.searchParams.get('tab'), 'deployment');
    assert.equal(foreignLocation.searchParams.get('cloudflare'), 'failed');

    const missingQueryState = await composioCallbackGET(
      new Request(
        'http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_new&toolkit=cloudflare',
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(validState)}` } }
      )
    );
    assert.equal(missingQueryState.status, 302);
    const missingStateLocation = new URL(missingQueryState.headers.get('location') ?? '');
    assert.equal(missingStateLocation.searchParams.get('tab'), 'deployment');
    assert.equal(missingStateLocation.searchParams.get('cloudflare'), 'failed');

    const mismatched = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=success&connected_account_id=ca_cf_new&toolkit=cloudflare&state=${encodeURIComponent(foreignState)}`,
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(validState)}` } }
      )
    );
    assert.equal(mismatched.status, 302);
    const mismatchedLocation = new URL(mismatched.headers.get('location') ?? '');
    assert.equal(mismatchedLocation.searchParams.get('tab'), 'deployment');
    assert.equal(mismatchedLocation.searchParams.get('cloudflare'), 'failed');
    assert.equal(mismatchedLocation.searchParams.get('state'), null);
    assert.equal(fetchCalls, 0, 'no Composio request runs without a matching valid state');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback sends a failed Cloudflare callback to Deployment with the failed note', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  const validState = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    const response = await composioCallbackGET(
      new Request(
        `http://localhost/api/composio/callback?status=failed&error=access_denied&connected_account_id=ca_cf_new&toolkit=cloudflare&state=${encodeURIComponent(validState)}`,
        { headers: { cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(validState)}` } }
      )
    );
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(location.searchParams.get('tab'), 'deployment');
    assert.equal(location.searchParams.get('cloudflare'), 'failed');
    assert.equal(location.searchParams.get('cloudflare_cleanup'), null);
    assert.equal(location.searchParams.get('composio'), null);
    assert.equal(location.searchParams.get('state'), null);
    assert.equal(location.searchParams.get('error'), 'access_denied');
    assert.equal(fetchCalls, 0, 'a denied connect does not remove connections');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('the Composio callback keeps other toolkits on the Integrations tab', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  try {
    const response = await composioCallbackGET(
      new Request(
        'http://localhost/api/composio/callback?status=success&connected_account_id=ca_gh_new&toolkit=github',
        { headers: { cookie } }
      )
    );
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(location.searchParams.get('tab'), 'integrations');
    assert.equal(location.searchParams.get('composio'), 'connected');
    assert.equal(location.searchParams.get('cloudflare'), null);
    assert.equal(location.searchParams.get('toolkit'), null);
    assert.equal(location.searchParams.get('connected_account_id'), 'ca_gh_new');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('a pending Cloudflare state cookie does not reroute another toolkit callback', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  const staleState = createComposioConnectState({
    userId: testUser.id,
    workspaceId: testUser.workspaceId,
    toolkit: 'cloudflare',
    secret: 'composio-route-key',
  });
  try {
    for (const callbackQuery of [
      'status=success&connected_account_id=ca_gh_new&toolkit=github',
      'status=success&connected_account_id=ca_gh_new',
    ]) {
      const response = await composioCallbackGET(
        new Request(`http://localhost/api/composio/callback?${callbackQuery}`, {
          headers: {
            cookie: `${cookie}; ${COMPOSIO_CONNECT_STATE_COOKIE}=${encodeURIComponent(staleState)}`,
          },
        })
      );
      assert.equal(response.status, 302);
      const location = new URL(response.headers.get('location') ?? '');
      assert.equal(location.searchParams.get('tab'), 'integrations');
      assert.equal(location.searchParams.get('composio'), 'connected');
      assert.equal(location.searchParams.get('cloudflare'), null);
      assert.equal(location.searchParams.get('toolkit'), null);
      assert.match(
        response.headers.get('set-cookie') ?? '',
        new RegExp(`${COMPOSIO_CONNECT_STATE_COOKIE}=;`),
        'the stale Cloudflare state cookie is cleared'
      );
    }
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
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

test('POST /api/composio execute runs the approved tool directly with the active connected account', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const userId = composioUserId(testUser.workspaceId, testUser.id);
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const args = { limit: '5' };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ url, method, body });
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/${toolSlug}` && method === 'POST') {
      return jsonResponse({ successful: true, data: { projects: [{ name: 'agent1' }] }, error: null });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  try {
    const approvalToken = createComposioApprovalToken({
      secret: 'composio-route-key',
      userId,
      projectId,
      toolkit: 'vercel',
      toolSlug,
      arguments: args,
    });
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: args,
          confirmed: true,
          approvalToken,
        }),
      })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { result?: unknown };
    assert.deepEqual(body.result, { projects: [{ name: 'agent1' }] });
    assert.equal(calls.some((call) => call.url.includes('/tool_router/')), false);
    const execution = calls.find((call) => call.url.endsWith(`/tools/execute/${toolSlug}`));
    assert.ok(execution, 'the direct execute endpoint was called');
    assert.equal(execution.method, 'POST');
    assert.deepEqual(execution.body, {
      user_id: userId,
      connected_account_id: 'ca_vercel_route',
      arguments: args,
    });
    assert.equal(calls.length, 2, 'one account lookup and one direct execution');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute refuses to reuse an approval token', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const userId = composioUserId(testUser.workspaceId, testUser.id);
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const executions: Array<Record<string, unknown> | undefined> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/${toolSlug}` && method === 'POST') {
      executions.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined);
      return jsonResponse({ successful: true, data: { projects: [{ name: 'agent1' }] }, error: null });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  try {
    const approvalToken = createComposioApprovalToken({
      secret: 'composio-route-key',
      userId,
      projectId,
      toolkit: 'vercel',
      toolSlug,
      arguments: {},
    });
    const execute = () =>
      POST(
        new Request('http://localhost/api/composio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
          body: JSON.stringify({
            action: 'execute',
            toolkit: 'vercel',
            toolSlug,
            projectId,
            arguments: {},
            confirmed: true,
            approvalToken,
          }),
        })
      );

    const first = await execute();
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { result?: unknown };
    assert.deepEqual(firstBody.result, { projects: [{ name: 'agent1' }] });

    const replay = await execute();
    assert.equal(replay.status, 409);
    const replayBody = (await replay.json()) as { error?: string };
    assert.match(replayBody.error ?? '', /already used/i);
    assert.equal(executions.length, 1, 'the replayed approval does not run the action again');
    const [replayAudit] = await listAudit(testUser.workspaceId, 1);
    assert.ok(replayAudit, 'the replayed approval is audited');
    assert.equal(replayAudit.action, 'composio.action.refused');
    const replayDetail = parseAuditDetail(replayAudit.detail);
    assert.equal(replayDetail.projectId, projectId);
    assert.equal(replayDetail.toolkit, 'vercel');
    assert.equal(replayDetail.toolSlug, toolSlug);
    assert.match(String(replayDetail.reason ?? ''), /already used/i);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute lets only one parallel request spend an approval', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const userId = composioUserId(testUser.workspaceId, testUser.id);
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const executions: Array<Record<string, unknown> | undefined> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/${toolSlug}` && method === 'POST') {
      executions.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined);
      // Keep the action open so both requests overlap before either finishes.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ successful: true, data: { projects: [{ name: 'agent1' }] }, error: null });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  try {
    const approvalToken = createComposioApprovalToken({
      secret: 'composio-route-key',
      userId,
      projectId,
      toolkit: 'vercel',
      toolSlug,
      arguments: {},
    });
    const execute = () =>
      POST(
        new Request('http://localhost/api/composio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
          body: JSON.stringify({
            action: 'execute',
            toolkit: 'vercel',
            toolSlug,
            projectId,
            arguments: {},
            confirmed: true,
            approvalToken,
          }),
        })
      );

    const responses = await Promise.all([execute(), execute()]);
    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    for (const response of responses) await response.json();
    assert.equal(executions.length, 1, 'only one parallel request runs the action');
    const parallelAudit = await listAudit(testUser.workspaceId, 2);
    assert.ok(parallelAudit.some((row) => row.action === 'composio.action.completed'));
    assert.ok(parallelAudit.some((row) => row.action === 'composio.action.refused'));
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute records refused attempts in the audit log', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const executionCalls: string[] = [];
  let activeAccounts: Array<{ id: string; toolkit: { slug: string }; status: string }> = [
    { id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' },
  ];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({ items: activeAccounts });
    }
    if (method === 'POST' && url === `${COMPOSIO_API_BASE}/tools/execute/${toolSlug}`) {
      executionCalls.push(url);
      return jsonResponse({ successful: true, data: {}, error: null });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  const userId = composioUserId(testUser.workspaceId, testUser.id);
  const approvalToken = createComposioApprovalToken({
    secret: 'composio-route-key',
    userId,
    projectId,
    toolkit: 'vercel',
    toolSlug,
    arguments: { limit: '5' },
  });
  const executeRequest = (payload: Record<string, unknown>, requestCookie = cookie) =>
    POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: requestCookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: { limit: '5' },
          confirmed: true,
          approvalToken,
          ...payload,
        }),
      })
    );
  try {
    const noOrigin = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: { limit: '5' },
          confirmed: true,
          approvalToken,
        }),
      })
    );
    assert.equal(noOrigin.status, 403);
    const [noOriginEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(noOriginEntry, 'an execute attempt without an origin is audited');
    assert.equal(noOriginEntry.action, 'composio.action.refused');
    assert.match(String(parseAuditDetail(noOriginEntry.detail).reason ?? ''), /origin header is required/i);

    const unconfirmed = await executeRequest({ confirmed: false });
    assert.equal(unconfirmed.status, 403);
    const [unconfirmedEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(unconfirmedEntry, 'an unconfirmed action is audited');
    assert.equal(unconfirmedEntry.action, 'composio.action.refused');
    const unconfirmedDetail = parseAuditDetail(unconfirmedEntry.detail);
    assert.equal(unconfirmedDetail.projectId, projectId);
    assert.equal(unconfirmedDetail.toolkit, 'vercel');
    assert.equal(unconfirmedDetail.toolSlug, toolSlug);
    assert.match(String(unconfirmedDetail.reason ?? ''), /explicit action confirmation/i);

    const missingProject = await executeRequest({ projectId: 'proj-does-not-exist' });
    assert.equal(missingProject.status, 404);
    const [missingProjectEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(missingProjectEntry, 'a missing project is audited');
    assert.equal(missingProjectEntry.action, 'composio.action.refused');
    assert.equal(parseAuditDetail(missingProjectEntry.detail).projectId, 'proj-does-not-exist');

    const wrongTool = await executeRequest({ toolSlug: 'GITHUB_CREATE_ISSUE' });
    assert.equal(wrongTool.status, 400);
    const [wrongToolEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(wrongToolEntry, 'a wrong-service tool is audited');
    assert.equal(wrongToolEntry.action, 'composio.action.refused');
    assert.equal(parseAuditDetail(wrongToolEntry.detail).toolSlug, 'GITHUB_CREATE_ISSUE');

    const invalidApproval = await executeRequest({ approvalToken: 'not-a-valid-approval' });
    assert.equal(invalidApproval.status, 403);
    const [invalidApprovalEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(invalidApprovalEntry, 'a bad approval is audited');
    assert.equal(invalidApprovalEntry.action, 'composio.action.refused');
    assert.match(String(parseAuditDetail(invalidApprovalEntry.detail).reason ?? ''), /invalid or expired/i);

    const oversizedArguments = { blob: 'x'.repeat(20_500) };
    const oversizedToken = createComposioApprovalToken({
      secret: 'composio-route-key',
      userId,
      projectId,
      toolkit: 'vercel',
      toolSlug,
      arguments: oversizedArguments,
    });
    const oversized = await executeRequest({ approvalToken: oversizedToken, arguments: oversizedArguments });
    assert.equal(oversized.status, 400);
    const [oversizedEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(oversizedEntry, 'oversized action arguments are audited');
    assert.equal(oversizedEntry.action, 'composio.action.refused');
    assert.match(String(parseAuditDetail(oversizedEntry.detail).reason ?? ''), /20 KB limit/i);

    const badToolkit = await executeRequest({ toolkit: 'not-a-service' });
    assert.equal(badToolkit.status, 400);
    const [badToolkitEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(badToolkitEntry, 'an unsupported service is audited');
    assert.equal(badToolkitEntry.action, 'composio.action.refused');
    assert.equal(parseAuditDetail(badToolkitEntry.detail).toolkit, 'not-a-service');

    activeAccounts = [];
    const unconnected = await executeRequest({});
    assert.equal(unconnected.status, 409);
    const [unconnectedEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(unconnectedEntry, 'a missing connection is audited');
    assert.equal(unconnectedEntry.action, 'composio.action.refused');
    assert.match(String(parseAuditDetail(unconnectedEntry.detail).reason ?? ''), /connect an active vercel account/i);

    activeAccounts = [{ id: 'ca_vercel_viewer', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }];
    const viewer = await createAccount({
      email: 'composio-route-audit-viewer@example.com',
      password: 'correct-horse-battery-staple',
      name: 'Composio Route Audit Viewer',
    });
    await run('UPDATE memberships SET role = ? WHERE user_id = ?', ['viewer', viewer.id]);
    const viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;
    const viewerResponse = await executeRequest(
      {
        projectId: 'proj-viewer',
        approvalToken: 'viewer-approval-token-not-for-audit',
      },
      viewerCookie
    );
    assert.equal(viewerResponse.status, 403);
    const [viewerEntry] = await listAudit(viewer.workspaceId, 1);
    assert.ok(viewerEntry, 'a read-only action attempt is audited in the viewer workspace');
    assert.equal(viewerEntry.action, 'composio.action.refused');
    assert.equal(viewerEntry.userId, viewer.id);
    const viewerDetail = parseAuditDetail(viewerEntry.detail);
    assert.equal(viewerDetail.projectId, 'proj-viewer');
    assert.match(String(viewerDetail.reason ?? ''), /read-only members cannot run/i);
    assert.equal(viewerEntry.detail.includes('viewer-approval-token-not-for-audit'), false);
    assert.equal(executionCalls.length, 0, 'refused actions never reach Composio');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute records a failed action in the audit log', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const executionCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }],
      });
    }
    if (method === 'POST' && url === `${COMPOSIO_API_BASE}/tools/execute/${toolSlug}`) {
      executionCalls.push(url);
      return jsonResponse({ successful: false, error: 'expired connection: argument-value-not-for-audit' });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  const userId = composioUserId(testUser.workspaceId, testUser.id);
  const approvalToken = createComposioApprovalToken({
    secret: 'composio-route-key',
    userId,
    projectId,
    toolkit: 'vercel',
    toolSlug,
    arguments: { note: 'argument-value-not-for-audit' },
  });
  const auditBefore = await listAudit(testUser.workspaceId, 50);
  const completedBefore = auditBefore.filter((row) => row.action === 'composio.action.completed').length;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: { note: 'argument-value-not-for-audit' },
          confirmed: true,
          approvalToken,
        }),
      })
    );
    assert.equal(response.status, 502);
    const body = (await response.json()) as { error?: string };
    assert.match(body.error ?? '', /expired connection/);
    assert.equal(executionCalls.length, 1, 'the action is sent to Composio once');

    const auditAfter = await listAudit(testUser.workspaceId, 50);
    const [failedEntry] = auditAfter;
    assert.ok(failedEntry, 'a failed action is audited');
    assert.equal(failedEntry.action, 'composio.action.failed');
    const detail = parseAuditDetail(failedEntry.detail);
    assert.equal(detail.projectId, projectId);
    assert.equal(detail.toolkit, 'vercel');
    assert.equal(detail.toolSlug, toolSlug);
    assert.equal(detail.reason, 'Composio reported that the action failed.');
    assert.equal(failedEntry.detail.includes('expired connection'), false);
    assert.equal(failedEntry.detail.includes('argument-value-not-for-audit'), false);
    assert.equal(failedEntry.detail.includes(approvalToken), false);
    assert.equal(
      auditAfter.filter((row) => row.action === 'composio.action.completed').length,
      completedBefore,
      'a failed action adds no completed audit entry'
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute audits a refusal when Composio is not configured', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  delete process.env.COMPOSIO_API_KEY;
  const originalFetch = globalThis.fetch;
  const fetchCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls.push(String(input));
    throw new Error('Unexpected request');
  }) as typeof fetch;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug: 'VERCEL_GET_PROJECTS',
          projectId,
          confirmed: true,
          approvalToken: 'unconfigured-approval-token-not-for-audit',
        }),
      })
    );
    assert.equal(response.status, 503);
    const [entry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(entry, 'an execute attempt without server configuration is audited');
    assert.equal(entry.action, 'composio.action.refused');
    const detail = parseAuditDetail(entry.detail);
    assert.equal(detail.projectId, projectId);
    assert.equal(detail.toolkit, 'vercel');
    assert.equal(detail.toolSlug, 'VERCEL_GET_PROJECTS');
    assert.match(String(detail.reason ?? ''), /not configured/i);
    assert.equal(entry.detail.includes('unconfigured-approval-token-not-for-audit'), false);
    assert.equal(fetchCalls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute audits a failed account lookup', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({ error: 'upstream down' }, 500);
    }
    throw new Error(`Unexpected request ${url}`);
  }) as typeof fetch;
  try {
    const response = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug: 'VERCEL_GET_PROJECTS',
          projectId,
          confirmed: true,
          approvalToken: 'lookup-failure-approval-token-not-for-audit',
        }),
      })
    );
    assert.equal(response.status, 502);
    const [entry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(entry, 'a failed lookup before execute is audited');
    assert.equal(entry.action, 'composio.action.failed');
    const detail = parseAuditDetail(entry.detail);
    assert.equal(detail.projectId, projectId);
    assert.equal(detail.toolkit, 'vercel');
    assert.equal(detail.toolSlug, 'VERCEL_GET_PROJECTS');
    assert.equal(detail.reason, 'Composio could not list connected accounts (HTTP 500).');
    assert.equal(entry.detail.includes('lookup-failure-approval-token-not-for-audit'), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('POST /api/composio execute keeps the original response when the audit write fails', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const executionCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }],
      });
    }
    if (method === 'POST' && url === `${COMPOSIO_API_BASE}/tools/execute/${toolSlug}`) {
      executionCalls.push(url);
      return jsonResponse({ successful: false, error: 'expired connection: audit-write-failure' });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  const approvalToken = createComposioApprovalToken({
    secret: 'composio-route-key',
    userId: composioUserId(testUser.workspaceId, testUser.id),
    projectId,
    toolkit: 'vercel',
    toolSlug,
    arguments: { note: 'audit-write-failure' },
  });
  const auditBefore = await listAudit(testUser.workspaceId, 1000);
  const totalBefore = auditBefore.length;
  const refusedBefore = auditBefore.filter((row) => row.action === 'composio.action.refused').length;
  const failedBefore = auditBefore.filter((row) => row.action === 'composio.action.failed').length;
  const auditFailedBefore = errorSummary().byEvent['composio.action.audit_failed'] ?? 0;
  let renamed = false;
  try {
    await run('ALTER TABLE audit_log RENAME TO audit_log_write_failure_test');
    renamed = true;

    const refusal = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: { note: 'audit-write-failure' },
          confirmed: true,
          approvalToken,
        }),
      })
    );
    assert.equal(refusal.status, 403);
    const refusalBody = (await refusal.json()) as { error?: string };
    assert.match(refusalBody.error ?? '', /origin header is required/i);
    assert.equal(executionCalls.length, 0, 'a refusal does not reach Composio');

    const failure = await POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: { note: 'audit-write-failure' },
          confirmed: true,
          approvalToken,
        }),
      })
    );
    assert.equal(failure.status, 502);
    const failureBody = (await failure.json()) as { error?: string };
    assert.match(failureBody.error ?? '', /expired connection/);
    assert.equal(executionCalls.length, 1, 'the failed action still reaches Composio');
  } finally {
    if (renamed) await run('ALTER TABLE audit_log_write_failure_test RENAME TO audit_log');
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }

  const errorsAfter = errorSummary();
  assert.equal(
    (errorsAfter.byEvent['composio.action.audit_failed'] ?? 0) - auditFailedBefore,
    2,
    'both audit write failures are logged'
  );
  const auditFailureLogs = errorsAfter.recent.filter((entry) => entry.event === 'composio.action.audit_failed');
  assert.deepEqual(
    auditFailureLogs.slice(-2).map((entry) => entry.fields.outcome),
    ['refused', 'failed'],
    'the refused and failed audit write paths both ran'
  );

  const auditAfter = await listAudit(testUser.workspaceId, 1000);
  assert.equal(auditAfter.length, totalBefore, 'the failed audit writes leave the audit log unchanged');
  assert.equal(
    auditAfter.filter((row) => row.action === 'composio.action.refused').length,
    refusedBefore,
    'the failed audit write leaves no refusal entry'
  );
  assert.equal(
    auditAfter.filter((row) => row.action === 'composio.action.failed').length,
    failedBefore,
    'the failed audit write leaves no failure entry'
  );
});

test('POST /api/composio execute audits cross-origin and invalid-origin refusals', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  const toolSlug = 'VERCEL_GET_PROJECTS';
  const approvalToken = createComposioApprovalToken({
    secret: 'composio-route-key',
    userId: composioUserId(testUser.workspaceId, testUser.id),
    projectId,
    toolkit: 'vercel',
    toolSlug,
    arguments: {},
  });
  const executeFromOrigin = (origin: string) =>
    POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin },
        body: JSON.stringify({
          action: 'execute',
          toolkit: 'vercel',
          toolSlug,
          projectId,
          arguments: {},
          confirmed: true,
          approvalToken,
        }),
      })
    );
  try {
    const crossOrigin = await executeFromOrigin('http://evil.example');
    assert.equal(crossOrigin.status, 403);
    const crossOriginBody = (await crossOrigin.json()) as { error?: string };
    assert.match(crossOriginBody.error ?? '', /cross-origin requests are not allowed/i);
    const [crossOriginEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(crossOriginEntry, 'a cross-origin execute request is audited');
    assert.equal(crossOriginEntry.action, 'composio.action.refused');
    const crossOriginDetail = parseAuditDetail(crossOriginEntry.detail);
    assert.equal(crossOriginDetail.projectId, projectId);
    assert.equal(crossOriginDetail.toolkit, 'vercel');
    assert.equal(crossOriginDetail.toolSlug, toolSlug);
    assert.match(String(crossOriginDetail.reason ?? ''), /cross-origin requests are not allowed/i);

    const invalidOrigin = await executeFromOrigin('not-a-valid-origin');
    assert.equal(invalidOrigin.status, 403);
    const invalidOriginBody = (await invalidOrigin.json()) as { error?: string };
    assert.match(invalidOriginBody.error ?? '', /invalid request origin/i);
    const [invalidOriginEntry] = await listAudit(testUser.workspaceId, 1);
    assert.ok(invalidOriginEntry, 'an execute request with an invalid origin is audited');
    assert.equal(invalidOriginEntry.action, 'composio.action.refused');
    const invalidOriginDetail = parseAuditDetail(invalidOriginEntry.detail);
    assert.equal(invalidOriginDetail.projectId, projectId);
    assert.equal(invalidOriginDetail.toolkit, 'vercel');
    assert.equal(invalidOriginDetail.toolSlug, toolSlug);
    assert.match(String(invalidOriginDetail.reason ?? ''), /invalid request origin/i);
    assert.equal(fetchCalls, 0, 'origin refusals never reach Composio');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
  }
});

test('GET /api/audit returns refused and failed Composio action entries for the workspace', async () => {
  const refusedDetail = JSON.stringify({
    projectId,
    toolkit: 'vercel',
    toolSlug: 'VERCEL_GET_DEPLOY',
    reason: 'Origin header is required.',
  });
  const failedDetail = JSON.stringify({
    projectId,
    toolkit: 'vercel',
    toolSlug: 'VERCEL_GET_PROJECTS',
    reason: 'Composio reported that the action failed.',
  });
  const other = await createAccount({
    email: 'composio-route-audit-reader@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Composio Route Audit Reader',
  });
  await recordAudit(testUser.workspaceId, testUser.id, 'composio.action.refused', refusedDetail);
  await recordAudit(testUser.workspaceId, testUser.id, 'composio.action.failed', failedDetail);
  await recordAudit(
    other.workspaceId,
    other.id,
    'composio.action.refused',
    JSON.stringify({ projectId: 'proj-other', toolkit: 'vercel', toolSlug: 'VERCEL_GET_PROJECTS', reason: 'Other workspace entry' })
  );

  const unauthorized = await auditGET(new Request('http://localhost/api/audit'));
  assert.equal(unauthorized.status, 401);

  const response = await auditGET(
    new Request('http://localhost/api/audit', { headers: { cookie } })
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = (await response.json()) as {
    workspaceId?: string;
    entries?: Array<{ action?: string; detail?: string }>;
  };
  assert.equal(body.workspaceId, testUser.workspaceId);
  const entries = body.entries ?? [];
  assert.ok(
    entries.some((entry) => entry.action === 'composio.action.refused' && entry.detail === refusedDetail),
    'the refused Composio action is returned'
  );
  assert.ok(
    entries.some((entry) => entry.action === 'composio.action.failed' && entry.detail === failedDetail),
    'the failed Composio action is returned'
  );
  assert.equal(
    entries.some((entry) => entry.detail?.includes('Other workspace entry')),
    false,
    'audit entries stay scoped to the workspace'
  );
});

test('POST /api/composio suggest sends only task-matched tools to the model', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  const savedOllamaKey = process.env.OLLAMA_API_KEY;
  process.env.COMPOSIO_API_KEY = 'composio-route-key';
  process.env.OLLAMA_API_KEY = 'ollama-route-key';
  const originalFetch = globalThis.fetch;
  const catalog = [
    ...Array.from({ length: 30 }, (_, index) => ({
      slug: `VERCEL_CREATE_DNS_RECORD_${index}`,
      name: `Create DNS record ${index}`,
      description: 'Create a DNS record',
      input_parameters: { type: 'object', properties: { name: { type: 'string' } } },
    })),
    {
      slug: 'VERCEL_GET_PROJECTS',
      name: 'Get projects',
      description: 'List the projects in the account',
      input_parameters: { type: 'object', properties: {} },
    },
  ];
  let sentTools: Array<{ slug?: string }> = [];
  let replyTool = 'VERCEL_GET_PROJECTS';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [{ id: 'ca_vercel_route', toolkit: { slug: 'vercel' }, status: 'ACTIVE' }],
      });
    }
    if (url.startsWith(`${COMPOSIO_API_BASE}/tools?`)) {
      return jsonResponse({ items: catalog });
    }
    const parsedUrl = new URL(url);
    if (parsedUrl.origin === 'https://ollama.com' && parsedUrl.pathname === '/api/chat' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body)) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userPrompt = JSON.parse(
        payload.messages?.find((message) => message.role === 'user')?.content ?? '{}'
      ) as { tools?: Array<{ slug?: string }> };
      sentTools = userPrompt.tools ?? [];
      return jsonResponse({
        model: 'glm-5.3-flash',
        message: {
          role: 'assistant',
          content: JSON.stringify({
            toolSlug: replyTool,
            arguments: {},
            explanation: 'Lists the projects',
          }),
        },
        done: true,
        prompt_eval_count: 10,
        eval_count: 5,
      });
    }
    throw new Error(`Unexpected request ${url}`);
  }) as typeof fetch;
  const askForSuggestion = () =>
    POST(
      new Request('http://localhost/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie, origin: 'http://localhost' },
        body: JSON.stringify({
          action: 'suggest',
          toolkit: 'vercel',
          projectId,
          task: 'List my projects',
        }),
      })
    );
  try {
    const response = await askForSuggestion();
    const body = (await response.json()) as {
      suggestion?: { toolSlug?: string; toolName?: string; approvalToken?: string };
      error?: string;
    };
    assert.equal(response.status, 200, body.error);
    assert.equal(body.suggestion?.toolSlug, 'VERCEL_GET_PROJECTS');
    assert.equal(body.suggestion?.toolName, 'Get projects');
    assert.match(body.suggestion?.approvalToken ?? '', /^[\w-]+\.[\w-]+$/);
    assert.deepEqual(sentTools.map((tool) => tool.slug), ['VERCEL_GET_PROJECTS']);
    assert.equal(catalog.length, 31, 'the catalog is much larger than the shortlist');

    // A tool that exists in the catalog but was not sent to the model is refused.
    replyTool = 'VERCEL_CREATE_DNS_RECORD_0';
    const rejected = await askForSuggestion();
    assert.equal(rejected.status, 502);
    const rejectedBody = (await rejected.json()) as { error?: string };
    assert.match(rejectedBody.error ?? '', /outside the available tool list/);
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
    if (savedOllamaKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = savedOllamaKey;
  }
});
