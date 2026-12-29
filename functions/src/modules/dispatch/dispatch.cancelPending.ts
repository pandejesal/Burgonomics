import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import type { ProviderId } from "./types";

/**
 * Durable record of a local release whose REMOTE cancellation is not proven.
 *
 * WHY. `dispatchCancel` cancels remotely first for Shadowfax and for live
 * numeric-id Borzo API bookings (`cancelBorzoOrder`); for those the local
 * release settles AFTER provider confirmation and writes a `confirmed` record
 * with `providerCanCancel: true`. For bookings without a confirmed remote
 * cancel — Porter (dashboard only), non-live/non-numeric/manual-paste/in-house
 * Borzo IDs, or legacy local releases — it also settles the order `rider_cancelled`
 * + `needsRebook: true` and retires the binding into `dispatchReleasedBindings`
 * so a late callback parks instead of mutating the order. That left the order
 * looking "ready to rebook" while the courier may still have a rider on the
 * road: pressing Rebook booked a second rider for one delivery.
 *
 * The record below is the missing ownership link. While it is un-confirmed,
 * every replacement dispatch is refused. It is cleared ONLY by evidence:
 *   - a provider cancellation callback for that exact booking,
 *   - a successful provider cancel call (Shadowfax, or Borzo in `dispatchCancel`), or
 *   - an explicit staff confirmation that the dashboard cancel was done.
 *
 * States:
 *   pending         — a provider cancel call is owed/being retried (Shadowfax).
 *   manual_required — remote cancel not run/applicable for this booking; staff
 *                     must cancel in the dashboard (`providerCanCancel: false`).
 *   dead_lettered   — retries exhausted; still blocking, now escalated.
 *   confirmed       — the remote cancellation is proven; replacement allowed.
 *
 * Every field is always written, `null` instead of `undefined`: Firestore
 * rejects `undefined` anywhere inside a write payload, including a nested map.
 */

export type PendingCancelState = "pending" | "manual_required" | "dead_lettered" | "confirmed";

export type PendingCancelReason = "staff_cancelled" | "order_cancelled" | "carrier_cancelled";

export type PendingCancelConfirmation =
  | "provider_cancel"
  | "provider_webhook"
  | "staff_confirmation";

export interface PendingDispatchCancel {
  provider: ProviderId | null;
  providerOrderId: string | null;
  reason: PendingCancelReason;
  state: PendingCancelState;
  /**
   * True when remote cancellation is handled by the provider-cancel path
   * (Shadowfax) or — overridden by `dispatchCancel` — a remote cancel has been
   * confirmed (Shadowfax or Borzo). Manual-required releases write `false`.
   */
  providerCanCancel: boolean;
  requestedAt: any;
  requestedBy: string;
  attempts: number;
  lastAttemptAt: any;
  lastError: string | null;
  confirmedAt: any;
  confirmedBy: PendingCancelConfirmation | null;
  confirmedByName: string | null;
  /** Staff note recorded with a manual confirmation (dashboard reference). */
  confirmedNote: string | null;
  /** Staff-facing instruction while un-confirmed; null once resolved. */
  staffActionRequired: string | null;
}

/** States that still own the order and block a replacement dispatch. */
const BLOCKING_STATES: readonly PendingCancelState[] = [
  "pending",
  "manual_required",
  "dead_lettered",
];

export function providerDashboardLabel(provider: ProviderId | null): string {
  if (provider === "borzo") return "Borzo dashboard";
  if (provider === "porter") return "Porter enterprise dashboard";
  if (provider === "shadowfax") return "Shadowfax dashboard";
  return "provider dashboard";
}

/**
 * True when the generic durable pending-cancel worker (`buildPendingCancelWrite`
 * defaults and `recordAndAttemptProviderCancel`) can cancel remotely itself.
 * That worker's remote call is Shadowfax's `PUT /api/v2/orders/{id}/cancel/`
 * only — do NOT return `true` for Borzo here, or a Borzo record would fall into
 * the Shadowfax cancel branch and a manual Borzo release would be mislabeled
 * `providerCanCancel: true`. Borzo remote cancel (`POST /api/business/1.8/cancel-order`)
 * runs synchronously inside `dispatchCancel`, which overrides `state: "confirmed"`
 * and `providerCanCancel: true` on success; Borzo's manual-required fallback
 * keeps `providerCanCancel: false` from `buildPendingCancelWrite`.
 */
export function providerCanCancelRemotely(provider: ProviderId | null): boolean {
  return provider === "shadowfax";
}

export function manualCancelInstruction(
  provider: ProviderId | null,
  providerOrderId: string | null
): string {
  const booking = providerOrderId ? `booking ${providerOrderId}` : "the booking";
  return (
    `Cancel ${booking} in the ${providerDashboardLabel(provider)}, then confirm the ` +
    `cancellation (POST /dispatch/cancel/confirm). Booking another rider before that ` +
    `would put two riders on this order.`
  );
}

/**
 * The booking the order CURRENTLY owns, as (provider, providerOrderId) pairs:
 * the normalized dispatch binding plus each per-provider alias still set.
 * A local release retires all of these to null, so a released order has no
 * current booking here and its pending-cancel record still blocks.
 */
function currentBookingCandidates(order: any): Array<{ provider: string; providerOrderId: unknown }> {
  const candidates: Array<{ provider: string; providerOrderId: unknown }> = [];
  const provider = typeof order?.dispatchProvider === "string" ? order.dispatchProvider : "";
  const dispatchOrderId = order?.dispatchOrderId;
  if (provider && dispatchOrderId != null && String(dispatchOrderId) !== "") {
    candidates.push({ provider, providerOrderId: dispatchOrderId });
  }
  const aliases: Array<[string, unknown]> = [
    ["porter", order?.porterOrderId],
    ["borzo", order?.borzoOrderId],
    ["shadowfax", order?.shadowfaxOrderId],
  ];
  for (const [aliasProvider, aliasId] of aliases) {
    if (aliasId != null && String(aliasId) !== "") {
      candidates.push({ provider: aliasProvider, providerOrderId: aliasId });
    }
  }
  return candidates;
}

export function pendingCancelBlocking(order: any): PendingDispatchCancel | null {
  const record = order?.dispatchPendingCancel;
  if (!record || typeof record !== "object") return null;
  if (!BLOCKING_STATES.includes(record.state)) return null;
  // Stale-record guard: ownership is per-BOOKING. If the order is already live
  // on a different booking (a rebook landed, e.g. through a lane that did not
  // rewrite this record), the old record no longer owns the order and must not
  // block it forever. A released order has no current booking (all binding
  // fields retired to null), so it still blocks exactly as before.
  const candidates = currentBookingCandidates(order);
  if (
    candidates.length > 0 &&
    !candidates.some((c) => pendingCancelMatchesBooking(record, c.provider, c.providerOrderId))
  ) {
    return null;
  }
  return record as PendingDispatchCancel;
}

/** Serializable copy for API error bodies (timestamps stay as-is). */
export function pendingCancelSummary(record: PendingDispatchCancel): Record<string, any> {
  return {
    provider: record.provider ?? null,
    providerOrderId: record.providerOrderId ?? null,
    reason: record.reason,
    state: record.state,
    requestedBy: record.requestedBy ?? null,
    attempts: typeof record.attempts === "number" ? record.attempts : 0,
    lastError: record.lastError ?? null,
    staffActionRequired: record.staffActionRequired ?? null,
  };
}

/**
 * The single refusal every replacement dispatch returns. It carries the machine
 * code, the record (so the Partner app can render the exact reason), and copy
 * that names the provider dashboard and the confirm endpoint.
 */
export function dispatchCancelUnconfirmedError(record: PendingDispatchCancel): any {
  const provider = record.provider ?? null;
  const label = providerDashboardLabel(provider);
  let message: string;
  if (record.state === "pending") {
    message =
      `The ${label.replace(" dashboard", "")} cancellation for booking ` +
      `${record.providerOrderId || "?"} is still unconfirmed` +
      (record.attempts > 0 ? ` (attempt ${record.attempts})` : "") +
      ` — a rider may still be on the way. No replacement rider will be booked ` +
      `until the provider confirms it.`;
  } else if (record.state === "dead_lettered") {
    message =
      `The ${label.replace(" dashboard", "")} cancellation for booking ` +
      `${record.providerOrderId || "?"} could not be confirmed automatically. ` +
      `Cancel it in the ${label} and confirm it (POST /dispatch/cancel/confirm) ` +
      `before booking another rider — two riders on one order is worse than a delay.`;
  } else {
    message =
      `Booking ${record.providerOrderId || "?"} was released locally but was never ` +
      `confirmed cancelled with ${label.replace(" dashboard", "")} — remote cancellation unconfirmed. ` +
      `Cancel it in the ${label} and confirm it (POST /dispatch/cancel/confirm). ` +
      `Booking another rider now would put two riders on this order.`;
  }
  const err: any = new Error(message);
  err.statusCode = 409;
  err.code = "DISPATCH_CANCEL_UNCONFIRMED";
  err.pendingCancel = pendingCancelSummary(record);
  err.staffActionRequired =
    record.staffActionRequired || manualCancelInstruction(provider, record.providerOrderId);
  return err;
}

export interface PendingCancelWriteParams {
  provider: ProviderId | null;
  providerOrderId: string | null;
  reason: PendingCancelReason;
  requestedBy: string;
  state?: PendingCancelState;
  lastError?: string | null;
}

/** The write payload for a NEW un-confirmed record (all fields defined). */
export function buildPendingCancelWrite(
  params: PendingCancelWriteParams
): PendingDispatchCancel {
  const provider = params.provider ?? null;
  const providerOrderId = params.providerOrderId ?? null;
  const state: PendingCancelState =
    params.state ?? (providerCanCancelRemotely(provider) ? "pending" : "manual_required");
  return {
    provider,
    providerOrderId,
    reason: params.reason,
    state,
    providerCanCancel: providerCanCancelRemotely(provider),
    requestedAt: FieldValue.serverTimestamp(),
    requestedBy: params.requestedBy || "Branch Staff",
    attempts: 0,
    lastAttemptAt: null,
    lastError: params.lastError ?? null,
    confirmedAt: null,
    confirmedBy: null,
    confirmedByName: null,
    confirmedNote: null,
    staffActionRequired:
      providerCanCancelRemotely(provider) ? null : manualCancelInstruction(provider, providerOrderId),
  };
}

/** The write payload for a CONFIRMED record. `record` is the pre-read value. */
export function buildPendingCancelConfirmation(
  record: PendingDispatchCancel,
  confirmedBy: PendingCancelConfirmation,
  confirmedByName: string | null,
  confirmedNote: string | null = null
): PendingDispatchCancel {
  return {
    ...record,
    state: "confirmed",
    confirmedAt: FieldValue.serverTimestamp(),
    confirmedBy,
    confirmedByName: confirmedByName ?? null,
    confirmedNote: confirmedNote ?? null,
    staffActionRequired: null,
  };
}

/**
 * True when this record names the booking the provider just reported. Compared
 * on the normalized pair so `12` / `"12"` / `"0012"` are the same booking (the
 * same rule the webhook ownership proof uses).
 */
export function pendingCancelMatchesBooking(
  record: PendingDispatchCancel | null,
  provider: string,
  providerOrderId: unknown
): boolean {
  if (!record) return false;
  if (record.state === "confirmed") return false;
  if ((record.provider || "") !== provider) return false;
  const expected = normalizeBookingId(record.providerOrderId);
  const actual = normalizeBookingId(providerOrderId);
  if (!expected || !actual) return false;
  return expected === actual;
}

function normalizeBookingId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = typeof value === "string" ? value.trim() : String(value);
  if (!s) return null;
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, "") : s;
}

/**
 * Records provider evidence that a released booking is cancelled. Deliberately
 * touches ONLY `dispatchPendingCancel`: the order's delivery/status fields stay
 * exactly as they are (a released booking's callback never mutates the order).
 * Returns true when a record was confirmed.
 */
export async function confirmPendingCancelFromProvider(
  orderId: string,
  provider: string,
  providerOrderId: unknown,
  confirmedBy: PendingCancelConfirmation,
  expectedProviderOrderId?: string | null
): Promise<boolean> {
  try {
    const orderRef = db.collection("orders").doc(orderId);
    // Read-match-write must be atomic: a non-transactional read here would
    // clobber a concurrent retry/staff/new-cancel write to the whole
    // dispatchPendingCancel map when the confirmation lands. Firestore
    // retries the transaction on contention, re-running this fresh check.
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      if (!snap.exists) return false;
      const order = (snap.data() || {}) as any;
      const record = order.dispatchPendingCancel;
      // The evidence is the booking the PROVIDER reported cancelled. It must
      // match THIS record; an expected id that merely agrees with the record
      // (while the reported booking is a different one) is the caller's
      // expectation, not provider proof, and must never confirm it — that
      // would free the order while the recorded rider may still be live.
      // When an expected id is supplied it must ALSO match, so evidence and
      // expectation have to agree with the record together.
      if (!pendingCancelMatchesBooking(record, provider, providerOrderId)) return false;
      if (
        expectedProviderOrderId != null &&
        !pendingCancelMatchesBooking(record, provider, expectedProviderOrderId)
      ) {
        return false;
      }
      if ((order.dispatchPendingCancel?.state || "") === "confirmed") return false;
      tx.set(
        orderRef,
        {
          dispatchPendingCancel: buildPendingCancelConfirmation(
            order.dispatchPendingCancel as PendingDispatchCancel,
            confirmedBy,
            null
          ),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return true;
    });
  } catch (err: any) {
    console.warn(
      `[Dispatch Cancel] could not record provider confirmation for order ${orderId}:`,
      err?.message || err
    );
    return false;
  }
}
