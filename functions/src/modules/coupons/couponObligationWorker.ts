import { db } from "../../core/firebase";
import { classifyFirestoreError } from "../../core/utils/firestoreErrors";
import {
  COUPON_CONFLICTS,
  COUPON_OBLIGATION_HOLD_MS,
  COUPON_OBLIGATIONS,
  GATEWAY_RELEASE_SAFETY_MARGIN_MS,
  commitCouponForFulfilledCapture,
  couponRedemptionId,
  flagCouponConflictWithOutcome,
  noteCouponConflict,
  releaseCouponRedemption,
  releaseExpiredGatewaySlot,
  settleCouponObligation,
} from "./couponAuthority";

const PERMANENT_FAULT_ALERT_SUPPRESSION_TTL_MS = 10 * 60 * 1000;
const PERMANENT_FAULT_ALERT_SUPPRESSION_MAX_ENTRIES = 1000;
/** Consecutive thrown sweeps before a row is flagged and the cursor moves on. */
export const COUPON_EXCEPTION_FAULT_CAP = 5;

/** Pure decision for a thrown obligation row (exported for tests). */
export function nextExceptionFaultState(
  obligation: Record<string, any> | null | undefined
): { attempts: number; capped: boolean } {
  const parsed = Number(obligation?.exceptionFaultCount);
  const attempts = (Number.isFinite(parsed) ? parsed : 0) + 1;
  return { attempts, capped: attempts >= COUPON_EXCEPTION_FAULT_CAP };
}
const permanentFaultAlertAtMs = new Map<string, number>();

/**
 * Consecutive release faults after which the row leaves automation (flagged for
 * a human). Retrying a transient fault is correct; retrying one for ever at the
 * head of the lane starves every row behind it.
 */
export const COUPON_RELEASE_FAULT_FLAG_THRESHOLD = 5;

function isPermanentFaultAlertSuppressed(key: string, nowMs: number): boolean {
  const lastMs = permanentFaultAlertAtMs.get(key);
  if (lastMs === undefined) return false;
  if (nowMs < lastMs || nowMs - lastMs >= PERMANENT_FAULT_ALERT_SUPPRESSION_TTL_MS) {
    permanentFaultAlertAtMs.delete(key);
    return false;
  }
  return true;
}

function recordPermanentFaultAlert(key: string, nowMs: number): void {
  for (const [k, ts] of permanentFaultAlertAtMs) {
    if (nowMs < ts || nowMs - ts >= PERMANENT_FAULT_ALERT_SUPPRESSION_TTL_MS) {
      permanentFaultAlertAtMs.delete(k);
    }
  }
  if (permanentFaultAlertAtMs.has(key)) {
    permanentFaultAlertAtMs.delete(key);
  }
  while (permanentFaultAlertAtMs.size >= PERMANENT_FAULT_ALERT_SUPPRESSION_MAX_ENTRIES) {
    const oldestKey = permanentFaultAlertAtMs.keys().next().value;
    if (oldestKey === undefined) break;
    permanentFaultAlertAtMs.delete(oldestKey);
  }
  permanentFaultAlertAtMs.set(key, nowMs);
}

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
  // A TERMINAL-WITHOUT-SALE order is not a sale even though it carries the
  // `paymentChannel: "razorpay"` marker stamped at confirmation (that marker
  // is never cleared on cancel/refund). Treating it as captured made the
  // release branch unreachable for every gateway order, so the drainer
  // COMMITTED (burned) a coupon on a refunded/cancelled sale.
  if (isTerminalWithoutSale(order)) return false;
  if (order.paymentChannel === "razorpay") return true;
  const status = String(order.paymentStatus ?? order.payment?.status ?? "").toLowerCase();
  return status === "completed" || status === "captured" || status === "paid";
}

function isTerminalWithoutSale(order: any): boolean {
  if (!order) return false;
  const status = String(order.paymentStatus ?? order.payment?.status ?? "").toLowerCase();
  const rawStatus = order.status;
  const code = String(
    typeof rawStatus === "string" ? rawStatus : rawStatus?.code ?? ""
  )
    .trim()
    .toUpperCase();
  const refundStatus = String(order.refundStatus ?? order.payment?.refundStatus ?? "")
    .trim()
    .toLowerCase();
  // IMPORTANT (M2): a DECLINED ATTEMPT (`payment.status: "failed"`) is NOT
  // terminal - the gateway order stays payable and the retry needs the slot.
  // Only an order-level cancellation/refund, or an expired intent, frees it.
  // A FULL refund is also terminal-without-sale: the sale was reversed, so the
  // coupon must be returned, never committed.
  return (
    status === "cancelled" ||
    status === "refunded" ||
    code === "CANCELLED" ||
    code === "CANCELED" ||
    code === "REFUNDED" ||
    refundStatus === "refunded"
  );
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
  // A row this pass FAILED on (a release fault or a drain exception) must not
  // be left BEHIND the advanced cursor: it stays `pending` for ever while the
  // lane keeps queuing newer rows ahead of the wrap. Live holds and
  // gateway-bound rows are deliberate pending states, so they do not pin it.
  let firstUnsettledId: string | null = null;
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
    const conflictDocId = obligationId || couponRedemptionId(obligation.orderId);
    let existingConflict: any = null;
    if (conflictDocId) {
      try {
        const conflictSnap = await db.collection(COUPON_CONFLICTS).doc(conflictDocId).get();
        existingConflict = conflictSnap?.exists ? (conflictSnap.data() as any) : null;
        if (
          existingConflict &&
          (existingConflict.stranded === true ||
            existingConflict.obligationStatus === "stranded" ||
            existingConflict.obligationStatus === "flagged" ||
            existingConflict.reason === "obligation_coupon_unreadable")
        ) {
          result.stranded += 1;
          continue;
        }
      } catch {
        existingConflict = null;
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
    const note = (
      reason: string,
      extra: Record<string, any> = {},
      skipRedemptionRead = false
    ) =>
      noteCouponConflict(
        obligation.orderId,
        reason,
        { ...extra, obligationId },
        obligationId || undefined,
        skipRedemptionRead ? { skipRedemptionRead: true } : undefined
      );

    let order: any = null;
    try {
      const orderSnap = await db.collection("orders").doc(obligation.orderId).get();
      order = orderSnap?.exists ? orderSnap.data() : null;
    } catch (err: any) {
      // Unreadable order: never guess — leave the obligation pending so the next
      // sweep retries. A datastore outage is not evidence of anything.
      const { code: firestoreCode } = classifyFirestoreError(err);
      await note("obligation_order_unreadable", {
        firestoreCode: firestoreCode ?? null,
        detail: String(err?.message || err).slice(0, 200),
      });
      result.left += 1;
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
        const alertKey = conflictDocId || obligation.orderId;
        const suppressPermAlert = isPermanentFaultAlertSuppressed(alertKey, nowMs);
        let outcome: "committed" | "noop" | "none" | "flagged" | "pending";
        try {
          outcome = await commitCouponForFulfilledCapture(
            obligation.orderId,
            gateway,
            suppressPermAlert ? { suppressAlert: true } : undefined
          );
        } catch (err: any) {
          if (err?.code === "COUPON_REDEMPTION_READ_FAILED") {
            if (!suppressPermAlert) {
              recordPermanentFaultAlert(alertKey, nowMs);
            }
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
          permanentFaultAlertAtMs.delete(alertKey);
          result.committed += 1;
        } else if (outcome === "noop") {
          permanentFaultAlertAtMs.delete(alertKey);
          // The slot IS committed; only the obligation record lagged. Close it
          // rather than retrying a harmless no-op for ever.
          await settleCouponObligation(obligation.orderId, nowMs);
          result.committed += 1;
        } else if (outcome === "none") {
          permanentFaultAlertAtMs.delete(alertKey);
          // Captured money with no redemption to consume: the usage already
          // cannot be counted, and re-queueing it changes nothing.
          await recordFlagOutcome("obligation_without_redemption", {});
        } else if (outcome === "pending") {
          // Transient fault: obligation stayed `pending` with a non-terminal
          // `coupon_commit_unreadable` note; retry next tick. PIN the cursor so
          // a full page cannot advance past it: with a sustained backlog every
          // later page is full and the cursor would never reset to the head.
          firstUnsettledId ??= doc.id;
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
          result.left += 1;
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
          result.left += 1;
          continue;
        }
        if (check.state !== "non_capturable") {
          // `uncertain`: incomplete evidence, retry next tick (visible).
          await note("obligation_gateway_uncertain", { detail: check.reason ?? null });
          result.left += 1;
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
        const releaseAlertKey = `release:${conflictDocId || obligation.orderId}`;
        const suppressedByMap = isPermanentFaultAlertSuppressed(releaseAlertKey, nowMs);
        const persistedReleaseAlertAtMs =
          typeof existingConflict?.releaseAlertedAtMs === "number" &&
          Number.isFinite(existingConflict.releaseAlertedAtMs)
            ? existingConflict.releaseAlertedAtMs
            : null;
        const suppressedByPersisted =
          persistedReleaseAlertAtMs !== null &&
          nowMs >= persistedReleaseAlertAtMs &&
          nowMs - persistedReleaseAlertAtMs < PERMANENT_FAULT_ALERT_SUPPRESSION_TTL_MS;
        if (!suppressedByMap && suppressedByPersisted && persistedReleaseAlertAtMs !== null) {
          // Seed the bounded in-process map from durable state so a subsequent
          // coupon_conflicts read failure in the same outage still suppresses
          // until the original TTL window elapses.
          recordPermanentFaultAlert(releaseAlertKey, persistedReleaseAlertAtMs);
        }
        const suppressReleaseAlert = suppressedByMap || suppressedByPersisted;
        const release = await releaseCouponRedemption(
          {
            orderId: obligation.orderId,
            reason: expired ? "intent_expired" : "order_terminal",
          },
          suppressReleaseAlert ? { suppressAlert: true } : undefined
        );
        if (release.released) {
          permanentFaultAlertAtMs.delete(releaseAlertKey);
          result.released++;
        } else if (release.failed) {
          if (!suppressReleaseAlert) {
            recordPermanentFaultAlert(releaseAlertKey, nowMs);
          }
          const alertTimestampToPersist = !suppressReleaseAlert
            ? nowMs
            : persistedReleaseAlertAtMs === null
              ? permanentFaultAlertAtMs.get(releaseAlertKey)
              : undefined;
          // A release fault that repeats on every sweep would otherwise occupy
          // the head of the lane for ever (retrying it is correct, but it must
          // not starve rows behind it indefinitely). After N consecutive faults
          // the row leaves automation and a human owns it.
          const releaseFaultStreak = Number(existingConflict?.releaseFaultStreak ?? 0) + 1;
          const flagRepeatedFault = releaseFaultStreak >= COUPON_RELEASE_FAULT_FLAG_THRESHOLD;
          if (flagRepeatedFault) {
            await recordFlagOutcome(
              "obligation_release_fault_repeated",
              {
                code: obligation.code ?? existingConflict?.code ?? null,
                customerId: obligation.customerId ?? existingConflict?.customerId ?? null,
                firestoreCode: release.firestoreCode ?? release.code ?? null,
                releaseFaultStreak,
              },
              true
            );
          } else {
            await note(
              "obligation_release_failed",
              {
                code: obligation.code ?? existingConflict?.code ?? null,
                customerId: obligation.customerId ?? existingConflict?.customerId ?? null,
                firestoreCode: release.firestoreCode ?? release.code ?? null,
                readErrorCode: release.firestoreCode ?? release.code ?? null,
                releaseFaultStreak,
                ...(alertTimestampToPersist !== undefined
                  ? { releaseAlertedAtMs: alertTimestampToPersist }
                  : {}),
              },
              true
            );
            firstUnsettledId ??= doc.id;
            result.left++;
          }
        } else if (release.reason === "gateway_still_bound") {
          // A gateway-bound slot is a DELIBERATE hold, not a fault: it cannot be
          // settled by this worker until the gateway releases it, so it must not
          // pin the cursor (live holds legitimately occupy pages for a while).
          result.left++;
        } else {
          permanentFaultAlertAtMs.delete(releaseAlertKey);
          result.flagged++;
        }
        continue;
      }
      // Live/not-yet-expired obligation: expected to stay pending, cursor moves on.
      result.left += 1;
    } catch (err: any) {
      console.warn(`[Coupons] obligation drain failed for ${obligation.orderId}:`, err?.message || err);
      // An obligation that THROWS on every sweep used to pin the cursor at the
      // head for ever (`firstUnsettledId` = first row), starving every later
      // obligation. The release-fault cap already flags after N faults; mirror
      // it for thrown exceptions so the row becomes operator-visible and the
      // cursor can move past it.
      const { attempts, capped } = nextExceptionFaultState(obligation);      try {
        await doc.ref.set(
          {
            exceptionFaultCount: attempts,
            lastExceptionAtMs: Date.now(),
            lastExceptionMessage: String(err?.message || err).slice(0, 200),
            ...(capped
              ? { status: "flagged", exceptionFlagged: true, exceptionFlaggedAtMs: Date.now() }
              : {}),
          },
          { merge: true }
        );
      } catch {
        // The flag write is best effort; the cursor decision below still stands.
      }
      if (capped) {
        result.flagged += 1;
        continue;
      }
      firstUnsettledId ??= doc.id;
      result.left += 1;
    }
  }
  // Cursor discipline: advance past the page only when every row was settled.
  // Otherwise stop BEFORE the first unsettled row (null when it is the first),
  // so a transient failure is retried instead of being parked behind the
  // cursor while the lane keeps filling.
  const unsettledIndex = firstUnsettledId
    ? docs.findIndex((d: any) => d.id === firstUnsettledId)
    : -1;
  const nextCursor =
    unsettledIndex >= 0
      ? unsettledIndex > 0
        ? docs[unsettledIndex - 1].id
        : null
      : docs.length === limit
        ? docs[docs.length - 1].id
        : null;
  await cursorRef.set({ after: nextCursor });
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
