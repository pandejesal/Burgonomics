/**
 * Staff-cancel wiring for the counter-UPI refund obligation.
 *
 * The notifications trigger can be deployed late, disabled, or lose an event;
 * the paid-cancel guarantee must still hold from the staff path itself. Both
 * paths call the same deterministic queue helper, so trigger + inline together
 * must converge on ONE human-review row and never rewrite a decision.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const snapshots: Array<Record<string, any>> = [];
  const fcm: Array<Record<string, any>> = [];

  const makeRef = (path: string, id: string): any => ({
    id,
    __path: path,
    get: vi.fn(async () => ({
      id,
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      ref: makeRef(path, id),
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
    }),
    update: vi.fn(async (data: any) => {
      if (savedDocs[path] === undefined) throw new Error(`No document to update: ${path}`);
      savedDocs[path] = { ...savedDocs[path], ...data };
    }),
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .filter((k) => {
                const actual = savedDocs[k]?.[field];
                if (op === "==") return actual === value;
                if (op === "<=") return Number(actual) <= Number(value);
                return false;
              })
              .slice(0, n)
              .map((k) => {
                const id = k.slice(col.length + 1);
                return { id, exists: true, data: () => savedDocs[k], ref: makeRef(k, id) };
              });
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };

  return { savedDocs, snapshots, fcm, mockDb };
});

const { savedDocs, snapshots, fcm, mockDb } = h;

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ms };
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

vi.mock("../src/modules/customers/customerCoins", () => ({
  restoreRedeemedCoins: vi.fn(async () => ({ restored: 0 })),
  adjustCustomerCoins: vi.fn(async () => ({})),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (s: any) => {
      snapshots.push(s);
      return "err_test";
    }),
  };
});

vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: vi.fn(async (message: any) => {
    fcm.push(message);
    return true;
  }),
  sendMulticastFcm: vi.fn(async () => ({ successCount: 1 })),
}));

vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForCashOrderOnAccept: vi.fn(async () => false),
  pushKotForServerCashOrderOnCreate: vi.fn(async () => false),
}));

vi.mock("../src/modules/petpooja/client", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, isPetpoojaEnabled: () => true };
});

import { bumpOrderStatus } from "../src/modules/orders/orderStatus";
import { handleOrderStatusChanged } from "../src/modules/notifications/triggers";

const ORDER = "ord_upi_staff";
const caller = { uid: "staff_1", role: "branch_staff", branchIds: ["b1"] };
const refundId = `refunds/refund_cancel_${ORDER}`;

function seedPaidCounterUpi() {
  const seed = {
    id: ORDER,
    branchId: "b1",
    customerId: "cust_walkin",
    shortCode: "BG-UPI",
    status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
    paymentMethod: "upi",
    paymentStatus: "completed",
    payment: { method: "upi", status: "completed" },
    counterUpiCollectedPaise: 10_900,
    receiptEvidence: {
      kind: "counter_upi",
      paise: 10_900,
      stampedAtMs: 1_700_000_000_000,
      by: "server",
    },
    settlementEffectiveAtMs: 1_700_000_000_000,
    petpoojaStatus: "not_applicable",
    petpoojaAcceptedNoId: false,
  };
  savedDocs[`branches/b1`] = { id: "b1", petpoojaStoreId: "31z58ciw0h" };
  savedDocs[`orders/${ORDER}`] = seed;
  return seed;
}

const refundPaths = () => Object.keys(savedDocs).filter((key) => key.startsWith("refunds/"));

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  fcm.length = 0;
  snapshots.length = 0;
});

describe("counter-UPI cancel refund obligation — staff path + trigger", () => {
  it("queues exactly one counter return row; the trigger replay converges on it", async () => {
    const before = seedPaidCounterUpi();
    // The Firestore event the trigger sees: the status transition, BEFORE the
    // post-commit queue write below.
    const triggerAfter = {
      ...before,
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    };

    const result: any = await bumpOrderStatus({
      orderId: ORDER,
      status: "cancelled",
      caller,
    });
    expect(result.status).toMatchObject({ code: "CANCELLED", terminal: true });

    expect(refundPaths()).toEqual([refundId]);
    const row = savedDocs[refundId];
    expect(row).toMatchObject({
      id: `refund_cancel_${ORDER}`,
      orderId: ORDER,
      status: "PENDING",
      ownership: "machine",
      channel: "counter_upi",
      settlementMethod: "counter_upi",
      gatewayStatus: "awaiting_counter_return",
      amountPaise: 10_900,
      capturedPaise: 10_900,
      detail: expect.stringContaining("return at the counter (UPI)"),
    });
    // NO gateway identity anywhere — an invented one would unlock a payout.
    expect(row.paymentId).toBeUndefined();
    expect(row.razorpayPaymentId).toBeUndefined();
    expect(row.gatewayPaymentId).toBeUndefined();
    expect(row.counterUpiEvidence).toMatchObject({
      kind: "counter_upi",
      paise: 10_900,
      by: "server",
    });
    expect(savedDocs[`orders/${ORDER}`].payment.refundStatus).toBe("PENDING_APPROVAL");

    await handleOrderStatusChanged(ORDER, before, triggerAfter);

    expect(refundPaths()).toEqual([refundId]);
    expect(savedDocs[refundId]).toMatchObject({
      status: "PENDING",
      amountPaise: 10_900,
      ownership: "machine",
      channel: "counter_upi",
      gatewayStatus: "awaiting_counter_return",
    });
  });

  it("never overwrites a human decision made between the two paths", async () => {
    const before = seedPaidCounterUpi();
    const triggerAfter = {
      ...before,
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    };

    await bumpOrderStatus({ orderId: ORDER, status: "cancelled", caller });
    const decided = {
      status: "APPROVED",
      amountPaise: 1,
      disposition: { decision: "approved", decidedBy: "staff", decidedAt: "TS" },
    };
    Object.assign(savedDocs[refundId], decided);

    await handleOrderStatusChanged(ORDER, before, triggerAfter);

    expect(refundPaths()).toEqual([refundId]);
    expect(savedDocs[refundId]).toMatchObject(decided);
    expect(savedDocs[refundId].channel).toBe("counter_upi");
  });
});
