import { Request, Response } from "express";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import * as crypto from "crypto";
import { db } from "../../core/firebase";
import { config, assertLivePaymentsContext } from "../../config/env";
import { verifyRazorpayWebhookSignature, isSafeDocId } from "../../core/security";
import { isJsonBodyMediaType } from "../../core/jsonMediaType";
import { razorpayWebhookEnvelopeSchema } from "../../core/validation";
import { captureErrorSnapshot } from "../../core/errors";
import { markOrderReconciliation, claimCapturedPaymentInTx } from "./reconciliation";
import { receiptEvidenceStamp } from "./receiptEvidence";
import { guardCaptureFulfillment, captureGateAllowsConfirm, orderStatusCode, isTerminalOrderStatus, isOrderLifecycleConfirmedOrLater } from "./captureFulfillment";
import { COMPLETED_STATUS_CODES, CANCELLED_STATUS_CODES, isCancelledOrderStatusCode } from "../orders/orderStatus";
import { hasCapturedPayment } from "../orders/paymentGate";
import { applyRefundToMonthlyFee } from "./monthlyFee";
import { deliverCaptureRecoveryAlert, queueRefundCorrectionInTx, repairSettlementCaptureInTx } from "./settlementCaptureRecovery";
import { settlementCaptureStamp, providerCapturedAtMs, isProviderConfirmedCapture, processedRefundMap, withoutProcessedRefund } from "../settlements/settlementMath";
import { releaseFailedRefund, announceFailedRefund } from "./refundFailureRelease";
import { posSyncQueueFields } from "./posSyncQueue";
import { dispatchCustomerAccountNotification } from "../tickets/supportNotifications";
import {
  DUPLICATE_CAPTURE_PARK_REASON,
  readDuplicateCaptureRefundClaim,
} from "./duplicateCaptureRefund";

/**
 * Statuses a payment-webhook confirmation must never REGRESS (R06): the order is
 * already at or past CONFIRMED. Derived from the ONE canonical completed family
 * (orderStatus.ts) plus this channel's explicit in-flight/ready-fork/cancel
 * extras, so a new fulfilled code cannot be rolled back to CONFIRMED by a
 * duplicate `payment.captured`.
 */
export function deriveWebhookConfirmedLater(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>([
    "PREPARING",
    // Real KDS/bump vocabulary (orderStatus.ts delivered/dinein forks). The
    // guard used to list "READY", which no bump writes, so a duplicate
    // payment.captured arriving after a staff bump fell through and regressed
    // the order to CONFIRMED — losing the ready-for-pickup / ready-to-serve
    // truth.
    "READY",
    "READY_FOR_PICKUP",
    "READY_TO_SERVE",
    "OUT_FOR_DELIVERY",
    "IN_TRANSIT",
    ...completedCodes,
    ...CANCELLED_STATUS_CODES,
    "REFUNDED",
  ]);
}

const WH_CONFIRMED_LATER: ReadonlySet<string> = Object.freeze(
  deriveWebhookConfirmedLater()
);

/**
 * Reads a legacy DOT-LITERAL field path — `"payment.razorpayPaymentId"` as a
 * field NAME, which is what merge-set writers produced before the canonical
 * nested `payment` map existed. Firestore parses a plain dotted string in
 * `where()` as a NESTED path, so the literal field can only be queried through
 * a single-segment `FieldPath`. Returns null when the datastore exposes no
 * FieldPath constructor (test shims): the canonical query still runs.
 */
function legacyDottedFieldPath(field: string): any | null {
  const FieldPathCtor: any = FieldPath;
  if (typeof FieldPathCtor !== "function") return null;
  try {
    return new FieldPathCtor(field);
  } catch {
    return null;
  }
}

/**
 * The `payment_refund_requests` document id for one [order, payment, request]
 * identity. The same derivation exists in razorpay.service.ts as
 * `refundRequestDocId`; it is duplicated here rather than imported because a
 * module-level dependency on the refund service would change the module graph
 * of every webhook suite. What keeps the two copies honest is behavioural: the
 * promotion cases in refund.pending-lifecycle.test.ts require this handler to
 * find and complete the record the release path created for the same identity.
 * (The two functions are not byte-compared by any test.)
 */
function refundRequestDocIdFor(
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
 * Doc id for webhook-derived collections from the UNSIGNED
 * `x-razorpay-event-id` header (the HMAC covers the body only). A crafted
 * value containing `/`, `.` segments or excess length must never reach
 * `doc()` raw — it would path-escape or throw and 500-retry-storm real
 * money. Safe ids keep their readable form; anything else deterministically
 * hashes to a safe suffix, so retries of the same delivery converge.
 */
function safeEventDocId(prefix: string, eventId: string): string {
  if (isSafeDocId(eventId) && prefix.length + eventId.length <= 128) {
    return `${prefix}${eventId}`;
  }
  const digest = crypto.createHash("sha256").update(eventId).digest("hex");
  return `${prefix}h_${digest.slice(0, 48)}`;
}

/** Finite paise amount from a gateway numeric field (number or numeric string). */
export function finitePaiseAmount(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : NaN;
  return Number.isFinite(n) ? n : null;
}

export function firstFinitePaise(...values: unknown[]): number | null {
  for (const value of values) {
    const paise = finitePaiseAmount(value);
    if (paise !== null) return paise;
  }
  return null;
}

export function gatewayCreatedAtSecToMs(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

/** Recorded captured paise across nested/dotted/legacy shapes, or null. */
export function recordedCapturedPaiseOf(orderData: any): number | null {
  if (!orderData || typeof orderData !== "object") return null;
  return firstFinitePaise(
    orderData.payment?.capturedAmountPaise,
    orderData["payment.capturedAmountPaise"],
    orderData.payment?.capturedPaise,
    orderData["payment.capturedPaise"],
    orderData.capturedAmountPaise,
    orderData.capturedPaise
  );
}

export interface ResolvedWebhookCaptureAmounts {
  capturedPaise: number | null;
  amountPaidPaise: number | null;
  orderAmountPaise: number | null;
  gatewayCreatedAtMs: number | undefined;
  isPartialOrderPaid: boolean;
}

/**
 * For `order.paid`, `paymentEntity` is the ORDER entity: its `amount` is the
 * order total, not money moved. Prefer the payment's `amount_paid` (event
 * payment, then order entity, then a listed payment object), falling back to
 * the payment `amount`, and only then (legacy payloads) the order amount.
 * The fee-month instant likewise prefers the payment's `created_at` over the
 * order's creation time.
 */
export function resolveWebhookCaptureAmounts(args: {
  event: string;
  paymentEntity: any;
  eventPaymentEntity?: any;
  listedPayment?: any;
}): ResolvedWebhookCaptureAmounts {
  const { event, paymentEntity, eventPaymentEntity, listedPayment } = args;
  const gatewayCreatedAtMs =
    gatewayCreatedAtSecToMs(eventPaymentEntity?.created_at) ??
    gatewayCreatedAtSecToMs(listedPayment?.created_at) ??
    gatewayCreatedAtSecToMs(paymentEntity?.created_at);
  if (event !== "order.paid") {
    return {
      capturedPaise: finitePaiseAmount(paymentEntity?.amount),
      amountPaidPaise: null,
      orderAmountPaise: null,
      gatewayCreatedAtMs,
      isPartialOrderPaid: false,
    };
  }
  const amountPaidPaise = firstFinitePaise(
    eventPaymentEntity?.amount_paid,
    paymentEntity?.amount_paid,
    listedPayment?.amount_paid
  );
  const orderAmountPaise = finitePaiseAmount(paymentEntity?.amount);
  const capturedPaise = firstFinitePaise(
    amountPaidPaise,
    eventPaymentEntity?.amount,
    listedPayment?.amount,
    paymentEntity?.amount
  );
  const effectivePaidPaise =
    amountPaidPaise ?? finitePaiseAmount(eventPaymentEntity?.amount);
  return {
    capturedPaise,
    amountPaidPaise,
    orderAmountPaise,
    gatewayCreatedAtMs,
    isPartialOrderPaid:
      orderAmountPaise !== null &&
      effectivePaidPaise !== null &&
      effectivePaidPaise < orderAmountPaise,
  };
}

/**
 * Settle the coupon slot of a capture whose money is already settled as a
 * REFUND (or held for a human on a cancelled order). Never throws: the money
 * decision is made by the time this runs, and a coupon bookkeeping fault must
 * not turn a 200 into a provider retry (`flag-never-fail-payment`). The fault
 * is raised as a high-severity snapshot instead of swallowed.
 */
async function settleCouponForTerminalCapture(
  orderId: string,
  orderData: Record<string, any> | null | undefined,
  razorpayPaymentId: string,
  refundProven: boolean
): Promise<void> {
  // Only a PROVEN refund (late-capture helper `refunded:true`, a `refunded`
  // gate outcome/state, or an already-REFUNDED settled order) may release the
  // slot. Pending/failed/ineligible-and-queued refunds keep it `reserved`.
  if (!refundProven) return;
  try {
    const { settleCouponOnTerminalRefund } = await import("../coupons/couponAuthority");
    const intentId =
      typeof orderData?.couponIntentId === "string" ? orderData.couponIntentId : "";
    // Total: an order with no coupon redemption settles as "none" without a
    // write, so no extra guard read is needed here.
    await settleCouponOnTerminalRefund(orderId, intentId || undefined, Date.now(), {
      refundProven: true,
    });
  } catch (err: any) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Coupon settlement failed for terminal capture ${razorpayPaymentId} on order ${orderId} — usage may be unsettled (${err?.message || err})`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
}

/**
 * Resolves the orders bound to a captured Razorpay payment id across BOTH
 * storage shapes:
 *   • canonical nested `payment.razorpayPaymentId` — what every confirm writer
 *     emits now (and the only shape a `where("payment.razorpayPaymentId")`
 *     query can match);
 *   • legacy top-level literal `"payment.razorpayPaymentId"` — pre-fix docs,
 *     queried through the single-segment FieldPath above.
 * Results are de-duplicated by document path, so a doc carrying BOTH shapes
 * (dual-written during migration) is counted exactly ONCE and never looks
 * ambiguous. Errors fail CLOSED: an unreadable canonical lookup, or an
 * unreadable legacy lookup with no canonical match, throws (→ 500 → gateway
 * retry) instead of parking a real refund as unmatched.
 */
async function findOrdersByCapturedPaymentId(paymentId: string): Promise<any[]> {
  const found = new Map<string, any>();
  const collect = (snap: any) => {
    const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
    for (const d of docs) {
      const key =
        (typeof d?.ref?.path === "string" && d.ref.path) ||
        (typeof d?.id === "string" && d.id) ||
        `idx_${found.size}`;
      if (!found.has(key)) found.set(key, d);
    }
  };

  collect(
    await db
      .collection("orders")
      .where("payment.razorpayPaymentId", "==", paymentId)
      .limit(2)
      .get()
  );

  const legacyPath = legacyDottedFieldPath("payment.razorpayPaymentId");
  if (legacyPath) {
    try {
      collect(
        await db
          .collection("orders")
          .where(legacyPath, "==", paymentId)
          .limit(2)
          .get()
      );
    } catch (err: any) {
      // The migration fallback must not become a refund outage. With a
      // canonical match in hand the refund can proceed (the legacy shape can
      // only add an ambiguity, it can never invalidate the canonical doc);
      // with NO match yet we cannot prove the refund is unmatched, and parking
      // it would strand real money — fail closed so the gateway retries.
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message:
          `Legacy dotted payment-id lookup failed for ${paymentId} — ` +
          (found.size > 0
            ? "canonical shape matched, continuing"
            : "refusing to park an unmatched refund (retry required)"),
        errorStack: err?.stack,
      }).catch(() => undefined);
      if (found.size === 0) throw err;
    }
  }

  return [...found.values()].slice(0, 2);
}

/**
 * F5a: RETIRED — the per-order Route settlement lane.
 *
 * This used to stamp the per-order settlement lane (a `routeTransferStatus` of
 * `pending_retry`, plus `routeTransferRetryCount: 0`) inside the confirm
 * transaction so a crash between CONFIRMED and the split left an order the
 * retry worker could finish. That worker is gone and nothing in `src/` reads
 * that lane any more, so the stamp only parked orders with no drainer.
 *
 * A confirmation now writes NO settlement field: a fresh order gets none, and an
 * existing lane (`transferred` / `transferring` / `not_required` /
 * `needs_reconciliation` / `failed`) is never touched — the never-overwrite
 * invariant the caller relies on holds trivially.
 */
export function webhookConfirmSettlementFields(_freshOrder: any): Record<string, any> {
  return {};
}

/**
 * C11 finding 1 (Critical) — the confirmation transaction QUEUES the POS sync
 * instead of the handler ringing the kitchen inline.
 *
 * Razorpay gives this endpoint 5 seconds. The old code awaited
 * `pushOrderToPetpooja` (15 s abort) AFTER the money transaction committed and
 * BEFORE `res.status(200)`, so every slow/unreachable outlet made the delivery
 * a failure: Razorpay retried it (each retry hit `500 Event is being processed`
 * while the claim lease was live), and after 24 h of failures it DISABLED the
 * webhook — silently stopping confirmation for every closed-app payer.
 *
 * The status write below is the queue the existing `retryPetpoojaOrders`
 * worker already drains (5-min cron, its own lease, backoff 5/10/20/40 min,
 * dead-letter to `failed` + branch alert), and `pushOrderToPetpooja` dedupes on
 * the acceptance marker, so a redelivery cannot ring a second ticket.
 *
 * Never overwrites a row the retry machinery, a parked state, or a recorded POS
 * acceptance already owns: a `synced` order must not be dragged back into the
 * lane by a duplicate `order.paid`, and a dead-lettered (`failed`) or
 * reconciliation-parked row must not be requeued behind the operator's back.
 *
 * The pure helper itself lives in `./posSyncQueue` (shared verbatim with the
 * verify-confirm, server-cash-create and cash-accept lanes); this export is
 * the name this handler and its tests have always used.
 */
export const webhookConfirmPosSyncFields = posSyncQueueFields;

/**
 * Money-evidence markers that make "No money was charged" unsafe copy on a
 * `payment.failed` push: a reconciliation park (`payment_review` — an earlier
 * capture on this order could not be applied and may have moved money) or a
 * capture/gate record. Conservative by design, mirroring
 * `hasCaptureMarker` in notifications/templates.ts: a marker only ever moves
 * copy toward neutral, never asserts money moved. A bare attempt payment id
 * is NOT a marker here — it is stamped at intent creation and accompanies
 * ordinary declines, so it alone proves nothing about a capture.
 */
const CAPTURED_PAYMENT_STATUSES_FOR_COPY: ReadonlySet<string> = new Set([
  "paid",
  "completed",
  "captured",
  "authorized",
  "awaiting_capture",
  "parked",
]);

export function hasReconciliationOrCaptureMarker(orderData: any): boolean {
  if (!orderData || typeof orderData !== "object" || Array.isArray(orderData)) return false;
  const nonEmpty = (v: unknown) =>
    typeof v === "string" && v.trim().length > 0;
  const positivePaise = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0;
  const capturedStatus = (v: unknown) =>
    typeof v === "string" &&
    CAPTURED_PAYMENT_STATUSES_FOR_COPY.has(v.trim().toLowerCase());

  const reconciliation = orderData.reconciliation;
  if (
    reconciliation &&
    typeof reconciliation === "object" &&
    !Array.isArray(reconciliation) &&
    (nonEmpty(reconciliation.state) ||
      nonEmpty(reconciliation.reason) ||
      nonEmpty(reconciliation.razorpayPaymentId))
  ) {
    return true;
  }
  if (nonEmpty(orderData["reconciliation.state"])) return true;

  const gate = orderData.captureFulfillment;
  if (
    gate &&
    typeof gate === "object" &&
    !Array.isArray(gate) &&
    (nonEmpty(gate.state) || nonEmpty(gate.paymentId))
  ) {
    return true;
  }
  if (nonEmpty(orderData.captureFulfillmentState)) return true;
  if (orderData.unfulfillableCapture != null) return true;

  return (
    positivePaise(orderData.capturedPaise) ||
    positivePaise(orderData.capturedAmountPaise) ||
    positivePaise(orderData.payment?.capturedPaise) ||
    positivePaise(orderData.payment?.capturedAmountPaise) ||
    capturedStatus(orderData.paymentStatus) ||
    capturedStatus(orderData.payment?.status)
  );
}

/**
 * Customer copy for a `payment.failed` push. With a reconciliation/capture
 * marker an earlier capture may genuinely have moved money, so the copy
 * asserts neither charge nor non-charge; only a marker-free decline may say
 * no money was charged for this attempt.
 */
export function paymentFailedNotificationBody(orderData: any): string {
  return hasReconciliationOrCaptureMarker(orderData)
    ? "Payment for your order did not go through. We're checking your payment status - open the app for the latest update."
    : "Payment for your order did not go through. No money was charged - please try again.";
}

/**
 * Marks a delivery claim as HELD FOR RETRY instead of deleting it.
 *
 * The previous implementation deleted the claim, which destroyed the only proof
 * that this event had ever been seen. Razorpay's redelivery cadence jumps past
 * the 15-minute freshness window, so the redelivery then looked like a brand
 * new STALE event and was 401'd forever — the order never recovered.
 *
 * The claim now keeps its history and records `retryHeldAt`/`retryReason`. A
 * delivery of an event whose claim is held is a legitimate RETRY: the signature
 * is still verified in full (auth never weakens), and only the freshness rule
 * is relaxed, because this server has first-hand evidence the event is ours and
 * was accepted for retry. The claim stays recoverable by ordinary lease
 * takeover once its TTL passes.
 */
async function holdEventClaimForRetry(
  eventId: string,
  auditDocRef: any,
  reason: string
): Promise<void> {
  try {
    await auditDocRef.set(
      {
        retryHeldAt: Date.now(),
        retryReason: reason,
        retryCount: FieldValue.increment(1),
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn(
      `[Razorpay Webhook] claim hold-for-retry failed for ${eventId} (${reason}):`,
      err?.message || err
    );
  }
}

/**
 * W9-R6-F1 — stand the OPS side of a capture down when THIS delivery settled it.
 *
 * The capture-recovery sweep retires the parked
 * `unmatched_payments/ump_gate_<payment>` escalation case and the order's
 * `captureStall` counter for the captures IT settles. When a channel settles the
 * capture first, the gate becomes terminal, the row leaves every recoverable
 * lane, and no sweep ever re-reads it — so the parked case stayed
 * `needs_review` with a live alert and the stall counter kept paging about an
 * order that is already confirmed (or already refunded).
 *
 * Lazily imported (the recovery module pulls the scheduler/alert graph this
 * request path does not need) and TOTAL: it runs after the money decision, so a
 * bookkeeping fault is logged and swallowed — it can never turn a 200 into a
 * provider retry. The imported helper is fresh-read guarded and idempotent.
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
      `[Razorpay Webhook] ops stand-down after ${outcome} failed for order ${orderId} ` +
        `(payment ${paymentId}) — money outcome unchanged:`,
      err?.message || err
    );
  }
}

/**
 * Bookkeeping for a duplicate-capture refund's own `refund.processed` webhook.
 *
 * A foreign second capture (`pay_B`) is deliberately NEVER stamped onto the
 * order's `payment.razorpayPaymentId`, so without this guard its processed
 * refund would fall into `refund_no_match` and page staff as an "unmatched
 * refund" for money our own lane just returned — or worse, if a payment id ever
 * matched an order, write `refundLedger`/`refundStatus` and release the order's
 * coupon/coins. Here we update ONLY the claim doc and its `ump_term_<paymentId>`
 * audit row (promoting pending → processed, never regressing), and touch
 * neither the order nor its coupon/coins/ledger.
 */
async function completeDuplicateCaptureRefundOnWebhook(input: {
  claim: { ref: any; data: Record<string, any> };
  paymentId: string;
  refundId: string;
  amountPaise: number;
}): Promise<void> {
  const nowMs = Date.now();
  await input.claim.ref.set(
    {
      state: "processed",
      refundId: input.refundId,
      ...(input.amountPaise > 0 ? { amountPaise: input.amountPaise } : {}),
      leaseUntilMs: null,
      updatedAtMs: nowMs,
    },
    { merge: true }
  );
  await db
    .collection("unmatched_payments")
    .doc(`ump_term_${input.paymentId}`)
    .set(
      {
        status: "auto_refunded",
        resolutionState: "auto_refunded",
        autoRefundState: "processed",
        autoRefundAttempted: true,
        autoRefundAccepted: true,
        refundId: input.refundId,
        autoRefundId: input.refundId,
        staffAction: null,
        resolvedAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      { merge: true }
    );
}

/**
 * `refund.failed` (or a `failed` entity on `refund.processed`) for a duplicate
 * capture refund: the money never came back from the bank. Park `ump_term`
 * `needs_review` with `autoRefundState: 'manual_required'` and page staff HIGH so
 * a human returns the second charge — WITHOUT calling `releaseFailedRefund`
 * (which would stamp `order.refundLastFailure` and message the customer about
 * their primary order refund). A contradictory failure after `processed` never
 * downgrades `processed` money.
 */
async function failDuplicateCaptureRefundOnWebhook(input: {
  claim: { ref: any; data: Record<string, any> };
  paymentId: string;
  refundId: string;
  orderId: string | null;
}): Promise<"parked_manual" | "already_processed_contradiction"> {
  const nowMs = Date.now();
  if (input.claim.data?.state === "processed") {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Gateway reported duplicate-capture refund ${input.refundId} FAILED after it was already recorded processed (payment ${input.paymentId}) — money truth left untouched, reconcile with Razorpay`,
      orderId: input.orderId || input.claim.data.orderId || undefined,
      razorpayPaymentId: input.paymentId,
    }).catch(() => undefined);
    return "already_processed_contradiction";
  }
  await input.claim.ref.set(
    {
      state: "manual_required",
      refundId: input.refundId,
      lastErrorCode: "gateway_refund_failed_webhook",
      leaseUntilMs: null,
      updatedAtMs: nowMs,
    },
    { merge: true }
  );
  await db
    .collection("unmatched_payments")
    .doc(`ump_term_${input.paymentId}`)
    .set(
      {
        reason: DUPLICATE_CAPTURE_PARK_REASON,
        status: "needs_review",
        autoRefundState: "manual_required",
        autoRefundAttempted: true,
        autoRefundBankFailed: true,
        refundId: input.refundId,
        autoRefundId: input.refundId,
        staffAction: "refund_second_capture",
        detail: "Gateway reported duplicate-capture refund failed — manual refund of the second charge required",
        updatedAtMs: nowMs,
      },
      { merge: true }
    );
  await captureErrorSnapshot({
    source: "payments",
    severity: "high",
    message: `Second-capture refund ${input.refundId} for payment ${input.paymentId} FAILED at the gateway — parked for a manual refund of the second charge`,
    orderId: input.orderId || input.claim.data.orderId || undefined,
    razorpayPaymentId: input.paymentId,
  }).catch(() => undefined);
  return "parked_manual";
}

/**
 * Handles incoming webhooks from Razorpay with signature verification & idempotent execution.
 */
export async function handleRazorpayWebhook(req: Request, res: Response): Promise<void> {
  // ZERO-MOCK production guard (defense in depth — the boot assert is the
  // primary gate): a production process must never act on unverified
  // webhook payloads because a mock flag got flipped after boot.
  try {
    assertLivePaymentsContext("handleRazorpayWebhook");
  } catch (err: any) {
    console.error("[Razorpay Webhook]", err?.message || err);
    res.status(500).json({ error: "Webhook processing unavailable" });
    return;
  }

  if (
    req.headers?.["content-type"] !== undefined &&
    !isJsonBodyMediaType(req as { headers: Record<string, unknown> })
  ) {
    res.status(415).json({
      code: "UNSUPPORTED_MEDIA_TYPE",
      error: "Unsupported Media Type: Content-Type must be JSON.",
    });
    return;
  }

  const signature = req.headers["x-razorpay-signature"] as string;
  const rawBodyBuf = (req as any).rawBody;
  const rawBody = Buffer.isBuffer(rawBodyBuf)
    ? rawBodyBuf.toString("utf8")
    : typeof rawBodyBuf === "string"
      ? rawBodyBuf
      : Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : typeof req.body === "string"
          ? req.body
          : null;

  // Fail-closed: without a configured webhook secret there is nothing to
  // verify against — deny instead of checking against a mock/empty secret.
  // (Mock-gateway bypass below is owned by Batch 1 S2 env lockdown.)
  if (!config.mock.paymentGateway && !config.razorpay.webhookSecret) {
    console.warn("[Razorpay Webhook] webhook secret missing — denying webhook (fail-closed)");
    res.status(401).json({ error: "Webhook verification unavailable" });
    return;
  }

  if (!config.mock.paymentGateway) {
    if (rawBody === null) {
      res.status(400).json({ error: "Missing raw webhook body", code: "MISSING_RAW_BODY" });
      return;
    }
    const isValid = verifyRazorpayWebhookSignature(
      rawBody,
      signature,
      config.razorpay.webhookSecret
    );
    if (!isValid) {
      // 401 (never 500): a forged signature is an auth failure, not a
      // retryable server error — Razorpay must not retry forged deliveries
      // into a 500 loop, and 500s page on-call for an attacker probe.
      console.warn("[Razorpay Webhook] Invalid signature received");
      res.status(401).json({ error: "Invalid webhook signature" });
      return;
    }
  }

  let rawPayload: unknown;
  try {
    rawPayload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString("utf8"))
      : typeof req.body === "string"
        ? JSON.parse(req.body)
        : req.body;
  } catch {
    res.status(400).json({ error: "Malformed webhook payload", code: "INVALID_JSON" });
    return;
  }
  const parsedPayload = razorpayWebhookEnvelopeSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    res.status(400).json({ error: "Invalid webhook payload", code: "INVALID_WEBHOOK_PAYLOAD" });
    return;
  }
  const payload = parsedPayload.data as any;
  const event = payload.event;
  // Fail-closed idempotency key: read official `x-razorpay-event-id` header
  // first, falling back to payload.id. A delivery without a valid event id is
  // rejected outright (fail-closed, no duplicate processing).
  const headerEvtId = req.headers["x-razorpay-event-id"];
  const eventId =
    typeof headerEvtId === "string" && headerEvtId.trim().length > 0
      ? headerEvtId.trim()
      : typeof payload.id === "string" && payload.id.length > 0
        ? payload.id
        : null;
  if (!eventId) {
    console.warn("[Razorpay Webhook] missing x-razorpay-event-id header and payload.id — rejecting (fail-closed, no order write)");
    res.status(401).json({ error: "Missing webhook event id" });
    return;
  }

  // Freshness rule: Razorpay stamps top-level `created_at` (Unix seconds).
  // Payloads without the stamp predate this check and stay accepted (the
  // idempotency claim below still dedups them).
  //
  // ORDERING (stress sweep 2026-10-24): the freshness check runs AFTER the
  // idempotency claim so a CRASHED delivery can be recovered by gateway
  // redelivery. Razorpay's retry cadence jumps past the 10–15 min takeover
  // band; a redelivery of a dead claim is by definition a recovery attempt,
  // and the claim doc — not the payload timestamp — is the replay defense.
  // Only a genuinely-NEW claim is subject to the freshness rule; a takeover
  // and a claim we deliberately HELD FOR RETRY are exempt (see the block below,
  // which answers 2xx for a bounded late delivery and parks anything absurdly
  // old instead of the old permanent 401 — C11 finding 3).
  const auditDocRef = db.collection("payment_audits").doc(safeEventDocId("aud_evt_", eventId));
  // Events we deliberately observe but do not action. Recording them on the
  // audit claim keeps an unhandled-but-known event visible instead of
  // completing its dedup key with no trace.
  let observedWithoutAction: string | null = null;
  // Complete the idempotency claim for branches that return early with a 200
  // (refund.failed, captured_unfulfillable). Without this the redelivery re-acquires the claim and
  // re-runs the release/announce side effects. Best-effort: a failed write
  // leaves the claim open for provider retry rather than failing settled money.
  const completeEventClaim = async (): Promise<void> => {
    try {
      await auditDocRef.set(
        { eventId, event, completedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
    } catch (err: any) {
      console.warn("[Razorpay Webhook] claim completion failed:", err?.message || err);
    }
  };
  const CLAIM_TTL_MS = 10 * 60 * 1000;
  // Tri-state lease: "new" (we claimed it — process), "done" (a prior
  // attempt completed — 200 ack), "inflight" (a prior attempt claimed
  // recently but never completed: crash or still working — 500 so Razorpay
  // retries. The old code 200-acked inflight claims, and a crash between
  // claim and completion silently dropped real money forever).
  const acquireClaim = async (): Promise<
    "new" | "takeover" | "done" | "inflight" | "retry_held" | "retry_inflight"
  > => {
    try {
      await auditDocRef.create({
        eventId,
        event,
        claimedAt: Date.now(),
        completedAt: null,
      });
      return "new";
    } catch {
      // Lost the race or a prior attempt claimed it — inspect the lease.
      try {
        const snap = await auditDocRef.get();
        const data = (snap.exists ? (snap.data() as any) : undefined) as any;
        if (data?.completedAt) return "done";
        const stampMsOf = (value: any): number =>
          typeof value?.toMillis === "function"
            ? value.toMillis()
            : typeof value === "number"
              ? value
              : 0;
        const claimedMs = stampMsOf(data?.claimedAt);
        // PROVENANCE: a claim we deliberately HELD FOR RETRY (gate pending,
        // refund failed) is not a crash and not a forgery. Its redelivery is
        // processed as a retry, with only the freshness rule relaxed.
        const heldForRetry =
          typeof data?.retryHeldAt === "number" && Number.isFinite(data.retryHeldAt);
        // Stale claim (previous attempt died >10 min ago): take over by
        // re-stamping a fresh numeric lease, then process. A takeover is a
        // RECOVERY attempt — it is exempt from the payload freshness reject
        // (the caller distinguishes "takeover" from "new").
        //
        // CAS takeover: the re-stamp runs inside a transaction that re-reads
        // the claim and only writes when BOTH lease stamps are still the
        // stale values observed above (`claimedAt`, and `retryClaimedAt` for
        // a held claim — together the lease's owner token; there is no
        // separate owner field). Two concurrent redeliveries that both
        // observed the same dead lease therefore cannot both take over: the
        // loser's transaction re-reads the winner's fresh stamp, sees the
        // mismatch, writes nothing, and answers "inflight" (→ 500, Razorpay
        // retries) instead of processing the event a second time. The old
        // read-then-set let both win, duplicating downstream side effects
        // (customer push / POS alert rows) even though money writes were
        // contained by their own transactions.
        if (Date.now() - claimedMs >= CLAIM_TTL_MS) {
          const observedRetryStampMs = stampMsOf(data?.retryClaimedAt);
          if (typeof (db as any)?.runTransaction !== "function") {
            throw new Error("claim takeover requires a transaction-capable datastore");
          }
          return await db.runTransaction(async (tx: any) => {
            const curSnap = await tx.get(auditDocRef);
            const cur = (curSnap.exists ? (curSnap.data() as any) : undefined) as any;
            if (cur?.completedAt) return "done" as const;
            const curHeldForRetry =
              typeof cur?.retryHeldAt === "number" && Number.isFinite(cur.retryHeldAt);
            const curClaimedMs = stampMsOf(cur?.claimedAt);
            const stillStale = Date.now() - curClaimedMs >= CLAIM_TTL_MS;
            if (
              curClaimedMs !== claimedMs ||
              stampMsOf(cur?.retryClaimedAt) !== observedRetryStampMs ||
              !stillStale
            ) {
              return (curHeldForRetry ? "retry_inflight" : "inflight") as
                | "retry_inflight"
                | "inflight";
            }
            const nowMs = Date.now();
            tx.set(
              auditDocRef,
              { claimedAt: nowMs, ...(curHeldForRetry ? { retryClaimedAt: nowMs } : {}) },
              { merge: true }
            );
            return (curHeldForRetry ? "retry_held" : "takeover") as "retry_held" | "takeover";
          });
        }
        return heldForRetry ? "retry_inflight" : "inflight";
      } catch (leaseErr) {
        // Lease unreadable: we cannot prove a prior attempt completed.
        // Fail LOUD (500 → Razorpay retries) — the old `return true`
        // 200-acked the delivery and silently dropped real money.
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Webhook idempotency lease unreadable for event ${eventId} — retry requested`,
        }).catch(() => undefined);
        throw leaseErr;
      }
    }
  };
  let claim: "new" | "takeover" | "done" | "inflight" | "retry_held" | "retry_inflight";
  try {
    claim = await acquireClaim();
  } catch (leaseErr: any) {
    console.warn(
      "[Razorpay Webhook] idempotency lease unavailable — 500 so Razorpay retries:",
      leaseErr?.message || leaseErr
    );
    res.status(500).json({ error: "Idempotency check unavailable" });
    return;
  }
  if (claim === "done") {
    res.status(200).json({ status: "already_processed" });
    return;
  }
  if (claim === "inflight" || claim === "retry_inflight") {
    res.status(500).json({ error: "Event is being processed — retry shortly" });
    return;
  }

  // PROVEN RETRY: this event was seen and deliberately held for retry. A live
  // claim handled above; here the lease has passed, so the retry proceeds.
  const provenRetry = claim === "retry_held";

  // Freshness rule (relocated: claim-first so dead claims stay recoverable —
  // see the ordering note above). It considers ONLY genuinely-new claims: a
  // takeover already owns a dead lease, and a claim we HELD FOR RETRY is proof
  // this server accepted the event, failed a retryable step, and asked for the
  // delivery again. The signature above was verified in full in every case, so
  // an attacker gains nothing by replaying our own held event.
  // C11 finding 3 (High) — a signature-verified late FIRST delivery is an
  // OPERATIONAL problem, not a forgery, and it must never be answered 401.
  //
  // The old code deleted the claim and answered 401 for any event older than
  // the window. Razorpay stamps `created_at` at event creation, so EVERY
  // redelivery is equally "stale": the next attempt was `new` again, was 401'd
  // again, and the event was permanently dead — while 401 is exactly the code
  // chosen so Razorpay does not retry. An ingress/deploy/Firestore outage
  // longer than 15 minutes therefore lost every capture and every refund
  // settlement created during it, and each of those failures counts toward the
  // 24 h webhook disable.
  //
  // Contract now:
  //   • within LATE_DELIVERY_BOUND_MS: process normally, and stamp
  //     `lateDeliveryAt` on the claim so the lateness is evidence, not silence;
  //   • beyond the bound: park visibly (`unmatched_payments`) and answer
  //     2xx, so the endpoint is never disabled by an event we simply cannot
  //     trust the age of. The claim is COMPLETED (not deleted) so the park is
  //     traceable and a later redelivery does not re-park. A FAILED park write
  //     is the exception: it answers 500 BEFORE the claim is completed, so
  //     Razorpay retries instead of the event vanishing behind a 200.
  // Auth never weakens: the HMAC above was already verified in full.
  const FRESHNESS_WINDOW_MS = 15 * 60 * 1000;
  /** Absolute bound for a late first delivery we will still act on: 30 days. */
  const LATE_DELIVERY_BOUND_MS = 30 * 24 * 60 * 60 * 1000;
  const createdAtSec = typeof payload.created_at === "number" ? payload.created_at : null;
  const eventAgeMs =
    createdAtSec !== null ? Date.now() - createdAtSec * 1000 : null;
  const lateFirstDelivery =
    claim === "new" && eventAgeMs !== null && eventAgeMs > FRESHNESS_WINDOW_MS;
  if (lateFirstDelivery && eventAgeMs !== null && eventAgeMs > LATE_DELIVERY_BOUND_MS) {
    const ageDays = Math.floor(eventAgeMs / (24 * 60 * 60 * 1000));
    console.warn("[Razorpay Webhook] late delivery beyond the absolute bound — parked", {
      eventId,
      event,
      ageDays,
    });
    try {
      await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
        {
          eventId,
          event,
          razorpayPaymentId:
            payload.payload?.payment?.entity?.id ??
            payload.payload?.refund?.entity?.payment_id ??
            "unknown",
          orderId: payload.payload?.payment?.entity?.notes?.orderId ?? null,
          refundId: payload.payload?.refund?.entity?.id ?? null,
          receivedAt: FieldValue.serverTimestamp(),
          status: "needs_review",
          reason: "late_delivery_beyond_bound",
          eventAgeDays: ageDays,
        },
        { merge: true }
      );
    } catch (parkErr: any) {
      // The park write is the ONLY durable record of this event: swallowing
      // its failure and completing the claim below answered 200 for an event
      // nobody parked, and Razorpay never retried it. Fail BEFORE the claim
      // is completed instead — 500 so Razorpay redelivers, and the redelivery
      // re-attempts the (idempotent, merge-set) park.
      console.error(
        "[Razorpay Webhook] late-delivery park write failed — 500 so Razorpay retries (claim left incomplete):",
        parkErr?.message || parkErr
      );
      res.status(500).json({ error: "Late-delivery park write failed — retry requested" });
      return;
    }
    try {
      // COMPLETE the claim, never delete it: the delivery was seen, signature
      // verified, and parked. Deleting it would make the next redelivery look
      // brand new and park a second time.
      await auditDocRef.set(
        {
          eventId,
          event,
          lateDeliveryAt: Date.now(),
          lateDeliveryParkedAt: Date.now(),
          lateDeliveryParkReason: "late_delivery_beyond_bound",
          completedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } catch (claimErr: any) {
      // Parked but not completed: acking 200 here would strand the claim
      // incomplete with no retry. 500 so the redelivery re-parks
      // idempotently and retries the completion.
      console.error(
        "[Razorpay Webhook] late-delivery claim completion failed — 500 so Razorpay retries:",
        claimErr?.message || claimErr
      );
      res.status(500).json({ error: "Late-delivery claim completion failed — retry requested" });
      return;
    }
    // 2xx: Razorpay must stop retrying an event we have parked, and a stream of
    // these must never disable the endpoint.
    res.status(200).json({ status: "parked_late_delivery" });
    return;
  }
  if (lateFirstDelivery) {
    console.warn("[Razorpay Webhook] late (but bounded) first delivery — processing", {
      eventId,
      event,
      ageMinutes: Math.floor((eventAgeMs as number) / 60_000),
    });
    try {
      await auditDocRef.set({ lateDeliveryAt: Date.now() }, { merge: true });
    } catch {
      // Evidence is best-effort; the event still processes.
    }
  }

  try {
    if (event === "payment.captured" || event === "order.paid") {
      // Shapes differ: payment.* nests payment.entity, order.paid nests
      // order.entity (which carries no payment id — correlate via notes).
      const paymentEntity =
        event === "order.paid"
          ? payload.payload?.order?.entity
          : payload.payload?.payment?.entity;
      const orderId = paymentEntity?.notes?.orderId;
      const branchId = paymentEntity?.notes?.branchId;
      // The event's own payment entity is authoritative. `order.paid` also
      // lists payments under order.entity, but that list can contain an earlier
      // FAILED attempt on a pay-fail → retry → pay order. Binding that id made
      // the real capture hit the foreignAttempt guard and every later refund
      // fail NO_CAPTURED_PAYMENT. Prefer the event payment, then a listed entry
      // that is actually captured; never bind a bare list entry blindly.
      const eventPaymentEntity = payload.payload?.payment?.entity;
      const eventPaymentId =
        typeof eventPaymentEntity?.id === "string" ? eventPaymentEntity.id : undefined;
      const listedPayments = Array.isArray(paymentEntity?.payments)
        ? paymentEntity.payments
        : [];
      const capturedListedPayment = listedPayments.find(
        (entry: any) =>
          entry &&
          typeof entry === "object" &&
          (entry.status === "captured" || entry.captured === true),
      );
      // A single listed id string is the canonical legacy shape and is safe to
      // use. A LIST of strings is ambiguous on a fail-retry-pay order; never
      // bind the first one blindly (that was the wrong-payment bug).
      const singleListedStringId =
        listedPayments.length === 1 && typeof listedPayments[0] === "string"
          ? listedPayments[0]
          : undefined;
      // A SINGLE object-shaped entry is also unambiguous — order.paid is the
      // only payment list on the order, so its id is the captured payment even
      // when the payload omitted a status field.
      const singleListedObjectId =
        listedPayments.length === 1 &&
        listedPayments[0] &&
        typeof listedPayments[0] === "object" &&
        typeof (listedPayments[0] as any).id === "string"
          ? String((listedPayments[0] as any).id)
          : undefined;
      const listedPaymentId =
        typeof capturedListedPayment?.id === "string"
          ? capturedListedPayment.id
          : typeof paymentEntity?.payment_id === "string"
          ? paymentEntity.payment_id
          : singleListedStringId ?? singleListedObjectId;
      const razorpayPaymentId =
        event === "order.paid"
          ? eventPaymentId || listedPaymentId
          : paymentEntity?.id;
      // order.paid identifies the GATEWAY order in paymentEntity.id — never
      // substitute it as the payment id. With no event payment and no
      // resolvable listed payment, park for review instead of confirming
      // against the gateway order id.
      const orderPaidWithoutPaymentId = event === "order.paid" && !razorpayPaymentId;

      if (orderId && !isSafeDocId(orderId)) {
        // Fail-closed id shape: crafted notes.orderId values (slashes,
        // empties, overlong) would throw or path-escape at doc() time and
        // 500-retry-storm real money. Park visibly, still 200.
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Webhook ${event} carries an unsafe order id — refusing ghost CONFIRM, parked for review`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
            amount: paymentEntity?.amount ? paymentEntity.amount / 100 : null,
            currency: paymentEntity?.currency || "INR",
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "unsafe_order_id",
          },
          { merge: true }
        );
      } else if (!orderId) {
        // Money captured, no order to attach it to (stripped notes, dashboard
        // payment, misconfigured create). The old code acked ok and dropped
        // it — customer shows unpaid, support has nothing to refund against.
        // Park it visibly for ops; still 200 (Razorpay must not retry money).
        const paymentId = razorpayPaymentId || paymentEntity?.id || "unknown";
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Unmatched captured payment ${paymentId} (${event}): no notes.orderId — manual review required`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: paymentId,
            amount: paymentEntity?.amount ? paymentEntity.amount / 100 : null,
            currency: paymentEntity?.currency || "INR",
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
          },
          { merge: true }
        );
      } else if (orderPaidWithoutPaymentId) {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Webhook order.paid for order ${orderId} carries no resolvable payment id — refusing to substitute the Razorpay order id as the payment id, parked for review`,
          orderId,
        }).catch(() => undefined);
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: "unknown",
            razorpayOrderId: typeof paymentEntity?.id === "string" ? paymentEntity.id : null,
            amount: paymentEntity?.amount ? paymentEntity.amount / 100 : null,
            currency: paymentEntity?.currency || "INR",
            claimedOrderId: orderId || null,
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "confirm_payment_id_unresolvable",
          },
          { merge: true }
        );
      }

      if (orderId && isSafeDocId(orderId) && !orderPaidWithoutPaymentId) {
        // Loop 4: bind BEFORE confirming. Fetch the order first: a typo'd or
        // deleted id must not be resurrected as a partial CONFIRMED doc by the
        // merge-set below, and an under-captured / wrong-order payment must
        // not confirm + fire KOT. Mismatches park visibly; still 200 (money
        // is real — Razorpay must not retry it, ops reconciles).
        const orderRef = db.collection("orders").doc(orderId);
        const orderSnap = await orderRef.get();
        const orderData = (orderSnap.exists ? orderSnap.data() : undefined) as any;
        // Server-stamped `pricing` (createPaymentOrder stamps it at intent
        // time, spec §1) is the primary binding; legacy orders that only
        // carry `totals` still bind instead of silently skipping.
        const storedTotal = Number(
          orderData?.pricing?.grandTotal ?? orderData?.totals?.grandTotal
        );
        let storedPaise =
          Number.isFinite(storedTotal) && storedTotal > 0 ? Math.round(storedTotal * 100) : null;
        const listedPaymentObjectForAmounts =
          capturedListedPayment ||
          (listedPayments.length === 1 &&
          listedPayments[0] &&
          typeof listedPayments[0] === "object"
            ? listedPayments[0]
            : undefined);
        const resolvedCapture = resolveWebhookCaptureAmounts({
          event,
          paymentEntity,
          eventPaymentEntity,
          listedPayment: listedPaymentObjectForAmounts,
        });
        const capturedPaise = resolvedCapture.capturedPaise;
        const amountPaidPaise = resolvedCapture.amountPaidPaise;
        const gatewayOrderAmountPaise = resolvedCapture.orderAmountPaise;
        const isPartialOrderPaid = resolvedCapture.isPartialOrderPaid;
        const captureGatewayCreatedAtMs = resolvedCapture.gatewayCreatedAtMs;
        // A later payment.captured for the SAME payment may correct a capture
        // an earlier order.paid overstated (order total / order creation time
        // written as capture truth). Same-payment + lower actual amount (or a
        // different payment created_at) is a correction, not a new mismatch.
        // NOTE: "correction" describes WHERE the number came from, never a pass
        // on the amount gate — the corrected amount still has to equal the
        // order's stored total below or the delivery parks
        // (`confirm_amount_correction_mismatch`), never CONFIRMs.
        const recordedPaymentIdOnOrder =
          orderData?.payment?.razorpayPaymentId ??
          orderData?.["payment.razorpayPaymentId"] ??
          null;
        const recordedCapturedPaiseOnOrder = recordedCapturedPaiseOf(orderData);
        const recordedGatewayCreatedAtMsOnOrder = firstFinitePaise(
          orderData?.payment?.gatewayCreatedAtMs,
          orderData?.["payment.gatewayCreatedAtMs"]
        );
        const isCaptureCorrection =
          event === "payment.captured" &&
          !!razorpayPaymentId &&
          recordedPaymentIdOnOrder === razorpayPaymentId &&
          capturedPaise !== null &&
          ((recordedCapturedPaiseOnOrder !== null &&
            capturedPaise < recordedCapturedPaiseOnOrder) ||
            (captureGatewayCreatedAtMs !== undefined &&
              recordedGatewayCreatedAtMsOnOrder !== null &&
              captureGatewayCreatedAtMs !== recordedGatewayCreatedAtMsOnOrder));

        // C03/B8 — an order doc with NO stored total must never be confirmed
        // blind (the old chain simply skipped the amount check and fell
        // through to CONFIRM). The one acceptable fallback is the
        // SERVER-written payment intent, and only when it is sound FOR THIS
        // ORDER:
        //   • order binding  — intent.orderId === the notes.orderId this
        //     signed delivery names (the intent is keyed by the gateway order
        //     id carried on the entity, so the lookup itself is already bound
        //     to this capture);
        //   • ownership binding — the intent's customer must not contradict
        //     the order's owner (customerId, else userId).
        // Anything less (no intent, wrong order, conflicting owner, unusable
        // amount) leaves the amount UNKNOWN: the chain below then parks
        // `confirm_amount_unknown` instead of guessing — never a client
        // amount, never a self-comparison against the captured value.
        let amountSource: "stored" | "intent" | "unknown" = storedPaise !== null ? "stored" : "unknown";
        if (storedPaise === null) {
          const gatewayOrderIdRaw =
            event === "order.paid" ? paymentEntity?.id : paymentEntity?.order_id;
          const gatewayOrderId =
            typeof gatewayOrderIdRaw === "string" && gatewayOrderIdRaw ? gatewayOrderIdRaw : "";
          let intentSound = false;
          if (gatewayOrderId && db && typeof db.collection === "function") {
            try {
              const { loadPaymentIntent } = await import("./razorpay.service");
              const intent = await loadPaymentIntent(gatewayOrderId);
              const rawPaise = Number(intent?.amountPaise);
              const orderBound =
                !!intent && typeof intent.orderId === "string" && intent.orderId === orderId;
              const intentOwner =
                typeof intent?.customerId === "string" ? intent.customerId : "";
              const orderOwner =
                typeof orderData?.customerId === "string" && orderData.customerId
                  ? orderData.customerId
                  : typeof orderData?.userId === "string" && orderData.userId
                    ? orderData.userId
                    : "";
              // A missing owner on either side proves no contradiction; a
              // present-on-both mismatch fails closed (park, never reconcile
              // here — that is an ops decision, not a webhook guess).
              const ownershipBound =
                !intentOwner || !orderOwner || intentOwner === orderOwner;
              if (
                orderBound &&
                ownershipBound &&
                Number.isSafeInteger(rawPaise) &&
                rawPaise > 0
              ) {
                storedPaise = rawPaise;
                amountSource = "intent";
                intentSound = true;
              }
              if (!intentSound) {
                console.warn(
                  `[Razorpay Webhook] ${event}: order ${orderId} has no stored total and no sound server intent (gateway order ${gatewayOrderId}) — amount stays unknown`
                );
              }
            } catch (err: any) {
              // Fail CLOSED: an unreadable intent leaves the amount unknown,
              // which parks below — never a blind confirm on an outage.
              console.warn(
                `[Razorpay Webhook] ${event}: payment-intent lookup failed for order ${orderId} — amount stays unknown:`,
                err?.message || err
              );
            }
          }
        }
        if (!orderSnap.exists) {
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Webhook ${event} names unknown order ${orderId} (payment ${razorpayPaymentId || "unknown"}) — refusing ghost CONFIRM, parked for review`,
            orderId,
            razorpayPaymentId: razorpayPaymentId || undefined,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
              amount: capturedPaise !== null ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "confirm_ghost_order",
            },
            { merge: true }
          );
        } else if (paymentEntity?.currency && paymentEntity.currency !== "INR") {
          // INR-only settlement: Route splits, refunds (`reverse_all`), and
          // every ledger on this order are paise-denominated. A non-INR
          // capture (or a tampered currency field) must never flip the order
          // to CONFIRMED or feed the split engine — park it for ops instead.
          // Mirrors verifyPayment's live CURRENCY_MISMATCH refusal; absent
          // currency stays accepted (legacy payloads — our orders.create
          // always stamps INR).
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Webhook ${event} currency mismatch for order ${orderId}: captured in ${paymentEntity.currency} — refusing CONFIRM, parked for review`,
            orderId,
            razorpayPaymentId: razorpayPaymentId || undefined,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
              amount: capturedPaise !== null ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || null,
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "confirm_currency_mismatch",
            },
            { merge: true }
          );
          await markOrderReconciliation(orderRef, {
            state: "payment_review",
            reason: "confirm_currency_mismatch",
            razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || null,
          });
        } else if (isPartialOrderPaid) {
          // order.paid amount_paid is below the gateway order amount: only a
          // partial payment moved, so confirming would record the order total
          // as a full capture. Park/flag for review; never CONFIRM.
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Webhook ${event} partial payment for order ${orderId}: amount_paid ${amountPaidPaise ?? capturedPaise} paise vs gateway order amount ${gatewayOrderAmountPaise} paise — refusing CONFIRM, parked for review`,
            orderId,
            razorpayPaymentId: razorpayPaymentId || undefined,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
              amount: capturedPaise !== null ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              expectedAmount: storedPaise !== null ? storedPaise / 100 : null,
              amountPaidPaise,
              orderAmountPaise: gatewayOrderAmountPaise,
              partialPayment: true,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "confirm_amount_mismatch",
            },
            { merge: true }
          );
          await markOrderReconciliation(orderRef, {
            state: "payment_review",
            reason: "confirm_amount_mismatch",
            razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || null,
          });
        } else if (
          storedPaise !== null &&
          capturedPaise !== null &&
          capturedPaise !== storedPaise
        ) {
          // A CORRECTION is not a licence to skip reconciliation. The same-payment
          // / lower-amount / different-created_at recognition above only says
          // "this delivery is telling us the REAL capture for a payment we
          // already recorded" — it says nothing about the capture matching what
          // the order is owed. Gating this branch on `!isCaptureCorrection` let
          // a corrected capture of ANY lower amount fall through to CONFIRM,
          // recording an underpaid order as paid and ringing the kitchen. A
          // correction therefore reconciles against the stored total exactly
          // like any other capture: equal amount confirms, anything else parks
          // with its own reason (never CONFIRM, never queue a KOT).
          const correctionReason = isCaptureCorrection
            ? "confirm_amount_correction_mismatch"
            : "confirm_amount_mismatch";
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: isCaptureCorrection
              ? `Webhook ${event} capture correction for order ${orderId}: corrected ${capturedPaise} paise does not match priced ${storedPaise} — refusing CONFIRM, parked for review`
              : `Webhook ${event} amount mismatch for order ${orderId}: captured ${capturedPaise} paise vs priced ${storedPaise} — refusing CONFIRM, parked for review`,
            orderId,
            razorpayPaymentId: razorpayPaymentId || undefined,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
              amount: capturedPaise / 100,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              expectedAmount: storedPaise / 100,
              ...(isCaptureCorrection ? { captureCorrection: true } : {}),
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: correctionReason,
            },
            { merge: true }
          );
          await markOrderReconciliation(orderRef, {
            state: "payment_review",
            reason: correctionReason,
            razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || null,
          });
        } else if (storedPaise === null) {
          // C03/B8 fail-closed park: the order doc carries no server-priced
          // total AND no sound server intent could supply one (fallback
          // above). Confirming anyway would validate the capture against
          // nothing - the blind confirm of a legacy doc this lane exists to
          // remove. The money is real, so the delivery still answers 200
          // (Razorpay must not retry captured money) and ops reconcile from
          // the park doc. No CONFIRM, no split, no coins, no KOT.
          //
          // A CORRECTION does not earn an exemption: the same-payment /
          // lower-amount recognition only says this delivery is the REAL
          // capture of a payment we already recorded. With no stored total
          // there is nothing to compare it against, so a correction parks
          // here exactly like any other capture.
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Webhook ${event} amount unknown for order ${orderId}: captured ${
              capturedPaise !== null ? `${capturedPaise} paise` : "an unstated amount"
            } but the order has no stored total and no sound server intent - refusing CONFIRM, parked for review`,
            orderId,
            razorpayPaymentId: razorpayPaymentId || undefined,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
              amount: capturedPaise !== null ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              amountSource,
              ...(isCaptureCorrection ? { captureCorrection: true } : {}),
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "confirm_amount_unknown",
            },
            { merge: true }
          );
          await markOrderReconciliation(orderRef, {
            state: "payment_review",
            reason: "confirm_amount_unknown",
            razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || null,
          });
        } else if (capturedPaise === null) {
          // The order HAS a server-priced total, but the signed capture event
          // carried no numeric amount. Confirming here would validate the
          // capture against nothing — the same blind confirm the stored-total
          // gate exists to stop, just approached from the other side. The
          // money may be real, so still answer 200 and park for a human.
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Webhook ${event} for order ${orderId} carried no numeric captured amount — refusing CONFIRM, parked for review`,
            orderId,
            razorpayPaymentId: razorpayPaymentId || undefined,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || "unknown",
              amount: null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              expectedAmount: storedPaise !== null ? storedPaise / 100 : null,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "confirm_amount_unstated",
            },
            { merge: true }
          );
          await markOrderReconciliation(orderRef, {
            state: "payment_review",
            reason: "confirm_amount_unstated",
            razorpayPaymentId: razorpayPaymentId || paymentEntity?.id || null,
          });
        } else {
        // P1-I stale-stock gate — the SAME first-capture gate the client verify
        // channel runs, and for the same reason: the webhook is the
        // authoritative confirm for payers who close the app, so a line the
        // kitchen 86'd between intent and capture was confirmed and pushed to
        // the KOT with no availability check at all. It runs BEFORE the confirm
        // transaction so a compensated (refunded) capture is never written
        // CONFIRMED and never rings the kitchen.
        //
        // The gateway order this capture belongs to: `order.paid` identifies the
        // order in `paymentEntity.id`, a captured payment carries it in
        // `order_id`. Resolved ONCE and shared with the coupon commit below, so
        // the two can never disagree about the generation they are settling.
        const gatewayOrderIdRaw =
          event === "order.paid" ? paymentEntity?.id : paymentEntity?.order_id;
        const captureGatewayOrderId =
          typeof gatewayOrderIdRaw === "string" && gatewayOrderIdRaw ? gatewayOrderIdRaw : null;
        const captureFulfillment = await guardCaptureFulfillment({
          orderRef,
          orderId,
          razorpayPaymentId: String(razorpayPaymentId || paymentEntity?.id || ""),
          razorpayOrderId: captureGatewayOrderId,
          orderData,
          capturedAmountPaise: capturedPaise,
        });
        if (captureFulfillment.outcome === "pending") {
          // A sibling channel owns the decision and its lease is live. Do NOT
          // confirm (that is the food-plus-refund race). Return a RETRYABLE
          // non-2xx so Razorpay redelivers; the claim is HELD (history kept) so
          // that a redelivery after the 15-minute freshness window is still a
          // recognised retry rather than a "stale forgery".
          await holdEventClaimForRetry(
            eventId,
            auditDocRef,
            provenRetry ? "capture_fulfillment_pending_again" : "capture_fulfillment_pending"
          );
          res.status(503).json({ error: "Fulfilment decision in progress — retry shortly" });
          return;
        }
        if (
          captureFulfillment.outcome === "refunded" ||
          captureFulfillment.outcome === "already_compensated"
        ) {
          // Money is back with the customer; the capture must not be confirmed
          // and must not be rung at the kitchen. 200: Razorpay must not retry
          // money that has already been returned. BOTH arms park the decision,
          // so a suppressed delivery is never a silent 200 with no record.
          //
          // W10-R6-F1 / duplicate-capture auto-refund: a FOREIGN second capture
          // (the order was compensated for a DIFFERENT payment) has its OWN
          // specific-payment refund outcome from `guardCaptureFulfillment`:
          //   processed → `auto_refunded` row with its refundId;
          //   pending/claiming → `refund_pending` row (initiated, NOT settled);
          //   manual_required/unknown → open `needs_review` manual-refund row.
          // In EVERY foreign case the order's coupon slot is left untouched:
          // refunding an extra charge is not a refund of the order's sale.
          const foreignCapture =
            captureFulfillment.outcome === "already_compensated" &&
            captureFulfillment.provenance === "foreign_capture";
          const foreignRefundState = foreignCapture
            ? captureFulfillment.foreignRefundState ?? "manual_required"
            : undefined;
          const foreignProcessed =
            foreignCapture &&
            (foreignRefundState === "processed" ||
              (captureFulfillment.refundProven === true && !captureFulfillment.foreignRefundState));
          const foreignInitiated =
            foreignCapture &&
            !foreignProcessed &&
            (foreignRefundState === "pending" || foreignRefundState === "claiming");
          const foreignRefundId = foreignCapture
            ? captureFulfillment.foreignRefundId || null
            : null;
          const refundProvenForThisCapture =
            !foreignCapture &&
            (captureFulfillment.outcome === "refunded" ||
              (captureFulfillment.outcome === "already_compensated" &&
                captureFulfillment.refundProven === true));
          const eventParkFields: Record<string, any> = foreignCapture
            ? foreignProcessed
              ? {
                  status: "auto_refunded",
                  reason: "second_capture_auto_refunded",
                  detail:
                    "Second capture on an already-compensated order was refunded in full automatically",
                  staffAction: null,
                  autoRefundState: "processed",
                  refundId: foreignRefundId,
                }
              : foreignInitiated
                ? {
                    status: "refund_pending",
                    reason: "second_capture_auto_refund_pending",
                    detail:
                      "Refund of second charge was initiated at the gateway — not settled yet",
                    staffAction: null,
                    autoRefundState: foreignRefundState,
                    refundId: foreignRefundId,
                  }
                : {
                    status: "needs_review",
                    reason: "second_capture_manual_refund",
                    detail:
                      "A second capture landed on an order already compensated for a different payment — parked for a manual refund",
                    staffAction: "refund_second_capture",
                  }
            : {
                status:
                  captureFulfillment.outcome === "refunded"
                    ? "auto_refunded"
                    : "suppressed_capture_gate",
                reason:
                  captureFulfillment.outcome === "refunded"
                    ? "capture_item_unavailable_refunded"
                    : "suppressed_capture_gate",
                ...(captureFulfillment.outcome === "refunded"
                  ? { refundId: captureFulfillment.refundId }
                  : {}),
              };
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: String(razorpayPaymentId || paymentEntity?.id || "unknown"),
              amount: typeof capturedPaise === "number" ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              ...eventParkFields,
            },
            { merge: true }
          );
          // Own-payment proven refunds release their coupon slot. A foreign
          // second capture NEVER does (`refundProvenForThisCapture` is false for
          // foreign): the slot belongs to the first capture's lifecycle.
          await settleCouponForTerminalCapture(
            orderId,
            orderData,
            String(razorpayPaymentId || paymentEntity?.id || "unknown"),
            refundProvenForThisCapture
          );
          // W9-R6-F1: the ops side of a sweep-escalated stuck decision must go
          // with the money. Total and fresh-read guarded: it retires the parked
          // case + `captureStall` only when the nested gate proves THIS
          // payment's refund landed (`refunded`); a pending/failed compensation
          // keeps its case for the human who owns the owed money.
          await settleCaptureOpsAfterChannelOutcome(
            orderId,
            String(razorpayPaymentId || paymentEntity?.id || ""),
            "compensated"
          );
          // Complete the idempotency claim BEFORE the 200: without it a
          // redelivery re-acquires the claim and re-runs the park/refund-gate
          // side effects instead of acking `already_processed`.
          await completeEventClaim();
          res.status(200).json({
            status: foreignCapture
              ? foreignProcessed
                ? "second_capture_refunded"
                : foreignInitiated
                  ? "second_capture_refund_initiated"
                  : "second_capture_refund_queued"
              : "captured_unfulfillable",
          });
          return;
        }
        if (captureFulfillment.outcome === "refund_failed") {
          // Captured money nobody can fulfil and the automatic refund failed.
          // This is NOT a settled outcome and NOT terminal: hold the claim for
          // an immediate retry (the same `unful_` identity replays the stored
          // receipt if the POST actually landed) and ask the provider to
          // redeliver. The scheduled recovery sweep is the path that does not
          // depend on that redelivery ever arriving.
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: String(razorpayPaymentId || paymentEntity?.id || "unknown"),
              amount: typeof capturedPaise === "number" ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "capture_item_unavailable_refund_failed",
              detail: captureFulfillment.detail,
            },
            { merge: true }
          );
          await holdEventClaimForRetry(eventId, auditDocRef, "refund_failed");
          res.status(500).json({ error: "Automatic refund failed — retry requested" });
          return;
        }
        if (captureFulfillment.outcome === "refund_pending") {
          // The gateway ACCEPTED the compensation refund but has not settled
          // it: the gate lane stays `refund_pending`, resumable by the sweep
          // when the refund settles or fails at the bank. NOT a confirmation
          // (food plus refund) and NOT a failure to retry hot — hold the
          // claim and answer retryable so a redelivery re-probes the lane.
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: String(razorpayPaymentId || paymentEntity?.id || "unknown"),
              amount: typeof capturedPaise === "number" ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "capture_item_unavailable_refund_pending",
              detail: captureFulfillment.detail,
              refundId: captureFulfillment.refundId || null,
            },
            { merge: true }
          );
          await holdEventClaimForRetry(eventId, auditDocRef, "refund_pending");
          res.status(503).json({ error: "Automatic refund pending at gateway — retry shortly" });
          return;
        }
        if (captureFulfillment.outcome === "refund_exhausted") {
          // The compensation retry budget is SPENT: automation must neither
          // retry the refund nor confirm the capture (the guard's own
          // contract; the recovery job's escalation lane owns the owed
          // money from here). This outcome used to fall through to the
          // confirmation transaction, where it was only stopped by the
          // in-transaction compensation lock — after which the
          // provider-capture repair stamped this unfulfillable capture
          // provider-CONFIRMED for settlement and, on a CANCELLED order,
          // the late-capture helper re-POSTed a refund past the exhausted
          // attempt budget. Park it terminally and complete the claim
          // instead: 200 so Razorpay stops redelivering an event no retry
          // can ever settle differently.
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: String(razorpayPaymentId || paymentEntity?.id || "unknown"),
              amount: typeof capturedPaise === "number" ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "capture_item_unavailable_refund_exhausted",
            },
            { merge: true }
          );
          await completeEventClaim();
          res.status(200).json({ status: "captured_unfulfillable" });
          return;
        }
        // COUPON COMMIT — DECIDED AFTER THE CONFIRMATION (see below). Running it
        // here, gated on `fulfillable` OR `already_confirmed`, burned the
        // customer's single-use coupon on a capture that was then auto-refunded:
        // `already_confirmed` is ALSO what the gate answers for a CANCELLED /
        // REFUNDED order, so a late capture on a terminal order committed the
        // coupon BEFORE the late-capture refund ran. A binding mismatch then threw
        // 409, aborting this delivery (500) before the money could go back. The
        // commit now follows the confirm transaction, whose fresh snapshot is the
        // only thing that can say whether the sale actually happened.

        // No Grill-Coins gate exists on this channel any more: redemption is
        // refused at intent creation (D31-D33), so a webhook-confirmed order can
        // never carry a coin discount to fund.

        // Atomic confirmation guard (R06): read the current order inside a
        // transaction before (re)writing CONFIRMED. A late/repeated delivery
        // (payment.captured vs order.paid, or a retried verify) must not
        // regress a later/terminal status nor overwrite payment truth already
        // recorded for a different captured payment.
        if (!db || typeof (db as any).runTransaction !== "function") {
          throw new Error("handleRazorpayWebhook requires a transactional datastore");
         }
        // B6/C12: the webhook is the AUTHORITATIVE confirm channel for payers who
        // close the app right after paying, so it must satisfy the SAME delivery
        // OTP invariant the client-verify path does. Before this, a
        // webhook-confirmed delivery order carried no `deliveryOtpHash` at all,
        // and verifyDeliveryOtp threw "No delivery OTP found" for exactly those
        // orders — handover was impossible. Shared implementation: eligible only
        // (delivery / legacy no-orderType), never overwrite an existing hash.
        const { mintDeliveryOtp } = await import("./razorpay.service");
         // F2: the gateway payment's own creation time decides the fee month.
        // For order.paid that is the event/listed payment's created_at, NOT
        // the order entity's created_at (resolved above; legacy fallback kept).
        const gatewayCreatedAtMs = captureGatewayCreatedAtMs;
         // ONLY the provider-confirmed capture instant is authoritative: the
         // signed event's top-level created_at (Razorpay docs
         // /my/webhooks/payments.mdx, "Payment Captured").
         const providerCapturedAt = providerCapturedAtMs(payload);
         const basePayload = {
          // No event type (including order.paid, which has no capture time)
          // may downgrade a capture already confirmed by payment.captured.
          ...(isProviderConfirmedCapture(orderData) || orderData?.settlementCaptureState === "confirmed_manual" ? {} : settlementCaptureStamp(providerCapturedAt)),
          paymentStatus: "completed",
          // CANONICAL nested payment map — the shape the refund.processed
          // branch can QUERY (`payment.razorpayPaymentId`). The dotted literals
          // below are top-level fields whose names merely contain dots; a
          // `where("payment.razorpayPaymentId", …)` never sees them, which is
          // why webhook-confirmed orders also parked their refunds unmatched.
          payment: {
            status: "completed",
            ...(razorpayPaymentId ? { razorpayPaymentId } : {}),
            ...(typeof capturedPaise === "number"
              ? { capturedAmountPaise: capturedPaise }
              : {}),
          },
          "payment.status": "completed",
          // F8: the stream marker survives a suppressed confirm.
          paymentChannel: "razorpay",
          // RECOVERY SCAN STATE: a terminal confirmation means this order is
          // done and must LEAVE the recovery sweep's `fulfillable` lane, so a
          // healthy backlog can never fill the bounded page and starve a later
          // crashed paid order. The nested record stays as the audit trail and
          // the compensation lock.
          captureFulfillmentState: "confirmed",
          ...(typeof gatewayCreatedAtMs === "number"
            ? { "payment.gatewayCreatedAtMs": gatewayCreatedAtMs }
            : {}),
          // order.paid carries no payment id — never write undefined.
          ...(razorpayPaymentId ? { "payment.razorpayPaymentId": razorpayPaymentId } : {}),
          // Live gateway truth in paise for the Route split over-transfer
          // guard and the retry worker's transfer-cap check.
          ...(typeof capturedPaise === "number"
            ? {
                "payment.capturedAmountPaise": capturedPaise,
                // M8 r4: the receipt may claim a capture only with this stamp,
                // written in the same confirm transaction as the amount.
                receiptEvidence: receiptEvidenceStamp("capture", capturedPaise),
              }
            : {}),
          // Canonical object form (see verifyPayment): both apps + triggers
          // accept it; bare-string writes break Delivery tracking.
          status: {
            code: "CONFIRMED",
            label: "Order confirmed",
            kind: "upcoming",
            terminal: false,
          },
          // B5: a successful confirmation RETIRES any earlier reconciliation
          // marker (see razorpay.service.ts) so a resolved park can never leave
          // a confirmed order still telling the payer not to pay again.
          reconciliation: null,
          updatedAt: FieldValue.serverTimestamp(),
        };
         let confirmWritten = false;         let suppressedReason = null;
         let otpMinted = false;
         const txOutcome = await (db as any).runTransaction(async (tx: any) => {
          const snap = await tx.get(orderRef);
          const fresh = (snap && snap.exists ? snap.data() : {}) || {};
          const statusCode =
            typeof fresh?.status === "string" ? fresh.status : fresh?.status?.code;
          const normalized = String(statusCode || "").toUpperCase();
          const recordedPaymentId =
            fresh?.payment?.razorpayPaymentId ?? fresh?.["payment.razorpayPaymentId"] ?? null;
          const foreignAttempt =
            !!recordedPaymentId && !!razorpayPaymentId && recordedPaymentId !== razorpayPaymentId;
          const laterState =
            WH_CONFIRMED_LATER.has(normalized) ||
            fresh?.status?.terminal === true ||
            fresh?.terminal === true;

          // COMPENSATION LOCK, enforced in the transaction that writes
          // CONFIRMED (mirror of the verify path). Checked BEFORE the
          // later-state guard because a compensated capture stamps payment
          // truth (so the order reads "paid") while its status is still PLACED.
          if (!captureGateAllowsConfirm(fresh, String(razorpayPaymentId || ""))) {
            suppressedReason = "suppressed_capture_gate";
            return {
              written: false,
              reason: suppressedReason,
              recordedPaymentId,
              fresh,
              gateState: fresh?.captureFulfillment?.state ?? null,
            };
          }

          // Overstated-capture correction: a later payment.captured for the
          // SAME payment whose actual amount / payment created_at differs
          // from what an earlier order.paid recorded must be allowed to fix
          // capture truth even when the lifecycle has moved past CONFIRMED.
          // Correction-only: status, POS queue and claim ownership are
          // preserved; only captured amount + gatewayCreatedAtMs are rewritten.
          const freshRecordedCapturedPaise = recordedCapturedPaiseOf(fresh);
          const freshRecordedGatewayCreatedAtMs = firstFinitePaise(
            fresh?.payment?.gatewayCreatedAtMs,
            fresh?.["payment.gatewayCreatedAtMs"]
          );
          const freshNeedsCaptureCorrection =
            event === "payment.captured" &&
            !!razorpayPaymentId &&
            recordedPaymentId === razorpayPaymentId &&
            capturedPaise !== null &&
            ((freshRecordedCapturedPaise !== null &&
              capturedPaise < freshRecordedCapturedPaise) ||
              (gatewayCreatedAtMs !== undefined &&
                freshRecordedGatewayCreatedAtMs !== null &&
                gatewayCreatedAtMs !== freshRecordedGatewayCreatedAtMs));
          // Firestore rejects a transaction read after any write, so the
          // claim must be READ before tx.set(orderRef) below; only the claim
          // WRITE is queued afterwards. Reading inside the apply step (after
          // the order write) made every correction delivery 500 forever.
          const readCaptureClaimForCorrection = async () => {
            if (!razorpayPaymentId) return undefined;
            const claimRef = db.collection("payment_captures").doc(razorpayPaymentId);
            const claimSnap = await tx.get(claimRef);
            return claimSnap && claimSnap.exists ? claimSnap.data() : undefined;
          };
          const applyCaptureClaimCorrection = (claimData: any) => {
            if (!razorpayPaymentId) return;
            if (claimData && claimData.orderId === orderId) {
              const claimRef = db.collection("payment_captures").doc(razorpayPaymentId);
              tx.set(claimRef, { amountPaise: capturedPaise }, { merge: true });
            }
          };
          if (freshNeedsCaptureCorrection && laterState && !foreignAttempt) {
            const claimDataBeforeOrderWrite = await readCaptureClaimForCorrection();
            tx.set(
              orderRef,
              {
                payment: {
                  ...(fresh?.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment)
                    ? fresh.payment
                    : {}),
                  ...(razorpayPaymentId ? { razorpayPaymentId } : {}),
                  capturedAmountPaise: capturedPaise,
                  ...(typeof gatewayCreatedAtMs === "number" ? { gatewayCreatedAtMs } : {}),
                },
                "payment.capturedAmountPaise": capturedPaise,
                ...(typeof gatewayCreatedAtMs === "number"
                  ? { "payment.gatewayCreatedAtMs": gatewayCreatedAtMs }
                  : {}),
                receiptEvidence: receiptEvidenceStamp("capture", capturedPaise as number),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            applyCaptureClaimCorrection(claimDataBeforeOrderWrite);
            suppressedReason = "suppressed_later_state";
            return {
              written: false,
              reason: suppressedReason,
              correctedCapture: true,
              recordedPaymentId,
              fresh,
            };
          }

          // Preserve a later/terminal status and an already-captured foreign
          // payment instead of regressing the order under a racing confirmation.
          if (laterState || foreignAttempt) {
            suppressedReason = foreignAttempt ? "suppressed_foreign_capture" : "suppressed_later_state";
            return { written: false, reason: suppressedReason, recordedPaymentId, fresh };
          }
          // T3.2 — ATOMIC CAPTURED-PAYMENT CLAIM (gateway-order binding):
          // one captured payment may confirm at most ONE internal order. The
          // per-order foreign-recording guard above cannot see another
          // order's doc; this shared ownership record can. A capture already
          // owned by a DIFFERENT order is suppressed here — before the
          // CONFIRMED write, the OTP mint, the split, the coins and the KOT.
          if (razorpayPaymentId) {
            const captureClaim = await claimCapturedPaymentInTx(tx, db, {
              razorpayPaymentId,
              orderId,
              razorpayOrderId: captureGatewayOrderId,
              amountPaise: typeof capturedPaise === "number" ? capturedPaise : null,
              eventId,
            });
            if (captureClaim.kind === "reused_by_other_order") {
              suppressedReason = "suppressed_reused_capture";
              return {
                written: false,
                reason: suppressedReason,
                recordedPaymentId,
                recordedCaptureOrderId: captureClaim.recordedOrderId,
                fresh,
              };
            }
            if (captureClaim.kind === "owned_by_order" && freshNeedsCaptureCorrection) {
              // Still before any write in this branch (owned_by_order writes
              // nothing), so the read is legal here too.
              applyCaptureClaimCorrection(await readCaptureClaimForCorrection());
            }
          }
          // Same transaction as CONFIRMED: mint the delivery OTP hash when the
          // order is eligible and has none. An existing hash is left untouched,
          // so a redelivery (payment.captured vs order.paid) or a verify that
          // already confirmed is idempotent rather than re-minting.
          const mintedOtp = mintDeliveryOtp(fresh, orderRef.id);
          // Keep BOTH storage shapes in lockstep. The app's finalizePaidOrder
          // reads the nested payment object (status + payment id + captured
          // amount); writing only the literal dotted keys leaves it seeing
          // `payment.status: pending` and refuses to finalize a paid order.
          const settledPayment = {
            ...(fresh?.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment)
              ? fresh.payment
              : {}),
            status: "completed",
            ...(razorpayPaymentId
              ? { razorpayPaymentId, transactionId: razorpayPaymentId }
              : {}),
            ...(captureGatewayOrderId ? { razorpayOrderId: captureGatewayOrderId } : {}),
            ...(typeof capturedPaise === "number"
              ? { capturedAmountPaise: capturedPaise }
              : {}),
            ...(typeof gatewayCreatedAtMs === "number" ? { gatewayCreatedAtMs } : {}),
            verifiedAt: FieldValue.serverTimestamp(),
          };
          tx.set(
            orderRef,
            {
              ...basePayload,
              payment: settledPayment,
              // F5a: the retired per-order Route lane writes nothing here — a
              // fresh order gets no settlement stamp and an existing lane is
              // never rewritten by a confirmation.
              ...webhookConfirmSettlementFields(fresh),
              // C11: the POS sync is QUEUED here, never awaited in the request.
              ...webhookConfirmPosSyncFields(fresh),
              ...(mintedOtp ? {
                deliveryOtpHash: mintedOtp.deliveryOtpHash,
                deliveryOtpVersion: mintedOtp.deliveryOtpVersion,
              } : {}),
              // No event type (including order.paid) may downgrade a
              // provider-confirmed capture seen in this transaction.
              ...(isProviderConfirmedCapture(fresh)
                ? {
                    settlementEffectiveAtMs: fresh.settlementEffectiveAtMs,
                    settlementCaptureState: "confirmed",
                    settlementCaptureUnresolved: false,
                  }
                : fresh?.settlementCaptureState === "confirmed_manual"
                ? {
                    settlementEffectiveAtMs: fresh.settlementEffectiveAtMs,
                    settlementCaptureState: "confirmed_manual",
                    settlementCaptureUnresolved: false,
                  }
                : {}),
            },
            { merge: true }
          );
          return { written: true, reason: null, recordedPaymentId, fresh, otpMinted: !!mintedOtp };
         });
         // A signed payment.captured is terminal even when verify/recovery
         // already confirmed the order (written:false). Resolve inside its own
         // transaction with a fresh read so no later writer can downgrade it.
         //
         // TOTAL: the capture is already decided by the transaction above and the
         // refund/settlement branch below has NOT run yet, so a repair outage (or
         // a lost alert transport) must never reject this delivery. A 500 here
         // asks the provider to retry money that is already settled AND skips the
         // late-capture refund on the same delivery. The follow-up alert lane
         // re-reads this case on its own schedule.
         if (providerCapturedAt && razorpayPaymentId && txOutcome?.reason !== "suppressed_reused_capture") {
           try {
             const alert = await db.runTransaction(async tx =>
               repairSettlementCaptureInTx(tx, await tx.get(orderRef), razorpayPaymentId, providerCapturedAt)
             );
             if (alert) await deliverCaptureRecoveryAlert(orderId, alert);
           } catch (err: any) {
             await captureErrorSnapshot({
               source: "payments",
               severity: "high",
               message: `Settlement capture repair failed for order ${orderId} (payment ${razorpayPaymentId}) after the confirmation — delivery continues so the refund path can run`,
               orderId,
               razorpayPaymentId,
               errorStack: err?.stack,
             }).catch(() => undefined);
           }
         }
         confirmWritten = !!txOutcome?.written;
         suppressedReason = txOutcome?.reason ?? suppressedReason;
         otpMinted = !!txOutcome?.otpMinted;
         const freshOrder = txOutcome?.fresh || orderData;

        // COUPON COMMIT — only for a capture whose sale ACTUALLY happened.
        //
        // The decision is made on the CONFIRM transaction's fresh snapshot, so it
        // cannot disagree with the status that was just written or preserved:
        //   • confirmed here            → the sale happened: commit;
        //   • suppressed, but the fresh lifecycle is CONFIRMED-or-later and NOT
        //     terminal → the sale happened earlier (a redelivery, including the
        //     crash-after-CONFIRMED-before-commit case): commit, idempotently;
        //   • anything else (a terminal order, the compensation lock, a foreign
        //     or reused capture) → NO commit. A terminal order's slot is settled
        //     by `settleCouponOnTerminalRefund` in the suppressed branch below,
        //     which is what gives the coupon back instead of burning it.
        // The commit is TOTAL (flag-never-fail-payment): a coupon contradiction
        // records a `coupon_conflicts` row and can never turn this delivery into
        // a 500 that blocks the refund behind it.
        const couponIntentId =
          typeof freshOrder?.couponIntentId === "string"
            ? freshOrder.couponIntentId
            : typeof orderData?.couponIntentId === "string"
              ? orderData.couponIntentId
              : "";
        if (
          couponIntentId &&
          (confirmWritten ||
            (suppressedReason === "suppressed_later_state" &&
              isOrderLifecycleConfirmedOrLater(freshOrder) &&
              !isTerminalOrderStatus(freshOrder)))
        ) {
          // TOTAL, like every other coupon call site on this path. `await
          // import()` can itself reject (a cold module graph / bundling fault) and
          // the wrapper is only total for the commit it performs — either way a
          // coupon fault must not turn this delivery into a 500 that skips the
          // refund below. It is recorded, never swallowed.
          try {
            const { commitCouponForFulfilledCapture } = await import("../coupons/couponAuthority");
            await commitCouponForFulfilledCapture(orderId, captureGatewayOrderId);
          } catch (err: any) {
            await captureErrorSnapshot({
              source: "payments",
              severity: "high",
              message: `Coupon commit failed for order ${orderId} (payment ${razorpayPaymentId || "unknown"}) after the confirmation — delivery continues; usage may be unsettled`,
              orderId,
              razorpayPaymentId: razorpayPaymentId || undefined,
              errorStack: err?.stack,
            }).catch(() => undefined);
          }
        }

        // No branch push here: onOrderCreatedNotificationTrigger already sent
        // the KOT alert when the order doc was created. The old code sent a
        // SECOND push per paid order (this one with a mojibake title) —
        // double chimes for every online payment. (branchId from notes is
        // intentionally unused from here on.)

        // BOTH approved designs hold here:
        // - fr-checkout commits the coupon redemption ABOVE (after the confirm
        //   transaction, on its fresh snapshot) with the resolved gateway order
        //   id and conflict recording. No second, best-effort
        //   `commitCouponRedemption(orderId)` is added here: that would re-open
        //   the decline/replay hole fr-checkout closed.
        // - fr-settlement retired per-order Razorpay Route entirely; payout is
        //   the month-end statement. Provider capture time is stamped in
        //   `basePayload` and refunds are handled below.
        // W9-R6-F1: stand the OPS surface down for a capture this delivery just
        // settled. A stuck-decision sweep may already have parked a
        // `needs_review` ops case with a live "neither confirmed nor refunded"
        // page and a `captureStall` counter on this order; the gate is terminal
        // now, so no sweep will ever re-read it.
        //
        //  - `confirmWritten`          — this delivery is the confirmation;
        //  - already-confirmed sale    — the confirmation was written by another
        //    channel (verify, or an earlier delivery) and this redelivery is the
        //    last writer for the row: if that channel crashed between CONFIRMED
        //    and its own stand-down, this is the only path left that can stop the
        //    case paging about a finished order.
        // Total and fresh-read guarded: it can never un-confirm this delivery.
        const saleConfirmedByOtherChannel =
          !confirmWritten &&
          suppressedReason === "suppressed_later_state" &&
          isOrderLifecycleConfirmedOrLater(freshOrder) &&
          !isTerminalOrderStatus(freshOrder);
        if (razorpayPaymentId && (confirmWritten || saleConfirmedByOtherChannel)) {
          await settleCaptureOpsAfterChannelOutcome(orderId, razorpayPaymentId, "confirmed");
        }

        if (confirmWritten) {
          // Confirm-time side effects are owned by the coupon commit above and
          // the settlement writer inside the transaction; no Route call here.

        // Grill-Coins capture for this channel already ran BEFORE the confirm
        // (see the P1-H funding gate above), so nothing is left to debit here —
        // the deterministic ledger id makes a verify-channel debit converge.

        // NO POS CALL IN THIS REQUEST (C11 finding 1, Critical). The confirm
        // transaction above queued the sync (`petpoojaStatus` /
        // `petpoojaSyncStatus: "pending_retry"`, see webhookConfirmPosSyncFields)
        // and the existing `retryPetpoojaOrders` worker performs the push with
        // its own lease, backoff and dead-letter lane.
        //
        // The old code awaited `pushOrderToPetpooja` here. Its POST carries a
        // 15 s abort, so any slow outlet held this response far past Razorpay's
        // 5 s budget; the delivery counted as a failure, the retry hit
        // `500 Event is being processed`, and 24 h of that DISABLES the webhook —
        // which silently stops confirming every payer who closed the app.
        //
        // Duplicate KOTs are still impossible: `pushOrderToPetpooja` dedupes on
        // `petpoojaOrderId` / `petpoojaAcceptedNoId` (the acceptance marker is
        // written only by a real push), and the worker's pending_retry lease
        // serialises overlapping ticks. `payment.captured` + `order.paid` for
        // one payment therefore ring the kitchen once, in any arrival order.
        // Customer confirmation is pushed by the order-created trigger, not here.
        } else {
          // P1-C layer 2 — a capture that lands on an order already CANCELLED
          // (Razorpay cannot close an order, so the window is unavoidable).
          // Parking it left the customer charged for food that will not be
          // cooked. Every such capture is handed to the ONE shared late-capture
          // path, which STAMPS the captured payment on the order first and then
          // decides: full automatic refund where the capability rule allows it,
          // otherwise a PENDING row in the staff Refunds console. The old gate
          // (`eligible &&`) skipped the helper entirely for a staff/POS
          // cancellation, so the capture was never stamped and no review row was
          // queued — while the verify route already called it for ANY CANCELLED
          // order.
          //
          // The eligibility test reads the TRANSACTION-FRESH snapshot via the
          // SAME rule the verify route uses (`planLateCaptureRefund`). The
          // pre-transaction `orderData` is stale by design here: the sweep can
          // cancel between that read and this confirmation (that is exactly the
          // race being handled), so deciding on it silently missed the
          // cancellation and acked with neither confirmation nor refund.
          const { planLateCaptureRefund, refundLateCaptureOnCancelledOrder } = await import(
            "./lateCaptureRefund"
          );
          const lateCapturePlan = planLateCaptureRefund(freshOrder);
          const isCancelledOrder = isCancelledOrderStatusCode(orderStatusCode(freshOrder));
          const lateCaptureCapture = isCancelledOrder && !!razorpayPaymentId;
          let lateCaptureRefunded = false;
          let lateCaptureRefundId: string | null = null;
          if (lateCaptureCapture) {
            const refundOutcome = await refundLateCaptureOnCancelledOrder({
              orderId,
              razorpayPaymentId: String(razorpayPaymentId),
              razorpayOrderId: captureGatewayOrderId,
              capturedAmountPaise: typeof capturedPaise === "number" ? capturedPaise : null,
              source: "webhook_capture_after_cancellation",
            });
            lateCaptureRefunded = refundOutcome.refunded === true;
            lateCaptureRefundId = refundOutcome.refunded ? refundOutcome.refundId : null;
          }
          // Benign duplicate: the second channel delivery (order.paid after
          // payment.captured, or vice versa) for the SAME payment on an order
          // already confirmed-or-later and not terminally ended. The money is
          // already recorded on the order — parking it as needs_review would
          // flood ops with a false unmatched-payment row per duplicate.
          const benignSuppressedDuplicate =
            txOutcome?.correctedCapture === true ||
            (suppressedReason === "suppressed_later_state" &&
            !isCancelledOrder &&
            isOrderLifecycleConfirmedOrLater(freshOrder) &&
            !isTerminalOrderStatus(freshOrder) &&
            freshOrder?.status?.terminal !== true &&
            freshOrder?.terminal !== true &&
            (!razorpayPaymentId ||
              txOutcome?.recordedPaymentId === razorpayPaymentId));
          if (!benignSuppressedDuplicate) {
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: String(razorpayPaymentId || paymentEntity?.id || "unknown"),
              amount: typeof capturedPaise === "number" ? capturedPaise / 100 : null,
              currency: paymentEntity?.currency || "INR",
              claimedOrderId: orderId,
              receivedAt: FieldValue.serverTimestamp(),
              // Only a CONFIRMED refund may claim `auto_refunded`; an eligible
              // capture whose refund failed is still a human's problem.
              status: lateCaptureRefunded ? "auto_refunded" : "needs_review",
              reason: lateCaptureRefunded
                ? "capture_after_cancellation_refunded"
                : !isCancelledOrder
                  ? // Not a cancellation: name the guard that suppressed the
                    // confirmation (foreign capture, later state, ...).
                    suppressedReason || "suppressed_confirmation"
                  : lateCapturePlan.eligible
                    ? "capture_refund_failed"
                    : // A cancellation this automation may not refund (staff/
                      // POS, kitchen-accepted ticket, unproven acceptance): the
                      // capture is stamped and queued for staff; the reason
                      // names the real guard.
                      `late_capture_${lateCapturePlan.reason}`,
              ...(lateCaptureRefunded ? { autoRefundId: lateCaptureRefundId } : {}),
              recordedPaymentId: txOutcome?.recordedPaymentId ?? null,
            },
            { merge: true }
          );
          }
          // TERMINAL REFUND: the order will never be cooked (CANCELLED) or was
          // already refunded. Settle the coupon slot here — the capture path's
          // commit above is skipped for every suppressed confirmation, and
          // `releaseCouponRedemption` refuses a gateway-bound slot, so without
          // this the slot stays `reserved` (counting against the cap) until the
          // expiry worker, which never frees a slot the gateway may capture.
          const freshStatus = orderStatusCode(freshOrder);
          if (isCancelledOrderStatusCode(freshStatus) || freshStatus === "REFUNDED") {
            // NOT status alone: CANCELLED settles only when the late-capture
            // helper proved `refunded:true`; a pending/failed/ineligible
            // (staff-queued) refund keeps the slot reserved. REFUNDED is the
            // already-settled guard and stays proven.
            await settleCouponForTerminalCapture(
              orderId,
              freshOrder,
              String(razorpayPaymentId || paymentEntity?.id || "unknown"),
              lateCaptureRefunded || freshStatus === "REFUNDED"
            );
          }
        }
        } // end Loop-4 bound-CONFIRM else (ghost/mismatch parked above)
      }
    } else if (event === "payment.failed") {
      const paymentEntity = payload.payload?.payment?.entity;
      const orderId = paymentEntity?.notes?.orderId;
      const failedPaymentId = typeof paymentEntity?.id === "string" ? paymentEntity.id : null;
      const parkFailed = async (reason: string) => {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Webhook payment.failed for order ${String(orderId)} — ${reason}, parked for review`,
          razorpayPaymentId: failedPaymentId || undefined,
        }).catch(() => undefined);
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: failedPaymentId || "unknown",
            amount: typeof paymentEntity?.amount === "number" ? paymentEntity.amount / 100 : null,
            currency: paymentEntity?.currency || "INR",
            claimedOrderId: typeof orderId === "string" ? orderId : null,
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason,
          },
          { merge: true }
        );
      };

      if (orderId && !isSafeDocId(orderId)) {
        // Crafted notes.orderId (slash, empty, overlong) would throw or
        // path-escape at doc() time and 500-retry-storm the endpoint. Park
        // visibly; still 200.
        await parkFailed("unsafe_order_id");
      } else if (!orderId) {
        // A failure entity with no notes.orderId (dashboard-initiated, or a
        // stripped payload) used to be 200-acked and DROPPED: no park row, no
        // snapshot, nothing on the ops surface. Park it like the unsafe case.
        await parkFailed("missing_order_id");
      } else if (orderId) {
        const orderRef = db.collection("orders").doc(orderId);
        // Transaction (stress sweep 2026-10-24): the confirm path reads and
        // writes money status in ONE transaction, but the failed path read
        // preT-then-wrote plain — a capture landing in the read→write window
        // was silently overwritten by a stale `failed`. The guards below now
        // evaluate against the TRANSACTIONAL snapshot, mirroring the confirm
        // path ("must not regress a later/terminal status").
        const txnOutcome = await (async () => {
          const snap = await db.runTransaction(async (tx) => {
            const fresh = await tx.get(orderRef);
            const orderData = (fresh.exists ? fresh.data() : undefined) as any;
            if (!fresh.exists || !orderData) {
              return { outcome: "unknown" as const, orderData: undefined as any };
            }
            const paidStatus = (value: unknown): boolean => {
              const status = String(value ?? "").trim().toLowerCase();
              return status === "completed" || status === "captured" || status === "paid";
            };
            // Monotonic guard covers the full captured/paid family: legacy
            // orders may record capture only as a nested/dotted payment.status,
            // a positive captured amount, or the top-level paymentStatus. The
            // bare top-level status is included only for this no-downgrade
            // check (never as kitchen admission proof).
            const alreadyPaid =
              paidStatus(orderData.paymentStatus) ||
              paidStatus(orderData?.payment?.status) ||
              paidStatus(orderData?.["payment.status"]) ||
              hasCapturedPayment(orderData);
            const recordedPaymentId =
              orderData.payment?.razorpayPaymentId ??
              orderData["payment.razorpayPaymentId"] ??
              null;
            // C11 hold lane: an authorized-but-uncaptured payment is recorded
            // as `awaiting_capture` with NO `payment.razorpayPaymentId`. A
            // failure event for a DIFFERENT (older) attempt must not fail the
            // order: that write overwrites `paymentStatus` away from
            // `awaiting_capture`, and the sweep only scans that status, so the
            // live authorization would never be re-read, paged or released -
            // while checkout accepts `failed` and mints a second payable order.
            const awaitingPaymentId =
              orderData.awaitingCapturePaymentId ??
              orderData?.payment?.awaitingCapturePaymentId ??
              null;
            // Monotonic status guard: a PAID order is never flipped back to
            // failed by a late or replayed failure, and attempt A's failure
            // never fails an order that already carries captured payment B
            // (the pay-fail-retry-pay flow lands in exactly that ordering).
            // A held capture binds the same way: only a failure naming THAT
            // payment may settle it.
            const foreignAttempt =
              !!failedPaymentId &&
              ((!!recordedPaymentId && recordedPaymentId !== failedPaymentId) ||
                (!!awaitingPaymentId && awaitingPaymentId !== failedPaymentId));
            if (alreadyPaid || foreignAttempt) {
              console.warn(
                `[Razorpay Webhook] ignored payment.failed for order ${orderId} — ` +
                  `${alreadyPaid ? "order is already paid" : "failure belongs to a different payment attempt"}`
              );
              return { outcome: "ignored" as const, orderData };
            }
            tx.set(
              orderRef,
              {
                paymentStatus: "failed",
                "payment.status": "failed",
                // Keep the nested object the apps read in sync with the
                // literal dotted compatibility fields. A stale nested
                // `pending` makes the payer's order look un-settled.
                payment: {
                  ...(orderData?.payment &&
                  typeof orderData.payment === "object" &&
                  !Array.isArray(orderData.payment)
                    ? orderData.payment
                    : {}),
                  status: "failed",
                  ...(failedPaymentId
                    ? { lastFailedPaymentId: failedPaymentId }
                    : {}),
                  failedAt: FieldValue.serverTimestamp(),
                },
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return { outcome: "failed" as const, orderData };
          });
          return snap;
        })();

        if (txnOutcome.outcome === "unknown") {
          // Never resurrect a ghost order doc with a merged "failed" write
          // (the mirror image of the confirm-path ghost guard).
          await parkFailed("failed_unknown_order");
        } else if (txnOutcome.outcome === "failed") {
          const orderData = txnOutcome.orderData;
          // M2: a decline is NOT a terminal resolution of the intent. Razorpay
          // leaves the same gateway order payable, so the coupon slot it priced
          // must stay HELD — releasing here let a competing checkout take the
          // last slot and left the successful retry with an uncommittable
          // discount. The slot is released only when the intent is truly done
          // (cancelled order / expired intent), never on a single failed attempt.
          // B5 interaction: if this order still carries a reconciliation
          // marker, an earlier capture was parked and its money may genuinely
          // have moved. The gateway's word about THIS attempt stands (the
          // order flips to failed) and the marker is NOT silently cleared —
          // but a human must see the contradiction instead of one signal
          // quietly outranking the other.
          if (orderData?.reconciliation?.state === "payment_review") {
            await captureErrorSnapshot({
              source: "payments",
              severity: "high",
              message: `Order ${orderId} flipped to failed while a reconciliation marker is still present — an earlier capture on this order may have moved money; review both signals`,
            }).catch(() => undefined);
          }
          // The customer otherwise stares at a spinner: tell them plainly.
          // (Status code is untouched, so no status trigger fires — push here.)
          // Classified `orderUpdates` for the order owner, dispatched after the
          // money transaction committed. Copy carries no order id, name, or
          // amount; `targetId` is the inbox pointer, not tray copy.
          try {
            const recipientUid = orderData?.customerId || orderData?.userId;
            if (recipientUid) {
              const notice = await dispatchCustomerAccountNotification({
                purpose: "orderUpdates",
                recipientUid,
                targetId: orderId,
                type: "payment_failed",
                title: "Payment failed",
                body: paymentFailedNotificationBody(orderData),
              });
              if (notice?.outcome === "failed") {
                // The money outcome is recorded; the customer was not told. The
                // inbox row (when it landed) is a fallback, not a delivery.
                await captureErrorSnapshot({
                  source: "payments",
                  severity: "medium",
                  message: `payment_failed notice for order ${orderId} reached zero devices — the decline is recorded but the customer was never told`,
                  orderId,
                  customerId: recipientUid,
                }).catch(() => undefined);
              }
            }
          } catch {
            // Non-blocking: a push failure never affects the money outcome.
          }
        }
      }
    } else if (event === "payment.authorized") {
      // Delayed capture: the money is only HELD, not captured. Our checkout
      // relies on auto-capture (`payment.captured` / `order.paid`), so this is
      // never actioned here — but it must not vanish: record it on the audit
      // claim so ops can see an authorization that never captured.
      observedWithoutAction = "payment_authorized_not_captured";
    } else if (event === "refund.created") {
      // Dashboard-initiated refunds surface as `refund.created` before
      // `refund.processed`. We reconcile money on `processed`; a `created`
      // event we cannot tie to an order needs a human look, so park it as an
      // unmatched record instead of silently completing the dedup key.
      const refundEntity = payload.payload?.refund?.entity;
      const refundId = typeof refundEntity?.id === "string" ? refundEntity.id : "";
      const paymentId = typeof refundEntity?.payment_id === "string" ? refundEntity.payment_id : "";
      observedWithoutAction = "refund_created_awaiting_processed";
      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Razorpay refund.created observed (refund ${refundId}, payment ${paymentId}) — awaiting refund.processed`,
      }).catch(() => undefined);
    } else if (event === "transfer.processed" || event === "transfer.failed" || event === "transfer.reversed") {
      const transferEntity = payload.payload?.transfer?.entity;
      const linkedAccount = transferEntity?.recipient;
      if (transferEntity?.id) {
        // Convergent doc id per transfer+event (NOT per Razorpay eventId):
        // the same transfer retried under a new eventId updates one doc
        // instead of forking divergent duplicates.
        await db.collection("route_transfer_events").doc(`rtevt_${transferEntity.id}_${event}`).set(
          {
            eventId,
            event,
            transferId: transferEntity.id,
            recipient: linkedAccount || null,
            amount: transferEntity.amount ? transferEntity.amount / 100 : null,
            status: transferEntity.status || event,
            createdAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        if (event === "transfer.failed") {
          await captureErrorSnapshot({
            source: "payments",
            // Razorpay Route is retired for this account, but a transfer event
            // still moves money: keep the high-severity alert (the repo guard
            // requires it) and name the retirement so triage does not chase a
            // live settlement fault.
            severity: "high",
            message: `Razorpay Route transfer failed: ${transferEntity.id} (Route is retired; legacy event)`,
          });
        }
      }
    } else if (event === "refund.failed") {
      // C11 finding 2 (Critical) — a failed gateway refund must RELEASE what its
      // pending attempt reserved, or the order is wedged for ever: the ledger
      // entry still consumes the refundable cap (400 REFUND_EXCEEDS_REMAINING),
      // `refundStatus: "refund_pending"` + the reserved pending id make the
      // single-in-flight guard answer 409 REFUND_IN_PROGRESS, the operator row
      // stays IN_FLIGHT (the console renders it as a non-actionable UNKNOWN),
      // and a same-request retry hit the "accepted-but-unsettled" shortcut and
      // answered `{status:"pending", reused:true}` without POSTing anything —
      // a success message for money that was never returned.
      //
      // The release (ledger + total + markers + obligation + `refunds/{row}` +
      // `payment_refund_requests/{id}`) runs in ONE transaction in
      // refundFailureRelease.ts, so the money truth and the operator records can
      // never disagree. The request id survives (with an incremented attempt
      // generation) so the operator's retry re-POSTs on a NEW idempotency key —
      // reusing the failed key would replay the gateway's recorded failure.
      const failedEntity = payload.payload?.refund?.entity;
      const failedRefundId = typeof failedEntity?.id === "string" ? failedEntity.id : "";
      const orderIdFromNote = failedEntity?.notes?.orderId;
      const paymentIdFromNote =
        typeof failedEntity?.payment_id === "string" ? failedEntity.payment_id : null;
      const safeNoteOrderId =
        typeof orderIdFromNote === "string" && isSafeDocId(orderIdFromNote)
          ? orderIdFromNote
          : null;
      const gatewayReason =
        (typeof failedEntity?.error_description === "string" && failedEntity.error_description) ||
        (typeof failedEntity?.error_reason === "string" && failedEntity.error_reason) ||
        (typeof failedEntity?.status === "string" ? `gateway status ${failedEntity.status}` : null);

      if (!failedRefundId) {
        // Nothing to address: park it rather than ack a money event silently.
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_failed_", eventId)).set(
          {
            eventId,
            event,
            refundId: null,
            razorpayPaymentId: paymentIdFromNote,
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "refund_failed_missing_id",
          },
          { merge: true }
        );
        await completeEventClaim();
        res.status(200).json({ status: "refund_failed_parked" });
        return;
      }

      // Duplicate-capture refund (our own specific-payment `dupcap_` refund on
      // a foreign second capture): it never reserved a ledger entry on the
      // order. Handle its bank failure in its OWN lane — park `ump_term` for a
      // manual second-charge refund and page staff — instead of stamping
      // `order.refundLastFailure` and messaging the customer about their main
      // order refund.
      if (paymentIdFromNote) {
        const dupClaim = await readDuplicateCaptureRefundClaim(paymentIdFromNote);
        if (
          dupClaim &&
          (!dupClaim.data.refundId || dupClaim.data.refundId === failedRefundId) &&
          (!safeNoteOrderId || !dupClaim.data.orderId || dupClaim.data.orderId === safeNoteOrderId)
        ) {
          const outcome = await failDuplicateCaptureRefundOnWebhook({
            claim: dupClaim,
            paymentId: paymentIdFromNote,
            refundId: failedRefundId,
            orderId: safeNoteOrderId,
          });
          await completeEventClaim();
          res.status(200).json({
            status:
              outcome === "parked_manual"
                ? "duplicate_capture_refund_failed_parked"
                : "duplicate_capture_refund_already_processed",
          });
          return;
        }
      }

      const release = await releaseFailedRefund({
        refundId: failedRefundId,
        orderId: safeNoteOrderId,
        paymentId: paymentIdFromNote,
        eventId,
        gatewayReason,
      });

      if (release.outcome === "order_not_found" || release.outcome === "unknown_order") {
        // No order to release: park it visibly (the old code silently 200'd
        // with no park doc and no snapshot, so a real failed refund on an
        // unknown/duplicated payment disappeared).
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message:
            `Gateway reported refund ${failedRefundId} as FAILED (${gatewayReason || "no reason given"}) but ` +
            (release.outcome === "unknown_order"
              ? "several orders carry that payment id — "
              : "no order could be resolved — ") +
            "manual review required",
          orderId: safeNoteOrderId || undefined,
          razorpayPaymentId: paymentIdFromNote || undefined,
        }).catch(() => undefined);
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_failed_", eventId)).set(
          {
            eventId,
            event,
            refundId: failedRefundId,
            razorpayPaymentId: paymentIdFromNote,
            claimedOrderId: safeNoteOrderId,
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason:
              release.outcome === "unknown_order"
                ? "refund_failed_ambiguous_match"
                : "refund_failed_no_match",
            gatewayReason: gatewayReason || null,
          },
          { merge: true }
        );
        await completeEventClaim();
        res.status(200).json({ status: "refund_failed_parked" });
        return;
      }

      // Alert + customer message run OUTSIDE the money transaction (the state is
      // already committed; a transport hiccup must not 500 a settled decision).
      const releasedOrder = release.orderId
        ? await db.collection("orders").doc(release.orderId).get().catch(() => null)
        : null;
      await announceFailedRefund(
        release,
        {
          refundId: failedRefundId,
          orderId: safeNoteOrderId,
          paymentId: paymentIdFromNote,
          eventId,
          gatewayReason,
        },
        releasedOrder && releasedOrder.exists ? releasedOrder.data() : null
      );

      await completeEventClaim();
      res.status(200).json({ status: "refund_failed_released", outcome: release.outcome });
      return;
    } else if (event === "refund.processed") {
      const refundEntity = payload.payload?.refund?.entity;
      const paymentId = refundEntity?.payment_id;
      const refundId = refundEntity?.id;
      const amount = refundEntity?.amount ? refundEntity.amount / 100 : 0;
      // A `refund.processed` delivery is NOT proof of settlement when its own
      // entity says `failed`, or when it carries no positive amount: no money
      // moved (or none is proven), so it must never stamp the order settled,
      // settle the obligation, or promote the correlated request/row. Park it
      // needs_review and leave the pending reservation untouched — the later
      // `refund.failed` is the event that releases that reservation. An
      // ABSENT status stays settleable (legacy payloads omit it); only an
      // explicit `failed` parks here.
      const gatewayRefundStatus = String(refundEntity?.status || "").trim().toLowerCase();
      const isFailedRefundEntity = gatewayRefundStatus === "failed";
      const refundAmountPaise = Math.round(Number(refundEntity?.amount) || 0);
      const missingOrZeroAmount =
        !Number.isFinite(Number(refundEntity?.amount)) || refundAmountPaise <= 0;
      // The capture paths refuse a non-INR payment; the refund path used to
      // divide the gateway minor unit by 100 and book it as PAISE regardless,
      // inflating `refundedTotalPaise` and the settlement deduction. Park any
      // non-INR refund entity instead of settling it.
      const refundCurrency = String(refundEntity?.currency ?? "").trim().toUpperCase();
      const nonInrRefund = refundCurrency.length > 0 && refundCurrency !== "INR";
      const parkUnsettledProcessedRefund =
        isFailedRefundEntity || missingOrZeroAmount || nonInrRefund;

      // A processed/failed event for OUR specific-payment duplicate-capture
      // refund (`dupcap_<paymentId>`): this payment id is deliberately NOT the
      // order's stamped primary payment, so the generic lookup below would park
      // a successful auto-refund as `refund_no_match` (manual review noise) or,
      // on a failed entity, call `releaseFailedRefund` and touch the order's
      // `refundLastFailure`/customer push. Update ONLY the duplicate-capture
      // claim + `ump_term` audit row — NEVER order ledger/status/coupon/coins.
      if (
        typeof paymentId === "string" &&
        paymentId.length > 0 &&
        typeof refundId === "string" &&
        refundId.trim().length > 0 &&
        !nonInrRefund &&
        (isFailedRefundEntity || !parkUnsettledProcessedRefund)
      ) {
        const dupClaim = await readDuplicateCaptureRefundClaim(paymentId);
        if (dupClaim && (!dupClaim.data.refundId || dupClaim.data.refundId === refundId)) {
          if (isFailedRefundEntity) {
            const outcome = await failDuplicateCaptureRefundOnWebhook({
              claim: dupClaim,
              paymentId,
              refundId,
              orderId:
                typeof refundEntity?.notes?.orderId === "string"
                  ? refundEntity.notes.orderId
                  : dupClaim.data.orderId || null,
            });
            await completeEventClaim();
            res.status(200).json({
              status:
                outcome === "parked_manual"
                  ? "duplicate_capture_refund_failed_parked"
                  : "duplicate_capture_refund_already_processed",
            });
            return;
          }
          await completeDuplicateCaptureRefundOnWebhook({
            claim: dupClaim,
            paymentId,
            refundId,
            amountPaise: refundAmountPaise,
          });
          await completeEventClaim();
          res.status(200).json({ status: "duplicate_capture_refund_processed" });
          return;
        }
      }

      // Find order by paymentId across BOTH stored shapes (see
      // findOrdersByCapturedPaymentId — nested canonical plus the legacy
      // dotted-literal field). A missing payment id cannot bind anything and
      // would make a Firestore `where` throw (undefined value) into an endless
      // gateway retry loop, so it is parked visibly instead. More than one
      // match (reused payment intent) is ambiguous — park for review instead
      // of picking an arbitrary doc and stamping the wrong order refunded.
      const missingPaymentId = typeof paymentId !== "string" || !paymentId;
      // A missing/non-string refund id can never enter the per-refund
      // ledger: the transaction below writes `refundId` verbatim onto the
      // order (Firestore rejects an explicit undefined, turning this
      // delivery into a permanent 500 retry loop) and its scalar-receipt
      // backfill would mint a ledger entry from an unrelated delivery.
      // Park it like a missing payment id instead — no ledger entry is
      // provable without the gateway refund identity.
      const missingRefundId = typeof refundId !== "string" || !refundId.trim();
      const matchedOrders =
        missingPaymentId || missingRefundId || parkUnsettledProcessedRefund
          ? []
          : await findOrdersByCapturedPaymentId(paymentId);

      if (parkUnsettledProcessedRefund) {
        // A signed `failed` entity is PROOF no money moved: release the pending
        // reservation NOW instead of betting on a later `refund.failed` that may
        // never be subscribed or delivered — the order would otherwise stay
        // wedged with a consumed refund cap and permanent REFUND_IN_PROGRESS.
        let releaseOutcome: string | null = null;
        if (isFailedRefundEntity && typeof refundId === "string" && refundId) {
          const noteOrderRaw = String((refundEntity?.notes as any)?.orderId || "").trim();
          const noteOrderId = noteOrderRaw && isSafeDocId(noteOrderRaw) ? noteOrderRaw : "";
          const notePaymentId = String((refundEntity?.notes as any)?.paymentId || "").trim();
          const release = await releaseFailedRefund({
            refundId,
            orderId: noteOrderId,
            paymentId:
              notePaymentId || (typeof paymentId === "string" ? paymentId : ""),
            eventId: `${eventId}_processed_failed`,
            gatewayReason: "refund entity reports failed",
          });
          releaseOutcome = release.outcome;
        }
        // Only an outcome that actually released (or had already released /
        // closed) the reservation may be reported as "released".
        // order_not_found / unknown_order / already_settled released nothing
        // and must stay needs_review.
        const reservationReleased =
          releaseOutcome === "released" ||
          releaseOutcome === "already_released" ||
          releaseOutcome === "no_change";
        const parkCurrency = nonInrRefund ? refundCurrency : refundEntity?.currency || "INR";
        await captureErrorSnapshot({
          source: "payments",
          severity: reservationReleased ? "medium" : "high",
          message: isFailedRefundEntity
            ? `Processed refund ${refundId} (payment ${paymentId || "unknown"}, amount ${amount}) reports gateway status 'failed' — money never moved; reservation released (${releaseOutcome || "not released"})`
            : nonInrRefund
              ? `Processed refund ${refundId} (payment ${paymentId || "unknown"}) has non-INR currency ${refundCurrency} — refusing to settle the obligation or promote its records, manual review required`
              : `Processed refund ${refundId} (payment ${paymentId || "unknown"}) carries a missing/zero amount — refusing to settle the obligation or promote its records, manual review required`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: paymentId || null,
            refundId: refundId || null,
            amount,
            currency: parkCurrency,
            gatewayRefundStatus: gatewayRefundStatus || null,
            receivedAt: FieldValue.serverTimestamp(),
            status: reservationReleased ? "released" : "needs_review",
            reason: isFailedRefundEntity
              ? reservationReleased
                ? "refund_processed_failed_status_released"
                : "refund_processed_failed_status"
              : nonInrRefund
                ? "refund_processed_non_inr"
                : "refund_processed_missing_or_zero_amount",
          },
          { merge: true }
        );
      } else if (missingRefundId) {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Processed refund for payment ${paymentId} carries no refund id — cannot enter the per-refund ledger; manual review required`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: paymentId || null,
            refundId: null,
            amount,
            currency: refundEntity?.currency || "INR",
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "refund_missing_id",
          },
          { merge: true }
        );
      } else if (missingPaymentId) {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Processed refund ${refundId} carries no payment_id — cannot bind it to an order; manual review required`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_", eventId)).set(
          {
            eventId,
            event,
            refundId: refundId || null,
            amount,
            currency: refundEntity?.currency || "INR",
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "refund_missing_payment_id",
          },
          { merge: true }
        );
      } else if (matchedOrders.length > 1) {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Ambiguous processed refund ${refundId} (payment ${paymentId}, amount ${amount}) — ${matchedOrders.length} orders share this payment id; manual review required`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: paymentId,
            refundId,
            amount,
            currency: refundEntity?.currency || "INR",
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "refund_ambiguous_match",
          },
          { merge: true }
        );
      } else if (matchedOrders.length === 1) {
        const orderDoc = matchedOrders[0];
        // Per-refund ledger + monotonic total, computed inside one
        // transaction (compare-and-set). Each gateway refund id is counted
        // EXACTLY ONCE:
        //  - a replay of one refund (same event re-delivered after a stale
        //    claim takeover, or a second event id for the same refund) must
        //    never double-credit refundedTotalPaise;
        //  - SEQUENTIAL partial refunds must all accumulate — the old
        //    max(existing, amount) kept only the largest, understating what
        //    had been returned and inviting a second refund of the rest;
        //  - autoRefund (which POSTs the refund, then records it) and this
        //    webhook converge on the same refund id instead of summing the
        //    same rupees twice.
        const amountPaise = Math.round((Number(amount) || 0) * 100);
        const refundOutcome = await db.runTransaction(async (tx) => {
          // `matchedOrders` comes from the dual-shape lookup and is untyped at
          // the SDK boundary; cast the transaction so the DocumentReference
          // overload is chosen (a bare `any` selects the Query overload and
          // makes `snap` a QuerySnapshot at compile time).
          const snap: any = await (tx as any).get(orderDoc.ref);
          // The order matched the pre-transaction lookup but is gone now
          // (deleted between lookup and tx). Refuse rather than merge-set a
          // phantom order doc carrying only refund fields; the caller parks
          // the event for review instead.
          if (!snap.exists) {
            return {
              isNewRefund: false,
              notifyRefundProcessed: false,
              overCapturedPaise: 0,
              refundWithoutCapture: false,
              fullyRefunded: false,
              couponIntentId: null,
              missingOrder: true,
            };
          }
          const data = (snap.exists ? snap.data() : {}) as any;
          const existingTotal = Number(data.refundedTotalPaise) || 0;
          let processedMap: Record<string, number> =
            data?.settlementProcessedRefunds && typeof data.settlementProcessedRefunds === "object"
              ? { ...(data.settlementProcessedRefunds as Record<string, number>) }
              : {};
          const ledger: Record<string, number> =
            data.refundLedger &&
            typeof data.refundLedger === "object" &&
            !Array.isArray(data.refundLedger)
              ? { ...(data.refundLedger as Record<string, number>) }
              : {};
          // A `refund.processed` delivery whose entity reports `failed` never
          // moved money: it must not enter refundLedger/refundedTotalPaise
          // (that would permanently consume the refundable cap for a refund
          // the bank declined).
          const gatewayRefundStatus = String(refundEntity?.status || "").toLowerCase();
          const isFailedRefund = gatewayRefundStatus === "failed";
          const prevLedgerPaise =
            typeof refundId === "string" && refundId in ledger
              ? Number(ledger[refundId]) || 0
              : 0;
          const isNewRefund =
            !isFailedRefund &&
            typeof refundId === "string" && !!refundId && amountPaise > 0 && !(refundId in ledger);
          // Customer push dedup uses its OWN terminal-notification receipt map,
          // NOT `refundLedger`: autoRefund records a PENDING reservation in
          // `refundLedger` first, so gating on `isNewRefund` would silence the
          // real `refund.processed` notice. Inside this same transaction the
          // claim is atomic, so redeliveries under new event ids notify once.
          const priorPushNotified: Record<string, number> =
            data.refundProcessedPushNotified &&
            typeof data.refundProcessedPushNotified === "object" &&
            !Array.isArray(data.refundProcessedPushNotified)
              ? { ...(data.refundProcessedPushNotified as Record<string, number>) }
              : {};
          const notifyRefundProcessed =
            !isFailedRefund &&
            typeof refundId === "string" &&
            !!refundId &&
            amountPaise > 0 &&
            !(refundId in priorPushNotified);
          if (notifyRefundProcessed) {
            priorPushNotified[refundId] = Date.now();
          }
          if (
            !isFailedRefund &&
            typeof refundId === "string" &&
            !!refundId &&
            amountPaise > prevLedgerPaise
          ) {
            ledger[refundId] = amountPaise;
          }
          // Promote the processed amount EVEN on a replay (isNewRefund false).
          if (gatewayRefundStatus === "failed") {
            processedMap = withoutProcessedRefund(processedMap, refundId);
          } else {
            processedMap = processedRefundMap(processedMap, refundId, amountPaise);
          }
          const scalarRefundId =
            typeof data.refundId === "string" && data.refundId.trim() ? data.refundId.trim() : null;
          const scalarRefundPaise =
            typeof data.refundAmount === "number" && Number.isFinite(data.refundAmount)
              ? Math.round(data.refundAmount * 100)
              : 0;
          if (
            !isFailedRefund &&
            scalarRefundId &&
            scalarRefundId !== refundId &&
            scalarRefundPaise > 0 &&
            !(scalarRefundId in ledger)
          ) {
            ledger[scalarRefundId] = scalarRefundPaise;
          }
          const ledgerTotal = Object.values(ledger).reduce(
            (sum, v) => sum + (Number(v) || 0),
            0
          );
          // Monotonic: never move the recorded total downwards (a smaller
          // replayed amount must never mask a larger recorded refund).
          const nextTotal = Math.max(existingTotal, ledgerTotal);
          // Two independent anomalies, both surfaced instead of silently
          // accepted, and neither of which invents a capture or drops money.
          // (1) Over-capture: this refund matched the order BY payment id, so
          // the gateway should never refund more than it captured; when our
          // records disagree the total still moves only UPWARDS (money truth is
          // never rewritten downwards to hide it). (2) Refund with no recorded
          // capture at all: the money is real, but the order we hold still
          // looks unpaid - a contradiction support must see, because the
          // customer would otherwise be shown "unpaid" forever.
          // Capture truth in both storage shapes (B4): the confirm path
          // writes the nested map, merge-set writers the dotted literal.
          const capturedPaise =
            Number(data?.payment?.capturedAmountPaise) ||
            Number(data?.["payment.capturedAmountPaise"]) ||
            0;
          const hasCapture = Number.isFinite(capturedPaise) && capturedPaise > 0;
          const captureRecorded =
            hasCapture ||
            String(data?.paymentStatus || "").toLowerCase() === "completed" ||
            String(data?.["payment.status"] || "").toLowerCase() === "completed";
          const overCapturedPaise =
            hasCapture && nextTotal > capturedPaise ? nextTotal - capturedPaise : 0;
          const refundWithoutCapture = !captureRecorded;
          // A human decision on the obligation (operator reject, superseded
          // withdrawal by the cancel-review queue) is never relabelled by a
          // settlement. Computed from this transaction's fresh read, before any
          // write, so a decision that landed first always wins.
          const priorObligationStatus = String(
            (data?.refundObligation || {}).status || ""
          ).toUpperCase();
          const obligationDecided =
            priorObligationStatus === "REJECTED" || priorObligationStatus === "WITHDRAWN";

          // CORRELATION (contract 4): `data.refundKeyedReceipts[refundId]` is
          // the ONLY trusted binding from a gateway refund id to the refund
          // request that produced it. The refund payload notes carry no request
          // id, a broad unbound row search would relabel another order's money,
          // and the in-flight claim is NOT proof of ownership either: an
          // out-of-band / dashboard refund of the same amount on the same
          // payment can arrive while our POST is still on the wire. When no
          // mapping exists yet (the callback beat our response) this block
          // records the order-level money truth only — the release path owns
          // the request/row closure for that identity, because only IT knows
          // the gateway id the POST actually returned.
          const keyedRequestId =
            typeof data?.refundKeyedReceipts?.[refundId] === "string" &&
            data.refundKeyedReceipts[refundId].trim()
              ? String(data.refundKeyedReceipts[refundId]).trim()
              : "";
          const correlatedRequestId = keyedRequestId;
          const correlatedReqRef =
            correlatedRequestId && isSafeDocId(correlatedRequestId)
              ? db
                  .collection("payment_refund_requests")
                  .doc(refundRequestDocIdFor(orderDoc.id, paymentId, correlatedRequestId))
              : null;
          const correlatedReqSnap = correlatedReqRef ? await (tx as any).get(correlatedReqRef) : null;
          const correlatedReqData =
            correlatedReqSnap && correlatedReqSnap.exists
              ? (correlatedReqSnap.data() as any)
              : null;
          // The request record must PROVE it belongs to this order/payment/
          // request identity AND that any gateway id it already carries is this
          // very refund. A record flushed for a different refund id is a
          // different payment fact and is left alone.
          const correlatedReqTrusted =
            !!correlatedReqData &&
            correlatedReqData.orderId === orderDoc.id &&
            correlatedReqData.paymentId === paymentId &&
            (correlatedReqData.refundRequestId === undefined ||
              correlatedReqData.refundRequestId === correlatedRequestId) &&
            (correlatedReqData.refundId === undefined ||
              correlatedReqData.refundId === null ||
              correlatedReqData.refundId === refundId);

          const rowDocId = correlatedRequestId.replace(/^refundreq_/, "");
          const correlatedRowRef =
            rowDocId && rowDocId !== correlatedRequestId && isSafeDocId(rowDocId)
              ? db.collection("refunds").doc(rowDocId)
              : null;
          const correlatedRowSnap = correlatedRowRef ? await (tx as any).get(correlatedRowRef) : null;
          const correlatedRowData =
            correlatedRowSnap && correlatedRowSnap.exists
              ? (correlatedRowSnap.data() as any)
              : null;
          // Foreign/absent/mismatched rows are NEVER adopted: the row must name
          // this very order, and any gateway refund id it already holds must be
          // this one. The mapping alone is not authority.
          const correlatedRowTrusted =
            !!correlatedRowData &&
            correlatedRowData.orderId === orderDoc.id &&
            (correlatedRowData.gatewayRefundId === undefined ||
              correlatedRowData.gatewayRefundId === null ||
              correlatedRowData.gatewayRefundId === refundId);
          const priorRowStatus = String(correlatedRowData?.status || "").toUpperCase();
          const rowHumanDecided =
            priorRowStatus === "REJECTED" || priorRowStatus === "WITHDRAWN";
          // Contract 4 promotes the operator row for this request once its
          // money is provably settled. "Awaiting settlement" means a MACHINE
          // state: PENDING (not yet claimed) or IN_FLIGHT (claimed, on the
          // wire). A row already COMPLETED belongs to an earlier release and a
          // REJECTED/WITHDRAWN row is a human decision — neither is rewritten.
          const rowAwaitingSettlement =
            priorRowStatus === "IN_FLIGHT" || priorRowStatus === "PENDING";

          // Is the single current pending marker owned by a DIFFERENT gateway
          // refund that is still RESERVED in this order's ledger? Only then
          // must this settlement leave it in place: that is a real, still
          // unsettled refund whose money already occupies the cap. Preserving
          // its ID is not enough — the order-level status words and the
          // obligation must keep saying "still in flight", otherwise the second
          // refund is hidden and the fresh-request guard stops seeing it. A
          // marker pointing at THIS refund (or at an id the ledger never
          // reserved — stale junk from an older writer) is cleared as before.
          const currentPendingId =
            typeof data?.refundPendingGatewayId === "string" && data.refundPendingGatewayId.trim()
              ? data.refundPendingGatewayId.trim()
              : "";
          const otherPendingReservedPaise =
            currentPendingId && currentPendingId !== refundId
              ? Number(ledger[currentPendingId]) || 0
              : 0;
          const keepOtherPendingIdentity =
            !!currentPendingId &&
            currentPendingId !== refundId &&
            (otherPendingReservedPaise > 0 ||
              (typeof data?.refundId === "string" &&
                data.refundId.trim() === currentPendingId));

          // PROVEN PROCESSED money only. `refundLedger` and `refundedTotalPaise`
          // (hence `nextTotal`) also carry NON-TERMINAL pending reservations:
          // autoRefund's gateway-pending lane writes both while keeping the
          // amount OUT of `settlementProcessedRefunds`. `refundLedger` entries
          // are plain numbers with no status field, so the terminal-only
          // processed map is what proves an entry's money actually moved. A
          // legacy doc with NO processed map at all may fall back to the
          // ledger/total only when no sibling reservation is still in flight.
          const hasProcessedMap =
            !!data?.settlementProcessedRefunds &&
            typeof data.settlementProcessedRefunds === "object" &&
            !Array.isArray(data.settlementProcessedRefunds);
          const processedTotalPaise = hasProcessedMap
            ? Object.keys(processedMap).reduce(
                (sum, id) =>
                  sum +
                  Math.max(Number(processedMap[id]) || 0, Number(ledger[id]) || 0),
                0
              )
            : keepOtherPendingIdentity
              ? 0
              : nextTotal;

          const priorObligationMap =
            data?.refundObligation &&
            typeof data.refundObligation === "object" &&
            !Array.isArray(data.refundObligation)
              ? data.refundObligation
              : {};

          await queueRefundCorrectionInTx(tx, orderDoc.id, data, refundId, processedMap);
          tx.set(
            orderDoc.ref,
            {
              // State honesty: BELOW the known capture this is a PARTIAL
              // refund — stamping the terminal "refunded" here both lied to
              // the board and let the refund-claim guard block the designed
              // remainder refund (ALREADY_REFUNDED) after the first partial.
              // UNKNOWN CAPTURE is not proof of a full refund either: the money
              // may be the whole capture or only part of it, so this records
              // `partially_refunded` (the honest understatement) and sets the
              // existing review flag + a dedicated marker. Never infer FULL
              // when the capture amount is unknown.
              refundStatus: hasCapture && nextTotal < capturedPaise
                ? "partially_refunded"
                : hasCapture
                  ? "refunded"
                  : "partially_refunded",
              ...(keepOtherPendingIdentity ? {} : { refundId }),
              refundAmount: nextTotal / 100,
              refundedTotalPaise: nextTotal,
              refundLedger: ledger,
              refundProcessedPushNotified: priorPushNotified,
              settlementProcessedRefunds: processedMap,
              // A refund that was accepted as `pending` becomes final HERE, on
              // the webhook Razorpay documents as the reliable final-status
              // signal. The in-flight markers written by the release path are
              // cleared on the same write, so the console and the customer card
              // stop showing "pending" the moment the gateway says processed.
              // A human REJECTED/WITHDRAWN decision on the obligation is never
              // touched: this only clears the states the machine wrote.
              //
              // ONLY THIS REFUND'S markers are cleared. If the current pending
              // identity points at a DIFFERENT gateway refund that is still
              // reserved on this order, that identity, its reserved amount AND
              // the in-flight status words must survive. This is the existing
              // single current-pending marker, not a new registry.
              ...(keepOtherPendingIdentity
                ? {}
                : {
                    refundPendingSince: FieldValue.delete(),
                    refundPendingGatewayId: FieldValue.delete(),
                  }),
              // NESTED MAPS, not dotted keys: `set()` treats a dotted key as a
              // LITERAL field name (dot paths are `update()` syntax), so the old
              // entries created sibling junk fields and left the real
              // `payment.refundStatus` / `refundObligation.status` stale. The
              // fresh maps are carried into the patch so the write lands
              // identically under real Firestore's recursive merge and under a
              // shallow-spread harness.
              payment: {
                ...(data?.payment && typeof data.payment === "object" && !Array.isArray(data.payment)
                  ? data.payment
                  : {}),
                refundStatus: hasCapture && nextTotal < capturedPaise
                  ? "partially_refunded"
                  : hasCapture
                    ? "refunded"
                    : "partially_refunded",
              },
              // A DIFFERENT, still-reserved pending refund keeps the order in
              // flight: the settle words above describe THIS refund, and must
              // not hide the other open attempt from readers or from the
              // single-in-flight guard.
              ...(keepOtherPendingIdentity
                ? {
                    refundStatus: "refund_pending",
                    payment: {
                      ...(data?.payment && typeof data.payment === "object" && !Array.isArray(data.payment)
                        ? data.payment
                        : {}),
                      refundStatus: "pending",
                    },
                  }
                : {}),
              refundObligation: keepOtherPendingIdentity
                ? // Another refund is still open: its obligation state stands.
                  priorObligationMap
                : obligationDecided
                  ? {
                      ...priorObligationMap,
                      settledAfterDecision: {
                        gatewayRefundId: refundId,
                        settledAt: FieldValue.serverTimestamp(),
                      },
                    }
                  : {
                      ...priorObligationMap,
                      status: "SETTLED",
                      settledAt: FieldValue.serverTimestamp(),
                      settledRefundId: refundId,
                    },
              ...(overCapturedPaise > 0
                ? { refundOverCapturedPaise: overCapturedPaise }
                : {}),
              ...(overCapturedPaise > 0 || refundWithoutCapture || !hasCapture
                ? { refundNeedsReview: true }
                : {}),
              // Unknown capture cannot prove full vs partial: keep an explicit
              // machine-readable marker beside the review flag.
              ...(!hasCapture ? { refundCaptureAmountUnknown: true } : {}),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          // F7: the monthly-fee release commits with the refund record.
          applyRefundToMonthlyFee(tx, orderDoc.ref, data, nextTotal);

          // CORRELATED PROMOTION (contract 4). Same transaction as the ledger,
          // so the money truth, the request loop and the operator row can never
          // disagree. Only a record this order provably owns is touched:
          // foreign/absent/mismatched records are left exactly as they were.
          if (correlatedReqRef && correlatedReqData && correlatedReqTrusted) {
            const reqStatus = String(correlatedReqData.status || "").toLowerCase();
            // A record parked for reconciliation is a different, unresolved
            // attempt: settling this refund must not claim it as complete.
            // A record already COMPLETED for this same refund id keeps its own
            // completedAt — a replay is not a second completion.
            const reqAlreadyCompletedThisRefund =
              reqStatus === "completed" && correlatedReqData.refundId === refundId;
            if (reqStatus !== "reconciliation_required" && !reqAlreadyCompletedThisRefund) {
              tx.set(
                correlatedReqRef,
                {
                  status: "completed",
                  refundId,
                  gatewayStatus: "processed",
                  completedAt: Date.now(),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
          }
          if (correlatedRowRef && correlatedRowData && correlatedRowTrusted) {
            if (rowHumanDecided) {
              // A human decision stands; the money that moved afterwards is a
              // separate fact recorded BESIDE it, never written over it.
              tx.set(
                correlatedRowRef,
                {
                  refundAfterDecision: {
                    gatewayRefundId: refundId,
                    settledPaise:
                      Number.isFinite(amountPaise) && amountPaise > 0
                        ? amountPaise
                        : Number(correlatedRowData.amountPaise) || null,
                    at: FieldValue.serverTimestamp(),
                    note: "A refund was processed after this request was already decided — review required.",
                  },
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            } else if (rowAwaitingSettlement) {
              // Contract 4 promotes an IN_FLIGHT row. Anything else (already
              // COMPLETED, or an unrecognised state) keeps its own attribution,
              // settled amount and timestamps.
              tx.set(
                correlatedRowRef,
                {
                  status: "COMPLETED",
                  gatewayStatus: "processed",
                  gatewayRefundId: refundId,
                  refundId,
                  settledPaise:
                    Number.isFinite(amountPaise) && amountPaise > 0
                      ? amountPaise
                      : Number(correlatedRowData.amountPaise) || null,
                  processedBy: "server",
                  completedAt: FieldValue.serverTimestamp(),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
          }
          return {
            isNewRefund,
            notifyRefundProcessed,
            overCapturedPaise,
            refundWithoutCapture,
            // A refund proven PROCESSED at the KNOWN capture — with no other
            // non-terminal refund reservation still in flight — is the full
            // unwind: the coupon lane must return a committed slot exactly
            // then (and never on a partial refund, an unknown capture, or a
            // total merely propped up by a pending reservation that could
            // still fail).
            fullyRefunded:
              hasCapture &&
              processedTotalPaise >= capturedPaise &&
              !keepOtherPendingIdentity,
            couponIntentId:
              typeof data?.couponIntentId === "string" && data.couponIntentId
                ? data.couponIntentId
                : null,
          };
        });
        if ((refundOutcome as any).missingOrder) {
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Processed refund ${refundId} (payment ${paymentId}, amount ${amount}) matched order ${orderDoc.id} on lookup but the doc no longer exists — refusing to recreate a phantom order; manual review required`,
          });
          await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_", eventId)).set(
            {
              eventId,
              event,
              razorpayPaymentId: paymentId,
              refundId,
              amount,
              currency: refundEntity?.currency || "INR",
              claimedOrderId: orderDoc.id,
              receivedAt: FieldValue.serverTimestamp(),
              status: "needs_review",
              reason: "refund_order_not_found",
            },
            { merge: true }
          );
        }
        // A refund total above the recorded capture is a money-truth anomaly:
        // surface it for a human rather than accepting it silently. The order
        // doc keeps the monotonic total; this is the alert, not a rewrite.
        if (refundOutcome.overCapturedPaise > 0) {
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Refund total exceeds the recorded capture for order ${orderDoc.id} by ${refundOutcome.overCapturedPaise} paise (payment ${paymentId}) — monotonic truth kept, manual review required`,
          });
        }
        if (refundOutcome.refundWithoutCapture) {
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `Refund recorded for order ${orderDoc.id} with no recorded capture (payment ${paymentId}) — the capture is missing on our side; reconcile before treating the order as unpaid`,
          });
        }
        if (refundOutcome.fullyRefunded) {
          // The ordinary refund lane (this webhook) now returns a COMMITTED
          // coupon exactly like the capture-compensation lanes. Without it a
          // cancelled+fully-refunded online order kept the coupon burned (cap +
          // per-customer quota), and the obligation worker could not repair a
          // gateway-bound slot.
          try {
            const { settleCouponOnTerminalRefund } = await import("../coupons/couponAuthority");
            await settleCouponOnTerminalRefund(
              orderDoc.id,
              refundOutcome.couponIntentId || undefined,
              Date.now(),
              { refundProven: true }
            );
          } catch (err: any) {
            await captureErrorSnapshot({
              source: "payments",
              severity: "medium",
              message: `Coupon settlement failed after a FULL refund on order ${orderDoc.id} — usage may stay consumed (${err?.message || err})`,
            }).catch(() => undefined);
          }
          // Grill Coins: a full refund must hand redeemed coins back, exactly
          // like the cancellation lane. Idempotent by a deterministic ledger id;
          // a no-op while redemption is disabled. The refund.processed branch
          // had NO coin code, so when the gateway callback won the race the
          // customer's redeemed coins stayed debited for ever.
          try {
            const { restoreRedeemedCoins } = await import("../customers/customerCoins");
            await restoreRedeemedCoins({ orderId: orderDoc.id });
          } catch (err: any) {
            await captureErrorSnapshot({
              source: "payments",
              severity: "high",
              message: `Grill-Coins restore failed after a FULL refund on order ${orderDoc.id} — remediate via adjustCustomerCoins (${err?.message || err})`,
            }).catch(() => undefined);
          }
        }
        // Customer notice once per refund id proven processed — claimed
        // atomically in the transaction above so a duplicate delivery (or a
        // prior PENDING reservation from autoRefund) never suppresses or
        // repeats the announcement.
        if (refundOutcome.notifyRefundProcessed) {
        try {
          const orderData = orderDoc.data() as any;
          const recipientUid = orderData?.customerId || orderData?.userId;
          // Classified `orderUpdates`, targetId = order id, body carries the
          // amount but never the order id or any name.
          if (recipientUid) {
            const notice = await dispatchCustomerAccountNotification({
              purpose: "orderUpdates",
              recipientUid,
              targetId: orderDoc.id,
              type: "refund_processed",
              title: "Refund processed",
              body: `₹${amount} refund for your order is on its way (5–7 business days).`,
            });
            if (notice?.outcome === "failed") {
              // The refund record is authoritative; the customer's notice is
              // not. Make the miss visible instead of leaving it in a console.
              await captureErrorSnapshot({
                source: "payments",
                severity: "medium",
                message: `refund_processed notice for order ${orderDoc.id} reached zero devices — the refund is recorded but the customer was never told`,
                orderId: orderDoc.id,
                customerId: recipientUid,
              }).catch(() => undefined);
            }
          }
        } catch {
          // Non-blocking: a push failure never affects the refund record.
        }
        }
      } else {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Unmatched processed refund ${refundId} (payment ${paymentId}, amount ${amount}) — no order carries this payment id; manual review required`,
        });
        await db.collection("unmatched_payments").doc(safeEventDocId("ump_refund_", eventId)).set(
          {
            eventId,
            event,
            razorpayPaymentId: paymentId,
            refundId,
            amount,
            currency: refundEntity?.currency || "INR",
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "refund_no_match",
          },
          { merge: true }
        );
      }
    }

    // Complete the idempotency claim (merge — the claim doc already exists).
    // Refund-only and transfer-only deliveries carry no `payment.entity`, so
    // these two lookups are `undefined` there. Firestore rejects an explicit
    // undefined value, which made the audit write throw AFTER the money event
    // had been handled: the handler answered 500, the claim never completed,
    // and Razorpay retried the same refund forever. Omit absent identifiers.
    const auditedPaymentId = payload.payload?.payment?.entity?.id;
    const auditedOrderId = payload.payload?.payment?.entity?.notes?.orderId;
    await auditDocRef.set(
      {
        eventId,
        event,
        ...(observedWithoutAction ? { handling: observedWithoutAction } : {}),
        payloadSummary: {
          ...(typeof auditedPaymentId === "string" && auditedPaymentId
            ? { paymentId: auditedPaymentId }
            : {}),
          ...(typeof auditedOrderId === "string" && auditedOrderId
            ? { orderId: auditedOrderId }
            : {}),
        },
        completedAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    res.status(200).json({ status: "ok" });
  } catch (err: any) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Error processing Razorpay webhook event ${event}: ${err.message}`,
      errorStack: err.stack,
    });
    res.status(500).json({ error: "Failed to process webhook" });
  }
}
