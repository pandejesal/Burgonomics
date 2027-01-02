import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Replacement read channels for the two outlet ids. NO emulator: the routes'
 * handlers are exercised with a Firestore double and Express-shaped req/res.
 */

const harness = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const user: { value: any } = { value: undefined };
  const readCounts: Record<string, number> = {};

  function snapshot(collection: string, cursor?: string, limit?: number) {
    let ids = Object.keys(docs)
      .filter((key) => key.startsWith(`${collection}/`))
      .map((key) => key.slice(collection.length + 1))
      .sort();
    if (cursor) ids = ids.filter((id) => id > cursor);
    if (limit !== undefined) ids = ids.slice(0, limit);
    return {
      docs: ids.map((id) => ({ id, data: () => ({ ...docs[`${collection}/${id}`] }) })),
    };
  }

  const mockDb: any = {
    collection: (collection: string) => ({
      doc: (id: string) => ({
        get: async () => {
          readCounts[collection] = (readCounts[collection] || 0) + 1;
          return {
            exists: Object.prototype.hasOwnProperty.call(docs, `${collection}/${id}`),
            data: () => (docs[`${collection}/${id}`] ? { ...docs[`${collection}/${id}`] } : undefined),
          };
        },
      }),
      orderBy: () => ({
        limit: (n: number) => ({
          startAfter: (cursor: string) => ({ get: async () => snapshot(collection, cursor, n) }),
          get: async () => snapshot(collection, undefined, n),
        }),
      }),
      get: async () => snapshot(collection),
    }),
  };
  return { docs, user, mockDb, readCounts };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
  const firestoreFn: any = vi.fn(() => harness.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = { documentId: () => "__name__" };
  return {
    default: {
      firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(), apps: [{ name: "mock" }],
    },
    firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(), apps: [{ name: "mock" }],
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

// Only the auth middleware is stubbed: the branch-scope decision under test is
// the REAL assertBranchAccess/isBrandAdminClaim from core/middleware.
vi.mock("../src/core/middleware", async () => {
  const actual = await vi.importActual<typeof import("../src/core/middleware")>("../src/core/middleware");
  return {
    ...actual,
    requireAuth: (req: any, _res: any, next: any) => {
      if (harness.user.value) req.user = harness.user.value;
      next();
    },
    requireRole: (_roles: string[]) => (req: any, res: any, next: any) => {
      if (!req.user) {
        res.status(401).json({ error: "Unauthorized: Authentication required" });
        return;
      }
      next();
    },
  };
});

import {
  ADMIN_LIST_FIELDS,
  CHECKOUT_CONFIG_PATH,
  CHECKOUT_FEE_FIELDS,
  handleAdminStores,
  handleCheckoutConfig,
  handleMenuScope,
  handleStoreLink,
  MENU_SCOPE_PATH,
  registerOutletLinkRoutes,
  STORE_LINK_PATH,
  ADMIN_STORES_PATH,
} from "../src/modules/stores/outletLinkRoutes";

interface Reply { statusCode: number; body: any }
function reply(): Reply & { status(code: number): Reply; json(body: any): Reply } {
  const result: any = { statusCode: 200, body: undefined };
  result.status = (code: number) => { result.statusCode = code; return result; };
  result.json = (body: any) => { result.body = body; return result; };
  return result;
}
function request(storeId?: string, user?: any): any {
  return { params: storeId === undefined ? {} : { storeId }, user, headers: {}, socket: {} };
}
function staff(caller: any): void { harness.user.value = caller; }

beforeEach(() => {
  for (const key of Object.keys(harness.docs)) delete harness.docs[key];
  for (const key of Object.keys(harness.readCounts)) delete harness.readCounts[key];
  harness.user.value = undefined;
});

describe("anonymous menu scope", () => {
  it("returns only { restId } from the private copy", async () => {
    harness.docs["stores/store_a"] = { name: "A" };
    harness.docs["admin_stores_private/store_a"] = { petpoojaRestId: "PRIVATE_REST" };
    const res = reply();
    await handleMenuScope(request("store_a"), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ restId: "PRIVATE_REST" });
  });

  it("404s for an unlinked or missing store", async () => {
    harness.docs["stores/store_b"] = { name: "Unlinked" };
    const unlinked = reply();
    await handleMenuScope(request("store_b"), unlinked);
    expect(unlinked.statusCode).toBe(404);
    expect(unlinked.body.code).toBe("STORE_NOT_LINKED");
    const missing = reply();
    await handleMenuScope(request("store_absent"), missing);
    expect(missing.statusCode).toBe(404);
  });

  it("400s an invalid document id", async () => {
    const res = reply();
    await handleMenuScope(request("bad/id"), res);
    expect(res.statusCode).toBe(400);
  });
});

describe("anonymous checkout config", () => {
  beforeEach(() => {
    harness.docs["stores/store_c"] = {
      partnerBranchId: "branch_c", petpoojaRestId: "REST_C",
      isOpen: true, pricing: { gstRate: 5, deliveryFeeFlat: 20 },
      deliveryFee: 30, deliveryRadiusKm: 4, etaMinutes: 25, minPrepMinutes: 10,
    };
    harness.docs["admin_stores_private/store_c"] = { partnerBranchId: "branch_c" };
  });

  it("returns { branchId, acceptsOnline, ...fee fields } and never the restId", async () => {
    const res = reply();
    await handleCheckoutConfig(request("store_c"), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      branchId: "branch_c", acceptsOnline: true,
      pricing: { gstRate: 5, deliveryFeeFlat: 20 }, deliveryFee: 30,
      deliveryRadiusKm: 4, etaMinutes: 25, minPrepMinutes: 10,
    });
    expect(res.body).not.toHaveProperty("restId");
    expect(res.body).not.toHaveProperty("petpoojaRestId");
    const allowed = new Set<string>(["branchId", "acceptsOnline", ...CHECKOUT_FEE_FIELDS]);
    for (const key of Object.keys(res.body)) expect(allowed.has(key)).toBe(true);
  });

  it("404s an unlinked store", async () => {
    harness.docs["stores/store_d"] = { name: "No branch" };
    const res = reply();
    await handleCheckoutConfig(request("store_d"), res);
    expect(res.statusCode).toBe(404);
  });

  it("serves branch-authoritative packaging and tax instead of stale storefront display fees", async () => {
    harness.docs["branches/branch_c"] = {
      name: "HL Road",
      packaging: {
        source: "petpooja",
        applicableOn: "NONE",
        charge: 0,
        chargeType: "",
        taxOnPacking: "0",
        pcTaxIds: "",
        understood: true,
      },
      petpoojaTaxes: [
        { id: "543592", rate: 2.5, name: "CGST" },
        { id: "543593", rate: 2.5, name: "SGST" },
      ],
    };
    const res = reply();
    await handleCheckoutConfig(request("store_c"), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.pricing).toMatchObject({
      gstRate: 0.05,
      packingChargePerItem: 0,
      freeDeliveryThreshold: 300,
    });
    expect(res.body).not.toHaveProperty("deliveryFee");
  });

  it("contract: carries storeStatusSource so the source-aware parser can tell a POS marker from a staff close", async () => {
    expect(CHECKOUT_FEE_FIELDS).toContain("storeStatusSource");
    expect(ADMIN_LIST_FIELDS).toContain("storeStatusSource");
    harness.docs["stores/store_src"] = {
      partnerBranchId: "branch_src",
      isOpen: true,
      storeStatusOverride: true,
      storeStatusSource: "petpooja",
    };
    harness.docs["admin_stores_private/store_src"] = { partnerBranchId: "branch_src" };
    const res = reply();
    await handleCheckoutConfig(request("store_src"), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      storeStatusOverride: true,
      storeStatusSource: "petpooja",
      // Source-aware: a POS-sourced marker does not hold the outlet closed.
      acceptsOnline: true,
    });
  });
});

describe("staff store link", () => {
  beforeEach(() => {
    harness.docs["stores/store_e"] = { partnerBranchId: "branch_e" };
    harness.docs["admin_stores_private/store_e"] = {
      partnerBranchId: "branch_e", petpoojaRestId: "PRIVATE_E",
    };
  });

  it("refuses anonymous callers (401)", async () => {
    const res = reply();
    await handleStoreLink(request("store_e"), res);
    expect(res.statusCode).toBe(401);
  });

  it("refuses a branch outside the caller's scope (403)", async () => {
    staff({ uid: "u1", role: "branch_staff", branchIds: ["other_branch"] });
    const res = reply();
    await handleStoreLink(request("store_e", harness.user.value), res);
    expect(res.statusCode).toBe(403);
  });

  it("returns the private link to an in-scope operator", async () => {
    staff({ uid: "u2", role: "branch_owner", branchIds: ["branch_e"] });
    const res = reply();
    await handleStoreLink(request("store_e", harness.user.value), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ storeId: "store_e", branchId: "branch_e", restId: "PRIVATE_E" });
  });
});

describe("staff admin store list", () => {
  beforeEach(() => {
    harness.docs["admin_stores/store_f"] = {
      title: "Own", partnerBranchId: "branch_f", isOpen: true,
      storeStatusOverride: true, storeStatusSource: "manual",
    };
    harness.docs["admin_stores/store_g"] = {
      title: "Other", partnerBranchId: "branch_g", isOpen: true,
    };
    harness.docs["admin_stores_private/store_f"] = {
      partnerBranchId: "branch_f", petpoojaRestId: "PRIVATE_F",
    };
    harness.docs["admin_stores_private/store_g"] = {
      partnerBranchId: "branch_g", petpoojaRestId: "PRIVATE_G",
    };
  });

  it("refuses anonymous callers (401)", async () => {
    const res = reply();
    await handleAdminStores(request(undefined), res);
    expect(res.statusCode).toBe(401);
  });

  it("returns only the caller's branch with private fields", async () => {
    const caller = { uid: "u3", role: "branch_staff", branchIds: ["branch_f"] };
    const res = reply();
    await handleAdminStores(request(undefined, caller), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.stores).toHaveLength(1);
    expect(res.body.stores[0]).toMatchObject({
      id: "store_f", partnerBranchId: "branch_f", petpoojaRestId: "PRIVATE_F", title: "Own",
      storeStatusOverride: true, storeStatusSource: "manual",
    });
  });

  it("lets a brand admin see every branch", async () => {
    const caller = { uid: "u4", role: "brand_owner", isBrandAdmin: true, branchIds: [] };
    const res = reply();
    await handleAdminStores(request(undefined, caller), res);
    expect(res.body.stores).toHaveLength(2);
  });

  it("paginates a 600-store collection with bounded private reads", async () => {
    for (let index = 0; index < 600; index += 1) {
      const id = `store_${String(index).padStart(3, "0")}`;
      harness.docs[`admin_stores/${id}`] = { title: id, partnerBranchId: "branch_p" };
      harness.docs[`admin_stores_private/${id}`] = {
        partnerBranchId: "branch_p", petpoojaRestId: `rest_${index}`,
      };
    }
    const caller = { uid: "u5", role: "branch_staff", branchIds: ["branch_p"] };
    const first = reply();
    await handleAdminStores(
      { ...request(undefined, caller), query: { limit: "100" } },
      first
    );
    expect(first.statusCode).toBe(200);
    expect(first.body.stores).toHaveLength(100);
    expect(first.body.limit).toBe(100);
    expect(first.body.nextCursor).toBe("store_099");
    expect(harness.readCounts["admin_stores_private"]).toBeLessThanOrEqual(100);

    const second = reply();
    await handleAdminStores(
      { ...request(undefined, caller), query: { limit: "100", startAfter: first.body.nextCursor } },
      second
    );
    expect(second.body.stores).toHaveLength(100);
    expect(second.body.stores[0].id).toBe("store_100");
  });
});

describe("registration contract", () => {
  it("mounts a limiter on both public routes and auth on both staff routes", () => {
    const routes: Record<string, any[]> = {};
    const app: any = { get: (route: string, ...chain: any[]) => { routes[route] = chain; } };
    registerOutletLinkRoutes(app);
    expect(Object.keys(routes).sort()).toEqual(
      [MENU_SCOPE_PATH, CHECKOUT_CONFIG_PATH, STORE_LINK_PATH, ADMIN_STORES_PATH].sort()
    );
    expect(routes[MENU_SCOPE_PATH]).toHaveLength(2);
    expect(routes[CHECKOUT_CONFIG_PATH]).toHaveLength(2);
    expect(routes[STORE_LINK_PATH]).toHaveLength(3);
    expect(routes[ADMIN_STORES_PATH]).toHaveLength(3);
  });
});
