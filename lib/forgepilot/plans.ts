export type PlanId = 'free' | 'starter' | 'pro';
export type PaidPlanId = 'starter' | 'pro';

export const PLAN_IDS: readonly PlanId[] = ['free', 'starter', 'pro'];
export const PAID_PLAN_IDS: readonly PaidPlanId[] = ['starter', 'pro'];

/** Rolling window for the per-workspace build quota. */
export const BUILD_QUOTA_WINDOW_MS = 60 * 60 * 1000;

export interface PlanDefinition {
  id: PlanId;
  name: string;
  priceMonthlyUsd: number;
  /** Model-backed builds one workspace may start in the rolling window. */
  buildsPerHour: number;
  /** Preview Workers one workspace may keep live at Cloudflare. */
  livePreviews: number;
  description: string;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    id: 'free',
    name: 'Free',
    priceMonthlyUsd: 0,
    buildsPerHour: 5,
    livePreviews: 3,
    description: 'Try builds with a small hourly limit and a few live previews.',
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    priceMonthlyUsd: 29,
    buildsPerHour: 50,
    livePreviews: 10,
    description: 'For solo builders who ship several apps a month.',
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceMonthlyUsd: 99,
    buildsPerHour: 200,
    livePreviews: 20,
    description: 'For heavy use and teams that publish many previews.',
  },
};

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

export interface BillingStatusPayload {
  /** Plan whose limits are enforced now. */
  plan: PlanId;
  /** Plan on the stored Stripe subscription, which may be free after it ends. */
  subscribedPlan: PlanId;
  /** Stripe subscription status, or "inactive" with no subscription. */
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasCustomer: boolean;
  billingConfigured: boolean;
  /** True when the server uses a Stripe test key (test cards, no real money). */
  testMode: boolean;
  webhookConfigured: boolean;
  missingConfig: string[];
  plans: BillingPlanView[];
}
