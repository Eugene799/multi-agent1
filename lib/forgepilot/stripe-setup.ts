import {
  CREDIT_PACK_IDS,
  CREDIT_PACKS,
  PAID_PLAN_IDS,
  PLANS,
  creditPackPriceEnvName,
  priceEnvNameForPlan,
  type CreditPackId,
  type PaidPlanId,
} from './plans';

/**
 * One-command Stripe billing setup for ForgePilot, used by
 * `scripts/setup-stripe-billing.ts`. Every step is safe to repeat: existing
 * products, matching prices and the default Customer Portal configuration are
 * reused. The webhook endpoint for the app is recreated so the script always
 * holds the signing secret to upload to the Worker.
 */

export const STRIPE_SETUP_API_BASE = 'https://api.stripe.com/v1';
export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
export const DEFAULT_BILLING_WEBHOOK_URL = 'https://network-x-ai.win/api/billing/webhook';
export const SETUP_TIMEOUT_MS = 30_000;
export const BILLING_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.expired',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
] as const;

/**
 * Stripe's product tax code for SaaS for business use. New Stripe accounts
 * enable Managed Payments by default, and Checkout refuses a product without
 * an eligible tax code (it returns "the product tax code is missing").
 */
export const STRIPE_PRODUCT_TAX_CODE = 'txcd_10103001';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class StripeSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeSetupError';
  }
}

export interface PlanSetup {
  plan: PaidPlanId;
  productName: string;
  lookupKey: string;
}

export const PLAN_SETUPS: Record<PaidPlanId, PlanSetup> = {
  basic: {
    plan: 'basic',
    productName: 'ForgePilot Basic',
    lookupKey: 'forgepilot_basic_monthly',
  },
  plus: {
    plan: 'plus',
    productName: 'ForgePilot Plus',
    lookupKey: 'forgepilot_plus_monthly',
  },
  starter: {
    plan: 'starter',
    productName: 'ForgePilot Starter',
    lookupKey: 'forgepilot_starter_monthly',
  },
  pro: {
    plan: 'pro',
    productName: 'ForgePilot Pro',
    lookupKey: 'forgepilot_pro_monthly',
  },
};

export interface CreditPackSetup {
  pack: CreditPackId;
  productName: string;
  lookupKey: string;
}

export const CREDIT_PACK_SETUPS: Record<CreditPackId, CreditPackSetup> = {
  credits_10: {
    pack: 'credits_10',
    productName: 'ForgePilot 10 Credits',
    lookupKey: 'forgepilot_credits_10',
  },
  credits_50: {
    pack: 'credits_50',
    productName: 'ForgePilot 50 Credits',
    lookupKey: 'forgepilot_credits_50',
  },
  credits_150: {
    pack: 'credits_150',
    productName: 'ForgePilot 150 Credits',
    lookupKey: 'forgepilot_credits_150',
  },
};

interface StripeProduct {
  id?: unknown;
  name?: unknown;
  metadata?: unknown;
  tax_code?: unknown;
}

interface StripePrice {
  id?: unknown;
  active?: unknown;
  lookup_key?: unknown;
  currency?: unknown;
  unit_amount?: unknown;
  recurring?: unknown;
}

interface StripeList<T> {
  data?: T[];
  has_more?: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function stripeCall(
  secretKey: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: URLSearchParams | undefined,
  fetchImpl: FetchLike
): Promise<Record<string, unknown>> {
  const label = `${method} ${path.split('?')[0]}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETUP_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${STRIPE_SETUP_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        ...(method === 'POST'
          ? { 'Content-Type': 'application/x-www-form-urlencoded' }
          : {}),
      },
      body: method === 'POST' ? (params?.toString() ?? '') : undefined,
      signal: controller.signal,
    });
    const raw = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = record(JSON.parse(raw)) ?? {};
    } catch {
      // Keep the empty object so a non-JSON answer is reported by status.
    }
    if (!response.ok) {
      const error = record(parsed.error) ?? {};
      throw new StripeSetupError(
        text(error.message) || `Stripe answered HTTP ${response.status} for ${label}.`
      );
    }
    return parsed;
  } catch (error) {
    if (error instanceof StripeSetupError) throw error;
    if (controller.signal.aborted) {
      throw new StripeSetupError(`Stripe did not answer in ${SETUP_TIMEOUT_MS / 1000} s for ${label}.`);
    }
    throw new StripeSetupError(`Stripe could not be reached for ${label}.`);
  } finally {
    clearTimeout(timer);
  }
}

async function stripeListAll<T>(
  secretKey: string,
  path: string,
  query: Record<string, string>,
  fetchImpl: FetchLike,
  maxPages = 10
): Promise<T[]> {
  const items: T[] = [];
  let startingAfter = '';
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({ ...query, limit: '100' });
    if (startingAfter) params.set('starting_after', startingAfter);
    const response = await stripeCall(
      secretKey,
      'GET',
      `${path}?${params.toString()}`,
      undefined,
      fetchImpl
    );
    const list = response as StripeList<T>;
    const data = Array.isArray(list.data) ? list.data : [];
    items.push(...data);
    if (!list.has_more || data.length === 0) break;
    const last = record(data[data.length - 1]);
    const lastId = text(last?.id);
    if (!lastId) break;
    startingAfter = lastId;
  }
  return items;
}

export interface PlanProvisionResult {
  plan: PaidPlanId;
  productId: string;
  priceId: string;
  productCreated: boolean;
  priceCreated: boolean;
}

/** Finds or creates the product and monthly USD price for one paid plan. */
export async function ensurePlanProductAndPrice(
  setup: PlanSetup,
  secretKey: string,
  fetchImpl: FetchLike = fetch,
  log: (line: string) => void = () => {}
): Promise<PlanProvisionResult> {
  const definition = PLANS[setup.plan];
  const products = await stripeListAll<StripeProduct>(
    secretKey,
    '/products',
    { active: 'true' },
    fetchImpl
  );
  let product = products.find(
    (item) => text(record(item.metadata)?.forgepilot_plan) === setup.plan
  );
  if (!product) product = products.find((item) => text(item.name) === setup.productName);
  let productId = text(product?.id);
  let productCreated = false;
  if (!productId) {
    const params = new URLSearchParams();
    params.set('name', setup.productName);
    params.set('metadata[forgepilot_plan]', setup.plan);
    params.set('tax_code', STRIPE_PRODUCT_TAX_CODE);
    const created = await stripeCall(secretKey, 'POST', '/products', params, fetchImpl);
    productId = text(created.id);
    if (!productId) {
      throw new StripeSetupError(`Stripe returned no product id for ${setup.productName}.`);
    }
    productCreated = true;
    log(`Created Stripe product: ${setup.productName} (${productId})`);
  } else {
    log(`Reusing Stripe product: ${setup.productName} (${productId})`);
  }

  // Products created before this setup, or with another tax code, get
  // ForgePilot's SaaS business-use code so Checkout works on accounts where
  // Stripe enables Managed Payments by default.
  if (product && text(product.tax_code) !== STRIPE_PRODUCT_TAX_CODE) {
    const params = new URLSearchParams();
    params.set('tax_code', STRIPE_PRODUCT_TAX_CODE);
    await stripeCall(
      secretKey,
      'POST',
      `/products/${encodeURIComponent(productId)}`,
      params,
      fetchImpl
    );
    log(
      `Updated Stripe product tax code: ${setup.productName} (${productId}) (${STRIPE_PRODUCT_TAX_CODE}, SaaS business use).`
    );
  }

  const prices = await stripeListAll<StripePrice>(
    secretKey,
    '/prices',
    { product: productId, active: 'true' },
    fetchImpl
  );
  const matchesPrice = (price: StripePrice): boolean => {
    const recurring = record(price.recurring);
    const intervalCount =
      typeof recurring?.interval_count === 'number' ? recurring.interval_count : 1;
    return (
      price.unit_amount === definition.priceMonthlyUsd * 100 &&
      text(price.currency).toLowerCase() === 'usd' &&
      text(recurring?.interval) === 'month' &&
      intervalCount === 1
    );
  };
  const keyed = prices.find((price) => text(price.lookup_key) === setup.lookupKey);
  if (keyed && !matchesPrice(keyed)) {
    throw new StripeSetupError(
      `The Stripe price with lookup key ${setup.lookupKey} (${text(keyed.id)}) does not match the ${definition.name} plan ($${definition.priceMonthlyUsd} USD per month). Fix or archive that price, then run the setup again.`
    );
  }
  let price: StripePrice | undefined = keyed ?? prices.find(matchesPrice);
  let priceCreated = false;
  if (!price) {
    const params = new URLSearchParams();
    params.set('product', productId);
    params.set('unit_amount', String(definition.priceMonthlyUsd * 100));
    params.set('currency', 'usd');
    params.set('recurring[interval]', 'month');
    params.set('lookup_key', setup.lookupKey);
    params.set('nickname', `${definition.name} monthly`);
    params.set('metadata[forgepilot_plan]', setup.plan);
    price = (await stripeCall(secretKey, 'POST', '/prices', params, fetchImpl)) as StripePrice;
    priceCreated = true;
  }
  const priceId = text(price.id);
  if (!priceId) {
    throw new StripeSetupError(`Stripe returned no price id for the ${definition.name} plan.`);
  }
  log(
    `${priceCreated ? 'Created' : 'Reusing'} Stripe price: ${definition.name} $${definition.priceMonthlyUsd} USD / month (${priceId})`
  );
  return { plan: setup.plan, productId, priceId, productCreated, priceCreated };
}

export interface CreditPackProvisionResult {
  pack: CreditPackId;
  productId: string;
  priceId: string;
  productCreated: boolean;
  priceCreated: boolean;
}

export type CreditPackProvisionResults = Record<CreditPackId, CreditPackProvisionResult>;

/** Finds or creates the product and one-time USD price for one credit pack. */
export async function ensureCreditPackProductAndPrice(
  setup: CreditPackSetup,
  secretKey: string,
  fetchImpl: FetchLike = fetch,
  log: (line: string) => void = () => {}
): Promise<CreditPackProvisionResult> {
  const definition = CREDIT_PACKS[setup.pack];
  const products = await stripeListAll<StripeProduct>(
    secretKey,
    '/products',
    { active: 'true' },
    fetchImpl
  );
  let product = products.find(
    (item) => text(record(item.metadata)?.forgepilot_pack) === setup.pack
  );
  if (!product) product = products.find((item) => text(item.name) === setup.productName);
  let productId = text(product?.id);
  let productCreated = false;
  if (!productId) {
    const params = new URLSearchParams();
    params.set('name', setup.productName);
    params.set('metadata[forgepilot_pack]', setup.pack);
    params.set('metadata[forgepilot_kind]', 'credit_pack');
    params.set('tax_code', STRIPE_PRODUCT_TAX_CODE);
    const created = await stripeCall(secretKey, 'POST', '/products', params, fetchImpl);
    productId = text(created.id);
    if (!productId) {
      throw new StripeSetupError(
        `Stripe returned no product id for ${setup.productName}.`
      );
    }
    productCreated = true;
    log(`Created Stripe product: ${setup.productName} (${productId})`);
  } else {
    log(`Reusing Stripe product: ${setup.productName} (${productId})`);
  }

  if (product && text(product.tax_code) !== STRIPE_PRODUCT_TAX_CODE) {
    const params = new URLSearchParams();
    params.set('tax_code', STRIPE_PRODUCT_TAX_CODE);
    await stripeCall(
      secretKey,
      'POST',
      `/products/${encodeURIComponent(productId)}`,
      params,
      fetchImpl
    );
    log(
      `Updated Stripe product tax code: ${setup.productName} (${productId}) (${STRIPE_PRODUCT_TAX_CODE}, SaaS business use).`
    );
  }

  const prices = await stripeListAll<StripePrice>(
    secretKey,
    '/prices',
    { product: productId, active: 'true' },
    fetchImpl
  );
  const matchesPack = (price: StripePrice): boolean => {
    const recurring = record(price.recurring);
    return (
      price.unit_amount === definition.priceUsd * 100 &&
      text(price.currency).toLowerCase() === 'usd' &&
      !text(recurring?.interval)
    );
  };
  const keyed = prices.find((price) => text(price.lookup_key) === setup.lookupKey);
  if (keyed && !matchesPack(keyed)) {
    throw new StripeSetupError(
      `The Stripe price with lookup key ${setup.lookupKey} (${text(keyed.id)}) does not match the ${definition.name} credit pack ($${definition.priceUsd} USD one time). Fix or archive that price, then run the setup again.`
    );
  }
  let price: StripePrice | undefined = keyed ?? prices.find(matchesPack);
  let priceCreated = false;
  if (!price) {
    const params = new URLSearchParams();
    params.set('product', productId);
    params.set('unit_amount', String(definition.priceUsd * 100));
    params.set('currency', 'usd');
    params.set('lookup_key', setup.lookupKey);
    params.set('nickname', `${definition.name} one time`);
    params.set('metadata[forgepilot_pack]', setup.pack);
    params.set('metadata[forgepilot_kind]', 'credit_pack');
    price = (await stripeCall(secretKey, 'POST', '/prices', params, fetchImpl)) as StripePrice;
    priceCreated = true;
  }
  const priceId = text(price.id);
  if (!priceId) {
    throw new StripeSetupError(
      `Stripe returned no price id for the ${definition.name} credit pack.`
    );
  }
  log(
    `${priceCreated ? 'Created' : 'Reusing'} Stripe price: ${definition.name} $${definition.priceUsd} USD one time (${priceId})`
  );
  return { pack: setup.pack, productId, priceId, productCreated, priceCreated };
}

export interface WebhookProvisionResult {
  endpointId: string;
  url: string;
  events: string[];
  secret: string;
  replaced: number;
  /** Old endpoints for the same URL, removed after the new secret is live. */
  previousEndpointIds: string[];
}

/**
 * Creates a fresh webhook endpoint for the app URL. Stripe only shows a signing
 * secret when an endpoint is created, so this is how the script gets a secret
 * that is known to belong to the endpoint in use. Existing endpoints for the
 * URL stay in place until the new signing secret is uploaded to the Worker.
 */
export async function ensureBillingWebhook(
  secretKey: string,
  webhookUrl: string,
  fetchImpl: FetchLike = fetch,
  log: (line: string) => void = () => {}
): Promise<WebhookProvisionResult> {
  const existing = await stripeListAll<{ id?: unknown; url?: unknown }>(
    secretKey,
    '/webhook_endpoints',
    {},
    fetchImpl
  );
  const previousEndpointIds = existing
    .filter((endpoint) => text(endpoint.url) === webhookUrl)
    .map((endpoint) => text(endpoint.id))
    .filter((id) => id !== '');
  const params = new URLSearchParams();
  params.set('url', webhookUrl);
  params.set('description', 'ForgePilot billing (Checkout, subscriptions and credit packs)');
  for (const event of BILLING_WEBHOOK_EVENTS) params.append('enabled_events[]', event);
  const created = await stripeCall(secretKey, 'POST', '/webhook_endpoints', params, fetchImpl);
  const endpointId = text(created.id);
  const secret = text(created.secret);
  if (!endpointId || !secret) {
    throw new StripeSetupError(
      'Stripe returned a webhook endpoint without an id or signing secret.'
    );
  }
  log(
    `Created Stripe webhook endpoint: ${webhookUrl} (${endpointId}) with ${BILLING_WEBHOOK_EVENTS.length} events.`
  );
  return {
    endpointId,
    url: webhookUrl,
    events: [...BILLING_WEBHOOK_EVENTS],
    secret,
    replaced: previousEndpointIds.length,
    previousEndpointIds,
  };
}

/** Removes old endpoints for the app URL once the new signing secret is live. */
export async function retireOldWebhookEndpoints(
  secretKey: string,
  endpointIds: string[],
  fetchImpl: FetchLike = fetch,
  log: (line: string) => void = () => {}
): Promise<void> {
  for (const id of endpointIds) {
    await stripeCall(
      secretKey,
      'DELETE',
      `/webhook_endpoints/${encodeURIComponent(id)}`,
      undefined,
      fetchImpl
    );
    log(`Removed the previous Stripe webhook endpoint (${id}).`);
  }
}

export interface PortalProvisionResult {
  configurationId: string;
  created: boolean;
}

export type PlanProvisionResults = Record<PaidPlanId, PlanProvisionResult>;

export function portalConfigurationParams(plans: PlanProvisionResults): URLSearchParams {
  const params = new URLSearchParams();
  params.set('business_profile[headline]', 'ForgePilot billing');
  params.set('features[invoice_history][enabled]', 'true');
  params.set('features[payment_method_update][enabled]', 'true');
  params.set('features[subscription_cancel][enabled]', 'true');
  params.set('features[subscription_cancel][mode]', 'at_period_end');
  params.set('features[subscription_cancel][proration_behavior]', 'none');
  params.set('features[customer_update][enabled]', 'true');
  params.append('features[customer_update][allowed_updates][]', 'email');
  params.set('features[subscription_update][enabled]', 'true');
  params.append('features[subscription_update][default_allowed_updates][]', 'price');
  params.set('features[subscription_update][proration_behavior]', 'create_prorations');
  PAID_PLAN_IDS.forEach((planId, index) => {
    const plan = plans[planId];
    params.set(`features[subscription_update][products][${index}][product]`, plan.productId);
    params.append(`features[subscription_update][products][${index}][prices][]`, plan.priceId);
  });
  return params;
}

/**
 * Makes the default Customer Portal configuration handle card updates,
 * invoice history, cancellation and switching between any two paid plans.
 */
export async function ensureBillingPortal(
  secretKey: string,
  plans: PlanProvisionResults,
  fetchImpl: FetchLike = fetch,
  log: (line: string) => void = () => {}
): Promise<PortalProvisionResult> {
  const configurations = await stripeListAll<{ id?: unknown; is_default?: unknown }>(
    secretKey,
    '/billing_portal/configurations',
    {},
    fetchImpl
  );
  const current = configurations.find((configuration) => configuration.is_default === true);
  const params = portalConfigurationParams(plans);
  const currentId = text(current?.id);
  if (currentId) {
    const updated = await stripeCall(
      secretKey,
      'POST',
      `/billing_portal/configurations/${encodeURIComponent(currentId)}`,
      params,
      fetchImpl
    );
    const configurationId = text(updated.id) || currentId;
    log(`Updated the default Stripe Customer Portal configuration (${configurationId}).`);
    return { configurationId, created: false };
  }
  const fresh = await stripeCall(
    secretKey,
    'POST',
    '/billing_portal/configurations',
    params,
    fetchImpl
  );
  const configurationId = text(fresh.id);
  if (!configurationId) {
    throw new StripeSetupError('Stripe returned no Customer Portal configuration id.');
  }
  log(`Created the Stripe Customer Portal configuration (${configurationId}).`);
  return { configurationId, created: true };
}

export interface WorkerSecretTarget {
  accountId: string;
  apiToken: string;
  workerName: string;
}

/** Adds or replaces one Worker secret without touching the other secrets. */
export async function uploadWorkerSecret(
  target: WorkerSecretTarget,
  name: string,
  value: string,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(
      `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}/secrets`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${target.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name, text: value, type: 'secret_text' }),
      }
    );
  } catch {
    throw new StripeSetupError(`Cloudflare could not be reached for the ${name} Worker secret.`);
  }
  const raw = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = record(JSON.parse(raw)) ?? {};
  } catch {
    // Keep the empty object so a non-JSON answer is reported by status.
  }
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  const firstError = record(errors[0]);
  if (!response.ok || parsed.success === false) {
    throw new StripeSetupError(
      `Cloudflare refused the ${name} Worker secret: ${text(firstError?.message) || `HTTP ${response.status}`}.`
    );
  }
}

export interface StripeSetupSummary {
  plans: PlanProvisionResults;
  creditPacks: CreditPackProvisionResults;
  webhook: WebhookProvisionResult;
  portal: PortalProvisionResult;
  uploadedSecrets: string[];
  skippedSecrets: string[];
}

export interface StripeSetupOptions {
  secretKey: string;
  webhookUrl?: string;
  /** When null the Stripe side is set up and the Worker upload is skipped. */
  worker?: WorkerSecretTarget | null;
  /** Must be true to change a live Stripe account (sk_live_ or rk_live_). */
  allowLive?: boolean;
  fetchImpl?: FetchLike;
  log?: (line: string) => void;
}

export async function runStripeSetup(options: StripeSetupOptions): Promise<StripeSetupSummary> {
  if (/^(sk|rk)_live_/.test(options.secretKey) && !options.allowLive) {
    throw new StripeSetupError(
      'Refusing to change a live Stripe account without allowLive. Pass --live to confirm real charges.'
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? (() => {});
  const webhookUrl = options.webhookUrl ?? DEFAULT_BILLING_WEBHOOK_URL;
  const plans = {} as PlanProvisionResults;
  for (const planId of PAID_PLAN_IDS) {
    plans[planId] = await ensurePlanProductAndPrice(
      PLAN_SETUPS[planId],
      options.secretKey,
      fetchImpl,
      log
    );
  }
  const creditPacks = {} as CreditPackProvisionResults;
  for (const packId of CREDIT_PACK_IDS) {
    creditPacks[packId] = await ensureCreditPackProductAndPrice(
      CREDIT_PACK_SETUPS[packId],
      options.secretKey,
      fetchImpl,
      log
    );
  }
  const webhook = await ensureBillingWebhook(options.secretKey, webhookUrl, fetchImpl, log);
  const portal = await ensureBillingPortal(options.secretKey, plans, fetchImpl, log);
  const uploadedSecrets: string[] = [];
  const skippedSecrets: string[] = [];
  const workerSecrets: Array<[string, string]> = [
    ['STRIPE_SECRET_KEY', options.secretKey],
    ...PAID_PLAN_IDS.map(
      (planId): [string, string] => [priceEnvNameForPlan(planId), plans[planId].priceId]
    ),
    ...CREDIT_PACK_IDS.map(
      (packId): [string, string] => [creditPackPriceEnvName(packId), creditPacks[packId].priceId]
    ),
    ['STRIPE_WEBHOOK_SECRET', webhook.secret],
  ];
  if (options.worker) {
    for (const [name, value] of workerSecrets) {
      await uploadWorkerSecret(options.worker, name, value, fetchImpl);
      uploadedSecrets.push(name);
      log(`Uploaded Worker secret: ${name}`);
    }
  } else {
    for (const [name] of workerSecrets) skippedSecrets.push(name);
    if (webhook.previousEndpointIds.length > 0) {
      log(
        `Kept ${webhook.previousEndpointIds.length} previous webhook endpoint(s) live until the new signing secret is uploaded.`
      );
    }
  }
  // The old endpoints for this URL are removed only after the new signing
  // secret is uploaded. If the upload fails or is skipped, they keep receiving
  // events that the Worker can still verify with its current signing secret.
  if (options.worker) {
    await retireOldWebhookEndpoints(
      options.secretKey,
      webhook.previousEndpointIds,
      fetchImpl,
      log
    );
  }
  return { plans, creditPacks, webhook, portal, uploadedSecrets, skippedSecrets };
}
