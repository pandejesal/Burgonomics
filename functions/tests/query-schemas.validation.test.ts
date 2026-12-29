import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * P-51 — Zod query validation for coupon filters/usage and payoutStatus query.
 *
 * Pins both halves of the contract:
 *  1. malformed query shapes are refused with 400 BEFORE reaching the service
 *     (in the handler's own `{ error, code }` 400 envelope);
 *  2. valid requests keep their exact previous derived values (`storeId` /
 *     `branchId` trim + blank-to-null, usage default limit 100, raw code handed
 *     to the service's normalizer) and response shapes are unchanged.
 */

const mocks = vi.hoisted(() => ({
  listAvailableCoupons: vi.fn(async (_input: any) => [] as any[]),
  listCoupons: vi.fn(async (_actor: any) => [] as any[]),
  listCouponUsage: vi.fn(async (code: string, _actor: any, limit?: number) => ({
    code: code.trim().toUpperCase(),
    committed: 0,
    reserved: 0,
    rows: [],
    limitSeen: limit,
  })),
  resolveBranchId: vi.fn(async ({ storeId }: { storeId: string }) =>
    storeId === "store_1" ? "branch_from_store" : null
  ),
}));

vi.mock("../src/modules/coupons/couponService", () => ({
  listAvailableCoupons: mocks.listAvailableCoupons,
  listCoupons: mocks.listCoupons,
  listCouponUsage: mocks.listCouponUsage,
  createCoupon: vi.fn(),
  issueCouponToCustomer: vi.fn(),
  setCouponActive: vi.fn(),
  createCouponSchema: { safeParse: () => ({ success: false }) },
  issueCouponSchema: { safeParse: () => ({ success: false }) },
  setCouponActiveSchema: { safeParse: () => ({ success: false }) },
}));
vi.mock("../src/modules/payments/branchResolver", () => ({
  resolveBranchId: mocks.resolveBranchId,
}));
vi.mock("../src/modules/payments/pricing.engine", () => ({
  calculateOrderPricing: vi.fn(),
}));
vi.mock("../src/modules/coupons/couponAuthority", () => ({
  quoteCoupon: vi.fn(),
  couponMessage: (code: string) => code,
}));

import {
  couponAvailableQuerySchema,
  couponListQuerySchema,
  couponUsageQuerySchema,
  payoutStatusQuerySchema,
} from "../src/core/validation";
import {
  handleCouponUsage,
  handleListAvailableCoupons,
  handleListCoupons,
} from "../src/modules/coupons/couponRoutes";

function fakeResponse() {
  let status = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      status = code;
      return res;
    },
    json: (payload: any) => {
      body = payload;
      return res;
    },
  };
  return { res, read: () => ({ status, body }) };
}

const USER = { uid: "staff_1", role: "brand_owner" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("couponAvailableQuerySchema (GET /coupons/available)", () => {
  it("accepts an empty query and normalizes blank ids to undefined", () => {
    expect(couponAvailableQuerySchema.safeParse({}).success).toBe(true);
    const parsed = couponAvailableQuerySchema.safeParse({ storeId: " store_1 ", branchId: "   " });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.storeId).toBe("store_1");
      expect(parsed.data.branchId).toBeUndefined();
    }
  });

  it("rejects non-string (array) params and overlong ids", () => {
    expect(couponAvailableQuerySchema.safeParse({ storeId: ["a", "b"] }).success).toBe(false);
    expect(couponAvailableQuerySchema.safeParse({ branchId: "b".repeat(129) }).success).toBe(false);
  });
});

describe("handleListAvailableCoupons query validation", () => {
  it("preserves store-first branch resolution and the 200 response shape", async () => {
    const { res, read } = fakeResponse();
    await handleListAvailableCoupons(
      { query: { storeId: "store_1", branchId: "branch_claimed" }, user: { uid: "cust_1" } } as any,
      res
    );
    expect(read().status).toBe(200);
    expect(read().body).toEqual({ coupons: [], truncated: false });
    expect(mocks.listAvailableCoupons).toHaveBeenCalledWith({
      branchId: "branch_from_store",
      customerId: "cust_1",
    });
  });

  it("maps omitted/blank ids to null branchId just like before", async () => {
    const { res, read } = fakeResponse();
    await handleListAvailableCoupons({ query: { branchId: "  " }, user: { uid: "cust_1" } } as any, res);
    expect(read().status).toBe(200);
    expect(mocks.listAvailableCoupons).toHaveBeenCalledWith({
      branchId: null,
      customerId: "cust_1",
    });
  });

  it("answers 400 in the coupon error shape without calling the service on bad query", async () => {
    const { res, read } = fakeResponse();
    await handleListAvailableCoupons(
      { query: { storeId: ["store_1", "store_2"] }, user: { uid: "cust_1" } } as any,
      res
    );
    expect(read().status).toBe(400);
    expect(read().body.code).toBe("COUPON_INVALID");
    expect(typeof read().body.error).toBe("string");
    expect(mocks.listAvailableCoupons).not.toHaveBeenCalled();
  });
});

describe("handleListCoupons query validation", () => {
  it("accepts an absent query object and still lists by actor scope only", async () => {
    const { res, read } = fakeResponse();
    await handleListCoupons({ user: USER } as any, res);
    expect(read().status).toBe(200);
    expect(mocks.listCoupons).toHaveBeenCalledWith({ uid: "staff_1", role: "brand_owner" });
  });

  it("keeps ignoring extra filter keys it never read (no behaviour change)", () => {
    expect(couponListQuerySchema.safeParse({ status: "active", branchId: "b1" }).success).toBe(true);
  });
});

describe("couponUsageQuerySchema + handleCouponUsage limit bounds", () => {
  it("defaults omitted limit to 100 and coerces integer strings within [1, 500]", () => {
    const omitted = couponUsageQuerySchema.safeParse({ code: "SAVE10" });
    expect(omitted.success && omitted.data.limit).toBe(100);
    const coerced = couponUsageQuerySchema.safeParse({ code: "SAVE10", limit: "25" });
    expect(coerced.success && coerced.data.limit).toBe(25);
    for (const ok of ["1", "500"]) {
      expect(couponUsageQuerySchema.safeParse({ code: "SAVE10", limit: ok }).success).toBe(true);
    }
  });

  it("rejects zero, negative, fractional, non-numeric and over-cap limits with 400", async () => {
    for (const limit of ["0", "-1", "501", "2.5", "abc", "", "Infinity"]) {
      expect(couponUsageQuerySchema.safeParse({ code: "SAVE10", limit }).success).toBe(false);
      const { res, read } = fakeResponse();
      await handleCouponUsage({ query: { code: "SAVE10", limit }, user: USER } as any, res);
      expect(read().status).toBe(400);
      expect(read().body).toEqual({
        error: "limit must be an integer between 1 and 500.",
        code: "COUPON_INVALID",
      });
    }
    expect(mocks.listCouponUsage).not.toHaveBeenCalled();
  });

  it("rejects missing/empty/array code with the service's existing 400 body", async () => {
    for (const query of [{}, { code: "" }, { code: ["A"] }]) {
      const { res, read } = fakeResponse();
      await handleCouponUsage({ query, user: USER } as any, res);
      expect(read().status).toBe(400);
      expect(read().body).toEqual({
        error: "A valid coupon code is required.",
        code: "COUPON_INVALID",
      });
    }
    expect(mocks.listCouponUsage).not.toHaveBeenCalled();
  });

  it("hands valid code and coerced limit through unchanged on 200", async () => {
    const { res, read } = fakeResponse();
    await handleCouponUsage(
      { query: { code: "save10", limit: "50" }, user: USER } as any,
      res
    );
    expect(read().status).toBe(200);
    expect(mocks.listCouponUsage).toHaveBeenCalledTimes(1);
    const call = mocks.listCouponUsage.mock.calls[0];
    expect(call[0]).toBe("save10");
    expect(call[2]).toBe(50);
  });
});

describe("payoutStatusQuerySchema (GET /settlements/payoutStatus)", () => {
  it("accepts statementId, payoutId, or branchId+monthKey lookups and an empty object", () => {
    expect(payoutStatusQuerySchema.safeParse({ statementId: "stmt_1" }).success).toBe(true);
    expect(payoutStatusQuerySchema.safeParse({ payoutId: "po_1" }).success).toBe(true);
    expect(
      payoutStatusQuerySchema.safeParse({ branchId: "branch_1", monthKey: "2026-12" }).success
    ).toBe(true);
    expect(payoutStatusQuerySchema.safeParse({}).success).toBe(true);
  });

  it("rejects path-traversing doc ids, bad months and array params", () => {
    expect(payoutStatusQuerySchema.safeParse({ statementId: "a/b" }).success).toBe(false);
    expect(payoutStatusQuerySchema.safeParse({ payoutId: "__bad__" }).success).toBe(false);
    expect(
      payoutStatusQuerySchema.safeParse({ branchId: "branch_1", monthKey: "2026-13" }).success
    ).toBe(false);
    expect(
      payoutStatusQuerySchema.safeParse({ branchId: "branch_1", monthKey: "july" }).success
    ).toBe(false);
    expect(payoutStatusQuerySchema.safeParse({ statementId: ["s1"] }).success).toBe(false);
  });

  it("is wired in the payoutStatus handler with the handler's 400 { code, error } envelope", () => {
    const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    const start = src.indexOf('app.get(\n  "/settlements/payoutStatus"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 1400);
    expect(block).toContain("payoutStatusQuerySchema.safeParse(req.query ?? {})");
    expect(block).toContain("res.status(400).json(");
    expect(block).toContain('code: "PAYOUT_QUERY_INVALID"');
  });
});
