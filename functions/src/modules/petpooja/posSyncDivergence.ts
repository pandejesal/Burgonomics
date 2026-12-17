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
// NOTE: the product availability derivation below deliberately mirrors
// `effectiveStockValue` (modules/products/stockVersionTrigger) instead of
// importing it — that module registers a Firestore trigger at import time,
// which this ledger module must not drag into every route that reads it.

/** Top-level collection holding one row per diverged (outlet, POS item). */
export const POS_SYNC_DIVERGENCE_COLLECTION = "pos_sync_divergences";

/**
 * Cap on the vendor/transport text kept for staff. `lastError` is rendered
 * verbatim in the menu panel, so it is bounded at the write boundary rather
 * than at every reader.
 */
export const MAX_POS_DIVERGENCE_ERROR_CHARS = 300;

/**
 * Clock-skew allowance for a client-supplied `attemptedAtMs` (#16). A device
 * clock slightly ahead of the server is normal; a stamp further in the
 * future than this is clamped to server-now so it cannot poison the
 * idempotency watermark (a far-future stamp would make every later genuine
 * attempt look "already counted" forever).
 */
export const POS_DIVERGENCE_ATTEMPT_SKEW_MS = 5 * 60 * 1000;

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
  /**
   * Desired-state generation (#16): starts at 1 and increments ONLY when
   * `wantInStock` changes. Resolve can CAS on it so a device clearing an old
   * want cannot delete a row whose target state has since flipped. Legacy
   * rows written before this field existed read as generation 1.
   */
  generation?: number;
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
  /** Desired-state generation of the row after this call (see PosSyncDivergenceRecord). */
  generation: number;
}

export interface ResolvePosSyncDivergenceInput {
  branchId: string;
  itemId: string;
  /**
   * CAS guard (#16): when present, the row is deleted ONLY if its current
   * `wantInStock` still equals this. A mismatch returns `cleared: false` +
   * `stale: true` instead of deleting another device's newer divergence.
   */
  wantInStock?: boolean;
  /**
   * CAS guard (#16): when present, the row is deleted ONLY if its current
   * generation still equals this (the generation the caller observed when it
   * decided the POS had accepted the push).
   */
  generation?: number;
}

export interface ResolvePosSyncDivergenceResult {
  branchId: string;
  itemId: string;
  /** The row existed and was removed. False for an idempotent replay. */
  cleared: boolean;
  /**
   * True when a CAS guard (want/generation) did not match, so nothing was
   * deleted. Absent on every non-CAS path (back-compatible response shape).
   */
  stale?: boolean;
  /** The row's current want, present only when `stale` (so callers can re-decide). */
  wantInStock?: boolean;
  /** The row's current generation, present only when `stale`. */
  generation?: number;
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

function unknownProductError(branchId: string, itemId: string): Error {
  const err: any = new Error(
    `No product for branch ${branchId} item ${itemId} — refusing divergence report for an unknown POS item`
  );
  err.statusCode = 400;
  err.code = "POS_DIVERGENCE_UNKNOWN_PRODUCT";
  return err;
}

function productMismatchError(message: string): Error {
  const err: any = new Error(message);
  err.statusCode = 409;
  err.code = "POS_DIVERGENCE_PRODUCT_MISMATCH";
  return err;
}

/** Desired-state generation of a stored row; legacy rows (no field) read as 1. */
function generationField(raw: unknown): number {
  const n = numberField(raw);
  return n >= 1 ? Math.floor(n) : 1;
}

/**
 * The product's effective availability under the AND rule (mirrors
 * `effectiveStockValue` in stockVersionTrigger): `undefined` when no flag is
 * a boolean (nothing asserted — the client's want then stands uncontradicted).
 */
function deriveWantInStock(product: any): boolean | undefined {
  const values = [product?.inStock, product?.isAvailable, product?.available];
  if (!values.some((value) => typeof value === "boolean")) return undefined;
  return values.every((value) => value !== false);
}

/**
 * Server-side product validation (#16): a divergence report is only as
 * trustworthy as the product it names, and the client supplies BOTH ids — so
 * the server derives them instead:
 *   - `productId` is DERIVED as `prod_{branchId}_{itemId}` (the canonical
 *     menu-sync doc id). The client-supplied spelling is accepted only as a
 *     fallback for legacy docs minted under another id, and only when the
 *     canonical doc does not exist.
 *   - the product must exist, belong to this branch, and name this POS item;
 *   - when the product asserts a stock state, the reported `wantInStock`
 *     must equal it (a report is born from a local toggle that landed BEFORE
 *     the failed push, so a contradiction means a forged or stale report).
 * Returns the DERIVED productId to store. Store-read failures propagate
 * (fail closed: an unreadable catalog must not accept reports).
 */
/** Pure product/want validation over one already-read product doc (#3). */
function validateDivergenceProductData(
  data: any,
  productId: string,
  input: {
    branchId: string;
    itemId: string;
    productId?: string;
    wantInStock: boolean;
  }
): void {
  if (!data || typeof data !== "object") {
    throw unknownProductError(input.branchId, input.itemId);
  }
  if (input.productId && input.productId !== productId) {
    throw productMismatchError(
      `productId ${input.productId} does not match the derived product ${productId} for branch ${input.branchId} item ${input.itemId}`
    );
  }
  if (data.branchId !== input.branchId) {
    throw productMismatchError(
      `product ${productId} belongs to branch ${String(data.branchId)}, not ${input.branchId} — refusing cross-branch divergence report`
    );
  }
  const vendorItemId = data.petpoojaItemId ?? data.itemId;
  if (
    vendorItemId !== undefined &&
    vendorItemId !== null &&
    String(vendorItemId) !== String(input.itemId)
  ) {
    throw productMismatchError(
      `product ${productId} names POS item ${String(vendorItemId)}, not ${input.itemId} — refusing mismatched divergence report`
    );
  }
  const derivedWant = deriveWantInStock(data);
  if (derivedWant !== undefined && derivedWant !== input.wantInStock) {
    throw productMismatchError(
      `wantInStock ${input.wantInStock} contradicts product ${productId} availability (${derivedWant}) — the local toggle this report describes has not landed or a newer toggle superseded it`
    );
  }
}

/**
 * TRANSACTIONAL product read + validation (#3 race fix): the product doc is
 * read through the SAME transaction that writes the divergence row, and the
 * wanted state is derived from that fresh read. A toggle landing between a
 * report's arrival and its commit is therefore seen by the validation that
 * gates the write — a stale want/generation can no longer persist, and a
 * report that was stale out-of-transaction but becomes correct by commit
 * time is judged at commit time. All reads precede any write (Firestore
 * transaction rule), including the legacy-alt-id fallback read.
 */
async function loadAndValidateDivergenceProductTx(
  tx: any,
  input: {
    branchId: string;
    itemId: string;
    productId?: string;
    wantInStock: boolean;
  }
): Promise<{ productId: string }> {
  const canonicalId = `prod_${input.branchId}_${input.itemId}`;
  const canonicalRef = db.collection("products").doc(canonicalId);
  const canonicalSnap = await tx.get(canonicalRef);
  let productId = canonicalId;
  let data: any = canonicalSnap?.exists ? canonicalSnap.data() : undefined;
  if (!data && input.productId && input.productId !== canonicalId) {
    // Legacy doc minted under a non-canonical id (e.g. a renumbered POS
    // item): the client-named doc is the only candidate left.
    const altRef = db.collection("products").doc(input.productId);
    const altSnap = await tx.get(altRef);
    if (altSnap?.exists) {
      data = altSnap.data();
      productId = input.productId;
    }
  }
  validateDivergenceProductData(data, productId, input);
  return { productId };
}

/**
 * Advisory collision pre-check (#16): `{branchId}_{itemId}` doc ids can
 * collide for different (branch, item) pairs. Checked BEFORE product
 * validation so a colliding second report is refused with the collision
 * code (not a confusing product mismatch) and never reaches a write. The
 * transaction re-checks authoritatively; this only preserves the error
 * identity.
 */
async function assertNoDivergenceDocCollision(
  branchId: string,
  itemId: string,
  docId: string
): Promise<void> {
  const ref = db.collection(POS_SYNC_DIVERGENCE_COLLECTION).doc(docId);
  const snap = await ref.get();
  if (!snap?.exists) return;
  const data = (snap.data() || {}) as Record<string, unknown>;
  if (data.branchId !== branchId || data.itemId !== itemId) {
    throw conflictError(
      `Divergence row ${docId} already belongs to branch ${String(data.branchId)} item ${String(data.itemId)}`
    );
  }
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

  return upsertPosSyncDivergence(input);
}

/**
 * Server-internal upsert (no staff caller): the shared core behind
 * `reportPosSyncDivergence` and the sold-out timer's restore-push failure
 * path. Identifiers/want are assumed validated by the public wrapper (the
 * timer passes ids read from the product doc itself); product validation,
 * timestamp clamping and the transactional write all run here, so an
 * internal report is held to exactly the same standard as a client one.
 */
export async function upsertPosSyncDivergence(
  input: ReportPosSyncDivergenceInput
): Promise<ReportPosSyncDivergenceResult> {
  const branchId = input.branchId;
  const itemId = input.itemId;
  const wantInStock = input.wantInStock;
  const lastError = boundedError(input.lastError);

  const docId = posSyncDivergenceDocId(branchId, itemId);
  // Collision identity first (see assertNoDivergenceDocCollision): this
  // advisory pre-check only preserves the collision error identity — the
  // transaction re-checks authoritatively below. Product validation is NOT
  // done here any more (#3): it runs inside the write transaction, against a
  // fresh transactional product read, so a toggle landing after this call
  // starts can neither sneak a stale want in nor lose a now-correct report.
  await assertNoDivergenceDocCollision(branchId, itemId, docId);

  // Clamp a far-future client clock to server-now (+ skew allowance): an
  // unclamped future stamp would poison the counted-attempt watermark.
  const nowMs = Date.now();
  let attemptedAtMs =
    typeof input.attemptedAtMs === "number" && Number.isFinite(input.attemptedAtMs)
      ? Math.floor(input.attemptedAtMs)
      : undefined;
  if (attemptedAtMs !== undefined && attemptedAtMs > nowMs + POS_DIVERGENCE_ATTEMPT_SKEW_MS) {
    attemptedAtMs = nowMs;
  }

  const ref = db.collection(POS_SYNC_DIVERGENCE_COLLECTION).doc(docId);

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

    // Fresh transactional product read + want derivation (#3), still before
    // any write: the serialization point for "does this report describe the
    // product's current availability" is this transaction, not a read taken
    // before it.
    const { productId } = await loadAndValidateDivergenceProductTx(tx, {
      branchId,
      itemId,
      productId: input.productId,
      wantInStock,
    });

    const now = FieldValue.serverTimestamp();

    if (!data) {
      tx.set(ref, {
        branchId,
        itemId,
        productId,
        wantInStock,
        attempts: 0,
        generation: 1,
        ...(lastError ? { lastError } : {}),
        createdAt: now,
        updatedAt: now,
      });
      return {
        branchId,
        itemId,
        wantInStock,
        attempts: 0,
        created: true,
        reused: false,
        generation: 1,
      };
    }

    const currentAttempts = Math.max(0, Math.floor(numberField(data.attempts)));
    const currentGeneration = generationField(data.generation);
    const recordedAttemptAt = Math.floor(numberField(data.lastAttemptAtMs));
    // Counted only if it is NEWER than the attempt already on the row, so a
    // replayed report (apiRequest retries, two devices seeing one failure)
    // does not inflate the counter.
    const countsAttempt = attemptedAtMs !== undefined && attemptedAtMs > recordedAttemptAt;
    const stateChanged = data.wantInStock !== wantInStock;
    const errorChanged = lastError !== undefined && data.lastError !== lastError;
    const productAdded = data.productId !== productId;
    // Backfill the generation on legacy rows even when nothing else moved —
    // no: a pure replay must write NOTHING (see the reused return below), so
    // generation backfill rides on any real change instead.
    const generation = stateChanged ? currentGeneration + 1 : currentGeneration;

    if (!countsAttempt && !stateChanged && !errorChanged && !productAdded) {
      return {
        branchId,
        itemId,
        wantInStock,
        attempts: currentAttempts,
        created: false,
        reused: true,
        generation: currentGeneration,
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
        generation,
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
      generation,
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
  input: ResolvePosSyncDivergenceInput,
  caller?: StaffCaller
): Promise<ResolvePosSyncDivergenceResult> {
  const branchId = input?.branchId;
  const itemId = input?.itemId;
  assertSafeIdentifier(branchId, "branchId");
  assertSafeIdentifier(itemId, "itemId");
  if (input?.wantInStock !== undefined && typeof input.wantInStock !== "boolean") {
    const err: any = new Error("Invalid wantInStock: a boolean is required when present");
    err.statusCode = 400;
    throw err;
  }
  if (
    input?.generation !== undefined &&
    (typeof input.generation !== "number" ||
      !Number.isFinite(input.generation) ||
      Math.floor(input.generation) !== input.generation ||
      input.generation < 1)
  ) {
    const err: any = new Error("Invalid generation: a positive integer is required when present");
    err.statusCode = 400;
    throw err;
  }

  assertBranchAccess(caller, branchId);

  return clearPosSyncDivergenceCore(input);
}

/**
 * The transactional clear behind `resolvePosSyncDivergence` and the
 * server-internal reconciliation path. With no CAS fields this is exactly
 * the historical behavior (delete if present, absent row is a success). With
 * CAS fields (#16) a want/generation mismatch deletes NOTHING and answers
 * `stale: true` with the row's current want+generation, so the caller can
 * re-decide against the newer divergence instead of erasing it.
 */
async function clearPosSyncDivergenceCore(
  input: ResolvePosSyncDivergenceInput
): Promise<ResolvePosSyncDivergenceResult> {
  const { branchId, itemId } = input;
  const docId = posSyncDivergenceDocId(branchId, itemId);
  const ref = db.collection(POS_SYNC_DIVERGENCE_COLLECTION).doc(docId);

  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { branchId, itemId, cleared: false };
    const data = (snap.data() || {}) as Record<string, unknown>;
    // Same collision guard as the report path: never delete a row that proves
    // it belongs to a different (outlet, item) pair.
    if (data.branchId !== branchId || data.itemId !== itemId) {
      throw conflictError(
        `Divergence row ${docId} already belongs to branch ${String(data.branchId)} item ${String(data.itemId)}`
      );
    }
    const generation = generationField(data.generation);
    const wantMatches =
      input.wantInStock === undefined || data.wantInStock === input.wantInStock;
    const generationMatches = input.generation === undefined || generation === input.generation;
    if (!wantMatches || !generationMatches) {
      return {
        branchId,
        itemId,
        cleared: false,
        stale: true,
        wantInStock: typeof data.wantInStock === "boolean" ? data.wantInStock : undefined,
        generation,
      };
    }
    if (typeof tx.delete === "function") {
      tx.delete(ref);
    } else if (typeof (ref as any).delete === "function") {
      await (ref as any).delete();
    } else {
      // A transaction double without delete cannot clear the row; report not
      // cleared rather than pretending. Real Firestore always has tx.delete.
      return { branchId, itemId, cleared: false };
    }
    return { branchId, itemId, cleared: true };
  });
}

/**
 * Server-internal reconciliation (#16): clear a divergence because the POS
 * itself now agrees with local stock — the inbound stock webhook applied (or
 * found unchanged) the toggle, or the sold-out timer's restore push was
 * accepted. No staff caller; the callers are server paths acting on verified
 * state. Unconditional (no CAS): the POS-acknowledged state IS the local
 * state now, so any pending row for the item is obsolete by construction.
 * Returns the resolve result; store errors propagate for the caller to log
 * (reconciliation must never fail the webhook/restore that triggered it).
 */
export async function clearPosSyncDivergenceServer(
  branchId: string,
  itemId: string
): Promise<ResolvePosSyncDivergenceResult> {
  assertSafeIdentifier(branchId, "branchId");
  assertSafeIdentifier(itemId, "itemId");
  return clearPosSyncDivergenceCore({ branchId, itemId });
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

/**
 * The directional sibling of `loadPendingPosSyncDivergenceItemIds` (#16):
 * itemId -> `wantInStock` for this branch's pending rows. The menu sync
 * fences BOTH directions against the want — a feed verdict OPPOSITE to the
 * want predates the failed push and must not overwrite local stock (vendor
 * `1` resurrecting a staff 86, or vendor `0` undoing a staff re-list). Rows
 * whose want is not a boolean cannot fence a direction and are skipped.
 * Same double branch-filtering as the Set loader above.
 */
export async function loadPendingPosSyncDivergenceWantMap(
  branchId: string
): Promise<Map<string, boolean>> {
  const snap = await db
    .collection(POS_SYNC_DIVERGENCE_COLLECTION)
    .where("branchId", "==", branchId)
    .get();
  const wants = new Map<string, boolean>();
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
    if (itemId && typeof data.wantInStock === "boolean") {
      wants.set(itemId, data.wantInStock);
    }
  }
  return wants;
}
