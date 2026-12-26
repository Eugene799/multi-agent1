import { all, run } from './db';
import {
  isBillingHealthCheckResult,
  type BillingHealthCheckResult,
} from './billing-health';

/** The one `meta` row the live billing check writes; /api/health reads it. */
export const BILLING_HEALTH_STATUS_KEY = 'billingHealth.lastRun';

const UPSERT = `INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

/** Saves the latest live billing result so every Worker isolate can read it. */
export async function recordBillingHealthStatus(
  result: BillingHealthCheckResult
): Promise<void> {
  await run(UPSERT, [BILLING_HEALTH_STATUS_KEY, JSON.stringify(result)]);
}

/** Reads the latest live billing result, or null when none is stored. */
export async function readBillingHealthStatus(): Promise<BillingHealthCheckResult | null> {
  const rows = await all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
    BILLING_HEALTH_STATUS_KEY,
  ]);
  if (!rows[0]?.value) return null;
  try {
    const parsed: unknown = JSON.parse(String(rows[0].value));
    return isBillingHealthCheckResult(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** True when the app has already recorded this Stripe webhook event. */
export async function hasProcessedBillingEvent(eventId: string): Promise<boolean> {
  if (!eventId) return false;
  const rows = await all<{ event_id: string }>(
    'SELECT event_id FROM billing_events WHERE event_id = ?',
    [eventId]
  );
  return rows.length > 0;
}
