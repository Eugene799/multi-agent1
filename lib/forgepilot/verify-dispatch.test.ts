import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { dispatchVerifyRun, markVerifyRequested, projectsNeedingVerify } from './verify-dispatch';
import { errorSummary } from './logger';
import type { BuildProject } from './types';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.FORGEPILOT_GITHUB_REPO;
});

test('without a GitHub token the app does not call GitHub', async () => {
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  assert.equal((await dispatchVerifyRun('ws-test')).outcome, 'skipped');
  assert.equal(called, false);
});

test('the app asks GitHub to run the verify workflow on main', async () => {
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_test_value';
  process.env.FORGEPILOT_GITHUB_REPO = 'owner/repo';
  let seen: { url: string; init?: RequestInit } | null = null;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen = { url, init };
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  assert.equal((await dispatchVerifyRun('ws-test', ['proj-one', 'proj-two'])).outcome, 'sent');
  assert.ok(seen);
  const request = seen as { url: string; init?: RequestInit };
  assert.equal(
    request.url,
    'https://api.github.com/repos/owner/repo/actions/workflows/verify-builds.yml/dispatches'
  );
  assert.equal(request.init?.method, 'POST');
  const headers = request.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer ghp_test_value');
  assert.deepEqual(JSON.parse(String(request.init?.body)), {
    ref: 'main',
    inputs: { workspace: 'ws-test', projects: 'proj-one,proj-two' },
  });
});

test('a refused dispatch keeps GitHub\'s own words and logs them', async () => {
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_test_value';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), {
      status: 403,
    })) as unknown as typeof fetch;

  const result = await dispatchVerifyRun('ws-test');

  assert.equal(result.outcome, 'failed');
  assert.match(result.reason ?? '', /403/);
  assert.match(result.reason ?? '', /Resource not accessible by personal access token/);

  // The log carries the same words, so the cause is visible without the rows.
  const logged = errorSummary().recent.filter((entry) => entry.event === 'verify.dispatch_failed');
  assert.ok(logged.length > 0, 'the refusal is logged');
  assert.match(logged[logged.length - 1]?.message ?? '', /Resource not accessible/);
});

test('a dispatch that gets no answer still says why', async () => {
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_test_value';
  globalThis.fetch = (async () => {
    throw new Error('The operation was aborted due to timeout');
  }) as unknown as typeof fetch;

  const result = await dispatchVerifyRun('ws-test');

  assert.equal(result.outcome, 'failed');
  assert.match(result.reason ?? '', /no answer from GitHub/);
  assert.match(result.reason ?? '', /timeout/);
});

test('only builds with files and no matching result ask for a run', () => {
  const base = {
    files: [{ path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' }],
    sandboxVerification: undefined,
  } as unknown as BuildProject;
  const empty = { ...base, files: [] } as unknown as BuildProject;

  assert.equal(projectsNeedingVerify([base]), 1);
  assert.equal(projectsNeedingVerify([empty]), 0);
  assert.equal(projectsNeedingVerify([base, empty]), 1);
});

test('the marker is stamped on the requested builds only', () => {
  const wanted = { id: 'proj-one', files: [] } as unknown as BuildProject;
  const other = { id: 'proj-two', files: [] } as unknown as BuildProject;

  const marked = markVerifyRequested([wanted, other], ['proj-one'], '2026-12-09T08:11:00.000Z');

  assert.equal(marked[0].sandboxRunRequestedAt, '2026-12-09T08:11:00.000Z');
  assert.equal(marked[1].sandboxRunRequestedAt, undefined);
  // A sent request clears any older refusal on the same build.
  assert.equal(marked[0].sandboxDispatchError, undefined);
  // The input list is not changed, so the save keeps the builds it validated.
  assert.equal(wanted.sandboxRunRequestedAt, undefined);
});

test('a refused request is stamped on the builds with GitHub\'s words', () => {
  const wanted = { id: 'proj-one', files: [] } as unknown as BuildProject;
  const other = { id: 'proj-two', files: [] } as unknown as BuildProject;

  const marked = markVerifyRequested(
    [wanted, other],
    ['proj-one'],
    null,
    'GitHub answered 403 — Resource not accessible by personal access token'
  );

  assert.equal(marked[0].sandboxRunRequestedAt, undefined, 'no run is pending');
  assert.match(marked[0].sandboxDispatchError ?? '', /403/);
  assert.equal(marked[1].sandboxDispatchError, undefined);
});
