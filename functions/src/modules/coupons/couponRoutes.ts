import type { Response } from "express";
import { z } from "zod";
import type { AuthenticatedRequest } from "../../core/middleware";
import { serviceError } from "../../core/errors";
import { opaqueErrorBody } from "../../core/httpErrors";
import {
  couponAvailableQuerySchema,
  couponListQuerySchema,
  couponUsageQuerySchema,
} from "../../core/validation";
import { calculateOrderPricing } from "../payments/pricing.engine";
import { resolveBranchId } from "../payments/branchResolver";
import { quoteCoupon, couponMessage } from "./couponAuthority";
import {
  createCoupon,
  createCouponSchema,
  issueCouponSchema,
  issueCouponToCustomer,
  listAvailableCoupons,
  listCouponUsage,
  listCoupons,
  setCouponActive,
  setCouponActiveSchema,
  type CouponActor,
} from "./couponService";

/**
 * HTTP surface for the coupon authority. Mounted from `src/index.ts` (the only
 * shared file this package edits).
 *
 * Customer side (the ONLY way the app learns a discount):
 *   POST /coupons/quote     — server prices the cart from the catalogue and
 *                             answers with the discount and the items total.
 *   GET  /coupons/available — the offers screen's list, filtered server-side.
 *
 * Staff side (owner / brand roles only — enforced at the route, and CLAMPED to
 * the caller's `admins/{uid}.branchIds` inside the service):
 *   POST /coupons/create    — create a coupon (brand staff may also update one)
 *   POST /coupons/active    — the disable/enable switch
 *   POST /coupons/issue     — issue a coupon to one customer
 *   GET  /coupons/usage     — usage rows for one coupon (scoped)
 *   GET  /coupons/list      — every coupon the caller may act on (scoped)
 *
 * The route only says "staff". The service decides HOW FAR that staff reaches:
 * a regional account can only write coupons scoped to its own branches, never
 * "all" — and, since the read-clamp fix, it can only SEE those coupons too. A
 * brand-wide row is hidden from a non-brand caller (absent, not a 403), so the
 * list can never advertise a promotion the caller cannot honour or change.
 */

/**
 * A priced selection exactly as the customer app sends it (cart `modifiers` /
 * `customizations`): option id, display names, and a signed delta. Only the ids
 * decide money — the pricing engine re-reads the catalogue price — but the
 * shape is now CLOSED and capped. `z.array(z.any())` accepted an arbitrary
 * object graph per selection straight into money-adjacent logic.
 */
const couponSelectionSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  optionId: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().max(200).optional(),
  groupName: z.string().trim().max(200).optional(),
  price: z.number().finite().min(0).max(100000).optional(),
  // Menu option data can carry a negative delta (a discounted option); the
  // catalogue price is authoritative, so this only needs bounding, not a sign.
  priceDelta: z.number().finite().min(-100000).max(100000).optional(),
});

export const couponQuoteSchema = z.object({
  code: z.string().trim().min(1).max(64),
  branchId: z.string().trim().min(1).max(128).optional(),
  /** The customer app knows its outlet as a STORE; the server maps it. */
  storeId: z.string().trim().min(1).max(128).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(128),
        quantity: z.number().int().min(1).max(99),
        price: z.number().min(0).max(100000).optional(),
        // M9: the priced SELECTIONS (option ids) travel with the quote, so the
        // coupon is evaluated against the same catalogue-priced basket that
        // cash create and online checkout price — not a bare base price.
        customizations: z.array(couponSelectionSchema).max(20).optional(),
        modifiers: z.array(couponSelectionSchema).max(20).optional(),
      })
    )
    .min(1)
    .max(100),
});

function statusFor(err: any): number {
  const status = Number(err?.statusCode);
  if ([400, 401, 403, 404, 409, 422, 503].includes(status)) return status;
  return 500;
}

/**
 * Authored-vs-opaque split shared by the staff catches, the same rule the
 * quote route applies inline: only an error carrying a stable string code, or
 * a denial the service itself worded, may speak to the client. A raw
 * SDK/datastore throw is answered with fixed copy and a stable code; the
 * bounded log line keeps the real text for triage.
 */
function isAuthoredCouponError(err: any): boolean {
  const code = typeof err?.code === "string" && err.code ? err.code : null;
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    code !== null ||
    message.startsWith("Unauthorized") ||
    message.startsWith("Forbidden") ||
    message.startsWith("Permission denied")
  );
}

/**
 * Body for a staff-route failure: an authored error keeps its own message and
 * code (the client contract); anything else is opaque. A retryable upstream
 * signal gets the canonical retry copy, a deterministic one gets the route's
 * fixed message and a non-retryable code, so a bug is never advertised as
 * "try again".
 */
function staffFailureBody(
  err: any,
  fixedMessage: string
): { error: string; code: string | undefined } {
  if (isAuthoredCouponError(err)) {
    return {
      error: (typeof err?.message === "string" && err.message) || fixedMessage,
      code: typeof err?.code === "string" && err.code ? err.code : undefined,
    };
  }
  const rawStatus = Number(err?.statusCode);
  const retryable = rawStatus === 502 || rawStatus === 503 || rawStatus === 504;
  return retryable
    ? {
        error: "Coupons are temporarily unavailable — please try again.",
        code: "COUPON_USAGE_UNAVAILABLE",
      }
    : { error: fixedMessage, code: "COUPON_INTERNAL" };
}

/**
 * The staff identity handed to the service. The service RE-READS role and
 * branch scope from `admins/{uid}` (see `loadActorScope`), so this is only the
 * claim fallback for a registry row that is missing — a route can never widen a
 * caller's reach by claiming a role here.
 */
function couponActor(req: AuthenticatedRequest): CouponActor {
  const uid = req.user?.uid;
  if (!uid) {
    // Every coupon management route runs behind `requireAuth`; this is the
    // fail-closed guard for a mis-wired route, never a reachable happy path.
    throw serviceError("COUPON_FORBIDDEN", "Staff authentication required.", 401);
  }
  return { uid, role: String((req.user as any)?.role ?? "") };
}

/**
 * The authoritative branch for a CUSTOMER coupon surface (quote preview and
 * the offers list). When the client sends a `storeId`, the store→branch
 * resolution is authoritative and runs FIRST: the store's linked branch
 * wins and a disagreeing client-claimed `branchId` is ignored (mirroring
 * `createOnlineDraft`, where the store's linked branch decides and a
 * mismatched branchId is refused). Trusting the claimed branchId first
 * would preview/list another outlet's coupons. An unlinked or unreadable
 * store degrades to null (brand-wide) — the explicit branchId is NOT a
 * fallback once a storeId was sent. Only when NO storeId was sent does the
 * explicit branchId apply.
 */
async function resolveCouponBranchId(
  storeId: string | null | undefined,
  explicitBranchId: string | null | undefined
): Promise<string | null> {
  if (storeId) {
    try {
      return await resolveBranchId({ storeId });
    } catch {
      return null;
    }
  }
  return explicitBranchId || null;
}

/**
 * POST /coupons/quote
 *
 * The cart is priced by the SAME engine that charges it (catalogue prices, not
 * the request's), then the coupon is evaluated by the ONE authority. Nothing
 * here trusts a client-supplied subtotal or discount.
 */
export async function handleCouponQuote(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const body = req.body as z.infer<typeof couponQuoteSchema>;
    // Branch resolution is store-first (see resolveCouponBranchId): a sent
    // storeId decides the outlet and a disagreeing claimed branchId is
    // ignored, so a preview can never quote another outlet's coupon. A
    // store that is not linked yet cannot honour a branch-scoped coupon, so
    // the resolution failure is not fatal for a preview: brand-wide codes still
    // quote, and a branch-scoped one refuses with its own honest message.
    const branchId =
      (await resolveCouponBranchId(body.storeId ?? null, body.branchId ?? null)) ?? "";
    // Food subtotal comes from the server catalogue. "takeaway" is used only to
    // obtain the subtotal — packaging and delivery are the fees route's job, so
    // no delivery quote is needed for a discount preview.
    const priced = await calculateOrderPricing({
      items: body.items as any,
      // `branchId` is required by the engine's type; an absent one already
      // degrades to the documented default packaging (flagged separately), so
      // the quote never invents a branch.
      branchId,
      orderType: "takeaway",
    });
    const quote = await quoteCoupon({
      code: body.code,
      foodSubtotal: priced.foodSubtotal,
      branchId: branchId || null,
      customerId: req.user?.uid ?? null,
    });
    // A counter outage is not a successful quote: surface it as retryable 503.
    res.status(quote.reason === "COUPON_USAGE_UNAVAILABLE" ? 503 : 200).json({
      valid: quote.eligible,
      code: quote.code,
      title: quote.title,
      discount: quote.discount,
      subtotal: quote.subtotal,
      totalAfterDiscount: quote.totalAfterDiscount,
      message: quote.message,
      reason: quote.reason,
    });
  } catch (err: any) {
    const status = statusFor(err);
    // The customer app reads `payload?.reason || payload?.code` and passes a
    // curated code through verbatim (PromoInput CURATED_PROMO_CODES,
    // offersService.quote). A typed upstream code (e.g.
    // MENU_AVAILABILITY_UNAVAILABLE) always passes through untouched.
    //
    // A CODELESS throw needs a fallback, but not every one is retryable: a
    // deterministic 500 (config/programming bug) answered as "temporarily
    // unavailable" would invite infinite client retries and hide the real
    // failure signature. So the retryable canonical code
    // (COUPON_USAGE_UNAVAILABLE — the authority's own unavailable code, which
    // quoteCoupon itself answers when the usage counters are unreadable) is
    // the default only for retryable signals (502/503/504 or no status at
    // all); a concrete non-retryable status (500, 4xx) falls back to the
    // non-curated COUPON_QUOTE_FAILED instead. Statuses still come from
    // statusFor, unchanged. Every fallback is logged server-side so triage
    // sees the raw error the client never gets.
    const rawCode = typeof err?.code === "string" && err.code ? err.code : null;
    const rawMessage = typeof err?.message === "string" ? err.message : "";
    const rawStatus = Number((err as any)?.statusCode);
    const retryableSignal =
      !Number.isFinite(rawStatus) || rawStatus === 502 || rawStatus === 503 || rawStatus === 504;
    const code = rawCode ?? (retryableSignal ? "COUPON_USAGE_UNAVAILABLE" : "COUPON_QUOTE_FAILED");
    // A typed service refusal authored this message, so it is the client
    // contract. Anything else (a raw SDK/datastore throw, even with a status)
    // is logged in full server-side and answered with fixed wording only.
    const authored =
      rawCode !== null || rawMessage.startsWith("Unauthorized") || rawMessage.startsWith("Forbidden");
    const error = authored
      ? rawMessage || couponMessage("COUPON_INVALID")
      : opaqueErrorBody(
          "coupons/quote",
          err,
          couponMessage("COUPON_USAGE_UNAVAILABLE"),
          code
        ).error;
    res.status(status).json({ valid: false, error, code });
  }
}

/** GET /coupons/available — the offers screen's data, server-filtered. */
export async function handleListAvailableCoupons(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    // The customer app addresses its outlet as a STORE (same as the quote
    // route's `storeId`): resolve store → branch FIRST exactly like
    // handleCouponQuote does, so a branch-scoped coupon is LISTED for the
    // outlet that can honour it instead of being filtered out by a null
    // branch. The store's linked branch wins over a disagreeing claimed
    // `branchId`; an unlinked/unreadable store degrades to brand-wide
    // listing (never invents a branch, never falls back to the claimed
    // branch), matching the quote preview's contract.
    const queryParsed = couponAvailableQuerySchema.safeParse(req.query ?? {});
    if (!queryParsed.success) {
      res.status(400).json({ error: "Invalid coupon filter parameters.", code: "COUPON_INVALID" });
      return;
    }
    const explicitBranchId = queryParsed.data.branchId ?? null;
    const storeId = queryParsed.data.storeId ?? null;
    const branchId = await resolveCouponBranchId(storeId, explicitBranchId);
    const coupons = await listAvailableCoupons({
      branchId,
      customerId: req.user?.uid ?? null,
    });
    // `truncated` rides on the array; JSON.stringify of an array drops it, so
    // the body states it explicitly (W11-R6-F3): a partial offers page must
    // never be presented as the complete one.
    res.status(200).json({ coupons, truncated: coupons.truncated === true });
  } catch (err: any) {
    // Bounded, PII-free triage log (W11-R5-F3): the scope and the error's own
    // code/message only — never the request, query values or customer identity
    // — truncated so a hostile long message cannot flood the log.
    const code = String(err?.code ?? "unknown");
    const message = String(err?.message ?? "").slice(0, 300);
    console.error(`[coupons/available] list failed (${code}): ${message}`);
    res.status(503).json({
      coupons: [],
      truncated: false,
      error: "Coupons are temporarily unavailable — please try again.",
      code: "COUPON_USAGE_UNAVAILABLE",
    });
  }
}

/** POST /coupons/create — create or update. Owner / brand roles only. */
export async function handleCreateCoupon(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const parsed = createCouponSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Check the coupon details and try again.", code: "COUPON_INVALID" });
      return;
    }
    const coupon = await createCoupon(parsed.data, {
      uid: req.user!.uid,
      role: String((req.user as any)?.role ?? ""),
    });
    // Echo the clamp at the top level too: a caller whose requested branches
    // were outside its scope gets a 200 that SAYS which ones were dropped,
    // instead of having to diff its request against the stored scope.
    res.status(200).json({ coupon, droppedBranches: coupon.droppedBranches ?? [] });
  } catch (err: any) {
    // Bounded, PII-free triage log (W12-R5-F2): scope + the error's own
    // code/message only, never the request body or staff identity.
    const code = String(err?.code ?? "unknown");
    const message = String(err?.message ?? "").slice(0, 300);
    console.error(`[coupons/create] create failed (${code}): ${message}`);
    // Only an authored error speaks; a raw throw gets fixed copy (see
    // staffFailureBody), never its own message on the wire.
    res.status(statusFor(err)).json(staffFailureBody(err, "Could not save the coupon."));
  }
}

/** POST /coupons/active — the disable/enable switch. */
export async function handleSetCouponActive(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const parsed = setCouponActiveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "A coupon code and active flag are required.", code: "COUPON_INVALID" });
      return;
    }
    const result = await setCouponActive(parsed.data, {
      uid: req.user!.uid,
      // The service re-reads the role from `admins/{uid}`; this is only the
      // claim fallback for a caller whose registry row is missing.
      role: String((req.user as any)?.role ?? ""),
    });
    res.status(200).json(result);
  } catch (err: any) {
    // Bounded, PII-free triage log (W12-R5-F2): scope + the error's own
    // code/message only, never the request body or staff identity.
    const code = String(err?.code ?? "unknown");
    const message = String(err?.message ?? "").slice(0, 300);
    console.error(`[coupons/active] update failed (${code}): ${message}`);
    res.status(statusFor(err)).json(staffFailureBody(err, "Could not update the coupon."));
  }
}

/** POST /coupons/issue — issue a coupon to one customer. */
export async function handleIssueCoupon(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const parsed = issueCouponSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Check the coupon details and try again.", code: "COUPON_INVALID" });
      return;
    }
    const result = await issueCouponToCustomer(parsed.data, {
      uid: req.user!.uid,
      role: String((req.user as any)?.role ?? ""),
    });
    res.status(200).json({ issued: result });
  } catch (err: any) {
    // Bounded, PII-free triage log (W12-R5-F2): scope + the error's own
    // code/message only, never the request body or customer identity.
    const code = String(err?.code ?? "unknown");
    const message = String(err?.message ?? "").slice(0, 300);
    console.error(`[coupons/issue] issue failed (${code}): ${message}`);
    res.status(statusFor(err)).json(staffFailureBody(err, "Could not issue the coupon."));
  }
}

/** GET /coupons/usage?code=... — usage rows for one coupon, scoped to the caller. */
export async function handleCouponUsage(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const queryParsed = couponUsageQuerySchema.safeParse(req.query ?? {});
    if (!queryParsed.success) {
      const invalidLimit = queryParsed.error.issues.some((issue) => issue.path[0] === "limit");
      res.status(400).json(
        invalidLimit
          ? { error: "limit must be an integer between 1 and 500.", code: "COUPON_INVALID" }
          : { error: "A valid coupon code is required.", code: "COUPON_INVALID" }
      );
      return;
    }
    const { code, limit } = queryParsed.data;
    // The service filters both the coupon and its rows to the caller's branch
    // scope; the route only proves WHO is asking.
    const usage = await listCouponUsage(code, couponActor(req), limit);
    res.status(200).json(usage);
  } catch (err: any) {
    // Bounded, PII-free triage log (W12-R5-F2): scope + the error's own
    // code/message only, never the query values or staff identity.
    const code = String(err?.code ?? "unknown");
    const message = String(err?.message ?? "").slice(0, 300);
    console.error(`[coupons/usage] usage failed (${code}): ${message}`);
    res.status(statusFor(err)).json(staffFailureBody(err, "Could not load coupon usage."));
  }
}

/** GET /coupons/list — every coupon the caller may act on, with live usage. */
export async function handleListCoupons(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const queryParsed = couponListQuerySchema.safeParse(req.query ?? {});
    if (!queryParsed.success) {
      res.status(400).json({ error: "Invalid coupon query parameters.", code: "COUPON_INVALID" });
      return;
    }
    // Scope filtering lives in the service (same ActorScope rule as the write
    // clamp): a regional account sees its own branches' coupons and NEVER a
    // brand-wide row — hidden, not an error.
    const coupons = await listCoupons(couponActor(req));
    // Same explicit flag as /coupons/available: the array property does not
    // survive JSON serialization (W11-R6-F3).
    res.status(200).json({ coupons, truncated: coupons.truncated === true });
  } catch (err: any) {
    // Bounded, PII-free triage log (W12-R5-F2): scope + the error's own
    // code/message only, never the request or staff identity. Logged once,
    // before the status split, so both the 401 and 503 answers are triageable.
    const code = String(err?.code ?? "unknown");
    const message = String(err?.message ?? "").slice(0, 300);
    console.error(`[coupons/list] list failed (${code}): ${message}`);
    const status = Number(err?.statusCode);
    if (status === 401 || status === 403) {
      // Preserve a more specific code the service attached (e.g.
      // SESSION_EXPIRED); the generic COUPON_FORBIDDEN is only the fallback.
      // The message falls back the same way — couponActor's own throw already
      // carries "Staff authentication required.", so the normal path is unchanged.
      res.status(status).json({
        coupons: [],
        truncated: false,
        error:
          (err as any)?.message ||
          (status === 403 ? "Forbidden." : "Staff authentication required."),
        code: (err as any)?.code ?? "COUPON_FORBIDDEN",
      });
      return;
    }
    // Upstream/registry outages (no status, or a retryable 502/503/504) keep
    // the canonical 503 retry surface. A deterministic failure this route did
    // not author is answered at its mapped status with fixed copy: raw SDK
    // text never reaches the client, and a 500 is not dressed as retryable.
    const retryable = !Number.isFinite(status) || status === 502 || status === 503 || status === 504;
    if (!isAuthoredCouponError(err) && !retryable) {
      res.status(statusFor(err)).json({
        coupons: [],
        truncated: false,
        ...staffFailureBody(err, "Could not load coupons."),
      });
      return;
    }
    // A registry outage fails CLOSED: no rows, and the caller is told to retry.
    // The code matches the quote/available surfaces: one canonical
    // coupon-unavailable code across the module, still on 503.
    res.status(503).json({
      coupons: [],
      truncated: false,
      error: "Coupons are temporarily unavailable — please try again.",
      code: "COUPON_USAGE_UNAVAILABLE",
    });
  }
}
