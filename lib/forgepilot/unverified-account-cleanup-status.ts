import { all, run } from './db';
import type { UnverifiedAccountCleanupStatus } from './unverified-account-cleanup-health';

export {
  UNVERIFIED_ACCOUNT_CLEANUP_STALE_MS,
  describeUnverifiedAccountCleanupStatus,
  unverifiedAccountCleanupWarning,
} from './unverified-account-cleanup-health';
export type {
  UnverifiedAccountCleanupHealth,
  UnverifiedAccountCleanupOutcome,
  UnverifiedAccountCleanupStatus,
} from './unverified-account-cleanup-health';

/** The one `meta` row the cleanup writes; the health route reads it. */
export const UNVERIFIED_ACCOUNT_CLEANUP_STATUS_KEY = 'unverifiedAccountCleanup.lastRun';

/** Saves the outcome of one cleanup run so /api/health sees it on any isolate. */
export async function recordUnverifiedAccountCleanupStatus(
  status: UnverifiedAccountCleanupStatus
): Promise<void> {
  await run(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [UNVERIFIED_ACCOUNT_CLEANUP_STATUS_KEY, JSON.stringify(status)]
  );
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/** Reads the last recorded cleanup run, or null when none was recorded. */
export async function readUnverifiedAccountCleanupStatus(): Promise<UnverifiedAccountCleanupStatus | null> {
  const rows = await all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
    UNVERIFIED_ACCOUNT_CLEANUP_STATUS_KEY,
  ]);
  if (!rows[0]?.value) return null;

  try {
    const parsed = JSON.parse(String(rows[0].value)) as Partial<UnverifiedAccountCleanupStatus>;
    if (typeof parsed.at !== 'string' || !parsed.at) return null;
    if (parsed.outcome !== 'ok' && parsed.outcome !== 'failed') return null;
    return {
      at: parsed.at,
      outcome: parsed.outcome,
      examined: count(parsed.examined),
      deletedAccounts: count(parsed.deletedAccounts),
      deletedWorkspaces: count(parsed.deletedWorkspaces),
      failed: count(parsed.failed),
      ...(typeof parsed.reason === 'string' && parsed.reason.trim()
        ? { reason: parsed.reason }
        : {}),
    };
  } catch {
    return null;
  }
}
