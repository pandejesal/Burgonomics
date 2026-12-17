import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import {
  assertPetpoojaStoreIdAvailableForBranch,
  isLegitimateOutletAliasPair,
  normalizeOutletBindingValue,
  outletBindingQueryValues,
  outletBindingValueMatches,
} from "../branches/branchSecrets";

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
/**
 * The canonical outbound binding field on `branch_secrets`. The mirror
 * writes the outlet code to BOTH this and `petpoojaRestId` (same value) so
 * the loader, reverse lookup and status badge all see one binding (#4a);
 * cleanup clears both fields when they still carry the removed value.
 */
export const STORE_ID_FIELD = "petpoojaStoreId";

export type OutletIdKind = "branchId" | "restId";
export type OutletIdSource = "private" | "public" | "none";

/**
 * A FAILED private-outlet read/query. Typed so fail-closed callers (store
 * status GET/UPDATE, the outlet gate) can distinguish "the private copy
 * could not be read" from "there is no private copy" and refuse instead of
 * hiding a live claim behind an empty result. The outlet VALUES are never
 * carried on this error (the restId is a credential); only the field name /
 * document id and the underlying cause code are retained.
 */
export class PrivateOutletLookupError extends Error {
  readonly code = "PRIVATE_OUTLET_LOOKUP_FAILED";
  readonly field?: string;
  readonly storeId?: string;
  constructor(message: string, opts?: { field?: string; storeId?: string; cause?: unknown }) {
    super(message);
    this.name = "PrivateOutletLookupError";
    this.field = opts?.field;
    this.storeId = opts?.storeId;
    if (opts?.cause !== undefined) (this as any).cause = opts.cause;
  }
}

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

/**
 * Outlet-binding (restId) normalisation shared with the branch loader:
 * a finite numeric restId (ops store `135148` as a number) is a usable
 * binding coerced to its string form on every read AND write here, never
 * "absent". The branch-link field stays string-only (it is a Firestore
 * document id, and existing readers pin that behaviour).
 */
function restIdValue(value: unknown): string | undefined {
  return normalizeOutletBindingValue(value) || undefined;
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
 * private copy). For the restId field a finite NUMBER is a value (shared
 * `normalizeOutletBindingValue`), so numeric-stored ids flow through
 * mirror/patch builders as strings; other malformed values are absent,
 * matching `readOutletIdFields`.
 */
export function outletFieldState(
  doc: Record<string, unknown> | null,
  field: string
): OutletFieldState {
  if (!doc || !(field in doc)) return { kind: "absent" };
  const value =
    field === REST_ID_FIELD ? restIdValue(doc[field]) : nonEmptyString(doc[field]);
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
    restId: restIdValue(doc[REST_ID_FIELD]),
  };
}

/**
 * Loads the private copy. A MISSING read is not an unlinked outlet (callers
 * fall back to the public field while it still exists), but a FAILED read
 * propagates as a typed `PrivateOutletLookupError`: swallowing it as
 * "not found" hid a live private claim behind the public fallback and let
 * fail-closed paths (store-status GET/UPDATE, the outlet gate) proceed on
 * an incomplete picture. The error is reported without outlet values,
 * because Firestore messages can echo documents.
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
    throw new PrivateOutletLookupError(
      `Private outlet lookup failed for storeId=${JSON.stringify(storeId)}`,
      { storeId, cause: err }
    );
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
 * hit is a live outlet. A failed lookup PROPAGATES as a typed
 * `PrivateOutletLookupError` (fail closed): degrading to [] hid a second
 * private claimant behind the public query, which is exactly the ambiguity
 * the store-status paths must refuse on.
 */
export async function findStoreIdsByPrivateOutletId(
  kind: OutletIdKind,
  value: string | number,
  reader?: FirestoreDocReader
): Promise<string[]> {
  const wanted = kind === "restId" ? restIdValue(value) : nonEmptyString(value);
  if (!wanted) return [];
  const col = db?.collection?.(ADMIN_STORES_PRIVATE) as any;
  if (!col || typeof col.where !== "function") return [];
  const field = kind === "branchId" ? BRANCH_LINK_FIELD : REST_ID_FIELD;
  // Firestore equality is type-sensitive: an integer-like restId is
  // queried as BOTH the string and the numeric form so numeric-stored
  // private copies are visible here too (unioned, deduped by store id).
  const queryValues: Array<string | number> =
    kind === "restId" ? outletBindingQueryValues(wanted) : [wanted];
  try {
    const ids = new Set<string>();
    for (const queryValue of queryValues) {
      const query = col.where(field, "==", queryValue).limit(5);
      const snap = reader ? await reader.get(query) : await query.get();
      for (const doc of snap?.docs || []) {
        // Re-check when the snapshot carries data (a filter-ignoring
        // double must not invent a match); normalised, so a numeric
        // stored id matches the wanted string form.
        let data: any = null;
        try {
          data = typeof doc?.data === "function" ? doc.data() : null;
        } catch {
          data = null;
        }
        if (data && field in data) {
          const stored =
            kind === "restId"
              ? restIdValue(data[field])
              : nonEmptyString(data[field]);
          if (stored && !outletBindingValueMatches(stored, wanted)) continue;
        }
        if (doc?.id) ids.add(String(doc.id));
      }
    }
    return [...ids];
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    console.warn(
      `[OutletIds] private reverse lookup failed field=${field} code=${JSON.stringify(
        typeof code === "string" ? code : "UNKNOWN"
      )}`
    );
    throw new PrivateOutletLookupError(
      `Private outlet lookup failed for field=${field}`,
      { field, cause: err }
    );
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

/**
 * Merge patch for `branch_secrets/{branchId}`: BOTH outlet fields (same
 * value), so a store-linked outlet resolves outbound (`petpoojaStoreId`)
 * as well as inbound (`petpoojaRestId`). Explicit clears delete both.
 */
export function branchSecretRestIdPatch(data: unknown): Record<string, unknown> {
  const state = outletFieldState(asRecord(data), REST_ID_FIELD);
  if (state.kind === "value") {
    return { [REST_ID_FIELD]: state.value, [STORE_ID_FIELD]: state.value };
  }
  if (state.kind === "clear") {
    return { [REST_ID_FIELD]: deleteSentinel(), [STORE_ID_FIELD]: deleteSentinel() };
  }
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
 * (or invent) a private copy. A restId value is written to BOTH
 * `petpoojaRestId` and `petpoojaStoreId` on the branch secret (one canonical
 * binding), after a cross-field uniqueness check that runs through
 * `options.reader` when supplied (so tx callers — store-status,
 * resolve-store-write — register the check as transaction reads and a
 * concurrent bind retries instead of both passing); cleanup of a previous
 * branch clears each field only when it still carries the removed value
 * (or is the other half of that value's alias pair on the same doc). An
 * existing legitimate alias pair on the intended branch is preserved
 * untouched when the wanted restId is one half of it. Numeric restIds
 * are normalised to strings on every read and write.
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

  // Cleanup targets carry the restId this store previously held: a
  // branch_secrets field is cleared only when it still carries THAT value,
  // so a different live binding another store/outlet placed on the branch
  // in the meantime is preserved (never silently clobbered).
  const removedRestId = previousPrivate.restId;
  const deleteTargets = new Map<string, string | undefined>();
  const queueRestDelete = (branchId: string | undefined) => {
    if (!branchId) return;
    if (!deleteTargets.has(branchId)) deleteTargets.set(branchId, removedRestId);
  };

  const wantedRestId =
    effectiveRest.kind === "value" ? effectiveRest.value : undefined;
  if (effectiveRest.kind === "value") {
    // Rotation: strip the credential from the branch it used to live on.
    queueRestDelete(rotatedAwayBranchId);
  } else if (effectiveRest.kind === "clear") {
    queueRestDelete(rotatedAwayBranchId);
    queueRestDelete(intendedBranchId ?? previousBranchId ?? callerBranchId);
  } else if (effectiveBranch.kind === "clear") {
    // Branch-only unlink: the restId must die with the link even though the
    // caller did not re-send it.
    queueRestDelete(previousBranchId ?? callerBranchId);
  }

  // --- Branch-secrets reads + conflict checks (all before any write). ---
  const readBranchSecret = async (
    targetBranchId: string
  ): Promise<Record<string, unknown> | null> => {
    try {
      const ref = db.collection(BRANCH_SECRETS_COLLECTION).doc(targetBranchId);
      const snap = options.reader ? await options.reader.get(ref) : await ref.get();
      if (!snap?.exists) return null;
      return asRecord(snap.data?.()) ?? {};
    } catch (err: unknown) {
      const code = (err as { code?: unknown } | null)?.code;
      console.warn(
        `[OutletIds] branch_secrets read failed branchId=${JSON.stringify(targetBranchId)} code=${JSON.stringify(
          typeof code === "string" ? code : "UNKNOWN"
        )}`
      );
      return null;
    }
  };

  const branchSecretDocs = new Map<string, Record<string, unknown> | null>();
  const readTargets = new Set<string>(deleteTargets.keys());
  if (wantedRestId && intendedBranchId) readTargets.add(intendedBranchId);
  for (const targetBranchId of readTargets) {
    branchSecretDocs.set(targetBranchId, await readBranchSecret(targetBranchId));
  }

  // Set when the intended branch already carries a legitimate alias
  // pair (numeric id + sharing code) of which `wantedRestId` is one
  // half: the pair is preserved untouched below instead of collapsing
  // both fields to the one value this store carries.
  let preserveExistingAliasPair = false;
  if (wantedRestId && intendedBranchId) {
    // Cross-field uniqueness (#4a): refuse BEFORE any write when another
    // branch already carries this outlet code in EITHER field, or when the
    // check cannot be verified — writing it here would make the reverse
    // lookup ambiguous. The refusal message names only branch ids. The
    // check runs through the caller's reader when supplied, so inside a
    // transaction (store-status / resolve-store-write) a concurrent bind
    // conflicts with this transaction's reads instead of both passing.
    try {
      await assertPetpoojaStoreIdAvailableForBranch(
        intendedBranchId,
        wantedRestId,
        options.reader
      );
    } catch (err: unknown) {
      console.error(
        `[OutletIds] refusing branch_secrets mirror storeId=${JSON.stringify(storeId)} branchId=${JSON.stringify(intendedBranchId)}: ${
          err instanceof Error ? err.message : "uniqueness check failed"
        }`
      );
      throw err;
    }
    // Same-branch clobber guard: an existing binding on the intended
    // branch that THIS store did not previously carry belongs to another
    // outlet/store — replacing it would silently repoint the branch.
    // Values are normalised first, so a numeric-stored binding is seen
    // (and compared) exactly like its string form.
    const existing = branchSecretDocs.get(intendedBranchId);
    if (existing) {
      const existingStoreValue = normalizeOutletBindingValue(existing[STORE_ID_FIELD]);
      const existingRestValue = normalizeOutletBindingValue(existing[REST_ID_FIELD]);
      const existingValues = [existingRestValue, existingStoreValue].filter(
        (value): value is string => Boolean(value)
      );
      preserveExistingAliasPair = Boolean(
        existingStoreValue &&
          existingRestValue &&
          existingStoreValue !== existingRestValue &&
          isLegitimateOutletAliasPair(existingStoreValue, existingRestValue) &&
          (existingStoreValue === wantedRestId || existingRestValue === wantedRestId)
      );
      const foreign = preserveExistingAliasPair
        ? []
        : existingValues.filter(
            (value) =>
              value !== wantedRestId &&
              !(previousBranchId === intendedBranchId && value === removedRestId)
          );
      if (foreign.length > 0) {
        console.error(
          `[OutletIds] refusing to overwrite existing outlet binding branchId=${JSON.stringify(intendedBranchId)} storeId=${JSON.stringify(storeId)} fields=${[REST_ID_FIELD, STORE_ID_FIELD].join(",")}`
        );
        throw new Error(
          `branch_secrets for branch ${intendedBranchId} already carries a different Petpooja outlet binding — refusing to mirror store ${storeId} over it. Unlink the existing binding first.`
        );
      }
    }
  }

  // Conditional cleanup: clear each field only when it still carries the
  // removed value (or is absent/empty); preserve any other live binding.
  // With no known removed value (explicit unlink without a prior private
  // copy) both fields are cleared, as before — now including
  // `petpoojaStoreId`, whose stale survivor previously kept resolving the
  // old outlet after rotation.
  const branchSecretWrites = new Map<string, Record<string, unknown>>();
  for (const [targetBranchId, removedValue] of deleteTargets) {
    const doc = branchSecretDocs.get(targetBranchId) ?? null;
    const patch: Record<string, unknown> = {};
    // Normalised reads: a numeric-stored field value compares equal to
    // its string removed form instead of surviving cleanup as "absent".
    const docStoreValue = doc
      ? normalizeOutletBindingValue(doc[STORE_ID_FIELD]) || undefined
      : undefined;
    const docRestValue = doc
      ? normalizeOutletBindingValue(doc[REST_ID_FIELD]) || undefined
      : undefined;
    // A legitimate alias pair ON THIS DOC whose one half is the removed
    // value is the removed outlet's other name: clear both halves so no
    // alias survivor keeps resolving the old outlet after unlink/rotation.
    const pairAliasesRemoved = Boolean(
      removedValue &&
        docStoreValue &&
        docRestValue &&
        docStoreValue !== docRestValue &&
        isLegitimateOutletAliasPair(docStoreValue, docRestValue) &&
        (docStoreValue === removedValue || docRestValue === removedValue)
    );
    for (const field of [REST_ID_FIELD, STORE_ID_FIELD]) {
      const current = field === STORE_ID_FIELD ? docStoreValue : docRestValue;
      if (!removedValue || !current || current === removedValue || pairAliasesRemoved) {
        patch[field] = deleteSentinel();
      }
    }
    if (Object.keys(patch).length > 0) branchSecretWrites.set(targetBranchId, patch);
  }
  if (wantedRestId && intendedBranchId && !preserveExistingAliasPair) {
    // Canonical write: BOTH fields, same value — one binding every reader
    // (outbound loader, reverse lookup, status badge) agrees on.
    branchSecretWrites.set(intendedBranchId, {
      [REST_ID_FIELD]: wantedRestId,
      [STORE_ID_FIELD]: wantedRestId,
    });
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
