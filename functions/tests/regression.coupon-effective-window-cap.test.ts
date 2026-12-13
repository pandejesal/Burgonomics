import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression for two coupon validation defects in `couponService`:
 *
 * 1. EFFECTIVE validity window (eligibility): `createCoupon` only compared the
 *    REQUEST's two dates, but an edit sending one end preserves the stored
 *    other end. `validFrom=1900` over a stored `validTo=1800` was therefore
 *    stored — a coupon not-started before 1900 and expired after 1800, i.e.
 *    ineligible at every instant. Same gap on `issueCouponToCustomer`, whose
 *    stored `validFromMs` is always the existing coupon's.
 * 2. Cap dropped on re-issue (caps): `issueCouponToCustomer` reset
 *    `maxDiscount` to null when the re-issue omitted it, uncapping a percent
 *    coupon while every sibling limit (perCustomerLimit/totalCap/minOrder)
 *    was preserved.
 */

const { store } = vi.hoisted(() => {
  const store = new Map<string, any>();
  return { store };
});

vi.mock("../src/core/firebase", () => {
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: store.has(path),
        data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
      }),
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
      delete: async () => void store.delete(path),
    };
  };
  const db: any = {
    collection: (col: string) => {
      const q: any = {
        where: () => q,
        limit: () => q,
        orderBy: () => q,
        doc: (id: string) => docRef(col, id),
        get: async () => {
          const docs = [...store.entries()]
            .filter(([p]) => p.startsWith(`${col}/`))
            .map(([p, d]) => ({ id: p.slice(col.length + 1), data: () => JSON.parse(JSON.stringify(d)) }));
          return { empty: docs.length === 0, docs };
        },
      };
      return q;
    },
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { db, admin: { firestore: () => db } };
});

import {
  createCoupon,
  issueCouponToCustomer,
  type CreateCouponInput,
} from "../src/modules/coupons/couponService";

const BRAND = { uid: "brand_uid", role: "brand_owner" };
const FROM = 1_700_000_000_000;
const TO = 1_800_000_000_000;

function seedCoupon(over: Record<string, any> = {}) {
  store.set("coupons/WINDOW10", {
    code: "WINDOW10",
    title: "Window",
    discountType: "percent",
    value: 10,
    maxDiscount: 150,
    minOrder: 0,
    validFromMs: FROM,
    validToMs: TO,
    perCustomerLimit: 1,
    totalCap: 5,
    branchScope: "all",
    customerScope: "cust_1",
    active: true,
    createdBy: "brand_uid",
    createdAtMs: 1_699_000_000_000,
    ...over,
  });
  store.set("coupon_stats/WINDOW10", { committed: 0, reservations: {} });
}

beforeEach(() => {
  store.clear();
  store.set(`admins/${BRAND.uid}`, { role: "brand_owner", branchIds: [] });
  seedCoupon();
});

describe("effective validity window is validated against the stored counterpart", () => {
  it("rejects a create edit moving only validFromMs past the stored validToMs", async () => {
    const edit: CreateCouponInput = {
      code: "WINDOW10",
      discountType: "percent",
      value: 20,
      validFromMs: TO + 1,
    };
    await expect(createCoupon(edit, BRAND)).rejects.toMatchObject({
      code: "COUPON_INVALID",
      statusCode: 400,
    });
    // Nothing was written: the stored window survives intact.
    expect(store.get("coupons/WINDOW10").validFromMs).toBe(FROM);
    expect(store.get("coupons/WINDOW10").validToMs).toBe(TO);
  });

  it("rejects a create edit moving only validToMs to the stored validFromMs", async () => {
    const edit: CreateCouponInput = {
      code: "WINDOW10",
      discountType: "percent",
      value: 20,
      validToMs: FROM,
    };
    await expect(createCoupon(edit, BRAND)).rejects.toMatchObject({
      code: "COUPON_INVALID",
      statusCode: 400,
    });
    expect(store.get("coupons/WINDOW10").validToMs).toBe(TO);
  });

  it("still applies a valid one-sided edit (validToMs extended alone)", async () => {
    const summary = await createCoupon(
      { code: "WINDOW10", discountType: "percent", value: 20, validToMs: TO + 100_000 },
      BRAND
    );
    expect(summary.validFromMs).toBe(FROM);
    expect(summary.validToMs).toBe(TO + 100_000);
  });

  it("rejects an issue whose validToMs is at/before the stored validFromMs", async () => {
    await expect(
      issueCouponToCustomer(
        {
          code: "WINDOW10",
          customerId: "cust_1",
          discountType: "percent",
          value: 10,
          validToMs: FROM,
        },
        BRAND
      )
    ).rejects.toMatchObject({ code: "COUPON_INVALID", statusCode: 400 });
    expect(store.get("coupons/WINDOW10").validToMs).toBe(TO);
  });
});

describe("re-issue preserves the percent cap", () => {
  it("keeps maxDiscount when a re-issue to the same customer omits it", async () => {
    await issueCouponToCustomer(
      { code: "WINDOW10", customerId: "cust_1", discountType: "percent", value: 10 },
      BRAND
    );
    expect(store.get("coupons/WINDOW10").maxDiscount).toBe(150);
  });

  it("applies an explicitly sent maxDiscount on re-issue", async () => {
    await issueCouponToCustomer(
      {
        code: "WINDOW10",
        customerId: "cust_1",
        discountType: "percent",
        value: 10,
        maxDiscount: 250,
      },
      BRAND
    );
    expect(store.get("coupons/WINDOW10").maxDiscount).toBe(250);
  });
});
