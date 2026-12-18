import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { MAX_STORE_REFERENCE_LENGTH, resolveStoreBranchId } from "../../core/middleware";
import { MAX_RATING_COMMENT_LENGTH, ORDER_ID_PATTERN } from "../../core/validation";
import { isOrderOwnedByCanonicalUid } from "./orderOwnership";
import { COMPLETED_STATUS_CODES } from "./orderStatus";

/**
 * Customer order ratings — POST /orders/rate.
 *
 * Why this exists: the customer app used to keep a submitted rating in
 * `localStorage` only, so the store never saw it. This module is the single
 * server-side writer of `order_ratings/{orderId}` (Admin SDK only; the rules
 * tripwire denies every client read and write).
 *
 * Contract enforced here:
 *   - a guest (Firebase anonymous auth) is refused 403 BEFORE any read — the
 *     route gates it too, the service repeats it for direct callers;
 *   - `orderId` must be one Firestore document id (`^[A-Za-z0-9_-]+$`), so a
 *     slash or `..` is a 400, never a raw SDK throw;
 *   - the caller's verified uid must own the order (customerId or userId — the
 *     same ownership pair the customer-cancel path and the rules use). An
 *     order that does not exist and an order that belongs to someone else
 *     answer the SAME 403, so the endpoint is not an existence oracle;
 *   - only a FULFILLED, terminal order can be rated (DELIVERED / COMPLETED /
 *     PICKED_UP). CANCELLED and every in-progress status are a 409;
 *   - one rating per order: the first write creates, a repeat by the SAME uid is
 *     idempotent (200 returning the STORED rating), a repeat by a DIFFERENT uid
 *     is a 409. Both decisions are made inside one transaction on the rating
 *     document, so two devices cannot race a "second" rating into existence;
 *   - a transaction that exhausts its retries on ABORTED / FAILED_PRECONDITION
 *     is re-checked: a rating already stored for THIS uid is replayed as the
 *     same 200 instead of a false 500 (the commit may have landed), anything
 *     else rethrows.
 *
 * The rating is an immutable artifact: no update path exists by design, so a
 * customer cannot re-score after the fact and skew the store's numbers.
 */

/**
 * Statuses that mean "the customer received the food". An allowlist, not a
 * `terminal` flag: REFUNDED/FAILED are terminal too but there is nothing to
 * rate. This is the ONE canonical completed family (orderStatus.ts), aliased
 * rather than copied so a new fulfilled code is rateable the moment it is
 * declared — never re-list the codes here.
 */
export const RATEABLE_STATUS_CODES: ReadonlySet<string> = COMPLETED_STATUS_CODES;

/** Max stored tag length, mirrored from the Zod boundary (orderRatingSchema). */
const MAX_TAG_LENGTH = 40;
/** Max stored tags, mirrored from the Zod boundary. */
const MAX_TAGS = 5;

/**
 * Attempts the SDK makes before it gives up on a contended transaction. The
 * default (5) is too thin for `orders/{id}`: POS webhooks merge into that same
 * document while the customer rates it, so a routine burst can exhaust the
 * budget and surface ABORTED as a 500 for a rating that may already be stored.
 */
const TRANSACTION_MAX_ATTEMPTS = 10;

/**
 * gRPC statuses that mean "the transaction lost a race, try again": ABORTED
 * (10) and FAILED_PRECONDITION (9). Numeric on the SDK error; the string
 * aliases are accepted for wrapped/rethrown transports.
 */
const RETRYABLE_TRANSACTION_CODES: ReadonlySet<string> = new Set([
  "aborted",
  "failed-precondition",
  "failed_precondition",
]);

export interface OrderRatingInput {
  orderId: string;
  /** The ID-token uid. NEVER a body-supplied identity. */
  uid: string;
  stars: number;
  tags?: string[];
  comment?: string;
  /**
   * True for a Firebase anonymous-auth caller. The route answers 403 before
   * the service, but the gate is repeated here so a direct caller cannot skip
   * it: a guest has no durable identity to attach a rating to.
   */
  isAnonymous?: boolean;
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

/**
 * The store reference an order carries: explicit `storeId`, else the nested
 * snapshot. Both are client-copyable, so a CONFLICT is reported separately
 * instead of being collapsed into "no store": an order whose two references
 * name different stores describes two different stores, and no branch may be
 * stamped from that contradiction. Mirrors `resolveOrderBranchId` in
 * core/middleware.ts, including the shared length cap on a lookup key.
 */
function readStoreReference(order: Record<string, any>): {
  storeId: string | null;
  conflicting: boolean;
} {
  const candidates: string[] = [];
  const explicit = typeof order?.storeId === "string" ? order.storeId.trim() : "";
  if (explicit && explicit.length <= MAX_STORE_REFERENCE_LENGTH) {
    candidates.push(explicit);
  }
  const nested = order?.store;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedId = typeof nested.id === "string" ? nested.id.trim() : "";
    if (nestedId && nestedId.length <= MAX_STORE_REFERENCE_LENGTH) {
      candidates.push(nestedId);
    }
  }
  if (new Set(candidates).size > 1) {
    return { storeId: null, conflicting: true };
  }
  return { storeId: candidates[0] ?? null, conflicting: false };
}

/**
 * Branch stamped on the rating (W7-R5-F7).
 *
 * The store->branch mapping is resolved FIRST, exactly like the store
 * reference itself:
 * a rating that trusted the client-written `order.branchId` could be filed
 * against an outlet the order was never placed at. When the store resolves a
 * branch it is authoritative, and a disagreeing order claim yields `null`
 * (never the forged claim, never the conflicting authoritative value silently
 * overriding a claim to another live outlet). Only an order with NO usable
 * store reference falls back to its own `branchId`, and a self-contradictory
 * store pair stamps nothing at all.
 */
async function resolveRatingBranchId(
  order: Record<string, any>,
  storeReference: { storeId: string | null; conflicting: boolean },
  transaction: Pick<FirebaseFirestore.Transaction, "get"> | undefined
): Promise<string | null> {
  const claimedBranchId =
    typeof order?.branchId === "string" && order.branchId.trim()
      ? order.branchId.trim()
      : null;
  if (storeReference.conflicting) return null;
  const storeBranchId = storeReference.storeId
    ? await resolveStoreBranchId(storeReference.storeId, transaction)
    : null;
  if (!storeBranchId) return claimedBranchId;
  if (claimedBranchId && claimedBranchId !== storeBranchId) return null;
  return storeBranchId;
}

/**
 * Trim and cap the comment exactly as the Zod boundary does. The route already
 * rejects an over-long comment with a 400; the service repeats the cap so a
 * direct caller cannot store an unbounded free-text blob.
 */
function readComment(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed.length > MAX_RATING_COMMENT_LENGTH
    ? trimmed.slice(0, MAX_RATING_COMMENT_LENGTH).trimEnd()
    : trimmed;
}

/** True when the transaction error is a lost race, not a business refusal. */
function isTransactionContentionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") return code === 9 || code === 10;
  if (typeof code === "string") {
    const normalised = code.trim().toLowerCase();
    return normalised === "9" || normalised === "10" || RETRYABLE_TRANSACTION_CODES.has(normalised);
  }
  return false;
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
  // 0. Guests are refused FIRST, before any read: there is no durable identity
  // to attach a rating to, and a direct caller must not be able to skip the
  // route-level gate.
  if (input.isAnonymous === true) {
    throw serviceError("GUEST_NOT_ALLOWED", "Sign in to rate an order.", 403);
  }

  const orderId = String(input.orderId || "").trim();
  const uid = String(input.uid || "").trim();
  if (!orderId) {
    throw serviceError("ORDER_ID_REQUIRED", "orderId is required", 400);
  }
  // `orders/{id}` must be a single document id. A slash or `..` would make
  // `db.doc()` throw a raw FirebaseError (500) instead of a refusal; the route
  // schema rejects it at the boundary, the service repeats it for direct
  // callers.
  if (!ORDER_ID_PATTERN.test(orderId)) {
    throw serviceError(
      "INVALID_ORDER_ID",
      "orderId may contain only letters, digits, hyphens and underscores",
      400
    );
  }
  if (!uid) {
    throw serviceError("UNAUTHORIZED", "Authentication required", 401);
  }

  const stars = input.stars;
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    throw serviceError("INVALID_RATING", "stars must be an integer between 1 and 5", 400);
  }
  const tags = normaliseRatingTags(input.tags);
  const comment = readComment(input.comment);

  const orderRef = db.collection("orders").doc(orderId);
  const ratingRef = db.collection("order_ratings").doc(orderId);

  let result: { rating: OrderRatingRecord; created: false } | { created: true };
  try {
    result = await db.runTransaction<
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

      // 2. The order must exist and belong to the caller. Absent and foreign
      // answer the SAME 403 so the endpoint is not an order-existence oracle.
      //
      // Ownership is CANONICAL (W7-R5-F6): `customerId` owns the order, `userId`
      // is a legacy fallback only when `customerId` is absent, and an order
      // whose two aliases disagree is owned by the canonical account ONLY — the
      // stale alias can no longer rate it. Before this, `customerId === uid ||
      // userId === uid` let {customerId:A, userId:B} be rated by either account.
      const orderSnap = await tx.get(orderRef);
      const order = (orderSnap.exists ? orderSnap.data() || {} : {}) as Record<string, any>;
      if (!orderSnap.exists || !isOrderOwnedByCanonicalUid(order, uid)) {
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
      // The authoritative store->branch mapping is resolved first; the order's
      // own `branchId` is only a fallback for an order with no linked store
      // (W7-R5-F7).
      const storeReference = readStoreReference(order);
      const branchId = await resolveRatingBranchId(order, storeReference, tx);

      const payload: Record<string, any> = {
        orderId,
        uid,
        stars,
        tags,
        // The doc id already pins the rating to the order; the field is kept so a
        // collection query/export is self-describing.
        branchId,
        storeId: storeReference.storeId,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      // Firestore rejects an explicit `undefined`; omit the field entirely when
      // there is no comment rather than store an empty string.
      if (comment) payload.comment = comment;

      tx.set(ratingRef, payload);
      return { created: true };
    }, { maxAttempts: TRANSACTION_MAX_ATTEMPTS });
  } catch (err) {
    if (!isTransactionContentionError(err)) throw err;

    // The last attempt may have COMMITTED before the SDK reported exhaustion
    // (a write can land and the acknowledgement still be lost to contention).
    // A rating now stored for THIS uid means the write happened: answer it as
    // the same idempotent 200 a replay gets instead of a false 500. Anything
    // else — nothing stored, or someone else's rating — surfaces unchanged.
    let stored: Record<string, any> | null = null;
    try {
      const snap = await ratingRef.get();
      if (snap.exists) {
        const data = (snap.data() || {}) as Record<string, any>;
        if (data.uid === uid) stored = data;
      }
    } catch {
      // The recovery read failed too; the original contention error is the
      // truthful answer.
      stored = null;
    }
    if (!stored) throw err;
    return { rating: toRating(stored), created: false };
  }

  if (!result.created) return result;

  // The create response must carry the STORED document (resolved
  // server timestamps), not the in-transaction payload whose timestamp is
  // still a sentinel. One extra read on the first-rating path only; a replay
  // above returns the stored document directly.
  const committed = await ratingRef.get();
  const stored = committed.exists ? (committed.data() || {}) : {};
  return { rating: toRating(stored), created: true };
}
