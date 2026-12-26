import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BILLING_HEALTH_CHECK_INTERVAL_MS,
  type BillingHealthCheckResult,
} from './billing-health';
import { runScheduledBillingHealthCheck } from './billing-health-runner';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');

function resultAt(checkedAt: string): BillingHealthCheckResult {
  return {
    checkedAt,
    durationMs: 10,
    mode: 'live',
    outcome: 'ok',
    checks: {
      config: { ok: true, detail: 'configured', missing: [] },
      key: {
        ok: true,
        detail: 'key works',
        mode: 'live',
        chargesEnabled: true,
        livemodeMatches: true,
      },
      prices: { ok: true, detail: 'prices work', active: 7, total: 7, items: [] },
      portal: { ok: true, detail: 'portal works', active: true, isDefault: true, missingPlans: [] },
      notices: {
        ok: true,
        detail: 'notices work',
        endpointEnabled: true,
        endpointUrlMatches: true,
        missingEvents: [],
        testNoticeProcessed: true,
      },
      checkout: { ok: true, detail: 'checkout works', created: true, expired: true, charged: false },
    },
    warnings: [],
  };
}

test('the scheduled billing check skips an install with no Stripe key', async () => {
  let read = false;
  const outcome = await runScheduledBillingHealthCheck(
    {},
    {
      readStatus: async () => {
        read = true;
        return null;
      },
    }
  );
  assert.deepEqual(outcome, { ran: false, reason: 'not_configured' });
  assert.equal(read, false, 'no database read or Stripe call happens without a key');
});

test('the scheduled billing check skips a result younger than one day', async () => {
  const recent = resultAt(new Date(NOW - (BILLING_HEALTH_CHECK_INTERVAL_MS - 60_000)).toISOString());
  const outcome = await runScheduledBillingHealthCheck(
    { STRIPE_SECRET_KEY: 'sk_live_runner_test' },
    {
      now: () => NOW,
      readStatus: async () => recent,
      runCheck: async () => {
        throw new Error('the check must not run again yet');
      },
      recordStatus: async () => {
        throw new Error('nothing must be stored again yet');
      },
    }
  );
  assert.deepEqual(outcome, { ran: false, reason: 'recent' });
});

test('the scheduled billing check runs once a day and stores the safe result', async () => {
  const old = resultAt(new Date(NOW - 25 * 60 * 60 * 1000).toISOString());
  const fresh = resultAt(new Date(NOW).toISOString());
  let seenOrigin = '';
  let seenSecretKey = '';
  let stored: BillingHealthCheckResult | null = null;
  const outcome = await runScheduledBillingHealthCheck(
    {
      STRIPE_SECRET_KEY: 'sk_live_runner_test',
      APP_URL: 'https://app.example.test',
    },
    {
      now: () => NOW,
      readStatus: async () => old,
      runCheck: async (input) => {
        seenOrigin = input.origin;
        seenSecretKey = input.config.secretKey ?? '';
        return fresh;
      },
      recordStatus: async (result) => {
        stored = result;
      },
    }
  );
  assert.equal(outcome.ran, true);
  assert.equal(outcome.result, fresh);
  assert.equal(seenOrigin, 'https://app.example.test');
  assert.equal(seenSecretKey, 'sk_live_runner_test');
  assert.equal(stored, fresh);
});

test('the scheduled billing check reruns when a recent result used the other Stripe mode', async () => {
  const recentTest = {
    ...resultAt(new Date(NOW - 60_000).toISOString()),
    mode: 'test' as const,
  };
  const fresh = resultAt(new Date(NOW).toISOString());
  let ran = 0;
  let stored: BillingHealthCheckResult | null = null;
  const outcome = await runScheduledBillingHealthCheck(
    { STRIPE_SECRET_KEY: 'sk_live_runner_test' },
    {
      now: () => NOW,
      readStatus: async () => recentTest,
      runCheck: async () => {
        ran += 1;
        return fresh;
      },
      recordStatus: async (result) => {
        stored = result;
      },
    }
  );
  assert.equal(outcome.ran, true);
  assert.equal(ran, 1);
  assert.equal(stored, fresh);
});

test('the scheduled billing check runs when it has never stored a result', async () => {
  const fresh = resultAt(new Date(NOW).toISOString());
  let ran = 0;
  let stored = false;
  const outcome = await runScheduledBillingHealthCheck(
    { STRIPE_SECRET_KEY: 'sk_live_runner_test' },
    {
      now: () => NOW,
      readStatus: async () => null,
      runCheck: async () => {
        ran += 1;
        return fresh;
      },
      recordStatus: async () => {
        stored = true;
      },
    }
  );
  assert.equal(outcome.ran, true);
  assert.equal(ran, 1);
  assert.equal(stored, true);
});
