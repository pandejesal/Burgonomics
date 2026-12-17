/**
 * Counter-UPI terminal hand-over stamp.
 *
 * Unlike counter cash (earned at hand-over), counter UPI is collected at till
 * ENTRY: `createWalkIn` writes its paid facts and `counterUpiCollectedPaise`
 * in the single create write, and `settlementEffectiveAtMs` is the entry
 * instant. The order becomes settlement-COUNTABLE only when it reaches a
 * terminal hand-over status; this stamp records WHEN that happened without
 * moving the month key. It mirrors `cashCompletion.isFirstCashCompletion`:
 * a repeated hand-over must never rewrite it. The cash stamp path is untouched.
 *
 * After-statement flag/audit (mirrors `cashCompletion`): if the statement for
 * the order's settlement month (its till-entry month) already exists when the
 * hand-over lands, that immutable statement omits this sale's cash/counter
 * commission. The hand-over therefore carries the same flag + deterministic
 * ops-audit row as a late cash completion, so regeneration/ops reconciliation
 * picks the commission up explicitly instead of it being silently omitted.
 * The caller must invoke `counterUpiCompletionAfterStatementInTx` inside the
 * hand-over transaction (reads before writes), then merge
 * `counterUpiCompletionFlagPatch(flag)` into the order write and
 * `tx.set(counterUpiCompletionAuditRef(flag), counterUpiCompletionAuditRecord(flag))`.
 *
 * Mid-flight race: a generation scanning before this hand-over but publishing
 * after it sees no statement doc for the flag above. The hand-over therefore
 * ALSO writes a pending correction (`counterUpiCompletionPendingCorrectionInTx`)
 * into the settlement month's `settlement_versions` doc, which generation
 * re-checks in its publish transaction and aborts-and-rescans on when the
 * completion stamp is missing from its scan (see settlementService).
 */
import { db } from "../../core/firebase";
import {
  settlementEffectiveAtMsOf,
  settlementMonthKeyOf,
  settlementStatementId,
} from "./settlementMath";
import { SETTLEMENT_STATEMENTS, SETTLEMENT_VERSIONS } from "./settlementService";

const WALK_IN_CUSTOMER_ID = "cust_walkin";

/**
 * W4-R5-F2: the CURRENT statement version for a branch/month.
 *
 * A regenerated month's live statement is the latest version, not v001 — v001
 * stays as immutable history and may be a superseded, incomplete or unpaid
 * draft. Mirrors `cashCompletion.cashCompletionAfterStatementInTx`: read
 * `settlement_versions.latestVersion` and fall back to 1 for pre-ledger months
 * (and for a missing/unusable doc).
 */
async function currentSettlementVersionInTx(tx: any, branchId: string, monthKey: string): Promise<number> {
  const versionsSnap = await tx.get(db.collection(SETTLEMENT_VERSIONS).doc(`${branchId}_${monthKey}`));
  const versionsData =
    versionsSnap?.exists && typeof versionsSnap.data === "function" ? versionsSnap.data() : null;
  const rawLatestVersion = Number(versionsData?.latestVersion);
  return Number.isSafeInteger(rawLatestVersion) && rawLatestVersion >= 1 ? rawLatestVersion : 1;
}

/**
 * Same ops list as cash late completions: one queue for "statement exists,
 * commission not in it, regeneration needed". Deterministic doc ids below
 * keep a retry from duplicating the row.
 */
export const SETTLEMENT_COUNTER_UPI_COMPLETION_AUDIT = "settlement_cash_completion_audit";

/** True until a numeric terminal completion stamp has been written once. */
export function isFirstCounterUpiCompletion(order: any): boolean {
  const completed = Number(order?.counterUpiCompletedAtMs);
  return !(Number.isFinite(completed) && completed > 0);
}

/** Only a server-created, paid counter-UPI walk-in reaches this stamp. */
export function isPaidCounterUpiOrder(order: any): boolean {
  if (order?.customerId !== WALK_IN_CUSTOMER_ID) return false;
  // A server gateway marker means an online capture, not money held at the till.
  if (order?.paymentChannel === "razorpay") return false;
  if (String(order?.paymentStatus ?? "").trim().toLowerCase() !== "completed") return false;
  const method = String(order?.payment?.method ?? order?.paymentMethod ?? "").trim().toLowerCase();
  return method === "upi";
}

export interface CounterUpiCompletionAfterStatement {
  readonly orderId: string;
  readonly branchId: string;
  /** Till-entry (settlement) month — the month whose statement omits the commission. */
  readonly previousMonthKey: string;
  /** Same settlement month as `previousMonthKey`: counter-UPI never moves month. */
  readonly settlementMonthKey: string;
  /** Month of the hand-over instant itself. */
  readonly completionMonthKey: string;
  /** Month of the hand-over instant itself. */
  readonly handedOverMonthKey: string;
  readonly previousEffectiveAtMs: number;
  readonly completedAtMs: number;
  readonly statementId: string;
  readonly statementPaidAtMs: number | null;
}

/**
 * Read inside the hand-over transaction: probe the CURRENT statement version
 * (`settlement_versions.latestVersion`), never hard-coded v001 (W4-R5-F2).
 * The statement that matters is the one for the order's settlement (till-entry)
 * month; the hand-over month is checked second so a statement generated for
 * that month before this hand-over is flagged too. A month's live statement
 * lives on its latest version — v001 may be a superseded draft whose paid state
 * says nothing about the version the branch actually sees.
 * `orderId` is the Firestore DOC id, which `data()` never contains.
 */
export async function counterUpiCompletionAfterStatementInTx(
  tx: any,
  order: any,
  completedAtMs: number,
  orderId: string | undefined
): Promise<CounterUpiCompletionAfterStatement | null> {
  if (!isPaidCounterUpiOrder(order)) return null;
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCounterUpiCompletion(order)) return null;
  const branchId = typeof order?.branchId === "string" ? order.branchId.trim() : "";
  const previousEffectiveAtMs = settlementEffectiveAtMsOf(order);
  const settlementMonthKey = settlementMonthKeyOf(previousEffectiveAtMs);
  const handedOverMonthKey = settlementMonthKeyOf(completedAtMs);
  if (!branchId || !settlementMonthKey) return null;
  const candidateMonths = handedOverMonthKey && handedOverMonthKey !== settlementMonthKey
    ? [settlementMonthKey, handedOverMonthKey]
    : [settlementMonthKey];
  for (const monthKey of candidateMonths) {
    // Each candidate month carries its OWN latest version: two different months
    // rarely share a version counter.
    const latestVersion = await currentSettlementVersionInTx(tx, branchId, monthKey);
    const statementId = settlementStatementId(branchId, monthKey, latestVersion);
    const snapshot = await tx.get(db.collection(SETTLEMENT_STATEMENTS).doc(statementId));
    if (!snapshot?.exists) continue;
    const data = typeof snapshot.data === "function" ? snapshot.data() : null;
    const paidAtMs = Number(data?.paidAtMs);
    return {
      orderId: String(orderId ?? order?.id ?? order?.orderId ?? ""),
      branchId,
      previousMonthKey: settlementMonthKey,
      settlementMonthKey,
      completionMonthKey: handedOverMonthKey,
      handedOverMonthKey,
      previousEffectiveAtMs,
      completedAtMs,
      statementId,
      statementPaidAtMs: Number.isFinite(paidAtMs) && paidAtMs > 0 ? paidAtMs : null,
    };
  }
  return null;
}

export function counterUpiCompletionFlagPatch(
  flag: CounterUpiCompletionAfterStatement
): Record<string, unknown> {
  return {
    counterUpiCompletionAfterStatement: {
      orderId: flag.orderId,
      branchId: flag.branchId,
      previousMonthKey: flag.previousMonthKey,
      settlementMonthKey: flag.settlementMonthKey,
      completionMonthKey: flag.completionMonthKey,
      handedOverMonthKey: flag.handedOverMonthKey,
      previousEffectiveAtMs: flag.previousEffectiveAtMs,
      completedAtMs: flag.completedAtMs,
      statementId: flag.statementId,
      statementPaidAtMs: flag.statementPaidAtMs,
    },
  };
}

/** Deterministic id: a late hand-over is listed once, never duplicated by retries. */
export function counterUpiCompletionAuditRef(flag: CounterUpiCompletionAfterStatement) {
  return db
    .collection(SETTLEMENT_COUNTER_UPI_COMPLETION_AUDIT)
    .doc(`${flag.branchId}_${flag.settlementMonthKey}_${flag.orderId}`);
}

/**
 * Same durable ops residue as cash: the generated statement is not edited;
 * the next regeneration creates a NEW version whose bucket already includes
 * the now-countable sale (and its commission). This row is what ops works
 * through to decide whether that version must be issued to the branch.
 */
export function counterUpiCompletionAuditRecord(
  flag: CounterUpiCompletionAfterStatement
): Record<string, unknown> {
  return {
    orderId: flag.orderId,
    branchId: flag.branchId,
    previousMonthKey: flag.previousMonthKey,
    settlementMonthKey: flag.settlementMonthKey,
    completionMonthKey: flag.completionMonthKey,
    handedOverMonthKey: flag.handedOverMonthKey,
    previousEffectiveAtMs: flag.previousEffectiveAtMs,
    completedAtMs: flag.completedAtMs,
    statementId: flag.statementId,
    statementPaidAtMs: flag.statementPaidAtMs,
    pendingStatementVersion: true,
    resolvedAtMs: null,
    createdAtMs: flag.completedAtMs,
    tender: "counter_upi",
    source: "counter_upi_handover",
  };
}

/**
 * Durable pending-correction intent for the mid-flight race (mirrors the cash
 * lane): a generation that scanned this order's settlement month before the
 * hand-over could publish after it with no statement doc at hand-over time to
 * flag. Recording the completion stamp in the settlement month's
 * `settlement_versions` doc lets the publish transaction abort-and-rescan when
 * the stamp is missing from its scan, and clear the entry when it is present.
 */
export interface CounterUpiCompletionPendingCorrection {
  readonly ref: any;
  readonly data: Record<string, unknown>;
  readonly orderId: string;
  readonly monthKey: string;
  readonly completedAtMs: number;
}

export async function counterUpiCompletionPendingCorrectionInTx(
  tx: any,
  order: any,
  completedAtMs: number,
  orderId: string | undefined
): Promise<CounterUpiCompletionPendingCorrection | null> {
  if (!isPaidCounterUpiOrder(order)) return null;
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCounterUpiCompletion(order)) return null;
  const branchId = typeof order?.branchId === "string" ? order.branchId.trim() : "";
  const previousEffectiveAtMs = settlementEffectiveAtMsOf(order);
  const settlementMonthKey = settlementMonthKeyOf(previousEffectiveAtMs);
  if (!branchId || !settlementMonthKey) return null;
  const resolvedOrderId = String(orderId ?? order?.id ?? order?.orderId ?? "");
  if (!resolvedOrderId) return null;
  const ref = db.collection(SETTLEMENT_VERSIONS).doc(`${branchId}_${settlementMonthKey}`);
  const snapshot = await tx.get(ref);
  const data = snapshot?.exists && typeof snapshot.data === "function" ? snapshot.data() : null;
  const existing =
    data?.pendingCorrections && typeof data.pendingCorrections === "object" && !Array.isArray(data.pendingCorrections)
      ? data.pendingCorrections
      : {};
  return {
    ref,
    data: {
      branchId,
      monthKey: settlementMonthKey,
      pendingCorrections: {
        ...existing,
        [resolvedOrderId]: {
          orderId: resolvedOrderId,
          tender: "counter_upi",
          completedAtMs,
          monthKey: settlementMonthKey,
          settlementMonthKey,
          handedOverMonthKey: settlementMonthKeyOf(completedAtMs),
          previousEffectiveAtMs,
        },
      },
    },
    orderId: resolvedOrderId,
    monthKey: settlementMonthKey,
    completedAtMs,
  };
}

export function logCounterUpiCompletionAfterStatement(
  flag: CounterUpiCompletionAfterStatement
): void {
  console.warn(
    `[Settlements] Counter-UPI completion after generated statement ${flag.statementId}: ` +
      `order ${flag.orderId || "unknown"} (settlement month ${flag.settlementMonthKey || "unknown month"}, ` +
      `handed over ${flag.handedOverMonthKey || "unknown month"}). Statement history was not rewritten.`,
    { ...flag }
  );
}

/**
 * The completion write is made in the SAME transaction as the terminal status.
 * It writes only `counterUpiCompletedAtMs` — never `settlementEffectiveAtMs`,
 * never a cash field — plus, when the caller supplies an after-statement flag
 * from `counterUpiCompletionAfterStatementInTx`, that flag (same shape as cash).
 */
export function counterUpiCompletionPatch(
  order: any,
  completedAtMs: number = Date.now(),
  afterStatementFlag?: CounterUpiCompletionAfterStatement | null
): Record<string, unknown> | null {
  if (!isPaidCounterUpiOrder(order)) return null;
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCounterUpiCompletion(order)) return null;
  return {
    counterUpiCompletedAtMs: completedAtMs,
    ...(afterStatementFlag ? counterUpiCompletionFlagPatch(afterStatementFlag) : {}),
  };
}
