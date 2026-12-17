import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { db } from "../../core/firebase";
import { dispatchFCM } from "../notifications/fcm.service";
import {
  applyCancelSideEffects,
  isRetryablePosCancelOutcome,
  type CancelSideEffectsResult,
} from "../orders/cancelSideEffects";

/**
 * P3 — POS-originated cancellations must still run the SHARED cancel side
 * effects (coupon release, courier cleanup, coin restore) exactly once, without
 * calling the vendor's "Update Order Status" back.
 *
 * A trusted callback writes `status: cancelled` in its own transaction. The
 * durable obligation persisted WITH that transition means an interrupt after
 * commit cannot lose the cleanup. r2 hardening:
 *   - the worker reclaims EXPIRED `processing` leases, not just `pending` rows;
 *   - every result write is fenced to the claim token, so a takeover's newer
 *     state is never clobbered by a late stale result;
 *   - an explicit coupon/courier/coin failure is RETRIED, never marked done;
 *   - a cleanup that keeps failing is DEAD-LETTERED after a bounded attempt
 *     budget (`status: "failed"`, one deduped ops snapshot + one branch
 *     alert) instead of sitting in `pending` forever, invisible;
 *   - each lane is paged with `orderBy("__name__")` + a persistent cursor, so
 *     a lane larger than one tick's page cap cannot starve the rows behind it;
 *   - the drain runs even while the outbound POS bridge is disabled (these
 *     obligations do not call the vendor at all).
 */
export const POS_CANCEL_SIDE_EFFECT_COLLECTION = "petpoojaCancelSideEffectObligations";

/** How long a claimed obligation blocks another drainer (mirrors the POS cancel lease). */
export const POS_SIDE_EFFECT_CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * Attempt budget for one obligation.
 *
 * `attempts` is incremented by the CLAIM transaction, so this counts DRAINS,
 * not just POS POSTs: every failure class this obligation can record (coupon
 * release, helper fault, coin restore, retryable POS outcome, an unexpected
 * throw) eventually has to stop. Before this cap a permanently failing
 * cleanup rewrote `status: "pending"` on every tick — forever — with no
 * snapshot and no alert, so nobody ever learned the coupon/courier/coin work
 * never completed. On exhaustion the obligation is written `failed` (a
 * terminal lane the claim refuses), ONE deduped snapshot is captured and the
 * branch is paged once (mirrors the KOT dead-letter pattern in
 * `petpooja.scheduler.ts`).
 */
export const POS_SIDE_EFFECT_MAX_ATTEMPTS = 4;

const OBLIGATION_SCAN_LIMIT = 100;
/** Bounded pagination per lane per tick: at most 5 pages (500 obligations). */
const OBLIGATION_SCAN_MAX_PAGES = 5;
/**
 * Persistent keyset cursor per lane (same collection/pattern the POS cancel
 * worker uses), so a lane with more open obligations than one page resumes
 * AFTER the last handled document next tick instead of re-reading the same
 * head forever and starving every row behind it.
 */
const OBLIGATION_SCAN_CURSOR_COLLECTION = "scheduler_locks";
const OBLIGATION_SCAN_CURSOR_PREFIX = "petpooja-cancel-side-effect-scan-";

function obligationId(orderId: string): string {
  return `pcs_${orderId}`;
}

function numberField(raw: any): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw.toMillis === "function") {
    const ms = Number(raw.toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function newClaimToken(nowMs: number): string {
  return `${nowMs}-${Math.random().toString(36).slice(2)}`;
}

/**
 * A terminal obligation: `done` (cleanup completed) or `failed` (the attempt
 * budget was spent and ops was paged). A replayed POS callback for the same
 * order must not re-open either — re-opening `failed` would restart the clock
 * and page the branch again for work a human already owns.
 */
function isTerminalObligation(data: any): boolean {
  return data?.status === "done" || data?.status === "failed";
}

async function readObligationScanCursor(lane: string): Promise<string> {
  try {
    if (!db || typeof (db as any).collection !== "function") return "";
    const collection = db.collection(OBLIGATION_SCAN_CURSOR_COLLECTION) as any;
    if (typeof collection?.doc !== "function") return "";
    const snap = await collection
      .doc(`${OBLIGATION_SCAN_CURSOR_PREFIX}${lane}`)
      .get();
    const value = snap?.exists ? (snap.data() || {})?.cursorId : "";
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeObligationScanCursor(lane: string, cursorId: string): Promise<void> {
  try {
    if (!db || typeof (db as any).collection !== "function") return;
    const collection = db.collection(OBLIGATION_SCAN_CURSOR_COLLECTION) as any;
    if (typeof collection?.doc !== "function") return;
    await collection
      .doc(`${OBLIGATION_SCAN_CURSOR_PREFIX}${lane}`)
      .set({ cursorId: cursorId || "", updatedAt: Date.now() }, { merge: true });
  } catch (err: any) {
    // Never fatal: a lost cursor only re-scans the lane from its head.
    logger.warn(
      `[Petpooja Cancel Side Effects] ${lane} cursor write failed (non-blocking):`,
      err?.message || err
    );
  }
}

/**
 * Write the obligation INSIDE the caller's status transaction. Deterministic id
 * + a no-reset merge makes a replay of the same callback idempotent; the claim
 * below re-checks fresh state before running anything.
 */
export async function enqueuePosCancelSideEffectsTx(
  tx: any,
  orderId: string,
  branchId: string | null
): Promise<void> {
  const ref = db.collection(POS_CANCEL_SIDE_EFFECT_COLLECTION).doc(obligationId(orderId));
  const snap = await tx.get(ref);
  if (snap?.exists && isTerminalObligation(snap.data())) return; // never re-open a finished/dead-lettered cleanup
  tx.set(
    ref,
    {
      orderId,
      branchId: branchId || null,
      type: "pos_originated_cancel",
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

/** Non-transactional enqueue for datastores without `runTransaction`. */
export async function enqueuePosCancelSideEffects(
  orderId: string,
  branchId: string | null
): Promise<void> {
  const ref = db.collection(POS_CANCEL_SIDE_EFFECT_COLLECTION).doc(obligationId(orderId));
  const snap = await ref.get();
  if (snap?.exists && isTerminalObligation(snap.data())) return;
  await ref.set(
    {
      orderId,
      branchId: branchId || null,
      type: "pos_originated_cancel",
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

export type PosSideEffectDrain = "ran" | "skipped" | "retry" | "failed";

/**
 * Explicit failures that must NOT be recorded as a completed cleanup. A `noop`
 * is fine (there was nothing to release); only a real failure keeps the
 * obligation retryable.
 */
export function posSideEffectFailures(result: CancelSideEffectsResult): string[] {
  const failures: string[] = [];
  if (result.couponReleased === "failed") failures.push("coupon_release");
  // r3: the courier records its OWN durable pending/dead-letter intent and the
  // dispatch worker owns its retries. Re-running it from this obligation would
  // recreate manual alerts and reset the provider retry budget.
  if (result.providerCancelSkipped === "helper_fault") failures.push("helper_fault");
  if (result.coinsRestored === "failed") failures.push("coin_restore");
  // Any retryable POS outcome (swallowed helper fault, `pending_retry`,
  // `busy`, `deferred`, `unsupported`, dead-lettered `failed`) keeps this
  // obligation pending for the next drain — only a completed/no-op POS
  // outcome may let it reach `done`.
  if (isRetryablePosCancelOutcome(result.posCancel)) failures.push("pos_side_effect");
  return failures;
}

/**
 * Fence a result write to the claim token. A competing drainer that took over a
 * stale lease has a different token; its state must survive a late result.
 *
 * Returns what the transaction COMMITTED (a discarded retry attempt returns
 * "stale"): `done`, `pending` (retryable), or `failed` (attempt budget spent —
 * terminal, owes exactly one ops snapshot + one branch alert).
 */
type ObligationWriteOutcome =
  | { outcome: "done" }
  | { outcome: "pending" }
  | {
      outcome: "failed";
      branchId: string | null;
      /** Drains spent (claim attempts) — the budget this cap is compared to. */
      attempts: number;
      /** POS-post failure counter, surfaced in the dead-letter snapshot. */
      posCancelAttempts: number;
      failures: string[];
    }
  | { outcome: "stale" };

async function recordObligationResult(
  orderId: string,
  token: string,
  failures: string[],
  fault?: any,
  couponSucceeded?: boolean,
  courierSucceeded?: boolean
): Promise<ObligationWriteOutcome> {
  const ref = db.collection(POS_CANCEL_SIDE_EFFECT_COLLECTION).doc(obligationId(orderId));
  if (!db || typeof (db as any).runTransaction !== "function") {
    return { outcome: "stale" };
  }
  try {
    return await (db as any).runTransaction(async (tx: any): Promise<ObligationWriteOutcome> => {
      const snap = await tx.get(ref);
      const data = snap?.exists ? snap.data() : undefined;
      if (!data) return { outcome: "stale" };
      if (data.status !== "processing") return { outcome: "stale" };
      if (data.claimToken !== token) return { outcome: "stale" };
      const done = failures.length === 0 && !fault;
      const lastError = [...failures, fault ? String(fault?.message || fault).slice(0, 200) : ""]
        .filter(Boolean)
        .join("; ")
        .slice(0, 300);
      const posFailed = failures.includes("pos_side_effect");
      // The claim transaction already incremented `attempts` for THIS drain, so
      // this read is the attempt number being concluded.
      const attempts = Number(data.attempts || 0);
      const exhausted =
        !done && Number.isFinite(attempts) && attempts >= POS_SIDE_EFFECT_MAX_ATTEMPTS;
      const common = {
        claimToken: null,
        claimedAt: null,
        lastAttemptAt: FieldValue.serverTimestamp(),
        // r2: remember a successful coupon release so a retry of a different
        // failed obligation (e.g. courier) does not double-count the slot.
        ...(couponSucceeded ? { completedCoupon: true } : {}),
        ...(courierSucceeded ? { completedCourier: true } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (done) {
        tx.set(
          ref,
          {
            ...common,
            status: "done",
            processedAt: FieldValue.serverTimestamp(),
            // A completed cleanup clears any earlier POS retry marker.
            posCancelStatus: "completed",
            posCancelLastError: null,
          },
          { merge: true }
        );
        return { outcome: "done" };
      }
      if (exhausted) {
        // DEAD LETTER: stop re-claiming (the claim refuses `failed`), record the
        // attempts spent and reset the alert markers for this generation so the
        // one-shot page below is never suppressed by a stale marker.
        tx.set(
          ref,
          {
            ...common,
            status: "failed",
            lastError,
            posSideEffectAttempts: attempts,
            posSideEffectFailedAt: FieldValue.serverTimestamp(),
            posSideEffectDeadLetterAlertAt: null,
            posSideEffectDeadLetterEscalatedAt: null,
            ...(posFailed
              ? {
                  posCancelStatus: "failed",
                  posCancelAttempts: FieldValue.increment(1),
                  posCancelLastError: lastError,
                  posCancelLastAttemptAtMs: Date.now(),
                }
              : {}),
          },
          { merge: true }
        );
        const branchId =
          typeof data.branchId === "string" && data.branchId.trim() ? data.branchId.trim() : null;
        return {
          outcome: "failed",
          branchId,
          attempts,
          // `posCancelAttempts` is the durable POS-post failure counter; before
          // this cap it was incremented and never read by anything. It is now
          // part of the dead-letter record + snapshot context.
          posCancelAttempts: Number(data.posCancelAttempts) || 0,
          failures,
        };
      }
      tx.set(
        ref,
        {
          ...common,
          status: "pending",
          lastError,
          // Durable POS attempt/error marker: a failed POS cancel stays
          // visibly pending (never `done`) with its attempt count + error.
          ...(posFailed
            ? {
                posCancelStatus: "pending_retry",
                posCancelAttempts: FieldValue.increment(1),
                posCancelLastError: lastError,
                posCancelLastAttemptAtMs: Date.now(),
              }
            : {}),
        },
        { merge: true }
      );
      return { outcome: "pending" };
    });
  } catch {
    return { outcome: "stale" };
  }
}

/**
 * Dead-letter page: ONE deduped ops snapshot per obligation (deterministic
 * snapshot id overwrites the same row on a repeat) and ONE branch alert.
 *
 * The obligation has already left every scan lane (`failed`), so this runs once
 * per generation; the durable `posSideEffectDeadLetterAlertAt` marker makes a
 * manual reset/redelivery idempotent too. The cleanup work itself (coupon slot,
 * courier cancellation, redeemed coins) is NOT retried here — a human owns it
 * now, exactly like the KOT dead-letter lane.
 */
async function alertDeadLetteredObligation(
  orderId: string,
  branchId: string | null,
  failures: string[],
  attempts: number,
  posCancelAttempts: number
): Promise<void> {
  const reason = failures.length > 0 ? failures.join(", ") : "unexpected fault";
  try {
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot(
      {
        source: "petpooja",
        severity: "high",
        message:
          `POS-originated cancel cleanup failed for order ${orderId} after ${attempts} attempt(s) ` +
          `(${reason}) — obligation dead-lettered; release the coupon/courier/coins manually`,
        orderId,
        ...(branchId ? { branchId } : {}),
        context: { orderId, branchId, failures, attempts, posCancelAttempts },
      },
      { snapshotId: `pos_cancel_side_effect_failed_${orderId}` }
    );
  } catch {
    // A failed snapshot must never mask the dead-letter itself.
  }
  if (!branchId) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res: any = await dispatchFCM({
        topic: `branch_${branchId}_orders`,
        title: "POS cancel cleanup failed",
        body:
          `Order #${orderId.substring(0, 6)} was cancelled at the POS but its cleanup ` +
          `(${reason}) did not complete after ${attempts} attempts. ` +
          `Release the customer's coupon, delivery or coins manually.`,
        data: { type: "pos_cancel_side_effect_failed", orderId },
        purpose: "operational",
        actor: { trusted: true },
      });
      if (res !== false) {
        try {
          await db
            .collection(POS_CANCEL_SIDE_EFFECT_COLLECTION)
            .doc(obligationId(orderId))
            .set({ posSideEffectDeadLetterAlertAt: Date.now() }, { merge: true });
        } catch {
          // The row is already terminal; a lost marker only risks a repeat page.
        }
        return;
      }
    } catch (fcmErr: any) {
      logger.warn(
        `[Petpooja Cancel Side Effects] dead-letter alert attempt ${attempt + 1} failed for order ${orderId}:`,
        fcmErr?.message || fcmErr
      );
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
  }
  logger.warn(
    `[Petpooja Cancel Side Effects] dead-letter alert undelivered for order ${orderId} — the ops snapshot remains the durable record`
  );
}

/**
 * Claim and drain ONE obligation. Live leases defer; expired leases are
 * reclaimed. The token is generated before the claim and checked on the result.
 */
export async function processPosCancelSideEffectObligation(
  orderId: string
): Promise<PosSideEffectDrain> {
  const ref = db.collection(POS_CANCEL_SIDE_EFFECT_COLLECTION).doc(obligationId(orderId));
  if (!db || typeof (db as any).runTransaction !== "function") return "skipped";

  const nowMs = Date.now();
  const token = newClaimToken(nowMs);
  // r3: only the COMMITTED transaction attempt may authorise a cleanup. A
  // side-effect call keyed to a claim from a discarded retry would double-run
  // work whose lease another instance now owns. `runTransaction` returns the
  // callback value of the attempt that actually committed.
  type Claim = { token: string; skipCoupon: boolean; skipCourier: boolean };
  let claim: Claim | null = null;
  try {
    claim = await (db as any).runTransaction(async (tx: any): Promise<Claim | null> => {
      const snap = await tx.get(ref);
      const data = snap?.exists ? snap.data() : undefined;
      if (!data) return null;
      // `done` and `failed` are both TERMINAL: a finished cleanup has nothing to
      // do and a dead-lettered one is owned by a human — re-claiming it would
      // restart a failing loop and page the branch again.
      if (data.status === "done" || data.status === "failed") return null;
      const skipCoupon = data.completedCoupon === true;
      const skipCourier = data.completedCourier === true;
      if (data.status === "processing") {
        const claimedAt = numberField(data.claimedAt);
        if (claimedAt > 0 && nowMs - claimedAt < POS_SIDE_EFFECT_CLAIM_TTL_MS) return null;
      }
      tx.set(
        ref,
        {
          status: "processing",
          claimedAt: nowMs,
          lastAttemptAtMs: nowMs,
          claimToken: token,
          attempts: Number(data.attempts || 0) + 1,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { token, skipCoupon, skipCourier };
    });
  } catch {
    return "skipped";
  }
  if (!claim) return "skipped";

  try {
    const result = await applyCancelSideEffects({
      orderId,
      requestedBy: "petpooja",
      reason: "order_cancelled",
      skipPosCancel: true,
      skipCoupon: claim.skipCoupon,
      skipCourier: claim.skipCourier,
    });
    const failures = posSideEffectFailures(result);
    const couponSucceeded = result.couponReleased === "released" || result.couponReleased === "noop";
    // Any courier attempt (pending/dead-letter included) has a durable intent
    // owned by the dispatch worker: never re-invoke it from this obligation.
    const courierSucceeded = result.providerCancelAttempted || result.courierCleanup === "attempted";
    const written = await recordObligationResult(
      orderId, token, failures, undefined, couponSucceeded, courierSucceeded
    );
    if (written.outcome === "stale") return "skipped";
    if (written.outcome === "done") return "ran";
    if (written.outcome === "failed") {
      await alertDeadLetteredObligation(
        orderId,
        written.branchId,
        written.failures,
        written.attempts,
        written.posCancelAttempts
      );
      return "failed";
    }
    return "retry";
  } catch (err: any) {
    // applyCancelSideEffects contracts never to throw; defense in depth keeps
    // a surprise fault retryable and fenced, never silently done — and it burns
    // the same attempt budget, so a throwing cleanup also dead-letters.
    const written = await recordObligationResult(orderId, token, [], err);
    if (written.outcome === "failed") {
      await alertDeadLetteredObligation(
        orderId,
        written.branchId,
        written.failures,
        written.attempts,
        written.posCancelAttempts
      );
    }
    return written.outcome === "stale" ? "skipped" : "failed";
  }
}

/**
 * Drain every open obligation: `pending` AND expired/finished `processing`
 * leases. Reuses the existing 5-minute Petpooja tick — no new scheduler.
 *
 * Each lane is paged with `orderBy("__name__")` + a persisted keyset cursor, so
 * a lane bigger than one tick's page cap always makes forward progress instead
 * of re-reading (and re-claiming) the same first page forever while the rows
 * behind it starve. The cursor resets to the head once a lane is exhausted, so
 * rows skipped this tick (a live lease) are revisited on the next pass.
 *
 * `failed` obligations are NOT scanned: they are terminal and already paged.
 */
export async function processPendingPosCancelSideEffects(opts?: {
  maxScanPages?: number;
}): Promise<{
  ran: number;
  failed: number;
  retried: number;
}> {
  let ran = 0;
  let failed = 0;
  let retried = 0;
  const seen = new Set<string>();
  const maxPages = Math.max(
    1,
    Math.min(
      OBLIGATION_SCAN_MAX_PAGES,
      Math.floor(Number(opts?.maxScanPages ?? OBLIGATION_SCAN_MAX_PAGES) || OBLIGATION_SCAN_MAX_PAGES)
    )
  );
  for (const lane of ["pending", "processing"] as const) {
    let cursorId = await readObligationScanCursor(lane);
    const initialCursor = cursorId;
    let nextCursor = cursorId;
    let pagingSupported = false;
    try {
      for (let page = 0; page < maxPages; page++) {
        let query: any = db
          .collection(POS_CANCEL_SIDE_EFFECT_COLLECTION)
          .where("status", "==", lane);
        if (typeof query?.orderBy === "function") {
          query = query.orderBy("__name__", "asc");
        }
        const canPage =
          typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
        if (canPage) pagingSupported = true;
        if (canPage && cursorId) query = query.startAfter(cursorId);
        if (typeof query?.limit === "function") query = query.limit(OBLIGATION_SCAN_LIMIT);
        const snap = await query.get();
        const docs = (snap?.docs || []) as any[];
        if (docs.length === 0) {
          if (pagingSupported) {
            cursorId = "";
            nextCursor = "";
          }
          break;
        }
        for (const doc of docs) {
          // Advance the cursor PAST every document this page returned, whether
          // or not it was actionable: a doc skipped for a live lease must not
          // pin the lane at the same head next tick.
          if (canPage && typeof doc.id === "string" && doc.id) {
            cursorId = doc.id;
            nextCursor = doc.id;
          }
          const orderId = String(
            (typeof doc.data === "function" ? doc.data() : undefined)?.orderId ||
              String(doc.id || "").replace(/^pcs_/, "")
          );
          if (!orderId || seen.has(orderId)) continue;
          seen.add(orderId);
          const outcome = await processPosCancelSideEffectObligation(orderId);
          if (outcome === "ran") ran++;
          else if (outcome === "failed") failed++;
          else if (outcome === "retry") retried++;
        }
        if (!pagingSupported) break;
        if (docs.length < OBLIGATION_SCAN_LIMIT) {
          // Lane exhausted: resume from its head next tick.
          cursorId = "";
          nextCursor = "";
          break;
        }
      }
    } catch (err: any) {
      // A lane scan failure must not stop the other lane; a lost cursor only
      // re-scans from the head.
      logger.warn(
        `[Petpooja Cancel Side Effects] ${lane} scan failed, skipping lane:`,
        err?.message || err
      );
    }
    if (pagingSupported && nextCursor !== initialCursor) {
      await writeObligationScanCursor(lane, nextCursor);
    }
  }
  return { ran, failed, retried };
}
