import { resolveAppOrigin } from './account-email';
import { billingConfig, isTestStripeKey, type BillingConfig } from './billing';
import {
  BILLING_HEALTH_CHECK_INTERVAL_MS,
  runBillingHealthCheck,
  type BillingHealthCheckResult,
} from './billing-health';
import {
  hasProcessedBillingEvent,
  readBillingHealthStatus,
  recordBillingHealthStatus,
} from './billing-health-status';
import { DEFAULT_BILLING_WEBHOOK_URL } from './stripe-setup';

export type BillingHealthEnv = Record<string, string | undefined>;

export interface ScheduledBillingHealthDeps {
  now?: () => number;
  readStatus?: () => Promise<BillingHealthCheckResult | null>;
  runCheck?: (input: {
    config: BillingConfig;
    origin: string;
  }) => Promise<BillingHealthCheckResult>;
  recordStatus?: (result: BillingHealthCheckResult) => Promise<void>;
}

export interface ScheduledBillingHealthOutcome {
  ran: boolean;
  reason?: 'not_configured' | 'recent';
  result?: BillingHealthCheckResult;
}

/**
 * Runs the live billing check at most once per day from the Worker cron. A
 * non-Stripe install skips it without touching the database or network.
 */
export async function runScheduledBillingHealthCheck(
  env: BillingHealthEnv,
  deps: ScheduledBillingHealthDeps = {}
): Promise<ScheduledBillingHealthOutcome> {
  const config = billingConfig(env);
  if (!config.secretKey) return { ran: false, reason: 'not_configured' };

  const now = deps.now ?? (() => Date.now());
  const readStatus = deps.readStatus ?? readBillingHealthStatus;
  const recordStatus = deps.recordStatus ?? recordBillingHealthStatus;
  const mode = isTestStripeKey(config.secretKey) ? 'test' : 'live';
  const last = await readStatus();
  if (last) {
    const lastMs = Date.parse(last.checkedAt);
    // A recent result from the other Stripe mode is not current: run again
    // so the stored result and /api/health self-heal after a key change.
    if (
      last.mode === mode &&
      Number.isFinite(lastMs) &&
      now() - lastMs < BILLING_HEALTH_CHECK_INTERVAL_MS
    ) {
      return { ran: false, reason: 'recent' };
    }
  }

  const origin = resolveAppOrigin(DEFAULT_BILLING_WEBHOOK_URL, env);
  const runCheck =
    deps.runCheck ??
    ((input: { config: BillingConfig; origin: string }) =>
      runBillingHealthCheck(input, {
        now,
        readProcessedEvent: hasProcessedBillingEvent,
      }));
  const result = await runCheck({ config, origin });
  await recordStatus(result);
  return { ran: true, result };
}
