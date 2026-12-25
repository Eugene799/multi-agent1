import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Webhook } from 'svix';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { POST: resendWebhook } = await import('@/app/api/resend/webhook/route');
const { POST: signup } = await import('@/app/api/auth/signup/route');
const { sendAccountEmail } = await import('./account-email');
const { all } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const {
  emailSuppressionFor,
  isEmailSuppressed,
  isHardBounce,
  resendWebhookConfig,
  verifyResendWebhook,
} = await import('./email-delivery');
const { ResendWebhookPayloadError, ResendWebhookVerificationError } = await import(
  './email-delivery'
);

// Svix's documented sample signing secret: fake, and used only to sign bodies
// in this test. A real one comes from the Resend webhook settings page.
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-email-delivery-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function eventPayload(
  type: string,
  data: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    type,
    created_at: '2026-12-18T07:00:00.000Z',
    data: {
      email_id: 'email-1',
      created_at: '2026-12-18T06:59:59.000Z',
      from: 'ForgePilot <no-reply@network-x-ai.win>',
      to: ['Person@Example.test'],
      subject: 'Test message',
      ...data,
    },
    ...overrides,
  });
}

function signedHeaders(body: string, id = 'msg_1') {
  const timestamp = new Date();
  return {
    'svix-id': id,
    'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
    'svix-signature': new Webhook(SECRET).sign(id, timestamp, body),
  };
}

function webhookRequest(body: string, headers: Record<string, string>) {
  return new Request('https://forgepilot.example/api/resend/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
}

async function withEnv<T>(
  values: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('resendWebhookConfig reads the signing secret and leaves blanks unset', () => {
  assert.deepEqual(resendWebhookConfig({ RESEND_WEBHOOK_SECRET: ' whsec_test ' }), {
    webhookSecret: 'whsec_test',
  });
  assert.deepEqual(resendWebhookConfig({ RESEND_WEBHOOK_SECRET: 'MY_WEBHOOK_SECRET' }), {
    webhookSecret: undefined,
  });
  assert.deepEqual(resendWebhookConfig({}), { webhookSecret: undefined });
});

test('verifyResendWebhook accepts a signed delivery and rejects tampering', () => {
  const body = eventPayload('email.delivered');
  const event = verifyResendWebhook(body, signedHeaders(body), SECRET);

  assert.equal(event.eventType, 'email.delivered');
  assert.equal(event.emailId, 'email-1');
  assert.deepEqual(event.recipients, ['person@example.test']);
  assert.match(event.createdAt ?? '', /^2026-12-18T07:00:00/);

  assert.throws(
    () => verifyResendWebhook(body.replace('Test message', 'Changed'), signedHeaders(body), SECRET),
    ResendWebhookVerificationError
  );
  assert.throws(
    () => verifyResendWebhook(body, {}, SECRET),
    ResendWebhookVerificationError
  );

  const malformed = 'not json';
  assert.throws(
    () => verifyResendWebhook(malformed, signedHeaders(malformed), SECRET),
    ResendWebhookPayloadError
  );
});

test('the webhook route refuses a missing secret, a bad signature, and bad payloads', async () => {
  const body = eventPayload('email.delivered');
  const missing = await withEnv({ RESEND_WEBHOOK_SECRET: undefined }, () =>
    resendWebhook(webhookRequest(body, signedHeaders(body)))
  );
  assert.equal(missing.status, 503);
  const missingBody = (await missing.json()) as { code?: string };
  assert.equal(missingBody.code, 'resend_webhook_secret_missing');

  const unauthorized = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(body, { ...signedHeaders(body), 'svix-signature': 'v1,bad' }))
  );
  assert.equal(unauthorized.status, 401);
  const unauthorizedBody = (await unauthorized.json()) as { code?: string };
  assert.equal(unauthorizedBody.code, 'resend_webhook_signature_invalid');

  const malformed = 'not json';
  const badPayload = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(malformed, signedHeaders(malformed)))
  );
  assert.equal(badPayload.status, 400);
  const badPayloadBody = (await badPayload.json()) as { code?: string };
  assert.equal(badPayloadBody.code, 'resend_webhook_payload_invalid');
});

test('a delivered webhook is stored without blocking the address', async () => {
  const body = eventPayload('email.delivered', { to: ['Delivered@Example.test'] });
  const headers = signedHeaders(body, 'msg-delivered');
  const response = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(body, headers))
  );
  assert.equal(response.status, 200);
  const result = (await response.json()) as {
    received?: boolean;
    action?: string;
    suppressed?: number;
  };
  assert.equal(result.received, true);
  assert.equal(result.action, 'processed');
  assert.equal(result.suppressed, 0);

  const rows = await all<{
    event_type: string;
    recipient: string;
    payload: string;
    bounce_type: string | null;
  }>('SELECT event_type, recipient, payload, bounce_type FROM email_delivery_events WHERE event_id = ?', [
    'msg-delivered',
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.event_type, 'email.delivered');
  assert.equal(rows[0]?.recipient, 'delivered@example.test');
  assert.equal(rows[0]?.payload, body);
  assert.equal(rows[0]?.bounce_type, null);
  assert.equal(await isEmailSuppressed('delivered@example.test'), false);
});

test('a hard bounce is stored and blocks later account email', async () => {
  const email = 'Bounce@Example.test';
  const body = eventPayload(
    'email.bounced',
    {
      email_id: 'email-bounce',
      to: [email],
      bounce: {
        type: 'Permanent',
        subType: 'MailboxDoesNotExist',
        message: 'Mailbox does not exist',
      },
    }
  );
  const headers = signedHeaders(body, 'msg-bounce');
  assert.equal(isHardBounce(verifyResendWebhook(body, headers, SECRET)), true);

  const response = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(body, headers))
  );
  assert.equal(response.status, 200);
  const result = (await response.json()) as { suppressed?: number };
  assert.equal(result.suppressed, 1);

  const events = await all<{
    event_type: string;
    recipient: string;
    bounce_type: string | null;
    bounce_subtype: string | null;
    bounce_message: string | null;
  }>(
    `SELECT event_type, recipient, bounce_type, bounce_subtype, bounce_message
     FROM email_delivery_events WHERE event_id = ?`,
    ['msg-bounce']
  );
  assert.equal(events.length, 1);
  assert.equal(events[0]?.event_type, 'email.bounced');
  assert.equal(events[0]?.recipient, 'bounce@example.test');
  assert.equal(events[0]?.bounce_type, 'Permanent');
  assert.equal(events[0]?.bounce_subtype, 'MailboxDoesNotExist');
  assert.equal(events[0]?.bounce_message, 'Mailbox does not exist');

  const suppression = await emailSuppressionFor('BOUNCE@example.test');
  assert.equal(suppression?.reason, 'hard_bounce');
  assert.equal(suppression?.detail, 'Mailbox does not exist');

  let fetchCalls = 0;
  const send = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ id: 'should-not-send' }), { status: 200 });
  }) as typeof fetch;
  const mail = await sendAccountEmail(
    { kind: 'password_reset', to: email, subject: 'Reset', text: 'Reset text' },
    { apiKey: 're_test_key', from: 'noreply@example.test' },
    send
  );
  assert.equal(mail.outcome, 'suppressed');
  assert.match(mail.reason ?? '', /hard bounce/);
  assert.equal(fetchCalls, 0, 'a blocked address never reaches Resend');
});

test('signup reports that a blocked address cannot get verification mail', async () => {
  const email = 'bounce@example.test';
  const result = await withEnv(
    {
      RESEND_API_KEY: 're_test_key',
      ALERT_EMAIL_FROM: 'noreply@example.test',
      APP_URL: 'https://app.example.test',
    },
    async () => {
      const savedFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return new Response(JSON.stringify({ id: 'unexpected' }), { status: 200 });
      }) as typeof fetch;
      try {
        const response = await signup(
          new Request('https://forgepilot.example/api/auth/signup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password: 'correct horse battery' }),
          })
        );
        return { response, calls };
      } finally {
        globalThis.fetch = savedFetch;
      }
    }
  );
  assert.equal(result.response.status, 201);
  const body = (await result.response.json()) as {
    verificationSent?: boolean;
    message?: string;
  };
  assert.equal(body.verificationSent, false);
  assert.match(body.message ?? '', /blocked after a bounce or complaint/);
  assert.equal(result.calls, 0, 'no verification mail is sent to the blocked address');
});

test('a complaint is stored and blocks later account email', async () => {
  const body = eventPayload('email.complained', {
    email_id: 'email-complaint',
    to: ['Complaint@Example.test'],
  });
  const headers = signedHeaders(body, 'msg-complaint');
  const response = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(body, headers))
  );
  assert.equal(response.status, 200);

  const suppression = await emailSuppressionFor('complaint@example.test');
  assert.equal(suppression?.reason, 'complaint');

  let fetchCalls = 0;
  const send = (async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const mail = await sendAccountEmail(
    { kind: 'email_verification', to: 'COMPLAINT@example.test', subject: 'Verify', text: 'Verify' },
    { apiKey: 're_test_key', from: 'noreply@example.test' },
    send
  );
  assert.equal(mail.outcome, 'suppressed');
  assert.match(mail.reason ?? '', /spam complaint/);
  assert.equal(fetchCalls, 0);
});

test('a temporary bounce is stored but does not block the address', async () => {
  const body = eventPayload('email.bounced', {
    email_id: 'email-temp-bounce',
    to: ['temporary@example.test'],
    bounce: {
      type: 'Temporary',
      subType: 'MailboxFull',
      message: 'Mailbox is full',
    },
  });
  const headers = signedHeaders(body, 'msg-temp-bounce');
  assert.equal(isHardBounce(verifyResendWebhook(body, headers, SECRET)), false);

  const response = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(body, headers))
  );
  assert.equal(response.status, 200);
  const result = (await response.json()) as { suppressed?: number };
  assert.equal(result.suppressed, 0);

  const events = await all<{ bounce_type: string | null }>(
    'SELECT bounce_type FROM email_delivery_events WHERE event_id = ?',
    ['msg-temp-bounce']
  );
  assert.equal(events.length, 1);
  assert.equal(events[0]?.bounce_type, 'Temporary');
  assert.equal(await isEmailSuppressed('temporary@example.test'), false);
});

test('a repeated webhook delivery stores one event and one suppression', async () => {
  const body = eventPayload('email.complained', {
    email_id: 'email-repeat',
    to: ['Repeat@Example.test'],
  });
  const headers = signedHeaders(body, 'msg-repeat');
  await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, async () => {
    for (let i = 0; i < 2; i += 1) {
      const response = await resendWebhook(webhookRequest(body, headers));
      assert.equal(response.status, 200);
    }
  });

  const events = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM email_delivery_events WHERE event_id = ?',
    ['msg-repeat']
  );
  const suppressions = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM email_suppressions WHERE email = ?',
    ['repeat@example.test']
  );
  assert.equal(Number(events[0]?.count), 1);
  assert.equal(Number(suppressions[0]?.count), 1);
});

test('events other than delivery, bounce, and complaint are ignored', async () => {
  const body = eventPayload('email.sent', { to: ['ignored@example.test'] });
  const headers = signedHeaders(body, 'msg-ignored');
  const response = await withEnv({ RESEND_WEBHOOK_SECRET: SECRET }, () =>
    resendWebhook(webhookRequest(body, headers))
  );
  assert.equal(response.status, 200);
  const result = (await response.json()) as { action?: string };
  assert.equal(result.action, 'ignored');

  const events = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM email_delivery_events WHERE event_id = ?',
    ['msg-ignored']
  );
  assert.equal(Number(events[0]?.count), 0);
  assert.equal(await isEmailSuppressed('ignored@example.test'), false);
});
