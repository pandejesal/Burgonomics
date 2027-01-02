import * as crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { config } from "../../config/env";
import { isSafeDocId } from "../../core/security";
import { captureErrorSnapshot } from "../../core/errors";
import { assertOrderBranchAccess, type StaffCaller } from "../../core/middleware";
import { assertOnlineOrderPaid, assertWalkInTenderSettled } from "../orders/paymentGate";
import {
  dropGpsMissingError,
  isRealCoordinatePair,
  pickupGpsMissingError,
  resolvePickupCoordinates,
  type PickupCoordinates,
} from "../../core/utils/pickupCoords";
import {
  checkBranchDeliveryServiceability,
  calculateHaversineDistanceKm,
} from "../../core/geo";
import {
  ACTIVE_DELIVERY_STATUSES,
  hasOwnedLiveBooking,
  PROVIDER_PRIORITY,
  ProviderDispatchError,
  isProviderDispatchError,
  type DispatchAttemptRecord,
  type DispatchQuoteContext,
  type ProviderAdapter,
  type ProviderId,
  type ProviderQuoteOk,
  type ProviderQuoteOutcome,
} from "./types";
import {
  buildPendingCancelConfirmation,
  buildPendingCancelWrite,
  dispatchCancelUnconfirmedError,
  manualCancelInstruction,
  pendingCancelBlocking,
  pendingCancelSummary,
  providerCanCancelRemotely,
  type PendingDispatchCancel,
} from "./dispatch.cancelPending";
import {
  dropContactMissingError,
  persistResolvedCustomerPhone,
  resolveDropContact,
  type ResolvedDropContact,
} from "./dropContact";
import {
  pickupPhoneMissingError,
  resolvePickupContact,
  type ResolvedPickupContact,
} from "./pickupContact";
import { fareConfirmCheck } from "./providers/shared";
import {
  COURIER_COD_DISABLED_MESSAGE,
  courierCashDuePaise,
  isCourierCashDelivery,
} from "./providers/cashCollection";
import { borzoAdapter, cancelBorzoOrder } from "./providers/borzo.adapter";
import { ACTIVE_SCAN_PAGE, scanActiveDocuments } from "./activeScan";
import {
  DISPATCH_MAP,
  DISPATCH_MAP_PROVIDER,
  providerQualifiedDispatchId,
  writeDispatchOrderMap,
} from "./dispatchOrderMap";
import { shadowfaxAdapter, cancelShadowfaxOrder } from "./providers/shadowfax.adapter";
import { porterAdapter } from "./providers/porter.adapter";
import {
  assertDispatchReadinessIfRequired,
  assertDispatchBookingReadinessIfRequired,
} from "./readiness";

/**
 * Multi-provider dispatch router (references/delivery_routing.md DR1–DR11).
 *
 * Quote: radius gate → parallel fan-out → cheapest serviceable wins (ties →
 * borzo > shadowfax > porter). Book: per-order claim → fresh re-quote (DR7) →
 * fare-delta confirm (DR7) → bounded ranked walk (DR6) → Porter manual lane
 * (DR8) → persist one normalized lifecycle (DR9). Per-provider failures are
 * recorded, never silently priced (DR2).
 */

/** Fixed branch-radius fallback for quote contexts without a branch radius config (DR4). */
export const DEFAULT_SERVICED_RADIUS_KM = 8.0;

/**
 * Branch-scoped delivery radius (km).
 *
 * `deliveryRadiusKm` is the canonical field written by partner branch creation
 * and branch settings (`useBranches.ts` / `BranchSettingsModal.tsx`); the legacy
 * brand-only `servicedRadiusKm` is honoured as a fallback. Only a finite,
 * strictly positive number is accepted — missing, NaN, Infinity, 0 or negative
 * values fall back to DEFAULT_SERVICED_RADIUS_KM, never an unlimited zone.
 */
export function resolveBranchDeliveryRadiusKm(branchData: unknown): number {
  if (!branchData || typeof branchData !== "object") return DEFAULT_SERVICED_RADIUS_KM;
  const doc = branchData as Record<string, unknown>;
  for (const key of ["deliveryRadiusKm", "servicedRadiusKm"] as const) {
    const value = doc[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return DEFAULT_SERVICED_RADIUS_KM;
}

/** Read a branch doc's radius config with a default fallback; never throws. */
async function loadBranchDataForRadius(
  branchId: unknown
): Promise<Record<string, any> | null> {
  if (typeof branchId !== "string" || !isSafeDocId(branchId)) return null;
  try {
    const snap = await db.collection("branches").doc(branchId).get();
    return snap?.exists ? snap.data() || {} : null;
  } catch (err: any) {
    console.warn(
      `[Dispatch] branch ${branchId} radius read failed; using ${DEFAULT_SERVICED_RADIUS_KM}km default:`,
      err?.message || err
    );
    return null;
  }
}

/** Resolve branch data for a quote without fan-out N+1 reads (at most once per quote). */
async function resolveQuoteBranchData(
  params: DispatchQuoteParams
): Promise<Record<string, any> | null> {
  if (params.branchData && typeof params.branchData === "object") {
    return params.branchData;
  }
  if (typeof params.branchId === "string" && isSafeDocId(params.branchId)) {
    return loadBranchDataForRadius(params.branchId);
  }
  if (typeof params.orderId === "string" && isSafeDocId(params.orderId)) {
    try {
      const orderSnap = await db.collection("orders").doc(params.orderId).get();
      const orderBranchId = orderSnap?.exists ? orderSnap.data()?.branchId : null;
      return loadBranchDataForRadius(orderBranchId);
    } catch (err: any) {
      console.warn(
        `[Dispatch] order ${params.orderId} branch lookup for radius failed:`,
        err?.message || err
      );
    }
  }
  return null;
}
const QUOTE_TTL_SECONDS = 600;

/** Priority-ordered registry — iteration order IS tie-break + failover order. */
const ADAPTERS: ProviderAdapter[] = [borzoAdapter, shadowfaxAdapter, porterAdapter];

// ---------------------------------------------------------------------------
// Claim (per-order double-book guard, cross-provider)
// ---------------------------------------------------------------------------

/** Pending-claim lease: a crash between claim and POST must not park the
 * order in dispatch_pending forever (every future book would 202). */
const DISPATCH_CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * Shadowfax cancellation guard lease. A live cancel request is bounded by the
 * provider HTTP timeout; a guard older than this is a crashed attempt and must
 * be recoverable instead of 409-ing the order forever.
 */
const SHADOWFAX_CANCEL_GUARD_TTL_MS = 5 * 60 * 1000;

function claimFreshMs(claimedAt: any): number {
  // Numeric local-clock lease (never a serverTimestamp sentinel: no toMillis
  // on re-read — see porter.service porterClaimFreshMs).
  if (typeof claimedAt === "number" && Number.isFinite(claimedAt)) return claimedAt;
  return claimedAt && typeof claimedAt.toMillis === "function" ? claimedAt.toMillis() : 0;
}

/** ProviderDispatchError.kind → the wire-level outcome vocabulary (DR3/DR6). */
function failureOutcome(kind: "not_serviced" | "transient"): "not_serviced" | "transient_failure" {
  return kind === "not_serviced" ? "not_serviced" : "transient_failure";
}

function dispatchInProgressError(): Error {
  // Immediate 202 (no blocking poll): the client retries with the same body —
  // by then the winning tap has settled. Posting here is exactly the
  // double-book this guard exists to prevent.
  const retry: any = new Error(
    "Dispatch already in progress for this order — please retry in a couple of seconds (no second rider will be booked)."
  );
  retry.statusCode = 202;
  retry.code = "DISPATCH_IN_PROGRESS";
  retry.retryAfterMs = 2000;
  return retry;
}

function orderMissingError(orderId: string): Error {
  const err: any = new Error(`Order ${orderId} not found`);
  err.statusCode = 404;
  err.code = "ORDER_NOT_FOUND";
  return err;
}

function terminalError(deliveryStatus: string): Error {
  const err: any = new Error(
    `This order is already ${deliveryStatus} — dispatch is locked. Use the order timeline for post-delivery actions.`
  );
  err.statusCode = 409;
  err.code = "DISPATCH_LOCKED";
  return err;
}

/**
 * Fresh-snapshot payment fence (defect: payment gate was evaluated ONLY on
 * dispatchBook/savePorterManualBooking's pre-read). Every other booking
 * precondition (terminal, in-house, unconfirmed cancel) is re-checked inside
 * the claim/paste transaction because the pre-read can be stale; payment was
 * the lone exception — a capture revoked/refunded (or a walk-in tender
 * unsettled) between pre-read and claim still booked a paid courier. Returns
 * the gate's typed ORDER_NOT_PAID error, or null when settled.
 */
function paymentGateErrorFor(d: any): any | null {
  try {
    assertOnlineOrderPaid(d);
    assertWalkInTenderSettled(d);
    return null;
  } catch (err: any) {
    return err;
  }
}

function dispatchReconciliationRequiredError(): Error {
  const err: any = new Error(
    "This order has a provider booking awaiting reconciliation — a remote rider may already be on the way. Reconcile the booking before booking another carrier."
  );
  err.statusCode = 409;
  err.code = "DISPATCH_RECONCILIATION_REQUIRED";
  return err;
}

function isNeedsReconciliation(d: any): boolean {
  return (
    d?.dispatchStatus === "needs_reconciliation" ||
    d?.porterDispatchStatus === "needs_reconciliation"
  );
}

/**
 * True while a booking attempt's correlation row is still attached to the
 * order (claim wrote it before the provider POST; cleared only when the
 * attempt settles). An ambiguous create can leave this behind with all
 * provider bindings released, so it must fence replacement booking lanes the
 * same way `needs_reconciliation` does.
 */
function hasPendingCorrelation(d: any): boolean {
  const pending = d?.dispatchPendingCorrelation;
  return pending !== null && pending !== undefined;
}

export function mintDispatchCorrelationToken(orderId: string, generation: number): string {
  const hash = crypto.createHash("sha256").update(`${orderId}:${generation}`).digest("hex").slice(0, 16);
  return `cr_${hash}_${generation}`;
}

/** Drops undefined values — Firestore rejects them inside any write payload. */
function definedFields(o: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

function isActiveDispatch(d: any): boolean {
  if (hasOwnedLiveBooking(d)) return true;
  const active = (ACTIVE_DELIVERY_STATUSES as readonly string[]).includes(d?.deliveryStatus);
  // Legacy docs may carry the carrier booking ONLY in a provider alias
  // (borzoOrderId/shadowfaxOrderId) with no dispatchOrderId - the shape the
  // in-house assignment lane already treats as real. Ignoring it let a
  // /dispatch/book claim book a SECOND carrier on top of a live booking.
  const hasProviderOrder = !!(
    d?.dispatchOrderId ||
    d?.porterOrderId ||
    d?.borzoOrderId ||
    d?.shadowfaxOrderId
  );
  return active && hasProviderOrder;
}

/**
 * Persisted marker of a branch-terminal (in-house) rider assignment. Mirrors
 * `porter.service.manualBranchDispatch` — kept as a local constant because
 * importing the porter service here would invert the adapter dependency.
 */
const IN_HOUSE_DISPATCH_TYPE = "manual_branch_terminal";

/**
 * True while an in-house rider owns the order. No provider claim may be taken
 * on such an order: a paid carrier on top of a live manual assignment is two
 * riders for one delivery.
 */
function isInHouseAssignmentActive(d: any): boolean {
  return (
    d?.dispatchType === IN_HOUSE_DISPATCH_TYPE &&
    (ACTIVE_DELIVERY_STATUSES as readonly string[]).includes(d?.deliveryStatus || "")
  );
}

export function terminalDeliveryStatus(d: any): string | null {
  // Datastore shapes differ by writer: canonical object, code-only object, or
  // bare string status (see commitBookingWrite / dispatch.webhooks). Parse all
  // three before the claim, or a code-only CANCELLED order sails through the
  // claim and gets a courier booked onto it.
  const statusRaw = d?.status;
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
  const ds = d?.deliveryStatus;
  if (ds === "delivered" || ds === "cancelled") return ds;
  // Canonical status object can be terminal before deliveryStatus catches up.
  // `kind === "completed"` is included because a finished order sometimes
  // leaves the sidecar at "confirmed"/"ready" while the canonical object is
  // already closed — claiming or pasting on top of it would resurrect it.
  if (statusRaw?.terminal === true || kind === "completed" || kind === "failed") {
    return "completed";
  }
  if (["DELIVERED", "COMPLETED", "PICKED_UP", "REFUNDED", "FAILED"].includes(statusCode)) {
    return "completed";
  }
  return null;
}

/**
 * True when the order was CANCELLED, whichever side of the document says so.
 *
 * The kitchen cancel path (`bumpOrderStatus`) writes the canonical
 * `status: { code: "CANCELLED", kind: "cancelled", terminal: true }` and leaves
 * `deliveryStatus` at its dispatch value, so `terminalDeliveryStatus` reports it
 * as the generic "completed". Distinguishing the two matters for the P1-E
 * cleanup lane: a cancelled order may still have a rider to call off, a
 * delivered one may not.
 */
function isCancelledOrder(d: any): boolean {
  return terminalDeliveryStatus(d) === "cancelled";
}

function inHouseAssignmentError(): Error {
  const err: any = new Error(
    "This order is already assigned to an in-house rider — cancel that assignment before booking a carrier."
  );
  err.statusCode = 409;
  err.code = "DISPATCH_EXISTS";
  return err;
}

/** Bounded audit history of torn-down bookings (newest last). */
const RELEASED_BINDING_HISTORY_LIMIT = 5;

type ReleasedBindingReason = "staff_cancelled" | "carrier_cancelled" | "dispatch_failed";

/**
 * Teardown cause recorded for the binding being retired. The order's own
 * `rebookTrigger` is the only provenance the router has at teardown time, so
 * it is preserved (never invented): carrier cancel stays carrier cancel, a
 * staff cancel stays a staff cancel, everything else is a dispatch failure.
 */
function releasedReasonFor(order: any): ReleasedBindingReason {
  if (order?.rebookTrigger === "carrier_cancelled") return "carrier_cancelled";
  if (order?.rebookTrigger === "staff_cancelled") return "staff_cancelled";
  return "dispatch_failed";
}

/**
 * Retires the order's ACTIVE dispatch binding as part of a teardown write.
 *
 * Why a released ledger instead of just deleting the fields: a staff cancel is
 * a LOCAL release — Borzo/Shadowfax expose no documented cancel API, so the
 * remote booking may still be live and a later `DELIVERED` may be a real
 * fulfilment. Reconciliation (and Porter-era history) therefore needs the
 * binding kept, not lost. The active `dispatchProvider`/`dispatchOrderId` (and
 * the per-provider aliases) stop presenting the dead booking as the order's
 * owner, and the values move into `dispatchReleasedBindings` (bounded, plain
 * values — Firestore rejects server-timestamp sentinels inside arrays, so
 * `releasedAt` is local-clock ms like `dispatchClaimedAt`).
 *
 * Returns `{}` when there is nothing to release, so callers can spread it into
 * any teardown write unconditionally.
 */
function buildReleasedBindingWrite(
  order: any,
  reason: ReleasedBindingReason,
  actor?: string
): Record<string, any> {
  const provider =
    typeof order?.dispatchProvider === "string" && order.dispatchProvider
      ? order.dispatchProvider
      : order?.porterOrderId
      ? "porter"
      : order?.borzoOrderId
      ? "borzo"
      : order?.shadowfaxOrderId
      ? "shadowfax"
      : null;
  // Legacy rows can carry the booking only in an alias; teardown must retire
  // that binding too (an unreleased alias keeps being read as ownership).
  const providerOrderId =
    order?.dispatchOrderId ??
    order?.porterOrderId ??
    order?.borzoOrderId ??
    order?.shadowfaxOrderId ??
    null;
  if (!provider && !providerOrderId) return {};
  const history = Array.isArray(order?.dispatchReleasedBindings)
    ? order.dispatchReleasedBindings
    : [];
  const entry = {
    provider,
    providerOrderId: providerOrderId != null ? String(providerOrderId) : null,
    reason,
    releasedBy: actor || null,
    releasedAt: Date.now(),
  };
  // Re-release of the SAME booking (e.g. a retried teardown) must not consume
  // history slots: with only three providers, duplicate entries would otherwise
  // evict a distinct released provider and silently let the auto-rebook walk
  // book the carrier that already cancelled.
  const bindingKey = (e: any) =>
    `${e?.provider ?? ""}|${e?.providerOrderId == null ? "" : String(e.providerOrderId)}`;
  const entryKey = bindingKey(entry);
  const retained = history.filter((e: any) => bindingKey(e) !== entryKey);
  return {
    dispatchReleasedBindings: [...retained, entry].slice(-RELEASED_BINDING_HISTORY_LIMIT),
    // The dead booking must no longer own the order (the webhook ownership
    // proof reads exactly these fields).
    dispatchProvider: null,
    dispatchOrderId: null,
    porterOrderId: null,
    borzoOrderId: null,
    shadowfaxOrderId: null,
  };
}

function isFreshGenericPending(d: any): boolean {
  return (
    d?.dispatchStatus === "dispatch_pending" &&
    Date.now() - claimFreshMs(d?.dispatchClaimedAt) < DISPATCH_CLAIM_TTL_MS
  );
}

/** Porter's own claim (direct /porter/book taps) also blocks our book. */
function isFreshPorterPending(d: any): boolean {
  return (
    d?.porterDispatchStatus === "dispatch_pending" &&
    Date.now() - claimFreshMs(d?.porterDispatchClaimedAt) < DISPATCH_CLAIM_TTL_MS
  );
}

/**
 * F10 (crash-lane guard, stress sweep 2026-10-24). An EXPIRED
 * `dispatchStatus: "dispatch_pending"` lease is NOT proof the provider POST
 * never happened: the process can die after the provider accepted the booking
 * and before the success write persists the rider, leaving only the claim and
 * its age. Re-claiming that order after the lease expires books a SECOND rider
 * for one delivery.
 *
 * The correlation row is the evidence: the router stamps
 * `dispatch_correlation_map/{token}.provider` immediately BEFORE every
 * provider `book()` POST. A provider stamped there means at least one
 * create-order may exist remotely, so the claim must be parked for
 * reconciliation instead of retried. No provider stamp = the crash happened
 * before any POST, and the ordinary expired-lease re-claim stays safe.
 */
async function staleClaimMayHoldRemoteBooking(
  d: any,
  read: (ref: any) => Promise<any>
): Promise<boolean> {
  if (d?.dispatchStatus !== "dispatch_pending") return false;
  const pending = d?.dispatchPendingCorrelation;
  if (pending && typeof pending.provider === "string" && pending.provider) return true;
  const token = pending?.token;
  if (typeof token !== "string" || !isSafeDocId(token)) return false;
  try {
    const snap = await read(db.collection("dispatch_correlation_map").doc(token));
    // A shim that cannot prove the row exists must not manufacture evidence.
    if (snap?.exists === false) return false;
    const data = snap?.data?.();
    return !!(data && typeof data.provider === "string" && data.provider);
  } catch {
    // Fail closed toward reconciliation: if the evidence row cannot be read we
    // cannot prove the POST never happened, and booking again may double-book.
    return true;
  }
}

const STALE_CLAIM_EXPLANATION =
  "A dispatch attempt for this order started but never completed (the process stopped before the provider result was saved). A remote rider may already be booked — reconcile the provider booking before booking another carrier.";

function staleClaimParkWrite(): Record<string, any> {
  return {
    dispatchStatus: "needs_reconciliation",
    dispatchClaimedAt: null,
    dispatchError: STALE_CLAIM_EXPLANATION,
    // An ambiguous remote booking is never auto-rebooked: the scheduled worker
    // only acts on needsRebook + carrier_cancelled/dispatch_failed, and staff
    // reconciliation is the only safe exit.
    needsRebook: false,
    rebookTrigger: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * A8-1 (preprod audit c11) — the booking-side fence.
 *
 * The customer cancel refuses a FRESH `dispatch_pending` claim, but a cancel
 * that committed a moment before the claim (or during the provider POST) must
 * still win: a live rider on a CANCELLED order is the worst outcome in this
 * module. So the success write is re-checked against a FRESH snapshot inside a
 * transaction, and a terminal (cancelled) order is NOT resurrected.
 *
 * Returns `{ committed: true }` after writing, or `{ cancelled: true }` when
 * the booking must be voided, or `{ closed: true, cancelled: false }` when the
 * order finished (delivered) during the POST. Firestore shims without
 * transactions (tests) get the identical rules on one re-read.
 */
async function commitBookingWrite(
  orderDoc: any,
  write: Record<string, any>
): Promise<{ committed: boolean; cancelled: boolean; closed: boolean }> {
  const decide = (fresh: any): { cancelled: boolean; closed: boolean } => {
    // A cancellation may land with `status.code/kind` but no terminal
    // deliveryStatus yet. Treat it as cancelled here too — otherwise the
    // success write resurrects a CANCELLED order and erases the
    // unproven-remote-cancel record.
    if (isCancelledOrder(fresh)) return { cancelled: true, closed: true };
    const kind = String(fresh?.status?.kind || "").toLowerCase();
    const code = String(fresh?.status?.code || "").toUpperCase();
    const finished =
      ["completed", "cancelled", "failed"].includes(kind) ||
      ["COMPLETED", "DELIVERED", "CANCELLED", "CANCELED", "PICKED_UP"].includes(code);
    if (finished) return { cancelled: false, closed: true };
    const terminal = terminalDeliveryStatus(fresh);
    if (terminal !== null) return { cancelled: false, closed: true };
    return { cancelled: false, closed: false };
  };
  const buildWrite = (fresh: any): Record<string, any> => {
    const isRebookOverPrior =
      fresh?.needsRebook === true || fresh?.deliveryStatus === "rider_cancelled";
    const priorReleased = isRebookOverPrior
      ? buildReleasedBindingWrite(fresh, releasedReasonFor(fresh), write.dispatchedBy)
      : {};
    const lastReleased = Array.isArray(priorReleased.dispatchReleasedBindings)
      ? priorReleased.dispatchReleasedBindings[priorReleased.dispatchReleasedBindings.length - 1]
      : null;
    const appendReleased =
      lastReleased &&
      (lastReleased.provider !== write.dispatchProvider ||
        String(lastReleased.providerOrderId ?? "") !== String(write.dispatchOrderId ?? ""))
        ? { dispatchReleasedBindings: priorReleased.dispatchReleasedBindings }
        : {};
    return {
      ...write,
      ...appendReleased,
      ...(String(fresh?.status?.code || "").toUpperCase() === "RIDER_CANCELLED"
        ? {
            status: {
              code: "READY_FOR_PICKUP",
              label: "Ready for pickup",
              kind: "in_progress",
              terminal: false,
            },
          }
        : {}),
    };
  };
  if (db && typeof (db as any).runTransaction === "function") {
    const outcome: any = await (db as any).runTransaction(async (tx: any) => {
      const freshSnap = await tx.get(orderDoc.ref);
      const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
      // A deleted order must not receive a binding either — treat it as void.
      if (!fresh) return { cancelled: true, closed: true, missing: true as const };
      const state = decide(fresh);
      if (state.closed) return state;
      tx.set(orderDoc.ref, buildWrite(fresh), { merge: true });
      return { committed: true, cancelled: false, closed: false };
    });
    if (outcome?.committed === true) return { committed: true, cancelled: false, closed: false };
    return { committed: false, cancelled: outcome?.cancelled === true, closed: true };
  }
  const freshSnap = await orderDoc.ref.get();
  const fresh = freshSnap?.exists ? freshSnap.data() : undefined;
  if (!fresh) return { committed: false, cancelled: true, closed: true };
  const state = decide(fresh);
  if (state.closed) return { committed: false, ...state };
  await orderDoc.ref.set(buildWrite(fresh), { merge: true });
  return { committed: true, cancelled: false, closed: false };
}

/**
 * The booked-but-voided outcome (A8-1): the provider accepted a real booking
 * for an order that was cancelled while the POST was in flight. Nothing local
 * is bound (no `deliveryStatus`, no provider fields, no rebook arming), the
 * remote booking is cancelled through the SAME durable record every other
 * cancellation uses, and staff are ALERTED through the real notification
 * channel — a cancelled order with a live rider is a phone call, not a field.
 *
 * Never throws: the caller turns this into a typed 409.
 */
async function voidBookingOnCancelledOrder(params: {
  orderId: string;
  branchId?: string | null;
  provider: ProviderId;
  providerOrderId: string;
  staffName?: string;
}): Promise<void> {
  const { orderId, provider, providerOrderId } = params;
  try {
    const { recordAndAttemptProviderCancel } = await import("./shadowfax.reconcile");
    await recordAndAttemptProviderCancel({
      orderId,
      provider,
      providerOrderId: String(providerOrderId),
      reason: "order_cancelled",
      requestedBy: `dispatch:${params.staffName || "unattributed"}`,
    });
  } catch (err: any) {
    // The record is the durable trail; a unexpected fault here must not mask
    // the cancel or turn into a fake success.
    console.error(
      `[Dispatch] voided booking could not be recorded for order ${orderId}:`,
      err?.message || err
    );
  }

  const message =
    `Order ${orderId} was cancelled while the ${provider} booking was in flight. ` +
    `Booking ${String(providerOrderId).slice(0, 64)} may still have a rider on the road — ` +
    `cancel it with the provider now; no replacement rider was booked.`;
  try {
    await captureErrorSnapshot({
      source: "dispatch",
      severity: "high",
      message,
      orderId,
      branchId: params.branchId || undefined,
      context: { provider, providerOrderId: String(providerOrderId).slice(0, 64), reason: "cancel_during_booking" },
    });
  } catch {
    // Alert best-effort: the cancel record above is the durable trail.
  }

  // The staff alert is DELIVERED by `recordAndAttemptProviderCancel` above:
  // that path owns the per-booking dedupe and records `alerted`. Pushing a
  // second copy from here would ring the branch twice for one event.
}

function bookingVoidedError(orderId: string, provider: ProviderId, providerOrderId: string): Error {
  const err: any = new Error(
    `This order was cancelled while the ${provider} booking was in flight. The booking ` +
      `(${String(providerOrderId).slice(0, 12)}) was not attached to the order and staff have been ` +
      `alerted to cancel it with the provider.`
  );
  err.statusCode = 409;
  err.code = "DISPATCH_VOIDED_ORDER_CANCELLED";
  return err;
}

/**
 * The booking landed on an order that closed (delivered/completed) during the
 * POST. Nothing is bound, and this is NOT reported as a successful dispatch.
 */
function bookingClosedError(orderId: string, provider: ProviderId, providerOrderId: string): Error {
  const err: any = new Error(
    `This order closed while the ${provider} booking was in flight. The booking ` +
      `(${String(providerOrderId).slice(0, 12)}) was not attached to the order - reconcile it ` +
      `with the provider.`
  );
  err.statusCode = 409;
  err.code = "DISPATCH_ORDER_CLOSED_DURING_BOOKING";
  return err;
}

function storedDispatchSummary(d: any): any {
  return {
    provider: (d?.dispatchProvider as ProviderId) || (d?.porterOrderId ? "porter" : null),
    providerOrderId: d?.dispatchOrderId || d?.porterOrderId || null,
    porterOrderId: d?.porterOrderId || null,
    riderName: d?.riderName || null,
    riderPhone: d?.riderPhone || null,
    riderVehicleNumber: d?.riderVehicleNumber || null,
    trackingUrl: d?.riderTrackingUrl || null,
    status: "dispatched",
    dispatchSource: d?.dispatchSource || null,
    geoSource: d?.dispatchGeoSource || null,
    reused: true as const,
  };
}

/**
 * Per-order claim across ALL providers: stored summary for idempotent replay,
 * 202 on a fresh competing claim (generic OR porter's own), otherwise claim
 * dispatch_pending and return null (caller proceeds). Transaction-then-work
 * when available; read-check + direct claim on test shims without it.
 */
async function claimDispatch(orderDoc: any, order: any): Promise<any | null> {
  const busyCheck = (d: any) => isFreshGenericPending(d) || isFreshPorterPending(d);

  if (db && typeof (db as any).runTransaction === "function") {
    const outcome: any = await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(orderDoc.ref);
      const d = (fresh.exists ? fresh.data() : undefined) as any;
      // Deleted between the caller's pre-read and the claim: 404 before any
      // provider side effect (a booking against a gone doc is unreconcilable).
      if (!d) return { missing: true as const };
      // Re-checked INSIDE the claim: the caller's pre-read can be stale, and a
      // terminal flip or an in-house assignment landing in between must win.
      const terminal = terminalDeliveryStatus(d);
      if (terminal) return { terminal };
      // Payment re-checked on the FRESH snapshot: the caller's pre-read gate
      // can be stale by claim time (refund/unsettle landing in between), and
      // no provider POST may leave for food nobody has paid for.
      const unpaidError = paymentGateErrorFor(d);
      if (unpaidError) return { unpaid: true as const, unpaidError };
      // P1-D: a local release whose REMOTE cancellation is unproven still owns
      // the order. Booking any replacement here is the two-riders-one-order
      // defect, so this is checked before every other claim decision.
      const unconfirmedCancel = pendingCancelBlocking(d);
      if (unconfirmedCancel) return { unconfirmedCancel };
      if (isInHouseAssignmentActive(d)) return { inHouse: true as const };
      if (isActiveDispatch(d)) return { reuse: true, data: d };
      if (
        isNeedsReconciliation(d) ||
        (d.dispatchStatus !== "dispatch_pending" && hasPendingCorrelation(d))
      ) {
        return { needsReconciliation: true as const };
      }
      if (busyCheck(d)) return { busy: true };
      // F10: only an EXPIRED pending lease reaches here. If a provider POST was
      // already started, park instead of re-claiming (double-rider guard).
      if (await staleClaimMayHoldRemoteBooking(d, (ref) => tx.get(ref))) {
        tx.set(orderDoc.ref, staleClaimParkWrite(), { merge: true });
        return { staleAmbiguous: true as const };
      }

      // Allocate generation and mint durable correlation token on fresh snapshot BEFORE POST
      const currentGen = (typeof d.dispatchGeneration === "number" ? d.dispatchGeneration : 0) + 1;
      const correlationToken = mintDispatchCorrelationToken(orderDoc.id, currentGen);

      const claimWrite = {
        dispatchStatus: "dispatch_pending",
        dispatchClaimedAt: Date.now(),
        dispatchGeneration: currentGen,
        dispatchPendingCorrelation: {
          token: correlationToken,
          generation: currentGen,
          orderId: orderDoc.id,
          branchId: d.branchId || null,
          claimedAt: Date.now(),
          provider: null,
        },
      };

      tx.set(orderDoc.ref, claimWrite, { merge: true });
      tx.set(
        db.collection("dispatch_correlation_map").doc(correlationToken),
        {
          orderId: orderDoc.id,
          generation: currentGen,
          branchId: d.branchId || null,
          claimedAt: Date.now(),
          status: "pending",
        },
        { merge: true }
      );
      return { claimed: true, generation: currentGen, correlationToken };
    });
    if (outcome?.missing) throw orderMissingError(orderDoc.id);
    if (outcome?.terminal) throw terminalError(outcome.terminal);
    if (outcome?.unpaid) throw outcome.unpaidError;
    if (outcome?.unconfirmedCancel) throw dispatchCancelUnconfirmedError(outcome.unconfirmedCancel);
    if (outcome?.inHouse) throw inHouseAssignmentError();
    if (outcome?.reuse) return storedDispatchSummary(outcome.data);
    if (outcome?.needsReconciliation) throw dispatchReconciliationRequiredError();
    if (outcome?.busy) throw dispatchInProgressError();
    if (outcome?.staleAmbiguous) throw dispatchReconciliationRequiredError();
    return outcome;
  }

  // Fallback for Firestore shims without transactions (tests): same rules.
  // Re-read fresh when the ref allows it (the passed snapshot is the caller's
  // possibly-stale pre-read) and evaluate every guard against `claimOrder`.
  let claimOrder = order;
  try {
    const freshSnap = await orderDoc.ref.get();
    if (freshSnap?.exists) claimOrder = freshSnap.data();
  } catch {
    claimOrder = order;
  }
  const terminal = terminalDeliveryStatus(claimOrder);
  if (terminal) throw terminalError(terminal);
  const unpaidError = paymentGateErrorFor(claimOrder);
  if (unpaidError) throw unpaidError;
  const unconfirmedCancel = pendingCancelBlocking(claimOrder);
  if (unconfirmedCancel) throw dispatchCancelUnconfirmedError(unconfirmedCancel);
  if (isInHouseAssignmentActive(claimOrder)) throw inHouseAssignmentError();
  if (isActiveDispatch(claimOrder)) return storedDispatchSummary(claimOrder);
  if (
    isNeedsReconciliation(claimOrder) ||
    (claimOrder.dispatchStatus !== "dispatch_pending" && hasPendingCorrelation(claimOrder))
  ) {
    throw dispatchReconciliationRequiredError();
  }
  if (busyCheck(claimOrder)) throw dispatchInProgressError();
  // F10 parity for the no-transaction shim: same expired-lease evidence rule.
  if (await staleClaimMayHoldRemoteBooking(claimOrder, (ref) => ref.get())) {
    await orderDoc.ref.set(staleClaimParkWrite(), { merge: true });
    throw dispatchReconciliationRequiredError();
  }

  const currentGen =
    (typeof claimOrder.dispatchGeneration === "number" ? claimOrder.dispatchGeneration : 0) + 1;
  const correlationToken = mintDispatchCorrelationToken(orderDoc.id, currentGen);

  const claimWrite = {
    dispatchStatus: "dispatch_pending",
    dispatchClaimedAt: Date.now(),
    dispatchGeneration: currentGen,
    dispatchPendingCorrelation: {
      token: correlationToken,
      generation: currentGen,
      orderId: orderDoc.id,
      branchId: claimOrder.branchId || null,
      claimedAt: Date.now(),
      provider: null,
    },
  };
  await orderDoc.ref.set(claimWrite, { merge: true });
  await db.collection("dispatch_correlation_map").doc(correlationToken).set(
    {
      orderId: orderDoc.id,
      generation: currentGen,
      branchId: claimOrder.branchId || null,
      claimedAt: Date.now(),
      status: "pending",
    },
    { merge: true }
  );
  return { claimed: true, generation: currentGen, correlationToken };
}

async function releaseClaimIdle(
  orderDoc: any,
  extra: Record<string, any> = {},
  options?: { expectedGeneration?: number; extraBuilder?: (fresh: any) => Record<string, any> }
): Promise<boolean> {
  const buildIdleWrite = (fresh?: any): Record<string, any> => ({
    dispatchStatus: null,
    dispatchClaimedAt: null,
    // The claim never reached a provider POST: clear its correlation
    // marker so a later paste/book lane is not fenced as ambiguous.
    dispatchPendingCorrelation: null,
    updatedAt: FieldValue.serverTimestamp(),
    ...extra,
    ...(options?.extraBuilder ? options.extraBuilder(fresh || {}) : {}),
  });
  try {
    if (
      typeof options?.expectedGeneration === "number" &&
      db &&
      typeof (db as any).runTransaction === "function"
    ) {
      return await (db as any).runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(orderDoc.ref);
        if (!freshSnap?.exists) return false;
        const fresh = freshSnap.data() || {};
        if (fresh.dispatchGeneration !== options.expectedGeneration) {
          console.warn(
            `[Dispatch] skipping stale idle claim release for order ${orderDoc.id} (expected gen ${options.expectedGeneration}, found ${fresh.dispatchGeneration})`
          );
          return false;
        }
        tx.set(orderDoc.ref, buildIdleWrite(fresh), { merge: true });
        return true;
      });
    }
    const freshSnap = options?.extraBuilder ? await orderDoc.ref.get() : null;
    const fresh = freshSnap?.exists ? freshSnap.data() || {} : (orderDoc.data?.() || {});
    await orderDoc.ref.set(buildIdleWrite(fresh), { merge: true });
    return true;
  } catch {
    // Best-effort: the caller surfaces the outcome either way.
    return false;
  }
}

async function releaseClaimFailed(
  orderDoc: any,
  message: string,
  attempts: DispatchAttemptRecord[],
  quoteSnapshot?: any,
  options?: { needsRebook?: boolean; expectedGeneration?: number }
): Promise<boolean> {
  const allowAutoRebook = options?.needsRebook !== false;
  const buildFailedWrite = (fresh: any): Record<string, any> => {
    // A failed booking/rebook tears down whatever binding the order still
    // presents (the previous carrier-cancelled/staff-cancelled booking). It is
    // released into history in the SAME write — the order must stop claiming it.
    const releaseReason = releasedReasonFor(fresh);
    return {
      dispatchStatus: "dispatch_failed",
      dispatchClaimedAt: null,
      // A known (non-ambiguous) failure never left a live remote booking:
      // clear the correlation marker so replacement lanes stay usable.
      dispatchPendingCorrelation: null,
      dispatchError: message,
      dispatchAttempts: attempts,
      ...(quoteSnapshot ? { dispatchQuote: quoteSnapshot } : {}),
      // Enables the /dispatch/rebook guard without flipping deliveryStatus.
      needsRebook: allowAutoRebook,
      // Auto-rebook trigger (mission §3): the scheduled worker retries a
      // failed dispatch up to AUTO_REBOOK_MAX_ATTEMPTS times. A carrier
      // cancel keeps its own trigger — releaseClaimFailed must not erase it.
      // Non-retryable account/funding blocks (e.g. insufficient_balance)
      // clear needsRebook + rebookTrigger so the worker stops hammering an
      // empty wallet.
      ...(!allowAutoRebook
        ? { rebookTrigger: null }
        : fresh.rebookTrigger === "carrier_cancelled"
          ? {}
          : { rebookTrigger: "dispatch_failed" }),
      ...buildReleasedBindingWrite(fresh, releaseReason),
      updatedAt: FieldValue.serverTimestamp(),
    };
  };
  let committed = false;
  try {
    if (
      typeof options?.expectedGeneration === "number" &&
      db &&
      typeof (db as any).runTransaction === "function"
    ) {
      committed = await (db as any).runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(orderDoc.ref);
        if (!freshSnap?.exists) return false;
        const fresh = freshSnap.data() || {};
        if (fresh.dispatchGeneration !== options.expectedGeneration) {
          console.warn(
            `[Dispatch] skipping stale failed claim release for order ${orderDoc.id} (expected gen ${options.expectedGeneration}, found ${fresh.dispatchGeneration})`
          );
          return false;
        }
        tx.set(orderDoc.ref, buildFailedWrite(fresh), { merge: true });
        return true;
      });
    } else {
      const preOrder = (orderDoc.data?.() || {}) as any;
      await orderDoc.ref.set(buildFailedWrite(preOrder), { merge: true });
      committed = true;
    }
  } catch (err: any) {
    // Best-effort: snapshot below is the durable trail. Log loudly because a
    // failed release write leaves the dead binding owning the order until the
    // next teardown — late callbacks would pass the webhook ownership proof.
    console.warn(
      `[Dispatch] teardown release write failed for order ${orderDoc.id}:`,
      err?.message || err
    );
  }
  try {
    await captureErrorSnapshot({
      source: "dispatch",
      severity: "high",
      message: `Dispatch failed for order ${orderDoc.id}: ${message} (${attempts.length} attempt(s))`,
      orderId: orderDoc.id,
    });
  } catch {
    // Snapshot best-effort.
  }
  return committed;
}

// ---------------------------------------------------------------------------
// Quote fan-out (DR2/DR5)
// ---------------------------------------------------------------------------

async function quoteWithTimeout(
  adapter: ProviderAdapter,
  ctx: DispatchQuoteContext
): Promise<ProviderQuoteOutcome> {
  const timeoutMs = config.dispatch.quoteTimeoutMs;
  let timer: any;
  try {
    const result = await Promise.race([
      adapter.quote(ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ProviderDispatchError(
                adapter.provider,
                "transient",
                `${adapter.provider} quote timed out after ${timeoutMs}ms`
              )
            ),
          timeoutMs
        );
      }),
    ]);
    return result;
  } catch (err: any) {
    if (isProviderDispatchError(err)) {
      return {
        provider: adapter.provider,
        outcome: failureOutcome(err.kind),
        error: err.message,
        ...((err as any).nonRetryableAccountFailure === true
          ? { nonRetryableAccountFailure: true }
          : {}),
      };
    }
    return {
      provider: adapter.provider,
      outcome: "transient_failure",
      error: err?.message || `${adapter.provider} quote failed`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parallel fan-out over every eligible provider (DR5). Never throws for a
 * single provider: each result is ok / not_serviced / transient_failure (DR3),
 * ordered by provider priority for stable UI rendering.
 */
/**
 * An eligibility probe that THROWS is an ineligible provider, never a fatal
 * error. `dispatchBook` has already taken the per-order claim by the time this
 * runs, so an unguarded throw here rejected the fan-out before any release path
 * and left the order `dispatch_pending` for the full 10-minute lease: every
 * staff retry answered "dispatch already in progress" and the only exit was the
 * stale-claim sweep parking a healthy order for reconciliation.
 */
function eligibleAdapters(): ProviderAdapter[] {
  const eligible: ProviderAdapter[] = [];
  for (const adapter of ADAPTERS) {
    try {
      if (adapter.isEligible() === true) eligible.push(adapter);
    } catch (err: any) {
      console.warn(
        `[Dispatch] ${adapter.provider} eligibility check threw - treating it as ineligible:`,
        err?.message || err
      );
    }
  }
  return eligible;
}

async function runQuoteFanOut(
  ctx: DispatchQuoteContext
): Promise<{ outcomes: ProviderQuoteOutcome[]; ranked: ProviderQuoteOk[] }> {
  const eligible = eligibleAdapters();
  // DR5 names Promise.allSettled: quoteWithTimeout cannot reject today, but the
  // fan-out's safety must not hang off that invariant holding forever.
  const settled = await Promise.allSettled(eligible.map((a) => quoteWithTimeout(a, ctx)));
  const outcomes: ProviderQuoteOutcome[] = settled.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    const provider = eligible[index].provider;
    const reason: unknown = result.reason;
    return {
      provider,
      outcome: "transient_failure",
      error:
        reason instanceof Error && reason.message
          ? reason.message
          : `${provider} quote failed`,
    };
  });
  const ranked = outcomes
    .filter((o): o is ProviderQuoteOk => o.outcome === "ok")
    .sort((a, b) => a.fare - b.fare || PROVIDER_PRIORITY[a.provider] - PROVIDER_PRIORITY[b.provider]);
  return { outcomes, ranked };
}

// ---------------------------------------------------------------------------
// Order-level preconditions (mirror bookPorterRider, fail-closed GPS)
// ---------------------------------------------------------------------------

function assertOrderDispatchable(order: any): void {
  // P1-F: the customer phone is resolved by `resolveDropContact` (order →
  // address → VERIFIED Firebase Auth profile) before this runs, and is written
  // onto the order when the order carried none. A missing phone is therefore a
  // typed 422 from the resolver, never this generic 500.
  const orderType = order.orderType || order.fulfillment || "delivery";
  const drop = order.deliveryAddress || order.address;
  if (orderType === "delivery" && !(drop?.street || drop?.full || (drop?.lat && drop?.lng))) {
    throw new Error("Delivery address is incomplete — add street or map pin, then retry dispatch.");
  }
  // Fail-closed GPS for EVERY dispatch (H-R19): dispatch quote/book never
  // invents a drop pin — a textual address without coordinates is refused
  // (422, retryable), never routed to fallback defaults.
  if (!(drop?.lat && drop?.lng)) throw dropGpsMissingError();
  // Fail-closed PICKUP GPS (H-R19 parity): a courier booked against a
  // fabricated pickup would be sent to the wrong store — the same class of
  // fake as a fabricated drop pin. Resolved separately (canonical branch
  // document only) by resolvePickupCoordinates, still pre-claim; a miss
  // throws DISPATCH_PICKUP_GPS_MISSING (422, retryable).
}

function assertDispatchNotLocked(order: any): void {
  // Canonical proof, not just the deliveryStatus sidecar: `status.terminal` /
  // `status.kind === "completed"` locks dispatch even when deliveryStatus
  // still reads confirmed/ready. Shared by the paste lane and the book path.
  const terminal = terminalDeliveryStatus(order);
  if (terminal) throw terminalError(terminal);
}

/**
 * Builds the quote context from REAL coordinates only: pickup is resolved
 * pre-claim from the canonical branch document (see resolvePickupCoordinates)
 * and the drop was validated in assertOrderDispatchable. No default city pin,
 * no null island: a miss never reaches here (422 upstream).
 */
function buildQuoteContext(
  order: any,
  params: Partial<DispatchQuoteParams> & { staffName?: string; caller?: StaffCaller },
  pickup: PickupCoordinates,
  dropContact?: ResolvedDropContact | null,
  pickupContact?: ResolvedPickupContact | null
): { ctx: DispatchQuoteContext; geoSource: "live_gps" } {
  const contact = dropContact ?? null;
  const pickupPhone = pickupContact?.phone;
  // The adapters read the pickup contact off `ctx.order` (`providers/shared.
  // pickupContact`). The canonical branch number is layered OVER the order
  // snapshot so a stale/cached client `store.phone` can never win, and so
  // adapters that re-derive the contact mid-walk (Shadowfax/Borzo) send the
  // SAME real number this dispatch was validated against.
  const ctxOrder =
    pickupPhone || pickupContact?.name
      ? {
          ...order,
          store: {
            ...(order?.store && typeof order.store === "object" ? order.store : {}),
            ...(pickupPhone ? { phone: pickupPhone } : {}),
            name:
              order?.store?.name ||
              pickupContact?.name ||
              order?.branchName ||
              "Burgonomics Branch",
          },
        }
      : order;
  return {
    ctx: {
      pickup: { lat: pickup.lat, lng: pickup.lng },
      drop: {
        lat: order.deliveryAddress?.lat ?? order.address?.lat,
        lng: order.deliveryAddress?.lng ?? order.address?.lng,
      },
      // P1-F: the resolved contact wins. `params.*` is only ever a staff-side
      // hint; the persisted order value and the verified profile are stronger.
      customerName: contact?.name || order.customerName || params.customerName,
      customerPhone: contact?.phone || order.customerPhone || params.customerPhone,
      orderId: params.orderId,
      order: ctxOrder,
      staffName: params.staffName,
      caller: params.caller,
    },
    geoSource: "live_gps",
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface DispatchQuoteParams {
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  customerName?: string;
  customerPhone?: string;
  orderId?: string;
  branchId?: string;
  /**
   * Server-only preloaded branch document (e.g. checkoutFees already read it).
   * Deliberately absent from `dispatchQuoteSchema` so an HTTP caller can never
   * forge branch config; when absent the branch doc is read once by branchId.
   */
  branchData?: Record<string, any> | null;
}

/**
 * POST /dispatch/quote: null-island guard (fail closed 422) → radius gate
 * (DR4) → parallel fan-out (DR5) → cheapest serviceable wins (DR1). Radius
 * failure is a 200 with
 * serviceable:false (the address simply is not in zone); a fan-out with zero
 * ok providers fails closed 503 — never a static fare (DR2).
 */
export async function dispatchQuote(params: DispatchQuoteParams): Promise<any> {
  // Opt-in test-window gate (DISPATCH_REQUIRE_LIVE, round-3 N1(b)): refuse before
  // any provider traffic if a dispatch mock is active, the agreed test courier is
  // not genuinely callable, or it would be sent to a live host. Default OFF, so
  // dev and production behaviour is unchanged.
  assertDispatchReadinessIfRequired();
  // NULL-ISLAND GUARD (zero-fake, DR2): a (0,0)/out-of-range pin is not
  // "outside the delivery zone" — it is a broken map pin. Fail closed 422
  // BEFORE the radius gate so we never quote a fare computed from a point in
  // the Gulf of Guinea (or hand garbage coordinates to a live carrier API).
  if (
    !isRealCoordinatePair(params.pickupLat, params.pickupLng) ||
    !isRealCoordinatePair(params.dropLat, params.dropLng)
  ) {
    throw coordinatesInvalidError();
  }

  const branchData = await resolveQuoteBranchData(params);
  const maxRadiusKm = resolveBranchDeliveryRadiusKm(branchData);
  const gate = checkBranchDeliveryServiceability(
    params.pickupLat,
    params.pickupLng,
    params.dropLat,
    params.dropLng,
    maxRadiusKm
  );
  if (!gate.isServiced) {
    return {
      serviceable: false,
      reason: "not_serviced",
      distanceKm: gate.distanceKm,
      servicedRadiusKm: gate.servicedRadiusKm,
      message: gate.reason,
    };
  }

  const { outcomes, ranked } = await runQuoteFanOut({
    pickup: { lat: params.pickupLat, lng: params.pickupLng },
    drop: { lat: params.dropLat, lng: params.dropLng },
    customerName: params.customerName,
    customerPhone: params.customerPhone,
    orderId: params.orderId,
  });

  if (ranked.length === 0) {
    // Stage 4: the customer-facing 503 is deliberately vague ("no provider
    // services this address"), which hid a provider-side reason for a whole
    // stage. Log the real per-provider outcome, structured, server-side only.
    console.warn(
      "[Dispatch] quote failed — no serviceable provider",
      JSON.stringify({
        event: "dispatch.quote.no_serviceable_provider",
        pickup: { lat: params.pickupLat, lng: params.pickupLng },
        drop: { lat: params.dropLat, lng: params.dropLng },
        // Empty when no provider was even eligible to be asked; then the
        // absence itself is the reason.
        eligibleProviders: eligibleAdapters().map((adapter) => adapter.provider),
        outcomes: outcomes.map((outcome) =>
          outcome.outcome === "ok"
            ? { provider: outcome.provider, outcome: outcome.outcome }
            : {
                provider: outcome.provider,
                outcome: outcome.outcome,
                error: outcome.error,
              }
        ),
      })
    );
    throw noServiceableProviderError(outcomes);
  }

  const winner = ranked[0];
  return {
    serviceable: true,
    winner: winner.provider,
    providers: outcomes,
    quotedAt: Date.now(),
    // Flattened winner fields for back-compat with the Porter quote shape.
    estimatedFare: winner.fare,
    estimatedDistanceKm: winner.distanceKm,
    estimatedPickupMinutes: winner.pickupEtaMinutes,
    // TRUE when that ETA is our local estimate rather than provider data, so a
    // consumer never presents a fallback number as the courier's own ETA.
    pickupEtaEstimated: winner.etaEstimated === true,
    quoteId: winner.quoteId,
    vehicleType: "2-Wheeler (Bike Express)",
    source: winner.source,
    expiresAt: winner.expiresAt,
    validForSeconds: QUOTE_TTL_SECONDS,
  };
}

function noServiceableProviderError(outcomes: ProviderQuoteOutcome[]): Error {
  const err: any = new Error(
    "No delivery provider currently services this address — delivery unavailable. Assign an in-house rider to keep this order moving."
  );
  err.statusCode = 503;
  err.code = "NO_SERVICEABLE_PROVIDER";
  err.serviceable = false;
  err.reason = "NO_SERVICEABLE_PROVIDER";
  err.providers = outcomes;
  return err;
}

/** Launch policy: no courier collects cash for a payable delivery. */
function codNoReadyCourierError(): Error {
  const err: any = new Error(COURIER_COD_DISABLED_MESSAGE);
  err.statusCode = 409;
  err.code = "COURIER_COD_DISABLED";
  return err;
}

/** Typed, retryable 422 — one of the quote pins is null-island or garbage. */
function coordinatesInvalidError(): Error {
  const err: any = new Error(
    "Pickup or delivery coordinates are invalid — re-pin the address on the map, then retry the quote."
  );
  err.statusCode = 422;
  err.code = "DISPATCH_COORDINATES_INVALID";
  return err;
}

export interface DispatchBookParams {
  orderId: string;
  staffName?: string;
  caller?: StaffCaller;
  /** Staff-confirmed fare from the quote card — gates the DR7 delta check. */
  quotedFare?: number;
  confirmFare?: boolean;
  /**
   * Rebook/auto-rebook lanes: require a fare baseline even when the caller
   * supplies no `quotedFare`. The direct HTTP lane always supplies one
   * (validation requires it); internal rebooks used to skip DR7 entirely.
   */
  requireFareBaseline?: boolean;
  /** Optional staff override: book this provider first when it quoted ok. */
  preferredProvider?: ProviderId;
  /**
   * Auto-rebook guard (mission §3): providers the worker must NOT re-book —
   * normally the carrier that just cancelled. Applied AFTER the ranked walk
   * order is built, so an excluded provider is never reached even when it is
   * cheapest. Empty/absent = no exclusion (staff manual rebook keeps DR1).
   */
  excludeProviders?: ProviderId[];
}

/**
 * Read-only proof that the order ALREADY owns a live provider booking, so
 * `/dispatch/book` can replay it instead of booking again.
 *
 * Evaluated BEFORE any NEW-booking validation (drop contact, pickup contact,
 * pickup GPS). Those checks exist to decide whether a NEW booking may be
 * created; running them first turned a perfectly good replay into a 422
 * whenever branch metadata had since changed (P2, Sol review of 8cc5a98) —
 * staff tapping dispatch on an already-dispatched order must get the rider
 * they already have, not a data-gap error.
 *
 * Precedence mirrors `claimDispatch` exactly, so this can never hand back a
 * "reused" rider that the real claim would have refused: terminal orders,
 * live in-house assignments and unproven remote cancellations all fall
 * through to the ordinary path (which throws its own typed error). Nothing is
 * written and no provider is contacted — this is a pure read of the snapshot.
 */
function authenticBookingReuse(order: any): any | null {
  if (terminalDeliveryStatus(order)) return null;
  if (pendingCancelBlocking(order)) return null;
  if (isInHouseAssignmentActive(order)) return null;
  if (!isActiveDispatch(order)) return null;
  return storedDispatchSummary(order);
}

/**
 * POST /dispatch/book (§3): claim → fresh fan-out (DR7) → fare confirm →
 * bounded ranked walk (DR6) → Porter manual lane (DR8) → normalized persist.
 */
export async function dispatchBook(params: DispatchBookParams): Promise<any> {
  assertDispatchReadinessIfRequired();
  assertDispatchBookingReadinessIfRequired();
  const { orderId, staffName, caller } = params;
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) {
    const missing: any = new Error(`Order ${orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }
  const order = orderDoc.data()!;
  if (caller) await assertOrderBranchAccess(caller, order);

  // CUS-16: no courier may be booked for an online order with no server
  // capture marker — the courier webhooks would then advance/deliver it.
  assertOnlineOrderPaid(order);
  // F04 companion: `assertOnlineOrderPaid` only covers `payment.method ===
  // "online"`, so a counter walk-in tendered UPI (createWalkIn writes
  // `paymentMethod: "upi"`, `paymentStatus: "pending"`, no `paymentChannel`)
  // slipped through and could be booked while the KDS already refused to start
  // it. Same shape, same refusal, before any claim or provider call.
  assertWalkInTenderSettled(order);
  assertDispatchNotLocked(order);

  // Existing live booking: replay it read-only, before any new-booking
  // validation or claim. Never a new lease, never a provider call, and the
  // released/cancelled/terminal states deliberately do NOT qualify.
  const liveBooking = authenticBookingReuse(order);
  if (liveBooking) return liveBooking;

  // Launch policy (owner 2026-11-26): a PAYABLE cash delivery is never booked,
  // whatever the legacy courier flags say. This runs AFTER read-only replay
  // (historical bookings survive) and BEFORE any claim or provider call. A
  // server-verified zero due collects nothing and follows the prepaid path.
  if (isCourierCashDelivery(order)) {
    const cashDue = courierCashDuePaise(order); // throws on a missing amount
    if (cashDue !== null && cashDue > 0) throw codNoReadyCourierError();
  }

  // P1-F: resolve the drop contact BEFORE any claim or provider call. Every
  // real customer-app order arrives with an empty address contact and no
  // `customerPhone`; the verified Auth profile is the authoritative fallback.
  // A miss is a typed 422 here, not a 500 deep in the walk.
  const dropContact = await resolveDropContact(order);
  if (!dropContact) throw dropContactMissingError();
  // Persist only when the order carried no phone of its own (never overwrite a
  // value the customer or staff entered). Best-effort, post-resolution.
  await persistResolvedCustomerPhone(orderDoc.ref, order, dropContact);

  assertOrderDispatchable(order);
  // Pickup GPS resolved BEFORE the claim (a bad order never parks a lease):
  // branches/{branchId}.coordinates ONLY — the order snapshot is client-writable.
  const pickup = await resolvePickupCoordinates(order);
  if (!pickup) throw pickupGpsMissingError();
  // Pickup CONTACT resolved from the CANONICAL branch record only. A missing
  // document, unsafe branchId, read failure, or missing/invalid number is a
  // typed 422 HERE — before the claim, so a fixable data gap never parks a
  // 10-minute `dispatch_pending` lease, and before any provider call, so it can
  // never surface as a provider 502 (the live demo failure: "borzo returned an
  // unparseable branch phone"). `orders.store` is client-writable and is NOT an
  // authority here.
  const pickupContact = await resolvePickupContact(order);
  if (!pickupContact) throw pickupPhoneMissingError();

  // Per-order idempotency gate before any provider call (double-book guard).
  // The pre-check above already returned for an authentic live booking; this
  // still covers a booking that landed between that read and the claim.
  const reuse = await claimDispatch(orderDoc, order);
  if (reuse && reuse.reused) return reuse;

  const currentGen = reuse?.generation ?? 1;
  const correlationToken =
    reuse?.correlationToken ?? mintDispatchCorrelationToken(orderId, currentGen);

  const { ctx, geoSource } = buildQuoteContext(
    order,
    params,
    pickup,
    dropContact,
    pickupContact
  );

  const branchData = await loadBranchDataForRadius(order?.branchId);
  const maxRadiusKm = resolveBranchDeliveryRadiusKm(branchData);
  const gate = checkBranchDeliveryServiceability(
    ctx.pickup.lat,
    ctx.pickup.lng,
    ctx.drop.lat,
    ctx.drop.lng,
    maxRadiusKm
  );
  if (!gate.isServiced) {
    await releaseClaimIdle(orderDoc, {}, { expectedGeneration: currentGen });
    const err: any = new Error(
      gate.reason || "Delivery address is outside the branch delivery zone."
    );
    err.statusCode = 409;
    err.code = "NOT_SERVICED";
    throw err;
  }

  const { outcomes, ranked: quoted } = await runQuoteFanOut(ctx);
  let ranked = quoted;

  // No courier-cash ranking: payable cash never reaches the fan-out (guard
  // above), and a verified zero due has no cash instruction to rank for.
  if (ranked.length === 0) {
    const eligibleCount = eligibleAdapters().length;
    if (eligibleCount === 0) {
      // Nothing configured — a config problem, not an order failure: leave
      // the order clean so staff can retry once keys land.
      await releaseClaimIdle(orderDoc, {}, { expectedGeneration: currentGen });
      throw noServiceableProviderError(outcomes);
    }
    const quoteNonRetryableAccountOnly =
      outcomes.length > 0 &&
      outcomes.every((o) => o.outcome !== "ok" && o.nonRetryableAccountFailure === true);
    await releaseClaimFailed(
      orderDoc,
      "All eligible providers failed to quote",
      [],
      { winner: null, providers: outcomes, quotedAt: Date.now() },
      {
        expectedGeneration: currentGen,
        ...(quoteNonRetryableAccountOnly ? { needsRebook: false } : {}),
      }
    );
    const quoteErr = noServiceableProviderError(outcomes);
    if (quoteNonRetryableAccountOnly) (quoteErr as any).nonRetryable = true;
    throw quoteErr;
  }

  const quoteSnapshot = {
    winner: ranked[0].provider,
    providers: outcomes,
    quotedAt: Date.now(),
    expiresAt: ranked[0].expiresAt,
  };

  // Ranked walk order: preferred provider first when it quoted ok (staff
  // override), otherwise pure cheapest-wins order (DR1).
  let walk = ranked;
  if (params.preferredProvider) {
    const preferred = ranked.filter((q) => q.provider === params.preferredProvider);
    const rest = ranked.filter((q) => q.provider !== params.preferredProvider);
    walk = [...preferred, ...rest];
  }
  // Auto-rebook exclusion: the carrier that cancelled (or failed) is never
  // re-booked by the scheduled worker — otherwise the worker would just
  // re-book the same provider and cancel-loop forever.
  if (params.excludeProviders && params.excludeProviders.length > 0) {
    const excluded = new Set<string>(params.excludeProviders);
    walk = walk.filter((q) => !excluded.has(q.provider));
  }
  if (ranked.length > 0 && walk.length === 0) {
    // Retire any stale/cancelled binding into history just like releaseClaimFailed,
    // clear needsRebook so auto-rebook stops looping on zero alternate providers,
    // and keep code DISPATCH_FAILED for contract compatibility.
    await releaseClaimIdle(
      orderDoc,
      {
        dispatchStatus: "no_alternate_provider",
        needsRebook: false,
        rebookTrigger: null,
        dispatchQuote: quoteSnapshot,
      },
      {
        expectedGeneration: currentGen,
        extraBuilder: (fresh) => buildReleasedBindingWrite(fresh, releasedReasonFor(fresh)),
      }
    );
    const noAltErr: any = new Error(
      "No alternate delivery provider is available to rebook this order — assign an in-house rider or retry manually."
    );
    noAltErr.statusCode = 503;
    noAltErr.code = "DISPATCH_FAILED";
    noAltErr.nonRetryable = true;
    throw noAltErr;
  }
  const cheapest = ranked[0].provider;

  // DR7: a fare that drifted past the confirm threshold needs staff sign-off
  // before anything is committed. Measured against walk[0] — the quote the
  // walk will actually commit — never the fan-out cheapest: the staff must
  // confirm the fare of the provider that will be booked, and an excluded
  // provider must not lend its approved fare to a booking it will not serve.
  // Claim released — the confirm retry re-claims (no parked
  // dispatch_pending on an unbooked confirm step).
  // A booking may commit only against a fare staff actually saw. The HTTP
  // boundary requires a numeric `quotedFare` (validation.ts); internal callers
  // that already re-quoted and confirmed pass the number too. When a numeric
  // fare is present it is ALWAYS compared — `confirmFare: true` cannot skip
  // the drift check, it only marks that the caller already approved the retry
  // (whose quotedFare is the fresh fare, so the delta is zero).
  const hasNumericQuotedFare =
    typeof params.quotedFare === "number" &&
    Number.isFinite(params.quotedFare) &&
    params.quotedFare >= 0;
  // DR7 for internal callers: rebook/auto-rebook passed no quotedFare, so the
  // gate never ran and a booking could commit at a fare nobody saw. When the
  // caller supplies no fare, the baseline is the last quote persisted on the
  // order for the provider that will actually be booked. If the order has no
  // such quote either, force the caller through the confirm retry with the
  // fresh numeric fare — never book an unseen fare.
  const persistedQuoteFare = (provider: ProviderId): number | null => {
    const providers = Array.isArray(order?.dispatchQuote?.providers)
      ? order.dispatchQuote.providers
      : [];
    const hit = providers.find(
      (p: any) =>
        p &&
        p.provider === provider &&
        p.outcome === "ok" &&
        typeof p.fare === "number" &&
        Number.isFinite(p.fare) &&
        p.fare >= 0
    );
    return hit ? (hit.fare as number) : null;
  };
  if (walk.length > 0 && (hasNumericQuotedFare || params.requireFareBaseline === true)) {
    const commit = walk[0];
    const baselineFare = hasNumericQuotedFare
      ? (params.quotedFare as number)
      : persistedQuoteFare(commit.provider);
    if (baselineFare == null) {
      await releaseClaimIdle(
        orderDoc,
        { dispatchQuote: quoteSnapshot },
        { expectedGeneration: currentGen }
      );
      return {
        needsFareConfirm: true,
        provider: commit.provider,
        quotedFare: null,
        newFare: commit.fare,
        delta: null,
        threshold: Math.round(config.dispatch.fareConfirmDeltaInr * 100) / 100,
        confirmEndpoint: "/dispatch/book",
        message: `No previous fare is recorded for this order. Confirm the fresh quote (₹${commit.fare.toFixed(2)}) to book.`,
      };
    }
    {
      const check = fareConfirmCheck(
        baselineFare,
        commit.fare,
        config.dispatch.fareConfirmDeltaInr
      );
      if (check.needsConfirm) {
        await releaseClaimIdle(
          orderDoc,
          { dispatchQuote: quoteSnapshot },
          { expectedGeneration: currentGen }
        );
        return {
          needsFareConfirm: true,
          provider: commit.provider,
          // The baseline the check actually used: a numeric caller fare, or
          // the persisted quote fare for rebook/auto-rebook. Returning
          // `params.quotedFare` here surfaced `undefined` on /dispatch/rebook,
          // so the Partner fare-confirm card could not show the old fare.
          quotedFare: baselineFare,
          newFare: commit.fare,
          delta: Math.round(check.delta * 100) / 100,
          threshold: Math.round(check.threshold * 100) / 100,
          confirmEndpoint: "/dispatch/book",
          message: `Fare changed since the quote (₹${check.delta.toFixed(2)}). Confirm to book at the new fare.`,
        };
      }
    }
  }

  const attempts: DispatchAttemptRecord[] = [];
  let manual: any = null;
  let booked: any = null;

  for (const quote of walk) {
    // DR7 for FAILOVER: the gate above validated ONLY walk[0]. When walk[0]
    // fails and the ranked walk continues, the next provider's fare (always
    // >= walk[0]) would be booked with no staff confirmation. Re-check the
    // delta for every fallback provider before booking it.
    const failoverIndex = walk.indexOf(quote);
    if (failoverIndex > 0 && (hasNumericQuotedFare || params.requireFareBaseline === true)) {
      const failoverBaseline = hasNumericQuotedFare
        ? (params.quotedFare as number)
        : persistedQuoteFare(quote.provider);
      const failoverCheck =
        failoverBaseline == null
          ? null
          : fareConfirmCheck(
              failoverBaseline,
              quote.fare,
              config.dispatch.fareConfirmDeltaInr
            );
      if (failoverBaseline == null || failoverCheck?.needsConfirm) {
        await releaseClaimIdle(
          orderDoc,
          { dispatchQuote: quoteSnapshot },
          { expectedGeneration: currentGen }
        );
        return {
          needsFareConfirm: true,
          provider: quote.provider,
          preferredProvider: quote.provider,
          quotedFare: failoverBaseline,
          newFare: quote.fare,
          delta: failoverCheck ? Math.round(failoverCheck.delta * 100) / 100 : null,
          threshold: Math.round(config.dispatch.fareConfirmDeltaInr * 100) / 100,
          confirmEndpoint: "/dispatch/book",
          message:
            failoverBaseline == null
              ? `No previous fare is recorded for the fallback provider. Confirm the fresh quote (₹${quote.fare.toFixed(2)}) to book.`
              : `Fallback fare is higher than the confirmed quote (₹${failoverCheck!.delta.toFixed(2)}). Confirm to book at the new fare.`,
        };
      }
    }
    const adapter = ADAPTERS.find((a) => a.provider === quote.provider)!;
    try {
      // Porter adapter looks up Firestore orders/{orderId}, so keep internal orderId for Porter.
      // For Borzo and Shadowfax, pass the bounded opaque correlationToken (<= 24 chars, never truncated).
      const outboundOrderId = quote.provider === "porter" ? orderId : correlationToken;

      // Stamp the selected provider onto the pending correlation record BEFORE
      // the remote create-order POST. If the process crashes or the POST
      // outcome is ambiguous, the pending/stale-claim evidence names the
      // attempted provider instead of leaving an unstamped row.
      await orderDoc.ref.set(
        {
          dispatchPendingCorrelation: {
            token: correlationToken,
            provider: quote.provider,
            generation: currentGen,
            branchId: order.branchId || null,
            orderId,
            claimedAt: Date.now(),
          },
        },
        { merge: true }
      );
      await db.collection("dispatch_correlation_map").doc(correlationToken).set(
        { provider: quote.provider, attemptedAt: Date.now() },
        { merge: true }
      );

      const result = await adapter.book({ ...ctx, orderId: outboundOrderId, quote });
      if (result.kind === "booked") {
        booked = { ...result, quote, clientOrderId: outboundOrderId };
        attempts.push({ provider: quote.provider, outcome: "booked", at: Date.now() });
        break;
      }
      manual = { ...result, quote };
      attempts.push({ provider: quote.provider, outcome: "manual_required", at: Date.now() });
      break;
    } catch (err: any) {
      if (isProviderDispatchError(err)) {
        // DR6 (bounded failover): transient AND book-time not_serviced both
        // walk on to the next serviceable quote; the attempt is recorded.
        attempts.push({
          provider: quote.provider,
          outcome: failureOutcome(err.kind),
          error: err.message,
          at: Date.now(),
        });
        continue;
      }
      // Ambiguous booking (e.g. timeout/abort during create-order): the remote
      // courier may already have been booked. Do NOT mark needsRebook: true
      // or trigger auto-rebook (that would dispatch a second courier).
      // Park under needs_reconciliation until staff or webhook confirms status.
      if (err?.code === "PROVIDER_BOOK_AMBIGUOUS") {
        attempts.push({
          provider: quote.provider,
          outcome: "error",
          error: err.message,
          at: Date.now(),
        });
        const buildAmbiguousWrite = (fresh: any) => ({
          dispatchStatus: "needs_reconciliation",
          dispatchClaimedAt: null,
          dispatchError: err.message,
          dispatchAttempts: attempts,
          dispatchGeneration: currentGen,
          dispatchPendingCorrelation: {
            token: correlationToken,
            provider: quote.provider,
            generation: currentGen,
            branchId: fresh.branchId || order.branchId || null,
            orderId,
            createdAt: Date.now(),
          },
          needsRebook: false,
          rebookTrigger: null,
          ...(quoteSnapshot ? { dispatchQuote: quoteSnapshot } : {}),
          ...buildReleasedBindingWrite(fresh, "dispatch_failed"),
          updatedAt: FieldValue.serverTimestamp(),
        });
        let parkedAmbiguous = false;
        if (db && typeof (db as any).runTransaction === "function") {
          parkedAmbiguous = await (db as any).runTransaction(async (tx: any) => {
            const freshSnap = await tx.get(orderDoc.ref);
            if (!freshSnap?.exists) return false;
            const fresh = freshSnap.data() || {};
            if (fresh.dispatchGeneration !== currentGen) {
              console.warn(
                `[Dispatch] skipping stale PROVIDER_BOOK_AMBIGUOUS park for order ${orderId} (expected gen ${currentGen}, found ${fresh.dispatchGeneration})`
              );
              return false;
            }
            tx.set(orderDoc.ref, buildAmbiguousWrite(fresh), { merge: true });
            return true;
          });
        } else {
          await orderDoc.ref.set(buildAmbiguousWrite(order), { merge: true });
          parkedAmbiguous = true;
        }
        if (parkedAmbiguous) {
          await db.collection("dispatch_correlation_map").doc(correlationToken).set(
            {
              provider: quote.provider,
              status: "needs_reconciliation",
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
        throw err;
      }
      // Unexpected error = a bug or an order-level abort: release the claim
      // so staff can retry, then surface loudly (never half-book silently).
      const isNonRetryableLocalError = [
        "DISPATCH_CONTACT_MISSING",
        "DISPATCH_LOCALITY_MISSING",
        "DISPATCH_PROVIDER_UNCONFIGURED",
        "DISPATCH_PROVIDER_MISCONFIGURED",
      ].includes(String(err?.code || ""));
      await releaseClaimFailed(
        orderDoc,
        err?.message || "Unexpected dispatch error",
        attempts,
        quoteSnapshot,
        {
          expectedGeneration: currentGen,
          ...(isNonRetryableLocalError ? { needsRebook: false } : {}),
        }
      );
      if (isNonRetryableLocalError) err.nonRetryable = true;
      throw err;
    }
  }

  if (manual) {
    // DR8: no status flip — order stays actionable, paste form takes over.
    const buildManualWrite = (fresh: any) => ({
      dispatchStatus: "manual_pending",
      dispatchClaimedAt: null,
      // No provider accepted a booking from this walk (it landed on the
      // manual paste lane); clear the correlation marker so the paste lane's
      // reconciliation fence does not refuse the staff handover it awaits.
      dispatchPendingCorrelation: null,
      // The staff paste lane now owns this order: clear any auto-rebook
      // flag/trigger so the scheduled worker cannot race the paste flow
      // with a second (automatic) booking.
      needsRebook: false,
      rebookTrigger: null,
      // The walk landed here because the previous booking is dead; retire it
      // in the SAME write (a rebooked order must not keep presenting the old
      // carrier's booking as its owner while staff paste a new one).
      ...buildReleasedBindingWrite(fresh, releasedReasonFor(fresh), staffName || "unattributed"),
      dispatchQuote: quoteSnapshot,
      dispatchAttempts: attempts,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(orderDoc.ref);
        if (!freshSnap?.exists) return;
        const fresh = freshSnap.data() || {};
        if (fresh.dispatchGeneration !== currentGen) {
          console.warn(
            `[Dispatch] skipping stale manual_pending write for order ${orderId} (expected gen ${currentGen}, found ${fresh.dispatchGeneration})`
          );
          return;
        }
        tx.set(orderDoc.ref, buildManualWrite(fresh), { merge: true });
      });
    } else {
      await orderDoc.ref.set(buildManualWrite(order), { merge: true });
    }
    return {
      manual_action_required: true,
      provider: manual.provider,
      instructions: manual.instructions,
      pasteEndpoint: manual.pasteEndpoint,
      orderId,
      quotes: quoteSnapshot,
      attempts,
    };
  }

  if (!booked) {
    const detail = attempts
      .map((a) => `${a.provider}: ${a.outcome}${a.error ? ` (${a.error})` : ""}`)
      .join("; ");
    const nonRetryableAccountOnly =
      attempts.length > 0 &&
      attempts.every((a) =>
        /\b(?:insufficient_balance|insufficient_funds|unapproved_contract)\b/i.test(
          String(a.error || "")
        )
      );
    const fundingBlocked =
      nonRetryableAccountOnly &&
      attempts.some((a) =>
        /\b(?:insufficient_balance|insufficient_funds)\b/i.test(String(a.error || ""))
      );
    await releaseClaimFailed(
      orderDoc,
      `All providers failed — ${detail}`,
      attempts,
      quoteSnapshot,
      {
        expectedGeneration: currentGen,
        ...(nonRetryableAccountOnly ? { needsRebook: false } : {}),
      }
    );
    const fundingProvider = fundingBlocked
      ? String(attempts[0].provider || "Courier").replace(/^./, (c) => c.toUpperCase())
      : "";
    const err: any = new Error(
      fundingBlocked
        ? `${fundingProvider} wallet balance is insufficient — top up the ${fundingProvider} wallet or assign an in-house rider.`
        : "All delivery providers failed to accept this booking — retry, or assign an in-house rider."
    );
    err.statusCode = 502;
    err.code = "DISPATCH_FAILED";
    err.attempts = attempts;
    if (nonRetryableAccountOnly) err.nonRetryable = true;
    throw err;
  }

  // DR9: one normalized lifecycle regardless of which provider booked.
  const write: Record<string, any> = {
    dispatchProvider: booked.provider,
    dispatchOrderId: booked.providerOrderId,
    deliveryStatus: "dispatched",
    dispatchStatus: "dispatched",
    dispatchClaimedAt: null,
    dispatchError: null,
    dispatchGeneration: currentGen,
    dispatchPendingCorrelation: null,
    riderName: booked.riderName,
    riderPhone: booked.riderPhone,
    riderVehicleNumber: booked.riderVehicleNumber,
    riderTrackingUrl: booked.trackingUrl || null,
    riderArrivedAtStore: false,
    riderArrivedAt: null,
    riderCancellationReason: null,
    dispatchQuote: quoteSnapshot,
    dispatchAttempts: attempts,
    dispatchGeoSource: booked.geoSource || geoSource,
    dispatchSource: booked.source || "api",
    dispatchedBy: staffName || "unattributed",
    dispatchedAt: FieldValue.serverTimestamp(),
    needsRebook: false,
    // A successful book clears the auto-rebook trigger: the order is live
    // again, so the scheduled worker must stop seeing it as pending.
    rebookTrigger: null,
    autoRebookAttempts: 0,
    // A fresh live booking also clears every marker left by the PREVIOUS
    // booking. Without this, the 8-minute accept-overdue card re-arms
    // instantly and a "manual-required" cancel flag makes the KDS bump refuse
    // a carrier that is actually live.
    dispatchAcceptOverdue: false,
    dispatchAcceptOverdueAtMs: null,
    dispatchAcceptOverdueProvider: null,
    dispatchProviderCancel: null,
    dispatchCancelAlert: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
  // Provider aliases: exactly ONE is non-null per order (the active
  // dispatch). Stale ids from a previous carrier are nulled so a late
  // webhook/poller can never bind an OLD booking to the new dispatch.
  write.porterOrderId = booked.provider === "porter" ? booked.providerOrderId : null;
  write.borzoOrderId = booked.provider === "borzo" ? booked.providerOrderId : null;
  write.shadowfaxOrderId = booked.provider === "shadowfax" ? booked.providerOrderId : null;
  // The COID actually sent to the provider, recorded as a FACT. Shadowfax's
  // dispatch-ready endpoint identifies the order by this client id
  // (`PUT /api/v2/orders/{coid}/dispatch-ready/`), so the KDS ready bump must
  // never have to re-derive it. It is the id the book call sent as
  // `order_details.client_order_id`; providers that take no COID get null.
  write.dispatchClientOrderId =
    booked.provider === "shadowfax" ? String(booked.clientOrderId || correlationToken) : null;
  write.shadowfaxDispatchReady = null;

  // `order.delivery` sub-object mirror (frontend tracking contract): a
  // COMPLETE snapshot built from the pre-write order + this book result, so
  // Firestore's deep merge and the shallow-merge test shims converge on the
  // same object. `undefined` is stripped — Firestore rejects it inside a
  // write payload.
  const prevDelivery =
    order.delivery && typeof order.delivery === "object" ? order.delivery : {};
  write.delivery = definedFields({
    ...prevDelivery,
    provider: booked.provider,
    providerOrderId: String(booked.providerOrderId),
    status: booked.riderName ? "rider_assigned" : "pending",
    riderName: booked.riderName ?? null,
    riderPhone: booked.riderPhone ?? null,
    riderVehicleNumber: booked.riderVehicleNumber ?? null,
    trackingUrl: booked.trackingUrl || null,
    // New dispatch = the previous rider's GPS is stale (and would be fake
    // data for the new carrier). Cleared until a real callback lands.
    riderLocation: null,
    riderLocationAt: null,
    riderArrivedAt: null,
    riderCancellationReason: null,
    assignedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  const outcome = await commitBookingWrite(orderDoc, write);
  if (outcome.committed !== true) {
    if (outcome.cancelled === true) {
      // A8-1: the order was cancelled while this booking was in flight. Do not
      // bind the rider, and tell staff to call the remote booking off.
      await voidBookingOnCancelledOrder({
        orderId,
        branchId: order.branchId,
        provider: booked.provider,
        providerOrderId: String(booked.providerOrderId),
        staffName,
      });
      throw bookingVoidedError(orderId, booked.provider, String(booked.providerOrderId));
    }
    // Closed but NOT cancelled (e.g. delivered during the POST). The provider
    // really did book, and the order no longer accepts a binding. Void the
    // remote booking too: otherwise a paid rider stays live on a dead order
    // with no cancel record and no alert.
    await voidBookingOnCancelledOrder({
      orderId,
      branchId: order.branchId,
      provider: booked.provider,
      providerOrderId: String(booked.providerOrderId),
      staffName,
    });
    throw bookingClosedError(orderId, booked.provider, String(booked.providerOrderId));
  }

  // Server orderId mapping: bind provider order id → our orderId so the
  // webhook resolves through the map (hint stays a hint, DR10).
  try {
    if (isSafeDocId(booked.providerOrderId)) {
      await writeDispatchOrderMap(booked.provider, String(booked.providerOrderId), {
        orderId,
        provider: booked.provider,
        branchId: order.branchId || null,
        createdAt: FieldValue.serverTimestamp(),
      });
    } else {
      // F15 (stress sweep 2026-10-24): a provider id that is not a legal
      // Firestore doc id (slashes, control chars, >128 chars) used to skip the
      // map write SILENTLY — the booking succeeded, but every status callback
      // for it would park as unmatched with no trace of why. The booking is
      // real, so keep it and alert: reconciliation needs this id.
      const message =
        `[Dispatch] booking succeeded with an UNSAFE provider order id - ` +
        `dispatch_order_map was NOT written, callbacks for this booking will not resolve ` +
        `(order ${orderId}, provider ${booked.provider}, id ${JSON.stringify(
          String(booked.providerOrderId)
        ).slice(0, 160)})`;
      console.error(message);
      try {
        await captureErrorSnapshot({
          source: "dispatch",
          severity: "high",
          message,
          orderId,
          branchId: order.branchId,
        });
      } catch {
        // Alert best-effort: the correlation row below still carries the id.
      }
    }
    // Written for BOTH cases: the correlation row is the reconciliation trail
    // (it is keyed by our own safe token), so a booking whose provider id could
    // not be mapped still leaves staff the id to reconcile against.
    await db
      .collection("dispatch_correlation_map")
      .doc(correlationToken)
      .set(
        {
          status: "dispatched",
          providerOrderId: booked.providerOrderId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch (mapErr: any) {
    console.warn("[Dispatch] order-map write failed (non-blocking):", mapErr?.message || mapErr);
  }

  if (booked.riderName && booked.riderPhone) {
    try {
      const { flushPetpoojaRiderStatusPush } = await import("../petpooja/riderStatusUpdate");
      await flushPetpoojaRiderStatusPush(orderId).catch(() => undefined);
    } catch {
      // Best-effort post-commit push; never fail a confirmed booking.
    }
  }

  // Failover = the first provider we tried to book did NOT succeed; a
  // staff-preferred provider booking over a cheaper quote is not a failover.
  const firstAttempted = walk[0].provider;
  const failover =
    booked.provider !== firstAttempted
      ? { from: firstAttempted, to: booked.provider, cheapestProvider: cheapest }
      : undefined;

  return {
    provider: booked.provider,
    providerOrderId: booked.providerOrderId,
    riderName: booked.riderName,
    riderPhone: booked.riderPhone,
    riderVehicleNumber: booked.riderVehicleNumber,
    trackingUrl: booked.trackingUrl || "",
    status: "dispatched",
    source: booked.source || "api",
    attempts,
    failover,
    reused: booked.reused === true,
    orderId,
  };
}

/** POST /dispatch/rebook: mirrors the porter rebook guard, re-enters §3. */
export async function dispatchRebook(params: DispatchBookParams): Promise<any> {
  const orderSnap = await db.collection("orders").doc(params.orderId).get();
  const order = (orderSnap.exists ? orderSnap.data() : undefined) as any;
  if (!order) {
    const missing: any = new Error(`Order ${params.orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }
  const rebookable =
    order?.needsRebook === true ||
    // `dispatchStatus` covers failed dispatches whose `needsRebook` flag the
    // auto-rebook worker clears after exhausting its attempts (see
    // autoRebookDispatchWorker) — staff must still be able to rebook those.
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
  // Same DR7 semantics as /dispatch/book: when the fresh re-quote drifted
  // past the confirm threshold (or no recorded fare exists), hand the gate
  // back to staff instead of silently booking at a fare nobody approved. The
  // partner client routes this through its shared fare-confirm card and the
  // confirm tap re-enters /dispatch/book with quotedFare + confirmFare.
  return dispatchBook({ ...params, requireFareBaseline: true });
}

// ---------------------------------------------------------------------------
// Auto-rebook worker (mission §3): a carrier cancel or a dispatch failure
// re-dispatches the order with the NEXT provider automatically, bounded —
// never the provider that cancelled, never more than AUTO_REBOOK_MAX_ATTEMPTS
// automatic tries, never for a staff-initiated cancel (`staff_cancelled`).
// ---------------------------------------------------------------------------

export const AUTO_REBOOK_MAX_ATTEMPTS = 2;
export const AUTO_REBOOK_QUERY_LIMIT = 25;

/**
 * A carrier booking that has not produced an accepted rider after this long is
 * surfaced to staff as an option: cancel it and rebook (Porter or best
 * available). This is deliberately a MARKER, not an automatic rebook — the
 * first rider may still accept, and silently booking a second courier is the
 * one failure this flow must never cause.
 */
export const ACCEPT_TIMEOUT_MS = 8 * 60 * 1000;
export const ACCEPT_TIMEOUT_SCAN_LIMIT = 100;

export interface AcceptOverdueResult {
  scanned: number;
  marked: number;
}

function acceptTimeoutMs(value: any): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value.toMillis === "function") {
    const ms = Number(value.toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  if (value && typeof value === "object" && typeof value.seconds === "number") {
    return value.seconds * 1000;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Pure eligibility check shared by the accept-overdue scan and the
 * transactional re-check before writing. Returns the provider to stamp, or
 * null when the order is not an overdue unaccepted booking.
 */
function acceptOverdueProviderFor(order: any, nowMs: number): string | null {
  if (!order) return null;
  if (order.dispatchAcceptOverdue === true) return null;
  if (terminalDeliveryStatus(order) !== null) return null;
  if (order.dispatchStatus !== "dispatched") return null;
  if (order.needsRebook === true) return null;
  if (String(order.deliveryStatus || "") !== "dispatched") return null;
  if (!order.dispatchOrderId) return null;
  // A rider may already have ACCEPTED while deliveryStatus stays "dispatched"
  // (the DRIVER_ALLOCATED webhook writes the rider identity, not a new
  // deliveryStatus). Marking that booking overdue told staff "no rider
  // accepted" and invited them to cancel a live, accepted rider.
  const riderAccepted =
    String(order.riderName || "").trim() !== "" ||
    String(order.riderPhone || "").trim() !== "" ||
    String(order.deliveryStatus || "").toLowerCase() === "driver_allocated" ||
    order.driverAllocatedAt != null ||
    order.riderAcceptedAt != null;
  if (riderAccepted) return null;
  const provider = String(order.dispatchProvider || "");
  if (!["borzo", "shadowfax", "porter"].includes(provider)) return null;
  const bookedAt =
    acceptTimeoutMs(order.dispatchedAt) || acceptTimeoutMs(order.updatedAt);
  if (!bookedAt || nowMs - bookedAt < ACCEPT_TIMEOUT_MS) return null;
  return provider;
}

/**
 * Marks live carrier bookings whose rider has not been accepted within
 * ACCEPT_TIMEOUT_MS. Stores only `dispatchAcceptOverdue` + provenance so the
 * partner app can offer "Rebook via Porter / best available"; nothing is
 * cancelled or booked here.
 *
 * Uses the shared keyset scan (so already-marked / accepted rows cannot starve
 * a new overdue order out of one fixed page) and re-reads each candidate in a
 * transaction before writing (so a rider allocation that clears the marker
 * between the scan and the write is never overwritten with stale evidence).
 */
export async function markAcceptOverdueDispatches(
  nowMs: number = Date.now()
): Promise<AcceptOverdueResult> {
  const result: AcceptOverdueResult = { scanned: 0, marked: 0 };
  let scanned = 0;
  let candidates: any[] = [];
  try {
    candidates = await scanActiveDocuments(
      (startAfterDoc?: any) => {
        const base = db
          .collection("orders")
          .where("dispatchStatus", "==", "dispatched")
          .limit(ACTIVE_SCAN_PAGE);
        return startAfterDoc ? (base as any).startAfter(startAfterDoc) : base;
      },
      (order: any) => {
        scanned++;
        return acceptOverdueProviderFor(order, nowMs) !== null;
      },
      ACCEPT_TIMEOUT_SCAN_LIMIT
    );
  } catch (err: any) {
    console.error("[Dispatch Accept Timeout] query failed:", err?.message || err);
    return result;
  }
  result.scanned = scanned;

  for (const doc of candidates) {
    try {
      let marked = false;
      await db.runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(doc.ref);
        const fresh =
          freshSnap && typeof freshSnap.data === "function"
            ? freshSnap.data()
            : undefined;
        const provider = acceptOverdueProviderFor(fresh, nowMs);
        if (!provider) return;
        tx.set(
          doc.ref,
          {
            dispatchAcceptOverdue: true,
            dispatchAcceptOverdueAtMs: nowMs,
            dispatchAcceptOverdueProvider: provider,
          },
          { merge: true }
        );
        marked = true;
      });
      if (marked) result.marked++;
    } catch (err: any) {
      console.error(
        `[Dispatch Accept Timeout] failed to mark ${doc.id}:`,
        err?.message || err
      );
    }
  }
  return result;
}

export interface AutoRebookWorkerResult {
  scanned: number;
  rebooked: number;
  failed: number;
  busy: number;
  skipped: number;
  exhausted: number;
  /** Bookings that parked on the staff manual-paste lane, not a rebook. */
  manual: number;
}

/** Providers that must NOT be re-booked: whoever last owned this dispatch. */
function excludedProvidersFor(order: any): ProviderId[] {
  const excluded = new Set<ProviderId>();
  if (order?.dispatchProvider) excluded.add(order.dispatchProvider as ProviderId);
  if (order?.porterOrderId) excluded.add("porter");
  if (order?.borzoOrderId) excluded.add("borzo");
  if (order?.shadowfaxOrderId) excluded.add("shadowfax");
  // Teardown retires the active fields into released history (the binding must
  // stop owning the order), so the "never rebook the provider that cancelled"
  // rule now reads BOTH places: the live binding above and every released one.
  if (Array.isArray(order?.dispatchReleasedBindings)) {
    for (const entry of order.dispatchReleasedBindings) {
      if (typeof entry?.provider === "string" && entry.provider) {
        excluded.add(entry.provider as ProviderId);
      }
    }
  }
  return [...excluded];
}

/**
 * Clears `needsRebook` for an order the worker will never act on (terminal,
 * staff-owned, or exhausted). Without this, poison rows keep matching the
 * `needsRebook == true` scan forever and, past AUTO_REBOOK_QUERY_LIMIT of
 * them, crowd every legitimate rebook out of the window — the starvation
 * half of the auto-rebook livelock. Manual rebook stays open afterwards via
 * the deliveryStatus/dispatchStatus guards in dispatchRebook.
 */
async function clearRebookFlag(doc: any, extra: Record<string, any> = {}): Promise<void> {
  try {
    await doc.ref.set(
      {
        needsRebook: false,
        updatedAt: FieldValue.serverTimestamp(),
        ...extra,
      },
      { merge: true }
    );
  } catch (writeErr: any) {
    console.error("[Auto Rebook] flag-clear write failed:", writeErr?.message || writeErr);
  }
}

/**
 * Scheduled (5-min) auto-rebook: scans `needsRebook` orders and re-enters §3
 * for the ones a CARRIER (or a dispatch failure) flagged. Staff cancels are
 * filtered out by trigger, terminal states are filtered out defensively, and
 * every automatic attempt is counted so a poison order stops after
 * AUTO_REBOOK_MAX_ATTEMPTS instead of paying for riders forever.
 *
 * Every order the worker skips or exhausts has its `needsRebook` flag
 * cleared, so it drops out of the scan window on the next run instead of
 * starving actionable orders once the window (AUTO_REBOOK_QUERY_LIMIT) is
 * full. Note: FIFO ordering of the window would need a composite
 * `orders(needsRebook, updatedAt)` index, which is not in
 * firestore.indexes.json (outside this module's ownership) — draining the
 * window is what actually prevents the starvation/livelock.
 */
export async function autoRebookDispatchWorker(): Promise<AutoRebookWorkerResult> {
  const result: AutoRebookWorkerResult = {
    scanned: 0,
    rebooked: 0,
    failed: 0,
    busy: 0,
    skipped: 0,
    exhausted: 0,
    manual: 0,
  };

  let snap: any;
  try {
    snap = await db
      .collection("orders")
      .where("needsRebook", "==", true)
      .limit(AUTO_REBOOK_QUERY_LIMIT)
      .get();
  } catch (err: any) {
    // Fail closed: a worker that cannot read must not dispatch anything.
    console.error("[Auto Rebook] query failed:", err?.message || err);
    return result;
  }

  for (const doc of snap?.docs || []) {
    const order = doc.data ? doc.data() : undefined;
    if (!order) continue;
    result.scanned++;

    const trigger = order.rebookTrigger;
    // Only automatic triggers: `staff_cancelled` (and legacy rows with no
    // trigger) stay with staff — the worker never re-dispatches them. The
    // flag is cleared so the row leaves the scan window (staff rebook stays
    // open via the rider_cancelled/dispatch_failed deliveryStatus guards).
    if (trigger !== "carrier_cancelled" && trigger !== "dispatch_failed") {
      result.skipped++;
      await clearRebookFlag(doc);
      continue;
    }
    // Defensive terminal guard: never pay for a rider on a done/cancelled order.
    // `isCancelledOrder` is this module's single definition of "cancelled": it
    // UPPERCASES `status.code` and also accepts `deliveryStatus: "cancelled"` /
    // `status.kind: "cancelled"`. Using it here closes the gap where an order
    // cancelled WITHOUT `terminal: true` (deliveryStatus left at "dispatched")
    // was still walked and re-booked.
    if (terminalDeliveryStatus(order) !== null) {
      result.skipped++;
      await clearRebookFlag(doc);
      continue;
    }
    const attempts = Number.isInteger(order.autoRebookAttempts)
      ? order.autoRebookAttempts
      : 0;
    if (attempts >= AUTO_REBOOK_MAX_ATTEMPTS) {
      result.exhausted++;
      await clearRebookFlag(doc, { autoRebookExhaustedAt: FieldValue.serverTimestamp() });
      continue;
    }

    try {
      // System rebook: no staff saw a quote card, so the first pass re-quotes
      // and returns needsFareConfirm; the worker then confirms THAT numeric
      // fare explicitly (same bounded, excluded walk) — dispatchBook never
      // commits without a numeric quotedFare.
      let bookResult = await dispatchBook({
        orderId: doc.id,
        staffName: "Auto Rebook",
        excludeProviders: excludedProvidersFor(order),
        requireFareBaseline: true,
      });
      if (bookResult?.needsFareConfirm && typeof bookResult.newFare === "number") {
        bookResult = await dispatchBook({
          orderId: doc.id,
          staffName: "Auto Rebook",
          excludeProviders: excludedProvidersFor(order),
          quotedFare: bookResult.newFare,
          confirmFare: true,
          ...(bookResult.preferredProvider ? { preferredProvider: bookResult.preferredProvider } : {}),
        });
      }
      if (bookResult?.needsFareConfirm) {
        // Fare drifted again between the re-quote and the confirm retry:
        // count it as a failed attempt, never as rebooked. It must also COUNT
        // in autoRebookAttempts (and clear needsRebook at the max): leaving
        // both untouched re-scans this order every 5 minutes forever and,
        // past the query limit, starves actionable orders out of the window.
        result.failed++;
        const nextAttempts = attempts + 1;
        const exhaustedNow = nextAttempts >= AUTO_REBOOK_MAX_ATTEMPTS;
        try {
          await doc.ref.set(
            {
              autoRebookAttempts: nextAttempts,
              autoRebookLastError: "Fare drifted past the confirm threshold on auto-rebook",
              ...(exhaustedNow
                ? {
                    needsRebook: false,
                    autoRebookExhaustedAt: FieldValue.serverTimestamp(),
                  }
                : {}),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        } catch (writeErr: any) {
          console.error(
            "[Auto Rebook] fare-drift attempt-count write failed:",
            writeErr?.message || writeErr
          );
        }
        if (exhaustedNow) result.exhausted++;
        continue;
      }
      // DR8 manual lane: dispatchBook does NOT throw when every walkable
      // provider only offers "book it yourself" (Porter unkeyed). It parks
      // the order on manual_pending and clears needsRebook, so counting it as
      // "rebooked" hid a delivery that still needs a human — nobody was told.
      if (bookResult?.manual_action_required) {
        result.manual++;
        // No suitable branch-alert helper exists (KOT/ticket builders would
        // fabricate the wrong event type). Structured, greppable line so an
        // alert policy can match the dispatch that is waiting for staff.
        console.error(
          "[Auto Rebook] MANUAL_ACTION_REQUIRED order parked for staff paste lane",
          JSON.stringify({
            orderId: doc.id,
            branchId: order.branchId ?? null,
            provider: bookResult.provider ?? null,
            pasteEndpoint: bookResult.pasteEndpoint ?? null,
          })
        );
        continue;
      }
      result.rebooked++;
    } catch (err: any) {
      // 202 = a staff book is in flight right now — not an attempt, no count.
      if (err?.statusCode === 202) {
        result.busy++;
        continue;
      }
      if (err?.nonRetryable === true) {
        result.failed++;
        result.exhausted++;
        await clearRebookFlag(doc, {
          rebookTrigger: null,
          autoRebookAttempts: attempts + 1,
          autoRebookLastError: String(err?.message || err).slice(0, 300),
          autoRebookExhaustedAt: FieldValue.serverTimestamp(),
        });
        try {
          await captureErrorSnapshot({
            source: "dispatch",
            severity: "high",
            message: `Auto-rebook stopped immediately for order ${doc.id} (non-retryable): ${String(
              err?.message || err
            ).slice(0, 200)}`,
            orderId: doc.id,
            branchId: order.branchId,
          });
        } catch {
          // Best-effort alert snapshot.
        }
        continue;
      }
      result.failed++;
      const nextAttempts = attempts + 1;
      const exhaustedNow = nextAttempts >= AUTO_REBOOK_MAX_ATTEMPTS;
      try {
        await doc.ref.set(
          {
            autoRebookAttempts: nextAttempts,
            autoRebookLastError: String(err?.message || err).slice(0, 300),
            // On the final failed attempt the flag is cleared so the order
            // stops matching the scan window; staff rebook stays open via
            // dispatchRebook's dispatchStatus === "dispatch_failed" guard.
            ...(exhaustedNow
              ? {
                  needsRebook: false,
                  autoRebookExhaustedAt: FieldValue.serverTimestamp(),
                }
              : {}),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } catch (writeErr: any) {
        console.error(
          "[Auto Rebook] attempt-count write failed:",
          writeErr?.message || writeErr
        );
      }
      if (exhaustedNow) {
        result.exhausted++;
        try {
          await captureErrorSnapshot({
            source: "dispatch",
            severity: "high",
            message: `Auto-rebook exhausted for order ${doc.id} after ${nextAttempts} attempts: ${String(
              err?.message || err
            ).slice(0, 200)}`,
            orderId: doc.id,
            branchId: order.branchId,
          });
        } catch {
          // Snapshot best-effort — the attempt count above is the guard.
        }
      }
      console.warn(
        `[Auto Rebook] ${doc.id} attempt ${nextAttempts}/${AUTO_REBOOK_MAX_ATTEMPTS} failed:`,
        err?.message || err
      );
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Stale-claim sweep (F10 crash lane): an expired `dispatch_pending` lease whose
// correlation row proves a provider POST was started is parked for
// reconciliation instead of being retried into a second rider.
// ---------------------------------------------------------------------------

export const STALE_CLAIM_SWEEP_LIMIT = 25;

export interface StaleClaimSweepResult {
  scanned: number;
  parked: number;
}

/**
 * Scheduled (5-min) crash-lane sweep. `claimDispatch` already refuses an
 * expired lease that shows provider evidence, but an order nobody taps again
 * would sit in `dispatch_pending` forever — invisible to staff and to the
 * `needsRebook` worker. This sweep surfaces it: parks `needs_reconciliation`
 * (never rebooks) so a human reconciles the possible remote booking.
 *
 * Only evidence-backed leases are parked. An expired lease with NO provider
 * stamp means the crash happened before the POST — the ordinary retry path is
 * safe there and the row is left untouched.
 */
export async function sweepStaleDispatchClaims(): Promise<StaleClaimSweepResult> {
  const result: StaleClaimSweepResult = { scanned: 0, parked: 0 };

  const sweepOneDoc = async (doc: any): Promise<void> => {
    const order = doc.data ? doc.data() : undefined;
    if (!order) return;
    result.scanned++;
    if (order.dispatchStatus !== "dispatch_pending") return;
    // A live lease belongs to an in-flight book - never touch it.
    if (Date.now() - claimFreshMs(order.dispatchClaimedAt) < DISPATCH_CLAIM_TTL_MS) return;

    try {
      const parked = await (async (): Promise<boolean> => {
        // Re-check on a fresh snapshot where the runtime supports it: a book
        // that completed since the query must win.
        if (db && typeof (db as any).runTransaction === "function") {
          return await (db as any).runTransaction(async (tx: any) => {
            const fresh = await tx.get(doc.ref);
            const d = fresh.exists ? (fresh.data() as any) : undefined;
            if (!d || d.dispatchStatus !== "dispatch_pending") return false;
            if (Date.now() - claimFreshMs(d.dispatchClaimedAt) < DISPATCH_CLAIM_TTL_MS) return false;
            if (!(await staleClaimMayHoldRemoteBooking(d, (ref) => tx.get(ref)))) return false;
            tx.set(doc.ref, staleClaimParkWrite(), { merge: true });
            return true;
          });
        }
        if (!(await staleClaimMayHoldRemoteBooking(order, (ref) => ref.get()))) return false;
        await doc.ref.set(staleClaimParkWrite(), { merge: true });
        return true;
      })();

      if (!parked) return;
      result.parked++;
      console.warn(
        `[Stale Claim Sweep] order ${doc.id} parked needs_reconciliation (expired claim with provider evidence)`
      );
      try {
        await captureErrorSnapshot({
          source: "dispatch",
          severity: "high",
          message: `Stale dispatch claim parked for reconciliation on order ${doc.id}: provider booking may exist (no rebook attempted)`,
          orderId: doc.id,
          branchId: order.branchId,
        });
      } catch {
        // Alert best-effort — the order write is the durable state.
      }
    } catch (err: any) {
      console.error(
        `[Stale Claim Sweep] order ${doc.id} park failed:`,
        err?.message || err
      );
    }
  };

  // Bounded paging over the pending set. A single 25-row window never advanced
  // past expired claims WITHOUT provider evidence (deliberately left untouched
  // - the safe retry), so an evidence-backed claim behind them was never
  // parked, alerted or surfaced to staff. Walk page by page; write/alert cost
  // stays proportional to the evidence-backed rows actually parked.
  const SWEEP_PAGE_SIZE = STALE_CLAIM_SWEEP_LIMIT;
  const MAX_SWEEP_PAGES = 16; // up to 400 pending rows examined per tick
  let cursor: any = null;
  for (let page = 0; page < MAX_SWEEP_PAGES; page += 1) {
    let query: any = db
      .collection("orders")
      .where("dispatchStatus", "==", "dispatch_pending");
    if (typeof query?.orderBy === "function") query = query.orderBy("__name__");
    if (cursor && typeof query?.startAfter === "function") query = query.startAfter(cursor);
    if (typeof query?.limit === "function") query = query.limit(SWEEP_PAGE_SIZE);
    let pageSnap: any;
    try {
      pageSnap = await query.get();
    } catch (err: any) {
      // Fail closed: a sweep that cannot read must not write anything further.
      console.error("[Stale Claim Sweep] query failed:", err?.message || err);
      return result;
    }
    const pageDocs: any[] = Array.isArray(pageSnap?.docs) ? pageSnap.docs : [];
    if (pageDocs.length === 0) break;
    for (const doc of pageDocs) await sweepOneDoc(doc);
    if (pageDocs.length < SWEEP_PAGE_SIZE) break;
    if (typeof query?.startAfter !== "function") break;
    cursor = pageDocs[pageDocs.length - 1];
  }

  return result;
}

// ---------------------------------------------------------------------------
// Porter manual-hybrid lane (DR8)
// ---------------------------------------------------------------------------

export interface PorterManualParams {
  orderId: string;
  porterOrderId: string;
  trackingUrl?: string;
  staffName?: string;
  caller?: StaffCaller;
}

/**
 * POST /dispatch/porter-manual: staff pastes the Porter-app booking after
 * manual_action_required. Writes exactly the fields an API book would (rider
 * slot pending) + both map bindings, so the Porter webhook and polling worker
 * track the pasted order like an API-booked one. deliveryStatus flips to
 * "dispatched" (rider identity pending) because the 5-minute poller only
 * tracks dispatched/in_transit orders carrying a porterOrderId.
 */
export async function savePorterManualBooking(params: PorterManualParams): Promise<any> {
  const { orderId, staffName, caller } = params;
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) {
    const missing: any = new Error(`Order ${orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }
  const order = orderDoc.data()!;
  if (caller) await assertOrderBranchAccess(caller, order);
  // Porter has no documented COD collection contract: the manual paste lane
  // must not become a bypass for a cash delivery either.
  if (isCourierCashDelivery(order)) throw codNoReadyCourierError();
  // Terminal guard (audit finding 1): `delivered`/`cancelled` are NOT in
  // ACTIVE_DELIVERY_STATUSES, so the active-dispatch guards below skip exactly
  // the orders this lane must never touch — and the write rewinded
  // deliveryStatus to "dispatched". Same typed 409 dispatchBook throws.
  // CUS-16 / F04: the paste lane bypassed the payment gates /dispatch/book
  // enforces, so an unpaid online order or an unsettled walk-in tender could
  // be bound to a live rider and flipped to "dispatched". Same refusals, before
  // any transaction or write.
  assertOnlineOrderPaid(order);
  assertWalkInTenderSettled(order);
  assertDispatchNotLocked(order);

  const pid = String(params.porterOrderId || "").trim();
  if (!isSafeDocId(pid)) {
    const err: any = new Error(
      "Porter order id contains unsupported characters — copy it exactly from the Porter app."
    );
    err.statusCode = 400;
    err.code = "INVALID_PORTER_ORDER_ID";
    throw err;
  }

  let trackingUrl: string | null = (params.trackingUrl || "").trim() || null;
  if (trackingUrl) {
    // Local porter.in-only allowlist (https + exact/suffix host match).
    let valid = false;
    try {
      const u = new URL(trackingUrl);
      const host = u.hostname.toLowerCase();
      valid =
        u.protocol === "https:" &&
        (host === "porter.in" || host.endsWith(".porter.in"));
    } catch {
      valid = false;
    }
    if (!valid) {
      const err: any = new Error(
        "Tracking URL must be an https:// link on porter.in — paste the link from the Porter app."
      );
      err.statusCode = 400;
      err.code = "TRACKING_URL_INVALID";
      throw err;
    }
  }

  // ---- Guard + write decision (one snapshot of truth) ----
  // The guards and the flip must observe the SAME document state. The paste
  // lane previously decided from a pre-read snapshot and then wrote directly
  // (check-then-act TOCTOU): a /porter/book claim landing after the pre-read
  // sailed through and flipped the order while a real rider was being booked.
  // Transaction-then-decide when the runtime supports it (same posture as
  // claimDispatch above); a shim fallback re-applies the IDENTICAL rules on
  // the pre-read for Firestore shims without transactions.
  const buildPasteWrite = (freshOrder: any) => {
    const baseDelivery = freshOrder?.delivery;
    const now = FieldValue.serverTimestamp();
    const priorReleased = buildReleasedBindingWrite(
      freshOrder,
      releasedReasonFor(freshOrder),
      staffName || "unattributed"
    );
    const lastReleased = Array.isArray(priorReleased.dispatchReleasedBindings)
      ? priorReleased.dispatchReleasedBindings[priorReleased.dispatchReleasedBindings.length - 1]
      : null;
    const appendReleased =
      lastReleased &&
      (lastReleased.provider !== "porter" ||
        String(lastReleased.providerOrderId ?? "") !== pid)
        ? { dispatchReleasedBindings: priorReleased.dispatchReleasedBindings }
        : {};
    const restoreStatus =
      String(freshOrder?.status?.code || "").toUpperCase() === "RIDER_CANCELLED"
        ? {
            status: {
              code: "READY_FOR_PICKUP",
              label: "Ready for pickup",
              kind: "in_progress",
              terminal: false,
            },
          }
        : {};
    return {
      ...restoreStatus,
      ...appendReleased,
      deliveryStatus: "dispatched",
      dispatchProvider: "porter",
      dispatchOrderId: pid,
      porterOrderId: pid,
      // Mirror porter.service's SUCCESS write shape (bookPorterRider) — same
      // settled status fields, plus clearing the claim lease (claimedAt):
      // a stale dispatch_pending marker on a successfully pasted order is
      // exactly the "is this claim live?" ambiguity this lane's guard
      // exists for, and the lease must not be re-readable from a settled doc.
      porterDispatchStatus: "dispatched",
      porterDispatchError: null,
      porterDispatchClaimedAt: null,
      // One active alias per order — the pasted Porter id supersedes any
      // stale id left by a previous carrier's dispatch.
      borzoOrderId: null,
      shadowfaxOrderId: null,
      riderTrackingUrl: trackingUrl,
      // The previous carrier's rider identity must not survive a new booking:
      // `acceptOverdueProviderFor` reads these top-level fields as "rider
      // accepted", so a stale name suppressed the 8-minute accept-overdue
      // prompt (and the KDS kept showing the old rider).
      riderName: null,
      riderPhone: null,
      riderVehicleNumber: null,
      riderArrivedAtStore: false,
      riderArrivedAt: null,
      riderCancellationReason: null,
      dispatchStatus: "dispatched",
      dispatchClaimedAt: null,
      dispatchSource: "manual_paste",
      // A pasted live booking clears the previous dispatch's accept-overdue
      // and cancel-alert markers, just like a normal API book.
      dispatchAcceptOverdue: false,
      dispatchAcceptOverdueAtMs: null,
      dispatchAcceptOverdueProvider: null,
      dispatchProviderCancel: null,
      dispatchCancelAlert: null,
      dispatchedBy: staffName || "unattributed",
      dispatchedAt: now,
      needsRebook: false,
      // Staff resolved the dispatch by hand — the auto-rebook worker stops.
      rebookTrigger: null,
      autoRebookAttempts: 0,
      // Tracking mirror for the customer app (rider identity arrives with the
      // porter webhook — never invented here).
      delivery: definedFields({
        ...(baseDelivery && typeof baseDelivery === "object" ? baseDelivery : {}),
        provider: "porter",
        providerOrderId: pid,
        status: "pending",
        trackingUrl: trackingUrl || null,
        riderName: null,
        riderPhone: null,
        riderVehicleNumber: null,
        riderLocation: null,
        riderLocationAt: null,
        riderArrivedAt: null,
        riderCancellationReason: null,
        updatedAt: now,
      }),
      updatedAt: now,
    };
  };

  const foreignDispatchError = (d: any) => {
    // Truthful copy (DS review of 70a09be): a direct /porter/book never writes
    // dispatchProvider, so "status set + porterOrderId present" is a PORTER
    // dispatch — telling staff to "cancel another provider" would be false.
    const provider = typeof d?.dispatchProvider === "string" ? d.dispatchProvider : null;
    const isPorterDispatch = provider === "porter" || (!provider && d?.porterOrderId);
    const message = isPorterDispatch
      ? "This order is already dispatched via Porter — cancel that dispatch before pasting a different Porter order."
      : `This order is already dispatched via ${provider || "another provider"} — cancel that dispatch before pasting a Porter order.`;
    const err: any = new Error(message);
    err.statusCode = 409;
    err.code = "DISPATCH_EXISTS";
    return err;
  };
  const orderMissingError = () => {
    const err: any = new Error(`Order ${orderId} not found`);
    err.statusCode = 404;
    err.code = "ORDER_NOT_FOUND";
    return err;
  };
  /**
   * A pasted Porter id must be UNCLAIMED or already THIS order. The order map
   * is the RESOLUTION AUTHORITY for every Porter callback, so an unconditional
   * `merge` write let staff at one outlet re-point another outlet's live booking
   * id at their own order: that outlet's rider events would then resolve here
   * (showing a foreign rider to this customer while the real order goes silent).
   * An unreadable map cannot prove the id is free, so it fails closed.
   */
  const porterIdClaimedBy = async (tx?: any): Promise<string | null> => {
    const targets = [
      [DISPATCH_MAP_PROVIDER, providerQualifiedDispatchId("porter", pid)],
      [DISPATCH_MAP, pid],
      ["porter_order_map", pid],
    ] as const;
    for (const [collection, id] of targets) {
      const ref = db.collection(collection).doc(id);
      let snap: any;
      try {
        snap = tx ? await tx.get(ref) : await ref.get();
      } catch {
        const err: any = new Error(
          "This Porter order could not be checked - nothing was changed. Try again."
        );
        err.statusCode = 503;
        err.code = "PORTER_ORDER_MAP_UNREADABLE";
        throw err;
      }
      const data = snap?.exists ? snap.data() : undefined;
      const boundId = typeof data?.orderId === "string" ? data.orderId : "";
      if (boundId && boundId !== orderId) return boundId;
    }
    return null;
  };
  const porterIdBoundElsewhereError = (boundOrderId: string) => {
    const err: any = new Error(
      "This Porter order is already bound to a different order - it cannot be pasted here. Open that order or book a new Porter order."
    );
    err.statusCode = 409;
    err.code = "PORTER_ORDER_ALREADY_BOUND";
    err.boundOrderId = boundOrderId;
    return err;
  };

  if (db && typeof (db as any).runTransaction === "function") {
    const outcome: any = await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(orderDoc.ref);
      const d = fresh.exists ? (fresh.data() as any) : undefined;
      if (!d) return { missing: true as const };
      // Re-authorize on the FRESH document: the pre-read verdict can be stale
      // (order re-linked to another branch/store between read and commit).
      if (caller) await assertOrderBranchAccess(caller, d);
      // Terminal orders stay frozen for BOTH callers of the snapshot (the
      // pre-read already refused the common case; this re-check closes the
      // same race window for a delivered/cancelled flip landing in-flight).
      assertDispatchNotLocked(d);
      // Payment re-checked on the fresh snapshot (same fence as the claim):
      // the pre-read gate at the top of this function can be stale by the
      // time the paste write commits.
      assertOnlineOrderPaid(d);
      assertWalkInTenderSettled(d);
      // P1-D: this lane is the manual fallback for the walk, so it is exactly
      // the path staff reach for when a carrier cannot be auto-rebooked. An
      // unconfirmed remote cancellation still owns the order.
      const unconfirmedCancel = pendingCancelBlocking(d);
      if (unconfirmedCancel) return { unconfirmedCancel };
      // An in-house rider owns this order: pasting a provider booking over a
      // live manual assignment would present two riders for one delivery.
      if (isInHouseAssignmentActive(d)) return { inHouse: true as const };
      // An ambiguous provider create parks needs_reconciliation with every
      // binding cleared and a pending correlation row; a remote rider may
      // already exist. Pasting over it would book a second rider.
      if (isNeedsReconciliation(d) || hasPendingCorrelation(d)) {
        return { needsReconciliation: true as const };
      }
      const active = isActiveDispatch(d);
      const holder = d.dispatchOrderId || d.porterOrderId;
      const holderProvider = typeof d.dispatchProvider === "string" ? d.dispatchProvider : "";
      if (active) {
        // Replay: already dispatched WITH this porter id by PORTER - idempotent
        // success. ANY other live dispatch (different id, another provider,
        // another provider that happens to use the same id string, or a legacy
        // alias-only booking with no readable holder) is a conflict: pasting
        // would orphan the live rider.
        if (holder === pid && holderProvider === "porter") return { reuse: d };
        return { foreignDispatch: d };
      }
      // Both claim classes block (generic book claim AND Porter's own
      // direct-tap claim — the identical pair claimDispatch checks).
      if (isFreshGenericPending(d) || isFreshPorterPending(d)) return { busy: true as const };
      // The pasted id must be free (or already this order): the map is the
      // resolution authority for every Porter callback.
      const claimedBy = await porterIdClaimedBy(tx);
      if (claimedBy) return { boundElsewhere: claimedBy };
      // The mirror base is the FRESH order snapshot - never the pre-read.
      tx.set(orderDoc.ref, buildPasteWrite(d), { merge: true });
      return { ok: true as const };
    });
    if (outcome?.missing) throw orderMissingError();
    if (outcome?.reuse) return storedDispatchSummary(outcome.reuse);
    if (outcome?.unconfirmedCancel) throw dispatchCancelUnconfirmedError(outcome.unconfirmedCancel);
    if (outcome?.inHouse) throw inHouseAssignmentError();
    if (outcome?.needsReconciliation) throw dispatchReconciliationRequiredError();
    if (outcome?.foreignDispatch) throw foreignDispatchError(outcome.foreignDispatch);
    if (outcome?.boundElsewhere) throw porterIdBoundElsewhereError(outcome.boundElsewhere);
    if (outcome?.busy) throw dispatchInProgressError();
    // Fail closed on an unrecognised outcome: a future return shape must not
    // silently degrade to "maps written, success reported, order unflipped".
    if (!outcome?.ok) throw new Error("savePorterManualBooking: unrecognised transaction outcome");
  } else {
    // Fallback for Firestore shims without transactions: same rules, one
    // fresh snapshot when the ref allows it (the pre-read may be stale).
    let pasteOrder = order;
    try {
      const freshSnap = await orderDoc.ref.get();
      const freshData = freshSnap?.exists ? freshSnap.data() : undefined;
      if (freshData) pasteOrder = freshData;
    } catch {
      pasteOrder = order;
    }
    // Re-authorize on the FRESH document (same fence as the transaction).
    if (caller) await assertOrderBranchAccess(caller, pasteOrder);
    assertDispatchNotLocked(pasteOrder);
    assertOnlineOrderPaid(pasteOrder);
    assertWalkInTenderSettled(pasteOrder);
    const unconfirmedCancel = pendingCancelBlocking(pasteOrder);
    if (unconfirmedCancel) throw dispatchCancelUnconfirmedError(unconfirmedCancel);
    if (isInHouseAssignmentActive(pasteOrder)) throw inHouseAssignmentError();
    if (isNeedsReconciliation(pasteOrder) || hasPendingCorrelation(pasteOrder)) {
      throw dispatchReconciliationRequiredError();
    }
    const active = isActiveDispatch(pasteOrder);
    const holder = pasteOrder.dispatchOrderId || pasteOrder.porterOrderId;
    const holderProvider =
      typeof pasteOrder.dispatchProvider === "string" ? pasteOrder.dispatchProvider : "";
    if (active) {
      if (holder === pid && holderProvider === "porter") {
        return storedDispatchSummary(pasteOrder);
      }
      throw foreignDispatchError(pasteOrder);
    }
    if (isFreshGenericPending(pasteOrder) || isFreshPorterPending(pasteOrder)) throw dispatchInProgressError();
    const claimedBy = await porterIdClaimedBy();
    if (claimedBy) throw porterIdBoundElsewhereError(claimedBy);
    await orderDoc.ref.set(buildPasteWrite(pasteOrder), { merge: true });
  }

  // Both bindings: dispatch webhook resolution + porter's own webhook/poller.
  // The dispatch map is written provider-qualified too (a same-string id from
  // another carrier must not rebind it).
  try {
    await writeDispatchOrderMap("porter", pid, {
      orderId,
      provider: "porter",
      branchId: order.branchId || null,
    });
    await db
      .collection("porter_order_map")
      .doc(pid)
      .set(
        {
          orderId,
          branchId: order.branchId || null,
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  } catch (mapErr: any) {
    console.warn(`[Dispatch] order map write failed (non-blocking):`, mapErr?.message || mapErr);
  }

  return {
    success: true,
    provider: "porter",
    orderId,
    porterOrderId: pid,
    trackingUrl,
    status: "dispatched",
    source: "manual_paste",
  };
}

// ---------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------

export interface DispatchCancelParams {
  orderId: string;
  staffName?: string;
  caller?: StaffCaller;
}

/**
 * POST /dispatch/cancel: Shadowfax and numeric-id remote Borzo API bookings are
 * cancelled remotely before local release; other providers (and non-API /
 * in-house Borzo rows) require manual cancellation. For providers without a
 * confirmed remote cancel it settles the order locally
 * (rider_cancelled + needsRebook, rebookTrigger "staff_cancelled"),
 * retires the active binding into `dispatchReleasedBindings` and sets
 * `dispatchProviderCancel:"manual-required"` — staff must confirm the
 * cancellation in the provider dashboard (and a late provider callback for the
 * released booking parks for reconciliation instead of mutating the order).
 * 409 when nothing is active.
 */
export async function dispatchCancel(params: DispatchCancelParams): Promise<any> {
  const { orderId, staffName, caller } = params;
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) {
    const missing: any = new Error(`Order ${orderId} not found`);
    missing.statusCode = 404;
    missing.code = "ORDER_NOT_FOUND";
    throw missing;
  }
  const order = orderDoc.data()!;
  if (caller) await assertOrderBranchAccess(caller, order);

  // Fast pre-check: terminal statuses must refuse upfront (finding F3) — EXCEPT
  // the P1-E cleanup lane. An order cancelled by the kitchen is already
  // `terminal`, so refusing here made it impossible to ever cancel the rider
  // that is still driving to it. A CANCELLED order whose booking is still live
  // (and still recorded as needing a remote cancel) is cleanup, not dispatch:
  // the order itself stays cancelled and none of its status fields are touched.
  // DELIVERED stays locked — that is a real fulfilment, not a cleanup.
  const preTerminal = terminalDeliveryStatus(order);
  const cleanupOnly = !!preTerminal && isCancelledOrder(order) && isActiveDispatch(order);
  if (preTerminal && !cleanupOnly) throw terminalError(preTerminal);

  if (!isActiveDispatch(order)) {
    const err: any = new Error("No active dispatch to cancel for this order.");
    err.statusCode = 409;
    err.code = "NOTHING_TO_CANCEL";
    throw err;
  }

  const remoteShadowfaxId = order.dispatchProvider === "shadowfax"
    ? String(order.dispatchOrderId || order.shadowfaxOrderId || "")
    : null;

  // Borzo documents `POST /api/business/1.8/cancel-order` with integer
  // `order_id` (borzo-business-api.md lines 4615, 4631-4634, 5025). Only remote
  // numeric Borzo API bookings get a remote cancel: mock (`BRZ-ORD-*`) or
  // manual-paste ids, in-house (`manual_branch_terminal`) assignments, missing
  // ids, and already-cancelled/completed deliveries NEVER call remote cancel
  // and keep the manual-required local release path.
  const borzoCandidateId =
    order.dispatchProvider === "borzo"
      ? String(order.dispatchOrderId || order.borzoOrderId || "").trim()
      : "";
  const remoteBorzoId =
    order.dispatchProvider === "borzo" &&
    order.dispatchType !== IN_HOUSE_DISPATCH_TYPE &&
    order.deliveryStatus !== "cancelled" &&
    order.deliveryStatus !== "delivered" &&
    (!terminalDeliveryStatus(order) || cleanupOnly) &&
    !config.mock.borzoDispatch &&
    /^\d+$/.test(borzoCandidateId)
      ? borzoCandidateId
      : null;

  // The Shadowfax cancel guard serializes CONCURRENT cancellation requests.
  // It is a lease, not a permanent lock: a crash between writing the guard and
  // the remote cancel must be recoverable, and a successful remote cancel must
  // be persisted BEFORE finalization so a crash/finalize retry never forgets
  // the rider was already cancelled and calls the provider a second time.
  //
  // Guard shape: { provider:"shadowfax", providerOrderId, startedAtMs,
  // remoteCancelled?:true, remoteCancelledAtMs? }. Legacy guards without a
  // timestamp are treated as stale/recoverable (the crash-wedge this fixes).
  const guardMatchesBooking = (pending: any, providerOrderId: string, guardProvider = "shadowfax"): boolean =>
    !!pending &&
    typeof pending === "object" &&
    pending.provider === guardProvider &&
    String(pending.providerOrderId || "") === providerOrderId;
  const guardStartedAtMs = (pending: any): number => {
    if (!pending || typeof pending !== "object") return 0;
    for (const key of ["startedAtMs", "requestedAtMs", "createdAtMs", "atMs"]) {
      const value = pending[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
      if (value && typeof value.toMillis === "function") {
        const ms = Number(value.toMillis());
        if (Number.isFinite(ms) && ms > 0) return ms;
      }
    }
    return 0;
  };
  const guardIsRecoverable = (pending: any, nowMs = Date.now()): boolean => {
    const startedAtMs = guardStartedAtMs(pending);
    // No timestamp (legacy write / crashed writer) is not proof a live
    // request still owns the guard; an expired lease likewise stops blocking.
    if (startedAtMs <= 0) return true;
    return nowMs - startedAtMs >= SHADOWFAX_CANCEL_GUARD_TTL_MS;
  };

  // Release the in-progress guard ONLY while it still names THIS booking, so a
  // stale failure never de-serializes a newer attempt that took the guard over.
  // Best-effort: a cleanup fault must never mask the error staff must act on.
  const releaseShadowfaxCancelGuard = async (providerOrderId: string, guardProvider = "shadowfax"): Promise<void> => {
    if (!db || typeof (db as any).runTransaction !== "function") return;
    try {
      await (db as any).runTransaction(async (tx: any) => {
        const snapshot = await tx.get(orderDoc.ref);
        const fresh = snapshot.exists ? snapshot.data() : null;
        const pending = fresh?.dispatchCancelPending;
        if (!guardMatchesBooking(pending, providerOrderId, guardProvider)) return;
        tx.set(orderDoc.ref, { dispatchCancelPending: null }, { merge: true });
      });
    } catch (cleanupErr: any) {
      console.warn(
        `[Dispatch] failed to release the ${guardProvider === "borzo" ? "Borzo" : "Shadowfax"} cancellation guard:`,
        cleanupErr?.message || cleanupErr
      );
    }
  };

  // Persist the proven remote cancellation into the guard BEFORE finalization.
  // Conditional on the guard still naming THIS booking so a concurrent/newer
  // attempt's guard is never overwritten.
  const markShadowfaxRemoteCancelled = async (providerOrderId: string, guardProvider = "shadowfax"): Promise<void> => {
    await (db as any).runTransaction(async (tx: any) => {
      const snapshot = await tx.get(orderDoc.ref);
      const fresh = snapshot.exists ? snapshot.data() : null;
      const pending = fresh?.dispatchCancelPending;
      if (!guardMatchesBooking(pending, providerOrderId, guardProvider)) return;
      if (pending.remoteCancelled === true) return;
      tx.set(
        orderDoc.ref,
        {
          dispatchCancelPending: {
            ...pending,
            remoteCancelled: true,
            remoteCancelledAtMs: Date.now(),
          },
        },
        { merge: true }
      );
    });
  };

  // After a successful remote cancel, a finalize failure must NOT erase the
  // remoteCancelled fact and drop the guard to null (the retry would call the
  // provider cancel again). Keep the guard while this booking is still active
  // — retries skip the provider call and only retry finalization. If the
  // binding is gone/changed or the order reached a non-cleanup terminal state,
  // the guard protects nothing anymore and is released so it cannot wedge a
  // future cancellation. Conditional on the guard still naming THIS booking.
  const settleShadowfaxCancelGuardAfterFinalizeFailure = async (
    providerOrderId: string,
    guardProvider = "shadowfax"
  ): Promise<void> => {
    if (!db || typeof (db as any).runTransaction !== "function") return;
    try {
      await (db as any).runTransaction(async (tx: any) => {
        const snapshot = await tx.get(orderDoc.ref);
        const fresh = snapshot.exists ? snapshot.data() : null;
        const pending = fresh?.dispatchCancelPending;
        if (!guardMatchesBooking(pending, providerOrderId, guardProvider)) return;
        const terminal = terminalDeliveryStatus(fresh);
        const freshBookingId =
          guardProvider === "borzo"
            ? String(fresh?.dispatchOrderId || fresh?.borzoOrderId || "")
            : String(fresh?.dispatchOrderId || fresh?.shadowfaxOrderId || "");
        const stillLiveBooking =
          !!fresh &&
          isActiveDispatch(fresh) &&
          fresh.dispatchProvider === guardProvider &&
          freshBookingId === providerOrderId &&
          (!terminal || (isCancelledOrder(fresh) && isActiveDispatch(fresh)));
        if (stillLiveBooking) {
          if (pending.remoteCancelled === true) return;
          tx.set(
            orderDoc.ref,
            {
              dispatchCancelPending: {
                ...pending,
                remoteCancelled: true,
                remoteCancelledAtMs: Date.now(),
              },
            },
            { merge: true }
          );
          return;
        }
        tx.set(orderDoc.ref, { dispatchCancelPending: null }, { merge: true });
      });
    } catch (cleanupErr: any) {
      console.warn(
        "[Dispatch] failed to settle the Shadowfax cancellation guard:",
        cleanupErr?.message || cleanupErr
      );
    }
  };

  const activeRemoteCancel =
    remoteShadowfaxId !== null
      ? {
          provider: "shadowfax" as const,
          providerOrderId: remoteShadowfaxId,
          label: "Shadowfax",
          cancelRemote: (id: string) => cancelShadowfaxOrder(id),
        }
      : remoteBorzoId !== null
        ? {
            provider: "borzo" as const,
            providerOrderId: remoteBorzoId,
            label: "Borzo",
            cancelRemote: (id: string) => cancelBorzoOrder(id),
          }
        : null;

  if (activeRemoteCancel !== null) {
    const { provider: guardProvider, providerOrderId: guardOrderId, label: guardLabel, cancelRemote } =
      activeRemoteCancel;
    if (!db || typeof (db as any).runTransaction !== "function") {
      const err: any = new Error(`${guardLabel} cancellation requires transactional booking protection`);
      err.statusCode = 503;
      err.code = "DISPATCH_CANCEL_TRANSACTION_REQUIRED";
      throw err;
    }
    const guardOutcome = await (db as any).runTransaction(async (tx: any) => {
      const snapshot = await tx.get(orderDoc.ref);
      const fresh = snapshot.exists ? snapshot.data() : null;
      const freshBookingId =
        guardProvider === "borzo"
          ? String(fresh?.dispatchOrderId || fresh?.borzoOrderId || "")
          : String(fresh?.dispatchOrderId || fresh?.shadowfaxOrderId || "");
      if (!fresh || fresh.dispatchProvider !== guardProvider || freshBookingId !== guardOrderId || !isActiveDispatch(fresh) || (terminalDeliveryStatus(fresh) && !(cleanupOnly && isCancelledOrder(fresh)))) {
        const err: any = new Error(`Dispatch binding changed before ${guardLabel} cancellation`);
        err.statusCode = 409;
        err.code = "DISPATCH_BINDING_CHANGED";
        throw err;
      }
      if (caller) await assertOrderBranchAccess(caller, fresh);
      const pending = fresh.dispatchCancelPending;
      if (guardMatchesBooking(pending, guardOrderId, guardProvider) && pending.remoteCancelled === true) {
        // The remote cancel already succeeded in an earlier attempt whose
        // finalize failed/crashed: skip the provider call, retry finalize only.
        return { skipRemote: true as const };
      }
      if (pending && !guardIsRecoverable(pending)) {
        const err: any = new Error(`${guardLabel} cancellation is pending or requires reconciliation`);
        err.statusCode = 409;
        err.code = "DISPATCH_CANCEL_IN_PROGRESS";
        throw err;
      }
      tx.set(
        orderDoc.ref,
        {
          dispatchCancelPending: {
            provider: guardProvider,
            providerOrderId: guardOrderId,
            startedAtMs: Date.now(),
          },
        },
        { merge: true }
      );
      return { skipRemote: false as const };
    });
    if (guardOutcome?.skipRemote !== true) {
      try {
        await cancelRemote(guardOrderId);
      } catch (cancelErr) {
        // The guard serializes CONCURRENT cancellations, it is not a permanent
        // ban: a provider fault (5xx/timeout/4xx) must leave the booking
        // cancellable, otherwise the order is wedged on `dispatched` forever —
        // no cancel (the guard 409s) and no rebook (the binding is still active).
        // Released ONLY while the guard still names THIS booking, so a newer
        // attempt that took it over is never de-serialized by a stale failure.
        await releaseShadowfaxCancelGuard(guardOrderId, guardProvider);
        throw cancelErr;
      }
      try {
        await markShadowfaxRemoteCancelled(guardOrderId, guardProvider);
      } catch (markErr: any) {
        console.warn(
          `[Dispatch] markShadowfaxRemoteCancelled failed after ${guardLabel} cancel for order ${orderId}; retrying once:`,
          markErr?.message || markErr
        );
        try {
          await markShadowfaxRemoteCancelled(guardOrderId, guardProvider);
        } catch (retryErr: any) {
          console.error(
            `[Dispatch] CRITICAL: ${guardLabel} remote cancel succeeded for order ${orderId} (${guardOrderId}) but persisting remoteCancelled failed twice — proceeding to finalize so retry does not double-cancel:`,
            retryErr?.message || retryErr
          );
        }
      }
    }
  }

  const buildCancelPayload = (d: any, p: ProviderId | null, nowConfirmed: boolean, cleanupOnly: boolean) => {
    const releasedProviderOrderId =
      d?.dispatchOrderId ?? d?.porterOrderId ?? d?.borzoOrderId ?? d?.shadowfaxOrderId ?? null;
    const pendingCancel: PendingDispatchCancel = nowConfirmed
      ? {
          ...buildPendingCancelWrite({
            provider: p,
            providerOrderId: releasedProviderOrderId != null ? String(releasedProviderOrderId) : null,
            reason: "staff_cancelled",
            requestedBy: staffName || "Branch Staff",
          }),
          state: "confirmed",
          providerCanCancel: true,
          confirmedAt: FieldValue.serverTimestamp(),
          confirmedBy: "provider_cancel",
          staffActionRequired: null,
        }
      : buildPendingCancelWrite({
          provider: p,
          providerOrderId: releasedProviderOrderId != null ? String(releasedProviderOrderId) : null,
          reason: "staff_cancelled",
          requestedBy: staffName || "Branch Staff",
        });
    if (cleanupOnly) {
      // P1-E cleanup lane: the order is ALREADY cancelled, so the only truth
      // this call may write is the outcome of the remote rider cancellation.
      // Rewriting deliveryStatus/dispatchStatus/needsRebook here would reopen a
      // closed order and re-arm the rebook worker.
      return {
        dispatchPendingCancel: pendingCancel,
        dispatchProviderCancel: nowConfirmed ? "confirmed" : "manual-required",
        dispatchCancelAlert: null,
        ...(nowConfirmed ? { dispatchCancelPending: null } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      };
    }
    return {
      deliveryStatus: "rider_cancelled",
      dispatchStatus: "cancelled_by_store",
      dispatchProviderCancel: nowConfirmed ? "confirmed" : "manual-required",
      ...(nowConfirmed ? { dispatchCancelPending: null } : {}),
      // P1-D: the durable, staff-visible record of an UNPROVEN remote
      // cancellation. It keeps the order owned here so no replacement rider can
      // be booked until a provider callback, a successful provider cancel, or a
      // recorded staff confirmation resolves it.
      dispatchPendingCancel: pendingCancel,
      needsRebook: true,
      // Staff-initiated cancel: the auto-rebook worker must NEVER re-dispatch
      // this one (only carrier_cancelled / dispatch_failed triggers auto-rebook).
      rebookTrigger: "staff_cancelled",
      riderCancellationReason: nowConfirmed ? `Booking cancelled by ${staffName || "Branch Staff"}` : `Booking cancelled by ${staffName || "Branch Staff"} — confirm the cancellation in the ${p || "provider"} dashboard`,
      cancelledBy: staffName || "Branch Staff",
      cancelledAt: FieldValue.serverTimestamp(),
      // LOCAL release only for providers without a proven cancel API: retire the
      // active binding into released history so a late provider callback parks
      // for reconciliation instead of mutating an order the branch has already
      // released. The history is what proves the booking was real.
      ...buildReleasedBindingWrite(d, "staff_cancelled", staffName || "Branch Staff"),
      updatedAt: FieldValue.serverTimestamp(),
      ...(p === "porter"
        ? {
            porterDispatchStatus: "cancelled_by_store",
            porterProviderCancel: "manual-required",
          }
        : {}),
    };
  };

  // Finalize. For Shadowfax the remote cancel has ALREADY succeeded (and is
  // persisted in the guard as remoteCancelled:true) before this block runs.
  // A non-success exit must NOT erase that fact: while the same booking is
  // still active the guard is kept as a remote-cancelled marker so the retry
  // skips the provider call and only re-runs finalize; if the binding is no
  // longer live the guard is released so it cannot wedge a later cancel.
  // Success clears the guard inside its own payload.
  try {
  if (db && typeof (db as any).runTransaction === "function") {
    const outcome: any = await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(orderDoc.ref);
      const d = (fresh.exists ? fresh.data() : undefined) as any;
      if (!d) return { missing: true as const };
      if (caller) await assertOrderBranchAccess(caller, d);

      // Re-checked on fresh snapshot: concurrent DELIVERED must lock cancel —
      // except the cleanup lane, where the order is already cancelled and only
      // its live booking is being released.
      const terminal = terminalDeliveryStatus(d);
      if (terminal && !(cleanupOnly && isCancelledOrder(d) && isActiveDispatch(d))) {
        return { terminal };
      }

      if (!isActiveDispatch(d)) return { notActive: true as const };

      if ((remoteShadowfaxId === null && d.dispatchProvider === "shadowfax") ||
          (remoteShadowfaxId !== null && (d.dispatchProvider !== "shadowfax" || String(d.dispatchOrderId || d.shadowfaxOrderId || "") !== remoteShadowfaxId)) ||
          (remoteBorzoId !== null && (d.dispatchProvider !== "borzo" || String(d.dispatchOrderId || d.borzoOrderId || "") !== remoteBorzoId))) {
        return { bindingChanged: true as const };
      }

      const provider: ProviderId | null =
        (d.dispatchProvider as ProviderId) || (d.porterOrderId ? "porter" : null);

      const payload = buildCancelPayload(d, provider, remoteShadowfaxId !== null || remoteBorzoId !== null, cleanupOnly);
      tx.set(orderDoc.ref, payload, { merge: true });
      return { ok: true as const, provider, pendingCancel: payload.dispatchPendingCancel };
    });

    if (outcome?.missing) throw orderMissingError(orderId);
    if (outcome?.terminal) throw terminalError(outcome.terminal);
    if (outcome?.bindingChanged) {
      const err: any = new Error("Dispatch binding changed during Shadowfax cancellation; reconcile before retrying");
      err.statusCode = 409;
      err.code = "DISPATCH_BINDING_CHANGED";
      throw err;
    }
    if (outcome?.notActive) {
      const err: any = new Error("No active dispatch to cancel for this order.");
      err.statusCode = 409;
      err.code = "NOTHING_TO_CANCEL";
      throw err;
    }
    if (!outcome?.ok) throw new Error("dispatchCancel: unrecognised transaction outcome");

    const staffAction = manualCancelInstruction(
      outcome.provider ?? null,
      outcome.pendingCancel?.providerOrderId ?? null
    );
    const remoteConfirmed =
      outcome.provider === "shadowfax" ||
      (outcome.provider === "borzo" && remoteBorzoId !== null);
    return {
      success: true,
      orderId,
      provider: outcome.provider,
      providerCancel: remoteConfirmed ? "confirmed" : "manual-required",
      pendingCancel: pendingCancelSummary(outcome.pendingCancel),
      ...(remoteConfirmed ? {} : { staffActionRequired: staffAction }),
      message:
        remoteConfirmed
          ? outcome.provider === "borzo"
            ? "Borzo confirmed cancellation."
            : "Shadowfax confirmed cancellation."
          : outcome.provider === "porter"
          ? "Local booking released. Confirm the cancellation in the Porter enterprise dashboard — no provider cancel API is documented. No replacement rider will be booked until it is confirmed."
          : "Local dispatch released. Confirm the cancellation in the provider dashboard — no provider cancel API is documented. No replacement rider will be booked until it is confirmed.",
    };
  }

  // Fallback for Firestore shims without transactions (tests)
  const provider: ProviderId | null =
    (order.dispatchProvider as ProviderId) || (order.porterOrderId ? "porter" : null);

  const latest = await orderDoc.ref.get();
  const fresh = latest.exists ? latest.data() : null;
  const freshTerminal = terminalDeliveryStatus(fresh);
  if (!fresh || (fresh.dispatchProvider || null) !== (order.dispatchProvider || null) ||
      String(fresh.dispatchOrderId || fresh.porterOrderId || "") !== String(order.dispatchOrderId || order.porterOrderId || "") ||
      (remoteBorzoId !== null && String(fresh.dispatchOrderId || fresh.borzoOrderId || "") !== remoteBorzoId) ||
      !isActiveDispatch(fresh) ||
      (freshTerminal && !(cleanupOnly && isCancelledOrder(fresh)))) {
    const err: any = new Error("Dispatch binding changed before cancellation");
    err.statusCode = 409;
    err.code = "DISPATCH_BINDING_CHANGED";
    throw err;
  }
  if (caller) await assertOrderBranchAccess(caller, fresh);
  const fallbackRemoteConfirmed =
    remoteShadowfaxId !== null || (provider === "borzo" && remoteBorzoId !== null);
  const payload = buildCancelPayload(fresh, provider, fallbackRemoteConfirmed, cleanupOnly);
  await orderDoc.ref.set(payload, { merge: true });

  return {
    success: true,
    orderId,
    provider,
    providerCancel: fallbackRemoteConfirmed ? "confirmed" : "manual-required",
    pendingCancel: pendingCancelSummary(payload.dispatchPendingCancel),
    ...(fallbackRemoteConfirmed
      ? {}
      : {
          staffActionRequired: manualCancelInstruction(
            provider,
            payload.dispatchPendingCancel.providerOrderId
          ),
        }),
    message:
      fallbackRemoteConfirmed
        ? provider === "borzo"
          ? "Borzo confirmed cancellation."
          : "Shadowfax confirmed cancellation."
        : provider === "porter"
        ? "Local booking released. Confirm the cancellation in the Porter enterprise dashboard — no provider cancel API is documented. No replacement rider will be booked until it is confirmed."
        : "Local dispatch released. Confirm the cancellation in the provider dashboard — no provider cancel API is documented. No replacement rider will be booked until it is confirmed.",
  };
  } catch (finalizeErr) {
    // Non-success exit AFTER the guard was set and the remote cancel
    // succeeded: settle the guard conditionally so a retry on the same live
    // booking keeps the remoteCancelled fact (no second provider cancel) while
    // a stale/other-booking guard is never cleared or overwritten.
    if (remoteShadowfaxId !== null) {
      await settleShadowfaxCancelGuardAfterFinalizeFailure(remoteShadowfaxId);
    } else if (remoteBorzoId !== null) {
      await settleShadowfaxCancelGuardAfterFinalizeFailure(remoteBorzoId, "borzo");
    }
    throw finalizeErr;
  }
}

// ---------------------------------------------------------------------------
// Staff confirmation of a dashboard cancellation (P1-D)
// ---------------------------------------------------------------------------

export interface ConfirmManualDispatchCancelParams {
  orderId: string;
  staffName?: string;
  /** Free-text reference the staff member kept (dashboard cancel id, etc.). */
  note?: string;
  caller?: StaffCaller;
}

/**
 * POST /dispatch/cancel/confirm: staff state that they cancelled the released
 * booking in the provider's own dashboard.
 *
 * This releases an unconfirmed P1-D block after a human cancelled the released
 * booking in the provider's dashboard (Porter and legacy non-live/manual-id
 * Borzo releases land here; live numeric-id Borzo API bookings already attempt
 * remote `cancel-order` in `dispatchCancel` and only leave an unconfirmed record
 * when remote cancel did not run). It is deliberately NOT automatic: for a
 * manual release the block exists because we do not know whether a rider is
 * still live, and only a human who saw the dashboard can answer that. The
 * confirmation records WHO and WHEN, plus an optional note, so the audit trail
 * is complete.
 *
 * Idempotent: re-confirming an already-confirmed record returns `reused: true`
 * without rewriting the who/when (a second tap must not rewrite history).
 */
export async function confirmManualDispatchCancel(
  params: ConfirmManualDispatchCancelParams
): Promise<any> {
  const { orderId, staffName, caller } = params;
  const note = typeof params.note === "string" ? params.note.trim().slice(0, 300) : "";
  const orderRef = db.collection("orders").doc(orderId);

  const decide = async (d: any) => {
    if (!d) return { missing: true as const };
    if (caller) await assertOrderBranchAccess(caller, d);
    const record = d.dispatchPendingCancel;
    if (!record || typeof record !== "object") return { noPending: true as const };
    if (record.state === "confirmed") return { alreadyConfirmed: true as const, record };
    return { ok: true as const, record: record as PendingDispatchCancel };
  };

  let outcome: any;
  if (db && typeof (db as any).runTransaction === "function") {
    outcome = await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(orderRef);
      const decision: any = await decide(snap.exists ? snap.data() : undefined);
      if (decision.ok) {
        const confirmed = buildPendingCancelConfirmation(
          decision.record,
          "staff_confirmation",
          staffName || "Branch Staff",
          note || null
        );
        tx.set(
          orderRef,
          {
            dispatchPendingCancel: confirmed,
            // The order is now safe to replace: the block was the only reason
            // a rebook was refused, so keep needsRebook intact for the walk.
            dispatchProviderCancel: "confirmed-by-staff",
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return { ...decision, confirmed };
      }
      return decision;
    });
  } else {
    const snap = await orderRef.get();
    const decision: any = await decide(snap.exists ? snap.data() : undefined);
    if (decision.ok) {
      const confirmed = buildPendingCancelConfirmation(
        decision.record,
        "staff_confirmation",
        staffName || "Branch Staff",
        note || null
      );
      await orderRef.set(
        {
          dispatchPendingCancel: confirmed,
          dispatchProviderCancel: "confirmed-by-staff",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      outcome = { ...decision, confirmed };
    } else {
      outcome = decision;
    }
  }

  if (outcome?.missing) throw orderMissingError(orderId);
  if (outcome?.noPending) {
    const err: any = new Error(
      "This order has no unconfirmed courier cancellation to confirm."
    );
    err.statusCode = 409;
    err.code = "DISPATCH_CANCEL_NOT_PENDING";
    throw err;
  }
  const record: PendingDispatchCancel = outcome.confirmed ?? outcome.record;
  return {
    success: true,
    orderId,
    provider: record?.provider ?? null,
    providerOrderId: record?.providerOrderId ?? null,
    pendingCancel: pendingCancelSummary(record),
    reused: outcome.alreadyConfirmed === true,
  };
}

/** Exposed for tests/tools: distance helper parity with the radius gate. */
export function dispatchDistanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  return calculateHaversineDistanceKm(a.lat, a.lng, b.lat, b.lng);
}
