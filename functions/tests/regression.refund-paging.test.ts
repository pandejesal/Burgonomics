import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";

/**
 * Regression: `/refunds/list` paging must never report a truncated scan
 * window as a complete ledger.
 *
 * The service scans `refunds` newest-first in bounded batches, filters in
 * memory (status + per-row branch scope against the linked order), and hands
 * the caller a `nextCursor` whenever the scan stopped before exhaustion —
 * because the page filled (`limit` reached mid-batch) or because the
 * per-request scan cap was hit. Reporting `nextCursor: null` in either case
 * silently hides every older actionable row: a till operator would never see
 * the counter return they must close.
 *
 * Pinned here:
 *   1. non-final pages carry a non-null `nextCursor`, and following it walks
 *      the whole ledger newest-first with no gaps or duplicates;
 *   2. an exactly-full final page (nothing unscanned remains) is `null`;
 *   3. the actionable status filter (PENDING + FAILED) scans past batches of
 *      non-actionable rows instead of hiding actionable rows behind them;
 *   4. a scan-capped window returns `[]` together with a non-null cursor
 *      pointing at the last *scanned* (filtered-out) doc, and resuming from
 *      that cursor delivers the actionable rows beyond the cap;
 *   5. a limit-filled page is not complete even when every remaining row
 *      would be filtered out — completeness is learned by following the
 *      cursor to an exhausted empty page;
 *   6. branch scope is re-proved per row against the linked order across
 *      pages: foreign rows neither leak, nor consume the page, nor hide the
 *      caller's own older rows, and a refund doc's denormalised `branchId`
 *      claim is never trusted in either direction.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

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
      set: async (data: any, opts?: any) => {
        savedDocs[path] = opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      },
    };
  };

  type QueryState = {
    filters: Array<[string, string, any]>;
    orderField?: string;
    orderDir?: string;
    limitN?: number;
    startAfterId?: string;
  };

  // Immutable chaining, like real Firestore queries: each builder returns a
  // new query over a copied state, so `.limit(n).get()` never bakes the limit
  // into the query the service resumes with `startAfter(...)`.
  const makeQuery = (col: string, state: QueryState): any => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(col, { ...state, filters: [...state.filters, [field, op, value]] }),
    orderBy: (field: string, dir?: string) =>
      makeQuery(col, { ...state, orderField: field, orderDir: dir || "asc" }),
    limit: (n: number) => makeQuery(col, { ...state, limitN: n }),
    startAfter: (...args: any[]) =>
      makeQuery(col, {
        ...state,
        startAfterId: args.map((a) => (a && typeof a === "object" ? a.id : a)).filter(Boolean)[0],
      }),
    doc: (id: string) => docRef(col, id),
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
          return diff !== 0 ? sign * diff : sign * a.id.localeCompare(b.id);
        });
      }
      if (state.startAfterId) {
        const idx = docs.findIndex((d: any) => d.id === state.startAfterId);
        docs = idx >= 0 ? docs.slice(idx + 1) : [];
      }
      if (typeof state.limitN === "number") docs = docs.slice(0, state.limitN);
      return { docs, empty: docs.length === 0 };
    },
  });

  const mockDb: any = {
    collection: (col: string) => makeQuery(col, { filters: [] }),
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

const BRANCH_A = "branch_page_a";
const BRANCH_B = "branch_page_b";
const BRAND = { uid: "brand_1", role: "brand_owner", branchIds: [], isBrandAdmin: true };
const BRANCH_STAFF_A = { uid: "till_a", role: "branch_staff", branchIds: [BRANCH_A] };

const BASE_SECONDS = 1_765_100_000;

/** Newest-first seeding: rank 0 is the newest refund in the ledger. */
function seedRefund(id: string, rank: number, over: Record<string, any> = {}) {
  savedDocs[`refunds/${id}`] = {
    orderId: "ord_a",
    status: "PENDING",
    amountPaise: 1_000,
    reason: "regression seed",
    createdAt: { seconds: BASE_SECONDS - rank * 10, nanoseconds: 0 },
    ...over,
  };
}

function seedOrders() {
  savedDocs["orders/ord_a"] = { id: "ord_a", branchId: BRANCH_A };
  savedDocs["orders/ord_b"] = { id: "ord_b", branchId: BRANCH_B };
  // Store-linked orders carry no branchId claim of their own: the branch must
  // be resolved through the authoritative stores/{id}.partnerBranchId mapping.
  savedDocs["orders/ord_a_store"] = { id: "ord_a_store", storeId: "store_a1" };
  savedDocs["orders/ord_b_store"] = { id: "ord_b_store", storeId: "store_b1" };
  savedDocs["stores/store_a1"] = { id: "store_a1", partnerBranchId: BRANCH_A };
  savedDocs["stores/store_b1"] = { id: "store_b1", partnerBranchId: BRANCH_B };
}

let currentUser: any = null;
let server: any;
let base: string;

function buildApp() {
  const app = express();
  app.use(express.json());
  // Mirrors the real chain in index.ts: requireAuth -> requireRole(same stack
  // as /refunds/dispose) -> validateBody -> handler over the real service.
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
        const status =
          typeof err?.statusCode === "number"
            ? err.statusCode
            : String(err?.message || "").startsWith("Forbidden")
              ? 403
              : 500;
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
  currentUser = BRAND;
  seedOrders();
});

async function listPage(body: Record<string, unknown>) {
  const res = await fetch(`${base}/refunds/list`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status, `POST /refunds/list ${JSON.stringify(body)}`).toBe(200);
  const parsed: any = await res.json();
  // The cursor field is part of the wire contract on EVERY page, including
  // the final one (present-and-null), never omitted.
  expect(parsed).toHaveProperty("nextCursor");
  return parsed as { refunds: any[]; nextCursor: string | null };
}

describe("regression: /refunds/list nextCursor paging", () => {
  it("returns a non-null nextCursor on non-final pages and walks the ledger without gaps or duplicates", async () => {
    for (let rank = 0; rank < 5; rank += 1) {
      seedRefund(`rf_walk_${rank + 1}`, rank);
    }

    const page1 = await listPage({ limit: 2 });
    expect(page1.refunds.map((r: any) => r.id)).toEqual(["rf_walk_1", "rf_walk_2"]);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.nextCursor).toBe("rf_walk_2");

    const page2 = await listPage({ limit: 2, cursor: page1.nextCursor });
    expect(page2.refunds.map((r: any) => r.id)).toEqual(["rf_walk_3", "rf_walk_4"]);
    expect(page2.nextCursor).toBe("rf_walk_4");

    const page3 = await listPage({ limit: 2, cursor: page2.nextCursor });
    expect(page3.refunds.map((r: any) => r.id)).toEqual(["rf_walk_5"]);
    expect(page3.nextCursor).toBeNull();

    const walked = [...page1.refunds, ...page2.refunds, ...page3.refunds].map((r: any) => r.id);
    expect(walked).toEqual(["rf_walk_1", "rf_walk_2", "rf_walk_3", "rf_walk_4", "rf_walk_5"]);
    expect(new Set(walked).size).toBe(walked.length);
  });

  it("reports nextCursor null when an exactly-full page is also the final page", async () => {
    seedRefund("rf_exact_1", 0);
    seedRefund("rf_exact_2", 1);

    // Page size == remaining rows. A `page.length === limit => more` shortcut
    // would invent a cursor here; exhaustion is proven by the short scan, so
    // the answer must be complete.
    const page = await listPage({ limit: 2 });
    expect(page.refunds.map((r: any) => r.id)).toEqual(["rf_exact_1", "rf_exact_2"]);
    expect(page.nextCursor).toBeNull();
  });

  it("a limit-filled page is not complete even when every remaining row is filtered out", async () => {
    seedRefund("rf_head_1", 0, { status: "PENDING" });
    seedRefund("rf_head_2", 1, { status: "PENDING" });
    seedRefund("rf_tail_done_1", 2, { status: "COMPLETED" });
    seedRefund("rf_tail_done_2", 3, { status: "COMPLETED" });
    seedRefund("rf_tail_done_3", 4, { status: "COMPLETED" });

    const page1 = await listPage({ statuses: ["PENDING"], limit: 2 });
    expect(page1.refunds.map((r: any) => r.id)).toEqual(["rf_head_1", "rf_head_2"]);
    // The page filled mid-scan: unscanned rows remain, so this must NOT be
    // reported as a complete ledger, even though none of them is PENDING.
    expect(page1.nextCursor).toBe("rf_head_2");

    // Completeness is learned by following the cursor: the resumed scan is
    // genuinely exhausted, so only here is null correct.
    const page2 = await listPage({ statuses: ["PENDING"], limit: 2, cursor: page1.nextCursor });
    expect(page2.refunds).toEqual([]);
    expect(page2.nextCursor).toBeNull();
  });
});

describe("regression: /refunds/list actionable-status filtering across scan batches", () => {
  it("scans past a full batch of non-actionable rows to the actionable rows behind them", async () => {
    // 120 COMPLETED rows (more than one 100-doc scan batch) sit in front of
    // the actionable rows. A single-window scan would return an empty page
    // and hide rf_act_failed / rf_act_pending behind the completed window.
    for (let rank = 0; rank < 120; rank += 1) {
      seedRefund(`rf_done_${String(rank).padStart(3, "0")}`, rank, { status: "COMPLETED" });
    }
    seedRefund("rf_act_failed", 120, { status: "FAILED" });
    seedRefund("rf_act_pending", 121, { status: "PENDING" });
    seedRefund("rf_done_tail", 122, { status: "COMPLETED" });
    seedRefund("rf_rejected_tail", 123, { status: "REJECTED" });

    const page = await listPage({ statuses: ["PENDING", "FAILED"], limit: 10 });
    expect(page.refunds.map((r: any) => r.id)).toEqual(["rf_act_failed", "rf_act_pending"]);
    expect(page.refunds.map((r: any) => r.status)).toEqual(["FAILED", "PENDING"]);
    // The scan ran to the true end of the ledger, so null is correct here.
    expect(page.nextCursor).toBeNull();

    const failedOnly = await listPage({ status: "FAILED", limit: 10 });
    expect(failedOnly.refunds.map((r: any) => r.id)).toEqual(["rf_act_failed"]);
    expect(failedOnly.nextCursor).toBeNull();
  });

  it("never reports a scan-capped truncated window as complete; the cursor resumes after the last scanned doc", async () => {
    // 505 COMPLETED rows push the actionable rows past the 500-doc
    // per-request scan cap. The first request legitimately finds nothing —
    // but it must say so with a cursor, not with `nextCursor: null`.
    for (let rank = 0; rank < 505; rank += 1) {
      seedRefund(`rf_cap_done_${String(rank).padStart(3, "0")}`, rank, { status: "COMPLETED" });
    }
    seedRefund("rf_cap_act_1", 505, { status: "PENDING" });
    seedRefund("rf_cap_act_2", 506, { status: "FAILED" });
    seedRefund("rf_cap_act_3", 507, { status: "PENDING" });

    const page1 = await listPage({ statuses: ["PENDING", "FAILED"], limit: 50 });
    expect(page1.refunds).toEqual([]);
    expect(page1.nextCursor).not.toBeNull();
    // The cursor is the last *scanned* doc (rank 499, itself filtered out),
    // so resuming neither re-scans the capped window nor skips past it.
    expect(page1.nextCursor).toBe("rf_cap_done_499");

    const page2 = await listPage({
      statuses: ["PENDING", "FAILED"],
      limit: 50,
      cursor: page1.nextCursor,
    });
    expect(page2.refunds.map((r: any) => r.id)).toEqual(["rf_cap_act_1", "rf_cap_act_2", "rf_cap_act_3"]);
    expect(page2.nextCursor).toBeNull();
  });
});

describe("regression: /refunds/list branch scope is enforced per row across pages", () => {
  it("foreign rows neither leak nor consume the page nor hide the caller's own older rows", async () => {
    currentUser = BRANCH_STAFF_A;

    seedRefund("rf_a_first", 0, { orderId: "ord_a", branchId: BRANCH_A, status: "PENDING" });
    // Foreign row whose refund doc *claims* branch A: the claim must not be
    // trusted — scope comes from the linked order (branch B here).
    seedRefund("rf_b_first", 1, {
      orderId: "ord_b",
      branchId: BRANCH_A,
      status: "PENDING",
      paymentId: "pay_SECRET_foreign_1",
    });
    seedRefund("rf_b_failed", 2, {
      orderId: "ord_b",
      branchId: BRANCH_A,
      status: "FAILED",
      razorpayPaymentId: "pay_SECRET_foreign_2",
    });
    // Own row whose refund doc claims branch B, resolved to A through its
    // linked store: the wrong claim must not hide the caller's own row.
    seedRefund("rf_a_second", 3, { orderId: "ord_a_store", branchId: BRANCH_B, status: "FAILED" });
    // Foreign store-linked row between the caller's own rows.
    seedRefund("rf_b_store", 4, { orderId: "ord_b_store", status: "PENDING" });
    seedRefund("rf_a_third", 5, { orderId: "ord_a", branchId: BRANCH_A, status: "PENDING" });
    // Order-less corrupt row must be skipped, not abort the page.
    seedRefund("rf_a_orphan", 6, { orderId: "ord_missing", status: "PENDING" });

    const body = { statuses: ["PENDING", "FAILED"], limit: 2 };

    const page1 = await listPage(body);
    expect(page1.refunds.map((r: any) => r.id)).toEqual(["rf_a_first", "rf_a_second"]);
    // The cursor advances past the foreign rows scanned between the two own
    // rows, so the next page resumes exactly where the scan stopped.
    expect(page1.nextCursor).toBe("rf_a_second");

    const page2 = await listPage({ ...body, cursor: page1.nextCursor });
    expect(page2.refunds.map((r: any) => r.id)).toEqual(["rf_a_third"]);
    expect(page2.nextCursor).toBeNull();

    for (const row of [...page1.refunds, ...page2.refunds]) {
      expect(row.branchId).toBe(BRANCH_A);
      expect(row).not.toHaveProperty("paymentId");
      expect(row).not.toHaveProperty("razorpayPaymentId");
      expect(row).not.toHaveProperty("gatewayPaymentId");
    }
    const walkedIds = [...page1.refunds, ...page2.refunds].map((r: any) => r.id);
    expect(walkedIds.some((id: string) => id.startsWith("rf_b_"))).toBe(false);
    expect(JSON.stringify([page1, page2])).not.toContain("pay_SECRET_foreign");

    // A body branchId only narrows: asking for the foreign branch as branch
    // staff still returns nothing (no grant), and the exhausted scan is
    // reported complete rather than truncated.
    const foreign = await listPage({ ...body, branchId: BRANCH_B });
    expect(foreign.refunds).toEqual([]);
    expect(foreign.nextCursor).toBeNull();
  });
});
