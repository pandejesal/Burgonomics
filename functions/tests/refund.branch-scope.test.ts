import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The till operator can see (and then close) their OWN counter-UPI return.
 *
 * `refunds/*` is brand-only in firestore.rules, so the partner console's direct
 * listener can never deliver that row to branch staff. The server list route is
 * the only sanctioned read: every row's branch is re-proved against its linked
 * ORDER with the same guard money writes use, and no gateway id is returned.
 */
const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
    };
  };

  const tsMillis = (value: any): number => {
    if (typeof value === "number") return value;
    if (typeof value === "string") return Date.parse(value) || 0;
    if (value && typeof value === "object") {
      if (typeof value.seconds === "number") {
        return value.seconds * 1000 + (typeof value.nanoseconds === "number" ? value.nanoseconds / 1e6 : 0);
      }
      if (typeof value.toMillis === "function") return value.toMillis();
    }
    return 0;
  };

  const query = (col: string): any => {
    const state: { filters: Array<[string, string, any]>; orderField?: string; orderDir?: string; limitN?: number; startAfterId?: string } = { filters: [] };
    const q: any = {
      where: (field: string, op: string, value: any) => { state.filters.push([field, op, value]); return q; },
      orderBy: (field: string, dir?: string) => { state.orderField = field; state.orderDir = dir || "asc"; return q; },
      limit: (n: number) => { state.limitN = n; return q; },
      startAfter: (...args: any[]) => { state.startAfterId = args.map((a) => (a && typeof a === "object" ? a.id : a)).filter(Boolean)[0]; return q; },
      get: async () => {
        let docs = Object.keys(savedDocs)
          .filter((path) => path.startsWith(`${col}/`))
          .map((path) => {
            const id = path.slice(col.length + 1);
            return { id, data: () => savedDocs[path], ref: docRef(col, id) };
          });
        for (const [field, op, value] of state.filters) {
          docs = docs.filter((d: any) => {
            const v = savedDocs[`${col}/${d.id}`]?.[field];
            if (op === "==") return v === value;
            if (op === "in") return Array.isArray(value) && value.includes(v);
            return true;
          });
        }
        if (state.orderField) {
          const field = state.orderField;
          // Firestore excludes docs missing the ordered field.
          docs = docs.filter((d: any) => savedDocs[`${col}/${d.id}`]?.[field] !== undefined);
          const sign = state.orderDir === "desc" ? -1 : 1;
          docs.sort((a: any, b: any) => {
            const diff = tsMillis(savedDocs[`${col}/${a.id}`]?.[field]) - tsMillis(savedDocs[`${col}/${b.id}`]?.[field]);
            return diff !== 0 ? sign * diff : a.id.localeCompare(b.id);
          });
        }
        if (state.startAfterId) {
          const idx = docs.findIndex((d: any) => d.id === state.startAfterId);
          docs = idx >= 0 ? docs.slice(idx + 1) : [];
        }
        if (typeof state.limitN === "number") docs = docs.slice(0, state.limitN);
        return { docs, empty: docs.length === 0 };
      },
    };
    return q;
  };

  const mockDb: any = {
    collection: (col: string) => ({ ...query(col), doc: (id: string) => docRef(col, id) }),
    runTransaction: async (fn: any) =>
      fn({ get: (ref: any) => ref.get(), set: (ref: any, data: any, opts?: any) => ref.set(data, opts) }),
  };
  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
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

import { listRefundsForStaff } from "../src/modules/payments/refundRequests";
import { listRefundsSchema, validateBody } from "../src/core/validation";

const BRANCH_A = "branch_till_a";
const BRANCH_B = "branch_till_b";
const BRANCH_STAFF = { uid: "till_1", role: "branch_staff", branchIds: [BRANCH_A] };
const BRAND = { uid: "brand_1", role: "brand_owner", branchIds: [], isBrandAdmin: true };
const SUPPORT = { uid: "support_1", role: "support", branchIds: [] };
const CUSTOMER = { uid: "cust_1", role: "customer", branchIds: [] };

function seedRows() {
  savedDocs[`orders/ord_till_a`] = { id: "ord_till_a", branchId: BRANCH_A };
  savedDocs[`orders/ord_till_b`] = { id: "ord_till_b", branchId: BRANCH_B };
  savedDocs["refunds/rf_till_a"] = {
    orderId: "ord_till_a",
    branchId: BRANCH_A,
    status: "PENDING",
    amountPaise: 10_900,
    channel: "counter_upi",
    settlementMethod: "counter_upi",
    gatewayStatus: "awaiting_counter_return",
    reason: "ORDER_CANCELLED_AFTER_PAYMENT",
    source: "order_cancel",
    ownership: "machine",
    createdAt: { seconds: 1_765_000_000, nanoseconds: 0 },
  };
  savedDocs["refunds/rf_till_b"] = {
    orderId: "ord_till_b",
    branchId: BRANCH_B,
    status: "PENDING",
    amountPaise: 5_000,
    // A gateway id on a foreign row must never leak through this endpoint.
    paymentId: "pay_SECRET_other_branch",
    razorpayPaymentId: "pay_SECRET_other_branch",
    gatewayPaymentId: "pay_SECRET_other_branch",
    gatewayStatus: "processed",
    reason: "Customer changed mind",
    createdAt: { seconds: 1_765_000_100, nanoseconds: 0 },
  };
}

let currentUser: any = null;
let server: any;
let base: string;

function buildApp() {
  const app = express();
  app.use(express.json());
  // Mirrors the real chain: requireAuth -> requireRole(same stack as dispose)
  // -> validateBody -> handler. The service under test is the real one.
  app.post(
    "/refunds/list",
    (req: any, res: any, next: any) => {
      if (!currentUser) return res.status(401).json({ error: "Unauthorized" });
      req.user = currentUser;
      next();
    },
    (req: any, res: any, next: any) => {
      const roles = ["brand_owner", "developer", "support", "branch_owner", "branch_staff"];
      if (!req.user?.role || !roles.includes(req.user.role)) {
        return res.status(403).json({ error: "Insufficient permissions" });
      }
      next();
    },
    validateBody(listRefundsSchema),
    async (req: any, res: any) => {
      try {
        res.status(200).json(await listRefundsForStaff({ ...req.body, caller: req.user }));
      } catch (err: any) {
        const status = String(err?.message || "").startsWith("Forbidden") ? 403 : 500;
        res.status(status).json({ error: err?.message || "Refund list failed" });
      }
    }
  );
  return app;
}

beforeAll(async () => {
  const app = buildApp();
  await new Promise<void>((resolvePromise) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolvePromise();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
});

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  currentUser = BRANCH_STAFF;
  seedRows();
});

async function post(body: Record<string, unknown>) {
  return fetch(`${base}/refunds/list`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /refunds/list branch scope", () => {
  it("returns the branch's PENDING counter-UPI row and NOT another branch's", async () => {
    const res = await post({});
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.refunds.map((row: any) => row.id)).toEqual(["rf_till_a"]);
    expect(body.refunds[0]).toMatchObject({
      id: "rf_till_a",
      orderId: "ord_till_a",
      branchId: BRANCH_A,
      status: "PENDING",
      amountPaise: 10_900,
      channel: "counter_upi",
      settlementMethod: "counter_upi",
      gatewayStatus: "awaiting_counter_return",
      reason: "ORDER_CANCELLED_AFTER_PAYMENT",
    });
    expect(body.refunds[0].counterReturn).toBeUndefined();
    expect(body.refunds[0].createdAt).toMatch(/^2025-/);
  });

  it("never returns a gateway id from any row", async () => {
    currentUser = BRAND;
    const res = await post({});
    const body: any = await res.json();
    expect(body.refunds.map((row: any) => row.id).sort()).toEqual(["rf_till_a", "rf_till_b"]);
    for (const row of body.refunds) {
      expect(row).not.toHaveProperty("paymentId");
      expect(row).not.toHaveProperty("razorpayPaymentId");
      expect(row).not.toHaveProperty("gatewayPaymentId");
    }
  });

  it("brand and support see all branches (support has an empty branchIds list)", async () => {
    for (const caller of [BRAND, SUPPORT]) {
      currentUser = caller;
      const res = await post({});
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.refunds.map((row: any) => row.id).sort()).toEqual(["rf_till_a", "rf_till_b"]);
    }
  });

  it("refuses anonymous and customer callers", async () => {
    currentUser = null;
    expect((await post({})).status).toBe(401);
    currentUser = CUSTOMER;
    expect((await post({})).status).toBe(403);
  });

  it("a body branchId narrows the result and never grants another branch", async () => {
    currentUser = BRANCH_STAFF;
    expect((await post({ branchId: BRANCH_A })).status).toBe(200);
    const foreign = await post({ branchId: BRANCH_B });
    expect(foreign.status).toBe(200);
    expect((await foreign.json() as any).refunds).toEqual([]);

    currentUser = BRAND;
    const brandScoped = await post({ branchId: BRANCH_B });
    expect((await brandScoped.json() as any).refunds.map((row: any) => row.id)).toEqual([
      "rf_till_b",
    ]);
  });

  it("status and limit filters only narrow the branch's own rows", async () => {
    currentUser = BRANCH_STAFF;
    expect((await post({ status: "PENDING" })).status).toBe(200);
    const completed = await post({ status: "COMPLETED" });
    expect((await completed.json() as any).refunds).toEqual([]);
    expect((await post({ limit: 1 })).status).toBe(200);
    expect((await post({ limit: 0 })).status).toBe(400);
    expect((await post({ status: "BOGUS" })).status).toBe(400);
  });

  it("skips corrupt or order-less rows without hiding the caller's own row", async () => {
    savedDocs["refunds/rf_orphan"] = { orderId: "ord_missing", status: "PENDING" };
    savedDocs["refunds/rf_nolink"] = { status: "PENDING", amountPaise: 1 };
    const res = await post({});
    const body: any = await res.json();
    expect(body.refunds.map((row: any) => row.id)).toEqual(["rf_till_a"]);
  });

  it("carries a recorded counter return in the console shape", async () => {
    savedDocs["refunds/rf_till_a"].status = "COMPLETED";
    savedDocs["refunds/rf_till_a"].counterReturn = {
      outstandingBeforePaise: 10_900,
      returnedPaise: 2_500,
      outstandingPaise: 8_400,
      fullyReturned: false,
      returnMethod: "upi",
    };
    const res = await post({ status: "COMPLETED" });
    const body: any = await res.json();
    expect(body.refunds[0].counterReturn).toEqual({
      outstandingBeforePaise: 10_900,
      returnedPaise: 2_500,
      outstandingPaise: 8_400,
      fullyReturned: false,
      returnMethod: "upi",
    });
  });

  it("omits an unrecognised counter-return method instead of guessing", async () => {
    savedDocs["refunds/rf_till_a"].status = "COMPLETED";
    savedDocs["refunds/rf_till_a"].counterReturn = {
      outstandingBeforePaise: 10_900,
      returnedPaise: 2_500,
      outstandingPaise: 8_400,
      fullyReturned: false,
      returnMethod: "card",
    };
    const res = await post({ status: "COMPLETED" });
    const body: any = await res.json();
    expect(body.refunds[0].counterReturn).not.toHaveProperty("returnMethod");
  });

  it("lists orphan rows for global brand/support (branchId null) but never for branch roles", async () => {
    savedDocs["orders/ord_unresolvable"] = { id: "ord_unresolvable" };
    savedDocs["refunds/rf_orphan_missing_order"] = {
      orderId: "ord_missing",
      status: "PENDING",
      amountPaise: 1_000,
      createdAt: { seconds: 1_765_000_300, nanoseconds: 0 },
    };
    savedDocs["refunds/rf_orphan_unresolvable"] = {
      orderId: "ord_unresolvable",
      status: "PENDING",
      amountPaise: 2_000,
      createdAt: { seconds: 1_765_000_400, nanoseconds: 0 },
    };
    savedDocs["refunds/rf_orphan_no_link"] = {
      status: "PENDING",
      amountPaise: 3_000,
      createdAt: { seconds: 1_765_000_500, nanoseconds: 0 },
    };

    // Branch-scoped staff see none of the orphans (nor the other branch's row).
    const scoped = await post({});
    expect((await scoped.json() as any).refunds.map((row: any) => row.id)).toEqual(["rf_till_a"]);

    for (const caller of [BRAND, SUPPORT]) {
      const listed = await listRefundsForStaff({ caller: caller as any });
      const byId = new Map(listed.refunds.map((row) => [row.id, row]));
      expect(byId.get("rf_orphan_missing_order")).toMatchObject({
        orderId: "ord_missing",
        branchId: null,
      });
      expect(byId.get("rf_orphan_unresolvable")).toMatchObject({
        orderId: "ord_unresolvable",
        branchId: null,
      });
      expect(byId.get("rf_orphan_no_link")).toMatchObject({ branchId: null });
    }

    // A branch filter still narrows: orphans have no branch to match.
    const filtered = await listRefundsForStaff({
      caller: BRAND as any,
      branchId: BRANCH_A,
    });
    expect(filtered.refunds.map((row) => row.id)).toEqual(["rf_till_a"]);
  });
});

describe("listRefundsForStaff pagination (service level)", () => {
  function seedPagedRows() {
    // rf_till_b is newest of the base pair (1765000100), rf_till_a 1765000000.
    savedDocs["refunds/rf_new"] = {
      orderId: "ord_till_a",
      status: "FAILED",
      amountPaise: 7_500,
      reason: "gateway declined",
      createdAt: { seconds: 1_765_000_200, nanoseconds: 0 },
    };
  }

  it("pages deterministically newest-first and ends with a null cursor", async () => {
    seedPagedRows();
    const page1 = await listRefundsForStaff({ caller: BRAND as any, limit: 2 });
    expect(page1.refunds.map((r) => r.id)).toEqual(["rf_new", "rf_till_b"]);
    expect(page1.nextCursor).toBe("rf_till_b");

    const page2 = await listRefundsForStaff({ caller: BRAND as any, limit: 2, cursor: page1.nextCursor! });
    expect(page2.refunds.map((r) => r.id)).toEqual(["rf_till_a"]);
    expect(page2.nextCursor).toBeNull();
  });

  it("filters by a multi-status set without hiding later pages' rows", async () => {
    seedPagedRows();
    const failed = await listRefundsForStaff({ caller: BRAND as any, statuses: ["FAILED"] });
    expect(failed.refunds.map((r) => r.id)).toEqual(["rf_new"]);
    expect(failed.nextCursor).toBeNull();
  });

  it("rejects an unknown cursor and an invalid status filter with 400", async () => {
    await expect(
      listRefundsForStaff({ caller: BRAND as any, cursor: "rf_missing" })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      listRefundsForStaff({ caller: BRAND as any, statuses: ["BOGUS"] })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("POST /refunds/list route wiring in index.ts", () => {
  const indexSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");

  it("uses requireAuth, the dispose role stack and body validation", () => {
    const start = indexSrc.indexOf('app.post(\n  "/refunds/list"');
    expect(start).toBeGreaterThan(-1);
    const block = indexSrc.slice(start, start + 700);
    expect(block).toContain("requireAuth");
    expect(block).toContain(
      'requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"])'
    );
    expect(block).toContain("validateBody(listRefundsSchema)");
    expect(block).toContain("caller: req.user");
  });
});
