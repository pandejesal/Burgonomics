import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * issueCouponToCustomer must check + write atomically: two concurrent issues
 * of one new code to different customers cannot both succeed (the loser gets
 * 409 and the stored customerScope stays the winner's). A regional issue
 * narrowed by the branch clamp must surface `droppedBranches`.
 */

const { store } = vi.hoisted(() => ({ store: new Map<string, any>() }));

vi.mock("../src/core/firebase", () => {
  const snapshot = (path: string) => ({
    exists: store.has(path),
    id: path.split("/").pop(),
    data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
  });
  const applyWrite = (path: string, data: any, opts?: any) => {
    const existing = store.get(path);
    store.set(
      path,
      opts?.merge && existing && typeof existing === "object"
        ? { ...existing, ...data }
        : { ...data }
    );
  };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => snapshot(path),
      set: async (data: any, opts?: any) => applyWrite(path, data, opts),
    };
  };
  let txQueue: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection: (col: string) => {
      const q: any = { doc: (id: string) => docRef(col, id) };
      return q;
    },
    // Serializing transaction double: writes apply only on callback success,
    // and a second transaction does not start until the first commits/aborts.
    // A delayed tx.get widens the read-check-write race window.
    runTransaction: (fn: any) => {
      const run = txQueue.then(async () => {
        const writes: Array<{ path: string; data: any; opts?: any }> = [];
        const tx = {
          get: async (ref: any) => {
            await new Promise((r) => setTimeout(r, 5));
            return snapshot(ref.path);
          },
          set: (ref: any, data: any, opts?: any) => writes.push({ path: ref.path, data, opts }),
        };
        const result = await fn(tx);
        for (const w of writes) applyWrite(w.path, w.data, w.opts);
        return result;
      });
      txQueue = run.catch(() => undefined);
      return run;
    },
  };
  return { db, admin: { firestore: () => db } };
});

import { issueCouponToCustomer } from "../src/modules/coupons/couponService";

const BRAND = { uid: "brand_uid", role: "brand_owner" };
const REGIONAL = { uid: "reg_uid", role: "regional_manager" };

beforeEach(() => {
  store.clear();
  store.set("admins/brand_uid", { role: "brand_owner", branchIds: [] });
  store.set("admins/reg_uid", { role: "regional_manager", branchIds: ["OWN"] });
});

describe("issueCouponToCustomer transactionality", () => {
  it("concurrent issues of one new code to different customers: exactly one succeeds", async () => {
    const mk = (customerId: string) =>
      issueCouponToCustomer(
        { code: "RACE10", customerId, discountType: "flat", value: 50 },
        BRAND
      );
    const results = await Promise.allSettled([mk("cust_a"), mk("cust_b")]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "COUPON_CODE_IN_USE",
      statusCode: 409,
    });
    const winner = (fulfilled[0] as PromiseFulfilledResult<any>).value.customerId;
    expect(store.get("coupons/RACE10").customerScope).toBe(winner);
    expect([...store.keys()].filter((k) => k.startsWith("coupon_issues/"))).toEqual([
      `coupon_issues/RACE10__${winner}`,
    ]);
  });

  it("re-issue to the owning customer still succeeds inside the transaction", async () => {
    await issueCouponToCustomer(
      { code: "MINE10", customerId: "cust_a", discountType: "flat", value: 50 },
      BRAND
    );
    const again = await issueCouponToCustomer(
      { code: "MINE10", customerId: "cust_a", discountType: "flat", value: 75 },
      BRAND
    );
    expect(again.value).toBe(75);
    expect(store.get("coupons/MINE10").value).toBe(75);
    expect(store.get("coupons/MINE10").customerScope).toBe("cust_a");
  });
});

describe("droppedBranches surfaced on a regional issue", () => {
  it("returns requested branches the caller does not hold and stores only held ones", async () => {
    const result = await issueCouponToCustomer(
      {
        code: "REG10",
        customerId: "cust_a",
        discountType: "flat",
        value: 50,
        branchScope: ["OWN", "OTHER"],
      },
      REGIONAL
    );
    expect(result.droppedBranches).toEqual(["OTHER"]);
    expect(store.get("coupons/REG10").branchScope).toEqual(["OWN"]);
  });

  it("brand issues report no dropped branches", async () => {
    const result = await issueCouponToCustomer(
      {
        code: "GSCOPE10",
        customerId: "cust_a",
        discountType: "flat",
        value: 50,
        branchScope: ["ANY"],
      },
      BRAND
    );
    expect(result.droppedBranches).toEqual([]);
    expect(store.get("coupons/GSCOPE10").branchScope).toEqual(["ANY"]);
  });
});
