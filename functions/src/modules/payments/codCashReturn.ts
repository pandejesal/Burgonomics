import { FieldValue } from "firebase-admin/firestore";
import { db as defaultDb } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { assertOrderBranchAccess, type StaffCaller } from "../../core/middleware";
import { writeAuditLog } from "../audit/auditLog";
import { refundedPaiseOf } from "../orders/cancelRefundObligation";
import { resolveCashAmount } from "../settlements/cashEvidence";
import { queueCodCashReturnCorrectionInTx } from "./settlementCaptureRecovery";

/**
 * Delivered-COD cash hand-back: the branch physically returned collected cash
 * to the customer, and this records that fact so settlement stops commissioning
 * money the branch no longer holds. There is NO gateway call and NO gateway
 * id — a COD order has no Razorpay payment to refund through, which is why the
 * ticket/Razorpay paths refuse it. Staff record the hand-back here instead.
 *
 * The order receipt fields written here are the SAME ones the counter-UPI
 * return writes and `refundedPaiseOf` (cancelRefundObligation) reads:
 * `refundedTotalPaise` (cumulative) and `refundLedger[refundId]` (accumulating
 * per row id). `summarizeSettlementOrders` reads the processed-refund total
 * for online orders; a cash order carries no processed-refund map, so its
 * fallback is this same cumulative scalar — the COD cash branch now deducts
 * it with the identical kept-ratio accounting (see settlementMath).
 *
 * Replay identity is STATE, not amount: the key is (orderId,
 * outstandingBeforePaise, returnedPaise). Two distinct partial returns of the
 * SAME paise against different outstanding balances both apply — when the
 * caller says which state it is returning against; an exact replay of a
 * recorded state returns the original result and writes nothing (nor an
 * audit row). Retries therefore carry the state from the first response
 * (`expectedOutstandingPaise`, its alias, or the state-shaped
 * `X-Idempotency-Key`), exactly like the counter-UPI client contract.
 *
 * Fail closed on ambiguous retries: a STATELESS retry of an amount already
 * recorded is indistinguishable from a legitimate second equal partial, so
 * it is refused (`COD_CASH_RETURN_STATE_REQUIRED`, 409) instead of minting a
 * second return and double-reducing the commission base. The caller re-reads
 * the outstanding from the error/response and resends WITH the state — an
 * exact replay then no-ops, and a new partial applies. Orders that predate
 * the order-level history map are covered by the same refusal: with no map
 * to prove otherwise, ANY stateless call on an order already showing a cash
 * return (cumulative scalar or ledger total > 0) demands the state.
 */

/** Completed hand-over states — the same set settlement counts cash under. */
const CASH_COMPLETED_STATUSES = new Set([
  "delivered",
  "completed",
  "complete",
  "picked_up",
  "pickedup",
  "handed_over",
  "closed",
]);

const DOCUMENT_ID = /^[A-Za-z0-9_-]+$/;
const MAX_DOCUMENT_ID_LENGTH = 128;
/** Mirrors the route schema cap; the service repeats it for direct callers. */
const MAX_REASON_LENGTH = 64;

export interface RecordCodCashReturnParams {
  orderId: string;
  returnedPaise: number;
  /** Short bounded staff reason (required, recorded on the row + audit). */
  reason: string;
  note?: string;
  /**
   * Optional client-named row id. When supplied, successive partial returns
   * accumulate under this one `refunds/{id}` row (and its single ledger
   * entry), exactly like the counter-UPI deterministic row. When omitted the
   * server derives `cash_return_{orderId}_{outstandingBefore}_{amount}`.
   */
  refundId?: string;
  /** Canonical state part of the replay identity, echoed from a prior response. */
  expectedOutstandingPaise?: number;
  /** Alias for expectedOutstandingPaise. */
  outstandingBeforePaise?: number;
  caller?: StaffCaller;
  processedBy?: string;
  db?: any;
}

export interface CodCashReturnResult {
  success: true;
  refundId: string;
  orderId: string;
  returnedPaise: number;
  reason: string;
  /** Outstanding BEFORE this return — the state part of the replay identity. */
  outstandingBeforePaise: number;
  /** Still owed AFTER this return; 0 when `fullyReturned` is true. */
  outstandingPaise: number;
  fullyReturned: boolean;
}

interface TransactionOutcome {
  result: CodCashReturnResult;
  audit: boolean;
  orderId: string;
  branchId: string | null;
}

function fail(code: string, message: string, status: number): never {
  throw serviceError(code, message, status);
}

/** Same receipt math as `num()` in refundedPaiseOf — positive integer paise. */
function paise(value: any): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The outstanding-after amount to report for a REPLAY (W2-R5-F3).
 *
 * Entries written by the current code carry `outstandingPaise`; a legacy row
 * written before that field existed does not, and `Number(undefined)` is NaN.
 * A NaN must never travel back to a client as a money amount, so fall back to
 * the same in-transaction evidence the forward path uses:
 * `max(0, collectedPaise - refunds now recorded)`. At replay time the recorded
 * refunds already include this return, so the result is exactly the
 * outstanding-after of the replayed segment — derived, never guessed from the
 * client's claim.
 */
function replayOutstandingPaise(
  entry: any,
  collectedPaise: number,
  refundedNowPaise: number
): number {
  const recorded = Number(entry?.outstandingPaise);
  if (Number.isFinite(recorded) && recorded >= 0) return Math.round(recorded);
  return Math.max(0, Math.round(collectedPaise) - Math.round(refundedNowPaise));
}

function statusCodeOf(order: any): string {
  const raw = order?.status;
  const code = typeof raw === "string" ? raw : raw?.code;
  return String(code || "").trim().toLowerCase();
}

/** The deterministic row id from (orderId, cumulative/outstanding state, amount). */
export function codCashReturnId(
  orderId: string,
  outstandingBeforePaise: number,
  returnedPaise: number
): string {
  const safe = String(orderId || "").replace(/[^A-Za-z0-9_-]/g, "_");
  return `cash_return_${safe}_${outstandingBeforePaise}_${returnedPaise}`;
}

/**
 * Reads the OUTSTANDING-BEFORE state from a replay key shaped like the
 * deterministic id `cash_return_<orderId>_<outstandingBeforePaise>_<returnedPaise>`
 * (the client sends the first response's refundId back as the header). Amount
 * alone is never an idempotency key: the same paise can be returned twice
 * against different outstanding balances.
 */
export function cashReturnStateFromHeader(orderId: string, key?: string): number | undefined {
  if (typeof key !== "string" || !key) return undefined;
  const safe = String(orderId || "").replace(/[^A-Za-z0-9_-]/g, "_");
  const prefix = `cash_return_${safe}_`;
  if (!key.startsWith(prefix)) return undefined;
  const match = /^(\d+)_(\d+)$/.exec(key.slice(prefix.length));
  if (!match) return undefined;
  const state = Number(match[1]);
  return Number.isSafeInteger(state) && state >= 0 ? state : undefined;
}

function tenderMethodOf(order: any): string {
  return String(
    order?.payment?.method ?? order?.paymentMethod ?? order?.orderPaymentMethod ?? ""
  )
    .trim()
    .toLowerCase();
}

/**
 * A recordable COD/cash order: never a gateway capture and never the
 * counter-UPI till tender. Proven by the server-written `paymentChannel:
 * "cash"` marker, a server-stamped cash collection (`cashCollectedPaise` or a
 * server `receiptEvidence` cash stamp), or — for legacy rows predating the
 * marker — a cod/cash tender with a server-readable collected amount. A bare
 * client "cod" label on an online/counter-UPI order earns nothing here.
 */
export function isRecordableCodCashOrder(
  order: any,
  resolvedCollectedPaise: number | null
): boolean {
  if (!order || typeof order !== "object") return false;
  if (order.paymentChannel === "razorpay") return false;
  if (isPlainObject(order.receiptEvidence) && order.receiptEvidence.kind === "counter_upi") {
    return false;
  }
  if (order.paymentChannel === "cash") return true;
  const tender = tenderMethodOf(order);
  if (tender !== "cod" && tender !== "cash") return false;
  const stamped = Number(order.cashCollectedPaise);
  if (Number.isSafeInteger(stamped) && stamped > 0) return true;
  const evidence = order.receiptEvidence;
  if (isPlainObject(evidence) && evidence.kind === "cash" && evidence.by === "server") return true;
  return resolvedCollectedPaise !== null && resolvedCollectedPaise > 0;
}

/**
 * Records cash handed back on ONE delivered COD order and returns the receipt.
 * One transaction reads the order (+ refund row), re-proves branch scope, cash
 * tender, delivered state and outstanding amount, then writes the shared
 * receipt fields, the COMPLETED `refunds/{id}` row and (outside the
 * transaction, only on a fresh write) the audit row. Over-amounts, non-cash
 * orders and not-delivered orders are refused with typed errors and write
 * nothing.
 */
export async function recordCodCashReturn(
  params: RecordCodCashReturnParams
): Promise<CodCashReturnResult> {
  // Boundary checks repeated here so a direct service caller cannot bypass the
  // route schema (same defence-in-depth as the counter-return method check).
  const orderId = typeof params.orderId === "string" ? params.orderId.trim() : "";
  if (!orderId || orderId.length > MAX_DOCUMENT_ID_LENGTH || !DOCUMENT_ID.test(orderId)) {
    fail(
      "COD_CASH_RETURN_ORDER_ID_INVALID",
      "orderId is required and must be a plain document id.",
      400
    );
  }
  const suppliedRefundId =
    typeof params.refundId === "string" && params.refundId.trim() ? params.refundId.trim() : null;
  if (
    suppliedRefundId &&
    (suppliedRefundId.length > MAX_DOCUMENT_ID_LENGTH || !DOCUMENT_ID.test(suppliedRefundId))
  ) {
    fail(
      "COD_CASH_RETURN_REFUND_ID_INVALID",
      "refundId must be a plain document id when supplied.",
      400
    );
  }
  if (!Number.isSafeInteger(params.returnedPaise) || params.returnedPaise <= 0) {
    fail(
      "COD_CASH_RETURN_AMOUNT_INVALID",
      "returnedPaise is required and must be a positive integer amount in paise.",
      400
    );
  }
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (!reason || reason.length > MAX_REASON_LENGTH) {
    fail(
      "COD_CASH_RETURN_REASON_INVALID",
      `reason is required and must be at most ${MAX_REASON_LENGTH} characters.`,
      400
    );
  }
  const canonicalState = params.expectedOutstandingPaise;
  const aliasState = params.outstandingBeforePaise;
  const hasCanonicalState =
    typeof canonicalState === "number" && Number.isSafeInteger(canonicalState) && canonicalState >= 0;
  const hasAliasState =
    typeof aliasState === "number" && Number.isSafeInteger(aliasState) && aliasState >= 0;
  if (hasCanonicalState && hasAliasState && canonicalState !== aliasState) {
    fail(
      "COD_CASH_RETURN_STATE_CONFLICT",
      "expectedOutstandingPaise and outstandingBeforePaise disagree; refusing to guess the idempotency state.",
      400
    );
  }
  const claimedState = hasCanonicalState
    ? (canonicalState as number)
    : hasAliasState
      ? (aliasState as number)
      : undefined;

  const db = params.db || defaultDb;
  const orderRef = db.collection("orders").doc(orderId);

  const outcome: TransactionOutcome = await db.runTransaction(async (tx: any) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap?.exists) {
      fail(
        "COD_CASH_RETURN_ORDER_NOT_FOUND",
        `Order ${orderId} does not exist; cannot record a COD cash return.`,
        404
      );
    }
    const order = (orderSnap.data() || {}) as Record<string, any>;
    // Branch scope is re-proved on the fresh order inside the transaction —
    // including on a replay, so a foreign retry can never read back a receipt.
    const branchId = await assertOrderBranchAccess(params.caller, order, tx);

    const resolved = resolveCashAmount(order);
    if (!isRecordableCodCashOrder(order, resolved.ambiguous ? null : resolved.paise)) {
      fail(
        "COD_CASH_RETURN_NOT_CASH_ORDER",
        `Order ${orderId} is not a cash-on-delivery order; a COD cash return cannot be recorded for it.`,
        409
      );
    }
    if (!CASH_COMPLETED_STATUSES.has(statusCodeOf(order))) {
      fail(
        "COD_CASH_RETURN_NOT_DELIVERED",
        `Order ${orderId} has not been delivered/completed, so no collected cash can be handed back yet.`,
        409
      );
    }
    if (resolved.ambiguous || resolved.paise === null || resolved.paise <= 0) {
      fail(
        "COD_CASH_RETURN_AMOUNT_UNAVAILABLE",
        `Order ${orderId} has no readable server-stamped cash amount to return against.`,
        422
      );
    }
    const collectedPaise = resolved.paise;

    // Outstanding is judged by the cancellation module's receipt accounting —
    // the same scalar/ledger truth the counter-UPI return maintains.
    const priorRefunded = refundedPaiseOf(order);
    const outstandingBefore = Math.max(0, collectedPaise - priorRefunded);
    // The explicit state (response/header key) identifies an OLD request even
    // after the order has moved on; without one, the current state is truth.
    const replayState = claimedState !== undefined ? claimedState : outstandingBefore;
    const replayKey = `${replayState}:${params.returnedPaise}`;
    const refundId =
      suppliedRefundId ?? codCashReturnId(orderId, replayState, params.returnedPaise);
    const refundRef = db.collection("refunds").doc(refundId);
    const refundSnap = await tx.get(refundRef);
    const existingRow = refundSnap?.exists
      ? ((refundSnap.data() || {}) as Record<string, any>)
      : null;

    if (existingRow) {
      const isOwnCashRow =
        existingRow.source === "cod_cash_return" && existingRow.orderId === orderId;
      if (!isOwnCashRow) {
        // The id already names somebody else's money (a gateway row, another
        // order's return). Never overwrite it — staff must look, not re-submit.
        fail(
          "COD_CASH_RETURN_ID_CONFLICT",
          `Refund ${refundId} already exists for a different return; refusing to overwrite it.`,
          409
        );
      }
      const history = isPlainObject(existingRow.cashReturns) ? existingRow.cashReturns : {};
      const replayed = history[replayKey] as Record<string, any> | undefined;
      if (replayed) {
        return {
          result: {
            success: true as const,
            refundId,
            orderId,
            returnedPaise: params.returnedPaise,
            reason:
              typeof existingRow.reason === "string" && existingRow.reason
                ? existingRow.reason
                : reason,
            outstandingBeforePaise: replayState,
            outstandingPaise: replayOutstandingPaise(replayed, collectedPaise, priorRefunded),
            fullyReturned: replayed.fullyReturned === true,
          },
          audit: false,
          orderId,
          branchId,
        };
      }
    }
    // Fail closed on an ambiguous STATELESS retry: when no state was supplied
    // and a return of this same amount is already recorded (on this row, or in
    // the order-level history below — which also covers derived-id rows a
    // stateless retry would otherwise miss), this call cannot be told apart
    // from a lost-response retry of that return. Refuse and make the caller
    // resend with `expectedOutstandingPaise`: the original state replays as a
    // no-op above, the current state applies as the next partial. A stateless
    // first return, or one of a DIFFERENT amount, is unaffected.
    //
    // Pre-deploy arm: an order WITHOUT the order-level map has no reliable
    // same-amount history (a derived-id retry reads no row, and legacy rows
    // may lack `cashReturns`), so for those orders ANY stateless call that
    // already shows a cash return — `refundedTotalPaise > 0`, or a positive
    // refund-ledger total from the same receipt accounting — refuses the
    // same way. A fresh order (no prior return) or a present-but-empty map
    // is unaffected, and every stateful call is unaffected.
    if (claimedState === undefined) {
      const orderHistory = isPlainObject(order.codCashReturnHistory)
        ? order.codCashReturnHistory
        : {};
      const rowHistory =
        existingRow && isPlainObject(existingRow.cashReturns) ? existingRow.cashReturns : {};
      const alreadyRecorded = [orderHistory, rowHistory].some((history) =>
        Object.values(history).some(
          (entry) => Number((entry as Record<string, any>)?.returnedPaise) === params.returnedPaise
        )
      );
      const ledgerHistoryMissing = !isPlainObject(order.codCashReturnHistory);
      const ledgerShowsPriorReturn =
        paise(order.refundedTotalPaise) > 0 ||
        (isPlainObject(order.refundLedger) &&
          Object.values(order.refundLedger).some((v) => paise(v) > 0));
      if (alreadyRecorded || (ledgerHistoryMissing && ledgerShowsPriorReturn)) {
        fail(
          "COD_CASH_RETURN_STATE_REQUIRED",
          `A cash return was already recorded for order ${orderId}; resend with expectedOutstandingPaise=${outstandingBefore} to record another return, or with the original outstanding state to replay it.`,
          409
        );
      }
    }
    // An explicit stale state with no recorded return at that state is NOT a
    // new return: refusing here stops an old retry from being re-applied.
    if (claimedState !== undefined && claimedState !== outstandingBefore) {
      fail(
        "COD_CASH_RETURN_STATE_MISMATCH",
        `Cash return expected ${claimedState} paise outstanding but the order now has ${outstandingBefore}; retry with the current state.`,
        409
      );
    }
    if (params.returnedPaise > outstandingBefore) {
      fail(
        "COD_CASH_RETURN_EXCEEDS_OUTSTANDING",
        `Returned amount ${params.returnedPaise} exceeds the outstanding ${outstandingBefore} paise on order ${orderId}.`,
        422
      );
    }

    const newRefunded = priorRefunded + params.returnedPaise;
    const outstandingPaise = Math.max(0, collectedPaise - newRefunded);
    const fullyReturned = outstandingPaise === 0;
    const processedBy = params.processedBy || params.caller?.uid || "staff";
    const previousLedger = isPlainObject(order.refundLedger) ? order.refundLedger : {};
    const previousHistory =
      existingRow && isPlainObject(existingRow.cashReturns) ? existingRow.cashReturns : {};
    const previousOrderHistory = isPlainObject(order.codCashReturnHistory)
      ? order.codCashReturnHistory
      : {};
    const noteLength = typeof params.note === "string" ? params.note.length : 0;
    const now = FieldValue.serverTimestamp();

    tx.set(
      refundRef,
      {
        id: refundId,
        orderId,
        branchId: branchId ?? order.branchId ?? null,
        // A COMPLETED cash-return row represents ONLY this hand-back segment.
        status: "COMPLETED",
        source: "cod_cash_return",
        channel: "cod_cash",
        settlementMethod: "cod_cash",
        // Deliberately NO paymentId / razorpayPaymentId / gatewayPaymentId:
        // this money moved hand-to-hand at the outlet, and a gateway identity
        // here could unlock a real payout through the partner console.
        amountPaise: params.returnedPaise,
        returnedPaise: params.returnedPaise,
        capturedPaise: collectedPaise,
        collectedPaise,
        alreadyRefundedPaise: priorRefunded,
        outstandingBeforePaise: outstandingBefore,
        outstandingPaise,
        fullyReturned,
        currency: "INR",
        reason,
        noteLength,
        // The free-text note stays on this server-only refund row (mirrors the
        // counter-UPI return); the brand-readable audit row below carries
        // ONLY its length.
        ...(typeof params.note === "string" && params.note ? { note: params.note } : {}),
        processedBy,
        completedAt: now,
        // First-write stamp survives accumulating partials on a supplied id.
        ...(existingRow ? {} : { createdAt: now }),
        gatewayStatus: "cash_returned",
        codCashReturn: {
          outstandingBeforePaise: outstandingBefore,
          returnedPaise: params.returnedPaise,
          outstandingPaise,
          fullyReturned,
          reason,
          processedBy,
        },
        // Per-state replay ledger. Equal amounts from different states get
        // DIFFERENT keys, so both apply; an exact state+amount repeat is a
        // no-op. (For derived ids the row id itself carries the state too.)
        cashReturns: {
          ...previousHistory,
          [replayKey]: {
            returnedPaise: params.returnedPaise,
            outstandingPaise,
            fullyReturned,
          },
        },
        updatedAt: now,
      },
      { merge: true }
    );

    tx.set(
      orderRef,
      {
        // Shared receipt fields read by refundedPaiseOf() on every tender.
        // Do NOT invent an amount field: refund rows are server-written and
        // clients have no new writable path (firestore.rules untouched).
        refundedTotalPaise: newRefunded,
        // The same row id can accumulate successive partials (supplied id), so
        // its ledger entry must ACCUMULATE — overwriting would diverge from
        // the scalar total forever (5 000 + 5 000 must read 10 000).
        refundLedger: {
          ...previousLedger,
          [refundId]: paise(previousLedger[refundId]) + params.returnedPaise,
        },
        // Order-level replay memory, keyed by the same state:amount identity.
        // Unlike the refund row it survives derived ids (each state mints its
        // own row), which is what lets a stateless equal-amount retry be
        // recognised — and refused — instead of double-applying.
        codCashReturnHistory: {
          ...previousOrderHistory,
          [replayKey]: {
            refundId,
            returnedPaise: params.returnedPaise,
            outstandingPaise,
            fullyReturned,
          },
        },
        ...(fullyReturned ? { payment: { refundStatus: "REFUNDED" } } : {}),
        updatedAt: now,
      },
      { merge: true }
    );

    // A closed settlement month that already pays/charges commission must
    // regenerate from the reduced receipt; otherwise the branch keeps paying
    // commission on cash it already handed back.
    await queueCodCashReturnCorrectionInTx(tx, orderId, order, refundId);

    return {
      result: {
        success: true as const,
        refundId,
        orderId,
        returnedPaise: params.returnedPaise,
        reason,
        outstandingBeforePaise: outstandingBefore,
        outstandingPaise,
        fullyReturned,
      },
      audit: true,
      orderId,
      branchId,
    };
  });

  if (outcome.audit) {
    await writeAuditLog({
      actorUid: params.caller?.uid ?? params.processedBy ?? null,
      actorEmail: params.caller?.email ?? null,
      action: "cod_cash_return_completed",
      targetType: "refund",
      targetId: outcome.result.refundId,
      // Free-text note NEVER enters the audit collection; reason (bounded,
      // staff-vetted vocabulary) and the note LENGTH are the auditable facts.
      metadata: {
        orderId: outcome.orderId,
        branchId: outcome.branchId,
        returnedPaise: outcome.result.returnedPaise,
        outstandingBeforePaise: outcome.result.outstandingBeforePaise,
        outstandingPaise: outcome.result.outstandingPaise,
        fullyReturned: outcome.result.fullyReturned,
        reason: outcome.result.reason,
        noteLength: typeof params.note === "string" ? params.note.length : 0,
      },
    });
  }

  return outcome.result;
}
