import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression proofs for two webhook defects in webhookHandler.ts, driving the
// REAL handleRazorpayWebhook through the hermetic Firestore double (same
// scaffolding as r5.webhook.handlers.test.ts):
//  1. `refund_exhausted` gate outcome fell through to the confirmation
//     transaction — settlement repair then stamped the unfulfillable capture
//     provider-confirmed. It must park terminally instead.
//  2. `refund.processed` with no refund id entered the ledger transaction
//     (writing `refundId: undefined` onto the order). It must park untouched.

const { mockDb, savedDocs, notifySpy } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_replay_webhook";
  const notifySpy = vi.fn(async (_request: any) => ({ outcome: "unknown" as const }));
  const savedDocs: Record<string, any> = {};
  const DELETE = "MOCK_DELETE";
  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const mergeInto = (base: any, patch: any): any => {
    const out: any = isPlain(base) ? { ...base } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === DELETE) {
        delete out[key];
        continue;
      }
      out[key] = isPlain(value) ? mergeInto(out[key], value) : value;
    }
    return out;
  };
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
      ref: docRef(colName, docId),
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] =
        options?.merge && savedDocs[docPath] ? mergeInto(savedDocs[docPath], data) : data;
    }),
    create: vi.fn(async (data: any) => {
      const docPath = `${colName}/${docId}`;
      if (savedDocs[docPath]) {
        const err: any = new Error("ALREADY_EXISTS: Document already exists");
        err.code = 6;
        throw err;
      }
      savedDocs[docPath] = data;
    }),
    update: vi.fn(async (data: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] = { ...(savedDocs[docPath] || {}), ...data };
    }),
  });
  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) => docRef(colName, docId || `mock_${Math.random().toString(36).slice(2, 8)}`),
      where: (field: string, op: string, value: any) => ({
        limit: (n: number) => ({
          get: vi.fn(async () => {
            const getPath = (obj: any, path: string) =>
              path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
            const docs = Object.entries(savedDocs)
              .filter(([k, v]) => k.startsWith("orders/") && getPath(v, field) === value)
              .map(([k, v]) => ({
                id: k.split("/")[1],
                ref: docRef(k.split("/")[0], k.split("/")[1]),
                data: () => v,
              }));
            return { empty: docs.length === 0, docs };
          }),
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: (tx: any) => Promise<any>) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, notifySpy };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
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

vi.mock("../src/modules/tickets/supportNotifications", () => ({
  dispatchCustomerAccountNotification: (...args: unknown[]) => notifySpy(...args),
}));

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { config } from "../src/config/env";

function mockReqRes(payload: any) {
  const req: any = { headers: {}, body: payload };
  let statusCode = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return { json: (obj: any) => void (body = obj) };
    },
  };
  return { req, res, out: () => ({ statusCode, body }) };
}

describe("webhook replay regressions", () => {
  let prevPg: boolean;
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevPg = config.mock.paymentGateway;
    config.mock.paymentGateway = true;
    config.mock.petpoojaPos = true;
  });
  afterEach(() => {
    config.mock.paymentGateway = prevPg;
  });

  it("refund_exhausted capture parks terminally — never confirmed, never stamped provider-confirmed", async () => {
    savedDocs["orders/order_exh_1"] = {
      id: "order_exh_1",
      status: { code: "PLACED" },
      paymentStatus: "completed",
      pricing: { grandTotal: 250 },
      payment: {
        razorpayPaymentId: "pay_exh_1",
        status: "completed",
        capturedAmountPaise: 25000,
      },
      captureFulfillment: {
        state: "refund_exhausted",
        paymentId: "pay_exh_1",
        atMs: Date.now() - 3_600_000,
        attempts: 5,
      },
      settlementCaptureState: "pending",
      settlementCaptureUnresolved: true,
    };
    const payload = {
      id: "evt_exh_1",
      event: "payment.captured",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: "pay_exh_1",
            amount: 25000,
            currency: "INR",
            captured: true,
            notes: { orderId: "order_exh_1" },
          },
        },
      },
    };
    const r = mockReqRes(payload);
    await handleRazorpayWebhook(r.req, r.res);
    expect(r.out().statusCode).toBe(200);
    const order = savedDocs["orders/order_exh_1"];
    expect(order.status).toMatchObject({ code: "PLACED" });
    // The fallthrough used to stamp this via settlement repair.
    expect(order.settlementCaptureState).toBe("pending");
    const park = savedDocs["unmatched_payments/ump_evt_exh_1"];
    expect(park).toMatchObject({
      status: "needs_review",
      reason: "capture_item_unavailable_refund_exhausted",
    });
    expect(savedDocs["payment_audits/aud_evt_evt_exh_1"]?.completedAt).toBeTruthy();
  });

  it("refund.processed without a refund id parks and never touches the ledger", async () => {
    savedDocs["orders/order_rfmiss_1"] = {
      id: "order_rfmiss_1",
      payment: {
        razorpayPaymentId: "pay_rfmiss",
        status: "completed",
        capturedAmountPaise: 50000,
      },
      refundLedger: {},
      refundedTotalPaise: 500,
      refundId: "rf_scal",
      refundAmount: 5,
      settlementProcessedRefunds: {},
    };
    const payload = {
      id: "evt_rfmiss_1",
      event: "refund.processed",
      payload: {
        refund: {
          entity: {
            payment_id: "pay_rfmiss",
            amount: 700,
            currency: "INR",
            status: "processed",
          },
        },
      },
    };
    const r = mockReqRes(payload);
    await handleRazorpayWebhook(r.req, r.res);
    expect(r.out().statusCode).toBe(200);
    const order = savedDocs["orders/order_rfmiss_1"];
    expect(order.refundLedger).toEqual({});
    expect(order.refundedTotalPaise).toBe(500);
    expect(order.settlementProcessedRefunds).toEqual({});
    expect(order.refundId).toBe("rf_scal");
    const park = savedDocs["unmatched_payments/ump_refund_evt_rfmiss_1"];
    expect(park).toMatchObject({ status: "needs_review", reason: "refund_missing_id" });
  });
});
