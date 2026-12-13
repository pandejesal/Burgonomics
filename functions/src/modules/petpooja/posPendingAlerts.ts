import { db } from "../../core/firebase";
import * as logger from "firebase-functions/logger";
import { captureErrorSnapshot } from "../../core/errors";
import { dispatchFCM } from "../notifications/fcm.service";
import { TRUSTED_SERVER_ACTOR } from "../notifications/sendGate";

/**
 * Paid-but-POS-pending staff alerts.
 *
 * The order can be paid and the KOT relay can still be unconfirmed (POS down,
 * ambiguous timeout, exhausted retry queue). Staff must not discover that only
 * when the customer calls. D21/D22:
 *   - alert the branch at 2 minutes;
 *   - escalate to the staff escalation topic at 5 minutes;
 *   - never auto-refund or blindly re-push from this worker.
 *
 * This worker is read/alert-only. The existing Petpooja retry worker owns
 * retries and its leases; this worker only observes `pending_retry`,
 * `processing`, `accepted_unconfirmed`, and `blocked_configuration` orders
 * (the last one is a structural refusal — unverified POS ids — which nothing
 * retries, so an operator alert is its only safety net) and writes
 * idempotency markers. The accepted-but-id-less state is never retried (that
 * would print a duplicate KOT), so an operator alert is its only safety net.
 * Dead-lettered orders (`failed` + `kotSyncFailed`) join the same lane with
 * their own markers: one branch alert, one bounded escalation, no re-push.
 */

export const POS_PENDING_ALERT_MS = 2 * 60 * 1000;
export const POS_PENDING_ESCALATION_MS = 5 * 60 * 1000;
/**
 * P2-L: nothing older than this is worth waking staff for. Every stage below
 * has already alerted (and escalated) inside this window, so an order past it is
 * an operator/ledger concern, not a live kitchen one. It is also the scan's STOP
 * CONDITION: pages are read newest-first, so reaching this horizon ends the scan
 * instead of walking years of history.
 */
export const POS_PENDING_ALERT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SCAN_LIMIT = 100;
/** P2-L: bounded pagination — 5 pages of 100 newest-first per stage. */
const MAX_SCAN_PAGES = 5;

/**
 * Firestore gRPC status 9: FAILED_PRECONDITION. For a query read this is the
 * signal that a REQUIRED composite index is missing (or its build is not READY
 * yet) — a deployment fault, not a transient read failure. The Admin SDK
 * surfaces it as a NUMERIC `code`; a retry cannot fix it, so the per-status
 * catch escalates it instead of swallowing it. Everything else a read can throw
 * (unavailable, deadline exceeded, permission denied) is either transient or
 * configuration and must not page anyone as an index fault.
 */
const FIRESTORE_FAILED_PRECONDITION = 9;

function isMissingIndexError(err: any): boolean {
  return Number(err?.code) === FIRESTORE_FAILED_PRECONDITION;
}

/**
 * Every state a paid order can sit in without a confirmed, traceable KOT.
 * `reconciliation_required` is included (P1-K): an ambiguous POST is parked
 * there with NO retry lane, so a staff alert is its ONLY safety net.
 */
const ALERT_STATUSES = [
  "pending_retry",
  "processing",
  "accepted_unconfirmed",
  "blocked_configuration",
  "reconciliation_required",
  // Dead-lettered KOTs (retries exhausted in petpooja.scheduler.ts). Scanned
  // here but ONLY alerted when `kotSyncFailed === true`; a bare `failed`
  // status with no dead-letter marker is not this lane's work.
  "failed",
] as const;

/**
 * A dead-lettered order: retries exhausted, `failed` + `kotSyncFailed`, and
 * no POS acceptance. It owes staff a retry-or-print decision, not another
 * automatic push — so it gets its OWN durable alert markers
 * (`kotDeadLetterAlertAt` / `kotDeadLetterEscalatedAt`), because the generic
 * 2m/5m markers may already have fired (and been consumed) while the order
 * was still `pending_retry`, long before it dead-lettered.
 */
function isDeadLetteredKot(order: any): boolean {
  return (
    order?.kotSyncFailed === true &&
    (order?.petpoojaStatus === "failed" || order?.petpoojaSyncStatus === "failed")
  );
}

/** When the order dead-lettered (scheduler stamps `kotSyncFailedAt`). */
function deadLetterAtMs(order: any): number {
  return (
    timestampMs(order?.kotSyncFailedAt) ||
    timestampMs(order?.kotDeadLetterAt) ||
    timestampMs(order?.updatedAt) ||
    paidAtMs(order)
  );
}

type AlertStatus = (typeof ALERT_STATUSES)[number];

function timestampMs(value: any): number {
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

/** When the server confirmed the money, not when the customer opened the app. */
function paidAtMs(order: any): number {
  return (
    timestampMs(order?.payment?.verifiedAt) ||
    timestampMs(order?.paidAt) ||
    timestampMs(order?.payment?.paidAt) ||
    timestampMs(order?.confirmedAt) ||
    timestampMs(order?.createdAt)
  );
}

function isPaid(order: any): boolean {
  return (
    order?.paymentStatus === "completed" ||
    order?.payment?.status === "completed" ||
    order?.["payment.status"] === "completed"
  );
}

/**
 * A POS ticket is owed for a paid order AND for a cash order created at the
 * counter/till: cash is collected on delivery, so its KOT must reach the POS
 * even though `paymentStatus` is still pending. The alert lane used to gate on
 * `isPaid` alone, so an ambiguous COD push parked with nobody paged — the till
 * never saw the ticket and the kitchen had no signal.
 */
function hasPosObligation(order: any): boolean {
  if (isPaid(order)) return true;
  const method = String(
    order?.paymentMethod ?? order?.paymentChannel ?? order?.payment?.method ?? ""
  ).toLowerCase();
  return method === "cod" || method === "cash";
}

/**
 * Accepted-no-id is not "no acceptance": the relay took the payload but the
 * POS issued nothing to reconcile against, so the copy asks for a print
 * check instead of blaming the connection. P1-K: an ambiguous POST is the
 * same thing from the kitchen's side — somebody must LOOK at the outlet.
 */
function pendingReasonFor(order: any): string {
  return order?.petpoojaStatus === "reconciliation_required" ||
    order?.petpoojaAmbiguousProcessing === true
    ? "the POS reply was ambiguous — the KOT may or may not have printed. Check the POS and confirm it"
    : order?.petpoojaAcceptedNoId === true
      ? "the POS accepted it without an order id — verify the KOT printed at the outlet"
      : "it has no POS acceptance. Check the POS connection.";
}

function orderLabel(order: any, orderId: string): string {
  const shortCode =
    typeof order?.shortCode === "string" && order.shortCode.trim()
      ? order.shortCode.trim()
      : orderId.slice(-6).toUpperCase();
  return `Order ${shortCode}`;
}

/**
 * P2-L: read a page of one status, NEWEST-FIRST.
 *
 * The old query was `where(status).limit(100)` with no ordering, so 100
 * persistent `accepted_unconfirmed` orders — the SANDBOX's normal shape, it
 * never returns an orderID — filled every scan forever and a later paid order
 * with no POS id was never seen. Ordering newest-first means the newest paid
 * orders are always in the first page; the caller pages deeper (bounded) only
 * while it is still finding un-alerted work, and stops at the age horizon.
 *
 * `where(petpoojaStatus == X) + orderBy(createdAt desc)` is a COMPOSITE query:
 * equality on one field plus a sort on a DIFFERENT field. A sort direction is
 * part of the index key, so this needs its own `(petpoojaStatus ASC, createdAt
 * DESC)` composite — the `(petpoojaStatus ASC, createdAt ASC)` entry does NOT
 * serve it, and neither does "equality prefix + reversed scan" (that was the
 * false assumption that left this worker silently dead with code 9). ASC and
 * DESC variants are distinct indexes and both must be declared. Index merging
 * only ever combines single-field indexes for EQUALITY filters; it never
 * supplies a sort order. A missing composite is a code-9 FAILED_PRECONDITION at
 * read time, not a degraded result — see `isMissingIndexError` below.
 */
async function scanStatus(
  status: AlertStatus,
  cursor?: any
): Promise<any[]> {
  let query: any = db.collection("orders").where("petpoojaStatus", "==", status);
  if (typeof query.orderBy === "function") {
    query = query.orderBy("createdAt", "desc");
  }
  if (cursor && typeof query.startAfter === "function") {
    query = query.startAfter(cursor);
  }
  if (typeof query.limit === "function") query = query.limit(SCAN_LIMIT);
  const snap = await query.get();
  return snap.docs || [];
}

/** True when this doc still owes the given stage to its staff. */
function needsStage(order: any, stage: "2m" | "5m", now: number): boolean {
  // Dead-letter lane: one branch alert, then ONE bounded escalation 5 minutes
  // after that alert — keyed on its own markers, inside the same 24h horizon
  // (from the dead-letter time) as every other stage.
  if (isDeadLetteredKot(order)) {
    const at = deadLetterAtMs(order);
    if (!at || now < at || now - at > POS_PENDING_ALERT_MAX_AGE_MS) return false;
    if (stage === "2m") return !order.kotDeadLetterAlertAt;
    const alertedAt = timestampMs(order.kotDeadLetterAlertAt);
    return (
      alertedAt > 0 &&
      now - alertedAt >= POS_PENDING_ESCALATION_MS &&
      !order.kotDeadLetterEscalatedAt &&
      now - at <= POS_PENDING_ALERT_MAX_AGE_MS
    );
  }
  const paidAt = paidAtMs(order);
  if (!paidAt) return false;
  const age = now - paidAt;
  if (age < POS_PENDING_ALERT_MS) return false;
  // P2-L stop rule: past the horizon the live window is over (both stages have
  // fired long ago), so an old order must not alert forever.
  if (age > POS_PENDING_ALERT_MAX_AGE_MS) return false;
  if (stage === "2m") {
    if (order.posPendingAlert2mAt) return false;
    return age < POS_PENDING_ESCALATION_MS;
  }
  return !order.posPendingEscalated5mAt;
}

/** True when this doc could still owe this worker an alert (alert eligibility). */
function isAlertCandidate(order: any): boolean {
  if (!order || order.petpoojaOrderId) return false;
  // The `failed` scan is dead-letter-only: a failed status without the
  // `kotSyncFailed` marker never alerts here.
  if (order.petpoojaStatus === "failed" && !isDeadLetteredKot(order)) return false;
  if (!hasPosObligation(order)) return false;
  const branchId = typeof order.branchId === "string" ? order.branchId.trim() : "";
  if (!branchId) return false;
  return paidAtMs(order) > 0 || deadLetterAtMs(order) > 0;
}

/**
 * True when this doc still OWES a stage. The scan's page continuation keys on
 * exactly this, so a backlog of paid, id-less orders that have ALREADY alerted
 * (the accepted_unconfirmed sandbox shape) stops the scan at page one instead of
 * being re-read five times per status every tick.
 */
function owesAnyStage(order: any, now: number): boolean {
  return needsStage(order, "2m", now) || needsStage(order, "5m", now);
}

/**
 * Alert lease + resolve-race revalidation.
 *
 * The scan snapshot can be stale by dispatch time: the KOT may have been
 * confirmed (`petpoojaOrderId` set, status moved on) or resolved by staff
 * after the scan read it, and two overlapping ticks can both see a missing
 * marker and both dispatch. Markers are still written ONLY after the
 * transport accepts (so a failed dispatch retries), so before dispatching
 * the worker transactionally claims the stage with a short lease ON THE
 * FRESH document: the claim re-reads inside the transaction and refuses if
 * the order no longer owes this stage or another worker holds a fresh
 * lease. On transport failure the lease is released (only if still ours)
 * so the next tick retries immediately; on success the final marker is
 * written and the lease cleared. A crashed claim blocks only its stage
 * until the lease expires — the next stage (escalation) still fires.
 */
export const POS_PENDING_ALERT_LEASE_MS = 10 * 60 * 1000;

type AlertStage = "2m" | "5m" | "dead_letter" | "dead_letter_escalation";

const ALERT_LEASE_FIELD: Record<AlertStage, string> = {
  "2m": "posPendingAlert2mLeaseAt",
  "5m": "posPendingEscalated5mLeaseAt",
  dead_letter: "kotDeadLetterAlertLeaseAt",
  dead_letter_escalation: "kotDeadLetterEscalatedLeaseAt",
};

/** True when this FRESH doc still owes exactly this stage to staff. */
function stageStillOwed(order: any, stage: AlertStage, now: number): boolean {
  if (!order || order.petpoojaOrderId) return false;
  if (!hasPosObligation(order)) return false;
  const branchId = typeof order.branchId === "string" ? order.branchId.trim() : "";
  if (!branchId) return false;
  if (stage === "dead_letter") {
    return isDeadLetteredKot(order) && needsStage(order, "2m", now);
  }
  if (stage === "dead_letter_escalation") {
    return isDeadLetteredKot(order) && needsStage(order, "5m", now);
  }
  if (order.petpoojaStatus === "failed") return false;
  if (!(ALERT_STATUSES as readonly string[]).includes(order.petpoojaStatus)) return false;
  return needsStage(order, stage, now);
}

function leaseIsFresh(order: any, stage: AlertStage, now: number): boolean {
  const leaseAt = timestampMs(order?.[ALERT_LEASE_FIELD[stage]]);
  return leaseAt > 0 && now - leaseAt < POS_PENDING_ALERT_LEASE_MS;
}

/**
 * Claim `stage` for this order. Returns the fresh order to alert on, or
 * null when the stage is no longer owed (resolved/raced) or another tick
 * holds the lease. Falls back to a fresh `ref.get()` re-read on stores
 * without `runTransaction` (test doubles / legacy shims), which still
 * closes the resolve race; only the cross-worker atomicity needs the tx.
 */
async function claimAlertStage(
  ref: any,
  stage: AlertStage,
  scannedOrder: any,
  now: number
): Promise<any | null> {
  const leaseField = ALERT_LEASE_FIELD[stage];
  if (db && typeof (db as any).runTransaction === "function" && ref) {
    return await (db as any).runTransaction(async (tx: any) => {
      const snap = typeof tx?.get === "function" ? await tx.get(ref) : null;
      if (snap && snap.exists === false) return null;
      const fresh = snap?.data?.() ?? scannedOrder;
      if (!stageStillOwed(fresh, stage, now)) return null;
      if (leaseIsFresh(fresh, stage, now)) return null;
      tx.set(ref, { [leaseField]: now }, { merge: true });
      return fresh;
    });
  }
  let fresh = scannedOrder;
  if (ref && typeof ref.get === "function") {
    try {
      const snap = await ref.get();
      if (snap && snap.exists === false) return null;
      const data = typeof snap?.data === "function" ? snap.data() : undefined;
      if (data) fresh = data;
    } catch {
      // Keep the scan snapshot; stageStillOwed below still gates dispatch.
    }
  }
  if (!stageStillOwed(fresh, stage, now)) return null;
  if (leaseIsFresh(fresh, stage, now)) return null;
  if (ref && typeof ref.set === "function") {
    // A lease we cannot record must not dispatch blind: fail closed.
    await ref.set({ [leaseField]: now }, { merge: true });
  }
  return fresh;
}

/** Write the durable stage marker(s) after transport success; clears our lease. */
async function finalizeAlertStage(
  ref: any,
  stage: AlertStage,
  markerData: Record<string, any>
): Promise<void> {
  const payload = { ...markerData, [ALERT_LEASE_FIELD[stage]]: 0 };
  try {
    if (db && typeof (db as any).runTransaction === "function" && ref) {
      await (db as any).runTransaction(async (tx: any) => {
        tx.set(ref, payload, { merge: true });
      });
      return;
    }
    if (ref && typeof ref.set === "function") {
      await ref.set(payload, { merge: true });
    }
  } catch (err: any) {
    // The alert WAS delivered; losing the marker write must not crash the
    // tick for every other order. The lease expires and a re-alert may
    // follow — preferable to silence, and visible in logs.
    logger.warn(
      `[POS Pending Alerts] marker write failed for stage ${stage}:`,
      err?.message || err
    );
  }
}

/** Release our lease after a failed dispatch so the next tick retries at once. */
async function releaseAlertLease(
  ref: any,
  stage: AlertStage,
  claimedAt: number
): Promise<void> {
  const leaseField = ALERT_LEASE_FIELD[stage];
  try {
    if (db && typeof (db as any).runTransaction === "function" && ref) {
      await (db as any).runTransaction(async (tx: any) => {
        if (typeof tx?.get !== "function") return;
        const snap = await tx.get(ref);
        const fresh = snap?.data?.();
        // Another worker may have reclaimed after expiry; clear only ours.
        if (timestampMs(fresh?.[leaseField]) !== claimedAt) return;
        tx.set(ref, { [leaseField]: 0 }, { merge: true });
      });
      return;
    }
    if (ref && typeof ref.set === "function") {
      await ref.set({ [leaseField]: 0 }, { merge: true });
    }
  } catch {
    // Best effort: the lease expires on its own and the stage retries then.
  }
}

export async function posPendingAlertsWorker(): Promise<{
  alerts2m: number;
  escalations5m: number;
}> {
  let alerts2m = 0;
  let escalations5m = 0;

  // P2-L: per status, read NEWEST-FIRST pages and stop as soon as a page has
  // nothing left to do. Persistent old orders (accepted_unconfirmed never gets
  // an id from the sandbox; a parked reconciliation stays forever) used to fill
  // the single 100-row window and hide every newer paid order. The bound and
  // the age horizon keep the tick finite.
  //
  // READ COST (the page-continuation rule): a page keeps the scan alive only
  // while something on it can still become work. A doc that OWES a stage does;
  // so does a doc that is simply too YOUNG to owe one yet (payment may complete
  // later, and the newest rows are the ones whose payment is still in flight) —
  // a young page is therefore walked through even though it alerts nobody this
  // tick. A page whose docs either owe nothing (fully alerted, POS-confirmed) or
  // can never owe anything (paid outside the live window) ends that status. The
  // old rule counted every paid, id-less doc inside the horizon as work, so an
  // already-alerted backlog re-read 5 pages x 5 statuses every 5 minutes.
  //
  // TRADE-OFF, stated plainly: the reachable window is the newest contiguous run
  // of live work (bounded, as before, to 5 pages). An order that never alerted
  // but sits BEHIND a full page of already-alerted orders is outside it — the
  // same bound the P2-L scan already accepts for any backlog deeper than 500
  // rows. Every tick restarts at the newest row, so an alert whose dispatch
  // failed is retried while it is still inside that run.
  const now = Date.now();
  const candidates = new Map<string, any>();
  for (const status of ALERT_STATUSES) {
    try {
      let cursor: any = null;
      for (let page = 0; page < MAX_SCAN_PAGES; page++) {
        const docs = await scanStatus(status, cursor);
        if (docs.length === 0) break;
        let owesWork = 0;
        let mayOweWorkLater = 0;
        for (const doc of docs) {
          candidates.set(doc.id, doc);
          const data = doc.data ? doc.data() : undefined;
          if (!data || !isAlertCandidate(data)) continue;
          if (owesAnyStage(data, now)) {
            owesWork++;
            continue;
          }
          if (now - paidAtMs(data) < POS_PENDING_ALERT_MS) mayOweWorkLater++;
        }
        // Nothing on this page owes an alert and nothing on it is still young:
        // deeper pages are older (and equally done) — stop instead of walking.
        if (owesWork === 0 && mayOweWorkLater === 0) break;
        if (docs.length < SCAN_LIMIT) break;
        cursor = docs[docs.length - 1];
        if (!cursor || typeof cursor !== "object") break;
      }
    } catch (err: any) {
      // A code-9 FAILED_PRECONDITION is a permanent deployment fault (missing
      // composite index): every tick of this worker for this status will fail
      // the same way, so it must reach a human instead of living in a warn line
      // nobody reads. The loop keeps going — the other statuses are independent
      // and must still alert while this one is broken.
      if (isMissingIndexError(err)) {
        logger.error(
          `[POS Pending Alerts] ${status} scan failed: missing Firestore index`,
          {
            code: err?.code,
            status,
            collection: "orders",
            orderBy: "createdAt desc",
            reason: "missing Firestore index",
          }
        );
        // Deterministic id: the fault re-raises every tick until the index is
        // fixed, and each tick must overwrite the same snapshot row instead of
        // filling dev_error_snapshots with near-identical rows.
        await captureErrorSnapshot(
          {
            source: "petpooja",
            severity: "high",
            message:
              `POS pending alerts cannot scan petpoojaStatus "${status}": missing Firestore index ` +
              `(code 9 FAILED_PRECONDITION) — no paid-but-POS-pending ${status} order can alert ` +
              `staff until the (petpoojaStatus ASC, createdAt DESC) composite is deployed and READY`,
            context: {
              status,
              reason: "missing Firestore index",
              errorCode: err?.code ?? FIRESTORE_FAILED_PRECONDITION,
              collection: "orders",
              queryShape: "where(petpoojaStatus == X).orderBy(createdAt, desc)",
            },
          },
          { snapshotId: `pos_pending_alerts_missing_index_${status}` }
        ).catch(() => undefined);
      } else {
        logger.error(
          `[POS Pending Alerts] ${status} scan failed:`,
          err?.message || err
        );
      }
    }
  }

  for (const doc of candidates.values()) {
    const order = (doc.data ? doc.data() : undefined) || {};
    // A POS-issued id is the only proof the ticket is reconcilable. An
    // accepted_unconfirmed order also carries petpoojaAcceptedNoId, but it has
    // NO id to trace at the outlet — staff must verify the print.
    if (order.petpoojaOrderId) continue;
    if (!hasPosObligation(order)) continue;

    const branchId =
      typeof order.branchId === "string" && order.branchId.trim()
        ? order.branchId.trim()
        : "";
    if (!branchId) continue;

    // Dead-letter lane: alert branch once (durable `kotDeadLetterAlertAt`
    // marker, written ONLY after the transport accepts, so a failed dispatch
    // is retried next tick), then ONE bounded escalation to branch + staff
    // topic after POS_PENDING_ESCALATION_MS. Never auto-retries the KOT.
    if (isDeadLetteredKot(order)) {
      if (!owesAnyStage(order, now)) continue;
      if (!order.kotDeadLetterAlertAt) {
        const claimed = await claimAlertStage(doc.ref, "dead_letter", order, now);
        if (!claimed) continue;
        const label = orderLabel(claimed, doc.id);
        const ok = await dispatchFCM({
          topic: `branch_${branchId}_orders`,
          title: "POS ticket failed — retry or print needed",
          body: `${label}: the Petpooja KOT failed after retries and no ticket is confirmed at the POS. Open the order to retry the push or confirm it printed.`,
          data: {
            type: "kot_sync_failed",
            orderId: doc.id,
            branchId,
            stage: "dead_letter",
          },
          purpose: "operational",
          actor: TRUSTED_SERVER_ACTOR,
        });
        if (ok) {
          await finalizeAlertStage(doc.ref, "dead_letter", {
            kotDeadLetterAlertAt: Date.now(),
          });
          alerts2m++;
        } else {
          await releaseAlertLease(doc.ref, "dead_letter", now);
        }
        continue;
      }
      const claimed = await claimAlertStage(
        doc.ref,
        "dead_letter_escalation",
        order,
        now
      );
      if (!claimed) continue;
      const label = orderLabel(claimed, doc.id);
      const branchOk = await dispatchFCM({
        topic: `branch_${branchId}_orders`,
        title: "ESCALATION: POS ticket still failed",
        body: `${label}: the Petpooja KOT is dead-lettered and still unresolved. Open the order to retry the push or confirm it printed.`,
        data: {
          type: "kot_sync_failed",
          orderId: doc.id,
          branchId,
          stage: "dead_letter_escalation",
        },
        purpose: "operational",
        actor: TRUSTED_SERVER_ACTOR,
      });
      const escalationOk = await dispatchFCM({
        topic: "tickets_escalated",
        title: "POS ticket failed escalation",
        body: `${label} at ${branchId}: Petpooja KOT dead-lettered and unresolved.`,
        data: {
          type: "kot_sync_failed",
          orderId: doc.id,
          branchId,
          stage: "dead_letter_escalation",
        },
        purpose: "operational",
        actor: TRUSTED_SERVER_ACTOR,
      });
      if (branchOk || escalationOk) {
        await finalizeAlertStage(doc.ref, "dead_letter_escalation", {
          kotDeadLetterEscalatedAt: Date.now(),
        });
        escalations5m++;
      } else {
        await releaseAlertLease(doc.ref, "dead_letter_escalation", now);
      }
      continue;
    }
    if (order.petpoojaStatus === "failed") continue;

    const paidAt = paidAtMs(order);
    if (!paidAt) continue;
    const age = now - paidAt;
    if (!owesAnyStage(order, now)) continue;

    if (age >= POS_PENDING_ESCALATION_MS) {
      if (order.posPendingEscalated5mAt) continue;
      const claimed = await claimAlertStage(doc.ref, "5m", order, now);
      if (!claimed) continue;
      const label = orderLabel(claimed, doc.id);
      const minutes = Math.max(0, Math.floor((now - paidAtMs(claimed)) / 60_000));
      const pendingReason = pendingReasonFor(claimed);
      const branchOk = await dispatchFCM({
        topic: `branch_${branchId}_orders`,
        title: "ESCALATION: paid order still not confirmed in Petpooja",
        body: `${label} was paid ${minutes} min ago and ${pendingReason}. Verify the POS, then confirm the KOT on the order or push it again.`,
        data: {
          type: "pos_pending_escalation",
          orderId: doc.id,
          branchId,
          stage: "5m",
        },
        purpose: "operational",
        actor: TRUSTED_SERVER_ACTOR,
      });
      const escalationOk = await dispatchFCM({
        topic: "tickets_escalated",
        title: "POS pending escalation",
        body: `${label} at ${branchId} was paid ${minutes} min ago and ${pendingReason}`,
        data: {
          type: "pos_pending_escalation",
          orderId: doc.id,
          branchId,
          stage: "5m",
        },
        purpose: "operational",
        actor: TRUSTED_SERVER_ACTOR,
      });
      // At least one staff channel must have accepted the push before the
      // marker is written; otherwise the next tick retries the alert.
      if (branchOk || escalationOk) {
        await finalizeAlertStage(doc.ref, "5m", {
          // The 2-minute marker is also set so a later tick cannot send a
          // second, lower-stage alert after the escalation.
          posPendingAlert2mAt: claimed.posPendingAlert2mAt || Date.now(),
          posPendingEscalated5mAt: Date.now(),
        });
        escalations5m++;
      } else {
        await releaseAlertLease(doc.ref, "5m", now);
      }
      continue;
    }

    if (order.posPendingAlert2mAt) continue;
    const claimed = await claimAlertStage(doc.ref, "2m", order, now);
    if (!claimed) continue;
    const label = orderLabel(claimed, doc.id);
    const minutes = Math.max(0, Math.floor((now - paidAtMs(claimed)) / 60_000));
    const pendingReason = pendingReasonFor(claimed);
    const ok = await dispatchFCM({
      topic: `branch_${branchId}_orders`,
      title: "Paid order waiting for Petpooja",
      body: `${label} was paid ${minutes} min ago but ${pendingReason}`,
      data: {
        type: "pos_pending_alert",
        orderId: doc.id,
        branchId,
        stage: "2m",
      },
      purpose: "operational",
      actor: TRUSTED_SERVER_ACTOR,
    });
    if (ok) {
      await finalizeAlertStage(doc.ref, "2m", { posPendingAlert2mAt: Date.now() });
      alerts2m++;
    } else {
      await releaseAlertLease(doc.ref, "2m", now);
    }
  }

  return { alerts2m, escalations5m };
}
