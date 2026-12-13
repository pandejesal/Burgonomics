import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";

/**
 * Private homes for the two outlet identifiers that currently sit on the
 * anonymously-readable `stores/{id}` and `admin_stores/{id}` documents.
 *
 * Phase 1 is additive: the public fields stay in place and every server reader
 * uses `resolveStoreOutletIds` (private first, public fallback), so behaviour is
 * identical today. Phase 2 can delete the public fields and point the clients at
 * the replacement endpoints without a reader ever seeing a link disappear.
 *
 * No value is ever logged: the restId is an outlet credential and the branchId
 * is a tenant identifier. Only field NAMES and document ids appear in logs.
 */
export const ADMIN_STORES_PRIVATE = "admin_stores_private";
export const BRANCH_SECRETS_COLLECTION = "branch_secrets";
export const BRANCH_LINK_FIELD = "partnerBranchId";
export const REST_ID_FIELD = "petpoojaRestId";

export type OutletIdKind = "branchId" | "restId";
export type OutletIdSource = "private" | "public" | "none";

export interface StoreOutletIds {
  branchId?: string;
  restId?: string;
}

export interface ResolvedStoreOutletIds extends StoreOutletIds {
  branchSource: OutletIdSource;
  restSource: OutletIdSource;
  /** Whether the private document existed (even if it carried no usable ids). */
  privateFound: boolean;
  /** True when a divergent private copy was repaired during this read. */
  refreshedPrivateCopy: boolean;
}

/** A transaction or a Firestore instance: both expose `get`, and both expose `set`. */
export interface FirestoreDocReader {
  get(reference: any): Promise<any>;
}

export interface FirestoreDocWriter {
  set(reference: any, data: Record<string, unknown>, options?: { merge?: boolean }): Promise<any>;
}

export interface MirrorOptions {
  /** Known branchId, when the caller resolved one before the write. */
  branchId?: string;
  reader?: FirestoreDocReader;
  writer?: FirestoreDocWriter;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Firestore delete sentinel. Real SDKs always expose `FieldValue.delete()`;
 * the fallback mirrors couponAuthority for test doubles that omit it, so a
 * clear is still an explicit, recognisable patch entry instead of a crash.
 */
function deleteSentinel(): unknown {
  const fieldValue: any = FieldValue as any;
  if (fieldValue && typeof fieldValue.delete === "function") return fieldValue.delete();
  return { __fieldDelete: true };
}

/** A field explicitly set to "" / whitespace / null / undefined is a CLEAR, not an absent field. */
function isExplicitClearValue(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "")
  );
}

type OutletFieldState =
  | { kind: "value"; value: string }
  | { kind: "clear" }
  | { kind: "absent" };

/**
 * Distinguishes the three states a caller/trigger snapshot can carry:
 * a usable value, an EXPLICIT clear (key present but empty), and ABSENT
 * (key missing — e.g. an already-migrated doc, which must never wipe the
 * private copy). Malformed non-string values are treated as absent, matching
 * `readOutletIdFields`.
 */
function outletFieldState(
  doc: Record<string, unknown> | null,
  field: string
): OutletFieldState {
  if (!doc || !(field in doc)) return { kind: "absent" };
  const value = nonEmptyString(doc[field]);
  if (value) return { kind: "value", value };
  if (isExplicitClearValue(doc[field])) return { kind: "clear" };
  return { kind: "absent" };
}

/** Reads only the two moved fields from any store-shaped document. */
export function readOutletIdFields(data: unknown): StoreOutletIds {
  const doc = asRecord(data);
  if (!doc) return {};
  return {
    branchId: nonEmptyString(doc[BRANCH_LINK_FIELD]),
    restId: nonEmptyString(doc[REST_ID_FIELD]),
  };
}

/**
 * Loads the private copy. A failed or missing read is NOT an unlinked outlet:
 * callers fall back to the public field while it still exists. The error is
 * reported without identifiers, because Firestore messages can echo documents.
 */
export async function loadPrivateStoreOutletIds(
  storeId: string,
  reader?: FirestoreDocReader
): Promise<{ ids: StoreOutletIds; found: boolean }> {
  if (!nonEmptyString(storeId)) return { ids: {}, found: false };
  try {
    const ref = db.collection(ADMIN_STORES_PRIVATE).doc(storeId);
    const snap = reader ? await reader.get(ref) : await ref.get();
    if (!snap?.exists) return { ids: {}, found: false };
    return { ids: readOutletIdFields(snap.data?.()), found: true };
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    console.warn(
      `[OutletIds] private read failed storeId=${JSON.stringify(storeId)} code=${JSON.stringify(
        typeof code === "string" ? code : "UNKNOWN"
      )}`
    );
    return { ids: {}, found: false };
  }
}

/**
 * THE server read path for an outlet link: private copy first, public field as
 * a fallback during the migration.
 *
 * Staleness rule: while BOTH copies carry a value, a disagreement means the
 * public document advanced (usually because the mirror trigger was retried or
 * a direct write raced it). The FRESH PUBLIC value wins for that field, and a
 * direct reader repairs the private copy inline. Transaction readers return
 * the fresh value but leave the repair to the retrying trigger, so no write is
 * issued outside their transaction. Field values are never logged.
 */
export async function resolveStoreOutletIds(
  storeId: string,
  publicDoc?: unknown,
  reader?: FirestoreDocReader,
  writer?: FirestoreDocWriter
): Promise<ResolvedStoreOutletIds> {
  const { ids: privateIds, found } = await loadPrivateStoreOutletIds(storeId, reader);
  const publicIds = readOutletIdFields(publicDoc);
  const publicRecord = asRecord(publicDoc);
  // An explicit public clear ("" / null) is FRESHER than a surviving private
  // value: without this, the private-first read resurrects an unlinked outlet
  // forever. An ABSENT public field is not a clear (migrated docs omit it).
  const branchClearedPublicly = outletFieldState(publicRecord, BRANCH_LINK_FIELD).kind === "clear";
  const restClearedPublicly = outletFieldState(publicRecord, REST_ID_FIELD).kind === "clear";
  const branchStale = Boolean(
    (privateIds.branchId && publicIds.branchId && privateIds.branchId !== publicIds.branchId) ||
      (branchClearedPublicly && privateIds.branchId)
  );
  const restStale = Boolean(
    (privateIds.restId && publicIds.restId && privateIds.restId !== publicIds.restId) ||
      (restClearedPublicly && privateIds.restId)
  );
  let refreshedPrivateCopy = false;

  if (branchStale || restStale) {
    const fields = [branchStale && BRANCH_LINK_FIELD, restStale && REST_ID_FIELD]
      .filter(Boolean)
      .join(",");
    console.warn(`[OutletIds] stale private copy storeId=${JSON.stringify(storeId)} fields=${fields}`);
    if (writer || !reader) {
      try {
        await mirrorStoreOutletIds(storeId, publicDoc, {
          branchId: publicIds.branchId ?? privateIds.branchId,
          reader,
          writer,
        });
        refreshedPrivateCopy = true;
      } catch (err: unknown) {
        // A failed repair must NOT leave the caller on the stale value: the
        // public answer is still returned, and the trigger retries the mirror.
        const code = (err as { code?: unknown } | null)?.code;
        console.warn(
          `[OutletIds] stale-copy repair failed storeId=${JSON.stringify(storeId)} code=${JSON.stringify(
            typeof code === "string" ? code : "UNKNOWN"
          )}`
        );
      }
    }
  }

  const branchId = branchClearedPublicly
    ? undefined
    : branchStale
      ? publicIds.branchId
      : privateIds.branchId ?? publicIds.branchId;
  const restId = restClearedPublicly
    ? undefined
    : restStale
      ? publicIds.restId
      : privateIds.restId ?? publicIds.restId;
  return {
    branchId,
    restId,
    branchSource: branchClearedPublicly
      ? "none"
      : branchStale
        ? "public"
        : privateIds.branchId
          ? "private"
          : publicIds.branchId
            ? "public"
            : "none",
    restSource: restClearedPublicly
      ? "none"
      : restStale
        ? "public"
        : privateIds.restId
          ? "private"
          : publicIds.restId
            ? "public"
            : "none",
    privateFound: found,
    refreshedPrivateCopy,
  };
}

/**
 * Reverse lookup on the PRIVATE collection. Returns document ids only, never
 * the identifier values; callers still read the storefront to decide whether a
 * hit is a live outlet. A failed lookup degrades to the caller's public query.
 */
export async function findStoreIdsByPrivateOutletId(
  kind: OutletIdKind,
  value: string,
  reader?: FirestoreDocReader
): Promise<string[]> {
  const wanted = nonEmptyString(value);
  if (!wanted) return [];
  const col = db?.collection?.(ADMIN_STORES_PRIVATE) as any;
  if (!col || typeof col.where !== "function") return [];
  const field = kind === "branchId" ? BRANCH_LINK_FIELD : REST_ID_FIELD;
  try {
    const query = col.where(field, "==", wanted).limit(5);
    const snap = reader ? await reader.get(query) : await query.get();
    return (snap?.docs || [])
      .map((doc: any) => (doc?.id ? String(doc.id) : ""))
      .filter((id: string) => Boolean(id));
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    console.warn(
      `[OutletIds] private reverse lookup failed field=${field} code=${JSON.stringify(
        typeof code === "string" ? code : "UNKNOWN"
      )}`
    );
    return [];
  }
}

/**
 * Merge patch for `admin_stores_private/{storeId}`.
 *
 * A field PRESENT but empty/null produces a `FieldValue.delete()` sentinel so
 * an unlink/rotation actually propagates (a merge-set with the key omitted
 * would leave the old credential in place). A field ABSENT from the document
 * produces no key at all, so an already-migrated public doc cannot wipe the
 * private copy it no longer carries.
 */
export function privateOutletIdPatch(data: unknown): Record<string, unknown> {
  const doc = asRecord(data);
  const patch: Record<string, unknown> = {};
  for (const field of [BRANCH_LINK_FIELD, REST_ID_FIELD]) {
    const state = outletFieldState(doc, field);
    if (state.kind === "value") patch[field] = state.value;
    else if (state.kind === "clear") patch[field] = deleteSentinel();
  }
  return patch;
}

/** Merge patch for `branch_secrets/{branchId}` (the restId half only). Explicit clears delete. */
export function branchSecretRestIdPatch(data: unknown): Record<string, unknown> {
  const state = outletFieldState(asRecord(data), REST_ID_FIELD);
  if (state.kind === "value") return { [REST_ID_FIELD]: state.value };
  if (state.kind === "clear") return { [REST_ID_FIELD]: deleteSentinel() };
  return {};
}

/**
 * Best-effort fresh read of the two public collections. Only used as evidence
 * for the out-of-order guard; a missing/unreadable doc yields no evidence and
 * the caller's snapshot is trusted (preserving tx/script callers whose public
 * doc is stubbed or not yet committed).
 */
async function loadCurrentPublicOutletStates(
  storeId: string
): Promise<Record<string, OutletFieldState[]>> {
  const evidence: Record<string, OutletFieldState[]> = {
    [BRANCH_LINK_FIELD]: [],
    [REST_ID_FIELD]: [],
  };
  if (!db || typeof db.collection !== "function") return evidence;
  for (const collection of ["stores", "admin_stores"]) {
    try {
      const ref = db.collection(collection).doc(storeId);
      if (!ref || typeof ref.get !== "function") continue;
      const snap = await ref.get();
      if (!snap?.exists) continue;
      const doc = asRecord(snap.data?.());
      if (!doc) continue;
      for (const field of [BRANCH_LINK_FIELD, REST_ID_FIELD]) {
        const state = outletFieldState(doc, field);
        if (state.kind !== "absent") evidence[field].push(state);
      }
    } catch {
      // No evidence: fall through and trust the caller's snapshot.
    }
  }
  return evidence;
}

/**
 * Writes BOTH private copies for one store document. With a transaction reader
 * and writer the copies land atomically with the public write; the default is a
 * direct merge for triggers and scripts.
 *
 * Explicit clears (field present but ""/null) propagate as delete sentinels to
 * `admin_stores_private/{storeId}` AND to `branch_secrets/{branchId}` — a
 * branch rotation additionally deletes the restId from the PREVIOUS branch's
 * secret doc, so unlink/rotation never leaves the old credential behind.
 * Absent fields write nothing, so an already-migrated public doc cannot wipe
 * (or invent) a private copy.
 *
 * Out-of-order guard: trigger retries can deliver an older snapshot after a
 * newer one already landed. On the non-transactional path (no reader — the
 * trigger/script path) a field whose incoming state disagrees with a CURRENT
 * public value is dropped instead of resurrecting the stale credential.
 * Transactional callers skip this check: they resolved the snapshot inside
 * their transaction (Firestore serialises via the reads below, and the public
 * write has not committed yet, so the pre-tx public doc is not evidence).
 * All reads happen before any write, as Firestore transactions require.
 */
export async function mirrorStoreOutletIds(
  storeId: string,
  data: unknown,
  options: MirrorOptions = {}
): Promise<string[]> {
  // A Firestore instance has no `set` of its own: wrap its document refs when
  // no transaction/writer was supplied. Without this the default path silently
  // wrote NOTHING, which is exactly the stale-copy bug this module prevents.
  const writer: FirestoreDocWriter | null = options.writer
    ? options.writer
    : db && typeof db.collection === "function"
      ? { set: (reference: any, data: any, options?: { merge?: boolean }) => reference.set(data, options) }
      : null;
  if (!nonEmptyString(storeId) || !writer || typeof writer.set !== "function") return [];
  const source = asRecord(data);
  if (!source) return [];

  const branchState = outletFieldState(source, BRANCH_LINK_FIELD);
  const restState = outletFieldState(source, REST_ID_FIELD);
  if (branchState.kind === "absent" && restState.kind === "absent") return [];

  // --- Reads first (tx-safe): previous private link + freshness evidence. ---
  const previousPrivate = (await loadPrivateStoreOutletIds(storeId, options.reader)).ids;
  const previousBranchId = previousPrivate.branchId;
  const callerBranchId = nonEmptyString(options.branchId);

  let effectiveBranch: OutletFieldState = branchState;
  let effectiveRest: OutletFieldState = restState;
  if (!options.reader) {
    const evidence = await loadCurrentPublicOutletStates(storeId);
    const isStale = (field: string, incoming: OutletFieldState): boolean =>
      evidence[field].some((current) => {
        if (incoming.kind === "value") {
          return current.kind === "clear" || (current.kind === "value" && current.value !== incoming.value);
        }
        if (incoming.kind === "clear") return current.kind === "value";
        return false;
      });
    if (isStale(BRANCH_LINK_FIELD, effectiveBranch)) effectiveBranch = { kind: "absent" };
    if (isStale(REST_ID_FIELD, effectiveRest)) effectiveRest = { kind: "absent" };
  }

  // --- Target branch for the restId half, and any previous-branch cleanup. ---
  const intendedBranchId =
    effectiveBranch.kind === "value"
      ? effectiveBranch.value
      : effectiveBranch.kind === "clear"
        ? undefined
        : (callerBranchId ?? previousBranchId);
  const rotatedAwayBranchId =
    previousBranchId && intendedBranchId && previousBranchId !== intendedBranchId
      ? previousBranchId
      : undefined;

  const branchSecretWrites = new Map<string, Record<string, unknown>>();
  const queueRestDelete = (branchId: string | undefined) => {
    if (!branchId) return;
    const patch = branchSecretWrites.get(branchId) ?? {};
    patch[REST_ID_FIELD] = deleteSentinel();
    branchSecretWrites.set(branchId, patch);
  };

  if (effectiveRest.kind === "value") {
    // Rotation: strip the credential from the branch it used to live on.
    queueRestDelete(rotatedAwayBranchId);
    if (intendedBranchId) {
      branchSecretWrites.set(intendedBranchId, { [REST_ID_FIELD]: effectiveRest.value });
    }
  } else if (effectiveRest.kind === "clear") {
    queueRestDelete(rotatedAwayBranchId);
    queueRestDelete(intendedBranchId ?? previousBranchId ?? callerBranchId);
  } else if (effectiveBranch.kind === "clear") {
    // Branch-only unlink: the restId must die with the link even though the
    // caller did not re-send it.
    queueRestDelete(previousBranchId ?? callerBranchId);
  }

  // --- Writes. ---
  const paths: string[] = [];
  const privatePatch = privateOutletIdPatch(source);
  // Drop any field the freshness guard rejected.
  if (effectiveBranch.kind === "absent") delete privatePatch[BRANCH_LINK_FIELD];
  if (effectiveRest.kind === "absent") delete privatePatch[REST_ID_FIELD];

  if (Object.keys(privatePatch).length > 0) {
    await writer.set(db.collection(ADMIN_STORES_PRIVATE).doc(storeId), privatePatch, { merge: true });
    paths.push(`${ADMIN_STORES_PRIVATE}/${storeId}`);
  }
  for (const [branchId, patch] of branchSecretWrites) {
    await writer.set(db.collection(BRANCH_SECRETS_COLLECTION).doc(branchId), patch, { merge: true });
    paths.push(`${BRANCH_SECRETS_COLLECTION}/${branchId}`);
  }
  return paths;
}
