import { serviceError } from "../../core/errors";

/**
 * CUS-16 payment gates for order progression.
 *
 * An online customer order is created BEFORE Razorpay opens, with
 * `payment.method: "online"`, `payment.status: "pending"` and no server marker.
 * Only a confirmed capture writes `paymentChannel: "razorpay"` (verify and the
 * `payment.captured` webhook, both server-only). Until that marker exists the
 * money is not ours, so the kitchen must not start and a courier must not be
 * booked. Cash, COD and walk-in counter orders are a different stream and are
 * never gated here.
 */
export function paymentMethodOf(order: any): string {
  const method = order?.payment?.method ?? order?.paymentMethod ?? order?.orderPaymentMethod;
  return typeof method === "string" ? method.trim().toLowerCase() : "";
}

export function isOnlineCustomerOrder(order: any): boolean {
  return paymentMethodOf(order) === "online";
}

/** The server-only proof that a gateway capture confirmed this order. */
export function hasServerPaymentChannel(order: any): boolean {
  return order?.paymentChannel === "razorpay";
}

/**
 * The ONE "server-confirmed payment" predicate shared by the kitchen gate
 * and the dispatch gate, so the two lanes can never diverge again (they
 * did: dispatch admitted legacy captures via `hasCapturedPayment` while
 * the kitchen refused everything without `paymentChannel`, leaving a
 * legitimately paid legacy order bookable-but-not-cookable — and the
 * partner app's channel check read the same legacy shape as unpaid).
 *
 * Proof is EITHER the server-owned `paymentChannel: "razorpay"` marker OR
 * legacy capture evidence (`hasCapturedPayment`: a completed/captured/paid
 * status on the nested `payment.status` or the dotted `payment.status`
 * spelling, or a positive captured amount on any spelling) recorded
 * before the channel marker existed. Those fields are server-owned after
 * create in firestore.rules (nested payment.capturedAmountPaise frozen by
 * orderReceiptEvidenceServerOwned, nested payment.status pending-only at
 * create), so a persisted legacy capture is server-attested evidence, not
 * a client label. The bare top-level `paymentStatus` is deliberately NOT
 * proof: its value at create is not constrained by the rules, so a forged
 * "completed" planted on a self-created order must never admit the
 * kitchen, a courier, or a KOT. A pending/failed/absent status with no
 * amount still fails closed in both lanes.
 */
export function hasServerConfirmedPayment(order: any): boolean {
  return hasServerPaymentChannel(order) || hasCapturedPayment(order);
}

/** The server-only proof that this is a real cash order (never a client label). */
export function hasServerCashChannel(order: any): boolean {
  // A2: ONLY the server-owned marker admits customer cash. `paymentMethod` and
  // `cashReceipt` were staff-writable in firestore.rules, so the old legacy
  // exception could be forged by an operator; a bare "cod" label is refused.
  return order?.paymentChannel === "cash";
}

export function hasCapturedPayment(order: any): boolean {
  // Legacy split shapes: a capture may be recorded on the nested map or
  // under a literal dotted key, and the paid status may live on either one
  // while another field still says "pending". Reading only the first
  // present source (the old `??` chain) let a stale nested "pending"
  // shadow a dotted "completed" — dispatch then refused a paid legacy
  // order and the expiry sweep treated it as unsafe-to-expire=false. Any
  // explicit positive amount (on any spelling, including the top-level
  // `capturedAmountPaise`) or a paid status on the nested/dotted spellings
  // is proof. The bare top-level `paymentStatus` is excluded on purpose:
  // unlike the nested status (pending-only at create) it is not
  // create-value-constrained by firestore.rules, so trusting it let a
  // self-created order claim "completed" and reach the kitchen unfunded
  // (the fake-free-food legacy vector).
  const amounts = [
    order?.payment?.capturedAmountPaise,
    order?.["payment.capturedAmountPaise"],
    order?.capturedAmountPaise,
  ];
  const isPositiveAmount = (value: unknown): boolean =>
    (typeof value === "number" || typeof value === "string") &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0;
  if (amounts.some(isPositiveAmount)) return true;
  const statuses = [order?.payment?.status, order?.["payment.status"]];
  return statuses.some((s) => {
    const status = String(s ?? "").trim().toLowerCase();
    return status === "completed" || status === "captured" || status === "paid";
  });
}

/**
 * P1-C layer 1 — an in-flight verify/webhook confirm, as observed on the order
 * doc. Razorpay gives us no way to close an order, so between the sweep's
 * gateway check ("nothing captured") and its cancel transaction the customer
 * can pay and a confirm can be mid-flight. `verifyPayment` has not yet written
 * any capture truth at that point, so the doc still looks "pending" — the
 * marker below is the only thing that distinguishes "nobody is paying" from
 * "somebody is paying RIGHT NOW".
 *
 * Writing it is best-effort (a marker failure must never fail a verify); the
 * cancel refuses on a FRESH marker only, so a crashed verify cannot wedge an
 * order out of expiry forever.
 */
export const PAYMENT_ATTEMPT_MARKER_TTL_MS = 10 * 60_000;

export function paymentAttemptMarkerOf(order: any): Record<string, any> | null {
  const attempt = order?.paymentAttempt;
  if (!attempt || typeof attempt !== "object" || Array.isArray(attempt)) return null;
  return attempt as Record<string, any>;
}

/**
 * Marker `startedAt` as epoch ms. Current writers stamp a number, but legacy
 * docs may carry a numeric string or a Firestore Timestamp shape
 * (`{ seconds, nanoseconds }` / `toMillis()`), which `Number(...)` reads as
 * NaN — a live verify then looked aged-out and the sweep could cancel under
 * an in-flight confirm.
 */
function paymentAttemptStartedAtMs(attempt: Record<string, any>): number {
  const raw = attempt?.startedAt;
  if (typeof raw === "number" || typeof raw === "string") return Number(raw);
  if (raw instanceof Date) return raw.getTime();
  if (raw && typeof raw === "object") {
    if (typeof raw.toMillis === "function") {
      const ms = Number(raw.toMillis());
      if (Number.isFinite(ms)) return ms;
    }
    const seconds = Number(raw.seconds ?? raw._seconds);
    if (!Number.isFinite(seconds)) return Number.NaN;
    const nanoseconds = Number(raw.nanoseconds ?? raw._nanoseconds ?? 0);
    return seconds * 1000 + (Number.isFinite(nanoseconds) ? nanoseconds / 1_000_000 : 0);
  }
  return Number.NaN;
}

/** True when a confirm is demonstrably in flight (fresh marker, verifying). */
export function hasLivePaymentAttempt(
  order: any,
  nowMs: number = Date.now()
): boolean {
  const attempt = paymentAttemptMarkerOf(order);
  if (!attempt) return false;
  const status = String(attempt.status || "").trim().toLowerCase();
  if (status !== "verifying") return false;
  const startedAt = paymentAttemptStartedAtMs(attempt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return false;
  // Age must be in [0, TTL): a future-dated marker (clock skew/corruption)
  // previously satisfied `age < TTL` forever and wedged the order out of
  // expiry for as long as its stamp lay ahead of the clock.
  const ageMs = nowMs - startedAt;
  return ageMs >= 0 && ageMs < PAYMENT_ATTEMPT_MARKER_TTL_MS;
}

/**
 * Every reason an order is NOT safe to expire. Evaluated inside the cancel
 * transaction on the FRESH doc (see `isAbandonedUnpaidOnlineOrder` callers):
 * a capture, a captured amount, an authorized/uncaptured hold, or a live
 * verify marker all mean "money may be moving" — the cancel must lose.
 */
export function isUnsafeToExpire(order: any, nowMs: number = Date.now()): boolean {
  if (hasServerPaymentChannel(order)) return true;
  if (hasCapturedPayment(order)) return true;
  if (hasLivePaymentAttempt(order, nowMs)) return true;
  const nested = String(order?.payment?.status ?? "").toLowerCase();
  // An authorization is a reserved hold on the customer's money: cancelling it
  // would strand a charge we never captured, and capturing it later would
  // charge for food nobody cooked.
  if (nested === "authorized" || nested === "awaiting_capture") return true;
  const top = String(order?.paymentStatus ?? "").toLowerCase();
  if (top === "authorized" || top === "awaiting_capture") return true;
  return false;
}

/**
 * Statuses that mean money moved or is held for this order. `pending` and
 * `failed` are deliberately absent: they are the only "nothing was taken"
 * states. An unrecognised status is NOT trusted either (see
 * {@link hasPaymentMoneyOrReconciliationMarker}).
 */
const MONEY_MOVED_OR_HELD_STATUSES = new Set([
  "paid",
  "completed",
  "captured",
  "authorized",
  "awaiting_capture",
  "authorized_pending_capture",
  "processing",
  "refunded",
  "partially_refunded",
]);

/** Status vocabulary the expiry sweep may rewrite to `failed`: nothing else. */
const UNPAID_ONLY_STATUSES = new Set(["", "pending", "failed", "created", "initiated"]);

function paymentStatusesOf(order: any): string[] {
  return [order?.payment?.status, order?.["payment.status"], order?.paymentStatus]
    .map((raw) => (typeof raw === "string" ? raw.trim().toLowerCase() : ""))
    .filter(Boolean);
}

/**
 * True when the order carries any marker that money moved, is held, or may be
 * ambiguous for this order: a paid/held payment status, an unrecognised status
 * vocabulary, a gateway payment/transaction id in any stored spelling, a
 * captured amount, a reconciliation marker, a late-capture marker or a
 * blocked-capture marker.
 *
 * The unpaid-expiry sweep consults this on the transactional snapshot BEFORE
 * stamping `payment.status: "failed"`: that stamp is a customer-facing release
 * proof, so it must never be written over ambiguity. Fail-closed: an
 * unreadable order reads as "has a marker".
 */
export function hasPaymentMoneyOrReconciliationMarker(order: any): boolean {
  if (!order || typeof order !== "object") return true;
  const statuses = paymentStatusesOf(order);
  if (statuses.some((status) => MONEY_MOVED_OR_HELD_STATUSES.has(status))) return true;
  if (statuses.some((status) => !UNPAID_ONLY_STATUSES.has(status))) return true;
  const payment =
    order?.payment && typeof order.payment === "object" && !Array.isArray(order.payment)
      ? order.payment
      : {};
  const attempt = paymentAttemptMarkerOf(order);
  const ids = [
    payment.transactionId,
    payment.razorpayPaymentId,
    payment.paymentId,
    payment.gatewayPaymentId,
    order?.["payment.transactionId"],
    order?.["payment.razorpayPaymentId"],
    order?.["payment.paymentId"],
    order?.transactionId,
    order?.razorpayPaymentId,
    order?.paymentId,
    attempt?.razorpayPaymentId,
  ];
  if (ids.some((id) => typeof id === "string" && id.trim() !== "")) return true;
  if (order?.reconciliation !== null && order?.reconciliation !== undefined) return true;
  if (
    order?.["reconciliation.state"] !== null &&
    order?.["reconciliation.state"] !== undefined
  ) {
    return true;
  }
  if (order?.paymentLateCapture || order?.unpaidExpiryBlockedCapture) return true;
  return false;
}

/**
 * The extra, last-instant guard for stamping `payment.status: "failed"` while
 * cancelling an order the sweep proved unpaid: no capture/authorization/refund
 * truth, no gateway payment identity, no reconciliation marker, and no live
 * verify attempt. Evaluated inside the cancel transaction on the FRESH doc.
 */
export function isUnpaidCancelSafeToMarkFailed(order: any, nowMs: number = Date.now()): boolean {
  if (!order || typeof order !== "object") return false;
  if (hasServerPaymentChannel(order)) return false;
  if (hasCapturedPayment(order)) return false;
  if (isUnsafeToExpire(order, nowMs)) return false;
  if (hasPaymentMoneyOrReconciliationMarker(order)) return false;
  return true;
}

/** The `verifying` marker as written — also the identity a releaser must match. */
export interface PaymentVerificationAttemptMarker {
  status: "verifying";
  startedAt: number;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
}

/**
 * Identity of ONE in-flight attempt, supplied by its releaser. Every field
 * present must match the stored marker; absent fields are not checked (the
 * legacy releaser passes none and keeps the status-only behaviour).
 */
export interface PaymentVerificationAttemptIdentity {
  razorpayPaymentId?: string | null;
  startedAt?: number | null;
}

/**
 * P1-C layer 1 (writer). Stamps a `verifying` attempt before the verify path
 * touches the gateway, so the expiry sweep — which can only see the order doc —
 * knows a confirm is genuinely in flight. Best-effort and merge-only: a marker
 * write must never fail a customer's payment, and it never rewrites any
 * existing payment truth. Never writes `undefined` (Firestore rejects it).
 *
 * Returns the marker values it stamped (the attempt identity): the caller
 * threads them into `clearPaymentVerificationInFlight` so a concurrent verify
 * that overwrote this marker is never released by THIS attempt finishing.
 */
export async function markPaymentVerificationInFlight(
  orderRef: any,
  params: { razorpayOrderId?: string | null; razorpayPaymentId?: string | null }
): Promise<PaymentVerificationAttemptMarker | null> {
  if (!orderRef || typeof orderRef.set !== "function") return null;
  const marker: PaymentVerificationAttemptMarker = {
    status: "verifying",
    startedAt: Date.now(),
    razorpayOrderId:
      typeof params.razorpayOrderId === "string" && params.razorpayOrderId
        ? params.razorpayOrderId
        : null,
    razorpayPaymentId:
      typeof params.razorpayPaymentId === "string" && params.razorpayPaymentId
        ? params.razorpayPaymentId
        : null,
  };
  try {
    await orderRef.set({ paymentAttempt: marker }, { merge: true });
  } catch (err: any) {
    console.warn(
      "[PaymentGate] verifying-marker write failed (non-blocking):",
      err?.message || err
    );
  }
  return marker;
}

/**
 * Does this identity say anything about WHICH attempt is being released?
 *
 * An empty identity matches any `verifying` marker (every supplied field is
 * checked conditionally), so releasing with it could clear a concurrent
 * verify's marker. Such a releaser must leave the marker to the TTL instead.
 */
function identityCanFenceRelease(
  identity?: PaymentVerificationAttemptIdentity | null
): boolean {
  const paymentId =
    typeof identity?.razorpayPaymentId === "string" ? identity.razorpayPaymentId.trim() : "";
  const startedAt = identity?.startedAt;
  return (
    !!paymentId ||
    (typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0)
  );
}

/** CAS predicate: still `verifying`, and every supplied identity field matches. */
function paymentAttemptMatchesIdentity(
  stored: Record<string, any> | null,
  identity?: PaymentVerificationAttemptIdentity | null
): boolean {
  if (!stored) return false;
  if (String(stored.status || "").toLowerCase() !== "verifying") return false;
  if (
    typeof identity?.razorpayPaymentId === "string" &&
    identity.razorpayPaymentId &&
    stored.razorpayPaymentId !== identity.razorpayPaymentId
  ) {
    return false;
  }
  if (
    typeof identity?.startedAt === "number" &&
    Number.isFinite(identity.startedAt) &&
    identity.startedAt > 0 &&
    paymentAttemptStartedAtMs(stored) !== identity.startedAt
  ) {
    return false;
  }
  return true;
}

function orderDataOf(snap: any): any {
  if (!snap || snap.exists === false) return null;
  return typeof snap.data === "function" ? snap.data() : snap.data;
}

/**
 * P1-C layer 1 (releaser). Compare-and-set: clears the marker once THIS
 * attempt reached a decision, so a genuinely unpaid order becomes expirable
 * again (and a crashed verify ages out via PAYMENT_ATTEMPT_MARKER_TTL_MS).
 *
 * The marker is replaced ONLY when the stored attempt is still `verifying`
 * AND, when `identity` supplies them, its `razorpayPaymentId`/`startedAt`
 * match. A concurrent verify that overwrote the marker therefore survives
 * this release untouched — the expiry sweep keeps refusing while it is still
 * awaiting the gateway. An identity that supplies NEITHER field cannot fence
 * anything, so the release is refused (returns false) and the marker is left
 * to the TTL. On mismatch (or an already-settled marker) the stored
 * marker is left exactly as-is. Runs in a transaction when the ref exposes
 * the Firestore client, else a read-check-write. `outcome` is stored for
 * audit only — `status` is what the sweep reads. Returns whether it settled.
 */
export async function clearPaymentVerificationInFlight(
  orderRef: any,
  outcome: string,
  identity?: PaymentVerificationAttemptIdentity | null
): Promise<boolean> {
  if (!orderRef) return false;
  // A release that cannot name the attempt it owns would match ANY verifying
  // marker and could clear a concurrent verify's. Refuse; the marker ages out
  // by PAYMENT_ATTEMPT_MARKER_TTL_MS.
  if (!identityCanFenceRelease(identity)) {
    console.warn(
      "[PaymentGate] verifying-marker clear skipped (no attempt identity to fence on; marker ages out by TTL)"
    );
    return false;
  }
  const settled = {
    status: "settled",
    outcome: typeof outcome === "string" && outcome ? outcome : "unknown",
    settledAt: Date.now(),
  };
  try {
    const firestore = orderRef.firestore ?? orderRef._firestore ?? null;
    if (firestore && typeof firestore.runTransaction === "function") {
      return await firestore.runTransaction(async (tx: any) => {
        const fresh = orderDataOf(await tx.get(orderRef));
        if (!paymentAttemptMatchesIdentity(paymentAttemptMarkerOf(fresh), identity)) {
          return false;
        }
        tx.set(orderRef, { paymentAttempt: settled }, { merge: true });
        return true;
      });
    }
    if (typeof orderRef.get !== "function" || typeof orderRef.set !== "function") {
      console.warn(
        "[PaymentGate] verifying-marker clear skipped (ref cannot be read back for CAS; marker ages out by TTL)"
      );
      return false;
    }
    const fresh = orderDataOf(await orderRef.get());
    if (!paymentAttemptMatchesIdentity(paymentAttemptMarkerOf(fresh), identity)) return false;
    await orderRef.set({ paymentAttempt: settled }, { merge: true });
    return true;
  } catch (err: any) {
    console.warn(
      "[PaymentGate] verifying-marker clear failed (non-blocking):",
      err?.message || err
    );
    return false;
  }
}

/**
 * Refuses any forward move (dispatch booking, Porter, in-house rider) for an
 * order whose money is not provably settled. Cancelling is deliberately NOT
 * routed through this helper: an unpaid order must always remain cancellable.
 *
 * F04 extension: this used to return early unless the payment method was
 * literally "online". Legacy/unknown labels (`upi`, `card`, `wallet`, absent)
 * therefore booked a courier for an order with no server capture marker. The
 * gate now matches the kitchen: every non-walk-in order needs the
 * server-owned `paymentChannel: "razorpay"` marker unless it carries the
 * server cash marker, and a walk-in counter UPI tender must be settled.
 */
export function assertOnlineOrderPaid(order: any): void {
  // Walk-in counter stream: its own tender gate (settled proof required).
  assertWalkInTenderSettled(order);
  if (!requiresServerCaptureForKitchen(order)) return;
  // Shared predicate (see hasServerConfirmedPayment): the channel marker OR
  // legacy capture evidence. This lane has always admitted legacy captures;
  // the kitchen gate now admits the same proof through the same helper.
  if (hasServerConfirmedPayment(order)) return;
  throw serviceError(
    "ORDER_NOT_PAID",
    "This order has no server-confirmed payment, so it cannot move past PLACED. The customer must complete payment first.",
    409
  );
}

/**
 * F04 — the KITCHEN admission question, which is NOT the same question as
 * `isOnlineCustomerOrder`.
 *
 * An ordinary customer order is created before Razorpay opens and may carry
 * `payment.method: "upi" | "card" | "wallet" | "netbanking"`, or no method at
 * all. None of those say "online", so the old kitchen gate (which only compared
 * against "online") admitted orders whose money never arrived.
 *
 * Rule: anything that is NOT the walk-in counter stream needs
 * server-confirmed payment (`hasServerConfirmedPayment`: the
 * `paymentChannel: "razorpay"` marker, or legacy capture evidence recorded
 * before that marker existed). Server-marked cash/COD is the only
 * non-capture exemption. A missing, empty, non-string or unknown method is
 * NOT proof of cash — it fails closed.
 */
export function requiresServerCaptureForKitchen(order: any): boolean {
  // The walk-in counter stream is tendered at the counter and has its own gate
  // (`isPendingUnsettledWalkInTender`, enforced by both the KDS bump and
  // dispatch booking); it is never gated here.
  if (order?.customerId === "cust_walkin") return false;
  // A client-writable `payment.method: "cod"` is NOT proof of cash — that label
  // is exactly how a fake order could reach the kitchen without money (A2/F04).
  // Only the server cash marker (or a server-issued legacy cash receipt) admits
  // the customer cash lane.
  if (hasServerCashChannel(order)) return false;
  return true;
}

/**
 * The walk-in counter UPI tender that never settled.
 *
 * `createWalkIn` prices the counter sale on the server but leaves
 * `paymentStatus: "pending"` for a UPI tender (`paymentMethod: "upi"`) until a
 * settlement lands. Two forward paths must refuse that shape:
 *   • the KDS bump (orderStatus.ts) — "settlement is unavailable", and
 *   • dispatch booking — a courier must never be booked for food nobody paid
 *     for: the carrier webhook would then drive it to OUT_FOR_DELIVERY and
 *     DELIVERED off a payment that never happened.
 *
 * ONE predicate serves both, because the audit finding was exactly this
 * divergence: dispatch only asked `isOnlineCustomerOrder` (method === "online"),
 * so a walk-in UPI order slipped past a gate the kitchen already enforced.
 *
 * Fail-closed: only an explicit settled proof clears the gate — a server
 * `paymentChannel` marker, a paid status (`completed`/`captured`/`paid`, see
 * `hasCapturedPayment`), or a positive captured amount
 * (`payment.capturedAmountPaise`). The old `paymentStatus === "pending"` test
 * failed OPEN: a walk-in UPI order whose `paymentStatus` was absent, empty,
 * `"failed"` or any other unknown value read as "not pending" and slipped
 * through to the kitchen and dispatch, even though its tender never settled.
 * Absent/failed/unknown status is therefore UNSETTLED unless one of the
 * proofs above is present. Cash/counter tenders are untouched: only the
 * walk-in `upi` tender is gated here.
 */
export function isPendingUnsettledWalkInTender(order: any): boolean {
  if (order?.customerId !== "cust_walkin") return false;
  if (paymentMethodOf(order) !== "upi") return false;
  if (hasServerPaymentChannel(order) || hasServerCashChannel(order)) return false;
  if (hasCapturedPayment(order)) return false;
  // `hasCapturedPayment` reads only the first present status field; a paid
  // marker on either field is still explicit proof.
  const paidStatuses = [order?.payment?.status, order?.paymentStatus].map((s) =>
    String(s ?? "").trim().toLowerCase()
  );
  if (paidStatuses.some((s) => s === "completed" || s === "captured" || s === "paid")) return false;
  const collectedAmounts = [order?.capturedAmountPaise].map(Number);
  if (collectedAmounts.some((n) => Number.isFinite(n) && n > 0)) return false;
  return true;
}

/** Dispatch-side arm of {@link isPendingUnsettledWalkInTender}. */
export function assertWalkInTenderSettled(order: any): void {
  if (!isPendingUnsettledWalkInTender(order)) return;
  throw serviceError(
    "ORDER_NOT_PAID",
    "This walk-in order's UPI payment has not settled, so no courier can be booked for it. Collect the payment at the counter or cancel the order.",
    409
  );
}

/**
 * F04 kitchen admission: refuse any forward kitchen move without
 * server-confirmed payment. `assertOnlineOrderPaid` (dispatch booking /
 * Porter) applies the SAME shared predicate plus the walk-in tender gate,
 * so both lanes agree on every shape — including legacy captures recorded
 * before the `paymentChannel` marker existed (completed/captured/paid
 * status or a positive captured amount, `hasCapturedPayment`).
 *
 * The F04 hardening stands where it matters: every non-walk-in, non-server-
 * cash order still needs server-confirmed proof (`requiresServerCapture-
 * ForKitchen`); a client `cod` label, a pending/failed status, or no
 * capture evidence at all still fails closed here. What changed is only
 * the legacy-capture divergence: dispatch already treated a persisted
 * completed/capturedAmount proof as paid (those fields are server-owned
 * after create in firestore.rules — see hasServerConfirmedPayment), while
 * this gate refused it, stranding paid legacy orders at PLACED. The bare
 * top-level `paymentStatus` is NOT part of that proof in either lane: it
 * is not create-value-constrained by the rules' nested pending-only
 * helper, so a "completed" planted at create is a client label, not
 * server-attested evidence (see `hasCapturedPayment`).
 */
export function assertKitchenAdmissionPaid(order: any): void {
  if (!requiresServerCaptureForKitchen(order)) return;
  if (hasServerConfirmedPayment(order)) return;
  throw serviceError(
    "ORDER_NOT_PAID",
    "This order has no server-confirmed payment, so the kitchen cannot start it. The customer must complete payment first.",
    409
  );
}

/**
 * True only for the abandoned state the expiry worker may cancel: an online
 * customer order still PLACED whose payment never completed, with no capture
 * marker, no recorded capture and no paid status. Re-evaluated INSIDE the cancel
 * transaction so a capture landing in the same moment wins.
 *
 * F3 (staging 2026-11-21, Test 3): `failed` counts as abandoned alongside
 * `pending`. A DECLINED online payment left the order PLACED for ever — nothing
 * cancelled it, so it collected in the order list as a permanent orphan. The
 * money question is unchanged: a failed payment moved nothing, and any
 * authorization or capture still makes the order unsafe to expire
 * (`isUnsafeToExpire`).
 */
export function isAbandonedUnpaidOnlineOrder(order: any): boolean {
  if (!isOnlineCustomerOrder(order)) return false;
  if (hasServerPaymentChannel(order)) return false;
  if (hasCapturedPayment(order)) return false;
  // P1-C: a live verify marker or an authorization means money may be moving.
  if (isUnsafeToExpire(order)) return false;
  if (!isUnpaidTerminalStatus(order?.payment?.status)) return false;
  const topStatus = String(order?.paymentStatus ?? "").toLowerCase();
  if (topStatus && !isUnpaidTerminalStatus(topStatus)) return false;
  // Legacy docs store `status` as a bare string; read both shapes so the
  // expiry sweep's legacy lane and the cancel transaction agree on them.
  const rawStatus = order?.status;
  const code = String(
    rawStatus && typeof rawStatus === "object" ? rawStatus.code : rawStatus ?? ""
  )
    .trim()
    .toUpperCase();
  return code === "PLACED" || code === "PENDING";
}

/**
 * The payment states that mean "this attempt is over and nothing was taken":
 * `pending` (never started/completed) and `failed` (declined by the gateway).
 * An empty/absent status is NOT on this list — it fails closed as "unknown".
 */
function isUnpaidTerminalStatus(raw: unknown): boolean {
  const value = String(raw ?? "").trim().toLowerCase();
  return value === "pending" || value === "failed";
}
