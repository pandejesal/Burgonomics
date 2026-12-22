import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH lane, finding 3.
 *
 * A crash between the admission claim and the send used to be permanent and
 * invisible: the receipt stayed claimed forever, so no retry ever re-sent and no
 * snapshot was written. The receipt is now a LEASE; a stale one is retried by the
 * sweep exactly once, and a customer notice is never re-sent when its inbox row
 * already proves the attempt.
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

  const state = { failInboxQueries: false };
  const query = (prefix: string, clauses: Array<{ field: string; op: string; value: any }>, max?: number) => {
    if (state.failInboxQueries && prefix.includes("/notifications")) {
      throw new Error("unit inbox query unavailable");
    }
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

  return {
    docs,
    db,
    state,
    reset: () => {
      docs.clear();
      state.failInboxQueries = false;
    },
  };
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
      inboxRef: "inbox_retry_1",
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
import { sendFcmMessage, sendMulticastFcm } from "../src/modules/notifications/fcmClient";

const NOW = 1_800_000_000_000;

const orderDoc = (orderId: string) => ({
  id: orderId,
  orderId,
  branchId: "branch_a",
  customerId: "cust_stale",
  status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
  fulfillment: "delivery",
  shortCode: "BG-STALE",
});

function staleReceipt(kind: "customer_confirmed" | "kitchen_kot", orderId: string, over: Record<string, any> = {}) {
  return {
    orderId,
    kind,
    customerId: "cust_stale",
    claimedAtMs: NOW - 20 * 60 * 1000,
    leaseUntilMs: NOW - 60 * 1000,
    attempts: 0,
    ...over,
  };
}

const LEASE_MS = 10 * 60 * 1000;

/** A server cash order: admitted at creation, so the create trigger announces it. */
const cashOrder = (orderId: string) => ({
  id: orderId,
  orderId,
  shortCode: "BG-THROW",
  branchId: "branch_a",
  customerId: "cust_stale",
  userId: "cust_stale",
  fulfillment: "takeaway",
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  paymentMethod: "cod",
  paymentStatus: "pending",
  payment: { method: "cod", label: "Pay at Store", status: "pending" },
  paymentChannel: "cash",
  cashDuePaise: 45000,
  totals: { grandTotal: 450 },
  pricing: { grandTotal: 450 },
});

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
  vi.mocked(sendFcmMessage).mockClear();
  vi.mocked(sendMulticastFcm).mockClear();
  h.docs.set("users/cust_stale", { fcmTokens: ["tok_stale"] });
});

describe("stale admission receipt sweep (claim-then-crash repair)", () => {
  it("re-sends a claimed-but-unsent customer notice exactly once", async () => {
    h.docs.set("orders/ord_stale_1", orderDoc("ord_stale_1"));
    h.docs.set(
      "order_notification_receipts/ord_stale_1__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_stale_1")
    );

    const first = await sweepStaleAdmissionReceipts({ now: NOW });
    expect(first.resent).toBe(1);
    expect(sends.customer).toHaveLength(1);
    expect(sends.customer[0].uid).toBe("cust_stale");

    // The sent marker removes it from the lease range: a second tick must not
    // re-send (exactly-once for a send that actually happened).
    const second = await sweepStaleAdmissionReceipts({ now: NOW });
    expect(second.resent).toBe(0);
    expect(sends.customer).toHaveLength(1);

    const receipt = h.docs.get("order_notification_receipts/ord_stale_1__customer_confirmed");
    expect(receipt.sentAtMs).toEqual(expect.any(Number));
    expect(receipt.leaseUntilMs).toBeUndefined();
    // Operator-visible from the first retry.
    expect(
      snapshots.some((entry) => entry.opts?.snapshotId === "admission_stale_ord_stale_1__customer_confirmed")
    ).toBe(true);
  });

  it("never re-sends when the inbox row proves the attempt already happened", async () => {
    h.docs.set("orders/ord_stale_2", orderDoc("ord_stale_2"));
    h.docs.set("users/cust_stale/notifications/row_1", {
      id: "row_1",
      targetId: "ord_stale_2",
      purpose: "orderUpdates",
      read: false,
    });
    h.docs.set(
      "order_notification_receipts/ord_stale_2__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_stale_2")
    );

    const result = await sweepStaleAdmissionReceipts({ now: NOW });

    expect(result.recovered).toBe(1);
    expect(result.resent).toBe(0);
    expect(sends.customer).toHaveLength(0);
    const receipt = h.docs.get("order_notification_receipts/ord_stale_2__customer_confirmed");
    expect(receipt.recoveredFromInbox).toBe(true);
    expect(receipt.sentAtMs).toEqual(expect.any(Number));
  });

  it("unreadable inbox evidence withholds the resend and leaves the renewed lease intact", async () => {
    h.docs.set("orders/ord_stale_inbox_fail", orderDoc("ord_stale_inbox_fail"));
    h.docs.set(
      "order_notification_receipts/ord_stale_inbox_fail__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_stale_inbox_fail")
    );
    h.state.failInboxQueries = true;

    const first = await sweepStaleAdmissionReceipts({ now: NOW });

    // Evidence is unknown, not "already present": no send, no sent marker,
    // and the lease renewed by the sweep stays in place for a later retry.
    expect(first.scanned).toBe(1);
    expect(first.failed).toBe(1);
    expect(first.resent).toBe(0);
    expect(first.recovered).toBe(0);
    expect(sends.customer).toHaveLength(0);
    const receipt = h.docs.get("order_notification_receipts/ord_stale_inbox_fail__customer_confirmed");
    expect(receipt.sentAtMs).toBeUndefined();
    expect(receipt.recoveredFromInbox).toBeUndefined();
    expect(typeof receipt.leaseUntilMs).toBe("number");
    expect(receipt.leaseUntilMs).toBeGreaterThan(NOW);

    // Once the inbox store is readable and proves the row absent, the lease
    // expired and the sweep delivers the owed confirmation exactly once.
    h.state.failInboxQueries = false;
    const second = await sweepStaleAdmissionReceipts({ now: NOW + LEASE_MS + 60_000 });
    expect(second.resent).toBe(1);
    expect(sends.customer).toHaveLength(1);
    expect(h.docs.get("order_notification_receipts/ord_stale_inbox_fail__customer_confirmed").sentAtMs).toEqual(
      expect.any(Number)
    );
  });

  it("parks a receipt that exhausted its retry budget and pages an operator", async () => {
    h.docs.set("orders/ord_stale_3", orderDoc("ord_stale_3"));
    h.docs.set(
      "order_notification_receipts/ord_stale_3__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_stale_3", { attempts: 3 })
    );

    const result = await sweepStaleAdmissionReceipts({ now: NOW });

    expect(result.parked).toBe(1);
    expect(sends.customer).toHaveLength(0);
    const receipt = h.docs.get("order_notification_receipts/ord_stale_3__customer_confirmed");
    expect(receipt.deadAtMs).toEqual(expect.any(Number));
    const dead = snapshots.find((entry) => entry.opts?.snapshotId === "admission_dead_ord_stale_3__customer_confirmed");
    expect(dead?.snapshot.severity).toBe("high");
  });

  it("re-sends a stale KOT chime (no inbox channel) once", async () => {
    h.docs.set("orders/ord_stale_4", orderDoc("ord_stale_4"));
    h.docs.set(
      "order_notification_receipts/ord_stale_4__kitchen_kot",
      staleReceipt("kitchen_kot", "ord_stale_4")
    );

    const first = await sweepStaleAdmissionReceipts({ now: NOW });
    expect(first.resent).toBe(1);
    expect(sends.staff).toHaveLength(1);
    expect(sends.staff[0].topic).toBe("branch_branch_a_orders");

    await sweepStaleAdmissionReceipts({ now: NOW });
    expect(sends.staff).toHaveLength(1);
  });

  it("ignores a receipt whose lease is still live", async () => {
    h.docs.set("orders/ord_stale_5", orderDoc("ord_stale_5"));
    h.docs.set(
      "order_notification_receipts/ord_stale_5__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_stale_5", { leaseUntilMs: NOW + 60_000 })
    );

    const result = await sweepStaleAdmissionReceipts({ now: NOW });

    expect(result.scanned).toBe(0);
    expect(sends.customer).toHaveLength(0);
  });

  it("keeps the KOT claim when the send throws, and the sweep re-sends exactly once", async () => {
    vi.mocked(sendFcmMessage).mockImplementationOnce(async () => {
      throw new Error("FCM transport unavailable");
    });
    const order = cashOrder("ord_throw_kot");

    await runCreateTrigger(order);
    // The create event's document exists in production; the harness seeds it.
    h.docs.set("orders/ord_throw_kot", order);

    // The failed chime did NOT delete its receipt: the sweep is the only retry
    // path, and a deleted receipt would also let a redelivery double-chime.
    const receiptPath = "order_notification_receipts/ord_throw_kot__kitchen_kot";
    const kept = h.docs.get(receiptPath);
    expect(kept).toBeTruthy();
    expect(kept.sentAtMs).toBeUndefined();
    expect(sends.staff).toHaveLength(0);

    // Past the lease, the sweep owns exactly one retry.
    const resent = await sweepStaleAdmissionReceipts({ now: Date.now() + LEASE_MS + 60_000 });
    expect(resent.resent).toBe(1);
    expect(sends.staff).toHaveLength(1);
    expect(sends.staff[0].topic).toBe("branch_branch_a_orders");
    expect(h.docs.get(receiptPath)?.sentAtMs).toEqual(expect.any(Number));

    // And it is never re-sent again.
    await sweepStaleAdmissionReceipts({ now: Date.now() + 5 * LEASE_MS });
    expect(sends.staff).toHaveLength(1);
  });

  it("retries a never-delivered customer notice until the budget parks it", async () => {
    h.docs.set("orders/ord_never", orderDoc("ord_never"));
    h.docs.set(
      "order_notification_receipts/ord_never__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_never")
    );
    // The transport reports ZERO delivery on every attempt (not a mock that
    // always succeeds): the receipt must accrue attempts and then park.
    vi.mocked(sendMulticastFcm).mockImplementation(async (tokens: string[], payload: any, uid?: string) => {
      sends.customer.push({ tokens, payload, uid });
      return {
        successCount: 0,
        failureCount: 1,
        prunedTokens: [],
        inboxRef: "inbox_never",
        inboxPersisted: false,
      };
    });

    const receiptPath = "order_notification_receipts/ord_never__customer_confirmed";
    let now = NOW;
    for (let tick = 0; tick < 3; tick++) {
      await sweepStaleAdmissionReceipts({ now });
      now += LEASE_MS + 1000;
      expect(h.docs.get(receiptPath)?.sentAtMs).toBeUndefined();
    }

    expect(h.docs.get(receiptPath)?.attempts).toBe(3);
    expect(sends.customer).toHaveLength(3);

    // Budget spent: the next tick parks it with a high-severity row.
    const parked = await sweepStaleAdmissionReceipts({ now });
    expect(parked.parked).toBe(1);
    expect(h.docs.get(receiptPath)?.deadAtMs).toEqual(expect.any(Number));
    const dead = snapshots.find(
      (entry) => entry.opts?.snapshotId === "admission_dead_ord_never__customer_confirmed"
    );
    expect(dead?.snapshot.severity).toBe("high");
    expect(sends.customer).toHaveLength(3);

    // Parked means parked: no further sends, and the receipt left the range.
    now += 5 * LEASE_MS;
    const afterwards = await sweepStaleAdmissionReceipts({ now });
    expect(afterwards.scanned).toBe(0);
    expect(sends.customer).toHaveLength(3);
  });
});
