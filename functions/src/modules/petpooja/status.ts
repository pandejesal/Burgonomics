import { db } from "../../core/firebase";

export interface PetpoojaBranchStatus {
  /** A POS outlet id is recorded for this branch (secret or legacy field). */
  linked: boolean;
  /** Where the link came from, so the console can warn on legacy rows. */
  linkSource: "branch_secrets" | "branches" | null;
  lastSyncAt: number | null;
  lastSyncStatus: "success" | "failed" | null;
  lastError: string | null;
  lastSource: string | null;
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
 * session, so it said "Unknown" on every reload even when the outlet was linked
 * and had synced minutes earlier. This reads the durable link and the newest
 * `petpooja_sync_logs` row for the branch.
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

export async function getPetpoojaBranchStatus(branchId: string): Promise<PetpoojaBranchStatus> {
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

  const [secretSnap, branchSnap, logSnap] = await Promise.all([
    db.collection("branch_secrets").doc(branchId).get().catch(() => null),
    db.collection("branches").doc(branchId).get().catch(() => null),
    limitedLogQuery.get().catch(() => null),
  ]);

  const secretId = nonEmpty((secretSnap?.data() as any)?.petpoojaStoreId);
  const legacyId = nonEmpty((branchSnap?.data() as any)?.petpoojaStoreId);
  const linked = Boolean(secretId || legacyId);

  let latest: any = null;
  let latestAt = 0;
  for (const doc of logSnap?.docs || []) {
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

  return {
    linked,
    linkSource: secretId ? "branch_secrets" : legacyId ? "branches" : null,
    lastSyncAt: latestAt || null,
    lastSyncStatus,
    lastError: lastSyncStatus === "failed" ? String(latest?.error || "") || null : null,
    lastSource: latest?.source ? String(latest.source) : null,
  };
}
