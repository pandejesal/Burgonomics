import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// These tests drive the REAL handleRazorpayWebhook (not a local
// re-implementation): replay idempotency via the audit-claim doc, stale-claim
// takeover, and unmatched-payment parking.

const { mockDb, savedDocs, notifySpy } = vi.hoisted(() => {
  // The webhook confirm path now satisfies the delivery-OTP invariant (B6/C12),
  // and getOtpHmacSecret() is FAIL-CLOSED, so this suite must provide the
  // dedicated secret exactly as a real deployment does (functions/.env sets it;
  // it is one of env.ts's REQUIRED_SECRETS). Without this, a delivery confirm
  // would throw instead of minting the handover hash.
  process.env.OTP_HMAC_SECRET = "test_otp_replay_webhook";
  // Notification boundary spy: the refund branch calls
  // dispatchCustomerAccountNotification once per NEW refund id. Hoisted so the
  // vi.mock factory below can close over the same instance. Hoisting two
  // independent vi.hoisted calls would break the shared mockDb/savedDocs
  // closure, so the spy lives in this one.
  const notifySpy = vi.fn(async (_request: any) => ({ outcome: "unknown" as const }));
  const savedDocs: Record<string, any> = {};
  // Real Firestore merge-set semantics for maps: fields are merged RECURSIVELY
  // ("Fields omitted from this set() call remain untouched"), and a
  // `FieldValue.delete()` on a nested field removes exactly that field. A
  // shallow spread would silently accept an empty-map patch that the real SDK
  // ignores, hiding a failed refund's surviving settlement entry.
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
      // orderPush.ts mock path writes through orderDoc.ref
      ref: docRef(colName, docId),
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const docPath = `${colName}/${docId}`;
      // RECURSIVE merge, exactly as the SDK documents it: an omitted field
      // survives, a `MOCK_DELETE` sentinel removes it. A shallow spread would
      // let an empty-map patch "clear" a map the real SDK keeps.
      savedDocs[docPath] =
        options?.merge && savedDocs[docPath] ? mergeInto(savedDocs[docPath], data) : data;
    }),
    // Mirrors Firestore create(): fails when the doc already exists.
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
      // Refund branch queries orders by payment id; additive — existing tests
      // never call where(), so this only serves the refund-parking test.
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
    // Transaction seam used by the refund.processed per-refund ledger.
    // Thin shim over the same doc mock.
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

// The refund branch announces a NEW refund id to the customer through this
// boundary. Spy on it only - the real dispatch would fan out to FCM, which this
// hermetic suite never touches. Everything else in the handler stays real.
vi.mock("../src/modules/tickets/supportNotifications", () => ({
  dispatchCustomerAccountNotification: (...args: unknown[]) => notifySpy(...args),
}));

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { config } from "../src/config/env";
import { branchMonthlyFeeId, istMonthKey } from "../src/modules/payments/monthlyFee";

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

const capturedPayload = (eventId: string) => ({
  id: eventId,
  event: "payment.captured",
  payload: {
    payment: {
      entity: {
        id: "pay_test_123",
        amount: 25000,
        currency: "INR",
        notes: { orderId: "order_replay_1", branchId: "branch_surat_01" },
      },
    },
  },
});


describe("r5 real-webhook settlement proofs", () => {
  let prevPg: boolean;
  let prevPp: boolean;
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevPg = config.mock.paymentGateway;
    prevPp = config.mock.petpoojaPos;
    config.mock.paymentGateway = true;
    config.mock.petpoojaPos = true;
  });
  afterEach(() => {
    config.mock.paymentGateway = prevPg;
    config.mock.petpoojaPos = prevPp;
  });

  it("payment.captured resolves a pending capture from the signed event time", async () => {
    // Razorpay docs /my/webhooks/payments.mdx, "Payment Captured": the provider
    // signs a top-level created_at; the payment entity only has created_at.
    const eventSec = Math.floor(Date.now() / 1000);
    const payload = {
      id: "evt_r5_capture",
      event: "payment.captured",
      created_at: eventSec,
      payload: { payment: { entity: {
        id: "pay_r5", amount: 25000, currency: "INR", captured: true,
        created_at: 1767225590,
        notes: { orderId: "order_r5_capture", branchId: "branch_surat_01" },
      } } },
    };
    savedDocs["orders/order_r5_capture"] = {
      id: "order_r5_capture", branchId: "branch_surat_01",
      status: { code: "PLACED" }, paymentStatus: "pending",
      settlementCaptureState: "pending", settlementCaptureUnresolved: true,
      pricing: { grandTotal: 250 }, totals: { grandTotal: 250 },
    };
    const r = mockReqRes(payload);
    await handleRazorpayWebhook(r.req, r.res);
    expect(r.out().statusCode).toBe(200);
    const doc = savedDocs["orders/order_r5_capture"];
    expect(doc.settlementEffectiveAtMs).toBe(eventSec * 1000);
    expect(doc.settlementCaptureUnresolved).toBe(false);
  });

  it("a replayed refund.processed promotes the processed map exactly once", async () => {
    savedDocs["orders/order_r5_refund"] = {
      id: "order_r5_refund", branchId: "branch_surat_01",
      payment: { razorpayPaymentId: "pay_r5_refund", status: "completed", capturedAmountPaise: 50000 },
      paymentChannel: "razorpay", refundLedger: { rf_r5: 500 },
      settlementProcessedRefunds: {}, refundedTotalPaise: 500,
      pricing: { grandTotal: 500 }, currency: "INR",
    };
    const payload = (id: string) => ({
      id, event: "refund.processed",
      payload: { refund: { entity: { id: "rf_r5", payment_id: "pay_r5_refund", amount: 500, currency: "INR" } } },
    });
    const first = mockReqRes(payload("evt_r5_ref_1"));
    await handleRazorpayWebhook(first.req, first.res);
    const replay = mockReqRes(payload("evt_r5_ref_2"));
    await handleRazorpayWebhook(replay.req, replay.res);
    expect(savedDocs["orders/order_r5_refund"].settlementProcessedRefunds).toEqual({ rf_r5: 500 });
  });

  it("refund.failed never strips a proven processed entry from the processed map", async () => {
    // Updated for Finding 2: this test previously pinned the buggy behaviour
    // where a contradictory refund.failed deleted settlementProcessedRefunds
    // and reduced the refunded total even though the refund had PROCESSED.
    savedDocs["orders/order_r5_failed"] = {
      id: "order_r5_failed", branchId: "branch_surat_01",
      payment: { razorpayPaymentId: "pay_r5_failed", status: "completed" },
      settlementProcessedRefunds: { rf_r5_fail: 500 }, refundLedger: { rf_r5_fail: 500 },
      refundedTotalPaise: 500,
    };
    const payload = {
      id: "evt_r5_fail", event: "refund.failed",
      payload: { refund: { entity: {
        id: "rf_r5_fail", payment_id: "pay_r5_failed",
        notes: { orderId: "order_r5_failed" }, amount: 500, currency: "INR",
      } } },
    };
    const r = mockReqRes(payload);
    await handleRazorpayWebhook(r.req, r.res);
    expect(r.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_r5_failed"].settlementProcessedRefunds).toEqual({ rf_r5_fail: 500 });
    expect(savedDocs["orders/order_r5_failed"].refundLedger).toEqual({ rf_r5_fail: 500 });
    expect(savedDocs["orders/order_r5_failed"].refundedTotalPaise).toBe(500);
  });

  it("refund.processed with non-INR currency parks with refund_processed_non_inr (M3)", async () => {
    savedDocs["orders/order_r5_usd"] = {
      id: "order_r5_usd", branchId: "branch_surat_01",
      payment: { razorpayPaymentId: "pay_r5_usd", status: "completed", capturedAmountPaise: 50000 },
      paymentChannel: "razorpay", refundLedger: {}, settlementProcessedRefunds: {},
      refundedTotalPaise: 0, pricing: { grandTotal: 500 }, currency: "INR",
    };
    const payload = {
      id: "evt_r5_usd", event: "refund.processed",
      payload: { refund: { entity: {
        id: "rf_r5_usd", payment_id: "pay_r5_usd", amount: 500, currency: "USD",
      } } },
    };
    const r = mockReqRes(payload);
    await handleRazorpayWebhook(r.req, r.res);
    expect(r.out().statusCode).toBe(200);
    const parked = savedDocs["unmatched_payments/ump_refund_evt_r5_usd"];
    expect(parked).toMatchObject({
      reason: "refund_processed_non_inr",
      currency: "USD",
      status: "needs_review",
    });
    expect(savedDocs["orders/order_r5_usd"].settlementProcessedRefunds).toEqual({});
  });
});
