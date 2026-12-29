import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Race / redelivery guards for generic customer status pushes and delivery-mirror pushes.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    const base = merge && docs.get(path) ? { ...docs.get(path) } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "__DELETE__") delete base[key];
      else base[key] = copy(value);
    }
    docs.set(path, base);
  };

  // Serialize transactions the way Firestore's optimistic concurrency does for
  // writers to the same document, so concurrent invocations genuinely race into
  // the transaction and exactly one observes the unclaimed ledger.
  let txChain: Promise<unknown> = Promise.resolve();
  const hooks = {
    beforeTransaction: null as null | (() => void),
    beforeUserGet: null as null | (() => Promise<void>),
  };

  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const self: any = {
      id,
      path,
      get: async () => {
        if (collection === "users" && hooks.beforeUserGet) {
          const hook = hooks.beforeUserGet;
          hooks.beforeUserGet = null;
          await hook();
        }
        return { exists: docs.has(path), id, ref: self, data: () => copy(docs.get(path)) };
      },
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      update: async (data: any) => apply(path, data, true),
      delete: async () => void docs.delete(path),
      collection: (sub: string) => ({ doc: () => ({ set: async () => undefined }) }),
    };
    return self;
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    getAll: async (...refs: any[]) =>
      refs.map((r) => ({ id: r.id, exists: docs.has(r.path), data: () => copy(docs.get(r.path)) })),
    runTransaction: (callback: (tx: any) => Promise<any>) => {
      const run = txChain.then(async () => {
        if (hooks.beforeTransaction) {
          const hook = hooks.beforeTransaction;
          hooks.beforeTransaction = null;
          hook();
        }
        const pending: Array<() => void> = [];
        const result = await callback({
          get: async (reference: any) => reference.get(),
          set: (reference: any, data: any, options?: { merge?: boolean }) =>
            pending.push(() => apply(reference.path, data, options?.merge)),
          update: (reference: any, data: any) =>
            pending.push(() => apply(reference.path, data, true)),
          delete: (reference: any) => pending.push(() => docs.delete(reference.path)),
        });
        for (const write of pending) write();
        return result;
      });
      txChain = run.catch(() => undefined);
      return run;
    },
  };

  return { docs, db, hooks, reset: () => { docs.clear(); txChain = Promise.resolve(); hooks.beforeTransaction = null; hooks.beforeUserGet = null; } };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "__DELETE__",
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

const sends = vi.hoisted(() => ({ customer: [] as any[], staff: [] as any[] }));
vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: vi.fn(async (message: any) => {
    sends.staff.push(message);
    return true;
  }),
  sendMulticastFcm: vi.fn(async (tokens: string[], payload: any, uid?: string) => {
    sends.customer.push({ tokens, payload, uid });
    return { successCount: 1, failureCount: 0, inboxPersisted: true };
  }),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  pushToCustomer: vi.fn(async () => undefined),
}));

vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForCashOrderOnAccept: vi.fn(async () => null),
  pushKotForServerCashOrderOnCreate: vi.fn(async () => null),
  pushOrderToPetpooja: vi.fn(async () => true),
  isCashOrPayAtStoreOrder: vi.fn(() => false),
  isCashKotAcceptTransition: vi.fn(() => false),
  isServerAuthorisedCashOrder: vi.fn(() => false),
}));

vi.mock("../src/modules/orders/cancelRefundObligation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/orders/cancelRefundObligation")>()),
  ensureCancelledPaidRefundObligation: vi.fn(async () => ({ created: false })),
  claimRefundReviewAlert: vi.fn(async () => ({ claimed: false, reason: "delivered" })),
  settleRefundReviewAlert: vi.fn(async () => undefined),
}));

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "snap"),
}));

import {
  handleOrderDeliveryMirrorChange,
  handleOrderStatusChanged,
} from "../src/modules/notifications/triggers";

const ORDER_ID = "ord_race_1";
const CUSTOMER = "cust_race_1";
const statusObj = (code: string, terminal = false) => ({
  code,
  label: code,
  kind: terminal ? "cancelled" : "in_progress",
  terminal,
});
const orderWith = (code: string, over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  customerId: CUSTOMER,
  branchId: "branch_a",
  shortCode: "BG-RACE",
  status: statusObj(code, code === "CANCELLED" || code === "DELIVERED"),
  payment: { method: "online", status: "completed" },
  paymentChannel: "razorpay",
  delivery: { provider: "porter", status: "pending" },
  ...over,
});

beforeEach(() => {
  h.reset();
  sends.customer.length = 0;
  sends.staff.length = 0;
  h.docs.set(`users/${CUSTOMER}`, { fcmTokens: ["tok_1"] });
});

describe("handleOrderStatusChanged fresh-status + atomic claim ledger", () => {
  it("keeps customerStatusNotifiedKey as a string and dedupes same-transition redelivery via ledger", async () => {
    const placed = orderWith("PLACED");
    const preparing = orderWith("PREPARING");
    h.docs.set(`orders/${ORDER_ID}`, preparing);

    await handleOrderStatusChanged(ORDER_ID, placed, preparing);
    await handleOrderStatusChanged(ORDER_ID, placed, preparing);

    expect(sends.customer).toHaveLength(1);
    const saved = h.docs.get(`orders/${ORDER_ID}`);
    expect(typeof saved.customerStatusNotifiedKey).toBe("string");
    expect(saved.customerStatusNotifiedKey).toBe("PLACED->PREPARING");
    expect(saved.customerStatusNotifiedKeys).toContain("PLACED->PREPARING");
  });

  it("suppresses an older PLACED->PREPARING redelivery after OUT_FOR_DELIVERY and never regresses the marker", async () => {
    const placed = orderWith("PLACED");
    const preparing = orderWith("PREPARING");
    const ready = orderWith("READY_FOR_PICKUP");
    const out = orderWith("OUT_FOR_DELIVERY");
    h.docs.set(`orders/${ORDER_ID}`, preparing);
    await handleOrderStatusChanged(ORDER_ID, placed, preparing);
    expect(sends.customer).toHaveLength(1);

    h.docs.set(`orders/${ORDER_ID}`, out);
    await handleOrderStatusChanged(ORDER_ID, ready, out);
    expect(sends.customer).toHaveLength(2);
    expect(h.docs.get(`orders/${ORDER_ID}`).customerStatusNotifiedKey).toBe("READY_FOR_PICKUP->OUT_FOR_DELIVERY");

    // Stale event arrives after newer status is committed.
    await handleOrderStatusChanged(ORDER_ID, placed, preparing);
    expect(sends.customer).toHaveLength(2);
    expect(h.docs.get(`orders/${ORDER_ID}`).customerStatusNotifiedKey).toBe("READY_FOR_PICKUP->OUT_FOR_DELIVERY");
  });

  it("lets exactly ONE concurrent invocation of the same transition send", async () => {
    const placed = orderWith("PLACED");
    const preparing = orderWith("PREPARING");
    h.docs.set(`orders/${ORDER_ID}`, preparing);

    await Promise.all([
      handleOrderStatusChanged(ORDER_ID, placed, preparing),
      handleOrderStatusChanged(ORDER_ID, placed, preparing),
      handleOrderStatusChanged(ORDER_ID, placed, preparing),
    ]);
    expect(sends.customer).toHaveLength(1);
  });

  it("suppresses OUT_FOR_DELIVERY when the order is cancelled while awaiting userDoc", async () => {
    const preparing = orderWith("PREPARING");
    const out = orderWith("OUT_FOR_DELIVERY");
    h.docs.set(`orders/${ORDER_ID}`, out);

    let signalUserRead!: () => void;
    const userReadStarted = new Promise<void>((resolve) => { signalUserRead = resolve; });
    let releaseUserRead!: () => void;
    const userReadGate = new Promise<void>((resolve) => { releaseUserRead = resolve; });
    h.hooks.beforeUserGet = async () => {
      signalUserRead();
      await userReadGate;
    };

    const pending = handleOrderStatusChanged(ORDER_ID, preparing, out);
    await userReadStarted;
    // Cancel commits while the handler is awaiting users/{customerId}.
    h.docs.set(`orders/${ORDER_ID}`, orderWith("CANCELLED"));
    releaseUserRead();
    await pending;

    expect(sends.customer).toHaveLength(0);
  });

  it("still notifies the customer when the fresh live status IS CANCELLED", async () => {
    const preparing = orderWith("PREPARING");
    const cancelled = orderWith("CANCELLED");
    h.docs.set(`orders/${ORDER_ID}`, cancelled);

    await handleOrderStatusChanged(ORDER_ID, preparing, cancelled);
    expect(sends.customer).toHaveLength(1);
    expect(sends.customer[0].payload.data.status).toBe("CANCELLED");
    expect(h.docs.get(`orders/${ORDER_ID}`).customerStatusNotifiedKey).toBe("PREPARING->CANCELLED");
  });
});

describe("handleOrderDeliveryMirrorChange terminal freshness guards", () => {
  it("skips when the fresh order doc is cancelled even though event after was live", async () => {
    const before = orderWith("PREPARING");
    const after = orderWith("PREPARING", { delivery: { provider: "porter", status: "rider_assigned" } });
    h.docs.set(`orders/${ORDER_ID}`, orderWith("CANCELLED", { delivery: { provider: "porter", status: "rider_assigned" } }));

    await handleOrderDeliveryMirrorChange(ORDER_ID, before, after);
    expect(sends.customer).toHaveLength(0);
  });

  it("claim transaction blocks a cancel committed between fresh pre-read and claim, without writing a claim marker", async () => {
    const before = orderWith("PREPARING");
    const after = orderWith("PREPARING", { delivery: { provider: "porter", status: "rider_assigned" } });
    h.docs.set(`orders/${ORDER_ID}`, after);
    // Fires inside runTransaction, before tx.get — i.e. after :1271 pre-read.
    h.hooks.beforeTransaction = () => {
      h.docs.set(`orders/${ORDER_ID}`, orderWith("CANCELLED"));
    };

    await handleOrderDeliveryMirrorChange(ORDER_ID, before, after);
    expect(sends.customer).toHaveLength(0);
    expect(h.docs.get(`orders/${ORDER_ID}`).orderNotificationMirrorClaim).toBeUndefined();
  });

  it("blocks a cancel committed while awaiting userDoc AFTER a successful mirror claim", async () => {
    const before = orderWith("PREPARING");
    const after = orderWith("PREPARING", { delivery: { provider: "porter", status: "rider_assigned" } });
    h.docs.set(`orders/${ORDER_ID}`, after);
    h.hooks.beforeUserGet = async () => {
      h.docs.set(`orders/${ORDER_ID}`, orderWith("CANCELLED"));
    };

    await handleOrderDeliveryMirrorChange(ORDER_ID, before, after);
    expect(sends.customer).toHaveLength(0);
  });
});
