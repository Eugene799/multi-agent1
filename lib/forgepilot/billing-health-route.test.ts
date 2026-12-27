import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BillingHealthCheckResult } from './billing-health';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.FORGEPILOT_ADMIN_EMAILS;

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { GET: billingHealthGet, POST: billingHealthPost } = await import(
  '@/app/api/admin/billing/health/route'
);
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { billingConfig, handleStripeEvent } = await import('./billing');
const {
  isBillingHealthCheckResult,
} = await import('./billing-health');
const {
  BILLING_HEALTH_STATUS_KEY,
  hasProcessedBillingEvent,
  readBillingHealthStatus,
  recordBillingHealthStatus,
} = await import('./billing-health-status');
const { all, run } = await import('./db');
const { BILLING_WEBHOOK_EVENTS } = await import('./stripe-setup');
const { CREDIT_PACK_IDS, CREDIT_PACKS, PAID_PLAN_IDS, PLANS } = await import('./plans');

let dbDir = '';
const ENV_KEYS = [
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
const savedEnv: Record<string, string | undefined> = {};
const SECRET_KEY = 'sk_live_admin_health_secret';
const WEBHOOK_SECRET = 'whsec_admin_health_secret';
const SESSION_ID = 'cs_live_admin_health_secret';
const EVENT_ID = 'evt_admin_health_secret';
const PORTAL_ID = 'bpc_admin_health_secret';
const ENDPOINT_ID = 'we_admin_health_secret';
const PRICE_IDS = {
  basic: 'price_basic_admin_health_secret',
  plus: 'price_plus_admin_health_secret',
  starter: 'price_starter_admin_health_secret',
  pro: 'price_pro_admin_health_secret',
  credits_10: 'price_credits_10_admin_health_secret',
  credits_50: 'price_credits_50_admin_health_secret',
  credits_150: 'price_credits_150_admin_health_secret',
} as const;

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-billing-health-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.STRIPE_SECRET_KEY = SECRET_KEY;
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.STRIPE_PRICE_BASIC = PRICE_IDS.basic;
  process.env.STRIPE_PRICE_PLUS = PRICE_IDS.plus;
  process.env.STRIPE_PRICE_STARTER = PRICE_IDS.starter;
  process.env.STRIPE_PRICE_PRO = PRICE_IDS.pro;
  process.env.STRIPE_PRICE_CREDITS_10 = PRICE_IDS.credits_10;
  process.env.STRIPE_PRICE_CREDITS_50 = PRICE_IDS.credits_50;
  process.env.STRIPE_PRICE_CREDITS_150 = PRICE_IDS.credits_150;
  process.env.APP_URL = 'https://network-x-ai.win';
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function resultAt(checkedAt: string, overrides: Partial<BillingHealthCheckResult> = {}): BillingHealthCheckResult {
  return {
    checkedAt,
    durationMs: 750,
    mode: 'live',
    outcome: 'ok',
    checks: {
      config: { ok: true, detail: 'All Stripe billing settings are set.', missing: [] },
      key: {
        ok: true,
        detail: 'The live Stripe key works and the account can accept charges.',
        mode: 'live',
        chargesEnabled: true,
        livemodeMatches: true,
      },
      prices: { ok: true, detail: 'All 7 prices are active and match the app.', active: 7, total: 7, items: [] },
      portal: {
        ok: true,
        detail: 'The default customer portal is active with card update, invoices, cancellation and all four plan switches.',
        active: true,
        isDefault: true,
        missingPlans: [],
      },
      notices: {
        ok: true,
        detail: 'The Stripe webhook endpoint is enabled with all billing events, and the test notice was received and processed by the app.',
        endpointEnabled: true,
        endpointUrlMatches: true,
        missingEvents: [],
        testNoticeProcessed: true,
      },
      checkout: {
        ok: true,
        detail: 'A Basic Checkout session was created and expired. No card was charged.',
        created: true,
        expired: true,
        charged: false,
      },
    },
    warnings: [],
    ...overrides,
  };
}

test('billing health results are stored and read safely, and malformed rows are ignored', async () => {
  const result = resultAt('2026-12-26T10:00:00.000Z');
  assert.equal(isBillingHealthCheckResult(result), true);
  await recordBillingHealthStatus(result);
  assert.deepEqual(await readBillingHealthStatus(), result);

  await run(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [BILLING_HEALTH_STATUS_KEY, '{broken json']
  );
  assert.equal(await readBillingHealthStatus(), null);

  await run(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [BILLING_HEALTH_STATUS_KEY, JSON.stringify({ checkedAt: 'now', outcome: 'ok' })]
  );
  assert.equal(await readBillingHealthStatus(), null);
});

test('admin billing health route requires a platform admin, stores a safe run and never exposes secrets', async () => {
  const owner = await createAccount({
    email: 'eugenemcmillian26@gmail.com',
    password: 'correct-horse-battery-staple',
    name: 'Platform Owner',
  });
  const member = await createAccount({
    email: 'billing-health-member@example.test',
    password: 'correct-horse-battery-staple',
    name: 'Member Account',
  });
  const ownerCookie = `${sessionCookieName()}=${await createSession(owner.id)}`;
  const memberCookie = `${sessionCookieName()}=${await createSession(member.id)}`;

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('unauthorized route must not call Stripe');
  }) as unknown as typeof fetch;
  try {
    const anonymousGet = await billingHealthGet(
      new Request('https://network-x-ai.win/api/admin/billing/health')
    );
    assert.equal(anonymousGet.status, 401);
    const anonymousPost = await billingHealthPost(
      new Request('https://network-x-ai.win/api/admin/billing/health', { method: 'POST' })
    );
    assert.equal(anonymousPost.status, 401);
    const memberGet = await billingHealthGet(
      new Request('https://network-x-ai.win/api/admin/billing/health', {
        headers: { cookie: memberCookie },
      })
    );
    assert.equal(memberGet.status, 403);
    const memberPost = await billingHealthPost(
      new Request('https://network-x-ai.win/api/admin/billing/health', {
        method: 'POST',
        headers: { cookie: memberCookie },
      })
    );
    assert.equal(memberPost.status, 403);
    assert.equal(((await memberPost.json()) as { code: string }).code, 'forbidden');
    assert.equal(fetchCalls, 0, 'refused requests never touch Stripe');

    // Clear any previous stored result so GET shows the "never checked" state.
    await run('DELETE FROM meta WHERE key = ?', [BILLING_HEALTH_STATUS_KEY]);
    const initialGet = await billingHealthGet(
      new Request('https://network-x-ai.win/api/admin/billing/health', {
        headers: { cookie: ownerCookie },
      })
    );
    assert.equal(initialGet.status, 200);
    assert.equal(initialGet.headers.get('cache-control'), 'no-store');
    const initialBody = (await initialGet.json()) as {
      result: BillingHealthCheckResult | null;
      health: { state: string; configured: boolean; mode: string; warnings: string[] };
    };
    assert.equal(initialBody.result, null);
    assert.equal(initialBody.health.state, 'not_checked');
    assert.equal(initialBody.health.configured, true);
    assert.equal(initialBody.health.mode, 'live');
    assert.match(initialBody.health.warnings.join(' '), /never run/);

    // The webhook handler already stored the expired-session notice for this
    // test event, so the admin run only needs Stripe reads and the safe session.
    await run(
      `INSERT INTO billing_events (event_id, event_type, processed_at)
       VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
      [EVENT_ID, 'checkout.session.expired', new Date().toISOString()]
    );

    const calls: Array<{ method: string; url: string; body: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ method, url, body });
      const parsed = new URL(url);
      const route = parsed.pathname.replace(/^\/v1/, '');
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (method === 'GET' && route === '/balance') return json({ livemode: true });
      if (method === 'GET' && route === '/account') {
        return json({ id: 'acct_admin_health_secret', charges_enabled: true });
      }
      if (method === 'GET' && route.startsWith('/prices/')) {
        const priceId = decodeURIComponent(route.slice('/prices/'.length));
        for (const plan of PAID_PLAN_IDS) {
          if (priceId === PRICE_IDS[plan]) {
            return json({
              id: priceId,
              active: true,
              currency: 'usd',
              unit_amount: PLANS[plan].priceMonthlyUsd * 100,
              recurring: { interval: 'month', interval_count: 1 },
              livemode: true,
            });
          }
        }
        for (const pack of CREDIT_PACK_IDS) {
          if (priceId === PRICE_IDS[pack]) {
            return json({
              id: priceId,
              active: true,
              currency: 'usd',
              unit_amount: CREDIT_PACKS[pack].priceUsd * 100,
              recurring: null,
              livemode: true,
            });
          }
        }
        return json({ error: { message: 'missing' } }, 404);
      }
      if (method === 'GET' && route === '/billing_portal/configurations') {
        return json({
          data: [
            {
              id: PORTAL_ID,
              active: true,
              is_default: true,
              features: {
                invoice_history: { enabled: true },
                payment_method_update: { enabled: true },
                subscription_cancel: { enabled: true },
                customer_update: { enabled: true, allowed_updates: ['email'] },
                subscription_update: {
                  enabled: true,
                  default_allowed_updates: ['price'],
                  products: PAID_PLAN_IDS.map((plan) => ({
                    product: `prod_admin_${plan}`,
                    prices: [PRICE_IDS[plan]],
                  })),
                },
              },
            },
          ],
        });
      }
      if (method === 'GET' && route === '/webhook_endpoints') {
        return json({
          data: [
            {
              id: ENDPOINT_ID,
              url: 'https://network-x-ai.win/api/billing/webhook',
              status: 'enabled',
              livemode: true,
              enabled_events: [...BILLING_WEBHOOK_EVENTS],
            },
          ],
        });
      }
      if (method === 'POST' && route === '/checkout/sessions') {
        return json({
          id: SESSION_ID,
          url: `https://checkout.stripe.com/c/pay/${SESSION_ID}`,
          mode: 'subscription',
          status: 'open',
          payment_status: 'unpaid',
          livemode: true,
        });
      }
      if (method === 'POST' && route === `/checkout/sessions/${SESSION_ID}/expire`) {
        return json({
          id: SESSION_ID,
          status: 'expired',
          payment_status: 'unpaid',
          livemode: true,
        });
      }
      if (method === 'GET' && route === '/events') {
        return json({
          data: [
            {
              id: EVENT_ID,
              type: 'checkout.session.expired',
              livemode: true,
              data: { object: { id: SESSION_ID } },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${method} ${route}`);
    }) as unknown as typeof fetch;

    const postResponse = await billingHealthPost(
      new Request('https://network-x-ai.win/api/admin/billing/health', {
        method: 'POST',
        headers: { cookie: ownerCookie },
      })
    );
    assert.equal(postResponse.status, 200);
    assert.equal(postResponse.headers.get('cache-control'), 'no-store');
    const postText = await postResponse.text();
    const postBody = JSON.parse(postText) as {
      result: BillingHealthCheckResult;
      health: { state: string; mode: string; checks: Record<string, boolean> };
    };
    assert.equal(postBody.result.outcome, 'ok');
    assert.equal(postBody.result.checks.checkout.created, true);
    assert.equal(postBody.result.checks.checkout.expired, true);
    assert.equal(postBody.result.checks.checkout.charged, false);
    assert.equal(postBody.result.checks.notices.testNoticeProcessed, true);
    assert.equal(postBody.health.state, 'ok');
    assert.equal(postBody.health.mode, 'live');
    assert.deepEqual(postBody.health.checks, {
      config: true,
      key: true,
      prices: true,
      portal: true,
      notices: true,
      checkout: true,
    });

    const priceCalls = calls.filter((call) => call.url.includes('/v1/prices/'));
    assert.equal(priceCalls.length, 7);
    const createIndex = calls.findIndex((call) => call.url.endsWith('/v1/checkout/sessions'));
    const expireIndex = calls.findIndex((call) => call.url.endsWith('/expire'));
    assert.ok(createIndex >= 0);
    assert.ok(expireIndex > createIndex, 'the admin check expires its test session');
    assert.equal(calls.some((call) => /\/v1\/(charges|refunds|payment_intents)\b/.test(call.url)), false);
    const createdForm = new URLSearchParams(calls[createIndex].body);
    assert.equal(createdForm.get('metadata[kind]'), 'billing_health_check');
    assert.equal(createdForm.get('line_items[0][price]'), PRICE_IDS.basic);

    const secretMarkers = [
      SECRET_KEY,
      WEBHOOK_SECRET,
      SESSION_ID,
      EVENT_ID,
      PORTAL_ID,
      ENDPOINT_ID,
      'acct_admin_health_secret',
      'prod_admin_basic',
      'checkout.stripe.com',
      ...Object.values(PRICE_IDS),
    ];
    for (const marker of secretMarkers) {
      assert.equal(postText.includes(marker), false, `POST response leaked ${marker}`);
    }

    const stored = await readBillingHealthStatus();
    assert.equal(stored?.outcome, 'ok');
    assert.deepEqual(stored, postBody.result);
    const rows = await all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
      BILLING_HEALTH_STATUS_KEY,
    ]);
    assert.ok(rows[0]?.value);
    for (const marker of secretMarkers) {
      assert.equal(rows[0].value.includes(marker), false, `stored result leaked ${marker}`);
    }

    const afterGet = await billingHealthGet(
      new Request('https://network-x-ai.win/api/admin/billing/health', {
        headers: { cookie: ownerCookie },
      })
    );
    assert.equal(afterGet.status, 200);
    const afterText = await afterGet.text();
    const afterBody = JSON.parse(afterText) as {
      result: BillingHealthCheckResult;
      health: { state: string };
    };
    assert.equal(afterBody.health.state, 'ok');
    assert.deepEqual(afterBody.result, postBody.result);
    for (const marker of secretMarkers) {
      assert.equal(afterText.includes(marker), false, `GET response leaked ${marker}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('checkout.session.expired is a required webhook event and records delivery without granting anything', async () => {
  assert.equal(
    (BILLING_WEBHOOK_EVENTS as readonly string[]).includes('checkout.session.expired'),
    true
  );
  const config = billingConfig({
    STRIPE_SECRET_KEY: SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_PRICE_BASIC: PRICE_IDS.basic,
    STRIPE_PRICE_PLUS: PRICE_IDS.plus,
    STRIPE_PRICE_STARTER: PRICE_IDS.starter,
    STRIPE_PRICE_PRO: PRICE_IDS.pro,
    STRIPE_PRICE_CREDITS_10: PRICE_IDS.credits_10,
    STRIPE_PRICE_CREDITS_50: PRICE_IDS.credits_50,
    STRIPE_PRICE_CREDITS_150: PRICE_IDS.credits_150,
  });
  const event = {
    id: 'evt_expired_handler_secret',
    type: 'checkout.session.expired',
    created: 1_800_000_000,
    livemode: true,
    object: {
      id: 'cs_expired_handler_secret',
      object: 'checkout.session',
      mode: 'subscription',
      status: 'expired',
      payment_status: 'unpaid',
      metadata: { kind: 'billing_health_check' },
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('an expired notice must not call Stripe');
  }) as unknown as typeof fetch;
  try {
    const first = await handleStripeEvent(event, config);
    assert.equal(first.action, 'ignored');
    assert.equal(first.reason, 'checkout_expired');
    assert.equal(await hasProcessedBillingEvent(event.id), true);
    const rows = await all<{ event_type: string }>(
      'SELECT event_type FROM billing_events WHERE event_id = ?',
      [event.id]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.event_type, 'checkout.session.expired');

    const duplicate = await handleStripeEvent(event, config);
    assert.equal(duplicate.action, 'duplicate');
    const still = await all<{ event_id: string }>(
      'SELECT event_id FROM billing_events WHERE event_id = ?',
      [event.id]
    );
    assert.equal(still.length, 1, 'a duplicate notice adds no second row');
    const billingRows = await all<{ workspace_id: string }>(
      'SELECT workspace_id FROM workspace_billing'
    );
    assert.equal(billingRows.length, 0, 'an expired notice grants no plan and writes no billing row');
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(resultAt('2026-12-26T10:00:00.000Z').outcome, 'ok');
});
