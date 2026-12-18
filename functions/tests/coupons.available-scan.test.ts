import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * W10-R5-F3 — the PUBLIC offers list must not walk the whole coupon estate.
 *
 * `GET /coupons/available` is callable without a session and used to page the
 * entire `coupons` collection (up to 100 pages x 200 docs = 20k document reads
 * per call) only to discard the disabled rows in memory. The exact filter that
 * CAN be pushed down is `active == true` (single-field equality, served by the
 * automatic index — no composite index in firestore.indexes.json), so the
 * public scan now asks for it while every other in-memory rule (window, branch
 * scope, customer scope, usage counters) stays untouched.
 *
 * The customer-visible contract is asserted here too: a valid client sees the
 * same offers, and nothing inactive/expired/out-of-scope leaks in.
 */

const { store, control } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const control = {
    // Every page query issued by the service, in order.
    queries: [] as Array<{ filters: Array<{ field: string; op: string; value: any }>; limit: number | null }>,
    // Docs actually handed back by the datastore (the reads this change cuts).
    docsServed: 0,
    pageGets: 0,
    // A datastore double with no `where()` (legacy/narrow shim).
    noWhere: false,
  };
  return { store, control };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn();
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
  };
});

async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

vi.mock("../src/core/firebase", () => {
  const docRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: store.has(path),
        id,
        data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
      }),
      set: async () => {},
      update: async () => {},
    };
  };

  const collectionFn = (collection: string) => {
    const filters: Array<{ field: string; op: string; value: any }> = [];
    const state = { limit: null as number | null };
    const query: any = {
      doc: (id: string) => docRef(collection, id),
      get: async () => {
        control.pageGets += 1;
        control.queries.push({ filters: [...filters], limit: state.limit });
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${collection}/`))
          .filter(([, data]) =>
            filters.every((f) =>
              f.op === "==" ? data != null && data[f.field] === f.value : true
            )
          )
          .map(([path, data]) => ({
            id: path.slice(collection.length + 1),
            data: () => JSON.parse(JSON.stringify(data)),
          }));
        control.docsServed += docs.length;
        const page = state.limit === null ? docs : docs.slice(0, state.limit);
        return { empty: page.length === 0, size: page.length, docs: page };
      },
    };
    if (!control.noWhere) {
      query.where = (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return query;
      };
    }
    query.limit = (n: number) => {
      state.limit = n;
      return query;
    };
    query.orderBy = () => query;
    query.startAfter = () => query;
    return query;
  };

  const db: any = {
    collection: collectionFn,
    runTransaction: async (fn: any) => fn({ get: async (ref: any) => ref.get(), set: () => {} }),
  };
  return { db, auth: { verifyIdToken: vi.fn() }, messaging: {}, admin: {} };
});

import { listAvailableCoupons, listCoupons, quoteCoupon } from "../src/modules/coupons";

const BRANCH_A = "branch_a";
const NOW = 1_700_100_000_000;

function couponDoc(code: string, overrides: Record<string, any> = {}) {
  return {
    code,
    title: code,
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
    active: true,
    createdBy: "brand_uid",
    createdAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function seedFixtures() {
  store.clear();
  control.queries.length = 0;
  control.docsServed = 0;
  control.pageGets = 0;
  control.noWhere = false;

  store.set("coupons/ACTIVE_ALL", couponDoc("ACTIVE_ALL"));
  store.set("coupons/ACTIVE_A", couponDoc("ACTIVE_A", { branchScope: [BRANCH_A] }));
  // The rows the public scan must not pay for.
  store.set("coupons/OFF_SWITCHED", couponDoc("OFF_SWITCHED", { active: false }));
  store.set("coupons/OFF_BRANCH_A", couponDoc("OFF_BRANCH_A", { active: false, branchScope: [BRANCH_A] }));
  store.set("coupons/OFF_BRAND", couponDoc("OFF_BRAND", { active: false }));
  store.set(
    "coupons/EXPIRED",
    couponDoc("EXPIRED", { validToMs: NOW - 60_000 })
  );
}

beforeEach(() => {
  seedFixtures();
});

describe("listAvailableCoupons — active-only scan (W10-R5-F3)", () => {
  it("asks the datastore only for ACTIVE coupons", async () => {
    const codes = (await listAvailableCoupons({ branchId: BRANCH_A, customerId: "cust_1", nowMs: NOW }))
      .map((c) => c.code)
      .sort();

    // Behavior for a valid client is unchanged...
    expect(codes).toEqual(["ACTIVE_A", "ACTIVE_ALL"]);
    // ...but the query carries the exact filter instead of reading everything.
    expect(control.queries).toHaveLength(1);
    expect(control.queries[0].filters).toEqual([{ field: "active", op: "==", value: true }]);
    // The disabled rows were never even transferred to the function.
    expect(control.docsServed).toBe(3); // ACTIVE_ALL, ACTIVE_A, EXPIRED
  });

  it("keeps every in-memory rule (branch scope, window) after the push-down", async () => {
    // Branch B sees the brand-wide row only: ACTIVE_A stays scoped to branch A.
    expect(
      (await listAvailableCoupons({ branchId: "branch_b", customerId: "cust_1", nowMs: NOW })).map(
        (c) => c.code
      )
    ).toEqual(["ACTIVE_ALL"]);
    // No branch at all (brand-wide listing): same exact equality still applies.
    expect(
      (await listAvailableCoupons({ branchId: null, customerId: null, nowMs: NOW })).map(
        (c) => c.code
      )
    ).toEqual(["ACTIVE_ALL"]);
    // Every query issued in this process carried the filter.
    expect(control.queries.every((q) => q.filters.some((f) => f.field === "active"))).toBe(true);
    for (const q of control.queries) expect(q.limit).toBe(200);
  });

  it("still hides an inactive coupon the datastore double DOES return", async () => {
    // A shim without `where()` cannot push the filter down; the in-memory
    // `!coupon.active` guard is the backstop and must still refuse the row.
    control.noWhere = true;
    const coupons = await listAvailableCoupons({
      branchId: BRANCH_A,
      customerId: "cust_1",
      nowMs: NOW,
    });
    expect(coupons.map((c) => c.code).sort()).toEqual(["ACTIVE_A", "ACTIVE_ALL"]);
    expect(coupons.map((c) => c.code)).not.toContain("OFF_SWITCHED");
    expect(coupons.map((c) => c.code)).not.toContain("OFF_BRANCH_A");
    // The fallback read the whole fixture exactly as it did before the fix.
    expect(control.docsServed).toBe(6);
  });

  it("reads a legacy document with NO active field as INACTIVE everywhere (fail-closed)", async () => {
    // W11-R5-F2: normalizeCoupon used `raw.active !== false`, so an absent
    // field was ACTIVE to quote/staff while the `active == true` scan skipped
    // it. One document, one disposition now: inactive.
    const legacy = couponDoc("LEGACY_NO_ACTIVE");
    delete (legacy as any).active;
    store.set("coupons/LEGACY_NO_ACTIVE", legacy);

    // 1. Never listed by the public offers scan...
    control.noWhere = true; // ...even without the query push-down (in-memory guard).
    const available = await listAvailableCoupons({
      branchId: BRANCH_A,
      customerId: "cust_1",
      nowMs: NOW,
    });
    expect(available.map((c) => c.code)).not.toContain("LEGACY_NO_ACTIVE");

    // 2. ...and unredeemable: the quote authority refuses it as inactive.
    const quote = await quoteCoupon({
      code: "LEGACY_NO_ACTIVE",
      foodSubtotal: 500,
      branchId: BRANCH_A,
      customerId: "cust_1",
      nowMs: NOW,
    });
    expect(quote.eligible).toBe(false);
    expect(quote.reason).toBe("COUPON_INACTIVE");

    // 3. Staff still SEE the row (it is not hidden from management), marked
    //    inactive so the kill switch can be flipped deliberately.
    const staffRows = await listCoupons({ uid: "brand_uid", role: "brand_owner" });
    const row = staffRows.find((c) => c.code === "LEGACY_NO_ACTIVE");
    expect(row).toBeDefined();
    expect(row?.active).toBe(false);
  });
});
