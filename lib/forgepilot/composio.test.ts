import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPOSIO_API_BASE,
  composioUserId,
  createComposioApprovalToken,
  verifyComposioApprovalToken,
  createComposioConnectLink,
  executeComposioTool,
  getComposioTools,
  getComposioToolkits,
  getComposioSetupRequirements,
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
  assert.deepEqual(getComposioSetupRequirements('github', {
    COMPOSIO_API_KEY: 'server-secret',
    COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_github',
    APP_URL: 'https://app.example',
  }), []);
  assert.deepEqual(getComposioSetupRequirements('github', {}), [
    'COMPOSIO_API_KEY',
    'APP_URL (public HTTPS URL)',
    'COMPOSIO_AUTH_CONFIG_GITHUB',
  ]);
  assert.equal(getComposioToolkits({
    COMPOSIO_API_KEY: 'server-secret',
    COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_github',
  })[0].configured, false);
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
