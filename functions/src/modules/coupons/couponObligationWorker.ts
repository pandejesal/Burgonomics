import { db } from "../../core/firebase";
import {
  COUPON_CONFLICTS,
  COUPON_OBLIGATION_HOLD_MS,
  COUPON_OBLIGATIONS,
  GATEWAY_RELEASE_SAFETY_MARGIN_MS,
  commitCouponForFulfilledCapture,
  flagCouponConflictWithOutcome,
  noteCouponConflict,
  releaseCouponRedemption,
  releaseExpiredGatewaySlot,
  settleCouponObligation,
} from "./couponAuthority";

export type GatewayCheck =
  | { state: "non_capturable"; gatewayOrderId: string; checkedAtMs: number }
  | { state: "capturable"; gatewayOrderId: string; checkedAtMs: number }
  | { state: "uncertain"; gatewayOrderId: string; checkedAtMs: number; reason?: string };

export interface WorkerDeps {
  nowMs?: number;
  /** Provider boundary. In production it is wired to Razorpay; tests inject mocks. */
  gatewayVerifier?: (gatewayOrderId: string) => Promise<GatewayCheck>;
}

/**
 * r5: decide whether a gateway order can no longer capture. A payment that is
 * captured, authorised/authorized or otherwise in-flight makes the order
 * CAPTURABLE; an empty/invalid/unreadable answer is UNCERTAIN and keeps the
 * hold. Only a well-formed empty payment list proves NON-CAPTURABLE.
 */
export async function verifyGatewayNonCapturable(
  gatewayOrderId: string,
  payments: any[],
  nowMs: number
): Promise<GatewayCheck> {
  if (!gatewayOrderId || !Array.isArray(payments)) {
    return { state: "uncertain", gatewayOrderId, checkedAtMs: nowMs, reason: "invalid_provider_answer" };
  }
  const blocking = payments.some((p: any) => {
    const status = String(p?.status ?? "").toLowerCase();
    return (
      status === "captured" || status === "authorized" || status === "authorised" ||
      status === "pending" || status === "processing" || status === "created" ||
      (typeof p?.amount === "number" && p.amount > 0 && Number(p?.amount_refunded ?? 0) < p.amount)
    );
  });
  return { state: blocking ? "capturable" : "non_capturable", gatewayOrderId, checkedAtMs: nowMs };
}

/**
 * M3 — the drain for durable coupon obligations.
 *
 * An online checkout reserves a slot and records an obligation in the SAME
 * transaction. Capture used to reconcile on a best-effort call; if the process
 * died between the two, the obligation sat pending for ever and the slot was
 * eventually lost. This worker is the durable resolver: it settles captured
 * sales, releases terminal/cancelled ones, and leaves live ones pending.
 *
 * The SLOT itself is counted only while its intent is payable (its own
 * `expiresAtMs`, see `liveUsage`); this worker's hold window is how long the
 * OBLIGATION is retried and before the gateway is asked whether a release is
 * safe. If a capture lands after the slot expired, the commit refuses and flags
 * it instead of double-counting the freed slot.
 *
 * EVERY non-settling exit leaves durable evidence. A CONTRADICTION (two durable
 * records disagree, or a release fence moved) is TERMINAL: the obligation is
 * flagged and a `coupon_conflicts` row names the reason, so the same impossible
 * row is not re-queued on every sweep. INCOMPLETE evidence (a provider outage, an
 * unreadable answer) leaves the row retryable but still writes its conflict row,
 * so a fault that never clears is visible instead of silent.
 */
export interface DrainResult {
  committed: number;
  released: number;
  left: number;
  flagged: number;
  stranded: number;
}

function isCaptured(order: any): boolean {
  if (!order) return false;
  if (order.paymentChannel === "razorpay") return true;
  const status = String(order.paymentStatus ?? order.payment?.status ?? "").toLowerCase();
  return status === "completed" || status === "captured" || status === "paid";
}

function isTerminalWithoutSale(order: any): boolean {
  if (!order) return false;
  const status = String(order.paymentStatus ?? order.payment?.status ?? "").toLowerCase();
  const code = String(order.status?.code ?? "").toUpperCase();
  // IMPORTANT (M2): a DECLINED ATTEMPT (`payment.status: "failed"`) is NOT
  // terminal — the gateway order stays payable and the retry needs the slot.
  // Only an order-level cancellation/refund, or an expired intent, frees it.
  return status === "cancelled" || status === "refunded" || code === "CANCELLED";
}

export async function drainCouponObligations(limit = 50, deps: WorkerDeps = {}): Promise<DrainResult> {
  const result: DrainResult = { committed: 0, released: 0, left: 0, flagged: 0, stranded: 0 };
  const nowMs = deps.nowMs ?? Date.now();
  const ref: any = db.collection(COUPON_OBLIGATIONS);
  if (typeof ref?.where !== "function") return result;

  const cursorRef = db.collection('scheduler_cursors').doc('coupon_obligations_v1');
  const cursor = (await cursorRef.get()).data()?.after;
  let query = ref.where("status", "==", "pending").orderBy('__name__');
  if (cursor) query = query.startAfter(cursor);
  const snap = await query.limit(limit).get();
  const docs = Array.isArray(snap?.docs) ? snap.docs : [];
  for (const doc of docs) {
    const obligation = doc.data() as any;
    if (!obligation?.orderId) continue;

    // The obligation document the human must see if this row cannot be settled.
    // It is the scanned id, NOT a re-derivation: a flagged obligation that lands
    // on a different document would stay `pending` in this lane for ever.
    const obligationId: string = typeof doc.id === "string" && doc.id ? doc.id : "";

    // Skip obligations already marked terminal/stranded (either on the row
    // itself or on its companion `coupon_conflicts` doc when a correlated
    // obligation-write fault left `coupon_obligations.status === "pending"`).
    if (obligation.status === "flagged" || obligation.status === "stranded") {
      result.stranded += 1;
      continue;
    }
    if (obligationId) {
      try {
        const conflictSnap = await db.collection(COUPON_CONFLICTS).doc(obligationId).get();
        const conflict = conflictSnap?.exists ? (conflictSnap.data() as any) : null;
        if (
          conflict &&
          (conflict.stranded === true ||
            conflict.obligationStatus === "stranded" ||
            conflict.obligationStatus === "flagged" ||
            conflict.reason === "obligation_coupon_unreadable")
        ) {
          result.stranded += 1;
          continue;
        }
      } catch {
        // Best-effort dedup check: if coupon_conflicts is unreadable, fall
        // through to normal processing instead of silently dropping pending work.
      }
    }

    /**
     * TERMINAL: the evidence is a CONTRADICTION that no later sweep can resolve
     * (two durable records disagree, or a generation fence moved). The row leaves
     * this lane and a human owns it. This is what stops the same contradiction
     * being retried on every tick with only an in-memory counter to show for it.
     */
    const flag = (reason: string, extra: Record<string, any> = {}, skipRedemptionRead = false) =>
      flagCouponConflictWithOutcome(
        obligation.orderId,
        reason,
        { ...extra, obligationId },
        obligationId || undefined,
        skipRedemptionRead ? { skipRedemptionRead: true } : undefined
      );

    const recordFlagOutcome = async (
      reason: string,
      extra: Record<string, any> = {},
      skipRedemptionRead = false
    ): Promise<void> => {
      const ok = await flag(reason, extra, skipRedemptionRead);
      if (ok) result.flagged += 1;
      else result.stranded += 1;
    };

    /**
     * RETRYABLE: the evidence is merely INCOMPLETE (provider outage, unreadable
     * answer) so a later sweep can still settle the row. The obligation stays
     * `pending`; the conflict row exists purely so the fault is visible.
     */
    const note = (reason: string, extra: Record<string, any> = {}) =>
      noteCouponConflict(
        obligation.orderId,
        reason,
        { ...extra, obligationId },
        obligationId || undefined
      );

    let order: any = null;
    try {
      const orderSnap = await db.collection("orders").doc(obligation.orderId).get();
      order = orderSnap?.exists ? orderSnap.data() : null;
    } catch {
      // Unreadable order: never guess — leave the obligation pending so the next
      // sweep retries. A datastore outage is not evidence of anything.
      result.flagged += 1;
      continue;
    }

    try {
      if (isCaptured(order)) {
        const gateway = order?.payment?.razorpayOrderId ?? order?.['payment.razorpayOrderId'];
        if (obligation.gatewayOrderId && (order.paymentChannel !== 'razorpay' || obligation.gatewayOrderId !== gateway)) {
          await recordFlagOutcome("obligation_gateway_drift", {
            obligationGatewayOrderId: obligation.gatewayOrderId,
            orderGatewayOrderId: typeof gateway === "string" ? gateway : null,
            orderPaymentChannel: order?.paymentChannel ?? null,
          });
          continue;
        }
        // The TOTAL commit wrapper: a refusal it converts (binding/generation
        // mismatch, missing slot) already wrote durable evidence and left the
        // obligation terminal, so this lane cannot spin on it. A permanent
        // COUPON_REDEMPTION_READ_FAILED is also terminal for automation: write
        // the conflict from the ALREADY-KNOWN error (no second read of the
        // failed doc) and surface stranded if the obligation write also fails.
        let outcome: "committed" | "noop" | "none" | "flagged" | "pending";
        try {
          outcome = await commitCouponForFulfilledCapture(obligation.orderId, gateway);
        } catch (err: any) {
          if (err?.code === "COUPON_REDEMPTION_READ_FAILED") {
            await recordFlagOutcome(
              "obligation_coupon_unreadable",
              {
                firestoreCode: err?.firestoreCode ?? null,
                readErrorCode: err?.firestoreCode ?? null,
              },
              true
            );
            continue;
          }
          throw err;
        }
        if (outcome === "committed") {
          result.committed += 1;
        } else if (outcome === "noop") {
          // The slot IS committed; only the obligation record lagged. Close it
          // rather than retrying a harmless no-op for ever.
          await settleCouponObligation(obligation.orderId, nowMs);
          result.committed += 1;
        } else if (outcome === "none") {
          // Captured money with no redemption to consume: the usage already
          // cannot be counted, and re-queueing it changes nothing.
          await recordFlagOutcome("obligation_without_redemption", {});
        } else if (outcome === "pending") {
          // Transient fault: obligation stayed `pending` with a non-terminal
          // `coupon_commit_unreadable` note; retry next tick.
          result.left += 1;
        } else {
          // `flagged` — the commit itself recorded the contradiction and set the
          // obligation terminal (commit-after-expiry / cap / terminal refund).
          result.flagged += 1;
        }
        continue;
      }
      const expired =
        typeof obligation.createdAtMs === "number" &&
        nowMs - obligation.createdAtMs > COUPON_OBLIGATION_HOLD_MS + GATEWAY_RELEASE_SAFETY_MARGIN_MS;
      if (obligation.gatewayOrderId && expired) {
        // r5: a gateway-bound slot is NEVER released on a local TTL guess.
        // Verify with the provider (mocked in tests) that no capture or
        // authorisation can still land, then release fenced and atomic.
        if (!deps.gatewayVerifier) {
          // Without a verifier this wiring can never produce the proof the
          // release needs, so re-queueing it is a silent infinite retry.
          await recordFlagOutcome("obligation_verifier_missing", {});
          continue;
        }
        let check: GatewayCheck;
        try {
          check = await deps.gatewayVerifier(obligation.gatewayOrderId);
        } catch (err: any) {
          // TRANSIENT (provider or transport): a later tick can still release, so
          // the hold stays — but never silently.
          await note("obligation_verifier_error", {
            detail: String(err?.message || err).slice(0, 200),
          });
          result.flagged += 1;
          continue;
        }
        if (check.gatewayOrderId !== obligation.gatewayOrderId) {
          // The answer describes a DIFFERENT gateway order: it proves nothing
          // about this slot, and no retry can fix a mis-wired verifier.
          await recordFlagOutcome("obligation_verifier_gateway_mismatch", {
            checkedGatewayOrderId: check.gatewayOrderId ?? null,
          });
          continue;
        }
        if (check.state === "capturable") {
          // A capture may still land: the HOLD is correct, not a contradiction.
          result.flagged += 1;
          continue;
        }
        if (check.state !== "non_capturable") {
          // `uncertain`: incomplete evidence, retry next tick (visible).
          await note("obligation_gateway_uncertain", { detail: check.reason ?? null });
          result.flagged += 1;
          continue;
        }
        const outcome = await releaseExpiredGatewaySlot({
          orderId: obligation.orderId,
          gatewayOrderId: obligation.gatewayOrderId,
          slotId: obligation.slotId ?? doc.id,
          version: obligation.version,
          nowMs,
        });
        if (outcome === "released") {
          result.released += 1;
        } else {
          // The fence moved (or the binding is gone): retrying the SAME
          // obligation generation can never release it. Contradiction, not retry.
          await recordFlagOutcome("obligation_release_mismatch", {
            slotId: obligation.slotId ?? doc.id,
            version: obligation.version ?? null,
          });
        }
        continue;
      }
      if (isTerminalWithoutSale(order) || expired) {
        const release = await releaseCouponRedemption({
          orderId: obligation.orderId,
          reason: expired ? "intent_expired" : "order_terminal",
        });
        if (release.released) result.released++;
        else if (release.failed) {
          await note("obligation_release_failed", {
            firestoreCode: release.firestoreCode ?? release.code ?? null,
          });
          result.left++;
        } else if (release.reason === "gateway_still_bound") result.left++;
        else result.flagged++;
        continue;
      }
      result.left += 1;
    } catch (err: any) {
      console.warn(`[Coupons] obligation drain failed for ${obligation.orderId}:`, err?.message || err);
      result.flagged += 1;
    }
  }
  await cursorRef.set({after: docs.length === limit ? docs[docs.length-1].id : null});
  return result;
}

/**
 * Production provider boundary. No live calls happen here in tests: unit tests
 * inject their own verifier into drainCouponObligations directly. This wrapper
 * is the only place that talks to Razorpay, and any uncertainty (including a
 * transport error) is surfaced as `uncertain` so the slot stays held.
 */
async function productionGatewayVerifier(gatewayOrderId: string): Promise<GatewayCheck> {
  const nowMs = Date.now();
  try {
    const { getRazorpayClient } = await import("../payments/razorpayClient");
    const rzp: any = getRazorpayClient();
    let payments: any[];
    if (typeof rzp?.orders?.fetchPayments === "function") {
      const res = await rzp.orders.fetchPayments(gatewayOrderId);
      payments = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
      if (!payments.length && res?.count !== 0 && !Array.isArray(res)) {
        return { state: "uncertain", gatewayOrderId, checkedAtMs: nowMs, reason: "invalid_provider_answer" };
      }
    } else if (typeof rzp?.payments?.all === "function") {
      const res = await rzp.payments.all({ order_id: gatewayOrderId, count: 100 });
      payments = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
    } else {
      return { state: "uncertain", gatewayOrderId, checkedAtMs: nowMs, reason: "provider_unavailable" };
    }
    return verifyGatewayNonCapturable(gatewayOrderId, payments, nowMs);
  } catch (err: any) {
    return { state: "uncertain", gatewayOrderId, checkedAtMs: nowMs, reason: err?.message || "provider_error" };
  }
}

/** Convenience wrapper so a scheduler registers one named callable. */
export async function drainCouponObligationsScheduled(): Promise<DrainResult> {
  return drainCouponObligations(100, { gatewayVerifier: productionGatewayVerifier });
}
