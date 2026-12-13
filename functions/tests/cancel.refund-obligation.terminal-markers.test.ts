/**
 * Terminal-marker healing regressions for cancelRefundObligation.
 *
 * payoutService blocks branch payout on payment.refundStatus
 * PENDING_APPROVAL/PENDING/REFUNDING and refundObligation QUEUED/PENDING/
 * IN_FLIGHT. A terminal refunds row (REJECTED/WITHDRAWN/FAILED) whose
 * disposition writer left those markers behind must heal them on replay —
 * but each marker only on its own staleness: healing a stale payment marker
 * must never clobber a live IN_FLIGHT obligation, and healing a stale
 * obligation must never clobber a REFUNDING payment marker (money moving
 * for another refund).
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

/** Minimal in-memory Firestore: recursive merge, query by orderId (edges-suite fake shape). */
function makeDb(opts: { order?: any; refunds?: Record<string, any> } = {}) {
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
      return fn(tx);
    },
  };

  return { db, refunds, orders };
}

const terminalRow = (status: string) => ({
  id: refundId,
  orderId: "ord_1",
  status,
  ownership: "machine",
  amountPaise: 45000,
});

describe("terminal marker healing (independent per marker)", () => {
  it("heals a payout-blocking payment PENDING marker on a REJECTED row", async () => {
    const order = cancelled({
      payment: {
        razorpayPaymentId: "pay_live_1",
        capturedAmountPaise: 45000,
        refundStatus: "PENDING",
      },
      refundObligation: { status: "REJECTED", refundId },
    });
    const { db, refunds, orders } = makeDb({ order, refunds: { [refundId]: terminalRow("REJECTED") } });

    const res = await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(res.reason).toBe("already_queued");
    expect(refunds.get(refundId).status).toBe("REJECTED");
    expect(orders.get("ord_1").payment.refundStatus).toBe("REJECTED");
    expect(orders.get("ord_1").payment.capturedAmountPaise).toBe(45000);
    expect(orders.get("ord_1").refundObligation).toMatchObject({ status: "REJECTED", refundId });
  });

  it("heals the payment marker without clobbering a live IN_FLIGHT obligation", async () => {
    const order = cancelled({
      payment: {
        razorpayPaymentId: "pay_live_1",
        capturedAmountPaise: 45000,
        refundStatus: "PENDING_APPROVAL",
      },
      refundObligation: { status: "IN_FLIGHT", refundId, gatewayRefundId: "rfnd_live_1" },
    });
    const { db, orders } = makeDb({ order, refunds: { [refundId]: terminalRow("REJECTED") } });

    await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(orders.get("ord_1").payment.refundStatus).toBe("REJECTED");
    // The in-flight gateway attempt is still visible and still blocks payout.
    expect(orders.get("ord_1").refundObligation).toMatchObject({
      status: "IN_FLIGHT",
      refundId,
      gatewayRefundId: "rfnd_live_1",
    });
  });

  it("heals the obligation marker without clobbering a REFUNDING payment marker", async () => {
    const order = cancelled({
      payment: {
        razorpayPaymentId: "pay_live_1",
        capturedAmountPaise: 45000,
        refundStatus: "REFUNDING",
      },
      refundObligation: { status: "QUEUED", refundId, amountPaise: 45000 },
    });
    const { db, orders } = makeDb({ order, refunds: { [refundId]: terminalRow("REJECTED") } });

    await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(orders.get("ord_1").refundObligation).toMatchObject({ status: "REJECTED", refundId });
    // Money is moving for another refund: its marker must survive.
    expect(orders.get("ord_1").payment.refundStatus).toBe("REFUNDING");
    expect(orders.get("ord_1").payment.capturedAmountPaise).toBe(45000);
  });

  it("heals stale markers pointing at a FAILED row (failure writer left them behind)", async () => {
    const order = cancelled({
      payment: {
        razorpayPaymentId: "pay_live_1",
        capturedAmountPaise: 45000,
        refundStatus: "PENDING_APPROVAL",
      },
      refundObligation: { status: "QUEUED", refundId, amountPaise: 45000 },
    });
    const { db, refunds, orders } = makeDb({ order, refunds: { [refundId]: terminalRow("FAILED") } });

    const res = await ensureCancelledPaidRefundObligation({ orderId: "ord_1", after: order, db });

    expect(res.reason).toBe("already_queued");
    expect(refunds.get(refundId).status).toBe("FAILED");
    expect(orders.get("ord_1").payment.refundStatus).toBe("FAILED");
    expect(orders.get("ord_1").refundObligation).toMatchObject({ status: "FAILED", refundId });
  });
});
