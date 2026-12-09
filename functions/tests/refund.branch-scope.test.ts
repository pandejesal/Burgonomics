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
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
    };
  };

  const query = (col: string): any => {
    const q: any = {
      where: () => q,
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs = Object.keys(savedDocs)
          .filter((path) => path.startsWith(`${col}/`))
          .map((path) => {
            const id = path.slice(col.length + 1);
            return { id, data: () => savedDocs[path], ref: docRef(col, id) };
          });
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
    };
    const res = await post({ status: "COMPLETED" });
    const body: any = await res.json();
    expect(body.refunds[0].counterReturn).toEqual({
      outstandingBeforePaise: 10_900,
      returnedPaise: 2_500,
      outstandingPaise: 8_400,
      fullyReturned: false,
    });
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
