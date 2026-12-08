import { db } from "../../core/firebase";
import { isCounterCashOrder } from "../orders/counterCash.service";
import {
  settlementEffectiveAtMsOf,
  settlementMonthKeyOf,
  settlementStatementId,
} from "./settlementMath";
import { SETTLEMENT_STATEMENTS } from "./settlementService";

/** Ops list of late completions; each regeneration produces the next statement version. */
export const SETTLEMENT_CASH_COMPLETION_AUDIT = "settlement_cash_completion_audit";

/**
 * The first completion is the ONLY one that may stamp money or a month. Both
 * lanes gate the WHOLE cash patch on this predicate, so a repeated hand-over
 * cannot move the month or count the same note twice. A zero due is still a
 * real completion (`0` is not a positive collected amount).
 */
export function isFirstCashCompletion(order: any): boolean {
  const completed = Number(order?.cashCompletedAtMs);
  const collected = Number(order?.cashCollectedPaise);
  return !(Number.isFinite(completed) && completed > 0) && !(Number.isFinite(collected) && collected > 0);
}

/**
 * A cash sale is earned at hand-over, not at placement. Moving `settlementEffectiveAtMs`
 * to the completion instant keeps the ONE canonical query key intact (no new index and
 * no second month field), so statements continue to bucket every payment by the month
 * the branch actually received it. Both month stamps are numeric: the range query
 * needs a number, never a `serverTimestamp()` sentinel.
 */
function firstCompletionPatch(order: any, completedAtMs: number): Record<string, unknown> | null {
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCashCompletion(order)) return null;
  return { settlementEffectiveAtMs: completedAtMs, cashCompletedAtMs: completedAtMs };
}

/** Counter/dine-in lane: keep the existing server `isCounterCashOrder` gate. */
export function cashCompletionSettlementPatch(
  order: any,
  completedAtMs: number
): Record<string, unknown> | null {
  if (!isCounterCashOrder(order)) return null;
  return firstCompletionPatch(order, completedAtMs);
}

/**
 * COD lane: `verifyDeliveryOtp` already checks the server `paymentChannel: "cash"`
 * marker before calling this. No client-typed "cod" order can reach it.
 */
export function codCompletionSettlementPatch(
  order: any,
  completedAtMs: number
): Record<string, unknown> | null {
  return firstCompletionPatch(order, completedAtMs);
}

/**
 * A generated statement is immutable history. If a cash order is completed AFTER the
 * statement for the completion month was generated, the completion still belongs to
 * that month — but the earlier statement is never rewritten (especially not after it
 * was paid). The order carries the audit flag and the operator gets a log with the
 * order id and the old/new months; reconciling it is an explicit ops decision.
 */
export interface CashCompletionAfterStatement {
  readonly orderId: string;
  readonly branchId: string;
  readonly previousMonthKey: string;
  readonly completionMonthKey: string;
  readonly previousEffectiveAtMs: number;
  readonly completedAtMs: number;
  readonly statementId: string;
  readonly statementPaidAtMs: number | null;
}

/**
 * Read inside the hand-over transaction: v001 exists for every generated statement.
 * `orderId` is the Firestore DOC id, which `data()` never contains — without it a
 * row missing body-level id/orderId would reuse one audit doc per branch/month.
 */
export async function cashCompletionAfterStatementInTx(
  tx: any,
  order: any,
  completedAtMs: number,
  orderId: string | undefined
): Promise<CashCompletionAfterStatement | null> {
  const branchId = typeof order?.branchId === "string" ? order.branchId.trim() : "";
  const completionMonthKey = settlementMonthKeyOf(completedAtMs);
  if (!branchId || !completionMonthKey) return null;
  const statementId = settlementStatementId(branchId, completionMonthKey, 1);
  const snapshot = await tx.get(db.collection(SETTLEMENT_STATEMENTS).doc(statementId));
  if (!snapshot?.exists) return null;
  const previousEffectiveAtMs = settlementEffectiveAtMsOf(order);
  const data = typeof snapshot.data === "function" ? snapshot.data() : null;
  const paidAtMs = Number(data?.paidAtMs);
  return {
    orderId: String(orderId ?? order?.id ?? order?.orderId ?? ""),
    branchId,
    previousMonthKey: settlementMonthKeyOf(previousEffectiveAtMs),
    completionMonthKey,
    previousEffectiveAtMs,
    completedAtMs,
    statementId,
    statementPaidAtMs: Number.isFinite(paidAtMs) && paidAtMs > 0 ? paidAtMs : null,
  };
}

export function cashCompletionFlagPatch(flag: CashCompletionAfterStatement): Record<string, unknown> {
  return {
    cashCompletionAfterStatement: {
      orderId: flag.orderId,
      branchId: flag.branchId,
      previousMonthKey: flag.previousMonthKey,
      completionMonthKey: flag.completionMonthKey,
      previousEffectiveAtMs: flag.previousEffectiveAtMs,
      completedAtMs: flag.completedAtMs,
      statementId: flag.statementId,
      statementPaidAtMs: flag.statementPaidAtMs,
    },
  };
}

/** Deterministic id: a late completion is listed once, never duplicated by retries. */
export function cashCompletionAuditRef(flag: CashCompletionAfterStatement) {
  return db
    .collection(SETTLEMENT_CASH_COMPLETION_AUDIT)
    .doc(`${flag.branchId}_${flag.completionMonthKey}_${flag.orderId}`);
}

/**
 * A durable ops residue: the generated statement is not edited. The next
 * regeneration creates a NEW version whose month bucket already includes the
 * completed order; this row is what the ops team works through to decide
 * whether that version needs to be issued to the branch.
 */
export function cashCompletionAuditRecord(flag: CashCompletionAfterStatement): Record<string, unknown> {
  return {
    orderId: flag.orderId,
    branchId: flag.branchId,
    previousMonthKey: flag.previousMonthKey,
    completionMonthKey: flag.completionMonthKey,
    previousEffectiveAtMs: flag.previousEffectiveAtMs,
    completedAtMs: flag.completedAtMs,
    statementId: flag.statementId,
    statementPaidAtMs: flag.statementPaidAtMs,
    pendingStatementVersion: true,
    resolvedAtMs: null,
    createdAtMs: flag.completedAtMs,
  };
}

export function logCashCompletionAfterStatement(flag: CashCompletionAfterStatement): void {
  console.warn(
    `[Settlements] Cash completion after generated statement ${flag.statementId}: ` +
      `order ${flag.orderId || "unknown"} moved from ${flag.previousMonthKey || "unknown month"} ` +
      `to ${flag.completionMonthKey}. Statement history was not rewritten.`,
    { ...flag }
  );
}
