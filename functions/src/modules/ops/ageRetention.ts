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
 * This complements — and does not edit — the physical retention worker in
 * retention.ts, which deliberately excludes `orders` and `support_tickets`
 * from hard deletion.
 */
import {
  orderAnonymisationPatch,
  ticketAnonymisationPatch,
} from "../auth/accountAnonymisation";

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

export interface AgeRetentionDocRef {
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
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
}

interface AgeSpec {
  readonly collection: string;
  readonly years: number;
  readonly buildPatch: (data: Record<string, unknown>) => Record<string, unknown>;
}

/** The complete, reviewed allowlist. Hardcoded — never caller-supplied. */
export const AGE_RETENTION_SPECS: readonly AgeSpec[] = [
  {
    collection: "support_tickets",
    years: AGE_RETENTION_TICKET_YEARS,
    buildPatch: (data) => ticketAnonymisationPatch(data),
  },
  {
    collection: "orders",
    years: AGE_RETENTION_ORDER_YEARS,
    buildPatch: (data) => orderAnonymisationPatch(data),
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

/** Calendar-year cutoff: `years` before `nowMs` (leap years handled). */
export function yearsAgoCutoff(nowMs: number, years: number): Date {
  const cutoff = new Date(nowMs);
  cutoff.setFullYear(cutoff.getFullYear() - years);
  return cutoff;
}

function isAlreadyMarked(data: Record<string, unknown> | undefined): boolean {
  return !!data && data.piiAnonymisedAt != null;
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
      truncated: false,
      failed: false,
    };
    const cutoff = yearsAgoCutoff(now(), spec.years);
    const cutoffMs = cutoff.getTime();
    cutoffs[spec.collection] = cutoff.toISOString();

    try {
      let cursor: unknown;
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
        result.scanned += docs.length;
        if (docs.length === 0) break;

        const room = maxUpdatesPerRun - totalPlanned;
        const batch = dryRun ? undefined : firestore.batch();
        let staged = 0;
        for (const doc of docs) {
          try {
            const data = doc.data?.();
            const createdMs = data ? finiteMillis(data.createdAt) : null;
            if (!data || createdMs === null || createdMs >= cutoffMs) {
              result.skipped += 1;
              continue;
            }
            if (isAlreadyMarked(data)) {
              result.skipped += 1;
              continue;
            }
            const patch = spec.buildPatch(data);
            if (!patch || Object.keys(patch).length === 0) {
              result.skipped += 1;
              continue;
            }
            if (staged >= room) {
              result.truncated = true;
              break;
            }
            if (batch) batch.set(doc.ref, patch, { merge: true });
            staged += 1;
          } catch {
            // Fail closed per row: skip the unreadable/malformed doc and
            // keep the already-staged writes — one poison row must not
            // discard the page or block this collection on every run.
            result.skipped += 1;
          }
        }
        if (staged > 0) {
          if (dryRun) {
            result.wouldAnonymise += staged;
            totalPlanned += staged;
          } else if (batch) {
            await batch.commit();
            result.anonymised += staged;
            totalPlanned += staged;
          }
        }
        if (result.truncated) break;
        // Skipped/marked rows still advance the cursor, so a full page of
        // them cannot block the unmarked rows behind it.
        cursor = docs[docs.length - 1];
        if (docs.length < batchLimit) break;
      }
    } catch (err: unknown) {
      result.failed = true;
      result.errorCode = errorCodeOf(err);
    }

    logger(
      `[AgeRetention] ${result.collection} (>${result.years}y): scanned ${result.scanned}, ` +
        `anonymised ${result.anonymised}, skipped ${result.skipped}, truncated ${result.truncated}` +
        `${dryRun ? `, dry-run would-anonymise ${result.wouldAnonymise}` : ""}` +
        `${result.failed ? `, failed (${result.errorCode ?? "unknown"})` : ""}`
    );
    summary.collections.push(result);
    summary.scanned += result.scanned;
    summary.anonymised += result.anonymised;
    summary.wouldAnonymise += result.wouldAnonymise;
    summary.skipped += result.skipped;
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
