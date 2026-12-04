import { captureErrorSnapshot } from "../../core/errors";
import { db } from "../../core/firebase";
// Static: the snapshot key must be derivable even when the coupon authority
// module cannot be dynamically imported — the very outage the snapshot reports.
// `couponRedemptionId` is pure and needs none of the release path's state.
import { couponRedemptionId } from "../coupons/couponAuthority";

/**
 * F24 — the ONE place an order cancellation's post-commit obligations live.
 *
 * Extracted behaviour-identically from orderStatus.ts so that BOTH the staff
 * KDS bump (`POST /orders/bumpStatus`) and the customer-owned cancel
 * (`POST /orders/customerCancel`) converge on the same three helpers:
 *
 *   1. a DURABLE provider-cancel intent recorded on the order BEFORE the wire
 *      call (retried by the existing 5-minute reconciler tick),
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
  coinsRestored: "restored" | "noop" | "failed";
  /** Petpooja cancel outcome — absent when the POS never received the order. */
  posCancel?: string;
  couponReleased: "released" | "noop" | "failed";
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
    const provider = (live.dispatchProvider || null) as "borzo" | "shadowfax" | "porter" | null;
    const providerOrderId =
      live.dispatchOrderId ??
      live.shadowfaxOrderId ??
      live.borzoOrderId ??
      live.porterOrderId ??
      null;
    // Only a LIVE binding is worth a remote cancel; a delivered booking is a
    // real fulfilment and must never be cancelled from a late order flip.
    const liveBooking = provider && providerOrderId && live.deliveryStatus !== "delivered";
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
    // A failed import or an unexpected fault must not fail the cancel; the
    // order doc keeps whatever cancel state it had, and the 5-minute worker
    // owns any recorded intent.
    result.posCancel = "helper_fault";
    console.warn(
      `[CancelSideEffects] POS cancel skipped for cancelled order ${orderId}:`,
      err?.message || err
    );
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
    // The release call keeps its dynamic import so an authority-module fault is
    // handled here as an obligation failure, not as a failure to load this
    // module. Only the pure key helper above is static, so that fault cannot
    // also make the alert id random.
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
      result.couponReleased =
        released.failed === true ? "failed" : released.released ? "released" : "noop";
    } catch (err: any) {
      result.couponReleased = "failed";
      console.warn(
        `[CancelSideEffects] coupon release failed for cancelled order ${orderId}:`,
        err?.message || err
      );
      // Never derive the id from the dynamically imported namespace: in the
      // outage case it is null, and a missing id gives each retry a fresh
      // random snapshot instead of the one deterministic alert row.
      const releaseSnapshotKey = couponRedemptionId(orderId);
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
