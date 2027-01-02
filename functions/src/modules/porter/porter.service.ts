import * as crypto from "crypto";
import { db } from "../../core/firebase";
import { config, assertLiveDispatchContext } from "../../config/env";
import { extractRiderGps } from "../dispatch/dispatch.webhooks";
import { ACTIVE_DELIVERY_STATUSES, hasOwnedLiveBooking } from "../dispatch/types";
import {
  buildPendingCancelWrite,
  dispatchCancelUnconfirmedError,
  pendingCancelBlocking,
} from "../dispatch/dispatch.cancelPending";
import { ACTIVE_SCAN_PAGE, scanActiveDocuments } from "../dispatch/activeScan";
import {
  timingSafeEqual,
  verifyPorterWebhookSignature,
  computeHmacSha256,
  getOtpHmacSecret,
  isSafeDocId,
} from "../../core/security";
import { captureErrorSnapshot } from "../../core/errors";
import { porterWebhookEnvelopeSchema } from "../../core/validation";
import { assertOrderBranchAccess, type StaffCaller } from "../../core/middleware";
import { assertOnlineOrderPaid } from "../orders/paymentGate";
import { isCourierCashDelivery } from "../dispatch/providers/cashCollection";
import { sanitizeTrackingUrl } from "../dispatch/providers/shared";
import { mintCashDeliveryOtp } from "../orders/deliveryOtp";
import { applyProviderDeliveredCashSettlementInTx } from "../orders/settlements/providerDeliveredCash";
import { logCashCompletionAfterStatement } from "../settlements/cashCompletion";
export { verifyDeliveryOtp, OTP_MAX_ATTEMPTS, OTP_LOCKOUT_MS, type VerifyDeliveryOtpParams } from "../orders/deliveryHandover.service";
import {
  dropContactMissingError,
  persistResolvedCustomerPhone,
  resolveDropContact,
} from "../dispatch/dropContact";
import {
  dropGpsMissingError,
  isRealCoordinatePair,
  pickupGpsMissingError,
  resolvePickupCoordinates,
} from "../../core/utils/pickupCoords";
import {
  calculateHaversineDistanceKm,
  calculatePorterFare,
  estimatePickupMinutes,
} from "../../core/geo";
import { FieldValue } from "firebase-admin/firestore";
import type { DocumentReference } from "firebase-admin/firestore";

export interface PorterQuoteParams {
  pickupLat?: number;
  pickupLng?: number;
  dropLat?: number;
  dropLng?: number;
  customerName?: string;
  customerPhone?: string;
}

export interface PorterQuoteResult {
  estimatedDistanceKm: number;
  estimatedFare: number;
  estimatedPickupMinutes: number;
  vehicleType: string;
  quoteId: string;
  source: string;
  /**
   * True when `estimatedPickupMinutes` is a LOCAL estimate because Porter sent
   * no ETA. Absent/false means the number is Porter's own.
   */
  etaEstimated?: boolean;
  validForSeconds: number;
  expiresAt: number;
}

/**
 * Coerce a provider-supplied field to a finite, non-negative number.
 * Returns null for anything else (missing, "", "N/A", NaN, Infinity, negative)
 * so a caller can FAIL CLOSED instead of propagating an invented value.
 */
function finiteProviderNumber(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Quotes are only priceable when BOTH ends of the trip are real GPS. Refuses
 * (typed 400) otherwise — a quote produced from a missing or invented pin is a
 * price for a trip nobody requested, and every caller downstream (checkout fee,
 * order draft, payment intent) treats a returned fare as chargeable.
 *
 * Uses the same numeric contract as dispatch (`isRealCoordinatePair`: finite,
 * in-range, not null island), so a quote can never be priced from a pair the
 * booking path would reject.
 */
function requireQuoteCoordinates(params: PorterQuoteParams): {
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
} {
  const missing: string[] = [];
  if (!isRealCoordinatePair(params.pickupLat, params.pickupLng)) {
    missing.push("pickupLat/pickupLng");
  }
  if (!isRealCoordinatePair(params.dropLat, params.dropLng)) {
    missing.push("dropLat/dropLng");
  }
  if (missing.length > 0) {
    const err: any = new Error(
      `Porter quote requires real pickup and drop GPS — missing or unusable ${missing.join(
        " and "
      )}. Quote again with both pins resolved; no fare is produced without them.`
    );
    err.statusCode = 400;
    err.code = "PORTER_QUOTE_GPS_MISSING";
    err.missing = missing;
    throw err;
  }
  return {
    pickupLat: Number(params.pickupLat),
    pickupLng: Number(params.pickupLng),
    dropLat: Number(params.dropLat),
    dropLng: Number(params.dropLng),
  };
}

/**
 * Calculates live Porter delivery fare quote based on pickup & drop GPS with 10-minute fee lock TTL.
 */
export async function getDeliveryQuote(params: PorterQuoteParams): Promise<PorterQuoteResult> {
  // Porter is RETIRED (opt-in). The direct /porter/quote route bypassed the
  // booking guard, so a retired carrier could still be quoted (and billed)
  // while the customer-facing fan-out treated it as disabled. Fail closed
  // before any GPS, credential, mock, or provider work.
  if (!config.porter.enabled) {
    const retired: any = new Error(
      "Porter is retired as a delivery partner. Use Borzo, Shadowfax, or assign an in-house rider instead."
    );
    retired.statusCode = 409;
    retired.code = "PORTER_RETIRED";
    throw retired;
  }

  // ZERO-FAKE fare: the previous version defaulted any missing pin to a fixed
  // Ahmedabad coordinate and returned the resulting hop in the SAME shape as a
  // real quote, distinguished only by a soft "estimate" flag — so a caller
  // that ignored the flag charged a fare for a trip nobody requested. There is
  // no fallback pin left anywhere in this path: missing GPS is a typed 400.
  const { pickupLat, pickupLng, dropLat, dropLng } = requireQuoteCoordinates(params);

  const estimatedDistanceKm = calculateHaversineDistanceKm(
    pickupLat,
    pickupLng,
    dropLat,
    dropLng
  );

  const TTL_SECONDS = 600; // 10 minutes fee lock
  const expiresAt = Date.now() + TTL_SECONDS * 1000;

  if (!config.mock.porterDispatch) {
    // Fail-closed: require live API key when mock is disabled
    if (!config.porter.apiKey) {
      const err: any = new Error("Porter API key not configured — cannot fetch live quote");
      err.statusCode = 503;
      throw err;
    }
    if (!config.porter.customerId) {
      const err: any = new Error("Porter Customer ID not configured — cannot fetch live quote");
      err.statusCode = 503;
      throw err;
    }
    if (!config.porter.webhookSecret) {
      const err: any = new Error("Porter webhook secret not configured — cannot verify webhooks");
      err.statusCode = 503;
      throw err;
    }

    try {
      const response = await fetch(`${config.porter.baseUrl}/v1/orders/quote`, {
              method: "POST",
              // Loop: hung gateway held the function until platform timeout.
              signal: AbortSignal.timeout(15_000),
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.porter.apiKey,
        },
        body: JSON.stringify({
          pickup_details: { lat: pickupLat, lng: pickupLng },
          drop_details: { lat: dropLat, lng: dropLng },
          vehicle_type: "2_WHEELER",
        }),
      });

      if (response.ok) {
        const data = await response.json();
        // Money truth: a LIVE quote must carry a finite, non-negative fare from
        // the provider. The previous `data.fare || calculatePorterFare(...)`
        // invented a local rate-card fare and returned it labelled
        // "porter_api_live"; a non-numeric value (e.g. "N/A") also passed
        // straight through. Both put an unverified number in front of checkout,
        // and a non-finite fare then made the DR7 fare-confirm comparison see
        // NaN (so the drift gate silently opened). Fail closed instead - never
        // invent a live fare.
        const fare = finiteProviderNumber(data.fare);
        if (fare === null) {
          const err: any = new Error(
            "Porter API returned no usable fare - refusing to invent a live quote"
          );
          err.statusCode = 503;
          throw err;
        }
        const providerDistance = finiteProviderNumber(data.distance);
        const providerEta = finiteProviderNumber(data.eta);
        return {
          estimatedDistanceKm: providerDistance ?? estimatedDistanceKm,
          estimatedFare: fare,
          estimatedPickupMinutes: providerEta ?? estimatePickupMinutes(),
          // Provider data vs our local estimate - never silently the same thing.
          etaEstimated: providerEta === null,
          vehicleType: "2-Wheeler (Bike Express)",
          quoteId: data.quote_id || `QTE-PRTR-${Date.now()}`,
          source: "porter_api_live",
          validForSeconds: TTL_SECONDS,
          expiresAt,
        };
      }
      // Non-OK response from Porter API - fail closed
      const errorText = await response.text().catch(() => "");
      const err: any = new Error(`Porter API error ${response.status}: ${errorText}`);
      err.statusCode = 503;
      throw err;
    } catch (err: any) {
      // Network or timeout error - fail closed, don't fall back to rate card
      console.error("[Porter Quote] Live quote failed:", err?.message || err);
      throw err;
    }
  }

  // Mock mode enabled - return estimate with clear labeling
  const estimatedFare = calculatePorterFare(estimatedDistanceKm);

  return {
    estimatedDistanceKm,
    estimatedFare,
    estimatedPickupMinutes: estimatePickupMinutes(),
    // The rate card is ours end to end, so the ETA is unambiguously local.
    etaEstimated: true,
    vehicleType: "2-Wheeler (Bike Express)",
    quoteId: `QTE-PRTR-${Math.floor(10000 + Math.random() * 90000)}`,
    source: "porter_standard_rate_card",
    validForSeconds: TTL_SECONDS,
    expiresAt,
  };
}

/**
 * Normalizes Porter webhook event names across standard Porter API events and aliases.
 */
export function normalizePorterEvent(event: string | undefined | null): string {
  if (!event) return "UNKNOWN";
  const e = String(event).toUpperCase().trim();
  if (["ASSIGNED", "DRIVER_ALLOCATED", "ALLOCATED", "DRIVER_ASSIGNED"].includes(e)) {
    return "DRIVER_ALLOCATED";
  }
  if (["ARRIVED_AT_PICKUP", "ARRIVED_PICKUP", "AT_STORE", "ARRIVED"].includes(e)) {
    return "ARRIVED_AT_PICKUP";
  }
  if (["IN_TRANSIT", "STARTED_DELIVERY", "PICKED_UP", "OUT_FOR_DELIVERY", "DISPATCHED"].includes(e)) {
    return "STARTED_DELIVERY";
  }
  if (["DELIVERED", "COMPLETED", "DROP_COMPLETED"].includes(e)) {
    return "DELIVERED";
  }
  if (["CANCELLED", "RIDER_CANCELLED", "FAILED_DELIVERY", "NO_RIDERS_FOUND", "REJECTED"].includes(e)) {
    return "RIDER_CANCELLED";
  }
  return e;
}

/** Normalized provider booking id (leading-zero-insensitive for numerics). */
function normPorterBookingId(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v).trim();
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, "") : s;
}

/**
 * Ownership fence shared by webhook + poller: the order's CURRENT binding
 * (porterOrderId + dispatchOrderId) must name THIS booking, and the bound
 * provider must be Porter or unbound. A superseded/rebooked order fails here.
 */
function porterOwnsBooking(order: any, callbackBookingIdRaw: unknown): boolean {
  const callbackBookingId = normPorterBookingId(callbackBookingIdRaw);
  if (callbackBookingId === "") return false;
  const ownedIds = [normPorterBookingId(order?.porterOrderId), normPorterBookingId(order?.dispatchOrderId)].filter(
    (id) => id !== ""
  );
  if (ownedIds.length === 0 || !ownedIds.every((id) => id === callbackBookingId)) return false;
  const boundProvider = typeof order?.dispatchProvider === "string" ? order.dispatchProvider : "";
  return boundProvider === "" || boundProvider === "porter";
}

function porterCustomerCancelled(order: any): boolean {
  const statusRaw = order?.status;
  const statusCode =
    typeof statusRaw === "string"
      ? statusRaw.trim().toUpperCase()
      : typeof statusRaw?.code === "string"
        ? statusRaw.code.trim().toUpperCase()
        : "";
  const kind =
    typeof statusRaw?.kind === "string" ? statusRaw.kind.trim().toLowerCase() : "";
  return (
    order?.customerCancelled === true ||
    statusCode === "CANCELLED" ||
    statusCode === "CANCELED" ||
    kind === "cancelled"
  );
}

export type PorterCancelAlert = "carrier" | "customer" | "returned" | "unverified";

/**
 * Cancellation cause classification shared by webhook + poller (identical
 * regexes/priority): customer/returned/unverified park for manual review;
 * ONLY an explicit carrier cause (incl. a NO_RIDERS_FOUND status, which by
 * definition faults the carrier) may auto-rebook.
 */
function classifyPorterCancellation(
  currentOrder: any,
  payload: any,
  rawStatus?: unknown
): { cancelAlert: PorterCancelAlert; reason: string } {
  const customerCancelled = porterCustomerCancelled(currentOrder);
  const firstNonEmpty = (...candidates: any[]): string | undefined =>
    candidates.find((c) => typeof c === "string" && c.trim());
  const rawReason =
    firstNonEmpty(payload?.reason, payload?.reason_text, payload?.cancellation_reason, payload?.cancellationReason) ||
    "";
  const reasonText = rawReason.replace(/[\s_-]+/g, " ");
  const customerReason =
    /\b(customer|client|buyer|consumer)\b/i.test(reasonText) &&
    /cancel|no.?show|not available/i.test(reasonText);
  const returnedReason = /\b(return(ed|ing)?|rts)\b/i.test(reasonText);
  const carrierReason =
    /\b(no riders?|no couriers?|no drivers?)\b/i.test(reasonText) ||
    /\b(rider|courier|driver|captain)\b.{0,40}\b(cancel|unavailable|busy|rejected|refused|no.?show|did not)\b/i.test(
      reasonText
    ) ||
    String(rawStatus ?? "").toUpperCase().trim() === "NO_RIDERS_FOUND";
  const cancelAlert: PorterCancelAlert =
    customerCancelled || customerReason
      ? "customer"
      : returnedReason
        ? "returned"
        : carrierReason
          ? "carrier"
          : "unverified";
  const reason =
    rawReason ||
    (cancelAlert === "customer"
      ? "Delivery cancelled by customer"
      : cancelAlert === "returned"
        ? "Parcel returned to seller"
        : cancelAlert === "unverified"
          ? "Cancellation reason not provided by the provider — manual review required"
          : "Driver cancelled dispatch");
  return { cancelAlert, reason };
}

/**
 * Terminal/wind-down guard shared by the poller's transactional writes.
 * A customer-cancelled order blocks every NON-cancel poll: a pre-cancel GET
 * result (e.g. STARTED_DELIVERY) must not rewrite status after the cancel.
 * Cancel polls stay allowed so they can park the order for review.
 */
function porterPollGuardBlocks(
  order: any,
  opts?: { allowCustomerCancelled?: boolean }
): boolean {
  if (!opts?.allowCustomerCancelled && porterCustomerCancelled(order)) return true;
  if (porterTerminalStatus(order)) return true;
  const ds = typeof order?.deliveryStatus === "string" ? order.deliveryStatus : "";
  return (
    ds === "delivered" ||
    ds === "cancelled" ||
    ds === "rider_cancelled" ||
    ds === "needs_review" ||
    ds === "needs_reconciliation" ||
    order?.dispatchStatus === "needs_reconciliation" ||
    order?.porterDispatchStatus === "needs_reconciliation"
  );
}

/** Pending-claim lease: a crash between claim and POST must not park the
 * order in dispatch_pending forever (every future book would 202). */
const PORTER_DISPATCH_CLAIM_TTL_MS = 10 * 60 * 1000;

function porterClaimFreshMs(claimedAt: any): number {
  // Numeric local-clock lease (never a serverTimestamp sentinel: it has no
  // toMillis on a fast re-read, which read as 0 and caused instant false
  // takeover — a second booking while the winner was still in-flight).
  if (typeof claimedAt === "number" && Number.isFinite(claimedAt)) return claimedAt;
  return claimedAt && typeof claimedAt.toMillis === "function" ? claimedAt.toMillis() : 0;
}

function dispatchInProgressError(): Error {
  // Immediate 202 (no blocking poll): the client retries book/rebook with the
  // same order — by then the winning tap has settled. Posting our own booking
  // here is exactly the double-book this guards.
  const retry: any = new Error(
    "Dispatch already in progress for this order — please retry in a couple of seconds (no second rider will be booked)."
  );
  retry.statusCode = 202;
  retry.code = "DISPATCH_IN_PROGRESS";
  retry.retryAfterMs = 2000;
  return retry;
}

// ---------------------------------------------------------------------------
// In-house (branch terminal) assignment ownership
// ---------------------------------------------------------------------------

/**
 * Persisted marker of an in-house rider assignment made from the branch POS.
 * Cross-path exclusion keys off THIS marker plus an active delivery status, so
 * a provider claim can never be layered on top of a live manual assignment.
 * `dispatch.router.ts` carries the same predicate (importing this module from
 * the router would invert the provider-adapter dependency).
 */
const MANUAL_BRANCH_DISPATCH_TYPE = "manual_branch_terminal";

/** The order is currently owned by an in-house rider (active, no lease). */
function isManualBranchAssignmentActive(order: any): boolean {
  return (
    order?.dispatchType === MANUAL_BRANCH_DISPATCH_TYPE &&
    (ACTIVE_DELIVERY_STATUSES as readonly string[]).includes(order?.deliveryStatus || "")
  );
}

/**
 * Active status + any provider binding means an external dispatch owns the
 * order. A released binding is nulled by the teardown paths, so those orders
 * stay assignable in-house.
 */
function hasActiveProviderBinding(order: any): boolean {
  if (hasOwnedLiveBooking(order)) return true;
  const active = (ACTIVE_DELIVERY_STATUSES as readonly string[]).includes(
    order?.deliveryStatus || ""
  );
  if (!active) return false;
  return Boolean(
    order?.dispatchProvider ||
      order?.dispatchOrderId ||
      order?.porterOrderId ||
      order?.borzoOrderId ||
      order?.shadowfaxOrderId
  );
}

/** Every provider-order id an order can still present to a webhook/poller. */
const PROVIDER_ORDER_ID_FIELDS = [
  "dispatchOrderId",
  "porterOrderId",
  "borzoOrderId",
  "shadowfaxOrderId",
] as const;

/**
 * Provider-order ids that were never released. A teardown nulls all of these
 * (`buildReleasedBindingWrite` in dispatch.router); anything left here is a
 * binding the providers can still resolve to THIS order, whatever the local
 * deliveryStatus currently says. `null`/blank is a released/absent binding.
 */
function unresolvedProviderOrderIds(order: any): string[] {
  return PROVIDER_ORDER_ID_FIELDS.filter((field) => {
    const value = order?.[field];
    return value !== null && value !== undefined && String(value).trim() !== "";
  });
}

/**
 * Canonical terminal proof: deliveryStatus delivered/cancelled OR the
 * canonical status object marked terminal/completed. The deliveryStatus
 * sidecar can still read "confirmed"/"ready" after a finished order, so every
 * claim path must consult the canonical object too. Parses canonical object,
 * code-only object, and legacy bare-string status shapes consistently with
 * dispatch.router.terminalDeliveryStatus.
 */
function porterTerminalStatus(order: any): string | null {
  const statusRaw = order?.status;
  const statusCode =
    typeof statusRaw === "string"
      ? statusRaw.trim().toUpperCase()
      : typeof statusRaw?.code === "string"
        ? statusRaw.code.trim().toUpperCase()
        : "";
  const kind =
    typeof statusRaw?.kind === "string" ? statusRaw.kind.trim().toLowerCase() : "";
  // Cancelled first, so a cancelled code defeats any delivered/completed leg.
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

function isFreshGenericDispatchClaim(order: any): boolean {
  return (
    order?.dispatchStatus === "dispatch_pending" &&
    Date.now() - porterClaimFreshMs(order?.dispatchClaimedAt) < PORTER_DISPATCH_CLAIM_TTL_MS
  );
}

function isFreshPorterDispatchClaim(order: any): boolean {
  return (
    order?.porterDispatchStatus === "dispatch_pending" &&
    Date.now() - porterClaimFreshMs(order?.porterDispatchClaimedAt) < PORTER_DISPATCH_CLAIM_TTL_MS
  );
}

/**
 * Any pending claim lease, fresh or expired. An expired lease is NOT proof the
 * remote booking never happened (the crash may have landed after the POST), so
 * the in-house path refuses both and never "releases" a claim it cannot cancel
 * at the provider.
 */
function hasPendingDispatchClaim(order: any): boolean {
  return (
    order?.dispatchStatus === "dispatch_pending" ||
    order?.porterDispatchStatus === "dispatch_pending"
  );
}

function manualAssignmentLockedError(deliveryStatus: string): Error {
  const err: any = new Error(
    `This order is already ${deliveryStatus} — dispatch is locked. Use the order timeline for post-delivery actions.`
  );
  err.statusCode = 409;
  err.code = "DISPATCH_LOCKED";
  return err;
}

function manualAssignmentConflictError(message: string): Error {
  const err: any = new Error(message);
  err.statusCode = 409;
  err.code = "DISPATCH_EXISTS";
  return err;
}

function manualAssignmentClaimStaleError(): Error {
  const err: any = new Error(
    "A dispatch attempt for this order started but never completed. Its remote booking may still be live, so it cannot be assumed cancelled — reconcile it with the provider, then release the dispatch before assigning an in-house rider."
  );
  err.statusCode = 409;
  err.code = "DISPATCH_CLAIM_STALE";
  return err;
}

function manualAssignmentReconciliationError(): Error {
  const err: any = new Error(
    "This order has a provider booking awaiting reconciliation — a remote rider may already be on the way. Reconcile the booking before assigning an in-house rider."
  );
  err.statusCode = 409;
  err.code = "DISPATCH_RECONCILIATION_REQUIRED";
  return err;
}

function orderMissingError(orderId: string): Error {
  const err: any = new Error(`Order ${orderId} not found`);
  err.statusCode = 404;
  err.code = "ORDER_NOT_FOUND";
  return err;
}

/** Drops undefined values — Firestore rejects them inside any write payload. */
function definedFields(o: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/**
 * The phone the courier is given for the pickup: the branch's own number as
 * snapshotted onto the order at creation (`store.phone` — a required field of the
 * client's OrderStoreSnapshot), then the legacy `branchPhone` alias. The live
 * payload used to end this chain in a hardcoded literal, and then in the
 * CUSTOMER's number — neither is the branch, so a courier with a question rang a
 * stranger (audit 2026-10-17 findings 4/5). The customer bridge was removed on
 * review: a pre-snapshot order that has no branch number now sends no pickup
 * contact instead of a different person's number, so backfill `store.phone` on
 * any order created before the snapshot existed.
 */
export function resolvePickupContactPhone(
  order: Record<string, any> | undefined
): string | undefined {
  const o = order || {};
  return o.store?.phone || o.branchPhone || undefined;
}

/**
 * The delivery address shipped in the Porter payload, taken from the order's real
 * address snapshot only. `OrderAddressSnapshot.city/state/pincode` are REQUIRED
 * client fields, so a real order always carries them — the old inline defaults
 * (Ahmedabad / Gujarat / 380015) invented a locality, so a drop pin in another
 * city was labelled Ahmedabad on a live booking (audit 2026-10-17, finding 6
 * class, drop side). An absent field stays empty; the real lat/lng pin still
 * carries the position.
 */
export function resolveDropAddress(drop: Record<string, any> | undefined): {
  house: string;
  street: string;
  city: string;
  state: string;
  pincode: string;
} {
  const d = drop || {};
  return {
    house: d.house || d.flat || d.line1 || "",
    street: d.street || d.full || d.line2 || d.landmark || "",
    city: d.city || "",
    state: d.state || "",
    pincode: d.pincode || "",
  };
}

function storedDispatchSummary(d: any): any {
  return {
    porterOrderId: d.porterOrderId,
    riderName: d.riderName,
    riderPhone: d.riderPhone,
    riderVehicleNumber: d.riderVehicleNumber,
    trackingUrl: d.riderTrackingUrl,
    status: "dispatched",
    dispatchSource: d.dispatchSource,
    geoSource: d.dispatchGeoSource,
    reused: true as const,
  };
}

function porterReconciliationRequiredError(): Error {
  const err: any = new Error(
    "This order has a Porter booking awaiting reconciliation — the previous create-order outcome is uncertain and a rider may already be booked. Reconcile it with Porter before booking again."
  );
  err.statusCode = 409;
  err.code = "DISPATCH_RECONCILIATION_REQUIRED";
  return err;
}

/**
 * 4xx statuses that do NOT prove a clean refusal: the request timed out
 * server-side (408), collided with an existing booking (409), is only
 * conditionally accepted (425), or was rate-limited (429). None of these is
 * evidence the order was not created, so none may read as retryable.
 */
const PORTER_ACCIDENTAL_4XX = new Set([408, 409, 425, 429]);

/**
 * The ONLY retryable create failure on the direct path: Porter returned a
 * 4xx (attached as `httpStatus` by the create branch) that is not accidental
 * — a proven refusal, so no booking exists and staff may retry safely.
 * Everything else — 5xx/gateway faults, timeouts/aborts, unparseable
 * responses, transport failures and unknown throws — leaves creation
 * unproven and must park as needs_reconciliation (parity with the F08
 * adapter classifier in porter.adapter.ts).
 */
function isProvenPorterCreateRefusal(err: any): boolean {
  const status = err?.httpStatus;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    !PORTER_ACCIDENTAL_4XX.has(status)
  );
}

/** Normalises an uncertain create outcome to the ambiguous shape every
 *  consumer (adapter, router, staff retry guards) already parks on. The
 *  original throwable rides along as a non-enumerable `cause`. */
function porterCreateUncertainError(err: any): any {
  if (err?.code === "PROVIDER_BOOK_AMBIGUOUS") return err;
  const detail = typeof err?.message === "string" && err.message.trim() ? err.message.trim() : "";
  const wrapped: any = new Error(
    `Porter create-order outcome is uncertain — the booking may already exist; reconcile before any retry${detail ? ` (${detail})` : ""}`
  );
  wrapped.statusCode = 502;
  wrapped.code = "PROVIDER_BOOK_AMBIGUOUS";
  if (typeof err?.httpStatus === "number") wrapped.httpStatus = err.httpStatus;
  Object.defineProperty(wrapped, "cause", {
    value: err,
    enumerable: false,
    configurable: true,
  });
  return wrapped;
}

/**
 * Per-order dispatch gate (B2-S1): returns a stored summary for idempotent
 * replay, throws 202 on a fresh competing claim, or claims dispatch_pending
 * and returns null (caller proceeds to POST). Claim-then-work inside a
 * transaction when available; read-check + direct claim on shims without it.
 */
async function claimPorterDispatch(orderDoc: any, order: any): Promise<any | null> {
  // `driver_allocated` is an ACTIVE status (ACTIVE_DELIVERY_STATUSES) and the
  // cancel path below treats it as a live Porter booking. Omitting it here
  // made the idempotent-replay check miss a live allocated booking, so a
  // repeat tap claimed dispatch_pending and POSTed a SECOND paid rider.
  const isDispatched = (d: any): boolean =>
    !!d?.porterOrderId &&
    ["dispatched", "in_transit", "driver_allocated"].includes(d?.deliveryStatus);
  // Cross-provider guards (multi-provider dispatch layer): the generic router
  // (/dispatch/book) runs its own claim over the same order doc. A direct
  // /porter/book tap must never race it or hijack another provider's booking.
  const crossProvider = (d: any): "busy" | "conflict" | "in_house" | null => {
    const active = ["dispatched", "in_transit", "driver_allocated"].includes(d?.deliveryStatus);
    // An in-house rider already owns this order: booking a paid Porter rider
    // on top of a live manual assignment is two riders for one order.
    if (active && isManualBranchAssignmentActive(d)) return "in_house";
    // Another provider owns an active dispatch (porterOrderId absent = not ours).
    // An owned live booking counts even when the deliveryStatus sidecar was not
    // rewound (promoted correlated callback), so a stale "cancelled" sidecar
    // can never let a second paid rider be booked on top.
    if ((active || hasOwnedLiveBooking(d)) && d?.dispatchOrderId && !d?.porterOrderId) {
      return "conflict";
    }
    // The router holds a fresh generic claim — same 202 retry contract.
    if (isFreshGenericDispatchClaim(d)) {
      return "busy";
    }
    return null;
  };
  const conflictError = (d: any): Error => {
    const err: any = new Error(
      `This order is already dispatched via ${d?.dispatchProvider || "another provider"} — cancel that dispatch before booking Porter.`
    );
    err.statusCode = 409;
    err.code = "DISPATCH_EXISTS";
    return err;
  };
  const inHouseError = (): Error =>
    manualAssignmentConflictError(
      "This order is already assigned to an in-house rider — cancel that assignment before booking a Porter rider."
    );
  const claimWrite = {
    porterDispatchStatus: "dispatch_pending",
    porterDispatchClaimedAt: Date.now(),
  };

  if (db && typeof (db as any).runTransaction === "function") {
    const outcome: any = await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(orderDoc.ref);
      const d = (fresh.exists ? fresh.data() : undefined) as any;
      // Deleted between the caller's pre-read and the claim: fail 404 BEFORE
      // any provider POST. A booking against a gone document is a paid rider
      // nobody can reconcile.
      if (!d) return { missing: true as const };
      // Canonical terminal lock: deliveryStatus can still read
      // "confirmed"/"ready" on a finished order, and booking on top of it
      // would resurrect (and re-pay for) a completed delivery.
      const terminal = porterTerminalStatus(d);
      if (terminal) return { terminal };
      // P1-D: a released booking whose remote cancellation is unproven still
      // owns the order — a direct Porter book is a replacement dispatch too.
      const unconfirmedCancel = pendingCancelBlocking(d);
      if (unconfirmedCancel) return { unconfirmedCancel };
      // A parked uncertain create may already hold a live Porter booking:
      // claiming here and POSTing again would book a second rider.
      if (
        d?.porterDispatchStatus === "needs_reconciliation" ||
        d?.dispatchStatus === "needs_reconciliation"
      )
        return { needsReconciliation: true };
      if (isDispatched(d)) return { reuse: true, data: d };
      const cross = crossProvider(d);
      if (cross === "in_house") return { in_house: true };
      if (cross === "conflict") return { conflict: true, data: d };
      if (cross === "busy") return { busy: true };
      // Another tap owns the booking right now — never POST ours. Stale
      // claims (>10 min, owner crashed) are taken over below.
      if (isFreshPorterDispatchClaim(d)) return { busy: true };
      tx.set(orderDoc.ref, claimWrite, { merge: true });
      return { claimed: true };
    });
    if (outcome?.missing) throw orderMissingError(orderDoc.id);
    if (outcome?.terminal) throw manualAssignmentLockedError(outcome.terminal);
    if (outcome?.unconfirmedCancel) throw dispatchCancelUnconfirmedError(outcome.unconfirmedCancel);
    if (outcome?.needsReconciliation) throw porterReconciliationRequiredError();
    if (outcome?.reuse) return storedDispatchSummary(outcome.data);
    if (outcome?.in_house) throw inHouseError();
    if (outcome?.conflict) throw conflictError(outcome.data);
    if (outcome?.busy) throw dispatchInProgressError();
    return null;
  }

  // Fallback for Firestore shims without transactions (tests): same rules on
  // the already-read order. Concurrent taps are serialized by the caller's
  // per-order pending UI state (partner H-M8 fix); this is the last guard.
  const terminal = porterTerminalStatus(order);
  if (terminal) throw manualAssignmentLockedError(terminal);
  const unconfirmedCancel = pendingCancelBlocking(order);
  if (unconfirmedCancel) throw dispatchCancelUnconfirmedError(unconfirmedCancel);
  if (
    order?.porterDispatchStatus === "needs_reconciliation" ||
    order?.dispatchStatus === "needs_reconciliation"
  )
    throw porterReconciliationRequiredError();
  if (isDispatched(order)) return storedDispatchSummary(order);
  const cross = crossProvider(order);
  if (cross === "in_house") throw inHouseError();
  if (cross === "conflict") throw conflictError(order);
  if (cross === "busy") throw dispatchInProgressError();
  if (isFreshPorterDispatchClaim(order)) throw dispatchInProgressError();
  await orderDoc.ref.set(claimWrite, { merge: true });
  return null;
}

/**
 * Dispatches Porter 3PL courier rider for an order from the Partner POS.
 *
 * Idempotent per order (B2-S1, H-M8 double-book): an already-dispatched order
 * replays its stored dispatch instead of POSTing a second booking; concurrent
 * taps serialize on a per-order pending claim (fresh claim → immediate 202
 * retry signal, stale claim → takeover). Fail-closed GPS: delivery dispatch
 * without drop coordinates is refused (422) — never sent to fallback
 * defaults. Claim lifecycle: dispatch_pending → dispatched | dispatch_failed.
 */
export async function bookPorterRider(
  orderId: string,
  staffName?: string,
  caller?: StaffCaller,
  opts?: { idempotencyKey?: string; preclaimed?: boolean }
) {
  // Porter is RETIRED (contract cancelled). Direct Porter booking stays blocked
  // so a stale Partner button can never dispatch a real paid rider from a
  // carrier we no longer use. Historical orders remain readable/reconcilable,
  // and the paste-in manual lane is untouched.
  if (!config.porter.enabled) {
    const retired: any = new Error(
      "Porter is retired as a delivery partner. Use Borzo, Shadowfax, or assign an in-house rider instead."
    );
    retired.statusCode = 409;
    retired.code = "PORTER_RETIRED";
    throw retired;
  }
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) {
    const missing: any = new Error(`Order ${orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }

  const order = orderDoc.data()!;
  if (caller) await assertOrderBranchAccess(caller, order);

  // Porter has no documented COD cash-collection contract. The direct
  // /porter/book and /porter/rebook routes call this service, so the gate must
  // live here (the adapter guard alone does not protect them).
  if (isCourierCashDelivery(order)) {
    const err: any = new Error(
      "Porter cannot carry a cash-on-delivery order. Choose a courier enabled for cash collection."
    );
    err.statusCode = 409;
    err.code = "COURIER_COD_DISABLED";
    throw err;
  }

  // CUS-16: unpaid online orders are not dispatchable (see paymentGate.ts).
  assertOnlineOrderPaid(order);

  // Fail loudly: booking a rider against a fake/missing contact or address
  // produces a "successful" dispatch nobody can complete. Real data or error.
  // Copy is staff-actionable with no raw ids (orderId rides in logs/snapshots).
  //
  // P1-F: the phone is RESOLVED, not merely read. Real customer-app orders have
  // no `customerPhone` and an empty address contact, so the verified Firebase
  // Auth profile named by the order's own uid is the authoritative source. A
  // miss is a typed 422; a value the customer entered is never overwritten.
  const resolvedContact = await resolveDropContact(order);
  if (!resolvedContact) throw dropContactMissingError();
  await persistResolvedCustomerPhone(orderDoc.ref, order, resolvedContact);
  if (!order.customerPhone) order.customerPhone = resolvedContact.phone;
  const orderType = order.orderType || order.fulfillment || "delivery";
  const drop = order.deliveryAddress || order.address;
  if (orderType === "delivery" && !(drop?.street || drop?.full || (drop?.lat && drop?.lng))) {
    throw new Error("Delivery address is incomplete — add street or map pin, then retry dispatch.");
  }
  // Fail-closed GPS (B2-S1, H-R19): a textual address without coordinates must
  // never dispatch a rider to fallback defaults — the courier would drive to
  // the wrong pin on a paid booking. Pin the address first (422, retryable).
  // Unconditional (parity with the dispatch router): NO order type dispatches
  // against a fabricated drop pin.
  if (!(drop?.lat && drop?.lng)) throw dropGpsMissingError();
  // Fail-closed PICKUP GPS (H-R19 parity): never book a courier to a default
  // store pin, and never to a client-supplied one. Real coordinates only from
  // the canonical branches/{branchId}.coordinates document.
  const pickupCoords = await resolvePickupCoordinates(order);
  if (!pickupCoords) throw pickupGpsMissingError();

  // Per-order idempotency gate: replay + pending claim live here (before any
  // external POST) so neither the mock path nor the live path can double-book.
  // preclaimed = the multi-provider router already holds its own generic claim
  // and its guards — claiming again here would self-conflict (202).
  if (!opts?.preclaimed) {
    const reuse = await claimPorterDispatch(orderDoc, order);
    if (reuse) return reuse;
  }

  const pickupLat = pickupCoords.lat;
  const pickupLng = pickupCoords.lng;
  const dropLat = drop.lat;
  const dropLng = drop.lng;

  // Every coordinate above is real GPS — no fallback source can exist here.
  const dispatchGeoSource = "live_gps";

  let dispatchResult: any;

  if (config.mock.porterDispatch) {
    // Zero-mock guard (finding 9 / DR11 parity with the dispatch adapters): a
    // mock rider must never be minted in a declared production process, even if
    // a runtime flag is flipped.
    assertLiveDispatchContext("porter book");
    const mockRiders = [
      { name: "Ramesh Patel", phone: "+91 98250 11223", vehicle: "GJ-01-EE-8821" },
      { name: "Sanjay Varma", phone: "+91 97123 44556", vehicle: "GJ-27-AK-1029" },
      { name: "Jayesh Parmar", phone: "+91 99090 77881", vehicle: "GJ-06-BQ-5544" },
    ];
    const rider = mockRiders[Math.floor(Math.random() * mockRiders.length)];
    const porterOrderId = `PRTR-ORD-${Math.floor(100000 + Math.random() * 900000)}`;

    // Mock riders are clearly marked: without the [TEST] prefix + source flag,
    // simulated dispatches are indistinguishable from real riders everywhere
    // downstream (KDS, tracking links, audits).
    dispatchResult = {
      porterOrderId,
      riderName: `[TEST] ${rider.name}`,
      riderPhone: rider.phone,
      riderVehicleNumber: rider.vehicle,
      trackingUrl: `https://tracking.porter.in/track/${porterOrderId}`,
      status: "dispatched",
      dispatchSource: "mock",
      geoSource: dispatchGeoSource,
    };
  } else {
    // Fail loudly rather than send a pickup with no contact: a live booking needs
    // the branch's own number (see resolvePickupContactPhone — the customer
    // bridge is deliberately gone).
    const pickupContactPhone = resolvePickupContactPhone(order);
    if (!pickupContactPhone) {
      throw new Error(
        "Branch phone number is missing — add it to the branch profile, then retry dispatch."
      );
    }
    const dropAddress = resolveDropAddress(drop);
    try {
      const payload = {
        request_id: `REQ-${orderId}`,
        delivery_instructions: order.deliveryInstructions || "Handle fresh food with care",
        pickup_details: {
          address: {
            // Real branch data (the order's store snapshot) ahead of the legacy
            // branch* aliases. LOCALITY IS NEVER INVENTED: a missing
            // city/state/pincode ships empty (parity with resolveDropAddress),
            // because a fabricated one labelled a store in another city as
            // Ahmedabad on a live booking (audit 2026-10-17, finding 6 class,
            // pickup side). The real lat/lng pin still carries the position;
            // backfill the branch record for a complete address block.
            apartment_address: order.store?.name || order.branchName || "Burgonomics Branch",
            street_address1: order.store?.address || order.branchAddress || "Store Location",
            city: order.store?.city || order.branchCity || "",
            state: order.branchState || "",
            pincode: order.branchPincode || "",
            country: "India",
            lat: pickupLat,
            lng: pickupLng,
            contact_details: {
              name: order.store?.name || order.branchName || "Burgonomics Branch Staff",
              phone_number: pickupContactPhone,
            },
          },
          lat: pickupLat,
          lng: pickupLng,
        },
        drop_details: {
          address: {
            apartment_address: dropAddress.house,
            street_address1: dropAddress.street,
            city: dropAddress.city,
            state: dropAddress.state,
            pincode: dropAddress.pincode,
            country: "India",
            lat: dropLat,
            lng: dropLng,
            contact_details: {
              name: resolvedContact.name || order.customerName || "Customer",
              phone_number: resolvedContact.phone,
            },
          },
          lat: dropLat,
          lng: dropLng,
          contact_number: resolvedContact.phone,
        },
        vehicle_type: "2_WHEELER",
      };

      const response = await fetch(`${config.porter.baseUrl}/v1/orders/create`, {
              method: "POST",
              // Loop: hung gateway held the function until platform timeout.
              signal: AbortSignal.timeout(15_000),
        // (F08 proof) A CREATE must never auto-follow a redirect: a native
        // follow could deliver the POST, get 307/308, then fail DNS at the
        // redirect target — which would look like a pre-send DNS failure
        // although the order was already submitted. A redirect is now a
        // transport error that the adapter parks as uncertainty.
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.porter.apiKey,
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        let errMessage = `Porter order dispatch rejected (HTTP ${response.status})`;
        try {
          const errData = await response.json();
          if (errData?.message) errMessage = errData.message;
        } catch {
          // Non-JSON error body (e.g. 502/504 gateway response)
        }
        // (F08) Attach the HTTP status so the dispatch adapter can tell a
        // DEFINITE rejection (a 4xx the provider returned + refused) from an
        // UNCERTAIN 5xx/gateway fault where the order may already exist. The
        // error shape stays a plain Error with the same message.
        const rejected: any = new Error(errMessage);
        rejected.httpStatus = response.status;
        throw rejected;
      }

      const data = await response.json();

      const porterOrderId =
        typeof data?.order_id === "string" && data.order_id.trim() !== ""
          ? data.order_id
          : typeof data?.order_id === "number" && Number.isFinite(data.order_id)
            ? String(data.order_id)
            : null;
      if (porterOrderId === null) {
        // A 2xx with no usable order id is AMBIGUOUS: the delivery may already
        // exist. Never persist `dispatched` with a null id, and never let this
        // look like a plain retryable failure.
        const err: any = new Error(
          "Porter create-order returned no order id - the delivery may already exist; do not retry blindly"
        );
        err.statusCode = 502;
        err.code = "PROVIDER_BOOK_AMBIGUOUS";
        throw err;
      }

      dispatchResult = {
        porterOrderId,
        // No fabricated identity (same class as the Borzo/Shadowfax placeholders):
        // an empty name keeps the dispatch `pending` until a real driver callback
        // or the active-order poll fills it in.
        riderName: data.driver_details?.name || data.driver?.name || "",
        riderPhone: data.driver_details?.phone || data.driver?.phone || "",
        riderVehicleNumber: data.driver_details?.vehicle_number || data.driver?.vehicle_number || "",
        // W22-R6-01: the tracking link is provider input and the router writes
        // it verbatim into the customer-visible fields. ONE sanitizer rule for
        // every writer (borzo/shadowfax book adapters + dispatch webhook):
        // a trimmed absolute https URL with a hostname, else "".
        trackingUrl: sanitizeTrackingUrl(data.tracking_url),
        status: "dispatched",
        geoSource: dispatchGeoSource,
      };
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "porter",
        severity: "high",
        message: `Failed to book Porter rider for order ${orderId}: ${err.message}`,
        orderId,
        branchId: order.branchId,
      });
      // Only a PROVEN 4xx refusal (see isProvenPorterCreateRefusal) may
      // release the claim as retryable dispatch_failed. Every uncertain
      // outcome — 5xx, timeout/abort, parse failure, unknown throw — parks
      // as needs_reconciliation: the booking may already exist, and a blind
      // retry would create a second live rider. The claim guard refuses any
      // re-book from that parked state until reconciliation clears it.
      const provenRefusal =
        err?.code !== "PROVIDER_BOOK_AMBIGUOUS" && isProvenPorterCreateRefusal(err);
      try {
        await orderDoc.ref.set(
          {
            porterDispatchStatus: provenRefusal ? "dispatch_failed" : "needs_reconciliation",
            porterDispatchError: err?.message || "Porter booking failed",
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } catch {
        // Best-effort: the snapshot above is the durable trail.
      }
      throw provenRefusal ? err : porterCreateUncertainError(err);
    }
  }

  // Update the order under a FRESH transactional read. The provider create
  // POST is unbounded, so the kitchen can cancel (or a rebook can land) while
  // this call is in flight. The old unconditional merge resurrected a
  // cancelled order into `deliveryStatus: "dispatched"` + a live Porter id even
  // though the dispatch router then refused its own commit and voided the
  // booking. Skipping the write here lets the router's cancelled branch void
  // the remote booking without leaving a rider on a cancelled order.
  const buildPorterBookingPatch = (fresh: any) => ({
    porterOrderId: dispatchResult.porterOrderId,
    deliveryStatus: "dispatched",
    porterDispatchStatus: "dispatched",
    porterDispatchError: null,
    riderName: dispatchResult.riderName,
    riderPhone: dispatchResult.riderPhone,
    riderVehicleNumber: dispatchResult.riderVehicleNumber,
    riderTrackingUrl: dispatchResult.trackingUrl,
    dispatchGeoSource,
    dispatchedBy: staffName || "unattributed",
    dispatchedAt: FieldValue.serverTimestamp(),
    // `order.delivery` mirror (customer tracking contract): the customer map
    // reads this path for rider identity + live GPS + tracking link. Real
    // values only, and a NEW booking clears the previous rider's stale GPS.
    // Spread the FRESH map, not this function's older snapshot.
    delivery: definedFields({
      ...(fresh?.delivery && typeof fresh.delivery === "object" ? fresh.delivery : {}),
      provider: "porter",
      providerOrderId: String(dispatchResult.porterOrderId),
      status: dispatchResult.riderName ? "rider_assigned" : "pending",
      riderName: dispatchResult.riderName ?? null,
      riderPhone: dispatchResult.riderPhone ?? null,
      riderVehicleNumber: dispatchResult.riderVehicleNumber ?? null,
      trackingUrl: dispatchResult.trackingUrl || null,
      riderLocation: null,
      riderLocationAt: null,
      assignedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }),
    // A live booking settles any pending rebook request - otherwise the
    // auto-rebook worker would re-dispatch this order with a SECOND carrier
    // (double rider) on its next sweep. Mirrors dispatchBook's book write.
    needsRebook: false,
    rebookTrigger: null,
    autoRebookAttempts: 0,
    updatedAt: FieldValue.serverTimestamp(),
  });
  try {
    await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(orderDoc.ref);
      if (!freshSnap.exists) return;
      const fresh = freshSnap.data() || {};
      // Cancelled/delivered while the POST was in flight: never resurrect it.
      if (porterTerminalStatus(fresh)) return;
      const freshPorterId = String(fresh.porterOrderId ?? "").trim();
      if (freshPorterId && freshPorterId !== String(dispatchResult.porterOrderId)) {
        // Another booking already won this order; ours is voided by the router.
        return;
      }
      tx.set(orderDoc.ref, buildPorterBookingPatch(fresh), { merge: true });
    });
  } catch (err: any) {
    // A write failure must not lose a booking that exists at the provider: the
    // porter_order_map below still resolves its webhooks to this order, and an
    // operator sees the high snapshot.
    await captureErrorSnapshot({
      source: "dispatch",
      severity: "high",
      message: `Porter booking ${dispatchResult.porterOrderId} was created but the order write failed - the booking is bound only through porter_order_map`,
      orderId: order.id,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }

  // Server orderId mapping (B4-S1): bind the server-issued porterOrderId to
  // our orderId so the webhook resolves through this map instead of trusting
  // the echoed request_id. Best-effort — a map-write failure must never fail
  // a dispatch that already succeeded.
  try {
    await db
      .collection("porter_order_map")
      .doc(String(dispatchResult.porterOrderId))
      .set(
        {
          orderId,
          branchId: order.branchId || null,
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch (mapErr: any) {
    console.warn("[Porter] order-map write failed (non-blocking):", mapErr?.message || mapErr);
  }

  return dispatchResult;
}

/**
 * LEGACY-ONLY LOCAL RELEASE (Porter retired 2026-10-22; audit L8).
 *
 * Retained solely so operators can close historical `porterOrderId` rows
 * locally even when `PORTER_ENABLED=false`. This function MUST NEVER make any
 * outbound HTTP / `fetch` call to Porter — Porter (porter.in enterprise)
 * publishes no documented cancel endpoint, and the integration is retired.
 *
 * HONESTY CONTRACT: It releases the order in Firestore only
 * (`deliveryStatus: "rider_cancelled"`, `needsRebook: true`,
 * `porterProviderCancel: "manual-required"`) and records `dispatchPendingCancel`
 * (`manual_required`) so staff confirm the cancellation in the Porter
 * dashboard before any replacement dispatch is allowed.
 *
 * Refuses when no active Porter booking exists (409 NOTHING_TO_CANCEL).
 */
export async function cancelPorterBooking(
  orderId: string,
  staffName?: string,
  caller?: StaffCaller
): Promise<{ success: boolean; orderId: string; providerCancel: string; message: string }> {
  // L8 guard: local Firestore release only — outbound Porter HTTP is prohibited.
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) {
    const missing: any = new Error(`Order ${orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }

  const order = orderDoc.data()!;
  if (caller) await assertOrderBranchAccess(caller, order);

  const nothingToCancelError = (): Error => {
    const nothing: any = new Error("No active Porter booking to cancel for this order.");
    nothing.statusCode = 409;
    nothing.code = "NOTHING_TO_CANCEL";
    return nothing;
  };

  // Check + write in ONE transaction on a FRESH read: the pre-read above is
  // only a fast path. A DELIVERED webhook/poll (or rebook) landing between it
  // and a blind merge set must win — overwriting it with
  // rider_cancelled + needsRebook would resurrect a finished delivery.
  const applyCancel = async (tx: any) => {
    const freshSnap = await tx.get(orderDoc.ref);
    const fresh = (freshSnap?.exists === false ? undefined : freshSnap?.data?.()) as any;
    if (!fresh) return { missing: true as const };
    // Re-authorize on the fresh document (branch may have changed).
    if (caller) await assertOrderBranchAccess(caller, fresh);

    const deliveryStatus = fresh.deliveryStatus as string | undefined;
    const porterOrderId = fresh.porterOrderId as string | undefined;
    const active =
      !!porterOrderId &&
      (deliveryStatus === "dispatched" ||
        deliveryStatus === "in_transit" ||
        deliveryStatus === "driver_allocated");
    // Ownership fence (same predicate the webhook/poller use): a stale
    // porterOrderId left on an order since rebooked to another carrier must
    // not let a Porter cancel release — and pending-cancel-block — a live
    // dispatch this order no longer owns.
    if (!active || !porterOwnsBooking(fresh, porterOrderId)) {
      return { nothing: true as const };
    }

    tx.set(
      orderDoc.ref,
      {
        deliveryStatus: "rider_cancelled",
        porterDispatchStatus: "cancelled_by_store",
        porterProviderCancel: "manual-required",
        // Written atomically with the local release above: if this write fails
        // the function throws and nothing is released, so there is never a
        // rebookable order without the blocking pending-cancel record.
        dispatchPendingCancel: buildPendingCancelWrite({
          provider: "porter",
          providerOrderId: String(porterOrderId),
          reason: "staff_cancelled",
          requestedBy: staffName || "Branch Staff",
        }),
        needsRebook: true,
        // Staff-initiated cancel: stomp any stale `carrier_cancelled` trigger so
        // the auto-rebook worker never re-dispatches a cancel the staff chose.
        rebookTrigger: "staff_cancelled",
        riderCancellationReason: `Booking cancelled by ${staffName || "Branch Staff"} — confirm cancellation in the Porter dashboard`,
        cancelledBy: staffName || "Branch Staff",
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { ok: true as const };
  };

  const outcome: any =
    db && typeof (db as any).runTransaction === "function"
      ? await (db as any).runTransaction(applyCancel)
      : await applyCancel({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        });
  if (outcome?.missing) {
    const missing: any = new Error(`Order ${orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }
  if (outcome?.nothing) throw nothingToCancelError();
  if (!outcome?.ok) throw new Error("cancelPorterBooking: unrecognised transaction outcome");

  return {
    success: true,
    orderId,
    providerCancel: "manual-required",
    message:
      "Local booking released. Confirm the cancellation in the Porter enterprise dashboard — no provider cancel API is documented.",
  };
}

/**
 * Deterministic parked-event doc id: same webhook retry → same doc (merge,
 * no duplicates). Sanitizes the event/order refs and mixes in a short hash
 * of the raw body so distinct payloads sharing a ref never collide.
 */
export function porterParkDocId(
  rawEvent: unknown,
  porterOrderId: unknown,
  orderId: unknown,
  rawBody: string
): string {
  const slug = (v: unknown, fallback: string): string => {
    const s = String(v ?? "").replace(/[^A-Za-z0-9_-]/g, "");
    return (s || fallback).slice(0, 48);
  };
  const bodyHash = crypto
    .createHash("sha256")
    .update(rawBody || "")
    .digest("hex")
    .slice(0, 12);
  return `upe_${slug(rawEvent, "unknown")}_${slug(
    porterOrderId || orderId,
    "noref"
  )}_${bodyHash}`;
}

/**
 * Freshness window for Porter webhook events (B4-S1): a stale retry arriving
 * >15 min late must never flip a newer state backwards (e.g. a retried
 * IN_TRANSIT overwriting DELIVERED). Events carrying no timestamp are
 * accepted — Porter does not guarantee one — and ordered by arrival.
 */
export const PORTER_WEBHOOK_FRESHNESS_MS = 15 * 60 * 1000;
const PORTER_WEBHOOK_FUTURE_SKEW_MS = 5 * 60 * 1000;

function porterEventTimestampMs(payload: any): number | null {
  const raw =
    payload?.timestamp ?? payload?.event_time ?? payload?.eventTime ?? payload?.created_at ?? null;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const ms = Date.parse(String(raw));
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Handles Porter Webhook driver lifecycle events with HMAC validation and normalized events.
 *
 * B4-S1 bridge hardening (quote/book semantics untouched):
 * - event-id dedup: the deterministic parkId (event + order refs + body hash)
 *   doubles as the processed-event id. A redelivered webhook merges into the
 *   same `porter_webhook_events` doc and is skipped — never applied twice.
 * - server orderId mapping: the echoed `request_id` is a hint only. When the
 *   resolved order already carries a server-issued porterOrderId that differs
 *   from the webhook's, the event is parked (no blind flip to a wrong order).
 * - freshness: stale timestamped events park instead of rewinding state.
 * - unknown events park instead of touching the order (no blind merge-flip).
 */
export async function handlePorterWebhook(
  rawBody: string,
  signature: string,
  payload: any
): Promise<void> {
  // Fail-closed (H-M3/C4): the single inbound webhook secret is ALWAYS
  // verified — no mock bypass. An empty/unset secret denies (verify returns
  // false on empty), so an empty env can never accept a forged webhook.
  const isValid = verifyPorterWebhookSignature(
    rawBody,
    signature,
    config.porter.webhookSecret
  );
  if (!isValid) {
    // statusCode lets the route map auth failures to 401 (never 500-retry);
    // the route itself is owned by B1-S1/batch-2 — this throw changes no logic.
    const authErr: any = new Error("Invalid Porter webhook signature");
    authErr.statusCode = 401;
    throw authErr;
  }

  const parsedPayload = porterWebhookEnvelopeSchema.safeParse(payload);
  if (!parsedPayload.success) {
    const badPayloadErr: any = new Error("Invalid Porter webhook payload");
    badPayloadErr.statusCode = 400;
    badPayloadErr.code = "INVALID_WEBHOOK_PAYLOAD";
    throw badPayloadErr;
  }
  payload = parsedPayload.data;

  const rawEvent = payload.event;
  const event = normalizePorterEvent(rawEvent);
  const porterOrderId = payload.order_id;
  const orderId = payload.request_id ? payload.request_id.replace("REQ-", "") : null;

  // Parked-event idempotency keys: deterministic per (event, order
  // reference, body hash) so a retried webhook merges into ONE parked doc
  // instead of minting upe_<Date.now()> duplicates on every retry.
  const parkId = porterParkDocId(rawEvent, porterOrderId, orderId, rawBody);

  // Event-id dedup: same redelivered webhook → same processed-event doc.
  // Status-gated (not exists-gated) so datastores that materialize missing
  // docs still proceed on first delivery and skip on true redelivery.
  try {
    const seenSnap = await db.collection("porter_webhook_events").doc(parkId).get();
    if (seenSnap.data?.()?.status === "processed") {
      console.log(`[Porter Webhook] Duplicate ${rawEvent} delivery skipped (${parkId})`);
      return;
    }
  } catch (err: any) {
    // Fail-closed: a failed dedup read must not drop a live event.
    // Log and rethrow so the webhook returns 500 and Porter retries.
    console.error(`[Porter Webhook] Dedup read failed for ${parkId}:`, err?.message || err);
    throw new Error(`Dedup read failed: ${err?.message || err}`);
  }
  const markProcessed = async () => {
    try {
      await db.collection("porter_webhook_events").doc(parkId).set(
        {
          rawEvent: rawEvent || null,
          orderId: orderId || null,
          porterOrderId: porterOrderId || null,
          status: "processed",
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } catch {
      // Best-effort: the order write below is the durable trail.
    }
  };

  // Freshness: a stale timestamped retry must not rewind newer state.
  // DELIVERED is forward-only: a late completion must still close the order
  // and settle COD; the terminal/cancelled guard below still refuses it on a
  // cancelled/wind-down order.
  const eventTs = porterEventTimestampMs(payload);
  if (eventTs !== null && event !== "DELIVERED") {
    const skew = Date.now() - eventTs;
    if (skew > PORTER_WEBHOOK_FRESHNESS_MS || skew < -PORTER_WEBHOOK_FUTURE_SKEW_MS) {
      console.warn(`[Porter Webhook] Stale event ${rawEvent} parked (skew ${Math.round(skew / 1000)}s)`);
      try {
        await db
          .collection("unmatched_porter_events")
          .doc(parkId)
          .set(
            {
              orderId: orderId || null,
              porterOrderId: porterOrderId || null,
              rawEvent: rawEvent || null,
              status: "needs_review",
              reason: "stale_event",
              receivedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        await captureErrorSnapshot({
          source: "porter",
          severity: "medium",
          message: `Stale Porter event ${rawEvent || "unknown"} parked for review (no state rewind)`,
        });
      } catch (err) {
        console.warn("[Porter Webhook] Failed to park stale event:", (err as any)?.message || err);
      }
      return;
    }
  }

  if (!orderId && !porterOrderId) {
    console.warn("[Porter Webhook] Dropping event with no order reference:", rawEvent);
    try {
      await db
        .collection("unmatched_porter_events")
        .doc(parkId)
        .set(
          {
            rawEvent: rawEvent || null,
            payloadOrderId: porterOrderId || null,
            status: "needs_review",
            reason: "no_order_reference",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      await captureErrorSnapshot({
        source: "porter",
        severity: "medium",
        message: "Porter webhook with no order reference parked for review",
      });
    } catch (err) {
      console.warn("[Porter Webhook] Failed to park event with no order reference:", (err as any)?.message || err);
    }
    await markProcessed();
    return;
  }

  // Locate order — server mapping first, echoed hint second. `request_id`
  // is Porter echoing OUR value back, so it is a hint, not proof. The
  // server-side `porter_order_map` (written at book time, both mock and live
  // paths) binds each server-issued porterOrderId to exactly one orderId. A
  // webhook whose hint points at a DIFFERENT order than the map is parked —
  // applying it would flip the wrong order's state.
  const parkMismatch = async (mappedOrderId: string) => {
    console.warn(
      `[Porter Webhook] request_id/order_id conflict parked: map says ${mappedOrderId}, hint says ${orderId}`
    );
    try {
      await db
        .collection("unmatched_porter_events")
        .doc(parkId)
        .set(
          {
            orderId: orderId || null,
            porterOrderId: porterOrderId || null,
            mappedOrderId,
            rawEvent: rawEvent || null,
            status: "needs_review",
            reason: "order_id_conflict",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      await captureErrorSnapshot({
        source: "porter",
        severity: "high",
        message: `Porter webhook order-id conflict parked (hint ${orderId} vs mapped ${mappedOrderId}) — no state flipped`,
      });
    } catch (err) {
      console.warn("[Porter Webhook] Failed to park conflicted event:", err);
    }
    await markProcessed();
  };

  let orderRef: DocumentReference | null = null;
  if (porterOrderId) {
    try {
      const mapSnap = await db.collection("porter_order_map").doc(String(porterOrderId)).get();
      const mapped = mapSnap.data?.();
      const mappedOrderId =
        mapped && typeof mapped.orderId === "string" && mapped.orderId ? mapped.orderId : null;
      if (mappedOrderId) {
        if (orderId && orderId !== mappedOrderId) {
          await parkMismatch(mappedOrderId);
          return;
        }
        orderRef = db.collection("orders").doc(mappedOrderId);
      }
    } catch (err: any) {
      // Fail-closed: map read failure must not silently fall through to hint/query paths
      // which could match the wrong order. Log and rethrow.
      console.error(`[Porter Webhook] Map read failed for porterOrderId=${porterOrderId}:`, err?.message || err);
      throw new Error(`Map read failed: ${err?.message || err}`);
    }
  }
  if (!orderRef) {
    if (orderId) {
      // Fail-closed id shape: the echoed request_id hint is attacker-
      // adjacent input — slashes/empties would throw or path-escape at
      // doc() time. Park visibly instead of 500-retrying.
      if (!isSafeDocId(orderId)) {
        console.warn("[Porter Webhook] unsafe order hint parked:", JSON.stringify(orderId).slice(0, 80));
        try {
          await db
            .collection("unmatched_porter_events")
            .doc(parkId)
            .set(
              {
                porterOrderId: porterOrderId || null,
                rawEvent: rawEvent || null,
                status: "needs_review",
                reason: "unsafe_order_id",
                receivedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
        } catch {
          /* parking is best-effort; the warn above is the trail */
        }
        await markProcessed();
        return;
      }
      orderRef = db.collection("orders").doc(orderId);
    } else {
      const q = await db.collection("orders").where("porterOrderId", "==", porterOrderId).limit(1).get();
      if (!q.empty) {
        orderRef = q.docs[0].ref;
      }
    }
  }

  if (!orderRef) {
    // Unknown order: retrying won't help, but silence loses the trail.
    console.warn(
      `[Porter Webhook] No matching order for event ${rawEvent} (porterOrderId=${porterOrderId || "n/a"})`
    );
    try {
      await db
        .collection("unmatched_porter_events")
        .doc(parkId)
        .set(
          {
            orderId: orderId || null,
            porterOrderId: porterOrderId || null,
            rawEvent: rawEvent || null,
            status: "needs_review",
            reason: "no_matching_order",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      await captureErrorSnapshot({
        source: "porter",
        severity: "medium",
        message: "Porter webhook for unmatched order parked for review",
      });
    } catch (err) {
      console.warn("[Porter Webhook] Failed to park unmatched order event:", err);
    }
    await markProcessed();
    return;
  }

  const driverDetails = payload.driver_details || payload.driver || payload.rider || {};

  // Unknown events park — never blind merge-flip an order on an event we do
  // not understand (a renamed upstream event used to write a bare
  // porterWebhookEvent touch, masking the gap).
  const KNOWN_PORTER_EVENTS = new Set([
    "DRIVER_ALLOCATED",
    "ARRIVED_AT_PICKUP",
    "STARTED_DELIVERY",
    "DELIVERED",
    "RIDER_CANCELLED",
    "NO_RIDERS_FOUND",
  ]);
  if (!KNOWN_PORTER_EVENTS.has(event)) {
    console.warn(`[Porter Webhook] Unknown event parked: ${rawEvent}`);
    try {
      await db
        .collection("unmatched_porter_events")
        .doc(parkId)
        .set(
          {
            orderId: orderId || null,
            porterOrderId: porterOrderId || null,
            rawEvent: rawEvent || null,
            status: "needs_review",
            reason: "unknown_event",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      await captureErrorSnapshot({
        source: "porter",
        severity: "medium",
        message: `Unknown Porter event ${rawEvent || "unknown"} parked for review — order untouched`,
      });
    } catch (err) {
      console.warn("[Porter Webhook] Failed to park unknown event:", err);
    }
    await markProcessed();
    return;
  }

  // FINAL-WRITE transaction: EVERY event re-verifies the CURRENT provider
  // binding (ownership proof) and the terminal/wind-down state on a FRESH
  // read inside runTransaction, and the patch built from that fresh snapshot
  // is committed by tx.set in the same transaction. The previous flow checked
  // ownership only for DELIVERED/RIDER_CANCELLED/NO_RIDERS_FOUND on a
  // pre-read and then merged non-transactionally, so a rebook (or a terminal
  // flip) landing between the read and the write let a superseded booking's
  // late DRIVER_ALLOCATED/STARTED_DELIVERY flip the new booking.
  const normBookingId = normPorterBookingId;
  const callbackBookingId = normBookingId(porterOrderId);

  const applyPorterWebhookEvent = async (tx: any): Promise<any> => {
    let freshSnap: any;
    try {
      freshSnap = await tx.get(orderRef);
    } catch (err: any) {
      // Fail closed: if we cannot prove the order state inside the
      // transaction, skip the flip rather than risk rewinding it.
      console.error(`[Porter Webhook] transactional order read failed:`, err?.message || err);
      throw new Error(`Transactional order read failed: ${err?.message || err}`);
    }
    if (freshSnap?.exists === false) return { kind: "missing" as const };
    const currentOrder: Record<string, any> = (freshSnap?.data?.() || {}) as Record<string, any>;

    // OWNERSHIP proof for EVERY event: a callback for a SUPERSEDED booking
    // must never touch the order. The order's CURRENT binding
    // (porterOrderId + dispatchOrderId, rewritten by every book/rebook, plus
    // dispatchProvider) must still name THIS callback's porterOrderId — the
    // map/hint resolution above proves only where the callback CLAIMS to
    // belong.
    const ownedIds = [
      normBookingId(currentOrder.porterOrderId),
      normBookingId(currentOrder.dispatchOrderId),
    ].filter((id) => id !== "");
    const boundProvider =
      typeof currentOrder.dispatchProvider === "string" ? currentOrder.dispatchProvider : "";
    const ownsBooking =
      callbackBookingId !== "" &&
      ownedIds.length > 0 &&
      ownedIds.every((id) => id === callbackBookingId) &&
      (boundProvider === "" || boundProvider === "porter");
    const foreignBound =
      callbackBookingId === "" && boundProvider !== "" && boundProvider !== "porter";
    // Absent binding is unproven ownership — parked for terminal events
    // (the previous rule), for any positive mismatch, and whenever the
    // order claims a live dispatch that should have carried a binding. The
    // one allowed absent-binding path is a pre-binding legacy order with no
    // live dispatch claim, already vouched for by the map/hint resolution.
    const currentDeliveryStatus =
      typeof currentOrder.deliveryStatus === "string" ? currentOrder.deliveryStatus : "";
    const hasBindingEvidence = ownedIds.length > 0 || boundProvider !== "";
    const claimsLiveDispatch =
      (ACTIVE_DELIVERY_STATUSES as readonly string[]).includes(currentDeliveryStatus) ||
      (typeof currentOrder.dispatchStatus === "string" && currentOrder.dispatchStatus !== "") ||
      (typeof currentOrder.porterDispatchStatus === "string" &&
        currentOrder.porterDispatchStatus !== "");
    const terminalEvent =
      event === "DELIVERED" || event === "RIDER_CANCELLED" || event === "NO_RIDERS_FOUND";
    if (
      (callbackBookingId !== "" &&
        !ownsBooking &&
        (terminalEvent || hasBindingEvidence || claimsLiveDispatch)) ||
      foreignBound
    ) {
      return {
        kind: "superseded" as const,
        boundPorterOrderId: normBookingId(currentOrder.porterOrderId) || null,
        boundDispatchOrderId: normBookingId(currentOrder.dispatchOrderId) || null,
        boundProvider: boundProvider || null,
      };
    }

    // Terminal / wind-down guard, re-verified on the fresh snapshot.
    // `delivered` AND `cancelled` are final, and a rider-cancelled or
    // customer-contained booking is not a live dispatch: a late
    // STARTED_DELIVERY/DRIVER_ALLOCATED must not resurrect it as in_transit.
    // A fresh book rewrites these fields, so only a NEW booking can accept
    // transitions again. DELIVERED is forward-only only when the order is NOT
    // cancelled/wound down: it may self-confirm an already-delivered order,
    // but a late DELIVERED must never overwrite a cancelled/customer-cancelled
    // order or settle COD on it.
    const terminalStatuses = new Set(["delivered", "cancelled"]);
    const windDownStatuses = new Set(["rider_cancelled", "needs_review"]);
    const customerCancelled = porterCustomerCancelled(currentOrder);
    const cancelledOrWindDown =
      customerCancelled ||
      currentDeliveryStatus === "cancelled" ||
      windDownStatuses.has(currentDeliveryStatus);
    const cancelEvent = event === "RIDER_CANCELLED" || event === "NO_RIDERS_FOUND";
    if (event === "DELIVERED") {
      if (cancelledOrWindDown) {
        return { kind: "terminal" as const, currentDeliveryStatus, customerCancelled };
      }
    } else if (
      terminalStatuses.has(currentDeliveryStatus) ||
      windDownStatuses.has(currentDeliveryStatus) ||
      (customerCancelled && !cancelEvent)
    ) {
      return { kind: "terminal" as const, currentDeliveryStatus, customerCancelled };
    }

    // Monotonic per-booking event clock on the fresh snapshot: scoped to the
    // active dispatchOrderId (parity with dispatch.webhooks.ts) so a surviving
    // timestamp from a superseded carrier/booking never rejects this booking's
    // callbacks as stale. DELIVERED stays exempt (forward-only completion).
    const clockDispatchOrderId =
      normBookingId(currentOrder.dispatchOrderId ?? currentOrder.porterOrderId) ||
      callbackBookingId;
    if (eventTs !== null && event !== "DELIVERED") {
      const storedTs = Number(currentOrder.lastProviderEventAtMs);
      const storedScope = normBookingId(currentOrder.lastProviderEventDispatchOrderId);
      const clockDecides =
        Number.isFinite(storedTs) &&
        Boolean(storedScope) &&
        Boolean(clockDispatchOrderId) &&
        storedScope === clockDispatchOrderId;
      if (clockDecides && eventTs < storedTs) {
        return { kind: "stale" as const, storedTs };
      }
      if (!clockDecides && Date.now() - eventTs > PORTER_WEBHOOK_FRESHNESS_MS) {
        return { kind: "stale" as const, storedTs };
      }
    }

  // `order.delivery` sub-object mirror — the customer tracking map reads
  // exactly this path for rider identity, live GPS and the tracking link.
  // Always built from the PRE-WRITE snapshot + this event's fields, so every
  // write is a complete snapshot (Firestore deep merge and the shallow-merge
  // test shims converge; a field an earlier event wrote is never dropped).
  const deliveryMirror = (patch: Record<string, any>): Record<string, any> =>
    definedFields({
      ...(currentOrder.delivery && typeof currentOrder.delivery === "object"
        ? currentOrder.delivery
        : {}),
      provider: currentOrder.dispatchProvider || "porter",
      providerOrderId:
        currentOrder.porterOrderId != null
          ? String(currentOrder.porterOrderId)
          : porterOrderId != null
          ? String(porterOrderId)
          : undefined,
      ...patch,
    });

  // Real rider GPS only — a callback without a genuine courier position
  // leaves the mirror untouched (customer map hides the pin, never fakes one).
  const riderGps = extractRiderGps(payload);
  // A courier that already left the store must never be rewound to "rider
  // assigned" by a late/out-of-order ALLOTTED retry.
  const alreadyMoving =
    currentOrder.deliveryStatus === "in_transit" ||
    currentOrder.deliveryStatus === "delivered";

  const firstNonEmpty = (...candidates: any[]): string | undefined =>
    candidates.find((c) => typeof c === "string" && c.trim());

  const updateData: Record<string, any> = {
    updatedAt: FieldValue.serverTimestamp(),
    porterWebhookEvent: rawEvent,
    ...(eventTs !== null
      ? {
          lastProviderEventAtMs: eventTs,
          ...(clockDispatchOrderId
            ? { lastProviderEventDispatchOrderId: clockDispatchOrderId }
            : {}),
        }
      : {}),
  };
  let cancelAlert: "carrier" | "customer" | "returned" | "unverified" | null = null;

  switch (event) {
    case "DRIVER_ALLOCATED": {
      const riderName = firstNonEmpty(
        driverDetails.name,
        payload.driver_name,
        payload.rider_name
      );
      const riderPhone = firstNonEmpty(
        driverDetails.phone,
        payload.driver_phone,
        payload.rider_contact,
        payload.rider_phone
      );
      const riderVehicleNumber = firstNonEmpty(
        driverDetails.vehicle_number,
        payload.driver_vehicle_number,
        payload.rider_vehicle_number
      );
      // W22-R6-01: sanitize EACH candidate and take the first VALID one, so an
      // unsafe first field never shadows a usable later one (the same
      // first-valid-wins rule as the dispatch webhook). The value is persisted
      // verbatim into riderTrackingUrl / delivery.trackingUrl below.
      const trackingUrl =
        [payload.tracking_url, payload.tracking_link, payload.track_url]
          .map(sanitizeTrackingUrl)
          .find((candidate) => candidate) || undefined;
      // Only fields actually present are written — an `undefined` Firestore
      // value rejects the whole write (the webhook would 500-loop forever).
      if (riderName) updateData.riderName = riderName;
      if (riderPhone) updateData.riderPhone = riderPhone;
      if (riderVehicleNumber) updateData.riderVehicleNumber = riderVehicleNumber;
      if (trackingUrl) updateData.riderTrackingUrl = trackingUrl;
      // An accepted rider ends the 8-minute no-acceptance marker; a stale
      // marker made Partner offer to cancel/rebook a live assigned rider.
      updateData.dispatchAcceptOverdue = false;
      updateData.dispatchAcceptOverdueAtMs = null;
      updateData.dispatchAcceptOverdueProvider = null;
      const mirrorPatch: Record<string, any> = {
        riderName,
        riderPhone,
        riderVehicleNumber,
        trackingUrl,
      };
      if (!alreadyMoving) {
        updateData.deliveryStatus = "dispatched";
        mirrorPatch.status = "rider_assigned";
        mirrorPatch.assignedAt = FieldValue.serverTimestamp();
      }
      updateData.delivery = deliveryMirror(mirrorPatch);
      break;
    }

    case "ARRIVED_AT_PICKUP":
      if (alreadyMoving) {
        return { kind: "terminal" as const, currentDeliveryStatus, customerCancelled };
      }
      updateData.riderArrivedAtStore = true;
      updateData.riderArrivedAt = FieldValue.serverTimestamp();
      updateData.delivery = deliveryMirror({
        status: "at_pickup",
        riderArrivedAt: FieldValue.serverTimestamp(),
      });
      break;

    case "STARTED_DELIVERY":
      // Canonical object form (both apps + triggers accept it).
      updateData.status = {
        code: "OUT_FOR_DELIVERY",
        label: "Out for delivery",
        kind: "in_progress",
        terminal: false,
      };
      updateData.deliveryStatus = "in_transit";
      updateData.delivery = deliveryMirror({ status: "in_transit" });
      break;

    case "DELIVERED":
      updateData.status = {
        code: "DELIVERED",
        label: "Delivered",
        kind: "completed",
        terminal: true,
      };
      updateData.deliveryStatus = "delivered";
      updateData.deliveredAt = FieldValue.serverTimestamp();
      updateData.delivery = deliveryMirror({
        status: "delivered",
        deliveredAt: FieldValue.serverTimestamp(),
      });
      break;

    case "RIDER_CANCELLED":
    case "NO_RIDERS_FOUND": {
      // The vendor's umbrella cancel status does not say WHO cancelled. A
      // customer cancel (local flag/status OR reason text) and a returned
      // parcel are manual review; an unclassifiable reason is also parked for
      // review. ONLY an explicit carrier-side cause may auto-rebook.
      const classified = classifyPorterCancellation(currentOrder, payload, rawEvent);
      cancelAlert = classified.cancelAlert;
      const reason = classified.reason;

      if (cancelAlert !== "carrier") {
        // Manual review: no RIDER_CANCELLED status flip, no auto-rebook flag.
        updateData.deliveryStatus = "needs_review";
        updateData.needsRebook = false;
        updateData.rebookTrigger =
          cancelAlert === "customer"
            ? "customer_cancelled"
            : cancelAlert === "returned"
              ? "returned_to_seller"
              : "cancellation_unverified";
        updateData.riderCancellationReason = reason;
        updateData.delivery = deliveryMirror({
          status: "needs_review",
          riderCancellationReason: reason,
        });
        break;
      }

      // Genuine carrier fault: the scheduled worker re-dispatches with the
      // NEXT provider, never the one that cancelled.
      updateData.status = {
        code: "RIDER_CANCELLED",
        label: "Rider cancelled — rebook required",
        kind: "in_progress",
        terminal: false,
      };
      updateData.deliveryStatus = "rider_cancelled";
      updateData.needsRebook = true;
      updateData.rebookTrigger = "carrier_cancelled";
      updateData.riderCancellationReason = reason;
      updateData.delivery = deliveryMirror({
        status: "rider_cancelled",
        riderCancellationReason: reason,
      });
      break;
    }
  }

  // Live rider coordinates ride every callback that actually carries them.
  if (riderGps) {
    updateData.delivery = {
      ...(updateData.delivery || deliveryMirror({})),
      riderLocation: riderGps,
      riderLocationAt: FieldValue.serverTimestamp(),
    };
  }

    // COD cash settlement in THIS transaction, before the DELIVERED write.
    let statementFlag: any = null;
    if (event === "DELIVERED") {
      const cashSettlement = await applyProviderDeliveredCashSettlementInTx(tx, currentOrder, orderRef.id);
      statementFlag = cashSettlement.statementFlag;
      Object.assign(updateData, cashSettlement.patch);
    }

    tx.set(orderRef, updateData, { merge: true });
    return { kind: "ok" as const, cancelAlert, branchId: currentOrder.branchId, statementFlag };
  };

  const txOutcome: any =
    db && typeof (db as any).runTransaction === "function"
      ? await (db as any).runTransaction(applyPorterWebhookEvent)
      : // Test shims without transactions still get the same fresh re-check.
        await applyPorterWebhookEvent({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        });

  if (txOutcome?.kind === "superseded") {
    console.warn(
      `[Porter Webhook] Superseded ${rawEvent} parked: callback porterOrderId=${callbackBookingId || "n/a"} vs order binding porterOrderId=${txOutcome.boundPorterOrderId || "n/a"} dispatchOrderId=${txOutcome.boundDispatchOrderId || "n/a"} provider=${txOutcome.boundProvider || "n/a"} — order untouched`
    );
    try {
      await db
        .collection("unmatched_porter_events")
        .doc(parkId)
        .set(
          {
            orderId: orderRef.id,
            hintOrderId: orderId || null,
            porterOrderId: porterOrderId || null,
            boundPorterOrderId: txOutcome.boundPorterOrderId,
            boundDispatchOrderId: txOutcome.boundDispatchOrderId,
            boundProvider: txOutcome.boundProvider,
            rawEvent: rawEvent || null,
            status: "needs_review",
            reason: "superseded_booking",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      await captureErrorSnapshot({
        source: "porter",
        severity: "high",
        message: `Superseded Porter ${rawEvent} parked — the order no longer owns this booking, so no state was flipped`,
        orderId: orderRef.id,
      });
    } catch (err) {
      console.warn("[Porter Webhook] Failed to park superseded event:", (err as any)?.message || err);
    }
    await markProcessed();
    return;
  }
  if (txOutcome?.kind === "missing") {
    console.warn(`[Porter Webhook] Order vanished before ${rawEvent} could be applied — parking (no write)`);
    try {
      await db
        .collection("unmatched_porter_events")
        .doc(parkId)
        .set(
          {
            orderId: orderRef.id,
            porterOrderId: porterOrderId || null,
            rawEvent: rawEvent || null,
            status: "needs_review",
            reason: "no_matching_order",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    } catch {
      // Parking is best-effort; the warn above is the trail.
    }
    await markProcessed();
    return;
  }
  if (txOutcome?.kind === "terminal") {
    console.log(
      `[Porter Webhook] Late ${rawEvent} after ${txOutcome.customerCancelled ? "customer cancel" : txOutcome.currentDeliveryStatus} ignored (no rewind)`
    );
    await markProcessed();
    return;
  }
  if (txOutcome?.kind === "stale") {
    console.warn(
      `[Porter Webhook] Out-of-order ${rawEvent} ignored (event ${eventTs} < stored ${txOutcome.storedTs})`
    );
    try {
      await db.collection("unmatched_porter_events").doc(parkId).set(
        {
          orderId: orderId || null,
          porterOrderId: porterOrderId || null,
          rawEvent: rawEvent || null,
          status: "needs_review",
          reason: "stale_provider_event",
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } catch {
      // Parking is best-effort; the warn above is the trail.
    }
    await markProcessed();
    return;
  }
  if (txOutcome?.kind !== "ok") {
    throw new Error("handlePorterWebhook: unrecognised transaction outcome");
  }
  const cancelAlert = txOutcome.cancelAlert;
  const webhookBranchId = txOutcome.branchId;
  if (txOutcome.statementFlag) logCashCompletionAfterStatement(txOutcome.statementFlag);
  await markProcessed();

  // Branch alert follows the classified cause: only a carrier fault asks for
  // a rebook; customer/returned/unverified cancellations ask for manual review.
  if (event === "RIDER_CANCELLED" || event === "NO_RIDERS_FOUND") {
    const carrierCancel = cancelAlert === "carrier";
    try {
      const branchId = webhookBranchId;
      if (typeof branchId === "string" && branchId) {
        const { dispatchFCM } = await import("../notifications/fcm.service");
        await dispatchFCM({
          topic: `branch_${branchId}_orders`,
          title: carrierCancel
            ? "Rider cancelled — rebook needed"
            : "Delivery cancelled — manual review",
          body: carrierCancel
            ? `Order #${orderRef.id.substring(0, 6)} lost its rider. Open the delivery queue to rebook.`
            : `Order #${orderRef.id.substring(0, 6)}: cancellation needs staff review — no automatic rebook.`,
          data: {
            type: carrierCancel ? "rider_cancelled" : "dispatch_manual_review",
            orderId: orderRef.id,
            needsRebook: carrierCancel ? "true" : "false",
          },
          purpose: "operational",
          actor: { trusted: true },
        });
      }
    } catch (err: any) {
      console.warn("[Porter Webhook] branch rebook alert failed:", err?.message || err);
    }
  }
}

/**
 * 1-Click re-booking for cancelled Porter riders.
 *
 * Guarded (B2-S1, H-M8/H22): only orders the courier actually dropped
 * (rider_cancelled / needs_review / dispatch_failed, or an explicit
 * needsRebook flag) may rebook — rebooking a live dispatch would pay for a
 * second rider on the same order.
 */
export async function rebookPorterRider(
  orderId: string,
  staffName?: string,
  caller?: StaffCaller,
  opts?: { idempotencyKey?: string }
) {
  // Porter is RETIRED — rebooking re-arms the same paid carrier call, so it is
  // refused exactly like a fresh booking. In-house assignment is the fallback.
  if (!config.porter.enabled) {
    const retired: any = new Error(
      "Porter is retired as a delivery partner. Use Borzo, Shadowfax, or assign an in-house rider instead."
    );
    retired.statusCode = 409;
    retired.code = "PORTER_RETIRED";
    throw retired;
  }
  const orderSnap = await db.collection("orders").doc(orderId).get();
  const order = (orderSnap.exists ? orderSnap.data() : undefined) as any;
  const rebookable =
    order?.needsRebook === true ||
    // Failed dispatches whose auto-rebook flag was cleared after exhausting
    // its attempts (autoRebookDispatchWorker) must stay manually rebookable.
    order?.dispatchStatus === "dispatch_failed" ||
    ["rider_cancelled", "needs_review", "dispatch_failed"].includes(order?.deliveryStatus);
  if (!rebookable) {
    const err: any = new Error(
      "This order is not waiting for a rebook — only cancelled, failed, or review-flagged dispatches can be rebooked."
    );
    err.statusCode = 409;
    err.code = "NOT_REBOOKABLE";
    throw err;
  }
  return await bookPorterRider(orderId, staffName, caller, opts);
}

/**
 * Generates a cryptographically secure 4-digit delivery verification OTP (India QSR handover compliance).
 */
export function generateDeliveryOtp(): string {
  return String(crypto.randomInt(1000, 10000));
}

export interface ManualBranchDispatchParams {
  orderId: string;
  riderName: string;
  riderPhone: string;
  staffName?: string;
  notes?: string;
  /** Authenticated staff caller — enforced when present (all HTTP routes pass it). */
  caller?: StaffCaller;
}

/**
 * Manual Dispatch from Branch POS Terminal device when Porter 3PL courier is unavailable.
 *
 * Cross-path exclusion (in-house vs external): the assignment is decided and
 * written in ONE transaction that re-reads the order. It refuses a terminal
 * order, an active external binding, a live manual assignment for a different
 * rider, and any pending generic/Porter claim lease. An EXPIRED lease is
 * refused too — the crash that stranded it may have happened AFTER the
 * provider POST, so it is not evidence the remote booking was cancelled, and
 * this function never claims a provider-side cancellation it cannot perform.
 *
 * Replaying the SAME rider on an already-manual order is idempotent: nothing
 * is written, so `dispatchedAt` / `updatedAt` are untouched.
 */
export async function manualBranchDispatch(params: ManualBranchDispatchParams) {
  const { orderId, staffName, notes, caller } = params;
  const riderName = typeof params.riderName === "string" ? params.riderName.trim() : "";
  const riderPhone = typeof params.riderPhone === "string" ? params.riderPhone.trim() : "";

  if (!orderId) {
    throw new Error("orderId, riderName, and riderPhone are required for manual branch dispatch");
  }
  // Blank (or whitespace-only) rider identity would dispatch an anonymous
  // rider the store cannot hand food to — reject before any read or write.
  if (!riderName || !riderPhone) {
    const invalid: any = new Error(
      "Rider name and phone number are required for manual branch dispatch — blank values are rejected."
    );
    invalid.statusCode = 400;
    invalid.code = "INVALID_RIDER_DETAILS";
    throw invalid;
  }

  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) throw orderMissingError(orderId);
  // Fast pre-check for the common denial; authorization is re-evaluated
  // against the document as read INSIDE the transaction below.
  if (caller) await assertOrderBranchAccess(caller, orderDoc.data()!);

  // No non-transactional path: a check-then-act assignment is exactly the race
  // (and the stale pre-read) this guard exists to close.
  if (!db || typeof (db as any).runTransaction !== "function") {
    const err: any = new Error(
      "Manual branch dispatch requires transactional storage — refusing to assign a rider without a race-safe re-read."
    );
    err.statusCode = 503;
    err.code = "TRANSACTION_UNAVAILABLE";
    throw err;
  }

  // Everything this call can state truthfully. Timestamps are deliberately
  // NOT here: they are serverTimestamp() sentinels in the write below, which
  // resolve only after commit and are not safely serializable, so the fresh
  // response must not echo them as if they were real values.
  const manualFields = {
    dispatchType: MANUAL_BRANCH_DISPATCH_TYPE,
    deliveryStatus: "dispatched" as const,
    riderName,
    riderPhone,
    riderVehicleNumber: "Local / In-Store",
    dispatchedBy: staffName || "unattributed",
    manualDispatchNotes: notes || "Dispatched via Branch POS Terminal fallback",
    // An in-house rider settles any pending auto-rebook: leaving needsRebook
    // set would make the worker book a 3PL rider ALONGSIDE this one (double
    // rider on one order).
    needsRebook: false,
    rebookTrigger: null,
    autoRebookAttempts: 0,
    // An in-house rider is a live allocation: clear any stale accept-overdue
    // marker left by the previous provider booking.
    dispatchAcceptOverdue: false,
    dispatchAcceptOverdueAtMs: null,
    dispatchAcceptOverdueProvider: null,
  };

  const manualWrite = {
    ...manualFields,
    dispatchedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  const storedManualSummary = (d: any) => ({
    success: true,
    orderId,
    dispatchType: MANUAL_BRANCH_DISPATCH_TYPE,
    deliveryStatus: "dispatched" as const,
    riderName: d.riderName,
    riderPhone: d.riderPhone,
    riderVehicleNumber: d.riderVehicleNumber,
    dispatchedBy: d.dispatchedBy,
    dispatchedAt: d.dispatchedAt,
    manualDispatchNotes: d.manualDispatchNotes,
    needsRebook: d.needsRebook ?? false,
    rebookTrigger: d.rebookTrigger ?? null,
    autoRebookAttempts: d.autoRebookAttempts ?? 0,
    updatedAt: d.updatedAt,
    reused: true as const,
  });

  const outcome: any = await (db as any).runTransaction(async (tx: any) => {
    const fresh = await tx.get(orderDoc.ref);
    const d = (fresh.exists ? fresh.data() : undefined) as any;
    if (!d) return { missing: true as const };
    // Re-authorize on the FRESH document: the pre-read verdict can be stale
    // (order re-linked to another branch between read and write).
    if (caller) await assertOrderBranchAccess(caller, d);

    const terminal = porterTerminalStatus(d);
    if (terminal) return { terminal };
    // P1-D: a local release whose REMOTE cancellation is unproven still OWNS
    // the order. `dispatchCancel` nulls the active ids and settles
    // `rider_cancelled`, so every binding guard below reads "free" — assigning
    // an in-house rider here would put two riders on one delivery. Checked
    // before any other decision, exactly like claimDispatch in the router.
    const unconfirmedCancel = pendingCancelBlocking(d);
    if (unconfirmedCancel) return { unconfirmedCancel };
    // CUS-16 re-check on the FRESH document: a capture may have landed after
    // the pre-read, or (more importantly) may still be absent — no in-house
    // rider is assigned to an unpaid online order. A paid channel passes.
    assertOnlineOrderPaid(d);
    // An ACTIVE external binding is a live dispatch: staff must cancel it.
    if (hasActiveProviderBinding(d)) {
      return {
        conflict: `This order is already dispatched via ${
          d.dispatchProvider || "an external provider"
        } — cancel that dispatch before assigning an in-house rider.`,
      };
    }
    // BLOCKER (GLM review): an INACTIVE status no longer proves the binding is
    // gone. A lingering porterOrderId/dispatchOrderId/borzoOrderId/
    // shadowfaxOrderId can still be resolved by the provider webhook, which
    // would then overwrite this in-house assignment (or re-arm auto-rebook).
    // We cannot cancel a remote booking from here, so refuse until it is
    // reconciled — never write an in-house rider over an unresolved booking.
    if (unresolvedProviderOrderIds(d).length > 0) return { needsReconciliation: true as const };
    if (isManualBranchAssignmentActive(d)) {
      const sameRider =
        String(d.riderName ?? "").trim() === riderName &&
        String(d.riderPhone ?? "").trim() === riderPhone;
      // Idempotent replay: return the stored assignment, write nothing.
      if (sameRider) return { reuse: d };
      return {
        conflict:
          "This order is already assigned to a different in-house rider — cancel that assignment before assigning another.",
      };
    }
    if (isFreshGenericDispatchClaim(d) || isFreshPorterDispatchClaim(d)) {
      return { busy: true as const };
    }
    // Conservative: an expired lease is not proof of a cancelled remote
    // booking. Never mutate/clear it here (no fake provider cancellation).
    if (hasPendingDispatchClaim(d)) return { staleClaim: true as const };
    if (d.porterDispatchStatus === "needs_reconciliation") {
      return { needsReconciliation: true as const };
    }
    // STRESS SWEEP 2026-10-24: the BORZO/SHADOWFAX ambiguous-book path parks
    // the SAME reconciliation state on `dispatchStatus` with all provider ids
    // released (dispatch.router.ts buildReleasedBindingWrite) — a remote
    // courier may already be booked even though every id has been nulled.
    // Refusing only the Porter spelling let an in-house rider be layered over
    // that booking (two riders, one order).
    if (d.dispatchStatus === "needs_reconciliation") {
      return { needsReconciliation: true as const };
    }
    if (d.dispatchPendingCorrelation !== null && d.dispatchPendingCorrelation !== undefined) {
      return { needsReconciliation: true as const };
    }

    // F6 (integration-truth 2026-11-20, cycle 3): a COD delivery must reach the
    // door with a hand-over code. The paid lane mints its code at confirmation
    // from the gateway capture; the cash lane has no capture, so the code is
    // minted HERE — the moment a rider actually takes the food. `undefined` for
    // every non-cash lane and for an order already handed over, so this write
    // can neither invent a code nor reissue a consumed one.
    const mintedOtp = mintCashDeliveryOtp(d, orderDoc.ref.id);
    // Re-arm an order stranded in `RIDER_CANCELLED` so delivery OTP lookup,
    // verification, and Petpooja rider-status pushes accept the new rider.
    const restoreFromRiderCancelled =
      String(d?.status?.code || "").toUpperCase() === "RIDER_CANCELLED"
        ? {
            status: {
              code: "READY_FOR_PICKUP",
              label: "Ready for pickup",
              kind: "in_progress",
              terminal: false,
            },
          }
        : {};

    const nextGen =
      (typeof d.dispatchGeneration === "number" && Number.isFinite(d.dispatchGeneration)
        ? d.dispatchGeneration
        : 0) + 1;
    tx.set(orderDoc.ref, {
      ...manualWrite,
      dispatchGeneration: nextGen,
      ...restoreFromRiderCancelled,
      ...(mintedOtp
        ? { deliveryOtpHash: mintedOtp.deliveryOtpHash, deliveryOtpVersion: mintedOtp.deliveryOtpVersion }
        : {}),
    }, { merge: true });
    return { ok: true as const };
  });

  if (outcome?.missing) throw orderMissingError(orderId);
  if (outcome?.terminal) throw manualAssignmentLockedError(outcome.terminal);
  if (outcome?.unconfirmedCancel) throw dispatchCancelUnconfirmedError(outcome.unconfirmedCancel);
  if (outcome?.conflict) throw manualAssignmentConflictError(outcome.conflict);
  if (outcome?.busy) throw dispatchInProgressError();
  if (outcome?.staleClaim) throw manualAssignmentClaimStaleError();
  if (outcome?.needsReconciliation) throw manualAssignmentReconciliationError();
  if (outcome?.reuse) return storedManualSummary(outcome.reuse);
  if (!outcome?.ok) {
    // Fail closed: a future return shape must not silently report success
    // without the order having been flipped.
    throw new Error("manualBranchDispatch: unrecognised transaction outcome");
  }

  try {
    const { flushPetpoojaRiderStatusPush } = await import("../petpooja/riderStatusUpdate");
    await flushPetpoojaRiderStatusPush(orderId).catch(() => undefined);
  } catch {
    // Best-effort post-commit push; never fail the in-house assignment.
  }

  // Fresh assignment: only the resolved values are returned. The committed
  // timestamps are sentinels at this point (no read-back), so echoing them
  // would assert a resolution that has not happened; a caller that needs them
  // reads the order (the replay path returns the stored values below).
  return {
    success: true,
    orderId,
    ...manualFields,
  };
}

/**
 * A8-7: page the whole active set instead of a single unfiltered 25-row page.
 *
 * Both poller queries fetched `.limit(25)` on the dispatch legs and only THEN
 * filtered by provider + staleness, so in a fleet with more than 25 active
 * deliveries a stale order outside the first page was never polled, never
 * advanced its poll count, and never reached its dead-letter escalation.
 * The shared cursor scan walks the whole active set; the per-tick provider-call
 * budget (`PORTER_POLL_CALL_BUDGET`) still bounds the CALLS.
 */
const PORTER_POLL_CALL_BUDGET = 25;

/**
 * 5-Minute Polling Fallback Worker for active Porter deliveries with delayed webhooks (> 15 minutes).
 */
export async function pollActivePorterOrdersWorker(): Promise<{
  polledCount: number;
  updatedCount: number;
}> {
  const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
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
        if (!order?.porterOrderId) return false;
        // A row that moved to another carrier belongs to that carrier's poller.
        if (order?.dispatchProvider && order.dispatchProvider !== "porter") return false;
        const toMs = (v: any): number => (v?.toMillis ? v.toMillis() : Number(v) || 0);
        const lastTouch = Math.max(toMs(order?.updatedAt), toMs(order?.lastPolledAt));
        return now - lastTouch >= FIFTEEN_MINUTES_MS;
      },
      PORTER_POLL_CALL_BUDGET
    );
  } catch (err: any) {
    console.error("[Porter Polling Worker] query failed:", err?.message || err);
    return { polledCount: 0, updatedCount: 0 };
  }

  let polledCount = 0;
  let updatedCount = 0;

  // Skip empty ticks: nothing stale → no fetches, no writes.
  if (staleDocs.length === 0) {
    return { polledCount, updatedCount };
  }

  const pollOne = async (doc: any): Promise<"updated" | "polled"> => {
    const order = doc.data();
    const porterOrderId = order.porterOrderId;
    const lastUpdated = order.updatedAt?.toMillis ? order.updatedAt.toMillis() : 0;
    const timeSinceUpdate = now - lastUpdated;

    // Dead-letter accounting: unbounded polling during a Porter outage
    // re-GETs stale orders forever. After MAX_POLLS failures (or 2h
    // staleness) the order moves to needs_review with a branch alert.
    const MAX_FAILED_POLLS = 12;
    const STALE_MS = 2 * 60 * 60 * 1000;
    const failCount = Number(order.porterPollCount || 0) + 1;
    const recordPollFailure = async (reason: string) => {
      // Transactional fresh-read write (webhook parity): a failCount/escalation
      // computed from the pre-GET snapshot must never clobber an order that was
      // delivered, cancelled, contained, or rebooked to another booking/provider
      // while the GET was in flight. Ownership + terminal guards re-verified on
      // the fresh snapshot; the count is recomputed from it too.
      let outcome: {
        applied: boolean;
        escalated: boolean;
        failCount: number;
        branchId: unknown;
      } = { applied: false, escalated: false, failCount, branchId: order.branchId };
      const applyFailure = async (tx: any) => {
        const freshSnap = await tx.get(doc.ref);
        const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
        if (!fresh) return;
        if (!porterOwnsBooking(fresh, porterOrderId)) return;
        if (porterPollGuardBlocks(fresh)) return;
        if (fresh.needsRebook === true) return;
        const freshFailCount = Number(fresh.porterPollCount || 0) + 1;
        const freshUpdatedMs =
          typeof fresh.updatedAt?.toMillis === "function"
            ? fresh.updatedAt.toMillis()
            : Number(fresh.updatedAt) || 0;
        const silentFor = freshUpdatedMs > 0 ? now - freshUpdatedMs : 0;
        const escalated = freshFailCount >= MAX_FAILED_POLLS || silentFor >= STALE_MS;
        outcome = { applied: true, escalated, failCount: freshFailCount, branchId: fresh.branchId };
        // Preserve updatedAt on non-escalated failures so the 2h silence clock
        // keeps its true age; lastPolledAt throttles the next poll.
        tx.set(
          doc.ref,
          escalated
            ? {
                deliveryStatus: "needs_review",
                needsRebook: true,
                porterPollCount: freshFailCount,
                porterLastPollError: reason,
                updatedAt: FieldValue.serverTimestamp(),
              }
            : {
                porterPollCount: freshFailCount,
                porterLastPollError: reason,
                lastPolledAt: FieldValue.serverTimestamp(),
              },
          { merge: true }
        );
      };
      if (db && typeof (db as any).runTransaction === "function") {
        await (db as any).runTransaction(applyFailure);
      } else {
        await applyFailure({
          get: (ref: any) => ref.get(),
          set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
        });
      }
      if (!outcome.applied || !outcome.escalated) return;
      const branchId =
        typeof outcome.branchId === "string" && outcome.branchId ? outcome.branchId : undefined;
      const { captureErrorSnapshot } = await import("../../core/errors");
      await captureErrorSnapshot({
        source: "porter",
        severity: "high",
        message: `Porter tracking dark for order ${doc.id} (${outcome.failCount} failed polls) — needs manual review/rebook`,
        orderId: doc.id,
        branchId,
      });
      if (typeof branchId === "string" && branchId) {
        try {
          const { dispatchFCM } = await import("../notifications/fcm.service");
          await dispatchFCM({
            topic: `branch_${branchId}_orders`,
            title: "Delivery tracking lost — review needed",
            body: `Order #${doc.id.substring(0, 6)} has no courier updates. Check Porter or rebook.`,
            data: { type: "porter_tracking_lost", orderId: doc.id, needsRebook: "true" },
            purpose: "operational",
            actor: { trusted: true },
          });
        } catch {
          // Alert best-effort; snapshot above is the durable trail.
        }
      }
    };
    try {
      if (config.mock.porterDispatch) {
        // Advance mock order if in transit > 20 mins
        if (timeSinceUpdate >= 20 * 60 * 1000) {
          await doc.ref.set(
            {
              status: {
                code: "OUT_FOR_DELIVERY",
                label: "Out for delivery",
                kind: "in_progress",
                terminal: false,
              },
              deliveryStatus: "in_transit",
              lastPolledAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return "updated";
        }
        return "polled";
      } else if (config.porter.apiKey) {
        const response = await fetch(`${config.porter.baseUrl}/v1/orders/${porterOrderId}`, {
        // Loop: hung gateway held the function until platform timeout.
        signal: AbortSignal.timeout(15_000),
          headers: {
            "x-api-key": config.porter.apiKey,
            "Content-Type": "application/json",
          },
        });

        if (response.ok) {
          const data = await response.json();
          const rawPollStatus = data.status || data.event || data.order_status || data.orderStatus;
          const normalized = normalizePorterEvent(rawPollStatus);
          const driver = data.driver_details || data.driver || {};
          const isCancelPoll = normalized === "RIDER_CANCELLED";

          // A8-4 + P1: the fresh-binding/terminal recheck, the status patch
          // (incl. cancellation classification from the FRESH order), and the
          // write happen in ONE transaction. A DELIVERED webhook (or a carrier
          // cancel + auto-rebook to another provider) that landed during the
          // 15s GET must win: the stale poll result is dropped instead of
          // regressing a terminal order or writing onto the replacement booking.
          // A polled CANCELLED/RIDER_CANCELLED/NO_RIDERS_FOUND applies the same
          // review/rebook semantics as the webhook instead of resetting the
          // failure counter and leaving the order in flight forever.
          let applied = false;
          let cancelAlert: PorterCancelAlert | null = null;
          let cancelBranchId: unknown;
          let pollStatementFlag: any = null;
          const applyPoll = async (tx: any) => {
            const freshSnap = await tx.get(doc.ref);
            const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
            if (!fresh) return;
            if (!porterOwnsBooking(fresh, porterOrderId)) return;
            if (porterPollGuardBlocks(fresh, { allowCustomerCancelled: isCancelPoll })) return;

            const updatePayload: Record<string, any> = {
              lastPolledAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
              porterPollCount: 0,
              porterLastPollError: null,
            };
            if (driver.name) updatePayload.riderName = driver.name;
            if (driver.phone) updatePayload.riderPhone = driver.phone;
            if (driver.vehicle_number) updatePayload.riderVehicleNumber = driver.vehicle_number;
            // A polled rider allocation/identity is a live acceptance: clear
            // the accept-overdue marker just like the webhook path (except on a
            // cancel poll, which is a park, not an acceptance).
            if (
              !isCancelPoll &&
              (normalized === "DRIVER_ALLOCATED" || driver.name || driver.phone)
            ) {
              updatePayload.dispatchAcceptOverdue = false;
              updatePayload.dispatchAcceptOverdueAtMs = null;
              updatePayload.dispatchAcceptOverdueProvider = null;
            }

            if (isCancelPoll) {
              const classified = classifyPorterCancellation(fresh, data, rawPollStatus);
              cancelAlert = classified.cancelAlert;
              cancelBranchId = fresh.branchId;
              const deliveryMirror = {
                ...(fresh.delivery && typeof fresh.delivery === "object" ? fresh.delivery : {}),
                provider: fresh.dispatchProvider || "porter",
                providerOrderId:
                  fresh.porterOrderId != null ? String(fresh.porterOrderId) : String(porterOrderId),
                riderCancellationReason: classified.reason,
              };
              if (classified.cancelAlert !== "carrier") {
                updatePayload.deliveryStatus = "needs_review";
                updatePayload.needsRebook = false;
                updatePayload.rebookTrigger =
                  classified.cancelAlert === "customer"
                    ? "customer_cancelled"
                    : classified.cancelAlert === "returned"
                      ? "returned_to_seller"
                      : "cancellation_unverified";
                updatePayload.riderCancellationReason = classified.reason;
                updatePayload.delivery = { ...deliveryMirror, status: "needs_review" };
              } else {
                updatePayload.status = {
                  code: "RIDER_CANCELLED",
                  label: "Rider cancelled — rebook required",
                  kind: "in_progress",
                  terminal: false,
                };
                updatePayload.deliveryStatus = "rider_cancelled";
                updatePayload.needsRebook = true;
                updatePayload.rebookTrigger = "carrier_cancelled";
                updatePayload.riderCancellationReason = classified.reason;
                updatePayload.delivery = { ...deliveryMirror, status: "rider_cancelled" };
              }
            } else if (normalized === "STARTED_DELIVERY") {
              updatePayload.status = {
                code: "OUT_FOR_DELIVERY",
                label: "Out for delivery",
                kind: "in_progress",
                terminal: false,
              };
              updatePayload.deliveryStatus = "in_transit";
            } else if (normalized === "DELIVERED") {
              updatePayload.status = {
                code: "DELIVERED",
                label: "Delivered",
                kind: "completed",
                terminal: true,
              };
              updatePayload.deliveryStatus = "delivered";
              // COD cash settlement in THIS transaction, before the write.
              const cashSettlement = await applyProviderDeliveredCashSettlementInTx(tx, fresh, doc.id);
              pollStatementFlag = cashSettlement.statementFlag;
              Object.assign(updatePayload, cashSettlement.patch);
            }

            if (fresh.needsRebook === true && !updatePayload.deliveryStatus) return;
            tx.set(doc.ref, updatePayload, { merge: true });
            applied = true;
          };
          if (db && typeof (db as any).runTransaction === "function") {
            await (db as any).runTransaction(applyPoll);
          } else {
            await applyPoll({
              get: (ref: any) => ref.get(),
              set: (ref: any, payload: any, opts?: any) => ref.set(payload, opts),
            });
          }
          if (applied && pollStatementFlag) logCashCompletionAfterStatement(pollStatementFlag);
          if (applied && isCancelPoll && typeof cancelBranchId === "string" && cancelBranchId) {
            try {
              const { dispatchFCM } = await import("../notifications/fcm.service");
              const carrierCancel = cancelAlert === "carrier";
              await dispatchFCM({
                topic: `branch_${cancelBranchId}_orders`,
                title: carrierCancel ? "Rider cancelled — rebook needed" : "Delivery cancelled — manual review",
                body: carrierCancel
                  ? `Order #${doc.id.substring(0, 6)} lost its rider. Open the delivery queue to rebook.`
                  : `Order #${doc.id.substring(0, 6)}: cancellation needs staff review — no automatic rebook.`,
                data: {
                  type: carrierCancel ? "rider_cancelled" : "dispatch_manual_review",
                  orderId: doc.id,
                  needsRebook: carrierCancel ? "true" : "false",
                },
                purpose: "operational",
                actor: { trusted: true },
              });
            } catch (err: any) {
              console.warn("[Porter Polling Worker] branch cancel alert failed:", err?.message || err);
            }
          }
          return applied ? "updated" : "polled";
        } else {
          await recordPollFailure(`Porter API HTTP ${response.status}`);
          return "polled";
        }
      }
      return "polled";
    } catch (err: any) {
      console.warn(`[Porter Polling Worker] Failed to poll order ${doc.id}: ${err.message}`);
      await recordPollFailure(err?.message || "poll exception");
      // Re-throw so Promise.allSettled captures the failure properly
      throw err;
    }
  };

  // Concurrent fetch (B4-S1, M32): the serial loop did up to 25 blocking
  // GETs per 5-min tick — one slow Porter response stalled the rest. Bounded
  // chunks of 5 keep latency flat without hammering the courier API. One bad
  // order still never aborts the rest (allSettled per chunk).
  const POLL_CHUNK_SIZE = 5;
  for (let i = 0; i < staleDocs.length; i += POLL_CHUNK_SIZE) {
    const chunk = staleDocs.slice(i, i + POLL_CHUNK_SIZE);
    const results = await Promise.allSettled(chunk.map((doc: any) => pollOne(doc)));
    for (const res of results) {
      if (res.status === "fulfilled") {
        polledCount++;
        if (res.value === "updated") updatedCount++;
      } else {
        polledCount++;
        console.warn("[Porter Polling Worker] chunk item threw, continuing batch:", res.reason);
      }
    }
  }

  return { polledCount, updatedCount };
}
