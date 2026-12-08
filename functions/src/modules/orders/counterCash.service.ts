import { receiptEvidenceStamp } from "../payments/receiptEvidence";
import { cashDuePaiseOrNull } from "../settlements/cashEvidence";
import { cashCompletionSettlementPatch, isFirstCashCompletion } from "../settlements/cashCompletion";

/**
 * counter-cash-c9: the counter handover IS the payment event. Amount comes from
 * the server-priced bill (never the request), and the receipt evidence is the
 * same server-only shape the capture and COD hand-over paths write, extended
 * with the counter source and the acting staff uid.
 */
export function isCounterCashOrder(order: any): boolean {
  if (!order) return false;
  if (order.paymentChannel === "razorpay") return false;
  const method = String(order.paymentMethod ?? order.payment?.method ?? "").toLowerCase();
  if (order.paymentChannel === "cash") return true;
  return (
    order.customerId === "cust_walkin" &&
    (method === "cod" || method === "cash")
  );
}

export function counterCashCollectedPatch(
  order: any,
  staff: { uid?: string } | undefined,
  handoverCode: "PICKED_UP" | "COMPLETED",
  completedAtMs: number = Date.now()
): Record<string, any> | null {
  if (!isCounterCashOrder(order)) return null;
  if (!isFirstCashCompletion(order)) return null;
  if (String(order.status?.code ?? "").toUpperCase() === "CANCELLED") return null;
  if (Number.isFinite(Number(order.cashCollectedPaise)) && Number(order.cashCollectedPaise) > 0) return null;
  // A zero-due handover has already been stamped: never rewrite the evidence
  // (the >0 guard above covers the ordinary case, this covers the 0 one).
  if (order.receiptEvidence?.source === "counter_handover") return null;

  const due = cashDuePaiseOrNull(order);
  // Unreadable bill (no server-priced amount at all) or a negative one: there is
  // no defensible amount to stamp, so the handover stays unpaid.
  if (due === null || due < 0) return null;

  // due === 0 is a REAL bill: a coupon-covered counter sale owes nothing and
  // still needs the hand-over stamp. Without it the order sat `pending` for ever
  // with no receipt evidence, and `deliveryOtp.ts` already treats a zero due as
  // a valid, server-stamped cash order.
  const evidence = receiptEvidenceStamp("cash", due) as any;
  evidence.source = "counter_handover";
  evidence.staffUid = typeof staff?.uid === "string" ? staff.uid : "unknown";
  evidence.handover = handoverCode;
  const settlementPatch = cashCompletionSettlementPatch(order, completedAtMs);
  if (!settlementPatch) return null;
  return {
    cashCollectedPaise: due,
    cashDuePaise: due,
    cashCollectedAtMs: completedAtMs,
    paymentStatus: "paid",
    payment: { ...(order.payment && typeof order.payment === "object" ? order.payment : {}), status: "completed", method: "cod", cashCollectedPaise: due },
    receiptEvidence: evidence,
    ...settlementPatch,
  };
}
