import { FieldValue } from "firebase-admin/firestore";
import { receiptEvidenceStamp } from "../../payments/receiptEvidence";
import {
  cashCompletionAfterStatementInTx,
  cashCompletionAuditRecord,
  cashCompletionAuditRef,
  cashCompletionFlagPatch,
  cashCompletionPendingCorrectionInTx,
  codCompletionSettlementPatch,
  type CashCompletionAfterStatement,
  type CashCompletionPendingCorrection,
} from "../../settlements/cashCompletion";
import { cashDuePaiseOrNull } from "../../settlements/cashEvidence";

export interface ProviderDeliveredCashSettlement {
  /** Merge into the caller's order write (same transaction). Empty when not applicable / not first completion. */
  readonly patch: Record<string, any>;
  /** Non-null only when a statement already exists for the completion month. Caller should log post-commit. */
  readonly statementFlag: CashCompletionAfterStatement | null;
  readonly pendingCorrection: CashCompletionPendingCorrection | null;
  readonly applied: boolean;
}

export const NO_PROVIDER_CASH_SETTLEMENT: ProviderDeliveredCashSettlement = {
  patch: {},
  statementFlag: null,
  pendingCorrection: null,
  applied: false,
};

/**
 * COD cash hand-over settlement for provider-DELIVERED completions
 * (Borzo/Shadowfax dispatch webhook, Porter webhook/poll, Petpooja POS).
 * Mirrors verifyDeliveryOtp's cash lane: gated on server `paymentChannel:
 * "cash"` and first-completion (`codCompletionSettlementPatch` returns null
 * once `cashCompletedAtMs`/`cashCollectedPaise>0` exists), stamps
 * `cashCollectedPaise` + receipt evidence + completion month, runs the
 * after-statement flag/audit and the pending-correction intent.
 *
 * MUST be called inside the caller's transaction BEFORE any tx write to the
 * order (Firestore forbids reads after writes): this helper performs the
 * statement/versions reads, writes the audit + pending-correction docs via
 * `tx.set`, and returns the order patch + flag patch data for the caller to
 * merge into its own order write. Statement-lookup failures are logged and
 * never block the physical delivery completion (same policy as OTP lane).
 */
export async function applyProviderDeliveredCashSettlementInTx(
  tx: any,
  order: Record<string, any>,
  orderId: string,
  completedAtMs: number = Date.now()
): Promise<ProviderDeliveredCashSettlement> {
  if (!order || order.paymentChannel !== "cash") return NO_PROVIDER_CASH_SETTLEMENT;

  const stampedDue = typeof order.cashDuePaise === "number" ? order.cashDuePaise : NaN;
  const due =
    Number.isSafeInteger(stampedDue) && stampedDue >= 0
      ? stampedDue
      : cashDuePaiseOrNull(order);
  if (due === null) return NO_PROVIDER_CASH_SETTLEMENT;

  const settlementPatch = codCompletionSettlementPatch(order, completedAtMs);
  if (!settlementPatch) return NO_PROVIDER_CASH_SETTLEMENT;

  const collectedAt = FieldValue.serverTimestamp();
  const existingPayment =
    order.payment && typeof order.payment === "object" && !Array.isArray(order.payment)
      ? order.payment
      : {};
  const patch: Record<string, any> = {
    payment: {
      ...existingPayment,
      method: "cod",
      status: "completed",
      cashCollectedPaise: due,
      cashCollectedAt: collectedAt,
    },
    paymentStatus: "paid",
    // Stamp the resolved due even when it came from the pricing fallback:
    // a completed COD order must carry the authoritative amount (counter
    // lane does the same), so strict downstream readers never lose it.
    cashDuePaise: due,
    cashCollectedPaise: due,
    cashCollectedAt: collectedAt,
    cashCollectedAtMs: completedAtMs,
    receiptEvidence: receiptEvidenceStamp("cash", due),
    ...settlementPatch,
  };

  let statementFlag: CashCompletionAfterStatement | null = null;
  try {
    statementFlag = await cashCompletionAfterStatementInTx(tx, order, completedAtMs, orderId);
  } catch (err: any) {
    console.error(`[Settlements] Statement check failed for provider-delivered cash completion ${orderId}:`, err?.message || err);
  }
  let pendingCorrection: CashCompletionPendingCorrection | null = null;
  try {
    pendingCorrection = await cashCompletionPendingCorrectionInTx(tx, order, completedAtMs, orderId);
  } catch (err: any) {
    console.error(`[Settlements] Pending-correction check failed for provider-delivered cash completion ${orderId}:`, err?.message || err);
  }

  // The flag belongs on the order patch unconditionally; only the audit /
  // pending-correction doc writes depend on the caller passing a real tx.
  if (statementFlag) Object.assign(patch, cashCompletionFlagPatch(statementFlag));
  if (typeof tx?.set === "function") {
    if (statementFlag) {
      tx.set(cashCompletionAuditRef(statementFlag), cashCompletionAuditRecord(statementFlag));
    }
    if (pendingCorrection) tx.set(pendingCorrection.ref, pendingCorrection.data, { merge: true });
  }

  return { patch, statementFlag, pendingCorrection, applied: true };
}
