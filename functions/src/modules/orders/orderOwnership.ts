/**
 * Canonical order-owner resolution (W7-R5-F6).
 *
 * Orders carry TWO ownership aliases: `customerId` (canonical, written by the
 * customer checkout and by the guest migration) and `userId` (legacy). Reading
 * them as an OR — `order.customerId === uid || order.userId === uid` — lets one
 * account act on an order that names it only as a STALE alias, and lets an
 * order whose two aliases disagree (customerId=A, userId=B) be claimed by
 * either account. That is exactly the bug `customerCoins.assertAdjustmentScope`
 * (W6-R5-F6) fixed for staff coin corrections; this module is the shared
 * resolver so no reader re-implements the rule.
 *
 * The canonical rule, identical to `assertAdjustmentScope`:
 *   - `customerId` is the owner;
 *   - `userId` is the fallback ONLY when `customerId` is ABSENT (legacy docs);
 *   - a present-but-disagreeing `userId` is NOT ownership. The one accepted
 *     pairing is the GUEST MIGRATION stamp: `auth/guestMigration.ts` rewrites
 *     `orders.customerId` to the permanent uid, leaves `userId` on the
 *     anonymous source uid, and stamps that uid in `originalCustomerId`, so
 *     only `originalCustomerId === userId` makes the disagreement legitimate.
 *
 * Two policies are exposed because the callers differ:
 *   - `isOrderOwnedByAlias` is the STRICT predicate (customerCoins parity): a
 *     conflicting order belongs to NOBODY until it is reconciled.
 *   - `isOrderOwnedByCanonicalUid` allows the canonical owner of a conflicting
 *     order to act on its own record while still refusing the disagreeing
 *     alias. Customer-facing writes (a rating on one's own order) use this: the
 *     canonical account is not the source of the contradiction, and refusing it
 *     would lock a customer out of their own order. Staff money/authority
 *     actions keep the stricter predicate.
 */

export interface OrderOwnership {
  /** Canonical owner uid, or null when the order names no usable account. */
  ownerUid: string | null;
  /** The secondary alias when it is present and differs from the canonical uid. */
  aliasUid: string | null;
  /** True when two present aliases disagree (before the migration exception). */
  conflict: boolean;
  /** True when the disagreement is the stamped guest-migration pairing. */
  guestMigrated: boolean;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Resolves the ownership aliases of an order document. Pure: no reads, no
 * trust in anything except the documented fields.
 */
export function resolveOrderOwnership(
  order: Record<string, any> | null | undefined
): OrderOwnership {
  if (!order || typeof order !== "object") {
    return { ownerUid: null, aliasUid: null, conflict: false, guestMigrated: false };
  }

  const customerId = nonEmptyString(order.customerId);
  const userId = nonEmptyString(order.userId);

  // `customerId` is canonical; `userId` is the legacy fallback ONLY when the
  // canonical field is absent (mirrors assertAdjustmentScope's
  // `order.customerId === undefined ? order.userId : order.customerId`).
  const ownerUid = order.customerId === undefined ? userId : customerId;

  const conflict =
    order.userId !== undefined && userId !== null && userId !== ownerUid;
  const guestMigrated =
    conflict &&
    typeof order.originalCustomerId === "string" &&
    order.originalCustomerId !== "" &&
    order.originalCustomerId === order.userId;

  return {
    ownerUid,
    aliasUid: conflict ? userId : null,
    conflict,
    guestMigrated,
  };
}

/**
 * STRICT ownership (customerCoins parity). A disagreeing alias makes the order
 * unowned until reconciled — even for the canonical account — unless the
 * guest-migration stamp proves the pairing.
 */
export function isOrderOwnedByAlias(
  order: Record<string, any> | null | undefined,
  uid: unknown
): boolean {
  const { ownerUid, conflict, guestMigrated } = resolveOrderOwnership(order);
  if (typeof uid !== "string" || !uid || !ownerUid) return false;
  if (conflict && !guestMigrated) return false;
  return ownerUid === uid;
}

/**
 * Canonical ownership for customer-facing writes: the canonical account owns
 * the order even when a stale alias disagrees, and the disagreeing alias never
 * does.
 */
export function isOrderOwnedByCanonicalUid(
  order: Record<string, any> | null | undefined,
  uid: unknown
): boolean {
  const { ownerUid } = resolveOrderOwnership(order);
  if (typeof uid !== "string" || !uid || !ownerUid) return false;
  return ownerUid === uid;
}
