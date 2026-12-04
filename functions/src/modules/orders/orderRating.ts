import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { resolveOrderBranchId } from "../../core/middleware";

/**
 * Customer order ratings — POST /orders/rate.
 *
 * Why this exists: the customer app used to keep a submitted rating in
 * `localStorage` only, so the store never saw it. This module is the single
 * server-side writer of `order_ratings/{orderId}` (Admin SDK only; the rules
 * tripwire denies every client read and write).
 *
 * Contract enforced here:
 *   - the caller's verified uid must own the order (customerId or userId — the
 *     same ownership pair the customer-cancel path and the rules use);
 *   - only a FULFILLED, terminal order can be rated (DELIVERED / COMPLETED /
 *     PICKED_UP). CANCELLED and every in-progress status are a 409;
 *   - one rating per order: the first write creates, a repeat by the SAME uid is
 *     idempotent (200 returning the STORED rating), a repeat by a DIFFERENT uid
 *     is a 409. Both decisions are made inside one transaction on the rating
 *     document, so two devices cannot race a "second" rating into existence.
 *
 * The rating is an immutable artifact: no update path exists by design, so a
 * customer cannot re-score after the fact and skew the store's numbers.
 */

/**
 * Statuses that mean "the customer received the food". An allowlist, not a
 * `terminal` flag: REFUNDED/FAILED are terminal too but there is nothing to
 * rate. Mirrors the Delivery codes written by orderStatus.ts.
 */
const RATEABLE_STATUS_CODES: ReadonlySet<string> = new Set([
  "DELIVERED",
  "COMPLETED",
  "PICKED_UP",
]);

/** Max stored tag length, mirrored from the Zod boundary (orderRatingSchema). */
const MAX_TAG_LENGTH = 40;
/** Max stored tags, mirrored from the Zod boundary. */
const MAX_TAGS = 5;
/** Store ids longer than this are a client-copied payload, not a lookup key. */
const MAX_ID_LENGTH = 128;

export interface OrderRatingInput {
  orderId: string;
  /** The ID-token uid. NEVER a body-supplied identity. */
  uid: string;
  stars: number;
  tags?: string[];
  comment?: string;
}

export interface OrderRatingRecord {
  orderId: string;
  uid: string;
  stars: number;
  tags: string[];
  /** Absent when the customer left no comment. */
  comment?: string;
  /** Authoritative branch of the order, when one resolves. */
  branchId: string | null;
  /** Store the order was placed at, when the order carries one. */
  storeId: string | null;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface CreateOrderRatingResult {
  rating: OrderRatingRecord;
  /** False when this call replayed an existing rating by the same uid. */
  created: boolean;
}

/**
 * Legacy docs may store `status` as a plain string; new docs store a map.
 * Same normalisation the customer-cancel path applies.
 */
function readStatusCode(order: Record<string, any>): string {
  const raw =
    typeof order?.status === "object" && order?.status !== null
      ? order.status.code
      : order?.status;
  return String(raw ?? "")
    .trim()
    .toUpperCase();
}

/** The store the order was placed at: explicit `storeId`, else the nested snapshot. */
function readStoreId(order: Record<string, any>): string | null {
  const explicit = typeof order?.storeId === "string" ? order.storeId.trim() : "";
  if (explicit && explicit.length <= MAX_ID_LENGTH) {
    return explicit;
  }
  const nested = order?.store;
  const nestedId = typeof nested?.id === "string" ? nested.id.trim() : "";
  if (
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    nestedId &&
    nestedId.length <= MAX_ID_LENGTH
  ) {
    return nestedId;
  }
  return null;
}

/**
 * Trim, drop empties, dedupe (first occurrence wins) and bound. The Zod
 * boundary already enforces this for the HTTP path; the service repeats it so
 * an internal caller cannot store duplicates or an unbounded payload.
 */
export function normaliseRatingTags(tags: readonly string[] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (!tag || tag.length > MAX_TAG_LENGTH || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length === MAX_TAGS) break;
  }
  return out;
}

/**
 * A Firebase ANONYMOUS-auth caller is a guest: a guest order is still rateable
 * in principle only by an account, and the product rule is that guests cannot
 * rate (there is no durable identity to attach the rating to).
 *
 * An unauthenticated request never reaches this predicate — `requireAuth`
 * answers 401 first, which is the established contract for that route stack.
 */
export function isAnonymousAuthUser(
  user: { firebase?: { sign_in_provider?: string } } | undefined
): boolean {
  return user?.firebase?.sign_in_provider === "anonymous";
}

/**
 * Coerce a stored document into the response shape. Fields are read
 * defensively: a document written by an older/other writer must not crash the
 * idempotent replay.
 */
function toRating(data: Record<string, any>): OrderRatingRecord {
  const rating: OrderRatingRecord = {
    orderId: String(data.orderId ?? ""),
    uid: String(data.uid ?? ""),
    stars: Number(data.stars),
    tags: Array.isArray(data.tags) ? (data.tags as string[]) : [],
    branchId: typeof data.branchId === "string" ? data.branchId : null,
    storeId: typeof data.storeId === "string" ? data.storeId : null,
    createdAt: data.createdAt ?? null,
    updatedAt: data.updatedAt ?? null,
  };
  if (typeof data.comment === "string" && data.comment) rating.comment = data.comment;
  return rating;
}

export async function createOrderRating(
  input: OrderRatingInput
): Promise<CreateOrderRatingResult> {
  const orderId = String(input.orderId || "").trim();
  const uid = String(input.uid || "").trim();
  if (!orderId) {
    throw serviceError("ORDER_ID_REQUIRED", "orderId is required", 400);
  }
  if (!uid) {
    throw serviceError("UNAUTHORIZED", "Authentication required", 401);
  }

  const stars = input.stars;
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    throw serviceError("INVALID_RATING", "stars must be an integer between 1 and 5", 400);
  }
  const tags = normaliseRatingTags(input.tags);
  const comment = typeof input.comment === "string" ? input.comment.trim() : "";

  const orderRef = db.collection("orders").doc(orderId);
  const ratingRef = db.collection("order_ratings").doc(orderId);

  const result = await db.runTransaction<
    { rating: OrderRatingRecord; created: false } | { created: true }
  >(async (tx) => {
    // 1. One rating per order. Reading the rating FIRST means a replayed
    // request is answered from the stored document without paying for the
    // order read, and no path below can overwrite an existing rating.
    const existing = await tx.get(ratingRef);
    if (existing.exists) {
      const stored = (existing.data() || {}) as Record<string, any>;
      if (stored.uid === uid) {
        return { rating: toRating(stored), created: false };
      }
      throw serviceError(
        "ORDER_ALREADY_RATED",
        "This order has already been rated by another account.",
        409
      );
    }

    // 2. The order must exist, belong to the caller, and be a fulfilled,
    // terminal order. All of it is decided on the transactional snapshot.
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw serviceError("ORDER_NOT_FOUND", `Order ${orderId} not found`, 404);
    }
    const order = (orderSnap.data() || {}) as Record<string, any>;

    // Ownership is checked BEFORE the status, so a probe cannot learn another
    // account's order state (403 covers both "not yours" and "no such order
    // in your account").
    if (order.customerId !== uid && order.userId !== uid) {
      throw serviceError(
        "ORDER_NOT_OWNED",
        "This order does not belong to the signed-in account.",
        403
      );
    }

    const statusCode = readStatusCode(order);
    if (!RATEABLE_STATUS_CODES.has(statusCode)) {
      throw serviceError(
        "ORDER_NOT_RATEABLE",
        "Only delivered or completed orders can be rated.",
        409
      );
    }

    // 3. Branch/store are stamped from the ORDER, never from the body: a
    // client-supplied branch could park the rating against the wrong outlet.
    // The explicit branchId is the same client-claim the staff paths read;
    // otherwise the authoritative stores/{id}.partnerBranchId mapping resolves.
    const explicitBranchId =
      typeof order.branchId === "string" && order.branchId.trim()
        ? order.branchId.trim()
        : null;
    const branchId = explicitBranchId ?? (await resolveOrderBranchId(order, tx));

    const payload: Record<string, any> = {
      orderId,
      uid,
      stars,
      tags,
      // The doc id already pins the rating to the order; the field is kept so a
      // collection query/export is self-describing.
      branchId,
      storeId: readStoreId(order),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    // Firestore rejects an explicit `undefined`; omit the field entirely when
    // there is no comment rather than store an empty string.
    if (comment) payload.comment = comment;

    tx.set(ratingRef, payload);
    return { created: true };
  });

  if (!result.created) return result;

  // The create response must carry the STORED document (resolved
  // server timestamps), not the in-transaction payload whose timestamp is
  // still a sentinel. One extra read on the first-rating path only; a replay
  // above returns the stored document directly.
  const committed = await ratingRef.get();
  const stored = committed.exists ? (committed.data() || {}) : {};
  return { rating: toRating(stored), created: true };
}
