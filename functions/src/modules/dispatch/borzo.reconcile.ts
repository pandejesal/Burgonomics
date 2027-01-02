import { FieldValue } from "firebase-admin/firestore";
import { config } from "../../config/env";
import { db } from "../../core/firebase";
import { isSafeDocId } from "../../core/security";
import { classifyFirestoreError } from "../../core/utils/firestoreErrors";
import { isProviderDispatchError } from "./types";
import { getBorzoOrderStatus } from "./providers/borzo.adapter";
import {
  computeWebhookEventPatch,
  eventTimestampMs,
  extractRiderGps,
  isActiveRiderCancelled,
  isContainedManualReview,
  isIgnoredDispatchEvent,
  isUnmappedLifecycleStatus,
  normalizeDispatchEvent,
  normalizeProviderOrderId,
  riderCancelBranchAlert,
  terminalDeliveryStatus,
} from "./dispatch.webhooks";
import { applyProviderDeliveredCashSettlementInTx } from "../orders/settlements/providerDeliveredCash";
import { logCashCompletionAfterStatement } from "../settlements/cashCompletion";
import { ACTIVE_SCAN_PAGE, scanActiveDocuments } from "./activeScan";

/**
 * Staleness for the Borzo poll: the LATER of the order's own touch and our
 * last poll, so a no-patch poll (inert `new`/`available`, unmapped status, or
 * stale timestamp) does not consume the per-tick budget on every run.
 */
function borzoPollStaleEnough(order: any, nowMs: number, stalenessMs: number): boolean {
  const toMs = (value: any): number =>
    value?.toMillis ? value.toMillis() : Number(value) || 0;
  const lastTouch = Math.max(toMs(order?.updatedAt), toMs(order?.borzoPolledAt));
  return nowMs - lastTouch >= stalenessMs;
}

/**
 * Borzo status-poll reconciliation (Business API 1.8).
 *
 * WHY THIS EXISTS (audit H9, references/delivery_routing.md §9b):
 *   Borzo retries webhooks at increasing intervals for up to 24 hours, after
 *   which missed callbacks are dropped. The documented fallback is
 *   `GET /api/business/1.8/orders?order_id=...`. Without this worker, a missed
 *   or misconfigured callback left active Borzo bookings stuck in `dispatched`.
 *
 * SCOPE & INVARIANTS (mirrors shadowfax.reconcile.ts + dispatch.webhooks.ts):
 *   - Borzo orders ONLY (`dispatchProvider === "borzo"`).
 *   - Read-only against the provider (`GET /api/business/1.8/orders`); never
 *     books, rebooks, or cancels remotely.
 *   - Reuses `normalizeDispatchEvent` + `computeWebhookEventPatch` +
 *     `applyProviderDeliveredCashSettlementInTx` so webhook and poller stay
 *     consistent.
 *   - Enforces fresh-binding ownership proof, closed/parked guards, and the
 *     in-transaction monotonic provider clock policy (`lastProviderEventAtMs`
 *     scoped to `lastProviderEventDispatchOrderId`).
 *   - Never invents a status for unmapped/unknown/missing Borzo states — parks
 *     them truthfully in `unmatched_dispatch_events`.
 *   - Dead-letter: 12 consecutive provider-dark failures or 2 hours of silence
 *     parks the order `needs_review` with `needsRebook: false`.
 */

/** Only poll once the webhook stream has been quiet this long. */
export const BORZO_POLL_MIN_STALENESS_MS = 15 * 60 * 1000;
/** Per-tick ceiling (Borzo GET /orders accepts up to 50; 25 matches Shadowfax). */
export const BORZO_POLL_QUERY_LIMIT = 25;
/** Consecutive provider-dark failed polls before the order is parked for review. */
export const BORZO_MAX_FAILED_POLLS = 12;
/** Total silence (from the last order update) that also parks the order. */
export const BORZO_STALE_MS = 2 * 60 * 60 * 1000;

function isProviderDarkFailure(error: unknown): boolean {
  if (!isProviderDispatchError(error) || error.kind !== "transient") return false;
  const message = String(error?.message || "");
  if (/HTTP\s+5\d\d\b/.test(message)) return true;
  if (/HTTP\s+400\b/.test(message) && /(unexpected_error|service_unavailable)/i.test(message)) {
    return true;
  }
  return /request failed/i.test(message) && !/HTTP\s+[34]\d\d\b/.test(message);
}

export interface BorzoPollResult {
  polledCount: number;
  updatedCount: number;
  parkedCount: number;
  failedCount: number;
  skipped?: boolean;
  skipReason?: string;
}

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
    terminalDeliveryStatus(order) !== null
  );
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

async function runOrderTx<T>(apply: (tx: any) => Promise<T>): Promise<T> {
  if (db && typeof (db as any).runTransaction === "function") {
    return await (db as any).runTransaction(apply);
  }
  return await apply({
    get: (ref: any) => ref.get(),
    set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
  });
}

function extractBorzoStatusSignal(borzoOrder: any): {
  rawStatus: string;
  scope: "order" | "delivery";
  event: string | null;
  deliveryObj: any;
} {
  // Documented GET /orders shape (borzo-business-api.md lines 5363-5365,
  // 5534-5542, example 5724-5798): each `points[]` entry carries its own
  // `delivery` object/null — pickup point `delivery: null`, destination point
  // `delivery: { status: ... }` (plus `courier` on active deliveries). Walk the
  // points from last to first so the drop/delivery point's status wins, and keep
  // legacy `delivery` / `deliveries` shapes only as fallbacks when no point
  // carries a non-empty delivery status.
  let pointDelivery: any;
  if (Array.isArray(borzoOrder?.points)) {
    for (let i = borzoOrder.points.length - 1; i >= 0; i--) {
      const d = borzoOrder.points[i]?.delivery;
      if (d && typeof d === "object" && typeof d.status === "string" && d.status.trim()) {
        pointDelivery = d;
        break;
      }
    }
  }

  const deliveryObj =
    pointDelivery ??
    (borzoOrder?.delivery &&
    typeof borzoOrder.delivery === "object" &&
    typeof borzoOrder.delivery.status === "string" &&
    borzoOrder.delivery.status.trim()
      ? borzoOrder.delivery
      : Array.isArray(borzoOrder?.deliveries) && borzoOrder.deliveries.length > 0
        ? borzoOrder.deliveries[borzoOrder.deliveries.length - 1]
        : borzoOrder?.delivery && typeof borzoOrder.delivery === "object"
          ? borzoOrder.delivery
          : undefined);

  const orderRaw = typeof borzoOrder?.status === "string" ? borzoOrder.status.trim() : "";
  const deliveryRaw =
    typeof deliveryObj?.status === "string" ? deliveryObj.status.trim() : "";

  const orderEvent = normalizeDispatchEvent(orderRaw, "order");
  const deliveryEvent = normalizeDispatchEvent(deliveryRaw, "delivery");

  // Terminal order statuses (`completed`, `canceled`) win if delivery status is
  // missing or non-terminal; otherwise delivery-scope statuses carry finer
  // granularity (`courier_at_pickup`, `parcel_picked_up`, `finished`, `return_*`).
  if (
    (orderEvent === "DELIVERED" || orderEvent === "RIDER_CANCELLED") &&
    deliveryEvent !== orderEvent &&
    !isUnmappedLifecycleStatus(deliveryRaw)
  ) {
    return { rawStatus: orderRaw, scope: "order", event: orderEvent, deliveryObj };
  }
  if (
    deliveryEvent === null &&
    isIgnoredDispatchEvent(deliveryRaw) &&
    orderEvent === "DRIVER_ALLOCATED"
  ) {
    return { rawStatus: orderRaw, scope: "order", event: orderEvent, deliveryObj };
  }
  if (deliveryRaw) {
    return {
      rawStatus: deliveryRaw,
      scope: "delivery",
      event: deliveryEvent,
      deliveryObj,
    };
  }
  return { rawStatus: orderRaw, scope: "order", event: orderEvent, deliveryObj };
}

function buildBorzoPollPayload(borzoOrder: any, deliveryObj: any): Record<string, any> {
  const points = Array.isArray(borzoOrder?.points) ? borzoOrder.points : [];
  const pointTrackingUrl = [...points]
    .reverse()
    .map((p: any) => (typeof p?.tracking_url === "string" ? p.tracking_url : undefined))
    .find(Boolean);

  return {
    ...borzoOrder,
    order: borzoOrder,
    ...(deliveryObj ? { delivery: deliveryObj } : {}),
    ...(borzoOrder?.tracking_url
      ? {}
      : pointTrackingUrl
        ? { tracking_url: pointTrackingUrl }
        : {}),
  };
}

function pollEventTimestampMs(
  payload: Record<string, any>,
  borzoOrder: any,
  event: string | null
): number | null {
  const primary = eventTimestampMs(payload);
  if (primary !== null) return primary;
  // Never fall back to booking/creation clocks for later lifecycle transitions
  // (e.g. parcel_picked_up / canceled), or an older booking timestamp would
  // permanently wedge the event behind lastProviderEventAtMs.
  // Documented completion clock is `order.finish_datetime` (doc line 5339:
  // `finish_datetime timestamp / null Order completion date and time.`);
  // `finished_datetime` is kept only as a legacy fixture fallback.
  const fallbackRaw =
    event === "DELIVERED"
      ? borzoOrder?.finish_datetime ?? borzoOrder?.finished_datetime
      : event === "DRIVER_ALLOCATED"
        ? borzoOrder?.courier_assigned_datetime
        : null;
  if (!fallbackRaw) return null;
  return eventTimestampMs({ order: { status_datetime: fallbackRaw } });
}

/**
 * 5-minute scheduled reconciliation for Borzo orders whose callbacks have
 * gone quiet. Read-only against the provider (`GET /api/business/1.8/orders`);
 * writes only to our Firestore order/park collections under a re-checked binding.
 */
export async function pollActiveBorzoOrdersWorker(): Promise<BorzoPollResult> {
  const result: BorzoPollResult = {
    polledCount: 0,
    updatedCount: 0,
    parkedCount: 0,
    failedCount: 0,
  };

  // Fail closed with structured log when Borzo is disabled or unconfigured.
  const apiKey = (config.borzo.apiKey || "").trim();
  const baseUrl = (config.borzo.baseUrl || "").trim();
  if (!config.borzo.enabled || !apiKey || !baseUrl) {
    const skipReason = !config.borzo.enabled
      ? "borzo_disabled"
      : !apiKey
        ? "missing_borzo_api_key"
        : "missing_borzo_base_url";
    console.info(
      "[Borzo Poll] skipped",
      JSON.stringify({ event: "dispatch.borzo_poll.skipped", reason: skipReason })
    );
    return { ...result, skipped: true, skipReason };
  }

  const now = Date.now();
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
        if (order?.dispatchProvider !== "borzo") return false;
        const providerOrderId = String(order.dispatchOrderId ?? order.borzoOrderId ?? "").trim();
        if (!providerOrderId || !isSafeDocId(providerOrderId)) return false;
        return borzoPollStaleEnough(order, now, BORZO_POLL_MIN_STALENESS_MS);
      },
      BORZO_POLL_QUERY_LIMIT
    );
  } catch (err: any) {
    console.error("[Borzo Poll] query failed:", err?.message || err);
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
    if (!isProviderDarkFailure(error)) {
      console.warn(
        `[Borzo Poll] order ${doc.id} local poll failure (not provider-dark):`,
        reason
      );
      return false;
    }
    const providerOrderId = String(order.dispatchOrderId ?? order.borzoOrderId ?? "").trim();
    const expectedNorm = normalizeProviderOrderId(providerOrderId);
    let parked = false;
    await runOrderTx(async (tx: any) => {
      const freshSnap = await tx.get(doc.ref);
      const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
      if (!fresh) return;
      if (fresh.dispatchProvider !== "borzo") return;
      const freshNorm = normalizeProviderOrderId(
        fresh.dispatchOrderId ?? fresh.borzoOrderId ?? null
      );
      if (!freshNorm || freshNorm !== expectedNorm) return;
      if (isClosedOrParked(fresh)) return;

      const failCount = Number(fresh.borzoPollCount || 0) + 1;
      const lastUpdatedMs = toMillis(fresh.updatedAt);
      const silentFor = lastUpdatedMs > 0 ? now - lastUpdatedMs : 0;
      const shouldPark =
        failCount >= BORZO_MAX_FAILED_POLLS || silentFor >= BORZO_STALE_MS;
      // Preserve updatedAt on non-parked failures so the 2h silence clock keeps
      // its true age; borzoPolledAt throttles the next poll without resetting it.
      await tx.set(
        doc.ref,
        {
          ...(shouldPark
            ? {
                deliveryStatus: "needs_review",
                needsRebook: false,
                updatedAt: nowTs(),
              }
            : { borzoPolledAt: nowTs() }),
          borzoPollCount: failCount,
          borzoLastPollError: reason,
        },
        { merge: true }
      );
      parked = shouldPark;
    });

    if (parked) {
      result.parkedCount++;
      try {
        const { captureErrorSnapshot } = await import("../../core/errors");
        await captureErrorSnapshot({
          source: "dispatch",
          severity: "high",
          message: `Borzo tracking dark for order ${doc.id} (provider poll failure) — parked for manual review, no rebook attempted`,
          orderId: doc.id,
          branchId: order.branchId,
          context: { provider: "borzo" },
        });
      } catch {
        // Snapshot best-effort.
      }
    }
    return true;
  };

  const stampNoPatchPoll = async (
    doc: any,
    expectedNorm: string | null,
    fields: Record<string, any>
  ): Promise<boolean> => {
    return await runOrderTx(async (tx: any) => {
      const freshSnap = await tx.get(doc.ref);
      const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
      if (!fresh) return false;
      if (fresh.dispatchProvider !== "borzo") return false;
      const freshNorm = normalizeProviderOrderId(
        fresh.dispatchOrderId ?? fresh.borzoOrderId ?? null
      );
      if (!freshNorm || freshNorm !== expectedNorm) return false;
      if (isClosedOrParked(fresh)) return false;
      await tx.set(
        doc.ref,
        {
          borzoPolledAt: nowTs(),
          ...fields,
        },
        { merge: true }
      );
      return true;
    });
  };

  const parkEventRow = async (
    parkId: string,
    fields: Record<string, any>
  ): Promise<void> => {
    try {
      await db
        .collection("unmatched_dispatch_events")
        .doc(parkId)
        .set(
          {
            provider: "borzo",
            status: "needs_review",
            receivedAt: nowTs(),
            ...fields,
          },
          { merge: true }
        );
    } catch (parkErr: any) {
      console.warn(
        `[Borzo Poll] park row write failed (${parkId}):`,
        parkErr?.message || parkErr
      );
    }
  };

  const pollOne = async (doc: any): Promise<"updated" | "polled"> => {
    const order = doc.data();
    const providerOrderId = String(order.dispatchOrderId ?? order.borzoOrderId ?? "").trim();
    const expectedNorm = normalizeProviderOrderId(providerOrderId);

    try {
      const borzoOrder = await getBorzoOrderStatus(providerOrderId);

      // Missing order in Borzo GET /orders response: never invent a status.
      if (!borzoOrder) {
        const stamped = await stampNoPatchPoll(doc, expectedNorm, {
          borzoLastPollError: "Borzo order not found in GET /orders",
        });
        if (stamped) {
          await parkEventRow(`brz_poll_missing_${doc.id}_${providerOrderId}`, {
            reason: "poll_order_missing",
            orderId: doc.id,
            providerOrderId,
            rawEvent: null,
          });
        }
        return "polled";
      }

      const { rawStatus, scope, event, deliveryObj } = extractBorzoStatusSignal(borzoOrder);

      // Known-inert lifecycle noise (e.g. new / available / planned / draft / delayed).
      if (!event && isIgnoredDispatchEvent(rawStatus)) {
        await stampNoPatchPoll(doc, expectedNorm, {
          borzoPollCount: 0,
          borzoLastPollError: null,
          borzoLastPulledStatus: rawStatus || null,
        });
        return "polled";
      }

      // Unmapped status (documented return_*/reattempt_* OR unknown status):
      // park truthfully, never invent a status.
      if (!event) {
        const isLifecycleUnmapped = isUnmappedLifecycleStatus(rawStatus);
        const reason = isLifecycleUnmapped ? "unmapped_lifecycle_status" : "unknown_event";
        const stamped = await stampNoPatchPoll(doc, expectedNorm, {
          borzoPollCount: 0,
          borzoLastPollError: null,
          borzoLastPulledStatus: rawStatus || null,
        });
        if (stamped) {
          await parkEventRow(`brz_poll_unmapped_${doc.id}_${providerOrderId}`, {
            reason,
            orderId: doc.id,
            providerOrderId,
            rawEvent: rawStatus || null,
          });
          if (!isLifecycleUnmapped) {
            try {
              const { captureErrorSnapshot } = await import("../../core/errors");
              await captureErrorSnapshot({
                source: "dispatch",
                severity: "medium",
                message: `Borzo poll observed unmapped status ${rawStatus || "(empty)"} for order ${doc.id} — parked without mutating order state`,
                orderId: doc.id,
                branchId: order.branchId,
                context: { provider: "borzo", providerOrderId, rawStatus: rawStatus || null },
              });
            } catch {
              // Snapshot best-effort.
            }
          }
        }
        return "polled";
      }

      const payload = buildBorzoPollPayload(borzoOrder, deliveryObj);
      const eventTs = pollEventTimestampMs(payload, borzoOrder, event);
      const driver =
        payload?.driver_details ||
        payload?.rider_details ||
        payload?.driver ||
        payload?.rider ||
        deliveryObj?.courier ||
        deliveryObj?.performer ||
        borzoOrder?.courier ||
        borzoOrder?.performer ||
        {};
      const composedDriverName =
        typeof driver?.surname === "string" &&
        driver.surname &&
        typeof driver?.name === "string"
          ? `${driver.surname} ${driver.name}`
          : undefined;
      const riderGps = extractRiderGps(payload);

      type TxResult =
        | { kind: "skip" }
        | { kind: "stale_event" }
        | { kind: "no_change" }
        | {
            kind: "updated";
            riderCancelOutcome: ReturnType<typeof computeWebhookEventPatch>["riderCancelOutcome"];
            statementFlag?: any;
          };

      const txResult = await runOrderTx<TxResult>(async (tx: any) => {
        const freshSnap = await tx.get(doc.ref);
        const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
        if (!fresh) return { kind: "skip" };
        if (fresh.dispatchProvider !== "borzo") return { kind: "skip" };
        const freshNorm = normalizeProviderOrderId(
          fresh.dispatchOrderId ?? fresh.borzoOrderId ?? null
        );
        if (!freshNorm || freshNorm !== expectedNorm) return { kind: "skip" };
        if (
          isClosedOrParked(fresh) ||
          isContainedManualReview(fresh) ||
          isActiveRiderCancelled(fresh) ||
          terminalDeliveryStatus(fresh) !== null
        ) {
          return { kind: "skip" };
        }

        // In-transaction provider clock policy (matches dispatch.webhooks.ts):
        // a pulled snapshot strictly older than the last applied event for this
        // booking must not rewind state. DELIVERED stays forward-only.
        const clockDispatchOrderId = normalizeProviderOrderId(
          fresh.dispatchOrderId ?? fresh.borzoOrderId ?? null
        );
        if (eventTs !== null && event !== "DELIVERED") {
          const stored = Number(fresh.lastProviderEventAtMs);
          const storedScope = normalizeProviderOrderId(
            fresh.lastProviderEventDispatchOrderId
          );
          const clockDecides =
            Number.isFinite(stored) &&
            Boolean(storedScope) &&
            Boolean(clockDispatchOrderId) &&
            storedScope === clockDispatchOrderId;
          if (clockDecides && eventTs < stored) {
            await tx.set(
              doc.ref,
              { borzoPolledAt: nowTs() },
              { merge: true }
            );
            return { kind: "stale_event" };
          }
        }

        const eventPatch = computeWebhookEventPatch(
          fresh,
          event,
          rawStatus,
          "borzo",
          providerOrderId,
          payload,
          driver,
          composedDriverName,
          riderGps
        );

        if (eventPatch.ignoredAfter) {
          await tx.set(
            doc.ref,
            {
              borzoPollCount: 0,
              borzoLastPollError: null,
              borzoPolledAt: nowTs(),
              borzoLastPulledStatus: rawStatus || null,
            },
            { merge: true }
          );
          return { kind: "no_change" };
        }

        let cashSettlement: Awaited<
          ReturnType<typeof applyProviderDeliveredCashSettlementInTx>
        > | null = null;
        if (event === "DELIVERED") {
          cashSettlement = await applyProviderDeliveredCashSettlementInTx(
            tx,
            fresh,
            doc.id
          );
        }

        const updatePayload: Record<string, any> = { ...eventPatch.updateData };
        // Preserve A8-2 staleness-clock discipline on cancellation containment:
        // a wind-down is not a healthy heartbeat that resets `updatedAt`.
        if (eventPatch.riderCancelOutcome) {
          delete updatePayload.updatedAt;
        }

        await tx.set(
          doc.ref,
          {
            ...updatePayload,
            ...(cashSettlement?.patch ?? {}),
            borzoLastPulledStatus: rawStatus || null,
            borzoPolledAt: nowTs(),
            borzoPollCount: 0,
            borzoLastPollError: null,
            ...(eventTs !== null
              ? {
                  lastProviderEventAtMs: eventTs,
                  lastProviderEventDispatchOrderId:
                    clockDispatchOrderId ?? String(providerOrderId),
                }
              : {}),
          },
          { merge: true }
        );

        return {
          kind: "updated",
          riderCancelOutcome: eventPatch.riderCancelOutcome,
          statementFlag: cashSettlement?.statementFlag ?? null,
        };
      });

      if (txResult.kind === "stale_event") {
        await parkEventRow(`brz_poll_stale_${doc.id}_${providerOrderId}`, {
          reason: "stale_provider_event",
          orderId: doc.id,
          providerOrderId,
          rawEvent: rawStatus || null,
        });
        return "polled";
      }

      if (txResult.kind !== "updated") {
        return "polled";
      }

      if (txResult.statementFlag) {
        logCashCompletionAfterStatement(txResult.statementFlag);
      }

      if (!txResult.riderCancelOutcome) {
        try {
          const { flushPetpoojaRiderStatusPush } = await import("../petpooja/riderStatusUpdate");
          await flushPetpoojaRiderStatusPush(doc.id).catch(() => undefined);
        } catch {
          // Best-effort post-commit push; never fail polling on rider-status flush.
        }
      }

      if (txResult.riderCancelOutcome) {
        await parkEventRow(`brz_poll_cancel_${doc.id}_${providerOrderId}`, {
          reason: "poll_provider_cancelled",
          orderId: doc.id,
          providerOrderId,
          rawEvent: rawStatus || null,
        });
        try {
          const { captureErrorSnapshot } = await import("../../core/errors");
          await captureErrorSnapshot({
            source: "dispatch",
            severity: "high",
            message: `Borzo cancelled booking ${providerOrderId.slice(0, 64)} for order ${doc.id} (observed by status polling, callback missed) — ${
              txResult.riderCancelOutcome === "carrier"
                ? "flagged for rebook"
                : "parked for manual review, no automatic rebook"
            }`,
            orderId: doc.id,
            branchId: order.branchId,
            context: {
              provider: "borzo",
              providerOrderId: providerOrderId.slice(0, 64),
              observedBy: "poll",
              cancelOutcome: txResult.riderCancelOutcome,
            },
          });
        } catch {
          // Snapshot best-effort.
        }
        try {
          const branchId = typeof order.branchId === "string" ? order.branchId : "";
          if (branchId) {
            const { dispatchFCM } = await import("../notifications/fcm.service");
            const alert = riderCancelBranchAlert(doc.id, txResult.riderCancelOutcome);
            await dispatchFCM({
              topic: `branch_${branchId}_orders`,
              title: alert.title,
              body: alert.body,
              data: {
                ...alert.data,
                provider: "borzo",
                observedBy: "poll",
              },
              purpose: "operational",
              actor: { trusted: true },
            });
          }
        } catch (err: any) {
          console.warn(
            "[Borzo Poll] branch alert for cancelled booking failed:",
            err?.message || err
          );
        }
      }

      return "updated";
    } catch (err: any) {
      console.warn(`[Borzo Poll] order ${doc.id} poll failed:`, err?.message || err);
      const countedAsProviderFailure = await recordPollFailure(
        doc,
        order,
        String(err?.message || "poll exception").slice(0, 300),
        err
      );
      if (!countedAsProviderFailure) throw err;
      return "polled";
    }
  };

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
          `[Borzo Poll] order ${doc?.id ?? "unknown"} poll task rejected (code ${classified.code ?? "unknown"}):`,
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
          message: `Borzo poll tick failed for all ${staleDocs.length} order(s) with permanent code ${sharedCode} — check rules/index/credentials`,
          context: {
            provider: "borzo",
            failedCount: result.failedCount,
            firestoreCode: sharedCode,
          },
        },
        { snapshotId: `err_borzo_poll_tick_code_${sharedCode}` }
      );
    } catch {
      // Snapshot best-effort.
    }
  }

  return result;
}
