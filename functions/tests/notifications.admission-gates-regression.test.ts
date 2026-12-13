import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: (1) the delivery-mirror handler skipped the notifiable-customer
 * gate and only recognised terminal orders in canonical object form;
 * (2) the stale-lease sweep re-leased terminal kitchen receipts forever
 * (eventually false-parking them) and could re-send a customer confirmation
 * for an order that had since gone terminal.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const copy = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));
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
      get: async () => ({
        exists: docs.has(path),
        id,
        ref: self,
        data: () => copy(docs.get(path)),
      }),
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
  const query = (
    prefix: string,
    clauses: Array<{ field: string; op: string; value: any }>,
    max?: number
  ) => {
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
      refs.map((ref: any) => ({
        id: ref.id,
        exists: docs.has(ref.path),
        data: () => copy(docs.get(ref.path)),
      })),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() =>
            options?.merge
              ? apply(reference.path, data)
              : docs.set(reference.path, copy(data))
          ),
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
    default: {
      firestore,
      auth: () => ({}),
      messaging: () => ({}),
      initializeApp: () => undefined,
      apps: [{ name: "mock" }],
    },
    firestore,
    auth: () => ({}),
    messaging: () => ({}),
    initializeApp: () => undefined,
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

vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: vi.fn(async (message: any) => {
    sends.staff.push(message);
    return true;
  }),
  sendMulticastFcm: vi.fn(async (tokens: string[], payload: any, uid?: string) => {
    sends.customer.push({ tokens, payload, uid });
    return { successCount: 1, failureCount: 0, prunedTokens: [], inboxPersisted: true };
  }),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  pushToCustomer: vi.fn(async () => undefined),
}));

vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForServerCashOrderOnCreate: vi.fn(async () => null),
  pushKotForCashOrderOnAccept: vi.fn(async () => null),
  pushOrderToPetpooja: vi.fn(async () => true),
}));

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
    snapshots.push({ snapshot, opts });
    return "mock_snapshot";
  }),
}));

import {
  handleOrderDeliveryMirrorChange,
  sweepStaleAdmissionReceipts,
} from "../src/modules/notifications/triggers";
import { sendFcmMessage, sendMulticastFcm } from "../src/modules/notifications/fcmClient";

const NOW = 1_800_000_000_000;
const CUSTOMER = "cust_gate_1";

const mirrorOrder = (over: Record<string, any> = {}) => ({
  id: "ord_gate_1",
  customerId: CUSTOMER,
  branchId: "branch_a",
  shortCode: "BG-GATE",
  status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
  delivery: { provider: "porter", providerOrderId: "POR-1", status: "pending" },
  ...over,
});

function staleReceipt(kind: "customer_confirmed" | "kitchen_kot", orderId: string) {
  return {
    orderId,
    kind,
    customerId: CUSTOMER,
    claimedAtMs: NOW - 20 * 60 * 1000,
    leaseUntilMs: NOW - 60 * 1000,
    attempts: 0,
  };
}

beforeEach(() => {
  h.reset();
  sends.staff.length = 0;
  sends.customer.length = 0;
  snapshots.length = 0;
  vi.mocked(sendFcmMessage).mockClear();
  vi.mocked(sendMulticastFcm).mockClear();
  h.docs.set(`users/${CUSTOMER}`, { fcmTokens: ["tok_gate"] });
  h.docs.set("users/cust_walkin", { fcmTokens: ["tok_walkin"] });
});

describe("delivery-mirror admission gate", () => {
  it("stays silent for the walk-in sentinel (no customer account)", async () => {
    const before = mirrorOrder();
    const after = mirrorOrder({
      customerId: "cust_walkin",
      delivery: { provider: "porter", providerOrderId: "POR-1", status: "rider_assigned" },
    });
    h.docs.set("orders/ord_gate_1", after);

    await handleOrderDeliveryMirrorChange("ord_gate_1", before, after);
    expect(sends.customer).toHaveLength(0);
  });

  it("stays silent for a code-only DELIVERED status (no terminal flag/kind)", async () => {
    const before = mirrorOrder();
    const after = mirrorOrder({
      status: { code: "DELIVERED" },
      delivery: { provider: "porter", providerOrderId: "POR-1", status: "rider_assigned" },
    });
    h.docs.set("orders/ord_gate_1", after);

    await handleOrderDeliveryMirrorChange("ord_gate_1", before, after);
    expect(sends.customer).toHaveLength(0);
  });

  it("still pushes once for a real customer on a live order", async () => {
    const before = mirrorOrder();
    const after = mirrorOrder({
      delivery: { provider: "porter", providerOrderId: "POR-1", status: "rider_assigned" },
    });
    h.docs.set("orders/ord_gate_1", after);

    await handleOrderDeliveryMirrorChange("ord_gate_1", before, after);
    expect(sends.customer).toHaveLength(1);
    expect(sends.customer[0].uid).toBe(CUSTOMER);
  });
});

describe("stale-lease sweep terminal admission", () => {
  it("closes a terminal kitchen receipt instead of re-leasing it", async () => {
    const order = {
      ...mirrorOrder(),
      id: "ord_term_k",
      status: { code: "CANCELLED", terminal: true },
    };
    h.docs.set("orders/ord_term_k", order);
    h.docs.set(
      "order_notification_receipts/ord_term_k__kitchen_kot",
      staleReceipt("kitchen_kot", "ord_term_k")
    );

    const result = await sweepStaleAdmissionReceipts({ now: NOW });
    expect(result).toMatchObject({ resent: 0, recovered: 1, failed: 0, parked: 0 });
    expect(sends.staff).toHaveLength(0);
    const receipt = h.docs.get("order_notification_receipts/ord_term_k__kitchen_kot");
    expect(receipt.deliveredVia).toBe("terminal_order");
    expect(receipt.sentAtMs).toEqual(expect.any(Number));
    expect(receipt.leaseUntilMs).toBeUndefined();
  });

  it("never re-sends a customer confirmation for a terminal order", async () => {
    const order = {
      ...mirrorOrder(),
      id: "ord_term_c",
      status: "DELIVERED",
    };
    h.docs.set("orders/ord_term_c", order);
    h.docs.set(
      "order_notification_receipts/ord_term_c__customer_confirmed",
      staleReceipt("customer_confirmed", "ord_term_c")
    );

    const result = await sweepStaleAdmissionReceipts({ now: NOW });
    expect(result).toMatchObject({ resent: 0, recovered: 1, failed: 0, parked: 0 });
    expect(sends.customer).toHaveLength(0);
    const receipt = h.docs.get("order_notification_receipts/ord_term_c__customer_confirmed");
    expect(receipt.deliveredVia).toBe("terminal_order");
    expect(receipt.sentAtMs).toEqual(expect.any(Number));
  });
});
