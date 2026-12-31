import { onDocumentUpdated, onDocumentCreated } from "firebase-functions/v2/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import {
  buildKotAlertMessage,
  buildCustomerOrderUpdateMessage,
  buildRefundReviewAlertMessage,
  buildParityExtras,
  truncatePushText,
} from "./templates";
import { getUnreadCount, sendFcmMessage, sendMulticastFcm } from "./fcmClient";
import { TRUSTED_SERVER_ACTOR } from "./sendGate";
import { captureErrorSnapshot } from "../../core/errors";
import {
  clearUrgentPagePending,
  dispatchUrgentTicketPage,
  markUrgentPagePending,
} from "../tickets/urgentPage";
import { resolveStoreBranchId } from "../../core/middleware";
import { pushKotForCashOrderOnAccept, pushKotForServerCashOrderOnCreate } from "../petpooja/orderPush";
import { PetpoojaDisabledError } from "../petpooja/client";
import {
  ensureCancelledPaidRefundObligation,
  claimRefundReviewAlert,
  settleRefundReviewAlert,
} from "../orders/cancelRefundObligation";
import { hasServerPaymentChannel, requiresServerCaptureForKitchen } from "../orders/paymentGate";
import {
  ADMISSION_RECEIPTS,
  claimAdmissionNotice,
  isNotifiableCustomer,
  markAdmissionNoticeSent,
  parseAdmissionReceiptId,
  releaseAdmissionNotice,
  renewStaleAdmissionLease,
} from "./admission";

const REGION = "asia-south1";

/**
 * The ONLY fields this module writes for its own bookkeeping. An update whose
 * diff is confined to these is a self-write and must not re-enter reconcile.
 *
 * `payment.refundStatus` is deliberately NOT here: autoRefund and the
 * refund.processed webhook settle money by stamping exactly that field, and
 * filtering it would skip a genuine settle. A `refundStatus`-only change is
 * therefore a REAL event (it reconciles and may withdraw our row); the loop
 * protection comes from the obligation marker and from the queue being
 * idempotent, not from ignoring settlement.
 */
const REFUND_OBLIGATION_SELF_WRITE_KEYS = new Set(["refundObligation"]);

/**
 * True only when every changed key is one this module provably wrote as its
 * own queue marker. Anything else — a capture, a settlement stamp, a staff
 * action — is a genuine event and reconciles.
 */
function isRefundObligationSelfWrite(before: any, after: any): boolean {
  const a = before || {};
  const b = after || {};
  const touched = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  let sawSelfKey = false;
  for (const key of touched) {
    const av = a[key];
    const bv = b[key];
    if (JSON.stringify(av) === JSON.stringify(bv)) continue;
    if (REFUND_OBLIGATION_SELF_WRITE_KEYS.has(key)) {
      sawSelfKey = true;
      continue;
    }
    return false;
  }
  return sawSelfKey;
}

const TERMINAL_ORDER_STATUS_CODES = new Set([
  "CANCELLED",
  "CANCELED",
  "DELIVERED",
  "COMPLETED",
  "REFUNDED",
  "FAILED",
  "PICKED_UP",
]);

function orderStatusCodeOf(order: any): string {
  const raw =
    typeof order?.status === "object" ? order.status?.code : order?.status;
  return String(raw ?? "").trim().toUpperCase();
}

/**
 * Terminal regardless of representation: canonical status objects carry
 * `terminal: true` / a completed kind, but code-only and plain-string
 * statuses (legacy/imported docs) carry neither — the code itself decides.
 */
function isTerminalOrder(order: any): boolean {
  if (!order) return false;
  if (order.status?.terminal === true) return true;
  const kind = String(order.status?.kind ?? "").trim().toLowerCase();
  if (kind === "completed" || kind === "cancelled" || kind === "canceled") return true;
  return TERMINAL_ORDER_STATUS_CODES.has(orderStatusCodeOf(order));
}

/** Kitchen admission, reusing the ONE predicate the rest of the system uses. */
function kitchenAdmitted(order: any): boolean {
  // `requiresServerCaptureForKitchen` names the LANE (an online order needs a
  // capture; cash/walk-in do not). The capture marker is what then admits an
  // online order — the same two-step `assertKitchenAdmissionPaid` performs.
  return !requiresServerCaptureForKitchen(order) || hasServerPaymentChannel(order);
}

function orderLabelOf(order: any, orderId: string): string {
  return order.shortCode || order.orderNumber || orderId.substring(0, 6).toUpperCase();
}

/**
 * Unread badge for customer multicast order-update pushes, matching
 * `pushToCustomer` / `dispatchFCMWithReport`: current unread inbox count + 1
 * for the inbox row `sendMulticastFcm` persists before transport, capped at 99.
 */
async function nextCustomerBadge(customerId: string): Promise<number> {
  try {
    const unread = await getUnreadCount(customerId);
    if (typeof unread === "number" && Number.isFinite(unread)) {
      return Math.min(Math.max(unread, 0) + 1, 99);
    }
  } catch {
    // Non-blocking: fall back to 1 (this notification's own unread row).
  }
  return 1;
}

/**
 * W8-R5-F1: the branch a notification TOPIC is keyed by.
 *
 * `order.branchId` is the only value safe to use directly. The nested
 * `order.store.id` snapshot is a STORE id, and `branch_${storeId}_orders` /
 * `branch_${storeId}_tickets` is a topic no device can subscribe to. FCM
 * ACCEPTS a publish to a topic with zero subscribers and reports success, so
 * the old `order.branchId || order.store?.id` fallback recorded a DELIVERED
 * receipt for a notice that reached nobody (kitchen chime, customer
 * confirmation, refund page). A store-only order is resolved through the ONE
 * shared store→branch mapping the staff gates use.
 *
 * Unresolved — no branch claim, no store reference, a store with no linked
 * outlet, or a lookup fault — returns null AFTER a warn + high snapshot. The
 * caller must then withhold the notice rather than claim a receipt it cannot
 * honour.
 */
async function notificationBranchId(
  order: any,
  orderId: string,
  lane: string
): Promise<string | null> {
  const claimed = typeof order?.branchId === "string" ? order.branchId.trim() : "";
  if (claimed) return claimed;
  const storeId = typeof order?.store?.id === "string" ? order.store.id.trim() : "";
  const resolved = storeId ? await resolveStoreBranchId(storeId) : null;
  if (resolved) return resolved;
  console.warn(
    `[notifications] ${lane} for order ${orderId} has no resolvable branch (store reference ${
      storeId ? "present but unlinked" : "absent"
    }) — withholding the notice instead of addressing a non-existent branch topic`
  );
  await captureErrorSnapshot({
    source: "notifications",
    severity: "high",
    message: `${lane} for order ${orderId} cannot be addressed: no resolvable branch (store reference ${
      storeId ? "present but unlinked" : "absent"
    }) — notice withheld and NO delivery receipt claimed`,
    orderId,
  }).catch(() => undefined);
  return null;
}

/**
 * A2 #1 (preprod audit cycle 11): the ONLY place an order is announced — the
 * kitchen chime and the customer's "Order Confirmed!" — behind the same
 * admission predicate that gates the kitchen everywhere else, and behind an
 * exactly-once receipt so a redelivered Firestore event (or a direct retry of
 * the status handler) cannot double-chime.
 *
 * Called from two places:
 *   - creation: a server cash order / walk-in counter sale is admitted at birth;
 *     an online draft is NOT (it exists before Razorpay opens);
 *   - status change: the moment a capture turns a draft into an admitted order.
 */
async function announceAdmittedOrder(
  orderId: string,
  order: any,
  source: "create" | "capture"
): Promise<void> {
  if (!kitchenAdmitted(order)) return;

  // W8-R5-F1: a store id is NEVER a branch. Resolve it through the shared
  // mapping; an unresolved branch withholds the notice without claiming either
  // receipt (a claim here would "deliver" to an empty topic and permanently
  // silence the order).
  const branchId = await notificationBranchId(order, orderId, "admission notice");
  if (!branchId) return;

  // --- Kitchen acoustic KOT chime -------------------------------------------
  if (await claimAdmissionNotice(orderId, "kitchen_kot", { branchId, source })) {
    const delivered = await deliverKitchenKot(orderId, order, branchId);
    // A receipt that actually delivered is never retried by the stale-lease
    // sweep; a failed one keeps its claim (the snapshot is the operator path).
    if (delivered) await markAdmissionNoticeSent(orderId, "kitchen_kot");
  }

  // --- Customer admission confirmation -------------------------------------
  // Only the admission copy ("we have your order, track it live"). Every later
  // status has its own dedicated push below, so a PREPARING bump must never be
  // relabelled "Order Confirmed!".
  const statusCode = String(
    typeof order.status === "object" ? order.status?.code : order.status
  ).toUpperCase();
  if (statusCode !== "PLACED" && statusCode !== "CONFIRMED") return;

  // B5-S1: only backend-backed copy leaves this path (eta/partner from the doc;
  // veg/refund flags only when the doc actually carries them).
  const customerId = order.customerId || order.userId || order.customer?.id;
  // Walk-in counter sales have no customer account: `users/cust_walkin` is not a
  // person, and the inbox row it produced was unreadable by anyone.
  if (!isNotifiableCustomer(customerId)) return;

  if (!(await claimAdmissionNotice(orderId, "customer_confirmed", { customerId }))) return;

  const outcome = await deliverCustomerConfirmation(
    orderId,
    order,
    customerId,
    statusCode,
    branchId
  );
  if (outcome.delivered) {
    await markAdmissionNoticeSent(orderId, "customer_confirmed", { deliveredVia: "push" });
  } else if (outcome.inboxPersisted) {
    // The inbox row is written BEFORE the transport, so it is real proof the
    // customer can read the message in-app. Mark it sent (no duplicate row on a
    // retry) but never call it a delivered push.
    await markAdmissionNoticeSent(orderId, "customer_confirmed", {
      deliveredVia: "inbox_only",
    });
  } else {
    const inboxEvidence = await customerInboxHasNotice(customerId, orderId);
    if (inboxEvidence === "found") {
      // The sender faulted AFTER persisting the row (so the report above says
      // nothing was kept) but the row is real: releasing the lease would let a
      // redelivery claim again and write a DUPLICATE. Keep the single row and
      // mark the lease instead. The extra read runs only on the total-failure
      // path, never on a healthy send.
      await markAdmissionNoticeSent(orderId, "customer_confirmed", {
        deliveredVia: "inbox_only",
      });
    } else if (inboxEvidence === "missing") {
      // Proven absent: neither channel worked, give the claim back so a later
      // retry can deliver.
      await releaseAdmissionNotice(orderId, "customer_confirmed");
    }
    // "unknown": the inbox lookup itself failed, so we can neither prove the
    // notice was persisted (mark sent -> it could be lost forever) nor prove
    // it was not (release -> a redelivery could write a duplicate row). Leave
    // the claimed lease intact; the stale-lease sweep retries after expiry.
  }
}

/** The kitchen chime. Never throws; a false result is a snapshot, not silence. */
async function deliverKitchenKot(
  orderId: string,
  order: any,
  branchId: string
): Promise<boolean> {
  try {
    const kotMessage = buildKotAlertMessage(branchId, {
      id: orderId,
      orderNumber: orderLabelOf(order, orderId),
      fulfillmentType: order.fulfillment || order.fulfillmentType || "DELIVERY",
      totalAmount: order.totals?.grandTotal || order.pricing?.grandTotal || order.total || 0,
      tableNumber: order.tableNumber,
    });

    const sent = await sendFcmMessage(kotMessage, {
      purpose: "operational",
      actor: TRUSTED_SERVER_ACTOR,
      critical: true,
    });
    if (sent) {
      console.log(`[onOrderAdmission] Dispatched acoustic KOT alert to branch_${branchId}_orders`);
      return true;
    }
    // Loop 5: kitchen got no acoustic alert — snapshot so ops can
    // investigate / re-push; never pretend the chime went out.
    await captureErrorSnapshot({
      source: "notifications",
      severity: "high",
      message: `KOT push for order ${orderId} returned false (no transport or mock) — kitchen may be silent`,
      orderId,
      branchId,
    });
    return false;
  } catch (err: any) {
    // Do NOT release the receipt: the sweep owns retry-then-park. Deleting it
    // here removed the only retry handle (so the chime was lost forever) AND let
    // a later redelivery take a fresh claim and double-chime. The claim is kept
    // unsent, so the lease sweep re-sends once after expiry and parks it after
    // the budget; a redelivered trigger finds the receipt and stays silent.
    console.error("[onOrderAdmission] Failed to dispatch KOT notification:", err?.message || err);
    await captureErrorSnapshot({
      source: "notifications",
      severity: "high",
      message: `KOT push notification failed for order ${orderId} — kitchen may be blind`,
      orderId,
      branchId,
      errorStack: err?.stack,
    });
    return false;
  }
}

/**
 * The customer "Order Confirmed!" push. Delivery truth only — inbox persistence
 * is reported separately because it is not a device delivery. Never throws.
 */
async function deliverCustomerConfirmation(
  orderId: string,
  order: any,
  customerId: string,
  statusCode: string,
  branchId?: string
): Promise<{ delivered: boolean; inboxPersisted: boolean }> {
  try {
    if (typeof db.collection !== "function") {
      return { delivered: false, inboxPersisted: false };
    }
    const userDoc = await db.collection("users").doc(customerId).get();
    const fcmTokens: string[] = userDoc.data()?.fcmTokens || [];
    const badge = await nextCustomerBadge(customerId);
    const confirmMessage = buildCustomerOrderUpdateMessage(
      fcmTokens[0] || "",
      {
        id: orderId,
        orderNumber: orderLabelOf(order, orderId),
        // Tap scoping: the customer app opens this order in its own branch.
        branchId: branchId || order.branchId || undefined,
        fulfillmentType: order.fulfillment || order.fulfillmentType || "delivery",
        storeName: order.store?.name || "Burgonomics",
        etaMinutes: order.etaMinutes,
        deliveryPartnerName: order.deliveryPartner?.name,
        allVeg: order.allVeg === true ? true : undefined,
        refundInitiated: order.refundStatus === "refunded" || order.refundStatus === "INITIATED" ? true : undefined,
        paymentMethod: order.payment?.method,
        // Same honesty as the live status path: a capture is money recorded,
        // and a queued refund row means review — never "no money was charged".
        paymentCaptured:
          Boolean(order.payment?.razorpayPaymentId) ||
          Number(order.payment?.capturedAmountPaise) > 0 ||
          order.paymentStatus === "paid" ||
          order.payment?.status === "paid",
        refundAwaitingReview: order.payment?.refundStatus === "PENDING_APPROVAL",
        partiallyRefundedPaise:
          Number(order.refundedTotalPaise) > 0 ? Number(order.refundedTotalPaise) : undefined,
      },
      statusCode || "PLACED",
      badge
    );
    // Zero tokens is not a reason to lose the message: the shared sender
    // persists the inbox row first, then no transport call happens.
    //
    // Non-critical ON PURPOSE. The sender persists the inbox row BEFORE the
    // transport call; with `critical: true` a zero-delivery outcome THREW,
    // discarding the honest report (the row existed but the catch returned
    // inboxPersisted:false). The caller then released the lease and a
    // redelivery claimed again — a DUPLICATE inbox row for one confirmation.
    // Non-critical lets the `{ delivered, inboxPersisted }` report survive so
    // the caller marks the lease `inbox_only` instead of burning it.
    const result = await sendMulticastFcm(
      fcmTokens,
      {
        notification: confirmMessage.notification,
        data: confirmMessage.data,
        android: confirmMessage.android,
        apns: confirmMessage.apns,
        ...(confirmMessage.webpush ? { webpush: confirmMessage.webpush } : {}),
      },
      customerId,
      { purpose: "orderUpdates", actor: TRUSTED_SERVER_ACTOR, critical: false }
    );
    const delivered = typeof result?.successCount === "number" && result.successCount > 0;
    const inboxPersisted = result?.inboxPersisted === true;
    if (!delivered && !inboxPersisted) {
      await captureErrorSnapshot({
        source: "notifications",
        severity: "medium",
        message: `customer order-confirmation push reached no device and wrote no inbox row for order ${orderId} — customer is silent`,
        orderId,
        branchId,
        customerId,
      }).catch(() => undefined);
    }
    return { delivered, inboxPersisted };
  } catch (err: any) {
    console.error("[onOrderAdmission] Failed to dispatch customer confirmation:", err?.message || err);
    await captureErrorSnapshot({
      source: "notifications",
      severity: "medium",
      message: `customer order-confirmation push failed for order ${orderId} — customer silent; check user fcmTokens then re-push from the order page`,
      orderId,
      branchId,
      customerId,
      errorStack: err?.stack,
    });
    return { delivered: false, inboxPersisted: false };
  }
}

/**
 * Fresh POS status for truthful KOT-deferral logging: `pending_retry` means
 * the retry worker will see the order, `processing` means another sender
 * owns the claim. Total (null on any read fault or a partial datastore
 * double) — a log line must never fail the trigger it describes.
 */
async function freshPetpoojaStatus(orderId: string): Promise<string | null> {
  try {
    if (!db || typeof (db as any).collection !== "function") return null;
    const snap = await db.collection("orders").doc(orderId).get();
    const data = (snap?.exists ? snap.data() : undefined) as any;
    if (!data) return null;
    const status = String(data.petpoojaStatus || data.petpoojaSyncStatus || "").trim();
    return status || null;
  } catch {
    return null;
  }
}

/**
 * Trigger: Fires when an order is first created in Firestore.
 *
 * A2 #1 (preprod audit cycle 11): NOT every order is announced here. The online
 * checkout draft is created before Razorpay opens, so chiming the kitchen and
 * telling the customer "Order Confirmed!" for it fired the one signal that means
 * "food is coming" on every abandoned payment. Admission is decided by
 * `requiresServerCaptureForKitchen` (server cash marker or the walk-in counter
 * stream); an online order is announced when its capture lands (see the
 * status-change handler below).
 */
export const onOrderCreatedNotificationTrigger = onDocumentCreated(
  {
    region: REGION,
    document: "orders/{orderId}",
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const order = snap.data();
    const orderId = event.params.orderId;
    // W8-R5-F1: context for the snapshots below ONLY — never a topic. A store
    // id here used to name `branch_${storeId}_*`, a topic with no subscribers.
    const branchId = typeof order.branchId === "string" && order.branchId ? order.branchId : undefined;

    await announceAdmittedOrder(orderId, order, "create");

    // Owner decision 2026-11-20: a COD order the SERVER created goes to the
    // kitchen NOW. Strictly last and in its own try/catch, exactly like the
    // staff-acceptance cash KOT below: a POS rejection or timeout can never
    // fail the create event (which would replay the whole trigger).
    try {
      const pushed = await pushKotForServerCashOrderOnCreate(orderId, order);
      if (pushed === false) {
        // `false` is not one outcome: busy means a concurrent sender owns
        // the claim, and the create stamp already queued `pending_retry`.
        // Only page when no queue/in-flight state is actually on the order.
        const freshStatus = (await freshPetpoojaStatus(orderId)) || order.petpoojaStatus || null;
        if (freshStatus === "pending_retry" || freshStatus === "processing") {
          console.warn(
            `[onOrderCreatedTrigger] COD KOT for ${orderId} deferred by this attempt — order is ${freshStatus}, retry worker/in-flight sender owns the POS sync`
          );
        } else {
          await captureErrorSnapshot({
            source: "petpooja",
            severity: "high",
            message: `COD order ${orderId} was not accepted by the POS and is not queued pending_retry (petpoojaStatus: ${freshStatus || "none"}) — kitchen may not have the ticket`,
            orderId,
            branchId,
          });
        }
      }
    } catch (err: any) {
      // An intentionally disabled POS bridge is not a kitchen failure: the
      // order still reached the KDS, and the bridge resumes when re-enabled.
      // Every OTHER fault is a real "the kitchen may be blind" alert —
      // except a claim-transaction failure that durably queued the order,
      // which the retry worker owns.
      if (err instanceof PetpoojaDisabledError) {
        console.log(
          `[onOrderCreatedTrigger] COD KOT deferred — POS bridge disabled for ${orderId} (${
            order.petpoojaStatus === "pending_retry"
              ? "queued pending_retry at create; retry worker resumes when re-enabled"
              : "no pending_retry stamp on the create snapshot"
          })`
        );
      } else if (err?.code === "PETPOOJA_CLAIM_UNAVAILABLE" && err?.queuedForRetry === true) {
        console.warn(
          `[onOrderCreatedTrigger] COD KOT claim unavailable for ${orderId} — durably queued pending_retry, retry worker owns the POS sync`
        );
      } else {
        console.error("[onOrderCreatedTrigger] COD KOT push failed:", err?.message || err);
        await captureErrorSnapshot({
          source: "petpooja",
          severity: "high",
          message:
            err?.code === "PETPOOJA_CLAIM_UNAVAILABLE"
              ? `COD KOT push claim unavailable for order ${orderId} — order was NOT queued pending_retry by this attempt; kitchen may be blind`
              : `COD KOT push failed for order ${orderId} — kitchen may be blind`,
          orderId,
          branchId,
          errorStack: err?.stack,
        });
      }
    }
  }
);

const CUSTOMER_STATUS_NOTIFIED_KEYS_FIELD = "customerStatusNotifiedKeys";
const CUSTOMER_STATUS_MAX_KEYS = 32;
/** Lifecycle order for legacy `customerStatusNotifiedKey` marker comparisons. */
const CUSTOMER_STATUS_RANK: Record<string, number> = {
  PLACED: 0,
  ORDER_PLACED: 0,
  PENDING: 0,
  CONFIRMED: 1,
  ACCEPTED: 1,
  PREPARING: 2,
  READY: 3,
  READY_FOR_PICKUP: 3,
  READY_TO_SERVE: 3,
  OUT_FOR_DELIVERY: 4,
  DELIVERED: 5,
  COMPLETED: 5,
  CANCELLED: 6,
  CANCELED: 6,
};

function customerStatusRank(code: string): number | null {
  const rank = CUSTOMER_STATUS_RANK[code.trim().toUpperCase()];
  return typeof rank === "number" ? rank : null;
}

function transitionKeyTargetRank(key: string): number | null {
  const target = key.includes("->") ? key.slice(key.lastIndexOf("->") + 2) : key;
  return customerStatusRank(target);
}

function notifiedStatusKeysOf(order: any): string[] {
  const stored = order?.[CUSTOMER_STATUS_NOTIFIED_KEYS_FIELD];
  if (!Array.isArray(stored)) return [];
  return stored.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/**
 * `fresh` is read from committed state NOW, so it is at least as new as the
 * event's `after` snapshot. A non-matching current status (or a terminal live
 * state for a non-terminal push) means this event is stale.
 */
function customerStatusPushSuperseded(
  freshOrder: any,
  targetStatusCode: string,
  afterIsTerminal: boolean
): boolean {
  if (!freshOrder || typeof freshOrder !== "object") return false;
  if (isTerminalOrder(freshOrder) && !afterIsTerminal) return true;
  const freshCode = orderStatusCodeOf(freshOrder);
  return freshCode !== "" && freshCode !== targetStatusCode;
}

/**
 * Atomic per-transition claim for the generic customer status push. The key
 * ledger dedupes non-consecutive replays (`A->B`, then `B->C`, then `A->B`),
 * while the legacy string marker is still written and never regresses to an
 * older-ranked target. Fresh order status is re-checked inside the transaction
 * so a cancel committed after the initial read blocks the stale send.
 */
async function claimCustomerStatusPush(
  orderId: string,
  notifiedKey: string,
  targetStatusCode: string,
  afterIsTerminal: boolean
): Promise<boolean> {
  const firestore: any = db as any;
  const ref: any = db.collection("orders").doc(orderId);
  if (typeof firestore?.runTransaction !== "function") {
    try {
      if (typeof ref?.get === "function") {
        const snap = await ref.get();
        const data = snap?.exists === false ? null : snap?.data?.() || null;
        if (customerStatusPushSuperseded(data, targetStatusCode, afterIsTerminal)) return false;
        if (
          data &&
          (data.customerStatusNotifiedKey === notifiedKey ||
            notifiedStatusKeysOf(data).includes(notifiedKey))
        ) {
          return false;
        }
        if (typeof ref?.set === "function") {
          const keys = notifiedStatusKeysOf(data).filter((k) => k !== notifiedKey);
          keys.push(notifiedKey);
          await ref.set(
            {
              customerStatusNotifiedKey: notifiedKey,
              customerStatusNotifiedAtMs: Date.now(),
              [CUSTOMER_STATUS_NOTIFIED_KEYS_FIELD]: keys.slice(-CUSTOMER_STATUS_MAX_KEYS),
            },
            { merge: true }
          );
        }
      }
    } catch {
      // Best-effort fallback when transactions are unavailable (legacy fakes).
    }
    return true;
  }

  try {
    return await firestore.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const data = snap?.exists === false ? null : snap?.data?.() || null;
      if (customerStatusPushSuperseded(data, targetStatusCode, afterIsTerminal)) return false;
      const existingKeys = notifiedStatusKeysOf(data);
      if (data && (data.customerStatusNotifiedKey === notifiedKey || existingKeys.includes(notifiedKey))) {
        return false;
      }
      const nextKeys = [...existingKeys.filter((k) => k !== notifiedKey), notifiedKey].slice(
        -CUSTOMER_STATUS_MAX_KEYS
      );
      const existingMarker = typeof data?.customerStatusNotifiedKey === "string"
        ? data.customerStatusNotifiedKey
        : "";
      const existingRank = transitionKeyTargetRank(existingMarker);
      const nextRank = customerStatusRank(targetStatusCode);
      const advanceMarker =
        !existingMarker ||
        (nextRank !== null && (existingRank === null || nextRank >= existingRank));
      const payload: Record<string, any> = {
        [CUSTOMER_STATUS_NOTIFIED_KEYS_FIELD]: nextKeys,
      };
      if (advanceMarker) {
        payload.customerStatusNotifiedKey = notifiedKey;
        payload.customerStatusNotifiedAtMs = Date.now();
      }
      tx.set(ref, payload, { merge: true });
      return true;
    });
  } catch {
    // Fail open on transaction faults: a transient read/tx error must not
    // silently drop a genuine customer update.
    return true;
  }
}

/**
 * Processed-only refund paise for customer cancellation copy. Unlike
 * `refundedPaiseOf` (which includes PENDING gateway reservations because the
 * money-cap reservation logic needs them), only `settlementProcessedRefunds`
 * proves money actually moved. Pending reservations never justify telling the
 * customer a refund "has already been processed".
 */
function processedRefundedPaiseOf(order: any): number {
  const map = order?.settlementProcessedRefunds;
  if (!map || typeof map !== "object" || Array.isArray(map)) return 0;
  return Object.values(map).reduce<number>((sum, v) => {
    const n = typeof v === "number" ? v : NaN;
    return sum + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
}

/**
 * Order status-change side effects, in order:
 *   1. customer status notification (unchanged),
 *   2. CASH-KOT push for a staff-accepted cash / pay-at-store order.
 *
 * The KOT push runs LAST, in its own try/catch: a POS rejection or the 15s
 * POS timeout can never block the customer notification nor fail/reject the
 * trigger (a rejected Firestore trigger is retried, replaying every effect).
 *
 * Exported so the transition gate can be exercised without a trigger harness.
 */
export async function handleOrderStatusChanged(
  orderId: string,
  before: any,
  after: any
): Promise<void> {
  const beforeStatusCode =
    typeof before.status === "object" ? before.status?.code : before.status;
  const afterStatusCode =
    typeof after.status === "object" ? after.status?.code : after.status;

  const isCancelled =
    String(afterStatusCode || "").trim().toUpperCase() === "CANCELLED" ||
    String(afterStatusCode || "").trim().toUpperCase() === "CANCELED";

  // A write this module itself made (obligation marker / alert claim) must
  // never re-enter the reconcile below — that is the loop that produced
  // unbounded timestamp writes. Genuine CANCELLED→CANCELLED updates (a capture
  // landing after the cancel, a refund settling) are NOT self-writes and DO
  // reconcile; only notifications stay behind the status-delta gate.
  if (isCancelled && isRefundObligationSelfWrite(before, after)) {
    return;
  }

  // Cancelled-order refund obligation: a server-confirmed Razorpay capture on
  // a cancelled order owes a refund REVIEW, never an automatic refund. This
  // runs BEFORE the status-delta gate so a capture that lands after the
  // cancellation, and the retry after a failed queue write, both reconcile on
  // the next genuine order update. It also runs before the customer push so
  // that copy can honestly say the refund is awaiting review.
  //
  // Bounded retry, honestly: the retry trigger is a LATER GENUINE UPDATE of
  // the order. There is no self-scheduled retry and no timer here — if the
  // order is never touched again, the queue-failure snapshot is the operator
  // path (documented residual, not a promise).
  let refundReview: {
    created: boolean;
    amountPaise?: number;
    pendingRefundId?: string;
    refundedPaise?: number;
  } = { created: false };
  if (isCancelled) {
    try {
      const outcome = await ensureCancelledPaidRefundObligation({
        orderId,
        after,
        reason: after.cancellationReason || "ORDER_CANCELLED_AFTER_PAYMENT",
      });
      refundReview = {
        created: outcome.created,
        amountPaise: outcome.reviewAmountPaise ?? outcome.amountPaise,
        pendingRefundId: outcome.pendingRefundId,
        refundedPaise: processedRefundedPaiseOf(after),
      };
    } catch (err: any) {
      // The helper is total (it reports queue_failed); this is belt-and-braces
      // so a refund-obligation fault can never fail/replay the whole trigger.
      console.error(
        `[onOrderStatusChangedTrigger] Refund obligation failed for ${orderId}:`,
        err?.message || err
      );
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Cancelled PAID order ${orderId} refund obligation threw — refund is owed and must be queued manually`,
        orderId,
        errorStack: err?.stack,
      }).catch(() => undefined);
    }

    // Claim on the REFUND ROW, not the immutable event. Acknowledged delivery
    // dedupes ordinary replay; bounded retries after an ambiguous send or failed
    // settlement can still duplicate the alert. No exactly-once guarantee.
    //
    // W8-R5-F1: the ticket topic is `branch_${branchId}_tickets`. A store id
    // here addressed a topic nobody subscribes to: FCM reported success, the
    // claim was settled, and staff were never paged. Resolve the branch (never
    // the store id) and leave the row unclaimed when it cannot be resolved, so
    // a later genuine update retries instead of the alert dying silently.
    const branchId = refundReview.pendingRefundId
      ? await notificationBranchId(after, orderId, "refund review alert")
      : null;
    if (refundReview.pendingRefundId && branchId) {
      const claim = await claimRefundReviewAlert({ refundId: refundReview.pendingRefundId });
      if (!claim.claimed && claim.reason === "transient") {
        // A datastore fault is not 'nothing to page': the review row may exist
        // and staff were NOT alerted. Never settle/mark delivered, and make the
        // missed page operator-visible; the next genuine order update retries.
        const firestoreCode = claim.firestoreCode ?? "unknown";
        console.error(
          `[onOrderStatusChangedTrigger] Refund review alert claim fault for ${orderId} (code ${firestoreCode}) — staff not paged`
        );
        await captureErrorSnapshot({
          source: "notifications",
          severity: "high",
          message: `Refund review alert for order ${orderId} was not paged: claim faulted (code ${firestoreCode}) — refund row may exist; retry on the next genuine order update`,
          orderId,
          branchId,
          context: { firestoreCode },
        }).catch(() => undefined);
      }
      if (claim.claimed && claim.token) {
        let delivered = false;
        let failure = "";
        try {
          delivered = await sendFcmMessage(
            buildRefundReviewAlertMessage(branchId, {
              orderId,
              orderNumber:
                after.shortCode || after.orderNumber || orderId.substring(0, 6).toUpperCase(),
              // The ROW's amount at claim time is authoritative — the event
              // snapshot can be stale after a partial refund re-cut the row.
              amountPaise: claim.amountPaise ?? refundReview.amountPaise ?? 0,
            }),
            { purpose: "operational", actor: TRUSTED_SERVER_ACTOR, critical: false }
          );
          if (!delivered) failure = "transport returned false";
        } catch (err: any) {
          failure = err?.message || String(err);
        }
        await settleRefundReviewAlert({
          refundId: refundReview.pendingRefundId,
          token: claim.token,
          delivered,
          error: failure,
        });
        if (!delivered) {
          // Observable, not silent: the queue row is durable and the claim is
          // released for a later retry.
          await captureErrorSnapshot({
            source: "notifications",
            severity: "medium",
            message: `Refund review alert for order ${orderId} was not delivered — refund queue row exists, staff may be unaware`,
            orderId,
            branchId,
          }).catch(() => undefined);
        }
      }
    }
  }

  // A2 #1 (preprod audit cycle 11): the CAPTURE is the admission event for an
  // online order. Before it, the document is a pre-payment draft and nobody was
  // told about it (the creation trigger is gated on the same predicate); the
  // moment the server marker lands, the kitchen is chimed and the customer gets
  // the admission confirmation - exactly once, through the same claim receipt.
  // Evaluated BEFORE the status-delta return: a capture that does not change
  // the status CODE (near-terminal or correction-only) still admits the order.
  // The generic status push below is skipped for this ONE transition so a
  // captured order is not confirmed twice.
  const admitsNow = !kitchenAdmitted(before) && kitchenAdmitted(after);
  if (admitsNow) {
    await announceAdmittedOrder(orderId, after, "capture");
    return;
  }

  // Strict state-delta check: notifications only fire on a real transition.
  if (beforeStatusCode === afterStatusCode) {
    return;
  }

  console.log(
    `[onOrderStatusChangedTrigger] Order ${orderId} status changed: ${beforeStatusCode} -> ${afterStatusCode}`
  );

  const customerId = after.customerId || after.userId || after.customer?.id;

  // Exactly-once claim for the GENERIC status push: Firestore delivers
  // events at-least-once, and a redelivered OLDER transition can arrive after
  // a newer one completed. Compare against the FRESH committed status and
  // atomically record every claimed transition key before sending.
  const targetStatusCode = String(afterStatusCode || "").trim().toUpperCase();
  const beforeCodeNormalized = String(beforeStatusCode || "").trim().toUpperCase();
  const afterIsTerminal = isTerminalOrder({ status: after?.status });
  const notifiedKey = `${beforeCodeNormalized}->${targetStatusCode}`;
  let alreadyNotified = false;
  if (typeof db.collection === "function") {
    try {
      const fresh = await db.collection("orders").doc(orderId).get();
      const freshData =
        fresh?.exists === false
          ? null
          : ((fresh?.data?.() as Record<string, any> | undefined) ?? null);
      alreadyNotified =
        customerStatusPushSuperseded(freshData, targetStatusCode, afterIsTerminal) ||
        (!!freshData &&
          (freshData.customerStatusNotifiedKey === notifiedKey ||
            notifiedStatusKeysOf(freshData).includes(notifiedKey)));
    } catch {
      // Fail open: an unreadable marker must not withhold a real update.
    }
  }

  if (isNotifiableCustomer(customerId) && !alreadyNotified) {
    try {
      // Fetch customer FCM tokens if Firestore db is available
      if (typeof db.collection === "function") {
        const userDoc = await db.collection("users").doc(customerId).get();
        const userData = userDoc.data();
        const fcmTokens: string[] = userData?.fcmTokens || [];

        // Claim AFTER the user-doc read and BEFORE any send: this transaction
        // re-reads orders/{orderId}, so a cancel committed while we awaited
        // userDoc (or a concurrent same-key invocation) suppresses this send.
        const claimed = await claimCustomerStatusPush(
          orderId,
          notifiedKey,
          targetStatusCode,
          afterIsTerminal
        );
        if (!claimed) return;

        const sampleToken = fcmTokens[0] || "";
        const badge = await nextCustomerBadge(customerId);
        const updateMessage = buildCustomerOrderUpdateMessage(
          sampleToken,
          {
            id: orderId,
            orderNumber:
              after.shortCode || after.orderNumber || orderId.substring(0, 6).toUpperCase(),
            // Tap scoping: the customer app opens this order in its own branch.
            branchId: after.branchId || undefined,
            fulfillmentType: after.fulfillment || after.fulfillmentType || "delivery",
            storeName: after.store?.name || "Burgonomics",
            etaMinutes: after.etaMinutes || after.deliveryPartner?.etaMinutes,
            deliveryPartnerName: after.deliveryPartner?.name,
            allVeg: after.allVeg === true ? true : undefined,
            refundInitiated:
              after.refundStatus === "refunded" || after.refundStatus === "INITIATED"
                ? true
                : undefined,
            paymentMethod: after.payment?.method,
            // Copy honesty for cancels: a captured payment is "money recorded",
            // never "no money charged"; a queued row means the refund awaits
            // review (it is NOT initiated — nothing moved yet).
            paymentCaptured: hasServerPaymentChannel(after) && String(afterStatusCode || "").toUpperCase() === "CANCELLED",
            refundAwaitingReview: refundReview.pendingRefundId !== undefined,
            // Truthful partial copy: money already returned is never described
            // as "nothing refunded yet".
            partiallyRefundedPaise: refundReview.refundedPaise || undefined,
          },
          afterStatusCode,
          badge
        );

        // Inbox persistence happens before FCM inside the shared sender, so a
        // customer with no registered token still receives the update in-app.
        await sendMulticastFcm(
          fcmTokens,
          {
            notification: updateMessage.notification,
            data: updateMessage.data,
            android: updateMessage.android,
            apns: updateMessage.apns,
            ...(updateMessage.webpush ? { webpush: updateMessage.webpush } : {}),
          },
          customerId,
          { purpose: "orderUpdates", actor: TRUSTED_SERVER_ACTOR, critical: true }
        );
        // Receipt was claimed atomically BEFORE the send (including the legacy
        // `customerStatusNotifiedKey` string marker), so no post-send write can
        // regress a newer marker.
      }
    } catch (err: any) {
      // Never interpolate raw customerId into log text (PII boundary).
      console.error("[onOrderStatusChangedTrigger] Error sending status push:", err?.message || err);
      await captureErrorSnapshot({
        source: "notifications",
        severity: "medium",
        message: `status push failed for order ${orderId}`,
        orderId,
        customerId,
        errorStack: err?.stack,
      });
    }
  }

  // CASH-KOT: the first staff departure from PLACED (the "Accept KOT (Start
  // Prep)" bump, or a direct move to READY) is the gate for cash /
  // pay-at-store orders (never creation — `payment.method` is client-written,
  // so a creation push could print an unpaid ticket on demand). Cancelled and
  // terminal transitions send nothing. Same idempotent
  // push as the capture webhook/retry worker, so a redelivered update event
  // finds the dedupe marker and does not ring the kitchen twice.
  try {
    const pushed = await pushKotForCashOrderOnAccept(orderId, before, after);
    if (pushed === false) {
      // The accept transaction durably queued `pending_retry` when this
      // transition applies; a `false` here (busy/parked/terminal) must not
      // be mislogged as queued. Read the fresh state and say which it is.
      const freshStatus = (await freshPetpoojaStatus(orderId)) || after.petpoojaStatus || null;
      console.warn(
        freshStatus === "pending_retry"
          ? `[onOrderStatusChangedTrigger] Cash-order KOT for ${orderId} deferred by this attempt — durably queued pending_retry, retry worker owns the POS sync`
          : freshStatus === "processing"
            ? `[onOrderStatusChangedTrigger] Cash-order KOT for ${orderId} deferred by this attempt — a push is already in flight (processing), that sender owns the POS sync`
            : `[onOrderStatusChangedTrigger] Cash-order KOT for ${orderId} was not confirmed by this attempt and is not queued pending_retry (petpoojaStatus: ${freshStatus || "none"})`
      );
    }
  } catch (err: any) {
    if (err instanceof PetpoojaDisabledError) {
      console.warn(
        `[onOrderStatusChangedTrigger] Cash-order KOT deferred for ${orderId} — POS bridge disabled (${
          after.petpoojaStatus === "pending_retry"
            ? "accept transaction queued pending_retry; retry worker resumes when re-enabled"
            : "no pending_retry stamp on the accept snapshot"
        })`
      );
    } else if (err?.code === "PETPOOJA_CLAIM_UNAVAILABLE") {
      console.warn(
        `[onOrderStatusChangedTrigger] Cash-order KOT claim unavailable for ${orderId} — ${
          err?.queuedForRetry === true
            ? "durably queued pending_retry, retry worker owns the POS sync"
            : "NOT queued by this attempt — no queue stamp written"
        }:`,
        err?.message || err
      );
    } else {
      console.warn(
        `[onOrderStatusChangedTrigger] Cash-order KOT push failed for ${orderId}:`,
        err?.message || err
      );
    }
  }
}

export interface StaleAdmissionSweepResult {
  /** Stale receipts examined this tick. */
  scanned: number;
  /** Receipts whose notice was actually re-delivered this tick. */
  resent: number;
  /** Receipts closed without a re-send (inbox already covers them). */
  recovered: number;
  /** Receipts that could not be delivered or closed this tick. */
  failed: number;
  /** Receipts parked after exhausting their retry budget. */
  parked: number;
}

/** Result of the pre-retry inbox check for a customer confirmation. */
export type CustomerInboxNoticeEvidence = "found" | "missing" | "unknown";

/**
 * Tri-state evidence for the customer confirmation inbox row.
 *
 * A read fault is NOT proof the row exists and NOT proof it is absent: the
 * old boolean returned `true` on failure, which callers treated as "already
 * persisted" and stamped the admission receipt sent — silently losing the
 * confirmation forever when the lookup was the only thing broken. `unknown`
 * lets each caller keep the lease intact for the sweep instead.
 */
async function customerInboxHasNotice(
  customerId: string,
  orderId: string
): Promise<CustomerInboxNoticeEvidence> {
  try {
    const snap = await db
      .collection("users")
      .doc(customerId)
      .collection("notifications")
      .where("targetId", "==", orderId)
      .where("purpose", "==", "orderUpdates")
      .limit(1)
      .get();
    return (snap?.docs?.length ?? 0) > 0 ? "found" : "missing";
  } catch (err: any) {
    // Unreadable evidence is not proof of presence OR absence: leave the lease
    // as-is so the stale-lease sweep can retry once the store is readable.
    console.warn(
      `[Admission Sweep] inbox evidence lookup failed for order ${orderId}:`,
      err?.message || err
    );
    return "unknown";
  }
}

/**
 * Crash-lane repair (audit: claim-then-die is an invisible, permanent miss).
 *
 * A process death between the claim and the send leaves a receipt past its
 * lease with no send marker. This sweep:
 *   - re-claims the lease ATOMICALLY, so exactly one worker may re-send;
 *   - for a customer confirmation, refuses to re-send when the inbox row is
 *     already there (the row is written BEFORE FCM, so its presence proves the
 *     send was at least attempted — no duplicate inbox row, no second push);
 *   - otherwise re-delivers ONCE and stamps the sent marker;
 *   - leaves an operator-visible snapshot on the first retry, a high-severity
 *     one when the retry fails, and parks the receipt after the retry budget.
 *
 * Never throws: a sweep fault must not kill the scheduler lock.
 */
export async function sweepStaleAdmissionReceipts(
  options: { now?: number; limit?: number } = {}
): Promise<StaleAdmissionSweepResult> {
  const now = options.now ?? Date.now();
  const limit = options.limit ?? 25;
  const result: StaleAdmissionSweepResult = {
    scanned: 0,
    resent: 0,
    recovered: 0,
    failed: 0,
    parked: 0,
  };
  if (!db || typeof db.collection !== "function") return result;

  let docs: any[] = [];
  try {
    const snap = await db
      .collection(ADMISSION_RECEIPTS)
      .where("leaseUntilMs", "<", now)
      .limit(limit)
      .get();
    docs = snap?.docs ?? [];
  } catch (err: any) {
    console.warn("[Admission Sweep] receipt query failed:", err?.message || err);
    return result;
  }

  for (const doc of docs) {
    result.scanned++;
    const receiptKey = String(doc?.id ?? "");
    const data = typeof doc?.data === "function" ? doc.data() ?? {} : {};
    if (data.sentAtMs || data.deadAtMs) continue;

    const parsed = parseAdmissionReceiptId(receiptKey);
    if (!parsed) continue;
    const { orderId, kind } = parsed;

    try {
      const renewal = await renewStaleAdmissionLease(orderId, kind, now);
      if (renewal === "already_sent") {
        result.recovered++;
        continue;
      }
      if (renewal === "dead") {
        result.parked++;
        await captureErrorSnapshot(
          {
            source: "notifications",
            severity: "high",
            message: `${kind} admission receipt for order ${orderId} was never sent and has exhausted its lease retries — operator must re-push by hand`,
            orderId,
            context: { receiptId: receiptKey, kind },
          },
          { snapshotId: `admission_dead_${receiptKey}` }
        ).catch(() => undefined);
        continue;
      }
      // Lost the renewal race, still leased, or the receipt vanished.
      if (renewal !== "renewed") continue;

      // Visible from the first retry, one row per receipt (deterministic id).
      await captureErrorSnapshot(
        {
          source: "notifications",
          severity: "medium",
          message: `${kind} admission receipt for order ${orderId} was claimed but never marked sent — lease expired, retrying once`,
          orderId,
          context: { receiptId: receiptKey, kind, attempts: data.attempts ?? 0 },
        },
        { snapshotId: `admission_stale_${receiptKey}` }
      ).catch(() => undefined);

      const orderSnap = await db.collection("orders").doc(orderId).get();
      if (!orderSnap?.exists) {
        result.failed++;
        await captureErrorSnapshot(
          {
            source: "notifications",
            severity: "high",
            message: `${kind} admission receipt for order ${orderId} has no order document — cannot re-send, manual review required`,
            orderId,
            context: { receiptId: receiptKey, kind },
          },
          { snapshotId: `admission_no_order_${receiptKey}` }
        ).catch(() => undefined);
        continue;
      }
      const order = typeof orderSnap.data === "function" ? orderSnap.data() ?? {} : {};

      // W8-R5-F1: `branch_${storeId}_orders` is a topic no device subscribes to
      // (FCM still reports success), so the store-id fallback used to burn the
      // one retry on a chime nobody heard. The kitchen lane resolves the real
      // branch through the shared mapping and fails loudly when it cannot.
      if (kind === "kitchen_kot") {
        // A retried admission receipt must never chime for an order that can
        // no longer be cooked (the POS retry path retires terminal orders for
        // the same reason).
        if (isTerminalOrder(order)) {
          // Close the receipt instead of leaving it leased: a bare continue
          // re-renews it every sweep until it parks with a false "re-push by
          // hand" page for an order that can no longer be cooked.
          await markAdmissionNoticeSent(orderId, kind, {
            deliveredVia: "terminal_order",
          });
          result.recovered++;
          continue;
        }
        const branchId = await notificationBranchId(
          order,
          orderId,
          "kitchen KOT lease retry"
        );
        if (!branchId) {
          result.failed++;
          continue;
        }
        const delivered = await deliverKitchenKot(orderId, order, branchId);
        if (delivered) {
          await markAdmissionNoticeSent(orderId, kind, { deliveredVia: "lease_retry" });
          result.resent++;
        } else {
          result.failed++;
        }
        continue;
      }

      // Same admission re-check as the kitchen lane: a confirmation receipt
      // must never re-send for an order that has since gone terminal.
      if (isTerminalOrder(order)) {
        await markAdmissionNoticeSent(orderId, kind, {
          deliveredVia: "terminal_order",
        });
        result.recovered++;
        continue;
      }

      const customerId =
        data.customerId || order.customerId || order.userId || order.customer?.id;
      if (!isNotifiableCustomer(customerId)) {
        await markAdmissionNoticeSent(orderId, kind, {
          deliveredVia: "unnotifiable_customer",
        });
        result.recovered++;
        continue;
      }
      const inboxEvidence = await customerInboxHasNotice(customerId, orderId);
      if (inboxEvidence === "found") {
        await markAdmissionNoticeSent(orderId, kind, { recoveredFromInbox: true });
        result.recovered++;
        continue;
      }
      if (inboxEvidence === "unknown") {
        // Unreadable inbox evidence proves neither presence nor absence.
        // Withhold the re-send AND do not stamp sent: the lease renewed above
        // stays in place so the next sweep can retry once the store recovers.
        result.failed++;
        continue;
      }

      const statusCode = String(
        typeof order.status === "object" ? order.status?.code : order.status
      ).toUpperCase();
      // Deep-link scoping only: a confirmation does not depend on a branch, so
      // an unresolved store must not withhold it. The store id is still never
      // passed as a branch.
      const claimedScope =
        typeof order.branchId === "string" && order.branchId ? order.branchId : "";
      const branchScope =
        claimedScope ||
        (typeof order.store?.id === "string" && order.store.id
          ? (await resolveStoreBranchId(order.store.id)) ?? undefined
          : undefined);
      const outcome = await deliverCustomerConfirmation(
        orderId,
        order,
        customerId,
        statusCode,
        branchScope
      );
      if (outcome.delivered) {
        await markAdmissionNoticeSent(orderId, kind, { deliveredVia: "lease_retry" });
        result.resent++;
      } else if (outcome.inboxPersisted) {
        await markAdmissionNoticeSent(orderId, kind, { deliveredVia: "inbox_only" });
        result.recovered++;
      } else {
        result.failed++;
      }
    } catch (err: any) {
      result.failed++;
      console.warn(
        `[Admission Sweep] receipt ${receiptKey} retry failed:`,
        err?.message || err
      );
      await captureErrorSnapshot(
        {
          source: "notifications",
          severity: "high",
          message: `stale admission receipt ${receiptKey} could not be retried — customer/kitchen may still be silent`,
          orderId,
          context: { receiptId: receiptKey, kind },
          errorStack: err?.stack,
        },
        { snapshotId: `admission_retry_error_${receiptKey}` }
      ).catch(() => undefined);
    }
  }

  return result;
}

/**
 * Delivery-mirror transitions are ordered (rider_assigned -> at_pickup). The
 * legacy single-string `orderNotificationMirror` marker only remembered the
 * LATEST transition, so an out-of-order/redelivered older event re-sent its
 * push and regressed the marker. Dedupe now lives in a bounded per-transition
 * key set on the order; the legacy string marker is migrated compatibly (it
 * is treated as delivered, and a legacy "at_pickup" also covers the earlier
 * rider_assigned stage because the stages are strictly ordered).
 */
const ORDER_MIRROR_KEYS_FIELD = "orderNotificationMirrorKeys";
const ORDER_MIRROR_CLAIM_FIELD = "orderNotificationMirrorClaim";
const ORDER_MIRROR_CLAIM_TTL_MS = 5 * 60_000;
const ORDER_MIRROR_MAX_KEYS = 16;
const ORDER_MIRROR_RANK: Record<string, number> = {
  rider_assigned: 1,
  at_pickup: 2,
};

function mirrorRank(key: string): number {
  return ORDER_MIRROR_RANK[key] ?? -1;
}

function deliveredMirrorKeysOf(order: any): Set<string> {
  const keys = new Set<string>();
  const stored = order?.[ORDER_MIRROR_KEYS_FIELD];
  if (Array.isArray(stored)) {
    for (const entry of stored) {
      if (typeof entry === "string" && entry) keys.add(entry.trim().toLowerCase());
    }
  } else if (stored && typeof stored === "object") {
    // Tolerate a map-shaped marker if any writer/test stored one.
    for (const [key, value] of Object.entries(stored)) {
      if (key && value !== false && value != null) keys.add(key.trim().toLowerCase());
    }
  }
  const legacy = String(order?.orderNotificationMirror ?? "").trim().toLowerCase();
  if (legacy) {
    keys.add(legacy);
    // Migration: the old single string only recorded the latest transition.
    // Since rider_assigned precedes at_pickup, a legacy at_pickup marker means
    // the older rider update was already superseded and must not re-fire.
    if (legacy === "at_pickup") keys.add("rider_assigned");
  }
  return keys;
}

function nextMirrorMarker(currentMarker: string, delivered: Set<string>, latest: string): string {
  let marker = currentMarker || "";
  for (const key of delivered) {
    if (!marker || mirrorRank(key) > mirrorRank(marker)) marker = key;
  }
  if (!marker || mirrorRank(latest) >= mirrorRank(marker)) marker = latest;
  return marker;
}

/**
 * Atomic per-transition claim for the delivery-mirror push. Two Eventarc
 * invocations can both read a not-yet-marked order before either send; the
 * transaction lets exactly one claim the transition. A claim left by a crashed
 * invocation expires (the transition is then retryable). Environments without
 * `runTransaction` fall back to the legacy best-effort path.
 */
async function claimDeliveryMirrorPush(
  orderId: string,
  transitionKey: string,
): Promise<{ claimed: boolean }> {
  const firestore: any = db as any;
  if (typeof firestore?.runTransaction !== "function") return { claimed: true };
  const ref = db.collection("orders").doc(orderId);
  try {
    return await firestore.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const data = snap?.data?.() || {};
      // A cancel/delivered commit between the pre-check and this transaction
      // must block the rider push and must NOT write a claim marker.
      if (snap?.exists !== false && isTerminalOrder(data)) {
        return { claimed: false };
      }
      if (deliveredMirrorKeysOf(data).has(transitionKey)) {
        return { claimed: false };
      }
      const claim = data?.[ORDER_MIRROR_CLAIM_FIELD];
      const claimAt = typeof claim?.atMs === "number" ? claim.atMs : null;
      if (
        claim?.key === transitionKey &&
        claimAt !== null &&
        Date.now() - claimAt < ORDER_MIRROR_CLAIM_TTL_MS
      ) {
        return { claimed: false };
      }
      tx.set(
        ref,
        { [ORDER_MIRROR_CLAIM_FIELD]: { key: transitionKey, atMs: Date.now() } },
        { merge: true },
      );
      return { claimed: true };
    });
  } catch {
    // A transaction failure must not drop the customer update; the legacy
    // marker check still prevents the common sequential duplicate.
    return { claimed: true };
  }
}

async function clearDeliveryMirrorClaim(orderId: string): Promise<void> {
  try {
    await db.collection("orders").doc(orderId).set(
      { [ORDER_MIRROR_CLAIM_FIELD]: FieldValue.delete() },
      { merge: true },
    );
  } catch {
    // Best effort; an uncleared claim expires after the TTL.
  }
}

/**
 * A8-8 (preprod audit c11) — customer copy for DELIVERY-MIRROR transitions.
 *
 * `handleOrderStatusChanged` returns unless `status.code` changed, which is
 * correct for kitchen copy but silenced the two updates a waiting customer
 * actually watches: the rider being allocated (`delivery.status:
 * "rider_assigned"`, written by Porter `DRIVER_ALLOCATED`, Shadowfax `ALLOTTED`
 * and the webhook `courier_assigned` arm) and the rider reaching the store
 * (`delivery.status: "at_pickup"`, written by `ARRIVED_AT_PICKUP` and by the
 * Shadowfax `ARRIVED` callback). None of those changes `status.code`.
 *
 * Scope is deliberately narrow:
 *   - fires ONLY on a real mirror transition, never on a GPS-only patch;
 *   - never on a terminal/cancelled order (that copy belongs to the status path);
 *   - never when `status.code` ALSO changed, so one update can never produce two
 *     pushes (the status trigger already owns that event);
 *   - deduped per transition through `orderNotificationMirror` on the order, so
 *     a redelivered Firestore event cannot ring the customer twice.
 *
 * Neverthrows to its caller: it runs beside the status trigger and a notification
 * fault must not reject (and therefore replay) the whole update event.
 */
export async function handleOrderDeliveryMirrorChange(
  orderId: string,
  before: any,
  after: any
): Promise<void> {
  const beforeCode = typeof before?.status === "object" ? before.status?.code : before?.status;
  const afterCode = typeof after?.status === "object" ? after.status?.code : after?.status;
  // A status-code change is the status trigger's event: stay out of it.
  if (beforeCode !== afterCode) return;

  if (isTerminalOrder(after)) return;
  const deliveryStatus = String(after?.deliveryStatus ?? "").toLowerCase();
  if (deliveryStatus === "delivered" || deliveryStatus === "cancelled") return;

  const beforeMirror = String(before?.delivery?.status ?? "").toLowerCase();
  const afterMirror = String(after?.delivery?.status ?? "").toLowerCase();
  if (beforeMirror === afterMirror) return;

  // Only the two "where is my rider" transitions get their own copy.
  const kind =
    afterMirror === "rider_assigned"
      ? ("ORDER_RIDER_ASSIGNED" as const)
      : afterMirror === "at_pickup"
        ? ("ORDER_RIDER_AT_STORE" as const)
        : null;
  if (!kind) return;

  // Dedupe: one push per transition, recorded on the order as a set of
  // delivered keys (never just the latest string). Read the CURRENT document
  // because a redelivered event carries a stale `after` snapshot from before
  // the first send. Fall back to the event payload on a read fault.
  let currentOrder: any = null;
  try {
    const current = await db.collection("orders").doc(orderId).get();
    if (current?.exists !== false && typeof current?.data === "function") {
      currentOrder = current.data() ?? null;
    }
  } catch {
    // Read fault falls through to the event payload; a duplicate copy is
    // better than a silent miss, but already-recorded transitions stay skippable
    // whenever the payload itself carries the keys.
  }
  if (!currentOrder) currentOrder = after;
  // The event's `after` may predate a cancel/terminal commit; honour the live doc.
  if (isTerminalOrder(currentOrder)) return;
  const deliveredKeys = deliveredMirrorKeysOf(currentOrder);
  for (const key of deliveredMirrorKeysOf(after)) deliveredKeys.add(key);
  const currentMarker = String(currentOrder?.orderNotificationMirror ?? "").trim().toLowerCase();
  // Already sent, or superseded by a later transition that already fired:
  // an out-of-order older event must neither re-send nor regress the marker.
  if (deliveredKeys.has(afterMirror)) return;
  if (mirrorRank(afterMirror) >= 0 && mirrorRank(currentMarker) > mirrorRank(afterMirror)) return;

  const customerId = after?.customerId || after?.userId || after?.customer?.id;
  // Same gate as every other customer send in this module: the walk-in/guest
  // sentinel names no account, so it must never reach the transport or inbox.
  if (!isNotifiableCustomer(customerId)) return;
  const orderNumber =
    after?.shortCode || after?.orderNumber || String(orderId).substring(0, 6).toUpperCase();

  const title = kind === "ORDER_RIDER_ASSIGNED" ? "Rider assigned" : "Rider at the store";
  // PII boundary: no rider name/phone in the tray body. The partner app fetches
  // detail from `data`; the lock screen stays generic.
  const body =
    kind === "ORDER_RIDER_ASSIGNED"
      ? `A delivery partner has been assigned to order #${orderNumber}. Track it in the app.`
      : `Your delivery partner has reached the store for order #${orderNumber}. It will be on its way shortly.`;

  // Atomically claim this transition before any send. A concurrent Eventarc
  // invocation either loses here or observes the delivered marker.
  const claim = await claimDeliveryMirrorPush(orderId, afterMirror);
  if (!claim.claimed) return;

  try {
    const userDoc = await db.collection("users").doc(customerId).get();
    const fcmTokens: string[] = userDoc?.data?.()?.fcmTokens || [];
    // Final cheap read after the user-doc await (and covering environments
    // whose transaction fallback is best-effort): a cancel that landed after
    // the claim must still suppress the rider push.
    try {
      const latest = await db.collection("orders").doc(orderId).get();
      if (
        latest?.exists !== false &&
        typeof latest?.data === "function" &&
        isTerminalOrder(latest.data())
      ) {
        await clearDeliveryMirrorClaim(orderId);
        return;
      }
    } catch {
      // The in-transaction terminal check already guarded the claim.
    }
    const customer = { id: orderId, orderNumber, fulfillmentType: after?.fulfillment || "delivery" };
    const badge = await nextCustomerBadge(customerId);
    const message = buildCustomerOrderUpdateMessage(
      fcmTokens[0] || "",
      customer,
      "OUT_FOR_DELIVERY",
      badge
    );
    const safeBody = truncatePushText(body);
    // Build APNs/webpush parity from the mirror copy itself so webpush shows
    // "Rider assigned" / "Rider at the store" rather than "Out for Delivery!".
    const parity = buildParityExtras(title, safeBody, { badge });
    // The shared sender persists the inbox row BEFORE FCM, so a customer with no
    // registered token still sees the update in-app.
    const result = await sendMulticastFcm(
      fcmTokens,
      {
        notification: { title, body: safeBody },
        data: {
          orderId: String(orderId),
          orderNumber: String(orderNumber),
          status: String(afterMirror.toUpperCase()),
          type: kind,
        },
        android: message.android,
        apns: parity.apns,
        ...(parity.webpush ? { webpush: parity.webpush } : {}),
      },
      customerId,
      { purpose: "orderUpdates", actor: TRUSTED_SERVER_ACTOR, critical: false }
    );
    // Record AFTER a successful send so a failure still allows one retry on
    // the next genuine update, instead of silently dropping the copy forever.
    // A persisted inbox row is proof the customer can read the update (and a
    // re-send would duplicate it), so it also earns the marker; a send that
    // reached zero devices AND wrote no inbox row earns none — leaving the
    // marker unset keeps this transition retryable on a redelivery.
    const delivered =
      (typeof result?.successCount === "number" && result.successCount > 0) ||
      result?.inboxPersisted === true;
    if (!delivered) {
      await captureErrorSnapshot({
        source: "notifications",
        severity: "medium",
        message: `delivery-mirror push delivered zero devices and wrote no inbox row for order ${orderId} (${afterMirror}) - marker left unset for retry`,
        orderId,
        customerId,
      }).catch(() => undefined);
      await clearDeliveryMirrorClaim(orderId);
      return;
    }
    deliveredKeys.add(afterMirror);
    const ref = db.collection("orders").doc(orderId);
    const commitKeys = async (tx: any | null, freshOrder?: any) => {
      const keys = deliveredMirrorKeysOf(freshOrder ?? currentOrder);
      for (const key of deliveredKeys) keys.add(key);
      const bounded = [...keys].slice(-ORDER_MIRROR_MAX_KEYS);
      const marker = nextMirrorMarker(
        String(freshOrder?.orderNotificationMirror ?? currentMarker ?? "").trim().toLowerCase(),
        keys,
        afterMirror,
      );
      const payload = {
        orderNotificationMirror: marker,
        [ORDER_MIRROR_KEYS_FIELD]: bounded,
        [ORDER_MIRROR_CLAIM_FIELD]: FieldValue.delete(),
        orderNotificationMirrorAt: FieldValue.serverTimestamp(),
      };
      if (tx) tx.set(ref, payload, { merge: true });
      else await ref.set(payload, { merge: true });
    };
    const firestore: any = db as any;
    if (typeof firestore.runTransaction === "function") {
      // Re-read inside the transaction so a concurrently committed OTHER
      // transition is merged rather than overwritten from this stale snapshot.
      await firestore.runTransaction(async (tx: any) => {
        const snap = await tx.get(ref);
        await commitKeys(tx, snap?.data?.() || {});
      });
    } else {
      await commitKeys(null);
    }
  } catch (err: any) {
    console.error(
      `[onOrderDeliveryMirrorChange] delivery-mirror push failed for ${orderId}:`,
      err?.message || err
    );
    await captureErrorSnapshot({
      source: "notifications",
      severity: "medium",
      message: `delivery-mirror push failed for order ${orderId} (${afterMirror}) - customer not told the rider update`,
      orderId,
      customerId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    await clearDeliveryMirrorClaim(orderId);
  }
}

/**
 * Trigger: Fires when an existing order document is updated in Firestore.
 * Applies strict state-delta checks to prevent duplicate push loops.
 */
export const onOrderStatusChangedNotificationTrigger = onDocumentUpdated(
  {
    region: REGION,
    document: "orders/{orderId}",
  },
  async (event) => {
    const change = event.data;
    if (!change) return;
    await handleOrderStatusChanged(
      event.params.orderId,
      change.before.data(),
      change.after.data()
    );
    // A8-8: the rider updates that do not change status.code. Additive and
    // self-guarded; a fault here must never replay the status trigger.
    try {
      await handleOrderDeliveryMirrorChange(
        event.params.orderId,
        change.before.data(),
        change.after.data()
      );
    } catch (err: any) {
      console.warn(
        "[onOrderStatusChangedTrigger] delivery-mirror handler failed:",
        err?.message || err
      );
    }
  }
);

/**
 * W9-R5-F3: publish the urgent/escalated ticket alert for ONE ticket.
 *
 * The sender lives in `tickets/urgentPage.ts` so the reminder scheduler can
 * re-send a page that failed here (the durable `urgentAlertPending` marker
 * written by the triggers' catches).
 */

/**
 * Trigger: Fires when a support ticket is CREATED already urgent.
 * The update trigger only catches escalation-to-urgent - without this,
 * born-urgent tickets never alert anyone.
 */
export const onTicketCreatedUrgentTrigger = onDocumentCreated(
  {
    region: REGION,
    // Canonical collection: tickets.service writes support_tickets. The old
    // `tickets/` path NEVER fired — born-urgent tickets alerted nobody.
    document: "support_tickets/{ticketId}",
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const ticket = snap.data();
    const ticketId = event.params.ticketId;
    if (ticket.priority !== "urgent") return;

    try {
      await dispatchUrgentTicketPage("onTicketCreatedUrgentTrigger", ticketId, ticket);
      // A page that lands supersedes any retry marker left by an earlier tick.
      await clearUrgentPagePending(snap.ref);
    } catch (err: any) {
      console.error("[onTicketCreatedUrgentTrigger] Failed:", err?.message || err);
      await captureErrorSnapshot({
        source: "notifications",
        severity: "high",
        message: `urgent-ticket alert failed for ticket ${ticketId} - SLA clock runs silently`,
        errorStack: err?.stack,
      });
      // Durable retry marker: the page was LOST, and the scheduler re-sends it
      // on its next tick until every topic attempt lands. Without this the only
      // recovery was the 60-minute SLA ladder.
      await markUrgentPagePending(snap.ref, "onTicketCreatedUrgentTrigger");
    }
  }
);

/**
 * Trigger: Fires when a support ticket is created or escalated.
 */
export const onTicketEscalatedNotificationTrigger = onDocumentUpdated(
  {
    region: REGION,
    // Canonical collection (see above) — the old path never fired.
    document: "support_tickets/{ticketId}",
  },
  async (event) => {
    const change = event.data;
    if (!change) return;

    const before = change.before.data();
    const after = change.after.data();
    const ticketId = event.params.ticketId;

    if (before.priority !== after.priority && after.priority === "urgent") {
      // P2: same guard as the born-urgent trigger — an escalation alert that
      // throws must not blow up the Firestore trigger (retries + silent SLA
      // clock); it snapshots loudly instead.
      try {
        await dispatchUrgentTicketPage("onTicketEscalatedNotificationTrigger", ticketId, after);
        await clearUrgentPagePending(change.after.ref);
      } catch (err: any) {
        console.error("[onTicketEscalatedNotificationTrigger] Failed:", err?.message || err);
        await captureErrorSnapshot({
          source: "notifications",
          severity: "high",
          message: `escalation alert failed for ticket ${ticketId} - SLA clock runs silently`,
          errorStack: err?.stack,
        });
        await markUrgentPagePending(change.after.ref, "onTicketEscalatedNotificationTrigger");
      }
    }
  }
);
