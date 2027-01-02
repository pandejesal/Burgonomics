import { isPetpoojaEnabled } from "../petpooja/client";

/**
 * Order-time Petpooja catalog mapping gate.
 *
 * When the POS bridge is enabled AND this outlet is linked to a Petpooja
 * storefront (`linkedRestId` resolved from the storefront/private link), every
 * priced line must resolve to a verified POS item and belong to the SAME
 * storefront restId. Otherwise checkout would bill the customer (and online
 * payment would capture money) only for `orderPush` to park the order as
 * `blocked_configuration` with no kitchen ticket.
 *
 * Identity parity with `orderPush.catalogPosItemId`:
 *   1. `products/{id}.petpoojaItemId` (menu-sync join key), or
 *   2. a legacy synced doc id `prod_<branchId>_<petpoojaItemId>` stripped by
 *      exact prefix for THIS branch.
 *
 * The storefront restId comparison also rejects stale legacy `prd_*` rows
 * (`restId: "rest_navrangpura"` on an outlet whose live scope is `dzk8i3gy`)
 * and partner-created combos that carry no POS identity at all.
 */
export function catalogPetpoojaItemId(
  productId: unknown,
  productData: Record<string, any> | null | undefined,
  branchId?: string | null
): string {
  const declared = productData?.petpoojaItemId;
  if (declared !== undefined && declared !== null && String(declared).trim() !== "") {
    return String(declared).trim();
  }
  const id = typeof productId === "string" ? productId : "";
  const branch = typeof branchId === "string" ? branchId.trim() : "";
  if (branch && id) {
    const prefix = `prod_${branch}_`;
    if (id.startsWith(prefix)) return id.slice(prefix.length);
  }
  return "";
}

export type PetpoojaMappingGap = "missing_item_id" | "rest_id_mismatch";

/**
 * Returns the mapping gap for one priced product, or null when the product is
 * either not subject to the POS gate (bridge disabled / outlet unlinked) or
 * carries a valid identity + matching restId.
 */
export function petpoojaCatalogMappingGap(args: {
  productId: string;
  product: Record<string, any>;
  branchId: string;
  linkedRestId: string | null | undefined;
}): PetpoojaMappingGap | null {
  if (!isPetpoojaEnabled()) return null;
  const linkedRestId =
    typeof args.linkedRestId === "string" ? args.linkedRestId.trim() : "";
  if (!linkedRestId) return null;
  const posItemId = catalogPetpoojaItemId(args.productId, args.product, args.branchId);
  if (!posItemId) return "missing_item_id";
  const productRestId =
    typeof args.product?.restId === "string" ? args.product.restId.trim() : "";
  if (!productRestId || productRestId !== linkedRestId) return "rest_id_mismatch";
  return null;
}
