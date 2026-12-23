import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { classifyFirestoreError } from "../../core/utils/firestoreErrors";
import { isValidFirestoreDocId, isValidSingleSegmentDocId } from "../../core/docIds";
import { COUPON_RESERVATION_TTL_MS } from "../payments/lifetimes";

/**
 * THE coupon authority. One collection (`coupons`), one formula, one
 * redemption ledger (`coupon_redemptions`), one place that decides whether a
 * code is usable and how many rupees it takes off.
 *
 * Why this module exists (audit 2026-11-20, §1.6): the customer app previewed
 * discounts from `petpooja_offers` (a collection nothing writes) while the
 * server charged from `coupons` — two authorities, two answers, and a customer
 * could be shown "You saved ₹150" and then charged full price. The client also
 * decided its own preview total. Both paths are gone: the client asks the
 * server, and only this module computes a discount.
 *
 * The rules for a coupon are deliberately small and explicit (owner decision
 * 2026-11-20: offers ship, loyalty does not):
 *
 *   code             the document id, upper-cased
 *   discountType     "percent" | "flat"
 *   value            percent points, or rupees for a flat coupon
 *   minOrder         food subtotal (₹) required to use it. Since the
 *                    2026-12-16 exclusive-GST model this is the order's
 *                    PRE-GST menu food subtotal (the `pricing.foodSubtotal`
 *                    the pricing engine stamps); orders placed under the old
 *                    inclusive menu compare it against their legacy
 *                    GST-inclusive subtotal, exactly as before.
 *   maxDiscount      rupee ceiling for a percent coupon (null = no ceiling)
 *   validFrom/validTo  absolute window; both ends inclusive
 *   perCustomerLimit max redemptions by one customer (null = unlimited)
 *   totalCap         max redemptions overall (null = unlimited)
 *   branchScope      "all" or a list of branch ids
 *   customerScope    a single uid when the coupon was issued to one customer
 *   active           the kill switch staff flip in the Partner app. Only an
 *                    explicit `true` is usable; an absent field is INACTIVE
 *                    (fail-closed, same disposition as the offers scan)
 *
 * Redemption is ATOMIC and IDEMPOTENT. A slot is held the moment a payment
 * intent becomes payable (`reserveCouponInTx`, inside the same transaction that
 * stamps the server price on the order), committed when the payment is
 * confirmed, and released when the order is cancelled, the payment fails or the
 * intent expires. Every counter lives on a single document per coupon (and per
 * coupon+customer), so two concurrent checkouts CONFLICT instead of both
 * reading "one left" — the double-redemption bug is closed by construction.
 *
 * A `reserved` slot that is never committed or released (a process died
 * mid-checkout) ages out on its own TTL: usage counts only live reservations
 * plus committed ones, so an abandoned checkout cannot permanently burn the
 * last slot.
 */

export const COUPONS = "coupons";
export const COUPON_REDEMPTIONS = "coupon_redemptions";
export const COUPON_OBLIGATIONS = "coupon_obligations";
export const COUPON_STATS = "coupon_stats";
export const COUPON_CUSTOMER_USAGE = "coupon_customer_usage";
export const COUPON_ISSUES = "coupon_issues";
export const COUPON_CONFLICTS = "coupon_conflicts";
export const COUPON_GATEWAY_BINDINGS = "coupon_gateway_bindings";

/**
 * Release reasons that mean the money for this slot was RETURNED by a terminal
 * refund (`settleCouponOnTerminalRefund`).
 *
 * A released slot carrying one of these must never be committed afterwards: the
 * sale was undone and the coupon handed back to the customer, so a late
 * `payment.captured` / `order.paid`, or an obligation drain catching up, would
 * burn a coupon the customer still holds — and let one payment fund two sales.
 *
 * `gateway_non_capturable_after_ttl` is deliberately NOT a member: that release
 * is the expiry worker proving the gateway can no longer capture, so a genuine
 * late capture still settles the obligation.
 */
export const COUPON_TERMINAL_REFUND_RELEASE_REASONS: ReadonlySet<string> = new Set([
  "capture_refunded_terminal",
  // The committed-refund path writes this reason when a full refund returns a
  // COMMITTED coupon. Without it here the guard missed the newest release path,
  // so a later capture could re-commit an already-returned coupon.
  "refunded_sale_returned",
]);

export { COUPON_RESERVATION_TTL_MS };

export type CouponDiscountType = "percent" | "flat";

export interface Coupon {
  code: string;
  /**
   * The kill switch. Only an explicit stored `true` is active: a legacy
   * document without the field reads INACTIVE (fail-closed), matching the
   * `active == true` offers query and `evaluateCoupon`'s refusal.
   */
  active: boolean;
  discountType: CouponDiscountType;
  /** Percent points (percent coupon) or rupees (flat coupon). */
  value: number;
  /** Rupee ceiling for a percent coupon. null = uncapped. */
  maxDiscount: number | null;
  /**
   * Minimum food subtotal in rupees. Compared against the caller's
   * `foodSubtotal`: the order's PRE-GST menu food subtotal under the
   * 2026-12-16 exclusive model, and the legacy GST-inclusive subtotal for
   * orders persisted before it. No formula change — only what the stored
   * subtotal means flipped with the tax model.
   */
  minOrder: number;
  validFromMs: number | null;
  validToMs: number | null;
  perCustomerLimit: number | null;
  totalCap: number | null;
  branchScope: "all" | string[];
  /** A single uid, when the coupon was issued to one customer. */
  customerScope: string | null;
  title: string;
  createdBy: string | null;
  createdAtMs: number | null;
}

export type CouponReason =
  | "OK"
  | "COUPON_INVALID"
  | "COUPON_INACTIVE"
  | "COUPON_NOT_STARTED"
  | "COUPON_EXPIRED"
  | "MIN_ORDER_NOT_MET"
  | "COUPON_BRANCH_MISMATCH"
  | "COUPON_CUSTOMER_MISMATCH"
  | "COUPON_PER_CUSTOMER_LIMIT"
  | "COUPON_SIGN_IN_REQUIRED"
  | "COUPON_EXHAUSTED"
  | "COUPON_NO_DISCOUNT"
  | "COUPON_USAGE_UNAVAILABLE";

export interface CouponEvaluation {
  eligible: boolean;
  discount: number;
  reason: CouponReason;
  message: string;
}

/** Customer-facing copy. One place, so the app never invents its own text. */
export const COUPON_MESSAGES: Record<CouponReason, string> = {
  OK: "Coupon applied.",
  COUPON_INVALID: "That code isn't valid. Check the spelling and try again.",
  COUPON_INACTIVE: "This coupon is no longer active.",
  COUPON_NOT_STARTED: "This coupon isn't available yet.",
  COUPON_EXPIRED: "This coupon has expired.",
  MIN_ORDER_NOT_MET: "Your order is below the minimum for this coupon.",
  COUPON_BRANCH_MISMATCH: "This coupon isn't valid at this store.",
  COUPON_CUSTOMER_MISMATCH: "This coupon was issued to a different account.",
  COUPON_PER_CUSTOMER_LIMIT: "You have already used this coupon.",
  COUPON_SIGN_IN_REQUIRED: "Sign in to use this coupon — it is limited per customer.",
  COUPON_EXHAUSTED: "This coupon has been fully redeemed.",
  COUPON_NO_DISCOUNT:
    "This coupon doesn't take anything off this order, so it can't be applied.",
  COUPON_USAGE_UNAVAILABLE:
    "We couldn't check this coupon just now — please try again in a moment.",
};

export function couponMessage(reason: CouponReason): string {
  return COUPON_MESSAGES[reason] ?? COUPON_MESSAGES.COUPON_INVALID;
}

/**
 * Every reason a coupon can be REFUSED with, plus the order/coupon conflicts
 * `reserveCouponInTx` raises. Callers must pass these back to the customer
 * verbatim; they are never infrastructure failures.
 *
 * Explicit rather than `startsWith("COUPON_")` because `MIN_ORDER_NOT_MET` does
 * not carry the prefix — matching the prefix alone turned "add ₹99 more" into
 * "payment service temporarily unavailable".
 */
export const COUPON_REFUSAL_CODES = new Set<string>([
  "COUPON_INVALID",
  "COUPON_INACTIVE",
  "COUPON_NOT_STARTED",
  "COUPON_EXPIRED",
  "MIN_ORDER_NOT_MET",
  "COUPON_BRANCH_MISMATCH",
  "COUPON_CUSTOMER_MISMATCH",
  "COUPON_PER_CUSTOMER_LIMIT",
  "COUPON_SIGN_IN_REQUIRED",
  "COUPON_EXHAUSTED",
  "COUPON_NO_DISCOUNT",
  "COUPON_USAGE_UNAVAILABLE",
  "COUPON_ORDER_CONFLICT",
  "COUPON_PRICE_CHANGED",
  "COUPON_SLOT_WRONG_INTENT",
  "COUPON_SLOT_EXPIRED",
  // The Partner till has no coupon control (F9, 2026-11-22). A coupon sent by
  // a walk-in caller is a known, customer/staff-facing refusal, not an outage.
  "COUPON_NOT_SUPPORTED_FOR_WALKIN",
  "ORDER_ID_REQUIRED",
]);

/**
 * True when an error thrown while reserving a coupon is the CUSTOMER's to fix
 * (400/409) rather than an infrastructure failure. `createPaymentOrder` uses
 * this to rethrow the authority's message instead of masking it behind a 503.
 */
export function isCouponRefusal(err: any): boolean {
  if (!err || typeof err.code !== "string") return false;
  const status = Number(err.statusCode);
  if (status !== 400 && status !== 409) return false;
  return COUPON_REFUSAL_CODES.has(err.code);
}

/** A coupon code is normalized to at most this many characters. */
const MAX_COUPON_CODE_LENGTH = 64;

/** The document id for a code. Codes are case-insensitive; storage is upper. */
export function normalizeCouponCode(raw: unknown): string {
  const normalized = String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  // Reject over-length codes instead of truncating them: truncation can
  // silently alias two different requested codes (and turn an invalid
  // document id into a valid, unintended one).
  if (normalized.length > MAX_COUPON_CODE_LENGTH) return "";
  // A code is normalized (upper, whitespace removed, max 64) and used as a
  // Firestore document id: reject path separators, dot segments, reserved
  // `__.*__` and control characters, while keeping legacy ids with punctuation
  // (e.g. dots/colons) addressable as one segment.
  if (!normalized || !isValidSingleSegmentDocId(normalized)) return "";
  return normalized;
}

/**
 * A per-customer limit needs a real identity. The payments lane labels an
 * unauthenticated payer "guest", which is a sentinel, not a person — treating it
 * as one would give every guest in the country a shared quota.
 *
 * Anything that is not a valid single-segment Firestore document id is treated
 * the same as absent (`guest`) and never written into a doc path.
 */
export function normalizeCouponCustomer(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value || value === "guest") return null;
  if (!isValidFirestoreDocId(value)) return null;
  return value;
}

function finiteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Firestore Timestamp | ISO string | epoch ms → epoch ms (null when absent). */
function toEpochMs(value: any): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value?.toMillis === "function") {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value?.toDate === "function") {
    const date = value.toDate();
    return date instanceof Date && Number.isFinite(date.getTime()) ? date.getTime() : null;
  }
  if (typeof value?.seconds === "number") return value.seconds * 1000;
  if (typeof value?._seconds === "number") return value._seconds * 1000;
  return null;
}

/**
 * A stored counter read as a whole number, or null for "no limit".
 *
 * F1 (staging 2026-11-21): `createCoupon` writes an EXPLICIT `maxDiscount: null`
 * for a flat coupon and for a percent coupon created without a cap, and this
 * helper used to run it through `Number()` — `Number(null)` is 0, finite and
 * non-negative, so "no cap" was stored as a cap of ZERO and every discount was
 * clamped to nothing while still answering "Coupon applied.". An ABSENT field
 * behaved correctly (`Number(undefined)` is NaN), which is exactly why the bug
 * was easy to miss.
 *
 * An explicit null, an empty string or any other absent marker therefore means
 * "no limit", never "zero of something".
 */
function positiveIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = finiteNumber(value);
  if (n === null || n < 0) return null;
  return Math.floor(n);
}

/**
 * A rupee MONEY ceiling kept to the paise: flooring `maxDiscount` to a whole
 * rupee silently shrank a percent coupon's cap (₹99.50 became ₹99).
 */
function decimalOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = finiteNumber(value);
  if (n === null || n < 0) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Reads a coupon document into the canonical shape.
 *
 * Legacy shapes are ACCEPTED, not silently reinterpreted: the pre-2026-11-20
 * documents used `discount`/`value`/`amount` for the number, `type`/
 * `discountType` for "percent", `expiresAt` for the end of the window and
 * `branchId` for a single branch. Reading them through one normaliser means an
 * existing seeded code keeps working and there is still only one formula.
 * Returns null when the document cannot be a coupon at all (no numeric value).
 */
export function normalizeCoupon(code: string, raw: any): Coupon | null {
  if (!raw || typeof raw !== "object") return null;
  // The code is informational for evaluation; legacy documents written before
  // the canonical shape may omit it, so an empty code is not a refusal here.
  // Callers that need the id (management routes, redemptions) supply it.
  const normalizedCode = normalizeCouponCode(raw.code ?? code);

  const rawType = String(raw.discountType ?? raw.type ?? "").toLowerCase();
  const value =
    finiteNumber(raw.value) ?? finiteNumber(raw.discount) ?? finiteNumber(raw.amount);
  const discountType: CouponDiscountType = rawType === "percent" ? "percent" : "flat";

  // A percent coupon with no number is unusable; a flat coupon with no number
  // is unusable too. Never treat a missing value as "free".
  if (value === null || value <= 0) return null;

  const branchScopeRaw = raw.branchScope ?? raw.branchIds ?? raw.branchId;
  let branchScope: "all" | string[] = "all";
  if (Array.isArray(branchScopeRaw)) {
    branchScope = branchScopeRaw.map((b: any) => String(b)).filter(Boolean);
  } else if (typeof branchScopeRaw === "string" && branchScopeRaw.trim()) {
    // "all" is the canonical all-branches value, not a branch named "all".
    branchScope =
      branchScopeRaw.trim().toLowerCase() === "all" ? "all" : [branchScopeRaw.trim()];
  }

  // Canonical *Ms fields win: edits write them, so a stale legacy
  // validFrom/expiresAt must not shadow the edited window forever. A
  // CANONICAL KEY THAT IS PRESENT (even as an explicit null) is authoritative:
  // `validToMs: null` is how an admin CLEARS an end date, and the `??`
  // fall-through used to resurrect the legacy `expiresAt` instead.
  const validFromMs =
    "validFromMs" in raw && raw.validFromMs != null
      ? toEpochMs(raw.validFromMs)
      : toEpochMs(raw.validFrom ?? raw.startsAt);
  const validToMs =
    "validToMs" in raw
      ? toEpochMs(raw.validToMs)
      : toEpochMs(raw.validTo ?? raw.expiresAt ?? raw.validUntil);

  return {
    code: normalizedCode,
    // Fail-closed kill switch: only an EXPLICIT `active: true` is usable. A
    // legacy document with the field absent used to read as ACTIVE here while
    // the `active == true` offers query skipped it — the same document was
    // listed nowhere yet quotable. Absent is now INACTIVE everywhere: the
    // offers scan, `evaluateCoupon` (quote/reserve) and the staff list (which
    // still shows the row, marked inactive).
    active: raw.active === true,
    discountType,
    value,
    maxDiscount: decimalOrNull(raw.maxDiscount ?? raw.max_discount),
    minOrder: Math.max(0, finiteNumber(raw.minOrder ?? raw.min_order) ?? 0),
    validFromMs,
    validToMs,
    perCustomerLimit: positiveIntOrNull(
      raw.perCustomerLimit ?? raw.perCustomer ?? raw.usageLimitPerCustomer
    ),
    totalCap: positiveIntOrNull(raw.totalCap ?? raw.usageLimit ?? raw.maxRedemptions),
    branchScope,
    customerScope:
      typeof raw.customerScope === "string" && raw.customerScope.trim()
        ? raw.customerScope.trim()
        : typeof raw.customerId === "string" && raw.customerId.trim()
          ? raw.customerId.trim()
          : null,
    title: String(raw.title ?? raw.name ?? "").trim() || normalizedCode,
    createdBy: typeof raw.createdBy === "string" ? raw.createdBy : null,
    createdAtMs: toEpochMs(raw.createdAtMs ?? raw.createdAt),
  };
}

export interface CouponEvaluationContext {
  foodSubtotal: number;
  branchId?: string | null;
  nowMs: number;
  customerId?: string | null;
  /** Committed + live-reserved redemptions of this coupon (all customers). */
  totalUsed?: number;
  /** Committed + live-reserved redemptions by this customer. */
  customerUsed?: number;
}

/**
 * The ONE eligibility + discount formula. Pure: no I/O, clock passed in.
 *
 * The discount is bounded three ways and can never exceed the food subtotal:
 * percent points are clamped to (0,100], `maxDiscount` caps a percent coupon,
 * and a flat coupon is capped at what the customer is actually buying. A
 * corrupt document therefore cannot inflate the bill or produce a negative one.
 */
export function evaluateCoupon(
  coupon: Coupon | null,
  ctx: CouponEvaluationContext
): CouponEvaluation {
  const fail = (reason: CouponReason, message?: string): CouponEvaluation => ({
    eligible: false,
    discount: 0,
    reason,
    message: message ?? couponMessage(reason),
  });

  if (!coupon) return fail("COUPON_INVALID");
  if (!coupon.active) return fail("COUPON_INACTIVE");

  const nowMs = ctx.nowMs;
  if (coupon.validFromMs !== null && nowMs < coupon.validFromMs) {
    return fail("COUPON_NOT_STARTED");
  }
  if (coupon.validToMs !== null && nowMs > coupon.validToMs) {
    return fail("COUPON_EXPIRED");
  }

  if (
    coupon.customerScope &&
    String(ctx.customerId ?? "") !== coupon.customerScope
  ) {
    return fail("COUPON_CUSTOMER_MISMATCH");
  }

  if (coupon.branchScope !== "all") {
    const branchId = String(ctx.branchId ?? "");
    if (!branchId || !coupon.branchScope.includes(branchId)) {
      return fail("COUPON_BRANCH_MISMATCH");
    }
  }

  const subtotal = Math.max(0, Number(ctx.foodSubtotal) || 0);
  if (subtotal < coupon.minOrder) {
    const shortfall = Math.round((coupon.minOrder - subtotal) * 100) / 100;
    return fail(
      "MIN_ORDER_NOT_MET",
      `Add items worth ₹${shortfall} more to use this coupon.`
    );
  }

  if (
    coupon.totalCap !== null &&
    Math.max(0, Number(ctx.totalUsed) || 0) >= coupon.totalCap
  ) {
    return fail("COUPON_EXHAUSTED");
  }

  if (
    coupon.perCustomerLimit !== null &&
    !ctx.customerId
  ) {
    // The limit is per ACCOUNT. Without an identity the server cannot enforce
    // it, and a guest could redeem a one-per-customer code forever. Refuse
    // rather than quietly hand out an unlimited coupon.
    return fail("COUPON_SIGN_IN_REQUIRED");
  }

  if (
    coupon.perCustomerLimit !== null &&
    ctx.customerId &&
    Math.max(0, Number(ctx.customerUsed) || 0) >= coupon.perCustomerLimit
  ) {
    return fail("COUPON_PER_CUSTOMER_LIMIT");
  }

  // PAISE-exact: a percent discount on a fractional bill must not be rounded
  // to a whole rupee (₹194 × 10% is ₹19.40, not ₹19.00). Compute in paise, then
  // divide once; a flat coupon keeps its exact two-decimal value.
  const raw =
    coupon.discountType === "percent"
      ? Math.round(subtotal * Math.min(100, Math.max(0, coupon.value))) / 100
      : Math.round(coupon.value * 100) / 100;
  const capped =
    coupon.maxDiscount !== null ? Math.min(raw, coupon.maxDiscount) : raw;
  const discount = Math.round(Math.max(0, Math.min(capped, subtotal)) * 100) / 100;

  // F1 (staging 2026-11-21): "Coupon applied." may only be said when money
  // actually comes off. A coupon that would take ₹0 (a corrupt document, a
  // percentage that rounds to nothing on a small bill, or a cap of 0) is
  // REFUSED with its own reason, so the customer is never told a discount
  // applied while paying full price.
  if (discount <= 0) {
    return fail("COUPON_NO_DISCOUNT");
  }

  return {
    eligible: true,
    discount,
    reason: "OK",
    message: couponMessage("OK"),
  };
}

// ---------------------------------------------------------------------------
// Usage counters
// ---------------------------------------------------------------------------

interface UsageCounter {
  committed: number;
  reservations: Record<string, { expiresAtMs: number; held?: boolean }>;
}

function counterFrom(data: any): UsageCounter {
  const reservations: UsageCounter['reservations'] = {};
  const raw = data?.reservations;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, any>)) {
      const expiresAtMs = Number((value as any)?.expiresAtMs);
      if (Number.isFinite(expiresAtMs)) reservations[key] = { expiresAtMs, held: (value as any)?.held === true };
    }
  }
  return {
    committed: Math.max(0, Math.floor(Number(data?.committed) || 0)),
    reservations,
  };
}

/**
 * Committed + live-reserved. A reservation no longer holds a slot once its OWN
 * `expiresAtMs` has passed — `held` only records that the entry is bound to a
 * payment intent, it never outranks the entry's clock.
 *
 * Why this matters: an ONLINE checkout used to reserve with a 7-day hold, so a
 * customer who opened Razorpay and dismissed it kept the last slot (or their
 * per-customer quota) for a week without paying. The hold is now the payable
 * life of the intent (see `reserveCouponInTx`), so an abandoned intent stops
 * counting when the intent it paid for stops being payable.
 *
 * POST-TTL IS FREE BY DESIGN. Once `expiresAtMs` passes, the slot is genuinely
 * available to another checkout — there is no "pending obligation still holds
 * it" second count (the dead `unpaidPendingObligations` scan was removed). That
 * is safe ONLY because the commit rule is closed at the other end: a capture
 * that lands after expiry is refused and flagged by `commitCouponRedemption`,
 * so an old order can never take the slot a competitor now holds. Captures
 * inside the window COMMIT the redemption, so paid money still counts for ever.
 */
export function liveUsage(counter: UsageCounter, nowMs: number): number {
  let live = 0;
  for (const entry of Object.values(counter.reservations)) {
    if (entry.expiresAtMs > nowMs) live += 1;
  }
  return counter.committed + live;
}

/** True while this redemption's own live reservation is counted in `counter`. */
function ownReservationLive(
  counter: UsageCounter,
  redemptionId: string,
  nowMs: number
): boolean {
  const own = counter.reservations[redemptionId];
  return !!own && own.expiresAtMs > nowMs;
}

/**
 * Committed + live-reserved usage WITHOUT this redemption's own still-live
 * reservation. A commit/commitNow retry compares the coupon rules against the
 * usage OTHER checkouts hold, not against the slot it is about to convert from
 * reserved to committed (which would self-refuse at an exact cap).
 */
function liveUsageExcludingOwn(
  counter: UsageCounter,
  redemptionId: string,
  nowMs: number
): number {
  return Math.max(
    0,
    liveUsage(counter, nowMs) - (ownReservationLive(counter, redemptionId, nowMs) ? 1 : 0)
  );
}

export function couponStatsRef(code: string): any {
  const normalized = normalizeCouponCode(code);
  if (!normalized) {
    throw couponError("COUPON_INVALID", couponMessage("COUPON_INVALID"), 400);
  }
  return db.collection(COUPON_STATS).doc(normalized);
}

export function couponUsageRef(code: string, customerId: string): any {
  const normalized = normalizeCouponCode(code);
  if (!normalized) {
    throw couponError("COUPON_INVALID", couponMessage("COUPON_INVALID"), 400);
  }
  const customer = String(customerId ?? "").trim();
  if (!isValidFirestoreDocId(customer)) {
    throw couponError("CUSTOMER_REQUIRED", "A valid customer is required.", 400);
  }
  const safe = customer.replace(/[^A-Za-z0-9_-]/g, "_");
  return db.collection(COUPON_CUSTOMER_USAGE).doc(`${normalized}__${safe}`);
}

/**
 * Collision-free redemption key (M2). Sanitising with `_` merged distinct order
 * ids (`ord/A`, `ord:A`) into one redemption, so two sales could share a slot.
 * Base64url is injective over UTF-8 and safe in a Firestore document id.
 */
export function couponRedemptionId(orderId: string): string {
  const raw = String(orderId ?? "");
  if (!raw) return "";
  // Already-safe ids keep their legacy key (all production order ids are of
  // this form). Unsafe ids are base64url-encoded with a `~` prefix — a char
  // outside the safe alphabet — so the mapping is injective and no two order
  // ids can ever share a redemption.
  if (/^[A-Za-z0-9_-]+$/.test(raw)) return raw;
  return `~${Buffer.from(raw, "utf8").toString("base64url")}`;
}

/**
 * M3 — how long an unpaid ONLINE obligation may sit before the worker asks the
 * gateway whether the slot can be returned (plus
 * `GATEWAY_RELEASE_SAFETY_MARGIN_MS`). This is NOT the slot's TTL: an abandoned
 * intent stops counting against the cap as soon as it stops being payable
 * (`COUPON_RESERVATION_TTL_MS`, the intent lifetime) — see `liveUsage`. The
 * worker's later, provider-verified release is the safety net for the counter
 * entries themselves.
 */
export const COUPON_OBLIGATION_HOLD_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * r5: a gateway-bound slot is only released this long AFTER the hold window,
 * so a capture landing near the boundary can never be pre-empted by a release.
 */
export const GATEWAY_RELEASE_SAFETY_MARGIN_MS = 60 * 60 * 1000;

function deleteField(): any {
  const fieldValue: any = FieldValue;
  if (fieldValue && typeof fieldValue.delete === "function") return fieldValue.delete();
  return { __fieldDelete: true };
}

/** Reads the coupon document. Throws only on a datastore failure. */
export async function readCoupon(code: string): Promise<Coupon | null> {
  const normalized = normalizeCouponCode(code);
  if (!normalized) return null;
  const snap = await db.collection(COUPONS).doc(normalized).get();
  if (!snap.exists) return null;
  return normalizeCoupon(normalized, snap.data());
}

export interface CouponUsageSnapshot {
  totalUsed: number;
  customerUsed: number;
}

/** Reads both usage counters. Failure is an outage, never "unused". */
export async function readCouponUsage(
  code: string,
  customerId?: string | null,
  nowMs: number = Date.now()
): Promise<CouponUsageSnapshot> {
  const [statsSnap, usageSnap] = await Promise.all([
    couponStatsRef(code).get(),
    customerId ? couponUsageRef(code, customerId).get() : Promise.resolve(null),
  ]);
  const stats = counterFrom(statsSnap.exists ? statsSnap.data() : null);
  const customerUsed = usageSnap?.exists
    ? liveUsage(counterFrom(usageSnap.data()), nowMs)
    : 0;
  return { totalUsed: liveUsage(stats, nowMs), customerUsed };
}

// ---------------------------------------------------------------------------
// Quote (the customer app's only preview)
// ---------------------------------------------------------------------------

export interface CouponQuoteInput {
  code: string;
  foodSubtotal: number;
  branchId?: string | null;
  customerId?: string | null;
  nowMs?: number;
}

export interface CouponQuote extends CouponEvaluation {
  code: string;
  title: string;
  subtotal: number;
  /** Food subtotal after the server's discount. Never negative. */
  totalAfterDiscount: number;
}

/**
 * The authoritative preview. Reads the coupon AND its usage counters, so a
 * per-customer limit or an exhausted cap is reported here instead of surfacing
 * as a refusal at payment.
 */
export async function quoteCoupon(input: CouponQuoteInput): Promise<CouponQuote> {
  const code = normalizeCouponCode(input.code);
  const nowMs = input.nowMs ?? Date.now();
  const subtotal = Math.max(0, Number(input.foodSubtotal) || 0);
  const customerId = normalizeCouponCustomer(input.customerId);
  const coupon = await readCoupon(code);
  if (!coupon) {
    return {
      code,
      title: code,
      subtotal,
      totalAfterDiscount: subtotal,
      ...evaluateCoupon(null, { foodSubtotal: subtotal, nowMs }),
    };
  }
  let usage: CouponUsageSnapshot;
  try {
    usage = await readCouponUsage(code, customerId, nowMs);
  } catch {
    return {
      code,
      title: coupon.title,
      subtotal,
      totalAfterDiscount: subtotal,
      eligible: false,
      discount: 0,
      reason: "COUPON_USAGE_UNAVAILABLE",
      message: couponMessage("COUPON_USAGE_UNAVAILABLE"),
    };
  }
  const evaluation = evaluateCoupon(coupon, {
    foodSubtotal: subtotal,
    branchId: input.branchId,
    customerId,
    nowMs,
    totalUsed: usage.totalUsed,
    customerUsed: usage.customerUsed,
  });
  return {
    code: coupon.code,
    title: coupon.title,
    subtotal,
    totalAfterDiscount: Math.max(0, Math.round((subtotal - evaluation.discount) * 100) / 100),
    ...evaluation,
  };
}

// ---------------------------------------------------------------------------
// Reserve / commit / release
// ---------------------------------------------------------------------------

export interface CouponReservation {
  code: string;
  orderId: string;
  customerId: string;
  branchId: string | null;
  discount: number;
  status: "reserved" | "committed" | "released";
  /**
   * The payment intent this slot is bound to (online: the idempotency key;
   * cash: the order id itself). A decline is NOT terminal for the intent — the
   * gateway order stays payable — so this binding is what stops a failed
   * attempt from returning a slot that a successful retry still needs (M2).
   */
  paymentIntentId?: string;
  /** The Razorpay gateway order id this slot is priced for (M2 r3). */
  gatewayOrderId?: string;
  version?: number;
  reservedAtMs: number;
  expiresAtMs: number;
  committedAtMs?: number;
  releasedAtMs?: number;
  releaseReason?: string;
}

/** A durable record that a sale which used a coupon still owes its commit (M3). */
export interface CouponObligation {
  code: string;
  orderId: string;
  customerId: string;
  paymentIntentId: string;
  /**
   * `flagged` is terminal for automation: the capture was real but committing
   * its usage would exceed the coupon's rules (expired slot / cap), so a human
   * owns the contradiction through `coupon_conflicts`. It is deliberately NOT
   * `settled` (usage was not counted) and not `released` (money was taken).
   */
  status: "pending" | "settled" | "released" | "flagged";
  createdAtMs: number;
  resolvedAtMs?: number;
  reason?: string;
}

function couponError(
  code: string,
  message: string,
  statusCode: number
): Error & { code: string; statusCode: number } {
  const err = new Error(message) as Error & { code: string; statusCode: number };
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Holds one redemption for `orderId` and re-validates the coupon, INSIDE the
 * caller's transaction. All reads happen before any write, as Firestore
 * requires. Two concurrent checkouts of the same last slot conflict on the
 * stats document and the loser is re-run against the winner's write — so the
 * cap and the per-customer limit cannot both be satisfied twice.
 *
 * Throws a typed 400 for an ineligible coupon (the caller has minted nothing
 * yet) and rethrows datastore failures untouched.
 */
export async function reserveCouponInTx(
  tx: any,
  params: {
    code: string;
    orderId: string;
    customerId: string;
    branchId?: string | null;
    foodSubtotal: number;
    /** The discount the caller already priced the order with, in rupees. */
    expectedDiscount: number;
    nowMs?: number;
    /**
     * Bind the held slot to a specific payment intent. Online checkout passes
     * its idempotency key; cash passes its (already final) order id. A release
     * that does not name the SAME intent is refused (M2).
     */
    paymentIntentId?: string;
    gatewayOrderId?: string;
    /**
     * Cash has no payment callback: commit the redemption and BOTH counters in
     * this same transaction, atomically with the order write (M3). Online
     * leaves the slot held and records a durable obligation instead.
     */
    commitNow?: boolean;
  }
): Promise<CouponReservation> {
  const code = normalizeCouponCode(params.code);
  const nowMs = params.nowMs ?? Date.now();
  const orderId = String(params.orderId || "").trim();
  if (!code) throw couponError("COUPON_INVALID", couponMessage("COUPON_INVALID"), 400);
  if (!orderId) {
    throw couponError("ORDER_ID_REQUIRED", "orderId is required", 400);
  }

  const couponSnap = await tx.get(db.collection(COUPONS).doc(code));
  const coupon = couponSnap.exists ? normalizeCoupon(code, couponSnap.data()) : null;
  // "guest" is a sentinel, not an identity: a per-customer limit cannot be
  // enforced for it, and the authority refuses such a coupon instead of giving
  // every guest a shared quota.
  const customerId = normalizeCouponCustomer(params.customerId);
  // Declared before the idempotent-retry check below: every reservation is
  // bound to an intent, even legacy callers that omit it (they bind to orderId).
  const intentId = String(params.paymentIntentId || orderId);

  const statsRef = couponStatsRef(code);
  const statsSnap = await tx.get(statsRef);
  const stats = counterFrom(statsSnap.exists ? statsSnap.data() : null);

  const usageRef = customerId ? couponUsageRef(code, customerId) : null;
  const usageSnap = usageRef ? await tx.get(usageRef) : null;
  const usage = counterFrom(usageSnap?.exists ? usageSnap.data() : null);

  const redemptionRef = db
    .collection(COUPON_REDEMPTIONS)
    .doc(couponRedemptionId(orderId));
  const existingSnap = await tx.get(redemptionRef);
  const existing = (existingSnap.exists ? existingSnap.data() : null) as
    | CouponReservation
    | null;

  // Idempotent retry: this order already holds (or spent) a slot — but ONLY
  // for the SAME intent, and only while that reservation is still live. A
  // different intent must never inherit another checkout's discount (M2).
  if (existing && existing.status !== "released") {
    if (existing.code !== code) {
      throw couponError(
        "COUPON_ORDER_CONFLICT",
        "A different coupon is already attached to this order — refresh checkout.",
        409
      );
    }
    if (existing.paymentIntentId !== intentId) {
      throw couponError(
        "COUPON_SLOT_WRONG_INTENT",
        "This coupon slot belongs to a different payment attempt — refresh checkout.",
        409
      );
    }
    // Intent alone is not identity: legacy callers bind intent to the order id,
    // so a retry naming a different customer, branch or gateway order must not
    // inherit the slot's discount either.
    if (String(existing.customerId ?? "") !== String(customerId ?? "")) {
      throw couponError(
        "COUPON_ORDER_CONFLICT",
        "This coupon slot belongs to a different customer — refresh checkout.",
        409
      );
    }
    if (
      existing.branchId &&
      params.branchId &&
      String(existing.branchId) !== String(params.branchId)
    ) {
      throw couponError(
        "COUPON_ORDER_CONFLICT",
        "This coupon slot belongs to a different store — refresh checkout.",
        409
      );
    }
    if (
      existing.gatewayOrderId &&
      params.gatewayOrderId &&
      String(existing.gatewayOrderId) !== String(params.gatewayOrderId)
    ) {
      throw couponError(
        "COUPON_ORDER_CONFLICT",
        "This coupon slot is bound to a different gateway order — refresh checkout.",
        409
      );
    }
    // A retry priced with a different discount is a changed bill, not a replay
    // of the same reservation — the fresh path already refuses that mismatch.
    if (
      Number.isFinite(Number(params.expectedDiscount)) &&
      Number.isFinite(Number(existing.discount)) &&
      Math.round(Number(existing.discount) * 100) !==
        Math.round(Number(params.expectedDiscount) * 100)
    ) {
      throw couponError(
        "COUPON_PRICE_CHANGED",
        "This coupon's value changed — please review the new total and try again.",
        409
      );
    }
    if (
      existing.status === "reserved" &&
      typeof existing.expiresAtMs === "number" &&
      existing.expiresAtMs <= nowMs
    ) {
      throw couponError(
        "COUPON_SLOT_EXPIRED",
        "The coupon hold on this checkout expired — please refresh and try again.",
        409
      );
    }
    // Cash retry over an online hold: commitNow must actually commit (counters
    // + obligation) instead of returning the still-reserved row, which left a
    // placed cash order's coupon uncounted and its obligation pending forever.
    if (params.commitNow === true && existing.status === "reserved") {
      const rid = couponRedemptionId(orderId);
      // Re-run the fresh eligibility/cap rules at commit time, counting live
      // usage EXCLUDING this reservation's own entry (the same rule
      // commitCouponRedemption enforces on a late capture). A retired coupon,
      // lowered totalCap or lowered perCustomerLimit must not be bypassed by a
      // commitNow retry.
      const evaluation = evaluateCoupon(coupon, {
        foodSubtotal: params.foodSubtotal,
        branchId: params.branchId ?? existing.branchId,
        customerId,
        nowMs,
        totalUsed: liveUsageExcludingOwn(stats, rid, nowMs),
        customerUsed: liveUsageExcludingOwn(usage, rid, nowMs),
      });
      if (!evaluation.eligible) {
        if (evaluation.reason === "COUPON_EXHAUSTED" && coupon) {
          flagCommitConflict(tx, "commit_exceeds_total_cap", existing, {
            totalCap: coupon.totalCap,
            committed: stats.committed,
            liveUsage: liveUsage(stats, nowMs),
            late: false,
          });
          return existing;
        }
        if (evaluation.reason === "COUPON_PER_CUSTOMER_LIMIT" && coupon) {
          flagCommitConflict(tx, "commit_exceeds_customer_limit", existing, {
            perCustomerLimit: coupon.perCustomerLimit,
            customerCommitted: usage.committed,
            customerLiveUsage: liveUsage(usage, nowMs),
            late: false,
          });
          return existing;
        }
        throw couponError(evaluation.reason, evaluation.message, 400);
      }
      if (
        Math.round(evaluation.discount * 100) !==
        Math.round(Number(params.expectedDiscount) * 100)
      ) {
        throw couponError(
          "COUPON_PRICE_CHANGED",
          "This coupon's value changed — please review the new total and try again.",
          409
        );
      }
      const committed: CouponReservation = {
        ...existing,
        status: "committed",
        committedAtMs: nowMs,
      };
      tx.set(
        statsRef,
        {
          code,
          committed: stats.committed + 1,
          reservations: { [rid]: deleteField() },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      if (usageRef) {
        tx.set(
          usageRef,
          {
            code,
            customerId: committed.customerId,
            committed: usage.committed + 1,
            reservations: { [rid]: deleteField() },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      tx.set(redemptionRef, { status: "committed", committedAtMs: nowMs }, { merge: true });
      tx.set(
        db.collection(COUPON_OBLIGATIONS).doc(rid),
        { status: "settled", resolvedAtMs: nowMs },
        { merge: true }
      );
      return committed;
    }
    return existing;
  }

  // M3 r3: ALL usage comes from the transactional counters on the per-coupon
  // and per-customer docs — one atomic read, no non-transactional scan. An
  // online reservation is counted only while it is payable (its own
  // `expiresAtMs`), and the matching commit refuses an expired slot, so freeing
  // it here cannot let the old order take a slot a later checkout holds.
  const evaluation = evaluateCoupon(coupon, {
    foodSubtotal: params.foodSubtotal,
    branchId: params.branchId,
    customerId,
    nowMs,
    totalUsed: liveUsage(stats, nowMs),
    customerUsed: liveUsage(usage, nowMs),
  });
  if (!evaluation.eligible) {
    throw couponError(evaluation.reason, evaluation.message, 400);
  }
  // Fail closed if the bill the customer is about to pay was priced with a
  // different discount than the one this transaction just proved.
  if (Math.round(evaluation.discount * 100) !== Math.round(params.expectedDiscount * 100)) {
    throw couponError(
      "COUPON_PRICE_CHANGED",
      "This coupon's value changed — please review the new total and try again.",
      409
    );
  }

  const redemptionId = couponRedemptionId(orderId);
  const commitNow = params.commitNow === true;
  const reservation: CouponReservation = {
    code,
    orderId,
    customerId: customerId ?? "",
    branchId: params.branchId ? String(params.branchId) : null,
    discount: evaluation.discount,
    // Cash records its committed redemption here, in the SAME transaction as
    // the order (M3): there is no later callback that could be lost.
    status: commitNow ? "committed" : "reserved",
    paymentIntentId: intentId,
    version: (existing?.version ?? 0) + 1,
    ...(params.gatewayOrderId ? { gatewayOrderId: params.gatewayOrderId } : {}),
    reservedAtMs: nowMs,
    // The slot lives exactly as long as the gateway order it prices can still
    // capture: the server payment-intent lifetime (24 h) plus the documented
    // skew slack — the SAME constant the coin reservation uses, so a capture can
    // never land on a slot we already handed to somebody else. The old 7-day
    // hold let an abandoned Razorpay sheet burn the last slot (and a customer's
    // per-person limit) for a week on a basket nobody paid for.
    expiresAtMs: nowMs + COUPON_RESERVATION_TTL_MS,
    ...(commitNow ? { committedAtMs: nowMs } : {}),
  };

  const expiresAtMs = reservation.expiresAtMs;
  if (commitNow) {
    // The reservation becomes a permanent use immediately: drop the live entry
    // and bump BOTH counters in the same write. Total usage is unchanged.
    tx.set(
      statsRef,
      {
        code,
        committed: stats.committed + 1,
        reservations: { [redemptionId]: deleteField() },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    if (usageRef) {
      tx.set(
        usageRef,
        {
          code,
          customerId: reservation.customerId,
          committed: usage.committed + 1,
          reservations: { [redemptionId]: deleteField() },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
  } else {
    tx.set(
      statsRef,
      {
        code,
        committed: stats.committed,
        reservations: { ...stats.reservations, [redemptionId]: { expiresAtMs, held: !!params.paymentIntentId } },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    if (usageRef) {
      tx.set(
        usageRef,
        {
          code,
          customerId: reservation.customerId,
          committed: usage.committed,
          reservations: { ...usage.reservations, [redemptionId]: { expiresAtMs, held: !!params.paymentIntentId } },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
  }
  tx.set(redemptionRef, reservation, { merge: true });

  // A durable obligation records that a charged sale still owes its commit.
  // It is written in the SAME transaction as the reservation, so a crash after
  // capture cannot silently lose the usage: the obligation survives and a
  // waiter can settle it (M3). Cash has no waiter, so it is settled inline.
  const obligation: CouponObligation = {
    code,
    orderId,
    customerId: reservation.customerId,
    paymentIntentId: intentId,
    status: commitNow ? "settled" : "pending",
    createdAtMs: nowMs,
    ...(commitNow ? { resolvedAtMs: nowMs } : {}),
  };
  tx.set(db.collection(COUPON_OBLIGATIONS).doc(redemptionId), obligation, { merge: true });

  return reservation;
}

/** Convenience wrapper that owns its transaction (used outside a wider tx). */
export async function reserveCoupon(params: {
  code: string;
  orderId: string;
  customerId: string;
  branchId?: string | null;
  foodSubtotal: number;
  expectedDiscount: number;
  nowMs?: number;
}): Promise<CouponReservation> {
  return db.runTransaction((tx: any) => reserveCouponInTx(tx, params));
}

/**
 * Logs the contradiction that prevented a commit and moves the durable
 * obligation out of the worker's retry lane. The redemption row is left as it
 * is: usage must never be invented, and the conflict doc is the human's surface.
 */
function flagCommitConflict(
  tx: any,
  reason:
    | "commit_after_expiry"
    | "commit_exceeds_total_cap"
    | "commit_exceeds_customer_limit"
    | "commit_after_terminal_refund",
  redemption: CouponReservation,
  extra: Record<string, any> = {}
): void {
  const id = couponRedemptionId(redemption.orderId);
  const atMs = Date.now();
  tx.set(
    db.collection(COUPON_CONFLICTS).doc(id),
    {
      code: redemption.code,
      orderId: redemption.orderId,
      customerId: redemption.customerId,
      paymentIntentId: redemption.paymentIntentId ?? null,
      gatewayOrderId: redemption.gatewayOrderId ?? null,
      reason,
      state: "review",
      detectedAtMs: atMs,
      ...extra,
    },
    { merge: true }
  );
  tx.set(
    db.collection(COUPON_OBLIGATIONS).doc(id),
    {
      code: redemption.code,
      orderId: redemption.orderId,
      customerId: redemption.customerId,
      paymentIntentId: redemption.paymentIntentId ?? null,
      status: "flagged",
      reason,
      resolvedAtMs: atMs,
    },
    { merge: true }
  );
  console.error(
    `[Coupons] ${reason} for order ${redemption.orderId} — coupon usage NOT committed; flagged for reconciliation`
  );
}

/**
 * Marks the redemption `committed`. Idempotent: a replay is a no-op, and a
 * released redemption is never resurrected (the slot was returned).
 *
 * ONE COMMIT RULE — a capture may only consume a slot that is still live. Two
 * ways a commit is refused and flagged for a human instead of silently
 * counted:
 *   1. the reservation's own `expiresAtMs` has passed. `liveUsage` already
 *      stopped counting it, so another checkout may hold that slot; committing
 *      this one would put `committed` past `totalCap`/`perCustomerLimit`
 *      (double-spend). Before this guard the shorter intent TTL made that
 *      reachable.
 *   2. the coupon's own cap/limit would be exceeded by committing (e.g. the cap
 *      was lowered after the reservation). Live reservations were counted when
 *      they were made, so this only fires on a real contradiction.
 *   3. the slot was RETURNED by a terminal-refund settlement
 *      (`COUPON_TERMINAL_REFUND_RELEASE_REASONS`). The sale is over and the
 *      coupon went back to the customer, so committing it would burn a coupon
 *      they still hold. An expiry-worker release is NOT this: a genuine late
 *      capture still settles it (`late` below).
 * `nowMs` is injectable for deterministic tests; production callers omit it.
 */
export async function commitCouponRedemption(
  orderId: string,
  capturedGateway?: string,
  nowMs: number = Date.now(),
): Promise<"committed" | "noop" | "none" | "flagged"> {
  const id = couponRedemptionId(orderId);
  if (!id) return "none";
  return db.runTransaction(async (tx: any) => {
    const ref = db.collection(COUPON_REDEMPTIONS).doc(id);
    const snap = await tx.get(ref);
    // A slot RETURNED by a terminal-refund settlement is never re-committed.
    // Checked BEFORE the binding validation on purpose: the returned slot's
    // binding generation may also be gone (the release of an unbound slot never
    // wrote one), and this is a CONTRADICTION TO RECORD, not a 409 to throw —
    // the obligation drainer and every late webhook must see durable evidence
    // and stop, not retry for ever.
    if (snap.exists) {
      const returned = snap.data() as CouponReservation;
      if (
        returned.status === "released" &&
        COUPON_TERMINAL_REFUND_RELEASE_REASONS.has(String(returned.releaseReason || ""))
      ) {
        flagCommitConflict(tx, "commit_after_terminal_refund", returned, {
          releaseReason: returned.releaseReason ?? null,
          capturedGateway: capturedGateway || null,
        });
        return "flagged";
      }
    }
    const binding = capturedGateway ? (await tx.get(db.collection(COUPON_GATEWAY_BINDINGS).doc(capturedGateway))).data() : null;
    if (capturedGateway && (!binding || binding.orderId !== orderId || binding.slotId !== id || binding.gatewayOrderId !== capturedGateway)) {
      if (snap.exists) throw couponError('COUPON_CAPTURE_BINDING', 'Capture does not match the reserved gateway order.', 409);
      return 'none';
    }
    if (!snap.exists) {
      if (binding) throw couponError('COUPON_SLOT_MISSING','Capture has a binding but no redemption.',409);
      return "none";
    }
    const redemption = snap.data() as CouponReservation;
    if (redemption.gatewayOrderId && (!binding || redemption.gatewayOrderId !== capturedGateway || binding.version !== redemption.version || binding.code !== redemption.code || binding.customerId !== redemption.customerId)) throw couponError('COUPON_CAPTURE_BINDING','Coupon generation mismatch.',409);
    const late = !!binding && redemption.status === 'released';
    if (!late && redemption.status !== "reserved") return "noop";

    // 1. EXPIRY. A slot whose payable window is over may not be committed:
    // `liveUsage` freed it, so a competitor may already own it.
    if (
      !late &&
      redemption.status === "reserved" &&
      Number.isFinite(Number(redemption.expiresAtMs)) &&
      Number(redemption.expiresAtMs) <= nowMs
    ) {
      flagCommitConflict(tx, "commit_after_expiry", redemption, {
        expiresAtMs: redemption.expiresAtMs,
      });
      return "flagged";
    }

    const statsRef = couponStatsRef(redemption.code);
    const statsSnap = await tx.get(statsRef);
    const stats = counterFrom(statsSnap.exists ? statsSnap.data() : null);

    const usageRef = redemption.customerId
      ? couponUsageRef(redemption.code, redemption.customerId)
      : null;
    const usageSnap = usageRef ? await tx.get(usageRef) : null;
    const usage = counterFrom(usageSnap?.exists ? usageSnap.data() : null);

    // 2. CAPS. The coupon document is only read for its ceilings; a missing or
    // unreadable document skips the check (the reservation itself proved
    // eligibility when it was made) rather than throwing on a paid capture.
    let coupon: Coupon | null = null;
    try {
      const couponSnap = await tx.get(db.collection(COUPONS).doc(redemption.code));
      coupon = couponSnap?.exists ? normalizeCoupon(redemption.code, couponSnap.data()) : null;
    } catch (err: any) {
      console.warn(
        `[Coupons] cap check skipped for ${redemption.code} (unreadable coupon):`,
        err?.message || err
      );
    }
    // LIVE usage - committed plus unexpired reservations - minus this
    // redemption's own entry while it is still counted. Comparing
    // `committed + 1` alone let a LATE commit (whose released slot is no longer
    // in the map) land next to another live reservation and push `committed`
    // past `totalCap` / `perCustomerLimit`.
    const liveExcludingOwn = (counter: UsageCounter): number =>
      liveUsageExcludingOwn(counter, id, nowMs);

    if (coupon && coupon.totalCap !== null && liveExcludingOwn(stats) + 1 > coupon.totalCap) {
      flagCommitConflict(tx, "commit_exceeds_total_cap", redemption, {
        totalCap: coupon.totalCap,
        committed: stats.committed,
        liveUsage: liveUsage(stats, nowMs),
        late,
      });
      return "flagged";
    }
    if (
      coupon &&
      coupon.perCustomerLimit !== null &&
      !!redemption.customerId &&
      liveExcludingOwn(usage) + 1 > coupon.perCustomerLimit
    ) {
      flagCommitConflict(tx, "commit_exceeds_customer_limit", redemption, {
        perCustomerLimit: coupon.perCustomerLimit,
        customerCommitted: usage.committed,
        customerLiveUsage: liveUsage(usage, nowMs),
        late,
      });
      return "flagged";
    }

    const resolvedAtMs = nowMs;
    if (late) tx.set(db.collection(COUPON_CONFLICTS).doc(id), {...binding, reason:'capture_after_release', state:'review', detectedAtMs:Date.now()});
    tx.set(
      ref,
      {
        status: "committed",
        committedAtMs: resolvedAtMs,
      },
      { merge: true }
    );
    // Close the durable obligation in the same commit, so a settled sale never
    // looks like outstanding work to a reconciler (M3).
    tx.set(
      db.collection(COUPON_OBLIGATIONS).doc(id),
      { status: "settled", resolvedAtMs },
      { merge: true }
    );
    // The reservation becomes a committed use: the live entry is dropped and
    // `committed` incremented in the same write, so the total is unchanged.
    tx.set(
      statsRef,
      {
        code: redemption.code,
        committed: stats.committed + 1,
        reservations: { [id]: deleteField() },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    if (usageRef) {
      tx.set(
        usageRef,
        {
          code: redemption.code,
          customerId: redemption.customerId,
          committed: usage.committed + 1,
          reservations: { [id]: deleteField() },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    return "committed";
  });
}

/**
 * Commit a coupon for a capture whose sale ACTUALLY happened, and never let a
 * coupon fault fail the payment (`flag-never-fail-payment`).
 *
 * `commitCouponRedemption` is a DECISION function: it THROWS on a binding
 * generation mismatch (a real contradiction) and flags an expired / capped slot.
 * The capture channels used to call it raw, so a 409 there aborted the caller —
 * the webhook answered 500 and the provider retried a delivery whose money had
 * already been decided. This wrapper turns any refusal into durable
 * `coupon_conflicts` evidence and reports it, so the payment path continues and
 * a human gets the contradiction instead of a log line.
 *
 * It never reports `committed` unless the commit really happened.
 */
async function readCouponRedemptionSafely(
  orderId: string,
  caller: string
): Promise<{
  redemption: CouponReservation | null;
  readError: unknown | null;
  code: number | string | null;
  permanent: boolean;
}> {
  try {
    const redemption = await readCouponRedemption(orderId);
    return { redemption, readError: null, code: null, permanent: false };
  } catch (err: any) {
    const classified = classifyFirestoreError(err);
    console.error(
      `[Coupons] readCouponRedemption failed in ${caller} for ${orderId} (code ${classified.code ?? "unknown"}):`,
      err?.message || err
    );
    return {
      redemption: null,
      readError: err,
      code: classified.code,
      permanent: classified.permanent,
    };
  }
}

export async function commitCouponForFulfilledCapture(
  orderId: string,
  capturedGateway?: string | null,
  opts?: { suppressAlert?: boolean }
): Promise<"committed" | "noop" | "none" | "flagged" | "pending"> {
  try {
    return await commitCouponRedemption(orderId, capturedGateway || undefined);
  } catch (err: any) {
    const id = couponRedemptionId(orderId);
    const commitErrInfo = classifyFirestoreError(err);
    const readResult = await readCouponRedemptionSafely(
      orderId,
      "commitCouponForFulfilledCapture"
    );
    // A permanent Firestore fault (3/7/9/16) must never be coerced into `null`
    // redemption evidence and logged as if no redemption existed.
    if (readResult.permanent || commitErrInfo.permanent) {
      const permanentCode = readResult.permanent ? readResult.code : commitErrInfo.code;
      const faultErr: any = readResult.permanent ? readResult.readError : err;
      if (!readResult.readError && commitErrInfo.permanent) {
        console.error(
          `[Coupons] commitCouponRedemption failed with permanent code ${permanentCode ?? "unknown"} for ${orderId}:`,
          err?.message || err
        );
      }
      await captureErrorSnapshot(
        {
          source: "payments",
          severity: "high",
          message: `Coupon redemption read/commit failed permanently for order ${orderId} (Firestore code ${permanentCode ?? "unknown"}) — aborted instead of writing null-evidence conflict`,
          orderId,
          context: {
            firestoreCode: permanentCode ?? "unknown",
            capturedGateway: capturedGateway || null,
          },
          errorStack: faultErr?.stack,
        },
        {
          snapshotId: id ? `err_coupon_commit_perm_${id}` : undefined,
          ...(opts?.suppressAlert ? { suppressAlert: true } : {}),
        }
      ).catch(() => undefined);
      const failure = couponError(
        "COUPON_REDEMPTION_READ_FAILED",
        `Coupon redemption could not be read/committed (Firestore code ${permanentCode ?? "unknown"}).`,
        500
      ) as Error & { code: string; statusCode: number; firestoreCode?: number | string | null };
      failure.firestoreCode = permanentCode;
      throw failure;
    }

    // Only a genuine contradiction in COMPLETE evidence (a 409 binding/slot
    // refusal paired with a clean follow-up read) may terminally flag the
    // obligation. A transient fault on either the follow-up read or the commit
    // itself leaves incomplete evidence: write a non-terminal note and leave
    // the obligation `pending` so the next drainer sweep retries.
    const isGenuineContradiction =
      !readResult.readError &&
      Number(err?.statusCode) === 409 &&
      (err?.code === "COUPON_CAPTURE_BINDING" || err?.code === "COUPON_SLOT_MISSING");

    if (!isGenuineContradiction) {
      const readCode = readResult.readError ? readResult.code : commitErrInfo.code;
      await writeConflictRow(id, readResult.redemption, "coupon_commit_unreadable", {
        code: typeof err?.code === "string" ? err.code : null,
        readErrorCode: readCode ?? null,
        detail: String(err?.message || err).slice(0, 200),
        capturedGateway: capturedGateway || null,
      });
      return "pending";
    }

    await recordCouponConflict(id, readResult.redemption, "coupon_commit_refused", {
      code: typeof err?.code === "string" ? err.code : null,
      detail: String(err?.message || err).slice(0, 200),
      capturedGateway: capturedGateway || null,
    });
    return "flagged";
  }
}

/**
 * Durable, merge-only evidence that an automated lane could not settle a coupon
 * slot (money and coupon bookkeeping disagree), and the TERMINAL outcome for that
 * obligation: a human now owns it. Never throws: the caller's money decision is
 * already made, so a coupon fault must not fail the lane.
 *
 * `slotId` is for callers that scan an obligation document whose id differs from
 * `couponRedemptionId(orderId)` (the drainer always holds it): the conflict row
 * and the obligation the human must look at are the SAME document.
 */
export async function flagCouponConflict(
  orderId: string,
  reason: string,
  extra: Record<string, any> = {},
  slotId?: string
): Promise<void> {
  await flagCouponConflictWithOutcome(orderId, reason, extra, slotId);
}

/**
 * Worker-facing flag helper that returns `true` when the obligation row was
 * moved to `flagged` and `false` when that write failed (leaving the row
 * stranded). Callers that already hold a permanent read error pass
 * `skipRedemptionRead: true` so the failed `coupon_redemptions` doc is not read
 * a second time.
 */
export async function flagCouponConflictWithOutcome(
  orderId: string,
  reason: string,
  extra: Record<string, any> = {},
  slotId?: string,
  opts?: { skipRedemptionRead?: boolean }
): Promise<boolean> {
  const id = slotId || couponRedemptionId(orderId);
  if (!id) return false;
  if (opts?.skipRedemptionRead) {
    return recordCouponConflict(id, null, reason, extra);
  }
  const { redemption, readError, code } = await readCouponRedemptionSafely(
    orderId,
    "flagCouponConflict"
  );
  const enrichedExtra = readError ? { ...extra, readErrorCode: code ?? null } : extra;
  return recordCouponConflict(id, redemption, reason, enrichedExtra);
}

/**
 * The transactional body of a release. Every read happens before the first
 * write (Firestore requirement), so it can be run inside a caller's transaction
 * as well as the standalone wrapper below. Shared by the failed-mint
 * compensation, which must commit the slot release, the order payment fence and
 * its audit row atomically.
 */
type CouponReleaseOutcome = {
  released: boolean;
  code: string | null;
  reason?: string;
};

async function releaseCouponRedemptionInTransaction(
  tx: any,
  params: {
    orderId: string;
    reason: string;
    paymentIntentId?: string;
  }
): Promise<CouponReleaseOutcome> {
  const id = couponRedemptionId(params.orderId);
  if (!id) return { released: false, code: null };

  const ref = db.collection(COUPON_REDEMPTIONS).doc(id);
  const snap = await tx.get(ref);
  if (!snap.exists) return { released: false, code: null };
  const redemption = snap.data() as CouponReservation;
  // A failed payment, a local TTL and a cancelled kitchen ticket are not
  // proof that Razorpay has stopped accepting payment on this gateway order.
  if (redemption?.gatewayOrderId) {
    return { released: false, code: redemption.code, reason: "gateway_still_bound" };
  }
  if (!redemption || redemption.status === "released") {
    return { released: false, code: redemption?.code ?? null };
  }
  // Intent-fenced release: a release naming a DIFFERENT intent is a stale
  // callback, not a terminal resolution of the slot's real intent.
  if (
    params.paymentIntentId &&
    redemption.paymentIntentId &&
    params.paymentIntentId !== redemption.paymentIntentId
  ) {
    return { released: false, code: redemption.code, reason: "intent_mismatch" };
  }

  const statsRef = couponStatsRef(redemption.code);
  const statsSnap = await tx.get(statsRef);
  const stats = counterFrom(statsSnap.exists ? statsSnap.data() : null);

  const usageRef = redemption.customerId
    ? couponUsageRef(redemption.code, redemption.customerId)
    : null;
  const usageSnap = usageRef ? await tx.get(usageRef) : null;
  const usage = counterFrom(usageSnap?.exists ? usageSnap.data() : null);

  const wasCommitted = redemption.status === "committed";
  const resolvedAtMs = Date.now();
  tx.set(
    ref,
    {
      status: "released",
      releasedAtMs: resolvedAtMs,
      releaseReason: params.reason || "unknown",
    },
    { merge: true }
  );
  tx.set(
    db.collection(COUPON_OBLIGATIONS).doc(id),
    { status: "released", resolvedAtMs, reason: params.reason || "unknown" },
    { merge: true }
  );
  tx.set(
    statsRef,
    {
      code: redemption.code,
      committed: wasCommitted ? Math.max(0, stats.committed - 1) : stats.committed,
      reservations: { [id]: deleteField() },
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  if (usageRef) {
    tx.set(
      usageRef,
      {
        code: redemption.code,
        customerId: redemption.customerId,
        committed: wasCommitted ? Math.max(0, usage.committed - 1) : usage.committed,
        reservations: { [id]: deleteField() },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }
  return { released: true, code: redemption.code };
}

/**
 * Returns a held slot. Called when the payment fails, the order is cancelled
 * before preparation, or the intent expires. Idempotent: releasing twice, or
 * releasing a redemption that never existed, is a no-op — a replay can never
 * inflate availability.
 *
 * Never throws: callers are post-commit side effects that must not fail a
 * cancellation. A datastore fault is reported through the return value.
 *
 * `opts.tx` lets a caller (the failed-mint compensation) run the release inside
 * its own transaction so the slot release and the order fence commit together.
 */
export async function releaseCouponRedemption(
  params: {
    orderId: string;
    reason: string;
    /**
     * Only the intent that OWNS the slot may return it. A late callback from a
     * superseded/decline attempt must not free a slot that a live intent still
     * needs (M2). Legacy rows have no binding and remain releasable.
     */
    paymentIntentId?: string;
  },
  opts?: { suppressAlert?: boolean; tx?: any }
): Promise<{
  released: boolean;
  code: string | null;
  reason?: string;
  failed?: boolean;
  firestoreCode?: number | string | null;
}> {
  const id = couponRedemptionId(params.orderId);
  if (!id) return { released: false, code: null };
  try {
    if (opts?.tx) {
      return await releaseCouponRedemptionInTransaction(opts.tx, params);
    }
    return await db.runTransaction((tx: any) =>
      releaseCouponRedemptionInTransaction(tx, params)
    );
  } catch (err: any) {
    const { code: firestoreCode } = classifyFirestoreError(err);
    const codeDisplay = firestoreCode ?? "unknown";
    console.error(
      `[Coupons] release failed for order ${params.orderId} (code ${codeDisplay}):`,
      err?.message || err
    );
    if (!opts?.suppressAlert) {
      await captureErrorSnapshot(
        {
          source: "payments",
          severity: "high",
          message: `Coupon redemption release failed for order ${params.orderId} (Firestore code ${codeDisplay}) — release it manually`,
          orderId: params.orderId,
          context: {
            firestoreCode: codeDisplay,
            reason: params.reason || "unknown",
          },
          errorStack: err?.stack,
        },
        { snapshotId: `err_coupon_release_${id}` }
      ).catch(() => undefined);
    }
    // r3: a datastore fault is a FAILED release, not a harmless noop. The
    // caller must keep the obligation retryable instead of marking it done.
    return { released: false, code: null, failed: true, firestoreCode };
  }
}

/**
 * r5 — atomically release a gateway-bound slot ONLY after the holder has been
 * proven terminal by the caller (no captured/authorised gateway payments).
 * Fenced on the exact gateway binding and generation; a version that moved is
 * never released, and the obligation resolves in the SAME transaction.
 */
export async function releaseExpiredGatewaySlot(params: {
  orderId: string;
  gatewayOrderId: string;
  slotId: string;
  version: number;
  nowMs?: number;
  /**
   * Why the slot is being handed back. Defaults to the expiry worker's reason;
   * the terminal-refund settlement passes its own so the row never claims the
   * TTL proved the gateway non-capturable when a refund did.
   */
  releaseReason?: string;
  /** Optional owner-intent fence, checked against the re-read redemption. */
  paymentIntentId?: string;
}): Promise<"released" | "noop" | "mismatch"> {
  const id = couponRedemptionId(params.orderId);
  const resolvedAtMs = params.nowMs ?? Date.now();
  const releaseReason = params.releaseReason || "gateway_non_capturable_after_ttl";
  return db.runTransaction(async (tx: any) => {
    const [refSnap, bindingSnap, obligationSnap] = await Promise.all([
      tx.get(db.collection(COUPON_REDEMPTIONS).doc(id)),
      tx.get(db.collection(COUPON_GATEWAY_BINDINGS).doc(params.gatewayOrderId)),
      tx.get(db.collection(COUPON_OBLIGATIONS).doc(id)),
    ]);
    const redemption = refSnap.exists ? (refSnap.data() as CouponReservation) : null;
    const binding = bindingSnap.exists ? (bindingSnap.data() as any) : null;
    if (
      !redemption || !binding ||
      redemption.status !== "reserved" ||
      redemption.gatewayOrderId !== params.gatewayOrderId ||
      binding.slotId !== params.slotId || binding.slotId !== id ||
      binding.orderId !== params.orderId ||
      binding.gatewayOrderId !== params.gatewayOrderId ||
      binding.version !== params.version || redemption.version !== params.version ||
      (params.paymentIntentId && redemption.paymentIntentId &&
        params.paymentIntentId !== redemption.paymentIntentId)
    ) return "mismatch";

    const statsRef = couponStatsRef(redemption.code);
    const stats = counterFrom((await tx.get(statsRef)).data());
    const usageRef = redemption.customerId ? couponUsageRef(redemption.code, redemption.customerId) : null;
    const usage = usageRef ? counterFrom((await tx.get(usageRef)).data()) : null;

    tx.set(db.collection(COUPON_REDEMPTIONS).doc(id), {
      status: "released", releasedAtMs: resolvedAtMs,
      releaseReason, version: params.version + 1,
    }, { merge: true });
    // The BINDING moves in LOCKSTEP with the redemption. `commitCouponRedemption`
    // refuses a capture whose binding generation differs from the redemption's,
    // so bumping only one of them made every capture after a release die with a
    // 409 COUPON_CAPTURE_BINDING - before its `late` branch could settle the
    // obligation. The release fence still works: both sides move together, so a
    // capture carrying the OLD generation is still refused.
    tx.set(db.collection(COUPON_GATEWAY_BINDINGS).doc(params.gatewayOrderId), {
      version: params.version + 1, releasedAtMs: resolvedAtMs,
    }, { merge: true });
    tx.set(db.collection(COUPON_OBLIGATIONS).doc(id), {
      status: "released", resolvedAtMs, reason: releaseReason,
    }, { merge: true });
    tx.set(statsRef, { code: redemption.code, committed: stats.committed, reservations: { [id]: deleteField() } }, { merge: true });
    if (usageRef && usage) tx.set(usageRef, { code: redemption.code, customerId: redemption.customerId, committed: usage.committed, reservations: { [id]: deleteField() } }, { merge: true });
    return "released";
  });
}

/** The redemption attached to an order, if any. */
export async function readCouponRedemption(
  orderId: string
): Promise<CouponReservation | null> {
  const id = couponRedemptionId(orderId);
  if (!id) return null;
  const snap = await db.collection(COUPON_REDEMPTIONS).doc(id).get();
  return snap.exists ? ((snap.data() as CouponReservation) ?? null) : null;
}

/**
 * A reused payment intent must not hand out its old discounted amount after the
 * coupon slot it was priced with has been released or expired (M2). No coupon
 * on the order ⇒ no redemption ⇒ nothing to check. A released or timed-out slot
 * is a typed 409: the customer must refresh checkout and reserve afresh.
 */
export async function assertCouponReservationLive(
  orderId: string,
  paymentIntentId: string,
  nowMs: number = Date.now(),
  /** True when the order was priced WITH a coupon: absence of a slot is fatal. */
  expectCoupon: boolean = false,
  gatewayOrderId?: string
): Promise<void> {
  const redemption = await readCouponRedemption(orderId);
  if (!redemption) {
    if (expectCoupon) {
      throw couponError(
        "COUPON_SLOT_MISSING",
        "The coupon reservation for this checkout could not be found — refresh checkout.",
        409
      );
    }
    return;
  }
  // Exactly matching intent, always — reuse of an intent with another slot's
  // discount is the double-sale this finding closes (M2).
  if (gatewayOrderId && redemption.gatewayOrderId && redemption.gatewayOrderId !== gatewayOrderId) {
    throw couponError(
      "COUPON_SLOT_WRONG_GATEWAY",
      "This coupon slot is bound to a different gateway order — refresh checkout.",
      409
    );
  }
  if (redemption.paymentIntentId && redemption.paymentIntentId !== paymentIntentId) {
    throw couponError(
      "COUPON_SLOT_WRONG_INTENT",
      "This coupon slot belongs to a different payment attempt — refresh checkout.",
      409
    );
  }
  if (redemption.status === "committed") return;
  if (redemption.status === "released") {
    throw couponError(
      "COUPON_SLOT_RELEASED",
      "The coupon used by this checkout is no longer held — please refresh and try again.",
      409
    );
  }
  if (typeof redemption.expiresAtMs === "number" && redemption.expiresAtMs <= nowMs) {
    throw couponError(
      "COUPON_SLOT_EXPIRED",
      "The coupon hold on this checkout expired — please refresh and try again.",
      409
    );
  }
}

/**
 * Reconcile the coupon obligation of a CAPTURED order (M2/M3).
 *
 * A capture is money that has moved: usage may never be silently lost. When the
 * slot is still reserved we commit it. When the slot is gone (released by a
 * stale decline callback, or expired) but a durable obligation exists, we flag
 * the contradiction instead of calling `commitCouponRedemption` — which used to
 * return a quiet no-op and let the last slot fund two sales.
 */
export async function reconcileCouponOnCapture(
  orderId: string,
  paymentIntentId: string,
  nowMs: number = Date.now(),
  /**
   * The captured gateway order, when the slot is gateway-bound. A bound slot
   * may ONLY be committed with the matching binding (the commit refuses a
   * generation/binding mismatch), so a caller settling a real capture must
   * pass it — without this the bound slot could never be settled at all.
   */
  capturedGateway?: string | null
): Promise<"committed" | "noop" | "flagged" | "none"> {
  const id = couponRedemptionId(orderId);
  if (!id) return "none";
  const redemption = await readCouponRedemption(orderId);
  if (redemption?.paymentIntentId && redemption.paymentIntentId !== paymentIntentId) {
    console.error(
      `[Coupons] capture for ${orderId} names intent ${paymentIntentId} but the slot is bound to ${redemption.paymentIntentId} — refusing to commit`
    );
    await recordCouponConflict(id, redemption, "capture_intent_mismatch", {
      namedPaymentIntentId: paymentIntentId,
    });
    return "flagged";
  }
  if (!redemption) {
    const obligationSnap = await db.collection(COUPON_OBLIGATIONS).doc(id).get();
    if (obligationSnap?.exists) {
      console.error(
        `[Coupons] capture for ${orderId} has a coupon obligation but no redemption — usage cannot be proven; flag for reconciliation`
      );
      await recordCouponConflict(id, null, "capture_without_redemption", {});
      return "flagged";
    }
    return "none";
  }
  if (redemption.status === "released") {
    console.error(
      `[Coupons] capture for ${orderId} used a coupon whose slot was released — possible double sale; flag for reconciliation`
    );
    // The slot was returned, so a capture cannot consume it. The conflict row is
    // the human's surface: without it the contradiction existed only in logs.
    await recordCouponConflict(id, redemption, "capture_after_release", {});
    return "flagged";
  }
  if (redemption.status === "committed") return "noop";
  // ONE RULE: the expiry/cap guards live in `commitCouponRedemption`, so every
  // caller (verify, webhook, worker, this reconciler) gets the same answer and
  // the same `coupon_conflicts` evidence. A capture must never resurrect usage
  // that the obligation worker already released or that expired and was re-sold.
  const outcome = await commitCouponRedemption(orderId, capturedGateway || undefined, nowMs);
  return outcome === "committed" ? "committed" : "flagged";
}

/**
 * Durable, merge-only contradiction row. `flagCommitConflict` writes this
 * inside the commit transaction (so the refusal and its evidence commit
 * together); this is the out-of-transaction equivalent for the paths that
 * refuse BEFORE a commit is attempted. Never throws: the caller's money
 * decision must not fail because its audit row could not be written.
 */
/**
 * Durable, merge-only contradiction row. `flagCommitConflict` writes this
 * inside the commit transaction (so the refusal and its evidence commit
 * together); this is the out-of-transaction equivalent for the paths that
 * refuse BEFORE a commit is attempted. Never throws: the caller's money
 * decision must not fail because its audit row could not be written.
 *
 * Returns `true` when the `coupon_obligations` write succeeded, or `false` when
 * it failed (surfacing stranded rows to the drainer without inventing a new
 * collection).
 */
async function recordCouponConflict(
  id: string,
  redemption: CouponReservation | null,
  reason: string,
  extra: Record<string, any>,
  /**
   * The obligation status this contradiction leaves behind. Defaults to
   * `flagged` (usage was NOT counted). A committed-on-refunded capture passes
   * `settled`: the usage IS counted, and re-labelling it `flagged` here would
   * erase the settlement the commit just wrote.
   */
  obligationStatus: "flagged" | "settled" = "flagged"
): Promise<boolean> {
  await writeConflictRow(id, redemption, reason, extra);
  try {
    await db
      .collection(COUPON_OBLIGATIONS)
      .doc(id)
      .set({ reason, resolvedAtMs: Date.now(), ...(obligationStatus === "flagged" ? { status: "flagged" } : {}) }, {
        merge: true,
      });
    return true;
  } catch (err: any) {
    console.warn(`[Coupons] obligation write failed for ${id}:`, err?.message || err);
    if (obligationStatus === "flagged") {
      // Mark the companion `coupon_conflicts` row so future drainer sweeps do
      // not re-alert on an obligation that failed to move out of `pending`.
      await writeConflictRow(id, redemption, reason, {
        ...extra,
        stranded: true,
        obligationStatus: "stranded",
      });
    }
    return false;
  }
}

/**
 * The merge-only `coupon_conflicts` row on its own — the human surface for a
 * contradiction. Never throws: the caller's money decision must not fail because
 * its audit row could not be written.
 */
async function writeConflictRow(
  id: string,
  redemption: CouponReservation | null,
  reason: string,
  extra: Record<string, any>
): Promise<boolean> {
  try {
    await db
      .collection(COUPON_CONFLICTS)
      .doc(id)
      .set(
        {
          code: redemption?.code ?? null,
          orderId: redemption?.orderId ?? id,
          customerId: redemption?.customerId ?? null,
          paymentIntentId: redemption?.paymentIntentId ?? null,
          gatewayOrderId: redemption?.gatewayOrderId ?? null,
          reason,
          state: "review",
          detectedAtMs: Date.now(),
          ...extra,
        },
        { merge: true }
      );
    return true;
  } catch (err: any) {
    console.warn(`[Coupons] conflict row write failed for ${id}:`, err?.message || err);
    return false;
  }
}

/**
 * Durable VISIBILITY for a coupon fault that is still RETRYABLE.
 *
 * The obligation is deliberately left `pending`: the evidence is incomplete (a
 * provider outage, an unreadable answer), so a later sweep can still settle it.
 * What must NOT happen is the alternative this replaces — an in-memory counter
 * only, so a fault that never clears was invisible AND retried for ever.
 */
export async function noteCouponConflict(
  orderId: string,
  reason: string,
  extra: Record<string, any> = {},
  /** The document the caller scans (defaults to the redemption id). */
  slotId?: string,
  opts?: { skipRedemptionRead?: boolean }
): Promise<void> {
  const id = slotId || couponRedemptionId(orderId);
  if (!id) return;
  if (opts?.skipRedemptionRead) {
    await writeConflictRow(id, null, reason, extra);
    return;
  }
  const { redemption, readError, code } = await readCouponRedemptionSafely(
    orderId,
    "noteCouponConflict"
  );
  const enrichedExtra = readError ? { ...extra, readErrorCode: code ?? null } : extra;
  await writeConflictRow(id, redemption, reason, enrichedExtra);
}

/**
 * Close a durable obligation whose redemption ALREADY records the use.
 *
 * A commit writes the redemption and the obligation in one transaction, so this
 * state should be unreachable — but an out-of-band write (ops repair, a migration)
 * can leave a `pending` obligation on a `committed` slot, and the drainer would
 * then retry the same harmless no-op on every tick for ever. Closing it keeps the
 * lane's promise that a pending row always means real, outstanding work.
 */
export async function settleCouponObligation(
  orderId: string,
  nowMs: number = Date.now()
): Promise<void> {
  const id = couponRedemptionId(orderId);
  if (!id) return;
  await db
    .collection(COUPON_OBLIGATIONS)
    .doc(id)
    .set(
      { status: "settled", reason: "redemption_already_committed", resolvedAtMs: nowMs },
      { merge: true }
    );
}

/**
 * Return a COMMITTED coupon slot after a PROVEN terminal refund.
 *
 * The sale the coupon paid for has been fully reversed, so the customer keeps
 * the coupon for the order they DO receive - the exact rule the cancellation
 * lane applies to a committed slot. Version-fenced on the slot's generation
 * (and moved in lockstep with its gateway binding) so a concurrent capture
 * cannot settle the same slot twice; any refusal is reported to the caller,
 * which records a durable conflict instead of committing on reversed money.
 */
async function releaseCommittedCouponAfterRefund(params: {
  orderId: string;
  redemption: CouponReservation;
  paymentIntentId?: string | null;
  nowMs: number;
  reason: string;
}): Promise<"released" | "flagged"> {
  const id = couponRedemptionId(params.orderId);
  if (!id) return "flagged";
  if (
    params.paymentIntentId &&
    params.redemption.paymentIntentId &&
    params.paymentIntentId !== params.redemption.paymentIntentId
  ) {
    return "flagged";
  }
  try {
    const outcome = await db.runTransaction(async (tx: any) => {
      // Every read happens before the first write (Firestore requirement).
      const refSnapP = tx.get(db.collection(COUPON_REDEMPTIONS).doc(id));
      const bindingP =
        params.redemption.gatewayOrderId && params.redemption.gatewayOrderId !== ""
          ? tx.get(
              db.collection(COUPON_GATEWAY_BINDINGS).doc(String(params.redemption.gatewayOrderId))
            )
          : Promise.resolve(null);
      const statsP = tx.get(couponStatsRef(params.redemption.code));
      const usageP = params.redemption.customerId
        ? tx.get(couponUsageRef(params.redemption.code, params.redemption.customerId))
        : Promise.resolve(null);
      const [refSnap, bindingSnap, statsSnap, usageSnap] = await Promise.all([
        refSnapP,
        bindingP,
        statsP,
        usageP,
      ]);
      const current: CouponReservation | null = refSnap?.exists
        ? (refSnap.data() as CouponReservation)
        : null;
      if (!current) return "gone" as const;
      if (current.status === "released") return "already_released" as const;
      if (current.status !== "committed") return "not_committed" as const;
      // The generation we read outside the transaction must still be ours.
      if (current.version !== params.redemption.version) return "moved" as const;
      const stats = counterFrom(statsSnap?.exists ? statsSnap.data() : null);
      const usage = usageSnap?.exists ? counterFrom(usageSnap.data()) : null;
      const nextVersion = (Number(current.version) || 0) + 1;
      tx.set(
        db.collection(COUPON_REDEMPTIONS).doc(id),
        {
          status: "released",
          releasedAtMs: params.nowMs,
          releaseReason: params.reason,
          version: nextVersion,
        },
        { merge: true }
      );
      tx.set(
        db.collection(COUPON_OBLIGATIONS).doc(id),
        { status: "released", resolvedAtMs: params.nowMs, reason: params.reason },
        { merge: true }
      );
      if (current.gatewayOrderId && bindingSnap?.exists) {
        tx.set(
          db.collection(COUPON_GATEWAY_BINDINGS).doc(String(current.gatewayOrderId)),
          { version: nextVersion, releasedAtMs: params.nowMs },
          { merge: true }
        );
      }
      tx.set(
        couponStatsRef(current.code),
        {
          code: current.code,
          committed: Math.max(0, stats.committed - 1),
          reservations: { [id]: deleteField() },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      if (current.customerId && usage) {
        tx.set(
          couponUsageRef(current.code, current.customerId),
          {
            code: current.code,
            customerId: current.customerId,
            committed: Math.max(0, usage.committed - 1),
            reservations: { [id]: deleteField() },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      return "released" as const;
    });
    return outcome === "released" || outcome === "already_released" ? "released" : "flagged";
  } catch (err: any) {
    console.error(
      `[Coupons] committed-refund coupon release failed for ${params.orderId}:`,
      err?.message || err
    );
    return "flagged";
  }
}

/**
 * Settle the coupon slot of a capture that is REAL but will not be fulfilled
 * (a late capture on a cancelled order, or one auto-refunded because the cart
 * became unsellable).
 *
 * Before this, every terminal-refund lane returned without touching the slot:
 * `releaseCouponRedemption` refuses a gateway-bound slot (the gateway order is
 * still payable), and the expiry worker only acts after the TTL — so the slot
 * counted against the cap indefinitely and a single-use coupon was neither
 * consumed nor returned. Money moved, usage was never settled.
 *
 * ONE RULE for the money that did move: the sale will not happen, so the slot
 * is RETURNED (the customer keeps the coupon for the order they do receive)
 * through the version-fenced release, which is the only path that can free a
 * gateway-bound slot atomically:
 *  - still `reserved` and unbound       → `releaseCouponRedemption`;
 *  - still `reserved` and gateway-bound → `releaseExpiredGatewaySlot` with the
 *    slot's own generation (the capture is terminal — refunded — so the gateway
 *    order can no longer be paid);
 *  - the release is refused on a MOVED generation → commit-or-flag through
 *    `reconcileCouponOnCapture`, the conservative answer when the slot can no
 *    longer be proven ours to return. A committed slot on refunded money is
 *    recorded in `coupon_conflicts` for a human.
 *  - the release THROWS (a datastore fault, not a proven version move) →
 *    neither reconcile nor commit: alert, note a retryable conflict, and
 *    leave the obligation `pending` for a later sweep.
 *  - already `committed` → the slot was CONSUMED by this sale; since the sale
 *    is being reversed, the coupon is RETURNED through the same version-fenced
 *    committed release the cancellation lane uses (counters decremented), or a
 *    durable conflict is recorded when it can no longer be proven ours.
 *  - already `released` → nothing to settle.
 *
 * Never leaves a bound slot `reserved` with no resolution: every branch either
 * releases it or leaves a conflict/obligation row behind.
 */
export async function settleCouponOnTerminalRefund(
  orderId: string,
  paymentIntentId?: string | null,
  nowMs: number = Date.now(),
  opts?: { refundProven?: boolean }
): Promise<"committed" | "released" | "noop" | "flagged" | "none"> {
  // PROVEN-REFUND GUARD: releasing on order status alone returned the coupon
  // while a pending/failed refund (or a staff-queued PENDING refund) could
  // still be refused, burning the customer's one slot on money never returned.
  // Callers that know the refund outcome pass it explicitly; `false` leaves
  // the slot `reserved` for the lane that later proves settlement. Omitting
  // opts preserves legacy callers whose lane already completed the refund.
  if (opts?.refundProven === false) return "noop";
  const id = couponRedemptionId(orderId);
  if (!id) return "none";
  let redemption: CouponReservation | null;
  try {
    redemption = await readCouponRedemption(orderId);
  } catch (err: any) {
    const { code } = classifyFirestoreError(err);
    console.error(
      `[Coupons] terminal-refund coupon read failed for ${orderId} (code ${code ?? "unknown"}):`,
      err?.message || err
    );
    // A transient read is NOT a settlement: leaving only a "flagged" return
    // value meant the money was returned while the slot stayed `reserved` with
    // no trace for a human. Record the contradiction durably (best effort — the
    // same outage may block this write) so the lane always leaves evidence.
    await recordCouponConflict(id, null, "coupon_settlement_read_failed", {
      readErrorCode: code ?? null,
      detail: String(err?.message || err).slice(0, 200),
    });
    return "flagged";
  }
  if (!redemption) return "none";
  if (redemption.status === "committed") {
    // The sale was REAL and has been REVERSED. The slot is returned - the
    // documented rule above ("the sale will not happen, so the slot is
    // RETURNED") and the cancellation lane's committed-slot release agree.
    // Returning `noop` here left the cap and the per-customer quota consumed
    // for money the customer got back.
    const returned = await releaseCommittedCouponAfterRefund({
      orderId,
      redemption,
      paymentIntentId,
      nowMs,
      reason: "refunded_sale_returned",
    });
    if (returned === "released") return "released";
    // Not provable as ours to return (moved generation / intent mismatch): the
    // contradiction is recorded durably for a human, never silently committed.
    await recordCouponConflict(id, redemption, "coupon_refund_committed_release_refused", {
      paymentIntentId: paymentIntentId ?? null,
    });
    return "flagged";
  }
  if (redemption.status === "released") return "released";

  // Intent fence: a settlement naming a DIFFERENT intent than the slot's owner
  // must not return the coupon — that call is about some other payment attempt
  // (or a forged/stale lane), and releasing would hand the slot back while the
  // real intent may still capture. Flag it; never release.
  const namedIntent =
    typeof paymentIntentId === "string" ? paymentIntentId.trim() : "";
  if (
    namedIntent &&
    redemption.paymentIntentId &&
    namedIntent !== redemption.paymentIntentId
  ) {
    await recordCouponConflict(id, redemption, "coupon_settlement_intent_mismatch", {
      namedPaymentIntentId: namedIntent,
    });
    return "flagged";
  }

  if (!redemption.gatewayOrderId) {
    // Nothing can capture this slot any more (no gateway order was minted), so
    // the slot is safe to return even though the cancel's own release was
    // refused by an older fence.
    const released = await releaseCouponRedemption({
      orderId,
      reason: "capture_refunded_terminal",
      // Re-fence inside the release transaction (closes the read/release race).
      ...(namedIntent ? { paymentIntentId: namedIntent } : {}),
    });
    if (released.released) return "released";
    if (released.failed) return "flagged";
    return "noop";
  }

  // Gateway-bound: release through the version fence, which bumps the
  // redemption AND the binding in one transaction so a stale capture cannot
  // settle against the generation that no longer exists.
  let boundReleased: "released" | "noop" | "mismatch";
  try {
    boundReleased = await releaseExpiredGatewaySlot({
      orderId,
      gatewayOrderId: redemption.gatewayOrderId,
      slotId: id,
      version: Number(redemption.version) || 0,
      nowMs,
      releaseReason: "capture_refunded_terminal",
      ...(namedIntent ? { paymentIntentId: namedIntent } : {}),
    });
  } catch (err: any) {
    // A datastore fault is NOT proof the generation moved. Treating this
    // throw as "mismatch" fell through to `reconcileCouponOnCapture`, which
    // committed the coupon on money that was just refunded. Instead: alert,
    // leave a retryable (non-terminal) conflict note, and leave the
    // obligation `pending` so a later sweep settles it once reads recover.
    const { code: firestoreCode } = classifyFirestoreError(err);
    const codeDisplay = firestoreCode ?? "unknown";
    console.error(
      `[Coupons] terminal-refund release failed for ${orderId} (code ${codeDisplay}):`,
      err?.message || err
    );
    await writeConflictRow(id, redemption, "coupon_settlement_release_failed", {
      readErrorCode: firestoreCode ?? null,
      firestoreCode: firestoreCode ?? null,
      detail: String(err?.message || err).slice(0, 200),
    });
    await captureErrorSnapshot(
      {
        source: "payments",
        severity: "high",
        message: `Coupon terminal-refund settlement release failed for order ${orderId} (Firestore code ${codeDisplay}) — obligation left pending for retry`,
        orderId,
        context: {
          firestoreCode: codeDisplay,
          readErrorCode: firestoreCode ?? null,
          reason: "coupon_settlement_release_failed",
          releaseReason: "capture_refunded_terminal",
        },
        errorStack: err?.stack,
      },
      { snapshotId: `err_coupon_terminal_refund_release_${id}` }
    ).catch(() => undefined);
    return "flagged";
  }
  if (boundReleased === "released") return "released";

  // The generation moved (or the binding is gone): returning the slot is no
  // longer provably safe, so the conservative settlement is commit-or-flag.
  const intent =
    (typeof paymentIntentId === "string" && paymentIntentId.trim()) ||
    redemption.paymentIntentId ||
    orderId;
  let outcome: "committed" | "noop" | "flagged" | "none";
  try {
    outcome = await reconcileCouponOnCapture(
      orderId,
      intent,
      nowMs,
      redemption.gatewayOrderId
    );
  } catch (err: any) {
    // A binding/generation mismatch is a contradiction, not a transient fault:
    // record it and never leave the slot silently reserved.
    console.error(
      `[Coupons] terminal-refund settlement for ${orderId} was refused:`,
      err?.message || err
    );
    await recordCouponConflict(id, redemption, "coupon_settlement_binding_mismatch", {
      detail: String(err?.message || err).slice(0, 200),
    });
    return "flagged";
  }
  if (outcome === "committed") {
    await recordCouponConflict(
      id,
      redemption,
      "coupon_committed_on_refunded_capture",
      { settledAtMs: nowMs },
      "settled"
    );
    return "committed";
  }
  return outcome === "none" ? "none" : outcome === "noop" ? "noop" : "flagged";
}
