import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const store = new Map<string, any>();
  const started: string[] = [];
  let gate: { promise: Promise<void>; resolve: () => void } | null = null;
  let blocking = false;
  return {
    store,
    started,
    armGate: () => {
      blocking = true;
      let resolve!: () => void;
      gate = { promise: new Promise<void>((r) => (resolve = r)), resolve };
    },
    releaseGate: () => {
      blocking = false;
      gate?.resolve();
      gate = null;
    },
    isBlocking: () => blocking,
    getGate: () => gate,
    reset: () => {
      store.clear();
      started.length = 0;
      blocking = false;
      gate = null;
    },
  };
});

vi.mock("../src/core/firebase", () => {
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        h.started.push(path);
        const usagePath = col === "coupon_stats" || col === "coupon_customer_usage";
        if (h.isBlocking() && usagePath) await h.getGate()?.promise;
        return {
          exists: h.store.has(path),
          data: () =>
            h.store.has(path) ? JSON.parse(JSON.stringify(h.store.get(path))) : undefined,
        };
      },
    };
  };
  const db: any = { collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }) };
  const fieldValue = { serverTimestamp: () => "MOCK", delete: () => ({}) };
  const firestore: any = () => db;
  firestore.FieldValue = fieldValue;
  return { db, admin: { firestore } };
});

import {
  COUPON_REFUSAL_CODES,
  assertCouponReservationLive,
  isCouponRefusal,
  readCouponUsage,
} from "../src/modules/coupons/couponAuthority";

beforeEach(() => h.reset());

describe("P2 coupon parallel usage reads", () => {
  it("starts stats and customer usage reads before either resolves", async () => {
    h.store.set("coupon_stats/SAVE10", {
      committed: 2,
      reservations: { r1: { expiresAtMs: 2000 } },
    });
    h.store.set("coupon_customer_usage/SAVE10__cust1", {
      committed: 1,
      reservations: { r2: { expiresAtMs: 2000 }, old: { expiresAtMs: 500 } },
    });
    h.armGate();
    const pending = readCouponUsage("SAVE10", "cust1", 1000);
    // Both reads must already be in flight (Promise.all), not serial.
    expect(h.started).toContain("coupon_stats/SAVE10");
    expect(h.started).toContain("coupon_customer_usage/SAVE10__cust1");
    h.releaseGate();
    await expect(pending).resolves.toEqual({ totalUsed: 3, customerUsed: 2 });
  });

  it("handles missing customer without a second read", async () => {
    h.store.set("coupon_stats/SAVE10", { committed: 4, reservations: {} });
    await expect(readCouponUsage("SAVE10", null, 1000)).resolves.toEqual({
      totalUsed: 4,
      customerUsed: 0,
    });
    expect(h.started).toEqual(["coupon_stats/SAVE10"]);
  });
});

describe("P2 slot refusal codes surface as refusals, not 503", () => {
  it("includes both codes and recognises them at 409", () => {
    for (const code of ["COUPON_SLOT_WRONG_INTENT", "COUPON_SLOT_EXPIRED"]) {
      expect(COUPON_REFUSAL_CODES.has(code)).toBe(true);
      expect(isCouponRefusal({ code, statusCode: 409 })).toBe(true);
      expect(isCouponRefusal({ code, statusCode: 500 })).toBe(false);
    }
  });

  it("wrong-intent live check is a recognised refusal", async () => {
    h.store.set("coupon_redemptions/order1", {
      code: "SAVE10",
      orderId: "order1",
      customerId: "cust1",
      status: "reserved",
      paymentIntentId: "intent-A",
      expiresAtMs: 9999,
      discount: 10,
    });
    const err: any = await assertCouponReservationLive("order1", "intent-B", 1000).catch((e) => e);
    expect(err.code).toBe("COUPON_SLOT_WRONG_INTENT");
    expect(isCouponRefusal(err)).toBe(true);
  });

  it("expired slot live check is a recognised refusal", async () => {
    h.store.set("coupon_redemptions/order1", {
      code: "SAVE10",
      orderId: "order1",
      customerId: "cust1",
      status: "reserved",
      paymentIntentId: "intent-A",
      expiresAtMs: 500,
      discount: 10,
    });
    const err: any = await assertCouponReservationLive("order1", "intent-A", 1000).catch((e) => e);
    expect(err.code).toBe("COUPON_SLOT_EXPIRED");
    expect(isCouponRefusal(err)).toBe(true);
  });
});
