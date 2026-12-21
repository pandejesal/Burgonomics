/**
 * Pure product availability helpers, kept OUT of `stockVersionTrigger` so a
 * reader module can import the canonical AND rule without registering a
 * Firestore trigger at import time (the trigger module re-exports these).
 */

/**
 * Reader-visible availability flags on `products/*`. A staff 86 in the Partner
 * app flips this triplet directly; the server POS paths flip `inStock` (and
 * the sold-out timer flips all three) — so all three names must fence.
 */
export const PRODUCT_STOCK_FIELDS = ["inStock", "isAvailable", "available"] as const;

/**
 * Effective availability of a product doc under the AND rule, tolerating
 * legacy docs that carry only some of the triplet. Only `undefined`/`null`
 * flags are treated as absent; every PRESENT flag must be strictly `true`
 * (so `0`, `"true"`, `"false"` or an object fail closed instead of reading as
 * available). `undefined` when no flag is present at all (nothing asserted —
 * callers keep their fresh-doc default).
 */
export function effectiveStockValue(
  doc: Record<string, any> | null | undefined,
): boolean | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const present = PRODUCT_STOCK_FIELDS.map((field) => doc[field]).filter(
    (value) => value !== undefined && value !== null,
  );
  if (present.length === 0) return undefined;
  return present.every((value) => value === true);
}

/**
 * Normalised fence version: absent/garbage reads as 0, as every other reader
 * of `stockVersion` does.
 */
export function stockVersionOf(doc: Record<string, any> | null | undefined): number {
  const value =
    doc && typeof doc === "object" ? (doc as Record<string, any>).stockVersion : undefined;
  const version = Number(value || 0);
  return Number.isFinite(version) ? version : 0;
}

/** True when any availability flag differs between the two snapshots. */
export function hasStockTripletChanged(
  before: Record<string, any> | null | undefined,
  after: Record<string, any> | null | undefined,
): boolean {
  if (!before || typeof before !== "object" || !after || typeof after !== "object") {
    return false;
  }
  return PRODUCT_STOCK_FIELDS.some((field) => before[field] !== after[field]);
}
