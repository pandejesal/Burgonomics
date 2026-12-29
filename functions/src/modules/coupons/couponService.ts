import { z } from "zod";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import { firestoreDocIdSchema, isValidFirestoreDocId, makeSingleSegmentDocIdSchema } from "../../core/docIds";
import {
  COUPONS,
  COUPON_REDEMPTIONS,
  COUPON_ISSUES,
  COUPON_MESSAGES,
  couponMessage,
  couponRedemptionId,
  couponStatsRef,
  couponUsageRef,
  normalizeCoupon,
  normalizeCouponCode,
  readCoupon,
  readCouponUsage,
  liveUsage,
  type Coupon,
} from "./couponAuthority";

/**
 * Staff-facing coupon management. Every write in this file goes through the
 * Admin SDK on the server: Firestore rules deny all client writes to `coupons`,
 * `coupon_redemptions`, `coupon_stats` and `coupon_customer_usage`.
 *
 * This replaces the Partner app's fixture screen (`AdminCouponsPage`, which
 * said in its own copy "this screen does not read or write the Firestore
 * /coupons collection") and the false-success actions in `customersData.ts`,
 * where "coupon issued" and "tier updated" toasted a confirmation for a write
 * that never left the browser.
 */

const MAX_DISCOUNT_RUPEES = 100000;
const MAX_VALUE = 100000;

/**
 * Roles that operate the WHOLE brand: they may mint a coupon valid at every
 * branch and edit an existing one. Every other role that reaches this module
 * (`regional_manager` today) is BRANCH-SCOPED and is clamped to the branches on
 * its `admins/{uid}` registry row.
 */
const BRAND_COUPON_ROLES: ReadonlySet<string> = new Set(["brand_owner", "developer"]);

/** The coupon-management caller, as handed over by the route. */
export interface CouponActor {
  uid: string;
  role: string;
}

interface ActorScope extends CouponActor {
  isBrand: boolean;
  /** `admins/{uid}.branchIds`; [] when the registry row is absent/unreadable. */
  branchIds: string[];
}

/**
 * SEC (2026-12-02): `createCoupon` accepted an `actor` and never read its role
 * or branch scope, so ANY caller admitted by `requireRole` — which includes
 * `regional_manager` — could default `branchScope` to "all" and mint, hijack
 * (merge over) a brand-wide coupon.
 *
 * The registry row is therefore read HERE, inside the service, so a mis-wired
 * route can never widen the scope. The stored role wins over the token claim: a
 * demoted account still carrying a stale `brand_owner` claim is treated as
 * regional. A caller with no readable row keeps an empty branch list, and is
 * refused a global coupon below (fail closed, never fail open).
 *
 * A registry READ ERROR is different from a missing row: it is an outage, and
 * falling through to the token claim would let a stale `brand_owner` claim mint
 * a brand-wide coupon exactly while the registry is unreadable. That path is a
 * 503 (Muse review 2026-12-02, finding 2).
 */
async function loadActorScope(actor: CouponActor): Promise<ActorScope> {
  const uid = String(actor?.uid ?? "").trim();
  let adminExists = false;
  let adminSuspended = false;
  let storedRole = "";
  let branchIds: string[] = [];
  try {
    const snap = await db.collection("admins").doc(uid).get();
    if (snap?.exists) {
      adminExists = true;
      const data = (snap.data() ?? {}) as Record<string, unknown>;
      adminSuspended = data.active === false;
      storedRole = typeof data.role === "string" ? data.role.trim() : "";
      branchIds = Array.isArray(data.branchIds)
        ? data.branchIds
            .filter((b): b is string => typeof b === "string")
            .map((b) => b.trim())
            .filter(Boolean)
        : [];
    }
  } catch {
    throw serviceError("COUPON_UNAVAILABLE", "Staff registry unavailable — try again.", 503);
  }
  if (adminExists && adminSuspended) {
    throw serviceError("COUPON_FORBIDDEN", "Staff account is suspended.", 403);
  }
  // Missing row (exists = false) keeps the claim fallback; an EXISTING row
  // with a blank/missing role fails closed (never falls back to stale claims).
  const role = adminExists ? storedRole : String(actor?.role ?? "").trim();
  return { uid, role, isBrand: BRAND_COUPON_ROLES.has(role), branchIds };
}

type CouponWriteAction = "create" | "issue" | "change";

const FORBIDDEN_SCOPE_MESSAGE: Record<CouponWriteAction, string> = {
  create: "Regional staff may only create branch-scoped coupons.",
  issue: "Regional staff may only issue branch-scoped coupons.",
  change: "Regional staff may only change branch-scoped coupons.",
};

function forbiddenBranchScope(action: CouponWriteAction): never {
  throw serviceError("COUPON_FORBIDDEN", FORBIDDEN_SCOPE_MESSAGE[action], 403);
}

/**
 * Acting on a coupon that ALREADY EXISTS is not a narrowing operation: the
 * scope is stored and shared, so a branch-scoped caller must hold EVERY branch
 * the coupon covers. Anything less either mutates another branch's coupon
 * (issue, which used to strip the foreign ids) or flips `active` across
 * branches it does not hold (`setCouponActive`, which used to accept any
 * non-empty intersection). "all" is brand-only in both cases.
 */
function requireFullBranchCoverage(
  storedScope: "all" | string[],
  scope: ActorScope,
  action: CouponWriteAction
): void {
  if (scope.isBrand) return;
  if (storedScope === "all") forbiddenBranchScope(action);
  const held = new Set(scope.branchIds);
  if (!storedScope.every((branchId) => held.has(branchId))) forbiddenBranchScope(action);
}

/**
 * Resolves the branch scope a write is allowed to store, AND reports what it
 * had to drop.
 *
 * Brand staff: "all" (or an omitted scope) means every branch; a list is kept.
 * Branch-scoped staff: "all"/omitted is refused, and the requested ids are
 * INTERSECTED with the caller's `admins/{uid}.branchIds`. An empty intersection
 * is refused rather than quietly widening to "all" — the point of the clamp is
 * that a regional account can never write a coupon it cannot see at its own
 * till. The ids that were dropped come back with the result so the 200 response
 * can say so instead of leaving the caller to diff its request against the
 * stored scope (Muse review 2026-12-02, finding 3).
 */
export interface ResolvedBranchScope {
  branchScope: "all" | string[];
  /** Requested branch ids the caller does not hold. Always [] for brand staff. */
  droppedBranches: string[];
}

function resolveBranchScope(
  requested: "all" | string[] | undefined,
  scope: ActorScope,
  action: CouponWriteAction
): ResolvedBranchScope {
  if (scope.isBrand) {
    return {
      branchScope:
        requested === "all" || requested === undefined ? "all" : requested.filter(Boolean),
      droppedBranches: [],
    };
  }
  if (requested === "all" || requested === undefined) forbiddenBranchScope(action);
  const held = new Set(scope.branchIds);
  const clamped = Array.from(new Set(requested.filter((branchId) => held.has(branchId))));
  if (clamped.length === 0) forbiddenBranchScope(action);
  const droppedBranches = Array.from(
    new Set(requested.filter((branchId) => !held.has(branchId)))
  );
  return { branchScope: clamped, droppedBranches };
}

// Route/body schemas parse the SAME normalized code the service addresses:
// legacy form input like `"save 10"` becomes `"SAVE10"` instead of being
// rejected raw before normalization, while path-unsafe values still fail.
const couponCodeSchema = z.preprocess(
  (raw) => normalizeCouponCode(raw),
  makeSingleSegmentDocIdSchema({ min: 2, max: 64 })
);
const couponBranchScopeSchema = z
  .union([z.literal("all"), z.array(firestoreDocIdSchema).max(50)])
  .optional();
const MAX_COUPON_BRANCH_SCOPE = 50;

function assertValidBranchScopeInput(requested: "all" | string[] | undefined): void {
  if (requested === undefined || requested === "all") return;
  if (!Array.isArray(requested) || requested.length > MAX_COUPON_BRANCH_SCOPE) {
    throw serviceError(
      "COUPON_INVALID",
      `A coupon branch scope may name at most ${MAX_COUPON_BRANCH_SCOPE} branches.`,
      400
    );
  }
  for (const branchId of requested) {
    if (typeof branchId !== "string" || !isValidFirestoreDocId(branchId.trim())) {
      throw serviceError("COUPON_INVALID", "The coupon branch scope contains an invalid branch id.", 400);
    }
  }
}

export const createCouponSchema = z.object({
  code: couponCodeSchema,
  title: z.string().trim().max(120).optional(),
  discountType: z.enum(["percent", "flat"]),
  value: z.number().positive().max(MAX_VALUE),
  maxDiscount: z.number().min(0).max(MAX_DISCOUNT_RUPEES).nullable().optional(),
  minOrder: z.number().min(0).max(MAX_DISCOUNT_RUPEES).optional(),
  validFromMs: z.number().int().nonnegative().nullable().optional(),
  validToMs: z.number().int().nonnegative().nullable().optional(),
  perCustomerLimit: z.number().int().min(0).max(1000).nullable().optional(),
  totalCap: z.number().int().min(0).max(1000000).nullable().optional(),
  branchScope: couponBranchScopeSchema,
  active: z.boolean().optional(),
});

export type CreateCouponInput = z.infer<typeof createCouponSchema>;

export const setCouponActiveSchema = z.object({
  code: couponCodeSchema,
  active: z.boolean(),
});

export const issueCouponSchema = z.object({
  code: couponCodeSchema,
  customerId: firestoreDocIdSchema,
  title: z.string().trim().max(120).optional(),
  discountType: z.enum(["percent", "flat"]),
  value: z.number().positive().max(MAX_VALUE),
  maxDiscount: z.number().min(0).max(MAX_DISCOUNT_RUPEES).nullable().optional(),
  minOrder: z.number().min(0).max(MAX_DISCOUNT_RUPEES).optional(),
  validToMs: z.number().int().nonnegative().nullable().optional(),
  perCustomerLimit: z.number().int().min(1).max(100).optional(),
  /**
   * Scope for a code minted by this issue. Omitted means "all" for brand staff
   * only — a branch-scoped caller must name its own branches explicitly.
   */
  branchScope: couponBranchScopeSchema,
});

export interface CouponSummary extends Coupon {
  committed: number;
  reserved: number;
  totalUsed: number;
  /**
   * Branch ids the caller asked for but does not hold, dropped by the clamp.
   * Present on a create/update response; absent on list rows.
   */
  droppedBranches?: string[];
}

function statsDoc(data: any, nowMs: number) {
  const reservations =
    data?.reservations && typeof data.reservations === "object" && !Array.isArray(data.reservations)
      ? (data.reservations as Record<string, any>)
      : {};
  let reserved = 0;
  for (const value of Object.values(reservations)) {
    const expiresAtMs = Number((value as any)?.expiresAtMs);
    if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) reserved += 1;
  }
  return { committed: Math.max(0, Math.floor(Number(data?.committed) || 0)), reserved };
}

function toSummary(coupon: Coupon, stats: { committed: number; reserved: number }): CouponSummary {
  return {
    ...coupon,
    committed: stats.committed,
    reserved: stats.reserved,
    totalUsed: stats.committed + stats.reserved,
  };
}

/** Operational terms only — never customer name/email/phone (uid refs only). */
function couponAuditSummary(source: Partial<Coupon>): Record<string, unknown> {
  return {
    discountType: source.discountType ?? null,
    value: source.value ?? null,
    maxDiscount: source.maxDiscount ?? null,
    minOrder: source.minOrder ?? null,
    perCustomerLimit: source.perCustomerLimit ?? null,
    totalCap: source.totalCap ?? null,
    validFromMs: source.validFromMs ?? null,
    validToMs: source.validToMs ?? null,
    branchScope: source.branchScope ?? null,
    customerScope: source.customerScope ?? null,
    active: source.active ?? null,
  };
}

/**
 * Sibling audit convention (`customerCoins`, `storeStatus`, `staffInvite`):
 * immediate AWAITED `writeAuditLog` AFTER the mutation has committed.
 * `writeAuditLog` itself is non-transactional (`collection().add`) and
 * best-effort (returns boolean, never throws on a write failure), so calling
 * it inside a Firestore transaction callback would write unaudited rows on
 * transaction retries/aborts. Awaited here so the row is flushed before the
 * route answers, and never allowed to turn a committed write into a 500.
 */
async function writeCouponAuditLog(input: {
  actorUid: string;
  actorRole: string;
  action: "coupon.create" | "coupon.update" | "coupon.active" | "coupon.issue";
  targetId: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  try {
    const { writeAuditLog } = await import("../audit/auditLog");
    await writeAuditLog({
      actorUid: input.actorUid || null,
      actorEmail: null,
      action: input.action,
      targetType: "coupon",
      targetId: input.targetId,
      metadata: { actorRole: input.actorRole, ...input.metadata },
    });
  } catch (err: any) {
    console.warn("[Coupons] audit log write failed (non-blocking):", err?.code || err?.message || err);
  }
}

/**
 * Creates a coupon. Idempotent on the code for BRAND staff (same code = update).
 * A branch-scoped caller may only mint a NEW branch-scoped code — see the
 * `COUPON_CODE_TAKEN` refusal below.
 */
export async function createCoupon(
  input: CreateCouponInput,
  actor: CouponActor
): Promise<CouponSummary> {
  const code = normalizeCouponCode(input.code);
  if (!code) throw serviceError("COUPON_INVALID", "A coupon code is required.", 400);
  assertValidBranchScopeInput(input.branchScope);
  if (input.discountType === "percent" && input.value > 100) {
    throw serviceError("COUPON_INVALID", "A percentage coupon cannot exceed 100%.", 400);
  }
  if (
    input.validFromMs != null &&
    input.validToMs != null &&
    input.validToMs <= input.validFromMs
  ) {
    throw serviceError("COUPON_INVALID", "The end date must be after the start date.", 400);
  }

  // Authorize BEFORE any write: a regional account may not default to "all",
  // and its requested branches are intersected with the ones it actually holds.
  const scope = await loadActorScope(actor);
  const { branchScope, droppedBranches } = resolveBranchScope(input.branchScope, scope, "create");

  const couponRef = db.collection(COUPONS).doc(code);
  const nowMs = Date.now();
  // Existence read, code-taken guard, effective-window check and merge write
  // MUST commit in ONE transaction: the old readCoupon() -> set(..., merge:true)
  // outside a transaction let two concurrent regional creates of the same new
  // code BOTH pass the "not taken" check and have the last writer clobber it.
  // Non-transient serviceErrors (COUPON_CODE_TAKEN 409, COUPON_INVALID 400)
  // propagate unchanged out of Firestore's runTransaction.
  const { doc, beforeSummary, wasExisting } = await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(couponRef);
    const existing = snap?.exists ? normalizeCoupon(code, snap.data()) : null;
    // A branch-scoped caller may mint a NEW code only. The merge-set below turns
    // "same code" into an overwrite, which is how a regional account could
    // retitle/rediscount a GLOBAL coupon and hand it back out brand-wide. Updates
    // stay with the brand roles; regional staff re-issue under a distinct code.
    if (!scope.isBrand && existing) {
      throw serviceError(
        "COUPON_CODE_TAKEN",
        `Coupon ${code} already exists. Choose a different code.`,
        409
      );
    }

    // Validate the EFFECTIVE window, not just the request: an edit that sends
    // only one end preserves the stored other end below, so checking only
    // `input` let e.g. validFrom=3000 with a stored validTo=2000 be stored — a
    // coupon that is not-started before 3000 and expired after 2000, i.e.
    // ineligible at every instant, with no error anywhere.
    const effectiveValidFromMs = input.validFromMs ?? existing?.validFromMs ?? null;
    const effectiveValidToMs = input.validToMs ?? existing?.validToMs ?? null;
    if (
      effectiveValidFromMs !== null &&
      effectiveValidToMs !== null &&
      effectiveValidToMs <= effectiveValidFromMs
    ) {
      throw serviceError("COUPON_INVALID", "The end date must be after the start date.", 400);
    }

    // An edit that omits the scope must keep the stored scope: defaulting a
    // blank form to "all" widened a branch-limited promo to every outlet.
    const effectiveBranchScope =
      existing && input.branchScope === undefined ? existing.branchScope : branchScope;
    const nextDoc = {
      code,
      title: input.title?.trim() || code,
      discountType: input.discountType,
      value: input.value,
      maxDiscount:
        input.discountType === "percent"
          ? input.maxDiscount ?? existing?.maxDiscount ?? null
          : null,
      // Fields the edit form omits must PRESERVE the stored term, not reset it
      // to unlimited/unexpired. The form always sends blank fields as null, so
      // treating omission as "clear" turned a capped shared promo into an
      // uncapped, never-expiring one on one edit.
      minOrder: input.minOrder ?? existing?.minOrder ?? 0,
      validFromMs: effectiveValidFromMs,
      validToMs: effectiveValidToMs,
      perCustomerLimit: input.perCustomerLimit ?? existing?.perCustomerLimit ?? null,
      totalCap: input.totalCap ?? existing?.totalCap ?? null,
      branchScope: effectiveBranchScope,
      // An update keeps the original customer binding only if it had one; a
      // brand-wide create never silently widens an issued-to-one-person coupon.
      customerScope: existing?.customerScope ?? null,
      active: input.active ?? existing?.active ?? true,
      createdBy: existing?.createdBy ?? actor.uid,
      createdAtMs: existing?.createdAtMs ?? nowMs,
      updatedBy: actor.uid,
      updatedAtMs: nowMs,
      updatedAt: FieldValue.serverTimestamp(),
    };
    tx.set(couponRef, nextDoc, { merge: true });
    return {
      doc: nextDoc,
      beforeSummary: existing ? couponAuditSummary(existing) : null,
      wasExisting: existing !== null,
    };
  });

  await writeCouponAuditLog({
    actorUid: scope.uid,
    actorRole: scope.role,
    action: wasExisting ? "coupon.update" : "coupon.create",
    targetId: code,
    metadata: {
      before: beforeSummary,
      after: couponAuditSummary(doc),
      droppedBranches,
    },
  });

  const statsSnap = await couponStatsRef(code).get();
  const stats = statsDoc(statsSnap.exists ? statsSnap.data() : null, nowMs);
  // Echo the clamp: a partial success must not look like a full one.
  return {
    ...toSummary(normalizeCoupon(code, doc) as Coupon, stats),
    droppedBranches,
  };
}

/** The kill switch. Disabling never deletes history: redemptions stay. */
export async function setCouponActive(input: {
  code: string;
  active: boolean;
}, actor: { uid: string; role?: string }): Promise<{ code: string; active: boolean }> {
  const code = normalizeCouponCode(input.code);
  if (!code) throw serviceError("COUPON_INVALID", "A coupon code is required.", 400);
  const existing = await readCoupon(code);
  if (!existing) throw serviceError("COUPON_NOT_FOUND", `Coupon ${code} was not found.`, 404);
  // Same clamp as create/issue: a regional account must not flip a coupon that
  // applies outside its branches, and "some of the branches" is not enough —
  // the flag is shared, so covering only part of the stored scope would change
  // behaviour for branches it does not hold. Full containment or 403.
  const scope = await loadActorScope({ uid: actor?.uid ?? "", role: String(actor?.role ?? "") });
  requireFullBranchCoverage(existing.branchScope, scope, "change");
  await db.collection(COUPONS).doc(code).set(
    {
      active: input.active,
      updatedBy: actor.uid,
      updatedAtMs: Date.now(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  await writeCouponAuditLog({
    actorUid: scope.uid,
    actorRole: scope.role,
    action: "coupon.active",
    targetId: code,
    metadata: {
      before: couponAuditSummary(existing),
      after: couponAuditSummary({ ...existing, active: input.active }),
    },
  });
  return { code, active: input.active };
}

/**
 * Issues a coupon to ONE customer: a coupon document scoped to that uid plus an
 * audit row in `coupon_issues`. This is the real replacement for the Partner
 * app's in-memory "Issued promotional coupon" toast — the customer can now
 * actually use the code, and only from their own account.
 */
export async function issueCouponToCustomer(
  input: z.infer<typeof issueCouponSchema>,
  actor: CouponActor
): Promise<{
  code: string;
  customerId: string;
  title: string;
  discountType: string;
  value: number;
  /** Requested branch ids the caller does not hold, dropped by the clamp. [] for brand/existing. */
  droppedBranches: string[];
}> {
  const code = normalizeCouponCode(input.code);
  const customerId = String(input.customerId).trim();
  if (!code) throw serviceError("COUPON_INVALID", "A coupon code is required.", 400);
  if (!customerId) throw serviceError("CUSTOMER_REQUIRED", "A customer is required.", 400);
  if (!isValidFirestoreDocId(customerId)) {
    throw serviceError("CUSTOMER_REQUIRED", "A valid customer is required.", 400);
  }
  assertValidBranchScopeInput(input.branchScope);
  if (input.discountType === "percent" && input.value > 100) {
    throw serviceError("COUPON_INVALID", "A percentage coupon cannot exceed 100%.", 400);
  }

  const nowMs = Date.now();
  // Actor scope is authorization input, loaded once before the transaction.
  const scope = await loadActorScope(actor);
  const couponRef = db.collection(COUPONS).doc(code);
  const issueRef = db.collection(COUPON_ISSUES).doc(`${code}__${customerId}`);
  // The coupon read, every refusal, and BOTH writes happen in ONE transaction:
  // two concurrent issues of one new code to different customers can no longer
  // both pass the "not mine / not shared" check and have the last write steal it.
  const outcome = await db.runTransaction(async (tx: any) => {
  const couponSnap = await tx.get(couponRef);
  const existing = couponSnap?.exists ? normalizeCoupon(code, couponSnap.data()) : null;
  // Issuing a code MINTS it when it does not exist, and reuses the stored scope
  // when it does. Without a clamp, a regional account could issue a brand-wide
  // code to one customer and every other outlet could honour it.
  //
  // An EXISTING coupon is never narrowed here (Muse review 2026-12-02, finding
  // 1): intersecting `[OWN, OTHER]` with `[OWN]` and merge-writing it silently
  // stripped `OTHER` — a cross-branch denial disguised as a 200. A non-brand
  // caller must already hold EVERY branch the coupon covers, or it cannot issue
  // it at all. This check must run BEFORE the shared/customer-scope refusals so
  // a regional account still gets the authoritative 403 (not a generic 409).
  if (existing) requireFullBranchCoverage(existing.branchScope, scope, "issue");
  if (existing) {
    // A shared brand-wide code (customerScope null) must never be narrowed into
    // a one-customer code by an issue call: that silently removes the code from
    // every other customer. Refuse and ask for a unique code.
    if (!existing.customerScope) {
      throw serviceError(
        "COUPON_CODE_SHARED",
        `Coupon ${code} is already a shared code. Use a unique code to issue it to one customer.`,
        409
      );
    }
    if (existing.customerScope !== customerId) {
      throw serviceError(
        "COUPON_CODE_IN_USE",
        `Coupon ${code} already belongs to a different customer. Use a different code.`,
        409
      );
    }
  }

  // Issuing a code MINTS it when it does not exist, and reuses the stored scope
  // when it does. Without a clamp, a regional account could issue a brand-wide
  // code to one customer and every other outlet could honour it.
  //
  // An EXISTING coupon is never narrowed here (Muse review 2026-12-02, finding
  // 1): intersecting `[OWN, OTHER]` with `[OWN]` and merge-writing it silently
  // stripped `OTHER` — a cross-branch denial disguised as a 200. A non-brand
  // caller must already hold EVERY branch the coupon covers, or it cannot issue
  // it at all.
  // Surface the clamp: a regional issue narrowed to held branches must say
  // which requested branches were dropped instead of silently succeeding.
  const resolvedScope = existing
    ? { branchScope: existing.branchScope, droppedBranches: [] as string[] }
    : resolveBranchScope(input.branchScope, scope, "issue");
  const branchScope = resolvedScope.branchScope;

  // Same effective-window rule as `createCoupon`: this function's validFrom is
  // always the stored one, so a `validToMs` at or before it would mint a code
  // that can never be used. Validate the window that will actually be stored.
  const effectiveValidFromMs = existing?.validFromMs ?? null;
  const effectiveValidToMs = input.validToMs ?? existing?.validToMs ?? null;
  if (
    effectiveValidFromMs !== null &&
    effectiveValidToMs !== null &&
    effectiveValidToMs <= effectiveValidFromMs
  ) {
    throw serviceError("COUPON_INVALID", "The end date must be after the start date.", 400);
  }

  const doc = {
    code,
    title: input.title?.trim() || existing?.title || code,
    discountType: input.discountType,
    value: input.value,
    // Preserve an existing cap like every sibling limit below: omitting
    // `maxDiscount` on a re-issue used to reset a capped percent coupon to
    // uncapped (`null`), silently removing its rupee ceiling.
    maxDiscount:
      input.discountType === "percent"
        ? (input.maxDiscount ?? existing?.maxDiscount ?? null)
        : null,
    minOrder: input.minOrder ?? existing?.minOrder ?? 0,
    validFromMs: effectiveValidFromMs,
    validToMs: effectiveValidToMs,
    // PRESERVE an existing coupon's limits: `??` cannot tell "absent" from the
    // explicit `null` that means "no limit", so `existing?.totalCap ?? 1`
    // rewrote an uncapped shared promo to a cap of 1 after one issue. The issue
    // schema has no cap field, so a new single-customer code is single-use.
    perCustomerLimit: existing
      ? existing.perCustomerLimit
      : input.perCustomerLimit ?? 1,
    totalCap: existing ? existing.totalCap : 1,
    branchScope,
    customerScope: customerId,
    // Re-issue must not resurrect a kill-switched coupon.
    active: existing?.active ?? true,
    createdBy: existing?.createdBy ?? actor.uid,
    createdAtMs: existing?.createdAtMs ?? nowMs,
    updatedBy: actor.uid,
    updatedAtMs: nowMs,
    updatedAt: FieldValue.serverTimestamp(),
  };
  tx.set(couponRef, doc, { merge: true });
  tx.set(
    issueRef,
    {
      code,
      customerId,
      issuedBy: actor.uid,
      issuedByRole: actor.role,
      issuedAtMs: nowMs,
      issuedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  return {
    result: {
      code,
      customerId,
      title: doc.title,
      discountType: doc.discountType,
      value: doc.value,
      droppedBranches: resolvedScope.droppedBranches,
    },
    beforeSummary: existing ? couponAuditSummary(existing) : null,
    afterSummary: couponAuditSummary(doc),
    reissued: existing !== null,
  };
  });

  await writeCouponAuditLog({
    actorUid: scope.uid,
    actorRole: scope.role,
    action: "coupon.issue",
    targetId: code,
    metadata: {
      before: outcome.beforeSummary,
      after: outcome.afterSummary,
      // Distinguish a re-issue (merge over an existing coupon doc, detected on
      // the transaction-fresh read) from a first-time mint.
      reissued: outcome.reissued,
      customerId, // uid reference only — no customer name/email/phone
      issueDocId: `${code}__${customerId}`,
      droppedBranches: outcome.result.droppedBranches,
    },
  });

  return outcome.result;
}

/**
 * READ-side counterpart of `requireFullBranchCoverage`: may this caller see a
 * coupon whose stored scope is `storedScope`?
 *
 * The SAME rule as the write clamp, deliberately: non-brand staff see a coupon
 * only when they hold EVERY branch it covers, and never a brand-wide ("all")
 * one. That keeps the list honest in both directions — a row is visible only if
 * it is actionable (`setCouponActive`/`issue` would 403 on anything less), and a
 * regional account is never shown a promotion that reaches branches it does not
 * run. A partially-covered coupon (`[OWN, OTHER]`) is therefore hidden too,
 * matching the 403 a write on it would get.
 *
 * An unscoped regional caller (`branchIds: []`) sees nothing, which is the
 * fail-closed reading of "holds no branches".
 */
function scopeCoversStoredCoupon(
  storedScope: "all" | string[],
  scope: ActorScope
): boolean {
  if (scope.isBrand) return true;
  if (storedScope === "all") return false;
  if (storedScope.length === 0) return false;
  const held = new Set(scope.branchIds);
  return storedScope.every((branchId) => held.has(branchId));
}

/**
 * A list page plus whether more ACCEPTED rows exist beyond it. The flag rides
 * on the array itself so existing array-shaped callers keep working; a scan
 * that stopped early (page cap, no-progress cursor) also reports `true`
 * rather than presenting a partial list as the complete one.
 */
export type TruncatedList<T> = T[] & { truncated: boolean };

/** Raw documents read per Firestore page while hunting for accepted coupons. */
const COUPON_SCAN_PAGE_SIZE = 200;
/** Accepted coupons returned per list call (the page the caller asked for). */
const COUPON_LIST_LIMIT = 200;
/** Bound on the hunt: 100 pages x 200 = 20k documents scanned per list call. */
const COUPON_MAX_SCAN_PAGES = 100;

/**
 * Pages the whole `coupons` collection until `maxResults` ACCEPTED coupons are
 * collected (or the collection ends), instead of applying the page limit
 * BEFORE the branch/customer filters — which silently hid in-scope coupons
 * whenever 200 out-of-scope documents happened to sort first. The scope and
 * support filters cannot be pushed into the query exactly (a stored scope is
 * `"all"` or an arbitrary branch list, and visibility needs a subset test),
 * so paging is the honest equivalent. `truncated` is set only when an
 * accepted coupon exists beyond the returned page or the scan stopped early.
 *
 * W10-R5-F3: `activeOnly` pushes the one filter that IS exact into the query
 * (`active == true`, a single-field equality served by the automatic index, so
 * no composite index/firestore.indexes.json change). The public
 * `GET /coupons/available` route used to walk up to COUPON_MAX_SCAN_PAGES ×
 * COUPON_SCAN_PAGE_SIZE = 20k documents per anonymous call just to discard the
 * disabled ones in memory. Every coupon writer stamps `active`
 * (createCoupon/issueCouponToCustomer), and a legacy document with the field
 * absent fails the equality and is simply not listed. That is the SAME
 * fail-closed disposition as the in-memory guard below: `normalizeCoupon` reads
 * `active` as `raw.active === true`, so an absent field is inactive for the
 * scan, for `evaluateCoupon` (quote/reserve) and in the staff list (shown,
 * marked inactive) — never a promise the authority cannot honour. A datastore
 * double without `where` keeps the previous full-scan behaviour (the in-memory
 * `active` test still runs), so no caller loses correctness.
 */
async function collectCoupons<T>(
  maxResults: number,
  tryCollect: (coupon: Coupon) => Promise<T | null>,
  options: { activeOnly?: boolean } = {}
): Promise<TruncatedList<T>> {
  const out: T[] = [];
  const seenDocIds = new Set<string>();
  let cursorDoc: any;
  let truncated = false;
  let pages = 0;
  while (pages < COUPON_MAX_SCAN_PAGES) {
    pages += 1;
    let query: any = db.collection(COUPONS);
    if (options.activeOnly && typeof query?.where === "function") {
      query = query.where("active", "==", true);
    }
    if (typeof query?.limit === "function") {
      query = query.limit(COUPON_SCAN_PAGE_SIZE);
    }
    if (cursorDoc && typeof query?.startAfter === "function") {
      query = query.startAfter(cursorDoc);
    }
    const snap = await query.get();
    const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
    if (docs.length === 0) break;
    let sawNewDoc = false;
    for (const doc of docs) {
      const docId = String(doc?.id ?? "");
      if (docId) {
        if (seenDocIds.has(docId)) continue;
        seenDocIds.add(docId);
      }
      sawNewDoc = true;
      const coupon = normalizeCoupon(
        doc.id,
        typeof doc.data === "function" ? doc.data() : doc
      );
      if (!coupon) continue;
      const item = await tryCollect(coupon);
      if (item === null) continue;
      if (out.length >= maxResults) {
        truncated = true;
        break;
      }
      out.push(item);
    }
    if (truncated) break;
    // No progress (e.g. a datastore double without `startAfter` replaying the
    // first page) must terminate, not spin. A full page was replayed, so
    // unread documents may remain — report truncation, never fake completeness.
    if (!sawNewDoc) {
      truncated = docs.length >= COUPON_SCAN_PAGE_SIZE;
      break;
    }
    if (docs.length < COUPON_SCAN_PAGE_SIZE) break;
    if (pages >= COUPON_MAX_SCAN_PAGES) {
      truncated = true;
      break;
    }
    cursorDoc = docs[docs.length - 1];
  }
  return Object.assign(out, { truncated });
}

/**
 * Every coupon with its live usage, CLAMPED to the caller's branch scope.
 *
 * The route used to call this with no caller at all, so a `regional_manager`'s
 * "Coupons" screen listed brand-wide promotions (and other regions' codes) it
 * could neither change nor honour. Filtering here — not in the route — keeps the
 * rule next to the write clamp it mirrors: a hidden row is simply absent from
 * the response (no error, no "forbidden" signal that would confirm the code
 * exists globally).
 *
 * Ordered newest-first by creation.
 */
export async function listCoupons(
  actor: CouponActor
): Promise<TruncatedList<CouponSummary>> {
  const scope = await loadActorScope(actor);
  const nowMs = Date.now();
  const out = await collectCoupons<CouponSummary>(COUPON_LIST_LIMIT, async (coupon) => {
    // Out of scope: skip BEFORE the usage read, so a hidden coupon costs nothing.
    if (!scopeCoversStoredCoupon(coupon.branchScope, scope)) return null;
    let stats = { committed: 0, reserved: 0 };
    try {
      const statsSnap = await couponStatsRef(coupon.code).get();
      stats = statsDoc(statsSnap.exists ? statsSnap.data() : null, nowMs);
    } catch {
      // A counter read failure must not hide the coupon; usage shows 0.
    }
    return toSummary(coupon, stats);
  });
  return out.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
}

export interface CouponUsageRow {
  orderId: string;
  customerId: string;
  branchId: string | null;
  discount: number;
  status: string;
  reservedAtMs: number;
  committedAtMs?: number;
  releasedAtMs?: number;
  releaseReason?: string;
}

/**
 * Redemptions for one coupon, newest first. The "view usage" screen's data,
 * CLAMPED to the caller's branch scope.
 *
 * Two levels of filtering, both mirroring the write clamp:
 *   1. the COUPON itself must be inside the caller's scope — a brand-wide code
 *      (or one covering a branch the caller does not hold) is answered as an
 *      EMPTY result, not a 403, so the read cannot be used to probe which codes
 *      exist globally;
 *   2. the ROWS are filtered by `branchId`, because a coupon scoped to the
 *      caller's branches can still have redemptions stamped with another branch
 *      (legacy documents, or a code whose scope was narrowed after a sale). A
 *      row with no branch on it cannot be proven to belong to the caller, so
 *      non-brand callers do not see it either.
 *
 * Brand callers get the unfiltered list and the coupon's real counters.
 * Non-brand callers get branch-scoped sums over their visible rows instead of
 * the global counters (which would disclose other branches' redemption volume).
 */
export async function listCouponUsage(
  code: string,
  actor: CouponActor,
  limit = 100
): Promise<{
  code: string;
  committed: number;
  reserved: number;
  rows: CouponUsageRow[];
  countersScopedToBranch?: true;
}> {
  const normalized = normalizeCouponCode(code);
  if (!normalized) throw serviceError("COUPON_INVALID", "A valid coupon code is required.", 400);
  const scope = await loadActorScope(actor);

  if (!scope.isBrand) {
    const coupon = await readCoupon(normalized);
    // Hidden, not errored: a coupon outside the caller's branches does not exist
    // for them. Zeros + no rows carry no information about its global usage.
    if (!coupon || !scopeCoversStoredCoupon(coupon.branchScope, scope)) {
      return { code: normalized, committed: 0, reserved: 0, rows: [] };
    }
  }

  const nowMs = Date.now();
  const statsSnap = await couponStatsRef(normalized).get();
  const stats = statsDoc(statsSnap.exists ? statsSnap.data() : null, nowMs);

  const snap = await db
    .collection(COUPON_REDEMPTIONS)
    .where("code", "==", normalized)
    // Order BEFORE the limit: without this the cap truncates an arbitrary
    // document-id page (ids are order-derived, not time-sortable) and the
    // post-fetch sort only reorders that slice. Requires the
    // (code ASC, reservedAtMs DESC) composite in firestore.indexes.json.
    .orderBy("reservedAtMs", "desc")
    .limit(Math.min(500, Math.max(1, limit)))
    .get();
  const docs = Array.isArray(snap?.docs) ? snap.docs : [];
  const rows: CouponUsageRow[] = docs
    .map((doc: any) => {
      const data = typeof doc.data === "function" ? doc.data() : doc;
      return {
        orderId: String(data?.orderId ?? doc.id ?? ""),
        customerId: String(data?.customerId ?? ""),
        branchId: data?.branchId ? String(data.branchId) : null,
        discount: Number(data?.discount) || 0,
        status: String(data?.status ?? ""),
        reservedAtMs: Number(data?.reservedAtMs) || 0,
        committedAtMs: data?.committedAtMs,
        releasedAtMs: data?.releasedAtMs,
        releaseReason: data?.releaseReason,
      } as CouponUsageRow;
    })
    .filter(
      (row: CouponUsageRow) =>
        scope.isBrand ||
        (row.branchId !== null && scope.branchIds.includes(row.branchId))
    )
    .sort((a: CouponUsageRow, b: CouponUsageRow) => b.reservedAtMs - a.reservedAtMs);

  if (!scope.isBrand) {
    // Counter leak fix: never pair branch-filtered rows with the coupon's GLOBAL
    // committed/reserved counters. Report sums over the caller-visible branch
    // rows (covering the same `limit` page as `rows`, never fake zeros) and flag
    // them so a reader knows the counters are branch-scoped, not global totals.
    const committed = rows.filter((row) => row.status === "committed").length;
    const reserved = rows.filter((row) => row.status === "reserved").length;
    return { code: normalized, committed, reserved, rows, countersScopedToBranch: true };
  }
  return { code: normalized, committed: stats.committed, reserved: stats.reserved, rows };
}

/**
 * The coupons a customer may actually use right now, for the offers screen.
 * Only the public-safe fields leave the server — never `totalCap` internals or
 * another customer's id.
 */
export interface AvailableCoupon {
  code: string;
  title: string;
  discountType: string;
  value: number;
  maxDiscount: number | null;
  minOrder: number;
  validToMs: number | null;
}

export async function listAvailableCoupons(params: {
  branchId?: string | null;
  customerId?: string | null;
  nowMs?: number;
}): Promise<TruncatedList<AvailableCoupon>> {
  const nowMs = params.nowMs ?? Date.now();
  return collectCoupons<AvailableCoupon>(COUPON_LIST_LIMIT, async (coupon) => {
    if (!coupon.active) return null;
    if (coupon.validFromMs !== null && nowMs < coupon.validFromMs) return null;
    if (coupon.validToMs !== null && nowMs > coupon.validToMs) return null;
    if (
      coupon.branchScope !== "all" &&
      (!params.branchId || !coupon.branchScope.includes(params.branchId))
    ) {
      return null;
    }
    // A coupon issued to another customer is not "available" to this one.
    if (coupon.customerScope && coupon.customerScope !== String(params.customerId ?? "")) {
      return null;
    }
    try {
      const usage = await readCouponUsage(coupon.code, params.customerId, nowMs);
      if (coupon.totalCap !== null && usage.totalUsed >= coupon.totalCap) return null;
      if (
        coupon.perCustomerLimit !== null &&
        params.customerId &&
        usage.customerUsed >= coupon.perCustomerLimit
      ) {
        return null;
      }
    } catch {
      // Unverifiable usage: hide it rather than promise a discount we cannot
      // honour. The quote route reports the outage explicitly.
      return null;
    }
    return {
      code: coupon.code,
      title: coupon.title,
      discountType: coupon.discountType,
      value: coupon.value,
      maxDiscount: coupon.maxDiscount,
      minOrder: coupon.minOrder,
      validToMs: coupon.validToMs,
    };
  }, { activeOnly: true });
}

export { COUPON_MESSAGES, couponMessage, couponRedemptionId, couponUsageRef, liveUsage };
