/**
 * Durable POS/KOT queue stamp shared by every lane that confirms an order.
 *
 * WHY THIS EXISTS: the Razorpay webhook lane already queued the POS sync in
 * the SAME transaction that confirmed the order (`pending_retry` on both
 * `petpoojaStatus` and `petpoojaSyncStatus`), so the retry worker could find
 * the order even if the process died before any inline push. The verify
 * confirm (`razorpay.service.finishVerifiedPayment`), server cash creation
 * (`orders/createCashOrder`) and the cash/walk-in staff-accept bump
 * (`orders/orderStatus.bumpOrderStatus`) relied on an inline push instead:
 * a disabled bridge (`PetpoojaDisabledError`, thrown before any write), a
 * crash between confirm-commit and push, or a failed push-claim transaction
 * left the order with NO `petpoojaStatus` at all, invisible to both the
 * retry worker (`petpoojaStatus == "pending_retry"`) and the POS-pending
 * alert lane. Stamping the queue fields inside the confirming/accepting
 * transaction makes the KOT obligation durable atomically with the decision
 * that creates it; the inline push remains a fast path and claim/acceptance
 * dedupe (`pushOrderToPetpooja`) prevents a duplicate ticket.
 *
 * Pure and dependency-free on purpose: `orders/orderStatus` cannot import
 * `petpooja/orderPush` (orderPush imports the completed-status family from
 * orderStatus), and the payment lanes must not pull the POS barrel into
 * their module graph. The cash/walk-in classification predicates below are
 * the ONE shared copy used by orderPush and orderStatus alike.
 */

/**
 * POS/KOT states that mean the retry machinery (or a terminal answer) owns the
 * row, so a confirm/accept lane must never re-stamp it `pending_retry`.
 */
const SETTLED_POS_SYNC_STATUSES: ReadonlySet<string> = new Set([
  "processing",
  "synced",
  "reconciliation_required",
  "blocked_configuration",
  "pending_configuration",
  "failed",
  "not_applicable",
]);

/**
 * The guarded queue fields for an order snapshot: both POS status fields set
 * to `pending_retry`, or `{}` when a row already owned by the retry
 * machinery, a reconciliation park, or a recorded POS acceptance must not be
 * dragged back into the queue lane by a duplicate confirm.
 *
 * Field-for-field the original `webhookConfirmPosSyncFields` behaviour
 * (webhookHandler.ts): no overwrite of an acceptance marker
 * (`petpoojaOrderId`/`petpoojaAcceptedNoId`), an ambiguous in-flight POST
 * (`petpoojaAmbiguousProcessing`), or a `processing`/`synced`/
 * `reconciliation_required`/`blocked_configuration`/`pending_configuration`/
 * `failed`/`not_applicable` status, and never of `accepted_unconfirmed`
 * (a RECORDED POS acceptance the relay acked without a usable id — requeueing
 * it would risk a second ticket at the outlet).
 */
export function posSyncQueueFields(freshOrder: any): Record<string, any> {
  if (!freshOrder || typeof freshOrder !== "object") return {};
  if (freshOrder.petpoojaOrderId || freshOrder.petpoojaAcceptedNoId) return {};
  if (freshOrder.petpoojaAmbiguousProcessing === true) return {};
  // W5-R6-F2: BOTH spellings of the POS status decide. `petpoojaStatus` is the
  // canonical field and `petpoojaSyncStatus` its mirror, but legacy/partial rows
  // carry only ONE of them. Reading the canonical field alone judged a row whose
  // only status was `petpoojaSyncStatus: "synced"` (or a park) as a bare row and
  // re-stamped `pending_retry` — dragging an accepted/parked order back into the
  // retry lane, where a replayed push is a duplicate-KOT hazard.
  const statuses: string[] = [];
  for (const raw of [freshOrder.petpoojaStatus, freshOrder.petpoojaSyncStatus]) {
    if (typeof raw === "string" && raw) statuses.push(raw);
  }
  if (statuses.some((status) => SETTLED_POS_SYNC_STATUSES.has(status))) return {};
  // `accepted_unconfirmed` is a RECORDED POS acceptance (the relay acked without
  // a usable id) — `hasRecordedPosAcceptance` treats it as real POS knowledge, so
  // requeueing it here would risk a second ticket at the outlet.
  if (statuses.includes("accepted_unconfirmed")) return {};
  return { petpoojaStatus: "pending_retry", petpoojaSyncStatus: "pending_retry" };
}

/** Backwards-compatible alias: the name the webhook lane has always exported. */
export const webhookConfirmPosSyncFields = posSyncQueueFields;

/**
 * CASH-KOT: is this an order the kitchen must see without any gateway capture?
 *
 * The customer app writes `payment.method: "cod"` for both cash-on-delivery
 * and pay-at-store/counter orders (OrderRepository maps `cash` → `cod`), and
 * legacy/caller payloads may still say `cash` directly. Online methods
 * (online/upi/card/netbanking/wallet) get their KOT from the Razorpay capture
 * webhook, so this gate must stay false for them.
 *
 * NOTE: `payment.method` is client-written, so this predicate is a ROUTING
 * hint, never proof of payment. It must only decide whether a STAFF-accepted
 * order (see `orderPush.isCashKotAcceptTransition`) gets a KOT — never
 * whether an unpaid order is printed at creation.
 */
export function isCashOrPayAtStoreOrder(order: any): boolean {
  const method = String(order?.payment?.method ?? order?.paymentMethod ?? "").toLowerCase();
  return method === "cod" || method === "cash";
}

/**
 * Counter UPI is collected AT TILL ENTRY, so a paid walk-in UPI order needs
 * the same staff-acceptance KOT lane as cash: it never reaches the Razorpay
 * capture webhook. The wire mapping is ALREADY handled by `resolveKotType` —
 * this exact shape (cust_walkin + a real walk-in actor + `paymentStatus:
 * "completed"` + upi/card/razorpay tender) resolves to `payment_type: CARD`
 * with `collect_cash` 0.00. No new payment type or financial change belongs
 * here. A bare `payment.method: "upi"` label is not enough: a pending walk-in
 * still waits for money and prints no ticket.
 */
export function isPaidCounterUpiWalkIn(order: any): boolean {
  if (order?.customerId !== "cust_walkin") return false;
  if (String(order?.paymentStatus ?? "").trim().toLowerCase() !== "completed") return false;
  const tender = String(order?.paymentMethod ?? order?.payment?.method ?? "").trim().toLowerCase();
  if (!["upi", "card", "razorpay"].includes(tender)) return false;
  const actor =
    typeof order?.walkInActorUid === "string" && order.walkInActorUid.trim()
      ? order.walkInActorUid.trim()
      : typeof order?.userId === "string" &&
          order.userId.trim() &&
          order.userId !== "cust_walkin"
        ? order.userId.trim()
        : "";
  return actor !== "";
}
