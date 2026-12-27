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

const { POST: login } = await import('@/app/api/auth/login/route');
const { POST: resendVerification } = await import('@/app/api/auth/resend-verification/route');
const { POST: signup } = await import('@/app/api/auth/signup/route');
const { POST: verifyEmail } = await import('@/app/api/auth/verify-email/route');
const {
  EMAIL_VERIFICATION_TTL_MS,
  createAccount,
  createEmailVerificationToken,
  emailIsVerified,
  resetPasswordWithToken,
  verifyEmailWithToken,
} = await import('./auth');
const { all, run } = await import('./db');
const { listAudit } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-email-verify-'));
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
  run: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>,
  status = 200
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
    return new Response(JSON.stringify({ id: `mail-verify-${calls.length}` }), {
      status,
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

function mailToken(call: { init?: RequestInit } | undefined): string {
  const mail = JSON.parse(String(call?.init?.body)) as {
    from: string;
    to: string[];
    subject: string;
    text: string;
  };
  assert.equal(mail.from, 'noreply@example.test');
  assert.match(mail.subject, /Verify your ForgePilot email/);
  const match = /https:\/\/app\.example\.test\/\?verify_email_token=([a-f0-9]+)/.exec(mail.text);
  assert.ok(match, 'the mail carries the verification link');
  assert.ok(match[1]);
  return match[1];
}

test('signup stays signed out until the emailed verification link is used', async () => {
  const email = 'verify-route@team.dev';
  const password = 'correct horse battery';

  await withMailStub(async (calls) => {
    const signupResponse = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email,
        password,
        name: 'Verify Route',
      })
    );
    assert.equal(signupResponse.status, 201);
    const signupBody = (await signupResponse.json()) as {
      ok?: boolean;
      verificationRequired?: boolean;
      message?: string;
      user?: unknown;
    };
    assert.equal(signupBody.ok, true);
    assert.equal(signupBody.verificationRequired, true);
    assert.equal(signupBody.user, undefined, 'signup does not return a signed-in user');
    assert.match(signupBody.message ?? '', /verify your account/i);
    assert.equal(signupResponse.headers.get('set-cookie'), null, 'signup sets no session cookie');

    assert.equal(calls.length, 1, 'signup sends one verification email');
    assert.deepEqual((JSON.parse(String(calls[0]?.init?.body)) as { to: string[] }).to, [email]);
    const token = mailToken(calls[0]);

    const rawRows = await all<{ token_hash: string }>(
      'SELECT token_hash FROM email_verification_tokens WHERE token_hash = ?',
      [token]
    );
    assert.equal(rawRows.length, 0, 'the raw token is not stored');

    const blocked = await login(
      jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
    );
    assert.equal(blocked.status, 403);
    const blockedBody = (await blocked.json()) as { code?: string };
    assert.equal(blockedBody.code, 'email_not_verified');
    assert.equal(blocked.headers.get('set-cookie'), null, 'no session is issued before verification');

    const verified = await verifyEmail(
      jsonRequest('https://forgepilot.example/api/auth/verify-email', { token })
    );
    assert.equal(verified.status, 200);

    const reused = await verifyEmail(
      jsonRequest('https://forgepilot.example/api/auth/verify-email', { token })
    );
    assert.equal(reused.status, 400);
    const reusedBody = (await reused.json()) as { code?: string };
    assert.equal(reusedBody.code, 'invalid_verification_token');

    const signedIn = await login(
      jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
    );
    assert.equal(signedIn.status, 200);
    assert.ok(signedIn.headers.get('set-cookie'));
    const signedInBody = (await signedIn.json()) as { user?: { email?: string } };
    assert.equal(signedInBody.user?.email, email);
  });
});

test('signup accepts Gmail and other personal email addresses', async () => {
  const emails = ['new.user@gmail.com', 'new.user@yahoo.com', 'new.user@outlook.com'];
  const password = 'correct horse battery';

  await withMailStub(async (calls) => {
    for (const email of emails) {
      const response = await signup(
        jsonRequest('https://forgepilot.example/api/auth/signup', {
          email,
          password,
          name: 'Personal Email',
        })
      );
      assert.equal(response.status, 201, `${email} should be accepted`);
      const body = (await response.json()) as {
        ok?: boolean;
        verificationRequired?: boolean;
      };
      assert.equal(body.ok, true);
      assert.equal(body.verificationRequired, true);
    }
    assert.equal(calls.length, emails.length, 'each signup sends one verification email');
    assert.deepEqual(
      calls.map((call) => (JSON.parse(String(call.init?.body)) as { to: string[] }).to[0]),
      emails
    );
  });
});

test('signup with an existing verified Gmail account emails sign-in help and a reset link', async () => {
  const email = 'existing.gmail.account@gmail.com';
  const password = 'correct horse battery';
  await createAccount({ email, password }, { emailVerified: true });

  await withMailStub(async (calls) => {
    const response = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email: 'Existing.Gmail.Account@Gmail.com',
        password: 'another password 123',
        name: 'Existing Gmail',
      })
    );
    assert.equal(response.status, 201, 'Gmail signup is accepted');
    const body = (await response.json()) as {
      ok?: boolean;
      verificationRequired?: boolean;
      verificationSent?: boolean;
      message?: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.verificationSent, true, 'the existing account owner gets an email');
    assert.match(body.message ?? '', /next step/i);

    assert.equal(calls.length, 1, 'signup sends one account email');
    const mail = JSON.parse(String(calls[0]?.init?.body)) as {
      to: string[];
      subject: string;
      text: string;
    };
    assert.deepEqual(mail.to, [email]);
    assert.match(mail.subject, /account already exists/i);
    assert.match(mail.text, /Sign in here: https:\/\/app\.example\.test\/\?mode=signin/);
    assert.ok(
      !mail.text.includes('verify_email_token='),
      'a verified account gets no verification link'
    );
    const resetMatch = /https:\/\/app\.example\.test\/\?reset_token=([a-f0-9]+)/.exec(mail.text);
    assert.ok(resetMatch?.[1], 'the mail carries a password reset link');
    assert.equal(await resetPasswordWithToken(resetMatch[1], 'new password 456'), true);
    const signedIn = await login(
      jsonRequest('https://forgepilot.example/api/auth/login', {
        email,
        password: 'new password 456',
      })
    );
    assert.equal(signedIn.status, 200, 'the reset link lets the Gmail owner sign in');

    const fresh = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email: 'fresh.gmail.account@gmail.com',
        password: 'another password 789',
      })
    );
    assert.equal(fresh.status, 201);
    const freshBody = (await fresh.json()) as { message?: string };
    assert.equal(
      freshBody.message,
      body.message,
      'new and existing addresses get the same signup reply'
    );
  });
});

test('a verification token is stored hashed, works once, and records an audit entry', async () => {
  const email = 'verify-lib@team.dev';
  const user = await createAccount({ email, password: 'correct horse battery' });
  assert.equal(await emailIsVerified(user.id), false);

  assert.equal(await createEmailVerificationToken('missing@team.dev'), null);
  const verification = await createEmailVerificationToken('VERIFY-LIB@TEAM.DEV');
  assert.ok(verification);
  assert.equal(verification.email, email);

  const rawRows = await all<{ token_hash: string }>(
    'SELECT token_hash FROM email_verification_tokens WHERE token_hash = ?',
    [verification.token]
  );
  assert.equal(rawRows.length, 0, 'the raw token is not stored');
  const storedRows = await all<{ token_hash: string }>(
    'SELECT token_hash FROM email_verification_tokens WHERE user_id = ?',
    [user.id]
  );
  assert.equal(storedRows.length, 1);
  assert.notEqual(storedRows[0].token_hash, verification.token);

  const verified = await verifyEmailWithToken(verification.token);
  assert.equal(verified?.userId, user.id);
  assert.equal(verified?.email, email);
  assert.equal(await emailIsVerified(user.id), true);
  assert.equal(
    await verifyEmailWithToken(verification.token),
    null,
    'a verification token works only once'
  );
  assert.equal(
    await createEmailVerificationToken(email),
    null,
    'a verified account gets no new verification token'
  );

  const audit = await listAudit(user.workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'account.email_verified'));
});

test('an expired verification token is refused and keeps the account unverified', async () => {
  const email = 'verify-expired@team.dev';
  const password = 'correct horse battery';
  const user = await createAccount({ email, password });
  const expired = await createEmailVerificationToken(email, {
    now: Date.now() - EMAIL_VERIFICATION_TTL_MS - 1_000,
  });
  assert.ok(expired);

  assert.equal(await verifyEmailWithToken(expired.token), null);
  assert.equal(await emailIsVerified(user.id), false);

  const blocked = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
  );
  assert.equal(blocked.status, 403);
  const blockedBody = (await blocked.json()) as { code?: string };
  assert.equal(blockedBody.code, 'email_not_verified');
});

test('account email limits stop repeated mail and keep the newest link valid', async () => {
  const email = 'verify-resend@team.dev';
  const password = 'correct horse battery';

  await withMailStub(async (calls) => {
    const first = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', { email, password })
    );
    assert.equal(first.status, 201);
    const firstBody = (await first.json()) as { message?: string };
    assert.match(firstBody.message ?? '', /verify your account/i);
    assert.equal(calls.length, 1, 'signup sends one verification email');
    const firstToken = mailToken(calls[0]);

    const repeated = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', { email, password })
    );
    assert.equal(repeated.status, 429, 'immediate duplicate signup is rate limited');
    const repeatedBody = (await repeated.json()) as {
      code?: string;
      retryAfterSeconds?: number;
    };
    assert.equal(repeatedBody.code, 'rate_limited');
    assert.ok((repeatedBody.retryAfterSeconds ?? 0) >= 1);
    assert.ok(repeated.headers.get('retry-after'));
    assert.equal(calls.length, 1, 'the limited request sends no extra mail');

    const resendTooSoon = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', { email })
    );
    assert.equal(resendTooSoon.status, 429, 'resend shares the address cooldown');
    assert.equal(calls.length, 1, 'resend does not replace the newest link while limited');

    await run('DELETE FROM account_email_limits');
    const second = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', { email, password })
    );
    assert.equal(second.status, 201);
    const secondBody = (await second.json()) as { message?: string };
    assert.equal(secondBody.message, firstBody.message, 'duplicate signup keeps the same reply');
    assert.equal(calls.length, 2, 'a fresh link is sent after the cooldown');
    const secondToken = mailToken(calls[1]);
    assert.notEqual(secondToken, firstToken);

    const oldLink = await verifyEmail(
      jsonRequest('https://forgepilot.example/api/auth/verify-email', { token: firstToken })
    );
    assert.equal(oldLink.status, 400, 'a newer link replaces the older one');

    const verified = await verifyEmail(
      jsonRequest('https://forgepilot.example/api/auth/verify-email', { token: secondToken })
    );
    assert.equal(verified.status, 200);

    await run('DELETE FROM account_email_limits');
    const resend = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', { email })
    );
    assert.equal(resend.status, 200);
    const resendBody = (await resend.json()) as { message?: string };
    assert.match(resendBody.message ?? '', /If an account exists/);
    assert.equal(calls.length, 3, 'a verified account gets sign-in help mail');
    const helpMail = JSON.parse(String(calls[2]?.init?.body)) as {
      subject: string;
      text: string;
    };
    assert.match(helpMail.subject, /account already exists/i);
    assert.match(helpMail.text, /reset_token=[a-f0-9]+/);
    assert.ok(
      !helpMail.text.includes('verify_email_token='),
      'a verified account gets no verification link'
    );

    const unknown = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
        email: 'unknown-verify@team.dev',
      })
    );
    assert.equal(unknown.status, 200);
    const unknownBody = (await unknown.json()) as { message?: string };
    assert.equal(unknownBody.message, resendBody.message);
    assert.equal(calls.length, 3, 'an unknown address gets no mail');
  });
});

test('a verification resend from an invite keeps the invite token in the new link', async () => {
  const email = 'verify-invite-resend@team.dev';
  const badEmail = 'verify-invite-bad@team.dev';
  const inviteToken = 'a'.repeat(32);
  await createAccount({ email, password: 'correct horse battery' });
  await createAccount({ email: badEmail, password: 'correct horse battery' });

  await withMailStub(async (calls) => {
    const response = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
        email,
        inviteToken,
      })
    );
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1, 'resend sends one verification email');
    const mail = JSON.parse(String(calls[0]?.init?.body)) as { text: string };
    assert.match(mail.text, /verify_email_token=[a-f0-9]+/);
    assert.ok(
      mail.text.includes(`invite_token=${inviteToken}`),
      'the new verification link brings the visitor back to the invite'
    );

    const bad = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
        email: badEmail,
        inviteToken: 'not-a-valid-invite-token',
      })
    );
    assert.equal(bad.status, 200);
    assert.equal(calls.length, 2, 'the second resend sends one email');
    const badMail = JSON.parse(String(calls[1]?.init?.body)) as { text: string };
    assert.match(badMail.text, /verify_email_token=[a-f0-9]+/);
    assert.ok(!badMail.text.includes('invite_token='), 'a malformed invite token is left out');
  });
});

test('signup reports a failed verification email instead of claiming it was sent', async () => {
  const email = 'verify-fail@team.dev';
  const password = 'correct horse battery';

  await withMailStub(async () => {
    const response = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', { email, password })
    );
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, 'verification_mail_failed');

    const blocked = await login(
      jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
    );
    assert.equal(blocked.status, 403);

    const limited = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', { email })
    );
    assert.equal(limited.status, 429, 'a failed send still holds the cooldown');

    await run('DELETE FROM account_email_limits');
    const resend = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', { email })
    );
    assert.equal(resend.status, 503);
    const resendBody = (await resend.json()) as { code?: string };
    assert.equal(resendBody.code, 'verification_mail_failed');
  }, 500);
});

test('signup without a mail key states that the verification email was not sent', async () => {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.RESEND_API_KEY;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  delete process.env.RESEND_API_KEY;

  try {
    const response = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email: 'verify-no-mail@team.dev',
        password: 'correct horse battery',
      })
    );
    assert.equal(response.status, 201);
    const body = (await response.json()) as {
      verificationRequired?: boolean;
      verificationSent?: boolean;
      message?: string;
    };
    assert.equal(body.verificationRequired, true);
    assert.equal(body.verificationSent, false);
    assert.match(body.message ?? '', /not sent/i);
    assert.equal(calls, 0, 'no mail leaves the app without a key');
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
  }
});
