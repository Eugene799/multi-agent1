import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resetCloudflareTokenVerifyCacheForTests,
  verifyCloudflareTokenCached,
} from './deploy-credentials';

const ACCOUNT_ID = 'acct-verify-cache';

// Stands in for Cloudflare's token-verify endpoint and counts the calls, so a
// test can prove when the cache did and did not reach the network.
function withVerifyStub<T>(
  handler: () => Response,
  run: () => Promise<T>
): Promise<{ result: T; calls: number }> {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return handler();
  }) as unknown as typeof fetch;
  resetCloudflareTokenVerifyCacheForTests();
  return run()
    .then((result) => ({ result, calls }))
    .finally(() => {
      globalThis.fetch = original;
      resetCloudflareTokenVerifyCacheForTests();
    });
}

function activeToken(): Response {
  return new Response(
    JSON.stringify({ success: true, result: { status: 'active' } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

test('verifyCloudflareTokenCached re-verifies once the 60-second window expires', async () => {
  const { result, calls } = await withVerifyStub(activeToken, async () => {
    const first = await verifyCloudflareTokenCached('token', ACCOUNT_ID, 0);
    const cached = await verifyCloudflareTokenCached('token', ACCOUNT_ID, 59_999);
    const expired = await verifyCloudflareTokenCached('token', ACCOUNT_ID, 60_000);
    const fresh = await verifyCloudflareTokenCached('token', ACCOUNT_ID, 60_001);
    return { first, cached, expired, fresh };
  });

  assert.equal(result.first.verified, true);
  assert.equal(result.cached.verified, true);
  assert.equal(result.expired.verified, true);
  assert.equal(result.fresh.verified, true);
  assert.equal(
    calls,
    2,
    'the call inside the window is reused and the one after it re-verifies'
  );
});

test('verifyCloudflareTokenCached re-verifies a rotated token inside the window', async () => {
  const { calls } = await withVerifyStub(activeToken, async () => {
    await verifyCloudflareTokenCached('token-a', ACCOUNT_ID, 0);
    await verifyCloudflareTokenCached('token-b', ACCOUNT_ID, 1_000);
  });

  assert.equal(calls, 2, 'a different token is never served from the cache');
});
