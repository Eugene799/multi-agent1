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
const { POST: login } = await import('@/app/api/auth/login/route');
const { POST: resetPassword } = await import('@/app/api/auth/reset-password/route');
const {
  AuthError,
  PASSWORD_RESET_TTL_MS,
  authenticate,
  createAccount,
  createPasswordResetToken,
  createSession,
  resetPasswordWithToken,
  resolveSession,
} = await import('./auth');
const { all } = await import('./db');
const { listAudit } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-password-reset-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function withMailStub(
  run: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>
): Promise<void> {
  const savedFetch = globalThis.fetch;
  const saved = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    ALERT_EMAIL_FROM: process.env.ALERT_EMAIL_FROM,
    APP_URL: process.env.APP_URL,
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ id: 'mail-reset-1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_FROM = 'noreply@example.test';
  process.env.APP_URL = 'https://app.example.test';

  try {
    await run(calls);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a reset token changes the password once and ends old sessions', async () => {
  const email = 'reset-lib@team.dev';
  const user = await createAccount({ email, password: 'old password 123' });
  const sessionToken = await createSession(user.id);
  assert.ok(await resolveSession(sessionToken));

  assert.equal(
    await createPasswordResetToken('missing@team.dev'),
    null,
    'an unknown email gets no token'
  );

  const reset = await createPasswordResetToken('RESET-LIB@TEAM.DEV');
  assert.ok(reset, 'a known email gets a reset token');
  assert.equal(reset.email, email);

  const rawRows = await all<{ token_hash: string }>(
    'SELECT token_hash FROM password_reset_tokens WHERE token_hash = ?',
    [reset.token]
  );
  assert.equal(rawRows.length, 0, 'the raw token is not stored');

  const storedRows = await all<{ token_hash: string }>(
    'SELECT token_hash FROM password_reset_tokens WHERE user_id = ?',
    [user.id]
  );
  assert.equal(storedRows.length, 1);
  assert.notEqual(storedRows[0].token_hash, reset.token);

  assert.equal(await resetPasswordWithToken(reset.token, 'new password 456'), true);
  assert.equal(await resolveSession(sessionToken), null, 'old sessions are revoked');
  assert.equal(await authenticate(email, 'old password 123'), null);
  assert.equal((await authenticate(email, 'new password 456'))?.id, user.id);
  assert.equal(
    await resetPasswordWithToken(reset.token, 'another password 789'),
    false,
    'a token works only once'
  );

  const audit = await listAudit(user.workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'account.password_reset'));
});

test('a weak password does not consume the reset token', async () => {
  const email = 'reset-weak@team.dev';
  const user = await createAccount({ email, password: 'old password 123' });
  const reset = await createPasswordResetToken(email);
  assert.ok(reset);

  await assert.rejects(
    resetPasswordWithToken(reset.token, 'short'),
    (error: unknown) =>
      error instanceof AuthError && error.code === 'weak_password' && error.status === 400
  );

  assert.equal(
    await resetPasswordWithToken(reset.token, 'valid password 456'),
    true,
    'the same link still works after a weak password is refused'
  );
  assert.equal((await authenticate(user.email, 'valid password 456'))?.id, user.id);
});

test('an expired reset token is refused and leaves the password unchanged', async () => {
  const email = 'reset-expired@team.dev';
  const user = await createAccount({ email, password: 'old password 123' });
  const expired = await createPasswordResetToken(email, {
    now: Date.now() - PASSWORD_RESET_TTL_MS - 1_000,
  });
  assert.ok(expired);

  assert.equal(await resetPasswordWithToken(expired.token, 'new password 456'), false);
  assert.equal((await authenticate(email, 'old password 123'))?.id, user.id);
  assert.equal(await authenticate(email, 'new password 456'), null);
});

test('the forgot-password route sends one link and the reset route uses it once', async () => {
  const email = 'reset-route@team.dev';
  const user = await createAccount({ email, password: 'old password 123' });
  const sessionToken = await createSession(user.id);

  await withMailStub(async (calls) => {
    const forgot = await forgotPassword(
      jsonRequest('https://forgepilot.example/api/auth/forgot-password', { email })
    );
    assert.equal(forgot.status, 200);
    const forgotBody = (await forgot.json()) as { ok?: boolean; message?: string };
    assert.equal(forgotBody.ok, true);
    assert.match(forgotBody.message ?? '', /If an account exists/);
    assert.equal(calls.length, 1, 'a known address sends one mail');

    const call = calls[0];
    assert.equal(call?.url, 'https://api.resend.com/emails');
    const mail = JSON.parse(String(call?.init?.body)) as {
      from: string;
      to: string[];
      subject: string;
      text: string;
    };
    assert.equal(mail.from, 'noreply@example.test');
    assert.deepEqual(mail.to, [email]);
    assert.match(mail.subject, /Reset your ForgePilot password/);

    const match = /https:\/\/app\.example\.test\/\?reset_token=([a-f0-9]+)/.exec(mail.text);
    assert.ok(match, 'the mail carries the reset link');
    const token = match[1];
    assert.ok(token);

    const repeated = await forgotPassword(
      jsonRequest('https://forgepilot.example/api/auth/forgot-password', { email })
    );
    assert.equal(repeated.status, 429, 'a second reset request is rate limited');
    const repeatedBody = (await repeated.json()) as {
      code?: string;
      retryAfterSeconds?: number;
    };
    assert.equal(repeatedBody.code, 'rate_limited');
    assert.ok((repeatedBody.retryAfterSeconds ?? 0) >= 1);
    assert.ok(repeated.headers.get('retry-after'));
    assert.equal(calls.length, 1, 'the limited request sends no extra reset mail');

    const unknown = await forgotPassword(
      jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
        email: 'nobody@team.dev',
      })
    );
    assert.equal(unknown.status, 200);
    const unknownBody = (await unknown.json()) as { message?: string };
    assert.equal(
      unknownBody.message,
      forgotBody.message,
      'unknown and known addresses get the same reply'
    );
    assert.equal(calls.length, 1, 'an unknown address sends no mail');

    const weak = await resetPassword(
      jsonRequest('https://forgepilot.example/api/auth/reset-password', {
        token,
        password: 'short',
      })
    );
    assert.equal(weak.status, 400);
    const weakBody = (await weak.json()) as { code?: string };
    assert.equal(weakBody.code, 'weak_password');

    const reset = await resetPassword(
      jsonRequest('https://forgepilot.example/api/auth/reset-password', {
        token,
        password: 'new password 456',
      })
    );
    assert.equal(reset.status, 200);

    const reuse = await resetPassword(
      jsonRequest('https://forgepilot.example/api/auth/reset-password', {
        token,
        password: 'another password 789',
      })
    );
    assert.equal(reuse.status, 400);
    const reuseBody = (await reuse.json()) as { code?: string };
    assert.equal(reuseBody.code, 'invalid_reset_token');

    assert.equal(await resolveSession(sessionToken), null);
    const oldLogin = await login(
      jsonRequest('https://forgepilot.example/api/auth/login', {
        email,
        password: 'old password 123',
      })
    );
    assert.equal(oldLogin.status, 401);

    const newLogin = await login(
      jsonRequest('https://forgepilot.example/api/auth/login', {
        email,
        password: 'new password 456',
      })
    );
    assert.equal(newLogin.status, 200);
    const newLoginBody = (await newLogin.json()) as { user?: { id?: string } };
    assert.equal(newLoginBody.user?.id, user.id);
  });
});

test('a missing mail key still gives the generic reply and sends nothing', async () => {
  const email = 'reset-no-mail@team.dev';
  await createAccount({ email, password: 'old password 123' });
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.RESEND_API_KEY;
  const savedAppUrl = process.env.APP_URL;
  let calls = 0;

  globalThis.fetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  delete process.env.RESEND_API_KEY;
  delete process.env.APP_URL;

  try {
    const response = await forgotPassword(
      jsonRequest('http://localhost:3000/api/auth/forgot-password', { email })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { message?: string };
    assert.match(body.message ?? '', /If an account exists/);
    assert.equal(calls, 0, 'no mail leaves the app without a key');
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }
});
