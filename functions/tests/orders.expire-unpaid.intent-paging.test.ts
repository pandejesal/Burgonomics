import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Audit edge 4 (Low): the abandoned-unpaid sweep decided "nothing was ever
 * captured" from ONE page of the 5 NEWEST `payment_intents` bound to the order,
 * while its own header claimed EVERY bound gateway order was checked. An order
 * with a longer retry history therefore had its oldest attempt — the one that
 * can still be holding a capture — silently skipped, and the order was
 * cancelled over a payment that exists.
 *
 * Contract pinned here:
 *   1. every bound intent is read, however many there are (keyset paging);
 *   2. ONE authorized/captured payment anywhere in the binding skips the order
 *      (high-severity snapshot), no matter how old that attempt is;
 *   3. a page that cannot be read is an UNKNOWN — the order is skipped, never
 *      cancelled, and the reason is recorded;
 *   4. a binding still FULL at the paging bound is likewise an UNKNOWN: the
 *      unread remainder could hold the capture, so the partial list is never
 *      passed off as the whole binding (a short last page is still a clean
 *      drain and cancels normally).
 *
 * NO NETWORK and no secrets: the gateway is the module's client seam with test
 * payment data.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const control = {
    paymentsByGatewayOrder: {} as Record<string, any[]>,
    /** 1-based payment_intents page number that must fail (0 = never). */
    failIntentPageAt: 0,
    intentPageReads: 0,
    snapshots: [] as any[],
    reset() {
      docs.clear();
      this.paymentsByGatewayOrder = {};
      this.failIntentPageAt = 0;
      this.intentPageReads = 0;
      this.snapshots = [];
    },
  };

  const clone = (value: any) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, clone(merge ? { ...(docs.get(path) ?? {}), ...data } : data));
  };

  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => clone(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      update: async (data: any) => apply(path, data, true),
    };
    return self;
  };

  const queryBuilder = (collection: string, filter: { field: string; op: string; value: any } | null) => {
    const state = { after: "", max: Infinity };
    const rows = () => {
      let list = [...docs.entries()]
        .filter(([path]) => path.startsWith(`${collection}/`))
        .map(([path, data]) => ({ id: path.slice(collection.length + 1), data }));
      if (filter) {
        list = list.filter(({ data }) => {
          const nested = filter.field.split(".").reduce((acc: any, key) => acc?.[key], data);
          return filter.op === "in"
            ? Array.isArray(filter.value) && filter.value.includes(nested)
            : nested === filter.value;
        });
      }
      list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return state.after ? list.filter(({ id }) => id > state.after) : list;
    };
    const builder: any = {
      orderBy: () => builder,
      startAfter: (cursor: any) => {
        state.after = typeof cursor === "string" ? cursor : String(cursor?.id ?? "");
        return builder;
      },
      limit: (n: number) => {
        state.max = n;
        return builder;
      },
      get: async () => {
        if (collection === "payment_intents") {
          control.intentPageReads += 1;
          if (control.failIntentPageAt > 0 && control.intentPageReads >= control.failIntentPageAt) {
            throw new Error("payment_intents page read failed");
          }
        }
        const found = rows().slice(0, state.max === Infinity ? undefined : state.max);
        return {
          empty: found.length === 0,
          docs: found.map((row) => ({ id: row.id, ref: ref(collection, row.id), data: () => clone(row.data) })),
        };
      },
    };
    return builder;
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (field: string, op: string, value: any) => queryBuilder(name, { field, op, value }),
      orderBy: () => queryBuilder(name, null),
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

  return { docs, control, db };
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
    orders: {
      fetchPayments: async (razorpayOrderId: string) => ({
        items: h.control.paymentsByGatewayOrder[razorpayOrderId] ?? [],
      }),
    },
  }),
}));
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      h.control.snapshots.push(snapshot);
      return "snap";
    }),
  };
});

import { expireAbandonedUnpaidOrders } from "../src/modules/orders/expireUnpaidOrders";

const OLD = new Date(Date.now() - 40 * 60_000).toISOString();

const staleOrder = (id: string) => ({
  id,
  orderId: id,
  customerId: "cust_qa",
  userId: "cust_qa",
  branchId: "branch_a",
  fulfillment: "takeaway",
  createdAt: OLD,
  placedAt: OLD,
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  paymentMethod: "online",
  paymentStatus: "pending",
  payment: { method: "online", label: "Pay Online", status: "pending" },
  pricing: { grandTotal: 250 },
});

/** Binds `count` gateway attempts to one internal order, ids ascending. */
function bindIntents(orderId: string, count: number): string[] {
  const gatewayIds: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const gatewayId = `rzp_${orderId}_${String(i).padStart(3, "0")}`;
    gatewayIds.push(gatewayId);
    h.docs.set(`payment_intents/intent_${orderId}_${String(i).padStart(3, "0")}`, {
      orderId,
      razorpayOrderId: gatewayId,
      createdAtMs: Date.now() - (count - i) * 1_000,
    });
  }
  return gatewayIds;
}

beforeEach(() => {
  h.control.reset();
});

describe("unpaid expiry checks EVERY bound payment intent, not the newest five", () => {
  it("skips the order when only the OLDEST of six bound intents holds the capture", async () => {
    h.docs.set("orders/ord_six", staleOrder("ord_six"));
    const gatewayIds = bindIntents("ord_six", 6);
    h.control.paymentsByGatewayOrder[gatewayIds[0]] = [{ status: "captured", amount: 25000 }];

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAuthorized).toBe(1);
    // The order is untouched: the money exists, a human must reconcile it.
    expect(h.docs.get("orders/ord_six").status.code).toBe("PLACED");
    expect(
      h.control.snapshots.some((s) => s.severity === "high" && String(s.message).includes("ord_six"))
    ).toBe(true);
  });

  it("pages past the first 100 intents to find the capture on the last one", async () => {
    h.docs.set("orders/ord_many", staleOrder("ord_many"));
    const gatewayIds = bindIntents("ord_many", 120);
    h.control.paymentsByGatewayOrder[gatewayIds[gatewayIds.length - 1]] = [
      { status: "authorized", amount: 25000 },
    ];

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAuthorized).toBe(1);
    expect(h.docs.get("orders/ord_many").status.code).toBe("PLACED");
    // Two keyset pages were needed: the 120-intent binding does not fit one page.
    expect(h.control.intentPageReads).toBe(2);
  });

  it("an unreadable intent page is an unknown: skip, never cancel", async () => {
    h.docs.set("orders/ord_pages", staleOrder("ord_pages"));
    bindIntents("ord_pages", 120);
    h.control.failIntentPageAt = 2;

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(1);
    expect(h.docs.get("orders/ord_pages").status.code).toBe("PLACED");
  });

  it("a binding still full at the paging bound is an unknown, never a cancel", async () => {
    // 1,050 intents = ten FULL pages of 100 and 50 left over, i.e. the bound is
    // reached with the last page full, so part of the binding was never read.
    // The capture sits on the OLDEST attempt; the partial list the old code
    // returned as "complete" would have been enough to prove payment here, but
    // the point is that the sweep cannot know what the unread 50 hold. A
    // truncated binding must never be acted on as if it were the whole one.
    h.docs.set("orders/ord_bound", staleOrder("ord_bound"));
    const gatewayIds = bindIntents("ord_bound", 1_050);
    h.control.paymentsByGatewayOrder[gatewayIds[0]] = [{ status: "captured", amount: 25000 }];

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(1);
    expect(stats.skippedAuthorized).toBe(0);
    expect(h.docs.get("orders/ord_bound").status.code).toBe("PLACED");
    // Ten pages were read, then the sweep stopped: it refused to go on with a
    // partial binding instead of querying the gateway over it.
    expect(h.control.intentPageReads).toBe(10);
  });

  it("an exactly drained binding at the bound stays silent and cancels as unpaid", async () => {
    // 950 intents = nine full pages plus a SHORT tenth page: every intent was
    // read, nothing is left, so the bound must not be mistaken for truncation.
    h.docs.set("orders/ord_exact", staleOrder("ord_exact"));
    const gatewayIds = bindIntents("ord_exact", 950);
    for (const gatewayId of gatewayIds) {
      h.control.paymentsByGatewayOrder[gatewayId] = [{ status: "failed", amount: 25000 }];
    }

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.skippedUnknown).toBe(0);
    expect(stats.cancelled).toBe(1);
    expect(h.docs.get("orders/ord_exact").status.code).toBe("CANCELLED");
  });

  it("still cancels when every bound intent is proven unpaid", async () => {
    h.docs.set("orders/ord_unpaid_many", staleOrder("ord_unpaid_many"));
    const gatewayIds = bindIntents("ord_unpaid_many", 120);
    for (const gatewayId of gatewayIds) {
      h.control.paymentsByGatewayOrder[gatewayId] = [{ status: "failed", amount: 25000 }];
    }

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(1);
    expect(h.docs.get("orders/ord_unpaid_many").status.code).toBe("CANCELLED");
  });
});
