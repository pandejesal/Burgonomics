import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A2 #3 (preprod audit cycle 11): the unpaid-order expiry sweep read a FIXED
 * window of 100 PLACED documents and only checked age inside the loop, so a
 * batch of young PLACED documents (every checkout draft, plus every cash order
 * being cooked) hid every stale unpaid order behind it for ever.
 *
 * Required behaviour: the scan PAGEs (keyset, deterministic, resumable) and
 * stops only on a short/empty page, the cancel cap, or a hard page bound — and
 * a capped tick says so instead of reporting a healthy no-op.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const snapshots: any[] = [];
  /** Fault-injection for the mid-run-abort test: fail the Nth `orders` page read. */
  const control = { ordersGetCalls: 0, failOnOrdersGetCall: null as number | null };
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

  /** A keyset query: where(equality|in) -> orderBy(documentId) -> startAfter -> limit. */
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
        if (collection === "orders") {
          control.ordersGetCalls += 1;
          if (control.failOnOrdersGetCall === control.ordersGetCalls) {
            throw new Error("simulated page read failure");
          }
        }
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
      control.ordersGetCalls = 0;
      control.failOnOrdersGetCall = null;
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
vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: { fetchPayments: vi.fn(async () => ({ items: [] })) },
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

import { captureErrorSnapshot } from "../src/core/errors";
import { expireAbandonedUnpaidOrders, UNPAID_EXPIRY_SCAN_LIMIT } from "../src/modules/orders/expireUnpaidOrders";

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

beforeEach(() => {
  h.reset();
});

describe("unpaid expiry scan pages instead of reading a fixed 100-doc window (A2 #3)", () => {
  it("cancels stale drafts that sit behind a full page of young PLACED documents", async () => {
    // 120 young PLACED drafts occupy the first page and sort BEFORE the stale
    // ones, exactly like a busy evening of checkouts behind an abandoned one.
    for (let i = 1; i <= 120; i += 1) {
      const id = `ord_a_young_${String(i).padStart(3, "0")}`;
      h.docs.set(`orders/${id}`, draft(id, RECENT));
    }
    for (let i = 1; i <= 10; i += 1) {
      const id = `ord_z_stale_${String(i).padStart(3, "0")}`;
      h.docs.set(`orders/${id}`, draft(id, OLD));
      h.docs.set(`payment_intents/intent_${i}`, { orderId: id, razorpayOrderId: `rzp_${i}`, createdAtMs: Date.now() });
    }

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(10);
    expect(stats.scanned).toBeGreaterThan(UNPAID_EXPIRY_SCAN_LIMIT);
    for (let i = 1; i <= 10; i += 1) {
      expect(h.docs.get(`orders/ord_z_stale_${String(i).padStart(3, "0")}`).status.code).toBe("CANCELLED");
    }
    // Every young draft is untouched.
    expect(h.docs.get("orders/ord_a_young_001").status.code).toBe("PLACED");
  });

  it("expires a stale PENDING order too — the scan matches the predicate's codes", async () => {
    // `isAbandonedUnpaidOnlineOrder` accepts PLACED **and** PENDING; the scan
    // used to read PLACED only, so the PENDING arm of the predicate had no
    // reader at all and those orders aged towards nothing.
    h.docs.set("orders/ord_stale_placed", draft("ord_stale_placed", OLD));
    h.docs.set("orders/ord_stale_pending", {
      ...draft("ord_stale_pending", OLD),
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    });
    h.docs.set("payment_intents/intent_placed", {
      orderId: "ord_stale_placed",
      razorpayOrderId: "rzp_placed",
      createdAtMs: Date.now(),
    });
    h.docs.set("payment_intents/intent_pending", {
      orderId: "ord_stale_pending",
      razorpayOrderId: "rzp_pending",
      createdAtMs: Date.now(),
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(2);
    expect(h.docs.get("orders/ord_stale_placed").status.code).toBe("CANCELLED");
    expect(h.docs.get("orders/ord_stale_pending").status.code).toBe("CANCELLED");
  });

  it("records a resumable cursor and wraps when the lane is drained", async () => {
    for (let i = 1; i <= 5; i += 1) {
      const id = `ord_small_${i}`;
      h.docs.set(`orders/${id}`, draft(id, RECENT));
    }
    await expireAbandonedUnpaidOrders();
    // A short page means the end of the lane: the cursor resets so the next
    // tick starts from the beginning again (bounded wrap-around).
    const cursor = h.docs.get("scheduler_locks/unpaid-expiry-cursor");
    expect(cursor).toBeTruthy();
    expect(cursor.cursorId).toBe("");
  });

  it("is bounded per tick and reports the cap instead of a healthy no-op", async () => {
    const total = UNPAID_EXPIRY_SCAN_LIMIT * 12 + 5;
    for (let i = 1; i <= total; i += 1) {
      const id = `ord_young_${String(i).padStart(5, "0")}`;
      h.docs.set(`orders/${id}`, draft(id, RECENT));
    }

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.scanned).toBeLessThanOrEqual(UNPAID_EXPIRY_SCAN_LIMIT * 10);
    expect(stats.pageCapped).toBe(true);
    expect(h.snapshots.some((s) => /scan cap|page cap|not fully scanned/i.test(String(s.message)))).toBe(true);
  });

  it("persists the cursor after page 1, so a mid-run abort resumes at the next page (P2)", async () => {
    for (let i = 1; i <= 100; i += 1) {
      const id = `ord_a_young_${String(i).padStart(3, "0")}`;
      h.docs.set(`orders/${id}`, draft(id, RECENT));
    }
    for (let i = 1; i <= 20; i += 1) {
      const id = `ord_b_young_${String(i).padStart(3, "0")}`;
      h.docs.set(`orders/${id}`, draft(id, RECENT));
    }
    // Page 2's read fails, and the scan-failure snapshot throws SYNCHRONOUSLY —
    // escaping its `.catch(...)` chain — so the run aborts before the final
    // write, exactly like a timeout/kill between pages. Only the per-page
    // write can have persisted the cursor by then.
    h.control.failOnOrdersGetCall = 2;
    (captureErrorSnapshot as any).mockImplementationOnce(() => {
      throw new Error("simulated mid-run abort");
    });

    await expect(expireAbandonedUnpaidOrders()).rejects.toThrow("simulated mid-run abort");
    expect(h.docs.get("scheduler_locks/unpaid-expiry-cursor")?.cursorId).toBe("ord_a_young_100");

    h.control.failOnOrdersGetCall = null;
    h.control.ordersGetCalls = 0;
    const stats = await expireAbandonedUnpaidOrders();

    // Resumed after page 1: only the 20 tail docs are scanned, then wrap-around.
    expect(stats.scanned).toBe(20);
    expect(h.docs.get("scheduler_locks/unpaid-expiry-cursor")?.cursorId).toBe("");
  });
});
