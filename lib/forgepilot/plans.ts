export type PaidPlanId = 'basic' | 'plus' | 'starter' | 'pro';
/** `free` is the internal state of a workspace with no active paid plan. */
export type PlanId = 'free' | PaidPlanId;

export const PAID_PLAN_IDS: readonly PaidPlanId[] = ['basic', 'plus', 'starter', 'pro'];
export const PLAN_IDS: readonly PlanId[] = ['free', ...PAID_PLAN_IDS];

export interface PlanDefinition {
  id: PlanId;
  name: string;
  priceMonthlyUsd: number;
  /** Model-backed app builds included each month. Each build costs one credit. */
  creditsPerMonth: number;
  /** Preview Workers one workspace may keep live at Cloudflare. */
  livePreviews: number;
  description: string;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    id: 'free',
    name: 'No plan',
    priceMonthlyUsd: 0,
    creditsPerMonth: 0,
    livePreviews: 0,
    description: 'No active plan. Choose a plan to start builds and live previews.',
  },
  basic: {
    id: 'basic',
    name: 'Basic',
    priceMonthlyUsd: 5,
    creditsPerMonth: 5,
    livePreviews: 3,
    description: 'For occasional apps and small projects.',
  },
  plus: {
    id: 'plus',
    name: 'Plus',
    priceMonthlyUsd: 15,
    creditsPerMonth: 15,
    livePreviews: 6,
    description: 'For regular builders who ship and iterate each week.',
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    priceMonthlyUsd: 29,
    creditsPerMonth: 29,
    livePreviews: 10,
    description: 'For solo builders running several apps a week.',
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceMonthlyUsd: 99,
    creditsPerMonth: 99,
    livePreviews: 20,
    description: 'For heavy use and teams that publish many previews.',
  },
};

export function priceEnvNameForPlan(plan: PaidPlanId): string {
  return `STRIPE_PRICE_${plan.toUpperCase()}`;
}

export type CreditPackId = 'credits_10' | 'credits_50' | 'credits_150';

export const CREDIT_PACK_IDS: readonly CreditPackId[] = [
  'credits_10',
  'credits_50',
  'credits_150',
];

export interface CreditPackDefinition {
  id: CreditPackId;
  name: string;
  credits: number;
  /** Price in US dollars. One credit costs one dollar, the same rate as the plans. */
  priceUsd: number;
}

/**
 * One-time credit packs for a workspace that runs out of monthly credits.
 * One build credit costs one US dollar, the same rate as the paid plans.
 */
export const CREDIT_PACKS: Record<CreditPackId, CreditPackDefinition> = {
  credits_10: {
    id: 'credits_10',
    name: '10 Credits',
    credits: 10,
    priceUsd: 10,
  },
  credits_50: {
    id: 'credits_50',
    name: '50 Credits',
    credits: 50,
    priceUsd: 50,
  },
  credits_150: {
    id: 'credits_150',
    name: '150 Credits',
    credits: 150,
    priceUsd: 150,
  },
};

export function creditPackPriceEnvName(pack: CreditPackId): string {
  return `STRIPE_PRICE_${pack.toUpperCase()}`;
}

export function isCreditPackId(value: unknown): value is CreditPackId {
  return typeof value === 'string' && (CREDIT_PACK_IDS as readonly string[]).includes(value);
}

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && (PLAN_IDS as readonly string[]).includes(value);
}

export function isPaidPlanId(value: unknown): value is PaidPlanId {
  return typeof value === 'string' && (PAID_PLAN_IDS as readonly string[]).includes(value);
}

export interface BillingPlanView extends PlanDefinition {
  /** True for the plan this workspace can use right now. */
  current: boolean;
  /** True when Stripe can start a checkout for this plan. */
  checkoutReady: boolean;
}

export interface CreditBalance {
  /** Credits from the current monthly plan allowance. */
  planCredits: number;
  /** Credits bought in credit packs; these carry over. */
  packCredits: number;
  totalCredits: number;
}

export interface CreditPackView extends CreditPackDefinition {
  /** True when Stripe can start a one-time checkout for this pack. */
  checkoutReady: boolean;
}

export interface BillingStatusPayload {
  /** Plan whose limits are enforced now. */
  plan: PlanId;
  /** True when this workspace has complimentary platform owner access. */
  complimentary?: boolean;
  /** Plan on the stored Stripe subscription, which may be free after it ends. */
  subscribedPlan: PlanId;
  /** Stripe subscription status, or "inactive" with no subscription. */
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasCustomer: boolean;
  /** True when Stripe can sell the paid plans (secret key, webhook and all plan prices). */
  billingConfigured: boolean;
  /** True when Stripe can also sell all three one-time credit packs. */
  creditPacksConfigured: boolean;
  /** True when the server uses a Stripe test key (test cards, no real money). */
  testMode: boolean;
  /**
   * True when a Stripe test key is used outside local development. The live
   * site then keeps paid plans off so test cards cannot grant them.
   */
  testModeBlocked: boolean;
  webhookConfigured: boolean;
  missingConfig: string[];
  plans: BillingPlanView[];
  /** Build credits the workspace can spend now. Each app build costs one credit. */
  credits: CreditBalance;
  creditPacks: CreditPackView[];
}
