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

const DAY_MS = 24 * 60 * 60 * 1000;

/** Copy rows this many days before their TTL expiry. */
export const AUDIT_ARCHIVE_WINDOW_DAYS = 30;
/** Hot collection. */
export const AUDIT_AUDIT_LOG_COLLECTION = "admin_audit_logs";
/** Durable archive collection. */
export const AUDIT_ARCHIVE_COLLECTION = "admin_audit_logs_archive";
/** How long a legal hold keeps the hot row alive (8 years). */
export const AUDIT_LEGAL_HOLD_EXTENSION_DAYS = 8 * 365;
/** Firestore batches cap at 500; 400 leaves headroom. */
export const AUDIT_ARCHIVE_BATCH_LIMIT = 400;
/** Overall row ceiling for one scheduled run. */
export const AUDIT_ARCHIVE_MAX_PER_RUN = 2000;
/** Shared wall-clock budget for one run. */
export const AUDIT_ARCHIVE_TIME_BUDGET_MS = 4 * 60 * 1000;

export interface AuditArchiveSummary {
  scanned: number;
  archived: number;
  /** Expired, copied, then removed from the hot collection. */
  deleted: number;
  /** Not yet expired: copied early, hot row kept. */
  preArchived: number;
  /** Legal-hold rows whose hot expiry was extended. */
  heldExtended: number;
  /** Rows that would be copied/deleted in dry-run mode. */
  wouldArchive: number;
  wouldDelete: number;
  skipped: number;
  failed: number;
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
    heldExtended: 0,
    wouldArchive: 0,
    wouldDelete: 0,
    skipped: 0,
    failed: 0,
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

      try {
        await firestore.collection(AUDIT_ARCHIVE_COLLECTION).doc(doc.id).set(
          {
            ...data,
            archivedAt: new Date(now()),
            sourceCollection: AUDIT_AUDIT_LOG_COLLECTION,
            sourceId: doc.id,
            sourceExpiresAt: data.expiresAt,
            legalHold,
          },
          { merge: true }
        );
      } catch {
        // No copy means no delete. The row stays hot for the next run.
        summary.failed += 1;
        continue;
      }

      summary.archived += 1;

      if (legalHold) {
        if (expired) {
          try {
            await doc.ref.set(
              {
                expiresAt: new Date(
                  now() + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY_MS
                ),
                legalHold: true,
              },
              { merge: true }
            );
            summary.heldExtended += 1;
          } catch {
            // The archive copy already exists; the hot row may still expire.
            // That is not evidence loss, so count it as failed visibility
            // rather than deleting anything.
            summary.failed += 1;
          }
        }
        continue;
      }

      if (!expired) {
        summary.preArchived += 1;
        continue;
      }

      try {
        await doc.ref.delete();
        summary.deleted += 1;
      } catch {
        summary.failed += 1;
      }
    }

    cursor = docs[docs.length - 1];
    if (docs.length < batchLimit || summary.truncated) break;
  }

  logger(
    `[Audit Archive] scanned ${summary.scanned}, archived ${summary.archived}, ` +
      `deleted ${summary.deleted}, pre-archived ${summary.preArchived}, ` +
      `held-extended ${summary.heldExtended}, skipped ${summary.skipped}, ` +
      `failed ${summary.failed}, truncated ${summary.truncated}` +
      `${dryRun ? `, dry-run would-archive ${summary.wouldArchive}, would-delete ${summary.wouldDelete}` : ""}`
  );

  return summary;
}
