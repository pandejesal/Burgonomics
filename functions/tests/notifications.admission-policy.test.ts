import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH lane, finding 2.
 *
 * The admission claim used to fail OPEN for every notice: an unreadable receipt
 * store let every concurrent redelivery win, producing duplicate acoustic KOT
 * chimes AND duplicate customer "Order Confirmed!" pushes.
 *
 * The policy is now split by kind:
 *   - `kitchen_kot` stays fail-open (a duplicate ticket beats a missing one),
 *     deduped per process instance so a concurrent redelivery cannot double-chime;
 *   - `customer_confirmed` fails CLOSED and leaves an operator-visible snapshot.
 *
 * HONESTY LIMIT: in-process document store, mocked transport, no network.
 */
const h = vi.hoisted(() => {
  const state = { failTransactions: false, failSnapshots: false };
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

  const colRef = (path: string): any => ({
    doc: (id?: string) => {
      const docId = id || `mock_${Math.random().toString(36).slice(2, 8)}`;
      return docRef(`${path}/${docId}`, docId);
    },
    where: () => {
      const empty = { docs: [], size: 0, empty: true };
      const chain: any = {
        where: () => chain,
        limit: () => ({ get: async () => empty }),
        get: async () => empty,
      };
      return chain;
    },
  });

  const db: any = {
    collection: (name: string) => colRef(name),
    getAll: async (...refs: any[]) =>
      refs.map((ref: any) => ({ id: ref.id, exists: docs.has(ref.path), data: () => copy(docs.get(ref.path)) })),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      if (state.failTransactions) throw new Error("receipt store unavailable");
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data)),
        delete: (reference: any) => pending.push(() => docs.delete(reference.path)),
      });
      for (const write of pending) write();
      return result;
    },
  };

  return {
    state,
    docs,
    db,
    reset: () => {
      docs.clear();
      state.failTransactions = false;
      state.failSnapshots = false;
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
    return { successCount: tokens.length, failureCount: 0, prunedTokens: [] };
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
    // A snapshot store outage is not hypothetical: the real implementation
    // swallows its own write failure, which is why the admission arm now proves
    // delivery (`requireAlertDelivery`) and propagates when it cannot.
    if (h.state.failSnapshots) throw new Error("dev_error_snapshots unavailable");
    snapshots.push({ snapshot, opts });
    return "mock_snapshot";
  }),
}));

import { claimAdmissionNotice } from "../src/modules/notifications/admission";
import { onOrderCreatedNotificationTrigger } from "../src/modules/notifications/triggers";

const PLACED = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false };

const cashOrder = (orderId: string) => ({
  id: orderId,
  orderId,
  shortCode: "BG-POLICY",
  branchId: "branch_a",
  customerId: "cust_cash",
  userId: "cust_cash",
  fulfillment: "takeaway",
  status: PLACED,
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
  h.docs.set("users/cust_cash", { fcmTokens: ["tok_cash"] });
});

describe("admission claim policy when the receipt store is unreadable", () => {
  it("two concurrent announcements produce one KOT attempt, zero customer sends and one visible snapshot", async () => {
    h.state.failTransactions = true;
    const order = cashOrder("ord_policy_concurrent");

    await Promise.all([runCreateTrigger(order), runCreateTrigger(order)]);

    // Kitchen: fail-open, but deduped inside this process instance.
    expect(sends.staff).toHaveLength(1);
    expect(sends.staff[0].topic).toBe("branch_branch_a_orders");
    // Customer: fail-closed. Zero sends, and the miss is visible once (the
    // deterministic snapshot id makes the two attempts ONE row).
    expect(sends.customer).toHaveLength(0);
    const claimSnapshots = snapshots.filter(
      (entry) =>
        typeof entry.opts?.snapshotId === "string" &&
        entry.opts.snapshotId.startsWith("admission_claim_")
    );
    expect(claimSnapshots.length).toBeGreaterThan(0);
    expect(new Set(claimSnapshots.map((entry) => entry.opts.snapshotId)).size).toBe(1);
    expect(claimSnapshots[0].snapshot.message).toContain("fail closed");
  });

  it("a snapshot outage propagates instead of silently consuming the event", async () => {
    h.state.failTransactions = true;
    h.state.failSnapshots = true;

    await expect(
      runCreateTrigger(cashOrder("ord_policy_snapshot_down"))
    ).rejects.toBeTruthy();

    // The customer was not pushed and no receipt exists (store down), so a
    // rejection/redelivery is the ONLY thing standing between the miss and
    // silence.
    expect(sends.customer).toHaveLength(0);
    expect(sends.staff).toHaveLength(1);
  });

  it("a later (sequential) redelivery is still deduped for the kitchen chime", async () => {
    h.state.failTransactions = true;
    const order = cashOrder("ord_policy_sequential");

    await runCreateTrigger(order);
    await runCreateTrigger(order);

    expect(sends.staff).toHaveLength(1);
    expect(sends.customer).toHaveLength(0);
  });

  it("kitchen fails open and customer fails closed at the claim boundary", async () => {
    h.state.failTransactions = true;

    expect(await claimAdmissionNotice("ord_policy_direct", "kitchen_kot")).toBe(true);
    expect(await claimAdmissionNotice("ord_policy_direct", "kitchen_kot")).toBe(false);
    expect(await claimAdmissionNotice("ord_policy_direct", "customer_confirmed", { customerId: "c" })).toBe(
      false
    );
  });

  it("a working receipt store still admits exactly one send of each kind", async () => {
    const order = cashOrder("ord_policy_healthy");

    await runCreateTrigger(order);
    await runCreateTrigger(order);

    expect(sends.staff).toHaveLength(1);
    expect(sends.customer).toHaveLength(1);
    expect(
      h.docs.get("order_notification_receipts/ord_policy_healthy__customer_confirmed")?.sentAtMs
    ).toEqual(expect.any(Number));
  });
});
