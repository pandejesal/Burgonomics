import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: `persistLateCaptureRefundPending` replaced the whole
 * `captureFulfillment` map without the gate's claim-fence fields, so a
 * `refund_pending` lane seeded over a claimed gate resumed with no owner —
 * a sibling could claim/resume the same pending refund concurrently.
 */
const { mockDb, docs, autoRefundSpy } = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const autoRefundSpy = vi.fn(
    async () => ({ id: "rfnd_pending1", reused: false, status: "pending" }) as any
  );
  // Shallow top-level merge: a map written whole in a patch replaces the
  // stored map, exactly the drop being pinned here.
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
  };
  return { mockDb, docs, autoRefundSpy };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: async () => null }));
vi.mock("../src/modules/petpooja/orderPush", () => ({ hasRecordedPosAcceptance: () => false }));
vi.mock("../src/modules/orders/orderStatus", () => ({
  COMPLETED_STATUS_CODES: new Set(["DELIVERED", "COMPLETED"]),
  CANCELLED_STATUS_CODES: new Set(["CANCELLED", "CANCELED"]),
  isCancelledOrderStatusCode: (code: unknown) =>
    new Set(["CANCELLED", "CANCELED"]).has(String(code ?? "").trim().toUpperCase()),
}));
vi.mock("../src/modules/payments/razorpay.service", () => ({ autoRefund: autoRefundSpy }));
vi.mock("../src/modules/payments/reconciliation", () => ({
  buildTerminalCaptureParkPayload: (a: any) => ({ ...a }),
}));
vi.mock("../src/modules/orders/cancelRefundObligation", () => ({
  cancelRefundRequestId: (orderId: string) => `refund_cancel_${orderId}`,
}));

import { refundUnfulfillableCapture } from "../src/modules/payments/lateCaptureRefund";

const ORDER = "orders/ord_claim_fence";
const PAY = "pay_claim_fence";

beforeEach(() => {
  docs.clear();
  autoRefundSpy.mockClear();
  docs.set(ORDER, {
    id: "ord_claim_fence",
    status: { code: "PLACED" },
    branchId: "br_1",
    payment: { razorpayPaymentId: PAY, status: "completed", capturedAmountPaise: 25000 },
    lateCaptureRefundRetry: {
      razorpayPaymentId: PAY,
      attempts: 1,
      state: "refund_failed",
      lastError: "boom",
    },
    captureFulfillment: {
      state: "refund_failed",
      paymentId: PAY,
      atMs: 1234500000,
      attempts: 3,
      detail: "late_capture_after_expiry",
      reason: "capture_after_expiry",
      capturedClaimToken: "tok-owner-1",
      capturedClaimedAtMs: 1234567890,
    },
    captureFulfillmentState: "refund_failed",
  });
});

describe("late-capture pending lane claim fence", () => {
  it("persistLateCaptureRefundPending carries capturedClaimToken/capturedClaimedAtMs through", async () => {
    const outcome = await refundUnfulfillableCapture({
      orderId: "ord_claim_fence",
      razorpayPaymentId: PAY,
      razorpayOrderId: "rzp_claim_fence",
      capturedAmountPaise: 25000,
      source: "recovery_sweep",
      reason: "capture_after_expiry",
    });

    expect(outcome).toMatchObject({ refunded: false, pending: true, refundId: "rfnd_pending1" });
    const order = docs.get(ORDER);
    expect(order.captureFulfillmentState).toBe("refund_pending");
    expect(order.captureFulfillment).toMatchObject({
      state: "refund_pending",
      paymentId: PAY,
      refundId: "rfnd_pending1",
      capturedClaimToken: "tok-owner-1",
      capturedClaimedAtMs: 1234567890,
    });
  });
});
