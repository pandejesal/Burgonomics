import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { config } from "../../config/env";
import { getRazorpayClient } from "./razorpayClient";

/**
 * C11 / A1-payments finding 4 (High) — the `awaiting_capture` dead end.
 *
 * `verifyPayment` refuses an authorized-but-uncaptured payment
 * (`PAYMENT_NOT_CAPTURED`), stamps `paymentStatus: "awaiting_capture"` and
 * throws. NOTHING ever read that state again:
 *
 *   • `isUnsafeToExpire` (paymentGate.ts) treats it as "money may be moving",
 *     so the abandoned-unpaid sweep could never cancel the order;
 *   • no job looked for it, and `POST /discrepancies/resolve` only marks the
 *     `payment_discrepancies` row resolved — it never touches the order;
 *   • so the order sat PLACED for ever (visible on the Partner KDS), and the
 *     authorization hold on the customer's card was never voided by us.
 *
 * This sweep closes the loop the way the audit asked: it RE-READS the payment at
 * the gateway and
 *   • when the hold is GONE (`failed` / `created` / `cancelled` — nothing
 *     captured, nothing authorized), it releases the marker and records why, so
 *     the ordinary expiry sweep can cancel the order with
 *     `payment_not_completed`;
 *   • while the gateway still reports `authorized`, the order stays blocked
 *     (money IS reserved) and is parked visibly for a human;
 *   • when the gateway reports `captured`, the money moved and this sweep must
 *     not touch it: it escalates for reconciliation and leaves the order alone;
 *   • an unreadable gateway is an UNKNOWN: nothing is written and the next tick
 *     retries. (Fail closed: an unanswered gateway is never "unpaid".)
 *
 * Razorpay's documented lifetime for an authorization is 3 days
 * (https://razorpay.com/docs/payments/payments/capture-settings, "Manual Capture
 * Timeout"); anything not captured inside it is auto-refunded by the gateway.
 * That is exactly why the marker must be resolved by US rather than left as a
 * permanent block: the hold disappears without any event of ours.
 */

export const AWAITING_CAPTURE_SCAN_LIMIT = 50;

/**
 * A single fixed 50-document page (in Firestore's default id order) had no
 * cursor, unlike `captureRecovery.ts` and `expireUnpaidOrders.ts`, so more than
 * 50 parked holds starved every later order for ever — the sweep reported
 * `scanned: 50` as if it were healthy. The scan now pages by keyset on document
 * id and stops on a short page or this hard page bound.
 */
export const AWAITING_CAPTURE_MAX_SCAN_PAGES = 10;
/**
 * W26-R6 (P3-3): the scheduled tick is hard-killed at its 300s timeout, and a
 * kill never reaches the cursor write at the end of this sweep. A tick that
 * scanned a large parked lane therefore repeated the same prefix for ever and
 * the orders behind it never left the lane. The sweep stops ITSELF on this
 * budget (the schedule timeout minus a margin for the final writes) and
 * persists its resume point as if the page had ended there. Overridable in
 * tests through `AwaitingCaptureSweepOptions`.
 */
export const AWAITING_CAPTURE_TIME_BUDGET_MS = 240_000;
/** Scheduler-owned cursor, not a source of truth: a lost value only means
 * "start from the head next tick" (every action here is idempotent). It is
 * persisted only AFTER the orders before it were processed, so it can never
 * skip an order a failed or interrupted tick left behind (W25-R6-01). */
const AWAITING_CAPTURE_CURSOR_DOC = "awaiting-capture-cursor";

/** Re-alert an unresolved authorization hold at most this often. */
export const AWAITING_CAPTURE_ALERT_INTERVAL_MS = 6 * 60 * 60_000;

/**
 * Test-only seam for the gateway payment read (same shape as
 * `__setPaymentsFetchForTests`): production always goes through the SDK client.
 */
let awaitingCaptureFetchOverride: ((paymentId: string) => Promise<any>) | null = null;

export function __setAwaitingCaptureFetchForTests(
  fn: ((paymentId: string) => Promise<any>) | null
): void {
  awaitingCaptureFetchOverride = fn;
}

/**
 * W24-R6-01: sends ONE high-severity page for an order and records the
 * suppression stamp ONLY after a transport acknowledged the send
 * (`requireAlertDelivery`), so a failed alert stays due next tick instead of
 * silencing the condition for the whole interval. The deterministic snapshot id
 * makes every retry overwrite one `dev_error_snapshots` row instead of adding a
 * new random-id row per tick.
 */
async function alertOncePerInterval(params: {
  orderId: string;
  order: any;
  markerField: string;
  snapshotId: string;
  snapshot: Parameters<typeof captureErrorSnapshot>[0];
  nowMs: number;
}): Promise<void> {
  const { orderId, order, markerField, snapshotId, snapshot, nowMs } = params;
  const prior = order?.[markerField];
  if (typeof prior === "number" && nowMs - prior < AWAITING_CAPTURE_ALERT_INTERVAL_MS) {
    return;
  }
  try {
    await captureErrorSnapshot(snapshot, { requireAlertDelivery: true, snapshotId });
  } catch (err: any) {
    console.warn(
      `[Awaiting Capture] alert for ${orderId} was not delivered — it stays due next tick:`,
      err?.message || err
    );
    return;
  }
  try {
    await db.collection("orders").doc(orderId).set({ [markerField]: nowMs }, { merge: true });
  } catch (err: any) {
    // The page WAS delivered, so this is not a sweep failure: a lost marker only
    // means the condition may be paged again next tick. Never bubble it to the
    // per-order catch, which would report the order as unprocessed.
    console.warn(
      `[Awaiting Capture] alert marker for ${orderId} could not be persisted (page was sent):`,
      err?.message || err
    );
  }
}

export interface AwaitingCaptureSweepStats {
  scanned: number;
  resolved: number;
  stillAuthorized: number;
  capturedNeedsReconcile: number;
  unknown: number;
  failed: number;
  /** True when the scan stopped at the per-tick page bound with more to read. */
  pageCapped?: boolean;
  /** True when the sweep stopped itself at its time budget (see below). */
  deadlineHit?: boolean;
}

export interface AwaitingCaptureSweepOptions {
  /** Injectable clock for the per-tick time budget (tests advance it). */
  clock?: () => number;
  /** Overrides `AWAITING_CAPTURE_TIME_BUDGET_MS` (tests use a tiny budget). */
  budgetMs?: number;
}

type GatewayHoldState =
  | { kind: "hold_gone"; gatewayStatus: string }
  | { kind: "still_authorized"; gatewayStatus: string }
  | { kind: "captured"; gatewayStatus: string }
  | { kind: "unknown"; detail: string };

function classifyPayment(payment: any): GatewayHoldState {
  if (!payment || typeof payment !== "object") {
    return { kind: "unknown", detail: "gateway returned no payment object" };
  }
  const status = String(payment.status ?? "").trim().toLowerCase();
  if (status === "captured" || status === "refunded") {
    // `refunded` here means the gateway already returned the money (for
    // example after the authorization timeout). Either way WE must not treat
    // it as "nothing happened" silently — both are escalated.
    return { kind: "captured", gatewayStatus: status };
  }
  if (status === "authorized") {
    return { kind: "still_authorized", gatewayStatus: status };
  }
  if (status === "failed" || status === "created" || status === "cancelled") {
    // `created` = the customer never completed the flow; `failed` = declined;
    // `cancelled` = the hold was released. None of them reserves money.
    return { kind: "hold_gone", gatewayStatus: status };
  }
  return { kind: "unknown", detail: `unrecognised gateway status "${status || "(empty)"}"` };
}

/** The payment id this parked order is waiting on, across both write shapes. */
function awaitingCapturePaymentIdOf(order: any): string {
  const nested = order?.payment?.awaitingCapturePaymentId;
  if (typeof nested === "string" && nested.trim()) return nested.trim();
  const captured = order?.payment?.razorpayPaymentId ?? order?.["payment.razorpayPaymentId"];
  return typeof captured === "string" ? captured.trim() : "";
}

/**
 * Reads the keyset cursor (last document id seen). Only a non-empty STRING is
 * usable; anything else RESETS to "start from the head", never paging from a
 * bogus boundary.
 */
async function readAwaitingCaptureCursor(): Promise<string> {
  try {
    const snap = await db.collection("scheduler_locks").doc(AWAITING_CAPTURE_CURSOR_DOC).get();
    const value = snap.exists ? (snap.data() as any)?.cursorId : undefined;
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeAwaitingCaptureCursor(cursorId: string): Promise<void> {
  try {
    await db
      .collection("scheduler_locks")
      .doc(AWAITING_CAPTURE_CURSOR_DOC)
      .set({ cursorId: cursorId || "", updatedAt: Date.now() }, { merge: true });
  } catch (err: any) {
    // Never fatal: a lost cursor re-scans from the head next tick.
    console.warn(
      "[Awaiting Capture] cursor write failed (non-blocking):",
      err?.message || err
    );
  }
}

/**
 * Reads ONE keyset page of parked orders, resuming after `cursorId`. Ordering by
 * document id keeps the query on the automatic single-field index on
 * `paymentStatus`, so no composite index is needed.
 *
 * A datastore stub without orderBy/startAfter degrades to the single bounded
 * page it can serve — never an error.
 */
async function readAwaitingCapturePage(cursorId: string): Promise<any[]> {
  let query: any = db
    .collection("orders")
    .where("paymentStatus", "==", "awaiting_capture");
  const canPage =
    typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
  if (canPage) {
    query = query.orderBy(FieldPath.documentId());
    if (cursorId) query = query.startAfter(cursorId);
  } else if (cursorId) {
    return [];
  }
  if (typeof query?.limit === "function") query = query.limit(AWAITING_CAPTURE_SCAN_LIMIT);
  const snap = await query.get();
  return Array.isArray(snap?.docs) ? snap.docs : [];
}

/**
 * Resolves every order parked in `awaiting_capture` whose gateway truth allows a
 * decision. Never throws for one bad order.
 */
export async function sweepAwaitingCaptureOrders(
  nowMs: number = Date.now(),
  options: AwaitingCaptureSweepOptions = {}
): Promise<AwaitingCaptureSweepStats> {
  const stats: AwaitingCaptureSweepStats = {
    scanned: 0,
    resolved: 0,
    stillAuthorized: 0,
    capturedNeedsReconcile: 0,
    unknown: 0,
    failed: 0,
  };

  // Per-tick time budget (W26-R6 P3-3): the scheduler kills this function at
  // its timeout, which would lose the cursor write at the end of the sweep and
  // repeat the same prefix next tick. Stop BEFORE that, persist the resume
  // point, and let the next tick continue. The clock and budget are injectable
  // so a test can prove the early stop without waiting.
  const clock = options.clock ?? (() => Date.now());
  const budgetMs =
    typeof options.budgetMs === "number" && Number.isFinite(options.budgetMs)
      ? Math.max(0, options.budgetMs)
      : AWAITING_CAPTURE_TIME_BUDGET_MS;
  const deadlineAtMs = clock() + budgetMs;
  const deadlinePassed = () => clock() >= deadlineAtMs;

  // Keyset paging (see AWAITING_CAPTURE_MAX_SCAN_PAGES): a single fixed page
  // starved every parked hold past the 50th document.
  const docs: any[] = [];
  let cursorId = await readAwaitingCaptureCursor();
  // W25-R6-01: where this tick started. If the very first order cannot be
  // processed, the cursor must remain exactly here.
  const cursorAtStart = cursorId;
  let pagesRead = 0;
  let stoppedAtCap = false;
  let stoppedForDeadline = false;

  for (;;) {
    if (pagesRead >= AWAITING_CAPTURE_MAX_SCAN_PAGES) {
      stoppedAtCap = true;
      break;
    }
    if (deadlinePassed()) {
      stoppedForDeadline = true;
      break;
    }

    let page: any[];
    try {
      page = await readAwaitingCapturePage(cursorId);
    } catch (err: any) {
      // Fail closed: a page that cannot be read writes nothing for THIS tick.
      // The cursor is left where it was, so the next tick resumes there.
      await captureErrorSnapshot(
        {
          source: "payments",
          severity: "high",
          message:
            "awaiting_capture sweep could not scan orders — no order was resolved this tick (authorization holds stay parked)",
          errorStack: err?.stack,
        },
        // One stable row per failure mode: a broken datastore must not add a
        // random-id snapshot every tick.
        { snapshotId: "err_awaiting_capture_scan_failed" }
      ).catch(() => undefined);
      break;
    }

    pagesRead += 1;
    docs.push(...page);

    const isLastPage = page.length < AWAITING_CAPTURE_SCAN_LIMIT;
    const lastId = page.length > 0 ? String(page[page.length - 1]?.id ?? "") : "";
    // A short/empty page means the lane is drained: reset the cursor so the next
    // tick starts from the head again (bounded wrap-around, never an unbounded
    // walk). Otherwise resume after the last document just read.
    cursorId = isLastPage ? "" : lastId;
    if (isLastPage) break;
  }

  if (stoppedAtCap) {
    stats.pageCapped = true;
    // Observable, not silent: more holds are parked than this tick could read.
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "medium",
        message: `awaiting_capture scan stopped at the ${AWAITING_CAPTURE_MAX_SCAN_PAGES}-page cap after ${docs.length} orders — the lane was not fully scanned this tick`,
      },
      { snapshotId: "err_awaiting_capture_page_cap" }
    ).catch(() => undefined);
  }

  // W25-R6-01: the cursor is a RESUME POINT, so it is persisted only AFTER the
  // orders before it were processed. Persisting it right after the read (the
  // old behaviour) skipped every order left behind by a tick that died
  // mid-processing or failed a per-order write: the next tick resumed after
  // them and only wrapped back once the lane drained.
  //
  // Rules:
  //   • no failed order → persist where the scan ended (a short page still
  //     resets to the head, the bounded wrap-around as before), so a healthy
  //     tick advances at least one page and the anti-starvation guarantee the
  //     cursor exists for is preserved;
  //   • a failed order → persist the id immediately BEFORE the first failed
  //     order, so the next tick starts at that order again; if the first order
  //     failed, the cursor stays exactly where this tick started;
  //   • orders after a failure are still processed this tick (and re-read next
  //     tick), so one bad order never starves the rest of the lane;
  //   • a tick killed mid-processing never reaches the final write, so the
  //     cursor keeps its previous value and nothing behind it is skipped.
  let resumePoint = cursorAtStart;
  let cursorBlocked = false;
  let attempted = 0;

  for (const doc of docs) {
    // Never START an order the tick cannot finish: a kill mid-order would lose
    // the cursor write and repeat it next tick (W26-R6 P3-3). The cursor then
    // resumes after the last FULLY processed order.
    if (deadlinePassed()) {
      stoppedForDeadline = true;
      break;
    }
    const orderId = typeof doc?.id === "string" ? doc.id : "";
    if (!orderId) continue;
    attempted += 1;
    // Provisional: this order is the resume point unless its processing fails.
    const resumePointBefore = resumePoint;
    if (!cursorBlocked) resumePoint = orderId;
    try {
      const order = (typeof doc.data === "function" ? doc.data() : doc) || {};
      const paymentId = awaitingCapturePaymentIdOf(order);
      if (!paymentId) {
        // No payment id was ever recorded: nothing to ask the gateway about.
        // Park it once so a human can finish the reconciliation.
        stats.unknown += 1;
        await db.collection("unmatched_payments").doc(`ump_awaiting_${orderId}`).set(
          {
            orderId,
            razorpayPaymentId: null,
            status: "needs_review",
            reason: "awaiting_capture_without_payment_id",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        // Same suppression contract as the gateway branches: one page per
        // interval, stamped only after an acknowledged delivery.
        await alertOncePerInterval({
          orderId,
          order,
          markerField: "awaitingCaptureMissingPaymentAlertedAt",
          snapshotId: `err_awaiting_capture_no_payment_${orderId}`,
          nowMs,
          snapshot: {
            source: "payments",
            severity: "high",
            message:
              `Order ${orderId} is parked in awaiting_capture with no recorded payment id — ` +
              "cannot ask the gateway for its truth; manual review required",
            orderId,
          },
        });
        continue;
      }

      let payment: any;
      try {
        payment = awaitingCaptureFetchOverride
          ? await awaitingCaptureFetchOverride(paymentId)
          : config.mock.paymentGateway
            ? null
            : await getRazorpayClient().payments.fetch(paymentId);
      } catch (err: any) {
        stats.unknown += 1;
        await captureErrorSnapshot(
          {
            source: "payments",
            severity: "medium",
            message:
              `awaiting_capture order ${orderId}: gateway read failed for ${paymentId} — ` +
              `left blocked and retried next tick (${err?.message || String(err)})`,
            orderId,
            razorpayPaymentId: paymentId,
          },
          // Deterministic id: a retried tick overwrites this row instead of
          // growing dev_error_snapshots by one random-id row per tick.
          { snapshotId: `err_awaiting_capture_gateway_read_${orderId}` }
        ).catch(() => undefined);
        continue;
      }

      if (config.mock.paymentGateway && !awaitingCaptureFetchOverride) {
        // Mock gateway: no gateway truth exists at all, so doing nothing is the
        // only honest outcome. Never invent a resolution from a mock.
        continue;
      }

      const state = classifyPayment(payment);

      if (state.kind === "unknown") {
        stats.unknown += 1;
        await captureErrorSnapshot(
          {
            source: "payments",
            severity: "medium",
            message:
              `awaiting_capture order ${orderId}: ${state.detail} for ${paymentId} — ` +
              "left blocked and retried next tick",
            orderId,
            razorpayPaymentId: paymentId,
          },
          { snapshotId: `err_awaiting_capture_gateway_unknown_${orderId}` }
        ).catch(() => undefined);
        continue;
      }

      if (state.kind === "still_authorized") {
        stats.stillAuthorized += 1;
        const alreadyAlertedAt =
          typeof order?.awaitingCaptureAlertedAt === "number"
            ? order.awaitingCaptureAlertedAt
            : 0;
        const shouldAlert =
          !order?.awaitingCaptureAlertedAt ||
          nowMs - alreadyAlertedAt >= AWAITING_CAPTURE_ALERT_INTERVAL_MS;
        // The suppression stamp is NOT written here (W21-R6-02). It used to be
        // stamped in this unconditional set BEFORE the alert was even attempted,
        // so one failed alert write silenced the hold for the full 6h interval
        // while the authorization stayed live. Same anti-pattern the settlement
        // capture-recovery helper documents: send first, stamp only on success.
        await db.collection("orders").doc(orderId).set(
          {
            awaitingCaptureCheckedAt: nowMs,
            awaitingCaptureGatewayStatus: state.gatewayStatus,
            awaitingCaptureChecks: FieldValue.increment(1),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        await db.collection("unmatched_payments").doc(`ump_awaiting_${orderId}`).set(
          {
            orderId,
            razorpayPaymentId: paymentId,
            status: "needs_review",
            reason: "awaiting_capture_authorized_hold",
            gatewayStatus: state.gatewayStatus,
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        if (shouldAlert) {
          let delivered = false;
          try {
            await captureErrorSnapshot(
              {
                source: "payments",
                severity: "high",
                message:
                  `Order ${orderId} is still AUTHORIZED but uncaptured at the gateway (${paymentId}) — ` +
                  "the customer's money is on hold and the order cannot confirm or expire; capture or void it",
                orderId,
                razorpayPaymentId: paymentId,
              },
              // Delivery proof: a resolved promise is not an acknowledged page.
              // Without this a transport failure still looked like "alerted".
              { requireAlertDelivery: true, snapshotId: `err_awaiting_capture_hold_${orderId}` }
            );
            delivered = true;
          } catch (err: any) {
            console.warn(
              `[Awaiting Capture] alert for ${orderId} was not delivered — it stays due next tick:`,
              err?.message || err
            );
          }
          if (delivered) {
            // Only a delivered alert starts the 6h suppression window. A lost
            // marker is NOT a sweep failure (the page WAS delivered): it only
            // means the hold may be paged again next tick. Same rule as
            // `alertOncePerInterval`'s marker write (W26-R6 P3-1): never bubble
            // into the per-order catch, which would report the order as
            // unprocessed and block the cursor.
            try {
              await db
                .collection("orders")
                .doc(orderId)
                .set({ awaitingCaptureAlertedAt: nowMs }, { merge: true });
            } catch (err: any) {
              console.warn(
                `[Awaiting Capture] alert marker for ${orderId} could not be persisted (page was sent):`,
                err?.message || err
              );
            }
          }
        }
        continue;
      }

      if (state.kind === "captured") {
        stats.capturedNeedsReconcile += 1;
        await db.collection("orders").doc(orderId).set(
          {
            awaitingCaptureCheckedAt: nowMs,
            awaitingCaptureGatewayStatus: state.gatewayStatus,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        await db.collection("unmatched_payments").doc(`ump_awaiting_${orderId}`).set(
          {
            orderId,
            razorpayPaymentId: paymentId,
            status: "needs_review",
            reason: "awaiting_capture_but_gateway_captured",
            gatewayStatus: state.gatewayStatus,
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        // Money moved: this is a HIGH page, but it must not re-page every tick
        // (W24-R6-01). Same delivered-then-stamped suppression as the
        // still_authorized branch above: the random snapshot id per tick both
        // spammed Slack/Discord and grew dev_error_snapshots by a row per tick.
        await alertOncePerInterval({
          orderId,
          order,
          markerField: "awaitingCaptureCapturedAlertedAt",
          snapshotId: `err_awaiting_capture_captured_${orderId}`,
          nowMs,
          snapshot: {
            source: "payments",
            severity: "high",
            message:
              `Order ${orderId} was parked awaiting_capture but the gateway reports ${state.gatewayStatus} ` +
              `for ${paymentId} — money moved; confirm or refund deliberately (needs a human)`,
            orderId,
            razorpayPaymentId: paymentId,
          },
        });
        continue;
      }

      // HOLD GONE: release the marker so the ordinary expiry sweep can act.
      // Transactional and conditional on the SAME parked state, so a capture
      // that lands between the read above and this write always wins. The park
      // case is resolved in the SAME transaction (W26-R6 P3-2): a failed case
      // write used to leave a released order with an open `needs_review` case
      // that nothing would ever retry. Now it aborts the release, so the order
      // stays in this lane and both are redone next tick.
      const parkRef = db.collection("unmatched_payments").doc(`ump_awaiting_${orderId}`);
      const released = await db.runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(doc.ref);
        const fresh = (freshSnap && freshSnap.exists ? freshSnap.data() : null) as any;
        if (!fresh) return false;
        if (String(fresh.paymentStatus || "") !== "awaiting_capture") return false;
        // A different payment id means a NEW attempt owns the order now.
        if (awaitingCapturePaymentIdOf(fresh) !== paymentId) return false;
        const priorPayment =
          fresh.payment && typeof fresh.payment === "object" && !Array.isArray(fresh.payment)
            ? fresh.payment
            : {};
        tx.set(
          doc.ref,
          {
            // The attempt is over and nothing is captured or authorized: the
            // payment strings become `failed`, which is exactly what
            // `isAbandonedUnpaidOnlineOrder` treats as expirable.
            paymentStatus: "failed",
            "payment.status": "failed",
            // The TOP-LEVEL parked markers were written by verify alongside the
            // nested ones; leaving them behind made a later payment.failed for a
            // genuinely NEW attempt look like a foreign attempt and get ignored.
            awaitingCapturePaymentId: FieldValue.delete(),
            awaitingCaptureSince: FieldValue.delete(),
            payment: {
              ...priorPayment,
              status: "failed",
              awaitingCapturePaymentId: FieldValue.delete(),
              awaitingCaptureSince: FieldValue.delete(),
            },
            awaitingCaptureResolution: {
              resolution: "hold_gone",
              gatewayStatus: state.gatewayStatus,
              razorpayPaymentId: paymentId,
              resolvedAt: nowMs,
            },
            awaitingCaptureCheckedAt: nowMs,
            awaitingCaptureGatewayStatus: state.gatewayStatus,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        // Atomic with the release: either both commit or neither does.
        tx.set(
          parkRef,
          {
            orderId,
            razorpayPaymentId: paymentId,
            status: "resolved",
            resolution: "hold_gone",
            gatewayStatus: state.gatewayStatus,
            resolvedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return true;
      });

      if (!released) continue;
      stats.resolved += 1;
      await captureErrorSnapshot(
        {
          source: "payments",
          severity: "medium",
          message:
            `awaiting_capture order ${orderId}: gateway reports ${state.gatewayStatus} for ${paymentId} — ` +
            "no money is held; marker released so the unpaid-order sweep can cancel it",
          orderId,
          razorpayPaymentId: paymentId,
        },
        { snapshotId: `err_awaiting_capture_hold_gone_${orderId}` }
      ).catch(() => undefined);
    } catch (err: any) {
      stats.failed += 1;
      if (!cursorBlocked) {
        cursorBlocked = true;
        resumePoint = resumePointBefore;
        // Persist the resume point BEFORE the diagnostics below: one of them
        // throwing must not lose the fact that this order was not completed.
        await writeAwaitingCaptureCursor(resumePoint);
      }
      console.warn(
        `[Awaiting Capture] order ${orderId} could not be processed — retried next tick:`,
        err?.message || err
      );
      await captureErrorSnapshot(
        {
          source: "payments",
          severity: "medium",
          message: `awaiting_capture sweep failed for order ${orderId}; it will be retried next tick`,
          orderId,
          errorStack: err?.stack,
        },
        { snapshotId: `err_awaiting_capture_order_failed_${orderId}` }
      ).catch(() => undefined);
    }
  }

  // A tick that stopped at the deadline persists its resume point exactly like
  // a tick that finished the page: after the last FULLY processed order (a
  // failed order already persisted its own resume point above and is not
  // overwritten).
  //
  // Otherwise, with no failed order, persist where the scan ended (drained lane
  // → head).
  if (stoppedForDeadline) {
    stats.deadlineHit = true;
    if (!cursorBlocked) await writeAwaitingCaptureCursor(resumePoint);
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "medium",
        message:
          `awaiting_capture sweep stopped at its ${Math.round(budgetMs / 1000)}s time budget ` +
          `after ${attempted} orders — cursor persisted at "${resumePoint || "(head)"}"; ` +
          "the rest of the lane continues next tick",
      },
      // Deterministic id: a lane that consistently outruns the budget must not
      // add a random-id snapshot every tick.
      { snapshotId: "err_awaiting_capture_deadline" }
    ).catch(() => undefined);
  } else if (!cursorBlocked) {
    await writeAwaitingCaptureCursor(cursorId);
  }

  // Count what was actually attempted, not merely read.
  stats.scanned = attempted;

  return stats;
}
