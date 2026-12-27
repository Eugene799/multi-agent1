import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  billingConfig,
  type BillingConfig,
} from './billing';
import {
  BILLING_HEALTH_STALE_MS,
  describeBillingHealth,
  isBillingHealthCheckResult,
  runBillingHealthCheck,
  type BillingHealthCheckResult,
} from './billing-health';
import {
  BILLING_WEBHOOK_EVENTS,
} from './stripe-setup';
import {
  CREDIT_PACK_IDS,
  CREDIT_PACKS,
  PAID_PLAN_IDS,
  PLANS,
} from './plans';

const ORIGIN = 'https://network-x-ai.win';
const SECRET_KEY = 'sk_live_health_secret_123';
const WEBHOOK_SECRET = 'whsec_health_secret_123';
const SESSION_ID = 'cs_live_health_secret_session_123';
const EVENT_ID = 'evt_health_secret_event_123';
const PORTAL_ID = 'bpc_health_secret_123';
const ENDPOINT_ID = 'we_health_secret_123';
const ACCOUNT_ID = 'acct_health_secret_123';
const PRICE_IDS = {
  basic: 'price_basic_health_secret',
  plus: 'price_plus_health_secret',
  starter: 'price_starter_health_secret',
  pro: 'price_pro_health_secret',
  credits_10: 'price_credits_10_health_secret',
  credits_50: 'price_credits_50_health_secret',
  credits_150: 'price_credits_150_health_secret',
} as const;

const LIVE_ENV = {
  STRIPE_SECRET_KEY: SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_BASIC: PRICE_IDS.basic,
  STRIPE_PRICE_PLUS: PRICE_IDS.plus,
  STRIPE_PRICE_STARTER: PRICE_IDS.starter,
  STRIPE_PRICE_PRO: PRICE_IDS.pro,
  STRIPE_PRICE_CREDITS_10: PRICE_IDS.credits_10,
  STRIPE_PRICE_CREDITS_50: PRICE_IDS.credits_50,
  STRIPE_PRICE_CREDITS_150: PRICE_IDS.credits_150,
  APP_URL: ORIGIN,
};

interface MockCall {
  method: string;
  path: string;
  search: string;
  body: string;
  authorization: string;
}

interface MockState {
  expireAttempts: number;
  eventsAttempts: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installStripeMock(
  custom?: (
    call: MockCall,
    state: MockState,
    params: URLSearchParams
  ) => Response | undefined
) {
  const calls: MockCall[] = [];
  const state: MockState = { expireAttempts: 0, eventsAttempts: 0 };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const path = url.pathname.replace(/^\/v1/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    const call: MockCall = {
      method,
      path,
      search: url.search,
      body,
      authorization: new Headers(init?.headers).get('authorization') ?? '',
    };
    calls.push(call);
    if (method === 'POST' && path === `/checkout/sessions/${SESSION_ID}/expire`) {
      state.expireAttempts += 1;
    }
    if (method === 'GET' && path === '/events') state.eventsAttempts += 1;
    if (custom) {
      const answer = custom(call, state, new URLSearchParams(body));
      if (answer) return answer;
    }
    if (method === 'GET' && path === '/balance') {
      return json({ object: 'balance', livemode: true, available: [] });
    }
    if (method === 'GET' && path === '/account') {
      return json({
        id: ACCOUNT_ID,
        object: 'account',
        charges_enabled: true,
        payouts_enabled: true,
      });
    }
    if (method === 'GET' && path.startsWith('/prices/')) {
      const id = decodeURIComponent(path.slice('/prices/'.length));
      for (const plan of PAID_PLAN_IDS) {
        if (id === PRICE_IDS[plan]) {
          return json({
            id,
            object: 'price',
            active: true,
            currency: 'usd',
            unit_amount: PLANS[plan].priceMonthlyUsd * 100,
            recurring: { interval: 'month', interval_count: 1 },
            livemode: true,
          });
        }
      }
      for (const pack of CREDIT_PACK_IDS) {
        if (id === PRICE_IDS[pack]) {
          return json({
            id,
            object: 'price',
            active: true,
            currency: 'usd',
            unit_amount: CREDIT_PACKS[pack].priceUsd * 100,
            recurring: null,
            livemode: true,
          });
        }
      }
      return json({ error: { message: 'No such price' } }, 404);
    }
    if (method === 'GET' && path === '/billing_portal/configurations') {
      return json({
        data: [
          {
            id: PORTAL_ID,
            object: 'billing_portal.configuration',
            active: true,
            is_default: true,
            features: {
              invoice_history: { enabled: true },
              payment_method_update: { enabled: true },
              subscription_cancel: { enabled: true, mode: 'at_period_end' },
              customer_update: { enabled: true, allowed_updates: ['email', 'address'] },
              subscription_update: {
                enabled: true,
                default_allowed_updates: ['price'],
                products: PAID_PLAN_IDS.map((plan) => ({
                  product: `prod_secret_${plan}`,
                  prices: [PRICE_IDS[plan]],
                })),
              },
            },
          },
        ],
      });
    }
    if (method === 'GET' && path === '/webhook_endpoints') {
      return json({
        data: [
          {
            id: ENDPOINT_ID,
            object: 'webhook_endpoint',
            url: `${ORIGIN}/api/billing/webhook`,
            status: 'enabled',
            livemode: true,
            enabled_events: [...BILLING_WEBHOOK_EVENTS],
          },
        ],
      });
    }
    if (method === 'POST' && path === '/checkout/sessions') {
      return json({
        id: SESSION_ID,
        object: 'checkout.session',
        url: `https://checkout.stripe.com/c/pay/${SESSION_ID}`,
        mode: 'subscription',
        status: 'open',
        payment_status: 'unpaid',
        livemode: true,
      });
    }
    if (method === 'POST' && path === `/checkout/sessions/${SESSION_ID}/expire`) {
      return json({
        id: SESSION_ID,
        object: 'checkout.session',
        status: 'expired',
        payment_status: 'unpaid',
        livemode: true,
      });
    }
    if (method === 'GET' && path === '/events') {
      return json({
        data: [
          {
            id: EVENT_ID,
            object: 'event',
            type: 'checkout.session.expired',
            livemode: true,
            data: { object: { id: SESSION_ID, object: 'checkout.session' } },
          },
        ],
      });
    }
    throw new Error(`unexpected Stripe call ${method} ${path}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, state };
}

function harness(options: {
  config?: BillingConfig;
  custom?: (
    call: MockCall,
    state: MockState,
    params: URLSearchParams
  ) => Response | undefined;
  processedAfter?: number;
} = {}) {
  const mock = installStripeMock(options.custom);
  const start = Date.parse('2026-12-26T10:00:00.000Z');
  let clock = start;
  let reads = 0;
  const seenEventIds: string[] = [];
  const run = () =>
    runBillingHealthCheck(
      { config: options.config ?? billingConfig(LIVE_ENV), origin: ORIGIN },
      {
        fetchImpl: mock.fetchImpl,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        readProcessedEvent: async (eventId) => {
          reads += 1;
          seenEventIds.push(eventId);
          return reads >= (options.processedAfter ?? 1);
        },
        requestTimeoutMs: 1_000,
        noticeTimeoutMs: 4_000,
        pollIntervalMs: 500,
      }
    );
  return { ...mock, run, start, seenEventIds };
}

const SECRET_MARKERS = [
  SECRET_KEY,
  WEBHOOK_SECRET,
  SESSION_ID,
  EVENT_ID,
  PORTAL_ID,
  ENDPOINT_ID,
  ACCOUNT_ID,
  ...Object.values(PRICE_IDS),
  'prod_secret_basic',
  'checkout.stripe.com',
];

function assertNoSecretLeak(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const marker of SECRET_MARKERS) {
    assert.equal(
      serialized.includes(marker),
      false,
      `output must not contain secret marker ${marker}`
    );
  }
}

test('a healthy live setup passes all checks, expires the test session and processes its notice', async () => {
  const h = harness({ processedAfter: 2 });
  const result = await h.run();

  assert.equal(result.outcome, 'ok');
  assert.equal(result.mode, 'live');
  assert.equal(result.checkedAt, new Date(h.start).toISOString());
  assert.ok(result.durationMs > 0, 'the notice poll time counts toward the duration');
  assert.deepEqual(result.warnings, []);
  assert.equal(result.checks.config.ok, true);
  assert.equal(result.checks.key.ok, true);
  assert.equal(result.checks.key.chargesEnabled, true);
  assert.equal(result.checks.key.livemodeMatches, true);
  assert.equal(result.checks.prices.ok, true);
  assert.equal(result.checks.prices.active, 7);
  assert.equal(result.checks.prices.total, 7);
  assert.equal(result.checks.prices.items.length, 7);
  assert.equal(result.checks.portal.ok, true);
  assert.deepEqual(result.checks.portal.missingPlans, []);
  assert.equal(result.checks.notices.ok, true);
  assert.equal(result.checks.notices.testNoticeProcessed, true);
  assert.equal(result.checks.notices.endpointEnabled, true);
  assert.equal(result.checks.notices.endpointUrlMatches, true);
  assert.deepEqual(result.checks.notices.missingEvents, []);
  assert.equal(result.checks.checkout.ok, true);
  assert.equal(result.checks.checkout.created, true);
  assert.equal(result.checks.checkout.expired, true);
  assert.equal(result.checks.checkout.charged, false);

  // All seven configured prices were read, plus the portal and webhook list.
  const priceCalls = h.calls.filter((call) => call.path.startsWith('/prices/'));
  assert.equal(priceCalls.length, 7);
  assert.deepEqual(
    new Set(priceCalls.map((call) => decodeURIComponent(call.path.slice('/prices/'.length)))),
    new Set(Object.values(PRICE_IDS))
  );
  const portalCall = h.calls.find((call) => call.path === '/billing_portal/configurations');
  assert.ok(portalCall);
  assert.match(decodeURIComponent(portalCall.search), /expand\[\]=data\.features\.subscription_update\.products/);
  const eventCall = h.calls.find((call) => call.path === '/events');
  assert.ok(eventCall);
  assert.match(decodeURIComponent(eventCall.search), /types\[\]=checkout\.session\.expired/);

  // The safe Checkout session is created as an unpaid subscription and then
  // expired before the notice is polled. No charge endpoint is ever called.
  const createIndex = h.calls.findIndex(
    (call) => call.method === 'POST' && call.path === '/checkout/sessions'
  );
  const expireIndex = h.calls.findIndex(
    (call) => call.method === 'POST' && call.path.endsWith('/expire')
  );
  const eventIndex = h.calls.findIndex((call) => call.path === '/events');
  assert.ok(createIndex >= 0);
  assert.ok(expireIndex > createIndex, 'the created session is expired');
  assert.ok(eventIndex > expireIndex, 'the notice is polled after expiry');
  const createCall = h.calls[createIndex];
  const form = new URLSearchParams(createCall.body);
  assert.equal(form.get('mode'), 'subscription');
  assert.equal(form.get('line_items[0][price]'), PRICE_IDS.basic);
  assert.equal(form.get('line_items[0][quantity]'), '1');
  assert.equal(form.get('metadata[kind]'), 'billing_health_check');
  assert.equal(form.get('client_reference_id'), 'billing_health_check');
  assert.equal(form.get('success_url'), `${ORIGIN}/?billing=health_check`);
  assert.equal(form.get('cancel_url'), `${ORIGIN}/?billing=health_check`);
  assert.equal(form.has('customer_email'), false);
  assert.equal(form.has('customer'), false);
  assert.equal(
    h.calls.some((call) => /\/(charges|refunds|payment_intents|subscriptions)(\/|$)/.test(call.path)),
    false,
    'the health check never creates or changes a charge or subscription'
  );
  assert.equal(h.calls.every((call) => call.authorization === `Bearer ${SECRET_KEY}`), true);
  assert.deepEqual(new Set(h.seenEventIds), new Set([EVENT_ID]));
  assert.equal(h.state.expireAttempts, 1);
  assertNoSecretLeak(result);
});

test('an unconfigured Stripe setup fails clearly without any Stripe call or secret value', async () => {
  const h = harness({ config: billingConfig({}) });
  const result = await h.run();

  assert.equal(h.calls.length, 0);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.mode, 'unconfigured');
  assert.equal(result.checks.config.ok, false);
  assert.equal(result.checks.config.missing.length, 9);
  assert.match(result.checks.config.detail, /STRIPE_SECRET_KEY/);
  assert.match(result.checks.config.detail, /STRIPE_PRICE_CREDITS_150/);
  assert.equal(result.checks.key.ok, false);
  assert.equal(result.checks.prices.ok, false);
  assert.equal(result.checks.prices.total, 7);
  assert.equal(result.checks.prices.items.length, 7);
  assert.equal(result.checks.checkout.ok, false);
  assert.equal(result.checks.checkout.created, false);
  assert.equal(result.checks.checkout.charged, false);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assert.equal(result.warnings.some((line) => /Billing settings/.test(line)), true);
  assert.equal(result.warnings.some((line) => /Stripe key/.test(line)), true);
  assert.equal(isBillingHealthCheckResult(result), true);
  assertNoSecretLeak(result);
});

test('a rejected Stripe key stops before prices, portal, notices and Checkout', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/balance') {
        return json({ error: { message: 'Invalid API Key provided: sk_live_health_secret_123' } }, 401);
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.key.ok, false);
  assert.match(result.checks.key.detail, /rejected the API key/);
  assert.equal(
    result.checks.prices.items.every((item) => /Not checked because the Stripe key check failed/.test(item.detail)),
    true
  );
  assert.equal(result.checks.portal.ok, false);
  assert.equal(result.checks.checkout.created, false);
  assert.match(result.checks.checkout.detail, /Stripe key check failed/);
  assert.equal(
    h.calls.some((call) => call.path === '/checkout/sessions' || call.path.startsWith('/prices/')),
    false
  );
  assert.equal(h.calls.some((call) => call.path === '/events'), false);
  assertNoSecretLeak(result);
});

test('a Stripe account that cannot accept charges fails the key check', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/account') {
        return json({ id: ACCOUNT_ID, object: 'account', charges_enabled: false });
      }
      return undefined;
    },
  });
  const result = await h.run();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.key.ok, false);
  assert.equal(result.checks.key.chargesEnabled, false);
  assert.match(result.checks.key.detail, /cannot accept charges/);
  assert.equal(result.checks.prices.ok, false);
  assert.equal(result.checks.checkout.created, false);
  assertNoSecretLeak(result);
});

test('a test Stripe key on the live origin is refused with no Stripe call', async () => {
  const h = harness({
    config: billingConfig({ ...LIVE_ENV, STRIPE_SECRET_KEY: 'sk_test_health_secret_123' }),
  });
  const result = await h.run();

  assert.equal(h.calls.length, 0);
  assert.equal(result.mode, 'test');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.key.ok, false);
  assert.match(result.checks.key.detail, /test key, so Checkout is blocked/);
  assert.equal(result.checks.prices.ok, false);
  assert.equal(result.checks.portal.ok, false);
  assert.equal(result.checks.checkout.ok, false);
  assert.equal(result.checks.checkout.created, false);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assertNoSecretLeak(result);
});

test('an inactive credit pack price fails only the prices check and names it safely', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === `/prices/${PRICE_IDS.credits_50}`) {
        return json({
          id: PRICE_IDS.credits_50,
          object: 'price',
          active: false,
          currency: 'usd',
          unit_amount: 5000,
          recurring: null,
          livemode: true,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.prices.ok, false);
  assert.equal(result.checks.prices.active, 6);
  const failed = result.checks.prices.items.find(
    (item) => item.envName === 'STRIPE_PRICE_CREDITS_50'
  );
  assert.equal(failed?.ok, false);
  assert.match(failed?.detail ?? '', /active one-time USD price of \$50/);
  assert.equal(
    result.warnings.some((line) => line.includes(CREDIT_PACKS.credits_50.name) && line.includes('Stripe prices')),
    true
  );
  assert.equal(result.checks.checkout.ok, true, 'the Basic session still runs safely');
  assert.equal(result.checks.notices.ok, true);
  assertNoSecretLeak(result);
});

test('a wrong Basic price skips the safe Checkout test and notice wait', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === `/prices/${PRICE_IDS.basic}`) {
        return json({
          id: PRICE_IDS.basic,
          object: 'price',
          active: true,
          currency: 'usd',
          unit_amount: 700,
          recurring: { interval: 'month', interval_count: 1 },
          livemode: true,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.prices.ok, false);
  const basic = result.checks.prices.items.find((item) => item.envName === 'STRIPE_PRICE_BASIC');
  assert.equal(basic?.ok, false);
  assert.match(basic?.detail ?? '', /monthly USD price of \$5/);
  assert.equal(result.checks.checkout.ok, false);
  assert.equal(result.checks.checkout.created, false);
  assert.equal(result.checks.checkout.charged, false);
  assert.match(result.checks.checkout.detail, /Basic price did not pass/);
  assert.equal(result.checks.notices.ok, false);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assert.equal(h.calls.some((call) => call.path === '/checkout/sessions'), false);
  assert.equal(h.calls.some((call) => call.method === 'POST' && call.path.includes('/expire')), false);
  assert.equal(h.calls.some((call) => call.path === '/events'), false);
  assertNoSecretLeak(result);
});

test('a price from the other Stripe mode fails with a safe detail', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === `/prices/${PRICE_IDS.plus}`) {
        return json({
          id: PRICE_IDS.plus,
          object: 'price',
          active: true,
          currency: 'usd',
          unit_amount: 1500,
          recurring: { interval: 'month', interval_count: 1 },
          livemode: false,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();
  const plus = result.checks.prices.items.find((item) => item.envName === 'STRIPE_PRICE_PLUS');
  assert.equal(plus?.ok, false);
  assert.match(plus?.detail ?? '', /other Stripe mode/);
  assert.equal(result.checks.prices.active, 6);
  assertNoSecretLeak(result);
});

test('an incomplete customer portal names missing options and plan switches', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/billing_portal/configurations') {
        return json({
          data: [
            {
              id: PORTAL_ID,
              object: 'billing_portal.configuration',
              active: true,
              is_default: true,
              features: {
                invoice_history: { enabled: false },
                payment_method_update: { enabled: true },
                subscription_cancel: { enabled: true },
                customer_update: { enabled: true, allowed_updates: ['address'] },
                subscription_update: {
                  enabled: true,
                  default_allowed_updates: ['price'],
                  products: PAID_PLAN_IDS.filter((plan) => plan !== 'pro').map((plan) => ({
                    product: `prod_secret_${plan}`,
                    prices: [PRICE_IDS[plan]],
                  })),
                },
              },
            },
          ],
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.portal.ok, false);
  assert.match(result.checks.portal.detail, /invoice history/);
  assert.match(result.checks.portal.detail, /email update/);
  assert.match(result.checks.portal.detail, new RegExp(`${PLANS.pro.name} plan switch`));
  assert.deepEqual(result.checks.portal.missingPlans, [PLANS.pro.name]);
  assert.equal(result.warnings.some((line) => line.startsWith('Customer portal:')), true);
  assert.equal(result.checks.checkout.ok, true, 'the safe Checkout test still runs');
  assertNoSecretLeak(result);
});

test('a missing default customer portal configuration fails the portal check', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/billing_portal/configurations') {
        return json({ data: [{ id: PORTAL_ID, active: false, is_default: false, features: {} }] });
      }
      return undefined;
    },
  });
  const result = await h.run();
  assert.equal(result.checks.portal.ok, false);
  assert.match(result.checks.portal.detail, /No active default customer portal/);
  assertNoSecretLeak(result);
});

test('a webhook endpoint without checkout.session.expired fails the notices check', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/webhook_endpoints') {
        return json({
          data: [
            {
              id: ENDPOINT_ID,
              url: `${ORIGIN}/api/billing/webhook`,
              status: 'enabled',
              livemode: true,
              enabled_events: BILLING_WEBHOOK_EVENTS.filter(
                (event) => event !== 'checkout.session.expired'
              ),
            },
          ],
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.notices.ok, false);
  assert.equal(result.checks.notices.endpointEnabled, true);
  assert.equal(result.checks.notices.endpointUrlMatches, true);
  assert.deepEqual(result.checks.notices.missingEvents, ['checkout.session.expired']);
  assert.match(result.checks.notices.detail, /missing: checkout\.session\.expired/);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assert.equal(h.calls.some((call) => call.path === '/events'), false);
  assert.equal(result.checks.checkout.ok, true);
  assertNoSecretLeak(result);
});

test('a disabled or wrong-URL webhook endpoint fails the notices check', async () => {
  const disabled = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/webhook_endpoints') {
        return json({
          data: [
            {
              id: ENDPOINT_ID,
              url: `${ORIGIN}/api/billing/webhook`,
              status: 'disabled',
              livemode: true,
              enabled_events: [...BILLING_WEBHOOK_EVENTS],
            },
          ],
        });
      }
      return undefined;
    },
  });
  const disabledResult = await disabled.run();
  assert.equal(disabledResult.checks.notices.ok, false);
  assert.equal(disabledResult.checks.notices.endpointUrlMatches, true);
  assert.equal(disabledResult.checks.notices.endpointEnabled, false);
  assert.match(disabledResult.checks.notices.detail, /disabled or belongs to the other Stripe mode/);
  assert.equal(disabled.calls.some((call) => call.path === '/events'), false);

  const wrongUrl = harness({
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/webhook_endpoints') {
        return json({
          data: [
            {
              id: ENDPOINT_ID,
              url: 'https://other.example/api/billing/webhook',
              status: 'enabled',
              livemode: true,
              enabled_events: [...BILLING_WEBHOOK_EVENTS],
            },
          ],
        });
      }
      return undefined;
    },
  });
  const wrongResult = await wrongUrl.run();
  assert.equal(wrongResult.checks.notices.ok, false);
  assert.equal(wrongResult.checks.notices.endpointUrlMatches, false);
  assert.match(wrongResult.checks.notices.detail, /No Stripe webhook endpoint points to/);
  assert.equal(wrongResult.checks.notices.detail.includes(ENDPOINT_ID), false);
  assert.equal(wrongResult.checks.notices.detail.includes('https://other.example'), false);
  assertNoSecretLeak(wrongResult);
});

test('a test notice that Stripe never records fails after polling without exposing IDs', async () => {
  const h = harness({
    processedAfter: 1,
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/events') return json({ data: [] });
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.checkout.ok, true, 'the test session itself was expired safely');
  assert.equal(result.checks.notices.ok, false);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assert.match(result.checks.notices.detail, /Stripe did not record the expired-session notice/);
  assert.ok(h.state.eventsAttempts > 1, 'Stripe notices are polled');
  assert.equal(result.durationMs, 4_000);
  assert.equal(h.seenEventIds.length, 0);
  assertNoSecretLeak(result);
});

test('a Stripe notice the app does not process fails the notices check', async () => {
  const h = harness({ processedAfter: 1_000 });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.checkout.ok, true);
  assert.equal(result.checks.notices.ok, false);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assert.match(result.checks.notices.detail, /Stripe sent the test notice, but the app did not process it/);
  assert.ok(h.seenEventIds.length > 1);
  assert.equal(result.durationMs, 4_000);
  assertNoSecretLeak(result);
});

test('a failed expiry is retried once and a later success still passes', async () => {
  const h = harness({
    custom: (call, state) => {
      if (
        call.method === 'POST' &&
        call.path === `/checkout/sessions/${SESSION_ID}/expire` &&
        state.expireAttempts === 1
      ) {
        return json({ error: { message: 'temporary failure' } }, 500);
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'ok');
  assert.equal(h.state.expireAttempts, 2);
  assert.equal(result.checks.checkout.ok, true);
  assert.equal(result.checks.checkout.expired, true);
  assert.equal(result.checks.checkout.charged, false);
  assert.equal(result.checks.notices.ok, true);
  assertNoSecretLeak(result);
});

test('an ambiguous expire reply is confirmed by reading the expired session back', async () => {
  const h = harness({
    custom: (call, state) => {
      if (
        call.method === 'POST' &&
        call.path === `/checkout/sessions/${SESSION_ID}/expire` &&
        state.expireAttempts === 1
      ) {
        return json({ error: { message: 'connection reset' } }, 500);
      }
      if (call.method === 'GET' && call.path === `/checkout/sessions/${SESSION_ID}`) {
        return json({
          id: SESSION_ID,
          object: 'checkout.session',
          status: 'expired',
          payment_status: 'unpaid',
          livemode: true,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'ok');
  assert.equal(h.state.expireAttempts, 1, 'no second expire call is needed once the session reads back expired');
  assert.equal(result.checks.checkout.ok, true);
  assert.equal(result.checks.checkout.created, true);
  assert.equal(result.checks.checkout.expired, true);
  assert.equal(result.checks.checkout.charged, false);
  assert.equal(result.checks.notices.ok, true);
  assert.equal(
    h.calls.some((call) => call.method === 'GET' && call.path === `/checkout/sessions/${SESSION_ID}`),
    true
  );
  assertNoSecretLeak(result);
});

test('a read-back session that shows paid is still rejected as unsafe', async () => {
  const h = harness({
    custom: (call, state) => {
      if (
        call.method === 'POST' &&
        call.path === `/checkout/sessions/${SESSION_ID}/expire` &&
        state.expireAttempts === 1
      ) {
        return json({ error: { message: 'connection reset' } }, 500);
      }
      if (call.method === 'GET' && call.path === `/checkout/sessions/${SESSION_ID}`) {
        return json({
          id: SESSION_ID,
          object: 'checkout.session',
          status: 'expired',
          payment_status: 'paid',
          subscription: 'sub_health_secret_readback',
          livemode: true,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(h.state.expireAttempts, 1);
  assert.equal(result.checks.checkout.ok, false);
  assert.equal(result.checks.checkout.expired, false);
  assert.equal(result.checks.checkout.charged, true);
  assert.equal(result.checks.notices.ok, false);
  assert.equal(h.calls.some((call) => call.path === '/events'), false);
  assert.equal(JSON.stringify(result).includes('sub_health_secret_readback'), false);
  assertNoSecretLeak(result);
});

test('an expiry that never confirms fails the Checkout check and skips the notice wait', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'POST' && call.path.endsWith('/expire')) {
        return json({ error: { message: 'expire failed' } }, 500);
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(h.state.expireAttempts, 2);
  assert.equal(result.checks.checkout.ok, false);
  assert.equal(result.checks.checkout.created, true);
  assert.equal(result.checks.checkout.expired, false);
  assert.equal(result.checks.checkout.charged, false);
  assert.match(result.checks.checkout.detail, /did not confirm it expired/);
  assert.equal(result.checks.notices.ok, false);
  assert.equal(result.checks.notices.testNoticeProcessed, false);
  assert.equal(h.calls.some((call) => call.path === '/events'), false);
  assertNoSecretLeak(result);
});

test('a paid or subscribed test session is never reported safe', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'POST' && call.path.endsWith('/expire')) {
        return json({
          id: SESSION_ID,
          object: 'checkout.session',
          status: 'expired',
          payment_status: 'paid',
          subscription: 'sub_health_secret_paid',
          livemode: true,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.checkout.ok, false);
  assert.equal(result.checks.checkout.expired, false);
  assert.equal(result.checks.checkout.charged, true);
  assert.match(result.checks.checkout.detail, /expired and unpaid/);
  assert.equal(result.checks.notices.ok, false);
  assert.equal(h.calls.some((call) => call.path === '/events'), false);
  assert.equal(JSON.stringify(result).includes('sub_health_secret_paid'), false);
  assertNoSecretLeak(result);
});

test('a malformed Checkout session is still expired and fails safely', async () => {
  const h = harness({
    custom: (call) => {
      if (call.method === 'POST' && call.path === '/checkout/sessions') {
        return json({
          id: SESSION_ID,
          object: 'checkout.session',
          url: `https://checkout.stripe.com/c/pay/${SESSION_ID}`,
          mode: 'payment',
          status: 'open',
          livemode: true,
        });
      }
      return undefined;
    },
  });
  const result = await h.run();

  assert.equal(result.outcome, 'failed');
  assert.equal(result.checks.checkout.created, false);
  assert.equal(result.checks.checkout.expired, false);
  assert.equal(result.checks.checkout.charged, false);
  assert.equal(h.state.expireAttempts, 1, 'the unexpected session is expired at once');
  assert.match(result.checks.checkout.detail, /open unpaid test Checkout session/);
  assert.equal(result.checks.notices.ok, false);
  assertNoSecretLeak(result);
});

test('billing health descriptions warn on missing settings, failed, stale and wrong-mode results', () => {
  const liveConfig = billingConfig(LIVE_ENV);
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const okResult: BillingHealthCheckResult = {
    checkedAt: new Date(now - 60_000).toISOString(),
    durationMs: 500,
    mode: 'live',
    outcome: 'ok',
    checks: {
      config: { ok: true, detail: 'All Stripe billing settings are set.', missing: [] },
      key: { ok: true, detail: 'ok', mode: 'live', chargesEnabled: true, livemodeMatches: true },
      prices: { ok: true, detail: 'ok', active: 7, total: 7, items: [] },
      portal: { ok: true, detail: 'ok', active: true, isDefault: true, missingPlans: [] },
      notices: {
        ok: true,
        detail: 'ok',
        endpointEnabled: true,
        endpointUrlMatches: true,
        missingEvents: [],
        testNoticeProcessed: true,
      },
      checkout: { ok: true, detail: 'ok', created: true, expired: true, charged: false },
    },
    warnings: [],
  };
  assert.equal(isBillingHealthCheckResult(okResult), true);

  const fresh = describeBillingHealth(liveConfig, okResult, now);
  assert.equal(fresh.state, 'ok');
  assert.equal(fresh.configured, true);
  assert.equal(fresh.mode, 'live');
  assert.equal(fresh.stale, false);
  assert.deepEqual(fresh.warnings, []);
  assert.deepEqual(fresh.checks, {
    config: true,
    key: true,
    prices: true,
    portal: true,
    notices: true,
    checkout: true,
  });

  const stale = describeBillingHealth(
    liveConfig,
    { ...okResult, checkedAt: new Date(now - BILLING_HEALTH_STALE_MS - 1_000).toISOString() },
    now
  );
  assert.equal(stale.state, 'stale');
  assert.equal(stale.stale, true);
  assert.match(stale.warnings.join(' '), /live billing check is stale/);

  const wrongMode = describeBillingHealth(liveConfig, { ...okResult, mode: 'test' }, now);
  assert.equal(wrongMode.state, 'stale');
  assert.equal(wrongMode.stale, true);
  assert.match(wrongMode.warnings.join(' '), /different Stripe mode \(test\)/);

  const failed = describeBillingHealth(
    liveConfig,
    {
      ...okResult,
      outcome: 'failed',
      warnings: ['Safe Checkout: Stripe could not create the safe Checkout session: Stripe answered HTTP 500.'],
    },
    now
  );
  assert.equal(failed.state, 'failed');
  assert.match(failed.warnings.join(' '), /Live billing check failed: Safe Checkout/);

  const neverRun = describeBillingHealth(liveConfig, null, now);
  assert.equal(neverRun.state, 'not_checked');
  assert.match(neverRun.warnings.join(' '), /live billing check has never run/);

  const missing = describeBillingHealth(billingConfig({ STRIPE_SECRET_KEY: SECRET_KEY }), null, now);
  assert.equal(missing.state, 'not_checked');
  assert.equal(missing.configured, false);
  assert.equal(missing.warnings.some((line) => /settings are missing/.test(line)), true);

  const unconfigured = describeBillingHealth(billingConfig({}), null, now);
  assert.equal(unconfigured.state, 'not_configured');
  assert.equal(unconfigured.configured, false);
  assert.deepEqual(unconfigured.warnings, []);

  assert.equal(isBillingHealthCheckResult({ ...okResult, outcome: 'maybe' }), false);
  assert.equal(isBillingHealthCheckResult({ ...okResult, checks: { ...okResult.checks, prices: { ok: true } } }), false);
});

test('billing health polling keeps wall-clock timeouts and safe Stripe failure text', async () => {
  const h = harness({
    processedAfter: 1,
    custom: (call) => {
      if (call.method === 'GET' && call.path === '/events') {
        return json({ error: { message: 'rate limit for sk_live_health_secret_123' } }, 500);
      }
      return undefined;
    },
  });
  const result = await h.run();
  assert.equal(result.checks.notices.ok, false);
  assert.match(result.checks.notices.detail, /Stripe is temporarily unavailable/);
  assert.equal(result.checks.notices.detail.includes('rate limit'), false);
  assertNoSecretLeak(result);
});
