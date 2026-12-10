import { all, run } from './db';

export type VerifyCronOutcome = 'sent' | 'skipped' | 'failed';

/** What the last Cron Trigger invocation did. */
export interface VerifyCronStatus {
  at: string;
  outcome: VerifyCronOutcome;
  cron?: string;
  reason?: string;
}

/** The status as the health endpoint shows it. */
export interface VerifyCronHealth {
  lastDispatchAt: string | null;
  outcome?: VerifyCronOutcome;
  cron?: string;
  reason?: string;
  ageSeconds: number | null;
  stale: boolean;
}

/** The one `meta` row the cron writes; the health route reads it. */
export const VERIFY_CRON_STATUS_KEY = 'verifyCron.lastDispatch';

/**
 * Two missed 15-minute runs. A last dispatch older than this means the cron
 * stopped or never ran, which is exactly what the health output must show.
 */
export const VERIFY_CRON_STALE_MS = 30 * 60 * 1000;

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
    };
  } catch {
    return null;
  }
}

/**
 * Turns the stored status into what a reader needs: when the cron last ran,
 * what it did, and whether that is too old to trust. A cron that never recorded
 * a run is stale, because nothing proves it still runs.
 */
export function describeCronStatus(
  status: VerifyCronStatus | null,
  now = Date.now()
): VerifyCronHealth {
  if (!status) return { lastDispatchAt: null, ageSeconds: null, stale: true };

  const atMs = Date.parse(status.at);
  const ageSeconds = Number.isFinite(atMs) ? Math.max(0, Math.round((now - atMs) / 1000)) : null;

  return {
    lastDispatchAt: status.at,
    outcome: status.outcome,
    ...(status.cron ? { cron: status.cron } : {}),
    ...(status.reason ? { reason: status.reason } : {}),
    ageSeconds,
    stale: ageSeconds === null || ageSeconds * 1000 >= VERIFY_CRON_STALE_MS,
  };
}
