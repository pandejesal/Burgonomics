import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Expiry sweep vs live fulfilment: a PLACED unpaid order whose kitchen ticket
 * was already accepted by the POS, or whose rider was already assigned, must
 * NOT be cancelled by the sweep — and a capture the gateway reports must
 * leave a durable blocked-capture marker on the order, not only a snapshot.
 */
const { mockDb, savedDocs, control, snapshots } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const snapshots: any[] = [];
  const control = {
    razorpayPayments: {} as Record<string, any>,
    afterGatewayLookup: null as null | ((orderId: string) => void | Promise<void>),
  };

  const deepMerge = (base: any, patch: any): any => {
    const out = { ...(base || {}) };
    for (const [k, v] of Object.entries(patch)) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v) : v;
    }
    return out;
  };
  const mergeSet = (path: string, data: any) => {
    savedDocs[path] = deepMerge(savedDocs[path] || {}, data);
  };

  const makeRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      get: async () => ({
        exists: Boolean(savedDocs[path]),
        data: () => (savedDocs[path] ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined),
        ref,
      }),
      set: async (data: any, opts?: any) => {
        if (opts?.merge) mergeSet(path, data);
        else savedDocs[path] = { ...data };
      },
      update: async (data: any) => {
        if (!savedDocs[path]) throw new Error(`No document to update: ${path}`);
        mergeSet(path, data);
      },
      create: async (data: any) => {
        if (savedDocs[path]) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = { ...data };
      },
    };
    return ref;
  };

  const queryFor = (colName: string, field: string, op: string, value: any) => ({
    limit: () => ({
      get: async () => {
        const docs = Object.entries(savedDocs)
          .filter(([path]) => path.startsWith(`${colName}/`))
          .filter(([, data]) => {
            const nested = field.split(".").reduce((acc: any, key) => acc?.[key], data);
            return op === "in" ? Array.isArray(value) && value.includes(nested) : nested === value;
          })
          .map(([path, data]) => ({
            id: path.split("/")[1],
            ref: makeRef(colName, path.split("/")[1]),
            data: () => JSON.parse(JSON.stringify(data)),
          }));
        return { empty: docs.length === 0, docs };
      },
    }),
  });

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
      where: (field: string, op: string, value: any) => queryFor(colName, field, op, value),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      const writes: Array<{ path: string; data: any; merge: boolean }> = [];
      const result = await fn({
        get: async (ref: any) => ({
          exists: Boolean(savedDocs[ref.path]),
          data: () => JSON.parse(JSON.stringify(savedDocs[ref.path] || {})),
          ref,
        }),
        set: (ref: any, data: any, opts?: any) =>
          writes.push({ path: ref.path, data, merge: !!opts?.merge }),
        update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
      });
      for (const w of writes) {
        if (w.merge) mergeSet(w.path, w.data);
        else savedDocs[w.path] = { ...w.data };
      }
      return result;
    }),
  };

  return { mockDb, savedDocs, control, snapshots };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      fetchPayments: vi.fn(async (razorpayOrderId: string) => {
        const value = control.razorpayPayments[razorpayOrderId];
        if (value instanceof Error) throw value;
        return value ?? { items: [] };
      }),
    },
  }),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      snapshots.push(snapshot);
      return "snap_1";
    }),
  };
});

import {
  expireAbandonedUnpaidOrders,
  __setAfterGatewayLookupForTests,
  liveRiderOrKitchenAcceptanceReason,
} from "../src/modules/orders/expireUnpaidOrders";
import { bumpOrderStatus } from "../src/modules/orders/orderStatus";

const oldIso = new Date(Date.now() - 35 * 60_000).toISOString();

const abandoned = (id: string, over: Record<string, any> = {}) => ({
  id,
  createdAt: oldIso,
  placedAt: oldIso,
  customerId: "cust_1",
  userId: "cust_1",
  branchId: "branch_a",
  fulfillment: "delivery",
  pricing: { grandTotal: 250 },
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  payment: { method: "online", label: "Pay Online", status: "pending" },
  ...over,
});

/**
 * Lands `patch` on the order at the moment the cancel transaction starts —
 * i.e. AFTER the sweep's fresh re-read but BEFORE the transaction's snapshot
 * is taken. Only the in-transaction acceptanceGuard can refuse this cancel.
 */
const mutateInsideNextTransaction = (orderId: string, patch: Record<string, any>) => {
  const original = mockDb.runTransaction;
  mockDb.runTransaction = vi.fn(async (fn: any) => {
    mockDb.runTransaction = original;
    const path = `orders/${orderId}`;
    savedDocs[path] = { ...savedDocs[path], ...patch };
    return original(fn);
  });
};

const bindIntent = (orderId: string, razorpayOrderId: string) => {
  savedDocs[`payment_intents/intent_${orderId}`] = {
    orderId,
    razorpayOrderId,
    createdAtMs: Date.now() - 35 * 60_000,
  };
};

describe("expire sweep — live rider/kitchen acceptance refuses the cancel", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    snapshots.length = 0;
    control.razorpayPayments = {};
    control.afterGatewayLookup = null;
    __setAfterGatewayLookupForTests(async (orderId: string) => {
      const hook = control.afterGatewayLookup;
      if (hook) await hook(orderId);
    });
  });

  it("refuses a PLACED order whose KOT/POS ticket was already accepted", async () => {
    savedDocs["orders/ord_pos"] = abandoned("ord_pos", {
      petpoojaOrderId: "pos_123",
      kotPushedAt: oldIso,
    });
    bindIntent("ord_pos", "rzp_pos");
    control.razorpayPayments["rzp_pos"] = { items: [] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_pos"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAccepted).toBe(1);
    expect(
      snapshots.some((s) => /live rider\/kitchen acceptance/.test(String(s.message)))
    ).toBe(true);
  });

  it("refuses a PLACED order with an assigned rider (identity on the doc)", async () => {
    savedDocs["orders/ord_rider"] = abandoned("ord_rider", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "borzo_1",
      riderName: "Ravi Kumar",
      riderPhone: "9999999999",
    });
    bindIntent("ord_rider", "rzp_rider");
    control.razorpayPayments["rzp_rider"] = { items: [] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_rider"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAccepted).toBe(1);
  });

  it("interleaved: a rider assigned AFTER the gateway check still blocks the cancel", async () => {
    savedDocs["orders/ord_rider_race"] = abandoned("ord_rider_race");
    bindIntent("ord_rider_race", "rzp_rider_race");
    control.razorpayPayments["rzp_rider_race"] = { items: [] };
    control.afterGatewayLookup = async (orderId) => {
      if (orderId !== "ord_rider_race") return;
      savedDocs["orders/ord_rider_race"] = {
        ...savedDocs["orders/ord_rider_race"],
        deliveryStatus: "driver_allocated",
      };
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_rider_race"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAccepted).toBe(1);
  });

  it("interleaved: payment starting after the scan still blocks a no-intent draft cancel", async () => {
    savedDocs["orders/ord_draft_race"] = abandoned("ord_draft_race", {
      onlineDraft: {
        version: 1,
        source: "server_online_draft",
        orderId: "ord_draft_race",
        customerId: "cust_1",
        attemptId: "attempt_draft_race",
        requestHash: "hash",
        paymentStarted: false,
        createdAtMs: Date.now() - 35 * 60_000,
      },
    });
    // No intent at scan time; createPaymentOrder fences paymentStarted before
    // minting, so the fresh pre-cancel read must see the fence and refuse.
    control.afterGatewayLookup = async (orderId) => {
      if (orderId !== "ord_draft_race") return;
      savedDocs["orders/ord_draft_race"] = {
        ...savedDocs["orders/ord_draft_race"],
        onlineDraft: { ...savedDocs["orders/ord_draft_race"].onlineDraft, paymentStarted: true },
      };
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_draft_race"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(1);
  });

  it("interleaved: a KOT acceptance landing INSIDE the cancel transaction still blocks the cancel", async () => {
    savedDocs["orders/ord_kot_tx_race"] = abandoned("ord_kot_tx_race");
    bindIntent("ord_kot_tx_race", "rzp_kot_tx_race");
    control.razorpayPayments["rzp_kot_tx_race"] = { items: [] };
    mutateInsideNextTransaction("ord_kot_tx_race", {
      petpoojaOrderId: "pos_late",
      kotPushedAt: oldIso,
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_kot_tx_race"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAccepted).toBe(1);
    expect(stats.skippedUnknown).toBe(0);
    expect(stats.failed).toBe(0);
    // Acceptance refusal carries no capture, so no blocked-capture marker.
    expect(savedDocs["orders/ord_kot_tx_race"].unpaidExpiryBlockedCapture).toBeUndefined();
    expect(
      snapshots.some((s) => /live rider\/kitchen acceptance/.test(String(s.message)))
    ).toBe(true);
  });

  it("interleaved: an in-house (manual-branch) rider landing inside the transaction still blocks the cancel", async () => {
    savedDocs["orders/ord_manual_tx_race"] = abandoned("ord_manual_tx_race");
    bindIntent("ord_manual_tx_race", "rzp_manual_tx_race");
    control.razorpayPayments["rzp_manual_tx_race"] = { items: [] };
    mutateInsideNextTransaction("ord_manual_tx_race", {
      dispatchType: "manual_branch_terminal",
      deliveryStatus: "dispatched",
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_manual_tx_race"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAccepted).toBe(1);
    expect(stats.failed).toBe(0);
  });

  it("interleaved: a bare provider booking landing inside the transaction stays cancellable", async () => {
    savedDocs["orders/ord_provider_tx"] = abandoned("ord_provider_tx");
    bindIntent("ord_provider_tx", "rzp_provider_tx");
    control.razorpayPayments["rzp_provider_tx"] = { items: [] };
    mutateInsideNextTransaction("ord_provider_tx", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "borzo_late",
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_provider_tx"].status.code).toBe("CANCELLED");
    expect(stats.cancelled).toBe(1);
    expect(stats.skippedAccepted).toBe(0);
  });

  it("orderStatus: acceptanceGuard re-evaluates on the transactional snapshot and refuses with ORDER_ALREADY_ACCEPTED", async () => {
    savedDocs["orders/ord_guard"] = abandoned("ord_guard", { petpoojaOrderId: "pos_9" });

    await expect(
      bumpOrderStatus({
        orderId: "ord_guard",
        status: "cancelled",
        cancellationReason: "payment_not_completed",
        onlyIfUnpaid: true,
        acceptanceGuard: (fresh) => liveRiderOrKitchenAcceptanceReason(fresh),
      })
    ).rejects.toMatchObject({ code: "ORDER_ALREADY_ACCEPTED" });
    expect(savedDocs["orders/ord_guard"].status.code).toBe("PLACED");
  });

  it("stamps a durable blocked-capture marker when the gateway reports a capture", async () => {
    savedDocs["orders/ord_captured"] = abandoned("ord_captured");
    bindIntent("ord_captured", "rzp_captured");
    control.razorpayPayments["rzp_captured"] = {
      items: [{ id: "pay_captured", status: "captured" }],
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_captured"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAuthorized).toBe(1);
    expect(savedDocs["orders/ord_captured"].unpaidExpiryBlockedCapture).toMatchObject({
      razorpayOrderId: "rzp_captured",
      razorpayPaymentId: "pay_captured",
      gatewayStatus: "captured",
      source: "gateway_check",
    });
  });

  it("predicate: a bare booking with no rider identity is NOT live acceptance", () => {
    expect(
      liveRiderOrKitchenAcceptanceReason(
        abandoned("ord_booking", {
          deliveryStatus: "dispatched",
          dispatchProvider: "borzo",
          dispatchOrderId: "borzo_9",
        })
      )
    ).toBeNull();
    expect(liveRiderOrKitchenAcceptanceReason(abandoned("ord_plain"))).toBeNull();
  });
});
