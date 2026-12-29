import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Coupon READ scope (2026-12-02) — `GET /coupons/list` and `GET /coupons/usage`
 * were not scope-filtered.
 *
 * The WRITE clamp (`createCoupon`/`issueCouponToCustomer`/`setCouponActive`) has
 * always refused a regional account anything outside its `admins/{uid}.branchIds`.
 * The reads never asked, so the Partner app's "Coupons" screen listed brand-wide
 * promotions (and other regions' codes) a `regional_manager` could neither
 * change nor honour — a regional operator saw a discount they could not deliver.
 *
 * Contract pinned here (the SAME ActorScope rule as the write clamp):
 *   1. brand staff (brand_owner / developer) see EVERY coupon and every row;
 *   2. a regional manager sees a coupon only when it holds EVERY branch that
 *      coupon covers — a brand-wide ("all") coupon is HIDDEN, and so is one that
 *      also reaches a branch it does not hold (that one 403s on a write);
 *   3. a hidden coupon is absent, never an error: `listCoupons` omits it and
 *      `listCouponUsage` answers zeros + no rows, so the read cannot be used to
 *      probe which global codes exist;
 *   4. usage ROWS are filtered by branch as well, because a coupon scoped to the
 *      caller's branches can still carry a redemption stamped with another
 *      branch — or with no branch at all, which is not provable and is hidden;
 *   5. the stored registry role wins over a stale token claim (a demoted
 *      brand_owner claim cannot see brand-wide rows);
 *   6. a registry READ failure fails CLOSED (503), never open.
 */

const { store, failingReads } = vi.hoisted(() => {
  const store = new Map<string, any>();
  // Paths whose read must REJECT: the registry-outage path, which must fail
  // closed rather than fall through to the token claim.
  const failingReads = new Set<string>();
  return { store, failingReads };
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

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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
      get: async () => {
        if (failingReads.has(path)) throw new Error("registry unavailable");
        return {
          exists: store.has(path),
          id,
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
      delete: async () => void store.delete(path),
    };
  };

  const collectionFn = (collection: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    const query: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return query;
      },
      limit: () => query,
      orderBy: () => query,
      get: async () => {
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${collection}/`))
          .filter(([, data]) =>
            filters.every((f) => data != null && data[f.field] === f.value)
          )
          .map(([path, data]) => ({
            id: path.slice(collection.length + 1),
            data: () => JSON.parse(JSON.stringify(data)),
          }));
        return { empty: docs.length === 0, size: docs.length, docs };
      },
      doc: (id: string) => docRef(collection, id),
    };
    return query;
  };

  const db: any = {
    collection: collectionFn,
    runTransaction: async (fn: any) => fn({ get: async (ref: any) => ref.get(), set: () => {} }),
  };
  return { db, auth: { verifyIdToken: vi.fn() }, messaging: {}, admin: {} };
});

import {
  listAvailableCoupons,
  listCouponUsage,
  listCoupons,
  handleCouponUsage,
  handleListAvailableCoupons,
  handleListCoupons,
} from "../src/modules/coupons";

const BRANCH_A = "branch_a";
const BRANCH_B = "branch_b";

const REGIONAL_A = { uid: "reg_a", role: "regional_manager" };
const REGIONAL_AB = { uid: "reg_ab", role: "regional_manager" };
const BRAND = { uid: "brand_uid", role: "brand_owner" };

function couponDoc(code: string, branchScope: "all" | string[]) {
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
    branchScope,
    customerScope: null,
    active: true,
    createdBy: "brand_uid",
    createdAtMs: 1_700_000_000_000,
  };
}

function seedFixtures() {
  store.clear();
  failingReads.clear();

  // Staff registry: the authoritative role + branch scope for every read.
  store.set(`admins/${REGIONAL_A.uid}`, { role: "regional_manager", branchIds: [BRANCH_A] });
  store.set(`admins/${REGIONAL_AB.uid}`, {
    role: "regional_manager",
    branchIds: [BRANCH_A, BRANCH_B],
  });
  store.set(`admins/${BRAND.uid}`, { role: "brand_owner", branchIds: [] });

  store.set("coupons/GLOBAL_ALL", couponDoc("GLOBAL_ALL", "all"));
  store.set("coupons/ONLY_A", couponDoc("ONLY_A", [BRANCH_A]));
  store.set("coupons/ONLY_B", couponDoc("ONLY_B", [BRANCH_B]));
  store.set("coupons/A_AND_B", couponDoc("A_AND_B", [BRANCH_A, BRANCH_B]));

  // Customer-facing storefront linked to branch_a (public link field;
  // the private copy is absent in this harness, which resolveBranchId
  // falls back from exactly like production).
  store.set("stores/store_a", { partnerBranchId: BRANCH_A });

  // Redemptions of ONLY_A: the caller's branch, a foreign branch (drift after a
  // scope change/legacy doc) and a row with no branch at all (unprovable).
  store.set("coupon_redemptions/ord_a1", {
    code: "ONLY_A",
    orderId: "ord_a1",
    customerId: "cust_1",
    branchId: BRANCH_A,
    discount: 50,
    status: "committed",
    reservedAtMs: 1000,
  });
  store.set("coupon_redemptions/ord_b1", {
    code: "ONLY_A",
    orderId: "ord_b1",
    customerId: "cust_2",
    branchId: BRANCH_B,
    discount: 70,
    status: "committed",
    reservedAtMs: 2000,
  });
  store.set("coupon_redemptions/ord_none", {
    code: "ONLY_A",
    orderId: "ord_none",
    customerId: "cust_3",
    branchId: null,
    discount: 30,
    status: "reserved",
    reservedAtMs: 3000,
  });

  // One stats row, so a brand caller sees real counters.
  store.set("coupon_stats/ONLY_A", { committed: 2, reservations: {} });
  store.set("coupon_stats/GLOBAL_ALL", { committed: 9, reservations: {} });
}

beforeEach(seedFixtures);

function codesOf(rows: Array<{ code: string }>): string[] {
  return rows.map((row) => row.code).sort();
}

describe("coupon read scope — GET /coupons/list", () => {
  it("shows a regional manager only the coupons scoped entirely to its branches", async () => {
    const coupons = await listCoupons(REGIONAL_A);
    // GLOBAL_ALL (brand-wide) and ONLY_B (another region) are absent; A_AND_B
    // reaches a branch this account does not hold, so it is absent too — the
    // same row set it would be allowed to change.
    expect(codesOf(coupons)).toEqual(["ONLY_A"]);
  });

  it("shows a regional manager holding both branches their shared coupon, never the global one", async () => {
    const coupons = await listCoupons(REGIONAL_AB);
    expect(codesOf(coupons)).toEqual(["A_AND_B", "ONLY_A", "ONLY_B"]);
  });

  it("shows brand staff every coupon, including the brand-wide one", async () => {
    const coupons = await listCoupons(BRAND);
    expect(codesOf(coupons)).toEqual(["A_AND_B", "GLOBAL_ALL", "ONLY_A", "ONLY_B"]);
  });

  it("keeps live usage on the rows a caller may see", async () => {
    const coupons = await listCoupons(BRAND);
    const onlyA = coupons.find((coupon) => coupon.code === "ONLY_A");
    expect(onlyA).toMatchObject({ committed: 2, reserved: 0, totalUsed: 2 });
  });

  it("treats a stale brand_owner CLAIM as the stored regional role", async () => {
    // Same uid, a forged/stale elevated claim: the registry row decides.
    const coupons = await listCoupons({ uid: REGIONAL_A.uid, role: "brand_owner" });
    expect(codesOf(coupons)).toEqual(["ONLY_A"]);
  });

  it("fails CLOSED (503) when the staff registry is unreadable", async () => {
    failingReads.add(`admins/${REGIONAL_A.uid}`);
    await expect(listCoupons(REGIONAL_A)).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe("coupon read scope — GET /coupons/usage", () => {
  it("hides a brand-wide coupon from a regional manager instead of erroring", async () => {
    const usage = await listCouponUsage("GLOBAL_ALL", REGIONAL_A);
    // Hidden, not thrown: no rows AND no global counters leaked.
    expect(usage).toMatchObject({ code: "GLOBAL_ALL", committed: 0, reserved: 0, rows: [] });
  });

  it("filters usage ROWS to the caller's branches, dropping foreign and unbranchable rows", async () => {
    const usage = await listCouponUsage("ONLY_A", REGIONAL_A);
    expect(usage.rows.map((row) => row.orderId)).toEqual(["ord_a1"]);
    // Counters are branch-scoped sums over the visible rows, NEVER the global
    // committed=2 total (which counts ord_b1 redeemed at BRANCH_B).
    expect(usage).toMatchObject({ committed: 1, reserved: 0 });
  });

  it("shows brand staff every row and the real counters", async () => {
    const usage = await listCouponUsage("ONLY_A", BRAND);
    expect(usage.rows.map((row) => row.orderId).sort()).toEqual(["ord_a1", "ord_b1", "ord_none"]);
    expect(usage).toMatchObject({ committed: 2 });
  });

  it("answers empty (never a 403/404) for a code that does not exist", async () => {
    const usage = await listCouponUsage("NO_SUCH_CODE", REGIONAL_A);
    expect(usage).toMatchObject({ committed: 0, reserved: 0, rows: [] });
  });
});

/** Minimal Express response stand-in: records the status and JSON body. */
function fakeResponse(): { res: any; read: () => { status: number; body: any } } {
  let status = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      status = code;
      return { json: (payload: any) => void (body = payload) };
    },
  };
  return { res, read: () => ({ status, body }) };
}

describe("coupon read routes pass the CALLER to the service", () => {
  it("handleListCoupons scopes by req.user (a regional caller cannot see globals)", async () => {
    const { res, read } = fakeResponse();
    await handleListCoupons({ user: { uid: REGIONAL_A.uid, role: "regional_manager" } } as any, res);
    const { status, body } = read();
    expect(status).toBe(200);
    expect(codesOf(body.coupons)).toEqual(["ONLY_A"]);
  });

  it("handleCouponUsage scopes by req.user (a regional caller gets no global rows)", async () => {
    const { res, read } = fakeResponse();
    await handleCouponUsage(
      {
        user: { uid: REGIONAL_A.uid, role: "regional_manager" },
        query: { code: "GLOBAL_ALL" },
      } as any,
      res
    );
    const { status, body } = read();
    expect(status).toBe(200);
    expect(body).toMatchObject({ committed: 0, reserved: 0, rows: [] });
  });

  it("handleListCoupons refuses an unauthenticated call instead of listing globally", async () => {
    const { res, read } = fakeResponse();
    await handleListCoupons({} as any, res);
    const { status, body } = read();
    expect(status).toBe(401);
    expect(body.coupons).toEqual([]);
  });
});

// GET /coupons/available?storeId= — the customer app addresses its outlet
// as a STORE. The route used to read only `branchId`, so storeId calls
// listed brand-wide coupons only and branch-scoped offers for the very
// outlet on screen silently vanished. storeId now resolves store→branch
// the same way the quote route does.
describe("coupon available route — storeId resolves to branch", () => {
  const availableFor = async (query: Record<string, string>) => {
    const { res, read } = fakeResponse();
    await handleListAvailableCoupons(
      { user: { uid: "cust_1" }, query } as any,
      res
    );
    const { status, body } = read();
    expect(status).toBe(200);
    return (body.coupons as Array<{ code: string }>).map((c) => c.code).sort();
  };

  it("lists the branch-scoped coupon for ?storeId=<linked store>", async () => {
    expect(await availableFor({ storeId: "store_a" })).toEqual([
      "A_AND_B",
      "GLOBAL_ALL",
      "ONLY_A",
    ]);
  });

  it("explicit branchId scopes the same way when no storeId is sent", async () => {
    expect(await availableFor({ branchId: BRANCH_B })).toEqual([
      "A_AND_B",
      "GLOBAL_ALL",
      "ONLY_B",
    ]);
  });

  it("a sent storeId wins over a disagreeing branchId (no wrong-outlet list)", async () => {
    // store_a is linked to branch_a: its branch is authoritative, so the
    // claimed branch_b must not surface branch_b's coupons for this outlet.
    expect(await availableFor({ branchId: BRANCH_B, storeId: "store_a" })).toEqual([
      "A_AND_B",
      "GLOBAL_ALL",
      "ONLY_A",
    ]);
  });

  it("an unlinked store degrades to brand-wide only (never invents a branch)", async () => {
    expect(await availableFor({ storeId: "store_never_linked" })).toEqual(["GLOBAL_ALL"]);
    // Even with a claimed branchId: once a storeId was sent there is no
    // fallback to the client-claimed branch.
    expect(await availableFor({ storeId: "store_never_linked", branchId: BRANCH_B })).toEqual([
      "GLOBAL_ALL",
    ]);
    expect(await availableFor({})).toEqual(["GLOBAL_ALL"]);
  });

  it("pins the service contract the route now feeds (branch-scoped visibility)", async () => {
    const codes = (await listAvailableCoupons({ branchId: BRANCH_A, customerId: "cust_1" }))
      .map((c) => c.code)
      .sort();
    expect(codes).toEqual(["A_AND_B", "GLOBAL_ALL", "ONLY_A"]);
  });
});

// W11-R6-F3: `truncated` rides on the array, and JSON.stringify drops
// non-index array properties. The routes must put it in the body explicitly, or
// a capped scan reads as a complete list on both client surfaces.
describe("coupon list routes state truncation explicitly in the JSON body", () => {
  function seedBulkCoupons(count: number): void {
    for (let i = 0; i < count; i += 1) {
      const code = `BULK_${String(i).padStart(3, "0")}`;
      store.set(`coupons/${code}`, couponDoc(code, "all"));
    }
  }

  it("GET /coupons/available: false for an ordinary page, true when the cap cuts the scan", async () => {
    const ordinary = fakeResponse();
    await handleListAvailableCoupons({ user: { uid: "cust_1" }, query: {} } as any, ordinary.res);
    expect(ordinary.read().body.truncated).toBe(false);

    seedBulkCoupons(201);
    const capped = fakeResponse();
    await handleListAvailableCoupons({ user: { uid: "cust_1" }, query: {} } as any, capped.res);
    const body = capped.read().body;
    expect(body.coupons).toHaveLength(200);
    expect(body.truncated).toBe(true);
  });

  it("GET /coupons/list: false for an ordinary page, true when the cap cuts the scan", async () => {
    const ordinary = fakeResponse();
    await handleListCoupons({ user: { ...BRAND } } as any, ordinary.res);
    expect(ordinary.read().body.truncated).toBe(false);

    seedBulkCoupons(201);
    const capped = fakeResponse();
    await handleListCoupons({ user: { ...BRAND } } as any, capped.res);
    const body = capped.read().body;
    expect(body.coupons).toHaveLength(200);
    expect(body.truncated).toBe(true);
  });
});

describe("loadActorScope fails closed on corrupt or suspended existing registry rows", () => {
  it("does not fall back to a stale brand_owner claim when admins/{uid} exists with no role", async () => {
    store.set("coupons/GLOBAL_ONLY", couponDoc("GLOBAL_ONLY", "all"));
    store.set("admins/roleless_admin", { branchIds: [] });

    const out = fakeResponse();
    await handleListCoupons(
      { user: { uid: "roleless_admin", role: "brand_owner" } } as any,
      out.res
    );
    expect(out.read().status).toBe(200);
    expect([...out.read().body.coupons]).toEqual([]);
    expect(out.read().body.truncated).toBe(false);
  });

  it("denies with 403 when admins/{uid}.active is explicitly false", async () => {
    store.set("coupons/GLOBAL_ONLY", couponDoc("GLOBAL_ONLY", "all"));
    store.set("admins/suspended_admin", { role: "brand_owner", active: false });

    const out = fakeResponse();
    await handleListCoupons(
      { user: { uid: "suspended_admin", role: "brand_owner" } } as any,
      out.res
    );
    expect(out.read().status).toBe(403);
    expect(out.read().body.code).toBe("COUPON_FORBIDDEN");
  });
});
