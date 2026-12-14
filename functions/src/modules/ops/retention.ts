/**
 * Physical retention for the server-written operational collections.
 *
 * The review sweep found that replay/snapshot/quote/audit rows were accumulating
 * forever: an `expiresAt` field only tells a reader a record is stale, it does
 * not remove the record. This worker is the DELETE side. The allowlist below
 * is HARDCODED and reviewed — no admin-supplied collection name can ever reach
 * a `batch.delete()` from here.
 *
 * Query shape is deliberately single-field: `where(field, "<", cutoff)` plus
 * `orderBy(field, "asc")`, which needs no composite index. Rows are paged with
 * `startAfter(the last row of a full page)` so a policy can SKIP rows that still
 * need review (parked webhooks) without an equality+range composite query.
 * A per-policy row rule below is the final guard before a delete: the range
 * query alone is not proof that a row is reapable.
 *
 * Native Firestore TTL policies remain the preferred mechanism where the field
 * type supports them (`rate_limits.expiresAt` in particular). This worker is the
 * backstop for collections that have no verified TTL, not a replacement for it.
 *
 * `admin_audit_logs` retention bound (explicit, not forever): rows are kept
 * HOT for `ADMIN_AUDIT_LOG_RETENTION_DAYS` (730 days) from creation. The audit
 * writer stamps `expiresAt = createdAt + bound` on every row. Where a Firestore
 * TTL policy exists on `admin_audit_logs.expiresAt`, `modules/ops/auditArchive.ts`
 * copies rows inside the 30-day expiry window to
 * `ADMIN_AUDIT_LOG_ARCHIVE_COLLECTION` before the TTL can remove them; it
 * deletes the hot row only after a successful copy and extends `expiresAt` for
 * a row marked `legalHold: true`. This worker therefore excludes
 * `admin_audit_logs` from hard deletion (below) — audit evidence is never
 * deleted by the operational pruner.
 */

import { captureOpsFailure, opsFailureSnapshotId } from "./opsAlerts";

/** Hot-retention bound for `admin_audit_logs`, in days from `createdAt`. */
export const ADMIN_AUDIT_LOG_RETENTION_DAYS = 730;
/** Collection expired audit rows are archived to before TTL expiry (legal hold). */
export const ADMIN_AUDIT_LOG_ARCHIVE_COLLECTION = "admin_audit_logs_archive";
/** One counts document per retention run, so a partial run stays auditable. */
export const RETENTION_OPS_COLLECTION = "ops_retention_runs";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Firestore batches cap at 500 writes; 400 leaves headroom for concurrent ops. */
export const RETENTION_BATCH_LIMIT = 400;
/** Overall delete ceiling for one scheduled run (5 full batches). */
export const RETENTION_MAX_DELETES_PER_RUN = 2000;
/** Shared wall-clock budget across ALL policies (the 60s v2 default is too low). */
export const RETENTION_TIME_BUDGET_MS = 4 * 60 * 1000;

/**
 * Collections this worker must never touch. Prefix entries end in `*` and match
 * every collection with that prefix (`payments*` also covers `paymentsV2`).
 * Deliberately explicit: money, identity, history and audit records are kept for
 * tax, disputes and account-erasure obligations, regardless of age.
 * `admin_audit_logs` is excluded from hard deletion here because its bound is
 * enforced via TTL/archival instead — see `ADMIN_AUDIT_LOG_RETENTION_DAYS`.
 */
export const RETENTION_EXCLUDED: readonly string[] = [
  "orders",
  "payments*",
  "refunds",
  "payment_*",
  "coin_transactions",
  "admin_audit_logs",
  "branch_settlements",
  "settlement_*",
  "account_deletion*",
  "users",
  "chats",
  "support_tickets",
  "order_ratings",
  "branches",
  "admins",
];

/** `epochMs` means a raw number; `timestamp` means a Firestore Timestamp/Date. */
export type RetentionFieldType = "timestamp" | "epochMs";

/**
 * Extra, per-row proof required beyond the timestamp range:
 *  - `timestamp`          — a finite server timestamp (missing/pending skipped);
 *  - `processedWebhook`   — only `status === "processed"` replay rows are reaped;
 *                           parked/unmatched rows stay for review;
 *  - `unboundExpiredQuote`— finite numeric ms AND no bound order id;
 *  - `timestampObject`    — a Firestore Timestamp object, not a number/Date;
 *  - `dateOrTimestamp`    — a finite Date/Timestamp expiry, never epoch ms.
 */
export type RetentionRowRule =
  | "timestamp"
  | "processedWebhook"
  | "unboundExpiredQuote"
  | "timestampObject"
  | "dateOrTimestamp";

export interface RetentionPolicy {
  readonly collection: string;
  readonly field: string;
  readonly retentionDays: number;
  readonly fieldType: RetentionFieldType;
  readonly rowRule: RetentionRowRule;
}

/**
 * The complete, reviewed allowlist. `retentionDays` is measured FROM the field:
 * for age rows the field is when the record was written; for the two `expiresAt`
 * rows (quotes and rate windows) it is days AFTER expiry — the grace during
 * which a late reader can still bind a quote / a spent window can still be read.
 */
export const RETENTION_POLICIES: readonly RetentionPolicy[] = [
  // Parked/unmatched callbacks are intentionally kept: they may still need
  // manual review. Processed ones are safe once the replay window has passed.
  {
    collection: "dispatch_webhook_events",
    field: "receivedAt",
    retentionDays: 30,
    fieldType: "timestamp",
    rowRule: "processedWebhook",
  },
  {
    collection: "porter_webhook_events",
    field: "receivedAt",
    retentionDays: 30,
    fieldType: "timestamp",
    rowRule: "processedWebhook",
  },
  // One merge-overwritten row per outlet. A row silent for 90 days is safe to
  // delete; this worker NEVER touches product-stock derivation or the items
  // collection — it only removes the stale status EVENT row.
  {
    collection: "petpooja_store_status_events",
    field: "receivedAt",
    retentionDays: 90,
    fieldType: "timestamp",
    rowRule: "timestamp",
  },
  // Server-timestamp audit rows: a pending/missing timestamp is skipped by the
  // range query and by the row rule.
  {
    collection: "pos_webhook_audits",
    field: "receivedAt",
    retentionDays: 180,
    fieldType: "timestamp",
    rowRule: "timestamp",
  },
  // Server-timestamp sync logs, same pending/missing-timestamp protection.
  {
    collection: "petpooja_sync_logs",
    field: "createdAt",
    retentionDays: 180,
    fieldType: "timestamp",
    rowRule: "timestamp",
  },
  // Numeric epoch MILLISECONDS, not a Firestore Timestamp: querying this with a
  // Date/Timestamp would silently match nothing. 7 days past expiry, and only
  // quotes no order has bound. Malformed expiries are never deleted.
  {
    collection: "delivery_fee_quotes",
    field: "expiresAt",
    retentionDays: 7,
    fieldType: "epochMs",
    rowRule: "unboundExpiredQuote",
  },
  // Idempotency markers: only rows whose `createdAt` is a real Firestore
  // Timestamp are reaped. The 30-day replay window is unchanged.
  {
    collection: "cash_checkout_attempts",
    field: "createdAt",
    retentionDays: 30,
    fieldType: "timestamp",
    rowRule: "timestampObject",
  },
  {
    collection: "online_checkout_attempts",
    field: "createdAt",
    retentionDays: 30,
    fieldType: "timestamp",
    rowRule: "timestampObject",
  },
  // Quarantine rows carry only `updatedAt` as a timestamp; missing ones skip.
  {
    collection: "notification_quarantine",
    field: "updatedAt",
    retentionDays: 90,
    fieldType: "timestamp",
    rowRule: "timestamp",
  },
  {
    collection: "dev_error_snapshots",
    field: "createdAt",
    retentionDays: 30,
    fieldType: "timestamp",
    rowRule: "timestamp",
  },
  // Stored as a Firestore Date/Timestamp (never epoch ms). Native TTL on this
  // field is preferred; this is the backstop. Only finite expiries more than a
  // day past are reaped, so a live/future window is never deleted.
  {
    collection: "rate_limits",
    field: "expiresAt",
    retentionDays: 1,
    fieldType: "timestamp",
    rowRule: "dateOrTimestamp",
  },
];

/** True when a collection is on the protected list (exact or prefix match). */
export function isRetentionExcluded(collection: string): boolean {
  return RETENTION_EXCLUDED.some((entry) =>
    entry.endsWith("*")
      ? collection.startsWith(entry.slice(0, -1))
      : collection === entry
  );
}

/** Minimal Firestore surface consumed here (the Admin SDK satisfies it at runtime). */
export interface RetentionQuery {
  where(field: string, op: "<", value: unknown): RetentionQuery;
  orderBy(field: string, direction: "asc"): RetentionQuery;
  startAfter(snapshot: unknown): RetentionQuery;
  limit(count: number): RetentionQuery;
  get(): Promise<{
    docs?: Array<{ ref: unknown; data(): Record<string, unknown> | undefined }>;
  }>;
}

export interface RetentionBatch {
  delete(ref: unknown): void;
  commit(): Promise<unknown>;
}

export interface RetentionOpsDocRef {
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
}

export interface RetentionCollection extends RetentionQuery {
  doc(id: string): RetentionOpsDocRef;
}

export interface RetentionDb {
  collection(name: string): RetentionCollection;
  batch(): RetentionBatch;
}

export interface RetentionPolicyResult {
  collection: string;
  field: string;
  scanned: number;
  deleted: number;
  /** Rows that WOULD be deleted in dry-run mode (0 in a live run). */
  wouldDelete: number;
  /** Stopped with older rows still matching (time budget or run cap spent). */
  truncated: boolean;
  failed: boolean;
  /** Error CODE only — messages may carry payload fragments or PII. */
  errorCode?: string;
  /** Stable-id failure snapshot captured for this policy (failed only). */
  snapshotId?: string;
}

export interface RetentionSummary {
  runId: string;
  startedAtMs: number;
  finishedAtMs: number;
  policies: RetentionPolicyResult[];
  scanned: number;
  deleted: number;
  /** Total rows counted in dry-run mode (0 in a live run). */
  wouldDelete: number;
  failed: number;
  /** True when nothing was deleted and only counts were produced. */
  dryRun: boolean;
  /** Whether the `ops_retention_runs/{runId}` counts document was written. */
  opsRecorded: boolean;
  opsErrorCode?: string;
}

export interface RetentionWorkerOptions {
  /** Firestore client or fake. Defaults to the lazy Admin SDK client. */
  db?: unknown;
  /** Injectable clock in ms. Defaults to Date.now(). */
  now?: () => number;
  timeBudgetMs?: number;
  maxDeletesPerRun?: number;
  batchLimit?: number;
  /** Preview only: scan and count eligible rows, never delete anything. */
  dryRun?: boolean;
  /** Injectable logger; receives collection/field names and counters only. */
  logger?: (line: string) => void;
}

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
      // A malformed Timestamp whose accessor throws must fail closed for
      // THIS row (skip it), not abort the whole policy page after page.
      ms = Number.NaN;
    }
  }
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
}

function isTimestampObject(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !(value instanceof Date) &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  );
}

/** Final per-row decision. The range query alone is NEVER sufficient. */
function rowIsEligible(policy: RetentionPolicy, data: Record<string, unknown> | undefined, cutoffMs: number): boolean {
  if (!data) return false;
  const raw = data[policy.field];
  const at = finiteMillis(raw);
  switch (policy.rowRule) {
    case "timestamp":
      return at !== null && at < cutoffMs;
    case "processedWebhook":
      return data.status === "processed" && at !== null && at < cutoffMs;
    case "unboundExpiredQuote":
      return (
        typeof raw === "number" &&
        Number.isFinite(raw) &&
        raw < cutoffMs &&
        (data.usedByOrderId === null || data.usedByOrderId === undefined)
      );
    case "timestampObject":
      return isTimestampObject(raw) && at !== null && at < cutoffMs;
    case "dateOrTimestamp":
      return (raw instanceof Date || isTimestampObject(raw)) && at !== null && at < cutoffMs;
  }
}

/**
 * Stable per-policy snapshot id: a retrying tick overwrites the same row, and
 * the alert dedupe window suppresses a second page for the same failure.
 */
export function retentionFailureSnapshotId(collection: string, field: string): string {
  return opsFailureSnapshotId("retention_failed", `${collection}_${field}`);
}

/**
 * Prunes every allowlisted collection. A failing policy is isolated: it is
 * snapshotted, reported in the summary and the remaining policies still run.
 * The summary is always returned (even when every policy failed) and the
 * SCHEDULER fails loudly on any `failed > 0` — a silent all-green summary on a
 * total outage would hide an unbounded-growth incident, while throwing here
 * would lose the per-policy counts the ops record and the log need.
 */
export async function pruneOperationalRetentionWorker(
  options: RetentionWorkerOptions = {}
): Promise<RetentionSummary> {
  const now = options.now ?? Date.now;
  const batchLimit = boundedInt(options.batchLimit, RETENTION_BATCH_LIMIT, 1, 500);
  const maxDeletesPerRun = boundedInt(
    options.maxDeletesPerRun,
    RETENTION_MAX_DELETES_PER_RUN,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const timeBudgetMs = boundedInt(
    options.timeBudgetMs,
    RETENTION_TIME_BUDGET_MS,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const logger = options.logger ?? ((line: string) => console.log(line));
  const dryRun = options.dryRun === true;
  const firestore = (
    options.db ?? (await import("../../core/firebase")).db
  ) as unknown as RetentionDb;

  const startedAt = now();
  const runId = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
  const deadlineAt = startedAt + timeBudgetMs;
  // Budget counter: actual deletes live, would-deletes in dry-run, so the
  // per-run cap and truncation behave identically in both modes.
  let totalPlanned = 0;
  const summary: RetentionSummary = {
    runId,
    startedAtMs: startedAt,
    finishedAtMs: startedAt,
    policies: [],
    scanned: 0,
    deleted: 0,
    wouldDelete: 0,
    failed: 0,
    dryRun,
    opsRecorded: false,
  };

  for (const policy of RETENTION_POLICIES) {
    const result: RetentionPolicyResult = {
      collection: policy.collection,
      field: policy.field,
      scanned: 0,
      deleted: 0,
      wouldDelete: 0,
      truncated: false,
      failed: false,
    };

    try {
      // Belt and braces: not even a reviewed policy may point at a protected
      // collection. Fail this policy without issuing a single query.
      if (isRetentionExcluded(policy.collection)) {
        throw new Error("retention policy targets an excluded collection");
      }
      const cutoffMs = now() - policy.retentionDays * DAY_MS;
      // Admin SDK serialises a Date as a Firestore timestamp; a number is used
      // only for the raw epoch-ms field. Both compare against ONE field.
      const cutoff = policy.fieldType === "epochMs" ? cutoffMs : new Date(cutoffMs);
      let cursor: unknown;

      while (true) {
        if (totalPlanned >= maxDeletesPerRun || now() >= deadlineAt) {
          result.truncated = true;
          break;
        }
        let query = firestore
          .collection(policy.collection)
          .where(policy.field, "<", cutoff)
          .orderBy(policy.field, "asc")
          .limit(batchLimit);
        if (cursor !== undefined) query = query.startAfter(cursor);
        const snap = await query.get();
        const docs = Array.isArray(snap?.docs) ? snap.docs : [];
        result.scanned += docs.length;
        if (docs.length === 0) break;

        // Skipped rows (e.g. parked webhooks) still advance the cursor, so a
        // full page of them cannot block the processed rows behind it.
        const eligible: unknown[] = [];
        for (const doc of docs) {
          try {
            if (rowIsEligible(policy, doc.data?.(), cutoffMs)) eligible.push(doc.ref);
          } catch {
            // Fail closed per row: an unreadable row is never deleted and
            // must not poison the rest of the page/policy.
          }
        }
        const room = maxDeletesPerRun - totalPlanned;
        const toDelete = eligible.length > room ? eligible.slice(0, room) : eligible;
        if (toDelete.length > 0) {
          if (dryRun) {
            result.wouldDelete += toDelete.length;
            totalPlanned += toDelete.length;
          } else {
            const batch = firestore.batch();
            for (const ref of toDelete) batch.delete(ref);
            await batch.commit();
            result.deleted += toDelete.length;
            totalPlanned += toDelete.length;
          }
        }
        if (eligible.length > toDelete.length) {
          result.truncated = true;
          break;
        }
        cursor = docs[docs.length - 1];
        // A short page is the end of the range; a full page may have more rows
        // beyond the cursor, so keep paging within the shared time budget.
        if (docs.length < batchLimit) break;
      }
    } catch (err: unknown) {
      result.failed = true;
      result.errorCode = errorCodeOf(err);
      // Stable-id snapshot per policy: a broken policy is a page, not a
      // counter nobody reads. Failure to alert must not abort the others.
      const snapshotId = retentionFailureSnapshotId(policy.collection, policy.field);
      result.snapshotId = snapshotId;
      await captureOpsFailure({
        snapshotId,
        message: `Operational retention policy failed for ${policy.collection}.${policy.field}`,
        context: {
          collection: policy.collection,
          field: policy.field,
          errorCode: result.errorCode,
          retentionDays: policy.retentionDays,
        },
      });
    }

    logger(
      `[Retention] ${result.collection}.${result.field}: scanned ${result.scanned}, ` +
        `deleted ${result.deleted}, truncated ${result.truncated}` +
        `${dryRun ? `, dry-run would-delete ${result.wouldDelete}` : ""}` +
        `${result.failed ? `, failed (${result.errorCode ?? "unknown"})` : ""}`
    );
    summary.policies.push(result);
    summary.scanned += result.scanned;
    summary.deleted += result.deleted;
    summary.wouldDelete += result.wouldDelete;
    if (result.failed) summary.failed += 1;
  }

  summary.finishedAtMs = now();

  // One counts document per run, written even when a policy failed so a
  // partial run stays auditable. A failed ops write never masks the prunes
  // that did complete; dry-run writes nothing at all.
  if (!dryRun) {
    try {
      const policies: Record<string, unknown> = {};
      for (const result of summary.policies) {
        policies[result.collection] = {
          field: result.field,
          scanned: result.scanned,
          deleted: result.deleted,
          wouldDelete: result.wouldDelete,
          truncated: result.truncated,
          failed: result.failed,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.snapshotId ? { snapshotId: result.snapshotId } : {}),
        };
      }
      await firestore.collection(RETENTION_OPS_COLLECTION).doc(runId).set(
        {
          runId,
          startedAtMs: summary.startedAtMs,
          finishedAtMs: summary.finishedAtMs,
          startedAt: new Date(summary.startedAtMs).toISOString(),
          finishedAt: new Date(summary.finishedAtMs).toISOString(),
          dryRun,
          scanned: summary.scanned,
          deleted: summary.deleted,
          failed: summary.failed,
          truncated: summary.policies
            .filter((result) => result.truncated)
            .map((result) => `${result.collection}.${result.field}`),
          policies,
        },
        { merge: true }
      );
      summary.opsRecorded = true;
    } catch (err: unknown) {
      summary.opsErrorCode = errorCodeOf(err);
      logger(`[Retention] ops run record failed (${summary.opsErrorCode})`);
    }
  }

  return summary;
}
