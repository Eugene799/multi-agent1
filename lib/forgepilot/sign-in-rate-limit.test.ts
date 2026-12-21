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
const { POST: loginTwoFactor } = await import('@/app/api/auth/login/2fa/route');
const {
  createAccount,
  createPasswordResetToken,
  resetPasswordWithToken,
} = await import('./auth');
const {
  createLoginChallenge,
  enableTwoFactor,
  startTwoFactorSetup,
} = await import('./account-security');
const { run } = await import('./db');
const { LOGIN_CHALLENGE_TTL_MS, totpCodeForStep, totpStepAt } = await import('./two-factor');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const {
  SIGN_IN_EMAIL_ATTEMPT_LIMIT,
  SIGN_IN_IP_ATTEMPT_LIMIT,
  TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
} = await import('./account-rate-limit');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-sign-in-rate-limit-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function jsonRequest(url: string, body: unknown, ip: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'cf-connecting-ip': ip,
    },
    body: JSON.stringify(body),
  });
}

/** A code that is not valid in the current +-1 step window. */
function invalidWindowCode(secret: string, step: number): string {
  const taken = new Set(
    [step - 1, step, step + 1].map((candidate) => totpCodeForStep(secret, candidate))
  );
  let candidate = '000000';
  while (taken.has(candidate)) {
    candidate = String((Number(candidate) + 1) % 1_000_000).padStart(6, '0');
  }
  return candidate;
}

async function resetLimits(): Promise<void> {
  await run('DELETE FROM login_rate_limits');
}

async function createTwoFactorUser(email: string, password = 'correct horse battery') {
  const user = await createAccount({ email, password }, { emailVerified: true });
  const now = Date.now();
  const step = totpStepAt(now);
  const { secret } = await startTwoFactorSetup(user.id);
  const { recoveryCodes } = await enableTwoFactor(user.id, totpCodeForStep(secret, step), {
    now,
  });
  return { user, secret, recoveryCodes };
}

test('password sign-in stops after the email limit and ignores letter case', async () => {
  await resetLimits();
  const email = 'signin-password-limit@team.dev';
  const password = 'correct horse battery';
  await createAccount({ email, password }, { emailVerified: true });

  for (let i = 0; i < SIGN_IN_EMAIL_ATTEMPT_LIMIT; i += 1) {
    const response = await login(
      jsonRequest(
        'https://forgepilot.example/api/auth/login',
        { email, password: `wrong password ${i}` },
        `198.51.100.${i + 1}`
      )
    );
    assert.equal(response.status, 401, `wrong try ${i + 1} is checked`);
  }

  const blocked = await login(
    jsonRequest(
      'https://forgepilot.example/api/auth/login',
      { email, password },
      '198.51.100.50'
    )
  );
  assert.equal(blocked.status, 429, 'the next try is blocked even with the right password');
  const body = (await blocked.json()) as { code?: string; retryAfterSeconds?: number };
  assert.equal(body.code, 'rate_limited');
  assert.ok((body.retryAfterSeconds ?? 0) >= 1);
  assert.ok(blocked.headers.get('retry-after'));
  assert.equal(blocked.headers.get('set-cookie'), null);

  const mixedCase = await login(
    jsonRequest(
      'https://forgepilot.example/api/auth/login',
      { email: email.toUpperCase(), password },
      '198.51.100.51'
    )
  );
  assert.equal(mixedCase.status, 429, 'letter case does not get around the address budget');
});

test('a correct password clears the address budget for the next sign-in', async () => {
  await resetLimits();
  const email = 'signin-password-clear@team.dev';
  const password = 'correct horse battery';
  await createAccount({ email, password }, { emailVerified: true });

  for (let i = 0; i < 5; i += 1) {
    const response = await login(
      jsonRequest(
        'https://forgepilot.example/api/auth/login',
        { email, password: 'wrong password' },
        `203.0.113.${i + 1}`
      )
    );
    assert.equal(response.status, 401);
  }
  const success = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password }, '203.0.113.10')
  );
  assert.equal(success.status, 200);
  assert.ok(success.headers.get('set-cookie'));

  for (let i = 0; i < SIGN_IN_EMAIL_ATTEMPT_LIMIT - 1; i += 1) {
    const response = await login(
      jsonRequest(
        'https://forgepilot.example/api/auth/login',
        { email, password: 'wrong password' },
        `203.0.113.${i + 11}`
      )
    );
    assert.equal(response.status, 401, `try ${i + 1} after success is checked`);
  }
  const secondSuccess = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password }, '203.0.113.25')
  );
  assert.equal(secondSuccess.status, 200, 'the budget starts again after success');
});

test('password sign-in stops a spray from one IP across addresses', async () => {
  await resetLimits();
  const email = 'signin-password-ip@team.dev';
  const password = 'correct horse battery';
  await createAccount({ email, password }, { emailVerified: true });
  const ip = '192.0.2.10';

  for (let i = 0; i < SIGN_IN_IP_ATTEMPT_LIMIT; i += 1) {
    const response = await login(
      jsonRequest(
        'https://forgepilot.example/api/auth/login',
        { email: `spray-${i}@team.dev`, password: 'wrong password' },
        ip
      )
    );
    assert.equal(response.status, 401);
  }

  const blocked = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password }, ip)
  );
  assert.equal(blocked.status, 429);
  const body = (await blocked.json()) as { code?: string };
  assert.equal(body.code, 'rate_limited');
  assert.ok(blocked.headers.get('retry-after'));

  const otherIp = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password }, '192.0.2.11')
  );
  assert.equal(otherIp.status, 200, 'another network has its own budget');
});

test('parallel password tries cannot exceed the email budget through the route', async () => {
  await resetLimits();
  const email = 'signin-password-parallel@team.dev';
  const responses = await Promise.all(
    Array.from({ length: SIGN_IN_EMAIL_ATTEMPT_LIMIT + 5 }, (_, i) =>
      login(
        jsonRequest(
          'https://forgepilot.example/api/auth/login',
          { email, password: `wrong password ${i}` },
          `10.10.0.${i + 1}`
        )
      )
    )
  );
  const statuses = responses.map((response) => response.status);
  assert.equal(
    statuses.filter((status) => status === 401).length,
    SIGN_IN_EMAIL_ATTEMPT_LIMIT,
    'only the allowed tries reach the password check'
  );
  assert.equal(statuses.filter((status) => status === 429).length, 5);
});

test('two-step sign-in stops after the account limit across challenges', async () => {
  await resetLimits();
  const { user, secret, recoveryCodes } = await createTwoFactorUser(
    'signin-two-factor-account@team.dev'
  );
  const ip = '198.51.100.70';
  const wrongCode = invalidWindowCode(secret, totpStepAt(Date.now()));
  const perChallenge = 5;

  for (
    let challengeNumber = 0;
    challengeNumber * perChallenge < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT;
    challengeNumber += 1
  ) {
    const challenge = await createLoginChallenge(user.id);
    for (let attempt = 1; attempt <= perChallenge; attempt += 1) {
      const response = await loginTwoFactor(
        jsonRequest(
          'https://forgepilot.example/api/auth/login/2fa',
          { challengeToken: challenge.token, code: wrongCode },
          ip
        )
      );
      const body = (await response.json()) as { code?: string; attemptsRemaining?: number };
      if (attempt < perChallenge) {
        assert.equal(response.status, 400);
        assert.equal(body.code, 'invalid_code');
        assert.equal(body.attemptsRemaining, perChallenge - attempt);
      } else {
        assert.equal(response.status, 429);
        assert.equal(body.code, 'too_many_attempts');
      }
    }
  }

  const fresh = await createLoginChallenge(user.id);
  const blocked = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: fresh.token, code: recoveryCodes[0] },
      ip
    )
  );
  assert.equal(blocked.status, 429, 'a new challenge cannot get around the account budget');
  const blockedBody = (await blocked.json()) as { code?: string; retryAfterSeconds?: number };
  assert.equal(blockedBody.code, 'rate_limited');
  assert.ok((blockedBody.retryAfterSeconds ?? 0) >= 1);
  assert.ok(blocked.headers.get('retry-after'));
  assert.equal(blocked.headers.get('set-cookie'), null);
});

test('a correct two-step code clears the account budget', async () => {
  await resetLimits();
  const { user, secret, recoveryCodes } = await createTwoFactorUser(
    'signin-two-factor-clear@team.dev'
  );
  const ip = '198.51.100.80';
  const wrongCode = invalidWindowCode(secret, totpStepAt(Date.now()));

  const first = await createLoginChallenge(user.id);
  for (let i = 0; i < 4; i += 1) {
    const response = await loginTwoFactor(
      jsonRequest(
        'https://forgepilot.example/api/auth/login/2fa',
        { challengeToken: first.token, code: wrongCode },
        ip
      )
    );
    assert.equal(response.status, 400);
  }
  const success = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: first.token, code: recoveryCodes[0] },
      ip
    )
  );
  assert.equal(success.status, 200);
  assert.ok(success.headers.get('set-cookie'));

  const second = await createLoginChallenge(user.id);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await loginTwoFactor(
      jsonRequest(
        'https://forgepilot.example/api/auth/login/2fa',
        { challengeToken: second.token, code: wrongCode },
        ip
      )
    );
    const body = (await response.json()) as { code?: string };
    if (attempt < 5) {
      assert.equal(response.status, 400);
      assert.equal(body.code, 'invalid_code');
    } else {
      assert.equal(response.status, 429);
      assert.equal(body.code, 'too_many_attempts', 'the challenge cap applies, not the account cap');
    }
  }

  const third = await createLoginChallenge(user.id);
  const secondSuccess = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: third.token, code: recoveryCodes[1] },
      ip
    )
  );
  assert.equal(secondSuccess.status, 200, 'the account budget cleared after the first success');
});

test('two-step sign-in stops a spray from one IP across challenges', async () => {
  await resetLimits();
  const ip = '192.0.2.60';

  for (let i = 0; i < SIGN_IN_IP_ATTEMPT_LIMIT; i += 1) {
    const response = await loginTwoFactor(
      jsonRequest(
        'https://forgepilot.example/api/auth/login/2fa',
        { challengeToken: 'not-a-real-challenge', code: '123456' },
        ip
      )
    );
    assert.equal(response.status, 401);
  }

  const blocked = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: 'not-a-real-challenge', code: '123456' },
      ip
    )
  );
  assert.equal(blocked.status, 429);
  const body = (await blocked.json()) as { code?: string };
  assert.equal(body.code, 'rate_limited');
  assert.ok(blocked.headers.get('retry-after'));

  const otherIp = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: 'not-a-real-challenge', code: '123456' },
      '192.0.2.61'
    )
  );
  assert.equal(otherIp.status, 401);
});

test('expired two-step challenges do not use up the account budget', async () => {
  await resetLimits();
  const { user, recoveryCodes } = await createTwoFactorUser(
    'signin-two-factor-expired@team.dev'
  );
  const ip = '192.0.2.70';

  for (let i = 0; i < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT; i += 1) {
    const expired = await createLoginChallenge(user.id, {
      now: Date.now() - LOGIN_CHALLENGE_TTL_MS - 1_000,
    });
    const response = await loginTwoFactor(
      jsonRequest(
        'https://forgepilot.example/api/auth/login/2fa',
        { challengeToken: expired.token, code: recoveryCodes[0] },
        ip
      )
    );
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { code?: string }).code, 'invalid_challenge');
  }

  const fresh = await createLoginChallenge(user.id);
  const signedIn = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: fresh.token, code: recoveryCodes[0] },
      ip
    )
  );
  assert.equal(signedIn.status, 200, 'expired tokens must not lock the account');
  assert.ok(signedIn.headers.get('set-cookie'));
});

test('a password reset clears password and two-step lockouts', async () => {
  await resetLimits();
  const email = 'signin-reset-clears@team.dev';
  const oldPassword = 'old password 123';
  const newPassword = 'new password 456';
  const { user, secret, recoveryCodes } = await createTwoFactorUser(email, oldPassword);
  const wrongCode = invalidWindowCode(secret, totpStepAt(Date.now()));
  const ip = '192.0.2.80';

  for (let i = 0; i < SIGN_IN_EMAIL_ATTEMPT_LIMIT; i += 1) {
    const response = await login(
      jsonRequest(
        'https://forgepilot.example/api/auth/login',
        { email, password: `wrong password ${i}` },
        ip
      )
    );
    assert.equal(response.status, 401);
  }
  const passwordBlocked = await login(
    jsonRequest(
      'https://forgepilot.example/api/auth/login',
      { email, password: oldPassword },
      ip
    )
  );
  assert.equal(passwordBlocked.status, 429);

  for (let used = 0; used < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT; used += 5) {
    const challenge = await createLoginChallenge(user.id);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await loginTwoFactor(
        jsonRequest(
          'https://forgepilot.example/api/auth/login/2fa',
          { challengeToken: challenge.token, code: wrongCode },
          ip
        )
      );
      assert.equal(response.status, attempt < 5 ? 400 : 429);
    }
  }
  const lockedChallenge = await createLoginChallenge(user.id);
  const twoFactorBlocked = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: lockedChallenge.token, code: recoveryCodes[0] },
      ip
    )
  );
  assert.equal(twoFactorBlocked.status, 429);
  assert.equal(((await twoFactorBlocked.json()) as { code?: string }).code, 'rate_limited');

  const reset = await createPasswordResetToken(email);
  assert.ok(reset);
  assert.equal(await resetPasswordWithToken(reset.token, newPassword), true);

  const afterReset = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password: newPassword }, ip)
  );
  assert.equal(afterReset.status, 200, 'the password lockout is cleared');
  assert.equal(afterReset.headers.get('set-cookie'), null, 'two-step sign-in still applies');
  const challengeBody = (await afterReset.json()) as {
    twoFactorRequired?: boolean;
    challengeToken?: string;
  };
  assert.equal(challengeBody.twoFactorRequired, true);
  assert.ok(challengeBody.challengeToken);

  const finished = await loginTwoFactor(
    jsonRequest(
      'https://forgepilot.example/api/auth/login/2fa',
      { challengeToken: challengeBody.challengeToken, code: recoveryCodes[0] },
      ip
    )
  );
  assert.equal(finished.status, 200, 'the two-step lockout is cleared');
  assert.ok(finished.headers.get('set-cookie'));
});
