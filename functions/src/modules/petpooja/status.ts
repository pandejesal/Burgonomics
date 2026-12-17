import { db } from "../../core/firebase";
import {
  hasConflictingOutletBinding,
  isBranchSecretsStrict,
  normalizeOutletBindingValue,
} from "../branches/branchSecrets";

/**
 * A completed sync older than this no longer verifies the outlet as Live:
 * the hourly scheduler makes a year-old (or even day-old) COMPLETED row
 * evidence of a broken bridge, not of a working one. 6h tolerates a few
 * missed hourly ticks while still surfacing a stalled sync the same day.
 */
export const PETPOOJA_SYNC_STALE_MS = 6 * 60 * 60 * 1000;

/** Truthful sync verdict derived from the newest eligible sync-log row. */
export type PetpoojaSyncState = "ok" | "degraded" | "failed" | "unknown";

export interface PetpoojaBranchStatus {
  /** A POS outlet id is recorded for this branch (secret or legacy field). */
  linked: boolean;
  /** Where the link came from, so the console can warn on legacy rows. */
  linkSource: "branch_secrets" | "branches" | null;
  lastSyncAt: number | null;
  lastSyncStatus: "success" | "failed" | null;
  lastError: string | null;
  lastSource: string | null;
  /**
   * Additive readiness verdict (`ok | degraded | failed | unknown`). A
   * COMPLETED row can still be `degraded`: ingest finished, but the
   * catalogue is not orderable / a prune was refused / the vendor sent an
   * unexplained error. `unknown` means no eligible row exists, one is in
   * flight, or the sync-log read failed (`syncReadFailed`) — never a guess.
   */
  syncState: PetpoojaSyncState;
  /**
   * True when the `petpooja_sync_logs` read itself failed. `linked` still
   * reflects the (successful) branch reads; sync fields are unknown, NOT
   * "never synced".
   */
  syncReadFailed: boolean;
  /** From the newest row; `null` on legacy rows that predate the field. */
  catalogueReady: boolean | null;
  availabilityWarning: string | null;
  prunedCount: number | null;
  skippedPruneReason: string | null;
  simulated: boolean | null;
  /** Newest eligible sync is older than {@link PETPOOJA_SYNC_STALE_MS}. */
  isStale: boolean;
  degradedReasons: string[];
}

function msOf(value: any): number {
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

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Server-side truth for the Petpooja header badge.
 *
 * The badge used to know only about syncs performed in the current browser
 * session, so it said "Unknown" on every reload even when the outlet was
 * linked and had synced minutes earlier. This reads the durable link and
 * the newest `petpooja_sync_logs` row for the branch.
 */
/**
 * The only `petpooja_sync_logs` rows that describe an actual POS sync: the
 * refresh scopes (FULL / INCREMENTAL / STOCK) and the STATUS (online-check)
 * rows, i.e. the `SyncLogRecord` scope union the partner console renders.
 * Everything else sharing the collection — the PACKAGING scope's
 * `PACKAGING_FALLBACK` checkout warnings, or any arbitrary doc that happens
 * to carry this branch's id — is not a sync and must never become "latest".
 */
const SYNC_LOG_SCOPES = new Set(["FULL", "INCREMENTAL", "STOCK", "STATUS"]);
/** Statuses a genuine sync row can carry (same union); anything else is not one. */
const SYNC_LOG_STATUSES = new Set(["COMPLETED", "FAILED", "RUNNING", "PENDING"]);

function isSyncLogRow(data: any, branchId: string): boolean {
  if (!data || typeof data !== "object") return false;
  if (data.storeId != null && String(data.storeId) !== branchId) return false;
  if (!SYNC_LOG_SCOPES.has(String(data.scope || "").toUpperCase())) return false;
  return SYNC_LOG_STATUSES.has(String(data.status || "").toUpperCase());
}

/** Adjacent truthful fields a sync-log row may carry (all optional/legacy-tolerant). */
export interface SyncLogReadinessInput {
  catalogueReady?: unknown;
  availabilityWarning?: unknown;
  skippedPruneReason?: unknown;
  error?: unknown;
  partialWrite?: unknown;
  partial?: unknown;
  malformedItemCount?: unknown;
}

/**
 * Machine-readable reasons a finished sync is not a clean success. Shared
 * by the status service (reading logged rows) and the manual-sync return
 * value (reading the values computed this run) so the two can never drift.
 * Absent fields (legacy rows) contribute nothing: a pre-readiness COMPLETED
 * row maps exactly as it always did.
 */
export function degradedReasonsForSyncLog(
  row: SyncLogReadinessInput | null | undefined
): string[] {
  const reasons: string[] = [];
  if (!row) return reasons;
  if (row.catalogueReady === false) reasons.push("catalogue_not_ready");
  const warning = nonEmpty(row.availabilityWarning);
  if (warning) reasons.push(`availability_warning:${warning}`);
  const pruneReason = nonEmpty(row.skippedPruneReason);
  if (pruneReason) reasons.push(`prune_skipped:${pruneReason}`);
  if (nonEmpty(row.error)) reasons.push("sync_error");
  const malformedRaw =
    typeof row.malformedItemCount === "number" || typeof row.malformedItemCount === "string"
      ? Number(row.malformedItemCount)
      : NaN;
  if (Number.isFinite(malformedRaw) && malformedRaw > 0) {
    reasons.push(`malformed_items:${Math.floor(malformedRaw)}`);
  }
  if (row.partialWrite === true || row.partial === true) reasons.push("partial_write");
  return reasons;
}

export function deriveSyncState(latest: any): {
  syncState: PetpoojaSyncState;
  degradedReasons: string[];
} {
  if (!latest) return { syncState: "unknown", degradedReasons: [] };
  const rawStatus = String(latest.status || "").toUpperCase();
  const reasons = degradedReasonsForSyncLog(latest);
  if (rawStatus === "FAILED") return { syncState: "failed", degradedReasons: reasons };
  if (rawStatus === "COMPLETED") {
    return { syncState: reasons.length > 0 ? "degraded" : "ok", degradedReasons: reasons };
  }
  if (rawStatus === "RUNNING" || rawStatus === "PENDING") {
    return { syncState: "unknown", degradedReasons: [...reasons, "sync_in_progress"] };
  }
  return { syncState: "unknown", degradedReasons: reasons };
}

function dataOf(snap: any): any {
  try {
    return typeof snap?.data === "function" ? snap.data() : undefined;
  } catch {
    return undefined;
  }
}

type Settled<T> = { snap: T | null; failed: boolean };

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { snap: await promise, failed: false };
  } catch {
    return { snap: null, failed: true };
  }
}

export async function getPetpoojaBranchStatus(
  branchId: string,
  nowMs: number = Date.now()
): Promise<PetpoojaBranchStatus> {
  // Ordered server-side by createdAt desc so the newest sync is in the
  // window by construction — the old unordered limit(20) could return an
  // arbitrary subset and miss it entirely. `orderBy` is guarded because
  // datastore shims may not expose it; the in-memory max-scan below then
  // still selects the newest eligible row from whatever was returned.
  const logQuery: any = db.collection("petpooja_sync_logs").where("storeId", "==", branchId);
  const orderedLogQuery =
    typeof logQuery.orderBy === "function" ? logQuery.orderBy("createdAt", "desc") : logQuery;
  const limitedLogQuery =
    typeof orderedLogQuery.limit === "function" ? orderedLogQuery.limit(50) : orderedLogQuery;

  const [secretRes, branchRes, logRes] = await Promise.all([
    settle(db.collection("branch_secrets").doc(branchId).get()),
    settle(db.collection("branches").doc(branchId).get()),
    settle(limitedLogQuery.get()),
  ]);

  // Mirror `loadBranchSecrets` semantics so the badge can never disagree
  // with the outbound paths about whether this outlet is linked:
  //  - canonical doc: `petpoojaStoreId || petpoojaRestId` (a restId-only
  //    store-mirror doc IS linked, and an alias pair prefers the store
  //    id); both present, different, and NOT a legitimate
  //    numeric/alphanumeric alias pair is a split-brain conflict and is
  //    refused (`secretId` stays empty) — the shared
  //    `hasConflictingOutletBinding` decides, never a local re-derivation;
  //  - legacy `branches.petpoojaStoreId`: honoured only outside strict
  //    mode — in strict mode it is suppressed, so `linked` is false and
  //    `linkSource` null/suppressed when only the legacy field exists.
  const secretData = dataOf(secretRes.snap);
  const secretStoreId = normalizeOutletBindingValue(secretData?.petpoojaStoreId);
  const secretRestId = normalizeOutletBindingValue(secretData?.petpoojaRestId);
  const secretConflict = hasConflictingOutletBinding(secretData);
  const secretId = secretConflict ? "" : secretStoreId || secretRestId;
  const strictLegacySuppressed = isBranchSecretsStrict();
  const legacyData = dataOf(branchRes.snap);
  const legacyStoreId = normalizeOutletBindingValue(legacyData?.petpoojaStoreId);
  const legacyRestId = normalizeOutletBindingValue(legacyData?.petpoojaRestId);
  const legacyConflict = hasConflictingOutletBinding(legacyData);
  // Mirror the loader (`loadBranchSecrets`): a canonical doc carrying BOTH
  // outlet fields with conflicting (same-form differing) values is a
  // split-brain conflict and is
  // refused outright — it must NOT fall through to (be rescued by) the legacy
  // `branches` copy, which is the likely source of one of the two values.
  // An absent/empty canonical doc is different: the loader still falls
  // through to legacy outside strict mode, and so does this badge.
  const canonicalConflict = secretConflict;
  const legacyId = strictLegacySuppressed || canonicalConflict
    ? ""
    : legacyConflict
      ? ""
      : legacyStoreId || legacyRestId;

  // A failed read must never masquerade as a definitive "not linked": when
  // neither read produced an outlet id and at least one read failed, the
  // link state is genuinely unknown — throw so the route answers an error
  // (its existing 500 handler) instead of a confident `linked: false`.
  // In strict mode the legacy branch read is not consulted for the link,
  // so only a canonical failure makes the state unknown.
  if (
    !secretId &&
    !legacyId &&
    !canonicalConflict &&
    (secretRes.failed || (!strictLegacySuppressed && branchRes.failed))
  ) {
    throw new Error(
      `Petpooja branch link read failed for ${branchId} — link state unknown`
    );
  }
  const linked = Boolean(secretId || legacyId);
  const linkSource: PetpoojaBranchStatus["linkSource"] = secretId
    ? "branch_secrets"
    : legacyId
      ? "branches"
      : null;

  // Only the sync-log read failed: keep the linked truth from the branch
  // reads and report the sync state as unavailable/unknown — never as
  // "never synced", which the client rendered from a null timestamp.
  if (logRes.failed) {
    return {
      linked,
      linkSource,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastError: null,
      lastSource: null,
      syncState: "unknown",
      syncReadFailed: true,
      catalogueReady: null,
      availabilityWarning: null,
      prunedCount: null,
      skippedPruneReason: null,
      simulated: null,
      isStale: false,
      degradedReasons: ["sync_log_read_failed"],
    };
  }

  let latest: any = null;
  let latestAt = 0;
  for (const doc of (logRes.snap as any)?.docs || []) {
    const data = (typeof doc.data === "function" ? doc.data() : null) as any;
    // Scope to genuine sync rows first: a PACKAGING_FALLBACK warning (or any
    // other non-sync doc) newer than the last real sync must not mask it.
    if (!isSyncLogRow(data, branchId)) continue;
    const at = msOf(data.createdAt) || msOf(data.finishedAt) || msOf(data.startedAt);
    // Strictly-greater keeps the first row on a createdAt tie, which — after
    // the desc ordering above — is the newest; the max-scan also covers
    // shims whose orderBy is a no-op.
    if (latest === null || at > latestAt) {
      latestAt = at;
      latest = data;
    }
  }

  const rawStatus = String(latest?.status || "").toUpperCase();
  const lastSyncStatus: PetpoojaBranchStatus["lastSyncStatus"] =
    rawStatus === "COMPLETED" ? "success" : rawStatus === "FAILED" ? "failed" : null;
  const { syncState, degradedReasons } = deriveSyncState(latest);
  const errorText = nonEmpty(latest?.error);

  return {
    linked,
    linkSource,
    lastSyncAt: latestAt || null,
    lastSyncStatus,
    // Exposed for FAILED rows as before, and now also for a COMPLETED row
    // carrying an unexplained vendor message (a degraded reason) — the
    // message was previously dropped by this mapping.
    lastError: errorText || null,
    lastSource: latest?.source ? String(latest.source) : null,
    syncState,
    syncReadFailed: false,
    catalogueReady: typeof latest?.catalogueReady === "boolean" ? latest.catalogueReady : null,
    availabilityWarning: nonEmpty(latest?.availabilityWarning) || null,
    prunedCount:
      typeof latest?.prunedCount === "number" && Number.isFinite(latest.prunedCount)
        ? latest.prunedCount
        : null,
    skippedPruneReason: nonEmpty(latest?.skippedPruneReason) || null,
    simulated: typeof latest?.simulated === "boolean" ? latest.simulated : null,
    isStale: latestAt > 0 && nowMs - latestAt > PETPOOJA_SYNC_STALE_MS,
    degradedReasons,
  };
}
