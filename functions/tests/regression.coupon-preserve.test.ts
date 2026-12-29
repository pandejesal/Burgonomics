import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: editing a coupon must PRESERVE the stored terms for every field
 * the edit omits — `totalCap`, `perCustomerLimit`, the validity window
 * (`validFromMs`/`validToMs`), `minOrder` and `branchScope`.
 *
 * The edit form does not round-trip every field, so an omitted value used to
 * reset to the create-time default: a capped shared promo became uncapped and
 * never-expiring after one edit, and a branch-limited promo widened to "all"
 * branches. `createCoupon`'s update path is therefore pinned here:
 *   1. an edit that OMITS a field keeps the stored value (summary AND doc);
 *   2. an edit that EXPLICITLY sends a value applies that value;
 *   3. a mixed edit applies the explicit fields and preserves the rest.
 *
 * Explicit `null` semantics are deliberately NOT pinned: the create schema
 * allows `null` ("no limit") for the caps, while the service's `??` fallback
 * treats `null` like an omission. That distinction is a product decision, not
 * this regression, so no test here asserts either reading of it.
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
    // `createCoupon` now writes inside runTransaction (race fix): tx.set must
    // apply the write to the fake store just like ref.set outside a transaction.
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { db, admin: { firestore: () => db } };
});

import { createCoupon, type CreateCouponInput } from "../src/modules/coupons/couponService";

const BRAND = { uid: "brand_uid", role: "brand_owner" };

const CODE = "PRESERVE10";
const STORED_VALID_FROM_MS = 1_700_000_000_000;
const STORED_VALID_TO_MS = 1_800_000_000_000;
const STORED_BRANCH_SCOPE = ["branch_a", "branch_b"];

/** Exactly the shape `createCoupon` writes for a fully-specified coupon. */
function storedCouponDoc(over: Record<string, any> = {}) {
  return {
    code: CODE,
    title: "Preserve me",
    discountType: "percent",
    value: 10,
    maxDiscount: 200,
    minOrder: 499,
    validFromMs: STORED_VALID_FROM_MS,
    validToMs: STORED_VALID_TO_MS,
    perCustomerLimit: 3,
    totalCap: 42,
    branchScope: [...STORED_BRANCH_SCOPE],
    customerScope: null,
    active: true,
    createdBy: "brand_uid",
    createdAtMs: 1_699_000_000_000,
    ...over,
  };
}

function seedStoredCoupon(over: Record<string, any> = {}) {
  store.set(`coupons/${CODE}`, storedCouponDoc(over));
  store.set(`coupon_stats/${CODE}`, { committed: 0, reservations: {} });
}

/** The stored document as last written by `createCoupon`. */
function storedDoc() {
  return store.get(`coupons/${CODE}`);
}

/**
 * A minimal edit: the fields every edit carries (code, discount, value) and
 * NOTHING else — every preserved field is absent unless a test adds it.
 */
function editInput(over: Partial<CreateCouponInput> = {}): CreateCouponInput {
  return {
    code: CODE,
    discountType: "percent",
    value: 20,
    ...over,
  };
}

beforeEach(() => {
  store.clear();
  store.set(`admins/${BRAND.uid}`, { role: "brand_owner", branchIds: [] });
  seedStoredCoupon();
});

describe("regression: an edit that omits a field preserves the stored term", () => {
  it("preserves totalCap, perCustomerLimit, validity, minOrder and branchScope at once", async () => {
    const summary = await createCoupon(editInput(), BRAND);

    // The terms survive in the response...
    expect(summary.totalCap).toBe(42);
    expect(summary.perCustomerLimit).toBe(3);
    expect(summary.validFromMs).toBe(STORED_VALID_FROM_MS);
    expect(summary.validToMs).toBe(STORED_VALID_TO_MS);
    expect(summary.minOrder).toBe(499);
    expect(summary.branchScope).toEqual(STORED_BRANCH_SCOPE);

    // ...and in the stored document, so the NEXT read/enforcement sees them too.
    expect(storedDoc().totalCap).toBe(42);
    expect(storedDoc().perCustomerLimit).toBe(3);
    expect(storedDoc().validFromMs).toBe(STORED_VALID_FROM_MS);
    expect(storedDoc().validToMs).toBe(STORED_VALID_TO_MS);
    expect(storedDoc().minOrder).toBe(499);
    expect(storedDoc().branchScope).toEqual(STORED_BRANCH_SCOPE);

    // The edit itself still landed.
    expect(summary.value).toBe(20);
    expect(storedDoc().value).toBe(20);
  });

  it("preserves totalCap when omitted (not reset to unlimited)", async () => {
    const summary = await createCoupon(editInput({ minOrder: 100 }), BRAND);
    expect(summary.totalCap).toBe(42);
    expect(storedDoc().totalCap).toBe(42);
    // The sibling explicit field applies, proving this was an edit, not a no-op.
    expect(summary.minOrder).toBe(100);
  });

  it("preserves perCustomerLimit when omitted (not reset to unlimited)", async () => {
    await createCoupon(editInput({ title: "Retitled" }), BRAND);
    expect(storedDoc().perCustomerLimit).toBe(3);
    expect(storedDoc().title).toBe("Retitled");
  });

  it("preserves the validity window when both dates are omitted (not unexpired)", async () => {
    const summary = await createCoupon(editInput(), BRAND);
    expect(summary.validFromMs).toBe(STORED_VALID_FROM_MS);
    expect(summary.validToMs).toBe(STORED_VALID_TO_MS);
    expect(storedDoc().validFromMs).toBe(STORED_VALID_FROM_MS);
    expect(storedDoc().validToMs).toBe(STORED_VALID_TO_MS);
  });

  it("preserves minOrder when omitted", async () => {
    await createCoupon(editInput({ value: 15 }), BRAND);
    expect(storedDoc().minOrder).toBe(499);
    expect(storedDoc().value).toBe(15);
  });

  it("preserves branchScope when omitted (a branch-limited promo is not widened to 'all')", async () => {
    const summary = await createCoupon(editInput(), BRAND);
    expect(summary.branchScope).toEqual(STORED_BRANCH_SCOPE);
    expect(storedDoc().branchScope).toEqual(STORED_BRANCH_SCOPE);
  });
});

describe("regression: explicit values on an edit still apply", () => {
  it("applies an explicit totalCap and perCustomerLimit", async () => {
    const summary = await createCoupon(editInput({ totalCap: 7, perCustomerLimit: 2 }), BRAND);
    expect(summary.totalCap).toBe(7);
    expect(summary.perCustomerLimit).toBe(2);
    expect(storedDoc().totalCap).toBe(7);
    expect(storedDoc().perCustomerLimit).toBe(2);
  });

  it("applies an explicit validity window", async () => {
    const validFromMs = 1_750_000_000_000;
    const validToMs = 1_850_000_000_000;
    const summary = await createCoupon(editInput({ validFromMs, validToMs }), BRAND);
    expect(summary.validFromMs).toBe(validFromMs);
    expect(summary.validToMs).toBe(validToMs);
    expect(storedDoc().validFromMs).toBe(validFromMs);
    expect(storedDoc().validToMs).toBe(validToMs);
  });

  it("applies an explicit minOrder, including resetting it to 0", async () => {
    const summary = await createCoupon(editInput({ minOrder: 0 }), BRAND);
    expect(summary.minOrder).toBe(0);
    expect(storedDoc().minOrder).toBe(0);
  });

  it("applies an explicit branchScope list", async () => {
    const summary = await createCoupon(editInput({ branchScope: ["branch_c"] }), BRAND);
    expect(summary.branchScope).toEqual(["branch_c"]);
    expect(storedDoc().branchScope).toEqual(["branch_c"]);
  });

  it("applies an explicit 'all' branchScope", async () => {
    const summary = await createCoupon(editInput({ branchScope: "all" }), BRAND);
    expect(summary.branchScope).toBe("all");
    expect(storedDoc().branchScope).toBe("all");
  });

  it("applies the explicit fields and preserves the omitted siblings in a mixed edit", async () => {
    const summary = await createCoupon(
      editInput({ totalCap: 100, validToMs: 1_900_000_000_000 }),
      BRAND
    );
    // Explicit: applied.
    expect(summary.totalCap).toBe(100);
    expect(summary.validToMs).toBe(1_900_000_000_000);
    // Omitted: preserved.
    expect(summary.perCustomerLimit).toBe(3);
    expect(summary.validFromMs).toBe(STORED_VALID_FROM_MS);
    expect(summary.minOrder).toBe(499);
    expect(summary.branchScope).toEqual(STORED_BRANCH_SCOPE);
  });
});

describe("regression: creating a new coupon is unaffected by the preserve rule", () => {
  it("stores the explicit terms of a brand-new code as given", async () => {
    const summary = await createCoupon(
      {
        code: "BRANDNEW25",
        discountType: "flat",
        value: 25,
        minOrder: 250,
        validFromMs: STORED_VALID_FROM_MS,
        validToMs: STORED_VALID_TO_MS,
        perCustomerLimit: 1,
        totalCap: 10,
        branchScope: ["branch_a"],
      },
      BRAND
    );
    expect(summary).toMatchObject({
      code: "BRANDNEW25",
      totalCap: 10,
      perCustomerLimit: 1,
      minOrder: 250,
      validFromMs: STORED_VALID_FROM_MS,
      validToMs: STORED_VALID_TO_MS,
      branchScope: ["branch_a"],
    });
    expect(store.get("coupons/BRANDNEW25")).toMatchObject({
      totalCap: 10,
      perCustomerLimit: 1,
      minOrder: 250,
      branchScope: ["branch_a"],
    });
  });
});
