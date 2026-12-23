import { FieldValue } from "firebase-admin/firestore";
import { randomUUID } from "crypto";
import { db as defaultDb } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { isPaidCounterUpiOrder } from "../settlements/counterUpiCompletion";
import type { ReceiptEvidence } from "../payments/receiptEvidence";

/**
 * Cancel → refund obligation (durable, human-approved).
 *
 * A PAID order that gets cancelled must never silently keep the customer's
 * money, and must never auto-fire a gateway refund either. This module leaves
 * ONE deterministic `refunds/{id}` PENDING row for a human to approve in the
 * partner Refunds console and stamps `payment.refundStatus = PENDING_APPROVAL`
 * on the order.
 *
 * Trust model: the ONLY proof accepted is the server-written capture truth —
 * `paymentChannel === "razorpay"` (written by verifyPayment / the
 * `payment.captured` webhook, never by a client), the captured payment id and
 * `payment.capturedAmountPaise`. `payment.method` and any client total are
 * never treated as proof of money or as the queue amount. The late-capture path
 * may pass an explicit `ServerCaptureProof` argument instead of the channel
 * marker: it proved the capture against the gateway, and the fact travels as a
 * function argument (never as a field a client could plant).
 *
 * Counter UPI is the other server-proven tender: `createWalkIn` writes the
 * `receiptEvidence.kind === "counter_upi"` stamp and `counterUpiCollectedPaise`
 * in its single create write (money held at the till, not at the gateway). Its
 * queue row is a HUMAN "return at the counter (UPI)" task with NO gateway id —
 * inventing one could unlock an actual payout through the partner console.
 *
 * Receipt math mirrors the authoritative refund authority in
 * `payments/razorpay.service.ts`:
 *   recordedRefunded = max(refundedTotalPaise,
 *                         ledgerSum + unrepresented scalar refundId/refundAmount)
 *   full only when recordedRefunded >= capture, or the full-intent shape
 *   (`refundStatus === "refunded" && refundId && refundAmount === null`).
 * A "refunded" status with a POSITIVE refundAmount is a partial stamp.
 *
 * Ownership: rows carry `ownership: "machine"` when this module created them.
 * Only machine-owned PENDING rows are ever revalidated/withdrawn/re-cut;
 * human decisions (APPROVED/REJECTED/…) and rows without the marker are left
 * exactly as they are. The ONE carve-out is this module's own counter-UPI row
 * completed as a PARTIAL till return by `markCounterUpiReturn`: that is a
 * receipt, not a terminal decision, so the same deterministic row reopens for
 * the remainder. Money-movement claims (`refundActiveClaim`, legacy
 * `refundClaimedAt`, `refunding`) stand the queue down entirely.
 *
 * Replay safety: the row id is derived from the order id and is read inside the
 * same transaction that writes it, so a replayed event or a retry can never
 * mint a second request or rewrite a human's decision.
 */

export type CancelRefundSkipReason =
  | "not_cancelled"
  | "no_server_channel"
  | "no_payment_id"
  | "no_captured_amount"
  | "fully_refunded"
  | "existing_decision"
  | "existing_refund"
  | "refund_in_progress"
  | "refund_history_ambiguous"
  | "already_queued"
  | "queue_failed";

export interface CancelRefundPlan {
  eligible: boolean;
  reason?: CancelRefundSkipReason;
  /** Remaining refundable amount in paise (never from a client total). */
  amountPaise?: number;
  /**
   * TRUE when a server-proven capture exists but its amount is unknown (the
   * event carried none and nothing was stamped). The row must still be queued —
   * money moved and ops has to see it — with `amountPaise: null`, so the amount
   * is reconciled by a human instead of the capture staying invisible.
   */
  amountUnknown?: boolean;
  paymentId?: string;
  capturedPaise?: number;
  refundedPaise?: number;
  /** Till-collected UPI: the row is a counter return, never a gateway refund. */
  channel?: "counter_upi";
  /** The server receipt stamp that proves the till collection. */
  counterUpiEvidence?: ReceiptEvidence;
}

/**
 * Human/POS decisions on a REFUNDS ROW that already own this money. These are
 * row statuses, never order-level stamps: `payment.refundStatus` is written by
 * this module (`PENDING_APPROVAL`) and by autoRefund (`refunding`), so it is
 * not evidence of a human decision.
 */
const HUMAN_DECISION_ROW_STATUSES = new Set([
  "APPROVED",
  "PROCESSING",
  "IN_PROGRESS",
  "REJECTED",
  "COMPLETED",
  "FAILED",
  "WITHDRAWN",
]);

/** Bounded alert retries; past this the row is visibly stuck for ops. */
export const REFUND_ALERT_MAX_ATTEMPTS = 3;
const REFUND_ALERT_CLAIM_TTL_MS = 5 * 60_000;

/**
 * Alert state belongs to ONE amount on the row. When the row is reopened for a
 * remainder or re-cut to a new remainder, the previous amount's delivered
 * marker / exhausted attempts / live claim must not suppress paging for the
 * new remainder — reset it so the remainder pages staff exactly once. A
 * same-amount replay never takes this patch, so a delivered alert is not
 * repeated on every retry.
 */
function alertResetPatch(): Record<string, any> {
  return {
    alertDeliveredAt: FieldValue.delete(),
    alertAttempts: 0,
    alertClaimedAt: FieldValue.delete(),
    alertClaimToken: FieldValue.delete(),
    alertLastError: FieldValue.delete(),
  };
}

function statusCodeOf(order: any): string {
  const raw = typeof order?.status === "object" ? order?.status?.code : order?.status;
  return String(raw || "").toUpperCase();
}

/**
 * The legacy US spelling is the SAME cancelled state everywhere else in the
 * backend (`CANCELLED_STATUS_CODES`, the notification trigger's `isCancelled`,
 * `isCancelledOrderStatusCode`). Matching only `CANCELLED` here left a captured
 * payment attached to a cancelled legacy order with no refund row at all.
 */
function isCancelledStatusCode(code: string): boolean {
  return code === "CANCELLED" || code === "CANCELED";
}

function num(value: any): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Server capture truth only — the nested or dotted form the payment writer emits. */
function capturedPaiseOf(order: any): number {
  return (
    num(order?.payment?.capturedAmountPaise) || num(order?.["payment.capturedAmountPaise"])
  );
}

function paymentIdOf(order: any): string {
  const raw =
    order?.payment?.razorpayPaymentId ?? order?.["payment.razorpayPaymentId"] ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

interface CounterUpiReviewProof {
  amountPaise: number;
  evidence: ReceiptEvidence;
}

/** The server-written receipt stamp, never a client-supplied payment method. */
function counterUpiEvidenceOf(order: any): ReceiptEvidence | null {
  const evidence = order?.receiptEvidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return null;
  if (evidence.kind !== "counter_upi" || evidence.by !== "server") return null;
  const stampedAtMs = Number(evidence.stampedAtMs);
  return {
    kind: "counter_upi",
    paise: Number(order?.counterUpiCollectedPaise),
    stampedAtMs: Number.isFinite(stampedAtMs) ? stampedAtMs : 0,
    by: "server",
  };
}

/**
 * Counter-UPI money is proved by the paid walk-in shape AND the receipt stamp
 * written in the same server create transaction. The amount is the
 * `counterUpiCollectedPaise` stamp ONLY — never `cashCollectedPaise`, a
 * pricing split, or a client total. A zero/non-integer stamp is not money
 * held at the till, so it stands down with `no_captured_amount`.
 */
function counterUpiReviewProof(order: any): CounterUpiReviewProof | null {
  if (!isPaidCounterUpiOrder(order)) return null;
  const evidence = counterUpiEvidenceOf(order);
  if (!evidence) return null;
  const amountPaise = Number(order?.counterUpiCollectedPaise);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) return null;
  return { amountPaise, evidence };
}

/** Distinguishes "not a paid counter-UPI sale" from "paid, but no amount". */
export function counterUpiSkipReason(order: any): CancelRefundSkipReason | null {
  if (!isPaidCounterUpiOrder(order) || !counterUpiEvidenceOf(order)) return "no_server_channel";
  return counterUpiReviewProof(order) ? null : "no_captured_amount";
}

/**
 * Any existing refund identity holds this queue — with NO time bound.
 *
 * Mirrors the authoritative stance in razorpay.service.ts:3841-3870: an
 * unresolved identity (unkeyed, or parked for reconciliation) may still have
 * money on the wire, so the payment service refuses to re-POST it at ANY age.
 * Same-identity recovery belongs to autoRefund, which owns the gateway key;
 * this review queue would mint a DIFFERENT identity and could double-pay. So
 * we stand down rather than "expire" the claim — that is why there is no TTL
 * here even though autoRefund has one for its own stale takeover.
 */
export function hasLiveRefundClaim(order: any): boolean {
  const claim = order?.refundActiveClaim;
  if (claim && typeof claim === "object" && !Array.isArray(claim)) {
    const claimedAt = Number(claim.claimedAt);
    const hasIdentity = typeof claim.requestId === "string" && claim.requestId.trim() !== "";
    if (hasIdentity || (Number.isFinite(claimedAt) && claimedAt > 0)) return true;
  }
  const legacyClaimedAt = Number(order?.refundClaimedAt);
  const legacyRequestId =
    typeof order?.refundClaimedRequestId === "string" ? order.refundClaimedRequestId.trim() : "";
  return legacyRequestId !== "" || (Number.isFinite(legacyClaimedAt) && legacyClaimedAt > 0);
}

/**
 * Already-refunded paise, matching the payment service receipt math: the
 * scalar total accumulates, the ledger counts each gateway refund id once, and
 * a legacy receipt (`refundId` + `refundAmount`) that the ledger does not
 * already represent is real money returned.
 *
 * `refundAmount` ALONE is not a receipt: razorpay.service.ts:3644-3659 only
 * folds the scalar in when a real `refundId` exists, because `refundAmount` is
 * also the *requested* amount of an in-flight/abandoned attempt. Counting it
 * without an id would silently under-queue the customer's money.
 */
export function refundedPaiseOf(order: any): number {
  const scalar = num(order?.refundedTotalPaise);
  const ledger =
    order?.refundLedger && typeof order.refundLedger === "object" && !Array.isArray(order.refundLedger)
      ? Object.values(order.refundLedger as Record<string, any>).reduce(
          (sum: number, v: any) => sum + num(v),
          0
        )
      : 0;

  const scalarRefundId =
    typeof order?.refundId === "string" && order.refundId.trim() ? order.refundId.trim() : null;
  const scalarRefundPaise =
    typeof order?.refundAmount === "number" && Number.isFinite(order.refundAmount)
      ? Math.round(order.refundAmount * 100)
      : 0;
  const ledgerHasScalar =
    !!scalarRefundId &&
    !!order?.refundLedger &&
    typeof order.refundLedger === "object" &&
    !Array.isArray(order.refundLedger) &&
    Object.prototype.hasOwnProperty.call(order.refundLedger, scalarRefundId);
  // Requires a real refundId — an id-less amount is not proof of money returned.
  const unrepresentedScalar =
    !!scalarRefundId && !ledgerHasScalar ? scalarRefundPaise : 0;

  return Math.max(scalar, ledger + unrepresentedScalar);
}

/** The unambiguous full-refund intent shape (razorpay.service.ts:3914-3917). */
function isFullIntentShape(order: any): boolean {
  return (
    order?.refundStatus === "refunded" &&
    !!order?.refundId &&
    (order?.refundAmount ?? null) === null
  );
}

/**
 * A server-verified capture fact supplied by the late-capture path. It exists
 * because that path records a capture on a CANCELLED order from the gateway's
 * own answer, so the order may not carry `paymentChannel` yet. Only server code
 * that has already proved the capture passes it; it is never read from a
 * document a client can write.
 */
export interface ServerCaptureProof {
  paymentId: string;
  capturedPaise: number;
}

/**
 * Pure gate: decides whether a cancelled order owes a staff-reviewed refund
 * and how much. No I/O — callers re-run it against the freshest snapshot they
 * can see so a race (refund landed, human decided, money moving) always wins.
 *
 * `captureProof` is the late-capture path's server-proven capture. It is an
 * ALTERNATIVE to the `paymentChannel` marker, never a widening of what a
 * document may claim: the proof travels as an argument, not as a stored field.
 */
export function planCancelRefundObligation(
  order: any,
  captureProof?: ServerCaptureProof | null
): CancelRefundPlan {
  if (!isCancelledStatusCode(statusCodeOf(order))) {
    return { eligible: false, reason: "not_cancelled" };
  }
  // A server-proven capture is proof of MONEY, independent of whether its
  // amount was readable. Only the payment id is mandatory; an unreadable
  // amount becomes an explicit reconciliation case below instead of a silent
  // `no_captured_amount` drop (finding: a late capture with no parseable amount
  // was stamped on the order yet never queued for staff).
  const proof =
    captureProof &&
    typeof captureProof.paymentId === "string" &&
    captureProof.paymentId.trim() !== ""
      ? { paymentId: captureProof.paymentId.trim(), capturedPaise: num(captureProof.capturedPaise) }
      : null;
  // Server-only markers; a client-written payment.method never authorizes
  // either tender. Counter UPI has NO gateway identity by design — the queue
  // row is disposed at the till, so its proof is the server receipt stamp.
  const useGateway = order?.paymentChannel === "razorpay" || !!proof;
  const counterUpi = useGateway ? null : counterUpiReviewProof(order);
  if (!useGateway && !counterUpi) {
    return {
      eligible: false,
      reason: counterUpiSkipReason(order) ?? "no_server_channel",
    };
  }
  const paymentId = counterUpi ? undefined : proof ? proof.paymentId : paymentIdOf(order);
  if (!counterUpi && !paymentId) {
    return { eligible: false, reason: "no_payment_id" };
  }
  const capturedPaise = counterUpi
    ? counterUpi.amountPaise
    : proof
      ? proof.capturedPaise
      : capturedPaiseOf(order);
  const amountUnknown = capturedPaise <= 0;
  if (amountUnknown && !proof) {
    return { eligible: false, reason: "no_captured_amount" };
  }
  // Money may already be on the wire: never queue a second claim beside it.
  if (hasLiveRefundClaim(order) || order?.payment?.refunded === true) {
    return { eligible: false, reason: "refund_in_progress" };
  }
  // Both storage shapes are read: autoRefund claims nest under `payment`,
  // legacy writers stamped the top-level key.
  const declaredPayment = String(order?.payment?.refundStatus ?? "").toUpperCase();
  const declaredTop = String(order?.refundStatus ?? "").toUpperCase();
  if (declaredPayment === "REFUNDING" || declaredTop === "REFUNDING") {
    return { eligible: false, reason: "refund_in_progress" };
  }
  if (amountUnknown) {
    // Every receipt comparison below is meaningless without an amount, so the
    // row is queued with the amount explicitly unresolved.
    return {
      eligible: true,
      amountUnknown: true,
      paymentId,
      capturedPaise: 0,
      refundedPaise: refundedPaiseOf(order),
    };
  }
  if (isFullIntentShape(order)) {
    return {
      eligible: false,
      reason: "fully_refunded",
      capturedPaise,
      refundedPaise: refundedPaiseOf(order),
    };
  }
  const refundedPaise = refundedPaiseOf(order);
  if (refundedPaise >= capturedPaise) {
    return { eligible: false, reason: "fully_refunded", capturedPaise, refundedPaise };
  }
  const amountPaise = capturedPaise - refundedPaise;
  if (amountPaise <= 0) {
    return { eligible: false, reason: "fully_refunded", capturedPaise, refundedPaise };
  }
  // Counter UPI travels as a channel + evidence reference, never as a payment
  // id: the partner console must dispose this at the till, not through a
  // gateway payout.
  const channelFields = counterUpi
    ? { channel: "counter_upi" as const, counterUpiEvidence: counterUpi.evidence }
    : {};
  return { eligible: true, amountPaise, paymentId, capturedPaise, refundedPaise, ...channelFields };
}

/** Deterministic queue id: one cancel-review row per order, forever. */
export function cancelRefundRequestId(orderId: string): string {
  const safe = String(orderId || "").replace(/[^A-Za-z0-9_-]/g, "_");
  return `refund_cancel_${safe}`;
}

export interface EnsureCancelRefundResult {
  created: boolean;
  refundId?: string;
  amountPaise?: number;
  /**
   * A PENDING review row that still needs a staff alert (ours or the POS one),
   * already revalidated against fresh truth. Together with `reviewAmountPaise`
   * this is the ONLY thing the caller may alert on.
   */
  pendingRefundId?: string;
  reviewAmountPaise?: number;
  /** Another row's human decision (e.g. disposed POS request) owns the money. */
  existingRefundId?: string;
  reason?: CancelRefundSkipReason;
}

/**
 * Creates, re-cuts, or withdraws the PENDING approval row. All reads happen
 * before any write inside one transaction, so a concurrent human decision or a
 * landed refund cannot be clobbered by a stale event.
 */
export async function ensureCancelledPaidRefundObligation(params: {
  orderId: string;
  after: any;
  db?: any;
  reason?: string;
  /**
   * Server-proven capture for a capture that arrived AFTER the cancellation
   * (the order has no `paymentChannel` marker yet). Only the late-capture path
   * passes it — never a route/body value.
   */
  captureProof?: ServerCaptureProof | null;
}): Promise<EnsureCancelRefundResult> {
  const { orderId, after, captureProof } = params;
  const db = params.db || defaultDb;
  const refundDocId = cancelRefundRequestId(orderId);

  // Cheap pre-check on the event payload: never open a transaction for an
  // unrelated transition (this also runs as the retry hook on every update).
  if (!isCancelledStatusCode(statusCodeOf(after))) {
    return { created: false, reason: "not_cancelled" };
  }
  // A later capture carries its own order-update event. An unverified/cash
  // event must not acquire a false refund obligation merely because a database
  // read fails before we can inspect it. Server-stamped counter UPI is the
  // other trusted tender; an unpaid UPI walk-in has neither proof and stands
  // down here before any transaction.
  const counterSkip =
    after?.paymentChannel !== "razorpay" && !captureProof
      ? counterUpiSkipReason(after)
      : null;
  if (counterSkip) {
    return { created: false, reason: counterSkip };
  }

  try {
    const outcome = await db.runTransaction(async (tx: any) => {
      const refundRef = db.collection("refunds").doc(refundDocId);

      // 1. ALL READS FIRST.
      const existingRowSnap = await tx.get(refundRef);
      const existingRow = existingRowSnap?.exists
        ? ((existingRowSnap.data() || {}) as Record<string, any>)
        : null;

      const orderSnap = await tx.get(db.collection("orders").doc(orderId));
      const fresh = orderSnap?.exists
        ? ((orderSnap.data() || {}) as Record<string, any>)
        : null;
      if (!fresh) {
        return { created: false, reason: "not_cancelled" as CancelRefundSkipReason };
      }

      // Read one beyond the ownership budget. A truncated history is NOT proof
      // that no other operator owns the decision.
      const siblingsSnap = await tx.get(
        db.collection("refunds").where("orderId", "==", orderId).limit(11)
      );
      const siblings: Array<{ id: string; data: Record<string, any> }> = (
        siblingsSnap?.docs || []
      )
        .map((doc: any) => ({
          id: String(doc.id || ""),
          data: (doc.data?.() || {}) as Record<string, any>,
        }))
        .filter((row: { id: string }) => row.id !== refundDocId);

      // Re-run the gate on the FRESH doc: a refund that landed between the
      // event and this transaction wins, and live money movement stands down.
      const plan = planCancelRefundObligation(fresh, captureProof);
      const machinePending = existingRow?.ownership === "machine" &&
        String(existingRow.status || "").toUpperCase() === "PENDING";
      // A till return recorded by markCounterUpiReturn is a PARTIAL RECEIPT,
      // not a terminal human decision. Only OUR machine-owned, marker-bearing
      // row with a partial counterReturn reopens for the remainder; any other
      // COMPLETED/APPROVED/REJECTED row (or unknown-provenance row) still holds.
      const partialCounterReturn =
        existingRow?.ownership === "machine" &&
        String(existingRow.status || "").toUpperCase() === "COMPLETED" &&
        existingRow?.channel === "counter_upi" &&
        !!existingRow?.counterReturn &&
        existingRow.counterReturn.fullyReturned === false &&
        num(existingRow.counterReturn.returnedPaise) > 0;
      // `paymentRefundStatus`, when given, is the terminal marker that replaces
      // this queue's `PENDING_APPROVAL` stamp on the order. Without it the
      // payout gate (payoutService) blocks the branch forever on a row that is
      // already WITHDRAWN. It is deliberately withheld where another row still
      // owns the money: a PENDING sibling (`superseded_by_existing_request`)
      // must keep the branch blocked, and an ambiguous history
      // (`refund_history_ambiguous`) stays blocked for manual review.
      const withdrawMachineRequest = (reason: string, supersededBy?: string, paymentRefundStatus?: string) => {
        if (!machinePending) return;
        tx.set(refundRef, {
          status: "WITHDRAWN",
          withdrawReason: reason,
          ...(supersededBy ? { supersededBy } : {}),
          withdrawnAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        tx.set(db.collection("orders").doc(orderId), {
          ...(paymentRefundStatus ? { payment: { refundStatus: paymentRefundStatus } } : {}),
          refundObligation: {
            status: "WITHDRAWN",
            refundId: refundDocId,
            reason,
            updatedAt: FieldValue.serverTimestamp(),
          },
        }, { merge: true });
      };

      if ((siblingsSnap?.docs?.length || 0) > 10) {
        withdrawMachineRequest("refund_history_ambiguous");
        return { created: false, reason: "refund_history_ambiguous" as CancelRefundSkipReason,
          requiresManualReview: true };
      }
      // Never rewrite a human decision or an unknown-provenance deterministic row.
      if (existingRow && !machinePending && !partialCounterReturn) {
        // Heal a terminal row (REJECTED/WITHDRAWN/FAILED) before its
        // disposition cleared the order: the row is final, but live markers
        // pointing at it would block branch payout forever. FAILED is
        // included because the failure-release writer can close the row
        // without touching the order at all. Only markers that reference
        // THIS row are rewritten, and only while they still read as live —
        // a replay after the heal writes nothing.
        //
        // Each marker heals on its OWN staleness. `payment.refundStatus:
        // "PENDING"` blocks payout exactly like PENDING_APPROVAL (the
        // payoutService and refundRequests heal lists), so it is stale too;
        // but a stale payment marker must never clobber a live IN_FLIGHT
        // obligation, and a stale obligation must never clobber a REFUNDING
        // payment marker — both mean money is moving for another refund.
        const terminalStatus = String(existingRow.status || "").toUpperCase();
        if (
          terminalStatus === "REJECTED" ||
          terminalStatus === "WITHDRAWN" ||
          terminalStatus === "FAILED"
        ) {
          const obligation = fresh?.refundObligation && typeof fresh.refundObligation === "object"
            ? fresh.refundObligation
            : null;
          const obligationRefundId = typeof obligation?.refundId === "string" ? obligation.refundId : "";
          const obligationStatus = String(obligation?.status || "").toUpperCase();
          const paymentStatus = String(fresh?.payment?.refundStatus || "").toUpperCase();
          const paymentStale =
            paymentStatus === "PENDING_APPROVAL" || paymentStatus === "PENDING";
          const obligationStale =
            obligationStatus === "QUEUED" || obligationStatus === "PENDING";
          if (
            (paymentStale || obligationStale) &&
            (obligationRefundId === "" || obligationRefundId === refundDocId)
          ) {
            const healPatch: Record<string, any> = {};
            if (paymentStale) {
              healPatch.payment = { refundStatus: terminalStatus };
            }
            // An empty obligation status carries no live claim, so it heals
            // alongside a stale payment marker; a non-empty live status
            // (IN_FLIGHT/SETTLED/…) is never relabelled.
            if (obligationStale || (paymentStale && obligationStatus === "")) {
              healPatch.refundObligation = {
                status: terminalStatus,
                refundId: refundDocId,
                updatedAt: FieldValue.serverTimestamp(),
              };
            }
            tx.set(db.collection("orders").doc(orderId), healPatch, { merge: true });
          }
        }
        return { created: false, reason: "already_queued" as CancelRefundSkipReason };
      }

      // A COMPLETED partial intent does not own money that remains captured.
      // Ignore completed rows only when their whole positive amount is already
      // accounted for by the authoritative order receipts; ambiguity holds.
      const completedRows = siblings.filter(row =>
        String(row.data.status || "").toUpperCase() === "COMPLETED");
      const completedAmount = completedRows.reduce((sum, row) => sum + num(row.data.amountPaise), 0);
      const completedAccounted = completedRows.every(row => num(row.data.amountPaise) > 0) &&
        completedAmount <= (plan.refundedPaise || 0);
      const decidedElsewhere = siblings.find(row => {
        const status = String(row.data.status || "").toUpperCase();
        return HUMAN_DECISION_ROW_STATUSES.has(status) &&
          !(status === "COMPLETED" && completedAccounted);
      });
      if (decidedElsewhere) {
        // The deciding row owns the money now; the machine withdrawal is
        // terminal for the order markers too (a still-non-terminal sibling
        // such as APPROVED keeps payout blocked via the refunds scan).
        // Withhold the WITHDRAWN payment marker while another refund is
        // live (a money-movement claim or a REFUNDING marker): overwriting
        // REFUNDING would hide money on the wire.
        const refundInFlight =
          hasLiveRefundClaim(fresh) ||
          String(fresh?.payment?.refundStatus ?? "").toUpperCase() === "REFUNDING" ||
          String(fresh?.refundStatus ?? "").toUpperCase() === "REFUNDING";
        withdrawMachineRequest(
          "superseded_by_decision",
          decidedElsewhere.id,
          refundInFlight ? undefined : "WITHDRAWN"
        );
        return { created: false, reason: "existing_decision" as CancelRefundSkipReason,
          existingRefundId: decidedElsewhere.id };
      }

      const pendingElsewhere = siblings.find(row =>
        String(row.data.status || "").toUpperCase() === "PENDING");
      if (pendingElsewhere) {
        withdrawMachineRequest("superseded_by_existing_request", pendingElsewhere.id);
        return {
          created: false,
          reason: "existing_refund" as CancelRefundSkipReason,
          existingRefundId: pendingElsewhere.id,
          ...(plan.eligible && num(pendingElsewhere.data.amountPaise) > 0 ? {
            pendingRefundId: pendingElsewhere.id,
            reviewAmountPaise: num(pendingElsewhere.data.amountPaise),
          } : {}),
        };
      }

      // A row already exists under our deterministic id.
      if (existingRow) {
        // Our own PENDING row, but fresh truth PROVES the money is settled:
        // withdraw it so a stale queue row cannot outlive the refund.
        // `PENDING_APPROVAL` on the order is this module's own marker, so it
        // never counts as proof and never withdraws the row.
        if (!plan.eligible) {
          if (plan.reason === "fully_refunded") {
            withdrawMachineRequest(plan.reason, undefined, "REFUNDED");
            return { created: false, reason: plan.reason };
          }
          // Refund in flight / channel gone: keep the row, alert nothing.
          return { created: false, reason: plan.reason };
        }

        // A partial till return closed this same row. Reopen it for the
        // remainder instead of minting a second identity: the recorded return
        // is already in the order receipts, so the plan sees only what is owed.
        if (partialCounterReturn && typeof plan.amountPaise === "number") {
          tx.set(
            refundRef,
            {
              status: "PENDING",
              amountPaise: plan.amountPaise,
              capturedPaise: plan.capturedPaise,
              alreadyRefundedPaise: plan.refundedPaise,
              gatewayStatus: "awaiting_counter_return",
              returnedPaise: FieldValue.delete(),
              // The completed segment's method goes with it; the per-segment
              // history in `counterReturns` (incl. each returnMethod) survives.
              returnMethod: FieldValue.delete(),
              completedAt: FieldValue.delete(),
              counterReturn: FieldValue.delete(),
              // Clear the prior return's attribution so the NEXT staff return
              // cannot inherit a stale note/processor on the reopened row.
              note: FieldValue.delete(),
              processedBy: FieldValue.delete(),
              // The remainder is a NEW amount to page on: the completed
              // segment's delivered/exhausted alert state must not suppress it.
              ...alertResetPatch(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return {
            created: false,
            reason: "already_queued" as CancelRefundSkipReason,
            pendingRefundId: refundDocId,
            reviewAmountPaise: plan.amountPaise,
          };
        }

        // Still owed, but the amount moved (partial refund landed elsewhere):
        // re-cut OUR row to the remaining amount. One write, no new row. An
        // UNKNOWN amount is never "re-cut": there is nothing to compare against,
        // and rewriting amountPaise to undefined would drop the field.
        const newAmount = plan.amountPaise;
        if (!plan.amountUnknown && typeof newAmount === "number" && num(existingRow.amountPaise) !== newAmount) {
          tx.set(
            refundRef,
            {
              amountPaise: newAmount,
              capturedPaise: plan.capturedPaise,
              alreadyRefundedPaise: plan.refundedPaise,
              // A re-cut remainder is a new amount: reset the alert state so
              // it pages staff once instead of inheriting the old amount's
              // delivered marker / exhausted attempts / live claim.
              ...alertResetPatch(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
        return {
          created: false,
          reason: "already_queued" as CancelRefundSkipReason,
          pendingRefundId: refundDocId,
          reviewAmountPaise: plan.amountUnknown
            ? num(existingRow.amountPaise)
            : (newAmount as number),
        };
      }

      if (!plan.eligible) {
        return { created: false, reason: plan.reason };
      }

      // 2. WRITES.
      const counterUpiRow = plan.channel === "counter_upi";
      tx.set(refundRef, {
        id: refundDocId,
        orderId,
        // A counter-UPI row must NEVER carry a gateway identity: the partner
        // console keys its payout release off paymentId/razorpayPaymentId, and
        // this money is held at the till, to be returned by a human there.
        ...(counterUpiRow
          ? {
              channel: "counter_upi",
              settlementMethod: "counter_upi",
              counterUpiEvidence: plan.counterUpiEvidence,
            }
          : { paymentId: plan.paymentId, razorpayPaymentId: plan.paymentId }),
        branchId: fresh.branchId ?? null,
        amountPaise: plan.amountUnknown ? null : plan.amountPaise,
        capturedPaise: plan.amountUnknown ? null : plan.capturedPaise,
        alreadyRefundedPaise: plan.refundedPaise,
        // Explicit: the capture is proven but its amount is not, so staff must
        // establish it before releasing money. Never inferred from a client total.
        ...(plan.amountUnknown ? { amountUnknown: true } : {}),
        currency: "INR",
        reason: params.reason || "ORDER_CANCELLED_AFTER_PAYMENT",
        detail: counterUpiRow
          ? "Order cancelled after counter-UPI collection at the till — return at the counter (UPI); no gateway refund will be attempted."
          : "Order cancelled after a server-confirmed Razorpay capture — refund awaits staff approval.",
        status: "PENDING",
        source: "order_cancel",
        ownership: "machine",
        processedBy: null,
        gatewayStatus: counterUpiRow
          ? "awaiting_counter_return"
          : plan.amountUnknown
            ? "awaiting_amount_reconciliation"
            : "awaiting_approval",
        alertAttempts: 0,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.set(
        db.collection("orders").doc(orderId),
        {
          payment: { refundStatus: "PENDING_APPROVAL" },
          refundObligation: {
            status: "QUEUED",
            refundId: refundDocId,
            amountPaise: plan.amountUnknown ? null : plan.amountPaise,
            ...(counterUpiRow ? { channel: "counter_upi" } : {}),
            ...(plan.amountUnknown ? { amountUnknown: true } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          },
        },
        { merge: true }
      );

      return {
        created: true,
        refundId: refundDocId,
        amountPaise: plan.amountUnknown ? undefined : plan.amountPaise,
        pendingRefundId: refundDocId,
        reviewAmountPaise: plan.amountUnknown ? 0 : plan.amountPaise,
      };
    });

    if (outcome?.requiresManualReview) {
      await captureErrorSnapshot({
        source: "payments", severity: "high", orderId,
        message: `Cancelled order ${orderId} refund history exceeds the ownership read budget — manual review required; no new refund request authorized`,
      }, { snapshotId: `err_cancel_refund_history_${orderId}` }).catch(() => undefined);
    }
    if (outcome?.created) {
      return {
        created: true,
        refundId: outcome.refundId,
        amountPaise: outcome.amountPaise,
        pendingRefundId: outcome.pendingRefundId,
        reviewAmountPaise: outcome.reviewAmountPaise,
      };
    }
    return {
      created: false,
      reason: outcome?.reason,
      ...(outcome?.existingRefundId ? { existingRefundId: outcome.existingRefundId } : {}),
      ...(outcome?.pendingRefundId
        ? { pendingRefundId: outcome.pendingRefundId, reviewAmountPaise: outcome.reviewAmountPaise }
        : {}),
    };
  } catch (err: any) {
    // Never silent: park a durable, retryable obligation on the order (any
    // later genuine update of this cancelled order re-attempts the queue) and
    // raise a high-severity snapshot so ops can see money awaiting a decision.
    // There is deliberately NO self-scheduled retry: an order that never
    // updates again needs an operator (documented residual, not a promise).
    const plan = planCancelRefundObligation(after, captureProof);
    try {
      // Stamp the retryable obligation ONLY when money is actually owed;
      // an ineligible plan (e.g. fully refunded) must not park a PENDING
      // marker that blocks payout forever.
      if (plan.eligible) {
        await db
          .collection("orders")
          .doc(orderId)
          .set(
            {
              refundObligation: {
                status: "PENDING",
                amountPaise: plan.amountPaise ?? null,
                // Mirror the success marker: a till return has NO gateway id and
                // keeps its channel so ops can route the parked obligation.
                ...(plan.channel === "counter_upi"
                  ? { channel: "counter_upi" }
                  : { paymentId: plan.paymentId ?? null }),
                refundId: refundDocId,
                lastError: String(err?.message || err).slice(0, 200),
                updatedAt: FieldValue.serverTimestamp(),
              },
            },
            { merge: true }
          );
      }
    } catch (markerErr: any) {
      console.error(
        `[CancelRefund] obligation marker write failed for order ${orderId}:`,
        markerErr?.message || markerErr
      );
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Refund review queue write failed for cancelled PAID order ${orderId} — refund is owed and must be queued manually`,
      orderId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return { created: false, reason: "queue_failed" };
  }
}

export type AlertClaimReason =
  | "claimed"
  | "delivered"
  | "in_flight"
  | "exhausted"
  | "missing"
  | "not_pending"
  /** Datastore fault: the row may exist, so the claim must be retried. */
  | "transient";

export interface AlertClaimResult {
  claimed: boolean;
  token?: string;
  reason: AlertClaimReason;
  /** The row's current amount, authoritative at claim time. */
  amountPaise?: number;
  /** Firestore code of a faulted read/transaction, when one was reported. */
  firestoreCode?: number;
}

/**
 * Durable alert claim keyed on the refund row (not on the immutable event
 * snapshot). One worker at a time, bounded attempts, and a delivered marker so
 * acknowledged deliveries are not repeated. Delivery is best-effort with
 * bounded retries: an ambiguous send or failed settlement can duplicate a
 * notification after lease expiry. This is not exactly- or at-most-once.
 */
export async function claimRefundReviewAlert(params: {
  refundId: string;
  db?: any;
  nowMs?: number;
}): Promise<AlertClaimResult> {
  const db = params.db || defaultDb;
  const now = params.nowMs ?? Date.now();
  const refundRef = db.collection("refunds").doc(params.refundId);
  try {
    return await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(refundRef);
      if (!snap?.exists) return { claimed: false, reason: "missing" as AlertClaimReason };
      const row = (snap.data() || {}) as Record<string, any>;
      const amountPaise = num(row.amountPaise);
      // Only an outstanding approval request may page staff. A REJECTED /
      // WITHDRAWN / APPROVED row is a decision, not a pending obligation.
      if (String(row.status || "").toUpperCase() !== "PENDING") {
        return { claimed: false, reason: "not_pending" as AlertClaimReason, amountPaise };
      }
      if (row.alertDeliveredAt) {
        return { claimed: false, reason: "delivered" as AlertClaimReason, amountPaise };
      }
      const attempts = num(row.alertAttempts);
      if (attempts >= REFUND_ALERT_MAX_ATTEMPTS) {
        return { claimed: false, reason: "exhausted" as AlertClaimReason, amountPaise };
      }
      const claimedAt = Number(row.alertClaimedAt);
      if (Number.isFinite(claimedAt) && claimedAt > 0 && now - claimedAt < REFUND_ALERT_CLAIM_TTL_MS) {
        return { claimed: false, reason: "in_flight" as AlertClaimReason, amountPaise };
      }
      const token = randomUUID();
      tx.set(
        refundRef,
        {
          alertClaimedAt: now,
          alertClaimToken: token,
          alertAttempts: attempts + 1,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { claimed: true, token, reason: "claimed" as AlertClaimReason, amountPaise };
    });
  } catch (err: any) {
    // A failed read/transaction is NOT a proven-absent row. Returning `missing`
    // here told callers "nothing to page" exactly when the datastore was
    // broken, so the refund alert died on the fault. Keep it retryable and
    // page ops with the Firestore code instead.
    const code = typeof err?.code === "number" ? err.code : undefined;
    const codeLabel = code === undefined ? "no code" : `code ${code}`;
    console.error(
      `[CancelRefund] alert claim fault for refund ${params.refundId} (${codeLabel}): ${
        err?.message || err
      }`
    );
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message: `Refund review alert for refund ${params.refundId} could not be claimed (${codeLabel}) — alert not paged; retry on the next genuine order update`,
        context: { refundId: params.refundId, firestoreCode: code ?? "unknown" },
        errorStack: err?.stack,
      },
      { snapshotId: `err_refund_alert_claim_${params.refundId}` }
    ).catch(() => undefined);
    return {
      claimed: false,
      reason: "transient",
      ...(code === undefined ? {} : { firestoreCode: code }),
    };
  }
}

/**
 * Settles a claim. A stale token is ignored so an old worker cannot clear a
 * newer claim. Failure releases the claim (retryable) and records why.
 */
export async function settleRefundReviewAlert(params: {
  refundId: string;
  token: string;
  delivered: boolean;
  error?: string;
  db?: any;
}): Promise<void> {
  const db = params.db || defaultDb;
  const refundRef = db.collection("refunds").doc(params.refundId);
  try {
    await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(refundRef);
      if (!snap?.exists) return;
      const row = (snap.data() || {}) as Record<string, any>;
      if (row.alertClaimToken !== params.token) return; // newer owner wins
      if (params.delivered) {
        tx.set(
          refundRef,
          {
            alertDeliveredAt: FieldValue.serverTimestamp(),
            alertClaimedAt: FieldValue.delete(),
            alertClaimToken: FieldValue.delete(),
            alertLastError: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return;
      }
      tx.set(
        refundRef,
        {
          alertClaimedAt: FieldValue.delete(),
          alertClaimToken: FieldValue.delete(),
          alertLastError: String(params.error || "unknown").slice(0, 200),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  } catch (err: any) {
    console.warn(
      `[CancelRefund] alert settle failed for refund ${params.refundId}:`,
      err?.message || err
    );
  }
}
