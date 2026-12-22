import { describe, it, expect, vi, beforeEach } from "vitest";
import * as crypto from "node:crypto";

/**
 * Two regressions:
 *
 * 1. disposeRefundRequest marker ownership — rejecting a PENDING queue row
 *    must heal each order marker on its OWN staleness. The old combined
 *    write relabelled BOTH `payment.refundStatus` and
 *    `refundObligation.status` whenever either was stale, so a stale
 *    PENDING_APPROVAL payment marker clobbered a live IN_FLIGHT obligation
 *    (and a QUEUED obligation clobbered a REFUNDING payment marker) — the
 *    very markers payoutService blocks on, letting payout proceed over
 *    money still moving at the gateway.
 *
 * 2. refund.failed release replay — a redelivery of the same gateway
 *    failure (second `refund.failed`, or the processed-failed release
 *    racing the real one) must be a no-op. The old no-reservation branch
 *    re-closed the records, bumped `attemptGeneration` again, and
 *    announceFailedRefund re-alerted ops + re-messaged the customer.
 */
const { mockDb, docs, control } = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const control = {
    notifications: [] as any[],
    snapshots: [] as any[],
  };

  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const isDelete = (v: any) => isPlain(v) && v.__fakeDelete === true;
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  // Recursive merge, like real Firestore merge-set: omitted fields survive,
  // delete sentinels remove their key.
  const mergeInto = (target: any, patch: any): any => {
    const out: any = isPlain(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (isDelete(value)) {
        delete out[key];
        continue;
      }
      if (isPlain(value)) {
        out[key] = mergeInto(out[key], value);
        continue;
      }
      out[key] = value;
    }
    return out;
  };

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const base = merge ? docs.get(path) : undefined;
    docs.set(path, clone(mergeInto(base, data)));
  };

  const snapshotOf = (path: string) => {
    const exists = docs.has(path);
    const captured = exists ? clone(docs.get(path)) : undefined;
    return { exists, data: () => clone(captured), path };
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => snapshotOf(path),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      update: async (data: any) => applyWrite(path, data, true),
    };
  };

  const collectionMock = (colName: string): any => ({
    doc: (docId?: string) =>
      docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    where: () => collectionMock(colName),
    limit: () => collectionMock(colName),
    orderBy: () => collectionMock(colName),
    get: async () => ({ docs: [], empty: true }),
  });

  // Buffered transaction: writes apply only when the callback returns, so a
  // transaction always reads the pre-transaction state.
  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
    const tx = {
      get: async (ref: any) => snapshotOf(ref.path),
      set: (ref: any, data: any, opts?: any) =>
        void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
      update: (ref: any, data: any) =>
        void writes.push({ path: ref.path, data, merge: true }),
    };
    const result = await fn(tx);
    for (const w of writes) applyWrite(w.path, w.data, w.merge);
    return result;
  };

  const mockDb: any = { collection: collectionMock, runTransaction };
  return { mockDb, docs, control };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => ({ __fakeDelete: true }),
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

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: async (snapshot: any) => {
    control.snapshots.push(snapshot);
    return "mock_snapshot";
  },
}));

vi.mock("../src/modules/tickets/supportNotifications", () => ({
  dispatchCustomerAccountNotification: async (request: any) => {
    control.notifications.push(request);
    return { outcome: "unknown", detail: "no_provider_ack" };
  },
}));

vi.mock("../src/modules/payments/settlementCaptureRecovery", () => ({
  queueRefundCorrectionInTx: async () => undefined,
}));

import { disposeRefundRequest } from "../src/modules/payments/refundRequests";
import {
  releaseFailedRefund,
  announceFailedRefund,
} from "../src/modules/payments/refundFailureRelease";

const BRAND = { uid: "brand_1", role: "brand_owner", branchIds: [] } as any;

beforeEach(() => {
  docs.clear();
  control.notifications = [];
  control.snapshots = [];
});

describe("disposeRefundRequest heals each order marker on its own staleness", () => {
  it("stale payment marker does not clobber a live IN_FLIGHT obligation", async () => {
    docs.set("refunds/rf_m1", { orderId: "ord_m1", status: "PENDING", ownership: "human" });
    docs.set("orders/ord_m1", {
      branchId: "br_m1",
      payment: { refundStatus: "PENDING_APPROVAL", razorpayPaymentId: "pay_m1" },
      refundObligation: {
        status: "IN_FLIGHT",
        refundId: "rf_m1",
        gatewayRefundId: "rfnd_m1",
        amountPaise: 5000,
      },
    });

    const res = await disposeRefundRequest({ refundId: "rf_m1", reason: "duplicate", caller: BRAND });
    expect(res).toMatchObject({ id: "rf_m1", status: "REJECTED" });

    const order = docs.get("orders/ord_m1");
    // The stale queue marker retires…
    expect(order.payment.refundStatus).toBe("REJECTED");
    expect(order.payment.razorpayPaymentId).toBe("pay_m1");
    // …but the in-flight gateway refund keeps claiming its money: payout
    // must stay blocked on the surviving IN_FLIGHT obligation.
    expect(order.refundObligation.status).toBe("IN_FLIGHT");
    expect(order.refundObligation.gatewayRefundId).toBe("rfnd_m1");
  });

  it("stale QUEUED obligation does not clobber a REFUNDING payment marker", async () => {
    docs.set("refunds/rf_m2", { orderId: "ord_m2", status: "PENDING", ownership: "human" });
    docs.set("orders/ord_m2", {
      branchId: "br_m2",
      payment: { refundStatus: "REFUNDING", razorpayPaymentId: "pay_m2" },
      refundObligation: { status: "QUEUED", refundId: "rf_m2", amountPaise: 7000 },
    });

    await disposeRefundRequest({ refundId: "rf_m2", reason: "duplicate", caller: BRAND });

    const order = docs.get("orders/ord_m2");
    expect(order.refundObligation).toMatchObject({ status: "REJECTED", refundId: "rf_m2" });
    // Money moving for another refund keeps its marker (and the payout block).
    expect(order.payment.refundStatus).toBe("REFUNDING");
  });

  it("both stale markers still heal together", async () => {
    docs.set("refunds/rf_m3", { orderId: "ord_m3", status: "PENDING", ownership: "human" });
    docs.set("orders/ord_m3", {
      branchId: "br_m3",
      payment: { refundStatus: "PENDING_APPROVAL", razorpayPaymentId: "pay_m3" },
      refundObligation: { status: "QUEUED", refundId: "rf_m3", amountPaise: 9000 },
    });

    await disposeRefundRequest({ refundId: "rf_m3", reason: "duplicate", caller: BRAND });

    const order = docs.get("orders/ord_m3");
    expect(order.payment.refundStatus).toBe("REJECTED");
    expect(order.refundObligation).toMatchObject({ status: "REJECTED", refundId: "rf_m3" });
  });
});

describe("releaseFailedRefund replay is a no-op", () => {
  const requestDocId = (orderId: string, paymentId: string, requestId: string) =>
    `prfnd_${crypto
      .createHash("sha256")
      .update(JSON.stringify([orderId, paymentId, requestId]))
      .digest("hex")
      .slice(0, 48)}`;

  function seedPending() {
    const orderId = "ord_rel";
    const paymentId = "pay_rel";
    const requestId = "refundreq_rel";
    docs.set(`orders/${orderId}`, {
      id: orderId,
      branchId: "br_rel",
      customerId: "cust_rel",
      payment: { razorpayPaymentId: paymentId, capturedAmountPaise: 50000, refundStatus: "pending" },
      refundStatus: "refund_pending",
      refundPendingGatewayId: "rfnd_rel_1",
      refundPendingSince: 1,
      refundedTotalPaise: 10000,
      refundLedger: { rfnd_rel_1: 10000 },
      settlementProcessedRefunds: {},
      refundKeyedReceipts: { rfnd_rel_1: requestId },
      refundObligation: { status: "IN_FLIGHT", gatewayRefundId: "rfnd_rel_1", refundId: "row_rel" },
    });
    docs.set(`payment_refund_requests/${requestDocId(orderId, paymentId, requestId)}`, {
      orderId,
      paymentId,
      refundRequestId: requestId,
      status: "pending",
      refundId: "rfnd_rel_1",
      gatewayStatus: "pending",
      attemptGeneration: 1,
    });
    docs.set("refunds/row_rel", {
      orderId,
      status: "IN_FLIGHT",
      gatewayStatus: "pending",
      gatewayRefundId: "rfnd_rel_1",
    });
    return { orderId, paymentId, requestId };
  }

  it("a redelivered refund.failed does not re-bump, re-alert or re-message", async () => {
    const { orderId, paymentId, requestId } = seedPending();
    const input = (eventId: string) => ({
      refundId: "rfnd_rel_1",
      orderId,
      paymentId,
      eventId,
      gatewayReason: "bank declined the credit",
    });

    const first = await releaseFailedRefund(input("evt_rel_1"));
    expect(first.outcome).toBe("released");
    await announceFailedRefund(first, input("evt_rel_1"), docs.get(`orders/${orderId}`));
    expect(control.notifications).toHaveLength(1);
    expect(control.snapshots).toHaveLength(1);

    const requestPath = `payment_refund_requests/${requestDocId(orderId, paymentId, requestId)}`;
    expect(docs.get(requestPath).attemptGeneration).toBe(2);
    expect(docs.get(requestPath).status).toBe("failed");
    const failedAtAfterFirst = docs.get(requestPath).failedAt;
    const rowFailedAtAfterFirst = docs.get("refunds/row_rel").failedAt;

    // Redelivery under a fresh event id (gateway retry): same dead refund.
    const replay = await releaseFailedRefund(input("evt_rel_2"));
    expect(replay.outcome).toBe("already_released");
    await announceFailedRefund(replay, input("evt_rel_2"), docs.get(`orders/${orderId}`));

    // Nothing was written a second time: no generation bump, no new stamps,
    // no second customer message, no second ops alert.
    expect(docs.get(requestPath).attemptGeneration).toBe(2);
    expect(docs.get(requestPath).failedAt).toBe(failedAtAfterFirst);
    expect(docs.get("refunds/row_rel").failedAt).toBe(rowFailedAtAfterFirst);
    expect(docs.get(`orders/${orderId}`).refundLedger).toEqual({});
    expect(control.notifications).toHaveLength(1);
    expect(control.snapshots).toHaveLength(1);
  });

  it("a reservationless refund.failed notifies once then replay is already_released", async () => {
    const orderId = "ord_noledge";
    const paymentId = "pay_noledge";
    docs.set(`orders/${orderId}`, {
      id: orderId,
      branchId: "br_rel",
      customerId: "cust_rel",
      payment: { razorpayPaymentId: paymentId, capturedAmountPaise: 50000, refundStatus: "none" },
    });
    const input = (eventId: string) => ({
      refundId: "rfnd_noledge",
      orderId,
      paymentId,
      eventId,
      gatewayReason: "bank declined the credit",
    });

    const first = await releaseFailedRefund(input("evt_noledge_1"));
    expect(first.outcome).toBe("no_change");
    await announceFailedRefund(first, input("evt_noledge_1"), docs.get(`orders/${orderId}`));
    expect(control.notifications).toHaveLength(1);
    expect(control.snapshots).toHaveLength(1);
    expect(docs.get(`orders/${orderId}`).refundLastFailure).toMatchObject({
      gatewayRefundId: "rfnd_noledge",
      reason: "bank declined the credit",
    });

    // Redelivery under a fresh event id: same dead refund, no second notice.
    const replay = await releaseFailedRefund(input("evt_noledge_2"));
    expect(replay.outcome).toBe("already_released");
    await announceFailedRefund(replay, input("evt_noledge_2"), docs.get(`orders/${orderId}`));
    expect(control.notifications).toHaveLength(1);
    expect(control.snapshots).toHaveLength(1);
    // No money field was touched on either delivery.
    expect(docs.get(`orders/${orderId}`).refundLedger).toBeUndefined();
    expect(docs.get(`orders/${orderId}`).refundedTotalPaise).toBeUndefined();
    expect(docs.get(`orders/${orderId}`).refundLastFailure.gatewayRefundId).toBe("rfnd_noledge");
  });
});
