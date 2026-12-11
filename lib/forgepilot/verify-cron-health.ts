export type VerifyCronOutcome = 'sent' | 'skipped' | 'failed';

/** What the last Cron Trigger invocation did. */
export interface VerifyCronStatus {
  at: string;
  outcome: VerifyCronOutcome;
  cron?: string;
  reason?: string;
  /** Publishes that waited too long for their outside check on this run. */
  overduePreviews?: number;
}

/** The status as the health endpoint shows it. */
export interface VerifyCronHealth {
  lastDispatchAt: string | null;
  outcome?: VerifyCronOutcome;
  cron?: string;
  reason?: string;
  ageSeconds: number | null;
  stale: boolean;
  /** Publishes the last run found waiting past their check window. */
  overduePreviews: number;
}

/**
 * Two missed 15-minute runs. A last dispatch older than this means the cron
 * stopped or never ran, which is exactly what the health output must show.
 */
export const VERIFY_CRON_STALE_MS = 30 * 60 * 1000;

/**
 * Turns the stored status into what a reader needs: when the cron last ran,
 * what it did, and whether that is too old to trust. A cron that never recorded
 * a run is stale, because nothing proves it still runs.
 */
export function describeCronStatus(
  status: VerifyCronStatus | null,
  now = Date.now()
): VerifyCronHealth {
  if (!status) {
    return { lastDispatchAt: null, ageSeconds: null, stale: true, overduePreviews: 0 };
  }

  const atMs = Date.parse(status.at);
  const ageSeconds = Number.isFinite(atMs) ? Math.max(0, Math.round((now - atMs) / 1000)) : null;

  return {
    lastDispatchAt: status.at,
    outcome: status.outcome,
    ...(status.cron ? { cron: status.cron } : {}),
    ...(status.reason ? { reason: status.reason } : {}),
    ageSeconds,
    stale: ageSeconds === null || ageSeconds * 1000 >= VERIFY_CRON_STALE_MS,
    overduePreviews:
      typeof status.overduePreviews === 'number' && Number.isFinite(status.overduePreviews)
        ? Math.max(0, Math.floor(status.overduePreviews))
        : 0,
  };
}

export type CronCheckReason = 'never' | 'stale' | 'skipped' | 'failed' | 'overdue';

/** Whether the cron is healthy, and the one reason it is not. */
export interface CronCheck {
  ok: boolean;
  reason?: CronCheckReason;
}

/**
 * The pass/fail rule for the watch. A skipped or failed dispatch is a problem
 * even when it is recent, and a sent one is a problem once it is stale. A cron
 * that never recorded a run cannot be trusted.
 */
export function checkCronHealth(health: VerifyCronHealth): CronCheck {
  if (!health.lastDispatchAt) return { ok: false, reason: 'never' };
  if (health.outcome === 'skipped') return { ok: false, reason: 'skipped' };
  if (health.outcome === 'failed') return { ok: false, reason: 'failed' };
  if (health.stale) return { ok: false, reason: 'stale' };
  // The cron ran, but publishes are waiting for a check that never came, so
  // the run is not healthy even though it dispatched.
  if (health.overduePreviews > 0) return { ok: false, reason: 'overdue' };
  return { ok: true };
}

/** One plain line for a reader, used by the check script and its log. */
export function cronCheckMessage(health: VerifyCronHealth, check: CronCheck): string {
  if (check.ok) {
    const age = health.ageSeconds === null ? 'just now' : `${Math.round(health.ageSeconds / 60)} min ago`;
    return `The verify cron is healthy: the last run was sent at ${health.lastDispatchAt} (${age}).`;
  }
  if (check.reason === 'never') {
    return 'The verify cron has never recorded a run.';
  }
  if (check.reason === 'skipped') {
    return `The last verify cron run was skipped: ${health.reason ?? 'no reason was recorded'}.`;
  }
  if (check.reason === 'failed') {
    return `The last verify cron run failed: ${health.reason ?? 'no reason was recorded'}.`;
  }
  if (check.reason === 'overdue') {
    const count = health.overduePreviews;
    return `The verify cron is running, but ${count} publish${
      count === 1 ? '' : 'es'
    } waited too long for an outside check.`;
  }
  const minutes = health.ageSeconds === null ? 'unknown' : Math.round(health.ageSeconds / 60);
  return `The verify cron is stale: the last run was sent at ${health.lastDispatchAt} (${minutes} min ago).`;
}
