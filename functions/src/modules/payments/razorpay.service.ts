import * as crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import * as https from "https";
import { db } from "../../core/firebase";
import { config, assertLivePaymentsContext } from "../../config/env";
import {
  verifyRazorpaySignature,
  getOtpHmacSecret,
  isSafeDocId,
} from "../../core/security";
import { captureErrorSnapshot } from "../../core/errors";
import {
  markOrderReconciliation,
  parkTerminalPaymentCapture,
  claimCapturedPaymentInTx,
  isMoneyClaimFresh,
} from "./reconciliation";
import { receiptEvidenceStamp } from "./receiptEvidence";
import { assertOrderBranchAccess } from "../../core/middleware";
import {
  markPaymentVerificationInFlight,
  clearPaymentVerificationInFlight,
} from "../orders/paymentGate";
import { COMPLETED_STATUS_CODES, isCancelledOrderStatusCode } from "../orders/orderStatus";
import { cancelRefundRequestId } from "../orders/cancelRefundObligation";
import { isOrderOwnedByCanonicalUid } from "../orders/orderOwnership";
import { assertCustomerAgeAllowed } from "../auth/ageGate";
import { calculateOrderPricing, assertCatalogLinesSellable, CalculateOrderPricingInput } from "./pricing.engine";
import { orderPricingFieldsOf, refreshedOnlineDraftReceipt } from "./orderPricingFields";
// Coupon redemption is atomic with the order: reserved in the pricing-stamp
// transaction below, committed when the payment is confirmed, released on
// cancel/failure (see modules/orders/cancelSideEffects.ts).
import {
  couponRedemptionId,
  commitCouponRedemption,
  commitCouponForFulfilledCapture,
  isCouponRefusal,
  releaseCouponRedemption,
  reserveCouponInTx,
  settleCouponOnTerminalRefund,
} from "../coupons/couponAuthority";
import {
  guardCaptureFulfillment,
  captureGateAllowsConfirm,
  isCompensationState,
  isOrderLifecycleConfirmedOrLater,
  isTerminalOrderStatus,
  orderStatusCode,
} from "./captureFulfillment";
import { COUPON_RESERVATION_TTL_MS, PAYMENT_INTENT_TTL_MS } from "./lifetimes";
import { resolveBranchId } from "./branchResolver";
import { assertOutletOpenForOnlineOrders } from "./outletStatus";
import { assertDeliveryMinimum } from "./deliveryMinimum";
import { settlementCapturePending, isProviderConfirmedCapture, isManuallyConfirmedCapture, processedRefundMap, withoutProcessedRefund } from "../settlements/settlementMath";
import { queueRefundCorrectionInTx } from "./settlementCaptureRecovery";
// W5-R5-F3: `ensureMonthlyFeeHold` is a deliberately-throwing retired export
// (monthlyFee.ts keeps it as a tripwire); importing it here was dead weight.
import { applyRefundToMonthlyFee, type MonthlyFeeHold } from "./monthlyFee";
import { DELIVERY_FEE_QUOTES, assertDeliveryQuoteBindable, bindDeliveryQuote, deliveryQuoteError, type BoundDeliveryQuote } from "./deliveryQuotes";
import { assertServerOnlineDraft, onlineDraftBindingHash } from "../orders/createOnlineDraft";
import { getRazorpayClient, getRazorpayKeyId } from "./razorpayClient";
import { isOrderTerminalForRouteTransfer } from "./routeTransfers";
import { posSyncQueueFields } from "./posSyncQueue";

export { getOtpHmacSecret };
import { isDeliveryOtpEligible, hasDeliveryOtpHash, mintDeliveryOtp } from "../orders/deliveryOtp";
export { isDeliveryOtpEligible, hasDeliveryOtpHash, mintDeliveryOtp } from "../orders/deliveryOtp";
// Grill-Coins redemption is disabled for launch (D31-D33); the reservation-aware
// debit is no longer exported from the payment lane. The function itself stays
// in `coinCapture.ts` for a future, explicitly enabled launch.

/**
 * The only currency Burgonomics settles in. Route splits, refund reversal
 * (`reverse_all`), paise rounding, and the reconciliation ledgers are all
 * INR-specific — an unsupported currency must fail closed at order creation
 * instead of reaching an INR-only gateway (or, worse, being coerced).
 */
const ORDER_CURRENCY = "INR";
const SUPPORTED_CURRENCIES = ["INR"];

function assertSupportedCurrency(currency: string): void {
  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    const err: any = new Error(
      `Currency ${currency} is not supported for payment — we settle in ${SUPPORTED_CURRENCIES.join(", ")}.`
    );
    err.code = "CURRENCY_NOT_SUPPORTED";
    err.statusCode = 400;
    throw err;
  }
}

/**
 * Fail-closed payable-amount gate (whole paise). `<= 0`, `NaN`, `±Infinity`,
 * and any rupee total that cannot be represented as an integer paise count
 * are refused BEFORE a gateway order is minted — Razorpay rejects them, and a
 * coerced float would silently charge the wrong number of paise.
 */
function assertPayableAmount(amountPaise: number): number {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    const err: any = new Error(
      "Your cart total is empty or cannot be settled in whole paise — please review your cart and retry."
    );
    err.code = "INVALID_AMOUNT";
    err.statusCode = 400;
    throw err;
  }
  return amountPaise;
}

/**
 * Deterministic id slug for discrepancy docs: ONE stable doc id per
 * (order, payment) pair, so a retried verification converges on the same
 * `payment_discrepancies/dis_*` park instead of forking duplicates for ops.
 * Shared by the live-bind refusals (`assertLivePaymentMatchesOrder`) and the
 * pre-split second-capture binding below.
 */
function slug(v: unknown): string {
  return String(v ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "unknown";
}

/**
 * Reads a server-recorded payment binding from BOTH shapes an order doc can
 * legitimately carry: the nested `payment` object literal
 * (`payment.razorpayPaymentId`) and the legacy dotted top-level key
 * (`"payment.razorpayPaymentId"`). A legacy scalar `payment` value (a bare
 * status literal) is never treated as a binding — only a non-empty STRING
 * field counts, so malformed data can never refuse a legitimate confirmation.
 * Nested wins when both exist (that is the canonical shape verify writes).
 */
function readRecordedPaymentField(
  doc: any,
  field: "razorpayPaymentId" | "razorpayOrderId" | "capturedPaymentId"
): string | null {
  const nested =
    doc?.payment && typeof doc.payment === "object" ? doc.payment[field] : undefined;
  const dotted = doc?.[`payment.${field}`];
  if (typeof nested === "string" && nested) return nested;
  if (typeof dotted === "string" && dotted) return dotted;
  return null;
}

/**
 * Deterministically parks a second distinct captured payment into
 * `payment_discrepancies/dis_<order>_<payment>` with reason SECOND_CAPTURE_MISMATCH,
 * captures an error snapshot, and throws structured 409 SECOND_CAPTURE_MISMATCH.
 * Shared across the pre-read guard and the `finishVerifiedPayment`
 * transactional backstop.
 */
async function parkSecondCaptureMismatch(params: {
  orderId: string;
  razorpayOrderId?: string | null;
  razorpayPaymentId: string;
  expectedPaise?: number | null;
  capturedAmountPaise?: number | null;
  recordedPaymentId?: string | null;
  recordedRazorpayOrderId?: string | null;
  orderStatus?: string | null;
}): Promise<never> {
  const {
    orderId,
    razorpayOrderId,
    razorpayPaymentId,
    expectedPaise,
    capturedAmountPaise,
    recordedPaymentId,
    recordedRazorpayOrderId,
    orderStatus,
  } = params;

  await db
    .collection("payment_discrepancies")
    .doc(`dis_${slug(orderId)}_${slug(razorpayPaymentId)}`)
    .set(
      {
        orderId,
        razorpayOrderId: razorpayOrderId || null,
        razorpayPaymentId,
        expectedPaise: Number.isFinite(expectedPaise) ? expectedPaise : null,
        actualPaise: typeof capturedAmountPaise === "number" ? capturedAmountPaise : null,
        gatewayStatus: typeof capturedAmountPaise === "number" ? "captured" : null,
        reason: "SECOND_CAPTURE_MISMATCH",
        status: "needs_review",
        recordedPaymentId: recordedPaymentId || null,
        recordedRazorpayOrderId: recordedRazorpayOrderId || null,
        orderStatus: orderStatus || null,
        createdAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  await captureErrorSnapshot({
    source: "payments",
    severity: "high",
    message: `Second distinct captured payment ${razorpayPaymentId} for order ${orderId} already confirmed by ${recordedPaymentId || recordedRazorpayOrderId || "an earlier capture"} — parked in payment_discrepancies, order NOT re-confirmed, no split`,
    orderId,
    razorpayPaymentId,
  }).catch(() => undefined);
  const secondCaptureErr: any = new Error(
    "This order is already confirmed by a different payment — verification refused. Contact support if money left your account."
  );
  secondCaptureErr.statusCode = 409;
  secondCaptureErr.code = "SECOND_CAPTURE_MISMATCH";
  throw secondCaptureErr;
}

/**
 * Direct Razorpay refund POST with an idempotency fingerprint header.
 * The Node SDK v2 offers no header passthrough, so this bypasses it for
 * refunds only (everything else keeps the SDK). Basic-auth with the live
 * key pair; non-2xx responses throw with the gateway's description so the
 * existing REFUND_GATEWAY_FAILED mapping applies unchanged.
 *
 * (Exported only for the provider-origin contract test, which drives this real
 * HTTPS error path; production's single caller is `autoRefund`.)
 */
export function postRefundWithIdempotency(
  razorpayPaymentId: string,
  refundPayload: Record<string, any>,
  idempotencyKey: string
): Promise<any> {
  const keyId = config.razorpay.keyId;
  const keySecret = config.razorpay.keySecret;
  const body = JSON.stringify(refundPayload);
  const options = {
    hostname: "api.razorpay.com",
    path: `/v1/payments/${encodeURIComponent(razorpayPaymentId)}/refund`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
      "X-Refund-Idempotency": idempotencyKey,
    },
  };
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: any = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // Non-JSON gateway response — fall through to status handling.
        }
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300 && parsed) {
          resolve(parsed);
          return;
        }
        const desc =
          (parsed && parsed.error && parsed.error.description) ||
          (parsed && parsed.message) ||
          text ||
          `HTTP ${status}`;
        // Carry the HTTP STATUS so the caller can distinguish a DEFINITE
        // rejection (4xx: no money moved, the claim may be released) from an
        // UNCERTAIN one (5xx or a mangled body: the refund may exist).
        // `providerOrigin` marks the error as the GATEWAY's (message and status
        // are its own): routes answer a fixed provider surface instead of
        // echoing this text. statusCode/gatewayStatus are unchanged, so
        // classifyRefundFailure and every claim decision read exactly what they
        // read before.
        const httpErr: any = new Error(String(desc).slice(0, 500));
        httpErr.statusCode = status;
        httpErr.gatewayStatus = status;
        httpErr.providerOrigin = "razorpay";
        reject(httpErr);
      });
    });
    req.on("error", (err) => reject(err));
    req.setTimeout(20000, () => req.destroy(new Error("Razorpay refund request timed out")));
    req.write(body);
    req.end();
  });
}

/**
 * Did this refund failure PROVE that no money moved?
 *
 * Only two outcomes do:
 *  - a definite gateway 4xx (the gateway answered and refused the request),
 *    EXCEPT HTTP 408/409/429 — see the in-function notes; those are unresolved
 *    or throttled outcomes, never a refusal, and
 *  - an error that provably never left this process (DNS/connect failures and
 *    a refused connection happen before the request is written).
 *
 * Everything else — a timeout, a socket reset after the bytes were sent, a 5xx,
 * a non-JSON body, or any error with no status at all — is UNCERTAIN: the
 * gateway may have accepted the refund. Those must KEEP the outstanding claim
 * identity, because releasing it would let a different operator post a second
 * partial refund with a different key and return the customer's money twice.
 */
export function classifyRefundFailure(err: any): {
  claimReleased: boolean;
  reason: string;
} {
  const status = Number(err?.statusCode ?? err?.status ?? err?.response?.status);
  // (F23) HTTP 409 is NOT a rejection. Razorpay's idempotent-refund contract
  // (docs/api/refunds/normal-refunds-idempotent, lines 20-23 and 254-257) answers
  // 409 while a refund made with the same idempotency key is STILL IN PROGRESS,
  // and requires retrying with the ORIGINAL key and body; lines 246-249 answer
  // 409 for "different params, already processed". Both mean an uncertain,
  // unresolved outcome on this payout lane — the gateway may already hold the
  // refund — so the outstanding claim and original key must be KEPT. Releasing
  // it was the F23 defect: a second operator with a NEW request id could then
  // POST another partial refund inside the same capture.
  if (Number.isFinite(status) && status === 409) {
    return { claimReleased: false, reason: "gateway_conflict_unresolved_409" };
  }
  // 408 proves only that the response did not arrive in time — the gateway may
  // have created the refund. Releasing the claim let a retry with a NEW request
  // id mint a new idempotency key and refund the same capture twice.
  if (Number.isFinite(status) && status === 408) {
    return { claimReleased: false, reason: "gateway_timeout_unresolved_408" };
  }
  // (audit MEDIUM-HIGH #2) HTTP 429 is NOT a rejection either. A throttle can
  // be answered AFTER the gateway already created the refund, so a 429 proves
  // nothing about the money. Treating it as definite released the claim, and a
  // retry under a NEW request id minted a new idempotency key and refunded the
  // same capture twice. Keep the claim and force same-key
  // replay/reconciliation. This mirrors `classifyPayoutFailure`, and the 429
  // uncertainty `createPaymentOrder` already honours.
  if (Number.isFinite(status) && status === 429) {
    return { claimReleased: false, reason: "gateway_throttled_429" };
  }
  if (Number.isFinite(status) && status >= 400 && status < 500) {
    // A real 4xx rejection (validation / auth / lock) means the gateway did
    // not create a refund; the claim may be released. 408/409/429 never reach
    // here.
    return { claimReleased: true, reason: `gateway_rejected_${status}` };
  }
  const code = String(err?.code || "");
  // Pre-request transport failures: nothing was accepted by the gateway.
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  ) {
    return { claimReleased: true, reason: `request_never_sent_${code}` };
  }
  return { claimReleased: false, reason: "uncertain_outcome" };
}

export interface CreateOrderParams {
  orderId?: string;
  items: any[];
  branchId?: string;
  /** Delivery store id — resolved to a branch via stores/{id}.partnerBranchId. */
  storeId?: string;
  orderType: "delivery" | "takeaway" | "dinein";
  /**
   * IGNORED (R6): the customer-facing delivery fee comes from the persisted
   * courier quote named by `deliveryQuoteId`. A body may still carry this
   * legacy field; it is never read.
   */
  deliveryFee?: number;
  /** IGNORED: packaging is a server branch value (shared pricing helper). */
  packagingFee?: number;
  /**
   * The id returned by POST /checkout/fees. REQUIRED for delivery: it names
   * the persisted courier quote whose fee is charged and which is bound to
   * this order (R6).
   */
  deliveryQuoteId?: string;
  couponCode?: string;
  loyaltyPointsToRedeem?: number;
  customerId: string;
  customerName?: string;
  customerPhone?: string;
  /** Stable per-checkout key: retries reuse the open gateway order. */
  idempotencyKey?: string;
}

/**
 * Branch resolution lives in ./branchResolver so POST /checkout/fees resolves
 * the branch EXACTLY like createPaymentOrder (R5): explicit branchId wins,
 * otherwise stores/{id}.partnerBranchId; an unlinked store is 409.
 */

/**
 * R6: loads the persisted courier quote and binds it to this order inside a
 * transaction, returning the fee to charge and the outlet free-delivery
 * threshold the quote was minted with.
 *
 * The quote is the ONLY source of a delivery fee. Every binding is enforced
 * here, atomically with the single-use claim:
 *   - same uid, same branch, same drop coordinates as the order's address,
 *   - not expired,
 *   - `usedByOrderId` null (fresh) or THIS order (a legitimate retry).
 * Anything else refuses checkout before a payable gateway order is minted, so
 * a delivery is never charged 0, a default, or another order's price.
 */
async function bindDeliveryQuoteForOrder(args: {
  quoteId: string | undefined;
  orderId: string | undefined;
  uid: string;
  branchId: string;
  requireExistingBinding?: boolean;
}): Promise<BoundDeliveryQuote> {
  const { quoteId, orderId, uid, branchId } = args;
  if (!quoteId) {
    throw deliveryQuoteError(
      "DELIVERY_QUOTE_REQUIRED",
      "A delivery checkout needs a delivery price — get one and retry."
    );
  }
  if (!orderId) {
    // The quote binds to an order; without one there is nothing to protect.
    throw deliveryQuoteError(
      "DELIVERY_QUOTE_REQUIRED",
      "A delivery checkout needs an order to attach its delivery price to — retry from the cart."
    );
  }
  // Shared transactional binder: same rules whether the order is paid online
  // (expiry judged now) or accepted as cash later (R6b, judged at creation).
  return bindDeliveryQuote({ quoteId, orderId, uid, branchId, expiryMode: "now", requireExistingBinding: args.requireExistingBinding });
}

/**
 * Rebinds a server online draft to a replacement courier quote supplied to
 * `createPaymentOrder` (delivery resume after the original quote's ~10 min TTL).
 *
 * All validation runs inside ONE Firestore transaction:
 *   - the order is still an intact, unpaid server draft for THIS customer and
 *     the same checkout attempt (deliveryQuoteId is part of the draft's binding
 *     hash, so `onlineDraft.requestHash` is re-derived for the new quote id),
 *   - the replacement quote passes `assertDeliveryQuoteBindable` for THIS uid,
 *     THIS branch, the order's frozen drop pin (±1e-6°), expiry judged NOW, and
 *     single use (`usedByOrderId` null or this order),
 *   - the replacement quote is claimed (`usedByOrderId = orderId`) in the same
 *     commit and the previous quote is released ONLY if it was still bound to
 *     THIS order — so two orders can never claim the same fresh quote.
 *
 * The order's re-priced money fields (`pricing`/`totals`/`onlineDraftReceipt`)
 * are stamped by `createPaymentOrder`'s normal pricing-stamp transaction right
 * after this returns (using `bound.fee` and `bound.freeDeliveryThresholdPaise`).
 */
async function rebindPaymentDeliveryQuote(args: {
  orderId: string;
  freshQuoteId: string;
  previousQuoteId?: string;
  uid: string;
  branchId: string;
  expectedAttemptId?: unknown;
}): Promise<{ bound: BoundDeliveryQuote; requestHash: string; deliveryQuoteId: string }> {
  const { orderId, freshQuoteId, previousQuoteId, uid, branchId, expectedAttemptId } = args;
  if (!db || typeof db.collection !== "function" || typeof (db as any).runTransaction !== "function") {
    const unavailable: any = new Error("Delivery pricing is temporarily unavailable — please retry checkout.");
    unavailable.statusCode = 503;
    unavailable.code = "DELIVERY_QUOTE_UNAVAILABLE";
    throw unavailable;
  }

  const orderRef = db.collection("orders").doc(orderId);
  const freshQuoteRef = db.collection(DELIVERY_FEE_QUOTES).doc(freshQuoteId);
  const prevQuoteRef =
    previousQuoteId && previousQuoteId !== freshQuoteId
      ? db.collection(DELIVERY_FEE_QUOTES).doc(previousQuoteId)
      : null;

  return (db as any).runTransaction(async (tx: any) => {
    // Every tx read MUST precede the first tx write (Firestore rule, and
    // enforced by the strict test transaction doubles).
    const orderSnap = await tx.get(orderRef);
    const freshQuoteSnap = await tx.get(freshQuoteRef);
    const prevQuoteSnap = prevQuoteRef ? await tx.get(prevQuoteRef) : null;

    const live = orderSnap?.exists ? (orderSnap.data() as any) : null;
    assertServerOnlineDraft(live, orderId, uid);
    if (
      (typeof expectedAttemptId === "string" &&
        live.onlineDraft?.attemptId !== expectedAttemptId) ||
      (live.deliveryQuoteId !== previousQuoteId &&
        live.deliveryQuoteId !== freshQuoteId)
    ) {
      // The draft or its bound quote moved concurrently (another payment lane
      // already rebound it to a different quote). Refuse before any write so
      // the client retries against the now-stored quote.
      throw deliveryQuoteError(
        "DELIVERY_QUOTE_EXPIRED",
        "The checkout delivery price changed — retry with the current quote."
      );
    }

    const bound = assertDeliveryQuoteBindable({
      quote: freshQuoteSnap?.exists ? freshQuoteSnap.data() : null,
      orderId,
      uid,
      branchId,
      dropLat: live.deliveryAddress?.lat ?? live.address?.lat,
      dropLng: live.deliveryAddress?.lng ?? live.address?.lng,
    });

    const freshData = (freshQuoteSnap.data() as any) || {};
    if (live.deliveryQuoteId === freshQuoteId && freshData.usedByOrderId === orderId) {
      // Already rebound to this exact quote by an earlier/concurrent attempt.
      return {
        bound,
        requestHash: String(live.onlineDraft.requestHash),
        deliveryQuoteId: freshQuoteId,
      };
    }

    const updatedOrder = { ...live, deliveryQuoteId: freshQuoteId };
    const nextRequestHash = onlineDraftBindingHash(updatedOrder);
    const timestamp = FieldValue.serverTimestamp();

    if (prevQuoteRef) {
      const prevData = prevQuoteSnap?.exists ? prevQuoteSnap.data() : null;
      if (prevData && prevData.usedByOrderId === orderId) {
        tx.set(prevQuoteRef, { usedByOrderId: null, usedAt: null }, { merge: true });
      }
    }
    if (freshData.usedByOrderId !== orderId) {
      tx.set(freshQuoteRef, { usedByOrderId: orderId, usedAt: timestamp }, { merge: true });
    }
    tx.set(
      orderRef,
      {
        deliveryQuoteId: freshQuoteId,
        onlineDraft: { ...live.onlineDraft, requestHash: nextRequestHash },
        updatedAt: timestamp,
      },
      { merge: true }
    );

    return { bound, requestHash: nextRequestHash, deliveryQuoteId: freshQuoteId };
  });
}

/**
 * PAY-15: the order document names the branch. An explicit `branchId` on the
 * doc wins outright; otherwise the doc's own store maps to its branch. The
 * REQUEST is never consulted — a caller-supplied branch used to move the
 * packaging fee and the Route transfer target.
 */
async function resolveOrderBranchForPayment(orderData: any): Promise<string> {
  const docBranch =
    typeof orderData?.branchId === "string" && orderData.branchId.trim()
      ? orderData.branchId.trim()
      : "";
  if (docBranch) return docBranch;

  const docStoreId =
    (typeof orderData?.storeId === "string" && orderData.storeId) ||
    (typeof orderData?.store?.id === "string" && orderData.store.id) ||
    "";
  // Same resolution (and same typed 409/503) as POST /checkout/fees.
  return resolveBranchId({ storeId: docStoreId });
}

/**
 * Terminal ("closed") order statuses. These are the codes the KDS freezes in
 * orderStatus.ts (delivered/cancelled and their fulfillment forks) plus the
 * refund terminal. A closed order is not payable, so `assertPayableOrderDoc`
 * refuses it; an ACTIVE order (PLACED/CONFIRMED/PREPARING/READY/…) keeps the
 * pre-existing checkout behaviour.
 *
 * The fulfilled half is the ONE canonical completed family (orderStatus.ts);
 * only the cancellation/refund spellings are local extras.
 */
export function deriveClosedOrderStatuses(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>(["CANCELLED", "CANCELED", "REFUNDED", ...completedCodes]);
}

const CLOSED_ORDER_STATUSES: ReadonlySet<string> = Object.freeze(
  deriveClosedOrderStatuses()
);

/**
 * Statuses a payment confirmation must treat as "already past CONFIRMED", so a
 * late capture cannot re-open or re-announce the order. Derived from the ONE
 * canonical completed family (orderStatus.ts) plus the explicit in-flight and
 * cancellation extras.
 */
export function deriveConfirmedLaterStatuses(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>([
    "PREPARING",
    "READY",
    "READY_FOR_PICKUP",
    "READY_TO_SERVE",
    "OUT_FOR_DELIVERY",
    "IN_TRANSIT",
    ...completedCodes,
    "CANCELLED",
    "CANCELED",
    "REFUNDED",
  ]);
}

const CONFIRMED_LATER_STATUSES: ReadonlySet<string> = Object.freeze(
  deriveConfirmedLaterStatuses()
);

/**
 * True when the stored order document is already CLOSED. Accepts the canonical
 * `status.code`, a legacy flat-string status, the stored `terminal` flag, and
 * the refund markers the capture/route lanes already honour
 * (`isOrderTerminalForRouteTransfer`).
 */
function isClosedOrderDoc(order: any): boolean {
  const rawStatus = typeof order?.status === "string" ? order.status : order?.status?.code;
  if (CLOSED_ORDER_STATUSES.has(String(rawStatus || "").toUpperCase())) return true;
  if (order?.status?.terminal === true || order?.terminal === true) return true;
  return isOrderTerminalForRouteTransfer(order).isTerminal;
}

/**
 * PAYMENTS_CONTRACT_SPEC §1 gate: the internal orders/{orderId} doc must
 * EXIST, be UNPAID, and belong to the CALLER before any payable gateway
 * order is minted. 404 for an unknown id, 409 for paid/foreign orders, 503
 * when the check itself is unavailable (fail closed — a checkout that cannot
 * prove ownership never opens).
 *
 * PAY-13: it also RETURNS the order document, because that document — not the
 * request body — is the cart the money is computed from (the KOT builder
 * fulfils `orders/{orderId}.items`).
 *
 * A CLOSED order (cancelled/refunded/delivered/completed/picked up) is refused
 * with 409 ORDER_TERMINAL: a stale "Pay now" retry must never mint a payable
 * gateway order for food nobody will cook. A concurrent cancel AFTER this read
 * is still covered by the late-capture compensation lane, not by this check.
 */
async function assertPayableOrderDoc(
  orderId: string,
  customerId: string
): Promise<Record<string, any>> {
  if (!db || typeof db.collection !== "function") {
    const err: any = new Error("Order verification is temporarily unavailable — please retry checkout.");
    err.statusCode = 503;
    err.code = "ORDER_VERIFY_UNAVAILABLE";
    throw err;
  }
  let snap: any;
  try {
    snap = await db.collection("orders").doc(orderId).get();
  } catch (err: any) {
    console.warn("[Payments] order-doc lookup failed, refusing checkout:", err?.message || err);
    const unavailable: any = new Error("Order verification is temporarily unavailable — please retry checkout (you will not be charged twice).");
    unavailable.statusCode = 503;
    unavailable.code = "ORDER_VERIFY_UNAVAILABLE";
    throw unavailable;
  }
  if (!snap?.exists) {
    const err: any = new Error(`Order ${orderId} not found — start checkout from an existing cart.`);
    err.statusCode = 404;
    err.code = "ORDER_NOT_FOUND";
    throw err;
  }
  const data = (snap.data() || {}) as any;
  const paid =
    data.paymentStatus === "completed" ||
    data["payment.status"] === "completed" ||
    data.payment?.status === "completed";
  if (paid) {
    const err: any = new Error("This order is already paid — refusing to mint a second gateway order.");
    err.statusCode = 409;
    err.code = "ORDER_ALREADY_PAID";
    throw err;
  }
  // Ownership: an authenticated customer may only pay for THEIR order; a
  // guest may only pay an order that carries no other customer's id. Never
  // trust the requested customerId here — the route binds it to the token.
  const owner =
    typeof data.customerId === "string" && data.customerId ? data.customerId : "guest";
  if (owner !== customerId) {
    const err: any = new Error("This order belongs to a different customer — refusing checkout.");
    err.statusCode = 409;
    err.code = "ORDER_NOT_OWNED";
    throw err;
  }
  // Ordering note: this sits AFTER paid and ownership so the pre-existing
  // 404 / ORDER_ALREADY_PAID / ORDER_NOT_OWNED contracts keep their codes — a
  // foreign or already-paid order is still reported as such, never as terminal.
  if (isClosedOrderDoc(data)) {
    const err: any = new Error(
      "This order is closed (cancelled, refunded or already completed) — refusing to mint a new gateway order for it."
    );
    err.statusCode = 409;
    err.code = "ORDER_TERMINAL";
    throw err;
  }
  // Client order creation is disabled. Only an intact server-created online
  // draft may reach Razorpay; a lookalike or edited basket fails closed.
  assertServerOnlineDraft(data, orderId, customerId);
  return data;
}

/**
 * PAY-13 helpers. The ORDER DOCUMENT is the cart: `items`, the coupon and the
 * order type are read from it, normalized to the engine's line shape, and
 * fingerprinted so an idempotent retry can never hand back a gateway order
 * minted for a different cart.
 */
function orderDocRequiredError(): Error {
  const err: any = new Error(
    "Start checkout from an existing cart — this payment attempt names no order to price."
  );
  err.statusCode = 409;
  err.code = "ORDER_REQUIRED";
  return err;
}

function unpriceableOrderError(detail: string): Error {
  const err: any = new Error(`Cannot price this order: ${detail}`);
  err.statusCode = 422;
  err.code = "UNPRICEABLE";
  return err;
}

/** The doc's order type (canonical), falling back to the request's. */
function orderDocType(orderData: any, requested: string): string {
  const raw = String(orderData?.orderType || orderData?.fulfillmentType || "").toLowerCase();
  if (raw === "delivery") return "delivery";
  if (raw === "takeaway" || raw === "pickup") return "takeaway";
  if (raw === "dinein" || raw === "dine_in" || raw === "dine-in") return "dinein";
  return requested;
}

/** Doc items in the pricing engine's validated line shape, or UNPRICEABLE. */
function priceableDocItems(orderData: any): any[] {
  const items = orderData?.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw unpriceableOrderError("the order has no priceable items.");
  }
  return items.map((item: any) => ({
    id: String(item?.lineId || item?.id || item?.productId || ""),
    productId: String(item?.productId || item?.id || ""),
    name: String(item?.name || ""),
    // Shape only: the engine replaces this with the authoritative catalog
    // price. Never used as money on its own.
    price: Number(item?.price ?? item?.unitPrice ?? item?.basePrice ?? 0),
    quantity: Number(item?.quantity) || 1,
    customizations: item?.customizations,
    modifiers: item?.modifiers || item?.selectedAddons,
  }));
}

/** Stable hash of everything that decides the amount for this cart. */
export function cartFingerprintForOrder(
  items: any[],
  couponCode: string | undefined,
  loyaltyPointsToRedeem: number
): string {
  const lines = items.map((item: any) => ({
    id: item?.id || "",
    productId: item?.productId || "",
    quantity: Number(item?.quantity) || 1,
    price: Number(item?.price) || 0,
    customizations: (Array.isArray(item?.customizations) ? item.customizations : []).map(
      (c: any) => [String(c?.id || ""), Number(c?.price) || 0]
    ),
    modifiers: (Array.isArray(item?.modifiers) ? item.modifiers : []).map((m: any) => [
      String(m?.id || ""),
      Number(m?.priceDelta ?? m?.price) || 0,
    ]),
  }));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ lines, couponCode: couponCode || null, loyaltyPointsToRedeem }))
    .digest("hex");
}

/** Internal alias (the exported name exists so retry tests can pre-seed one). */
const cartFingerprint = cartFingerprintForOrder;

/** An open gateway order minted for a cart this order no longer has. */
function paymentIntentCartMismatchError(): Error {
  const err: any = new Error(
    "This cart changed after the payment attempt was created — nothing was charged. Please review your cart and start a new order."
  );
  err.statusCode = 409;
  err.code = "PAYMENT_INTENT_CART_MISMATCH";
  return err;
}

/**
 * P1-M — persist what IS known about a refund whose gateway response carried no
 * usable id, WITHOUT touching any proven-refund accounting.
 *
 * Deliberately merge-only and undefined-free:
 *  - the refund CLAIM is left in place (no second POST can start),
 *  - `refundUncertain` records the attempt for ops + the retry,
 *  - `refundStatus` / `refundId` / `refundedTotalPaise` / the ledger / the fee
 *    release are NOT written, because none of them is proven,
 *  - the request record is marked `reconciliation_required` rather than
 *    `completed`, so a same-key retry refuses instead of re-POSTing.
 */
async function recordUncertainRefund(args: {
  orderRef: any;
  orderId: string;
  razorpayPaymentId: string;
  refundRequestId?: string;
  gatewayKey: string;
  attemptedPaise: number | null;
  reason?: string;
  responseStatus: string | null;
  responseAmount: number | null;
  reqRef: any;
}): Promise<void> {
  const at = Date.now();
  try {
    await args.orderRef.set(
      {
        refundUncertain: {
          attempted: true,
          razorpayPaymentId: args.razorpayPaymentId,
          requestId: args.refundRequestId ?? null,
          gatewayKey: args.gatewayKey,
          amountPaise:
            typeof args.attemptedPaise === "number" && Number.isFinite(args.attemptedPaise)
              ? args.attemptedPaise
              : null,
          responseStatus: args.responseStatus,
          responseAmountPaise: args.responseAmount,
          reason: args.reason ?? null,
          detectedAt: at,
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn(
      `[Payments] uncertain-refund marker write failed for order ${args.orderId}:`,
      err?.message || err
    );
  }

  if (args.reqRef && args.refundRequestId) {
    try {
      await args.reqRef.set(
        {
          status: "reconciliation_required",
          uncertaintyReason: "gateway_response_missing_refund_id",
          gatewayKey: args.gatewayKey,
          detectedAt: at,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } catch (err: any) {
      console.warn(
        `[Payments] uncertain refund-request write failed for ${args.refundRequestId}:`,
        err?.message || err
      );
    }
  }

  // Park where ops already look for unapplied money.
  try {
    await db
      .collection("unmatched_payments")
      .doc(`ump_refund_uncertain_${args.razorpayPaymentId}_${args.refundRequestId || args.gatewayKey}`)
      .set(
        {
          event: "refund_uncertain",
          razorpayPaymentId: args.razorpayPaymentId,
          orderId: args.orderId,
          refundRequestId: args.refundRequestId ?? null,
          gatewayKey: args.gatewayKey,
          amountPaise:
            typeof args.attemptedPaise === "number" && Number.isFinite(args.attemptedPaise)
              ? args.attemptedPaise
              : null,
          responseStatus: args.responseStatus,
          reason: "refund_response_missing_id",
          status: "needs_review",
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(
      `[Payments] uncertain-refund park write failed for ${args.orderId}:`,
      err?.message || err
    );
  }
}

/**
 * P1-I — reconcile an ambiguous mint.
 *
 * The gateway order is created FIRST (Razorpay offers no cancel), so any
 * storage failure afterwards leaves a payable order this server cannot bind.
 * Fail closed here: release the coin funding that backed the mint, write ONE
 * durable reconciliation record for ops, page, and rethrow a retryable 503 so
 * the client retries the SAME idempotency key (which then reaches a persisted
 * intent or is superseded normally). Exposing the order instead is what let a
 * customer pay for an intent that mandatory-intent verification then refused.
 */
/**
 * P1-I / ambiguous-persistence reconciliation.
 *
 * The gateway order is created FIRST (Razorpay offers no cancel), so a storage
 * failure afterwards is ambiguous: the intent may be absent, may be partially
 * written, or may in fact be durably bound (a write that returned 2xx reports
 * success but a read can fail for an unrelated reason). The old code released
 * the mint unconditionally, which could orphan a payable intent that ANOTHER
 * request then reuses.
 *
 * So: re-read first.
 *
 *  - The intent IS bound to this exact gateway order → nothing is wrong. Say so
 *    and let the caller converge on it (it may be reused, never duplicated).
 *  - The read itself fails → persistence cannot be DISPROVEN, so release
 *    nothing: record the mint for ops and refuse. A later retry converges.
 *  - The read succeeds and shows NO binding → proven unbacked: release the mint
 *    for ops, refuse, and never expose it.
 *
 * Nothing here ever hands a payable gateway order to a client.
 */
type MintBindingTruth = "bound" | "absent" | "unknown";

async function readMintBinding(args: {
  intentRef: any;
  razorpayOrderId: string;
}): Promise<{ truth: MintBindingTruth; intent?: any }> {
  if (!args.intentRef || typeof args.intentRef.get !== "function") {
    return { truth: "unknown" };
  }
  try {
    const snap = await args.intentRef.get();
    const stored = (snap?.exists ? snap.data() : null) as any;
    if (!stored) return { truth: "absent" };
    if (stored.razorpayOrderId === args.razorpayOrderId) {
      return { truth: "bound", intent: stored };
    }
    return { truth: "absent" };
  } catch (err: any) {
    console.warn(
      "[Payments] intent read-back failed — persistence cannot be disproved:",
      err?.message || err
    );
    return { truth: "unknown" };
  }
}

export async function recordMintReconciliation(args: {
  razorpayOrderId: string;
  orderId?: string;
  reason: string;
  status: "needs_review" | "persistence_unknown";
  error: any;
}): Promise<void> {
  let writeErr: any = null;
  try {
    await db.collection("payment_intent_reconciliation").doc(slug(args.razorpayOrderId)).set(
      {
        razorpayOrderId: args.razorpayOrderId,
        orderId: args.orderId || null,
        reason: args.reason,
        status: args.status,
        detail: String(args.error?.message || args.error || "").slice(0, 500),
        createdAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } catch (err: any) {
    writeErr = err;
    console.warn(
      `[Payments] unbacked-mint reconciliation write failed (code ${err?.code ?? "unknown"}):`,
      err?.message || err
    );
  }
  let snapErr: any = null;
  try {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Payable gateway order ${args.razorpayOrderId} could not be bound to a durable payment intent (${args.reason}, ${args.status}) — order NOT exposed`,
      orderId: args.orderId,
      errorStack: args.error?.stack,
    });
  } catch (err: any) {
    snapErr = err;
    console.warn(
      `[Payments] unbacked-mint error snapshot failed (code ${err?.code ?? "unknown"}):`,
      err?.message || err
    );
  }
  if (writeErr && snapErr) {
    const writeCode = writeErr?.code ?? "unknown";
    const snapCode = snapErr?.code ?? "unknown";
    console.error(
      `[Payments] unbacked-mint reconciliation AND error snapshot both failed for ${args.razorpayOrderId} (reconciliationCode=${writeCode}, snapshotCode=${snapCode}) — zero durable trace left`,
      { writeMessage: writeErr?.message || writeErr, snapMessage: snapErr?.message || snapErr }
    );
    const failure: any = new Error(
      `Payment reconciliation and alert persistence both failed (reconciliationCode=${writeCode}, snapshotCode=${snapCode}).`
    );
    failure.statusCode = 503;
    failure.code = "PAYMENT_RECONCILIATION_UNAVAILABLE";
    failure.retryAfterMs = 2000;
    failure.writeErrorCode = writeCode;
    failure.snapshotErrorCode = snapCode;
    throw failure;
  }
}

/**
 * Refuse a mint after an ambiguous persistence outcome, preserving whatever
 * state can be proven. Returns "bound" so the caller can converge on an intent
 * that turned out to exist; otherwise throws the retryable 503 after recording.
 */
async function refuseAmbiguousMint(args: {
  intentRef: any;
  razorpayOrderId: string;
  orderId?: string;
  reason: string;
  error: any;
}): Promise<{ bound: true; intent: any }> {
  const binding = await readMintBinding({
    intentRef: args.intentRef,
    razorpayOrderId: args.razorpayOrderId,
  });
  if (binding.truth === "bound") {
    // Persistence is PROVEN: do not record a failure or release anything.
    console.warn(
      `[Payments] intent write reported an error for ${args.razorpayOrderId} but the binding IS durable — converging on it`
    );
    return { bound: true, intent: binding.intent };
  }
  await recordMintReconciliation({
    razorpayOrderId: args.razorpayOrderId,
    orderId: args.orderId,
    reason: args.reason,
    // An unreadable read proves nothing, so it must not be treated as "the
    // intent is gone" by whoever clears these records.
    status: binding.truth === "unknown" ? "persistence_unknown" : "needs_review",
    error: args.error,
  });
  const refused: any = new Error(
    "Payment service is temporarily unavailable — please retry checkout (you will not be charged twice)."
  );
  refused.statusCode = 503;
  refused.code = "PAYMENT_INTENT_UNAVAILABLE";
  refused.retryAfterMs = 2000;
  throw refused;
}

/**
 * P1-I — the capture-side availability gate lives in `captureFulfillment.ts`
 * so the client verify channel and the `payment.captured` webhook run the SAME
 * first-capture decision. See `guardCaptureFulfillment`.
 */

/**
 * W9-R6-F1 — stand the OPS side of a capture down after THIS channel settled it.
 *
 * The scheduled capture-recovery sweep retires the parked
 * `unmatched_payments/ump_gate_<payment>` escalation case and the order's
 * `captureStall` counter for the rows it settles. A channel that settles the
 * same capture first (client verify, or the `payment.captured` webhook) leaves
 * the gate terminal — so the row leaves every recoverable lane and no sweep ever
 * re-reads it — while the ops case stays `needs_review` with a live alert and
 * the stall counter keeps paging. Staff then read a stale page telling them to
 * refund money that is already back, or to decide on an order that is already
 * confirmed and cooking.
 *
 * Lazily imported (the recovery module pulls the scheduler/alert graph that the
 * hot payment path does not need) and TOTAL: every fault is logged and
 * swallowed, because this runs AFTER the money decision and must never change or
 * fail it. The imported helper is itself fresh-read guarded and idempotent.
 */
async function settleCaptureOpsAfterChannelOutcome(
  orderId: string,
  paymentId: string,
  outcome: "confirmed" | "compensated"
): Promise<void> {
  try {
    const { settleCaptureOpsAfterChannelOutcome: settleOps } = await import("./captureRecovery");
    await settleOps(orderId, paymentId, outcome);
  } catch (err: any) {
    console.warn(
      `[Payments] ops stand-down after ${outcome} failed for order ${orderId} ` +
        `(payment ${paymentId}) — money outcome unchanged:`,
      err?.message || err
    );
  }
}

/**
 * Settle the coupon slot of a capture whose sale will not happen (refund issued,
 * refund resumed, refund already done, or money held for a cancelled order).
 *
 * Total by design: the money decision is already made when this runs, so a
 * coupon bookkeeping fault must never turn a 409/200 into a provider retry or
 * hide the refund behind an exception. A fault is raised as a high-severity
 * snapshot instead of being swallowed (`flag-never-fail-payment`).
 */
async function settleTerminalCaptureCoupon(
  orderId: string,
  orderData: Record<string, any> | null | undefined,
  refundProven: boolean
): Promise<void> {
  // Only a PROVEN refund releases the slot (see webhookHandler twin).
  if (!refundProven) return;
  try {
    const intentId =
      typeof orderData?.couponIntentId === "string" ? orderData.couponIntentId : undefined;
    // `settleCouponOnTerminalRefund` is a no-op ("none") when the order has no
    // redemption, so no extra guard read is needed here.
    await settleCouponOnTerminalRefund(orderId, intentId, Date.now(), { refundProven: true });
  } catch (err: any) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Coupon settlement failed for a terminal capture on order ${orderId} — coupon usage may be unsettled (${err?.message || err})`,
      orderId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
}

/**
 * Late-capture handling for a terminal order re-detected INSIDE
 * `finishVerifiedPayment`'s transaction. The pre-split branch in
 * `verifyPayment` is the only other place this runs, and it decides from a
 * snapshot taken BEFORE `guardCaptureFulfillment`: a cancel that commits
 * after that read sails past it (`already_confirmed` from the gate), and
 * `finishVerifiedPayment` then refuses with ORDER_TERMINAL — previously
 * with no refund, no park, no marker and no coupon settlement, while the
 * customer's capture sat unaccounted. This mirrors the pre-split branch
 * exactly (shared `refundLateCaptureOnCancelledOrder`, deterministic
 * `ump_term_<payment>` park, coupon settlement only on proven refund,
 * reconciliation marker) and is idempotent on the same identities. It
 * must run AFTER the deciding transaction commits — the helpers do their
 * own reads/writes and `autoRefund`'s — never inside it. Never confirms.
 */
async function handleTerminalLateCapture(args: {
  orderRef: any;
  orderId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  orderData: Record<string, any> | null | undefined;
  capturedAmountPaise?: number;
  terminalReason?: string | null;
  orderStatus?: string | null;
}): Promise<void> {
  const isRefunded =
    args.terminalReason === "capture_on_refunded_order" ||
    String(args.orderStatus || "").toUpperCase() === "REFUNDED";
  const orderStatus =
    String(args.orderStatus || "").toUpperCase() ||
    (isRefunded ? "REFUNDED" : "CANCELLED");
  let lateCaptureRefunded = false;
  let lateCaptureRefundId: string | null = null;
  let lateCaptureParkReason: string | null = null;
  if (!isRefunded && isCancelledOrderStatusCode(orderStatus)) {
    try {
      const { refundLateCaptureOnCancelledOrder } = await import("./lateCaptureRefund");
      const outcome: any = await refundLateCaptureOnCancelledOrder({
        orderId: args.orderId,
        razorpayPaymentId: args.razorpayPaymentId,
        razorpayOrderId: args.razorpayOrderId,
        capturedAmountPaise:
          typeof args.capturedAmountPaise === "number" ? args.capturedAmountPaise : null,
        source: "verify_capture_after_cancellation",
      });
      lateCaptureRefunded = outcome.refunded === true;
      lateCaptureRefundId = outcome.refunded ? outcome.refundId : null;
      lateCaptureParkReason = outcome.parkReason ?? null;
    } catch (err: any) {
      // The shared helper is total by design; if it ever threw, the park and
      // marker below still owe ops an artifact — never lose them to the throw.
      lateCaptureParkReason = "late_capture_refund_failed";
      console.warn(
        `[Payments] late-capture handling threw for ${args.razorpayPaymentId}:`,
        err?.message || err
      );
    }
  }
  await captureErrorSnapshot({
    source: "payments",
    severity: lateCaptureRefunded ? "medium" : "high",
    message: lateCaptureRefunded
      ? `Captured payment ${args.razorpayPaymentId} landed on ${orderStatus} order ${args.orderId} - automatically refunded, no confirmation`
      : `Captured payment ${args.razorpayPaymentId} landed on ${orderStatus} order ${args.orderId} - parked in unmatched_payments, no confirmation`,
    orderId: args.orderId,
    razorpayPaymentId: args.razorpayPaymentId,
  }).catch(() => undefined);
  try {
    await db.collection("unmatched_payments").doc(`ump_term_${args.razorpayPaymentId}`).set(
      {
        eventId: `verify_${args.razorpayPaymentId}`,
        event: "verify_payment",
        razorpayPaymentId: args.razorpayPaymentId,
        razorpayOrderId: args.razorpayOrderId,
        orderId: args.orderId,
        amount: typeof args.capturedAmountPaise === "number" ? args.capturedAmountPaise / 100 : null,
        currency: "INR",
        claimedOrderId: args.orderId,
        receivedAt: FieldValue.serverTimestamp(),
        status: lateCaptureRefunded ? "auto_refunded" : "needs_review",
        reason:
          lateCaptureParkReason ||
          (isRefunded ? "capture_on_refunded_order" : "capture_on_cancelled_order"),
        ...(lateCaptureRefunded ? { autoRefundId: lateCaptureRefundId } : {}),
        orderStatus,
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn(
      `[Payments] terminal-capture park failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Terminal-capture park failed for order ${args.orderId} (payment ${args.razorpayPaymentId}) — manual reconciliation required`,
      orderId: args.orderId,
      razorpayPaymentId: args.razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
  await settleTerminalCaptureCoupon(args.orderId, args.orderData, lateCaptureRefunded || isRefunded);
  await markOrderReconciliation(args.orderRef, {
    state: "payment_review",
    reason: isRefunded ? "capture_on_refunded_order" : "capture_on_cancelled_order",
    razorpayPaymentId: args.razorpayPaymentId,
  });
}

/**
 * P1-I — is the cart still sellable RIGHT NOW?
 *
 * Razorpay orders stay payable for their whole TTL, and a reused idempotency
 * intent hands that live order straight back. The recheck must therefore read
 * the catalogue fresh and raise the SAME typed `ITEM_UNAVAILABLE` refusal the
 * first attempt would have.
 *
 * It deliberately does NOT re-run `calculateOrderPricing`: that needs the full
 * money inputs, and a delivery intent can only be priced with a persisted
 * courier quote. Re-pricing here refused EVERY ordinary delivery retry (a
 * dropped connection, a refresh mid-payment) with DELIVERY_FEE_REQUIRED even
 * though nothing was unavailable. The catalogue probe checks exactly the thing
 * this gate exists for — can the kitchen still cook these lines — without
 * re-deciding the amount the customer is already paying.
 */
async function assertCartStillSellable(args: {
  items: any[];
  branchId: string;
  orderType: string;
  orderId?: string;
}): Promise<void> {
  try {
    await assertCatalogLinesSellable(args.items);
  } catch (err: any) {
    if (err?.code === "ITEM_UNAVAILABLE") {
      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Payable intent refused on reuse: the cart is no longer sellable (${err.message})`,
        orderId: args.orderId,
        branchId: args.branchId,
      }).catch(() => undefined);
    }
    throw err;
  }
}

/**
 * Loads the SERVER-WRITTEN payment intent for a Razorpay order id. This is
 * the authoritative binding rzp order -> internal orderId -> server-priced
 * amount (PAYMENTS_CONTRACT_SPEC §2). Returns null when nothing trustworthy
 * is stored — never a client-written doc (the razorpayOrderId field must
 * match exactly, so a datastore query shim returning junk is ignored).
 *
 * Exported for the `payment.captured` / `order.paid` webhook, which needs the
 * same server-truth amount when an order doc carries no stored total (C03/B8:
 * never confirm an amount the server cannot prove).
 */
export async function loadPaymentIntent(razorpayOrderId: string): Promise<any | null> {
  if (!razorpayOrderId || !db || typeof db.collection !== "function") return null;
  try {
    const snap = await db
      .collection("payment_intents")
      .where("razorpayOrderId", "==", razorpayOrderId)
      .limit(1)
      .get();
    const doc = snap?.docs?.[0];
    const data = (doc ? (doc.data() as any) : undefined) as any;
    if (!data || data.razorpayOrderId !== razorpayOrderId) return null;
    return data;
  } catch (err: any) {
    console.warn("[Payments] payment-intent lookup failed:", err?.message || err);
    return null;
  }
}

/**
 * Grill-Coins redemption gate for checkout (D31-D33).
 *
 * The launch customer app shows no loyalty balance and pins
 * `loyaltyPointsToRedeem` to 0, so redemption is a NON-LAUNCH feature: any
 * non-zero request is refused with a typed 409 before a gateway order is
 * minted, before a reservation exists, and before pricing can apply a coin
 * discount. Keeping the refusal here — one place, synchronous, ahead of every
 * money decision — is what makes "no coin code runs on the payment path" true
 * rather than aspirational.
 *
 * A zero (or absent) redemption returns 0, which is the ordinary launch path.
 * Flipping `config.loyalty.redemptionEnabled` is the single switch that would
 * re-enable the feature; the pre-existing balance/cap validation is preserved
 * behind it so a future launch does not silently trust a client count.
 */
export function resolveRedeemableCoins(
  customerId: string,
  requested: unknown,
): number {
  const want =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.floor(requested)
      : 0;
  if (want <= 0) return 0;
  if (!config.loyalty.redemptionEnabled) {
    const disabled: any = new Error(
      "Grill-Coins redemption is not available at the moment — please complete checkout without redeeming points."
    );
    disabled.statusCode = 409;
    disabled.code = "COIN_REDEMPTION_DISABLED";
    throw disabled;
  }
  // Feature enabled: the balance is still server-checked, never trusted. The
  // caller awaits `verifyRedeemableCoinBalance` for the authoritative count.
  //
  // Until the reservation/debit gate is actually wired into the payment path
  // (reserve at intent, debit at capture), enabling the flag would grant the
  // 20% coin discount with NO funding behind it. Fail closed instead of
  // silently paying out an unfunded discount.
  const unwired: any = new Error(
    "Grill-Coins redemption is not available yet — please complete checkout without redeeming points."
  );
  unwired.statusCode = 409;
  unwired.code = "COIN_REDEMPTION_DISABLED";
  throw unwired;
  return want;
}

/**
 * Balance check for a redemption when the feature is deliberately enabled.
 * Unreachable at launch (the gate above refuses first), kept so re-enabling
 * cannot reintroduce the "claim 20% off with zero balance" hole.
 */
export async function verifyRedeemableCoinBalance(
  customerId: string,
  coins: number
): Promise<void> {
  const want = Math.max(0, Math.floor(Number(coins) || 0));
  if (want <= 0) return;
  let balance = 0;
  if (customerId && customerId !== "guest" && db && typeof db.collection === "function") {
    try {
      const snap = await db.collection("customers").doc(customerId).get();
      const raw = snap.exists ? (snap.data() as any)?.loyaltyPoints : undefined;
      balance = Math.max(0, Math.floor(Number(raw) || 0));
    } catch (err: any) {
      console.warn("[Payments] loyalty balance lookup failed:", err?.message || err);
      const refused: any = new Error(
        "Could not verify your Grill Coins balance — please retry checkout without redeeming points."
      );
      refused.statusCode = 503;
      throw refused;
    }
  }
  if (want > balance) {
    const err: any = new Error(
      `You only have ${balance} Grill Coins — please lower the redemption or earn more before retrying.`
    );
    err.statusCode = 400;
    err.code = "COINS_INSUFFICIENT";
    throw err;
  }
}

/**
 * Loop 63/120: trusted confirm-time redemption lookup. Reads the
 * server-written payment_intents doc by Razorpay order id — never the
 * client-created order doc. Returns null when nothing was redeemed (the
 * common case) or the lookup fails (callers skip debit, never fail pay).
 */
export async function resolveIntentRedemption(
  razorpayOrderId: string
): Promise<{ customerId: string; coins: number } | null> {
  if (!razorpayOrderId || !db || typeof db.collection !== "function") return null;
  try {
    const snap = await db
      .collection("payment_intents")
      .where("razorpayOrderId", "==", razorpayOrderId)
      .limit(1)
      .get();
    const doc = snap?.docs?.[0];
    const data = (doc ? (doc.data() as any) : undefined) as any;
    if (!data) return null;
    // pricing.loyaltyDiscount is rupees at 1pt = ₹1, server-computed at
    // intent from the Loop-62-verified amount — it IS the redeemed count.
    const coins = Math.floor(Number(data?.pricing?.loyaltyDiscount) || 0);
    const customerId =
      typeof data?.customerId === "string" ? data.customerId : "";
    if (!customerId || coins <= 0) return null;
    return { customerId, coins };
  } catch (err: any) {
    // Fail-closed: intent redemption failure must not silently skip coin debit.
    // Log HIGH severity and rethrow so the caller handles it (createPaymentOrder will 503).
    console.error("[Payments] intent redemption lookup failed:", err?.message || err);
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Intent redemption lookup failed: ${err?.message || err}`,
    }).catch(() => undefined);
    throw new Error(`Intent redemption lookup failed: ${err?.message || err}`);
  }
}

/**
 * Payment-intent reuse contract (lane 7).
 *
 * The stored intent is the server-written binding gatewayOrder -> internal
 * orderId. Returning it for a DIFFERENT internal order would only surface at
 * `verifyPayment` (409 ORDER_MISMATCH) — after the customer's money moved, as
 * happens when the client mints a new internal order after a modal dismiss or
 * a reload while the basket fingerprint (and so the idempotency key) stays the
 * same. A live reused intent is therefore handed out ONLY to the order it is
 * bound to; a missing/corrupt binding is refused, never guessed.
 *
 * Expiry is decided first: an expired lease holds no live binding, so the
 * freshly minted order supersedes it (this is also what makes the 24h TTL
 * effective — the lost-claim path used to resurrect the stale winner).
 */
function hasUsableGatewayIntent(intent: any): boolean {
  // STRICT numeric amount: a numeric string/boolean is a corrupt money field,
  // not a reusable total (the pre-existing read-hit gate is strict too).
  const paise = intent?.amountPaise;
  return (
    typeof intent?.razorpayOrderId === "string" &&
    intent.razorpayOrderId.length > 0 &&
    typeof paise === "number" &&
    Number.isFinite(paise) &&
    paise > 0
  );
}

function isIntentExpired(intent: any): boolean {
  const expiresAtMs = Number(intent?.expiresAtMs);
  // A non-finite lease is corrupt, not live: it must never be reused.
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now();
}

function intentBoundOrderId(intent: any): string {
  return typeof intent?.orderId === "string" ? intent.orderId : "";
}

/** Refusal is a typed, metadata-free 409: no stored ids leak to the client. */
function paymentIntentOrderMismatchError(): Error {
  const err: any = new Error(
    "This checkout cannot reuse an earlier payment attempt for a different order. Nothing was charged — please review your cart and start a new order."
  );
  err.statusCode = 409;
  err.code = "PAYMENT_INTENT_ORDER_MISMATCH";
  return err;
}

/**
 * A legacy caller that names no internal order keeps today's behaviour (the
 * intent itself is the only binding it has). Once an internal order is named,
 * the live intent must match it exactly.
 */
function assertIntentBoundToOrder(intent: any, orderId?: string): void {
  if (!orderId) return;
  if (intentBoundOrderId(intent) !== orderId) throw paymentIntentOrderMismatchError();
}

function newOrderResponse(args: {
  razorpayOrderId: string;
  amountPaise: number;
  receipt: string;
  pricing: any;
}) {
  return {
    razorpayOrderId: args.razorpayOrderId,
    amountPaise: args.amountPaise,
    amountRupees: args.pricing.grandTotal,
    // Legacy aliases (PAYMENTS_CONTRACT_SPEC §1): `orderId` here is the
    // GATEWAY order id (what old checkout code read), `amount` is rupees.
    orderId: args.razorpayOrderId,
    amount: args.pricing.grandTotal,
    currency: ORDER_CURRENCY,
    receipt: args.receipt,
    pricing: args.pricing,
    keyId: getRazorpayKeyId(),
  };
}

function reusedIntentResponse(intent: any) {
  return {
    razorpayOrderId: intent.razorpayOrderId,
    amountPaise: intent.amountPaise,
    amountRupees: intent.amountPaise / 100,
    // Legacy aliases (PAYMENTS_CONTRACT_SPEC §1) — same shape as a fresh order.
    orderId: intent.razorpayOrderId,
    amount: intent.amountPaise / 100,
    currency: ORDER_CURRENCY,
    receipt: intent.receipt,
    pricing: intent.pricing,
    keyId: getRazorpayKeyId(),
    reused: true as const,
  };
}

type LostClaimResolution =
  | { kind: "reuse"; intent: any }
  | { kind: "superseded" }
  | { kind: "mismatch" }
  | { kind: "unreadable" };

/**
 * Replaces an EXPIRED intent with the freshly minted one, keeping the prior
 * gateway id for audit. Transactional so an intent that became live while we
 * were deciding is never overwritten (the caller re-reads and re-applies the
 * live-binding rule).
 */
async function supersedeExpiredIntent(
  intentRef: any,
  freshIntent: Record<string, any>,
  prior: any
): Promise<boolean> {
  const supersededId = typeof prior?.razorpayOrderId === "string" ? prior.razorpayOrderId : null;
  const doc = { ...freshIntent, supersedes: supersededId };
  if (db && typeof (db as any).runTransaction === "function") {
    return !!(await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(intentRef);
      const current = snap && snap.exists ? snap.data() : null;
      if (current && hasUsableGatewayIntent(current) && !isIntentExpired(current)) return false;
      tx.set(intentRef, doc);
      return true;
    }));
  }
  // No transactional datastore: a blind overwrite could clobber an intent that
  // became live concurrently, so fail closed (caller re-reads → 503).
  return false;
}

/**
 * Lost the `create()` claim race: converge on the winner, but never on a
 * winner that belongs to another internal order.
 */
async function resolveLostClaim(args: {
  intentRef: any;
  freshIntent: Record<string, any>;
  orderId?: string;
}): Promise<LostClaimResolution> {
  const { intentRef, freshIntent, orderId } = args;
  let winner: any;
  try {
    const snap = await intentRef.get();
    winner = snap && snap.exists ? snap.data() : null;
  } catch {
    return { kind: "unreadable" };
  }
  if (!hasUsableGatewayIntent(winner)) return { kind: "unreadable" };

  if (isIntentExpired(winner)) {
    let superseded = false;
    try {
      superseded = await supersedeExpiredIntent(intentRef, freshIntent, winner);
    } catch {
      // Transaction contention/abort must not escape as an unclassified 500:
      // fail closed to the existing 503 retry-same-key path.
      return { kind: "unreadable" };
    }
    if (superseded) {
      return { kind: "superseded" };
    }
    try {
      const again = await intentRef.get();
      const next = again && again.exists ? again.data() : null;
      if (!hasUsableGatewayIntent(next) || isIntentExpired(next)) return { kind: "unreadable" };
      if (orderId && intentBoundOrderId(next) !== orderId) return { kind: "mismatch" };
      return { kind: "reuse", intent: next };
    } catch {
      return { kind: "unreadable" };
    }
  }

  if (orderId && intentBoundOrderId(winner) !== orderId) return { kind: "mismatch" };
  return { kind: "reuse", intent: winner };
}

/**
 * Review 5 finding 2 — compensate a DEFINITIVE gateway refusal of a coupon
 * checkout.
 *
 * The coupon slot is reserved and `paymentStarted` is fenced BEFORE the mint.
 * A 4xx/validation refusal proves Razorpay created no order, so the slot and
 * the fence can be returned. A timeout/5xx/network outcome does NOT prove that:
 * the gateway may have created a payable order, so the caller must leave the
 * reservation for retry/TTL (never release on an ambiguous mint).
 *
 * Slot release, the order fence and the audit row commit in ONE transaction so
 * a crash cannot leave a released coupon with a still-fenced order (or vice
 * versa). Best-effort relative to the original error: a compensation fault is
 * alerted, but the caller still surfaces the gateway refusal.
 */
async function compensateDefinitiveCouponMintFailure(args: {
  orderId: string;
  idempotencyKey: string;
  gatewayStatus: number;
  errorMessage: string;
  clearPaymentStarted: boolean;
}): Promise<void> {
  try {
    await db.runTransaction(async (tx: any) => {
      // Read the fence BEFORE the release writes (Firestore read-before-write).
      const orderRef = db.collection("orders").doc(args.orderId);
      const orderSnap = args.clearPaymentStarted ? await tx.get(orderRef) : null;

      const released = await releaseCouponRedemption(
        {
          orderId: args.orderId,
          paymentIntentId: args.idempotencyKey,
          reason: "gateway_mint_refused",
        },
        { tx, suppressAlert: true }
      );
      if (released.failed) {
        throw new Error("coupon release failed during failed-mint compensation");
      }
      if (!released.released) return;

      let fenceCleared = false;
      if (args.clearPaymentStarted && orderSnap?.exists) {
        const live = (orderSnap.data() || {}) as any;
        // Only clear the fence this attempt set: the order must still name the
        // SAME intent and be fenced. A concurrent retire/re-mint wins.
        if (
          live?.onlineDraft?.paymentStarted === true &&
          live?.couponIntentId === args.idempotencyKey
        ) {
          tx.set(
            orderRef,
            { onlineDraft: { ...live.onlineDraft, paymentStarted: false } },
            { merge: true }
          );
          fenceCleared = true;
        }
      }

      const digest = crypto
        .createHash("sha256")
        .update(args.idempotencyKey)
        .digest("hex")
        .slice(0, 24);
      tx.set(
        db.collection("payment_audits").doc(`aud_mint_${args.orderId}_${digest}`),
        {
          orderId: args.orderId,
          action: "coupon_released_after_gateway_refusal",
          gatewayStatus: args.gatewayStatus,
          paymentIntentHash: digest,
          // The provider's message is not copied into the brand-readable audit
          // row; a hash + length keeps it correlatable without leaking text.
          errorMessageHash: crypto
            .createHash("sha256")
            .update(args.errorMessage)
            .digest("hex")
            .slice(0, 32),
          errorMessageLength: args.errorMessage.length,
          fenceCleared,
          reason: "gateway_mint_refused",
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  } catch (err: any) {
    console.warn(
      "[Payments] failed-mint coupon compensation failed:",
      err?.message || err
    );
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Coupon slot/fence compensation failed after a ${args.gatewayStatus} gateway refusal for order ${args.orderId} — release it manually`,
      errorStack: err?.stack,
      orderId: args.orderId,
    }).catch(() => undefined);
  }
}

/**
 * Creates a Razorpay server order with authoritative price calculation and route notes.
 */
export async function createPaymentOrder(params: CreateOrderParams) {
  // ZERO-MOCK production guard: a production process must never mint an
  // `order_mock_*` payable id, no matter how the config object got flipped.
  assertLivePaymentsContext("createPaymentOrder");

  // PAY-13: the ORDER DOCUMENT is the cart. `params.items` is accepted for
  // wire compatibility and IGNORED — pricing a request body while the kitchen
  // cooks the order document is how one cheap item could pay for ten burgers.
  const orderData = params.orderId
    ? await assertPayableOrderDoc(params.orderId, params.customerId)
    : null;
  if (!orderData) throw orderDocRequiredError();

  // P-74: fail-closed age gate where `dateOfBirth` exists on users/{uid} or
  // customers/{uid}. Runs before outlet/intent reuse/gateway calls so an
  // under-18 or unverifiable profile cannot mint or reuse a payable order.
  await assertCustomerAgeAllowed(params.customerId);

  // PAY-15: the branch comes from the ORDER too. It decides the packaging fee
  // and the Route transfer target, so a request branch must never move money.
  // The doc's branch wins; its store mapping is the only fallback.
  const branchId = await resolveOrderBranchForPayment(orderData);
  // F2 (staging 2026-11-21, Test 9): a closed outlet must not mint a payable
  // gateway order. Checked BEFORE the idempotency lookup and before ANY mint —
  // a reused intent is a live payable order too, so the refusal has to cover
  // the retry path as well. The order doc names the storefront the customer
  // read; `branchId` is only the fallback when the doc carries no store.
  const docStoreId =
    (typeof orderData.storeId === "string" && orderData.storeId.trim()) ||
    (typeof orderData.store?.id === "string" && orderData.store.id.trim()) ||
    "";
  const storefront = await assertOutletOpenForOnlineOrders({ storeId: docStoreId, branchId });
  const orderType = orderDocType(orderData, params.orderType) as
    | "delivery"
    | "takeaway"
    | "dinein";
  const cartItems = priceableDocItems(orderData);
  // The server draft is the offer authority too. A payment request cannot add
  // a body-only coupon that the draft never validated or bound to this basket.
  const couponCode =
    typeof orderData.couponCode === "string" && orderData.couponCode.trim()
      ? orderData.couponCode
      : undefined;

  // Grill-Coins redemption is DISABLED for launch (D31-D33). The customer app
  // pins `loyaltyPointsToRedeem` to 0, so a non-zero request can only come from
  // a stale client, a replayed body, or a direct caller — and the launch server
  // must refuse it rather than run a reservation/debit path nobody can
  // legitimately reach. Refused BEFORE any gateway order is minted, before any
  // reservation is created, and before pricing can apply a coin discount.
  //
  // A zero redemption keeps the exact pre-existing behaviour: the value flows
  // into the cart fingerprint (so cached retries stay honest) and the pricing
  // engine's own `loyaltyPointsToRedeem > 0` guard leaves the bill untouched.
  const loyaltyPointsToRedeem = resolveRedeemableCoins(
    params.customerId,
    params.loyaltyPointsToRedeem,
  );

  // Everything that decides money for THIS cart, so a retry can prove it is
  // still paying for the same thing.
  const fingerprint = cartFingerprint(cartItems, couponCode, loyaltyPointsToRedeem);

  // P1-H: the balance CHECK above only proves the coins exist right now. The
  // RESERVATION below (written with the intent) is what makes them unavailable
  // to a second checkout, so one balance can never back two payable discounts.
  // A reused intent keeps its existing reservation.
  //
  // The reservation amount is decided AFTER pricing, from the effective
  // `pricing.loyaltyDiscount` (1 coin = ₹1, capped at 20% of the food
  // subtotal) — see `coinsForDiscountRupees`. Reserving the REQUESTED count
  // locked coins the customer never spent (ask 100 on a ₹100 cart, get a ₹20
  // discount, and 100 were held), which is how a balance of 100 ended up with
  // 100 debited for a ₹20 discount.

  // Idempotent retries: same key returns the already-open gateway order
  // instead of minting a second payable order (double-charge risk).
  // Bounded by a 24h TTL: Razorpay orders expire and catalog prices move,
  // so a days-old intent must never resurrect a stale total. The client's
  // fingerprint (items+prices+promo+loyalty+tip) already scopes the key to
  // one basket; the TTL scopes it in time. Numeric createdAtMs/expiresAtMs
  // (not serverTimestamp sentinels) so the age check reads without a
  // toMillis trap.
  //
  // P1-F: the intent is MANDATORY, so the key is never optional. A caller that
  // omits it gets a SERVER-GENERATED key derived from the order + cart
  // fingerprint (not a timestamp): retries of the same checkout still converge
  // on the same intent, and no payable gateway order can exist without a
  // durable server binding. (The old key-less path minted exactly the orphan
  // gateway order the exploit consumed.)
  const INTENT_TTL_MS = PAYMENT_INTENT_TTL_MS;
  const idempotencyKey =
    typeof params.idempotencyKey === "string" && params.idempotencyKey.trim()
      ? params.idempotencyKey.trim()
      : `srv_${crypto
          .createHash("sha256")
          .update(
            JSON.stringify([
              params.orderId ?? "",
              cartFingerprint(cartItems, couponCode, loyaltyPointsToRedeem),
              params.customerId ?? "",
            ])
          )
          .digest("hex")
          .slice(0, 40)}`;
  const checkReturn = async (candidate:any, fresh?:any) => {
    await assertOutletOpenForOnlineOrders({storeId:docStoreId,branchId});
    if (!(couponCode || candidate?.pricing?.discount > 0)) return candidate;
    const slotId = couponRedemptionId(params.orderId!);
    const slotRef = db.collection('coupon_redemptions').doc(slotId);
    const keyRef = db.collection('payment_intents').doc(idempotencyKey);
    const refused = () => Object.assign(new Error('This discount is no longer bound to this payment attempt.'), {statusCode:409,code:'COUPON_GATEWAY_MISMATCH'});
    // An expired stored intent with no fresh mint in hand is retryable, not a
    // mismatch: the client starts a fresh checkout attempt (new mint reaches
    // the supersede path below). Typed so routes/clients can branch on it.
    const expiredRetryable = () => Object.assign(new Error('This payment attempt has expired — please start a fresh checkout attempt.'), {statusCode:409,code:'PAYMENT_INTENT_EXPIRED',retryable:true});
    return db.runTransaction(async tx => {
      const existing = (await tx.get(keyRef)).data();
      const slot = (await tx.get(slotRef)).data();
      // Supersede: the stored intent is past its TTL and this call carries a
      // freshly minted gateway order for the same key. The expired intent must
      // not be validated against the slot/binding (it can never pass), so the
      // FRESH intent is checked instead and then replaces it atomically below.
      const superseding = !!(existing && fresh && isIntentExpired(existing) && typeof fresh.razorpayOrderId === 'string' && fresh.razorpayOrderId && fresh.razorpayOrderId !== existing.razorpayOrderId);
      const intent = superseding ? fresh : (existing || fresh);
      if (!intent || !slot || slot.status !== 'reserved' || slot.orderId !== params.orderId || slot.customerId !== params.customerId || slot.paymentIntentId !== idempotencyKey || slot.code !== couponCode?.trim().toUpperCase() || intent.orderId !== slot.orderId || intent.cartFingerprint !== fingerprint || Math.round(slot.discount*100) !== Math.round(intent.pricing.discount*100)) throw refused();
      if (isIntentExpired(intent)) {
        if (existing && isIntentExpired(existing) && !superseding) throw expiredRetryable();
        throw refused();
      }
      const gatewayOrderId = intent.razorpayOrderId;
      const generation = {slotId,orderId:slot.orderId,gatewayOrderId,version:slot.version,code:slot.code,customerId:slot.customerId};
      const bindingRef = db.collection('coupon_gateway_bindings').doc(gatewayOrderId);
      if (superseding) {
        // The slot must still name the expired gateway order (or none): a slot
        // already bound to a DIFFERENT live gateway order is a true mismatch.
        if (slot.gatewayOrderId && slot.gatewayOrderId !== existing.razorpayOrderId) throw refused();
        if (!Number.isSafeInteger(slot.version)) throw refused();
        const priorBinding = (await tx.get(bindingRef)).data();
        if (priorBinding && (priorBinding.slotId !== slotId || priorBinding.gatewayOrderId !== gatewayOrderId || priorBinding.version !== slot.version)) throw refused();
        const supersededIntent = {...fresh,couponSlot:generation,supersedes: typeof existing.razorpayOrderId === 'string' ? existing.razorpayOrderId : null};
        tx.set(bindingRef,generation,{merge:true});
        // The replacement intent is minted with a FRESH full intent TTL, but the
        // coupon slot keeps the expiry set at the FIRST mint (intent TTL + slack),
        // so a payable intent could outlive its own hold: from that moment the
        // slot stopped counting toward the cap, a competitor could take the last
        // slot, and the eventual capture was only FLAGGED (`commit_after_expiry`)
        // after the discount had already been granted. Extend the hold to the
        // replacement intent's lifetime.
        const slotExpiresMs = Number(slot.expiresAtMs);
        const extendedExpiresMs = Math.max(
          Number.isFinite(slotExpiresMs) ? slotExpiresMs : 0,
          Date.now() + COUPON_RESERVATION_TTL_MS
        );
        tx.set(slotRef,{gatewayOrderId,expiresAtMs:extendedExpiresMs},{merge:true});
        tx.set(db.collection('coupon_obligations').doc(slotId),generation,{merge:true});
        tx.set(keyRef,supersededIntent);
        return supersededIntent;
      }
      if (existing) {
        const binding = (await tx.get(bindingRef)).data();
        if (!binding || slot.gatewayOrderId !== gatewayOrderId || binding.version !== slot.version || binding.slotId !== slotId || binding.gatewayOrderId !== gatewayOrderId || (!fresh && gatewayOrderId !== candidate.razorpayOrderId)) throw refused();
      } else {
        if (slot.gatewayOrderId || !fresh || !Number.isSafeInteger(slot.version)) throw refused();
        tx.create(bindingRef,generation);
        tx.set(slotRef,{gatewayOrderId},{merge:true});
        tx.set(db.collection('coupon_obligations').doc(slotId),generation,{merge:true});
        tx.create(keyRef,{...intent,couponSlot:generation});
      }
      return intent;
    });
  };
  if (db && typeof db.collection === "function") {
    // The binding refusal is decided OUTSIDE the lookup try/catch: a mismatch
    // is a proven 409, not an unavailable-service 503.
    let reusableIntent: any = null;
    let corruptIntent = false;
    try {
      const prior = await db.collection("payment_intents").doc(idempotencyKey).get();
      // Require a real stored order id AND sane numeric totals — ghost docs
      // or corrupted amounts (string/NaN) must not short-circuit into a
      // checkout for the wrong total.
      const data = (prior.exists ? (prior.data() as any) : undefined) as any;
      const storedPaise = data?.amountPaise;
      const expiresAtMs = Number(data?.expiresAtMs);
      if (
        typeof data?.razorpayOrderId === "string" &&
        data.razorpayOrderId.length > 0 &&
        typeof storedPaise === "number" &&
        Number.isFinite(storedPaise) &&
        storedPaise > 0 &&
        Number.isFinite(expiresAtMs) &&
        expiresAtMs > Date.now()
      ) {
        reusableIntent = data;
      } else if (prior.exists && data && !isIntentExpired(data)) {
        // Present, not expired, but its gateway id/amount is corrupt. Never
        // mint behind an unreadable binding: that strands one gateway order
        // per retry. Refuse before the mint (same 503 retry contract).
        corruptIntent = true;
      }
    } catch (err: any) {
      // Fail CLOSED: minting a fresh order when the lookup blips creates a
      // second payable gateway order for the same checkout (double charge).
      // 503 tells the client to retry the SAME idempotencyKey — the retry
      // reuses the original open order instead of paying twice. Stranded
      // payers are recoverable; double charges are not.
      console.warn("[Payments] idempotency lookup failed, refusing fresh order:", err?.message || err);
      const { captureErrorSnapshot } = await import("../../core/errors");
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: "payment-intent idempotency lookup failed — refused fresh order, client must retry same key",
        errorStack: err?.stack,
      });
      const refused: any = new Error("Payment service is temporarily unavailable — please retry checkout (you will not be charged twice).");
      refused.statusCode = 503;
      throw refused;
    }
    if (reusableIntent) {
      // Bound to the SAME internal order? A live intent from another order is
      // refused here — before any gateway order is handed out — instead of
      // surfacing as a post-capture ORDER_MISMATCH at verify.
      assertIntentBoundToOrder(reusableIntent, params.orderId);
      // PAY-13: and bound to the SAME cart. The intent stores the fingerprint
      // of the doc-derived cart it was priced for; an order whose items,
      // coupon or redemption changed (or an intent predating this contract,
      // which has no fingerprint) can never be reused at a stale amount. This
      // is the same non-retryable refusal the old request-body binding
      // produced, now keyed on the order document (PAY-13) instead of the
      // request.
      if (reusableIntent.cartFingerprint !== fingerprint) {
        throw paymentIntentCartMismatchError();
      }
      // P1-I: a reused intent was priced when the cart was SELLABLE. Between
      // then and now the kitchen may have 86'd an item (or closed), and
      // Razorpay's order stays payable for its whole TTL — the customer would
      // pay for food nobody can cook and the capture would ring the KOT. So
      // availability is re-read on EVERY reuse, before any payment can happen.
      // This reuses the SAME catalog check the fresh path runs (and the same
      // typed refusal), not a second mechanism.
      await assertCartStillSellable({
        items: cartItems,
        branchId,
        orderType,
        orderId: params.orderId,
      });
      // M2: a declined attempt is NOT a terminal resolution — the gateway order
      // stays payable, so its coupon slot must still be held. Never hand the
      // discounted amount back after that slot was released or expired.
      return reusedIntentResponse(await checkReturn(reusableIntent));
    }
    if (corruptIntent) {
      // No key in the log/snapshot: the idempotency key is a client basket
      // fingerprint, not an operational reference.
      console.warn("[Payments] stored payment intent is unreadable — refused before minting");
      const { captureErrorSnapshot } = await import("../../core/errors");
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: "stored payment intent unreadable (bad gateway id/amount) — refused before minting a fresh order",
      });
      const refusedCorrupt: any = new Error("Payment service is temporarily unavailable — please retry checkout (you will not be charged twice).");
      refusedCorrupt.statusCode = 503;
      throw refusedCorrupt;
    }
  }

  // R6: a delivery is priced from the persisted courier quote ONLY. The quote
  // is loaded and bound to this order inside a transaction before any gateway
  // order is minted; the client `deliveryFee` and the old static ₹35 are gone.
  // A delivery without a usable quote refuses here — never 0, never a default.
  //
  // Resume exception: `/payment?orderId=...` skips `createOnlineDraft` (the
  // only client lane that rebinds an expired draft quote) and re-quotes via
  // `/checkout/fees`, sending that fresh server-minted quote id as
  // `params.deliveryQuoteId`. When the caller supplies a DIFFERENT quote id,
  // rebind the draft to it atomically — `rebindPaymentDeliveryQuote` still
  // enforces same uid, same branch, same drop pin, unexpired and single use.
  // With no `deliveryQuoteId` (or the same id the draft already names), the
  // stored-quote binding below runs unchanged and fails closed on expiry.
  const requestedQuoteId =
    typeof params.deliveryQuoteId === "string" && params.deliveryQuoteId.trim()
      ? params.deliveryQuoteId.trim()
      : "";
  const storedQuoteId =
    typeof orderData.deliveryQuoteId === "string" ? orderData.deliveryQuoteId : "";
  let reboundQuoteId: string | undefined;

  let boundDeliveryQuote: BoundDeliveryQuote | undefined;
  if (orderType === "delivery") {
    if (requestedQuoteId && requestedQuoteId !== storedQuoteId) {
      const rebound = await rebindPaymentDeliveryQuote({
        orderId: params.orderId!,
        freshQuoteId: requestedQuoteId,
        previousQuoteId: storedQuoteId || undefined,
        uid: params.customerId,
        branchId,
        expectedAttemptId: orderData.onlineDraft?.attemptId,
      });
      boundDeliveryQuote = rebound.bound;
      reboundQuoteId = rebound.deliveryQuoteId;
      // Keep the in-memory draft copy in step with what the rebind committed
      // so the pricing-stamp transaction below passes its binding-hash and
      // requestHash equality fences.
      orderData.deliveryQuoteId = rebound.deliveryQuoteId;
      orderData.onlineDraft = {
        ...orderData.onlineDraft,
        requestHash: rebound.requestHash,
      };
    } else {
      boundDeliveryQuote = await bindDeliveryQuoteForOrder({
        quoteId: orderData.deliveryQuoteId,
        orderId: params.orderId,
        uid: params.customerId,
        branchId,
        requireExistingBinding: typeof orderData.onlineDraft.paymentStarted === "boolean",
      });
    }
  }
  const serverDeliveryFee = boundDeliveryQuote?.fee;

  const pricing = await calculateOrderPricing({
    // PAY-13: the DOCUMENT's cart, not the request's.
    items: cartItems,
    branchId,
    orderType,
    serverDeliveryFee,
    // The quote's outlet threshold is the ONLY free-delivery rule this charge
    // may use; a request body can never supply it.
    ...(boundDeliveryQuote?.freeDeliveryThresholdPaise !== undefined
      ? { freeDeliveryThresholdPaise: boundDeliveryQuote.freeDeliveryThresholdPaise }
      : {}),
    couponCode,
    // The per-customer coupon limit applies to the customer who is paying.
    customerId: params.customerId,
    loyaltyPointsToRedeem,
  });

  // C6 (session 20261129): the delivery minimum, on the SERVER-priced food
  // subtotal and the storefront this order resolved to. It used to exist only
  // in the customer app's /payment preflight, which the primary /checkout path
  // never calls. Refused here - before the pricing stamp, any coupon
  // reservation and any gateway order.
  assertDeliveryMinimum({
    orderType,
    foodSubtotal: pricing.foodSubtotal,
    minOrderAmount: storefront?.data?.pricing?.minOrderAmount,
  });

  // Grill-Coins redemption is refused above (D31-D33), so pricing can never
  // apply a coin discount here — the engine's own `> 0` guard keeps the bill
  // unchanged for the launch value of 0. No reservation, no balance read and no
  // debit exists on this path any more.

  // Paise math stays in integers end to end: grandTotal is rupees (ruled to
  // whole paise by the engine), amountPaise is the exact gateway amount.
  // Both gates (finite/positive + whole paise) run BEFORE any gateway call.
  assertSupportedCurrency(ORDER_CURRENCY);
  const amountPaise = assertPayableAmount(Math.round(Number(pricing.grandTotal) * 100));
  const receipt = `rcpt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;

  // PAYMENTS_CONTRACT_SPEC §1: stamp the SERVER-computed `pricing` onto the
  // order doc at intent time so the webhook + verify amount binding always
  // has a trustworthy total (previously the field was often missing and the
  // binding silently skipped). Fail CLOSED: no stamp, no payable order.
  //
  // A coupon is RESERVED in this SAME transaction. That is what makes a
  // redemption atomic with the order: the discount the customer is charged, the
  // slot it consumes and the price stamped on the order are written together, so
  // two concurrent checkouts of the last slot conflict here instead of both
  // being charged the discount. An ineligible coupon throws a typed 400 BEFORE
  // any gateway order is minted.
  if (params.orderId && db && typeof db.collection === "function") {
    try {
      await db.runTransaction(async (tx: any) => {
        const orderRef = db.collection("orders").doc(params.orderId as string);
        let paymentFence: Record<string, unknown> = {};
        let liveOrder: Record<string, any> | null = null;
        if (typeof orderData.onlineDraft.paymentStarted === "boolean") {
          // This read/write conflicts with retirement on the order. After it
          // commits, even an ambiguous provider outcome remains non-retirable.
          const live = (await tx.get(orderRef)).data();
          liveOrder = live ?? null;
          assertServerOnlineDraft(live, params.orderId!, params.customerId);
          if (live.onlineDraft.requestHash !== orderData.onlineDraft.requestHash ||
              live.onlineDraft.attemptId !== orderData.onlineDraft.attemptId) {
            throw Object.assign(new Error("Checkout draft changed before payment."), { code: "ORDER_DRAFT_INVALID", statusCode: 409 });
          }
          paymentFence = { onlineDraft: { ...live.onlineDraft, paymentStarted: true } };
        }
        if (couponCode) {
          await reserveCouponInTx(tx, {
            code: couponCode,
            orderId: params.orderId as string,
            customerId: params.customerId,
            branchId,
            foodSubtotal: pricing.foodSubtotal,
            expectedDiscount: pricing.discount,
            nowMs: Date.now(),
            // Bind the slot to THIS payment intent. A later decline callback
            // cannot free a slot a retry of the same intent still needs (M2),
            // and the durable obligation records the owed commit (M3).
            paymentIntentId: idempotencyKey,
          });
        }
        // The receipt is the customer-facing copy of the same bill. Refresh it
        // with the re-priced breakdown; its identity/status fields are kept.
        const receiptBase = (liveOrder?.onlineDraftReceipt ?? orderData.onlineDraftReceipt) as
          | Record<string, unknown>
          | undefined;
        // The draft's `promo` is the customer-facing coupon copy
        // (`{ code, discount }`, written by createOnlineDraft). The bill was
        // just re-priced, so a merge that kept the draft-time discount would
        // quote a coupon saving the order is not charged. Refresh the
        // discount (and code) whenever the order carries a coupon or promo;
        // Firestore's merge keeps any other promo fields.
        const draftPromo = (liveOrder?.promo ?? orderData.promo) as
          | Record<string, unknown>
          | undefined;
        const promoCode =
          couponCode ??
          (typeof draftPromo?.code === "string" && draftPromo.code.trim()
            ? draftPromo.code
            : undefined);
        tx.set(
          orderRef,
          {
            ...paymentFence,
            // pricing, totals and the flat mirrors move together: a partial
            // rewrite would leave the gateway amount and the KOT/dispatch/
            // settlement readers quoting different bills.
            ...orderPricingFieldsOf(pricing),
            ...(reboundQuoteId ? { deliveryQuoteId: reboundQuoteId } : {}),
            ...(receiptBase
              ? { onlineDraftReceipt: refreshedOnlineDraftReceipt(receiptBase, pricing) }
              : {}),
            // Stamp the coupon the bill was actually priced with, so the KOT,
            // receipt and support trail name the same code the customer used.
            ...(couponCode ? { couponCode } : {}),
            ...(couponCode || draftPromo
              ? {
                  promo: {
                    ...(promoCode ? { code: promoCode } : {}),
                    discount: pricing.discount,
                  },
                }
              : {}),
            // M2: the capture/webhook path must prove the SAME intent holds the
            // slot. Store the binding on the server-owned order doc only.
            ...(couponCode ? { couponIntentId: idempotencyKey } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      });
    } catch (err: any) {
      // A refused coupon is the customer's to fix: pass it through unchanged
      // (400/409 with the authority's message) instead of a generic 503.
      //
      // The authority's own reasons are not all prefixed `COUPON_` — a
      // below-minimum basket is refused with `MIN_ORDER_NOT_MET`, and the
      // order/coupon conflict uses `COUPON_ORDER_CONFLICT`. Matching only the
      // prefix turned "add ₹99 more" into "payment service unavailable", so
      // `isCouponRefusal` matches the explicit reason set instead.
      if (err?.code === "ORDER_DRAFT_INVALID" || (couponCode && isCouponRefusal(err))) {
        throw err;
      }
      console.warn("[Payments] pricing stamp failed, refusing fresh order:", err?.message || err);
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Failed to stamp server pricing on order ${params.orderId} — refused fresh gateway order`,
        errorStack: err?.stack,
        orderId: params.orderId,
        branchId,
      });
      const refused: any = new Error("Payment service is temporarily unavailable — please retry checkout (you will not be charged twice).");
      refused.statusCode = 503;
      throw refused;
    }
  }

  let razorpayOrderId: string;

  // F2 is satisfied by the single gate above (storefront + branch), which ran
  // before the intent lookup and before any mint. This spot used to repeat that
  // exact call — same two documents, result discarded — for a few microseconds
  // of extra freshness on a FRESH checkout. It does not buy that anywhere it
  // matters: a reused intent can be hours old, and `checkReturn` re-gates the
  // outlet immediately before handing one back (see its first statement), so
  // the retry path keeps its freshness check. What the duplicate did cost was
  // two extra Firestore reads (stores/{storeId} and branches/{branchId}) on
  // every fresh checkout, i.e. on the hottest money path there is.
  if (config.mock.paymentGateway) {
    // Unique per mint: a millisecond-only id collided for two checkouts starting
    // in the same tick, which made them share one gateway order (and therefore
    // one coin reservation) in sandbox runs.
    razorpayOrderId = `order_mock_${Date.now().toString(36)}_${crypto
      .randomBytes(4)
      .toString("hex")}`;
  } else {
    try {
      const razorpay = getRazorpayClient();
      const rzpOrder = await razorpay.orders.create({
        amount: amountPaise,
        currency: ORDER_CURRENCY,
        receipt,
        partial_payment: false,
        notes: {
          orderId: params.orderId || "",
          branchId,
          customerId: params.customerId,
          orderType,
        },
      });
      razorpayOrderId = rzpOrder.id;
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Failed to create Razorpay order: ${err.message || err}`,
        errorStack: err.stack,
        branchId,
        customerId: params.customerId,
      });
      const wrapped: any = new Error(`Payment gateway order creation failed: ${err.message}`);
      // A gateway response refusal (the SDK reports the provider's HTTP status,
      // and its description in `message`) is provider-origin: the route answers
      // a fixed 503 provider surface instead of the SDK text. A local
      // fail-closed error from getRazorpayClient (no status) stays unmarked.
      // Same precedence as classifyRefundFailure: the SDK also surfaces the
      // status as `status` or `response.status`, not only `statusCode`.
      // statusCode is deliberately NOT copied — the route mapping is unchanged.
      const providerStatus = Number(err?.statusCode ?? err?.status ?? err?.response?.status);
      if (Number.isFinite(providerStatus) && providerStatus >= 400 && providerStatus < 600) {
        wrapped.providerOrigin = "razorpay";
        wrapped.gatewayStatus = providerStatus;
      }
      // FINDING 2: a 4xx/validation refusal is PROOF no gateway order exists, so
      // the coupon hold and the payment-started fence must not leak until TTL.
      // A timeout/5xx/network failure is AMBIGUOUS — the gateway may have
      // created a payable order — so those keep the reservation for retry/TTL.
      // 408 (request timeout) and 429 (rate limited) sit in the 4xx range but
      // answer nothing about whether an order exists: the request may have been
      // processed after the client gave up, and a rate-limited call was never
      // read at all. Both stay ambiguous like a 5xx.
      const definitiveRefusal =
        Number.isFinite(providerStatus) &&
        providerStatus >= 400 &&
        providerStatus < 500 &&
        providerStatus !== 408 &&
        providerStatus !== 429;
      if (
        definitiveRefusal &&
        couponCode &&
        params.orderId &&
        db &&
        typeof db.collection === "function"
      ) {
        await compensateDefinitiveCouponMintFailure({
          orderId: params.orderId,
          idempotencyKey,
          gatewayStatus: providerStatus,
          errorMessage: String(err?.message || err),
          clearPaymentStarted: orderData.onlineDraft?.paymentStarted === false,
        });
      }
      throw wrapped;
    }
  }

  if (db && typeof db.collection === "function") {
    const intentRef = db.collection("payment_intents").doc(idempotencyKey);
    const nowMs = Date.now();
    const intentDoc = {
      razorpayOrderId,
      amountPaise,
      receipt,
      pricing,
      orderId: params.orderId || null,
      // Branch/orderType ride along so a verify that finds no orders/{orderId}
      // doc (legacy client verifying before creating it) can rebuild the doc
      // from SERVER-owned data only (spec §2 ghost-order guard).
      branchId,
      // A4: the SAME storefront the close gate admitted. Admission and pricing
      // therefore bind to one outlet; a stale store card cannot swap branches.
      storeId: docStoreId || null,
      orderType,
      customerId: params.customerId,
      // PAY-13: the fingerprint of the DOC-derived cart this amount was priced
      // for. A retry must match it exactly or it is refused (stale amount).
      cartFingerprint: fingerprint,
      createdAt: FieldValue.serverTimestamp(),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + INTENT_TTL_MS,
    };
    if (couponCode) {
      // The coupon lane persists the intent INSIDE the slot transaction (that
      // is what keeps the reserved discount and the gateway order bound), but
      // this call just minted a FRESH gateway order: reporting `reused: true`
      // made a first attempt look like a retry. A persistence/transaction
      // failure here is an AMBIGUOUS mint (the gateway order exists, our
      // binding may not), so it goes through the same reconciliation path as
      // the non-coupon lane instead of surfacing a raw 500.
      try {
        const validated = await checkReturn(intentDoc, intentDoc);
        return { ...reusedIntentResponse(validated), reused: false as const };
      } catch (err: any) {
        if (
          isCouponRefusal(err) ||
          err?.code === "PAYMENT_INTENT_EXPIRED" ||
          err?.code === "PAYMENT_INTENT_NOT_PERSISTED"
        ) {
          throw err;
        }
        // A thrown coupon refusal is a real refusal; anything else here is a
        // persistence outcome we cannot prove, so park it for reconciliation.
        const resolution = await refuseAmbiguousMint({
          intentRef,
          razorpayOrderId,
          orderId: params.orderId,
          reason: "coupon_intent_persist_failed",
          error: err,
        });
        if (resolution.bound) {
          return { ...reusedIntentResponse(resolution.intent), reused: false as const };
        }
      }
    }
    // No coin reservation is created: redemption is refused before this point
    // (D31-D33), so a payable intent never holds coins and never needs funding
    // reconciliation. That removes an entire class of stuck-lock states.
    try {
      // Loop 4 (F2): CLAIM, not blind write. Concurrent same-key checkouts
      // both miss the read above and both POST to Razorpay — the loser's
      // gateway order strands (expires unpaid, never charged). create()
      // throws when the winner already claimed, so exactly one order is
      // ever handed out per key. Datastores without create() keep the old
      // merge-set path.
      if (intentRef && typeof intentRef.create === "function") {
        await intentRef.create(intentDoc);
      } else {
        await intentRef.set(intentDoc, { merge: true });
      }
      // P1-I proof-of-persistence: a write that reports success is not proof
      // the binding exists (a datastore shim, a partial failure, a routed
      // write to the wrong project). Read OUR key back and require the exact
      // gateway order id we just minted. Anything less is an ambiguous
      // persistence outcome and MUST fail closed — the customer would otherwise
      // pay a gateway order that mandatory-intent verification then refuses.
      if (intentRef && typeof intentRef.get === "function") {
        const persisted = await intentRef.get();
        const stored = (persisted?.exists ? persisted.data() : null) as any;
        if (!stored || stored.razorpayOrderId !== razorpayOrderId) {
          const unbound: any = new Error(
            "payment intent was not durably stored for the minted gateway order"
          );
          unbound.code = "PAYMENT_INTENT_NOT_PERSISTED";
          throw unbound;
        }
      }
    } catch (err: any) {
      const alreadyClaimed =
        err?.code === 6 || /already exists|ALREADY_EXISTS/i.test(err?.message || "");
      if (!alreadyClaimed) {
        // FAIL CLOSED (P1-I): the gateway order is ALREADY minted, so an
        // unpersisted intent leaves money payable that this server cannot
        // bind or verify — the customer pays and mandatory-intent
        // verification then refuses their capture. Never hand it out.
        //
        // RECONCILE FIRST: a write error does not prove the binding is gone
        // (the write may have landed, or the read itself may be what failed).
        // Releasing on an unproven state could orphan an intent another request
        // then reuses, so `refuseAmbiguousMint` re-reads and only refuses —
        // it never releases.
        const reconciled = await refuseAmbiguousMint({
          intentRef,
          razorpayOrderId,
          orderId: params.orderId,
          reason: "intent_store_failed",
          error: err,
        }).then(
          (value) => ({ value, thrown: null as any }),
          (thrown) => ({ value: null, thrown })
        );
        if (reconciled.value && reconciled.value.bound === true) {
          // Persistence IS durable: converge exactly like a reused intent.
          const durable = reconciled.value.intent;
          assertIntentBoundToOrder(durable, params.orderId);
          if (durable.cartFingerprint !== fingerprint) {
            throw paymentIntentCartMismatchError();
          }
          return reusedIntentResponse(await checkReturn(durable));
        }
        throw reconciled.thrown;
      } else {
        // Lost the claim race — converge on the winner, but NEVER on a winner
        // bound to a different internal order: that is a pre-payment 409, not
        // a post-capture surprise. An EXPIRED winner is superseded by our
        // freshly minted order (the TTL has to be effective here too); an
        // unreadable winner keeps the existing 503 refusal.
        const resolution = await resolveLostClaim({
          intentRef,
          freshIntent: intentDoc,
          orderId: params.orderId,
        });
        if (resolution.kind === "reuse") {
          // PAY-13: the winner must also be for the SAME doc-derived cart.
          if (resolution.intent.cartFingerprint !== fingerprint) {
            throw paymentIntentCartMismatchError();
          }
          return reusedIntentResponse(await checkReturn(resolution.intent));
        }
        if (resolution.kind === "superseded") {
          // Our intent doc REPLACED the expired winner, so it is persisted and
          // this order is legitimately payable.
          return newOrderResponse({ razorpayOrderId, amountPaise, receipt, pricing });
        }
        if (resolution.kind === "mismatch") throw paymentIntentOrderMismatchError();

        console.warn("[Payments] idempotency claim lost with unreadable winner — refusing fresh order (retry same key)");
        const { captureErrorSnapshot } = await import("../../core/errors");
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: "payment-intent claim race lost and winner unreadable — refused fresh order, client must retry same key",
        });
        const refused: any = new Error("Payment service is temporarily unavailable — please retry checkout (you will not be charged twice).");
        refused.statusCode = 503;
        refused.code = "PAYMENT_INTENT_UNAVAILABLE";
        refused.retryAfterMs = 2000;
        throw refused;
      }
    }
  }

  return newOrderResponse({ razorpayOrderId, amountPaise, receipt, pricing });
}

export interface VerifyPaymentParams {
  /** Internal order id. OPTIONAL: legacy checkout shims verify with gateway ids only — the internal id then resolves through the payment intent (spec §2). */
  orderId?: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}

/**
 * Verifies Razorpay payment signature, binds the live gateway payment to the
 * server-priced order (fail-closed on amount/capture mismatch — never confirms,
 * never auto-captures), executes the Razorpay Route transfer split, and
 * updates order status.
 *
 * Fail-closed contract (B2-S1): in live mode with a stored server-side total,
 * the gateway payment is fetched and must match (order binding + paise amount
 * + captured status + INR). Any mismatch parks a payment_discrepancies doc for
 * ops and throws — the order is never flipped to CONFIRMED on these paths.
 * Transfer contention resolves to an immediate 202 retry signal (no blocking
 * poll — the client retries verify with the same key).
 *
 * PAYMENTS_CONTRACT_SPEC §2:
 *  - the orders/{orderId} doc need NOT pre-exist: the SERVER-written payment
 *    intent (keyed by razorpayOrderId) is the authoritative binding rzp order
 *    -> internal orderId -> server-priced amount. Without an intent, a
 *    missing order doc is still a 404 ghost refusal (never resurrected).
 *  - the response payload (order object, delivery OTP, transfer receipt) is
 *    returned ONLY to the order's owner: the authenticated caller the
 *    canonical ownership resolver (orderOwnership.ts) names as owner
 *    (`customerId`, with `userId` a legacy fallback only while `customerId`
 *    is absent), or an unauthenticated guest whose matching intent carries no
 *    registered customer. Everyone else gets `{ ok: true }` with no order
 *    data. `caller === undefined` means a trusted internal call
 *    (scheduler/tests — same convention as StaffCaller).
 */
export async function verifyPayment(
  params: VerifyPaymentParams,
  caller?: { uid?: string } | null
) {
  // ZERO-MOCK production guard: a live checkout must never be "verified" by
  // the mock short-circuit below.
  assertLivePaymentsContext("verifyPayment");

  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = params;

  // 1. Signature verification
  let isValid = false;
  if (config.mock.paymentGateway) {
    // Dev/test sandbox ONLY (the guard above refuses it in production).
    // A signature must still be present — an empty string is never valid.
    isValid =
      typeof razorpaySignature === "string" &&
      razorpaySignature.length > 0 &&
      razorpaySignature !== "force_fail";
  } else {
    // Fail-closed on missing key secret: with nothing to verify against there
    // is no signature check at all. 503 (misconfiguration — retryable, ops
    // paged) rather than 401 (a forged signature), and either way the order
    // is never confirmed.
    if (!config.razorpay.keySecret) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message:
          "RAZORPAY_KEY_SECRET is unset — payment signature verification is unavailable, refusing verify (fail-closed)",
        orderId: params.orderId,
        razorpayPaymentId,
      }).catch(() => undefined);
      const unavailable: any = new Error(
        "Payment verification is temporarily unavailable — please retry (nothing was charged)."
      );
      unavailable.statusCode = 503;
      unavailable.code = "PAYMENT_VERIFICATION_UNAVAILABLE";
      unavailable.retryAfterMs = 2000;
      throw unavailable;
    }
    isValid = verifyRazorpaySignature(
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      config.razorpay.keySecret
    );
  }

  if (!isValid) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: "Razorpay HMAC payment signature verification failed",
      orderId: params.orderId,
      razorpayPaymentId,
    });
    const badSig: any = new Error("Invalid payment signature");
    badSig.statusCode = 401;
    badSig.code = "INVALID_SIGNATURE";
    throw badSig;
  }

  // 2. Payment-intent binding (spec §2): the server-written intent ties the
  // gateway order to the internal orderId + the SERVER-PRICED amount. It is
  // MANDATORY (P1-F):
  //
  // The old code treated a missing intent as "degrade to the order-doc path",
  // and when the order doc carried no totals either, `expectedPaise` became
  // null and the live amount check was SKIPPED entirely. An attacker minted a
  // cheap gateway order with no idempotency key (so no intent), then verified
  // it against their own expensive order — which has no totals — and had the
  // expensive order confirmed at the cheap price, pushed to the KOT as paid.
  //
  // Now: no durable intent ⇒ no verification. The intent must name BOTH this
  // internal order and this exact gateway order, and its amount is the
  // authority for the gateway comparison (the order doc's optional totals can
  // never widen or narrow it).
  const intent = await loadPaymentIntent(razorpayOrderId);
  const intentOrderId = typeof intent?.orderId === "string" ? intent.orderId : "";
  const intentAmountPaise = Number(intent?.amountPaise);
  if (
    !intent ||
    !isSafeDocId(intentOrderId) ||
    typeof intent.razorpayOrderId !== "string" ||
    intent.razorpayOrderId !== razorpayOrderId ||
    !Number.isFinite(intentAmountPaise) ||
    intentAmountPaise <= 0
  ) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `verifyPayment refused: no durable payment intent binds gateway order ${razorpayOrderId} to an internal order — possible paid-at-cheap-price attempt`,
      orderId: params.orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    const unbound: any = new Error(
      "This payment is not bound to an order on our side — verification refused. Contact support if money left your account."
    );
    unbound.statusCode = 409;
    unbound.code = "ORDER_MISMATCH";
    throw unbound;
  }

  // F3: the customer client posts `orderId: internalOrderId ?? result.orderId`,
  // so when its local internal id was dropped (superseded draft binding) it
  // puts THIS gateway Razorpay order id in the `orderId` slot (or omits it).
  // The signature check above verified HMAC over `razorpayOrderId`, and
  // `loadPaymentIntent` proved a server-written intent binding exactly this
  // `razorpayOrderId` to `intent.orderId`. Resolve the internal order from that
  // verified server binding whenever no distinct internal order id was named;
  // keep refusing ORDER_MISMATCH when a DIFFERENT internal order id is given.
  const requestedOrderId = typeof params.orderId === "string" ? params.orderId.trim() : "";
  const orderId =
    !requestedOrderId || requestedOrderId === razorpayOrderId ? intentOrderId : requestedOrderId;
  if (!orderId || !isSafeDocId(orderId) || intentOrderId !== orderId) {
    // The payment intent is bound to a DIFFERENT internal order — never
    // confirm this one with that payment.
    const bound: any = new Error(
      "This payment belongs to a different order — verification refused. Contact support if money left your account."
    );
    bound.statusCode = 409;
    bound.code = "ORDER_MISMATCH";
    throw bound;
  }
  // The authoritative amount for every gateway comparison below.
  const authoritativePaise = intentAmountPaise;

  // 3. Resolve the order doc. A missing doc is rebuilt ONLY from a matching
  // server-written intent (legacy client verified before creating it);
  // anything else stays the B2-S1 ghost refusal.
  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  let orderData: Record<string, any> = {};
  if (orderSnap.exists) {
    orderData = (orderSnap.data() || {}) as Record<string, any>;
  } else {
    if (!intent || intent.orderId !== orderId) {
      const ghost: any = new Error(
        `Order ${orderId} not found — refusing to verify payment against a ghost order`
      );
      ghost.statusCode = 404;
      ghost.code = "ORDER_NOT_FOUND";
      throw ghost;
    }
    // Rebuild from SERVER-owned intent data only (never client input): the
    // intent already binds rzp order -> orderId -> server-priced amount.
    orderData = {
      branchId: typeof intent.branchId === "string" ? intent.branchId : null,
      orderType: typeof intent.orderType === "string" ? intent.orderType : null,
      customerId: typeof intent.customerId === "string" ? intent.customerId : "guest",
      pricing: intent.pricing || {},
    };
    try {
      await orderRef.create({
        ...orderData,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (err: any) {
      // Lost a race with the client creating its own pending doc — use the
      // winner's doc (it carries the same orderId binding).
      const again = await orderRef.get();
      if (!again.exists) throw err;
      orderData = (again.data() || {}) as Record<string, any>;
    }
  }

  // P1-C layer 1 (WRITER): mark the order as a payment attempt in flight before
  // this capture touches the gateway or the money decision. The expiry sweep
  // reads exactly this marker (`hasLivePaymentAttempt` → `isUnsafeToExpire`),
  // so a customer paying while the sweep is running can no longer have their
  // order cancelled mid-capture. Best effort: a marker failure never fails a
  // customer's payment (the sweep's own transaction re-read still guards).
  const verificationAttempt = await markPaymentVerificationInFlight(orderRef, {
    razorpayOrderId,
    razorpayPaymentId,
  });

  // Live gateway truth check (fail-closed on money mismatch, no auto-capture).
  // THE AMOUNT AUTHORITY IS THE SERVER INTENT (P1-F). The order doc's optional
  // `pricing.grandTotal` is a display/reporting copy that a caller-controlled
  // doc might omit — which is exactly how the exploit skipped this check. The
  // intent is written by the server at mint time and cannot be absent (the
  // guard above refuses), so `expectedPaise` is always a real number and the
  // comparison ALWAYS runs whenever there is a gateway to ask. Mock mode has no
  // gateway truth at all (and is refused outright in production by
  // assertLivePaymentsContext), so it keeps its documented short-circuit —
  // the mandatory-intent binding above is what protects that path.
  const expectedPaise = authoritativePaise;
  let capturedAmountPaise: number | undefined;
  let gatewayCreatedAtMs: number | undefined;
  if (!config.mock.paymentGateway) {
    const gatewayTruth = await assertLivePaymentMatchesOrder({
      orderRef,
      orderId,
      orderData,
      razorpayOrderId,
      razorpayPaymentId,
      expectedPaise,
    });
    capturedAmountPaise = gatewayTruth.amountPaise;
    gatewayCreatedAtMs = gatewayTruth.createdAtMs;
  }

  // R06 corrective: terminal orders (cancelled/refunded) must be detected
  // before any external Route split/payment settlement. This read is performed
  // transactionally so a race that cancels the order after the amount check
  // cannot trigger a new payout.
  if (!db || typeof (db as any).runTransaction !== "function") {
    throw new Error("verifyPayment requires a transactional datastore");
  }
  // Same fresh read also captures the RECORDED payment binding (B7 below):
  // it must come from this transaction, never from the step-3 `orderData`
  // snapshot, so a competing confirm that lands after that read — or a doc
  // already confirmed by a first capture — is always visible before any
  // money moves.
  const preSplitTruth = await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(orderRef);
    const fresh = (snap && snap.exists ? snap.data() : orderData) || {};
    const code = typeof (fresh as any)?.status === "string" ? (fresh as any).status : (fresh as any)?.status?.code;
    return {
      statusCode: String(code || "").toUpperCase(),
      recordedPaymentId:
        readRecordedPaymentField(fresh, "razorpayPaymentId") ||
        readRecordedPaymentField(fresh, "capturedPaymentId"),
      recordedRazorpayOrderId: readRecordedPaymentField(fresh, "razorpayOrderId"),
      captureFulfillment: (fresh as any)?.captureFulfillment ?? null,
    };
  });
  const statusBeforeSplit = preSplitTruth.statusCode;
  const TERMINAL_CANCEL_REFUND =
    isCancelledOrderStatusCode(statusBeforeSplit) || statusBeforeSplit === "REFUNDED";
  if (TERMINAL_CANCEL_REFUND) {
    // P1-C layer 2 — the cancellation race's tail. Razorpay cannot close an
    // order, so a capture can still land after the order was cancelled. Parking
    // it alone left the customer charged for an order that will not be cooked.
    // The late capture is refunded in FULL through the shared automatic-refund
    // path (idempotent on `latecap_<order>_<payment>`) when the server can prove
    // no kitchen ticket existed (see `planLateCaptureRefund`); the order stays
    // CANCELLED and is never resurrected. Anything else is parked for a human.
    let lateCaptureRefunded = false;
    let lateCaptureRefundId: string | null = null;
    // The SPECIFIC reason the shared late-capture path wrote (e.g.
    // `late_capture_kitchen_ticket_accepted`). The park write below merges onto
    // the SAME document the helper just wrote, so re-labelling it with the
    // generic `capture_on_cancelled_order` erased the only explanation ops had
    // (R29 used to pin that loss).
    let lateCaptureParkReason: string | null = null;
    if (isCancelledOrderStatusCode(statusBeforeSplit)) {
      const { refundLateCaptureOnCancelledOrder } = await import("./lateCaptureRefund");
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId,
        razorpayPaymentId,
        razorpayOrderId,
        capturedAmountPaise:
          typeof capturedAmountPaise === "number" ? capturedAmountPaise : null,
        source: "verify_capture_after_cancellation",
      });
      lateCaptureRefunded = outcome.refunded === true;
      lateCaptureRefundId = outcome.refunded ? outcome.refundId : null;
      lateCaptureParkReason = outcome.parkReason ?? null;
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: lateCaptureRefunded ? "medium" : "high",
      message: lateCaptureRefunded
        ? `Captured payment ${razorpayPaymentId} landed on ${statusBeforeSplit} order ${orderId} - automatically refunded, no confirmation`
        : `Captured payment ${razorpayPaymentId} landed on ${statusBeforeSplit} order ${orderId} - parked in unmatched_payments, no confirmation`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    await db.collection("unmatched_payments").doc(`ump_term_${razorpayPaymentId}`).set(
      {
        eventId: `verify_${razorpayPaymentId}`,
        event: "verify_payment",
        razorpayPaymentId,
        razorpayOrderId,
        orderId,
        amount: typeof capturedAmountPaise === "number" ? capturedAmountPaise / 100 : null,
        currency: "INR",
        claimedOrderId: orderId,
        receivedAt: FieldValue.serverTimestamp(),
        // A capture the shared path already returned must NOT be re-labelled
        // `needs_review`: ops would chase money that is back with the customer.
        status: lateCaptureRefunded ? "auto_refunded" : "needs_review",
        // PROPAGATE the helper's reason. Its park and this one share one doc,
        // so a generic label here would overwrite the guard-specific
        // `late_capture_*` / `capture_after_*_refunded` the helper wrote.
        reason:
          lateCaptureParkReason ||
          (statusBeforeSplit === "REFUNDED"
            ? "capture_on_refunded_order"
            : "capture_on_cancelled_order"),
        ...(lateCaptureRefunded ? { autoRefundId: lateCaptureRefundId } : {}),
        orderStatus: statusBeforeSplit,
      },
      { merge: true }
    );
    // TERMINAL REFUND on this channel too — but NOT on status alone: a
    // cancelled order's late capture settles the slot only when the helper
    // proved `refunded:true`; a pending/failed/ineligible (staff-queued)
    // refund keeps it `reserved`. An already-REFUNDED order is the settled
    // guard and stays proven. `releaseCouponRedemption` cannot free a
    // gateway-bound slot, so the proven case still settles explicitly.
    await settleTerminalCaptureCoupon(
      orderId,
      orderData,
      lateCaptureRefunded || statusBeforeSplit === "REFUNDED"
    );
    const terminalErr: any = new Error(
      `Order ${orderId} is ${statusBeforeSplit.toLowerCase()} - payment captured and parked for reconciliation`
    );
    terminalErr.statusCode = 409;
    terminalErr.code = "ORDER_TERMINAL";
    // B5: the payer's money moved but the order is cancelled/refunded, so they
    // would otherwise see only their own terminal status with nothing pointing
    // at the money. The order doc is their one readable surface; without this
    // marker only support could ever know.
    await markOrderReconciliation(orderRef, {
      state: "payment_review",
      reason: statusBeforeSplit === "REFUNDED" ? "capture_on_refunded_order" : "capture_on_cancelled_order",
      razorpayPaymentId,
    });
    throw terminalErr;
  }

  // B7 — SECOND DISTINCT CAPTURE. The order already records a different
  // captured payment than the one being verified (recorded pay_A vs incoming
  // pay_B, or a different gateway order behind the recorded binding). The old
  // path fell through to `finishVerifiedPayment`, which checked only
  // `alreadyCompleted` and answered `{success:true, confirmedOrderId}` —
  // silently absorbing payer B's money into payer A's confirmed order.
  //
  // Bind BOTH recorded gateway/payment ids from the FRESH read above and
  // refuse before any confirmation write: a mismatch must never mint an OTP,
  // heal a hash, write a confirmation audit, debit Grill-Coins, or push a KOT.
  // The FIRST captured payment stays authoritative — this block only ever reads
  // the recorded ids; nothing here rewrites them. A retried refusal converges on
  // ONE deterministic `payment_discrepancies/dis_<order>_<payment>` doc.
  //
  // "Proven captured": live mode only reaches this point when the gateway
  // fetch returned `captured` with a matching paise amount
  // (`capturedAmountPaise`), and mock/sandbox mode treats every accepted
  // signature as captured (it has no gateway truth to fetch at all).
  const provenCaptured =
    typeof capturedAmountPaise === "number" || config.mock.paymentGateway === true;
  const firstCapturedPaymentId = preSplitTruth.recordedPaymentId;
  const firstCapturedGatewayOrderId = preSplitTruth.recordedRazorpayOrderId;
  const foreignPayment =
    !!firstCapturedPaymentId && !!razorpayPaymentId && firstCapturedPaymentId !== razorpayPaymentId;
  const foreignGatewayOrder =
    !!firstCapturedGatewayOrderId && !!razorpayOrderId && firstCapturedGatewayOrderId !== razorpayOrderId;
  // A second capture on an order whose gate already COMPENSATED a DIFFERENT
  // payment is NOT a live-order double-confirm mismatch: the order is not being
  // fulfilled by the first capture. Let `guardCaptureFulfillment` own it so its
  // foreign-capture lane refunds THIS specific payment id (or parks it on
  // failure) and answers 409 SECOND_CAPTURE_REFUND_QUEUED — never confirmation.
  const preGate = preSplitTruth.captureFulfillment;
  const foreignCaptureOnCompensatedOrder =
    !!preGate &&
    typeof preGate === "object" &&
    typeof preGate.state === "string" &&
    isCompensationState(preGate.state) &&
    typeof preGate.paymentId === "string" &&
    preGate.paymentId.length > 0 &&
    preGate.paymentId !== razorpayPaymentId;
  if (provenCaptured && (foreignPayment || foreignGatewayOrder) && !foreignCaptureOnCompensatedOrder) {
    await parkSecondCaptureMismatch({
      orderId,
      razorpayOrderId,
      razorpayPaymentId,
      expectedPaise,
      capturedAmountPaise,
      recordedPaymentId: firstCapturedPaymentId,
      recordedRazorpayOrderId: firstCapturedGatewayOrderId,
      orderStatus: statusBeforeSplit || null,
    });
  }

  const transferResult = null;

  // 5+6. Confirm state + audit (shared by the normal and race-loser paths),
  // then gate the response on ownership (spec §2).
  //
  // P1-I: BEFORE confirming, prove the cart is still sellable. A capture can
  // land minutes after the intent (order TTL 24h), and the kitchen may have
  // 86'd an item in that window. Confirming would ring the KOT for food nobody
  // can cook, so an unfulfillable capture is COMPENSATED through the same
  // automatic-refund accounting a manual refund uses, and the order is never
  // confirmed.
  //
  // COMPENSATION IS FIRST-CAPTURE ONLY (transactionally decided inside
  // `guardCaptureFulfillment`). An order already paid and in the kitchen that
  // is re-verified — the normal "refresh mid-payment" retry — must be
  // side-effect free: the old unconditional gate refunded food that was
  // already being made because an item was 86'd after the sale.
  const fulfillment = await guardCaptureFulfillment({
    orderRef,
    orderId,
    razorpayPaymentId,
    razorpayOrderId,
    orderData,
    capturedAmountPaise,
  });
  if (fulfillment.outcome === "pending") {
    // Another channel owns the fulfilment decision right now (or its lease is
    // still live). Confirming here would risk food plus refund, so this is a
    // RETRY — the client re-verifies with the same key and converges.
    const pendingErr: any = new Error(
      "Your payment is being confirmed — please retry in a moment (you will not be charged twice)."
    );
    pendingErr.statusCode = 202;
    pendingErr.code = "CAPTURE_FULFILLMENT_PENDING";
    pendingErr.retryAfterMs = 2000;
    throw pendingErr;
  }
  if (fulfillment.outcome === "already_compensated") {
    // W10-R6-F1: the outcome now carries PROVENANCE. Only a compensation record
    // that belongs to THIS payment can run the own-payment coupon/refund
    // settlement below. A FOREIGN second capture was handled by its own
    // specific-payment refund lane (`foreignRefundState`): its coupon slot is
    // never released as an order refund and it throws 409 before any confirm.
    if (fulfillment.provenance === "foreign_capture") {
      // Money honesty on the 409 surface (code stays SECOND_CAPTURE_REFUND_QUEUED
      // for client contract compatibility):
      //  - refundProven (THIS payment's own gateway `processed` refund) →
      //    say its refund has been processed;
      //  - gateway accepted as `pending` (or an in-flight claim is POSTing it) →
      //    say a full refund has been INITIATED (never that it is already back);
      //  - failed/unproven auto-refund → keep the manual-review refund queue copy.
      // Coupon is NEVER settled here (we throw before the own-coupon block).
      const foreignProcessed =
        fulfillment.refundProven === true || fulfillment.foreignRefundState === "processed";
      const foreignAcceptedOrInFlight =
        !foreignProcessed &&
        (fulfillment.foreignRefundState === "pending" ||
          fulfillment.foreignRefundState === "claiming");
      const secondCaptureErr: any = new Error(
        foreignProcessed
          ? "A second charge was detected on this order and its refund has been processed — please allow 5–7 business days for it to reflect on your original payment method. Nothing further will be charged for this order. Contact support@burgonomics.com if you need help."
          : foreignAcceptedOrInFlight
            ? "A second charge was detected on this order and a full refund has been initiated to your original payment method — please allow 5–7 business days for it to reflect. Nothing further will be charged for this order. Contact support@burgonomics.com if you need help."
            : "A second charge was detected on this order and has been queued for a manual refund — our team will return it in full. Nothing further will be charged for this order. Contact support@burgonomics.com if you need help."
      );
      secondCaptureErr.statusCode = 409;
      secondCaptureErr.code = "SECOND_CAPTURE_REFUND_QUEUED";
      throw secondCaptureErr;
    }
    // Only a `refunded`-state compensation of THIS payment is PROVEN money back.
    await settleTerminalCaptureCoupon(orderId, orderData, fulfillment.refundProven === true);
    // W9-R6-F1: the compensation just settled has to stand the ops side down
    // too. Total and fresh-read guarded: it writes nothing unless the nested
    // gate really is THIS payment's proven `refunded` (a pending/failed
    // compensation keeps its case for the human who owns the owed money).
    await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "compensated");
    const compensatedErr: any = new Error(
      "This payment was already refunded because an item became unavailable — nothing more was charged. Contact support if you need help."
    );
    compensatedErr.statusCode = 409;
    compensatedErr.code = "ORDER_ITEM_UNAVAILABLE_REFUNDED";
    throw compensatedErr;
  }
  if (fulfillment.outcome === "refunded") {
    await settleTerminalCaptureCoupon(orderId, orderData, true);
    // Same stand-down as above: this channel just proved the money went back,
    // so a parked `needs_review` case and a live stall must not outlive it.
    await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "compensated");
    const refundedErr: any = new Error(
      "An item in your order is no longer available, so your payment has been refunded in full. Nothing was charged."
    );
    refundedErr.statusCode = 409;
    refundedErr.code = "ORDER_ITEM_UNAVAILABLE_REFUNDED";
    throw refundedErr;
  }
  if (fulfillment.outcome === "refund_failed") {
    const failedErr: any = new Error(
      "An item in your order is no longer available and the automatic refund needs attention. Contact support — do not pay again."
    );
    failedErr.statusCode = 409;
    failedErr.code = "ORDER_ITEM_UNAVAILABLE";
    throw failedErr;
  }
  if (fulfillment.outcome === "refund_pending") {
    // The gateway accepted the compensation refund but has not settled it:
    // retryable like `pending` (the client re-verifies with the same key and
    // converges when the refund settles), never a confirmation and never the
    // failure copy above.
    const pendingRefundErr: any = new Error(
      "An item in your order is no longer available and your refund is being processed — please retry in a moment (you will not be charged twice)."
    );
    pendingRefundErr.statusCode = 202;
    pendingRefundErr.code = "CAPTURE_REFUND_PENDING";
    pendingRefundErr.retryAfterMs = 2000;
    throw pendingRefundErr;
  }

  // COUPON COMMIT — AFTER the capture is proven FULFILABLE. This used to run
  // before the terminal-cancel branch and before `guardCaptureFulfillment`, so
  // a capture that was auto-refunded (86'd item / closed branch / cancelled
  // order) still burned the customer's single-use coupon, and a 409 from the
  // Coupon faults can no longer abort a captured payment: the commit now runs
  // AFTER confirmation. `pending`, `refunded`, `already_compensated` and
  // `refund_failed` all return above; `refund_exhausted` falls through but must
  // NOT commit either, hence the positive-outcome gate rather than "not
  // returned yet".
  // Commit is deliberately deferred until AFTER `finishVerifiedPayment` below.
  // A coupon conflict here used to abort a capture whose money was already
  // held, leaving the order unconfirmed. `pending`, `refunded`,
  // `already_compensated` and `refund_failed` returned above; a refund-exhausted
  // capture must not commit either, hence the positive-outcome gate.

  // No Grill-Coins step exists here any more: redemption is refused at intent
  // creation (D31-D33), so a payable intent can never carry a coin discount and
  // there is nothing to fund, re-acquire or debit at capture.

  const finished = await finishVerifiedPayment({
    orderRef,
    orderData,
    orderId,
    razorpayOrderId,
    razorpayPaymentId,
    transferResult,
    capturedAmountPaise,
    gatewayCreatedAtMs,
    captureProven: provenCaptured,
  });

  // COUPON COMMIT — only AFTER the money is confirmed. The webhook channel
  // confirms first and records coupon faults non-fatally; verify now matches it.
  // A binding contradiction writes `coupon_conflicts` inside the authority and
  // any other fault gets a high-severity snapshot. Neither can un-confirm this
  // captured payment or turn the customer's successful verify into an error.
  if (
    finished.success &&
    !finished.conflict &&
    (intent?.couponSlot || orderData?.couponIntentId) &&
    (fulfillment.outcome === "fulfillable" || fulfillment.outcome === "already_confirmed")
  ) {
    try {
      const outcome = await commitCouponForFulfilledCapture(orderId, razorpayOrderId);
      if (outcome === "flagged") {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Coupon commit was flagged for confirmed order ${orderId} (payment ${razorpayPaymentId || "unknown"}) — recorded in coupon_conflicts`,
          orderId,
          razorpayPaymentId: razorpayPaymentId || undefined,
        }).catch(() => undefined);
      }
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Coupon commit failed for confirmed order ${orderId} (payment ${razorpayPaymentId || "unknown"}) after the confirmation — delivery continues; usage may be unsettled`,
        orderId,
        razorpayPaymentId: razorpayPaymentId || undefined,
        errorStack: err?.stack,
      }).catch(() => undefined);
    }
  }

  if (finished.conflict) {
    await parkSecondCaptureMismatch({
      orderId,
      razorpayOrderId,
      razorpayPaymentId,
      expectedPaise,
      capturedAmountPaise,
      recordedPaymentId: finished.recordedPaymentId,
      recordedRazorpayOrderId: finished.recordedRazorpayOrderId,
      orderStatus: finished.orderStatus,
    });
  }

  // KOT PARITY WITH THE WEBHOOK CHANNEL. `payment.captured` pushes a paid order
  // to the POS right after it confirms (webhookHandler.ts), but this channel
  // used to confirm and never tell the kitchen: a verify-only payer — webhook
  // delayed, dropped, or not yet configured — got a confirmed order that never
  // rang at the outlet.
  //
  // Idempotency is owned by pushOrderToPetpooja itself: it dedupes on the
  // persisted `petpoojaOrderId` / `petpoojaAcceptedNoId` markers and serializes
  // concurrent callers through its own claim transaction, so a webhook racing
  // this push (or the customer re-verifying) cannot ring the kitchen twice.
  //
  // A POS failure must NEVER un-confirm a captured payment: orderPush parks the
  // order in its existing retry/reconciliation state and returns false, and the
  // helper swallows unexpected throws. The payment result below is reported
  // truthfully either way.
  if (finished.success) {
    // W9-R6-F1: this channel just CONFIRMED the capture, so the ops surface a
    // stuck-decision sweep may have raised (a `needs_review` case with a live
    // "neither confirmed nor refunded" page, plus the order's `captureStall`
    // counter) must be stood down here. The gate is terminal now, so no sweep
    // will ever re-read the row. Total: it can never un-confirm the payment.
    await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "confirmed");
    await pushConfirmedOrderToPos(orderId);
  }

  // P1-C layer 1 (RELEASER): the attempt reached a decision, so the order
  // becomes expirable again if it is genuinely unpaid. Every earlier refusal
  // above throws before this point, which is safe: the sweep refuses on a FRESH
  // marker and a crashed/refused attempt ages out via the marker TTL. The
  // release is a compare-and-set on `verificationAttempt` (payment id +
  // startedAt this verify stamped), so a concurrent verify that overwrote the
  // marker is never released by this attempt finishing.
  await clearPaymentVerificationInFlight(
    orderRef,
    finished.success ? "CAPTURE_CONFIRMED" : "CAPTURE_NOT_CONFIRMED",
    verificationAttempt
  );

  const orderSummary = {
    id: orderId,
    orderId,
    paymentStatus: "completed",
    status: {
      code: "CONFIRMED",
      label: "Order confirmed",
      kind: "upcoming",
      terminal: false,
    },
    branchId: (orderData as any).branchId ?? null,
    customerId: (orderData as any).customerId ?? null,
    orderType: (orderData as any).orderType ?? null,
    pricing: (orderData as any).pricing ?? intent?.pricing ?? null,
    deliveryOtp: finished.deliveryOtp ?? null,
  };

  // Ownership gate (spec §2): never leak the order object (or the delivery
  // OTP) to a non-owner. undefined caller = trusted internal path (tests,
  // schedulers) and keeps the full payload; the HTTP route always passes
  // uid-or-null, so an anonymous request can only ever reach the guest arm.
  let owned: boolean;
  if (caller === undefined) {
    owned = true;
  } else if (caller?.uid) {
    // W23-R5-F1: ONE canonical ownership rule, shared with firestore.rules
    // (`orderBelongsToCaller`) and the other customer surfaces via
    // orderOwnership.ts. `customerId` owns the order; `userId` is a legacy
    // fallback ONLY while `customerId` is absent. The old OR of aliases let
    // the stale `userId` of {customerId:A, userId:B} read A's pricing and
    // delivery OTP after a valid signature. The canonical account still reads
    // its own order when a stale alias disagrees, and a stamped guest
    // migration ({originalCustomerId === userId}) changes nothing for the
    // permanent owner; the anonymous source alias is never an owner.
    owned = isOrderOwnedByCanonicalUid(orderData, caller.uid);
  } else {
    // Unauthenticated guest: only a matching guest intent (same internal
    // order, no registered customer on it) proves this verify belongs to
    // the caller.
    owned =
      !!intent &&
      intent.orderId === orderId &&
      (!intent.customerId || intent.customerId === "guest") &&
      ((orderData as any).customerId == null ||
        (orderData as any).customerId === "guest");
  }
  if (!finished.success) {
    // Payment proof exists, but the order is cancelled/refunded/terminal: do
    // not report a fresh verified confirmation for it.
    return { ok: false as const, ...finished };
  }
  if (!owned) {
    return { ok: true as const };
  }
  return { ok: true as const, ...finished, order: orderSummary };
}

/**
 * The REAL gateway order id a capture belongs to, for the recovery lane.
 *
 * Recovery only knows the internal order and the captured payment id; the
 * channel that made the fulfilment decision died before it stamped the gateway
 * order. Writing `""` (the old behaviour) was worse than writing nothing: the
 * order then claimed an empty `payment.razorpayOrderId`, and the coupon
 * obligation drainer's binding check (`obligation.gatewayOrderId !== gateway`)
 * skipped it on EVERY tick — so the redemption stayed `reserved`, its TTL freed
 * the slot, and a single-use coupon could fund a second order.
 *
 * Sources, in order of authority (all server-written):
 *   1. the recorded capture binding on the order (`payment.razorpayOrderId`);
 *   2. the verify channel's in-flight marker (`paymentAttempt.razorpayOrderId`);
 *   3. the payment intent the order names (`couponIntentId` is that document id);
 *   4. the coupon redemption / obligation generation (gateway-bound checkouts).
 *
 * Returns "" when none can be proven. Callers must not invent one.
 */
async function resolveCapturedGatewayOrderId(
  orderData: Record<string, any>
): Promise<string> {
  const recorded = readRecordedPaymentField(orderData, "razorpayOrderId");
  if (recorded) return recorded;

  const attemptId = orderData?.paymentAttempt?.razorpayOrderId;
  if (typeof attemptId === "string" && attemptId) return attemptId;

  const orderId = typeof orderData?.id === "string" ? orderData.id : "";
  const intentKey =
    typeof orderData?.couponIntentId === "string" ? orderData.couponIntentId : "";
  try {
    if (intentKey && db && typeof db.collection === "function") {
      const snap = await db.collection("payment_intents").doc(intentKey).get();
      const id = snap?.exists ? (snap.data() as any)?.razorpayOrderId : undefined;
      if (typeof id === "string" && id) return id;
    }
    if (orderId && db && typeof db.collection === "function") {
      const slotId = couponRedemptionId(orderId);
      for (const collection of ["coupon_redemptions", "coupon_obligations"]) {
        const snap = await db.collection(collection).doc(slotId).get();
        const id = snap?.exists ? (snap.data() as any)?.gatewayOrderId : undefined;
        if (typeof id === "string" && id) return id;
      }
    }
  } catch (err: any) {
    // Unprovable is not fatal here: the coupon settlement below flags the
    // contradiction, and the confirmation must still not be lost.
    console.warn(
      `[Capture Recovery] gateway-order lookup failed for order ${orderId || "(unknown)"}:`,
      err?.message || err
    );
  }
  return "";
}

export interface RecoverCapturedGatewayPaymentArgs {
  orderId: string;
  razorpayOrderId?: string | null;
  payment: Record<string, any>;
  orderRef?: any;
  source?: string;
}

export type RecoverCapturedGatewayPaymentResult =
  | { kind: "confirmed"; paymentId: string; deliveryOtp?: string }
  | { kind: "already_confirmed"; paymentId: string }
  | { kind: "pending"; reason: string; paymentId?: string }
  | { kind: "compensated_refunded"; paymentId: string }
  | { kind: "compensated_refund_pending"; paymentId: string }
  | { kind: "compensated_refund_failed"; paymentId: string }
  | { kind: "compensated_refund_exhausted"; paymentId: string }
  | { kind: "second_capture_queued"; paymentId: string }
  | { kind: "terminal_late_capture"; paymentId: string; refunded: boolean }
  | { kind: "refused_discrepancy"; reason: string; paymentId?: string }
  | { kind: "not_recoverable"; reason: string; paymentId?: string };

/**
 * Guarded server-side capture recovery for a payment ALREADY confirmed captured
 * on Razorpay when `verifyPayment` never completed and webhooks did not land
 * (e.g. customer closed UPI app or `POST /payments/webhook` rejected/401'd).
 *
 * Reuses the exact amount/currency/order/intent/ownership invariants,
 * transactional terminal-order check, second-capture protection,
 * `guardCaptureFulfillment` availability/close gate, `finishVerifiedPayment`,
 * coupon commit, ops stand-down, and Petpooja KOT push. Never trusts client
 * totals and never confirms an unverified or already-refunded payment.
 */
export async function recoverCapturedGatewayPayment(
  args: RecoverCapturedGatewayPaymentArgs
): Promise<RecoverCapturedGatewayPaymentResult> {
  assertLivePaymentsContext("recoverCapturedGatewayPayment");

  const orderId = typeof args.orderId === "string" ? args.orderId.trim() : "";
  const payment = args.payment;
  const razorpayPaymentId =
    typeof payment?.id === "string" ? payment.id.trim() : "";
  if (!orderId || !isSafeDocId(orderId) || !razorpayPaymentId || !isSafeDocId(razorpayPaymentId)) {
    return {
      kind: "not_recoverable",
      reason: "invalid_order_or_payment_id",
      ...(razorpayPaymentId ? { paymentId: razorpayPaymentId } : {}),
    };
  }

  const gatewayStatus = String(payment?.status ?? "").trim().toLowerCase();
  if (gatewayStatus === "refunded") {
    return {
      kind: "not_recoverable",
      reason: "payment_already_refunded",
      paymentId: razorpayPaymentId,
    };
  }
  if (gatewayStatus !== "captured") {
    return {
      kind: "not_recoverable",
      reason: `unexpected_gateway_status_${gatewayStatus || "empty"}`,
      paymentId: razorpayPaymentId,
    };
  }

  const amountRefundedPaise = Number(payment?.amount_refunded);
  const gatewayRefundStatus = String(payment?.refund_status ?? "").trim().toLowerCase();
  if (
    (Number.isFinite(amountRefundedPaise) && amountRefundedPaise > 0) ||
    (gatewayRefundStatus !== "" &&
      gatewayRefundStatus !== "null" &&
      gatewayRefundStatus !== "none")
  ) {
    return {
      kind: "not_recoverable",
      reason: "payment_has_gateway_refund",
      paymentId: razorpayPaymentId,
    };
  }

  if (!db || typeof db.collection !== "function" || typeof (db as any).runTransaction !== "function") {
    throw new Error("recoverCapturedGatewayPayment requires a transactional datastore");
  }

  const orderRef = args.orderRef || db.collection("orders").doc(orderId);
  const paymentGatewayOrderId =
    typeof payment?.order_id === "string" ? payment.order_id.trim() : "";
  const argGatewayOrderId =
    typeof args.razorpayOrderId === "string" ? args.razorpayOrderId.trim() : "";
  const gatewayOrderId = paymentGatewayOrderId || argGatewayOrderId;

  const clearBlockedMarkerIfSet = async (orderData?: Record<string, any> | null) => {
    const marker = orderData?.unpaidExpiryBlockedCapture;
    if (marker === undefined || marker === null) return;
    try {
      await orderRef.set({ unpaidExpiryBlockedCapture: null }, { merge: true });
    } catch (err: any) {
      console.warn(
        `[CaptureRecovery] failed clearing blocked-capture marker on ${orderId}:`,
        err?.message || err
      );
    }
  };

  const parkDiscrepancy = async (argsDis: {
    reason: string;
    expectedPaise: number | null;
    actualPaise: number | null;
    reconReason: string;
    extra?: Record<string, any>;
    orderData?: Record<string, any> | null;
  }) => {
    const docId = `dis_${slug(orderId)}_${slug(razorpayPaymentId)}`;
    await db.collection("payment_discrepancies").doc(docId).set(
      {
        orderId,
        razorpayOrderId: gatewayOrderId || null,
        razorpayPaymentId,
        expectedPaise: argsDis.expectedPaise,
        actualPaise: argsDis.actualPaise,
        gatewayStatus: payment?.status || null,
        reason: argsDis.reason,
        source: args.source || "gateway_capture_recovery",
        status: "needs_review",
        createdAt: FieldValue.serverTimestamp(),
        ...(argsDis.extra || {}),
      },
      { merge: true }
    );
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Recovered capture discrepancy for order ${orderId}: ${argsDis.reason} — parked for review, order NOT confirmed`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    await markOrderReconciliation(orderRef, {
      state: "payment_review",
      reason: argsDis.reconReason,
      razorpayPaymentId,
    });
    await clearBlockedMarkerIfSet(argsDis.orderData);
  };

  const orderSnap = await orderRef.get();
  if (!orderSnap?.exists) {
    return {
      kind: "not_recoverable",
      reason: "order_not_found",
      paymentId: razorpayPaymentId,
    };
  }
  const orderData = ((orderSnap.data() || {}) as Record<string, any>) || {};

  if (
    !gatewayOrderId ||
    (paymentGatewayOrderId && argGatewayOrderId && paymentGatewayOrderId !== argGatewayOrderId)
  ) {
    await parkDiscrepancy({
      reason: "ORDER_MISMATCH",
      expectedPaise: null,
      actualPaise: Number.isFinite(Number(payment?.amount)) ? Number(payment.amount) : null,
      reconReason: "confirm_order_mismatch",
      extra: { gatewayOrderId: paymentGatewayOrderId || null },
      orderData,
    });
    return { kind: "refused_discrepancy", reason: "ORDER_MISMATCH", paymentId: razorpayPaymentId };
  }

  const currency = String(payment?.currency ?? "").trim().toUpperCase();
  if (currency && currency !== "INR") {
    await parkDiscrepancy({
      reason: "CURRENCY_MISMATCH",
      expectedPaise: null,
      actualPaise: Number.isFinite(Number(payment?.amount)) ? Number(payment.amount) : null,
      reconReason: "confirm_currency_mismatch",
      extra: { currency: payment?.currency },
      orderData,
    });
    return { kind: "refused_discrepancy", reason: "CURRENCY_MISMATCH", paymentId: razorpayPaymentId };
  }

  const notedOrderId =
    typeof payment?.notes?.orderId === "string" ? payment.notes.orderId.trim() : "";
  if (notedOrderId && notedOrderId !== orderId) {
    await parkDiscrepancy({
      reason: "ORDER_NOTE_MISMATCH",
      expectedPaise: null,
      actualPaise: Number.isFinite(Number(payment?.amount)) ? Number(payment.amount) : null,
      reconReason: "confirm_order_note_mismatch",
      extra: { gatewayNotedOrderId: notedOrderId },
      orderData,
    });
    return {
      kind: "refused_discrepancy",
      reason: "ORDER_NOTE_MISMATCH",
      paymentId: razorpayPaymentId,
    };
  }

  const intent = await loadPaymentIntent(gatewayOrderId);
  if (intent) {
    const intentOrderId = typeof intent.orderId === "string" ? intent.orderId.trim() : "";
    if (!intentOrderId || intentOrderId !== orderId || intent.razorpayOrderId !== gatewayOrderId) {
      await parkDiscrepancy({
        reason: "ORDER_MISMATCH",
        expectedPaise: Number.isFinite(Number(intent.amountPaise)) ? Number(intent.amountPaise) : null,
        actualPaise: Number.isFinite(Number(payment?.amount)) ? Number(payment.amount) : null,
        reconReason: "confirm_intent_order_mismatch",
        extra: { intentOrderId: intentOrderId || null },
        orderData,
      });
      return { kind: "refused_discrepancy", reason: "ORDER_MISMATCH", paymentId: razorpayPaymentId };
    }
    const intentOwner = typeof intent.customerId === "string" ? intent.customerId.trim() : "";
    const orderOwner =
      typeof orderData.customerId === "string" && orderData.customerId.trim()
        ? orderData.customerId.trim()
        : typeof orderData.userId === "string" && orderData.userId.trim()
          ? orderData.userId.trim()
          : "";
    if (intentOwner && orderOwner && intentOwner !== orderOwner) {
      await parkDiscrepancy({
        reason: "OWNER_MISMATCH",
        expectedPaise: Number.isFinite(Number(intent.amountPaise)) ? Number(intent.amountPaise) : null,
        actualPaise: Number.isFinite(Number(payment?.amount)) ? Number(payment.amount) : null,
        reconReason: "confirm_owner_mismatch",
        orderData,
      });
      return { kind: "refused_discrepancy", reason: "OWNER_MISMATCH", paymentId: razorpayPaymentId };
    }
  }

  const rawIntentPaise = Number(intent?.amountPaise);
  const intentPaise =
    Number.isSafeInteger(rawIntentPaise) && rawIntentPaise > 0 ? rawIntentPaise : null;
  const storedTotal = Number(orderData?.pricing?.grandTotal ?? orderData?.totals?.grandTotal);
  const storedPaise =
    Number.isFinite(storedTotal) && storedTotal > 0 ? Math.round(storedTotal * 100) : null;
  const expectedPaise = intentPaise ?? storedPaise;

  const rawCapturedPaise = Number(payment?.amount);
  const capturedPaise =
    Number.isSafeInteger(rawCapturedPaise) && rawCapturedPaise > 0 ? rawCapturedPaise : null;
  if (expectedPaise === null || capturedPaise === null) {
    const reason = expectedPaise === null ? "AMOUNT_UNKNOWN" : "AMOUNT_UNSTATED";
    await parkDiscrepancy({
      reason,
      expectedPaise,
      actualPaise: capturedPaise,
      reconReason: expectedPaise === null ? "confirm_amount_unknown" : "confirm_amount_unstated",
      orderData,
    });
    return { kind: "refused_discrepancy", reason, paymentId: razorpayPaymentId };
  }
  if (capturedPaise !== expectedPaise) {
    await parkDiscrepancy({
      reason: "AMOUNT_MISMATCH",
      expectedPaise,
      actualPaise: capturedPaise,
      reconReason: "confirm_amount_mismatch",
      orderData,
    });
    return { kind: "refused_discrepancy", reason: "AMOUNT_MISMATCH", paymentId: razorpayPaymentId };
  }

  const gatewayCreatedRaw = Number(payment?.created_at);
  const gatewayCreatedAtMs =
    Number.isFinite(gatewayCreatedRaw) && gatewayCreatedRaw > 0
      ? Math.round(gatewayCreatedRaw < 1e12 ? gatewayCreatedRaw * 1000 : gatewayCreatedRaw)
      : undefined;

  // Transactional pre-split terminal + second-capture read (mirrors verifyPayment).
  const preSplitTruth = await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(orderRef);
    const fresh = (snap && snap.exists ? snap.data() : orderData) || {};
    const code =
      typeof (fresh as any)?.status === "string"
        ? (fresh as any).status
        : (fresh as any)?.status?.code;
    return {
      statusCode: String(code || "").toUpperCase(),
      recordedPaymentId:
        readRecordedPaymentField(fresh, "razorpayPaymentId") ||
        readRecordedPaymentField(fresh, "capturedPaymentId"),
      recordedRazorpayOrderId: readRecordedPaymentField(fresh, "razorpayOrderId"),
      captureFulfillment: (fresh as any)?.captureFulfillment ?? null,
      fresh,
    };
  });

  const statusBeforeSplit = preSplitTruth.statusCode;
  if (isCancelledOrderStatusCode(statusBeforeSplit) || statusBeforeSplit === "REFUNDED") {
    let lateCaptureRefunded = false;
    let lateCaptureRefundId: string | null = null;
    let lateCaptureParkReason: string | null = null;
    if (isCancelledOrderStatusCode(statusBeforeSplit)) {
      const { refundLateCaptureOnCancelledOrder } = await import("./lateCaptureRefund");
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId,
        razorpayPaymentId,
        razorpayOrderId: gatewayOrderId,
        capturedAmountPaise: capturedPaise,
        source: args.source || "gateway_capture_recovery",
      });
      lateCaptureRefunded = outcome.refunded === true;
      lateCaptureRefundId = outcome.refunded ? outcome.refundId : null;
      lateCaptureParkReason = outcome.parkReason ?? null;
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: lateCaptureRefunded ? "medium" : "high",
      message: lateCaptureRefunded
        ? `Recovered capture ${razorpayPaymentId} landed on ${statusBeforeSplit} order ${orderId} - automatically refunded, no confirmation`
        : `Recovered capture ${razorpayPaymentId} landed on ${statusBeforeSplit} order ${orderId} - parked in unmatched_payments, no confirmation`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    await db.collection("unmatched_payments").doc(`ump_term_${razorpayPaymentId}`).set(
      {
        eventId: `recovery_${razorpayPaymentId}`,
        event: args.source || "gateway_capture_recovery",
        razorpayPaymentId,
        razorpayOrderId: gatewayOrderId,
        orderId,
        amount: capturedPaise / 100,
        currency: "INR",
        claimedOrderId: orderId,
        receivedAt: FieldValue.serverTimestamp(),
        status: lateCaptureRefunded ? "auto_refunded" : "needs_review",
        reason:
          lateCaptureParkReason ||
          (statusBeforeSplit === "REFUNDED"
            ? "capture_on_refunded_order"
            : "capture_on_cancelled_order"),
        ...(lateCaptureRefunded ? { autoRefundId: lateCaptureRefundId } : {}),
        orderStatus: statusBeforeSplit,
      },
      { merge: true }
    );
    await settleTerminalCaptureCoupon(
      orderId,
      preSplitTruth.fresh || orderData,
      lateCaptureRefunded || statusBeforeSplit === "REFUNDED"
    );
    await markOrderReconciliation(orderRef, {
      state: "payment_review",
      reason:
        statusBeforeSplit === "REFUNDED"
          ? "capture_on_refunded_order"
          : "capture_on_cancelled_order",
      razorpayPaymentId,
    });
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return {
      kind: "terminal_late_capture",
      paymentId: razorpayPaymentId,
      refunded: lateCaptureRefunded,
    };
  }

  const firstCapturedPaymentId = preSplitTruth.recordedPaymentId;
  const firstCapturedGatewayOrderId = preSplitTruth.recordedRazorpayOrderId;
  const foreignPayment =
    !!firstCapturedPaymentId && !!razorpayPaymentId && firstCapturedPaymentId !== razorpayPaymentId;
  const foreignGatewayOrder =
    !!firstCapturedGatewayOrderId &&
    !!gatewayOrderId &&
    firstCapturedGatewayOrderId !== gatewayOrderId;
  const preGate = preSplitTruth.captureFulfillment;
  const foreignCaptureOnCompensatedOrder =
    !!preGate &&
    typeof preGate === "object" &&
    typeof preGate.state === "string" &&
    isCompensationState(preGate.state) &&
    typeof preGate.paymentId === "string" &&
    preGate.paymentId.length > 0 &&
    preGate.paymentId !== razorpayPaymentId;

  if ((foreignPayment || foreignGatewayOrder) && !foreignCaptureOnCompensatedOrder) {
    try {
      await parkSecondCaptureMismatch({
        orderId,
        razorpayOrderId: gatewayOrderId,
        razorpayPaymentId,
        expectedPaise,
        capturedAmountPaise: capturedPaise,
        recordedPaymentId: firstCapturedPaymentId,
        recordedRazorpayOrderId: firstCapturedGatewayOrderId,
        orderStatus: statusBeforeSplit || null,
      });
    } catch {
      // `parkSecondCaptureMismatch` throws 409 SECOND_CAPTURE_MISMATCH after parking.
    }
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return {
      kind: "refused_discrepancy",
      reason: "SECOND_CAPTURE_MISMATCH",
      paymentId: razorpayPaymentId,
    };
  }

  const fulfillment = await guardCaptureFulfillment({
    orderRef,
    orderId,
    razorpayPaymentId,
    razorpayOrderId: gatewayOrderId,
    orderData: preSplitTruth.fresh || orderData,
    capturedAmountPaise: capturedPaise,
  });

  if (fulfillment.outcome === "pending") {
    return {
      kind: "pending",
      reason: "capture_fulfillment_pending",
      paymentId: razorpayPaymentId,
    };
  }
  if (fulfillment.outcome === "already_compensated") {
    if (fulfillment.provenance === "foreign_capture") {
      if (fulfillment.foreignRefundState !== "claiming") {
        await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
      }
      return { kind: "second_capture_queued", paymentId: razorpayPaymentId };
    }
    await settleTerminalCaptureCoupon(
      orderId,
      preSplitTruth.fresh || orderData,
      fulfillment.refundProven === true
    );
    await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "compensated");
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    if (fulfillment.state === "refunded") {
      return { kind: "compensated_refunded", paymentId: razorpayPaymentId };
    }
    if (fulfillment.state === "refund_pending") {
      return { kind: "compensated_refund_pending", paymentId: razorpayPaymentId };
    }
    if (fulfillment.state === "refund_exhausted") {
      return { kind: "compensated_refund_exhausted", paymentId: razorpayPaymentId };
    }
    return { kind: "compensated_refund_failed", paymentId: razorpayPaymentId };
  }
  if (fulfillment.outcome === "refunded") {
    await settleTerminalCaptureCoupon(orderId, preSplitTruth.fresh || orderData, true);
    await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "compensated");
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return { kind: "compensated_refunded", paymentId: razorpayPaymentId };
  }
  if (fulfillment.outcome === "refund_pending") {
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return { kind: "compensated_refund_pending", paymentId: razorpayPaymentId };
  }
  if (fulfillment.outcome === "refund_failed") {
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return { kind: "compensated_refund_failed", paymentId: razorpayPaymentId };
  }
  if (fulfillment.outcome === "refund_exhausted") {
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return { kind: "compensated_refund_exhausted", paymentId: razorpayPaymentId };
  }

  let finished: any;
  try {
    finished = await finishVerifiedPayment({
      orderRef,
      orderData: preSplitTruth.fresh || orderData,
      orderId,
      razorpayOrderId: gatewayOrderId,
      razorpayPaymentId,
      transferResult: null,
      capturedAmountPaise: capturedPaise,
      gatewayCreatedAtMs,
      captureProven: true,
    });
  } catch (err: any) {
    if (err?.code === "CAPTURE_FULFILLMENT_PENDING") {
      return {
        kind: "pending",
        reason: "capture_fulfillment_pending",
        paymentId: razorpayPaymentId,
      };
    }
    throw err;
  }

  if (
    finished.success &&
    !finished.conflict &&
    (intent?.couponSlot || orderData?.couponIntentId) &&
    (fulfillment.outcome === "fulfillable" || fulfillment.outcome === "already_confirmed")
  ) {
    try {
      const outcome = await commitCouponForFulfilledCapture(orderId, gatewayOrderId);
      if (outcome === "flagged") {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Coupon commit was flagged for recovered order ${orderId} (payment ${razorpayPaymentId}) — recorded in coupon_conflicts`,
          orderId,
          razorpayPaymentId,
        }).catch(() => undefined);
      }
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Coupon commit failed for recovered order ${orderId} (payment ${razorpayPaymentId}) after confirmation — delivery continues`,
        orderId,
        razorpayPaymentId,
        errorStack: err?.stack,
      }).catch(() => undefined);
    }
  }

  if (finished.conflict) {
    try {
      await parkSecondCaptureMismatch({
        orderId,
        razorpayOrderId: gatewayOrderId,
        razorpayPaymentId,
        expectedPaise,
        capturedAmountPaise: capturedPaise,
        recordedPaymentId: finished.recordedPaymentId,
        recordedRazorpayOrderId: finished.recordedRazorpayOrderId,
        orderStatus: finished.orderStatus,
      });
    } catch {
      // `parkSecondCaptureMismatch` throws 409 after parking.
    }
    await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
    return {
      kind: "refused_discrepancy",
      reason: "SECOND_CAPTURE_MISMATCH",
      paymentId: razorpayPaymentId,
    };
  }

  if (finished.success) {
    await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "confirmed");
    await pushConfirmedOrderToPos(orderId);
    return {
      kind:
        fulfillment.outcome === "already_confirmed" && !finished.deliveryOtp
          ? "already_confirmed"
          : "confirmed",
      paymentId: razorpayPaymentId,
      ...(finished.deliveryOtp ? { deliveryOtp: finished.deliveryOtp } : {}),
    };
  }

  await clearBlockedMarkerIfSet(preSplitTruth.fresh || orderData);
  return {
    kind: "terminal_late_capture",
    paymentId: razorpayPaymentId,
    refunded: false,
  };
}

/**
 * W7-R6-F2 (P3) — retire the `already confirmed` mirror of a recovered capture
 * from a FRESH TRANSACTIONAL READ.
 *
 * The pre-read snapshot cannot decide the POS queue stamp: a reconciliation
 * park, a recorded POS acceptance, or a settle that commits between that read
 * and this write must survive. So the queue fields are recomputed from the
 * transaction's own read (the same contract `captureRecovery.retireConfirmedMarker`
 * and `petpooja/orderPush.ts#queueOrderForPetpoojaRetry` honour), and the
 * `captureFulfillmentState: "confirmed"` marker always lands so the row leaves
 * the recovery lane.
 *
 * Without `runTransaction` the stamp FAILS CLOSED: only the idempotent marker is
 * written, and the skipped stamp is reported to the caller instead of guessed.
 * A transaction fault likewise writes nothing — the sweep retries next tick.
 *
 * W8-R6-F3 (P3): returns `"stamped" | "failed"` for exactly that reason. The
 * fault used to be a `console.warn` only, while `completeRecoveredCapture`
 * still answered `true`: the sweep treated the row as recovered, cleared its
 * case/stall and re-scanned it for ever, with NO durable marker that the POS
 * stamp was ever missed. The caller now emits one deterministic, deduped
 * `err_capture_stamp_<orderId>` snapshot on failure.
 */
async function stampRecoveredConfirmation(args: {
  orderRef: any;
  orderId: string;
  razorpayPaymentId: string;
}): Promise<"stamped" | "failed"> {
  const markerFields = {
    captureFulfillmentState: "confirmed",
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (!db || typeof (db as any).runTransaction !== "function") {
    console.warn(
      `[Capture Recovery] no transaction support — retiring order ${args.orderId} ` +
        `(payment ${args.razorpayPaymentId}) without a POS queue stamp (fail closed)`
    );
    try {
      await args.orderRef.set(markerFields, { merge: true });
    } catch (err: any) {
      console.warn(
        `[Capture Recovery] could not retire the confirmed marker for ${args.orderId}:`,
        err?.message || err
      );
    }
    // No POS queue stamp was written: the caller owns the durable report.
    return "failed";
  }

  try {
    await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(args.orderRef);
      if (!fresh?.exists) return;
      const freshOrder =
        ((typeof fresh.data === "function" ? fresh.data() : fresh) || {}) as Record<string, any>;
      // A row that is terminal NOW is never queued or pushed, whatever the
      // pre-read said.
      const queueFields = isTerminalOrderStatus(freshOrder)
        ? {}
        : posSyncQueueFields(freshOrder);
      tx.set(args.orderRef, { ...markerFields, ...queueFields }, { merge: true });
    });
    return "stamped";
  } catch (err: any) {
    // Fail closed: no queue stamp is GUESSED from the stale pre-read. The row
    // keeps its previous marker and the caller reports the gap (deterministic
    // snapshot); the next sweep retries this lane.
    console.warn(
      `[Capture Recovery] could not retire the confirmed marker for ${args.orderId} ` +
        `(payment ${args.razorpayPaymentId}) — retried next tick:`,
      err?.message || err
    );
    return "failed";
  }
}

/**
 * RECOVERY-ONLY confirmation (scheduled capture-gate sweep).
 *
 * Used when a paid order's fulfilment decision is `fulfillable` but no channel
 * ever finished the confirmation (the process died between the gate write and
 * the confirm, or every webhook redelivery was lost). It deliberately does NOT
 * re-run the gateway truth checks: the capture was already proven by the
 * channel that made the decision, and this path is only reachable while the
 * gate says `fulfillable` for this payment. It reuses `finishVerifiedPayment`
 * so the CONFIRMED write, OTP hash, audit and the transactional compensation
 * lock are identical to both capture channels, and it pushes the KOT exactly
 * like they do (the POS de-dupes on its own markers).
 *
 * Returns false when the order is no longer confirmable — never throws, so one
 * bad order cannot stop the sweep.
 */
export async function completeRecoveredCapture(args: {
  orderId: string;
  razorpayPaymentId: string;
  orderData?: Record<string, any>;
}): Promise<boolean> {
  const orderId = typeof args.orderId === "string" ? args.orderId.trim() : "";
  const razorpayPaymentId =
    typeof args.razorpayPaymentId === "string" ? args.razorpayPaymentId.trim() : "";
  if (!orderId || !razorpayPaymentId || !db) return false;

  try {
    const orderRef = db.collection("orders").doc(orderId);
    const snap = await orderRef.get();
    if (!snap.exists) return false;
    const orderData = ((snap.data() || {}) as Record<string, any>) || {};

    // The REAL gateway order this capture belongs to. NEVER empty: the old code
    // read one field and passed `""` when it was absent, which stamped an empty
    // `payment.razorpayOrderId`. The obligation drainer's binding check then
    // skipped that order on every tick (`obligation.gatewayOrderId !== ""`), the
    // 25 h TTL freed the coupon slot, and a single-use coupon could fund a
    // second order. See `resolveCapturedGatewayOrderId`.
    const gatewayOrderId = await resolveCapturedGatewayOrderId(orderData);

    // The coupon this order's price depended on (absent for an ordinary order).
    // `couponIntentId` is the payment intent's document id, so it is also the
    // way home to the gateway order above.
    const couponIntentId =
      typeof orderData?.couponIntentId === "string" ? orderData.couponIntentId : "";

    /**
     * Close the coupon bookkeeping of a recovered capture. Total by design: the
     * money decision has already been made, so a coupon fault must never fail the
     * recovery. On a TERMINAL order the slot is settled (returned) and never
     * committed — the sale will not happen.
     */
    const settleRecoveredCoupon = async (terminal: boolean): Promise<void> => {
      if (!couponIntentId && !gatewayOrderId) return;
      try {
        if (terminal) {
          // No refund helper ran on this lane: only an already-REFUNDED
          // (settled) order is proven; a merely CANCELLED order keeps the slot.
          await settleCouponOnTerminalRefund(orderId, couponIntentId || undefined, Date.now(), {
            refundProven: orderStatusCode(orderData) === "REFUNDED",
          });
          return;
        }
        const outcome = await commitCouponForFulfilledCapture(orderId, gatewayOrderId || undefined);
        if (outcome === "flagged") {
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Recovered capture for order ${orderId} could not commit its coupon — flagged in coupon_conflicts for reconciliation`,
            orderId,
            razorpayPaymentId,
          }).catch(() => undefined);
        }
      } catch (err: any) {
        // `commitCouponForFulfilledCapture` already converts refusals; this is a
        // datastore fault. The order is still recovered — never throw it away.
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Coupon settlement failed for recovered capture on order ${orderId} — usage may be unsettled (${err?.message || err})`,
          orderId,
          razorpayPaymentId,
          errorStack: err?.stack,
        }).catch(() => undefined);
      }
    };

    // The transactional lock inside finishVerifiedPayment still applies; this
    // pre-check keeps "already confirmed" idempotent and cheap.
    if (!captureGateAllowsConfirm(orderData, razorpayPaymentId)) return false;

    // ALREADY CONFIRMED (a replay): there is nothing to confirm, but leaving the
    // `fulfillable` mirror behind keeps this order in the recovery page forever.
    // Retire it and report success — the job is done, not skipped.
    const lifecycleCode = orderStatusCode(orderData);
    const alreadyConfirmed =
      isOrderLifecycleConfirmedOrLater(orderData) ||
      orderData?.paymentStatus === "completed" ||
      lifecycleCode === "CONFIRMED";
    if (alreadyConfirmed) {
      // `terminal` still comes from this pre-read: it drives ONLY the coupon
      // settlement and whether the inline KOT push is attempted (both unchanged
      // money/ops behavior). The POS queue stamp below is decided separately,
      // from a fresh transactional read.
      const terminal = isTerminalOrderStatus(orderData);
      // Durable POS queue + push, exactly like the fresh-confirm lane below:
      // an already-confirmed order whose confirm died before any queue stamp
      // (or whose inline push never ran) must still reach the kitchen. The
      // guarded helper is `{}` when acceptance/park/processing already owns
      // the row, and the push dedupes on recorded acceptance — a terminal
      // order is never queued or pushed.
      //
      // W7-R6-F2 (P3): this stamp used to be computed from `orderData`, the
      // pre-read snapshot, and merged unconditionally. A park
      // (`reconciliation_required` / `petpoojaAmbiguousProcessing`), a POS
      // acceptance, or a settle that committed between that read and this write
      // was overwritten with `pending_retry` — the parked row then retried and a
      // dead-letter replay could ring the kitchen twice. The write now re-reads
      // inside `runTransaction` and recomputes terminality + the guarded queue
      // fields from THAT read, and fails closed (no queue stamp) without
      // `runTransaction`, mirroring `captureRecovery.retireConfirmedMarker`.
      //
      // W8-R6-F3 (P3): a FAILED stamp is reported here, deterministically, so
      // "the sweep cleared the case/stall while the POS marker is absent" can
      // never loop silently. One deduped snapshot per order, however many ticks
      // the fault lasts; the confirmation itself still succeeds (the money and
      // fulfilment decision are already made).
      const stamp = await stampRecoveredConfirmation({ orderRef, orderId, razorpayPaymentId });
      if (stamp === "failed") {
        await captureErrorSnapshot(
          {
            source: "payments",
            severity: "medium",
            message:
              `Capture recovery confirmed order ${orderId} but could NOT write its POS ` +
              `pending_retry stamp (no runTransaction support, or a transaction fault) — ` +
              `the order is CONFIRMED and the kitchen still needs a KOT; operator attention required`,
            orderId,
            razorpayPaymentId,
          },
          { snapshotId: `err_capture_stamp_${orderId}` }
        ).catch(() => undefined);
      }
      // A confirmation can write CONFIRMED and then die before its coupon
      // commit; every later capture is `already_confirmed`, so THIS is the last
      // automatic chance to close the obligation. A terminal order is settled
      // instead — it must never be committed (the money is going back).
      await settleRecoveredCoupon(terminal);
      if (!terminal) {
        await pushConfirmedOrderToPos(orderId);
      }
      return true;
    }

    // CAPTURE EVIDENCE ONLY. The old fallback stamped `pricing.grandTotal` as
    // the captured amount when no capture stamp existed; that guess became the
    // REFUND AUTHORITY and settlement capture truth, so a gateway that captured
    // less than the priced bill (manual/partial capture, discounted payable)
    // could be refunded/settled on money that never moved. Unknown stays unknown
    // (null) and the lane raises a review snapshot instead.
    const recordedCapturePaise =
      Number(orderData?.payment?.capturedAmountPaise) ||
      Number(orderData?.["payment.capturedAmountPaise"]) ||
      0;
    const capturedPaise = recordedCapturePaise > 0 ? recordedCapturePaise : undefined;
    if (capturedPaise === undefined) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message:
          `Capture recovery confirmed order ${orderId} (payment ${razorpayPaymentId}) ` +
          `without a recorded capture amount; the priced total was NOT stamped as captured. ` +
          `Refunds/settlement must treat the captured amount as unknown until reconciled.`,
        orderId,
        razorpayPaymentId,
      }).catch(() => undefined);
    }

    const transferResult = null;
    const finished: any = await finishVerifiedPayment({
      orderRef,
      orderData,
      orderId,
      razorpayOrderId: gatewayOrderId,
      razorpayPaymentId,
      transferResult,
      capturedAmountPaise: capturedPaise,
      // Only reachable while the gate says `fulfillable` for this payment:
      // the capture was already proven by the channel that decided it.
      captureProven: true,
    });
    if (!finished?.success) return false;

    // THE RECOVERED FULFILMENT OWES ITS COUPON. Confirming and ringing the
    // kitchen without committing the redemption left the slot `reserved` while
    // the payment was real — the exact double-use hole this lane closes.
    await settleRecoveredCoupon(false);

    await pushConfirmedOrderToPos(orderId);
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message: `Capture fulfilment recovered: order ${orderId} confirmed by the scheduled sweep after its gate stalled (payment ${razorpayPaymentId})`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    return true;
  } catch (err: any) {
    console.warn(
      `[Capture Recovery] confirmation failed for order ${orderId} — retried next tick:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Test seam for the live gateway fetch (B2-S1): unit tests inject a stub so
 * no test ever touches the Razorpay network. Production always uses the SDK.
 */
let paymentsFetchOverride: ((paymentId: string) => Promise<any>) | null = null;

/** Test-only: stub/unstub the live Razorpay payment fetch. */
export function __setPaymentsFetchForTests(
  fn: ((paymentId: string) => Promise<any>) | null
): void {
  paymentsFetchOverride = fn;
}

/**
 * Test seam for the refund POST: unit tests inject a failing stub so the
 * gateway-failure path (claim release) is exercised without the network.
 */
let refundPostOverride:
  | ((paymentId: string, payload: Record<string, any>, key: string) => Promise<any>)
  | null = null;

/** Test-only: stub/unstub the live Razorpay refund POST. */
export function __setRefundPostForTests(
  fn: ((paymentId: string, payload: Record<string, any>, key: string) => Promise<any>) | null
): void {
  refundPostOverride = fn;
}

/**
 * Does the LIVE gateway already show a refund on this payment?
 *
 * This is the guard that stops "fed AND refunded": staff can refund in the
 * Razorpay dashboard at any moment, and an automatic recovery that confirms
 * afterwards would cook food that has already been returned.
 *
 * Returns:
 *  - `refunded`    — the gateway reports a refunded amount / refund status;
 *  - `clean`       — the gateway answered and shows no refund;
 *  - `unknown`     — the read failed (or was ambiguous): the caller must NOT
 *                    confirm this tick (fail closed) and must not treat the
 *                    failed read as a recovery failure.
 *
 * Uses the SAME fetch seam as verify (`__setPaymentsFetchForTests`) so no test
 * touches the network, and never writes anything.
 */
export type GatewayRefundProbe = "refunded" | "clean" | "unknown";

export async function probeGatewayRefund(
  razorpayPaymentId: string
): Promise<GatewayRefundProbe> {
  if (!razorpayPaymentId) return "unknown";
  let payment: any;
  try {
    payment = paymentsFetchOverride
      ? await paymentsFetchOverride(razorpayPaymentId)
      : await getRazorpayClient().payments.fetch(razorpayPaymentId);
  } catch (err: any) {
    console.warn(
      `[Payments] refund probe failed for ${razorpayPaymentId} — treating as unknown:`,
      err?.message || err
    );
    return "unknown";
  }
  if (!payment || typeof payment !== "object") return "unknown";

  const refundedPaise = Number(payment.amount_refunded);
  if (Number.isFinite(refundedPaise) && refundedPaise > 0) return "refunded";
  const refundStatus = String(payment.refund_status ?? "").toLowerCase();
  if (refundStatus && refundStatus !== "null" && refundStatus !== "none") {
    return "refunded";
  }
  // A payment whose own status says refunded also counts.
  if (String(payment.status ?? "").toLowerCase() === "refunded") return "refunded";
  // An explicit, readable status with no refund fields is proof of "clean".
  if (typeof payment.status === "string" && payment.status.length > 0) return "clean";
  return "unknown";
}

/**
 * Does the FRESHLY-read order already prove a capture?
 *
 * A `payment.captured` webhook can confirm the order between this verify's
 * gateway fetch (which saw `authorized`) and the parked-marker write below.
 * Overwriting that proven capture with `awaiting_capture` left a CONFIRMED,
 * paid order permanently contradictory: a later verify takes the
 * `alreadyCompleted` branch (which never restored the status), the webhook
 * redelivery is suppressed as `suppressed_later_state`, and the awaiting
 * sweep only escalates the contradiction every six hours.
 */
function orderProvesCaptureFresh(data: Record<string, any> | undefined): boolean {
  if (!data) return false;
  const paymentStatus = String(data.paymentStatus ?? "").trim().toLowerCase();
  const nestedStatus = String(data.payment?.status ?? "").trim().toLowerCase();
  const lifecycle = String(
    (typeof data.status === "string" ? data.status : data.status?.code) ?? ""
  )
    .trim()
    .toUpperCase();
  if (["captured", "paid", "completed"].includes(paymentStatus)) return true;
  if (["captured", "paid"].includes(nestedStatus)) return true;
  // An admitted online order can only be CONFIRMED after a proven capture.
  return [
    "CONFIRMED",
    "PREPARING",
    "READY",
    "READY_TO_SERVE",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
    "COMPLETED",
    "PICKED_UP",
  ].includes(lifecycle);
}

/**
 * Fetches the live Razorpay payment and binds it to the server-priced order.
 * Fail-closed: order binding, paise amount, captured status, and currency must
 * ALL match. Any mismatch writes a payment_discrepancies doc for ops review
 * and throws — the caller never confirms the order on these paths.
 *
 * NO AUTO-CAPTURE: an authorized-but-uncaptured payment is parked as
 * awaiting_capture and refused. Capturing server-side without an explicit
 * capture intent would charge customers outside the checkout they approved.
 *
 * Returns the captured amount in paise for downstream transfer-cap checks.
 */
async function assertLivePaymentMatchesOrder(args: {
  orderRef: any;
  orderId: string;
  orderData: any;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  expectedPaise: number;
}): Promise<{ amountPaise: number; createdAtMs?: number }> {
  const { orderRef, orderId, razorpayOrderId, razorpayPaymentId, expectedPaise } = args;

  let payment: any;
  try {
    // Test seam first: unit tests stub the fetch so no test ever touches the
    // Razorpay network. Production always goes through the SDK client.
    payment = paymentsFetchOverride
      ? await paymentsFetchOverride(razorpayPaymentId)
      : await getRazorpayClient().payments.fetch(razorpayPaymentId);
  } catch (err: any) {
    // Fail CLOSED: an unreadable payment is never confirmed — the client
    // retries verify with the same key (no double charge; no stranded charge
    // confirmed blind).
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Razorpay payment fetch failed for ${razorpayPaymentId} — refusing verify, client must retry`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    });
    const unknown: any = new Error(
      "Payment status is temporarily unavailable — please retry verification (you will not be charged twice)."
    );
    unknown.statusCode = 503;
    unknown.code = "PAYMENT_STATUS_UNKNOWN";
    unknown.retryAfterMs = 2000;
    throw unknown;
  }

  const parkDiscrepancy = async (reason: string, extra: Record<string, any>) => {
    const docId = `dis_${slug(orderId)}_${slug(razorpayPaymentId)}`;
    await db.collection("payment_discrepancies").doc(docId).set(
      {
        orderId,
        razorpayOrderId,
        razorpayPaymentId,
        expectedPaise,
        actualPaise: typeof payment?.amount === "number" ? payment.amount : null,
        gatewayStatus: payment?.status || null,
        reason,
        status: "needs_review",
        createdAt: FieldValue.serverTimestamp(),
        ...extra,
      },
      { merge: true }
    );
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Payment discrepancy for order ${orderId}: ${reason} — parked for review, order NOT confirmed`,
      orderId,
      razorpayPaymentId,
    });
  };

  if (payment?.order_id !== razorpayOrderId) {
    await parkDiscrepancy("ORDER_MISMATCH", { gatewayOrderId: payment?.order_id || null });
    const err: any = new Error(
      "This payment belongs to a different order — verification refused. Contact support if money left your account."
    );
    err.statusCode = 409;
    err.code = "ORDER_MISMATCH";
    throw err;
  }

  // P1-F: when the gateway payment CARRIES a notes.orderId (every order we mint
  // does — RZ1 writes it at creation), it must name this same internal order.
  // A capture created for another internal order can never confirm this one,
  // however well the amounts line up. A payment with NO notes predates RZ1;
  // the mandatory intent binding above is then the authority, so it is not
  // refused for the absence alone.
  const notedOrderId = payment?.notes?.orderId;
  if (
    typeof notedOrderId === "string" &&
    notedOrderId.length > 0 &&
    notedOrderId !== args.orderId
  ) {
    await parkDiscrepancy("ORDER_NOTE_MISMATCH", {
      gatewayOrderId: payment?.order_id || null,
      gatewayNotedOrderId: notedOrderId,
    });
    const err: any = new Error(
      "This payment was created for a different order — verification refused. Contact support if money left your account."
    );
    err.statusCode = 409;
    err.code = "ORDER_MISMATCH";
    throw err;
  }

  if (Number(payment?.amount) !== expectedPaise) {
    await parkDiscrepancy("AMOUNT_MISMATCH", {});
    const err: any = new Error(
      "The amount paid does not match your order total — verification refused. Contact support if money left your account."
    );
    err.statusCode = 409;
    err.code = "AMOUNT_MISMATCH";
    throw err;
  }

  if (payment?.currency && payment.currency !== "INR") {
    await parkDiscrepancy("CURRENCY_MISMATCH", { currency: payment.currency });
    const err: any = new Error(
      "This payment is not in INR — verification refused. Contact support if money left your account."
    );
    err.statusCode = 409;
    err.code = "CURRENCY_MISMATCH";
    throw err;
  }

  if (payment?.status !== "captured") {
    // Parked, never auto-captured (see doc comment above).
    //
    // C11: the parked state is a DEAD END unless the payment id is recorded and
    // something asks the gateway what happened to it. `awaitingCapturePaymentId`
    // + `awaitingCaptureSince` are what the scheduled `awaitingCaptureSweep`
    // reads: once the hold is gone (failed/created/cancelled) it releases the
    // marker so the unpaid-order sweep can cancel; while it is still
    // `authorized` the order stays blocked and ops is paged. Without these two
    // fields the order sat PLACED for ever and the hold was never voided.
    //
    // The nested `payment` map is carried through so a shallow-merge harness
    // (and real Firestore's recursive merge) land the same document: dropping
    // `payment.method` here would hide the order from the expiry predicates.
    //
    // MONOTONIC: the marker is written inside a transaction that re-reads the
    // order first. A capture that landed between the gateway fetch above and
    // this write must never be overwritten with `awaiting_capture` (that state
    // was sticky and paged ops forever); in that case the write is skipped.
    const awaitingMarkerPatch = {
      paymentStatus: "awaiting_capture",
      "payment.status": "awaiting_capture",
      payment: {
        ...(args.orderData?.payment &&
        typeof args.orderData.payment === "object" &&
        !Array.isArray(args.orderData.payment)
          ? args.orderData.payment
          : {}),
        status: "awaiting_capture",
        awaitingCapturePaymentId: razorpayPaymentId,
      },
      awaitingCapturePaymentId: razorpayPaymentId,
      awaitingCaptureSince: Date.now(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    try {
      await db.runTransaction(async (tx: any) => {
        const snap = await tx.get(orderRef);
        const fresh =
          snap && snap.exists !== false && typeof snap.data === "function"
            ? snap.data()
            : undefined;
        if (orderProvesCaptureFresh(fresh)) {
          console.log(
            `[Payments] verify saw an uncaptured gateway payment for ${orderId}, but the order already proves capture - parked marker NOT written`
          );
          return;
        }
        tx.set(orderRef, awaitingMarkerPatch, { merge: true });
      });
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Awaiting-capture marker could not be written for order ${orderId} - client must retry verify`,
        orderId,
        razorpayPaymentId,
        errorStack: err?.stack,
      });
      const unknown: any = new Error(
        "Payment status is temporarily unavailable - please retry verification (you will not be charged twice)."
      );
      unknown.statusCode = 503;
      unknown.code = "PAYMENT_STATUS_UNKNOWN";
      unknown.retryAfterMs = 2000;
      throw unknown;
    }
    await parkDiscrepancy("PAYMENT_NOT_CAPTURED", {});
    const err: any = new Error(
      "Your payment has not been captured yet — verification refused and nothing was charged beyond authorization. Please retry; contact support if the hold does not release."
    );
    err.statusCode = 409;
    err.code = "PAYMENT_NOT_CAPTURED";
    throw err;
  }

  const capturedPaise = Number(payment.amount);
  const gatewayCreatedRaw = Number(payment.created_at);
  return {
    amountPaise: capturedPaise,
    ...(Number.isFinite(gatewayCreatedRaw) && gatewayCreatedRaw > 0
      ? { createdAtMs: Math.round(gatewayCreatedRaw * 1000) }
      : {}),
  };
}

/**
 * Writes the CONFIRMED order state, OTP hash, and payment audit after a
 * verified payment. Split out so the transfer-claim race loser reuses the
 * winner's result through the identical write path (no divergent copies).
 */
async function finishVerifiedPayment(args: {
  orderRef: any;
  orderData: any;
  orderId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  transferResult: any;
  /** Live-fetched captured paise (undefined on mock/legacy paths). */
  capturedAmountPaise?: number;
  /** F2: the gateway payment's own time (ms), so the fee month cannot move. */
  gatewayCreatedAtMs?: number;
  /** Capture already proven by the caller (recovery lane); OR-ed with the
   * amount/mock proof below, never a substitute for it on a fresh verify. */
  captureProven?: boolean;
}) {
  const { orderRef, orderData, orderId, razorpayOrderId, razorpayPaymentId, transferResult, capturedAmountPaise, gatewayCreatedAtMs } = args;

  // R06 corrective pass: real transactions only. Tests implement the
  // required `db.runTransaction` interface instead of a non-atomic shim.
  if (!db || typeof (db as any).runTransaction !== "function") {
    throw new Error("finishVerifiedPayment requires a transactional datastore");
  }

  const txOutcome: any = await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(orderRef);
    if (!snap || !snap.exists) {
      const missing: any = new Error(`Cannot confirm payment: order ${orderId} no longer exists.`);
      missing.code = "ORDER_NOT_FOUND";
      missing.statusCode = 404;
      throw missing;
    }
    const fresh: any = snap.data() || {};

    // COMPENSATION LOCK, checked FIRST (see captureFulfillment.ts). A
    // compensated capture stamps payment truth, so every "already paid" guard
    // below would otherwise fall through and re-confirm refunded food.
    if (!captureGateAllowsConfirm(fresh, razorpayPaymentId)) {
      return {
        gateRefused: true,
        gateState: fresh?.captureFulfillment?.state ?? null,
        orderStatus: String(
          typeof fresh?.status === "string" ? fresh.status : fresh?.status?.code ?? ""
        ).toUpperCase(),
      };
    }

    // FRESH SNAPSHOT BINDING CHECK (Finding 1 transactional backstop)
    // `captureProven` (the recovery lane's gate-proven capture) ORs in exactly
    // as documented on the parameter: without it, a recovery confirm with no
    // derivable amount skipped this check and stamped a SECOND payment over
    // the recorded first capture.
    const provenCaptured =
      args.captureProven === true ||
      typeof capturedAmountPaise === "number" ||
      config.mock.paymentGateway === true;
    const recordedPaymentId =
      readRecordedPaymentField(fresh, "razorpayPaymentId") ||
      readRecordedPaymentField(fresh, "capturedPaymentId");
    const recordedRazorpayOrderId =
      readRecordedPaymentField(fresh, "razorpayOrderId");
    const foreignPayment =
      !!recordedPaymentId && !!razorpayPaymentId && recordedPaymentId !== razorpayPaymentId;
    const foreignGatewayOrder =
      !!recordedRazorpayOrderId && !!razorpayOrderId && recordedRazorpayOrderId !== razorpayOrderId;

    if (provenCaptured && (foreignPayment || foreignGatewayOrder)) {
      // Return conflict outcome: NO writes, NO OTP mint, NO audit, NO coin debit
      return {
        conflict: true,
        recordedPaymentId,
        recordedRazorpayOrderId,
        orderStatus: typeof fresh?.status === "string" ? fresh.status : fresh?.status?.code,
      };
    }

    // T3.2 — ATOMIC CAPTURED-PAYMENT CLAIM (verify path): mirrored from the
    // webhook confirm tx. One captured payment may confirm at most ONE
    // internal order; a claim owned by a DIFFERENT order suppresses this
    // confirmation before any write, OTP mint, audit or coin debit. No
    // live-API fetch here — the binding decision stays inside the tx.
    const t32Claim = await (async () => {
      return claimCapturedPaymentInTx(tx, db, {
        razorpayPaymentId,
        orderId,
        razorpayOrderId,
        amountPaise:
          typeof capturedAmountPaise === "number"
            ? capturedAmountPaise
            : Number(fresh?.pricing?.grandTotal) > 0
            ? Math.round(Number(fresh.pricing.grandTotal) * 100)
            : null,
      });
    })();
    if (t32Claim.kind === "reused_by_other_order") {
      return {
        conflict: true,
        reusedCapture: true,
        recordedPaymentId,
        recordedRazorpayOrderId,
        reusedByOrderId: t32Claim.recordedOrderId,
        orderStatus: typeof fresh?.status === "string" ? fresh.status : fresh?.status?.code,
      };
    }

    const statusCodeRaw =
      typeof fresh?.status === "string" ? fresh.status : fresh?.status?.code;
    const normalized = String(statusCodeRaw || "").toUpperCase();
    const alreadyCompleted =
      fresh?.paymentStatus === "completed" ||
      fresh?.["payment.status"] === "completed" ||
      normalized === "CONFIRMED";
    const laterStatus =
      CONFIRMED_LATER_STATUSES.has(normalized) ||
      fresh?.status?.terminal === true ||
      fresh?.terminal === true;
    const terminalCheck = isOrderTerminalForRouteTransfer(fresh);
    const terminalCanceledOrRefunded =
      isCancelledOrderStatusCode(normalized) ||
      normalized === "REFUNDED" ||
      terminalCheck.isTerminal;
    const hasHash = hasDeliveryOtpHash(fresh);

    const performedConfirm = !alreadyCompleted && !laterStatus && !terminalCanceledOrRefunded;

    // Brand-new confirmation path. One shared mint (see mintDeliveryOtp): the
    // hash is written in the SAME transaction as CONFIRMED, and an existing
    // hash is never overwritten.
    if (performedConfirm) {
      const mintedOtp = mintDeliveryOtp(fresh, orderRef.id);
      const capturedPaiseStamp =
        typeof capturedAmountPaise === "number" && Number.isFinite(capturedAmountPaise)
          ? capturedAmountPaise
          : undefined;
      const updatePayload: Record<string, any> = {
        paymentStatus: "completed",
        // Legacy dotted aliases kept during migration: both-shape readers in
        // the apps and older functions read the literal form directly.
        "payment.status": "completed",
        // F8: the payment stream marker. Clients can never write it, so an
        // analytics reader can tell a gateway capture from cash/counter.
        paymentChannel: "razorpay",
        // RECOVERY SCAN STATE: a terminal confirmation means this order is done
        // and must LEAVE the recovery sweep's `fulfillable` lane. Leaving the
        // state behind let the first N healthy orders fill the bounded page
        // forever, starving a later crashed paid order. The nested record stays
        // (it is the audit trail and the compensation lock).
        captureFulfillmentState: "confirmed",
        "payment.razorpayPaymentId": razorpayPaymentId,
        // NEVER stamp an empty gateway id: a recovered capture whose gateway
        // order could not be proven must not claim one (the coupon obligation
        // drainer keys its binding check on this field). The real id is
        // resolved by `resolveCapturedGatewayOrderId`.
        ...(razorpayOrderId ? { "payment.razorpayOrderId": razorpayOrderId } : {}),
        "payment.verifiedAt": FieldValue.serverTimestamp(),
        // F2: the gateway payment's own creation time (ms) — the monthly-fee
        // month is decided by when the customer paid, not by our clock.
        ...(typeof gatewayCreatedAtMs === "number" && Number.isFinite(gatewayCreatedAtMs)
          ? { "payment.gatewayCreatedAtMs": gatewayCreatedAtMs }
          : {}),
        // M7: ONE authoritative capture instant, stamped by verify AND the
        // recovery path (this function is shared by both). Never wall-clock:
        // an unknown gateway time is flagged unresolved, never guessed.
        // Provider-confirmed and manually resolved captures are terminal: a
        // later verify or recovery must never downgrade either to pending/unknown.
        ...(isProviderConfirmedCapture(fresh) || isManuallyConfirmedCapture(fresh) ? {} : settlementCapturePending()),
        ...(capturedPaiseStamp !== undefined
          ? {
              "payment.capturedAmountPaise": capturedPaiseStamp,
              // M8 r4: receipt evidence is stamped in the SAME transaction as
              // the captured amount. Without it the receipt stays neutral.
              receiptEvidence: receiptEvidenceStamp("capture", capturedPaiseStamp),
            }
          : {}),
        // Mirror the same truth into the nested object the apps actually read.
        // CANONICAL nested payment map (the queryable shape) — the refund.processed
        // webhook looks orders up by `where("payment.razorpayPaymentId", …)`,
        // i.e. the NESTED path; a top-level dotted-literal field is invisible to
        // that query. Without this the customer app also sees
        // payment.status=pending after a successful capture and refuses to
        // finalize the paid order.
        payment: {
          ...(fresh?.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment)
            ? fresh.payment
            : {}),
          status: "completed",
          razorpayPaymentId,
          ...(razorpayOrderId ? { razorpayOrderId } : {}),
          transactionId: razorpayPaymentId,
          ...(capturedPaiseStamp !== undefined
            ? { capturedAmountPaise: capturedPaiseStamp }
            : {}),
          ...(typeof gatewayCreatedAtMs === "number" && Number.isFinite(gatewayCreatedAtMs)
            ? { gatewayCreatedAtMs }
            : {}),
          verifiedAt: FieldValue.serverTimestamp(),
        },
        status: {
          code: "CONFIRMED",
          label: "Order confirmed",
          kind: "upcoming",
          terminal: false,
        },
        // B5: a successful confirmation RETIRES any earlier reconciliation
        // marker. Without this, a park that is later resolved (customer retry,
        // ops fix) would leave the order confirmed AND still telling the payer
        // "payment not confirmed yet — do not pay again". `null` rather than a
        // field delete so every datastore/mock agrees the marker is gone.
        reconciliation: null,
        ...(fresh?.unpaidExpiryBlockedCapture !== undefined &&
        fresh?.unpaidExpiryBlockedCapture !== null
          ? { unpaidExpiryBlockedCapture: null }
          : {}),
        // KOT DURABILITY (webhook parity): queue the POS sync in THIS
        // transaction, from the fresh snapshot, exactly as the webhook
        // confirm does. The inline `pushConfirmedOrderToPos` fast path after
        // this commit may still fail before writing anything — a disabled
        // bridge (`PetpoojaDisabledError` is thrown before any write), a
        // crash, or a failed push-claim transaction — and without the queue
        // stamp the retry worker would never see this paid order. The helper
        // is `{}` for a row already owned by acceptance/park/processing
        // state, so a synced or parked order is never dragged back.
        ...posSyncQueueFields(fresh),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (mintedOtp) {
        updatePayload.deliveryOtpHash = mintedOtp.deliveryOtpHash;
        updatePayload.deliveryOtpVersion = mintedOtp.deliveryOtpVersion;
      }
      // RECOVERY SCAN STATE: this order is now terminally confirmed, so it must
      // not keep occupying a bounded `fulfillable` recovery page.
      updatePayload.captureFulfillmentState = "confirmed";
      tx.set(orderRef, updatePayload, { merge: true });
      return {
        performedConfirm: true,
        generatedOtp: mintedOtp?.otp,
        fresh,
        terminalCanceledOrRefunded: false,
        statusCode: normalized,
      };
    }

    // Atomic exactly-once OTP/hash backfill for payments that were confirmed by
    // the webhook (or another transaction) without a delivery OTP hash. Only
    // when the order did not already carry a hash. Never overwrite an existing
    // hash (idempotent), and never leak a wrong/random OTP on retry.
    let generatedOtp: string | undefined;
    const backfillEligible =
      isDeliveryOtpEligible(fresh) &&
      alreadyCompleted &&
      !hasHash &&
      !terminalCanceledOrRefunded &&
      (normalized === "CONFIRMED" || laterStatus === false);
    // Already-confirmed durability: a replayed verify whose confirm tx died
    // before stamping the POS queue must still leave the order visible to
    // the retry worker. The guarded helper returns `{}` for rows owned by
    // acceptance/park/processing state, so this can never drag a synced or
    // parked order back — and a terminal order is never queued.
    const alreadyConfirmedQueueFields = terminalCanceledOrRefunded
      ? {}
      : posSyncQueueFields(fresh);
    if (backfillEligible) {
      const minted = mintDeliveryOtp(fresh, orderRef.id);
      if (minted) {
        generatedOtp = minted.otp;
        tx.set(
          orderRef,
          {
            deliveryOtpHash: minted.deliveryOtpHash,
            deliveryOtpVersion: minted.deliveryOtpVersion,
            // B5: this path only runs for an ALREADY-confirmed order, so it is
            // also the natural place to retire a stale reconciliation marker.
            reconciliation: null,
            ...alreadyConfirmedQueueFields,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } else if (Object.keys(alreadyConfirmedQueueFields).length > 0) {
        tx.set(
          orderRef,
          {
            ...alreadyConfirmedQueueFields,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    } else if (Object.keys(alreadyConfirmedQueueFields).length > 0) {
      // No-op replay (hash present / not OTP-eligible): the queue stamp is
      // the only write this replay owes.
      tx.set(
        orderRef,
        {
          ...alreadyConfirmedQueueFields,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    // Repair a stale parked marker left by a losing verify race: the order is
    // PROVEN captured here, but still carries `awaiting_capture` fields written
    // by a verify whose gateway fetch predated the capture. Nothing else
    // repaired it (a later verify took this same replay branch and the webhook
    // redelivery is suppressed as `suppressed_later_state`).
    const staleAwaitingMarker =
      fresh?.paymentStatus === "awaiting_capture" ||
      fresh?.["payment.status"] === "awaiting_capture" ||
      fresh?.payment?.status === "awaiting_capture" ||
      fresh?.awaitingCapturePaymentId != null ||
      fresh?.awaitingCaptureSince != null;
    const priorPaymentForRepair =
      fresh?.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment)
        ? fresh.payment
        : {};
    const awaitingRepairFields: Record<string, any> =
      alreadyCompleted && staleAwaitingMarker && !terminalCanceledOrRefunded
        ? {
            paymentStatus: "completed",
            "payment.status": "completed",
            awaitingCapturePaymentId: FieldValue.delete(),
            awaitingCaptureSince: FieldValue.delete(),
            payment: {
              ...priorPaymentForRepair,
              status: "completed",
              awaitingCapturePaymentId: FieldValue.delete(),
            },
            updatedAt: FieldValue.serverTimestamp(),
          }
        : {};
    if (Object.keys(awaitingRepairFields).length > 0) {
      tx.set(orderRef, awaitingRepairFields, { merge: true });
    }

    const staleBlockedMarker =
      fresh?.unpaidExpiryBlockedCapture !== undefined &&
      fresh?.unpaidExpiryBlockedCapture !== null;
    if (staleBlockedMarker && !terminalCanceledOrRefunded && alreadyCompleted) {
      tx.set(
        orderRef,
        {
          unpaidExpiryBlockedCapture: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return {
      performedConfirm: false,
      generatedOtp,
      fresh,
      terminalCanceledOrRefunded,
      terminalReason: terminalCheck.reason ?? null,
      statusCode: normalized,
    };
  });

  if (txOutcome.gateRefused) {
    const refused: any = new Error(
      "This payment's fulfilment is still being decided, or it was already refunded — nothing further was charged. Please retry in a moment."
    );
    refused.statusCode = 202;
    refused.code = "CAPTURE_FULFILLMENT_PENDING";
    refused.retryAfterMs = 2000;
    throw refused;
  }

  if (txOutcome.conflict) {
    return {
      conflict: true,
      success: false,
      reusedCapture: !!txOutcome.reusedCapture,
      reusedByOrderId: txOutcome.reusedByOrderId ?? null,
      recordedPaymentId: txOutcome.recordedPaymentId,
      recordedRazorpayOrderId: txOutcome.recordedRazorpayOrderId,
      orderStatus: txOutcome.orderStatus,
      confirmedOrderId: orderId,
      paymentId: razorpayPaymentId,
      transfer: null,
      deliveryOtp: undefined,
    };
  }

  if (txOutcome.performedConfirm) {
    const auditId = `aud_${Date.now()}_${razorpayPaymentId.substring(0, 10)}`;
    await db.collection("payment_audits").doc(auditId).set({
      orderId,
      razorpayOrderId: razorpayOrderId || null,
      razorpayPaymentId,
      status: "success",
      action: "payment_captured",
      amountPaise: txOutcome.fresh?.pricing?.grandTotal
        ? Math.round(txOutcome.fresh.pricing.grandTotal * 100)
        : null,
      transferResult,
      createdAt: FieldValue.serverTimestamp(),
    });

    // No Grill-Coins debit runs here any more: redemption is refused at intent
    // creation (D31-D33), so no captured order can carry a coin discount. The
    // coin ledger, earn path and staff adjustments are untouched — only the
    // redemption path on the payment lane is gone.
  }

  // TERMINAL RACE (cancel committed after verifyPayment's pre-split read):
  // the capture is proven but this transaction re-detected a cancelled/
  // refunded order. Run the pre-split branch's late-capture handling —
  // refund (or park if ineligible), coupon settlement, reconciliation
  // marker — AFTER the tx, then still refuse. Never confirms, never throws
  // the terminal result away over a handling fault.
  if (txOutcome.terminalCanceledOrRefunded) {
    const captureProvenNow =
      args.captureProven === true ||
      typeof capturedAmountPaise === "number" ||
      config.mock.paymentGateway === true;
    if (captureProvenNow) {
      try {
        await handleTerminalLateCapture({
          orderRef,
          orderId,
          razorpayOrderId,
          razorpayPaymentId,
          orderData: txOutcome.fresh || orderData,
          capturedAmountPaise,
          terminalReason: txOutcome.terminalReason ?? null,
          orderStatus: txOutcome.statusCode || null,
        });
      } catch (err: any) {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Terminal late-capture handling failed for order ${orderId} (payment ${razorpayPaymentId}) — capture refused, manual reconciliation required (${err?.message || err})`,
          orderId,
          razorpayPaymentId,
          errorStack: err?.stack,
        }).catch(() => undefined);
      }
    }
  }

  const terminalCode = txOutcome.terminalCanceledOrRefunded ? "ORDER_TERMINAL" : undefined;
  return {
    success: !txOutcome.terminalCanceledOrRefunded,
    ...(terminalCode ? { code: terminalCode } : {}),
    confirmedOrderId: orderId,
    paymentId: razorpayPaymentId,
    transfer: transferResult,
    deliveryOtp: txOutcome.generatedOtp,
  };
}

/**
 * Post-confirm KOT dispatch for the client verify channel (webhook parity).
 *
 * Deliberately never throws. The payment is already captured, so a POS problem
 * is a kitchen-sync problem, not a payment problem: the confirm transaction
 * has already durably queued `pending_retry`, `pushOrderToPetpooja` writes
 * the authoritative failure state itself (`pending_retry`, or
 * `reconciliation_required` for a transport-ambiguous POST) and releases its
 * claim — and when a push wrote NOTHING (disabled bridge thrown before any
 * write, failed claim transaction) this helper re-queues idempotently
 * before swallowing, so the failure state is never masked by a 500 to the
 * payer nor lost between the lanes.
 */
export async function pushConfirmedOrderToPos(orderId: string): Promise<void> {
  // Best-effort durable queue for a push that wrote nothing (disabled
  // bridge, failed push-claim transaction). `queueOrderForPetpoojaRetry`
  // re-reads the order transactionally and only stamps `pending_retry`
  // when no acceptance/park/processing/terminal state already owns the row,
  // so this is a no-op in exactly the states the retry machinery already
  // owns. Guarded: a partial POS-barrel double without the helper simply
  // reports "not queued" instead of throwing on the payment path.
  const queueForRetry = async (petpooja: any): Promise<boolean> => {
    try {
      const fn = petpooja?.queueOrderForPetpoojaRetry;
      return typeof fn === "function" ? !!(await fn(orderId)) : false;
    } catch {
      return false;
    }
  };
  let petpooja: any = null;
  try {
    // Lazy: the POS barrel is not on the payment path's import cost, and tests
    // that never confirm never load it.
    petpooja = await import("../petpooja");
    const pushed = await petpooja.pushOrderToPetpooja(orderId);
    if (!pushed) {
      // `false` covers busy (a concurrent sender owns the claim), parked,
      // terminal and gone — none of which this attempt queued. Only claim
      // the retry worker owns the sync when a queue stamp is actually on
      // the order after an idempotent queue attempt.
      const queued = await queueForRetry(petpooja);
      console.warn(
        queued
          ? `[Payments] KOT push deferred for order ${orderId} — durably queued pending_retry, retry worker owns the POS sync`
          : `[Payments] KOT push did not confirm for order ${orderId} — no pending_retry queue written by this attempt (in-flight, parked or terminal state, if any, is already on the order)`
      );
    }
  } catch (err: any) {
    // A claim-transaction failure throws a typed retryable error carrying
    // whether the push already queued the order durably; a disabled bridge
    // throws before any write, so the queue attempt below is what leaves
    // the row visible to the retry worker (the confirm transaction above
    // normally stamped it already, making this idempotent).
    const queued =
      err?.queuedForRetry === true ||
      (await queueForRetry(petpooja).catch(() => false));
    console.warn(
      `[Payments] KOT push failed for order ${orderId} (${err?.code || "error"}) — ${
        queued
          ? "durably queued pending_retry, retry worker owns the POS sync"
          : "NOT queued by this attempt — no retry worker will see this order until the queue is repaired"
      }:`,
      err?.message || err
    );
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: queued
        ? `Post-confirm KOT push failed for order ${orderId} — paid order stays confirmed and is durably queued pending_retry for the POS retry worker`
        : `Post-confirm KOT push failed for order ${orderId} — paid order stays confirmed but was NOT queued pending_retry by this attempt; POS sync needs operator attention`,
      orderId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
}

export interface RefundParams {
  orderId: string;
  razorpayPaymentId: string;
  amountRupees?: number;
  reason?: string;
  refundRequestId?: string;
}

/**
 * Razorpay's documented maximum length for ONE `notes` value (the API accepts
 * 15 key/value pairs, keys ≤255 and values ≤512 characters). Anything longer is
 * rejected with `400 Notes validation failed`.
 * Source: https://razorpay.com/docs/api/refunds/create-normal#errors
 */
export const REFUND_NOTES_MAX_CHARS = 512;

/**
 * Fixed-width collision-resistant hash of unambiguous [orderId, paymentId, requestId].
 * Formats a bounded, safe idempotency key for the Razorpay X-Refund-Idempotency header.
 */
export function computeGatewayRefundKey(orderId: string, paymentId: string, requestId: string): string {
  const unambiguous = JSON.stringify([orderId, paymentId, requestId]);
  const digest = crypto.createHash("sha256").update(unambiguous).digest("hex");
  return `rfnd_${digest}`;
}

/**
 * C11 — the gateway idempotency key for a specific ATTEMPT of one refund
 * request.
 *
 * Attempt 1 keeps the historical key byte-for-byte (refunds already on the wire
 * keep replaying), and later attempts MUST differ. Razorpay dedupes by key:
 * replaying the key of a refund it has already marked `failed` returns the
 * failure again, so the same-request retry the refund console offers would
 * report "pending" for ever without ever moving money.
 */
export function computeGatewayRefundKeyForAttempt(
  orderId: string,
  paymentId: string,
  requestId: string,
  attempt: number
): string {
  const generation = Math.max(1, Math.trunc(Number(attempt) || 1));
  return generation === 1
    ? computeGatewayRefundKey(orderId, paymentId, requestId)
    : computeGatewayRefundKey(orderId, paymentId, `${requestId}#${generation}`);
}

/**
 * Deterministic server-only id for the `payment_refund_requests` record of one
 * [order, payment, request] identity. Exported so the `refund.processed`
 * webhook can address the SAME record the released attempt created — the
 * correlation must be derived, never guessed from a free-text field (the
 * refund payload notes still carry only orderId/reason).
 */
export function refundRequestDocId(
  orderId: string,
  paymentId: string,
  requestId: string
): string {
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([orderId, paymentId, requestId]))
    .digest("hex");
  return `prfnd_${digest.slice(0, 48)}`;
}

/**
 * The operator-visible `refunds/{id}` row a partner CANCEL key must close, or
 * "" when the key names none.
 *
 * `cancel_refund_<orderId>` (built by the partner's buildCancelRefundKey) has
 * no row named after the request itself. The durable review row for a paid
 * cancellation is the deterministic cancel obligation
 * `refunds/refund_cancel_<orderId>`, written by
 * `ensureCancelledPaidRefundObligation`. It is derived with the SAME
 * `cancelRefundRequestId` helper the queue uses (never re-spelled here), and
 * ONLY when the key names this very order: a foreign or malformed key must
 * never address another order's obligation.
 */
export function cancelRefundRowIdForRequest(
  refundRequestId: string | undefined,
  orderId: string
): string {
  if (!refundRequestId || !refundRequestId.startsWith("cancel_refund_")) return "";
  return refundRequestId === `cancel_refund_${orderId}`
    ? cancelRefundRequestId(orderId)
    : "";
}

/**
 * Does a `refunds` review row NAME this gateway payment? The cancel-obligation
 * row stores the capture under `paymentId` + `razorpayPaymentId`; a row with no
 * payment identity at all (e.g. the counter-UPI till row) does not match. Used
 * only when adopting the deterministic cancel row: a refund for one capture
 * must never close a review row queued for a different one.
 */
function refundRowNamesPayment(row: any, paymentId: string): boolean {
  const ids = [row?.paymentId, row?.razorpayPaymentId]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .map((value) => value.trim());
  return ids.includes(paymentId);
}

/**
 * Releases a refund claim after a PROVEN gateway rejection, transactionally.
 *
 * The old release was a plain merge-set computed from the claim-time snapshot.
 * That could REGRESS a refund settled concurrently: a `refund.processed`
 * webhook landing between the claim and this release writes `refundObligation
 * SETTLED`, a settled `refundStatus` and the ledger entry, and the stale write
 * then restored the pre-claim status over it. So the release re-reads the
 * order in a transaction and:
 *  - clears the lease only while THIS request still owns it (the same fencing
 *    as the success path's `stillOwnsClaim`),
 *  - restores `refundStatus` only when the stored value still describes the
 *    claim: not a settled word that changed after it, and not a sibling
 *    pending identity holding a live ledger reservation,
 *  - never touches the ledger, the obligation, the pending marker or records.
 */
async function releaseRefundClaimAfterRejection(args: {
  runTx: (fn: (tx: any) => Promise<any>) => Promise<any>;
  orderRef: any;
  refundRequestId?: string;
  priorRefundStatus: string | null | undefined;
}): Promise<void> {
  const { runTx, orderRef, refundRequestId, priorRefundStatus } = args;
  await runTx(async (tx: any) => {
    const snap = await tx.get(orderRef);
    if (!snap || !snap.exists) return;
    const fresh = (snap.data() || {}) as any;

    const freshHasClaimObj =
      fresh.refundActiveClaim &&
      typeof fresh.refundActiveClaim === "object" &&
      !Array.isArray(fresh.refundActiveClaim) &&
      typeof fresh.refundActiveClaim.claimedAt === "number" &&
      Number.isFinite(fresh.refundActiveClaim.claimedAt) &&
      fresh.refundActiveClaim.claimedAt > 0;
    const freshHasClaimedAt =
      typeof fresh.refundClaimedAt === "number" &&
      Number.isFinite(fresh.refundClaimedAt) &&
      fresh.refundClaimedAt > 0;
    const freshClaim = freshHasClaimObj
      ? fresh.refundActiveClaim
      : freshHasClaimedAt
        ? { requestId: fresh.refundClaimedRequestId ?? null }
        : null;
    const stillOwnsClaim =
      !freshClaim || (freshClaim.requestId ?? null) === (refundRequestId ?? null);
    if (!stillOwnsClaim) return;

    const storedStatus =
      typeof fresh.refundStatus === "string" ? fresh.refundStatus : null;
    // A settled word that no longer matches the pre-claim value was written by
    // a concurrent settlement (the webhook), never by this claim.
    const storedIsSettled =
      storedStatus === "refunded" || storedStatus === "partially_refunded";
    const settlementLanded =
      storedIsSettled && storedStatus !== (priorRefundStatus ?? null);
    // A sibling pending identity with a live ledger reservation keeps its
    // `refund_pending` words; restoring over it would hide it from the
    // single-in-flight guard.
    const pendingId =
      typeof fresh.refundPendingGatewayId === "string"
        ? fresh.refundPendingGatewayId.trim()
        : "";
    const freshLedger =
      fresh.refundLedger &&
      typeof fresh.refundLedger === "object" &&
      !Array.isArray(fresh.refundLedger)
        ? (fresh.refundLedger as Record<string, number>)
        : {};
    const siblingPending = !!pendingId && (Number(freshLedger[pendingId]) || 0) > 0;

    tx.set(
      orderRef,
      {
        ...(settlementLanded || siblingPending
          ? {}
          : { refundStatus: priorRefundStatus ? priorRefundStatus : null }),
        refundClaimedAt: null,
        refundActiveClaim: null,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });
}

/**
 * Executes a full or partial refund with proportional Route transfer reversal.
 *
 * Fail-closed + idempotent (B2-S1, H-M6/C9 companion): the order must exist
 * and carry the captured payment being refunded (refuses COD/unpaid with
 * 409 — never a silent success the UI could celebrate); partial amounts are
 * capped at the server-priced total; a completed refund replays idempotently
 * instead of re-POSTing to Razorpay. Every refusal carries a statusCode.
 */
export async function autoRefund(
  params: RefundParams,
  caller?: { uid?: string; email?: string | null } | null
) {
  // ZERO-MOCK production guard: a production refund must never be faked by
  // the mock branch below (a customer would be told "refunded" with no money
  // ever leaving the gateway).
  assertLivePaymentsContext("autoRefund");

  const { orderId, razorpayPaymentId, amountRupees, reason, refundRequestId } = params;

  // Validation: refundRequestId format (8-128 chars [A-Za-z0-9_-])
  if (refundRequestId !== undefined) {
    if (
      typeof refundRequestId !== "string" ||
      refundRequestId.length < 8 ||
      refundRequestId.length > 128 ||
      !/^[A-Za-z0-9_-]+$/.test(refundRequestId)
    ) {
      const invalid: any = new Error(
        "Invalid refundRequestId: must be 8-128 characters matching [A-Za-z0-9_-]"
      );
      invalid.statusCode = 400;
      invalid.code = "INVALID_REFUND_REQUEST_ID";
      throw invalid;
    }
  }

  // Fail-closed live guard: LIVE refunds REQUIRE a caller-provided refundRequestId.
  // Missing-id mock/test-only calls retain legacy pinned behavior.
  if (!config.mock.paymentGateway && !refundRequestId) {
    const missing: any = new Error(
      "Cannot refund: refundRequestId is required for live refund execution."
    );
    missing.statusCode = 400;
    missing.code = "REFUND_REQUEST_ID_REQUIRED";
    throw missing;
  }

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) {
    const missing: any = new Error(`Cannot refund: order ${orderId} not found.`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }
  const order = (orderSnap.data() || {}) as any;
  // Staff boundary: a staffer may only refund their own branches' orders.
  // System callers (ticket auto-refunds, 86-ing compensation) pass no caller
  // and keep working — their paths are covered by scheduler/route RBAC.
  if (caller) await assertOrderBranchAccess(caller, order);
  // Captured-payment proof, both storage shapes: nested (server writes via
  // object form) and dotted-literal (merge-set writes). Either is acceptable;
  // neither present means COD/unpaid — refuse LOUD, never silent success.
  const capturedPaymentId =
    order.payment?.razorpayPaymentId ?? order["payment.razorpayPaymentId"] ?? null;
  if (!capturedPaymentId || capturedPaymentId !== razorpayPaymentId) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Refund refused for order ${orderId}: no captured payment matching ${razorpayPaymentId} (COD or unpaid)`,
      orderId,
      razorpayPaymentId,
    });
    const unpaid: any = new Error(
      "Cannot refund: no captured Razorpay payment found for this order (COD or unpaid)."
    );
    unpaid.statusCode = 409;
    unpaid.code = "NO_CAPTURED_PAYMENT";
    throw unpaid;
  }

  const storedGrandTotal = Number(order.pricing?.grandTotal);
  // The capture is the authority the transaction below caps on. Bounding
  // against the PRICED total alone refused a legitimate full-capture refund
  // whenever the priced total sat below the capture (and left no local bound
  // at all when the priced total was missing).
  const capturedPaiseForCeiling =
    Number(order.payment?.capturedAmountPaise) ||
    Number(order["payment.capturedAmountPaise"]) ||
    0;
  const capturedRupeesForCeiling =
    Number.isFinite(capturedPaiseForCeiling) && capturedPaiseForCeiling > 0
      ? capturedPaiseForCeiling / 100
      : 0;
  const refundCeilingRupees = Math.max(
    Number.isFinite(storedGrandTotal) && storedGrandTotal > 0 ? storedGrandTotal : 0,
    capturedRupeesForCeiling
  );
  if (
    amountRupees !== undefined &&
    (!Number.isFinite(amountRupees) ||
      amountRupees <= 0 ||
      (refundCeilingRupees > 0 && amountRupees > refundCeilingRupees))
  ) {
    const over: any = new Error(
      "Refund amount is invalid or exceeds the order total — refused."
    );
    over.statusCode = 400;
    over.code = "REFUND_AMOUNT_EXCEEDS";
    throw over;
  }

  // Claim-then-work lease (double-refund race): concurrent refund attempts
  // for the same order serialize inside ONE transaction. The first claimer
  // sets refundStatus="refunding" with a numeric local-clock lease (never a
  // serverTimestamp sentinel — it has no toMillis on read and would cause
  // instant false takeover). A live lease refuses latecomers with 409
  // REFUND_IN_PROGRESS; a stale lease (>10m, crashed worker) is taken over.
  // The same transaction enforces the cumulative partial-refund cap and the
  // idempotent same-amount replay, so check and act are atomic.
  //
  // runTx: real Firestore transactions in production; a direct read/write
  // fallback for datastore shims without transactions (tests only) — same
  // checks, no cross-process atomicity (matches bookPorterRider).
  const runTx: (fn: (tx: any) => Promise<any>) => Promise<any> =
    db && typeof (db as any).runTransaction === "function"
      ? (fn) => (db as any).runTransaction(fn)
      : async (fn) =>
          fn({
            get: (ref: any) => ref.get(),
            set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
          });
  const REFUND_CLAIM_TTL_MS = 10 * 60_000;
  const requestedPaise =
    amountRupees !== undefined && amountRupees !== null
      ? Math.round(Number(amountRupees) * 100)
      : null;
  const capturedPaise =
    Number.isFinite(storedGrandTotal) && storedGrandTotal > 0
      ? Math.round(storedGrandTotal * 100)
      : null;
  const defaultGatewayKey = refundRequestId
    ? computeGatewayRefundKey(orderId, capturedPaymentId, refundRequestId)
    : `refund_${orderId}_${requestedPaise ?? "full"}`;
  const reqDocId = refundRequestId
    ? refundRequestDocId(orderId, capturedPaymentId, refundRequestId)
    : null;
  const reqRef = reqDocId ? db.collection("payment_refund_requests").doc(reqDocId) : null;
  /**
   * C11 — gateway idempotency keys are per ATTEMPT, not per request.
   *
   * A gateway-failed refund releases its reservation and marks the request
   * record `failed` with `attemptGeneration` set to the NEXT attempt number (see
   * refundFailureRelease.ts). Razorpay dedupes by key, so a retry that reused the
   * failed attempt's key would replay the recorded failure and the money would
   * never move. Attempt 1 keeps the historical key, so refunds already on the
   * wire keep replaying exactly as before.
   */
  const gatewayKeyForAttemptOf = (existingReq: any): string => {
    const generation = Math.max(1, Number(existingReq?.attemptGeneration) || 1);
    return refundRequestId && generation > 1
      ? computeGatewayRefundKeyForAttempt(
          orderId,
          capturedPaymentId,
          refundRequestId,
          generation
        )
      : defaultGatewayKey;
  };
  const claimed = await runTx(async (tx) => {
    const snap = await tx.get(orderRef);
    const reqSnap = reqRef ? await tx.get(reqRef) : null;
    if (!snap.exists) {
      const missing: any = new Error(`Cannot refund: order ${orderId} not found.`);
      missing.statusCode = 404;
      missing.code = "ORDER_NOT_FOUND";
      throw missing;
    }
    const data = ((snap.exists ? snap.data() : {}) || {}) as any;

    // Transactionally re-verify branch access and captured payment proof inside tx
    if (caller) await assertOrderBranchAccess(caller, data);
    const capturedInTx =
      data.payment?.razorpayPaymentId ?? data["payment.razorpayPaymentId"] ?? null;
    if (!capturedInTx || capturedInTx !== razorpayPaymentId) {
      const unpaid: any = new Error(
        "Cannot refund: no captured Razorpay payment found for this order (COD or unpaid)."
      );
      unpaid.statusCode = 409;
      unpaid.code = "NO_CAPTURED_PAYMENT";
      throw unpaid;
    }

    const existingTotal = Number(data.refundedTotalPaise) || 0;

    // F7a: a refund must not race a live transfer lease. A `transferring`
    // order under an unexpired lease is actively paying the branch; reversing
    // or releasing against a moving target is what this refuses.
    const TRaNSFER_TTL_MS = 10 * 60 * 1000;
    if (data.routeTransferStatus === "transferring") {
      const claimedAt = Number(data.routeTransferClaimedAt) || 0;
      if (Date.now() - claimedAt < TRaNSFER_TTL_MS) {
        const wait: any = new Error(
          "A Route transfer is in progress for this order — retry the refund in a few minutes."
        );
        wait.statusCode = 409;
        wait.code = "REFUND_WAIT_TRANSFER";
        throw wait;
      }
    }

    // Legacy scalar receipt (pre-ledger shape): a gateway refund recorded only
    // as refundId/refundAmount. It is NOT an adoptable identity (no request id,
    // no per-refund ledger entry), but it IS money already returned and must
    // both consume the cumulative cap and refuse same-amount re-payouts.
    const scalarRefundId =
      typeof data.refundId === "string" && data.refundId.trim() ? data.refundId.trim() : null;
    const scalarRefundAmountPaise =
      typeof data.refundAmount === "number" && Number.isFinite(data.refundAmount)
        ? Math.round(data.refundAmount * 100)
        : null;
    const ledgerHasScalarReceipt =
      !!scalarRefundId &&
      !!data.refundLedger &&
      typeof data.refundLedger === "object" &&
      !Array.isArray(data.refundLedger) &&
      Object.prototype.hasOwnProperty.call(data.refundLedger, scalarRefundId);
    // Only fold when the ledger does not already account for this receipt,
    // otherwise max(total, ledger, scalar) would double-count the same money.
    const scalarReceiptUnrepresented =
      !!scalarRefundId && scalarRefundAmountPaise !== null && !ledgerHasScalarReceipt;

    // Refund-claim guard's FULLNESS is decided by the recorded LEDGER against
    // the known capture — never by the bare status string. The webhook +
    // autoRefund post-gateway writes stamp "partially_refunded" while the
    // cumulative total is below the capture (see refund.processed), and
    // stamping the first partial "refunded" here used to 409-block the
    // designed remainder refund (ALREADY_REFUNDED) its own cap logic invites.
    const ledgerSum =
      data.refundLedger && typeof data.refundLedger === "object" && !Array.isArray(data.refundLedger)
        ? Object.values(data.refundLedger as Record<string, number>).reduce(
            (sum, v) => sum + (Number(v) || 0),
            0
          )
        : 0;
    const recordedRefundedPaise = Math.max(
      existingTotal,
      ledgerSum + (scalarReceiptUnrepresented ? (scalarRefundAmountPaise as number) : 0)
    );
    // Capture AUTHORITY (B1): the live gateway capture truth
    // (payment.capturedAmountPaise, both storage shapes) outranks the priced
    // total — a points-discounted payable captures LESS than grandTotal, and
    // capping/status-computing against the price would grant refunds beyond
    // the money Razorpay actually holds. Priced total stays the fallback for
    // docs written before the capture stamp existed.
    const recordedCapturePaise =
      Number(data?.payment?.capturedAmountPaise) ||
      Number(data?.["payment.capturedAmountPaise"]) ||
      0;
    const authorityCapturePaise =
      Number.isFinite(recordedCapturePaise) && recordedCapturePaise > 0
        ? recordedCapturePaise
        : capturedPaise;

    // Server-only top-level payment_refund_requests doc.
    const existingReq = reqSnap && reqSnap.exists ? (reqSnap.data() as any) : null;

    // Known pending identity recovery check:
    let isMatchingPendingRecovery = false;
    let gatewayKeyToUse = defaultGatewayKey;

    // 1. KEYED REPLAY & PENDING RECOVERY (B2 companion):
    if (refundRequestId && existingReq) {
      if (existingReq.status === "completed") {
        const paymentMatches = existingReq.paymentId === razorpayPaymentId;
        const amountMatches = existingReq.requestedPaise === requestedPaise;
        const reasonMatches = (existingReq.reason ?? null) === (reason ?? null);
        if (!paymentMatches || !amountMatches || !reasonMatches) {
          const conflict: any = new Error(
            `Refund request ${refundRequestId} was previously completed with a different payload — conflict refused.`
          );
          conflict.statusCode = 409;
          conflict.code = "REFUND_REQUEST_CONFLICT";
          throw conflict;
        }
        if (!existingReq.refundId || typeof existingReq.refundId !== "string" || !existingReq.refundId.trim()) {
          const corrupt: any = new Error(
            "Cannot replay refund: stored record is missing valid gateway refund ID — reconciliation required."
          );
          corrupt.statusCode = 409;
          corrupt.code = "REFUND_RECONCILIATION_REQUIRED";
          throw corrupt;
        }
        return {
          replay: {
            id: existingReq.refundId,
            payment_id: razorpayPaymentId,
            status: "processed",
            reused: true as const,
          },
        };
      } else if (existingReq.status === "failed") {
        // C11 — A REFUND THE GATEWAY REPORTED AS FAILED.
        //
        // The release path (refundFailureRelease.ts) already deleted this
        // refund's ledger reservation and cleared the pending markers, so the
        // cap and single-in-flight guards let a retry through. What must NOT
        // happen is a replay: the old code fell through to the pending branch,
        // saw the accepted id and returned `{status:"pending", reused:true}`
        // without POSTing — a success message for money that never moved.
        //
        // The retry is a genuinely NEW attempt at the gateway, on a NEW
        // idempotency key (a failed key replays the failure), so the request
        // identity is preserved while the wire request is fresh. The failed
        // gateway id is kept for the audit trail.
        //
        // Identity is preserved means PAYLOAD too: the same discipline the
        // completed/pending branches enforce. Without it, one request id
        // could be retried with a different amount/reason and pay out a
        // refund nobody requested under that identity. (Undefined stored
        // fields are tolerated for pre-claim legacy records; the derived doc
        // id already binds order+payment.)
        const failedPaymentMatches =
          existingReq.paymentId === undefined || existingReq.paymentId === razorpayPaymentId;
        const failedAmountMatches =
          existingReq.requestedPaise === undefined || existingReq.requestedPaise === requestedPaise;
        const failedReasonMatches = (existingReq.reason ?? null) === (reason ?? null);
        if (!failedPaymentMatches || !failedAmountMatches || !failedReasonMatches) {
          const conflict: any = new Error(
            `Failed refund request ${refundRequestId} payload mismatch — conflict refused.`
          );
          conflict.statusCode = 409;
          conflict.code = "REFUND_REQUEST_CONFLICT";
          throw conflict;
        }
        const failedRefundId =
          typeof existingReq.refundId === "string" && existingReq.refundId.trim()
            ? existingReq.refundId.trim()
            : null;
        // A retry of a FAILED attempt must never reuse that attempt's key, so the
        // generation used here is at least 2 even if the release path never
        // stamped one (a request marked failed by another writer, or an older
        // record). Generation 1 is the historical key.
        const nextGeneration = Math.max(2, Number(existingReq.attemptGeneration) || 1);
        tx.set(
          reqRef!,
          {
            ...(failedRefundId
              ? {
                  previousFailedRefundIds:
                    FieldValue.arrayUnion(failedRefundId),
                }
              : {}),
            attemptGeneration: nextGeneration,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        gatewayKeyToUse = gatewayKeyForAttemptOf({
          ...existingReq,
          attemptGeneration: nextGeneration,
        });
      } else if (existingReq.status === "pending") {
        // Pending attempt validation: must strictly bind all fields (paymentId, amount, reason, gatewayKey)
        const paymentMatches = existingReq.paymentId === razorpayPaymentId;
        const amountMatches = existingReq.requestedPaise === requestedPaise;
        const reasonMatches = (existingReq.reason ?? null) === (reason ?? null);
        const keyMatches =
          existingReq.gatewayKey &&
          (existingReq.gatewayKey === defaultGatewayKey ||
            existingReq.gatewayKey === gatewayKeyForAttemptOf(existingReq));
        if (!paymentMatches || !amountMatches || !reasonMatches || !keyMatches) {
          const conflict: any = new Error(
            `Pending refund request ${refundRequestId} payload or gateway key mismatch — conflict refused.`
          );
          conflict.statusCode = 409;
          conflict.code = "REFUND_REQUEST_CONFLICT";
          throw conflict;
        }
        // ACCEPTED-BUT-UNSETTLED identity: the gateway already answered this
        // request with a refund id (recorded by the release path below), so the
        // money is committed under that id and the ONLY thing left is the
        // final-state webhook. Re-POSTing it would reach the provider a second
        // time for a refund we know, so the identity is replayed locally and
        // the reserved amount is left untouched. Excluded from this shortcut:
        // any record parked for reconciliation (an UNRESOLVED attempt may still
        // be on the wire — it must never be treated as safely completed).
        const knownPendingId =
          typeof existingReq.refundId === "string" && existingReq.refundId.trim()
            ? existingReq.refundId.trim()
            : null;
        if (knownPendingId && existingReq.status !== "reconciliation_required") {
          return {
            replay: {
              id: knownPendingId,
              payment_id: razorpayPaymentId,
              status: "pending",
              reused: true as const,
            },
          };
        }
        // A pending record with NO accepted identity is a transport loss or a
        // classified gateway refusal: recovering it on the SAME key is the
        // established contract (the gateway replays the original refund).
        isMatchingPendingRecovery = true;
        gatewayKeyToUse = existingReq.gatewayKey;
      }
    }

    if (!refundRequestId) {
      // 2. UNKEYED LEGACY REPLAY (Mock/test-only pinned behavior):
      const replayEntry =
        requestedPaise !== null
          ? Object.entries(ledgerSum > 0 ? (data.refundLedger as Record<string, number>) : {}).find(
              ([, paise]) => Math.round(Number(paise) || 0) === requestedPaise
            )
          : undefined;
      if (replayEntry) {
        return { replay: { id: replayEntry[0], payment_id: razorpayPaymentId, status: "processed", reused: true as const } };
      }
      if (
        ledgerSum === 0 &&
        (data.refundStatus === "refunded" || data.refundStatus === "partially_refunded") &&
        data.refundId &&
        (data.refundAmount ?? undefined) === (amountRupees ?? undefined)
      ) {
        return { replay: { id: data.refundId, payment_id: razorpayPaymentId, status: "processed", reused: true as const } };
      }
    }

    // Outstanding identity / active lease check:
    // Enforced independently of scalar refundStatus (webhookHandler sets partially_refunded/refunded
    // while autoRefund still has an active pending attempt).
    const hasActiveClaimObj =
      data.refundActiveClaim &&
      typeof data.refundActiveClaim === "object" &&
      !Array.isArray(data.refundActiveClaim) &&
      typeof data.refundActiveClaim.claimedAt === "number" &&
      Number.isFinite(data.refundActiveClaim.claimedAt) &&
      data.refundActiveClaim.claimedAt > 0;

    const hasClaimedAt =
      typeof data.refundClaimedAt === "number" &&
      Number.isFinite(data.refundClaimedAt) &&
      data.refundClaimedAt > 0;

    const activeClaim = hasActiveClaimObj
      ? data.refundActiveClaim
      : hasClaimedAt
      ? {
          requestId: data.refundClaimedRequestId ?? null,
          claimedAt: Number(data.refundClaimedAt),
          paymentId: data.refundClaimedPaymentId ?? null,
          requestedPaise: data.refundClaimedPaise ?? null,
          gatewayKey: data.refundClaimedKey ?? null,
          reason: data.refundClaimedReason ?? null,
        }
      : null;

    if (activeClaim) {
      const claimedAt = Number(activeClaim.claimedAt) || 0;
      const isLeaseActive = Date.now() - claimedAt < REFUND_CLAIM_TTL_MS;
      const sameIdentity =
        !!refundRequestId && activeClaim.requestId === refundRequestId;
      const samePayload =
        sameIdentity &&
        !(
          (activeClaim.paymentId && activeClaim.paymentId !== razorpayPaymentId) ||
          (activeClaim.requestedPaise !== undefined &&
            activeClaim.requestedPaise !== requestedPaise) ||
          (activeClaim.reason !== undefined &&
            (activeClaim.reason ?? null) !== (reason ?? null))
        );

      // An UNRESOLVED identity that was explicitly parked for reconciliation
      // (a 2xx with no usable refund id, or a corrupt pending record) must NEVER
      // be re-POSTed — not even with the same key. Money almost certainly moved
      // and only a webhook or a human can settle it. A plain `pending` record
      // (a transport loss, or a gateway 4xx/5xx we already classified) may
      // still replay on the SAME key, because the gateway dedupes it.
      const requestStatus = reqSnap && reqSnap.exists
        ? String((reqSnap.data() as any)?.status || "")
        : "";
      const claimUnresolved =
        !activeClaim.requestId || requestStatus === "reconciliation_required";

      if (isLeaseActive && (!samePayload || claimUnresolved)) {
        // A live lease owned by a DIFFERENT request, or an identity parked for
        // reconciliation: two operators must never both be on the wire.
        const busy: any = new Error("A refund for this order is already in progress — do not retry.");
        busy.statusCode = 409;
        busy.code =
          requestStatus === "reconciliation_required"
            ? "REFUND_RECONCILIATION_REQUIRED"
            : "REFUND_IN_PROGRESS";
        throw busy;
      }
      // A KNOWN-FAILED same-identity retry is safe to re-POST: the gateway key
      // is identical, so Razorpay replays the ORIGINAL refund rather than
      // creating a second one — which is what makes recovery work without ever
      // releasing the outstanding identity.
      // Stale lease (>10m): previous worker died mid-flight. Take over safety requirements:
      // - Stale same-id lease takeover reuses same gateway key and asserts immutable payload (including reason);
      // - Different unresolved identity (including old unkeyed in-flight attempt) requires reconciliation,
      //   no blind new-key POST.
      if (sameIdentity) {
        const claimedPayment = activeClaim.paymentId;
        const claimedPaise = activeClaim.requestedPaise;
        const claimedReason = activeClaim.reason;
        if (
          (claimedPayment && claimedPayment !== razorpayPaymentId) ||
          (claimedPaise !== undefined && claimedPaise !== requestedPaise) ||
          (claimedReason !== undefined && (claimedReason ?? null) !== (reason ?? null))
        ) {
          const conflict: any = new Error(
            `Stale in-flight refund claim ${refundRequestId} payload mismatch — conflict refused.`
          );
          conflict.statusCode = 409;
          conflict.code = "REFUND_REQUEST_CONFLICT";
          throw conflict;
        }
        if (activeClaim.gatewayKey) {
          gatewayKeyToUse = activeClaim.gatewayKey;
        }
      } else {
        const unrec: any = new Error(
          "Cannot refund: an earlier in-flight refund attempt with different or unresolved identity is pending reconciliation."
        );
        unrec.statusCode = 409;
        unrec.code = "REFUND_RECONCILIATION_REQUIRED";
        throw unrec;
      }
    }

    // Fail-closed unkeyed legacy completed ledger ambiguity:
    // If an explicit new ID is submitted, but the order already contains an UNKEYED completed
    // ledger entry matching the requested amount, we cannot adopt it and cannot blindly pay again.
    // Matching pending recovery is immune because its money was already accounted for / may be in ledger from webhook.
    if (!isMatchingPendingRecovery && refundRequestId && requestedPaise !== null) {
      const keyedRefundIds = new Set<string>();
      if (data.refundKeyedReceipts && typeof data.refundKeyedReceipts === "object") {
        for (const rid of Object.keys(data.refundKeyedReceipts)) keyedRefundIds.add(rid);
      }
      const matchingUnkeyedLegacy = Object.entries(
        (data.refundLedger || {}) as Record<string, number>
      ).find(([rid, p]) => !keyedRefundIds.has(rid) && Math.round(Number(p) || 0) === requestedPaise);

      // Same rule for the pre-ledger scalar shape: the amount may already have
      // been returned by the receipt, and nothing proves this key is a new
      // intent. Never adopt it as this request's identity, and never pay the
      // same amount twice. A bare "refunded" status is deliberately left to
      // the fullness check below: the webhook's positive-amount partial stamp
      // must still allow the designed remainder refund.
      const scalarMatchesRequest =
        scalarReceiptUnrepresented && scalarRefundAmountPaise === requestedPaise;

      if (matchingUnkeyedLegacy || scalarMatchesRequest) {
        const unrec: any = new Error(
          "Cannot process refund: an unkeyed completed legacy refund of matching amount exists on this order. Reconciliation is required before issuing new refunds."
        );
        unrec.statusCode = 409;
        unrec.code = "REFUND_RECONCILIATION_REQUIRED";
        throw unrec;
      }
    }

    // Terminal-without-proof: "refunded" is trusted as FULL only when
    //   (a) the recorded ledger/total actually reaches the capture, or
    //   (b) it is the full-request shape — refundAmount === null is written
    //       ONLY by a full (amountRupees-unset) autoRefund call, so the
    //       intent is unambiguous even when the gateway echo (or the mock)
    //       disagrees with the priced capture (M4).
    // A webhook/A-partial stamp below the capture ("refunded" + a positive
    // per-refund amount) is NOT full — the designed remainder refund proceeds.
    const fullIntentShape =
      data.refundStatus === "refunded" &&
      !!data.refundId &&
      (data.refundAmount ?? null) === null;
    const fullyRefunded =
      authorityCapturePaise !== null
        ? recordedRefundedPaise >= authorityCapturePaise || fullIntentShape
        : data.refundStatus === "refunded" && !!data.refundId;
    if (fullyRefunded && !isMatchingPendingRecovery) {
      const dup: any = new Error("Order is already fully refunded — refusing a second refund.");
      dup.statusCode = 409;
      dup.code = "ALREADY_REFUNDED";
      throw dup;
    }

    // Cumulative partial-refund cap: sequential partials may never exceed
    // the captured total, and the cap is LEDGER-AUTHORITATIVE (M1) — the
    // scalar total can lag a webhook-updated ledger, so the refundable
    // remaining is computed against max(total, ledgerSum). A "full" request
    // after partials is refused with the exact remaining paise (operator
    // refunds the remainder explicitly — no magic remainder that could
    // double-pay).
    if (!isMatchingPendingRecovery) {
      if (requestedPaise !== null && authorityCapturePaise !== null) {
        if (requestedPaise + recordedRefundedPaise > authorityCapturePaise) {
          const over: any = new Error(
            `Refund of ${requestedPaise}pa exceeds the remaining refundable ${authorityCapturePaise - recordedRefundedPaise}pa — refused.`
          );
          over.statusCode = 400;
          over.code = "REFUND_EXCEEDS_REMAINING";
          throw over;
        }
      }
      // Fail-closed (B6): with an unknown capture a second partial cannot be
      // bounded — refuse rather than refund blindly. Same-request replays above
      // still work (identity is the durable refund request id); the legacy
      // unkeyed amount replay is the only path that still matches by amount.
      if (requestedPaise !== null && authorityCapturePaise === null && recordedRefundedPaise > 0) {
        const unsure: any = new Error(
          "Refund amount cannot be bounded against an unknown captured total — record the capture first."
        );
        unsure.statusCode = 409;
        unsure.code = "REFUND_CAPTURE_UNKNOWN";
        throw unsure;
      }
      // Review 5 finding 5 companion: an unknown-capture partial is now stamped
      // `partially_refunded` (honest) instead of the terminal `refunded`. A
      // subsequent FULL request also cannot be bounded, so it must be refused
      // for the same reason — otherwise the status change would re-open a
      // double-refund path the old (over-stated) terminal stamp closed.
      if (requestedPaise === null && recordedRefundedPaise > 0) {
        if (authorityCapturePaise === null) {
          const unsure: any = new Error(
            "Refund amount cannot be bounded against an unknown captured total — record the capture first."
          );
          unsure.statusCode = 409;
          unsure.code = "REFUND_CAPTURE_UNKNOWN";
          throw unsure;
        }
        const partials: any = new Error(
          `Order already has partial refunds (${recordedRefundedPaise}pa) — refund the remaining ${authorityCapturePaise - recordedRefundedPaise}pa explicitly.`
        );
        partials.statusCode = 409;
        partials.code = "REFUND_PARTIALS_EXIST";
        throw partials;
      }
    }

    // SINGLE IN-FLIGHT REFUND (contract 3). A refund the gateway ACCEPTED but
    // has not settled still owns this order's payout lane: its amount already
    // occupies the ledger and the order carries its identity in the single
    // current-pending marker. A second, different request must not start while
    // that identity is open — two unknowns on one payment would leave nobody
    // able to say which callback settles which amount. This is deliberately NOT
    // a multi-pending model: one open identity is refused, never tracked beside
    // a second. The designed remainder refund proceeds once the webhook settles
    // the first (that write clears the marker). Checked AFTER the cumulative-cap
    // guard so an over-cap request keeps its own 400 diagnostic.
    {
      const pendingGatewayId =
        typeof data?.refundPendingGatewayId === "string" && data.refundPendingGatewayId.trim()
          ? data.refundPendingGatewayId.trim()
          : "";
      const ledgerForPending =
        data.refundLedger &&
        typeof data.refundLedger === "object" &&
        !Array.isArray(data.refundLedger)
          ? (data.refundLedger as Record<string, number>)
          : {};
      const knownPendingReservedPaise = pendingGatewayId
        ? Number(ledgerForPending[pendingGatewayId]) || 0
        : 0;
      // An ACCEPTED identity also blocks when its amount is UNKNOWN: a
      // missing/zero gateway echo reserves nothing in the ledger, yet
      // `refundId` naming the pending gateway refund proves the gateway holds
      // one. Refusing is the only fail-closed answer (the webhook settles it,
      // or ops reconciles). A marker with neither a reservation nor that
      // accepted-id receipt is stale junk and does not block here.
      const acceptedIdentityWithoutReservation =
        !!pendingGatewayId && String(data?.refundId || "") === pendingGatewayId;
      if (
        pendingGatewayId &&
        (knownPendingReservedPaise > 0 || acceptedIdentityWithoutReservation) &&
        String(data.refundStatus || "") === "refund_pending" &&
        !isMatchingPendingRecovery
      ) {
        const inflight: any = new Error(
          "A refund for this order was accepted by the gateway and is still in flight — wait for it to settle before releasing another."
        );
        inflight.statusCode = 409;
        inflight.code = "REFUND_IN_PROGRESS";
        throw inflight;
      }
    }

    // T3.3 — TRANSFER-SIDE-EFFECT SERIALIZATION (Phase 3 MONEY): a FRESH
    // Route-transfer claim (`routeTransferStatus:"transferring"` with a live
    // lease) means the payout POST may already be on the wire — a concurrent
    // reverse_all refund would race it at the provider. Refuse (409, no
    // blind retry, no state flip): the operator retries after the transfer
    // settles — the terminal/fullness checks then handle the outcome. A
    // STALE transfer lease is a dead claim (recovery domain) and does NOT
    // block the refund; existing reconciliation covers its unknown outcome.
    {
      const transferClaimMs = data?.routeTransferClaimedAt ?? null;
      if (
        data?.routeTransferStatus === "transferring" &&
        transferClaimMs != null &&
        isMoneyClaimFresh(transferClaimMs)
      ) {
        const conflicting: any = new Error(
          "A Route transfer payout for this order is currently in flight — refund after it settles (do not refund mid-payout)."
        );
        conflicting.statusCode = 409;
        conflicting.code = "ROUTE_TRANSFER_IN_PROGRESS";
        throw conflicting;
      }
    }

    const orderClaimData: Record<string, any> = {
      refundStatus: "refunding",
      refundClaimedAt: Date.now(),
      refundClaimedRequestId: refundRequestId ?? null,
      refundClaimedPaymentId: razorpayPaymentId,
      refundClaimedPaise: requestedPaise,
      refundClaimedKey: gatewayKeyToUse,
      refundClaimedReason: reason ?? null,
      refundActiveClaim: {
        requestId: refundRequestId ?? null,
        claimedAt: Date.now(),
        paymentId: razorpayPaymentId,
        requestedPaise,
        gatewayKey: gatewayKeyToUse,
        reason: reason ?? null,
      },
      ...(scalarReceiptUnrepresented
        ? {
            refundLedger: {
              ...(data.refundLedger &&
              typeof data.refundLedger === "object" &&
              !Array.isArray(data.refundLedger)
                ? (data.refundLedger as Record<string, number>)
                : {}),
              [scalarRefundId as string]: scalarRefundAmountPaise as number,
            },
          }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    };

    tx.set(orderRef, orderClaimData, { merge: true });

    if (reqRef && refundRequestId) {
      tx.set(
        reqRef,
        {
          orderId,
          paymentId: razorpayPaymentId,
          refundRequestId,
          requestedPaise,
          reason: reason ?? null,
          status: "pending",
          gatewayKey: gatewayKeyToUse,
          claimedAt: Date.now(),
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    // The post-gateway record write re-reads the ledger fresh inside its own
    // transaction, so no claim-time ledger snapshot is needed here. The prior
    // status is returned so a gateway failure can release the claim WITHOUT
    // erasing a "partially_refunded" state.
    //
    // `expectedRefundPaise` is the EXACT paise this POST was for: the explicit
    // partial amount, or the remaining capture of a full request. The
    // settlement proof compares the gateway echo against it, so a response
    // that names a different amount can never be booked as this refund.
    return {
      existingTotal,
      priorRefundStatus: typeof data.refundStatus === "string" ? data.refundStatus : null,
      routeTransferStatus:
        typeof data.routeTransferStatus === "string" ? data.routeTransferStatus : null,
      gatewayKey: gatewayKeyToUse,
      expectedRefundPaise:
        requestedPaise !== null
          ? requestedPaise
          : authorityCapturePaise !== null
            ? Math.max(0, authorityCapturePaise - recordedRefundedPaise)
            : null,
    };
  });
  if ((claimed as any).replay) return (claimed as any).replay;
  const priorRefundStatus = (claimed as any).priorRefundStatus as
    | string
    | null
    | undefined;
  const gatewayKey = (claimed as any).gatewayKey as string;
  const expectedRefundPaise = (claimed as any).expectedRefundPaise as number | null;
  // F7a: `reverse_all` is sent ONLY when a transfer actually exists to reverse.
  // Razorpay's partial-refund behaviour is undocumented, so the key is omitted
  // for every non-settled lane instead of asking the gateway to decide.
  const transferStatusForRefund = (claimed as any).routeTransferStatus as string | null;
  const canReverseTransfer =
    transferStatusForRefund === "transferred" ||
    transferStatusForRefund === "needs_reconciliation";

  // C11 finding 5 (Medium) — Razorpay rejects any `notes` VALUE longer than 512
  // characters with `400 Notes validation failed`, and a 4xx is classified as a
  // PROVEN rejection, so every retry re-sent the same over-long body and failed
  // again: the money stayed with the brand until somebody shortened the text.
  // The refund route accepts a 2,000-character reason and the cancel route
  // passes the customer's own words through `Cancelled (<reason>)`, so this is
  // reachable in normal operation.
  //
  // The gateway value is CLAMPED here; the full text is preserved on the
  // client-denied `payment_refund_requests` record, so nothing an operator typed
  // is lost — and it is NOT copied into the brand-readable `payment_audits` row
  // (C11 finding 6, see the audit write at the end of this function).
  const refundNotes: Record<string, string> = { orderId };
  if (reason) {
    refundNotes.reason =
      reason.length > REFUND_NOTES_MAX_CHARS
        ? `${reason.slice(0, REFUND_NOTES_MAX_CHARS - 1)}…`
        : reason;
  } else {
    refundNotes.reason = "Customer support resolution / item rejection";
  }

  const refundPayload: any = {
    ...(canReverseTransfer ? { reverse_all: true } : {}),
    notes: refundNotes,
  };

  if (amountRupees && amountRupees > 0) {
    refundPayload.amount = Math.round(amountRupees * 100);
  }

  let refundResult: any;

  if (config.mock.paymentGateway) {
    const mockRefundId = refundRequestId
      ? `rfnd_mock_${crypto.createHash("sha256").update(gatewayKey).digest("hex").slice(0, 16)}`
      : `rfnd_mock_${Date.now()}`;
    refundResult = {
      id: mockRefundId,
      payment_id: razorpayPaymentId,
      // Mirror the request like the live gateway does: the explicit partial
      // amount, or the remaining capture for a full request. The old constant
      // 10000 echo disagreed with every capture that was not exactly ₹100.
      amount: refundPayload.amount ?? expectedRefundPaise ?? 10000,
      status: "processed",
    };
  } else {
    try {
      // Key validation + mock-mode refusal live in getRazorpayClient; the
      // POST itself goes over raw HTTPS (not the SDK) so we can send
      // X-Refund-Idempotency: a fixed-width deterministic hash of
      // [orderId, paymentId, refundRequestId] via computeGatewayRefundKey.
      // Razorpay dedupes retries with the same key server-side — a
      // lost-response retry replays the ORIGINAL refund instead of posting
      // a second one. A retry with a DIFFERENT body is rejected outright.
      if (refundPostOverride) {
        refundResult = await refundPostOverride(
          razorpayPaymentId,
          refundPayload,
          gatewayKey
        );
      } else {
        getRazorpayClient();
        refundResult = await postRefundWithIdempotency(
          razorpayPaymentId,
          refundPayload,
          gatewayKey
        );
      }
    } catch (err: any) {
      const outcome = classifyRefundFailure(err);
      await captureErrorSnapshot({
        source: "payments",
        severity: outcome.claimReleased ? "high" : "high",
        message:
          `Refund execution ${outcome.claimReleased ? "rejected" : "UNCERTAIN"} for payment ` +
          `${razorpayPaymentId}: ${err.message}${outcome.claimReleased ? "" : " — claim retained, reconciliation required"}`,
        orderId,
        razorpayPaymentId,
      });

      if (!outcome.claimReleased) {
        // UNCERTAIN: the request may have reached the gateway (lost response,
        // timeout, transport reset, or any 5xx/unknown status). The money may
        // ALREADY be out, so the outstanding claim identity is the ONLY thing
        // stopping a different operator — with a different idempotency key —
        // from posting a second partial refund. Keep it and require
        // reconciliation. A same-key retry remains safe (the pending request
        // record and the gateway's own idempotency replay the original), and a
        // proven transient failure still retries through the recovery lanes.
        const uncertain: any = new Error(
          `Refund outcome is uncertain for order ${orderId} — do not retry with a new key; reconcile before issuing another refund.`
        );
        uncertain.statusCode = 409;
        uncertain.code = "REFUND_RECONCILIATION_REQUIRED";
        throw uncertain;
      }

      // PROVEN REJECTION: the gateway answered with a definite 4xx (or the
      // request provably never left), so no money moved. Release the claim
      // lease so a later legitimate refund is not wedged behind
      // REFUND_IN_PROGRESS for the full TTL. The release is transactionally
      // fenced: it restores the pre-claim status so a "partially_refunded"
      // order keeps its history, but never over a refund a concurrent webhook
      // settled. If the release write fails, the original 502 still wins.
      try {
        await releaseRefundClaimAfterRejection({
          runTx,
          orderRef,
          refundRequestId,
          priorRefundStatus,
        });
      } catch (releaseErr: any) {
        console.warn(
          `[Payments] refund claim release failed for order ${orderId} (retry will wait for the lease TTL):`,
          releaseErr?.message || releaseErr
        );
      }
      const failed: any = new Error(`Refund failed: ${err.message}`);
      failed.statusCode = 502;
      failed.code = "REFUND_GATEWAY_FAILED";
      // Proven gateway rejection: keep its provider origin (and status for the
      // server log) on the error the ROUTE sees, so the helper answers the
      // fixed refund surface instead of `Refund failed: <provider text>`.
      // Money decisions above already ran on the untouched classifier.
      if (err?.providerOrigin) {
        failed.providerOrigin = err.providerOrigin;
        if (err.gatewayStatus !== undefined) failed.gatewayStatus = err.gatewayStatus;
      }
      throw failed;
    }
  }

  // P1-M — UNCERTAIN OUTCOME. A 2xx response with no usable refund id means
  // the money has left but we cannot prove WHICH refund it became. Writing that
  // through (the old behaviour) put `undefined` into the order doc, the ledger,
  // the request record and the audit row, so real Firestore rejected the whole
  // transaction: the accounting rolled back while the refund stood, the order
  // looked refundable again, and a later refund could pay out twice.
  //
  // Instead: keep the claim (so no second POST can start), record what is
  // KNOWN on the order, park it for ops, and require reconciliation. Nothing is
  // rolled back — the claim and the `refundUncertain` marker are the recovery
  // handle, and the SAME idempotency key makes a retry safe (Razorpay replays
  // the original refund rather than creating another one).
  const responseRefundId =
    typeof refundResult?.id === "string" && refundResult.id.trim() ? refundResult.id.trim() : "";
  if (!responseRefundId) {
    const attemptedPaise =
      typeof refundPayload.amount === "number" ? Number(refundPayload.amount) : capturedPaise;
    await recordUncertainRefund({
      orderRef,
      orderId,
      razorpayPaymentId,
      refundRequestId,
      gatewayKey,
      attemptedPaise,
      reason,
      responseStatus: typeof refundResult?.status === "string" ? refundResult.status : null,
      responseAmount:
        typeof refundResult?.amount === "number" ? Number(refundResult.amount) : null,
      reqRef,
    });
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Refund for payment ${razorpayPaymentId} (order ${orderId}) returned 2xx with NO refund id — money may have moved; parked for reconciliation, claim retained, no rollback of accounting`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    const uncertain: any = new Error(
      "The refund was sent but the gateway did not confirm an id — it is parked for reconciliation. Do not retry blindly; the same request will replay rather than refund again."
    );
    uncertain.statusCode = 409;
    uncertain.code = "REFUND_RECONCILIATION_REQUIRED";
    throw uncertain;
  }
  // Everything downstream writes this PROVEN id.
  refundResult = { ...refundResult, id: responseRefundId };

  // A 2xx whose entity says `failed` means no money moved. This MUST throw
  // before the settlement transaction starts: a throw inside the transaction
  // would abort it while the claim lease (written before the POST) stayed held,
  // wedging the order on REFUND_IN_PROGRESS with no matching release path.
  if (String(refundResult?.status || "").toLowerCase() === "failed") {
    try {
      await releaseRefundClaimAfterRejection({
        runTx,
        orderRef,
        refundRequestId,
        priorRefundStatus,
      });
      // The request record must also FAIL, and rotate its generation: leaving
      // it `pending` under the same gateway key made every same-request retry
      // replay the failed refund forever (a gateway replays a key it already
      // marked failed), so the money could never move.
      if (reqRef) {
        await reqRef.set(
          {
            status: "failed",
            gatewayStatus: "failed",
            failureReason: "gateway returned refund status failed (no money moved)",
            failedAt: Date.now(),
            attemptGeneration: FieldValue.increment(1),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    } catch (releaseErr: any) {
      console.warn(
        `[Payments] refund claim release after gateway-failed status failed for ${orderId}:`,
        releaseErr?.message || releaseErr
      );
    }
    const failed: any = new Error(
      "Razorpay returned refund status failed — no money moved; retry or handle manually"
    );
    failed.statusCode = 502;
    failed.code = "REFUND_GATEWAY_FAILED";
    throw failed;
  }

  // Update order record. refundedTotalPaise accumulates monotonically so
  // sequential partials and webhook replays converge instead of overwriting
  // (see webhookHandler refund.processed). The lease marker is cleared if still owned.
  //
  // Written INSIDE one transaction with a FRESH read (M3): a refund.processed
  // webhook can land between the claim and this write, and a plain merge-set
  // computed from the claim-time snapshot could silently DECREASE the doc's
  // scalar total below what the webhook had recorded. The fresh max(total,
  // ledgerSum) is monotonic by construction.
  //
  // refundLedger counts each gateway refund id EXACTLY ONCE (M2): autoRefund
  // and the refund.processed webhook both land for the same refund under
  // different triggers, and the gateway can also ECHO BACK an id that is
  // already in the ledger (lost-response retry of the same gateway key).
  // A replayed id adds NO new money — merging it only refreshes the map;
  // never `total + refundedPaise` again on top of an already-counted id.
  // (M3) The full-vs-partial intent marker is decided once, from the request.
  const isFullRequest = amountRupees === undefined || amountRupees === null;
  // The partner cancel-and-refund action sends `cancel_refund_<orderId>` while
  // the review row it must close is `refunds/refund_cancel_<orderId>`
  // (ensureCancelledPaidRefundObligation). Resolve it here, once, with the same
  // helper the queue uses; "" for every key that names no cancel obligation.
  const cancelRefundRowId = cancelRefundRowIdForRequest(refundRequestId, orderId);
  // Update order record. refundedTotalPaise accumulates monotonically so
  // sequential partials and webhook replays converge instead of overwriting —
  // see the full context above.
  const refundedTotal = await runTx(async (tx) => {
    const snap = await tx.get(orderRef);

    // READ-BEFORE-WRITE: the partner refund row (when this request names one)
    // must be read here, before any write, so the operator-visible
    // `refunds/{id}` completion can be written atomically below. A
    // `cancel_refund_<orderId>` key names the deterministic cancel obligation
    // via `cancelRefundRowId`; a `refundreq_<rowId>` key names its row directly.
    const completionDocId = refundRequestId
      ? cancelRefundRowId || refundRequestId.replace(/^refundreq_/, "")
      : "";
    const refundRowRefForCompletion =
      completionDocId && completionDocId !== refundRequestId && isSafeDocId(completionDocId)
        ? db.collection("refunds").doc(completionDocId)
        : null;
    const refundRowSnapForCompletion = refundRowRefForCompletion
      ? await tx.get(refundRowRefForCompletion)
      : null;
    const refundRowExisted = !!refundRowSnapForCompletion?.exists;
    const priorRowData =
      refundRowExisted && refundRowSnapForCompletion
        ? (refundRowSnapForCompletion.data() as any)
        : null;
    /**
     * TRUE when the row addressed above is the deterministic cancel
     * obligation. That row is a shared, staff-facing queue entry (also written
     * by the late-capture lane), so its adoption is stricter than a
     * `refundreq_` row's: it must be a PENDING machine request naming THIS
     * order and THIS payment, and it is only closed on a PROVEN settlement.
     */
    const completesCancelObligationRow =
      !!cancelRefundRowId && completionDocId === cancelRefundRowId;
    // READ-BEFORE-WRITE: the refund request record is read here as well. The
    // pending branch needs it (to record the accepted identity without
    // downgrading a completed record), and the settled-race guard needs it
    // because a completed record naming THIS gateway refund id is per-ID proof
    // of settlement. Both are decided from the POST response and this read,
    // never from this transaction's own writes.
    const reqSnapForPending =
      reqRef && refundRequestId ? await tx.get(reqRef) : null;
    const priorReqData =
      reqSnapForPending && reqSnapForPending.exists
        ? (reqSnapForPending.data() as any)
        : null;
    const priorReqStatus = String(priorReqData?.status || "");
    const fresh = ((snap && snap.exists ? snap.data() : {}) || {}) as any;
    const freshLedger: Record<string, number> =
      fresh.refundLedger && typeof fresh.refundLedger === "object" && !Array.isArray(fresh.refundLedger)
        ? { ...(fresh.refundLedger as Record<string, number>) }
        : {};
    const refundId = typeof refundResult.id === "string" ? refundResult.id : "";
    /**
     * Was THIS gateway refund already SETTLED before this response arrived?
     *
     * PER-ID PROOF ONLY. A ledger entry is not proof — a pending refund
     * reserves its amount in that same ledger — and a global status word is not
     * proof either, because it describes the ORDER (and may belong to a
     * different, settled refund while this one is still in flight). Accepted
     * evidence is a settlement fact that NAMES this refund id:
     *   • the obligation's settledRefundId / settledAfterDecision.gatewayRefundId,
     *   • a completed request record carrying this refundId,
     *   • a completed operator row carrying this gatewayRefundId.
     * When none of these exists, the outcome is NOT proven settled and the
     * caller records `pending` — never an invented settlement.
     */
    const obligationForSettled =
      fresh.refundObligation && typeof fresh.refundObligation === "object"
        ? (fresh.refundObligation as any)
        : {};
    const priorSettledThisRefund =
      !!refundId &&
      (obligationForSettled.settledRefundId === refundId ||
        obligationForSettled.settledAfterDecision?.gatewayRefundId === refundId ||
        // A completed request record is proof only when it is THIS identity: it
        // must name this order and payment (undefined tolerated for legacy
        // records, matching the webhook) and carry this very gateway refund id.
        (priorReqStatus === "completed" &&
          priorReqData?.refundId === refundId &&
          (priorReqData?.orderId === undefined || priorReqData.orderId === orderId) &&
          (priorReqData?.paymentId === undefined ||
            priorReqData.paymentId === razorpayPaymentId)) ||
        // Same standard for the operator row: a COMPLETED row that names
        // another order is not evidence about this refund.
        (String(priorRowData?.status || "").toUpperCase() === "COMPLETED" &&
          priorRowData?.orderId === orderId &&
          priorRowData?.gatewayRefundId === refundId));
    if (refundId && (Number(refundResult.amount) || 0) > 0 && freshLedger[refundId] === undefined) {
      freshLedger[refundId] = Number(refundResult.amount);
    }
    const freshScalarId = typeof fresh.refundId === "string" ? fresh.refundId : null;
    const freshScalarPaise =
      freshScalarId &&
      freshScalarId !== refundResult.id &&
      freshLedger[freshScalarId] === undefined &&
      typeof fresh.refundAmount === "number" &&
      Number.isFinite(fresh.refundAmount)
        ? Math.round(fresh.refundAmount * 100)
        : 0;
    if (freshScalarId && freshScalarPaise > 0) {
      freshLedger[freshScalarId] = freshScalarPaise;
    }
    const ledgerTotal = Object.values(freshLedger).reduce((sum, v) => sum + (Number(v) || 0), 0);
    const freshTotal = Number(fresh.refundedTotalPaise) || 0;
    const nextTotal = Math.max(freshTotal, ledgerTotal);
    // State honesty (mirrors refund.processed): the terminal "refunded" stamp
    // means the order is genuinely done, not merely "a refund happened".
    // - A FULL request (amountRupees unset) refunds the whole capture by
    //   intent — the terminal stamp applies even though the gateway echo
    //   (and in mock mode, especially) may not match the priced capture; the
    //   claim guard accepts that shape via fullIntentShape (refundAmount null).
    // - A partial request is terminal only when the cumulative total has
    //   reached the capture authority; below it records "partially_refunded"
    //   so the claim guard still allows the designed remainder refund.
    // - Unknown capture: a partial request records "partially_refunded" too —
    //   nothing proves it reached the (unknown) capture, and the terminal
    //   "refunded" stamp would block the designed remainder refund. Only a
    //   full request (or a total proven against a known capture) is terminal.
    const freshCapture =
      Number(fresh?.payment?.capturedAmountPaise) ||
      Number(fresh?.["payment.capturedAmountPaise"]) ||
      0;
    const captureAuthority =
      Number.isFinite(freshCapture) && freshCapture > 0 ? freshCapture : capturedPaise;
    const refundStatusValue =
      isFullRequest || (captureAuthority !== null && nextTotal >= captureAuthority)
        ? "refunded"
        : "partially_refunded";

    const freshHasClaimObj =
      fresh.refundActiveClaim &&
      typeof fresh.refundActiveClaim === "object" &&
      !Array.isArray(fresh.refundActiveClaim) &&
      typeof fresh.refundActiveClaim.claimedAt === "number" &&
      Number.isFinite(fresh.refundActiveClaim.claimedAt) &&
      fresh.refundActiveClaim.claimedAt > 0;

    const freshHasClaimedAt =
      typeof fresh.refundClaimedAt === "number" &&
      Number.isFinite(fresh.refundClaimedAt) &&
      fresh.refundClaimedAt > 0;

    const freshClaim = freshHasClaimObj
      ? fresh.refundActiveClaim
      : freshHasClaimedAt
      ? {
          requestId: fresh.refundClaimedRequestId ?? null,
        }
      : null;

    // Stale completed-record transaction must NOT delete or overwrite another owner's active lease!
    const stillOwnsClaim =
      !freshClaim || (freshClaim.requestId ?? null) === (refundRequestId ?? null);

    /**
     * Razorpay documents three refund states, and `processed` is the only FINAL
     * one: "pending: This state indicates that Razorpay is attempting to process
     * the refund", "processed: This is the final state of the refund", "failed: …"
     * — and it explicitly warns that a 2xx refund response can return `pending`,
     * with the `refund.processed` webhook as the reliable final-status signal.
     * Sources:
     *   https://razorpay.com/docs/api/refunds/entity
     *   https://razorpay.com/docs/payments/refunds/faqs
     *
     * A 2xx is therefore NOT proof of settlement by itself. The proof shape is
     * `processed` AND a finite amount > 0 AND that amount equal to what this
     * POST was for (`expectedRefundPaise`). A missing/`created` status, a
     * missing/zero amount (the same shape the `refund.processed` webhook
     * parks) or a mismatched amount all mean "accepted, not proven". They keep
     * the accepted identity, reserve what is known, and mark the order
     * in-flight for the webhook to promote. Treating them as settled told the
     * customer "refunded" before the gateway had moved anything, consumed the
     * refund cap with an amount nobody could verify, and dropped the console
     * row an operator would need to chase a stuck refund.
     */
    const gatewayRefundStatus = String(refundResult?.status || "").toLowerCase();
    const echoedRefundPaise = Number(refundResult?.amount);
    const hasProvenRefundAmount =
      Number.isFinite(echoedRefundPaise) && echoedRefundPaise > 0;
    // `expectedRefundPaise` is null only when nothing on record can bound the
    // capture (a full request on a capture-less legacy order): then a positive
    // echoed amount is the most that can be checked, matching the pre-existing
    // full-intent semantics.
    const echoedAmountMatchesRequest =
      expectedRefundPaise === null || echoedRefundPaise === expectedRefundPaise;
    const gatewayProvenProcessed =
      gatewayRefundStatus === "processed" &&
      hasProvenRefundAmount &&
      echoedAmountMatchesRequest;
    if (gatewayRefundStatus === "failed") {
      // A 2xx with status `failed` means the refund did NOT move. Closing the
      // obligation here (SETTLED), consuming the ledger cap and completing the
      // operator row would record money that never returned — and the later
      // `refund.failed` webhook deliberately refuses to release a settled id,
      // so it could not self-heal. Throw: the outer failure path releases the
      // claim, the reservation survives, and the client/retry sees a real
      // failure.
      const failed: any = new Error(
        "Razorpay returned refund status failed — no money moved; retry or handle manually"
      );
      failed.statusCode = 502;
      failed.code = "REFUND_GATEWAY_FAILED";
      throw failed;
    }
    if (!gatewayProvenProcessed) {
      const inFlightData: Record<string, any> = {
        settlementProcessedRefunds: withoutProcessedRefund(fresh?.settlementProcessedRefunds, refundId),
        refundAmount: amountRupees ?? null,
        // The gateway accepted the amount, so count it against the cap to block
        // an over-refund, while keeping the status explicitly non-terminal.
        refundedTotalPaise: nextTotal,
        refundLedger: freshLedger,
        refundId: refundResult.id,
        refundKeyedReceipts: {
          ...(fresh.refundKeyedReceipts || {}),
          ...(refundRequestId ? { [refundResult.id]: refundRequestId } : {}),
        },
        updatedAt: FieldValue.serverTimestamp(),
      };
      // NO REGRESSION: this gateway refund was already SETTLED (per-ID proof —
      // see `priorSettledThisRefund` above) before this response arrived: a
      // `refund.processed` callback won the race while the POST was still on
      // the wire. A late `pending` echo must never un-settle it, and the
      // request/row loop must close on the gateway id the POST actually
      // returned. Both records were read before any write.
      if (priorSettledThisRefund) {
        // PERSIST THE ACCEPTED IDENTITY. The callback already wrote the money
        // truth, but OUR id was never bound to its request — the in-flight
        // patch below is skipped on this path. Without this receipt the next
        // legitimate equal-amount refund looks like an ambiguous unkeyed legacy
        // entry and is wrongly refused. Only the money ledger/mapping/total are
        // written: no `refundStatus`, no `payment.refundStatus`, no obligation
        // status, so the settled truth from the callback is never regressed.
        if (refundId) {
          tx.set(
            orderRef,
            {
              refundedTotalPaise: nextTotal,
              refundLedger: freshLedger,
              ...(refundRequestId
                ? {
                    refundKeyedReceipts: {
                      ...(fresh.refundKeyedReceipts || {}),
                      [refundId]: refundRequestId,
                    },
                  }
                : {}),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        if (
          reqRef &&
          refundRequestId &&
          priorReqStatus !== "completed" &&
          // Never claim a record that names a DIFFERENT gateway refund, and
          // never one whose own orderId/paymentId contradicts this attempt.
          (!priorReqData?.refundId || priorReqData.refundId === refundResult.id) &&
          (priorReqData?.orderId === undefined || priorReqData.orderId === orderId) &&
          (priorReqData?.paymentId === undefined ||
            priorReqData.paymentId === razorpayPaymentId)
        ) {
          // Close the request loop for the same reason: the money IS settled.
          tx.set(
            reqRef,
            {
              status: "completed",
              refundId: refundResult.id,
              gatewayStatus: "processed",
              gatewayKey,
              completedAt: Date.now(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        // Promote the operator row ONLY from a machine state (PENDING — not yet
        // claimed, which is what the callback-before-response window sees — or
        // IN_FLIGHT). The row must name THIS order and, if it already carries a
        // gateway id, THIS refund; a foreign or mismatched row is never adopted.
        // A human decision keeps its decision, and a row a human already
        // completed keeps its own attribution, amount and timestamps.
        if (refundRowRefForCompletion && refundRowExisted) {
          const priorRowStatusUpper = String(priorRowData?.status || "").toUpperCase();
          const rowBelongsToThisOrder = priorRowData?.orderId === orderId;
          const rowNamesAnotherRefund =
            !!priorRowData?.gatewayRefundId &&
            priorRowData.gatewayRefundId !== refundResult.id;
          const rowAwaitingSettlement =
            priorRowStatusUpper === "IN_FLIGHT" || priorRowStatusUpper === "PENDING";
          // The shared cancel-obligation row is adopted ONLY as a PENDING
          // request naming this order and this payment. A human decision, a
          // counter-UPI till row (no gateway payment id) or a row queued for a
          // different capture is left exactly as it is.
          const cancelRowAdoptable =
            !completesCancelObligationRow ||
            (rowBelongsToThisOrder &&
              refundRowNamesPayment(priorRowData, razorpayPaymentId) &&
              priorRowStatusUpper === "PENDING");
          if (
            rowBelongsToThisOrder &&
            cancelRowAdoptable &&
            (priorRowStatusUpper === "REJECTED" || priorRowStatusUpper === "WITHDRAWN")
          ) {
            tx.set(
              refundRowRefForCompletion,
              {
                refundAfterDecision: {
                  gatewayRefundId: refundResult.id,
                  settledPaise: Number(refundResult.amount) || requestedPaise || null,
                  at: FieldValue.serverTimestamp(),
                  note: "A refund was processed after this request was already decided — review required.",
                },
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          } else if (
            rowBelongsToThisOrder &&
            rowAwaitingSettlement &&
            !rowNamesAnotherRefund &&
            cancelRowAdoptable
          ) {
            tx.set(
              refundRowRefForCompletion,
              {
                status: "COMPLETED",
                gatewayStatus: "processed",
                gatewayRefundId: refundResult.id,
                refundId: refundResult.id,
                settledPaise: Number(refundResult.amount) || requestedPaise || null,
                processedBy: caller?.email || caller?.uid || "server",
                completedAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
        }
        // The lease this run took is finished (the refund it was protecting is
        // already settled), so it is released — but ONLY if this run still owns
        // it. No status, marker or obligation field is touched: the settled
        // truth written by the callback stands.
        if (stillOwnsClaim) {
          tx.set(
            orderRef,
            {
              refundClaimedAt: FieldValue.delete(),
              refundClaimedRequestId: FieldValue.delete(),
              refundClaimedPaymentId: FieldValue.delete(),
              refundClaimedPaise: FieldValue.delete(),
              refundClaimedKey: FieldValue.delete(),
              refundClaimedReason: FieldValue.delete(),
              refundActiveClaim: FieldValue.delete(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        return { nextTotal, fullyRefunded: false };
      }
      if (stillOwnsClaim) {
        // A human decision already recorded on the obligation (the cancel-review
        // queue withdraws a superseded row, an operator may reject one) is NOT a
        // machine state: this write records the gateway fact beside it instead
        // of relabelling the decision. Now that these markers reach the nested
        // map at all, the guard is what keeps a decision safe.
        const priorObligationStatus = String(
          (fresh.refundObligation || {}).status || ""
        ).toUpperCase();
        const obligationDecided =
          priorObligationStatus === "REJECTED" || priorObligationStatus === "WITHDRAWN";
        inFlightData.refundStatus = "refund_pending";
        inFlightData.refundPendingSince = FieldValue.serverTimestamp();
        inFlightData.refundPendingGatewayId = refundResult.id;
        // NESTED MAPS, never dotted keys: `set()` treats a dotted key as a
        // LITERAL field name (dot paths are `update()` syntax), so the old
        // `"payment.refundStatus"` entries left the real nested marker stale and
        // created sibling junk fields no reader consults. The existing map is
        // carried into the patch, so this write lands identically under real
        // Firestore's RECURSIVE merge and under a shallow-spread harness — the
        // capture fields and the queue's own refundId/amountPaise survive both.
        inFlightData.payment = {
          ...((fresh.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment))
            ? fresh.payment
            : {}),
          refundStatus: "pending",
        };
        const priorObligation =
          fresh.refundObligation &&
          typeof fresh.refundObligation === "object" &&
          !Array.isArray(fresh.refundObligation)
            ? fresh.refundObligation
            : {};
        inFlightData.refundObligation = {
          ...priorObligation,
          ...(obligationDecided ? {} : { status: "IN_FLIGHT" }),
          gatewayRefundId: refundResult.id,
          pendingSince: FieldValue.serverTimestamp(),
        };
        inFlightData.refundClaimedAt = FieldValue.delete();
        inFlightData.refundClaimedRequestId = FieldValue.delete();
        inFlightData.refundClaimedPaymentId = FieldValue.delete();
        inFlightData.refundClaimedPaise = FieldValue.delete();
        inFlightData.refundClaimedKey = FieldValue.delete();
        inFlightData.refundClaimedReason = FieldValue.delete();
        inFlightData.refundActiveClaim = FieldValue.delete();
      }
      tx.set(orderRef, inFlightData, { merge: true });
      // DURABLE ACCEPTED IDENTITY (contract 1): the gateway has now confirmed
      // this refund exists, so the request record keeps the proven refund id.
      // Without it the record is indistinguishable from a transport loss and a
      // same-identity retry would POST the provider again. Status stays
      // "pending" — accepted is not settled, and the final word is the
      // refund.processed webhook. A record already completed by a callback that
      // beat this response is never downgraded.
      if (reqRef && refundRequestId && priorReqStatus !== "completed") {
        // A record whose own identity contradicts this attempt is another
        // money fact; never downgrade or re-label it.
        const reqContradictsThisAttempt =
          (priorReqData?.refundId !== undefined &&
            priorReqData.refundId !== null &&
            priorReqData.refundId !== refundResult.id) ||
          (priorReqData?.orderId !== undefined && priorReqData.orderId !== orderId) ||
          (priorReqData?.paymentId !== undefined &&
            priorReqData.paymentId !== razorpayPaymentId);
        if (!reqContradictsThisAttempt) {
          tx.set(
            reqRef,
            {
              orderId,
              paymentId: razorpayPaymentId,
              refundRequestId,
              requestedPaise,
              reason: reason ?? null,
              status: "pending",
              refundId: refundResult.id,
              gatewayStatus: "pending",
              // The outer `gatewayKey` is the key this POST was actually sent
              // with (the claim's resolved key, returned from the claim
              // transaction); `gatewayKeyToUse` is scoped to that transaction.
              gatewayKey,
              acceptedAt: Date.now(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
      }
      // The operator-visible row stays actionable and says truthfully that the
      // gateway accepted the refund but has not settled it. A human decision is
      // still never overwritten, and a row is only adopted when it names THIS
      // order and (if it already carries one) THIS gateway refund — a foreign
      // row is left untouched.
      //
      // The deterministic cancel-obligation row is deliberately EXCLUDED here:
      // its request key has no correlation lane at the `refund.processed`
      // webhook (only `refundreq_` keys map to a row), so marking it IN_FLIGHT
      // would park it in a state nothing can leave. It stays PENDING until a
      // PROVEN settlement closes it below (or staff dispose it).
      if (refundRowRefForCompletion && refundRowExisted && !completesCancelObligationRow) {
        const priorStatus = String(
          (refundRowSnapForCompletion?.data() || {}).status || "",
        ).toUpperCase();
        // The two guards the frozen slice-1 test pins are kept verbatim in this
        // exact shape; the order/id scoping is applied as an additional outer
        // condition so a foreign or mismatched row is never adopted.
        const rowScopedToThisAttempt =
          priorRowData?.orderId === orderId &&
          (!priorRowData?.gatewayRefundId ||
            priorRowData.gatewayRefundId === refundResult.id) &&
          priorStatus !== "COMPLETED";
        if (priorStatus !== "REJECTED" && priorStatus !== "WITHDRAWN" && rowScopedToThisAttempt) {
          tx.set(
            refundRowRefForCompletion,
            {
              status: "IN_FLIGHT",
              gatewayStatus: "pending",
              gatewayRefundId: refundResult.id,
              refundId: refundResult.id,
              pendingSince: FieldValue.serverTimestamp(),
              processedBy: caller?.email || caller?.uid || "server",
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
      }
      return { nextTotal, fullyRefunded: false };
    }

    // PROVEN settlement: `processed`, a positive finite amount, and that amount
    // matches what the POST was for (the preamble above already routed every
    // unproven shape into the pending lane). Only now may the statement map
    // carry this refund.
    const orderCompleteData: Record<string, any> = {
      settlementProcessedRefunds: processedRefundMap(
        fresh?.settlementProcessedRefunds,
        refundId,
        Number(refundResult.amount) || 0
      ),
      refundAmount: amountRupees ?? null,
      refundedTotalPaise: nextTotal,
      refundLedger: freshLedger,
      refundId: refundResult.id,
      refundKeyedReceipts: {
        ...(fresh.refundKeyedReceipts || {}),
        ...(refundRequestId ? { [refundResult.id]: refundRequestId } : {}),
      },
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (stillOwnsClaim) {
      orderCompleteData.refundStatus = refundStatusValue;
      /**
       * The nested payment marker and the obligation marker are the two fields
       * the partner console and the customer card read to decide "is a refund
       * still pending here". Leaving them at PENDING_APPROVAL / QUEUED after the
       * money has moved made a completed order look like it was still awaiting a
       * human — observed live on ord_1793721600000_l29btj, where the top-level
       * refundStatus was "refunded" and refundedTotalPaise was 26300 while both
       * markers still said pending. They are cleared on the same write that
       * records the gateway receipt, so the two never disagree.
       *
       * These are NESTED MAP patches, not dotted keys: `set()` treats a dotted
       * key as a literal field name, so the dotted form silently left the real
       * `payment.refundStatus` / `refundObligation.status` stale. The fresh maps
       * are carried into the patch so the write lands identically under real
       * Firestore's recursive merge and under a shallow-spread harness.
       *
       * A human decision is never relabelled: REJECTED/WITHDRAWN obligations keep
       * their status and receive the settlement as a fact beside it.
       */
      const priorPayment =
        fresh.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment)
          ? fresh.payment
          : {};
      orderCompleteData.payment = { ...priorPayment, refundStatus: refundStatusValue };
      const priorObligationStatus = String(
        (fresh.refundObligation || {}).status || ""
      ).toUpperCase();
      const obligationDecided =
        priorObligationStatus === "REJECTED" || priorObligationStatus === "WITHDRAWN";
      const priorObligation =
        fresh.refundObligation &&
        typeof fresh.refundObligation === "object" &&
        !Array.isArray(fresh.refundObligation)
          ? fresh.refundObligation
          : {};
      orderCompleteData.refundObligation = obligationDecided
        ? {
            ...priorObligation,
            settledAfterDecision: {
              gatewayRefundId: refundResult.id,
              settledAt: FieldValue.serverTimestamp(),
            },
          }
        : {
            ...priorObligation,
            status: "SETTLED",
            settledAt: FieldValue.serverTimestamp(),
            settledRefundId: refundResult.id,
          };
      orderCompleteData.refundClaimedAt = FieldValue.delete();
      orderCompleteData.refundClaimedRequestId = FieldValue.delete();
      orderCompleteData.refundClaimedPaymentId = FieldValue.delete();
      orderCompleteData.refundClaimedPaise = FieldValue.delete();
      orderCompleteData.refundClaimedKey = FieldValue.delete();
      orderCompleteData.refundClaimedReason = FieldValue.delete();
      orderCompleteData.refundActiveClaim = FieldValue.delete();
    }

    await queueRefundCorrectionInTx(tx, orderId, fresh, refundId, orderCompleteData.settlementProcessedRefunds);
    tx.set(orderRef, orderCompleteData, { merge: true });
    // F7: release the held monthly fee (and count the refund) in the SAME
    // transaction as the refund record, so no recovery worker is needed. Runs
    // even on a lost-lease takeover: the money moved, and the release is
    // idempotent through releasedPaise/refundLedgeredPaise.
    applyRefundToMonthlyFee(tx, orderRef, fresh, nextTotal);

    if (reqRef && refundRequestId) {
      // A record already COMPLETED for THIS refund id is that release's own
      // record: its completedAt and gateway key are preserved on a replay. A
      // record completed for a DIFFERENT gateway refund is another money fact —
      // leave it, do not claim it as this one.
      const reqAlreadyCompletedThisRefund =
        priorReqStatus === "completed" && priorReqData?.refundId === refundResult.id;
      const reqNamesAnotherRefund =
        (priorReqStatus === "completed" &&
          !!priorReqData?.refundId &&
          priorReqData.refundId !== refundResult.id) ||
        (priorReqData?.orderId !== undefined && priorReqData.orderId !== orderId) ||
        (priorReqData?.paymentId !== undefined &&
          priorReqData.paymentId !== razorpayPaymentId);
      if (!reqNamesAnotherRefund) {
        tx.set(
          reqRef,
          {
            orderId,
            paymentId: razorpayPaymentId,
            refundRequestId,
            requestedPaise,
            reason: reason ?? null,
            status: "completed",
            refundId: refundResult.id,
            gatewayKey,
            ...(reqAlreadyCompletedThisRefund
              ? {}
              : { completedAt: Date.now() }),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    }

    // OPERATOR-VISIBLE COMPLETION. The partner Refund Clearance Terminal reads
    // the `refunds` collection, while this routine used to record completion
    // only in `payment_refund_requests`. The consequence was visible in staging:
    // a released refund left the review row PENDING, so the terminal offered
    // "Approve Payout" for money that had already gone back, and the cancellation
    // reconciler later withdrew the row as stale. The row was READ at the top of
    // this transaction (before any write) and is completed here in the SAME
    // transaction that records the gateway receipt.
    // A HUMAN decision is never rewritten by a refund completing. REJECTED means
    // an operator refused this request; if a refund still moved (e.g. released
    // out-of-band) that is a separate fact to record, not a reason to relabel
    // their decision. WITHDRAWN is likewise terminal.
    const priorStatus = refundRowExisted
      ? String((refundRowSnapForCompletion?.data() || {}).status || "").toUpperCase()
      : "";
    const humanDecided = priorStatus === "REJECTED" || priorStatus === "WITHDRAWN";
    // Contract 4 promotes the IN_FLIGHT row for this request. A row already
    // COMPLETED belongs to an earlier release: its attribution, settled amount
    // and completion time are that release's record and are never restamped by
    // a replay. A row whose gatewayRefundId names a DIFFERENT refund is also
    // left alone — it is another money fact, not this one.
    const rowAlreadyCompleted = priorStatus === "COMPLETED";
    const rowNamesAnotherRefund =
      !!priorRowData?.gatewayRefundId &&
      priorRowData.gatewayRefundId !== refundResult.id;
    // The shared cancel-obligation row is closed ONLY while it is a PENDING
    // request naming this order and this payment. Any human decision
    // (REJECTED/WITHDRAWN/APPROVED/...) and any row bound to another refund is
    // left untouched.
    const cancelRowClosable =
      !completesCancelObligationRow ||
      (priorRowData?.orderId === orderId &&
        refundRowNamesPayment(priorRowData, razorpayPaymentId) &&
        priorStatus === "PENDING");
    if (
      refundRowRefForCompletion &&
      refundRowExisted &&
      !completesCancelObligationRow &&
      humanDecided
    ) {
      // Record the money truth WITHOUT touching the decision status.
      tx.set(
        refundRowRefForCompletion,
        {
          refundAfterDecision: {
            gatewayRefundId: refundResult.id,
            settledPaise: Number(refundResult.amount) || requestedPaise || null,
            processedBy: caller?.email || caller?.uid || "server",
            at: FieldValue.serverTimestamp(),
            note: "A refund was processed after this request was already decided — review required.",
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else if (
      refundRowRefForCompletion &&
      refundRowExisted &&
      cancelRowClosable &&
      !rowAlreadyCompleted &&
      !rowNamesAnotherRefund
    ) {
      tx.set(
        refundRowRefForCompletion,
        {
          status: "COMPLETED",
          gatewayStatus: "processed",
          gatewayRefundId: refundResult.id,
          refundId: refundResult.id,
          settledPaise: Number(refundResult.amount) || requestedPaise || null,
          processedBy: caller?.email || caller?.uid || "server",
          completedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    // Coins/coupon are restored only when the WHOLE captured amount is proven
    // PROCESSED — never merely because a full-amount refund was requested
    // (`isFullRequest`), never when `nextTotal` includes sibling PENDING
    // reservations from `refundLedger`, and never when this refund itself was
    // gateway-pending (the pending lane above already returned fullyRefunded:false).
    // Mirrors webhookHandler's refund.processed `processedTotalPaise` rule.
    const processedMap = orderCompleteData.settlementProcessedRefunds as Record<string, number>;
    const processedTotalPaise = Object.values(processedMap).reduce(
      (sum, value) => sum + Math.max(0, Number(value) || 0),
      0,
    );
    const currentPendingId =
      typeof fresh.refundPendingGatewayId === "string" ? fresh.refundPendingGatewayId.trim() : "";
    const freshObligation =
      fresh.refundObligation && typeof fresh.refundObligation === "object"
        ? (fresh.refundObligation as Record<string, unknown>)
        : {};
    const obligationPendingId =
      String(freshObligation.status || "").toUpperCase() === "IN_FLIGHT" &&
      typeof freshObligation.gatewayRefundId === "string"
        ? freshObligation.gatewayRefundId
        : "";
    // Any positive ledger entry with no processed-map record is still an
    // unsettled reservation occupying the cap — it could yet fail. Read the
    // whole ledger, not only the single `refundPendingGatewayId` slot.
    const hasUnprocessedLedgerReservation = Object.entries(freshLedger).some(
      ([id, value]) => id !== refundId && Number(value) > 0 && !(id in processedMap),
    );
    const siblingPending =
      hasUnprocessedLedgerReservation ||
      (!!currentPendingId && currentPendingId !== refundId && Number(freshLedger[currentPendingId]) > 0) ||
      (!!obligationPendingId && obligationPendingId !== refundId);
    const fullyRefunded =
      captureAuthority !== null &&
      captureAuthority > 0 &&
      processedTotalPaise >= captureAuthority &&
      !siblingPending;
    const couponIntentId =
      typeof fresh?.couponIntentId === "string" && fresh.couponIntentId
        ? fresh.couponIntentId
        : undefined;
    return { nextTotal, fullyRefunded, couponIntentId };
  });
  const refundState = refundedTotal as {
    nextTotal: number;
    fullyRefunded: boolean;
    couponIntentId?: string;
  };
  void refundState.nextTotal;

  if (refundState.fullyRefunded) {
    try {
      await settleCouponOnTerminalRefund(
        orderId,
        refundState.couponIntentId,
        Date.now(),
        { refundProven: true }
      );
    } catch (err: any) {
      // A coupon-settlement failure must never fail (or retry) a completed refund.
      console.warn(
        `[Payments] coupon settlement failed after full refund for order ${orderId}:`,
        err?.message || err
      );
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Coupon settlement failed after full refund for order ${orderId} — usage may stay consumed (${err?.message || err})`,
        orderId,
        razorpayPaymentId,
        errorStack: err?.stack,
      }).catch(() => undefined);
    }
    try {
      const { restoreRedeemedCoins } = await import("../customers/customerCoins");
      await restoreRedeemedCoins({
        orderId,
        razorpayOrderId:
          (typeof order?.payment?.razorpayOrderId === "string"
            ? order.payment.razorpayOrderId
            : typeof order?.["payment.razorpayOrderId"] === "string"
              ? order["payment.razorpayOrderId"]
              : undefined) || undefined,
      });
    } catch (err: any) {
      // A coin-restore failure must never fail (or retry) a completed refund.
      console.warn(
        `[Payments] coin restore failed after full refund for order ${orderId}:`,
        err?.message || err
      );
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Grill-Coins restore failed after full refund for order ${orderId} — remediate via adjustCustomerCoins`,
        orderId,
        razorpayPaymentId,
        errorStack: err?.stack,
      }).catch(() => undefined);
    }
  }

  // Append audit trail.
  //
  // C11 finding 6 (Medium), partial: this row lives in `payment_audits`, which
  // every brand login can read (`allow read: if isBrandOwner()`), and the refund
  // reason is operator/support free text taken from customer conversations — it
  // routinely contains names, phone numbers and complaint detail. The raw text is
  // therefore NOT copied here any more. It stays on
  // `payment_refund_requests/{prfnd_*}` (client-denied in firestore.rules), and
  // this row keeps only a length plus a non-reversible digest so an operator can
  // still correlate an audit row with the request that produced it without the
  // console or a CSV export carrying the personal data.
  const auditId = `aud_rfnd_${Date.now()}_${refundResult.id}`;
  await db.collection("payment_audits").doc(auditId).set({
    orderId,
    razorpayPaymentId,
    refundId: refundResult.id,
    amountRupees: amountRupees ?? null,
    action: "refund_processed",
    reasonRedacted: true,
    reasonLength: typeof reason === "string" ? reason.length : 0,
    reasonHash: typeof reason === "string" && reason
      ? crypto.createHash("sha256").update(reason).digest("hex").slice(0, 32)
      : null,
    refundRequestId: refundRequestId ?? null,
    createdAt: FieldValue.serverTimestamp(),
  });

  // Readiness-7: security-registry row (best-effort — never fails the refund).
  const { writeAuditLog } = await import("../audit/auditLog");
  await writeAuditLog({
    actorUid: caller?.uid ?? null,
    actorEmail: caller?.email ?? null,
    action: "refund_processed",
    targetType: "order",
    targetId: orderId,
    metadata: {
      razorpayPaymentId,
      refundId: refundResult.id,
      amountRupees: amountRupees ?? null,
      refundRequestId: refundRequestId ?? null,
    },
  });

  return refundResult;
}
