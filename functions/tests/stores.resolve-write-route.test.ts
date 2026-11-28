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
  const authState: { uid?: string } = { uid: undefined };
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
    collection: (collection: string) => ({ doc: (id: string) => docRef(collection, id) }),
    runTransaction: vi.fn(async (fn: any) => fn(tx)),
  };

  return { savedDocs, writes, authState, mockDb, tx };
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

// The only runtime use the route makes of core/middleware is requireAuth. The
// stub mimics its one relevant effect (populating req.user.uid) without touching
// Firebase Auth, so the route guard and the service's own checks are the subjects.
vi.mock("../src/core/middleware", () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    if (harness.authState.uid) req.user = { uid: harness.authState.uid };
    next();
  },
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

/** Runs the registered chain in order, stopping at the first response. */
async function dispatch(route: RegisteredRoute) {
  const req: any = { body, headers: {}, user: undefined };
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
  harness.authState.uid = undefined;
  harness.tx.get.mockClear();
  harness.tx.set.mockClear();
  seed();
});

describe("registerResolveStoreWriteRoute — route-level auth gate", () => {
  it("puts requireAuth on the fixed contract path", () => {
    const route = register();
    expect(route.path).toBe(RESOLVE_STORE_WRITE_PATH);
    expect(route.path).toBe("/admin/stores/resolveWrite");
    expect(route.chain).toHaveLength(2);
    expect(route.chain[0]).toBe(requireAuth);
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
    const { req, res } = await dispatch(route);
    expect(req.user?.uid).toBe(OWNER);
    expect(res.statusCode).toBe(200);
    expect(res.payload).toMatchObject({
      success: true,
      storeId: STORE,
      branchId: BRANCH,
      closurePreserved: true,
    });
    expect(harness.writes).toHaveLength(1);
    expect(harness.writes[0].path).toBe(`admin_stores/${STORE}`);
    expect(harness.writes[0].data.isOpen).toBe(false);
  });
});
