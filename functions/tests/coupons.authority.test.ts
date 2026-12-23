import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The coupon authority's ELIGIBILITY and DISCOUNT rules, and the proof that the
 * pricing engine uses them.
 *
 * Audit 2026-11-20 §1.6: the customer app previewed discounts from
 * `petpooja_offers` (a collection nothing writes) while the charging server read
 * `coupons`. These tests pin the single authority: every rule below is decided
 * by `evaluateCoupon`, and `calculateOrderPricing` charges exactly what it says.
 */

const { store, failingReads } = vi.hoisted(() => {
  const store = new Map<string, any>();
  // Paths whose `get()` must REJECT, so the outage paths (a registry read that
  // fails rather than a row that is missing) can be exercised.
  const failingReads = new Set<string>();
  return { store, failingReads };
});

vi.mock("../src/core/firebase", () => {
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (failingReads.has(path)) throw new Error("unavailable");
        return {
          exists: store.has(path),
          data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
        };
      },
      set: async (data: any, opts?: any) => {
        const existing = store.get(path);
        store.set(
          path,
          opts?.merge && existing && typeof existing === "object"
            ? { ...existing, ...data }
            : { ...data }
        );
      },
      update: async (data: any) => store.set(path, { ...(store.get(path) ?? {}), ...data }),
      create: async (data: any) => store.set(path, { ...data }),
    };
  };
  const db: any = {
    collection: (col: string) => {
      const q: any = {
        where: () => q,
        limit: () => q,
        doc: (id: string) => docRef(col, id),
        get: async () => {
          const docs = [...store.entries()]
            .filter(([p]) => p.startsWith(`${col}/`))
            .map(([p, d]) => ({
              id: p.slice(col.length + 1),
              data: () => JSON.parse(JSON.stringify(d)),
            }));
          return { empty: docs.length === 0, docs };
        },
      };
      return q;
    },
    runTransaction: async (fn: any) => {
      const writes: Array<() => void> = [];
      const result = await fn({
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          writes.push(() => {
            const existing = store.get(ref.path);
            store.set(
              ref.path,
              opts?.merge && existing && typeof existing === "object"
                ? { ...existing, ...data }
                : { ...data }
            );
          });
        },
        update: (ref: any, data: any) =>
          writes.push(() => store.set(ref.path, { ...(store.get(ref.path) ?? {}), ...data })),
      });
      writes.forEach((w) => w());
      return result;
    },
  };
  // `createCoupon`/`setCouponActive` stamp `FieldValue.serverTimestamp()`, so
  // the fake admin namespace has to answer it — a coupon write must be able to
  // run to completion in these tests, not die in the mock.
  const fieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    delete: () => ({ __deleted: true }),
  };
  const firestore: any = () => db;
  firestore.FieldValue = fieldValue;
  return { db, admin: { firestore } };
});

import {
  COUPON_REFUSAL_CODES,
  evaluateCoupon,
  isCouponRefusal,
  normalizeCoupon,
  normalizeCouponCode,
  quoteCoupon,
  type Coupon,
} from "../src/modules/coupons/couponAuthority";
import {
  createCoupon,
  createCouponSchema,
  issueCouponSchema,
  setCouponActive,
  setCouponActiveSchema,
  type CreateCouponInput,
} from "../src/modules/coupons/couponService";
import {
  handleCreateCoupon,
  handleIssueCoupon,
  handleSetCouponActive,
} from "../src/modules/coupons/couponRoutes";
import { calculateOrderPricing } from "../src/modules/payments/pricing.engine";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const BRANCH = "branch_ahmedabad";

function coupon(overrides: Partial<Coupon> = {}): Coupon {
  return {
    code: "SAVE10",
    active: true,
    discountType: "percent",
    value: 10,
    maxDiscount: null,
    minOrder: 0,
    validFromMs: null,
    validToMs: null,
    perCustomerLimit: null,
    totalCap: null,
    branchScope: "all",
    customerScope: null,
    title: "Save 10%",
    createdBy: "staff_1",
    createdAtMs: NOW - 1000,
    ...overrides,
  };
}

function seedCoupon(code: string, doc: Record<string, any>) {
  store.set(`coupons/${code}`, doc);
}

function seedCatalog() {
  store.set("products/burger", { price: 200, inStock: true });
  store.set("products/fries", { price: 100, inStock: true });
  store.set("branches/" + BRANCH, { packagingFee: 15, monthlyFee: 2500 });
}

beforeEach(() => {
  store.clear();
  // Isolation: a test that injects a read outage must not leak it into the next
  // test's registry, whatever order vitest runs them in.
  failingReads.clear();
  seedCatalog();
});

describe("evaluateCoupon — the one formula", () => {
  it("applies a percentage discount", () => {
    const result = evaluateCoupon(coupon(), { foodSubtotal: 500, branchId: BRANCH, nowMs: NOW });
    expect(result.eligible).toBe(true);
    expect(result.discount).toBe(50);
  });

  it("computes a percentage discount to the PAISE, not a whole rupee", () => {
    // ₹194 × 10% = ₹19.40. The old rupee-rounded form gave ₹19.00 and kept
    // 40 paise the customer was promised.
    expect(
      evaluateCoupon(coupon(), { foodSubtotal: 194, branchId: BRANCH, nowMs: NOW }).discount
    ).toBe(19.4);
    expect(
      evaluateCoupon(coupon(), { foodSubtotal: 199.5, branchId: BRANCH, nowMs: NOW }).discount
    ).toBe(19.95);
  });

  it("keeps a fractional flat value and a fractional maxDiscount ceiling", () => {
    const flat = evaluateCoupon(coupon({ discountType: "flat", value: 10.5 }), {
      foodSubtotal: 100,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(flat.discount).toBe(10.5);

    // A ₹99.50 ceiling used to be floored to ₹99 before it was applied.
    const capped = evaluateCoupon(coupon({ maxDiscount: 99.5 }), {
      foodSubtotal: 1995,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(capped.discount).toBe(99.5);
  });

  it("honours maxDiscount on a percentage coupon", () => {
    const result = evaluateCoupon(coupon({ maxDiscount: 40 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.discount).toBe(40);
  });

  it("applies a flat discount but never more than the bill", () => {
    const result = evaluateCoupon(
      coupon({ discountType: "flat", value: 150 }),
      { foodSubtotal: 100, branchId: BRANCH, nowMs: NOW }
    );
    expect(result.discount).toBe(100);
  });

  it("refuses an expired coupon", () => {
    const result = evaluateCoupon(coupon({ validToMs: NOW - 1 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toBe("COUPON_EXPIRED");
    expect(result.discount).toBe(0);
  });

  it("refuses a coupon that has not started", () => {
    const result = evaluateCoupon(coupon({ validFromMs: NOW + 60_000 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_NOT_STARTED");
  });

  it("treats the validity window as inclusive at both ends", () => {
    const atEnd = evaluateCoupon(coupon({ validToMs: NOW }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(atEnd.eligible).toBe(true);
  });

  it("refuses an inactive coupon", () => {
    const result = evaluateCoupon(coupon({ active: false }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_INACTIVE");
  });

  it("refuses below the minimum order and names the shortfall", () => {
    const result = evaluateCoupon(coupon({ minOrder: 400 }), {
      foodSubtotal: 300,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.reason).toBe("MIN_ORDER_NOT_MET");
    expect(result.message).toContain("100");
  });

  it("refuses a coupon scoped to other branches", () => {
    const result = evaluateCoupon(coupon({ branchScope: ["branch_surat"] }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_BRANCH_MISMATCH");
  });

  it("allows a coupon scoped to this branch", () => {
    const result = evaluateCoupon(coupon({ branchScope: [BRANCH] }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.eligible).toBe(true);
  });

  it("refuses a coupon issued to a different customer", () => {
    const result = evaluateCoupon(coupon({ customerScope: "uid_a" }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      customerId: "uid_b",
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_CUSTOMER_MISMATCH");
  });

  it("refuses once the per-customer limit is reached", () => {
    const result = evaluateCoupon(coupon({ perCustomerLimit: 1 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      customerId: "uid_a",
      customerUsed: 1,
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_PER_CUSTOMER_LIMIT");
  });

  it("refuses a per-customer-limited coupon to a guest, who has no identity", () => {
    const result = evaluateCoupon(coupon({ perCustomerLimit: 1 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      customerId: null,
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_SIGN_IN_REQUIRED");
  });

  it("refuses once the total cap is reached", () => {
    const result = evaluateCoupon(coupon({ totalCap: 5 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      totalUsed: 5,
      nowMs: NOW,
    });
    expect(result.reason).toBe("COUPON_EXHAUSTED");
  });

  it("clamps a corrupt >100% coupon instead of negating the bill", () => {
    const result = evaluateCoupon(coupon({ value: 150 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.discount).toBe(500);
  });

  it("never returns a negative discount for a corrupt document", () => {
    const result = evaluateCoupon(coupon({ value: -20 }), {
      foodSubtotal: 500,
      branchId: BRANCH,
      nowMs: NOW,
    });
    expect(result.discount).toBe(0);
  });
});

describe("normalizeCoupon — legacy documents keep working", () => {
  it("reads the pre-2026-11-20 shape", () => {
    const normalized = normalizeCoupon("welcome50", {
      discount: 50,
      type: "flat",
      active: true,
      expiresAt: new Date(NOW + 1000).toISOString(),
      min_order: 199,
      branchId: BRANCH,
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.code).toBe("WELCOME50");
    expect(normalized!.discountType).toBe("flat");
    expect(normalized!.value).toBe(50);
    expect(normalized!.minOrder).toBe(199);
    expect(normalized!.branchScope).toEqual([BRANCH]);
  });

  it("returns null for a document with no usable value", () => {
    expect(normalizeCoupon("BROKEN", { active: true, title: "no value" })).toBeNull();
    expect(normalizeCoupon("ZERO", { value: 0, type: "percent" })).toBeNull();
  });
});

describe("calculateOrderPricing uses the authority", () => {
  const items = [
    { id: "burger", productId: "burger", name: "Burger", price: 200, quantity: 2 },
  ];

  it("charges the authority's discount, not the client's number", async () => {
    seedCoupon("SAVE10", {
      code: "SAVE10",
      active: true,
      discountType: "percent",
      value: 10,
      minOrder: 0,
      branchScope: "all",
    });
    const pricing = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "save10",
    });
    expect(pricing.foodSubtotal).toBe(400);
    expect(pricing.discount).toBe(40);
    // Exclusive: net food 360 (pre-GST) + 18.00 food GST + packaging + 0.75.
    expect(pricing.foodGst).toBe(18);
    expect(pricing.packagingGst).toBe(0.75);
    expect(pricing.grandTotal).toBe(360 + 18 + pricing.packagingFee + 0.75);
  });

  it("applies NO discount for an expired coupon", async () => {
    seedCoupon("OLD", {
      code: "OLD",
      active: true,
      discountType: "flat",
      value: 100,
      // Absolute past instant: pricing uses the real clock, not the test clock.
      validToMs: 1000,
    });
    const pricing = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "OLD",
    });
    expect(pricing.discount).toBe(0);
  });

  it("applies NO discount when the branch is out of scope", async () => {
    seedCoupon("SURATONLY", {
      code: "SURATONLY",
      active: true,
      discountType: "flat",
      value: 100,
      branchScope: ["branch_surat"],
    });
    const pricing = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "SURATONLY",
    });
    expect(pricing.discount).toBe(0);
  });

  it("applies NO discount below the minimum order", async () => {
    seedCoupon("BIG", {
      code: "BIG",
      active: true,
      discountType: "flat",
      value: 100,
      minOrder: 1000,
    });
    const pricing = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "BIG",
    });
    expect(pricing.discount).toBe(0);
  });

  it("applies NO discount when the coupon is inactive", async () => {
    seedCoupon("OFF", {
      code: "OFF",
      active: false,
      discountType: "flat",
      value: 100,
    });
    const pricing = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "OFF",
    });
    expect(pricing.discount).toBe(0);
  });

  it("refuses the checkout at 503 when the coupon registry read fails — never full price", async () => {
    // A coupon read that THROWS is an outage, not "no such coupon". Charging the
    // undiscounted bill would silently break the customer's acceptance of a
    // promo, so the engine must refuse with a retryable 503 instead.
    seedCoupon("SAVE10", {
      code: "SAVE10",
      active: true,
      discountType: "percent",
      value: 10,
      minOrder: 0,
      branchScope: "all",
    });

    // Control: the identical request against a HEALTHY registry prices and
    // applies the 10% (400 → 40). This is what makes the refusal below
    // attributable to the outage rather than to the coupon or the items.
    const healthy = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "SAVE10",
    });
    expect(healthy.discount).toBe(40);

    failingReads.add("coupons/SAVE10");
    const err: any = await calculateOrderPricing({
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      couponCode: "SAVE10",
    }).then(
      () => null,
      (e) => e
    );

    // Fail-closed contract (pricing.engine.ts, coupon read catch):
    //  - it REJECTS (there is no priced result at all — no full-price fallback),
    //  - with the retryable 503 the checkout route maps to a client retry,
    //  - carrying the engine's own message, not the raw registry error.
    expect(err).not.toBeNull();
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(/Coupon verification unavailable/);
    expect(err.message).not.toBe("unavailable");
  });
});

describe("quoteCoupon — the customer app's only preview", () => {
  it("reports the server discount and the items total after it", async () => {
    seedCoupon("SAVE10", {
      code: "SAVE10",
      active: true,
      discountType: "percent",
      value: 10,
      minOrder: 0,
    });
    const quote = await quoteCoupon({
      code: "save10",
      foodSubtotal: 400,
      branchId: BRANCH,
      customerId: "uid_a",
      nowMs: NOW,
    });
    expect(quote.eligible).toBe(true);
    expect(quote.discount).toBe(40);
    expect(quote.totalAfterDiscount).toBe(360);
    expect(quote.message).toBeTruthy();
  });

  it("reports the per-customer limit from the usage counter", async () => {
    seedCoupon("ONCE", {
      code: "ONCE",
      active: true,
      discountType: "flat",
      value: 50,
      perCustomerLimit: 1,
    });
    store.set("coupon_customer_usage/ONCE__uid_a", {
      code: "ONCE",
      committed: 1,
      reservations: {},
    });
    const quote = await quoteCoupon({
      code: "ONCE",
      foodSubtotal: 400,
      customerId: "uid_a",
      nowMs: NOW,
    });
    expect(quote.eligible).toBe(false);
    expect(quote.reason).toBe("COUPON_PER_CUSTOMER_LIMIT");
  });

  it("reports an unknown code as invalid, never as free", async () => {
    const quote = await quoteCoupon({ code: "NOPE", foodSubtotal: 400, nowMs: NOW });
    expect(quote.eligible).toBe(false);
    expect(quote.reason).toBe("COUPON_INVALID");
    expect(quote.discount).toBe(0);
    expect(quote.totalAfterDiscount).toBe(400);
  });
});

describe("isCouponRefusal - a refusal is never reported as an outage", () => {
  // Review finding 2 (offers-coupons-20261120): `createPaymentOrder` guarded
  // refusals with `err.code.startsWith("COUPON_")`, so `MIN_ORDER_NOT_MET` fell
  // through and the customer was told "payment service is temporarily
  // unavailable" instead of "add ₹99 more". These pin the explicit set.

  const refuse = (code: string, statusCode = 400) => {
    const err: any = new Error(code);
    err.code = code;
    err.statusCode = statusCode;
    return err;
  };

  it("recognises every reason the customer can act on", () => {
    for (const code of [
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
      "COUPON_ORDER_CONFLICT",
      "COUPON_PRICE_CHANGED",
    ]) {
      expect(COUPON_REFUSAL_CODES.has(code)).toBe(true);
      expect(isCouponRefusal(refuse(code, code === "COUPON_ORDER_CONFLICT" ? 409 : 400))).toBe(
        true
      );
    }
  });

  it("treats a below-minimum basket as the customer's to fix", () => {
    // The regression: no `COUPON_` prefix, so the old prefix check missed it.
    expect(isCouponRefusal(refuse("MIN_ORDER_NOT_MET"))).toBe(true);
  });

  it("does NOT treat a datastore failure as a coupon refusal", () => {
    const crash = new Error("transaction aborted");
    expect(isCouponRefusal(crash)).toBe(false);
    const notFound: any = new Error("unavailable");
    notFound.code = "UNAVAILABLE";
    notFound.statusCode = 503;
    expect(isCouponRefusal(notFound)).toBe(false);
  });

  it("does NOT pass through a coupon code with a server-error status", () => {
    // A refusal must be 400/409; anything else is ours to fix and should be
    // reported as an outage, not blamed on the customer's coupon.
    expect(isCouponRefusal(refuse("COUPON_EXPIRED", 500))).toBe(false);
    expect(isCouponRefusal(refuse("COUPON_EXPIRED", 503))).toBe(false);
  });
});

describe("coupon code normalization rejects over-length codes instead of truncating", () => {
  it("returns empty for a 65+ character code and keeps the 64-char boundary", () => {
    const base = "S".repeat(64);
    expect(normalizeCouponCode(base)).toBe(base);
    expect(normalizeCouponCode(`${base}X`)).toBe("");
    expect(normalizeCouponCode(` ${base.toLowerCase()} `)).toBe(base);
    expect(normalizeCouponCode(`${"A".repeat(63)}/B`)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// SEC (2026-12-02) - coupon WRITES are clamped to the caller's branches
// ---------------------------------------------------------------------------
/**
 * `createCoupon` accepted an `actor` and never read its role or branch scope.
 * `COUPON_ADMIN_ROLES` includes `regional_manager`, so a regional account could:
 *   - default `branchScope` to "all" and mint a brand-wide coupon,
 *   - send an existing code and MERGE-OVERWRITE it (retitle/rediscount a global
 *     coupon), because "same code = update".
 * `/coupons/issue` re-used `existing?.branchScope ?? "all"` (same mint-a-global
 * hole) and `/coupons/active` had no scope check at all.
 *
 * Rules pinned here: the scope comes from `admins/{uid}.branchIds`, the stored
 * role outranks the token claim, a regional account can only write a coupon it
 * can see at its own till, and only brand staff may write (or overwrite, or
 * flip) a brand-wide coupon.
 */
describe("coupon management — a regional account cannot mint or hijack a global coupon", () => {
  const OWN_BRANCH = "branch_ahmedabad";
  const OTHER_BRANCH = "branch_surat";
  const REGIONAL = { uid: "uid_regional", role: "regional_manager" };
  const OWNER = { uid: "uid_owner", role: "brand_owner" };

  function seedRegistry() {
    store.set(`admins/${REGIONAL.uid}`, {
      role: "regional_manager",
      branchIds: [OWN_BRANCH],
    });
    store.set(`admins/${OWNER.uid}`, { role: "brand_owner", branchIds: [] });
  }

  function couponInput(over: Partial<CreateCouponInput> = {}): CreateCouponInput {
    return {
      code: "REGIONAL10",
      title: "Regional 10%",
      discountType: "percent",
      value: 10,
      ...over,
    };
  }

  /** The minimum `Response` surface the three handlers touch. */
  function fakeRes() {
    const captured: { status?: number; body?: any } = {};
    const res: any = {
      status(code: number) {
        captured.status = code;
        return res;
      },
      json(body: any) {
        captured.body = body;
        return res;
      },
    };
    return { res, captured };
  }

  function request(body: any, user: { uid: string; role: string }) {
    return { body, user } as any;
  }

  beforeEach(() => {
    store.clear();
    failingReads.clear();
    seedRegistry();
  });

  it("POST /coupons/create with branchScope 'all' is 403 and writes nothing", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "GLOBAL95", branchScope: "all" }), REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    expect(captured.body.code).toBe("COUPON_FORBIDDEN");
    expect(captured.body.error).toBe("Regional staff may only create branch-scoped coupons.");
    expect(store.has("coupons/GLOBAL95")).toBe(false);
  });

  it("an OMITTED scope is refused too — 'all' is never the regional default", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(request(couponInput({ code: "DEFAULTED" }), REGIONAL), res);
    expect(captured.status).toBe(403);
    expect(captured.body.code).toBe("COUPON_FORBIDDEN");
    expect(store.has("coupons/DEFAULTED")).toBe(false);
  });

  it("an empty branch list is refused rather than widened to 'all'", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "EMPTYSCOPE", branchScope: [] }), REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    expect(store.has("coupons/EMPTYSCOPE")).toBe(false);
  });

  it("requesting only a branch the caller does not hold is refused", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "FOREIGN", branchScope: [OTHER_BRANCH] }), REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    expect(store.has("coupons/FOREIGN")).toBe(false);
  });

  it("overwriting an existing code is refused and the coupon is untouched", async () => {
    seedCoupon("REGIONAL10", {
      code: "REGIONAL10",
      active: true,
      discountType: "flat",
      value: 25,
      title: "Original",
      branchScope: [OWN_BRANCH],
    });
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(
        couponInput({
          code: "REGIONAL10",
          title: "Hijacked",
          discountType: "flat",
          value: 900,
          branchScope: [OWN_BRANCH],
        }),
        REGIONAL
      ),
      res
    );
    expect([403, 409]).toContain(captured.status);
    expect(captured.body.code).toBe("COUPON_CODE_TAKEN");
    const stored = store.get("coupons/REGIONAL10");
    expect(stored.value).toBe(25);
    expect(stored.title).toBe("Original");
  });

  it("a stale brand_owner CLAIM cannot outrank the registry row", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "STALE95", branchScope: "all" }), {
        uid: REGIONAL.uid,
        role: "brand_owner",
      }),
      res
    );
    expect(captured.status).toBe(403);
    expect(store.has("coupons/STALE95")).toBe(false);
  });

  it("a registry READ ERROR is a 503, never a promotion to brand", async () => {
    // Finding 2 (Muse review 2026-12-02): the catch fell through to the token
    // claim, so while `admins/{uid}` was unreadable a demoted account with a
    // stale `brand_owner` claim was treated as brand and could mint "all".
    failingReads.add(`admins/${REGIONAL.uid}`);
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "OUTAGEALL", branchScope: "all" }), {
        uid: REGIONAL.uid,
        role: "brand_owner",
      }),
      res
    );
    expect(captured.status).toBe(503);
    expect(captured.body.code).toBe("COUPON_UNAVAILABLE");
    expect(captured.body.error).toBe("Staff registry unavailable — try again.");
    expect(store.has("coupons/OUTAGEALL")).toBe(false);

    // Same through the service, so a future route cannot lose the guarantee.
    await expect(
      createCoupon(couponInput({ code: "OUTAGEALL2", branchScope: "all" }), {
        uid: REGIONAL.uid,
        role: "brand_owner",
      })
    ).rejects.toMatchObject({ code: "COUPON_UNAVAILABLE", statusCode: 503 });
    expect(store.has("coupons/OUTAGEALL2")).toBe(false);
  });

  it("a MISSING row still falls back to the claim (availability, unchanged)", async () => {
    // Finding 2 explicitly keeps this path: only the read ERROR fails closed.
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "NOROWBRAND", branchScope: "all" }), {
        uid: "uid_owner_without_row",
        role: "brand_owner",
      }),
      res
    );
    expect(captured.status).toBe(200);
    expect(store.get("coupons/NOROWBRAND").branchScope).toBe("all");
  });

  it("a caller with no registry row holds no branches", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "NOROW", branchScope: [OWN_BRANCH] }), {
        uid: "uid_unknown",
        role: "regional_manager",
      }),
      res
    );
    expect(captured.status).toBe(403);
    expect(store.has("coupons/NOROW")).toBe(false);
  });

  it("a regional account may create a coupon for its own branch", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "REGIONAL10", branchScope: [OWN_BRANCH] }), REGIONAL),
      res
    );
    expect(captured.status).toBe(200);
    expect(captured.body.coupon.branchScope).toEqual([OWN_BRANCH]);
    expect(store.get("coupons/REGIONAL10").branchScope).toEqual([OWN_BRANCH]);
    expect(store.get("coupons/REGIONAL10").createdBy).toBe(REGIONAL.uid);
  });

  it("a foreign branch in the request is dropped, never widened — and is reported", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(
        couponInput({ code: "MIXEDSCOPE", branchScope: [OWN_BRANCH, OTHER_BRANCH] }),
        REGIONAL
      ),
      res
    );
    expect(captured.status).toBe(200);
    // The clamp echoes what it dropped, so a partial success cannot be mistaken
    // for a full one (Muse review 2026-12-02, finding 3).
    expect(captured.body.droppedBranches).toEqual([OTHER_BRANCH]);
    expect(captured.body.coupon.droppedBranches).toEqual([OTHER_BRANCH]);
    expect(captured.body.coupon.branchScope).toEqual([OWN_BRANCH]);
    expect(store.get("coupons/MIXEDSCOPE").branchScope).toEqual([OWN_BRANCH]);
  });

  it("a brand create reports no drops — nothing was clamped", async () => {
    const { res, captured } = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "BRANDDROP", branchScope: [OWN_BRANCH, OTHER_BRANCH] }), OWNER),
      res
    );
    expect(captured.status).toBe(200);
    expect(captured.body.droppedBranches).toEqual([]);
    expect(store.get("coupons/BRANDDROP").branchScope).toEqual([OWN_BRANCH, OTHER_BRANCH]);
  });

  it("a brand owner may still create AND update a brand-wide coupon", async () => {
    const created = fakeRes();
    await handleCreateCoupon(
      request(couponInput({ code: "BRAND95", branchScope: "all" }), OWNER),
      created.res
    );
    expect(created.captured.status).toBe(200);
    expect(created.captured.body.coupon.branchScope).toBe("all");

    // The brand update path is deliberately unchanged: same code, same owner.
    const updated = fakeRes();
    await handleCreateCoupon(
      request(
        couponInput({ code: "BRAND95", title: "Brand 15%", value: 15, branchScope: "all" }),
        OWNER
      ),
      updated.res
    );
    expect(updated.captured.status).toBe(200);
    expect(store.get("coupons/BRAND95").value).toBe(15);
    expect(store.get("coupons/BRAND95").title).toBe("Brand 15%");
  });

  it("POST /coupons/issue cannot mint a brand-wide code for a regional account", async () => {
    const { res, captured } = fakeRes();
    await handleIssueCoupon(
      request({ code: "REGIONALGIFT", customerId: "cust_1", discountType: "flat", value: 50 }, REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    expect(captured.body.code).toBe("COUPON_FORBIDDEN");
    expect(store.has("coupons/REGIONALGIFT")).toBe(false);
    expect(store.has("coupon_issues/REGIONALGIFT__cust_1")).toBe(false);
  });

  it("issuing against an existing GLOBAL coupon is refused for a regional account", async () => {
    seedCoupon("GLOBAL50", {
      code: "GLOBAL50",
      active: true,
      discountType: "flat",
      value: 50,
      title: "Brand 50",
      branchScope: "all",
    });
    const { res, captured } = fakeRes();
    await handleIssueCoupon(
      request({ code: "GLOBAL50", customerId: "cust_1", discountType: "flat", value: 50 }, REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    // Nothing was stamped onto the global coupon, and no issue row was written.
    expect(store.get("coupons/GLOBAL50").customerScope ?? null).toBeNull();
    expect(store.has("coupon_issues/GLOBAL50__cust_1")).toBe(false);
  });

  it("issuing against a MIXED-scope coupon is refused and never narrows it", async () => {
    // Finding 1 (Muse review 2026-12-02): the clamp used to intersect the
    // stored scope with `[OWN]` and merge-write it back, silently stripping
    // `OTHER` for every customer at that branch. 403 + untouched storage now.
    seedCoupon("GLOBALMIX", {
      code: "GLOBALMIX",
      active: true,
      discountType: "flat",
      value: 50,
      title: "Mixed scope",
      branchScope: [OWN_BRANCH, OTHER_BRANCH],
    });
    const { res, captured } = fakeRes();
    await handleIssueCoupon(
      request({ code: "GLOBALMIX", customerId: "cust_1", discountType: "flat", value: 50 }, REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    expect(captured.body.code).toBe("COUPON_FORBIDDEN");
    expect(captured.body.error).toBe("Regional staff may only issue branch-scoped coupons.");
    expect(store.get("coupons/GLOBALMIX").branchScope).toEqual([OWN_BRANCH, OTHER_BRANCH]);
    expect(store.get("coupons/GLOBALMIX").customerScope ?? null).toBeNull();
    expect(store.has("coupon_issues/GLOBALMIX__cust_1")).toBe(false);
  });

  it("a regional account may issue a coupon scoped to its own branch", async () => {
    const { res, captured } = fakeRes();
    await handleIssueCoupon(
      request(
        {
          code: "BRANCHGIFT",
          customerId: "cust_1",
          discountType: "flat",
          value: 50,
          branchScope: [OWN_BRANCH],
        },
        REGIONAL
      ),
      res
    );
    expect(captured.status).toBe(200);
    expect(store.get("coupons/BRANCHGIFT").branchScope).toEqual([OWN_BRANCH]);
    expect(store.get("coupons/BRANCHGIFT").customerScope).toBe("cust_1");
    expect(store.get("coupon_issues/BRANCHGIFT__cust_1").issuedBy).toBe(REGIONAL.uid);
  });

  it("a brand owner may still issue a brand-wide coupon", async () => {
    const { res, captured } = fakeRes();
    await handleIssueCoupon(
      request({ code: "OWNERGIFT", customerId: "cust_1", discountType: "flat", value: 50 }, OWNER),
      res
    );
    expect(captured.status).toBe(200);
    expect(store.get("coupons/OWNERGIFT").branchScope).toBe("all");
  });

  it("POST /coupons/active cannot disable a brand-wide coupon for a regional account", async () => {
    seedCoupon("GLOBAL50", {
      code: "GLOBAL50",
      active: true,
      discountType: "flat",
      value: 50,
      branchScope: "all",
    });
    const { res, captured } = fakeRes();
    await handleSetCouponActive(
      request({ code: "GLOBAL50", active: false }, REGIONAL),
      res
    );
    expect(captured.status).toBe(403);
    expect(captured.body.code).toBe("COUPON_FORBIDDEN");
    expect(store.get("coupons/GLOBAL50").active).toBe(true);
  });

  it("a regional account may flip a coupon inside its own branch", async () => {
    seedCoupon("BRANCHONLY", {
      code: "BRANCHONLY",
      active: true,
      discountType: "flat",
      value: 25,
      branchScope: [OWN_BRANCH],
    });
    const { res, captured } = fakeRes();
    await handleSetCouponActive(request({ code: "BRANCHONLY", active: false }, REGIONAL), res);
    expect(captured.status).toBe(200);
    expect(store.get("coupons/BRANCHONLY").active).toBe(false);
  });

  it("a regional account cannot flip a MIXED-scope coupon it only partly holds", async () => {
    // The kill switch is a shared flag: holding one branch of `[OWN, OTHER]`
    // must not let a regional account disable the coupon for OTHER too.
    seedCoupon("GLOBALMIX", {
      code: "GLOBALMIX",
      active: true,
      discountType: "flat",
      value: 50,
      title: "Mixed scope",
      branchScope: [OWN_BRANCH, OTHER_BRANCH],
    });
    const { res, captured } = fakeRes();
    await handleSetCouponActive(request({ code: "GLOBALMIX", active: false }, REGIONAL), res);
    expect(captured.status).toBe(403);
    expect(captured.body.code).toBe("COUPON_FORBIDDEN");
    expect(store.get("coupons/GLOBALMIX").active).toBe(true);
    expect(store.get("coupons/GLOBALMIX").branchScope).toEqual([OWN_BRANCH, OTHER_BRANCH]);
  });

  it("a brand owner may still flip a mixed-scope coupon", async () => {
    seedCoupon("GLOBALMIX", {
      code: "GLOBALMIX",
      active: true,
      discountType: "flat",
      value: 50,
      branchScope: [OWN_BRANCH, OTHER_BRANCH],
    });
    const { res, captured } = fakeRes();
    await handleSetCouponActive(request({ code: "GLOBALMIX", active: false }, OWNER), res);
    expect(captured.status).toBe(200);
    expect(store.get("coupons/GLOBALMIX").active).toBe(false);
  });

  it("a brand owner may still flip a global coupon", async () => {
    seedCoupon("GLOBAL50", {
      code: "GLOBAL50",
      active: true,
      discountType: "flat",
      value: 50,
      branchScope: "all",
    });
    const { res, captured } = fakeRes();
    await handleSetCouponActive(request({ code: "GLOBAL50", active: false }, OWNER), res);
    expect(captured.status).toBe(200);
    expect(store.get("coupons/GLOBAL50").active).toBe(false);
  });

  it("the clamp lives in the SERVICE — a route forwarding no role cannot widen", async () => {
    // The role is re-read from `admins/{uid}`: a mis-wired (or future) route
    // that forgets to forward the claim still cannot mint a global coupon.
    await expect(
      createCoupon(couponInput({ code: "SERVICEGLOBAL", branchScope: "all" }), {
        uid: REGIONAL.uid,
        role: "",
      })
    ).rejects.toMatchObject({ code: "COUPON_FORBIDDEN", statusCode: 403 });
    expect(store.has("coupons/SERVICEGLOBAL")).toBe(false);
  });

  it("the kill switch is clamped in the service too, not only at the route", async () => {
    seedCoupon("GLOBAL50", {
      code: "GLOBAL50",
      active: true,
      discountType: "flat",
      value: 50,
      branchScope: "all",
    });
    await expect(
      setCouponActive({ code: "GLOBAL50", active: false }, { uid: REGIONAL.uid })
    ).rejects.toMatchObject({ code: "COUPON_FORBIDDEN", statusCode: 403 });
    expect(store.get("coupons/GLOBAL50").active).toBe(true);
  });

  it("route schemas normalize spaced coupon codes and reject path-unsafe ones", () => {
    const base = { discountType: "percent" as const, value: 10 };
    const parsed = createCouponSchema.safeParse({ ...base, code: "save 10" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.code).toBe("SAVE10");
    // Legacy single-segment punctuation stays addressable; path traversal/reserved ids do not.
    expect(createCouponSchema.safeParse({ ...base, code: "SAVE.10" }).success).toBe(true);
    for (const bad of ["SAVE/10", "..", "__X__", ""]) {
      expect(createCouponSchema.safeParse({ ...base, code: bad }).success, bad).toBe(false);
    }
    const active = setCouponActiveSchema.safeParse({ code: "save 10", active: false });
    expect(active.success && active.data.code).toBe("SAVE10");
    const issued = issueCouponSchema.safeParse({
      ...base,
      code: "save 10",
      customerId: "cust_a",
    });
    expect(issued.success && issued.data.code).toBe("SAVE10");
  });

  it("keeps the existing value caps and date validation for every role", async () => {
    const percent = fakeRes();
    await handleCreateCoupon(
      request(
        couponInput({ code: "OVER100", discountType: "percent", value: 150, branchScope: [OWN_BRANCH] }),
        REGIONAL
      ),
      percent.res
    );
    expect(percent.captured.status).toBe(400);

    const flatCap = fakeRes();
    await handleCreateCoupon(
      request(
        couponInput({ code: "TOOBIG", discountType: "flat", value: 100001, branchScope: [OWN_BRANCH] }),
        REGIONAL
      ),
      flatCap.res
    );
    expect(flatCap.captured.status).toBe(400);

    const dates = fakeRes();
    await handleCreateCoupon(
      request(
        couponInput({
          code: "BADDATES",
          branchScope: [OWN_BRANCH],
          validFromMs: NOW,
          validToMs: NOW - 1,
        }),
        REGIONAL
      ),
      dates.res
    );
    expect(dates.captured.status).toBe(400);
    expect(store.has("coupons/OVER100")).toBe(false);
    expect(store.has("coupons/TOOBIG")).toBe(false);
    expect(store.has("coupons/BADDATES")).toBe(false);
  });
});
