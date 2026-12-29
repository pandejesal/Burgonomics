import { randomUUID } from "node:crypto";
import { settlementCaptureUnknown, isProviderConfirmedCapture, isManuallyConfirmedCapture } from "../settlements/settlementMath";
import { COMPLETED_STATUS_CODES, CANCELLED_STATUS_CODES } from "../orders/orderStatus";
import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import { captureErrorSnapshot } from "../../core/errors";
import {
  dedupeDocIds,
  getAllDocs,
  snapshotsById,
  type DocumentSnapshotLike,
} from "../../core/utils/firestoreBatchReads";
import {
  GATEWAY_PENDING_REFUND_DETAIL,
  refundUnfulfillableCapture,
} from "./lateCaptureRefund";
import { buildTerminalCaptureParkPayload } from "./reconciliation";
import {
  autoRefundSecondCapture,
  type DuplicateCaptureRefundState,
} from "./duplicateCaptureRefund";
import {
  assertOutletOpenForOnlineOrders,
  isStorefrontOpen,
  STORE_CLOSED,
} from "./outletStatus";
import { effectiveStockValue } from "../products/stockFields";

/**
 * One guarded FIRST-CAPTURE path, shared by the two channels that can confirm a
 * capture (client `verifyPayment` and the authoritative `payment.captured`
 * webhook).
 *
 * Why it is a LOCK and not a hint. The previous version let a racing sibling
 * read "not first" and go straight on to confirm and ring the KOT while the
 * owner was still deciding availability; when the owner then refunded, the
 * customer got food AND a refund. So the decision is written down on the order
 * (`captureFulfillment`) and BOTH confirmation transactions refuse to confirm
 * unless that record says `fulfillable` for THIS payment:
 *
 *   checking       → someone is deciding. Nobody may confirm.
 *   fulfillable    → confirmed by the owner. Safe to confirm (idempotent).
 *   refunded       → the capture was compensated. NEVER confirm, never KOT.
 *   refund_failed  → compensation was attempted and failed. NEVER confirm;
 *                    park for a human and make the provider retry.
 *
 * A crashed owner is recoverable: `checking` carries a lease (`atMs`), and a
 * stale lease is taken over by the next caller. The channel that finds a live
 * `checking` lease returns a RETRYABLE signal (webhook: non-2xx so Razorpay
 * redelivers; verify: 202) instead of confirming.
 *
 * An unreadable catalogue is an OUTAGE, never proof of unavailability: only a
 * product document whose canonical availability triplet ANDs to false
 * (`effectiveStockValue`, so a staff 86 in any sibling flag counts) is
 * refunded. The same rule applies to the outlet: the canonical open state is
 * re-checked at capture, and only a PROVEN close (never a missing/unreadable
 * storefront) compensates the capture, with reason `branch_closed`.
 */

export type CaptureFulfillmentState =
  | "checking"
  | "fulfillable"
  /** Refund decided; POST may or may not have left. Recoverable, never final. */
  | "refund_pending"
  | "refunded"
  /** Transient automatic-refund failure. RETRYABLE, not a terminal verdict. */
  | "refund_failed"
  /**
   * The attempt budget is spent: money is still owed but automation has stopped.
   * Excluded from the retry lanes and monitored separately, so it neither
   * retries forever nor blocks the scan for the refunds behind it. NEVER
   * confirmable and never auto-retried; a human settles it.
   */
  | "refund_exhausted";

export interface CaptureFulfillmentRecord {
  state: CaptureFulfillmentState;
  paymentId: string;
  atMs: number;
  /** Attempt counter shared by the capture path and the recovery job. */
  attempts?: number;
  /** Last known refund detail (gateway error / item list). */
  detail?: string;
  /**
   * Gateway refund id of an ACCEPTED-but-unsettled (`pending`) refund, written
   * by the refund lane (`lateCaptureRefund.ts`). Its presence is how a resume
   * knows the lane is probing a live gateway refund — a no-op replay — rather
   * than making a new refund attempt.
   */
  refundId?: string;
  /**
   * Fencing token of the CURRENT claim owner (`claimGate` / resume lease).
   * Only the holder may write the gate state; a takeover mints a new token,
   * so a slow previous owner can no longer overwrite the takeover's verdict.
   */
  capturedClaimToken?: string;
  capturedClaimedAtMs?: number;
  /** Why a compensation was decided ("item_unavailable" / "branch_closed"). */
  reason?: string;
  /** Last gateway error text while a refund keeps failing. */
  lastError?: string;
}

/**
 * Which capture a compensation record belongs to.
 *
 * `payment`         — the record is for the payment that just presented itself,
 *                     so its `refunded`/`refund_pending` state describes THIS
 *                     capture.
 * `foreign_capture` — the record belongs to a DIFFERENT capture of the same
 *                     order (a second capture landed after the first one was
 *                     compensated). This capture is refunded automatically in
 *                     full to its OWN payment id (`autoRefundSecondCapture`)
 *                     when gateway proof passes, and only parked for manual
 *                     refund when that fails or is unprovable. Nothing in the
 *                     FIRST capture's record proves anything about THIS one,
 *                     so `refundProven` is true ONLY when THIS payment's own
 *                     refund is gateway-`processed`, and its coupon slot is
 *                     still never released as an order-terminal refund.
 */
export type CaptureCompensationProvenance = "payment" | "foreign_capture";

export type CaptureFulfillmentOutcome =
  /**
   * Nothing to decide: the order is already confirmed/later/terminal, or the
   * document is gone. Confirmation logic (which suppresses replays) decides.
   */
  | { outcome: "already_confirmed" }
  /** Duty to decide is OURS: proceed (the record says fulfillable). */
  | { outcome: "fulfillable" }
  /** Another channel is deciding right now: DO NOT confirm; retry. */
  | { outcome: "pending" }
  /**
   * A compensation was recorded for this order: NEVER confirm.
   *
   * `provenance` says WHICH capture it describes, and `refundProven` is the one
   * field a caller may use to decide whether money for THIS payment actually
   * went back. A foreign second capture is `refundProven: true` ONLY when its
   * own dedicated auto-refund reached gateway `processed` (never for `pending`
   * and never from the first capture's `refunded` record). Coupon release must
   * still be gated on `provenance === "payment"` (or the coupon's own owner).
   */
  | {
      outcome: "already_compensated";
      state: CaptureFulfillmentState;
      provenance: CaptureCompensationProvenance;
      /** TRUE only for THIS payment's proven gateway-`processed` refund. */
      refundProven: boolean;
      /** Present for `foreign_capture`: outcome of this payment's auto-refund. */
      foreignRefundState?: DuplicateCaptureRefundState;
      /** Present for `foreign_capture`: gateway refund id when known. */
      foreignRefundId?: string | null;
    }
  | { outcome: "refunded"; refundId: string; reused: boolean }
  /**
   * The gateway ACCEPTED the compensation refund but has not settled it. The
   * gate stays `refund_pending` (never `refund_failed`): not confirmable, not
   * a failure, and resumable when the pending refund settles or fails.
   */
  | { outcome: "refund_pending"; refundId?: string; detail: string }
  | { outcome: "refund_failed"; detail: string }
  /** Budget spent: automation stopped, money still owed, a human owns it. */
  | { outcome: "refund_exhausted" };

/**
 * Codes at or past CONFIRMED: the order is already committed, so a capture must
 * not re-decide fulfilment. Derived from the ONE canonical completed family
 * (orderStatus.ts) plus the explicit in-flight/cancellation extras, so a new
 * fulfilled code is "confirmed or later" the moment it is declared.
 */
export function deriveConfirmedOrLater(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>([
    "CONFIRMED",
    "PREPARING",
    "READY",
    "READY_FOR_PICKUP",
    "READY_TO_SERVE",
    "OUT_FOR_DELIVERY",
    "IN_TRANSIT",
    ...completedCodes,
    ...CANCELLED_STATUS_CODES,
    "REFUNDED",
  ]);
}

export const CONFIRMED_OR_LATER: ReadonlySet<string> = Object.freeze(
  deriveConfirmedOrLater()
);

/** How long one channel may hold the decision before a takeover is allowed. */
export const CAPTURE_GATE_LEASE_MS = 5 * 60_000;

/**
 * Attempts before the recovery job stops retrying and raises a HIGH alert.
 * Small on purpose: a refund that fails this many times needs a human, and a
 * silent infinite retry is exactly the failure mode this lane exists to end.
 */
export const CAPTURE_GATE_MAX_ATTEMPTS = 5;

/**
 * How long past its lease a `refund_pending`/`refund_failed`/`checking` gate
 * may sit before the scheduled recovery job takes it over. Longer than the
 * per-doc lease so a live channel is never raced by the job.
 */
export const CAPTURE_RECOVERY_AFTER_MS = 10 * 60_000;

/**
 * Backoff before retrying a KNOWN-FAILED refund. Deliberately ZERO: a gateway
 * failure means nothing is in flight, the caller already waits a full scheduler
 * tick (5 minutes) between attempts, and the attempt budget — not a timer — is
 * what stops a runaway lane. A non-zero value here would only delay recovery
 * for no safety gain.
 */
export const CAPTURE_REFUND_RETRY_BACKOFF_MS = 0;

/**
 * The order's lifecycle code, upper-cased, read from BOTH storage shapes —
 * a bare code string (`status: "CANCELLED"`) and the canonical object
 * (`status: { code: "CANCELLED" }`). Both shapes exist in this datastore, and a
 * reader that only looks at `status.code` treats a string-typed document as
 * "no status", silently skipping the terminal branch it was written for.
 */
export function orderStatusCode(order: any): string {
  const raw = typeof order?.status === "string" ? order.status : order?.status?.code;
  return String(raw || "").toUpperCase();
}

/**
 * Lifecycle codes that mean the sale will never be cooked or delivered.
 *
 * Deliberately code-based rather than `status.terminal`: DELIVERED / COMPLETED
 * are terminal too, and THEIR coupon was earned — a commit there is correct.
 * This is the "no sale" family, NOT the completed family: never merge it with
 * `COMPLETED_STATUS_CODES` (orderStatus.ts).
 */
export const TERMINAL_ORDER_CODES: ReadonlySet<string> = new Set([
  ...CANCELLED_STATUS_CODES,
  "REFUNDED",
]);

/** True when the order's LIFECYCLE ended without a sale (cancelled/refunded). */
export function isTerminalOrderStatus(order: any): boolean {
  return TERMINAL_ORDER_CODES.has(orderStatusCode(order));
}

/** Has this order already been confirmed (or moved past confirming)? */
export function isOrderConfirmedOrLater(order: any): boolean {
  const code = orderStatusCode(order);
  return (
    order?.paymentStatus === "completed" ||
    CONFIRMED_OR_LATER.has(code) ||
    order?.status?.terminal === true ||
    order?.terminal === true
  );
}

/**
 * Lifecycle-only variant: CONFIRMED/PREPARING/…/terminal, ignoring
 * `paymentStatus`.
 *
 * Compensation stamps `paymentStatus: "completed"` on the order (it must, so
 * refund accounting can prove what it is refunding), which makes the broader
 * check above say "already confirmed" for an order that was never confirmed.
 * Every path that must still SEE a compensation state has to use this one.
 */
export function isOrderLifecycleConfirmedOrLater(order: any): boolean {
  const code = orderStatusCode(order);
  return (
    CONFIRMED_OR_LATER.has(code) ||
    order?.status?.terminal === true ||
    order?.terminal === true
  );
}

function gateRecordOf(order: any): CaptureFulfillmentRecord | null {
  const raw = order?.captureFulfillment;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = String((raw as any).state || "");
  const paymentId =
    typeof (raw as any).paymentId === "string" ? (raw as any).paymentId : "";
  if (!paymentId) return null;
  if (
    state !== "checking" &&
    state !== "fulfillable" &&
    state !== "refund_pending" &&
    state !== "refunded" &&
    state !== "refund_failed" &&
    state !== "refund_exhausted"
  ) {
    return null;
  }
  return {
    state: state as CaptureFulfillmentState,
    paymentId,
    atMs: Number((raw as any).atMs) || 0,
    attempts: Number((raw as any).attempts) || 0,
    detail: typeof (raw as any).detail === "string" ? (raw as any).detail : undefined,
    refundId:
      typeof (raw as any).refundId === "string" && (raw as any).refundId
        ? (raw as any).refundId
        : undefined,
    capturedClaimToken:
      typeof (raw as any).capturedClaimToken === "string" && (raw as any).capturedClaimToken
        ? (raw as any).capturedClaimToken
        : undefined,
    capturedClaimedAtMs:
      typeof (raw as any).capturedClaimedAtMs === "number" && (raw as any).capturedClaimedAtMs > 0
        ? (raw as any).capturedClaimedAtMs
        : undefined,
    reason: typeof (raw as any).reason === "string" ? (raw as any).reason : undefined,
    lastError:
      typeof (raw as any).lastError === "string" ? (raw as any).lastError : undefined,
  };
}

/** States in which money may already have moved and must not be re-decided. */
export function isCompensationState(state: CaptureFulfillmentState): boolean {
  return (
    state === "refund_pending" ||
    state === "refunded" ||
    state === "refund_failed" ||
    state === "refund_exhausted"
  );
}

/**
 * May THIS capture confirm this order? Exported for BOTH confirmation
 * transactions: it is the single shared rule that keeps a compensated capture
 * from ever becoming a CONFIRMED, rung order.
 *
 * Deliberately permissive in exactly two cases, both of which never write a
 * confirmation:
 *  - the order is already confirmed / later / terminal (the caller's own
 *    later-status guard preserves it and performs no confirm), and
 *  - the order doc does not exist (the caller's ghost refusal handles it).
 * Every OTHER state must carry a `fulfillable` record for this payment; a
 * missing record means the fulfilment decision was never made, so confirming
 * could produce food plus refund.
 */
export function captureGateAllowsConfirm(order: any, razorpayPaymentId: string): boolean {
  if (!order || typeof order !== "object") return true;
  // COMPENSATION OUTRANKS EVERYTHING. A compensated capture stamps payment
  // truth on the order (so `paymentStatus` reads "completed"), which is exactly
  // why this must be checked BEFORE the already-confirmed allowance below —
  // otherwise a later `order.paid` confirms refunded food.
  //
  // `refund_pending` is included: the refund POST may already be on the wire,
  // so confirming would produce exactly the food-plus-refund outcome.
  const record = gateRecordOf(order);
  if (record && isCompensationState(record.state)) return false;
  // Nothing to suppress for an order whose LIFECYCLE is already past
  // confirming: the caller's later-status guard preserves it and performs no
  // confirm. This uses the lifecycle-only check because compensation itself
  // stamps `paymentStatus: "completed"` on an order that was never confirmed.
  if (isOrderLifecycleConfirmedOrLater(order)) return true;
  if (!record) return false;
  return record.state === "fulfillable" && record.paymentId === razorpayPaymentId;
}

/**
 * Transactional decision. Exactly one caller wins `checking`; every other
 * caller learns the state that is on record.
 */
async function claimGate(args: {
  orderRef: any;
  razorpayPaymentId: string;
  nowMs?: number;
}): Promise<
  | { kind: "already_confirmed" }
  | { kind: "claimed"; claimToken: string }
  | { kind: "fulfillable" }
  | { kind: "pending" }
  | {
      kind: "compensated";
      state: CaptureFulfillmentState;
      paymentId?: string;
      detail?: string;
      refundId?: string;
    }
  | { kind: "compensation_exhausted"; state: CaptureFulfillmentState }
  | {
      kind: "resume_compensation";
      state: CaptureFulfillmentState;
      detail?: string;
      reason?: string;
      attempts: number;
    }
> {
  if (!db || typeof (db as any).runTransaction !== "function") {
    // Without a transaction there is no way to prove "first" — never compensate
    // and never confirm on an unprovable claim. The caller parks (retryable).
    return { kind: "pending" };
  }
  return (await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(args.orderRef);
    if (!snap || !snap.exists) {
      // A deleted order has nothing to decide and nothing to confirm: let the
      // caller's own ghost/not-found refusal handle it (verify: 404; webhook:
      // parked). Returning "pending" here would hide a real error behind a
      // retry loop.
      return { kind: "already_confirmed" } as const;
    }
    const fresh = (snap.data() || {}) as any;

    // ── OWED COMPENSATION OUTRANKS LIFECYCLE SUPPRESSION ────────────────────
    // A refund that already failed is OWED money, whatever happened to the
    // order afterwards. A customer who cancels a still-PLACED order turns it
    // CANCELLED, and the check below would then treat the row as "nothing to
    // do" — leaving the refund unpaid forever and, worse, occupying the bounded
    // recovery page. So the compensation record is read FIRST, and a pending /
    // failed / exhausted refund is always answered from it.
    const record = gateRecordOf(fresh);
    const nowMs = typeof args.nowMs === "number" ? args.nowMs : Date.now();
    if (record && record.paymentId === args.razorpayPaymentId) {
      if (record.state === "refunded") {
        return { kind: "compensated", state: record.state } as const;
      }
      if (record.state === "refund_exhausted") {
        // Budget spent: never auto-retried, never confirmed. A human owns it.
        return { kind: "compensation_exhausted", state: record.state } as const;
      }
      if (record.state === "refund_pending" || record.state === "refund_failed") {
        const age = nowMs - record.atMs;
        const leaseLive =
          Number.isFinite(record.atMs) && record.atMs > 0 && age < CAPTURE_GATE_LEASE_MS;
        if (leaseLive && record.state === "refund_pending") {
          // Carry the pending lane's identity/detail so the guard can report
          // `refund_pending` (accepted, unsettled) — not `refund_failed`.
          return {
            kind: "compensated",
            state: record.state,
            detail: record.detail,
            refundId: gatewayPendingRefundIdOf(record) || record.refundId,
          } as const;
        }
        // A failed attempt has nothing in flight, so it is retryable at once.
        return {
          kind: "resume_compensation",
          state: record.state,
          detail: record.detail,
          reason: record.reason,
          attempts: record.attempts,
        } as const;
      }
    }

    // A later LIFECYCLE state (staff already bumped it) is NOT a replay to
    // re-decide: the caller's confirmation logic preserves the status. Running
    // the availability decision here could refund an order in the kitchen, so
    // it is left alone entirely. The lifecycle check ignores `paymentStatus`,
    // which a compensation itself stamps as "completed".
    if (isOrderLifecycleConfirmedOrLater(fresh)) return { kind: "already_confirmed" } as const;

    // COMPENSATION OUTRANKS CONFIRMATION. A compensated capture stamps payment
    // truth on the order (so a naive "is it paid?" read says yes); that must
    // never let a later `order.paid` confirm refunded food.
    if (record && record.paymentId === args.razorpayPaymentId) {
      if (record.state === "fulfillable") return { kind: "fulfillable" } as const;
      // state === "checking"
      const age = nowMs - record.atMs;
      if (Number.isFinite(record.atMs) && record.atMs > 0 && age < CAPTURE_GATE_LEASE_MS) {
        return { kind: "pending" } as const;
      }
      // Stale lease (crashed owner): take over below.
    } else if (record && record.paymentId !== args.razorpayPaymentId) {
      // A DIFFERENT capture already owns the decision for this order. A
      // compensation for another payment still forbids confirming this one; a
      // second live capture is the existing foreign-capture guards' business.
      if (isCompensationState(record.state)) {
        return {
          kind: "compensated",
          state: record.state,
          paymentId: record.paymentId,
        } as const;
      }
      return { kind: "pending" } as const;
    }

    const claimToken = randomUUID();
    const claimedAtMs = Date.now();
    tx.set(
      args.orderRef,
      {
        ...(isProviderConfirmedCapture(fresh) || isManuallyConfirmedCapture(fresh) ? {} : settlementCaptureUnknown()),
        captureFulfillment: {
          state: "checking",
          paymentId: args.razorpayPaymentId,
          atMs: claimedAtMs,
          capturedClaimToken: claimToken,
          capturedClaimedAtMs: claimedAtMs,
        },
        captureFulfillmentState: "checking",
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { kind: "claimed", claimToken } as const;
  })) as any;
}

/**
 * Writes the decided state. Merge-only; never touches payment truth.
 *
 * `attempts` is EXPLICIT (never inferred), so the capture path and the recovery
 * job share one counter and neither resets the other's progress.
 */
async function recordGateState(args: {
  orderRef: any;
  razorpayPaymentId: string;
  state: CaptureFulfillmentState;
  detail?: string;
  reason?: string;
  lastError?: string;
  attempts?: number;
  refundId?: string;
  /**
   * Fencing token of the claim owner. When supplied, the write runs in a
   * transaction and lands ONLY if the stored record still carries this exact
   * token for this payment — a takeover (new token) fences the stale owner
   * out. A legacy record without a token refuses a tokened write (the claim
   * paths that mint tokens are `claimGate`/`claimResumeLease`, never this
   * writer); an unfenced caller may not write over a fenced record either.
   * The token fields are always carried through, never overwritten here.
   */
  claimToken?: string;
}): Promise<boolean> {
  const payload = (existing: CaptureFulfillmentRecord | null) => ({
    captureFulfillment: {
      state: args.state,
      paymentId: args.razorpayPaymentId,
      atMs: Date.now(),
      ...(typeof args.attempts === "number" ? { attempts: args.attempts } : {}),
      ...(args.detail ? { detail: args.detail.slice(0, 300) } : {}),
      ...(args.reason ? { reason: args.reason } : {}),
      ...(args.lastError ? { lastError: args.lastError.slice(0, 300) } : {}),
      ...(args.refundId ? { refundId: args.refundId } : {}),
      ...(existing?.capturedClaimToken
        ? { capturedClaimToken: existing.capturedClaimToken }
        : {}),
      ...(existing?.capturedClaimedAtMs
        ? { capturedClaimedAtMs: existing.capturedClaimedAtMs }
        : {}),
    },
    // MIRROR of the state at the TOP level. Firestore's automatic index
    // covers a top-level field, and the recovery sweep needs an
    // equality-scannable key with NO composite index. The nested record
    // stays the authority for every decision.
    captureFulfillmentState: args.state,
    updatedAt: FieldValue.serverTimestamp(),
  });
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      return (await (db as any).runTransaction(async (tx: any) => {
        const snap = await tx.get(args.orderRef);
        if (!snap || !snap.exists) return false;
        const existing = gateRecordOf((snap.data() || {}) as any);
        if (existing && existing.paymentId !== args.razorpayPaymentId) return false;
        if (args.claimToken) {
          if (!existing || existing.capturedClaimToken !== args.claimToken) return false;
        } else if (existing?.capturedClaimToken) {
          return false;
        }
        tx.set(args.orderRef, payload(existing), { merge: true });
        return true;
      })) as boolean;
    }
    // No transaction available: fencing is unprovable, keep the legacy merge
    // write (claim paths already park retryable when transactions are absent).
    await args.orderRef.set(payload(null), { merge: true });
    return true;
  } catch (err: any) {
    // A failure to record leaves the previous state, which ages out and is
    // retried by the recovery job.
    console.warn(
      `[Payments] capture-gate state write failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Every product id in the order that the catalogue explicitly records as 86'd.
 *
 * One batched read for the deduped id set: a cart may carry the same product
 * on several lines (two customisations of one burger), and the old per-line
 * loop paid a round trip for every duplicate on the post-payment path. The
 * UNAVAILABLE list stays per-line (a duplicated 86'd product is still
 * reported once per line, in line order), and only a canonical triplet AND
 * that evaluates to false counts (`effectiveStockValue`): a staff 86 may land
 * in `isAvailable`/`available` alone while `inStock` stays true. A missing or
 * unreadable row is an outage, never unavailability.
 */
export async function unavailableProductIds(items: any[]): Promise<{
  unavailable: string[];
  readFailed: boolean;
}> {
  const lineIds: string[] = [];
  for (const item of items) {
    const productId = String((item as any)?.productId ?? (item as any)?.id ?? "").trim();
    if (!productId) continue;
    lineIds.push(productId);
  }
  const unique = dedupeDocIds(lineIds);
  if (unique.length === 0) return { unavailable: [], readFailed: false };
  let byId: Map<string, DocumentSnapshotLike>;
  try {
    const refs = unique.map((id) => db.collection("products").doc(id));
    byId = snapshotsById(unique, await getAllDocs(db, refs));
  } catch {
    // The whole batch is unreadable: report the outage, never a verdict.
    // (`getAllDocs` already degraded to per-ref reads where the datastore
    // allows them, so reaching here means even those failed.)
    return { unavailable: [], readFailed: true };
  }
  const outOfStock = new Set<string>();
  let readFailed = false;
  for (const [id, snap] of byId) {
    try {
      if (snap.exists && effectiveStockValue(snap.data() as any) === false) outOfStock.add(id);
    } catch {
      readFailed = true;
    }
  }
  return { unavailable: lineIds.filter((id) => outOfStock.has(id)), readFailed };
}

/**
 * Is the order's outlet PROVEN closed right now, on the canonical read?
 *
 * The capture can land long after the intent was minted, so the open state is
 * re-checked here, at capture, through the same `assertOutletOpenForOnlineOrders`
 * gate the order paths use (canonical storefront resolution + staff-close
 * override + storefront hours). Only a proven close (`STORE_CLOSED`) counts:
 * a missing/unlinked storefront, a mismatch, or an unreadable outlet is NOT
 * proof of closure — exactly as a catalogue outage is never proof an item is
 * 86'd — so those fall through to the normal availability decision instead of
 * refunding a good order. Two explicit fallbacks cover documents the canonical
 * resolver cannot use (an unlinked storefront named directly by the order, and
 * a branch stamped closed by staff): both still need an explicit closed signal
 * on the document itself.
 */
async function outletProvenClosed(orderData: Record<string, any>): Promise<boolean> {
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  const storeId = text(orderData?.storeId);
  const branchId = text(orderData?.branchId) ?? text(orderData?.partnerBranchId);
  const restId = text(orderData?.petpoojaRestId) ?? text(orderData?.restId);
  if (!storeId && !branchId && !restId) return false;

  try {
    await assertOutletOpenForOnlineOrders({ storeId, branchId, restId });
    return false;
  } catch (err: any) {
    // Proven closed by the canonical gate (storefront flag/hours or the
    // staff-close override on either document): a real close, not an outage.
    if (err?.code === STORE_CLOSED) return true;
  }

  // Fallbacks, each requiring an explicit closed signal on its own document.
  if (storeId) {
    try {
      for (const collection of ["stores", "admin_stores"] as const) {
        const snap = await db.collection(collection).doc(storeId).get();
        if (snap?.exists && isStorefrontOpen(snap.data() || {}) === false) return true;
      }
    } catch {
      // Unreadable storefront: not proof of closure.
    }
  }
  if (branchId) {
    try {
      const snap = await db.collection("branches").doc(branchId).get();
      const branch = snap?.exists ? ((snap.data() || {}) as Record<string, any>) : null;
      if (
        // Source-aware, mirroring `staffCloseOverrideInForce(null, branch)`:
        // a legacy POS-sourced marker (`storeStatusSource: "petpooja"`) is
        // POS-owned, not a staff close — counting the bare boolean here
        // refunded a good order as `branch_closed` even after the POS had
        // reopened the outlet. An unsourced marker still counts (legacy
        // staff stamps), matching the staff predicate exactly.
        (branch?.storeStatusOverride === true &&
          branch?.storeStatusSource !== "petpooja") ||
        branch?.isOpen === false ||
        String(branch?.acceptingOrdersStatus ?? "").toLowerCase() === "closed"
      ) {
        return true;
      }
    } catch {
      // Unreadable branch: not proof of closure.
    }
  }
  return false;
}

type CompensatingReason = "item_unavailable" | "branch_closed" | "capture_after_expiry";

function compensationOutcome(result: {
  outcome: "refunded" | "refund_pending" | "refund_failed" | "refund_exhausted" | "pending_sibling";
  refundId?: string;
  reused?: boolean;
  detail?: string;
}): CaptureFulfillmentOutcome {
  if (result.outcome === "refunded") {
    return { outcome: "refunded", refundId: result.refundId!, reused: !!result.reused };
  }
  if (result.outcome === "refund_pending") {
    return {
      outcome: "refund_pending",
      refundId: result.refundId,
      detail: result.detail || GATEWAY_PENDING_REFUND_DETAIL,
    };
  }
  if (result.outcome === "refund_exhausted") return { outcome: "refund_exhausted" };
  if (result.outcome === "pending_sibling") return { outcome: "pending" };
  return { outcome: "refund_failed", detail: result.detail || "refund failed" };
}

/** The gateway refund id a `refund_pending` lane is already waiting on, if any. */
function gatewayPendingRefundIdOf(record: CaptureFulfillmentRecord): string {
  if (record.state !== "refund_pending") return "";
  if (record.refundId) return record.refundId;
  const marker = String(record.lastError || "");
  if (marker.startsWith("gateway_pending:")) return marker.slice("gateway_pending:".length);
  return "";
}

/**
 * Serializes writers on one stalled compensation and claims the attempt inside
 * the same transaction. Returns the claim, or null when this caller lost (a
 * sibling owns the attempt).
 *
 * The counter must be read-modify-written transactionally. The old code passed
 * a hard-coded 0 on every resume, so a repeatedly failing refund recorded
 * attempt 1 forever and the `CAPTURE_GATE_MAX_ATTEMPTS` escalation could never
 * fire — the lane retried a doomed refund indefinitely.
 *
 * A lane that is waiting on an ACCEPTED gateway refund (`refund_pending` with
 * a gateway pending marker) is claimed WITHOUT incrementing: resuming it is a
 * probe of a refund the gateway already holds, so the replay is a no-op until
 * that refund settles or fails, and counting probes burned the whole budget
 * on replays that never reached the gateway (~20 minutes to `refund_exhausted`
 * for money that was never even POSTed). The increment is spent only when the
 * probe proves a NEW gateway attempt happened (a fresh refund id after a bank
 * failure, or a failed re-POST) — see `runCompensatingRefund`.
 */
async function claimResumeLease(args: {
  orderRef: any;
  razorpayPaymentId: string;
}): Promise<{
  attempts: number;
  counted: boolean;
  priorAttempts: number;
  priorPendingRefundId: string;
  /** Fresh fencing token for this resume owner; supersedes any prior owner. */
  claimToken: string;
} | null> {
  if (!db || typeof (db as any).runTransaction !== "function") return null;
  return (await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(args.orderRef);
    if (!snap || !snap.exists) return null;
    const fresh = (snap.data() || {}) as any;
    const record = gateRecordOf(fresh);
    if (!record) return null;
    if (record.paymentId !== args.razorpayPaymentId) return null;
    if (record.state === "refunded" || record.state === "refund_exhausted") return null;
    // Only a stalled COMPENSATION lane may be resumed. The caller decided to
    // resume from an earlier read; if the record meanwhile reached
    // `fulfillable` (a sibling owner completed the decision) or a fresh
    // `checking`, claiming it here would overwrite that verdict with
    // `refund_pending` and POST a refund for a fulfillable order. Refuse:
    // the caller reports `pending_sibling` and re-reads on its next delivery.
    if (record.state !== "refund_pending" && record.state !== "refund_failed") return null;

    const age = Date.now() - record.atMs;
    const leaseLive =
      Number.isFinite(record.atMs) && record.atMs > 0 && age < CAPTURE_GATE_LEASE_MS;
    // A KNOWN-FAILED attempt has nothing in flight, so it is claimable
    // immediately — only an in-flight refund_pending lease has to run out
    // before a sibling may take over. (`checking`/`fulfillable` were refused
    // above, so they cannot reach this branch.)
    if (leaseLive && record.state === "refund_pending") {
      return null;
    }

    const persisted = Math.max(0, Math.floor(Number(record.attempts) || 0));
    const priorPendingRefundId = gatewayPendingRefundIdOf(record);
    const hasGatewayPendingMarker =
      record.state === "refund_pending" &&
      (priorPendingRefundId !== "" || String(record.lastError || "").startsWith("gateway_pending"));
    const counted = !hasGatewayPendingMarker;
    const attempts = counted ? persisted + 1 : persisted;

    // Claim ownership (this is the claim-owner path allowed to write over a
    // legacy token-less record): mint a fresh token so the previous owner —
    // including the original decider — is fenced out of every later write.
    const claimToken = randomUUID();
    const claimedAtMs = Date.now();
    tx.set(
      args.orderRef,
      {
        ...(isProviderConfirmedCapture(fresh) || isManuallyConfirmedCapture(fresh) ? {} : settlementCaptureUnknown()),
        captureFulfillment: {
          state: "refund_pending",
          paymentId: args.razorpayPaymentId,
          atMs: claimedAtMs,
          capturedClaimToken: claimToken,
          capturedClaimedAtMs: claimedAtMs,
          attempts,
          ...(record.detail ? { detail: record.detail } : {}),
          ...(record.reason ? { reason: record.reason } : {}),
          ...(record.lastError ? { lastError: record.lastError } : {}),
          ...(record.refundId ? { refundId: record.refundId } : {}),
        },
        captureFulfillmentState: "refund_pending",
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { attempts, counted, priorAttempts: persisted, priorPendingRefundId, claimToken };
  })) as {
    attempts: number;
    counted: boolean;
    priorAttempts: number;
    priorPendingRefundId: string;
    claimToken: string;
  } | null;
}

/**
 * Rewrites ONLY the attempt counter of a live `refund_pending` lane, preserving
 * every other field the refund lane wrote (gateway refund id, detail, reason,
 * pending marker) and refreshing `atMs` so the recovery sweep's quiet period
 * restarts from this probe. Guarded on the expected current count, so a lane a
 * sibling already moved is never rewritten. Returns false when not applied.
 */
async function rewritePendingLaneAttempts(args: {
  orderRef: any;
  razorpayPaymentId: string;
  expectedAttempts: number;
  attempts: number;
  claimToken?: string;
}): Promise<boolean> {
  if (!db || typeof (db as any).runTransaction !== "function") return false;
  try {
    return (await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(args.orderRef);
      if (!snap || !snap.exists) return false;
      const fresh = (snap.data() || {}) as any;
      const record = gateRecordOf(fresh);
      if (!record) return false;
      if (record.paymentId !== args.razorpayPaymentId) return false;
      if (args.claimToken && record.capturedClaimToken !== args.claimToken) return false;
      if (record.state !== "refund_pending") return false;
      if (Math.max(0, Math.floor(Number(record.attempts) || 0)) !== args.expectedAttempts) {
        return false;
      }
      tx.set(
        args.orderRef,
        {
          captureFulfillment: {
            ...(fresh.captureFulfillment as Record<string, any>),
            state: "refund_pending",
            paymentId: args.razorpayPaymentId,
            atMs: Date.now(),
            attempts: args.attempts,
          },
          captureFulfillmentState: "refund_pending",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return true;
    })) as boolean;
  } catch (err: any) {
    console.warn(
      `[Payments] capture-gate attempt rewrite failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Runs (or RESUMES) the automatic refund for a proven-unfulfillable capture.
 *
 * Order of operations is the whole point:
 *
 *  1. persist `refund_pending` (with the outcome detail and an attempt count)
 *     BEFORE the gateway call, so a crash between the write and the POST leaves
 *     a RECOVERABLE record rather than a false "refunded";
 *  2. call the ONE automatic-refund path. Its identity is deterministic
 *     (`unful_<order>_<payment>`), so a retry from the crash above replays the
 *     stored receipt instead of paying twice;
 *  3. mark `refunded` only after the gateway answered with a refund id;
 *  4. on failure mark `refund_failed` — a RETRYABLE state, not a verdict, so
 *     the next delivery and the recovery job both try again;
 *  5. on a gateway-ACCEPTED `pending` refund leave the lane `refund_pending`
 *     EXACTLY as the refund path wrote it (gateway refund id + marker): the
 *     money is in flight, neither returned nor failed, so the next probe —
 *     after settlement or after a bank failure releases the reservation —
 *     resumes the SAME identity instead of re-POSTing or exhausting.
 *
 * Returns the outcome plus whether the attempt budget is exhausted.
 */
async function runCompensatingRefund(args: {
  orderRef: any;
  orderId: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string | null;
  capturedAmountPaise?: number;
  detail: string;
  attempts: number;
  /** Why the capture is unfulfillable; persisted so a resume keeps the reason. */
  reason?: CompensatingReason;
  /** True when resuming an already-minted refund (needs the lease claim). */
  resume?: boolean;
  /** Fencing token from `claimGate` (first pass); a resume mints its own. */
  claimToken?: string;
}): Promise<{
  outcome: "refunded" | "refund_pending" | "refund_failed" | "refund_exhausted" | "pending_sibling";
  refundId?: string;
  reused?: boolean;
  detail?: string;
  attempts: number;
}> {
  // CLAIM THE ATTEMPT transactionally before writing anything, but ONLY when
  // this is a RESUME of an already-minted refund. Two actors (a late webhook and
  // the scheduled sweep) can resume the same stalled gate at the same instant;
  // without this both would POST and both would record. The claim also
  // INCREMENTS the persisted counter, so a doomed refund actually reaches
  // `CAPTURE_GATE_MAX_ATTEMPTS` instead of restarting at 1 every tick.
  // The owner's first pass has nothing persisted yet and starts at 1.
  //
  // Exception: resuming a lane that is waiting on an accepted gateway refund
  // claims WITHOUT incrementing (see `claimResumeLease`) — probing a pending
  // refund is a no-op, and charging it an attempt exhausted live refunds.
  const reason: CompensatingReason = args.reason ?? "item_unavailable";
  let attempts = args.attempts + 1;
  let counted = true;
  let priorAttempts = args.attempts;
  let priorPendingRefundId = "";
  // Every decision write below is fenced by the CURRENT owner's token: the
  // first-pass token from `claimGate`, or — on resume — the fresh token the
  // lease claim minted. A fenced-out (false) write surfaces as
  // `pending_sibling`, i.e. outcome `pending`: retryable, never a confirm
  // and never a second refund POST.
  let claimToken = args.claimToken;
  if (args.resume) {
    const claimed = await claimResumeLease({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
    });
    if (claimed === null) {
      // A LIVE SIBLING owns this attempt. That is not a failure of ours: report
      // it as `pending` so no caller counts it against the budget, escalates it,
      // or overwrites the sibling's eventual `refunded`.
      return {
        outcome: "pending_sibling",
        detail: "another channel owns this attempt",
        attempts: args.attempts,
      };
    }
    attempts = claimed.attempts;
    counted = claimed.counted;
    priorAttempts = claimed.priorAttempts;
    priorPendingRefundId = claimed.priorPendingRefundId;
    claimToken = claimed.claimToken;
  }

  // Budget spent: stop automating and hand the money to a human. The refund
  // identity is NOT lost — the record keeps its payment id and detail, so the
  // claim survives into the separately monitored state. An UNCOUNTED pending
  // probe never exhausts here: no new attempt is being spent, and the probe is
  // exactly how a settled (or bank-failed) pending refund gets resumed.
  if (counted && attempts > CAPTURE_GATE_MAX_ATTEMPTS) {
    const recorded = await recordGateState({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
      state: "refund_exhausted",
      detail: args.detail,
      reason,
      lastError: "retry budget exhausted",
      attempts,
      claimToken,
    });
    if (!recorded) {
      return { outcome: "pending_sibling", detail: "gate write fenced", attempts: args.attempts };
    }
    return { outcome: "refund_exhausted", detail: args.detail, attempts };
  }

  // An uncounted pending probe already persisted `refund_pending` + lease +
  // gateway marker in its claim; rewriting it here would clobber the pending
  // lane (gateway refund id / marker) the probe is about to resume.
  const pendingWritten =
    !counted ||
    (await recordGateState({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
      state: "refund_pending",
      detail: args.detail,
      reason,
      attempts,
      refundId: priorPendingRefundId || undefined,
      claimToken,
    }));
  if (!pendingWritten) {
    // Without the pending mark a crash could be mistaken for "nothing spent".
    // Do NOT move money on an unprovable state: a lost claim (takeover) or a
    // failed write is retryable `pending`, never a confirm and never a POST;
    // the recovery job will pick the order up from its current state.
    return {
      outcome: "pending_sibling",
      detail: "could not persist refund_pending",
      attempts: args.attempts,
    };
  }

  const refund = await refundUnfulfillableCapture({
    orderId: args.orderId,
    razorpayPaymentId: args.razorpayPaymentId,
    razorpayOrderId: args.razorpayOrderId || null,
    capturedAmountPaise: args.capturedAmountPaise,
    reason,
    detail: args.detail,
    source: "capture_fulfillment_gate",
  });

  // Gateway ACCEPTED the refund but has not settled it. This is neither
  // `refunded` nor a failure: the refund path already wrote the pending lane
  // (gateway refund id + `gateway_pending` marker, same identity), so NOTHING
  // is written over it here. A later settlement or bank failure is resumed
  // from that lane; overwriting it with `refund_failed` (the old behaviour)
  // made every sweep tick a counted, immediate retry of a no-op replay until
  // the lane exhausted and the bank failure was orphaned.
  const gatewayPending =
    !refund.refunded &&
    ((refund as { pending?: boolean }).pending === true ||
      refund.detail === GATEWAY_PENDING_REFUND_DETAIL);
  if (gatewayPending) {
    const pendingRefundId =
      (refund as { refundId?: string }).refundId || "";
    const reused = (refund as { reused?: boolean }).reused === true;
    // A no-op replay: the gateway handed back the SAME pending refund (stored
    // receipt replayed, or the same refund id the lane was already waiting
    // on). No new attempt was spent, so none is charged.
    const noOpReplay =
      reused ||
      (priorPendingRefundId !== "" && pendingRefundId === priorPendingRefundId);
    let effectiveAttempts = attempts;
    if (args.resume && noOpReplay && counted) {
      // The claim charged an attempt before we knew this was a replay of a
      // live pending refund (e.g. a legacy `refund_failed` lane written over
      // one). Give it back, preserving the pending lane byte-for-byte apart
      // from the counter and its pacing timestamp.
      const restored = await rewritePendingLaneAttempts({
        orderRef: args.orderRef,
        razorpayPaymentId: args.razorpayPaymentId,
        expectedAttempts: attempts,
        attempts: priorAttempts,
        claimToken,
      });
      if (restored) effectiveAttempts = priorAttempts;
    } else if (args.resume && !counted && !noOpReplay) {
      // The probe minted a NEW gateway refund (the previous pending refund
      // failed at the bank and its reservation was released): that IS a real
      // attempt, so charge exactly one — on the lane just written, preserving
      // its new gateway refund id.
      const charged = await rewritePendingLaneAttempts({
        orderRef: args.orderRef,
        razorpayPaymentId: args.razorpayPaymentId,
        expectedAttempts: priorAttempts,
        attempts: priorAttempts + 1,
        claimToken,
      });
      if (charged) effectiveAttempts = priorAttempts + 1;
    }
    return {
      outcome: "refund_pending",
      refundId: pendingRefundId || undefined,
      reused,
      detail: refund.detail,
      attempts: effectiveAttempts,
    };
  }

  if (!refund.refunded) {
    // A probe that FAILS made a real gateway attempt (the pending refund's
    // reservation was released and the re-POST was refused), so it is charged
    // even though its claim was uncounted.
    const effectiveAttempts = counted ? attempts : priorAttempts + 1;
    if (effectiveAttempts > CAPTURE_GATE_MAX_ATTEMPTS) {
      const recorded = await recordGateState({
        orderRef: args.orderRef,
        razorpayPaymentId: args.razorpayPaymentId,
        state: "refund_exhausted",
        detail: args.detail,
        reason,
        lastError: refund.detail,
        attempts: effectiveAttempts,
        claimToken,
      });
      if (!recorded) {
        return { outcome: "pending_sibling", detail: "gate write fenced", attempts: args.attempts };
      }
      return { outcome: "refund_exhausted", detail: refund.detail, attempts: effectiveAttempts };
    }
    const recorded = await recordGateState({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
      state: "refund_failed",
      detail: args.detail,
      reason,
      lastError: refund.detail,
      attempts: effectiveAttempts,
      claimToken,
    });
    if (!recorded) {
      return { outcome: "pending_sibling", detail: "gate write fenced", attempts: args.attempts };
    }
    return { outcome: "refund_failed", detail: refund.detail, attempts: effectiveAttempts };
  }

  // Gateway proof in hand: the ONLY write that may claim "refunded".
  const refundedRecorded = await recordGateState({
    orderRef: args.orderRef,
    razorpayPaymentId: args.razorpayPaymentId,
    state: "refunded",
    detail: args.detail,
    reason,
    attempts,
    claimToken,
  });
  if (!refundedRecorded) {
    // Fenced out after the POST (a takeover owns the gate now): report
    // pending, never "refunded" — the deterministic refund identity makes
    // the owner's retry converge without a second POST.
    return { outcome: "pending_sibling", detail: "gate write fenced", attempts: args.attempts };
  }
  return {
    outcome: "refunded",
    refundId: refund.refundId,
    reused: refund.reused,
    attempts,
  };
}

/**
 * Gate a capture before it is confirmed.
 *
 * `fulfillable` / `already_confirmed` → the caller may run its confirm logic
 * (which re-checks the record transactionally). `pending` → DO NOT confirm: the
 * caller must return a retryable signal. `refunded` / `already_compensated` →
 * never confirm, never KOT. `refund_failed` → never confirm; retry the refund.
 */
/**
 * Emergency outer containment for a SECOND captured payment on an already
 * compensated order IF the duplicate-capture refund module itself throws an
 * unexpected error. Normal flow runs `autoRefundSecondCapture` (specific-payment
 * full refund + atomic claim), which handles manual park + alert itself on any
 * proof or gateway failure — this is only the belt-and-braces net behind it.
 */
async function parkForeignCaptureForManualRefund(args: {
  orderId: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string | null;
  capturedAmountPaise?: number;
}): Promise<void> {
  try {
    const payload = buildTerminalCaptureParkPayload({
      orderId: args.orderId,
      razorpayPaymentId: args.razorpayPaymentId,
      razorpayOrderId: args.razorpayOrderId || null,
      amountPaise:
        typeof args.capturedAmountPaise === "number" ? args.capturedAmountPaise : null,
      reason: "duplicate_capture_on_compensated_order",
      source: "capture_fulfillment_gate",
    });
    await db
      .collection("unmatched_payments")
      .doc(`ump_term_${args.razorpayPaymentId}`)
      .set(payload, { merge: true });
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Second capture ${args.razorpayPaymentId} on order ${args.orderId}, which is already compensated for a different payment — parked; manual refund required`,
      orderId: args.orderId,
      razorpayPaymentId: args.razorpayPaymentId,
    }).catch(() => undefined);
  } catch (err: any) {
    console.warn(
      `[CaptureFulfillment] foreign-capture park failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
  }
}

export async function guardCaptureFulfillment(args: {
  orderRef: any;
  orderId: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string | null;
  orderData: Record<string, any>;
  capturedAmountPaise?: number;
  /** Deterministic clock seam for the recovery job and tests. */
  nowMs?: number;
}): Promise<CaptureFulfillmentOutcome> {
  if (!args.razorpayPaymentId) return { outcome: "pending" };

  // OUTLET RE-CHECK AT CAPTURE — taken BEFORE the claim below, deliberately.
  // The intent/mint gate proved the outlet open when the customer started
  // paying; the branch may have closed since (the gateway order stays payable
  // for its whole TTL), so the canonical open state is re-read here, inside
  // the same guard call. Taking it before `claimGate` (rather than between
  // the claim and the decision write) keeps the live `checking` lease window
  // exactly as wide as the item re-check always made it: a sibling channel
  // must never be parked on `pending` merely because this caller spent longer
  // reading the outlet. The verdict is only APPLIED by the caller that wins
  // the claim, so an already-confirmed order is still never re-decided.
  const outletClosed = await outletProvenClosed(args.orderData || {});

  const claim = await claimGate({
    orderRef: args.orderRef,
    razorpayPaymentId: args.razorpayPaymentId,
    nowMs: args.nowMs,
  });

  if (claim.kind === "already_confirmed") return { outcome: "already_confirmed" };
  if (claim.kind === "fulfillable") return { outcome: "fulfillable" };
  if (claim.kind === "pending") return { outcome: "pending" };
  if (claim.kind === "compensated") {
    // A compensated state for a DIFFERENT payment id means this is a second
    // capture on an order whose first capture was already refunded/refunding.
    // It cannot be confirmed and it is not the gate record's refund identity,
    // so park it for a manual refund instead of reporting "already
    // compensated" and leaving the money unaccounted.
    if (claim.paymentId && claim.paymentId !== args.razorpayPaymentId) {
      // Refund THIS second capture in full to its OWN payment id when Razorpay
      // proves it captured, bound to this order and not the primary capture;
      // `autoRefundSecondCapture` parks for a human (never double-refunds) on
      // any proof gap, failed POST, or manual_required history.
      let foreignResult: Awaited<ReturnType<typeof autoRefundSecondCapture>> | null = null;
      try {
        foreignResult = await autoRefundSecondCapture({
          orderId: args.orderId,
          razorpayPaymentId: args.razorpayPaymentId,
          gateClaimPaymentId: claim.paymentId,
          orderData: args.orderData,
          razorpayOrderId: args.razorpayOrderId,
          capturedAmountPaise: args.capturedAmountPaise,
          source: "capture_fulfillment_gate",
        });
      } catch (err: any) {
        console.warn(
          `[CaptureFulfillment] duplicate-capture auto-refund threw for ${args.razorpayPaymentId}:`,
          err?.message || err
        );
        await parkForeignCaptureForManualRefund({
          orderId: args.orderId,
          razorpayPaymentId: args.razorpayPaymentId,
          razorpayOrderId: args.razorpayOrderId,
          capturedAmountPaise: args.capturedAmountPaise,
        });
      }
      const refundProven =
        foreignResult?.state === "processed" && foreignResult.refundProven === true;
      return {
        // TERMINAL for the webhook: a refunded/in-flight second capture (or one
        // durably parked for manual refund after a failed auto-attempt) must NOT
        // make every webhook redelivery 500. `foreignRefundState` lets the
        // caller tell processed/pending/manual apart honestly.
        //
        // Provenance stays FOREIGN so callers never treat the FIRST capture's
        // `refunded` gate as proof for this payment and never release the
        // order's coupon slot from a foreign capture.
        outcome: "already_compensated",
        state: claim.state,
        provenance: "foreign_capture",
        refundProven,
        foreignRefundState: foreignResult?.state ?? "manual_required",
        foreignRefundId: foreignResult?.refundId ?? null,
      };
    }
    // Only a PROVEN refund is "compensated". A refund that is pending or whose
    // attempt failed is NOT money returned, so it must never be reported as one
    // — the caller retries it instead. A live `refund_pending` lane is its own
    // retryable outcome (the gateway accepted the refund; it has not settled
    // or failed): reporting it as `refund_failed` sends the verify channel
    // down the terminal 409 copy and the webhook down the hot-failure park,
    // and burns the distinction the resume path carefully preserves.
    if (claim.state === "refund_pending") {
      return {
        outcome: "refund_pending",
        refundId: claim.refundId,
        detail: claim.detail || GATEWAY_PENDING_REFUND_DETAIL,
      };
    }
    if (claim.state !== "refunded") {
      return { outcome: "refund_failed", detail: "compensation in progress" };
    }
    return {
      outcome: "already_compensated",
      state: claim.state,
      provenance: "payment",
      refundProven: true,
    };
  }
  if (claim.kind === "compensation_exhausted") {
    // Budget spent: automation must not retry or confirm. The owed money is
    // monitored separately by the recovery job's escalation lane.
    return { outcome: "refund_exhausted" };
  }
  if (claim.kind === "resume_compensation") {
    // The decision was already made and money may already have moved. Resume
    // the SAME refund identity — never re-decide fulfilment.
    const resumed = await resumeCompensatingRefund({
      orderRef: args.orderRef,
      orderId: args.orderId,
      razorpayPaymentId: args.razorpayPaymentId,
      razorpayOrderId: args.razorpayOrderId,
      capturedAmountPaise: args.capturedAmountPaise,
      detail: claim.detail || "resumed",
      reason:
        claim.reason === "branch_closed" || claim.reason === "capture_after_expiry"
          ? claim.reason
          : "item_unavailable",
      staleState: claim.state,
      attempts: claim.attempts,
    });
    if (resumed.outcome === "refunded") {
      return { outcome: "refunded", refundId: resumed.refundId!, reused: !!resumed.reused };
    }
    if (resumed.outcome === "refund_pending") {
      // Accepted at the gateway, not settled: the lane stays `refund_pending`
      // and resumable. Reporting it as a failure would burn the budget on
      // no-op replays (see `runCompensatingRefund`).
      return {
        outcome: "refund_pending",
        refundId: resumed.refundId,
        detail: resumed.detail || GATEWAY_PENDING_REFUND_DETAIL,
      };
    }
    if (resumed.outcome === "refund_exhausted") {
      return { outcome: "refund_exhausted" };
    }
    if (resumed.outcome === "pending_sibling") {
      // A live sibling owns the attempt: this caller must not treat it as a
      // failure, escalate it, or overwrite whatever the sibling writes.
      return { outcome: "pending" };
    }
    return { outcome: "refund_failed", detail: resumed.detail || "refund retry failed" };
  }

  // We own the decision now. Every decision write below is fenced by this
  // claim token: if a takeover superseded us while we were deciding,
  // the write lands nowhere and the outcome is `pending` — never a confirm.
  const claimToken = claim.claimToken;
  //
  // A capture that landed on a proven-closed outlet (re-checked above, at
  // capture) is unfulfillable for the same reason an 86'd item is: compensate
  // it through the existing `branch_closed` refund lane instead of confirming
  // food nobody will cook. Only a PROVEN close diverts here — see
  // `outletProvenClosed`.
  if (outletClosed) {
    const result = await runCompensatingRefund({
      orderRef: args.orderRef,
      orderId: args.orderId,
      razorpayPaymentId: args.razorpayPaymentId,
      razorpayOrderId: args.razorpayOrderId,
      capturedAmountPaise: args.capturedAmountPaise,
      detail: "branch_closed",
      reason: "branch_closed",
      attempts: 0,
      claimToken,
    });
    return compensationOutcome(result);
  }

  const items = Array.isArray(args.orderData?.items) ? args.orderData.items : [];
  if (items.length === 0) {
    const recorded = await recordGateState({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
      state: "fulfillable",
      attempts: 1,
      claimToken,
    });
    return recorded ? { outcome: "fulfillable" } : { outcome: "pending" };
  }

  const { unavailable, readFailed } = await unavailableProductIds(items);
  if (readFailed) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message: `Availability recheck could not read the catalogue for order ${args.orderId} — capture NOT compensated (an outage is never unavailability)`,
      orderId: args.orderId,
      razorpayPaymentId: args.razorpayPaymentId,
    }).catch(() => undefined);
    // The customer paid and the cart is not proven bad: fulfil. The payment is
    // real money and an outage must never refund a good order.
    const recorded = await recordGateState({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
      state: "fulfillable",
      detail: "catalogue_read_failed",
      attempts: 1,
      claimToken,
    });
    return recorded ? { outcome: "fulfillable" } : { outcome: "pending" };
  }
  if (unavailable.length === 0) {
    const recorded = await recordGateState({
      orderRef: args.orderRef,
      razorpayPaymentId: args.razorpayPaymentId,
      state: "fulfillable",
      attempts: 1,
      claimToken,
    });
    return recorded ? { outcome: "fulfillable" } : { outcome: "pending" };
  }

  const result = await runCompensatingRefund({
    orderRef: args.orderRef,
    orderId: args.orderId,
    razorpayPaymentId: args.razorpayPaymentId,
    razorpayOrderId: args.razorpayOrderId,
    capturedAmountPaise: args.capturedAmountPaise,
    detail: unavailable.join(","),
    reason: "item_unavailable",
    attempts: 0,
    claimToken,
  });
  return compensationOutcome(result);
}

/**
 * Resume a compensation whose owner died (or whose attempt failed) — the path
 * the capture channels take after a stale lease, and the path the scheduled
 * recovery job takes. It NEVER re-decides fulfilment and NEVER changes the
 * refund identity, so it can race a late webhook or verify safely.
 *
 * `attempts` is the PERSISTED count read from the record; the lease claim
 * increments it transactionally, so the budget is honoured across ticks.
 */
async function resumeCompensatingRefund(args: {
  orderRef: any;
  orderId: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string | null;
  capturedAmountPaise?: number;
  detail: string;
  reason?: CompensatingReason;
  staleState: CaptureFulfillmentState;
  attempts: number;
  claimToken?: string;
}): Promise<{
  outcome: "refunded" | "refund_pending" | "refund_failed" | "refund_exhausted" | "pending_sibling";
  refundId?: string;
  reused?: boolean;
  detail?: string;
  attempts: number;
}> {
  return runCompensatingRefund({
    orderRef: args.orderRef,
    orderId: args.orderId,
    razorpayPaymentId: args.razorpayPaymentId,
    razorpayOrderId: args.razorpayOrderId,
    capturedAmountPaise: args.capturedAmountPaise,
    detail: args.detail,
    reason: args.reason,
    attempts: args.attempts,
    resume: true,
    claimToken: args.claimToken,
  });
}
