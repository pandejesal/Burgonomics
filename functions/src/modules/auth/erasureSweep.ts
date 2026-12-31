import * as crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { ANONYMISATION_LEDGER } from "./accountAnonymisation";
import {
  isEvidenceConfigClassReason,
  onUserDeletedCleanup,
} from "./triggers";

/**
 * Reconciliation sweep for account erasures that outlived their trigger.
 *
 * The `onUserDeletedCleanup` trigger reports an incomplete erasure by leaving
 * `account_pii_anonymisation/{uid}.complete == false` (deadline, page cap, a
 * transient Firestore error, a failed device-token delete, a missing Storage
 * bucket). The Auth user is already gone by then, and the only scheduled
 * retry used to be the Storage-evidence worker: a partial FIRESTORE
 * anonymisation was never retried, so the ledger row (and the phone/email
 * copies captured on it) could sit incomplete forever.
 *
 * This worker is that missing retry: it scans incomplete ledger rows in a
 * bounded batch and re-runs the SAME idempotent cleanup with the identifiers
 * stored on the ledger. It never invents a success:
 *  - a row only leaves the queue when the ledger says `complete: true`;
 *  - repeated failures raise ONE stable high-severity snapshot (the snapshot
 *    id does not change per attempt) and stop after a hard attempt cap;
 *  - captured identifiers are purged after a bounded retention window even if
 *    the erasure never completes, with their own stable alert, because a
 *    stored identity must not outlive the reason it was kept;
 *  - a config-class evidence latch written by an older build is re-armed so
 *    the evidence worker can try again instead of staying silent forever.
 */

/** Max incomplete ledger rows re-run in one scheduled tick. */
export const ERASURE_RESWEEP_BATCH_LIMIT = 10;
/** Attempts before the first stable ops snapshot. */
export const ERASURE_RESWEEP_ALERT_AFTER_ATTEMPTS = 3;
/** Attempts after which the sweep stops re-running the row (still alerted). */
export const ERASURE_RESWEEP_MAX_ATTEMPTS = 8;
/**
 * How long the captured email/phone copies may stay on the ledger while the
 * erasure is unproven. 30 days is >> the retry budget, so a real transient
 * outage still recovers, while an abandoned row cannot keep an identity
 * forever. Purging is alerted, never silent.
 */
export const ERASURE_IDENTIFIER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Max hashed divergent-uid refs included in the summary warning log. */
export const ERASURE_DIVERGENT_UID_LOG_LIMIT = 10;

export interface ErasureResweepStats {
  scanned: number;
  completed: number;
  retried: number;
  alerted: number;
  identifiersPurged: number;
  skipped: number;
  failed: number;
  divergentUidParked: number;
}

export interface ErasureResweepOptions {
  /** Max incomplete ledger rows to process (default ERASURE_RESWEEP_BATCH_LIMIT). */
  limit?: number;
  /** Clock seam (tests). */
  now?: () => number;
  alertAfterAttempts?: number;
  maxAttempts?: number;
  identifierRetentionMs?: number;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/** Accepts Firestore Timestamp, Date, epoch ms or `{seconds}` (test shims too). */
function timestampMs(value: any): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
  }
  if (value && typeof value.seconds === "number") return value.seconds * 1000;
  return null;
}

function hasIdentifierCopies(identifiers: any): boolean {
  if (!identifiers || typeof identifiers !== "object") return false;
  const email = typeof identifiers.email === "string" ? identifiers.email.trim() : "";
  const phone = typeof identifiers.phone === "string" ? identifiers.phone.trim() : "";
  return !!(email || phone);
}

function resweepSnapshotId(uid: string): string {
  return `account_erasure_resweep_${uid}`;
}

function identifiersExpiredSnapshotId(uid: string): string {
  return `account_erasure_identifiers_expired_${uid}`;
}

function ledgerDivergedSnapshotId(uid: string): string {
  return `account_erasure_ledger_diverged_${uid}`;
}

/**
 * One-way log correlation ref for a divergent-uid ledger row.
 * `ledgerDivergedSnapshotId(uid)` embeds the raw uid for existing snapshot-doc
 * compatibility, so summary logs must use this SHA-256 ref instead to avoid
 * leaking raw customer uid values.
 */
function ledgerDivergedLogRef(uid: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(uid)
    .digest("hex")
    .slice(0, 16);
  return `account_erasure_ledger_diverged_sha256_${digest}`;
}

async function emitStableSnapshot(args: {
  uid: string;
  snapshotId: string;
  message: string;
  context: Record<string, any>;
}): Promise<boolean> {
  try {
    await captureErrorSnapshot(
      {
        source: "auth",
        severity: "high",
        customerId: args.uid,
        message: args.message,
        context: args.context,
      },
      { snapshotId: args.snapshotId }
    );
    return true;
  } catch (err: any) {
    console.warn(
      `[Erasure Sweep] alert ${args.snapshotId} failed for ${args.uid}; will retry:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Re-arms an evidence latch that was written for a CONFIGURATION fault by an
 * older build. The evidence worker no longer latches those, but existing rows
 * (and rows an operator never saw) must not stay silent forever.
 */
function evidenceReArmPatch(row: Record<string, any>): Record<string, any> | null {
  if (row.evidenceRetryExhausted !== true || row.evidenceErased === true) return null;
  if (!isEvidenceConfigClassReason(row.evidenceFailure)) return null;
  return {
    evidenceRetryPending: true,
    evidenceRetryExhausted: false,
    evidenceRetryAttempts: 0,
    evidenceRetryNextAtMs: 0,
    evidenceConfigBlocked: false,
    evidenceRetrySnapshotId: FieldValue.delete(),
    evidenceReArmedAt: FieldValue.serverTimestamp(),
    lastRunAt: FieldValue.serverTimestamp(),
  };
}

/**
 * True when the ONLY reason the ledger row is still open is live-order PII
 * deferral (`liveOrderDeferral` is written by the anonymiser only when orders is
 * the sole incomplete scope with zero failures and no orders scan truncation).
 * Fulfilment can legitimately outlast maxAttempts (~4h at 8 x 30-min cron), and
 * latching `resweepBlocked` on it would strand the deferred PII forever.
 */
function isLiveOrderDeferralOnly(row: Record<string, any> | null): boolean {
  return (
    !!row &&
    row.complete !== true &&
    row.liveOrderDeferral === true &&
    nonNegativeInt(row.failed) === 0
  );
}

export async function resweepIncompleteErasuresWorker(
  options: ErasureResweepOptions = {}
): Promise<ErasureResweepStats> {
  const stats: ErasureResweepStats = {
    scanned: 0,
    completed: 0,
    retried: 0,
    alerted: 0,
    identifiersPurged: 0,
    skipped: 0,
    failed: 0,
    divergentUidParked: 0,
  };
  const divergentUidLogRefs: string[] = [];
  const now = options.now ?? (() => Date.now());
  const limit = Math.max(
    1,
    Math.min(100, Math.floor(options.limit ?? ERASURE_RESWEEP_BATCH_LIMIT))
  );
  const alertAfter = Math.max(
    1,
    Math.floor(options.alertAfterAttempts ?? ERASURE_RESWEEP_ALERT_AFTER_ATTEMPTS)
  );
  const maxAttempts = Math.max(
    alertAfter,
    Math.floor(options.maxAttempts ?? ERASURE_RESWEEP_MAX_ATTEMPTS)
  );
  const retentionMs = Math.max(
    0,
    Math.floor(options.identifierRetentionMs ?? ERASURE_IDENTIFIER_RETENTION_MS)
  );

  let docs: any[] = [];
  try {
    let query: any = db
      .collection(ANONYMISATION_LEDGER)
      .where("complete", "==", false);
    if (typeof query?.orderBy === "function") {
      query = query.orderBy("lastRunAt", "asc");
    }
    if (typeof query?.limit === "function") {
      query = query.limit(limit);
    }
    const snap = await query.get();
    docs = Array.isArray(snap?.docs) ? snap.docs : [];
  } catch (err: any) {
    stats.failed += 1;
    console.warn("[Erasure Sweep] query failed:", err?.message || err);
    return stats;
  }

  stats.scanned = docs.length;

  for (const doc of docs) {
    const uid = String(doc.id);
    let row: Record<string, any> | null = null;
    try {
      row = typeof doc.data === "function" ? doc.data() : null;
    } catch {
      row = null;
    }
    if (!row || row.complete === true) {
      stats.skipped += 1;
      continue;
    }

    try {
      // The DOC ID is canonical (rows are written with `.doc(uid)`); a
      // divergent uid field means the row was tampered with or copied, and
      // the identifiers on it cannot be trusted to belong to this account.
      if (
        typeof row.uid === "string" &&
        row.uid.trim().length > 0 &&
        row.uid.trim() !== uid
      ) {
        const snapshotId = ledgerDivergedSnapshotId(uid);
        if (!row.resweepSnapshotId) {
          const emitted = await emitStableSnapshot({
            uid,
            snapshotId,
            message: "Account erasure ledger row carries a divergent uid field; refusing to resweep",
            context: { docId: uid, fieldUid: row.uid },
          });
          if (emitted) {
            await doc.ref.set(
              { resweepSnapshotId: snapshotId, requiresManualReconciliation: true },
              { merge: true }
            );
          }
        }
        stats.divergentUidParked += 1;
        if (divergentUidLogRefs.length < ERASURE_DIVERGENT_UID_LOG_LIMIT) {
          divergentUidLogRefs.push(ledgerDivergedLogRef(uid));
        }
        stats.skipped += 1;
        // Rotate the row behind newer work ONCE its alert has been recorded
        // (or the row is already flagged for manual reconciliation). Without
        // this, a divergent row stayed at the head of the oldest-first window
        // forever and starved every pending row behind it, while the scheduler
        // logged success. A row whose alert has NOT been delivered stays at the
        // head so the alert itself is retried.
        if (row.resweepSnapshotId || row.requiresManualReconciliation === true) {
          await doc.ref.set({ lastRunAt: FieldValue.serverTimestamp() }, { merge: true });
        }
        continue;
      }

      // ---- Identifier retention: bound the lifetime of the captured copies ----
      // Runs BEFORE the blocked/manual exits: a row that will never be retried
      // again is exactly the row whose stored identity must not live forever.
      if (hasIdentifierCopies(row.identifiers)) {
        const capturedAt = timestampMs(row.identifiersCapturedAt);
        if (capturedAt == null) {
          // Legacy row: start the clock now instead of retaining forever.
          await doc.ref.set(
            { identifiersCapturedAt: FieldValue.serverTimestamp() },
            { merge: true }
          );
        } else if (now() - capturedAt > retentionMs || capturedAt > now()) {
          // A FUTURE stamp (clock skew / bad write) makes `now() - capturedAt`
          // negative, so the retention window never expires and the captured
          // email/phone would be kept indefinitely. Treat it as expired.
          await doc.ref.set(
            {
              identifiers: FieldValue.delete(),
              identifiersPurgedAt: FieldValue.serverTimestamp(),
              identifiersPurgedReason: "retention_window",
              requiresManualReconciliation: true,
              lastRunAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          const snapshotId = identifiersExpiredSnapshotId(uid);
          const emitted = await emitStableSnapshot({
            uid,
            snapshotId,
            message:
              "Account erasure identifiers were purged after the retention window without a complete erasure; manual reconciliation required",
            context: {
              capturedAt,
              retentionMs,
              incompleteScopes: Array.isArray(row.incompleteScopes)
                ? row.incompleteScopes
                : [],
            },
          });
          if (emitted) {
            await doc.ref.set({ resweepSnapshotId: snapshotId }, { merge: true });
            stats.alerted += 1;
          }
          stats.identifiersPurged += 1;
          continue;
        }
      }

      if (row.resweepBlocked === true) {
        stats.skipped += 1;
        // Keep blocked rows rotating behind newer work instead of pinning the
        // oldest-first window forever.
        await doc.ref.set({ lastRunAt: FieldValue.serverTimestamp() }, { merge: true });
        continue;
      }

      if (row.requiresManualReconciliation === true) {
        if (!row.resweepSnapshotId) {
          const snapshotId = resweepSnapshotId(uid);
          const emitted = await emitStableSnapshot({
            uid,
            snapshotId,
            message: "Account erasure requires manual reconciliation; the sweep is not retrying it",
            context: {
              identifiersPurgedAt: row.identifiersPurgedAt ?? null,
              resweepAttempts: nonNegativeInt(row.resweepAttempts),
            },
          });
          if (emitted) {
            await doc.ref.set({ resweepSnapshotId: snapshotId }, { merge: true });
          }
        }
        stats.skipped += 1;
        await doc.ref.set({ lastRunAt: FieldValue.serverTimestamp() }, { merge: true });
        continue;
      }

      // ---- Re-arm a config-class evidence latch from an older build ----
      const reArm = evidenceReArmPatch(row);
      if (reArm) {
        await doc.ref.set(reArm, { merge: true });
      }

      // ---- Re-run the same idempotent cleanup the trigger ran ----
      let cleanupOk = false;
      try {
        cleanupOk = await onUserDeletedCleanup(uid);
      } catch (err: any) {
        cleanupOk = false;
        console.warn(
          `[Erasure Sweep] cleanup threw for ${uid}:`,
          err?.message || err
        );
      }

      let fresh: Record<string, any> | null = row;
      try {
        const snap: any = await doc.ref.get();
        const data = typeof snap?.data === "function" ? snap.data() : null;
        if (data) fresh = data;
      } catch {
        // Keep the batch snapshot; the attempt accounting below is still honest.
      }

      if (fresh?.complete === true) {
        // The erasure is proven. The anonymiser already deletes the captured
        // copies; this repairs a row whose final ledger write raced it.
        if (fresh.identifiers !== undefined) {
          await doc.ref.set({ identifiers: FieldValue.delete() }, { merge: true });
        }
        stats.completed += 1;
        continue;
      }

      if (isLiveOrderDeferralOnly(fresh)) {
        // Fulfilment is still in progress: rotate the row behind other pending
        // work via lastRunAt, but do NOT burn retry attempts, set resweepBlocked
        // or emit failure alerts. Once the order closes, this same sweep's
        // cleanup run scrubs its PII and writes `complete: true`.
        await doc.ref.set(
          {
            lastRunAt: FieldValue.serverTimestamp(),
            resweepLastCleanupOk: cleanupOk,
          },
          { merge: true }
        );
        stats.skipped += 1;
        continue;
      }

      // ---- Still incomplete: count it, alert at the threshold, cap at max ----
      const attempts = nonNegativeInt(row.resweepAttempts) + 1;
      const patch: Record<string, any> = {
        resweepAttempts: attempts,
        resweepLastAttemptAt: FieldValue.serverTimestamp(),
        resweepLastCleanupOk: cleanupOk,
        lastRunAt: FieldValue.serverTimestamp(),
      };
      if (attempts >= maxAttempts) patch.resweepBlocked = true;

      const needsAlert =
        attempts >= alertAfter &&
        (!row.resweepSnapshotId || (attempts >= maxAttempts && row.resweepBlocked !== true));

      await doc.ref.set(patch, { merge: true });

      if (needsAlert) {
        const snapshotId = resweepSnapshotId(uid);
        const emitted = await emitStableSnapshot({
          uid,
          snapshotId,
          message: `Account erasure is still incomplete after ${attempts} reconciliation attempts`,
          context: {
            attempts,
            maxAttempts,
            cleanupOk,
            failed: nonNegativeInt(fresh?.failed),
            remaining: nonNegativeInt(fresh?.remaining),
            incompleteScopes: Array.isArray(fresh?.incompleteScopes)
              ? fresh.incompleteScopes
              : [],
            evidenceFailure: fresh?.evidenceFailure ?? null,
          },
        });
        if (emitted) {
          await doc.ref.set(
            { resweepSnapshotId: snapshotId, resweepAlertedAt: FieldValue.serverTimestamp() },
            { merge: true }
          );
          stats.alerted += 1;
        }
      }
      stats.retried += 1;
    } catch (err: any) {
      stats.failed += 1;
      console.warn(`[Erasure Sweep] failed processing ledger doc ${uid}:`, err?.message || err);
    }
  }

  if (stats.divergentUidParked > 0) {
    const truncated = Math.max(0, stats.divergentUidParked - divergentUidLogRefs.length);
    console.warn(
      `[Erasure Sweep] parked ${stats.divergentUidParked} divergent-uid ledger row(s) requiring manual reconciliation` +
        (truncated > 0
          ? ` (showing ${divergentUidLogRefs.length}, ${truncated} omitted)`
          : ""),
      {
        divergentUidParked: stats.divergentUidParked,
        snapshotRefs: divergentUidLogRefs,
        truncated,
      }
    );
  }

  return stats;
}
