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

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-alerts-store-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

import { OVERDUE_ALERT_COOLDOWN_MS, RESEND_ENDPOINT, alertIsDue } from './alerts';
import {
  notifyOutsideCheckFailed,
  notifyOutsideCheckUnreadable,
  type ThrottleStore,
} from './alerts-store';
import type { OutsideCheckRead } from './verify-run-status';

// The check runs outside the Worker, so a failure there shows only on GitHub.
// One mail reaches a person, and the six-hour limit keeps a broken check from
// sending four mails an hour.

const CONFIG = { apiKey: 're_test_key', to: 'owner@example.test', from: undefined };

function readWith(streak: number): OutsideCheckRead {
  return {
    status: {
      workflow: 'verify-builds.yml',
      status: 'completed',
      conclusion: 'failure',
      createdAt: '2026-12-12T05:00:39Z',
      url: 'https://github.com/o/r/actions/runs/9',
    },
    reason: null,
    streak,
  };
}

/** A sender that keeps what left, so a test can count the mails. */
function sender(status = 200) {
  const mails: Array<{ subject: string; to: string[] }> = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { subject: string; to: string[] };
    mails.push({ subject: body.subject, to: body.to });
    assert.equal(String(url), RESEND_ENDPOINT);
    return new Response(JSON.stringify({ id: `mail-${mails.length}` }), { status });
  }) as unknown as typeof fetch;
  return { mails, send };
}

/** The same rule as the app, kept in memory instead of a `meta` row. */
function memoryStore(): ThrottleStore & { last: () => string | undefined } {
  let last: string | undefined;
  return {
    due: async (now: number) => alertIsDue(last, now),
    markSent: async (at: string) => {
      last = at;
    },
    last: () => last,
  };
}

test('two failed runs in a row send one mail, and one failure sends nothing', async () => {
  const store = memoryStore();

  const single = sender();
  await notifyOutsideCheckFailed(readWith(1), Date.parse('2026-12-12T06:00:00.000Z'), CONFIG, single.send, store);
  assert.deepEqual(single.mails, [], 'one failed run is a flake');

  const twice = sender();
  await notifyOutsideCheckFailed(readWith(2), Date.parse('2026-12-12T06:00:00.000Z'), CONFIG, twice.send, store);
  assert.equal(twice.mails.length, 1, 'two failed runs reach a person');
  assert.match(twice.mails[0].subject, /twice in a row/);
  assert.deepEqual(twice.mails[0].to, ['owner@example.test']);
  assert.match(store.last() ?? '', /^2026-12-12T06:00:00\.000Z$/);
});

test('a check that stays broken sends nothing inside six hours', async () => {
  const store = memoryStore();
  const first = sender();
  const start = Date.parse('2026-12-12T06:00:00.000Z');
  await notifyOutsideCheckFailed(readWith(2), start, CONFIG, first.send, store);
  assert.equal(first.mails.length, 1);

  const early = sender();
  await notifyOutsideCheckFailed(readWith(2), start + 60 * 60 * 1000, CONFIG, early.send, store);
  assert.deepEqual(early.mails, [], 'one hour later is still inside the window');

  const again = sender();
  const later = start + OVERDUE_ALERT_COOLDOWN_MS;
  await notifyOutsideCheckFailed(readWith(2), later, CONFIG, again.send, store);
  assert.equal(again.mails.length, 1, 'the window is open again at six hours');
});

test('a send that failed is not remembered, so the next run tries again', async () => {
  const store = memoryStore();

  const refused = sender(500);
  await notifyOutsideCheckFailed(readWith(2), Date.parse('2026-12-12T06:00:00.000Z'), CONFIG, refused.send, store);
  assert.equal(store.last(), undefined, 'no mail left, so the window stays open');

  const retry = sender();
  await notifyOutsideCheckFailed(readWith(2), Date.parse('2026-12-12T06:15:00.000Z'), CONFIG, retry.send, store);
  assert.equal(retry.mails.length, 1, 'a quarter of an hour later it is sent');
});

test('a broken store still lets the mail out', async () => {
  const mails: string[] = [];
  const send = (async () => {
    mails.push('sent');
    return new Response(JSON.stringify({ id: 'mail-1' }), { status: 200 });
  }) as unknown as typeof fetch;
  const store: ThrottleStore = {
    due: async () => {
      throw new Error('the store is down');
    },
    markSent: async () => undefined,
  };

  await notifyOutsideCheckFailed(readWith(2), Date.parse('2026-12-12T06:00:00.000Z'), CONFIG, send, store);
  assert.equal(mails.length, 1, 'a store that cannot say is no reason to stay silent');
});

const UNREADABLE = {
  status: null,
  reason: 'No GITHUB_ACTIONS_TOKEN is set, so the last outside check was not read.',
  streak: 0,
};

test('a check that cannot be read sends one mail and nothing inside six hours', async () => {
  const store = memoryStore();
  const start = Date.parse('2026-12-12T06:00:00.000Z');

  const first = sender();
  await notifyOutsideCheckUnreadable(UNREADABLE, start, CONFIG, first.send, store);
  assert.equal(first.mails.length, 1, 'no token, an error or a timeout reaches a person');
  assert.match(first.mails[0].subject, /could not be read/);
  assert.match(store.last() ?? '', /^2026-12-12T06:00:00\.000Z$/);

  const early = sender();
  await notifyOutsideCheckUnreadable(UNREADABLE, start + 60 * 60 * 1000, CONFIG, early.send, store);
  assert.deepEqual(early.mails, [], 'one hour later is still inside the window');

  const later = sender();
  await notifyOutsideCheckUnreadable(
    UNREADABLE,
    start + OVERDUE_ALERT_COOLDOWN_MS,
    CONFIG,
    later.send,
    store
  );
  assert.equal(later.mails.length, 1, 'the window is open again at six hours');
});

test('a read that answered sends no unreadable mail, and no answer sends no failure mail', async () => {
  const store = memoryStore();
  const start = Date.parse('2026-12-12T06:00:00.000Z');

  const readable = sender();
  await notifyOutsideCheckUnreadable(
    { status: readWith(0).status, reason: null },
    start,
    CONFIG,
    readable.send,
    store
  );
  assert.deepEqual(readable.mails, [], 'a read that answered is not unreadable');

  const quiet = sender();
  await notifyOutsideCheckFailed({ status: null, streak: 0 }, start, CONFIG, quiet.send, store);
  assert.deepEqual(quiet.mails, [], 'no answer is mailed as unreadable, not as a failure');
});
