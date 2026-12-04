import { db } from "../../core/firebase";
import {
  assertBranchAccess,
  isBrandAdminClaim,
  type StaffCaller,
} from "../../core/middleware";

/**
 * Read path for the server-only `order_ratings` collection.
 *
 * `modules/orders/orderRating.ts` is the ONLY writer; `firestore.rules` denies
 * every client read and write, so a store had no way to see its own scores.
 * This module is the partner-facing read: ONE bounded, index-backed query per
 * request, no writes, and a projection that cannot carry a customer identity.
 *
 * Bounded by design: the summary covers the returned window (the newest
 * `limit` ratings for the branch), not the collection's lifetime total. A
 * lifetime aggregate would need a second, different index and a full scan —
 * deliberately out of scope for v1.
 */

export const RATINGS_COLLECTION = "order_ratings";
export const DEFAULT_RATINGS_LIMIT = 50;
export const MAX_RATINGS_LIMIT = 200;
/** The doc may hold 1000 chars (`MAX_RATING_COMMENT_LENGTH`); the response never does. */
export const MAX_RESPONSE_COMMENT_LENGTH = 280;
export const MAX_TOP_TAGS = 10;

const MAX_BRANCH_ID_LENGTH = 128;
/** Read-side ceiling mirroring the writer's 40-char tag limit (orderRating.ts). */
const MAX_RESPONSE_TAG_LENGTH = 40;
/**
 * Defensive ceiling above the writer's 5-tag cap: legacy or planted docs may
 * hold more, but one doc can never inflate a 200-doc response unbounded.
 */
const MAX_RESPONSE_TAGS_PER_RATING = 20;

export class RatingsReadError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = "RatingsReadError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** The subset of a rating document the response may expose. */
export interface RecentRating {
  orderId: string;
  stars: number;
  tags: string[];
  /** Present only when the customer left a non-empty comment (<= 280 chars). */
  comment?: string;
  createdAt: string | null;
}

export interface RatingsSummary {
  /** Ratings in the returned window (<= the requested limit). */
  count: number;
  /** Mean of `stars`, rounded to 2 decimals; null when the window is empty. */
  averageStars: number | null;
  distribution: Record<"1" | "2" | "3" | "4" | "5", number>;
  topTags: Array<{ tag: string; count: number }>;
}

export interface BranchRatingsResponse {
  ok: true;
  branchId: string;
  summary: RatingsSummary;
  recent: RecentRating[];
}

export interface ReadBranchRatingsInput {
  /** The verified ID-token caller. Never a body/query-supplied identity. */
  caller: StaffCaller | undefined;
  /** Raw `?branchId=` value; the service normalises and authorises it. */
  branchId?: unknown;
  /** Raw `?limit=` value; the service validates and clamps it. */
  limit?: unknown;
}

/** Branch ids the caller holds in its claim, non-empty strings only. */
function heldBranchIds(caller: StaffCaller | undefined): string[] {
  const ids = caller?.branchIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && !!id) : [];
}

/**
 * `?branchId=` is optional on the wire only for a caller that holds exactly ONE
 * branch. A brand admin must say which branch (v1 does not aggregate across
 * branches: that needs a different index and an unbounded read), and a
 * multi-branch operator must choose one — guessing would silently report one
 * outlet's scores as another's.
 */
function readRequestedBranchId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new RatingsReadError("INVALID_BRANCH", "branchId must be a single value", 400);
  }
  const branchId = raw.trim();
  if (!branchId) return null;
  if (branchId.length > MAX_BRANCH_ID_LENGTH) {
    throw new RatingsReadError("INVALID_BRANCH", "branchId is not a valid branch id", 400);
  }
  return branchId;
}

/**
 * Resolves the branch this request may read.
 *
 * Ownership is the SAME helper the store-status and settlement routes use
 * (`assertBranchAccess` / `isBrandAdminClaim`): brand admins pass any branch,
 * every scoped role must hold the branch in `caller.branchIds`. A refusal is
 * surfaced as 403 `BRANCH_FORBIDDEN` so the client can tell a scope denial
 * apart from a bad request.
 */
export function resolveRatingsBranch(
  caller: StaffCaller | undefined,
  requestedBranchId: string | null
): string {
  if (!caller?.uid) {
    throw new RatingsReadError("UNAUTHORIZED", "Unauthorized: authentication required", 401);
  }

  if (requestedBranchId) {
    try {
      assertBranchAccess(caller, requestedBranchId);
    } catch (error) {
      const message = String((error as { message?: unknown } | null)?.message || "");
      if (message.startsWith("Forbidden")) {
        throw new RatingsReadError(
          "BRANCH_FORBIDDEN",
          "Forbidden: branch is outside your assigned branches",
          403
        );
      }
      throw new RatingsReadError("UNAUTHORIZED", "Unauthorized: authentication required", 401);
    }
    return requestedBranchId;
  }

  if (isBrandAdminClaim(caller)) {
    throw new RatingsReadError(
      "BRANCH_REQUIRED",
      "branchId is required: ratings are read one branch at a time",
      400
    );
  }

  const held = heldBranchIds(caller);
  if (held.length === 0) {
    throw new RatingsReadError(
      "BRANCH_FORBIDDEN",
      "Forbidden: this account holds no branch",
      403
    );
  }
  if (held.length > 1) {
    throw new RatingsReadError(
      "BRANCH_REQUIRED",
      "You hold more than one branch; pass branchId to choose one",
      400
    );
  }
  return held[0];
}

/**
 * `?limit=` accepts an integer string only. Absent means the default; anything
 * non-numeric is a 400 (never a silent default, which would hide a client bug);
 * a numeric value is clamped into 1..200.
 */
export function normaliseRatingsLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_RATINGS_LIMIT;
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
    throw new RatingsReadError("INVALID_LIMIT", "limit must be an integer", 400);
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed)) {
    throw new RatingsReadError("INVALID_LIMIT", "limit must be an integer", 400);
  }
  return Math.min(MAX_RATINGS_LIMIT, Math.max(1, parsed));
}

/**
 * Remove duplicates, blank entries, non-strings and oversized values within
 * ONE document, then cap the count. Stored data is untrusted on read: a planted
 * doc must not echo a 5 KB tag into the partner response.
 */
function readTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const tag = value.trim();
    if (!tag || tag.length > MAX_RESPONSE_TAG_LENGTH || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length === MAX_RESPONSE_TAGS_PER_RATING) break;
  }
  return tags;
}

/**
 * Normalise a stored timestamp for the wire. Firestore Timestamps are not
 * JSON-friendly (`{_seconds,_nanoseconds}`), so they become ISO strings; an
 * unusable value is null rather than an invented date.
 */
function readCreatedAt(raw: unknown): string | null {
  if (typeof raw === "string") {
    const value = raw.trim();
    return value || null;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const candidate = raw as { toDate?: () => Date } | null;
  if (candidate && typeof candidate.toDate === "function") {
    const date = candidate.toDate();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

/**
 * Project one rating document to the response allowlist. `uid`, `email`,
 * `phone`, `customerId`, `storeId` and `branchId` are deliberately NOT copied:
 * nothing a customer supplied can ride along into the partner response.
 */
function projectRating(
  doc: { id?: string; data: () => unknown }
): RecentRating | null {
  const data = (doc.data() || {}) as Record<string, unknown>;
  const stars = data.stars;
  // A document without a NUMERIC 1..5 score cannot be aggregated or displayed.
  // The writer enforces a number, so a stored "5" is malformed data: coercion
  // must not let it move a partner-visible average.
  if (typeof stars !== "number" || !Number.isInteger(stars) || stars < 1 || stars > 5) return null;

  const rawOrderId = typeof data.orderId === "string" ? data.orderId.trim() : "";
  const orderId = rawOrderId || String(doc.id ?? "");
  if (!orderId) return null;

  const rating: RecentRating = {
    orderId,
    stars,
    tags: readTags(data.tags),
    createdAt: readCreatedAt(data.createdAt),
  };

  if (typeof data.comment === "string") {
    const comment = data.comment.trim().slice(0, MAX_RESPONSE_COMMENT_LENGTH).trimEnd();
    if (comment) rating.comment = comment;
  }

  return rating;
}

/** Aggregate the window: count, 2dp mean, 1..5 distribution, top 10 tags. */
export function summariseRatings(recent: readonly RecentRating[]): RatingsSummary {
  const distribution: Record<"1" | "2" | "3" | "4" | "5", number> = {
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5": 0,
  };
  const tagCounts = new Map<string, number>();
  let totalStars = 0;

  for (const rating of recent) {
    distribution[String(rating.stars) as "1" | "2" | "3" | "4" | "5"] += 1;
    totalStars += rating.stars;
    for (const tag of new Set(rating.tags)) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const count = recent.length;
  const topTags = [...tagCounts.entries()]
    .map(([tag, tagCount]) => ({ tag, count: tagCount }))
    // Most-used first; ties break alphabetically so the list is stable.
    .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
    .slice(0, MAX_TOP_TAGS);

  return {
    count,
    averageStars: count === 0 ? null : Math.round((totalStars / count) * 100) / 100,
    distribution,
    topTags,
  };
}

/**
 * Reads one branch's ratings. Read-only: no transaction, no write, no side
 * effect. Throws `RatingsReadError` for every refusal; a Firestore failure
 * (including a code-9 missing index) propagates to the route, which answers a
 * fixed 500 and logs the real error server-side.
 */
export async function readBranchRatings(
  input: ReadBranchRatingsInput
): Promise<BranchRatingsResponse> {
  const branchId = resolveRatingsBranch(input.caller, readRequestedBranchId(input.branchId));
  const limit = normaliseRatingsLimit(input.limit);

  const snapshot = await db
    .collection(RATINGS_COLLECTION)
    .where("branchId", "==", branchId)
    .orderBy("createdAt", "desc")
    .limit(limit)
    .get();

  const docs = Array.isArray(snapshot?.docs) ? snapshot.docs : [];
  const recent: RecentRating[] = [];
  for (const doc of docs) {
    const projected = projectRating(doc as { id?: string; data: () => unknown });
    if (projected) recent.push(projected);
  }

  return { ok: true, branchId, summary: summariseRatings(recent), recent };
}
