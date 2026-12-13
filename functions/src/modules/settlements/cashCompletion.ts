import { db } from "../../core/firebase";
import { isCounterCashOrder } from "../orders/counterCash.service";
import {
  settlementEffectiveAtMsOf,
  settlementMonthKeyOf,
  settlementStatementId,
} from "./settlementMath";
import { SETTLEMENT_STATEMENTS, SETTLEMENT_VERSIONS } from "./settlementService";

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
 * Doc id first, body ids only as fallback. An empty/blank candidate must NOT
 * shadow a usable later one (`"" ?? bodyId` is `""`), and with no candidate at
 * all the caller must bail: an empty id would collapse every late completion
 * onto one `${branchId}_${monthKey}_` audit doc.
 */
function resolveCashCompletionOrderId(order: any, orderId: unknown): string {
  for (const candidate of [orderId, order?.id, order?.orderId]) {
    if (candidate === null || candidate === undefined) continue;
    const resolved = String(candidate).trim();
    if (resolved) return resolved;
  }
  return "";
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
 * Read inside the hand-over transaction: probe the CURRENT statement version
 * (`settlement_versions.latestVersion`), not hard-coded v001 — a regenerated
 * month's current statement, and its paid state, live on the latest version.
 * A missing/unusable versions doc falls back to v001 for pre-ledger rows.
 * `orderId` is the Firestore DOC id, which `data()` never contains — without it a
 * row missing body-level id/orderId would reuse one audit doc per branch/month.
 */
export async function cashCompletionAfterStatementInTx(
  tx: any,
  order: any,
  completedAtMs: number,
  orderId: string | undefined
): Promise<CashCompletionAfterStatement | null> {
  // Same first-completion/instant contract as the pending-correction lane (and
  // the counter-UPI twin): a repeated or undated hand-over must never mint a
  // fresh flag/audit row pointing at a later completion month.
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCashCompletion(order)) return null;
  const resolvedOrderId = resolveCashCompletionOrderId(order, orderId);
  if (!resolvedOrderId) return null;
  const branchId = typeof order?.branchId === "string" ? order.branchId.trim() : "";
  const completionMonthKey = settlementMonthKeyOf(completedAtMs);
  if (!branchId || !completionMonthKey) return null;
  const versionsRef = db.collection(SETTLEMENT_VERSIONS).doc(`${branchId}_${completionMonthKey}`);
  const versionsSnap = await tx.get(versionsRef);
  const versionsData =
    versionsSnap?.exists && typeof versionsSnap.data === "function" ? versionsSnap.data() : null;
  const rawLatestVersion = Number(versionsData?.latestVersion);
  const latestVersion =
    Number.isSafeInteger(rawLatestVersion) && rawLatestVersion >= 1 ? rawLatestVersion : 1;
  const statementId = settlementStatementId(branchId, completionMonthKey, latestVersion);
  const snapshot = await tx.get(db.collection(SETTLEMENT_STATEMENTS).doc(statementId));
  if (!snapshot?.exists) return null;
  const previousEffectiveAtMs = settlementEffectiveAtMsOf(order);
  const data = typeof snapshot.data === "function" ? snapshot.data() : null;
  const paidAtMs = Number(data?.paidAtMs);
  return {
    orderId: resolvedOrderId,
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

/**
 * Durable pending-correction intent for the mid-flight race. A statement
 * generation may have scanned this month BEFORE the hand-over (order not yet
 * countable) yet publish AFTER it, with no statement doc existing at hand-over
 * time for the flag above to latch onto — the sale would be silently omitted.
 * The hand-over therefore ALWAYS records its completion stamp in the month's
 * `settlement_versions` doc (`pendingCorrections[orderId]`). Generation reads
 * that same doc inside its publish transaction: an entry whose stamp is absent
 * from the scanned orders aborts publication (`SETTLEMENT_SCAN_CHANGED`) so
 * the caller rescans and publishes WITH the sale; entries already scanned are
 * cleared in the same write. Reading the versions doc in this transaction also
 * makes a hand-over that races the publish commit conflict-and-retry until it
 * sees the published statement and takes the flag/audit path instead.
 */
export interface CashCompletionPendingCorrection {
  readonly ref: any;
  readonly data: Record<string, unknown>;
  readonly orderId: string;
  readonly monthKey: string;
  readonly completedAtMs: number;
}

export async function cashCompletionPendingCorrectionInTx(
  tx: any,
  order: any,
  completedAtMs: number,
  orderId: string | undefined
): Promise<CashCompletionPendingCorrection | null> {
  const branchId = typeof order?.branchId === "string" ? order.branchId.trim() : "";
  const completionMonthKey = settlementMonthKeyOf(completedAtMs);
  if (!branchId || !completionMonthKey) return null;
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCashCompletion(order)) return null;
  const resolvedOrderId = resolveCashCompletionOrderId(order, orderId);
  if (!resolvedOrderId) return null;
  const ref = db.collection(SETTLEMENT_VERSIONS).doc(`${branchId}_${completionMonthKey}`);
  const snapshot = await tx.get(ref);
  const data = snapshot?.exists && typeof snapshot.data === "function" ? snapshot.data() : null;
  const existing =
    data?.pendingCorrections && typeof data.pendingCorrections === "object" && !Array.isArray(data.pendingCorrections)
      ? data.pendingCorrections
      : {};
  const previousEffectiveAtMs = settlementEffectiveAtMsOf(order);
  return {
    ref,
    data: {
      branchId,
      monthKey: completionMonthKey,
      pendingCorrections: {
        ...existing,
        [resolvedOrderId]: {
          orderId: resolvedOrderId,
          tender: "cash",
          completedAtMs,
          monthKey: completionMonthKey,
          previousMonthKey: settlementMonthKeyOf(previousEffectiveAtMs),
          previousEffectiveAtMs,
        },
      },
    },
    orderId: resolvedOrderId,
    monthKey: completionMonthKey,
    completedAtMs,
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
