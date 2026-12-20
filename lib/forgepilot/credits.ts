import { all, isPostgres, transaction, type Db } from './db';
import { CREDIT_PACKS, type CreditBalance, type CreditPackId } from './plans';

/**
 * Build credits live in their own table, one row per workspace and Stripe
 * mode. A monthly subscription resets plan credits; credit packs add
 * pack credits that carry over. Each model-backed app build costs one credit.
 */

const EMPTY_BALANCE: CreditBalance = { planCredits: 0, packCredits: 0, totalCredits: 0 };

interface CreditRow {
  plan_credits: number | string | null;
  pack_credits: number | string | null;
  period_end?: string | null;
}

function toCredits(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function toBalance(row: CreditRow | undefined): CreditBalance {
  const planCredits = toCredits(row?.plan_credits);
  const packCredits = toCredits(row?.pack_credits);
  return { planCredits, packCredits, totalCredits: planCredits + packCredits };
}

export async function readCreditBalance(
  workspaceId: string,
  stripeLivemode: boolean
): Promise<CreditBalance> {
  const rows = await all<CreditRow>(
    `SELECT plan_credits, pack_credits FROM workspace_credits
     WHERE workspace_id = ? AND stripe_livemode = ?`,
    [workspaceId, stripeLivemode ? 1 : 0]
  );
  return rows[0] ? toBalance(rows[0]) : { ...EMPTY_BALANCE };
}

/** True when this workspace already has a credit row for the Stripe mode. */
export async function hasCreditRow(
  tx: Db,
  workspaceId: string,
  stripeLivemode: boolean
): Promise<boolean> {
  const rows = await tx.all<{ workspace_id: string }>(
    'SELECT workspace_id FROM workspace_credits WHERE workspace_id = ? AND stripe_livemode = ?',
    [workspaceId, stripeLivemode ? 1 : 0]
  );
  return rows.length > 0;
}

/**
 * Replaces the monthly plan allowance for one Stripe mode. Pack credits are
 * never changed here. Pass 0 to clear unused plan credits when a plan ends.
 */
export async function setPlanCredits(
  tx: Db,
  workspaceId: string,
  stripeLivemode: boolean,
  planCredits: number,
  periodEnd: string | null
): Promise<void> {
  await tx.run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT (workspace_id, stripe_livemode) DO UPDATE SET
       plan_credits = excluded.plan_credits,
       period_end = excluded.period_end,
       updated_at = excluded.updated_at`,
    [
      workspaceId,
      stripeLivemode ? 1 : 0,
      Math.max(0, Math.floor(planCredits)),
      periodEnd,
      new Date().toISOString(),
    ]
  );
}

export interface CreditConsumeResult {
  allowed: boolean;
  remaining: number;
}

/**
 * Spends one build credit. Monthly plan credits are spent first, then pack
 * credits. The read-modify-write is serialized in one transaction with a row
 * lock on Postgres, so parallel builds cannot spend more credits than exist.
 */
export async function consumeBuildCredit(
  workspaceId: string,
  stripeLivemode: boolean
): Promise<CreditConsumeResult> {
  const mode = stripeLivemode ? 1 : 0;
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  return transaction(async (tx) => {
    // Create the row before locking it, so two first builds cannot both read
    // an unlocked empty slot.
    await tx.run(
      `INSERT INTO workspace_credits
         (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
       VALUES (?, ?, 0, 0, NULL, ?)
       ON CONFLICT (workspace_id, stripe_livemode) DO NOTHING`,
      [workspaceId, mode, new Date().toISOString()]
    );
    const rows = await tx.all<CreditRow>(
      `SELECT plan_credits, pack_credits FROM workspace_credits
       WHERE workspace_id = ? AND stripe_livemode = ?${lockClause}`,
      [workspaceId, mode]
    );
    const balance = toBalance(rows[0]);
    if (balance.totalCredits <= 0) {
      return { allowed: false, remaining: 0 };
    }
    const planCredits = balance.planCredits > 0 ? balance.planCredits - 1 : balance.planCredits;
    const packCredits = balance.planCredits > 0 ? balance.packCredits : balance.packCredits - 1;
    await tx.run(
      `UPDATE workspace_credits SET plan_credits = ?, pack_credits = ?, updated_at = ?
       WHERE workspace_id = ? AND stripe_livemode = ?`,
      [planCredits, packCredits, new Date().toISOString(), workspaceId, mode]
    );
    return { allowed: true, remaining: planCredits + packCredits };
  });
}

export interface CreditPackFulfillment {
  /** False when this Checkout Session was already credited. */
  applied: boolean;
  credits: number;
  balance: CreditBalance;
}

export interface CreditPackPurchaseInput {
  workspaceId: string;
  stripeLivemode: boolean;
  sessionId: string;
  packId: CreditPackId;
  /** Stripe event that confirmed the purchase (webhook or return sync). */
  eventId: string;
  eventType: string;
}

/**
 * Adds the credits of a paid credit pack exactly once per Checkout Session.
 * The purchase row and the credit balance change commit together. A repeated
 * webhook or a return-page sync finds the purchase row and adds nothing.
 */
export async function fulfillCreditPackPurchase(
  input: CreditPackPurchaseInput
): Promise<CreditPackFulfillment> {
  const pack = CREDIT_PACKS[input.packId];
  const mode = input.stripeLivemode ? 1 : 0;
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  return transaction<CreditPackFulfillment>(async (tx) => {
    // Lock the balance row first. Every credit change for this workspace and
    // mode waits on this row, so the purchase check below cannot race.
    await tx.run(
      `INSERT INTO workspace_credits
         (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
       VALUES (?, ?, 0, 0, NULL, ?)
       ON CONFLICT (workspace_id, stripe_livemode) DO NOTHING`,
      [input.workspaceId, mode, new Date().toISOString()]
    );
    const rows = await tx.all<CreditRow>(
      `SELECT plan_credits, pack_credits FROM workspace_credits
       WHERE workspace_id = ? AND stripe_livemode = ?${lockClause}`,
      [input.workspaceId, mode]
    );
    await tx.run(
      `INSERT INTO billing_events (event_id, event_type, processed_at)
       VALUES (?, ?, ?)
       ON CONFLICT (event_id) DO NOTHING`,
      [input.eventId, input.eventType.slice(0, 120), new Date().toISOString()]
    );
    const purchases = await tx.all<{ session_id: string }>(
      'SELECT session_id FROM credit_purchases WHERE session_id = ?',
      [input.sessionId]
    );
    if (purchases.length > 0) {
      return { applied: false, credits: 0, balance: toBalance(rows[0]) };
    }
    await tx.run(
      `INSERT INTO credit_purchases
         (session_id, workspace_id, pack_id, credits, stripe_livemode, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        input.sessionId,
        input.workspaceId,
        input.packId,
        pack.credits,
        mode,
        new Date().toISOString(),
      ]
    );
    const planCredits = toCredits(rows[0]?.plan_credits);
    const packCredits = toCredits(rows[0]?.pack_credits) + pack.credits;
    await tx.run(
      `UPDATE workspace_credits SET pack_credits = ?, updated_at = ?
       WHERE workspace_id = ? AND stripe_livemode = ?`,
      [packCredits, new Date().toISOString(), input.workspaceId, mode]
    );
    return {
      applied: true,
      credits: pack.credits,
      balance: { planCredits, packCredits, totalCredits: planCredits + packCredits },
    };
  });
}
