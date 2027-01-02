import { randomUUID } from 'node:crypto';
import { all, isPostgres, run, transaction, type Db } from './db';
import { CREDIT_PACKS, type CreditBalance, type CreditPackId } from './plans';
import type { BuildProject } from './types';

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

/**
 * Creates the balance row when needed, then locks it so every credit change
 * for this workspace and Stripe mode runs one at a time.
 */
async function lockCreditRow(
  tx: Db,
  workspaceId: string,
  mode: number,
  lockClause: string
): Promise<CreditRow | undefined> {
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
  return rows[0];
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
  spentFrom?: 'plan' | 'pack';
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
    const row = await lockCreditRow(tx, workspaceId, mode, lockClause);
    const balance = toBalance(row);
    if (balance.totalCredits <= 0) {
      return { allowed: false, remaining: 0 };
    }
    const spentFrom = balance.planCredits > 0 ? 'plan' : 'pack';
    const planCredits = spentFrom === 'plan' ? balance.planCredits - 1 : balance.planCredits;
    const packCredits = spentFrom === 'pack' ? balance.packCredits - 1 : balance.packCredits;
    await tx.run(
      `UPDATE workspace_credits SET plan_credits = ?, pack_credits = ?, updated_at = ?
       WHERE workspace_id = ? AND stripe_livemode = ?`,
      [planCredits, packCredits, new Date().toISOString(), workspaceId, mode]
    );
    return { allowed: true, remaining: planCredits + packCredits, spentFrom };
  });
}

export interface RecordBuildCreditChargeOptions {
  /** Refund the charge in the same transaction, for a build that is already failed. */
  refundImmediately?: boolean;
}

/**
 * Records one credit charged for a model-backed build. Sandbox verification
 * and failed-state saves use this row to refund the same bucket and Stripe
 * mode at most once. With `refundImmediately`, the charge row and the credit
 * balance change commit in one transaction, so a failed model build can never
 * return with its credit still spent.
 */
export async function recordBuildCreditCharge(
  workspaceId: string,
  projectId: string,
  stripeLivemode: boolean,
  spentFrom: 'plan' | 'pack',
  options: RecordBuildCreditChargeOptions = {}
): Promise<void> {
  const now = new Date().toISOString();
  const id = `${Date.now().toString(36).padStart(9, '0')}-${randomUUID()}`;
  const bucket = spentFrom === 'pack' ? 'pack' : 'plan';
  await transaction(async (tx) => {
    const postgres = await isPostgres();
    const lockClause = postgres ? ' FOR UPDATE' : '';
    if (postgres) {
      await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
        `build-credit-charge:${workspaceId}:${projectId}`,
      ]);
    }
    // A new model build replaces the old one for this project, so an older
    // unrefunded charge can no longer be claimed by a later verification.
    await tx.run(
      `UPDATE build_credit_charges SET superseded_at = ?
       WHERE workspace_id = ? AND project_id = ?
         AND refunded_at IS NULL AND superseded_at IS NULL`,
      [now, workspaceId, projectId]
    );
    await tx.run(
      `INSERT INTO build_credit_charges
         (id, workspace_id, project_id, stripe_livemode, spent_from, created_at,
          refunded_at, superseded_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      [id, workspaceId, projectId, stripeLivemode ? 1 : 0, bucket, now]
    );
    if (options.refundImmediately === true) {
      await applyChargeRefundsInTransaction(
        tx,
        workspaceId,
        [
          {
            id,
            stripe_livemode: stripeLivemode ? 1 : 0,
            spent_from: bucket,
          },
        ],
        lockClause
      );
    }
  });
}

export interface BuildCreditRefundResult {
  /** False when this build has no unrefunded, current model build charge. */
  refunded: boolean;
}

interface ChargeForRefund {
  id: string;
  stripe_livemode: number | boolean | string | null;
  spent_from: string | null;
}

function chargeRefundMode(charge: ChargeForRefund): number {
  const livemode =
    charge.stripe_livemode === true ||
    charge.stripe_livemode === 1 ||
    charge.stripe_livemode === '1';
  return livemode ? 1 : 0;
}

async function lockCurrentChargeInTransaction(
  tx: Db,
  workspaceId: string,
  projectId: string,
  lockClause: string
): Promise<ChargeForRefund | undefined> {
  const chargeRows = await tx.all<ChargeForRefund>(
    `SELECT id, stripe_livemode, spent_from FROM build_credit_charges
     WHERE workspace_id = ? AND project_id = ?
       AND refunded_at IS NULL AND superseded_at IS NULL
     ORDER BY created_at DESC, id DESC LIMIT 1${lockClause}`,
    [workspaceId, projectId]
  );
  return chargeRows[0];
}

/**
 * Marks already-locked charge rows refunded and adds each credit back to its
 * bucket and Stripe mode. Workspace credit rows are locked in ascending mode
 * order only after every charge row is held, so callers refunding several
 * builds cannot deadlock with another refund.
 */
async function applyChargeRefundsInTransaction(
  tx: Db,
  workspaceId: string,
  charges: readonly ChargeForRefund[],
  lockClause: string
): Promise<number> {
  if (charges.length === 0) return 0;
  const now = new Date().toISOString();
  const byMode = new Map<number, ChargeForRefund[]>();
  for (const charge of charges) {
    const mode = chargeRefundMode(charge);
    const list = byMode.get(mode);
    if (list) list.push(charge);
    else byMode.set(mode, [charge]);
  }
  let refunded = 0;
  for (const mode of [...byMode.keys()].sort((a, b) => a - b)) {
    const modeCharges = byMode.get(mode) ?? [];
    const row = await lockCreditRow(tx, workspaceId, mode, lockClause);
    const balance = toBalance(row);
    let planAdd = 0;
    let packAdd = 0;
    for (const charge of modeCharges) {
      await tx.run(
        `UPDATE build_credit_charges SET refunded_at = ?
         WHERE id = ? AND refunded_at IS NULL AND superseded_at IS NULL`,
        [now, String(charge.id)]
      );
      if (charge.spent_from === 'pack') packAdd += 1;
      else planAdd += 1;
      refunded += 1;
    }
    await tx.run(
      `UPDATE workspace_credits SET plan_credits = ?, pack_credits = ?, updated_at = ?
       WHERE workspace_id = ? AND stripe_livemode = ?`,
      [balance.planCredits + planAdd, balance.packCredits + packAdd, now, workspaceId, mode]
    );
  }
  return refunded;
}

/**
 * Refunds one model-backed build credit once inside a caller-owned transaction.
 * Sandbox verification uses this with its failed-state write so both commit
 * together.
 */
export async function refundBuildCreditForFailedProjectInTransaction(
  tx: Db,
  workspaceId: string,
  projectId: string
): Promise<BuildCreditRefundResult> {
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  const charge = await lockCurrentChargeInTransaction(
    tx,
    workspaceId,
    projectId,
    lockClause
  );
  if (!charge) return { refunded: false };
  await applyChargeRefundsInTransaction(tx, workspaceId, [charge], lockClause);
  return { refunded: true };
}

/**
 * Refunds one model-backed build credit once when sandbox verification fails
 * the build. The charge row and the balance change commit together, so two
 * verification requests cannot both give the credit back.
 */
export async function refundBuildCreditForFailedProject(
  workspaceId: string,
  projectId: string
): Promise<BuildCreditRefundResult> {
  return transaction((tx) =>
    refundBuildCreditForFailedProjectInTransaction(tx, workspaceId, projectId)
  );
}

/**
 * Refunds the current unrefunded charge for each saved project that is a
 * failed model build. Call it inside the same transaction that stores the
 * failed status, so the status and refund commit together. Non-model builds
 * and builds that are not failed are skipped, and the charge ledger makes a
 * repeated save refund at most once. All charge rows are locked in project-id
 * order before any workspace credit row, so concurrent saves and verifications
 * cannot deadlock.
 */
export async function refundFailedModelBuildCreditsInTransaction(
  tx: Db,
  workspaceId: string,
  projects: ReadonlyArray<
    Pick<BuildProject, 'id' | 'status' | 'generationSource'>
  >
): Promise<void> {
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  const projectIds = new Set<string>();
  for (const project of projects) {
    if (project.status === 'failed' && project.generationSource === 'model') {
      projectIds.add(project.id);
    }
  }
  const charges: ChargeForRefund[] = [];
  for (const projectId of [...projectIds].sort()) {
    const charge = await lockCurrentChargeInTransaction(
      tx,
      workspaceId,
      projectId,
      lockClause
    );
    if (charge) charges.push(charge);
  }
  await applyChargeRefundsInTransaction(tx, workspaceId, charges, lockClause);
}

/**
 * Gives back one build credit when the model-backed build did not happen
 * (for example when the model failed and only a deterministic fallback was
 * produced). It restores the same bucket the credit was spent from.
 */
export async function refundBuildCredit(
  workspaceId: string,
  stripeLivemode: boolean,
  spentFrom: 'plan' | 'pack' = 'plan'
): Promise<CreditConsumeResult> {
  const mode = stripeLivemode ? 1 : 0;
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  return transaction(async (tx) => {
    const row = await lockCreditRow(tx, workspaceId, mode, lockClause);
    const balance = toBalance(row);
    const planCredits = spentFrom === 'plan' ? balance.planCredits + 1 : balance.planCredits;
    const packCredits = spentFrom === 'pack' ? balance.packCredits + 1 : balance.packCredits;
    await tx.run(
      `UPDATE workspace_credits SET plan_credits = ?, pack_credits = ?, updated_at = ?
       WHERE workspace_id = ? AND stripe_livemode = ?`,
      [planCredits, packCredits, new Date().toISOString(), workspaceId, mode]
    );
    return { allowed: true, remaining: planCredits + packCredits, spentFrom };
  });
}

/**
 * Credits removed or held for a payment amount, proportional to the paid
 * amount and rounded up. A full reversal takes the whole pack.
 */
export function creditsForReversedAmount(
  credits: number,
  paidCents: number,
  amountCents: number
): number {
  const totalCredits = Math.max(0, Math.floor(credits));
  if (totalCredits <= 0 || amountCents <= 0) return 0;
  if (paidCents <= 0 || amountCents >= paidCents) return totalCredits;
  return Math.min(totalCredits, Math.ceil((totalCredits * amountCents) / paidCents));
}

export interface CreditPackPurchaseRecord {
  sessionId: string;
  workspaceId: string;
  packId: string;
  credits: number;
  stripeLivemode: boolean;
  paymentIntentId: string | null;
  amountPaidCents: number | null;
  refundedAmount: number;
  revokedCredits: number;
}

interface CreditPurchaseRow {
  session_id: string;
  workspace_id: string;
  pack_id: string;
  credits: number | string | null;
  stripe_livemode: number | boolean | string | null;
  payment_intent_id: string | null;
  amount_paid_cents: number | string | null;
  refunded_amount: number | string | null;
  revoked_credits: number | string | null;
}

function toCreditPackPurchase(row: CreditPurchaseRow): CreditPackPurchaseRecord {
  return {
    sessionId: String(row.session_id),
    workspaceId: String(row.workspace_id),
    packId: String(row.pack_id),
    credits: toCredits(row.credits),
    stripeLivemode:
      row.stripe_livemode === true ||
      row.stripe_livemode === 1 ||
      row.stripe_livemode === '1',
    paymentIntentId: row.payment_intent_id ? String(row.payment_intent_id) : null,
    amountPaidCents:
      row.amount_paid_cents === null || row.amount_paid_cents === undefined
        ? null
        : toCredits(row.amount_paid_cents) || null,
    refundedAmount: toCredits(row.refunded_amount),
    revokedCredits: toCredits(row.revoked_credits),
  };
}

const CREDIT_PURCHASE_COLUMNS = `session_id, workspace_id, pack_id, credits, stripe_livemode,
  payment_intent_id, amount_paid_cents, refunded_amount, revoked_credits`;

export async function readCreditPackPurchaseBySession(
  sessionId: string
): Promise<CreditPackPurchaseRecord | null> {
  const rows = await all<CreditPurchaseRow>(
    `SELECT ${CREDIT_PURCHASE_COLUMNS} FROM credit_purchases WHERE session_id = ?`,
    [sessionId]
  );
  return rows[0] ? toCreditPackPurchase(rows[0]) : null;
}

export async function readCreditPackPurchaseByPaymentIntent(
  paymentIntentId: string,
  stripeLivemode: boolean
): Promise<CreditPackPurchaseRecord | null> {
  const rows = await all<CreditPurchaseRow>(
    `SELECT ${CREDIT_PURCHASE_COLUMNS} FROM credit_purchases
     WHERE payment_intent_id = ? AND stripe_livemode = ?`,
    [paymentIntentId, stripeLivemode ? 1 : 0]
  );
  return rows[0] ? toCreditPackPurchase(rows[0]) : null;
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
  /** PaymentIntent of the Checkout Session, used to match later refunds. */
  paymentIntentId?: string | null;
  /** Checkout total in cents, used to size partial refunds and disputes. */
  amountPaidCents?: number | null;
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
    const row = await lockCreditRow(tx, input.workspaceId, mode, lockClause);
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
      // Link an older purchase to its PaymentIntent so a later refund or
      // dispute finds it without another Stripe lookup.
      if (input.paymentIntentId) {
        await tx.run(
          `UPDATE credit_purchases SET payment_intent_id = ?
           WHERE session_id = ? AND payment_intent_id IS NULL`,
          [input.paymentIntentId, input.sessionId]
        );
      }
      return { applied: false, credits: 0, balance: toBalance(row) };
    }
    await tx.run(
      `INSERT INTO credit_purchases
         (session_id, workspace_id, pack_id, credits, stripe_livemode, created_at,
          payment_intent_id, amount_paid_cents, refunded_amount, revoked_credits)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      [
        input.sessionId,
        input.workspaceId,
        input.packId,
        pack.credits,
        mode,
        new Date().toISOString(),
        input.paymentIntentId ?? null,
        input.amountPaidCents ?? null,
      ]
    );
    const balance = toBalance(row);
    const packCredits = balance.packCredits + pack.credits;
    await tx.run(
      `UPDATE workspace_credits SET pack_credits = ?, updated_at = ?
       WHERE workspace_id = ? AND stripe_livemode = ?`,
      [packCredits, new Date().toISOString(), input.workspaceId, mode]
    );
    return {
      applied: true,
      credits: pack.credits,
      balance: {
        planCredits: balance.planCredits,
        packCredits,
        totalCredits: balance.planCredits + packCredits,
      },
    };
  });
}

export interface CreditPackRefundState {
  /** Cumulative refunded amount on the charge, in cents. */
  refundedAmountCents: number;
  /** True when Stripe marks the charge fully refunded. */
  fullyRefunded: boolean;
}

export interface CreditPackDisputeState {
  disputeId: string;
  /** Disputed amount in cents. */
  amountCents: number;
  /** True while disputed funds are withheld; false for inquiries and won disputes. */
  held: boolean;
  closed: boolean;
  /** True for a funds-reinstated event, which can release a closed dispute. */
  reinstatesFunds: boolean;
  /** Stripe event creation time, used to drop stale out-of-order deliveries. */
  eventCreated: number | null;
}

export interface CreditPackReversalInput {
  sessionId: string;
  workspaceId: string;
  packId: CreditPackId;
  stripeLivemode: boolean;
  paymentIntentId: string | null;
  /** Charge total in cents, when the Stripe event includes it. */
  amountPaidCents?: number | null;
  refund?: CreditPackRefundState;
  dispute?: CreditPackDisputeState;
  eventId: string;
  eventType: string;
}

export interface CreditPackReversalResult {
  /** True when this event changed the credits revoked for the purchase. */
  applied: boolean;
  /** True when the same Stripe event id was already stored. */
  duplicateEvent: boolean;
  /** Credits taken away from the balance by this event. */
  revokedCredits: number;
  /** Credits returned to the balance by this event. */
  restoredCredits: number;
  /** Credits currently withheld from the balance because of this purchase. */
  totalRevokedCredits: number;
  /** Why nothing was applied, when the result is not applied. */
  reason?: string;
  balance: CreditBalance;
}

interface DisputeRow {
  dispute_id: string;
  amount: number | string | null;
  held: number | boolean | string | null;
  closed: number | boolean | string | null;
  last_event_created: number | string | null;
}

interface DisputeState {
  amount: number;
  held: boolean;
  closed: boolean;
  lastEventCreated: number | null;
}

/**
 * Applies a refund or dispute to a credit-pack purchase. Refunded and disputed
 * amounts become revoked credits in proportion to the paid amount; a won
 * dispute returns only credits that were actually taken from the balance.
 * Partial refunds and repeated dispute events update the stored state, so a
 * late fulfillment, duplicate delivery or out-of-order status event cannot
 * grant or remove the same credits twice.
 */
export async function revokeCreditPackPurchase(
  input: CreditPackReversalInput
): Promise<CreditPackReversalResult> {
  const pack = CREDIT_PACKS[input.packId];
  const packPriceCents = pack.priceUsd * 100;
  const mode = input.stripeLivemode ? 1 : 0;
  const lockClause = (await isPostgres()) ? ' FOR UPDATE' : '';
  return transaction<CreditPackReversalResult>(async (tx) => {
    const row = await lockCreditRow(tx, input.workspaceId, mode, lockClause);
    const balance = toBalance(row);
    const emptyResult = (
      extra: Partial<CreditPackReversalResult> = {}
    ): CreditPackReversalResult => ({
      applied: false,
      duplicateEvent: false,
      revokedCredits: 0,
      restoredCredits: 0,
      totalRevokedCredits: 0,
      balance,
      ...extra,
    });

    const seen = await tx.all<{ event_id: string }>(
      'SELECT event_id FROM billing_events WHERE event_id = ?',
      [input.eventId]
    );
    if (seen.length > 0) {
      return emptyResult({ duplicateEvent: true });
    }
    const now = new Date().toISOString();
    await tx.run(
      `INSERT INTO billing_events (event_id, event_type, processed_at)
       VALUES (?, ?, ?)
       ON CONFLICT (event_id) DO NOTHING`,
      [input.eventId, input.eventType.slice(0, 120), now]
    );

    const purchaseRows = await tx.all<CreditPurchaseRow>(
      `SELECT ${CREDIT_PURCHASE_COLUMNS} FROM credit_purchases
       WHERE session_id = ?${lockClause}`,
      [input.sessionId]
    );
    const existing = purchaseRows[0] ? toCreditPackPurchase(purchaseRows[0]) : null;

    const credits = existing?.credits ?? pack.credits;
    const basis = existing?.amountPaidCents ?? input.amountPaidCents ?? packPriceCents;
    const disputeRows = existing
      ? await tx.all<DisputeRow>(
          `SELECT dispute_id, amount, held, closed, last_event_created
           FROM credit_pack_disputes WHERE session_id = ?`,
          [input.sessionId]
        )
      : [];
    const disputes = new Map<string, DisputeState>();
    for (const dispute of disputeRows) {
      const lastEventCreated =
        dispute.last_event_created === null || dispute.last_event_created === undefined
          ? null
          : Number(dispute.last_event_created);
      disputes.set(String(dispute.dispute_id), {
        amount: toCredits(dispute.amount),
        held: dispute.held === true || dispute.held === 1 || dispute.held === '1',
        closed: dispute.closed === true || dispute.closed === 1 || dispute.closed === '1',
        lastEventCreated: Number.isFinite(lastEventCreated) ? lastEventCreated : null,
      });
    }
    const heldCents = (): number =>
      [...disputes.values()].reduce(
        (sum, dispute) => sum + (dispute.held ? dispute.amount : 0),
        0
      );
    const targetFor = (refunded: number, held: number): number =>
      Math.min(
        credits,
        creditsForReversedAmount(credits, basis, refunded) +
          creditsForReversedAmount(credits, basis, held)
      );

    const previousRefunded = existing?.refundedAmount ?? 0;
    const previousTarget = existing ? targetFor(previousRefunded, heldCents()) : 0;
    let newRefunded = previousRefunded;
    if (input.refund) {
      const requested = input.refund.fullyRefunded
        ? Math.max(input.refund.refundedAmountCents, basis)
        : input.refund.refundedAmountCents;
      newRefunded = Math.min(
        basis,
        Math.max(previousRefunded, Math.max(0, Math.floor(requested)))
      );
    }

    let disputeWrite: {
      disputeId: string;
      amount: number;
      held: boolean;
      closed: boolean;
      lastEventCreated: number | null;
      insert: boolean;
    } | null = null;
    let disputeSkipReason: string | undefined;
    if (input.dispute) {
      const disputeId = input.dispute.disputeId;
      const previous = disputes.get(disputeId);
      const eventCreated = input.dispute.eventCreated;
      const staleCreated =
        previous?.lastEventCreated != null &&
        eventCreated != null &&
        eventCreated < previous.lastEventCreated;
      // A closed dispute is final. Only a later funds reinstatement may still
      // change it. This stops a late open-status or contradictory closed event
      // from revoking or restoring credits again.
      const afterClosed = previous?.closed === true && !input.dispute.reinstatesFunds;
      if (staleCreated || afterClosed) {
        disputeSkipReason = 'stale_event';
      } else {
        let amount = Math.max(
          previous?.amount ?? 0,
          Math.max(0, Math.floor(input.dispute.amountCents))
        );
        if (input.dispute.held && amount <= 0) amount = basis;
        const held = input.dispute.held;
        const closed =
          input.dispute.closed || input.dispute.reinstatesFunds || previous?.closed === true;
        const lastEventCreated = eventCreated ?? previous?.lastEventCreated ?? null;
        const changed =
          !previous ||
          previous.amount !== amount ||
          previous.held !== held ||
          previous.closed !== closed ||
          previous.lastEventCreated !== lastEventCreated;
        if (changed) {
          disputes.set(disputeId, { amount, held, closed, lastEventCreated });
          disputeWrite = {
            disputeId,
            amount,
            held,
            closed,
            lastEventCreated,
            insert: !previous,
          };
        }
      }
    }

    const newTarget = targetFor(newRefunded, heldCents());
    const actualRemoved = existing ? Math.min(credits, existing.revokedCredits) : 0;
    let newPackCredits = balance.packCredits;
    let newActualRemoved = actualRemoved;
    let revokedNow = 0;
    let restoredNow = 0;
    if (!existing) {
      // First reversal or dispute event for a paid session before fulfillment
      // ran: credit only the part that is not reversed.
      const remaining = credits - newTarget;
      newPackCredits = balance.packCredits + remaining;
      newActualRemoved = newTarget;
      revokedNow = newTarget;
    } else if (newTarget > previousTarget) {
      const delta = newTarget - previousTarget;
      revokedNow = Math.min(delta, balance.packCredits);
      newPackCredits = balance.packCredits - revokedNow;
      newActualRemoved = actualRemoved + revokedNow;
    } else if (newTarget < previousTarget) {
      restoredNow = Math.max(0, actualRemoved - newTarget);
      newPackCredits = balance.packCredits + restoredNow;
      newActualRemoved = actualRemoved - restoredNow;
    }

    if (!existing) {
      await tx.run(
        `INSERT INTO credit_purchases
           (session_id, workspace_id, pack_id, credits, stripe_livemode, created_at,
            payment_intent_id, amount_paid_cents, refunded_amount, revoked_credits)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.sessionId,
          input.workspaceId,
          input.packId,
          credits,
          mode,
          now,
          input.paymentIntentId,
          basis,
          newRefunded,
          newActualRemoved,
        ]
      );
    } else {
      await tx.run(
        `UPDATE credit_purchases
         SET payment_intent_id = COALESCE(payment_intent_id, ?),
             amount_paid_cents = COALESCE(amount_paid_cents, ?),
             refunded_amount = ?,
             revoked_credits = ?
         WHERE session_id = ?`,
        [input.paymentIntentId, basis, newRefunded, newActualRemoved, input.sessionId]
      );
    }
    if (disputeWrite) {
      if (disputeWrite.insert) {
        await tx.run(
          `INSERT INTO credit_pack_disputes
             (dispute_id, session_id, amount, held, closed, last_event_created, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            disputeWrite.disputeId,
            input.sessionId,
            disputeWrite.amount,
            disputeWrite.held ? 1 : 0,
            disputeWrite.closed ? 1 : 0,
            disputeWrite.lastEventCreated,
            now,
          ]
        );
      } else {
        await tx.run(
          `UPDATE credit_pack_disputes
           SET amount = ?, held = ?, closed = ?, last_event_created = ?, updated_at = ?
           WHERE dispute_id = ? AND session_id = ?`,
          [
            disputeWrite.amount,
            disputeWrite.held ? 1 : 0,
            disputeWrite.closed ? 1 : 0,
            disputeWrite.lastEventCreated,
            now,
            disputeWrite.disputeId,
            input.sessionId,
          ]
        );
      }
    }
    if (newPackCredits !== balance.packCredits) {
      await tx.run(
        `UPDATE workspace_credits SET pack_credits = ?, updated_at = ?
         WHERE workspace_id = ? AND stripe_livemode = ?`,
        [newPackCredits, now, input.workspaceId, mode]
      );
    }

    const applied = !existing || newTarget !== previousTarget;
    return {
      applied,
      duplicateEvent: false,
      revokedCredits: revokedNow,
      restoredCredits: restoredNow,
      totalRevokedCredits: newActualRemoved,
      ...(applied ? {} : { reason: disputeSkipReason ?? 'already_revoked' }),
      balance: {
        planCredits: balance.planCredits,
        packCredits: newPackCredits,
        totalCredits: balance.planCredits + newPackCredits,
      },
    };
  });
}
