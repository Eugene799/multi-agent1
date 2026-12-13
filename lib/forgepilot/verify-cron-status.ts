import { all, run } from './db';
import type { VerifyCronStatus } from './verify-cron-health';

export {
  VERIFY_CRON_STALE_MS,
  checkCronHealth,
  cronCheckMessage,
  describeCronStatus,
} from './verify-cron-health';
export type {
  CronCheck,
  CronCheckReason,
  VerifyCronHealth,
  VerifyCronOutcome,
  VerifyCronStatus,
} from './verify-cron-health';

/** The one `meta` row the cron writes; the health route reads it. */
export const VERIFY_CRON_STATUS_KEY = 'verifyCron.lastDispatch';

/**
 * Saves the outcome of one cron invocation in the same database as every other
 * workspace write, so a health check on any isolate sees it. The caller decides
 * whether a failed write fails the cron.
 */
export async function recordCronStatus(status: VerifyCronStatus): Promise<void> {
  await run(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [VERIFY_CRON_STATUS_KEY, JSON.stringify(status)]
  );
}

/** Reads the last recorded invocation, or null when the cron never recorded one. */
export async function readCronStatus(): Promise<VerifyCronStatus | null> {
  const rows = await all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
    VERIFY_CRON_STATUS_KEY,
  ]);
  if (!rows[0]?.value) return null;

  try {
    const parsed = JSON.parse(String(rows[0].value)) as Partial<VerifyCronStatus>;
    if (typeof parsed.at !== 'string' || !parsed.at) return null;
    if (parsed.outcome !== 'sent' && parsed.outcome !== 'skipped' && parsed.outcome !== 'failed') {
      return null;
    }
    return {
      at: parsed.at,
      outcome: parsed.outcome,
      cron: typeof parsed.cron === 'string' ? parsed.cron : undefined,
      reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
      overduePreviews:
        typeof parsed.overduePreviews === 'number' ? parsed.overduePreviews : undefined,
    };
  } catch {
    return null;
  }
}
