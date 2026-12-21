/**
 * The staff cancel-and-refund action sends `cancel_refund_<orderId>`, while the
 * durable review row it leaves behind is the deterministic cancel obligation
 * `refunds/refund_cancel_<orderId>` (ensureCancelledPaidRefundObligation). The
 * release routine used to derive an operator row only from `refundreq_` keys,
 * so a successful gateway refund left that row PENDING: the Refunds console
 * kept offering a payout that had already happened and
 * assertNoNonTerminalRefundsForBranchMonth kept blocking the branch.
 *
 * These tests pin the reconciliation on the REAL `autoRefund` path, in the SAME
 * completion transaction: only a PENDING row naming this order and payment is
 * closed, exactly once, and every other row/state is left untouched.
 *
 * Harness: in-memory Firestore fake with faithful recursive-merge semantics
 * (shared shape with refund.completion-row.edges.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const isPlain = (value: any) => !!value && typeof value === "object" && !Array.isArray(value);
  const mergeInto = (target: any, patch: any): any => {
    const out: any = isPlain(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === "MOCK_DELETE") {
        delete out[key];
        continue;
      }
      out[key] = isPlain(value) ? mergeInto(out[key], value) : value;
    }
    return out;
  };
  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => clone(savedDocs[`${colName}/${docId}`]) || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const p = `${colName}/${docId}`;
      savedDocs[p] = clone(
        options?.merge && savedDocs[p] ? mergeInto(savedDocs[p], data) : mergeInto(undefined, data)
      );
    }),
  });
  const mockDb: any = {
    collection: (colName: string) => ({ doc: (docId: string) => docRef(colName, docId) }),
    runTransaction: vi.fn(async (fn: any) => {
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, options?: any) => ref.set(data, options),
        update: (ref: any, data: any) => ref.set(data, { merge: true }),
      };
      return fn(tx);
    }),
  };
  return { mockDb, savedDocs };
});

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
      firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(), apps: [{ name: "mock" }],
    },
    firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(), apps: [{ name: "mock" }],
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

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "mock_snapshot"),
}));

import {
  autoRefund,
  cancelRefundRowIdForRequest,
  __setRefundPostForTests,
} from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const BRANCH = "branch_a";
const staff = {
  uid: "staff_1",
  email: "staff@burgonomics.test",
  role: "branch_staff",
  branchIds: [BRANCH],
};

const ORDER = "ord_cancel_1";
const PAYMENT = "pay_cancel_1";
const CANCEL_KEY = `cancel_refund_${ORDER}`;
const ROW_PATH = `refunds/refund_cancel_${ORDER}`;

const clone = (value: any) => JSON.parse(JSON.stringify(value));

function seedOrder(orderId = ORDER, paymentId = PAYMENT) {
  savedDocs[`orders/${orderId}`] = {
    id: orderId,
    branchId: BRANCH,
    payment: { razorpayPaymentId: paymentId, capturedAmountPaise: 50000 },
    pricing: { grandTotal: 500 },
  };
}

function seedCancelRow(over: Record<string, any> = {}) {
  savedDocs[ROW_PATH] = {
    id: `refund_cancel_${ORDER}`,
    orderId: ORDER,
    paymentId: PAYMENT,
    razorpayPaymentId: PAYMENT,
    branchId: BRANCH,
    amountPaise: 50000,
    capturedPaise: 50000,
    alreadyRefundedPaise: 0,
    currency: "INR",
    reason: "ORDER_CANCELLED_AFTER_PAYMENT",
    detail: "Order cancelled after a server-confirmed Razorpay capture — refund awaits staff approval.",
    status: "PENDING",
    source: "order_cancel",
    ownership: "machine",
    processedBy: null,
    gatewayStatus: "awaiting_approval",
    alertAttempts: 0,
    createdAt: "CREATED_TS",
    updatedAt: "CREATED_TS",
    ...over,
  };
}

describe("cancel-and-refund release reconciles the deterministic obligation row", () => {
  let prevMock: boolean;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.paymentGateway;
    config.mock.paymentGateway = true;
  });

  afterEach(() => {
    config.mock.paymentGateway = prevMock;
    __setRefundPostForTests(null);
    vi.restoreAllMocks();
  });

  it("derives the obligation row only from a cancel key that names this order", () => {
    expect(cancelRefundRowIdForRequest(CANCEL_KEY, ORDER)).toBe(`refund_cancel_${ORDER}`);
    // A foreign order's key never addresses this order's row.
    expect(cancelRefundRowIdForRequest("cancel_refund_ord_other", ORDER)).toBe("");
    // Other partner identities are not cancel obligations.
    expect(cancelRefundRowIdForRequest(`refundreq_refund_cancel_${ORDER}`, ORDER)).toBe("");
    expect(cancelRefundRowIdForRequest(`ops_refund_${ORDER}_100`, ORDER)).toBe("");
    expect(cancelRefundRowIdForRequest(undefined, ORDER)).toBe("");
  });

  it("closes the PENDING obligation row for the same order and payment", async () => {
    seedOrder();
    seedCancelRow();
    // A second order's row must never be touched by this refund.
    savedDocs["refunds/refund_cancel_ord_other"] = {
      id: "refund_cancel_ord_other",
      orderId: "ord_other",
      paymentId: "pay_other",
      razorpayPaymentId: "pay_other",
      status: "PENDING",
      amountPaise: 7000,
    };
    const otherBefore = clone(savedDocs["refunds/refund_cancel_ord_other"]);

    const res: any = await autoRefund(
      {
        orderId: ORDER,
        razorpayPaymentId: PAYMENT,
        amountRupees: 500,
        reason: "Cancelled (test)",
        refundRequestId: CANCEL_KEY,
      },
      staff
    );

    expect(savedDocs[ROW_PATH]).toMatchObject({
      status: "COMPLETED",
      gatewayStatus: "processed",
      gatewayRefundId: res.id,
      refundId: res.id,
      settledPaise: 50000,
      processedBy: "staff@burgonomics.test",
    });
    // The queue's own identity fields survive the completion.
    expect(savedDocs[ROW_PATH]).toMatchObject({
      id: `refund_cancel_${ORDER}`,
      orderId: ORDER,
      paymentId: PAYMENT,
      ownership: "machine",
      source: "order_cancel",
      amountPaise: 50000,
    });
    expect(savedDocs["refunds/refund_cancel_ord_other"]).toEqual(otherBefore);

    const order = savedDocs[`orders/${ORDER}`];
    expect(order.refundObligation).toMatchObject({
      status: "SETTLED",
      settledRefundId: res.id,
    });
    expect(order.payment.refundStatus).toBe("refunded");
    expect(order.refundedTotalPaise).toBe(50000);
  });

  it("never closes a row that names a different payment", async () => {
    seedOrder();
    seedCancelRow({ paymentId: "pay_other", razorpayPaymentId: "pay_other" });
    const before = clone(savedDocs[ROW_PATH]);

    await autoRefund({
      orderId: ORDER,
      razorpayPaymentId: PAYMENT,
      amountRupees: 100,
      reason: "Cancelled (test)",
      refundRequestId: CANCEL_KEY,
    }, staff);

    expect(savedDocs[ROW_PATH]).toEqual(before);
    // The money itself is still recorded on the order.
    expect(savedDocs[`orders/${ORDER}`].refundedTotalPaise).toBe(10000);
  });

  it("never rewrites an already-terminal obligation row", async () => {
    seedOrder();
    seedCancelRow({
      status: "COMPLETED",
      gatewayStatus: "processed",
      gatewayRefundId: "rfnd_earlier",
      refundId: "rfnd_earlier",
      settledPaise: 10000,
      processedBy: "prior@burgonomics.test",
      completedAt: "PRIOR_TS",
    });
    const before = clone(savedDocs[ROW_PATH]);

    await autoRefund({
      orderId: ORDER,
      razorpayPaymentId: PAYMENT,
      amountRupees: 100,
      reason: "Cancelled (test)",
      refundRequestId: CANCEL_KEY,
    }, staff);

    expect(savedDocs[ROW_PATH]).toEqual(before);
  });

  it("never rewrites a human decision on the obligation row", async () => {
    seedOrder();
    seedCancelRow({
      status: "REJECTED",
      disposition: { decision: "rejected", reason: "already returned at counter", decidedBy: "staff_qa" },
    });
    const before = clone(savedDocs[ROW_PATH]);

    await autoRefund({
      orderId: ORDER,
      razorpayPaymentId: PAYMENT,
      amountRupees: 100,
      reason: "Cancelled (test)",
      refundRequestId: CANCEL_KEY,
    }, staff);

    expect(savedDocs[ROW_PATH]).toEqual(before);
    expect(savedDocs[ROW_PATH].refundAfterDecision).toBeUndefined();
  });

  it("idempotent replay leaves the completed row byte-identical", async () => {
    seedOrder();
    seedCancelRow();

    const first: any = await autoRefund({
      orderId: ORDER,
      razorpayPaymentId: PAYMENT,
      amountRupees: 500,
      reason: "Cancelled (test)",
      refundRequestId: CANCEL_KEY,
    }, staff);
    const settled = clone(savedDocs[ROW_PATH]);
    expect(settled.status).toBe("COMPLETED");

    const replay: any = await autoRefund({
      orderId: ORDER,
      razorpayPaymentId: PAYMENT,
      amountRupees: 500,
      reason: "Cancelled (test)",
      refundRequestId: CANCEL_KEY,
    }, staff);

    expect(replay.reused).toBe(true);
    expect(replay.id).toBe(first.id);
    expect(savedDocs[ROW_PATH]).toEqual(settled);
    expect(Object.keys(savedDocs[`orders/${ORDER}`].refundLedger)).toHaveLength(1);
  });

  it("keeps the row PENDING when the gateway only ACCEPTS the refund", async () => {
    config.mock.paymentGateway = false;
    __setRefundPostForTests(async (paymentId: string, _body: any, _key: string) => ({
      id: "rfnd_pending_1",
      payment_id: paymentId,
      amount: 50000,
      status: "pending",
    }));
    seedOrder();
    seedCancelRow();
    const before = clone(savedDocs[ROW_PATH]);

    const res: any = await autoRefund({
      orderId: ORDER,
      razorpayPaymentId: PAYMENT,
      amountRupees: 500,
      reason: "Cancelled (test)",
      refundRequestId: CANCEL_KEY,
    }, staff);

    expect(res.id).toBe("rfnd_pending_1");
    // Not half-closed: the row is still the actionable PENDING review request
    // (no webhook lane correlates a cancel key back to this row).
    expect(savedDocs[ROW_PATH]).toEqual(before);
    expect(savedDocs[`orders/${ORDER}`].refundObligation.status).toBe("IN_FLIGHT");
  });

  it("keeps completing refundreq_ rows (existing terminal contract)", async () => {
    seedOrder("ord_rq", "pay_rq");
    savedDocs["refunds/row_rq"] = {
      id: "row_rq",
      orderId: "ord_rq",
      status: "PENDING",
      amountPaise: 10000,
      ownership: "machine",
    };

    await autoRefund({
      orderId: "ord_rq",
      razorpayPaymentId: "pay_rq",
      amountRupees: 100,
      refundRequestId: "refundreq_row_rq",
    }, staff);

    expect(savedDocs["refunds/row_rq"]).toMatchObject({
      status: "COMPLETED",
      gatewayStatus: "processed",
      settledPaise: 10000,
      processedBy: "staff@burgonomics.test",
    });
  });
});
