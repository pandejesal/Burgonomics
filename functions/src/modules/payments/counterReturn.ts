import { FieldValue } from "firebase-admin/firestore";
import { db as defaultDb } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { assertOrderBranchAccess, type StaffCaller } from "../../core/middleware";
import { writeAuditLog } from "../audit/auditLog";
import { refundedPaiseOf } from "../orders/cancelRefundObligation";

/**
 * Counter-UPI till return: closes a PENDING human-review row by recording that
 * staff returned money at the outlet, and HOW (customer's choice: back through
 * UPI, or cash at the counter). NO gateway call and NO gateway id — the row was
 * deliberately created without one so a payout cannot be unlocked.
 *
 * The order receipt fields written here are the SAME ones `refundedPaiseOf`
 * reads in cancelRefundObligation.ts (and therefore `completedAccounted` in
 * `ensureCancelledPaidRefundObligation`): `refundedTotalPaise` and
 * `refundLedger[refundId]`. A partial return must therefore shrink the
 * review row's `amountPaise` to the amount returned, so a later replay of the
 * cancel queue re-cuts only the remainder instead of treating a COMPLETED row
 * as a human decision that owns ALL the money.
 */

/** HOW a counter-UPI return was made, at the customer's choice. */
export type CounterReturnMethod = "upi" | "cash";

export interface MarkCounterReturnParams {
  refundId: string;
  returnedPaise: number;
  /** Required: back through UPI, or cash handed over at the counter. */
  method: CounterReturnMethod;
  note?: string;
  /** Canonical state part of the client idempotency key. */
  expectedOutstandingPaise?: number;
  /** Shipped-client alias for expectedOutstandingPaise. */
  outstandingBeforePaise?: number;
  caller?: StaffCaller;
  processedBy?: string;
  db?: any;
}

export interface CounterReturnResult {
  success: true;
  refundId: string;
  orderId: string;
  returnedPaise: number;
  /** The method this return was recorded under (also part of the replay identity). */
  returnMethod: CounterReturnMethod;
  /** Outstanding BEFORE this return — the state part of the idempotency key. */
  outstandingBeforePaise: number;
  /** Still owed AFTER this return; 0 when `fullyReturned` is true. */
  outstandingPaise: number;
  fullyReturned: boolean;
}

interface TransactionOutcome {
  result: CounterReturnResult;
  audit: boolean;
  orderId: string;
  branchId: string | null;
}

function fail(code: string, message: string, status: number): never {
  throw serviceError(code, message, status);
}

function isCounterReturnMethod(value: unknown): value is CounterReturnMethod {
  return value === "upi" || value === "cash";
}

/** Same receipt math as `num()` in refundedPaiseOf — positive integer paise. */
function paise(value: any): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Reads the OUTSTANDING-BEFORE state from a client key shaped
 * `counter_return_<refundId>_<outstandingBeforePaise>_<returnedPaise>`.
 * Amount alone is never an idempotency key: the same paise can be returned
 * twice against different outstanding balances.
 */
export function counterReturnStateFromHeader(refundId: string, key?: string): number | undefined {
  if (typeof key !== "string" || !key) return undefined;
  const prefix = `counter_return_${refundId}_`;
  if (!key.startsWith(prefix)) return undefined;
  const match = /^(\d+)_(\d+)$/.exec(key.slice(prefix.length));
  if (!match) return undefined;
  const state = Number(match[1]);
  return Number.isSafeInteger(state) && state >= 0 ? state : undefined;
}

function isCounterUpiRow(row: any): boolean {
  return (
    row?.channel === "counter_upi" &&
    row?.settlementMethod === "counter_upi" &&
    !row?.paymentId &&
    !row?.razorpayPaymentId &&
    !row?.gatewayPaymentId
  );
}

/**
 * Idempotent by CUMULATIVE STATE, not by amount: the key is
 * (refundId, outstandingBeforePaise, returnedPaise, method). Two distinct
 * returns of the SAME paise against different outstanding balances both
 * apply; an exact replay of a recorded state returns the original result and
 * writes nothing (nor an audit row). The same state+amount replayed under a
 * DIFFERENT method is a 409 conflict, never a silent overwrite. Branch access
 * is still checked on the replay.
 */
export async function markCounterUpiReturn(
  params: MarkCounterReturnParams
): Promise<CounterReturnResult> {
  // The zod schema enforces this at the route boundary; repeat it here so a
  // direct service caller cannot record a method-less return (the receipt
  // marker and the replay identity both depend on it).
  if (!isCounterReturnMethod(params.method)) {
    fail(
      "COUNTER_RETURN_METHOD_INVALID",
      'Counter return method is required and must be "upi" or "cash".',
      400
    );
  }
  const db = params.db || defaultDb;
  const refundRef = db.collection("refunds").doc(params.refundId);

  const outcome: TransactionOutcome = await db.runTransaction(async (tx: any) => {
    const refundSnap = await tx.get(refundRef);
    if (!refundSnap?.exists) {
      fail(
        "COUNTER_RETURN_REFUND_NOT_FOUND",
        `Cannot record a counter return: refund ${params.refundId} does not exist.`,
        404
      );
    }
    const row = (refundSnap.data() || {}) as Record<string, any>;
    if (!isCounterUpiRow(row)) {
      fail(
        "COUNTER_RETURN_NOT_COUNTER_UPI",
        `Refund ${params.refundId} is not a counter-UPI review row.`,
        409
      );
    }
    const orderId = typeof row.orderId === "string" ? row.orderId : "";
    if (!orderId) {
      fail("COUNTER_RETURN_ORDER_MISSING", `Refund ${params.refundId} has no linked order.`, 422);
    }
    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap?.exists) {
      fail("COUNTER_RETURN_ORDER_NOT_FOUND", `Order ${orderId} for this counter return is missing.`, 404);
    }
    const order = (orderSnap.data() || {}) as Record<string, any>;
    const branchId = await assertOrderBranchAccess(params.caller, order, tx);

    const capturedPaise = Number(order.counterUpiCollectedPaise);
    if (!Number.isSafeInteger(capturedPaise) || capturedPaise <= 0) {
      fail(
        "COUNTER_RETURN_AMOUNT_UNAVAILABLE",
        `Order ${orderId} has no server-stamped counter-UPI amount to return.`,
        422
      );
    }

    const priorRefunded = refundedPaiseOf(order);
    const outstandingBefore = Math.max(0, capturedPaise - priorRefunded);
    const status = String(row.status || "").toUpperCase();
    const recorded = row.counterReturn;
    const history =
      row.counterReturns && typeof row.counterReturns === "object" && !Array.isArray(row.counterReturns)
        ? (row.counterReturns as Record<string, any>)
        : {};
    const canonicalState = params.expectedOutstandingPaise;
    const aliasState = params.outstandingBeforePaise;
    const hasCanonicalState =
      typeof canonicalState === "number" && Number.isSafeInteger(canonicalState) && canonicalState >= 0;
    const hasAliasState =
      typeof aliasState === "number" && Number.isSafeInteger(aliasState) && aliasState >= 0;
    if (hasCanonicalState && hasAliasState && canonicalState !== aliasState) {
      fail(
        "COUNTER_RETURN_STATE_CONFLICT",
        "expectedOutstandingPaise and outstandingBeforePaise disagree; refusing to guess the idempotency state.",
        400
      );
    }
    const expectedState = hasCanonicalState
      ? (canonicalState as number)
      : hasAliasState
        ? (aliasState as number)
        : undefined;
    const hasExpectedState = expectedState !== undefined;
    // The explicit state (client key) identifies an OLD request even after the
    // order has moved on; without one, the current state is the only truth.
    const replayState = hasExpectedState ? (expectedState as number) : outstandingBefore;
    // Method is part of the replay identity: the same state+amount returned
    // "upi" and replayed as "cash" is a DIFFERENT claim about the same money.
    const replayKey = `${replayState}:${params.returnedPaise}:${params.method}`;

    // A state+amount+method repeat is a replay regardless of the row's current
    // status: it writes nothing and pages nobody. A DIFFERENT state with the
    // SAME amount is a new return — never dedupe on amount alone.
    const replayed = history[replayKey];
    if (replayed) {
      return {
        result: {
          success: true as const,
          refundId: params.refundId,
          orderId,
          returnedPaise: params.returnedPaise,
          returnMethod: isCounterReturnMethod(replayed.returnMethod)
            ? replayed.returnMethod
            : params.method,
          outstandingBeforePaise: replayState,
          outstandingPaise: Number(replayed.outstandingPaise),
          fullyReturned: replayed.fullyReturned === true,
        },
        audit: false,
        orderId,
        branchId,
      };
    }
    // Same state+amount already recorded under a DIFFERENT method: conflict,
    // not a silent overwrite — staff must look, not re-submit. Entries written
    // before the method existed carry no recorded method and cannot prove a
    // mismatch, so they fall through to the legacy replay below.
    for (const [key, entry] of Object.entries(history)) {
      const parts = key.split(":");
      if (parts.length < 2 || Number(parts[0]) !== replayState || Number(parts[1]) !== params.returnedPaise) {
        continue;
      }
      const recordedMethod = (entry as Record<string, any>)?.returnMethod;
      if (isCounterReturnMethod(recordedMethod) && recordedMethod !== params.method) {
        fail(
          "COUNTER_RETURN_METHOD_CONFLICT",
          `Counter return of ${params.returnedPaise} paise against ${replayState} paise outstanding was already recorded as "${recordedMethod}"; refusing to overwrite it with "${params.method}".`,
          409
        );
      }
    }
    // Legacy history entries were keyed without the method (`state:amount`).
    const legacyReplayed = history[`${replayState}:${params.returnedPaise}`];
    if (legacyReplayed) {
      return {
        result: {
          success: true as const,
          refundId: params.refundId,
          orderId,
          returnedPaise: params.returnedPaise,
          returnMethod: isCounterReturnMethod(legacyReplayed.returnMethod)
            ? legacyReplayed.returnMethod
            : params.method,
          outstandingBeforePaise: replayState,
          outstandingPaise: Number(legacyReplayed.outstandingPaise),
          fullyReturned: legacyReplayed.fullyReturned === true,
        },
        audit: false,
        orderId,
        branchId,
      };
    }
    // Legacy marker fallback for rows written before the per-state history.
    if (
      !replayed &&
      status === "COMPLETED" &&
      Object.keys(history).length === 0 &&
      recorded &&
      (Number.isFinite(Number(recorded.outstandingBeforePaise))
        ? Number(recorded.outstandingBeforePaise) === replayState
        : true) &&
      Number(recorded.returnedPaise) === params.returnedPaise
    ) {
      if (isCounterReturnMethod(recorded.returnMethod) && recorded.returnMethod !== params.method) {
        fail(
          "COUNTER_RETURN_METHOD_CONFLICT",
          `This counter return was already recorded as "${recorded.returnMethod}"; refusing to overwrite it with "${params.method}".`,
          409
        );
      }
      return {
        result: {
          success: true as const,
          refundId: params.refundId,
          orderId,
          returnedPaise: params.returnedPaise,
          returnMethod: isCounterReturnMethod(recorded.returnMethod)
            ? recorded.returnMethod
            : params.method,
          outstandingBeforePaise: replayState,
          outstandingPaise: Number(recorded.outstandingPaise),
          fullyReturned: recorded.fullyReturned === true,
        },
        audit: false,
        orderId,
        branchId,
      };
    }
    // An explicit stale state with no recorded return at that state is NOT a
    // new return: refusing here stops an old retry from being re-applied.
    if (hasExpectedState && expectedState !== outstandingBefore) {
      fail(
        "COUNTER_RETURN_STATE_MISMATCH",
        `Counter return expected ${expectedState} paise outstanding but the order now has ${outstandingBefore}; retry with the current state.`,
        409
      );
    }
    // A PENDING row is open. A COMPLETED row with OUR counter-return marker is
    // a cumulative receipt and may take the next distinct return; any other
    // decided row (APPROVED/REJECTED/generic COMPLETED) still holds.
    if (status !== "PENDING" && !(status === "COMPLETED" && (Object.keys(history).length > 0 || recorded))) {
      fail(
        status === "COMPLETED"
          ? "COUNTER_RETURN_ALREADY_COMPLETED"
          : "COUNTER_RETURN_NOT_PENDING",
        `Refund ${params.refundId} is ${status || "unknown"}; only an open counter return may record money.`,
        409
      );
    }
    if (params.returnedPaise > outstandingBefore) {
      fail(
        "COUNTER_RETURN_EXCEEDS_OUTSTANDING",
        `Returned amount ${params.returnedPaise} exceeds the outstanding ${outstandingBefore} paise on order ${orderId}.`,
        422
      );
    }

    const newRefunded = priorRefunded + params.returnedPaise;
    const outstandingPaise = Math.max(0, capturedPaise - newRefunded);
    const fullyReturned = outstandingPaise === 0;
    const processedBy = params.processedBy || params.caller?.uid || "staff";
    const previousLedger =
      order.refundLedger && typeof order.refundLedger === "object" && !Array.isArray(order.refundLedger)
        ? (order.refundLedger as Record<string, any>)
        : {};

    tx.set(
      refundRef,
      {
        status: "COMPLETED",
        // The COMPLETED row must represent ONLY the money disposed here:
        // `completedAccounted` compares this to the order's recorded receipts
        // before allowing the cancel queue to re-cut a remainder.
        amountPaise: params.returnedPaise,
        returnedPaise: params.returnedPaise,
        // HOW this segment went back (customer's choice). Additive only —
        // settlement maths reads amounts, never this field.
        returnMethod: params.method,
        alreadyRefundedPaise: priorRefunded,
        completedAt: FieldValue.serverTimestamp(),
        processedBy,
        gatewayStatus: "counter_returned",
        ...(params.note ? { note: params.note } : {}),
        counterReturn: {
          outstandingBeforePaise: outstandingBefore,
          returnedPaise: params.returnedPaise,
          returnMethod: params.method,
          outstandingPaise,
          fullyReturned,
          processedBy,
          ...(params.note ? { note: params.note } : {}),
        },
        // Per-state replay ledger. Equal amounts from different states get
        // DIFFERENT keys, so both apply; an exact state+amount+method repeat
        // is a no-op. Each entry keeps ITS segment's method across reopens.
        counterReturns: {
          ...history,
          [replayKey]: {
            returnedPaise: params.returnedPaise,
            returnMethod: params.method,
            outstandingPaise,
            fullyReturned,
          },
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    tx.set(
      orderRef,
      {
        // Shared receipt fields read by refundedPaiseOf()/completedAccounted().
        // Do NOT invent an amount field: refund rows are server-written and
        // clients have no new writable path (firestore.rules untouched).
        refundedTotalPaise: newRefunded,
        // Server-written marker the customer receipt can trust: HOW the latest
        // return segment went back. Additive; settlement maths ignores it.
        counterUpiReturnMethod: params.method,
        // The same deterministic row can be reopened for a remainder, so the
        // ledger entry must ACCUMULATE for that id — overwriting would diverge
        // from the scalar total forever (2 500 + 8 400 must read 10 900).
        refundLedger: {
          ...previousLedger,
          [params.refundId]: paise(previousLedger[params.refundId]) + params.returnedPaise,
        },
        ...(fullyReturned
          ? {
              payment: { refundStatus: "REFUNDED" },
              refundObligation: {
                status: "COMPLETED",
                refundId: params.refundId,
                amountPaise: 0,
                updatedAt: FieldValue.serverTimestamp(),
              },
            }
          : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      result: {
        success: true as const,
        refundId: params.refundId,
        orderId,
        returnedPaise: params.returnedPaise,
        returnMethod: params.method,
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
      action: "counter_upi_return_completed",
      targetType: "refund",
      targetId: outcome.result.refundId,
      // Free-text note stays on the server-only refund row; keep PII out of the
      // brand-readable audit collection.
      metadata: {
        orderId: outcome.orderId,
        branchId: outcome.branchId,
        returnMethod: outcome.result.returnMethod,
        returnedPaise: outcome.result.returnedPaise,
        outstandingBeforePaise: outcome.result.outstandingBeforePaise,
        outstandingPaise: outcome.result.outstandingPaise,
        fullyReturned: outcome.result.fullyReturned,
        noteLength: typeof params.note === "string" ? params.note.length : 0,
      },
    });
  }

  return outcome.result;
}
