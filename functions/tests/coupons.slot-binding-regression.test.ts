import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: coupon slot identity fences.
 * 1) reserve retry must match customer/gateway/discount, and a commitNow retry
 *    over a reserved hold must really commit counters.
 * 2) settleCouponOnTerminalRefund naming a different intent must not release.
 */
const { store, control } = vi.hoisted(() => ({
  store: new Map<string, any>(),
  control: { failReads: new Set<string>() },
}));
const { NOW } = vi.hoisted(() => ({ NOW: Date.parse("2026-11-20T12:00:00Z") }));
const DELETE = Symbol("field-delete");
function isDeleteSentinel(v: any): boolean {
  return v === DELETE || (v && typeof v === "object" && v.__fieldDelete === true);
}
function deepMerge(target: any, patch: any): any {
  const base = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, value] of Object.entries(patch ?? {})) {
    if (isDeleteSentinel(value)) delete base[k];
    else if (value && typeof value === "object" && !Array.isArray(value) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k]))
      base[k] = deepMerge(base[k], value);
    else base[k] = value;
  }
  return base;
}
vi.mock("../src/core/firebase", () => {
  const fv = { serverTimestamp: () => "SERVER_TS", delete: () => DELETE, increment: (n: number) => n };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id, path,
      get: async () => ({ exists: store.has(path), data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined) }),
      set: async (data: any, opts?: any) => { store.set(path, opts?.merge ? deepMerge(store.get(path), data) : JSON.parse(JSON.stringify(data))); },
      update: async (data: any) => store.set(path, deepMerge(store.get(path), data)),
      create: async (data: any) => { if (store.has(path)) { const e: any = new Error("ALREADY_EXISTS"); e.code = 6; throw e; } store.set(path, JSON.parse(JSON.stringify(data))); },
    };
  };
  const db: any = {
    collection: (col: string) => {
      const q: any = { where: () => q, limit: () => q, doc: (id: string) => docRef(col, id), get: async () => ({ empty: true, docs: [] }) };
      return q;
    },
    runTransaction: async (fn: any) => {
      for (let a = 0; a < 10; a++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge: boolean }> = [];
        const result = await fn({
          get: async (ref: any) => { reads.set(ref.path, JSON.stringify(store.get(ref.path) ?? null)); return { exists: store.has(ref.path), data: () => (store.has(ref.path) ? JSON.parse(JSON.stringify(store.get(ref.path))) : undefined), ref }; },
          set: (ref: any, data: any, opts?: any) => writes.push({ path: ref.path, data, merge: !!opts?.merge }),
          update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
        });
        if ([...reads.entries()].some(([p, v]) => JSON.stringify(store.get(p) ?? null) !== v)) continue;
        for (const w of writes) store.set(w.path, w.merge ? deepMerge(store.get(w.path), w.data) : JSON.parse(JSON.stringify(w.data)));
        return result;
      }
      const e: any = new Error("ABORTED"); e.code = 10; throw e;
    },
  };
  const admin = { firestore: Object.assign(() => db, { FieldValue: fv }) };
  return { db, admin };
});
vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TS", delete: () => DELETE, increment: (n: number) => n };
  const firestoreFn: any = () => ({ collection: () => ({ doc: () => ({}) }) });
  firestoreFn.FieldValue = FieldValue;
  return { default: { firestore: firestoreFn, auth: () => ({}), messaging: () => ({}), initializeApp: () => undefined, apps: [{}], credential: { cert: () => ({}) } }, firestore: firestoreFn, auth: () => ({}), messaging: () => ({}), initializeApp: () => undefined, apps: [{}] };
});
async function __adminModules() { const { moduleMocks } = await import("./helpers/firebaseAdminMock"); return moduleMocks(await import("firebase-admin")); }
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

import { reserveCoupon, settleCouponOnTerminalRefund, readCouponRedemption } from "../src/modules/coupons/couponAuthority";

function seed(over: any = {}) { store.set("coupons/SAVE50", { code: "SAVE50", active: true, discountType: "flat", value: 50, minOrder: 0, branchScope: "all", totalCap: 5, ...over }); }
function base(orderId: string, extra: any = {}) {
  return reserveCoupon({ code: "SAVE50", orderId, customerId: "uid_a", branchId: "branch_1", foodSubtotal: 500, expectedDiscount: 50, nowMs: NOW, ...extra } as any);
}
beforeEach(() => { store.clear(); control.failReads.clear(); });

describe("reserve retry identity fences", () => {
  it("refuses a retry by a different customer for the same order+intent", async () => {
    seed(); await base("ord_1", { paymentIntentId: "ord_1" });
    await expect(base("ord_1", { paymentIntentId: "ord_1", customerId: "uid_b" })).rejects.toMatchObject({ code: "COUPON_ORDER_CONFLICT", statusCode: 409 });
    expect((await readCouponRedemption("ord_1"))?.customerId).toBe("uid_a");
  });
  it("refuses a retry priced with a different discount", async () => {
    seed(); await base("ord_1", { paymentIntentId: "ord_1" });
    await expect(base("ord_1", { paymentIntentId: "ord_1", expectedDiscount: 40 })).rejects.toMatchObject({ code: "COUPON_PRICE_CHANGED", statusCode: 409 });
  });
  it("refuses a retry bound to a different gateway order", async () => {
    seed(); await base("ord_1", { paymentIntentId: "ord_1", gatewayOrderId: "rzp_1" });
    await expect(base("ord_1", { paymentIntentId: "ord_1", gatewayOrderId: "rzp_2" })).rejects.toMatchObject({ code: "COUPON_ORDER_CONFLICT", statusCode: 409 });
  });
  it("commitNow retry over a reserved hold commits counters exactly once", async () => {
    seed(); await base("ord_cash", { paymentIntentId: "ord_cash" });
    const committed: any = await base("ord_cash", { paymentIntentId: "ord_cash", commitNow: true });
    expect(committed.status).toBe("committed");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
    expect(Object.keys(store.get("coupon_stats/SAVE50").reservations ?? {})).toHaveLength(0);
    expect(store.get("coupon_customer_usage/SAVE50__uid_a").committed).toBe(1);
    expect(store.get("coupon_obligations/ord_cash").status).toBe("settled");
    await base("ord_cash", { paymentIntentId: "ord_cash", commitNow: true });
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
  });
  it("commitNow retry at the exact totalCap still commits (own reservation excluded)", async () => {
    seed({ totalCap: 1 });
    await base("ord_cap_ok", { paymentIntentId: "ord_cap_ok" });
    const committed: any = await base("ord_cap_ok", { paymentIntentId: "ord_cap_ok", commitNow: true });
    expect(committed.status).toBe("committed");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
    expect(Object.keys(store.get("coupon_stats/SAVE50").reservations ?? {})).toHaveLength(0);
    expect(store.get("coupon_obligations/ord_cap_ok").status).toBe("settled");
  });
  it("commitNow retry flags a conflict instead of exceeding a lowered totalCap", async () => {
    seed({ totalCap: 2 });
    await base("ord_cap_a", { paymentIntentId: "ord_cap_a" });
    await base("ord_cap_b", { paymentIntentId: "ord_cap_b", customerId: "uid_b" });
    (store.get("coupons/SAVE50") as any).totalCap = 1;
    const outcome: any = await base("ord_cap_a", {
      paymentIntentId: "ord_cap_a",
      commitNow: true,
    });
    expect(outcome.status).toBe("reserved");
    expect(store.get("coupon_stats/SAVE50").committed ?? 0).toBe(0);
    expect(Object.keys(store.get("coupon_stats/SAVE50").reservations ?? {}).sort()).toEqual([
      "ord_cap_a",
      "ord_cap_b",
    ]);
    expect(store.get("coupon_conflicts/ord_cap_a")).toMatchObject({
      reason: "commit_exceeds_total_cap",
      state: "review",
    });
    expect(store.get("coupon_obligations/ord_cap_a").status).toBe("flagged");
  });
  it("commitNow retry flags a conflict instead of exceeding a lowered perCustomerLimit", async () => {
    seed({ totalCap: 10, perCustomerLimit: 2 });
    await base("ord_cust_a", { paymentIntentId: "ord_cust_a" });
    await base("ord_cust_b", { paymentIntentId: "ord_cust_b" });
    (store.get("coupons/SAVE50") as any).perCustomerLimit = 1;
    const outcome: any = await base("ord_cust_a", {
      paymentIntentId: "ord_cust_a",
      commitNow: true,
    });
    expect(outcome.status).toBe("reserved");
    expect(store.get("coupon_stats/SAVE50").committed ?? 0).toBe(0);
    expect(store.get("coupon_customer_usage/SAVE50__uid_a").committed ?? 0).toBe(0);
    expect(store.get("coupon_conflicts/ord_cust_a")).toMatchObject({
      reason: "commit_exceeds_customer_limit",
      state: "review",
    });
    expect(store.get("coupon_obligations/ord_cust_a").status).toBe("flagged");
  });
  it("commitNow retry refuses a deactivated coupon and does not commit its counter", async () => {
    seed();
    await base("ord_inactive", { paymentIntentId: "ord_inactive" });
    (store.get("coupons/SAVE50") as any).active = false;
    await expect(
      base("ord_inactive", { paymentIntentId: "ord_inactive", commitNow: true })
    ).rejects.toMatchObject({ code: "COUPON_INACTIVE", statusCode: 400 });
    expect(store.get("coupon_stats/SAVE50").committed ?? 0).toBe(0);
    expect(Object.keys(store.get("coupon_stats/SAVE50").reservations ?? {})).toEqual(["ord_inactive"]);
    expect(store.get("coupon_obligations/ord_inactive").status).toBe("pending");
  });
});

describe("terminal-refund settlement intent fence", () => {
  it("a wrong intent flags and does not release; the right intent releases", async () => {
    seed(); await base("ord_r", { paymentIntentId: "pi_real" });
    expect(await settleCouponOnTerminalRefund("ord_r", "pi_wrong", NOW + 1)).toBe("flagged");
    expect((await readCouponRedemption("ord_r"))?.status).toBe("reserved");
    expect(store.get("coupon_conflicts/ord_r")).toMatchObject({ reason: "coupon_settlement_intent_mismatch", state: "review" });
    expect(await settleCouponOnTerminalRefund("ord_r", "pi_real", NOW + 2)).toBe("released");
    expect((await readCouponRedemption("ord_r"))?.releaseReason).toBe("capture_refunded_terminal");
  });
});
