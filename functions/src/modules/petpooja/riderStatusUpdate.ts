import { db } from "../../core/firebase";
import * as logger from "firebase-functions/logger";
import { assertLivePetpoojaContext } from "../../config/env";
import {
  getPetpoojaConfig,
  isPetpoojaEnabled,
  PetpoojaNotConfiguredError,
} from "./client";
import { loadPetpoojaStoreId } from "../branches/branchSecrets";

/**
 * Petpooja "Rider Information - Webhook" (`rider_status_update`) — §06 of
 * Petpooja_OnlineOrdering_API_v2.1.0.html (vendor doc attached 2026-12-30 by
 * Ajaysinh Solanki) + Ajay's 2026-12-14 production endpoints and 2026-12-30
 * rules email.
 *
 * Vendor rules:
 *  - Precondition (Ajay 2026-12-30): initial `save_order` MUST carry
 *    `enable_delivery: 0` (third-party courier — Borzo/Shadowfax). That disables
 *    the POS's own delivery status buttons for the order so delivery status is
 *    updated through this webhook instead of POS buttons. `orderPush.ts` already
 *    writes `enable_delivery: 0` for `isDelivery && !restaurantDelivery` and `1`
 *    for restaurant self-delivery (`dispatchType === "manual_branch_terminal"`),
 *    so this module ONLY serves `enable_delivery: 0` delivery orders.
 *  - Body credentials (`app_key`, `app_secret`, `access_token`) in JSON, plus:
 *      `order_id`          OUR client order id (same value sent as
 *                          `Order.details.orderID` — the Firestore order doc id;
 *                          schema declares `order_id` a string)
 *      `outlet_id`         Petpooja `restID` of the linked branch (sample JSON)
 *      `status`            `rider-assigned` | `rider-arrived` | `pickedup` | `delivered`
 *      `rider_data`        `{ rider_name, rider_phone_number }` (both required)
 *      `external_order_id` "" (vendor: "PetPooja Order Id [Pass this blank]")
 *  - Documented 200: `{ "code":"200", "message":"Rider status saved successfully.", "success":"success" }`
 *    Documented 400: `{ "code":"400", "message":"Order Id not found./Invalid Rider status.", "success":"failed" }`
 *    Petpooja's gateway has also historically returned an AWS SQS passthrough
 *    envelope — an SQS-only body is NEVER treated as confirmed POS acceptance.
 *  - Cancellation (`-1`) still goes through `update_order_status` (`orderCancel.ts`);
 *    this lane never sends a cancellation rider status.
 *
 * Reliability posture:
 *  - BEST-EFFORT relative to our own courier state: an order's courier status in
 *    Firestore is already committed truth; a POS rider-info failure must never
 *    fail a courier webhook 200/400 or throw into a KDS/scheduler path.
 *  - MONOTONIC + DEDUPED: per-order rank (`rider-assigned` 1 < `rider-arrived` 2 <
 *    `pickedup` 3 < `delivered` 4) persisted on the order doc. Lower/equal ranks
 *    than the last confirmed send are skipped, and a short in-flight lease stops
 *    concurrent webhook redeliveries from double-POSTing. A failed POST releases
 *    the lease WITHOUT advancing rank so a later event can retry.
 *  - Does NOT bump the order's `updatedAt` field (courier poll staleness and
 *    order-list sort read it); uses dedicated `petpoojaRider*AtMs` fields.
 */

export const PETPOOJA_RIDER_STATUS_VALUES = [
  "rider-assigned",
  "rider-arrived",
  "pickedup",
  "delivered",
] as const;

export type PetpoojaRiderStatusValue = (typeof PETPOOJA_RIDER_STATUS_VALUES)[number];

export const PETPOOJA_RIDER_STATUS_RANK: Record<PetpoojaRiderStatusValue, number> = {
  "rider-assigned": 1,
  "rider-arrived": 2,
  pickedup: 3,
  delivered: 4,
};

const IN_FLIGHT_LEASE_MS = 60_000;
const MAX_CONCURRENT_TRACKED_ORDERS = 512;
const MAX_ERROR_CHARS = 200;
/** Fresh Firestore generation marker for scoping the monotonic rider rank. */
function bookingGenerationOf(order: any): string {
  const g = order?.dispatchGeneration;
  if (g !== undefined && g !== null && String(g).trim() !== "") return String(g).trim();
  return String(order?.dispatchOrderId || order?.providerOrderId || "");
}

export interface PetpoojaRiderStatusSelection {
  status: PetpoojaRiderStatusValue;
  rank: number;
  riderName: string;
  riderPhone: string;
}

export type PetpoojaRiderEligibility =
  | { eligible: true }
  | { eligible: false; reason: string };

function cleanString(value: unknown, max = 120): string {
  return typeof value === "string" || typeof value === "number"
    ? String(value).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
    : "";
}

/**
 * Mirrors `orderPush.ts` `resolveKotType` + `restaurantDelivery`
 * (`orderPush.ts:1353,2128,2152-2153`): `isDelivery` is true only for fulfillment
 * "delivery", and `restaurantDelivery` is true only when that delivery's
 * `dispatchType === "manual_branch_terminal"`. Everything else on the delivery
 * lane carried `enable_delivery: 0` to `save_order`.
 */
export function petpoojaRiderStatusEligibility(order: any): PetpoojaRiderEligibility {
  if (!order || typeof order !== "object") {
    return { eligible: false, reason: "order_missing" };
  }
  const raw = String(order.fulfillmentType || order.orderType || order.fulfillment || "")
    .trim()
    .toLowerCase()
    .replace(/[ -]/g, "_");
  const isDelivery = raw === "delivery";
  // When `save_order` recorded the exact `enable_delivery` flag it sent to
  // Petpooja (pre-dispatch prepaid deliveries send `0`), trust that fact even
  // if the order later fell back to `manual_branch_terminal` — otherwise the
  // POS delivery buttons stay locked with no rider updates. Legacy docs without
  // `petpoojaEnableDelivery` keep the prior `dispatchType` inference.
  const stampedEnableDelivery = order.petpoojaEnableDelivery;
  const restaurantDelivery =
    stampedEnableDelivery === 1
      ? true
      : stampedEnableDelivery === 0
        ? false
        : isDelivery && String(order?.dispatchType || "") === "manual_branch_terminal";
  if (!isDelivery || restaurantDelivery) {
    // enable_delivery was 1 (self-delivery POS flow) or order is takeaway/dine-in.
    return { eligible: false, reason: "not_third_party_courier_delivery" };
  }
  if (order.petpoojaStatus === "cancelled" || order.petpoojaCancelled === true) {
    return { eligible: false, reason: "pos_order_cancelled" };
  }
  // Real POS-cancel lifecycle field written by orderCancel.ts (never
  // petpoojaStatus). Any active/completed POS cancel attempt ("pending",
  // "processing", "pending_retry", "cancelled", "pos_originated",
  // "manual_required", "failed", "blocked_configuration") refuses rider info.
  const cancelState = String(order.petpoojaCancelStatus || "").trim();
  if (cancelState && cancelState !== "not_pushed") {
    return { eligible: false, reason: `pos_cancel_state_${cancelState}` };
  }
  if (orderStatusCodeUpper(order).includes("CANCEL")) {
    return { eligible: false, reason: "order_cancelled" };
  }
  const posState = String(order.petpoojaStatus || "");
  if (
    posState === "pending_retry" ||
    posState === "failed" ||
    posState === "reconciliation_required" ||
    posState === "blocked_configuration"
  ) {
    // POS acceptance is not proven while the KOT is queued/failed/parked —
    // never push rider statuses for an order the kitchen may not have.
    return { eligible: false, reason: `kot_state_${posState}` };
  }
  const accepted =
    !!order.petpoojaOrderId ||
    order.petpoojaAcceptedNoId === true ||
    posState === "synced";
  if (!accepted) {
    return { eligible: false, reason: "kot_not_accepted_by_pos" };
  }
  return { eligible: true };
}

function orderStatusCodeUpper(order: any): string {
  const s = order?.status;
  const raw =
    (s && typeof s === "object" ? s.code : s) ?? order?.statusCode ?? order?.orderStatus ?? "";
  return cleanString(raw, 64).toUpperCase().replace(/[ -]/g, "_");
}

/**
 * Pure mapping from the FRESH committed order document to the vendor's 4 rider
 * statuses. Picks the HIGHEST rank evidenced on the order so out-of-order or
 * delayed triggers always push current truth (never regress a stage).
 * Returns null when no vendor rider status applies or rider identity is missing.
 */
export function mapOrderToPetpoojaRiderStatus(order: any): PetpoojaRiderStatusSelection | null {
  if (!order || typeof order !== "object") return null;
  const code = orderStatusCodeUpper(order);
  const deliveryStatus = String(order.deliveryStatus || "").trim().toLowerCase();
  const deliveryMirrorStatus = String(order?.delivery?.status || "").trim().toLowerCase();
  const kind = typeof order?.status?.kind === "string" ? order.status.kind : "";
  if (
    code.includes("CANCEL") ||
    deliveryStatus === "cancelled" ||
    deliveryStatus === "rider_cancelled" ||
    kind === "cancelled"
  ) {
    return null;
  }

  const riderName = cleanString(order.riderName || order?.delivery?.riderName, 80);
  const riderPhone = cleanString(order.riderPhone || order?.delivery?.riderPhone, 32);
  // Both rider_name and rider_phone_number are `required` in the vendor schema.
  // Never fabricate a phone/name: skip and let the next status-carrying event retry.
  if (!riderName || !riderPhone) return null;

  const make = (status: PetpoojaRiderStatusValue): PetpoojaRiderStatusSelection => ({
    status,
    rank: PETPOOJA_RIDER_STATUS_RANK[status],
    riderName,
    riderPhone,
  });

  // Prefer fresh deliveryStatus / delivery.status over order.status.code: on a
  // rebooked order (`dispatchBook`) `deliveryStatus` resets to "dispatched" while
  // a stale `status.code` from before may still read OUT_FOR_DELIVERY, and
  // `riderArrivedAtStore` is not reset on rebook (`delivery.status` IS reset to
  // "rider_assigned" by new allocation). Use `deliveryMirrorStatus === "at_pickup"`
  // and explicit arrival deliveryStatus values so stale flags never mislabel a
  // newly assigned rider.
  const codeFallback = !deliveryStatus;
  if (
    deliveryStatus === "delivered" ||
    deliveryMirrorStatus === "delivered" ||
    (codeFallback && code === "DELIVERED")
  ) {
    return make("delivered");
  }
  if (
    deliveryStatus === "in_transit" ||
    deliveryMirrorStatus === "in_transit" ||
    deliveryStatus === "picked_up" ||
    (codeFallback && (code === "OUT_FOR_DELIVERY" || code === "IN_TRANSIT"))
  ) {
    return make("pickedup");
  }
  if (
    deliveryMirrorStatus === "at_pickup" ||
    deliveryStatus === "driver_arrived" ||
    deliveryStatus === "rider_arrived" ||
    deliveryStatus === "at_pickup" ||
    deliveryStatus === "courier_at_pickup"
  ) {
    return make("rider-arrived");
  }
  if (
    deliveryStatus === "dispatched" ||
    deliveryStatus === "driver_allocated" ||
    deliveryStatus === "rider_assigned" ||
    deliveryMirrorStatus === "rider_assigned"
  ) {
    return make("rider-assigned");
  }
  return null;
}

export interface PetpoojaRiderBodyInput {
  orderId: string;
  outletId: string;
  status: PetpoojaRiderStatusValue;
  riderName: string;
  riderPhone: string;
  credentials: { appKey: string; appSecret: string; accessToken: string };
}

/** Exact JSON body for `rider_status_update` — `external_order_id` is always "". */
export function buildPetpoojaRiderStatusBody(input: PetpoojaRiderBodyInput): Record<string, unknown> {
  return {
    app_key: input.credentials.appKey,
    app_secret: input.credentials.appSecret,
    access_token: input.credentials.accessToken,
    order_id: String(input.orderId),
    outlet_id: String(input.outletId),
    status: input.status,
    rider_data: {
      rider_name: input.riderName,
      rider_phone_number: input.riderPhone,
    },
    external_order_id: "",
  };
}

export interface PetpoojaRiderAck {
  ok: boolean;
  message: string;
  code?: string;
}

/**
 * Strict vendor acknowledgement reader. Documented success is
 * `{"code":"200","success":"success", ...}`; explicit `"failed"`/`"0"` or a
 * 400 code vetoes any success claim. SQS envelopes (`MessageId` without our
 * documented `success`/`code`) are honestly NOT confirmed.
 */
export function readPetpoojaRiderStatusAck(httpStatus: number, body: unknown): PetpoojaRiderAck {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  if (!b) {
    return { ok: false, message: `Non-JSON body (HTTP ${httpStatus})` };
  }
  const success = b.success;
  const code = b.code;
  const explicitFail =
    success === "failed" ||
    success === "0" ||
    success === 0 ||
    code === "400" ||
    (typeof code === "number" && code >= 400);
  const okFlag =
    success === "success" ||
    success === "1" ||
    success === 1 ||
    code === "200" ||
    code === 200;
  const httpOk = httpStatus >= 200 && httpStatus < 300;
  const ok = httpOk && okFlag && !explicitFail;
  const message =
    typeof b.message === "string" && b.message.trim()
      ? cleanString(b.message, 180)
      : typeof b.MessageId === "string" || typeof b.messageId === "string"
        ? "Vendor SQS passthrough without POS rider-status confirmation"
        : `HTTP ${httpStatus}`;
  const codeStr = code !== undefined && code !== null ? String(code).slice(0, 24) : "";
  return { ok, message, ...(codeStr ? { code: codeStr } : {}) };
}

export type PetpoojaRiderPushResult =
  | { ok: true; skipped?: false; status: PetpoojaRiderStatusValue; orderId: string }
  | { ok: false; skipped: boolean; reason: string; orderId: string };

function redactSecrets(text: string, cfg: { appKey?: string; appSecret?: string; accessToken?: string }): string {
  let out = String(text || "");
  for (const s of [cfg.appSecret, cfg.accessToken, cfg.appKey]) {
    const v = String(s || "").trim();
    if (v.length >= 6) out = out.split(v).join("[redacted]");
  }
  return cleanString(out, MAX_ERROR_CHARS);
}

async function runClaimTx<T>(
  fn: (tx: { get: (ref: any) => Promise<any>; set: (ref: any, data: any, opts?: any) => Promise<any> | any }) => Promise<T>
): Promise<T> {
  if (db && typeof (db as any).runTransaction === "function") {
    return await (db as any).runTransaction(fn);
  }
  // Test shims without transactions: the same read-check-set on one ref read.
  return await fn({
    get: (ref: any) => ref.get(),
    set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
  });
}

// Bounded per-process in-flight coalescing so parallel post-commit nudges for
// the same order converge on one fresh read instead of stampeding transactions.
const inFlightIds = new Set<string>();

export function resetPetpoojaRiderInFlightForTests(): void {
  inFlightIds.clear();
}

/**
 * Push the order's current rider status to Petpooja (`rider_status_update`).
 * NEVER rejects and NEVER throws: all failures return `{ ok:false, ... }` with
 * a short non-secret `reason`. Re-reads the order fresh before claiming so the
 * monotonic rank always reflects committed truth.
 */
export async function pushPetpoojaRiderStatusForOrder(orderId: string): Promise<PetpoojaRiderPushResult> {
  const cleanOrderId = typeof orderId === "string" ? orderId.trim() : "";
  const failSkip = (reason: string): PetpoojaRiderPushResult => ({
    ok: false,
    skipped: true,
    reason,
    orderId: cleanOrderId,
  });
  const failErr = (reason: string): PetpoojaRiderPushResult => ({
    ok: false,
    skipped: false,
    reason: redactSecrets(reason, cfgForRedact),
    orderId: cleanOrderId,
  });
  let cfgForRedact: { appKey?: string; appSecret?: string; accessToken?: string } = {};

  try {
    if (!cleanOrderId || cleanOrderId.length > 200 || cleanOrderId.includes("/")) {
      return failSkip("invalid_order_id");
    }
    if (!isPetpoojaEnabled()) {
      return failSkip("petpooja_disabled");
    }
    try {
      assertLivePetpoojaContext("rider status update");
    } catch {
      return failSkip("mock_context_refused");
    }

    {
      let cfg;
      try {
        cfg = getPetpoojaConfig("riderStatus");
      } catch (err: any) {
        if (err instanceof PetpoojaNotConfiguredError || /PETPOOJA_NOT_CONFIGURED/.test(String(err?.message || ""))) {
          return failSkip("rider_url_not_configured");
        }
        return failErr(`config_refused: ${String(err?.message || err)}`);
      }
      cfgForRedact = { appKey: cfg.appKey, appSecret: cfg.appSecret, accessToken: cfg.accessToken };

      const orderRef = db.collection("orders").doc(cleanOrderId);
      const snap = await orderRef.get();
      if (!snap?.exists) return failSkip("order_not_found");
      const initialOrder = snap.data() || {};
      const eligibility = petpoojaRiderStatusEligibility(initialOrder);
      if (!eligibility.eligible) return failSkip(eligibility.reason);
      if (!mapOrderToPetpoojaRiderStatus(initialOrder)) {
        return failSkip("no_mappable_rider_status");
      }

      const branchId = cleanString(initialOrder.branchId, 120);
      if (!branchId) return failSkip("order_branch_missing");

      // Resolve linked restID via canonical branch_secrets loader (never client-supplied).
      let restId = "";
      try {
        restId = String(await loadPetpoojaStoreId(branchId) || "").trim();
      } catch {
        return failSkip("branch_secrets_read_failed");
      }
      if (!restId) return failSkip("branch_rest_id_unlinked");

      const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const currentGen = bookingGenerationOf(initialOrder);

      // CLAIM: monotonic rank PER dispatchGeneration (rebooking on a new
      // dispatchGeneration starts a fresh rank ladder so Rider 2's
      // rider-assigned is never blocked by Rider 1's rank), plus 60s in-flight lease.
      const claim = await runClaimTx(async (tx) => {
        const freshSnap = await tx.get(orderRef);
        const fresh = freshSnap?.exists ? freshSnap.data() || {} : null;
        if (!fresh) return { ok: false as const, skipped: true, reason: "order_not_found" };
        const elig = petpoojaRiderStatusEligibility(fresh);
        if (!elig.eligible) return { ok: false as const, skipped: true, reason: elig.reason };
        const target = mapOrderToPetpoojaRiderStatus(fresh);
        if (!target) return { ok: false as const, skipped: true, reason: "no_mappable_rider_status" };

        const gen = bookingGenerationOf(fresh);
        const sameGen = String(fresh.petpoojaRiderGen ?? "") === gen;
        const lastRank = sameGen ? Number(fresh.petpoojaRiderLastSentRank || 0) : 0;
        if (Number.isFinite(lastRank) && target.rank <= lastRank) {
          return { ok: false as const, skipped: true, reason: "already_sent_or_stale_rank" };
        }
        const inFlight = fresh.petpoojaRiderStatusInFlight;
        const inFlightAtMs = Number(inFlight?.atMs || 0);
        const leaseFresh =
          Number.isFinite(inFlightAtMs) &&
          Date.now() - inFlightAtMs < IN_FLIGHT_LEASE_MS &&
          String(inFlight?.gen ?? gen) === gen;
        if (leaseFresh && Number(inFlight?.rank || 0) >= target.rank) {
          return { ok: false as const, skipped: true, reason: "in_flight_lease_held" };
        }

        await tx.set(
          orderRef,
          {
            petpoojaRiderGen: gen,
            ...(sameGen ? {} : { petpoojaRiderLastSentRank: 0, petpoojaRiderSentMap: {}, petpoojaRiderLastSentStatus: "" }),
            petpoojaRiderStatusInFlight: {
              token,
              rank: target.rank,
              status: target.status,
              gen,
              atMs: Date.now(),
            },
          },
          { merge: true }
        );
        return { ok: true as const, target, gen };
      });

      if (!claim.ok) return failSkip(claim.reason);
      const { target, gen } = claim;

      let ack: PetpoojaRiderAck;
      try {
        const response = await fetch(cfg.riderStatusUrl, {
          method: "POST",
          // Credentials ride in headers and body — never follow redirects.
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
          headers: {
            "Content-Type": "application/json",
            "Content-Type-Override": "application/json",
            "app-key": cfg.appKey,
            "app-secret": cfg.appSecret,
            "access-token": cfg.accessToken,
            Content_key: cfg.appKey,
            Authorization: `Bearer ${cfg.accessToken}`,
          },
          body: JSON.stringify(
            buildPetpoojaRiderStatusBody({
              orderId: cleanOrderId,
              outletId: restId,
              status: target.status,
              riderName: target.riderName,
              riderPhone: target.riderPhone,
              credentials: {
                appKey: cfg.appKey,
                appSecret: cfg.appSecret,
                accessToken: cfg.accessToken,
              },
            })
          ),
        });
        const raw = await response.text();
        let parsed: unknown = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }
        ack = readPetpoojaRiderStatusAck(response.status, parsed);
        if (!ack.ok && !raw) ack = { ok: false, message: `HTTP ${response.status}` };
      } catch (err: any) {
        ack = {
          ok: false,
          message: `Transport error: ${redactSecrets(String(err?.message || err), cfgForRedact)}`,
        };
      }

      if (ack.ok) {
        // Commit monotonic rank ONLY when our lease token still owns the in-flight
        // lease AND generation is still ours (a superseded late POST never clears
        // a newer attempt's lease or overwrites its rank).
        let committed = false;
        try {
          await runClaimTx(async (tx) => {
            const curSnap = await tx.get(orderRef);
            const cur = curSnap?.exists ? curSnap.data() || {} : {};
            if (!cur.petpoojaRiderStatusInFlight || cur.petpoojaRiderStatusInFlight.token !== token) return null;
            if (String(cur.petpoojaRiderGen ?? gen) !== gen) return null;
            const curLastRank = Number(cur.petpoojaRiderLastSentRank || 0);
            const nextRank = Math.max(curLastRank, target.rank);
            const prevMap = (cur.petpoojaRiderSentMap && typeof cur.petpoojaRiderSentMap === "object") ? cur.petpoojaRiderSentMap : {};
            const nextMap: Record<string, boolean> = { ...prevMap };
            for (const [st, r] of Object.entries(PETPOOJA_RIDER_STATUS_RANK)) {
              if (r <= nextRank) nextMap[st] = true;
            }
            await tx.set(
              orderRef,
              {
                petpoojaRiderLastSentRank: nextRank,
                petpoojaRiderLastSentStatus: nextRank === target.rank ? target.status : (cur.petpoojaRiderLastSentStatus || target.status),
                petpoojaRiderSentMap: nextMap,
                petpoojaRiderLastSentAtMs: Date.now(),
                petpoojaRiderStatusInFlight: null,
                petpoojaRiderPendingRetry: false,
                petpoojaRiderLastError: "",
              },
              { merge: true }
            );
            committed = true;
            return null;
          });
        } catch (commitErr: any) {
          // Best-effort token-checked lease release so a transient commit
          // failure does not hold the in-flight lease for 60s.
          try {
            await runClaimTx(async (tx) => {
              const curSnap = await tx.get(orderRef);
              const cur = curSnap?.exists ? curSnap.data() || {} : {};
              if (!cur.petpoojaRiderStatusInFlight || cur.petpoojaRiderStatusInFlight.token !== token) return null;
              await tx.set(
                orderRef,
                {
                  petpoojaRiderStatusInFlight: null,
                  petpoojaRiderPendingRetry: true,
                  petpoojaRiderLastError: redactSecrets(`commit_tx_failed: ${commitErr?.message || commitErr}`, cfgForRedact),
                },
                { merge: true }
              );
              return null;
            });
          } catch {
            // Best-effort release only; original commit error surfaced below.
          }
          throw commitErr;
        }
        if (!committed) {
          return failSkip("lease_superseded_by_newer_attempt");
        }
        logger.info(
          `[Petpooja Rider Status] order ${cleanOrderId} -> ${target.status} confirmed (restID ${restId})`
        );
        return { ok: true, status: target.status, orderId: cleanOrderId };
      }

      // Failed POST: release OUR in-flight lease (token-checked in tx) WITHOUT
      // advancing rank so retry works; never clobber a newer attempt's lease.
      const codeNum = ack.code && /^\d+$/.test(ack.code) ? Number(ack.code) : NaN;
      const retryableFailure =
        !ack.code ||
        codeNum === 429 ||
        (Number.isFinite(codeNum) && codeNum >= 500) ||
        /transport error|sqs passthrough|order id not found/i.test(ack.message || "");
      await runClaimTx(async (tx) => {
        const curSnap = await tx.get(orderRef);
        const cur = curSnap?.exists ? curSnap.data() || {} : {};
        if (!cur.petpoojaRiderStatusInFlight || cur.petpoojaRiderStatusInFlight.token !== token) return null;
        await tx.set(
          orderRef,
          {
            petpoojaRiderStatusInFlight: null,
            petpoojaRiderPendingRetry: retryableFailure,
            petpoojaRiderLastError: redactSecrets(ack.message || "unconfirmed", cfgForRedact),
          },
          { merge: true }
        );
        return null;
      });
      logger.warn(
        `[Petpooja Rider Status] order ${cleanOrderId} status ${target.status} NOT confirmed: ${redactSecrets(ack.message, cfgForRedact)}`
      );
      return failErr(`vendor_refused: ${ack.message}`);
    }
  } catch (err: any) {
    return failErr(`unexpected: ${String(err?.message || err)}`);
  }
}

// Per-order coalescing drain: multiple nudges arriving while one POST is in
// flight collapse into at most a couple of follow-up fresh-read passes rather
// than dropping the terminal `delivered` nudge behind an in-flight `pickedup`.
const dirtyOrders = new Set<string>();
const runningWorkers = new Map<string, Promise<PetpoojaRiderPushResult>>();
const waitingCallers = new Map<string, number>();

export function resetPetpoojaRiderQueueForTests(): void {
  dirtyOrders.clear();
  runningWorkers.clear();
  waitingCallers.clear();
  resetPetpoojaRiderInFlightForTests();
}

/**
 * Awaitable coalesced flush of the order's current rider status. Every caller
 * that `await`s the running worker is guaranteed at least one pass started
 * AFTER its own nudge was registered (so a `delivered` nudge arriving during a
 * `pickedup` POST triggers a fresh read of the latest status). Bounded to 4
 * passes per worker; if a nudge arrives during pass 4, waiters re-invoke a
 * fresh pass instead of dropping the nudge or leaking `id` in `dirtyOrders`.
 */
export async function flushPetpoojaRiderStatusPush(
  orderId: string | undefined | null
): Promise<PetpoojaRiderPushResult> {
  const id = typeof orderId === "string" ? orderId.trim() : "";
  if (!id || !isPetpoojaEnabled()) {
    return { ok: false, skipped: true, reason: !id ? "invalid_order_id" : "petpooja_disabled", orderId: id };
  }
  if (dirtyOrders.size >= MAX_CONCURRENT_TRACKED_ORDERS && !dirtyOrders.has(id) && !runningWorkers.has(id)) {
    return { ok: false, skipped: true, reason: "queue_cap", orderId: id };
  }
  dirtyOrders.add(id);
  while (true) {
    const running = runningWorkers.get(id);
    if (running) {
      waitingCallers.set(id, (waitingCallers.get(id) ?? 0) + 1);
      try {
        await running.catch(() => undefined);
      } finally {
        const remaining = (waitingCallers.get(id) ?? 1) - 1;
        if (remaining <= 0) waitingCallers.delete(id);
        else waitingCallers.set(id, remaining);
      }
      if (!dirtyOrders.has(id)) {
        return { ok: false, skipped: true, reason: "coalesced_into_running_pass", orderId: id };
      }
      continue;
    }
    const worker = (async (): Promise<PetpoojaRiderPushResult> => {
      let last: PetpoojaRiderPushResult = { ok: false, skipped: true, reason: "not_run", orderId: id };
      try {
        for (let i = 0; i < 4 && dirtyOrders.delete(id); i += 1) {
          last = await pushPetpoojaRiderStatusForOrder(id);
        }
        return last;
      } finally {
        runningWorkers.delete(id);
        if (!waitingCallers.has(id)) {
          dirtyOrders.delete(id);
        }
      }
    })();
    runningWorkers.set(id, worker);
    return await worker;
  }
}

/**
 * Non-blocking post-commit nudge for fire-and-forget callers. Prefer
 * `flushPetpoojaRiderStatusPush` (awaited at post-commit points so Cloud Run
 * never drops background CPU work after the webhook ack).
 */
export function schedulePetpoojaRiderStatusPush(orderId: string | undefined | null): void {
  if (typeof orderId !== "string" || !orderId.trim()) return;
  if (!isPetpoojaEnabled()) return;
  void flushPetpoojaRiderStatusPush(orderId.trim()).catch(() => {
    // Never reject — helper handles errors internally.
  });
}
