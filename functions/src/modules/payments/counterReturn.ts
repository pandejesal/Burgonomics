import { FieldValue } from "firebase-admin/firestore";
import { db as defaultDb } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { assertOrderBranchAccess, type StaffCaller } from "../../core/middleware";
import { writeAuditLog } from "../audit/auditLog";
import { refundedPaiseOf } from "../orders/cancelRefundObligation";
import { queueCounterReturnCorrectionInTx } from "./settlementCaptureRecovery";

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

/**
 * The outstanding-after amount to report for a REPLAY.
 *
 * Entries written by the current code carry `outstandingPaise`; a legacy row
 * written before that field existed does not, and `Number(undefined)` is NaN.
 * A NaN must never travel back to a client as a money amount, so fall back to
 * the in-transaction evidence the forward path itself uses:
 * `max(0, capturedPaise - refunds now recorded)`. At replay time the recorded
 * refunds already include this return, so the result is exactly the
 * outstanding-after of the replayed segment — derived, never guessed from the
 * client's claim.
 */
function replayOutstandingPaise(
  entry: any,
  capturedPaise: number,
  newRefundedPaise: number
): number {
  const recorded = Number(entry?.outstandingPaise);
  if (Number.isFinite(recorded) && recorded >= 0) return Math.round(recorded);
  return Math.max(0, Math.round(capturedPaise) - Math.round(newRefundedPaise));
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
  // Same boundary as the route schema (and codCashReturn): a direct caller
  // must not write a zero/negative/fractional amount into the receipt
  // ledger — `priorRefunded + returnedPaise` would shrink or corrupt
  // `refundedTotalPaise`/`refundLedger[refundId]`, and a non-positive
  // amountPaise on the COMPLETED row is invisible to `completedAccounted`.
  if (!Number.isSafeInteger(params.returnedPaise) || params.returnedPaise <= 0) {
    fail(
      "COUNTER_RETURN_AMOUNT_INVALID",
      "returnedPaise is required and must be a positive integer amount in paise.",
      400
    );
  }
  // A SUPPLIED outstanding state must be a well-formed one. Treating a
  // malformed claim as "stateless" would silently apply the return at the
  // current outstanding under a different replay identity than the caller
  // asserted — refuse the guess instead.
  for (const claimedState of [params.expectedOutstandingPaise, params.outstandingBeforePaise]) {
    if (
      claimedState !== undefined &&
      !(typeof claimedState === "number" && Number.isSafeInteger(claimedState) && claimedState >= 0)
    ) {
      fail(
        "COUNTER_RETURN_STATE_INVALID",
        "expectedOutstandingPaise/outstandingBeforePaise, when supplied, must be a nonnegative integer amount in paise.",
        400
      );
    }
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
    const hasPriorReturn = Object.keys(history).length > 0 || !!recorded;
    // Without an explicit state, derive the ONLY plausible pre-return state
    // for an immediate retry: current outstanding + this amount (the money
    // this very request would have removed). That derived state is used for
    // replay LOOKUP only, and only an exact history/marker match at it may
    // replay — see the stateless guard below. It is never recorded as fact
    // for a new return, whose state is the current outstanding.
    const candidateState = outstandingBefore + params.returnedPaise;
    const replayState = hasExpectedState ? (expectedState as number) : candidateState;
    // Method is part of the replay identity: the same state+amount returned
    // "upi" and replayed as "cash" is a DIFFERENT claim about the same money.
    const replayKey = `${replayState}:${params.returnedPaise}:${params.method}`;
    const writeKey = `${outstandingBefore}:${params.returnedPaise}:${params.method}`;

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
          outstandingPaise: replayOutstandingPaise(replayed, capturedPaise, priorRefunded),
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
    // mismatch, so they fall through to the legacy replay below. This only
    // applies to a CLIENT-ASSERTED state: a derived candidate that merely
    // coincides with a prior different-method entry is not an assertion, so
    // a stateless caller falls through to the explicit-state guard instead.
    for (const [key, entry] of hasExpectedState ? Object.entries(history) : []) {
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
    // A recorded different method means this is not an exact match (for a
    // stateless caller the explicit-state guard below then refuses).
    const legacyReplayed = history[`${replayState}:${params.returnedPaise}`];
    if (
      legacyReplayed &&
      !(
        isCounterReturnMethod(legacyReplayed.returnMethod) &&
        legacyReplayed.returnMethod !== params.method
      )
    ) {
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
          outstandingPaise: replayOutstandingPaise(legacyReplayed, capturedPaise, priorRefunded),
          fullyReturned: legacyReplayed.fullyReturned === true,
        },
        audit: false,
        orderId,
        branchId,
      };
    }
    // Legacy marker fallback for rows written before the per-state history.
    // The recorded marker is the only truth here: a replay is recognised
    // ONLY when the marker's own recorded outstanding-before equals the
    // lookup state, and the result reports that recorded value. A marker
    // with no usable recorded state can never verify a replay — refuse
    // rather than echo a client-supplied (or derived) state as fact. A
    // recorded-state mismatch falls through: an explicit caller gets the
    // state-mismatch refusal below, a stateless caller the guard below.
    if (
      !replayed &&
      status === "COMPLETED" &&
      Object.keys(history).length === 0 &&
      recorded &&
      typeof recorded === "object" &&
      Number(recorded.returnedPaise) === params.returnedPaise
    ) {
      const methodConflict =
        isCounterReturnMethod(recorded.returnMethod) && recorded.returnMethod !== params.method;
      if (methodConflict && hasExpectedState) {
        fail(
          "COUNTER_RETURN_METHOD_CONFLICT",
          `This counter return was already recorded as "${recorded.returnMethod}"; refusing to overwrite it with "${params.method}".`,
          409
        );
      }
      if (!methodConflict) {
        const recordedStateRaw = recorded.outstandingBeforePaise;
        const recordedState =
          typeof recordedStateRaw === "number" ||
          (typeof recordedStateRaw === "string" && recordedStateRaw.trim() !== "")
            ? Number(recordedStateRaw)
            : NaN;
        if (!Number.isSafeInteger(recordedState) || recordedState < 0) {
          fail(
            "COUNTER_RETURN_STATE_MISMATCH",
            "This legacy counter return has no recorded outstanding-before state, so this request cannot be verified as its replay; refusing to guess the state.",
            409
          );
        }
        if (recordedState === replayState) {
          return {
            result: {
              success: true as const,
              refundId: params.refundId,
              orderId,
              returnedPaise: params.returnedPaise,
              returnMethod: isCounterReturnMethod(recorded.returnMethod)
                ? recorded.returnMethod
                : params.method,
              outstandingBeforePaise: recordedState,
              outstandingPaise: replayOutstandingPaise(recorded, capturedPaise, priorRefunded),
              fullyReturned: recorded.fullyReturned === true,
            },
            audit: false,
            orderId,
            branchId,
          };
        }
      }
    }
    // Stateless caller, a return already recorded, and no exact replay
    // above: this could be a delayed retry of an older request OR a new
    // return — indistinguishable without the state the client acted on.
    // Require it (400) instead of risking a second application of the same
    // money. A first-ever stateless return (no history, no marker) is
    // provably not a retry and proceeds at the current outstanding.
    if (!hasExpectedState && hasPriorReturn) {
      fail(
        "COUNTER_RETURN_EXPECTED_STATE_REQUIRED",
        "Counter return requires expectedOutstandingPaise (or outstandingBeforePaise) equal to the outstanding before this return; without it a retry cannot be distinguished from a new return.",
        400
      );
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
          [writeKey]: {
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

    // Closed-month correction: the return shrinks the counter commission base
    // (settlementMath pro-rates branch-UPI/cash by refundedPaiseOf), so a
    // statement already generated or paid for the settlement month must be
    // regenerated exactly like a gateway refund. Only a NEW return reaches
    // this line (every replay returned above), so a retry cannot queue twice;
    // the helper is a no-op without a settlement instant or while the month
    // is still open, and it performs no reads after these writes.
    await queueCounterReturnCorrectionInTx(tx, orderId, order, params.refundId);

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
