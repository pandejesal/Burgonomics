import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * W8-R5-F1 — a notification topic is keyed by a BRANCH, never by a store.
 *
 * The admission path (and the refund page) used `order.branchId ||
 * order.store?.id`. A store-only order therefore published to
 * `branch_st_9_orders`, a topic with zero subscribers. FCM ACCEPTS that publish
 * and reports success, so the receipt was stamped "delivered" for a kitchen
 * chime nobody heard — the worst failure shape: silent and recorded as fine.
 *
 * These cases pin the three outcomes:
 *   - a branch claim wins, even when a different store is attached;
 *   - a store-only order resolves through the shared store→branch mapping and
 *     uses the BRANCH topic;
 *   - an unresolvable store-only order warns, writes a high snapshot, and
 *     claims NO receipt (so nothing is recorded as delivered).
 *
 * HONESTY LIMIT: in-process document store, mocked transport, no network.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  const apply = (path: string, data: any) => {
    const base = docs.get(path);
    const out: any = base && typeof base === "object" ? { ...base } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "DELETE") delete out[key];
      else out[key] = copy(value);
    }
    docs.set(path, out);
  };

  const docRef = (path: string, id: string): any => {
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => {
        if (options?.merge) apply(path, data);
        else docs.set(path, copy(data));
      },
      update: async (data: any) => apply(path, data),
      delete: async () => void docs.delete(path),
      collection: (sub: string) => colRef(`${path}/${sub}`),
    };
    return self;
  };

  const matches = (value: any, op: string, expected: any) => {
    if (op === "==") return value === expected;
    if (op === "<") return typeof value === "number" && value < expected;
    throw new Error(`unsupported operator ${op}`);
  };

  const query = (prefix: string, clauses: Array<{ field: string; op: string; value: any }>, max?: number) => {
    const needle = `${prefix}/`;
    let found = [...docs.entries()]
      .filter(([key]) => key.startsWith(needle) && !key.slice(needle.length).includes("/"))
      .filter(([, value]) =>
        clauses.every((clause) => matches(value?.[clause.field], clause.op, clause.value))
      )
      .map(([key, value]) => ({
        id: key.slice(needle.length),
        ref: docRef(key, key.slice(needle.length)),
        data: () => copy(value),
      }));
    if (typeof max === "number") found = found.slice(0, max);
    return { docs: found, size: found.length, empty: found.length === 0 };
  };

  const colRef = (path: string): any => ({
    doc: (id?: string) => {
      const docId = id || `mock_${Math.random().toString(36).slice(2, 8)}`;
      return docRef(`${path}/${docId}`, docId);
    },
    where: (field: string, op: string, value: any) => {
      const clauses = [{ field, op, value }];
      const chain: any = {
        where: (f: string, o: string, v: any) => {
          clauses.push({ field: f, op: o, value: v });
          return chain;
        },
        limit: (n: number) => ({ get: async () => query(path, clauses, n) }),
        get: async () => query(path, clauses),
      };
      return chain;
    },
  });

  const db: any = {
    collection: (name: string) => colRef(name),
    getAll: async (...refs: any[]) =>
      refs.map((ref: any) => ({ id: ref.id, exists: docs.has(ref.path), data: () => copy(docs.get(ref.path)) })),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => (options?.merge ? apply(reference.path, data) : docs.set(reference.path, copy(data)))),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data)),
        delete: (reference: any) => pending.push(() => docs.delete(reference.path)),
      });
      for (const write of pending) write();
      return result;
    },
  };

  return { docs, db, reset: () => docs.clear() };
});

const sends = vi.hoisted(() => ({ staff: [] as any[], customer: [] as any[] }));
const snapshots = vi.hoisted(() => [] as Array<{ snapshot: any; opts: any }>);

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => {
  const firestore: any = () => h.db;
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: () => ({}), messaging: () => ({}), initializeApp: () => undefined, apps: [{ name: "mock" }] },
    firestore,
    auth: () => ({}),
    messaging: () => ({}),
    initializeApp: () => undefined,
    apps: [{ name: "mock" }],
  };
});

// The source imports the modular subpath entrypoints, so project the legacy
// root-namespace double above onto each of them.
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

vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: vi.fn(async (message: any) => {
    sends.staff.push(message);
    return true;
  }),
  sendMulticastFcm: vi.fn(async (tokens: string[], payload: any, uid?: string) => {
    sends.customer.push({ tokens, payload, uid });
    return {
      successCount: 1,
      failureCount: 0,
      prunedTokens: [],
      inboxRef: "inbox_branch_topic_1",
      inboxPersisted: true,
    };
  }),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  pushToCustomer: vi.fn(async () => undefined),
}));

vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForServerCashOrderOnCreate: vi.fn(async () => null),
  pushKotForCashOrderOnAccept: vi.fn(async () => null),
  pushOrderToPetpooja: vi.fn(async () => true),
  isCashOrPayAtStoreOrder: vi.fn(() => false),
  isCashKotAcceptTransition: vi.fn(() => false),
  isServerAuthorisedCashOrder: vi.fn(() => false),
}));

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
    snapshots.push({ snapshot, opts });
    return "mock_snapshot";
  }),
}));

import {
  onOrderCreatedNotificationTrigger,
  sweepStaleAdmissionReceipts,
} from "../src/modules/notifications/triggers";

const NOW = 1_800_000_000_000;

/** A server cash order: admitted at creation, so the create trigger announces it. */
function cashOrder(orderId: string, over: Record<string, any> = {}) {
  return {
    id: orderId,
    orderId,
    shortCode: "BG-TOPIC",
    customerId: "cust_topic",
    userId: "cust_topic",
    fulfillment: "takeaway",
    status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
    paymentMethod: "cod",
    paymentStatus: "pending",
    payment: { method: "cod", label: "Pay at Store", status: "pending" },
    paymentChannel: "cash",
    cashDuePaise: 45000,
    totals: { grandTotal: 450 },
    pricing: { grandTotal: 450 },
    ...over,
  };
}

async function runCreateTrigger(order: any) {
  await (onOrderCreatedNotificationTrigger as any).run({
    data: { data: () => ({ ...order }) },
    params: { orderId: order.orderId },
  });
}

beforeEach(() => {
  h.reset();
  sends.staff.length = 0;
  sends.customer.length = 0;
  snapshots.length = 0;
  h.docs.set("users/cust_topic", { fcmTokens: ["tok_topic"] });
});

describe("W8-R5-F1: notification topics are branches, never store ids", () => {
  it("uses the claimed branch topic even when a different store snapshot is attached", async () => {
    h.docs.set("stores/st_9", { partnerBranchId: "br_other", name: "Store 9" });

    await runCreateTrigger(cashOrder("ord_branch_claim", { branchId: "br_1", store: { id: "st_9" } }));

    expect(sends.staff).toHaveLength(1);
    expect(sends.staff[0].topic).toBe("branch_br_1_orders");
    expect(sends.staff[0].topic).not.toContain("st_9");
  });

  it("resolves a store-only order to its linked branch topic", async () => {
    h.docs.set("stores/st_9", { partnerBranchId: "br_7", name: "Store 9" });

    await runCreateTrigger(
      cashOrder("ord_store_only", { store: { id: "st_9", name: "Store 9" } })
    );

    expect(sends.staff).toHaveLength(1);
    expect(sends.staff[0].topic).toBe("branch_br_7_orders");
    expect(sends.staff[0].topic).not.toContain("st_9");
    // The receipt is claimed and settled because the chime really went out.
    const receipt = h.docs.get("order_notification_receipts/ord_store_only__kitchen_kot");
    expect(receipt.sentAtMs).toEqual(expect.any(Number));
  });

  it("an unresolvable store-only order warns, snapshots high, and claims NO receipt", async () => {
    // No stores/st_unlinked document at all: nothing authoritative to resolve.
    await runCreateTrigger(
      cashOrder("ord_unlinked", { store: { id: "st_unlinked", name: "Unlinked" } })
    );

    // Nothing was "delivered" — neither the kitchen nor the customer.
    expect(sends.staff).toHaveLength(0);
    expect(sends.customer).toHaveLength(0);
    // No receipt may exist: a claim would record a delivery that never happened.
    expect(h.docs.has("order_notification_receipts/ord_unlinked__kitchen_kot")).toBe(false);
    expect(h.docs.has("order_notification_receipts/ord_unlinked__customer_confirmed")).toBe(false);

    const high = snapshots.filter(
      (entry) =>
        entry.snapshot?.severity === "high" &&
        entry.snapshot?.source === "notifications" &&
        String(entry.snapshot?.message).includes("ord_unlinked")
    );
    expect(high.length).toBeGreaterThan(0);
    expect(String(high[0].snapshot.message)).toContain("no resolvable branch");
  });

  it("a store whose public doc carries no outlet is unresolved, not a store topic", async () => {
    h.docs.set("stores/st_nolink", { name: "No outlet yet" });

    await runCreateTrigger(
      cashOrder("ord_nolink", { store: { id: "st_nolink", name: "No outlet yet" } })
    );

    expect(sends.staff).toHaveLength(0);
    expect(h.docs.has("order_notification_receipts/ord_nolink__kitchen_kot")).toBe(false);
    expect(
      snapshots.some(
        (entry) =>
          entry.snapshot?.severity === "high" &&
          String(entry.snapshot?.message).includes("ord_nolink")
      )
    ).toBe(true);
  });

  it("the stale-lease sweep never re-chimes a store topic, and does not mark it sent", async () => {
    h.docs.set(
      "orders/ord_sweep_store",
      cashOrder("ord_sweep_store", {
        store: { id: "st_gone", name: "Gone" },
        status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
      })
    );
    h.docs.set("order_notification_receipts/ord_sweep_store__kitchen_kot", {
      orderId: "ord_sweep_store",
      kind: "kitchen_kot",
      claimedAtMs: NOW - 20 * 60 * 1000,
      leaseUntilMs: NOW - 60 * 1000,
      attempts: 0,
    });

    const result = await sweepStaleAdmissionReceipts({ now: NOW });

    expect(result.failed).toBe(1);
    expect(result.resent).toBe(0);
    expect(sends.staff).toHaveLength(0);
    const receipt = h.docs.get("order_notification_receipts/ord_sweep_store__kitchen_kot");
    // The lease was renewed (one retry used) but the notice is NOT recorded as
    // sent, and the operator lane says why.
    expect(receipt.sentAtMs).toBeUndefined();
    expect(
      snapshots.some(
        (entry) =>
          entry.snapshot?.severity === "high" &&
          String(entry.snapshot?.message).includes("ord_sweep_store")
      )
    ).toBe(true);
  });

  it("the stale-lease sweep resolves a linked store to its branch topic", async () => {
    h.docs.set("stores/st_linked", { partnerBranchId: "br_5", name: "Linked" });
    h.docs.set(
      "orders/ord_sweep_linked",
      cashOrder("ord_sweep_linked", { store: { id: "st_linked", name: "Linked" } })
    );
    h.docs.set("order_notification_receipts/ord_sweep_linked__kitchen_kot", {
      orderId: "ord_sweep_linked",
      kind: "kitchen_kot",
      claimedAtMs: NOW - 20 * 60 * 1000,
      leaseUntilMs: NOW - 60 * 1000,
      attempts: 0,
    });

    const result = await sweepStaleAdmissionReceipts({ now: NOW });

    expect(result.resent).toBe(1);
    expect(sends.staff).toHaveLength(1);
    expect(sends.staff[0].topic).toBe("branch_br_5_orders");
    const receipt = h.docs.get("order_notification_receipts/ord_sweep_linked__kitchen_kot");
    expect(receipt.sentAtMs).toEqual(expect.any(Number));
    expect(receipt.deliveredVia).toBe("lease_retry");
  });
});
