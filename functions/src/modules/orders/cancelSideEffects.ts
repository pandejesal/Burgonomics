import { captureErrorSnapshot } from "../../core/errors";
import { db } from "../../core/firebase";
import { releaseBoundDeliveryQuote } from "../payments/deliveryQuotes";
import { pendingCancelBlocking } from "../dispatch/dispatch.cancelPending";
// NOTE: no static import of couponAuthority — a top-level import would load
// (and could fault) that module before any try/catch here runs, defeating the
// dynamic-import fault isolation in step 4 below. It is imported lazily there.

/**
 * F24 — the ONE place an order cancellation's post-commit obligations live.
 *
 * Extracted behaviour-identically from orderStatus.ts so that BOTH the staff
 * KDS bump (`POST /orders/bumpStatus`) and the customer-owned cancel
 * (`POST /orders/customerCancel`) converge on the same obligations:
 *
 *   1. a DURABLE provider-cancel intent recorded on the order BEFORE the wire
 *      call (retried by the existing 5-minute reconciler tick),
 *   1b. the single-use delivery-fee quote handed back (the same release path
 *      online draft retirement uses),
 *   2. the idempotent Grill-Coins restore (deterministic ledger id
 *      `coin_redemption_restore_{orderId}`), and
 *   3. the POS cancel (Petpooja "Update Order Status", status "-1") for an
 *      order the POS actually received — see modules/petpooja/orderCancel.ts.
 *      Fix wave 2026-11-20: the vendor API was sandbox-proven but unwired, so a
 *      cancelled order stayed live in the kitchen queue. Every cancellation
 *      source (customer F24, staff KDS cancel, and the payment-not-completed
 *      expiry, which calls the same bumpOrderStatus) lands here, so this is the
 *      one place that has to hold.
 *
 * Contract: NEVER throws. The status write is already durable when this runs,
 * and a provider/coin/POS/coupon fault must surface as an alert, not as a failed
 * cancel. Retrying the cancel is safe: the provider intent is read from the
 * order (a second attempt reuses the recorded intent), the coin restore is keyed
 * by the order id, the POS cancel is leased and idempotent (a second
 * "cancel" for the same order is a no-op at the vendor), and the coupon release
 * is a no-op when the slot was never held.
 */
export interface CancelSideEffectsResult {
  providerCancelAttempted: boolean;
  providerCancelSkipped?: string;
  /** P3/r2: an explicit courier-cleanup failure keeps the obligation retryable. */
  courierCleanup?: "attempted" | "failed";
  /** Delivery-fee quote handed back (or why it was not). */
  deliveryQuoteReleased?: "released" | "noop" | "failed";
  coinsRestored: "restored" | "noop" | "failed";
  /** Petpooja cancel outcome — absent when the POS never received the order. */
  posCancel?: string;
  couponReleased: "released" | "noop" | "failed";
}

/**
 * POS outcomes that are NOT a completed cancel: the vendor call failed, was
 * deferred/busy, or never ran (helper fault / unsupported datastore). These
 * must keep the cancel obligation retryable — never recorded complete.
 * Terminal human-handoff outcomes (`blocked_configuration`,
 * `manual_required`) and genuine no-ops (`cancelled`, `already_cancelled`,
 * `not_pushed`, `disabled`, `skipped_pos_originated`) are excluded: the
 * 5-minute worker resumes a `disabled` intent when re-enabled, and the
 * terminal outcomes have already dead-lettered with a staff alert.
 * `failed` is likewise terminal (retry budget spent, dead-lettered with a
 * staff alert in petpooja/orderCancel.ts) — it must NOT sit in both sets,
 * or the obligation would keep re-running a cancel nothing will ever send.
 */
export const POS_CANCEL_RETRYABLE_OUTCOMES: ReadonlySet<string> = new Set([
  "helper_fault",
  "pending_retry",
  "busy",
  "deferred",
  "unsupported",
]);

export function isRetryablePosCancelOutcome(outcome: string | undefined): boolean {
  return outcome !== undefined && POS_CANCEL_RETRYABLE_OUTCOMES.has(outcome);
}

const POS_CANCEL_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "cancelled",
  "not_pushed",
  "failed",
  "blocked_configuration",
  "manual_required",
]);

/** Mirror of PETPOOJA_CANCEL_CLAIM_TTL_MS in petpooja/orderCancel.ts. */
const POS_CANCEL_CLAIM_TTL_MS = 10 * 60 * 1000;

/** claimedAt as epoch ms: number | Timestamp-like → ms (0 when absent). */
function posCancelClaimedAtMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof (value as any).toMillis === "function") {
    const ms = Number((value as any).toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  if (value && typeof (value as any).toDate === "function") {
    const ms = Number((value as any).toDate()?.getTime());
    return Number.isFinite(ms) ? ms : 0;
  }
  if (value && typeof value === "object") {
    const seconds = (value as any).seconds ?? (value as any)._seconds;
    if (typeof seconds === "number" && Number.isFinite(seconds)) return seconds * 1000;
  }
  return 0;
}

/** True while another instance holds the POS cancel lease. */
function posCancelLeaseIsLive(order: any, nowMs: number): boolean {
  const claimedAtMs = posCancelClaimedAtMs(order?.petpoojaCancelClaimedAt);
  return claimedAtMs > 0 && nowMs - claimedAtMs < POS_CANCEL_CLAIM_TTL_MS;
}

/**
 * Fallback redemption key when couponAuthority itself cannot be imported.
 * MUST mirror `couponRedemptionId` in coupons/couponAuthority.ts exactly
 * (safe ids pass through; unsafe ids are `~` + base64url) so the alert row
 * dedupes with the release path's own snapshot. Only used on import outage;
 * the lazily imported canonical function is preferred when available.
 */
function couponRedemptionIdFallback(orderId: string): string {
  const raw = String(orderId ?? "");
  if (!raw) return "";
  if (/^[A-Za-z0-9_-]+$/.test(raw)) return raw;
  return `~${Buffer.from(raw, "utf8").toString("base64url")}`;
}

/**
 * Durable attempt/error marker for a POS cancel that raised before
 * `requestPetpoojaOrderCancel` could record its own retry state (import
 * fault). Mirrors the orderCancel failure fields so the existing 5-minute
 * worker — which scans `pending`/`pending_retry`/`processing` — retries it
 * instead of the swallowed error vanishing into a log line. Never throws.
 *
 * TRANSACTIONAL, and writes NOTHING unless the order (as read inside the
 * transaction) is non-terminal AND its POS cancel lease is absent/expired:
 * a plain read-modify-write could null a live lease another instance is
 * mid-POST on (double-send) or overwrite a terminal status it just reached.
 * Without transaction support it fails closed (no write), mirroring
 * orderCancel's claim/failure writers.
 */
async function recordPosCancelHelperFaultMarker(
  orderRef: any,
  orderId: string,
  err: any
): Promise<void> {
  try {
    if (!db || typeof (db as any).runTransaction !== "function") {
      console.warn(
        `[CancelSideEffects] POS cancel retry marker skipped (no transaction support) for cancelled order ${orderId}`
      );
      return;
    }
    const nowMs = Date.now();
    const message = String(err?.message || err).slice(0, 300);
    await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(orderRef);
      if (!snap?.exists) return;
      const live = ((snap.data() || {}) as any);
      if (POS_CANCEL_TERMINAL_STATUSES.has(String(live.petpoojaCancelStatus || ""))) return;
      if (posCancelLeaseIsLive(live, nowMs)) return;
      const rawAttempts = Number(live.petpoojaCancelAttemptCount || 0);
      const prevAttempts = Number.isFinite(rawAttempts) && rawAttempts > 0 ? Math.floor(rawAttempts) : 0;
      tx.set(
        orderRef,
        {
          petpoojaCancelStatus: "pending_retry",
          petpoojaCancelAttemptCount: prevAttempts + 1,
          petpoojaCancelLastAttemptAtMs: nowMs,
          lastPetpoojaCancelError: message,
          // Same 5/10/20/40-minute curve as the KOT/POS retry budget.
          petpoojaCancelNextRetryAtMs:
            nowMs + 5 * 60_000 * 2 ** Math.min(prevAttempts, 3),
          petpoojaCancelClaimedAt: null,
        },
        { merge: true }
      );
    });
  } catch (markerErr: any) {
    console.warn(
      `[CancelSideEffects] POS cancel retry marker failed for cancelled order ${orderId}:`,
      markerErr?.message || markerErr
    );
  }
}

/**
 * Applies every cancellation obligation in order. `requestedBy` is only used
 * for the audit trail on the provider-cancel record (staff name or
 * `customer:{uid}` — never a client-supplied string).
 */
export async function applyCancelSideEffects(input: {
  orderId: string;
  requestedBy: string;
  reason?: "order_cancelled" | "staff_cancelled";
  /**
   * P3: a POS-originated cancellation already reached the kitchen, so calling
   * the vendor's "Update Order Status" back would be redundant. The shared
   * coupon release and courier cleanup still run exactly as usual.
   */
  skipPosCancel?: boolean;
  /**
   * P3/r2: a retry of an obligation whose coupon release already succeeded
   * must not double-count a one-use slot.
   */
  skipCoupon?: boolean;
  /** P3/r2: do not re-attempt a courier cancel that already succeeded. */
  skipCourier?: boolean;
}): Promise<CancelSideEffectsResult> {
  const orderId = String(input.orderId || "").trim();
  if (!orderId) {
    return {
      providerCancelAttempted: false,
      providerCancelSkipped: "missing_order_id",
      coinsRestored: "noop",
      couponReleased: "noop",
    };
  }
  const reason = input.reason ?? "order_cancelled";
  const requestedBy = String(input.requestedBy || "").trim() || "System";
  const result: CancelSideEffectsResult = {
    providerCancelAttempted: false,
    coinsRestored: "noop",
    couponReleased: "noop",
  };

  const orderRef = db.collection("orders").doc(orderId);

  // --- 1. Rider: record the intent durably, then attempt exactly one call ----
  try {
    const fresh = await orderRef.get();
    const live = fresh.exists ? ((fresh.data() || {}) as any) : {};
    const { recordAndAttemptProviderCancel } = await import("../dispatch/shadowfax.reconcile");
    // Provider binding resolution. The normalized pair (dispatchProvider +
    // dispatchOrderId) is preferred, but legacy/partial bindings may carry
    // only a per-provider alias id: deriving the id without deriving its
    // provider made those bookings silently skip the rider cancel
    // (`no_live_booking`, rider keeps driving to a cancelled order). Derive
    // the provider from the alias ONLY when dispatchOrderId is absent — if
    // a dispatchOrderId is present but dispatchProvider is absent/unusable,
    // its owning carrier is unknown, and pairing it with the first alias
    // found would cancel another carrier's rider (or the wrong booking id
    // altogether). Fail closed (`no_live_booking`) instead. When
    // dispatchOrderId is absent take ONLY the owning provider's alias —
    // never another carrier's stale alias id.
    const aliasIdFor = (p: "borzo" | "shadowfax" | "porter"): unknown =>
      p === "shadowfax"
        ? live.shadowfaxOrderId
        : p === "borzo"
          ? live.borzoOrderId
          : live.porterOrderId;
    const rawProvider =
      typeof live.dispatchProvider === "string" ? live.dispatchProvider.trim().toLowerCase() : "";
    let provider: "borzo" | "shadowfax" | "porter" | null =
      rawProvider === "borzo" || rawProvider === "shadowfax" || rawProvider === "porter"
        ? rawProvider
        : null;
    let providerOrderId: unknown = live.dispatchOrderId ?? null;
    const hasDispatchOrderId =
      providerOrderId != null && String(providerOrderId).trim() !== "";
    if (!provider && !hasDispatchOrderId) {
      for (const candidate of ["shadowfax", "borzo", "porter"] as const) {
        const aliasId = aliasIdFor(candidate);
        if (aliasId != null && String(aliasId).trim() !== "") {
          provider = candidate;
          providerOrderId = aliasId;
          break;
        }
      }
    }
    if (
      provider &&
      (providerOrderId == null || String(providerOrderId).trim() === "")
    ) {
      providerOrderId = aliasIdFor(provider) ?? null;
    }
    // Only a LIVE binding is worth a remote cancel; a delivered booking is a
    // real fulfilment and must never be cancelled from a late order flip.
    const liveBooking = provider && providerOrderId && live.deliveryStatus !== "delivered";
    // A parked ambiguous create (needs_reconciliation / pending correlation) or
    // an unconfirmed provider cancel can leave NO bound provider id while a
    // remote rider is still live. Reporting that as `no_live_booking` was a
    // silent lie — escalate it for manual provider verification instead.
    const reconciliationPending =
      live.dispatchStatus === "needs_reconciliation" ||
      live.porterDispatchStatus === "needs_reconciliation" ||
      (live.dispatchPendingCorrelation !== null &&
        live.dispatchPendingCorrelation !== undefined) ||
      !!pendingCancelBlocking(live) ||
      (live.dispatchCancelPending !== null && live.dispatchCancelPending !== undefined);
    if (input.skipCourier === true) {
      result.providerCancelSkipped = "already_attempted";
      result.courierCleanup = "attempted";
    } else if (liveBooking) {
      const attempt = await recordAndAttemptProviderCancel({
        orderId,
        provider,
        providerOrderId: String(providerOrderId),
        reason,
        requestedBy,
      });
      result.providerCancelAttempted = true;
      // r2 P3: an acknowledged-but-unconfirmed courier cancel is an explicit
      // failure, not a completed cleanup. The shared obligation must retry it.
      result.courierCleanup =
        attempt?.state === "pending" || attempt?.state === "dead_lettered"
          ? "failed"
          : "attempted";
    } else if (reconciliationPending) {
      result.providerCancelSkipped = "reconciliation_required";
      result.courierCleanup = "failed";
      const providerHint =
        (typeof live.dispatchProvider === "string" && live.dispatchProvider) ||
        (typeof live.dispatchPendingCorrelation?.provider === "string" &&
          live.dispatchPendingCorrelation.provider) ||
        null;
      const alertKey = orderId.replace(/[^A-Za-z0-9_-]/g, "_");
      await captureErrorSnapshot(
        {
          source: "dispatch",
          severity: "high",
          message: `Order ${orderId} was cancelled while a ${providerHint || "courier"} booking is awaiting reconciliation (no provider order id bound) — verify and cancel the rider with the provider manually.`,
          orderId,
          context: {
            reason: "cancel_reconciliation_required",
            provider: providerHint,
          },
        },
        { snapshotId: `err_dispatch_cancel_reconcile_${alertKey}` }
      ).catch(() => undefined);
    } else {
      result.providerCancelSkipped = "no_live_booking";
    }
  } catch (err: any) {
    // recordAndAttemptProviderCancel does not throw; a failed import/read is
    // still never allowed to surface as a cancel error.
    result.providerCancelSkipped = "helper_fault";
    const code = err?.code ?? null;
    console.warn(
      `[CancelSideEffects] provider cancellation skipped for cancelled order ${orderId} (code ${code ?? "unknown"}):`,
      err?.message || err
    );
    await captureErrorSnapshot({
      source: "dispatch",
      severity: "high",
      message: `Provider cancellation helper fault for cancelled order ${orderId}${code !== null ? ` (code ${code})` : ""} — verify rider cancellation manually`,
      orderId,
      context: {
        reason: "helper_fault",
        ...(code !== null ? { errorCode: code } : {}),
      },
      errorStack: err?.stack,
    }).catch(() => undefined);
  }

  // --- 1b. Delivery quote: hand the claimed courier price back --------------
  // An order that will never be fulfilled must not keep its single-use quote
  // claimed: retention only prunes UNBOUND quotes, so a cancelled order's
  // quote would otherwise stay bound forever. Same release path as online
  // draft retirement; only THIS order's claim is touched.
  try {
    const fresh = await orderRef.get();
    const live = fresh.exists ? ((fresh.data() || {}) as any) : {};
    result.deliveryQuoteReleased = await releaseBoundDeliveryQuote(
      orderId,
      live.deliveryQuoteId
    );
  } catch (err: any) {
    result.deliveryQuoteReleased = "failed";
    console.warn(
      `[CancelSideEffects] delivery quote release skipped for cancelled order ${orderId}:`,
      err?.message || err
    );
  }

  // --- 2. POS: cancel the order at Petpooja, exactly once --------------------
  // Placed after the rider intent (a courier on the road is the more urgent
  // cleanup) and before the coin restore. `requestPetpoojaOrderCancel` is
  // contracted never to throw, and it refuses outright when the POS never
  // received the order — so a locally-cancelled order costs no vendor call.
  try {
    if (input.skipPosCancel === true) {
      // P3: the POS told US this order is cancelled — no outbound POS cancel.
      result.posCancel = "skipped_pos_originated";
    } else {
      const { requestPetpoojaOrderCancel } = await import("../petpooja/orderCancel");
      result.posCancel = await requestPetpoojaOrderCancel({
        orderId,
        reason,
        requestedBy,
      });
    }
  } catch (err: any) {
    // A failed import or an unexpected fault must not fail the cancel, but it
    // must NOT vanish into this log line either: persist a durable retry
    // marker (the 5-minute worker scans `pending_retry`) and alert, keeping
    // `helper_fault` so the obligation stays retryable, never complete.
    result.posCancel = "helper_fault";
    console.warn(
      `[CancelSideEffects] POS cancel skipped for cancelled order ${orderId}:`,
      err?.message || err
    );
    await recordPosCancelHelperFaultMarker(orderRef, orderId, err);
    const snapshotKey = orderId.replace(/[^A-Za-z0-9_-]/g, "_");
    await captureErrorSnapshot(
      {
        source: "petpooja",
        severity: "high",
        message: `POS cancel helper fault for cancelled order ${orderId} — retry is queued on the order; verify the Petpooja cancel`,
        orderId,
        context: { reason: "pos_cancel_helper_fault" },
        errorStack: err?.stack,
      },
      { snapshotId: `err_pos_cancel_${snapshotKey}` }
    ).catch(() => undefined);
  }

  // --- 3. Grill Coins: deterministic, idempotent restore --------------------
  // No-op while `config.loyalty.redemptionEnabled` is false (no debit row can
  // exist), but wired so enabling redemption cannot silently strand coins.
  try {
    const { restoreRedeemedCoins } = await import("../customers/customerCoins");
    const restored = await restoreRedeemedCoins({ orderId });
    result.coinsRestored = restored?.alreadyDone ? "noop" : "restored";
  } catch (err: any) {
    result.coinsRestored = "failed";
    console.warn(
      `[CancelSideEffects] Grill-Coins restore failed for cancelled order ${orderId}:`,
      err?.message || err
    );
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Grill-Coins restore failed for cancelled order ${orderId} — remediate via adjustCustomerCoins`,
      orderId,
      errorStack: err?.stack,
    }).catch(() => undefined);
  }

  // --- 4. Coupon: return the held slot -------------------------------------
  // A redemption is reserved when the payment intent becomes payable, so a
  // cancelled order must hand it back or the cap leaks. Idempotent: releasing
  // twice, or releasing an order that never had a coupon, is a no-op. Never
  // throws — a failed release is alerted, not surfaced as a cancel error.
  if (input.skipCoupon === true) {
    result.couponReleased = "noop";
  } else {
    // Genuinely lazy: couponAuthority is imported dynamically inside this
    // try/catch (no static top-level import), so an authority-module fault is
    // handled here as an obligation failure, not as a failure to load this
    // module — and the alert id below stays deterministic via the fallback.
    let couponAuthority: typeof import("../coupons/couponAuthority") | null = null;
    let importErr: unknown = null;
    try {
      couponAuthority = await import("../coupons/couponAuthority");
    } catch (err) {
      importErr = err;
    }
    try {
      if (!couponAuthority) {
        throw importErr ?? new Error("Coupon authority module unavailable");
      }
      const released = await couponAuthority.releaseCouponRedemption({ orderId, reason });
      // r3: an explicit datastore failure must surface as a failure. Treating
      // it as "noop" made the obligation mark a lost slot as done.
      // `releaseCouponRedemption` itself logs at error and raises the high
      // error snapshot before resolving `{ released: false, failed: true }`.
      // An explicit non-release reason (`gateway_still_bound`,
      // `intent_mismatch`) means a slot IS held and was NOT freed — reporting
      // it as "noop" let the obligation persist completedCoupon and mark the
      // cleanup done with the slot still counted. Keep it retryable; a later
      // pass (after the gateway binding settles) converges to released/noop.
      result.couponReleased =
        released.failed === true ||
        (!released.released && typeof released.reason === "string" && released.reason !== "")
          ? "failed"
          : released.released
            ? "released"
            : "noop";
    } catch (err: any) {
      result.couponReleased = "failed";
      console.warn(
        `[CancelSideEffects] coupon release failed for cancelled order ${orderId}:`,
        err?.message || err
      );
      // Deterministic alert id even when the dynamic import itself failed
      // (namespace null): prefer the canonical key from the lazily imported
      // module, else the pure local fallback mirroring it exactly. A missing
      // id would give each retry a fresh random snapshot instead of the one
      // deterministic alert row.
      let releaseSnapshotKey = "";
      try {
        releaseSnapshotKey =
          typeof couponAuthority?.couponRedemptionId === "function"
            ? couponAuthority.couponRedemptionId(orderId)
            : couponRedemptionIdFallback(orderId);
      } catch {
        releaseSnapshotKey = couponRedemptionIdFallback(orderId);
      }
      if (!releaseSnapshotKey) releaseSnapshotKey = couponRedemptionIdFallback(orderId);
      await captureErrorSnapshot(
        {
          source: "payments",
          severity: "high",
          message: `Coupon redemption release failed for cancelled order ${orderId} — release it manually`,
          orderId,
          errorStack: err?.stack,
        },
        { snapshotId: `err_coupon_release_${releaseSnapshotKey}` }
      ).catch(() => undefined);
    }
  }

  return result;
}
