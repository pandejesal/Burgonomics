import * as crypto from "node:crypto";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { isSafeDocId } from "../../core/security";
import { applyRefundToMonthlyFee } from "./monthlyFee";
import { getRazorpayClient } from "./razorpayClient";
import { queueRefundCorrectionInTx } from "./settlementCaptureRecovery";
import { processedRefundMap } from "../settlements/settlementMath";
import { announceFailedRefund, releaseFailedRefund } from "./refundFailureRelease";
import { dispatchCustomerAccountNotification } from "../tickets/supportNotifications";
import {
  DUPLICATE_CAPTURE_PARK_REASON,
  DUPLICATE_CAPTURE_REFUND_COLLECTION,
} from "./duplicateCaptureRefund";
import { cancelRefundRequestId } from "../orders/cancelRefundObligation";

export const POLL_PENDING_REFUNDS_LIMIT = 50;
const REFUND_POLL_CURSOR_DOC = "capture-recovery-cursors";
const REFUND_PENDING_ORDER_LANE = "refund_pending_poll";
const DUPCAP_REFUND_PENDING_LANE = "dupcap_refund_pending_poll";
const REFUND_FETCH_TIMEOUT_MS = 5_000;

export interface RefundPollStats {
  scanned: number;
  settled: number;
  failedReleased: number;
  stillPending: number;
  skipped: number;
  failed: number;
  dupCapSettled: number;
  dupCapFailed: number;
}

let refundFetchOverride: ((refundId: string) => Promise<any>) | null = null;

/** Test-only seam to stub `razorpay.refunds.fetch(refundId)`. */
export function __setRefundFetchForTests(
  fn: ((refundId: string) => Promise<any>) | null
): void {
  refundFetchOverride = fn;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("refunds.fetch deadline exceeded"));
    }, timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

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

async function readCursor(lane: string): Promise<string> {
  try {
    const snap = await db.collection("scheduler_locks").doc(REFUND_POLL_CURSOR_DOC).get();
    const val = snap?.exists ? (snap.data() as any)?.[lane] : undefined;
    return typeof val === "string" && val.length > 0 ? val : "";
  } catch {
    return "";
  }
}

async function writeCursor(lane: string, cursorId: string): Promise<void> {
  try {
    await db
      .collection("scheduler_locks")
      .doc(REFUND_POLL_CURSOR_DOC)
      .set(
        {
          [lane]: typeof cursorId === "string" ? cursorId : "",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(`[RefundPoll] failed writing cursor for ${lane}:`, err?.message || err);
  }
}

function computeResumeCursor(
  startedAfter: string,
  docs: any[],
  isLastPage: boolean,
  failedIds: ReadonlySet<string>
): string {
  let nextId = startedAfter;
  let blocked = false;
  for (const doc of docs) {
    const id = String(doc?.id ?? "");
    if (failedIds.has(id)) {
      blocked = true;
      break;
    }
    nextId = id;
  }
  if (!blocked && isLastPage) return "";
  return nextId;
}

/**
 * Resolves the active pending gateway refund id on an order doc:
 *   1. explicit `refundPendingGatewayId` (written by `autoRefund`);
 *   2. active `refundObligation.gatewayRefundId` when `IN_FLIGHT`;
 *   3. unique unprocessed entry in `refundLedger` (legacy/fallback).
 */
function resolvePendingRefundIdOf(order: Record<string, any>): string {
  const direct = nonEmptyString(order?.refundPendingGatewayId);
  if (direct) return direct;

  const obligation =
    order?.refundObligation && typeof order.refundObligation === "object"
      ? order.refundObligation
      : null;
  if (
    obligation &&
    String(obligation.status || "").toUpperCase() === "IN_FLIGHT" &&
    nonEmptyString(obligation.gatewayRefundId)
  ) {
    return nonEmptyString(obligation.gatewayRefundId);
  }

  const ledger =
    order?.refundLedger &&
    typeof order.refundLedger === "object" &&
    !Array.isArray(order.refundLedger)
      ? (order.refundLedger as Record<string, any>)
      : null;
  const processed =
    order?.settlementProcessedRefunds &&
    typeof order.settlementProcessedRefunds === "object" &&
    !Array.isArray(order.settlementProcessedRefunds)
      ? (order.settlementProcessedRefunds as Record<string, any>)
      : {};
  if (ledger) {
    const candidates = Object.entries(ledger)
      .filter(
        ([id, amt]) =>
          nonEmptyString(id) !== "" &&
          Number(amt) > 0 &&
          !Object.prototype.hasOwnProperty.call(processed, id)
      )
      .map(([id]) => id);
    if (candidates.length === 1) return candidates[0];
  }
  return "";
}

function resolveRefundFetcher(): ((refundId: string) => Promise<any>) | null {
  if (refundFetchOverride) return refundFetchOverride;
  try {
    const client = getRazorpayClient() as any;
    if (typeof client?.refunds?.fetch === "function") {
      return (refundId: string) => client.refunds.fetch(refundId);
    }
  } catch (err: any) {
    console.warn("[RefundPoll] Razorpay client unavailable:", err?.message || err);
  }
  return null;
}

/**
 * Settles a polled `processed` refund onto an order atomically, enforcing the
 * exact ledger/cap/obligation/operator-row/coupon/coin/push invariants of
 * `webhookHandler.ts`'s `refund.processed` branch — plus closing any matching
 * `captureFulfillment` (`refund_pending` / `refund_failed`) lane on the order.
 */
async function settlePolledProcessedRefund(args: {
  orderRef: any;
  orderId: string;
  paymentId: string;
  refundId: string;
  amountPaise: number;
  nowMs: number;
}): Promise<void> {
  const { orderRef, orderId, paymentId, refundId, amountPaise, nowMs } = args;

  const outcome = await (db as any).runTransaction(async (tx: any) => {
    const snap: any = await tx.get(orderRef);
    if (!snap?.exists) return { missingOrder: true as const };

    const data = (snap.data() || {}) as Record<string, any>;
    const recordedPaymentId =
      nonEmptyString(data?.payment?.razorpayPaymentId) ||
      nonEmptyString(data?.["payment.razorpayPaymentId"]) ||
      paymentId;

    const keyedRequestId = nonEmptyString(data?.refundKeyedReceipts?.[refundId]);
    const correlatedReqRef =
      keyedRequestId && recordedPaymentId && isSafeDocId(keyedRequestId)
        ? db
            .collection("payment_refund_requests")
            .doc(refundRequestDocIdFor(orderId, recordedPaymentId, keyedRequestId))
        : null;
    const correlatedReqSnap = correlatedReqRef ? await tx.get(correlatedReqRef) : null;
    const correlatedReqData =
      correlatedReqSnap && correlatedReqSnap.exists
        ? (correlatedReqSnap.data() as Record<string, any>)
        : null;

    const isLateCaptureKey = keyedRequestId.startsWith("latecap_");
    const cancelRowId =
      keyedRequestId === `cancel_refund_${orderId}` || isLateCaptureKey
        ? cancelRefundRequestId(orderId)
        : "";
    const reqRowDocId = keyedRequestId.replace(/^refundreq_/, "");
    const targetRowId = cancelRowId || (reqRowDocId !== keyedRequestId ? reqRowDocId : "");
    const correlatedRowRef =
      targetRowId && isSafeDocId(targetRowId)
        ? db.collection("refunds").doc(targetRowId)
        : null;
    const correlatedRowSnap = correlatedRowRef ? await tx.get(correlatedRowRef) : null;
    const correlatedRowData =
      correlatedRowSnap && correlatedRowSnap.exists
        ? (correlatedRowSnap.data() as Record<string, any>)
        : null;

    const priorProcessed: Record<string, number> =
      data?.settlementProcessedRefunds &&
      typeof data.settlementProcessedRefunds === "object" &&
      !Array.isArray(data.settlementProcessedRefunds)
        ? { ...(data.settlementProcessedRefunds as Record<string, number>) }
        : {};
    const prevProcessedAmount = Number(priorProcessed[refundId]) || 0;
    const reqStillPending =
      !!correlatedReqData &&
      correlatedReqData.orderId === orderId &&
      correlatedReqData.paymentId === recordedPaymentId &&
      String(correlatedReqData.status || "").toLowerCase() !== "completed" &&
      String(correlatedReqData.status || "").toLowerCase() !== "reconciliation_required";
    const rowStatusUpper = String(correlatedRowData?.status || "").toUpperCase();
    const rowStillPending =
      !!correlatedRowData &&
      correlatedRowData.orderId === orderId &&
      (!correlatedRowData.gatewayRefundId || correlatedRowData.gatewayRefundId === refundId) &&
      (cancelRowId
        ? rowStatusUpper === "PENDING" &&
          (correlatedRowData.paymentId === recordedPaymentId ||
            correlatedRowData.razorpayPaymentId === recordedPaymentId)
        : rowStatusUpper === "PENDING" || rowStatusUpper === "IN_FLIGHT");
    const rawGatePre =
      data?.captureFulfillment &&
      typeof data.captureFulfillment === "object" &&
      !Array.isArray(data.captureFulfillment)
        ? (data.captureFulfillment as Record<string, any>)
        : null;
    const matchesRefundTarget = (
      targetRefundId: unknown,
      targetPaymentId: unknown,
      allowPaymentFallback: boolean
    ): boolean => {
      const trimmedTargetRefundId = nonEmptyString(targetRefundId);
      if (trimmedTargetRefundId) {
        return trimmedTargetRefundId === refundId;
      }
      return (
        allowPaymentFallback &&
        recordedPaymentId !== "" &&
        nonEmptyString(targetPaymentId) === recordedPaymentId
      );
    };
    const ledgerPre =
      data.refundLedger &&
      typeof data.refundLedger === "object" &&
      !Array.isArray(data.refundLedger)
        ? (data.refundLedger as Record<string, any>)
        : {};
    const currentPendingIdPre = nonEmptyString(data?.refundPendingGatewayId);
    const keepOtherPendingPre =
      !!currentPendingIdPre &&
      currentPendingIdPre !== refundId &&
      ((Number(ledgerPre[currentPendingIdPre]) || 0) > 0 ||
        nonEmptyString(data?.refundId) === currentPendingIdPre);
    const capturedPaisePre =
      Number(data?.payment?.capturedAmountPaise) ||
      Number(data?.["payment.capturedAmountPaise"]) ||
      0;
    const hasCapturePre = Number.isFinite(capturedPaisePre) && capturedPaisePre > 0;
    const processedPre = processedRefundMap(priorProcessed, refundId, amountPaise);
    const processedTotalPre = Object.keys(processedPre).reduce(
      (sum, id) => sum + Math.max(Number(processedPre[id]) || 0, Number(ledgerPre[id]) || 0),
      0
    );
    const fullyRefundedPre =
      hasCapturePre &&
      (Object.keys(priorProcessed).length > 0 || amountPaise > 0) &&
      processedTotalPre >= capturedPaisePre &&
      !keepOtherPendingPre;
    const gatePendingPre =
      !!rawGatePre &&
      (rawGatePre.state === "refund_pending" || rawGatePre.state === "refund_failed") &&
      matchesRefundTarget(rawGatePre.refundId, rawGatePre.paymentId, fullyRefundedPre);
    const retryPendingPre =
      data?.lateCaptureRefundRetry &&
      typeof data.lateCaptureRefundRetry === "object" &&
      matchesRefundTarget(
        data.lateCaptureRefundRetry.pendingRefundId,
        data.lateCaptureRefundRetry.razorpayPaymentId,
        fullyRefundedPre
      ) &&
      data.lateCaptureRefundRetry.state !== "refunded";
    if (
      prevProcessedAmount >= amountPaise &&
      nonEmptyString(data?.refundStatus) !== "refund_pending" &&
      nonEmptyString(data?.refundPendingGatewayId) !== refundId &&
      !reqStillPending &&
      !rowStillPending &&
      !gatePendingPre &&
      !retryPendingPre
    ) {
      return {
        missingOrder: false as const,
        alreadySettled: true as const,
        overCapturedPaise: 0,
        refundWithoutCapture: false,
        notifyRefundProcessed: false,
        recipientUid: "",
        fullyRefunded: false,
        couponIntentId: null,
        promotedCaptureGate: false,
        paymentIdForGate: recordedPaymentId,
      };
    }

    const existingTotal = Number(data.refundedTotalPaise) || 0;
    const ledger: Record<string, number> =
      data.refundLedger &&
      typeof data.refundLedger === "object" &&
      !Array.isArray(data.refundLedger)
        ? { ...(data.refundLedger as Record<string, number>) }
        : {};
    const prevLedgerPaise =
      refundId in ledger ? Number(ledger[refundId]) || 0 : 0;
    if (amountPaise > prevLedgerPaise) {
      ledger[refundId] = amountPaise;
    }

    const scalarRefundId = nonEmptyString(data.refundId) || null;
    const scalarRefundPaise =
      typeof data.refundAmount === "number" && Number.isFinite(data.refundAmount)
        ? Math.round(data.refundAmount * 100)
        : 0;
    if (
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
    const nextTotal = Math.max(existingTotal, ledgerTotal);

    const processedMap = processedRefundMap(priorProcessed, refundId, amountPaise);

    const priorPushNotified: Record<string, number> =
      data.refundProcessedPushNotified &&
      typeof data.refundProcessedPushNotified === "object" &&
      !Array.isArray(data.refundProcessedPushNotified)
        ? { ...(data.refundProcessedPushNotified as Record<string, number>) }
        : {};
    const notifyRefundProcessed =
      amountPaise > 0 && !(refundId in priorPushNotified);
    if (notifyRefundProcessed) {
      priorPushNotified[refundId] = nowMs;
    }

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

    const priorObligationMap =
      data?.refundObligation &&
      typeof data.refundObligation === "object" &&
      !Array.isArray(data.refundObligation)
        ? (data.refundObligation as Record<string, any>)
        : {};
    const priorObligationStatus = String(priorObligationMap.status || "").toUpperCase();
    const obligationDecided =
      priorObligationStatus === "REJECTED" || priorObligationStatus === "WITHDRAWN";

    const currentPendingId = nonEmptyString(data?.refundPendingGatewayId);
    const otherPendingReservedPaise =
      currentPendingId && currentPendingId !== refundId
        ? Number(ledger[currentPendingId]) || 0
        : 0;
    // Mirror razorpay.service.ts: keep another open pending identity even when
    // its gateway echo was missing/0 (no ledger reservation yet).
    const keepOtherPendingIdentity =
      !!currentPendingId &&
      currentPendingId !== refundId &&
      (otherPendingReservedPaise > 0 ||
        nonEmptyString(data?.refundId) === currentPendingId);

    const processedTotalPaise = Object.keys(processedMap).reduce(
      (sum, id) =>
        sum + Math.max(Number(processedMap[id]) || 0, Number(ledger[id]) || 0),
      0
    );
    const hasProcessedMap =
      Object.keys(priorProcessed).length > 0 || amountPaise > 0;
    const fullyRefunded =
      hasCapture &&
      hasProcessedMap &&
      processedTotalPaise >= capturedPaise &&
      !keepOtherPendingIdentity;

    const settledStatusWord =
      hasCapture && nextTotal < capturedPaise
        ? "partially_refunded"
        : hasCapture
          ? "refunded"
          : "partially_refunded";

    // Sync compensation/late-capture lane only when this refund matches its
    // named refundId, or (when no refundId is recorded) settles the full capture.
    const rawGate =
      data?.captureFulfillment &&
      typeof data.captureFulfillment === "object" &&
      !Array.isArray(data.captureFulfillment)
        ? (data.captureFulfillment as Record<string, any>)
        : null;
    const gateMatchesThisRefund =
      !!rawGate &&
      (rawGate.state === "refund_pending" || rawGate.state === "refund_failed") &&
      matchesRefundTarget(rawGate.refundId, rawGate.paymentId, fullyRefunded);

    const retryMatchesThisRefund =
      data?.lateCaptureRefundRetry &&
      typeof data.lateCaptureRefundRetry === "object" &&
      matchesRefundTarget(
        data.lateCaptureRefundRetry.pendingRefundId,
        data.lateCaptureRefundRetry.razorpayPaymentId,
        fullyRefunded
      ) &&
      data.lateCaptureRefundRetry.state !== "refunded";

    await queueRefundCorrectionInTx(tx, orderId, data, refundId, processedMap);

    const priorPayment =
      data?.payment && typeof data.payment === "object" && !Array.isArray(data.payment)
        ? data.payment
        : {};

    tx.set(
      orderRef,
      {
        refundStatus: keepOtherPendingIdentity ? "refund_pending" : settledStatusWord,
        ...(keepOtherPendingIdentity ? {} : { refundId }),
        refundAmount: nextTotal / 100,
        refundedTotalPaise: nextTotal,
        refundLedger: ledger,
        refundProcessedPushNotified: priorPushNotified,
        settlementProcessedRefunds: processedMap,
        ...(keepOtherPendingIdentity
          ? {}
          : {
              refundPendingSince: FieldValue.delete(),
              refundPendingGatewayId: FieldValue.delete(),
            }),
        payment: {
          ...priorPayment,
          refundStatus: keepOtherPendingIdentity ? "pending" : settledStatusWord,
        },
        refundObligation: keepOtherPendingIdentity
          ? priorObligationMap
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
        ...(gateMatchesThisRefund
          ? {
              captureFulfillment: {
                ...rawGate,
                state: "refunded",
                refundId,
                atMs: nowMs,
              },
              captureFulfillmentState: "refunded",
            }
          : {}),
        ...(retryMatchesThisRefund
          ? {
              lateCaptureRefundRetry: {
                ...data.lateCaptureRefundRetry,
                state: "refunded",
                lastError: null,
                updatedAt: nowMs,
              },
            }
          : {}),
        ...(overCapturedPaise > 0 ? { refundOverCapturedPaise: overCapturedPaise } : {}),
        ...(overCapturedPaise > 0 || refundWithoutCapture || !hasCapture
          ? { refundNeedsReview: true }
          : {}),
        ...(!hasCapture ? { refundCaptureAmountUnknown: true } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    applyRefundToMonthlyFee(tx, orderRef, data, nextTotal);

    if (correlatedReqRef && correlatedReqData) {
      const reqTrusted =
        correlatedReqData.orderId === orderId &&
        correlatedReqData.paymentId === recordedPaymentId &&
        (correlatedReqData.refundRequestId === undefined ||
          correlatedReqData.refundRequestId === keyedRequestId) &&
        (correlatedReqData.refundId === undefined ||
          correlatedReqData.refundId === null ||
          correlatedReqData.refundId === refundId);
      const reqStatus = String(correlatedReqData.status || "").toLowerCase();
      const alreadyCompletedThisRefund =
        reqStatus === "completed" && correlatedReqData.refundId === refundId;
      if (reqTrusted && reqStatus !== "reconciliation_required" && !alreadyCompletedThisRefund) {
        tx.set(
          correlatedReqRef,
          {
            status: "completed",
            refundId,
            gatewayStatus: "processed",
            completedAt: nowMs,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    }

    if (correlatedRowRef && correlatedRowData) {
      const rowTrusted =
        correlatedRowData.orderId === orderId &&
        (correlatedRowData.gatewayRefundId === undefined ||
          correlatedRowData.gatewayRefundId === null ||
          correlatedRowData.gatewayRefundId === refundId);
      const priorRowStatus = String(correlatedRowData.status || "").toUpperCase();
      const rowHumanDecided =
        priorRowStatus === "REJECTED" || priorRowStatus === "WITHDRAWN";
      const rowAwaitingSettlement = cancelRowId
        ? priorRowStatus === "PENDING" &&
          (correlatedRowData.paymentId === recordedPaymentId ||
            correlatedRowData.razorpayPaymentId === recordedPaymentId)
        : priorRowStatus === "IN_FLIGHT" || priorRowStatus === "PENDING";

      if (rowTrusted && rowHumanDecided && !cancelRowId) {
        tx.set(
          correlatedRowRef,
          {
            refundAfterDecision: {
              gatewayRefundId: refundId,
              settledPaise:
                amountPaise > 0
                  ? amountPaise
                  : Number(correlatedRowData.amountPaise) || null,
              at: FieldValue.serverTimestamp(),
              note: "A refund was processed after this request was already decided — review required.",
            },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } else if (rowTrusted && rowAwaitingSettlement) {
        tx.set(
          correlatedRowRef,
          {
            status: "COMPLETED",
            gatewayStatus: "processed",
            gatewayRefundId: refundId,
            refundId,
            settledPaise:
              amountPaise > 0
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

    const recipientUid = nonEmptyString(data?.customerId) || nonEmptyString(data?.userId);

    return {
      missingOrder: false as const,
      overCapturedPaise,
      refundWithoutCapture,
      notifyRefundProcessed,
      recipientUid,
      fullyRefunded,
      couponIntentId: nonEmptyString(data?.couponIntentId) || null,
      promotedCaptureGate: gateMatchesThisRefund,
      paymentIdForGate: recordedPaymentId,
    };
  });

  if (outcome.missingOrder || (outcome as any).alreadySettled) return;

  if (outcome.overCapturedPaise > 0) {
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message: `Polled refund total exceeds recorded capture for order ${orderId} by ${outcome.overCapturedPaise} paise (refund ${refundId}) — manual review required`,
        orderId,
        razorpayPaymentId: outcome.paymentIdForGate || paymentId || undefined,
      },
      { snapshotId: `err_refund_poll_overcap_${orderId}_${refundId}` }
    ).catch(() => undefined);
  }
  if (outcome.refundWithoutCapture) {
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message: `Polled refund ${refundId} settled for order ${orderId} with no recorded capture — reconcile capture state`,
        orderId,
        razorpayPaymentId: outcome.paymentIdForGate || paymentId || undefined,
      },
      { snapshotId: `err_refund_poll_nocap_${orderId}_${refundId}` }
    ).catch(() => undefined);
  }

  if (outcome.promotedCaptureGate && outcome.paymentIdForGate) {
    try {
      const { retireRefundedCaptureOpsState } = await import("./captureRecovery");
      await retireRefundedCaptureOpsState(orderId, outcome.paymentIdForGate);
    } catch (err: any) {
      console.warn(
        `[RefundPoll] capture ops stand-down failed for order ${orderId}:`,
        err?.message || err
      );
    }
  }

  if (outcome.fullyRefunded) {
    try {
      const { settleCouponOnTerminalRefund } = await import("../coupons/couponAuthority");
      await settleCouponOnTerminalRefund(
        orderId,
        outcome.couponIntentId || undefined,
        nowMs,
        { refundProven: true }
      );
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Coupon settlement failed after polled FULL refund on order ${orderId} (${err?.message || err})`,
        orderId,
      }).catch(() => undefined);
    }
    try {
      const { restoreRedeemedCoins } = await import("../customers/customerCoins");
      await restoreRedeemedCoins({ orderId });
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Grill-Coins restore failed after polled FULL refund on order ${orderId} (${err?.message || err})`,
        orderId,
      }).catch(() => undefined);
    }
  }

  if (outcome.notifyRefundProcessed && outcome.recipientUid) {
    try {
      const amountRupees = amountPaise / 100;
      await dispatchCustomerAccountNotification({
        purpose: "orderUpdates",
        recipientUid: outcome.recipientUid,
        targetId: orderId,
        type: "refund_processed",
        title: "Refund processed",
        body: `₹${amountRupees} refund for your order is on its way (5–7 business days).`,
      });
    } catch {
      // Non-blocking: notification failure never fails settled money.
    }
  }
}

/**
 * Transitions a `refund_pending` compensation gate back to `refund_failed`
 * after `releaseFailedRefund` ran, so the capture recovery lane can retry it on
 * the next tick (instead of hitting `autoRefund`'s old pending replay shortcut).
 */
async function reopenCompensationGateAfterFailedPoll(args: {
  orderRef: any;
  refundId: string;
  gatewayReason: string;
  nowMs: number;
}): Promise<void> {
  const { orderRef, refundId, gatewayReason, nowMs } = args;
  try {
    await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(orderRef);
      if (!snap?.exists) return;
      const fresh = (snap.data() || {}) as Record<string, any>;
      const gate = fresh?.captureFulfillment;
      if (
        gate &&
        typeof gate === "object" &&
        gate.state === "refund_pending" &&
        gate.refundId === refundId
      ) {
        const nextGate: Record<string, any> = {
          ...gate,
          state: "refund_failed",
          atMs: nowMs,
          lastError: gatewayReason.slice(0, 300),
          refundId: FieldValue.delete(),
        };
        tx.set(
          orderRef,
          {
            captureFulfillment: nextGate,
            captureFulfillmentState: "refund_failed",
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      if (
        fresh?.lateCaptureRefundRetry &&
        typeof fresh.lateCaptureRefundRetry === "object" &&
        fresh.lateCaptureRefundRetry.state === "refund_pending" &&
        fresh.lateCaptureRefundRetry.pendingRefundId === refundId
      ) {
        tx.set(
          orderRef,
          {
            lateCaptureRefundRetry: {
              ...fresh.lateCaptureRefundRetry,
              state: "refund_failed",
              pendingRefundId: null,
              lastError: gatewayReason.slice(0, 300),
              updatedAt: nowMs,
            },
          },
          { merge: true }
        );
      }
    });
  } catch (err: any) {
    console.warn(
      `[RefundPoll] could not reopen capture gate for failed refund ${refundId}:`,
      err?.message || err
    );
  }
}

/**
 * Scheduled polling fallback for `refund_pending` refunds when `refund.processed`
 * / `refund.failed` webhooks cannot be delivered (e.g. webhook secret 401).
 * Bounded by `POLL_PENDING_REFUNDS_LIMIT` per tick with keyset cursor paging.
 */
export async function pollPendingGatewayRefunds(
  nowMs: number = Date.now()
): Promise<RefundPollStats> {
  const stats: RefundPollStats = {
    scanned: 0,
    settled: 0,
    failedReleased: 0,
    stillPending: 0,
    skipped: 0,
    failed: 0,
    dupCapSettled: 0,
    dupCapFailed: 0,
  };

  if (!db || typeof db.collection !== "function") return stats;

  // 1. Poll primary orders carrying `refundStatus == "refund_pending"`.
  const startedAfterOrder = await readCursor(REFUND_PENDING_ORDER_LANE);
  let orderDocs: any[] = [];
  let orderScanOk = false;
  try {
    let query: any = db
      .collection("orders")
      .where("refundStatus", "==", "refund_pending");
    if (typeof query?.orderBy === "function") {
      query = query.orderBy(FieldPath.documentId());
      if (startedAfterOrder && typeof query?.startAfter === "function") {
        query = query.startAfter(startedAfterOrder);
      }
    }
    if (typeof query?.limit === "function") {
      query = query.limit(POLL_PENDING_REFUNDS_LIMIT);
    }
    const snap = await query.get();
    orderDocs = Array.isArray(snap?.docs) ? snap.docs : [];
    orderScanOk = true;
  } catch (err: any) {
    console.warn(
      "[RefundPoll] orders refund_pending query failed — skipped this tick:",
      err?.message || err
    );
  }

  let fetchRefund: ((refundId: string) => Promise<any>) | null = null;
  if (orderDocs.length > 0) {
    fetchRefund = resolveRefundFetcher();
    if (!fetchRefund) {
      // Gateway client lacks `refunds.fetch` (e.g. legacy test stub without refund resource).
      orderDocs = [];
    }
  }

  const failedOrderIds = new Set<string>();
  if (orderScanOk && fetchRefund) {
    for (const doc of orderDocs) {
      const orderId = typeof doc?.id === "string" ? doc.id : "";
      if (!orderId) continue;
      stats.scanned += 1;
      try {
        const order = ((typeof doc.data === "function" ? doc.data() : doc) ||
          {}) as Record<string, any>;
        const refundId = resolvePendingRefundIdOf(order);
        if (!refundId) {
          stats.skipped += 1;
          continue;
        }
        const refundEntity = await withTimeout(
          Promise.resolve(fetchRefund(refundId)),
          REFUND_FETCH_TIMEOUT_MS
        );
        if (!refundEntity || typeof refundEntity !== "object") {
          stats.failed += 1;
          failedOrderIds.add(orderId);
          continue;
        }
        const entityId = nonEmptyString(refundEntity.id);
        if (entityId && entityId !== refundId) {
          stats.skipped += 1;
          continue;
        }
        const currency = nonEmptyString(refundEntity.currency).toUpperCase();
        if (currency && currency !== "INR") {
          await captureErrorSnapshot(
            {
              source: "payments",
              severity: "high",
              message: `Polled refund ${refundId} for order ${orderId} has non-INR currency ${currency} — manual review required`,
              orderId,
            },
            { snapshotId: `err_refund_poll_currency_${orderId}_${refundId}` }
          ).catch(() => undefined);
          stats.skipped += 1;
          continue;
        }
        const recordedPaymentId =
          nonEmptyString(order?.payment?.razorpayPaymentId) ||
          nonEmptyString(order?.["payment.razorpayPaymentId"]);
        const entityPaymentId = nonEmptyString(refundEntity.payment_id);
        if (recordedPaymentId && entityPaymentId && recordedPaymentId !== entityPaymentId) {
          await captureErrorSnapshot(
            {
              source: "payments",
              severity: "high",
              message: `Polled refund ${refundId} payment_id ${entityPaymentId} does not match order ${orderId} payment ${recordedPaymentId} — manual review required`,
              orderId,
            },
            { snapshotId: `err_refund_poll_mismatch_${orderId}_${refundId}` }
          ).catch(() => undefined);
          stats.skipped += 1;
          continue;
        }

        const status = nonEmptyString(refundEntity.status).toLowerCase();
        const paymentId = entityPaymentId || recordedPaymentId;

        if (status === "processed") {
          const amountPaise = Math.round(Number(refundEntity.amount) || 0);
          if (!Number.isFinite(Number(refundEntity.amount)) || amountPaise <= 0) {
            await captureErrorSnapshot(
              {
                source: "payments",
                severity: "high",
                message: `Polled processed refund ${refundId} for order ${orderId} has missing/zero amount — manual review required`,
                orderId,
              },
              { snapshotId: `err_refund_poll_amt_${orderId}_${refundId}` }
            ).catch(() => undefined);
            stats.skipped += 1;
            continue;
          }
          await settlePolledProcessedRefund({
            orderRef: doc.ref || db.collection("orders").doc(orderId),
            orderId,
            paymentId,
            refundId,
            amountPaise,
            nowMs,
          });
          stats.settled += 1;
        } else if (status === "failed") {
          const gatewayReason =
            nonEmptyString(refundEntity.error_description) ||
            nonEmptyString(refundEntity.error_reason) ||
            "gateway status failed";
          const release = await releaseFailedRefund({
            refundId,
            orderId,
            paymentId: paymentId || null,
            eventId: `poll_${refundId}`,
            gatewayReason,
          });
          const orderRef = doc.ref || db.collection("orders").doc(orderId);
          if (
            release.outcome === "released" ||
            release.outcome === "no_change" ||
            release.outcome === "already_released"
          ) {
            await reopenCompensationGateAfterFailedPoll({
              orderRef,
              refundId,
              gatewayReason,
              nowMs,
            });
          }
          if (
            release.outcome !== "order_not_found" &&
            release.outcome !== "unknown_order"
          ) {
            const freshOrderSnap = await orderRef.get().catch(() => null);
            await announceFailedRefund(
              release,
              {
                refundId,
                orderId,
                paymentId: paymentId || null,
                eventId: `poll_${refundId}`,
                gatewayReason,
              },
              freshOrderSnap && freshOrderSnap.exists ? freshOrderSnap.data() : order
            );
          }
          if (release.outcome === "released") {
            stats.failedReleased += 1;
          } else {
            stats.skipped += 1;
          }
        } else {
          stats.stillPending += 1;
        }
      } catch (err: any) {
        stats.failed += 1;
        failedOrderIds.add(orderId);
        console.warn(
          `[RefundPoll] polling failed for order ${orderId} — retried next tick:`,
          err?.message || err
        );
        // Stop before the failed order so the cursor resumes right at it next tick.
        break;
      }
    }

    if (orderDocs.length > 0 || startedAfterOrder) {
      await writeCursor(
        REFUND_PENDING_ORDER_LANE,
        computeResumeCursor(
          startedAfterOrder,
          orderDocs,
          orderDocs.length < POLL_PENDING_REFUNDS_LIMIT,
          failedOrderIds
        )
      );
    }
  }

  // 2. Poll pending duplicate-capture refunds (`duplicate_capture_refunds.state == "pending"`).
  const startedAfterDup = await readCursor(DUPCAP_REFUND_PENDING_LANE);
  let dupDocs: any[] = [];
  let dupScanOk = false;
  try {
    let query: any = db
      .collection(DUPLICATE_CAPTURE_REFUND_COLLECTION)
      .where("state", "==", "pending");
    if (typeof query?.orderBy === "function") {
      query = query.orderBy(FieldPath.documentId());
      if (startedAfterDup && typeof query?.startAfter === "function") {
        query = query.startAfter(startedAfterDup);
      }
    }
    if (typeof query?.limit === "function") {
      query = query.limit(POLL_PENDING_REFUNDS_LIMIT);
    }
    const snap = await query.get();
    dupDocs = Array.isArray(snap?.docs) ? snap.docs : [];
    dupScanOk = true;
  } catch (err: any) {
    console.warn(
      "[RefundPoll] duplicate_capture_refunds query failed — skipped this tick:",
      err?.message || err
    );
  }

  if (dupDocs.length > 0 && !fetchRefund) {
    fetchRefund = resolveRefundFetcher();
    if (!fetchRefund) dupDocs = [];
  }

  const failedDupIds = new Set<string>();
  if (dupScanOk && fetchRefund) {
    for (const doc of dupDocs) {
      const paymentId = typeof doc?.id === "string" ? doc.id : "";
      if (!paymentId) continue;
      stats.scanned += 1;
      try {
        const data = ((typeof doc.data === "function" ? doc.data() : doc) ||
          {}) as Record<string, any>;
        const refundId = nonEmptyString(data.refundId);
        if (!refundId) {
          stats.skipped += 1;
          continue;
        }
        const refundEntity = await withTimeout(
          Promise.resolve(fetchRefund(refundId)),
          REFUND_FETCH_TIMEOUT_MS
        );
        if (!refundEntity || typeof refundEntity !== "object") {
          stats.failed += 1;
          failedDupIds.add(paymentId);
          continue;
        }
        const entityId = nonEmptyString(refundEntity.id);
        if (entityId && entityId !== refundId) {
          stats.skipped += 1;
          continue;
        }
        const currency = nonEmptyString(refundEntity.currency).toUpperCase();
        if (currency && currency !== "INR") {
          await captureErrorSnapshot(
            {
              source: "payments",
              severity: "high",
              message: `Polled duplicate-capture refund ${refundId} for payment ${paymentId} has non-INR currency ${currency} — manual review required`,
              orderId: nonEmptyString(data.orderId) || undefined,
              razorpayPaymentId: paymentId,
            },
            { snapshotId: `err_dupcap_poll_currency_${paymentId}_${refundId}` }
          ).catch(() => undefined);
          stats.skipped += 1;
          continue;
        }
        const entityPaymentId = nonEmptyString(refundEntity.payment_id);
        if (entityPaymentId && entityPaymentId !== paymentId) {
          await captureErrorSnapshot(
            {
              source: "payments",
              severity: "high",
              message: `Polled duplicate-capture refund ${refundId} payment_id ${entityPaymentId} does not match payment ${paymentId} — manual review required`,
              orderId: nonEmptyString(data.orderId) || undefined,
              razorpayPaymentId: paymentId,
            },
            { snapshotId: `err_dupcap_poll_mismatch_${paymentId}_${refundId}` }
          ).catch(() => undefined);
          stats.skipped += 1;
          continue;
        }
        const status = nonEmptyString(refundEntity.status).toLowerCase();
        const rawEntityAmount = refundEntity.amount;
        const amountPaise =
          rawEntityAmount !== undefined && rawEntityAmount !== null
            ? Math.round(Number(rawEntityAmount))
            : Math.round(Number(data.amountPaise) || 0);
        const claimRef = doc.ref || db.collection(DUPLICATE_CAPTURE_REFUND_COLLECTION).doc(paymentId);
        const umpRef = db.collection("unmatched_payments").doc(`ump_term_${paymentId}`);
        if (status === "processed") {
          if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
            await captureErrorSnapshot(
              {
                source: "payments",
                severity: "high",
                message: `Polled processed duplicate-capture refund ${refundId} for payment ${paymentId} has missing/zero amount — manual review required`,
                orderId: nonEmptyString(data.orderId) || undefined,
                razorpayPaymentId: paymentId,
              },
              { snapshotId: `err_dupcap_poll_amt_${paymentId}_${refundId}` }
            ).catch(() => undefined);
            stats.skipped += 1;
            continue;
          }
          const applied = await (db as any).runTransaction(async (tx: any) => {
            const freshSnap = await tx.get(claimRef);
            if (!freshSnap?.exists) return false;
            const fresh = (freshSnap.data() || {}) as Record<string, any>;
            if (
              nonEmptyString(fresh.state) !== "pending" ||
              nonEmptyString(fresh.refundId) !== refundId
            ) {
              return false;
            }
            tx.set(
              claimRef,
              {
                state: "processed",
                refundId,
                amountPaise,
                leaseUntilMs: null,
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            tx.set(
              umpRef,
              {
                status: "auto_refunded",
                resolutionState: "auto_refunded",
                autoRefundState: "processed",
                autoRefundAttempted: true,
                autoRefundAccepted: true,
                refundId,
                autoRefundId: refundId,
                staffAction: null,
                resolvedAtMs: nowMs,
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            return true;
          });
          if (applied) stats.dupCapSettled += 1;
          else stats.skipped += 1;
        } else if (status === "failed") {
          const applied = await (db as any).runTransaction(async (tx: any) => {
            const freshSnap = await tx.get(claimRef);
            if (!freshSnap?.exists) return false;
            const fresh = (freshSnap.data() || {}) as Record<string, any>;
            if (
              nonEmptyString(fresh.state) !== "pending" ||
              nonEmptyString(fresh.refundId) !== refundId
            ) {
              return false;
            }
            tx.set(
              claimRef,
              {
                state: "manual_required",
                refundId,
                lastErrorCode: "gateway_refund_failed_poll",
                leaseUntilMs: null,
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            tx.set(
              umpRef,
              {
                reason: DUPLICATE_CAPTURE_PARK_REASON,
                status: "needs_review",
                autoRefundState: "manual_required",
                autoRefundAttempted: true,
                autoRefundBankFailed: true,
                refundId,
                autoRefundId: refundId,
                staffAction: "refund_second_capture",
                detail:
                  "Polled duplicate-capture refund failed at the gateway — manual refund required",
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            return true;
          });
          if (applied) {
            await captureErrorSnapshot({
              source: "payments",
              severity: "high",
              message: `Second-capture refund ${refundId} for payment ${paymentId} FAILED at gateway (detected on poll) — manual refund required`,
              orderId: nonEmptyString(data.orderId) || undefined,
              razorpayPaymentId: paymentId,
            }).catch(() => undefined);
            stats.dupCapFailed += 1;
          } else {
            stats.skipped += 1;
          }
        } else {
          stats.stillPending += 1;
        }
      } catch (err: any) {
        stats.failed += 1;
        failedDupIds.add(paymentId);
        console.warn(
          `[RefundPoll] duplicate-capture poll failed for ${paymentId}:`,
          err?.message || err
        );
      }
    }

    if (dupDocs.length > 0 || startedAfterDup) {
      await writeCursor(
        DUPCAP_REFUND_PENDING_LANE,
        computeResumeCursor(
          startedAfterDup,
          dupDocs,
          dupDocs.length < POLL_PENDING_REFUNDS_LIMIT,
          failedDupIds
        )
      );
    }
  }

  return stats;
}
