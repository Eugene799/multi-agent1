import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BILLING_WEBHOOK_EVENTS,
  DEFAULT_BILLING_WEBHOOK_URL,
  PLAN_SETUPS,
  STRIPE_PRODUCT_TAX_CODE,
  CREDIT_PACK_SETUPS,
  StripeSetupError,
  ensureCreditPackProductAndPrice,
  ensurePlanProductAndPrice,
  runStripeSetup,
  type FetchLike,
} from './stripe-setup';

interface Call {
  method: string;
  url: string;
  body: string;
  headers: Record<string, string>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const PRODUCT_IDS: Record<string, string> = {
  'ForgePilot Basic': 'prod_basic',
  'ForgePilot Plus': 'prod_plus',
  'ForgePilot Starter': 'prod_starter',
  'ForgePilot Pro': 'prod_pro',
  'ForgePilot 10 Credits': 'prod_credits_10',
  'ForgePilot 50 Credits': 'prod_credits_50',
  'ForgePilot 150 Credits': 'prod_credits_150',
};
const PRICE_IDS: Record<string, string> = {
  prod_basic: 'price_basic_new',
  prod_plus: 'price_plus_new',
  prod_starter: 'price_starter_new',
  prod_pro: 'price_pro_new',
  prod_credits_10: 'price_credits_10_new',
  prod_credits_50: 'price_credits_50_new',
  prod_credits_150: 'price_credits_150_new',
};

function productIdForName(name: string | null): string {
  return PRODUCT_IDS[name ?? ''] ?? 'prod_unknown';
}

function priceIdForProduct(product: string | null): string {
  return PRICE_IDS[product ?? ''] ?? 'price_unknown';
}

function fetchRecorder(handler: (call: Call) => Response | Promise<Response>): {
  fetchImpl: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((value, key) => (headers[key.toLowerCase()] = value));
    const call: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url,
      body: typeof init?.body === 'string' ? init.body : '',
      headers,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

test('runStripeSetup creates products, prices, webhook, portal and uploads the Worker secrets', async () => {
  const worker = {
    accountId: 'acct_123',
    apiToken: 'cf_token_123',
    workerName: 'multi-agent1',
  };
  const { fetchImpl, calls } = fetchRecorder((call) => {
    const params = new URLSearchParams(call.body);
    if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/products?')) {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && call.url.startsWith('https://api.stripe.com/v1/prices?')) {
      return jsonResponse({ data: [], has_more: false });
    }
    if (
      call.method === 'GET' &&
      call.url.startsWith('https://api.stripe.com/v1/webhook_endpoints?')
    ) {
      return jsonResponse({ data: [], has_more: false });
    }
    if (
      call.method === 'GET' &&
      call.url.startsWith('https://api.stripe.com/v1/billing_portal/configurations?')
    ) {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'POST' && call.url.endsWith('/v1/products')) {
      return jsonResponse({ id: productIdForName(params.get('name')) });
    }
    if (call.method === 'POST' && call.url.endsWith('/v1/prices')) {
      return jsonResponse({ id: priceIdForProduct(params.get('product')) });
    }
    if (call.method === 'POST' && call.url.endsWith('/v1/webhook_endpoints')) {
      return jsonResponse({ id: 'we_new', secret: 'whsec_setup_created_secret' });
    }
    if (call.method === 'POST' && call.url.endsWith('/v1/billing_portal/configurations')) {
      return jsonResponse({ id: 'bpc_new', is_default: true });
    }
    if (call.method === 'PUT' && call.url.includes('/workers/scripts/multi-agent1/secrets')) {
      return jsonResponse({ success: true, result: {} });
    }
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });

  const logs: string[] = [];
  const summary = await runStripeSetup({
    secretKey: 'sk_test_setup_secret',
    worker,
    fetchImpl,
    log: (line) => logs.push(line),
  });

  assert.equal(summary.plans.basic.productId, 'prod_basic');
  assert.equal(summary.plans.basic.priceId, 'price_basic_new');
  assert.equal(summary.plans.basic.productCreated, true);
  assert.equal(summary.plans.basic.priceCreated, true);
  assert.equal(summary.plans.plus.productId, 'prod_plus');
  assert.equal(summary.plans.plus.priceId, 'price_plus_new');
  assert.equal(summary.plans.plus.productCreated, true);
  assert.equal(summary.plans.plus.priceCreated, true);
  assert.equal(summary.plans.starter.productId, 'prod_starter');
  assert.equal(summary.plans.starter.priceId, 'price_starter_new');
  assert.equal(summary.plans.starter.productCreated, true);
  assert.equal(summary.plans.starter.priceCreated, true);
  assert.equal(summary.plans.pro.productId, 'prod_pro');
  assert.equal(summary.plans.pro.priceId, 'price_pro_new');
  assert.equal(summary.plans.pro.productCreated, true);
  assert.equal(summary.plans.pro.priceCreated, true);
  assert.equal(summary.creditPacks.credits_10.productId, 'prod_credits_10');
  assert.equal(summary.creditPacks.credits_10.priceId, 'price_credits_10_new');
  assert.equal(summary.creditPacks.credits_10.productCreated, true);
  assert.equal(summary.creditPacks.credits_10.priceCreated, true);
  assert.equal(summary.creditPacks.credits_50.productId, 'prod_credits_50');
  assert.equal(summary.creditPacks.credits_50.priceId, 'price_credits_50_new');
  assert.equal(summary.creditPacks.credits_150.productId, 'prod_credits_150');
  assert.equal(summary.creditPacks.credits_150.priceId, 'price_credits_150_new');
  assert.equal(summary.webhook.endpointId, 'we_new');
  assert.equal(summary.webhook.url, DEFAULT_BILLING_WEBHOOK_URL);
  assert.equal(summary.webhook.secret, 'whsec_setup_created_secret');
  assert.equal(summary.webhook.replaced, 0);
  assert.deepEqual(summary.webhook.previousEndpointIds, []);
  assert.deepEqual(summary.webhook.events, [...BILLING_WEBHOOK_EVENTS]);
  assert.equal(summary.portal.configurationId, 'bpc_new');
  assert.equal(summary.portal.created, true);
  assert.deepEqual(summary.uploadedSecrets, [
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
  assert.deepEqual(summary.skippedSecrets, []);

  const productPosts = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/products')
  );
  assert.equal(productPosts.length, 7);
  const planProductPosts = productPosts.filter(
    (call) => new URLSearchParams(call.body).get('metadata[forgepilot_plan]') !== null
  );
  assert.deepEqual(
    planProductPosts.map((call) => new URLSearchParams(call.body).get('metadata[forgepilot_plan]')),
    ['basic', 'plus', 'starter', 'pro']
  );
  const packProductPosts = productPosts.filter(
    (call) => new URLSearchParams(call.body).get('metadata[forgepilot_pack]') !== null
  );
  assert.deepEqual(
    packProductPosts.map((call) => new URLSearchParams(call.body).get('metadata[forgepilot_pack]')),
    ['credits_10', 'credits_50', 'credits_150']
  );
  for (const call of productPosts) {
    assert.equal(
      new URLSearchParams(call.body).get('tax_code'),
      STRIPE_PRODUCT_TAX_CODE,
      'new products carry the Managed Payments tax code'
    );
  }

  const pricePosts = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/prices')
  );
  assert.equal(pricePosts.length, 7);
  const expectedPrices: Array<[string, string, string, string]> = [
    ['prod_basic', '500', 'forgepilot_basic_monthly', 'basic'],
    ['prod_plus', '1500', 'forgepilot_plus_monthly', 'plus'],
    ['prod_starter', '2900', 'forgepilot_starter_monthly', 'starter'],
    ['prod_pro', '9900', 'forgepilot_pro_monthly', 'pro'],
  ];
  for (const [index, [product, amount, lookupKey, plan]] of expectedPrices.entries()) {
    const price = new URLSearchParams(pricePosts[index].body);
    assert.equal(price.get('product'), product, plan);
    assert.equal(price.get('unit_amount'), amount, plan);
    assert.equal(price.get('currency'), 'usd', plan);
    assert.equal(price.get('recurring[interval]'), 'month', plan);
    assert.equal(price.get('lookup_key'), lookupKey, plan);
  }
  const expectedPacks: Array<[string, string, string, string]> = [
    ['prod_credits_10', '1000', 'forgepilot_credits_10', 'credits_10'],
    ['prod_credits_50', '5000', 'forgepilot_credits_50', 'credits_50'],
    ['prod_credits_150', '15000', 'forgepilot_credits_150', 'credits_150'],
  ];
  for (const [offset, [product, amount, lookupKey, packId]] of expectedPacks.entries()) {
    const price = new URLSearchParams(pricePosts[4 + offset].body);
    assert.equal(price.get('product'), product, packId);
    assert.equal(price.get('unit_amount'), amount, packId);
    assert.equal(price.get('currency'), 'usd', packId);
    assert.equal(price.get('recurring[interval]'), null, 'a credit pack price is one time');
    assert.equal(price.get('lookup_key'), lookupKey, packId);
    assert.equal(price.get('metadata[forgepilot_pack]'), packId);
  }

  const webhookPost = calls.find(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/webhook_endpoints')
  );
  assert.ok(webhookPost);
  const webhookParams = new URLSearchParams(webhookPost.body);
  assert.equal(webhookParams.get('url'), DEFAULT_BILLING_WEBHOOK_URL);
  assert.deepEqual(webhookParams.getAll('enabled_events[]'), [...BILLING_WEBHOOK_EVENTS]);

  const portalPost = calls.find(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/billing_portal/configurations')
  );
  assert.ok(portalPost);
  const portal = new URLSearchParams(portalPost.body);
  assert.equal(portal.get('features[payment_method_update][enabled]'), 'true');
  assert.equal(portal.get('features[subscription_cancel][enabled]'), 'true');
  assert.equal(portal.get('features[subscription_update][enabled]'), 'true');
  assert.deepEqual(portal.getAll('features[subscription_update][default_allowed_updates][]'), [
    'price',
  ]);
  const portalProducts: Array<[string, string]> = [
    ['prod_basic', 'price_basic_new'],
    ['prod_plus', 'price_plus_new'],
    ['prod_starter', 'price_starter_new'],
    ['prod_pro', 'price_pro_new'],
  ];
  for (const [index, [product, price]] of portalProducts.entries()) {
    assert.equal(portal.get(`features[subscription_update][products][${index}][product]`), product);
    assert.deepEqual(portal.getAll(`features[subscription_update][products][${index}][prices][]`), [
      price,
    ]);
  }

  const secretPuts = calls.filter((call) => call.method === 'PUT');
  assert.equal(secretPuts.length, 9);
  const uploaded = new Map<string, string>();
  for (const call of secretPuts) {
    assert.equal(
      call.url,
      'https://api.cloudflare.com/client/v4/accounts/acct_123/workers/scripts/multi-agent1/secrets'
    );
    assert.equal(call.headers.authorization, 'Bearer cf_token_123');
    const body = JSON.parse(call.body) as { name: string; text: string; type: string };
    assert.equal(body.type, 'secret_text');
    uploaded.set(body.name, body.text);
  }
  assert.equal(uploaded.get('STRIPE_SECRET_KEY'), 'sk_test_setup_secret');
  assert.equal(uploaded.get('STRIPE_PRICE_BASIC'), 'price_basic_new');
  assert.equal(uploaded.get('STRIPE_PRICE_PLUS'), 'price_plus_new');
  assert.equal(uploaded.get('STRIPE_PRICE_STARTER'), 'price_starter_new');
  assert.equal(uploaded.get('STRIPE_PRICE_PRO'), 'price_pro_new');
  assert.equal(uploaded.get('STRIPE_PRICE_CREDITS_10'), 'price_credits_10_new');
  assert.equal(uploaded.get('STRIPE_PRICE_CREDITS_50'), 'price_credits_50_new');
  assert.equal(uploaded.get('STRIPE_PRICE_CREDITS_150'), 'price_credits_150_new');
  assert.equal(uploaded.get('STRIPE_WEBHOOK_SECRET'), 'whsec_setup_created_secret');

  const logText = logs.join('\n');
  assert.doesNotMatch(logText, /sk_test_setup_secret/);
  assert.doesNotMatch(logText, /whsec_setup_created_secret/);
});

test('runStripeSetup reuses existing products, matching prices and the default portal, and replaces only the app webhook', async () => {
  const existingPrices: Record<string, unknown[]> = {
    prod_starter_existing: [
      {
        id: 'price_starter_existing',
        active: true,
        lookup_key: 'forgepilot_starter_monthly',
        unit_amount: 2900,
        currency: 'usd',
        recurring: { interval: 'month', interval_count: 1 },
      },
    ],
    prod_pro_existing: [
      {
        id: 'price_pro_existing',
        active: true,
        lookup_key: null,
        unit_amount: 9900,
        currency: 'usd',
        recurring: { interval: 'month', interval_count: 1 },
      },
    ],
  };
  const worker = {
    accountId: 'acct_123',
    apiToken: 'cf_token_123',
    workerName: 'multi-agent1',
  };
  const { fetchImpl, calls } = fetchRecorder((call) => {
    const url = new URL(call.url);
    if (call.method === 'GET' && url.pathname === '/v1/products') {
      return jsonResponse({
        data: [
          {
            id: 'prod_starter_existing',
            name: 'ForgePilot Starter',
            metadata: { forgepilot_plan: 'starter' },
            tax_code: STRIPE_PRODUCT_TAX_CODE,
          },
          {
            id: 'prod_pro_existing',
            name: 'ForgePilot Pro',
            metadata: { forgepilot_plan: 'pro' },
            tax_code: STRIPE_PRODUCT_TAX_CODE,
          },
        ],
        has_more: false,
      });
    }
    if (call.method === 'GET' && url.pathname === '/v1/prices') {
      return jsonResponse({
        data: existingPrices[url.searchParams.get('product') ?? ''] ?? [],
        has_more: false,
      });
    }
    if (call.method === 'GET' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({
        data: [
          { id: 'we_old', url: DEFAULT_BILLING_WEBHOOK_URL },
          { id: 'we_other', url: 'https://example.test/other-webhook' },
        ],
        has_more: false,
      });
    }
    if (call.method === 'DELETE' && url.pathname === '/v1/webhook_endpoints/we_old') {
      return jsonResponse({ id: 'we_old', deleted: true });
    }
    if (call.method === 'POST' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({ id: 'we_replacement', secret: 'whsec_replacement_secret' });
    }
    if (call.method === 'GET' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({
        data: [
          { id: 'bpc_default', is_default: true },
          { id: 'bpc_other', is_default: false },
        ],
        has_more: false,
      });
    }
    if (call.method === 'POST' && url.pathname === '/v1/billing_portal/configurations/bpc_default') {
      return jsonResponse({ id: 'bpc_default', is_default: true });
    }
    if (call.method === 'POST' && url.pathname === '/v1/products') {
      return jsonResponse({ id: productIdForName(new URLSearchParams(call.body).get('name')) });
    }
    if (call.method === 'POST' && url.pathname === '/v1/prices') {
      return jsonResponse({
        id: priceIdForProduct(new URLSearchParams(call.body).get('product')),
      });
    }
    if (call.method === 'PUT' && url.pathname.endsWith('/secrets')) {
      return jsonResponse({ success: true, result: {} });
    }
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });

  const summary = await runStripeSetup({ secretKey: 'sk_test_setup_secret', worker, fetchImpl });

  assert.equal(summary.plans.basic.productCreated, true);
  assert.equal(summary.plans.basic.priceCreated, true);
  assert.equal(summary.plans.basic.priceId, 'price_basic_new');
  assert.equal(summary.plans.plus.productCreated, true);
  assert.equal(summary.plans.plus.priceCreated, true);
  assert.equal(summary.plans.plus.priceId, 'price_plus_new');
  assert.equal(summary.plans.starter.productCreated, false);
  assert.equal(summary.plans.starter.priceCreated, false);
  assert.equal(summary.plans.starter.priceId, 'price_starter_existing');
  assert.equal(summary.plans.pro.productCreated, false);
  assert.equal(summary.plans.pro.priceCreated, false);
  assert.equal(summary.plans.pro.priceId, 'price_pro_existing');
  assert.equal(summary.creditPacks.credits_10.productCreated, true);
  assert.equal(summary.creditPacks.credits_10.priceCreated, true);
  assert.equal(summary.creditPacks.credits_10.priceId, 'price_credits_10_new');
  assert.equal(summary.creditPacks.credits_50.productCreated, true);
  assert.equal(summary.creditPacks.credits_50.priceCreated, true);
  assert.equal(summary.creditPacks.credits_50.priceId, 'price_credits_50_new');
  assert.equal(summary.creditPacks.credits_150.productCreated, true);
  assert.equal(summary.creditPacks.credits_150.priceCreated, true);
  assert.equal(summary.creditPacks.credits_150.priceId, 'price_credits_150_new');
  assert.equal(summary.webhook.endpointId, 'we_replacement');
  assert.equal(summary.webhook.replaced, 1);
  assert.deepEqual(summary.webhook.previousEndpointIds, ['we_old']);
  assert.equal(summary.portal.configurationId, 'bpc_default');
  assert.equal(summary.portal.created, false);
  assert.deepEqual(summary.uploadedSecrets, [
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
  assert.deepEqual(summary.skippedSecrets, []);

  assert.equal(
    calls.filter(
      (call) => call.method === 'POST' && /\/v1\/products\/prod_/.test(call.url)
    ).length,
    0,
    'products that already have the tax code are not updated'
  );
  const productPosts = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/products')
  );
  assert.deepEqual(
    productPosts.map((call) => new URLSearchParams(call.body).get('name')),
    [
      'ForgePilot Basic',
      'ForgePilot Plus',
      'ForgePilot 10 Credits',
      'ForgePilot 50 Credits',
      'ForgePilot 150 Credits',
    ]
  );
  const pricePosts = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/prices')
  );
  assert.equal(pricePosts.length, 5);
  assert.deepEqual(
    pricePosts.map((call) => {
      const params = new URLSearchParams(call.body);
      return [params.get('product'), params.get('unit_amount'), params.get('lookup_key')];
    }),
    [
      ['prod_basic', '500', 'forgepilot_basic_monthly'],
      ['prod_plus', '1500', 'forgepilot_plus_monthly'],
      ['prod_credits_10', '1000', 'forgepilot_credits_10'],
      ['prod_credits_50', '5000', 'forgepilot_credits_50'],
      ['prod_credits_150', '15000', 'forgepilot_credits_150'],
    ]
  );
  const deletes = calls.filter((call) => call.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.match(deletes[0].url, /\/v1\/webhook_endpoints\/we_old$/);
  assert.ok(
    calls.findIndex((call) => call.method === 'POST' && call.url.endsWith('/v1/webhook_endpoints')) <
      calls.findIndex((call) => call.method === 'DELETE'),
    'the replacement webhook is created before the old endpoint is removed'
  );
  assert.equal(calls.some((call) => call.url.includes('we_other')), false);
  const uploads = calls.filter(
    (call) => call.method === 'PUT' && call.url.includes('/workers/scripts/multi-agent1/secrets')
  );
  assert.equal(uploads.length, 9);
  assert.ok(
    calls.findIndex((call) => call.method === 'PUT') < calls.findIndex((call) => call.method === 'DELETE'),
    'the new signing secret is uploaded before the old endpoint is removed'
  );
});

test('ensurePlanProductAndPrice sets the Managed Payments tax code when an existing product lacks or differs from it', async () => {
  for (const existingTaxCode of [null, 'txcd_00000000']) {
    const { fetchImpl, calls } = fetchRecorder((call) => {
      const url = new URL(call.url);
      if (call.method === 'GET' && url.pathname === '/v1/products') {
        return jsonResponse({
          data: [
            {
              id: 'prod_starter_existing',
              name: 'ForgePilot Starter',
              metadata: { forgepilot_plan: 'starter' },
              tax_code: existingTaxCode,
            },
          ],
          has_more: false,
        });
      }
      if (call.method === 'GET' && url.pathname === '/v1/prices') {
        return jsonResponse({
          data: [
            {
              id: 'price_starter_existing',
              active: true,
              lookup_key: 'forgepilot_starter_monthly',
              unit_amount: 2900,
              currency: 'usd',
              recurring: { interval: 'month', interval_count: 1 },
            },
          ],
          has_more: false,
        });
      }
      if (call.method === 'POST' && url.pathname === '/v1/products/prod_starter_existing') {
        return jsonResponse({
          id: 'prod_starter_existing',
          tax_code: new URLSearchParams(call.body).get('tax_code'),
        });
      }
      throw new Error(`unexpected call ${call.method} ${call.url}`);
    });
    const logs: string[] = [];
    const result = await ensurePlanProductAndPrice(
      PLAN_SETUPS.starter,
      'sk_test_setup_secret',
      fetchImpl,
      (line) => logs.push(line)
    );
    assert.equal(result.priceId, 'price_starter_existing', String(existingTaxCode));
    assert.equal(result.priceCreated, false, String(existingTaxCode));
    const update = calls.find(
      (call) => call.method === 'POST' && call.url.endsWith('/v1/products/prod_starter_existing')
    );
    assert.ok(update, `the existing product is updated (${existingTaxCode})`);
    assert.equal(
      new URLSearchParams(update.body).get('tax_code'),
      STRIPE_PRODUCT_TAX_CODE,
      String(existingTaxCode)
    );
    assert.match(logs.join('\n'), /Updated Stripe product tax code/);
  }
});

test('runStripeSetup keeps previous webhook endpoints live when Worker secrets are skipped', async () => {
  const { fetchImpl, calls } = fetchRecorder((call) => {
    const url = new URL(call.url);
    if (call.method === 'GET' && url.pathname === '/v1/products') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && url.pathname === '/v1/prices') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({
        data: [{ id: 'we_old', url: DEFAULT_BILLING_WEBHOOK_URL }],
        has_more: false,
      });
    }
    if (call.method === 'GET' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'POST' && url.pathname === '/v1/products') {
      return jsonResponse({ id: productIdForName(new URLSearchParams(call.body).get('name')) });
    }
    if (call.method === 'POST' && url.pathname === '/v1/prices') {
      return jsonResponse({
        id: priceIdForProduct(new URLSearchParams(call.body).get('product')),
      });
    }
    if (call.method === 'POST' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({ id: 'we_new', secret: 'whsec_setup_created_secret' });
    }
    if (call.method === 'POST' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({ id: 'bpc_new', is_default: true });
    }
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });
  const logs: string[] = [];
  const summary = await runStripeSetup({
    secretKey: 'sk_test_setup_secret',
    worker: null,
    fetchImpl,
    log: (line) => logs.push(line),
  });
  assert.equal(summary.webhook.endpointId, 'we_new');
  assert.deepEqual(summary.webhook.previousEndpointIds, ['we_old']);
  assert.deepEqual(summary.skippedSecrets, [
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
  assert.equal(
    calls.some((call) => call.method === 'DELETE' || call.method === 'PUT'),
    false,
    'no Worker upload means no old endpoint is removed'
  );
  assert.equal(calls.some((call) => call.url.includes('api.cloudflare.com')), false);
  assert.match(logs.join('\n'), /Kept 1 previous webhook endpoint\(s\) live/);
});

test('runStripeSetup refuses a lookup-key price with the wrong amount before touching webhooks', async () => {
  const { fetchImpl, calls } = fetchRecorder((call) => {
    const url = new URL(call.url);
    if (call.method === 'GET' && url.pathname === '/v1/products') {
      return jsonResponse({
        data: [
          {
            id: 'prod_starter',
            name: 'ForgePilot Starter',
            metadata: { forgepilot_plan: 'starter' },
            tax_code: STRIPE_PRODUCT_TAX_CODE,
          },
        ],
        has_more: false,
      });
    }
    if (call.method === 'GET' && url.pathname === '/v1/prices') {
      if (url.searchParams.get('product') === 'prod_starter') {
        return jsonResponse({
          data: [
            {
              id: 'price_wrong',
              active: true,
              lookup_key: 'forgepilot_starter_monthly',
              unit_amount: 1900,
              currency: 'usd',
              recurring: { interval: 'month', interval_count: 1 },
            },
          ],
          has_more: false,
        });
      }
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'POST' && url.pathname === '/v1/products') {
      return jsonResponse({ id: productIdForName(new URLSearchParams(call.body).get('name')) });
    }
    if (call.method === 'POST' && url.pathname === '/v1/prices') {
      return jsonResponse({
        id: priceIdForProduct(new URLSearchParams(call.body).get('product')),
      });
    }
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });

  await assert.rejects(
    () => runStripeSetup({ secretKey: 'sk_test_setup_secret', fetchImpl }),
    (error: unknown) =>
      error instanceof StripeSetupError && /does not match the Starter plan/.test(error.message)
  );
  assert.equal(calls.some((call) => call.url.includes('/webhook_endpoints')), false);
  assert.equal(calls.some((call) => call.url.includes('/billing_portal')), false);
});

test('ensureCreditPackProductAndPrice refuses a recurring or wrong-amount lookup-key price', async () => {
  for (const badPrice of [
    { recurring: { interval: 'month', interval_count: 1 }, unit_amount: 1000 },
    { recurring: null, unit_amount: 500 },
  ]) {
    const { fetchImpl, calls } = fetchRecorder((call) => {
      const url = new URL(call.url);
      if (call.method === 'GET' && url.pathname === '/v1/products') {
        return jsonResponse({ data: [], has_more: false });
      }
      if (call.method === 'GET' && url.pathname === '/v1/prices') {
        if (url.searchParams.get('product') === 'prod_credits_10') {
          return jsonResponse({
            data: [
              {
                id: 'price_pack_wrong',
                active: true,
                lookup_key: 'forgepilot_credits_10',
                currency: 'usd',
                ...badPrice,
              },
            ],
            has_more: false,
          });
        }
        return jsonResponse({ data: [], has_more: false });
      }
      if (call.method === 'POST' && url.pathname === '/v1/products') {
        return jsonResponse({ id: productIdForName(new URLSearchParams(call.body).get('name')) });
      }
      throw new Error(`unexpected call ${call.method} ${call.url}`);
    });
    await assert.rejects(
      () =>
        ensureCreditPackProductAndPrice(
          CREDIT_PACK_SETUPS.credits_10,
          'sk_test_setup_secret',
          fetchImpl
        ),
      (error: unknown) =>
        error instanceof StripeSetupError &&
        /does not match the 10 Credits credit pack/.test(error.message)
    );
    assert.equal(
      calls.some((call) => call.method === 'POST' && call.url.endsWith('/v1/prices')),
      false,
      'a mismatched price is never replaced silently'
    );
  }
});

test('a Cloudflare secret upload refusal names the setting and never echoes a secret value', async () => {
  const { fetchImpl, calls } = fetchRecorder((call) => {
    const url = new URL(call.url);
    if (call.method === 'GET' && url.pathname === '/v1/products') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && url.pathname === '/v1/prices') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({
        data: [{ id: 'we_old', url: DEFAULT_BILLING_WEBHOOK_URL }],
        has_more: false,
      });
    }
    if (call.method === 'GET' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'POST' && url.pathname === '/v1/products') {
      return jsonResponse({ id: productIdForName(new URLSearchParams(call.body).get('name')) });
    }
    if (call.method === 'POST' && url.pathname === '/v1/prices') {
      return jsonResponse({
        id: priceIdForProduct(new URLSearchParams(call.body).get('product')),
      });
    }
    if (call.method === 'POST' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({ id: 'we_new', secret: 'whsec_setup_created_secret' });
    }
    if (call.method === 'POST' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({ id: 'bpc_new', is_default: true });
    }
    if (call.method === 'PUT' && url.pathname.endsWith('/secrets')) {
      return jsonResponse(
        { success: false, errors: [{ message: 'Authentication error' }] },
        403
      );
    }
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });

  await assert.rejects(
    () =>
      runStripeSetup({
        secretKey: 'sk_test_setup_secret',
        worker: { accountId: 'acct_123', apiToken: 'cf_token_123', workerName: 'multi-agent1' },
        fetchImpl,
      }),
    (error: unknown) => {
      assert.ok(error instanceof StripeSetupError);
      assert.match(error.message, /STRIPE_SECRET_KEY Worker secret: Authentication error/);
      assert.doesNotMatch(error.message, /sk_test_setup_secret/);
      assert.doesNotMatch(error.message, /whsec_setup_created_secret/);
      return true;
    }
  );
  assert.equal(
    calls.some((call) => call.method === 'DELETE'),
    false,
    'the old webhook endpoint stays live when the secret upload fails'
  );
});

test('runStripeSetup uploads the new webhook secret before removing the old endpoint', async () => {
  const { fetchImpl, calls } = fetchRecorder((call) => {
    const url = new URL(call.url);
    if (call.method === 'GET' && url.pathname === '/v1/products') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && url.pathname === '/v1/prices') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'GET' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({
        data: [
          { id: 'we_old', url: DEFAULT_BILLING_WEBHOOK_URL },
          { id: 'we_other', url: 'https://example.test/other-webhook' },
        ],
        has_more: false,
      });
    }
    if (call.method === 'GET' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({ data: [], has_more: false });
    }
    if (call.method === 'POST' && url.pathname === '/v1/products') {
      return jsonResponse({ id: productIdForName(new URLSearchParams(call.body).get('name')) });
    }
    if (call.method === 'POST' && url.pathname === '/v1/prices') {
      return jsonResponse({
        id: priceIdForProduct(new URLSearchParams(call.body).get('product')),
      });
    }
    if (call.method === 'POST' && url.pathname === '/v1/webhook_endpoints') {
      return jsonResponse({ id: 'we_new', secret: 'whsec_rotation_secret' });
    }
    if (call.method === 'POST' && url.pathname === '/v1/billing_portal/configurations') {
      return jsonResponse({ id: 'bpc_new', is_default: true });
    }
    if (call.method === 'PUT' && url.pathname.endsWith('/secrets')) {
      return jsonResponse({ success: true, result: {} });
    }
    if (call.method === 'DELETE' && url.pathname === '/v1/webhook_endpoints/we_old') {
      return jsonResponse({ id: 'we_old', deleted: true });
    }
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });

  const summary = await runStripeSetup({
    secretKey: 'sk_test_setup_secret',
    worker: { accountId: 'acct_123', apiToken: 'cf_token_123', workerName: 'multi-agent1' },
    fetchImpl,
  });
  assert.equal(summary.webhook.endpointId, 'we_new');
  assert.deepEqual(summary.webhook.previousEndpointIds, ['we_old']);

  const createIndex = calls.findIndex(
    (call) => call.method === 'POST' && call.url.endsWith('/v1/webhook_endpoints')
  );
  const putIndexes = calls
    .map((call, index) => (call.method === 'PUT' ? index : -1))
    .filter((index) => index >= 0);
  const deleteIndex = calls.findIndex((call) => call.method === 'DELETE');
  assert.ok(createIndex >= 0 && putIndexes.length === 9 && deleteIndex >= 0);
  assert.ok(createIndex < putIndexes[0], 'the endpoint is created before the upload');
  assert.ok(putIndexes[putIndexes.length - 1] < deleteIndex, 'secrets upload before the old endpoint is removed');
  const uploads = new Map<string, string>();
  for (const index of putIndexes) {
    const body = JSON.parse(calls[index].body) as { name: string; text: string };
    uploads.set(body.name, body.text);
  }
  assert.equal(uploads.get('STRIPE_WEBHOOK_SECRET'), 'whsec_rotation_secret');
  assert.equal(calls[deleteIndex].url.endsWith('/v1/webhook_endpoints/we_old'), true);
  assert.equal(calls.some((call) => call.url.includes('we_other')), false);
});

test('runStripeSetup refuses a live Stripe key unless allowLive is set', async () => {
  const { fetchImpl, calls } = fetchRecorder(() => {
    throw new Error('no Stripe call is expected');
  });
  await assert.rejects(
    () => runStripeSetup({ secretKey: 'sk_live_setup_secret', fetchImpl }),
    (error: unknown) =>
      error instanceof StripeSetupError && /live Stripe account/.test(error.message)
  );
  assert.equal(calls.length, 0);
});
