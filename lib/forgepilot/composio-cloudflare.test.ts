import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPOSIO_API_BASE,
  executeComposioAction,
  executeComposioProxy,
  getComposioTools,
} from './composio';
import {
  CLOUDFLARE_API_KEY_COMPOSIO_DEPLOY_TOOL,
  CLOUDFLARE_COMPOSIO_DEPLOY_TOOL,
  checkComposioCloudflareToken,
  checkComposioCloudflareTokenCached,
  deleteCloudflareWorkerThroughComposio,
  deployWorkerThroughComposio,
  inspectComposioCloudflareConnection,
  isComposioCloudflareAccountToolkit,
  listCloudflareWorkersThroughComposio,
  listComposioCloudflareAccounts,
  resetCloudflareTokenCheckCacheForTests,
  resolveComposioCloudflareConnection,
  retireReplacedCloudflareConnections,
  type ComposioCloudflareConnection,
} from './composio-cloudflare';
import { buildPublishedWorkerApiParts } from './published-worker';
import type { CompiledPublishedApi } from './published-api';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const connection: ComposioCloudflareConnection = {
  apiKey: 'composio-server-key',
  userId: 'fp_user_1',
  connectedAccountId: 'ca_cf_1',
  displayName: 'Member Cloudflare',
  toolkit: 'cloudflare',
};

test('executeComposioAction targets the connected account directly with exact arguments', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    return json({ successful: true, data: { deployed: true } });
  }) as typeof fetch;

  const data = await executeComposioAction({
    apiKey: 'composio-server-key',
    userId: 'fp_user_1',
    connectedAccountId: 'ca_cf_1',
    toolSlug: CLOUDFLARE_COMPOSIO_DEPLOY_TOOL,
    arguments: { account_id: 'acct_1', script_name: 'multi-agent1-preview-demo' },
    fetchImpl,
  });

  assert.deepEqual(data, { deployed: true });
  assert.equal(
    capturedUrl,
    `${COMPOSIO_API_BASE}/tools/execute/CLOUDFLARE_DEPLOY_WORKER_SCRIPT`
  );
  assert.equal(capturedInit?.method, 'POST');
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get('x-api-key'), 'composio-server-key');
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    user_id: 'fp_user_1',
    connected_account_id: 'ca_cf_1',
    arguments: { account_id: 'acct_1', script_name: 'multi-agent1-preview-demo' },
  });

  const failedFetch = (async () =>
    json({ successful: false, error: 'expired connection' })) as typeof fetch;
  await assert.rejects(
    () =>
      executeComposioAction({
        apiKey: 'composio-server-key',
        userId: 'fp_user_1',
        connectedAccountId: 'ca_cf_1',
        toolSlug: CLOUDFLARE_COMPOSIO_DEPLOY_TOOL,
        arguments: {},
        fetchImpl: failedFetch,
      }),
    /expired connection/
  );
});

test('executeComposioProxy requires a relative endpoint and returns the upstream status', async () => {
  let capturedUrl = '';
  let payload: Record<string, unknown> | null = null;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return json({ status: 201, data: { success: true, result: { id: 'acct_1' } } });
  }) as typeof fetch;

  const result = await executeComposioProxy({
    apiKey: 'composio-server-key',
    userId: 'fp_user_1',
    connectedAccountId: 'ca_cf_1',
    endpoint: '/accounts',
    method: 'GET',
    fetchImpl,
  });

  assert.equal(capturedUrl, `${COMPOSIO_API_BASE}/tools/execute/proxy`);
  assert.deepEqual(result, {
    status: 201,
    data: { success: true, result: { id: 'acct_1' } },
  });
  assert.deepEqual(payload, {
    user_id: 'fp_user_1',
    connected_account_id: 'ca_cf_1',
    endpoint: '/accounts',
    method: 'GET',
  });

  for (const endpoint of [
    'https://api.cloudflare.com/client/v4/accounts',
    '//evil.example/accounts',
    'accounts',
  ]) {
    await assert.rejects(
      () =>
        executeComposioProxy({
          apiKey: 'composio-server-key',
          userId: 'fp_user_1',
          connectedAccountId: 'ca_cf_1',
          endpoint,
          method: 'GET',
          fetchImpl,
        }),
      /relative path/
    );
  }
});

test('getComposioTools follows next_cursor pages and keeps only toolkit tools', async () => {
  const requested: string[] = [];
  let sessionBody: Record<string, unknown> | null = null;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith('/tool_router/session')) {
      sessionBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return json({ session_id: 'sess_1' });
    }
    if (url.includes('cursor=c1')) {
      return json({
        items: [
          { slug: 'CLOUDFLARE_API_KEY_LIST_ACCOUNTS', name: 'List accounts', description: 'List' },
          { slug: 'OTHER_TOOL', name: 'Other' },
        ],
        next_cursor: null,
      });
    }
    return json({
      items: [
        { slug: 'CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT', name: 'Deploy Worker' },
      ],
      next_cursor: 'c1',
    });
  }) as typeof fetch;

  const result = await getComposioTools({
    apiKey: 'composio-server-key',
    userId: 'fp_user_1',
    toolkit: 'cloudflare',
    fetchImpl,
  });

  assert.equal(result.sessionId, 'sess_1');
  assert.deepEqual(
    result.tools.map((tool) => tool.slug),
    ['CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT', 'CLOUDFLARE_API_KEY_LIST_ACCOUNTS']
  );
  assert.deepEqual(sessionBody, {
    user_id: 'fp_user_1',
    toolkits: { enable: ['cloudflare_api_key'] },
  });
  const pages = requested.filter((url) => url.includes('/tools'));
  assert.equal(pages.length, 2);
  assert.match(pages[0], /limit=100/);
  assert.match(pages[1], /cursor=c1/);
});

test('resolveComposioCloudflareConnection uses the member scoped user and requires an active connection', async () => {
  const seenUrls: string[] = [];
  const withConnection = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return json({
      items: [
        {
          id: 'ca_cf_1',
          toolkit: { slug: 'cloudflare' },
          status: 'ACTIVE',
          state: { val: { displayName: 'Member Cloudflare' } },
        },
        {
          id: 'ca_gh_1',
          toolkit: { slug: 'github' },
          status: 'ACTIVE',
        },
      ],
    });
  }) as typeof fetch;

  const resolved = await resolveComposioCloudflareConnection({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    env: {
      COMPOSIO_API_KEY: 'composio-server-key',
      COMPOSIO_AUTH_CONFIG_CLOUDFLARE: 'ac_cf',
    },
    fetchImpl: withConnection,
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.connection.connectedAccountId, 'ca_cf_1');
    assert.equal(resolved.connection.displayName, 'Member Cloudflare');
    assert.equal(resolved.connection.apiKey, 'composio-server-key');
    assert.equal(resolved.connection.toolkit, 'cloudflare');
    assert.match(resolved.connection.userId, /^fp_[a-f0-9]{40}$/);
  }
  assert.equal(new URL(seenUrls[0]).searchParams.get('user_ids') !== null, true);

  const notConnected = await resolveComposioCloudflareConnection({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    env: { COMPOSIO_API_KEY: 'composio-server-key' },
    fetchImpl: (async () =>
      json({
        items: [{ id: 'ca_gh_1', toolkit: { slug: 'github' }, status: 'ACTIVE' }],
      })) as typeof fetch,
  });
  assert.equal(notConnected.ok, false);
  if (!notConnected.ok) {
    assert.equal(notConnected.code, 'not_connected');
    assert.match(notConnected.detail, /No active Cloudflare connection/);
    assert.match(
      notConnected.detail,
      /Connect Cloudflare or Reconnect Cloudflare on the Deployment page/
    );
    assert.doesNotMatch(notConnected.detail, /Integrations/);
  }

  const notConfigured = await resolveComposioCloudflareConnection({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    env: {},
    fetchImpl: withConnection,
  });
  assert.equal(notConfigured.ok, false);
  if (!notConfigured.ok) {
    assert.equal(notConfigured.code, 'not_configured');
    assert.match(notConfigured.detail, /COMPOSIO_API_KEY/);
  }
});

test('reconnecting Cloudflare retires older Cloudflare connections but keeps the new one and other services', async () => {
  const deletes: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/connected_accounts') && (!init?.method || init.method === 'GET')) {
      return json({
        items: [
          { id: 'ca_new', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
          { id: 'ca_old', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
          { id: 'ca_legacy', toolkit: { slug: 'cloudflare' }, status: 'ACTIVE' },
          { id: 'ca_gh', toolkit: { slug: 'github' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url.pathname.includes('/connected_accounts/') && init?.method === 'DELETE') {
      assert.equal(url.searchParams.get('revoke_on_delete'), 'true');
      deletes.push(url.pathname.split('/').pop() ?? '');
      return json({ success: true });
    }
    throw new Error(`Unexpected request ${url.toString()}`);
  }) as typeof fetch;

  const result = await retireReplacedCloudflareConnections({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    replacementId: 'ca_new',
    env: { COMPOSIO_API_KEY: 'composio-server-key' },
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.removedIds, ['ca_old', 'ca_legacy']);
  assert.deepEqual(result.failedIds, []);
  assert.deepEqual(deletes, ['ca_old', 'ca_legacy']);
  assert.match(result.detail, /Removed 2 older Cloudflare connection/);
});

test('only an active Cloudflare replacement triggers removal of older connections', async () => {
  const accounts = [
    { id: 'ca_old', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: null },
    { id: 'ca_new', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: null },
    { id: 'ca_inactive', toolkit: 'cloudflare_api_key', status: 'INITIALIZING', displayName: null, createdAt: null },
    { id: 'ca_gh', toolkit: 'github', status: 'ACTIVE', displayName: null, createdAt: null },
  ];
  const deletes: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deletes.push(String(input));
      return json({ success: true });
    }
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;
  const base = {
    workspaceId: 'ws_1',
    userId: 'usr_1',
    env: { COMPOSIO_API_KEY: 'composio-server-key' },
    accounts,
    fetchImpl,
  };

  for (const replacementId of ['', 'ca_missing', 'ca_inactive', 'ca_gh']) {
    const result = await retireReplacedCloudflareConnections({ ...base, replacementId });
    assert.equal(result.ok, false);
    assert.deepEqual(result.removedIds, []);
    assert.deepEqual(result.failedIds, []);
  }
  assert.deepEqual(deletes, []);

  const notConfigured = await retireReplacedCloudflareConnections({
    ...base,
    replacementId: 'ca_new',
    env: {},
  });
  assert.equal(notConfigured.ok, false);
  assert.match(notConfigured.detail, /COMPOSIO_API_KEY/);
});

test('a failed old-connection delete is reported instead of hidden', async () => {
  const accounts = [
    { id: 'ca_new', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: null },
    { id: 'ca_old', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: null },
    { id: 'ca_old_2', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: null },
  ];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      if (String(input).includes('ca_old?')) return json({ error: 'nope' }, 500);
      return json({ success: true });
    }
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;

  const result = await retireReplacedCloudflareConnections({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    replacementId: 'ca_new',
    env: { COMPOSIO_API_KEY: 'composio-server-key' },
    accounts,
    fetchImpl,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.removedIds, ['ca_old_2']);
  assert.deepEqual(result.failedIds, ['ca_old']);
  assert.match(result.detail, /could not remove 1 older Cloudflare connection/);
});

test('cleanup can keep the newest active Cloudflare connection when no id was returned', async () => {
  const deletes: string[] = [];
  const accounts = [
    { id: 'ca_old', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'ca_new', toolkit: 'cloudflare_api_key', status: 'ACTIVE', displayName: null, createdAt: '2026-01-02T00:00:00.000Z' },
    { id: 'ca_legacy', toolkit: 'cloudflare', status: 'ACTIVE', displayName: null, createdAt: '2026-01-03T00:00:00.000Z' },
  ];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deletes.push(String(input).match(/connected_accounts\/([^?]+)/)?.[1] ?? '');
      return json({ success: true });
    }
    throw new Error(`Unexpected request ${String(input)}`);
  }) as typeof fetch;

  const result = await retireReplacedCloudflareConnections({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    replacementId: '',
    keepNewestActive: true,
    env: { COMPOSIO_API_KEY: 'composio-server-key' },
    accounts,
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.removedIds, ['ca_old', 'ca_legacy']);
  assert.deepEqual(deletes, ['ca_old', 'ca_legacy']);
});

test('resolveComposioCloudflareConnection prefers the newest active token connection', async () => {
  const resolved = await resolveComposioCloudflareConnection({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    env: { COMPOSIO_API_KEY: 'composio-server-key' },
    fetchImpl: (async () =>
      json({
        items: [
          { id: 'ca_old', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE', created_at: '2026-12-23T01:00:00.000Z' },
          { id: 'ca_new', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE', created_at: '2026-12-23T02:00:00.000Z' },
          { id: 'ca_legacy', toolkit: { slug: 'cloudflare' }, status: 'ACTIVE', created_at: '2026-12-23T03:00:00.000Z' },
        ],
      })) as typeof fetch,
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.connection.connectedAccountId, 'ca_new');
});

test('API-token Cloudflare connections resolve first and deploy with the cloudflare_api_key tool', async () => {
  assert.equal(isComposioCloudflareAccountToolkit('cloudflare'), true);
  assert.equal(isComposioCloudflareAccountToolkit('cloudflare_api_key'), true);
  assert.equal(isComposioCloudflareAccountToolkit('github'), false);

  const resolved = await resolveComposioCloudflareConnection({
    workspaceId: 'ws_1',
    userId: 'usr_1',
    env: {
      COMPOSIO_API_KEY: 'composio-server-key',
      COMPOSIO_AUTH_CONFIG_CLOUDFLARE: 'ac_cf',
    },
    fetchImpl: (async () =>
      json({
        items: [
          { id: 'ca_cf_legacy', toolkit: { slug: 'cloudflare' }, status: 'ACTIVE' },
          { id: 'ca_cf_token', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      })) as typeof fetch,
  });
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  assert.equal(resolved.connection.connectedAccountId, 'ca_cf_token');
  assert.equal(resolved.connection.toolkit, 'cloudflare_api_key');

  const directUrls: string[] = [];
  const workerName = 'multi-agent1-preview-proj-token';
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (
      url.startsWith(`${COMPOSIO_API_BASE}/tools/execute/`) &&
      url !== `${COMPOSIO_API_BASE}/tools/execute/proxy`
    ) {
      directUrls.push(url);
      if (url !== `${COMPOSIO_API_BASE}/tools/execute/${CLOUDFLARE_API_KEY_COMPOSIO_DEPLOY_TOOL}`) {
        throw new Error(`Unexpected tool ${url}`);
      }
      return json({ successful: true, data: { success: true } });
    }
    const payload = JSON.parse(String(init?.body)) as { endpoint: string };
    if (payload.endpoint.endsWith('/workers/subdomain')) {
      return json({ status: 200, data: { success: true, result: { subdomain: 'member-team' } } });
    }
    return json({ status: 200, data: { success: true, result: { enabled: true } } });
  }) as typeof fetch;

  const deployed = await deployWorkerThroughComposio({
    connection: resolved.connection,
    accountId: 'acct_1',
    workerName,
    scriptContent: 'export default {}',
    compatibilityDate: '2026-12-01',
    fetchImpl,
  });
  assert.equal(deployed.ok, true);
  if (deployed.ok) assert.equal(deployed.subdomain, 'member-team');
  assert.deepEqual(directUrls, [
    `${COMPOSIO_API_BASE}/tools/execute/${CLOUDFLARE_API_KEY_COMPOSIO_DEPLOY_TOOL}`,
  ]);

  const rejected = await deployWorkerThroughComposio({
    connection: resolved.connection,
    accountId: 'acct_1',
    workerName,
    scriptContent: 'export default {}',
    compatibilityDate: '2026-12-01',
    fetchImpl: (async () =>
      json({
        successful: true,
        data: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      })) as typeof fetch,
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.match(rejected.detail, /connected API token/);
    assert.match(rejected.detail, /revoked or expired/);
    assert.match(rejected.detail, /Click Reconnect Cloudflare/);
  }
});

test('a read-only Cloudflare token is flagged with the missing Workers Scripts Edit permission', async () => {
  let probe: Record<string, unknown> | null = null;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    probe = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return json({
      status: 403,
      data: { success: false, errors: [{ message: 'No access to the specified resource.' }] },
    });
  }) as typeof fetch;

  const check = await checkComposioCloudflareToken({
    connection: { ...connection, toolkit: 'cloudflare_api_key' },
    accountId: 'acct_1',
    fetchImpl,
  });

  assert.equal(check.ok, false);
  assert.deepEqual(check.missingPermissions, ['Workers Scripts: Edit']);
  assert.equal(check.tokenRejected, false);
  assert.match(check.detail, /missing Workers Scripts: Edit/);
  assert.match(check.detail, /Click Reconnect Cloudflare/);
  assert.match(check.detail, /Account Settings: Read/);
  const sent = probe as Record<string, unknown> | null;
  assert.equal(sent?.method, 'POST');
  assert.equal(sent?.connected_account_id, 'ca_cf_1');
  assert.deepEqual(sent?.body, { enabled: true });
  assert.match(
    String(sent?.endpoint),
    /^\/accounts\/acct_1\/workers\/scripts\/multi-agent1-permission-probe-[a-f0-9]+\/subdomain$/
  );
});

test('the token check passes only when Cloudflare reports the probe Worker as missing', async () => {
  const fetchImpl = (async () =>
    json({
      status: 404,
      data: {
        success: false,
        errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }],
      },
    })) as typeof fetch;

  const check = await checkComposioCloudflareToken({
    connection,
    accountId: 'acct_1',
    fetchImpl,
  });
  assert.equal(check.ok, true);
  assert.deepEqual(check.missingPermissions, []);
  assert.equal(check.tokenRejected, false);

  // Only code 10007 proves the probe passed; another 404 stays unchecked.
  const otherNotFound = await checkComposioCloudflareToken({
    connection,
    accountId: 'acct_1',
    fetchImpl: (async () =>
      json({
        status: 404,
        data: { success: false, errors: [{ code: 1001, message: 'Not found' }] },
      })) as typeof fetch,
  });
  assert.equal(otherNotFound.ok, true);
  assert.deepEqual(otherNotFound.missingPermissions, []);

  // A provider failure must not be mistaken for a missing permission.
  const unavailable = await checkComposioCloudflareToken({
    connection,
    accountId: 'acct_1',
    fetchImpl: (async () => json({ status: 500, data: { success: false } })) as typeof fetch,
  });
  assert.equal(unavailable.ok, true);
});

test('the token check cache reuses a result per connection and rechecks after a minute', async () => {
  resetCloudflareTokenCheckCacheForTests();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return json({
      status: 403,
      data: { success: false, errors: [{ message: 'No access to the specified resource.' }] },
    });
  }) as typeof fetch;

  const first = await checkComposioCloudflareTokenCached({
    connection,
    accountId: 'acct_cache',
    fetchImpl,
    now: 1_000,
  });
  const second = await checkComposioCloudflareTokenCached({
    connection,
    accountId: 'acct_cache',
    fetchImpl,
    now: 2_000,
  });
  assert.equal(calls, 1, 'a second page load inside the window reuses the check');
  assert.deepEqual(second, first);

  await checkComposioCloudflareTokenCached({
    connection,
    accountId: 'acct_cache',
    fetchImpl,
    now: 61_001,
  });
  assert.equal(calls, 2, 'the check runs again once the window expires');
  resetCloudflareTokenCheckCacheForTests();
});

test('the token check reports a revoked token separately from a missing permission', async () => {
  const check = await checkComposioCloudflareToken({
    connection,
    accountId: 'acct_1',
    fetchImpl: (async () =>
      json({
        status: 401,
        data: { success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] },
      })) as typeof fetch,
  });

  assert.equal(check.ok, false);
  assert.equal(check.tokenRejected, true);
  assert.deepEqual(check.missingPermissions, []);
  assert.match(check.detail, /revoked or expired/);
  assert.match(check.detail, /Click Reconnect Cloudflare/);
});

test('inspectComposioCloudflareConnection checks every listed account', async () => {
  resetCloudflareTokenCheckCacheForTests();
  const probes: string[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as { method: string; endpoint: string };
    if (payload.method === 'GET' && payload.endpoint === '/accounts') {
      return json({
        status: 200,
        data: {
          success: true,
          result: [
            { id: 'acct_1', name: 'Personal' },
            { id: 'acct_2', name: 'Team' },
          ],
        },
      });
    }
    if (payload.method === 'POST') {
      probes.push(payload.endpoint);
      if (payload.endpoint.includes('/accounts/acct_1/')) {
        return json({
          status: 404,
          data: {
            success: false,
            errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }],
          },
        });
      }
      return json({
        status: 403,
        data: { success: false, errors: [{ message: 'No access to the specified resource.' }] },
      });
    }
    throw new Error(`Unexpected proxy call ${payload.method} ${payload.endpoint}`);
  }) as typeof fetch;

  const inspection = await inspectComposioCloudflareConnection({ connection, fetchImpl });

  assert.equal(inspection.accounts.length, 2);
  assert.equal(inspection.accounts[0].tokenCheck?.ok, true);
  assert.equal(inspection.accounts[1].tokenCheck?.ok, false);
  assert.deepEqual(inspection.accounts[1].tokenCheck?.missingPermissions, [
    'Workers Scripts: Edit',
  ]);
  assert.equal(inspection.tokenCheck?.ok, false);
  assert.deepEqual(inspection.tokenCheck?.missingPermissions, ['Workers Scripts: Edit']);
  assert.match(inspection.detail, /missing Workers Scripts: Edit/);
  assert.equal(probes.length, 2);
  assert.match(
    probes[0],
    /^\/accounts\/acct_1\/workers\/scripts\/multi-agent1-permission-probe-[a-f0-9]+\/subdomain$/
  );
  assert.match(
    probes[1],
    /^\/accounts\/acct_2\/workers\/scripts\/multi-agent1-permission-probe-[a-f0-9]+\/subdomain$/
  );
});

test('listComposioCloudflareAccounts reads the connected account Cloudflare accounts through the proxy', async () => {
  let payload: Record<string, unknown> | null = null;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return json({
      status: 200,
      data: {
        success: true,
        result: [
          { id: 'acct_1', name: 'Personal' },
          { id: 'acct_2' },
          { id: '' },
        ],
      },
    });
  }) as typeof fetch;

  const accounts = await listComposioCloudflareAccounts({ connection, fetchImpl });
  assert.deepEqual(accounts, [
    { id: 'acct_1', name: 'Personal' },
    { id: 'acct_2', name: 'acct_2' },
  ]);
  const sent = payload as Record<string, unknown> | null;
  assert.equal(sent?.endpoint, '/accounts');
  assert.equal(sent?.connected_account_id, 'ca_cf_1');
});

test('a revoked connected token during account lookup names the reconnect step', async () => {
  const fetchImpl = (async () =>
    json({
      status: 403,
      data: { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] },
    })) as typeof fetch;

  await assert.rejects(
    () =>
      listComposioCloudflareAccounts({
        connection: { ...connection, toolkit: 'cloudflare_api_key' },
        fetchImpl,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /connected API token/);
      assert.match(error.message, /revoked or expired/);
      assert.match(error.message, /Click Reconnect Cloudflare/);
      assert.match(error.message, /Workers Scripts: Edit/);
      assert.match(error.message, /Account Settings: Read/);
      assert.doesNotMatch(error.message, /CLOUDFLARE_API_TOKEN|Custom web addresses/);
      return true;
    }
  );
});

test('a read-only token upload failure is explained without raw provider JSON', async () => {
  const cloudflareBody = JSON.stringify(
    {
      result: null,
      success: false,
      errors: [{ message: 'No access to the specified resource.' }],
      messages: [],
      // Forces the 240-character Composio error slice to cut the JSON object
      // after the message, so the text fallback is exercised.
      debug: 'x'.repeat(200),
    },
    null,
    2
  );
  const rawFailure = `Failed to deploy Cloudflare Worker script. HTTP status: 403. Response: ${cloudflareBody}`;
  const fetchImpl = (async (input: string | URL | Request) => {
    assert.match(String(input), /\/tools\/execute\//);
    return json({ successful: false, error: rawFailure });
  }) as typeof fetch;

  const denied = await deployWorkerThroughComposio({
    connection: { ...connection, toolkit: 'cloudflare_api_key' },
    accountId: 'acct_1',
    workerName: 'multi-agent1-preview-proj-demo',
    scriptContent: 'export default {}',
    compatibilityDate: '2026-12-01',
    fetchImpl,
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.match(denied.detail, /Cloudflare rejected the Worker upload/);
    assert.match(denied.detail, /lacks a needed permission/);
    assert.match(denied.detail, /Workers Scripts: Edit/);
    assert.match(denied.detail, /Click Reconnect Cloudflare/);
    assert.match(denied.detail, /No access to the specified resource/);
    assert.doesNotMatch(
      denied.detail,
      /"result": null|Failed to deploy Cloudflare Worker script/
    );
  }
});

test('deployWorkerThroughComposio uploads through the tool, enables workers.dev and returns the subdomain', async () => {
  const directCalls: Array<Record<string, unknown>> = [];
  const proxyCalls: Array<Record<string, unknown>> = [];
  const workerName = 'multi-agent1-preview-proj-demo';
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${COMPOSIO_API_BASE}/tools/execute/${CLOUDFLARE_COMPOSIO_DEPLOY_TOOL}`) {
      directCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ successful: true, data: { ok: true } });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/proxy`) {
      const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      proxyCalls.push(payload);
      if (String(payload.endpoint).endsWith('/workers/subdomain')) {
        return json({
          status: 200,
          data: { success: true, result: { subdomain: 'member-team' } },
        });
      }
      return json({ status: 200, data: { success: true, result: { enabled: true } } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }) as typeof fetch;

  const deployed = await deployWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName,
    scriptContent: 'export default { fetch() { return new Response("ok"); } }',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    fetchImpl,
  });

  assert.equal(deployed.ok, true);
  if (deployed.ok) {
    assert.equal(deployed.subdomain, 'member-team');
    assert.match(deployed.detail, /Composio deployed the Worker/);
  }
  assert.deepEqual(directCalls, [
    {
      user_id: 'fp_user_1',
      connected_account_id: 'ca_cf_1',
      arguments: {
        account_id: 'acct_1',
        script_name: workerName,
        script_content: 'export default { fetch() { return new Response("ok"); } }',
        compatibility_date: '2026-12-01',
        compatibility_flags: ['nodejs_compat'],
      },
    },
  ]);
  assert.deepEqual(
    proxyCalls.map((call) => `${call.method} ${call.endpoint}`),
    [
      `POST /accounts/acct_1/workers/scripts/${workerName}/subdomain`,
      'GET /accounts/acct_1/workers/subdomain',
    ]
  );
});

test('deployWorkerThroughComposio returns plain failure detail and refuses foreign Worker names', async () => {
  const rejectedFetch = (async (input: string | URL | Request) => {
    if (String(input).includes(`/tools/execute/${CLOUDFLARE_COMPOSIO_DEPLOY_TOOL}`)) {
      return json({ successful: true, data: { ok: true } });
    }
    return json({
      status: 403,
      data: {
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }],
      },
    });
  }) as typeof fetch;

  const rejected = await deployWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName: 'multi-agent1-preview-proj-demo',
    scriptContent: 'export default {}',
    compatibilityDate: '2026-12-01',
    fetchImpl: rejectedFetch,
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.match(rejected.detail, /connected API token/);
    assert.match(rejected.detail, /revoked or expired/);
    assert.match(rejected.detail, /Click Reconnect Cloudflare/);
  }

  let called = false;
  const unexpectedFetch = (async () => {
    called = true;
    return json({});
  }) as typeof fetch;
  const invalid = await deployWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName: 'platform-production-worker',
    scriptContent: 'export default {}',
    compatibilityDate: '2026-12-01',
    fetchImpl: unexpectedFetch,
  });
  assert.equal(invalid.ok, false);
  assert.equal(called, false);
});

test('preview list and delete through Composio keep only platform preview Workers', async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as {
      method: string;
      endpoint: string;
    };
    if (payload.method === 'GET') {
      return json({
        status: 200,
        data: {
          success: true,
          result: [
            { id: 'multi-agent1-preview-proj-demo', modified_on: '2026-12-01T00:00:00.000Z' },
            { id: 'multi-agent1', modified_on: '2026-12-01T00:00:00.000Z' },
            { id: 'unrelated-preview-x' },
            { id: 'multi-agent1-preview-proj-two', modified_on: null },
          ],
        },
      });
    }
    if (payload.method === 'DELETE') {
      return json({ status: 200, data: { success: true, result: { id: 'deleted' } } });
    }
    return json({ status: 500, data: { success: false } });
  }) as typeof fetch;

  const listed = await listCloudflareWorkersThroughComposio({
    connection,
    accountId: 'acct_1',
    fetchImpl,
  });
  assert.equal(listed.ok, true);
  assert.equal(listed.total, 4);
  assert.deepEqual(
    listed.scripts.map((script) => script.name),
    ['multi-agent1-preview-proj-demo', 'multi-agent1-preview-proj-two']
  );

  const deleted = await deleteCloudflareWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName: 'multi-agent1-preview-proj-demo',
    fetchImpl,
  });
  assert.equal(deleted.deleted, true);

  const refused = await deleteCloudflareWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName: 'multi-agent1',
    fetchImpl,
  });
  assert.equal(refused.deleted, false);
  assert.match(refused.detail, /not a Worker this platform published/);

  const missing = await deleteCloudflareWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName: 'multi-agent1-preview-proj-demo',
    fetchImpl: (async () =>
      json({
        status: 404,
        data: {
          success: false,
          errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }],
        },
      })) as typeof fetch,
  });
  assert.equal(missing.deleted, true);
  assert.match(missing.detail, /already had no Worker/);

  const otherNotFound = await deleteCloudflareWorkerThroughComposio({
    connection,
    accountId: 'acct_1',
    workerName: 'multi-agent1-preview-proj-demo',
    fetchImpl: (async () =>
      json({
        status: 404,
        data: {
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }],
        },
      })) as typeof fetch,
  });
  assert.equal(otherNotFound.deleted, false);
  assert.match(otherNotFound.detail, /Authentication error/);
});

test('published Worker API runtime falls back to the platform origin when it has no PLATFORM binding', () => {
  const api = {
    routes: [{ path: '/api/hello', moduleId: 'm1', methods: ['GET'] }],
    moduleImports: {},
    modules: { m1: 'exports.GET = async () => new Response("ok");' },
    needsCrypto: false,
    needsPath: false,
  } as unknown as CompiledPublishedApi;

  const parts = buildPublishedWorkerApiParts(
    api,
    { projectId: 'proj_1', token: 'db-token' },
    { projectId: 'proj_1', token: 'env-token' },
    'https://network-x-ai.win'
  );

  assert.match(parts.definitions, /const PLATFORM_ORIGIN = "https:\/\/network-x-ai\.win";/);
  assert.match(parts.definitions, /fetch\(PLATFORM_ORIGIN \+ '\/api\/deploy\/app-env'/);
  assert.match(parts.definitions, /fetch\(PLATFORM_ORIGIN \+ '\/api\/deploy\/db'/);
  assert.match(parts.definitions, /const APP_ENV_CONFIG = \{/);
  assert.match(parts.definitions, /"projectId":"proj_1"/);
});
