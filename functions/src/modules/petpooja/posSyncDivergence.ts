/**
 * POS-stock divergence ledger — server-owned, one doc per (outlet, POS item).
 *
 * Why this exists
 * ---------------
 * The 86 flow is Firestore-first: the customer app stops selling an item the
 * moment the product write lands, and the Petpooja push is best-effort after it.
 * That ordering is right — app truth must not wait on a vendor — but a failed
 * push leaves a real disagreement: the app has 86'd an item the physical POS
 * keeps selling (or re-listed one the POS still hides).
 *
 * The Partner app used to record that in a DEVICE-LOCAL ledger. That is enough
 * to survive a reload, and not enough for anything else: the divergence is
 * invisible to the other two tills, the KDS tablet and the owner's phone at the
 * same outlet, so only the device that happened to make the failed call ever
 * offered a retry. This collection is the single record every device reads.
 *
 * Who may write it
 * ----------------
 * NOBODY on the client. `firestore.rules` grants staff a branch-scoped READ
 * (they already read the same class of operational state on `orders`) and denies
 * every create/update/delete, so the only writers are the two routes in
 * `index.ts` (/pos-sync/divergences/report and /resolve) running through the
 * Admin SDK. A divergence drives a real vendor call from a staff screen; a
 * client that could forge one could aim a "retry" at any POS item.
 *
 * Identity
 * --------
 * Doc id is `{branchId}_{itemId}` and `itemId` is the PETPOOJA item id — the
 * only id the vendor understands, and the id a retry must re-push. The optional
 * `productId` is stored purely so the menu screen can render a name without
 * reverse-mapping the catalog; it is never used as a key.
 *
 * Idempotency
 * -----------
 * Reporting is retried by `apiRequest` on transient statuses, so the write must
 * be replay-safe in both directions:
 *  - a report that changes nothing (same wanted state, same error, no new
 *    attempt) writes nothing and answers `reused: true`;
 *  - `attempts` counts FAILED RETRIES, and a retry is counted only when its
 *    `attemptedAtMs` is newer than the attempt already recorded. Two devices
 *    replaying the same failed press therefore count it once.
 */

import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { assertBranchAccess, type StaffCaller } from "../../core/middleware";
import { isSafeDocId } from "../../core/security";

/** Top-level collection holding one row per diverged (outlet, POS item). */
export const POS_SYNC_DIVERGENCE_COLLECTION = "pos_sync_divergences";

/**
 * Cap on the vendor/transport text kept for staff. `lastError` is rendered
 * verbatim in the menu panel, so it is bounded at the write boundary rather
 * than at every reader.
 */
export const MAX_POS_DIVERGENCE_ERROR_CHARS = 300;

/** One row of the server ledger, as the Partner app consumes it. */
export interface PosSyncDivergenceRecord {
  branchId: string;
  /** Petpooja item id — the key and the retry target. */
  itemId: string;
  /** Firestore `products` doc id, for menu-name rendering only. */
  productId?: string;
  /** The state the POS must end up in. */
  wantInStock: boolean;
  /** Failed retries counted since the divergence was first seen (0 = none). */
  attempts: number;
  /** Newest vendor/transport error, bounded. */
  lastError?: string;
  /** Epoch ms of the newest counted attempt (idempotency watermark). */
  lastAttemptAtMs?: number;
}

export interface ReportPosSyncDivergenceInput {
  branchId: string;
  itemId: string;
  productId?: string;
  wantInStock: boolean;
  lastError?: string;
  /**
   * Epoch ms of the failed attempt this report represents. Omitted for the
   * FIRST failed push (nothing is counted — `attempts` counts retries), present
   * for a retry that failed again.
   */
  attemptedAtMs?: number;
}

export interface ReportPosSyncDivergenceResult {
  branchId: string;
  itemId: string;
  wantInStock: boolean;
  attempts: number;
  /** The row did not exist before this call. */
  created: boolean;
  /** This call changed nothing (an idempotent replay). */
  reused: boolean;
}

export interface ResolvePosSyncDivergenceResult {
  branchId: string;
  itemId: string;
  /** The row existed and was removed. False for an idempotent replay. */
  cleared: boolean;
}

/**
 * Deterministic row id. Kept readable (`branch_one_7532306`) so an operator
 * reading the console can identify a row without a lookup.
 */
export function posSyncDivergenceDocId(branchId: string, itemId: string): string {
  return `${branchId}_${itemId}`;
}

/** Numeric read of a possibly-serverTimestamp field. */
function numberField(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof (raw as { toMillis?: unknown }).toMillis === "function") {
    const ms = Number((raw as { toMillis: () => number }).toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/**
 * Bounded text for the staff-visible reason. Truncated, never dropped: an
 * over-long vendor body must not erase the fact that the last retry failed.
 */
function boundedError(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined;
  const trimmed = message.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_POS_DIVERGENCE_ERROR_CHARS
    ? trimmed.slice(0, MAX_POS_DIVERGENCE_ERROR_CHARS)
    : trimmed;
}

/** Refuses an identifier that cannot be a Firestore doc-id component. */
function assertSafeIdentifier(value: unknown, field: string): asserts value is string {
  if (!isSafeDocId(value)) {
    const err: any = new Error(
      `Invalid ${field}: expected 1-128 characters of [A-Za-z0-9_-]`
    );
    err.statusCode = 400;
    throw err;
  }
}

function conflictError(message: string): Error {
  const err: any = new Error(message);
  err.statusCode = 409;
  err.code = "POS_DIVERGENCE_ID_COLLISION";
  return err;
}

/**
 * Records (or refreshes) one divergence. Branch-scoped: `assertBranchAccess`
 * refuses a caller acting on an outlet outside its own branches, so a staff
 * member cannot plant a row — and therefore a retry row — on another outlet.
 */
export async function reportPosSyncDivergence(
  input: ReportPosSyncDivergenceInput,
  caller?: StaffCaller
): Promise<ReportPosSyncDivergenceResult> {
  const branchId = input?.branchId;
  const itemId = input?.itemId;
  assertSafeIdentifier(branchId, "branchId");
  assertSafeIdentifier(itemId, "itemId");
  if (typeof input?.wantInStock !== "boolean") {
    const err: any = new Error("Invalid wantInStock: a boolean is required");
    err.statusCode = 400;
    throw err;
  }
  if (input.productId !== undefined && !isSafeDocId(input.productId)) {
    const err: any = new Error("Invalid productId: expected 1-128 characters of [A-Za-z0-9_-]");
    err.statusCode = 400;
    throw err;
  }

  // Staff boundary: branch-A staff cannot report on branch B.
  assertBranchAccess(caller, branchId);

  const docId = posSyncDivergenceDocId(branchId, itemId);
  const ref = db.collection(POS_SYNC_DIVERGENCE_COLLECTION).doc(docId);
  const wantInStock = input.wantInStock;
  const lastError = boundedError(input.lastError);
  const attemptedAtMs =
    typeof input.attemptedAtMs === "number" && Number.isFinite(input.attemptedAtMs)
      ? Math.floor(input.attemptedAtMs)
      : undefined;
  const productId = input.productId;

  const outcome: ReportPosSyncDivergenceResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? (snap.data() as Record<string, unknown>) : undefined;

    // A doc id is `{branchId}_{itemId}`: two DIFFERENT pairs whose ids contain
    // the separator could derive the same row. Refuse loudly instead of folding
    // one outlet's divergence into another's — a silent merge here would both
    // lose the first outlet's retry row and rewrite the second's target state.
    if (data && (data.branchId !== branchId || data.itemId !== itemId)) {
      throw conflictError(
        `Divergence row ${docId} already belongs to branch ${String(data.branchId)} item ${String(data.itemId)}`
      );
    }

    const now = FieldValue.serverTimestamp();

    if (!data) {
      tx.set(ref, {
        branchId,
        itemId,
        ...(productId ? { productId } : {}),
        wantInStock,
        attempts: 0,
        ...(lastError ? { lastError } : {}),
        createdAt: now,
        updatedAt: now,
      });
      return { branchId, itemId, wantInStock, attempts: 0, created: true, reused: false };
    }

    const currentAttempts = Math.max(0, Math.floor(numberField(data.attempts)));
    const recordedAttemptAt = Math.floor(numberField(data.lastAttemptAtMs));
    // Counted only if it is NEWER than the attempt already on the row, so a
    // replayed report (apiRequest retries, two devices seeing one failure)
    // does not inflate the counter.
    const countsAttempt = attemptedAtMs !== undefined && attemptedAtMs > recordedAttemptAt;
    const stateChanged = data.wantInStock !== wantInStock;
    const errorChanged = lastError !== undefined && data.lastError !== lastError;
    const productAdded = !!productId && data.productId !== productId;

    if (!countsAttempt && !stateChanged && !errorChanged && !productAdded) {
      return {
        branchId,
        itemId,
        wantInStock,
        attempts: currentAttempts,
        created: false,
        reused: true,
      };
    }

    const attempts = countsAttempt ? currentAttempts + 1 : currentAttempts;
    tx.set(
      ref,
      {
        branchId,
        itemId,
        ...(productAdded ? { productId } : {}),
        wantInStock,
        attempts,
        ...(countsAttempt ? { lastAttemptAtMs: attemptedAtMs } : {}),
        // A newer failure reason replaces the old one; an absent one keeps it,
        // so a retry that failed without a message does not blank the context.
        ...(lastError ? { lastError } : {}),
        updatedAt: now,
      },
      { merge: true }
    );
    return {
      branchId,
      itemId,
      wantInStock,
      attempts,
      created: false,
      reused: false,
    };
  });

  return outcome;
}

/**
 * Clears one divergence after the POS accepted the push. Deleting an absent row
 * is a success (`cleared: false`) — every device at the outlet retries
 * independently, and the second one must not see an error for a row its peer
 * already cleared.
 */
export async function resolvePosSyncDivergence(
  input: { branchId: string; itemId: string },
  caller?: StaffCaller
): Promise<ResolvePosSyncDivergenceResult> {
  const branchId = input?.branchId;
  const itemId = input?.itemId;
  assertSafeIdentifier(branchId, "branchId");
  assertSafeIdentifier(itemId, "itemId");

  assertBranchAccess(caller, branchId);

  const docId = posSyncDivergenceDocId(branchId, itemId);
  const ref = db.collection(POS_SYNC_DIVERGENCE_COLLECTION).doc(docId);

  const cleared = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const data = (snap.data() || {}) as Record<string, unknown>;
    // Same collision guard as the report path: never delete a row that proves
    // it belongs to a different (outlet, item) pair.
    if (data.branchId !== branchId || data.itemId !== itemId) {
      throw conflictError(
        `Divergence row ${docId} already belongs to branch ${String(data.branchId)} item ${String(data.itemId)}`
      );
    }
    tx.delete(ref);
    return true;
  });

  return { branchId, itemId, cleared };
}

/**
 * Loads this branch's PENDING divergences once per menu sync: the Petpooja
 * item ids whose local stock state has NOT yet been accepted by the POS.
 *
 * Presence IS the pending state — `resolvePosSyncDivergence` deletes the row
 * when the POS accepts the push, so every row still in the collection is
 * pending by construction. The menu sync uses this set to refuse the vendor
 * feed's `in_stock` verdict for those ids: the feed predates the POS push
 * that created the divergence, so its explicit `in_stock=1` would resurrect
 * a staff 86 the POS has not been told about yet.
 *
 * Filtered twice on purpose: the query scopes to the branch, and each row's
 * own `branchId` is re-checked client-side, so a row belonging to another
 * outlet can never fence this branch's stock.
 */
export async function loadPendingPosSyncDivergenceItemIds(
  branchId: string
): Promise<Set<string>> {
  const snap = await db
    .collection(POS_SYNC_DIVERGENCE_COLLECTION)
    .where("branchId", "==", branchId)
    .get();
  const itemIds = new Set<string>();
  for (const doc of snap?.docs || []) {
    const data: any =
      typeof doc?.data === "function" ? doc.data() : (doc as any)?.data;
    if (!data || typeof data !== "object") continue;
    if (data.branchId !== branchId) continue;
    const itemId =
      data.itemId !== undefined && data.itemId !== null && String(data.itemId) !== ""
        ? String(data.itemId)
        : doc?.id && String(doc.id).startsWith(`${branchId}_`)
          ? String(doc.id).slice(branchId.length + 1)
          : "";
    if (itemId) itemIds.add(itemId);
  }
  return itemIds;
}
