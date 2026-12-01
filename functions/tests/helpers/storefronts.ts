/**
 * A production-shaped customer storefront document for test fixtures (A4).
 *
 * Production data is 16 storefronts and every one records the branch it belongs
 * to. An online order is only orderable through such a document, so any fixture
 * that seeds a branch an online order will be priced against must seed the
 * matching `stores/<id>` row too — otherwise the outlet gate refuses the order
 * with STORE_NOT_LINKED (fail closed, never a synthesised open storefront).
 */
export function openStorefront(
  partnerBranchId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return { partnerBranchId, isOpen: true, ...overrides };
}
