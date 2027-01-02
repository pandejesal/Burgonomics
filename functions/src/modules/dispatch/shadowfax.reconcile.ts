import { FieldValue } from "firebase-admin/firestore";
import * as crypto from "crypto";
import { config } from "../../config/env";
import { db } from "../../core/firebase";
import { classifyFirestoreError } from "../../core/utils/firestoreErrors";
import { isProviderDispatchError } from "./types";
import {
  getShadowfaxOrderStatus,
  markShadowfaxDispatchReady,
  cancelShadowfaxOrder,
} from "./providers/shadowfax.adapter";
import {
  buildPendingCancelConfirmation,
  buildPendingCancelWrite,
  manualCancelInstruction,
  providerCanCancelRemotely,
  type PendingDispatchCancel,
} from "./dispatch.cancelPending";
import { applyProviderDeliveredCashSettlementInTx } from "../orders/settlements/providerDeliveredCash";
import { logCashCompletionAfterStatement } from "../settlements/cashCompletion";
import { ACTIVE_SCAN_PAGE, scanActiveDocuments } from "./activeScan";
import { flushPetpoojaRiderStatusPush } from "../petpooja/riderStatusUpdate";

/**
 * Staleness for the Shadowfax poll: the LATER of the order's own touch and our
 * last poll. `staleEnough` reads only `updatedAt`, and a no-patch poll writes
 * `shadowfaxPolledAt` without touching `updatedAt` - those rows stayed
 * permanently eligible and consumed the per-tick budget.
 */
function shadowfaxPollStaleEnough(order: any, nowMs: number, stalenessMs: number): boolean {
  const toMs = (value: any): number =>
    value?.toMillis ? value.toMillis() : Number(value) || 0;
  const lastTouch = Math.max(toMs(order?.updatedAt), toMs(order?.shadowfaxPolledAt));
  return nowMs - lastTouch >= stalenessMs;
}

/**
 * Shadowfax status-poll reconciliation (Hyperlocal Marketplace).
 *
 * WHY THIS EXISTS. The provider's own callback page sets the retry budget:
 * "Retry on failure: 5-minute intervals, up to 7 attempts" (35 minutes) — after
 * that a missed callback is gone for good. The SAME page's Best Practices lists
 * "Use Get Order Details as a reconciliation fallback", and the Order Lifecycle
 * page repeats it. Without this worker a single missed ALLOTTED/DISPATCHED/
 * DELIVERED callback left the order on the Shadowfax binding forever, with the
 * customer tracker frozen and no automated recovery.
 *
 * SCOPE (deliberate):
 *   - Shadowfax orders ONLY. Porter has its own poller; Borzo has none by
 *     design (its status leg is webhook-only, see references/delivery_routing.md).
 *   - ADVANCING states only (ALLOTTED / DISPATCHED / DELIVERED). `ARRIVED` and
 *     `ARRIVED_CUSTOMER_DOORSTEP` are documented as callback-only and never
 *     appear in this pull API, so their absence proves nothing.
 *   - A pull-observed CANCELLED is PARKED, never applied. A cancel carries a
 *     rider-recovery/rebook decision (`delivery.webhooks.ts` RIDER_CANCELLED
 *     containment) and this worker must not indirectly buy a rider for an order
 *     whose rider may still be serving it. Parked rows are re-attemptable by
 *     staff, exactly like a webhook park.
 *   - NEVER a "second rider" path: nothing here books, rebooks, or cancels.
 *
 * Freshness + ownership:
 *   - Only orders with no update for at least `MIN_STALENESS_MS` are polled: a
 *     healthy webhook stream already carries every transition, and the pull API
 *     is rate-limited value per call (serviceability is 1200/min; the order
 *     endpoints publish no quota, so assume the stricter read).
 *   - The binding is re-checked against the LIVE document inside a transaction
 *     before any write, and the booking id must still be the one we polled: a
 *     staff rebook that lands mid-flight must never receive another carrier's
 *     status. Same fresh-binding rule as the webhook ownership proof.
 *
 * Dead-letter: 12 consecutive failed polls (1 hour at the 5-minute cadence) or
 * 2 hours of silence parks the order `needs_review` with `needsRebook: false`,
 * mirroring the Porter poller's honest-dead-letter behaviour. Parking asks a
 * human to look; it never spends money on a duplicate rider.
 */

/** Only poll once the webhook stream has been quiet this long. */
export const SHADOWFAX_POLL_MIN_STALENESS_MS = 15 * 60 * 1000;
/** Per-tick ceiling. The pull API publishes no order-endpoint quota. */
export const SHADOWFAX_POLL_QUERY_LIMIT = 25;
/** Consecutive failed polls before the order is parked for review. */
export const SHADOWFAX_MAX_FAILED_POLLS = 12;
/** Total silence (from the last order update) that also parks the order. */
export const SHADOWFAX_STALE_MS = 2 * 60 * 60 * 1000;

/**
 * Only the PROVIDER going dark counts toward the dead-letter. A 5xx or a
 * transport timeout/abort means we could not observe the booking; a 401/403,
 * a missing local credential, a malformed id or a Firestore/permission blip is
 * a LOCAL fault, and incrementing the provider-dark counter on those would
 * park healthy deliveries for reasons a human cannot fix by rebooking.
 */
function isProviderDarkFailure(error: unknown): boolean {
  if (!isProviderDispatchError(error) || error.kind !== "transient") return false;
  const message = String(error?.message || "");
  if (/HTTP\s+5\d\d\b/.test(message)) return true;
  // classifyThrown's transport/timeout failures keep the provider prefix and
  // carry no HTTP status. Auth/rate-limit (401/403/429) are explicitly local
  // configuration/upstream-policy faults, not an unobservable booking.
  return /request failed/i.test(message) && !/HTTP\s+[34]\d\d\b/.test(message);
}

export interface ShadowfaxPollResult {
  /** Orders actually polled (provider called). */
  polledCount: number;
  /** Orders whose document changed as a result of the poll. */
  updatedCount: number;
  /** Orders parked for review (dead letter). */
  parkedCount: number;
  /** Orders whose poll task rejected instead of completing. */
  failedCount: number;
}

/**
 * Documented OrderData.status values that may appear in the pull API and mean
 * something must change locally. ARRIVED / ARRIVED_CUSTOMER_DOORSTEP /
 * RETURNED_TO_SELLER are absent on purpose (callback-only per the lifecycle
 * table; RETURNED_TO_SELLER additionally carries a returns decision).
 */
const PULL_STATUS_ALIASES: Record<string, "ALLOTTED" | "DISPATCHED" | "DELIVERED"> = {
  ACCEPTED: "ALLOTTED",
  ALLOTTED: "ALLOTTED",
  DISPATCHED: "DISPATCHED",
  DELIVERED: "DELIVERED",
};

const CANCELLED_PULL_STATUSES = new Set(["CANCELLED", "CANCELLED_BY_CUSTOMER"]);

function pullStatus(data: any): string {
  const raw = data?.status;
  return typeof raw === "string" ? raw.trim().toUpperCase().replace(/[\s-]+/g, "_") : "";
}

/**
 * Terminal status parser matching dispatch.router.terminalDeliveryStatus /
 * dispatch.webhooks.terminalDeliveryStatus: canonical object, code-only object,
 * and legacy bare-string `status` shapes all count.
 */
function shadowfaxTerminalStatus(order: any): string | null {
  const statusRaw = order?.status;
  const statusCode =
    typeof statusRaw === "string"
      ? statusRaw.trim().toUpperCase()
      : typeof statusRaw?.code === "string"
        ? statusRaw.code.trim().toUpperCase()
        : "";
  const kind =
    typeof statusRaw?.kind === "string" ? statusRaw.kind.trim().toLowerCase() : "";
  if (statusCode === "CANCELLED" || statusCode === "CANCELED" || kind === "cancelled") {
    return "cancelled";
  }
  const ds = order?.deliveryStatus;
  if (ds === "delivered" || ds === "cancelled") return ds;
  if (statusRaw?.terminal === true || kind === "completed" || kind === "failed") {
    return "completed";
  }
  if (["DELIVERED", "COMPLETED", "PICKED_UP", "REFUNDED", "FAILED"].includes(statusCode)) {
    return "completed";
  }
  return null;
}

/**
 * Closed or parked locally: a pull must never overwrite these. `needs_review`
 * is a human-owned containment (dead-letter or rider-cancel park); revealing
 * it back to dispatched/in_transit/delivered would silently undo that park.
 * A terminal/completed order `status` is the same fence when `deliveryStatus`
 * has not caught up yet. Active rider-cancel wind-down (`rider_cancelled` /
 * `needsRebook`) and unproven reconciliation holds are equally closed fences:
 * a stale pull must not resurrect the booking or settle COD on it.
 */
function isClosedOrParked(order: any): boolean {
  return (
    order?.deliveryStatus === "delivered" ||
    order?.deliveryStatus === "cancelled" ||
    order?.deliveryStatus === "needs_review" ||
    order?.deliveryStatus === "rider_cancelled" ||
    order?.deliveryStatus === "needs_reconciliation" ||
    order?.needsRebook === true ||
    order?.dispatchStatus === "needs_reconciliation" ||
    order?.porterDispatchStatus === "needs_reconciliation" ||
    shadowfaxTerminalStatus(order) !== null
  );
}

function riderFromPull(data: any): {
  name?: string;
  phone?: string;
  location?: { lat: number; lng: number };
} {
  const rider = data?.rider_details || {};
  const out: { name?: string; phone?: string; location?: { lat: number; lng: number } } = {};
  if (typeof rider.rider_name === "string" && rider.rider_name.trim()) {
    out.name = rider.rider_name.trim().slice(0, 120);
  }
  if (typeof rider.rider_phone === "string" && rider.rider_phone.trim()) {
    out.phone = rider.rider_phone.trim().slice(0, 20);
  }
  const loc = rider.rider_location;
  // ZERO-FAKE: only a genuine in-range pair is a courier position.
  const parseCoord = (v: unknown): number => {
    if (typeof v === "number") return v;
    if (typeof v === "string" && v.trim() !== "") return Number(v);
    return NaN;
  };
  const lat = parseCoord(loc?.lat ?? loc?.latitude);
  const lng = parseCoord(loc?.lng ?? loc?.longitude);
  if (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  ) {
    out.location = { lat, lng };
  }
  return out;
}

function toMillis(value: any): number {
  if (typeof value?.toMillis === "function") {
    try {
      const ms = value.toMillis();
      return Number.isFinite(ms) ? ms : 0;
    } catch {
      return 0;
    }
  }
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function withDeliveryMirror(
  current: Record<string, any>,
  patch: Record<string, any>
): Record<string, any> {
  const base =
    current.delivery && typeof current.delivery === "object" ? current.delivery : {};
  return {
    ...base,
    provider: current.dispatchProvider || "shadowfax",
    providerOrderId: String(current.dispatchOrderId ?? ""),
    ...patch,
  };
}

/**
 * Build the order patch for a documented pull status. Returns `null` when the
 * status carries nothing to change locally (unknown value, or a state the
 * order has already passed — the pull API is not a rewind source).
 */
export function buildShadowfaxPollPatch(
  current: Record<string, any>,
  data: any,
  nowTs: any
): Record<string, any> | null {
  const status = pullStatus(data);
  const canonical = PULL_STATUS_ALIASES[status];
  if (!canonical) return null;
  if (isClosedOrParked(current)) return null;

  const deliveryStatus = current.deliveryStatus;
  const rider = riderFromPull(data);
  const riderPatch: Record<string, any> = {};
  if (rider.name) riderPatch.riderName = rider.name;
  if (rider.phone) riderPatch.riderPhone = rider.phone;
  const locationPatch = rider.location
    ? { riderLocation: rider.location, riderLocationAt: nowTs }
    : {};

  if (canonical === "ALLOTTED") {
    // Already on the road: a pull ALLOTTED is older news. No rewind.
    if (deliveryStatus === "in_transit" || deliveryStatus === "delivered") return null;
    if (
      current.delivery?.status === "at_pickup" ||
      deliveryStatus === "at_pickup" ||
      current.riderArrivedAtStore === true
    ) {
      const backfill: Record<string, any> = {};
      if (rider.name && !current.riderName) backfill.riderName = rider.name;
      if (rider.phone && !current.riderPhone) backfill.riderPhone = rider.phone;
      const deliveryBackfill: Record<string, any> = {};
      if (backfill.riderName && !current.delivery?.riderName) deliveryBackfill.riderName = backfill.riderName;
      if (backfill.riderPhone && !current.delivery?.riderPhone) deliveryBackfill.riderPhone = backfill.riderPhone;
      if (Object.keys(backfill).length === 0 && Object.keys(locationPatch).length === 0) {
        return null;
      }
      return {
        ...backfill,
        ...(Object.keys(deliveryBackfill).length > 0 || Object.keys(locationPatch).length > 0
          ? { delivery: withDeliveryMirror(current, { ...deliveryBackfill, ...locationPatch }) }
          : {}),
        dispatchAcceptOverdue: false,
        dispatchAcceptOverdueAtMs: null,
        dispatchAcceptOverdueProvider: null,
        shadowfaxLastPulledStatus: status,
        shadowfaxPolledAt: nowTs,
        shadowfaxPollCount: 0,
        shadowfaxLastPollError: null,
        updatedAt: nowTs,
      };
    }
    const hasRider = !!(rider.name || rider.phone);
    return {
      ...riderPatch,
      deliveryStatus: "dispatched",
      delivery: withDeliveryMirror(current, {
        status: hasRider ? "rider_assigned" : "pending",
        ...riderPatch,
        ...locationPatch,
        ...(hasRider ? { assignedAt: nowTs } : {}),
      }),
      // A recovered ALLOTTED is a rider allocation: clear the "no rider
      // accepted in 8 minutes" marker just like the webhook and Porter paths.
      dispatchAcceptOverdue: false,
      dispatchAcceptOverdueAtMs: null,
      dispatchAcceptOverdueProvider: null,
      shadowfaxLastPulledStatus: status,
      shadowfaxPolledAt: nowTs,
      shadowfaxPollCount: 0,
      shadowfaxLastPollError: null,
      updatedAt: nowTs,
    };
  }

  if (canonical === "DISPATCHED") {
    if (deliveryStatus === "delivered") return null;
    return {
      ...riderPatch,
      status: {
        code: "OUT_FOR_DELIVERY",
        label: "Out for delivery",
        kind: "in_progress",
        terminal: false,
      },
      deliveryStatus: "in_transit",
      delivery: withDeliveryMirror(current, { status: "in_transit", ...locationPatch }),
      shadowfaxLastPulledStatus: status,
      shadowfaxPolledAt: nowTs,
      shadowfaxPollCount: 0,
      shadowfaxLastPollError: null,
      updatedAt: nowTs,
    };
  }

  // DELIVERED. The delivery OTP gate (orderStatus.ts DELIVERY_OTP_REQUIRED)
  // governs the KDS handover route; the courier's own terminal callback is the
  // provider-side proof of possession and already closes orders in
  // dispatch.webhooks.ts. This is the same courier signal, recovered.
  if (deliveryStatus === "delivered") return null;
  return {
    ...riderPatch,
    status: {
      code: "DELIVERED",
      label: "Delivered",
      kind: "completed",
      terminal: true,
    },
    deliveryStatus: "delivered",
    deliveredAt: nowTs,
    delivery: withDeliveryMirror(current, { status: "delivered", deliveredAt: nowTs, ...locationPatch }),
    needsRebook: false,
    rebookTrigger: null,
    shadowfaxLastPulledStatus: status,
    shadowfaxPolledAt: nowTs,
    shadowfaxPollCount: 0,
    shadowfaxLastPollError: null,
    updatedAt: nowTs,
  };
}

/**
 * 5-minute scheduled reconciliation for Shadowfax orders whose callbacks have
 * gone quiet. Read-only against the provider (GET status); the only writes are
 * to OUR order document, and only under a re-checked binding.
 */
export async function pollActiveShadowfaxOrdersWorker(): Promise<ShadowfaxPollResult> {
  const result: ShadowfaxPollResult = { polledCount: 0, updatedCount: 0, parkedCount: 0, failedCount: 0 };

  // Fail closed: an unconfigured provider makes no call and writes nothing.
  // (`isEligible()` also needs the contract flag, which is a GO-LIVE gate, not
  // a reason to skip a configured read-only reconciliation.)
  if (!(config.shadowfax.apiKey || "").trim()) return result;

  const now = Date.now();

  // A8-7: scan the whole active set with a cursor; the per-tick provider-call
  // budget stays SHADOWFAX_POLL_QUERY_LIMIT (cost discipline preserved).
  let staleDocs: any[] = [];
  try {
    staleDocs = await scanActiveDocuments(
      (startAfterDoc?: any) => {
        const base = db
          .collection("orders")
          .where("deliveryStatus", "in", ["dispatched", "in_transit"])
          .limit(ACTIVE_SCAN_PAGE);
        return startAfterDoc ? (base as any).startAfter(startAfterDoc) : base;
      },
      (order: any) => {
        if (order.dispatchProvider !== "shadowfax") return false;
        const providerOrderId = String(order.dispatchOrderId ?? order.shadowfaxOrderId ?? "");
        if (!/^\d+$/.test(providerOrderId)) return false;
        // Staleness must count OUR last poll too: a no-patch poll (an
        // unmapped/older pull status) writes `shadowfaxPolledAt` but no
        // `updatedAt`, so keying only on updatedAt left those rows permanently
        // eligible - they consumed the whole 25-call budget every tick and
        // starved genuinely stale rows behind them.
        return shadowfaxPollStaleEnough(order, now, SHADOWFAX_POLL_MIN_STALENESS_MS);
      },
      SHADOWFAX_POLL_QUERY_LIMIT
    );
  } catch (err: any) {
    // A worker that cannot read must not poll: returning zero keeps the tick
    // honest instead of reporting phantom coverage.
    console.error("[Shadowfax Poll] query failed:", err?.message || err);
    return result;
  }

  if (staleDocs.length === 0) return result;

  const nowTs = () => FieldValue.serverTimestamp();

  const recordPollFailure = async (
    doc: any,
    order: any,
    reason: string,
    error: unknown
  ): Promise<boolean> => {
    // A local failure (credentials, Firestore, bad id) is not evidence that
    // the provider stopped reporting: do not increment the dead-letter clock.
    // FALSE lets the caller rethrow so the tick still counts a failed task.
    if (!isProviderDarkFailure(error)) {
      console.warn(`[Shadowfax Poll] order ${doc.id} local poll failure (not provider-dark):`, reason);
      return false;
    }
    const providerOrderId = String(order.dispatchOrderId ?? order.shadowfaxOrderId ?? "");
    let parked = false;
    const apply = async (tx: any) => {
      const freshSnap = await tx.get(doc.ref);
      const fresh = freshSnap.exists ? freshSnap.data() : undefined;
      if (!fresh) return;
      // Same fresh-binding fence as containProviderCancelled: a rebook or a
      // terminal outcome that landed during the HTTP call wins.
      if (fresh.dispatchProvider !== "shadowfax") return;
      if (String(fresh.dispatchOrderId ?? fresh.shadowfaxOrderId ?? "") !== providerOrderId) return;
      if (isClosedOrParked(fresh)) return;

      const failCount = Number(fresh.shadowfaxPollCount || 0) + 1;
      const lastUpdatedMs = toMillis(fresh.updatedAt);
      const silentFor = lastUpdatedMs > 0 ? now - lastUpdatedMs : 0;
      const shouldPark = failCount >= SHADOWFAX_MAX_FAILED_POLLS || silentFor >= SHADOWFAX_STALE_MS;
      // Preserve updatedAt on non-parked failures so the 2h silence clock keeps
      // its true age; shadowfaxPolledAt throttles the next poll without resetting it.
      await tx.set(
        doc.ref,
        {
          ...(shouldPark
            ? {
                deliveryStatus: "needs_review",
                // Never an automatic rebook: a booking we cannot observe may
                // still have a rider on it. A human decides.
                needsRebook: false,
                updatedAt: nowTs(),
              }
            : { shadowfaxPolledAt: nowTs() }),
          shadowfaxPollCount: failCount,
          shadowfaxLastPollError: reason,
        },
        { merge: true }
      );
      parked = shouldPark;
    };

    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(apply);
    } else {
      await apply({
        get: (ref: any) => ref.get(),
        set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
      });
    }
    if (parked) {
      result.parkedCount++;
      const { captureErrorSnapshot } = await import("../../core/errors");
      await captureErrorSnapshot({
        source: "dispatch",
        severity: "high",
        message: `Shadowfax tracking dark for order ${doc.id} (provider poll failure) — parked for manual review, no rebook attempted`,
        orderId: doc.id,
        branchId: order.branchId,
        context: { provider: "shadowfax" },
      });
    }
    return true;
  };

  const parkProviderCancelled = async (doc: any, order: any, data: any) => {
    const parkId = `sfx_poll_cancel_${doc.id}_${String(order.dispatchOrderId ?? "")}`;
    await db
      .collection("unmatched_dispatch_events")
      .doc(parkId)
      .set(
        {
          provider: "shadowfax",
          status: "needs_review",
          reason: "poll_provider_cancelled",
          orderId: doc.id,
          providerOrderId: String(order.dispatchOrderId ?? "") || null,
          rawEvent: pullStatus(data) || null,
          // Documented CANCELLED cause fields (0-24 code + text). Recorded,
          // never acted on: the rebook decision belongs to a human.
          cancelReason:
            typeof data?.cancel_reason === "number" ? data.cancel_reason : null,
          cancelReasonText:
            typeof data?.cancel_reason_text === "string"
              ? data.cancel_reason_text.slice(0, 300)
              : null,
          receivedAt: nowTs(),
        },
        { merge: true }
      );
  };

  /**
   * A8-2: contain a poll-observed cancellation exactly like the webhook does.
   *
   * The webhook RIDER_CANCELLED path parks the order `deliveryStatus:
   * "needs_review"` with `needsRebook: false` and a `rebookTrigger`, then alerts
   * the branch. The poller used to write only the evidence row and refresh
   * `updatedAt`, so the customer tracker kept showing a live delivery that no
   * longer existed, no human was told, and the refreshed timestamp reset the
   * dead-letter clock so nothing escalated either.
   *
   * The cause is unverifiable from a pull (the pull body carries no
   * `cancel_reason_text` classification guarantee we can trust for a rebook
   * decision), so this is the MANUAL REVIEW shape: `cancellation_unverified`,
   * never an automatic rebook. Rebooking stays a human step, exactly as the
   * scope comment above promises.
   *
   * Returns true when the containment was applied on a still-owned booking.
   */
  const containProviderCancelled = async (
    doc: any,
    order: any,
    data: any
  ): Promise<boolean> => {
    const providerOrderId = String(order.dispatchOrderId ?? order.shadowfaxOrderId ?? "");
    let contained = false;
    const apply = async (tx: any) => {
      const freshSnap = await tx.get(doc.ref);
      const fresh = freshSnap.exists ? freshSnap.data() : undefined;
      if (!fresh) return;
      // A rebook / staff teardown that landed mid-pull must win: this carrier's
      // cancellation says nothing about the booking now on the order.
      if (fresh.dispatchProvider !== "shadowfax") return;
      if (String(fresh.dispatchOrderId ?? fresh.shadowfaxOrderId ?? "") !== providerOrderId) {
        return;
      }
      // Already contained / closed: idempotent, nothing to write or alert.
      if (isClosedOrParked(fresh)) {
        return;
      }
      const reasonText =
        typeof data?.cancel_reason_text === "string" && data.cancel_reason_text.trim()
          ? data.cancel_reason_text.trim().slice(0, 300)
          : "The provider cancelled the booking (observed by status polling)";
      const deliveryStatusBefore = String(fresh.deliveryStatus || "dispatched");
      await tx.set(
        doc.ref,
        {
          // Same containment shape as dispatch.webhooks.ts RIDER_CANCELLED's
          // manual-review arm.
          deliveryStatus: "needs_review",
          needsRebook: false,
          rebookTrigger: "cancellation_unverified",
          riderCancellationReason: reasonText,
          delivery: withDeliveryMirror(fresh, {
            status: "needs_review",
            riderCancellationReason: reasonText,
          }),
          shadowfaxLastPulledStatus: pullStatus(data) || null,
          shadowfaxLastPollError: null,
          // A cancellation is a WIND-DOWN, not a healthy heartbeat: the dead
          // letter counter is NOT reset here, and `updatedAt` is deliberately
          // left alone so the silence clock keeps its true age.
          shadowfaxPolledAt: nowTs(),
          shadowfaxPollContained: {
            reason: "provider_cancelled",
            observedBy: "poll",
            providerOrderId,
            deliveryStatusBefore,
            containedAt: nowTs(),
          },
        },
        { merge: true }
      );
      contained = true;
    };

    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(apply);
    } else {
      await apply({
        get: (ref: any) => ref.get(),
        set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
      });
    }
    return contained;
  };

  const pollOne = async (doc: any): Promise<"updated" | "polled"> => {
    const order = doc.data();
    const providerOrderId = String(order.dispatchOrderId ?? order.shadowfaxOrderId ?? "");
    try {
      const data = await getShadowfaxOrderStatus(providerOrderId);

      if (CANCELLED_PULL_STATUSES.has(pullStatus(data))) {
        // A8-2: contain the order (stop the tracker, alert staff, no rebook)
        // exactly like a webhook cancellation. `updatedAt` is NOT refreshed.
        // Containment is decided on the FRESH document first: if a rebook,
        // closure or earlier park landed mid-pull, this stale booking's
        // cancellation must not create a park row, stamp poll fields onto the
        // new/terminal document, or count as an update.
        const contained = await containProviderCancelled(doc, order, data);
        if (!contained) return "polled";
        try {
          await parkProviderCancelled(doc, order, data);
        } catch (parkErr: any) {
          // Evidence row is best-effort once containment (the durable state,
          // including its poll stamp) has landed; alerts below still run.
          console.warn(
            `[Shadowfax Poll] park row for contained cancellation on ${doc.id} failed:`,
            parkErr?.message || parkErr
          );
        }
        if (contained) {
          try {
            const { captureErrorSnapshot } = await import("../../core/errors");
            await captureErrorSnapshot({
              source: "dispatch",
              severity: "high",
              message:
                `Shadowfax cancelled booking ${String(order.dispatchOrderId ?? "").slice(0, 64)} ` +
                `for order ${doc.id} (observed by status polling, callback missed) — order ` +
                `parked for manual review, no rebook attempted`,
              orderId: doc.id,
              branchId: order.branchId,
              context: {
                provider: "shadowfax",
                providerOrderId: String(order.dispatchOrderId ?? "").slice(0, 64),
                observedBy: "poll",
              },
            });
          } catch {
            // Alert best-effort: the containment write is the durable state.
          }
          try {
            const branchId = typeof order.branchId === "string" ? order.branchId : "";
            if (branchId) {
              const { dispatchFCM } = await import("../notifications/fcm.service");
              await dispatchFCM({
                topic: `branch_${branchId}_orders`,
                title: "Delivery cancelled — manual review",
                body: `Order #${doc.id.substring(0, 6)}: Shadowfax cancelled the booking and the callback was missed (poll-confirmed). Staff must review — no rebook will be attempted.`,
                data: {
                  type: "dispatch_manual_review",
                  orderId: doc.id,
                  needsRebook: "false",
                  provider: "shadowfax",
                  observedBy: "poll",
                },
                purpose: "operational",
                actor: { trusted: true },
              });
            }
          } catch (err: any) {
            console.warn(
              "[Shadowfax Poll] branch alert for a contained cancellation failed:",
              err?.message || err
            );
          }
        }
        // The containment transaction already stamped shadowfaxPolledAt /
        // shadowfaxLastPollError; no unconditional write follows here.
        return "updated";
      }

      // Fresh-binding recheck + write in ONE transaction: a rebook that landed
      // while the pull was in flight must not inherit this carrier's status.
      let applied = false;
      let statementFlag: any = null;
      const apply = async (tx: any) => {
        const freshSnap = await tx.get(doc.ref);
        const fresh = freshSnap.exists ? freshSnap.data() : undefined;
        if (!fresh) return;
        if (fresh.dispatchProvider !== "shadowfax") return;
        if (String(fresh.dispatchOrderId ?? fresh.shadowfaxOrderId ?? "") !== providerOrderId) {
          return;
        }
        if (isClosedOrParked(fresh)) return;
        const patch = buildShadowfaxPollPatch(fresh, data, nowTs());
        if (!patch) {
          // Nothing to change, but the poll did happen and the provider is
          // healthy: reset the dead-letter counter so a long ARRIVED-only
          // stretch does not park a perfectly live order.
          await tx.set(
            doc.ref,
            {
              shadowfaxPollCount: 0,
              shadowfaxLastPollError: null,
              shadowfaxPolledAt: nowTs(),
              shadowfaxLastPulledStatus: pullStatus(data) || null,
            },
            { merge: true }
          );
          return;
        }
        // COD PARITY: the webhook and Porter poll both run the provider-delivered
        // cash settlement before terminal completion. Without it a Shadowfax
        // poll that observes DELIVERED closes a cash order without recording the
        // collected cash or its settlement month.
        let finalPatch: any = patch;
        if (
          patch?.deliveryStatus === "delivered" ||
          patch?.status?.code === "DELIVERED"
        ) {
          const cashSettlement = await applyProviderDeliveredCashSettlementInTx(
            tx,
            fresh,
            doc.id
          );
          if (cashSettlement.applied) {
            finalPatch = { ...patch, ...cashSettlement.patch };
            statementFlag = cashSettlement.statementFlag;
          }
        }
        await tx.set(doc.ref, finalPatch, { merge: true });
        applied = true;
      };

      if (db && typeof (db as any).runTransaction === "function") {
        await (db as any).runTransaction(apply);
      } else {
        // Test shims without transactions: the same rules on one read.
        await apply({
          get: (ref: any) => ref.get(),
          set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
        });
      }
      if (applied && statementFlag) {
        logCashCompletionAfterStatement(statementFlag);
      }
      if (applied) {
        // Post-commit bounded flush to Petpooja rider_status_update (no-op for
        // non-POS orders or when rider URL is unconfigured; never throws).
        await flushPetpoojaRiderStatusPush(doc.id).catch(() => undefined);
      }
      return applied ? "updated" : "polled";
    } catch (err: any) {
      console.warn(
        `[Shadowfax Poll] order ${doc.id} poll failed:`,
        err?.message || err
      );
      const countedAsProviderFailure = await recordPollFailure(
        doc,
        order,
        String(err?.message || "poll exception").slice(0, 300),
        err
      );
      // Local faults must still surface as failed ticks (honest counts + the
      // permanent-code snapshot) without parking a healthy booking.
      if (!countedAsProviderFailure) throw err;
      return "polled";
    }
  };

  // Bounded chunks: one slow provider response must not stall the tick, and one
  // bad order must never abort the rest.
  const CHUNK_SIZE = 5;
  const permanentRejectionCodes: Array<number | string> = [];
  for (let i = 0; i < staleDocs.length; i += CHUNK_SIZE) {
    const chunk = staleDocs.slice(i, i + CHUNK_SIZE);
    const settled = await Promise.allSettled(chunk.map((doc: any) => pollOne(doc)));
    for (let j = 0; j < settled.length; j++) {
      const res = settled[j];
      const doc = chunk[j];
      if (res.status === "fulfilled") {
        result.polledCount++;
        if (res.value === "updated") result.updatedCount++;
      } else {
        result.failedCount++;
        const reason: any = res.reason;
        const classified = classifyFirestoreError(reason);
        console.error(
          `[Shadowfax Poll] order ${doc?.id ?? "unknown"} poll task rejected (code ${classified.code ?? "unknown"}):`,
          reason?.message || reason
        );
        if (classified.permanent && classified.code !== null) {
          permanentRejectionCodes.push(classified.code);
        }
      }
    }
  }

  if (
    staleDocs.length > 0 &&
    result.failedCount === staleDocs.length &&
    permanentRejectionCodes.length === staleDocs.length &&
    new Set(permanentRejectionCodes).size === 1
  ) {
    const sharedCode = permanentRejectionCodes[0];
    try {
      const { captureErrorSnapshot } = await import("../../core/errors");
      await captureErrorSnapshot(
        {
          source: "dispatch",
          severity: "high",
          message: `Shadowfax poll tick failed for all ${staleDocs.length} order(s) with permanent code ${sharedCode} — check rules/index/credentials`,
          context: {
            provider: "shadowfax",
            failedCount: result.failedCount,
            firestoreCode: sharedCode,
          },
        },
        { snapshotId: `err_shadowfax_poll_tick_code_${sharedCode}` }
      );
    } catch {
      // Snapshot best-effort; return honest counts instead of crashing the scheduler.
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Dispatch-ready indicator (KDS ready transition)
// ---------------------------------------------------------------------------

/**
 * The COID Shadowfax must be told. `PUT /api/v2/orders/{coid}/dispatch-ready/`
 * identifies the order by the CLIENT order id we sent at placement, and the
 * dispatcher mints that as its durable correlation token (recorded on the order
 * as `dispatchClientOrderId`). Orders booked before that stamp existed are
 * recomputed from the SAME deterministic formula (orderId + dispatchGeneration)
 * rather than guessed: an unknown COID would 404 at the provider and silently
 * keep the rider uninformed.
 */
function shadowfaxClientOrderId(orderId: string, order: any): string | null {
  const stamped = order?.dispatchClientOrderId;
  if (typeof stamped === "string" && stamped.trim()) return stamped.trim();
  const generation = typeof order?.dispatchGeneration === "number" ? order.dispatchGeneration : null;
  if (generation === null || generation < 1) return null;
  // Local recompute of dispatch.router.mintDispatchCorrelationToken. Kept as a
  // copy, not an import: orderStatus -> router -> adapters would be a cycle for
  // two lines of hashing, and the formula is pinned by test.
  const hash = crypto.createHash("sha256").update(`${orderId}:${generation}`).digest("hex").slice(0, 16);
  return `cr_${hash}_${generation}`;
}

function isShadowfaxBookingLive(order: any): boolean {
  if (order?.dispatchProvider !== "shadowfax") return false;
  if (!String(order?.dispatchOrderId ?? order?.shadowfaxOrderId ?? "")) return false;
  if (isClosedOrParked(order)) return false;
  return (
    order?.deliveryStatus === "dispatched" ||
    order?.deliveryStatus === "in_transit" ||
    order?.deliveryStatus === "driver_allocated"
  );
}

/**
 * Clear a pending dispatch-ready marker once the booking can never be
 * signalled (terminal no-longer-live order or missing client order id), so
 * dead rows cannot fill the bounded retry query forever. Conditional on the
 * fresh document still carrying the SAME pending marker (clientOrderId and
 * timestamp), so a newer booking's pending signal is never erased. Transient
 * provider failures deliberately stay pending for the next retry.
 */
async function clearPendingShadowfaxReadySignal(
  orderId: string,
  order: Record<string, any>,
  reason: string
): Promise<void> {
  const marker = order?.shadowfaxDispatchReady;
  if (!marker || marker.pending !== true) return;
  const clientOrderId =
    typeof marker.clientOrderId === "string" ? marker.clientOrderId : null;
  const timestamp = typeof marker.timestamp === "string" ? marker.timestamp : null;
  const orderRef = db.collection("orders").doc(orderId);
  const apply = async (tx: any) => {
    const freshSnap = await tx.get(orderRef);
    const fresh = freshSnap?.exists === false ? undefined : freshSnap?.data?.();
    if (!fresh) return;
    const current = fresh.shadowfaxDispatchReady;
    if (!current || current.pending !== true) return;
    if (clientOrderId && current.clientOrderId && current.clientOrderId !== clientOrderId) return;
    if (timestamp && current.timestamp && current.timestamp !== timestamp) return;
    await tx.set(
      orderRef,
      {
        shadowfaxDispatchReady: {
          ...current,
          pending: false,
          clearedAt: FieldValue.serverTimestamp(),
          clearedReason: reason,
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  };
  if (db && typeof (db as any).runTransaction === "function") {
    await (db as any).runTransaction(apply);
  } else {
    await apply({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
    });
  }
}

/**
 * Per-order lease TTL before the provider POST. Comfortably above the provider
 * HTTP timeout, short enough that a crashed worker's lease self-heals before
 * (or shortly after) the next 5-minute retry tick.
 */
export const SHADOWFAX_RETRY_LEASE_MS = 4 * 60 * 1000;

/**
 * PUT the dispatch-ready signal for one order and record the outcome.
 *
 * NEVER THROWS to its caller: it runs after the KDS bump has committed, and a
 * provider fault must not turn a successful kitchen transition into a 500 that
 * makes staff re-tap (the second tap then 409s as stale). A failure sets
 * `shadowfaxDispatchReady.pending = true` with the SAME timestamp, which
 * `retryPendingShadowfaxReadySignals` resends — the provider must learn when
 * the food was actually ready, not when the retry happened.
 */
export async function signalShadowfaxDispatchReady(
  orderId: string,
  order: Record<string, any>
): Promise<{ sent: boolean; reason?: string; retryable?: boolean }> {
  if (!isShadowfaxBookingLive(order)) {
    try {
      await clearPendingShadowfaxReadySignal(orderId, order, "not_live");
    } catch (err: any) {
      console.warn(
        `[Shadowfax Ready] could not clear dead pending signal for order ${orderId}:`,
        err?.message || err
      );
    }
    return { sent: false, reason: "not_a_live_shadowfax_booking" };
  }

  const clientOrderId =
    (typeof order.dispatchClientOrderId === "string" && order.dispatchClientOrderId.trim()) ||
    shadowfaxClientOrderId(orderId, order);
  if (!clientOrderId) {
    try {
      await clearPendingShadowfaxReadySignal(orderId, order, "no_client_order_id");
    } catch (err: any) {
      console.warn(
        `[Shadowfax Ready] could not clear unaddressable pending signal for order ${orderId}:`,
        err?.message || err
      );
    }
    return { sent: false, reason: "no_client_order_id" };
  }

  // Already signalled for THIS booking: a duplicate signal is provider noise
  // (and the docs require callbacks to be idempotent, so we owe the same).
  const previous = order.shadowfaxDispatchReady;
  const bookingId = String(order.dispatchOrderId ?? order.shadowfaxOrderId ?? "");
  if (
    previous &&
    previous.pending === false &&
    previous.clientOrderId === clientOrderId &&
    previous.sentAtBookingId === bookingId
  ) {
    return { sent: false, reason: "already_signalled" };
  }

  const timestamp =
    previous?.pending === true &&
    typeof previous.timestamp === "string" &&
    previous.clientOrderId === clientOrderId &&
    !Number.isNaN(Date.parse(previous.timestamp))
      ? previous.timestamp
      : new Date().toISOString();

  // Per-order transactional lease BEFORE the provider POST: both the inline
  // KDS ready bump (orderStatus.ts) and `retryPendingShadowfaxReadySignals` can
  // race for the same order. Re-read fresh state and bail out without POSTing
  // if the booking/marker was already signalled, closed, replaced, or is
  // already being signalled under an unexpired lease.
  const orderRef = db.collection("orders").doc(orderId);
  const nowMs = Date.now();
  const leaseUntilMs = nowMs + SHADOWFAX_RETRY_LEASE_MS;
  let leaseSkipReason: string | null = null;
  const applyReadyLeaseClaim = async (tx: any) => {
    const snap = await tx.get(orderRef);
    const fresh = snap?.exists === false ? undefined : snap?.data?.();
    if (!fresh || !isShadowfaxBookingLive(fresh)) {
      leaseSkipReason = "not_a_live_shadowfax_booking";
      return;
    }
    const freshBookingId = String(fresh.dispatchOrderId ?? fresh.shadowfaxOrderId ?? "");
    if (freshBookingId !== bookingId) {
      leaseSkipReason = "booking_changed";
      return;
    }
    const current = fresh.shadowfaxDispatchReady;
    if (
      current &&
      current.pending === false &&
      current.clientOrderId === clientOrderId &&
      current.sentAtBookingId === bookingId
    ) {
      leaseSkipReason = "already_signalled";
      return;
    }
    const activeLeaseUntil = Number(fresh.shadowfaxReadyRetryLeaseUntilMs) || 0;
    if (activeLeaseUntil > nowMs) {
      leaseSkipReason = "retry_lease_held";
      return;
    }
    await tx.set(
      orderRef,
      { shadowfaxReadyRetryLeaseUntilMs: leaseUntilMs },
      { merge: true }
    );
  };
  if (db && typeof (db as any).runTransaction === "function") {
    await (db as any).runTransaction(applyReadyLeaseClaim);
  } else {
    await applyReadyLeaseClaim({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
    });
  }
  if (leaseSkipReason) {
    return { sent: false, reason: leaseSkipReason };
  }

  try {
    await markShadowfaxDispatchReady(clientOrderId, timestamp);
    // Fence the "sent" stamp on the marker this call was made for: a rebook
    // mid-flight owns a newer pending signal and must not be marked sent.
    const orderRef = db.collection("orders").doc(orderId);
    const applySuccess = async (tx: any) => {
      const snap = await tx.get(orderRef);
      const fresh = snap?.exists === false ? undefined : snap?.data?.();
      const current = fresh?.shadowfaxDispatchReady;
      if (current) {
        if (current.clientOrderId && current.clientOrderId !== clientOrderId) return;
        if (current.timestamp && current.timestamp !== timestamp) return;
      }
      await tx.set(
        orderRef,
        {
          shadowfaxDispatchReady: {
            pending: false,
            clientOrderId,
            timestamp,
            sentAtBookingId: bookingId,
            attempts: Number((current ?? previous)?.attempts || 0) + 1,
            lastError: null,
            sentAt: FieldValue.serverTimestamp(),
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    };
    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(applySuccess);
    } else {
      await applySuccess({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      });
    }
    return { sent: true };
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 300);
    // The provider adapter classifies HTTP status: `kind: "not_serviced"` means
    // a 4xx that will fail identically on every retry, `"transient"` a 5xx/401/
    // 403/429/network fault. Only the PERMANENT kind is dead-lettered; an
    // outage must never strand live orders.
    const kind = (err as any)?.kind;
    const statusCode = Number((err as any)?.statusCode ?? (err as any)?.status);
    const retryable = kind
      ? kind === "transient"
      : !(
          Number.isFinite(statusCode) &&
          statusCode >= 400 &&
          statusCode < 500 &&
          statusCode !== 408 &&
          statusCode !== 429
        );
    console.warn(
      `[Shadowfax Ready] dispatch-ready failed for order ${orderId} (kitchen bump already committed, signal left retryable):`,
      message
    );
    try {
      // Fence the retry stamp on the marker this call was made for. A rebook
      // that wrote a newer booking's marker while the provider call was in
      // flight must keep its OWN pending signal (a stale overwrite silently
      // dropped it).
      const orderRef = db.collection("orders").doc(orderId);
      const applyFailure = async (tx: any) => {
        const snap = await tx.get(orderRef);
        const fresh = snap?.exists === false ? undefined : snap?.data?.();
        const current = fresh?.shadowfaxDispatchReady;
        if (current) {
          if (current.pending !== true) return;
          if (clientOrderId && current.clientOrderId && current.clientOrderId !== clientOrderId) return;
          if (timestamp && current.timestamp && current.timestamp !== timestamp) return;
        }
        await tx.set(
          orderRef,
          {
            shadowfaxDispatchReady: {
              ...(current ?? {}),
              pending: true,
              clientOrderId,
              timestamp,
              sentAtBookingId: null,
              attempts: Number((current ?? previous)?.attempts || 0) + 1,
              lastError: message,
            },
          },
          { merge: true }
        );
      };
      if (db && typeof (db as any).runTransaction === "function") {
        await (db as any).runTransaction(applyFailure);
      } else {
        await applyFailure({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        });
      }
    } catch (writeErr: any) {
      // The bump already succeeded; record-keeping for the retry is best-effort
      // and a failed stamp must not surface as a kitchen error.
      console.warn(
        `[Shadowfax Ready] could not record the pending signal for order ${orderId}:`,
        writeErr?.message || writeErr
      );
    }
    return { sent: false, reason: "provider_error", retryable };
  } finally {
    // Clear the lease on BOTH success and failure in a follow-up transaction,
    // fenced on the exact lease value this attempt wrote so a newer attempt's
    // lease is never cleared. Best-effort: an unreachable Firestore leaves the
    // 4-minute TTL to expire naturally.
    try {
      const releaseReadyLease = async (tx: any) => {
        const snap = await tx.get(orderRef);
        const fresh = snap?.exists === false ? undefined : snap?.data?.();
        if (!fresh || fresh.shadowfaxReadyRetryLeaseUntilMs !== leaseUntilMs) return;
        await tx.set(
          orderRef,
          { shadowfaxReadyRetryLeaseUntilMs: null },
          { merge: true }
        );
      };
      if (db && typeof (db as any).runTransaction === "function") {
        await (db as any).runTransaction(releaseReadyLease);
      } else {
        await releaseReadyLease({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        });
      }
    } catch (releaseErr: any) {
      console.warn(
        `[Shadowfax Ready] could not clear retry lease for order ${orderId}:`,
        releaseErr?.message || releaseErr
      );
    }
  }
}

export interface ShadowfaxReadyRetryResult {
  scanned: number;
  retriedCount: number;
  failedCount: number;
}

/** Attempts after which a PERMANENT (4xx) ready-signal rejection is
 * dead-lettered. Transient 5xx/network failures never dead-letter (an outage
 * must not strand live orders); they simply retry on the next tick.
 */
export const SHADOWFAX_MAX_READY_ATTEMPTS = 3;

/** Safety stop for dead-marker cleanup passes in one scheduler tick. */
const SHADOWFAX_READY_RETRY_MAX_PAGES = 10;

/**
 * Resends dispatch-ready for signals that never landed. Same 5-minute schedule
 * as the status poll; bounded per tick; each retry reuses the ORIGINAL
 * timestamp so the rider learns the real ready time.
 *
 * The pending set is walked with the shared document cursor so a full page of
 * permanently failing rows cannot hide the tail, and every pass is re-run after
 * dead markers are cleared so healthy signals behind them are still reached in
 * this tick. A row that keeps getting a PERMANENT 4xx is dead-lettered with a
 * HIGH snapshot instead of occupying the head for ever.
 */
export async function retryPendingShadowfaxReadySignals(): Promise<ShadowfaxReadyRetryResult> {
  const result: ShadowfaxReadyRetryResult = { scanned: 0, retriedCount: 0, failedCount: 0 };
  if (!(config.shadowfax.apiKey || "").trim()) return result;

  const seen = new Set<string>();
  let providerAttempts = 0;
  for (let pass = 0; pass < SHADOWFAX_READY_RETRY_MAX_PAGES; pass += 1) {
    if (providerAttempts >= SHADOWFAX_POLL_QUERY_LIMIT) break;
    const pendingDocs = await scanActiveDocuments(
      (startAfterDoc?: any) => {
        const base = db
          .collection("orders")
          .where("shadowfaxDispatchReady.pending", "==", true)
          .limit(ACTIVE_SCAN_PAGE);
        return startAfterDoc ? (base as any).startAfter(startAfterDoc) : base;
      },
      (order: any) => order?.shadowfaxDispatchReady?.pending === true,
      SHADOWFAX_POLL_QUERY_LIMIT
    );
    let sawUnseen = false;
    for (const doc of pendingDocs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      sawUnseen = true;
      result.scanned++;
      const order = doc.data ? doc.data() : undefined;
      if (!order) continue;
      const attempts = Number(order.shadowfaxDispatchReady?.attempts || 0);
      const outcome = await signalShadowfaxDispatchReady(doc.id, order);
      if (outcome.sent) {
        result.retriedCount++;
        providerAttempts++;
      } else if (outcome.reason === "provider_error") {
        result.failedCount++;
        providerAttempts++;
        if (!outcome.retryable && attempts + 1 >= SHADOWFAX_MAX_READY_ATTEMPTS) {
          await parkDeadShadowfaxReadySignal(doc.id, order, attempts + 1, "provider_error_permanent");
        }
      }
    }
    // A full pass of already-seen pending rows means nothing was cleared and no
    // new row can appear behind them: stop paging.
    if (!sawUnseen) break;
    if (pendingDocs.length < SHADOWFAX_POLL_QUERY_LIMIT) break;
  }
  return result;
}

/**
 * Dead-letter a ready signal that cannot reach the provider. Staying `pending`
 * for ever both hid the failure and starved healthy rows behind it; staff get a
 * HIGH snapshot naming the order.
 */
async function parkDeadShadowfaxReadySignal(
  orderId: string,
  order: Record<string, any>,
  attempts: number,
  reason: string
): Promise<void> {
  const marker = order?.shadowfaxDispatchReady ?? {};
  const clientOrderId = typeof marker.clientOrderId === "string" ? marker.clientOrderId : null;
  const timestamp = typeof marker.timestamp === "string" ? marker.timestamp : null;
  const orderRef = db.collection("orders").doc(orderId);
  let parked = false;
  // Transaction-fenced like `clearPendingShadowfaxReadySignal`: a rebook that
  // replaced the marker while this provider call was in flight owns the newer
  // booking, and writing the stale snapshot here would silently drop ITS ready
  // signal.
  const apply = async (tx: any) => {
    const freshSnap = await tx.get(orderRef);
    const fresh = freshSnap?.exists === false ? undefined : freshSnap?.data?.();
    const current = fresh?.shadowfaxDispatchReady;
    if (!current || current.pending !== true) return;
    if (clientOrderId && current.clientOrderId && current.clientOrderId !== clientOrderId) return;
    if (timestamp && current.timestamp && current.timestamp !== timestamp) return;
    await tx.set(
      orderRef,
      {
        shadowfaxDispatchReady: {
          ...current,
          pending: false,
          attempts,
          deadLetteredAt: FieldValue.serverTimestamp(),
          deadLetterReason: reason,
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    parked = true;
  };
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(apply);
    } else {
      await apply({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      });
    }
  } catch (err: any) {
    console.warn(
      `[Shadowfax Ready] could not dead-letter order ${orderId}:`,
      err?.message || err
    );
    return;
  }
  if (!parked) return;
  try {
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot({
      source: "dispatch",
      severity: "high",
      message: `Shadowfax dispatch-ready dead-lettered for order ${orderId} after ${attempts} provider errors - the rider never received the ready signal; resend manually or rebook`,
      orderId,
      branchId: order.branchId,
    });
  } catch {
    // Alert is best-effort; the durable marker is the record.
  }
}

// ---------------------------------------------------------------------------
// Durable cancellation of a live remote booking (order cancelled by staff)
// ---------------------------------------------------------------------------
//
// P1-E. When the KITCHEN cancels an order (`bumpOrderStatus` "cancelled") that
// still has a live paid rider, the order becomes terminal — and the existing
// `dispatchCancel` route refuses terminal orders, so the rider kept driving to a
// cancelled order. The cancel must therefore happen as part of the order cancel,
// and it must survive a provider fault without failing the kitchen or refund.
//
// The mechanism is the SAME one the dispatch-ready signal uses, and the same
// 5-minute tick drives it: record the intent durably on the order, attempt it
// inline, and let `retryPendingShadowfaxCancels` finish the job. A failure is
// never silent: `dispatchCancelAlert` is written for staff, and the record
// dead-letters after SHADOWFAX_MAX_CANCEL_ATTEMPTS with a HIGH error snapshot.
//
// No blind retry of an ambiguous booking: only the documented `PUT .../cancel/`
// for the EXACT provider order id recorded at the stop, never a new booking, and
// a confirmation stops all further attempts.

/** Consecutive failed cancel attempts before the record dead-letters. */
export const SHADOWFAX_MAX_CANCEL_ATTEMPTS = 6;

export interface PendingCancelAttemptResult {
  state: "confirmed" | "pending" | "dead_lettered" | "not_attempted";
  attempts: number;
  lastError: string | null;
}

/**
 * A8-3: deliver the "you must cancel this in the provider dashboard" alert.
 *
 * Borzo and Porter expose no cancel API in our adapter, so the human step is
 * unavoidable — but it must REACH a human. Before this, the whole alert was a
 * `dispatchCancelAlert` field on the order document, so staff discovered the
 * live rider only when the rider called. This pushes through the existing
 * branch operational channel (`branch_<id>_orders`), the same lane the
 * Shadowfax dead-letter branch and the webhook rider-cancel alerts use.
 *
 * DEDUPED: a retried cancel (the customer retries, the order tick re-runs)
 * must not ring the branch twice for the SAME booking. The claim is a
 * deterministic marker document on the order (`dispatchCancelAlert` already
 * carries the booking pair), so the key is the provider + provider order id
 * and it is written before the send. A genuinely different booking (a rebook)
 * has a different key and does alert.
 *
 * Never throws: the caller's durable record is already the trail, and a
 * notification fault must never fail a cancellation.
 */
async function deliverManualCancelAlert(params: {
  orderId: string;
  provider: "borzo" | "porter" | "shadowfax";
  providerOrderId: string;
  reason: "staff_cancelled" | "order_cancelled";
  requestedBy: string;
}): Promise<{ alerted: boolean; channel: "branch" | null; reason: string }> {
  const { orderId, provider, providerOrderId, reason } = params;
  try {
    // ONE read serves both the branch id and the dedupe marker below: the
    // document cannot change between them, and a second read doubled the cost
    // of every manual-cancel alert. An unreadable order leaves both empty, so
    // the alert still records `alerted: false` instead of claiming delivery.
    let branchId = "";
    let previousAlert: any = null;
    try {
      const snap = await db.collection("orders").doc(orderId).get();
      const order = (snap?.exists ? snap.data() : undefined) as any;
      branchId = typeof order?.branchId === "string" ? order.branchId : "";
      previousAlert = (order as any)?.dispatchCancelAlert ?? null;
    } catch (err: any) {
      console.warn(
        `[Dispatch Cancel] could not read branch for order ${orderId}:`,
        err?.message || err
      );
    }

    const { captureErrorSnapshot } = await import("../../core/errors");
    // ONE label for every place a human is told where to cancel: the snapshot
    // and the pushed body must not disagree (W21-R6-01: the body had no
    // shadowfax arm and told a Shadowfax operator to look in the Borzo
    // dashboard).
    const providerDashboardLabel =
      provider === "porter"
        ? "Porter enterprise"
        : provider === "shadowfax"
          ? "Shadowfax"
          : "Borzo";
    const message =
      `Order ${orderId} was cancelled with a live ${provider} booking ${providerOrderId} that ` +
      `cannot be cancelled from here — a rider may still be driving to it. Cancel it in the ` +
      `${providerDashboardLabel} dashboard, then confirm ` +
      `(POST /dispatch/cancel/confirm).`;
    await captureErrorSnapshot({
      source: "dispatch",
      severity: "high",
      message,
      orderId,
      branchId: branchId || undefined,
      context: { provider, providerOrderId, reason, requestedBy: params.requestedBy },
    }).catch(() => undefined);

    if (!branchId) {
      // No branch → no topic to push to. The durable record + snapshot above are
      // the honest trail; never claim an alert that could not be sent.
      return { alerted: false, channel: null, reason: "no_branch" };
    }

    // Dedupe marker on the order itself: one alert per (provider, booking).
    // A retry for the same booking finds the marker and stays silent. The
    // marker is the `dispatchCancelAlert` field of the snapshot read above —
    // no second read: nothing was written between the two.
    if (
      previousAlert &&
      previousAlert.code === "DISPATCH_CANCEL_MANUAL_REQUIRED" &&
      previousAlert.provider === provider &&
      String(previousAlert.providerOrderId ?? "") === providerOrderId &&
      previousAlert.alerted === true
    ) {
      return { alerted: true, channel: "branch", reason: "already_alerted" };
    }

    const { dispatchFCM } = await import("../notifications/fcm.service");
    const delivered = await dispatchFCM({
      topic: `branch_${branchId}_orders`,
      title: "Cancel this booking — order already cancelled",
      body: `Order #${orderId.substring(0, 6)} is cancelled but ${provider} booking ${providerOrderId} is still live. Cancel it in the ${providerDashboardLabel} dashboard now — a rider may be on the way.`,
      data: {
        type: "dispatch_cancel_manual_required",
        orderId,
        provider,
        providerOrderId: String(providerOrderId).slice(0, 64),
        reason,
        needsRebook: "false",
      },
      purpose: "operational",
      actor: { trusted: true },
    });
    if (delivered === false) {
      return { alerted: false, channel: null, reason: "transport_false" };
    }
    return { alerted: true, channel: "branch", reason: "sent" };
  } catch (err: any) {
    console.warn(
      `[Dispatch Cancel] manual cancel alert for order ${orderId} failed:`,
      err?.message || err
    );
    return { alerted: false, channel: null, reason: "send_failed" };
  }
}

function normalizedCancelBookingId(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = (typeof value === "string" ? value : String(value)).trim();
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, "") : text;
}

function cancelRecordMatchesBooking(
  record: any,
  provider: string,
  providerOrderId: string
): boolean {
  if (!record || typeof record !== "object") return false;
  if (String(record.provider ?? "") !== provider) return false;
  const expected = normalizedCancelBookingId(record.providerOrderId);
  const actual = normalizedCancelBookingId(providerOrderId);
  return expected !== "" && expected === actual;
}

function cancelRecordAttempts(record: any): number {
  return typeof record?.attempts === "number" && Number.isFinite(record.attempts)
    ? record.attempts
    : 0;
}

/**
 * A fresh `dispatchPendingCancel` record blocks writing a NEW record for
 * `provider`/`providerOrderId` when it is already `confirmed` for that exact
 * booking (never downgrade it), or when it is an unconfirmed record for a
 * DIFFERENT booking/provider (a newer cancellation this stale write must not
 * clobber). A confirmed record for a different booking does not block: the
 * replacement could only have been booked after that confirmation.
 */
function freshCancelConflict(
  record: any,
  provider: string,
  providerOrderId: string
): "confirmed" | "superseded" | null {
  if (!record || typeof record !== "object") return null;
  if (cancelRecordMatchesBooking(record, provider, providerOrderId)) {
    return record.state === "confirmed" ? "confirmed" : null;
  }
  return record.state === "confirmed" ? null : "superseded";
}

/**
 * Every `dispatchPendingCancel` read-modify-write below runs in a transaction
 * and is built from the FRESH record, never from a scan snapshot: a staff
 * confirmation, a provider webhook, or a newer cancellation that lands while
 * a provider call is in flight must win over this writer's stale copy.
 */
async function runCancelTransaction<T>(apply: (tx: any) => Promise<T>): Promise<T> {
  if (db && typeof (db as any).runTransaction === "function") {
    return await (db as any).runTransaction(apply);
  }
  // Test shims without transactions: the same rules on one fresh read.
  return apply({
    get: (ref: any) => ref.get(),
    set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
  });
}

/**
 * Records the cancel intent and makes ONE bounded attempt.
 *
 * `provider`: whichever provider holds the booking. Only Shadowfax can actually
 * be cancelled from here; Borzo/Porter raise a staff alert and stop, because a
 * blind call to an unconfirmed endpoint is fake traffic and a made-up success.
 *
 * The write is a plain per-field merge (never `undefined`), so the test shims and
 * Firestore converge on the same document.
 */
export async function recordAndAttemptProviderCancel(params: {
  orderId: string;
  provider: "borzo" | "shadowfax" | "porter" | null;
  providerOrderId: string | null;
  reason: "staff_cancelled" | "order_cancelled";
  requestedBy: string;
}): Promise<PendingCancelAttemptResult> {
  const { orderId, provider, reason, requestedBy } = params;
  const providerOrderId =
    params.providerOrderId != null && String(params.providerOrderId).trim()
      ? String(params.providerOrderId).trim()
      : null;

  const orderRef = db.collection("orders").doc(orderId);
  const base = buildPendingCancelWrite({
    provider,
    providerOrderId,
    reason,
    requestedBy,
  });

  // No provider / no booking: nothing remote to cancel, so nothing is recorded.
  if (!provider || !providerOrderId) {
    return { state: "not_attempted", attempts: 0, lastError: null };
  }

  if (!providerCanCancelRemotely(provider)) {
    // Borzo/Porter: no cancel API in our adapter, so a human must cancel it in
    // the provider dashboard. A8-3: the record alone is NOT an alert — a rider
    // can keep driving to a cancelled order while nobody looks at the order
    // document. The durable record stays exactly as it was (it still blocks a
    // replacement dispatch until staff confirm), and the alert is DELIVERED
    // through the existing staff notification channel, deduped per booking.
    const delivery = await deliverManualCancelAlert({
      orderId,
      provider,
      providerOrderId,
      reason,
      requestedBy,
    });
    let conflict: "confirmed" | "superseded" | null = null;
    let conflictAttempts = 0;
    try {
      await runCancelTransaction(async (tx: any) => {
        const snap = await tx.get(orderRef);
        const fresh = snap?.exists ? snap.data() : undefined;
        conflict = freshCancelConflict(
          fresh?.dispatchPendingCancel,
          provider,
          providerOrderId
        );
        conflictAttempts = cancelRecordAttempts(fresh?.dispatchPendingCancel);
        if (conflict) return;
        tx.set(
          orderRef,
          {
            dispatchPendingCancel: base,
            dispatchCancelAlert: {
              code: "DISPATCH_CANCEL_MANUAL_REQUIRED",
              provider,
              providerOrderId,
              reason,
              requestedBy,
              message: manualCancelInstruction(provider, providerOrderId),
              // A8-3: honest delivery state. `alerted` is true only when the push
              // was actually handed to the staff channel (or was already delivered
              // for this booking); a branch-less order records `false` and escalates
              // through the snapshot instead of pretending it rang.
              alerted: delivery.alerted,
              alertChannel: delivery.channel,
              alertReason: delivery.reason,
              raisedAt: FieldValue.serverTimestamp(),
            },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      });
    } catch (txErr: any) {
      // An unreadable order or exhausted transaction must never lose the
      // durable record: fall back to the plain merge (no dedupe decision, so
      // the alert is recorded honestly as not delivered).
      console.warn(
        `[Dispatch Cancel] transactional record failed for ${orderId}; using plain merge:`,
        txErr?.message || txErr
      );
      await orderRef.set(
        {
          dispatchPendingCancel: base,
          dispatchCancelAlert: {
            code: "DISPATCH_CANCEL_MANUAL_REQUIRED",
            provider,
            providerOrderId,
            reason,
            requestedBy,
            message: manualCancelInstruction(provider, providerOrderId),
            alerted: false,
            alertChannel: null,
            alertReason: "order_unreadable",
            raisedAt: FieldValue.serverTimestamp(),
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { state: "pending", attempts: 0, lastError: null };
    }
    if (conflict === "confirmed") {
      return { state: "confirmed", attempts: conflictAttempts, lastError: null };
    }
    if (conflict === "superseded") {
      return { state: "not_attempted", attempts: conflictAttempts, lastError: null };
    }
    return { state: "pending", attempts: 0, lastError: null };
  }

  // Ambiguous provider id: fail closed, no wire call, still visible to staff.
  if (!/^\d+$/.test(providerOrderId)) {
    const message = `Shadowfax cancellation needs the numeric booking id — got ${JSON.stringify(
      providerOrderId
    ).slice(0, 60)}. Cancel it in the Shadowfax dashboard and confirm.`;
    const delivery = await deliverManualCancelAlert({
      orderId,
      provider: "shadowfax",
      providerOrderId,
      reason,
      requestedBy,
    });
    let conflict: "confirmed" | "superseded" | null = null;
    let conflictAttempts = 0;
    await runCancelTransaction(async (tx: any) => {
      const snap = await tx.get(orderRef);
      const fresh = snap?.exists ? snap.data() : undefined;
      conflict = freshCancelConflict(
        fresh?.dispatchPendingCancel,
        provider,
        providerOrderId
      );
      conflictAttempts = cancelRecordAttempts(fresh?.dispatchPendingCancel);
      if (conflict) return;
      tx.set(
        orderRef,
        {
          dispatchPendingCancel: { ...base, state: "dead_lettered", staffActionRequired: message },
          dispatchCancelAlert: {
            code: "DISPATCH_CANCEL_DEAD_LETTERED",
            provider,
            providerOrderId,
            reason,
            requestedBy,
            message,
            alerted: delivery.alerted,
            alertChannel: delivery.channel,
            alertReason: delivery.reason,
            raisedAt: FieldValue.serverTimestamp(),
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
    if (conflict === "confirmed") {
      return { state: "confirmed", attempts: conflictAttempts, lastError: null };
    }
    if (conflict === "superseded") {
      return { state: "not_attempted", attempts: conflictAttempts, lastError: null };
    }
    return { state: "dead_lettered", attempts: 0, lastError: message };
  }

  // Write the intent BEFORE the call so a crash mid-call still leaves the trail.
  // Transactional fresh-read fence: an already-confirmed record for this
  // booking is never downgraded to `pending`, and an unconfirmed record for a
  // different booking (a newer cancellation) is never overwritten — in both
  // cases there is no provider call to make from this stale intent.
  let conflict: "confirmed" | "superseded" | null = null;
  let conflictAttempts = 0;
  await runCancelTransaction(async (tx: any) => {
    const snap = await tx.get(orderRef);
    const fresh = snap?.exists ? snap.data() : undefined;
    conflict = freshCancelConflict(
      fresh?.dispatchPendingCancel,
      "shadowfax",
      providerOrderId
    );
    conflictAttempts = cancelRecordAttempts(fresh?.dispatchPendingCancel);
    if (conflict) return;
    tx.set(
      orderRef,
      { dispatchPendingCancel: { ...base, state: "pending" } },
      { merge: true }
    );
  });
  if (conflict === "confirmed") {
    return { state: "confirmed", attempts: conflictAttempts, lastError: null };
  }
  if (conflict === "superseded") {
    return { state: "not_attempted", attempts: conflictAttempts, lastError: null };
  }
  return await attemptPendingProviderCancel(orderId, providerOrderId, base);
}

/**
 * One attempt against the provider for a record already on the order.
 * Never throws to its caller: the kitchen/refund flow must not depend on it.
 */
async function attemptPendingProviderCancel(
  orderId: string,
  providerOrderId: string,
  base: PendingDispatchCancel
): Promise<PendingCancelAttemptResult> {
  const orderRef = db.collection("orders").doc(orderId);
  const now = FieldValue.serverTimestamp();

  // Fresh-read transactional claim BEFORE the wire call: `base` may be a stale
  // scan snapshot. A record confirmed (staff/provider), dead-lettered, replaced
  // by a different booking, or removed since that snapshot must not be acted on
  // — and its map must never be rewritten from the stale copy afterwards. An
  // unexpired per-order lease also bails without POSTing so overlapping retry
  // ticks (or inline cancel + retry tick) never POST the same cancel twice.
  const nowMs = Date.now();
  const leaseUntilMs = nowMs + SHADOWFAX_RETRY_LEASE_MS;
  let preCallOutcome: PendingCancelAttemptResult | null = null;
  await runCancelTransaction(async (tx: any) => {
    const snap = await tx.get(orderRef);
    const fresh = snap?.exists ? snap.data() : undefined;
    const existing = fresh?.dispatchPendingCancel;
    if (!cancelRecordMatchesBooking(existing, "shadowfax", providerOrderId)) {
      preCallOutcome = {
        state: "not_attempted",
        attempts: cancelRecordAttempts(existing),
        lastError: null,
      };
      return;
    }
    if (existing.state === "confirmed") {
      preCallOutcome = {
        state: "confirmed",
        attempts: cancelRecordAttempts(existing),
        lastError: null,
      };
      return;
    }
    if (existing.state === "dead_lettered") {
      preCallOutcome = {
        state: "dead_lettered",
        attempts: cancelRecordAttempts(existing),
        lastError: typeof existing.lastError === "string" ? existing.lastError : null,
      };
      return;
    }
    const activeLeaseUntil = Number(fresh?.shadowfaxCancelRetryLeaseUntilMs) || 0;
    if (activeLeaseUntil > nowMs) {
      preCallOutcome = {
        state: "not_attempted",
        attempts: cancelRecordAttempts(existing),
        lastError: null,
      };
      return;
    }
    await tx.set(
      orderRef,
      { shadowfaxCancelRetryLeaseUntilMs: leaseUntilMs },
      { merge: true }
    );
  });
  if (preCallOutcome) return preCallOutcome;

  try {
    await cancelShadowfaxOrder(providerOrderId, "Cancelled by restaurant");
    // Outcome write in a transaction, built from the FRESH record: a staff or
    // provider confirmation that landed during the call is never downgraded,
    // and a newer record for another booking is never overwritten.
    let outcome: PendingCancelAttemptResult = {
      state: "not_attempted",
      attempts: cancelRecordAttempts(base),
      lastError: null,
    };
    await runCancelTransaction(async (tx: any) => {
      const snap = await tx.get(orderRef);
      const fresh = snap?.exists ? snap.data() : undefined;
      const existing = fresh?.dispatchPendingCancel as PendingDispatchCancel | undefined;
      if (!cancelRecordMatchesBooking(existing, "shadowfax", providerOrderId)) {
        outcome = {
          state: "not_attempted",
          attempts: cancelRecordAttempts(existing),
          lastError: null,
        };
        return;
      }
      if (existing!.state === "confirmed") {
        outcome = {
          state: "confirmed",
          attempts: cancelRecordAttempts(existing),
          lastError: null,
        };
        return;
      }
      const attempts = cancelRecordAttempts(existing) + 1;
      const confirmed = buildPendingCancelConfirmation(
        { ...existing!, attempts, state: "pending" },
        "provider_cancel",
        null
      );
      tx.set(
        orderRef,
        {
          dispatchPendingCancel: confirmed,
          dispatchCancelAlert: null,
          updatedAt: now,
        },
        { merge: true }
      );
      outcome = { state: "confirmed", attempts, lastError: null };
    });
    return outcome;
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 300);
    // Fallback outcome if the recording transaction itself fails: the base
    // snapshot count, exactly as this path behaved before — never a throw.
    const fallbackAttempts =
      (typeof base.attempts === "number" ? base.attempts : 0) + 1;
    let outcome: PendingCancelAttemptResult = {
      state:
        fallbackAttempts >= SHADOWFAX_MAX_CANCEL_ATTEMPTS ? "dead_lettered" : "pending",
      attempts: fallbackAttempts,
      lastError: message,
    };
    let deadLettered = false;
    try {
      await runCancelTransaction(async (tx: any) => {
        const snap = await tx.get(orderRef);
        const fresh = snap?.exists ? snap.data() : undefined;
        const existing = fresh?.dispatchPendingCancel as PendingDispatchCancel | undefined;
        if (!cancelRecordMatchesBooking(existing, "shadowfax", providerOrderId)) {
          outcome = {
            state: "not_attempted",
            attempts: cancelRecordAttempts(existing),
            lastError: message,
          };
          return;
        }
        if (existing!.state === "confirmed") {
          // Staff/provider proof landed while our call failed: it wins, and
          // a failed attempt must never downgrade it back to pending.
          outcome = {
            state: "confirmed",
            attempts: cancelRecordAttempts(existing),
            lastError: null,
          };
          return;
        }
        const attempts = cancelRecordAttempts(existing) + 1;
        deadLettered = attempts >= SHADOWFAX_MAX_CANCEL_ATTEMPTS;
        const staffActionRequired = deadLettered
          ? `${manualCancelInstruction("shadowfax", providerOrderId)} Automatic retries have stopped.`
          : null;
        tx.set(
          orderRef,
          {
            dispatchPendingCancel: {
              ...existing!,
              state: deadLettered ? "dead_lettered" : "pending",
              attempts,
              lastAttemptAt: now,
              lastError: message,
              staffActionRequired,
            },
            dispatchCancelAlert: {
              code: deadLettered ? "DISPATCH_CANCEL_DEAD_LETTERED" : "DISPATCH_CANCEL_PENDING",
              provider: "shadowfax",
              providerOrderId,
              reason: existing!.reason,
              requestedBy: existing!.requestedBy,
              message: deadLettered
                ? `A rider may still be driving to order ${orderId.slice(0, 8)}: the Shadowfax cancellation failed ${attempts} times (${message}). Cancel it in the Shadowfax dashboard now.`
                : `A rider may still be driving to order ${orderId.slice(0, 8)}: the Shadowfax cancellation failed (${message}). It is retried every 5 minutes.`,
              raisedAt: now,
            },
            updatedAt: now,
          },
          { merge: true }
        );
        outcome = {
          state: deadLettered ? "dead_lettered" : "pending",
          attempts,
          lastError: message,
        };
      });
    } catch (writeErr: any) {
      console.error(
        `[Shadowfax Cancel] could not record the failed cancellation for order ${orderId}:`,
        writeErr?.message || writeErr
      );
    }
    if (deadLettered && outcome.state === "dead_lettered") {
      try {
        const { captureErrorSnapshot } = await import("../../core/errors");
        await captureErrorSnapshot({
          source: "dispatch",
          severity: "high",
          message: `Shadowfax cancellation dead-lettered for order ${orderId} after ${outcome.attempts} attempts — a rider may still be en route; cancel it in the dashboard`,
          orderId,
          context: { provider: "shadowfax", providerOrderId },
        });
      } catch {
        // Alert best-effort: the order document already carries the flag.
      }
    }
    return outcome;
  } finally {
    // Release the cancel lease after either outcome in its own transaction
    // (fenced on this attempt's lease value); never let a release fault throw.
    try {
      await runCancelTransaction(async (tx: any) => {
        const snap = await tx.get(orderRef);
        const fresh = snap?.exists ? snap.data() : undefined;
        if (!fresh || fresh.shadowfaxCancelRetryLeaseUntilMs !== leaseUntilMs) return;
        await tx.set(
          orderRef,
          { shadowfaxCancelRetryLeaseUntilMs: null },
          { merge: true }
        );
      });
    } catch (releaseErr: any) {
      console.warn(
        `[Shadowfax Cancel] could not clear retry lease for order ${orderId}:`,
        releaseErr?.message || releaseErr
      );
    }
  }
}

export interface ShadowfaxCancelRetryResult {
  scanned: number;
  retriedCount: number;
  deadLetteredCount: number;
}

/**
 * Resends cancellation for order-cancel records that never landed.
 *
 * Only `reason: "order_cancelled"` records are retried here: a `staff_cancelled`
 * record is the P1-D "did you cancel it in the dashboard?" question, and only a
 * human can answer that. Dead-lettered records are excluded (they stop consuming
 * the window) but keep blocking a replacement dispatch — an un-cancelled rider
 * still owns the order.
 */
export async function retryPendingShadowfaxCancels(): Promise<ShadowfaxCancelRetryResult> {
  const result: ShadowfaxCancelRetryResult = { scanned: 0, retriedCount: 0, deadLetteredCount: 0 };
  if (!(config.shadowfax.apiKey || "").trim()) return result;

  let snap: any;
  try {
    // A8-7: the SCAN covers the whole `pending` set (cursor pages); only the
    // number of provider CALL attempts stays bounded per tick. A staff-cancelled
    // row used to fill the 25-row window and defer every order-cancelled retry
    // queued behind it indefinitely.
    snap = {
      docs: await scanActiveDocuments(
        (startAfterDoc?: any) => {
          const base = db
            .collection("orders")
            .where("dispatchPendingCancel.state", "==", "pending")
            .limit(ACTIVE_SCAN_PAGE);
          return startAfterDoc ? (base as any).startAfter(startAfterDoc) : base;
        },
        (order: any) => {
          const record = order?.dispatchPendingCancel;
          if (!record || record.state !== "pending") return false;
          // A staff release is a question only a human can answer (P1-D); this
          // worker only finishes cancellations that came from an ORDER cancel.
          if (record.reason !== "order_cancelled") return false;
          if (record.provider !== "shadowfax" || !record.providerOrderId) return false;
          return true;
        },
        SHADOWFAX_POLL_QUERY_LIMIT
      ),
    };
  } catch (err: any) {
    console.error("[Shadowfax Cancel] query failed:", err?.message || err);
    return result;
  }

  for (const doc of snap?.docs || []) {
    const order = doc.data ? doc.data() : undefined;
    const record = order?.dispatchPendingCancel as PendingDispatchCancel | undefined;
    if (!record || record.state !== "pending") continue;
    // Re-checked per document: the scan already filtered, and a row that
    // changed between the page read and this iteration is skipped, not guessed.
    if (record.reason !== "order_cancelled") continue;
    if (record.provider !== "shadowfax" || !record.providerOrderId) continue;
    result.scanned++;
    const outcome = await attemptPendingProviderCancel(
      doc.id,
      String(record.providerOrderId),
      record
    );
    if (outcome.state === "confirmed") result.retriedCount++;
    else if (outcome.state === "dead_lettered") result.deadLetteredCount++;
  }
  return result;
}
