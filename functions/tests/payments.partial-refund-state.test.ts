import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Lane 08 (payments) — partial-refund STATE regression.
//
// Defect: both the refund.processed webhook and the autoRefund post-gateway
// write plainly stamp refundStatus="refunded", and the refund-claim guard in
// razorpay.service.ts then treats that status as TERMINAL. A first PARTIAL
// refund therefore (1) brands a half-refunded order "fully refunded" on the
// board, and (2) 409-blocks the designed remainder refund the cumulative cap
// logic explicitly supports ("refund the remaining Xpa explicitly").
//
// Fixed behavior pinned here:
//  - a partial refund (below the KNOWN capture) records refundStatus=
//    "partially_refunded", never a forward lie to the board;
//  - reaching the capture (webhook ledger OR autoRefund write) records
//    "refunded" — the full-refund truth, exactly at the boundary;
//  - the claim guard refuses a further refund ONLY when the recorded ledger
//    total proves the capture is fully refunded, and keeps the legacy
//    unknown-capture semantics (replay same amount, refuse other amounts).
//
// HONESTY LIMIT: offline, in-process document store — no network, no provider
// SDK call, no secret, no real money. Gateway POSTs are the repo's mock branch.
const { mockDb, savedDocs } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_razorpay_partial_refund";
  const savedDocs: Record<string, any> = {};
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] =
        options?.merge && savedDocs[docPath] ? { ...savedDocs[docPath], ...data } : data;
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
  return { mockDb, savedDocs };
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

const couponSettle = vi.hoisted(() => ({ settleCouponOnTerminalRefund: vi.fn(async () => "released") }));
const coins = vi.hoisted(() => ({
  restoreRedeemedCoins: vi.fn(async () => ({ restored: 0, balanceAfter: 0, alreadyDone: true })),
}));
vi.mock("../src/modules/coupons/couponAuthority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/coupons/couponAuthority")>()),
  settleCouponOnTerminalRefund: couponSettle.settleCouponOnTerminalRefund,
}));
vi.mock("../src/modules/customers/customerCoins", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/customers/customerCoins")>()),
  restoreRedeemedCoins: coins.restoreRedeemedCoins,
}));

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { autoRefund } from "../src/modules/payments/razorpay.service";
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

const refundPayload = (eventId: string, refundId: string, paymentId: string, amountPaise: number) => ({
  id: eventId,
  event: "refund.processed",
  payload: {
    refund: {
      entity: { id: refundId, payment_id: paymentId, amount: amountPaise, currency: "INR" },
    },
  },
});

describe("partial refund state (webhook + claim guard)", () => {
  let prevPg = false;
  let prevPp = false;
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

  it("refunds to the capture boundary: webhook ledger flips the status to total ≥ capture", async () => {
    savedDocs["orders/order_pr_1"] = {
      id: "order_pr_1",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_pr_1", status: "completed", capturedAmountPaise: 30000 },
    };

    // £— ₹50 of ₹300: first partial must say partially_refunded, not refunded.
    let call = mockReqRes(refundPayload("evt_pr_1", "rfnd_pr_1", "pay_pr_1", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_pr_1"]).toMatchObject({
      refundedTotalPaise: 5000,
      refundLedger: { rfnd_pr_1: 5000 },
    });
    expect(savedDocs["orders/order_pr_1"].refundStatus).toBe("partially_refunded");

    // ₹250 more: cumulatively at the ₹300 capture — full-refund truth now.
    call = mockReqRes(refundPayload("evt_pr_2", "rfnd_pr_2", "pay_pr_1", 25000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_pr_1"]).toMatchObject({
      refundedTotalPaise: 30000,
      refundStatus: "refunded",
    });
  });

  it("reads the capture from the dotted-literal shape too (B4: dotted writers are honored)", async () => {
    savedDocs["orders/order_pr_1d"] = {
      id: "order_pr_1d",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_pr_1d", status: "completed" },
      // Dotted-literal writer shape (merge-set writers), not the nested map.
      "payment.capturedAmountPaise": 10000,
    };
    const call = mockReqRes(refundPayload("evt_pr_1d", "rfnd_pr_1d", "pay_pr_1d", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    // Capture known through the dotted shape: ₹50 of ₹100 is PARTIAL.
    expect(savedDocs["orders/order_pr_1d"].refundStatus).toBe("partially_refunded");
    expect(savedDocs["orders/order_pr_1d"].refundedTotalPaise).toBe(5000);
  });

  it("never infers a FULL refund when the capture amount is unknown", async () => {
    savedDocs["orders/order_pr_1"] = {
      id: "order_pr_1",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_pr_1", status: "completed" },
    };
    const call = mockReqRes(refundPayload("evt_pr_u1", "rfnd_pr_u1", "pay_pr_1", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    // No capture on record means we cannot prove the refund is FULL. The
    // honest state is the partial (understated) one plus the review flag —
    // never the terminal "refunded" that would assert more than we know.
    expect(savedDocs["orders/order_pr_1"].refundStatus).toBe("partially_refunded");
    expect(savedDocs["orders/order_pr_1"].payment.refundStatus).toBe("partially_refunded");
    expect(savedDocs["orders/order_pr_1"].refundNeedsReview).toBe(true);
    expect(savedDocs["orders/order_pr_1"].refundCaptureAmountUnknown).toBe(true);
    expect(savedDocs["orders/order_pr_1"].refundedTotalPaise).toBe(5000);
  });

  it("does not set the unknown-capture marker when the capture is known", async () => {
    savedDocs["orders/order_pr_known"] = {
      id: "order_pr_known",
      paymentStatus: "completed",
      payment: {
        razorpayPaymentId: "pay_pr_known",
        status: "completed",
        capturedAmountPaise: 30000,
      },
    };
    const call = mockReqRes(
      refundPayload("evt_pr_known", "rfnd_pr_known", "pay_pr_known", 5000)
    );
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_pr_known"].refundStatus).toBe("partially_refunded");
    expect(savedDocs["orders/order_pr_known"].refundNeedsReview).toBeUndefined();
    expect(savedDocs["orders/order_pr_known"].refundCaptureAmountUnknown).toBeUndefined();
  });

  it("autoRefund records a partial below the capture as partially_refunded", async () => {
    savedDocs["orders/ord_pr_2"] = {
      payment: { razorpayPaymentId: "pay_pr_2" },
      pricing: { grandTotal: 300 },
    };
    const res: any = await autoRefund({
      orderId: "ord_pr_2",
      razorpayPaymentId: "pay_pr_2",
      amountRupees: 50,
      reason: "item rejection",
    });
    expect(res.status).toBe("processed");
    expect(savedDocs["orders/ord_pr_2"]).toMatchObject({
      refundedTotalPaise: 5000,
      refundStatus: "partially_refunded",
    });
  });

  it("does NOT block the designed remainder refund after a first partial", async () => {
    // Document state EXACTLY as today's webhook stamps it after a ₹50 partial
    // of a ₹300 order — including the too-forward "refunded" status.
    savedDocs["orders/ord_pr_3"] = {
      payment: { razorpayPaymentId: "pay_pr_3" },
      pricing: { grandTotal: 300 },
      refundStatus: "refunded",
      refundId: "rfnd_pr_3a",
      refundAmount: 50,
      refundLedger: { rfnd_pr_3a: 5000 },
      refundedTotalPaise: 5000,
    };
    const second: any = await autoRefund({
      orderId: "ord_pr_3",
      razorpayPaymentId: "pay_pr_3",
      amountRupees: 250,
      reason: "remainder",
    });
    expect(second.status).toBe("processed");
    const order = savedDocs["orders/ord_pr_3"];
    expect(order.refundedTotalPaise).toBe(30000);
    expect(order.refundStatus).toBe("refunded");
    // Each gateway refund id is accounted exactly once.
    expect(order.refundLedger).toMatchObject({ rfnd_pr_3a: 5000 });
    expect(Object.keys(order.refundLedger)).toHaveLength(2);
  });

  it("still refuses a further refund once the capture IS fully refunded (409 ALREADY_REFUNDED)", async () => {
    savedDocs["orders/ord_pr_4"] = {
      payment: { razorpayPaymentId: "pay_pr_4" },
      pricing: { grandTotal: 300 },
      refundStatus: "refunded",
      refundId: "rfnd_pr_4a",
      refundAmount: 300,
      refundLedger: { rfnd_pr_4a: 30000 },
      refundedTotalPaise: 30000,
    };
    await expect(
      autoRefund({ orderId: "ord_pr_4", razorpayPaymentId: "pay_pr_4", amountRupees: 100 })
    ).rejects.toMatchObject({ statusCode: 409, code: "ALREADY_REFUNDED" });
  });

  it("keeps legacy replay semantics for unknown-capture refunds (same amount replays, others refused)", async () => {
    savedDocs["orders/ord_pr_5"] = {
      payment: { razorpayPaymentId: "pay_pr_5" },
      // NO pricing on purpose: an order whose capture paise are unknown keeps
      // the legacy status-only semantics below (replay by amount, refuse the
      // rest). This mirrors pre-ledger production docs.
      // Legacy shape: status says refunded but the ledger/capture cannot prove
      // it — replay-by-amount is still honored below via the documented
      // unknown-capture path.
      refundStatus: "refunded",
      refundId: "rfnd_pr_5a",
      refundAmount: 50,
      refundedTotalPaise: 5000,
    };
    const first: any = await autoRefund({
      orderId: "ord_pr_5",
      razorpayPaymentId: "pay_pr_5",
      amountRupees: 50,
    });
    // The mock gateway always "succeeds", so a passthrough would mint a fresh
    // rfnd id; a replay must return the STORED receipt instead.
    expect(first.id).toBe("rfnd_pr_5a");
    expect(first.reused).toBe(true);

    await expect(
      autoRefund({ orderId: "ord_pr_5", razorpayPaymentId: "pay_pr_5", amountRupees: 100 })
    ).rejects.toMatchObject({ statusCode: 409, code: "ALREADY_REFUNDED" });
  });

  it("does not over-refund: a partial that exceeds the remaining refundable total is refused", async () => {
    savedDocs["orders/ord_pr_6"] = {
      payment: { razorpayPaymentId: "pay_pr_6" },
      pricing: { grandTotal: 300 },
      refundStatus: "partially_refunded",
      refundLedger: { rfnd_pr_6a: 10000 },
      refundedTotalPaise: 10000,
    };
    await expect(
      autoRefund({ orderId: "ord_pr_6", razorpayPaymentId: "pay_pr_6", amountRupees: 250 })
    ).rejects.toMatchObject({ statusCode: 400, code: "REFUND_EXCEEDS_REMAINING" });
  });

  // ── Review finding M1: the cap is LEDGER-authoritative — a scalar total
  // lagging the webhook's ledger must not inflate the refundable remainder. ──
  it("caps against max(total, ledgerSum), not the lagging scalar total alone", async () => {
    savedDocs["orders/ord_pr_7"] = {
      payment: { razorpayPaymentId: "pay_pr_7" },
      pricing: { grandTotal: 300 },
      refundStatus: "partially_refunded",
      refundLedger: { rfnd_pr_7a: 20000 },
      refundedTotalPaise: 10000, // scalar lags the ledger by ₹100
    };
    // Ledger says ₹200 of ₹300 already refunded; the scalar claims ₹100.
    // Requesting ₹150: the scalar cap would allow it (₹100 + ₹150 ≤ ₹300)
    // and over-refund to ₹350 of ₹300 — the ledger-authoritative cap refuses.
    // (₹150 is not a replay: no ledger entry of that amount exists.)
    await expect(
      autoRefund({ orderId: "ord_pr_7", razorpayPaymentId: "pay_pr_7", amountRupees: 150 })
    ).rejects.toMatchObject({ statusCode: 400, code: "REFUND_EXCEEDS_REMAINING" });

    // The true remainder (₹100) still goes through and the total converges.
    const res: any = await autoRefund({
      orderId: "ord_pr_7",
      razorpayPaymentId: "pay_pr_7",
      amountRupees: 100,
    });
    expect(res.status).toBe("processed");
    const order = savedDocs["orders/ord_pr_7"];
    expect(order.refundedTotalPaise).toBe(30000);
    expect(order.refundStatus).toBe("refunded");
    expect(Object.keys(order.refundLedger)).toHaveLength(2);
  });

  // ── Legacy pre-ledger scalar receipt: real money already returned must be
  // represented in the ledger, otherwise a later partial overwrites the only
  // record of it and the monotonic total understates what was returned. ──
  it("folds a legacy scalar receipt into the ledger so webhook refunds are not understated", async () => {
    savedDocs["orders/order_pr_legacy_scalar"] = {
      id: "order_pr_legacy_scalar",
      paymentStatus: "completed",
      payment: {
        razorpayPaymentId: "pay_pr_legacy_scalar",
        status: "completed",
        capturedAmountPaise: 10000,
      },
      refundStatus: "partially_refunded",
      refundId: "rfnd_legacy",
      refundAmount: 50, // ₹50 = 5000pa already returned, no ledger entry
    };

    let call = mockReqRes(
      refundPayload("evt_pr_ls_1", "rfnd_new_a", "pay_pr_legacy_scalar", 3000)
    );
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_pr_legacy_scalar"]).toMatchObject({
      refundedTotalPaise: 8000,
      refundStatus: "partially_refunded",
      refundLedger: { rfnd_legacy: 5000, rfnd_new_a: 3000 },
    });

    call = mockReqRes(
      refundPayload("evt_pr_ls_2", "rfnd_new_b", "pay_pr_legacy_scalar", 2000)
    );
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_pr_legacy_scalar"]).toMatchObject({
      refundedTotalPaise: 10000,
      refundStatus: "refunded",
      refundLedger: { rfnd_legacy: 5000, rfnd_new_a: 3000, rfnd_new_b: 2000 },
    });
  });

  // ── Review finding B2: replay identity is ledger-keyed — the (order,
  // amount) refund replays its stored receipt; a DIFFERENT amount is a new
  // refund. Also pins the gateway-echo double-count fix (M2). ──
  it("replays a retry of an earlier partial from the ledger, without a second POST or double count", async () => {
    savedDocs["orders/ord_pr_8"] = {
      payment: { razorpayPaymentId: "pay_pr_8" },
      pricing: { grandTotal: 300 },
      refundStatus: "partially_refunded",
      refundId: "rfnd_pr_8b",
      refundAmount: 100, // last scalar is the SECOND refund, not the retry target
      refundLedger: { rfnd_pr_8a: 5000, rfnd_pr_8b: 10000 },
      refundedTotalPaise: 15000,
    };
    // Retrying the ORIGINAL ₹50 refund must return rfnd_pr_8a (its ledger
    // amount matches), never POST a fresh refund that re-adds ₹50.
    const retried: any = await autoRefund({
      orderId: "ord_pr_8",
      razorpayPaymentId: "pay_pr_8",
      amountRupees: 50,
    });
    expect(retried.id).toBe("rfnd_pr_8a");
    expect(retried.reused).toBe(true);
    const order = savedDocs["orders/ord_pr_8"];
    expect(order.refundedTotalPaise).toBe(15000);
    expect(Object.keys(order.refundLedger)).toHaveLength(2);
  });

  // ── Review finding M4: a full-request doc (refundAmount === null) is
  // terminal even when the gateway echo trails the capture — refunding may
  // not restart after a genuine full refund. ──
  it("treats a full-request refunded doc as terminal even if the echoed total is below the capture", async () => {
    savedDocs["orders/ord_pr_9"] = {
      payment: { razorpayPaymentId: "pay_pr_9" },
      pricing: { grandTotal: 300 },
      refundStatus: "refunded",
      refundId: "rfnd_pr_9a",
      refundAmount: null, // full-request shape, echo (mock 10000) < capture 30000
      refundLedger: { rfnd_pr_9a: 10000 },
      refundedTotalPaise: 10000,
    };
    await expect(
      autoRefund({ orderId: "ord_pr_9", razorpayPaymentId: "pay_pr_9", amountRupees: 50 })
    ).rejects.toMatchObject({ statusCode: 409, code: "ALREADY_REFUNDED" });
    await expect(
      autoRefund({ orderId: "ord_pr_9", razorpayPaymentId: "pay_pr_9" })
    ).rejects.toMatchObject({ statusCode: 409, code: "ALREADY_REFUNDED" });
  });

  // ── Review finding B1: payment.capturedAmountPaise is the capture AUTHORITY
  // (a discounted payable captures less than the priced total). ──
  it("caps partial refunds against the live capture, not the priced total", async () => {
    savedDocs["orders/ord_pr_10"] = {
      payment: { razorpayPaymentId: "pay_pr_10", capturedAmountPaise: 30000 },
      pricing: { grandTotal: 500 }, // priced higher than the actual capture
    };
    // ₹350 exceeds the ₹300 CAPTURE but is under the ₹500 price: the capture
    // authority must refuse — the gateway holds only ₹300.
    await expect(
      autoRefund({ orderId: "ord_pr_10", razorpayPaymentId: "pay_pr_10", amountRupees: 350 })
    ).rejects.toMatchObject({ statusCode: 400, code: "REFUND_EXCEEDS_REMAINING" });

    // Up to the true capture is fine, and completion flips the status there.
    const res: any = await autoRefund({
      orderId: "ord_pr_10",
      razorpayPaymentId: "pay_pr_10",
      amountRupees: 300,
    });
    expect(res.status).toBe("processed");
    expect(savedDocs["orders/ord_pr_10"].refundStatus).toBe("refunded");
  });

  // ── Review finding B6: a second partial on an UNKNOWN-capture doc cannot
  // be bounded — fail closed instead of refunding blindly. ──
  it("fails closed on a second partial when the capture amount is unknown", async () => {
    savedDocs["orders/ord_pr_11"] = {
      payment: { razorpayPaymentId: "pay_pr_11" },
      // no pricing, no captured stamp — capture unknown
      refundStatus: "partially_refunded",
      refundId: "rfnd_pr_11a",
      refundLedger: { rfnd_pr_11a: 5000 },
      refundedTotalPaise: 5000,
    };
    await expect(
      autoRefund({ orderId: "ord_pr_11", razorpayPaymentId: "pay_pr_11", amountRupees: 30 })
    ).rejects.toMatchObject({ statusCode: 409, code: "REFUND_CAPTURE_UNKNOWN" });
  });

  // Review 5 finding 5: the webhook now stamps an unknown-capture refund as
  // partially_refunded (never the terminal "refunded"). A later FULL request is
  // still unbounded, so it must stay refused — the honest status must not
  // re-open a double-refund path.
  it("refuses a full refund after an unknown-capture partial", async () => {
    savedDocs["orders/ord_pr_unknown_full"] = {
      payment: { razorpayPaymentId: "pay_pr_unknown_full" },
      refundStatus: "partially_refunded",
      refundId: "rfnd_unknown_partial",
      refundAmount: 50,
      refundLedger: { rfnd_unknown_partial: 5000 },
      refundedTotalPaise: 5000,
      refundCaptureAmountUnknown: true,
    };
    await expect(
      autoRefund({ orderId: "ord_pr_unknown_full", razorpayPaymentId: "pay_pr_unknown_full" })
    ).rejects.toMatchObject({ statusCode: 409, code: "REFUND_CAPTURE_UNKNOWN" });
  });

  // P2: a partial request with NO capture authority (no pricing total, no
  // capturedAmountPaise) must not be stamped terminal "refunded" — nothing
  // proves it reached the capture, and the terminal stamp blocks the remainder.
  it("stamps a partial refund partially_refunded when the capture authority is unknown", async () => {
    savedDocs["orders/ord_pr_unknown_partial"] = {
      payment: { razorpayPaymentId: "pay_pr_unknown_partial" },
    };
    const res: any = await autoRefund({
      orderId: "ord_pr_unknown_partial",
      razorpayPaymentId: "pay_pr_unknown_partial",
      amountRupees: 50,
      reason: "partial, unknown capture",
    });
    expect(res.status).toBe("processed");
    const order = savedDocs["orders/ord_pr_unknown_partial"];
    expect(order).toMatchObject({
      refundedTotalPaise: 5000,
      refundStatus: "partially_refunded",
    });
    expect(order.payment.refundStatus).toBe("partially_refunded");
  });

  it("stamps a full refund refunded even when the capture authority is unknown", async () => {
    savedDocs["orders/ord_pr_unknown_fullonly"] = {
      payment: { razorpayPaymentId: "pay_pr_unknown_fullonly" },
    };
    const res: any = await autoRefund({
      orderId: "ord_pr_unknown_fullonly",
      razorpayPaymentId: "pay_pr_unknown_fullonly",
      reason: "full, unknown capture",
    });
    expect(res.status).toBe("processed");
    expect(savedDocs["orders/ord_pr_unknown_fullonly"].refundStatus).toBe("refunded");
    expect(savedDocs["orders/ord_pr_unknown_fullonly"].payment.refundStatus).toBe("refunded");
  });
});

/**
 * The ORDINARY refund lane must return a COMMITTED coupon on a FULL refund.
 * Previously only the capture-compensation lanes did, so a paid order with a
 * committed coupon, cancelled and fully refunded through the refunds queue,
 * kept the coupon burned (cap + per-customer quota) with no automatic repair.
 */
describe("refund.processed coupon settlement wiring", () => {
  let prevPg = false;
  let prevPp = false;
  beforeEach(() => {
    couponSettle.settleCouponOnTerminalRefund.mockClear();
    coins.restoreRedeemedCoins.mockClear();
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

  it("settles the coupon ONLY when the refund reaches the KNOWN capture", async () => {
    savedDocs["orders/order_cp_full"] = {
      id: "order_cp_full",
      paymentStatus: "completed",
      couponIntentId: "pi_cp_full",
      payment: { razorpayPaymentId: "pay_cp_full", status: "completed", capturedAmountPaise: 30000 },
    };

    // Partial (₹50 of ₹300): the sale has not fully unwound, so the coupon stays.
    let call = mockReqRes(refundPayload("evt_cp_1", "rfnd_cp_1", "pay_cp_full", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();

    // To the capture boundary: the committed coupon must be returned.
    call = mockReqRes(refundPayload("evt_cp_2", "rfnd_cp_2", "pay_cp_full", 25000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledTimes(1);
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledWith(
      "order_cp_full",
      "pi_cp_full",
      expect.any(Number),
      { refundProven: true }
    );
  });

  it("never settles a coupon when the capture amount is UNKNOWN", async () => {
    savedDocs["orders/order_cp_unknown"] = {
      id: "order_cp_unknown",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_cp_unknown", status: "completed" },
    };
    const call = mockReqRes(refundPayload("evt_cp_u1", "rfnd_cp_u1", "pay_cp_unknown", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
  });
});

describe("refund.processed Grill-Coins restore wiring", () => {
  let prevPg = false;
  let prevPp = false;
  beforeEach(() => {
    coins.restoreRedeemedCoins.mockClear();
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

  it("restores redeemed coins only on a FULL refund, never a partial or unknown capture", async () => {
    savedDocs["orders/order_coins_full"] = {
      id: "order_coins_full",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_coins_full", status: "completed", capturedAmountPaise: 30000 },
    };

    let call = mockReqRes(refundPayload("evt_coins_1", "rfnd_coins_1", "pay_coins_full", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();

    call = mockReqRes(refundPayload("evt_coins_2", "rfnd_coins_2", "pay_coins_full", 25000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledTimes(1);
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledWith({ orderId: "order_coins_full" });
  });

  it("never restores coins when the capture amount is unknown", async () => {
    savedDocs["orders/order_coins_unknown"] = {
      id: "order_coins_unknown",
      paymentStatus: "completed",
      payment: { razorpayPaymentId: "pay_coins_unknown", status: "completed" },
    };
    const call = mockReqRes(
      refundPayload("evt_coins_u1", "rfnd_coins_u1", "pay_coins_unknown", 5000)
    );
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();
  });
});

describe("Wave D1 refund ledger + autoRefund coupon settlement", () => {
  let prevPg = false;
  let prevPp = false;
  beforeEach(() => {
    couponSettle.settleCouponOnTerminalRefund.mockClear();
    coins.restoreRedeemedCoins.mockClear();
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

  it("autoRefund settles a committed coupon only on a FULL proven refund", async () => {
    savedDocs["orders/order_ar_cp_partial"] = {
      id: "order_ar_cp_partial",
      couponIntentId: "pi_ar_cp_partial",
      payment: {
        razorpayPaymentId: "pay_ar_cp_partial",
        status: "completed",
        capturedAmountPaise: 30000,
      },
      pricing: { grandTotal: 300 },
    };
    await autoRefund({
      orderId: "order_ar_cp_partial",
      razorpayPaymentId: "pay_ar_cp_partial",
      amountRupees: 100,
      reason: "partial",
    });
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();

    savedDocs["orders/order_ar_cp_full"] = {
      id: "order_ar_cp_full",
      couponIntentId: "pi_ar_cp_full",
      payment: {
        razorpayPaymentId: "pay_ar_cp_full",
        status: "completed",
        capturedAmountPaise: 30000,
      },
      pricing: { grandTotal: 300 },
    };
    await autoRefund({
      orderId: "order_ar_cp_full",
      razorpayPaymentId: "pay_ar_cp_full",
      amountRupees: 300,
      reason: "full",
    });
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledTimes(1);
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledWith(
      "order_ar_cp_full",
      "pi_ar_cp_full",
      expect.any(Number),
      { refundProven: true }
    );
  });

  it("refund.processed raises refundLedger[refundId] monotonically when a pending echo understated it, and never lowers it on replay", async () => {
    savedDocs["orders/order_wh_echo"] = {
      id: "order_wh_echo",
      paymentStatus: "completed",
      payment: {
        razorpayPaymentId: "pay_wh_echo",
        status: "completed",
        capturedAmountPaise: 30000,
      },
      refundStatus: "refund_pending",
      refundLedger: { rfnd_echo_1: 10000 },
      refundedTotalPaise: 10000,
      settlementProcessedRefunds: {},
    };
    let call = mockReqRes(refundPayload("evt_wh_echo_up", "rfnd_echo_1", "pay_wh_echo", 30000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_wh_echo"].refundLedger.rfnd_echo_1).toBe(30000);
    expect(savedDocs["orders/order_wh_echo"].refundedTotalPaise).toBe(30000);
    expect(savedDocs["orders/order_wh_echo"].settlementProcessedRefunds.rfnd_echo_1).toBe(30000);
    expect(savedDocs["orders/order_wh_echo"].refundStatus).toBe("refunded");

    // A smaller replayed webhook must never pull refundLedger[refundId] downwards.
    call = mockReqRes(refundPayload("evt_wh_echo_down", "rfnd_echo_1", "pay_wh_echo", 5000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);
    expect(savedDocs["orders/order_wh_echo"].refundLedger.rfnd_echo_1).toBe(30000);
    expect(savedDocs["orders/order_wh_echo"].refundedTotalPaise).toBe(30000);
  });
});
