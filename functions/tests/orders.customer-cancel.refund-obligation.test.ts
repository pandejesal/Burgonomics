import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * MONEY — a PAID customer cancellation must ALWAYS leave a refund obligation.
 *
 * `cancelOrderAsCustomer` lets a customer cancel a CONFIRMED (captured) order.
 * The refund review row used to be created only by the `orders/{id}` update
 * trigger. That trigger is a second hop: if it is not deployed yet, loses its
 * event, or the process dies, the order is cancelled — food stops, money stays.
 *
 * The guarantee now lives in the cancel flow itself (post-commit, idempotent,
 * deterministic row id), and the trigger stays as a convergent second writer.
 * These tests drive the REAL cancel and the REAL obligation transaction; only
 * the provider side effects are stubbed.
 */

const { savedDocs, mockDb, updateCount } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const updateCount = { value: 0 };

  const mergeInto = (path: string, data: any) => {
    savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
  };

  const makeRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
        id,
        exists: savedDocs[path] !== undefined,
        data: () => (savedDocs[path] === undefined ? undefined : savedDocs[path]),
      }),
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      },
      update: async (data: any) => {
        updateCount.value += 1;
        if (savedDocs[path] === undefined) throw new Error(`No document to update: ${path}`);
        mergeInto(path, data);
      },
      create: async (data: any) => {
        if (savedDocs[path] !== undefined) {
          const err: any = new Error("ALREADY_EXISTS");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = { ...data };
      },
    };
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(col, id),
      // The obligation transaction reads every sibling refund row for the order.
      where: (field: string, _op: string, value: any) => ({
        limit: () => ({
          get: async () => {
            const docs = Object.entries(savedDocs)
              .filter(([path]) => path.startsWith(`${col}/`))
              .filter(([, data]) => data?.[field] === value)
              .map(([path, data]) => ({
                id: path.slice(col.length + 1),
                data: () => data,
                ref: makeRef(col, path.slice(col.length + 1)),
              }));
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: async (fn: any) => {
      const writes: Array<{ path: string; data: any; merge: boolean }> = [];
      const result = await fn({
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) =>
          writes.push({ path: ref.path, data, merge: opts?.merge !== false }),
        update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
      });
      for (const w of writes) {
        savedDocs[w.path] = w.merge
          ? { ...(savedDocs[w.path] || {}), ...w.data }
          : { ...w.data };
      }
      return result;
    },
  };

  return { savedDocs, mockDb, updateCount };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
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

// The provider/coin side effects are not what this guarantee is about.
vi.mock("../src/modules/orders/cancelSideEffects", () => ({
  applyCancelSideEffects: vi.fn(async () => ({
    providerCancelAttempted: false,
    coinsRestored: "noop",
  })),
}));

import { cancelOrderAsCustomer } from "../src/modules/orders/customerCancel";

/** A captured CONFIRMED order. Capture truth is NESTED only (no dotted alias). */
const paidConfirmed = (id: string, over: Record<string, any> = {}) => ({
  id,
  customerId: "cust_a",
  userId: "cust_a",
  branchId: "branch_a",
  fulfillment: "takeaway",
  status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
  deliveryStatus: "pending",
  paymentStatus: "completed",
  // Server-written channel marker; a client cannot write this.
  paymentChannel: "razorpay",
  pricing: { grandTotal: 250 },
  payment: {
    method: "online",
    status: "completed",
    razorpayPaymentId: "pay_paid_1",
    razorpayOrderId: "rzp_paid_1",
    capturedAmountPaise: 25000,
  },
  ...over,
});

const refundRows = () =>
  Object.entries(savedDocs).filter(([path]) => path.startsWith("refunds/"));

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  updateCount.value = 0;
});

describe("customer cancel of a PAID order leaves a durable refund obligation", () => {
  it("cancels a captured CONFIRMED order AND queues exactly one PENDING refund row", async () => {
    savedDocs["orders/ord_paid"] = paidConfirmed("ord_paid");

    const result = await cancelOrderAsCustomer({
      orderId: "ord_paid",
      uid: "cust_a",
      reason: "changed mind",
    });

    expect(result).toMatchObject({ orderId: "ord_paid", alreadyCancelled: false });

    const order = savedDocs["orders/ord_paid"];
    expect(order.status).toMatchObject({ code: "CANCELLED", terminal: true });
    // The pre-acceptance state is recorded server-side (money rule input).
    expect(order.cancelledFromStatus).toBe("CONFIRMED");

    const rows = refundRows();
    expect(rows).toHaveLength(1);
    const [rowPath, row] = rows[0];
    expect(rowPath).toBe("refunds/refund_cancel_ord_paid");
    expect(row).toMatchObject({
      id: "refund_cancel_ord_paid",
      orderId: "ord_paid",
      paymentId: "pay_paid_1",
      razorpayPaymentId: "pay_paid_1",
      branchId: "branch_a",
      // The amount comes from the NESTED captured truth, not a client total.
      amountPaise: 25000,
      capturedPaise: 25000,
      alreadyRefundedPaise: 0,
      status: "PENDING",
      source: "order_cancel",
      ownership: "machine",
      currency: "INR",
    });
    expect(order.refundObligation).toMatchObject({
      status: "QUEUED",
      refundId: "refund_cancel_ord_paid",
      amountPaise: 25000,
    });
    expect(order.payment.refundStatus).toBe("PENDING_APPROVAL");
  });

  it("is idempotent: a retried cancel never cuts a second refund row", async () => {
    savedDocs["orders/ord_paid"] = paidConfirmed("ord_paid");
    await cancelOrderAsCustomer({ orderId: "ord_paid", uid: "cust_a" });
    const retry = await cancelOrderAsCustomer({ orderId: "ord_paid", uid: "cust_a" });

    expect(retry.alreadyCancelled).toBe(true);
    expect(refundRows()).toHaveLength(1);
    expect(savedDocs["refunds/refund_cancel_ord_paid"].status).toBe("PENDING");
  });

  it("reads a DOTTED-ONLY capture shape just as reliably", async () => {
    // Legacy/merge writers stored the truth as literal dotted keys with no
    // nested `payment` map. The guarantee must not depend on the shape.
    savedDocs["orders/ord_dotted"] = {
      id: "ord_dotted",
      customerId: "cust_a",
      userId: "cust_a",
      branchId: "branch_a",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      paymentStatus: "completed",
      paymentChannel: "razorpay",
      pricing: { grandTotal: 250 },
      "payment.razorpayPaymentId": "pay_dotted_1",
      "payment.capturedAmountPaise": 25000,
    };

    await cancelOrderAsCustomer({ orderId: "ord_dotted", uid: "cust_a" });

    const rows = refundRows();
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toMatchObject({
      orderId: "ord_dotted",
      paymentId: "pay_dotted_1",
      amountPaise: 25000,
      status: "PENDING",
    });
  });

  it("queues NOTHING for an unpaid cancellation (no money was captured)", async () => {
    savedDocs["orders/ord_unpaid"] = paidConfirmed("ord_unpaid", {
      paymentStatus: "pending",
      paymentChannel: undefined,
      payment: { method: "online", status: "pending" },
    });

    const result = await cancelOrderAsCustomer({ orderId: "ord_unpaid", uid: "cust_a" });
    expect(result.alreadyCancelled).toBe(false);
    expect(refundRows()).toHaveLength(0);
    expect(savedDocs["orders/ord_unpaid"].refundObligation).toBeUndefined();
  });
});
