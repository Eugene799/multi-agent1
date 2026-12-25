import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { POST: forgotPassword } = await import('@/app/api/auth/forgot-password/route');
const { POST: resendVerification } = await import('@/app/api/auth/resend-verification/route');
const { POST: signup } = await import('@/app/api/auth/signup/route');
const { createAccount } = await import('./auth');
const { all, run: dbRun } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const {
  TURNSTILE_ACTIONS,
  TURNSTILE_SITEVERIFY_URL,
  checkTurnstile,
  turnstileSiteKey,
} = await import('./turnstile');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-turnstile-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function jsonRequest(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

type Captured = {
  siteverify: Array<URLSearchParams>;
  mail: Array<{ to: string[] }>;
};

async function withStubbedFetch(
  actionForToken: (token: string) => { success: boolean; action?: string },
  runTest: (captured: Captured) => Promise<void>
): Promise<void> {
  const savedFetch = globalThis.fetch;
  const captured: Captured = { siteverify: [], mail: [] };
  const envKeys = [
    'TURNSTILE_SECRET_KEY',
    'RESEND_API_KEY',
    'ALERT_EMAIL_FROM',
    'APP_URL',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === TURNSTILE_SITEVERIFY_URL) {
      const params = new URLSearchParams(String(init?.body ?? ''));
      captured.siteverify.push(params);
      const result = actionForToken(params.get('response') ?? '');
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://api.resend.com/emails') {
      const mail = JSON.parse(String(init?.body ?? '{}')) as { to?: string[] };
      captured.mail.push({ to: mail.to ?? [] });
      return new Response(JSON.stringify({ id: `mail-${captured.mail.length}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret-for-tests';
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_FROM = 'noreply@example.test';
  process.env.APP_URL = 'https://app.example.test';
  await dbRun('DELETE FROM account_email_limits');

  try {
    await runTest(captured);
  } finally {
    globalThis.fetch = savedFetch;
    for (const key of envKeys) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('turnstileSiteKey reads the public site key and ignores placeholders', () => {
  assert.equal(turnstileSiteKey({ TURNSTILE_SITE_KEY: ' site-key ' }), 'site-key');
  assert.equal(
    turnstileSiteKey({ NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'public-key' }),
    'public-key'
  );
  assert.equal(turnstileSiteKey({ TURNSTILE_SITE_KEY: 'MY_TURNSTILE_SITE_KEY' }), '');
  assert.equal(turnstileSiteKey({}), '');
});

test('checkTurnstile sends the token to siteverify and rejects wrong actions', async () => {
  const calls: Array<{ url: string; init?: RequestInit; body: URLSearchParams }> = [];
  let result: { success: boolean; action?: string } = {
    success: true,
    action: TURNSTILE_ACTIONS.signup,
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      init,
      body: new URLSearchParams(String(init?.body ?? '')),
    });
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const request = jsonRequest(
    'https://forgepilot.example/api/auth/signup',
    {},
    { 'cf-connecting-ip': '203.0.113.7' }
  );
  const base = {
    request,
    env: { TURNSTILE_SECRET_KEY: 'turnstile-secret' },
    nodeEnv: 'development',
    fetchImpl: fakeFetch,
  };

  const missing = await checkTurnstile({
    ...base,
    token: undefined,
    action: TURNSTILE_ACTIONS.signup,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 400);
    assert.equal(missing.code, 'turnstile_required');
  }
  assert.equal(calls.length, 0, 'a missing token is rejected without calling Cloudflare');

  const valid = await checkTurnstile({
    ...base,
    token: ' token-one ',
    action: TURNSTILE_ACTIONS.signup,
  });
  assert.equal(valid.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, TURNSTILE_SITEVERIFY_URL);
  assert.equal(calls[0]?.init?.method, 'POST');
  assert.equal(
    new Headers(calls[0]?.init?.headers).get('content-type'),
    'application/x-www-form-urlencoded'
  );
  assert.equal(calls[0]?.body.get('secret'), 'turnstile-secret');
  assert.equal(calls[0]?.body.get('response'), 'token-one');
  assert.equal(calls[0]?.body.get('remoteip'), '203.0.113.7');

  result = { success: true, action: TURNSTILE_ACTIONS.forgotPassword };
  const wrongAction = await checkTurnstile({
    ...base,
    token: 'token-two',
    action: TURNSTILE_ACTIONS.signup,
  });
  assert.equal(wrongAction.ok, false);
  if (!wrongAction.ok) {
    assert.equal(wrongAction.status, 400);
    assert.equal(wrongAction.code, 'turnstile_failed');
  }

  result = { success: false, action: TURNSTILE_ACTIONS.signup };
  const rejected = await checkTurnstile({
    ...base,
    token: 'token-three',
    action: TURNSTILE_ACTIONS.signup,
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.code, 'turnstile_failed');
});

test('checkTurnstile fails closed in production without a usable secret', async () => {
  const request = jsonRequest('https://forgepilot.example/api/auth/signup', {});
  const failFetch = (async () => {
    throw new Error('fetch must not run');
  }) as typeof fetch;

  const missing = await checkTurnstile({
    request,
    token: 'token',
    action: TURNSTILE_ACTIONS.signup,
    env: {},
    nodeEnv: 'production',
    fetchImpl: failFetch,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 503);
    assert.equal(missing.code, 'turnstile_not_configured');
  }

  const testSecret = await checkTurnstile({
    request,
    token: 'token',
    action: TURNSTILE_ACTIONS.signup,
    env: { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' },
    nodeEnv: 'production',
    fetchImpl: failFetch,
  });
  assert.equal(testSecret.ok, false);
  if (!testSecret.ok) assert.equal(testSecret.code, 'turnstile_not_configured');

  const devBypass = await checkTurnstile({
    request,
    token: undefined,
    action: TURNSTILE_ACTIONS.signup,
    env: {},
    nodeEnv: 'development',
    fetchImpl: failFetch,
  });
  assert.equal(devBypass.ok, true, 'local development works without a secret');

  const localRequest = jsonRequest('http://127.0.0.1:3311/api/auth/signup', {});
  const localBypass = await checkTurnstile({
    request: localRequest,
    token: undefined,
    action: TURNSTILE_ACTIONS.signup,
    env: {},
    nodeEnv: 'production',
    fetchImpl: failFetch,
  });
  assert.equal(localBypass.ok, true, 'loopback production requests work without a secret');

  const localTestKey = await checkTurnstile({
    request: localRequest,
    token: 'token',
    action: TURNSTILE_ACTIONS.signup,
    env: { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' },
    nodeEnv: 'production',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ success: true, action: TURNSTILE_ACTIONS.signup }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });
  assert.equal(localTestKey.ok, true, 'loopback preview accepts Cloudflare test keys');
});

test('checkTurnstile treats network errors, bad responses and timeouts as unavailable', async () => {
  const request = jsonRequest('https://forgepilot.example/api/auth/signup', {});
  const base = {
    request,
    token: 'token',
    action: TURNSTILE_ACTIONS.signup,
    env: { TURNSTILE_SECRET_KEY: 'turnstile-secret' },
    nodeEnv: 'test',
  };

  const networkError = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  const unavailable = await checkTurnstile({ ...base, fetchImpl: networkError });
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) {
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.code, 'turnstile_unavailable');
  }

  const httpError = (async () => new Response('{}', { status: 500 })) as typeof fetch;
  const httpUnavailable = await checkTurnstile({ ...base, fetchImpl: httpError });
  assert.equal(httpUnavailable.ok, false);
  if (!httpUnavailable.ok) assert.equal(httpUnavailable.code, 'turnstile_unavailable');

  const badJson = (async () => new Response('not json', { status: 200 })) as typeof fetch;
  const invalid = await checkTurnstile({ ...base, fetchImpl: badJson });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, 'turnstile_unavailable');

  const slowFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }) as typeof fetch;
  const timedOut = await checkTurnstile({
    ...base,
    fetchImpl: slowFetch,
    timeoutMs: 10,
  });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.code, 'turnstile_unavailable');
});

test('signup requires a valid Turnstile token before creating an account or sending mail', async () => {
  const email = 'turnstile-signup@team.dev';
  const password = 'correct horse battery';

  await withStubbedFetch(
    (token) =>
      token === 'good-signup'
        ? { success: true, action: TURNSTILE_ACTIONS.signup }
        : { success: true, action: TURNSTILE_ACTIONS.forgotPassword },
    async (captured) => {
      const missing = await signup(
        jsonRequest('https://forgepilot.example/api/auth/signup', { email, password })
      );
      assert.equal(missing.status, 400);
      const missingBody = (await missing.json()) as { code?: string };
      assert.equal(missingBody.code, 'turnstile_required');
      assert.equal(captured.siteverify.length, 0);
      assert.equal(captured.mail.length, 0);

      const wrongAction = await signup(
        jsonRequest('https://forgepilot.example/api/auth/signup', {
          email,
          password,
          turnstileToken: 'wrong-action',
        })
      );
      assert.equal(wrongAction.status, 400);
      const wrongBody = (await wrongAction.json()) as { code?: string };
      assert.equal(wrongBody.code, 'turnstile_failed');
      assert.equal(captured.siteverify.length, 1);
      assert.equal(captured.mail.length, 0);

      const created = await signup(
        jsonRequest('https://forgepilot.example/api/auth/signup', {
          email,
          password,
          name: 'Bot Check',
          turnstileToken: 'good-signup',
        })
      );
      assert.equal(created.status, 201);
      const createdBody = (await created.json()) as {
        ok?: boolean;
        verificationSent?: boolean;
      };
      assert.equal(createdBody.ok, true);
      assert.equal(createdBody.verificationSent, true);
      assert.equal(captured.siteverify.length, 2);
      assert.equal(captured.siteverify[1]?.get('response'), 'good-signup');
      assert.equal(captured.mail.length, 1);
      assert.deepEqual(captured.mail[0]?.to, [email]);

      const users = await all<{ count: number | string }>(
        'SELECT COUNT(*) AS count FROM users WHERE email = ?',
        [email]
      );
      assert.equal(Number(users[0]?.count), 1);
    }
  );
});

test('resend-verification and forgot-password require the matching Turnstile action', async () => {
  const resendEmail = 'turnstile-resend@team.dev';
  const forgotEmail = 'turnstile-forgot@team.dev';
  await createAccount({ email: resendEmail, password: 'correct horse battery' });
  await createAccount({ email: forgotEmail, password: 'correct horse battery' });

  await withStubbedFetch(
    (token) => {
      if (token === 'resend-ok') {
        return { success: true, action: TURNSTILE_ACTIONS.resendVerification };
      }
      if (token === 'forgot-ok') {
        return { success: true, action: TURNSTILE_ACTIONS.forgotPassword };
      }
      return { success: true, action: TURNSTILE_ACTIONS.signup };
    },
    async (captured) => {
      const resendMissing = await resendVerification(
        jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
          email: resendEmail,
        })
      );
      assert.equal(resendMissing.status, 400);
      assert.equal(((await resendMissing.json()) as { code?: string }).code, 'turnstile_required');
      assert.equal(captured.siteverify.length, 0);
      assert.equal(captured.mail.length, 0);

      const resendWrong = await resendVerification(
        jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
          email: resendEmail,
          turnstileToken: 'forgot-ok',
        })
      );
      assert.equal(resendWrong.status, 400);
      assert.equal(((await resendWrong.json()) as { code?: string }).code, 'turnstile_failed');
      assert.equal(captured.mail.length, 0);

      const resent = await resendVerification(
        jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
          email: resendEmail,
          turnstileToken: 'resend-ok',
        })
      );
      assert.equal(resent.status, 200);
      assert.equal(captured.siteverify.at(-1)?.get('response'), 'resend-ok');
      assert.equal(captured.mail.length, 1);
      assert.deepEqual(captured.mail[0]?.to, [resendEmail]);

      const forgotMissing = await forgotPassword(
        jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
          email: forgotEmail,
        })
      );
      assert.equal(forgotMissing.status, 400);
      assert.equal(((await forgotMissing.json()) as { code?: string }).code, 'turnstile_required');
      assert.equal(captured.mail.length, 1);

      const forgotWrong = await forgotPassword(
        jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
          email: forgotEmail,
          turnstileToken: 'resend-ok',
        })
      );
      assert.equal(forgotWrong.status, 400);
      assert.equal(((await forgotWrong.json()) as { code?: string }).code, 'turnstile_failed');
      assert.equal(captured.mail.length, 1);

      const forgot = await forgotPassword(
        jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
          email: forgotEmail,
          turnstileToken: 'forgot-ok',
        })
      );
      assert.equal(forgot.status, 200);
      assert.equal(captured.siteverify.at(-1)?.get('response'), 'forgot-ok');
      assert.equal(captured.mail.length, 2);
      assert.deepEqual(captured.mail[1]?.to, [forgotEmail]);
    }
  );
});
