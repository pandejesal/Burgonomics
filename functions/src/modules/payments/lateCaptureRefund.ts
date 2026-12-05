import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { hasRecordedPosAcceptance } from "../petpooja/orderPush";
import { COMPLETED_STATUS_CODES } from "../orders/orderStatus";
import { autoRefund } from "./razorpay.service";
import { buildTerminalCaptureParkPayload } from "./reconciliation";

/**
 * P1-C layer 2 — the unavoidable tail of the cancellation race.
 *
 * Razorpay cannot "close" an order, so there is no gateway-side window we can
 * shut: a customer can authorize and capture after our cancel. Layer 1 (see
 * `isUnsafeToExpire` / `orderState`'s cancel transaction) makes that vanishingly
 * unlikely, but a capture that DOES land afterwards must never become
 * "charged and ignored".
 *
 * Every such capture is refunded in FULL, automatically:
 *  - through `autoRefund` — the SAME accounting a manual refund uses — so the
 *    refund ledger, `refundedTotalPaise`, `applyRefundToMonthlyFee` and the
 *    `payment_audits/aud_rfnd_*` trail are produced once, by one code path.
 *    No second refund mechanism exists.
 *  - idempotently: identity is the durable `refundRequestId`
 *    `latecap_<orderId>_<paymentId>`, so a redelivered webhook replays the
 *    stored receipt instead of paying twice (`autoRefund` returns `reused`).
 *  - WITHOUT ever resurrecting the order: nothing here writes a status, a
 *    payment channel, or a KOT. The order stays CANCELLED; the money comes back.
 *
 * WHEN is money returned automatically (the capability rule)?
 *  - the expiry sweep cancelled an unpaid order (`payment_not_completed`), or
 *  - the CUSTOMER cancelled an order before the kitchen ever accepted a ticket.
 *    "Before acceptance" is proven from the order, never assumed: the cancel
 *    records the status it cancelled FROM (`cancelledFromStatus`, written by
 *    `customerCancel`), and that status must be at or before CONFIRMED with no
 *    recorded POS acceptance, KOT relay or POS send claim. A cancel the server
 *    cannot prove was pre-acceptance stays for a human (`needs_review`).
 *
 * Deliberately NOT automatic: a staff/POS cancellation, a cancellation after
 * acceptance (food was being cooked), a dispute resolution, or a capture on an
 * order already REFUNDED. Those are conversations this automation cannot see;
 * the capture is stamped, parked where ops already look AND queued as a PENDING
 * row in the staff Refunds console (through the shared obligation transaction),
 * so a held capture is never invisible.
 *
 * The refund decision is made on a FRESH read taken AFTER the capture stamp: a
 * POS acceptance/KOT relay landing between the first read and the write must
 * never be missed and auto-refunded.
 */

export const EXPIRY_CANCELLATION_REASON = "payment_not_completed";

export type LateCaptureRefundOutcome =
  | {
      refunded: true;
      reason: "captured_after_expiry" | "captured_after_customer_cancel";
      refundId: string;
      reused: boolean;
      /**
       * The exact reason this path already wrote to
       * `unmatched_payments/ump_term_<payment>`. A caller that parks the SAME
       * capture afterwards must PROPAGATE it: re-parking with a generic label
       * (e.g. `capture_on_cancelled_order`) overwrote the specific guard that
       * refused the automatic refund, so ops lost the only explanation.
       */
      parkReason: string;
    }
  | {
      refunded: false;
      reason:
        | "order_not_found"
        | "order_not_expired"
        | "not_an_expiry_cancellation"
        | "kitchen_ticket_accepted"
        | "kitchen_acceptance_unproven"
        | "already_refunded"
        | "refund_refused";
      detail?: string;
      /** The park reason written for this outcome, when this path parked it. */
      parkReason?: string;
      /** The capture was parked, but the staff refund-review row was not queued. */
      queueFailed?: true;
      /** Firestore code of the queue fault, when one was reported. */
      queueCode?: number;
    };

/** Where a cancelled order stood when the cancel landed. */
const PRE_ACCEPTANCE_STATUSES = new Set(["PLACED", "ORDER_PLACED", "PENDING", "CONFIRMED"]);
/**
 * Statuses that prove the kitchen already had the ticket. Derived from the ONE
 * canonical completed family plus the explicit accepted/in-flight extras, so a
 * new fulfilled code cannot be auto-refunded as "never accepted".
 */
export function deriveKitchenAcceptedStatuses(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>([
    "ACCEPTED",
    "PREPARING",
    "READY",
    "READY_FOR_PICKUP",
    "READY_TO_SERVE",
    "OUT_FOR_DELIVERY",
    "IN_TRANSIT",
    ...completedCodes,
  ]);
}

export const KITCHEN_ACCEPTED_STATUSES: ReadonlySet<string> = Object.freeze(
  deriveKitchenAcceptedStatuses()
);

export type LateCaptureEligibility =
  | { eligible: true; kind: "expiry" | "customer_cancelled_before_acceptance" }
  | {
      eligible: false;
      reason:
        | "order_not_expired"
        | "not_an_expiry_cancellation"
        | "kitchen_ticket_accepted"
        | "kitchen_acceptance_unproven";
    };

/**
 * True when the order carries PROOF that a kitchen ticket may already exist:
 * a POS acceptance (id / id-less acceptance / sync / ambiguity), a successful
 * KOT relay, an unresolved POS send claim, or a cancel recorded from a status
 * the kitchen had already taken.
 *
 * Unknown is NOT acceptance. But for auto-refunding money, only PROVEN
 * absence is enough — see `planLateCaptureRefund`.
 */
export function kitchenTicketAccepted(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (hasRecordedPosAcceptance(order)) return true;
  if (order.kotPushedAt) return true;
  // A send claim (live or expired) means a KOT POST may have reached the POS
  // without us recording its outcome: the ticket may exist.
  if (order.petpoojaPushClaimedAt !== null && order.petpoojaPushClaimedAt !== undefined) {
    return true;
  }
  const posStatus = String(order.petpoojaStatus ?? order.petpoojaSyncStatus ?? "").toLowerCase();
  if (posStatus === "processing" || posStatus === "pending_retry" || posStatus === "sent") {
    return true;
  }
  const cancelledFrom = String(order.cancelledFromStatus ?? "").toUpperCase();
  return KITCHEN_ACCEPTED_STATUSES.has(cancelledFrom);
}

/**
 * Was this cancellation initiated by the CUSTOMER? The server writes
 * `petpoojaCancelRequestedBy` inside the cancel transaction (`customer:<uid>`
 * vs a staff identity); `cancellationReason === "order_cancelled"` is the
 * documented customer reason kept for documents written before that marker.
 * A staff cancellation of a paid order is a deliberate decision and belongs to
 * the human refund queue, never to this automation.
 */
function isCustomerInitiatedCancellation(order: any): boolean {
  const requestedBy = String(order?.petpoojaCancelRequestedBy ?? "").trim();
  if (/^customer:/i.test(requestedBy)) return true;
  return order?.cancellationReason === "order_cancelled";
}

/**
 * The ONE eligibility rule for an automatic late-capture refund, shared by the
 * verify route and the webhook so the two channels cannot disagree.
 *
 * Pure and order-shaped: callers pass the freshest snapshot they hold.
 */
export function planLateCaptureRefund(order: any): LateCaptureEligibility {
  if (statusCodeOf(order) !== "CANCELLED") {
    // Not a cancelled order: the normal confirm path owns this capture.
    return { eligible: false, reason: "order_not_expired" };
  }
  const reason = typeof order?.cancellationReason === "string" ? order.cancellationReason : "";
  // CAPABILITY FIRST, REASON SECOND. No reason string may authorize a refund on
  // an order whose ticket the kitchen may hold — including a forged
  // `payment_not_completed` on an order that was already cooking.
  if (kitchenTicketAccepted(order)) {
    return { eligible: false, reason: "kitchen_ticket_accepted" };
  }
  if (reason === EXPIRY_CANCELLATION_REASON) {
    // The expiry sweep only cancels orders it proved unpaid; no ticket exists.
    return { eligible: true, kind: "expiry" };
  }
  if (!isCustomerInitiatedCancellation(order)) {
    return { eligible: false, reason: "not_an_expiry_cancellation" };
  }
  // Capability basis: the server recorded the status the customer cancelled
  // FROM, and it was at or before CONFIRMED. A document without that stamp
  // predates the field, so acceptance cannot be ruled out — leave it to a
  // human rather than refunding a meal that may have been cooking.
  const cancelledFrom = String(order?.cancelledFromStatus ?? "").toUpperCase();
  if (!PRE_ACCEPTANCE_STATUSES.has(cancelledFrom)) {
    return { eligible: false, reason: "kitchen_acceptance_unproven" };
  }
  return { eligible: true, kind: "customer_cancelled_before_acceptance" };
}

/**
 * Ops-facing park reason for a capture the automation may not return. Stable
 * strings (dashboards/alerts key on them) rather than the internal union.
 */
function parkReasonFor(reason: Exclude<LateCaptureEligibility, { eligible: true }>["reason"]): string {
  switch (reason) {
    case "kitchen_ticket_accepted":
      return "late_capture_kitchen_ticket_accepted";
    case "kitchen_acceptance_unproven":
      return "late_capture_kitchen_acceptance_unproven";
    default:
      return "late_capture_refund_not_authorized";
  }
}

export interface LateCaptureRefundInput {  orderId: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string | null;
  capturedAmountPaise?: number | null;
  source: string;
}

/**
 * P1-I — a capture we can no longer FULFIL (the kitchen 86'd an item, or the
 * branch closed between intent and capture). Same money rule as an expired
 * order's late capture: the customer is refunded in full through the SAME
 * `autoRefund` accounting, idempotently, and no KOT is ever rung.
 *
 * This is deliberately a thin entry into the one refund path below — not a
 * second mechanism.
 */
export interface UnfulfillableCaptureRefundInput extends LateCaptureRefundInput {
  reason:
    | "item_unavailable"
    | "branch_closed"
    | "capture_after_expiry";
  detail?: string;
}

export type UnfulfillableCaptureOutcome =
  | { refunded: true; refundId: string; reused: boolean }
  | { refunded: false; detail: string };

/** Deterministic, gateway-safe refund request id (8-128 chars [A-Za-z0-9_-]). */
export function lateCaptureRefundRequestId(orderId: string, razorpayPaymentId: string): string {
  const clean = (value: string) => String(value || "").replace(/[^A-Za-z0-9_-]/g, "");
  return `latecap_${clean(orderId)}_${clean(razorpayPaymentId)}`.slice(0, 120);
}

function statusCodeOf(order: any): string {
  const raw = typeof order?.status === "string" ? order.status : order?.status?.code;
  return String(raw || "").toUpperCase();
}

export async function refundLateCaptureOnCancelledOrder(
  input: LateCaptureRefundInput
): Promise<LateCaptureRefundOutcome> {
  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  const razorpayPaymentId =
    typeof input.razorpayPaymentId === "string" ? input.razorpayPaymentId.trim() : "";
  if (!orderId || !razorpayPaymentId) {
    return { refunded: false, reason: "order_not_found" };
  }

  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    // Money captured against an order we cannot see: never drop it silently.
    await parkLateCapture(input, "late_capture_order_not_found");
    return {
      refunded: false,
      reason: "order_not_found",
      parkReason: "late_capture_order_not_found",
    };
  }
  const order = (snap.data() || {}) as Record<string, any>;

  if (statusCodeOf(order) !== "CANCELLED") {
    // Not a cancelled order: the normal confirm path owns this capture.
    return { refunded: false, reason: "order_not_expired" };
  }

  const capturedPaise =
    Number(input.capturedAmountPaise) ||
    Number(order?.payment?.capturedAmountPaise) ||
    Number(order?.["payment.capturedAmountPaise"]) ||
    0;

  // STAMP FIRST, DECIDE SECOND. The capture is real money on a cancelled order,
  // so it is recorded on the order BEFORE any reason-based refusal: whatever the
  // refund decision, the refund queue (`planCancelRefundObligation`) and ops can
  // see what was captured. The old order — refuse by reason, then stamp — left
  // `payment.capturedAmountPaise` unset on every non-expiry cancellation, so a
  // held capture was invisible to both the queue and the ledger.
  try {
    await orderRef.set(
      {
        payment: {
          ...(order.payment && typeof order.payment === "object" && !Array.isArray(order.payment)
            ? order.payment
            : {}),
          razorpayPaymentId,
          status: "completed",
          ...(capturedPaise > 0 ? { capturedAmountPaise: capturedPaise } : {}),
          lateCaptureAt: Date.now(),
        },
        "payment.razorpayPaymentId": razorpayPaymentId,
        ...(razorpayPaymentId ? { "payment.status": "completed" } : {}),
        ...(capturedPaise > 0 ? { "payment.capturedAmountPaise": capturedPaise } : {}),
        paymentLateCapture: {
          razorpayPaymentId,
          razorpayOrderId: input.razorpayOrderId || null,
          capturedAmountPaise: capturedPaise > 0 ? capturedPaise : null,
          source: input.source,
          detectedAt: Date.now(),
        },
      },
      { merge: true }
    );
  } catch (err: any) {
    // Without the capture stamp autoRefund refuses (NO_CAPTURED_PAYMENT); park
    // for a human instead of pretending the money was handled.
    await parkLateCapture(input, "late_capture_stamp_failed");
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Late capture ${razorpayPaymentId} on cancelled order ${orderId} could not be stamped — manual refund required`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return {
      refunded: false,
      reason: "refund_refused",
      detail: err?.message || String(err),
      parkReason: "late_capture_stamp_failed",
    };
  }

  // RE-READ before deciding. The stamp above is a write, and a POS acceptance /
  // KOT relay can land between our first read and now. Deciding on the stale
  // snapshot could auto-refund an order the kitchen had already accepted. The
  // decision must use the freshest state the server can see.
  const freshSnap = await orderRef.get();
  const freshOrder = ((freshSnap.exists ? freshSnap.data() : null) ||
    order) as Record<string, any>;

  const plan = planLateCaptureRefund(freshOrder);
  if (!plan.eligible) {
    // Money the automation may not return (staff/POS cancellation, a ticket the
    // kitchen already accepted, or a cancel whose pre-acceptance state cannot be
    // proven). Two visible surfaces, no silent hold:
    //  - the existing capture park, and
    //  - a PENDING row in the staff Refunds console (`refunds/refund_cancel_*`),
    //    queued through the SAME shared obligation transaction. A late capture
    //    on a cancelled order may not carry `paymentChannel` yet, so the capture
    //    fact travels as an explicit server proof — never as a stored field.
    const planReason = parkReasonFor(plan.reason);
    await parkLateCapture(input, planReason);
    // ALWAYS queue the staff review row. The obligation helper is total and
    // idempotent on `refund_cancel_<orderId>`, and it derives the amount from
    // the STAMPED order (the stamp above is the authority). Gating the call on
    // `capturedPaise > 0` hid a capture whose event carried no readable amount
    // (order.paid / unparseable payload): it was stamped on the order yet never
    // appeared in the Refunds console. Only the LOG is amount-dependent.
    try {
      // Lazy: the obligation module is not part of the hot capture path and
      // loading it for every payment import would only slow that graph.
      const { ensureCancelledPaidRefundObligation } = await import(
        "../orders/cancelRefundObligation"
      );
      await ensureCancelledPaidRefundObligation({
        orderId,
        after: freshOrder,
        captureProof: { paymentId: razorpayPaymentId, capturedPaise },
        reason: "LATE_CAPTURE_AFTER_CANCELLATION_REVIEW",
      });
      if (capturedPaise <= 0) {
        console.warn(
          `[LateCapture] capture ${razorpayPaymentId} on ${orderId} carries no parseable amount — refund row queued for amount reconciliation`
        );
      }
    } catch (err: any) {
      // The park above already succeeded: do NOT re-throw and lose it. But a
      // parked capture with no refunds-console row is only half-handled — mark
      // that gap on the same ops surface and in the outcome, and page with the
      // Firestore code so a human queues the missing row.
      const code = typeof err?.code === "number" ? err.code : undefined;
      const codeLabel = code === undefined ? "no code" : `code ${code}`;
      console.error(
        `[LateCapture] refund review queue failed for ${orderId} (${codeLabel}): ${
          err?.message || err
        } — parked capture has no refunds-console row`
      );
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Refund review row not queued for late capture ${razorpayPaymentId} on cancelled order ${orderId} (${codeLabel}) — capture is parked but the refunds console has no row; manual review required`,
        orderId,
        razorpayPaymentId,
        context: { firestoreCode: code ?? "unknown" },
        errorStack: err?.stack,
      }).catch(() => undefined);
      try {
        await db
          .collection("unmatched_payments")
          .doc(`ump_term_${razorpayPaymentId}`)
          .set(
            {
              reviewQueueFailed: true,
              reviewQueueCode: code ?? null,
              reviewQueueDetail: `refund review row not queued (${codeLabel})`,
            },
            { merge: true }
          );
      } catch (markerErr: any) {
        console.error(
          `[LateCapture] review-queue failure marker write failed for ${razorpayPaymentId}:`,
          markerErr?.message || markerErr
        );
      }
      return {
        refunded: false,
        reason: plan.reason,
        parkReason: planReason,
        queueFailed: true,
        ...(code === undefined ? {} : { queueCode: code }),
      };
    }
    return { refunded: false, reason: plan.reason, parkReason: planReason };
  }

  const cancelledLabel = plan.kind === "expiry" ? "expired" : "customer-cancelled";
  try {
    const result: any = await autoRefund({
      orderId,
      razorpayPaymentId,
      // FULL refund by intent: amountRupees stays unset so the whole capture
      // comes back (a partial would leave the customer short).
      reason:
        plan.kind === "expiry"
          ? `Automatic refund — payment captured after the order expired unpaid (order ${orderId})`
          : `Automatic refund — payment captured after the customer cancelled before the kitchen accepted the order (order ${orderId})`,
      refundRequestId: lateCaptureRefundRequestId(orderId, razorpayPaymentId),
    });
    const refundId = typeof result?.id === "string" ? result.id : "";
    const reused = result?.reused === true;
    await recordParkedCaptureOutcome(input, {
      status: "auto_refunded",
      reason: plan.kind === "expiry"
        ? "capture_after_expiry_refunded"
        : "capture_after_customer_cancel_refunded",
      refundId,
      reused,
    });
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message: reused
        ? `Late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — refund ${refundId} already issued (replayed, no second refund)`
        : `Late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — automatically refunded in full (refund ${refundId}); order stays cancelled`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    return {
      refunded: true,
      reason: plan.kind === "expiry" ? "captured_after_expiry" : "captured_after_customer_cancel",
      refundId,
      reused,
      parkReason: plan.kind === "expiry"
        ? "capture_after_expiry_refunded"
        : "capture_after_customer_cancel_refunded",
    };
  } catch (err: any) {
    // The customer's money is captured and our automatic refund failed: park
    // it where ops already look for unapplied captures and page.
    await parkLateCapture(input, "late_capture_refund_failed", err?.message);
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Automatic refund FAILED for late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — manual refund required (${err?.message || err})`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return {
      refunded: false,
      reason: "refund_refused",
      detail: err?.message || String(err),
      parkReason: "late_capture_refund_failed",
    };
  }
}

/**
 * Records the OUTCOME of a terminal capture on the same `unmatched_payments`
 * document the park path uses. Without this, the verify route's own park write
 * (which always said `needs_review`) overwrote an automatic refund with a
 * "review me" marker — ops would chase money that was already returned.
 */
async function recordParkedCaptureOutcome(
  input: LateCaptureRefundInput,
  outcome: { status: string; reason: string; refundId: string; reused: boolean }
): Promise<void> {
  try {
    await db
      .collection("unmatched_payments")
      .doc(`ump_term_${input.razorpayPaymentId}`)
      .set(
        {
          status: outcome.status,
          reason: outcome.reason,
          orderId: input.orderId,
          claimedOrderId: input.orderId,
          razorpayPaymentId: input.razorpayPaymentId,
          razorpayOrderId: input.razorpayOrderId || null,
          autoRefundId: outcome.refundId || null,
          autoRefundReused: outcome.reused === true,
          refundedAt: Date.now(),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(
      `[LateCapture] outcome write failed for ${input.razorpayPaymentId}:`,
      err?.message || err
    );
  }
}

async function parkLateCapture(
  input: LateCaptureRefundInput,
  reason: string,
  detail?: string
): Promise<void> {
  try {
    const payload = buildTerminalCaptureParkPayload({
      orderId: input.orderId,
      razorpayPaymentId: input.razorpayPaymentId,
      razorpayOrderId: input.razorpayOrderId || null,
      amountPaise:
        typeof input.capturedAmountPaise === "number" ? input.capturedAmountPaise : null,
      reason,
      source: input.source,
      metadata: detail ? { detail } : undefined,
    });
    await db
      .collection("unmatched_payments")
      .doc(`ump_term_${input.razorpayPaymentId}`)
      .set(payload, { merge: true });
  } catch (err: any) {
    console.warn(
      `[LateCapture] park failed for ${input.razorpayPaymentId}:`,
      err?.message || err
    );
  }
}

/**
 * P1-I — refund a capture we can no longer FULFIL (item 86'd / branch closed
 * between intent and capture). The capture path calls this BEFORE confirming,
 * so the KOT is never rung for food that cannot be cooked.
 *
 * Money behaves exactly like a late capture: full refund through `autoRefund`
 * (same ledger, fee release and audit trail), idempotent on the durable
 * `refundRequestId`, and the order is left terminal — never resurrected into a
 * confirmed, KOT-pushed state.
 */
export async function refundUnfulfillableCapture(
  input: UnfulfillableCaptureRefundInput
): Promise<UnfulfillableCaptureOutcome> {
  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  const razorpayPaymentId =
    typeof input.razorpayPaymentId === "string" ? input.razorpayPaymentId.trim() : "";
  if (!orderId || !razorpayPaymentId) {
    return { refunded: false, detail: "missing order or payment id" };
  }
  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    await parkLateCapture(input, `unfulfillable_${input.reason}_order_not_found`);
    return { refunded: false, detail: "order_not_found" };
  }
  const order = (snap.data() || {}) as Record<string, any>;
  const capturedPaise =
    Number(input.capturedAmountPaise) ||
    Number(order?.payment?.capturedAmountPaise) ||
    Number(order?.["payment.capturedAmountPaise"]) ||
    0;

  // Record what we know BEFORE refunding, exactly like the late-capture path:
  // `autoRefund` refuses without a captured payment id on the order.
  try {
    await orderRef.set(
      {
        payment: {
          ...(order.payment && typeof order.payment === "object" && !Array.isArray(order.payment)
            ? order.payment
            : {}),
          razorpayPaymentId,
          status: "completed",
          ...(capturedPaise > 0 ? { capturedAmountPaise: capturedPaise } : {}),
        },
        "payment.razorpayPaymentId": razorpayPaymentId,
        "payment.status": "completed",
        ...(capturedPaise > 0 ? { "payment.capturedAmountPaise": capturedPaise } : {}),
        unfulfillableCapture: {
          reason: input.reason,
          detail: input.detail || null,
          razorpayPaymentId,
          detectedAt: Date.now(),
        },
      },
      { merge: true }
    );
  } catch (err: any) {
    await parkLateCapture(input, `unfulfillable_${input.reason}_stamp_failed`, err?.message);
    return { refunded: false, detail: err?.message || String(err) };
  }

  try {
    const result: any = await autoRefund({
      orderId,
      razorpayPaymentId,
      reason: `Automatic refund — order could not be fulfilled (${input.reason})`,
      // Same deterministic identity shape as the expiry path, but scoped to the
      // fulfilment failure so the two lanes can never collide on one payment.
      refundRequestId: `unful_${String(orderId).replace(/[^A-Za-z0-9_-]/g, "")}_${String(
        razorpayPaymentId
      ).replace(/[^A-Za-z0-9_-]/g, "")}`.slice(0, 120),
    });
    const refundId = typeof result?.id === "string" ? result.id : "";
    const reused = result?.reused === true;
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message: reused
        ? `Unfulfillable capture ${razorpayPaymentId} on order ${orderId} — refund ${refundId} already issued (replayed)`
        : `Unfulfillable capture ${razorpayPaymentId} on order ${orderId} (${input.reason}) — automatically refunded in full (refund ${refundId}); no KOT`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    return { refunded: true, refundId, reused };
  } catch (err: any) {
    await parkLateCapture(input, `unfulfillable_${input.reason}_refund_failed`, err?.message);
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Automatic refund FAILED for unfulfillable capture ${razorpayPaymentId} on order ${orderId} (${input.reason}) — manual refund required`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return { refunded: false, detail: err?.message || String(err) };
  }
}
