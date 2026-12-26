import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * rules-c11-hardening writer pair — ROUTE-level checks. NO emulator, NO network,
 * NO real Firestore: requireAuth is replaced by a stub that only populates
 * req.user.uid, and the transaction is a local double that records writes.
 *
 * What this file proves: the registration helper mounts requireAuth on the
 * fixed path; an unauthenticated request is refused with 403 before the service
 * runs; a wrong-role/wrong-branch caller causes zero writes; and the authorized
 * brand owner actually reaches the service and commits one write.
 */

const STORE = "store_c11_writer";
const BRANCH = "branch_c11_writer";
const OWNER = "owner_uid";

const harness = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writes: Array<{ path: string; data: any }> = [];
  const auditWrites: Array<{ collection: string; data: any }> = [];
  const authState: { uid?: string; email?: string } = { uid: undefined, email: undefined };
  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const refs = new Map<string, any>();

  const docRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const cached = refs.get(path);
    if (cached) return cached;
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
      })),
      set: vi.fn(async () => {
        throw new Error("resolveStoreWrite must write through its transaction");
      }),
    };
    refs.set(path, ref);
    return ref;
  };

  const tx = {
    get: vi.fn(async (ref: any) => ({
      exists: Object.prototype.hasOwnProperty.call(savedDocs, ref.path),
      data: () => clone(savedDocs[ref.path]),
    })),
    set: vi.fn(async (ref: any, data: any) => {
      writes.push({ path: ref.path, data: clone(data) });
    }),
  };

  const mockDb: any = {
    collection: (collection: string) => ({
      doc: (id: string) => docRef(collection, id),
      add: vi.fn(async (data: any) => {
        auditWrites.push({ collection, data: clone(data) });
        return { id: `audit_${auditWrites.length}` };
      }),
    }),
    runTransaction: vi.fn(async (fn: any) => fn(tx)),
  };

  // F06: the route now mounts requireRole. The stub records the roles it was
  // constructed with; the REAL middleware's suspension behaviour is covered by
  // rbac.requireRole.behavior.test.ts and by the service's own in-transaction
  // activation read (stores.resolve-write.test.ts).
  const requireRole = vi.fn((_roles: string[]) => (_req: any, _res: any, next: any) => next());

  return { savedDocs, writes, auditWrites, authState, mockDb, tx, requireRole };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
  const firestoreFn: any = vi.fn(() => harness.mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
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

// The only runtime use the route makes of core/middleware is requireAuth. The
// stub mimics its one relevant effect (populating req.user.uid) without touching
// Firebase Auth, so the route guard and the service's own checks are the subjects.
vi.mock("../src/core/middleware", () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    if (harness.authState.uid) {
      req.user = {
        uid: harness.authState.uid,
        ...(harness.authState.email ? { email: harness.authState.email } : {}),
      };
    }
    next();
  },
  requireRole: harness.requireRole,
}));

import { requireAuth } from "../src/core/middleware";
import {
  registerResolveStoreWriteRoute,
  RESOLVE_STORE_WRITE_PATH,
} from "../src/modules/stores/resolveStoreWriteRoute";

interface RegisteredRoute {
  path: string;
  chain: Array<(req: any, res: any, next: () => void) => unknown>;
}

/** Minimal Express-shaped recorder: captures the path and middleware chain. */
function register(): RegisteredRoute {
  const route: RegisteredRoute = { path: "", chain: [] };
  const app = {
    post: (path: string, ...chain: Array<(req: any, res: any, next: () => void) => unknown>) => {
      route.path = path;
      route.chain = chain;
      return app;
    },
  };
  registerResolveStoreWriteRoute(app as any);
  return route;
}

function seed(): void {
  harness.savedDocs[`admin_stores/${STORE}`] = {
    title: "Surat Adajan",
    branchId: BRANCH,
    partnerBranchId: BRANCH,
    isOpen: false,
    storeStatusOverride: true,
    storeStatusSource: "manual",
    storeStatusUpdatedAt: "PRE_CLOSE_TS",
  };
  harness.savedDocs[`branches/${BRANCH}`] = { active: true, acceptingOrdersStatus: "open" };
  harness.savedDocs[`admins/${OWNER}`] = { role: "brand_owner", branchIds: [BRANCH] };
  harness.savedDocs["admins/wrong_branch_uid"] = { role: "brand_owner", branchIds: ["other"] };
  harness.savedDocs["admins/branch_staff_uid"] = { role: "branch_staff", branchIds: [BRANCH] };
  // F06: authoritative activation profiles for the service's in-transaction read.
  for (const uid of [OWNER, "wrong_branch_uid", "branch_staff_uid"]) {
    harness.savedDocs[`users/${uid}`] = { active: true };
  }
}

const body = {
  storeId: STORE,
  publicDoc: {
    title: "Renamed by owner",
    branchId: BRANCH,
    partnerBranchId: BRANCH,
    isOpen: true,
  },
};

/**
 * The exact projection `toPublicStoreDoc` emits in the Partner app
 * (`adminStoresService.updateStore`), which is the ONLY caller of this route:
 * 34 bounded keys, including the `hours`/`supports`/`pricing` maps and the
 * mirrored lat/lng spellings. It must pass the `.strict()` envelope unchanged.
 */
const realClientPublicDoc = {
  title: "Burgonomics Koramangala",
  branchId: BRANCH,
  name: "Burgonomics Koramangala",
  address: "80 Feet Road",
  city: "Bengaluru",
  area: "Koramangala",
  state: "KA",
  pincode: "560034",
  country: "IN",
  phone: "+919000000000",
  status: "active",
  petpoojaRestId: "PP-1",
  partnerBranchId: BRANCH,
  imageUrl: "https://example.test/store.jpg",
  turnOnAt: "2026-11-01T00:00:00.000Z",
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  lat: 12.9352,
  latitude: 12.9352,
  lng: 77.6245,
  longitude: 77.6245,
  hours: { open: "09:00", close: "23:00" },
  supports: { delivery: true, takeaway: true, dineIn: false },
  pricing: { packagingFee: 15, deliveryFee: 39 },
  isOpen: true,
  isBusy: false,
  isRecentlyOpened: false,
  isActive: true,
  etaMinutes: 30,
  pickupEtaMinutes: 15,
  minPrepMinutes: 10,
  deliveryFee: 39,
  deliveryRadiusKm: 5,
  distanceKm: 2.4,
};

/** Runs the registered chain in order, stopping at the first response. */
async function dispatch(route: RegisteredRoute, requestBody: unknown = body) {
  const req: any = { body: requestBody, headers: {}, user: undefined };
  const res: any = {
    statusCode: 0,
    payload: undefined as any,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: any) {
      res.payload = payload;
      return res;
    },
  };
  for (const middleware of route.chain) {
    await middleware(req, res, () => undefined);
    if (res.payload !== undefined) break;
  }
  // The final handler dispatches the async service with `void`; wait for the
  // response instead of guessing how many microtasks it needs.
  await vi.waitFor(() => expect(res.statusCode).not.toBe(0));
  return { req, res };
}

beforeEach(() => {
  for (const key of Object.keys(harness.savedDocs)) delete harness.savedDocs[key];
  harness.writes.length = 0;
  harness.auditWrites.length = 0;
  harness.authState.uid = undefined;
  harness.authState.email = undefined;
  harness.tx.get.mockClear();
  harness.tx.set.mockClear();
  seed();
});

describe("registerResolveStoreWriteRoute — route-level auth gate", () => {
  it("puts requireAuth + the suspension-aware brand-role guard on the fixed contract path", () => {
    const route = register();
    expect(route.path).toBe(RESOLVE_STORE_WRITE_PATH);
    expect(route.path).toBe("/admin/stores/resolveWrite");
    // requireAuth + requireRole + validateBody + the handler.
    expect(route.chain).toHaveLength(4);
    expect(route.chain[0]).toBe(requireAuth);
    expect(harness.requireRole).toHaveBeenCalledWith(["brand_owner"]);
  });

  it("refuses an unauthenticated caller with 403 and writes nothing", async () => {
    const route = register();
    // No uid is installed on req.user: the route's own guard must refuse
    // before handleResolveStoreWrite can reach the service.
    const { res } = await dispatch(route);
    expect(res.statusCode).toBe(403);
    expect(res.payload?.code).toBe("FORBIDDEN");
    expect(harness.writes).toEqual([]);
  });

  it("writes nothing for a wrong-role or wrong-branch authenticated caller", async () => {
    const route = register();
    for (const uid of ["branch_staff_uid", "wrong_branch_uid"]) {
      harness.authState.uid = uid;
      const { res } = await dispatch(route);
      expect(res.statusCode).toBe(403);
      expect(harness.writes).toEqual([]);
    }
  });

  it("lets the authorized brand owner reach the service and commit one write", async () => {
    const route = register();
    harness.authState.uid = OWNER;
    harness.authState.email = "owner@burgonomics.in";
    const { req, res } = await dispatch(route);
    expect(req.user?.uid).toBe(OWNER);
    expect(res.statusCode).toBe(200);
    expect(res.payload).toMatchObject({
      success: true,
      storeId: STORE,
      branchId: BRANCH,
      closurePreserved: true,
    });
    // The public replacement is still the single WRITE to the public doc; the
    // private outlet copy is staged in the same transaction (additive).
    const publicWrites = harness.writes.filter((w) => w.path === `admin_stores/${STORE}`);
    expect(publicWrites).toHaveLength(1);
    expect(publicWrites[0].data.isOpen).toBe(false);
    expect(harness.writes.map((w) => w.path)).toContain(`admin_stores_private/${STORE}`);
    expect(harness.auditWrites).toHaveLength(1);
    expect(harness.auditWrites[0]).toMatchObject({
      collection: "admin_audit_logs",
      data: {
        actorUid: OWNER,
        actorEmail: "owner@burgonomics.in",
        action: "store_write_resolved",
        targetType: "store",
        targetId: STORE,
        metadata: { branchId: BRANCH, closurePreserved: true },
      },
    });
  });
});

/**
 * The route previously mounted NO body validation: `storeId`/`publicDoc`
 * reached the service raw, and only the service's own scrub stood between a
 * caller and the write. These cases prove the envelope is validated BEFORE the
 * handler while the real Partner projection still passes untouched.
 */
describe("registerResolveStoreWriteRoute — request-body validation", () => {
  it("accepts the real Partner publicDoc projection", async () => {
    const route = register();
    harness.authState.uid = OWNER;
    expect(Object.keys(realClientPublicDoc)).toHaveLength(34);
    const { res } = await dispatch(route, { storeId: STORE, publicDoc: realClientPublicDoc });
    expect(res.statusCode).toBe(200);
    expect(harness.writes.filter((w) => w.path === `admin_stores/${STORE}`)).toHaveLength(1);
    // Both private copies (store + branch) accompany the accepted write.
    expect(harness.writes.map((w) => w.path)).toEqual(
      expect.arrayContaining([`admin_stores_private/${STORE}`, `branch_secrets/${BRANCH}`])
    );
  });

  const oversizedDoc = Object.fromEntries(
    Array.from({ length: 41 }, (_, index) => [`key${index}`, "v"])
  );

  it.each([
    ["a second top-level authority field", { storeId: STORE, publicDoc: {}, branchId: BRANCH }],
    ["a storeId that is not a document id", { storeId: "store/other", publicDoc: {} }],
    ["a missing storeId", { publicDoc: {} }],
    ["a non-object publicDoc", { storeId: STORE, publicDoc: "title" }],
    ["an oversized publicDoc", { storeId: STORE, publicDoc: oversizedDoc }],
  ])("refuses %s with 400 and writes nothing", async (_label, requestBody) => {
    const route = register();
    harness.authState.uid = OWNER;
    const { res } = await dispatch(route, requestBody);
    expect(res.statusCode).toBe(400);
    expect(res.payload?.error).toBe("Invalid request body");
    expect(harness.writes).toEqual([]);
  });
});
