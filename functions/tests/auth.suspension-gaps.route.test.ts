import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * SECURITY lane — HTTP-level proof for the three auth/suspension gaps that are
 * only observable through the real route stack:
 *
 *   (1) /settlements/list + /settlements/csv: a suspended branch_owner who
 *       re-authenticates must get 403; an active owner still reads their branch.
 *   (5) /auth/deleteAccount: a stale `auth_time` must NOT erase the account.
 *   (6) /auth/verifyBonusEligibility: the body phone must be ignored, and the
 *       answer must carry no distinguishing `reason`.
 *
 * The app is the REAL Express instance from src/index.ts (real middleware,
 * body parser, validation, rate limiter). Only the datastore + Admin-Auth
 * boundaries and the settlement service are doubled, so the assertions are
 * about this backend's decisions, never about a mock's bookkeeping.
 *
 * The settlement service is faked because it is not the subject: the subject is
 * the middleware/`settlementCaller` gate in front of it. Its `listSettlements`
 * spy also proves the suspended request never reached the service.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const reads: string[] = [];
  const queries: Array<{ collection: string; field: string; value: unknown }> = [];
  const deleted: string[] = [];
  // Phones (already normalized by the service) that have claimed the bonus.
  const bonusClaimedPhones: string[] = [];

  const makeQuery = (collectionName: string, filters: Array<{ field: string; value: unknown }>) => {
    const query: any = {
      where(field: string, _op: string, value: unknown) {
        queries.push({ collection: collectionName, field, value });
        return makeQuery(collectionName, [...filters, { field, value }]);
      },
      orderBy() {
        return query;
      },
      limit() {
        return query;
      },
      async get() {
        if (collectionName === "coin_transactions") {
          const phone = filters.find((f) => f.field === "phone")?.value;
          const claimed = typeof phone === "string" && bonusClaimedPhones.includes(phone);
          return claimed
            ? { empty: false, size: 1, docs: [{ data: () => ({ type: "welcome_bonus" }) }] }
            : { empty: true, size: 0, docs: [] };
        }
        return { empty: true, size: 0, docs: [] };
      },
    };
    return query;
  };

  const makeDoc = (collectionName: string, docId: string) => {
    const path = `${collectionName}/${docId}`;
    return {
      id: docId,
      path,
      async get() {
        reads.push(path);
        return { exists: docs[path] !== undefined, data: () => docs[path] };
      },
      async set(data: any, options?: any) {
        docs[path] = options?.merge && docs[path] ? { ...docs[path], ...data } : { ...data };
      },
      async create(data: any) {
        if (docs[path] !== undefined) {
          const err: any = new Error("6 ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        docs[path] = { ...data };
      },
      async update(data: any) {
        docs[path] = { ...(docs[path] || {}), ...data };
      },
      async delete() {
        delete docs[path];
      },
    };
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => makeDoc(name, id),
      where: (field: string, op: string, value: unknown) => makeQuery(name, []).where(field, op, value),
      async add() {
        return { id: "auto_audit_1" };
      },
      async get() {
        return { empty: true, size: 0, docs: [] };
      },
    }),
    async runTransaction(fn: any) {
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, options?: any) => ref.set(data, options),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
      });
    },
  };

  const verifyIdToken = vi.fn();
  const deleteUser = vi.fn(async (uid: string) => {
    deleted.push(uid);
  });

  return { docs, reads, queries, deleted, bonusClaimedPhones, db, verifyIdToken, deleteUser };
});

const settlementService = vi.hoisted(() => ({
  listSettlements: vi.fn(async () => [] as unknown[]),
  exportSettlementsCsv: vi.fn(async () => ({ filename: "settlements.csv", csv: "a,b", count: 0 })),
  assertBrand: vi.fn(),
}));

vi.mock("../src/modules/settlements/exported", () => settlementService);

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => value,
    arrayRemove: (...values: unknown[]) => values,
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => ({
    verifyIdToken: h.verifyIdToken,
    deleteUser: h.deleteUser,
    getUser: vi.fn(),
    setCustomUserClaims: vi.fn(),
    revokeRefreshTokens: vi.fn(),
  }));
  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({ send: vi.fn() })),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: authFn,
    messaging: vi.fn(() => ({ send: vi.fn() })),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
  };
});

// Project the legacy root-namespace double onto the modular subpaths.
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

import { app } from "../src/index";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const key of Object.keys(h.docs)) delete h.docs[key];
  h.reads.length = 0;
  h.queries.length = 0;
  h.deleted.length = 0;
  h.bonusClaimedPhones.length = 0;
  h.verifyIdToken.mockReset();
  h.deleteUser.mockClear();
  settlementService.listSettlements.mockClear();
  settlementService.exportSettlementsCsv.mockClear();

  // Active branch owner (the positive control) and a suspended one.
  h.docs["users/owner_active"] = { active: true, role: "branch_owner" };
  h.docs["admins/owner_active"] = { role: "branch_owner", branchIds: ["branch_1"] };
  h.docs["users/owner_suspended"] = { active: false, role: "branch_owner" };
  h.docs["admins/owner_suspended"] = { role: "branch_owner", branchIds: ["branch_1"] };
  h.docs["users/brand_suspended"] = { active: false, role: "brand_owner" };
  h.docs["admins/brand_suspended"] = { role: "brand_owner" };
});

function signIn(token: Record<string, unknown>) {
  h.verifyIdToken.mockResolvedValue({ auth_time: Math.floor(Date.now() / 1000), ...token });
}

function post(path: string, body: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-token" },
    body: JSON.stringify(body),
  });
}

describe("(1) settlement reads honour the authoritative suspension", () => {
  it("403s /settlements/list for a suspended branch_owner and never reaches the service", async () => {
    signIn({ uid: "owner_suspended", role: "branch_owner", branchIds: ["branch_1"] });

    const res = await post("/settlements/list", { monthKey: "2026-11" });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "ACCOUNT_SUSPENDED" });
    expect(settlementService.listSettlements).not.toHaveBeenCalled();
  });

  it("403s /settlements/csv for a suspended branch_owner", async () => {
    signIn({ uid: "owner_suspended", role: "branch_owner", branchIds: ["branch_1"] });

    const res = await post("/settlements/csv", { monthKey: "2026-11" });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "ACCOUNT_SUSPENDED" });
    expect(settlementService.exportSettlementsCsv).not.toHaveBeenCalled();
  });

  it("403s /settlements/list for a suspended BRAND owner (brand bypass is not a suspension bypass)", async () => {
    signIn({ uid: "brand_suspended", role: "brand_owner" });

    const res = await post("/settlements/list", { monthKey: "2026-11" });

    expect(res.status).toBe(403);
    expect(settlementService.listSettlements).not.toHaveBeenCalled();
  });

  it("still serves an ACTIVE branch_owner, scoped to their own branch", async () => {
    signIn({ uid: "owner_active", role: "branch_owner", branchIds: ["branch_1"] });

    const res = await post("/settlements/list", { monthKey: "2026-11" });

    expect(res.status).toBe(200);
    expect(settlementService.listSettlements).toHaveBeenCalledTimes(1);
    expect(settlementService.listSettlements.mock.calls[0][0]).toMatchObject({
      caller: { uid: "owner_active", role: "branch_owner", branchIds: ["branch_1"] },
      monthKey: "2026-11",
    });
    expect(await res.json()).toEqual({ monthKey: "2026-11", statements: [] });
  });

  it("still serves an ACTIVE branch_owner CSV", async () => {
    signIn({ uid: "owner_active", role: "branch_owner", branchIds: ["branch_1"] });

    const res = await post("/settlements/csv", { monthKey: "2026-11" });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(settlementService.exportSettlementsCsv).toHaveBeenCalledTimes(1);
  });
});

describe("(5) account deletion requires recent authentication", () => {
  it("401s REAUTH_REQUIRED for a stale auth_time and deletes nothing", async () => {
    h.verifyIdToken.mockResolvedValue({
      uid: "cust_delete",
      auth_time: Math.floor(Date.now() / 1000) - 60 * 60,
    });

    const res = await post("/auth/deleteAccount", { confirm: true });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
    expect(h.deleteUser).not.toHaveBeenCalled();
    expect(h.deleted).toEqual([]);
  });

  it("deletes the caller's own user when auth_time is fresh", async () => {
    h.verifyIdToken.mockResolvedValue({
      uid: "cust_delete",
      auth_time: Math.floor(Date.now() / 1000),
    });

    const res = await post("/auth/deleteAccount", { confirm: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, uid: "cust_delete" });
    expect(h.deleted).toEqual(["cust_delete"]);
  });

  it("keeps the explicit confirm gate", async () => {
    h.verifyIdToken.mockResolvedValue({
      uid: "cust_delete",
      auth_time: Math.floor(Date.now() / 1000),
    });

    const res = await post("/auth/deleteAccount", { confirm: false });

    expect(res.status).toBe(400);
    expect(h.deleted).toEqual([]);
  });
});

describe("(6) bonus eligibility cannot enumerate other numbers", () => {
  it("ignores the body phone: the body number's claimed state does not leak", async () => {
    // The caller's OWN number has never claimed; the body number has.
    h.bonusClaimedPhones.push("+919222222222");
    signIn({ uid: "cust_bonus", phone_number: "+919111111111" });

    const res = await post("/auth/verifyBonusEligibility", {
      phone: "+919222222222",
      uid: "victim_uid",
    });

    expect(res.status).toBe(200);
    const payload = (await res.json()) as Record<string, unknown>;
    // Pre-fix: the body phone was consulted, so this returned
    // {eligible:false, reason:"...this phone number"} — the oracle.
    expect(payload).toEqual({ eligible: true });
    expect(payload).not.toHaveProperty("reason");

    // The number probed was the caller's token phone, never the body phone.
    const phonesQueried = h.queries
      .filter((q) => q.collection === "coin_transactions" && q.field === "phone")
      .map((q) => q.value);
    expect(phonesQueried).toContain("+919111111111");
    expect(phonesQueried).not.toContain("+919222222222");

    // The body uid was ignored; only the caller's own profile was read.
    expect(h.reads).toContain("users/cust_bonus");
    expect(h.reads).not.toContain("users/victim_uid");
  });

  it("returns an undifferentiated {eligible:false} with no reason when the caller's own account claimed it", async () => {
    h.docs["users/cust_bonus"] = { hasClaimedWelcomeBonus: true };
    signIn({ uid: "cust_bonus", phone_number: "+919111111111" });

    const res = await post("/auth/verifyBonusEligibility", { phone: "+919111111111" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ eligible: false });
  });
});
