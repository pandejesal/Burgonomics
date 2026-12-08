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
 */
const WALK_IN_CUSTOMER_ID = "cust_walkin";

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

/**
 * The completion write is made in the SAME transaction as the terminal status.
 * It writes only `counterUpiCompletedAtMs` — never `settlementEffectiveAtMs`,
 * never a cash field.
 */
export function counterUpiCompletionPatch(
  order: any,
  completedAtMs: number = Date.now()
): Record<string, unknown> | null {
  if (!isPaidCounterUpiOrder(order)) return null;
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs <= 0) return null;
  if (!isFirstCounterUpiCompletion(order)) return null;
  return { counterUpiCompletedAtMs: completedAtMs };
}
