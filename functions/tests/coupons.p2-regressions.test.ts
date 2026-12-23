import { beforeEach, describe, expect, it, vi } from "vitest";

const { store, failingReads } = vi.hoisted(() => ({
  store: new Map<string, any>(),
  failingReads: new Set<string>(),
}));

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
        store.set(path, opts?.merge && existing ? { ...existing, ...data } : { ...data });
      },
    };
  };
  const db: any = {
    collection: (col: string) => {
      const q: any = {
        doc: (id: string) => docRef(col, id),
        where: () => q,
        orderBy: () => q,
        limit: () => q,
        startAfter: () => q,
        get: async () => ({
          docs: [...store.entries()]
            .filter(([p]) => p.startsWith(`${col}/`))
            .map(([p, d]) => ({ id: p.slice(col.length + 1), data: () => JSON.parse(JSON.stringify(d)) })),
        }),
      };
      return q;
    },
    runTransaction: async (fn: any) => {
      const writes: Array<{ path: string; data: any; opts?: any }> = [];
      const result = await fn({
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => writes.push({ path: ref.path, data, opts }),
      });
      for (const w of writes) {
        const existing = store.get(w.path);
        store.set(w.path, w.opts?.merge && existing ? { ...existing, ...w.data } : { ...w.data });
      }
      return result;
    },
  };
  const firestore: any = () => db;
  firestore.FieldValue = { serverTimestamp: () => "TS", delete: () => ({ __deleted: true }) };
  return { db, admin: { firestore } };
});

vi.mock("../src/modules/payments/pricing.engine", () => ({
  calculateOrderPricing: async () => ({ foodSubtotal: 500 }),
}));

import { normalizeCoupon } from "../src/modules/coupons/couponAuthority";
import { handleCouponQuote } from "../src/modules/coupons/couponRoutes";
import { issueCouponToCustomer } from "../src/modules/coupons/couponService";

const BRAND = { uid: "brand_uid", role: "brand_owner" };

beforeEach(() => {
  store.clear();
  failingReads.clear();
  store.set("admins/brand_uid", { role: "brand_owner", branchIds: [] });
});

describe("P2 coupon regressions", () => {
  it("canonical *Ms window beats legacy validFrom/expiresAt", () => {
    const c = normalizeCoupon("X10", {
      discountType: "flat", value: 10, active: true,
      validFromMs: 2000, validFrom: "2030-01-01T00:00:00.000Z",
      validToMs: 3000, expiresAt: "2040-01-01T00:00:00.000Z",
    });
    expect(c?.validFromMs).toBe(2000);
    expect(c?.validToMs).toBe(3000);
  });

  it("legacy window still applies when *Ms absent", () => {
    const c = normalizeCoupon("X10", {
      discountType: "flat", value: 10, active: true,
      validFrom: "2030-01-01T00:00:00.000Z", expiresAt: "2040-01-01T00:00:00.000Z",
    });
    expect(c?.validFromMs).toBe(Date.parse("2030-01-01T00:00:00.000Z"));
    expect(c?.validToMs).toBe(Date.parse("2040-01-01T00:00:00.000Z"));
  });

  it("an explicit canonical validToMs null CLEARS the end date instead of resurrecting the legacy one", () => {
    // An admin clears an expiry by writing `validToMs: null`; the `??` fall-through
    // used to read the stale legacy `expiresAt` and keep the coupon expiring,
    // so the end date could never be cleared.
    const c = normalizeCoupon("X10", {
      discountType: "flat", value: 10, active: true,
      validToMs: null, expiresAt: "2040-01-01T00:00:00.000Z",
    });
    expect(c?.validToMs).toBeNull();
  });

  it("reads a legacy snake_case max_discount as the cap (never as uncapped)", () => {
    const c = normalizeCoupon("X10", {
      discountType: "percent", value: 20, active: true, max_discount: 50,
    });
    expect(c?.maxDiscount).toBe(50);
  });

  it("quote returns 503 (not 200) when usage counters are unreadable", async () => {
    store.set("coupons/X10", { code: "X10", discountType: "flat", value: 10, active: true });
    failingReads.add("coupon_stats/X10");
    let status = 0;
    let body: any;
    const res: any = {
      status: (s: number) => { status = s; return res; },
      json: (b: any) => { body = b; return res; },
    };
    await handleCouponQuote(
      { body: { code: "X10", branchId: "b1", items: [{ productId: "p1", quantity: 1 }] }, user: { uid: "u1" } } as any,
      res,
    );
    expect(status).toBe(503);
    expect(body.reason).toBe("COUPON_USAGE_UNAVAILABLE");
    expect(body.valid).toBe(false);
  });

  it("re-issue preserves active:false (kill switch)", async () => {
    store.set("coupons/KILLED10", {
      code: "KILLED10", discountType: "flat", value: 50, active: false,
      customerScope: "cust_a", branchScope: "all",
    });
    await issueCouponToCustomer(
      { code: "KILLED10", customerId: "cust_a", discountType: "flat", value: 75 },
      BRAND,
    );
    expect(store.get("coupons/KILLED10").active).toBe(false);
    expect(store.get("coupons/KILLED10").value).toBe(75);
  });
});
