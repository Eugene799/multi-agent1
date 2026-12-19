import { createHmac, timingSafeEqual } from 'node:crypto';

import { loadAccountEnvironment } from './account-email';
import { all, isPostgres, transaction, type Db } from './db';
import { logInfo, logWarn } from './logger';
import {
  PLANS,
  PLAN_IDS,
  isPaidPlanId,
  isPlanId,
  type BillingPlanView,
  type BillingStatusPayload,
  type PaidPlanId,
  type PlanId,
} from './plans';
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
  priceStarter?: string;
  pricePro?: string;
  /** Names of the server settings that are not set, never their values. */
  missing: string[];
}

export function billingConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): BillingConfig {
  const secretKey = clean(env.STRIPE_SECRET_KEY);
  const webhookSecret = clean(env.STRIPE_WEBHOOK_SECRET);
  const priceStarter = clean(env.STRIPE_PRICE_STARTER);
  const pricePro = clean(env.STRIPE_PRICE_PRO);
  const missing: string[] = [];
  if (!secretKey) missing.push('STRIPE_SECRET_KEY');
  if (!priceStarter) missing.push('STRIPE_PRICE_STARTER');
  if (!pricePro) missing.push('STRIPE_PRICE_PRO');
  if (!webhookSecret) missing.push('STRIPE_WEBHOOK_SECRET');
  return { secretKey, webhookSecret, priceStarter, pricePro, missing };
}

export async function loadBillingConfig(): Promise<{
  config: BillingConfig;
  env: Record<string, string | undefined>;
}> {
  const env = await loadAccountEnvironment();
  return { config: billingConfig(env), env };
}

export function billingIsConfigured(config: BillingConfig): boolean {
  return config.missing.length === 0;
}

/** True for Stripe test keys (sk_test_ or rk_test_), which never charge real cards. */
export function isTestStripeKey(secretKey: string | undefined): boolean {
  return typeof secretKey === 'string' && /^(sk|rk)_test_/.test(secretKey.trim());
}

export function priceIdForPlan(plan: PaidPlanId, config: BillingConfig): string | undefined {
  return plan === 'starter' ? config.priceStarter : config.pricePro;
}

export function planForPriceId(
  priceId: string | null | undefined,
  config: BillingConfig
): PaidPlanId | null {
  if (!priceId) return null;
  if (config.priceStarter && priceId === config.priceStarter) return 'starter';
  if (config.pricePro && priceId === config.pricePro) return 'pro';
  return null;
}

/**
 * A subscription keeps paid limits while it is active or trialing. Past due is
 * the grace period while Stripe retries the renewal invoice; a canceled,
 * unpaid, paused or incomplete subscription falls back to the Free plan.
 */
const PAID_STATUSES = new Set(['active', 'trialing', 'past_due']);

export function effectivePlanFor(
  subscribedPlan: PlanId,
  status: string | null | undefined
): PlanId {
  const normalized = String(status ?? '').trim().toLowerCase();
  return isPaidPlanId(subscribedPlan) && PAID_STATUSES.has(normalized) ? subscribedPlan : 'free';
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
    cancelAtPeriodEnd:
      row.cancel_at_period_end === true ||
      row.cancel_at_period_end === 1 ||
      row.cancel_at_period_end === '1',
    lastEventCreated:
      row.last_event_created === null || row.last_event_created === undefined
        ? null
        : Number.isFinite(Number(row.last_event_created))
          ? Number(row.last_event_created)
          : null,
    updatedAt: String(row.updated_at),
  };
}

export async function readWorkspaceBilling(
  workspaceId: string
): Promise<WorkspaceBillingRecord | null> {
  const rows = await all<BillingRow>(
    `SELECT workspace_id, plan, status, stripe_customer_id, stripe_subscription_id,
            stripe_price_id, current_period_end, cancel_at_period_end, updated_at,
            last_event_created
     FROM workspace_billing WHERE workspace_id = ?`,
    [workspaceId]
  );
  return rows[0] ? toBillingRecord(rows[0]) : null;
}

export async function getEffectivePlan(workspaceId: string): Promise<PlanId> {
  const record = await readWorkspaceBilling(workspaceId);
  return record ? effectivePlanFor(record.plan, record.status) : 'free';
}

/** Model-backed builds one workspace may start in the rolling window. */
export async function buildLimitForWorkspace(workspaceId: string): Promise<number> {
  return PLANS[await getEffectivePlan(workspaceId)].buildsPerHour;
}

/**
 * Live preview Workers one workspace may keep. The env override exists for
 * operational limits and tests; otherwise the plan sets the ceiling.
 */
export async function previewLimitForWorkspace(
  workspaceId: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): Promise<number> {
  const overrideRaw = (env.FORGEPILOT_PREVIEW_LIMIT ?? '').trim();
  if (overrideRaw) {
    const override = Number(overrideRaw);
    if (Number.isFinite(override) && override >= 0) return override;
  }
  return PLANS[await getEffectivePlan(workspaceId)].livePreviews;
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
}

async function upsertWorkspaceBilling(tx: Db, update: BillingUpdate): Promise<void> {
  await tx.run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, stripe_customer_id, stripe_subscription_id, stripe_price_id,
        current_period_end, cancel_at_period_end, updated_at, last_event_created)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id) DO UPDATE SET
       plan = excluded.plan,
       status = excluded.status,
       stripe_customer_id = COALESCE(excluded.stripe_customer_id, workspace_billing.stripe_customer_id),
       stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, workspace_billing.stripe_subscription_id),
       stripe_price_id = COALESCE(excluded.stripe_price_id, workspace_billing.stripe_price_id),
       current_period_end = excluded.current_period_end,
       cancel_at_period_end = excluded.cancel_at_period_end,
       updated_at = excluded.updated_at,
       last_event_created = COALESCE(excluded.last_event_created, workspace_billing.last_event_created)`,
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
  };
}

async function stripeRequest(
  method: 'GET' | 'POST',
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

export interface CheckoutSessionInput {
  workspaceId: string;
  plan: PaidPlanId;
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
  if (input.customerId) {
    params.set('customer', input.customerId);
  } else {
    params.set('customer_email', input.userEmail);
  }
  const session = await stripeRequest(
    'POST',
    '/checkout/sessions',
    config.secretKey,
    params
  );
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
  return { id, type, object, created };
}

export interface BillingEventResult {
  action: 'processed' | 'duplicate' | 'ignored';
  reason?: string;
  workspaceId?: string;
  plan?: PlanId;
  effectivePlan?: PlanId;
  status?: string;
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
              last_event_created
       FROM workspace_billing WHERE workspace_id = ?${lockClause}`,
      [workspaceId]
    );
    const existing = rows[0] ? toBillingRecord(rows[0]) : null;

    const ignored = async (reason: string): Promise<ApplyOutcome> => {
      await rememberEvent(tx, event.id, event.type);
      return { result: { action: 'ignored', reason, workspaceId }, changed: false, detail: '' };
    };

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
      const currentIsPaid = effectivePlanFor(existing.plan, existing.status) !== 'free';
      const candidateIsPaid =
        !deleted && mappedPlan !== null && effectivePlanFor(mappedPlan, status) !== 'free';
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
    });
    await rememberEvent(tx, event.id, event.type);

    const effective = effectivePlanFor(plan, status);
    const previousEffective = existing
      ? effectivePlanFor(existing.plan, existing.status)
      : 'free';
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

async function handleCheckoutCompleted(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const session = event.object;
  if (text(session.mode) !== 'subscription') {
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

async function handleSubscriptionEvent(
  event: StripeEvent,
  config: BillingConfig
): Promise<BillingEventResult> {
  const parsed = parseStripeSubscription(event.object);
  const workspaceId =
    parsed.workspaceId ??
    (await findWorkspaceByStripeReference(parsed.id || null, parsed.customerId));
  if (!workspaceId) {
    logWarn('billing.subscription_unmatched', {
      eventId: event.id,
      eventType: event.type,
      subscriptionId: parsed.id,
    });
    return { action: 'ignored', reason: 'unknown_workspace' };
  }
  return applySubscriptionUpdate(workspaceId, parsed, event, config);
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
      return handleCheckoutCompleted(event, config);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return handleSubscriptionEvent(event, config);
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
  const subscriptionId = stripeId(session.subscription);
  if (text(session.mode) !== 'subscription' || !subscriptionId) {
    return {
      synced: false,
      plan: await getEffectivePlan(workspaceId),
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
    },
    config
  );
  return {
    synced: result.action !== 'ignored',
    plan: await getEffectivePlan(workspaceId),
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
 * Switches an active paid subscription between Starter and Pro on the same
 * Stripe subscription. An upgrade invoices the prorated difference right away
 * and only takes effect when that payment succeeds; a downgrade credits the
 * unused time on the next invoice.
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
  const currentEffective = stored ? effectivePlanFor(stored.plan, stored.status) : 'free';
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
  config: BillingConfig
): Promise<BillingStatusPayload> {
  const stored = await readWorkspaceBilling(workspaceId);
  const subscribedPlan = stored ? stored.plan : 'free';
  const status = stored ? stored.status : 'inactive';
  const effective = effectivePlanFor(subscribedPlan, status);
  const plans: BillingPlanView[] = PLAN_IDS.map((id) => ({
    ...PLANS[id],
    current: id === effective,
    checkoutReady:
      id === 'free'
        ? false
        : Boolean(
            config.secretKey &&
              config.webhookSecret &&
              priceIdForPlan(id, config)
          ),
  }));
  return {
    plan: effective,
    subscribedPlan,
    status,
    currentPeriodEnd: stored?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: stored?.cancelAtPeriodEnd ?? false,
    hasCustomer: Boolean(stored?.stripeCustomerId),
    billingConfigured: billingIsConfigured(config),
    testMode: isTestStripeKey(config.secretKey),
    webhookConfigured: Boolean(config.webhookSecret),
    missingConfig: config.missing,
    plans,
  };
}
