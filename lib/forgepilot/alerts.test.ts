import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALERT_FROM_DEFAULT,
  ALERT_TIMEOUT_MS,
  OVERDUE_ALERT_COOLDOWN_MS,
  RESEND_ENDPOINT,
  alertConfig,
  alertIsDue,
  buildFailedAlert,
  domainHealthAlert,
  outsideCheckFailedAlert,
  outsideCheckUnreadableAlert,
  previewOverdueAlert,
  sendAlert,
  type OverdueNotice,
} from './alerts';
import { errorSummary } from './logger';

const CONFIG = { apiKey: 're_test_key', to: 'owner@example.test', from: undefined };

function fakeFetch(status: number, body: string) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { calls, send };
}

const NOTICE: OverdueNotice = {
  projectId: 'proj-late',
  deploymentId: 'dep-1',
  url: 'https://proj-late.example.workers.dev',
  workspaceId: 'ws-default',
  waitedMinutes: 45,
};

test('a build failure mail names the build, the workspace and the reason', () => {
  const message = buildFailedAlert({
    projectId: 'proj-1',
    projectName: 'Billing portal',
    workspaceId: 'ws-default',
    reason: 'the model answered 500',
    at: '2026-12-11T09:00:00.000Z',
  });

  assert.equal(message.kind, 'build_failed');
  assert.match(message.subject, /Billing portal/);
  assert.match(message.text, /ws-default/);
  assert.match(message.text, /proj-1/);
  assert.match(message.text, /the model answered 500/);
});

test('a late publish mail counts the publishes and lists each one', () => {
  const one = previewOverdueAlert([NOTICE], '2026-12-11T09:00:00.000Z');
  assert.match(one.subject, /^1 publish waited too long/);
  assert.match(one.text, /proj-late/);
  assert.match(one.text, /45 min/);

  const two = previewOverdueAlert([NOTICE, { ...NOTICE, projectId: 'proj-two' }], '2026-12-11T09:00:00.000Z');
  assert.match(two.subject, /^2 publishes waited too long/);
  assert.match(two.text, /proj-two/);
});

test('a broken outside check mail names the workflow and the run', () => {
  const message = outsideCheckFailedAlert(
    {
      workflow: 'verify-builds.yml',
      conclusion: 'failure',
      createdAt: '2026-12-12T05:00:39Z',
      url: 'https://github.com/o/r/actions/runs/9',
      failedRuns: 2,
    },
    '2026-12-12T05:20:00.000Z'
  );

  assert.equal(message.kind, 'outside_check_failed');
  assert.match(message.subject, /twice in a row/);
  assert.match(message.text, /failed 2 runs in a row/);
  assert.match(message.text, /verify-builds\.yml/);
  assert.match(message.text, /runs\/9/, 'the mail links the run');

  const three = outsideCheckFailedAlert(
    { workflow: 'verify-builds.yml', conclusion: 'cancelled', createdAt: '', url: '', failedRuns: 3 },
    '2026-12-12T06:00:00.000Z'
  );
  assert.match(three.subject, /3 runs in a row/);
  assert.match(three.text, /cancelled/);
});

test('an unreadable outside check mail says why it could not be read', () => {
  const message = outsideCheckUnreadableAlert(
    { reason: 'GitHub answered 401, so the last outside check was not read.' },
    '2026-12-12T06:00:00.000Z'
  );

  assert.equal(message.kind, 'outside_check_unreadable');
  assert.match(message.subject, /could not be read/);
  assert.match(message.text, /GitHub answered 401/);
});

test('no key or recipient means no mail and no error', async () => {
  const { calls, send } = fakeFetch(200, '{"id":"mail-1"}');
  const result = await sendAlert(
    previewOverdueAlert([NOTICE], '2026-12-11T09:00:00.000Z'),
    { apiKey: undefined, to: undefined },
    send
  );

  assert.equal(result.outcome, 'skipped');
  assert.equal(calls.length, 0, 'nothing left the app without a key');
});

test('a configured sender posts one message to the mail sender', async () => {
  const { calls, send } = fakeFetch(200, '{"id":"mail-1"}');
  const result = await sendAlert(
    previewOverdueAlert([NOTICE], '2026-12-11T09:00:00.000Z'),
    CONFIG,
    send
  );

  assert.equal(result.outcome, 'sent');
  assert.equal(result.id, 'mail-1');
  assert.equal(calls[0]?.url, RESEND_ENDPOINT);

  const body = JSON.parse(String(calls[0]?.init?.body)) as {
    from: string;
    to: string[];
    subject: string;
    text: string;
  };
  assert.equal(body.from, ALERT_FROM_DEFAULT, 'the shared sender needs no verified domain');
  assert.deepEqual(body.to, ['owner@example.test']);
  assert.match(body.text, /proj-late/);
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer re_test_key');
});

test('a refused send reports the status instead of throwing', async () => {
  const { send } = fakeFetch(422, '{"message":"domain is not verified"}');
  const result = await sendAlert(
    buildFailedAlert({
      projectId: 'proj-1',
      projectName: 'Billing portal',
      workspaceId: 'ws-default',
      reason: 'nope',
      at: '2026-12-11T09:00:00.000Z',
    }),
    CONFIG,
    send
  );

  assert.equal(result.outcome, 'failed');
  assert.match(result.reason ?? '', /422/);
});

test('a sender that never answers is cut off at the timeout', async () => {
  const hanging = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
  const started = Date.now();

  const result = await sendAlert(
    previewOverdueAlert([NOTICE], '2026-12-11T09:00:00.000Z'),
    CONFIG,
    hanging,
    20
  );

  const took = Date.now() - started;
  assert.equal(result.outcome, 'failed');
  assert.match(result.reason ?? '', /did not answer in 0\.02 s/);
  assert.ok(took < 1_000, `the caller is not held by the sender (waited ${took} ms)`);
});

test('the timeout is logged as a failed send', async () => {
  const hanging = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
  const before = errorSummary().byEvent['alert.failed'] ?? 0;

  await sendAlert(previewOverdueAlert([NOTICE], '2026-12-11T09:00:00.000Z'), CONFIG, hanging, 20);

  const after = errorSummary().byEvent['alert.failed'] ?? 0;
  assert.ok(after > before, 'the timeout reaches the error count');
});

test('a suppressed alert recipient is skipped without calling the sender', async () => {
  const { calls, send } = fakeFetch(200, '{"id":"mail-1"}');
  const result = await sendAlert(
    previewOverdueAlert([NOTICE], '2026-12-11T09:00:00.000Z'),
    CONFIG,
    send,
    undefined,
    async (email) => email === 'owner@example.test'
  );

  assert.equal(result.outcome, 'skipped');
  assert.match(result.reason ?? '', /blocked after a bounce or complaint/);
  assert.equal(calls.length, 0, 'a blocked alert recipient gets no mail');
});

test('the default timeout is short enough to keep a reply quick', () => {
  assert.ok(ALERT_TIMEOUT_MS <= 2_000, 'two seconds or less');
});

test('the settings read from the environment and stay undefined when unset', () => {
  assert.deepEqual(alertConfig({}), { apiKey: undefined, to: undefined, from: undefined });
  assert.deepEqual(
    alertConfig({ RESEND_API_KEY: ' re_key ', ALERT_EMAIL_TO: 'a@b.test', ALERT_EMAIL_FROM: '' }),
    { apiKey: 're_key', to: 'a@b.test', from: undefined }
  );
});

test('a custom domain health mail names each broken check and address', () => {
  const one = domainHealthAlert(
    [
      {
        hostname: 'app.example.test',
        projectId: 'proj-1',
        workspaceId: 'ws-1',
        checkedAt: '2026-12-21T12:00:00.000Z',
        issues: [
          { component: 'dns', detail: 'No CNAME record was found; expected customers.saas.test.' },
          { component: 'uptime', detail: 'The site answered HTTP 503 over HTTPS.' },
        ],
      },
    ],
    '2026-12-21T12:15:00.000Z'
  );

  assert.equal(one.kind, 'domain_unhealthy');
  assert.match(one.subject, /app\.example\.test/);
  assert.match(one.subject, /DNS, Uptime/);
  assert.match(one.text, /DNS: No CNAME record was found/);
  assert.match(one.text, /Uptime: The site answered HTTP 503/);
  assert.match(one.text, /proj-1/);
  assert.match(one.text, /ws-1/);

  const two = domainHealthAlert(
    [
      {
        hostname: 'one.example.test',
        projectId: 'proj-1',
        workspaceId: 'ws-1',
        checkedAt: '2026-12-21T12:00:00.000Z',
        issues: [{ component: 'https', detail: 'The HTTPS certificate check failed.' }],
      },
      {
        hostname: 'two.example.test',
        projectId: 'proj-2',
        workspaceId: 'ws-2',
        checkedAt: '2026-12-21T12:00:00.000Z',
        issues: [{ component: 'dns', detail: 'The DNS name does not exist.' }],
      },
    ],
    '2026-12-21T12:15:00.000Z'
  );
  assert.match(two.subject, /^2 custom domains have problems/);
  assert.match(two.text, /one\.example\.test/);
  assert.match(two.text, /two\.example\.test/);
  assert.match(two.text, /HTTPS:/);
  assert.match(two.text, /DNS:/);
});

test('the cooldown allows one mail per window', () => {
  const now = Date.parse('2026-12-11T09:00:00.000Z');

  assert.equal(alertIsDue(undefined, now), true, 'a wait with no record sends');
  assert.equal(alertIsDue(new Date(now - 60_000).toISOString(), now), false);
  assert.equal(
    alertIsDue(new Date(now - OVERDUE_ALERT_COOLDOWN_MS).toISOString(), now),
    true,
    'the window is open again at exactly six hours'
  );
});
