import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { getAllInTx } from "../../core/utils/firestoreBatchReads";
import { syncPetpoojaMenu } from "./menuSyncWebhook";
import {
  pushOrderToPetpooja,
  wasPushDeferredBusy,
  isCancelledOrTerminal,
  terminalOrderRetirementPatch,
  hasRecordedPosAcceptance,
  isKitchenAdmittedForKotQueue,
  unresolvedPriorSendParkPatch,
  isProvenPrePostRefusal,
  strandedAcceptanceRepairPatch,
  PETPOOJA_PUSH_CLAIM_TTL_MS,
} from "./orderPush";
import { isPetpoojaEnabled } from "./client";
import { config } from "../../config/env";
import { dispatchFCM } from "../notifications/fcm.service";
import {
  PETPOOJA_MAX_RETRY_ATTEMPTS,
  isPetpoojaRetryDue,
  petpoojaRetryScheduledAtMs,
  leaseTimestampMs,
  leaseAgeMs,
  isLeaseFresh,
  classifyPetpoojaPushClaim,
} from "./retryBackoff";

/**
 * Tick budget for the retry worker. The `retryPetpoojaOrders` schedule allows
 * 540s (see index.ts); the worker stops starting new chunks/dead-letters after
 * this much wall time so a tick always RETURNS gracefully instead of being
 * killed mid-chunk. Orders already claimed but not yet pushed are left in
 * `processing` with NO push claim, and the crash lane below returns exactly
 * those rows to `pending_retry` on a later tick — never parks them.
 */
export const PETPOOJA_RETRY_TICK_BUDGET_MS = 8 * 60 * 1000;

const FIRESTORE_FAILED_PRECONDITION = 9;

/**
 * A scan failure a retry can never fix: missing composite index (code 9
 * FAILED_PRECONDITION) or a permanent permission/config refusal (code 7).
 * Transient faults (14 UNAVAILABLE, 4 DEADLINE_EXCEEDED, …) stay log-only.
 */
function isPermanentScanError(err: any): boolean {
  const code = Number(err?.code);
  if (code === FIRESTORE_FAILED_PRECONDITION || code === 7) return true;
  const message = String(err?.message ?? "");
  return /FAILED_PRECONDITION|PERMISSION_DENIED|requires an index/i.test(message);
}

/**
 * W16-R6-F2 / W17-R6-01: resolve the retry lane from BOTH status spellings.
 *
 * `petpoojaStatus` is canonical and `petpoojaSyncStatus` its mirror; legacy or
 * partially-written rows may carry only the mirror. A NON-EMPTY canonical
 * status always decides (a settled spelling is never re-read from a stale
 * mirror) and the mirror is consulted only when the canonical field is
 * absent/empty. Shared by the claim, terminal-retirement and dead-letter lanes
 * so no lane can disagree with another about whether a row is still queued.
 */
function resolvePendingRetrySpelling(data: any): {
  pendingViaMirrorOnly: boolean;
  stillQueued: boolean;
} {
  const canonical =
    typeof data?.petpoojaStatus === "string" ? data.petpoojaStatus.trim() : "";
  const mirror =
    typeof data?.petpoojaSyncStatus === "string" ? data.petpoojaSyncStatus.trim() : "";
  const pendingViaCanonical = canonical === "pending_retry";
  const pendingViaMirrorOnly = canonical === "" && mirror === "pending_retry";
  return {
    pendingViaMirrorOnly,
    stillQueued: pendingViaCanonical || pendingViaMirrorOnly,
  };
}

/**
 * W22-R6-02: effective `processing` status across BOTH spellings, with the
 * same rule as `resolvePendingRetrySpelling` (and posPendingAlerts'
 * `effectivePosStatus`): a NON-EMPTY canonical `petpoojaStatus` always decides,
 * and the `petpoojaSyncStatus` mirror is consulted only when it is absent/empty.
 *
 * The crash recheck used to read `petpoojaStatus` only. The crash scan now also
 * pages the mirror spelling, so a mirror-only `processing` row (canonical
 * empty) reached the transaction and was skipped there forever: no lane takes
 * `processing`, and the mirror row was returned by neither the canonical crash
 * scan nor the retry scan. Judging the effective status lets the recheck act on
 * exactly the rows the scans can return.
 */
function isProcessingEffective(data: any): boolean {
  const canonical =
    typeof data?.petpoojaStatus === "string" ? data.petpoojaStatus.trim() : "";
  const mirror =
    typeof data?.petpoojaSyncStatus === "string" ? data.petpoojaSyncStatus.trim() : "";
  return canonical !== "" ? canonical === "processing" : mirror === "processing";
}

/** Deduped snapshot for a permanent scan fault (deterministic id per lane). */
async function captureScanFaultSnapshot(lane: string, err: any): Promise<void> {
  try {
    const { captureErrorSnapshot } = await import("../../core/errors");
    const code = Number(err?.code) || FIRESTORE_FAILED_PRECONDITION;
    await captureErrorSnapshot(
      {
        source: "petpooja",
        severity: "high",
        message:
          `Petpooja retry worker ${lane} scan failed permanently (code ${code}) — ` +
          `no pending_retry order can be retried from this lane until the fault is fixed`,
        context: { lane, errorCode: code, reason: "permanent scan failure" },
      },
      { snapshotId: `petpooja_retry_scan_perm_${lane}` }
    );
  } catch {
    // A failed snapshot write must never mask the original scan fault.
  }
}

/**
 * MISSING-TIMESTAMP LANE — the retry worker's main scan is
 * `where(petpoojaStatus == "pending_retry").orderBy("createdAt")`, and Firestore
 * silently OMITS every document that does not carry `createdAt`. Legacy rows
 * (and any hand-written queue row) were therefore unreachable: the old comment
 * claimed they were "the oldest by construction" and always inside the first
 * pages, which is impossible for a doc the index cannot return at all.
 *
 * One bounded page per tick scans the lane in `__name__` order (no field
 * requirement) with a persisted keyset cursor, so the whole lane is visited
 * every few ticks even when only a handful of rows are timestamp-less. Rows
 * WITH `createdAt` are returned by both scans; the caller's `seen` set drops
 * the duplicate, so the sweep only ADDS reachable rows.
 */
const MISSING_CREATED_AT_SCAN_LIMIT = 100;
const RETRY_SCAN_CURSOR_COLLECTION = "scheduler_locks";
const RETRY_SCAN_CURSOR_PREFIX = "petpooja-retry-missing-createdAt-";

/**
 * A persisted keyset cursor per scanned STATUS FIELD: the canonical
 * `petpoojaStatus` lane and its `petpoojaSyncStatus` mirror walk independently
 * (their doc-id cursors must never skip each other's rows).
 */
type PosStatusField = "petpoojaStatus" | "petpoojaSyncStatus";

function retrySweepCursorKey(field: PosStatusField): string {
  return field === "petpoojaStatus" ? "pending_retry" : "pending_retry_mirror";
}

async function readRetrySweepCursor(field: PosStatusField): Promise<string> {
  try {
    if (!db || typeof (db as any).collection !== "function") return "";
    const collection = db.collection(RETRY_SCAN_CURSOR_COLLECTION) as any;
    if (typeof collection?.doc !== "function") return "";
    const snap = await collection
      .doc(`${RETRY_SCAN_CURSOR_PREFIX}${retrySweepCursorKey(field)}`)
      .get();
    const value = snap?.exists ? (snap.data() || {})?.cursorId : "";
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeRetrySweepCursor(field: PosStatusField, cursorId: string): Promise<void> {
  try {
    if (!db || typeof (db as any).collection !== "function") return;
    const collection = db.collection(RETRY_SCAN_CURSOR_COLLECTION) as any;
    if (typeof collection?.doc !== "function") return;
    await collection
      .doc(`${RETRY_SCAN_CURSOR_PREFIX}${retrySweepCursorKey(field)}`)
      .set({ cursorId: cursorId || "", updatedAt: Date.now() }, { merge: true });
  } catch (err: any) {
    logger.warn(
      "[Petpooja Retry Worker] missing-createdAt sweep cursor write failed (non-blocking):",
      err?.message || err
    );
  }
}

/**
 * Read ONE page of the `pending_retry` lane in document-id order, skipping the
 * rows the caller already saw, and hand every timestamp-less row to `collect`
 * (the tick's shared lane classifier). Returns counters for the tick log.
 * Never throws on a lane that cannot page: it degrades to a single unordered
 * page (`where(status).limit`) rather than dropping the sweep entirely.
 *
 * CURSOR SAFETY (W2-R6-F3): the persisted `__name__` cursor may only move past
 * rows this tick actually ACCEPTED. It used to advance to the last row of the
 * page even when every row was dropped by the claim cap, so a tail of
 * timestamp-less rows behind a full cap was skipped forever ("collected but
 * dropped"). The page now STOPS at the first cap-dropped row and the cursor is
 * left on the last accepted id, so the dropped tail is re-read next tick.
 * `overflowed` reports that deferral honestly instead of silently losing rows.
 */
async function scanPendingRetryDocsWithoutCreatedAt(
  pastDeadline: () => boolean,
  seen: Set<string>,
  collect: (doc: any) => "collected" | "dropped" | "skipped",
  field: PosStatusField = "petpoojaStatus"
): Promise<{ collected: number; withTimestamp: number; overflowed: number }> {
  let collected = 0;
  let withTimestamp = 0;
  let overflowed = 0;
  if (pastDeadline()) return { collected, withTimestamp, overflowed };
  const cursorId = await readRetrySweepCursor(field);
  // W16-R6-F2: `petpoojaStatus` is the canonical spelling and
  // `petpoojaSyncStatus` its mirror, but legacy/partial rows may carry only
  // ONE of them. This sweep is the only lane that can reach rows the ordered
  // scan cannot return, so it walks BOTH spellings (one bounded page each,
  // separate cursors) and the shared `seen` set merges them by doc id.
  let query: any = db
    .collection("orders")
    .where(field, "==", "pending_retry");
  if (typeof query?.orderBy === "function") {
    query = query.orderBy("__name__", "asc");
  }
  const canPage =
    typeof query?.orderBy === "function" && typeof query?.startAfter === "function";
  if (canPage && cursorId) query = query.startAfter(cursorId);
  if (typeof query?.limit === "function") query = query.limit(MISSING_CREATED_AT_SCAN_LIMIT);
  const snap = await query.get();
  const pageDocs = (snap?.docs || []) as any[];
  if (pageDocs.length === 0) {
    if (canPage && cursorId) await writeRetrySweepCursor(field, "");
    return { collected, withTimestamp, overflowed };
  }
  // Last row the cursor may safely move PAST: everything up to and including it
  // was classified by this tick. A cap-dropped row must stay behind the cursor.
  let lastAcceptedId = cursorId;
  let stoppedAtCap = false;
  let pageFullyConsumed = true;
  for (const doc of pageDocs) {
    if (seen.has(doc?.id)) {
      if (typeof doc?.id === "string" && doc.id) lastAcceptedId = doc.id;
      continue;
    }
    const data = (typeof doc.data === "function" ? doc.data() : undefined) || {};
    // A timestamped row is the ordered scan's job for the CANONICAL field.
    // The mirror field has no ordered scan (no composite index), so its
    // timestamped rows are collected here instead of being walked past.
    if (
      field === "petpoojaStatus" &&
      data.createdAt !== null &&
      data.createdAt !== undefined
    ) {
      withTimestamp++;
      if (typeof doc?.id === "string" && doc.id) lastAcceptedId = doc.id;
      continue;
    }
    const outcome = collect(doc);
    if (outcome === "dropped") {
      // The claim/park caps are full: STOP here and leave the cursor BEFORE this
      // row. Advancing past it would skip it every tick while the cap refills.
      stoppedAtCap = true;
      pageFullyConsumed = false;
      overflowed++;
      break;
    }
    if (outcome === "collected") collected++;
    if (typeof doc?.id === "string" && doc.id) lastAcceptedId = doc.id;
  }
  if (canPage) {
    // Reset the cursor only after a COMPLETE page was consumed (the whole lane
    // was walked); otherwise resume after the last classified row.
    const nextCursor =
      pageFullyConsumed && pageDocs.length < MISSING_CREATED_AT_SCAN_LIMIT
        ? ""
        : lastAcceptedId;
    await writeRetrySweepCursor(field, nextCursor);
  }
  if (stoppedAtCap) {
    logger.info(
      `[Petpooja Retry Worker] missing-createdAt sweep stopped at the tick claim cap — the remaining row(s) stay behind the cursor for the next tick`
    );
  }
  return { collected, withTimestamp, overflowed };
}

/**
 * Hourly Cron job to sync menus from Petpooja for all active branches in parallel chunks.
 * Paginated (B4-S1, H10/M30): the old unbounded `branches` scan loaded every
 * outlet into memory each tick. Pages of 100 via startAfter when the
 * datastore supports it, else one bounded page of 100. Empty ticks return
 * immediately without fanning out any sync work (M31).
 */
export async function syncAllBranchesPetpoojaMenu(): Promise<{
  syncedBranches: number;
}> {
  // DISABLED BRIDGE: PETPOOJA_ENABLED=false must cost nothing — no branch scan,
  // no per-branch fan-out, no Menu API pull. Reported as zero synced branches
  // (never as a healthy sweep), and no run is recorded.
  if (!isPetpoojaEnabled()) {
    logger.info(
      "[Petpooja Menu Scheduler] PETPOOJA_ENABLED=false — bridge disabled, skipping the menu sweep"
    );
    return { syncedBranches: 0 };
  }

  // PUSH-ONLY PRODUCTION MENU MODEL: Petpooja's production menu is inbound-push
  // (menu webhook) / portal-triggered — integrators cannot fetch menus unless
  // triggered from Petpooja's admin portal, so even a configured PETPOOJA_MENU_URL
  // is not pulled hourly unless explicitly opted in via PETPOOJA_MENU_PULL_ENABLED.
  // Manual staff-triggered pulls (syncPetpoojaMenu) are unaffected.
  const pullEnabled =
    String(process.env.PETPOOJA_MENU_PULL_ENABLED ?? "")
      .trim()
      .toLowerCase() === "true";
  if (!pullEnabled) {
    logger.info(
      "[Petpooja Menu Scheduler] Hourly outbound menu pull is disabled (Petpooja production menu is inbound-push / portal-triggered; set PETPOOJA_MENU_PULL_ENABLED=true to opt in) — skipping menu sweep"
    );
    return { syncedBranches: 0 };
  }

  // Opted-in pull still requires a configured PETPOOJA_MENU_URL.
  const menuUrl = String((config as any).petpooja?.menuUrl || "").trim();
  if (!menuUrl) {
    logger.info(
      "[Petpooja Menu Scheduler] PETPOOJA_MENU_URL is unset — skipping hourly outbound menu pull because Petpooja's production menu model is inbound push (menu webhook) / portal-triggered"
    );
    return { syncedBranches: 0 };
  }

  const PAGE_SIZE = 100;
  const branchDocs: any[] = [];
  const baseQuery = db.collection("branches").where("active", "==", true) as any;

  if (typeof baseQuery.orderBy === "function") {
    let lastDoc: any = null;
    for (;;) {
      let pageQuery = baseQuery.orderBy("__name__").limit(PAGE_SIZE);
      if (lastDoc && typeof pageQuery.startAfter === "function") {
        pageQuery = pageQuery.startAfter(lastDoc);
      }
      const snap = await pageQuery.get();
      const docs = snap.docs || [];
      branchDocs.push(...docs);
      if (docs.length < PAGE_SIZE) break;
      lastDoc = docs[docs.length - 1];
      if (!lastDoc || typeof pageQuery.startAfter !== "function") break;
    }
  } else {
    const snap = await baseQuery.limit(PAGE_SIZE).get();
    branchDocs.push(...(snap.docs || []));
  }

  // Skip empty ticks: no active branches → no sync fan-out, no writes.
  if (branchDocs.length === 0) {
    return { syncedBranches: 0 };
  }

  let syncedBranches = 0;
  // Unlinked outlets are CONFIGURATION, not a sync failure: collect them and
  // report ONE warning for the run instead of an error per branch per hour.
  const unlinkedBranches: string[] = [];

  const CHUNK_SIZE = 4;

  for (let i = 0; i < branchDocs.length; i += CHUNK_SIZE) {
    const chunk = branchDocs.slice(i, i + CHUNK_SIZE);
    const results = await Promise.allSettled(
      chunk.map((doc: any) => syncPetpoojaMenu(doc.id))
    );

    for (let j = 0; j < results.length; j++) {
      const res = results[j];
      const doc = chunk[j];
      if (res.status === "fulfilled") {
        syncedBranches++;
      } else if ((res.reason as any)?.unlinkedOutlet === true) {
        unlinkedBranches.push(doc.id);
      } else {
        logger.error(`[Petpooja Menu Scheduler] Failed for branch ${doc.id}:`, res.reason);
      }
    }
  }

  if (unlinkedBranches.length > 0) {
    logger.warn(
      `[Petpooja Menu Scheduler] ${unlinkedBranches.length} active branch(es) have no linked Petpooja outlet — skipped this run: ${unlinkedBranches.join(
        ", "
      )}`
    );
  }

  return { syncedBranches };
}

/**
 * Worker to retry failed Petpooja KOT order pushes with exponential backoff.
 *
 * The 5-minute schedule is only the POLL cadence: an order is re-POSTed only
 * once its persisted `petpoojaNextRetryAtMs` has arrived, so successive
 * attempts are 5m / 10m / 20m / 40m apart (see `retryBackoff.ts`). Rows that
 * are not due yet are skipped before any claim transaction, so they hold no
 * lease and cost no provider call.
 */
export async function retryPendingPetpoojaOrdersWorker(opts?: {
  tickBudgetMs?: number;
  now?: () => number;
}): Promise<{
  retriedCount: number;
  failedCount: number;
  rereadFailedCount?: number;
}> {
  let retriedCount = 0;
  let failedCount = 0;
  let rereadFailedCount = 0;
  const CLAIM_TTL_MS = 10 * 60 * 1000;
  const nowFn = opts?.now ?? (() => Date.now());
  const tickDeadlineMs =
    nowFn() + (opts?.tickBudgetMs ?? PETPOOJA_RETRY_TICK_BUDGET_MS);
  const pastDeadline = () => nowFn() > tickDeadlineMs;

  // DISABLED BRIDGE: PETPOOJA_ENABLED=false must not touch the queue at all.
  // Returning before the crash scan / pending_retry scan is what guarantees no
  // scan, no claim lease, no retry-count burn and no dead-letter alert — and it
  // is why queued orders are still retried unchanged once the flag goes back to
  // enabled. They are deliberately NOT relabelled: `pending_retry` is the lane
  // both this worker and the pending-alert lane already understand.
  if (!isPetpoojaEnabled()) {
    logger.info(
      "[Petpooja Retry Worker] PETPOOJA_ENABLED=false — bridge disabled, skipping the retry tick"
    );
    return { retriedCount, failedCount };
  }

  // 1. Crash visibility scan (Finding 6): detect stale 'processing' orders where
  // a pusher may have crashed mid-flight or timed out during vendor POST.
  //
  // MASS-PARKING FIX: this worker claims up to 100 rows into `processing`
  // BEFORE pushing them in chunks, so a crash/kill/deadline mid-tick leaves
  // most claimed rows NEVER SENT (no `petpoojaPushClaimedAt` — the dedicated
  // send lease is only taken inside pushOrderToPetpooja, immediately before
  // the POST). Parking those rows `reconciliation_required` would strand a
  // whole batch of cookable orders behind manual reconciliation. The crash
  // lane therefore keys on the SEND claim, with push-claim classify parity
  // (via the shared lease parser in retryBackoff.ts):
  //   - push claim absent ("none")  → provably never sent: RETURN the row to
  //     `pending_retry` (scheduler claim cleared, no retry budget burned, no
  //     failure flag) so a later tick sends it for real;
  //   - push claim live ("busy")    → a sender owns it: leave untouched;
  //   - push claim expired/unreadable ("unresolved") → the POS may already
  //     hold the ticket: PARK for manual reconciliation, NO new POST.
  // Terminal rows follow the same classify split (retire when never sent,
  // park when a send is unresolved) exactly like the claim/dead-letter lanes.
  try {
    // W22-R6-02: ONE bounded mirror page of the same lane. `petpoojaStatus`
    // is canonical, but legacy/partial rows carry only `petpoojaSyncStatus`:
    // a mirror-only `processing` row is returned by NEITHER this crash scan
    // nor the pending_retry scan, so it stays stuck forever (the alert lane
    // pages it, but no lane self-heals it). Equality-only, no ordered field,
    // so it needs no new composite index. The shared `seen` set merges rows
    // carrying both spellings by doc id, so each row is handled exactly once.
    const processingDocs: any[] = [];
    const seenProcessingDocIds = new Set<string>();
    const addProcessingDocs = (docs: any[] | undefined) => {
      for (const doc of docs || []) {
        const id = typeof doc?.id === "string" ? doc.id : "";
        if (id) {
          if (seenProcessingDocIds.has(id)) continue;
          seenProcessingDocIds.add(id);
        }
        processingDocs.push(doc);
      }
    };

    const processingSnap = await db
      .collection("orders")
      .where("petpoojaStatus", "==", "processing")
      .limit(50)
      .get();
    addProcessingDocs(processingSnap.docs);

    // Isolated like the pending_retry mirror sweep: a fault in the mirror
    // spelling must not stop the canonical crash lane.
    try {
      const mirrorProcessingSnap = await db
        .collection("orders")
        .where("petpoojaSyncStatus", "==", "processing")
        .limit(50)
        .get();
      addProcessingDocs(mirrorProcessingSnap.docs);
    } catch (mirrorScanErr: any) {
      logger.warn(
        "[Petpooja Retry Worker] mirror processing scan failed (canonical crash lane continues):",
        mirrorScanErr?.message || mirrorScanErr
      );
      if (isPermanentScanError(mirrorScanErr)) {
        await captureScanFaultSnapshot("crash", mirrorScanErr);
      }
    }

    for (const procDoc of processingDocs) {
      if (pastDeadline()) {
        logger.warn(
          "[Petpooja Retry Worker] tick deadline reached during crash scan — stopping gracefully; remaining stale rows are handled next tick"
        );
        break;
      }
      const data = procDoc.data() || {};
      const claimedAt = leaseTimestampMs(data.petpoojaClaimedAt);
      const isStale = !claimedAt || leaseAgeMs(data.petpoojaClaimedAt, nowFn()) >= CLAIM_TTL_MS;
      if (!isStale) {
        // Active in-flight push or live competitor — do not touch
        continue;
      }

      // Fresh transaction recheck before parking/returning any row.
      let parkResult:
        | "parked"
        | "returned"
        | "retired"
        | "repaired"
        | "skipped" = "skipped";
      if (db && typeof (db as any).runTransaction === "function") {
        try {
          parkResult = await (db as any).runTransaction(async (tx: any) => {
            const fresh = await tx.get(procDoc.ref);
            const freshData = (fresh.exists ? fresh.data() : undefined) as any;
            if (!freshData) return "skipped";

            // W2-R6-F1 — SELF-HEALING ACCEPTANCE REPAIR. An acceptance marker
            // with a non-acceptance status means the POS already holds this KOT
            // but the row never recorded it (a crashed ack write, a non-atomic
            // queue stamp). This used to be `skipped` because
            // `hasRecordedPosAcceptance` was true, which left the row in
            // `processing` FOREVER: no retry lane takes `processing` and this
            // lane refused it. Record the canonical acceptance status and
            // release the claims instead — no POST, no alert, no retry burn.
            const acceptanceRepair = strandedAcceptanceRepairPatch(freshData);
            if (acceptanceRepair) {
              tx.set(procDoc.ref, acceptanceRepair, { merge: true });
              return "repaired";
            }

            // If an accepted racer won, never overwrite success!
            if (hasRecordedPosAcceptance(freshData) || freshData.petpoojaStatus === "synced") {
              return "skipped";
            }

            // If the status has moved away from processing. W22-R6-02: judged
            // with the effective spelling (non-empty canonical wins; the mirror
            // decides only when the canonical field is empty), matching the
            // claim/dead-letter/retirement lanes.
            if (!isProcessingEffective(freshData)) {
              return "skipped";
            }

            // Check if a competitor renewed either lease (shared parser:
            // handles {seconds} shapes and caps future-skewed readings).
            const now = nowFn();
            if (
              (freshData.petpoojaClaimedAt &&
                isLeaseFresh(freshData.petpoojaClaimedAt, now, CLAIM_TTL_MS)) ||
              (freshData.petpoojaPushClaimedAt &&
                isLeaseFresh(freshData.petpoojaPushClaimedAt, now, PETPOOJA_PUSH_CLAIM_TTL_MS))
            ) {
              return "skipped";
            }

            // Classify the SEND claim exactly like the claim/dead-letter lanes.
            const decision = classifyPetpoojaPushClaim(
              freshData,
              now,
              PETPOOJA_PUSH_CLAIM_TTL_MS
            );
            if (decision === "busy") return "skipped";
            if (decision === "unresolved") {
              // A send may already be at the POS: park, NO new provider POST.
              tx.set(procDoc.ref, unresolvedPriorSendParkPatch(), { merge: true });
              return "parked";
            }
            // decision === "none": no send claim was ever taken, so nothing
            // was POSTed for this row — it cannot be ambiguous.
            if (isCancelledOrTerminal(freshData)) {
              tx.set(procDoc.ref, terminalOrderRetirementPatch(), { merge: true });
              return "retired";
            }
            // Never-sent stale row (e.g. claimed by a crashed scheduler tick
            // before its chunk ran): hand it back to the retry lane WITHOUT
            // burning retry budget — this tick never attempted it.
            tx.set(
              procDoc.ref,
              {
                petpoojaStatus: "pending_retry",
                petpoojaSyncStatus: "pending_retry",
                petpoojaClaimedAt: null,
                petpoojaPushClaimedAt: null,
                petpoojaNextRetryAtMs: null,
                lastPetpoojaError:
                  "Scheduler claim expired before any Petpooja send claim — returned to pending_retry without burning retry budget",
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return "returned";
          });
        } catch (txErr: any) {
          logger.warn(
            `[Petpooja Retry Worker] Transaction recheck failed for stale processing order ${procDoc.id}:`,
            txErr?.message || txErr
          );
        }
      } else {
        // Astra F2 (round 7): NO TRANSACTION CAPABILITY MEANS NO QUARANTINE.
        //
        // This branch used to read the row and then write a `reconciliation_required`
        // park with a PLAIN `set`. Nothing made that write conditional on the state
        // it had read still being current, so a sender's late ACK committing in
        // between was written over: the park's merge kept the acceptance ID fields
        // but replaced the acceptance STATE (`synced`/`accepted_unconfirmed`) and
        // cleared the claims, telling operators an already-recorded send was
        // unresolved.
        //
        // A missing `runTransaction` cannot justify a read-then-write quarantine.
        // Fail closed instead: no read, no write, no alert, no provider POST, and
        // no `failedCount` increment (that counter is driven by `parkResult`, which
        // stays "skipped"). The row is left for the transactional lane or an
        // operator — the same fail-closed rule the dead-letter pass already uses
        // when it has no atomic recheck.
        logger.warn(
          `[Petpooja Retry Worker] no transaction support — cannot atomically quarantine stale processing order ${procDoc.id}; leaving it untouched`
        );
      }

      if (parkResult === "parked") {
        failedCount++;
        try {
          const { captureErrorSnapshot } = await import("../../core/errors");
          await captureErrorSnapshot({
            source: "petpooja",
            severity: "high",
            message: `Stale processing claim detected for order ${procDoc.id} — ambiguous POST outcome parked for manual reconciliation without re-push`,
            orderId: procDoc.id,
          });
        } catch (alertErr: any) {
          // The park and the failedCount above already landed: a failed alert
          // write is reported, never silently dropped, and never undoes them.
          logger.warn(
            "[Petpooja Retry Worker] park alert failed (non-blocking):",
            alertErr?.message || alertErr
          );
        }
      } else if (parkResult === "returned") {
        logger.info(
          `[Petpooja Retry Worker] order ${procDoc.id} had a stale scheduler claim but no send claim — returned to pending_retry (never sent, no budget burned)`
        );
      } else if (parkResult === "retired") {
        logger.info(
          `[Petpooja Retry Worker] order ${procDoc.id} was stale-processing, terminal and never sent — retired as not_applicable`
        );
      } else if (parkResult === "repaired") {
        logger.info(
          `[Petpooja Retry Worker] order ${procDoc.id} was stale-processing but already accepted by the POS — recorded the canonical acceptance status and released the claims (no POST)`
        );
      }
    }
  } catch (procScanErr: any) {
    logger.warn("[Petpooja Retry Worker] stale processing scan failed:", procScanErr?.message || procScanErr);
    if (isPermanentScanError(procScanErr)) {
      await captureScanFaultSnapshot("crash", procScanErr);
    }
  }

  // 2. Scan pending_retry orders.
  //
  // BACKOFF: an order carries `petpoojaNextRetryAtMs` (see retryBackoff.ts) and
  // is only attempted once that time has arrived. The 5-minute schedule below
  // is the POLL cadence, not the retry cadence.
  //
  // The not-yet-due rows must not consume the window: an oldest-first
  // limit(100) would fill up with rows waiting out their backoff during an
  // outage (they are the OLDEST by definition) and a due order behind them was
  // never even read. So the scan PAGES oldest-first, in memory, and stops only
  // when it has a full set of workable candidates or has exhausted a bounded
  // number of pages. Each tick makes progress: a due row is either pushed
  // (leaves the lane) or rescheduled into the future, so the next tick's first
  // page has moved on.
  //
  // What this query CANNOT see: a row without `createdAt` (Firestore omits
  // docs lacking the ordered field). Those are collected by the dedicated
  // missing-timestamp sweep after this loop — never assumed to be "inside the
  // first pages".
  //
  // Requires the (petpoojaStatus, createdAt) composite in
  // firestore.indexes.json.
  const SCAN_PAGE_SIZE = 100;
  /**
   * Due rows claimed (and pushed) per tick — the old `limit(100)` cap, so a
   * tick can never fan out more provider POSTs than before. The scan may read
   * further pages to FIND them; it pushes no more than this.
   */
  const PETPOOJA_SCAN_CLAIM_LIMIT = 100;
  /** Bounded pagination: at most 5 pages (500 rows) of reads per tick. */
  const MAX_SCAN_PAGES = 5;
  /**
   * Dead-lettering costs a transaction + a branch alert per row, so it is
   * capped at what the old single-window scan could produce (100). Rows over
   * the cap stay in the retry lane and are drained by the next tick — each
   * one that IS processed leaves the lane, so progress is guaranteed.
   */
  const DEAD_LETTER_BATCH_LIMIT = 100;

  const retryableDocs: any[] = [];
  const exhaustedDocs: any[] = [];
  /** Astra F3: pending_retry rows whose order is already terminal. */
  const terminalRetireDocs: any[] = [];
  /** Docs already collected this tick (ordered scan + missing-timestamp sweep). */
  const seenScanDocIds = new Set<string>();

  /**
   * Classify ONE scanned `pending_retry` doc into this tick's lanes. Shared by
   * the createdAt-ordered scan and the missing-`createdAt` sweep below so the
   * two paths can never disagree about due/budget/terminal handling.
   *
   * Returns whether the doc was HANDLED this tick ("collected"), skipped for a
   * reason that owns no budget ("skipped"), or rejected because the relevant
   * per-tick cap is FULL ("dropped"). The sweep uses the difference: a dropped
   * row must stay behind its persisted cursor (W2-R6-F3), while a skipped row
   * (not due, already covered, budget-exhausted elsewhere) may be walked past.
   */
  const collectPendingRetryCandidate = (
    doc: any
  ): "collected" | "dropped" | "skipped" => {
    if (!doc || seenScanDocIds.has(doc.id)) return "skipped";
    seenScanDocIds.add(doc.id);
    const data = (typeof doc.data === "function" ? doc.data() : undefined) || {};
    // Astra F3: a terminal row must be retired regardless of its retry
    // budget or schedule — a closed order is never sent and never
    // dead-lettered, so it is collected BEFORE the due/budget filters.
    // A recorded acceptance is left alone. A prior SEND claim is NOT skipped
    // here: its outcome may be unknown, so it must reach the atomic F2
    // quarantine rather than being silently drained or stranded.
    if (isCancelledOrTerminal(data)) {
      if (!hasRecordedPosAcceptance(data)) {
        if (terminalRetireDocs.length >= DEAD_LETTER_BATCH_LIMIT) return "dropped";
        terminalRetireDocs.push(doc);
      }
      return "collected";
    }
    const retryCount = Number(data.petpoojaRetryCount || 0);
    if (retryCount > PETPOOJA_MAX_RETRY_ATTEMPTS) {
      // Spent budget: dead-lettered regardless of its timestamp — that
      // pass never POSTs, it only flips the row and alerts the branch.
      if (exhaustedDocs.length >= DEAD_LETTER_BATCH_LIMIT) return "dropped";
      exhaustedDocs.push(doc);
      return "collected";
    }
    // Not due yet: skipped here, BEFORE any claim, so it holds no lease
    // and costs no provider call.
    if (!isPetpoojaRetryDue(data, nowFn())) return "skipped";
    if (retryableDocs.length >= PETPOOJA_SCAN_CLAIM_LIMIT) return "dropped";
    retryableDocs.push(doc);
    return "collected";
  };

  // MISSING-TIMESTAMP SWEEP — runs BEFORE the createdAt-ordered scan.
  //
  // Firestore OMITS documents that do not carry the ordered field, so
  // `where(petpoojaStatus == "pending_retry").orderBy("createdAt")` can never
  // return a legacy/hand-written row with no `createdAt` — the old comment
  // claimed those rows "are always inside the first pages", which was simply
  // false: they were invisible to this worker forever. One bounded page per
  // tick, walked with a persisted `__name__` cursor, visits every row in the
  // lane over successive ticks and collects the timestamp-less ones into the
  // SAME due/budget/terminal lanes as the ordered scan.
  //
  // WHY FIRST (W2-R6-F3): the ordered scan fills the shared claim cap with
  // timestamped rows, so a sweep that ran second was left with no budget, its
  // cursor advanced past the very rows it could not collect, and a tail of
  // timestamp-less rows was skipped forever. Giving the sweep first claim on the
  // cap guarantees it progresses every tick; the ordered scan picks up whatever
  // budget remains and, because its rows leave the lane when pushed, it makes
  // progress on the next tick too.
  /**
   * A permanent scan fault already paged this tick (the sweep and the ordered
   * scan read the same lane, so they must not raise two snapshots for it).
   */
  let permanentScanFaultReported = false;
  try {
    const sweep = await scanPendingRetryDocsWithoutCreatedAt(
      pastDeadline,
      seenScanDocIds,
      collectPendingRetryCandidate
    );
    if (sweep.collected > 0) {
      logger.info(
        `[Petpooja Retry Worker] missing-createdAt sweep collected ${sweep.collected} row(s) the ordered scan cannot return (${sweep.withTimestamp} timestamped row(s) skipped as the ordered scan's work)`
      );
    }
  } catch (sweepErr: any) {
    logger.warn(
      "[Petpooja Retry Worker] missing-createdAt sweep failed (ordered scan continues):",
      sweepErr?.message || sweepErr
    );
    if (isPermanentScanError(sweepErr)) {
      // ONE deduped snapshot per LANE and faulty tick: the sweep and the
      // createdAt-ordered scan read the same `pending_retry` lane, so they share
      // the ordered lane's snapshot id and the ordered catch below does not
      // raise a second page for the same fault.
      permanentScanFaultReported = true;
      await captureScanFaultSnapshot("pending_retry", sweepErr);
    }
  }

  // W16-R6-F2: ONE bounded mirror page, `where(petpoojaSyncStatus ==
  // "pending_retry")` with no ordered field, so it needs no composite index.
  // `petpoojaStatus` is canonical but legacy/partial rows carry only the
  // mirror; the shared `seen` set merges them by doc id, so a row carrying both
  // spellings is classified exactly once. Isolated like the canonical sweep:
  // a fault in one spelling must not stop the other (or the ordered scan).
  try {
    const mirrorSweep = await scanPendingRetryDocsWithoutCreatedAt(
      pastDeadline,
      seenScanDocIds,
      collectPendingRetryCandidate,
      "petpoojaSyncStatus"
    );
    if (mirrorSweep.collected > 0) {
      logger.info(
        `[Petpooja Retry Worker] mirror-status sweep collected ${mirrorSweep.collected} row(s) through the petpoojaSyncStatus spelling (mirror-only rows, or timestamped rows the canonical ordered scan cannot return)`
      );
    }
  } catch (mirrorErr: any) {
    logger.warn(
      "[Petpooja Retry Worker] mirror-status sweep failed (canonical scans continue):",
      mirrorErr?.message || mirrorErr
    );
    if (isPermanentScanError(mirrorErr) && !permanentScanFaultReported) {
      permanentScanFaultReported = true;
      await captureScanFaultSnapshot("pending_retry", mirrorErr);
    }
  }

  try {
    let cursor: any = null;
    for (let page = 0; page < MAX_SCAN_PAGES; page++) {
      if (pastDeadline()) {
        logger.warn(
          "[Petpooja Retry Worker] tick deadline reached during pending_retry scan — stopping gracefully with the candidates collected so far"
        );
        break;
      }
      let query: any = db
        .collection("orders")
        .where("petpoojaStatus", "==", "pending_retry")
        .orderBy("createdAt", "asc")
        .limit(SCAN_PAGE_SIZE);
      if (cursor && typeof query.startAfter === "function") {
        query = query.startAfter(cursor);
      }
      const snap = await query.get();
      const docs = snap.docs || [];
      if (docs.length === 0) break;

      for (const doc of docs) {
        collectPendingRetryCandidate(doc);
      }

      // Enough due work for this tick, or this was the last page.
      if (retryableDocs.length >= PETPOOJA_SCAN_CLAIM_LIMIT) break;
      if (docs.length < SCAN_PAGE_SIZE) break;
      cursor = docs[docs.length - 1];
      if (!cursor || typeof cursor !== "object") break;
    }
  } catch (scanErr: any) {
    logger.warn(
      "[Petpooja Retry Worker] pending_retry scan failed, skipping tick:",
      scanErr?.message || scanErr
    );
    // A permanent fault (missing index / permission) will fail identically
    // every tick: raise ONE deduped snapshot instead of a warn line nobody
    // reads. Transient faults stay log-only and simply skip this tick. A fault
    // the sweep already reported this tick is not paged twice.
    if (isPermanentScanError(scanErr) && !permanentScanFaultReported) {
      await captureScanFaultSnapshot("pending_retry", scanErr);
    }
    return { retriedCount, failedCount };
  }

  // Skip empty ticks: nothing pending → no claim transaction, no writes.
  if (retryableDocs.length === 0 && exhaustedDocs.length === 0 && terminalRetireDocs.length === 0) {
    return { retriedCount, failedCount };
  }

  // Claim-then-work: overlapping 5-min scheduler instances used to push the
  // same KOT twice (no lease, just a shared pending_retry flag). Claims flip
  // to `processing` inside one transaction; stale claims (>10 min, crashed
  // worker) are take-over-able. pushOrderToPetpooja releases the claim by
  // writing synced/pending_retry itself.
  const pendingDocs = retryableDocs;
  /** Docs THIS tick claimed, with the claim timestamp we wrote (ownership proof for release-on-false). */
  const claimedEntries: Array<{ doc: any; claimedAt: number }> = [];
  /** Astra F3 retirements committed in the claim transaction (no POST). */
  const retiredDocs: any[] = [];
  /** W2-R6-F1 acceptances repaired in the claim transaction (no POST). */
  const repairedAcceptanceDocs: any[] = [];
  if (pendingDocs.length > 0 && db && typeof (db as any).runTransaction === "function") {
    try {
      const claimed: any[] = await (db as any).runTransaction(async (tx: any) => {
        // Phase 1 (Finding 4): Read ALL candidate snapshots before ANY writes.
        // Real Firestore strictly rejects tx.get() calls after tx.set() / tx.update().
        // ONE batched getAll instead of up to 100 sequential round trips: the
        // result is index-aligned with the refs, so the zip below is positional.
        // `getAllInTx` degrades to per-document reads when the transaction has no
        // getAll (the unit-test shims), keeping this callable everywhere.
        const freshSnaps = await getAllInTx(
          tx,
          pendingDocs.map((doc: any) => doc.ref)
        );
        const readEntries: Array<{ doc: any; freshSnap: any }> = pendingDocs.map(
          (doc: any, index: number) => ({ doc, freshSnap: freshSnaps[index] })
        );

        // Phase 2: Evaluate snapshots and execute claim writes.
        const won: Array<{ doc: any; claimedAt: number }> = [];
        const now = nowFn();
        for (const { doc, freshSnap } of readEntries) {
          const data = (freshSnap.exists ? freshSnap.data() : undefined) as any;
          if (!data) continue;
          // W16-R6-F2: `petpoojaStatus` is canonical and `petpoojaSyncStatus`
          // its mirror; legacy/partial rows may carry only the mirror. The
          // shared resolver applies the one effective-status rule: a
          // NON-EMPTY canonical status always decides (a settled spelling is
          // never re-claimed from a stale mirror) and the mirror is read only
          // when the canonical field is absent.
          const { pendingViaMirrorOnly, stillQueued } = resolvePendingRetrySpelling(data);
          if (!stillQueued) continue;

          // W2-R6-F1 — SELF-HEALING ACCEPTANCE DEDUPE. An acceptance marker on a
          // row still in `pending_retry` is proof the POS already holds the KOT
          // (the push pre-read would answer "already pushed"). Claiming it into
          // `processing` is exactly how such a row used to be stranded: the push
          // returned true without a status write, the retry lane only takes
          // `pending_retry`, and the crash lane skipped the accepted row. Record
          // the canonical acceptance status and release the stale claims HERE,
          // atomically, and never claim/POST it.
          const acceptanceRepair = strandedAcceptanceRepairPatch(data);
          if (acceptanceRepair) {
            tx.set(doc.ref, acceptanceRepair, { merge: true });
            repairedAcceptanceDocs.push(doc);
            continue;
          }

          // Astra F3: a cancellation can land between the scan and this fresh
          // read. Recorded acceptance wins. Otherwise a prior SEND claim decides:
          // a live lease means a sender owns it (leave it completely alone), an
          // expired/unreadable one means the POS may hold the ticket, so it is
          // quarantined here — atomically — instead of being skipped and left
          // stranded in pending_retry forever.
          if (isCancelledOrTerminal(data)) {
            if (hasRecordedPosAcceptance(data)) continue;
            const decision = classifyPetpoojaPushClaim(data, now, PETPOOJA_PUSH_CLAIM_TTL_MS);
            if (decision === "busy") continue;
            if (decision === "unresolved") {
              tx.set(doc.ref, unresolvedPriorSendParkPatch(), { merge: true });
              continue;
            }
            tx.set(doc.ref, terminalOrderRetirementPatch(), { merge: true });
            retiredDocs.push(doc);
            continue;
          }
          // Defense in depth (caller-less lane): re-verify kitchen admission
          // on the FRESH snapshot before claiming. Queued rows are admitted
          // at queue time (`queueOrderForPetpoojaRetry`), but a legacy or
          // hand-written `pending_retry` row must never be pushed by this
          // worker without server payment / staff-acceptance proof (legacy
          // captures pass via the queue predicate's carve-out). A refused row
          // is simply left queued — no claim, no POST, no budget burn.
          if (!isKitchenAdmittedForKotQueue(data)) continue;
          // Fresh claim owned elsewhere — skip. Stale (>TTL, crashed worker)
          // or never-claimed docs are take-over-able. Shared lease parser:
          // handles {seconds} shapes and caps future skew, where the old
          // numeric/toMillis read took serverTimestamp sentinels as 0
          // (instant false takeover → double KOT POST).
          if (
            data.petpoojaClaimedAt &&
            isLeaseFresh(data.petpoojaClaimedAt, now, CLAIM_TTL_MS)
          ) {
            continue;
          }

          // Also respect active in-flight pusher lease so we never race or clobber an active competitor
          if (
            data.petpoojaPushClaimedAt &&
            isLeaseFresh(data.petpoojaPushClaimedAt, now, PETPOOJA_PUSH_CLAIM_TTL_MS)
          ) {
            continue;
          }

          tx.set(
            doc.ref,
            {
              petpoojaStatus: "processing",
              // A mirror-only row is repaired to the canonical spelling by
              // this very claim; keep the mirror in step so the mirror sweep
              // does not re-collect the row while the claim is live.
              ...(pendingViaMirrorOnly ? { petpoojaSyncStatus: "processing" } : {}),
              petpoojaClaimedAt: now,
            },
            { merge: true }
          );
          won.push({ doc, claimedAt: now });
        }
        return won;
      });
      claimedEntries.push(...claimed);
      if (repairedAcceptanceDocs.length > 0) {
        logger.info(
          `[Petpooja Retry Worker] repaired ${repairedAcceptanceDocs.length} already-accepted order(s) stranded in pending_retry — canonical acceptance status recorded, no POST`
        );
      }
    } catch (err: any) {
      // A failed claim transaction pushes NOTHING this tick (the tx is
      // atomic, so no half-claims exist), but it must not abort the tick:
      // the terminal-retirement and dead-letter lanes below are independent
      // and still owe their rows progress.
      logger.warn(
        "[Petpooja Retry Worker] claim transaction failed — skipping pushes this tick, continuing with terminal/dead-letter lanes:",
        err?.message || err
      );
    }
  } else if (pendingDocs.length > 0) {
    // NO TRANSACTION CAPABILITY MEANS NO CLAIM AND NO PUSH (fail closed,
    // like the crash/dead-letter lanes): pushing unclaimed rows would race
    // overlapping ticks into duplicate KOTs with no lease to release. The
    // rows simply stay pending_retry for a transactional tick / an operator.
    logger.warn(
      "[Petpooja Retry Worker] no transaction support — refusing to push retry rows without an atomic claim; leaving them queued"
    );
  }

  // Astra F3: retire pending_retry rows whose order is already terminal. They
  // were excluded from the claim/push path at scan time; this commits the
  // retirement behind a FRESH transactional re-check (a racer may have accepted
  // the KOT meanwhile), and it never pages the branch — a closed order owes no
  // manual KOT entry.
  if (terminalRetireDocs.length > 0) {
    for (const doc of terminalRetireDocs) {
      if (pastDeadline()) {
        logger.warn(
          "[Petpooja Retry Worker] tick deadline reached during terminal retirement — remaining rows are handled next tick"
        );
        break;
      }
      if (db && typeof (db as any).runTransaction === "function") {
        try {
          const outcome = await (db as any).runTransaction(async (tx: any) => {
            const fresh = await tx.get(doc.ref);
            const freshData = (fresh.exists ? fresh.data() : undefined) as any;
            if (!freshData) return "skipped";
            // W17-R6-01: the retirement lane must judge "still queued" with
            // the SAME effective-status rule as the claim and dead-letter
            // lanes. This check used to read `petpoojaStatus` only, so a
            // mirror-only terminal row (legacy/partial: `petpoojaSyncStatus:
            // "pending_retry"`, canonical absent) was collected by the mirror
            // sweep every tick and then skipped here forever: it could never
            // retire, the terminal lane never pages, and its 100-row cap could
            // starve genuine retirements. A NON-EMPTY canonical status still
            // decides; the mirror is consulted only when it is absent.
            if (!resolvePendingRetrySpelling(freshData).stillQueued) return "skipped";
            // Recorded acceptance outranks retirement: preserve it exactly.
            if (hasRecordedPosAcceptance(freshData)) return "skipped";
            if (!isCancelledOrTerminal(freshData)) return "skipped";
            const decision = classifyPetpoojaPushClaim(
              freshData,
              nowFn(),
              PETPOOJA_PUSH_CLAIM_TTL_MS
            );
            // A live lease belongs to a sender: leave the row untouched.
            if (decision === "busy") return "skipped";
            // An unknown prior send may already be at the POS: quarantine
            // atomically rather than asserting nothing was ever sent.
            if (decision === "unresolved") {
              tx.set(doc.ref, unresolvedPriorSendParkPatch(), { merge: true });
              return "quarantined";
            }
            tx.set(doc.ref, terminalOrderRetirementPatch(), { merge: true });
            return "retired";
          });
          if (outcome === "retired") retiredDocs.push(doc);
        } catch (retireErr: any) {
          logger.warn(
            `[Petpooja Retry Worker] terminal retirement failed for order ${doc.id}:`,
            retireErr?.message || retireErr
          );
        }
      }
      // No transaction support: refuse to write without an atomic recheck.
      // The row simply stays pending_retry; it is never POSTed below.
    }
    if (retiredDocs.length > 0) {
      logger.info(
        `[Petpooja Retry Worker] retired ${retiredDocs.length} terminal order(s) as not_applicable without a POST`
      );
    }
  }

  // Bounded concurrency over CLAIMED docs only (see lease above): each push
  // is 1 read + 1 external POST + writes, so 20 serial pushes stall the 5-min
  // scheduler ~10-60s exactly when the POS is down and the queue is fullest.
  // One bad order still never aborts rest.
  const CHUNK_SIZE = 4;

  /**
   * Release THIS tick's scheduler claim when a push attempt ended without
   * orderPush writing its own terminal/retry state (a thrown push, or a
   * fulfilled-`false` that never reached a send claim). Guards, all checked
   * on a FRESH transactional read: still `processing`, still OUR claim
   * timestamp, no recorded acceptance, and no live/unknown send claim the
   * release would blindly retry over.
   *
   * ATTEMPT ACCOUNTING (two classes, and the difference is the whole point):
   *   - a GENUINE failure — the send claim exists/existed, or the throw is not
   *     one of our typed pre-POST refusals — is a spent attempt: the count is
   *     incremented and backoff is scheduled on the incremented count (as
   *     orderPush's own failure write does), so a pre-claim throw loop can
   *     never pin the delay at step one forever;
   *   - a PROVEN PRE-POST refusal (`isProvenPrePostRefusal`: failed claim
   *     transaction, disabled/unconfigured bridge, structural refusal) sent
   *     NOTHING. Burning the budget for it dead-lettered a paid order and paged
   *     the branch to "enter the KOT manually" when no KOT had ever been
   *     attempted. Those rows go back to `pending_retry` with the count
   *     UNTOUCHED and no schedule (due on the next tick) — the same "never
   *     sent, no budget burned" contract the crash lane uses. The POS-pending
   *     alert lane still watches `pending_retry`, so a bridge that stays down
   *     is visible to staff without a false "POS sync failed" page.
   * When orderPush DID write `pending_retry` itself the status check makes this
   * a no-op.
   */
  const releaseOwnedClaim = async (
    entry: { doc: any; claimedAt: number },
    requireNoPushClaim: boolean,
    pushError?: unknown
  ): Promise<void> => {
    try {
      if (!db || typeof (db as any).runTransaction !== "function") return;
      const prePostRefusal = isProvenPrePostRefusal(pushError);
      await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(entry.doc.ref);
        const data = (fresh.exists ? fresh.data() : undefined) as any;
        if (!data) return;
        if (hasRecordedPosAcceptance(data) || data.petpoojaStatus === "synced") return;
        if (data.petpoojaStatus !== "processing") return;
        // Still ours? A competitor takeover (newer claim) owns the row now.
        if (leaseTimestampMs(data.petpoojaClaimedAt) !== entry.claimedAt) return;
        const now = nowFn();
        if (
          data.petpoojaPushClaimedAt &&
          isLeaseFresh(data.petpoojaPushClaimedAt, now, PETPOOJA_PUSH_CLAIM_TTL_MS)
        ) {
          return;
        }
        if (
          requireNoPushClaim &&
          classifyPetpoojaPushClaim(data, now, PETPOOJA_PUSH_CLAIM_TTL_MS) !== "none"
        ) {
          // A send claim exists/existed: a fulfilled-false here did NOT
          // provably skip the POST, so releasing to pending_retry could
          // duplicate the KOT. Leave the row for the crash lane, which
          // parks unresolved send claims for reconciliation.
          return;
        }
        const currentRetryCount = Number(data.petpoojaRetryCount) || 0;
        const releasedRetryCount = prePostRefusal ? currentRetryCount : currentRetryCount + 1;
        tx.set(
          entry.doc.ref,
          {
            petpoojaStatus: "pending_retry",
            petpoojaSyncStatus: "pending_retry",
            petpoojaClaimedAt: null,
            petpoojaRetryCount: releasedRetryCount,
            petpoojaNextRetryAtMs: prePostRefusal
              ? null
              : petpoojaRetryScheduledAtMs(releasedRetryCount, now),
            ...(prePostRefusal
              ? {
                  lastPetpoojaError:
                    "Push refused before any Petpooja send (claim unavailable / bridge disabled / blocked configuration) — returned to pending_retry without burning retry budget",
                }
              : {}),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      });
    } catch (relErr: any) {
      logger.warn(
        `[Petpooja Retry Worker] Failed to release claim for order ${entry.doc.id}:`,
        relErr?.message || relErr
      );
    }
  };

  for (let i = 0; i < claimedEntries.length; i += CHUNK_SIZE) {
    if (pastDeadline()) {
      // Graceful stop: chunks not yet started stay `processing` with NO send
      // claim, so the crash lane returns them to pending_retry next tick
      // instead of parking a never-sent batch.
      logger.warn(
        "[Petpooja Retry Worker] tick deadline reached — stopping pushes gracefully; unpushed claimed rows carry no send claim and return via the crash lane next tick"
      );
      break;
    }
    const chunk = claimedEntries.slice(i, i + CHUNK_SIZE);
    const results = await Promise.allSettled(
      chunk.map((entry: any) => pushOrderToPetpooja(entry.doc.id))
    );
    for (let j = 0; j < results.length; j++) {
      const res = results[j];
      const entry = chunk[j];
      const doc = entry.doc;
      if (res.status === "fulfilled" && res.value) {
        retriedCount++;
      } else {
        let isBusyDeferred = false;
        let rereadFailed = false;
        if (res.status === "fulfilled" && !res.value) {
          if (wasPushDeferredBusy(doc.id)) {
            isBusyDeferred = true;
          } else {
            try {
              const freshSnap = await doc.ref.get();
              const freshData = freshSnap?.data() || {};
              if (
                freshData.petpoojaPushClaimedAt &&
                isLeaseFresh(freshData.petpoojaPushClaimedAt, nowFn(), PETPOOJA_PUSH_CLAIM_TTL_MS)
              ) {
                isBusyDeferred = true;
              }
            } catch (rereadErr: any) {
              rereadFailed = true;
              logger.error(
                `[Petpooja Retry Worker] Order ${doc.id} busy-deferral re-read failed (code ${rereadErr?.code ?? "unknown"}):`,
                rereadErr?.message || rereadErr
              );
            }
          }
        }
        if (isBusyDeferred) {
          logger.info(
            `[Petpooja Retry Worker] Order ${doc.id} push deferred due to in-flight push, skipping failedCount increment`
          );
        } else if (rereadFailed) {
          rereadFailedCount++;
        } else {
          failedCount++;
          if (res.status === "rejected") {
            logger.warn(
              `[Petpooja Retry Worker] Order ${doc.id} threw, continuing batch:`,
              res.reason?.message || res.reason
            );
            // Release our scheduler claim so the doc is not stranded in
            // "processing". A typed pre-POST refusal (claim tx failed, bridge
            // disabled, blocked configuration) proves nothing was sent, so it
            // does NOT spend the retry budget; any other throw still does.
            await releaseOwnedClaim(entry, false, res.reason);
          } else {
            // Fulfilled `false` that is neither busy-deferred nor a
            // re-read fault: orderPush normally writes pending_retry
            // itself (then releaseOwnedClaim's status check no-ops). If it
            // returned false WITHOUT writing and the row is still ours with
            // no send claim, release the claim here instead of stranding
            // the row in `processing` until the crash lane.
            await releaseOwnedClaim(entry, true);
          }
        }
      }
    }
  }

  // Dead-letter: an order whose `petpoojaRetryCount` exceeded
  // PETPOOJA_MAX_RETRY_ATTEMPTS would otherwise sit as pending_retry forever,
  // invisible. Flip it to failed with an audit snapshot. Folded into the same
  // scan above — no second collection pass.
  if (exhaustedDocs.length > 0) {
    try {
      const { captureErrorSnapshot } = await import("../../core/errors");
      for (const doc of exhaustedDocs) {
        if (pastDeadline()) {
          logger.warn(
            "[Petpooja Retry Worker] tick deadline reached during dead-letter pass — remaining rows stay pending_retry for the next tick"
          );
          break;
        }
        // K2 stress sweep: re-read INSIDE a transaction before the dead-letter
        // write. The scan snapshot is minutes old — a direct push or an
        // in-flight worker may have synced this order meanwhile, and a plain
        // `failed` merge over `synced` (plus its "enter manually" branch
        // alert) would mint a duplicate kitchen ticket.
        let deadLetterOutcome: "wrote" | "repaired" | "skipped" | "retired" | "quarantined" =
          "skipped";
        if (db && typeof (db as any).runTransaction === "function") {
          try {
            deadLetterOutcome = await (db as any).runTransaction(async (tx: any) => {
              const fresh = await tx.get(doc.ref);
              const freshData = (fresh.exists ? fresh.data() : undefined) as any;
              if (!freshData) return "skipped" as const;
              // W16-R6-F2: a legacy/partial row may spell the retry lane on
              // `petpoojaSyncStatus` alone. The shared resolver keeps this
              // lane on the same effective-status rule as the claim and
              // terminal-retirement lanes: a non-empty canonical status still
              // decides; the mirror is consulted only when it is absent.
              // A vanished doc must never be resurrected as `failed`, and a
              // row that left pending_retry (e.g. a live claim flipped it to
              // `processing` after the scan, before its push claim exists for
              // the push-claim classifier to see) must not be dead-lettered mid-attempt.
              if (!resolvePendingRetrySpelling(freshData).stillQueued) {
                return "skipped" as const;
              }
              // Recorded acceptance is a fact about the POS: preserve it exactly.
              if (hasRecordedPosAcceptance(freshData)) {
                // W16-R6-F3: an exhausted row whose POS acceptance was already
                // recorded but whose status stayed `pending_retry` belongs to NO
                // lane: the push dedupe answers "already pushed" without writing
                // the canonical state, and this pass used to answer a bare skip.
                // Repair it exactly like the claim/crash lanes
                // (strandedAcceptanceRepairPatch): record the canonical
                // acceptance status, release the stale claims, no POST, no
                // manual-entry alert. A deliberate park or settled row returns
                // null from the patch and is still skipped untouched.
                const acceptanceRepair = strandedAcceptanceRepairPatch(freshData);
                if (acceptanceRepair) {
                  tx.set(doc.ref, acceptanceRepair, { merge: true });
                  return "repaired" as const;
                }
                return "skipped" as const;
              }
              // Astra F2/F3: a prior SEND claim decides what may be written.
              // Live lease — a sender owns this attempt, so no mutation, no
              // count, no alert. Expired/unreadable — the POS may already hold
              // the ticket, so quarantine atomically; never claim it failed and
              // never ask a human to type a KOT that might already be printed.
              const decision = classifyPetpoojaPushClaim(freshData, nowFn(), PETPOOJA_PUSH_CLAIM_TTL_MS);
              if (decision === "busy") return "skipped" as const;
              if (decision === "unresolved") {
                tx.set(doc.ref, unresolvedPriorSendParkPatch(), { merge: true });
                return "quarantined" as const;
              }
              // Astra F3: the order closed between the scan and this recheck.
              // Retire it — never dead-letter, never page the branch, because a
              // closed order owes no manual KOT entry.
              if (isCancelledOrTerminal(freshData)) {
                tx.set(doc.ref, terminalOrderRetirementPatch(), { merge: true });
                return "retired" as const;
              }
              // An unadmitted row owes no manual-entry page: leave it queued
              // rather than dead-lettering a ticket that must never print.
              if (!isKitchenAdmittedForKotQueue(freshData)) {
                return "skipped" as const;
              }
              // The scan snapshot is stale: if the budget was replenished
              // (count back within the limit) the row is retryable again and
              // the retry lane — not the dead-letter pass — owns it now.
              if ((Number(freshData.petpoojaRetryCount) || 0) <= PETPOOJA_MAX_RETRY_ATTEMPTS) {
                return "skipped" as const;
              }
              // kotSyncFailed is the visible flag: partner KDS reads Firestore (not
              // the POS), so the kitchen still sees the order — what failed is the
              // POS/billing sync, and the branch must enter the KOT manually.
              tx.set(
                doc.ref,
                {
                  petpoojaStatus: "failed",
                  // Keep the badge-facing mirror in step: every other lane
                  // writes both fields together, so leaving
                  // `petpoojaSyncStatus` behind stranded the badge on
                  // 'pending_retry' after dead-lettering.
                  petpoojaSyncStatus: "failed",
                  kotSyncFailed: true,
                  // Dead-letter generation stamp + alert markers reset: the
                  // POS-pending alert lane keys its one branch alert + one
                  // escalation off these, and a stale marker from a previous
                  // generation must never suppress this generation's alert.
                  kotSyncFailedAt: FieldValue.serverTimestamp(),
                  kotDeadLetterAlertAt: null,
                  kotDeadLetterEscalatedAt: null,
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
              return "wrote" as const;
            });
          } catch (txErr: any) {
            logger.warn(
              "[Petpooja Retry Worker] dead-letter recheck failed:",
              txErr?.message || txErr
            );
            continue;
          }
        } else {
          // No transaction-capable db: FAIL CLOSED with NO mutation. A plain
          // `failed` merge could overwrite an acceptance or an unknown send
          // claim that only an atomic recheck can see, and a wrong "enter
          // manually" alert is worse than none. The row stays pending_retry for
          // the transactional lane / an operator; a static warning is recorded.
          logger.warn(
            `[Petpooja Retry Worker] no transaction support — refusing to dead-letter order ${doc.id} without an atomic recheck`
          );
          continue;
        }
        if (deadLetterOutcome === "repaired") {
          logger.info(
            `[Petpooja Retry Worker] order ${doc.id} was exhausted but already accepted by the POS — recorded the canonical acceptance status and released the claims (no POST, no manual-entry alert)`
          );
        }
        // A retired terminal row, a repaired acceptance and a skipped row owe no alert.
        if (deadLetterOutcome !== "wrote") continue;
        // A POS callback can still land in the gap between the dead-letter
        // transaction committing and the staff alert below, recording
        // acceptance on a row we just flipped to `failed`. Re-reading here —
        // and again immediately before the FCM dispatch — keeps that race
        // from paging the branch to hand-enter a KOT the POS already holds.
        // A failed re-read fails closed (no page), matching this file's
        // no-atomic-recheck rule above.
        const wasAcceptedAfterDeadLetter = async (): Promise<boolean> => {
          try {
            const freshSnap = await doc.ref.get();
            const freshData = freshSnap?.data() || {};
            return (
              hasRecordedPosAcceptance(freshData) ||
              freshData.petpoojaStatus === "synced" ||
              freshData.petpoojaSyncStatus === "synced" ||
              freshData.petpoojaStatus === "accepted_unconfirmed" ||
              freshData.petpoojaSyncStatus === "accepted_unconfirmed"
            );
          } catch (rereadErr: any) {
            logger.warn(
              `[Petpooja Retry Worker] dead-letter acceptance re-read failed for order ${doc.id} — suppressing manual-entry alert:`,
              rereadErr?.message || rereadErr
            );
            return true;
          }
        };
        if (await wasAcceptedAfterDeadLetter()) {
          logger.info(
            `[Petpooja Retry Worker] order ${doc.id} was accepted after the dead-letter transaction — suppressing the manual-entry alert`
          );
          continue;
        }
        await captureErrorSnapshot({
          source: "petpooja",
          severity: "high",
          message: `KOT push retries exhausted for order ${doc.id} — manual KOT entry required`,
          orderId: doc.id,
        });
        const branchId = doc.data()?.branchId;
        if (typeof branchId === "string" && branchId) {
          // Final re-check at the trigger itself: acceptance may have
          // landed while the error snapshot above was being captured.
          if (await wasAcceptedAfterDeadLetter()) {
            logger.info(
              `[Petpooja Retry Worker] order ${doc.id} was accepted before the branch alert — suppressing the manual-entry page`
            );
            continue;
          }
          // Bounded retry with exponential backoff (250ms, 500ms). Only an
          // explicit `false` (or a throw) counts as undelivered; on success
          // the durable `kotDeadLetterAlertAt` marker is written so the
          // POS-pending alert lane does not re-alert for this generation.
          // If every attempt fails the marker stays null and that lane
          // retries the branch alert on its next tick — the alert is never
          // silently lost with a single fire-and-forget dispatch.
          let alertDelivered = false;
          for (let attempt = 0; attempt < 3 && !alertDelivered; attempt++) {
            try {
              const res: any = await dispatchFCM({
                topic: `branch_${branchId}_orders`,
                title: "KOT sync failed - enter manually",
                body: `Order #${doc.id.substring(0, 6)} is confirmed but POS sync failed after retries. Open the order to retry the push or confirm it printed.`,
                data: { type: "kot_sync_failed", orderId: doc.id },
                purpose: "operational",
                actor: { trusted: true },
              });
              alertDelivered = res !== false;
            } catch (fcmErr: any) {
              logger.warn(
                `[Petpooja Retry Worker] KOT-failed branch alert attempt ${attempt + 1} failed:`,
                fcmErr?.message || fcmErr
              );
            }
            if (!alertDelivered && attempt < 2) {
              await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
            }
          }
          if (alertDelivered) {
            try {
              await doc.ref.set({ kotDeadLetterAlertAt: Date.now() }, { merge: true });
            } catch (markerErr: any) {
              logger.warn(
                "[Petpooja Retry Worker] dead-letter alert marker write failed (alert lane will retry):",
                markerErr?.message || markerErr
              );
            }
          } else {
            logger.warn(
              `[Petpooja Retry Worker] KOT-failed branch alert undelivered for order ${doc.id} — kotDeadLetterAlertAt left null for the POS-pending alert lane to retry`
            );
          }
        }
        failedCount++;
      }
    } catch (err: any) {
      logger.warn("[Petpooja Retry Worker] dead-letter pass failed:", err?.message || err);
    }
  }

  return rereadFailedCount > 0
    ? { retriedCount, failedCount, rereadFailedCount }
    : { retriedCount, failedCount };
}
