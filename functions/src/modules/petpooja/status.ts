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
export async function getPetpoojaBranchStatus(branchId: string): Promise<PetpoojaBranchStatus> {
  const [secretSnap, branchSnap, logSnap] = await Promise.all([
    db.collection("branch_secrets").doc(branchId).get().catch(() => null),
    db.collection("branches").doc(branchId).get().catch(() => null),
    db
      .collection("petpooja_sync_logs")
      .where("storeId", "==", branchId)
      .limit(20)
      .get()
      .catch(() => null),
  ]);

  const secretId = nonEmpty((secretSnap?.data() as any)?.petpoojaStoreId);
  const legacyId = nonEmpty((branchSnap?.data() as any)?.petpoojaStoreId);
  const linked = Boolean(secretId || legacyId);

  let latest: any = null;
  let latestAt = 0;
  for (const doc of logSnap?.docs || []) {
    const data = (typeof doc.data === "function" ? doc.data() : null) as any;
    if (!data) continue;
    const at = msOf(data.createdAt) || msOf(data.finishedAt) || msOf(data.startedAt);
    if (at >= latestAt) {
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
