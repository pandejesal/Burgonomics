import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import {
  assertOrderBranchAccess,
  isBrandAdminClaim,
  type StaffCaller,
} from "../../core/middleware";
import {
  assertKitchenAdmissionPaid,
  isAbandonedUnpaidOnlineOrder,
  isPendingUnsettledWalkInTender,
  isUnpaidCancelSafeToMarkFailed,
  isUnsafeToExpire,
} from "./paymentGate";
import { mintCashDeliveryOtp } from "./deliveryOtp";
import { applyCancelSideEffects } from "./cancelSideEffects";
import { ensureCancelledPaidRefundObligation } from "./cancelRefundObligation";
import { posCancelIntentPatch } from "../petpooja/orderCancel";
import {
  cashCompletionAfterStatementInTx,
  cashCompletionAuditRecord,
  cashCompletionAuditRef,
  cashCompletionFlagPatch,
  cashCompletionPendingCorrectionInTx,
  logCashCompletionAfterStatement,
  type CashCompletionAfterStatement,
  type CashCompletionPendingCorrection,
} from "../settlements/cashCompletion";
import { counterCashCollectedPatch } from "./counterCash.service";
import { cashCollectedPatch } from "./deliveryHandover.service";
import { cashDuePaiseOrNull } from "../settlements/cashEvidence";
import {
  counterUpiCompletionAfterStatementInTx,
  counterUpiCompletionAuditRecord,
  counterUpiCompletionAuditRef,
  counterUpiCompletionFlagPatch,
  counterUpiCompletionPatch,
  counterUpiCompletionPendingCorrectionInTx,
  logCounterUpiCompletionAfterStatement,
  type CounterUpiCompletionAfterStatement,
  type CounterUpiCompletionPendingCorrection,
} from "../settlements/counterUpiCompletion";
import {
  isCashOrPayAtStoreOrder,
  isPaidCounterUpiWalkIn,
  posSyncQueueFields,
} from "../payments/posSyncQueue";

/**
 * Server-side KDS order-status bump. Mirrors the partner
 * PARTNER_TO_DELIVERY table (burgonomics-partner/src/utils/orderContract.ts)
 * so writes keep the Delivery-compatible object form customer tracking
 * resolves. Legacy aliases (placed, ready_for_pickup) normalize to their
 * canonical partner status first.
 *
 * Every bump is branch-checked: cross-branch status flips (including silent
 * cancels via 'cancelled') are 403. Recall (backward moves) between non-terminal
 * states is allowed — the KDS UI owns the workflow — but every bump now runs in
 * a transaction that (a) freezes terminal orders (delivered/cancelled/…) and
 * (b) honours the client's `expectedStatus` precondition, so a stale screen or
 * a delayed second tap can no longer reverse a newer status.
 */

export type BumpStatus =
  | "pending"
  | "accepted"
  | "preparing"
  | "ready"
  | "out_for_delivery"
  | "delivered"
  | "cancelled"
  | "placed"
  | "ready_for_pickup";

const ALIAS_TO_CANONICAL: Record<string, string> = {
  placed: "pending",
  ready_for_pickup: "ready",
};

/**
 * Server-owned cancellation origin written by the unpaid-expiry sweep.
 *
 * F2 (W22-R5): `cancellationReason` is free text a customer (customerCancel) or
 * staff (bumpStatus body) can type, so money eligibility must NEVER read it as
 * proof of a sweep. The sweep stamps this marker in the same cancel
 * transaction; `planLateCaptureRefund` authorizes the expiry auto-refund only on
 * this marker. The field is server-owned in firestore.rules and is never
 * accepted from a request body.
 */
export const EXPIRY_SWEEP_CANCELLATION_ORIGIN = "expiry_sweep";
export const CANCELLATION_ORIGIN_FIELD = "cancellationOrigin";

interface DeliveryStatusMeta {
  code: string;
  label: string;
  kind: "upcoming" | "in_progress" | "completed" | "cancelled" | "failed" | "unknown";
  terminal: boolean;
}

const PARTNER_TO_DELIVERY: Record<string, DeliveryStatusMeta> = {
  pending: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  accepted: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
  preparing: { code: "PREPARING", label: "Preparing your order", kind: "in_progress", terminal: false },
  ready: { code: "READY_FOR_PICKUP", label: "Ready for pickup", kind: "in_progress", terminal: false },
  out_for_delivery: { code: "OUT_FOR_DELIVERY", label: "Out for delivery", kind: "in_progress", terminal: false },
  delivered: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  cancelled: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
};

/**
 * THE canonical "order is fulfilled" family — the only order-level status codes
 * that mean the customer actually received the food.
 *
 * WHY THIS EXISTS: this family used to be hand-copied into every consumer (the
 * rating allowlist, the customer-cancel terminal set, the capture-confirmation
 * lanes, the KOT terminal guard, …). Adding a fulfilled code meant editing every
 * copy, and nothing failed loudly when one was missed — ratings and cancels
 * simply started refusing valid orders. Consumers now DERIVE from this ONE set
 * plus their own explicit extras (`new Set([...COMPLETED_STATUS_CODES, …])`).
 *
 * These are exactly the terminal-completed codes `bumpStatus` can persist:
 *   - DELIVERED  — a delivery order completed (the default `delivered` meta);
 *   - COMPLETED  — a DINE-IN order marked delivered (the `dinein` fork below);
 *   - PICKED_UP  — a TAKEAWAY order marked delivered (the `takeaway` fork).
 * Any NEW fulfilled code must be added HERE (and to the fork that produces it)
 * so ratings, cancels and every capture/KOT lane follow at once.
 *
 * Deliberately NOT in this family: CANCELLED / REFUNDED / FAILED are terminal
 * but nothing was fulfilled, so they must never be rateable and a consumer that
 * asks "was this completed?" must not read them as such.
 */
export const COMPLETED_STATUS_CODE_LIST: readonly string[] = Object.freeze([
  "DELIVERED",
  "COMPLETED",
  "PICKED_UP",
]);

/**
 * Set form for membership tests. `ReadonlySet` is the real guard — the type
 * removes `add`/`delete`. `Object.freeze` only freezes the property descriptors
 * (a Set's internal slots stay writable), so never widen this to `Set<string>`.
 */
export const COMPLETED_STATUS_CODES: ReadonlySet<string> = Object.freeze(
  new Set<string>(COMPLETED_STATUS_CODE_LIST)
);

/**
 * Both spellings of the cancelled end-state. Legacy documents and the US
 * spelling still arrive as `CANCELED`; `bumpStatus` and route transfers already
 * honour it, so payment confirmation/refund lanes must treat the alias as the
 * same cancelled order (never confirmed, always late-capture refunded/parked).
 */
export const CANCELLED_STATUS_CODES: ReadonlySet<string> = Object.freeze(
  new Set<string>(["CANCELLED", "CANCELED"])
);

/**
 * Codes a cash/walk-in order can carry BEFORE a staff member accepts it. The
 * literal PLACED was the only one recognised for the KOT queue stamp and the
 * accept transition, so a legacy PENDING/ORDER_PLACED cash order was accepted
 * with the kitchen blind.
 */
export const PRE_ACCEPTANCE_STATUS_CODES: ReadonlySet<string> = Object.freeze(
  new Set<string>(["PLACED", "ORDER_PLACED", "PENDING"])
);

export function isCancelledOrderStatusCode(code: unknown): boolean {
  return CANCELLED_STATUS_CODES.has(String(code ?? "").trim().toUpperCase());
}

/**
 * Normalizes an `expectedStatus` into the set of Delivery codes that count as
 * THE SAME visible state (G1): the raw value when the caller already speaks
 * canonical Delivery vocabulary (case-insensitively), plus the fulfillment-
 * specific code for that state via the EXISTING partner tables (pending->PLACED,
 * ready->READY_FOR_PICKUP, dinein ready->READY_TO_SERVE, takeaway/dinein
 * delivered->PICKED_UP/COMPLETED). Unknown vocabulary is empty-safe: it only
 * matches if it happens to be the order's literal current code.
 */
function allowedExpectedCodes(expected: string, fulfillment: string): Set<string> {
  const raw = expected.trim();
  if (!raw) return new Set();
  const codes = new Set<string>([raw.toUpperCase()]);
  // Vocabulary tables are lowercase-keyed, normalized before the lookups so
  // "ACCEPTED" still resolves to CONFIRMED and "READY" to the dinein fork.
  const lower = raw.toLowerCase();
  const canonical = ALIAS_TO_CANONICAL[lower] ?? lower;
  const meta: DeliveryStatusMeta | undefined = (PARTNER_TO_DELIVERY as Record<string, DeliveryStatusMeta>)[canonical];
  if (meta) {
    codes.add(meta.code);
    if (canonical === "ready" && fulfillment === "dinein") codes.add("READY_TO_SERVE");
    // delivered forks (PICKED_UP/COMPLETED) are corruption-tolerance only:
    // those states are terminal (terminal guard throws before this compare),
    // so a matching expectation can never be consultable on healthy docs.
  }
  return codes;
}

/**
 * Fulfillment-specific status meta for a canonical bump: dine-in ready serves
 * (READY_TO_SERVE) and completes (COMPLETED), takeaway completes as
 * PICKED_UP, everything else keeps the generic delivery meta.
 */
function resolveStatusMeta(canonical: string, fulfillment: string): DeliveryStatusMeta {
  if (fulfillment === "dinein") {
    if (canonical === "ready") {
      return { code: "READY_TO_SERVE", label: "Ready to serve", kind: "in_progress", terminal: false };
    }
    if (canonical === "delivered") {
      return { code: "COMPLETED", label: "Completed", kind: "completed", terminal: true };
    }
  } else if (fulfillment === "takeaway") {
    if (canonical === "delivered") {
      return { code: "PICKED_UP", label: "Picked up", kind: "completed", terminal: true };
    }
  }
  return { ...PARTNER_TO_DELIVERY[canonical] };
}

export interface BumpOrderStatusParams {
  orderId: string;
  status: BumpStatus;
  /** Status.code the caller's screen currently shows; mismatch → 409 STALE_ORDER_STATUS. */
  expectedStatus?: string;
  cancellationReason?: string;
  timelineEvent?: { title: string; actor?: string; description?: string };
  caller?: StaffCaller;
  /** Staff name for the cancellation audit trail (provider cancel record). */
  staffName?: string;
  /**
   * Server-owned origin of a CANCELLATION. ONLY an internal server path may set
   * it (the unpaid-expiry sweep); no HTTP body is ever forwarded into it.
   * Money eligibility reads this marker instead of the free-text
   * `cancellationReason`, which any customer or staff caller can type
   * (F2, W22-R5).
   */
  cancellationOrigin?: "expiry_sweep";
  /**
   * Expiry-worker guard: inside the cancel transaction, refuse unless the order
   * is STILL the abandoned unpaid online order that was screened. A capture
   * that lands in the same moment writes the payment marker first, this check
   * sees it, and the cancel loses — money and kitchen state stay consistent.
   */
  onlyIfUnpaid?: boolean;
  /**
   * Expiry-worker only: when the unpaid cancel commits, also stamp the order's
   * payment state as `failed` in the SAME transaction. `failed` is the value
   * the customer app already treats as proof that nothing was captured, so a
   * dismissed gateway modal no longer wedges the durable do-not-pay guard.
   *
   * Requires `onlyIfUnpaid` (the caller has already proved, by asking the
   * gateway for every bound order, that no payment exists) and is re-guarded
   * on the transactional snapshot: an identity/reconciliation/authorization
   * marker that landed since the scan keeps the payment state untouched.
   */
  markPaymentFailedOnUnpaidCancel?: boolean;
  /**
   * Expiry-worker acceptance guard, honoured inside the `onlyIfUnpaid`
   * transaction check: called with the FRESH transactional snapshot and
   * returns a reason string when live fulfilment (rider assignment, POS/KOT
   * acceptance, an in-flight booking claim) already owns the order. A
   * non-null reason refuses the cancel with ORDER_ALREADY_ACCEPTED, so an
   * acceptance landing after the caller's pre-cancel re-read — in the window
   * before this transaction commits — still wins. Keeping the predicate with
   * the caller (a callback, not an import) avoids a circular dependency:
   * expireUnpaidOrders already imports bumpOrderStatus.
   */
  acceptanceGuard?: (freshOrder: any) => string | null;
}

/** True when the order presents a live carrier booking (any provider). */
function hasLiveCourierBooking(order: any): boolean {
  // Parked / released / completed legs never prove a rider is on the way,
  // even when a stale binding id was left attached for reconciliation.
  const deliveryStatus = String(order?.deliveryStatus || "");
  if (
    ["rider_cancelled", "needs_review", "cancelled", "delivered", "manual_pending"].includes(
      deliveryStatus
    )
  ) {
    return false;
  }
  const dispatchStatus = String(order?.dispatchStatus || "");
  if (
    ["dispatch_failed", "manual_pending", "needs_reconciliation", "cancelled_by_store"].includes(
      dispatchStatus
    )
  ) {
    return false;
  }
  const active = ["dispatched", "in_transit", "driver_allocated"].includes(deliveryStatus);
  const bound =
    !!order?.dispatchProvider &&
    !!(order?.dispatchOrderId || order?.porterOrderId || order?.borzoOrderId || order?.shadowfaxOrderId);
  // `dispatchStatus: dispatched` + a bound id is the same claim after a promoted
  // callback left deliveryStatus on an earlier sidecar value.
  const settled = order?.dispatchStatus === "dispatched" && !!order?.dispatchOrderId;
  if (!(active || settled) && !bound) return false;
  // A released/staff-cancelled booking no longer owns the order.
  if (order?.dispatchProviderCancel === "manual-required") return false;
  if (order?.needsRebook === true && !active) return false;
  return bound || settled;
}

/** True while an in-house rider owns the order (the /orders/manualDispatch shape). */
function hasInHouseRider(order: any): boolean {
  return (
    order?.dispatchType === "manual_branch_terminal" &&
    ["dispatched", "in_transit", "driver_allocated"].includes(String(order?.deliveryStatus || ""))
  );
}

/**
 * P1-G: a delivery order may only be told OUT_FOR_DELIVERY when a rider actually
 * exists. Without this, a KDS tap showed the customer "on the way" with no
 * courier booked and no in-house rider assigned.
 *
 * A parked order (`needsRebook`, `rider_cancelled`, `dispatch_failed`,
 * `manual_pending`, `needs_review`) is NOT an exemption: the food is not with a
 * rider merely because the previous dispatch died or staff still have to
 * reconcile it. The KDS must not promise delivery until a live courier booking
 * or an in-house rider actually owns the order.
 *
 * Checks the FRESH snapshot inside the transaction, so a concurrent dispatch or
 * in-house assignment that lands between the pre-read and the commit still
 * satisfies it (and a booking released in that window does not).
 */
function assertRiderForOutForDelivery(fresh: any, fulfillment: string, canonical: string): void {
  if (canonical !== "out_for_delivery") return;
  if (fulfillment !== "delivery" && fulfillment !== "deliver") return;
  if (hasLiveCourierBooking(fresh) || hasInHouseRider(fresh)) return;
  throw serviceError(
    "DISPATCH_RIDER_REQUIRED",
    "No rider is assigned to this delivery yet — book a courier (or assign an in-house rider) before marking it out for delivery. The customer would otherwise be told the food is on the way with nobody coming.",
    409,
  );
}

export async function bumpOrderStatus(params: BumpOrderStatusParams) {
  const { orderId, status, cancellationReason, timelineEvent, caller } = params;
  // Attribution comes from the VERIFIED caller only. A body `staffName` used to
  // win, so a branch staffer could cancel an order in the branch owner's (or a
  // brand admin's) name in the POS-cancel intent, the rider-cancel record and
  // the customer-visible timeline.
  const staffNameForCancel = () => {
    const candidate =
      (typeof caller?.email === "string" && caller.email) ||
      (typeof caller?.uid === "string" && caller.uid) ||
      "Branch Staff";
    // A caller-supplied label must never impersonate the server's customer
    // marker (`customer:<uid>`): late-capture eligibility and the POS cancel
    // reason class both read it as proof of who cancelled (F2, W22-R5).
    return /^customer:/i.test(candidate) ? "Branch Staff" : candidate;
  };
  const canonical = ALIAS_TO_CANONICAL[status] ?? status;
  const meta = PARTNER_TO_DELIVERY[canonical];
  if (!meta) {
    throw serviceError("ORDER_STATUS_UNKNOWN", `Unknown order status: ${status}`, 400);
  }

  const orderRef = db.collection("orders").doc(orderId);
  const preSnap = await orderRef.get();
  if (!preSnap.exists) {
    throw serviceError("ORDER_NOT_FOUND", `Order ${orderId} not found`, 404);
  }
  const preOrder = (preSnap.data() || {}) as any;
  if (caller) await assertOrderBranchAccess(caller, preOrder);

  let finalMeta = resolveStatusMeta(canonical, (preOrder.fulfillmentType || preOrder.orderType || preOrder.fulfillment || "delivery").toLowerCase());
  const fulfillment = (preOrder.fulfillmentType || preOrder.orderType || preOrder.fulfillment || "delivery").toLowerCase();

  // OTP-01 (SEC-01): a DELIVERY handover needs customer-possession proof.
  // firestore.rules' directDeliveredBypass() blocks the client write for
  // exactly this reason, and clients can no longer write status at all — so
  // this route became the only path and must carry the same rule. Branch-level
  // callers complete a delivery via POST /orders/verifyDeliveryOtp (or the
  // courier webhook); only a brand-level caller may override, and the route's
  // timeline event is the audit trail. `caller` undefined is a trusted
  // internal/scheduler path, never an HTTP request.
  if (
    (fulfillment === "delivery" || fulfillment === "deliver") &&
    canonical === "delivered" &&
    caller &&
    !isBrandAdminClaim(caller)
  ) {
    throw serviceError(
      "DELIVERY_OTP_REQUIRED",
      "Delivery orders are completed by the customer's handover OTP — use Verify delivery OTP (a brand-level override is required otherwise).",
      409,
    );
  }

  // Fulfilment applicability: an order explicitly fulfilled dine-in or
  // takeaway can never legitimately be "out for delivery". The rider-proof
  // helper returned early for every non-delivery fulfilment, so the bump used
  // to accept it and write a delivery-shaped status onto a table order.
  if (
    canonical === "out_for_delivery" &&
    fulfillment !== "delivery" &&
    fulfillment !== "deliver"
  ) {
    throw serviceError(
      "STATUS_NOT_APPLICABLE",
      `An order fulfilled by ${fulfillment} cannot be marked out for delivery.`,
      409,
    );
  }

  const payload: Record<string, any> = {
    status: finalMeta,
    updatedAt: FieldValue.serverTimestamp(),
  };
  // Narrow: a reason is a CANCELLATION attribute. The previous unconditional
  // write stamped a cancel reason onto a live cooking order (the scheme let
  // cancellationReason ride any bump).
  if (canonical === "cancelled" && cancellationReason) {
    payload.cancellationReason = cancellationReason;
  }
  // F2 (W22-R5): the server-owned expiry marker. Only the internal sweep sets
  // `cancellationOrigin`; it is not in any request schema, so a forged free-text
  // reason cannot mint it. Money eligibility keys on this, never on the reason.
  if (canonical === "cancelled" && params.cancellationOrigin === EXPIRY_SWEEP_CANCELLATION_ORIGIN) {
    payload[CANCELLATION_ORIGIN_FIELD] = EXPIRY_SWEEP_CANCELLATION_ORIGIN;
  }
  if (timelineEvent) {
    payload.timeline = FieldValue.arrayUnion({
      ...timelineEvent,
      // The entry is server-stamped, so its actor must be the verified caller
      // too: a client-chosen actor made a fabricated note look server-authored.
      actor:
        (typeof caller?.email === "string" && caller.email) ||
        (typeof caller?.uid === "string" && caller.uid) ||
        timelineEvent.actor,
      timestamp: new Date().toISOString(),
    });
  }

  // Optimistic-concurrency + terminal guard, enforced inside a transaction so
  // two staff racing on the same order cannot both win (last-write-wins used to
  // let a delayed second tap silently reverse a newer state).
  const expectedRaw = params.expectedStatus;
  const expected = expectedRaw?.trim();
  if (expectedRaw !== undefined && !expected) {
    // An empty precondition is a client bug: refusing is honest, silently
    // dropping the stale-screen guard is not.
    throw serviceError("STALE_ORDER_STATUS", "Order: expectedStatus was empty", 400);
  }
  let statementFlag: CashCompletionAfterStatement | null = null;
  let counterUpiStatementFlag: CounterUpiCompletionAfterStatement | null = null;
  let cashPending: CashCompletionPendingCorrection | null = null;
  let counterUpiPending: CounterUpiCompletionPendingCorrection | null = null;
  await db.runTransaction(async (tx) => {
    // A retried attempt must not inherit stamp flags/audits from the last.
    statementFlag = null;
    counterUpiStatementFlag = null;
    cashPending = null;
    counterUpiPending = null;
    const live = await tx.get(orderRef);
    if (!live.exists) {
      throw serviceError("ORDER_NOT_FOUND", `Order ${orderId} not found`, 404);
    }
    const freshOrder = (live.data() || {}) as any;
    // Re-AUTHORIZE against the transactional snapshot (stress sweep
    // 2026-10-24, S2): the pre-read above may be stale — an order re-linked
    // to another branch or a claim revoked between read and commit must not
    // let the caller write order state they no longer own. Mirrors the
    // fresh-snapshot authorization in manualBranchDispatch.
    if (caller) await assertOrderBranchAccess(caller, freshOrder);
    const current = freshOrder.status || {};
    // A terminal order (delivered/cancelled/completed/picked up) is frozen:
    // stale taps must never regress it, and a delivered order is not
    // cancellable from a KDS screen. Legacy docs in this datastore store a
    // bare string status (see customerCancel/orderRating), so the flag check
    // alone let a plain "DELIVERED" be bumped back into a live state.
    const rawStatusCode =
      typeof freshOrder.status === "string" ? String(freshOrder.status) : "";
    const currentCode = String(current.code || rawStatusCode || "").toUpperCase();
    const currentKind = String(current.kind || "").toLowerCase();
    const terminalStatus =
      current.terminal === true ||
      freshOrder.terminal === true ||
      ["COMPLETED", "DELIVERED", "CANCELLED", "CANCELED", "PICKED_UP", "REFUNDED", "FAILED"].includes(
        currentCode,
      ) ||
      ["completed", "cancelled", "failed"].includes(currentKind);
    if (terminalStatus) {
      throw serviceError(
        "ORDER_STATUS_CONFLICT",
        `Order ${orderId} is already ${current.code || currentCode || "closed"}; status can no longer be changed`,
        409,
      );
    }
    // The client told us which state its screen was showing. If the stored
    // state has moved on (another staff member acted, a webhook landed), this
    // bump is stale and must not be applied.
    // G1: the Partner app sends ITS vocabulary (pending/accepted/ready//...) in
    // expectedStatus; the server stores uppercase Delivery codes like
    // READY_TO_SERVE/PICKED_UP, so the raw compare rejected nearly every
    // accompanied bump. Compare through the canonical vocabulary tables.
    // Legacy docs store status as a bare string, so `current.code` is empty
    // there; `currentCode` already folds in that raw code (see its derivation
    // above), and comparing only `current.code` made every such order
    // permanently STALE — unbumpable and uncancellable from staff screens.
    if (expected && !allowedExpectedCodes(expected, fulfillment).has(currentCode)) {
      throw serviceError(
        "STALE_ORDER_STATUS",
        `Order ${orderId} moved to ${currentCode || "unknown"} since the screen loaded; refresh before acting`,
        409,
      );
    }
    // CUS-16 / F04: an order becomes kitchen-eligible only once a server
    // capture wrote `paymentChannel: "razorpay"`. PLACED (a no-op re-bump) and
    // cancelled are always allowed. F04: the gate is NOT "is this literally
    // 'online'" — an ordinary customer order whose pending method is upi/card/
    // wallet/netbanking, or missing/garbage, needs the marker too; only the
    // explicit cash/COD exemption and the walk-in counter stream are excluded.
    // Pending walk-in UPI is still refused because it has no verified settlement
    // (one shared predicate, so dispatch booking enforces the same shape).
    if (canonical !== "pending" && canonical !== "cancelled") {
      if (isPendingUnsettledWalkInTender(freshOrder)) {
        throw serviceError("ORDER_NOT_PAID", "Walk-in UPI payment is pending; settlement is unavailable", 409);
      }
      assertKitchenAdmissionPaid(freshOrder);
    }
    // P1-G: never promise a delivery nobody is making.
    assertRiderForOutForDelivery(freshOrder, fulfillment, canonical);
    // F6 (integration-truth 2026-11-20, cycle 3): a COD delivery must reach the
    // door with a hand-over code, exactly like a paid one. The paid lane mints
    // its code from the gateway capture; cash has no capture, so the SAME
    // confirmation write mints it from the server-owned cash marker instead.
    // Cash takeaway/walk-in and client-typed "cod" docs are returned as
    // `undefined` by `mintCashDeliveryOtp`, so this can never mint for them.
    // A pre-fix COD delivery that was confirmed before this change is backfilled
    // on its next kitchen move, and an existing/consumed code is never replaced.
    // The stamp lanes below gate (and write `status`) on the terminal meta,
    // so it must come from THIS snapshot — the pre-transaction meta was
    // derived from an earlier read and a fulfillment correction landing
    // between that read and this commit would otherwise write DELIVERED,
    // skip the counter cash/UPI stamp entirely, or stamp counter cash
    // through the COD lane without its counter_handover evidence.
    const freshFulfillment = String(
      freshOrder.fulfillmentType || freshOrder.orderType || freshOrder.fulfillment || "delivery"
    ).toLowerCase();
    finalMeta = resolveStatusMeta(canonical, freshFulfillment);
    const writePayload: Record<string, any> = { ...payload, status: finalMeta };
    if (canonical !== "pending" && canonical !== "cancelled" && canonical !== "delivered") {
      const mintedOtp = mintCashDeliveryOtp(freshOrder, orderRef.id);
      if (mintedOtp) {
        writePayload.deliveryOtpHash = mintedOtp.deliveryOtpHash;
        writePayload.deliveryOtpVersion = mintedOtp.deliveryOtpVersion;
      }
    }
    // KOT DURABILITY — the accept intent is durable in THIS transaction.
    // The cash/walk-in KOT used to exist only as the post-commit status
    // trigger's inline push (`pushKotForCashOrderOnAccept`): a disabled
    // bridge (thrown before any write), a crash, or a failed push-claim left
    // an accepted order with no `petpoojaStatus` the retry worker could see.
    // This is the same transition `orderPush.isCashKotAcceptTransition`
    // gates on — first departure from PLACED into a live, non-cancelled
    // status for a cash/pay-at-store or paid counter-UPI walk-in order —
    // expressed with the meta this transaction already resolved (the
    // `pending` bump IS the PLACED meta; terminal metas carry `terminal`).
    // `isCashOrPayAtStoreOrder`/`isPaidCounterUpiWalkIn` are the shared
    // predicates from `payments/posSyncQueue` (the one copy orderPush also
    // uses; importing orderPush here would cycle). The helper returns `{}`
    // for a row acceptance/park/processing state already owns, and the
    // inline trigger push still dedupes on its claim/acceptance markers, so
    // stamping here can never print a second ticket. A walk-in therefore
    // queues ONLY at staff acceptance — never at creation.
    // PRE-ACCEPTANCE family, not the literal PLACED: `customerCancel` and the
    // unpaid-order expiry both treat PENDING/ORDER_PLACED as the same pre-
    // acceptance state, and a legacy cash order stored that way was accepted
    // with the kitchen blind (no queue stamp, no retry row).
    if (
      PRE_ACCEPTANCE_STATUS_CODES.has(currentCode) &&
      canonical !== "pending" &&
      canonical !== "cancelled" &&
      finalMeta.terminal !== true &&
      (isCashOrPayAtStoreOrder(freshOrder) || isPaidCounterUpiWalkIn(freshOrder))
    ) {
      Object.assign(writePayload, posSyncQueueFields(freshOrder));
    }
    if (params.onlyIfUnpaid) {
      // P1-C layer 1: the doc was re-read INSIDE this transaction, so this is
      // the freshest truth there is. Refuse on any capture, authorization, or
      // live verify marker — not merely on the old "still looks abandoned"
      // shape — so a payment that started after the gateway check wins.
      if (isUnsafeToExpire(freshOrder)) {
        throw serviceError(
          "ORDER_NOT_PAID",
          `Order ${orderId} has payment activity in flight or recorded; refusing to cancel it`,
          409,
        );
      }
      if (!isAbandonedUnpaidOnlineOrder(freshOrder)) {
        throw serviceError(
          "ORDER_NOT_PAID",
          `Order ${orderId} is no longer an abandoned unpaid order; refusing to cancel it`,
          409,
        );
      }
      // P2: re-evaluate the caller's rider/KOT acceptance signals on THIS
      // fresh snapshot, not only on the caller's earlier re-read. An
      // acceptance landing between that read and this commit must refuse the
      // cancel here, where the transaction makes it atomic.
      const acceptanceReason = params.acceptanceGuard?.(freshOrder);
      if (acceptanceReason) {
        throw serviceError(
          "ORDER_ALREADY_ACCEPTED",
          `Order ${orderId} already has live rider/kitchen acceptance (${acceptanceReason}); refusing to cancel it`,
          409,
        );
      }
    }
    if (canonical === "cancelled") {
      // Expiry-worker only: the sweep proved (gateway check over every bound
      // order) that nothing was paid before asking for this cancel. Stamp the
      // payment state as failed in this SAME write so the customer app can
      // release its durable do-not-pay guard instead of blocking forever.
      // Re-guarded on the transactional snapshot: a capture, authorization,
      // refund, payment identity or reconciliation marker that landed since
      // the scan keeps the payment state exactly as it is (the order may
      // still cancel; its money stays for the late-capture/reconciliation
      // lanes).
      if (params.markPaymentFailedOnUnpaidCancel && params.onlyIfUnpaid) {
        if (isUnpaidCancelSafeToMarkFailed(freshOrder)) {
          const freshPayment =
            freshOrder.payment &&
            typeof freshOrder.payment === "object" &&
            !Array.isArray(freshOrder.payment)
              ? freshOrder.payment
              : {};
          const failedAtMs = Date.now();
          // Keep BOTH storage shapes in lockstep (the app reads the nested
          // map; other readers use the top-level field), never dropping the
          // fields the draft already carries (method/label/gateway order id).
          writePayload.payment = {
            ...freshPayment,
            status: "failed",
            failedAtMs,
            failureReason: "payment_not_completed",
          };
          writePayload.paymentStatus = "failed";
        }
      }
      // r2 P1: persist the POS-cancel intent WITH the status transition. A crash
      // before the post-commit side-effect funnel still leaves a durable,
      // server-owned obligation the 5-minute worker can claim.
      Object.assign(
        writePayload,
        posCancelIntentPatch("order_cancelled", staffNameForCancel(), Date.now())
      );
    }
    // counter-cash-c9: the counter handover IS the payment event. Written in
    // this SAME transaction as the terminal status, from the server bill. The
    // patch also moves the settlement month key to this completion instant.
    if (finalMeta.terminal === true && canonical === "delivered" && (finalMeta.code === "PICKED_UP" || finalMeta.code === "COMPLETED")) {
      const completedAtMs = Date.now();
      const cashPatch = counterCashCollectedPatch(
        freshOrder, caller, finalMeta.code as "PICKED_UP" | "COMPLETED", completedAtMs
      );
      // Counter-UPI money was already collected at till entry. Its terminal
      // hand-over only records WHEN the sale became countable; never move the
      // entry-month `settlementEffectiveAtMs` and never write a cash stamp.
      const counterUpiPatch = counterUpiCompletionPatch(freshOrder, completedAtMs);
      // Firestore rejects reads after writes in a transaction, so BOTH
      // statement checks (reads) run before ANY audit/order write below:
      // a statement already generated for the relevant month is flagged,
      // never rewritten (even if paid).
      if (cashPatch) {
        try {
          statementFlag = await cashCompletionAfterStatementInTx(tx, freshOrder, completedAtMs, orderRef.id);
        } catch (err: any) {
          console.error(`[Settlements] Statement check failed for counter hand-over ${orderId}:`, err?.message || err);
        }
        try {
          cashPending = await cashCompletionPendingCorrectionInTx(tx, freshOrder, completedAtMs, orderRef.id);
        } catch (err: any) {
          console.error(`[Settlements] Pending-correction check failed for counter hand-over ${orderId}:`, err?.message || err);
        }
      }
      if (counterUpiPatch) {
        try {
          counterUpiStatementFlag = await counterUpiCompletionAfterStatementInTx(tx, freshOrder, completedAtMs, orderRef.id);
        } catch (err: any) {
          console.error(`[Settlements] Statement check failed for counter-UPI hand-over ${orderId}:`, err?.message || err);
        }
        try {
          counterUpiPending = await counterUpiCompletionPendingCorrectionInTx(tx, freshOrder, completedAtMs, orderRef.id);
        } catch (err: any) {
          console.error(`[Settlements] Pending-correction check failed for counter-UPI hand-over ${orderId}:`, err?.message || err);
        }
      }
      // All transactional reads are done; only now queue writes.
      if (cashPatch) {
        Object.assign(writePayload, cashPatch);
        if (statementFlag) {
          Object.assign(writePayload, cashCompletionFlagPatch(statementFlag));
          tx.set(cashCompletionAuditRef(statementFlag), cashCompletionAuditRecord(statementFlag));
        }
        if (cashPending) tx.set(cashPending.ref, cashPending.data, { merge: true });
      }
      if (counterUpiPatch) {
        Object.assign(writePayload, counterUpiPatch);
        if (counterUpiStatementFlag) {
          Object.assign(writePayload, counterUpiCompletionFlagPatch(counterUpiStatementFlag));
          tx.set(counterUpiCompletionAuditRef(counterUpiStatementFlag), counterUpiCompletionAuditRecord(counterUpiStatementFlag));
        }
        if (counterUpiPending) tx.set(counterUpiPending.ref, counterUpiPending.data, { merge: true });
      }
    }
    // Terminal sidecar: every other completion writer (customer-OTP handover,
    // Porter/Shadowfax webhooks) stamps deliveryStatus/deliveredAt, and the
    // carrier fences read the SIDECAR, not the canonical status. Omitting them
    // left a brand-overridden delivery looking "live" to the dispatch pollers
    // and let a late STARTED_DELIVERY resurrect a terminal order.
    if (finalMeta.code === "DELIVERED" && canonical === "delivered") {
      Object.assign(writePayload, {
        deliveryStatus: "delivered",
        deliveredAt: FieldValue.serverTimestamp(),
        deliveryVerifiedBy: "brand_override",
        delivery: {
          ...(freshOrder.delivery && typeof freshOrder.delivery === "object" ? freshOrder.delivery : {}),
          status: "delivered",
          deliveredAt: FieldValue.serverTimestamp(),
        },
      });
    }
    // Brand-admin DELIVERED override on a COD delivery: branch callers are
    // rejected above (DELIVERY_OTP_REQUIRED), so reaching DELIVERED here is
    // the override/trusted-internal lane — and it bypassed the cash
    // hand-over stamp entirely (only PICKED_UP/COMPLETED ran it), leaving
    // collected cash unrecorded and the settlement month at placement.
    // Run the same COD completion verifyDeliveryOtp runs, in THIS
    // transaction, before the DELIVERED write.
    if (finalMeta.code === "DELIVERED" && canonical === "delivered" && freshOrder.paymentChannel === "cash") {
      const completedAtMs = Date.now();
      const stampedDue =
        typeof freshOrder.cashDuePaise === "number" ? freshOrder.cashDuePaise : NaN;
      const due = Number.isSafeInteger(stampedDue) && stampedDue >= 0 ? stampedDue : cashDuePaiseOrNull(freshOrder);
      const deliveryCashPatch = due === null ? {} : cashCollectedPatch({ ...freshOrder, cashDuePaise: due }, completedAtMs);
      if (Object.keys(deliveryCashPatch).length > 0) {
        try {
          statementFlag = await cashCompletionAfterStatementInTx(tx, freshOrder, completedAtMs, orderRef.id);
        } catch (err: any) {
          console.error(`[Settlements] Statement check failed for COD hand-over ${orderId}:`, err?.message || err);
        }
        try {
          cashPending = await cashCompletionPendingCorrectionInTx(tx, freshOrder, completedAtMs, orderRef.id);
        } catch (err: any) {
          console.error(`[Settlements] Pending-correction check failed for COD hand-over ${orderId}:`, err?.message || err);
        }
        Object.assign(writePayload, deliveryCashPatch);
        if (statementFlag) {
          Object.assign(writePayload, cashCompletionFlagPatch(statementFlag));
          tx.set(cashCompletionAuditRef(statementFlag), cashCompletionAuditRecord(statementFlag));
        }
        if (cashPending) tx.set(cashPending.ref, cashPending.data, { merge: true });
      }
    }
    tx.update(orderRef, writePayload);
  });

  // Shadowfax dispatch-ready (docs: "Notify Shadowfax when the shipment is
  // ready for pickup so the rider can collect it"). STRICTLY post-commit: the
  // kitchen's bump is already durable, so this can never fail the transition —
  // a provider fault is recorded on the order and resent by the 5-minute
  // reconciler with the SAME timestamp. Shadowfax bookings only.
  if (canonical === "ready") {
    try {
      const { signalShadowfaxDispatchReady } = await import("../dispatch/shadowfax.reconcile");
      const fresh = await orderRef.get();
      const live = fresh.exists ? ((fresh.data() || {}) as any) : {};
      await signalShadowfaxDispatchReady(orderId, { ...live });
    } catch (err: any) {
      // Belt-and-braces: signalShadowfaxDispatchReady does not throw, but a
      // failed import or read must not surface as a kitchen error either.
      console.warn(
        `[OrderStatus] Shadowfax dispatch-ready skipped for order ${orderId}:`,
        err?.message || err
      );
    }
  }

  // PAY-03 / P1-E: the cancellation's obligations (a durable rider-cancel
  // intent recorded before the wire call + the idempotent Grill-Coins restore)
  // live in ONE shared helper so the staff path and the customer path (F24,
  // customerCancel.ts) cannot diverge. Still strictly post-commit and never
  // rethrown: the kitchen cancel must succeed even when the provider is down.
  if (canonical === "cancelled") {
    // A paid cancellation owes a human refund review. This must not depend on
    // the notifications trigger being deployed/live: the customer path already
    // queues inline (customerCancel.ts), and the staff path does the same here.
    // The deterministic row id + transactional read-before-write make a later
    // trigger event converge on ONE row and never overwrite a human decision.
    // Run BEFORE the side-effect funnel: even a provider/POS fault there must
    // not drop an obligation for money already held.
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
        `[OrderStatus] refund obligation failed for ${orderId}:`,
        err?.message || err
      );
    }
    await applyCancelSideEffects({
      orderId,
      requestedBy: staffNameForCancel(),
      reason: "order_cancelled",
    });
  }

  if (statementFlag) logCashCompletionAfterStatement(statementFlag);
  if (counterUpiStatementFlag) logCounterUpiCompletionAfterStatement(counterUpiStatementFlag);

  if (canonical === "delivered" || canonical === "out_for_delivery") {
    try {
      const { flushPetpoojaRiderStatusPush } = await import("../petpooja/riderStatusUpdate");
      await flushPetpoojaRiderStatusPush(orderId).catch(() => undefined);
    } catch {
      // Best-effort post-commit push; never fail kitchen/admin status bump.
    }
  }

  // Return the meta we actually WROTE (fulfillment-specific), not the generic
  // delivery meta - the KDS response is a state artifact and dinein/takeaway
  // bumps must not claim DELIVERED/READY_FOR_PICKUP the doc does not carry.
  return { orderId, status: finalMeta };
}
