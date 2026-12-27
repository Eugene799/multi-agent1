import { saveNewAppSettingsInTransaction } from './app-settings';
import { all, isPostgres, run, transaction } from './db';
import { FOUNDING_APP_LIMIT } from './founding-hundred';
import { writePlatformStateInTransaction, type PlatformState } from './store';
import type { BuildProject } from './types';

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

export type FoundingClaimConflict = Extract<FoundingReserveResult, { ok: false }>;

/**
 * Read-only check of the same rules `reserveFoundingClaim` enforces: one
 * claim per subscriber and workspace, one subscriber per app and the 100-slot
 * cap. The claim route calls it before it checks provider keys, so an existing
 * claim, a taken app or a full catalog is reported with no provider traffic
 * and no slot. `reserveFoundingClaim` still runs its locked check before any
 * insert, so a race between the check and the reservation cannot pass it.
 */
export async function checkFoundingClaimAvailability(input: {
  userId: string;
  workspaceId: string;
  appId: string;
  limit: number;
}): Promise<{ ok: true } | FoundingClaimConflict> {
  const limit = Math.max(1, Math.min(FOUNDING_APP_LIMIT, Math.floor(input.limit)));
  await releaseStaleFoundingClaims();

  const existing = await all<FoundingClaimRow>(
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

  const countRows = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM founding_claims'
  );
  if (Number(countRows[0]?.count ?? 0) >= limit) {
    return { ok: false, reason: 'limit_reached' };
  }

  const takenApp = await all<{ slot: number | string }>(
    'SELECT slot FROM founding_claims WHERE app_id = ?',
    [input.appId]
  );
  if (takenApp[0]) {
    return { ok: false, reason: 'app_claimed' };
  }

  return { ok: true };
}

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
  const limit = Math.max(1, Math.min(FOUNDING_APP_LIMIT, Math.floor(input.limit)));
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

export interface SaveFoundingClaimInput {
  userId: string;
  workspaceId: string;
  slot: number;
  claimedAt: string;
  project: BuildProject;
  state: PlatformState;
  secrets: Record<string, string>;
  encryptionKey: string;
}

/**
 * Saves the app project, its BYOK secret keys and the ready claim in one
 * database transaction. If any step fails, every write rolls back together:
 * the claim stays in the building state (so the caller can release it), and no
 * half-saved project, checkpoint snapshot or secret key remains.
 */
export async function saveFoundingClaim(input: SaveFoundingClaimInput): Promise<void> {
  const completedAt = new Date().toISOString();
  await transaction(async (tx) => {
    // Claim the reserved row first. A concurrent operator release, stale
    // expiry or changed claim makes this match nothing, so the transaction
    // stops before it writes any project or key.
    const completed = await tx.all<{ slot: number | string }>(
      `UPDATE founding_claims
          SET status = 'ready', project_id = ?, completed_at = ?
        WHERE user_id = ? AND status = 'building' AND slot = ? AND claimed_at = ?
        RETURNING slot`,
      [input.project.id, completedAt, input.userId, input.slot, input.claimedAt]
    );
    if (completed.length === 0) {
      throw new Error('The reserved Founding 100 claim could not be completed.');
    }

    await writePlatformStateInTransaction(tx, input.workspaceId, {
      ...input.state,
      projects: [
        input.project,
        ...input.state.projects.filter((item) => item.id !== input.project.id),
      ],
    });

    // Write keys after the project row so the state writer's orphan cleanup
    // keeps them. The same transaction removes them if a key insert fails.
    await saveNewAppSettingsInTransaction(tx, {
      workspaceId: input.workspaceId,
      projectId: input.project.id,
      createdBy: input.userId,
      encryptionKey: input.encryptionKey,
      secrets: input.secrets,
    });
  });
}

/**
 * Frees one exact building claim when a build or save fails. Matching the
 * claim time means a delayed cleanup never frees a newer claim in that slot.
 */
export async function releaseFoundingClaim(
  userId: string,
  claim: { slot: number; claimedAt: string }
): Promise<void> {
  await run(
    "DELETE FROM founding_claims WHERE user_id = ? AND status = 'building' AND slot = ? AND claimed_at = ?",
    [userId, claim.slot, claim.claimedAt]
  );
}

export interface FreeFoundingBuildingClaimInput {
  slot: number;
  userId: string;
  claimedAt: string;
}

export type FoundingClaimFreeResult =
  | { ok: true; claim: FoundingClaim }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'changed'; claim: FoundingClaim }
  | { ok: false; reason: 'not_building'; claim: FoundingClaim };

/**
 * Frees one building claim for a platform operator, without waiting for the
 * 15-minute expiry. The request carries the slot, user and claim time that the
 * operator saw, and the delete matches all three. A stale request therefore
 * never removes a newer claim in the same slot, and a ready claim is never
 * removed: the delivered app and its saved keys stay with the subscriber.
 */
export async function freeFoundingBuildingClaim(
  input: FreeFoundingBuildingClaimInput
): Promise<FoundingClaimFreeResult> {
  const { userId, claimedAt } = input;
  const slot = Number.isInteger(input.slot) ? input.slot : 0;
  if (slot < 1 || slot > FOUNDING_APP_LIMIT) return { ok: false, reason: 'not_found' };
  const deleted = await all<FoundingClaimRow>(
    `DELETE FROM founding_claims
     WHERE slot = ? AND status = 'building' AND user_id = ? AND claimed_at = ?
     RETURNING ${CLAIM_COLUMNS}`,
    [slot, userId, claimedAt]
  );
  if (deleted[0]) return { ok: true, claim: toClaim(deleted[0]) };
  const latest = await all<FoundingClaimRow>(
    `SELECT ${CLAIM_COLUMNS} FROM founding_claims WHERE slot = ?`,
    [slot]
  );
  if (!latest[0]) return { ok: false, reason: 'not_found' };
  const current = toClaim(latest[0]);
  if (current.userId !== userId || current.claimedAt !== claimedAt) {
    return { ok: false, reason: 'changed', claim: current };
  }
  return { ok: false, reason: 'not_building', claim: current };
}
