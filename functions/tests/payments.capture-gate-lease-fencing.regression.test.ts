import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: capture-gate lease/fencing defects in captureFulfillment.ts.
 *
 * 1. STALE RESUME OWNER: `claimGate` decides "resume_compensation" from one
 *    read; `claimResumeLease` then re-reads in a second transaction. If the
 *    record meanwhile reached `fulfillable`, the lease claim must REFUSE —
 *    previously it overwrote the verdict with `refund_pending` and POSTed a
 *    refund for a fulfillable order.
 * 2. PENDING REFUND LANE: a live `refund_pending` lane (a sibling owns the
 *    probe; the gateway accepted the refund) was reported by the guard as
 *    `refund_failed`, sending verify down its terminal copy and the webhook
 *    down its hot-failure park instead of the retryable pending outcome.
 */
const { mockDb, docs, control, refundSpy } = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const control: any = { txCount: 0, beforeTx: new Map<number, () => void>() };
  const refundSpy = vi.fn(async () => ({ refunded: true, refundId: "rfnd_should_not_post", reused: false }));

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    docs.set(path, merge && existing ? { ...existing, ...data } : { ...data });
  };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => (docs.has(path) ? JSON.parse(JSON.stringify(docs.get(path))) : undefined),
        ref: docRef(col, id),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
    };
  };
  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
    runTransaction: async (fn: (tx: any) => any) => {
      control.txCount += 1;
      const hook = control.beforeTx.get(control.txCount);
      if (hook) hook();
      const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          const data = docs.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
            ref,
          };
        },
        set: (ref: any, data: any, opts?: any) => void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
        update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
      };
      const result = await fn(tx);
      for (const w of writes) applyWrite(w.path, w.data, w.merge);
      return result;
    },
  };
  return { mockDb, docs, control, refundSpy };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("firebase-admin/firestore", () => ({
  FieldValue: { serverTimestamp: () => "MOCK_TS" },
}));
vi.mock("../src/modules/payments/lateCaptureRefund", () => ({
  GATEWAY_PENDING_REFUND_DETAIL: "gateway accepted the refund as pending; not settled yet",
  refundUnfulfillableCapture: refundSpy,
}));
vi.mock("../src/modules/payments/reconciliation", () => ({
  buildTerminalCaptureParkPayload: (a: any) => ({ ...a }),
}));
vi.mock("../src/modules/payments/outletStatus", () => ({
  assertOutletOpenForOnlineOrders: async () => {
    if (control.forceStoreNotLinked) {
      const err: any = new Error("store not linked");
      err.code = "STORE_NOT_LINKED";
      err.statusCode = 409;
      throw err;
    }
    return undefined;
  },
  isStorefrontOpen: () => true,
  STORE_CLOSED: "STORE_CLOSED",
}));
vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: async () => null }));
vi.mock("../src/modules/orders/orderStatus", () => ({
  COMPLETED_STATUS_CODES: new Set(["DELIVERED", "COMPLETED"]),
  CANCELLED_STATUS_CODES: new Set(["CANCELLED", "CANCELED"]),
  isCancelledOrderStatusCode: (code: unknown) =>
    new Set(["CANCELLED", "CANCELED"]).has(String(code ?? "").trim().toUpperCase()),
}));
vi.mock("../src/modules/settlements/settlementMath", () => ({
  settlementCaptureUnknown: () => ({}),
  isProviderConfirmedCapture: () => false,
  isManuallyConfirmedCapture: () => false,
}));
vi.mock("../src/core/utils/firestoreBatchReads", () => ({
  dedupeDocIds: (ids: string[]) => [...new Set(ids)],
  snapshotsById: () => new Map(),
  getAllDocs: async () => [],
}));

import { guardCaptureFulfillment, CAPTURE_GATE_LEASE_MS } from "../src/modules/payments/captureFulfillment";

const ORDER = "orders/ord_gate_regression";
const PAY = "pay_gate_1";

function seedGate(record: any) {
  docs.set(ORDER, {
    id: "ord_gate_regression",
    status: { code: "PLACED" },
    paymentStatus: "pending",
    items: [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }],
    captureFulfillment: record,
    captureFulfillmentState: record.state,
  });
}

function guard() {
  return guardCaptureFulfillment({
    orderRef: mockDb.collection("orders").doc("ord_gate_regression"),
    orderId: "ord_gate_regression",
    razorpayPaymentId: PAY,
    razorpayOrderId: "rzp_gate_1",
    orderData: docs.get(ORDER),
    capturedAmountPaise: 10000,
  });
}

beforeEach(() => {
  docs.clear();
  refundSpy.mockClear();
  control.txCount = 0;
  control.beforeTx = new Map();
  control.forceStoreNotLinked = false;
});

describe("capture gate lease/fencing regressions", () => {
  it("resume lease refuses a record that meanwhile reached fulfillable (no overwrite, no POST)", async () => {
    seedGate({
      state: "refund_failed",
      paymentId: PAY,
      atMs: Date.now() - CAPTURE_GATE_LEASE_MS - 60_000,
      attempts: 1,
      detail: "p1",
      reason: "item_unavailable",
      capturedClaimToken: "tok_old",
    });
    // Between claimGate's read (tx 1) and claimResumeLease's read (tx 2) a
    // sibling owner completes the decision: the lane is now fulfillable.
    control.beforeTx.set(2, () => {
      const doc = docs.get(ORDER);
      docs.set(ORDER, {
        ...doc,
        captureFulfillment: {
          state: "fulfillable",
          paymentId: PAY,
          atMs: Date.now(),
          capturedClaimToken: "tok_sibling",
        },
        captureFulfillmentState: "fulfillable",
      });
    });

    const outcome = await guard();

    expect(outcome).toEqual({ outcome: "pending" });
    expect(refundSpy).not.toHaveBeenCalled();
    expect(docs.get(ORDER).captureFulfillment).toMatchObject({
      state: "fulfillable",
      paymentId: PAY,
      capturedClaimToken: "tok_sibling",
    });
  });

  it("a legacy POS-sourced branch marker does not compensate a good order as branch_closed", async () => {
    // Stale `checking` lease so this caller owns the decision; the canonical
    // gate cannot resolve a storefront (forced STORE_NOT_LINKED), so only the
    // branch FALLBACK in `outletProvenClosed` could prove a close — and a
    // `petpooja`-sourced marker is POS-owned, not a staff close.
    seedGate({
      state: "checking",
      paymentId: PAY,
      atMs: Date.now() - CAPTURE_GATE_LEASE_MS - 60_000,
    });
    docs.set(ORDER, { ...docs.get(ORDER), branchId: "branch_pos_marker" });
    docs.set("branches/branch_pos_marker", {
      storeStatusOverride: true,
      storeStatusSource: "petpooja",
      acceptingOrdersStatus: "open",
    });
    control.forceStoreNotLinked = true;

    const outcome = await guard();

    expect(outcome).toEqual({ outcome: "fulfillable" });
    expect(refundSpy).not.toHaveBeenCalled();
  });

  it("control: a staff-sourced branch marker still compensates as branch_closed", async () => {
    seedGate({
      state: "checking",
      paymentId: PAY,
      atMs: Date.now() - CAPTURE_GATE_LEASE_MS - 60_000,
    });
    docs.set(ORDER, { ...docs.get(ORDER), branchId: "branch_staff_marker" });
    docs.set("branches/branch_staff_marker", {
      storeStatusOverride: true,
      storeStatusSource: "manual",
      acceptingOrdersStatus: "closed",
    });
    control.forceStoreNotLinked = true;

    const outcome = await guard();

    expect(outcome).toEqual({
      outcome: "refunded",
      refundId: "rfnd_should_not_post",
      reused: false,
    });
    expect(refundSpy).toHaveBeenCalledTimes(1);
    expect(docs.get(ORDER).captureFulfillment).toMatchObject({
      state: "refunded",
      reason: "branch_closed",
    });
  });

  it("a live refund_pending lane is reported refund_pending with its gateway refund id, not refund_failed", async () => {
    seedGate({
      state: "refund_pending",
      paymentId: PAY,
      atMs: Date.now(),
      attempts: 1,
      detail: "p1",
      reason: "item_unavailable",
      refundId: "rfnd_gate_pending",
      lastError: "gateway_pending:rfnd_gate_pending",
    });

    const outcome = await guard();

    expect(outcome).toEqual({
      outcome: "refund_pending",
      refundId: "rfnd_gate_pending",
      detail: "p1",
    });
    expect(refundSpy).not.toHaveBeenCalled();
    expect(docs.get(ORDER).captureFulfillment).toMatchObject({ state: "refund_pending" });
  });
});
