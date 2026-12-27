import { createHmac, timingSafeEqual } from 'node:crypto';

import { loadAccountEnvironment, resolveAppOrigin } from './account-email';
import { all, isPostgres, transaction, type Db } from './db';
import { logInfo, logWarn } from './logger';
import {
  CREDIT_PACK_IDS,
  CREDIT_PACKS,
  PAID_PLAN_IDS,
  PLANS,
  creditPackPriceEnvName,
  isCreditPackId,
  isPaidPlanId,
  isPlanId,
  priceEnvNameForPlan,
  type BillingPlanView,
  type BillingStatusPayload,
  type CreditPackId,
  type CreditPackView,
  type PaidPlanId,
  type PlanId,
} from './plans';
import {
  fulfillCreditPackPurchase,
  hasCreditRow,
  readCreditBalance,
  readCreditPackPurchaseByPaymentIntent,
  readCreditPackPurchaseBySession,
  revokeCreditPackPurchase,
  setPlanCredits,
  type CreditPackDisputeState,
  type CreditPackRefundState,
} from './credits';
import { COMPLIMENTARY_PLAN, isWorkspacePlatformAdmin } from './platform-admin';
import { recordAudit } from './store';

export const STRIPE_API_BASE = 'https://api.stripe.com/v1';
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
const STRIPE_TIMEOUT_MS = 10_000;

function clean(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (/^MY_/i.test(value) || /^your[-_ ]/i.test(value) || /^placeholder/i.test(value)) {
    return undefined;
  }
  return value;
}

export interface BillingConfig {
  secretKey?: string;
  webhookSecret?: string;
  priceBasic?: string;
  pricePlus?: string;
  priceStarter?: string;
  pricePro?: string;
  priceCredits10?: string;
  priceCredits50?: string;
  priceCredits150?: string;
  /** Names of the server settings that are not set, never their values. */
  missing: string[];
}

export function billingConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): BillingConfig {
  const secretKey = clean(env.STRIPE_SECRET_KEY);
  const webhookSecret = clean(env.STRIPE_WEBHOOK_SECRET);
  const priceBasic = clean(env.STRIPE_PRICE_BASIC);
  const pricePlus = clean(env.STRIPE_PRICE_PLUS);
  const priceStarter = clean(env.STRIPE_PRICE_STARTER);
  const pricePro = clean(env.STRIPE_PRICE_PRO);
  const priceCredits10 = clean(env.STRIPE_PRICE_CREDITS_10);
  const priceCredits50 = clean(env.STRIPE_PRICE_CREDITS_50);
  const priceCredits150 = clean(env.STRIPE_PRICE_CREDITS_150);
  const missing: string[] = [];
  if (!secretKey) missing.push('STRIPE_SECRET_KEY');
  if (!priceBasic) missing.push('STRIPE_PRICE_BASIC');
  if (!pricePlus) missing.push('STRIPE_PRICE_PLUS');
  if (!priceStarter) missing.push('STRIPE_PRICE_STARTER');
  if (!pricePro) missing.push('STRIPE_PRICE_PRO');
  if (!priceCredits10) missing.push('STRIPE_PRICE_CREDITS_10');
  if (!priceCredits50) missing.push('STRIPE_PRICE_CREDITS_50');
  if (!priceCredits150) missing.push('STRIPE_PRICE_CREDITS_150');
  if (!webhookSecret) missing.push('STRIPE_WEBHOOK_SECRET');
  return {
    secretKey,
    webhookSecret,
    priceBasic,
    pricePlus,
    priceStarter,
    pricePro,
    priceCredits10,
    priceCredits50,
    priceCredits150,
    missing,
  };
}

export async function loadBillingConfig(): Promise<{
  config: BillingConfig;
  env: Record<string, string | undefined>;
}> {
  const env = await loadAccountEnvironment();
  return { config: billingConfig(env), env };
}

export function billingIsConfigured(config: BillingConfig): boolean {
  return (
    Boolean(config.secretKey) &&
    Boolean(config.webhookSecret) &&
    PAID_PLAN_IDS.every((plan) => Boolean(priceIdForPlan(plan, config)))
  );
}

/** True when all three one-time credit pack prices are configured too. */
export function creditPacksConfigured(config: BillingConfig): boolean {
  return (
    Boolean(config.secretKey) &&
    Boolean(config.webhookSecret) &&
    CREDIT_PACK_IDS.every((pack) => Boolean(priceIdForCreditPack(pack, config)))
  );
}

/** True for Stripe test keys (sk_test_ or rk_test_), which never charge real cards. */
export function isTestStripeKey(secretKey: string | undefined): boolean {
  return typeof secretKey === 'string' && /^(sk|rk)_test_/.test(secretKey.trim());
}

/**
 * True for a loopback request URL, which is how local development is served.
 * Next dev reports the bind address 0.0.0.0 in request.url when it listens on
 * all interfaces (for example behind a preview proxy). That bind address is
 * accepted only outside production builds; a production server must use a
 * loopback hostname or it is treated as public.
 */
export function isLocalDevelopmentRequest(
  requestUrl: string,
  nodeEnv: string | undefined = process.env.NODE_ENV
): boolean {
  try {
    const hostname = new URL(requestUrl).hostname;
    return (
      isLoopbackHostname(hostname) ||
      (hostname === '0.0.0.0' && nodeEnv !== 'production')
    );
  } catch {
    return false;
  }
}

/**
 * True when a Stripe test key is used outside local development. The live site
 * must not open Checkout, change plans or activate paid plans with test cards.
 */
export function testBillingBlockedForRequest(
  config: BillingConfig,
  requestUrl: string
): boolean {
  return isTestStripeKey(config.secretKey) && !isLocalDevelopmentRequest(requestUrl);
}

export const TEST_MODE_LIVE_MESSAGE =
  'Checkout for paid plans and credit packs is off while the live site uses a Stripe test key. Set a live Stripe key to charge users. Test-mode checkout still works in local development.';

function firstHeaderValue(value: string | null): string | null {
  if (!value) return null;
  const first = value.split(',')[0]?.trim();
  return first || null;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Origin of the local app the browser is using. Next dev can report the bind
 * address 0.0.0.0 in request.url, while the browser-facing host sits in the
 * Origin or forwarded headers (for example behind a preview proxy).
 */
function localRequestOrigin(request: Request): string | null {
  const requestUrl = parseHttpUrl(request.url);
  if (!requestUrl) return null;
  const host =
    firstHeaderValue(request.headers.get('x-forwarded-host')) ??
    firstHeaderValue(request.headers.get('host'));
  const forwardedProto = firstHeaderValue(
    request.headers.get('x-forwarded-proto')
  )?.toLowerCase();

  const originHeader = request.headers.get('origin');
  if (originHeader && originHeader !== 'null') {
    const browserOrigin = parseHttpUrl(originHeader);
    if (
      browserOrigin &&
      browserOrigin.origin === originHeader &&
      (!host || browserOrigin.host.toLowerCase() === host.toLowerCase())
    ) {
      return browserOrigin.origin;
    }
  }

  if (host) {
    const protocol =
      forwardedProto === 'https' || forwardedProto === 'http'
        ? `${forwardedProto}:`
        : requestUrl.protocol;
    const hostUrl = parseHttpUrl(`${protocol}//${host}`);
    if (
      hostUrl &&
      hostUrl.pathname === '/' &&
      hostUrl.search === '' &&
      hostUrl.hash === ''
    ) {
      return hostUrl.origin;
    }
  }

  if (isLoopbackHostname(requestUrl.hostname)) return requestUrl.origin;
  if (requestUrl.hostname === '0.0.0.0') {
    const local = new URL(requestUrl.toString());
    local.hostname = 'localhost';
    return local.origin;
  }
  return null;
}

/**
 * Origin for billing redirect links. Local test-mode Checkout must return to
 * the local app, not to the production APP_URL that wrangler.jsonc supplies
 * during next dev. A live key keeps using the configured public origin.
 */
export function resolveBillingOrigin(
  request: Request,
  env: Record<string, string | undefined>,
  config: BillingConfig
): string {
  if (isTestStripeKey(config.secretKey) && isLocalDevelopmentRequest(request.url)) {
    const local = localRequestOrigin(request);
    if (local) return local;
  }
  return resolveAppOrigin(request.url, env);
}

export function priceIdForPlan(plan: PaidPlanId, config: BillingConfig): string | undefined {
  switch (plan) {
    case 'basic':
      return config.priceBasic;
    case 'plus':
      return config.pricePlus;
    case 'starter':
      return config.priceStarter;
    case 'pro':
      return config.pricePro;
  }
}

export function planForPriceId(
  priceId: string | null | undefined,
  config: BillingConfig
): PaidPlanId | null {
  if (!priceId) return null;
  for (const plan of PAID_PLAN_IDS) {
    if (priceIdForPlan(plan, config) === priceId) return plan;
  }
  return null;
}

/** Settings needed to sell or switch to one paid plan. */
export function missingBillingSettings(
  config: BillingConfig,
  plan: PaidPlanId
): string[] {
  const required = new Set([
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    priceEnvNameForPlan(plan),
  ]);
  return config.missing.filter((name) => required.has(name));
}

export function priceIdForCreditPack(
  pack: CreditPackId,
  config: BillingConfig
): string | undefined {
  switch (pack) {
    case 'credits_10':
      return config.priceCredits10;
    case 'credits_50':
      return config.priceCredits50;
    case 'credits_150':
      return config.priceCredits150;
  }
}

/** Settings needed to sell one credit pack. */
export function missingCreditPackSettings(
  config: BillingConfig,
  pack: CreditPackId
): string[] {
  const required = new Set([
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    creditPackPriceEnvName(pack),
  ]);
  return config.missing.filter((name) => required.has(name));
}

/**
 * A subscription keeps paid limits while it is active or trialing. Past due is
 * the grace period while Stripe retries the renewal invoice; a canceled,
 * unpaid, paused or incomplete subscription falls back to the no-plan state.
 */
const PAID_STATUSES = new Set(['active', 'trialing', 'past_due']);

export function effectivePlanFor(
  subscribedPlan: PlanId,
  status: string | null | undefined
): PlanId {
  const normalized = String(status ?? '').trim().toLowerCase();
  return isPaidPlanId(subscribedPlan) && PAID_STATUSES.has(normalized) ? subscribedPlan : 'free';
}

/**
 * True when a stored Stripe record and its customer/subscription ids belong to
 * the same Stripe mode as the configured secret key. Rows from the other mode
 * (or legacy rows with no recorded mode) must never be sent to Stripe.
 */
export function billingRecordMatchesKey(
  stripeLivemode: boolean | null,
  secretKey: string | undefined
): boolean {
  if (!secretKey) return false;
  const testKey = isTestStripeKey(secretKey);
  if (stripeLivemode === true) return !testKey;
  if (stripeLivemode === false) return testKey;
  return false;
}

export function effectivePlanForStored(
  subscribedPlan: PlanId,
  status: string | null | undefined,
  stripeLivemode: boolean | null,
  secretKey: string | undefined
): PlanId {
  const plan = effectivePlanFor(subscribedPlan, status);
  if (!isPaidPlanId(plan)) return 'free';
  return billingRecordMatchesKey(stripeLivemode, secretKey) ? plan : 'free';
}

export interface WorkspaceBillingRecord {
  workspaceId: string;
  plan: PlanId;
  status: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Stripe event time (seconds) of the newest applied billing change. */
  lastEventCreated: number | null;
  /** Stripe mode that stored the subscription: true live, false test, null legacy. */
  stripeLivemode: boolean | null;
  updatedAt: string;
}

interface BillingRow {
  workspace_id: string;
  plan: string;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  current_period_end: string | null;
  cancel_at_period_end: number | boolean | string | null;
  updated_at: string;
  last_event_created: number | string | null;
  stripe_livemode: number | boolean | string | null;
}

function toBooleanFlag(value: number | boolean | string | null): boolean | null {
  if (value === null || value === undefined) return null;
  return value === true || value === 1 || value === '1';
}

function toBillingRecord(row: BillingRow): WorkspaceBillingRecord {
  return {
    workspaceId: String(row.workspace_id),
    plan: isPlanId(row.plan) ? row.plan : 'free',
    status: String(row.status || 'inactive').toLowerCase(),
    stripeCustomerId: row.stripe_customer_id ? String(row.stripe_customer_id) : null,
    stripeSubscriptionId: row.stripe_subscription_id ? String(row.stripe_subscription_id) : null,
    stripePriceId: row.stripe_price_id ? String(row.stripe_price_id) : null,
    currentPeriodEnd: row.current_period_end ? String(row.current_period_end) : null,
    cancelAtPeriodEnd: toBooleanFlag(row.cancel_at_period_end) === true,
    lastEventCreated:
      row.last_event_created === null || row.last_event_created === undefined
        ? null
        : Number.isFinite(Number(row.last_event_created))
          ? Number(row.last_event_created)
          : null,
    stripeLivemode: toBooleanFlag(row.stripe_livemode),
    updatedAt: String(row.updated_at),
  };
}

export async function readWorkspaceBilling(
  workspaceId: string
): Promise<WorkspaceBillingRecord | null> {
  const rows = await all<BillingRow>(
    `SELECT workspace_id, plan, status, stripe_customer_id, stripe_subscription_id,
            stripe_price_id, current_period_end, cancel_at_period_end, updated_at,
            last_event_created, stripe_livemode
     FROM workspace_billing WHERE workspace_id = ?`,
    [workspaceId]
  );
  return rows[0] ? toBillingRecord(rows[0]) : null;
}

export interface PlanLookupOptions {
  /** Billing config already loaded for the request; avoids loading it again. */
  config?: BillingConfig;
  /** True when a test key is used outside local development. */
  testModeBlocked?: boolean;
  /** Server environment used to resolve optional admin addresses. */
  env?: Record<string, string | undefined>;
}

export async function workspaceHasActivePaidPlan(workspaceId: string): Promise<boolean> {
  const record = await readWorkspaceBilling(workspaceId);
  if (!record) return false;
  const { config } = await loadBillingConfig();
  return isPaidPlanId(
    effectivePlanForStored(record.plan, record.status, record.stripeLivemode, config.secretKey)
  );
}

export async function getEffectivePlan(
  workspaceId: string,
  options: PlanLookupOptions = {}
): Promise<PlanId> {
  // Platform owner workspaces always have every feature, even before a paid
  // subscription exists or on a live site that uses a Stripe test key.
  if (await isWorkspacePlatformAdmin(workspaceId, options.env)) {
    return COMPLIMENTARY_PLAN;
  }
  if (options.testModeBlocked) return 'free';
  const record = await readWorkspaceBilling(workspaceId);
  if (!record) return 'free';
  const config = options.config ?? (await loadBillingConfig()).config;
  return effectivePlanForStored(
    record.plan,
    record.status,
    record.stripeLivemode,
    config.secretKey
  );
}

/**
 * Live preview Workers one workspace may keep. The env override exists for
 * operational limits and tests; otherwise the plan sets the ceiling.
 */
export async function previewLimitForWorkspace(
  workspaceId: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
  options: PlanLookupOptions = {}
): Promise<number> {
  // The no-plan rule always wins over the override, so an operational
  // override cannot hand previews to a workspace without a paid plan. The
  // test-mode block is handled inside getEffectivePlan, which also lets a
  // complimentary platform owner workspace through.
  const effective = await getEffectivePlan(workspaceId, options);
  if (effective === 'free') return 0;
  const overrideRaw = (env.FORGEPILOT_PREVIEW_LIMIT ?? '').trim();
  if (overrideRaw) {
    const override = Number(overrideRaw);
    if (Number.isFinite(override) && override >= 0) return override;
  }
  return PLANS[effective].livePreviews;
}

interface BillingUpdate {
  workspaceId: string;
  plan: PlanId;
  status: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  lastEventCreated: number | null;
  stripeLivemode: boolean | null;
}

async function upsertWorkspaceBilling(tx: Db, update: BillingUpdate): Promise<void> {
  await tx.run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, stripe_customer_id, stripe_subscription_id, stripe_price_id,
        current_period_end, cancel_at_period_end, updated_at, last_event_created, stripe_livemode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id) DO UPDATE SET
       plan = excluded.plan,
       status = excluded.status,
       stripe_customer_id = COALESCE(excluded.stripe_customer_id, workspace_billing.stripe_customer_id),
       stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, workspace_billing.stripe_subscription_id),
       stripe_price_id = COALESCE(excluded.stripe_price_id, workspace_billing.stripe_price_id),
       current_period_end = excluded.current_period_end,
       cancel_at_period_end = excluded.cancel_at_period_end,
       updated_at = excluded.updated_at,
       last_event_created = COALESCE(excluded.last_event_created, workspace_billing.last_event_created),
       stripe_livemode = COALESCE(excluded.stripe_livemode, workspace_billing.stripe_livemode)`,
    [
      update.workspaceId,
      update.plan,
      update.status,
      update.stripeCustomerId,
      update.stripeSubscriptionId,
      update.stripePriceId,
      update.currentPeriodEnd,
      update.cancelAtPeriodEnd ? 1 : 0,
      new Date().toISOString(),
      update.lastEventCreated,
      update.stripeLivemode === null ? null : update.stripeLivemode ? 1 : 0,
    ]
  );
}

async function findWorkspaceByStripeReference(
  subscriptionId: string | null,
  customerId: string | null
): Promise<string | null> {
  if (subscriptionId) {
    const rows = await all<{ workspace_id: string }>(
      'SELECT workspace_id FROM workspace_billing WHERE stripe_subscription_id = ?',
      [subscriptionId]
    );
    if (rows[0]) return String(rows[0].workspace_id);
  }
  if (customerId) {
    const rows = await all<{ workspace_id: string }>(
      'SELECT workspace_id FROM workspace_billing WHERE stripe_customer_id = ?',
      [customerId]
    );
    if (rows[0]) return String(rows[0].workspace_id);
  }
  return null;
}

async function eventAlreadyProcessed(eventId: string): Promise<boolean> {
  const rows = await all<{ event_id: string }>(
    'SELECT event_id FROM billing_events WHERE event_id = ?',
    [eventId]
  );
  return rows.length > 0;
}

async function rememberEvent(tx: Db, eventId: string, eventType: string): Promise<void> {
  await tx.run(
    `INSERT INTO billing_events (event_id, event_type, processed_at)
     VALUES (?, ?, ?)
     ON CONFLICT (event_id) DO NOTHING`,
    [eventId, eventType.slice(0, 120), new Date().toISOString()]
  );
}

export class StripeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'StripeApiError';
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

function stripeId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const object = record(value);
  return object ? text(object.id) : null;
}

function epochToIso(value: unknown): string | null {
  const seconds =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

export interface ParsedStripeSubscription {
  id: string;
  /** First subscription item, needed to switch its price in place. */
  itemId: string;
  customerId: string | null;
  workspaceId: string | null;
  status: string;
  priceId: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Stripe livemode flag: true live, false test, null when absent. */
  livemode: boolean | null;
}

/**
 * Reads only the fields this app uses. Newer Stripe API versions put the
 * billing period end on the subscription item, while older ones keep it and
 * the price on the subscription itself, so both shapes are read.
 */
export function parseStripeSubscription(value: unknown): ParsedStripeSubscription {
  const object = record(value) ?? {};
  const metadata = record(object.metadata) ?? {};
  const items = record(object.items);
  const firstItem = Array.isArray(items?.data) ? record(items.data[0]) : null;
  const itemPrice = record(firstItem?.price);
  const itemPlan = record(firstItem?.plan);
  const topPlan = record(object.plan);
  const priceId = text(itemPrice?.id) ?? text(itemPlan?.id) ?? text(topPlan?.id);
  const currentPeriodEnd =
    epochToIso(object.current_period_end) ?? epochToIso(firstItem?.current_period_end);
  return {
    id: text(object.id) ?? '',
    itemId: text(firstItem?.id) ?? '',
    customerId: stripeId(object.customer),
    workspaceId: text(metadata.workspace_id),
    status: (text(object.status) ?? '').toLowerCase().slice(0, 40),
    priceId,
    currentPeriodEnd,
    cancelAtPeriodEnd: object.cancel_at_period_end === true,
    livemode: typeof object.livemode === 'boolean' ? object.livemode : null,
  };
}

async function stripeRequest(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  secretKey: string,
  params?: URLSearchParams
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STRIPE_TIMEOUT_MS);
  try {
    const response = await fetch(`${STRIPE_API_BASE}${path}`, {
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
      const json: unknown = JSON.parse(raw);
      parsed = record(json) ?? {};
    } catch {
      // Keep the empty object so a non-JSON answer is reported by status.
    }
    if (!response.ok) {
      const error = record(parsed.error) ?? {};
      const message =
        text(error.message) ?? `Stripe answered HTTP ${response.status}.`;
      throw new StripeApiError(
        message,
        response.status,
        text(error.code) ?? undefined
      );
    }
    return parsed;
  } catch (error) {
    if (error instanceof StripeApiError) throw error;
    if (controller.signal.aborted) {
      throw new StripeApiError(
        `Stripe did not answer in ${STRIPE_TIMEOUT_MS / 1000} s.`,
        504,
        'timeout'
      );
    }
    throw new StripeApiError('Stripe could not be reached.', 502, 'network');
  } finally {
    clearTimeout(timer);
  }
}

async function retrieveSubscription(
  subscriptionId: string,
  secretKey: string
): Promise<Record<string, unknown>> {
  return stripeRequest(
    'GET',
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    secretKey
  );
}

/**
 * Cancels a Stripe subscription at once, for account closure. A subscription
 * that Stripe no longer has, or that is already canceled or expired, counts as
 * inactive so a retry after a partial failure can finish.
 */
export async function cancelSubscriptionImmediately(
  subscriptionId: string,
  secretKey: string
): Promise<'canceled' | 'already_inactive'> {
  const id = String(subscriptionId ?? '').trim();
  if (!id) return 'already_inactive';
  let current: Record<string, unknown>;
  try {
    current = await retrieveSubscription(id, secretKey);
  } catch (error) {
    if (error instanceof StripeApiError && error.status === 404) return 'already_inactive';
    throw error;
  }
  const status = (text(current.status) ?? '').toLowerCase();
  if (status === 'canceled' || status === 'incomplete_expired') return 'already_inactive';
  let canceled: Record<string, unknown>;
  try {
    canceled = await stripeRequest(
      'DELETE',
      `/subscriptions/${encodeURIComponent(id)}`,
      secretKey
    );
  } catch (error) {
    if (error instanceof StripeApiError && error.status === 404) return 'already_inactive';
    throw error;
  }
  const finalStatus = (text(canceled.status) ?? '').toLowerCase();
  if (canceled.deleted !== true && finalStatus !== 'canceled') {
    throw new StripeApiError(
      'Stripe did not confirm that the subscription was canceled.',
      502,
      'invalid_response'
    );
  }
  return 'canceled';
}

/**
 * Deletes a Stripe customer, for account closure. A missing customer counts as
 * already gone so a retry after a partial failure can finish.
 */
export async function deleteStripeCustomer(
  customerId: string,
  secretKey: string
): Promise<'deleted' | 'already_gone'> {
  const id = String(customerId ?? '').trim();
  if (!id) return 'already_gone';
  try {
    const deleted = await stripeRequest(
      'DELETE',
      `/customers/${encodeURIComponent(id)}`,
      secretKey
    );
    if (deleted.deleted === false) {
      throw new StripeApiError(
        'Stripe did not confirm that the customer was deleted.',
        502,
        'invalid_response'
      );
    }
    return 'deleted';
  } catch (error) {
    if (error instanceof StripeApiError && error.status === 404) return 'already_gone';
    throw error;
  }
}

export interface CheckoutSessionInput {
  workspaceId: string;
  plan: PaidPlanId;
  userEmail: string;
  customerId?: string | null;
  origin: string;
}

export interface CreditPackCheckoutInput {
  workspaceId: string;
  pack: CreditPackId;
  userEmail: string;
  customerId?: string | null;
  origin: string;
}

/**
 * The Account page shows a fixed monthly USD amount for each plan. Check the
 * Stripe Price before charging or switching so the buyer is never billed a
 * different sum.
 */
async function verifyPlanPrice(
  plan: PaidPlanId,
  priceId: string,
  secretKey: string
): Promise<void> {
  const definition = PLANS[plan];
  const price = await stripeRequest(
    'GET',
    `/prices/${encodeURIComponent(priceId)}`,
    secretKey
  );
  const recurring = record(price.recurring);
  const intervalCount =
    typeof recurring?.interval_count === 'number' ? recurring.interval_count : 1;
  const matchesPlan =
    price.active !== false &&
    price.unit_amount === definition.priceMonthlyUsd * 100 &&
    text(price.currency)?.toLowerCase() === 'usd' &&
    text(recurring?.interval) === 'month' &&
    intervalCount === 1;
  if (!matchesPlan) {
    throw new StripeApiError(
      `The ${definition.name} price in Stripe must be an active monthly USD price of $${definition.priceMonthlyUsd} to match the plan shown in the app.`,
      503,
      'price_mismatch'
    );
  }
}

async function verifyCreditPackPrice(
  packId: CreditPackId,
  priceId: string,
  secretKey: string
): Promise<void> {
  const pack = CREDIT_PACKS[packId];
  const price = await stripeRequest(
    'GET',
    `/prices/${encodeURIComponent(priceId)}`,
    secretKey
  );
  const recurring = record(price.recurring);
  const matchesPack =
    price.active !== false &&
    price.unit_amount === pack.priceUsd * 100 &&
    text(price.currency)?.toLowerCase() === 'usd' &&
    !text(recurring?.interval);
  if (!matchesPack) {
    throw new StripeApiError(
      `The ${pack.name} price in Stripe must be an active one-time USD price of $${pack.priceUsd} to match the credit pack shown in the app.`,
      503,
      'price_mismatch'
    );
  }
}

async function openCheckoutSession(
  params: URLSearchParams,
  secretKey: string
): Promise<{ id: string; url: string }> {
  const session = await stripeRequest('POST', '/checkout/sessions', secretKey, params);
  const url = text(session.url) ?? '';
  const id = text(session.id) ?? '';
  if (!url || !id) {
    throw new StripeApiError(
      'Stripe returned a checkout session without a link.',
      502,
      'invalid_response'
    );
  }
  return { id, url };
}

function setCheckoutCustomer(
  params: URLSearchParams,
  customerId: string | null | undefined,
  userEmail: string
): void {
  if (customerId) {
    params.set('customer', customerId);
  } else {
    params.set('customer_email', userEmail);
  }
}

export async function createCheckoutSession(
  input: CheckoutSessionInput,
  config: BillingConfig
): Promise<{ id: string; url: string }> {
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const priceId = priceIdForPlan(input.plan, config);
  if (!priceId) {
    throw new StripeApiError(
      `Billing is not configured: no Stripe price is set for the ${input.plan} plan.`,
      503,
      'billing_not_configured'
    );
  }
  await verifyPlanPrice(input.plan, priceId, config.secretKey);
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set(
    'success_url',
    `${input.origin}/?tab=account&billing=success&session_id={CHECKOUT_SESSION_ID}`
  );
  params.set('cancel_url', `${input.origin}/?tab=account&billing=cancelled`);
  params.set('client_reference_id', input.workspaceId);
  params.set('metadata[workspace_id]', input.workspaceId);
  params.set('metadata[plan]', input.plan);
  params.set('subscription_data[metadata][workspace_id]', input.workspaceId);
  params.set('subscription_data[metadata][plan]', input.plan);
  setCheckoutCustomer(params, input.customerId, input.userEmail);
  return openCheckoutSession(params, config.secretKey);
}

export async function createCreditPackCheckoutSession(
  input: CreditPackCheckoutInput,
  config: BillingConfig
): Promise<{ id: string; url: string }> {
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const priceId = priceIdForCreditPack(input.pack, config);
  if (!priceId) {
    throw new StripeApiError(
      `Billing is not configured: no Stripe price is set for the ${input.pack} credit pack.`,
      503,
      'billing_not_configured'
    );
  }
  await verifyCreditPackPrice(input.pack, priceId, config.secretKey);
  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set(
    'success_url',
    `${input.origin}/?tab=account&billing=credits_success&session_id={CHECKOUT_SESSION_ID}`
  );
  params.set('cancel_url', `${input.origin}/?tab=account&billing=cancelled`);
  params.set('client_reference_id', input.workspaceId);
  params.set('metadata[workspace_id]', input.workspaceId);
  params.set('metadata[kind]', 'credits');
  params.set('metadata[pack]', input.pack);
  params.set('payment_intent_data[metadata][workspace_id]', input.workspaceId);
  params.set('payment_intent_data[metadata][pack]', input.pack);
  setCheckoutCustomer(params, input.customerId, input.userEmail);
  return openCheckoutSession(params, config.secretKey);
}

export async function createPortalSession(
  input: { customerId: string; origin: string },
  config: BillingConfig
): Promise<{ url: string }> {
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const params = new URLSearchParams();
  params.set('customer', input.customerId);
  params.set('return_url', `${input.origin}/?tab=account&billing=portal`);
  const session = await stripeRequest(
    'POST',
    '/billing_portal/sessions',
    config.secretKey,
    params
  );
  const url = text(session.url) ?? '';
  if (!url) {
    throw new StripeApiError(
      'Stripe returned a billing portal session without a link.',
      502,
      'invalid_response'
    );
  }
  return { url };
}

export class StripeWebhookError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401
  ) {
    super(message);
    this.name = 'StripeWebhookError';
  }
}

export interface StripeEvent {
  id: string;
  type: string;
  object: Record<string, unknown>;
  /** Event creation time in Unix seconds, used to drop stale deliveries. */
  created: number | null;
  /** Stripe livemode flag: true live, false test, null when absent. */
  livemode: boolean | null;
}

/**
 * Checks the Stripe-Signature header (HMAC-SHA256 of "timestamp.payload") and
 * reads the event. The raw body is required: parsing and re-encoding changes
 * the bytes and breaks the check.
 */
export function verifyStripeWebhook(
  payload: string,
  signatureHeader: string | null | undefined,
  secret: string,
  options: { now?: number; toleranceSeconds?: number } = {}
): StripeEvent {
  const header = String(signatureHeader ?? '').trim();
  if (!header) {
    throw new StripeWebhookError('The request has no Stripe-Signature header.', 401);
  }
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, ...rest] = part.trim().split('=');
    const value = rest.join('=');
    if (key === 't') timestamp = value;
    else if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) {
    throw new StripeWebhookError('The Stripe-Signature header is malformed.', 401);
  }
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? STRIPE_WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(now - Number(timestamp)) > tolerance) {
    throw new StripeWebhookError(
      'The webhook timestamp is outside the allowed tolerance.',
      401
    );
  }
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`)
    .digest();
  let valid = false;
  for (const signature of signatures) {
    if (!/^[a-f0-9]{64}$/i.test(signature)) continue;
    const candidate = Buffer.from(signature, 'hex');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      valid = true;
      break;
    }
  }
  if (!valid) {
    throw new StripeWebhookError('The webhook signature is invalid.', 401);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new StripeWebhookError('The webhook body is not valid JSON.', 400);
  }
  const event = record(parsed);
  if (!event) {
    throw new StripeWebhookError('The webhook body must be a JSON object.', 400);
  }
  const data = record(event.data);
  const object = record(data?.object);
  const id = text(event.id) ?? '';
  const type = text(event.type) ?? '';
  if (!id || !type || !object) {
    throw new StripeWebhookError(
      'The webhook event is missing an id, type, or object.',
      400
    );
  }
  const createdRaw = event.created;
  const created =
    typeof createdRaw === 'number' && Number.isFinite(createdRaw) && createdRaw > 0
      ? Math.floor(createdRaw)
      : null;
  const livemode = typeof event.livemode === 'boolean' ? event.livemode : null;
  return { id, type, object, created, livemode };
}

export interface BillingEventResult {
  action: 'processed' | 'duplicate' | 'ignored';
  reason?: string;
  workspaceId?: string;
  plan?: PlanId;
  effectivePlan?: PlanId;
  status?: string;
  /** Credits added by a paid credit pack. */
  credits?: number;
  /** Credits taken back from a refunded or disputed credit pack. */
  revokedCredits?: number;
  /** Credits returned after a won dispute or a released inquiry. */
  restoredCredits?: number;
  pack?: CreditPackId;
}

function checkoutWorkspaceHint(session: Record<string, unknown>): string | null {
  const metadata = record(session.metadata) ?? {};
  return text(metadata.workspace_id) ?? text(session.client_reference_id);
}

interface ApplyOutcome {
  result: BillingEventResult;
  changed: boolean;
  detail: string;
}

/**
 * Applies one Stripe event to the workspace entitlement row. Ordering and the
 * event-id check happen in one transaction with the row locked, so late,
 * retried or concurrent deliveries cannot bring back a canceled plan, remove
 * a newer one, or record the same change twice.
 */
async function applySubscriptionUpdate(
  workspaceId: string,
  subscription: ParsedStripeSubscription,
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const deleted = event.type === 'customer.subscription.deleted';
  const status = deleted ? 'canceled' : subscription.status || 'inactive';
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  // The Stripe objects carry livemode. If an event omits it, the key that
  // read the object tells the mode: test keys only see test objects.
  const stripeLivemode =
    subscription.livemode ??
    event.livemode ??
    (config.secretKey ? !isTestStripeKey(config.secretKey) : null);

  const outcome = await transaction<ApplyOutcome>(async (tx) => {
    const seen = await tx.all<{ event_id: string }>(
      'SELECT event_id FROM billing_events WHERE event_id = ?',
      [event.id]
    );
    if (seen.length > 0) {
      return { result: { action: 'duplicate', workspaceId }, changed: false, detail: '' };
    }
    const rows = await tx.all<BillingRow>(
      `SELECT workspace_id, plan, status, stripe_customer_id, stripe_subscription_id,
              stripe_price_id, current_period_end, cancel_at_period_end, updated_at,
              last_event_created, stripe_livemode
       FROM workspace_billing WHERE workspace_id = ?${lockClause}`,
      [workspaceId]
    );
    const existing = rows[0] ? toBillingRecord(rows[0]) : null;

    const ignored = async (reason: string): Promise<ApplyOutcome> => {
      await rememberEvent(tx, event.id, event.type);
      return { result: { action: 'ignored', reason, workspaceId }, changed: false, detail: '' };
    };

    // Local test-mode activity must never overwrite a live entitlement. A
    // live event may replace a stale test-mode row under a live key, but a
    // test-mode event never replaces a row created in live mode.
    if (existing?.stripeLivemode === true && stripeLivemode !== true) {
      logWarn('billing.cross_mode_skipped', {
        eventId: event.id,
        eventType: event.type,
        workspaceId,
        eventLivemode: stripeLivemode,
      });
      return ignored('other_mode');
    }

    // Stripe can deliver or retry events out of order. An event that was
    // created before the newest applied one must not change the plan state.
    if (
      existing?.lastEventCreated != null &&
      event.created != null &&
      event.created < existing.lastEventCreated
    ) {
      logWarn('billing.stale_event_skipped', {
        eventId: event.id,
        eventType: event.type,
        workspaceId,
        eventCreated: event.created,
        lastEventCreated: existing.lastEventCreated,
      });
      return ignored('stale_event');
    }

    const mappedPlan = planForPriceId(subscription.priceId, config);
    if (
      existing?.stripeSubscriptionId &&
      subscription.id &&
      existing.stripeSubscriptionId !== subscription.id
    ) {
      // An event for an older subscription never touches the current one. A
      // free workspace may adopt a new paid subscription; nothing else may.
      const currentIsPaid =
        effectivePlanForStored(
          existing.plan,
          existing.status,
          existing.stripeLivemode,
          config.secretKey
        ) !== 'free';
      const candidateIsPaid =
        !deleted &&
        mappedPlan !== null &&
        effectivePlanForStored(mappedPlan, status, stripeLivemode, config.secretKey) !== 'free';
      if (currentIsPaid || !candidateIsPaid) {
        logWarn('billing.other_subscription_skipped', {
          eventId: event.id,
          eventType: event.type,
          workspaceId,
          currentSubscriptionId: existing.stripeSubscriptionId,
          eventSubscriptionId: subscription.id,
        });
        return ignored('other_subscription');
      }
    }

    let plan: PlanId;
    if (mappedPlan) {
      plan = mappedPlan;
    } else if (deleted) {
      plan = existing?.plan ?? 'free';
    } else {
      logWarn('billing.unknown_price', {
        eventId: event.id,
        workspaceId,
        priceId: subscription.priceId,
      });
      return ignored('unknown_price');
    }

    const lastEventCreated =
      Math.max(existing?.lastEventCreated ?? 0, event.created ?? 0) || null;
    await upsertWorkspaceBilling(tx, {
      workspaceId,
      plan,
      status,
      stripeCustomerId: subscription.customerId,
      stripeSubscriptionId: subscription.id || existing?.stripeSubscriptionId || null,
      stripePriceId: subscription.priceId,
      currentPeriodEnd: subscription.currentPeriodEnd,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      lastEventCreated,
      stripeLivemode,
    });
    await rememberEvent(tx, event.id, event.type);

    const effective = effectivePlanForStored(plan, status, stripeLivemode, config.secretKey);
    const previousEffective = existing
      ? effectivePlanForStored(
          existing.plan,
          existing.status,
          existing.stripeLivemode,
          config.secretKey
        )
      : 'free';
    if (stripeLivemode !== null) {
      const planCredits = effective === 'free' ? 0 : PLANS[effective].creditsPerMonth;
      const sameMode = existing !== null && existing.stripeLivemode === stripeLivemode;
      // A new subscription, a plan change, a paid renewal or a recovery from
      // past due or a legacy row without a credit balance gets the monthly
      // allowance. Stripe advances the billing period before a renewal charge
      // succeeds, so a past-due period change must wait for active/trialing.
      // Repeated updates inside the same paid period (such as a cancellation
      // toggle) keep the credits already spent, so they cannot refill them.
      const periodChanged =
        (existing?.currentPeriodEnd ?? null) !== (subscription.currentPeriodEnd ?? null);
      const paidStatus = status === 'active' || status === 'trialing';
      const renewalOrRecovery =
        paidStatus && (periodChanged || existing?.status === 'past_due');
      const shouldSetCredits =
        effective === 'free' ||
        !existing ||
        !sameMode ||
        previousEffective !== effective ||
        existing.plan !== plan ||
        renewalOrRecovery ||
        !(await hasCreditRow(tx, workspaceId, stripeLivemode));
      if (shouldSetCredits) {
        await setPlanCredits(
          tx,
          workspaceId,
          stripeLivemode,
          planCredits,
          effective === 'free' ? null : subscription.currentPeriodEnd
        );
      }
    }
    const changed =
      !existing ||
      previousEffective !== effective ||
      existing.plan !== plan ||
      existing.status !== status;
    return {
      result: {
        action: 'processed',
        workspaceId,
        plan,
        effectivePlan: effective,
        status,
      },
      changed,
      detail: changed ? `Stripe ${event.type}: plan ${plan}, status ${status}` : '',
    };
  });

  if (outcome.result.action === 'processed') {
    if (outcome.changed) {
      await recordAudit(
        workspaceId,
        'stripe',
        'billing.subscription_updated',
        outcome.detail
      );
    }
    logInfo('billing.subscription_applied', {
      workspaceId,
      plan: outcome.result.plan,
      status: outcome.result.status,
      effectivePlan: outcome.result.effectivePlan,
      eventType: event.type,
      changed: outcome.changed,
    });
  }
  return outcome.result;
}

function sessionStripeLivemode(
  event: StripeEvent,
  session: Record<string, unknown>,
  config: BillingConfig
): boolean | null {
  if (typeof session.livemode === 'boolean') return session.livemode;
  if (event.livemode !== null) return event.livemode;
  if (!config.secretKey) return null;
  return !isTestStripeKey(config.secretKey);
}

/**
 * Credits a paid credit-pack Checkout Session exactly once. It is used by the
 * webhook and by the return-page sync, so a late webhook never loses credits.
 */
async function handleCreditPackSession(
  event: StripeEvent,
  session: Record<string, unknown>,
  sessionId: string,
  workspaceId: string,
  config: BillingConfig
): Promise<BillingEventResult> {
  if (text(session.payment_status) !== 'paid') {
    return { action: 'ignored', reason: 'payment_not_paid' };
  }
  const metadata = record(session.metadata) ?? {};
  const packId = text(metadata.pack);
  if (text(metadata.kind) !== 'credits' || !isCreditPackId(packId)) {
    logWarn('billing.credit_pack_incomplete', {
      eventId: event.id,
      hasPack: Boolean(packId),
    });
    return { action: 'ignored', reason: 'missing_reference' };
  }
  const livemode = sessionStripeLivemode(event, session, config);
  if (livemode === null) return { action: 'ignored', reason: 'missing_reference' };
  // A test-mode payment must never add live credits, and the reverse.
  if (config.secretKey && livemode !== !isTestStripeKey(config.secretKey)) {
    return { action: 'ignored', reason: 'mode_mismatch' };
  }
  const pack = CREDIT_PACKS[packId];
  const fulfillment = await fulfillCreditPackPurchase({
    workspaceId,
    stripeLivemode: livemode,
    sessionId,
    packId,
    paymentIntentId: stripeId(session.payment_intent),
    amountPaidCents: positiveInteger(session.amount_total),
    eventId: event.id,
    eventType: event.type,
  });
  if (!fulfillment.applied) {
    return { action: 'duplicate', workspaceId };
  }
  await recordAudit(
    workspaceId,
    'stripe',
    'billing.credits_purchased',
    `Stripe ${event.type}: ${pack.credits} build credits (${pack.name})`
  );
  logInfo('billing.credits_purchased', {
    workspaceId,
    pack: packId,
    credits: pack.credits,
    totalCredits: fulfillment.balance.totalCredits,
    eventType: event.type,
  });
  return { action: 'processed', workspaceId, credits: pack.credits, pack: packId };
}

function positiveInteger(value: unknown): number | null {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function chargeRefundState(charge: Record<string, unknown>): CreditPackRefundState {
  const fullyRefunded = charge.refunded === true;
  const amount = positiveInteger(charge.amount);
  const refunded =
    positiveInteger(charge.amount_refunded) ?? (fullyRefunded ? (amount ?? 0) : 0);
  return { refundedAmountCents: refunded, fullyRefunded };
}

/**
 * True while a dispute holds the payment. Inquiry warnings (warning_*) do not
 * withdraw funds, and a won dispute releases them. A lost dispute keeps the
 * credits revoked because the money is gone.
 */
function disputeIsHeld(eventType: string, status: string | null): boolean {
  if (eventType === 'charge.dispute.funds_withdrawn') return true;
  if (eventType === 'charge.dispute.funds_reinstated') return false;
  const normalized = (status ?? '').toLowerCase();
  if (normalized.startsWith('warning_')) return false;
  if (normalized === 'won') return false;
  return true;
}

async function findCheckoutSessionByPaymentIntent(
  paymentIntentId: string,
  secretKey: string
): Promise<Record<string, unknown> | null> {
  const params = new URLSearchParams();
  params.set('payment_intent', paymentIntentId);
  params.set('limit', '1');
  const list = await stripeRequest(
    'GET',
    `/checkout/sessions?${params.toString()}`,
    secretKey
  );
  const rows = Array.isArray(list.data) ? list.data : [];
  return record(rows[0]);
}

async function findCreditPackPurchaseForReversal(
  paymentIntentId: string,
  stripeLivemode: boolean,
  config: BillingConfig
): Promise<
  | { purchase: CreditPackReversalTarget }
  | { reason: string }
> {
  const direct = await readCreditPackPurchaseByPaymentIntent(
    paymentIntentId,
    stripeLivemode
  );
  if (direct) {
    if (!isCreditPackId(direct.packId)) return { reason: 'not_credit_pack' };
    return {
      purchase: {
        sessionId: direct.sessionId,
        workspaceId: direct.workspaceId,
        packId: direct.packId,
        stripeLivemode,
      },
    };
  }

  // Older purchases have no stored PaymentIntent id, and a refund can arrive
  // before checkout fulfillment. Ask Stripe which Checkout Session owns it.
  if (!config.secretKey) return { reason: 'unknown_purchase' };
  const session = await findCheckoutSessionByPaymentIntent(
    paymentIntentId,
    config.secretKey
  );
  if (!session) return { reason: 'unknown_purchase' };
  const sessionId = text(session.id);
  const metadata = record(session.metadata) ?? {};
  const workspaceId =
    text(metadata.workspace_id) ?? text(session.client_reference_id);
  const packId = text(metadata.pack);
  if (
    !sessionId ||
    text(session.mode) !== 'payment' ||
    text(metadata.kind) !== 'credits' ||
    !isCreditPackId(packId) ||
    !workspaceId
  ) {
    return { reason: 'not_credit_pack' };
  }
  if (typeof session.livemode === 'boolean' && session.livemode !== stripeLivemode) {
    return { reason: 'mode_mismatch' };
  }
  const sessionIntent = stripeId(session.payment_intent);
  if (sessionIntent && sessionIntent !== paymentIntentId) {
    return { reason: 'unknown_purchase' };
  }

  const existing = await readCreditPackPurchaseBySession(sessionId);
  if (existing) {
    if (!isCreditPackId(existing.packId)) return { reason: 'not_credit_pack' };
    if (existing.stripeLivemode !== stripeLivemode) {
      return { reason: 'mode_mismatch' };
    }
    return {
      purchase: {
        sessionId: existing.sessionId,
        workspaceId: existing.workspaceId,
        packId: existing.packId,
        stripeLivemode,
      },
    };
  }
  if (text(session.payment_status) !== 'paid') {
    return { reason: 'payment_not_paid' };
  }
  return {
    purchase: { sessionId, workspaceId, packId, stripeLivemode },
  };
}

interface CreditPackReversalTarget {
  sessionId: string;
  workspaceId: string;
  packId: CreditPackId;
  stripeLivemode: boolean;
}

async function handleCreditPackReversal(
  event: StripeEvent,
  config: BillingConfig,
  input: {
    paymentIntentId: string | null;
    stripeLivemode: boolean | null;
    amountPaidCents?: number | null;
    refund?: CreditPackRefundState;
    dispute?: CreditPackDisputeState;
  }
): Promise<BillingEventResult> {
  if (!input.paymentIntentId || input.stripeLivemode === null) {
    return { action: 'ignored', reason: 'missing_reference' };
  }
  if (
    config.secretKey &&
    input.stripeLivemode !== !isTestStripeKey(config.secretKey)
  ) {
    return { action: 'ignored', reason: 'mode_mismatch' };
  }
  const found = await findCreditPackPurchaseForReversal(
    input.paymentIntentId,
    input.stripeLivemode,
    config
  );
  if ('reason' in found) return { action: 'ignored', reason: found.reason };
  const purchase = found.purchase;

  const result = await revokeCreditPackPurchase({
    sessionId: purchase.sessionId,
    workspaceId: purchase.workspaceId,
    packId: purchase.packId,
    stripeLivemode: purchase.stripeLivemode,
    paymentIntentId: input.paymentIntentId,
    amountPaidCents: input.amountPaidCents,
    refund: input.refund,
    dispute: input.dispute,
    eventId: event.id,
    eventType: event.type,
  });
  if (result.duplicateEvent) {
    return { action: 'duplicate', workspaceId: purchase.workspaceId };
  }
  if (!result.applied) {
    return {
      action: 'ignored',
      reason: result.reason ?? 'already_revoked',
      workspaceId: purchase.workspaceId,
    };
  }

  const pack = CREDIT_PACKS[purchase.packId];
  if (result.restoredCredits > 0) {
    await recordAudit(
      purchase.workspaceId,
      'stripe',
      'billing.credits_restored',
      `Stripe ${event.type}: ${result.restoredCredits} build credits restored (${pack.name})`
    );
    logInfo('billing.credits_restored', {
      workspaceId: purchase.workspaceId,
      pack: purchase.packId,
      restoredCredits: result.restoredCredits,
      totalRevokedCredits: result.totalRevokedCredits,
      totalCredits: result.balance.totalCredits,
      eventType: event.type,
    });
  }
  if (result.revokedCredits > 0) {
    await recordAudit(
      purchase.workspaceId,
      'stripe',
      'billing.credits_revoked',
      `Stripe ${event.type}: ${result.revokedCredits} build credits revoked (${pack.name})`
    );
    logInfo('billing.credits_revoked', {
      workspaceId: purchase.workspaceId,
      pack: purchase.packId,
      revokedCredits: result.revokedCredits,
      totalRevokedCredits: result.totalRevokedCredits,
      totalCredits: result.balance.totalCredits,
      eventType: event.type,
    });
  }
  return {
    action: 'processed',
    workspaceId: purchase.workspaceId,
    pack: purchase.packId,
    ...(result.revokedCredits > 0 ? { revokedCredits: result.revokedCredits } : {}),
    ...(result.restoredCredits > 0 ? { restoredCredits: result.restoredCredits } : {}),
  };
}

async function handleChargeRefunded(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const charge = event.object;
  return handleCreditPackReversal(event, config, {
    paymentIntentId: stripeId(charge.payment_intent),
    stripeLivemode: sessionStripeLivemode(event, charge, config),
    amountPaidCents: positiveInteger(charge.amount),
    refund: chargeRefundState(charge),
  });
}

async function disputeDetails(
  dispute: Record<string, unknown>,
  config: BillingConfig
): Promise<{ paymentIntentId: string | null; chargeAmountCents: number | null }> {
  const chargeObject = record(dispute.charge);
  let paymentIntentId = stripeId(dispute.payment_intent);
  let chargeAmountCents = chargeObject ? positiveInteger(chargeObject.amount) : null;
  if (!paymentIntentId && chargeObject) {
    paymentIntentId = stripeId(chargeObject.payment_intent);
  }
  if (!paymentIntentId) {
    const chargeId = stripeId(dispute.charge);
    if (chargeId && config.secretKey) {
      const charge = await stripeRequest(
        'GET',
        `/charges/${encodeURIComponent(chargeId)}`,
        config.secretKey
      );
      paymentIntentId = stripeId(charge.payment_intent);
      chargeAmountCents = positiveInteger(charge.amount);
    }
  }
  return { paymentIntentId, chargeAmountCents };
}

async function handleChargeDisputeEvent(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const dispute = event.object;
  const details = await disputeDetails(dispute, config);
  const status = text(dispute.status) ?? '';
  const normalizedStatus = status.toLowerCase();
  const reinstatesFunds = event.type === 'charge.dispute.funds_reinstated';
  return handleCreditPackReversal(event, config, {
    paymentIntentId: details.paymentIntentId,
    stripeLivemode: sessionStripeLivemode(event, dispute, config),
    amountPaidCents: details.chargeAmountCents,
    dispute: {
      disputeId: text(dispute.id) ?? event.id,
      amountCents: positiveInteger(dispute.amount) ?? 0,
      held: disputeIsHeld(event.type, status),
      closed:
        event.type === 'charge.dispute.closed' ||
        normalizedStatus === 'won' ||
        normalizedStatus === 'lost' ||
        normalizedStatus === 'warning_closed',
      reinstatesFunds,
      eventCreated: event.created,
    },
  });
}

async function handleCheckoutCompleted(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const session = event.object;
  const mode = text(session.mode);
  if (mode === 'payment') {
    const creditWorkspaceId = checkoutWorkspaceHint(session);
    const creditSessionId = text(session.id);
    if (!creditWorkspaceId || !creditSessionId) {
      logWarn('billing.credit_pack_incomplete', {
        eventId: event.id,
        hasWorkspace: Boolean(creditWorkspaceId),
        hasSession: Boolean(creditSessionId),
      });
      return { action: 'ignored', reason: 'missing_reference' };
    }
    return handleCreditPackSession(
      event,
      session,
      creditSessionId,
      creditWorkspaceId,
      config
    );
  }
  if (mode !== 'subscription') {
    return { action: 'ignored', reason: 'not_subscription' };
  }
  const workspaceId = checkoutWorkspaceHint(session);
  const subscriptionId = stripeId(session.subscription);
  if (!workspaceId || !subscriptionId) {
    logWarn('billing.checkout_incomplete', {
      eventId: event.id,
      hasWorkspace: Boolean(workspaceId),
      hasSubscription: Boolean(subscriptionId),
    });
    return { action: 'ignored', reason: 'missing_reference' };
  }
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const subscription = parseStripeSubscription(
    await retrieveSubscription(subscriptionId, config.secretKey)
  );
  if (!subscription.id) subscription.id = subscriptionId;
  return applySubscriptionUpdate(workspaceId, subscription, event, config);
}

async function applyRetrievedSubscription(
  subscription: ParsedStripeSubscription,
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const workspaceId =
    subscription.workspaceId ??
    (await findWorkspaceByStripeReference(subscription.id || null, subscription.customerId));
  if (!workspaceId) {
    logWarn('billing.subscription_unmatched', {
      eventId: event.id,
      eventType: event.type,
      workspaceId: null,
      subscriptionId: subscription.id,
    });
    return { action: 'ignored', reason: 'unknown_workspace' };
  }
  return applySubscriptionUpdate(workspaceId, subscription, event, config);
}

async function handleSubscriptionEvent(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  return applyRetrievedSubscription(parseStripeSubscription(event.object), event, config);
}

/**
 * A paid renewal invoice rolls the subscription into a new billing period.
 * Reading the subscription confirms the new period end; applySubscriptionUpdate
 * resets plan credits only when the period actually changed, so the companion
 * subscription.updated event cannot grant the allowance twice.
 */
function invoiceSubscriptionId(invoice: Record<string, unknown>): string | null {
  const direct = stripeId(invoice.subscription);
  if (direct) return direct;
  // Stripe API 2025-03-31.basil moved the subscription reference under parent.
  const parent = record(invoice.parent);
  const details = record(parent?.subscription_details);
  return stripeId(details?.subscription);
}

async function handleInvoicePaid(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const invoice = event.object;
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    return { action: 'ignored', reason: 'not_subscription' };
  }
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const parsed = parseStripeSubscription(
    await retrieveSubscription(subscriptionId, config.secretKey)
  );
  if (!parsed.id) parsed.id = subscriptionId;
  return applyRetrievedSubscription(parsed, event, config);
}

export async function handleStripeEvent(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  if (await eventAlreadyProcessed(event.id)) {
    return { action: 'duplicate' };
  }
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return handleCheckoutCompleted(event, config);
    case 'checkout.session.expired':
      // The safe billing health check expires its own test session and waits
      // for this notice. Record it so the check can confirm delivery and
      // processing without touching any workspace or plan.
      await transaction(async (tx) => rememberEvent(tx, event.id, event.type));
      logInfo('billing.webhook_ignored', {
        eventId: event.id,
        eventType: event.type,
        reason: 'checkout_expired',
      });
      return { action: 'ignored', reason: 'checkout_expired' };
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return handleSubscriptionEvent(event, config);
    case 'invoice.paid':
      return handleInvoicePaid(event, config);
    case 'charge.refunded':
      return handleChargeRefunded(event, config);
    case 'charge.dispute.created':
    case 'charge.dispute.updated':
    case 'charge.dispute.closed':
    case 'charge.dispute.funds_withdrawn':
    case 'charge.dispute.funds_reinstated':
      return handleChargeDisputeEvent(event, config);
    default:
      logInfo('billing.webhook_ignored', {
        eventId: event.id,
        eventType: event.type,
      });
      return { action: 'ignored', reason: 'unsupported_event' };
  }
}

export interface CheckoutSyncResult {
  synced: boolean;
  plan: PlanId;
  status: string;
  reason?: string;
  /** Credits added when this sync confirmed a credit-pack purchase. */
  creditsAdded?: number;
}

/**
 * Confirms a finished Checkout Session straight from Stripe. The webhook is the
 * main path; this covers a delayed or missed delivery when the buyer returns to
 * the app.
 */
export async function syncCheckoutSession(
  workspaceId: string,
  sessionId: string,
  config: BillingConfig
): Promise<CheckoutSyncResult> {
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const session = await stripeRequest(
    'GET',
    `/checkout/sessions/${encodeURIComponent(sessionId)}`,
    config.secretKey
  );
  const sessionWorkspace = checkoutWorkspaceHint(session);
  if (!sessionWorkspace || sessionWorkspace !== workspaceId) {
    throw new StripeApiError(
      'This checkout session belongs to another workspace.',
      404,
      'checkout_session_not_found'
    );
  }
  if (text(session.mode) === 'payment') {
    const metadata = record(session.metadata) ?? {};
    const packId = text(metadata.pack);
    if (text(metadata.kind) !== 'credits' || !isCreditPackId(packId)) {
      return {
        synced: false,
        plan: await getEffectivePlan(workspaceId, { config }),
        status: '',
        reason: 'not_subscription',
      };
    }
    const credited = await handleCreditPackSession(
      {
        id: `checkout-sync:${sessionId}`,
        type: 'checkout.session.sync',
        object: {},
        created: Math.floor(Date.now() / 1000),
        livemode: null,
      },
      session,
      sessionId,
      workspaceId,
      config
    );
    return {
      synced: credited.action === 'processed',
      plan: await getEffectivePlan(workspaceId, { config }),
      status: 'credits',
      ...(credited.credits === undefined ? {} : { creditsAdded: credited.credits }),
      ...(credited.reason ? { reason: credited.reason } : {}),
    };
  }
  const subscriptionId = stripeId(session.subscription);
  if (text(session.mode) !== 'subscription' || !subscriptionId) {
    return {
      synced: false,
      plan: await getEffectivePlan(workspaceId, { config }),
      status: '',
      reason: 'not_subscription',
    };
  }
  const subscription = parseStripeSubscription(
    await retrieveSubscription(subscriptionId, config.secretKey)
  );
  if (!subscription.id) subscription.id = subscriptionId;
  // This reads the live subscription from Stripe, so it counts as the state
  // as of now; events created earlier cannot undo it.
  const result = await applySubscriptionUpdate(
    workspaceId,
    subscription,
    {
      id: `checkout-sync:${sessionId}`,
      type: 'checkout.session.sync',
      object: {},
      created: Math.floor(Date.now() / 1000),
      livemode: null,
    },
    config
  );
  return {
    synced: result.action !== 'ignored',
    plan: await getEffectivePlan(workspaceId, { config }),
    status: subscription.status,
    reason: result.reason,
  };
}

export interface PlanChangeResult {
  plan: PaidPlanId;
  effectivePlan: PlanId;
  status: string;
  /** "charged" holds a prorated upgrade charge, "credited" a downgrade credit. */
  proration: 'charged' | 'credited' | 'none';
  /** True when the switch removed a cancellation scheduled for period end. */
  resumed: boolean;
}

/**
 * Switches an active paid subscription to another paid plan on the same Stripe
 * subscription. An upgrade invoices the prorated difference right away and
 * only takes effect when that payment succeeds; a downgrade credits the unused
 * time on the next invoice.
 */
export async function changeSubscriptionPlan(
  workspaceId: string,
  targetPlan: PaidPlanId,
  config: BillingConfig
): Promise<PlanChangeResult> {
  if (!config.secretKey) {
    throw new StripeApiError(
      'Billing is not configured: STRIPE_SECRET_KEY is not set.',
      503,
      'billing_not_configured'
    );
  }
  const targetPriceId = priceIdForPlan(targetPlan, config);
  if (!targetPriceId) {
    throw new StripeApiError(
      `Billing is not configured: no Stripe price is set for the ${targetPlan} plan.`,
      503,
      'billing_not_configured'
    );
  }
  const stored = await readWorkspaceBilling(workspaceId);
  const currentEffective = stored
    ? effectivePlanForStored(
        stored.plan,
        stored.status,
        stored.stripeLivemode,
        config.secretKey
      )
    : 'free';
  if (!stored?.stripeSubscriptionId || currentEffective === 'free') {
    throw new StripeApiError(
      'This workspace has no active paid subscription. Choose a plan to start checkout.',
      409,
      'no_active_subscription'
    );
  }
  if (stored.plan === targetPlan) {
    throw new StripeApiError(
      `This workspace is already on the ${PLANS[targetPlan].name} plan.`,
      409,
      'same_plan'
    );
  }

  const subscriptionId = stored.stripeSubscriptionId;
  const live = parseStripeSubscription(
    await retrieveSubscription(subscriptionId, config.secretKey)
  );
  if (!live.id) live.id = subscriptionId;
  if (!PAID_STATUSES.has(live.status)) {
    throw new StripeApiError(
      'This subscription is not active. Choose a plan to start checkout.',
      409,
      'no_active_subscription'
    );
  }
  if (
    stored.stripeCustomerId &&
    live.customerId &&
    live.customerId !== stored.stripeCustomerId
  ) {
    throw new StripeApiError(
      'This subscription does not match the workspace billing account.',
      409,
      'subscription_mismatch'
    );
  }
  const now = Math.max(Math.floor(Date.now() / 1000), stored.lastEventCreated ?? 0);
  const livePlan = planForPriceId(live.priceId, config);
  if (livePlan === targetPlan) {
    // Stripe is already on the target price (for example, the portal changed
    // it before this request). Bring the workspace row up to date.
    await applySubscriptionUpdate(
      workspaceId,
      live,
      {
        id: `plan-change-sync:${subscriptionId}:${now}`,
        type: 'billing.plan_change_sync',
        object: {},
        created: now,
        livemode: null,
      },
      config
    );
    return {
      plan: targetPlan,
      effectivePlan: await getEffectivePlan(workspaceId),
      status: live.status,
      proration: 'none',
      resumed: false,
    };
  }
  if (!live.itemId) {
    throw new StripeApiError(
      'Stripe did not return a subscription item to update.',
      502,
      'invalid_response'
    );
  }
  await verifyPlanPrice(targetPlan, targetPriceId, config.secretKey);
  const currentMonthlyUsd = livePlan ? PLANS[livePlan].priceMonthlyUsd : 0;
  const upgrade = PLANS[targetPlan].priceMonthlyUsd > currentMonthlyUsd;
  const wasCanceling = live.cancelAtPeriodEnd;
  const params = new URLSearchParams();
  params.set('items[0][id]', live.itemId);
  params.set('items[0][price]', targetPriceId);
  // A plan switch keeps the subscription on the new plan, so a cancellation
  // scheduled for period end is removed. The customer can cancel again later.
  params.set('cancel_at_period_end', 'false');
  params.set('proration_behavior', upgrade ? 'always_invoice' : 'create_prorations');
  if (upgrade) params.set('payment_behavior', 'error_if_incomplete');
  const updated = parseStripeSubscription(
    await stripeRequest(
      'POST',
      `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      config.secretKey,
      params
    )
  );
  if (!updated.id) updated.id = subscriptionId;
  if (!updated.itemId) updated.itemId = live.itemId;
  await applySubscriptionUpdate(
    workspaceId,
    updated,
    {
      id: `plan-change:${subscriptionId}:${targetPlan}:${now}`,
      type: 'billing.plan_change',
      object: {},
      created: now,
      livemode: null,
    },
    config
  );
  const effective = await getEffectivePlan(workspaceId);
  if (effective !== targetPlan) {
    throw new StripeApiError(
      'Stripe accepted the plan change but the new plan is not active yet. Refresh the plan in a moment.',
      503,
      'plan_change_pending'
    );
  }
  return {
    plan: targetPlan,
    effectivePlan: effective,
    status: updated.status || live.status,
    proration: upgrade ? 'charged' : 'credited',
    resumed: wasCanceling,
  };
}

export async function billingStatus(
  workspaceId: string,
  config: BillingConfig,
  options: { testModeBlocked?: boolean; complimentary?: boolean } = {}
): Promise<BillingStatusPayload> {
  const stored = await readWorkspaceBilling(workspaceId);
  const testModeBlocked = options.testModeBlocked === true;
  const complimentary = options.complimentary === true;
  // A row from the other Stripe mode is not usable with the current key: its
  // customer and subscription ids would fail at Stripe, so report no plan and
  // no customer, which lets Checkout start a fresh subscription in this mode.
  const usable =
    stored && billingRecordMatchesKey(stored.stripeLivemode, config.secretKey) ? stored : null;
  const subscribedPlan = usable ? usable.plan : 'free';
  const status = usable ? usable.status : 'inactive';
  const storedEffective = usable
    ? effectivePlanForStored(
        usable.plan,
        usable.status,
        usable.stripeLivemode,
        config.secretKey
      )
    : 'free';
  const effective = complimentary ? COMPLIMENTARY_PLAN : testModeBlocked ? 'free' : storedEffective;
  const plans: BillingPlanView[] = PAID_PLAN_IDS.map((id) => ({
    ...PLANS[id],
    current: id === effective,
    checkoutReady: Boolean(
      config.secretKey && config.webhookSecret && priceIdForPlan(id, config)
    ),
  }));
  const creditPacks: CreditPackView[] = CREDIT_PACK_IDS.map((id) => ({
    ...CREDIT_PACKS[id],
    checkoutReady: Boolean(
      config.secretKey && config.webhookSecret && priceIdForCreditPack(id, config)
    ),
  }));
  const livemodeForKey = Boolean(config.secretKey) && !isTestStripeKey(config.secretKey);
  const storedCredits =
    config.secretKey && (complimentary || !testModeBlocked)
      ? await readCreditBalance(workspaceId, livemodeForKey)
      : null;
  // Plan credits are only spendable with an active plan. Pack credits carry
  // over but need an active plan when a build spends them. Complimentary
  // owner access shows the full Pro allowance because builds do not spend it.
  const planCredits = complimentary
    ? Math.max(storedCredits?.planCredits ?? 0, PLANS.pro.creditsPerMonth)
    : effective === 'free'
      ? 0
      : (storedCredits?.planCredits ?? 0);
  const packCredits = storedCredits?.packCredits ?? 0;
  const credits = {
    planCredits,
    packCredits,
    totalCredits: planCredits + packCredits,
  };
  return {
    plan: effective,
    complimentary,
    subscribedPlan,
    status,
    currentPeriodEnd: usable?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: usable?.cancelAtPeriodEnd ?? false,
    hasCustomer: Boolean(usable?.stripeCustomerId),
    billingConfigured: billingIsConfigured(config),
    creditPacksConfigured: creditPacksConfigured(config),
    testMode: isTestStripeKey(config.secretKey),
    testModeBlocked,
    webhookConfigured: Boolean(config.webhookSecret),
    missingConfig: config.missing,
    plans,
    credits,
    creditPacks,
  };
}
