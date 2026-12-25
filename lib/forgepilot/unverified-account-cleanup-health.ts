export type UnverifiedAccountCleanupOutcome = 'ok' | 'failed';

/** What the last scheduled unverified-account cleanup did. */
export interface UnverifiedAccountCleanupStatus {
  at: string;
  outcome: UnverifiedAccountCleanupOutcome;
  examined: number;
  deletedAccounts: number;
  deletedWorkspaces: number;
  failed: number;
  reason?: string;
}

/** The cleanup status as the health endpoint shows it. */
export interface UnverifiedAccountCleanupHealth {
  lastRunAt: string | null;
  outcome?: UnverifiedAccountCleanupOutcome;
  ageSeconds: number | null;
  stale: boolean;
  examined: number;
  deletedAccounts: number;
  deletedWorkspaces: number;
  failed: number;
  reason?: string;
}

/**
 * Two missed 15-minute cron runs. A last cleanup older than this means the
 * scheduled job stopped or never ran.
 */
export const UNVERIFIED_ACCOUNT_CLEANUP_STALE_MS = 30 * 60 * 1000;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function describeUnverifiedAccountCleanupStatus(
  status: UnverifiedAccountCleanupStatus | null,
  now = Date.now()
): UnverifiedAccountCleanupHealth {
  if (!status) {
    return {
      lastRunAt: null,
      ageSeconds: null,
      stale: true,
      examined: 0,
      deletedAccounts: 0,
      deletedWorkspaces: 0,
      failed: 0,
    };
  }

  const atMs = Date.parse(status.at);
  const ageSeconds = Number.isFinite(atMs)
    ? Math.max(0, Math.round((now - atMs) / 1000))
    : null;

  return {
    lastRunAt: status.at,
    outcome: status.outcome,
    ageSeconds,
    stale: ageSeconds === null || ageSeconds * 1000 >= UNVERIFIED_ACCOUNT_CLEANUP_STALE_MS,
    examined: count(status.examined),
    deletedAccounts: count(status.deletedAccounts),
    deletedWorkspaces: count(status.deletedWorkspaces),
    failed: count(status.failed),
    ...(status.reason ? { reason: status.reason } : {}),
  };
}

/** A warning line for /api/health when the cleanup never ran, failed or stopped. */
export function unverifiedAccountCleanupWarning(
  health: UnverifiedAccountCleanupHealth
): string | null {
  if (health.outcome === 'failed') {
    if (health.reason) return `The unverified-account cleanup failed: ${health.reason}`;
    if (health.failed > 0) {
      return `The unverified-account cleanup failed for ${health.failed} account${
        health.failed === 1 ? '' : 's'
      }.`;
    }
    return 'The unverified-account cleanup failed.';
  }

  if (!health.lastRunAt) {
    return 'The unverified-account cleanup has never recorded a run.';
  }

  if (health.stale) {
    const minutes = health.ageSeconds === null ? 'unknown' : Math.round(health.ageSeconds / 60);
    return `The unverified-account cleanup is stale: the last run was at ${health.lastRunAt} (${minutes} min ago).`;
  }

  return null;
}
