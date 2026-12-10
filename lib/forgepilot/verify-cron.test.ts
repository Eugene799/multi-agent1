import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { runScheduledVerifyDispatch, VERIFY_CRON_WORKSPACE } from './verify-cron';
import { LEGACY_WORKSPACE_ID } from './db';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.FORGEPILOT_GITHUB_REPO;
});

test('the cron reads the same workspace a save fallback reads', () => {
  assert.equal(VERIFY_CRON_WORKSPACE, LEGACY_WORKSPACE_ID);
});

test('the Worker cron asks GitHub to run the verify workflow', async () => {
  let seen: { url: string; init?: RequestInit } | null = null;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen = { url, init };
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const result = await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *'
  );

  assert.equal(result.outcome, 'sent');
  assert.ok(seen);
  const request = seen as { url: string; init?: RequestInit };
  assert.equal(
    request.url,
    'https://api.github.com/repos/owner/repo/actions/workflows/verify-builds.yml/dispatches'
  );
  assert.equal(request.init?.method, 'POST');
  // No project ids: the workflow takes the newest builds from the queue.
  assert.deepEqual(JSON.parse(String(request.init?.body)), {
    ref: 'main',
    inputs: { workspace: VERIFY_CRON_WORKSPACE },
  });
});

test('a cron without the dispatch token calls nothing and says why', async () => {
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const result = await runScheduledVerifyDispatch({}, '*/15 * * * *');

  assert.equal(result.outcome, 'skipped');
  assert.equal(called, false);
});

test('a refused cron dispatch keeps GitHub\'s reason on the result', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
      status: 403,
    })) as unknown as typeof fetch;

  const result = await runScheduledVerifyDispatch({
    GITHUB_ACTIONS_TOKEN: 'ghp_cron_value',
    FORGEPILOT_GITHUB_REPO: 'owner/repo',
  });

  assert.equal(result.outcome, 'failed');
  assert.match(result.reason ?? '', /403/);
  assert.match(result.reason ?? '', /Resource not accessible by integration/);
});
