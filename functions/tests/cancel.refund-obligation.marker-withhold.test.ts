/**
 * Regression: (1) a superseded_by_decision withdrawal must not overwrite a
 * live REFUNDING / claimed payment marker with WITHDRAWN, and (2) the
 * queue-failure catch must not stamp refundObligation PENDING when the
 * plan is ineligible (e.g. fully refunded) — that marker blocks payout forever.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/core/firebase", () => ({ db: {}, auth: {}, messaging: {} }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "err_test"),
  serviceError: (code: string, message: string) => Object.assign(new Error(message), { code }),
}));

import {
  ensureCancelledPaidRefundObligation,
  cancelRefundRequestId,
} from "../src/modules/orders/cancelRefundObligation";

const refundId = cancelRefundRequestId("ord_1");

const cancelled = (overrides: Record<string, any> = {}) => ({
  shortCode: "BG-77",
  branchId: "branch_a",
  customerId: "cust_1",
  status: { code: "CANCELLED", terminal: true },
  paymentChannel: "razorpay",
  payment: {
    status: "completed",
    method: "online",
    razorpayPaymentId: "pay_live_1",
    capturedAmountPaise: 45000,
  },
  ...overrides,
});

/** Minimal in-memory Firestore (terminal-markers suite fake shape). */
function makeDb(opts: { order?: any; refunds?: Record<string, any>; failTransaction?: boolean } = {}) {
  const orders = new Map<string, any>([["ord_1", opts.order ?? cancelled()]]);
  const refunds = new Map<string, any>(Object.entries(opts.refunds || {}));
  const fakeSnap = (data: any) => ({ exists: data !== undefined, data: () => data });

  const tx = {
    async get(ref: any) {
      if (ref && ref.query) {
        const store = ref.collection === "refunds" ? refunds : orders;
        const docs = [...store.entries()]
          .filter(([, v]) => v.orderId === ref.value)
          .slice(0, ref.cap ?? 10)
          .map(([id, v]) => ({ id, exists: true, data: () => v }));
        return { empty: docs.length === 0, docs, size: docs.length };
      }
      const store = ref.kind === "orders" ? orders : refunds;
      return fakeSnap(store.get(ref.id));
    },
    set(ref: any, data: any, setOpts?: any) {
      const store = ref.kind === "orders" ? orders : refunds;
      const prev = store.get(ref.id) || {};
      const isDelete = (v: any) =>
        v && typeof v === "object" && v.constructor && v.constructor.name === "DeleteTransform";
      const isPlain = (v: any) =>
        v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
      const apply = (previous: any, patch: any, merge: boolean): any => {
        const next = merge ? { ...(previous || {}) } : {};
        for (const [k, v] of Object.entries(patch)) {
          if (isDelete(v)) delete next[k];
          else if (isPlain(v)) next[k] = apply(merge ? next[k] : {}, v, merge);
          else next[k] = v;
        }
        return next;
      };
      store.set(ref.id, apply(prev, data, setOpts?.merge === true));
    },
  };

  const db: any = {
    collection(name: string) {
      if (name === "orders") {
        return {
          doc: (id: string) => ({
            kind: "orders",
            id,
            set: async (data: any, setOpts?: any) => {
              const prev = orders.get(id) || {};
              orders.set(id, setOpts?.merge ? { ...prev, ...data } : data);
            },
          }),
        };
      }
      if (name === "refunds") {
        const buildQuery = (value: string, cap: number) => ({
          collection: "refunds",
          query: true,
          value,
          cap,
          where: () => buildQuery(value, cap),
          limit: (n: number) => buildQuery(value, n),
        });
        return {
          doc: (id: string) => ({ kind: "refunds", id }),
          where: (_field: string, _op: string, value: string) => buildQuery(value, 10),
        };
      }
      return { doc: (id: string) => ({ kind: name, id }) };
    },
    async runTransaction(fn: any) {
      if (opts.failTransaction) throw new Error("transaction unavailable");
      return fn(tx);
    },
  };

  return { db, refunds, orders };
}

const machinePending = {
  id: refundId,
  orderId: "ord_1",
  status: "PENDING",
  ownership: "machine",
  amountPaise: 45000,
};
const decidedSibling = { id: "refund_pos_1", orderId: "ord_1", status: "APPROVED", amountPaise: 45000 };
const decidedRefunds = { [refundId]: machinePending, refund_pos_1: decidedSibling };

describe("decidedElsewhere withdrawal payment marker", () => {
  it("withholds WITHDRAWN over a live nested REFUNDING marker", async () => {
    const order = cancelled({
      payment: { razorpayPaymentId: "pay_live_1", capturedAmountPaise: 45000, refundStatus: "REFUNDING" },
    });
    const { db, refunds, orders } = makeDb({ order, refunds: decidedRefunds });

    const res = await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(res).toMatchObject({ created: false, reason: "existing_decision", existingRefundId: "refund_pos_1" });
    expect(refunds.get(refundId).status).toBe("WITHDRAWN");
    expect(refunds.get("refund_pos_1").status).toBe("APPROVED");
    expect(orders.get("ord_1").payment.refundStatus).toBe("REFUNDING");
    expect(orders.get("ord_1").payment.capturedAmountPaise).toBe(45000);
  });

  it("withholds WITHDRAWN when a live refund claim exists", async () => {
    const order = cancelled({
      payment: { razorpayPaymentId: "pay_live_1", capturedAmountPaise: 45000, refundStatus: "PENDING_APPROVAL" },
      refundActiveClaim: { requestId: "req_live_1", claimedAt: 123 },
    });
    const { db, refunds, orders } = makeDb({ order, refunds: decidedRefunds });

    await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(refunds.get(refundId).status).toBe("WITHDRAWN");
    expect(orders.get("ord_1").payment.refundStatus).toBe("PENDING_APPROVAL");
  });

  it("withholds WITHDRAWN over a top-level REFUNDING marker", async () => {
    const order = cancelled({
      refundStatus: "REFUNDING",
      payment: { razorpayPaymentId: "pay_live_1", capturedAmountPaise: 45000, refundStatus: "PENDING_APPROVAL" },
    });
    const { db, orders } = makeDb({ order, refunds: decidedRefunds });

    await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(orders.get("ord_1").payment.refundStatus).toBe("PENDING_APPROVAL");
    expect(orders.get("ord_1").refundStatus).toBe("REFUNDING");
  });

  it("still writes WITHDRAWN when no claim or REFUNDING marker is live", async () => {
    const order = cancelled({
      payment: { razorpayPaymentId: "pay_live_1", capturedAmountPaise: 45000, refundStatus: "PENDING_APPROVAL" },
    });
    const { db, refunds, orders } = makeDb({ order, refunds: decidedRefunds });

    await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(refunds.get(refundId).status).toBe("WITHDRAWN");
    expect(orders.get("ord_1").payment.refundStatus).toBe("WITHDRAWN");
  });
});

describe("queue-failure catch refundObligation stamp", () => {
  it("does not stamp PENDING when the plan is ineligible (fully refunded)", async () => {
    const order = cancelled({ refundedTotalPaise: 45000 });
    const { db, orders } = makeDb({ order, failTransaction: true });

    const res = await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(res).toEqual({ created: false, reason: "queue_failed" });
    expect(orders.get("ord_1").refundObligation).toBeUndefined();
  });

  it("still stamps PENDING when the plan is eligible", async () => {
    const order = cancelled();
    const { db, orders } = makeDb({ order, failTransaction: true });

    const res = await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(res).toEqual({ created: false, reason: "queue_failed" });
    expect(orders.get("ord_1").refundObligation).toMatchObject({
      status: "PENDING",
      refundId,
      amountPaise: 45000,
      paymentId: "pay_live_1",
    });
  });
});
