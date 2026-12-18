import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W8-R6-F1 (P3) — the AUTOMATIC late-capture refund must stand the OPS side
 * down itself.
 *
 * `lateCaptureRefund.clearLateCaptureRefundRetryLane` writes the terminal
 * `refunded` gate directly, and the recovery sweep only scans the recoverable
 * lanes. A mirror that is already `refunded` is therefore never re-read, so:
 *
 *  - the parked `unmatched_payments/ump_gate_<payment>` case stayed
 *    `status: needs_review` with a LIVE escalation alert, and
 *  - the order kept its `captureStall` counter,
 *
 * for money that had already been returned to the customer. W7-R6-F3 taught the
 * SWEEP's refunded branch to retire this; the lane that creates most of these
 * rows never went through the sweep.
 *
 * The fix exports `retireRefundedCaptureOpsState` from `captureRecovery` and
 * calls it from the producer after re-proving, from a FRESH read, that the
 * nested gate is this payment's `refunded`. The suite pins:
 *  - the case is settled as `refunded_externally`,
 *  - an UNDELIVERED alert is superseded, a DELIVERED one is left alone,
 *  - `captureStall` is nulled,
 *  - a replay writes nothing new (idempotent by construction).
 */
const { mockDb, savedDocs, writeLog, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_late_capture_ops_retirement";

  const savedDocs: Record<string, any> = {};
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];

  const clone = (value: any) => JSON.parse(JSON.stringify(value));
  const deepMerge = (base: any, patch: any): any => {
    const out = { ...(base || {}) };
    for (const [k, v] of Object.entries(patch)) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v) : v;
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge?: boolean) => {
    savedDocs[path] = clone(merge ? deepMerge(savedDocs[path] || {}, data) : data);
    writeLog.push({ path, data: clone(data), merge: !!merge });
  };

  const makeRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      get: async () => ({
        exists: Boolean(savedDocs[path]),
        data: () => (savedDocs[path] ? clone(savedDocs[path]) : undefined),
        ref,
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      update: async (data: any) => {
        if (!savedDocs[path]) throw new Error(`No document to update: ${path}`);
        applyWrite(path, data, true);
      },
      create: async (data: any) => {
        if (savedDocs[path]) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
    };
    return ref;
  };

  const queryFor = (colName: string, field: string, op: string, value: any) => {
    const query: any = {
      orderBy: () => query,
      startAfter: () => query,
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
              data: () => clone(data),
            }));
          return { empty: docs.length === 0, docs };
        },
      }),
    };
    return query;
  };

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
      where: (field: string, op: string, value: any) => queryFor(colName, field, op, value),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      // One-shot: read the current document, buffer writes, apply on success.
      const writes: Array<{ path: string; data: any; merge: boolean }> = [];
      const result = await fn({
        get: async (ref: any) => ({
          exists: Boolean(savedDocs[ref.path]),
          data: () => clone(savedDocs[ref.path] || {}),
          ref,
        }),
        set: (ref: any, data: any, opts?: any) =>
          writes.push({ path: ref.path, data, merge: !!opts?.merge }),
        update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
      });
      for (const w of writes) applyWrite(w.path, w.data, w.merge);
      return result;
    }),
  };

  return { mockDb, savedDocs, writeLog, snapshots };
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
  firestoreFn.FieldPath = { documentId: () => "__name__" };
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    }),
  };
});

import { refundLateCaptureOnCancelledOrder } from "../src/modules/payments/lateCaptureRefund";
import { retireRefundedCaptureOpsState } from "../src/modules/payments/captureRecovery";
import { __setRefundPostForTests } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 250, quantity: 1 }];

const orderPath = (id: string) => `orders/${id}`;
const casePath = (paymentId: string) => `unmatched_payments/ump_gate_${paymentId}`;

const STALL = {
  paymentId: "stale",
  gateState: "refund_failed",
  failedAttempts: 3,
  firstFailureAtMs: 1,
  lastFailureAtMs: 2,
};

/**
 * A cancelled order whose capture already sits in the recovery refund lane
 * (`refund_failed`), with the ops case + stall counter a stuck decision would
 * have produced. `clearLateCaptureRefundRetryLane` writes `refunded` here.
 */
function seedLateCaptureOrder(
  orderId: string,
  over: Record<string, any> = {}
): { paymentId: string } {
  const paymentId = `pay_${orderId}`;
  savedDocs[orderPath(orderId)] = {
    id: orderId,
    customerId: "cust_late",
    userId: "cust_late",
    branchId: "branch_late",
    orderType: "delivery",
    items: ITEMS,
    pricing: { grandTotal: 250 },
    payment: { method: "online", status: "pending" },
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    cancellationReason: "order_cancelled",
    cancelledFromStatus: "PLACED",
    petpoojaCancelRequestedBy: "customer:cust_late",
    captureFulfillment: {
      state: "refund_failed",
      paymentId,
      atMs: Date.now() - 3_600_000,
      attempts: 1,
    },
    captureFulfillmentState: "refund_failed",
    lateCaptureRefundRetry: {
      razorpayPaymentId: paymentId,
      attempts: 1,
      maxAttempts: 3,
      state: "refund_failed",
      lastError: "gateway timeout",
    },
    captureStall: { ...STALL, paymentId },
    ...over,
  };
  return { paymentId };
}

function seedCase(
  orderId: string,
  paymentId: string,
  alertDelivery: Record<string, any>
) {
  savedDocs[casePath(paymentId)] = {
    orderId,
    razorpayPaymentId: paymentId,
    status: "needs_review",
    reason: "capture_decision_stuck",
    alertDelivery,
  };
}

const call = (orderId: string, paymentId: string) =>
  refundLateCaptureOnCancelledOrder({
    orderId,
    razorpayPaymentId: paymentId,
    razorpayOrderId: `rzp_${orderId}`,
    capturedAmountPaise: 25000,
    source: "webhook_capture_after_cancellation",
  });

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writeLog.length = 0;
  snapshots.length = 0;
  config.mock.paymentGateway = false;
  __setRefundPostForTests(async (paymentId: string) => ({
    id: `rfnd_${paymentId}`,
    payment_id: paymentId,
    amount: 25000,
    status: "processed",
  }));
});

describe("late-capture refund retires the ops side of a landed refund", () => {
  it("settles the open case, supersedes an undelivered alert, clears captureStall", async () => {
    const { paymentId } = seedLateCaptureOrder("ord_late_ops");
    seedCase("ord_late_ops", paymentId, {
      state: "pending",
      attempts: 2,
      alertKind: "stuck_decision",
      leaseUntilMs: 0,
      nextAttemptAtMs: 0,
    });

    const outcome = await call("ord_late_ops", paymentId);

    expect(outcome).toMatchObject({ refunded: true, refundId: `rfnd_${paymentId}` });

    // The producer wrote its terminal gate…
    const order = savedDocs[orderPath("ord_late_ops")];
    expect(order.captureFulfillment).toMatchObject({
      state: "refunded",
      paymentId,
    });
    expect(order.captureFulfillmentState).toBe("refunded");
    // …and the ops side stood down: no stall counter and no live case for money
    // that is already back with the customer.
    expect(order.captureStall).toBeNull();
    const caseDoc = savedDocs[casePath(paymentId)];
    expect(caseDoc.status).toBe("refunded_externally");
    expect(caseDoc.staffAction).toBe("refund_already_issued_do_not_confirm");
    expect(caseDoc.alertDelivery.state).toBe("superseded");
    expect(caseDoc.alertDelivery.lastError).toBe("refunded_externally");

    // The refund itself is untouched by the retirement.
    expect(writeLog.some((w) => w.path === orderPath("ord_late_ops") && w.data.captureStall === null)).toBe(
      true
    );
  });

  it("leaves a DELIVERED escalation alert untouched (staff already hold the page)", async () => {
    const { paymentId } = seedLateCaptureOrder("ord_late_delivered");
    seedCase("ord_late_delivered", paymentId, {
      state: "delivered",
      attempts: 1,
      alertKind: "stuck_decision",
      deliveredAtMs: 12_345,
    });

    const outcome = await call("ord_late_delivered", paymentId);
    expect(outcome).toMatchObject({ refunded: true });

    const caseDoc = savedDocs[casePath(paymentId)];
    expect(caseDoc.status).toBe("refunded_externally");
    expect(caseDoc.alertDelivery).toMatchObject({ state: "delivered", deliveredAtMs: 12_345 });
    expect(savedDocs[orderPath("ord_late_delivered")].captureStall).toBeNull();
  });

  it("is replay-idempotent: a second refund attempt retires nothing new", async () => {
    const { paymentId } = seedLateCaptureOrder("ord_late_replay");
    seedCase("ord_late_replay", paymentId, {
      state: "pending",
      attempts: 1,
      alertKind: "stuck_decision",
    });

    await call("ord_late_replay", paymentId);
    const caseAfterFirst = JSON.parse(JSON.stringify(savedDocs[casePath(paymentId)]));
    const retirementWritesAfterFirst = writeLog.filter(
      (w) =>
        w.path === casePath(paymentId) ||
        (w.path === orderPath("ord_late_replay") && "captureStall" in (w.data || {}))
    ).length;
    expect(retirementWritesAfterFirst).toBeGreaterThan(0);

    await call("ord_late_replay", paymentId);

    // No new case write and no new stall write: a settled case is not
    // `needs_review`, and an absent stall is never rewritten.
    expect(
      writeLog.filter(
        (w) =>
          w.path === casePath(paymentId) ||
          (w.path === orderPath("ord_late_replay") && "captureStall" in (w.data || {}))
      )
    ).toHaveLength(retirementWritesAfterFirst);
    expect(savedDocs[casePath(paymentId)]).toEqual(caseAfterFirst);
    expect(savedDocs[orderPath("ord_late_replay")].captureStall).toBeNull();
  });

  it("never rewrites a case staff already settled", async () => {
    const { paymentId } = seedLateCaptureOrder("ord_late_resolved");
    savedDocs[casePath(paymentId)] = {
      orderId: "ord_late_resolved",
      razorpayPaymentId: paymentId,
      status: "resolved",
      staffAction: "refunded_by_staff",
    };

    await call("ord_late_resolved", paymentId);

    expect(savedDocs[casePath(paymentId)]).toMatchObject({
      status: "resolved",
      staffAction: "refunded_by_staff",
    });
    expect(savedDocs[orderPath("ord_late_resolved")].captureStall).toBeNull();
  });

  it("the exported helper is a no-op on a case whose status is terminal and a cleared stall", async () => {
    const { paymentId } = seedLateCaptureOrder("ord_late_helper");
    seedCase("ord_late_helper", paymentId, { state: "pending", attempts: 1 });
    savedDocs[orderPath("ord_late_helper")].captureStall = null;

    await retireRefundedCaptureOpsState("ord_late_helper", paymentId);
    const afterFirst = writeLog.filter((w) => w.path === casePath(paymentId)).length;
    const caseAfterFirst = JSON.parse(JSON.stringify(savedDocs[casePath(paymentId)]));

    await retireRefundedCaptureOpsState("ord_late_helper", paymentId);

    expect(writeLog.filter((w) => w.path === casePath(paymentId))).toHaveLength(afterFirst);
    expect(savedDocs[casePath(paymentId)]).toEqual(caseAfterFirst);
    // No stall write at all: it was already null before the first call.
    expect(
      writeLog.some(
        (w) => w.path === orderPath("ord_late_helper") && "captureStall" in (w.data || {})
      )
    ).toBe(false);
  });
});
