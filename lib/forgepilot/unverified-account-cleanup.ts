import {
  deleteWorkspaceData,
  isSoleOwner,
  purgeAccountIdentity,
  readAccountMemberships,
  resetTransferredWorkspacePlan,
  transferWorkspaceOwnership,
  WORKSPACE_CONTENT_TABLES,
} from './account-data';
import { all, isPostgres, LEGACY_WORKSPACE_ID, transaction, type Db } from './db';
import { logError, logInfo } from './logger';
import {
  recordUnverifiedAccountCleanupStatus,
  type UnverifiedAccountCleanupStatus,
} from './unverified-account-cleanup-status';

/** Unverified accounts this old are removed by the scheduled cleanup. */
export const UNVERIFIED_ACCOUNT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Most accounts one scheduled run attempts, even when a backlog exists. */
export const UNVERIFIED_ACCOUNT_CLEANUP_LIMIT = 100;
/** Accounts selected and committed per batch inside one run. */
const UNVERIFIED_ACCOUNT_CLEANUP_BATCH_SIZE = 25;
/** Time one scheduled cleanup run may spend starting new batches. */
const UNVERIFIED_ACCOUNT_CLEANUP_BUDGET_MS = 20_000;

export interface UnverifiedAccountCleanupOptions {
  now?: number;
  limit?: number;
}

export interface UnverifiedAccountCleanupResult {
  examined: number;
  deletedAccounts: number;
  deletedWorkspaces: number;
  keptPersonalWorkspaces: number;
  transferredWorkspaces: number;
  skipped: number;
  failed: number;
}

const WORKSPACE_CONTENT_QUERY = `SELECT
  ${WORKSPACE_CONTENT_TABLES.map(
    (table) => `(SELECT 1 FROM ${table} WHERE workspace_id = ? LIMIT 1) AS ${table}`
  ).join(',\n  ')}`;

/**
 * A personal workspace counts as empty when it holds no builds, checks,
 * snapshots, repository links, invites or billing records. Initial agents,
 * settings and the signup audit row are normal scaffolding and do not count.
 */
async function personalWorkspaceIsEmpty(tx: Db, workspaceId: string): Promise<boolean> {
  const rows = await tx.all<Record<string, number | string | null>>(
    WORKSPACE_CONTENT_QUERY,
    WORKSPACE_CONTENT_TABLES.map(() => workspaceId)
  );
  const row = rows[0];
  if (!row) return false;
  return Object.values(row).every((value) => value === null || value === undefined);
}

interface CleanupOutcome {
  deletedWorkspaces: number;
  keptPersonalWorkspaces: number;
  transferredWorkspaces: number;
}

async function cleanupOneUnverifiedAccount(
  userId: string,
  cutoffIso: string,
  lock: string
): Promise<CleanupOutcome | null> {
  return transaction(async (tx) => {
    const freshRows = await tx.all<{
      id: string;
      email: string;
      email_verified_at: string | null;
      created_at: string;
    }>(`SELECT id, email, email_verified_at, created_at FROM users WHERE id = ?${lock}`, [
      userId,
    ]);
    const fresh = freshRows[0];
    if (!fresh) return null;
    if (fresh.email_verified_at) return null;
    if (String(fresh.created_at) > cutoffIso) return null;

    const rows = await readAccountMemberships((sql, params) => tx.all(sql, params), userId);
    let deletedWorkspaces = 0;
    let keptPersonalWorkspaces = 0;
    let transferredWorkspaces = 0;

    for (const row of rows) {
      const workspaceId = String(row.workspace_id);
      const otherMembers = Number(row.other_members);
      if (otherMembers === 0) {
        if (
          isSoleOwner(row) &&
          workspaceId !== LEGACY_WORKSPACE_ID &&
          (await personalWorkspaceIsEmpty(tx, workspaceId))
        ) {
          await deleteWorkspaceData(tx, workspaceId);
          deletedWorkspaces += 1;
        } else {
          // Seeded, non-empty and unusual sole-member workspaces stay for
          // manual review; the account and its membership are still removed.
          keptPersonalWorkspaces += 1;
        }
        continue;
      }
      if (!isSoleOwner(row)) continue;

      // An unverified account cannot normally start Checkout, so active
      // billing here is an anomaly that needs a person, not a transfer.
      const billingRows = await tx.all<{
        status: string;
        stripe_subscription_id: string | null;
      }>(
        'SELECT status, stripe_subscription_id FROM workspace_billing WHERE workspace_id = ?',
        [workspaceId]
      );
      const billing = billingRows[0];
      const subscriptionId = billing?.stripe_subscription_id
        ? String(billing.stripe_subscription_id)
        : null;
      const status = String(billing?.status || '').toLowerCase();
      if (subscriptionId && status !== 'canceled' && status !== 'incomplete_expired') {
        throw new Error('Unverified account owns a workspace with active billing.');
      }

      await resetTransferredWorkspacePlan(tx, workspaceId);
      const nextOwner = await transferWorkspaceOwnership(tx, workspaceId, userId);
      if (!nextOwner) {
        throw new Error('Workspace ownership could not be transferred.');
      }
      transferredWorkspaces += 1;
    }

    await purgeAccountIdentity(tx, { userId, email: String(fresh.email).toLowerCase() });
    return { deletedWorkspaces, keptPersonalWorkspaces, transferredWorkspaces };
  });
}

/**
 * Deletes unverified accounts older than the TTL. Empty personal workspaces
 * go with them; seeded, non-empty and shared workspaces stay. One run examines
 * a bounded number of distinct accounts in small batches, so a backlog drains
 * without making a cron invocation too long or letting failed accounts block
 * newer ones.
 */
export async function runUnverifiedAccountCleanup(
  options: UnverifiedAccountCleanupOptions = {}
): Promise<UnverifiedAccountCleanupResult> {
  const now =
    typeof options.now === 'number' && Number.isFinite(options.now)
      ? options.now
      : Date.now();
  const requestedLimit = Math.trunc(
    Number(options.limit ?? UNVERIFIED_ACCOUNT_CLEANUP_LIMIT)
  );
  const limit =
    Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? requestedLimit
      : UNVERIFIED_ACCOUNT_CLEANUP_LIMIT;
  const cutoffIso = new Date(now - UNVERIFIED_ACCOUNT_TTL_MS).toISOString();

  const result: UnverifiedAccountCleanupResult = {
    examined: 0,
    deletedAccounts: 0,
    deletedWorkspaces: 0,
    keptPersonalWorkspaces: 0,
    transferredWorkspaces: 0,
    skipped: 0,
    failed: 0,
  };

  try {
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const startedAt = Date.now();
    const attempted: string[] = [];

    while (attempted.length < limit) {
      if (
        attempted.length > 0 &&
        Date.now() - startedAt >= UNVERIFIED_ACCOUNT_CLEANUP_BUDGET_MS
      ) {
        break;
      }
      const remaining = limit - attempted.length;
      const batchLimit = Math.min(UNVERIFIED_ACCOUNT_CLEANUP_BATCH_SIZE, remaining);
      const excludeClause =
        attempted.length > 0
          ? ` AND id NOT IN (${attempted.map(() => '?').join(', ')})`
          : '';
      const candidates = await all<{ id: string }>(
        `SELECT id FROM users
          WHERE email_verified_at IS NULL AND created_at <= ?${excludeClause}
          ORDER BY created_at ASC, id ASC
          LIMIT ${batchLimit}`,
        [cutoffIso, ...attempted]
      );
      if (candidates.length === 0) break;

      for (const candidate of candidates) {
        const userId = String(candidate.id);
        attempted.push(userId);
        result.examined += 1;
        try {
          const outcome = await cleanupOneUnverifiedAccount(
            userId,
            cutoffIso,
            lock
          );
          if (!outcome) {
            result.skipped += 1;
            continue;
          }
          result.deletedAccounts += 1;
          result.deletedWorkspaces += outcome.deletedWorkspaces;
          result.keptPersonalWorkspaces += outcome.keptPersonalWorkspaces;
          result.transferredWorkspaces += outcome.transferredWorkspaces;
        } catch (error) {
          result.failed += 1;
          logError('account.unverified_cleanup_failed', error, { userId });
        }
      }

      if (candidates.length < batchLimit) break;
    }

    if (result.deletedAccounts > 0 || result.failed > 0) {
      logInfo('account.unverified_cleanup', {
        examined: result.examined,
        deletedAccounts: result.deletedAccounts,
        deletedWorkspaces: result.deletedWorkspaces,
        keptPersonalWorkspaces: result.keptPersonalWorkspaces,
        transferredWorkspaces: result.transferredWorkspaces,
        skipped: result.skipped,
        failed: result.failed,
      });
    }

    await saveCleanupStatus({
      at: new Date().toISOString(),
      outcome: result.failed > 0 ? 'failed' : 'ok',
      examined: result.examined,
      deletedAccounts: result.deletedAccounts,
      deletedWorkspaces: result.deletedWorkspaces,
      failed: result.failed,
      ...(result.failed > 0
        ? {
            reason: `${result.failed} account${
              result.failed === 1 ? '' : 's'
            } could not be cleaned.`,
          }
        : {}),
    });

    return result;
  } catch (error) {
    await saveCleanupStatus({
      at: new Date().toISOString(),
      outcome: 'failed',
      examined: result.examined,
      deletedAccounts: result.deletedAccounts,
      deletedWorkspaces: result.deletedWorkspaces,
      failed: result.failed,
      reason: cleanupFailureReason(error),
    });
    throw error;
  }
}

function cleanupFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return (message || 'The cleanup run failed.').slice(0, 300);
}

async function saveCleanupStatus(status: UnverifiedAccountCleanupStatus): Promise<void> {
  try {
    await recordUnverifiedAccountCleanupStatus(status);
  } catch (error) {
    // A status write failure must not turn a completed cleanup into a failure.
    logError('account.unverified_cleanup_status_failed', error);
  }
}
