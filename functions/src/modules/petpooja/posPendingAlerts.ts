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
 *
 * Follow-ups hardened here:
 *   - INTERLEAVED scan+dispatch under a tick deadline budget: each scanned
 *     page is dispatched (bounded concurrency) before the next page is read,
 *     so a slow scan can no longer starve the tail of the queue past the
 *     60-second function timeout.
 *   - PER-LEG escalation markers: an escalation is complete only when BOTH
 *     legs (branch topic + staff escalation topic) have accepted; a partial
 *     success records only the leg that landed and the next tick retries
 *     just the missing leg.
 *   - FAILURE GENERATIONS: generic 2m/5m markers are stamped with the
 *     `petpoojaRetryCount` generation they fired for. A new failure write
 *     (count incremented by orderPush — read-only from this lane) makes the
 *     markers + their leases stale, so the new generation alerts again
 *     instead of being suppressed by the previous generation's markers.
 *   - Terminal (cancelled/delivered/completed) orders owe no ticket and are
 *     excluded from candidacy entirely.
 *   - The 24h horizon is EXPLICIT: an order that crosses it still owing a
 *     stage is counted once per tick in the return value and raised in ONE
 *     deterministic (deduped) snapshot per status, never silently dropped.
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
/**
 * Tick budget: the `alertPendingPetpoojaOrders` schedule allows 60s (see
 * index.ts). The worker stops starting new pages/chunks after this much wall
 * time and returns what it completed, instead of being killed mid-dispatch
 * with the tail of the queue unalerted.
 */
export const POS_PENDING_ALERT_TICK_BUDGET_MS = 50 * 1000;
const SCAN_LIMIT = 100;
/** P2-L: bounded pagination — 5 pages of 100 newest-first per stage. */
const MAX_SCAN_PAGES = 5;
/** Bounded dispatch concurrency per scanned page. */
const DISPATCH_CHUNK_SIZE = 4;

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
 * Permanent scan faults beyond the missing-index case: a permission refusal
 * (code 7 PERMISSION_DENIED) or an equivalent permanent signal in the message.
 * These fail identically every tick until fixed, so they raise a deduped
 * snapshot; transient codes (14 UNAVAILABLE, 4 DEADLINE_EXCEEDED, …) stay
 * log-only.
 */
function isPermanentScanError(err: any): boolean {
  const code = Number(err?.code);
  if (code === FIRESTORE_FAILED_PRECONDITION || code === 7) return true;
  return /FAILED_PRECONDITION|PERMISSION_DENIED|requires an index/i.test(
    String(err?.message ?? "")
  );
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

/**
 * W16-R6-F2: the POS status this row effectively carries.
 *
 * `petpoojaStatus` is the canonical spelling and `petpoojaSyncStatus` its
 * mirror, but legacy/partial rows carry only ONE of them. Every status gate in
 * this lane (alert candidacy, stage eligibility, expiry, dispatch) used to read
 * the canonical field alone, so a mirror-only row was invisible even after the
 * scan learned to return it. A non-empty canonical status always wins (a stale
 * mirror must never re-open a settled row); the mirror is the fallback.
 */
function effectivePosStatus(order: any): string {
  const canonical =
    typeof order?.petpoojaStatus === "string" ? order.petpoojaStatus.trim() : "";
  if (canonical) return canonical;
  return typeof order?.petpoojaSyncStatus === "string"
    ? order.petpoojaSyncStatus.trim()
    : "";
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

/**
 * The two spellings of the POS status a row may carry (`petpoojaStatus` is
 * canonical, `petpoojaSyncStatus` its mirror; legacy rows may have only one).
 */
type PosStatusField = "petpoojaStatus" | "petpoojaSyncStatus";

function timestampMs(value: any): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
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
 * When the order entered the POS-pending window. For a paid order that is the
 * capture/confirm time. For an unpaid COD/cash order there is no payment yet,
 * so the anchor is the first recorded POS-pending signal when one exists
 * (`petpoojaPendingSince` / first-failure stamps written by other lanes), else
 * `createdAt` — and the copy must then say "placed", not "paid" (see
 * `agePhraseFor`).
 */
function paidAtMs(order: any): number {
  return (
    timestampMs(order?.payment?.verifiedAt) ||
    timestampMs(order?.paidAt) ||
    timestampMs(order?.payment?.paidAt) ||
    timestampMs(order?.confirmedAt) ||
    timestampMs(order?.petpoojaPendingSince) ||
    timestampMs(order?.firstPetpoojaFailureAt) ||
    timestampMs(order?.petpoojaFirstFailedAt) ||
    timestampMs(order?.kotFirstFailedAt) ||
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

/** An unpaid cash-on-delivery order: owed a ticket, but NOT yet paid. */
function isUnpaidCod(order: any): boolean {
  return !isPaid(order) && hasPosObligation(order);
}

/**
 * Terminal parity with orderPush's `isCancelledOrTerminal` (kept local so this
 * lane stays free of orderPush's import graph): cancelled spellings plus the
 * shared completed family (DELIVERED / COMPLETED / PICKED_UP), the structured
 * `terminal` flag, and the closed kinds. Live states (PREPARING,
 * OUT_FOR_DELIVERY, …) are deliberately not terminal. A closed order owes no
 * ticket, so it must never alert.
 */
const TERMINAL_ORDER_CODES = new Set([
  "CANCELLED",
  "CANCELED",
  "DELIVERED",
  "COMPLETED",
  "PICKED_UP",
]);
function isCancelledOrTerminalOrder(order: any): boolean {
  if (!order) return false;
  const code = String(
    typeof order.status === "object" ? order.status?.code ?? "" : order.status ?? ""
  )
    .trim()
    .toUpperCase();
  if (TERMINAL_ORDER_CODES.has(code)) return true;
  if (order.status?.terminal === true) return true;
  const kind = String(order.status?.kind ?? "").trim().toLowerCase();
  return kind === "cancelled" || kind === "completed";
}

/**
 * Failure generation for the generic markers. orderPush increments
 * `petpoojaRetryCount` on every failure write it makes (and the scheduler's
 * claim-release does the same), so the count is a monotonic generation id
 * readable from this lane without editing orderPush. (Structural refusals do
 * not increment it — they keep generation 0 and alert exactly once, which is
 * correct: they never retry into a new failure.)
 */
function failureGeneration(order: any): number {
  return Number(order?.petpoojaRetryCount) || 0;
}

/**
 * True when a stage marker counts as DONE for the CURRENT failure generation.
 * A marker with no generation stamp is a legacy marker: honoured as done, so
 * deploying this never re-pages every already-alerted order. A marker stamped
 * with an older generation is stale — the new failure generation owes fresh
 * alerts, and its stale leases must not block them (see `leaseIsFresh`).
 */
function markerIsCurrent(order: any, markerField: string, generationField: string): boolean {
  if (!timestampMs(order?.[markerField])) return false;
  const stamped = order?.[generationField];
  if (typeof stamped === "number") return stamped === failureGeneration(order);
  return true;
}

const FIELD_2M_MARKER = "posPendingAlert2mAt";
const FIELD_2M_GENERATION = "posPendingAlert2mGeneration";
const FIELD_ESC_COMPLETE = "posPendingEscalated5mAt";
const FIELD_ESC_GENERATION = "posPendingEscalatedGeneration";
const FIELD_ESC_BRANCH_LEG = "posPendingEscalated5mBranchAt";
const FIELD_ESC_TOPIC_LEG = "posPendingEscalated5mTopicAt";
const FIELD_DEAD_BRANCH_LEG = "kotDeadLetterEscalatedBranchAt";
const FIELD_DEAD_TOPIC_LEG = "kotDeadLetterEscalatedTopicAt";

/** Generic escalation is complete only when BOTH legs landed for this generation (or the legacy complete marker is current). */
function genericEscalationComplete(order: any): boolean {
  if (markerIsCurrent(order, FIELD_ESC_COMPLETE, FIELD_ESC_GENERATION)) return true;
  return (
    markerIsCurrent(order, FIELD_ESC_BRANCH_LEG, FIELD_ESC_GENERATION) &&
    markerIsCurrent(order, FIELD_ESC_TOPIC_LEG, FIELD_ESC_GENERATION)
  );
}

/**
 * A dead-letter leg counts only if it was stamped at/after this dead-letter
 * generation began (`kotSyncFailedAt`): the scheduler resets the complete
 * marker on each new dead-letter, and leg stamps from a previous dead-letter
 * must not satisfy the new one.
 */
function deadLetterLegDone(order: any, legField: string): boolean {
  const legAt = timestampMs(order?.[legField]);
  if (!legAt) return false;
  const generationAt = timestampMs(order?.kotSyncFailedAt);
  return !generationAt || legAt >= generationAt;
}

function deadLetterEscalationComplete(order: any): boolean {
  if (timestampMs(order?.kotDeadLetterEscalatedAt)) return true;
  return (
    deadLetterLegDone(order, FIELD_DEAD_BRANCH_LEG) &&
    deadLetterLegDone(order, FIELD_DEAD_TOPIC_LEG)
  );
}

/**
 * Accepted-no-id is not "no acceptance": the relay took the payload but the
 * POS issued nothing to reconcile against, so the copy asks for a print
 * check instead of blaming the connection. P1-K: an ambiguous POST is the
 * same thing from the kitchen's side — somebody must LOOK at the outlet.
 * `blocked_configuration` is neither: it is a structural refusal (unverified
 * POS ids), so the copy must name the mapping fault, not the connection.
 */
function pendingReasonFor(order: any): string {
  const status = effectivePosStatus(order);
  return status === "blocked_configuration"
    ? "POS sync is blocked by configuration (unverified Petpooja ids) — fix the outlet/item mapping; this is not a connection fault"
    : status === "reconciliation_required" ||
        order?.petpoojaAmbiguousProcessing === true
      ? "the POS reply was ambiguous — the KOT may or may not have printed. Check the POS and confirm it"
      : order?.petpoojaAcceptedNoId === true
        ? "the POS accepted it without an order id — verify the KOT printed at the outlet"
        : "it has no POS acceptance. Check the POS connection.";
}

/**
 * Age copy by cohort: a COD order was PLACED, not paid — saying "was paid
 * X min ago" for an unpaid cash order sends staff hunting for a payment that
 * does not exist yet.
 */
function agePhraseFor(order: any, minutes: number): string {
  return isUnpaidCod(order)
    ? `was placed ${minutes} min ago (cash on delivery — payment is still pending at delivery)`
    : `was paid ${minutes} min ago`;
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

/**
 * The newest-first scan above has one blind spot: Firestore OMITS documents
 * that do not carry the ordered field, so an order with no `createdAt` can
 * never appear in ANY page of `orderBy(createdAt desc)` — not on page 1 and not
 * on page 5. It was invisible to this worker while still owing staff an alert.
 *
 * One bounded page per status per tick, walked in `__name__` order with a
 * persisted keyset cursor (`scheduler_locks`), reaches those rows. Docs that DO
 * carry a timestamp are the ordered scan's work and are ignored here; docs
 * already visited this tick (the shared `seen` set) are skipped, so the sweep
 * only ADDS reachable candidates.
 */
const MISSING_CREATED_AT_SCAN_LIMIT = 100;
const ALERT_SCAN_CURSOR_COLLECTION = "scheduler_locks";
const ALERT_SCAN_CURSOR_PREFIX = "pos-pending-alert-missing-createdAt-";

async function readAlertSweepCursor(cursorKey: string): Promise<string> {
  try {
    if (!db || typeof (db as any).collection !== "function") return "";
    const collection = db.collection(ALERT_SCAN_CURSOR_COLLECTION) as any;
    // A datastore without document handles cannot persist a cursor; that is a
    // capability gap, not a failure — the sweep still reads one page per tick.
    if (typeof collection?.doc !== "function") return "";
    const snap = await collection
      .doc(`${ALERT_SCAN_CURSOR_PREFIX}${cursorKey}`)
      .get();
    const value = snap?.exists ? (snap.data() || {})?.cursorId : "";
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeAlertSweepCursor(cursorKey: string, cursorId: string): Promise<void> {
  try {
    if (!db || typeof (db as any).collection !== "function") return;
    const collection = db.collection(ALERT_SCAN_CURSOR_COLLECTION) as any;
    if (typeof collection?.doc !== "function") return;
    await collection
      .doc(`${ALERT_SCAN_CURSOR_PREFIX}${cursorKey}`)
      .set({ cursorId: cursorId || "", updatedAt: Date.now() }, { merge: true });
  } catch (err: any) {
    logger.warn(
      `[POS Pending Alerts] ${cursorKey} missing-createdAt cursor write failed (non-blocking):`,
      err?.message || err
    );
  }
}

/**
 * One bounded sweep page plus the ONLY safe way to persist its cursor.
 *
 * W3-R6-F2: the cursor may only move past rows this tick actually DISPATCHED.
 * It used to be written here, before the caller dispatched the page, so a tick
 * that hit its deadline mid-dispatch left the cursor on the page TAIL while the
 * undispatched tail of that page was already marked `seen` — those rows then
 * waited for the whole cursor to wrap before they could alert. The caller now
 * commits AFTER dispatch, from the last dispatched id (the same
 * `lastAcceptedId` rule `petpooja.scheduler.ts` follows for its own sweep).
 */
interface MissingCreatedAtSweep {
  docs: any[];
  /**
   * Persist the sweep cursor after the dispatch loop.
   *   - `null`: the whole page was processed — advance to the page tail (or
   *     reset the walk when the page was short).
   *   - `""`: dispatch stopped before the first chunk — write nothing, so the
   *     next tick re-reads this exact page.
   *   - an id: dispatch stopped at that doc — resume after it next tick.
   */
  commitCursor: (lastDispatchedId: string | null) => Promise<void>;
}

async function scanStatusWithoutCreatedAt(
  status: AlertStatus,
  seen: Set<string>,
  field: PosStatusField = "petpoojaStatus"
): Promise<MissingCreatedAtSweep> {
  // W16-R6-F2: one sweep per STATUS SPELLING, each with its own persisted
  // keyset cursor. `petpoojaStatus` is canonical, `petpoojaSyncStatus` its
  // mirror; legacy/partial rows may carry only the mirror, and the newest-first
  // scan above only ever reads the canonical field. The caller's shared
  // `seen` set merges the two sweeps by doc id.
  const cursorKey = field === "petpoojaStatus" ? status : `${status}_mirror`;
  const cursorId = await readAlertSweepCursor(cursorKey);
  let query: any = db.collection("orders").where(field, "==", status);
  if (typeof query.orderBy === "function") {
    query = query.orderBy("__name__", "asc");
  }
  const canPage =
    typeof query.orderBy === "function" && typeof query.startAfter === "function";
  if (canPage && cursorId) query = query.startAfter(cursorId);
  if (typeof query.limit === "function") query = query.limit(MISSING_CREATED_AT_SCAN_LIMIT);
  const snap = await query.get();
  const pageDocs = (snap?.docs || []) as any[];
  if (pageDocs.length === 0) {
    if (canPage && cursorId) await writeAlertSweepCursor(cursorKey, "");
    return { docs: [], commitCursor: async () => undefined };
  }
  const out: any[] = [];
  for (const doc of pageDocs) {
    if (seen.has(doc?.id)) continue;
    const data = typeof doc?.data === "function" ? doc.data() : undefined;
    if (!data) continue;
    // Timestamped rows are the newest-first scan's work for the CANONICAL
    // field. The mirror has no ordered scan (no composite index), so its
    // timestamped rows must be collected here or they stay unreachable.
    if (
      field === "petpoojaStatus" &&
      data.createdAt !== null &&
      data.createdAt !== undefined
    ) {
      continue;
    }
    seen.add(doc.id);
    out.push(doc);
  }
  if (!canPage) return { docs: out, commitCursor: async () => undefined };
  // Page tail computed BEFORE dispatch: a full page continues at its last id, a
  // short page ends the walk.
  const tailId =
    pageDocs.length < MISSING_CREATED_AT_SCAN_LIMIT
      ? ""
      : String(pageDocs[pageDocs.length - 1]?.id ?? "");
  return {
    docs: out,
    commitCursor: async (lastDispatchedId: string | null) => {
      if (lastDispatchedId === null) {
        await writeAlertSweepCursor(cursorKey, tailId);
        return;
      }
      // Nothing was dispatched: leave the cursor where it is so this page (and
      // its alerts) is re-read next tick instead of being skipped.
      if (!lastDispatchedId) return;
      await writeAlertSweepCursor(cursorKey, lastDispatchedId);
    },
  };
}

/** True when this doc still owes the given stage to its staff. */
function needsStage(order: any, stage: "2m" | "5m", now: number): boolean {
  // Dead-letter lane: one branch alert, then ONE bounded escalation 5 minutes
  // after that alert — keyed on its own markers, inside the same 24h horizon
  // (from the dead-letter time) as every other stage. The escalation stage is
  // owed until BOTH legs have landed (per-leg markers), not just one.
  if (isDeadLetteredKot(order)) {
    const at = deadLetterAtMs(order);
    if (!at || now < at || now - at > POS_PENDING_ALERT_MAX_AGE_MS) return false;
    if (stage === "2m") return !order.kotDeadLetterAlertAt;
    const alertedAt = timestampMs(order.kotDeadLetterAlertAt);
    return (
      alertedAt > 0 &&
      now - alertedAt >= POS_PENDING_ESCALATION_MS &&
      !deadLetterEscalationComplete(order) &&
      now - at <= POS_PENDING_ALERT_MAX_AGE_MS
    );
  }
  const paidAt = paidAtMs(order);
  if (!paidAt) return false;
  const age = now - paidAt;
  if (age < POS_PENDING_ALERT_MS) return false;
  // P2-L stop rule: past the horizon the live window is over (both stages have
  // fired long ago), so an old order must not alert forever. Crossing the
  // horizon still OWING a stage is reported explicitly by the worker
  // (`isExpiredUnalerted`) instead of silently vanishing.
  if (age > POS_PENDING_ALERT_MAX_AGE_MS) return false;
  if (stage === "2m") {
    if (markerIsCurrent(order, FIELD_2M_MARKER, FIELD_2M_GENERATION)) return false;
    return age < POS_PENDING_ESCALATION_MS;
  }
  return age >= POS_PENDING_ESCALATION_MS && !genericEscalationComplete(order);
}

/** True when this doc could still owe this worker an alert (alert eligibility). */
function isAlertCandidate(order: any): boolean {
  if (!order || order.petpoojaOrderId) return false;
  // A closed order owes no ticket: never a candidate, never counted expired.
  if (isCancelledOrTerminalOrder(order)) return false;
  // The `failed` scan is dead-letter-only: a failed status without the
  // `kotSyncFailed` marker never alerts here. Read the EFFECTIVE status so a
  // mirror-only legacy row is judged the same as a canonical one.
  if (effectivePosStatus(order) === "failed" && !isDeadLetteredKot(order)) return false;
  if (!hasPosObligation(order)) return false;
  const branchId = typeof order.branchId === "string" ? order.branchId.trim() : "";
  if (!branchId) return false;
  return paidAtMs(order) > 0 || deadLetterAtMs(order) > 0;
}

/** True when every stage for this doc's cohort has completed (current generation). */
function fullyComplete(order: any): boolean {
  if (isDeadLetteredKot(order)) {
    return (
      timestampMs(order.kotDeadLetterAlertAt) > 0 && deadLetterEscalationComplete(order)
    );
  }
  return (
    markerIsCurrent(order, FIELD_2M_MARKER, FIELD_2M_GENERATION) &&
    genericEscalationComplete(order)
  );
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
 * True when this doc does not owe a stage THIS tick but may owe one on a
 * later tick while still inside the horizon — the page-continuation signal
 * that keeps deeper pages reachable:
 *   - generic: still younger than the 2-minute threshold, or 2m-alerted and
 *     awaiting the 5-minute escalation window;
 *   - dead-letter: alerted and awaiting its 5-minute escalation window
 *     (keyed on the ALERT time, so a page of just-alerted dead-letters must
 *     not break the scan before a due dead-letter on page 2).
 * A fully-alerted page (both stages current) or a past-horizon page ends the
 * scan for that status, preserving the read-cost bound.
 */
function mayOweWorkLater(order: any, now: number): boolean {
  if (!order || !isAlertCandidate(order) || fullyComplete(order)) return false;
  if (isDeadLetteredKot(order)) {
    const at = deadLetterAtMs(order);
    if (!at || now - at > POS_PENDING_ALERT_MAX_AGE_MS) return false;
    if (now < at) return true;
    if (!timestampMs(order.kotDeadLetterAlertAt)) return true; // owes now, in fact
    const alertedAt = timestampMs(order.kotDeadLetterAlertAt);
    return alertedAt + POS_PENDING_ESCALATION_MS > now;
  }
  const paidAt = paidAtMs(order);
  if (!paidAt) return false;
  const age = now - paidAt;
  if (age < 0 || age > POS_PENDING_ALERT_MAX_AGE_MS) return false;
  if (!markerIsCurrent(order, FIELD_2M_MARKER, FIELD_2M_GENERATION)) {
    return age < POS_PENDING_ALERT_MS;
  }
  // 2m done for this generation; escalation not complete yet.
  return !genericEscalationComplete(order) && age < POS_PENDING_ESCALATION_MS;
}

/**
 * True when this candidate crossed the 24h horizon still OWING a stage: the
 * live alerting window ended without staff ever being (fully) paged. The
 * worker counts these once per tick and raises a deduped snapshot — an
 * explicit operator concern, not a silent drop. Fully-alerted orders past
 * the horizon are normal history and never count here.
 */
function isExpiredUnalerted(order: any, now: number): boolean {
  if (!order || !isAlertCandidate(order) || fullyComplete(order)) return false;
  if (isDeadLetteredKot(order)) {
    const at = deadLetterAtMs(order);
    return at > 0 && now - at > POS_PENDING_ALERT_MAX_AGE_MS;
  }
  if (effectivePosStatus(order) === "failed") return false;
  const paidAt = paidAtMs(order);
  return paidAt > 0 && now - paidAt > POS_PENDING_ALERT_MAX_AGE_MS;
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

/**
 * Failure generation stamped alongside each lease timestamp. A crashed worker
 * leaves a lease for the generation it claimed; once a newer failure increments
 * `petpoojaRetryCount`, that lease belongs to an older generation and must not
 * suppress the new generation's alert for the rest of the lease TTL.
 */
const ALERT_LEASE_GENERATION_FIELD: Record<AlertStage, string> = {
  "2m": "posPendingAlert2mLeaseGeneration",
  "5m": "posPendingEscalated5mLeaseGeneration",
  dead_letter: "kotDeadLetterAlertLeaseGeneration",
  dead_letter_escalation: "kotDeadLetterEscalatedLeaseGeneration",
};

/** True when this FRESH doc still owes exactly this stage to staff. */
function stageStillOwed(order: any, stage: AlertStage, now: number): boolean {
  if (!order || order.petpoojaOrderId) return false;
  if (isCancelledOrTerminalOrder(order)) return false;
  if (!hasPosObligation(order)) return false;
  const branchId = typeof order.branchId === "string" ? order.branchId.trim() : "";
  if (!branchId) return false;
  if (stage === "dead_letter") {
    return isDeadLetteredKot(order) && needsStage(order, "2m", now);
  }
  if (stage === "dead_letter_escalation") {
    return isDeadLetteredKot(order) && needsStage(order, "5m", now);
  }
  if (effectivePosStatus(order) === "failed") return false;
  if (!(ALERT_STATUSES as readonly string[]).includes(effectivePosStatus(order))) return false;
  return needsStage(order, stage, now);
}

/**
 * True when the marker(s) for this stage belong to an OLDER failure
 * generation. Their leases are reset together with the markers: a lease
 * left by the previous generation must not suppress this generation's
 * alert for up to 10 minutes.
 */
function stageGenerationStale(order: any, stage: AlertStage): boolean {
  const current = failureGeneration(order);
  if (stage === "2m") {
    const stamped = order?.[FIELD_2M_GENERATION];
    return (
      timestampMs(order?.[FIELD_2M_MARKER]) > 0 &&
      typeof stamped === "number" &&
      stamped !== current
    );
  }
  if (stage === "5m") {
    const stamped = order?.[FIELD_ESC_GENERATION];
    return (
      typeof stamped === "number" &&
      stamped !== current &&
      (timestampMs(order?.[FIELD_ESC_COMPLETE]) > 0 ||
        timestampMs(order?.[FIELD_ESC_BRANCH_LEG]) > 0 ||
        timestampMs(order?.[FIELD_ESC_TOPIC_LEG]) > 0)
    );
  }
  return false;
}

function leaseIsFresh(order: any, stage: AlertStage, now: number): boolean {
  if (stageGenerationStale(order, stage)) return false;
  const leaseAt = timestampMs(order?.[ALERT_LEASE_FIELD[stage]]);
  if (!(leaseAt > 0 && now - leaseAt < POS_PENDING_ALERT_LEASE_MS)) return false;
  const current = failureGeneration(order);
  const stamped = order?.[ALERT_LEASE_GENERATION_FIELD[stage]];
  if (typeof stamped === "number" && Number.isFinite(stamped)) {
    // A lease stamped for an older failure generation is stale.
    return stamped === current;
  }
  // Legacy lease without a generation stamp: while the order is still at
  // generation 0 it blocks exactly as before; once a newer failure has
  // incremented the generation it cannot be proven to belong to it, so fail
  // toward alerting rather than suppressing the new generation.
  return current === 0;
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
      tx.set(
        ref,
        {
          [leaseField]: now,
          [ALERT_LEASE_GENERATION_FIELD[stage]]: failureGeneration(fresh),
        },
        { merge: true }
      );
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
    await ref.set(
      {
        [leaseField]: now,
        [ALERT_LEASE_GENERATION_FIELD[stage]]: failureGeneration(fresh),
      },
      { merge: true }
    );
  }
  return fresh;
}

/** Write the durable stage marker(s) after transport success; clears our lease. */
async function finalizeAlertStage(
  ref: any,
  stage: AlertStage,
  markerData: Record<string, any>
): Promise<void> {
  const payload = {
    ...markerData,
    [ALERT_LEASE_FIELD[stage]]: 0,
    [ALERT_LEASE_GENERATION_FIELD[stage]]: 0,
  };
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
  claimedAt: number,
  claimedGeneration?: number | null
): Promise<void> {
  const leaseField = ALERT_LEASE_FIELD[stage];
  const generationField = ALERT_LEASE_GENERATION_FIELD[stage];
  const cleared = {
    [leaseField]: 0,
    [generationField]: 0,
  };
  try {
    if (db && typeof (db as any).runTransaction === "function" && ref) {
      await (db as any).runTransaction(async (tx: any) => {
        if (typeof tx?.get !== "function") return;
        const snap = await tx.get(ref);
        const fresh = snap?.data?.();
        // Another worker may have reclaimed after expiry or after a new
        // failure generation started; clear only our own lease.
        if (timestampMs(fresh?.[leaseField]) !== claimedAt) return;
        if (
          typeof claimedGeneration === "number" &&
          typeof fresh?.[generationField] === "number" &&
          fresh[generationField] !== claimedGeneration
        ) {
          return;
        }
        tx.set(ref, cleared, { merge: true });
      });
      return;
    }
    if (ref && typeof ref.set === "function") {
      await ref.set(cleared, { merge: true });
    }
  } catch {
    // Best effort: the lease expires on its own and the stage retries then.
  }
}

/**
 * Every attempted leg failed: log loudly and raise ONE deduped snapshot per
 * order+stage (deterministic id overwrites the same row each tick) so a
 * dead transport is visible instead of a silent all-false return.
 */
async function captureDispatchFailure(
  orderId: string,
  stage: AlertStage,
  branchId: string
): Promise<void> {
  logger.error(
    `[POS Pending Alerts] dispatch failed for order ${orderId} stage ${stage} — no staff channel accepted the alert; markers left unset so the next tick retries`
  );
  await captureErrorSnapshot(
    {
      source: "petpooja",
      severity: "medium",
      message:
        `POS pending alert dispatch failed for order ${orderId} (${stage}) — ` +
        `every attempted staff channel returned failure; the alert retries next tick`,
      orderId,
      context: { orderId, branchId, stage },
    },
    { snapshotId: `pos_pending_dispatch_failed_${orderId}_${stage}` }
  ).catch(() => undefined);
}

export async function posPendingAlertsWorker(opts?: {
  tickBudgetMs?: number;
  now?: () => number;
}): Promise<{
  alerts2m: number;
  escalations5m: number;
  expiredCount?: number;
}> {
  let alerts2m = 0;
  let escalations5m = 0;
  const nowFn = opts?.now ?? (() => Date.now());
  const tickNow = nowFn();
  const tickDeadlineMs =
    tickNow + (opts?.tickBudgetMs ?? POS_PENDING_ALERT_TICK_BUDGET_MS);
  const pastDeadline = () => nowFn() > tickDeadlineMs;

  /** Orders that crossed the 24h horizon still owing a stage, per status. */
  const expiredByStatus = new Map<string, string[]>();
  const seen = new Set<string>();

  /**
   * Dispatch everything one scanned doc owes. Fully isolated: a throw from
   * claim/dispatch/finalize for THIS order releases its lease (when claimed)
   * and is swallowed, so one bad candidate can never abort the tick for the
   * rest of the queue.
   */
  const processCandidate = async (doc: any): Promise<void> => {
    const orderId = doc.id;
    let claimedStage: AlertStage | null = null;
    let claimedGeneration: number | null = null;
    try {
      const order = (doc.data ? doc.data() : undefined) || {};
      // A POS-issued id is the only proof the ticket is reconcilable. An
      // accepted_unconfirmed order also carries petpoojaAcceptedNoId, but it has
      // NO id to trace at the outlet — staff must verify the print.
      if (order.petpoojaOrderId) return;
      if (isCancelledOrTerminalOrder(order)) return;
      if (!hasPosObligation(order)) return;

      const branchId =
        typeof order.branchId === "string" && order.branchId.trim()
          ? order.branchId.trim()
          : "";
      if (!branchId) return;

      // Dead-letter lane: alert branch once (durable `kotDeadLetterAlertAt`
      // marker, written ONLY after the transport accepts, so a failed dispatch
      // is retried next tick), then ONE bounded escalation to branch + staff
      // topic after POS_PENDING_ESCALATION_MS. Never auto-retries the KOT.
      if (isDeadLetteredKot(order)) {
        if (!owesAnyStage(order, tickNow)) return;
        if (!order.kotDeadLetterAlertAt) {
          claimedStage = "dead_letter";
          const claimed = await claimAlertStage(doc.ref, "dead_letter", order, tickNow);
          if (!claimed) {
            claimedStage = null;
            return;
          }
          claimedGeneration = failureGeneration(claimed);
          const label = orderLabel(claimed, orderId);
          const ok = await dispatchFCM({
            topic: `branch_${branchId}_orders`,
            title: "POS ticket failed — retry or print needed",
            body: `${label}: the Petpooja KOT failed after retries and no ticket is confirmed at the POS. Open the order to retry the push or confirm it printed.`,
            data: {
              type: "kot_sync_failed",
              orderId,
              branchId,
              stage: "dead_letter",
            },
            purpose: "operational",
            actor: TRUSTED_SERVER_ACTOR,
          });
          if (ok) {
            await finalizeAlertStage(doc.ref, "dead_letter", {
              kotDeadLetterAlertAt: tickNow,
            });
            alerts2m++;
          } else {
            await releaseAlertLease(
              doc.ref,
              "dead_letter",
              tickNow,
              claimedGeneration
            );
            await captureDispatchFailure(orderId, "dead_letter", branchId);
          }
          return;
        }
        claimedStage = "dead_letter_escalation";
        const claimed = await claimAlertStage(
          doc.ref,
          "dead_letter_escalation",
          order,
          tickNow
        );
        if (!claimed) {
          claimedStage = null;
          return;
        }
        claimedGeneration = failureGeneration(claimed);
        const label = orderLabel(claimed, orderId);
        // Per-leg completion: a leg already stamped for this dead-letter
        // generation is not re-dispatched; only missing legs are attempted.
        const branchLegDone =
          !!timestampMs(claimed.kotDeadLetterEscalatedAt) ||
          deadLetterLegDone(claimed, FIELD_DEAD_BRANCH_LEG);
        const topicLegDone =
          !!timestampMs(claimed.kotDeadLetterEscalatedAt) ||
          deadLetterLegDone(claimed, FIELD_DEAD_TOPIC_LEG);
        let branchOk = branchLegDone;
        let topicOk = topicLegDone;
        if (!branchLegDone) {
          branchOk = await dispatchFCM({
            topic: `branch_${branchId}_orders`,
            title: "ESCALATION: POS ticket still failed",
            body: `${label}: the Petpooja KOT is dead-lettered and still unresolved. Open the order to retry the push or confirm it printed.`,
            data: {
              type: "kot_sync_failed",
              orderId,
              branchId,
              stage: "dead_letter_escalation",
            },
            purpose: "operational",
            actor: TRUSTED_SERVER_ACTOR,
          });
        }
        if (!topicLegDone) {
          topicOk = await dispatchFCM({
            topic: "tickets_escalated",
            title: "POS ticket failed escalation",
            body: `${label} at ${branchId}: Petpooja KOT dead-lettered and unresolved.`,
            data: {
              type: "kot_sync_failed",
              orderId,
              branchId,
              stage: "dead_letter_escalation",
            },
            purpose: "operational",
            actor: TRUSTED_SERVER_ACTOR,
          });
        }
        if (branchOk && topicOk) {
          await finalizeAlertStage(doc.ref, "dead_letter_escalation", {
            kotDeadLetterEscalatedAt: tickNow,
            [FIELD_DEAD_BRANCH_LEG]:
              timestampMs(claimed[FIELD_DEAD_BRANCH_LEG]) || tickNow,
            [FIELD_DEAD_TOPIC_LEG]:
              timestampMs(claimed[FIELD_DEAD_TOPIC_LEG]) || tickNow,
          });
          escalations5m++;
        } else if (branchOk || topicOk) {
          // Partial: persist ONLY the leg(s) that landed this tick. The
          // complete marker stays unset, so the next tick retries just the
          // missing leg.
          const partial: Record<string, any> = {};
          if (branchOk && !branchLegDone) partial[FIELD_DEAD_BRANCH_LEG] = tickNow;
          if (topicOk && !topicLegDone) partial[FIELD_DEAD_TOPIC_LEG] = tickNow;
          await finalizeAlertStage(doc.ref, "dead_letter_escalation", partial);
        } else {
          await releaseAlertLease(
            doc.ref,
            "dead_letter_escalation",
            tickNow,
            claimedGeneration
          );
          await captureDispatchFailure(orderId, "dead_letter_escalation", branchId);
        }
        return;
      }
      if (effectivePosStatus(order) === "failed") return;

      const paidAt = paidAtMs(order);
      if (!paidAt) return;
      const age = tickNow - paidAt;
      if (!owesAnyStage(order, tickNow)) return;

      if (age >= POS_PENDING_ESCALATION_MS) {
        if (genericEscalationComplete(order)) return;
        claimedStage = "5m";
        const claimed = await claimAlertStage(doc.ref, "5m", order, tickNow);
        if (!claimed) {
          claimedStage = null;
          return;
        }
        const generation = failureGeneration(claimed);
        claimedGeneration = generation;
        const label = orderLabel(claimed, orderId);
        const minutes = Math.max(0, Math.floor((tickNow - paidAtMs(claimed)) / 60_000));
        const pendingReason = pendingReasonFor(claimed);
        const agePhrase = agePhraseFor(claimed, minutes);
        const cod = isUnpaidCod(claimed);
        const branchLegDone = markerIsCurrent(
          claimed,
          FIELD_ESC_BRANCH_LEG,
          FIELD_ESC_GENERATION
        );
        const topicLegDone = markerIsCurrent(
          claimed,
          FIELD_ESC_TOPIC_LEG,
          FIELD_ESC_GENERATION
        );
        const legacyComplete = markerIsCurrent(
          claimed,
          FIELD_ESC_COMPLETE,
          FIELD_ESC_GENERATION
        );
        let branchOk = branchLegDone || legacyComplete;
        let topicOk = topicLegDone || legacyComplete;
        if (!branchOk) {
          branchOk = await dispatchFCM({
            topic: `branch_${branchId}_orders`,
            title: cod
              ? "ESCALATION: cash order still not confirmed in Petpooja"
              : "ESCALATION: paid order still not confirmed in Petpooja",
            body: `${label} ${agePhrase} and ${pendingReason}. Verify the POS, then confirm the KOT on the order or push it again.`,
            data: {
              type: "pos_pending_escalation",
              orderId,
              branchId,
              stage: "5m",
            },
            purpose: "operational",
            actor: TRUSTED_SERVER_ACTOR,
          });
        }
        if (!topicOk) {
          topicOk = await dispatchFCM({
            topic: "tickets_escalated",
            title: "POS pending escalation",
            body: `${label} at ${branchId} ${agePhrase} and ${pendingReason}`,
            data: {
              type: "pos_pending_escalation",
              orderId,
              branchId,
              stage: "5m",
            },
            purpose: "operational",
            actor: TRUSTED_SERVER_ACTOR,
          });
        }
        if (branchOk && topicOk) {
          await finalizeAlertStage(doc.ref, "5m", {
            // The 2-minute marker is also set so a later tick cannot send a
            // second, lower-stage alert after the escalation.
            [FIELD_2M_MARKER]: markerIsCurrent(
              claimed,
              FIELD_2M_MARKER,
              FIELD_2M_GENERATION
            )
              ? timestampMs(claimed[FIELD_2M_MARKER])
              : tickNow,
            [FIELD_2M_GENERATION]: generation,
            [FIELD_ESC_COMPLETE]: tickNow,
            [FIELD_ESC_BRANCH_LEG]:
              timestampMs(claimed[FIELD_ESC_BRANCH_LEG]) || tickNow,
            [FIELD_ESC_TOPIC_LEG]:
              timestampMs(claimed[FIELD_ESC_TOPIC_LEG]) || tickNow,
            [FIELD_ESC_GENERATION]: generation,
          });
          escalations5m++;
        } else if (branchOk || topicOk) {
          // Partial escalation: record only the leg(s) that landed this
          // tick (with this generation). The complete marker stays unset,
          // so the next tick retries ONLY the missing leg.
          const partial: Record<string, any> = { [FIELD_ESC_GENERATION]: generation };
          if (branchOk && !branchLegDone && !legacyComplete) {
            partial[FIELD_ESC_BRANCH_LEG] = tickNow;
          }
          if (topicOk && !topicLegDone && !legacyComplete) {
            partial[FIELD_ESC_TOPIC_LEG] = tickNow;
          }
          await finalizeAlertStage(doc.ref, "5m", partial);
        } else {
          await releaseAlertLease(doc.ref, "5m", tickNow, claimedGeneration);
          await captureDispatchFailure(orderId, "5m", branchId);
        }
        return;
      }

      if (markerIsCurrent(order, FIELD_2M_MARKER, FIELD_2M_GENERATION)) return;
      claimedStage = "2m";
      const claimed = await claimAlertStage(doc.ref, "2m", order, tickNow);
      if (!claimed) {
        claimedStage = null;
        return;
      }
      claimedGeneration = failureGeneration(claimed);
      const label = orderLabel(claimed, orderId);
      const minutes = Math.max(0, Math.floor((tickNow - paidAtMs(claimed)) / 60_000));
      const pendingReason = pendingReasonFor(claimed);
      const agePhrase = agePhraseFor(claimed, minutes);
      const cod = isUnpaidCod(claimed);
      const ok = await dispatchFCM({
        topic: `branch_${branchId}_orders`,
        title: cod ? "Cash order waiting for Petpooja" : "Paid order waiting for Petpooja",
        body: `${label} ${agePhrase} but ${pendingReason}`,
        data: {
          type: "pos_pending_alert",
          orderId,
          branchId,
          stage: "2m",
        },
        purpose: "operational",
        actor: TRUSTED_SERVER_ACTOR,
      });
      if (ok) {
        await finalizeAlertStage(doc.ref, "2m", {
          [FIELD_2M_MARKER]: tickNow,
          [FIELD_2M_GENERATION]: failureGeneration(claimed),
        });
        alerts2m++;
      } else {
        await releaseAlertLease(doc.ref, "2m", tickNow, claimedGeneration);
        await captureDispatchFailure(orderId, "2m", branchId);
      }
    } catch (err: any) {
      // One candidate's failure (claim write, a THROWING dispatch, a marker
      // write) must never abort the tick for every other order. Release our
      // lease when we hold one so the next tick retries this order at once.
      logger.warn(
        `[POS Pending Alerts] candidate ${orderId} failed and was skipped:`,
        err?.message || err
      );
      if (claimedStage) {
        await releaseAlertLease(doc.ref, claimedStage, tickNow, claimedGeneration);
      }
    }
  };

  // P2-L: per status, read NEWEST-FIRST pages and stop as soon as a page has
  // nothing left to do. Persistent old orders (accepted_unconfirmed never gets
  // an id from the sandbox; a parked reconciliation stays forever) used to fill
  // the single 100-row window and hide every newer paid order. The bound and
  // the age horizon keep the tick finite.
  //
  // READ COST (the page-continuation rule): a page keeps the scan alive only
  // while something on it can still become work. A doc that OWES a stage does;
  // so does a doc that may owe one LATER within the horizon — too young for
  // its 2m threshold, 2m-alerted awaiting escalation, or a dead-letter
  // awaiting its escalation window (`mayOweWorkLater`). A page whose docs
  // either owe nothing (fully alerted for their generation) or can never owe
  // anything (past the horizon, POS-confirmed, terminal) ends that status.
  //
  // INTERLEAVE: each page is DISPATCHED (bounded chunks) before the next page
  // is read, under the tick deadline budget. Scanning every status first and
  // dispatching afterwards let a slow scan consume the whole 60s tick and
  // starve the tail of every queue; dispatch-as-you-scan means the newest
  // work alerts even when later pages/statuses never get read this tick.
  let deadlineHit = false;

  /**
   * Dispatch one bounded sweep page and commit its cursor AFTER dispatch
   * (W3-R6-F2): only what this tick actually dispatched may end up behind the
   * persisted cursor.
   */
  const dispatchSweepPage = async (
    status: AlertStatus,
    sweep: MissingCreatedAtSweep
  ): Promise<void> => {
    const untimed = sweep.docs;
    let lastDispatchedId = "";
    if (untimed.length > 0) {
      for (const doc of untimed) {
        const data = typeof doc?.data === "function" ? doc.data() : undefined;
        if (!data || !isAlertCandidate(data)) continue;
        if (isExpiredUnalerted(data, tickNow)) {
          const list = expiredByStatus.get(status) ?? [];
          list.push(doc.id);
          expiredByStatus.set(status, list);
        }
      }
      for (let i = 0; i < untimed.length; i += DISPATCH_CHUNK_SIZE) {
        if (pastDeadline()) {
          deadlineHit = true;
          break;
        }
        const chunk = untimed.slice(i, i + DISPATCH_CHUNK_SIZE);
        await Promise.allSettled(chunk.map((doc: any) => processCandidate(doc)));
        const last = chunk[chunk.length - 1];
        if (typeof last?.id === "string" && last.id) lastDispatchedId = last.id;
      }
    }
    // A deadline break persists only the last DISPATCHED id, so the
    // undispatched tail of this page is re-read next tick instead of
    // waiting for the cursor to wrap around the whole lane.
    await sweep.commitCursor(deadlineHit ? lastDispatchedId : null);
  };

  for (const status of ALERT_STATUSES) {
    if (deadlineHit || pastDeadline()) {
      deadlineHit = true;
      break;
    }
    try {
      let cursor: any = null;
      for (let page = 0; page < MAX_SCAN_PAGES; page++) {
        if (pastDeadline()) {
          deadlineHit = true;
          break;
        }
        const docs = await scanStatus(status, cursor);
        if (docs.length === 0) break;

        let owesWork = 0;
        let mayOweWorkLaterCount = 0;
        const pageDocs: any[] = [];
        for (const doc of docs) {
          if (seen.has(doc.id)) continue;
          seen.add(doc.id);
          pageDocs.push(doc);
          const data = doc.data ? doc.data() : undefined;
          if (!data || !isAlertCandidate(data)) continue;
          if (isExpiredUnalerted(data, tickNow)) {
            const list = expiredByStatus.get(status) ?? [];
            list.push(doc.id);
            expiredByStatus.set(status, list);
          }
          if (owesAnyStage(data, tickNow)) {
            owesWork++;
            continue;
          }
          if (mayOweWorkLater(data, tickNow)) mayOweWorkLaterCount++;
        }

        // Dispatch THIS page now (bounded concurrency), before reading more.
        for (let i = 0; i < pageDocs.length; i += DISPATCH_CHUNK_SIZE) {
          if (pastDeadline()) {
            deadlineHit = true;
            break;
          }
          const chunk = pageDocs.slice(i, i + DISPATCH_CHUNK_SIZE);
          await Promise.allSettled(chunk.map((doc: any) => processCandidate(doc)));
        }
        if (deadlineHit) break;

        // Nothing on this page owes an alert and nothing on it may owe one
        // later: deeper pages are older (and equally done) — stop instead of
        // walking. The due-work/may-owe signals are computed from the scan
        // snapshot, so dispatching the page does not change continuation.
        if (owesWork === 0 && mayOweWorkLaterCount === 0) break;
        if (docs.length < SCAN_LIMIT) break;
        cursor = docs[docs.length - 1];
        if (!cursor || typeof cursor !== "object") break;
      }

      // Rows the newest-first scan can never return: no `createdAt` at all.
      // Same candidacy bookkeeping, same dispatch path, one bounded page.
      if (!deadlineHit && !pastDeadline()) {
        const sweep = await scanStatusWithoutCreatedAt(status, seen);
        await dispatchSweepPage(status, sweep);
      }

      // W16-R6-F2: ONE mirror page per status, `where(petpoojaSyncStatus ==
      // status)` with no ordered field (no composite index needed). Legacy or
      // partially-written rows may carry the POS status on the mirror alone;
      // the shared `seen` set merges them with the canonical scans by doc id,
      // so a row carrying both spellings is dispatched exactly once.
      if (!deadlineHit && !pastDeadline()) {
        const mirrorSweep = await scanStatusWithoutCreatedAt(
          status,
          seen,
          "petpoojaSyncStatus"
        );
        await dispatchSweepPage(status, mirrorSweep);
      }
    } catch (err: any) {
      // A code-9 FAILED_PRECONDITION is a permanent deployment fault (missing
      // composite index): every tick of this worker for this status will fail
      // the same way, so it must reach a human instead of living in a warn line
      // nobody reads. Other permanent faults (permission denied) get the same
      // treatment. The loop keeps going — the other statuses are independent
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
      } else if (isPermanentScanError(err)) {
        const code = Number(err?.code) || FIRESTORE_FAILED_PRECONDITION;
        logger.error(
          `[POS Pending Alerts] ${status} scan failed permanently (code ${code})`,
          err?.message || err
        );
        await captureErrorSnapshot(
          {
            source: "petpooja",
            severity: "high",
            message:
              `POS pending alerts cannot scan petpoojaStatus "${status}": permanent scan failure ` +
              `(code ${code}) — no paid-but-POS-pending ${status} order can alert staff until fixed`,
            context: {
              status,
              reason: "permanent scan failure",
              errorCode: code,
              collection: "orders",
              queryShape: "where(petpoojaStatus == X).orderBy(createdAt, desc)",
            },
          },
          { snapshotId: `pos_pending_alerts_scan_perm_${status}_${code}` }
        ).catch(() => undefined);
      } else {
        logger.error(
          `[POS Pending Alerts] ${status} scan failed:`,
          err?.message || err
        );
      }
    }
  }

  if (deadlineHit) {
    logger.warn(
      "[POS Pending Alerts] tick deadline reached — stopping gracefully; unscanned/un-dispatched work is picked up next tick"
    );
  }

  // Explicit horizon handling: orders that crossed 24h still owing a stage
  // are counted in the return value and raised ONCE per status per tick in a
  // deterministic snapshot (same row overwritten every tick), instead of
  // silently falling out of the live window.
  let expiredCount = 0;
  for (const [status, orderIds] of expiredByStatus.entries()) {
    expiredCount += orderIds.length;
    logger.warn(
      `[POS Pending Alerts] ${orderIds.length} ${status} order(s) crossed the 24h alert horizon still owing an alert: ${orderIds
        .slice(0, 10)
        .join(", ")}${orderIds.length > 10 ? ", …" : ""}`
    );
    await captureErrorSnapshot(
      {
        source: "petpooja",
        severity: "high",
        message:
          `POS pending alerts: ${orderIds.length} "${status}" order(s) crossed the 24h horizon ` +
          `still owing a staff alert and will no longer alert — operator review required`,
        context: {
          status,
          expiredCount: orderIds.length,
          orderIds: orderIds.slice(0, 20),
          reason: "alert horizon exceeded while stage still owed",
        },
      },
      { snapshotId: `pos_pending_alerts_expired_${status}` }
    ).catch(() => undefined);
  }

  return expiredCount > 0
    ? { alerts2m, escalations5m, expiredCount }
    : { alerts2m, escalations5m };
}
