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

const {
  ACCOUNT_EMAIL_ADDRESS_LIMIT,
  ACCOUNT_EMAIL_COOLDOWN_MS,
  ACCOUNT_EMAIL_IP_LIMIT,
  ACCOUNT_EMAIL_IP_WINDOW_MS,
  ACCOUNT_EMAIL_WINDOW_MS,
  consumeAccountEmailRateLimit,
} = await import('./account-rate-limit');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-rate-limit-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('one address can get one account email per minute and three per window', async () => {
  const now = 1_800_000_000_000;
  const ip = '203.0.113.10';
  const email = 'Person@Example.test';

  assert.equal((await consumeAccountEmailRateLimit(email, { ip, now })).allowed, true);
  const tooSoon = await consumeAccountEmailRateLimit(email.toLowerCase(), {
    ip,
    now: now + 1_000,
  });
  assert.equal(tooSoon.allowed, false);
  assert.equal(tooSoon.retryAfterSeconds, 59);

  assert.equal(
    (await consumeAccountEmailRateLimit(email, { ip, now: now + ACCOUNT_EMAIL_COOLDOWN_MS }))
      .allowed,
    true
  );
  assert.equal(
    (await consumeAccountEmailRateLimit(email, { ip, now: now + ACCOUNT_EMAIL_COOLDOWN_MS * 2 }))
      .allowed,
    true
  );
  assert.equal(ACCOUNT_EMAIL_ADDRESS_LIMIT, 3);

  const capped = await consumeAccountEmailRateLimit(email, {
    ip,
    now: now + ACCOUNT_EMAIL_COOLDOWN_MS * 3,
  });
  assert.equal(capped.allowed, false);
  assert.ok(capped.retryAfterSeconds > 0);

  const afterWindow = await consumeAccountEmailRateLimit(email, {
    ip,
    now: now + ACCOUNT_EMAIL_WINDOW_MS,
  });
  assert.equal(afterWindow.allowed, true, 'a new window allows another email');
});

test('one IP can request only 20 account emails in ten minutes across addresses', async () => {
  const now = 1_800_000_000_000;
  const ip = '203.0.113.20';

  for (let i = 0; i < ACCOUNT_EMAIL_IP_LIMIT; i += 1) {
    const result = await consumeAccountEmailRateLimit(`person-${i}@example.test`, { ip, now });
    assert.equal(result.allowed, true);
  }

  const blocked = await consumeAccountEmailRateLimit('blocked@example.test', { ip, now });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, Math.ceil(ACCOUNT_EMAIL_IP_WINDOW_MS / 1000));

  const otherIp = await consumeAccountEmailRateLimit('blocked@example.test', {
    ip: '203.0.113.21',
    now,
  });
  assert.equal(otherIp.allowed, true, 'another IP has its own quota');

  const afterWindow = await consumeAccountEmailRateLimit('blocked@example.test', {
    ip,
    now: now + ACCOUNT_EMAIL_IP_WINDOW_MS,
  });
  assert.equal(afterWindow.allowed, true, 'the IP window resets');
});
