import { db } from "../../core/firebase";
import { FieldPath } from "firebase-admin/firestore";
import { captureErrorSnapshot } from "../../core/errors";
import { getRazorpayClient } from "../payments/razorpayClient";
import { bumpOrderStatus } from "./orderStatus";
import {
  hasPaymentMoneyOrReconciliationMarker,
  isAbandonedUnpaidOnlineOrder,
  isUnsafeToExpire,
} from "./paymentGate";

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
 * landing in the same moment wins and the cancel loses. Live rider/kitchen
 * acceptance (POS/KOT proof, rider identity, in-flight dispatch booking) also
 * refuses the cancel — checked on the scan doc, again on a fresh re-read
 * immediately before it, and again inside the cancel transaction via the
 * `acceptanceGuard` passed with `onlyIfUnpaid` (so an acceptance landing
 * after the re-read still wins) — and a blocked capture leaves a
 * `unpaidExpiryBlockedCapture` marker on the order. That marker is EVIDENCE,
 * not a permanent gate: every sweep revalidates it against the gateway and
 * clears it once the answer is clean (a verify that failed, or a hold the
 * gateway released, must not wedge the order out of expiry forever).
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
 * Separate cursor for the legacy string-status lane (see
 * {@link readLegacyPlacedPage}). Kept apart so neither lane can reorder or
 * starve the other; losing it only re-reads that lane from its head.
 */
const UNPAID_EXPIRY_LEGACY_CURSOR_DOC = "unpaid-expiry-cursor-legacy";

/**
 * Reads the keyset cursor (last document id seen, per this lane). Only a
 * non-empty STRING is usable; anything else (a legacy value, a corrupt doc)
 * RESETS to "start from the beginning" instead of paging from a bogus boundary.
 */
async function readExpiryCursor(
  cursorDoc: string = UNPAID_EXPIRY_CURSOR_DOC
): Promise<string> {
  try {
    const snap = await db.collection("scheduler_locks").doc(cursorDoc).get();
    const value = snap.exists ? (snap.data() as any)?.cursorId : undefined;
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeExpiryCursor(
  cursorId: string,
  cursorDoc: string = UNPAID_EXPIRY_CURSOR_DOC
): Promise<void> {
  try {
    await db
      .collection("scheduler_locks")
      .doc(cursorDoc)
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
    query = query.orderBy(FieldPath.documentId());
    if (cursorId) query = query.startAfter(cursorId);
  } else if (cursorId) {
    return [];
  }
  if (typeof query?.limit === "function") query = query.limit(UNPAID_EXPIRY_SCAN_LIMIT);
  const snap = await query.get();
  return Array.isArray(snap?.docs) ? snap.docs : [];
}

/**
 * Legacy lane: documents written before `status` became a structured object
 * store it as a bare string (`status: "PLACED"`). `where("status.code", …)`
 * can never match those, so the PLACED/PENDING arm of the predicate had no
 * reader at all for that shape.
 *
 * `where("status", "in", …)` is another single-field equality query, served by
 * the automatic index on `status` (plus the implicit `__name__` order), so this
 * needs NO composite index. It runs as one bounded page per tick with its own
 * cursor, which keeps it from reordering or starving the primary lane.
 */
async function readLegacyPlacedPage(cursorId: string): Promise<any[]> {
  let query: any = db
    .collection("orders")
    .where("status", "in", [...UNPAID_EXPIRY_STATUS_CODES]);
  const canPage =
    typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
  if (canPage) {
    query = query.orderBy(FieldPath.documentId());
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
  /** Refused because a rider or kitchen ticket already owns the order. */
  skippedAccepted: number;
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

/**
 * Razorpay order/payment ids recorded ANYWHERE on the order (nested map,
 * legacy dotted literals, top-level aliases, or the verify-attempt marker).
 *
 * Any hit means a payment attempt began. The no-intent expiry branch may
 * therefore never read an empty intent binding as "the customer never tried
 * to pay" when one of these exists. An unreadable order reads as "carries
 * identity" (fail closed).
 */
export function orderCarriesRazorpayIdentity(order: any): boolean {
  if (!order || typeof order !== "object") return true;
  const payment =
    order.payment && typeof order.payment === "object" && !Array.isArray(order.payment)
      ? order.payment
      : {};
  const attempt =
    order.paymentAttempt && typeof order.paymentAttempt === "object"
      ? order.paymentAttempt
      : {};
  const values = [
    order.razorpayOrderId,
    order.razorpayPaymentId,
    order.paymentId,
    order.transactionId,
    payment.razorpayOrderId,
    payment.razorpayPaymentId,
    payment.paymentId,
    payment.transactionId,
    payment.gatewayPaymentId,
    // Legacy capture binding read by readRecordedPaymentField.
    payment.capturedPaymentId,
    order["payment.razorpayOrderId"],
    order["payment.razorpayPaymentId"],
    order["payment.paymentId"],
    order["payment.transactionId"],
    order["payment.capturedPaymentId"],
    attempt.razorpayOrderId,
    attempt.razorpayPaymentId,
  ];
  return values.some((value) => typeof value === "string" && value.trim() !== "");
}

/**
 * True only when this order is a server online draft that demonstrably never
 * started a payment: the draft proof says `paymentStarted === false` and no
 * gateway identity was recorded on the order.
 *
 * A draft WITHOUT the boolean is an older shape and stays UNKNOWN:
 * createOnlineDraft documents that absence is deliberately not proof that no
 * payment was attempted. `createPaymentOrder` fences `paymentStarted: true`
 * before it mints, so a crash after the fence can never look unstarted.
 */
export function isUnstartedOnlineDraftWithoutPayment(order: any): boolean {
  const draft = order?.onlineDraft;
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return false;
  if (draft.source !== undefined && draft.source !== "server_online_draft") return false;
  if (draft.paymentStarted !== false) return false;
  return !orderCarriesRazorpayIdentity(order);
}

const RIDER_ASSIGNED_DELIVERY_STATUSES = new Set([
  "driver_allocated",
  "rider_assigned",
  "in_transit",
]);
/** Mirrors customerCancel's booking-claim lease (A8-1 fence). */
const DISPATCH_BOOKING_CLAIM_TTL_MS = 10 * 60_000;
const POS_ACCEPTED_STATUSES = new Set([
  "synced",
  "reconciliation_required",
  "processing",
  "pending_retry",
  "sent",
]);

function claimMs(value: any): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return createdAtMs(value) ?? 0;
}

function nonEmptyString(value: any): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Why fulfilment already owns this order, or null when nobody does.
 *
 * `isAbandonedUnpaidOnlineOrder` only proves status PLACED/PENDING + unpaid.
 * A doc can still be PLACED while its KOT was pushed/accepted by the POS or a
 * rider was assigned (identity / allocated leg / in-house rider) — cancelling
 * it would strand food and a rider. Mirrors the signals the late-capture lane
 * (`kitchenTicketAccepted`), customer cancel (`hasAssignedRider` +
 * booking-in-progress fence) and dispatch accept-timeout already treat as
 * proof. A bare provider BOOKING (`dispatched` + bound id, no rider identity)
 * is deliberately NOT here: it stays cancellable and gets the durable
 * provider-cancel intent post-commit.
 */
export function liveRiderOrKitchenAcceptanceReason(
  order: any,
  nowMs: number = Date.now()
): string | null {
  if (!order || typeof order !== "object") return "order_unreadable";
  const rawStatus =
    typeof order.status === "object" && order.status !== null
      ? order.status.code
      : order.status;
  const statusCode = String(rawStatus ?? "").trim().toUpperCase();
  if (statusCode && statusCode !== "PLACED" && statusCode !== "PENDING") {
    return `kitchen_status:${statusCode.toLowerCase()}`;
  }
  if (order.kotPushedAt) return "kitchen_kot_pushed";
  if (order.petpoojaOrderId || order.petpoojaAcceptedNoId) {
    return "kitchen_pos_accepted";
  }
  if (order.petpoojaAmbiguousProcessing === true) return "kitchen_pos_ambiguous";
  const posStatus = String(order.petpoojaStatus ?? order.petpoojaSyncStatus ?? "")
    .trim()
    .toLowerCase();
  if (POS_ACCEPTED_STATUSES.has(posStatus)) return `kitchen_pos_status:${posStatus}`;
  if (order.petpoojaPushClaimedAt !== null && order.petpoojaPushClaimedAt !== undefined) {
    return "kitchen_pos_send_claimed";
  }
  const deliveryStatus = String(order.deliveryStatus ?? "").trim().toLowerCase();
  const hasRiderIdentity =
    nonEmptyString(order.riderName) ||
    nonEmptyString(order.riderPhone) ||
    order.driverAllocatedAt != null ||
    order.riderAcceptedAt != null;
  if (hasRiderIdentity) return "rider_assigned";
  if (RIDER_ASSIGNED_DELIVERY_STATUSES.has(deliveryStatus)) {
    return `rider_delivery_status:${deliveryStatus}`;
  }
  if (
    order.dispatchType === "manual_branch_terminal" &&
    ["dispatched", "in_transit", "driver_allocated"].includes(deliveryStatus)
  ) {
    return "rider_in_house_assigned";
  }
  const genericClaim =
    order.dispatchStatus === "dispatch_pending" &&
    claimMs(order.dispatchClaimedAt) > 0 &&
    nowMs - claimMs(order.dispatchClaimedAt) < DISPATCH_BOOKING_CLAIM_TTL_MS;
  const porterClaim =
    order.porterDispatchStatus === "dispatch_pending" &&
    claimMs(order.porterDispatchClaimedAt) > 0 &&
    nowMs - claimMs(order.porterDispatchClaimedAt) < DISPATCH_BOOKING_CLAIM_TTL_MS;
  if (genericClaim || porterClaim) return "dispatch_booking_in_progress";
  return null;
}

/**
 * Stable snapshot ids: a persistent fault (same blocked order every tick, or a
 * scan that keeps failing) must overwrite ONE snapshot row — and let
 * `captureErrorSnapshot`'s persisted dedupe marker suppress re-paging —
 * instead of minting a fresh random-id alert every 10-minute sweep.
 */
export const blockedCaptureSnapshotId = (orderId: string): string =>
  `err_unpaid_blocked_capture_${orderId}`;
export const UNPAID_EXPIRY_SCAN_FAILED_SNAPSHOT_ID = "err_unpaid_expiry_scan_failed";

/**
 * True when the order carries a blocked-capture marker with content.
 *
 * This is EVIDENCE from an earlier sweep, never a permanent gate: the scan
 * revalidates it against the gateway every tick and clears it when the answer
 * is clean (see the scan loop).
 */
export function hasUnpaidExpiryBlockedCaptureMarker(order: any): boolean {
  const marker = order?.unpaidExpiryBlockedCapture;
  if (!marker) return false;
  return typeof marker !== "object" || Object.keys(marker).length > 0;
}

/**
 * Durable blocked-capture marker for a live order the sweep refused to cancel.
 * The snapshot alone is an alert; this stamp on the order is what a later
 * capture-confirm / reconciliation pass (and ops) can find the blocked money
 * by. Returns false (logged by caller) when the stamp could not be written —
 * the order is still never cancelled on that account.
 */
async function persistBlockedCaptureMarker(
  orderId: string,
  details: {
    razorpayOrderId?: string | null;
    razorpayPaymentId?: string | null;
    gatewayStatus?: string | null;
    source: string;
  },
  nowMs: number
): Promise<boolean> {
  try {
    const ref = db.collection("orders").doc(orderId);
    if (typeof ref?.set !== "function") return false;
    await ref.set(
      {
        unpaidExpiryBlockedCapture: {
          razorpayOrderId: details.razorpayOrderId ?? null,
          razorpayPaymentId: details.razorpayPaymentId ?? null,
          gatewayStatus: details.gatewayStatus ?? null,
          source: details.source,
          detectedAtMs: nowMs,
        },
      },
      { merge: true }
    );
    return true;
  } catch (err: any) {
    console.warn(
      `[Unpaid Expiry] blocked-capture marker write failed for order ${orderId}:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Clears the blocked-capture marker after a fresh gateway check found nothing
 * held or captured. Written as an explicit `null` (not a field delete) so every
 * datastore and mock agrees the marker is gone, and
 * `hasPaymentMoneyOrReconciliationMarker` can no longer read it as evidence.
 */
async function clearBlockedCaptureMarker(orderId: string): Promise<boolean> {
  try {
    const ref = db.collection("orders").doc(orderId);
    if (typeof ref?.set !== "function") return false;
    await ref.set({ unpaidExpiryBlockedCapture: null }, { merge: true });
    return true;
  } catch (err: any) {
    console.warn(
      `[Unpaid Expiry] blocked-capture marker clear failed for order ${orderId}:`,
      err?.message || err
    );
    return false;
  }
}

/** Does the stored marker already describe THIS gateway evidence? */
function blockedCaptureMarkerMatches(
  marker: any,
  details: {
    razorpayOrderId: string | null;
    razorpayPaymentId: string | null;
    gatewayStatus: string | null;
  }
): boolean {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const same = (a: any, b: any) => String(a ?? "") === String(b ?? "");
  return (
    same(marker.razorpayOrderId, details.razorpayOrderId) &&
    same(marker.razorpayPaymentId, details.razorpayPaymentId) &&
    same(marker.gatewayStatus, details.gatewayStatus)
  );
}

/**
 * Gateway payment list for one Razorpay order (order-scoped).
 *
 * A response that is neither an array nor an object carrying an `items`
 * array — and any entry that is not an object with a string `status` — is
 * an UNKNOWN, never an empty list: the old `return ... : []` fallthrough
 * read a malformed/partial gateway answer as "no payments exist" and
 * cancelled over it. Throwing routes the caller into its skippedUnknown
 * path (skip this tick, retry next tick), so an unrecognised gateway
 * shape can never masquerade as proof of non-payment.
 */
async function fetchOrderPayments(razorpay: any, razorpayOrderId: string): Promise<any[]> {
  const extractItems = (res: any): any[] => {
    const items = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : null;
    if (items === null) {
      throw new Error(
        `unrecognised Razorpay payment-list response shape for gateway order ${razorpayOrderId}`
      );
    }
    for (const payment of items) {
      if (!payment || typeof payment !== "object" || typeof payment.status !== "string") {
        throw new Error(
          `Razorpay payment-list entry without a status for gateway order ${razorpayOrderId}`
        );
      }
    }
    return items;
  };
  if (razorpay?.orders?.fetchPayments) {
    return extractItems(await razorpay.orders.fetchPayments(razorpayOrderId));
  }
  if (razorpay?.payments?.all) {
    return extractItems(
      await razorpay.payments.all({ order_id: razorpayOrderId, count: 100 })
    );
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

export interface PaymentIntentBinding {
  /** Gateway order ids parsed out of the intent documents, newest first. */
  gatewayOrderIds: string[];
  /**
   * Intent documents read for this order, parseable or not. A non-zero count
   * with an empty `gatewayOrderIds` still proves a payment attempt BEGAN
   * (e.g. a corrupt intent whose gateway id was lost), so it is never proof
   * that the customer never tried to pay.
   */
  intentDocCount: number;
}

/**
 * Reads the `payment_intents` binding for this internal order. Pages the whole
 * binding (keyset on document id) instead of a fixed 5-document window, so an
 * old attempt that holds a capture is always seen before a cancel is allowed.
 *
 * An empty `gatewayOrderIds` with `intentDocCount === 0` means no intent was
 * ever written. An empty list WITH intent documents is an UNKNOWN, never
 * evidence that no payment exists. A page that cannot be read, or a binding
 * still full at the paging bound (so part of it was never read), throws
 * `PAYMENT_INTENT_BINDING_UNREADABLE` (also an unknown) — the caller must skip
 * the order, not cancel it.
 */
async function readPaymentIntentBinding(orderId: string): Promise<PaymentIntentBinding> {
  const entries: Array<{ razorpayOrderId: string; createdAtMs: number }> = [];
  let intentDocCount = 0;
  let cursorId = "";

  for (let page = 0; page < BOUND_INTENT_MAX_PAGES; page += 1) {
    let query: any = db.collection("payment_intents").where("orderId", "==", orderId);
    const canPage =
      typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
    if (canPage) {
      query = query.orderBy(FieldPath.documentId());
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
      intentDocCount += 1;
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
  const gatewayOrderIds = entries
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .map((entry) => entry.razorpayOrderId)
    .filter((razorpayOrderId) => {
      if (seen.has(razorpayOrderId)) return false;
      seen.add(razorpayOrderId);
      return true;
    });
  return { gatewayOrderIds, intentDocCount };
}

/**
 * One candidate's full decision chain: age gate, fulfilment acceptance, intent
 * binding, gateway verification, marker revalidation and the guarded cancel.
 *
 * Returns "stop-for-cap" when the per-tick cancel budget is already spent
 * BEFORE this document, so the caller can resume after the previously
 * processed document instead of jumping over unprocessed candidates.
 */
async function processExpirableDoc(
  doc: any,
  stats: UnpaidExpiryStats,
  nowMs: number
): Promise<"processed" | "stop-for-cap"> {
  const orderId = typeof doc?.id === "string" ? doc.id : "";
  try {
    const order = (typeof doc.data === "function" ? doc.data() : doc) || {};
    if (!orderId) return "processed";
    if (!isAbandonedUnpaidOnlineOrder(order)) return "processed";

    const created = createdAtMs(order.createdAt ?? order.placedAt);
    if (created === null || nowMs - created < UNPAID_EXPIRY_AGE_MS) return "processed";
    stats.candidates += 1;

    // A PLACED doc can already be owned by the kitchen (POS/KOT) or a
    // rider. Cancelling it would strand cooking food / an assigned rider,
    // so refuse here — and again on a fresh re-read below, immediately
    // before the cancel — rather than relying on status alone.
    const acceptanceReason = liveRiderOrKitchenAcceptanceReason(order, nowMs);
    if (acceptanceReason) {
      stats.skippedAccepted += 1;
      console.warn(
        `[Unpaid Expiry] order ${orderId} not cancelled — live fulfilment acceptance (${acceptanceReason})`
      );
      await captureErrorSnapshot({
        source: "system",
        severity: "medium",
        message: `Abandoned unpaid order ${orderId} not cancelled: live rider/kitchen acceptance (${acceptanceReason}) already owns it — staff must reconcile the unpaid-but-accepted order`,
        orderId,
      }).catch(() => undefined);
      return "processed";
    }

    let binding: PaymentIntentBinding;
    try {
      binding = await readPaymentIntentBinding(orderId);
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
      return "processed";
    }

    // A blocked-capture marker is EVIDENCE from an earlier sweep, not a
    // permanent gate. It may describe a verify that has since failed or a hold
    // the gateway has since released, so its gateway id is re-checked below
    // like any binding id, and a clean answer clears it.
    const blockedMarker =
      order.unpaidExpiryBlockedCapture &&
      typeof order.unpaidExpiryBlockedCapture === "object" &&
      !Array.isArray(order.unpaidExpiryBlockedCapture)
        ? order.unpaidExpiryBlockedCapture
        : null;
    const markerGatewayOrderId =
      typeof blockedMarker?.razorpayOrderId === "string" &&
      blockedMarker.razorpayOrderId.trim()
        ? blockedMarker.razorpayOrderId.trim()
        : "";
    let gatewayOrderIds = binding.gatewayOrderIds;
    if (markerGatewayOrderId && !gatewayOrderIds.includes(markerGatewayOrderId)) {
      // The intent that produced the marker may have been pruned: still ask
      // the gateway about the id the marker recorded before expiring.
      gatewayOrderIds = [markerGatewayOrderId, ...gatewayOrderIds];
    }

    if (gatewayOrderIds.length === 0) {
      if (binding.intentDocCount > 0) {
        // An intent document exists even though it carries no usable gateway
        // id: a payment attempt BEGAN, so this is an UNKNOWN, never proof
        // that the customer never tried to pay.
        stats.skippedUnknown += 1;
        return "processed";
      }
      if (!isUnstartedOnlineDraftWithoutPayment(order)) {
        // "Never started" is not proven (missing draft fence, a recorded
        // gateway identity, a legacy shape, ...): never cancel on an unknown.
        stats.skippedUnknown += 1;
        return "processed";
      }
      // A server draft that never bound a gateway order: there is nothing to
      // ask the gateway about. The age gate above and the cancel
      // transaction's own unpaid guards still apply.
    }

    let authorizedOrCaptured = false;
    let blockedCapture: {
      razorpayOrderId: string;
      razorpayPaymentId: string | null;
      gatewayStatus: string | null;
    } | null = null;
    // P1-B: EVERY gateway order bound to this internal order must be CHECKED
    // before a cancel is allowed. The old loop set `gatewayAnswered` after
    // the first successful lookup and merely `break`-ed on a failure, so a
    // later bound gateway order that timed out left the flag true and the
    // order was cancelled — although that unchecked order could be holding a
    // captured payment. One unknown now cancels nothing.
    let gatewayUnknownReason: string | null = null;
    if (gatewayOrderIds.length > 0) {
      const razorpay = getRazorpayClient();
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
        const capturedPayment = payments.find((payment) => payment?.status === "captured");
        if (capturedPayment) {
          authorizedOrCaptured = true;
          blockedCapture = {
            razorpayOrderId,
            razorpayPaymentId:
              typeof capturedPayment?.id === "string" ? capturedPayment.id : null,
            gatewayStatus: "captured",
          };
          break;
        }
        const authorizedPayment = payments.find((payment) => payment?.status === "authorized");
        if (authorizedPayment && !blockedCapture) {
          // Keep scanning remaining bound gateway orders so a later captured
          // payment always wins over an earlier authorized hold.
          authorizedOrCaptured = true;
          blockedCapture = {
            razorpayOrderId,
            razorpayPaymentId:
              typeof authorizedPayment?.id === "string" ? authorizedPayment.id : null,
            gatewayStatus: "authorized",
          };
        }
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
      return "processed";
    }
    if (authorizedOrCaptured) {
      stats.skippedAuthorized += 1;
      // Durable, on the order itself — not only in the snapshot stream —
      // so the blocked money stays findable by reconciliation even if
      // the alert is missed. A failed stamp never turns into a cancel.
      const markerDetails = {
        razorpayOrderId: blockedCapture?.razorpayOrderId ?? null,
        razorpayPaymentId: blockedCapture?.razorpayPaymentId ?? null,
        gatewayStatus: blockedCapture?.gatewayStatus ?? null,
      };
      const alreadyStamped = blockedCaptureMarkerMatches(blockedMarker, markerDetails);
      const stamped = alreadyStamped
        ? true
        : await persistBlockedCaptureMarker(
            orderId,
            { ...markerDetails, source: "gateway_check" },
            nowMs
          );
      // The same evidence is not re-alerted every tick: the persisted
      // snapshotId dedupes in production, and this keeps the log quiet too.
      if (!alreadyStamped) {
        await captureErrorSnapshot(
          {
            source: "system",
            severity: "high",
            message: `Abandoned unpaid order ${orderId} has an authorized/captured gateway payment — not cancelled; reconcile the capture (${blockedCapture?.gatewayStatus || "unknown"}${blockedCapture?.razorpayPaymentId ? ` ${blockedCapture.razorpayPaymentId}` : ""}; blocked-capture marker ${stamped ? "stamped on the order" : "FAILED to stamp — see order/log"})`,
            orderId,
          },
          { snapshotId: blockedCaptureSnapshotId(orderId) }
        ).catch(() => undefined);
      }
      return "processed";
    }

    // The gateway answered clean for EVERY bound order. A marker left by an
    // earlier race (a verify that has since failed, a released hold) is now
    // disproven: clear it so it cannot keep this order out of expiry (or
    // suppress the failed-payment stamp) forever.
    if (blockedMarker) {
      await clearBlockedCaptureMarker(orderId);
    }

    if (stats.cancelled >= UNPAID_EXPIRY_MAX_CANCELS) return "stop-for-cap";

    if (afterGatewayLookupForTests) await afterGatewayLookupForTests(orderId);

    // Fresh re-read immediately before the cancel: a POS acceptance or
    // rider assignment landing after the gateway check (the test hook
    // above simulates exactly that moment) must still lose the cancel.
    // This read covers the auxiliary acceptance fields
    // `isAbandonedUnpaidOnlineOrder` cannot see — but it cannot close the
    // window between itself and the commit, so the same predicate is ALSO
    // passed into the cancel transaction as `acceptanceGuard` below and
    // re-evaluated there on the transactional snapshot. An unreadable
    // fresh doc is an unknown — never cancel blind.
    let freshOrder: any = null;
    try {
      const freshSnap = await db.collection("orders").doc(orderId).get();
      freshOrder = freshSnap?.exists ? freshSnap.data() : null;
    } catch (err: any) {
      console.warn(
        `[Unpaid Expiry] fresh re-read failed for order ${orderId} — skipped this tick:`,
        err?.message || err
      );
    }
    if (!freshOrder) {
      stats.skippedUnknown += 1;
      await captureErrorSnapshot({
        source: "system",
        severity: "medium",
        message: `Abandoned unpaid order ${orderId} not cancelled: fresh order re-read before cancel failed — retried next tick`,
        orderId,
      }).catch(() => undefined);
      return "processed";
    }
    // No-intent drafts: re-prove on the fresh doc that payment still never
    // started. createPaymentOrder fences paymentStarted BEFORE it mints, so a
    // checkout that began after the scan is refused here (the transaction's
    // unpaid guard covers the remaining capture/attempt window).
    if (gatewayOrderIds.length === 0 && !isUnstartedOnlineDraftWithoutPayment(freshOrder)) {
      stats.skippedUnknown += 1;
      console.warn(
        `[Unpaid Expiry] order ${orderId} not cancelled — payment started after the scan`
      );
      return "processed";
    }
    const freshAcceptanceReason = liveRiderOrKitchenAcceptanceReason(freshOrder, nowMs);
    if (freshAcceptanceReason) {
      stats.skippedAccepted += 1;
      console.warn(
        `[Unpaid Expiry] order ${orderId} not cancelled — live fulfilment acceptance appeared before cancel (${freshAcceptanceReason})`
      );
      await captureErrorSnapshot({
        source: "system",
        severity: "medium",
        message: `Abandoned unpaid order ${orderId} not cancelled: live rider/kitchen acceptance (${freshAcceptanceReason}) appeared before the cancel — staff must reconcile the unpaid-but-accepted order`,
        orderId,
      }).catch(() => undefined);
      return "processed";
    }

    await bumpOrderStatus({
      orderId,
      status: "cancelled",
      cancellationReason: "payment_not_completed",
      // F2 (W22-R5): the server-owned proof money eligibility reads. The
      // free-text reason above is not proof by itself - a customer or staff
      // caller can type the same string.
      cancellationOrigin: "expiry_sweep",
      timelineEvent: { title: "Cancelled — payment not completed", actor: "system" },
      // Re-reads inside the cancel transaction: a capture that lands after
      // the gateway check flips the guard and the cancel is refused, and
      // the acceptance predicate is re-evaluated on the fresh snapshot so
      // a rider/KOT acceptance landing after the re-read above also
      // refuses it (ORDER_ALREADY_ACCEPTED). The predicate's manual/
      // provider distinctions are unchanged: a bare provider booking is
      // still cancellable (provider-cancel intent post-commit), an
      // in-house manual-branch rider is not.
      onlyIfUnpaid: true,
      // The gateway check above proved no payment exists for every bound
      // order, so the cancel may also stamp the payment state failed (the
      // app's release proof). The transaction re-guards it.
      markPaymentFailedOnUnpaidCancel: true,
      acceptanceGuard: (freshOrder) => liveRiderOrKitchenAcceptanceReason(freshOrder, nowMs),
    });
    stats.cancelled += 1;
    return "processed";
  } catch (err: any) {
    // A capture landing in the same moment (or any other refusal) must not
    // poison the rest of the batch.
    if (err?.code === "ORDER_ALREADY_ACCEPTED") {
      // P2: acceptance landed after the fresh re-read and the cancel
      // transaction's guard refused the cancel on its fresh snapshot.
      // No blocked-capture marker here — no money is involved; the order
      // is simply owned by fulfilment and needs staff reconciliation.
      stats.skippedAccepted += 1;
      console.warn(
        `[Unpaid Expiry] order ${orderId} was NOT cancelled — live fulfilment acceptance appeared inside the cancel transaction:`,
        err?.message || err
      );
      await captureErrorSnapshot({
        source: "system",
        severity: "medium",
        message: `Abandoned unpaid order ${orderId} was not cancelled: live rider/kitchen acceptance (${err?.message || "no reason given"}) appeared before the cancel committed — staff must reconcile the unpaid-but-accepted order`,
        orderId,
      }).catch(() => undefined);
      return "processed";
    }
    if (err?.code === "ORDER_NOT_PAID") {
      stats.skippedUnknown += 1;
      // P1-C layer 1 refusal: the fresh doc showed money moving. Say why, so
      // a sweep that keeps losing this race is visible instead of looking
      // like a no-op.
      console.warn(
        `[Unpaid Expiry] order ${orderId} was NOT cancelled — payment activity appeared inside the cancel transaction:`,
        err?.message || err
      );
      // The refusal can be TRANSIENT (a verify marker that settled, a hold
      // the gateway released). Re-read the order and leave durable evidence
      // only when it still shows a real payment identity, authorization or
      // live attempt: the old unconditional stamp kept the order out of
      // expiry forever after one race.
      let freshAfterRefusal: any = null;
      try {
        const snap = await db.collection("orders").doc(orderId).get();
        freshAfterRefusal = snap?.exists ? snap.data() : null;
      } catch (readErr: any) {
        console.warn(
          `[Unpaid Expiry] post-refusal re-read failed for order ${orderId}:`,
          readErr?.message || readErr
        );
      }
      const withoutPriorMarker: any =
        freshAfterRefusal && typeof freshAfterRefusal === "object"
          ? { ...freshAfterRefusal }
          : {};
      delete withoutPriorMarker.unpaidExpiryBlockedCapture;
      const moneyEvidence =
        !!freshAfterRefusal &&
        (isUnsafeToExpire(freshAfterRefusal, nowMs) ||
          hasPaymentMoneyOrReconciliationMarker(withoutPriorMarker));
      let stamped = false;
      if (moneyEvidence) {
        const payment =
          freshAfterRefusal.payment && typeof freshAfterRefusal.payment === "object"
            ? freshAfterRefusal.payment
            : {};
        const attempt =
          freshAfterRefusal.paymentAttempt &&
          typeof freshAfterRefusal.paymentAttempt === "object"
            ? freshAfterRefusal.paymentAttempt
            : {};
        stamped = await persistBlockedCaptureMarker(
          orderId,
          {
            razorpayOrderId:
              payment.razorpayOrderId ??
              freshAfterRefusal["payment.razorpayOrderId"] ??
              attempt.razorpayOrderId ??
              freshAfterRefusal.razorpayOrderId ??
              null,
            razorpayPaymentId:
              payment.razorpayPaymentId ??
              freshAfterRefusal["payment.razorpayPaymentId"] ??
              attempt.razorpayPaymentId ??
              freshAfterRefusal.razorpayPaymentId ??
              null,
            gatewayStatus:
              String(
                payment.status ??
                  freshAfterRefusal.paymentStatus ??
                  attempt.status ??
                  ""
              ) || null,
            source: "cancel_tx_refusal",
          },
          nowMs
        );
      }
      await captureErrorSnapshot(
        {
          source: "system",
          severity: "medium",
          message: `Abandoned unpaid order ${orderId} was not cancelled: payment activity appeared before the cancel committed (${err?.message || "no reason given"}${stamped ? "; blocked-capture marker stamped on the order" : "; no durable payment evidence remains"})`,
          orderId,
        },
        { snapshotId: blockedCaptureSnapshotId(orderId) }
      ).catch(() => undefined);
      return "processed";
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
    return "processed";
  }
}

/**
 * Legacy string-status lane: one bounded page per tick with its own cursor.
 * See {@link readLegacyPlacedPage} for why this needs no composite index.
 */
async function runLegacyExpiryLane(
  nowMs: number,
  stats: UnpaidExpiryStats
): Promise<void> {
  let cursorId = await readExpiryCursor(UNPAID_EXPIRY_LEGACY_CURSOR_DOC);
  let docs: any[];
  try {
    docs = await readLegacyPlacedPage(cursorId);
  } catch (err: any) {
    await captureErrorSnapshot(
      {
        source: "system",
        severity: "high",
        message:
          "Unpaid-order expiry legacy scan failed — legacy string-status orders were not checked this tick",
        errorStack: err?.stack,
      },
      { snapshotId: `${UNPAID_EXPIRY_SCAN_FAILED_SNAPSHOT_ID}_legacy` }
    ).catch(() => undefined);
    return;
  }

  stats.scanned += docs.length;
  let stoppedAtCancelCap = false;
  for (let docIndex = 0; docIndex < docs.length; docIndex += 1) {
    const outcome = await processExpirableDoc(docs[docIndex], stats, nowMs);
    if (outcome === "stop-for-cap") {
      stoppedAtCancelCap = true;
      cursorId =
        docIndex > 0 ? String(docs[docIndex - 1]?.id ?? "") || cursorId : cursorId;
      break;
    }
  }
  if (!stoppedAtCancelCap) {
    cursorId =
      docs.length < UNPAID_EXPIRY_SCAN_LIMIT
        ? ""
        : String(docs[docs.length - 1]?.id ?? "");
  }
  await writeExpiryCursor(cursorId, UNPAID_EXPIRY_LEGACY_CURSOR_DOC);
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
    skippedAccepted: 0,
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
  // A datastore outage that failed the primary read would fail the legacy
  // read too; alert once and skip it instead of minting a second alert.
  let scanFailed = false;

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
      await captureErrorSnapshot(
        {
          source: "system",
          severity: "high",
          message: "Unpaid-order expiry scan failed — no orders were cancelled this tick",
          errorStack: err?.stack,
        },
        { snapshotId: UNPAID_EXPIRY_SCAN_FAILED_SNAPSHOT_ID }
      ).catch(() => undefined);
      scanFailed = true;
      break;
    }

    pagesRead += 1;
    stats.scanned += docs.length;

    const isLastPage = docs.length < UNPAID_EXPIRY_SCAN_LIMIT;
    const lastId = docs.length > 0 ? String(docs[docs.length - 1]?.id ?? "") : "";
    // A short/empty page means the lane is drained: reset the cursor so the next
    // tick starts from the head again (bounded wrap-around, never an unbounded
    // walk). Otherwise resume after the last document just read.
    // `cursorBeforePage` is the boundary this page was read from: if the
    // per-tick cancel cap stops the page mid-way (below), the persisted
    // cursor must resume after the last fully processed document instead —
    // advancing to `lastId`/`""` would jump over the cap-skipped candidates
    // and strand them until the lane wraps.
    const cursorBeforePage = cursorId;
    cursorId = isLastPage ? "" : lastId;
    let stoppedAtCancelCap = false;

    for (let docIndex = 0; docIndex < docs.length; docIndex += 1) {
      const outcome = await processExpirableDoc(docs[docIndex], stats, nowMs);
      if (outcome === "stop-for-cap") {
        // Cap reached mid-page: resume after the last fully processed document
        // so the persisted cursor never jumps over uncancelled candidates.
        stoppedAtCancelCap = true;
        cursorId =
          docIndex > 0
            ? String(docs[docIndex - 1]?.id ?? "") || cursorBeforePage
            : cursorBeforePage;
        break;
      }
    }
    // P2: persist the cursor after each successfully processed page (best-effort,
    // like captureRecovery's writeScanCursor — writeExpiryCursor never throws).
    // Persisting only at the end meant a timeout/kill mid-run repeated the same
    // head page forever and starved the tail; now a mid-run abort resumes after
    // this page. The final write below stays as the idempotent backstop.
    await writeExpiryCursor(cursorId);

    if (stoppedAtCancelCap || isLastPage) break;
  }

  await writeExpiryCursor(cursorId);

  // Legacy string-status lane: one bounded page per tick, own cursor.
  if (!scanFailed) await runLegacyExpiryLane(nowMs, stats);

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
