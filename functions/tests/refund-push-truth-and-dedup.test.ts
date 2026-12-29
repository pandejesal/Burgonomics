/**
 * Refund push truth & per-refund notification dedup:
 *  1. Cancellation push partial-refund copy uses PROCESSED-only paise from
 *     `settlementProcessedRefunds` — never PENDING reservations in
 *     `refundLedger` / `refundedTotalPaise`.
 *  2. `refund.processed` customer push fires once per refund id even when
 *     `autoRefund` already wrote a PENDING `refundLedger[refundId]` reservation,
 *     and never repeats on redeliveries under new event ids.
 *
 * In-process document store, mocked FCM transport; no network or money moves.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockDb, savedDocs, pushToCustomer, sendMulticastFcm, sendStaff, ensure, claimAlert, settleAlert } =
  vi.hoisted(() => {
    process.env.OTP_HMAC_SECRET = "test_otp_refund_push_truth";
    const savedDocs: Record<string, any> = {};

    const clone = (v: any) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
    const stripDeletes = (data: any, target: any) => {
      const out = { ...target };
      for (const [k, v] of Object.entries(data)) {
        if (v === "MOCK_DELETE") delete out[k];
        else out[k] = v;
      }
      return out;
    };

    const docRef = (colName: string, docId: string): any => {
      const full = `${colName}/${docId}`;
      return {
        id: docId,
        path: full,
        get: vi.fn(async () => ({
          exists: !!savedDocs[full],
          data: () => clone(savedDocs[full]),
        })),
        set: vi.fn(async (data: any, options?: any) => {
          const prev = savedDocs[full] || {};
          const clean = stripDeletes(data, options?.merge ? prev : {});
          savedDocs[full] = options?.merge ? { ...prev, ...clean } : clean;
        }),
        create: vi.fn(async (data: any) => {
          if (savedDocs[full]) {
            const err: any = new Error("ALREADY_EXISTS");
            err.code = 6;
            throw err;
          }
          savedDocs[full] = stripDeletes(data, {});
        }),
        update: vi.fn(async (data: any) => {
          savedDocs[full] = stripDeletes(data, savedDocs[full] || {});
        }),
      };
    };

    const getPath = (obj: any, path: string) =>
      path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

    const mockDb: any = {
      collection: (colName: string) => ({
        doc: (docId?: string) =>
          docRef(colName, docId || `mock_${Math.random().toString(36).slice(2, 8)}`),
        where: (field: string, _op: string, value: any) => ({
          limit: (_n: number) => ({
            get: vi.fn(async () => {
              const docs = Object.entries(savedDocs)
                .filter(([k, v]) => k.startsWith("orders/") && getPath(v, field) === value)
                .map(([k, v]) => ({
                  id: k.split("/")[1],
                  ref: docRef("orders", k.split("/")[1]),
                  data: () => clone(v),
                }));
              return { empty: docs.length === 0, docs };
            }),
          }),
          get: vi.fn(async () => {
            const docs = Object.entries(savedDocs)
              .filter(([k, v]) => k.startsWith(`${colName}/`) && getPath(v, field) === value)
              .map(([k, v]) => ({
                id: k.split("/").slice(1).join("/"),
                ref: docRef(colName, k.slice(colName.length + 1)),
                data: () => clone(v),
              }));
            return { empty: docs.length === 0, docs, size: docs.length };
          }),
        }),
      }),
      runTransaction: vi.fn(async (fn: (tx: any) => Promise<any>) =>
        fn({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
          update: (ref: any, data: any) => ref.update(data),
          delete: (ref: any) => ref.update({ MOCK_DELETE: "MOCK_DELETE" }),
        })
      ),
    };

    return {
      mockDb,
      savedDocs,
      pushToCustomer: vi.fn(async (..._args: any[]) => ({ outcome: "sent" })),
      sendMulticastFcm: vi.fn(async () => ({ successCount: 1, failureCount: 0, prunedTokens: [] })),
      sendStaff: vi.fn(async () => true),
      ensure: vi.fn(),
      claimAlert: vi.fn(async () => ({ claimed: false, reason: "already_delivered" })),
      settleAlert: vi.fn(async () => undefined),
    };
  });

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    arrayRemove: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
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

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "err-id"),
  captureWarningSnapshot: vi.fn(async () => "warn-id"),
}));
vi.mock("../src/modules/notifications/fcmClient", () => ({
  pushToCustomer,
  sendMulticastFcm,
  sendFcmMessage: sendStaff,
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  FCM_SEND_TIMEOUT_MS: 10_000,
}));
vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForCashOrderOnAccept: vi.fn(async () => false),
  pushKotForServerCashOrderOnCreate: vi.fn(async () => false),
}));
vi.mock("../src/modules/orders/cancelRefundObligation", async () => {
  const actual: any = await vi.importActual("../src/modules/orders/cancelRefundObligation");
  return {
    ...actual,
    ensureCancelledPaidRefundObligation: ensure,
    claimRefundReviewAlert: claimAlert,
    settleRefundReviewAlert: settleAlert,
  };
});

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { handleOrderStatusChanged } from "../src/modules/notifications/triggers";
import { buildCustomerOrderUpdateMessage } from "../src/modules/notifications/templates";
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

const refundEvent = (
  eventId: string,
  refundId: string,
  paymentId: string,
  amountPaise: number,
  event = "refund.processed"
) => ({
  id: eventId,
  event,
  payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount: amountPaise, currency: "INR" } },
  },
});

function refundProcessedPushes() {
  return pushToCustomer.mock.calls.filter((c: any[]) => c[3]?.type === "refund_processed");
}

describe("refund.processed customer push after autoRefund PENDING reservation", () => {
  let prevPg = false;
  let prevPp = false;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    vi.clearAllMocks();
    prevPg = config.mock.paymentGateway;
    prevPp = config.mock.petpoojaPos;
    config.mock.paymentGateway = true;
    config.mock.petpoojaPos = true;
    ensure.mockResolvedValue({ created: false, amountPaise: 0 });
  });

  afterEach(() => {
    config.mock.paymentGateway = prevPg;
    config.mock.petpoojaPos = prevPp;
  });

  it("(a) notifies ONCE on refund.processed when autoRefund already wrote refundLedger, not again on replay", async () => {
    // autoRefund PENDING reservation: refundLedger + refundedTotalPaise written,
    // settlementProcessedRefunds absent, refundStatus still pending.
    savedDocs["orders/order_auto_pend"] = {
      id: "order_auto_pend",
      customerId: "cust_auto_1",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_auto_1", status: "completed", capturedAmountPaise: 50000 },
      refundStatus: "refund_pending",
      refundId: "rfnd_auto_1",
      refundLedger: { rfnd_auto_1: 15000 },
      refundedTotalPaise: 15000,
    };

    const first = mockReqRes(refundEvent("evt_auto_1", "rfnd_auto_1", "pay_auto_1", 15000));
    await handleRazorpayWebhook(first.req, first.res);
    expect(first.out().statusCode).toBe(200);
    expect(refundProcessedPushes()).toHaveLength(1);
    expect(refundProcessedPushes()[0][2]).toContain("₹150");
    expect(savedDocs["orders/order_auto_pend"].refundProcessedPushNotified).toHaveProperty(
      "rfnd_auto_1"
    );
    // Ledger amount still counted exactly once (autoRefund entry not double-summed).
    expect(savedDocs["orders/order_auto_pend"].refundedTotalPaise).toBe(15000);
    expect(savedDocs["orders/order_auto_pend"].settlementProcessedRefunds).toEqual({
      rfnd_auto_1: 15000,
    });

    // Same event redelivery and new-event-id redelivery both stay silent.
    const redeliver = mockReqRes(refundEvent("evt_auto_1", "rfnd_auto_1", "pay_auto_1", 15000));
    await handleRazorpayWebhook(redeliver.req, redeliver.res);
    const newEventReplay = mockReqRes(refundEvent("evt_auto_2", "rfnd_auto_1", "pay_auto_1", 15000));
    await handleRazorpayWebhook(newEventReplay.req, newEventReplay.res);
    expect(redeliver.out().statusCode).toBe(200);
    expect(newEventReplay.out().statusCode).toBe(200);
    expect(refundProcessedPushes()).toHaveLength(1);

    // A distinct second refund notifies with its own ₹ amount.
    const second = mockReqRes(refundEvent("evt_auto_3", "rfnd_auto_2", "pay_auto_1", 5000));
    await handleRazorpayWebhook(second.req, second.res);
    expect(second.out().statusCode).toBe(200);
    expect(refundProcessedPushes()).toHaveLength(2);
    expect(refundProcessedPushes()[1][2]).toContain("₹50");
    // Prior notified keys survive the nested-map merge.
    expect(Object.keys(savedDocs["orders/order_auto_pend"].refundProcessedPushNotified).sort()).toEqual([
      "rfnd_auto_1",
      "rfnd_auto_2",
    ]);
  });

  it("(b) webhook-first refund (no prior refundLedger entry) still notifies ONCE", async () => {
    savedDocs["orders/order_webhook_first"] = {
      id: "order_webhook_first",
      customerId: "cust_wf_1",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_wf_1", status: "completed", capturedAmountPaise: 40000 },
    };

    const first = mockReqRes(refundEvent("evt_wf_1", "rfnd_wf_1", "pay_wf_1", 12500));
    await handleRazorpayWebhook(first.req, first.res);
    expect(first.out().statusCode).toBe(200);
    expect(refundProcessedPushes()).toHaveLength(1);
    expect(refundProcessedPushes()[0][2]).toContain("₹125");

    const replay = mockReqRes(refundEvent("evt_wf_2", "rfnd_wf_1", "pay_wf_1", 12500));
    await handleRazorpayWebhook(replay.req, replay.res);
    expect(replay.out().statusCode).toBe(200);
    expect(refundProcessedPushes()).toHaveLength(1);
  });

  it("never sends a refund-processed push for refund.created or refund.failed", async () => {
    savedDocs["orders/order_nonprocessed"] = {
      id: "order_nonprocessed",
      customerId: "cust_np_1",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_np_1", status: "completed", capturedAmountPaise: 40000 },
    };

    const created = mockReqRes(refundEvent("evt_np_1", "rfnd_np_1", "pay_np_1", 10000, "refund.created"));
    await handleRazorpayWebhook(created.req, created.res);
    const failed = mockReqRes(refundEvent("evt_np_2", "rfnd_np_1", "pay_np_1", 10000, "refund.failed"));
    await handleRazorpayWebhook(failed.req, failed.res);

    expect(created.out().statusCode).toBe(200);
    expect(refundProcessedPushes()).toHaveLength(0);
    expect(savedDocs["orders/order_nonprocessed"].refundProcessedPushNotified).toBeUndefined();
  });
});

describe("cancellation push partial refund copy uses processed-only paise", () => {
  const paidCancelled = (overrides: Record<string, any> = {}) => ({
    shortCode: "BG-88",
    branchId: "branch_a",
    customerId: "cust_cancel_1",
    status: { code: "CANCELLED", terminal: true },
    paymentChannel: "razorpay",
    payment: { method: "online", razorpayPaymentId: "pay_cancel_1", capturedAmountPaise: 50000 },
    ...overrides,
  });

  const customerPushBody = () => {
    expect(sendMulticastFcm).toHaveBeenCalledTimes(1);
    return (sendMulticastFcm.mock.calls[0][1] as any).notification.body as string;
  };

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    vi.clearAllMocks();
    savedDocs["users/cust_cancel_1"] = { fcmTokens: ["tok_cust_1"] };
    ensure.mockResolvedValue({ created: false, amountPaise: 20000 });
  });

  it("(c1) ₹200 pending + ₹100 processed states ONLY the ₹100 partial, never ₹300", async () => {
    await handleOrderStatusChanged(
      "ord_mix_1",
      paidCancelled({ status: { code: "PREPARING" } }),
      paidCancelled({
        refundStatus: "refund_pending",
        refundLedger: { rfnd_pend: 20000, rfnd_done: 10000 },
        refundedTotalPaise: 30000,
        settlementProcessedRefunds: { rfnd_done: 10000 },
      })
    );

    const body = customerPushBody();
    expect(body).toContain("partial refund of ₹100 has already been processed");
    expect(body).not.toContain("₹300");
    expect(body).not.toContain("₹200");
  });

  it("(c2) pending-only ₹200 reservation (no processed map) renders NO 'already been processed' sentence", async () => {
    await handleOrderStatusChanged(
      "ord_pend_only",
      paidCancelled({ status: { code: "PREPARING" } }),
      paidCancelled({
        refundStatus: "refund_pending",
        refundLedger: { rfnd_pend: 20000 },
        refundedTotalPaise: 20000,
      })
    );

    const body = customerPushBody();
    expect(body).not.toContain("already been processed");
    expect(body).not.toContain("₹200");
    expect(body).not.toContain("₹0");
    expect(body).not.toContain("has been initiated");
  });

  it("(c3) pending-only reservation with a queued review row still says awaiting review, not processed", async () => {
    ensure.mockResolvedValue({
      created: false,
      amountPaise: 20000,
      pendingRefundId: "refund_row_pend_1",
    });
    await handleOrderStatusChanged(
      "ord_pend_review",
      paidCancelled({ status: { code: "PREPARING" } }),
      paidCancelled({
        refundStatus: "refund_pending",
        refundLedger: { rfnd_pend: 20000 },
        refundedTotalPaise: 20000,
        settlementProcessedRefunds: {},
      })
    );

    const body = customerPushBody();
    expect(body).toContain("awaiting review");
    expect(body).not.toContain("already been processed");
    expect(body).not.toContain("₹200");
  });

  it("legacy top-level refundStatus/refundedTotalPaise without settlementProcessedRefunds never claims a processed partial amount", async () => {
    await handleOrderStatusChanged(
      "ord_legacy_partial",
      paidCancelled({ status: { code: "PREPARING" } }),
      paidCancelled({
        refundStatus: "partially_refunded",
        refundAmount: 150,
        refundedTotalPaise: 15000,
      })
    );

    const body = customerPushBody();
    expect(body).not.toContain("already been processed");
    expect(body).not.toContain("₹150");
  });

  it("template CANCELLED body omits the partial-refund sentence for 0 or negative partiallyRefundedPaise", () => {
    for (const val of [0, -100, undefined, Number.NaN]) {
      const msg = buildCustomerOrderUpdateMessage(
        "tok",
        { id: "o1", orderNumber: "BG-1", paymentCaptured: true, partiallyRefundedPaise: val },
        "CANCELLED"
      );
      expect(msg.notification?.body).not.toContain("already been processed");
      expect(msg.notification?.body).not.toContain("₹0");
    }
  });
});
