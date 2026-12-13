import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// Money-hunt regressions for razorpay.service.ts (minimal rig copied from
// razorpay.service.test.ts so this file stays self-contained).
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
      ref: {
        set: vi.fn(async (data: any) => {
          const p = `${colName}/${docId}`;
          savedDocs[p] = { ...(savedDocs[p] || {}), ...data };
        }),
      },
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const p = `${colName}/${docId}`;
      savedDocs[p] =
        options?.merge && savedDocs[p] ? { ...savedDocs[p], ...data } : data;
    }),
    create: vi.fn(async (data: any) => {
      const p = `${colName}/${docId}`;
      if (savedDocs[p]) {
        const err: any = new Error("ALREADY_EXISTS: Document already exists");
        err.code = 6;
        throw err;
      }
      savedDocs[p] = data;
    }),
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => docRef(colName, docId),
      where: (field: string, _op: string, value: any) => {
        const filters: Array<[string, any]> = [[field, value]];
        const q: any = {
          where: (f: string, _op2: string, v: any) => {
            filters.push([f, v]);
            return q;
          },
          limit: () => q,
          get: async () => {
            const docs = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${colName}/`))
              .filter(([, d]) =>
                filters.every(([f, v]) => {
                  const nested = f.split(".").reduce((o: any, k) => (o == null ? undefined : o[k]), d);
                  return nested === v;
                })
              )
              .map(([p, d]) => ({
                id: p.slice(colName.length + 1),
                data: () => d,
              }));
            return { empty: docs.length === 0, docs };
          },
        };
        return q;
      },
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
      })
    ),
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

import {
  completeRecoveredCapture,
  autoRefund,
  refundRequestDocId,
  computeGatewayRefundKey,
} from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

describe("money hunt: recovery second capture", () => {
  let prevMock: boolean;
  let prevOtp: string | undefined;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.paymentGateway;
    config.mock.paymentGateway = false;
    prevOtp = process.env.OTP_HMAC_SECRET;
    process.env.OTP_HMAC_SECRET = "test_otp_money_hunt_only";
  });

  afterEach(() => {
    config.mock.paymentGateway = prevMock;
    if (prevOtp === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prevOtp;
  });

  it("recovery must not stamp a second payment over the recorded first capture when no amount is known", async () => {
    // Order already bound to pay_A, gate says fulfillable for pay_B, and no
    // pricing/captured amount is recorded (recovery derives undefined), so the
    // ONLY capture proof is `captureProven: true` from the gate decision.
    savedDocs["orders/ord_rec_1"] = {
      branchId: "branch_test_1",
      orderType: "takeaway",
      paymentStatus: "pending",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      payment: {
        status: "pending",
        razorpayPaymentId: "pay_A",
        razorpayOrderId: "rzp_A",
      },
      captureFulfillment: { state: "fulfillable", paymentId: "pay_B", atMs: Date.now() },
      captureFulfillmentState: "fulfillable",
    };

    const recovered = await completeRecoveredCapture({
      orderId: "ord_rec_1",
      razorpayPaymentId: "pay_B",
    });

    expect(recovered).toBe(false);
    expect(savedDocs["orders/ord_rec_1"].payment.razorpayPaymentId).toBe("pay_A");
    expect(savedDocs["orders/ord_rec_1"].paymentStatus).not.toBe("completed");
  });
});

describe("money hunt: failed refund identity", () => {
  let prevMock: boolean;
  let prevOtp: string | undefined;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.paymentGateway;
    config.mock.paymentGateway = true;
    prevOtp = process.env.OTP_HMAC_SECRET;
    process.env.OTP_HMAC_SECRET = "test_otp_money_hunt_only";
  });

  afterEach(() => {
    config.mock.paymentGateway = prevMock;
    if (prevOtp === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prevOtp;
  });

  const seedFailedRefund = () => {
    savedDocs["orders/order_rf_failed"] = {
      payment: { razorpayPaymentId: "pay_F", status: "completed", capturedAmountPaise: 10000 },
      "payment.razorpayPaymentId": "pay_F",
      "payment.capturedAmountPaise": 10000,
      pricing: { grandTotal: 100 },
      paymentStatus: "completed",
    };
    const reqDocId = refundRequestDocId("order_rf_failed", "pay_F", "refundreq_failed_1");
    savedDocs[`payment_refund_requests/${reqDocId}`] = {
      orderId: "order_rf_failed",
      paymentId: "pay_F",
      refundRequestId: "refundreq_failed_1",
      requestedPaise: 1000,
      reason: "orig reason",
      status: "failed",
      refundId: "rfnd_failed_1",
      attemptGeneration: 2,
      gatewayKey: computeGatewayRefundKey("order_rf_failed", "pay_F", "refundreq_failed_1"),
    };
    return reqDocId;
  };

  it("same refundRequestId with a different amount after a proven failure is a conflict, not a new payout", async () => {
    const reqDocId = seedFailedRefund();

    const err: any = await autoRefund({
      orderId: "order_rf_failed",
      razorpayPaymentId: "pay_F",
      amountRupees: 50, // ₹50 != the failed request's ₹10
      reason: "orig reason",
      refundRequestId: "refundreq_failed_1",
    }).then(
      () => null,
      (e) => e
    );

    expect(err?.code).toBe("REFUND_REQUEST_CONFLICT");
    expect(err?.statusCode).toBe(409);
    // No payout accounting was written for the mismatched retry.
    expect(savedDocs["orders/order_rf_failed"].refundLedger).toBeUndefined();
    expect(savedDocs[`payment_refund_requests/${reqDocId}`].status).toBe("failed");
  });

  it("same refundRequestId with the identical payload still retries after a proven failure", async () => {
    seedFailedRefund();

    const res: any = await autoRefund({
      orderId: "order_rf_failed",
      razorpayPaymentId: "pay_F",
      amountRupees: 10,
      reason: "orig reason",
      refundRequestId: "refundreq_failed_1",
    });

    expect(res?.id).toBeTruthy();
    expect(res?.reused).toBeUndefined();
  });
});
