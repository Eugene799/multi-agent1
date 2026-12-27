import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BillingEventResult, CheckoutSyncResult } from './billing';
import type { BillingStatusPayload, CreditPackId } from './plans';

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
const { POST: creditCheckoutRoute } = await import(
  '@/app/api/billing/credits/checkout/route'
);
const { POST: portalRoute } = await import('@/app/api/billing/portal/route');
const { POST: syncRoute } = await import('@/app/api/billing/sync/route');
const { POST: changePlanRoute } = await import('@/app/api/billing/change-plan/route');
const { POST: webhookRoute } = await import('@/app/api/billing/webhook/route');
const { POST: buildRoute } = await import('@/app/api/build/route');
const billing = await import('./billing');
const credits = await import('./credits');
const { CREDIT_PACK_IDS, CREDIT_PACKS, PAID_PLAN_IDS, PLANS } = await import('./plans');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { run } = await import('./db');
const { listAudit } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

const STRIPE_SECRET = 'sk_test_billing_secret';
const LIVE_STRIPE_SECRET = 'sk_live_billing_secret';
const WEBHOOK_SECRET = 'whsec_billing_test';
const BASIC_PRICE = 'price_basic_test';
const PLUS_PRICE = 'price_plus_test';
const STARTER_PRICE = 'price_starter_test';
const PRO_PRICE = 'price_pro_test';
const CREDITS_10_PRICE = 'price_credits_10_test';
const CREDITS_50_PRICE = 'price_credits_50_test';
const CREDITS_150_PRICE = 'price_credits_150_test';
const LIVE_SITE = 'https://network-x-ai.win';
let eventClock = 1_900_000_000;
function nextCreated(): number {
  eventClock += 1;
  return eventClock;
}
const PRICE_FIXTURES: Record<string, Record<string, unknown>> = {
  [BASIC_PRICE]: {
    id: BASIC_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 500,
    recurring: { interval: 'month', interval_count: 1 },
  },
  [PLUS_PRICE]: {
    id: PLUS_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 1500,
    recurring: { interval: 'month', interval_count: 1 },
  },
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
  [CREDITS_10_PRICE]: {
    id: CREDITS_10_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 1000,
    recurring: null,
  },
  [CREDITS_50_PRICE]: {
    id: CREDITS_50_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 5000,
    recurring: null,
  },
  [CREDITS_150_PRICE]: {
    id: CREDITS_150_PRICE,
    object: 'price',
    active: true,
    currency: 'usd',
    unit_amount: 15000,
    recurring: null,
  },
};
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
  process.env.STRIPE_PRICE_BASIC = BASIC_PRICE;
  process.env.STRIPE_PRICE_PLUS = PLUS_PRICE;
  process.env.STRIPE_PRICE_STARTER = STARTER_PRICE;
  process.env.STRIPE_PRICE_PRO = PRO_PRICE;
  process.env.STRIPE_PRICE_CREDITS_10 = CREDITS_10_PRICE;
  process.env.STRIPE_PRICE_CREDITS_50 = CREDITS_50_PRICE;
  process.env.STRIPE_PRICE_CREDITS_150 = CREDITS_150_PRICE;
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
  options: { secret?: string; timestamp?: number; header?: string | null; url?: string } = {}
): Request {
  const payload = JSON.stringify(event);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', options.secret ?? WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const header = options.header === undefined ? `t=${timestamp},v1=${signature}` : options.header;
  if (header !== null) headers['stripe-signature'] = header;
  return new Request(options.url ?? 'http://localhost/api/billing/webhook', {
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
  livemode?: boolean;
}): Record<string, unknown> {
  const periodEnd = options.periodEnd ?? 1_800_003_600;
  const object: Record<string, unknown> = {
    id: options.id,
    object: 'subscription',
    customer: options.customer,
    status: options.status ?? 'active',
    livemode: options.livemode ?? false,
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

const PRICE_FOR_PLAN: Record<'basic' | 'plus' | 'starter' | 'pro', string> = {
  basic: BASIC_PRICE,
  plus: PLUS_PRICE,
  starter: STARTER_PRICE,
  pro: PRO_PRICE,
};

const PRICE_FOR_PACK: Record<CreditPackId, string> = {
  credits_10: CREDITS_10_PRICE,
  credits_50: CREDITS_50_PRICE,
  credits_150: CREDITS_150_PRICE,
};

async function deliverCheckout(
  owner: TestOwner,
  plan: 'basic' | 'plus' | 'starter' | 'pro',
  ids: {
    session: string;
    subscription: string;
    customer: string;
    event?: string;
    created?: number;
    livemode?: boolean;
  }
): Promise<BillingEventResult> {
  const subscription = subscriptionObject({
    id: ids.subscription,
    customer: ids.customer,
    workspaceId: owner.workspaceId,
    priceId: PRICE_FOR_PLAN[plan],
    livemode: ids.livemode ?? false,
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

async function deliverCreditPack(
  owner: TestOwner,
  pack: CreditPackId,
  ids: {
    session: string;
    event?: string;
    created?: number;
    livemode?: boolean;
    paid?: boolean;
    type?: string;
    paymentIntent?: string;
  }
): Promise<BillingEventResult> {
  const livemode = ids.livemode ?? false;
  const session: Record<string, unknown> = {
    id: ids.session,
    object: 'checkout.session',
    mode: 'payment',
    livemode,
    payment_status: ids.paid === false ? 'unpaid' : 'paid',
    amount_total: CREDIT_PACKS[pack].priceUsd * 100,
    client_reference_id: owner.workspaceId,
    metadata: { workspace_id: owner.workspaceId, kind: 'credits', pack },
  };
  if (ids.paymentIntent) session.payment_intent = ids.paymentIntent;
  const event = {
    id: ids.event ?? `evt_checkout_${ids.session}`,
    type: ids.type ?? 'checkout.session.completed',
    created: ids.created ?? nextCreated(),
    livemode,
    data: { object: session },
  };
  const holder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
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

async function deliverBillingEvent(
  event: Record<string, unknown>,
  stripeHandler: (call: StripeCall) => Response | Promise<Response> = (call) => {
    throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
  }
): Promise<BillingEventResult> {
  const holder: { response?: Response } = {};
  await withStripeFetch(stripeHandler, async () => {
    holder.response = await webhookRoute(signedWebhookRequest(event));
  });
  const response = holder.response;
  assert.ok(response, 'the webhook answered');
  assert.equal(response.status, 200);
  return (await response.json()) as BillingEventResult;
}

async function deliverChargeRefund(
  ids: {
    event?: string;
    charge?: string;
    paymentIntent?: string | null;
    amount?: number;
    amountRefunded?: number;
    refunded?: boolean;
    livemode?: boolean;
    created?: number;
  } = {},
  stripeHandler?: (call: StripeCall) => Response | Promise<Response>
): Promise<BillingEventResult> {
  const livemode = ids.livemode ?? false;
  const event = {
    id: ids.event ?? `evt_refund_${nextCreated()}`,
    type: 'charge.refunded',
    created: ids.created ?? nextCreated(),
    livemode,
    data: {
      object: {
        id: ids.charge ?? 'ch_refund',
        object: 'charge',
        livemode,
        amount: ids.amount ?? 500,
        amount_refunded: ids.amountRefunded ?? 500,
        refunded: ids.refunded ?? true,
        payment_intent: ids.paymentIntent === undefined ? null : ids.paymentIntent,
      },
    },
  };
  return deliverBillingEvent(event, stripeHandler);
}

async function deliverDisputeEvent(
  ids: {
    event?: string;
    type?: string;
    dispute?: string;
    charge?: string | Record<string, unknown>;
    paymentIntent?: string | null;
    amount?: number;
    status?: string;
    livemode?: boolean;
    created?: number;
  } = {},
  stripeHandler?: (call: StripeCall) => Response | Promise<Response>
): Promise<BillingEventResult> {
  const livemode = ids.livemode ?? false;
  const dispute: Record<string, unknown> = {
    id: ids.dispute ?? 'dp_test',
    object: 'dispute',
    livemode,
    amount: ids.amount ?? 500,
    status: ids.status ?? 'needs_response',
    charge: ids.charge ?? 'ch_dispute',
  };
  if (ids.paymentIntent !== undefined) dispute.payment_intent = ids.paymentIntent;
  const event = {
    id: ids.event ?? `evt_dispute_${nextCreated()}`,
    type: ids.type ?? 'charge.dispute.created',
    created: ids.created ?? nextCreated(),
    livemode,
    data: { object: dispute },
  };
  return deliverBillingEvent(event, stripeHandler);
}

test('plans give monthly build credits and credit packs cover extra builds', () => {
  assert.deepEqual([...PAID_PLAN_IDS], ['basic', 'plus', 'starter', 'pro']);
  assert.equal(PLANS.free.priceMonthlyUsd, 0);
  assert.equal(PLANS.free.creditsPerMonth, 0, 'a workspace with no plan gets no credits');
  assert.equal(PLANS.free.livePreviews, 0, 'a workspace with no plan gets no live previews');
  assert.equal(PLANS.basic.priceMonthlyUsd, 5);
  assert.equal(PLANS.plus.priceMonthlyUsd, 15);
  assert.equal(PLANS.starter.priceMonthlyUsd, 29);
  assert.equal(PLANS.pro.priceMonthlyUsd, 99);
  assert.equal(PLANS.basic.creditsPerMonth, 5);
  assert.equal(PLANS.basic.livePreviews, 3);
  assert.equal(PLANS.plus.creditsPerMonth, 15);
  assert.equal(PLANS.plus.livePreviews, 6);
  assert.equal(PLANS.starter.creditsPerMonth, 29);
  assert.equal(PLANS.starter.livePreviews, 10);
  assert.equal(PLANS.pro.creditsPerMonth, 99);
  assert.equal(PLANS.pro.livePreviews, 20);
  assert.ok(PLANS.plus.creditsPerMonth > PLANS.basic.creditsPerMonth);
  assert.ok(PLANS.starter.creditsPerMonth > PLANS.plus.creditsPerMonth);
  assert.ok(PLANS.pro.creditsPerMonth > PLANS.starter.creditsPerMonth);
  assert.ok(PLANS.plus.livePreviews > PLANS.basic.livePreviews);
  assert.ok(PLANS.starter.livePreviews > PLANS.plus.livePreviews);
  assert.ok(PLANS.pro.livePreviews > PLANS.starter.livePreviews);
  // Each paid plan gives one build credit for each dollar of its monthly price.
  for (const plan of PAID_PLAN_IDS) {
    assert.equal(PLANS[plan].creditsPerMonth, PLANS[plan].priceMonthlyUsd);
  }
  // Credit packs charge the same rate as plans: one build credit costs one dollar.
  assert.deepEqual([...CREDIT_PACK_IDS], ['credits_10', 'credits_50', 'credits_150']);
  assert.deepEqual(
    CREDIT_PACK_IDS.map((id) => [CREDIT_PACKS[id].credits, CREDIT_PACKS[id].priceUsd]),
    [
      [10, 10],
      [50, 50],
      [150, 150],
    ]
  );
  for (const id of CREDIT_PACK_IDS) {
    const pack = CREDIT_PACKS[id];
    assert.equal(pack.priceUsd, pack.credits, `${pack.name} costs $1 per credit`);
    for (const plan of PAID_PLAN_IDS) {
      assert.equal(
        pack.priceUsd / pack.credits,
        PLANS[plan].priceMonthlyUsd / PLANS[plan].creditsPerMonth,
        `${pack.name} has the same price per credit as the ${PLANS[plan].name} plan`
      );
    }
  }
});

test('billingConfig names the missing settings and ignores placeholder values', () => {
  const empty = billing.billingConfig({});
  assert.deepEqual(empty.missing, [
    'STRIPE_SECRET_KEY',
    'STRIPE_PRICE_BASIC',
    'STRIPE_PRICE_PLUS',
    'STRIPE_PRICE_STARTER',
    'STRIPE_PRICE_PRO',
    'STRIPE_PRICE_CREDITS_10',
    'STRIPE_PRICE_CREDITS_50',
    'STRIPE_PRICE_CREDITS_150',
    'STRIPE_WEBHOOK_SECRET',
  ]);
  assert.equal(empty.secretKey, undefined);
  assert.equal(billing.billingIsConfigured(empty), false);
  assert.equal(billing.creditPacksConfigured(empty), false);

  const placeholder = billing.billingConfig({
    STRIPE_SECRET_KEY: 'MY_STRIPE_SECRET',
    STRIPE_PRICE_STARTER: 'price_starter_test',
    STRIPE_PRICE_PRO: 'price_pro_test',
    STRIPE_WEBHOOK_SECRET: 'whsec_billing_test',
  });
  assert.equal(placeholder.secretKey, undefined);
  assert.deepEqual(placeholder.missing, [
    'STRIPE_SECRET_KEY',
    'STRIPE_PRICE_BASIC',
    'STRIPE_PRICE_PLUS',
    'STRIPE_PRICE_CREDITS_10',
    'STRIPE_PRICE_CREDITS_50',
    'STRIPE_PRICE_CREDITS_150',
  ]);

  const full = billing.billingConfig({
    STRIPE_SECRET_KEY: ` ${STRIPE_SECRET} `,
    STRIPE_PRICE_BASIC: BASIC_PRICE,
    STRIPE_PRICE_PLUS: PLUS_PRICE,
    STRIPE_PRICE_STARTER: STARTER_PRICE,
    STRIPE_PRICE_PRO: PRO_PRICE,
    STRIPE_PRICE_CREDITS_10: CREDITS_10_PRICE,
    STRIPE_PRICE_CREDITS_50: CREDITS_50_PRICE,
    STRIPE_PRICE_CREDITS_150: CREDITS_150_PRICE,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  assert.deepEqual(full.missing, []);
  assert.equal(billing.billingIsConfigured(full), true);
  assert.equal(billing.creditPacksConfigured(full), true);
  assert.equal(billing.isTestStripeKey('sk_test_abc'), true);
  assert.equal(billing.isTestStripeKey('rk_test_abc'), true);
  assert.equal(billing.isTestStripeKey('sk_live_abc'), false);
  assert.equal(billing.isTestStripeKey(undefined), false);
  assert.equal(billing.planForPriceId(BASIC_PRICE, full), 'basic');
  assert.equal(billing.planForPriceId(PLUS_PRICE, full), 'plus');
  assert.equal(billing.planForPriceId(STARTER_PRICE, full), 'starter');
  assert.equal(billing.planForPriceId(PRO_PRICE, full), 'pro');
  assert.equal(billing.planForPriceId('price_other', full), null);
  assert.equal(billing.priceIdForPlan('basic', full), BASIC_PRICE);
  assert.equal(billing.priceIdForPlan('plus', full), PLUS_PRICE);
  assert.equal(billing.priceIdForPlan('starter', full), STARTER_PRICE);
  assert.equal(billing.priceIdForPlan('pro', full), PRO_PRICE);
  assert.equal(billing.priceIdForCreditPack('credits_10', full), CREDITS_10_PRICE);
  assert.equal(billing.priceIdForCreditPack('credits_50', full), CREDITS_50_PRICE);
  assert.equal(billing.priceIdForCreditPack('credits_150', full), CREDITS_150_PRICE);
  assert.deepEqual(billing.missingBillingSettings(full, 'basic'), []);
  assert.deepEqual(billing.missingCreditPackSettings(full, 'credits_10'), []);
  const noPlus = billing.billingConfig({
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_PRICE_BASIC: BASIC_PRICE,
    STRIPE_PRICE_STARTER: STARTER_PRICE,
    STRIPE_PRICE_PRO: PRO_PRICE,
    STRIPE_PRICE_CREDITS_10: CREDITS_10_PRICE,
    STRIPE_PRICE_CREDITS_50: CREDITS_50_PRICE,
    STRIPE_PRICE_CREDITS_150: CREDITS_150_PRICE,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  assert.deepEqual(billing.missingBillingSettings(noPlus, 'plus'), ['STRIPE_PRICE_PLUS']);
  assert.deepEqual(billing.missingBillingSettings(noPlus, 'basic'), []);
  const noPack = billing.billingConfig({
    STRIPE_SECRET_KEY: STRIPE_SECRET,
    STRIPE_PRICE_BASIC: BASIC_PRICE,
    STRIPE_PRICE_PLUS: PLUS_PRICE,
    STRIPE_PRICE_STARTER: STARTER_PRICE,
    STRIPE_PRICE_PRO: PRO_PRICE,
    STRIPE_PRICE_CREDITS_10: CREDITS_10_PRICE,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  assert.deepEqual(billing.missingCreditPackSettings(noPack, 'credits_50'), [
    'STRIPE_PRICE_CREDITS_50',
  ]);
  assert.deepEqual(billing.missingCreditPackSettings(noPack, 'credits_10'), []);
  assert.equal(
    billing.billingIsConfigured(noPack),
    true,
    'missing pack prices must not turn off paid plan checkout'
  );
  assert.equal(billing.creditPacksConfigured(noPack), false);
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

test('a test-card plan is never honored on a live key and a live plan never on a test key', () => {
  assert.equal(billing.effectivePlanForStored('starter', 'active', false, STRIPE_SECRET), 'starter');
  assert.equal(billing.effectivePlanForStored('starter', 'active', false, LIVE_STRIPE_SECRET), 'free');
  assert.equal(billing.effectivePlanForStored('starter', 'active', true, LIVE_STRIPE_SECRET), 'starter');
  assert.equal(billing.effectivePlanForStored('starter', 'active', true, STRIPE_SECRET), 'free');
  assert.equal(billing.effectivePlanForStored('starter', 'active', null, STRIPE_SECRET), 'free');
  assert.equal(billing.effectivePlanForStored('starter', 'active', null, LIVE_STRIPE_SECRET), 'free');
  assert.equal(billing.effectivePlanForStored('starter', 'canceled', true, LIVE_STRIPE_SECRET), 'free');
  assert.equal(billing.effectivePlanForStored('free', 'active', true, LIVE_STRIPE_SECRET), 'free');
  assert.equal(billing.billingRecordMatchesKey(false, STRIPE_SECRET), true);
  assert.equal(billing.billingRecordMatchesKey(false, LIVE_STRIPE_SECRET), false);
  assert.equal(billing.billingRecordMatchesKey(true, LIVE_STRIPE_SECRET), true);
  assert.equal(billing.billingRecordMatchesKey(true, STRIPE_SECRET), false);
  assert.equal(billing.billingRecordMatchesKey(null, STRIPE_SECRET), false);
  assert.equal(billing.billingRecordMatchesKey(false, undefined), false);
});

test('test-mode billing is blocked on the live site and allowed on localhost', () => {
  assert.equal(billing.isLocalDevelopmentRequest('http://localhost:3000/api/billing/checkout'), true);
  assert.equal(billing.isLocalDevelopmentRequest('http://127.0.0.1:3000/api/billing/checkout'), true);
  assert.equal(
    billing.isLocalDevelopmentRequest('http://0.0.0.0:3000/api/billing/checkout', 'development'),
    true,
    'Next dev with -H 0.0.0.0 reports the bind address in request.url'
  );
  assert.equal(
    billing.isLocalDevelopmentRequest('http://0.0.0.0:3000/api/billing/checkout', 'production'),
    false,
    'a production server never treats the 0.0.0.0 bind address as local'
  );
  assert.equal(
    billing.isLocalDevelopmentRequest('http://localhost:3000/api/billing/checkout', 'production'),
    true
  );
  assert.equal(billing.isLocalDevelopmentRequest('http://[::1]:3000/api/billing/checkout'), true);
  assert.equal(billing.isLocalDevelopmentRequest(`${LIVE_SITE}/api/billing/checkout`), false);
  assert.equal(billing.isLocalDevelopmentRequest('not a url'), false);
  const testConfig = billing.billingConfig({ STRIPE_SECRET_KEY: STRIPE_SECRET });
  const liveConfig = billing.billingConfig({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET });
  assert.equal(billing.testBillingBlockedForRequest(testConfig, `${LIVE_SITE}/api/billing/checkout`), true);
  assert.equal(billing.testBillingBlockedForRequest(testConfig, 'http://localhost:3000/api/billing/checkout'), false);
  assert.equal(billing.testBillingBlockedForRequest(liveConfig, `${LIVE_SITE}/api/billing/checkout`), false);
  assert.equal(billing.testBillingBlockedForRequest(liveConfig, 'http://localhost:3000/api/billing/checkout'), false);
  assert.equal(billing.testBillingBlockedForRequest(billing.billingConfig({}), `${LIVE_SITE}/api/billing/checkout`), false);
});

test('parseStripeSubscription reads both the older and the newer Stripe shape', () => {
  const older = billing.parseStripeSubscription({
    id: 'sub_old',
    customer: 'cus_old',
    status: 'Active',
    livemode: false,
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
  assert.equal(older.livemode, false);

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
  assert.equal(newer.livemode, null);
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

test('GET /api/billing/status requires a session and reports no active plan by default', async () => {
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
  assert.equal(data.testModeBlocked, false, 'localhost keeps test mode working');
  assert.equal(data.webhookConfigured, true);
  assert.deepEqual(data.missingConfig, []);
  assert.equal(data.hasCustomer, false);
  await withEnv({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET }, async () => {
    const liveResponse = await billingStatusRoute(
      new Request('http://localhost/api/billing/status', {
        headers: { cookie: owner.cookie },
      })
    );
    assert.equal(liveResponse.status, 200);
    const liveData = (await liveResponse.json()) as BillingStatusPayload;
    assert.equal(liveData.testMode, false);
    assert.equal(liveData.testModeBlocked, false);
  });
  assert.equal(data.plans.length, 4);
  assert.equal(data.plans.find((plan) => plan.id === 'free'), undefined, 'no free plan is offered');
  assert.deepEqual(
    data.plans.map((plan) => plan.id),
    ['basic', 'plus', 'starter', 'pro']
  );
  const basic = data.plans.find((plan) => plan.id === 'basic');
  assert.equal(basic?.priceMonthlyUsd, 5);
  assert.equal(basic?.creditsPerMonth, PLANS.basic.creditsPerMonth);
  assert.equal(basic?.checkoutReady, true);
  assert.equal(basic?.current, false);
  assert.equal(data.plans.find((plan) => plan.id === 'plus')?.priceMonthlyUsd, 15);
  assert.equal(data.plans.find((plan) => plan.id === 'plus')?.checkoutReady, true);
  assert.equal(data.plans.find((plan) => plan.id === 'starter')?.checkoutReady, true);
  assert.equal(data.plans.find((plan) => plan.id === 'pro')?.checkoutReady, true);
  assert.deepEqual(data.credits, { planCredits: 0, packCredits: 0, totalCredits: 0 });
  assert.deepEqual(
    data.creditPacks.map((pack) => pack.id),
    ['credits_10', 'credits_50', 'credits_150']
  );
  assert.equal(data.creditPacks.every((pack) => pack.checkoutReady), true);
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

  await withEnv({ STRIPE_PRICE_PLUS: undefined }, async () => {
    const missing = await checkoutRoute(
      jsonRequest('http://localhost/api/billing/checkout', { plan: 'plus' }, owner.cookie)
    );
    assert.equal(missing.status, 503);
    assert.match(((await missing.json()) as { error: string }).error, /STRIPE_PRICE_PLUS/);
  });
});

test('POST /api/billing/checkout creates a subscription Checkout Session for the chosen plan', async () => {
  const owner = await newOwner('checkout-ok');
  const holder: { response?: Response } = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url === `https://api.stripe.com/v1/prices/${BASIC_PRICE}`) {
        return jsonResponse(PRICE_FIXTURES[BASIC_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
        return jsonResponse({ id: 'cs_test_1', url: 'https://checkout.stripe.test/c/cs_test_1' });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await checkoutRoute(
        jsonRequest('http://localhost/api/billing/checkout', { plan: 'basic' }, owner.cookie)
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
  assert.equal(calls[0].url, `https://api.stripe.com/v1/prices/${BASIC_PRICE}`);
  assert.equal(calls[0].headers.authorization, `Bearer ${STRIPE_SECRET}`);
  const call = calls[1];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(call.headers.authorization, `Bearer ${STRIPE_SECRET}`);
  const params = new URLSearchParams(call.body);
  assert.equal(params.get('mode'), 'subscription');
  assert.equal(params.get('line_items[0][price]'), BASIC_PRICE);
  assert.equal(params.get('line_items[0][quantity]'), '1');
  assert.equal(params.get('client_reference_id'), owner.workspaceId);
  assert.equal(params.get('metadata[workspace_id]'), owner.workspaceId);
  assert.equal(params.get('metadata[plan]'), 'basic');
  assert.equal(params.get('subscription_data[metadata][workspace_id]'), owner.workspaceId);
  assert.equal(params.get('customer_email'), owner.email);
  assert.equal(params.get('customer'), null);
  assert.match(params.get('success_url') ?? '', /\/\?tab=account&billing=success&session_id=\{CHECKOUT_SESSION_ID\}$/);
  assert.match(params.get('cancel_url') ?? '', /\?tab=account&billing=cancelled$/);
});

test('POST /api/billing/checkout uses the $15 Plus price for the Plus plan', async () => {
  const owner = await newOwner('checkout-plus');
  const holder: { response?: Response } = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url === `https://api.stripe.com/v1/prices/${PLUS_PRICE}`) {
        return jsonResponse(PRICE_FIXTURES[PLUS_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
        return jsonResponse({ id: 'cs_plus_1', url: 'https://checkout.stripe.test/c/cs_plus_1' });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await checkoutRoute(
        jsonRequest('http://localhost/api/billing/checkout', { plan: 'plus' }, owner.cookie)
      );
    }
  );
  const response = holder.response;
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `https://api.stripe.com/v1/prices/${PLUS_PRICE}`);
  const params = new URLSearchParams(calls[1].body);
  assert.equal(params.get('line_items[0][price]'), PLUS_PRICE);
  assert.equal(params.get('metadata[plan]'), 'plus');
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
  assert.equal(record?.stripeLivemode, false, 'a test-mode subscription is stored as test mode');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');
  const starterCredits = await credits.readCreditBalance(owner.workspaceId, false);
  assert.equal(starterCredits.planCredits, PLANS.starter.creditsPerMonth);
  assert.equal(starterCredits.packCredits, 0);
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
  assert.equal(status.plans.find((plan) => plan.id === 'basic')?.current, false);
  assert.equal(status.plans.find((plan) => plan.id === 'free'), undefined);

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

test('subscription updates switch the plan and a deleted subscription leaves no active plan', async () => {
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
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.pro.creditsPerMonth,
    'a plan change grants the new plan credits'
  );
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
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: 0,
    packCredits: 0,
    totalCredits: 0,
  });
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
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).planCredits, 0);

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
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.pro.creditsPerMonth
  );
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

test('POST /api/billing/credits/checkout validates, blocks test keys on the live site and starts a one-time payment', async () => {
  const anonymous = await creditCheckoutRoute(
    jsonRequest('http://localhost/api/billing/credits/checkout', { pack: 'credits_10' })
  );
  assert.equal(anonymous.status, 401);

  const member = await newOwner('credit-pack-member');
  await run('UPDATE memberships SET role = ? WHERE user_id = ?', ['member', member.id]);
  const forbidden = await creditCheckoutRoute(
    jsonRequest('http://localhost/api/billing/credits/checkout', { pack: 'credits_10' }, member.cookie)
  );
  assert.equal(forbidden.status, 403);

  const owner = await newOwner('credit-pack-checkout');
  for (const bad of [{ pack: 'free' }, { pack: 'credits_999' }, {}]) {
    const response = await creditCheckoutRoute(
      jsonRequest('http://localhost/api/billing/credits/checkout', bad, owner.cookie)
    );
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { code: string }).code, 'invalid_pack');
  }

  await withEnv({ STRIPE_PRICE_CREDITS_10: undefined }, async () => {
    const missing = await creditCheckoutRoute(
      jsonRequest('http://localhost/api/billing/credits/checkout', { pack: 'credits_10' }, owner.cookie)
    );
    assert.equal(missing.status, 503);
    const body = (await missing.json()) as { code: string; missing: string[] };
    assert.equal(body.code, 'billing_not_configured');
    assert.deepEqual(body.missing, ['STRIPE_PRICE_CREDITS_10']);
  });

  const noPlanCalls = await withStripeFetch(
    () => {
      throw new Error('a workspace without an active plan must not open credit checkout');
    },
    async () => {
      const response = await creditCheckoutRoute(
        jsonRequest('http://localhost/api/billing/credits/checkout', { pack: 'credits_10' }, owner.cookie)
      );
      assert.equal(response.status, 409);
      const body = (await response.json()) as { code: string; error: string };
      assert.equal(body.code, 'plan_required');
      assert.match(body.error, /paid plan/i);
    }
  );
  assert.equal(noPlanCalls.length, 0);

  const blockedCalls = await withStripeFetch(
    () => {
      throw new Error('blocked credit checkout must not call Stripe');
    },
    async () => {
      const response = await creditCheckoutRoute(
        jsonRequest(`${LIVE_SITE}/api/billing/credits/checkout`, { pack: 'credits_10' }, owner.cookie)
      );
      assert.equal(response.status, 503);
      const body = (await response.json()) as { code: string; error: string };
      assert.equal(body.code, 'test_mode_blocked');
      assert.match(body.error, /test key/i);
    }
  );
  assert.equal(blockedCalls.length, 0);

  await deliverCheckout(owner, 'basic', {
    session: 'cs_credit_checkout_plan',
    subscription: 'sub_credit_checkout_plan',
    customer: 'cus_credit_checkout_plan',
  });

  let checkoutResponse: Response | undefined;
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url === `https://api.stripe.com/v1/prices/${CREDITS_10_PRICE}`) {
        return jsonResponse(PRICE_FIXTURES[CREDITS_10_PRICE]);
      }
      if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
        return jsonResponse({
          id: 'cs_credits_10_1',
          url: 'https://checkout.stripe.test/c/cs_credits_10_1',
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      checkoutResponse = await creditCheckoutRoute(
        jsonRequest('http://localhost/api/billing/credits/checkout', { pack: 'credits_10' }, owner.cookie)
      );
    }
  );
  assert.ok(checkoutResponse);
  assert.equal(checkoutResponse.status, 200);
  assert.equal(calls.length, 2);
  const params = new URLSearchParams(calls[1].body);
  assert.equal(params.get('mode'), 'payment');
  assert.equal(params.get('line_items[0][price]'), CREDITS_10_PRICE);
  assert.equal(params.get('metadata[kind]'), 'credits');
  assert.equal(params.get('metadata[pack]'), 'credits_10');
  assert.equal(params.get('metadata[workspace_id]'), owner.workspaceId);
  assert.equal(params.get('customer'), 'cus_credit_checkout_plan');
  assert.equal(params.get('customer_email'), null);
  assert.match(
    params.get('success_url') ?? '',
    /billing=credits_success&session_id=\{CHECKOUT_SESSION_ID\}$/
  );

  const mismatchHolder: { response?: Response } = {};
  const mismatchCalls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/prices/${CREDITS_50_PRICE}`)) {
        return jsonResponse({ ...PRICE_FIXTURES[CREDITS_50_PRICE], unit_amount: 500 });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      mismatchHolder.response = await creditCheckoutRoute(
        jsonRequest('http://localhost/api/billing/credits/checkout', { pack: 'credits_50' }, owner.cookie)
      );
    }
  );
  assert.ok(mismatchHolder.response);
  assert.equal(mismatchHolder.response.status, 503);
  assert.equal(((await mismatchHolder.response.json()) as { code: string }).code, 'price_mismatch');
  assert.equal(mismatchCalls.length, 1);
});

test('a canceled plan blocks credit-pack checkout even when bought pack credits remain', async () => {
  const owner = await newOwner('credit-pack-canceled-plan');
  await deliverCheckout(owner, 'basic', {
    session: 'cs_pack_cancel_plan',
    subscription: 'sub_pack_cancel_plan',
    customer: 'cus_pack_cancel_plan',
  });
  const purchase = await deliverCreditPack(owner, 'credits_10', {
    session: 'cs_pack_cancel_before',
    paymentIntent: 'pi_pack_cancel_before',
  });
  assert.equal(purchase.action, 'processed');
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 10,
    totalCredits: PLANS.basic.creditsPerMonth + 10,
  });

  // Stripe sends customer.subscription.deleted when the paid plan ends.
  const canceled = await webhookRoute(
    signedWebhookRequest({
      id: 'evt_pack_cancel_deleted',
      type: 'customer.subscription.deleted',
      created: nextCreated(),
      data: {
        object: subscriptionObject({
          id: 'sub_pack_cancel_plan',
          customer: 'cus_pack_cancel_plan',
          priceId: BASIC_PRICE,
          status: 'canceled',
        }),
      },
    })
  );
  assert.equal(canceled.status, 200);
  const canceledBody = (await canceled.json()) as BillingEventResult;
  assert.equal(canceledBody.action, 'processed');
  assert.equal(canceledBody.effectivePlan, 'free');
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'free');
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: 0,
    packCredits: 10,
    totalCredits: 10,
  });

  const calls = await withStripeFetch(
    () => {
      throw new Error('a canceled plan must not open credit-pack checkout');
    },
    async () => {
      const response = await creditCheckoutRoute(
        jsonRequest(
          'http://localhost/api/billing/credits/checkout',
          { pack: 'credits_10' },
          owner.cookie
        )
      );
      assert.equal(response.status, 409);
      const body = (await response.json()) as { code: string; error: string };
      assert.equal(body.code, 'plan_required');
      assert.match(body.error, /paid plan/i);
    }
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(
    await credits.readCreditBalance(owner.workspaceId, false),
    { planCredits: 0, packCredits: 10, totalCredits: 10 },
    'blocked checkout leaves the bought pack credits alone'
  );

  // A subscription update that carries the canceled status also blocks checkout.
  const canceledOwner = await newOwner('credit-pack-canceled-update');
  await deliverCheckout(canceledOwner, 'plus', {
    session: 'cs_pack_cancel_update_plan',
    subscription: 'sub_pack_cancel_update_plan',
    customer: 'cus_pack_cancel_update_plan',
  });
  const canceledUpdate = await webhookRoute(
    signedWebhookRequest({
      id: 'evt_pack_cancel_updated',
      type: 'customer.subscription.updated',
      created: nextCreated(),
      data: {
        object: subscriptionObject({
          id: 'sub_pack_cancel_update_plan',
          customer: 'cus_pack_cancel_update_plan',
          workspaceId: canceledOwner.workspaceId,
          priceId: PLUS_PRICE,
          status: 'canceled',
        }),
      },
    })
  );
  assert.equal(canceledUpdate.status, 200);
  assert.equal(((await canceledUpdate.json()) as BillingEventResult).effectivePlan, 'free');
  const updateCalls = await withStripeFetch(
    () => {
      throw new Error('a subscription updated to canceled must not open credit-pack checkout');
    },
    async () => {
      const response = await creditCheckoutRoute(
        jsonRequest(
          'http://localhost/api/billing/credits/checkout',
          { pack: 'credits_10' },
          canceledOwner.cookie
        )
      );
      assert.equal(response.status, 409);
      assert.equal(((await response.json()) as { code: string }).code, 'plan_required');
    }
  );
  assert.equal(updateCalls.length, 0);
});

test('a repeated or concurrent credit pack event adds its credits only once', async () => {
  const owner = await newOwner('credit-pack-concurrent');
  const sessionId = 'cs_pack_concurrent';
  const event = {
    id: 'evt_pack_concurrent',
    type: 'checkout.session.completed',
    created: nextCreated(),
    livemode: false,
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        mode: 'payment',
        livemode: false,
        payment_status: 'paid',
        amount_total: CREDIT_PACKS.credits_10.priceUsd * 100,
        payment_intent: 'pi_pack_concurrent',
        client_reference_id: owner.workspaceId,
        metadata: { workspace_id: owner.workspaceId, kind: 'credits', pack: 'credits_10' },
      },
    },
  };
  const responses = await Promise.all([
    webhookRoute(signedWebhookRequest(event)),
    webhookRoute(signedWebhookRequest(event)),
  ]);
  const results: BillingEventResult[] = [];
  for (const response of responses) {
    assert.equal(response.status, 200);
    results.push((await response.json()) as BillingEventResult);
  }
  assert.deepEqual(
    results.map((result) => result.action).sort(),
    ['duplicate', 'processed'],
    'only one concurrent delivery applies the purchase'
  );
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);

  // A webhook that arrives after the return-page sync is a duplicate.
  const syncOwner = await newOwner('credit-pack-sync-then-webhook');
  const syncSession = 'cs_pack_sync_then_webhook';
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/checkout/sessions/${syncSession}`)) {
        return jsonResponse({
          id: syncSession,
          object: 'checkout.session',
          mode: 'payment',
          livemode: false,
          payment_status: 'paid',
          amount_total: 1000,
          payment_intent: 'pi_pack_sync_then_webhook',
          metadata: { workspace_id: syncOwner.workspaceId, kind: 'credits', pack: 'credits_10' },
          client_reference_id: syncOwner.workspaceId,
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await syncRoute(
        jsonRequest(
          'http://localhost/api/billing/sync',
          { sessionId: syncSession },
          syncOwner.cookie
        )
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as CheckoutSyncResult;
      assert.equal(body.synced, true);
      assert.equal(body.creditsAdded, 10);
    }
  );
  const late = await deliverCreditPack(syncOwner, 'credits_10', {
    session: syncSession,
    event: 'evt_pack_late_after_sync',
    paymentIntent: 'pi_pack_sync_then_webhook',
  });
  assert.equal(late.action, 'duplicate');
  assert.equal((await credits.readCreditBalance(syncOwner.workspaceId, false)).packCredits, 10);
});

test('credit pack webhooks add credits once, survive plan renewal and never cross Stripe modes', async () => {
  const owner = await newOwner('credit-pack-webhook');
  await deliverCheckout(owner, 'basic', {
    session: 'cs_pack_plan',
    subscription: 'sub_pack_plan',
    customer: 'cus_pack_plan',
  });
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.basic.creditsPerMonth
  );

  const first = await deliverCreditPack(owner, 'credits_50', { session: 'cs_pack_50' });
  assert.equal(first.action, 'processed');
  assert.equal(first.credits, 50);
  assert.equal(first.pack, 'credits_50');
  const fullBalance = {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 50,
    totalCredits: PLANS.basic.creditsPerMonth + 50,
  };
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), fullBalance);

  // The same event, a retried delivery and a return-page sync add nothing more.
  assert.equal(
    (await deliverCreditPack(owner, 'credits_50', { session: 'cs_pack_50' })).action,
    'duplicate'
  );
  const retry = await deliverCreditPack(owner, 'credits_50', {
    session: 'cs_pack_50',
    event: 'evt_pack_50_retry',
  });
  assert.equal(retry.action, 'duplicate');
  const syncHolder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/checkout/sessions/cs_pack_50')) {
        return jsonResponse({
          id: 'cs_pack_50',
          object: 'checkout.session',
          mode: 'payment',
          livemode: false,
          payment_status: 'paid',
          metadata: { workspace_id: owner.workspaceId, kind: 'credits', pack: 'credits_50' },
          client_reference_id: owner.workspaceId,
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      syncHolder.response = await syncRoute(
        jsonRequest('http://localhost/api/billing/sync', { sessionId: 'cs_pack_50' }, owner.cookie)
      );
    }
  );
  assert.ok(syncHolder.response);
  assert.equal(syncHolder.response.status, 200);
  const syncBody = (await syncHolder.response.json()) as CheckoutSyncResult;
  assert.equal(syncBody.synced, false);
  assert.equal(syncBody.creditsAdded, undefined);
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), fullBalance);

  // Sync alone credits a paid pack when the webhook has not arrived yet.
  const syncOwner = await newOwner('credit-pack-sync');
  const syncCalls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/checkout/sessions/cs_pack_10_sync')) {
        return jsonResponse({
          id: 'cs_pack_10_sync',
          object: 'checkout.session',
          mode: 'payment',
          livemode: false,
          payment_status: 'paid',
          payment_intent: 'pi_pack_10_sync',
          metadata: { workspace_id: syncOwner.workspaceId, kind: 'credits', pack: 'credits_10' },
          client_reference_id: syncOwner.workspaceId,
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await syncRoute(
        jsonRequest('http://localhost/api/billing/sync', { sessionId: 'cs_pack_10_sync' }, syncOwner.cookie)
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as CheckoutSyncResult;
      assert.equal(body.synced, true);
      assert.equal(body.creditsAdded, 10);
    }
  );
  assert.equal(syncCalls.length, 1);
  assert.equal((await credits.readCreditBalance(syncOwner.workspaceId, false)).packCredits, 10);
  assert.equal(
    (await credits.readCreditPackPurchaseBySession('cs_pack_10_sync'))?.paymentIntentId,
    'pi_pack_10_sync',
    'return-page sync stores the PaymentIntent for later refunds'
  );

  // Another signed-in workspace cannot claim someone else's credit session.
  const otherOwner = await newOwner('credit-pack-sync-other');
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/checkout/sessions/cs_pack_10_sync')) {
        return jsonResponse({
          id: 'cs_pack_10_sync',
          object: 'checkout.session',
          mode: 'payment',
          livemode: false,
          payment_status: 'paid',
          metadata: { workspace_id: syncOwner.workspaceId, kind: 'credits', pack: 'credits_10' },
          client_reference_id: syncOwner.workspaceId,
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await syncRoute(
        jsonRequest('http://localhost/api/billing/sync', { sessionId: 'cs_pack_10_sync' }, otherOwner.cookie)
      );
      assert.equal(response.status, 404);
    }
  );

  // An unpaid payment session adds no credits.
  const unpaid = await deliverCreditPack(owner, 'credits_10', {
    session: 'cs_pack_unpaid',
    paid: false,
  });
  assert.equal(unpaid.action, 'ignored');
  assert.equal(unpaid.reason, 'payment_not_paid');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 50);

  // A delayed payment arrives as checkout.session.async_payment_succeeded.
  const asyncOwner = await newOwner('credit-pack-async');
  const delayedStart = await deliverCreditPack(asyncOwner, 'credits_50', {
    session: 'cs_pack_async_50',
    paid: false,
  });
  assert.equal(delayedStart.action, 'ignored');
  assert.equal((await credits.readCreditBalance(asyncOwner.workspaceId, false)).packCredits, 0);
  const asyncPaid = await deliverCreditPack(asyncOwner, 'credits_50', {
    session: 'cs_pack_async_50',
    event: 'evt_pack_async_paid',
    type: 'checkout.session.async_payment_succeeded',
  });
  assert.equal(asyncPaid.action, 'processed');
  assert.equal(asyncPaid.credits, 50);
  assert.equal((await credits.readCreditBalance(asyncOwner.workspaceId, false)).packCredits, 50);

  // Spending a credit and toggling cancellation in the same period does not refill it.
  await credits.consumeBuildCredit(owner.workspaceId, false);
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.basic.creditsPerMonth - 1
  );
  const samePeriod = await webhookRoute(
    signedWebhookRequest({
      id: 'evt_pack_toggle',
      type: 'customer.subscription.updated',
      created: nextCreated(),
      data: {
        object: subscriptionObject({
          id: 'sub_pack_plan',
          customer: 'cus_pack_plan',
          workspaceId: owner.workspaceId,
          priceId: BASIC_PRICE,
          status: 'active',
          cancelAtPeriodEnd: true,
        }),
      },
    })
  );
  assert.equal(samePeriod.status, 200);
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.basic.creditsPerMonth - 1,
    'a cancellation toggle does not refill spent credits'
  );
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).packCredits,
    50,
    'pack credits survive subscription updates'
  );

  // A new billing period resets the monthly allowance and keeps pack credits.
  const renewal = await webhookRoute(
    signedWebhookRequest({
      id: 'evt_pack_renewal',
      type: 'customer.subscription.updated',
      created: nextCreated(),
      data: {
        object: subscriptionObject({
          id: 'sub_pack_plan',
          customer: 'cus_pack_plan',
          workspaceId: owner.workspaceId,
          priceId: BASIC_PRICE,
          status: 'active',
          periodEnd: 1_800_003_600 + 30 * 24 * 3600,
        }),
      },
    })
  );
  assert.equal(renewal.status, 200);
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), fullBalance);

  // A canceled subscription clears plan credits but keeps bought pack credits.
  const canceled = await webhookRoute(
    signedWebhookRequest({
      id: 'evt_pack_canceled',
      type: 'customer.subscription.deleted',
      created: nextCreated(),
      data: {
        object: subscriptionObject({
          id: 'sub_pack_plan',
          customer: 'cus_pack_plan',
          workspaceId: owner.workspaceId,
          priceId: BASIC_PRICE,
          status: 'canceled',
        }),
      },
    })
  );
  assert.equal(canceled.status, 200);
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: 0,
    packCredits: 50,
    totalCredits: 50,
  });

  // Test-mode pack credits are not spendable under a live key.
  await withEnv({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET }, async () => {
    assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, true), {
      planCredits: 0,
      packCredits: 0,
      totalCredits: 0,
    });
    const liveStatus = await billingStatusRoute(
      new Request('http://localhost/api/billing/status', { headers: { cookie: owner.cookie } })
    );
    const liveBody = (await liveStatus.json()) as BillingStatusPayload;
    assert.equal(liveBody.credits.packCredits, 0);
    assert.equal(liveBody.credits.totalCredits, 0);

    const liveBuyer = await newOwner('credit-pack-live');
    const livePack = await deliverCreditPack(liveBuyer, 'credits_10', {
      session: 'cs_pack_live',
      livemode: true,
    });
    assert.equal(livePack.action, 'processed');
    assert.deepEqual(await credits.readCreditBalance(liveBuyer.workspaceId, true), {
      planCredits: 0,
      packCredits: 10,
      totalCredits: 10,
    });
    assert.deepEqual(await credits.readCreditBalance(liveBuyer.workspaceId, false), {
      planCredits: 0,
      packCredits: 0,
      totalCredits: 0,
    });
    const liveKeyStatus = await billingStatusRoute(
      new Request('http://localhost/api/billing/status', { headers: { cookie: liveBuyer.cookie } })
    );
    const liveKeyBody = (await liveKeyStatus.json()) as BillingStatusPayload;
    assert.equal(liveKeyBody.credits.packCredits, 10);
  });

  // Under a test key, a live-mode pack event is ignored and never grants credits.
  const wrongMode = await deliverCreditPack(owner, 'credits_10', {
    session: 'cs_pack_wrong_mode',
    livemode: true,
  });
  assert.equal(wrongMode.action, 'ignored');
  assert.equal(wrongMode.reason, 'mode_mismatch');

  // The live site with a test key ignores a test-mode credit pack webhook.
  const blocked = await webhookRoute(
    signedWebhookRequest(
      {
        id: 'evt_pack_live_blocked',
        type: 'checkout.session.completed',
        created: nextCreated(),
        data: {
          object: {
            id: 'cs_pack_live_blocked',
            object: 'checkout.session',
            mode: 'payment',
            livemode: false,
            payment_status: 'paid',
            client_reference_id: owner.workspaceId,
            metadata: { workspace_id: owner.workspaceId, kind: 'credits', pack: 'credits_10' },
          },
        },
      },
      { url: `${LIVE_SITE}/api/billing/webhook` }
    )
  );
  assert.equal(blocked.status, 200);
  const blockedBody = (await blocked.json()) as BillingEventResult;
  assert.equal(blockedBody.action, 'ignored');
  assert.equal(blockedBody.reason, 'test_mode_blocked');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 50);
});

test('local test-mode Checkout returns to the local app instead of the production APP_URL', async () => {
  const testConfig = billing.billingConfig({ STRIPE_SECRET_KEY: STRIPE_SECRET });
  const liveConfig = billing.billingConfig({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET });
  const productionEnv = { APP_URL: LIVE_SITE };

  assert.equal(
    billing.resolveBillingOrigin(
      new Request('http://localhost:3000/api/billing/checkout', { method: 'POST' }),
      productionEnv,
      testConfig
    ),
    'http://localhost:3000',
    'a local request returns to localhost even when APP_URL is production'
  );
  // Next dev behind a preview proxy reports 0.0.0.0 in request.url. The
  // browser-facing host and scheme come from the request headers.
  assert.equal(
    billing.resolveBillingOrigin(
      new Request('http://0.0.0.0:3000/api/billing/checkout', {
        method: 'POST',
        headers: {
          host: 'pv-local.freebuff.site',
          origin: 'https://pv-local.freebuff.site',
        },
      }),
      productionEnv,
      testConfig
    ),
    'https://pv-local.freebuff.site'
  );
  assert.equal(
    billing.resolveBillingOrigin(
      new Request('http://0.0.0.0:3000/api/billing/checkout', {
        method: 'POST',
        headers: {
          host: 'pv-local.freebuff.site',
          'x-forwarded-proto': 'https',
        },
      }),
      productionEnv,
      testConfig
    ),
    'https://pv-local.freebuff.site'
  );
  assert.equal(
    billing.resolveBillingOrigin(
      new Request('http://0.0.0.0:3000/api/billing/checkout', { method: 'POST' }),
      productionEnv,
      testConfig
    ),
    'http://localhost:3000'
  );
  assert.equal(
    billing.resolveBillingOrigin(
      new Request('http://localhost:3000/api/billing/checkout', { method: 'POST' }),
      productionEnv,
      liveConfig
    ),
    LIVE_SITE,
    'a live key keeps returning to the configured public origin'
  );

  // The production APP_URL from wrangler.jsonc arrives in the Cloudflare
  // context during next dev. Local test-mode Checkout links still use the
  // preview origin the browser is using.
  const contextSymbol = Symbol.for('__cloudflare-context__');
  const scope = globalThis as Record<symbol, unknown>;
  const previous = scope[contextSymbol];
  scope[contextSymbol] = { env: { APP_URL: LIVE_SITE }, cf: {}, ctx: {} };
  try {
    const owner = await newOwner('checkout-local-origin');
    const calls = await withStripeFetch(
      (call) => {
        if (call.method === 'GET' && call.url.endsWith(`/prices/${BASIC_PRICE}`)) {
          return jsonResponse(PRICE_FIXTURES[BASIC_PRICE]);
        }
        if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
          return jsonResponse({
            id: 'cs_local_origin',
            url: 'https://checkout.stripe.test/c/cs_local_origin',
          });
        }
        throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
      },
      async () => {
        const response = await checkoutRoute(
          new Request('http://0.0.0.0:3000/api/billing/checkout', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              cookie: owner.cookie,
              host: 'pv-local.freebuff.site',
              origin: 'https://pv-local.freebuff.site',
              'x-forwarded-proto': 'https',
            },
            body: JSON.stringify({ plan: 'basic' }),
          })
        );
        assert.equal(response.status, 200);
      }
    );
    assert.equal(calls.length, 2);
    const planParams = new URLSearchParams(calls[1].body);
    assert.equal(
      planParams.get('success_url'),
      'https://pv-local.freebuff.site/?tab=account&billing=success&session_id={CHECKOUT_SESSION_ID}'
    );
    assert.equal(
      planParams.get('cancel_url'),
      'https://pv-local.freebuff.site/?tab=account&billing=cancelled'
    );

    await deliverCheckout(owner, 'basic', {
      session: 'cs_local_origin_plan',
      subscription: 'sub_local_origin_plan',
      customer: 'cus_local_origin_plan',
    });
    const packCalls = await withStripeFetch(
      (call) => {
        if (call.method === 'GET' && call.url.endsWith(`/prices/${CREDITS_10_PRICE}`)) {
          return jsonResponse(PRICE_FIXTURES[CREDITS_10_PRICE]);
        }
        if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
          return jsonResponse({
            id: 'cs_local_pack',
            url: 'https://checkout.stripe.test/c/cs_local_pack',
          });
        }
        throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
      },
      async () => {
        const response = await creditCheckoutRoute(
          new Request('http://0.0.0.0:3000/api/billing/credits/checkout', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              cookie: owner.cookie,
              host: 'pv-local.freebuff.site',
              origin: 'https://pv-local.freebuff.site',
              'x-forwarded-proto': 'https',
            },
            body: JSON.stringify({ pack: 'credits_10' }),
          })
        );
        assert.equal(response.status, 200);
      }
    );
    assert.equal(packCalls.length, 2);
    const packParams = new URLSearchParams(packCalls[1].body);
    assert.equal(
      packParams.get('success_url'),
      'https://pv-local.freebuff.site/?tab=account&billing=credits_success&session_id={CHECKOUT_SESSION_ID}'
    );
    assert.equal(
      packParams.get('cancel_url'),
      'https://pv-local.freebuff.site/?tab=account&billing=cancelled'
    );

    const portalCalls = await withStripeFetch(
      (call) => {
        if (call.method === 'POST' && call.url.endsWith('/billing_portal/sessions')) {
          return jsonResponse({ id: 'bps_local_origin', url: 'https://billing.stripe.test/p/local' });
        }
        throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
      },
      async () => {
        const response = await portalRoute(
          new Request('http://0.0.0.0:3000/api/billing/portal', {
            method: 'POST',
            headers: {
              cookie: owner.cookie,
              host: 'pv-local.freebuff.site',
              origin: 'https://pv-local.freebuff.site',
              'x-forwarded-proto': 'https',
            },
          })
        );
        assert.equal(response.status, 200);
      }
    );
    assert.equal(portalCalls.length, 1);
    assert.equal(
      new URLSearchParams(portalCalls[0].body).get('return_url'),
      'https://pv-local.freebuff.site/?tab=account&billing=portal'
    );
  } finally {
    if (previous === undefined) delete scope[contextSymbol];
    else scope[contextSymbol] = previous;
  }
});

test('refunded credit packs lose their credits once and partial refunds revoke a share', async () => {
  assert.equal(credits.creditsForReversedAmount(10, 1000, 0), 0);
  assert.equal(credits.creditsForReversedAmount(10, 1000, 500), 5);
  assert.equal(
    credits.creditsForReversedAmount(10, 1000, 1),
    1,
    'a partial reversal revokes at least one credit'
  );
  assert.equal(credits.creditsForReversedAmount(10, 1000, 1000), 10);
  assert.equal(credits.creditsForReversedAmount(10, 1000, 1200), 10);

  const owner = await newOwner('credit-pack-refund');
  await deliverCheckout(owner, 'basic', {
    session: 'cs_refund_plan',
    subscription: 'sub_refund_plan',
    customer: 'cus_refund_plan',
  });
  await deliverCreditPack(owner, 'credits_50', {
    session: 'cs_refund_50',
    paymentIntent: 'pi_refund_50',
  });
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 50);

  const refunded = await deliverChargeRefund({
    event: 'evt_refund_50_full',
    charge: 'ch_refund_50',
    paymentIntent: 'pi_refund_50',
    amount: 5000,
    amountRefunded: 5000,
  });
  assert.equal(refunded.action, 'processed');
  assert.equal(refunded.revokedCredits, 50);
  assert.equal(refunded.pack, 'credits_50');
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 0,
    totalCredits: PLANS.basic.creditsPerMonth,
  });
  const duplicate = await deliverChargeRefund({
    event: 'evt_refund_50_full',
    paymentIntent: 'pi_refund_50',
    amount: 5000,
    amountRefunded: 5000,
  });
  assert.equal(duplicate.action, 'duplicate');
  const again = await deliverChargeRefund({
    event: 'evt_refund_50_again',
    paymentIntent: 'pi_refund_50',
    amount: 5000,
    amountRefunded: 5000,
  });
  assert.equal(again.action, 'ignored');
  assert.equal(again.reason, 'already_revoked');
  const wrongMode = await deliverChargeRefund({
    event: 'evt_refund_50_wrong_mode',
    paymentIntent: 'pi_refund_50',
    amount: 5000,
    amountRefunded: 5000,
    livemode: true,
  });
  assert.equal(wrongMode.action, 'ignored');
  assert.equal(wrongMode.reason, 'mode_mismatch');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);

  // Partial refunds accumulate using the cumulative amount_refunded.
  const partialOwner = await newOwner('credit-pack-partial-refund');
  await deliverCheckout(partialOwner, 'basic', {
    session: 'cs_partial_plan',
    subscription: 'sub_partial_plan',
    customer: 'cus_partial_plan',
  });
  await deliverCreditPack(partialOwner, 'credits_10', {
    session: 'cs_refund_10',
    paymentIntent: 'pi_refund_10',
  });
  const half = await deliverChargeRefund({
    event: 'evt_refund_10_half',
    paymentIntent: 'pi_refund_10',
    amount: 1000,
    amountRefunded: 500,
    refunded: false,
  });
  assert.equal(half.action, 'processed');
  assert.equal(half.revokedCredits, 5);
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 5);
  const more = await deliverChargeRefund({
    event: 'evt_refund_10_more',
    paymentIntent: 'pi_refund_10',
    amount: 1000,
    amountRefunded: 800,
    refunded: false,
  });
  assert.equal(more.action, 'processed');
  assert.equal(more.revokedCredits, 3);
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 2);
  const all = await deliverChargeRefund({
    event: 'evt_refund_10_all',
    paymentIntent: 'pi_refund_10',
    amount: 1000,
    amountRefunded: 1000,
    refunded: true,
  });
  assert.equal(all.action, 'processed');
  assert.equal(all.revokedCredits, 2);
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 0);
  const stale = await deliverChargeRefund({
    event: 'evt_refund_10_stale',
    paymentIntent: 'pi_refund_10',
    amount: 1000,
    amountRefunded: 600,
    refunded: false,
  });
  assert.equal(stale.action, 'ignored');
  assert.equal(stale.reason, 'already_revoked');

  // Spent pack credits cannot push the balance below zero.
  const spentOwner = await newOwner('credit-pack-refund-spent');
  await deliverCheckout(spentOwner, 'basic', {
    session: 'cs_spent_plan',
    subscription: 'sub_spent_plan',
    customer: 'cus_spent_plan',
  });
  await deliverCreditPack(spentOwner, 'credits_10', {
    session: 'cs_refund_spent',
    paymentIntent: 'pi_refund_spent',
  });
  const remainingPackCredits = 5;
  for (let i = 0; i < PLANS.basic.creditsPerMonth + 5; i += 1) {
    await credits.consumeBuildCredit(spentOwner.workspaceId, false);
  }
  assert.deepEqual(await credits.readCreditBalance(spentOwner.workspaceId, false), {
    planCredits: 0,
    packCredits: remainingPackCredits,
    totalCredits: remainingPackCredits,
  });
  const spentRefund = await deliverChargeRefund({
    event: 'evt_refund_spent',
    paymentIntent: 'pi_refund_spent',
    amount: 1000,
    amountRefunded: 1000,
  });
  assert.equal(spentRefund.action, 'processed');
  assert.equal(
    spentRefund.revokedCredits,
    remainingPackCredits,
    `only the ${remainingPackCredits} credits still in the balance are removed`
  );
  assert.deepEqual(await credits.readCreditBalance(spentOwner.workspaceId, false), {
    planCredits: 0,
    packCredits: 0,
    totalCredits: 0,
  });
});

test('disputed credit packs lose their credits, including when the charge must be read first', async () => {
  const owner = await newOwner('credit-pack-dispute');
  await deliverCheckout(owner, 'basic', {
    session: 'cs_dispute_plan',
    subscription: 'sub_dispute_plan',
    customer: 'cus_dispute_plan',
  });
  await deliverCreditPack(owner, 'credits_50', {
    session: 'cs_dispute_50',
    paymentIntent: 'pi_dispute_50',
  });
  let chargeLookups = 0;
  const disputed = await deliverDisputeEvent(
    {
      event: 'evt_dispute_50_created',
      dispute: 'dp_50',
      charge: 'ch_dispute_50',
      amount: 5000,
    },
    (call) => {
      if (
        call.method === 'GET' &&
        call.url === 'https://api.stripe.com/v1/charges/ch_dispute_50'
      ) {
        chargeLookups += 1;
        return jsonResponse({
          id: 'ch_dispute_50',
          object: 'charge',
          amount: 5000,
          payment_intent: 'pi_dispute_50',
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(chargeLookups, 1);
  assert.equal(disputed.action, 'processed');
  assert.equal(disputed.revokedCredits, 50);
  assert.equal(disputed.pack, 'credits_50');
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 0,
    totalCredits: PLANS.basic.creditsPerMonth,
  });
  const duplicate = await deliverDisputeEvent({
    event: 'evt_dispute_50_created',
    dispute: 'dp_50',
    paymentIntent: 'pi_dispute_50',
    amount: 5000,
  });
  assert.equal(duplicate.action, 'duplicate');
  const second = await deliverDisputeEvent({
    event: 'evt_dispute_50_second',
    dispute: 'dp_50_b',
    paymentIntent: 'pi_dispute_50',
    amount: 5000,
  });
  assert.equal(second.action, 'ignored');
  assert.equal(second.reason, 'already_revoked');

  const directOwner = await newOwner('credit-pack-dispute-direct');
  await deliverCheckout(directOwner, 'basic', {
    session: 'cs_dispute_direct_plan',
    subscription: 'sub_dispute_direct_plan',
    customer: 'cus_dispute_direct_plan',
  });
  await deliverCreditPack(directOwner, 'credits_10', {
    session: 'cs_dispute_10',
    paymentIntent: 'pi_dispute_10',
  });
  const direct = await deliverDisputeEvent({
    event: 'evt_dispute_10_created',
    paymentIntent: 'pi_dispute_10',
    amount: 1000,
    charge: { id: 'ch_dispute_10', object: 'charge', payment_intent: 'pi_dispute_10' },
  });
  assert.equal(direct.action, 'processed');
  assert.equal(direct.revokedCredits, 10);
  assert.equal((await credits.readCreditBalance(directOwner.workspaceId, false)).packCredits, 0);
});

test('live credit packs refund and dispute only in live mode under a live key', async () => {
  const owner = await newOwner('credit-pack-live-reversal');
  await withEnv({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET }, async () => {
    const purchase = await deliverCreditPack(owner, 'credits_10', {
      session: 'cs_pack_live_reversal',
      paymentIntent: 'pi_pack_live_reversal',
      livemode: true,
    });
    assert.equal(purchase.action, 'processed');
    assert.equal((await credits.readCreditBalance(owner.workspaceId, true)).packCredits, 10);
    assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);

    const refund = await deliverChargeRefund({
      event: 'evt_refund_live_reversal',
      paymentIntent: 'pi_pack_live_reversal',
      amount: 1000,
      amountRefunded: 500,
      refunded: false,
      livemode: true,
    });
    assert.equal(refund.action, 'processed');
    assert.equal(refund.revokedCredits, 5);
    assert.equal((await credits.readCreditBalance(owner.workspaceId, true)).packCredits, 5);

    const disputed = await deliverDisputeEvent({
      event: 'evt_dispute_live_reversal',
      dispute: 'dp_live_reversal',
      paymentIntent: 'pi_pack_live_reversal',
      amount: 500,
      status: 'needs_response',
      livemode: true,
      created: nextCreated(),
    });
    assert.equal(disputed.action, 'processed');
    assert.equal(disputed.revokedCredits, 5);
    assert.equal((await credits.readCreditBalance(owner.workspaceId, true)).packCredits, 0);

    const won = await deliverDisputeEvent({
      event: 'evt_dispute_live_reversal_won',
      type: 'charge.dispute.closed',
      dispute: 'dp_live_reversal',
      paymentIntent: 'pi_pack_live_reversal',
      amount: 500,
      status: 'won',
      livemode: true,
      created: nextCreated(),
    });
    assert.equal(won.action, 'processed');
    assert.equal(won.restoredCredits, 5);
    assert.equal((await credits.readCreditBalance(owner.workspaceId, true)).packCredits, 5);
    assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);
  });
});

test('inquiries keep credits, disputes revoke in proportion, and won or reinstated disputes restore them', async () => {
  const owner = await newOwner('credit-pack-dispute-lifecycle');
  await deliverCheckout(owner, 'basic', {
    session: 'cs_dispute_lifecycle_plan',
    subscription: 'sub_dispute_lifecycle_plan',
    customer: 'cus_dispute_lifecycle_plan',
  });
  await deliverCreditPack(owner, 'credits_10', {
    session: 'cs_dispute_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
  });

  // An inquiry warning is not a chargeback: no funds are withheld yet.
  const inquiry = await deliverDisputeEvent({
    event: 'evt_dispute_inquiry',
    type: 'charge.dispute.created',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'warning_needs_response',
    created: nextCreated(),
  });
  assert.equal(inquiry.action, 'ignored');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);

  // Escalation to a real dispute holds the pack credits.
  const escalatedAt = nextCreated();
  const escalated = await deliverDisputeEvent({
    event: 'evt_dispute_escalated',
    type: 'charge.dispute.updated',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'needs_response',
    created: escalatedAt,
  });
  assert.equal(escalated.action, 'processed');
  assert.equal(escalated.revokedCredits, 10);
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);

  // A late event that predates the escalation cannot change the dispute.
  const stale = await deliverDisputeEvent({
    event: 'evt_dispute_inquiry_stale',
    type: 'charge.dispute.created',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'warning_needs_response',
    created: escalatedAt - 5,
  });
  assert.equal(stale.action, 'ignored');
  assert.equal(stale.reason, 'stale_event');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);

  // The bank decides for the seller: the withheld credits come back.
  const won = await deliverDisputeEvent({
    event: 'evt_dispute_won',
    type: 'charge.dispute.closed',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'won',
    created: nextCreated(),
  });
  assert.equal(won.action, 'processed');
  assert.equal(won.restoredCredits, 10);
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 10,
    totalCredits: PLANS.basic.creditsPerMonth + 10,
  });

  // A late open-status event after closing cannot revoke the credits again.
  const staleAfterClose = await deliverDisputeEvent({
    event: 'evt_dispute_stale_after_close',
    type: 'charge.dispute.updated',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'needs_response',
    created: nextCreated() + 100,
  });
  assert.equal(staleAfterClose.action, 'ignored');
  assert.equal(staleAfterClose.reason, 'stale_event');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);
  // A contradictory closed event after the win cannot revoke the credits again.
  const lostAfterWon = await deliverDisputeEvent({
    event: 'evt_dispute_lost_after_won',
    type: 'charge.dispute.closed',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'lost',
    created: nextCreated() + 200,
  });
  assert.equal(lostAfterWon.action, 'ignored');
  assert.equal(lostAfterWon.reason, 'stale_event');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);
  const duplicate = await deliverDisputeEvent({
    event: 'evt_dispute_won',
    dispute: 'dp_lifecycle',
    paymentIntent: 'pi_dispute_lifecycle',
    amount: 1000,
    status: 'won',
  });
  assert.equal(duplicate.action, 'duplicate');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);

  // A partial dispute holds only its share; a lost dispute keeps it revoked.
  const partialOwner = await newOwner('credit-pack-dispute-partial');
  await deliverCheckout(partialOwner, 'basic', {
    session: 'cs_dispute_partial_plan',
    subscription: 'sub_dispute_partial_plan',
    customer: 'cus_dispute_partial_plan',
  });
  await deliverCreditPack(partialOwner, 'credits_10', {
    session: 'cs_dispute_partial',
    paymentIntent: 'pi_dispute_partial',
  });
  const partial = await deliverDisputeEvent({
    event: 'evt_dispute_partial_created',
    dispute: 'dp_partial',
    paymentIntent: 'pi_dispute_partial',
    amount: 400,
    status: 'needs_response',
    created: nextCreated(),
  });
  assert.equal(partial.action, 'processed');
  assert.equal(partial.revokedCredits, 4);
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 6);
  const lost = await deliverDisputeEvent({
    event: 'evt_dispute_partial_lost',
    type: 'charge.dispute.closed',
    dispute: 'dp_partial',
    paymentIntent: 'pi_dispute_partial',
    amount: 400,
    status: 'lost',
    created: nextCreated(),
  });
  assert.equal(lost.action, 'ignored');
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 6);
  // A contradictory win after the loss cannot restore the credits.
  const wonAfterLost = await deliverDisputeEvent({
    event: 'evt_dispute_partial_won_after_lost',
    type: 'charge.dispute.closed',
    dispute: 'dp_partial',
    paymentIntent: 'pi_dispute_partial',
    amount: 400,
    status: 'won',
    created: nextCreated(),
  });
  assert.equal(wonAfterLost.action, 'ignored');
  assert.equal(wonAfterLost.reason, 'stale_event');
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 6);
  // Reinstated funds are the one change a closed dispute still accepts.
  const reinstatedAfterLoss = await deliverDisputeEvent({
    event: 'evt_dispute_partial_reinstated_after_loss',
    type: 'charge.dispute.funds_reinstated',
    dispute: 'dp_partial',
    paymentIntent: 'pi_dispute_partial',
    amount: 400,
    status: 'won',
    created: nextCreated(),
  });
  assert.equal(reinstatedAfterLoss.action, 'processed');
  assert.equal(reinstatedAfterLoss.restoredCredits, 4);
  assert.equal((await credits.readCreditBalance(partialOwner.workspaceId, false)).packCredits, 10);

  // A refund and an open dispute on the same purchase stack, then a won
  // dispute restores only the disputed share; the refund stays revoked.
  const mixedOwner = await newOwner('credit-pack-refund-dispute');
  await deliverCheckout(mixedOwner, 'basic', {
    session: 'cs_mixed_plan',
    subscription: 'sub_mixed_plan',
    customer: 'cus_mixed_plan',
  });
  await deliverCreditPack(mixedOwner, 'credits_10', {
    session: 'cs_mixed',
    paymentIntent: 'pi_mixed',
  });
  const halfRefund = await deliverChargeRefund({
    event: 'evt_mixed_refund',
    paymentIntent: 'pi_mixed',
    amount: 1000,
    amountRefunded: 500,
    refunded: false,
  });
  assert.equal(halfRefund.revokedCredits, 5);
  assert.equal((await credits.readCreditBalance(mixedOwner.workspaceId, false)).packCredits, 5);
  const mixedDispute = await deliverDisputeEvent({
    event: 'evt_mixed_dispute',
    dispute: 'dp_mixed',
    paymentIntent: 'pi_mixed',
    amount: 500,
    status: 'needs_response',
    created: nextCreated(),
  });
  assert.equal(mixedDispute.revokedCredits, 5);
  assert.equal((await credits.readCreditBalance(mixedOwner.workspaceId, false)).packCredits, 0);
  const mixedWon = await deliverDisputeEvent({
    event: 'evt_mixed_dispute_won',
    type: 'charge.dispute.closed',
    dispute: 'dp_mixed',
    paymentIntent: 'pi_mixed',
    amount: 500,
    status: 'won',
    created: nextCreated(),
  });
  assert.equal(mixedWon.restoredCredits, 5);
  assert.equal((await credits.readCreditBalance(mixedOwner.workspaceId, false)).packCredits, 5);

  // Spending pack credits before a dispute limits what can be restored.
  const spentOwner = await newOwner('credit-pack-dispute-spent');
  await deliverCheckout(spentOwner, 'basic', {
    session: 'cs_dispute_spent_plan',
    subscription: 'sub_dispute_spent_plan',
    customer: 'cus_dispute_spent_plan',
  });
  await deliverCreditPack(spentOwner, 'credits_10', {
    session: 'cs_dispute_spent',
    paymentIntent: 'pi_dispute_spent',
  });
  const remainingPackCredits = 4;
  for (let i = 0; i < PLANS.basic.creditsPerMonth + 6; i += 1) {
    await credits.consumeBuildCredit(spentOwner.workspaceId, false);
  }
  assert.deepEqual(await credits.readCreditBalance(spentOwner.workspaceId, false), {
    planCredits: 0,
    packCredits: remainingPackCredits,
    totalCredits: remainingPackCredits,
  });
  const spentDispute = await deliverDisputeEvent({
    event: 'evt_dispute_spent_created',
    dispute: 'dp_spent',
    paymentIntent: 'pi_dispute_spent',
    amount: 1000,
    status: 'needs_response',
    created: nextCreated(),
  });
  assert.equal(spentDispute.revokedCredits, remainingPackCredits);
  assert.equal((await credits.readCreditBalance(spentOwner.workspaceId, false)).packCredits, 0);
  const spentWon = await deliverDisputeEvent({
    event: 'evt_dispute_spent_reinstated',
    type: 'charge.dispute.funds_reinstated',
    dispute: 'dp_spent',
    paymentIntent: 'pi_dispute_spent',
    amount: 1000,
    status: 'won',
    created: nextCreated(),
  });
  assert.equal(spentWon.action, 'processed');
  assert.equal(spentWon.restoredCredits, remainingPackCredits);
  assert.equal(
    (await credits.readCreditBalance(spentOwner.workspaceId, false)).packCredits,
    remainingPackCredits
  );
});

test('a won dispute before fulfillment is remembered and a stale open event cannot revoke credits', async () => {
  const owner = await newOwner('credit-pack-dispute-early-won');
  const earlyCreated = nextCreated();
  let sessionLookups = 0;
  const early = await deliverDisputeEvent(
    {
      event: 'evt_dispute_early_won',
      type: 'charge.dispute.closed',
      dispute: 'dp_early_won',
      paymentIntent: 'pi_early_won',
      amount: 1000,
      status: 'won',
      created: earlyCreated,
    },
    (call) => {
      if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/checkout/sessions?')) {
        sessionLookups += 1;
        return jsonResponse({
          data: [
            {
              id: 'cs_early_won',
              object: 'checkout.session',
              mode: 'payment',
              livemode: false,
              payment_status: 'paid',
              payment_intent: 'pi_early_won',
              client_reference_id: owner.workspaceId,
              metadata: {
                workspace_id: owner.workspaceId,
                kind: 'credits',
                pack: 'credits_10',
              },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(sessionLookups, 1);
  assert.equal(early.action, 'processed');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);
  const purchase = await credits.readCreditPackPurchaseBySession('cs_early_won');
  assert.equal(purchase?.revokedCredits, 0);
  assert.equal(purchase?.paymentIntentId, 'pi_early_won');

  const stale = await deliverDisputeEvent({
    event: 'evt_dispute_early_won_stale_open',
    type: 'charge.dispute.created',
    dispute: 'dp_early_won',
    paymentIntent: 'pi_early_won',
    amount: 1000,
    status: 'needs_response',
    created: earlyCreated - 5,
  });
  assert.equal(stale.action, 'ignored');
  assert.equal(stale.reason, 'stale_event');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);
  assert.equal((await credits.readCreditPackPurchaseBySession('cs_early_won'))?.revokedCredits, 0);
});

test('an open dispute before fulfillment revokes pack credits and a late checkout cannot re-add them', async () => {
  const owner = await newOwner('credit-pack-dispute-early-open');
  let sessionLookups = 0;
  const disputed = await deliverDisputeEvent(
    {
      event: 'evt_dispute_early_open',
      dispute: 'dp_early_open',
      paymentIntent: 'pi_early_open',
      amount: 1000,
      status: 'needs_response',
      created: nextCreated(),
    },
    (call) => {
      if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/checkout/sessions?')) {
        sessionLookups += 1;
        return jsonResponse({
          data: [
            {
              id: 'cs_early_open',
              object: 'checkout.session',
              mode: 'payment',
              livemode: false,
              payment_status: 'paid',
              payment_intent: 'pi_early_open',
              amount_total: 1000,
              client_reference_id: owner.workspaceId,
              metadata: {
                workspace_id: owner.workspaceId,
                kind: 'credits',
                pack: 'credits_10',
              },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(sessionLookups, 1);
  assert.equal(disputed.action, 'processed');
  assert.equal(disputed.revokedCredits, 10);
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);
  const earlyPurchase = await credits.readCreditPackPurchaseBySession('cs_early_open');
  assert.equal(earlyPurchase?.revokedCredits, 10);

  const late = await deliverCreditPack(owner, 'credits_10', {
    session: 'cs_early_open',
    event: 'evt_checkout_early_open_late',
    paymentIntent: 'pi_early_open',
  });
  assert.equal(late.action, 'duplicate');
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 0);

  const won = await deliverDisputeEvent({
    event: 'evt_dispute_early_open_won',
    type: 'charge.dispute.closed',
    dispute: 'dp_early_open',
    paymentIntent: 'pi_early_open',
    amount: 1000,
    status: 'won',
    created: nextCreated(),
  });
  assert.equal(won.action, 'processed');
  assert.equal(won.restoredCredits, 10);
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).packCredits, 10);
});

test('refunds match older purchases and refunds that arrive before fulfillment by Stripe session lookup', async () => {
  const earlyOwner = await newOwner('credit-pack-refund-early');
  let earlyLookups = 0;
  const early = await deliverChargeRefund(
    { event: 'evt_refund_early', paymentIntent: 'pi_early_10', amount: 1000, amountRefunded: 1000 },
    (call) => {
      if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/checkout/sessions?')) {
        earlyLookups += 1;
        const url = new URL(call.url);
        assert.equal(url.searchParams.get('payment_intent'), 'pi_early_10');
        return jsonResponse({
          data: [
            {
              id: 'cs_early_10',
              object: 'checkout.session',
              mode: 'payment',
              livemode: false,
              payment_status: 'paid',
              payment_intent: 'pi_early_10',
              client_reference_id: earlyOwner.workspaceId,
              metadata: {
                workspace_id: earlyOwner.workspaceId,
                kind: 'credits',
                pack: 'credits_10',
              },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(earlyLookups, 1);
  assert.equal(early.action, 'processed');
  assert.equal(early.revokedCredits, 10);
  assert.equal((await credits.readCreditBalance(earlyOwner.workspaceId, false)).packCredits, 0);
  const earlyPurchase = await credits.readCreditPackPurchaseBySession('cs_early_10');
  assert.equal(earlyPurchase?.revokedCredits, 10);
  assert.equal(earlyPurchase?.paymentIntentId, 'pi_early_10');
  const late = await deliverCreditPack(earlyOwner, 'credits_10', {
    session: 'cs_early_10',
    event: 'evt_checkout_early_late',
    paymentIntent: 'pi_early_10',
  });
  assert.equal(late.action, 'duplicate');
  assert.equal((await credits.readCreditBalance(earlyOwner.workspaceId, false)).packCredits, 0);

  // A partial refund before fulfillment leaves only the unreversed credits.
  const partialEarlyOwner = await newOwner('credit-pack-refund-early-partial');
  const partialEarly = await deliverChargeRefund(
    {
      event: 'evt_refund_early_partial',
      paymentIntent: 'pi_early_partial',
      amount: 1000,
      amountRefunded: 500,
      refunded: false,
    },
    (call) => {
      if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/checkout/sessions?')) {
        return jsonResponse({
          data: [
            {
              id: 'cs_early_partial',
              object: 'checkout.session',
              mode: 'payment',
              livemode: false,
              payment_status: 'paid',
              payment_intent: 'pi_early_partial',
              client_reference_id: partialEarlyOwner.workspaceId,
              metadata: {
                workspace_id: partialEarlyOwner.workspaceId,
                kind: 'credits',
                pack: 'credits_10',
              },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(partialEarly.action, 'processed');
  assert.equal(partialEarly.revokedCredits, 5);
  assert.equal((await credits.readCreditBalance(partialEarlyOwner.workspaceId, false)).packCredits, 5);
  const partialLate = await deliverCreditPack(partialEarlyOwner, 'credits_10', {
    session: 'cs_early_partial',
    event: 'evt_checkout_early_partial_late',
    paymentIntent: 'pi_early_partial',
  });
  assert.equal(partialLate.action, 'duplicate');
  assert.equal((await credits.readCreditBalance(partialEarlyOwner.workspaceId, false)).packCredits, 5);

  // Older purchase rows have no PaymentIntent id stored yet.
  const legacyOwner = await newOwner('credit-pack-legacy-refund');
  await deliverCheckout(legacyOwner, 'basic', {
    session: 'cs_legacy_plan',
    subscription: 'sub_legacy_plan',
    customer: 'cus_legacy_plan',
  });
  await deliverCreditPack(legacyOwner, 'credits_50', { session: 'cs_legacy_50' });
  assert.equal(
    (await credits.readCreditPackPurchaseBySession('cs_legacy_50'))?.paymentIntentId,
    null
  );
  let legacyLookups = 0;
  const legacy = await deliverChargeRefund(
    {
      event: 'evt_refund_legacy',
      paymentIntent: 'pi_legacy_50',
      amount: 5000,
      amountRefunded: 5000,
    },
    (call) => {
      if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/checkout/sessions?')) {
        legacyLookups += 1;
        return jsonResponse({
          data: [
            {
              id: 'cs_legacy_50',
              object: 'checkout.session',
              mode: 'payment',
              livemode: false,
              payment_status: 'paid',
              payment_intent: 'pi_legacy_50',
              client_reference_id: legacyOwner.workspaceId,
              metadata: {
                workspace_id: legacyOwner.workspaceId,
                kind: 'credits',
                pack: 'credits_50',
              },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(legacyLookups, 1);
  assert.equal(legacy.action, 'processed');
  assert.equal(legacy.revokedCredits, 50);
  assert.equal(
    (await credits.readCreditPackPurchaseBySession('cs_legacy_50'))?.paymentIntentId,
    'pi_legacy_50'
  );
  assert.equal((await credits.readCreditBalance(legacyOwner.workspaceId, false)).packCredits, 0);
  const legacyAgain = await deliverChargeRefund({
    event: 'evt_refund_legacy_again',
    paymentIntent: 'pi_legacy_50',
    amount: 5000,
    amountRefunded: 5000,
  });
  assert.equal(legacyAgain.action, 'ignored');
  assert.equal(legacyAgain.reason, 'already_revoked');

  // A refund for a subscription payment is not a credit pack.
  const subscriptionRefund = await deliverChargeRefund(
    {
      event: 'evt_refund_subscription',
      paymentIntent: 'pi_subscription_payment',
      amount: 500,
      amountRefunded: 500,
    },
    (call) => {
      if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/checkout/sessions?')) {
        return jsonResponse({
          data: [
            {
              id: 'cs_subscription_payment',
              object: 'checkout.session',
              mode: 'subscription',
              livemode: false,
              payment_status: 'paid',
              payment_intent: 'pi_subscription_payment',
              client_reference_id: legacyOwner.workspaceId,
              metadata: { workspace_id: legacyOwner.workspaceId, plan: 'basic' },
            },
          ],
        });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    }
  );
  assert.equal(subscriptionRefund.action, 'ignored');
  assert.equal(subscriptionRefund.reason, 'not_credit_pack');
  assert.equal(await billing.getEffectivePlan(legacyOwner.workspaceId), 'basic');
});

test('POST /api/build needs a paid plan, spends credits and accepts a credit pack', { timeout: 60_000 }, async () => {
  // A full-stack project has no deterministic fallback, so use a template
  // project here: this test covers plans and credits, not model generation.
  const body = {
    name: 'Billing Quota Portal',
    prompt: 'Build an order management portal with a PostgreSQL schema and items API.',
    projectType: 'marketing-website',
    profile: 'quick',
    concurrencyLimit: 6,
  };

  const unplanned = await newOwner('build-quota-none');
  const blocked = await buildRoute(
    jsonRequest('http://localhost/api/build', body, unplanned.cookie)
  );
  assert.equal(blocked.status, 402, 'a workspace with no plan cannot build');
  const blockedBody = (await blocked.json()) as {
    error?: { code?: string; message?: string };
  };
  assert.equal(blockedBody.error?.code, 'plan_required');
  assert.match(blockedBody.error?.message ?? '', /no active plan/i);
  assert.equal(await billing.getEffectivePlan(unplanned.workspaceId), 'free');

  const owner = await newOwner('build-quota-paid');
  await deliverCheckout(owner, 'basic', {
    session: 'cs_build_quota',
    subscription: 'sub_build_quota',
    customer: 'cus_build_quota',
  });
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.basic.creditsPerMonth
  );
  for (let index = 0; index < PLANS.basic.creditsPerMonth; index += 1) {
    const response = await buildRoute(
      jsonRequest('http://localhost/api/build', body, owner.cookie)
    );
    assert.equal(
      response.status,
      201,
      `build ${index + 1} is accepted with the Basic allowance of ${PLANS.basic.creditsPerMonth} credits`
    );
  }
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: 0,
    packCredits: 0,
    totalCredits: 0,
  });
  const exhausted = await buildRoute(
    jsonRequest('http://localhost/api/build', body, owner.cookie)
  );
  assert.equal(exhausted.status, 402);
  const exhaustedBody = (await exhausted.json()) as {
    error?: { code?: string; message?: string; details?: { credits?: number; plan?: string } };
  };
  assert.equal(exhaustedBody.error?.code, 'credits_exhausted');
  assert.match(exhaustedBody.error?.message ?? '', /credit pack/i);
  assert.equal(exhaustedBody.error?.details?.credits, 0);
  assert.equal(exhaustedBody.error?.details?.plan, 'basic');

  // A credit pack unlocks builds again once the monthly credits are spent.
  const packResult = await deliverCreditPack(owner, 'credits_10', {
    session: 'cs_credit_pack_build',
  });
  assert.equal(packResult.action, 'processed');
  assert.equal(packResult.credits, 10);
  const withPack = await buildRoute(
    jsonRequest('http://localhost/api/build', body, owner.cookie)
  );
  assert.equal(withPack.status, 201, 'a bought credit pack pays for the next build');
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: 0,
    packCredits: 9,
    totalCredits: 9,
  });

  // The live site with a test key refuses builds even for a test-plan workspace.
  await withEnv({ STRIPE_SECRET_KEY: STRIPE_SECRET }, async () => {
    const liveBlocked = await buildRoute(
      jsonRequest(`${LIVE_SITE}/api/build`, body, owner.cookie)
    );
    assert.equal(liveBlocked.status, 402);
    const liveBody = (await liveBlocked.json()) as {
      error?: { code?: string; message?: string };
    };
    assert.equal(liveBody.error?.code, 'plan_required');
    assert.match(liveBody.error?.message ?? '', /test key/i);
  });
});

test('invoice.paid renews the monthly credits for the new billing period', async () => {
  const owner = await newOwner('invoice-renewal');
  const subscriptionId = 'sub_invoice_renew';
  const customerId = 'cus_invoice_renew';
  await deliverCheckout(owner, 'basic', {
    session: 'cs_invoice_renew',
    subscription: subscriptionId,
    customer: customerId,
  });
  await credits.consumeBuildCredit(owner.workspaceId, false);
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.basic.creditsPerMonth - 1
  );
  // Buy a pack so the test proves the renewal keeps pack credits.
  await deliverCreditPack(owner, 'credits_10', { session: 'cs_invoice_renew_pack' });

  // Newer Stripe API versions moved the subscription under parent.
  let renewalPeriodEnd = 1_800_003_600 + 30 * 24 * 3600;
  const basilRenewalEvent = {
    id: 'evt_invoice_renew_paid',
    type: 'invoice.paid',
    created: nextCreated(),
    data: {
      object: {
        id: 'in_invoice_renew',
        object: 'invoice',
        status: 'paid',
        parent: { subscription_details: { subscription: subscriptionId } },
      },
    },
  };
  const holder: { response?: Response } = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: BASIC_PRICE,
            status: 'active',
            periodEnd: renewalPeriodEnd,
          })
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await webhookRoute(signedWebhookRequest(basilRenewalEvent));
    }
  );
  assert.ok(holder.response);
  assert.equal(holder.response.status, 200);
  const body = (await holder.response.json()) as BillingEventResult;
  assert.equal(body.action, 'processed');
  assert.equal(calls.length, 1);
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 10,
    totalCredits: PLANS.basic.creditsPerMonth + 10,
  });

  // A duplicate delivery adds no credits and makes no Stripe call.
  const duplicateCalls = await withStripeFetch(
    () => {
      throw new Error('a duplicate invoice event must not call Stripe');
    },
    async () => {
      const duplicate = await webhookRoute(signedWebhookRequest(basilRenewalEvent));
      assert.equal(duplicate.status, 200);
      assert.equal(((await duplicate.json()) as BillingEventResult).action, 'duplicate');
    }
  );
  assert.equal(duplicateCalls.length, 0);
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).totalCredits,
    PLANS.basic.creditsPerMonth + 10
  );

  // The older direct invoice.subscription shape also renews the allowance.
  await credits.consumeBuildCredit(owner.workspaceId, false);
  renewalPeriodEnd += 30 * 24 * 3600;
  const legacyRenewalEvent = {
    id: 'evt_invoice_renew_paid_legacy',
    type: 'invoice.paid',
    created: nextCreated(),
    data: {
      object: {
        id: 'in_invoice_renew_legacy',
        object: 'invoice',
        status: 'paid',
        subscription: subscriptionId,
      },
    },
  };
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: BASIC_PRICE,
            status: 'active',
            periodEnd: renewalPeriodEnd,
          })
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const legacy = await webhookRoute(signedWebhookRequest(legacyRenewalEvent));
      assert.equal(legacy.status, 200);
      assert.equal(((await legacy.json()) as BillingEventResult).action, 'processed');
    }
  );
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 10,
    totalCredits: PLANS.basic.creditsPerMonth + 10,
  });
});

test('a past-due renewal refills credits only after the subscription is paid', async () => {
  const owner = await newOwner('past-due-renewal');
  const subscriptionId = 'sub_past_due_renew';
  const customerId = 'cus_past_due_renew';
  await deliverCheckout(owner, 'basic', {
    session: 'cs_past_due_renew',
    subscription: subscriptionId,
    customer: customerId,
  });
  await credits.consumeBuildCredit(owner.workspaceId, false);
  await credits.consumeBuildCredit(owner.workspaceId, false);
  await credits.consumeBuildCredit(owner.workspaceId, false);
  await deliverCreditPack(owner, 'credits_10', { session: 'cs_past_due_renew_pack' });
  const remainingPlanCredits = PLANS.basic.creditsPerMonth - 3;
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: remainingPlanCredits,
    packCredits: 10,
    totalCredits: remainingPlanCredits + 10,
  });

  const renewalPeriodEnd = 1_800_003_600 + 30 * 24 * 3600;
  const pastDueEvent = {
    id: 'evt_past_due_renew',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: subscriptionId,
        customer: customerId,
        workspaceId: owner.workspaceId,
        priceId: BASIC_PRICE,
        status: 'past_due',
        periodEnd: renewalPeriodEnd,
      }),
    },
  };
  const pastDue = await webhookRoute(signedWebhookRequest(pastDueEvent));
  assert.equal(pastDue.status, 200);
  assert.equal(((await pastDue.json()) as BillingEventResult).action, 'processed');
  assert.deepEqual(
    await credits.readCreditBalance(owner.workspaceId, false),
    {
      planCredits: remainingPlanCredits,
      packCredits: 10,
      totalCredits: remainingPlanCredits + 10,
    },
    'a failed renewal must not refill plan credits when the period advances'
  );

  // Once the retry succeeds, the same new period gets its paid allowance.
  const retryEvent = {
    id: 'evt_past_due_retry_paid',
    type: 'invoice.paid',
    created: nextCreated(),
    data: {
      object: {
        id: 'in_past_due_retry',
        object: 'invoice',
        status: 'paid',
        parent: { subscription_details: { subscription: subscriptionId } },
      },
    },
  };
  const holder: { response?: Response } = {};
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith(`/subscriptions/${subscriptionId}`)) {
        return jsonResponse(
          subscriptionObject({
            id: subscriptionId,
            customer: customerId,
            workspaceId: owner.workspaceId,
            priceId: BASIC_PRICE,
            status: 'active',
            periodEnd: renewalPeriodEnd,
          })
        );
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      holder.response = await webhookRoute(signedWebhookRequest(retryEvent));
    }
  );
  assert.ok(holder.response);
  assert.equal(holder.response.status, 200);
  assert.equal(((await holder.response.json()) as BillingEventResult).action, 'processed');
  assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, false), {
    planCredits: PLANS.basic.creditsPerMonth,
    packCredits: 10,
    totalCredits: PLANS.basic.creditsPerMonth + 10,
  });

  // A later update inside the paid period must not refill spent credits.
  await credits.consumeBuildCredit(owner.workspaceId, false);
  const samePeriodUpdate = {
    id: 'evt_past_due_recovered_update',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: subscriptionId,
        customer: customerId,
        workspaceId: owner.workspaceId,
        priceId: BASIC_PRICE,
        status: 'active',
        periodEnd: renewalPeriodEnd,
        cancelAtPeriodEnd: true,
      }),
    },
  };
  assert.equal((await webhookRoute(signedWebhookRequest(samePeriodUpdate))).status, 200);
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.basic.creditsPerMonth - 1
  );
});

test('a local test-mode checkout cannot overwrite an active live subscription', async () => {
  const owner = await newOwner('cross-mode');
  let livePlan: BillingEventResult | undefined;
  await withEnv({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET }, async () => {
    livePlan = await deliverCheckout(owner, 'pro', {
      session: 'cs_cross_live',
      subscription: 'sub_cross_live',
      customer: 'cus_cross_live',
      livemode: true,
    });
  });
  assert.equal(livePlan?.action, 'processed');
  assert.equal(livePlan?.plan, 'pro');
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, true)).planCredits,
    PLANS.pro.creditsPerMonth
  );

  const checkoutCalls = await withStripeFetch(
    () => {
      throw new Error('a live entitlement must block test-mode plan checkout');
    },
    async () => {
      const response = await checkoutRoute(
        jsonRequest('http://localhost/api/billing/checkout', { plan: 'basic' }, owner.cookie)
      );
      assert.equal(response.status, 409);
      assert.equal(((await response.json()) as { code: string }).code, 'live_subscription_exists');
    }
  );
  assert.equal(checkoutCalls.length, 0);

  const creditCalls = await withStripeFetch(
    () => {
      throw new Error('a live entitlement must block test-mode credit checkout');
    },
    async () => {
      const response = await creditCheckoutRoute(
        jsonRequest(
          'http://localhost/api/billing/credits/checkout',
          { pack: 'credits_10' },
          owner.cookie
        )
      );
      assert.equal(response.status, 409);
      assert.equal(((await response.json()) as { code: string }).code, 'live_subscription_exists');
    }
  );
  assert.equal(creditCalls.length, 0);

  // A test-mode checkout for the same workspace is ignored and leaves live
  // billing and live credits intact.
  const attempt = await deliverCheckout(owner, 'basic', {
    session: 'cs_cross_test',
    subscription: 'sub_cross_test',
    customer: 'cus_cross_test',
  });
  assert.equal(attempt.action, 'ignored');
  assert.equal(attempt.reason, 'other_mode');
  const stored = await billing.readWorkspaceBilling(owner.workspaceId);
  assert.equal(stored?.plan, 'pro');
  assert.equal(stored?.stripeLivemode, true);
  assert.equal(stored?.stripeSubscriptionId, 'sub_cross_live');
  assert.equal(stored?.stripeCustomerId, 'cus_cross_live');
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, true)).planCredits,
    PLANS.pro.creditsPerMonth
  );
  assert.equal((await credits.readCreditBalance(owner.workspaceId, false)).totalCredits, 0);
  await withEnv({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET }, async () => {
    assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'pro');
  });
});

test('the preview limit follows the plan, and the env override still wins for a paid plan', async () => {
  const owner = await newOwner('preview-limit');
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId),
    PLANS.free.livePreviews
  );
  await withEnv({ FORGEPILOT_PREVIEW_LIMIT: '5' }, async () => {
    assert.equal(
      await billing.previewLimitForWorkspace(owner.workspaceId),
      0,
      'the override cannot give previews to a workspace without a plan'
    );
  });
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
  await withEnv({ FORGEPILOT_PREVIEW_LIMIT: '5' }, async () => {
    assert.equal(
      await billing.previewLimitForWorkspace(owner.workspaceId, {}, { testModeBlocked: true }),
      0,
      'the override cannot reopen publishing on a test-key live site'
    );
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
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.pro.creditsPerMonth
  );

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

test('the live site blocks test-key Checkout, plan changes, sync, portal and test-card activation', async () => {
  const owner = await newOwner('live-test-key');
  // A test-mode Starter plan works on localhost.
  await deliverCheckout(owner, 'starter', {
    session: 'cs_live_guard',
    subscription: 'sub_live_guard',
    customer: 'cus_live_guard',
  });
  assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'starter');

  // Status on the live site reports no active plan and test mode blocked.
  const liveStatusResponse = await billingStatusRoute(
    new Request(`${LIVE_SITE}/api/billing/status`, { headers: { cookie: owner.cookie } })
  );
  assert.equal(liveStatusResponse.status, 200);
  const liveStatus = (await liveStatusResponse.json()) as BillingStatusPayload;
  assert.equal(liveStatus.plan, 'free');
  assert.equal(liveStatus.subscribedPlan, 'starter');
  assert.equal(liveStatus.testMode, true);
  assert.equal(liveStatus.testModeBlocked, true);
  assert.equal(liveStatus.plans.some((plan) => plan.current), false);
  assert.equal(liveStatus.hasCustomer, true);
  assert.deepEqual(
    liveStatus.credits,
    { planCredits: 0, packCredits: 0, totalCredits: 0 },
    'test-mode credits are not spendable on a test-key live site'
  );
  assert.equal(
    await billing.previewLimitForWorkspace(owner.workspaceId, {}, { testModeBlocked: true }),
    0
  );

  // A fresh workspace cannot open Checkout on the live site with the test key.
  const buyer = await newOwner('live-test-key-buyer');
  const zeroCalls = async (fn: () => Promise<Response>) => {
    const calls = await withStripeFetch(
      () => {
        throw new Error('a blocked request must not call Stripe');
      },
      async () => {
        const response = await fn();
        assert.equal(response.status, 503);
        const body = (await response.json()) as { code: string; error: string };
        assert.equal(body.code, 'test_mode_blocked');
        assert.match(body.error, /test key/i);
        assert.doesNotMatch(body.error, /sk_test|sk_live/);
      }
    );
    assert.equal(calls.length, 0);
  };
  await zeroCalls(() =>
    checkoutRoute(
      jsonRequest(`${LIVE_SITE}/api/billing/checkout`, { plan: 'basic' }, buyer.cookie)
    )
  );
  await zeroCalls(() =>
    changePlanRoute(
      jsonRequest(`${LIVE_SITE}/api/billing/change-plan`, { plan: 'pro' }, owner.cookie)
    )
  );
  await zeroCalls(() =>
    syncRoute(
      jsonRequest(`${LIVE_SITE}/api/billing/sync`, { sessionId: 'cs_live_guard' }, owner.cookie)
    )
  );
  await zeroCalls(() =>
    portalRoute(jsonRequest(`${LIVE_SITE}/api/billing/portal`, {}, owner.cookie))
  );

  // A test-mode webhook on the live site is acknowledged and ignored.
  const webhookOwner = await newOwner('live-test-webhook');
  const webhookEvent = {
    id: 'evt_live_test_guard',
    type: 'customer.subscription.updated',
    created: nextCreated(),
    data: {
      object: subscriptionObject({
        id: 'sub_live_test_guard',
        customer: 'cus_live_test_guard',
        workspaceId: webhookOwner.workspaceId,
        priceId: PRO_PRICE,
        status: 'active',
      }),
    },
  };
  const ignored = await webhookRoute(
    signedWebhookRequest(webhookEvent, { url: `${LIVE_SITE}/api/billing/webhook` })
  );
  assert.equal(ignored.status, 200);
  const ignoredBody = (await ignored.json()) as BillingEventResult;
  assert.equal(ignoredBody.action, 'ignored');
  assert.equal(ignoredBody.reason, 'test_mode_blocked');
  assert.equal(await billing.readWorkspaceBilling(webhookOwner.workspaceId), null);
  assert.equal(await billing.getEffectivePlan(webhookOwner.workspaceId), 'free');

  // Switching to a live key must not activate the earlier test-card plan.
  await withEnv({ STRIPE_SECRET_KEY: LIVE_STRIPE_SECRET }, async () => {
    assert.equal(await billing.getEffectivePlan(owner.workspaceId), 'free');
    assert.deepEqual(await credits.readCreditBalance(owner.workspaceId, true), {
      planCredits: 0,
      packCredits: 0,
      totalCredits: 0,
    });
    const liveKeyStatus = await billingStatusRoute(
      new Request(`${LIVE_SITE}/api/billing/status`, { headers: { cookie: owner.cookie } })
    );
    const liveKeyBody = (await liveKeyStatus.json()) as BillingStatusPayload;
    assert.equal(liveKeyBody.plan, 'free');
    assert.equal(liveKeyBody.subscribedPlan, 'free');
    assert.equal(liveKeyBody.status, 'inactive');
    assert.equal(liveKeyBody.hasCustomer, false);
    assert.equal(liveKeyBody.testMode, false);
    assert.equal(liveKeyBody.testModeBlocked, false);

    // The test-mode customer and subscription ids are never sent to live Stripe.
    const stalePortalCalls = await withStripeFetch(
      () => {
        throw new Error('portal must not call Stripe with a test customer on a live key');
      },
      async () => {
        const response = await portalRoute(
          jsonRequest(`${LIVE_SITE}/api/billing/portal`, {}, owner.cookie)
        );
        assert.equal(response.status, 409);
        assert.equal(((await response.json()) as { code: string }).code, 'no_billing_customer');
      }
    );
    assert.equal(stalePortalCalls.length, 0);
    const staleChangeCalls = await withStripeFetch(
      () => {
        throw new Error('change-plan must not call Stripe with a test subscription on a live key');
      },
      async () => {
        const response = await changePlanRoute(
          jsonRequest(`${LIVE_SITE}/api/billing/change-plan`, { plan: 'plus' }, owner.cookie)
        );
        assert.equal(response.status, 409);
        assert.equal(((await response.json()) as { code: string }).code, 'no_active_subscription');
      }
    );
    assert.equal(staleChangeCalls.length, 0);
    let staleCheckoutResponse: Response | undefined;
    const staleCheckoutCalls = await withStripeFetch(
      (call) => {
        if (call.method === 'GET' && call.url === `https://api.stripe.com/v1/prices/${PRO_PRICE}`) {
          return jsonResponse(PRICE_FIXTURES[PRO_PRICE]);
        }
        if (call.method === 'POST' && call.url.endsWith('/checkout/sessions')) {
          return jsonResponse({
            id: 'cs_live_after_test',
            url: 'https://checkout.stripe.test/c/cs_live_after_test',
          });
        }
        throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
      },
      async () => {
        staleCheckoutResponse = await checkoutRoute(
          jsonRequest(`${LIVE_SITE}/api/billing/checkout`, { plan: 'pro' }, owner.cookie)
        );
      }
    );
    assert.ok(staleCheckoutResponse);
    assert.equal(staleCheckoutResponse.status, 200);
    assert.equal(staleCheckoutCalls.length, 2);
    const liveCheckoutParams = new URLSearchParams(staleCheckoutCalls[1].body);
    assert.equal(
      liveCheckoutParams.get('customer'),
      null,
      'the test-mode customer is not reused on a live key'
    );
    assert.equal(liveCheckoutParams.get('customer_email'), owner.email);

    // A live-mode plan row is honored with a live key.
    const liveOwner = await newOwner('live-plan-owner');
    await deliverCheckout(liveOwner, 'pro', {
      session: 'cs_live_plan',
      subscription: 'sub_live_plan',
      customer: 'cus_live_plan',
      livemode: true,
    });
    assert.equal(await billing.getEffectivePlan(liveOwner.workspaceId), 'pro');
    assert.equal(
      (await credits.readCreditBalance(liveOwner.workspaceId, true)).planCredits,
      PLANS.pro.creditsPerMonth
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
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.pro.creditsPerMonth,
    'the switch grants the new plan credits'
  );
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
  assert.equal(
    (await credits.readCreditBalance(owner.workspaceId, false)).planCredits,
    PLANS.starter.creditsPerMonth,
    'the downgrade grants the smaller plan credits'
  );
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
