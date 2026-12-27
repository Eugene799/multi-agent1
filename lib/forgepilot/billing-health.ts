import {
  STRIPE_API_BASE,
  isTestStripeKey,
  priceIdForCreditPack,
  priceIdForPlan,
  testBillingBlockedForRequest,
  type BillingConfig,
} from './billing';
import {
  CREDIT_PACKS,
  CREDIT_PACK_IDS,
  PAID_PLAN_IDS,
  PLANS,
  creditPackPriceEnvName,
  priceEnvNameForPlan,
  type CreditPackId,
  type PaidPlanId,
} from './plans';
import { BILLING_WEBHOOK_EVENTS } from './stripe-setup';

/**
 * A safe live billing check runs at most once a day from the cron, and an
 * admin can run it on demand. The Checkout test only creates and expires an
 * unpaid session; it never collects a card or creates a charge.
 */
export const BILLING_HEALTH_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** One daily run plus eight missed 15-minute cron slots. */
export const BILLING_HEALTH_STALE_MS = 26 * 60 * 60 * 1000;
export const BILLING_HEALTH_REQUEST_TIMEOUT_MS = 8_000;
export const BILLING_HEALTH_NOTICE_TIMEOUT_MS = 12_000;
export const BILLING_HEALTH_POLL_INTERVAL_MS = 500;
export const BILLING_WEBHOOK_PATH = '/api/billing/webhook';
export const BILLING_HEALTH_CHECKOUT_KIND = 'billing_health_check';

export type BillingHealthMode = 'live' | 'test' | 'unconfigured';
export type BillingHealthOutcome = 'ok' | 'failed';
export type BillingHealthState =
  | 'not_configured'
  | 'not_checked'
  | 'ok'
  | 'failed'
  | 'stale';

export interface BillingPriceCheck {
  envName: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface BillingHealthChecks {
  config: { ok: boolean; detail: string; missing: string[] };
  key: {
    ok: boolean;
    detail: string;
    mode: BillingHealthMode;
    chargesEnabled: boolean | null;
    livemodeMatches: boolean | null;
  };
  prices: {
    ok: boolean;
    detail: string;
    active: number;
    total: number;
    items: BillingPriceCheck[];
  };
  portal: {
    ok: boolean;
    detail: string;
    active: boolean;
    isDefault: boolean;
    missingPlans: string[];
  };
  notices: {
    ok: boolean;
    detail: string;
    endpointEnabled: boolean;
    endpointUrlMatches: boolean;
    missingEvents: string[];
    testNoticeProcessed: boolean;
  };
  checkout: {
    ok: boolean;
    detail: string;
    created: boolean;
    expired: boolean;
    charged: boolean;
  };
}

export interface BillingHealthCheckResult {
  checkedAt: string;
  durationMs: number;
  mode: BillingHealthMode;
  outcome: BillingHealthOutcome;
  checks: BillingHealthChecks;
  warnings: string[];
}

export interface BillingHealthSnapshot {
  state: BillingHealthState;
  configured: boolean;
  mode: BillingHealthMode;
  missingConfig: string[];
  lastCheckedAt: string | null;
  outcome: BillingHealthOutcome | null;
  ageSeconds: number | null;
  stale: boolean;
  checks: {
    config: boolean;
    key: boolean;
    prices: boolean;
    portal: boolean;
    notices: boolean;
    checkout: boolean;
  } | null;
  warnings: string[];
}

export interface BillingHealthInput {
  config: BillingConfig;
  origin: string;
}

export interface BillingHealthOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readProcessedEvent?: (eventId: string) => Promise<boolean>;
  requestTimeoutMs?: number;
  noticeTimeoutMs?: number;
  pollIntervalMs?: number;
}

class BillingHealthStripeError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'BillingHealthStripeError';
  }
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function objectList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value
        .map(record)
        .filter((item): item is Record<string, unknown> => item !== null)
    : [];
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function safeOrigin(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch {
    // Keep the trimmed fallback so a malformed APP_URL fails the check clearly.
  }
  return raw.trim().replace(/\/+$/, '');
}

function normalizedEndpointUrl(raw: string | null): string {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

function modeForConfig(config: BillingConfig): BillingHealthMode {
  if (!config.secretKey) return 'unconfigured';
  return isTestStripeKey(config.secretKey) ? 'test' : 'live';
}

function stripeFailureMessage(status: number): string {
  if (status === 401) return 'Stripe rejected the API key.';
  if (status === 403) return 'The Stripe key does not have permission for this check.';
  if (status === 404) return 'Stripe could not find the requested object.';
  if (status === 429) return 'Stripe rate-limited the request.';
  if (status >= 500) return 'Stripe is temporarily unavailable.';
  return `Stripe answered HTTP ${status}.`;
}

function failureReason(error: unknown): string {
  if (error instanceof BillingHealthStripeError) return error.message;
  return 'The check could not finish.';
}

async function stripeRequest(
  fetchImpl: typeof fetch,
  secretKey: string,
  method: 'GET' | 'POST',
  path: string,
  timeoutMs: number,
  params?: URLSearchParams
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${STRIPE_API_BASE}${path}`, {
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
      // An empty object lets the HTTP status below carry the failure.
    }
    if (!response.ok) {
      throw new BillingHealthStripeError(
        stripeFailureMessage(response.status),
        response.status
      );
    }
    return parsed;
  } catch (error) {
    if (error instanceof BillingHealthStripeError) throw error;
    if (controller.signal.aborted) {
      throw new BillingHealthStripeError(
        `Stripe did not answer in ${timeoutMs / 1000} s.`,
        504
      );
    }
    throw new BillingHealthStripeError('Stripe could not be reached.', 502);
  } finally {
    clearTimeout(timer);
  }
}

type PriceSpec =
  | {
      kind: 'plan';
      plan: PaidPlanId;
      envName: string;
      label: string;
      priceId?: string;
    }
  | {
      kind: 'pack';
      pack: CreditPackId;
      envName: string;
      label: string;
      priceId?: string;
    };

function priceSpecs(config: BillingConfig): PriceSpec[] {
  return [
    ...PAID_PLAN_IDS.map(
      (plan): PriceSpec => ({
        kind: 'plan',
        plan,
        envName: priceEnvNameForPlan(plan),
        label: `${PLANS[plan].name} monthly`,
        priceId: priceIdForPlan(plan, config),
      })
    ),
    ...CREDIT_PACK_IDS.map(
      (pack): PriceSpec => ({
        kind: 'pack',
        pack,
        envName: creditPackPriceEnvName(pack),
        label: CREDIT_PACKS[pack].name,
        priceId: priceIdForCreditPack(pack, config),
      })
    ),
  ];
}

function skippedPriceChecks(
  specs: PriceSpec[],
  detail: string
): BillingPriceCheck[] {
  return specs.map((spec) => ({
    envName: spec.envName,
    label: spec.label,
    ok: false,
    detail,
  }));
}

async function checkPrice(
  spec: PriceSpec,
  secretKey: string,
  expectedLivemode: boolean,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<BillingPriceCheck> {
  if (!spec.priceId) {
    return {
      envName: spec.envName,
      label: spec.label,
      ok: false,
      detail: `${spec.envName} is not set.`,
    };
  }
  try {
    const price = await stripeRequest(
      fetchImpl,
      secretKey,
      'GET',
      `/prices/${encodeURIComponent(spec.priceId)}`,
      timeoutMs
    );
    const active = price.active === true;
    const currency = (text(price.currency) ?? '').toLowerCase();
    const recurring = record(price.recurring);
    const otherMode =
      typeof price.livemode === 'boolean' && price.livemode !== expectedLivemode;
    let matches = false;
    let expected = '';
    if (spec.kind === 'plan') {
      const definition = PLANS[spec.plan];
      const intervalCount =
        typeof recurring?.interval_count === 'number'
          ? recurring.interval_count
          : 1;
      matches =
        active &&
        price.unit_amount === definition.priceMonthlyUsd * 100 &&
        currency === 'usd' &&
        text(recurring?.interval) === 'month' &&
        intervalCount === 1 &&
        !otherMode;
      expected = `an active monthly USD price of $${definition.priceMonthlyUsd}`;
    } else {
      const definition = CREDIT_PACKS[spec.pack];
      matches =
        active &&
        price.unit_amount === definition.priceUsd * 100 &&
        currency === 'usd' &&
        !text(recurring?.interval) &&
        !otherMode;
      expected = `an active one-time USD price of $${definition.priceUsd}`;
    }
    if (!matches) {
      return {
        envName: spec.envName,
        label: spec.label,
        ok: false,
        detail: otherMode
          ? 'This price belongs to the other Stripe mode.'
          : `The Stripe price must be ${expected} to match the app.`,
      };
    }
    return {
      envName: spec.envName,
      label: spec.label,
      ok: true,
      detail:
        spec.kind === 'plan'
          ? `Active monthly USD price of $${PLANS[spec.plan].priceMonthlyUsd}.`
          : `Active one-time USD price of $${CREDIT_PACKS[spec.pack].priceUsd}.`,
    };
  } catch (error) {
    return {
      envName: spec.envName,
      label: spec.label,
      ok: false,
      detail:
        error instanceof BillingHealthStripeError && error.status === 404
          ? 'Stripe could not find this configured price.'
          : failureReason(error),
    };
  }
}

async function checkStripeKey(
  config: BillingConfig,
  origin: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<BillingHealthChecks['key']> {
  const mode = modeForConfig(config);
  if (!config.secretKey) {
    return {
      ok: false,
      detail: 'STRIPE_SECRET_KEY is not set.',
      mode,
      chargesEnabled: null,
      livemodeMatches: null,
    };
  }
  if (testBillingBlockedForRequest(config, `${safeOrigin(origin)}/api/admin/billing/health`)) {
    return {
      ok: false,
      detail: 'The live site uses a Stripe test key, so Checkout is blocked.',
      mode,
      chargesEnabled: null,
      livemodeMatches: null,
    };
  }
  const expectedLivemode = mode === 'live';
  try {
    const [balance, account] = await Promise.all([
      stripeRequest(fetchImpl, config.secretKey, 'GET', '/balance', timeoutMs),
      stripeRequest(fetchImpl, config.secretKey, 'GET', '/account', timeoutMs),
    ]);
    const livemode =
      typeof balance.livemode === 'boolean' ? balance.livemode : null;
    const livemodeMatches = livemode === expectedLivemode;
    const chargesEnabled = account.charges_enabled === true;
    const hasAccount = Boolean(text(account.id));
    const ok = livemodeMatches && chargesEnabled && hasAccount;
    let detail: string;
    if (!hasAccount) {
      detail = 'Stripe returned an unexpected account response.';
    } else if (!livemodeMatches) {
      detail = 'The Stripe key mode does not match the Stripe account mode.';
    } else if (!chargesEnabled) {
      detail = 'The Stripe account cannot accept charges yet.';
    } else {
      detail = `The ${mode === 'live' ? 'live' : 'test'} Stripe key works and the account can accept charges.`;
    }
    return { ok, detail, mode, chargesEnabled, livemodeMatches };
  } catch (error) {
    return {
      ok: false,
      detail: `Stripe key check failed: ${failureReason(error)}`,
      mode,
      chargesEnabled: null,
      livemodeMatches: null,
    };
  }
}

async function checkPrices(
  config: BillingConfig,
  expectedLivemode: boolean,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<BillingHealthChecks['prices']> {
  const specs = priceSpecs(config);
  const secretKey = config.secretKey;
  const items = secretKey
    ? await Promise.all(
        specs.map((spec) =>
          checkPrice(spec, secretKey, expectedLivemode, fetchImpl, timeoutMs)
        )
      )
    : skippedPriceChecks(specs, 'STRIPE_SECRET_KEY is not set.');
  const active = items.filter((item) => item.ok).length;
  const ok = items.length === specs.length && active === items.length;
  return {
    ok,
    detail: ok
      ? `All ${items.length} prices are active and match the app.`
      : `${active} of ${items.length} prices are active and match the app.`,
    active,
    total: items.length,
    items,
  };
}

async function checkPortal(
  config: BillingConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<BillingHealthChecks['portal']> {
  if (!config.secretKey) {
    return {
      ok: false,
      detail: 'STRIPE_SECRET_KEY is not set.',
      active: false,
      isDefault: false,
      missingPlans: [],
    };
  }
  try {
    const body = await stripeRequest(
      fetchImpl,
      config.secretKey,
      'GET',
      '/billing_portal/configurations?limit=100&expand[]=data.features.subscription_update.products',
      timeoutMs
    );
    const configurations = objectList(body.data);
    const current = configurations.find(
      (entry) => entry.is_default === true && entry.active === true
    );
    if (!current) {
      return {
        ok: false,
        detail: 'No active default customer portal configuration was found.',
        active: false,
        isDefault: false,
        missingPlans: [],
      };
    }
    const features = record(current.features) ?? {};
    const invoiceHistory = record(features.invoice_history)?.enabled === true;
    const paymentUpdate =
      record(features.payment_method_update)?.enabled === true;
    const cancelEnabled =
      record(features.subscription_cancel)?.enabled === true;
    const customerUpdate = record(features.customer_update);
    const emailUpdate =
      customerUpdate?.enabled === true &&
      stringList(customerUpdate.allowed_updates).includes('email');
    const subscriptionUpdate = record(features.subscription_update);
    const updateEnabled = subscriptionUpdate?.enabled === true;
    const allowedUpdates = stringList(subscriptionUpdate?.default_allowed_updates);
    const allowedPriceIds = new Set<string>();
    for (const productEntry of objectList(subscriptionUpdate?.products)) {
      for (const priceEntry of Array.isArray(productEntry.prices)
        ? productEntry.prices
        : []) {
        if (typeof priceEntry === 'string' && priceEntry.trim()) {
          allowedPriceIds.add(priceEntry.trim());
        } else {
          const id = text(record(priceEntry)?.id);
          if (id) allowedPriceIds.add(id);
        }
      }
    }
    const missingPlans = PAID_PLAN_IDS.filter((plan) => {
      const priceId = priceIdForPlan(plan, config);
      return !priceId || !allowedPriceIds.has(priceId);
    }).map((plan) => PLANS[plan].name);
    const missingFeatures: string[] = [];
    if (!invoiceHistory) missingFeatures.push('invoice history');
    if (!paymentUpdate) missingFeatures.push('card update');
    if (!cancelEnabled) missingFeatures.push('cancellation');
    if (!emailUpdate) missingFeatures.push('email update');
    if (!updateEnabled || !allowedUpdates.includes('price')) {
      missingFeatures.push('plan switching');
    }
    const ok = missingFeatures.length === 0 && missingPlans.length === 0;
    const problems = [
      ...missingFeatures,
      ...missingPlans.map((plan) => `${plan} plan switch`),
    ];
    return {
      ok,
      detail: ok
        ? 'The default customer portal is active with card update, invoices, cancellation and all four plan switches.'
        : `The customer portal is incomplete: ${problems.join(', ')}.`,
      active: current.active === true,
      isDefault: current.is_default === true,
      missingPlans,
    };
  } catch (error) {
    return {
      ok: false,
      detail: `Customer portal check failed: ${failureReason(error)}`,
      active: false,
      isDefault: false,
      missingPlans: [],
    };
  }
}

interface WebhookEndpointCheck {
  ok: boolean;
  detail: string;
  endpointEnabled: boolean;
  endpointUrlMatches: boolean;
  missingEvents: string[];
}

async function checkWebhookEndpoint(
  config: BillingConfig,
  origin: string,
  expectedLivemode: boolean,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<WebhookEndpointCheck> {
  const missingAll = [...BILLING_WEBHOOK_EVENTS];
  if (!config.secretKey) {
    return {
      ok: false,
      detail: 'STRIPE_SECRET_KEY is not set.',
      endpointEnabled: false,
      endpointUrlMatches: false,
      missingEvents: missingAll,
    };
  }
  const expectedUrl = `${safeOrigin(origin)}${BILLING_WEBHOOK_PATH}`;
  try {
    const body = await stripeRequest(
      fetchImpl,
      config.secretKey,
      'GET',
      '/webhook_endpoints?limit=100',
      timeoutMs
    );
    const endpoints = objectList(body.data);
    const matchingUrl = endpoints.filter(
      (entry) =>
        normalizedEndpointUrl(text(entry.url)) ===
        normalizedEndpointUrl(expectedUrl)
    );
    if (matchingUrl.length === 0) {
      return {
        ok: false,
        detail: `No Stripe webhook endpoint points to ${expectedUrl}.`,
        endpointEnabled: false,
        endpointUrlMatches: false,
        missingEvents: missingAll,
      };
    }
    const enabled = matchingUrl.filter(
      (entry) =>
        entry.status === 'enabled' &&
        (typeof entry.livemode !== 'boolean' ||
          entry.livemode === expectedLivemode)
    );
    if (enabled.length === 0) {
      return {
        ok: false,
        detail:
          'The Stripe webhook endpoint for billing is disabled or belongs to the other Stripe mode.',
        endpointEnabled: false,
        endpointUrlMatches: true,
        missingEvents: missingAll,
      };
    }
    let bestMissing = missingAll;
    let bestEndpoint: Record<string, unknown> | null = null;
    for (const endpoint of enabled) {
      const events = new Set(stringList(endpoint.enabled_events));
      const missing = events.has('*')
        ? []
        : BILLING_WEBHOOK_EVENTS.filter((event) => !events.has(event));
      if (!bestEndpoint || missing.length < bestMissing.length) {
        bestEndpoint = endpoint;
        bestMissing = missing;
      }
    }
    if (!bestEndpoint) {
      return {
        ok: false,
        detail:
          'The Stripe webhook endpoint for billing is disabled or belongs to the other Stripe mode.',
        endpointEnabled: false,
        endpointUrlMatches: true,
        missingEvents: missingAll,
      };
    }
    if (bestMissing.length > 0) {
      return {
        ok: false,
        detail: `The enabled Stripe webhook endpoint is missing: ${bestMissing.join(', ')}. Run the billing setup again to update it.`,
        endpointEnabled: true,
        endpointUrlMatches: true,
        missingEvents: bestMissing,
      };
    }
    return {
      ok: true,
      detail: `The Stripe webhook endpoint is enabled with all ${BILLING_WEBHOOK_EVENTS.length} billing events.`,
      endpointEnabled: true,
      endpointUrlMatches: true,
      missingEvents: [],
    };
  } catch (error) {
    return {
      ok: false,
      detail: `Stripe webhook check failed: ${failureReason(error)}`,
      endpointEnabled: false,
      endpointUrlMatches: false,
      missingEvents: missingAll,
    };
  }
}

interface SafeCheckoutOutcome {
  check: BillingHealthChecks['checkout'];
  sessionId: string | null;
  noticeReady: boolean;
}

function skippedCheckout(detail: string): SafeCheckoutOutcome {
  return {
    check: { ok: false, detail, created: false, expired: false, charged: false },
    sessionId: null,
    noticeReady: false,
  };
}

async function readExpiredSession(
  socket: {
    fetchImpl: typeof fetch;
    secretKey: string;
    sessionId: string;
    timeoutMs: number;
    sleep: (ms: number) => Promise<void>;
  }
): Promise<{ expired: Record<string, unknown> | null; reason: string | null }> {
  let lastReason: string | null = null;
  const confirmFromRead = async (): Promise<Record<string, unknown> | null> => {
    try {
      const current = await stripeRequest(
        socket.fetchImpl,
        socket.secretKey,
        'GET',
        `/checkout/sessions/${encodeURIComponent(socket.sessionId)}`,
        socket.timeoutMs
      );
      const currentId = text(current.id);
      if (text(current.status) === 'expired' && (!currentId || currentId === socket.sessionId)) {
        return current;
      }
      return null;
    } catch (error) {
      lastReason = lastReason ?? failureReason(error);
      return null;
    }
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const expired = await stripeRequest(
        socket.fetchImpl,
        socket.secretKey,
        'POST',
        `/checkout/sessions/${encodeURIComponent(socket.sessionId)}/expire`,
        socket.timeoutMs
      );
      if (text(expired.status) === 'expired') {
        return { expired, reason: null };
      }
      lastReason = 'Stripe did not return an expired session.';
    } catch (error) {
      lastReason = failureReason(error);
    }
    // The expire call may have succeeded even when its reply was lost or
    // showed an error. Read the session back before retrying so an already
    // expired session is not reported as a failure. The caller still checks
    // the read for unpaid status, so a paid session is never treated as safe.
    const confirmed = await confirmFromRead();
    if (confirmed) return { expired: confirmed, reason: null };
    if (attempt === 0) await socket.sleep(250);
  }
  return { expired: null, reason: lastReason };
}

async function runSafeCheckoutTest(input: {
  config: BillingConfig;
  origin: string;
  expectedLivemode: boolean;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}): Promise<SafeCheckoutOutcome> {
  const secretKey = input.config.secretKey;
  const priceId = priceIdForPlan('basic', input.config);
  if (!secretKey || !priceId) {
    return skippedCheckout(
      'Not run because the Stripe key or Basic price is not configured.'
    );
  }
  const baseOrigin = safeOrigin(input.origin);
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set('success_url', `${baseOrigin}/?billing=health_check`);
  params.set('cancel_url', `${baseOrigin}/?billing=health_check`);
  params.set('client_reference_id', BILLING_HEALTH_CHECKOUT_KIND);
  params.set('metadata[kind]', BILLING_HEALTH_CHECKOUT_KIND);
  params.set('subscription_data[metadata][kind]', BILLING_HEALTH_CHECKOUT_KIND);

  let session: Record<string, unknown>;
  try {
    session = await stripeRequest(
      input.fetchImpl,
      secretKey,
      'POST',
      '/checkout/sessions',
      input.timeoutMs,
      params
    );
  } catch (error) {
    return skippedCheckout(
      `Stripe could not create the safe Checkout session: ${failureReason(error)}`
    );
  }
  const sessionId = text(session.id);
  const sessionUrl = text(session.url);
  const sessionMode = text(session.mode);
  const sessionStatus = text(session.status);
  const sessionLivemode =
    typeof session.livemode === 'boolean' ? session.livemode : null;
  const sessionPayment = text(session.payment_status);
  const created = Boolean(
    sessionId &&
      sessionUrl &&
      sessionMode === 'subscription' &&
      sessionStatus === 'open' &&
      (sessionLivemode === null || sessionLivemode === input.expectedLivemode) &&
      (sessionPayment === null || sessionPayment === 'unpaid')
  );
  if (!sessionId) {
    return skippedCheckout('Stripe did not return a safe Checkout session ID.');
  }
  if (!created) {
    // Never leave a session open just because its shape was unexpected.
    await readExpiredSession({
      fetchImpl: input.fetchImpl,
      secretKey,
      sessionId,
      timeoutMs: input.timeoutMs,
      sleep: input.sleep,
    });
    return skippedCheckout(
      'Stripe did not return an open unpaid test Checkout session.'
    );
  }
  const expiry = await readExpiredSession({
    fetchImpl: input.fetchImpl,
    secretKey,
    sessionId,
    timeoutMs: input.timeoutMs,
    sleep: input.sleep,
  });
  if (!expiry.expired) {
    return {
      check: {
        ok: false,
        detail: `The test Checkout session was created, but Stripe did not confirm it expired: ${expiry.reason ?? 'no answer'}.`,
        created: true,
        expired: false,
        charged: false,
      },
      sessionId,
      noticeReady: false,
    };
  }
  const expiredStatus = text(expiry.expired.status);
  const paymentStatus = text(expiry.expired.payment_status);
  const hasSubscription = Boolean(expiry.expired.subscription);
  const charged =
    hasSubscription ||
    (paymentStatus !== null && paymentStatus !== 'unpaid');
  const expired =
    expiredStatus === 'expired' && paymentStatus === 'unpaid' && !hasSubscription;
  if (!expired || charged) {
    return {
      check: {
        ok: false,
        detail:
          'The test Checkout session did not confirm as expired and unpaid. Do not use it.',
        created: true,
        expired: false,
        charged,
      },
      sessionId,
      noticeReady: false,
    };
  }
  return {
    check: {
      ok: true,
      detail: 'A Basic Checkout session was created and expired. No card was charged.',
      created: true,
      expired: true,
      charged: false,
    },
    sessionId,
    noticeReady: true,
  };
}

async function confirmTestNotice(input: {
  secretKey: string;
  sessionId: string;
  expectedLivemode: boolean;
  fetchImpl: typeof fetch;
  requestTimeoutMs: number;
  noticeTimeoutMs: number;
  pollIntervalMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  readProcessedEvent: (eventId: string) => Promise<boolean>;
}): Promise<{ ok: boolean; detail: string; testNoticeProcessed: boolean }> {
  const deadline = input.now() + input.noticeTimeoutMs;
  const seconds = Math.max(1, Math.round(input.noticeTimeoutMs / 1000));
  let eventId: string | null = null;
  let lastError: string | null = null;
  let readError = false;

  while (true) {
    if (!eventId) {
      try {
        const body = await stripeRequest(
          input.fetchImpl,
          input.secretKey,
          'GET',
          '/events?limit=100&types[]=checkout.session.expired',
          input.requestTimeoutMs
        );
        const events = objectList(body.data);
        const event = events.find((entry) => {
          const object = record(record(entry.data)?.object);
          return (
            entry.type === 'checkout.session.expired' &&
            text(object?.id) === input.sessionId &&
            (typeof entry.livemode !== 'boolean' ||
              entry.livemode === input.expectedLivemode)
          );
        });
        if (event) eventId = text(event.id);
      } catch (error) {
        lastError = failureReason(error);
      }
    }
    if (eventId) {
      try {
        if (await input.readProcessedEvent(eventId)) {
          return {
            ok: true,
            detail: 'The Stripe webhook endpoint is enabled with all billing events, and the test notice was received and processed by the app.',
            testNoticeProcessed: true,
          };
        }
      } catch {
        readError = true;
      }
    }
    if (input.now() >= deadline) break;
    await input.sleep(input.pollIntervalMs);
  }

  if (!eventId) {
    return {
      ok: false,
      detail: lastError
        ? `The Stripe test notice could not be checked: ${lastError}`
        : `Stripe did not record the expired-session notice for the test session within ${seconds} s.`,
      testNoticeProcessed: false,
    };
  }
  return {
    ok: false,
    detail: readError
      ? 'Stripe sent the test notice, but the app could not read its processed notices from the database.'
      : `Stripe sent the test notice, but the app did not process it within ${seconds} s. Check the Stripe webhook secret and endpoint.`,
    testNoticeProcessed: false,
  };
}

export async function runBillingHealthCheck(
  input: BillingHealthInput,
  options: BillingHealthOptions = {}
): Promise<BillingHealthCheckResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const requestTimeoutMs =
    options.requestTimeoutMs ?? BILLING_HEALTH_REQUEST_TIMEOUT_MS;
  const noticeTimeoutMs =
    options.noticeTimeoutMs ?? BILLING_HEALTH_NOTICE_TIMEOUT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? BILLING_HEALTH_POLL_INTERVAL_MS;
  const readProcessedEvent =
    options.readProcessedEvent ?? (async () => false);
  const startedAt = now();
  const { config } = input;
  const origin = safeOrigin(input.origin);
  const mode = modeForConfig(config);
  const expectedLivemode = mode === 'live';
  const specs = priceSpecs(config);

  const configOk =
    Boolean(config.secretKey) && config.missing.length === 0;
  const configCheck: BillingHealthChecks['config'] = {
    ok: configOk,
    detail: configOk
      ? 'All Stripe billing settings are set.'
      : config.missing.length > 0
        ? `Missing: ${config.missing.join(', ')}.`
        : 'Stripe billing is not configured.',
    missing: [...config.missing],
  };

  let keyCheck: BillingHealthChecks['key'];
  let pricesCheck: BillingHealthChecks['prices'];
  let portalCheck: BillingHealthChecks['portal'];
  let endpointCheck: WebhookEndpointCheck;
  let checkoutOutcome: SafeCheckoutOutcome;
  let noticesCheck: BillingHealthChecks['notices'];

  const skippedPortal = (detail: string): BillingHealthChecks['portal'] => ({
    ok: false,
    detail,
    active: false,
    isDefault: false,
    missingPlans: [],
  });
  const skippedEndpoint = (detail: string): WebhookEndpointCheck => ({
    ok: false,
    detail,
    endpointEnabled: false,
    endpointUrlMatches: false,
    missingEvents: [...BILLING_WEBHOOK_EVENTS],
  });
  const skippedNotices = (detail: string, endpoint = skippedEndpoint(detail)): BillingHealthChecks['notices'] => ({
    ok: false,
    detail,
    endpointEnabled: endpoint.endpointEnabled,
    endpointUrlMatches: endpoint.endpointUrlMatches,
    missingEvents: endpoint.missingEvents,
    testNoticeProcessed: false,
  });

  if (!config.secretKey) {
    keyCheck = {
      ok: false,
      detail: 'STRIPE_SECRET_KEY is not set.',
      mode,
      chargesEnabled: null,
      livemodeMatches: null,
    };
    pricesCheck = {
      ok: false,
      detail: `0 of ${specs.length} prices are active and match the app.`,
      active: 0,
      total: specs.length,
      items: skippedPriceChecks(specs, 'STRIPE_SECRET_KEY is not set.'),
    };
    portalCheck = skippedPortal('STRIPE_SECRET_KEY is not set.');
    endpointCheck = skippedEndpoint('STRIPE_SECRET_KEY is not set.');
    checkoutOutcome = skippedCheckout(
      'Not run because STRIPE_SECRET_KEY is not set.'
    );
    noticesCheck = skippedNotices(
      'STRIPE_SECRET_KEY is not set.',
      endpointCheck
    );
  } else {
    keyCheck = await checkStripeKey(config, origin, fetchImpl, requestTimeoutMs);
    if (!keyCheck.ok) {
      const skippedDetail = `Not checked because the Stripe key check failed: ${keyCheck.detail}`;
      pricesCheck = {
        ok: false,
        detail: `0 of ${specs.length} prices are active and match the app.`,
        active: 0,
        total: specs.length,
        items: skippedPriceChecks(specs, skippedDetail),
      };
      portalCheck = skippedPortal(skippedDetail);
      endpointCheck = skippedEndpoint(skippedDetail);
      checkoutOutcome = skippedCheckout(skippedDetail);
      noticesCheck = skippedNotices(skippedDetail, endpointCheck);
    } else {
      const secretKey = config.secretKey;
      const [prices, portal, endpoint] = await Promise.all([
        checkPrices(config, expectedLivemode, fetchImpl, requestTimeoutMs),
        checkPortal(config, fetchImpl, requestTimeoutMs),
        checkWebhookEndpoint(
          config,
          origin,
          expectedLivemode,
          fetchImpl,
          requestTimeoutMs
        ),
      ]);
      pricesCheck = prices;
      portalCheck = portal;
      endpointCheck = endpoint;

      const basicPriceReady = prices.items.some(
        (item) =>
          item.envName === 'STRIPE_PRICE_BASIC' && item.ok
      );
      if (!basicPriceReady) {
        checkoutOutcome = skippedCheckout(
          'Not run because the Basic price did not pass its check.'
        );
      } else {
        checkoutOutcome = await runSafeCheckoutTest({
          config,
          origin,
          expectedLivemode,
          fetchImpl,
          timeoutMs: requestTimeoutMs,
          sleep,
        });
      }

      if (!endpoint.ok) {
        noticesCheck = skippedNotices(endpoint.detail, endpoint);
      } else if (!checkoutOutcome.noticeReady || !checkoutOutcome.sessionId) {
        noticesCheck = skippedNotices(
          'The Stripe webhook endpoint is enabled, but the test notice was not sent because the safe Checkout test did not finish.',
          endpoint
        );
      } else {
        const notice = await confirmTestNotice({
          secretKey,
          sessionId: checkoutOutcome.sessionId,
          expectedLivemode,
          fetchImpl,
          requestTimeoutMs,
          noticeTimeoutMs,
          pollIntervalMs,
          now,
          sleep,
          readProcessedEvent,
        });
        noticesCheck = {
          ok: notice.ok,
          detail: notice.ok
            ? `The Stripe webhook endpoint is enabled with all ${BILLING_WEBHOOK_EVENTS.length} billing events, and the test notice was received and processed by the app.`
            : notice.detail,
          endpointEnabled: endpoint.endpointEnabled,
          endpointUrlMatches: endpoint.endpointUrlMatches,
          missingEvents: endpoint.missingEvents,
          testNoticeProcessed: notice.testNoticeProcessed,
        };
      }
    }
  }

  const checks: BillingHealthChecks = {
    config: configCheck,
    key: keyCheck,
    prices: pricesCheck,
    portal: portalCheck,
    notices: noticesCheck,
    checkout: checkoutOutcome.check,
  };
  const warnings: string[] = [];
  if (!checks.config.ok) warnings.push(`Billing settings: ${checks.config.detail}`);
  if (!checks.key.ok) warnings.push(`Stripe key: ${checks.key.detail}`);
  if (!checks.prices.ok) {
    const failedItems = checks.prices.items.filter((item) => !item.ok);
    warnings.push(
      failedItems.length > 0
        ? `Stripe prices: ${failedItems.map((item) => `${item.label} (${item.detail})`).join(' ')}`
        : `Stripe prices: ${checks.prices.detail}`
    );
  }
  if (!checks.portal.ok) {
    warnings.push(`Customer portal: ${checks.portal.detail}`);
  }
  if (!checks.notices.ok) {
    warnings.push(`Stripe notices: ${checks.notices.detail}`);
  }
  if (!checks.checkout.ok) {
    warnings.push(`Safe Checkout: ${checks.checkout.detail}`);
  }
  const outcome: BillingHealthOutcome = Object.values(checks).every(
    (check) => check.ok
  )
    ? 'ok'
    : 'failed';

  return {
    checkedAt: new Date(startedAt).toISOString(),
    durationMs: Math.max(0, now() - startedAt),
    mode,
    outcome,
    checks,
    warnings,
  };
}

export function describeBillingHealth(
  config: BillingConfig,
  result: BillingHealthCheckResult | null,
  now = Date.now()
): BillingHealthSnapshot {
  const mode = modeForConfig(config);
  const configured =
    Boolean(config.secretKey) && config.missing.length === 0;
  const atMs = result ? Date.parse(result.checkedAt) : Number.NaN;
  const ageSeconds = result
    ? Number.isFinite(atMs)
      ? Math.max(0, Math.round((now - atMs) / 1000))
      : null
    : null;
  const modeMismatch = Boolean(result && result.mode !== mode);
  const stale = Boolean(
    result &&
      (ageSeconds === null ||
        ageSeconds * 1000 >= BILLING_HEALTH_STALE_MS ||
        modeMismatch)
  );
  const warnings = new Set<string>();
  if ((config.secretKey || result) && config.missing.length > 0) {
    warnings.add(
      `Stripe billing settings are missing: ${config.missing.join(', ')}.`
    );
  }
  if (result) {
    if (result.outcome === 'failed') {
      const failed = result.warnings.length
        ? result.warnings
        : ['The billing check did not pass.'];
      for (const line of failed) warnings.add(`Live billing check failed: ${line}`);
    } else if (modeMismatch) {
      warnings.add(
        `The live billing check used a different Stripe mode (${result.mode}). Run it again.`
      );
    } else if (stale) {
      warnings.add(
        `The live billing check is stale: the last run was at ${result.checkedAt}.`
      );
    }
  } else if (config.secretKey) {
    warnings.add('The live billing check has never run.');
  }

  let state: BillingHealthState;
  if (!result && !config.secretKey) state = 'not_configured';
  else if (!result) state = 'not_checked';
  else if (result.outcome === 'failed') state = 'failed';
  else if (stale) state = 'stale';
  else state = 'ok';

  return {
    state,
    configured,
    mode,
    missingConfig: [...config.missing],
    lastCheckedAt: result?.checkedAt ?? null,
    outcome: result?.outcome ?? null,
    ageSeconds,
    stale,
    checks: result
      ? {
          config: result.checks.config.ok,
          key: result.checks.key.ok,
          prices: result.checks.prices.ok,
          portal: result.checks.portal.ok,
          notices: result.checks.notices.ok,
          checkout: result.checks.checkout.ok,
        }
      : null,
    warnings: [...warnings],
  };
}

export function isBillingHealthCheckResult(
  value: unknown
): value is BillingHealthCheckResult {
  const result = record(value);
  if (!result) return false;
  if (!text(result.checkedAt)) return false;
  if (result.outcome !== 'ok' && result.outcome !== 'failed') return false;
  if (
    result.mode !== 'live' &&
    result.mode !== 'test' &&
    result.mode !== 'unconfigured'
  ) {
    return false;
  }
  if (typeof result.durationMs !== 'number' || !Number.isFinite(result.durationMs)) {
    return false;
  }
  if (
    !Array.isArray(result.warnings) ||
    !result.warnings.every((line) => typeof line === 'string')
  ) {
    return false;
  }
  const checks = record(result.checks);
  if (!checks) return false;
  const hasBasicShape = (entry: unknown): entry is Record<string, unknown> => {
    const item = record(entry);
    return Boolean(item && typeof item.ok === 'boolean' && typeof item.detail === 'string');
  };
  if (
    !hasBasicShape(checks.config) ||
    !hasBasicShape(checks.key) ||
    !hasBasicShape(checks.prices) ||
    !hasBasicShape(checks.portal) ||
    !hasBasicShape(checks.notices) ||
    !hasBasicShape(checks.checkout)
  ) {
    return false;
  }
  const cfg = record(checks.config);
  const key = record(checks.key);
  const prices = record(checks.prices);
  const portal = record(checks.portal);
  const notices = record(checks.notices);
  const checkout = record(checks.checkout);
  if (!cfg || !key || !prices || !portal || !notices || !checkout) return false;
  if (!Array.isArray(cfg.missing) || !cfg.missing.every((name) => typeof name === 'string')) {
    return false;
  }
  if (key.mode !== 'live' && key.mode !== 'test' && key.mode !== 'unconfigured') {
    return false;
  }
  if (
    !Array.isArray(prices.items) ||
    !prices.items.every((entry) => {
      const item = record(entry);
      return Boolean(
        item &&
          typeof item.envName === 'string' &&
          typeof item.label === 'string' &&
          typeof item.ok === 'boolean' &&
          typeof item.detail === 'string'
      );
    }) ||
    typeof prices.active !== 'number' ||
    typeof prices.total !== 'number'
  ) {
    return false;
  }
  if (
    typeof portal.active !== 'boolean' ||
    typeof portal.isDefault !== 'boolean' ||
    !Array.isArray(portal.missingPlans) ||
    !portal.missingPlans.every((name) => typeof name === 'string')
  ) {
    return false;
  }
  if (
    typeof notices.endpointEnabled !== 'boolean' ||
    typeof notices.endpointUrlMatches !== 'boolean' ||
    !Array.isArray(notices.missingEvents) ||
    !notices.missingEvents.every((event) => typeof event === 'string') ||
    typeof notices.testNoticeProcessed !== 'boolean'
  ) {
    return false;
  }
  if (
    typeof checkout.created !== 'boolean' ||
    typeof checkout.expired !== 'boolean' ||
    typeof checkout.charged !== 'boolean'
  ) {
    return false;
  }
  return true;
}
