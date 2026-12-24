import { all, isPostgres, run, transaction } from './db';

export type FoundingClaimStatus = 'building' | 'ready';

export interface FoundingClaim {
  slot: number;
  appId: string;
  userId: string;
  workspaceId: string;
  status: FoundingClaimStatus;
  projectId: string | null;
  claimedAt: string;
  completedAt: string | null;
}

interface FoundingClaimRow {
  slot: number | string;
  app_id: string;
  user_id: string;
  workspace_id: string;
  status: string;
  project_id: string | null;
  claimed_at: string;
  completed_at: string | null;
}

const CLAIM_COLUMNS = `slot, app_id, user_id, workspace_id, status, project_id, claimed_at, completed_at`;

/** A build that has held a slot longer than this is treated as abandoned. */
export const FOUNDING_CLAIM_BUILDING_TTL_MS = 15 * 60 * 1000;

function toClaim(row: FoundingClaimRow): FoundingClaim {
  return {
    slot: Number(row.slot),
    appId: String(row.app_id),
    userId: String(row.user_id),
    workspaceId: String(row.workspace_id),
    status: row.status === 'ready' ? 'ready' : 'building',
    projectId: row.project_id ? String(row.project_id) : null,
    claimedAt: String(row.claimed_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

/** Frees slots left in the building state by a crashed or timed-out build. */
export async function releaseStaleFoundingClaims(nowMs = Date.now()): Promise<void> {
  const staleBefore = new Date(nowMs - FOUNDING_CLAIM_BUILDING_TTL_MS).toISOString();
  await run(
    "DELETE FROM founding_claims WHERE status = 'building' AND claimed_at <= ?",
    [staleBefore]
  );
}

/**
 * All reserved and completed Founding 100 claims in slot order. A building
 * claim holds its slot while the build runs, so the cap stays at 100 even when
 * two subscribers start at the same moment.
 */
export async function listFoundingClaims(): Promise<FoundingClaim[]> {
  const rows = await all<FoundingClaimRow>(
    `SELECT ${CLAIM_COLUMNS} FROM founding_claims ORDER BY slot ASC`
  );
  return rows.map(toClaim);
}

export type FoundingReserveResult =
  | { ok: true; claim: FoundingClaim }
  | { ok: false; reason: 'limit_reached' }
  | { ok: false; reason: 'already_claimed' | 'app_claimed'; claim?: FoundingClaim };

/**
 * Reserves one free slot and one catalog app for a subscriber. The checks and
 * insert run in one transaction with a Postgres advisory lock (SQLite already
 * serializes writes), so parallel requests cannot pass the 100-slot cap or
 * claim the same app twice.
 */
export async function reserveFoundingClaim(input: {
  userId: string;
  workspaceId: string;
  appId: string;
  limit: number;
}): Promise<FoundingReserveResult> {
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit)));
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const staleBefore = new Date(nowMs - FOUNDING_CLAIM_BUILDING_TTL_MS).toISOString();
  return transaction<FoundingReserveResult>(async (tx) => {
    if (await isPostgres()) {
      await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
        'founding-hundred',
      ]);
    }

    // A model call that died mid-build must not hold a slot or app forever.
    await tx.run(
      "DELETE FROM founding_claims WHERE status = 'building' AND claimed_at <= ?",
      [staleBefore]
    );

    const existing = await tx.all<FoundingClaimRow>(
      `SELECT ${CLAIM_COLUMNS} FROM founding_claims
        WHERE user_id = ? OR workspace_id = ?
        ORDER BY slot ASC`,
      [input.userId, input.workspaceId]
    );
    if (existing[0]) {
      return {
        ok: false,
        reason: 'already_claimed',
        claim: toClaim(existing[0]),
      };
    }

    const countRows = await tx.all<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM founding_claims'
    );
    if (Number(countRows[0]?.count ?? 0) >= limit) {
      return { ok: false, reason: 'limit_reached' };
    }

    const takenApp = await tx.all<{ slot: number | string }>(
      'SELECT slot FROM founding_claims WHERE app_id = ?',
      [input.appId]
    );
    if (takenApp[0]) {
      return { ok: false, reason: 'app_claimed' };
    }

    const slotRows = await tx.all<{ slot: number | string }>(
      'SELECT slot FROM founding_claims ORDER BY slot ASC'
    );
    const takenSlots = new Set(slotRows.map((row) => Number(row.slot)));
    let slot = 0;
    for (let candidate = 1; candidate <= limit; candidate += 1) {
      if (!takenSlots.has(candidate)) {
        slot = candidate;
        break;
      }
    }
    if (slot === 0) return { ok: false, reason: 'limit_reached' };

    const claim: FoundingClaim = {
      slot,
      appId: input.appId,
      userId: input.userId,
      workspaceId: input.workspaceId,
      status: 'building',
      projectId: null,
      claimedAt: now,
      completedAt: null,
    };
    await tx.run(
      `INSERT INTO founding_claims
         (slot, app_id, user_id, workspace_id, status, project_id, claimed_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [slot, input.appId, input.userId, input.workspaceId, 'building', null, now, null]
    );
    return { ok: true, claim };
  });
}

/** Marks the reserved claim ready once its app and keys are saved. */
export async function completeFoundingClaim(
  userId: string,
  projectId: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const rows = await all<{ slot: number | string }>(
    `UPDATE founding_claims
        SET status = 'ready', project_id = ?, completed_at = ?
      WHERE user_id = ? AND status = 'building'
      RETURNING slot`,
    [projectId, now, userId]
  );
  return rows.length > 0;
}

/** Frees a slot when a build or save fails before the app is delivered. */
export async function releaseFoundingClaim(userId: string): Promise<void> {
  await run(
    "DELETE FROM founding_claims WHERE user_id = ? AND status = 'building'",
    [userId]
  );
}
