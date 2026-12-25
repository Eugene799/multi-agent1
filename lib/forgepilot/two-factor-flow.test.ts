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

const { GET: getStatus } = await import('@/app/api/account/two-factor/route');
const { POST: startSetupRoute } = await import('@/app/api/account/two-factor/setup/route');
const { POST: enableRoute } = await import('@/app/api/account/two-factor/enable/route');
const { POST: disableRoute } = await import('@/app/api/account/two-factor/disable/route');
const { POST: login } = await import('@/app/api/auth/login/route');
const { POST: loginTwoFactor } = await import('@/app/api/auth/login/2fa/route');
const { GET: me } = await import('@/app/api/auth/me/route');
const {
  createAccount,
  createPasswordResetToken,
  createSession,
  resetPasswordWithToken,
} = await import('./auth');
const {
  createLoginChallenge,
  enableTwoFactor,
  startTwoFactorSetup,
  verifyLoginChallenge,
} = await import('./account-security');
const { LOGIN_CHALLENGE_TTL_MS, totpCodeForStep, totpStepAt } = await import('./two-factor');
const { listAudit } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-two-factor-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function jsonRequest(url: string, body: unknown, cookie?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function cookieFor(token: string): string {
  return `fp_session=${token}`;
}

function codeAtStep(secret: string, stepOffset = 0): string {
  return totpCodeForStep(secret, totpStepAt(Date.now()) + stepOffset);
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

test('two-step sign-in: setup, code login, recovery code and turn off', async () => {
  const email = 'twofactor-route@team.dev';
  const password = 'correct horse battery';
  const user = await createAccount({ email, password, name: 'Two Factor' }, { emailVerified: true });
  const session = await createSession(user.id);
  const cookie = cookieFor(session);

  const anonStatus = await getStatus(new Request('https://forgepilot.example/api/account/two-factor'));
  assert.equal(anonStatus.status, 401);

  const initial = await getStatus(
    new Request('https://forgepilot.example/api/account/two-factor', { headers: { cookie } })
  );
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { enabled: false, recoveryCodesRemaining: 0 });

  const setupResponse = await startSetupRoute(
    jsonRequest('https://forgepilot.example/api/account/two-factor/setup', {}, cookie)
  );
  assert.equal(setupResponse.status, 200);
  const setup = (await setupResponse.json()) as {
    secret: string;
    otpauthUri: string;
    account: string;
  };
  assert.match(setup.secret, /^[A-Z2-7]{32}$/);
  assert.equal(setup.account, email);
  assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);

  const wrongEnable = await enableRoute(
    jsonRequest(
      'https://forgepilot.example/api/account/two-factor/enable',
      { code: invalidWindowCode(setup.secret, totpStepAt(Date.now())) },
      cookie
    )
  );
  assert.equal(wrongEnable.status, 400);
  assert.equal(((await wrongEnable.json()) as { code?: string }).code, 'invalid_two_factor_code');

  const enableResponse = await enableRoute(
    jsonRequest(
      'https://forgepilot.example/api/account/two-factor/enable',
      { code: codeAtStep(setup.secret, 0) },
      cookie
    )
  );
  assert.equal(enableResponse.status, 200);
  const enabledBody = (await enableResponse.json()) as {
    ok?: boolean;
    enabled?: boolean;
    recoveryCodes?: string[];
  };
  assert.equal(enabledBody.ok, true);
  assert.equal(enabledBody.enabled, true);
  assert.equal(enabledBody.recoveryCodes?.length, 10);
  const recoveryCodes = enabledBody.recoveryCodes ?? [];

  const again = await startSetupRoute(
    jsonRequest('https://forgepilot.example/api/account/two-factor/setup', {}, cookie)
  );
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { code?: string }).code, 'two_factor_already_enabled');

  const status = await getStatus(
    new Request('https://forgepilot.example/api/account/two-factor', { headers: { cookie } })
  );
  assert.deepEqual(await status.json(), { enabled: true, recoveryCodesRemaining: 10 });

  // Password alone no longer creates a session.
  const firstStep = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
  );
  assert.equal(firstStep.status, 200);
  assert.equal(firstStep.headers.get('set-cookie'), null, 'no session before the second step');
  const challenge = (await firstStep.json()) as {
    twoFactorRequired?: boolean;
    challengeToken?: string;
    user?: unknown;
  };
  assert.equal(challenge.twoFactorRequired, true);
  assert.equal(challenge.user, undefined);
  assert.ok(challenge.challengeToken);

  const wrongCodeResponse = await loginTwoFactor(
    jsonRequest('https://forgepilot.example/api/auth/login/2fa', {
      challengeToken: challenge.challengeToken,
      code: invalidWindowCode(setup.secret, totpStepAt(Date.now())),
    })
  );
  assert.equal(wrongCodeResponse.status, 400);
  const wrongBody = (await wrongCodeResponse.json()) as { code?: string; attemptsRemaining?: number };
  assert.equal(wrongBody.code, 'invalid_code');
  assert.equal(wrongBody.attemptsRemaining, 4);
  assert.equal(wrongCodeResponse.headers.get('set-cookie'), null);

  // The first sign-in right after setup accepts the current code, even when
  // setup used a code from the same 30-second step.
  const totpLogin = await loginTwoFactor(
    jsonRequest('https://forgepilot.example/api/auth/login/2fa', {
      challengeToken: challenge.challengeToken,
      code: codeAtStep(setup.secret, 0),
    })
  );
  assert.equal(totpLogin.status, 200);
  assert.ok(totpLogin.headers.get('set-cookie'));
  const totpUser = (await totpLogin.json()) as { user?: { email?: string; workspaceId?: string } };
  assert.equal(totpUser.user?.email, email);
  assert.equal(totpUser.user?.workspaceId, user.workspaceId);
  const sessionCookie = totpLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
  const meResponse = await me(
    new Request('https://forgepilot.example/api/auth/me', { headers: { cookie: sessionCookie } })
  );
  assert.equal(meResponse.status, 200);
  assert.equal(((await meResponse.json()) as { user?: { email?: string } }).user?.email, email);

  const recoveryFirstStep = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
  );
  const recoveryChallenge = (await recoveryFirstStep.json()) as { challengeToken?: string };
  const recoveryLogin = await loginTwoFactor(
    jsonRequest('https://forgepilot.example/api/auth/login/2fa', {
      challengeToken: recoveryChallenge.challengeToken,
      code: recoveryCodes[0].toLowerCase().replace('-', ' '),
    })
  );
  assert.equal(recoveryLogin.status, 200);
  assert.ok(recoveryLogin.headers.get('set-cookie'));

  const afterRecovery = await getStatus(
    new Request('https://forgepilot.example/api/account/two-factor', { headers: { cookie } })
  );
  assert.deepEqual(await afterRecovery.json(), { enabled: true, recoveryCodesRemaining: 9 });

  // A used recovery code cannot be used again.
  const reuseFirstStep = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
  );
  const reuseChallenge = (await reuseFirstStep.json()) as { challengeToken?: string };
  const reused = await loginTwoFactor(
    jsonRequest('https://forgepilot.example/api/auth/login/2fa', {
      challengeToken: reuseChallenge.challengeToken,
      code: recoveryCodes[0],
    })
  );
  assert.equal(reused.status, 400);
  assert.equal(((await reused.json()) as { code?: string }).code, 'invalid_code');

  const badDisable = await disableRoute(
    jsonRequest(
      'https://forgepilot.example/api/account/two-factor/disable',
      { password: 'wrong password' },
      cookie
    )
  );
  assert.equal(badDisable.status, 400);
  assert.equal(((await badDisable.json()) as { code?: string }).code, 'invalid_password');

  const disableResponse = await disableRoute(
    jsonRequest(
      'https://forgepilot.example/api/account/two-factor/disable',
      { password },
      cookie
    )
  );
  assert.equal(disableResponse.status, 200);
  assert.equal(((await disableResponse.json()) as { enabled?: boolean }).enabled, false);

  const plainLogin = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password })
  );
  assert.equal(plainLogin.status, 200);
  assert.ok(plainLogin.headers.get('set-cookie'));
  const plainBody = (await plainLogin.json()) as { user?: { email?: string } };
  assert.equal(plainBody.user?.email, email);

  const audit = await listAudit(user.workspaceId);
  const actions = audit.map((entry) => entry.action);
  assert.ok(actions.includes('security.two_factor_enabled'));
  assert.ok(actions.includes('account.two_factor_verified'));
  assert.ok(actions.includes('security.two_factor_disabled'));
});

test('challenge limits, replay protection and expiry hold with fixed times', async () => {
  const email = 'twofactor-fixed@team.dev';
  const user = await createAccount({ email, password: 'correct horse battery' }, { emailVerified: true });
  const now = 1_700_100_000_000;
  const step = totpStepAt(now);
  const { secret } = await startTwoFactorSetup(user.id);
  const { recoveryCodes } = await enableTwoFactor(user.id, totpCodeForStep(secret, step), { now });
  assert.equal(recoveryCodes.length, 10);

  const limited = await createLoginChallenge(user.id, { now });
  const invalidCode = invalidWindowCode(secret, step);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const result = await verifyLoginChallenge(limited.token, invalidCode, { now: now + 1_000 });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'invalid_code');
      assert.equal(result.attemptsRemaining, 5 - attempt);
    }
  }
  const fifth = await verifyLoginChallenge(limited.token, invalidCode, { now: now + 2_000 });
  assert.equal(fifth.ok, false);
  if (!fifth.ok) assert.equal(fifth.code, 'too_many_attempts');
  const afterLimit = await verifyLoginChallenge(limited.token, totpCodeForStep(secret, step + 1), {
    now: now + 3_000,
  });
  assert.equal(afterLimit.ok, false);
  if (!afterLimit.ok) assert.equal(afterLimit.code, 'invalid_challenge');

  const replay = await createLoginChallenge(user.id, { now: now + 4_000 });
  const stepCode = totpCodeForStep(secret, step);
  const firstUse = await verifyLoginChallenge(replay.token, stepCode, { now: now + 5_000 });
  assert.equal(firstUse.ok, true, 'the first sign-in may use the setup-step code');
  if (firstUse.ok) assert.equal(firstUse.method, 'totp');

  const second = await createLoginChallenge(user.id, { now: now + 6_000 });
  const replayAttempt = await verifyLoginChallenge(second.token, stepCode, { now: now + 7_000 });
  assert.equal(replayAttempt.ok, false, 'the same authenticator code cannot sign in twice');
  if (!replayAttempt.ok) assert.equal(replayAttempt.code, 'invalid_code');
  const freshStep = await verifyLoginChallenge(
    second.token,
    totpCodeForStep(secret, step + 1),
    { now: now + 30_000 }
  );
  assert.equal(freshStep.ok, true, 'the next 30-second step works later');

  const expired = await createLoginChallenge(user.id, { now: now + 60_000 });
  const late = await verifyLoginChallenge(
    expired.token,
    totpCodeForStep(secret, totpStepAt(now + 60_000 + LOGIN_CHALLENGE_TTL_MS + 1)),
    { now: now + 60_000 + LOGIN_CHALLENGE_TTL_MS + 1 }
  );
  assert.equal(late.ok, false);
  if (!late.ok) assert.equal(late.code, 'invalid_challenge');
});

test('parallel code checks keep the attempt cap and the one-use rule', async () => {
  const email = 'twofactor-parallel@team.dev';
  const user = await createAccount({ email, password: 'correct horse battery' }, { emailVerified: true });
  const now = 1_700_300_000_000;
  const step = totpStepAt(now);
  const { secret } = await startTwoFactorSetup(user.id);
  await enableTwoFactor(user.id, totpCodeForStep(secret, step), { now });

  const capped = await createLoginChallenge(user.id, { now });
  const invalidCode = invalidWindowCode(secret, step);
  const guesses = await Promise.all(
    Array.from({ length: 6 }, () =>
      verifyLoginChallenge(capped.token, invalidCode, { now: now + 1_000 })
    )
  );
  assert.equal(
    guesses.filter((result) => result.ok).length,
    0,
    'no parallel wrong code can succeed'
  );
  assert.ok(
    guesses.some((result) => !result.ok && result.code === 'too_many_attempts'),
    'the challenge is removed once the shared count reaches five'
  );
  const afterCap = await verifyLoginChallenge(capped.token, totpCodeForStep(secret, step), {
    now: now + 2_000,
  });
  assert.equal(afterCap.ok, false);

  const nextCode = totpCodeForStep(secret, step + 1);
  const one = await createLoginChallenge(user.id, { now });
  const two = await createLoginChallenge(user.id, { now });
  const parallelUses = await Promise.all([
    verifyLoginChallenge(one.token, nextCode, { now: now + 30_000 }),
    verifyLoginChallenge(two.token, nextCode, { now: now + 30_000 }),
  ]);
  assert.equal(
    parallelUses.filter((result) => result.ok).length,
    1,
    'one authenticator code signs in only once even when two requests race'
  );
});

test('a password reset does not turn off two-step sign-in', async () => {
  const email = 'twofactor-reset@team.dev';
  const oldPassword = 'old password 123';
  const newPassword = 'new password 456';
  const user = await createAccount({ email, password: oldPassword }, { emailVerified: true });
  const now = 1_700_200_000_000;
  const { secret } = await startTwoFactorSetup(user.id);
  await enableTwoFactor(user.id, totpCodeForStep(secret, totpStepAt(now)), { now });

  const reset = await createPasswordResetToken(email);
  assert.ok(reset);
  assert.equal(await resetPasswordWithToken(reset.token, newPassword), true);

  const afterReset = await login(
    jsonRequest('https://forgepilot.example/api/auth/login', { email, password: newPassword })
  );
  assert.equal(afterReset.status, 200);
  assert.equal(afterReset.headers.get('set-cookie'), null, 'a new password still needs the code');
  const body = (await afterReset.json()) as { twoFactorRequired?: boolean };
  assert.equal(body.twoFactorRequired, true);

  const disabled = await disableRoute(
    jsonRequest(
      'https://forgepilot.example/api/account/two-factor/disable',
      { password: newPassword },
      cookieFor(await createSession(user.id))
    )
  );
  assert.equal(disabled.status, 200);
});
