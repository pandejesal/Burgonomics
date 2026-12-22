import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { applyCancelSideEffects } from "./cancelSideEffects";
import { ensureCancelledPaidRefundObligation } from "./cancelRefundObligation";
import { COMPLETED_STATUS_CODES } from "./orderStatus";
import { isOrderOwnedByCanonicalUid } from "./orderOwnership";
import { pendingCancelBlocking } from "../dispatch/dispatch.cancelPending";
import { posCancelIntentPatch } from "../petpooja/orderCancel";

/**
 * F24 — the server-owned CUSTOMER cancellation path.
 *
 * Why this exists: the Customer app used to write
 * `{status:{code:'CANCELLED'}, completedAt}` straight to `orders/{id}` (the
 * rules arm admitted it). That write performed NONE of the cancellation's
 * obligations — no durable rider-cancel intent and no redeemed-coins restore —
 * because those lived only in the staff transition. The staff route cannot be
 * reused: it is `requireRole(brand/branch)`-gated and branch-scoped.
 *
 * Owner product decision (18 Nov 2026): a customer may cancel while the order
 * is "being prepared or earlier" — non-terminal and no later than PREPARING —
 * and only BEFORE a rider is assigned. Once a rider is assigned, or the order
 * is ready / picked up / out for delivery, the cancel is refused (409). A
 * courier BOOKING without an assigned rider stays cancellable, and the shared
 * side-effect helper records the durable provider-cancel intent for it.
 *
 * Design rules enforced here:
 *   - ownership and cancellability are re-checked on the FRESH document INSIDE
 *     the status transaction (the pre-read is only a fast 404);
 *   - the write is one atomic status update, so a concurrent staff tick or a
 *     second device serializes instead of double-cancelling;
 *   - a retry converges: `alreadyCancelled` short-circuits the write and
 *     re-runs only the idempotent side effects;
 *   - side effects run strictly post-commit and never fail the cancel.
 */

/**
 * Rank of the statuses an order passes through, used to express the owner's
 * "preparing or earlier" window without listing every legacy alias as a special
 * case. Anything absent is NOT cancellable (fail closed).
 */
const STATUS_RANK: Record<string, number> = {
  PLACED: 0,
  ORDER_PLACED: 0,
  PENDING: 0,
  CONFIRMED: 1,
  ACCEPTED: 1,
  PREPARING: 2,
  READY: 3,
  READY_FOR_PICKUP: 3,
  PICKED_UP: 4,
  OUT_FOR_DELIVERY: 5,
};

/** The highest rank a customer may still cancel: PREPARING. */
const CUSTOMER_CANCEL_MAX_RANK = 2;

/**
 * Order-level codes that are CLOSED: the ONE canonical fulfilled family plus the
 * cancellation-end states only this path must also refuse. Derived, never
 * re-listed, so a new fulfilled code cannot leave a delivered/taken order
 * looking cancellable here.
 */
export function deriveTerminalCodes(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): readonly string[] {
  return [...completedCodes, "CANCELLED", "REFUNDED", "FAILED"];
}

export const TERMINAL_CODES: readonly string[] = Object.freeze(deriveTerminalCodes());

/**
 * Delivery legs that mean a rider is already committed to the order, and are
 * therefore identity-INDEPENDENT: `driver_allocated` means the provider picked
 * a driver, `rider_assigned` that the driver was pushed to us, `in_transit` that
 * the parcel is moving. `dispatched` is NOT in this list on purpose: the
 * booking write sets that leg on a freshly ACCEPTED booking, often before any
 * rider exists (A8-6), so it only counts when rider identity proves it.
 */
const RIDER_ASSIGNED_LEGS = ["driver_allocated", "rider_assigned", "in_transit"];

/**
 * Per-order dispatch claim lease, mirrored from `dispatch.router`
 * (`DISPATCH_CLAIM_TTL_MS`). A FRESH claim means a provider POST may be in
 * flight; an EXPIRED one means the attempt crashed and the booking-side fence
 * owns that outcome.
 */
const DISPATCH_CLAIM_TTL_MS = 10 * 60 * 1000;

function claimFreshMs(claimedAt: any): number {
  if (typeof claimedAt === "number" && Number.isFinite(claimedAt)) return claimedAt;
  return claimedAt && typeof claimedAt.toMillis === "function" ? claimedAt.toMillis() : 0;
}

/**
 * A8-1 fence: true while a booking for this order may still be happening.
 * `claimDispatch` sets `dispatchStatus: "dispatch_pending"` and only THEN POSTs
 * the provider — through that window there is no rider identity and
 * `deliveryStatus` still reads the pre-booking value, so every other guard
 * passes and the cancel would commit under a live booking. Both claim lanes are
 * covered (the generic walk and Porter's own direct-tap lease).
 */
function bookingInProgress(order: any): boolean {
  const generic =
    order?.dispatchStatus === "dispatch_pending" &&
    Date.now() - claimFreshMs(order?.dispatchClaimedAt) < DISPATCH_CLAIM_TTL_MS;
  const porter =
    order?.porterDispatchStatus === "dispatch_pending" &&
    Date.now() - claimFreshMs(order?.porterDispatchClaimedAt) < DISPATCH_CLAIM_TTL_MS;
  if (generic || porter) return true;
  // A parked ambiguous create (needs_reconciliation) or a still-pending
  // correlation row means a remote rider MAY already exist even though the
  // binding ids were cleared. A customer cancel here would commit underneath
  // that uncertainty (and the cancel side effects would skip the provider
  // cancel as "no_live_booking"). Refuse until staff reconcile.
  if (
    order?.dispatchStatus === "needs_reconciliation" ||
    order?.porterDispatchStatus === "needs_reconciliation"
  ) {
    return true;
  }
  const pendingCorrelation = order?.dispatchPendingCorrelation;
  if (pendingCorrelation !== null && pendingCorrelation !== undefined) return true;
  // An unconfirmed provider cancellation (or an in-flight Shadowfax cancel
  // guard) still owns the order: the remote rider may be live.
  if (pendingCancelBlocking(order)) return true;
  const cancelGuard = order?.dispatchCancelPending;
  if (cancelGuard !== null && cancelGuard !== undefined) return true;
  return false;
}

/** Legacy docs may store `status` as a plain string; new docs store a map. */
function statusCodeOf(order: any): string {
  const raw =
    typeof order?.status === "object" && order?.status !== null ? order.status.code : order?.status;
  return String(raw ?? "")
    .trim()
    .toUpperCase();
}

function isTerminalOrder(order: any): boolean {
  if (typeof order?.status === "object" && order?.status?.terminal === true) return true;
  return TERMINAL_CODES.includes(statusCodeOf(order));
}

/**
 * True when a rider already owns the delivery leg. Rider identity is the
 * definitive signal (the provider assigns it); a moving delivery status is the
 * belt-and-braces equivalent for a booking whose rider patch has not landed.
 *
 * A8-6: a bare `dispatched` leg is a successful BOOKING, not an assignment —
 * the booking write sets it before any rider exists. Requiring identity there
 * is what keeps a rider-less booking cancellable, exactly as the owner decision
 * says, instead of refusing the customer with "a delivery partner is assigned".
 */
function hasAssignedRider(order: any): boolean {
  const hasRiderIdentity =
    Boolean(String(order?.riderName ?? "").trim()) || Boolean(String(order?.riderPhone ?? "").trim());
  if (hasRiderIdentity) return true;
  if (RIDER_ASSIGNED_LEGS.includes(String(order?.deliveryStatus ?? "").toLowerCase())) return true;
  return false;
}

export interface CustomerCancelInput {
  orderId: string;
  /** The ID-token uid. NEVER a body-supplied identity. */
  uid: string;
  reason?: string;
}

export interface CustomerCancelResult {
  orderId: string;
  status: { code: string; label: string; kind: string; terminal: boolean };
  /** True when the order was already CANCELLED and only side effects re-ran. */
  alreadyCancelled: boolean;
}

const CANCELLED_STATUS = {
  code: "CANCELLED",
  label: "Cancelled",
  kind: "cancelled",
  terminal: true,
};

export async function cancelOrderAsCustomer(
  input: CustomerCancelInput
): Promise<CustomerCancelResult> {
  const orderId = String(input.orderId || "").trim();
  const uid = String(input.uid || "").trim();
  if (!orderId) {
    throw serviceError("ORDER_ID_REQUIRED", "orderId is required", 400);
  }
  if (!uid) {
    throw serviceError("UNAUTHORIZED", "Authentication required", 401);
  }

  const orderRef = db.collection("orders").doc(orderId);
  // Fast 404 only. Every security decision below is re-made on the FRESH
  // transactional snapshot, so a stale pre-read cannot authorize a write.
  const preSnap = await orderRef.get();
  if (!preSnap.exists) {
    throw serviceError("ORDER_NOT_FOUND", `Order ${orderId} not found`, 404);
  }

  const alreadyCancelled = await db.runTransaction(async (tx) => {
    const live = await tx.get(orderRef);
    if (!live.exists) {
      throw serviceError("ORDER_NOT_FOUND", `Order ${orderId} not found`, 404);
    }
    const fresh = (live.data() || {}) as any;

    // 1. Ownership on the FRESH doc (the pre-read may be stale). The canonical
    // resolver is the one ownership rule: `customerId` owns, `userId` is only a
    // legacy fallback when `customerId` is absent, and a disagreeing alias is
    // never ownership (the OR this replaced let a stale alias act).
    const owned = isOrderOwnedByCanonicalUid(fresh, uid);
    if (!owned) {
      throw serviceError(
        "ORDER_NOT_OWNED",
        "This order does not belong to the signed-in account.",
        403
      );
    }

    // 2. Terminal handling: a cancellation RETRY converges (idempotent); any
    // other closed order is a refusal.
    if (isTerminalOrder(fresh)) {
      if (statusCodeOf(fresh) === "CANCELLED") return true;
      throw serviceError(
        "ORDER_NOT_CANCELLABLE",
        "This order is already closed and cannot be cancelled.",
        409
      );
    }

    // 3. Owner window: non-terminal and no later than PREPARING.
    const code = statusCodeOf(fresh);
    const rank = STATUS_RANK[code];
    if (typeof rank !== "number" || rank > CUSTOMER_CANCEL_MAX_RANK) {
      throw serviceError(
        "ORDER_NOT_CANCELLABLE",
        "The store has already moved past preparation — please contact the store to cancel this order.",
        409
      );
    }

    // 4. A8-1 fence: a provider booking may be IN FLIGHT right now. During the
    // claim→POST window there is no rider identity and `deliveryStatus` is still
    // the pre-booking value, so the guards below would all pass and the cancel
    // would commit under a live booking. Refuse briefly; the booking (or the
    // booking-side fence, which voids a booking that lands on a cancelled order)
    // resolves it within seconds.
    if (bookingInProgress(fresh)) {
      throw serviceError(
        "DISPATCH_BOOKING_IN_PROGRESS",
        "A delivery partner booking for this order is still being confirmed — please retry the cancellation in a few seconds or contact the store to cancel.",
        409
      );
    }

    // 5. The rider guard: a live rider is cancelled by staff/dispatch, never by
    // the customer's one-tap app cancel. A BOOKING with no assigned rider is
    // still cancellable and gets the durable provider intent post-commit.
    if (hasAssignedRider(fresh)) {
      throw serviceError(
        "ORDER_NOT_CANCELLABLE",
        "A delivery partner is already assigned — please contact the store to cancel this order.",
        409
      );
    }

    const payload: Record<string, any> = {
      status: CANCELLED_STATUS,
      completedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      // The status this cancel moved AWAY from, recorded server-side in the
      // same transaction. Money needs it: a capture that lands after the
      // cancel can only be auto-refunded when the order was at or before
      // CONFIRMED (the kitchen never accepted a ticket) — see
      // `planLateCaptureRefund`. Without this stamp that fact is unrecoverable
      // once `status` reads CANCELLED.
      cancelledFromStatus: code,
    };
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (reason) payload.cancellationReason = reason.slice(0, 500);
    // r2 P1: the durable POS-cancel intent lives in THIS transaction, not in a
    // best-effort post-commit hop. A crash before the first claim cannot strand
    // a cancelled order with a live kitchen ticket.
    Object.assign(
      payload,
      posCancelIntentPatch("order_cancelled", `customer:${uid}`, Date.now())
    );
    tx.update(orderRef as any, payload);
    return false;
  });

  // A PAID order cancelled here MUST leave a refund obligation, and that
  // guarantee belongs to THIS flow — not only to a Firestore trigger that may be
  // deployed later than this code or may lose its event. The queue write is
  // idempotent (deterministic `refund_cancel_<order>` row, transactional
  // read-before-write), so running it here and again from the status trigger
  // converges on one row and one alert. It never throws: the cancel is already
  // durable.
  try {
    const afterSnap = await orderRef.get();
    if (afterSnap.exists) {
      await ensureCancelledPaidRefundObligation({
        orderId,
        after: afterSnap.data() || {},
      });
    }
  } catch (err: any) {
    console.warn(
      `[CustomerCancel] refund obligation failed for ${orderId}:`,
      err?.message || err
    );
  }

  // Post-commit, non-throwing, idempotent (retries converge on one intent and
  // one coin restore ledger row). `applyCancelSideEffects` is contracted never
  // to throw; the extra guard keeps that promise even if a future helper edit
  // regresses, because the status write is already durable.
  try {
    await applyCancelSideEffects({
      orderId,
      requestedBy: `customer:${uid}`,
      reason: "order_cancelled",
    });
  } catch (err: any) {
    console.warn(
      `[CustomerCancel] cancellation side effects failed for ${orderId}:`,
      err?.message || err
    );
  }

  return { orderId, status: CANCELLED_STATUS, alreadyCancelled };
}
