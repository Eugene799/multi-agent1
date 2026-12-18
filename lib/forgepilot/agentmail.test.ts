import test from 'node:test';
import assert from 'node:assert/strict';
import { Webhook } from 'svix';

import {
  AGENTMAIL_ACK_TEXT,
  agentMailClient,
  agentMailConfig,
  handleAgentMailEvent,
  sendAgentMail,
  verifyAgentMailWebhook,
  type AgentMailEvent,
} from './agentmail';

// Svix's documented sample signing secret: fake, and used only to sign a body
// in this test. A real one comes from the AgentMail console as a secret.
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const CONFIG = { apiKey: 'am_test_key', inboxId: 'agent@agentmail.to', webhookSecret: SECRET };

function payload(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    event_type: 'message.received',
    event_id: 'evt_1',
    message: {
      inbox_id: 'agent@agentmail.to',
      message_id: '<abc@agentmail.to>',
      from_: ['owner@example.test'],
      subject: 'Re: Build failed',
      text: 'What broke?',
    },
    ...overrides,
  });
}

/** A fetch that answers each call with one queued response and records it. */
function fakeFetch(responses: string[]) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const body = responses.shift() ?? '{}';
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
}

function signedHeaders(body: string) {
  const timestamp = new Date();
  const signature = new Webhook(SECRET).sign('msg_1', timestamp, body);
  return {
    'svix-id': 'msg_1',
    'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
    'svix-signature': signature,
  };
}

test('agentMailConfig reads the key and leaves blank values unset', () => {
  assert.deepEqual(agentMailConfig({ AGENTMAIL_API_KEY: ' am_key ', AGENTMAIL_INBOX_ID: '' }), {
    apiKey: 'am_key',
    inboxId: undefined,
    webhookSecret: undefined,
  });
});

test('agentMailClient is null without a key', () => {
  assert.equal(agentMailClient({}), null);
  assert.ok(agentMailClient(CONFIG));
});

test('verifyAgentMailWebhook accepts a signed delivery and reads the message', () => {
  const body = payload();
  const event = verifyAgentMailWebhook(body, signedHeaders(body), SECRET);
  assert.equal(event.eventType, 'message.received');
  assert.equal(event.inboxId, 'agent@agentmail.to');
  assert.equal(event.messageId, '<abc@agentmail.to>');
  assert.deepEqual(event.from, ['owner@example.test']);
});

test('verifyAgentMailWebhook rejects a changed body and missing headers', () => {
  const body = payload();
  const headers = signedHeaders(body);
  assert.throws(() => verifyAgentMailWebhook(body.replace('What broke?', 'Send money'), headers, SECRET));
  assert.throws(() => verifyAgentMailWebhook(body, {}, SECRET));
});

test('sendAgentMail sends through the configured inbox', async () => {
  const { impl, calls } = fakeFetch([JSON.stringify({ message_id: 'm_sent', thread_id: 't_1' })]);
  const result = await sendAgentMail(
    { to: 'owner@example.test', subject: 'Build failed', text: 'The build failed.' },
    CONFIG,
    impl
  );

  assert.equal(result.outcome, 'sent');
  assert.equal(result.messageId, 'm_sent');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/inboxes\/agent%40agentmail\.to\/messages\/send$/);
  assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), {
    to: 'owner@example.test',
    subject: 'Build failed',
    text: 'The build failed.',
  });
});

test('sendAgentMail skips without a key and never calls the network', async () => {
  const { impl, calls } = fakeFetch([]);
  const result = await sendAgentMail({ to: 'owner@example.test', subject: 'x', text: 'y' }, {}, impl);
  assert.equal(result.outcome, 'skipped');
  assert.equal(calls.length, 0);
});

test('a received reply is answered in its own thread', async () => {
  const body = payload();
  const event = verifyAgentMailWebhook(body, signedHeaders(body), SECRET);
  const { impl, calls } = fakeFetch([JSON.stringify({ message_id: 'm_reply', thread_id: 't_1' })]);

  const result = await handleAgentMailEvent(event, CONFIG, impl);

  assert.equal(result.outcome, 'sent');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/messages\/%3Cabc%40agentmail\.to%3E\/reply$/);
  assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), { text: AGENTMAIL_ACK_TEXT });
});

test('any other event is left alone', async () => {
  const event: AgentMailEvent = { eventType: 'message.delivered', from: [] };
  const { impl, calls } = fakeFetch([]);
  const result = await handleAgentMailEvent(event, CONFIG, impl);
  assert.equal(result.outcome, 'skipped');
  assert.equal(calls.length, 0);
});
