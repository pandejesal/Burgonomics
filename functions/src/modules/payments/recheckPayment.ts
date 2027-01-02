import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { z } from "zod";
import { getRazorpayClient } from "./razorpayClient";
import { isOrderOwnedByCanonicalUid } from "../orders/orderOwnership";
import {
  hasCapturedPayment,
  hasServerPaymentChannel,
  isOnlineCustomerOrder,
  isUnpaidCancelSafeToMarkFailed,
} from "../orders/paymentGate";

/**
 * Authoritative NON-CAPTURE payment recheck for a customer's own online draft.
 *
 * Closing Razorpay Checkout, switching to a UPI app and back, or a stalled
 * checkout SDK must never lock Pay forever — and must NEVER unlock a second
 * payment when money actually moved. This service asks Razorpay for the
 * payment list of EVERY gateway order bound to the internal order:
 *   - any `captured` / `refunded` payment   -> `{ outcome: "paid" }` (NO write:
 *     webhook / capture-recovery owns paid truth);
 *   - else any `authorized` / `created` (or unknown non-failed) status ->
 *     `{ outcome: "pending" }` (no write, never fail a live attempt);
 *   - else (zero payment records, or EVERY record is `failed`) -> write the
 *     exact `payment.failed` webhook patch inside one guarded transaction so
 *     `retireOnlineDraft` / the expiry sweep treat the draft identically to a
 *     real webhook failure, and return `{ outcome: "uncaptured" }`.
 *
 * Every failure (gateway timeout/rejection, malformed response, unreadable or
 * truncated intent binding, unconfigured Razorpay client) fails CLOSED with a
 * 503 typed refusal and ZERO Firestore writes.
 */

export const recheckPaymentSchema = z
  .object({ orderId: z.string().trim().min(1).max(128) })
  .strict();

export type RecheckPaymentRequest = z.infer<typeof recheckPaymentSchema>;

export type RecheckPaymentOutcome = "paid" | "pending" | "uncaptured";

export interface RecheckDraftPaymentParams {
  db: any;
  customerId: string;
  internalOrderId: string;
  nowMs?: number;
  getRazorpayClient?: () => any;
  /**
   * When true, if Razorpay reports a `captured` payment for an unconfirmed
   * draft whose foreground verify/webhook never landed, run the guarded
   * capture-confirmation/compensation path before returning `{ outcome: "paid" }`.
   * Defaults to `false` to preserve read-only recheck callers/contracts.
   */
  confirmIfCaptured?: boolean;
}

export interface RecheckDraftPaymentResult {
  outcome: RecheckPaymentOutcome;
  orderId: string;
}

export interface RecheckError extends Error {
  statusCode: number;
  code: string;
}

/**
 * Typed service refusal. `statusCode` (400..599) is what
 * `httpErrors.isServiceRefusal` checks, and `respondRouteError` passes
 * `message` + `extra.code` through when the route passes
 * `extra: { ...(err?.code ? { code: err.code } : {}) }`. Never set
 * `providerOrigin` here — these are OUR authored refusals, not provider text.
 */
export function recheckError(
  statusCode: number,
  code: string,
  message: string
): RecheckError {
  const err = new Error(message) as RecheckError;
  err.name = "RecheckPaymentError";
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/** Bounded intent paging (mirrors expireUnpaidOrders) and recheck fan-out cap. */
const INTENT_PAGE_SIZE = 100;
const INTENT_MAX_PAGES = 10;
const MAX_GATEWAY_ORDER_IDS = 5;

/** Total gateway budget per recheck (<= 8s) and per-call ceiling. */
const TOTAL_GATEWAY_BUDGET_MS = 8_000;
const PER_CALL_TIMEOUT_MS = 3_500;

interface GatewayOrderIdBinding {
  gatewayOrderIds: string[];
  intentDocCount: number;
}

function nonEmptyTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Collects ALL Razorpay order ids bound to this internal order:
 * `payment_intents` (paged keyset on document id, newest `createdAtMs` first)
 * plus `order.payment.razorpayOrderId` and `order.razorpayOrderId`.
 *
 * Fails closed (503 RECHECK_BINDING_UNAVAILABLE) when a page cannot be read,
 * when a page is still full at the paging bound (partial binding), or when the
 * distinct gateway order count exceeds MAX_GATEWAY_ORDER_IDS — a partial check
 * must never masquerade as proof of non-payment.
 */
export async function collectBoundGatewayOrderIds(
  firestoreDb: any,
  internalOrderId: string,
  order: Record<string, any>
): Promise<GatewayOrderIdBinding> {
  const entries: Array<{ razorpayOrderId: string; createdAtMs: number }> = [];
  let intentDocCount = 0;
  let cursorId = "";
  let exhaustedCleanly = false;

  for (let page = 0; page < INTENT_MAX_PAGES; page += 1) {
    try {
      let query: any = firestoreDb
        .collection("payment_intents")
        .where("orderId", "==", internalOrderId);
      const canPage =
        typeof query?.orderBy === "function" &&
        typeof query?.startAfter === "function";
      if (canPage) {
        query = query.orderBy(FieldPath.documentId());
        if (cursorId) query = query.startAfter(cursorId);
      } else if (cursorId) {
        exhaustedCleanly = true;
        break;
      }
      if (typeof query?.limit === "function") query = query.limit(INTENT_PAGE_SIZE);

      const snap = await query.get();
      const docs = Array.isArray(snap?.docs) ? snap.docs : [];
      intentDocCount += docs.length;

      for (const doc of docs) {
        const data = typeof doc?.data === "function" ? doc.data() : doc;
        const rzpOrderId = nonEmptyTrimmed(data?.razorpayOrderId);
        if (!rzpOrderId) continue;
        entries.push({
          razorpayOrderId: rzpOrderId,
          createdAtMs: typeof data?.createdAtMs === "number" ? data.createdAtMs : 0,
        });
      }

      if (!canPage || docs.length < INTENT_PAGE_SIZE) {
        exhaustedCleanly = true;
        break;
      }
      const lastId = nonEmptyTrimmed(docs[docs.length - 1]?.id);
      if (!lastId) {
        // Full page with no usable cursor key: cannot prove we reached the end.
        break;
      }
      cursorId = lastId;
    } catch {
      throw recheckError(
        503,
        "RECHECK_BINDING_UNAVAILABLE",
        "Payment status could not be verified right now. Please retry shortly."
      );
    }
  }

  if (!exhaustedCleanly) {
    throw recheckError(
      503,
      "RECHECK_BINDING_UNAVAILABLE",
      "Payment status could not be verified right now. Please retry shortly."
    );
  }

  entries.sort((a, b) => b.createdAtMs - a.createdAtMs);
  const orderedCandidates = [
    nonEmptyTrimmed(order?.payment?.razorpayOrderId),
    nonEmptyTrimmed(order?.razorpayOrderId),
    ...entries.map((entry) => entry.razorpayOrderId),
  ].filter(Boolean);

  const seen = new Set<string>();
  const gatewayOrderIds: string[] = [];
  for (const id of orderedCandidates) {
    if (seen.has(id)) continue;
    seen.add(id);
    gatewayOrderIds.push(id);
  }

  if (gatewayOrderIds.length > MAX_GATEWAY_ORDER_IDS) {
    throw recheckError(
      503,
      "RECHECK_BINDING_UNAVAILABLE",
      "Payment status could not be verified right now. Please retry shortly."
    );
  }

  return { gatewayOrderIds, intentDocCount };
}

export function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("gateway call deadline exceeded"));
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

/**
 * Fetches and validates Razorpay's payment list for one gateway order.
 * Accepts `{ items: [...] }` (SDK shape) or a bare array; anything else, or any
 * entry without a string `status`, throws (unknown, never an empty list).
 */
export async function fetchGatewayOrderPayments(
  razorpay: any,
  razorpayOrderId: string,
  timeoutMs: number
): Promise<any[]> {
  const extractItems = (res: any): any[] => {
    const items = Array.isArray(res)
      ? res
      : Array.isArray(res?.items)
        ? res.items
        : null;
    if (items === null) {
      throw new Error("unrecognised payment-list response shape");
    }
    for (const payment of items) {
      if (
        !payment ||
        typeof payment !== "object" ||
        typeof payment.status !== "string"
      ) {
        throw new Error("payment-list entry missing status");
      }
    }
    return items;
  };

  if (typeof razorpay?.orders?.fetchPayments === "function") {
    return extractItems(
      await withDeadline(
        Promise.resolve(razorpay.orders.fetchPayments(razorpayOrderId)),
        timeoutMs
      )
    );
  }
  if (typeof razorpay?.payments?.all === "function") {
    return extractItems(
      await withDeadline(
        Promise.resolve(
          razorpay.payments.all({ order_id: razorpayOrderId, count: 100 })
        ),
        timeoutMs
      )
    );
  }
  throw new Error("Razorpay payment listing unavailable");
}

function orderStatusCodeOf(order: Record<string, any>): string {
  const raw =
    typeof order?.status === "string" ? order.status : order?.status?.code;
  return String(raw ?? "").trim().toUpperCase();
}

function paymentStatusListOf(order: Record<string, any>): string[] {
  return [order?.payment?.status, order?.["payment.status"], order?.paymentStatus]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim().toLowerCase());
}

/**
 * Transactional predicate for stamping the failed-payment patch. Re-verified
 * on the FRESH snapshot so a capture marker (or POS advancement, hold,
 * reconciliation or ownership change) committed after our gateway read wins
 * and the failed write is abandoned.
 */
function isStillUnpaidDraftSafeToFail(
  order: Record<string, any>,
  customerId: string,
  nowMs: number
): boolean {
  if (!order || typeof order !== "object") return false;
  if (!isOrderOwnedByCanonicalUid(order, customerId)) return false;
  if (!isOnlineCustomerOrder(order)) return false;

  const statusCode = orderStatusCodeOf(order);
  if (statusCode !== "PLACED" && statusCode !== "PENDING") return false;
  if (order?.status && typeof order.status === "object" && order.status.terminal === true) {
    return false;
  }

  // Payment statuses may only be unpaid draft states (never authorized/held).
  if (
    paymentStatusListOf(order).some(
      (status) => status !== "" && status !== "pending" && status !== "failed"
    )
  ) {
    return false;
  }

  // Explicit capture / reconciliation / payment-id markers (also covered by
  // isUnpaidCancelSafeToMarkFailed; stated explicitly as defence in depth).
  if (order?.payment?.razorpayPaymentId || order?.["payment.razorpayPaymentId"]) {
    return false;
  }
  if (order?.payment?.capturedAmountPaise || order?.capturedAmountPaise) {
    return false;
  }
  if (order?.reconciliation !== null && order?.reconciliation !== undefined) {
    return false;
  }
  if (
    order?.["reconciliation.state"] !== null &&
    order?.["reconciliation.state"] !== undefined
  ) {
    return false;
  }
  if (hasServerPaymentChannel(order) || hasCapturedPayment(order)) return false;

  return isUnpaidCancelSafeToMarkFailed(order, nowMs);
}

export async function recheckDraftPayment(
  params: RecheckDraftPaymentParams
): Promise<RecheckDraftPaymentResult> {
  const { db: firestoreDb, customerId, internalOrderId } = params;
  const nowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs)
      ? params.nowMs
      : Date.now();

  if (
    !firestoreDb ||
    typeof firestoreDb.collection !== "function" ||
    typeof firestoreDb.runTransaction !== "function"
  ) {
    throw recheckError(
      503,
      "RECHECK_UNAVAILABLE",
      "Payment status check is temporarily unavailable. Please retry shortly."
    );
  }
  if (
    typeof customerId !== "string" ||
    !customerId ||
    typeof internalOrderId !== "string" ||
    !internalOrderId.trim()
  ) {
    throw recheckError(400, "INVALID_ORDER_ID", "A valid orderId is required.");
  }

  const orderRef = firestoreDb.collection("orders").doc(internalOrderId);
  const snap = await orderRef.get();
  if (!snap?.exists) {
    throw recheckError(404, "ORDER_NOT_FOUND", "Order not found.");
  }
  const order = snap.data() as Record<string, any>;

  if (!isOrderOwnedByCanonicalUid(order, customerId)) {
    throw recheckError(
      403,
      "ORDER_FORBIDDEN",
      "You do not have permission to check this order's payment."
    );
  }

  // Non-online (COD / cash / walk-in) orders are NEVER touched by recheck.
  // Chosen contract: 400 RECHECK_NOT_ONLINE (no Firestore write, never unlocks
  // cash flow and never mutates a cash order).
  if (!isOnlineCustomerOrder(order)) {
    throw recheckError(
      400,
      "RECHECK_NOT_ONLINE",
      "Payment recheck is only available for online Razorpay payments."
    );
  }

  const binding = await collectBoundGatewayOrderIds(
    firestoreDb,
    internalOrderId,
    order
  );

  // Intent docs exist but carry NO usable gateway order id: a payment attempt
  // BEGAN whose gateway identity we cannot read. Never mark that failed.
  if (binding.gatewayOrderIds.length === 0 && binding.intentDocCount > 0) {
    return { outcome: "pending", orderId: internalOrderId };
  }

  const allPayments: any[] = [];
  const gatewayOrderHintByPayment = new WeakMap<object, string>();
  if (binding.gatewayOrderIds.length > 0) {
    let razorpay: any = null;
    try {
      razorpay = params.getRazorpayClient
        ? params.getRazorpayClient()
        : getRazorpayClient();
    } catch {
      razorpay = null;
    }
    if (!razorpay) {
      throw recheckError(
        503,
        "RECHECK_UNAVAILABLE",
        "Payment verification is temporarily unavailable. Please retry shortly."
      );
    }

    const startedWallMs = Date.now();
    for (const razorpayOrderId of binding.gatewayOrderIds) {
      const remainingMs =
        TOTAL_GATEWAY_BUDGET_MS - (Date.now() - startedWallMs);
      if (remainingMs <= 0) {
        if (hasCapturedOrRefunded(allPayments)) {
          return await finalizePaidRecheck({
            params,
            order,
            allPayments,
            gatewayOrderHintByPayment,
          });
        }
        throw recheckError(
          503,
          "RECHECK_GATEWAY_UNAVAILABLE",
          "We could not confirm your payment status with the bank yet. Please retry shortly."
        );
      }
      const timeoutMs = Math.max(
        1,
        Math.min(PER_CALL_TIMEOUT_MS, remainingMs)
      );
      let items: any[];
      try {
        items = await fetchGatewayOrderPayments(
          razorpay,
          razorpayOrderId,
          timeoutMs
        );
      } catch {
        // A gateway fetch failure / timeout / malformed shape is UNKNOWN. It
        // NEVER triggers a Firestore write. Positive capture proof already
        // observed on another bound order still stands.
        if (hasCapturedOrRefunded(allPayments)) {
          return await finalizePaidRecheck({
            params,
            order,
            allPayments,
            gatewayOrderHintByPayment,
          });
        }
        throw recheckError(
          503,
          "RECHECK_GATEWAY_UNAVAILABLE",
          "We could not confirm your payment status with the bank yet. Please retry shortly."
        );
      }
      for (const item of items) {
        if (item && typeof item === "object") {
          gatewayOrderHintByPayment.set(item, razorpayOrderId);
        }
      }
      allPayments.push(...items);
    }
  }

  // 1) Money moved (captured, or captured-then-refunded): paid. Confirm & KOT
  //    if opted in (HTTP route) so missed verify/webhook never strands a payer;
  //    otherwise keep the non-writing paid response.
  if (hasCapturedOrRefunded(allPayments)) {
    return await finalizePaidRecheck({
      params,
      order,
      allPayments,
      gatewayOrderHintByPayment,
    });
  }

  // 2) Any non-terminal in-flight attempt (authorized, created) OR any
  //    unrecognised non-failed status: pending, no write. Only `failed` is
  //    positively terminal-uncaptured.
  const everyRecordFailed = allPayments.every(
    (payment) => String(payment.status).trim().toLowerCase() === "failed"
  );
  if (!everyRecordFailed) {
    return { outcome: "pending", orderId: internalOrderId };
  }

  // 3) Zero records OR every record failed -> mirror webhookHandler.ts's
  //    `payment.failed` field patch inside ONE guarded transaction so draft
  //    retirement (`retireOnlineDraft`) and unpaid expiry read it identically.
  const lastFailedPaymentId = lastFailedPaymentIdOf(allPayments);
  const outcome = await firestoreDb.runTransaction(async (tx: any) => {
    const freshSnap = await tx.get(orderRef);
    if (!freshSnap?.exists) {
      return { outcome: "pending" as RecheckPaymentOutcome, orderId: internalOrderId };
    }
    const fresh = freshSnap.data() as Record<string, any>;
    if (!isStillUnpaidDraftSafeToFail(fresh, customerId, nowMs)) {
      return { outcome: "pending" as RecheckPaymentOutcome, orderId: internalOrderId };
    }

    const stamp = FieldValue.serverTimestamp();
    const existingPayment =
      fresh?.payment &&
      typeof fresh.payment === "object" &&
      !Array.isArray(fresh.payment)
        ? fresh.payment
        : {};
    const patch = {
      paymentStatus: "failed",
      "payment.status": "failed",
      // Keep the nested object the apps read in sync with the dotted field,
      // matching webhookHandler.ts's payment.failed write verbatim.
      payment: {
        ...existingPayment,
        status: "failed",
        ...(lastFailedPaymentId ? { lastFailedPaymentId } : {}),
        failedAt: stamp,
      },
      updatedAt: stamp,
    };
    tx.set(orderRef, patch, { merge: true });
    return {
      outcome: "uncaptured" as RecheckPaymentOutcome,
      orderId: internalOrderId,
    };
  });

  return outcome;
}

async function finalizePaidRecheck(args: {
  params: RecheckDraftPaymentParams;
  order: Record<string, any>;
  allPayments: any[];
  gatewayOrderHintByPayment: WeakMap<object, string>;
}): Promise<RecheckDraftPaymentResult> {
  const { params, order, allPayments, gatewayOrderHintByPayment } = args;
  if (params.confirmIfCaptured === true) {
    const recordedId = nonEmptyTrimmed(
      order?.payment?.razorpayPaymentId ??
        order?.["payment.razorpayPaymentId"] ??
        order?.payment?.capturedPaymentId
    );
    const capturedPayments = allPayments
      .filter(
        (payment) =>
          String(payment?.status ?? "").trim().toLowerCase() === "captured"
      )
      .sort((a, b) => {
        const aPrimary = recordedId && nonEmptyTrimmed(a?.id) === recordedId ? 0 : 1;
        const bPrimary = recordedId && nonEmptyTrimmed(b?.id) === recordedId ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;
        return (Number(a?.created_at) || 0) - (Number(b?.created_at) || 0);
      });
    if (capturedPayments.length > 0) {
      try {
        const { recoverCapturedGatewayPayment } = await import("./razorpay.service");
        for (const captured of capturedPayments) {
          const hintOrderId =
            nonEmptyTrimmed(captured?.order_id) ||
            (captured && typeof captured === "object"
              ? gatewayOrderHintByPayment.get(captured) || ""
              : "");
          await recoverCapturedGatewayPayment({
            orderId: params.internalOrderId,
            razorpayOrderId: hintOrderId || null,
            payment: captured,
            source: "recheck_payment",
          });
        }
      } catch (err: any) {
        console.warn(
          `[RecheckPayment] captured-payment recovery failed for ${params.internalOrderId} — keeping paid outcome:`,
          err?.message || err
        );
        try {
          const { captureErrorSnapshot } = await import("../../core/errors");
          await captureErrorSnapshot({
            source: "payments",
            severity: "high",
            message: `recheckPayment saw a captured payment for order ${params.internalOrderId} but inline confirmation failed — capture recovery must finish it (${err?.message || err})`,
            orderId: params.internalOrderId,
            errorStack: err?.stack,
          });
        } catch {
          // Best-effort snapshot only; customer still receives paid outcome.
        }
      }
    }
  }
  return { outcome: "paid", orderId: params.internalOrderId };
}

function hasCapturedOrRefunded(payments: any[]): boolean {
  return payments.some((payment) => {
    const status = String(payment?.status ?? "").trim().toLowerCase();
    return status === "captured" || status === "refunded";
  });
}

function lastFailedPaymentIdOf(payments: any[]): string | null {
  for (const payment of payments) {
    if (
      String(payment?.status ?? "").trim().toLowerCase() === "failed" &&
      typeof payment?.id === "string" &&
      payment.id.trim()
    ) {
      return payment.id.trim();
    }
  }
  return null;
}
