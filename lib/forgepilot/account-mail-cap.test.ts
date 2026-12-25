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
const { sendAccountEmail } = await import('./account-email');
const {
  ACCOUNT_MAIL_HOURLY_CAP_DEFAULT,
  ACCOUNT_MAIL_HOURLY_WINDOW_MS,
  ACCOUNT_MAIL_RECIPIENT_HOURLY_LIMIT,
  accountMailHourlyCap,
  consumeAccountMailSendLimit,
  reserveAccountMailSendSlot,
} = await import('./account-rate-limit');
const {
  createAccount,
  createEmailVerificationToken,
  createPasswordResetToken,
  resetPasswordWithToken,
  verifyEmailWithToken,
} = await import('./auth');
const { all, run: dbRun } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-mail-cap-'));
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

async function clearMailLimits(): Promise<void> {
  await dbRun("DELETE FROM account_email_limits WHERE key LIKE 'mail:hourly:%'");
}

function setEnv(key: string, value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env[key];
  else env[key] = value;
}

async function withCappedRouteEnv(
  cap: string,
  runTest: (mailCalls: Array<{ to: string[] }>) => Promise<void>
): Promise<void> {
  const savedFetch = globalThis.fetch;
  const envKeys = [
    'ACCOUNT_MAIL_HOURLY_CAP',
    'RESEND_API_KEY',
    'ALERT_EMAIL_FROM',
    'APP_URL',
    'TURNSTILE_SECRET_KEY',
    'NODE_ENV',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];
  const mailCalls: Array<{ to: string[] }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url !== 'https://api.resend.com/emails') {
      throw new Error(`Unexpected fetch: ${url}`);
    }
    const mail = JSON.parse(String(init?.body ?? '{}')) as { to?: string[] };
    mailCalls.push({ to: mail.to ?? [] });
    return new Response(JSON.stringify({ id: `mail-${mailCalls.length}` }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  setEnv('NODE_ENV', 'test');
  setEnv('TURNSTILE_SECRET_KEY', undefined);
  setEnv('ACCOUNT_MAIL_HOURLY_CAP', cap);
  setEnv('RESEND_API_KEY', 're_test_key');
  setEnv('ALERT_EMAIL_FROM', 'noreply@example.test');
  setEnv('APP_URL', 'https://app.example.test');
  await dbRun('DELETE FROM account_email_limits');

  try {
    await runTest(mailCalls);
  } finally {
    globalThis.fetch = savedFetch;
    for (const key of envKeys) setEnv(key, savedEnv[key]);
  }
}

test('the hourly account mail cap defaults to 60 and ignores invalid values', () => {
  assert.equal(ACCOUNT_MAIL_HOURLY_CAP_DEFAULT, 60);
  assert.equal(accountMailHourlyCap({}), 60);
  assert.equal(accountMailHourlyCap({ ACCOUNT_MAIL_HOURLY_CAP: ' 7 ' }), 7);
  assert.equal(accountMailHourlyCap({ ACCOUNT_MAIL_HOURLY_CAP: '0' }), 60);
  assert.equal(accountMailHourlyCap({ ACCOUNT_MAIL_HOURLY_CAP: '2.5' }), 60);
  assert.equal(accountMailHourlyCap({ ACCOUNT_MAIL_HOURLY_CAP: 'many' }), 60);
});

test('a reserved slot can be released before any mail is sent', async () => {
  await clearMailLimits();
  const first = await reserveAccountMailSendSlot('slot-holder@example.test', { cap: 1 });
  assert.equal(first.allowed, true);
  if (!first.allowed) return;

  const blocked = await reserveAccountMailSendSlot('slot-other@example.test', { cap: 1 });
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.ok(blocked.retryAfterSeconds > 0);

  await first.slot.release();
  const second = await reserveAccountMailSendSlot('slot-other@example.test', { cap: 1 });
  assert.equal(second.allowed, true);
  if (second.allowed) await second.slot.release();
});

test('the global hourly cap pauses sends across addresses and resets after an hour', async () => {
  await clearMailLimits();
  const now = 1_800_000_000_000;

  for (let i = 0; i < 2; i += 1) {
    const result = await consumeAccountMailSendLimit(`cap-${i}@example.test`, {
      cap: 2,
      now,
    });
    assert.equal(result.allowed, true);
  }

  const capped = await consumeAccountMailSendLimit('cap-blocked@example.test', {
    cap: 2,
    now: now + 1_000,
  });
  assert.equal(capped.allowed, false);
  assert.equal(
    capped.retryAfterSeconds,
    Math.ceil((ACCOUNT_MAIL_HOURLY_WINDOW_MS - 1_000) / 1000)
  );

  const afterWindow = await consumeAccountMailSendLimit('cap-after@example.test', {
    cap: 2,
    now: now + ACCOUNT_MAIL_HOURLY_WINDOW_MS,
  });
  assert.equal(afterWindow.allowed, true, 'the global window resets after an hour');
});

test('one address can receive only six hourly account emails', async () => {
  await clearMailLimits();
  const now = 1_800_100_000_000;

  for (let i = 0; i < ACCOUNT_MAIL_RECIPIENT_HOURLY_LIMIT; i += 1) {
    const result = await consumeAccountMailSendLimit('hourly-person@example.test', {
      cap: 1_000,
      now,
    });
    assert.equal(result.allowed, true);
  }

  const blocked = await consumeAccountMailSendLimit('hourly-person@example.test', {
    cap: 1_000,
    now: now + 1_000,
  });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);

  const other = await consumeAccountMailSendLimit('hourly-other@example.test', {
    cap: 1_000,
    now: now + 1_000,
  });
  assert.equal(other.allowed, true, 'another address still has its own six sends');
});

test('sendAccountEmail stops at the hourly cap before calling Resend', async () => {
  await clearMailLimits();
  let sends = 0;
  const send = (async () => {
    sends += 1;
    return new Response(JSON.stringify({ id: `mail-${sends}` }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const config = {
    apiKey: 're_test_key',
    from: 'noreply@example.test',
    hourlyCap: 2,
  };

  const first = await sendAccountEmail(
    { kind: 'email_verification', to: 'send-cap-1@example.test', subject: 'S', text: 'T' },
    config,
    send
  );
  const second = await sendAccountEmail(
    { kind: 'password_reset', to: 'send-cap-2@example.test', subject: 'S', text: 'T' },
    config,
    send
  );
  const third = await sendAccountEmail(
    { kind: 'email_verification', to: 'send-cap-3@example.test', subject: 'S', text: 'T' },
    config,
    send
  );

  assert.equal(first.outcome, 'sent');
  assert.equal(second.outcome, 'sent');
  assert.equal(third.outcome, 'capped');
  assert.ok((third.retryAfterSeconds ?? 0) >= 1);
  assert.equal(sends, 2, 'the capped email never reaches Resend');
});

test('sendAccountEmail uses a pre-reserved slot without consuming a second one', async () => {
  await clearMailLimits();
  let sends = 0;
  const send = (async () => {
    sends += 1;
    return new Response(JSON.stringify({ id: 'mail-reserved' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const first = await reserveAccountMailSendSlot('reserved-1@example.test', { cap: 2 });
  assert.equal(first.allowed, true);
  if (!first.allowed) return;

  const mail = await sendAccountEmail(
    {
      kind: 'email_verification',
      to: 'reserved-1@example.test',
      subject: 'S',
      text: 'T',
    },
    { apiKey: 're_test_key', from: 'noreply@example.test', hourlyCap: 2 },
    send,
    5_000,
    { reservedSlot: first.slot }
  );
  assert.equal(mail.outcome, 'sent');
  assert.equal(sends, 1);

  const second = await reserveAccountMailSendSlot('reserved-2@example.test', { cap: 2 });
  assert.equal(second.allowed, true, 'the reserved send counts once, not twice');
  if (second.allowed) await second.slot.release();
});

test('a skipped send without a mail key does not use the hourly cap', async () => {
  await clearMailLimits();
  let sends = 0;
  const send = (async () => {
    sends += 1;
    return new Response(JSON.stringify({ id: 'mail-1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const skipped = await sendAccountEmail(
    { kind: 'email_verification', to: 'skip-cap-1@example.test', subject: 'S', text: 'T' },
    { from: 'noreply@example.test', hourlyCap: 1 },
    send
  );
  assert.equal(skipped.outcome, 'skipped');

  const sent = await sendAccountEmail(
    { kind: 'email_verification', to: 'skip-cap-2@example.test', subject: 'S', text: 'T' },
    { apiKey: 're_test_key', from: 'noreply@example.test', hourlyCap: 1 },
    send
  );
  assert.equal(sent.outcome, 'sent');
  assert.equal(sends, 1);
});

test('signup, resend and forgot-password stop cleanly when the hourly mail cap is full', async () => {
  const firstEmail = 'cap-signup-1@team.dev';
  const secondEmail = 'cap-signup-2@team.dev';
  const resendEmail = 'cap-resend@team.dev';
  const forgotEmail = 'cap-forgot@team.dev';
  const password = 'correct horse battery';

  await withCappedRouteEnv('1', async (mailCalls) => {
    const first = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email: firstEmail,
        password,
        name: 'Cap One',
      })
    );
    assert.equal(first.status, 201);
    const firstBody = (await first.json()) as { verificationSent?: boolean };
    assert.equal(firstBody.verificationSent, true);
    assert.equal(mailCalls.length, 1);

    const second = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email: secondEmail,
        password,
        name: 'Cap Two',
      })
    );
    assert.equal(second.status, 429);
    const secondBody = (await second.json()) as { code?: string; error?: string };
    assert.equal(secondBody.code, 'account_mail_hourly_cap');
    assert.match(secondBody.error ?? '', /hourly account email limit/i);
    assert.ok(second.headers.get('retry-after'));
    assert.equal(mailCalls.length, 1, 'the second signup sends no mail');

    const users = await all<{ email: string }>('SELECT email FROM users WHERE email IN (?, ?)', [
      firstEmail,
      secondEmail,
    ]);
    assert.deepEqual(
      users.map((row) => row.email),
      [firstEmail],
      'a capped signup does not create an account'
    );

    await createAccount({ email: resendEmail, password });
    const resend = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
        email: resendEmail,
      })
    );
    assert.equal(resend.status, 429);
    const resendBody = (await resend.json()) as { code?: string; error?: string };
    assert.equal(resendBody.code, 'account_mail_hourly_cap');
    assert.match(resendBody.error ?? '', /hourly account email limit/i);
    assert.ok(resend.headers.get('retry-after'));

    const resendUnknown = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
        email: 'cap-resend-unknown@team.dev',
      })
    );
    assert.equal(resendUnknown.status, 429, 'capped resend reply is the same for unknown email');
    assert.equal(
      ((await resendUnknown.json()) as { code?: string }).code,
      'account_mail_hourly_cap'
    );
    assert.equal(mailCalls.length, 1);

    await createAccount({ email: forgotEmail, password });
    const forgot = await forgotPassword(
      jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
        email: forgotEmail,
      })
    );
    assert.equal(forgot.status, 429);
    const forgotBody = (await forgot.json()) as { code?: string; error?: string };
    assert.equal(forgotBody.code, 'account_mail_hourly_cap');
    assert.match(forgotBody.error ?? '', /hourly account email limit/i);
    assert.ok(forgot.headers.get('retry-after'));

    const forgotUnknown = await forgotPassword(
      jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
        email: 'cap-forgot-unknown@team.dev',
      })
    );
    assert.equal(forgotUnknown.status, 429, 'capped forgot reply is the same for unknown email');
    assert.equal(
      ((await forgotUnknown.json()) as { code?: string }).code,
      'account_mail_hourly_cap'
    );
    assert.equal(mailCalls.length, 1);
  });
});

test('a full hourly cap leaves existing verification and reset links valid', async () => {
  const verifyEmail = 'cap-keep-verify@team.dev';
  const resetEmail = 'cap-keep-reset@team.dev';
  const password = 'correct horse battery';
  await createAccount({ email: verifyEmail, password });
  await createAccount({ email: resetEmail, password });
  const oldVerification = await createEmailVerificationToken(verifyEmail);
  const oldReset = await createPasswordResetToken(resetEmail);
  assert.ok(oldVerification);
  assert.ok(oldReset);

  await withCappedRouteEnv('1', async (mailCalls) => {
    const filled = await consumeAccountMailSendLimit('cap-fill@example.test', { cap: 1 });
    assert.equal(filled.allowed, true);
    const before = await all<{ token_hash: string }>(
      'SELECT token_hash FROM email_verification_tokens WHERE user_id = (SELECT id FROM users WHERE email = ?)',
      [verifyEmail]
    );
    assert.equal(before.length, 1);

    const resend = await resendVerification(
      jsonRequest('https://forgepilot.example/api/auth/resend-verification', {
        email: verifyEmail,
      })
    );
    assert.equal(resend.status, 429);
    assert.equal(((await resend.json()) as { code?: string }).code, 'account_mail_hourly_cap');
    const after = await all<{ token_hash: string }>(
      'SELECT token_hash FROM email_verification_tokens WHERE user_id = (SELECT id FROM users WHERE email = ?)',
      [verifyEmail]
    );
    assert.deepEqual(after, before, 'the capped resend keeps the old verification token');

    const forgot = await forgotPassword(
      jsonRequest('https://forgepilot.example/api/auth/forgot-password', {
        email: resetEmail,
      })
    );
    assert.equal(forgot.status, 429);
    assert.equal(((await forgot.json()) as { code?: string }).code, 'account_mail_hourly_cap');
    assert.equal(mailCalls.length, 0);
  });

  const verified = await verifyEmailWithToken(oldVerification.token);
  assert.equal(verified?.email, verifyEmail, 'the old verification link still works');
  assert.equal(
    await resetPasswordWithToken(oldReset.token, 'new password 456'),
    true,
    'the old reset link still works'
  );
});
