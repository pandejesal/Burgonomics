/**
 * Age-based anonymisation for retained records (never deletion).
 *
 * `support_tickets` older than 3 years and `orders` older than 8 years keep
 * their business/tax content but lose personal data, via the same reviewed
 * patch builders the account-deletion erasure uses
 * (`ticketAnonymisationPatch` / `orderAnonymisationPatch` in
 * modules/auth/accountAnonymisation.ts). Documents already carrying
 * `piiAnonymisedAt` are skipped, every run is bounded (batch size, per-run
 * update ceiling, shared time budget), and the counts are recorded in one
 * ops document (`ops_age_retention_runs/{runId}`) so a run is auditable
 * after the fact.
 *
 * Two reliability rules on top of that:
 *  - the scan RESUMES from a persisted cursor (`scheduler_locks` doc) instead
 *    of restarting at the oldest (already anonymised) row after a truncated
 *    run; a completed pass wraps the cursor so skipped rows are revisited;
 *  - a ticket's Storage evidence objects are deleted BEFORE its Firestore
 *    patch is staged/committed (only after the per-run budget check). Missing
 *    objects are idempotent successes, so a crash or failed batch commit
 *    leaves the row unmarked and retryable without orphaning Storage evidence;
 *    a failed delete skips the row so the surviving objects stay referenced.
 *
 * Ticket STATUS is deliberately not a gate: a ticket still marked open after
 * three years must not keep the customer's contact data forever. The case and
 * staff replies stay usable; only the customer's personal fields are erased.
 *
 * This complements — and does not edit — the physical retention worker in
 * retention.ts, which deliberately excludes `orders` and `support_tickets`
 * from hard deletion.
 */
import {
  orderAnonymisationPatch,
  ticketAnonymisationPatch,
} from "../auth/accountAnonymisation";
import { deleteTicketEvidenceObjects } from "../auth/evidenceStorage";
import { captureOpsFailure, opsFailureSnapshotId } from "./opsAlerts";

/** Age at which a support ticket's personal data is anonymised. */
export const AGE_RETENTION_TICKET_YEARS = 3;
/** Age at which an order's personal data is anonymised (tax records kept). */
export const AGE_RETENTION_ORDER_YEARS = 8;
/** Firestore batches cap at 500 writes; 400 leaves headroom. */
export const AGE_RETENTION_BATCH_LIMIT = 400;
/** Overall update ceiling for one scheduled run. */
export const AGE_RETENTION_MAX_UPDATES_PER_RUN = 2000;
/** Shared wall-clock budget across both collections. */
export const AGE_RETENTION_TIME_BUDGET_MS = 4 * 60 * 1000;
/** Collection holding one counts document per run. */
export const AGE_RETENTION_OPS_COLLECTION = "ops_age_retention_runs";
/**
 * Persistent resumable cursor (last scanned document id per collection) kept on
 * a scheduler-owned document, the same pattern captureRecovery uses. It is NOT
 * a source of truth: a missing/corrupt value only means "start from the
 * beginning", which can duplicate a scan but can never skip a row.
 */
export const AGE_RETENTION_CURSOR_COLLECTION = "scheduler_locks";
export const AGE_RETENTION_CURSOR_DOC = "age-retention-cursors";

/** Honest outcome of deleting a ticket's Storage evidence objects. */
export interface TicketEvidenceOutcome {
  ok: boolean;
  retryable: boolean;
  reason: string;
  filesDeleted: number;
}

/** Minimal Firestore surface consumed here (the Admin SDK satisfies it). */
export interface AgeRetentionQuery {
  where(field: string, op: "<", value: unknown): AgeRetentionQuery;
  orderBy(field: string, direction: "asc"): AgeRetentionQuery;
  startAfter(snapshot: unknown): AgeRetentionQuery;
  limit(count: number): AgeRetentionQuery;
  get(): Promise<{
    docs?: Array<{ ref: unknown; data(): Record<string, unknown> | undefined }>;
  }>;
}

export interface AgeRetentionDocSnapshot {
  exists?: boolean;
  id?: string;
  data?(): Record<string, unknown> | undefined;
}

export interface AgeRetentionDocRef {
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  get?(): Promise<AgeRetentionDocSnapshot>;
}

export interface AgeRetentionCollection {
  doc(id: string): AgeRetentionDocRef;
  where(field: string, op: "<", value: unknown): AgeRetentionQuery;
  orderBy(field: string, direction: "asc"): AgeRetentionQuery;
  limit(count: number): AgeRetentionQuery;
  get(): Promise<{
    docs?: Array<{ ref: unknown; data(): Record<string, unknown> | undefined }>;
  }>;
}

export interface AgeRetentionBatch {
  set(ref: unknown, data: Record<string, unknown>, options?: { merge?: boolean }): void;
  commit(): Promise<unknown>;
}

export interface AgeRetentionDb {
  collection(name: string): AgeRetentionCollection;
  batch(): AgeRetentionBatch;
}

export interface AgeCollectionResult {
  collection: string;
  years: number;
  scanned: number;
  anonymised: number;
  /** Rows that WOULD be anonymised in dry-run mode (0 in a live run). */
  wouldAnonymise: number;
  /** Already marked, empty patch, or unusable timestamp. */
  skipped: number;
  /** Storage evidence objects deleted for anonymised tickets. */
  evidenceDeleted: number;
  /** Tickets left untouched because their Storage evidence could not be deleted. */
  evidenceFailed: number;
  /** Cursor document id this run resumed from (null when it started fresh). */
  resumedFrom: string | null;
  /** Stopped with older rows still matching (time budget or run cap spent). */
  truncated: boolean;
  failed: boolean;
  /** Error CODE only — messages may carry payload fragments or PII. */
  errorCode?: string;
}

export interface AgeRetentionSummary {
  runId: string;
  startedAtMs: number;
  finishedAtMs: number;
  collections: AgeCollectionResult[];
  scanned: number;
  anonymised: number;
  /** Total rows counted in dry-run mode (0 in a live run). */
  wouldAnonymise: number;
  skipped: number;
  evidenceFailed: number;
  /** Any collection stopped before the end of its range. */
  truncated: boolean;
  failed: number;
  /** True when nothing was written and only counts were produced. */
  dryRun: boolean;
  /** Whether the counts document was written. */
  opsRecorded: boolean;
  opsErrorCode?: string;
}

export interface AgeRetentionWorkerOptions {
  /** Firestore client or fake. Defaults to the lazy Admin SDK client. */
  db?: unknown;
  /** Injectable clock in ms. Defaults to Date.now(). */
  now?: () => number;
  timeBudgetMs?: number;
  maxUpdatesPerRun?: number;
  batchLimit?: number;
  /** Preview only: scan and count, never write patches or the ops document. */
  dryRun?: boolean;
  logger?: (line: string) => void;
  /**
   * Test/deployment seam for the Storage evidence deletion. Defaults to the
   * real `deleteTicketEvidenceObjects` helper (Admin Storage).
   */
  deleteTicketEvidence?: (attachments: unknown, uid: string) => Promise<TicketEvidenceOutcome>;
}

interface AgeSpec {
  readonly collection: string;
  readonly years: number;
  readonly buildPatch: (
    data: Record<string, unknown>,
    uid: string
  ) => Record<string, unknown>;
}

/** The complete, reviewed allowlist. Hardcoded — never caller-supplied. */
export const AGE_RETENTION_SPECS: readonly AgeSpec[] = [
  {
    collection: "support_tickets",
    years: AGE_RETENTION_TICKET_YEARS,
    buildPatch: (data, uid) => ticketAnonymisationPatch(data, uid),
  },
  {
    collection: "orders",
    years: AGE_RETENTION_ORDER_YEARS,
    // Pass the owning uid: `orderAnonymisationPatch` replaces a
    // `requestedBy: customer:<uid>` marker only when it receives that uid.
    buildPatch: (data, uid) => orderAnonymisationPatch(data, uid),
  },
];

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function errorCodeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "number" || typeof code === "string" ? String(code) : "unknown";
}

/** Firestore Timestamp on read (`toMillis()`), or a Date — nothing else. */
function finiteMillis(value: unknown): number | null {
  let ms: number | null = null;
  if (value instanceof Date) ms = value.getTime();
  else if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  ) {
    try {
      const read = (value as { toMillis: () => unknown }).toMillis();
      ms = typeof read === "number" ? read : Number.NaN;
    } catch {
      // Fail closed for THIS row (skip it); never abort the whole page.
      ms = Number.NaN;
    }
  }
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
}

/**
 * Calendar-year cutoff: `years` before `nowMs` (leap years handled).
 *
 * Computed in UTC (the runtime zone must not shift the instant) and 29 February
 * is CLAMPED to 28 February in a non-leap target year: JS normalizes 29 Feb to
 * 1 Mar, which put the cutoff one day AFTER the anniversary.
 */
export function yearsAgoCutoff(nowMs: number, years: number): Date {
  const source = new Date(nowMs);
  const targetYear = source.getUTCFullYear() - years;
  const month = source.getUTCMonth();
  const day = source.getUTCDate();
  const candidate = new Date(
    Date.UTC(
      targetYear,
      month,
      day,
      source.getUTCHours(),
      source.getUTCMinutes(),
      source.getUTCSeconds(),
      source.getUTCMilliseconds()
    )
  );
  if (candidate.getUTCMonth() !== month) {
    // Leap-day overflow: clamp to the last real day of the source month.
    const lastDay = new Date(Date.UTC(targetYear, month + 1, 0)).getUTCDate();
    return new Date(
      Date.UTC(
        targetYear,
        month,
        lastDay,
        source.getUTCHours(),
        source.getUTCMinutes(),
        source.getUTCSeconds(),
        source.getUTCMilliseconds()
      )
    );
  }
  return candidate;
}

/**
 * Reads the persisted last-document-id for a collection. Only a non-empty
 * string is usable; anything else means "start from the beginning", which can
 * duplicate a scan but can never skip a row.
 */
async function readAgeCursor(
  firestore: AgeRetentionDb,
  collection: string
): Promise<string> {
  try {
    const ref = firestore
      .collection(AGE_RETENTION_CURSOR_COLLECTION)
      .doc(AGE_RETENTION_CURSOR_DOC);
    if (typeof ref.get !== "function") return "";
    const snap = await ref.get();
    const raw = snap?.exists === false ? undefined : snap?.data?.()?.[collection];
    return typeof raw === "string" && raw.length > 0 ? raw : "";
  } catch {
    return "";
  }
}

/** Persists (or clears, with "") the cursor; a failed write only means re-scan. */
async function writeAgeCursor(
  firestore: AgeRetentionDb,
  collection: string,
  id: string,
  nowMs: number
): Promise<boolean> {
  try {
    await firestore
      .collection(AGE_RETENTION_CURSOR_COLLECTION)
      .doc(AGE_RETENTION_CURSOR_DOC)
      .set({ [collection]: id, updatedAtMs: nowMs }, { merge: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Rebuilds the query anchor by re-reading the cursor document itself: a real
 * DocumentSnapshot is the only cursor value whose (createdAt, __name__)
 * position is exact, and the age worker never deletes rows, so the anchor
 * normally still exists. A missing/malformed anchor resets to the start.
 */
async function resumeAnchor(
  firestore: AgeRetentionDb,
  collection: string,
  id: string
): Promise<unknown | undefined> {
  if (!id) return undefined;
  try {
    const ref = firestore.collection(collection).doc(id);
    if (typeof ref.get !== "function") return undefined;
    const snap = await ref.get();
    const data = snap?.exists === false ? undefined : snap?.data?.();
    return data && finiteMillis(data.createdAt) !== null ? snap : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Anonymises every aged `support_tickets` / `orders` document within the
 * run bounds. A failing collection is isolated: it is reported and the
 * other collection still runs. The worker throws ONLY when every
 * collection failed — a silent all-green summary on a total outage would
 * hide an unbounded retention failure.
 */
export async function anonymiseAgedRecordsWorker(
  options: AgeRetentionWorkerOptions = {}
): Promise<AgeRetentionSummary> {
  const now = options.now ?? Date.now;
  const batchLimit = boundedInt(options.batchLimit, AGE_RETENTION_BATCH_LIMIT, 1, 500);
  const maxUpdatesPerRun = boundedInt(
    options.maxUpdatesPerRun,
    AGE_RETENTION_MAX_UPDATES_PER_RUN,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const timeBudgetMs = boundedInt(
    options.timeBudgetMs,
    AGE_RETENTION_TIME_BUDGET_MS,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const logger = options.logger ?? ((line: string) => console.log(line));
  const dryRun = options.dryRun === true;
  const deleteEvidence = options.deleteTicketEvidence ?? deleteTicketEvidenceObjects;
  const firestore = (
    options.db ?? (await import("../../core/firebase")).db
  ) as unknown as AgeRetentionDb;

  const startedAtMs = now();
  const runId = new Date(startedAtMs).toISOString().replace(/[:.]/g, "-");
  const deadlineAt = startedAtMs + timeBudgetMs;
  // Budget counter: actual anonymisations live, would-counts in dry-run.
  let totalPlanned = 0;
  const summary: AgeRetentionSummary = {
    runId,
    startedAtMs,
    finishedAtMs: startedAtMs,
    collections: [],
    scanned: 0,
    anonymised: 0,
    wouldAnonymise: 0,
    skipped: 0,
    evidenceFailed: 0,
    truncated: false,
    failed: 0,
    dryRun,
    opsRecorded: false,
  };
  const cutoffs: Record<string, string> = {};

  for (const spec of AGE_RETENTION_SPECS) {
    const result: AgeCollectionResult = {
      collection: spec.collection,
      years: spec.years,
      scanned: 0,
      anonymised: 0,
      wouldAnonymise: 0,
      skipped: 0,
      evidenceDeleted: 0,
      evidenceFailed: 0,
      resumedFrom: null,
      truncated: false,
      failed: false,
    };
    const cutoff = yearsAgoCutoff(now(), spec.years);
    const cutoffMs = cutoff.getTime();
    cutoffs[spec.collection] = cutoff.toISOString();

    try {
      // Resume after the last page this collection reached on a previous run
      // instead of restarting at the oldest (already anonymised) row. A
      // completed pass clears the cursor, so retries and skipped rows behind
      // it are still revisited (bounded wrap-around).
      const savedCursorId = await readAgeCursor(firestore, spec.collection);
      let cursor = await resumeAnchor(firestore, spec.collection, savedCursorId);
      result.resumedFrom = cursor !== undefined ? savedCursorId : null;
      // A DRY RUN never owns the production cursor. Advancing it for rows it
      // did not anonymise made the next REAL run resume past them, and a
      // repeatedly truncated run may never wrap around to revisit them, so the
      // erasure falls permanently behind.
      const saveCursor = async (id: string): Promise<boolean> =>
        dryRun ? true : writeAgeCursor(firestore, spec.collection, id, now());
      // Stale cursor (anchor row gone): clear it instead of re-reading it forever.
      if (savedCursorId && cursor === undefined) {
        await saveCursor("");
      }

      while (true) {
        if (totalPlanned >= maxUpdatesPerRun || now() >= deadlineAt) {
          result.truncated = true;
          break;
        }
        let query = firestore
          .collection(spec.collection)
          .where("createdAt", "<", cutoff)
          .orderBy("createdAt", "asc")
          .limit(batchLimit);
        if (cursor !== undefined) query = query.startAfter(cursor);
        const snap = await query.get();
        const docs = Array.isArray(snap?.docs) ? snap.docs : [];
        if (docs.length === 0) {
          // End of the range reached: wrap the cursor so the next run starts
          // fresh and can retry rows that were skipped behind it.
          if (savedCursorId) await saveCursor("");
          break;
        }

        const room = maxUpdatesPerRun - totalPlanned;
        const batch = dryRun ? undefined : firestore.batch();
        let staged = 0;
        // Count only documents this run actually EXAMINED: the budget break
        // below can stop mid-page, and reporting the whole fetched page
        // inflated the ops doc published to the owner.
        let examined = 0;
        for (const doc of docs) {
          examined += 1;
          try {
            const data = doc.data?.();
            const createdMs = data ? finiteMillis(data.createdAt) : null;
            if (!data || createdMs === null || createdMs >= cutoffMs) {
              result.skipped += 1;
              continue;
            }
            const customerUid = typeof data.customerId === "string" ? data.customerId : "";
            // Orders may be legacy userId-only or carry disagreeing aliases;
            // customerId is canonical, with userId as the legacy fallback.
            const orderOwnerUid =
              customerUid ||
              (typeof data.userId === "string" ? data.userId : "");
            const uid = spec.collection === "orders" ? orderOwnerUid : customerUid;
            const attachments =
              spec.collection === "support_tickets" && Array.isArray(data.attachments)
                ? data.attachments
                : [];
            // Already-marked rows are re-examined on purpose: patch builders
            // repair data an older build marked but did not fully scrub, and
            // they return {} when there is nothing left to change. Skipping
            // them left that residual PII forever.
            const patch = spec.buildPatch(data, uid);
            if (!patch || Object.keys(patch).length === 0) {
              result.skipped += 1;
              continue;
            }
            // Budget check BEFORE any Storage call: a page with no room left
            // must not delete photos for a row it will not stage and commit.
            if (staged >= room) {
              result.truncated = true;
              break;
            }
            if (!dryRun && attachments.length > 0) {
              let outcome: TicketEvidenceOutcome;
              try {
                outcome = await deleteEvidence(attachments, uid);
              } catch {
                outcome = { ok: false, retryable: true, reason: "failed", filesDeleted: 0 };
              }
              if (!outcome.ok) {
                result.evidenceFailed += 1;
                result.errorCode = result.errorCode ?? `evidence_${outcome.reason}`;
                // Never stage a patch dropping the only references to still
                // surviving objects: leave this row untouched and retryable.
                continue;
              }
              result.evidenceDeleted += outcome.filesDeleted;
            }
            if (batch) batch.set(doc.ref, patch, { merge: true });
            staged += 1;
          } catch {
            // Fail closed per row: skip the unreadable/malformed doc and
            // keep the already-staged writes - one poison row must not
            // discard the page or block this collection on every run.
            result.skipped += 1;
          }
        }
        if (staged > 0) {
          if (dryRun) {
            result.wouldAnonymise += staged;
            totalPlanned += staged;
          } else if (batch) {
            // Evidence is deleted before the Firestore patch is committed, so
            // a crash/failed commit cannot orphan photos behind an anonymised
            // row; the row stays retryable and Storage deletes are idempotent.
            await batch.commit();
            result.anonymised += staged;
            totalPlanned += staged;
          }
        }
        result.scanned += examined;
        // A mid-page truncation must NOT advance the cursor past docs this
        // run never examined.
        if (result.truncated) break;
        // Skipped/marked rows still advance the cursor, so a full page of
        // them cannot block the unmarked rows behind it.
        const lastDoc = docs[docs.length - 1];
        cursor = lastDoc;
        if (docs.length < batchLimit) {
          await saveCursor("");
          break;
        }
        const lastId = String((lastDoc as { id?: unknown }).id ?? "");
        if (lastId) {
          const persisted = await saveCursor(lastId);
          if (!persisted) {
            logger(
              `[AgeRetention] ${spec.collection}: cursor could not be persisted; next run restarts at the range head`
            );
          }
        }
      }
    } catch (err: unknown) {
      result.failed = true;
      result.errorCode = errorCodeOf(err);
    }

    logger(
      `[AgeRetention] ${result.collection} (>${result.years}y): scanned ${result.scanned}, ` +
        `anonymised ${result.anonymised}, skipped ${result.skipped}, ` +
        `evidence-deleted ${result.evidenceDeleted}, evidence-failed ${result.evidenceFailed}, ` +
        `resumed ${result.resumedFrom ?? "fresh"}, truncated ${result.truncated}` +
        `${dryRun ? `, dry-run would-anonymise ${result.wouldAnonymise}` : ""}` +
        `${result.failed ? `, failed (${result.errorCode ?? "unknown"})` : ""}`
    );
    if (result.failed) {
      // A collection that threw used to be a log line only: Cloud Scheduler saw
      // a successful run and no alert was paged for the broken query itself.
      await captureOpsFailure({
        snapshotId: opsFailureSnapshotId("age_retention_collection_failed", result.collection),
        message: `Age retention failed while scanning ${result.collection}; those rows were not anonymised`,
        context: {
          collection: result.collection,
          errorCode: result.errorCode ?? "unknown",
          scanned: result.scanned,
          skipped: result.skipped,
        },
      });
    }
    if (result.evidenceFailed > 0) {
      await captureOpsFailure({
        snapshotId: opsFailureSnapshotId("age_retention_evidence_failed", result.collection),
        message:
          `Age retention could not delete Storage evidence for ${result.evidenceFailed} ` +
          `${result.collection} row(s); those rows were left un-anonymised ` +
          `(retryable transport failures clear on the next run, an \`evidence_unbound\` row needs ` +
          `a person to rebind or remove the attachment)`,
        context: {
          collection: result.collection,
          evidenceFailed: result.evidenceFailed,
          evidenceDeleted: result.evidenceDeleted,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        },
      });
    }
    summary.collections.push(result);
    summary.scanned += result.scanned;
    summary.anonymised += result.anonymised;
    summary.wouldAnonymise += result.wouldAnonymise;
    summary.skipped += result.skipped;
    summary.evidenceFailed += result.evidenceFailed;
    if (result.truncated) summary.truncated = true;
    if (result.failed) summary.failed += 1;
  }

  summary.finishedAtMs = now();

  // Record the counts in an ops document — one per run, written even when
  // a collection failed, so the failure stays visible. A failed ops write
  // never masks a completed anonymisation. Dry-run writes nothing at all.
  if (!dryRun) {
  try {
    const counts: Record<string, unknown> = {};
    for (const result of summary.collections) {
      counts[result.collection] = {
        years: result.years,
        cutoff: cutoffs[result.collection],
        scanned: result.scanned,
        anonymised: result.anonymised,
        skipped: result.skipped,
        evidenceDeleted: result.evidenceDeleted,
        evidenceFailed: result.evidenceFailed,
        resumedFrom: result.resumedFrom,
        truncated: result.truncated,
        failed: result.failed,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      };
    }
    await firestore.collection(AGE_RETENTION_OPS_COLLECTION).doc(runId).set(
      {
        runId,
        startedAtMs,
        finishedAtMs: summary.finishedAtMs,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date(summary.finishedAtMs).toISOString(),
        scanned: summary.scanned,
        anonymised: summary.anonymised,
        skipped: summary.skipped,
        evidenceFailed: summary.evidenceFailed,
        truncated: summary.truncated,
        failed: summary.failed,
        collections: counts,
      },
      { merge: true }
    );
    summary.opsRecorded = true;
  } catch (err: unknown) {
    summary.opsErrorCode = errorCodeOf(err);
    logger(`[AgeRetention] ops counts document failed (${summary.opsErrorCode})`);
  }
  }

  if (summary.failed === AGE_RETENTION_SPECS.length) {
    throw new Error(
      `Age retention failed for all ${AGE_RETENTION_SPECS.length} collections`
    );
  }
  return summary;
}
