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
  SIGN_IN_EMAIL_ATTEMPT_LIMIT,
  SIGN_IN_EMAIL_WINDOW_MS,
  SIGN_IN_IP_ATTEMPT_LIMIT,
  SIGN_IN_IP_WINDOW_MS,
  TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
  TWO_FACTOR_ACCOUNT_WINDOW_MS,
  clearPasswordSignInRateLimit,
  clearTwoFactorSignInRateLimit,
  consumeAccountEmailRateLimit,
  consumePasswordSignInRateLimit,
  consumeTwoFactorSignInRateLimit,
} = await import('./account-rate-limit');
const { all } = await import('./db');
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

test('password sign-in budget is per email across networks, resets after the window and clears after success', async () => {
  const now = 1_800_100_000_000;
  const email = 'SignIn.Person@Example.test';

  for (let i = 0; i < SIGN_IN_EMAIL_ATTEMPT_LIMIT; i += 1) {
    const result = await consumePasswordSignInRateLimit(email.toLowerCase(), {
      ip: `198.51.100.${i + 1}`,
      now,
    });
    assert.equal(result.allowed, true);
  }

  const blocked = await consumePasswordSignInRateLimit(email, {
    ip: '198.51.100.90',
    now: now + 1_000,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(
    blocked.retryAfterSeconds,
    Math.ceil((SIGN_IN_EMAIL_WINDOW_MS - 1_000) / 1000)
  );

  const afterWindowAt = now + SIGN_IN_EMAIL_WINDOW_MS;
  const afterWindow = await consumePasswordSignInRateLimit(email, {
    ip: '198.51.100.91',
    now: afterWindowAt,
  });
  assert.equal(afterWindow.allowed, true, 'the email window resets');

  const clearAt = afterWindowAt + 1_000;
  for (let i = 0; i < SIGN_IN_EMAIL_ATTEMPT_LIMIT - 1; i += 1) {
    const result = await consumePasswordSignInRateLimit(email, {
      ip: `198.51.100.${i + 100}`,
      now: clearAt,
    });
    assert.equal(result.allowed, true);
  }
  await clearPasswordSignInRateLimit(email);
  const afterClear = await consumePasswordSignInRateLimit(email, {
    ip: '198.51.100.150',
    now: clearAt + 1_000,
  });
  assert.equal(afterClear.allowed, true, 'a correct password gives the address a new budget');
});

test('password sign-in budget is per IP across addresses and resets after the window', async () => {
  const now = 1_800_200_000_000;
  const ip = '192.0.2.44';

  for (let i = 0; i < SIGN_IN_IP_ATTEMPT_LIMIT; i += 1) {
    const result = await consumePasswordSignInRateLimit(`spray-${i}@example.test`, { ip, now });
    assert.equal(result.allowed, true);
  }

  const blocked = await consumePasswordSignInRateLimit('blocked-spray@example.test', {
    ip,
    now: now + 1_000,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, Math.ceil((SIGN_IN_IP_WINDOW_MS - 1_000) / 1000));

  const otherIp = await consumePasswordSignInRateLimit('blocked-spray@example.test', {
    ip: '192.0.2.45',
    now: now + 1_000,
  });
  assert.equal(otherIp.allowed, true, 'another IP has its own quota');

  const afterWindow = await consumePasswordSignInRateLimit('blocked-spray@example.test', {
    ip,
    now: now + SIGN_IN_IP_WINDOW_MS,
  });
  assert.equal(afterWindow.allowed, true, 'the IP window resets');
});

test('two-step budget is per account across networks, resets after the window and clears after success', async () => {
  const now = 1_800_300_000_000;
  const accountId = 'usr_two_factor_budget';

  for (let i = 0; i < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT; i += 1) {
    const result = await consumeTwoFactorSignInRateLimit({
      accountId,
      ip: `203.0.113.${i + 1}`,
      now,
    });
    assert.equal(result.allowed, true);
  }

  const blocked = await consumeTwoFactorSignInRateLimit({
    accountId,
    ip: '203.0.113.90',
    now: now + 1_000,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(
    blocked.retryAfterSeconds,
    Math.ceil((TWO_FACTOR_ACCOUNT_WINDOW_MS - 1_000) / 1000)
  );

  const afterWindowAt = now + TWO_FACTOR_ACCOUNT_WINDOW_MS;
  const afterWindow = await consumeTwoFactorSignInRateLimit({
    accountId,
    ip: '203.0.113.91',
    now: afterWindowAt,
  });
  assert.equal(afterWindow.allowed, true, 'the account window resets');

  const oneMore = await consumeTwoFactorSignInRateLimit({
    accountId,
    ip: '203.0.113.92',
    now: afterWindowAt + 1_000,
  });
  assert.equal(oneMore.allowed, true);
  await clearTwoFactorSignInRateLimit(accountId);
  const afterClear = await consumeTwoFactorSignInRateLimit({
    accountId,
    ip: '203.0.113.93',
    now: afterWindowAt + 2_000,
  });
  assert.equal(afterClear.allowed, true, 'a correct code gives the account a new budget');
});

test('two-step budget is per IP across accounts and resets after the window', async () => {
  const now = 1_800_350_000_000;
  const ip = '192.0.2.55';

  for (let i = 0; i < SIGN_IN_IP_ATTEMPT_LIMIT; i += 1) {
    const result = await consumeTwoFactorSignInRateLimit({
      accountId: `usr_two_factor_spray_${i}`,
      ip,
      now,
    });
    assert.equal(result.allowed, true);
  }

  const blocked = await consumeTwoFactorSignInRateLimit({
    accountId: 'usr_two_factor_spray_blocked',
    ip,
    now: now + 1_000,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, Math.ceil((SIGN_IN_IP_WINDOW_MS - 1_000) / 1000));

  const otherIp = await consumeTwoFactorSignInRateLimit({
    accountId: 'usr_two_factor_spray_blocked',
    ip: '192.0.2.56',
    now: now + 1_000,
  });
  assert.equal(otherIp.allowed, true, 'another IP has its own quota');

  const afterWindow = await consumeTwoFactorSignInRateLimit({
    accountId: 'usr_two_factor_spray_blocked',
    ip,
    now: now + SIGN_IN_IP_WINDOW_MS,
  });
  assert.equal(afterWindow.allowed, true, 'the IP window resets');
});

test('parallel password tries cannot exceed the email budget', async () => {
  const now = 1_800_400_000_000;
  const email = 'parallel-budget@example.test';
  const results = await Promise.all(
    Array.from({ length: SIGN_IN_EMAIL_ATTEMPT_LIMIT + 5 }, (_, i) =>
      consumePasswordSignInRateLimit(email, { ip: `10.0.0.${i + 1}`, now })
    )
  );
  assert.equal(
    results.filter((result) => result.allowed).length,
    SIGN_IN_EMAIL_ATTEMPT_LIMIT,
    'no parallel burst slips past the budget'
  );
  assert.ok(results.filter((result) => !result.allowed).every((result) => result.retryAfterSeconds > 0));
});

test('sign-in limit keys never hold raw addresses, account ids or IPs', async () => {
  const now = 1_800_500_000_000;
  await consumePasswordSignInRateLimit('raw-address@example.test', {
    ip: '203.0.113.250',
    now,
  });
  await consumeTwoFactorSignInRateLimit({
    accountId: 'usr_raw_account',
    ip: '203.0.113.251',
    now,
  });
  const rows = await all<{ key: string }>('SELECT key FROM login_rate_limits');
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.match(row.key, /^signin:(password|two_factor):(email|ip|account):[a-f0-9]{64}$/);
    assert.equal(row.key.includes('raw-address'), false);
    assert.equal(row.key.includes('usr_raw_account'), false);
    assert.equal(row.key.includes('203.0.113.250'), false);
    assert.equal(row.key.includes('203.0.113.251'), false);
  }
});
