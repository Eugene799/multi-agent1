import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject } from './types';

// One bun process runs every file, so this file points the store at its own
// database before the route opens one.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

let dbDir = '';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-health-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

// The health route reports whether model builds can run. Without the key every
// build falls back to the template tree, so the endpoint must say so.

async function health() {
  const { GET } = await import('@/app/api/health/route');
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

async function withKey<T>(key: string | undefined, run: () => Promise<T>): Promise<T> {
  const saved = process.env.OLLAMA_API_KEY;
  if (key === undefined) delete process.env.OLLAMA_API_KEY;
  else process.env.OLLAMA_API_KEY = key;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = saved;
  }
}

test('health reports a missing model key without failing the endpoint', async () => {
  const { status, body } = await withKey(undefined, health);

  assert.equal(status, 200, 'the app still serves builds from the template');
  assert.equal(body.status, 'ok');
  assert.equal(body.modelGeneration.configured, false);
  assert.equal(body.modelGeneration.defaultModel, 'glm-5.3-flash');
  assert.equal(body.modelGeneration.endpoint, 'https://ollama.com');
  assert.deepEqual(body.warnings, [
    'OLLAMA_API_KEY is not set, so builds fall back to the deterministic template tree.',
    'The unverified-account cleanup has never recorded a run.',
    'RESEND_API_KEY or ALERT_EMAIL_TO is not set, so no alert mail is sent.',
  ]);
});

test('health reports a configured model key with no warning', async () => {
  const { status, body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(status, 200);
  assert.equal(body.modelGeneration.configured, true);
  assert.deepEqual(
    body.warnings,
    [
      'The unverified-account cleanup has never recorded a run.',
      'RESEND_API_KEY or ALERT_EMAIL_TO is not set, so no alert mail is sent.',
    ],
    'the model key is set, so only the mail key is still missing'
  );
});

test('the placeholder key counts as missing, as it does for the build', async () => {
  const { body } = await withKey('MY_OLLAMA_API_KEY', health);

  assert.equal(body.modelGeneration.configured, false);
  assert.equal(
    body.warnings.filter((line: string) => line.includes('OLLAMA_API_KEY')).length,
    1,
    'the placeholder key still raises the model warning'
  );
});

// A missing mail key is quiet everywhere else, so health must name it.

test('health shows alert mail as not configured without a key', async () => {
  const savedKey = process.env.RESEND_API_KEY;
  const savedTo = process.env.ALERT_EMAIL_TO;
  delete process.env.RESEND_API_KEY;
  delete process.env.ALERT_EMAIL_TO;
  try {
    const { body } = await withKey('test-key-not-a-real-secret', health);

    assert.equal(body.alertMail.configured, false);
    assert.equal(body.alertMail.hasApiKey, false);
    assert.equal(body.alertMail.hasRecipient, false);
    assert.equal(body.alertMail.sender, 'onboarding@resend.dev');
    assert.match(body.warnings.join(' '), /no alert mail is sent/);
  } finally {
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = savedTo;
  }
});

test('health warns when account mail uses the shared onboarding sender', async () => {
  const savedKey = process.env.RESEND_API_KEY;
  const savedTo = process.env.ALERT_EMAIL_TO;
  const savedFrom = process.env.ALERT_EMAIL_FROM;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_TO = 'owner@example.test';
  delete process.env.ALERT_EMAIL_FROM;
  try {
    const { body } = await withKey('test-key-not-a-real-secret', health);

    assert.equal(body.alertMail.configured, true);
    assert.equal(body.alertMail.hasApiKey, true);
    assert.equal(body.alertMail.hasRecipient, true);
    assert.equal(body.alertMail.sender, 'onboarding@resend.dev');
    assert.equal(body.warnings.length, 2);
    assert.equal(body.warnings[0], 'The unverified-account cleanup has never recorded a run.');
    assert.match(body.warnings[1], /onboarding@resend\.dev/);
    assert.match(body.warnings[1], /ALERT_EMAIL_FROM/);
  } finally {
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = savedTo;
    if (savedFrom === undefined) delete process.env.ALERT_EMAIL_FROM;
    else process.env.ALERT_EMAIL_FROM = savedFrom;
  }
});

test('health shows no warning when account mail uses a custom sender', async () => {
  const savedKey = process.env.RESEND_API_KEY;
  const savedTo = process.env.ALERT_EMAIL_TO;
  const savedFrom = process.env.ALERT_EMAIL_FROM;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_TO = 'owner@example.test';
  process.env.ALERT_EMAIL_FROM = 'noreply@example.test';
  try {
    const { body } = await withKey('test-key-not-a-real-secret', health);

    assert.equal(body.alertMail.sender, 'noreply@example.test');
    assert.deepEqual(
      body.warnings,
      ['The unverified-account cleanup has never recorded a run.'],
      'the job with no recorded run is the only warning'
    );
  } finally {
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = savedTo;
    if (savedFrom === undefined) delete process.env.ALERT_EMAIL_FROM;
    else process.env.ALERT_EMAIL_FROM = savedFrom;
  }
});

// The health output must show a cron that stopped or was skipped, so a reader
// does not need to watch GitHub.

test('health shows a cron that never recorded a run as stale', async () => {
  const { run } = await import('./db');
  const { VERIFY_CRON_STATUS_KEY } = await import('./verify-cron-status');
  await run('DELETE FROM meta WHERE key = ?', [VERIFY_CRON_STATUS_KEY]);

  const { body } = await health();

  assert.equal(body.verifyCron.lastDispatchAt, null);
  assert.equal(body.verifyCron.ageSeconds, null);
  assert.equal(body.verifyCron.stale, true);
});

test('health reports the last cron dispatch and its outcome', async () => {
  const { recordCronStatus } = await import('./verify-cron-status');
  const sentAt = new Date().toISOString();
  await recordCronStatus({ at: sentAt, outcome: 'sent', cron: '*/15 * * * *' });

  const { body } = await health();

  assert.equal(body.verifyCron.lastDispatchAt, sentAt);
  assert.equal(body.verifyCron.outcome, 'sent');
  assert.equal(body.verifyCron.cron, '*/15 * * * *');
  assert.equal(body.verifyCron.stale, false);
  assert.equal(typeof body.verifyCron.ageSeconds, 'number');
});

test('health shows a publish that waited too long for its outside check', async () => {
  const { recordCronStatus } = await import('./verify-cron-status');
  await recordCronStatus({
    at: new Date().toISOString(),
    outcome: 'sent',
    cron: '*/15 * * * *',
    overduePreviews: 1,
  });

  const { body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(body.verifyCron.overduePreviews, 1);
  assert.match(
    body.warnings.join(' '),
    /1 publish waited too long for an outside check/,
    'a reader sees the broken sweep without opening the log'
  );
});

test('health shows a skipped cron with the reason it could not dispatch', async () => {
  const { recordCronStatus } = await import('./verify-cron-status');
  await recordCronStatus({
    at: new Date().toISOString(),
    outcome: 'skipped',
    cron: '*/15 * * * *',
    reason: 'GITHUB_ACTIONS_TOKEN is not set, so the cron cannot start a run',
  });

  const { body } = await health();

  assert.equal(body.verifyCron.outcome, 'skipped');
  assert.match(body.verifyCron.reason ?? '', /GITHUB_ACTIONS_TOKEN/);
});

test('health counts a publish whose note no longer matches its kept check', async () => {
  const { LEGACY_WORKSPACE_ID } = await import('./db');
  const { savePreviewCheck } = await import('./preview-checks');
  const { writePlatformState } = await import('./store');
  const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
  const { createInitialProjects } = await import('./demo-fixtures');

  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'a seed build exists');
  const project = {
    ...seed,
    id: 'proj-damaged',
    name: 'Damaged note',
    deployments: [
      {
        id: 'dep-damaged',
        environment: 'preview' as const,
        provider: 'Cloudflare Workers' as const,
        status: 'deployed' as const,
        url: 'https://preview.example.workers.dev',
        timestamp: '2026-12-11T10:00:00.000Z',
        userAuthorized: true,
        credentialsConfigured: true,
        // The stored note no longer matches the kept check.
        notes: 'probe: rewritten by a later save',
      },
    ],
  } as BuildProject;
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await savePreviewCheck({
    workspaceId: LEGACY_WORKSPACE_ID,
    projectId: 'proj-damaged',
    deploymentId: 'dep-damaged',
    checkedAt: '2026-12-11T10:00:05.000Z',
    verified: true,
    note: 'The build is on the Worker. Outside check from GitHub Actions: the page answered 200.',
  });

  const { body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(body.previewChecks.damaged, 1, 'the damaged publish is counted');
  assert.match(
    body.warnings.join(' '),
    /1 publish no longer matches its kept check/,
    'a reader sees the mismatch without opening the log'
  );
});

// The outside check writes the kept-check rows. When its last run failed, no
// result was written, and only the GitHub page said so. Health must say it too.

async function withOutsideRun<T>(conclusion: string, run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const savedToken = process.env.GITHUB_ACTIONS_TOKEN;
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_health_outside';
  const { resetOutsideCheckCache } = await import('./verify-run-status');
  resetOutsideCheckCache();
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        workflow_runs: [
          {
            status: 'completed',
            conclusion,
            created_at: '2026-12-12T04:31:00Z',
            html_url: 'https://github.com/o/r/actions/runs/9',
          },
        ],
      }),
      { status: 200 }
    )) as unknown as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = realFetch;
    if (savedToken === undefined) delete process.env.GITHUB_ACTIONS_TOKEN;
    else process.env.GITHUB_ACTIONS_TOKEN = savedToken;
    resetOutsideCheckCache();
  }
}

test('health shows the last outside check and warns when it failed', async () => {
  const { body } = await withOutsideRun('failure', () =>
    withKey('test-key-not-a-real-secret', health)
  );

  assert.equal(body.outsideCheck.conclusion, 'failure');
  assert.equal(body.outsideCheck.status, 'completed');
  assert.equal(body.outsideCheck.workflow, 'verify-builds.yml');
  assert.equal(body.outsideCheck.url, 'https://github.com/o/r/actions/runs/9');
  assert.equal(body.outsideCheckReason, null, 'a read answer needs no reason');
  assert.match(
    body.warnings.join(' '),
    /The last outside check ended in failure at 2026-12-12T04:31:00Z/,
    'a reader sees the broken check without opening GitHub'
  );
});

test('a passing outside check adds no warning line', async () => {
  const { body } = await withOutsideRun('success', () =>
    withKey('test-key-not-a-real-secret', health)
  );

  assert.equal(body.outsideCheck.conclusion, 'success');
  assert.equal(
    body.warnings.some((line: string) => /outside check/.test(line)),
    false,
    'a run that passed says nothing'
  );
});

// A null outsideCheck alone says nothing useful, so the response names why.

test('health says why outsideCheck is null when no token is set', async () => {
  const savedToken = process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  const { resetOutsideCheckCache } = await import('./verify-run-status');
  resetOutsideCheckCache();
  try {
    const { status, body } = await withKey('test-key-not-a-real-secret', health);

    assert.equal(status, 200);
    assert.equal(body.outsideCheck, null);
    assert.match(body.outsideCheckReason ?? '', /No GITHUB_ACTIONS_TOKEN is set/);
  } finally {
    if (savedToken === undefined) delete process.env.GITHUB_ACTIONS_TOKEN;
    else process.env.GITHUB_ACTIONS_TOKEN = savedToken;
    resetOutsideCheckCache();
  }
});

// The unverified-account cleanup shares the cron. Health must show its last
// run so a failed or stopped cleanup is visible without the Worker logs.

test('health warns when the unverified-account cleanup has never recorded a run', async () => {
  const { run } = await import('./db');
  const { UNVERIFIED_ACCOUNT_CLEANUP_STATUS_KEY } = await import(
    './unverified-account-cleanup-status'
  );
  await run('DELETE FROM meta WHERE key = ?', [UNVERIFIED_ACCOUNT_CLEANUP_STATUS_KEY]);

  const { body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(body.unverifiedAccountCleanup.lastRunAt, null);
  assert.equal(body.unverifiedAccountCleanup.ageSeconds, null);
  assert.equal(body.unverifiedAccountCleanup.stale, true);
  assert.deepEqual(
    body.warnings.filter((line: string) => /unverified-account cleanup/i.test(line)),
    ['The unverified-account cleanup has never recorded a run.'],
    'the Operations panel shows the job that never started'
  );
});

test('health reports a recent successful cleanup without a warning', async () => {
  const { recordUnverifiedAccountCleanupStatus } = await import(
    './unverified-account-cleanup-status'
  );
  const ranAt = new Date().toISOString();
  await recordUnverifiedAccountCleanupStatus({
    at: ranAt,
    outcome: 'ok',
    examined: 3,
    deletedAccounts: 2,
    deletedWorkspaces: 1,
    failed: 0,
  });

  const { body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(body.unverifiedAccountCleanup.lastRunAt, ranAt);
  assert.equal(body.unverifiedAccountCleanup.outcome, 'ok');
  assert.equal(body.unverifiedAccountCleanup.stale, false);
  assert.equal(body.unverifiedAccountCleanup.examined, 3);
  assert.equal(body.unverifiedAccountCleanup.deletedAccounts, 2);
  assert.equal(body.unverifiedAccountCleanup.deletedWorkspaces, 1);
  assert.equal(body.unverifiedAccountCleanup.failed, 0);
  assert.equal(
    body.warnings.some((line: string) => /unverified-account cleanup/i.test(line)),
    false
  );
});

test('health warns when the unverified-account cleanup failed', async () => {
  const { recordUnverifiedAccountCleanupStatus } = await import(
    './unverified-account-cleanup-status'
  );
  await recordUnverifiedAccountCleanupStatus({
    at: new Date().toISOString(),
    outcome: 'failed',
    examined: 2,
    deletedAccounts: 1,
    deletedWorkspaces: 1,
    failed: 1,
    reason: '1 account could not be cleaned.',
  });

  const { body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(body.unverifiedAccountCleanup.outcome, 'failed');
  assert.equal(body.unverifiedAccountCleanup.failed, 1);
  assert.equal(body.unverifiedAccountCleanup.reason, '1 account could not be cleaned.');
  assert.match(
    body.warnings.join(' '),
    /The unverified-account cleanup failed: 1 account could not be cleaned\./
  );
});

test('health warns when the unverified-account cleanup is stale', async () => {
  const { recordUnverifiedAccountCleanupStatus } = await import(
    './unverified-account-cleanup-status'
  );
  await recordUnverifiedAccountCleanupStatus({
    at: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
    outcome: 'ok',
    examined: 0,
    deletedAccounts: 0,
    deletedWorkspaces: 0,
    failed: 0,
  });

  const { body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(body.unverifiedAccountCleanup.stale, true);
  assert.match(
    body.warnings.join(' '),
    /The unverified-account cleanup is stale: the last run was at/
  );
});

// The daily live billing check is stored in meta. Health must show a missing,
// failed, stale or wrong-mode check without exposing any secret value.

const BILLING_ENV_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_BASIC',
  'STRIPE_PRICE_PLUS',
  'STRIPE_PRICE_STARTER',
  'STRIPE_PRICE_PRO',
  'STRIPE_PRICE_CREDITS_10',
  'STRIPE_PRICE_CREDITS_50',
  'STRIPE_PRICE_CREDITS_150',
  'APP_URL',
] as const;

async function withBillingEnv<T>(
  overrides: Partial<Record<(typeof BILLING_ENV_KEYS)[number], string | undefined>>,
  run: () => Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of BILLING_ENV_KEYS) {
    saved[key] = process.env[key];
    const next = key in overrides ? overrides[key] : undefined;
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    return await run();
  } finally {
    for (const key of BILLING_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function billingResultFixture(overrides: Record<string, unknown> = {}) {
  return {
    checkedAt: new Date().toISOString(),
    durationMs: 500,
    mode: 'live',
    outcome: 'ok',
    checks: {
      config: { ok: true, detail: 'All Stripe billing settings are set.', missing: [] },
      key: { ok: true, detail: 'The live Stripe key works.', mode: 'live', chargesEnabled: true, livemodeMatches: true },
      prices: { ok: true, detail: 'All 7 prices are active and match the app.', active: 7, total: 7, items: [] },
      portal: { ok: true, detail: 'The default customer portal is active.', active: true, isDefault: true, missingPlans: [] },
      notices: { ok: true, detail: 'The test notice was processed.', endpointEnabled: true, endpointUrlMatches: true, missingEvents: [], testNoticeProcessed: true },
      checkout: { ok: true, detail: 'A Basic Checkout session was created and expired. No card was charged.', created: true, expired: true, charged: false },
    },
    warnings: [],
    ...overrides,
  };
}

const HEALTHY_BILLING_ENV = {
  STRIPE_SECRET_KEY: 'sk_live_health_route_secret',
  STRIPE_WEBHOOK_SECRET: 'whsec_health_route_secret',
  STRIPE_PRICE_BASIC: 'price_basic_health_route',
  STRIPE_PRICE_PLUS: 'price_plus_health_route',
  STRIPE_PRICE_STARTER: 'price_starter_health_route',
  STRIPE_PRICE_PRO: 'price_pro_health_route',
  STRIPE_PRICE_CREDITS_10: 'price_credits_10_health_route',
  STRIPE_PRICE_CREDITS_50: 'price_credits_50_health_route',
  STRIPE_PRICE_CREDITS_150: 'price_credits_150_health_route',
  APP_URL: 'https://network-x-ai.win',
} as const;

test('health reports billing as not configured without a warning when Stripe is unset', async () => {
  const { run } = await import('./db');
  const { BILLING_HEALTH_STATUS_KEY } = await import('./billing-health-status');
  await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  try {
    const { status, body } = await withBillingEnv({}, () =>
      withKey('test-key-not-a-real-secret', health)
    );
    assert.equal(status, 200);
    assert.equal(body.billingHealth.state, 'not_configured');
    assert.equal(body.billingHealth.configured, false);
    assert.equal(body.billingHealth.checks, null);
    assert.equal(
      body.warnings.some((line: string) => /billing/i.test(line)),
      false,
      'a non-Stripe install keeps the existing warning list'
    );
  } finally {
    await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  }
});

test('health shows a fresh passing live billing result without a warning or secret', async () => {
  const { recordBillingHealthStatus, BILLING_HEALTH_STATUS_KEY } = await import(
    './billing-health-status'
  );
  const { run } = await import('./db');
  try {
    await withBillingEnv(HEALTHY_BILLING_ENV, async () => {
      await recordBillingHealthStatus(
        billingResultFixture() as Parameters<typeof recordBillingHealthStatus>[0]
      );
      const { body } = await withKey('test-key-not-a-real-secret', health);
      assert.equal(body.billingHealth.state, 'ok');
      assert.equal(body.billingHealth.configured, true);
      assert.equal(body.billingHealth.mode, 'live');
      assert.equal(body.billingHealth.stale, false);
      assert.equal(body.billingHealth.outcome, 'ok');
      assert.deepEqual(body.billingHealth.checks, {
        config: true,
        key: true,
        prices: true,
        portal: true,
        notices: true,
        checkout: true,
      });
      assert.equal(body.billingHealth.warnings.length, 0);
      assert.equal(
        body.warnings.some((line: string) => /billing/i.test(line)),
        false
      );
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes('sk_live_health_route_secret'), false);
      assert.equal(serialized.includes('whsec_health_route_secret'), false);
      assert.equal(serialized.includes('price_basic_health_route'), false);
    });
  } finally {
    await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  }
});

test('health warns when the live billing check failed', async () => {
  const { recordBillingHealthStatus, BILLING_HEALTH_STATUS_KEY } = await import(
    './billing-health-status'
  );
  const { run } = await import('./db');
  try {
    await withBillingEnv(HEALTHY_BILLING_ENV, async () => {
      await recordBillingHealthStatus(
        billingResultFixture({
          outcome: 'failed',
          warnings: [
            'Safe Checkout: Stripe could not create the safe Checkout session: Stripe answered HTTP 500.',
          ],
        }) as Parameters<typeof recordBillingHealthStatus>[0]
      );
      const { body } = await withKey('test-key-not-a-real-secret', health);
      assert.equal(body.billingHealth.state, 'failed');
      assert.equal(body.billingHealth.outcome, 'failed');
      assert.match(
        body.warnings.join(' '),
        /Live billing check failed: Safe Checkout: Stripe could not create the safe Checkout session/
      );
    });
  } finally {
    await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  }
});

test('health warns when the live billing check is stale or used another Stripe mode', async () => {
  const { recordBillingHealthStatus, BILLING_HEALTH_STATUS_KEY } = await import(
    './billing-health-status'
  );
  const { run } = await import('./db');
  try {
    await withBillingEnv(HEALTHY_BILLING_ENV, async () => {
      await recordBillingHealthStatus(
        billingResultFixture({
          checkedAt: new Date(Date.now() - 27 * 60 * 60 * 1000).toISOString(),
        }) as Parameters<typeof recordBillingHealthStatus>[0]
      );
      const stale = await withKey('test-key-not-a-real-secret', health);
      assert.equal(stale.body.billingHealth.state, 'stale');
      assert.equal(stale.body.billingHealth.stale, true);
      assert.match(stale.body.warnings.join(' '), /The live billing check is stale/);

      await recordBillingHealthStatus(
        billingResultFixture({ mode: 'test' }) as Parameters<typeof recordBillingHealthStatus>[0]
      );
      const wrongMode = await withKey('test-key-not-a-real-secret', health);
      assert.equal(wrongMode.body.billingHealth.state, 'stale');
      assert.equal(wrongMode.body.billingHealth.stale, true);
      assert.match(
        wrongMode.body.warnings.join(' '),
        /The live billing check used a different Stripe mode \(test\)/
      );
    });
  } finally {
    await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  }
});

test('health warns when a Stripe key is set but billing settings are missing and never checked', async () => {
  const { BILLING_HEALTH_STATUS_KEY } = await import('./billing-health-status');
  const { run } = await import('./db');
  await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  try {
    const { body } = await withBillingEnv(
      { STRIPE_SECRET_KEY: 'sk_live_only_key_is_set' },
      () => withKey('test-key-not-a-real-secret', health)
    );
    assert.equal(body.billingHealth.state, 'not_checked');
    assert.equal(body.billingHealth.configured, false);
    assert.equal(body.billingHealth.missingConfig.length, 8);
    assert.match(body.warnings.join(' '), /Stripe billing settings are missing/);
    assert.match(body.warnings.join(' '), /The live billing check has never run/);
    assert.equal(JSON.stringify(body).includes('sk_live_only_key_is_set'), false);
  } finally {
    await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
  }
});
