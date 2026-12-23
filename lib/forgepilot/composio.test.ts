import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPOSIO_API_BASE,
  COMPOSIO_CONNECT_STATE_TTL_MS,
  appComposioToolkit,
  composioToolkitSlug,
  composioUserId,
  findActiveComposioAccount,
  isSupportedComposioToolkitSlug,
  createComposioApprovalToken,
  verifyComposioApprovalToken,
  createComposioConnectState,
  equalComposioConnectState,
  verifyComposioConnectState,
  createComposioConnectLink,
  executeComposioTool,
  getComposioTools,
  getComposioToolkits,
  isComposioToolkit,
  resolveComposioApiKey,
  resolveComposioAuthConfig,
} from './composio';

test('Composio user IDs are opaque and scoped by workspace and member', () => {
  const a = composioUserId('workspace-a', 'user-1');
  assert.match(a, /^fp_[a-f0-9]{40}$/);
  assert.notEqual(a, composioUserId('workspace-b', 'user-1'));
  assert.notEqual(a, composioUserId('workspace-a', 'user-2'));
});

test('only supported toolkits and non-placeholder server credentials resolve', () => {
  assert.equal(isComposioToolkit('github'), true);
  assert.equal(isComposioToolkit('arbitrary_toolkit'), false);
  assert.equal(resolveComposioApiKey({ COMPOSIO_API_KEY: 'MY_COMPOSIO_API_KEY' }), '');
  assert.equal(resolveComposioApiKey({ COMPOSIO_API_KEY: 'server-secret' }), 'server-secret');
  assert.equal(resolveComposioAuthConfig('github', { COMPOSIO_AUTH_CONFIG_GITHUB: 'your-config-id' }), '');
  assert.equal(resolveComposioAuthConfig('github', { COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_github' }), 'ac_github');
  assert.equal(getComposioToolkits({
    COMPOSIO_API_KEY: 'server-secret',
    COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_github',
    APP_URL: 'https://app.example',
  })[0].configured, true);
  assert.equal(getComposioToolkits({
    COMPOSIO_API_KEY: 'server-secret',
    COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_github',
  })[0].configured, false);
});

test('mapped toolkits resolve to their Composio slugs under the app toolkit key', () => {
  assert.equal(composioToolkitSlug('cloudflare'), 'cloudflare_api_key');
  assert.equal(composioToolkitSlug('netlify'), 'netlify_mcp');
  assert.equal(composioToolkitSlug('github'), 'github');
  assert.equal(appComposioToolkit('cloudflare_api_key'), 'cloudflare');
  assert.equal(appComposioToolkit('cloudflare'), 'cloudflare');
  assert.equal(appComposioToolkit('CLOUDFLARE_API_KEY'), 'cloudflare');
  assert.equal(appComposioToolkit('netlify_mcp'), 'netlify');
  assert.equal(appComposioToolkit('NETLIFY_MCP'), 'netlify');
  assert.equal(appComposioToolkit('slack'), 'slack');
  assert.equal(isSupportedComposioToolkitSlug('cloudflare_api_key'), true);
  assert.equal(isSupportedComposioToolkitSlug('cloudflare'), true);
  assert.equal(isSupportedComposioToolkitSlug('netlify_mcp'), true);
  assert.equal(isSupportedComposioToolkitSlug('unknown'), false);
});

test('every supported toolkit is configured when its auth config and APP_URL are set', () => {
  const toolkits = getComposioToolkits({
    COMPOSIO_API_KEY: 'server-secret',
    APP_URL: 'https://app.example',
    COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_github',
    COMPOSIO_AUTH_CONFIG_VERCEL: 'ac_vercel',
    COMPOSIO_AUTH_CONFIG_NETLIFY: 'ac_netlify',
    COMPOSIO_AUTH_CONFIG_RENDER: 'ac_render',
    COMPOSIO_AUTH_CONFIG_SLACK: 'ac_slack',
    COMPOSIO_AUTH_CONFIG_LINEAR: 'ac_linear',
    COMPOSIO_AUTH_CONFIG_GOOGLE_DRIVE: 'ac_googledrive',
    COMPOSIO_AUTH_CONFIG_CLOUDFLARE: 'ac_cloudflare',
  });
  assert.deepEqual(
    toolkits.map((toolkit) => toolkit.id),
    ['github', 'vercel', 'netlify', 'render', 'slack', 'linear', 'googledrive', 'cloudflare']
  );
  assert.equal(toolkits.every((toolkit) => toolkit.configured), true);
});

test('active account lookup normalizes mapped toolkits and prefers the current one', () => {
  const legacy = { id: 'ca_legacy', toolkit: 'cloudflare', status: 'ACTIVE' };
  const token = { id: 'ca_token', toolkit: 'cloudflare_api_key', status: 'ACTIVE' };
  assert.equal(findActiveComposioAccount([legacy], 'cloudflare')?.id, 'ca_legacy');
  assert.equal(findActiveComposioAccount([legacy, token], 'cloudflare')?.id, 'ca_token');
  assert.equal(findActiveComposioAccount([token, legacy], 'cloudflare')?.id, 'ca_token');
  assert.equal(findActiveComposioAccount([{ ...token, status: 'INITIALIZING' }], 'cloudflare'), null);
  assert.equal(findActiveComposioAccount([{ id: 'ca_gh', toolkit: 'github', status: 'ACTIVE' }], 'cloudflare'), null);
  const netlify = { id: 'ca_netlify', toolkit: 'netlify_mcp', status: 'ACTIVE' };
  assert.equal(findActiveComposioAccount([netlify], 'netlify')?.id, 'ca_netlify');
  assert.equal(findActiveComposioAccount([{ ...netlify, status: 'INITIATED' }], 'netlify'), null);
});

test('approval tokens bind exact user, toolkit, action, arguments, and expiry', () => {
  const token = createComposioApprovalToken({
    secret: 'server-secret',
    userId: 'user-a',
    projectId: 'project-a',
    toolkit: 'github',
    toolSlug: 'GITHUB_CREATE_A_REPO',
    arguments: { name: 'reviewed-repo' },
    now: 1_000,
  });
  const approved = verifyComposioApprovalToken({
    token, secret: 'server-secret', userId: 'user-a', projectId: 'project-a', toolkit: 'github',
    toolSlug: 'GITHUB_CREATE_A_REPO', now: 2_000,
  });
  assert.deepEqual(approved?.arguments, { name: 'reviewed-repo' });
  assert.equal(verifyComposioApprovalToken({ token, secret: 'server-secret', userId: 'user-b', projectId: 'project-a', toolkit: 'github', toolSlug: 'GITHUB_CREATE_A_REPO', now: 2_000 }), null);
  assert.equal(verifyComposioApprovalToken({ token, secret: 'server-secret', userId: 'user-a', projectId: 'project-b', toolkit: 'github', toolSlug: 'GITHUB_CREATE_A_REPO', now: 2_000 }), null);
  assert.equal(verifyComposioApprovalToken({ token, secret: 'server-secret', userId: 'user-a', projectId: 'project-a', toolkit: 'github', toolSlug: 'GITHUB_DELETE_REPO', now: 2_000 }), null);
  assert.equal(verifyComposioApprovalToken({ token, secret: 'server-secret', userId: 'user-a', projectId: 'project-a', toolkit: 'github', toolSlug: 'GITHUB_CREATE_A_REPO', now: 301_000 }), null);
  const [payload, signature] = token.split('.');
  const changedPayload = `${Buffer.from(JSON.stringify({ userId: 'user-a', projectId: 'project-a', toolkit: 'github', toolSlug: 'GITHUB_CREATE_A_REPO', arguments: { name: 'other-repo' }, expiresAt: 301_000 })).toString('base64url')}.${signature}`;
  assert.equal(verifyComposioApprovalToken({ token: changedPayload, secret: 'server-secret', userId: 'user-a', projectId: 'project-a', toolkit: 'github', toolSlug: 'GITHUB_CREATE_A_REPO', now: 2_000 }), null);
  assert.ok(payload);
});

test('connect callback state is signed, short-lived, and bound to member, workspace, and toolkit', () => {
  const state = createComposioConnectState({
    userId: 'user-a',
    workspaceId: 'ws-a',
    toolkit: 'cloudflare',
    secret: 'server-secret',
    now: 1_000,
  });
  const verified = verifyComposioConnectState({
    state,
    secret: 'server-secret',
    userId: 'user-a',
    workspaceId: 'ws-a',
    toolkit: 'cloudflare',
    now: 2_000,
  });
  assert.equal(verified?.toolkit, 'cloudflare');
  assert.equal(verified?.expiresAt, 1_000 + COMPOSIO_CONNECT_STATE_TTL_MS);
  assert.equal(equalComposioConnectState(state, state), true);
  assert.equal(equalComposioConnectState(state, `${state}x`), false);
  assert.equal(equalComposioConnectState(state, undefined), false);

  const checks = [
    { userId: 'user-b', workspaceId: 'ws-a', toolkit: 'cloudflare' as const, secret: 'server-secret', now: 2_000 },
    { userId: 'user-a', workspaceId: 'ws-b', toolkit: 'cloudflare' as const, secret: 'server-secret', now: 2_000 },
    { userId: 'user-a', workspaceId: 'ws-a', toolkit: 'github' as const, secret: 'server-secret', now: 2_000 },
    { userId: 'user-a', workspaceId: 'ws-a', toolkit: 'cloudflare' as const, secret: 'other-secret', now: 2_000 },
    { userId: 'user-a', workspaceId: 'ws-a', toolkit: 'cloudflare' as const, secret: 'server-secret', now: 1_000 + COMPOSIO_CONNECT_STATE_TTL_MS },
  ];
  for (const check of checks) {
    assert.equal(verifyComposioConnectState({ state, ...check }), null);
  }

  const [, signature] = state.split('.');
  const changedPayload = Buffer.from(
    JSON.stringify({
      nonce: 'changed',
      userId: 'user-b',
      workspaceId: 'ws-a',
      toolkit: 'cloudflare',
      expiresAt: 999_999,
    })
  ).toString('base64url');
  assert.equal(
    verifyComposioConnectState({
      state: `${changedPayload}.${signature}`,
      secret: 'server-secret',
      userId: 'user-b',
      workspaceId: 'ws-a',
      toolkit: 'cloudflare',
      now: 2_000,
    }),
    null
  );
});

test('connect link accepts only Composio HTTPS hosted URLs', async () => {
  const link = await createComposioConnectLink({
    apiKey: 'key', userId: 'opaque-user', authConfigId: 'ac_github', callbackUrl: 'https://app.example/deployment',
    fetchImpl: (async (input, init) => {
      assert.equal(String(input), `${COMPOSIO_API_BASE}/connected_accounts/link`);
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      assert.equal(body.user_id, 'opaque-user');
      assert.equal(body.callback_url, 'https://app.example/deployment');
      return Response.json({ redirect_url: 'https://connect.composio.dev/link/abc' });
    }) as typeof fetch,
  });
  assert.equal(link.redirectUrl, 'https://connect.composio.dev/link/abc');

  await assert.rejects(() => createComposioConnectLink({
    apiKey: 'key', userId: 'opaque-user', authConfigId: 'ac_github', callbackUrl: 'https://app.example/deployment',
    fetchImpl: (async () => Response.json({ redirect_url: 'https://attacker.example/oauth' })) as typeof fetch,
  }), /unexpected connection URL/);
});

test('execution rejects a tool slug not supplied by the selected toolkit before calling it', async () => {
  const urls: string[] = [];
  const fetchImpl = (async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'session-1' });
    if (url.includes('/tools?')) return Response.json({ items: [{ slug: 'GITHUB_CREATE_A_REPO', name: 'Create repository' }] });
    throw new Error('execute endpoint must not be called for an unlisted tool');
  }) as typeof fetch;

  await assert.rejects(() => executeComposioTool({
    apiKey: 'key', userId: 'user', toolkit: 'github', toolSlug: 'GITHUB_DELETE_REPO', arguments: {}, fetchImpl,
  }), /not available/);
  assert.equal(urls.some((url) => url.endsWith('/execute')), false);
});

test('tool discovery scopes sessions to the selected toolkit and filters other toolkits', async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, body });
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'session-2' });
    return Response.json({ items: [
      { slug: 'GITHUB_LIST_REPOSITORIES', name: 'List repositories', input_parameters: { type: 'object' } },
      { slug: 'SLACK_SEND_MESSAGE', name: 'Send message' },
    ] });
  }) as typeof fetch;

  const result = await getComposioTools({ apiKey: 'key', userId: 'user', toolkit: 'github', fetchImpl });
  assert.equal(result.sessionId, 'session-2');
  assert.deepEqual(result.tools.map((tool) => tool.slug), ['GITHUB_LIST_REPOSITORIES']);
  assert.deepEqual(requests[0]?.body, { user_id: 'user', toolkits: { enable: ['github'] } });
});

test('Cloudflare tool discovery enables the API-token toolkit and keeps its tools', async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, body });
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'session-cf' });
    return Response.json({ items: [
      { slug: 'CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT', name: 'Deploy Worker' },
      { slug: 'GITHUB_LIST_REPOSITORIES', name: 'List repositories' },
    ] });
  }) as typeof fetch;

  const result = await getComposioTools({ apiKey: 'key', userId: 'user', toolkit: 'cloudflare', fetchImpl });
  assert.deepEqual(result.tools.map((tool) => tool.slug), ['CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT']);
  assert.deepEqual(requests[0]?.body, { user_id: 'user', toolkits: { enable: ['cloudflare_api_key'] } });
});

test('Netlify tool discovery enables the Netlify MCP toolkit and keeps its tools', async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, body });
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'session-netlify' });
    return Response.json({ items: [
      { slug: 'NETLIFY_MCP_GET_NETLIFY_CODING_CONTEXT', name: 'Get Netlify coding context' },
      { slug: 'GITHUB_LIST_REPOSITORIES', name: 'List repositories' },
    ] });
  }) as typeof fetch;

  const result = await getComposioTools({ apiKey: 'key', userId: 'user', toolkit: 'netlify', fetchImpl });
  assert.deepEqual(result.tools.map((tool) => tool.slug), ['NETLIFY_MCP_GET_NETLIFY_CODING_CONTEXT']);
  assert.deepEqual(requests[0]?.body, { user_id: 'user', toolkits: { enable: ['netlify_mcp'] } });
});

test('Cloudflare tool discovery can use a legacy connection session toolkit', async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, body });
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'session-cf-legacy' });
    return Response.json({ items: [
      { slug: 'CLOUDFLARE_DEPLOY_WORKER_SCRIPT', name: 'Deploy Worker' },
      { slug: 'GITHUB_LIST_REPOSITORIES', name: 'List repositories' },
    ] });
  }) as typeof fetch;

  const result = await getComposioTools({
    apiKey: 'key', userId: 'user', toolkit: 'cloudflare', toolkitSlug: 'cloudflare', fetchImpl,
  });
  assert.deepEqual(result.tools.map((tool) => tool.slug), ['CLOUDFLARE_DEPLOY_WORKER_SCRIPT']);
  assert.deepEqual(requests[0]?.body, { user_id: 'user', toolkits: { enable: ['cloudflare'] } });
});

test('execution runs an available selected-tool action and returns provider data', async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, body });
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'session-3' });
    if (url.includes('/tools?')) return Response.json({ items: [{ slug: 'GITHUB_LIST_REPOSITORIES', name: 'List repositories' }] });
    return Response.json({ result_type: 'success', data: { repositories: ['demo'] } });
  }) as typeof fetch;

  const result = await executeComposioTool({
    apiKey: 'key', userId: 'user', toolkit: 'github', toolSlug: 'GITHUB_LIST_REPOSITORIES',
    arguments: { owner: 'demo-org' }, fetchImpl,
  });
  assert.deepEqual(result, { repositories: ['demo'] });
  const execution = requests.find(({ url }) => url.endsWith('/execute'));
  assert.deepEqual(execution?.body, { tool_slug: 'GITHUB_LIST_REPOSITORIES', arguments: { owner: 'demo-org' } });
});
