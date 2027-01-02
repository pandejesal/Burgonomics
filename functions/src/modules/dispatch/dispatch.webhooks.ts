import * as crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import type { DocumentReference } from "firebase-admin/firestore";
import { config, isDeclaredProduction } from "../../config/env";
import { captureErrorSnapshot } from "../../core/errors";
import { computeHmacSha256, isSafeDocId, timingSafeEqual } from "../../core/security";
import {
  borzoWebhookEnvelopeSchema,
  shadowfaxWebhookEnvelopeSchema,
} from "../../core/validation";
import { db } from "../../core/firebase";
import { dispatchFCM } from "../notifications/fcm.service";
import {
  confirmPendingCancelFromProvider,
  pendingCancelMatchesBooking,
} from "./dispatch.cancelPending";
import { applyProviderDeliveredCashSettlementInTx } from "../orders/settlements/providerDeliveredCash";
import { logCashCompletionAfterStatement } from "../settlements/cashCompletion";
import { sanitizeTrackingUrl } from "./providers/shared";
import { DISPATCH_MAP_PROVIDER, providerQualifiedDispatchId, readDispatchOrderMap } from "./dispatchOrderMap";
import {
  flushPetpoojaRiderStatusPush,
  mapOrderToPetpoojaRiderStatus,
  petpoojaRiderStatusEligibility,
} from "../petpooja/riderStatusUpdate";

/**
 * Borzo / Shadowfax webhook intake (DR10).
 *
 * Porter's webhook lives in porter.service.ts and is untouched — this file
 * mirrors its fail-closed shape for the other two providers:
 *   1. Signature verify (empty secret denies; no mock bypass). Borzo sends
 *      HMAC-SHA256 in X-DV-Signature (Callback Secret Key, doc-confirmed);
 *      Shadowfax callbacks must likewise carry HMAC-SHA256 over the RAW body.
 *      A static shared-header value is accepted ONLY as a non-production
 *      compatibility path when `config.shadowfax.contractVerified` is true and
 *      never in declared production (see verifyDispatchWebhookSignature).
 *   2. Provider-aware payload extraction (real doc shapes): Borzo wraps
 *      `{event_type, event_datetime, order|delivery:{status, order_id,
 *      client_order_id, courier}}`, Shadowfax sends
 *      `{order_status, sfx_order_id, client_order_id, rider_*}`; generic
 *      `event`/`order_id` payloads keep working for tests/legacy.
 *   3. Event normalization → canonical lifecycle events; known-but-inert
 *      lifecycle noise (Borzo order `new`/`available`/…) marks processed
 *      silently; a documented-but-unmapped return/reattempt status is recorded
 *      for review WITHOUT an error snapshot; unknown parks.
 *   4. Deterministic dedup + freshness gate. Only `processed` dedups — a
 *      PARKED event stays re-attemptable on provider redelivery. To make that
 *      real on the wire, the race class (a provider order with no binding yet)
 *      answers non-2XX via DispatchWebhookRetryRequested so the vendor's own
 *      retry schedule keeps running; terminal parks still answer 2XX.
 *   5. Order resolution via dispatch_order_map FIRST, hint only when the
 *      order's own dispatchOrderId confirms it (conflict AND an unbound order
 *      → park, never guess).
 *      5b. Pre-mutation OWNERSHIP proof: the resolved order's CURRENT binding
 *      (dispatchProvider + dispatchOrderId, rewritten by every book/rebook)
 *      must match the callback — a superseded rebook binding (the stale map
 *      entry), a foreign provider, or binding-less metadata parks HIGH before
 *      any order/rider/status/rebook field is written.
 *   6. Late non-terminal events after a terminal delivery status
 *      (`delivered`/`cancelled` — same set dispatchBook locks) are ignored.
 *   6b. Cancel containment: customer-cancel / returned-parcel causes are
 *      manual-review outcomes on the existing `needs_review` dispatch state
 *      (needsRebook=false, cause in rebookTrigger/reason; order.status is
 *      NOT written) and the containment is STICKY — a later carrier cancel
 *      or arrival on the same booking cannot unwed it onto the auto-rebook
 *      flow. The cause comes from the canonical event name AND the vendor's
 *      free-text cancellation reason (Borzo `reason_text` /
 *      `status_description`): an unclassifiable reason is ALSO manual review
 *      (`rebookTrigger: "cancellation_unverified"`), never an automatic
 *      rebook. Ordinary carrier cancels keep rider_cancelled + needsRebook.
 *   7. Canonical field switch (duplicated from porter — deliberate: do NOT
 *      refactor porter's webhook, its tests must stay green).
 */

export type DispatchWebhookProvider = "borzo" | "shadowfax";

/**
 * "Parked, but ask the provider to retry."
 *
 * Thrown AFTER the event is parked, for the one park class that a retry can
 * still resolve: an event that names a real provider order with no binding yet
 * (the callback raced our `dispatch_order_map` write, which happens after the
 * provider's book response). Evidence: Borzo's Integration doc retries a
 * callback with increasing intervals for 24h until it receives a 2XX — so
 * returning 200 on a race would silently END the retry schedule and leave the
 * order stuck until a human reads the review row. A non-2XX keeps the vendor's
 * own retry loop alive, and parked events are re-attemptable by design (only
 * `processed` dedups).
 *
 * THE WINDOW IS PER PROVIDER, and the difference is operationally huge:
 *   - Borzo:   increasing intervals, up to 24h.
 *   - Shadowfax: "5-minute intervals, up to 7 attempts" (callbacks page) — the
 *     ladder is DEAD after ~35 minutes. Past that, nothing redelivers: the
 *     Shadowfax reconciler (`shadowfax.reconcile.ts`, GET /status/) is the only
 *     recovery, which is why it runs on the same 5-minute cadence.
 *
 * Deliberately NOT thrown for terminal parks (id conflict, unsafe hint, unknown
 * event, no reference at all): retrying cannot change those, and 24h of retries
 * would be noise. This is a plain Error with a statusCode, so index.ts's
 * existing error path maps it without a handler change.
 */
export class DispatchWebhookRetryRequested extends Error {
  statusCode: number;
  code: string;
  constructor(message: string) {
    super(message);
    this.name = "DispatchWebhookRetryRequested";
    this.statusCode = 503;
    this.code = "DISPATCH_WEBHOOK_RETRY";
  }
}

const DISPATCH_WEBHOOK_FRESHNESS_MS = 15 * 60 * 1000;
const DISPATCH_WEBHOOK_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Terminal delivery states — identical to dispatchBook's own locked set
 * (`dispatch.router.ts:assertDispatchNotLocked`). A late callback must not
 * rewind EITHER state: a `cancelled` order is as final as a `delivered` one,
 * otherwise a late `courier_assigned` resurrects it as `dispatched` (finding 10).
 */
const TERMINAL_DELIVERY_STATUSES: readonly string[] = ["delivered", "cancelled"];

export function terminalDeliveryStatus(d: any): string | null {
  // Cancelled-code shapes FIRST: legacy/string statuses and writers that stamp
  // `{code: "CANCELLED"}` (or kind "cancelled") without `terminal: true` are
  // still final — customerCancel's own terminal predicate reads the code the
  // same way. Letting them through let a late DELIVERED resurrect a cancelled
  // order and settle COD cash on it. Checked before the delivered leg so a
  // cancelled code also defeats the DELIVERED self-confirm exemption below.
  const statusRaw = d?.status;
  const statusCode =
    typeof statusRaw === "string"
      ? statusRaw.trim().toUpperCase()
      : typeof statusRaw?.code === "string"
        ? statusRaw.code.trim().toUpperCase()
        : "";
  if (statusCode === "CANCELLED" || statusCode === "CANCELED" || statusRaw?.kind === "cancelled") {
    return "cancelled";
  }
  const ds = d?.deliveryStatus;
  if (ds === "delivered" || ds === "cancelled") return ds;
  if (statusRaw?.terminal === true || statusRaw?.kind === "completed") return "completed";
  if (["DELIVERED", "COMPLETED", "PICKED_UP", "REFUNDED", "FAILED"].includes(statusCode)) {
    return "completed";
  }
  return null;
}

/**
 * Normalizes a provider order id for binding comparison. Borzo ids arrive as
 * JSON numbers, stored bindings may be numbers or (padded/legacy) strings —
 * `12`, `"12"` and `"0012"` are the same booking. String ids keep their exact
 * case (Shadowfax ids are case-sensitive); only pure-digit forms normalize.
 */
export function normalizeProviderOrderId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "string" ? value.trim() : String(value);
  if (!s) return null;
  // DS final-review: strip leading padding WITHOUT Number() — digit strings
  // beyond ~15 chars lose precision through float conversion and could make
  // two distinct ids compare equal. A regex strip keeps big ids exact.
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, "") : s;
}

/**
 * True once the ACTIVE booking is already parked for manual review after a
 * customer-cancel / returned parcel / unverifiable cancel cause (F6/F12
 * containment). `needs_review` is the existing dispatch state for that outcome;
 * the rebookTrigger cause strings are the belt-and-suspenders half. dispatchBook
 * resets BOTH on every successful rebook (deliveryStatus "dispatched",
 * rebookTrigger null), so containment is per-booking and releases exactly when
 * staff re-dispatch — a fresh carrier cancel on the new booking still
 * auto-rebooks like before.
 */
export function isContainedManualReview(order: Record<string, any>): boolean {
  if (order?.deliveryStatus === "needs_review") return true;
  return (
    order?.rebookTrigger === "customer_cancelled" ||
    order?.rebookTrigger === "returned_to_seller" ||
    order?.rebookTrigger === "cancellation_unverified"
  );
}

/**
 * Active CARRIER-cancel wind-down: `deliveryStatus: "rider_cancelled"` with the
 * cancel outcome still attached (needsRebook / carrier trigger / RIDER_CANCELLED
 * status code). A late ALLOTTED/COURIER_ASSIGNED or DISPATCHED on this booking
 * must not resurrect it to dispatched/in_transit — Porter's webhook fences this
 * exact state; this file only fenced the needs_review containment half. A bare
 * rider_cancelled SIDECAR (correlated promotion leaves one with needsRebook
 * false, trigger null, pre-dispatch order status) is deliberately NOT this:
 * that booking is live and its progression events must still land.
 */
export function isActiveRiderCancelled(order: Record<string, any>): boolean {
  if (order?.deliveryStatus !== "rider_cancelled") return false;
  return (
    order?.needsRebook === true ||
    order?.rebookTrigger === "carrier_cancelled" ||
    order?.status?.code === "RIDER_CANCELLED"
  );
}

export type BindingConflictReason =
  | "order_id_conflict"
  | "order_binding_unproven"
  | "order_binding_released";

export interface BindingConflict {
  reason: BindingConflictReason;
  boundProvider: string;
  boundOrderId: string | null;
  releasedReason?: string | null;
}

/**
 * The ownership proof as a PURE predicate so the pre-write read and the
 * transaction's fresh re-read apply EXACTLY the same rule. The map row and the
 * hint prove only what the callback claims; the order's CURRENT binding proves
 * whether this booking still belongs to the caller. Absent metadata is never
 * license to guess.
 */
function providerBindingConflict(
  order: Record<string, any>,
  provider: DispatchWebhookProvider,
  callbackBoundId: string | null
): BindingConflict | null {
  const boundProvider =
    typeof order?.dispatchProvider === "string" && order.dispatchProvider
      ? order.dispatchProvider
      : "";
  const boundOrderId = normalizeProviderOrderId(
    order?.dispatchOrderId ?? order?.porterOrderId ?? null
  );
  const releasedBindings = Array.isArray(order?.dispatchReleasedBindings)
    ? order.dispatchReleasedBindings
    : [];
  const matchedReleased = callbackBoundId
    ? releasedBindings.find(
        (entry: any) =>
          entry &&
          entry.provider === provider &&
          normalizeProviderOrderId(entry.providerOrderId) === callbackBoundId
      )
    : undefined;
  const conflictReason: BindingConflictReason = matchedReleased
    ? "order_binding_released"
    : "order_id_conflict";
  const unprovenReason: BindingConflictReason = matchedReleased
    ? "order_binding_released"
    : "order_binding_unproven";

  if (boundProvider && boundProvider !== provider) {
    return {
      reason: conflictReason,
      boundProvider,
      boundOrderId,
      releasedReason: matchedReleased?.reason ?? null,
    };
  }
  if (boundOrderId && callbackBoundId && boundOrderId !== callbackBoundId) {
    return {
      reason: conflictReason,
      boundProvider,
      boundOrderId,
      releasedReason: matchedReleased?.reason ?? null,
    };
  }
  if (boundProvider && !boundOrderId && callbackBoundId) {
    return {
      reason: unprovenReason,
      boundProvider,
      boundOrderId,
      releasedReason: matchedReleased?.reason ?? null,
    };
  }
  if (!boundProvider && !boundOrderId) {
    return {
      reason: unprovenReason,
      boundProvider,
      boundOrderId,
      releasedReason: matchedReleased?.reason ?? null,
    };
  }
  return null;
}

function webhookSecretFor(provider: DispatchWebhookProvider): string {
  // Trimmed: a whitespace-only "secret" is missing. Boot already refuses that
  // (assertWebhookSecrets), but a config mutated after boot must still deny
  // callbacks with a clean 401 instead of throwing inside the HMAC helper (a
  // 500 turns a misconfiguration into a provider retry storm).
  const raw =
    provider === "borzo" ? config.borzo.webhookSecret : config.shadowfax.webhookSecret;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * F12 (stress sweep 2026-10-24): the vendor's cancellation CAUSE.
 *
 * Borzo/Delivery carries a documented free-text `reason_text` (and
 * `status_description`) describing why the delivery was cancelled; the umbrella
 * `delivery.status: "canceled"` alone says nothing about WHO cancelled. Before
 * this classifier every generic cancel became `carrier_cancelled` with
 * `needsRebook: true`, so the scheduled worker bought a fresh rider for
 * deliveries the customer had already called off.
 *
 * Customer/client cancellations and returned parcels are manual-review
 * outcomes (needsRebook=false) exactly like their canonical event names. A
 * reason we cannot classify is ALSO not safe to auto-rebook — the worker only
 * buys a rider on an explicit carrier-side cause; anything else asks staff to
 * look first.
 */
type CancelCause = "carrier" | "customer" | "returned" | "unverified";

/** Case/space-insensitive cancellation text from either callback envelope. */
function cancelReasonText(payload: any): string {
  const candidates: any[] = [
    payload?.reason_text,
    payload?.cancel_reason_text,
    payload?.delivery?.reason_text,
    payload?.delivery?.cancel_reason_text,
    payload?.delivery?.status_description,
    payload?.order?.reason_text,
    payload?.order?.status_description,
    typeof payload?.reason === "string" ? payload.reason : undefined,
    payload?.status_description,
  ];
  const found = candidates.find((c) => typeof c === "string" && c.trim());
  return found ? String(found).trim().slice(0, 300) : "";
}

/**
 * Documented integer cancellation cause. Shadowfax spells the same 0-24 table
 * differently per status: `cancel_reason` on CANCELLED, `reason` (a NUMBER) on
 * CANCELLED_BY_CUSTOMER — so `reason` is only read here when it is numeric,
 * never when it is the free-text string `cancelReasonText` already consumed.
 */
function cancelReasonCode(payload: any): number | null {
  const candidates: any[] = [
    payload?.cancel_reason,
    payload?.reason,
    payload?.delivery?.cancel_reason,
    payload?.order?.cancel_reason,
  ];
  const found = candidates.find(
    (c) => typeof c === "number" && Number.isInteger(c) && c >= 0 && c <= 24
  );
  return typeof found === "number" ? found : null;
}

/** Reason-text signals. Order matters: customer/returned win over carrier. */
const CUSTOMER_CANCEL_TEXT = /\b(customer|client|buyer|consumer)\b/i;
const RETURNED_TEXT = /\b(return(ed|ing)?|rts)\b/i;
const SELLER_TEXT = /\b(seller|store|merchant|restaurant|vendor|branch)\b/i;
const CARRIER_CANCEL_TEXT =
  /\b(no riders?|no couriers?|no drivers?|no captains?|no partners?)\b|\b(rider|courier|driver|captain|partner|delivery)\b.{0,40}\b(too busy|busy|unavailable|not available|cancell?ed|cancel|rejected|dropped|did not|didn'?t|refused|no show|no-show|absent)\b|\bunfulfillable\b|\bunable to (deliver|fulfil|fulfill)\b|\bdelivery (failed|unavailable|not possible)\b|\bout of (coverage|range)\b|\bnot serviceable\b|\b(rejected|refused)\b/i;

/**
 * Shadowfax `cancel_reason` table, transcribed from the published callbacks
 * page (CANCELLED and CANCELLED_BY_CUSTOMER share the same 0-24 codes).
 *
 * Only the codes that name a side UNAMBIGUOUSLY are listed. Seller-side codes
 * (6 cancelled by seller, 15 delivered by seller, 16 item not available,
 * 17 incorrect seller location) and genuinely ambiguous ones (3 duplicate
 * order, 4 unserviceable address, 5 operational issue, 20 placed by mistake,
 * 21 order item not read) are deliberately absent: they fall through to
 * manual review, because none of them justifies buying a second rider
 * automatically. Unknown codes are ignored for the same reason.
 */
const SHADOWFAX_CARRIER_CANCEL_CODES = new Set([
  1, // Rider Not Available or is Late
  7, // Rider not having enough cash for purchase
  24, // Delivery partner refused pickup
]);
const SHADOWFAX_CUSTOMER_CANCEL_CODES = new Set([
  0, // Cancelled by Customer
  2, // Customer Not Available
  19, // Customer Not responding / Phone switched off
  22, // Got faster option from other provider
  23, // Expected a shorter wait time
]);

function classifyCancelCode(code: number | null | undefined): CancelCause | null {
  if (typeof code !== "number" || !Number.isInteger(code)) return null;
  if (SHADOWFAX_CARRIER_CANCEL_CODES.has(code)) return "carrier";
  if (SHADOWFAX_CUSTOMER_CANCEL_CODES.has(code)) return "customer";
  return null;
}

export function classifyCancelCause(rawEvent: string, reasonText: string, reasonCode?: number | null): CancelCause {
  const key = normalizeEventKey(rawEvent);
  if (key === "CANCELLED_BY_CUSTOMER") return "customer";
  if (key === "RETURNED_TO_SELLER") return "returned";
  // Shadowfax's documented no-riders status is explicitly a carrier fault.
  if (key === "NO_RIDERS_FOUND") return "carrier";
  if (reasonText) {
    const text = reasonText.replace(/[\s_-]+/g, " ");
    const mentionsCancel = /cancel|refus|rts|return/i.test(text);
    if (CUSTOMER_CANCEL_TEXT.test(text) && (mentionsCancel || /no.?show/i.test(text))) {
      return "customer";
    }
    if (RETURNED_TEXT.test(text) && SELLER_TEXT.test(text)) return "returned";
    if (RETURNED_TEXT.test(text) && mentionsCancel) return "returned";
    if (CARRIER_CANCEL_TEXT.test(text)) return "carrier";
  }
  // Documented integer cause (`cancel_reason` on CANCELLED, `reason` on
  // CANCELLED_BY_CUSTOMER — the vendor's own two spellings). Resolved AFTER
  // the text so a specific free-text reason still wins, but BEFORE the
  // unverified fallback: the vendor's examples show sparse bodies, and
  // "unverified" for a documented code 1/24 left a refused pick-up in manual
  // review instead of letting the rebook worker replace that rider.
  const byCode = classifyCancelCode(reasonCode);
  if (byCode) return byCode;
  return "unverified";
}

/**
 * Fail-closed signature check: empty/missing secret always denies (401).
 * Borzo: HMAC-SHA256(rawBody, Callback Secret Key) in `X-DV-Signature`
 * (doc-confirmed); bare hex or `sha256=<hex>` prefix accepted. Shadowfax:
 * HMAC-SHA256 over the raw body with SHADOWFAX_WEBHOOK_SECRET (hex/base64,
 * optional `sha256=` prefix) — a captured static header value alone must
 * never authenticate an arbitrary body.
 *
 * COMPATIBILITY PATH (non-production only): Shadowfax's native callback
 * contract is unverified (see `contractVerified` in config/env.ts). In
 * non-production environments, if a human has confirmed that contract
 * (`contractVerified === true`) and the vendor demonstrably sends only a
 * static shared header value, that static form is accepted after the HMAC
 * paths fail. Production NEVER accepts the static shared secret as proof:
 * a single leaked callback header would otherwise forge DELIVERED /
 * RIDER_CANCELLED callbacks for any booking. Production requires HMAC over the
 * raw body (or a per-booking token contract verified upstream before enabling
 * Shadowfax there). Default (contract not verified): HMAC only.
 */
export function verifyDispatchWebhookSignature(
  provider: DispatchWebhookProvider,
  rawBody: string,
  signature: string
): boolean {
  const secret = webhookSecretFor(provider);
  if (!rawBody || !signature || !secret) return false;
  // The vendor doc specifies "a HMAC hash using SHA256 and Callback Secret Key"
  // but NOT the encoding of the header value. Our verifier historically used
  // hex only, so a base64-sending Borzo would 401 forever and the status leg
  // would silently die (Borzo gives up after 24h; Shadowfax after 7 attempts /
  // 35 minutes). Accept both
  // standard forms of the SAME digest plus the common `sha256=` prefix.
  // This is not an auth weakening: every accepted form must equal
  // HMAC-SHA256(rawBody, secret), which nobody without the secret can produce.
  const trimmed = signature.trim();
  const prefixed = /^sha256=/i.exec(trimmed);
  const bare = prefixed ? trimmed.slice(prefixed[0].length) : trimmed;
  const expectedHex = computeHmacSha256(rawBody, secret);
  const expectedBase64 = Buffer.from(expectedHex, "hex").toString("base64");
  // Hex is case-insensitive; normalise only when it really looks like hex.
  const hexCandidate = /^[0-9a-fA-F]+$/.test(bare) ? bare.toLowerCase() : bare;
  if (
    timingSafeEqual(expectedHex, hexCandidate) ||
    timingSafeEqual(expectedBase64, bare)
  ) {
    return true;
  }
  // Compatibility path (see doc comment): static shared header, Shadowfax
  // only, non-production only, and only when the contract is human-verified.
  return (
    provider === "shadowfax" &&
    config.shadowfax.contractVerified === true &&
    !isDeclaredProduction() &&
    timingSafeEqual(secret, trimmed)
  );
}

const EVENT_ALIASES: Record<string, string> = {
  RIDER_LOCATION_UPDATE: "RIDER_LOCATION_UPDATE",
  DRIVER_ALLOCATED: "DRIVER_ALLOCATED",
  RIDER_ASSIGNED: "DRIVER_ALLOCATED",
  DRIVER_ASSIGNED: "DRIVER_ALLOCATED",
  ORDER_ACCEPTED: "DRIVER_ALLOCATED",
  ACCEPTED: "DRIVER_ALLOCATED",
  CONFIRMED: "DRIVER_ALLOCATED",
  ARRIVED_AT_PICKUP: "ARRIVED_AT_PICKUP",
  AT_PICKUP: "ARRIVED_AT_PICKUP",
  // Parcel in the courier's hands = the order LEFT the store → OUT_FOR_DELIVERY
  // (mission §3: picked_up → OUT_FOR_DELIVERY; matches Porter's own
  // normalizePorterEvent and Borzo's PARCEL_PICKED_UP mapping below). The
  // "rider is standing at the store" stage is ARRIVED_AT_PICKUP / AT_PICKUP.
  PICKED_UP: "STARTED_DELIVERY",
  ORDER_PICKED_UP: "STARTED_DELIVERY",
  STARTED_DELIVERY: "STARTED_DELIVERY",
  OUT_FOR_DELIVERY: "STARTED_DELIVERY",
  DELIVERY_STARTED: "STARTED_DELIVERY",
  IN_TRANSIT: "STARTED_DELIVERY",
  DELIVERED: "DELIVERED",
  ORDER_DELIVERED: "DELIVERED",
  COMPLETED: "DELIVERED",
  RIDER_CANCELLED: "RIDER_CANCELLED",
  NO_RIDERS_FOUND: "RIDER_CANCELLED",
  CANCELLED: "RIDER_CANCELLED",
  CANCELED: "RIDER_CANCELLED",
  ORDER_CANCELLED: "RIDER_CANCELLED",
  FAILED: "RIDER_CANCELLED",
  // Borzo delivery statuses (Business API 1.8 status model, doc-confirmed).
  COURIER_ASSIGNED: "DRIVER_ALLOCATED",
  COURIER_DEPARTED: "DRIVER_ALLOCATED",
  COURIER_AT_PICKUP: "ARRIVED_AT_PICKUP",
  PARCEL_PICKED_UP: "STARTED_DELIVERY",
  COURIER_ARRIVED: "STARTED_DELIVERY",
  FINISHED: "DELIVERED",
  // Shadowfax Hyperlocal order_status callbacks (doc-confirmed).
  ALLOTTED: "DRIVER_ALLOCATED",
  ARRIVED: "ARRIVED_AT_PICKUP",
  DISPATCHED: "STARTED_DELIVERY",
  ARRIVED_CUSTOMER_DOORSTEP: "STARTED_DELIVERY",
  CANCELLED_BY_CUSTOMER: "RIDER_CANCELLED",
  RETURNED_TO_SELLER: "RIDER_CANCELLED",
};

/**
 * Borzo `active` means different things by scope: order-level = "courier
 * assigned" (DRIVER_ALLOCATED), delivery-level = "courier on the way"
 * (STARTED_DELIVERY). Scoped lookup wins over EVENT_ALIASES.
 */
const SCOPED_EVENT_ALIASES: Record<"order" | "delivery", Record<string, string>> = {
  order: { ACTIVE: "DRIVER_ALLOCATED" },
  delivery: { ACTIVE: "STARTED_DELIVERY" },
};

/**
 * Known lifecycle noise that carries nothing to flip. Marked processed
 * silently (no park, no alert): Borzo order pre-courier states, delivery
 * pre-courier/dup states, and callback envelope types that surface only when
 * the nested status is missing. Anything else unmapped parks (DR10).
 */
const IGNORED_DISPATCH_EVENTS = new Set([
  "NEW",
  "AVAILABLE",
  "REACTIVATED",
  "DRAFT",
  "DELAYED",
  "PLANNED",
  "INVALID",
  "DELETED",
  "ORDER_CREATED",
  "ORDER_CHANGED",
  "DELIVERY_CREATED",
  "DELIVERY_CHANGED",
]);

function normalizeEventKey(rawEvent: any): string {
  return typeof rawEvent === "string"
    ? rawEvent.trim().toUpperCase().replace(/[\s-]+/g, "_")
    : "";
}

export function isIgnoredDispatchEvent(rawEvent: any): boolean {
  return IGNORED_DISPATCH_EVENTS.has(normalizeEventKey(rawEvent));
}

/**
 * Documented provider lifecycle statuses we deliberately do NOT map to a
 * canonical event: a return-to-seller (`return_*`) or a reattempt
 * (`reattempt_*`) is a normal delivery outcome, not an order-state flip and
 * NOT an error. They are recorded in `unmatched_dispatch_events` (so they stay
 * traceable) and parked, but no error snapshot is raised — an operator alert
 * per returned parcel is review noise, not a defect (finding 16).
 *
 * RESIDUAL (owner to decide): staff still get no alert when a parcel comes
 * back. A return/reattempt is visible only in `unmatched_dispatch_events`
 * until a purpose-built UI/reporting surface exists.
 */
const UNMAPPED_LIFECYCLE_STATUS_PREFIXES: readonly string[] = ["RETURN", "REATTEMPT"];

export function isUnmappedLifecycleStatus(rawEvent: any): boolean {
  const key = normalizeEventKey(rawEvent);
  return UNMAPPED_LIFECYCLE_STATUS_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function normalizeDispatchEvent(
  rawEvent: any,
  scope?: "order" | "delivery" | "generic"
): string | null {
  if (typeof rawEvent !== "string" || !rawEvent.trim()) return null;
  const key = normalizeEventKey(rawEvent);
  if (scope && scope !== "generic" && SCOPED_EVENT_ALIASES[scope]?.[key]) {
    return SCOPED_EVENT_ALIASES[scope][key];
  }
  return EVENT_ALIASES[key] || null;
}

function hash12(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

/**
 * A canonical form of a JSON body: object keys sorted recursively, array order
 * and every value preserved. Providers re-send the SAME event with different
 * key order, whitespace or number formatting; hashing the raw bytes made that
 * look like a brand-new event, so the mirror wrote `riderLocation` twice and
 * re-sent RIDER_CANCELLED pushes (audit finding 15). Content that actually
 * differs still hashes differently. Non-JSON bodies keep their raw bytes.
 *
 * This is a dedup key only — the HMAC is verified over the raw bytes before we
 * ever get here, so canonicalisation cannot affect authenticity.
 */
function canonicalJson(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const source = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) out[key] = walk(source[key]);
      return out;
    }
    return value;
  };
  return JSON.stringify(walk(parsed));
}

/**
 * Real rider GPS extraction — ZERO-FAKE rule. Only rider/driver/courier-
 * prefixed coordinate pairs are accepted, and only when BOTH values coerce to
 * finite in-range numbers. Nothing is interpolated, defaulted, or derived: a
 * callback without a genuine courier position yields null and the mirror keeps
 * its previous value (customer map hides the pin instead of faking one).
 */
export function extractRiderGps(payload: any): { lat: number; lng: number } | null {
  const p = payload || {};
  const pairs: Array<[unknown, unknown]> = [
    [p.rider_latitude, p.rider_longitude],
    [p.driver_latitude, p.driver_longitude],
    [p.courier_latitude, p.courier_longitude],
    [p.rider_location?.lat ?? p.rider_location?.latitude, p.rider_location?.lng ?? p.rider_location?.longitude],
    [p.driver_location?.lat ?? p.driver_location?.latitude, p.driver_location?.lng ?? p.driver_location?.longitude],
    [p.courier_location?.lat ?? p.courier_location?.latitude, p.courier_location?.lng ?? p.courier_location?.longitude],
    [p.rider?.lat ?? p.rider?.latitude, p.rider?.lng ?? p.rider?.longitude],
    [p.driver?.lat ?? p.driver?.latitude, p.driver?.lng ?? p.driver?.longitude],
    [p.courier?.lat ?? p.courier?.latitude, p.courier?.lng ?? p.courier?.longitude],
    [p.rider_details?.latitude, p.rider_details?.longitude],
    [p.driver_details?.latitude, p.driver_details?.longitude],
    [p.delivery?.courier?.latitude ?? p.delivery?.courier?.lat, p.delivery?.courier?.longitude ?? p.delivery?.courier?.lng],
    [p.order?.courier?.latitude ?? p.order?.courier?.lat, p.order?.courier?.longitude ?? p.order?.courier?.lng],
  ];
  for (const [rawLat, rawLng] of pairs) {
    const lat = typeof rawLat === "string" ? Number(rawLat) : rawLat;
    const lng = typeof rawLng === "string" ? Number(rawLng) : rawLng;
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    if (lat === 0 && lng === 0) continue; // (0,0) is a null-island placeholder
    return { lat, lng };
  }
  return null;
}

/** Drops undefined values — Firestore rejects them inside any write payload. */
function definedFields(o: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

export function computeWebhookEventPatch(
  currentOrder: Record<string, any>,
  event: string | null,
  rawEvent: string,
  provider: DispatchWebhookProvider,
  providerOrderId: string | number | null,
  payload: any,
  driver: any,
  composedDriverName?: string,
  riderGps?: { lat: number; lng: number } | null
): {
  updateData: Record<string, any>;
  riderCancelOutcome: "carrier" | "customer" | "returned" | "unverified" | null;
  ignoredAfter: string | null;
  ignoredDeliveryMirror?: Record<string, any>;
} {
  const deliveryMirror = (patch: Record<string, any>): Record<string, any> =>
    definedFields({
      ...(currentOrder.delivery && typeof currentOrder.delivery === "object"
        ? currentOrder.delivery
        : {}),
      provider: currentOrder.dispatchProvider || provider,
      providerOrderId:
        currentOrder.dispatchOrderId != null
          ? String(currentOrder.dispatchOrderId)
          : providerOrderId != null
          ? String(providerOrderId)
          : undefined,
      ...patch,
    });

  const nonEmpty = (...candidates: any[]): string | undefined => {
    // Provider-controlled text reaches the customer-visible rider mirror: trim,
    // collapse whitespace, drop control characters and CAP the length so a
    // hostile/malformed payload cannot write a multi-KB or control-laden
    // rider identity onto the order (and into the customer app).
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const cleaned = candidate
        .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned) return cleaned.slice(0, 80);
    }
    return undefined;
  };

  const updateData: Record<string, any> = {
    updatedAt: FieldValue.serverTimestamp(),
    dispatchWebhookEvent: rawEvent,
    dispatchWebhookProvider: provider,
  };

  let riderCancelOutcome: "carrier" | "customer" | "returned" | "unverified" | null = null;
  let ignoredAfter: string | null = null;

  const extractRiderFields = () => {
    const riderName = nonEmpty(
      composedDriverName,
      driver?.name,
      payload?.driver_name,
      payload?.rider_name
    );
    const riderPhone = nonEmpty(
      driver?.phone,
      payload?.driver_phone,
      payload?.rider_phone,
      payload?.rider_contact,
      payload?.driver_contact
    );
    const riderVehicle = nonEmpty(
      driver?.vehicle_number,
      payload?.driver_vehicle_number,
      payload?.rider_vehicle_number
    );
    const orderPoints = Array.isArray(payload?.order?.points) ? payload.order.points : [];
    const pointTrackingUrls = [...orderPoints]
      .reverse()
      .map((p: any) => p?.tracking_url);
    // Only a trimmed absolute https URL may reach the customer-visible
    // `riderTrackingUrl` / `delivery.trackingUrl` (W21-R6-03). Same rule the
    // book adapters apply to their create-order response: sanitize EVERY
    // candidate and keep the first VALID one, so an unsafe first field cannot
    // shadow a usable later one, and a `javascript:`/`http:`/blank callback
    // value is dropped instead of persisted.
    const trackingUrl =
      [
        payload?.tracking_url,
        payload?.tracking_link,
        payload?.track_url,
        payload?.track,
        payload?.delivery?.tracking_url,
        ...pointTrackingUrls,
      ]
        .map(sanitizeTrackingUrl)
        .find((url: string) => url !== "") || undefined;
    return { riderName, riderPhone, riderVehicle, trackingUrl };
  };

  switch (event) {
    case "DRIVER_ALLOCATED": {
      // No rewind: a late/duplicate courier_assigned must not drag an order that
      // is already on the road back to "dispatched", nor resurrect an actively
      // carrier-cancelled (or manual-review-contained) booking back to
      // "dispatched". (DELIVERED/CANCELLED are handled by the terminal guard
      // above; DELIVERED stays exempt — a genuine late completion wins.)
      if (
        currentOrder.deliveryStatus === "in_transit" ||
        isActiveRiderCancelled(currentOrder) ||
        isContainedManualReview(currentOrder)
      ) {
        ignoredAfter =
          typeof currentOrder.deliveryStatus === "string" && currentOrder.deliveryStatus
            ? currentOrder.deliveryStatus
            : "in_transit";
        break;
      }
      const { riderName, riderPhone, riderVehicle, trackingUrl } = extractRiderFields();
      if (riderName) updateData.riderName = riderName;
      if (riderPhone) updateData.riderPhone = riderPhone;
      if (riderVehicle) updateData.riderVehicleNumber = riderVehicle;
      if (trackingUrl) updateData.riderTrackingUrl = trackingUrl;

      // A rider allocation ends the "no rider accepted in 8 minutes" marker:
      // leaving it set made Partner offer to cancel/rebook an accepted, live
      // rider (including a real remote Shadowfax cancel).
      updateData.dispatchAcceptOverdue = false;
      updateData.dispatchAcceptOverdueAtMs = null;
      updateData.dispatchAcceptOverdueProvider = null;

      const alreadyAtPickup =
        currentOrder.delivery?.status === "at_pickup" ||
        currentOrder.deliveryStatus === "at_pickup" ||
        currentOrder.riderArrivedAtStore === true;
      if (alreadyAtPickup) {
        updateData.delivery = deliveryMirror({
          riderName: riderName || undefined,
          riderPhone: riderPhone || undefined,
          riderVehicleNumber: riderVehicle || undefined,
          trackingUrl: trackingUrl || undefined,
        });
        break;
      }

      const hasRiderIdentity = !!(riderName || riderPhone);
      updateData.deliveryStatus = "dispatched";
      // courier_assigned: order status itself stays PREPARING/READY — only
      // rider details attach (mission §3).
      updateData.delivery = deliveryMirror({
        status: hasRiderIdentity ? "rider_assigned" : "pending",
        riderName,
        riderPhone,
        riderVehicleNumber: riderVehicle,
        trackingUrl,
        ...(hasRiderIdentity
          ? { assignedAt: FieldValue.serverTimestamp() }
          : {}),
      });
      break;
    }
    case "ARRIVED_AT_PICKUP": {
      // No rewind (F2, DS-review allowlist): late/out-of-order ARRIVED events
      // must not rewrite the mirror in any terminal or wind-down state
      // (in_transit parcel, cancelled/returned dispatch after a rebook, manual
      // assignment). The guard processes only fresh pre-pickup stages; the
      // terminal guard above already freezes delivered/cancelled.
      const currentDeliveryStatus = typeof currentOrder.deliveryStatus === "string"
        ? currentOrder.deliveryStatus
        : "";
      const freshPickupStage =
        !currentDeliveryStatus ||
        ["pending", "dispatched", "at_pickup"].includes(currentDeliveryStatus);
      if (!freshPickupStage) {
        ignoredAfter = currentDeliveryStatus;
        break;
      }
      updateData.riderArrivedAtStore = true;
      updateData.riderArrivedAt = FieldValue.serverTimestamp();
      updateData.delivery = deliveryMirror({
        status: "at_pickup",
        riderArrivedAt: FieldValue.serverTimestamp(),
      });
      break;
    }
    case "STARTED_DELIVERY": {
      // No cancel resurrection (mirrors the DRIVER_ALLOCATED/ARRIVED guards and
      // Porter's wind-down fence): a late DISPATCHED/PARCEL_PICKED_UP on an
      // actively carrier-cancelled or contained booking is out-of-order noise,
      // not a new dispatch — only a fresh book rewrites these states.
      if (isActiveRiderCancelled(currentOrder) || isContainedManualReview(currentOrder)) {
        ignoredAfter =
          typeof currentOrder.deliveryStatus === "string" && currentOrder.deliveryStatus
            ? currentOrder.deliveryStatus
            : "rider_cancelled";
        break;
      }
      const { riderName, riderPhone, riderVehicle, trackingUrl } = extractRiderFields();
      if (riderName) updateData.riderName = riderName;
      if (riderPhone) updateData.riderPhone = riderPhone;
      if (riderVehicle) updateData.riderVehicleNumber = riderVehicle;
      if (trackingUrl) updateData.riderTrackingUrl = trackingUrl;
      updateData.status = {
        code: "OUT_FOR_DELIVERY",
        label: "Out for delivery",
        kind: "in_progress",
        terminal: false,
      };
      updateData.deliveryStatus = "in_transit";
      updateData.delivery = deliveryMirror({
        status: "in_transit",
        ...(riderName ? { riderName } : {}),
        ...(riderPhone ? { riderPhone } : {}),
        ...(riderVehicle ? { riderVehicleNumber: riderVehicle } : {}),
        ...(trackingUrl ? { trackingUrl } : {}),
      });
      break;
    }
    case "DELIVERED": {
      const { riderName, riderPhone, riderVehicle, trackingUrl } = extractRiderFields();
      if (riderName) updateData.riderName = riderName;
      if (riderPhone) updateData.riderPhone = riderPhone;
      if (riderVehicle) updateData.riderVehicleNumber = riderVehicle;
      if (trackingUrl) updateData.riderTrackingUrl = trackingUrl;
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
        ...(riderName ? { riderName } : {}),
        ...(riderPhone ? { riderPhone } : {}),
        ...(riderVehicle ? { riderVehicleNumber: riderVehicle } : {}),
        ...(trackingUrl ? { trackingUrl } : {}),
      });
      break;
    }
    case "RIDER_CANCELLED": {
      // F12: the umbrella status is not the cause. Classify the vendor's own
      // reason text so a customer call-off / returned parcel (or an
      // unrecognised reason) is manual review, not an automatic rebook.
      const reasonText = cancelReasonText(payload);
      riderCancelOutcome = classifyCancelCause(rawEvent, reasonText, cancelReasonCode(payload));
      const manualReview = riderCancelOutcome !== "carrier";
      const reason =
        reasonText ||
        (riderCancelOutcome === "customer"
          ? "Delivery cancelled by customer"
          : riderCancelOutcome === "returned"
          ? "Parcel returned to seller"
          : riderCancelOutcome === "unverified"
          ? "Cancellation reason not provided by the provider — manual review required"
          : "Driver cancelled dispatch");
      if (manualReview) {
        updateData.needsRebook = false;
        updateData.rebookTrigger =
          riderCancelOutcome === "customer"
            ? "customer_cancelled"
            : riderCancelOutcome === "returned"
            ? "returned_to_seller"
            : // Not one of the auto-rebook triggers: the scheduled worker
              // ignores it, so an unverifiable cancel can never buy a rider.
              "cancellation_unverified";
        updateData.deliveryStatus = "needs_review";
        updateData.delivery = deliveryMirror({
          status: "needs_review",
          riderCancellationReason: reason,
        });
      } else {
        updateData.status = {
          code: "RIDER_CANCELLED",
          label: "Rider cancelled — rebook required",
          kind: "in_progress",
          terminal: false,
        };
        updateData.deliveryStatus = "rider_cancelled";
        updateData.needsRebook = true;
        updateData.rebookTrigger = "carrier_cancelled";
        updateData.delivery = deliveryMirror({
          status: "rider_cancelled",
          riderCancellationReason: reason,
        });
      }
      updateData.riderCancellationReason = reason;
      break;
    }
  }

  if (ignoredAfter) {
    return {
      updateData: {},
      riderCancelOutcome: null,
      ignoredAfter,
      ignoredDeliveryMirror: deliveryMirror({}),
    };
  }

  if (riderGps) {
    updateData.delivery = {
      ...(updateData.delivery || deliveryMirror({})),
      riderLocation: riderGps,
      riderLocationAt: FieldValue.serverTimestamp(),
    };
  }

  return { updateData, riderCancelOutcome, ignoredAfter: null };
}

export function riderCancelBranchAlert(
  orderId: string,
  riderCancelOutcome: "carrier" | "customer" | "returned" | "unverified"
): { title: string; body: string; data: Record<string, string> } {
  const carrierCancelled = riderCancelOutcome === "carrier";
  return {
    title: carrierCancelled
      ? "Rider cancelled — rebook needed"
      : riderCancelOutcome === "customer"
      ? "Delivery cancelled by customer — manual review"
      : riderCancelOutcome === "returned"
      ? "Parcel returned — manual review"
      : "Delivery cancelled — manual review",
    body: carrierCancelled
      ? `Order #${orderId.substring(0, 6)} lost its rider. Open the delivery queue to rebook.`
      : riderCancelOutcome === "customer"
      ? `Order #${orderId.substring(0, 6)}: delivery cancelled by the customer. Staff must review manually — no rebook will be attempted.`
      : riderCancelOutcome === "returned"
      ? `Order #${orderId.substring(0, 6)}: parcel returned to the seller. Staff must review manually — no rebook will be attempted.`
      : `Order #${orderId.substring(0, 6)}: the provider cancelled without a recognisable cause. Check the provider dashboard before rebooking — no automatic rebook will be attempted.`,
    data: {
      type: carrierCancelled ? "rider_cancelled" : "dispatch_manual_review",
      orderId,
      needsRebook: carrierCancelled ? "true" : "false",
    },
  };
}

function eventDocId(
  provider: string,
  rawEvent: string,
  ref: string,
  rawBody: string
): string {
  const safeRef = ref.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "noref";
  const safeEvent = (rawEvent || "unknown").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
  // Hash the CANONICAL body, not the raw bytes (finding 15): a reserialized
  // redelivery of the same event must land on the same dedup doc id. Content
  // that really differs still yields a distinct id.
  return `dwe_${provider}_${safeEvent}_${safeRef}_${hash12(canonicalJson(rawBody))}`;
}

/**
 * Parses a vendor event timestamp (epoch ms).
 *
 * Offset-bearing values are unchanged: ISO strings with `Z`/`+05:30` and epoch
 * numbers go through exactly as before. A NAIVE timestamp
 * (`YYYY-MM-DD HH:mm:ss` or `YYYY-MM-DDTHH:mm:ss`, optional fraction, no zone)
 * is pinned to IST (+05:30): every dispatch vendor wired here (Borzo,
 * Shadowfax, Porter) operates in India, and the documented Borzo callback
 * example is `2026-10-29T16:48:57+05:30`. Left to `Date.parse`, a naive value
 * is read in the SERVER's local zone (UTC on Cloud Functions) as if it were
 * UTC, which shifts a real IST event 5.5 hours into the future and makes the
 * future-skew guard park EVERY callback. Unparseable input still returns null
 * (fail-closed).
 */
export function eventTimestampMs(payload: any): number | null {
  // Candidate order matters: cancellation/terminal fields come BEFORE the
  // lifecycle clocks. A CANCELLED shadowfax payload commonly carries
  // `allot_time` too, and dating the cancel by the older allotment made the
  // event look stale - it was parked `stale_event` forever and the
  // cancellation was never contained.
  const candidates = [
    payload?.timestamp,
    payload?.event_time,
    payload?.created_at,
    payload?.updated_at,
    payload?.occurred_at,
    // Borzo callbacks: `event_datetime` (both order + delivery envelopes).
    payload?.event_datetime,
    payload?.delivery?.status_datetime,
    payload?.order?.status_datetime,
    // Shadowfax CANCELLED calls carry `cancel_time`; the first PRESENT value
    // used to be returned even when it was unparseable, masking a valid later
    // field. Every candidate is tried until one PARSES.
    payload?.cancel_time,
    payload?.cancelled_at,
    payload?.return_time,
    payload?.rts_time,
    payload?.delivery_time,
    payload?.customer_doorstep_arrival_time,
    payload?.arrival_time,
    payload?.dispatch_time,
    payload?.allot_time,
    payload?.time,
  ];
  for (const raw of candidates) {
    const parsed = parseEventTimestampValue(raw);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** Parses ONE vendor timestamp candidate; null when absent/unparseable. */
function parseEventTimestampValue(raw: any): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const value = raw.trim();
    // Naive local-to-IST timestamp: no zone designator after the time. The
    // explicit +05:30 keeps the server's own timezone out of the result.
    // Accepted naive forms: `YYYY-MM-DD HH:mm` (some vendors omit seconds) and
    // `...:ss` with an optional fraction of 1-9 digits. Explicit offsets/Z
    // never match this and go through Date.parse unchanged.
    const naiveIst =
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/.test(value);
    const parsed = Date.parse(naiveIst ? `${value.replace(" ", "T")}+05:30` : value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

const DISPATCH_WEBHOOK_CLAIM_LEASE_MS = 5 * 60 * 1000;

type DispatchWebhookClaim = "claimed" | "processed" | "in-flight";

/**
 * Runs a dedup-doc transaction through `db.runTransaction`, matching the
 * fallback shape used for the order mutation when a shim lacks transactions.
 * Only `tx.get` and `tx.set(..., { merge: true })` are used so fake Firestore
 * harnesses (which implement `get`/`set`) support these transactions.
 */
async function runDedupTransaction<T>(
  database: any,
  fn: (tx: any) => Promise<T>
): Promise<T> {
  if (database && typeof database.runTransaction === "function") {
    return database.runTransaction(fn);
  }
  return fn({
    get: (ref: any) => ref.get(),
    set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
  });
}

/**
 * Atomically claims `dispatch_webhook_events/{parkId}` for processing so two
 * concurrent redeliveries cannot both apply order side effects / push FCM.
 *
 * - `processed` is terminal for dedup: returns `"processed"`.
 * - A live `processing` lease younger than `leaseMs` returns `"in-flight"`.
 * - Missing, parked, failed, or expired `processing` rows are (re)claimed as
 *   `status: "processing"` and return `"claimed"` (the single claim winner).
 */
async function claimDispatchWebhookEvent(
  database: any,
  parkId: string,
  leaseMs: number = DISPATCH_WEBHOOK_CLAIM_LEASE_MS
): Promise<DispatchWebhookClaim> {
  const ref = database.collection("dispatch_webhook_events").doc(parkId);
  return runDedupTransaction(database, async (tx: any) => {
    const snap = await tx.get(ref);
    const data = snap?.data ? snap.data() : undefined;
    if (data?.status === "processed") return "processed";

    const nowMs = Date.now();
    if (data?.status === "processing") {
      const startedAt = Number(data?.processingStartedAtMs ?? data?.updatedAtMs ?? 0);
      if (Number.isFinite(startedAt) && startedAt > 0 && nowMs - startedAt < leaseMs) {
        return "in-flight";
      }
    }

    tx.set(
      ref,
      {
        eventId: parkId,
        status: "processing",
        processingStartedAtMs: nowMs,
        updatedAtMs: nowMs,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return "claimed";
  });
}

/**
 * Releases a still-held `processing` lease (e.g. after the order transaction
 * threw) so an immediate provider retry can re-claim instead of waiting out the
 * 5-minute lease. Never clobbers a `parked` or `processed` terminal write.
 */
async function releaseDispatchWebhookClaim(
  database: any,
  parkId: string
): Promise<void> {
  try {
    await runDedupTransaction(database, async (tx: any) => {
      const ref = database.collection("dispatch_webhook_events").doc(parkId);
      const snap = await tx.get(ref);
      const status = snap?.data ? snap.data()?.status : undefined;
      if (status !== "processing") return;
      tx.set(
        ref,
        {
          status: "failed",
          processingStartedAtMs: 0,
          updatedAtMs: Date.now(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  } catch (err: any) {
    console.error(
      `[Dispatch Webhook] failed to release claim for ${parkId}:`,
      err?.message || err
    );
  }
}

async function parkDispatchEvent(
  provider: DispatchWebhookProvider,
  parkId: string,
  fields: Record<string, any>,
  snapshotMessage: string,
  severity: "low" | "medium" | "high",
  // Unmapped-but-documented lifecycle statuses are traceable without an
  // operator alert (normal delivery flow, not an error — finding 16).
  options: { snapshot?: boolean } = {}
): Promise<void> {
  // A failed durable park is RETRYABLE, never a silent 200: without the row the
  // event is lost (no review trail, no dedup state) and the provider has been
  // told it was handled. The snapshot below stays best-effort - once the row
  // exists, an alert failure must not make the provider re-send the event.
  let firstPark = false;
  try {
    await db
      .collection("unmatched_dispatch_events")
      .doc(parkId)
      .set(
        {
          provider,
          status: "needs_review",
          receivedAt: FieldValue.serverTimestamp(),
          ...fields,
        },
        { merge: true }
      );

    // Atomic park + alert claim on the dedup doc: only the delivery that moves
    // an un-parked row to `parked` raises a snapshot. `parkSnapshotSent`
    // additionally survives the outer claim's `status: "processing"` overwrite
    // so a parked event's provider redelivery never re-alerts either.
    const dedupRef = db.collection("dispatch_webhook_events").doc(parkId);
    firstPark = await runDedupTransaction(db, async (tx: any) => {
      const snap = await tx.get(dedupRef);
      const existing = snap?.data ? snap.data() : undefined;
      if (existing?.status === "parked" || existing?.parkSnapshotSent === true) {
        return false;
      }
      tx.set(
        dedupRef,
        {
          status: "parked",
          parkSnapshotSent: true,
          updatedAtMs: Date.now(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return true;
    });
  } catch (err: any) {
    console.warn(`[Dispatch Webhook/${provider}] failed to park event:`, err?.message || err);
    const retryErr: any = new Error(
      `Could not durably park ${provider} webhook event; retry the delivery`
    );
    retryErr.statusCode = 503;
    retryErr.code = "DISPATCH_PARK_WRITE_FAILED";
    throw retryErr;
  }

  try {
    if (options.snapshot !== false && firstPark) {
      await captureErrorSnapshot({
        source: "dispatch",
        severity,
        message: snapshotMessage,
        context: { provider },
      });
    }
  } catch (err: any) {
    console.warn(`[Dispatch Webhook/${provider}] park snapshot failed:`, err?.message || err);
  }
}

export async function handleDispatchWebhook(
  provider: DispatchWebhookProvider,
  rawBody: string,
  signature: string,
  payload: any
): Promise<void> {
  const log = (msg: string) => console.log(`[Dispatch Webhook/${provider}] ${msg}`);

  if (!verifyDispatchWebhookSignature(provider, rawBody, signature)) {
    const authErr: any = new Error(`Invalid ${provider} webhook signature`);
    authErr.statusCode = 401;
    throw authErr;
  }

  const envelopeSchema =
    provider === "borzo" ? borzoWebhookEnvelopeSchema : shadowfaxWebhookEnvelopeSchema;
  const parsedPayload = envelopeSchema.safeParse(payload);
  if (!parsedPayload.success) {
    const badPayloadErr: any = new Error(`Invalid ${provider} webhook payload`);
    badPayloadErr.statusCode = 400;
    badPayloadErr.code = "INVALID_WEBHOOK_PAYLOAD";
    throw badPayloadErr;
  }
  payload = parsedPayload.data;

  // ---- Provider-aware extraction (real doc payload shapes) ----
  let rawEvent = "";
  let scope: "order" | "delivery" | "generic" = "generic";
  let providerOrderId: string | number | null = null;
  let hintRaw: string | number | null = null;
  const parseFiniteCoord = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const hasValidShadowfaxOrderId =
    (typeof payload?.order_id === "string" && payload.order_id.trim() !== "") ||
    (typeof payload?.order_id === "number" && Number.isFinite(payload.order_id));
  const shadowfaxLocation =
    provider === "shadowfax" &&
    !payload?.order_status &&
    hasValidShadowfaxOrderId &&
    parseFiniteCoord(payload?.rider_latitude) !== null &&
    parseFiniteCoord(payload?.rider_longitude) !== null;

  if (provider === "borzo") {
    const delivery = payload?.delivery;
    const order = payload?.order;
    if (delivery && typeof delivery.status === "string" && delivery.status) {
      rawEvent = delivery.status;
      scope = "delivery";
    } else if (order && typeof order.status === "string" && order.status) {
      rawEvent = order.status;
      scope = "order";
    } else {
      rawEvent = payload?.event || payload?.event_type || payload?.type || payload?.status || "";
    }
    providerOrderId =
      order?.order_id ??
      delivery?.order_id ??
      payload?.order_id ??
      payload?.provider_order_id ??
      payload?.delivery_id ??
      null;
    const borzoPoints = Array.isArray(order?.points) ? order.points : [];
    const pointClientOrderId = [...borzoPoints]
      .reverse()
      .map((p: any) => (typeof p?.client_order_id === "string" ? p.client_order_id.trim() : ""))
      .find((v: string) => v !== "");
    hintRaw =
      delivery?.client_order_id ??
      order?.client_order_id ??
      pointClientOrderId ??
      payload?.client_order_id ??
      payload?.request_id ??
      payload?.merchant_order_id ??
      payload?.order_ref ??
      payload?.correlation_id ??
      null;
  } else {
    // shadowfax: `{order_status, sfx_order_id, client_order_id, rider_*}` —
    // generic `event`/`order_id` payloads still fall through for tests.
    rawEvent = shadowfaxLocation ? "RIDER_LOCATION_UPDATE" :
      payload?.order_status ||
      payload?.event ||
      payload?.event_type ||
      payload?.type ||
      payload?.status ||
      "";
    providerOrderId = shadowfaxLocation ? null :
      payload?.sfx_order_id ??
      payload?.order_id ??
      payload?.provider_order_id ??
      payload?.delivery_id ??
      null;
    hintRaw = shadowfaxLocation ? String(payload.order_id).trim() :
      payload?.client_order_id ??
      payload?.COID ??
      payload?.request_id ??
      payload?.merchant_order_id ??
      payload?.order_ref ??
      null;
  }

  const event = normalizeDispatchEvent(rawEvent, scope);

  let correlationInfo: {
    orderId: string;
    generation: number;
    provider?: string;
    branchId?: string;
    providerOrderId?: string | number;
  } | null = null;

  const rawToken = typeof hintRaw === "string" ? hintRaw.trim() : null;
  if (rawToken && isSafeDocId(rawToken)) {
    try {
      const corrSnap = await db.collection("dispatch_correlation_map").doc(rawToken).get();
      if (corrSnap.exists) {
        const cd = corrSnap.data();
        if (cd && typeof cd.orderId === "string" && cd.orderId) {
          correlationInfo = {
            orderId: cd.orderId,
            generation: typeof cd.generation === "number" ? cd.generation : 1,
            provider: cd.provider,
            branchId: cd.branchId,
            providerOrderId: cd.providerOrderId,
          };
        }
      }
    } catch {
      // Non-blocking lookup
    }
  }

  if (shadowfaxLocation && !correlationInfo) {
    // The vendor may put ITS OWN order id in `order_id` (its other callbacks
    // carry sfx_order_id/order_id that way). Our correlation map is keyed by
    // our cr_ token, so a miss is expected for that contract - resolve the
    // provider order id through dispatch_order_map instead of answering 503
    // forever and never mirroring rider location.
    const providerLookup = String(payload?.sfx_order_id ?? payload?.order_id ?? "").trim();
    if (/^[A-Za-z0-9_-]{1,80}$/.test(providerLookup)) {
      try {
        const resolved = await readDispatchOrderMap("shadowfax", providerLookup);
        const mapData = resolved.data;
        if (
          mapData &&
          typeof mapData.orderId === "string" &&
          mapData.orderId &&
          (!mapData.provider || mapData.provider === "shadowfax")
        ) {
          correlationInfo = {
            orderId: mapData.orderId,
            generation: 1,
            provider: "shadowfax",
            providerOrderId: providerLookup,
          };
        }
      } catch {
        // Non-blocking: the retry request below still applies on a read fault.
      }
    }
  }

  if (shadowfaxLocation) {
    if (!correlationInfo || correlationInfo.provider !== "shadowfax" || !correlationInfo.providerOrderId) {
      throw new DispatchWebhookRetryRequested("Shadowfax location callback is awaiting its booking correlation");
    }
    providerOrderId = correlationInfo.providerOrderId;
  }

  const orderIdHint = correlationInfo?.orderId ?? (typeof hintRaw === "string" ? hintRaw.replace(/^REQ-/, "") : null);

  // Borzo names the courier `performer` in its order payloads (the book
  // adapter reads `order.performer` / `data.performer` as a courier source),
  // so the callback extraction accepts the SAME aliases. Explicit
  // driver/rider fields still win; performer is only a fallback.
  const driver =
    payload?.driver_details ||
    payload?.rider_details ||
    payload?.driver ||
    payload?.rider ||
    payload?.delivery?.courier ||
    payload?.delivery?.performer ||
    payload?.order?.courier ||
    payload?.order?.performer ||
    payload?.courier ||
    payload?.performer ||
    {};

  const composedDriverName =
    typeof driver?.surname === "string" && driver.surname && typeof driver?.name === "string"
      ? `${driver.surname} ${driver.name}`
      : undefined;

  const riderGps = extractRiderGps(payload);

  // Borzo order_id is a JSON integer — coerce before the doc-id sanitizer.
  const parkId = eventDocId(
    provider,
    rawEvent,
    String(providerOrderId || orderIdHint || ""),
    rawBody
  );

  // Atomic status-gated claim: `processed` and live `processing` rows ack
  // without side effects; only the single claim winner (`claimed`) proceeds.
  // Parked / failed / lease-expired rows stay re-attemptable on redelivery.
  let claim: DispatchWebhookClaim;
  try {
    claim = await claimDispatchWebhookEvent(db, parkId);
  } catch (err: any) {
    console.error(`[Dispatch Webhook/${provider}] Dedup claim failed for ${parkId}:`, err?.message || err);
    throw new Error(`Dedup claim failed: ${err?.message || err}`);
  }
  if (claim === "processed") {
    log(`Duplicate ${rawEvent} delivery skipped (${parkId})`);
    try {
      let retryOrderId = orderIdHint;
      if (!retryOrderId && providerOrderId != null) {
        const resolved = await readDispatchOrderMap(provider, String(providerOrderId));
        if (resolved.data?.orderId) retryOrderId = resolved.data.orderId;
      }
      if (retryOrderId && isSafeDocId(retryOrderId)) {
        const retrySnap = await db.collection("orders").doc(retryOrderId).get();
        const retryOrder = retrySnap?.exists ? retrySnap.data() : undefined;
        if (retryOrder && petpoojaRiderStatusEligibility(retryOrder).eligible) {
          const target = mapOrderToPetpoojaRiderStatus(retryOrder);
          const pendingRetry = retryOrder.petpoojaRiderPendingRetry === true;
          const behindRank =
            target !== null && Number(retryOrder.petpoojaRiderLastSentRank || 0) < target.rank;
          if (pendingRetry || behindRank) {
            await flushPetpoojaRiderStatusPush(retryOrderId).catch(() => undefined);
          }
        }
      }
    } catch {
      // Best-effort retry check on already-processed redelivery.
    }
    return;
  }
  if (claim === "in-flight") {
    log(`Concurrent ${rawEvent} delivery already in progress (${parkId}) — acknowledged without side effects`);
    return;
  }
  const markProcessed = async () => {
    const writeProcessed = () =>
      db.collection("dispatch_webhook_events").doc(parkId).set(
        {
          provider,
          rawEvent: rawEvent || null,
          providerOrderId: providerOrderId || null,
          orderId: orderIdHint || null,
          status: "processed",
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    try {
      await writeProcessed();
    } catch (err: any) {
      console.error(
        `[Dispatch Webhook/${provider}] markProcessed failed for ${parkId}; retrying once:`,
        err?.message || err
      );
      try {
        await writeProcessed();
      } catch (retryErr: any) {
        // Never throw after the order transaction committed (and before/around
        // its push): a 5XX here would trigger provider redelivery of an order
        // whose side effects already ran.
        console.error(
          `[Dispatch Webhook/${provider}] markProcessed retry failed for ${parkId}:`,
          retryErr?.message || retryErr
        );
      }
    }
  };

  // A PARKED event is deliberately NOT `processed`: the dedup gate above only
  // skips `processed`, so an event parked as e.g. `no_matching_order` (a
  // callback that lost the race against the `dispatch_order_map` write) is
  // re-attempted on provider redelivery instead of being dropped forever
  // (finding 3). The park reason rides the dedup doc so the retry is auditable;
  // the row in `unmatched_dispatch_events` is keyed by the same deterministic
  // `parkId`, so a redelivery never appends a second row. That idempotency
  // covers RESERIALIZED redeliveries too: `parkId` hashes the canonically
  // sorted JSON body, so key-order/whitespace changes land on the same row
  // while genuinely different content still yields a distinct row (audit
  // finding 15 closed).
  const markParked = async (parkReason: string) => {
    try {
      await db.collection("dispatch_webhook_events").doc(parkId).set(
        {
          provider,
          rawEvent: rawEvent || null,
          providerOrderId: providerOrderId || null,
          orderId: orderIdHint || null,
          status: "parked",
          parkReason,
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } catch {
      // Best-effort: the park row is the durable review trail.
    }
  };

  try {
    // Freshness: a stale event must not rewind newer order state. Past-stale is
    // fenced here only for LOCATION-ONLY noise; a state-changing event lets the
    // in-transaction provider clock decide (a vendor RETRY carries the ORIGINAL
    // timestamp, so re-parking it on our wall clock answered 200 and ended the
    // retries of an event we never applied - Borzo has no poller). DELIVERED stays
    // exempt: it is forward-only and the terminal guard still refuses it on a
    // cancelled booking. FUTURE skew stays fenced for every event because the
    // transaction stamps `lastProviderEventAtMs` from this timestamp, and a future
    // stamp would park every later genuine event as stale.
    const eventTs = eventTimestampMs(payload);
    const locationOnly = event === "RIDER_LOCATION_UPDATE";
    if (eventTs !== null && event !== "DELIVERED") {
      const skew = Date.now() - eventTs;
      if (
        (skew > DISPATCH_WEBHOOK_FRESHNESS_MS && locationOnly) ||
        skew < -DISPATCH_WEBHOOK_FUTURE_SKEW_MS
      ) {
        log(`Stale event ${rawEvent} parked (skew ${Math.round(skew / 1000)}s)`);
        await parkDispatchEvent(
          provider,
          parkId,
          {
            orderId: orderIdHint,
            providerOrderId,
            rawEvent: rawEvent || null,
            reason: "stale_event",
          },
          `Stale ${provider} event ${rawEvent || "unknown"} parked (no state rewind)`,
          "medium"
        );
        await markParked("stale_event");
        return;
      }
    }

    // The Shadowfax static-header compatibility path (contractVerified only,
    // see verifyDispatchWebhookSignature) is NOT body-bound, so a captured
    // callback can be replayed verbatim. When the payload carries no vendor
    // timestamp there is no freshness proof at all: park state-changing
    // callbacks for review instead of applying them. Borzo's HMAC path and
    // Porter are deliberately untouched (their contracts pass).
    if (provider === "shadowfax" && eventTs === null && event !== null) {
      log(`Timestamp-less ${rawEvent} parked (no freshness proof)`);
      await parkDispatchEvent(
        provider,
        parkId,
        {
          orderId: orderIdHint,
          providerOrderId,
          rawEvent: rawEvent || null,
          reason: "missing_timestamp",
        },
        `Timestamp-less ${provider} event ${rawEvent || "unknown"} parked — no state change without freshness proof`,
        "medium"
      );
      await markParked("missing_timestamp");
      return;
    }

    if (!event && isIgnoredDispatchEvent(rawEvent)) {
      // Known-but-inert lifecycle noise (Borzo order `new`/`available`, envelope
      // types): acknowledge so provider retries stop, without a park or alert.
      log(`Ignored lifecycle event ${rawEvent}`);
      await markProcessed();
      return;
    }

    if (!event && isUnmappedLifecycleStatus(rawEvent)) {
      // Documented return/reattempt lifecycle status: traceable in
      // `unmatched_dispatch_events`, never an error snapshot (finding 16). The
      // order is untouched — we do not pretend the status maps to a canonical
      // event.
      log(`Unmapped lifecycle status ${rawEvent} recorded (no canonical event)`);
      await parkDispatchEvent(
        provider,
        parkId,
        {
          orderId: orderIdHint,
          providerOrderId,
          rawEvent: rawEvent || null,
          reason: "unmapped_lifecycle_status",
        },
        `${provider} ${rawEvent || "unknown"} is a documented lifecycle status with no canonical mapping — recorded, no alert`,
        "low",
        { snapshot: false }
      );
      await markParked("unmapped_lifecycle_status");
      return;
    }

    if (!event) {
      log(`Unknown event parked: ${rawEvent}`);
      await parkDispatchEvent(
        provider,
        parkId,
        { orderId: orderIdHint, providerOrderId, rawEvent: rawEvent || null, reason: "unknown_event" },
        `Unknown ${provider} event ${rawEvent || "unknown"} parked — order untouched`,
        "medium"
      );
      await markParked("unknown_event");
      return;
    }

    if (!providerOrderId && !orderIdHint) {
      log(`Dropping event with no order reference: ${rawEvent}`);
      await parkDispatchEvent(
        provider,
        parkId,
        { rawEvent: rawEvent || null, reason: "no_order_reference" },
        `${provider} webhook with no order reference parked`,
        "medium"
      );
      await markParked("no_order_reference");
      return;
    }

    // ---- Order resolution: server map first, hint only when confirmed. ----
    let orderRef: DocumentReference | null = null;
    let mappedOrderId: string | null = null;
    // The map document the resolution came from (qualified or legacy); the
    // correlated transaction fences on THIS ref.
    let mappedRef: any = null;

    // A webhook-derived provider id is a Firestore document id here. A "/" would
    // throw (500 → provider retry storm) or address a different path namespace.
    // The same guard already protects the raw token and the order-id hint.
    if (providerOrderId && !isSafeDocId(String(providerOrderId))) {
      await captureErrorSnapshot({
        source: "dispatch",
        severity: "high",
        message: `Dispatch webhook carried an unsafe provider order id (${String(providerOrderId).slice(0, 64)}) — parked, nothing applied`,
      }).catch(() => undefined);
      await markParked("unsafe_provider_order_id");
      return;
    }

    if (providerOrderId) {
      try {
        // Prefer the provider-qualified binding, then the legacy id-only row.
        const resolved = await readDispatchOrderMap(provider, String(providerOrderId));
        const mapped = resolved.data;
        mappedRef = resolved.ref;
        if (mapped && typeof mapped.orderId === "string" && mapped.orderId) {
          // Fail-closed provider binding (F7): the map row names a DIFFERENT
          // provider than the callback — e.g. two couriers minted the same
          // providerOrderId and one silently rebound the key. Another carrier's
          // callback must never mutate this order (deliveryStatus / rider fields
          // / the terminal DELIVERED flip), so park high BEFORE any resolution.
          // A row without a provider field is NOT a mismatch (we cannot guess a
          // legacy row's provider); it stays governed by the evidence-based
          // orderId/hint binding checks below.
          if (typeof mapped.provider === "string" && mapped.provider && mapped.provider !== provider) {
            log(`provider mismatch parked: map says provider=${mapped.provider}, callback is ${provider}`);
            await parkDispatchEvent(
              provider,
              parkId,
              {
                orderId: mapped.orderId,
                providerOrderId,
                mappedOrderId: mapped.orderId,
                mappedProvider: mapped.provider,
                callbackProvider: provider,
                rawEvent: rawEvent || null,
                reason: "order_id_conflict",
              },
              `${provider} webhook provider mismatch parked (map row bound to ${mapped.provider}) — no state flipped`,
              "high"
            );
            await markParked("order_id_conflict");
            return;
          }
          mappedOrderId = mapped.orderId;
          if (orderIdHint && orderIdHint !== mappedOrderId) {
            log(
              `providerOrderId conflict parked: map says ${mappedOrderId}, hint says ${orderIdHint}`
            );
            await parkDispatchEvent(
              provider,
              parkId,
              {
                orderId: orderIdHint,
                providerOrderId,
                mappedOrderId,
                rawEvent: rawEvent || null,
                reason: "order_id_conflict",
              },
              `${provider} webhook order-id conflict parked (hint ${orderIdHint} vs mapped ${mappedOrderId}) — no state flipped`,
              "high"
            );
            await markParked("order_id_conflict");
            return;
          }
          orderRef = db.collection("orders").doc(mappedOrderId);
        }
      } catch (err: any) {
        // Fail-closed: a map read failure must not fall through to the hint.
        console.error(
          `[Dispatch Webhook/${provider}] Map read failed for providerOrderId=${providerOrderId}:`,
          err?.message || err
        );
        throw new Error(`Map read failed: ${err?.message || err}`);
      }
    }

    if (!orderRef && orderIdHint) {
      if (!isSafeDocId(orderIdHint)) {
        log(`unsafe order hint parked: ${JSON.stringify(orderIdHint).slice(0, 80)}`);
        await parkDispatchEvent(
          provider,
          parkId,
          { providerOrderId, rawEvent: rawEvent || null, reason: "unsafe_order_id" },
          `${provider} webhook unsafe order hint parked`,
          "medium"
        );
        await markParked("unsafe_order_id");
        return;
      }
      const hintDoc = await db.collection("orders").doc(orderIdHint).get();
      const hintOrder = hintDoc.exists ? hintDoc.data() : undefined;
      // Hint is trusted ONLY when the order's OWN dispatch binding confirms the
      // provider order id. An order with NO dispatch binding is not a resolution:
      // the hint (client_order_id/COID) is attacker-chosen in a forged body, and
      // accepting it would flip an unbound order to dispatched/delivered
      // (finding 8). It parks instead — and because a parked event is
      // re-attemptable on redelivery, a legitimate callback that raced the
      // `dispatch_order_map` write still resolves on the provider retry. That
      // retry only happens if we answer non-2XX, so this branch throws
      // DispatchWebhookRetryRequested after parking (see the class doc).
      const binding = hintOrder?.dispatchOrderId || hintOrder?.porterOrderId || null;
      // DS final-review finding (low, applied): the binding comparison must use
      // the SAME id normalization as the pre-mutation ownership proof — a
      // padded/legacy string binding ("0012") and a numeric Borzo callback (12)
      // name the SAME booking, and resolving the hint path through raw ===
      // would false-park that genuinely-matching callback HIGH. Fail direction
      // is closed either way; this only removes a false park.
      const boundHintId = normalizeProviderOrderId(binding);
      const callbackHintId = normalizeProviderOrderId(providerOrderId);
      // A real binding that matches is the ONLY resolution. `!binding` parks
      // (finding 8): an unbound order must not be flipped by an attacker-chosen
      // hint. This branch is ordered BEFORE the conflict branch so an unbound
      // order reports `unbound_order` rather than a conflict against `null`.
      if (hintOrder && boundHintId && callbackHintId && boundHintId === callbackHintId) {
        // F7 (DS review) hint-path extension: binding-equality alone proves this
        // providerOrderId points HERE, not that this PROVIDER owns the order —
        // on a re-dispatch the stale provider's callback can name the old
        // providerOrderId and still resolve. A stored dispatchProvider that
        // differs from the callback provider must park high exactly like the
        // map-row mismatch guard; an ABSENT dispatchProvider (legacy/manual
        // dispatch row) keeps the binding evidence path.
        const boundProvider =
          typeof hintOrder.dispatchProvider === "string" ? hintOrder.dispatchProvider : "";
        if (boundProvider && boundProvider !== provider) {
          log(
            `hint provider mismatch parked: order ${orderIdHint} bound to provider ${boundProvider}, callback is ${provider}`
          );
          await parkDispatchEvent(
            provider,
            parkId,
            {
              orderId: orderIdHint,
              providerOrderId,
              // DS final-review (low, applied): keep mappedOrderId for OUR order
              // ids only; the order-side provider booking id rides boundOrderId.
              boundOrderId: boundHintId,
              mappedProvider: boundProvider,
              callbackProvider: provider,
              rawEvent: rawEvent || null,
              reason: "order_id_conflict",
            },
            `${provider} webhook provider mismatch parked (order binding held by ${boundProvider}) — no state flipped`,
            "high"
          );
          await markParked("order_id_conflict");
          return;
        }
        orderRef = hintDoc.ref;
      } else if (hintOrder && !binding) {
        if (correlationInfo) {
          // Explicit correlation token matched in dispatch_correlation_map!
          if (providerOrderId == null) {
            log(
              `correlated callback for order ${correlationInfo.orderId} carries no provider order id — parking (no binding)`
            );
            await parkDispatchEvent(
              provider,
              parkId,
              {
                orderId: correlationInfo.orderId,
                rawEvent: rawEvent || null,
                reason: "no_matching_order",
              },
              `${provider} webhook correlation for order ${correlationInfo.orderId} has no provider order id — parked, no state flipped`,
              "medium"
            );
            await markParked("no_matching_order");
            return;
          }
          const targetOrderId = correlationInfo.orderId;
          const targetOrderRef = db.collection("orders").doc(targetOrderId);
          const mapDocRef =
            mappedRef ?? db.collection("dispatch_order_map").doc(String(providerOrderId));
          const qualifiedMapRef = db
            .collection(DISPATCH_MAP_PROVIDER)
            .doc(providerQualifiedDispatchId(provider, String(providerOrderId)));

          if (db && typeof (db as any).runTransaction === "function") {
            const outcome: any = await (db as any).runTransaction(async (tx: any) => {
              const freshOrderSnap = await tx.get(targetOrderRef);
              const freshOrder = freshOrderSnap.exists ? freshOrderSnap.data() : undefined;
              if (!freshOrder) return { missing: true as const };

              const freshMapSnap = await tx.get(mapDocRef);
              const freshMapData = freshMapSnap.exists ? freshMapSnap.data() : undefined;
              const freshQualifiedSnap =
                qualifiedMapRef.path === mapDocRef.path ? freshMapSnap : await tx.get(qualifiedMapRef);
              const freshQualifiedData = freshQualifiedSnap.exists
                ? freshQualifiedSnap.data()
                : undefined;

              // Map collision check on fresh snapshot:
              if (freshMapData && freshMapData.orderId && freshMapData.orderId !== targetOrderId) {
                return { mapConflict: freshMapData };
              }
              if (
                freshQualifiedData &&
                freshQualifiedData.orderId &&
                freshQualifiedData.orderId !== targetOrderId
              ) {
                return { mapConflict: freshQualifiedData };
              }

              // Terminal state check on fresh snapshot (prevents regressing concurrent DELIVERED):
              const terminal = terminalDeliveryStatus(freshOrder);
              if (terminal) return { terminal };

              // Duplicate convergence on fresh snapshot: a booking landing
              // between the pre-read and this transaction must not drop the
              // racing event. Apply its patch (RIDER_CANCELLED/DELIVERED incl.
              // COD settlement) to the now-bound booking instead of merely
              // marking the event processed.
              //
              // But only when the binding belongs to THIS provider: a signed
              // callback from B naming an id that now belongs to A must never
              // apply B's event (including DELIVERED/COD settlement) to A's
              // booking.
              const boundProvider =
                typeof freshOrder.dispatchProvider === "string" && freshOrder.dispatchProvider
                  ? freshOrder.dispatchProvider
                  : "";
              if (boundProvider && boundProvider !== provider) {
                return { foreignProvider: boundProvider };
              }
              const curProviderId = freshOrder.dispatchOrderId ?? freshOrder.porterOrderId ?? null;
              if (
                freshOrder.deliveryStatus === "dispatched" &&
                curProviderId &&
                normalizeProviderOrderId(curProviderId) === normalizeProviderOrderId(providerOrderId)
              ) {
                // F6-sticky parity with applyEvent: a contained manual-review
                // order must not be overwritten by a late non-DELIVERED callback
                // (e.g. a generic cancel arming auto-rebook over customer_cancelled).
                if (event !== "DELIVERED" && isContainedManualReview(freshOrder)) {
                  return {
                    alreadyBound: true as const,
                    ignoredAfter:
                      typeof freshOrder.deliveryStatus === "string" && freshOrder.deliveryStatus
                        ? freshOrder.deliveryStatus
                        : "needs_review",
                    freshOrder,
                  };
                }
                const storedScope = normalizeProviderOrderId(freshOrder.lastProviderEventDispatchOrderId);
                const storedClock = Number(freshOrder.lastProviderEventAtMs);
                if (
                  eventTs !== null &&
                  event !== "DELIVERED" &&
                  storedScope &&
                  storedScope === normalizeProviderOrderId(providerOrderId) &&
                  freshOrder.lastProviderEventAtMs != null &&
                  Number.isFinite(storedClock) &&
                  storedClock > 0 &&
                  eventTs < storedClock
                ) {
                  return { alreadyBound: true as const, staleProviderEvent: true as const, freshOrder };
                }
                const boundPatch = computeWebhookEventPatch(
                  freshOrder,
                  event,
                  rawEvent,
                  provider,
                  providerOrderId,
                  payload,
                  driver,
                  composedDriverName,
                  riderGps
                );
                if (boundPatch.ignoredAfter) {
                  return {
                    alreadyBound: true as const,
                    ignoredAfter: boundPatch.ignoredAfter,
                    freshOrder,
                  };
                }
                let boundCashSettlement: Awaited<
                  ReturnType<typeof applyProviderDeliveredCashSettlementInTx>
                > | null = null;
                if (event === "DELIVERED") {
                  boundCashSettlement = await applyProviderDeliveredCashSettlementInTx(
                    tx,
                    freshOrder,
                    targetOrderId
                  );
                }
                tx.set(
                  targetOrderRef,
                  {
                    ...boundPatch.updateData,
                    ...(boundCashSettlement?.patch ?? {}),
                    ...(eventTs !== null
                      ? {
                          lastProviderEventAtMs: eventTs,
                          lastProviderEventDispatchOrderId: String(providerOrderId),
                        }
                      : {}),
                    updatedAt: FieldValue.serverTimestamp(),
                  },
                  { merge: true }
                );
                return {
                  alreadyBound: true as const,
                  freshOrder,
                  riderCancelOutcome: boundPatch.riderCancelOutcome,
                  statementFlag: boundCashSettlement?.statementFlag ?? null,
                };
              }

              // Validate pending correlation on fresh order snapshot:
              const pending = freshOrder.dispatchPendingCorrelation;
              if (freshOrder.dispatchStatus !== "needs_reconciliation" || !pending) {
                return { notPending: true as const, freshOrder };
              }

              // Validate token, provider, branch, generation. The token is
              // REQUIRED; the provider must match the authoritative provider
              // stamp on the pending record, or (for legacy rows written before
              // pre-POST pending stamping) the server-written correlation-map
              // provider. Neither present => park instead of guessing.
              if (!pending.token || !rawToken || pending.token !== rawToken) {
                return { tokenMismatch: true as const };
              }
              const expectedProvider = pending.provider || correlationInfo?.provider || "";
              if (expectedProvider !== provider) {
                return { foreignProvider: expectedProvider || "(unset)" };
              }
              if (pending.branchId && freshOrder.branchId && pending.branchId !== freshOrder.branchId) {
                return { branchMismatch: true as const };
              }
              if (typeof pending.generation === "number" && correlationInfo!.generation < pending.generation) {
                return { staleGeneration: { pendingGen: pending.generation, callbackGen: correlationInfo!.generation } };
              }
              if (typeof pending.generation === "number" && correlationInfo!.generation > pending.generation) {
                return { futureGeneration: true as const };
              }

              // Compute the delivery mirror and status/rider patch for this event
              const eventPatch = computeWebhookEventPatch(
                freshOrder,
                event,
                rawEvent,
                provider,
                providerOrderId,
                payload,
                driver,
                composedDriverName,
                riderGps
              );
              const ignoredAfter = eventPatch.ignoredAfter;

              // COD cash: settle in THIS transaction before any write, so a
              // provider DELIVERED never terminal-completes an unpaid cash order.
              let cashSettlement: Awaited<ReturnType<typeof applyProviderDeliveredCashSettlementInTx>> | null = null;
              if (event === "DELIVERED" && !ignoredAfter) {
                cashSettlement = await applyProviderDeliveredCashSettlementInTx(tx, freshOrder, targetOrderId);
              }

              // Write both legacy and provider-qualified maps + order TOGETHER in transaction:
              const bindingPayload = {
                orderId: targetOrderId,
                provider,
                generation: pending.generation,
                status: "dispatched",
                boundAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              };
              tx.set(mapDocRef, bindingPayload, { merge: true });
              if (qualifiedMapRef.path !== mapDocRef.path) {
                tx.set(qualifiedMapRef, bindingPayload, { merge: true });
              }

              tx.set(
                targetOrderRef,
                {
                  dispatchProvider: provider,
                  dispatchOrderId: providerOrderId,
                  dispatchStatus: "dispatched",
                  dispatchError: null,
                  dispatchPendingCorrelation: null,
                  dispatchedBy: "provider_callback",
                  dispatchedAt: FieldValue.serverTimestamp(),
                  ...(provider === "borzo" ? { borzoOrderId: providerOrderId } : {}),
                  ...(provider === "shadowfax" ? { shadowfaxOrderId: providerOrderId } : {}),
                  ...(ignoredAfter
                    ? { delivery: eventPatch.ignoredDeliveryMirror }
                    : { deliveryStatus: "dispatched", ...eventPatch.updateData, ...(cashSettlement?.patch ?? {}) }),
                  // Book/bind time: scope the provider clock to THIS booking.
                  // A surviving lastProviderEventAtMs from a superseded booking
                  // must never park this booking's events as stale.
                  lastProviderEventAtMs: eventTs,
                  lastProviderEventDispatchOrderId: String(providerOrderId),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );

              return {
                ok: true as const,
                freshOrder,
                riderCancelOutcome: eventPatch.riderCancelOutcome,
                ignoredAfter,
                statementFlag: cashSettlement?.statementFlag ?? null,
              };
            });

            // OUTSIDE TRANSACTION: handle outcomes
            if (outcome?.ignoredAfter) {
              log(
                `Late ${rawEvent} after ${outcome.ignoredAfter}: status patch skipped (no rewind), correlation bound`
              );
              await markProcessed();
              return;
            }

            if (outcome?.mapConflict) {
              log(`providerOrderId ${providerOrderId} already mapped to order ${outcome.mapConflict.orderId}`);
              await parkDispatchEvent(
                provider,
                parkId,
                {
                  orderId: targetOrderId,
                  providerOrderId,
                  mappedOrderId: outcome.mapConflict.orderId,
                  rawEvent: rawEvent || null,
                  reason: "order_id_conflict",
                },
                `${provider} webhook providerOrderId already mapped to another order - no state flipped`,
                "high"
              );
              await markParked("order_id_conflict");
              return;
            }

            if (outcome?.foreignProvider) {
              // The order is bound to a DIFFERENT provider: the signed callback
              // names a booking another provider owns. Park it HIGH instead of
              // applying B's state (or COD settlement) to A's booking.
              log(
                `foreign provider takeover rejected on the correlated path: binding is ${outcome.foreignProvider}, callback is ${provider}`
              );
              await parkDispatchEvent(
                provider,
                parkId,
                {
                  orderId: targetOrderId,
                  providerOrderId,
                  boundProvider: outcome.foreignProvider,
                  callbackProvider: provider,
                  rawEvent: rawEvent || null,
                  reason: "order_id_conflict",
                },
                `${provider} webhook names a booking held by ${outcome.foreignProvider} - no state flipped`,
                "high"
              );
              await markParked("order_id_conflict");
              return;
            }

            if (outcome?.terminal) {
              log(`correlated callback for already terminal order ${targetOrderId} ignored (no regression)`);
              await markProcessed();
              return;
            }

            if (outcome?.branchMismatch) {
              log(`foreign branch takeover rejected for order ${targetOrderId}`);
              await parkDispatchEvent(
                provider,
                parkId,
                {
                  orderId: targetOrderId,
                  providerOrderId,
                  rawEvent: rawEvent || null,
                  reason: "order_id_conflict",
                },
                `${provider} webhook foreign branch takeover rejected — no state flipped`,
                "high"
              );
              await markParked("order_id_conflict");
              return;
            }

            if (outcome?.staleGeneration || outcome?.tokenMismatch) {
              log(
                `stale generation or token mismatch callback rejected for order ${targetOrderId}`
              );
              await parkDispatchEvent(
                provider,
                parkId,
                {
                  orderId: targetOrderId,
                  providerOrderId,
                  callbackGeneration: outcome.staleGeneration?.callbackGen ?? correlationInfo?.generation ?? null,
                  pendingGeneration: outcome.staleGeneration?.pendingGen ?? null,
                  rawEvent: rawEvent || null,
                  reason: "order_id_conflict",
                },
                `${provider} webhook stale generation or token mismatch rejected for order ${targetOrderId} — no state flipped`,
                "high"
              );
              await markParked("order_id_conflict");
              return;
            }

            if (outcome?.futureGeneration) {
              log(`future generation callback rejected for order ${targetOrderId}`);
              await parkDispatchEvent(
                provider,
                parkId,
                {
                  orderId: targetOrderId,
                  providerOrderId,
                  rawEvent: rawEvent || null,
                  reason: "order_id_conflict",
                },
                `${provider} webhook future generation callback rejected — no state flipped`,
                "high"
              );
              await markParked("order_id_conflict");
              return;
            }

            if (outcome?.staleProviderEvent) {
              log(`Out-of-order ${rawEvent} ignored on already-bound order ${targetOrderId}`);
              await parkDispatchEvent(
                provider,
                parkId,
                { orderId: targetOrderId, providerOrderId, rawEvent: rawEvent || null, reason: "stale_provider_event" },
                `${provider} ${rawEvent || "unknown"} arrived after a newer event — no state rewind`,
                "low",
                { snapshot: false }
              );
              await markParked("stale_provider_event");
              return;
            }

            if (outcome?.alreadyBound) {
              log(`order ${targetOrderId} already bound to ${providerOrderId} (event patch applied)`);
              if (outcome.statementFlag) logCashCompletionAfterStatement(outcome.statementFlag);
              await markProcessed();
              await flushPetpoojaRiderStatusPush(targetOrderId).catch(() => undefined);
              if (outcome.riderCancelOutcome) {
                try {
                  const branchId = outcome.freshOrder?.branchId;
                  if (typeof branchId === "string" && branchId) {
                    await dispatchFCM({
                      topic: `branch_${branchId}_orders`,
                      ...riderCancelBranchAlert(targetOrderId, outcome.riderCancelOutcome),
                      purpose: "operational",
                      actor: { trusted: true },
                    });
                  }
                } catch {
                  // Best effort
                }
              }
              return;
            }

            if (outcome?.notPending) {
              log(`unproven correlation parked for order ${targetOrderId}`);
              await parkDispatchEvent(
                provider,
                parkId,
                {
                  orderId: targetOrderId,
                  providerOrderId,
                  rawEvent: rawEvent || null,
                  reason: "unbound_order",
                },
                `${provider} webhook unproven correlation for order ${targetOrderId} — parked`,
                "medium"
              );
              await markParked("unbound_order");
              if (providerOrderId) {
                throw new DispatchWebhookRetryRequested(
                  `${provider} webhook parked (unproven correlation) for ${String(providerOrderId).slice(0, 64)} - retry requested`
                );
              }
              return;
            }

            if (outcome?.ok) {
              if (outcome.statementFlag) logCashCompletionAfterStatement(outcome.statementFlag);
              await markProcessed();
              await flushPetpoojaRiderStatusPush(targetOrderId).catch(() => undefined);
              if (outcome.riderCancelOutcome) {
                try {
                  const branchId = outcome.freshOrder?.branchId;
                  if (typeof branchId === "string" && branchId) {
                    await dispatchFCM({
                      topic: `branch_${branchId}_orders`,
                      ...riderCancelBranchAlert(targetOrderId, outcome.riderCancelOutcome),
                      purpose: "operational",
                      actor: { trusted: true },
                    });
                  }
                } catch {
                  // Best effort
                }
              }
              return;
            }
          }
        }

        log(`unbound order hint parked: order ${orderIdHint} has no dispatch binding`);
        await parkDispatchEvent(
          provider,
          parkId,
          {
            orderId: orderIdHint,
            providerOrderId,
            rawEvent: rawEvent || null,
            reason: "unbound_order",
          },
          `${provider} webhook hint names an order with no dispatch binding — parked, no state flipped`,
          "medium"
        );
        await markParked("unbound_order");
        // A real provider order is named but not bound YET: only a retry can
        // resolve this, so ask for one instead of answering 200.
        if (providerOrderId) {
          throw new DispatchWebhookRetryRequested(
            `${provider} webhook parked (unbound_order) for ${String(providerOrderId).slice(0, 64)} - retry requested`
          );
        }
        return;
      } else if (hintOrder && boundHintId && callbackHintId && boundHintId !== callbackHintId) {
        log(
          `hint/order conflict parked: order ${orderIdHint} bound to ${binding}, event says ${providerOrderId}`
        );
        await parkDispatchEvent(
          provider,
          parkId,
          {
            orderId: orderIdHint,
            providerOrderId,
            mappedOrderId: binding,
            rawEvent: rawEvent || null,
            reason: "order_id_conflict",
          },
          `${provider} webhook hint/order binding conflict parked — no state flipped`,
          "high"
        );
        await markParked("order_id_conflict");
        return;
      }
    }

    if (!orderRef) {
      log(`No matching order for event ${rawEvent} (providerOrderId=${providerOrderId || "n/a"})`);
      await parkDispatchEvent(
        provider,
        parkId,
        { orderId: orderIdHint, providerOrderId, rawEvent: rawEvent || null, reason: "no_matching_order" },
        `${provider} webhook for unmatched order parked for review`,
        "medium"
      );
      await markParked("no_matching_order");
      // Bindings are written after the provider's book response, so a callback
      // that names a real provider order can legitimately arrive before the map
      // row exists. Retry-signal that case; an event with no usable id at all is
      // terminal (nothing will ever match it).
      if (providerOrderId) {
        throw new DispatchWebhookRetryRequested(
          `${provider} webhook parked (no_matching_order) for ${String(providerOrderId).slice(0, 64)} - retry requested`
        );
      }
      return;
    }

    // ONE pre-write order read — it feeds the terminal guard AND the
    // `order.delivery` mirror merge base below.
    let currentOrder: Record<string, any> = {};
    try {
      const current = await orderRef.get();
      currentOrder = (current.data() || {}) as Record<string, any>;
    } catch (err: any) {
      // Fail closed: if we cannot prove the order is not yet delivered, skip
      // the flip rather than risk rewinding DELIVERED state.
      console.error(
        `[Dispatch Webhook/${provider}] pre-write order read failed:`,
        err?.message || err
      );
      throw new Error(`Pre-write order read failed: ${err?.message || err}`);
    }

    // ---- P1-D: provider evidence resolves an unconfirmed local release.
    // A released booking's cancellation callback is EXACTLY the proof that no
    // rider is on the road for it. It resolves the block stamped by
    // dispatchCancel (dispatchPendingCancel) and nothing else: the ownership proof
    // below still parks the callback HIGH instead of mutating the order's delivery
    // state, because the branch already released that booking.
    // Scoped to cancellations only — a DELIVERED from a released booking must
    // never be read as "the order was cancelled".
    if (event === "RIDER_CANCELLED") {
      const pendingRecord = currentOrder.dispatchPendingCancel;
      if (pendingCancelMatchesBooking(pendingRecord, provider, providerOrderId)) {
        const confirmed = await confirmPendingCancelFromProvider(
          orderRef.id,
          provider,
          providerOrderId,
          "provider_webhook"
        );
        if (confirmed) {
          log(
            `provider cancellation confirmed the local release of ${provider}/${String(
              providerOrderId || "?"
            )} on order ${orderRef.id} — replacement dispatch re-opened`
          );
        }
      }
    }

    // ---- Ownership proof (stale-map HIGH fix). The map row and the hint prove
    // only WHAT THE CALLBACK CLAIMS; the order's CURRENT binding proves what the
    // order still belongs to. `dispatchBook` rewrites dispatchProvider/
    // dispatchOrderId on every (re)book and re-binds dispatch_order_map/{newId},
    // but never deletes the superseded row — so a Borzo->Shadowfax rebook leaves
    // the old map entry behind and its late DELIVERED/CANCELLED callback can
    // still resolve here. The predicate is shared with the transaction's fresh
    // re-read, so a rebook landing between the pre-read and the write cannot let
    // the old booking's callback flip the new one.
    const callbackBoundId = normalizeProviderOrderId(providerOrderId);
    const parkOrderBindingConflict = async (conflict: BindingConflict) => {
      const { reason, boundProvider, boundOrderId } = conflict;
      log(
        reason === "order_binding_released"
          ? `order ${orderRef!.id} released booking ${provider}/${callbackBoundId || "?"} — parking ${rawEvent} high (reconciliation, no mutation)`
          : reason === "order_binding_unproven"
          ? `order ${orderRef!.id} carries no current provider binding — parking ${rawEvent} high (no mutation)`
          : `order ${orderRef!.id} binding (${boundProvider || "?"} / ${boundOrderId || "?"}) disagrees with callback ${provider} / ${callbackBoundId || "?"} — parking ${rawEvent} high (no mutation)`
      );
      await parkDispatchEvent(
        provider,
        parkId,
        {
          orderId: orderRef!.id,
          providerOrderId,
          mappedOrderId: orderRef!.id,
          boundProvider: boundProvider || null,
          boundOrderId: boundOrderId || null,
          callbackProvider: provider,
          callbackProviderOrderId: callbackBoundId,
          ...(reason === "order_binding_released"
            ? { releasedReason: conflict.releasedReason ?? null }
            : {}),
          rawEvent: rawEvent || null,
          reason,
        },
        reason === "order_binding_released"
          ? `${provider} webhook for ${rawEvent || "unknown"} names a RELEASED booking on order ${orderRef!.id} — parked for reconciliation, no state flipped`
          : `${provider} webhook for ${rawEvent || "unknown"} parked: order ${orderRef!.id}'s current binding does not match the callback — no state flipped`,
        "high"
      );
      await markParked(reason);
    };

    // The final mutation runs against a FRESH order snapshot inside one
    // transaction. The previous flow checked binding/terminal/containment on a
    // plain pre-read and then merged a write; a rebook landing in that window
    // could apply the superseded provider's DELIVERED/RIDER_CANCELLED to the NEW
    // booking. Every predicate below is re-evaluated on the transaction read and
    // the event clock is monotonic per active booking.
    type WebhookTxOutcome =
      | { kind: "ok"; riderCancelOutcome: ReturnType<typeof computeWebhookEventPatch>["riderCancelOutcome"]; statementFlag?: any }
      | { kind: "binding_conflict"; conflict: BindingConflict }
      | { kind: "terminal" | "contained" | "stale_event" | "missing" | "ignored_after"; ignoredAfter?: string | null };

    const applyEvent = async (tx: any): Promise<WebhookTxOutcome> => {
      const freshSnap = await tx.get(orderRef);
      const freshOrder: Record<string, any> = freshSnap.exists
        ? ((freshSnap.data() || {}) as Record<string, any>)
        : {};
      if (!freshSnap.exists) return { kind: "missing" };

      // Re-verify the CURRENT booking owner on the fresh snapshot. A stale map
      // entry is not ownership; a rebook during the read/write window is now
      // caught here instead of flipping the new booking.
      const conflict = providerBindingConflict(freshOrder, provider, callbackBoundId);
      if (conflict) return { kind: "binding_conflict", conflict };

      // Terminal guard (mission §4): delivered/cancelled are final. The ONLY
      // exemption is a DELIVERED re-confirm of an already-delivered order — a
      // late DELIVERED must never turn a CANCELLED order into a paid delivery.
      // The canonical lock is the ORDER status (a kitchen/customer cancel writes
      // `status` and leaves `deliveryStatus` at its dispatch value). Checking only
      // deliveryStatus let a late carrier callback resurrect a CANCELLED order as
      // DELIVERED / OUT_FOR_DELIVERY. `terminalDeliveryStatus` covers both shapes.
      const currentTerminal = terminalDeliveryStatus(freshOrder);
      // Self-confirm only a genuinely delivered-shaped terminal, never a
      // cancelled-shaped one that happens to carry deliveryStatus "delivered".
      const terminalSelfConfirm = event === "DELIVERED" && currentTerminal === "delivered";
      if (currentTerminal !== null && !terminalSelfConfirm) return { kind: "terminal" };

      // F6-sticky: once the ACTIVE booking is contained for manual review, every
      // non-DELIVERED event is consumed. DELIVERED stays exempt: a real delivery
      // after a customer called it off wins. A rebook releases containment via
      // dispatchBook's rewrite, detected on this fresh snapshot.
      if (event !== "DELIVERED" && isContainedManualReview(freshOrder)) {
        return { kind: "contained" };
      }

      // Monotonic provider clock: a delayed callback whose event time is not
      // NEWER than the last applied event for this booking must not rewind state.
      // Timestamp-less Borzo events keep the arrival-order behaviour they had.
      // The clock is scoped to the active dispatchOrderId: dispatchBook does
      // not clear lastProviderEventAtMs on rebook, so an unscoped/mismatched
      // timestamp belongs to a superseded booking and must not park this
      // booking's events as stale. Legacy unscoped values reset on first use.
      // DELIVERED is forward-only (Borzo has no status poller, so a late
      // completion must still close the order / settle COD); the terminal guard
      // above still refuses it on a cancelled order.
      const clockDispatchOrderId = normalizeProviderOrderId(
        freshOrder.dispatchOrderId ?? freshOrder.porterOrderId ?? null
      );
      if (eventTs !== null && event !== "DELIVERED") {
        const stored = Number(freshOrder.lastProviderEventAtMs);
        const storedScope = normalizeProviderOrderId(freshOrder.lastProviderEventDispatchOrderId);
        // Providers commonly stamp events in the same second: equality is NOT
        // out-of-order. Exact redeliveries are already deduped by event id/body
        // hash, so a distinct event at the same instant may legitimately advance
        // the booking (ALLOTTED -> DELIVERED). Only a strictly older event is
        // stale; terminal/containment are re-checked BEFORE this clock guard.
        const clockDecides =
          freshOrder.lastProviderEventAtMs != null &&
          Number.isFinite(stored) &&
          stored > 0 &&
          Boolean(storedScope) &&
          Boolean(clockDispatchOrderId) &&
          storedScope === clockDispatchOrderId;
        if (clockDecides && eventTs < stored) return { kind: "stale_event" };
        // No scoped clock to compare with (first event, legacy row, or a
        // rebooked/superseded booking): fall back to the wall clock so an ancient
        // first event can never apply blind. A RETRY still carries the original
        // timestamp; this is deliberately not a retryable class.
        if (!clockDecides && Date.now() - eventTs > DISPATCH_WEBHOOK_FRESHNESS_MS) {
          return { kind: "stale_event" };
        }
      }

      const eventPatch = computeWebhookEventPatch(
        freshOrder,
        event,
        rawEvent,
        provider,
        providerOrderId,
        payload,
        driver,
        composedDriverName,
        riderGps
      );
      if (eventPatch.ignoredAfter) {
        return { kind: "ignored_after", ignoredAfter: eventPatch.ignoredAfter };
      }

      // COD cash settlement in THIS transaction, before the DELIVERED write.
      let cashSettlement: Awaited<ReturnType<typeof applyProviderDeliveredCashSettlementInTx>> | null = null;
      if (event === "DELIVERED") {
        cashSettlement = await applyProviderDeliveredCashSettlementInTx(tx, freshOrder, orderRef.id);
      }

      tx.set(
        orderRef,
        {
          ...eventPatch.updateData,
          ...(cashSettlement?.patch ?? {}),
          ...(eventTs !== null
            ? {
                lastProviderEventAtMs: eventTs,
                lastProviderEventDispatchOrderId:
                  clockDispatchOrderId ?? String(providerOrderId ?? ""),
              }
            : {}),
        },
        { merge: true }
      );
      return { kind: "ok", riderCancelOutcome: eventPatch.riderCancelOutcome, statementFlag: cashSettlement?.statementFlag ?? null };
    };

    const outcome: WebhookTxOutcome =
      db && typeof (db as any).runTransaction === "function"
        ? await (db as any).runTransaction(applyEvent)
        : // Test shims without transactions still get the same fresh re-check.
          await applyEvent({
            get: (ref: any) => ref.get(),
            set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
          });

    if (outcome.kind === "binding_conflict") {
      await parkOrderBindingConflict(outcome.conflict);
      return;
    }
    if (outcome.kind === "terminal") {
      log(`Late ${rawEvent} after terminal delivery status ignored (no rewind)`);
      await markProcessed();
      return;
    }
    if (outcome.kind === "contained") {
      log(`${rawEvent} on order ${orderRef.id} ignored: booking already contained for manual review — no rebook flag, no alert, no state overwrite`);
      await markProcessed();
      return;
    }
    if (outcome.kind === "stale_event") {
      // A dropped LOCATION update is noise; a dropped STATE-CHANGING event is a
      // lost fact (a carrier cancel or delivery the order will never record).
      // The clock rejects it on every redelivery, so nobody would otherwise ever
      // see it - alert HIGH with a snapshot for the state-changing kinds.
      const stateChangingStale = new Set([
        "DRIVER_ALLOCATED",
        "ARRIVED_AT_PICKUP",
        "STARTED_DELIVERY",
        "DELIVERED",
        "RIDER_CANCELLED",
      ]).has(event);
      log(
        `Out-of-order ${rawEvent} ignored: a newer provider event is already applied` +
          (stateChangingStale ? " (state-changing event parked for staff review)" : "")
      );
      await parkDispatchEvent(
        provider,
        parkId,
        { orderId: orderRef.id, providerOrderId, rawEvent: rawEvent || null, reason: "stale_provider_event" },
        `${provider} ${rawEvent || "unknown"} arrived after a newer event - no state rewind`,
        stateChangingStale ? "high" : "low",
        { snapshot: stateChangingStale }
      );
      await markParked("stale_provider_event");
      return;
    }
    if (outcome.kind === "missing") {
      log(`Order vanished before ${rawEvent} could be applied — parking (no write)`);
      await parkDispatchEvent(
        provider,
        parkId,
        { orderId: orderRef.id, providerOrderId, rawEvent: rawEvent || null, reason: "no_matching_order" },
        `${provider} ${rawEvent || "unknown"} resolved to an order that no longer exists — parked`,
        "medium"
      );
      await markParked("no_matching_order");
      return;
    }
    if (outcome.kind === "ignored_after") {
      log(`Late ${rawEvent} after ${outcome.ignoredAfter} ignored (no rewind)`);
      await markProcessed();
      return;
    }
    if (outcome.kind !== "ok") return; // defensive: every rejection is handled above
    if (outcome.statementFlag) logCashCompletionAfterStatement(outcome.statementFlag);
    const riderCancelOutcome = outcome.riderCancelOutcome;
    await markProcessed();
    // Petpooja Rider Info webhook (§06, enable_delivery: 0 courier orders only):
    // post-commit, awaited within the bounded vendor timeout (never throws,
    // never fails the provider webhook ack, survives post-ack CPU throttling).
    await flushPetpoojaRiderStatusPush(orderRef.id).catch(() => undefined);

    // Branch alert so nobody has to notice a silent rebook need. F6: the alert
    // TEXT follows the cause — a customer-cancelled or returned delivery asks
    // staff for manual review and carries needsRebook:"false"; only a genuine
    // carrier/no-rider cancel asks staff to rebook.
    if (riderCancelOutcome) {
      try {
        const snap = await orderRef.get();
        const branchId = snap.data()?.branchId;
        if (typeof branchId === "string" && branchId) {
          await dispatchFCM({
            topic: `branch_${branchId}_orders`,
            ...riderCancelBranchAlert(orderRef.id, riderCancelOutcome),
            purpose: "operational",
            actor: { trusted: true },
          });
        }
      } catch (err: any) {
        console.warn(`[Dispatch Webhook/${provider}] branch rebook alert failed:`, err?.message || err);
      }
    }
  } catch (err) {
    // Order transaction / park / pre-write failure: release our `processing`
    // lease so an immediate provider retry is not blocked for 5 minutes.
    // (Already-parked/processed rows are untouched by the release.)
    await releaseDispatchWebhookClaim(db, parkId);
    throw err;
  }
}
