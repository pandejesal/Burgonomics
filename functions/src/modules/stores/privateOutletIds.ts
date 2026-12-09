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
  const branchStale = Boolean(
    privateIds.branchId && publicIds.branchId && privateIds.branchId !== publicIds.branchId
  );
  const restStale = Boolean(
    privateIds.restId && publicIds.restId && privateIds.restId !== publicIds.restId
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

  const branchId = branchStale ? publicIds.branchId : privateIds.branchId ?? publicIds.branchId;
  const restId = restStale ? publicIds.restId : privateIds.restId ?? publicIds.restId;
  return {
    branchId,
    restId,
    branchSource: branchStale
      ? "public"
      : privateIds.branchId
        ? "private"
        : publicIds.branchId
          ? "public"
          : "none",
    restSource: restStale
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

/** Merge patch for `admin_stores_private/{storeId}`. */
export function privateOutletIdPatch(data: unknown): Record<string, string> {
  const ids = readOutletIdFields(data);
  const patch: Record<string, string> = {};
  if (ids.branchId) patch[BRANCH_LINK_FIELD] = ids.branchId;
  if (ids.restId) patch[REST_ID_FIELD] = ids.restId;
  return patch;
}

/** Merge patch for `branch_secrets/{branchId}` (the restId half only). */
export function branchSecretRestIdPatch(data: unknown): Record<string, string> {
  const ids = readOutletIdFields(data);
  return ids.restId ? { [REST_ID_FIELD]: ids.restId } : {};
}

/**
 * Writes BOTH private copies for one store document. With a transaction reader
 * and writer the copies land atomically with the public write; the default is a
 * direct merge for triggers and scripts. Writes are skipped when there is no
 * value to copy, so an already-migrated public doc cannot invent one.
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
  const privatePatch = privateOutletIdPatch(source);
  const paths: string[] = [];

  if (Object.keys(privatePatch).length > 0) {
    await writer.set(db.collection(ADMIN_STORES_PRIVATE).doc(storeId), privatePatch, { merge: true });
    paths.push(`${ADMIN_STORES_PRIVATE}/${storeId}`);
  }

  const restPatch = branchSecretRestIdPatch(source);
  if (Object.keys(restPatch).length > 0) {
    const branchId =
      nonEmptyString(options.branchId) ??
      nonEmptyString(source?.[BRANCH_LINK_FIELD]) ??
      (await loadPrivateStoreOutletIds(storeId, options.reader)).ids.branchId;
    if (branchId) {
      await writer.set(db.collection(BRANCH_SECRETS_COLLECTION).doc(branchId), restPatch, {
        merge: true,
      });
      paths.push(`${BRANCH_SECRETS_COLLECTION}/${branchId}`);
    }
  }
  return paths;
}
