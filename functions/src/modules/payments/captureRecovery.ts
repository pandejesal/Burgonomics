import { db } from "../../core/firebase";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { captureErrorSnapshot } from "../../core/errors";
import {
  CAPTURE_RECOVERY_AFTER_MS,
  CAPTURE_REFUND_RETRY_BACKOFF_MS,
  CAPTURE_GATE_MAX_ATTEMPTS,
  CAPTURE_GATE_LEASE_MS,
  captureGateAllowsConfirm,
  guardCaptureFulfillment,
  isCompensationState,
  isOrderLifecycleConfirmedOrLater,
  isTerminalOrderStatus,
  orderStatusCode,
  type CaptureFulfillmentState,
} from "./captureFulfillment";

/**
 * Grill-Coins-free money recovery for STUCK capture-fulfilment decisions.
 *
 * Why this exists. Every capture channel can be interrupted: the process dies
 * holding `checking`, the automatic refund fails transiently and records
 * `refund_failed`, or a retryable gate refusal was answered with a non-2xx that
 * the provider eventually stopped redelivering. Before this job, all three
 * left a paid customer either charged with no food or waiting on a redelivery
 * that might never come. This sweep is the independent path that finishes the
 * job WITHOUT depending on Razorpay redelivering anything.
 *
 * It is deliberately narrow and safe:
 *
 *  - It only touches orders whose `captureFulfillment` is `checking`,
 *    `refund_pending`, `refund_failed` (or `fulfillable` on a paid-but-
 *    unconfirmed order) AND whose lease is older than
 *    `CAPTURE_RECOVERY_AFTER_MS`, so it can never race a live channel;
 *  - it re-derives the decision through the SAME `guardCaptureFulfillment`
 *    entry the channels use, so there is exactly one decision rule and one
 *    refund identity (`unful_<order>_<payment>`);
 *  - it confirms a capture that is CLEAR to proceed through the SAME
 *    confirmation routine, so a recovered order can never be both fed and
 *    refunded;
 *  - after `CAPTURE_GATE_MAX_ATTEMPTS` failed refunds it STOPS retrying,
 *    writes one ops snapshot and raises a HIGH alert a human can act on.
 *
 * Idempotency with a late webhook/verify is inherited: the gate transaction and
 * the deterministic refund key make every concurrent actor converge on the same
 * outcome and the same single gateway refund.
 */

export const CAPTURE_RECOVERY_SCAN_LIMIT = 50;

export interface CaptureRecoveryStats {
  scanned: number;
  candidates: number;
  completed: number;
  refunded: number;
  confirmed: number;
  retried: number;
  /** Alerts ACKNOWLEDGED by a transport this tick. */
  escalated: number;
  /** Exhausted rows whose ops case exists but the alert could not be delivered. */
  escalationPending: number;
  skipped: number;
  failed: number;
  blockedCapturesRecovered?: number;
  pendingDraftsRecovered?: number;
  refundPolled?: number;
  refundSettled?: number;
  refundFailedReleased?: number;
}

/** States this job is allowed to take over once their lease has expired. */
const RECOVERABLE_STATES: ReadonlySet<CaptureFulfillmentState> = new Set([
  "checking",
  "refund_pending",
  "refund_failed",
  "refund_exhausted",
  "fulfillable",
]);

/** Cursor document name; one doc holds one last-document-id per lane. */
const SCAN_CURSOR_DOC = "capture-recovery-cursors";

/**
 * W8-R6-F2 (P2) — a scan read failure used to call `captureErrorSnapshot` with
 * `severity: "high"` and NO snapshot id. Every tick therefore minted a fresh
 * random `err_<ts>_<rand>` doc and paged the developer channel: five lanes every
 * five minutes, for ever, for one persistent index/rules fault.
 *
 * The classification mirrors `petpooja.scheduler.captureScanFaultSnapshot`:
 *  - PERMANENT (`PERMANENT_GUARD_READ_CODES`: INVALID_ARGUMENT / PERMISSION_DENIED
 *    / FAILED_PRECONDITION / UNAUTHENTICATED) — no retry can fix it, so it is
 *    raised at HIGH with a DETERMINISTIC id per lane. One fault = one document,
 *    however many ticks it lasts.
 *  - TRANSIENT / unknown — log-only. A blip must not page, and a doc per tick
 *    would be noise rather than signal; the lane resumes from its untouched
 *    cursor on the next tick.
 */
async function reportScanFault(args: {
  lane: string;
  subject: string;
  err: any;
}): Promise<void> {
  const fault = guardReadFaultOf(args.err);
  if (fault.kind !== "permanent") {
    console.warn(
      `[Capture Recovery] ${args.subject} failed transiently for lane ${args.lane} ` +
        `(code ${fault.code ?? "unknown"}) — lane skipped this tick, cursor untouched, ` +
        `retried next tick (no snapshot for a transient fault):`,
      args.err?.message || args.err
    );
    return;
  }
  await captureErrorSnapshot(
    {
      source: "payments",
      severity: "high",
      message:
        `Capture-fulfilment recovery scan failed PERMANENTLY for lane ${args.lane} ` +
        `(Firestore code ${fault.code ?? "unknown"}) — that lane cannot be scanned until ` +
        `the deployment fault (index/rules/credentials) is fixed`,
      errorStack: args.err?.stack,
      context: {
        errorCode: fault.code,
        errorClass: fault.kind,
        lane: args.lane,
        unreadable: args.subject,
      },
    },
    // One deterministic document per lane: the same broken index on every tick
    // must not page again (and again).
    { snapshotId: `capture_recovery_scan_perm_${args.lane}` }
  ).catch(() => undefined);
}

/**
 * ONE keyset page of a lane, returned WITHOUT persisting the cursor.
 *
 * W26-R6 P3-4: the cursor used to be written right after the read, before any
 * row was processed. A row that throws then stays in-lane but sits BEHIND the
 * cursor for a full lane wrap (and a constantly-full lane never wraps), so it
 * was effectively starved. The caller now persists the cursor after processing
 * through `persistScanCursorAfterProcessing`.
 */
interface ScannedPage {
  lane: string;
  docs: any[];
  /** The cursor this page was read with (kept when the FIRST row fails). */
  startedAfter: string;
  isLastPage: boolean;
}

/**
 * Reads ONE keyset page for a lane.
 *
 * The cursor is the last document ID seen (a STRING), paged with
 * `.orderBy(documentId()).startAfter(lastId).limit(50)`. That is stable while
 * rows leave the lane (which they do every tick), unlike a positional offset.
 *
 * A legacy NUMERIC cursor (written by the previous offset implementation) is
 * RESET, never coerced into a document id: coercing it would page from a bogus
 * boundary and silently skip real rows.
 *
 * Returns null when the lane could not be read (a permanent fault is alarmed
 * once per lane, a transient one is log-only); the caller skips only that lane.
 */
async function readScanPage(state: string, _nowMs: number): Promise<ScannedPage | null> {
  const lastId = await readScanCursor(state);
  try {
    let query = db
      .collection("orders")
      .where("captureFulfillmentState", "==", state)
      .orderBy(FieldPath.documentId());

    if (lastId) query = query.startAfter(lastId);

    const page = await query.limit(CAPTURE_RECOVERY_SCAN_LIMIT).get();
    const found = Array.isArray(page?.docs) ? page.docs : [];

    return {
      lane: state,
      docs: found,
      startedAfter: lastId,
      isLastPage: found.length < CAPTURE_RECOVERY_SCAN_LIMIT,
    };
  } catch (err: any) {
    // NO silent fallback to the first page: that would re-scan the same head
    // forever and hide the starvation this paging exists to prevent. Alarm and
    // skip the lane for this tick; the cursor is untouched so the next tick
    // resumes exactly where this one would have.
    await reportScanFault({
      lane: state,
      subject: `the capture recovery scan for state ${state}`,
      err,
    });
    return null;
  }
}

/** Cursor lane for the pending follow-up scan (same cursor doc as the order lanes). */
const PENDING_FOLLOWUP_LANE = "pending_followups";

/**
 * Reads ONE keyset page of unfinished alert cases (same shape as `readScanPage`).
 *
 * Same contract as `readScanPage`, for the `unmatched_payments` follow-up lane:
 * `where(alertDelivery.state in [pending, sending]).orderBy(documentId()).startAfter(id)`.
 * Without paging, the first `CAPTURE_RECOVERY_SCAN_LIMIT` unfinished rows were
 * re-read every tick, so a page full of permanently pending cases (backing off,
 * or a broken channel) starved every later follow-up forever. Keyset paging
 * advances past them; a short page resets the cursor for the next tick.
 *
 * W28-R6 (P3): `sending` is part of the lane because a crash/kill between the
 * claim (`state: "sending"` + lease) and the delivery record leaves the
 * follow-up stranded in `sending` for ever: the order already left every
 * recovery lane and nothing else ever re-reads it. The follow-up loop skips a
 * `sending` row whose lease is still LIVE (a sender may be in flight) and hands
 * an expired/missing lease to `deliverRecoveredConfirmedAlert`, whose claim
 * already treats an expired lease as reclaimable; a transport failure there
 * requeues `pending` exactly as before.
 *
 * Returns null on a read failure (permanent faults are alarmed once per lane,
 * transient ones are log-only); the caller skips this tick.
 */
async function readPendingFollowUpPage(): Promise<ScannedPage | null> {
  const lastId = await readScanCursor(PENDING_FOLLOWUP_LANE);
  try {
    let query = db
      .collection("unmatched_payments")
      .where("alertDelivery.state", "in", ["pending", "sending"])
      .orderBy(FieldPath.documentId());

    if (lastId) query = query.startAfter(lastId);

    const page = await query.limit(CAPTURE_RECOVERY_SCAN_LIMIT).get();
    const found = Array.isArray(page?.docs) ? page.docs : [];

    return {
      lane: PENDING_FOLLOWUP_LANE,
      docs: found,
      startedAfter: lastId,
      isLastPage: found.length < CAPTURE_RECOVERY_SCAN_LIMIT,
    };
  } catch (err: any) {
    await reportScanFault({
      lane: PENDING_FOLLOWUP_LANE,
      subject: "the capture recovery pending follow-up scan",
      err,
    });
    return null;
  }
}

/**
 * Persists a lane's cursor AFTER its page was processed (W26-R6 P3-4).
 *
 * The cursor only ever advances to the last FULLY processed document id: when
 * a row failed, it stops immediately BEFORE it (or keeps the previous value
 * when the first row failed), so the next tick re-reads the failed row even
 * while the lane stays constantly full. A fully processed page keeps the old
 * wrap-around behaviour: advance past a full page, reset to the head on a short
 * one (the bounded anti-starvation guarantee the cursor exists for).
 */
async function persistScanCursorAfterProcessing(
  page: ScannedPage,
  failedIds: ReadonlySet<string>
): Promise<void> {
  let nextId = page.startedAfter;
  let blocked = false;
  for (const doc of page.docs) {
    const id = String(doc?.id ?? "");
    if (failedIds.has(id)) {
      blocked = true;
      break;
    }
    nextId = id;
  }
  if (!blocked && page.isLastPage) nextId = "";
  await writeScanCursor(page.lane, nextId);
}

/**
 * Per-lane last-document-id. Deliberately a plain cursor on a scheduler-owned
 * doc: it is NOT a source of truth, and a missing/corrupt value only means
 * "start from the beginning" — which can duplicate work (harmless: every action
 * is idempotent) but can never skip an owed order.
 */
async function readScanCursor(lane: string): Promise<string> {
  try {
    const snap = await db.collection("scheduler_locks").doc(SCAN_CURSOR_DOC).get();
    const value = snap.exists ? (snap.data() as any)?.[lane] : undefined;
    // Only a non-empty STRING is a usable keyset cursor. A legacy numeric
    // offset is deliberately RESET (returns "") rather than coerced.
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeScanCursor(lane: string, lastDocumentId: string): Promise<void> {
  try {
    await db
      .collection("scheduler_locks")
      .doc(SCAN_CURSOR_DOC)
      .set(
        {
          [lane]: typeof lastDocumentId === "string" ? lastDocumentId : "",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(
      `[Capture Recovery] could not persist the ${lane} scan cursor:`,
      err?.message || err
    );
  }
}

function gateOf(order: any): {
  state: string;
  paymentId: string;
  atMs: number;
  attempts: number;
  detail?: string;
} | null {
  const raw = order?.captureFulfillment;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = typeof (raw as any).state === "string" ? (raw as any).state : "";
  const paymentId =
    typeof (raw as any).paymentId === "string" ? (raw as any).paymentId : "";
  if (!state || !paymentId) return null;
  return {
    state,
    paymentId,
    atMs: Number((raw as any).atMs) || 0,
    attempts: Math.max(0, Math.floor(Number((raw as any).attempts) || 0)),
    detail: typeof (raw as any).detail === "string" ? (raw as any).detail : undefined,
  };
}

/** The captured payment id an order carries, in either storage shape. */
function capturedPaymentIdOf(order: any): string {
  const nested = order?.payment?.razorpayPaymentId;
  const dotted = order?.["payment.razorpayPaymentId"];
  if (typeof nested === "string" && nested) return nested;
  if (typeof dotted === "string" && dotted) return dotted;
  return "";
}

function capturedPaiseOf(order: any): number | undefined {
  const nested = Number(order?.payment?.capturedAmountPaise);
  if (Number.isFinite(nested) && nested > 0) return nested;
  const dotted = Number(order?.["payment.capturedAmountPaise"]);
  if (Number.isFinite(dotted) && dotted > 0) return dotted;
  return undefined;
}

/**
 * The payment-intent id the order was priced with. `couponIntentId` (written at
 * intent time) is the ONLY trusted binding here — a client-written field is
 * never used to settle coupon usage.
 */
function couponIntentOf(order: any): string | undefined {
  return typeof order?.couponIntentId === "string" && order.couponIntentId
    ? order.couponIntentId
    : undefined;
}

/**
 * Commit the coupon slot of a recovery lane's FULFILLED capture.
 *
 * A confirmation can write CONFIRMED and die before its coupon commit; every
 * later capture then answers `already_confirmed` and the sweep retires the row,
 * so this is the last automatic chance to close the obligation. Total by
 * construction: the money decision is already made, and a coupon contradiction
 * becomes a `coupon_conflicts` row, never a failed sweep.
 */
async function commitRecoveredCaptureCoupon(
  orderId: string,
  paymentId: string,
  order: any
): Promise<void> {
  try {
    const { commitCouponForFulfilledCapture } = await import("../coupons/couponAuthority");
    const gateway =
      typeof order?.payment?.razorpayOrderId === "string" && order.payment.razorpayOrderId
        ? order.payment.razorpayOrderId
        : typeof order?.["payment.razorpayOrderId"] === "string" && order["payment.razorpayOrderId"]
          ? order["payment.razorpayOrderId"]
          : undefined;
    const outcome = await commitCouponForFulfilledCapture(orderId, gateway);
    if (outcome === "flagged") {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Recovered capture for order ${orderId} could not commit its coupon — flagged in coupon_conflicts for reconciliation`,
        orderId,
        razorpayPaymentId: paymentId,
      }).catch(() => undefined);
    }
  } catch (err: any) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Coupon commit failed for recovered capture on order ${orderId} — usage may be unsettled (${err?.message || err})`,
      orderId,
      razorpayPaymentId: paymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
}

/**
 * Settle the coupon slot of a compensation this sweep just COMPLETED.
 *
 * Nothing else in this lane touches the slot: `releaseCouponRedemption` refuses a
 * gateway-bound slot, the expiry worker only acts after the TTL, and the
 * obligation drainer skips an order that never got `paymentChannel` /
 * `razorpayOrderId` stamped. So a refunded capture used to leave its redemption
 * `reserved` for ever — and the TTL eventually freed the last slot for a second
 * order while the customer's coupon was neither consumed nor returned.
 *
 * Total by construction: the money decision is already made, so a coupon fault
 * can neither fail the sweep nor hide the refund.
 */
async function settleRecoveredCaptureCoupon(
  orderId: string,
  paymentId: string,
  order: any,
  refundProven: boolean
): Promise<void> {
  try {
    const { settleCouponOnTerminalRefund } = await import("../coupons/couponAuthority");
    // PROOF, not assumption: only a caller that KNOWS the money went back may
    // release the slot. The guard's `refunded`/proven-`already_compensated`
    // outcomes pass `true`; a merely terminal lifecycle (CANCELLED) passes
    // `false`, leaving the slot `reserved` for the lane that proves the refund
    // (mirrors `completeRecoveredCapture` in razorpay.service).
    await settleCouponOnTerminalRefund(orderId, couponIntentOf(order), Date.now(), {
      refundProven,
    });
  } catch (err: any) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Coupon settlement failed for compensated capture on order ${orderId} — usage may be unsettled (${err?.message || err})`,
      orderId,
      razorpayPaymentId: paymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
}

/**
 * W6-R6-F1 (P3): retire the SCAN-LANE marker of a row whose nested gate is
 * `refunded`.
 *
 * The refunded branch below settles the coupon and `continue`s, but the mirror
 * that got the row scanned (`refund_failed` / `refund_pending` /
 * `refund_exhausted` / `checking` / `fulfillable`) was left in place. Nothing
 * else rewrites it — the money decision is terminal and no channel runs again —
 * so the row was re-read and re-settled on EVERY tick for ever. Writing the
 * truthful terminal mirror is what removes it from the lane on the next sweep.
 *
 * The NESTED record stays the authority: the write lands only when a FRESH read
 * still reports `refunded` (a concurrent transition owns its own marker), and
 * only for a document that still exists (a merge `set` on a deleted order would
 * resurrect it as a marker-only ghost). Idempotent by construction: once the
 * mirror is `refunded` the row is no longer scanned.
 */
async function retireRefundedCaptureMirror(
  orderId: string,
  paymentId: string
): Promise<void> {
  const orderRef = db.collection("orders").doc(orderId);
  const patch = {
    captureFulfillmentState: "refunded",
    updatedAt: FieldValue.serverTimestamp(),
  };
  const stillRefunded = (freshOrder: any): boolean => {
    const freshGate = gateOf(freshOrder);
    if (!freshGate || freshGate.state !== "refunded") return false;
    return String(freshOrder?.captureFulfillmentState || "") !== "refunded";
  };
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(orderRef);
        if (!fresh?.exists) return;
        const freshOrder =
          (typeof fresh.data === "function" ? fresh.data() : fresh) || {};
        if (!stillRefunded(freshOrder)) return;
        tx.set(orderRef, patch, { merge: true });
      });
      return;
    }
    const snap = await orderRef.get();
    if (!snap?.exists) return;
    const freshOrder = (typeof snap.data === "function" ? snap.data() : snap) || {};
    if (!stillRefunded(freshOrder)) return;
    await orderRef.set(patch, { merge: true });
  } catch (err: any) {
    // Fail soft: the nested record is still truthful and the next tick retries.
    console.warn(
      `[Capture Recovery] could not retire the refunded marker for ${orderId} (payment ${paymentId}) — retried next tick:`,
      err?.message || err
    );
  }
}

/**
 * W7-R6-F3 (P3) — retires the OPEN ops case of a capture that is already
 * REFUNDED (`refunded` nested gate, late-capture-refund lane).
 *
 * The refunded branch settled the coupon and retired the mirror, then `continue`d
 * — so a parked `unmatched_payments/ump_gate_*` case kept `status: needs_review`
 * and its pending escalation alert stayed live for money that had already gone
 * back. `markCaseRefundedExternally` records the truthful verdict and supersedes
 * a pending/undelivered alert (a delivered one is left untouched: staff already
 * hold it). A case already settled by staff is never rewritten.
 */
async function retireRefundedOpCase(orderId: string, paymentId: string): Promise<void> {
  try {
    // NO pre-read gate here (W9-R6-F2): the gate and the write now live in ONE
    // transaction inside `markCaseRefundedExternally`, so a staff verdict that
    // commits after this caller's snapshot can no longer be overwritten by the
    // decision taken from that stale snapshot. A separate read here would only
    // re-introduce the very window it closes.
    await markCaseRefundedExternally({ orderId, paymentId });
  } catch (err: any) {
    // The money decision is terminal and already recorded on the order; failing
    // to settle the case must not fail the sweep. The next tick retries.
    console.warn(
      `[Capture Recovery] could not retire the ops case of refunded order ${orderId} (payment ${paymentId}):`,
      err?.message || err
    );
  }
}

/**
 * Drops the `captureStall` counter of an order whose capture is already
 * REFUNDED. Same fresh-read transaction style as `clearCaptureStallOnRecovery`
 * (never a blind merge), but with no case follow-up: the sale is over, so the
 * only thing that must stop is the stall/escalation bookkeeping itself.
 */
async function clearRefundedCaptureStall(orderId: string): Promise<void> {
  const orderRef = db.collection("orders").doc(orderId);
  const stillStalled = (freshOrder: any): boolean => !!freshOrder?.captureStall;
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(orderRef);
        if (!fresh?.exists) return;
        const freshOrder =
          (typeof fresh.data === "function" ? fresh.data() : fresh) || {};
        if (!stillStalled(freshOrder)) return;
        tx.set(orderRef, { captureStall: null }, { merge: true });
      });
      return;
    }
    // No transaction surface: the clear is not derived state (unconditional and
    // idempotent), so the plain guarded read/set is safe here.
    const snap = await orderRef.get();
    if (!snap?.exists) return;
    const freshOrder = (typeof snap.data === "function" ? snap.data() : snap) || {};
    if (!stillStalled(freshOrder)) return;
    await orderRef.set({ captureStall: null }, { merge: true });
  } catch (err: any) {
    // Best effort: the next tick retries and the refund itself is untouched.
    console.warn(
      `[Capture Recovery] could not clear the stall counter of refunded order ${orderId}:`,
      err?.message || err
    );
  }
}

/**
 * W8-R6-F1 (P3) — the REUSABLE retirement of the OPS side of a capture whose
 * nested gate is already `refunded`.
 *
 * W7-R6-F3 taught the SWEEP's refunded branch to stand this down, but the lane
 * that CREATES most of these rows — the automatic late-capture refund — writes
 * its terminal `refunded` gate itself (`lateCaptureRefund.clearLateCaptureRefundRetryLane`)
 * and never goes through the sweep. The sweep only scans the recoverable lanes
 * (`refund_failed`/`refund_pending`/`refund_exhausted`/`checking`/`fulfillable`),
 * so a mirror already at `refunded` is never re-read: the parked
 * `ump_gate_*` case kept `status: needs_review` with a live escalation alert and
 * the order kept its `captureStall` counter for money that had already gone
 * back. Both producer and consumer now call THIS helper, so a retirement rule
 * cannot drift between them.
 *
 * Both halves are best-effort and idempotent (never throw):
 *  - the CASE is settled through `markCaseRefundedExternally`, only while it is
 *    an OPEN `needs_review` case (a staff verdict stands; a delivered alert is
 *    left in place, a pending one is superseded);
 *  - the STALL counter is nulled from a fresh transactional read (a blind merge
 *    could erase a newer stall recorded by a concurrent channel).
 * A replay writes nothing new: a settled case is not `needs_review` and an
 * absent stall is not rewritten.
 */
export async function retireRefundedCaptureOpsState(
  orderId: string,
  paymentId: string
): Promise<void> {
  if (!orderId || !paymentId) return;
  await retireRefundedOpCase(orderId, paymentId);
  await clearRefundedCaptureStall(orderId);
}

/**
 * W9-R6-F1 (P2) — the CHANNEL-side stand-down of the ops surface.
 *
 * The sweep retires the ops side of a capture it settles itself
 * (`clearCaptureStallOnRecovery` for a confirmation/compensation,
 * `retireRefundedCaptureOpsState` for an already-refunded row). The money
 * channels — client `verifyPayment` and the Razorpay webhook — settle the SAME
 * state, and they run FIRST whenever the provider reaches them before a sweep
 * tick. Their confirmation/compensation wrote the truthful money state and then
 * left the parked `unmatched_payments/ump_gate_<payment>` escalation case at
 * `status: needs_review` with its alert live, plus the order's `captureStall`
 * counter. Because the gate is now terminal the row leaves every recoverable
 * lane, so no sweep ever re-reads it: ops keeps a stale page that says "neither
 * confirmed nor refunded, decide manually" about an order that is already
 * confirmed (staff told to refund a paid order) or already refunded (staff
 * chasing money that is back with the customer).
 *
 * The FRESH read below is the fence, mirroring exactly what the sweep decided
 * on before it called either helper:
 *  - `confirmed`   — the nested gate must still be this payment's
 *    `fulfillable`/`checking` record (the decision the channel just took). A
 *    `refund_*`/`refunded` gate means a concurrent compensation owns the money
 *    and this channel must not page "do NOT refund" over it; an absent or
 *    foreign gate means there is nothing of ours to stand down.
 *  - `compensated` — the nested gate must read `refunded` (proven money back).
 *    `refund_pending`/`refund_failed`/`refund_exhausted` deliberately fall
 *    through: the refund has NOT landed, so retiring the case as
 *    "refund already issued" would be a lie a human would act on.
 *
 * TOTAL BY CONSTRUCTION: every failure (read fault, transaction abort, alert
 * transport) is logged and swallowed — a captured payment must never fail to
 * confirm, or fail to be refunded, because the ops bookkeeping could not be
 * updated. Both delegates are themselves idempotent, so a replay writes nothing.
 */
export async function settleCaptureOpsAfterChannelOutcome(
  orderId: string,
  paymentId: string,
  outcome: "confirmed" | "compensated"
): Promise<void> {
  if (!orderId || !paymentId) return;
  try {
    const snap = await db.collection("orders").doc(orderId).get();
    if (!snap || !snap.exists) return;
    const order = (snap.data() || {}) as any;
    const gate = gateOf(order);
    // A nested record that is not THIS payment's is another attempt's marker.
    if (!gate || gate.paymentId !== paymentId) return;

    if (outcome === "confirmed") {
      if (gate.state !== "fulfillable" && gate.state !== "checking") return;
      await clearCaptureStallOnRecovery({
        orderId,
        paymentId,
        outcome: "confirmed",
        nowMs: Date.now(),
      });
      return;
    }

    // `compensated`: only a PROVEN refund retires the case as refunded.
    if (gate.state !== "refunded") return;
    await retireRefundedCaptureOpsState(orderId, paymentId);
  } catch (err: any) {
    // Never on the money path's critical path: the money state is already
    // durable and the sweep (or the next channel delivery) retries this.
    console.warn(
      `[Capture Recovery] could not settle the ops state of order ${orderId} ` +
        `(payment ${paymentId}, ${outcome}) after the channel outcome:`,
      err?.message || err
    );
  }
}

/**
 * Record the coupon contradiction of a compensation a HUMAN now owns
 * (`refund_exhausted`). The slot must not sit silently `reserved`: releasing it
 * would hand the coupon back while the money is still held, and committing it
 * would count a sale that is not settled. Evidence is the honest answer.
 */
async function flagRecoveredCaptureCoupon(
  orderId: string,
  paymentId: string,
  attempts: number
): Promise<void> {
  try {
    const { flagCouponConflict } = await import("../coupons/couponAuthority");
    await flagCouponConflict(orderId, "coupon_compensation_exhausted", {
      attempts,
      razorpayPaymentId: paymentId,
    });
  } catch (err: any) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Coupon conflict row could not be written for exhausted refund on order ${orderId} (${err?.message || err})`,
      orderId,
      razorpayPaymentId: paymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }
}

/**
 * How long a `checking`/`fulfillable` recovery may keep FAILING before a human
 * is told. The scheduled sweep runs every 5 minutes (cron every-five-minutes in
 * functions/src/index.ts), so 1 hour is about 12 consecutive failed recovery
 * attempts: time-to-human is about one hour after the FIRST failed attempt. A
 * lease refusal or a skipped sweep never counts and never starts the clock.
 */
export const CAPTURE_STALL_ESCALATE_AFTER_MS = 60 * 60_000;

/**
 * Records ONE failed recovery attempt for a `checking`/`fulfillable` row, and
 * tells a human once the stall has lasted CAPTURE_STALL_ESCALATE_AFTER_MS.
 *
 * Why a top-level field: `recordGateState` REPLACES the nested
 * `captureFulfillment` map on every transition, so stall bookkeeping stored
 * there would be wiped by the next gate write. `captureStall` lives on its own
 * top-level key and is cleared whenever the order confirms or compensates.
 *
 * It NEVER changes the gate state, never refunds, and never marks the row
 * exhausted: money decisions here belong to a human. Automatic recovery keeps
 * running afterwards — a later success is the best outcome.
 *
 * A lease refusal or a skipped sweep must NOT call this: only a sweep that
 * actually attempted recovery and failed counts.
 */
async function recordCaptureRecoveryFailure(args: {
  orderId: string;
  paymentId: string;
  state: CaptureFulfillmentState;
  nowMs: number;
}): Promise<"escalated" | "pending" | "skipped"> {
  const orderRef = db.collection("orders").doc(args.orderId);
  const caseRef = gateCaseRef(args.paymentId);

  type Claim =
    | { kind: "counters_only"; failedAttempts: number }
    | { kind: "threshold"; failedAttempts: number }
    | { kind: "skip" }
    | { kind: "throw"; error: Error };

  let claim: Claim;
  try {
    claim = (await (db as any).runTransaction(async (tx: any) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap || !orderSnap.exists) return { kind: "skip" } as const;
      const fresh = (orderSnap.data() || {}) as any;
      const record = gateOf(fresh);

      // Revalidate: SAME payment, still a decision lane, still unconfirmed.
      const inDecisionLane =
        !!record &&
        record.paymentId === args.paymentId &&
        (record.state === "checking" || record.state === "fulfillable");
      if (!inDecisionLane) return { kind: "skip" } as const;
      if (isOrderLifecycleConfirmedOrLater(fresh)) return { kind: "skip" } as const;

      const stall = fresh.captureStall;
      const previousAttempts =
        stall && typeof stall === "object" ? Math.max(0, Math.floor(Number(stall.failedAttempts) || 0)) : 0;
      const firstFailureAtMs =
        stall && typeof stall === "object" && Number(stall.firstFailureAtMs) > 0
          ? Number(stall.firstFailureAtMs)
          : args.nowMs;
      const failedAttempts = previousAttempts + 1;
      const stallMs = args.nowMs - firstFailureAtMs;
      const crossed = stallMs >= CAPTURE_STALL_ESCALATE_AFTER_MS;

      const caseSnap = await tx.get(caseRef);
      const caseData = caseSnap?.exists ? (caseSnap.data() as any) : null;
      const delivery = deliveryOf(caseData);

      if (!crossed) {
        tx.set(
          orderRef,
          {
            captureStall: {
              paymentId: args.paymentId,
              gateState: record!.state,
              failedAttempts,
              firstFailureAtMs,
              lastFailureAtMs: args.nowMs,
            },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return { kind: "counters_only", failedAttempts } as const;
      }

      // Already reported: only keep the counters current (the case and its
      // alertDelivery own the delivery state and backoff).
      if (caseData) {
        if (typeof caseData.orderId === "string" && caseData.orderId !== args.orderId) {
          return {
            kind: "throw",
            error: new Error(
              `stuck-decision case ${gateCaseDocId(args.paymentId)} belongs to a different order`
            ),
          } as const;
        }
        tx.set(
          orderRef,
          {
            captureStall: {
              paymentId: args.paymentId,
              gateState: record!.state,
              failedAttempts,
              firstFailureAtMs,
              lastFailureAtMs: args.nowMs,
              escalatedAtMs: Number(delivery.escalatedAtMs) || args.nowMs,
            },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return { kind: "skip" } as const;
      }

      // THRESHOLD CROSSED: create the case in the SAME transaction that records
      // it, so a failed case write aborts the counter write too and the next
      // sweep re-detects the stall.
      tx.set(
        orderRef,
        {
          captureStall: {
            paymentId: args.paymentId,
            gateState: record!.state,
            failedAttempts,
            firstFailureAtMs,
            lastFailureAtMs: args.nowMs,
            escalatedAtMs: args.nowMs,
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      tx.set(
        caseRef,
        {
          eventId: `gate_${args.paymentId}`,
          event: "capture_fulfilment_recovery",
          razorpayPaymentId: args.paymentId,
          orderId: args.orderId,
          claimedOrderId: args.orderId,
          amount: null,
          currency: "INR",
          status: "needs_review",
          reason: "capture_decision_stuck",
          gateState: record!.state,
          attempts: failedAttempts,
          detail: record!.detail || null,
          staffAction: "confirm_or_refund_manually",
          receivedAt: FieldValue.serverTimestamp(),
          alertDelivery: {
            state: "sending",
            attempts: 1,
            escalatedAtMs: args.nowMs,
            leaseUntilMs: args.nowMs + CAPTURE_GATE_LEASE_MS,
            nextAttemptAtMs: args.nowMs + CAPTURE_GATE_LEASE_MS,
            lastError: null,
          },
        },
        { merge: true }
      );
      return { kind: "threshold", failedAttempts } as const;
    })) as Claim;
  } catch (err: any) {
    console.error(
      `[Capture Recovery] stuck-decision tracking failed for order ${args.orderId} — ` +
        `left undelivered:`,
      err?.message || err
    );
    return "pending";
  }

  if (claim.kind === "throw") {
    console.error(`[Capture Recovery] ${claim.error.message}`);
    return "pending";
  }
  if (claim.kind === "skip") return "skipped";
  if (claim.kind === "counters_only") {
    console.error(
      `[Capture Recovery] recovery for order ${args.orderId} is not completing ` +
        `(${claim.failedAttempts} failed attempt(s); a human is alerted after ` +
        `${Math.round(CAPTURE_STALL_ESCALATE_AFTER_MS / 60_000)} min)`
    );
    return "skipped";
  }

  const delivered = await sendStuckDecisionAlert({
    orderId: args.orderId,
    paymentId: args.paymentId,
    state: args.state,
    failedAttempts: claim.failedAttempts,
    caseRef,
    // The case was just created above with delivery attempt 1.
    claimedAttempt: 1,
  });
  return delivered ? "escalated" : "pending";
}

/**
 * Sends the stuck-decision alert for an EXISTING case and records the outcome
 * against the same attempt, revalidating the row right before persisting.
 *
 * Also used by the plain retry path so a case whose first send failed is retried
 * with the same lease/backoff/sanitized-error machinery.
 */
async function sendStuckDecisionAlert(args: {
  orderId: string;
  paymentId: string;
  state: CaptureFulfillmentState;
  failedAttempts: number;
  caseRef: any;
  /** The attempt THIS send claimed (case creation = 1; a retry increments). */
  claimedAttempt?: number;
}): Promise<boolean> {
  let delivered = false;
  let failureCode = "";
  try {
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message:
          `Order ${args.orderId} is STUCK in payment-capture recovery ` +
          `(gate ${args.state}): the customer has PAID and has received NEITHER a ` +
          `confirmed order NOR a refund. Automatic recovery is still retrying after ` +
          `${args.failedAttempts} failed attempt(s). Confirm or refund manually.`,
        orderId: args.orderId,
        razorpayPaymentId: args.paymentId,
      },
      {
        requireAlertDelivery: true,
        snapshotId: `err_capture_stuck_${args.orderId}`,
      }
    );
    delivered = true;
  } catch (err: any) {
    const failures = Array.isArray(err?.detail?.failures) ? err.detail.failures : [];
    const code = typeof err?.code === "string" ? err.code : "ALERT_DELIVERY_FAILED";
    failureCode = [code, ...failures].filter(Boolean).join("|").slice(0, 200);
  }

  try {
    await (db as any).runTransaction(async (tx: any) => {
      const caseSnap = await tx.get(args.caseRef);
      if (!caseSnap || !caseSnap.exists) return false;
      const caseData = (caseSnap.data() || {}) as any;
      // A staff decision or a newer attempt wins; never rewrite their record.
      if (caseData.status !== "needs_review") return false;
      const delivery = deliveryOf(caseData);
      // Re-read before persisting (checked, not assumed): while our send was in
      // flight the order may have RECOVERED and queued its follow-up on this
      // same record, or another lane may have superseded it. A superseded
      // record must never become "delivered", and a queued recovered_*
      // follow-up must survive for the follow-up lane — our post-send write
      // would spread over both and silently lose the follow-up.
      if (delivery.state === "superseded") return false;
      if (
        delivery.alertKind === "recovered_confirmed" ||
        delivery.alertKind === "recovered_compensated"
      ) {
        return false;
      }
      // Record against OUR claimed attempt only: a newer attempt (attempts
      // beyond ours) owns the record. The old `attempts > 1` refusal froze
      // every retry at attempt 1, so its backoff never grew past the base.
      const claimed = Math.max(
        1,
        Math.floor(Number(args.claimedAttempt) || 0) ||
          Math.floor(Number(delivery.attempts) || 1)
      );
      if (Number(delivery.attempts) > claimed) return false;
      if (delivery.state === "delivered" && !delivered) return false;

      const attempts = claimed;
      tx.set(
        args.caseRef,
        {
          alertDelivery: delivered
            ? {
                ...delivery,
                state: "delivered",
                attempts,
                deliveredAtMs: Date.now(),
                lastError: null,
                leaseUntilMs: 0,
                nextAttemptAtMs: 0,
              }
            : {
                ...delivery,
                state: "pending",
                attempts,
                lastError: failureCode || "ALERT_DELIVERY_FAILED",
                leaseUntilMs: 0,
                nextAttemptAtMs: Date.now() + alertRetryDelayMs(attempts),
              },
        },
        { merge: true }
      );
      return true;
    });
  } catch (err: any) {
    console.error(
      `[Capture Recovery] could not record stuck-decision alert delivery for ` +
        `order ${args.orderId} (${failureCode || "delivered"}):`,
      err?.message || err
    );
  }

  if (!delivered) {
    console.error(
      `[Capture Recovery] stuck-decision alert NOT delivered for order ${args.orderId} — ` +
        `code ${failureCode || "ALERT_DELIVERY_FAILED"}`
    );
  }
  return delivered;
}

/**
 * A `checking`/`fulfillable` row that already has an UNDELIVERED case: retry the
 * send on the same lease/backoff schedule, and skip while the lease or the
 * backoff is still live.
 */
async function retryStuckDecisionAlert(args: {
  orderId: string;
  paymentId: string;
  state: CaptureFulfillmentState;
  nowMs: number;
}): Promise<"delivered" | "pending" | "skipped"> {
  const caseRef = gateCaseRef(args.paymentId);
  // An UNREADABLE case is not "no undelivered case". Returning "skipped" on a
  // datastore fault reported a healthy tick while the stuck-decision page was
  // never retried; the alert stays PENDING until a real read says otherwise.
  let snap: any = null;
  try {
    snap = await caseRef.get();
  } catch (err: any) {
    await reportGuardReadFault({
      orderId: args.orderId,
      paymentId: args.paymentId,
      subject: "the stuck-decision alert case",
      snapshotId: `err_capture_stuck_alert_unreadable_${args.paymentId}`,
      fault: guardReadFaultOf(err),
      err,
    });
    return "pending";
  }
  if (!snap || !snap.exists) return "skipped";
  const caseData = (snap.data() || {}) as any;
  if (caseData.status !== "needs_review") return "skipped";
  const delivery = deliveryOf(caseData);
  if (delivery.lastError === "gate_recovered") return "skipped";

  const attempts = Math.max(1, Math.floor(Number(delivery.attempts) || 1));
  // Revalidate that the row is STILL stuck before sending anything.
  const orderSnap = await db.collection("orders").doc(args.orderId).get();
  const fresh = orderSnap?.exists ? ((orderSnap.data() || {}) as any) : {};
  const record = gateOf(fresh);
  if (
    !record ||
    record.paymentId !== args.paymentId ||
    (record.state !== "checking" && record.state !== "fulfillable")
  ) {
    return "skipped";
  }

  if (delivery.state === "sending" && Number(delivery.leaseUntilMs) > args.nowMs) {
    return "skipped";
  }
  if (Number(delivery.nextAttemptAtMs) > args.nowMs) return "skipped";
  if (delivery.state === "delivered") return "skipped";

  // CLAIM the retry before sending (mirrors `deliverRecoveredConfirmedAlert`):
  // increment the attempt counter and take the lease atomically, revalidating
  // BOTH the case and the still-stuck order inside the transaction. Without
  // this, every retry re-sent at attempt 1 — the counter never moved and the
  // backoff stayed at the base delay forever — and concurrent sweeps could
  // send duplicates because nobody held a lease.
  const orderRef = db.collection("orders").doc(args.orderId);
  const claimedAttempt = await (db as any)
    .runTransaction(async (tx: any) => {
      const caseSnap = await tx.get(caseRef);
      if (!caseSnap || !caseSnap.exists) return 0;
      const currentOrderSnap = await tx.get(orderRef);
      const current = (caseSnap.data() || {}) as any;
      if (current.status !== "needs_review") return 0;
      const currentDelivery = deliveryOf(current);
      if (currentDelivery.state === "superseded" || currentDelivery.state === "delivered") return 0;
      if (
        currentDelivery.alertKind === "recovered_confirmed" ||
        currentDelivery.alertKind === "recovered_compensated"
      ) {
        return 0;
      }
      if (
        currentDelivery.state === "sending" &&
        Number(currentDelivery.leaseUntilMs) > args.nowMs
      ) {
        return 0;
      }
      if (Number(currentDelivery.nextAttemptAtMs) > args.nowMs) return 0;
      // The order must STILL be stuck (and unconfirmed) at claim time: a
      // confirmed/later lifecycle owes no stuck-decision page.
      if (!currentOrderSnap || !currentOrderSnap.exists) return 0;
      const liveOrder = (currentOrderSnap.data() || {}) as any;
      const liveRecord = gateOf(liveOrder);
      if (
        !liveRecord ||
        liveRecord.paymentId !== args.paymentId ||
        (liveRecord.state !== "checking" && liveRecord.state !== "fulfillable")
      ) {
        return 0;
      }
      if (isOrderLifecycleConfirmedOrLater(liveOrder)) return 0;
      const claimed = Math.max(0, Math.floor(Number(currentDelivery.attempts) || 0)) + 1;
      tx.set(
        caseRef,
        {
          alertDelivery: {
            ...currentDelivery,
            state: "sending",
            attempts: claimed,
            leaseUntilMs: args.nowMs + CAPTURE_GATE_LEASE_MS,
            nextAttemptAtMs: args.nowMs + CAPTURE_GATE_LEASE_MS,
          },
        },
        { merge: true }
      );
      return claimed;
    })
    .catch(() => 0);
  if (!claimedAttempt) return "skipped";

  const delivered = await sendStuckDecisionAlert({
    orderId: args.orderId,
    paymentId: args.paymentId,
    state: args.state,
    failedAttempts: Number(caseData.attempts) || attempts,
    caseRef,
    claimedAttempt,
  });
  return delivered ? "delivered" : "pending";
}

/** Follow-up alert kinds: confirmed (fed — do not refund) vs compensated (refunded — no food, no further refund due). */
type RecoveredAlertKind = "recovered_confirmed" | "recovered_compensated";

/**
 * A stuck-decision order RECOVERED (confirmed, or compensated).
 *
 *  - an undelivered alert is marked `superseded`: nobody should be paged for a
 *    decision that no longer needs making;
 *  - a `sending` alert is POTENTIALLY DELIVERED (a send is in flight and staff
 *    may already hold it), so it is treated like a delivered one: never
 *    superseded, and the follow-up is queued. The in-flight sender re-reads
 *    the case before persisting and must not overwrite the queued follow-up,
 *    so the follow-up is still queued after that send settles;
 *  - an ALREADY DELIVERED alert is left in place (staff may already be holding
 *    the case) AND a SECOND, follow-up alert is queued through the same outbox:
 *    "order X recovered automatically and was confirmed; the customer will
 *    receive food; do NOT refund". Stamping the case alone is not enough —
 *    nobody re-reads a case, and a staff member holding only the first alert
 *    would otherwise refund an order that was actually fulfilled.
 *
 * The stall and the case are INDEPENDENT halves (W10-R6-F3): a case-only
 * recovery stands the case down, a stall-only recovery clears the counter, and a
 * replay writes nothing because a case that already carries `recovered` is
 * settled and an absent stall is not rewritten.
 */
async function clearCaptureStallOnRecovery(args: {
  orderId: string;
  paymentId: string;
  outcome: "confirmed" | "compensated";
  nowMs: number;
}): Promise<void> {
  const orderRef = db.collection("orders").doc(args.orderId);
  const caseRef = gateCaseRef(args.paymentId);
  const followUpKind: RecoveredAlertKind =
    args.outcome === "confirmed" ? "recovered_confirmed" : "recovered_compensated";
  let needsFollowUp = false;
  try {
    await (db as any).runTransaction(async (tx: any) => {
      // Firestore requires EVERY read before the first write. Reading the case
      // after writing the order aborted the whole transaction, so the recovered
      // stamp and the queued follow-up were lost on the real backend while
      // permissive fakes hid it.
      const orderSnap = await tx.get(orderRef);
      const caseSnap = await tx.get(caseRef);
      if (!orderSnap || !orderSnap.exists) return false;
      const fresh = (orderSnap.data() || {}) as any;

      const caseData =
        caseSnap && caseSnap.exists ? ((caseSnap.data() || {}) as any) : null;
      // W10-R6-F3: the two halves are INDEPENDENT. The old
      // `if (!fresh.captureStall) return false` skipped the CASE stand-down
      // whenever the stall had already been cleared (or was never recorded), so
      // an open `needs_review` case with a live escalation alert kept paging
      // staff about a decision that had already resolved — a case-only recovery
      // was never retired. A case that already carries a `recovered` record is
      // settled: rewriting it would re-queue its follow-up alert, so that
      // (together with an absent stall) is the idempotency fence, not a reason
      // to skip the other half.
      const alreadyRecovered = !!(caseData && caseData.recovered);
      const stampCase =
        !!caseData && caseData.status === "needs_review" && !alreadyRecovered;
      const clearStall = !!fresh.captureStall;
      if (!clearStall && !stampCase) return false;

      // NEVER reset a staff decision or its received timestamp. Nothing is
      // written for that case, but the stall record still clears: the order DID
      // recover, and a stale stall counter would page staff forever.
      if (clearStall) tx.set(orderRef, { captureStall: null }, { merge: true });
      if (!stampCase) return true;
      const delivery = deliveryOf(caseData);

      // `sending` is potentially deliverable: staff may receive that page at
      // any moment, so it needs the follow-up exactly like a delivered alert.
      // Queueing the follow-up on this record is safe against the in-flight
      // sender because sendStuckDecisionAlert re-reads the case and refuses to
      // overwrite a recovered_* (or superseded) record when its send settles.
      const alreadyDelivered =
        delivery.state === "delivered" || delivery.state === "sending";
      needsFollowUp = alreadyDelivered;

      tx.set(
        caseRef,
        {
          recovered: {
            atMs: Date.now(),
            outcome: args.outcome,
            note:
              args.outcome === "confirmed"
                ? "Order was confirmed by automatic recovery — do NOT refund."
                : "Capture was compensated by automatic recovery — no further refund due.",
          },
          alertDelivery: alreadyDelivered
            ? {
                ...delivery,
                recoveredAtMs: Date.now(),
                // Queue the follow-up on the SAME delivery record, so it uses
                // the same lease/backoff/sanitized machinery.
                state: "pending",
                alertKind: followUpKind,
                attempts: 0,
                lastError: null,
                leaseUntilMs: 0,
                nextAttemptAtMs: 0,
                deliveredAtMs: 0,
              }
            : {
                ...delivery,
                state: "superseded",
                lastError: "gate_recovered",
              },
        },
        { merge: true }
      );
      return true;
    });
  } catch (err: any) {
    console.warn(
      `[Capture Recovery] could not clear the stall record for order ${args.orderId}:`,
      err?.message || err
    );
    return;
  }

  if (needsFollowUp) {
    await deliverRecoveredConfirmedAlert({
      orderId: args.orderId,
      paymentId: args.paymentId,
      nowMs: args.nowMs,
      alertKind: followUpKind,
    });
  }
}

/**
 * Sends (and retries) the "recovered automatically — do NOT refund" follow-up.
 *
 * Same outbox, same lease, same capped backoff, same sanitized error codes as
 * every other alert here, and the case records which alert kind is pending
 * (`alertDelivery.alertKind`) so a retry of the FIRST alert can never be
 * confused with this one.
 */
async function deliverRecoveredConfirmedAlert(args: {
  orderId: string;
  paymentId: string;
  nowMs: number;
  alertKind?: RecoveredAlertKind;
}): Promise<"delivered" | "pending" | "skipped"> {
  const caseRef = gateCaseRef(args.paymentId);
  // Same rule as the stuck-decision retry: a fault is PENDING delivery, never
  // "nothing to send" — this is the message that stops staff refunding a
  // fulfilled order.
  let snap: any = null;
  try {
    snap = await caseRef.get();
  } catch (err: any) {
    await reportGuardReadFault({
      orderId: args.orderId,
      paymentId: args.paymentId,
      subject: "the recovered-follow-up alert case",
      snapshotId: `err_capture_followup_alert_unreadable_${args.paymentId}`,
      fault: guardReadFaultOf(err),
      err,
    });
    return "pending";
  }
  if (!snap || !snap.exists) return "skipped";
  const caseData = (snap.data() || {}) as any;
  if (caseData.status !== "needs_review") return "skipped";
  const delivery = deliveryOf(caseData);
  const recoveredKind: RecoveredAlertKind =
    args.alertKind ??
    (delivery.alertKind === "recovered_compensated" ? "recovered_compensated" : "recovered_confirmed");
  if (delivery.alertKind !== recoveredKind) return "skipped";
  if (delivery.state === "delivered") return "skipped";
  if (delivery.state === "sending" && Number(delivery.leaseUntilMs) > args.nowMs) {
    return "skipped";
  }
  if (Number(delivery.nextAttemptAtMs) > args.nowMs) return "skipped";

  // Claim the attempt before sending (one sender at a time).
  const claimedAttempt = await (db as any)
    .runTransaction(async (tx: any) => {
      const caseSnap = await tx.get(caseRef);
      if (!caseSnap || !caseSnap.exists) return 0;
      const current = (caseSnap.data() || {}) as any;
      if (current.status !== "needs_review") return 0;
      const currentDelivery = deliveryOf(current);
      if (currentDelivery.alertKind !== recoveredKind) return 0;
      if (currentDelivery.state === "delivered") return 0;
      if (
        currentDelivery.state === "sending" &&
        Number(currentDelivery.leaseUntilMs) > args.nowMs
      ) {
        return 0;
      }
      // Re-check the backoff on the FRESH record (same fence as
      // `retryStuckDecisionAlert`): a concurrent attempt may have claimed,
      // failed at the transport and written `pending` with a future
      // `nextAttemptAtMs` between the outer read and this claim. Claiming
      // anyway would bump the counter past that attempt, send a DUPLICATE
      // high-severity alert immediately, and discard the concurrent attempt's
      // completion write on the attempts mismatch.
      if (Number(currentDelivery.nextAttemptAtMs) > args.nowMs) return 0;
      const attempts = Math.floor(Number(currentDelivery.attempts) || 0) + 1;
      tx.set(
        caseRef,
        {
          alertDelivery: {
            ...currentDelivery,
            state: "sending",
            attempts,
            leaseUntilMs: args.nowMs + CAPTURE_GATE_LEASE_MS,
          },
        },
        { merge: true }
      );
      return attempts;
    })
    .catch(() => 0);
  if (!claimedAttempt) return "skipped";

  let delivered = false;
  let failureCode = "";
  try {
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message:
          recoveredKind === "recovered_confirmed"
            ? `UPDATE — order ${args.orderId} RECOVERED AUTOMATICALLY and was CONFIRMED. ` +
              `The customer WILL receive food. Do NOT refund this order. ` +
              `(An earlier alert said it was neither confirmed nor refunded; that is now resolved.)`
            : `UPDATE — order ${args.orderId} RECOVERED AUTOMATICALLY and was REFUNDED (compensated). ` +
              `The customer has already been refunded and will NOT receive food. ` +
              `No further refund is due and automatic confirmation is withheld — do not confirm this order. ` +
              `(An earlier alert said it was neither confirmed nor refunded; that is now resolved.)`,
        orderId: args.orderId,
        razorpayPaymentId: args.paymentId,
      },
      {
        requireAlertDelivery: true,
        snapshotId:
          recoveredKind === "recovered_confirmed"
            ? `err_capture_recovered_${args.orderId}`
            : `err_capture_recovered_compensated_${args.orderId}`,
      }
    );
    delivered = true;
  } catch (err: any) {
    const failures = Array.isArray(err?.detail?.failures) ? err.detail.failures : [];
    const code = typeof err?.code === "string" ? err.code : "ALERT_DELIVERY_FAILED";
    failureCode = [code, ...failures].filter(Boolean).join("|").slice(0, 200);
  }

  try {
    await (db as any).runTransaction(async (tx: any) => {
      const caseSnap = await tx.get(caseRef);
      if (!caseSnap || !caseSnap.exists) return false;
      const current = (caseSnap.data() || {}) as any;
      if (current.status !== "needs_review") return false;
      const currentDelivery = deliveryOf(current);
      // Superseded while our follow-up was in flight: never resurrect it as
      // delivered/pending (same checked-rewrite rule as the stuck sender).
      if (currentDelivery.state === "superseded") return false;
      if (Number(currentDelivery.attempts) > claimedAttempt) return false;

      tx.set(
        caseRef,
        {
          alertDelivery: delivered
            ? {
                ...currentDelivery,
                state: "delivered",
                alertKind: recoveredKind,
                attempts: claimedAttempt,
                deliveredAtMs: Date.now(),
                lastError: null,
                leaseUntilMs: 0,
                nextAttemptAtMs: 0,
              }
            : {
                ...currentDelivery,
                state: "pending",
                alertKind: recoveredKind,
                attempts: claimedAttempt,
                lastError: failureCode || "ALERT_DELIVERY_FAILED",
                leaseUntilMs: 0,
                nextAttemptAtMs: Date.now() + alertRetryDelayMs(claimedAttempt),
              },
        },
        { merge: true }
      );
      return true;
    });
  } catch (err: any) {
    console.error(
      `[Capture Recovery] could not record the recovered-follow-up delivery for ` +
        `order ${args.orderId} (${failureCode || "delivered"}):`,
      err?.message || err
    );
  }

  if (!delivered) {
    console.error(
      `[Capture Recovery] recovered-follow-up alert NOT delivered for order ` +
        `${args.orderId} — code ${failureCode || "ALERT_DELIVERY_FAILED"}`
    );
  }
  return delivered ? "delivered" : "pending";
}

/**
 * The gateway (or staff in the dashboard) already refunded this payment, so the
 * order must NOT be confirmed automatically: the customer would get food that
 * has already been paid back.
 *
 * It records the fact on the case for staff and stands the row down from
 * automatic confirmation. It intentionally does NOT write any refund
 * accounting of its own — that is the refund webhook's job.
 *
 * W9-R6-F2 (P3): the read and the write are ONE transaction. The old
 * read-then-merge pair decided from a snapshot that could already be stale, so
 * a verdict a human committed in that window (`resolved` with
 * `staffAction: refunded_by_staff`, or `ignored` — "this refund was reversed,
 * keep the order") was silently overwritten by a machine `refunded_externally`.
 * The fresh read inside the transaction makes the open-case gate authoritative,
 * which is why `retireRefundedOpCase` no longer needs (or performs) a pre-read
 * of its own.
 *
 * `alertDelivery` semantics are unchanged: a DELIVERED page is left exactly as
 * staff received it, while a pending/undelivered one is superseded so no stale
 * "refund this order" page goes out afterwards. Nothing is written when the case
 * is absent or no longer `needs_review`, so a replay is a no-op by construction.
 */
async function markCaseRefundedExternally(args: {
  orderId: string;
  paymentId: string;
}): Promise<void> {
  const caseRef = gateCaseRef(args.paymentId);
  const patchOf = (caseData: any) => {
    const delivery = deliveryOf(caseData);
    return {
      status: "refunded_externally",
      refundedExternallyAtMs: Date.now(),
      staffAction: "refund_already_issued_do_not_confirm",
      ...(delivery.state === "delivered"
        ? {}
        : {
            alertDelivery: {
              ...delivery,
              state: "superseded",
              lastError: "refunded_externally",
            },
          }),
    };
  };
  // Only an OPEN case is ours to settle. `resolved`/`ignored`/already
  // `refunded_externally` describe a human decision (or a prior sweep) and must
  // stand.
  const stillOurs = (caseData: any): boolean =>
    !!caseData && caseData.status === "needs_review";

  let settled = false;
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      settled = await (db as any).runTransaction(async (tx: any) => {
        const snap = await tx.get(caseRef);
        if (!snap || !snap.exists) return false;
        const caseData = (snap.data() || {}) as any;
        if (!stillOurs(caseData)) return false;
        tx.set(caseRef, patchOf(caseData), { merge: true });
        return true;
      });
    } else {
      // No transaction surface: Firestore always has one, so this arm exists
      // only for datastore doubles. It keeps the same open-case gate (the read
      // is merely not atomic with the write) rather than reverting to the blind
      // overwrite this fix removes.
      const snap = await caseRef.get();
      if (!snap?.exists) return;
      const caseData =
        (typeof snap.data === "function" ? snap.data() : snap) || ({} as any);
      if (!stillOurs(caseData)) return;
      await caseRef.set(patchOf(caseData), { merge: true });
      settled = true;
    }
  } catch (err: any) {
    console.warn(
      `[Capture Recovery] could not mark order ${args.orderId} refunded-externally:`,
      err?.message || err
    );
    return;
  }

  // Evidence is written only for the transition that actually landed: a case
  // that is already settled (or absent) is not a new fact and must not page
  // again on every replay.
  if (!settled) return;
  await captureErrorSnapshot({
    source: "payments",
    severity: "high",
    message:
      `Order ${args.orderId} was REFUNDED at the gateway while awaiting recovery — ` +
      `automatic confirmation withheld so the customer is not fed AND refunded. ` +
      `No further action unless the refund is reversed.`,
    orderId: args.orderId,
    razorpayPaymentId: args.paymentId,
  }).catch(() => undefined);
}

/**
 * Deterministic ops-case doc for an exhausted capture. The outbox lives ON this
 * doc (`alertDelivery`), so there is exactly ONE record per payment and no new
 * collection: the case is the actionable artefact, the delivery map is its
 * attempt record.
 */
function gateCaseDocId(paymentId: string): string {
  return `ump_gate_${paymentId}`;
}

function gateCaseRef(paymentId: string): any {
  return db.collection("unmatched_payments").doc(gateCaseDocId(paymentId));
}

/**
 * Firestore statuses a GUARD read can fail with. A failed read is NEVER evidence
 * that the document is absent — on this path the difference between "no case
 * exists" and "the case could not be read" is the difference between confirming
 * an order that staff already refunded and standing it down.
 *
 * PERMANENT — INVALID_ARGUMENT (3), PERMISSION_DENIED (7), FAILED_PRECONDITION
 * (9), UNAUTHENTICATED (16): no number of retries fixes a rules/index/credential
 * fault, so the case is raised at HIGH and a human must change the deployment.
 * TRANSIENT — DEADLINE_EXCEEDED (4), ABORTED (10), INTERNAL (13), UNAVAILABLE
 * (14) — and anything unrecognised: retry next tick and keep it visible at
 * MEDIUM rather than paging on one blip.
 */
const PERMANENT_GUARD_READ_CODES: ReadonlySet<number> = new Set([3, 7, 9, 16]);
const TRANSIENT_GUARD_READ_CODES: ReadonlySet<number> = new Set([4, 10, 13, 14]);

/** String aliases for the same statuses when a wrapped transport drops the number. */
const GUARD_READ_CODE_ALIASES: ReadonlyMap<string, number> = new Map([
  ["invalid-argument", 3],
  ["deadline-exceeded", 4],
  ["permission-denied", 7],
  ["failed-precondition", 9],
  ["aborted", 10],
  ["internal", 13],
  ["unavailable", 14],
  ["unauthenticated", 16],
]);

type GuardReadFaultKind = "permanent" | "transient" | "unknown";

interface GuardReadFault {
  /** The numeric gRPC status when one is known, else the raw value. */
  code: number | string | null;
  kind: GuardReadFaultKind;
}

function guardReadFaultOf(err: any): GuardReadFault {
  const raw = err?.code;
  const numeric = Number(raw);
  if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(numeric)) {
    if (PERMANENT_GUARD_READ_CODES.has(numeric)) return { code: numeric, kind: "permanent" };
    if (TRANSIENT_GUARD_READ_CODES.has(numeric)) return { code: numeric, kind: "transient" };
    return { code: numeric, kind: "unknown" };
  }
  const alias =
    typeof raw === "string"
      ? GUARD_READ_CODE_ALIASES.get(raw.trim().toLowerCase().replace(/_/g, "-"))
      : undefined;
  if (alias !== undefined) {
    return {
      code: alias,
      kind: PERMANENT_GUARD_READ_CODES.has(alias) ? "permanent" : "transient",
    };
  }
  return { code: typeof raw === "string" ? raw : null, kind: "unknown" };
}

/**
 * A guard read FAILED. Logs the real code and raises ONE deterministic snapshot
 * per artefact so the fault cannot hide behind a healthy-looking tick.
 *
 * It never writes money state: every caller still fails CLOSED on its own (no
 * confirmation, no budget decision) — this only makes the fault visible.
 */
async function reportGuardReadFault(args: {
  orderId: string;
  paymentId?: string;
  subject: string;
  snapshotId: string;
  fault: GuardReadFault;
  err?: any;
}): Promise<void> {
  console.error(
    `[Capture Recovery] could not read ${args.subject} for order ${args.orderId} ` +
      `(code ${args.fault.code ?? "unknown"}, ${args.fault.kind}) — failing CLOSED:`,
    args.err?.message || args.err
  );
  await captureErrorSnapshot(
    {
      source: "payments",
      severity: args.fault.kind === "permanent" ? "high" : "medium",
      message:
        `Capture recovery could not READ ${args.subject} for order ${args.orderId} ` +
        `(Firestore code ${args.fault.code ?? "unknown"}, ${args.fault.kind}) — no ` +
        `confirmation and no refund decision was taken from an unreadable guard this ` +
        `tick (fail closed)`,
      orderId: args.orderId,
      razorpayPaymentId: args.paymentId,
      errorStack: args.err?.stack,
      context: {
        errorCode: args.fault.code,
        errorClass: args.fault.kind,
        unreadable: args.subject,
      },
    },
    { snapshotId: args.snapshotId }
  ).catch(() => undefined);
}

/** Alert body for an exhausted refund. Names the ORDER, never the case doc. */
function exhaustedAlertText(args: {
  orderId: string;
  attempts: number;
  detail?: string;
}): string {
  return (
    `Capture fulfilment recovery STOPPED for order ${args.orderId}: the automatic refund ` +
    `budget is spent after ${args.attempts} attempt(s) and money may still be owed. ` +
    `Manual refund or gate repair required` +
    (args.detail ? ` (item detail: ${args.detail})` : "")
  );
}

/**
 * Backoff for a failed alert delivery: 10m, 20m, 40m … capped at 6h. Retries
 * continue indefinitely at the cap — a broken channel stays VISIBLY
 * undelivered instead of giving up silently.
 */
export function alertRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.floor(attempts) - 1);
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  return Math.min(CAPTURE_RECOVERY_AFTER_MS * Math.pow(2, exponent), SIX_HOURS);
}

type DeliveryRecord = {
  state?: "pending" | "sending" | "delivered" | "superseded";
  attempts?: number;
  lastError?: string;
  leaseUntilMs?: number;
  deliveredAtMs?: number;
  nextAttemptAtMs?: number;
  /** When this case was first raised for a stuck DECISION (not a refund). */
  escalatedAtMs?: number;
  /** Set when automatic recovery later resolved the decision. */
  recoveredAtMs?: number;
  /**
   * Which alert this delivery record is carrying. `recovered_confirmed` is the
   * follow-up that says the order was fulfilled, so a retry can never confuse it
   * with the original "stuck decision" page.
   */
  alertKind?: "stuck_decision" | "recovered_confirmed" | "recovered_compensated" | "refund_exhausted";
};

function deliveryOf(caseData: any): DeliveryRecord {
  const raw = caseData?.alertDelivery;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as DeliveryRecord;
}

/**
 * Creates/repairs the ops CASE for an exhausted refund, then delivers its alert.
 * ONE entry point for every exhausted path — the sweep's lane branch, the
 * guard's outcome, and a failure that reached the budget — including rows the
 * real capture guard already moved to `refund_exhausted` (which used to get no
 * case and no alert at all).
 *
 * Returns "delivered" | "pending" | "skipped".
 */
async function escalateExhaustedRefund(args: {
  orderId: string;
  paymentId: string;
  attempts: number;
  detail?: string;
  nowMs?: number;
}): Promise<"delivered" | "pending" | "skipped"> {
  const nowMs = typeof args.nowMs === "number" ? args.nowMs : Date.now();
  const orderRef = db.collection("orders").doc(args.orderId);
  const caseRef = gateCaseRef(args.paymentId);

  // ── CLAIM (one transaction: revalidate the order AND the case) ───────────
  let claim:
    | { kind: "send"; attempts: number }
    | { kind: "skip"; }
    | { kind: "throw"; error: Error };
  try {
    claim = await (db as any).runTransaction(async (tx: any) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap || !orderSnap.exists) return { kind: "skip" } as const;
      const fresh = (orderSnap.data() || {}) as any;
      const record = gateOf(fresh);

      // Revalidate the SAME exhausted capture. A gate that moved on (refunded,
      // repaired, or a different payment) owes no escalation.
      //
      // Two legitimate shapes reach here:
      //  - a row the capture GUARD already moved to `refund_exhausted`, and
      //  - a row still owed at/over budget in this sweep (`refund_failed` /
      //    stale `refund_pending`), which is transitioned HERE so the state and
      //    the ops case commit together (a failed case write aborts both, and
      //    the next sweep reclaims it).
      const samePayment = !!record && record.paymentId === args.paymentId;
      const alreadyExhausted = samePayment && record!.state === "refund_exhausted";
      const owedAtBudget =
        samePayment &&
        (record!.state === "refund_failed" || record!.state === "refund_pending") &&
        record!.attempts >= CAPTURE_GATE_MAX_ATTEMPTS;

      // A LIVE lease on a `refund_pending` row means a sibling may be mid-refund
      // RIGHT NOW (e.g. attempt 5 awaiting the provider). Exhausting it here
      // would race that refund and could clobber a `refunded` result, so it is
      // never ours. A `refund_failed` row has NOTHING in flight — its lease only
      // records when the failure happened — so it must not be blocked.
      if (owedAtBudget && record && record.state === "refund_pending") {
        const age = nowMs - record.atMs;
        if (Number.isFinite(record.atMs) && record.atMs > 0 && age < CAPTURE_GATE_LEASE_MS) {
          return { kind: "skip" } as const;
        }
      }

      const stillExhausted = alreadyExhausted || owedAtBudget;
      const caseSnap = await tx.get(caseRef);
      const caseData = caseSnap?.exists ? (caseSnap.data() as any) : null;
      const delivery = deliveryOf(caseData);

      if (!stillExhausted || !record) {
        // Gate moved on: retire any pending delivery, send nothing.
        if (caseData && delivery.state !== "delivered") {
          tx.set(
            caseRef,
            {
              alertDelivery: {
                ...delivery,
                state: "superseded",
                lastError: "gate_moved_on",
              },
            },
            { merge: true }
          );
        }
        return { kind: "skip" } as const;
      }

      if (caseData) {
        if (typeof caseData.orderId === "string" && caseData.orderId !== args.orderId) {
          return {
            kind: "throw",
            error: new Error(
              `escalation case ${gateCaseDocId(args.paymentId)} belongs to a different order`
            ),
          } as const;
        }
        if (caseData.status !== "needs_review") {
          // Staff settled it: never alert again, never reset their status.
          return { kind: "skip" } as const;
        }

        // ── REASON UPGRADE ───────────────────────────────────────────────
        // A refund-exhausted case is MORE urgent than a stuck decision. If this
        // case was raised for a different reason and its alert already went
        // out, silently keeping the old reason would hide the new problem.
        // Re-open the delivery so the new alert really sends — but an identical
        // reason never re-alerts, so a steady case cannot spam staff.
        const priorReason = String(caseData.reason || "");
        const reasonChanged = priorReason !== "refund_retries_exhausted";
        const alreadyDelivered = delivery.state === "delivered";
        if (reasonChanged && alreadyDelivered) {
          // Falls through with a reset delivery below.
        } else if (alreadyDelivered) {
          return { kind: "skip" } as const;
        }
        // A sibling is mid-send under a live lease.
        if (
          !(reasonChanged && alreadyDelivered) &&
          delivery.state === "sending" &&
          Number(delivery.leaseUntilMs) > nowMs
        ) {
          return { kind: "skip" } as const;
        }
        if (!(reasonChanged && alreadyDelivered) && Number(delivery.nextAttemptAtMs) > nowMs) {
          return { kind: "skip" } as const;
        }
      }

      const attempts = Math.max(
        Math.floor(Number(delivery.attempts) || 0) + 1,
        1
      );
      // A still-owed row is transitioned to `refund_exhausted` in THIS same      // transaction as its ops case: if the case write fails below the whole
      // transaction aborts, so the row stays owed and the next sweep reclaims
      // it. That is what makes a transient case-write failure recoverable
      // instead of permanently losing the escalation.
      if (owedAtBudget) {
        tx.set(
          orderRef,
          {
            captureFulfillment: {
              state: "refund_exhausted",
              paymentId: args.paymentId,
              atMs: nowMs,
              attempts: record!.attempts,
              ...(record!.detail || args.detail
                ? { detail: record!.detail || args.detail }
                : {}),
            },
            captureFulfillmentState: "refund_exhausted",
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      const priorReason = String(caseData?.reason || "");
      const upgradingReason =
        !!caseData &&
        priorReason.length > 0 &&
        priorReason !== "refund_retries_exhausted";
      // A reason change restarts delivery at attempt 1 so the MORE urgent alert
      // really goes out (the delivered record would otherwise suppress it).
      const deliveryAttempts = upgradingReason ? 1 : Math.max(
        Math.floor(Number(delivery.attempts) || 0) + 1,
        1
      );
      tx.set(
        caseRef,
        {
          eventId: `gate_${args.paymentId}`,
          event: "capture_fulfilment_recovery",
          razorpayPaymentId: args.paymentId,
          orderId: args.orderId,
          claimedOrderId: args.orderId,
          amount: null,
          currency: "INR",
          status: "needs_review",
          reason: "refund_retries_exhausted",
          gateState: "refund_exhausted",
          attempts: args.attempts,
          detail: args.detail || null,
          staffAction: "refund_manually_or_repair_gate",
          ...(caseData && caseData.receivedAt ? {} : {
            receivedAt: FieldValue.serverTimestamp(),
          }),
          ...(upgradingReason
            ? { reasonUpgradedAtMs: nowMs, priorReason }
            : {}),
          alertDelivery: {
            state: "sending",
            alertKind: "refund_exhausted",
            attempts: deliveryAttempts,
            leaseUntilMs: nowMs + CAPTURE_GATE_LEASE_MS,
            nextAttemptAtMs: nowMs + CAPTURE_GATE_LEASE_MS,
            lastError: null,
            ...(upgradingReason ? { deliveredAtMs: 0 } : {}),
          },
        },
        { merge: true }
      );
      return { kind: "send", attempts: deliveryAttempts } as const;
    });
  } catch (err: any) {
    console.error(
      `[Capture Recovery] escalation claim failed for order ${args.orderId} — left undelivered:`,
      err?.message || err
    );
    return "pending";
  }

  if (claim.kind === "throw") {
    console.error(`[Capture Recovery] ${claim.error.message}`);
    return "pending";
  }
  if (claim.kind === "skip") return "skipped";

  // ── SEND (outside the transaction; at-least-once) ────────────────────────
  // Delivery is at-least-once by design: if this process dies AFTER the
  // transport acknowledged but BEFORE the result write, the lease expires and a
  // later sweep sends the alert again. A duplicate page is acceptable; a
  // silently lost exhausted refund is not.
  let delivered = false;
  let failureCode = "";
  try {
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message: exhaustedAlertText(args),
        orderId: args.orderId,
        razorpayPaymentId: args.paymentId,
      },
      {
        requireAlertDelivery: true,
        // One deterministic snapshot per order: a retry overwrites rather than
        // spamming the collection with a new row per attempt.
        snapshotId: `err_capture_exhausted_${args.orderId}`,
      }
    );
    delivered = true;
  } catch (err: any) {
    delivered = false;
    const failures = Array.isArray(err?.detail?.failures) ? err.detail.failures : [];
    const code = typeof err?.code === "string" ? err.code : "ALERT_DELIVERY_FAILED";
    failureCode = [code, ...failures].filter(Boolean).join("|").slice(0, 200);
  }

  // ── RECORD the outcome against the SAME attempt ──────────────────────────
  try {
    await (db as any).runTransaction(async (tx: any) => {
      const caseSnap = await tx.get(caseRef);
      if (!caseSnap || !caseSnap.exists) return false;
      const caseData = (caseSnap.data() || {}) as any;
      const delivery = deliveryOf(caseData);
      // A newer attempt took over, or staff settled the case meanwhile: do not
      // rewrite their record with this stale outcome.
      if (Number(delivery.attempts) > claim.attempts) return false;
      if (caseData.status !== "needs_review") return false;
      if (delivery.state === "delivered" && !delivered) return false;

      if (delivered) {
        tx.set(
          caseRef,
          {
            alertDelivery: {
              ...delivery,
              state: "delivered",
              attempts: claim.attempts,
              deliveredAtMs: Date.now(),
              lastError: null,
              leaseUntilMs: 0,
              nextAttemptAtMs: 0,
            },
          },
          { merge: true }
        );
      } else {
        tx.set(
          caseRef,
          {
            alertDelivery: {
              ...delivery,
              state: "pending",
              attempts: claim.attempts,
              lastError: failureCode || "ALERT_DELIVERY_FAILED",
              leaseUntilMs: 0,
              nextAttemptAtMs: Date.now() + alertRetryDelayMs(claim.attempts),
            },
          },
          { merge: true }
        );
      }
      return true;
    });
  } catch (err: any) {
    // The claim lease stays live; once it expires (or the backoff passes) the
    // next sweep retries. Never silent: log with the sanitized code only.
    console.error(
      `[Capture Recovery] could not record alert delivery for order ${args.orderId} ` +
        `(${failureCode || "delivered"}):`,
      err?.message || err
    );
  }

  if (!delivered) {
    console.error(
      `[Capture Recovery] escalation alert NOT delivered for order ${args.orderId} — ` +
        `code ${failureCode || "ALERT_DELIVERY_FAILED"}`
    );
    return "pending";
  }
  return "delivered";
}


/**
 * Moves an already-confirmed order OUT of the scan lane.
 *
 * The channels clear the mirror at confirmation time, but orders confirmed
 * before that existed still sit in `fulfillable`. Without this retirement the
 * first bounded page fills with healthy history and a later crashed paid order
 * is never scanned — the starvation this sweep exists to end. Merge-only and
 * idempotent.
 */
async function retireConfirmedMarker(
  orderId: string,
  paymentId: string,
  order?: any
): Promise<void> {
  // Already-confirmed durability: retiring the scan marker must not be the
  // last write. An order confirmed before the durable POS queue existed (or
  // whose confirm died before stamping it) still owes its KOT — stamp the
  // guarded queue fields here and attempt the same post-confirm push the
  // capture channels use. The helper is `{}` when acceptance/park/
  // processing already owns the row, the push dedupes on recorded
  // acceptance, and a terminal order is never queued or pushed.
  //
  // W5-R6-F1 (P2): the queue stamp is decided from a FRESH TRANSACTIONAL READ,
  // never from the page snapshot this sweep scanned. Computing it from `order`
  // made the merge unconditional on the state it was derived from: a park
  // (`reconciliation_required` / `petpoojaAmbiguousProcessing`) or a POS
  // acceptance (`petpoojaOrderId` / `petpoojaAcceptedNoId`) committing between
  // the page read and this write was overwritten with `pending_retry` — the
  // parked row then retried, and a dead-letter replay could ring the kitchen
  // twice. The retire write therefore re-reads inside `runTransaction` and
  // recomputes the guarded fields from THAT read, exactly as
  // `queueOrderForPetpoojaRetry` does (petpooja/orderPush.ts). Without
  // `runTransaction` the queue stamp FAILS CLOSED: only the idempotent marker
  // lands, and the skipped stamp is logged and snapshotted instead of guessed
  // from a potentially stale snapshot.
  const terminal = order ? isTerminalOrderStatus(order) : false;
  const orderRef = db.collection("orders").doc(orderId);
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      const { posSyncQueueFields } = await import("./posSyncQueue");
      await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(orderRef);
        const freshOrder = (fresh?.exists ? fresh.data() : undefined) as any;
        // A row deleted mid-sweep is not ours to mark.
        if (!freshOrder) return;
        const queueFields = isTerminalOrderStatus(freshOrder)
          ? {}
          : posSyncQueueFields(freshOrder);
        // `captureFulfillmentState` lands even when the queue stamp is skipped
        // (park/acceptance/terminal already own the POS lane): leaving the row
        // in the scanned lane would re-scan it forever.
        tx.set(
          orderRef,
          {
            captureFulfillmentState: "confirmed",
            ...queueFields,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      });
    } else {
      console.warn(
        `[Capture Recovery] no transaction support — retiring order ${orderId} (payment ${paymentId}) without a POS queue stamp (fail closed)`
      );
      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Capture recovery could not queue order ${orderId} for POS retry: no runTransaction support, so no pending_retry stamp was written (fail closed) — the order is confirmed and needs operator attention for the KOT`,
        orderId,
        razorpayPaymentId: paymentId || undefined,
      }).catch(() => undefined);
      await orderRef.set(
        {
          captureFulfillmentState: "confirmed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
  } catch (err: any) {
    console.warn(
      `[Capture Recovery] could not retire the confirmed marker for ${orderId} (payment ${paymentId}):`,
      err?.message || err
    );
    return;
  }
  if (!terminal && order) {
    try {
      const { pushConfirmedOrderToPos } = await import("./razorpay.service");
      await pushConfirmedOrderToPos(orderId);
    } catch (err: any) {
      // The helper never throws by contract; this guards the import itself
      // so a POS-stack fault can never fail the sweep's retirement lane.
      console.warn(
        `[Capture Recovery] already-confirmed KOT push attempt failed for ${orderId} (payment ${paymentId}):`,
        err?.message || err
      );
    }
  }
}

/**
 * One recovery sweep. Exported for the scheduled function and for tests; the
 * function wrapper in `index.ts` owns the scheduler lock and cadence.
 *
 * ORDERING AND PAGINATION (this is what makes the lane truthful):
 *
 *  - the OWED lanes (`refund_failed`, `refund_pending`, `refund_exhausted`) are
 *    read FIRST and each page is CURSORed, so a row-51 owed refund is reached on
 *    the next tick even when the first page is entirely stuck rows;
 *  - `refund_exhausted` rows get ONE durable ops case plus a delivered alert;
 *    they stay in that state (never re-confirmed, never retried financially),
 *    and their alert is retried with capped backoff until a channel
 *    acknowledges;
 *  - `fulfillable` confirmation candidates come LAST with their own budget,
 *    because a healthy backlog must never starve an owed refund.
 *
 * The cursor is a per-lane LAST-DOCUMENT-ID (a string) on the scheduler-lock
 * document, used with `orderBy(documentId()).startAfter(id)`. It is not a source
 * of truth: a lost or legacy value only ever means "start from the beginning",
 * which can duplicate work (harmless, idempotent) but never skips an order.
 */
export async function recoverStuckCaptureFulfilments(
  nowMs: number = Date.now()
): Promise<CaptureRecoveryStats> {
  const stats: CaptureRecoveryStats = {
    scanned: 0,
    candidates: 0,
    completed: 0,
    refunded: 0,
    confirmed: 0,
    retried: 0,
    escalated: 0,
    escalationPending: 0,
    skipped: 0,
    failed: 0,
  };

  // ONE bounded, KEYSET-paged query per recoverable state, all over the SAME
  // top-level field.
  //
  // `captureFulfillmentState` is a mirrored top-level scalar (written beside the
  // nested record on every transition), so Firestore's automatic single-field
  // index serves these equality scans and NO composite index has to be
  // deployed with the job. The only explicit ordering is the document name
  // (`__name__`), which the ordinary single-field index already provides as a
  // tie-breaker.
  //
  // WHY KEYSET AND NOT OFFSET: an offset is positional. Every row a tick
  // processes LEAVES the lane (it becomes `refunded`), so the page shifts under
  // the cursor and rows near the end are never reached while new arrivals keep
  // sorting ahead of them. Paging by "the last document id I saw" is stable
  // under insertion and removal.
  //
  // OWED LANES FIRST: `refund_failed`, `refund_pending`, `refund_exhausted`, then
  // `checking` and `fulfillable` — an owed refund must never wait behind
  // confirmation work.
  const docs: any[] = [];
  // Every lane page read this tick, persisted AFTER processing (W26-R6 P3-4).
  const scanPages: ScannedPage[] = [];
  for (const state of ["refund_failed", "refund_pending", "refund_exhausted", "checking"] as const) {
    const page = await readScanPage(state, nowMs);
    if (page === null) continue; // lane failed; already alarmed
    scanPages.push(page);
    if (state === "checking") {
      // `checking`/`fulfillable` are CONFIRMATION candidates: only a genuinely
      // stalled decision is ours, so fresh work is not even collected.
      for (const doc of page.docs) {
        const data = ((typeof doc?.data === "function" ? doc.data() : doc) || {}) as any;
        const atMs = Number(data?.captureFulfillment?.atMs);
        if (Number.isFinite(atMs) && atMs > 0 && nowMs - atMs < CAPTURE_RECOVERY_AFTER_MS) {
          continue;
        }
        docs.push(doc);
      }
    } else {
      docs.push(...page.docs);
    }
  }

  // `fulfillable` means the decision was made but no channel finished it. Same
  // keyset paging and the same age bound, and it runs LAST so a healthy backlog
  // cannot starve the refund lanes.
  const fulfillablePage = await readScanPage("fulfillable", nowMs);
  if (fulfillablePage) {
    scanPages.push(fulfillablePage);
    for (const doc of fulfillablePage.docs) {
      const data = ((typeof doc?.data === "function" ? doc.data() : doc) || {}) as any;
      const atMs = Number(data?.captureFulfillment?.atMs);
      if (Number.isFinite(atMs) && atMs > 0 && nowMs - atMs < CAPTURE_RECOVERY_AFTER_MS) {
        continue;
      }
      docs.push(doc);
    }
  }

  // ── PENDING FOLLOW-UPS ───────────────────────────────────────────────────
  // A confirmed order LEAVES every recovery lane, yet its "recovered — do NOT
  // refund" follow-up may still be undelivered. Those cases are retried here, by
  // case id, so a transient channel failure cannot silently lose the one message
  // that stops staff refunding a fulfilled order.
  let followUpPage: ScannedPage | null = null;
  const followUpFailedIds = new Set<string>();
  let followUpIndex = 0;
  try {
    // Cursor-paged like every other lane (see `readPendingFollowUpPage`): an
    // unordered `.limit()` re-read the same first page every tick, so
    // permanently pending rows starved all later follow-up alerts.
    followUpPage = await readPendingFollowUpPage();
    const pendingDocs = followUpPage?.docs ?? [];
    for (; followUpIndex < pendingDocs.length; followUpIndex += 1) {
      const caseDoc = pendingDocs[followUpIndex];
      const caseData = ((typeof caseDoc?.data === "function" ? caseDoc.data() : caseDoc) ||
        {}) as any;
      const delivery = deliveryOf(caseData);
      if (delivery.alertKind !== "recovered_confirmed" && delivery.alertKind !== "recovered_compensated") continue;
      if (caseData.status !== "needs_review") continue;
      // A LIVE `sending` lease means another sender may be in flight RIGHT NOW:
      // never send a duplicate. An expired/missing lease is a crashed claim and
      // is handed to `deliverRecoveredConfirmedAlert`, which reclaims it.
      if (delivery.state === "sending" && Number(delivery.leaseUntilMs) > nowMs) continue;
      if (Number(delivery.nextAttemptAtMs) > nowMs) {
        stats.escalationPending += 1;
        continue;
      }
      const result = await deliverRecoveredConfirmedAlert({
        orderId: String(caseData.orderId || ""),
        paymentId: String(caseData.razorpayPaymentId || ""),
        nowMs,
      });
      if (result === "delivered") stats.escalated += 1;
      else if (result === "pending") stats.escalationPending += 1;
    }
  } catch (err: any) {
    // The row that threw is re-read next tick: its id is recorded as failed
    // and the cursor stops immediately before it.
    const failedDoc = followUpPage?.docs?.[followUpIndex];
    if (failedDoc) followUpFailedIds.add(String(failedDoc.id ?? ""));
    console.warn(
      "[Capture Recovery] pending follow-up scan failed — retried next tick:",
      err?.message || err
    );
  }
  if (followUpPage) {
    await persistScanCursorAfterProcessing(followUpPage, followUpFailedIds);
  }

  const seen = new Set<string>();
  // Order ids whose processing did not complete (a throw, or a guard read that
  // failed): their lane cursor must stop before them (W26-R6 P3-4).
  const failedOrderIds = new Set<string>();
  stats.scanned = docs.length;

  for (const doc of docs) {
    const orderId = typeof doc?.id === "string" ? doc.id : "";
    if (!orderId || seen.has(orderId)) continue;
    seen.add(orderId);

    // Hoisted OUT of the try so the catch can escalate a row that THREW before
    // any decision was reached (a malformed order, a datastore fault). A throw
    // before these are known leaves them null/empty and the catch stays
    // conservative.
    let gate: ReturnType<typeof gateOf> = null;
    let paymentId = "";

    try {
      const order = (typeof doc.data === "function" ? doc.data() : doc) || {};
      gate = gateOf(order);
      if (!gate) continue;
      // `refunded` is let through ONLY so the terminal stand-down below can
      // settle it explicitly; every other non-recoverable state is ignored.
      if (gate.state !== "refunded" && !RECOVERABLE_STATES.has(gate.state as CaptureFulfillmentState)) continue;

      paymentId = gate.paymentId || capturedPaymentIdOf(order);
      if (!paymentId) {
        stats.skipped += 1;
        continue;
      }

      // ── REFUNDED IS TERMINAL — BEFORE ANY ATTEMPT-BUDGET REASONING ──────
      // A settled capture can still carry a stale retry count >= the budget
      // (the `refunded` write preserves the attempts that preceded it), and
      // the top-level lane mirror that got this doc scanned may lag the nested
      // record. Budget-first handling here overwrote that terminal success
      // with `refund_exhausted` and paged a MANUAL refund — a double-refund
      // risk on money already returned. Terminal wins, unconditionally.
      if (gate.state === "refunded") {
        stats.refunded += 1;
        stats.completed += 1;
        await settleRecoveredCaptureCoupon(orderId, paymentId, order, true);
        // W6-R6-F1: the nested record is terminal, so persist the truthful
        // lane mirror too. Without it the stale lane that got this row scanned
        // (`refund_pending` / `checking` / ...) survived and the sweep
        // re-settled the same refunded row every tick, for ever.
        await retireRefundedCaptureMirror(orderId, paymentId);
        // W7-R6-F3: the refund is terminal on the money side, so the OPS side
        // must stand down too. This lane (late capture refund / externally
        // settled capture) previously left a permanent `captureStall` counter
        // and an open `needs_review` case with a live escalation alert for money
        // that had already been returned. A delivered alert is left in place;
        // a pending one is superseded. Both calls are best-effort and idempotent
        // — a replay writes nothing new.
        //
        // W8-R6-F1: the same retirement is now EXPORTED and called by the
        // late-capture refund producer itself, because it writes its terminal
        // `refunded` mirror directly and such a row never re-enters this scan.
        await retireRefundedCaptureOpsState(orderId, paymentId);
        continue;
      }

      // ── OWED COMPENSATION FIRST ────────────────────────────────────────────
      // A refund the system already owes is settled (or escalated) BEFORE any
      // lifecycle reasoning. A customer who cancels a still-PLACED order turns
      // it CANCELLED; the old code then treated the row as "nothing to do" and
      // the refund stayed owed forever — and kept occupying this page.
      const owedState =
        gate.state === "refund_failed" ||
        gate.state === "refund_pending" ||
        gate.state === "refund_exhausted";

      if (owedState) {
        // A failed attempt has nothing in flight; a pending one must have aged
        // past its lease before a takeover. This is checked BEFORE counting a
        // candidate, so a freshly-resumed refund is never raced.
        const quietFor =
          gate.state === "refund_failed"
            ? CAPTURE_REFUND_RETRY_BACKOFF_MS
            : CAPTURE_RECOVERY_AFTER_MS;
        if (gate.atMs > 0 && nowMs - gate.atMs < quietFor) {
          stats.skipped += 1;
          continue;
        }
        stats.candidates += 1;

        if (gate.state === "refund_exhausted" || gate.attempts >= CAPTURE_GATE_MAX_ATTEMPTS) {
          // Budget spent (including rows the REAL capture guard already moved to
          // `refund_exhausted`): create/repair the ops case and prove delivery.
          const result = await escalateExhaustedRefund({
            orderId,
            paymentId,
            attempts: Math.max(gate.attempts, CAPTURE_GATE_MAX_ATTEMPTS),
            detail: gate.detail,
            nowMs,
          });
          // The coupon slot of an exhausted compensation is a human's to settle:
          // leave durable evidence behind so it is never silently `reserved`.
          await flagRecoveredCaptureCoupon(
            orderId,
            paymentId,
            Math.max(gate.attempts, CAPTURE_GATE_MAX_ATTEMPTS)
          );
          if (result === "delivered") stats.escalated += 1;
          else if (result === "pending") stats.escalationPending += 1;
          else stats.skipped += 1;
          continue;
        }

        const orderRef = db.collection("orders").doc(orderId);
        const outcome = await guardCaptureFulfillment({
          orderRef,
          orderId,
          razorpayPaymentId: paymentId,
          razorpayOrderId:
            typeof order?.payment?.razorpayOrderId === "string"
              ? order.payment.razorpayOrderId
              : typeof order?.["payment.razorpayOrderId"] === "string"
                ? order["payment.razorpayOrderId"]
                : null,
          orderData: order,
          capturedAmountPaise: capturedPaiseOf(order),
          nowMs,
        });

        if (outcome.outcome === "refunded" || outcome.outcome === "already_compensated") {
          if (
            outcome.outcome === "already_compensated" &&
            outcome.provenance === "foreign_capture"
          ) {
            // W10-R6-F1: `guardCaptureFulfillment` already ran its foreign-capture
            // lane (specific-payment auto-refund or manual park in `ump_term`).
            // The sweep never settles or releases the FIRST capture's order
            // coupon from a foreign capture — skipped on this lane.
            stats.skipped += 1;
            continue;
          }
          stats.refunded += 1;
          stats.completed += 1;
          // The sale is over and the money went back: return the coupon slot.
          await settleRecoveredCaptureCoupon(
            orderId,
            paymentId,
            order,
            outcome.outcome === "refunded" || outcome.refundProven === true
          );
          await clearCaptureStallOnRecovery({
            orderId,
            paymentId,
            outcome: "compensated",
            nowMs,
          });
          continue;
        }
        if (outcome.outcome === "refund_exhausted") {
          const result = await escalateExhaustedRefund({
            orderId,
            paymentId,
            attempts: CAPTURE_GATE_MAX_ATTEMPTS,
            detail: gate.detail,
            nowMs,
          });
          await flagRecoveredCaptureCoupon(orderId, paymentId, CAPTURE_GATE_MAX_ATTEMPTS);
          if (result === "delivered") stats.escalated += 1;
          else if (result === "pending") stats.escalationPending += 1;
          else stats.skipped += 1;
          continue;
        }
        if (
          outcome.outcome === "refund_failed" ||
          outcome.outcome === "pending" ||
          outcome.outcome === "refund_pending"
        ) {
          // `pending` here means a LIVE sibling owns the attempt (a lease
          // refusal), NOT a failure of ours: it must never be escalated, and it
          // must never be re-labelled as an exhausted refund. `refund_pending`
          // is the same shape: the gateway accepted the refund and the probe
          // was a no-op replay, so the lane stays resumable for settlement or
          // bank failure — never escalated, never charged an attempt by us.
          if (outcome.outcome === "pending" || outcome.outcome === "refund_pending") {
            stats.skipped += 1;
            continue;
          }
          // The budget decides whether a human is paged, so it must never be
          // computed from a FAILED read: a null here fell back to the SCANNED
          // attempt count, undercounted an exhausted row as `retried`, and no
          // case or alert was ever raised. Leave the row owed and skip it.
          let after: any = null;
          try {
            after = await orderRef.get();
          } catch (err: any) {
            await reportGuardReadFault({
              orderId,
              paymentId,
              subject: "the order after a failed refund attempt",
              snapshotId: `err_capture_refund_reread_${orderId}`,
              fault: guardReadFaultOf(err),
              err,
            });
            stats.failed += 1;
            failedOrderIds.add(orderId);
            continue;
          }
          const recorded = after?.exists ? gateOf(after.data() as any) : null;
          // A sibling settled this capture while our attempt failed: the
          // re-read gate is `refunded` (with the stale count that got us
          // here). Terminal success beats the budget branch below — never
          // escalate, never flag a coupon conflict for money already back.
          if (recorded?.state === "refunded") {
            stats.refunded += 1;
            stats.completed += 1;
            await settleRecoveredCaptureCoupon(
              orderId,
              paymentId,
              (after.data() || {}) as any,
              true
            );
            continue;
          }
          const used = Math.max(recorded?.attempts ?? 0, gate.attempts);
          if (used >= CAPTURE_GATE_MAX_ATTEMPTS) {
            const result = await escalateExhaustedRefund({
              orderId,
              paymentId,
              attempts: used,
              detail: outcome.detail,
              nowMs,
            });
            await flagRecoveredCaptureCoupon(orderId, paymentId, used);
            if (result === "delivered") stats.escalated += 1;
            else if (result === "pending") stats.escalationPending += 1;
            else stats.skipped += 1;
          } else {
            stats.retried += 1;
          }
          continue;
        }
        // `pending` (a sibling took the lease) or a clear decision: nothing owed
        // to do in this branch.
        stats.skipped += 1;
        continue;
      }

      // A confirmed/terminal LIFECYCLE order needs no CONFIRMATION: it is NOT
      // owed anything, so it is retired out of the scan lane. This runs only for
      // non-owed states — an owed refund is handled above, never here.
      if (isOrderLifecycleConfirmedOrLater(order)) {
        if (gate.state === "fulfillable") {
          await retireConfirmedMarker(orderId, gate.paymentId, order);
          // The sale IS real, but its coupon may still be `reserved`: a
          // confirmation can write CONFIRMED and die before its commit, and this
          // retire is the last automatic chance to close the obligation. A
          // TERMINAL order (cancelled / refunded after the decision) is settled
          // instead — the money is going back, so the coupon is returned, never
          // burned.
          if (isTerminalOrderStatus(order)) {
            // Only a REFUNDED lifecycle proves the money went back; a CANCELLED
            // order may still carry a pending/refusable refund, so its slot
            // stays reserved until the refund lane proves settlement.
            await settleRecoveredCaptureCoupon(
              orderId,
              paymentId,
              order,
              orderStatusCode(order) === "REFUNDED"
            );
          } else {
            await commitRecoveredCaptureCoupon(orderId, paymentId, order);
          }
        }
        stats.skipped += 1;
        continue;
      }

      // Never race a live channel: `checking`/`fulfillable` may still belong to
      // an owner that is deciding right now.
      if (gate.atMs > 0 && nowMs - gate.atMs < CAPTURE_RECOVERY_AFTER_MS) {
        stats.skipped += 1;
        continue;
      }
      stats.candidates += 1;

      // If a stuck-decision case already exists and its alert never landed,
      // retry it on the same lease/backoff. This runs BEFORE the recovery
      // attempt so a permanently broken channel is retried even while recovery
      // keeps failing.
      const stuckRetry = await retryStuckDecisionAlert({
        orderId,
        paymentId,
        state: gate.state as CaptureFulfillmentState,
        nowMs,
      });
      if (stuckRetry === "delivered") stats.escalated += 1;
      else if (stuckRetry === "pending") stats.escalationPending += 1;

      const orderRef = db.collection("orders").doc(orderId);
      const outcome = await guardCaptureFulfillment({
        orderRef,
        orderId,
        razorpayPaymentId: paymentId,
        razorpayOrderId:
          typeof order?.payment?.razorpayOrderId === "string"
            ? order.payment.razorpayOrderId
            : typeof order?.["payment.razorpayOrderId"] === "string"
              ? order["payment.razorpayOrderId"]
              : null,
        orderData: order,
        capturedAmountPaise: capturedPaiseOf(order),
        nowMs,
      });

      if (outcome.outcome === "refunded" || outcome.outcome === "already_compensated") {
        if (
          outcome.outcome === "already_compensated" &&
          outcome.provenance === "foreign_capture"
        ) {
          // W10-R6-F1: same rule as the owed lane — the gate already handled the
          // foreign capture in its own per-payment refund lane. Never release
          // this order's coupon or count a first-capture refund from it.
          stats.skipped += 1;
          continue;
        }
        stats.refunded += 1;
        stats.completed += 1;
        // Same settlement as the owed lane: a compensation completed by this
        // sweep must never leave the coupon `reserved` (nothing else in the
        // system frees it — see `settleRecoveredCaptureCoupon`).
        await settleRecoveredCaptureCoupon(
          orderId,
          paymentId,
          order,
          outcome.outcome === "refunded" || outcome.refundProven === true
        );
        await clearCaptureStallOnRecovery({
          orderId,
          paymentId,
          outcome: "compensated",
          nowMs,
        });
        continue;
      }
      if (outcome.outcome === "refund_failed") {
        // Only reachable from the owed branch above; kept defensive so a future
        // call path cannot silently drop a failure.
        const stall = await recordCaptureRecoveryFailure({
          orderId,
          paymentId,
          state: gate.state as CaptureFulfillmentState,
          nowMs,
        });
        if (stall === "escalated") stats.escalated += 1;
        else if (stall === "pending") stats.escalationPending += 1;
        stats.retried += 1;
        continue;
      }
      if (outcome.outcome === "refund_exhausted") {
        stats.escalated += 1;
        await flagRecoveredCaptureCoupon(orderId, paymentId, CAPTURE_GATE_MAX_ATTEMPTS);
        continue;
      }
      if (outcome.outcome === "pending" || outcome.outcome === "refund_pending") {
        // Another actor took the lease while we looked — or the gateway
        // accepted the refund as pending and it has not settled yet: leave
        // the lane alone. This is NOT a recovery failure and must never
        // count toward a stall.
        stats.skipped += 1;
        continue;
      }

      // fulfillable / already_confirmed: the decision is clear, so finish the
      // job by confirming through the shared routine. This is the SAME call the
      // capture channels make, so a recovered order cannot be both fed and
      // refunded.
      if (outcome.outcome === "fulfillable" || outcome.outcome === "already_confirmed") {
        const fresh = await orderRef.get();
        const live = fresh.exists ? ((fresh.data() || {}) as any) : {};
        if (!captureGateAllowsConfirm(live, paymentId)) {
          // A compensation landed between the decision and this read.
          stats.skipped += 1;
          continue;
        }

        // ── FED-AND-REFUNDED GUARD ─────────────────────────────────────────
        // Only for a row a human was already paged about (an escalated stall
        // case exists): staff can refund in the Razorpay dashboard at any
        // moment, and confirming afterwards would cook food that has already
        // been returned. A healthy row never pays for this extra read.
        // A case that cannot be READ is not an absent case. Coercing this fault
        // to null skipped BOTH the settled-case stand-down and the gateway probe
        // below, then fell through to `completeRecoveredCapture` — i.e. food
        // cooked after staff had already refunded it. Fail CLOSED: no confirm, no
        // probe, one deterministic high-severity snapshot carrying the code.
        let escalatedCase: any = null;
        try {
          escalatedCase = await gateCaseRef(paymentId).get();
        } catch (err: any) {
          await reportGuardReadFault({
            orderId,
            paymentId,
            subject: "the capture ops case",
            snapshotId: `err_capture_guard_unreadable_${orderId}`,
            fault: guardReadFaultOf(err),
            err,
          });
          stats.failed += 1;
          failedOrderIds.add(orderId);
          continue;
        }
        const caseData = escalatedCase?.exists
          ? ((escalatedCase.data() || {}) as any)
          : null;
        const caseStatus =
          caseData && typeof caseData.status === "string" ? caseData.status : "";

        // A case that is NOT `needs_review` has already been settled elsewhere
        // and must STAND DOWN — it is never permission to confirm.
        //
        // `refunded_externally` means the gateway itself refunded this payment,
        // so the next tick must not probe-then-confirm it: that is exactly the
        // fed-and-refunded outcome this guard exists to prevent. It is already
        // recorded, so it needs no new write and no new gateway call.
        //
        // `resolved` / `ignored` (staff or ops) can also describe an
        // out-of-band refund, and a clean gateway probe cannot disprove that.
        // Confirming anyway would be a permanent silent "paid, fed AND refunded"
        // lane, so confirmation is withheld and a deterministic snapshot keeps
        // it visible instead. The legitimate path stays intact: a staff member
        // who actually fulfilled the order moves it to a CONFIRMED lifecycle,
        // and that is retired out of this lane ABOVE, before this block.
        if (caseData && caseStatus !== "needs_review") {
          if (caseStatus !== "refunded_externally") {
            await captureErrorSnapshot(
              {
                source: "payments",
                severity: "medium",
                message:
                  `Capture recovery held order ${orderId}: its ops case is settled as ` +
                  `"${caseStatus}" but the order is still unconfirmed — automatic confirmation ` +
                  `withheld (staff action may already have moved the money). No automatic refund.`,
                orderId,
                razorpayPaymentId: paymentId,
              },
              {
                // One deterministic snapshot per order: this row is re-scanned
                // every tick, and a new doc per tick would be noise, not signal.
                snapshotId: `err_capture_settled_${orderId}`,
              }
            ).catch(() => undefined);
          }
          stats.skipped += 1;
          continue;
        }

        if (caseData) {
          const { probeGatewayRefund } = await import("./razorpay.service");
          const probe = await probeGatewayRefund(paymentId);
          if (probe !== "clean") {
            // `refunded` -> record it and stand down; `unknown` -> fail CLOSED
            // for this tick without counting a recovery failure (an unreadable
            // gateway is not evidence the customer is stuck).
            if (probe === "refunded") {
              // W10-R6-F2: `markCaseRefundedExternally` alone left the order's
              // `captureStall` counter live (and its `escalatedAtMs` bookkeeping
              // behind), so a refund the gateway already made still looked like a
              // stalled decision to every other reader. The unified retirement
              // clears BOTH halves — the case verdict and the stall — and is
              // idempotent, exactly as the sweep's terminal `refunded` lane does.
              await retireRefundedCaptureOpsState(orderId, paymentId);
              stats.skipped += 1;
            } else {
              await captureErrorSnapshot({
                source: "payments",
                severity: "medium",
                message:
                  `Refund probe unreadable for escalated order ${orderId} — automatic ` +
                  `confirmation withheld this tick (fail closed)`,
                orderId,
                razorpayPaymentId: paymentId,
              }).catch(() => undefined);
              stats.skipped += 1;
            }
            continue;
          }
        }

        const { completeRecoveredCapture } = await import("./razorpay.service");
        // HONEST LIMIT: a dashboard refund can still land between this gateway
        // read and the confirmation transaction below; that window is small
        // (one order-doc write) and unavoidable without a gateway-side lock, so
        // the follow-up alert is the backstop rather than a claim of
        // impossibility.
        const confirmed = await completeRecoveredCapture({
          orderId,
          razorpayPaymentId: paymentId,
          orderData: live,
        });
        if (confirmed) {
          stats.confirmed += 1;
          stats.completed += 1;
          await clearCaptureStallOnRecovery({
            orderId,
            paymentId,
            outcome: "confirmed",
            nowMs,
          });
        } else {
          // A paid customer whose confirmation keeps failing must reach a human.
          // The stall is counted transactionally and escalated on the SAME
          // durable outbox once it has lasted an hour; the gate state, the money
          // and the automatic retries are all left untouched, so a later success
          // still wins.
          const stall = await recordCaptureRecoveryFailure({
            orderId,
            paymentId,
            state: gate.state as CaptureFulfillmentState,
            nowMs,
          });
          if (stall === "escalated") stats.escalated += 1;
          else if (stall === "pending") stats.escalationPending += 1;
          stats.retried += 1;
        }
        continue;
      }

      stats.skipped += 1;
    } catch (err: any) {
      stats.failed += 1;
      failedOrderIds.add(orderId);
      console.warn(
        `[Capture Recovery] failed to recover order ${orderId} — retried next tick:`,
        err?.message || err,
        err?.stack
      );

      // ── EXCEPTION PATH ESCALATION ──────────────────────────────────────────
      // A row that THROWS on every sweep (malformed order, datastore fault) is
      // exactly as stuck as one whose confirmation returns false — and before
      // this it looped forever, because the normal stall counter was never
      // reached. Only DECISION lanes are counted here: the owed refund lanes
      // (`refund_failed`/`refund_pending`/`refund_exhausted`) have their own
      // budget and escalation, and a lease refusal or a skip never reaches the
      // catch at all.
      //
      // Best effort: if recording throws too, the medium snapshot below still
      // runs and the sweep loop continues with the next order.
      const decisionLane =
        !!gate &&
        !!paymentId &&
        (gate.state === "checking" || gate.state === "fulfillable");
      if (decisionLane) {
        try {
          const stall = await recordCaptureRecoveryFailure({
            orderId,
            paymentId,
            state: gate!.state as CaptureFulfillmentState,
            nowMs,
          });
          if (stall === "escalated") stats.escalated += 1;
          else if (stall === "pending") stats.escalationPending += 1;
        } catch (recordErr: any) {
          console.warn(
            `[Capture Recovery] stall recording failed for order ${orderId} ` +
              `(the row stays retried, not escalated):`,
            recordErr?.message || recordErr
          );
        }
      }

      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Capture-fulfilment recovery failed for order ${orderId}; it will be retried next tick`,
        orderId,
        errorStack: err?.stack,
      }).catch(() => undefined);
    }
  }

  // Persist every lane's cursor only AFTER its page was processed (W26-R6
  // P3-4): a failed row stops its lane's cursor immediately before it, so the
  // next tick re-reads it even while the lane stays constantly full. A tick
  // killed earlier never reaches this write, so the previous cursor stands and
  // nothing behind it is skipped.
  for (const page of scanPages) {
    await persistScanCursorAfterProcessing(page, failedOrderIds);
  }

  // Webhook-resilient recovery:
  // 1) Orders already stamped `unpaidExpiryBlockedCapture.gatewayStatus == "captured"`
  //    (when both foreground verifyPayment and Razorpay webhooks missed).
  // 2) Young unconfirmed PLACED online drafts (`>= 2m` old, `paymentStarted` /
  //    gateway-bound) so dropped UPI redirects confirm within 5 min instead of
  //    waiting 30+ min for unpaid-expiry to stamp blockedCapture.
  await recoverBlockedAndPendingOnlineCaptures(nowMs, stats, seen);

  // 3) Poll `refund_pending` orders (and `duplicate_capture_refunds`) via
  //    `razorpay.refunds.fetch` when `refund.processed`/`refund.failed` webhooks
  //    do not arrive.
  try {
    const { pollPendingGatewayRefunds } = await import("./refundPoll");
    const pollStats = await pollPendingGatewayRefunds(nowMs);
    stats.refundPolled = (stats.refundPolled ?? 0) + pollStats.scanned;
    stats.refundSettled = (stats.refundSettled ?? 0) + pollStats.settled;
    stats.refundFailedReleased =
      (stats.refundFailedReleased ?? 0) + pollStats.failedReleased;
    stats.completed += pollStats.settled + pollStats.dupCapSettled;
    stats.failed += pollStats.failed;
  } catch (err: any) {
    console.warn(
      "[Capture Recovery] pending refund poll step failed (retried next tick):",
      err?.message || err
    );
  }

  return stats;
}

const BLOCKED_CAPTURES_LANE = "blocked_captures";
const PLACED_UNCONFIRMED_CAPTURES_LANE = "placed_unconfirmed_captures";
const PLACED_RECOVERY_MAX_PAGES = 2;
const PLACED_RECOVERY_MAX_PROBES = 20;
const PLACED_CAPTURE_MIN_AGE_MS = 2 * 60_000;

function extractEpochMs(value: any): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  if (value && typeof value.toMillis === "function") {
    const ms = Number(value.toMillis());
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (value && typeof value.toDate === "function") {
    const dt = value.toDate();
    return dt instanceof Date && Number.isFinite(dt.getTime()) ? dt.getTime() : null;
  }
  const sec = Number(value?.seconds ?? value?._seconds);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
}

function hasAnyGatewayOrderOrPaymentId(order: Record<string, any>): boolean {
  const values = [
    order?.razorpayOrderId,
    order?.razorpayPaymentId,
    order?.payment?.razorpayOrderId,
    order?.payment?.razorpayPaymentId,
    order?.["payment.razorpayOrderId"],
    order?.["payment.razorpayPaymentId"],
    order?.paymentAttempt?.razorpayOrderId,
    order?.paymentAttempt?.razorpayPaymentId,
  ];
  return values.some((v) => typeof v === "string" && v.trim() !== "");
}

function oldestAnchorAgeMs(order: Record<string, any>, nowMs: number): number | null {
  const candidates = [
    extractEpochMs(order?.paymentAttempt?.startedAt),
    extractEpochMs(order?.onlineDraft?.createdAtMs),
    extractEpochMs(order?.placedAt),
    extractEpochMs(order?.createdAt),
  ].filter((v): v is number => v !== null);
  if (candidates.length === 0) return null;
  const newestStart = Math.max(...candidates);
  return nowMs - newestStart;
}

async function readSingleFieldScanPage(
  lane: string,
  field: string,
  value: any,
  startedAfterOverride?: string
): Promise<ScannedPage | null> {
  const lastId =
    startedAfterOverride !== undefined
      ? startedAfterOverride
      : await readScanCursor(lane);
  try {
    let query: any = db.collection("orders").where(field, "==", value);
    if (typeof query?.orderBy === "function") {
      query = query.orderBy(FieldPath.documentId());
      if (lastId && typeof query?.startAfter === "function") {
        query = query.startAfter(lastId);
      }
    }
    if (typeof query?.limit === "function") {
      query = query.limit(CAPTURE_RECOVERY_SCAN_LIMIT);
    }
    const page = await query.get();
    const found = Array.isArray(page?.docs) ? page.docs : [];
    return {
      lane,
      docs: found,
      startedAfter: lastId,
      isLastPage: found.length < CAPTURE_RECOVERY_SCAN_LIMIT,
    };
  } catch (err: any) {
    // Log without emitting a scan-fault snapshot so existing capture-gate
    // scan-fault dedupe contracts stay exact; single-field queries require no
    // composite index.
    console.warn(
      `[Capture Recovery] single-field scan failed for lane ${lane} — skipped this tick:`,
      err?.message || err
    );
    return null;
  }
}

async function recoverBlockedAndPendingOnlineCaptures(
  nowMs: number,
  stats: CaptureRecoveryStats,
  seen: Set<string>
): Promise<void> {
  if (!db || typeof db.collection !== "function") return;

  const recoverOrderPayments = async (args: {
    doc: any;
    order: Record<string, any>;
    orderId: string;
    markerGatewayOrderId?: string;
    markerPaymentId?: string;
    source: "blocked_capture_recovery" | "pending_draft_recovery";
  }): Promise<"recovered" | "uncaptured" | "error"> => {
    const { doc, order, orderId, markerGatewayOrderId, markerPaymentId, source } = args;
    const { getRazorpayClient } = await import("./razorpayClient");
    let razorpay: any = null;
    try {
      razorpay = getRazorpayClient();
    } catch {
      razorpay = null;
    }
    const canFetchByOrder = typeof razorpay?.orders?.fetchPayments === "function";
    const canFetchByPayment = typeof razorpay?.payments?.fetch === "function";
    if (!razorpay || (!canFetchByOrder && !canFetchByPayment)) {
      return "uncaptured";
    }

    const {
      collectBoundGatewayOrderIds,
      fetchGatewayOrderPayments,
      withDeadline,
    } = await import("./recheckPayment");

    let bindingGatewayOrderIds: string[] = [];
    let bindingUnavailableErr: any = null;
    try {
      const binding = await collectBoundGatewayOrderIds(db, orderId, order);
      bindingGatewayOrderIds = binding.gatewayOrderIds;
    } catch (err: any) {
      if (err?.code !== "RECHECK_BINDING_UNAVAILABLE") throw err;
      if (source !== "blocked_capture_recovery") throw err;
      bindingUnavailableErr = err;
    }
    // When an order exceeds collectBoundGatewayOrderIds' fan-out cap (>5 intents),
    // Lane B1 still probes the marker and order-level gateway IDs directly so a
    // captured payment can recover without wedging the scan cursor.
    const directGatewayOrderIds = bindingUnavailableErr
      ? [
          markerGatewayOrderId,
          typeof order?.payment?.razorpayOrderId === "string"
            ? order.payment.razorpayOrderId.trim()
            : "",
          typeof order?.razorpayOrderId === "string" ? order.razorpayOrderId.trim() : "",
        ]
      : [markerGatewayOrderId];
    const candidateGatewayOrders = [
      ...directGatewayOrderIds,
      ...bindingGatewayOrderIds,
    ].filter((id, idx, arr): id is string => !!id && arr.indexOf(id) === idx);

    const allPayments: any[] = [];
    const gatewayOrderHintByPayment = new WeakMap<object, string>();
    let fetchError: any = null;

    if (canFetchByOrder && candidateGatewayOrders.length > 0) {
      for (const rzpOrderId of candidateGatewayOrders) {
        try {
          const items = await fetchGatewayOrderPayments(razorpay, rzpOrderId, 3_500);
          for (const item of items) {
            if (item && typeof item === "object") {
              gatewayOrderHintByPayment.set(item, rzpOrderId);
            }
          }
          allPayments.push(...items);
        } catch (err: any) {
          fetchError = err;
        }
      }
    }

    if (allPayments.length === 0 && markerPaymentId && canFetchByPayment) {
      try {
        const single = await withDeadline(
          Promise.resolve(razorpay.payments.fetch(markerPaymentId)),
          3_500
        );
        if (single && typeof single === "object" && typeof single.status === "string") {
          if (typeof single.order_id === "string" && single.order_id.trim()) {
            gatewayOrderHintByPayment.set(single, single.order_id.trim());
          } else if (markerGatewayOrderId) {
            gatewayOrderHintByPayment.set(single, markerGatewayOrderId);
          }
          allPayments.push(single);
        }
      } catch (err: any) {
        fetchError = err;
      }
    }

    const recordedId = capturedPaymentIdOf(order);
    const capturedPayments = allPayments
      .filter((p) => String(p?.status ?? "").trim().toLowerCase() === "captured")
      .sort((a, b) => {
        const aPrimary = recordedId && String(a?.id || "").trim() === recordedId ? 0 : 1;
        const bPrimary = recordedId && String(b?.id || "").trim() === recordedId ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;
        return (Number(a?.created_at) || 0) - (Number(b?.created_at) || 0);
      });

    if (capturedPayments.length === 0) {
      if (fetchError) throw fetchError;
      if (bindingUnavailableErr) throw bindingUnavailableErr;
      if (source === "blocked_capture_recovery") {
        const refundedPayment = allPayments.find(
          (p) => String(p?.status ?? "").trim().toLowerCase() === "refunded"
        );
        if (refundedPayment) {
          const orderRef = doc.ref || db.collection("orders").doc(orderId);
          const refundedPayId =
            typeof refundedPayment.id === "string" ? refundedPayment.id.trim() : null;
          const { hasServerConfirmedPayment } = await import("../orders/paymentGate");
          if (!hasServerConfirmedPayment(order)) {
            await orderRef
              .set(
                {
                  unpaidExpiryBlockedCapture: null,
                  reconciliation: {
                    state: "payment_review",
                    reason: "capture_refunded_at_gateway",
                    ...(refundedPayId ? { razorpayPaymentId: refundedPayId } : {}),
                  },
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              )
              .catch(() => undefined);
            await captureErrorSnapshot(
              {
                source: "payments",
                severity: "medium",
                message: `Blocked-capture order ${orderId} shows gateway status refunded (${refundedPayId || "unknown"}) without local confirmation — retired blocked-capture marker to payment_review`,
                orderId,
                ...(refundedPayId ? { razorpayPaymentId: refundedPayId } : {}),
              },
              { snapshotId: `err_blocked_capture_refunded_${orderId}` }
            ).catch(() => undefined);
          } else {
            await orderRef
              .set(
                {
                  unpaidExpiryBlockedCapture: null,
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              )
              .catch(() => undefined);
          }
        }
        stats.skipped += 1;
      }
      return "uncaptured";
    }

    const svc: any = await import("./razorpay.service");
    if (typeof svc?.recoverCapturedGatewayPayment !== "function") {
      if (source === "blocked_capture_recovery") stats.skipped += 1;
      return "uncaptured";
    }

    if (source === "pending_draft_recovery") {
      stats.scanned += 1;
    }
    stats.candidates += 1;

    let anyChanged = false;
    for (const captured of capturedPayments) {
      const hintOrderId =
        (typeof captured?.order_id === "string" && captured.order_id.trim()) ||
        (captured && typeof captured === "object"
          ? gatewayOrderHintByPayment.get(captured) || ""
          : "") ||
        markerGatewayOrderId ||
        "";

      const result = await svc.recoverCapturedGatewayPayment({
        orderId,
        razorpayOrderId: hintOrderId || null,
        payment: captured,
        orderRef: doc.ref || db.collection("orders").doc(orderId),
        source,
      });

      if (result.kind === "confirmed") {
        stats.confirmed += 1;
        stats.completed += 1;
        anyChanged = true;
      } else if (result.kind === "compensated_refunded") {
        stats.refunded += 1;
        stats.completed += 1;
        anyChanged = true;
      } else if (result.kind === "terminal_late_capture") {
        if (result.refunded) {
          stats.refunded += 1;
          stats.completed += 1;
        } else {
          stats.skipped += 1;
        }
        anyChanged = true;
      } else if (
        result.kind === "not_recoverable" &&
        result.reason === "payment_has_gateway_refund" &&
        source === "blocked_capture_recovery"
      ) {
        const orderRef = doc.ref || db.collection("orders").doc(orderId);
        await orderRef
          .set(
            {
              unpaidExpiryBlockedCapture: null,
              reconciliation: {
                state: "payment_review",
                reason: "capture_refunded_at_gateway",
                ...(result.paymentId ? { razorpayPaymentId: result.paymentId } : {}),
              },
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          )
          .catch(() => undefined);
        stats.skipped += 1;
      } else if (result.kind !== "pending") {
        stats.skipped += 1;
        if (source === "blocked_capture_recovery" && result.kind !== "already_confirmed") {
          anyChanged = true;
        }
      } else {
        stats.skipped += 1;
      }
    }

    if (anyChanged) {
      if (source === "blocked_capture_recovery") {
        stats.blockedCapturesRecovered = (stats.blockedCapturesRecovered ?? 0) + 1;
      } else {
        stats.pendingDraftsRecovered = (stats.pendingDraftsRecovered ?? 0) + 1;
      }
    }
    return "recovered";
  };

  // Lane B1: recover orders flagged with `unpaidExpiryBlockedCapture.gatewayStatus == "captured"`.
  const blockedPage = await readSingleFieldScanPage(
    BLOCKED_CAPTURES_LANE,
    "unpaidExpiryBlockedCapture.gatewayStatus",
    "captured"
  );
  if (blockedPage) {
    const blockedFailedIds = new Set<string>();
    const { hasServerConfirmedPayment } = await import("../orders/paymentGate");
    for (const doc of blockedPage.docs) {
      const orderId = typeof doc?.id === "string" ? doc.id : "";
      if (!orderId || seen.has(orderId)) continue;
      seen.add(orderId);

      const order = ((typeof doc.data === "function" ? doc.data() : doc) ||
        {}) as Record<string, any>;
      const marker = order?.unpaidExpiryBlockedCapture;
      if (!marker || typeof marker !== "object" || marker.gatewayStatus !== "captured") {
        continue;
      }

      stats.scanned += 1;
      try {
        if (
          !isTerminalOrderStatus(order) &&
          isOrderLifecycleConfirmedOrLater(order) &&
          hasServerConfirmedPayment(order)
        ) {
          const orderRef = doc.ref || db.collection("orders").doc(orderId);
          await orderRef.set(
            {
              unpaidExpiryBlockedCapture: null,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          stats.skipped += 1;
          continue;
        }

        await recoverOrderPayments({
          doc,
          order,
          orderId,
          markerGatewayOrderId:
            typeof marker.razorpayOrderId === "string"
              ? marker.razorpayOrderId.trim()
              : undefined,
          markerPaymentId:
            typeof marker.razorpayPaymentId === "string"
              ? marker.razorpayPaymentId.trim()
              : undefined,
          source: "blocked_capture_recovery",
        });
      } catch (err: any) {
        stats.failed += 1;
        if (err?.code === "RECHECK_BINDING_UNAVAILABLE") {
          console.warn(
            `[Capture Recovery] blocked-capture binding unavailable for order ${orderId} — advancing cursor past it to prevent lane wedge:`,
            err?.message || err
          );
          await captureErrorSnapshot(
            {
              source: "payments",
              severity: "high",
              message: `Blocked-capture recovery skipped order ${orderId} due to RECHECK_BINDING_UNAVAILABLE (>5 gateway intents or unreadable intent binding); cursor advanced to prevent lane starvation`,
              orderId,
              errorStack: err?.stack,
            },
            { snapshotId: `err_blocked_capture_binding_${orderId}` }
          ).catch(() => undefined);
          continue;
        }
        blockedFailedIds.add(orderId);
        console.warn(
          `[Capture Recovery] blocked-capture recovery failed for order ${orderId} — retried next tick:`,
          err?.message || err
        );
        await captureErrorSnapshot({
          source: "payments",
          severity: "medium",
          message: `Blocked-capture recovery failed for order ${orderId}; it will be retried next tick`,
          orderId,
          errorStack: err?.stack,
        }).catch(() => undefined);
        // Stop paging before the failed doc so the resume cursor stays at it
        // and later docs are not processed out-of-order past a gateway outage.
        break;
      }
    }
    await persistScanCursorAfterProcessing(blockedPage, blockedFailedIds);
  }

  // Lane B2: fast recovery (< 30m) for live PLACED online drafts whose checkout
  // started (`onlineDraft.paymentStarted` or gateway id on doc), when customer
  // closed UPI app without foreground verify/recheck and webhooks failed.
  const {
    isOnlineCustomerOrder,
    hasServerConfirmedPayment,
    hasCapturedPayment,
  } = await import("../orders/paymentGate");
  let placedCursor = await readScanCursor(PLACED_UNCONFIRMED_CAPTURES_LANE);
  let gatewayProbes = 0;

  for (let pageIndex = 0; pageIndex < PLACED_RECOVERY_MAX_PAGES; pageIndex += 1) {
    if (gatewayProbes >= PLACED_RECOVERY_MAX_PROBES) break;
    const placedPage = await readSingleFieldScanPage(
      PLACED_UNCONFIRMED_CAPTURES_LANE,
      "status.code",
      "PLACED",
      placedCursor
    );
    if (!placedPage) break;

    const placedFailedIds = new Set<string>();
    let stoppedEarly = false;

    for (const doc of placedPage.docs) {
      const orderId = typeof doc?.id === "string" ? doc.id : "";
      if (!orderId || seen.has(orderId)) continue;

      const order = ((typeof doc.data === "function" ? doc.data() : doc) ||
        {}) as Record<string, any>;

      if (!isOnlineCustomerOrder(order)) continue;
      if (hasServerConfirmedPayment(order) || hasCapturedPayment(order)) continue;
      if (order?.captureFulfillmentState || gateOf(order)) continue;
      if (order?.unpaidExpiryBlockedCapture?.gatewayStatus === "captured") continue;
      if (order?.reconciliation || order?.["reconciliation.state"]) continue;

      const topPaymentStatus = String(order?.paymentStatus ?? "").trim().toLowerCase();
      const nestedPaymentStatus = String(order?.payment?.status ?? "pending")
        .trim()
        .toLowerCase();
      const isRecoverableDraftStatus = (status: string) =>
        status === "pending" || status === "failed";
      if (
        !isRecoverableDraftStatus(topPaymentStatus) ||
        !isRecoverableDraftStatus(nestedPaymentStatus)
      ) {
        continue;
      }

      const paymentStarted =
        order?.onlineDraft?.paymentStarted === true || hasAnyGatewayOrderOrPaymentId(order);
      if (!paymentStarted) continue;

      const ageMs = oldestAnchorAgeMs(order, nowMs);
      if (ageMs === null || ageMs < PLACED_CAPTURE_MIN_AGE_MS) continue;

      if (gatewayProbes >= PLACED_RECOVERY_MAX_PROBES) {
        // Stop cursor before unprobed candidate so it is checked first next tick.
        placedFailedIds.add(orderId);
        stoppedEarly = true;
        break;
      }
      gatewayProbes += 1;
      seen.add(orderId);

      try {
        await recoverOrderPayments({
          doc,
          order,
          orderId,
          source: "pending_draft_recovery",
        });
      } catch (err: any) {
        stats.failed += 1;
        if (err?.code === "RECHECK_BINDING_UNAVAILABLE") {
          console.warn(
            `[Capture Recovery] pending-draft binding unavailable for ${orderId} — advancing cursor past it to prevent lane wedge:`,
            err?.message || err
          );
          await captureErrorSnapshot(
            {
              source: "payments",
              severity: "medium",
              message: `Pending-draft capture recovery skipped order ${orderId} due to RECHECK_BINDING_UNAVAILABLE (>5 gateway intents or unreadable intent binding); cursor advanced to prevent lane starvation`,
              orderId,
              errorStack: err?.stack,
            },
            { snapshotId: `err_pending_draft_binding_${orderId}` }
          ).catch(() => undefined);
          continue;
        }
        placedFailedIds.add(orderId);
        console.warn(
          `[Capture Recovery] pending-draft capture recovery failed for ${orderId}:`,
          err?.message || err
        );
      }
    }

    await persistScanCursorAfterProcessing(placedPage, placedFailedIds);
    if (stoppedEarly || placedPage.isLastPage) break;
    placedCursor = String(placedPage.docs[placedPage.docs.length - 1]?.id ?? "");
    if (!placedCursor) break;
  }
}
