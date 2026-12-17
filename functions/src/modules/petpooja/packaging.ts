/**
 * Petpooja packaging fields (owner decision 2026-11-01, P1/P2; corrected by
 * the design review: the vendor doc shows ONLY `ORDER` with a blank charge
 * type. `ITEM`, `F`, `FIXED` and percentages are undocumented, so treating
 * them as understood would be a guess).
 *
 * The outlet-level `restaurants[].details` block of a Push Menu sample carries:
 *
 *   packaging_applicable_on  "ORDER"
 *   packaging_charge         "20"               (string money)
 *   packaging_charge_type    "" (or "NONE"/"0" style zeros on real outlets)
 *   calculatetaxonpacking    1
 *   pc_taxes_id              "11213,20375"
 *
 * We store the RAW values plus an `understood` flag rather than silently
 * coercing. `understood` is true ONLY for the documented rules (ORDER with a
 * blank charge type and a sane charge; NONE with a blank/zero charge and a
 * blank charge type); everything else means the runtime must fall back to
 * the branch value / default and record the raw values, never guess a
 * number.
 *
 * Money vs tax split (#24/#4): the three money keys (`packaging_applicable_on`,
 * `packaging_charge`, `packaging_charge_type`) define the charge; the two tax
 * keys (`calculatetaxonpacking`, `pc_taxes_id`) only annotate it. A push
 * carrying ONLY tax keys must MERGE those two fields into the stored
 * contract — writing a whole fresh packaging object from a tax-only push
 * used to clobber the stored charge with `charge: null`. Callers use the
 * per-key presence flags on the interpretation to decide: a FULL replace
 * happens only when the charge key itself is present; every other present
 * key merges individually, so `pc_taxes_id` alone never nulls
 * `taxOnPacking` (and vice versa), and a partial money push without the
 * charge key never clobbers the stored charge/understood.
 *
 * Honesty bounds (#24): a charge above `MAX_PACKAGING_CHARGE_RUPEES` is a
 * vendor-data fault, not a fee — it is sanitised to `charge: null` +
 * `understood: false` (the pricing fallback then applies) and flagged
 * `chargeCapped` for the sync-log census. Raw scalars kept for the sync log
 * are bounded; non-scalars never reach a stored document. Tax-on-packing is
 * flagged (`taxOnPackingUnsupported`) instead of silently honoured or
 * dropped: the charged fee does NOT change because of it.
 */

export const PACKAGING_KEYS = [
  "packaging_applicable_on",
  "packaging_charge",
  "packaging_charge_type",
  "calculatetaxonpacking",
  "pc_taxes_id",
] as const;

/** Keys that define the charge itself (vs the tax annotation keys below). */
export const PACKAGING_MONEY_KEYS = [
  "packaging_applicable_on",
  "packaging_charge",
  "packaging_charge_type",
] as const;

/** Keys that only annotate tax treatment of the charge. */
export const PACKAGING_TAX_KEYS = ["calculatetaxonpacking", "pc_taxes_id"] as const;

/**
 * Business sanity bound for a per-order packaging charge, in rupees. A real
 * outlet charge is tens of rupees; anything above this is treated as vendor
 * garbage (not understood -> branch/default fallback), never charged.
 */
export const MAX_PACKAGING_CHARGE_RUPEES = 500;

/** Bound on a raw scalar kept for the sync-log census. */
export const MAX_PACKAGING_RAW_SCALAR_CHARS = 128;

/** The ONLY applicable-on value the vendor document defines. */
const KNOWN_APPLICABLE_ON = new Set(["ORDER"]);
/** The ONLY charge type the vendor document defines ("" = plain amount). */
const KNOWN_CHARGE_TYPES = new Set([""]);

export interface PetpoojaPackaging {
  source: "petpooja";
  applicableOn: string;
  charge: number | null;
  chargeType: string;
  taxOnPacking: unknown;
  pcTaxIds: unknown;
  understood: boolean;
  syncedAt?: unknown;
}

export interface PackagingInterpretation {
  /** True when at least one packaging key was present on the outlet block. */
  present: boolean;
  /** True when at least one MONEY key was present (charge-defining trio). */
  moneyPresent: boolean;
  /** True when at least one TAX key was present (annotation pair). */
  taxPresent: boolean;
  /**
   * Per-key presence (#4): the charge key alone gates a FULL contract
   * replace; every other present key merges individually into the stored
   * contract, so a partial push can never null a field it did not send.
   */
  applicableOnPresent: boolean;
  chargePresent: boolean;
  chargeTypePresent: boolean;
  taxOnPackingPresent: boolean;
  pcTaxIdsPresent: boolean;
  packaging: PetpoojaPackaging | null;
  /** Sanitised raw vendor values, for the sync log (no customer data). */
  raw: Record<string, unknown> | null;
  /** True when a present charge exceeded the sanity bound and was sanitised away. */
  chargeCapped: boolean;
  /**
   * True when the vendor asks for tax on packing (`calculatetaxonpacking`).
   * Census/warning only: the understood/fee semantics are unchanged.
   */
  taxOnPackingUnsupported: boolean;
}

function asTrimmedString(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/**
 * One raw scalar safe to keep in a sync log: strings trimmed-capped, finite
 * numbers and booleans passed through, null/undefined kept as-is, anything
 * else (objects/arrays) reduced to a type marker — never stored whole.
 */
function sanitizeRawScalar(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return value.trim().slice(0, MAX_PACKAGING_RAW_SCALAR_CHARS);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  return Array.isArray(value) ? "<array>" : "<object>";
}

/**
 * A tax annotation value safe to STORE on the branch contract: scalars pass
 * through the same sanitiser as the sync-log raw values; non-scalars (an
 * object/array vendor payload) become null rather than a stored marker or a
 * whole untrusted subtree.
 */
function sanitizeStoredTaxField(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return sanitizeRawScalar(value);
  }
  return null;
}

/** Truthy spellings of the vendor's tax-on-packing flag. */
function isTaxOnPackingFlagged(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    return v === "1" || v === "true";
  }
  return false;
}

/**
 * Parses a vendor money scalar: blank/whitespace -> null (no assertion),
 * a finite number -> itself, anything else (garbage string, boolean,
 * object) -> NaN so no caller can mistake it for a 0 charge. In particular
 * `" "` must NOT read as a zero charge the way `Number(" ") === 0` would.
 */
function parseMoneyScalar(raw: unknown): number {
  if (raw === undefined || raw === null) return NaN;
  if (typeof raw === "boolean") return NaN;
  const trimmed = asTrimmedString(raw);
  if (trimmed === "") return NaN;
  return Number(trimmed);
}

/** Parses the outlet `details` block of a Push Menu payload. */
export function interpretPackaging(details: any): PackagingInterpretation {
  const d = details && typeof details === "object" ? details : {};
  const present = PACKAGING_KEYS.some((key) => (d as any)[key] !== undefined);
  const moneyPresent = PACKAGING_MONEY_KEYS.some((key) => (d as any)[key] !== undefined);
  const taxPresent = PACKAGING_TAX_KEYS.some((key) => (d as any)[key] !== undefined);
  if (!present) {
    return {
      present: false,
      moneyPresent: false,
      taxPresent: false,
      applicableOnPresent: false,
      chargePresent: false,
      chargeTypePresent: false,
      taxOnPackingPresent: false,
      pcTaxIdsPresent: false,
      packaging: null,
      raw: null,
      chargeCapped: false,
      taxOnPackingUnsupported: false,
    };
  }

  const raw: Record<string, unknown> = {};
  for (const key of PACKAGING_KEYS) raw[key] = sanitizeRawScalar((d as any)[key]);

  const applicableOn = asTrimmedString(d.packaging_applicable_on);
  const chargeType = asTrimmedString(d.packaging_charge_type);
  const chargeRaw = d.packaging_charge;
  const parsedCharge = parseMoneyScalar(chargeRaw);
  const chargeIsFinite = Number.isFinite(parsedCharge);
  const chargeCapped = chargeIsFinite && parsedCharge > MAX_PACKAGING_CHARGE_RUPEES;
  const chargeOk =
    chargeIsFinite && parsedCharge >= 0 && parsedCharge <= MAX_PACKAGING_CHARGE_RUPEES;

  // Real outlet push (2026-11-01): NONE with a blank or ZERO charge and a
  // blank charge type explicitly disables packing. "0"/0/whitespace spellings
  // all mean the same zero — Number(" ") === 0 must not leak through as a
  // charge, and "0" must not fall back to a default fee.
  const noCharge =
    applicableOn.toUpperCase() === "NONE" &&
    (asTrimmedString(chargeRaw) === "" || parsedCharge === 0) &&
    chargeType === "";
  const understood =
    noCharge ||
    (KNOWN_APPLICABLE_ON.has(applicableOn.toUpperCase()) &&
      KNOWN_CHARGE_TYPES.has(chargeType.toUpperCase()) &&
      chargeOk);

  return {
    present: true,
    moneyPresent,
    taxPresent,
    applicableOnPresent: d.packaging_applicable_on !== undefined,
    chargePresent: d.packaging_charge !== undefined,
    chargeTypePresent: d.packaging_charge_type !== undefined,
    taxOnPackingPresent: d.calculatetaxonpacking !== undefined,
    pcTaxIdsPresent: d.pc_taxes_id !== undefined,
    packaging: {
      source: "petpooja",
      applicableOn,
      charge: noCharge ? 0 : chargeOk ? parsedCharge : null,
      chargeType,
      taxOnPacking: sanitizeStoredTaxField(d.calculatetaxonpacking),
      pcTaxIds: sanitizeStoredTaxField(d.pc_taxes_id),
      understood,
    },
    raw,
    chargeCapped,
    taxOnPackingUnsupported: isTaxOnPackingFlagged(d.calculatetaxonpacking),
  };
}

/**
 * The `details` block of the restaurant entry that IS this outlet — never
 * blindly `restaurants[0]`. A push/pull can carry several entries (other
 * outlets of the brand ride along), and reading [0] stored ANOTHER outlet's
 * packaging contract on this branch. Matching uses the same canonical
 * spellings `extractMenuRestId` honours (sharing codes first, then rest-id
 * aliases, then the numeric restaurant id), compared trimmed/stringified.
 *
 * Fallback: a SINGLE entry is this outlet by construction. With several
 * entries and no match the answer is `undefined` (no packaging asserted) —
 * guessing [0] would repeat the cross-outlet clobber.
 */
export function selectRestaurantDetails(restaurants: unknown, restId: string | null | undefined): any {
  if (!Array.isArray(restaurants) || restaurants.length === 0) return undefined;
  const wanted = restId === undefined || restId === null ? "" : String(restId).trim();
  const idMatches = (candidate: unknown): boolean => {
    if (!wanted) return false;
    if (candidate === undefined || candidate === null) return false;
    if (typeof candidate !== "string" && typeof candidate !== "number") return false;
    return String(candidate).trim() === wanted;
  };
  const entryMatches = (entry: any): boolean => {
    if (!entry || typeof entry !== "object") return false;
    const details = entry.details && typeof entry.details === "object" ? entry.details : {};
    return [
      details.menusharingcode,
      details.menu_sharing_code,
      details.rest_id,
      details.restId,
      details.restID,
      entry.menusharingcode,
      entry.rest_id,
      entry.restId,
      entry.restID,
      entry.restaurantid,
      details.restaurantid,
    ].some(idMatches);
  };
  if (wanted) {
    const hit = restaurants.find(entryMatches);
    if (hit) return hit.details;
  }
  if (restaurants.length === 1) {
    const only = restaurants[0] as any;
    return only && typeof only === "object" ? only.details : undefined;
  }
  return undefined;
}

/**
 * Item-level `item_packingcharges`: a number, or null when the vendor sends
 * `""`/whitespace (no item-level charge — `Number(" ") === 0` must never
 * mint a free-but-present charge). Bounded by the same sanity cap as the
 * outlet charge; garbage, negatives and booleans are null, never coerced.
 */
export function itemPackingCharge(raw: unknown): number | null {
  // Strict scalars only: arrays/objects must never coerce (`Number([20])`
  // is 20) into a charge, and booleans/blank strings are no assertion.
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > MAX_PACKAGING_CHARGE_RUPEES) return null;
  return value;
}
