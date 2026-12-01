import { db } from "../../core/firebase";
import * as admin from "firebase-admin";
import { captureErrorSnapshot } from "../../core/errors";
import { getRazorpayClient } from "../payments/razorpayClient";
import { bumpOrderStatus } from "./orderStatus";
import { isAbandonedUnpaidOnlineOrder } from "./paymentGate";

/**
 * CUS-16 — expire abandoned unpaid orders.
 *
 * A customer who closes Razorpay leaves a real `orders/{id}` document: online
 * method, nested `payment.status: "pending"`, status PLACED, no server
 * `paymentChannel`. Nothing else expires it, and the partner KDS lists it.
 *
 * Every 10 minutes this worker cancels such orders older than 30 minutes —
 * but only after asking the gateway for EVERY Razorpay order bound to it. Any
 * authorized/captured payment skips the order (high-severity snapshot); any
 * bound gateway order whose lookup FAILED skips it too (P1-B: an unchecked
 * gateway order is an unknown, not an unpaid, and the old code cancelled on a
 * partial answer). The cancel runs through the normal `bumpOrderStatus` path
 * with `onlyIfUnpaid`, whose transaction re-reads the order, so a capture
 * landing in the same moment wins and the cancel loses.
 * No customer message is sent.
 */
export const UNPAID_EXPIRY_AGE_MS = 30 * 60_000;
export const UNPAID_EXPIRY_SCAN_LIMIT = 100;
export const UNPAID_EXPIRY_MAX_CANCELS = 50;
/**
 * A2 #3: the scan used to read ONE fixed 100-document page in Firestore's
 * default order (document id, not age) and filter by age inside the loop, so a
 * busy evening of PLACED documents hid every stale unpaid order behind it for
 * ever — and the worker reported `scanned: 100, cancelled: 0` as if it were
 * healthy. The scan now pages with a persistent keyset cursor and stops on a
 * short page, the cancel cap, or this hard page bound.
 */
export const UNPAID_EXPIRY_MAX_SCAN_PAGES = 10;
/** Cursor document: scheduler-owned, not a source of truth (a lost cursor only
 * means "start from the beginning", which is harmless). */
const UNPAID_EXPIRY_CURSOR_DOC = "unpaid-expiry-cursor";

/**
 * Reads the keyset cursor (last document id seen, per this lane). Only a
 * non-empty STRING is usable; anything else (a legacy value, a corrupt doc)
 * RESETS to "start from the beginning" instead of paging from a bogus boundary.
 */
async function readExpiryCursor(): Promise<string> {
  try {
    const snap = await db.collection("scheduler_locks").doc(UNPAID_EXPIRY_CURSOR_DOC).get();
    const value = snap.exists ? (snap.data() as any)?.cursorId : undefined;
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeExpiryCursor(cursorId: string): Promise<void> {
  try {
    await db
      .collection("scheduler_locks")
      .doc(UNPAID_EXPIRY_CURSOR_DOC)
      .set({ cursorId: cursorId || "", updatedAt: Date.now() }, { merge: true });
  } catch (err: any) {
    // Never fatal: a lost cursor re-scans from the head next tick.
    console.warn("[Unpaid Expiry] cursor write failed (non-blocking):", err?.message || err);
  }
}

/** Order status codes the expiry sweep may cancel. MUST mirror
 * `isAbandonedUnpaidOnlineOrder` (paymentGate.ts), which accepts both: a scan
 * narrower than its predicate leaves a whole class of abandoned orders with no
 * reader at all (the same starvation A2 #3 fixed inside the page order). */
export const UNPAID_EXPIRY_STATUS_CODES = ["PLACED", "PENDING"] as const;

/**
 * Reads ONE keyset page of expirable orders, oldest-first by document id,
 * resuming after `cursorId`. Ordering by document id (not age) keeps the query
 * on the existing single-field index on `status.code` — an `in` filter plus
 * `__name__` ordering needs no composite index — and gives a stable, resumable
 * boundary while rows leave the lane every tick.
 *
 * A datastore stub without orderBy/startAfter (some suites) degrades to the one
 * bounded page it can serve — the same behaviour as before this fix, never an
 * error.
 */
async function readPlacedPage(cursorId: string): Promise<any[]> {
  let query: any = db
    .collection("orders")
    .where("status.code", "in", [...UNPAID_EXPIRY_STATUS_CODES]);
  const canPage =
    typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
  if (canPage) {
    query = query.orderBy(admin.firestore.FieldPath.documentId());
    if (cursorId) query = query.startAfter(cursorId);
  } else if (cursorId) {
    return [];
  }
  if (typeof query?.limit === "function") query = query.limit(UNPAID_EXPIRY_SCAN_LIMIT);
  const snap = await query.get();
  return Array.isArray(snap?.docs) ? snap.docs : [];
}

/**
 * Test-only seam: runs after the gateway has answered for one order and BEFORE
 * the cancel transaction commits. It exists so the P1-C race can be written as
 * an INTERLEAVED sequence (a verify starting or a capture landing in exactly
 * that window) instead of as a mock that merely asserts the guard's shape.
 * Production never sets it.
 */
let afterGatewayLookupForTests:
  | null
  | ((orderId: string) => void | Promise<void>) = null;

export function __setAfterGatewayLookupForTests(
  fn: typeof afterGatewayLookupForTests
): void {
  afterGatewayLookupForTests = fn;
}

export interface UnpaidExpiryStats {
  scanned: number;
  candidates: number;
  cancelled: number;
  skippedAuthorized: number;
  skippedUnknown: number;
  failed: number;
  /** True when the scan stopped at the per-tick page bound with more to read. */
  pageCapped?: boolean;
}

function createdAtMs(value: any): number | null {
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (value && typeof value.toDate === "function") {
    const date = value.toDate();
    return date instanceof Date && Number.isFinite(date.getTime()) ? date.getTime() : null;
  }
  if (value && typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
  }
  if (value && typeof value.seconds === "number") {
    return value.seconds * 1000;
  }
  if (value && typeof value._seconds === "number") {
    return value._seconds * 1000;
  }
  return null;
}

/** Gateway payment list for one Razorpay order (order-scoped). */
async function fetchOrderPayments(razorpay: any, razorpayOrderId: string): Promise<any[]> {
  if (razorpay?.orders?.fetchPayments) {
    const res = await razorpay.orders.fetchPayments(razorpayOrderId);
    return Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
  }
  if (razorpay?.payments?.all) {
    const res = await razorpay.payments.all({ order_id: razorpayOrderId, count: 100 });
    return Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
  }
  throw new Error("Razorpay payment listing is unavailable");
}

/**
 * Intent paging bounds for {@link boundGatewayOrderIds}. The old read was ONE
 * page of the 5 newest intents, so an order with a long retry history was
 * "proved unpaid" from the fifth-newest intent while an OLDER bound attempt
 * still held the capture. 100 docs per page × 10 pages covers any realistic
 * history; a binding that is still full at the bound is logged AND refused
 * (thrown as unreadable) rather than returned as if it were complete.
 */
export const BOUND_INTENT_PAGE_SIZE = 100;
export const BOUND_INTENT_MAX_PAGES = 10;

/** Tagged so the caller can treat an incomplete binding read as UNKNOWN. */
function intentBindingUnreadable(detail: string): Error {
  const err: any = new Error(detail);
  err.code = "PAYMENT_INTENT_BINDING_UNREADABLE";
  return err;
}

/**
 * Returns the gateway order ids bound to this internal order, newest first.
 * Pages the whole `payment_intents` binding (keyset on document id) instead of
 * a fixed 5-document window, so an old attempt that holds a capture is always
 * seen before a cancel is allowed.
 *
 * An empty list means the gateway was never asked for this order: that is an
 * UNKNOWN, never evidence that no payment exists. A page that cannot be read,
 * or a binding still full at the paging bound (so part of it was never read),
 * throws `PAYMENT_INTENT_BINDING_UNREADABLE` (also an unknown) — the caller
 * must skip the order, not cancel it.
 */
async function boundGatewayOrderIds(orderId: string): Promise<string[]> {
  const entries: Array<{ razorpayOrderId: string; createdAtMs: number }> = [];
  let cursorId = "";

  for (let page = 0; page < BOUND_INTENT_MAX_PAGES; page += 1) {
    let query: any = db.collection("payment_intents").where("orderId", "==", orderId);
    const canPage =
      typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
    if (canPage) {
      query = query.orderBy(admin.firestore.FieldPath.documentId());
      if (cursorId) query = query.startAfter(cursorId);
    } else if (cursorId) {
      // A stub without keyset paging already served the one bounded page.
      break;
    }
    if (typeof query?.limit === "function") query = query.limit(BOUND_INTENT_PAGE_SIZE);

    let snap: any;
    try {
      snap = await query.get();
    } catch (err: any) {
      throw intentBindingUnreadable(
        `payment_intents read failed for order ${orderId} (page ${page + 1}): ${err?.message || String(err)}`
      );
    }

    const docs = Array.isArray(snap?.docs) ? snap.docs : [];
    for (const doc of docs) {
      const data = typeof doc.data === "function" ? doc.data() : doc;
      const razorpayOrderId =
        typeof data?.razorpayOrderId === "string" ? data.razorpayOrderId.trim() : "";
      if (!razorpayOrderId) continue;
      entries.push({
        razorpayOrderId,
        createdAtMs: typeof data?.createdAtMs === "number" ? data.createdAtMs : 0,
      });
    }

    // A short page means the binding is fully drained: done, and quiet.
    if (!canPage || docs.length < BOUND_INTENT_PAGE_SIZE) break;
    const lastId = String(docs[docs.length - 1]?.id ?? "");
    if (!lastId) break;
    if (page === BOUND_INTENT_MAX_PAGES - 1) {
      console.warn(
        `[Unpaid Expiry] intent binding for order ${orderId} reached the ${BOUND_INTENT_MAX_PAGES}-page bound — checked ${entries.length} intents`
      );
      // The bound was hit with the page FULL, so at least one bound intent was
      // never read and could be holding the capture. Returning this partial list
      // as if it were the whole binding is exactly the failure this paging was
      // added to remove: refuse instead, so the caller treats the order as an
      // UNKNOWN (skip, retry next tick) rather than cancelling over an unread
      // attempt. An exactly-drained lane took the short-page break above and
      // never reaches here.
      throw intentBindingUnreadable(
        `payment_intents binding for order ${orderId} is not fully readable: it exceeds the ${BOUND_INTENT_MAX_PAGES}-page × ${BOUND_INTENT_PAGE_SIZE}-intent bound (${BOUND_INTENT_MAX_PAGES * BOUND_INTENT_PAGE_SIZE} intents) and the last page was full`
      );
    }
    cursorId = lastId;
  }

  const seen = new Set<string>();
  return entries
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .map((entry) => entry.razorpayOrderId)
    .filter((razorpayOrderId) => {
      if (seen.has(razorpayOrderId)) return false;
      seen.add(razorpayOrderId);
      return true;
    });
}

export async function expireAbandonedUnpaidOrders(
  nowMs: number = Date.now()
): Promise<UnpaidExpiryStats> {
  const stats: UnpaidExpiryStats = {
    scanned: 0,
    candidates: 0,
    cancelled: 0,
    skippedAuthorized: 0,
    skippedUnknown: 0,
    failed: 0,
  };

  // A2 #3: page the expirable lane (PLACED and PENDING — the exact codes
  // `isAbandonedUnpaidOnlineOrder` accepts) with a persistent keyset cursor.
  // Reading one fixed 100-doc page in document-id order and filtering by age in
  // the loop meant a busy evening of PLACED documents starved every stale
  // unpaid order behind it, while the worker reported a healthy
  // `scanned: 100, cancelled: 0`.
  let cursorId = await readExpiryCursor();
  let pagesRead = 0;
  let stoppedAtCap = false;

  for (;;) {
    if (pagesRead >= UNPAID_EXPIRY_MAX_SCAN_PAGES) {
      // Bound reached with the lane possibly unfinished: say so (below) instead
      // of reporting a healthy no-op.
      stoppedAtCap = true;
      break;
    }
    if (stats.cancelled >= UNPAID_EXPIRY_MAX_CANCELS) break;

    let docs: any[];
    try {
      docs = await readPlacedPage(cursorId);
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "system",
        severity: "high",
        message: "Unpaid-order expiry scan failed — no orders were cancelled this tick",
        errorStack: err?.stack,
      }).catch(() => undefined);
      break;
    }

    pagesRead += 1;
    stats.scanned += docs.length;

    const isLastPage = docs.length < UNPAID_EXPIRY_SCAN_LIMIT;
    const lastId = docs.length > 0 ? String(docs[docs.length - 1]?.id ?? "") : "";
    // A short/empty page means the lane is drained: reset the cursor so the next
    // tick starts from the head again (bounded wrap-around, never an unbounded
    // walk). Otherwise resume after the last document just read.
    cursorId = isLastPage ? "" : lastId;

    for (const doc of docs) {
      const orderId = typeof doc.id === "string" ? doc.id : "";
      try {
        const order = (typeof doc.data === "function" ? doc.data() : doc) || {};
        if (!orderId) continue;
        if (!isAbandonedUnpaidOnlineOrder(order)) continue;

        const created = createdAtMs(order.createdAt ?? order.placedAt);
        if (created === null || nowMs - created < UNPAID_EXPIRY_AGE_MS) continue;
        stats.candidates += 1;

        let gatewayOrderIds: string[];
        try {
          gatewayOrderIds = await boundGatewayOrderIds(orderId);
        } catch (err: any) {
          // The binding itself could not be read: an unchecked payment_intent is
          // an UNKNOWN, so the order is skipped (never cancelled) and the
          // failure is visible instead of ageing the order towards a cancel.
          stats.skippedUnknown += 1;
          console.warn(
            `[Unpaid Expiry] intent binding unreadable for order ${orderId} — skipped this tick:`,
            err?.message || err
          );
          await captureErrorSnapshot({
            source: "system",
            severity: "medium",
            message: `Abandoned unpaid order ${orderId} not cancelled: its payment_intent binding could not be read (${err?.message || String(err)}) — retried next tick`,
            orderId,
          }).catch(() => undefined);
          continue;
        }
        if (gatewayOrderIds.length === 0) {
          // No gateway order was ever minted (or the binding is unreadable).
          // Never cancel on an unknown.
          stats.skippedUnknown += 1;
          continue;
        }

        const razorpay = getRazorpayClient();
        let authorizedOrCaptured = false;
        // P1-B: EVERY gateway order bound to this internal order must be CHECKED
        // before a cancel is allowed. The old loop set `gatewayAnswered` after
        // the first successful lookup and merely `break`-ed on a failure, so a
        // later bound gateway order that timed out left the flag true and the
        // order was cancelled — although that unchecked order could be holding a
        // captured payment. One unknown now cancels nothing.
        let gatewayUnknownReason: string | null = null;
        for (const razorpayOrderId of gatewayOrderIds) {
          let payments: any[];
          try {
            payments = await fetchOrderPayments(razorpay, razorpayOrderId);
          } catch (err: any) {
            gatewayUnknownReason = `${razorpayOrderId}: ${err?.message || String(err)}`;
            console.warn(
              `[Unpaid Expiry] gateway unavailable for order ${orderId} (${razorpayOrderId}) — skipped this tick:`,
              err?.message || String(err)
            );
            break;
          }
          if (
            payments.some(
              (payment) => payment?.status === "authorized" || payment?.status === "captured"
            )
          ) {
            authorizedOrCaptured = true;
            break;
          }
        }

        if (gatewayUnknownReason) {
          // Unknown, never evidence of "unpaid": leave the order alone for the
          // next tick and record WHY, so a repeatedly failing gateway shows up
          // instead of silently ageing orders towards cancellation.
          stats.skippedUnknown += 1;
          await captureErrorSnapshot({
            source: "system",
            severity: "medium",
            message: `Abandoned unpaid order ${orderId} not cancelled: a bound gateway order could not be checked (${gatewayUnknownReason}) — retried next tick`,
            orderId,
          }).catch(() => undefined);
          continue;
        }
        if (authorizedOrCaptured) {
          stats.skippedAuthorized += 1;
          await captureErrorSnapshot({
            source: "system",
            severity: "high",
            message: `Abandoned unpaid order ${orderId} has an authorized/captured gateway payment — not cancelled; reconcile the capture`,
            orderId,
          }).catch(() => undefined);
          continue;
        }
        if (stats.cancelled >= UNPAID_EXPIRY_MAX_CANCELS) continue;

        if (afterGatewayLookupForTests) await afterGatewayLookupForTests(orderId);

        await bumpOrderStatus({
          orderId,
          status: "cancelled",
          cancellationReason: "payment_not_completed",
          timelineEvent: { title: "Cancelled — payment not completed", actor: "system" },
          // Re-reads inside the cancel transaction: a capture that lands after
          // the gateway check flips the guard and the cancel is refused.
          onlyIfUnpaid: true,
        });
        stats.cancelled += 1;
      } catch (err: any) {
        // A capture landing in the same moment (or any other refusal) must not
        // poison the rest of the batch.
        if (err?.code === "ORDER_NOT_PAID") {
          stats.skippedUnknown += 1;
          // P1-C layer 1 refusal: the fresh doc showed money moving. Say why, so
          // a sweep that keeps losing this race is visible instead of looking
          // like a no-op.
          console.warn(
            `[Unpaid Expiry] order ${orderId} was NOT cancelled — payment activity appeared inside the cancel transaction:`,
            err?.message || err
          );
          await captureErrorSnapshot({
            source: "system",
            severity: "medium",
            message: `Abandoned unpaid order ${orderId} was not cancelled: payment activity appeared before the cancel committed (${err?.message || "no reason given"})`,
            orderId,
          }).catch(() => undefined);
          continue;
        }
        stats.failed += 1;
        console.warn(
          `[Unpaid Expiry] failed to cancel ${orderId} — retried next tick:`,
          err?.message || String(err)
        );
        await captureErrorSnapshot({
          source: "system",
          severity: "medium",
          message: `Unpaid-order expiry failed to cancel ${orderId}; it will be retried next tick`,
          orderId,
          errorStack: err?.stack,
        }).catch(() => undefined);
      }
    }

    if (isLastPage) break;
  }

  await writeExpiryCursor(cursorId);

  if (stoppedAtCap) {
    stats.pageCapped = true;
    // Observable, not silent: the lane may hold more PLACED documents than this
    // tick could read, so a backlog cannot look like "nothing to do".
    await captureErrorSnapshot({
      source: "system",
      severity: "medium",
      message: `Unpaid-order expiry scan stopped at the ${UNPAID_EXPIRY_MAX_SCAN_PAGES}-page cap after ${stats.scanned} expirable orders — the lane was not fully scanned this tick`,
    }).catch(() => undefined);
  }

  return stats;
}
