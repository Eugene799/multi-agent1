import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BillingEventResult, CheckoutSyncResult } from './billing';
import type { BillingStatusPayload } from './plans';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
// Without a key the build route uses its deterministic tree, so no test can
// reach a model provider.
delete process.env.OLLAMA_API_KEY;
delete process.env.FORGEPILOT_PREVIEW_LIMIT;

const { GET: billingStatusRoute } = await import('@/app/api/billing/status/route');
const { POST: checkoutRoute } = await import('@/app/api/billing/checkout/route');
const { POST: portalRoute } = await import('@/app/api/billing/portal/route');
const { POST: syncRoute } = await import('@/app/api/billing/sync/route');
const { POST: changePlanRoute } = await import('@/app/api/billing/change-plan/route');
const { POST: webhookRoute } = await import('@/app/api/billing/webhook/route');
const { POST: buildRoute } = await import('@/app/api/build/route');
const billing = await import('./billing');
const { PLANS } = await import('./plans');
const { BUILD_QUOTA } = await import('./config');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { run } = await import('./db');
const { listAudit } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

const STRIPE_SECRET = 'sk_test_billing_secret';
const WEBHOOK_SECRET = 'whsec_billing_test';
const STARTER_PRICE = 'price_starter_test';
const PRO_PRICE = 'price_pro_test';
let eventClock = 1_900_000_000;
function nextCreated(): number {
  eventClock += 1;
  return eventClock;
}
const PRICE_FIXTURES: Record<string, Record<string, unknown>> = {
  [STARTER_PRICE]: {
    id: STARTER_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 2900,
    recurring: { interval: 'month', interval_count: 1 },
  },
  [PRO_PRICE]: {
    id: PRO_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 9900,
    recurring: { interval: 'month', interval_count: 1 },
  },
};
const ENV_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_STARTER',
  'STRIPE_PRICE_PRO',
  'APP_URL',
  'FORGEPILOT_PREVIEW_LIMIT',
] as const;
let savedEnv: Record<string, string | undefined> = {};
let accountCounter = 0;

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-billing-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.STRIPE_SECRET_KEY = STRIPE_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.STRIPE_PRICE_STARTER = STARTER_PRICE;
  process.env.STRIPE_PRICE_PRO = PRO_PRICE;
  delete process.env.APP_URL;
  delete process.env.FORGEPILOT_PREVIEW_LIMIT;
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

interface TestOwner {
  id: string;
  workspaceId: string;
  email: string;
  cookie: string;
}

async function newOwner(prefix: string): Promise<TestOwner> {
  accountCounter += 1;
  const user = await createAccount({
    email: `${prefix}-${accountCounter}@example.test`,
    password: 'correct-horse-battery-staple',
    name: 'Billing Owner',
  });
  const token = await createSession(user.id);
  return {
    id: user.id,
    workspaceId: user.workspaceId,
    email: user.email,
    cookie: `${sessionCookieName()}=${token}`,
  };
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface StripeCall {
  method: string;
  url: string;
  body: string;
  headers: Record<string, string>;
}

async function withStripeFetch(
  handler: (call: StripeCall) => Response | Promise<Response>,
  fn: () => Promise<void>
): Promise<StripeCall[]> {
  const savedFetch = globalThis.fetch;
  const calls: StripeCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call: StripeCall = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url,
      body: typeof init?.body === 'string' ? init.body : '',
      headers,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = savedFetch;
  }
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonRequest(url: string, body: unknown, cookie?: string): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  return new Request(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

function signedWebhookRequest(
  event: unknown,
  options: { secret?: string; timestamp?: number; header?: string | null } = {}
): Request {
  const payload = JSON.stringify(event);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', options.secret ?? WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const header = options.header === undefined ? `t=${timestamp},v1=${signature}` : options.header;
  if (header !== null) headers['stripe-signature'] = header;
  return new Request('http://localhost/api/billing/webhook', {
    method: 'POST',
    headers,
    body: payload,
  });
}

function subscriptionObject(options: {
  id: string;
  customer: string;
  workspaceId?: string;
  priceId?: string | null;
  status?: string;
  cancelAtPeriodEnd?: boolean;
  periodEnd?: number;
  itemId?: string;
}): Record<string, unknown> {
  const periodEnd = options.periodEnd ?? 1_800_003_600;
  const object: Record<string, unknown> = {
    id: options.id,
    object: 'subscription',
    customer: options.customer,
    status: options.status ?? 'active',
    cancel_at_period_end: options.cancelAtPeriodEnd ?? false,
    current_period_end: periodEnd,
    items: {
      data: [
        {
          id: options.itemId ?? `si_${options.id}`,
          price: options.priceId ? { id: options.priceId } : null,
          current_period_end: periodEnd,
        },
      ],
    },
  };
  if (options.workspaceId) {
    object.metadata = { workspace_id: options.workspaceId };
  }
  return object;
}

async function deliverCheckout(
  owner: TestOwner,
  plan: 'starter' | 'pro',
  ids: {
    session: string;
    subscription: string;
    customer: string;
    event?: string;
    created?: number;
  }
): Promise<BillingEventResult> {
  const subscription = subscriptionObject({
    id: ids.subscription,
    customer: ids.customer,
    workspaceId: owner.workspaceId,
    priceId: plan === 'starter' ? STARTER_PRICE : PRO_PRICE,
  });
  const session = {
    id: ids.session,
    object: 'checkout.session',
    mode: 'subscription',
    customer: ids.customer,
    subscription: ids.subscription,
    client_reference_id: owner.workspaceId,
    metadata: { workspace_id: owner.workspaceId, plan },
    payment_status: 'paid',
    status: 'complete',
  };
  const event = {
    id: ids.event ?? `evt_checkout_${ids.session}`,
    type: 'checkout.session.completed',
    created: ids.created ?? nextCreated(),
    data: { object: session },
  };
  const holder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${ids.subscription}`)) {
        return jsonResponse(subscription);
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await webhookRoute(signedWebhookRequest(event));
    }
  );
  const response = holder.response;
  assert.ok(response, 'the webhook answered');
  assert.equal(response.status, 200);
  return (await response.json()) as BillingEventResult;
}

test('paid plans raise both the build and preview quotas above Free', () => {
  assert.equal(PLANS.free.buildsPerHour, 5);
  assert.equal(PLANS.free.livePreviews, 3);
  assert.ok(PLANS.starter.buildsPerHour > PLANS.free.buildsPerHour);
  assert.ok(PLANS.pro.buildsPerHour > PLANS.starter.buildsPerHour);
  assert.ok(PLANS.starter.livePreviews > PLANS.free.livePreviews);
  assert.ok(PLANS.pro.livePreviews > PLANS.starter.livePreviews);
  assert.equal(PLANS.starter.priceMonthlyUsd, 29);
  assert.equal(PLANS.pro.priceMonthlyUsd, 99);
  assert.equal(BUILD_QUOTA.maxBuildsPerWorkspace, PLANS.free.buildsPerHour);
});

test('billingConfig names the missing settings and ignores placeholder values', () => {
  const empty = billing.billingConfig({});
  assert.deepEqual(empty.missing, [
    'STRIPE_SECRET_KEY',
    'STRIPE_PRICE_STARTER',
    'STRIPE_PRICE_PRO',
    'STRIPE_WEBHOOK_SECRET',
  ]);
  assert.equal(empty.secretKey, undefined);
  assert.equal(billing.billingIsConfigured(empty), false);

  const placeholder = billing.billingConfig({
    STRIPE_SECRET_KEY: 'MY_STRIPE_SECRET',
    STRIPE_PRICE_STARTER: 'price_starter_test',
    STRIPE_PRICE_PRO: 'price_pro_test',
    STRIPE_WEBHOOK_SECRET: 'whsec_billing_test',
  });
  assert.equal(placeholder.secretKey, undefined);
  assert.deepEqual(placeholder.missing, ['STRIPE_SECRET_KEY']);

  const full = billing.billingConfig({
    STRIPE_SECRET_KEY: ` ${STRIPE_SECRET} `,
    STRIPE_PRICE_STARTER: STARTER_PRICE,
    STRIPE_PRICE_PRO: PRO_PRICE,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  assert.deepEqual(full.missing, []);
  assert.equal(billing.billingIsConfigured(full), true);
  assert.equal(billing.isTestStripeKey('sk_test_abc'), true);
  assert.equal(billing.isTestStripeKey('rk_test_abc'), true);
  assert.equal(billing.isTestStripeKey('sk_live_abc'), false);
  assert.equal(billing.isTestStripeKey(undefined), false);
  assert.equal(billing.planForPriceId(STARTER_PRICE, full), 'starter');
  assert.equal(billing.planForPriceId(PRO_PRICE, full), 'pro');
  assert.equal(billing.planForPriceId('price_other', full), null);
  assert.equal(billing.priceIdForPlan('starter', full), STARTER_PRICE);
  assert.equal(billing.priceIdForPlan('pro', full), PRO_PRICE);
});

test('a paid plan is granted only while the subscription is active, trialing or past due', () => {
  for (const status of ['active', 'trialing', 'past_due']) {
    assert.equal(billing.effectivePlanFor('starter', status), 'starter');
    assert.equal(billing.effectivePlanFor('pro', status), 'pro');
  }
  for (const status of ['canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused', '', null, undefined]) {
    assert.equal(billing.effectivePlanFor('starter', status), 'free');
    assert.equal(billing.effectivePlanFor('pro', status), 'free');
  }
  assert.equal(billing.effectivePlanFor('free', 'active'), 'free');
});

test('parseStripeSubscription reads both the older and the newer Stripe shape', () => {
  const older = billing.parseStripeSubscription({
    id: 'sub_old',
    customer: 'cus_old',
    status: 'Active',
    metadata: { workspace_id: 'ws_old' },
    cancel_at_period_end: true,
    current_period_end: 1_800_000_000,
    plan: { id: STARTER_PRICE },
  });
  assert.equal(older.id, 'sub_old');
  assert.equal(older.customerId, 'cus_old');
  assert.equal(older.workspaceId, 'ws_old');
  assert.equal(older.status, 'active');
  assert.equal(older.priceId, STARTER_PRICE);
  assert.equal(older.currentPeriodEnd, new Date(1_800_000_000 * 1000).toISOString());
  assert.equal(older.cancelAtPeriodEnd, true);
  assert.equal(older.itemId, '');

  const newer = billing.parseStripeSubscription({
    id: 'sub_new',
    customer: { id: 'cus_new' },
    status: 'trialing',
    items: {
      data: [{ id: 'si_new', price: { id: PRO_PRICE }, current_period_end: 1_800_003_600 }],
    },
  });
  assert.equal(newer.customerId, 'cus_new');
  assert.equal(newer.itemId, 'si_new');
  assert.equal(newer.status, 'trialing');
  assert.equal(newer.priceId, PRO_PRICE);
  assert.equal(newer.currentPeriodEnd, new Date(1_800_003_600 * 1000).toISOString());
  assert.equal(newer.workspaceId, null);
});

test('verifyStripeWebhook accepts a signed event and rejects bad signatures and old timestamps', () => {
  const payload = JSON.stringify({
    id: 'evt_verify_1',
    type: 'customer.subscription.updated',
    created: 1_800_000_000,
    data: { object: { id: 'sub_verify_1' } },
  });
  const now = 1_800_000_000;
  const sign = (body: string, timestamp: number, secret = WEBHOOK_SECRET) =>
    `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  const header = (timestamp: number, secret = WEBHOOK_SECRET) => sign(payload, timestamp, secret);

  const event = billing.verifyStripeWebhook(payload, header(now), WEBHOOK_SECRET, { now });
  assert.equal(event.id, 'evt_verify_1');
  assert.equal(event.type, 'customer.subscription.updated');
  assert.equal(event.object.id, 'sub_verify_1');
  assert.equal(event.created, 1_800_000_000);
  const noCreated = JSON.stringify({
    id: 'evt_verify_2',
    type: 'customer.subscription.updated',
    data: { object: { id: 'sub_verify_2' } },
  });
  assert.equal(
    billing.verifyStripeWebhook(noCreated, sign(noCreated, now), WEBHOOK_SECRET, { now }).created,
    null
  );

  assert.throws(
    () => billing.verifyStripeWebhook(`${payload} `, header(now), WEBHOOK_SECRET, { now }),
    /signature is invalid/
  );
  assert.throws(
    () => billing.verifyStripeWebhook(payload, header(now, 'whsec_wrong'), WEBHOOK_SECRET, { now }),
    /signature is invalid/
  );
  assert.throws(
    () => billing.verifyStripeWebhook(payload, null, WEBHOOK_SECRET, { now }),
    /no Stripe-Signature header/
  );
  assert.throws(
    () => billing.verifyStripeWebhook(payload, header(now - 301), WEBHOOK_SECRET, { now }),
    /timestamp is outside/
  );
  assert.equal(
    billing.verifyStripeWebhook(payload, header(now - 250), WEBHOOK_SECRET, { now }).id,
    'evt_verify_1'
  );
  assert.throws(
    () =>
      billing.verifyStripeWebhook(
        JSON.stringify({ id: 'evt_bad', type: 'x', data: {} }),
        `t=${now},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${now}.${JSON.stringify({ id: 'evt_bad', type: 'x', data: {} })}`).digest('hex')}`,
        WEBHOOK_SECRET,
        { now }
      ),
    /missing an id, type, or object/
  );
});

test('GET /api/billing/status requires a session and reports the Free plan by default', async () => {
  const anonymous = await billingStatusRoute(
    new Request('http://localhost/api/billing/status')
  );
  assert.equal(anonymous.status, 401);

  const owner = await newOwner('status-free');
  const response = await billingStatusRoute(
    new Request('http://localhost/api/billing/status', {
      headers: { cookie: owner.cookie },
    })
  );
  assert.equal(response.status, 200);
  const data = (await response.json()) as BillingStatusPayload;
  assert.equal(data.plan, 'free');
  assert.equal(data.status, 'inactive');
  assert.equal(data.billingConfigured, true);
  assert.equal(data.testMode, true);
  assert.equal(data.webhookConfigured, true);
  assert.deepEqual(data.missingConfig, []);
  assert.equal(data.hasCustomer, false);
  await withEnv({ STRIPE_SECRET_KEY: 'sk_live_billing_secret' }, async () => {
    const liveResponse = await billingStatusRoute(
      new Request('http://localhost/api/billing/status', {
        headers: { cookie: owner.cookie },
      })
    );
    assert.equal(liveResponse.status, 200);
    const liveData = (await liveResponse.json()) as BillingStatusPayload;
    assert.equal(liveData.testMode, false);
  });
  const free = data.plans.find((plan) => plan.id === 'free');
  assert.equal(free?.current, true);
  assert.equal(free?.buildsPerHour, PLANS.free.buildsPerHour);
  assert.equal(data.plans.find((plan) => plan.id === 'starter')?.checkoutReady, true);
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.free.buildsPerHour);
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.free.livePreviews
  );
});

test('POST /api/billing/checkout refuses anonymous, non-owner, invalid plan and unconfigured requests', async () => {
  const anonymous = await checkoutRoute(
    jsonRequest('http://localhost/api/billing/checkout', { plan: 'starter' })
  );
  assert.equal(anonymous.status, 401);

  const member = await newOwner('checkout-member');
  await run('UPDATE memberships SET role = ? WHERE user_id = ?', ['member', member.id]);
  const memberResponse = await checkoutRoute(
    jsonRequest('http://localhost/api/billing/checkout', { plan: 'starter' }, member.cookie)
  );
  assert.equal(memberResponse.status, 403);
  assert.equal(((await memberResponse.json()) as { code: string }).code, 'forbidden');

  const owner = await newOwner('checkout');

  const freePlan = await checkoutRoute(
    jsonRequest('http://localhost/api/billing/checkout', { plan: 'free' }, owner.cookie)
  );
  assert.equal(freePlan.status, 400);
  assert.equal(((await freePlan.json()) as { code: string }).code, 'invalid_plan');

  const unknownPlan = await checkoutRoute(
    jsonRequest('http://localhost/api/billing/checkout', { plan: 'gold' }, owner.cookie)
  );
  assert.equal(unknownPlan.status, 400);

  await withEnv({ STRIPE_SECRET_KEY: undefined }, async () => {
    const missing = await checkoutRoute(
      jsonRequest('http://localhost/api/billing/checkout', { plan: 'starter' }, owner.cookie)
    );
    assert.equal(missing.status, 503);
    const body = (await missing.json()) as { code: string; error: string };
    assert.equal(body.code, 'billing_not_configured');
    assert.match(body.error, /STRIPE_SECRET_KEY/);
    assert.doesNotMatch(body.error, /sk_test/);
  });

  await withEnv({ STRIPE_WEBHOOK_SECRET: undefined }, async () => {
    const missing = await checkoutRoute(
      jsonRequest('http://localhost/api/billing/checkout', { plan: 'pro' }, owner.cookie)
    );
    assert.equal(missing.status, 503);
    assert.match(((await missing.json()) as { error: string }).error, /STRIPE_WEBHOOK_SECRET/);
  });
});

test('POST /api/billing/checkout creates a subscription Checkout Session for the chosen plan', async () => {
  const owner = await newOwner('checkout-ok');
  const holder: { response?: Response } = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url === `https://api.stripe.com/v1/prices/${STARTER_PRICE}`) {
        return jsonResponse(PRICE_FIXTURES[STARTER_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
        return jsonResponse({ id: 'cs_test_1', url: 'https://checkout.stripe.test/c/cs_test_1' });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await checkoutRoute(
        jsonRequest('http://localhost/api/billing/checkout', { plan: 'starter' }, owner.cookie)
      );
    }
  );
  const response = holder.response;
  assert.ok(response);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { url: string; sessionId: string };
  assert.equal(body.url, 'https://checkout.stripe.test/c/cs_test_1');
  assert.equal(body.sessionId, 'cs_test_1');

  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `https://api.stripe.com/v1/prices/${STARTER_PRICE}`);
  assert.equal(calls[0].headers.authorization, `Bearer ${STRIPE_SECRET}`);
  const call = calls[1];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(call.headers.authorization, `Bearer ${STRIPE_SECRET}`);
  const params = new URLSearchParams(call.body);
  assert.equal(params.get('mode'), 'subscription');
  assert.equal(params.get('line_items[0][price]'), STARTER_PRICE);
  assert.equal(params.get('line_items[0][quantity]'), '1');
  assert.equal(params.get('client_reference_id'), owner.workspaceId);
  assert.equal(params.get('metadata[workspace_id]'), owner.workspaceId);
  assert.equal(params.get('metadata[plan]'), 'starter');
  assert.equal(params.get('subscription_data[metadata][workspace_id]'), owner.workspaceId);
  assert.equal(params.get('customer_email'), owner.email);
  assert.equal(params.get('customer'), null);
  assert.match(params.get('success_url') ?? '', /\/\?tab=account&billing=success&session_id=\{CHECKOUT_SESSION_ID\}$/);
  assert.match(params.get('cancel_url') ?? '', /\?tab=account&billing=cancelled$/);
});

test('POST /api/billing/checkout refuses a Stripe price that does not match the plan shown', async () => {
  const owner = await newOwner('checkout-price-mismatch');
  const mismatches: Array<[string, Record<string, unknown>]> = [
    ['lower amount', { ...PRICE_FIXTURES[STARTER_PRICE], unit_amount: 1900 }],
    ['wrong currency', { ...PRICE_FIXTURES[STARTER_PRICE], currency: 'eur' }],
    ['yearly interval', { ...PRICE_FIXTURES[STARTER_PRICE], recurring: { interval: 'year', interval_count: 1 } }],
    ['inactive price', { ...PRICE_FIXTURES[STARTER_PRICE], active: false }],
  ];
  for (const [label, price] of mismatches) {
    const holder: { response?: Response } = {};
    const calls = await withStripeFetch(
      (call) => {
        if (call.method === 'GET' && call.url.endsWith(`/prices/${STARTER_PRICE}`)) {
          return jsonResponse(price);
        }
        throw new Error(`unexpected Stripe call ${call.method} ${call.url} (${label})`);
      },
      async () => {
        holder.response = await checkoutRoute(
          jsonRequest('http://localhost/api/billing/checkout', { plan: 'starter' }, owner.cookie)
        );
      }
    );
    assert.ok(holder.response);
    assert.equal(holder.response.status, 503, label);
    const body = (await holder.response.json()) as { code: string; error: string };
    assert.equal(body.code, 'price_mismatch', label);
    assert.match(body.error, /\$29/);
    assert.doesNotMatch(body.error, /sk_test/);
    assert.equal(calls.length, 1, `${label}: no Checkout Session is opened`);
  }
});

test('a checkout.session.completed webhook activates the plan, and a repeat delivery is a no-op', async () => {
  const owner = await newOwner('webhook-activate');
  const ids = {
    session: 'cs_activate_1',
    subscription: 'sub_activate_1',
    customer: 'cus_activate_1',
    event: 'evt_activate_1',
  };
  const first = await deliverCheckout(owner, 'starter', ids);
  assert.equal(first.action, 'processed');
  assert.equal(first.plan, 'starter');
  assert.equal(first.effectivePlan, 'starter');

  const record = await billing.readWorkspaceBilling(owner.workspaceId);
  assert.equal(record?.plan, 'starter');
  assert.equal(record?.status, 'active');
  assert.equal(record?.stripeCustomerId, ids.customer);
  assert.equal(record?.stripeSubscriptionId, ids.subscription);
  assert.equal(record?.currentPeriodEnd, new Date(1_800_003_600 * 1000).toISOString());
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.starter.buildsPerHour);
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.starter.livePreviews
  );

  const audits = (await listAudit(owner.workspaceId)).filter(
    (entry) => entry.action === 'billing.subscription_updated'
  );
  assert.equal(audits.length, 1);
  assert.match(audits[0].detail, /plan starter, status active/);

  // The same event id again is ignored before any Stripe call is made.
  const session = {
    id: ids.session,
    mode: 'subscription',
    customer: ids.customer,
    subscription: ids.subscription,
    metadata: { workspace_id: owner.workspaceId },
  };
  const event = {
    id: ids.event,
    type: 'checkout.session.completed',
    created: eventClock,
    data: { object: session },
  };
  const duplicateCalls = await withStripeFetch(
    (call) => {
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await webhookRoute(signedWebhookRequest(event));
      assert.equal(response.status, 200);
      const body = (await response.json()) as BillingEventResult;
      assert.equal(body.action, 'duplicate');
    }
  );
  assert.equal(duplicateCalls.length, 0);
  assert.equal(
    (await listAudit(owner.workspaceId)).filter(
      (entry) => entry.action === 'billing.subscription_updated'
    ).length,
    1,
    'a duplicate delivery adds no audit row'
  );

  const statusResponse = await billingStatusRoute(
    new Request('http://localhost/api/billing/status', {
      headers: { cookie: owner.cookie },
    })
  );
  const status = (await statusResponse.json()) as BillingStatusPayload;
  assert.equal(status.plan, 'starter');
  assert.equal(status.subscribedPlan, 'starter');
  assert.equal(status.status, 'active');
  assert.equal(status.hasCustomer, true);
  assert.equal(status.plans.find((plan) => plan.id === 'starter')?.current, true);
  assert.equal(status.plans.find((plan) => plan.id === 'free')?.current, false);

  // An active subscriber cannot open a second Checkout Session.
  const secondCheckout = await checkoutRoute(
    jsonRequest('http://localhost/api/billing/checkout', { plan: 'pro' }, owner.cookie)
  );
  assert.equal(secondCheckout.status, 409);
  assert.equal(
    ((await secondCheckout.json()) as { code: string }).code,
    'subscription_exists'
  );
});

test('subscription updates switch the plan and a deleted subscription returns the workspace to Free', async () => {
  const owner = await newOwner('webhook-change');
  const subscriptionId = 'sub_change_1';
  const customerId = 'cus_change_1';
  await deliverCheckout(owner, 'starter', {
    session: 'cs_change_1',
    subscription: subscriptionId,
    customer: customerId,
  });

  const upgradeEvent = {
    id: 'evt_change_pro',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: subscriptionId,
        customer: customerId,
        workspaceId: owner.workspaceId,
        priceId: PRO_PRICE,
        status: 'active',
        cancelAtPeriodEnd: true,
      }),
    },
  };
  const upgrade = await webhookRoute(signedWebhookRequest(upgradeEvent));
  assert.equal(upgrade.status, 200);
  const upgradeBody = (await upgrade.json()) as BillingEventResult;
  assert.equal(upgradeBody.action, 'processed');
  assert.equal(upgradeBody.plan, 'pro');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'pro');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.pro.buildsPerHour);
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.pro.livePreviews
  );
  const afterUpgrade = await billing.readWorkspaceBilling(owner.workspaceId);
  assert.equal(afterUpgrade?.cancelAtPeriodEnd, true);

  // A past-due renewal keeps the paid limits during Stripe's retry window.
  const pastDueEvent = {
    id: 'evt_change_past_due',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: subscriptionId,
        customer: customerId,
        workspaceId: owner.workspaceId,
        priceId: PRO_PRICE,
        status: 'past_due',
      }),
    },
  };
  assert.equal((await webhookRoute(signedWebhookRequest(pastDueEvent))).status, 200);
  const pastDueStatus = await billingStatusRoute(
    new Request('http://localhost/api/billing/status', {
      headers: { cookie: owner.cookie },
    })
  );
  const pastDueBody = (await pastDueStatus.json()) as BillingStatusPayload;
  assert.equal(pastDueBody.plan, 'pro');
  assert.equal(pastDueBody.status, 'past_due');

  // A deleted subscription arrives without workspace metadata; it is matched
  // by the stored subscription id and drops the workspace back to Free.
  const deletedEvent = {
    id: 'evt_change_deleted',
    type: 'customer.subscription.deleted',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: subscriptionId,
        customer: customerId,
        priceId: PRO_PRICE,
        status: 'canceled',
      }),
    },
  };
  const deleted = await webhookRoute(signedWebhookRequest(deletedEvent));
  assert.equal(deleted.status, 200);
  const deletedBody = (await deleted.json()) as BillingEventResult;
  assert.equal(deletedBody.action, 'processed');
  assert.equal(deletedBody.effectivePlan, 'free');
  const canceled = await billing.readWorkspaceBilling(owner.workspaceId);
  assert.equal(canceled?.status, 'canceled');
  assert.equal(canceled?.plan, 'pro');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'free');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.free.buildsPerHour);
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.free.livePreviews
  );
});

test('late or old-subscription webhooks cannot revive a canceled plan or revoke a new one', async () => {
  const owner = await newOwner('webhook-order');
  const oldSub = 'sub_order_old';
  const newSub = 'sub_order_new';
  const customer = 'cus_order_1';
  const subscriptionEvent = (
    id: string,
    type: string,
    created: number,
    subscriptionId: string,
    priceId: string,
    status: string
  ) => ({
    id,
    type,
    created,
    data: {
      object: subscriptionObject({
        id: subscriptionId,
        customer,
        workspaceId: owner.workspaceId,
        priceId,
        status,
      }),
    },
  });

  await deliverCheckout(owner, 'starter', {
    session: 'cs_order_old',
    subscription: oldSub,
    customer,
    event: 'evt_order_checkout_old',
    created: 1_900_100_010,
  });
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');

  // The old subscription is canceled at 1_900_100_030.
  const deleted = await webhookRoute(
    signedWebhookRequest(
      subscriptionEvent('evt_order_deleted_old', 'customer.subscription.deleted', 1_900_100_030, oldSub, STARTER_PRICE, 'canceled')
    )
  );
  assert.equal(deleted.status, 200);
  assert.equal(((await deleted.json()) as BillingEventResult).effectivePlan, 'free');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'free');

  // A late "updated / active" event created before the cancellation arrives
  // after it. It must not reactivate Starter.
  const staleUpdate = await webhookRoute(
    signedWebhookRequest(
      subscriptionEvent('evt_order_stale_update', 'customer.subscription.updated', 1_900_100_020, oldSub, STARTER_PRICE, 'active')
    )
  );
  assert.equal(staleUpdate.status, 200);
  const staleBody = (await staleUpdate.json()) as BillingEventResult;
  assert.equal(staleBody.action, 'ignored');
  assert.equal(staleBody.reason, 'stale_event');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'free');
  assert.equal((await billing.readWorkspaceBilling(owner.workspaceId))?.status, 'canceled');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.free.buildsPerHour);

  // The owner subscribes again, this time on a new subscription for Pro.
  const resubscribed = await deliverCheckout(owner, 'pro', {
    session: 'cs_order_new',
    subscription: newSub,
    customer,
    event: 'evt_order_checkout_new',
    created: 1_900_100_040,
  });
  assert.equal(resubscribed.effectivePlan, 'pro');
  assert.equal(
    (await billing.readWorkspaceBilling(owner.workspaceId))?.stripeSubscriptionId,
    newSub
  );

  // Delayed events for the old subscription, even with a newer timestamp,
  // leave the new Pro subscription in place.
  const oldDeleted = await webhookRoute(
    signedWebhookRequest(
      subscriptionEvent('evt_order_deleted_old_late', 'customer.subscription.deleted', 1_900_100_050, oldSub, STARTER_PRICE, 'canceled')
    )
  );
  assert.equal(oldDeleted.status, 200);
  const oldDeletedBody = (await oldDeleted.json()) as BillingEventResult;
  assert.equal(oldDeletedBody.action, 'ignored');
  assert.equal(oldDeletedBody.reason, 'other_subscription');

  const oldUpdated = await webhookRoute(
    signedWebhookRequest(
      subscriptionEvent('evt_order_updated_old_late', 'customer.subscription.updated', 1_900_100_060, oldSub, STARTER_PRICE, 'active')
    )
  );
  assert.equal(oldUpdated.status, 200);
  const oldUpdatedBody = (await oldUpdated.json()) as BillingEventResult;
  assert.equal(oldUpdatedBody.action, 'ignored');
  assert.equal(oldUpdatedBody.reason, 'other_subscription');

  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'pro');
  assert.equal(
    (await billing.readWorkspaceBilling(owner.workspaceId))?.stripeSubscriptionId,
    newSub
  );
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.pro.buildsPerHour);
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.pro.livePreviews
  );
  const audits = (await listAudit(owner.workspaceId)).filter(
    (entry) => entry.action === 'billing.subscription_updated'
  );
  assert.equal(audits.length, 3, 'activate, cancel and resubscribe each add one audit row');
});

test('a subscription with an unknown price does not grant a paid plan', async () => {
  const owner = await newOwner('unknown-price');
  const event = {
    id: 'evt_unknown_price',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: 'sub_unknown_1',
        customer: 'cus_unknown_1',
        workspaceId: owner.workspaceId,
        priceId: 'price_not_configured',
        status: 'active',
      }),
    },
  };
  const response = await webhookRoute(signedWebhookRequest(event));
  assert.equal(response.status, 200);
  const body = (await response.json()) as BillingEventResult;
  assert.equal(body.action, 'ignored');
  assert.equal(body.reason, 'unknown_price');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'free');
  assert.equal(await billing.readWorkspaceBilling(owner.workspaceId), null);
});

test('a paid plan raises the build cap that POST /api/build enforces', { timeout: 30_000 }, async () => {
  const owner = await newOwner('build-quota-paid');
  await deliverCheckout(owner, 'starter', {
    session: 'cs_build_quota',
    subscription: 'sub_build_quota',
    customer: 'cus_build_quota',
  });
  const body = {
    name: 'Billing Quota Portal',
    prompt: 'Build an order management portal with a PostgreSQL schema and items API.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
  };
  for (let index = 0; index <= PLANS.free.buildsPerHour; index += 1) {
    const response = await buildRoute(
      jsonRequest('http://localhost/api/build', body, owner.cookie)
    );
    assert.equal(
      response.status,
      201,
      `build ${index + 1} is accepted under the Starter cap of ${PLANS.starter.buildsPerHour}`
    );
  }
});

test('the preview limit follows the plan, and the env override still wins', async () => {
  const owner = await newOwner('preview-limit');
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.free.livePreviews
  );
  await deliverCheckout(owner, 'starter', {
    session: 'cs_preview_limit',
    subscription: 'sub_preview_limit',
    customer: 'cus_preview_limit',
  });
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.starter.livePreviews
  );
  await withEnv({ FORGEPILOT_PREVIEW_LIMIT: '2' }, async () => {
    assert.equal(await billing.previewLimitForWorkspace(owner.workspaceId), 2);
  });
  await withEnv({ FORGEPILOT_PREVIEW_LIMIT: '0' }, async () => {
    assert.equal(await billing.previewLimitForWorkspace(owner.workspaceId), 0);
  });
});

test('POST /api/billing/portal opens the Stripe portal for the stored customer', async () => {
  const freeOwner = await newOwner('portal-free');
  const noCustomer = await portalRoute(
    jsonRequest('http://localhost/api/billing/portal', {}, freeOwner.cookie)
  );
  assert.equal(noCustomer.status, 409);
  assert.equal(((await noCustomer.json()) as { code: string }).code, 'no_billing_customer');

  const anonymous = await portalRoute(jsonRequest('http://localhost/api/billing/portal', {}));
  assert.equal(anonymous.status, 401);

  const owner = await newOwner('portal');
  await deliverCheckout(owner, 'pro', {
    session: 'cs_portal',
    subscription: 'sub_portal',
    customer: 'cus_portal',
  });
  const holder: { response?: Response } = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'POST' && call.url.endsWith('/billing_portal/sessions')) {
        return jsonResponse({ id: 'bps_1', url: 'https://billing.stripe.test/p/session' });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await portalRoute(
        jsonRequest('http://localhost/api/billing/portal', {}, owner.cookie)
      );
    }
  );
  const response = holder.response;
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.equal(
    ((await response.json()) as { url: string }).url,
    'https://billing.stripe.test/p/session'
  );
  const params = new URLSearchParams(calls[0].body);
  assert.equal(params.get('customer'), 'cus_portal');
  assert.equal(params.get('return_url'), 'http://localhost/?tab=account&billing=portal');
  assert.equal(calls[0].headers.authorization, `Bearer ${STRIPE_SECRET}`);
});

test('POST /api/billing/sync confirms a returned Checkout Session for its own workspace only', async () => {
  const owner = await newOwner('sync');
  const other = await newOwner('sync-other');
  const sessionId = 'cs_sync_route_1';
  const subscriptionId = 'sub_sync_route_1';
  const session = {
    id: sessionId,
    object: 'checkout.session',
    mode: 'subscription',
    customer: 'cus_sync_route_1',
    subscription: subscriptionId,
    client_reference_id: owner.workspaceId,
    metadata: { workspace_id: owner.workspaceId },
    status: 'complete',
    payment_status: 'paid',
  };
  const subscription = subscriptionObject({
    id: subscriptionId,
    customer: 'cus_sync_route_1',
    workspaceId: owner.workspaceId,
    priceId: PRO_PRICE,
  });

  const holder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/checkout/sessions/${sessionId}`)) {
        return jsonResponse(session);
      }
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(subscription);
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await syncRoute(
        jsonRequest('http://localhost/api/billing/sync', { sessionId }, owner.cookie)
      );
    }
  );
  const response = holder.response;
  assert.ok(response);
  assert.equal(response.status, 200);
  const body = (await response.json()) as CheckoutSyncResult;
  assert.equal(body.synced, true);
  assert.equal(body.plan, 'pro');
  assert.equal(body.status, 'active');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'pro');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.pro.buildsPerHour);

  // Another signed-in workspace cannot claim someone else's checkout session.
  const foreignHolder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/checkout/sessions/${sessionId}`)) {
        return jsonResponse(session);
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      foreignHolder.response = await syncRoute(
        jsonRequest('http://localhost/api/billing/sync', { sessionId }, other.cookie)
      );
    }
  );
  const foreign = foreignHolder.response;
  assert.ok(foreign);
  assert.equal(foreign.status, 404);
  assert.equal(await billing.getEffectivePlan(other.workspaceId), 'free');

  const anonymous = await syncRoute(
    jsonRequest('http://localhost/api/billing/sync', { sessionId })
  );
  assert.equal(anonymous.status, 401);
  const invalid = await syncRoute(
    jsonRequest('http://localhost/api/billing/sync', { sessionId: '' }, owner.cookie)
  );
  assert.equal(invalid.status, 400);
});

test('POST /api/billing/webhook rejects unsigned, stale and missing-secret deliveries', async () => {
  const event = {
    id: 'evt_webhook_reject',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: { object: { id: 'sub_reject', status: 'active' } },
  };

  const unsigned = await webhookRoute(signedWebhookRequest(event, { header: null }));
  assert.equal(unsigned.status, 401);

  const badSignature = await webhookRoute(
    signedWebhookRequest(event, { secret: 'whsec_wrong_secret' })
  );
  assert.equal(badSignature.status, 401);

  const stale = await webhookRoute(
    signedWebhookRequest(event, { timestamp: Math.floor(Date.now() / 1000) - 3600 })
  );
  assert.equal(stale.status, 401);

  await withEnv({ STRIPE_WEBHOOK_SECRET: undefined }, async () => {
    const missing = await webhookRoute(signedWebhookRequest(event));
    assert.equal(missing.status, 503);
    assert.equal(
      ((await missing.json()) as { code: string }).code,
      'billing_webhook_secret_missing'
    );
  });
});

test('POST /api/billing/change-plan switches an active subscription between Starter and Pro', async () => {
  const anonymous = await changePlanRoute(
    jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' })
  );
  assert.equal(anonymous.status, 401);

  const member = await newOwner('change-plan-member');
  await run('UPDATE memberships SET role = ? WHERE user_id = ?', ['member', member.id]);
  const forbidden = await changePlanRoute(
    jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, member.cookie)
  );
  assert.equal(forbidden.status, 403);
  assert.equal(((await forbidden.json()) as { code: string }).code, 'forbidden');

  const owner = await newOwner('change-plan');
  const invalidPlan = await changePlanRoute(
    jsonRequest('http://localhost/api/billing/change-plan', { plan: 'free' }, owner.cookie)
  );
  assert.equal(invalidPlan.status, 400);
  const noSubscription = await changePlanRoute(
    jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, owner.cookie)
  );
  assert.equal(noSubscription.status, 409);
  assert.equal(
    ((await noSubscription.json()) as { code: string }).code,
    'no_active_subscription'
  );

  const subscriptionId = 'sub_change_plan_1';
  const customerId = 'cus_change_plan_1';
  await deliverCheckout(owner, 'starter', {
    session: 'cs_change_plan_1',
    subscription: subscriptionId,
    customer: customerId,
  });
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');

  // A Stripe price that does not match the Pro amount is refused before any charge.
  const mismatchHolder: { response?: Response } = {};
  const mismatchCalls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: STARTER_PRICE,
            itemId: 'si_change_plan_1',
          })
        );
      }
      if (call.method === 'GET' && call.url.endsWith(`/prices/${PRO_PRICE}`)) {
        return jsonResponse({ ...PRICE_FIXTURES[PRO_PRICE], unit_amount: 4900 });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      mismatchHolder.response = await changePlanRoute(
        jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, owner.cookie)
      );
    }
  );
  assert.ok(mismatchHolder.response);
  assert.equal(mismatchHolder.response.status, 503);
  assert.equal(
    ((await mismatchHolder.response.json()) as { code: string }).code,
    'price_mismatch'
  );
  assert.equal(mismatchCalls.length, 2);
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');

  // Upgrade: the item's price changes and the prorated difference is invoiced now.
  const upgradeHolder: { response?: Response } = {};
  const upgradeCalls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: STARTER_PRICE,
            itemId: 'si_change_plan_1',
          })
        );
      }
      if (call.method === 'GET' && call.url.endsWith(`/prices/${PRO_PRICE}`)) {
        return jsonResponse(PRICE_FIXTURES[PRO_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: PRO_PRICE,
            status: 'active',
            itemId: 'si_change_plan_1',
          })
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      upgradeHolder.response = await changePlanRoute(
        jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, owner.cookie)
      );
    }
  );
  assert.ok(upgradeHolder.response);
  assert.equal(upgradeHolder.response.status, 200);
  const upgraded = (await upgradeHolder.response.json()) as {
    plan: string;
    effectivePlan: string;
    status: string;
    proration: string;
  };
  assert.deepEqual(upgraded, {
    plan: 'pro',
    effectivePlan: 'pro',
    status: 'active',
    proration: 'charged',
    resumed: false,
  });
  assert.equal(upgradeCalls.length, 3);
  assert.equal(upgradeCalls[2].method, 'POST');
  const upgradeParams = new URLSearchParams(upgradeCalls[2].body);
  assert.equal(upgradeParams.get('items[0][id]'), 'si_change_plan_1');
  assert.equal(upgradeParams.get('items[0][price]'), PRO_PRICE);
  assert.equal(upgradeParams.get('cancel_at_period_end'), 'false');
  assert.equal(upgradeParams.get('proration_behavior'), 'always_invoice');
  assert.equal(upgradeParams.get('payment_behavior'), 'error_if_incomplete');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'pro');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.pro.buildsPerHour);
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.pro.livePreviews
  );
  assert.equal((await billing.readWorkspaceBilling(owner.workspaceId))?.stripePriceId, PRO_PRICE);

  // Asking for the current plan again is refused without a Stripe call.
  const sameCalls = await withStripeFetch(
    (call) => {
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const same = await changePlanRoute(
        jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, owner.cookie)
      );
      assert.equal(same.status, 409);
      assert.equal(((await same.json()) as { code: string }).code, 'same_plan');
    }
  );
  assert.equal(sameCalls.length, 0);

  // Downgrade: prorations are created as a credit for the next invoice.
  const downgradeHolder: { response?: Response } = {};
  const downgradeCalls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: PRO_PRICE,
            itemId: 'si_change_plan_1',
          })
        );
      }
      if (call.method === 'GET' && call.url.endsWith(`/prices/${STARTER_PRICE}`)) {
        return jsonResponse(PRICE_FIXTURES[STARTER_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: STARTER_PRICE,
            status: 'active',
            itemId: 'si_change_plan_1',
          })
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      downgradeHolder.response = await changePlanRoute(
        jsonRequest('http://localhost/api/billing/change-plan', { plan: 'starter' }, owner.cookie)
      );
    }
  );
  assert.ok(downgradeHolder.response);
  assert.equal(downgradeHolder.response.status, 200);
  const downgraded = (await downgradeHolder.response.json()) as {
    plan: string;
    effectivePlan: string;
    proration: string;
  };
  assert.equal(downgraded.plan, 'starter');
  assert.equal(downgraded.effectivePlan, 'starter');
  assert.equal(downgraded.proration, 'credited');
  const downgradeParams = new URLSearchParams(downgradeCalls[2].body);
  assert.equal(downgradeParams.get('items[0][price]'), STARTER_PRICE);
  assert.equal(downgradeParams.get('cancel_at_period_end'), 'false');
  assert.equal(downgradeParams.get('proration_behavior'), 'create_prorations');
  assert.equal(downgradeParams.get('payment_behavior'), null);
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');
  assert.equal(await billing.buildLimitForWorkspace(owner.workspaceId), PLANS.starter.buildsPerHour);
});

test('a declined upgrade payment leaves the workspace on its current plan', async () => {
  const owner = await newOwner('change-plan-declined');
  const subscriptionId = 'sub_change_declined_1';
  const customerId = 'cus_change_declined_1';
  await deliverCheckout(owner, 'starter', {
    session: 'cs_change_declined_1',
    subscription: subscriptionId,
    customer: customerId,
  });
  const holder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: STARTER_PRICE,
          })
        );
      }
      if (call.method === 'GET' && call.url.endsWith(`/prices/${PRO_PRICE}`)) {
        return jsonResponse(PRICE_FIXTURES[PRO_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          { error: { message: 'Your card was declined.', code: 'card_declined' } },
          402
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await changePlanRoute(
        jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, owner.cookie)
      );
    }
  );
  assert.ok(holder.response);
  assert.equal(holder.response.status, 402);
  const body = (await holder.response.json()) as { code: string; error: string };
  assert.equal(body.code, 'card_declined');
  assert.equal(body.error, 'Your card was declined.');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');
  const record = await billing.readWorkspaceBilling(owner.workspaceId);
  assert.equal(record?.plan, 'starter');
  assert.equal(record?.stripePriceId, STARTER_PRICE);
});

test('a plan switch removes a cancellation scheduled for period end', async () => {
  const owner = await newOwner('change-plan-resume');
  const subscriptionId = 'sub_change_resume_1';
  const customerId = 'cus_change_resume_1';
  await deliverCheckout(owner, 'starter', {
    session: 'cs_change_resume_1',
    subscription: subscriptionId,
    customer: customerId,
  });
  await run(
    'UPDATE workspace_billing SET cancel_at_period_end = ? WHERE workspace_id = ?',
    [1, owner.workspaceId]
  );
  const holder: { response?: Response } = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: STARTER_PRICE,
            cancelAtPeriodEnd: true,
            itemId: 'si_change_resume_1',
          })
        );
      }
      if (call.method === 'GET' && call.url.endsWith(`/prices/${PRO_PRICE}`)) {
        return jsonResponse(PRICE_FIXTURES[PRO_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: PRO_PRICE,
            status: 'active',
            cancelAtPeriodEnd: false,
            itemId: 'si_change_resume_1',
          })
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await changePlanRoute(
        jsonRequest('http://localhost/api/billing/change-plan', { plan: 'pro' }, owner.cookie)
      );
    }
  );
  assert.ok(holder.response);
  assert.equal(holder.response.status, 200);
  const body = (await holder.response.json()) as {
    plan: string;
    proration: string;
    resumed: boolean;
  };
  assert.equal(body.plan, 'pro');
  assert.equal(body.proration, 'charged');
  assert.equal(body.resumed, true);
  const updateParams = new URLSearchParams(calls[2].body);
  assert.equal(updateParams.get('cancel_at_period_end'), 'false');
  assert.equal(updateParams.get('proration_behavior'), 'always_invoice');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'pro');
  const record = await billing.readWorkspaceBilling(owner.workspaceId);
  assert.equal(record?.plan, 'pro');
  assert.equal(record?.cancelAtPeriodEnd, false);
});
