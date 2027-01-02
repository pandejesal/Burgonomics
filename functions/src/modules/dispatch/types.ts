import type { StaffCaller } from "../../core/middleware";

/**
 * Multi-provider dispatch contract (references/delivery_routing.md DR1–DR11).
 * Every provider adapter speaks exactly this vocabulary — the router never
 * branches on provider-specific payload shapes.
 */

export type ProviderId = "borzo" | "shadowfax" | "porter";

/** Tie-break + failover order after price (DR1): cheaper ties win, then this. */
export const PROVIDER_PRIORITY: Record<ProviderId, number> = {
  borzo: 0,
  shadowfax: 1,
  porter: 2,
};

export const PROVIDER_IDS: ProviderId[] = ["borzo", "shadowfax", "porter"];

/** Per-provider failure class (DR3): only transient is retryable/failover-safe. */
export type DispatchFailureKind = "not_serviced" | "transient";

/**
 * The ONE error adapters throw (and the router walks past). Any other error
 * escaping an adapter is treated as a bug: the walk aborts loudly instead of
 * silently skipping a provider (never half-book an order without a trail).
 */
export class ProviderDispatchError extends Error {
  readonly provider: ProviderId;
  readonly kind: DispatchFailureKind;

  constructor(provider: ProviderId, kind: DispatchFailureKind, message: string) {
    super(message);
    this.name = "ProviderDispatchError";
    this.provider = provider;
    this.kind = kind;
  }
}

export function isProviderDispatchError(err: unknown): err is ProviderDispatchError {
  return err instanceof ProviderDispatchError;
}

export interface DispatchGeoPoint {
  lat: number;
  lng: number;
}

/** Quote-time input: real GPS only (order-level, never fallback coords). */
export interface DispatchQuoteContext {
  pickup: DispatchGeoPoint;
  drop: DispatchGeoPoint;
  customerName?: string;
  customerPhone?: string;
  /** Order id when quoting for a known order (rider instructions, client refs). */
  orderId?: string;
  /** Set when the adapter needs full order fields (address blocks, branch info). */
  order?: Record<string, any>;
  /** Staff identity rides the context so adapters (porter) can attribute writes. */
  staffName?: string;
  caller?: StaffCaller;
}

export interface ProviderQuoteOk {
  provider: ProviderId;
  outcome: "ok";
  fare: number;
  distanceKm: number;
  pickupEtaMinutes: number;
  /**
   * TRUE when `pickupEtaMinutes` is a LOCAL estimate because the provider sent
   * no ETA. Absent/false means provider data (or a mock/rate-card source that
   * `source` already labels).
   */
  etaEstimated?: boolean;
  quoteId: string;
  expiresAt: number;
  source: string;
}

export interface ProviderQuoteFailure {
  provider: ProviderId;
  outcome: "not_serviced" | "transient_failure";
  error: string;
  nonRetryableAccountFailure?: boolean;
}

export type ProviderQuoteOutcome = ProviderQuoteOk | ProviderQuoteFailure;

/** Book-time input: quote context + provider-level quote (fare proof). */
export interface DispatchBookContext extends DispatchQuoteContext {
  orderId: string;
  /** Provider-level quote being booked (fare proof for the attempt log). */
  quote: ProviderQuoteOk;
}

export type ProviderBookResult =
  | {
      kind: "booked";
      provider: ProviderId;
      providerOrderId: string;
      riderName: string;
      riderPhone: string;
      riderVehicleNumber: string;
      trackingUrl?: string;
      source?: string;
      geoSource?: string;
      /** True when the provider call replayed an already-active booking. */
      reused?: boolean;
    }
  | {
      kind: "manual_action_required";
      provider: ProviderId;
      instructions: string;
      pasteEndpoint: string;
    };

export interface ProviderAdapter {
  readonly provider: ProviderId;
  /** Eligible = enabled + keyed (or explicit mock). Ineligible ⇒ excluded, not failed (DR2). */
  isEligible(): boolean;
  /** Resolves ProviderQuoteOk or throws ProviderDispatchError — never a static-rate-card fallback on failure. */
  quote(ctx: DispatchQuoteContext): Promise<ProviderQuoteOk>;
  /** Books the quoted fare, returns booked/manual, or throws ProviderDispatchError (DR6/DR8). */
  book(ctx: DispatchBookContext): Promise<ProviderBookResult>;
}

/** Provider-attempt ledger persisted on the order after every book attempt. */
export interface DispatchAttemptRecord {
  provider: ProviderId;
  outcome: "booked" | "manual_required" | "not_serviced" | "transient_failure" | "error";
  error?: string;
  at: number;
}

export type DispatchStatus =
  | "dispatch_pending"
  | "dispatched"
  | "dispatch_failed"
  | "manual_pending"
  | "cancelled_by_store"
  // A provider booking we cannot bind with proof (ambiguous create-order /
  // stale claim). Never rebooked automatically.
  | "needs_reconciliation"
  // Customer-cancelled / returned-parcel containment: manual review, never
  // auto-rebooked (dispatch.webhooks.ts F6).
  | "needs_review";

export const ACTIVE_DELIVERY_STATUSES = ["dispatched", "in_transit", "driver_allocated"] as const;

/**
 * True while the order presents an un-released provider binding under a live
 * `dispatchStatus`. Teardown paths null every binding field and settle
 * `dispatchStatus` (`cancelled_by_store`/`dispatch_failed`), so a present
 * provider/id here is an owned booking a provider can still resolve — whatever
 * the `deliveryStatus` sidecar currently reads (a promoted correlated callback
 * deliberately does not rewind it).
 *
 * A `needsRebook`-flagged order is the opposite: its carrier cancelled and the
 * module is waiting to replace the booking, so the lingering binding must not
 * block that replacement. `deliveryStatus: "needs_review"` (customer-cancel /
 * returned-parcel containment) is the same "replace me" signal and is excluded
 * for the same reason.
 */
export function hasOwnedLiveBooking(order: any): boolean {
  const status = order?.dispatchStatus;
  if (status !== "dispatched" && status !== "at_pickup") return false;
  if (order?.needsRebook === true) return false;
  // F4 (stress sweep 2026-10-24): a customer-cancel / returned-parcel
  // containment parks the order on deliveryStatus "needs_review" while the old
  // `dispatchStatus: "dispatched"` + binding stay in place (the booking must
  // remain traceable for reconciliation). Treating that pair as a LIVE booking
  // made dispatchRebook replay it as `reused: true` and hand staff a dead
  // rider — no fresh carrier was ever booked. `needs_review` is exactly the
  // state that asks a human to replace the booking, so it is not "owned".
  if (order?.deliveryStatus === "needs_review") return false;
  return Boolean(
    order?.dispatchOrderId ||
      order?.dispatchProvider ||
      order?.porterOrderId ||
      order?.borzoOrderId ||
      order?.shadowfaxOrderId
  );
}
