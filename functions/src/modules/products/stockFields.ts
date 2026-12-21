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
 * legacy docs that carry only some of the triplet. `undefined` when no flag
 * is a boolean (nothing asserted — callers keep their fresh-doc default).
 */
export function effectiveStockValue(
  doc: Record<string, any> | null | undefined,
): boolean | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const values = PRODUCT_STOCK_FIELDS.map((field) => doc[field]);
  if (!values.some((value) => typeof value === "boolean")) return undefined;
  return values.every((value) => value !== false);
}
