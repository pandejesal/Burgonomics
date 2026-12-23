/**
 * Audit-log archive and legal hold.
 *
 * `admin_audit_logs` rows carry `expiresAt = createdAt + 730 days`. A Firestore
 * TTL policy, where enabled, deletes an expired row unconditionally — it cannot
 * pause for a dispute, a tax query or a regulator. This worker is the copy
 * step that runs BEFORE expiry:
 *
 *   1. rows inside the archive window are copied to
 *      `admin_audit_logs_archive/{sameId}`;
 *   2. an expired row is deleted from the hot collection only after the copy
 *      succeeded;
 *   3. a row marked `legalHold: true` is copied and its hot `expiresAt` is
 *      extended, so TTL cannot erase it while the hold is active.
 *
 * The archive is the durable evidence. The hot collection stays small and
 * fast for the 2-year operational window.
 */
import { captureOpsFailure, opsFailureSnapshotId } from "./opsAlerts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Copy rows this many days before their TTL expiry. */
export const AUDIT_ARCHIVE_WINDOW_DAYS = 30;
/** Hot collection. */
export const AUDIT_AUDIT_LOG_COLLECTION = "admin_audit_logs";
/** Durable archive collection. */
export const AUDIT_ARCHIVE_COLLECTION = "admin_audit_logs_archive";
/** How long a legal hold keeps the hot row alive (8 years). */
export const AUDIT_LEGAL_HOLD_EXTENSION_DAYS = 8 * 365;
/**
 * TTL safety net for the ARCHIVE copy (100 years).
 *
 * The archive must outlive every hot-row retention decision. Copying the hot
 * `expiresAt` into the archive made the durable evidence expire exactly like
 * the hot row (and a TTL policy on the archive collection would erase it).
 * The archive write therefore OVERWRITES `expiresAt` with this far-future
 * value and keeps the original as `sourceExpiresAt` for audit. Overwriting
 * (rather than merely omitting) also repairs archive documents written by the
 * previous version, which still carry the hot expiry.
 */
export const AUDIT_ARCHIVE_RETENTION_DAYS = 100 * 365;
/** Firestore batches cap at 500; 400 leaves headroom. */
export const AUDIT_ARCHIVE_BATCH_LIMIT = 400;
/** Overall row ceiling for one scheduled run. */
export const AUDIT_ARCHIVE_MAX_PER_RUN = 2000;
/** Shared wall-clock budget for one run. */
export const AUDIT_ARCHIVE_TIME_BUDGET_MS = 4 * 60 * 1000;
/** Stable snapshot id for a failed archive copy. */
export const AUDIT_ARCHIVE_COPY_FAILED_SNAPSHOT_ID = opsFailureSnapshotId(
  "audit_archive_copy_failed"
);
/** Stable snapshot id for a failed legal-hold extension. */
export const AUDIT_ARCHIVE_HOLD_FAILED_SNAPSHOT_ID = opsFailureSnapshotId(
  "audit_archive_hold_extend_failed"
);
/** Stable snapshot id for a failed hot-row delete. */
export const AUDIT_ARCHIVE_DELETE_FAILED_SNAPSHOT_ID = opsFailureSnapshotId(
  "audit_archive_delete_failed"
);
/**
 * Stable snapshot id for a TRUNCATED run. The scan cap counts every row the
 * walk touches, including rows already archived earlier (they are re-scanned
 * until their TTL expires), so a backlog larger than the cap means a row near
 * its expiry can be deleted by the TTL policy before its first copy is made.
 * A green "truncated true" log line was the only trace of that risk.
 */
export const AUDIT_ARCHIVE_TRUNCATED_SNAPSHOT_ID = opsFailureSnapshotId(
  "audit_archive_truncated"
);

export interface AuditArchiveSummary {
  scanned: number;
  archived: number;
  /** Expired, copied, then removed from the hot collection. */
  deleted: number;
  /** Not yet expired: copied early, hot row kept. */
  preArchived: number;
  /** Rows whose durable archive copy already existed (no re-copy churn). */
  alreadyArchived: number;
  /** Legal-hold rows whose hot expiry was extended. */
  heldExtended: number;
  /** Rows that would be copied/deleted in dry-run mode. */
  wouldArchive: number;
  wouldDelete: number;
  skipped: number;
  /** Total of the three failure counters below (and any other failure). */
  failed: number;
  /** Archive write failures (the hot row is always kept). */
  copyFailures: number;
  /** Legal-hold extension failures (archive copy may still exist). */
  holdExtensionFailures: number;
  /** Hot-row delete failures after a successful archive copy. */
  deleteFailures: number;
  /** Expired, non-held rows whose archive copy failed (the run must fail). */
  expiredCopyFailures: number;
  /** Stable snapshot ids captured for this run. */
  snapshotIds: string[];
  truncated: boolean;
  dryRun: boolean;
}

export interface AuditArchiveOptions {
  db?: unknown;
  now?: () => number;
  dryRun?: boolean;
  batchLimit?: number;
  maxPerRun?: number;
  timeBudgetMs?: number;
  logger?: (line: string) => void;
}

interface AuditDocRef {
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  delete(): Promise<unknown>;
  get?(): Promise<{
    exists?: boolean;
    data?(): Record<string, unknown> | undefined;
  }>;
}

interface AuditDoc {
  id: string;
  ref: AuditDocRef;
  data(): Record<string, unknown> | undefined;
}

interface AuditQuery {
  where(field: string, op: "<", value: unknown): AuditQuery;
  orderBy(field: string, direction: "asc"): AuditQuery;
  startAfter(cursor: AuditDoc): AuditQuery;
  limit(count: number): AuditQuery;
  get(): Promise<{ docs?: AuditDoc[] }>;
}

interface AuditCollection {
  doc(id: string): AuditDocRef;
  where(field: string, op: "<", value: unknown): AuditQuery;
  orderBy(field: string, direction: "asc"): AuditQuery;
  limit(count: number): AuditQuery;
  get(): Promise<{ docs?: AuditDoc[] }>;
}

interface AuditDb {
  collection(name: string): AuditCollection;
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function millisOf(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  ) {
    try {
      const ms = (value as { toMillis: () => unknown }).toMillis();
      return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }
  return null;
}

function asAuditDb(value: unknown): AuditDb {
  const db = value as AuditDb | null | undefined;
  if (!db || typeof db.collection !== "function") {
    throw new Error("Firestore unavailable");
  }
  return db;
}

/**
 * Copies rows approaching (or past) expiry, then deletes only the expired,
 * non-held rows whose archive write succeeded. A failed archive write leaves
 * the hot row untouched — evidence is never lost to a transient error.
 */
export async function archiveAdminAuditLogsWorker(
  options: AuditArchiveOptions = {}
): Promise<AuditArchiveSummary> {
  const now = options.now ?? Date.now;
  const dryRun = options.dryRun === true;
  const batchLimit = boundedInt(options.batchLimit, AUDIT_ARCHIVE_BATCH_LIMIT, 1, 500);
  const maxPerRun = boundedInt(
    options.maxPerRun,
    AUDIT_ARCHIVE_MAX_PER_RUN,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const timeBudgetMs = boundedInt(
    options.timeBudgetMs,
    AUDIT_ARCHIVE_TIME_BUDGET_MS,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const logger = options.logger ?? ((line: string) => console.log(line));
  const firestore = asAuditDb(
    options.db ?? (await import("../../core/firebase")).db
  );

  const startedAt = now();
  const deadlineAt = startedAt + timeBudgetMs;
  const windowCutoff = new Date(startedAt + AUDIT_ARCHIVE_WINDOW_DAYS * DAY_MS);
  const summary: AuditArchiveSummary = {
    scanned: 0,
    archived: 0,
    deleted: 0,
    preArchived: 0,
    alreadyArchived: 0,
    heldExtended: 0,
    wouldArchive: 0,
    wouldDelete: 0,
    skipped: 0,
    failed: 0,
    copyFailures: 0,
    holdExtensionFailures: 0,
    deleteFailures: 0,
    expiredCopyFailures: 0,
    snapshotIds: [],
    truncated: false,
    dryRun,
  };

  let cursor: AuditDoc | undefined;
  while (true) {
    if (summary.scanned >= maxPerRun || now() >= deadlineAt) {
      summary.truncated = true;
      break;
    }

    let query = firestore
      .collection(AUDIT_AUDIT_LOG_COLLECTION)
      .where("expiresAt", "<", windowCutoff)
      .orderBy("expiresAt", "asc")
      .limit(batchLimit);
    if (cursor) query = query.startAfter(cursor);

    const snap = await query.get();
    const docs = Array.isArray(snap?.docs) ? snap.docs : [];
    if (docs.length === 0) break;

    for (const doc of docs) {
      if (summary.scanned >= maxPerRun || now() >= deadlineAt) {
        summary.truncated = true;
        break;
      }
      summary.scanned += 1;

      let data: Record<string, unknown> | undefined;
      try {
        data = doc.data?.();
      } catch {
        summary.skipped += 1;
        continue;
      }
      const expiresMs = millisOf(data?.expiresAt);
      if (!data || expiresMs === null) {
        // Legacy row without a usable expiresAt: never guess, never delete.
        summary.skipped += 1;
        continue;
      }

      const expired = expiresMs <= now();
      const legalHold = data.legalHold === true;

      if (dryRun) {
        summary.wouldArchive += 1;
        if (expired && !legalHold) summary.wouldDelete += 1;
        continue;
      }

      // A legal hold is extended the moment it is OBSERVED, not only after
      // expiry: a held row inside the 30-day window could otherwise race the
      // Firestore TTL between this scan and the extension below.
      let holdExtendedOk = true;
      if (legalHold) {
        try {
          await doc.ref.set(
            {
              expiresAt: new Date(now() + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY_MS),
              legalHold: true,
            },
            { merge: true }
          );
          summary.heldExtended += 1;
        } catch {
          // The archive copy below may still succeed; the hot row can expire.
          // Count it as failed visibility (snapshotted) rather than deleting.
          holdExtendedOk = false;
          summary.failed += 1;
          summary.holdExtensionFailures += 1;
        }
      }

      // Skip a re-copy when the durable archive already exists with a
      // TTL-safe expiry: an ordinary row sits in the 30-day window for 30
      // daily runs, and re-writing it every run is pure churn. An unreadable
      // archive falls through to the (idempotent, merge) copy.
      const archiveRef = firestore.collection(AUDIT_ARCHIVE_COLLECTION).doc(doc.id);
      let alreadyArchived = false;
      try {
        const existing =
          typeof archiveRef.get === "function" ? await archiveRef.get() : undefined;
        const existingData =
          existing && existing.exists !== false && typeof existing.data === "function"
            ? existing.data()
            : undefined;
        const existingExpiresMs = millisOf(existingData?.expiresAt);
        alreadyArchived =
          existingData?.archivedAt != null &&
          (existingExpiresMs === null ||
            existingExpiresMs > now() + AUDIT_ARCHIVE_WINDOW_DAYS * DAY_MS);
      } catch {
        // Unreadable archive doc: copy (merge is safe and idempotent).
      }

      if (alreadyArchived) {
        summary.alreadyArchived += 1;
      } else {
        // Never carry the hot expiry into the durable copy: overwrite it with
        // the far-future archive bound (see AUDIT_ARCHIVE_RETENTION_DAYS) and
        // keep the original as sourceExpiresAt.
        const { expiresAt: hotExpiresAt, ...archivedFields } = data;
        try {
          await archiveRef.set(
            {
              ...archivedFields,
              expiresAt: new Date(now() + AUDIT_ARCHIVE_RETENTION_DAYS * DAY_MS),
              archivedAt: new Date(now()),
              sourceCollection: AUDIT_AUDIT_LOG_COLLECTION,
              sourceId: doc.id,
              sourceExpiresAt: hotExpiresAt ?? null,
              legalHold,
            },
            { merge: true }
          );
          summary.archived += 1;
        } catch {
          // No copy means no delete. The row stays hot for the next run.
          summary.failed += 1;
          summary.copyFailures += 1;
          // A held row whose extension ALSO failed is just as unprotected as
          // an unheld expired row: TTL can erase the only evidence.
          if (expired && (!legalHold || !holdExtendedOk)) summary.expiredCopyFailures += 1;
          continue;
        }
      }

      if (legalHold) continue;

      if (!expired) {
        summary.preArchived += 1;
        continue;
      }

      // A page snapshot is stale by the time the copy finishes. A legal hold set
      // concurrently (auditLegalHold extends expiresAt transactionally) must not
      // race this delete: re-read the hot row and require it to STILL be expired
      // and unheld. Deleting on the stale snapshot destroyed the hold's case
      // metadata even though the durable copy survived.
      let freshData: Record<string, any> | undefined;
      try {
        const fresh = typeof doc.ref.get === "function" ? await doc.ref.get() : undefined;
        freshData =
          fresh && fresh.exists !== false && typeof fresh.data === "function"
            ? fresh.data()
            : undefined;
      } catch {
        // Unreadable: never delete on an unproven staleness assumption.
        summary.skipped += 1;
        continue;
      }
      const freshExpiresMs = millisOf(freshData?.expiresAt);
      if (
        !freshData ||
        freshData.legalHold === true ||
        freshExpiresMs === null ||
        freshExpiresMs > now()
      ) {
        // A hold appeared or the row is no longer expired: the next run extends
        // and re-copies it. Skipped, not deleted, and not a failure.
        summary.skipped += 1;
        continue;
      }

      try {
        await doc.ref.delete();
        summary.deleted += 1;
      } catch {
        summary.failed += 1;
        summary.deleteFailures += 1;
      }
    }

    cursor = docs[docs.length - 1];
    if (docs.length < batchLimit || summary.truncated) break;
  }

  logger(
    `[Audit Archive] scanned ${summary.scanned}, archived ${summary.archived}, ` +
      `already-archived ${summary.alreadyArchived}, deleted ${summary.deleted}, ` +
      `pre-archived ${summary.preArchived}, held-extended ${summary.heldExtended}, ` +
      `skipped ${summary.skipped}, failed ${summary.failed} ` +
      `(copy ${summary.copyFailures}, hold ${summary.holdExtensionFailures}, delete ${summary.deleteFailures}), ` +
      `truncated ${summary.truncated}` +
      `${dryRun ? `, dry-run would-archive ${summary.wouldArchive}, would-delete ${summary.wouldDelete}` : ""}`
  );

  // Any counted failure is durable and paged, not just a number in a log line.
  const failureSnapshots: Array<[number, string, string, Record<string, unknown>]> = [
    [
      summary.copyFailures,
      AUDIT_ARCHIVE_COPY_FAILED_SNAPSHOT_ID,
      "Audit archive could not copy hot audit rows",
      { copyFailures: summary.copyFailures, expiredCopyFailures: summary.expiredCopyFailures },
    ],
    [
      summary.holdExtensionFailures,
      AUDIT_ARCHIVE_HOLD_FAILED_SNAPSHOT_ID,
      "Audit archive could not extend a legal-hold row",
      { holdExtensionFailures: summary.holdExtensionFailures },
    ],
    [
      summary.deleteFailures,
      AUDIT_ARCHIVE_DELETE_FAILED_SNAPSHOT_ID,
      "Audit archive could not delete an already-archived hot row",
      { deleteFailures: summary.deleteFailures },
    ],
    [
      // A dry run touches nothing, so it cannot lose a row to the TTL policy.
      summary.truncated && !dryRun ? 1 : 0,
      AUDIT_ARCHIVE_TRUNCATED_SNAPSHOT_ID,
      "Audit archive hit its per-run scan cap; rows near expiry may be deleted before they are copied",
      {
        scanned: summary.scanned,
        maxPerRun: AUDIT_ARCHIVE_MAX_PER_RUN,
        preArchived: summary.preArchived,
        archived: summary.archived,
      },
    ],
  ];
  for (const [count, snapshotId, message, context] of failureSnapshots) {
    if (count <= 0) continue;
    summary.snapshotIds.push(snapshotId);
    await captureOpsFailure({ snapshotId, message, context });
  }

  // An expired row whose copy failed is the one case that must not be a green
  // run: TTL can remove the hot row and the only evidence would be gone.
  if (summary.expiredCopyFailures > 0) {
    throw new Error(
      `Audit archive failed to archive ${summary.expiredCopyFailures} expired row(s); hot rows were kept`
    );
  }

  return summary;
}
