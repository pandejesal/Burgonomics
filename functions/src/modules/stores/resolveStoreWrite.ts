import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { isValidFirestoreDocId } from "../../core/docIds";
import { mirrorStoreOutletIds, resolveStoreOutletIds } from "./privateOutletIds";

/**
 * Server-owned writer for a closed outlet (rules-c11-hardening follow-up).
 *
 * The Partner brand-directory save FULL-REPLACES `admin_stores/{id}` with the
 * 34-key anonymous projection. That projection cannot carry
 * `storeStatusOverride` / `storeStatusSource` / `storeStatusUpdatedAt`, so a
 * legitimate metadata edit made from a stale row used to drop a staff close.
 *
 * This service is the honest path for that edit: it accepts the public
 * projection from the caller, scrubs it again on the server, and re-stamps the
 * closure from the PRE-WRITE state in the SAME transaction. No client-supplied
 * `storeStatus*` key is ever copied — the scrub removes them before the write,
 * and every closure value comes from the transaction's own reads.
 *
 * Auth is strict (owner decision, 2026-11-28): only a `brand_owner` who holds
 * EVERY branch named in the resulting document. No brand-admin bypass, no
 * client claims, no relink/removal of the two branch links (both are pinned to
 * their pre-write values), no cross-branch write. Everyone else is refused
 * before any write.
 */

/** The 34 caller-projection keys in `firestore.rules:adminStorePublicKeys()`.
 *  (The rules allowlist also names the two server-owned close marker keys so a
 *  brand replacement can echo them unchanged; the server scrub keeps dropping
 *  every caller-supplied storeStatus* key.) */
export const RESOLVE_STORE_WRITE_PUBLIC_KEYS = [
  "title",
  "branchId",
  "name",
  "address",
  "city",
  "area",
  "state",
  "pincode",
  "country",
  "lat",
  "lng",
  "latitude",
  "longitude",
  "phone",
  "imageUrl",
  "hours",
  "supports",
  "pricing",
  "isOpen",
  "isBusy",
  "isRecentlyOpened",
  "isActive",
  "status",
  "etaMinutes",
  "pickupEtaMinutes",
  "minPrepMinutes",
  "deliveryFee",
  "petpoojaRestId",
  "partnerBranchId",
  "deliveryRadiusKm",
  "turnOnAt",
  "distanceKm",
  "createdAt",
  "updatedAt",
] as const;

const TEXT_KEYS = [
  "title",
  "branchId",
  "name",
  "address",
  "city",
  "area",
  "state",
  "pincode",
  "country",
  "phone",
  "status",
  "petpoojaRestId",
  "partnerBranchId",
  "imageUrl",
  "turnOnAt",
  "createdAt",
  "updatedAt",
] as const;

const BOOL_KEYS = ["isOpen", "isBusy", "isRecentlyOpened", "isActive"] as const;

const NUMBER_KEYS = [
  "etaMinutes",
  "pickupEtaMinutes",
  "minPrepMinutes",
  "deliveryFee",
  "deliveryRadiusKm",
  "distanceKm",
] as const;

const PRICING_KEYS = [
  "gstRate",
  "packingChargePerItem",
  "deliveryFeeFlat",
  "freeDeliveryThreshold",
  "minOrderAmount",
] as const;

const MAX_PUBLIC_DOC_KEYS = 40;
const MAX_TEXT_LENGTH = 500;
const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_HOURS_TEXT_LENGTH = 32;
const MAX_CONTAINER_ITEMS = 50;
const MAX_NESTING_DEPTH = 3;
const PRICING_MAX: Record<string, number> = {
  gstRate: 100,
  packingChargePerItem: 100000,
  deliveryFeeFlat: 100000,
  freeDeliveryThreshold: 100000,
  minOrderAmount: 100000,
};

function invalidPublicDoc(message: string): never {
  throw new ResolveStoreWriteError(400, "INVALID_PUBLIC_DOC", message);
}

/** Reject oversized/too-deep containers in the raw caller payload (defence in depth). */
function assertBoundedContainers(value: unknown, depth: number): void {
  if (depth > MAX_NESTING_DEPTH) invalidPublicDoc("publicDoc is nested too deeply.");
  if (typeof value === "string") {
    if (value.length > MAX_IMAGE_URL_LENGTH) invalidPublicDoc("A publicDoc string value is too long.");
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTAINER_ITEMS) invalidPublicDoc("A publicDoc array has too many entries.");
    for (const entry of value) assertBoundedContainers(entry, depth + 1);
    return;
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_CONTAINER_ITEMS) invalidPublicDoc("A publicDoc map has too many entries.");
    for (const key of keys) assertBoundedContainers(value[key], depth + 1);
  }
}

export class ResolveStoreWriteError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ResolveStoreWriteError";
  }
}

type UnknownRecord = Record<string, unknown>;

function isObject(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Number or explicit null, mirroring `numOrNull` in the client projection. */
function numberOrNull(value: unknown): number | null {
  return finiteNumber(value) ?? null;
}

/** Finite number or explicit null ("not pinned yet"); maps/strings are refused. */
function coordinate(primary: unknown, alias: unknown): number | null | undefined {
  for (const candidate of [primary, alias]) {
    const numeric = finiteNumber(candidate);
    if (numeric !== undefined) return numeric;
    if (candidate === null) return null;
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** The two branch links are part of the 34-key projection, not optional metadata. */
const BRANCH_LINK_KEYS = ["branchId", "partnerBranchId"] as const;

/**
 * CANONICAL branch resolution on the server: `partnerBranchId` first, then
 * `branchId`. The Partner preflight resolves the same way, so both sides pick
 * one and the same branch for the ownership and closure decisions.
 */
function canonicalBranchId(doc: UnknownRecord): string | undefined {
  return nonEmptyString(doc.partnerBranchId) ?? nonEmptyString(doc.branchId);
}

/**
 * A directory edit may change names/address but NEVER the outlet's branch
 * links. Compare against the transaction's own pre-write snapshot: a changed
 * value (relink) or a dropped one (removal) is refused before any write. When
 * unchanged, pin the exact pre-write strings into the result so no other
 * writer's link can leak into this replacement.
 */
function pinBranchLinks(finalDoc: Record<string, any>, existing: UnknownRecord): void {
  // The shipped Partner projection emits NEITHER link key. Only when both are
  // absent is this "unchanged" and the stored pair preserved. If the caller
  // supplies one of the pair, that is a directory edit touching links: the
  // strict relink/removal refusal below still applies.
  const submittedAny = BRANCH_LINK_KEYS.some(
    (key) => nonEmptyString(finalDoc[key]) !== undefined
  );
  for (const key of BRANCH_LINK_KEYS) {
    const before = nonEmptyString(existing[key]);
    const submitted = nonEmptyString(finalDoc[key]);
    // The Partner projection emits `branchId` but NEVER `partnerBranchId`, and
    // JSON cannot distinguish "omitted" from "removed". An ABSENT key is
    // therefore "unchanged": preserve the stored link instead of failing the
    // whole save. A PRESENT different value (or an explicit null) is a
    // relink/removal and is refused.
    const explicitlyNull = key in finalDoc && finalDoc[key] == null;
    if (submitted === undefined && !explicitlyNull && before !== undefined) {
      finalDoc[key] = before;
      continue;
    }
    if (!submittedAny) {
      if (before !== undefined) finalDoc[key] = before;
      else delete finalDoc[key];
      continue;
    }
    if (submitted !== before) {
      throw new ResolveStoreWriteError(
        403,
        "FORBIDDEN",
        `Forbidden: ${key} may not be relinked or removed by a directory edit.`
      );
    }
    if (before !== undefined) {
      finalDoc[key] = before;
    } else {
      delete finalDoc[key];
    }
  }
}

/** Distinct, non-empty branch ids the resulting document will actually carry. */
function resultingBranchIds(finalDoc: UnknownRecord): string[] {
  const ids = BRANCH_LINK_KEYS.map((key) => nonEmptyString(finalDoc[key])).filter(
    (id): id is string => id !== undefined
  );
  return [...new Set(ids)];
}

/**
 * Server-side twin of `toPublicStoreDoc` (Partner `adminStoresService.ts`).
 * Every nested map is rebuilt from validated scalars — no spread of caller
 * objects — so `name: { staff: [...] }` cannot smuggle private data back into
 * the anonymous document. Unknown keys, including every `storeStatus*` key,
 * are dropped before the write.
 */
export function sanitizePublicStoreDoc(input: unknown): Record<string, any> {
  const source = isObject(input) ? input : {};
  if (isObject(input)) {
    if (Object.keys(source).length > MAX_PUBLIC_DOC_KEYS) {
      invalidPublicDoc("publicDoc must contain at most 40 entries.");
    }
    assertBoundedContainers(source, 0);
  }
  const out: Record<string, any> = {};

  for (const key of TEXT_KEYS) {
    const value = source[key];
    if (typeof value === "string") {
      const max = key === "imageUrl" ? MAX_IMAGE_URL_LENGTH : MAX_TEXT_LENGTH;
      if (value.length > max) {
        invalidPublicDoc(`${key} must be at most ${max} characters.`);
      }
      out[key] = value;
    }
  }

  // Partner spelling (latitude/longitude) and customer spelling (lat/lng) are
  // mirrored from ONE validated number, exactly as the client scrub does.
  const lat = coordinate(source.lat, source.latitude);
  if (lat !== undefined) {
    if (typeof lat === "number" && (lat < -90 || lat > 90)) {
      invalidPublicDoc("Latitude must be between -90 and 90.");
    }
    out.lat = lat;
    out.latitude = lat;
  }
  const lng = coordinate(source.lng, source.longitude);
  if (lng !== undefined) {
    if (typeof lng === "number" && (lng < -180 || lng > 180)) {
      invalidPublicDoc("Longitude must be between -180 and 180.");
    }
    out.lng = lng;
    out.longitude = lng;
  }

  if (isObject(source.hours)) {
    const open = source.hours.open;
    const close = source.hours.close;
    if (typeof open === "string" && typeof close === "string") {
      if (open.length > MAX_HOURS_TEXT_LENGTH || close.length > MAX_HOURS_TEXT_LENGTH) {
        invalidPublicDoc(`hours.open and hours.close must be at most ${MAX_HOURS_TEXT_LENGTH} characters.`);
      }
      out.hours = { open, close };
    }
  }

  if (isObject(source.supports)) {
    out.supports = {
      delivery: source.supports.delivery === true,
      takeaway: source.supports.takeaway === true,
      dineIn: source.supports.dineIn === true,
    };
  }

  if (isObject(source.pricing)) {
    const pricing: Record<string, number> = {};
    for (const key of PRICING_KEYS) {
      const value = finiteNumber(source.pricing[key]);
      if (value !== undefined) {
        if (value < 0 || value > (PRICING_MAX[key] ?? 100000)) {
          invalidPublicDoc(`pricing.${key} is out of range.`);
        }
        pricing[key] = value;
      }
    }
    if (Object.keys(pricing).length > 0) out.pricing = pricing;
  }

  for (const key of BOOL_KEYS) {
    if (typeof source[key] === "boolean") out[key] = source[key];
  }
  for (const key of NUMBER_KEYS) {
    const value = numberOrNull(source[key]);
    if (value !== null) out[key] = value;
  }

  return out;
}

export interface ResolveStoreWriteResult {
  success: true;
  storeId: string;
  branchId: string;
  /** True when the pre-write state carried a staff/POS close that was preserved. */
  closurePreserved: boolean;
}

/**
 * Writes one sanitized public store document while keeping a staff close shut.
 *
 * All state decisions use only reads made INSIDE the transaction: a concurrent
 * staff close or reopen makes Firestore retry with fresh state, so the writer
 * cannot commit a stale view of the closure.
 */
export async function resolveStoreWrite(
  storeId: string,
  publicDoc: unknown,
  actorUid: string,
  actorEmail?: string | null
): Promise<ResolveStoreWriteResult> {
  if (typeof storeId !== "string" || !storeId.trim()) {
    throw new ResolveStoreWriteError(400, "INVALID_STORE_ID", "A store id is required.");
  }
  const cleanStoreId = storeId.trim();
  if (!isValidFirestoreDocId(cleanStoreId)) {
    throw new ResolveStoreWriteError(400, "INVALID_STORE_ID", "storeId is not a valid document id.");
  }
  if (typeof actorUid !== "string" || !actorUid) {
    throw new ResolveStoreWriteError(403, "FORBIDDEN", "Forbidden: authentication required.");
  }

  const cleanDoc = sanitizePublicStoreDoc(publicDoc);

  if (!db || typeof (db as any).runTransaction !== "function") {
    throw new ResolveStoreWriteError(
      503,
      "STORE_WRITE_UNAVAILABLE",
      "Store write could not be made atomically — nothing was saved."
    );
  }

  let result: ResolveStoreWriteResult | undefined;
  await (db as any).runTransaction(async (tx: any) => {
    const storeRef = db.collection("admin_stores").doc(cleanStoreId);
    const storeSnap = await tx.get(storeRef);
    if (!storeSnap?.exists) {
      throw new ResolveStoreWriteError(404, "STORE_NOT_FOUND", "That store does not exist.");
    }
    const existing = (storeSnap.data() || {}) as Record<string, any>;

    // Ownership and closure come from the PRE-WRITE snapshot, never from the
    // submitted edit. Canonical order is partnerBranchId first, then branchId
    // — the same resolution the Partner preflight uses.
    const { branchId: resolvedBranchId } = await resolveStoreOutletIds(cleanStoreId, existing, tx);
    const branchId = resolvedBranchId ?? canonicalBranchId(existing);
    if (!branchId) {
      throw new ResolveStoreWriteError(
        403,
        "FORBIDDEN",
        "Forbidden: that store has no linked branch."
      );
    }

    const actorSnap = await tx.get(db.collection("admins").doc(actorUid));
    const actor = (actorSnap?.exists ? actorSnap.data() || {} : null) as Record<string, any> | null;
    const actorBranches = Array.isArray(actor?.branchIds)
      ? actor!.branchIds.filter((id: unknown): id is string => typeof id === "string")
      : [];
    if (!actor || actor.role !== "brand_owner" || !actorBranches.includes(branchId)) {
      throw new ResolveStoreWriteError(
        403,
        "FORBIDDEN",
        "Forbidden: only a brand owner of this branch may resolve a store write."
      );
    }

    // F06: role/branch are not enough. `users/{uid}.active` is the authoritative
    // suspension state and this writer used to ignore it, so a suspended brand
    // owner could still rewrite the public storefront (pricing/availability).
    // Read inside the SAME transaction as the write: a concurrent suspension
    // makes Firestore retry with fresh state instead of committing a stale view.
    const actorProfileSnap = await tx.get(db.collection("users").doc(actorUid));
    const actorProfile = (actorProfileSnap?.exists ? actorProfileSnap.data() || {} : null) as
      | Record<string, any>
      | null;
    if (actorProfile?.active !== true) {
      throw new ResolveStoreWriteError(
        403,
        "ACCOUNT_INACTIVE",
        "This account is not active."
      );
    }

    const finalDoc: Record<string, any> = { ...cleanDoc };
    // Pins BOTH links to the pre-write strings; a relink/removal throws here,
    // before any branch read and long before the single set() below.
    pinBranchLinks(finalDoc, existing);
    // The caller projection omits the public POS outlet id as well. Preserve
    // the stored value on a full replacement instead of silently deleting the
    // outlet mapping (which the customer menu reads).
    if (finalDoc.petpoojaRestId === undefined && existing.petpoojaRestId !== undefined) {
      finalDoc.petpoojaRestId = existing.petpoojaRestId;
    }
    // A divergent pair names two branches: the actor must hold every one of
    // them, not just the canonical branch used for the closure read.
    for (const id of resultingBranchIds(finalDoc)) {
      if (!actorBranches.includes(id)) {
        throw new ResolveStoreWriteError(
          403,
          "FORBIDDEN",
          "Forbidden: this directory edit spans a branch outside your ownership."
        );
      }
    }

    const branchSnap = await tx.get(db.collection("branches").doc(branchId));
    const branch = (branchSnap?.exists ? branchSnap.data() || {} : {}) as Record<string, any>;

    // Every closure keeps the gate shut, but only a genuine staff override
    // takes staff ownership. A plain POS/inactive branch close
    // (`acceptingOrdersStatus: "closed"` or `active: false`, no staff marker)
    // must set `isOpen: false` WITHOUT stamping `storeStatusOverride`:
    // promoting it (source "petpooja") makes `staffCloseOverrideInForce`
    // treat it as a staff close, so the POS could never reopen the outlet.
    // A Petpooja-sourced marker is POS-owned, not staff, and is not re-stamped.
    const existingMarker = existing.storeStatusOverride === true;
    const branchMarker = branch.storeStatusOverride === true;
    const plainBranchClose =
      branch.acceptingOrdersStatus === "closed" || branch.active === false;
    const closureInForce = existingMarker || branchMarker || plainBranchClose;
    const existingStaffMarker =
      existingMarker && existing.storeStatusSource !== "petpooja";
    const branchStaffMarker =
      branchMarker && branch.storeStatusSource !== "petpooja";
    const staffOverrideInForce = existingStaffMarker || branchStaffMarker;
    if (closureInForce) {
      // A closed outlet cannot be reopened by a directory edit. The three
      // server-owned fields come ONLY from the genuine staff marker in force;
      // a caller-supplied storeStatus* key never survives the scrub.
      finalDoc.isOpen = false;
      if (staffOverrideInForce) {
        const provenance = existingStaffMarker ? existing : branch;
        finalDoc.storeStatusOverride = true;
        finalDoc.storeStatusSource =
          typeof provenance.storeStatusSource === "string"
            ? provenance.storeStatusSource
            : "manual";
        finalDoc.storeStatusUpdatedAt =
          provenance.storeStatusUpdatedAt ?? FieldValue.serverTimestamp();
      }
    }

    // Full replacement, not a merge: no stale private field may survive.
    // The private copies are staged in the SAME transaction, so a committed
    // public edit can never leave them pointing at an older outlet binding.
    await mirrorStoreOutletIds(cleanStoreId, finalDoc, { branchId, reader: tx, writer: tx });
    tx.set(storeRef, finalDoc);
    result = { success: true, storeId: cleanStoreId, branchId, closurePreserved: closureInForce };
  });

  if (!result) {
    throw new ResolveStoreWriteError(
      503,
      "STORE_WRITE_UNAVAILABLE",
      "Store write could not be made atomically — nothing was saved."
    );
  }
  // Best-effort audit mirroring storeStatus.ts (`store_status_changed`): the
  // committed storefront replacement stays committed if audit storage fails.
  try {
    const { writeAuditLog } = await import("../audit/auditLog");
    await writeAuditLog({
      actorUid,
      actorEmail: actorEmail ?? null,
      action: "store_write_resolved",
      targetType: "store",
      targetId: cleanStoreId,
      metadata: {
        branchId: result.branchId,
        closurePreserved: result.closurePreserved,
      },
    });
  } catch (err: any) {
    console.warn("[Stores] resolveWrite audit write failed (non-blocking):", err?.message || err);
  }
  return result;
}
