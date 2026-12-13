import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression coverage for two remaining expiry defects:
 *
 * 1. Cursor persistence at the cancel cap: when UNPAID_EXPIRY_MAX_CANCELS
 *    stopped a page mid-way, the persisted cursor advanced to the page end
 *    (or "" on a short page), stranding the cap-skipped candidates behind
 *    the cursor until the lane wrapped. The cursor must resume after the
 *    last fully processed document.
 * 2. Gateway unknown: a payment-list response that is neither an array nor
 *    `{items: [...]}` (or an entry without a string status) was read as an
 *    empty list — "no payments" — and the order was cancelled over an
 *    unchecked gateway. It must be treated as UNKNOWN (skip, retry).
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const snapshots: any[] = [];
  const control = { gatewayPayments: {} as Record<string, any> };
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };

  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      update: async (data: any) => apply(path, data, true),
    };
    return self;
  };

  const query = (collection: string, field: string | null, op: string, value: any) => {
    const state = { after: null as string | null, max: Infinity, ordered: false };
    const rows = () => {
      let list = [...docs.entries()]
        .filter(([path]) => path.startsWith(`${collection}/`))
        .map(([path, data]) => ({ id: path.slice(collection.length + 1), data }));
      if (field) {
        list = list.filter(({ data }) => {
          const nested = field.split(".").reduce((acc: any, key) => acc?.[key], data);
          return op === "in" ? Array.isArray(value) && value.includes(nested) : nested === value;
        });
      }
      list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (state.after) list = list.filter(({ id }) => id > (state.after as string));
      return list.slice(0, state.max === Infinity ? list.length : state.max);
    };
    const builder: any = {
      orderBy: () => {
        state.ordered = true;
        return builder;
      },
      startAfter: (cursor: any) => {
        state.after = typeof cursor === "string" ? cursor : String(cursor?.id ?? "");
        return builder;
      },
      limit: (n: number) => {
        state.max = n;
        return builder;
      },
      get: async () => {
        const found = rows();
        return { empty: found.length === 0, docs: found.map((row) => ({ id: row.id, data: () => copy(row.data) })) };
      },
    };
    return builder;
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (field: string, op: string, value: any) => query(name, field, op, value),
      orderBy: () => query(name, null, "==", null),
      limit: (n: number) => query(name, null, "==", null).limit(n),
    }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };

  return {
    docs,
    db,
    snapshots,
    control,
    reset: () => {
      docs.clear();
      snapshots.length = 0;
      control.gatewayPayments = {};
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldPath = { documentId: () => "__name__" };
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }],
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
vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      fetchPayments: vi.fn(async (razorpayOrderId: string) => {
        if (!Object.prototype.hasOwnProperty.call(h.control.gatewayPayments, razorpayOrderId)) {
          return { items: [] };
        }
        const value = h.control.gatewayPayments[razorpayOrderId];
        if (value instanceof Error) throw value;
        return value;
      }),
    },
  }),
}));
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      h.snapshots.push(snapshot);
      return "snap";
    }),
  };
});

import { expireAbandonedUnpaidOrders, UNPAID_EXPIRY_MAX_CANCELS } from "../src/modules/orders/expireUnpaidOrders";

const OLD = new Date(Date.now() - 40 * 60_000).toISOString();
const RECENT = new Date(Date.now() - 2 * 60_000).toISOString();

const draft = (id: string, createdAt: string) => ({
  id,
  orderId: id,
  shortCode: `BG-${id.slice(-6).toUpperCase()}`,
  customerId: "cust_qa",
  userId: "cust_qa",
  branchId: "branch_a",
  fulfillment: "takeaway",
  createdAt,
  placedAt: createdAt,
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  paymentMethod: "online",
  paymentStatus: "pending",
  payment: { method: "online", label: "Pay Online", status: "pending" },
  pricing: { grandTotal: 100 },
});

const seedStale = (id: string, gatewayId: string) => {
  h.docs.set(`orders/${id}`, draft(id, OLD));
  h.docs.set(`payment_intents/intent_${id}`, { orderId: id, razorpayOrderId: gatewayId, createdAtMs: Date.now() });
};

beforeEach(() => {
  h.reset();
});

describe("cursor resumes after the last processed doc when the cancel cap stops a page", () => {
  it("does not strand cap-skipped candidates behind the cursor", async () => {
    // A full first page of young docs, then 60 stale candidates on page 2:
    // the 50-cancel cap trips mid-page-2, on a short page (old code reset
    // the cursor to "" there, jumping over the remaining 10 candidates).
    for (let i = 1; i <= 120; i += 1) {
      const id = `ord_a_young_${String(i).padStart(3, "0")}`;
      h.docs.set(`orders/${id}`, draft(id, RECENT));
    }
    const staleTotal = UNPAID_EXPIRY_MAX_CANCELS + 10;
    for (let i = 1; i <= staleTotal; i += 1) {
      const id = `ord_z_stale_${String(i).padStart(3, "0")}`;
      seedStale(id, `rzp_${i}`);
      h.control.gatewayPayments[`rzp_${i}`] = { items: [] };
    }

    const first = await expireAbandonedUnpaidOrders();
    expect(first.cancelled).toBe(UNPAID_EXPIRY_MAX_CANCELS);
    // The 50th stale order is the last fully processed document.
    expect(h.docs.get("scheduler_locks/unpaid-expiry-cursor")?.cursorId).toBe(
      `ord_z_stale_${String(UNPAID_EXPIRY_MAX_CANCELS).padStart(3, "0")}`
    );
    expect(h.docs.get(`orders/ord_z_stale_${String(UNPAID_EXPIRY_MAX_CANCELS + 1).padStart(3, "0")}`).status.code).toBe("PLACED");

    const second = await expireAbandonedUnpaidOrders();
    // Resumed after the 50th stale order: only the 10 leftovers are scanned.
    expect(second.scanned).toBe(10);
    expect(second.cancelled).toBe(10);
  });
});

describe("malformed gateway payment-list responses are UNKNOWN, never unpaid", () => {
  it("skips (does not cancel) when the response has no items array", async () => {
    seedStale("ord_shape_obj", "rzp_shape_obj");
    h.control.gatewayPayments["rzp_shape_obj"] = {};
    seedStale("ord_shape_null", "rzp_shape_null");
    h.control.gatewayPayments["rzp_shape_null"] = null;

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(2);
    expect(h.docs.get("orders/ord_shape_obj").status.code).toBe("PLACED");
    expect(h.docs.get("orders/ord_shape_null").status.code).toBe("PLACED");
  });

  it("skips (does not cancel) when a payment entry carries no status", async () => {
    seedStale("ord_shape_entry", "rzp_shape_entry");
    h.control.gatewayPayments["rzp_shape_entry"] = { items: [{ id: "pay_x" }] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(1);
    expect(h.docs.get("orders/ord_shape_entry").status.code).toBe("PLACED");
  });
});
