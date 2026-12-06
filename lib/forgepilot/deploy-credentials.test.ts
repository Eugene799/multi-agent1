import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCloudflareTokenVerifyUrl,
  resetCloudflareTokenVerifyCacheForTests,
  verifyCloudflareToken,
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

test('buildCloudflareTokenVerifyUrl picks the endpoint that accepts the token kind', () => {
  assert.equal(
    buildCloudflareTokenVerifyUrl('acc_123'),
    'https://api.cloudflare.com/client/v4/accounts/acc_123/tokens/verify'
  );
  assert.equal(
    buildCloudflareTokenVerifyUrl(),
    'https://api.cloudflare.com/client/v4/user/tokens/verify'
  );
});

// Cloudflare's user endpoint answers 401 for an account-owned (cfat_) token
// while the account endpoint accepts it, which is what a real publish hit.
function endpointAwareFetch(
  token: string,
  calls: string[]
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const accountOwned = token.startsWith('cfat_');
    if (url.includes('/user/tokens/verify') && accountOwned) {
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 1000, message: 'Invalid API Token' }],
        }),
        { status: 401 }
      );
    }
    return new Response(
      JSON.stringify({ success: true, result: { id: 'tok', status: 'active' } }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;
}

test('an account-owned token verifies at the account endpoint, not the user one', async () => {
  const calls: string[] = [];
  const result = await verifyCloudflareToken(
    'cfat_account_owned_token_value_here_0000000000a1cc',
    'acc_123',
    endpointAwareFetch('cfat_', calls)
  );

  assert.equal(result.verified, true);
  assert.match(result.detail, /account endpoint/);
  assert.match(result.detail, /acc_123/);
  assert.deepEqual(
    calls,
    ['https://api.cloudflare.com/client/v4/accounts/acc_123/tokens/verify'],
    'the user endpoint must not be called for an account-owned token'
  );
});

test('a user token still verifies after the account endpoint refuses it', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/accounts/')) {
      return new Response(
        JSON.stringify({ success: false, errors: [{ message: 'Unauthorized' }] }),
        { status: 403 }
      );
    }
    return new Response(
      JSON.stringify({ success: true, result: { status: 'active' } }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const result = await verifyCloudflareToken('user-token', 'acc_123', fetchImpl);

  assert.equal(result.verified, true);
  assert.match(result.detail, /user endpoint/);
  assert.equal(calls.length, 2);
});

test('a token both endpoints reject reports the account endpoint reason', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return new Response(
      JSON.stringify({
        success: false,
        errors: [
          {
            message: url.includes('/accounts/')
              ? 'Account token invalid'
              : 'Invalid API Token',
          },
        ],
      }),
      { status: 401 }
    );
  }) as unknown as typeof fetch;

  const result = await verifyCloudflareToken('bad-token', 'acc_123', fetchImpl);

  assert.equal(result.verified, false);
  assert.match(result.detail, /Account token invalid/);
  assert.equal(calls.length, 2, 'the user endpoint is tried once as a fallback');
});

test('verifyCloudflareTokenCached re-verifies a rotated token inside the window', async () => {
  const { calls } = await withVerifyStub(activeToken, async () => {
    await verifyCloudflareTokenCached('token-a', ACCOUNT_ID, 0);
    await verifyCloudflareTokenCached('token-b', ACCOUNT_ID, 1_000);
  });

  assert.equal(calls, 2, 'a different token is never served from the cache');
});
