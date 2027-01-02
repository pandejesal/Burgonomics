import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// B2-S1 service-level rig: Firestore is mocked per-file; the live Razorpay
// fetch is stubbed via the __setPaymentsFetchForTests seam (no network, no
// SDK mocking — the pure-HMAC suite above is unaffected).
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
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => docRef(colName, docId),
      // P1-F: verifyPayment now resolves the durable payment intent by gateway
      // order id, so the rig needs the same equality query the real SDK has.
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
        // Real Firestore accepts the doc ref here; the mock docRef carries a
        // top-level set (NOT snapshot.ref.set — that belongs to get() results).
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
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

import {
  verifyPayment,
  autoRefund,
  __setPaymentsFetchForTests,
} from "../src/modules/payments/razorpay.service";
import { calculateRouteSplit } from "../src/modules/payments/routeTransfers";
import { getRazorpayKeyId } from "../src/modules/payments/razorpayClient";
import { config } from "../src/config/env";
import { istMonthKey } from "../src/modules/payments/monthlyFee";

describe("verifyPayment fail-closed (B2-S1)", () => {
  const LIVE_SECRET = "test_rzp_b2s1_sig_secret";
  let prevMock: boolean;
  let prevKeyId: string;
  let prevKeySecret: string;
  let prevOtp: string | undefined;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    __setPaymentsFetchForTests(null);
    prevMock = config.mock.paymentGateway;
    prevKeyId = config.razorpay.keyId;
    prevKeySecret = config.razorpay.keySecret;
    config.mock.paymentGateway = false; // live path: fetch stub is exercised
    config.razorpay.keyId = "test_key_id_b2s1";
    config.razorpay.keySecret = LIVE_SECRET;
    prevOtp = process.env.OTP_HMAC_SECRET;
    process.env.OTP_HMAC_SECRET = "test_otp_b2s1_only";
  });

  afterEach(() => {
    __setPaymentsFetchForTests(null);
    config.mock.paymentGateway = prevMock;
    config.razorpay.keyId = prevKeyId;
    config.razorpay.keySecret = prevKeySecret;
    if (prevOtp === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prevOtp;
  });

  const liveSig = (orderId: string, paymentId: string) =>
    computeHmacSha256(`${orderId}|${paymentId}`, LIVE_SECRET);

  const seedPricedOrder = (id = "order_b2s1_1", grandTotal = 100) => {
    savedDocs[`orders/${id}`] = {
      branchId: "branch_test_1",
      orderType: "delivery",
      pricing: { grandTotal, split: { branchTransferPaise: 9000 } },
    };
    seedIntent(id, Math.round(grandTotal * 100));
  };

  /** P1-F: the durable server intent binding gateway `order_rzp_1` to `id`. */
  const seedIntent = (id: string, amountPaise = 10000) => {
    savedDocs[`payment_intents/intent_${id}`] = {
      razorpayOrderId: "order_rzp_1",
      orderId: id,
      amountPaise,
      branchId: "branch_test_1",
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    };
  };

  it("confirms a matching captured payment and stores captured paise", async () => {
    seedPricedOrder();
    __setPaymentsFetchForTests(async () => ({
      id: "pay_live_1",
      order_id: "order_rzp_1",
      amount: 10000,
      currency: "INR",
      status: "captured",
    }));
    const res = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_1",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_1"),
    });
    expect(res.success).toBe(true);
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).toBe("completed");
    expect(savedDocs["orders/order_b2s1_1"]["payment.capturedAmountPaise"]).toBe(10000);
  });

  it("stamps the durable POS queue in the confirm transaction, so a disabled bridge cannot strand the KOT", async () => {
    const prevEnabled = config.petpooja.enabled;
    config.petpooja.enabled = false; // the inline push will refuse before any write
    try {
      seedPricedOrder("order_queue_disabled");
      __setPaymentsFetchForTests(async () => ({
        id: "pay_queue_1",
        order_id: "order_rzp_1",
        amount: 10000,
        currency: "INR",
        status: "captured",
      }));
      const res = await verifyPayment({
        orderId: "order_queue_disabled",
        razorpayOrderId: "order_rzp_1",
        razorpayPaymentId: "pay_queue_1",
        razorpaySignature: liveSig("order_rzp_1", "pay_queue_1"),
      });
      // The payment is confirmed AND the KOT obligation is on the order from
      // the confirm commit itself — the retry worker's pending_retry scan
      // finds it even though the bridge refused the inline push.
      expect(res.success).toBe(true);
      const order = savedDocs["orders/order_queue_disabled"];
      expect(order.paymentStatus).toBe("completed");
      expect(order.petpoojaStatus).toBe("pending_retry");
      expect(order.petpoojaSyncStatus).toBe("pending_retry");
      expect(order.petpoojaOrderId).toBeUndefined();
    } finally {
      config.petpooja.enabled = prevEnabled;
    }
  });

  it("never drags an already-synced order back into the POS queue on confirm", async () => {
    seedPricedOrder("order_queue_synced");
    savedDocs["orders/order_queue_synced"] = {
      ...savedDocs["orders/order_queue_synced"],
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
      petpoojaOrderId: "pp_already_there",
    };
    __setPaymentsFetchForTests(async () => ({
      id: "pay_queue_2",
      order_id: "order_rzp_1",
      amount: 10000,
      currency: "INR",
      status: "captured",
    }));
    const res = await verifyPayment({
      orderId: "order_queue_synced",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_queue_2",
      razorpaySignature: liveSig("order_rzp_1", "pay_queue_2"),
    });
    expect(res.success).toBe(true);
    expect(savedDocs["orders/order_queue_synced"].petpoojaStatus).toBe("synced");
    expect(savedDocs["orders/order_queue_synced"].petpoojaOrderId).toBe("pp_already_there");
  });

  it("already-confirmed replay stamps the durable POS queue in the verify transaction", async () => {
    const prevEnabled = config.petpooja.enabled;
    config.petpooja.enabled = false; // inline push refuses; the queue stamp must land in the tx
    try {
      seedPricedOrder("order_queue_replay");
      // Simulates a webhook-confirmed order whose confirm died before any
      // POS queue stamp (and before the delivery OTP hash).
      Object.assign(savedDocs["orders/order_queue_replay"], {
        paymentStatus: "completed",
        "payment.status": "completed",
        payment: {
          method: "online",
          status: "completed",
          razorpayPaymentId: "pay_replay_1",
          razorpayOrderId: "order_rzp_1",
        },
        status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      });
      __setPaymentsFetchForTests(async () => ({
        id: "pay_replay_1",
        order_id: "order_rzp_1",
        amount: 10000,
        currency: "INR",
        status: "captured",
      }));
      const res = await verifyPayment({
        orderId: "order_queue_replay",
        razorpayOrderId: "order_rzp_1",
        razorpayPaymentId: "pay_replay_1",
        razorpaySignature: liveSig("order_rzp_1", "pay_replay_1"),
      });
      expect(res.success).toBe(true);
      const order = savedDocs["orders/order_queue_replay"];
      expect(order.petpoojaStatus).toBe("pending_retry");
      expect(order.petpoojaSyncStatus).toBe("pending_retry");
      // The OTP backfill on this branch is preserved alongside the stamp.
      expect(order.deliveryOtpHash).toEqual(expect.any(String));
    } finally {
      config.petpooja.enabled = prevEnabled;
    }
  });

  it("rejects amount mismatch with 409 + discrepancy doc, never confirms", async () => {
    seedPricedOrder();
    __setPaymentsFetchForTests(async () => ({
      id: "pay_live_2",
      order_id: "order_rzp_1",
      amount: 5000, // paid half of the ₹100 total
      currency: "INR",
      status: "captured",
    }));
    const err: any = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_2",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_2"),
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("AMOUNT_MISMATCH");
    expect(err?.statusCode).toBe(409);
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).not.toBe("completed");
    const parks = Object.keys(savedDocs).filter((k) => k.startsWith("payment_discrepancies/"));
    expect(parks).toHaveLength(1);
    expect(savedDocs[parks[0]].reason).toBe("AMOUNT_MISMATCH");
    expect(savedDocs[parks[0]].status).toBe("needs_review");
  });

  it("refuses uncaptured payment without auto-capture", async () => {
    seedPricedOrder();
    __setPaymentsFetchForTests(async () => ({
      id: "pay_live_3",
      order_id: "order_rzp_1",
      amount: 10000,
      currency: "INR",
      status: "authorized", // never captured
    }));
    const err: any = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_3",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_3"),
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("PAYMENT_NOT_CAPTURED");
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).toBe("awaiting_capture");
    expect(savedDocs["orders/order_b2s1_1"].status).toBeUndefined();
  });

  it("a capture that confirmed the order before the parked-marker write is never overwritten", async () => {
    // The gateway fetch can see `authorized` while a payment.captured webhook
    // confirms the order in between. Writing awaiting_capture on top of that
    // left a CONFIRMED, paid order permanently contradictory.
    seedPricedOrder();
    savedDocs["orders/order_b2s1_1"] = {
      ...savedDocs["orders/order_b2s1_1"],
      status: { code: "CONFIRMED", label: "Confirmed", terminal: false, kind: "in_progress" },
      paymentStatus: "completed",
    };
    __setPaymentsFetchForTests(async () => ({
      id: "pay_live_race",
      order_id: "order_rzp_1",
      amount: 10000,
      currency: "INR",
      status: "authorized",
    }));
    const err: any = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_race",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_race"),
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("PAYMENT_NOT_CAPTURED");
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).toBe("completed");
    expect(savedDocs["orders/order_b2s1_1"].awaitingCapturePaymentId).toBeUndefined();
    expect(savedDocs["orders/order_b2s1_1"].awaitingCaptureSince).toBeUndefined();
  });

  it("repairs a stale awaiting_capture marker on an already-confirmed order", async () => {
    // A losing verify wrote awaiting_capture; the webhook then confirmed the
    // order. Its redelivery is suppressed, and every later verify took the
    // replay branch, so nothing restored the paid markers - the sweep paged
    // "gateway reports captured" forever.
    seedPricedOrder();
    savedDocs["orders/order_b2s1_1"] = {
      ...savedDocs["orders/order_b2s1_1"],
      status: { code: "CONFIRMED", label: "Confirmed", terminal: false, kind: "in_progress" },
      paymentStatus: "awaiting_capture",
      "payment.status": "awaiting_capture",
      awaitingCapturePaymentId: "pay_live_repair",
      awaitingCaptureSince: 123,
    };
    __setPaymentsFetchForTests(async () => ({
      id: "pay_live_repair",
      order_id: "order_rzp_1",
      amount: 10000,
      currency: "INR",
      status: "captured",
    }));
    const res = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_repair",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_repair"),
    });
    expect(res.success).toBe(true);
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).toBe("completed");
    expect(savedDocs["orders/order_b2s1_1"]["payment.status"]).toBe("completed");
    // The mock stores the delete sentinel rather than removing keys.
    expect(savedDocs["orders/order_b2s1_1"].awaitingCapturePaymentId).toBe("MOCK_DELETE");
    expect(savedDocs["orders/order_b2s1_1"].awaitingCaptureSince).toBe("MOCK_DELETE");
    // Nested map write (not a literal dotted key inside set(..., { merge: true })).
    expect(savedDocs["orders/order_b2s1_1"]["payment.awaitingCapturePaymentId"]).toBeUndefined();
    expect(savedDocs["orders/order_b2s1_1"].payment?.awaitingCapturePaymentId).toBe("MOCK_DELETE");
    expect(savedDocs["orders/order_b2s1_1"].payment?.status).toBe("completed");
  });

  it("rejects a payment bound to a different gateway order", async () => {
    seedPricedOrder();
    __setPaymentsFetchForTests(async () => ({
      id: "pay_live_4",
      order_id: "order_rzp_OTHER",
      amount: 10000,
      currency: "INR",
      status: "captured",
    }));
    const err: any = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_4",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_4"),
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("ORDER_MISMATCH");
    expect(err?.statusCode).toBe(409);
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).not.toBe("completed");
  });

  it("fails closed with 503 when the gateway fetch throws", async () => {
    seedPricedOrder();
    __setPaymentsFetchForTests(async () => { throw new Error("socket hang up"); });
    const err: any = await verifyPayment({
      orderId: "order_b2s1_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_5",
      razorpaySignature: liveSig("order_rzp_1", "pay_live_5"),
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("PAYMENT_STATUS_UNKNOWN");
    expect(err?.statusCode).toBe(503);
    expect(savedDocs["orders/order_b2s1_1"].paymentStatus).not.toBe("completed");
  });

  it("confirms a paid order still carrying a legacy 'transferring' lease, and posts no gateway transfer", async () => {
    config.mock.paymentGateway = true; // signature short-circuit; no gateway is touched
    // The per-order Route transfer lane was RETIRED (commit cc89557): it no
    // longer exists in this service, so a doc still carrying its lease fields is
    // just a paid order. The recording stub is the proof — verifyPayment must
    // make ZERO gateway calls and return no transfer receipt. Re-introducing a
    // per-order transfer would POST through this stub and fail here, which is
    // exactly the double-payout regression this pins.
    const gatewayFetch = vi.fn(async () => {
      throw new Error("verifyPayment must not call the gateway on this path");
    });
    __setPaymentsFetchForTests(gatewayFetch);
    savedDocs["orders/order_busy_1"] = {
      branchId: "branch_test_1",
      pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      routeTransferStatus: "transferring",
      routeTransferClaimedAt: { toMillis: () => Date.now() }, // the old fresh claim
    };
    seedIntent("order_busy_1");
    const res: any = await verifyPayment({
      orderId: "order_busy_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_6",
      razorpaySignature: "mock_signature_valid",
    });
    // Positive contract: the customer is confirmed...
    expect(res.success).toBe(true);
    expect(savedDocs["orders/order_busy_1"].paymentStatus).toBe("completed");
    // ...no transfer receipt exists...
    expect(res.transfer).toBeNull();
    // ...and the gateway was never contacted.
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it("keeps the legacy path for orders without stored pricing", async () => {
    config.mock.paymentGateway = true;
    // A recording stub that fails the test if the service ever calls it.
    const gatewayFetch = vi.fn(async () => {
      throw new Error("gateway fetch must be skipped without stored pricing");
    });
    __setPaymentsFetchForTests(gatewayFetch);
    // P1-F: an order doc with no totals is now priced from the SERVER intent
    // (the authority), not skipped — so the intent is the only required input.
    savedDocs["orders/order_legacy_1"] = { branchId: "branch_test_1" };
    seedIntent("order_legacy_1");
    const res = await verifyPayment({
      orderId: "order_legacy_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_live_7",
      razorpaySignature: "mock_signature_valid",
    });
    expect(res.success).toBe(true);
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it("refuses verification fail-closed when the key secret is unset (503, never a confirm)", async () => {
    // Misconfiguration, not forgery: with no secret there is no HMAC to
    // check at all — the order must not be confirmed on a guess.
    config.razorpay.keySecret = "";
    savedDocs["orders/order_nosecret_1"] = { branchId: "branch_test_1" };
    const err: any = await verifyPayment({
      orderId: "order_nosecret_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_nosecret_1",
      razorpaySignature: "any_signature_at_all",
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("PAYMENT_VERIFICATION_UNAVAILABLE");
    expect(err?.statusCode).toBe(503);
    expect(savedDocs["orders/order_nosecret_1"].paymentStatus).toBeUndefined();
  });

  it("mock mode never accepts an empty signature", async () => {
    config.mock.paymentGateway = true;
    savedDocs["orders/order_empty_sig_1"] = { branchId: "branch_test_1" };
    const err: any = await verifyPayment({
      orderId: "order_empty_sig_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_empty_sig_1",
      razorpaySignature: "",
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("INVALID_SIGNATURE");
    expect(savedDocs["orders/order_empty_sig_1"].paymentStatus).toBeUndefined();
  });

  it("confirms a paid order for a branch with no linked Route account, and attempts no payout", async () => {
    config.mock.paymentGateway = true;
    // Same retirement (cc89557): an unlinked Route account used to flag the
    // order for manual settlement. That lane is gone, so the only correct
    // outcome is a normal confirmation with no transfer attempted. A recording
    // stub proves the absence of a gateway call rather than merely asserting a
    // field is undefined.
    const gatewayFetch = vi.fn(async () => {
      throw new Error("verifyPayment must not call the gateway on this path");
    });
    __setPaymentsFetchForTests(gatewayFetch);
    savedDocs["orders/order_manual_1"] = {
      branchId: "branch_unlinked_1",
      orderType: "delivery",
      pricing: { grandTotal: 100, split: { branchTransferPaise: 9500, courierFeePaise: 0 } },
    };
    seedIntent("order_manual_1");
    // This fixture verifies against its OWN gateway order id.
    savedDocs["payment_intents/intent_manual"] = {
      razorpayOrderId: "order_rzp_m1",
      orderId: "order_manual_1",
      amountPaise: 10000,
      branchId: "branch_unlinked_1",
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    };
    // The branch exists but has no linked Route account.
    savedDocs["branches/branch_unlinked_1"] = { razorpayAccountId: "" };
    // Fee already met this month, so the old lane would have reached the payout.
    savedDocs[`branch_monthly_fees/branch_unlinked_1_${istMonthKey()}`] = {
      branchId: "branch_unlinked_1",
      feePaise: 250000,
      feeCollectedPaise: 250000,
      razorpayOrders: 1,
      razorpayEarnedPaise: 250000,
      razorpayRefundedPaise: 0,
    };
    const res: any = await verifyPayment({
      orderId: "order_manual_1",
      razorpayOrderId: "order_rzp_m1",
      razorpayPaymentId: "pay_manual_1",
      razorpaySignature: "mock_signature_valid",
    });
    // Customer outcome is NEVER failed over a payout bookkeeping gap...
    expect(res.success).toBe(true);
    expect(savedDocs["orders/order_manual_1"].paymentStatus).toBe("completed");
    // ...and no payout is attempted: no receipt, and no gateway call at all.
    expect(res.transfer).toBeNull();
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it("never re-POSTs a transfer for an order already marked transferred (missing receipt included)", async () => {
    config.mock.paymentGateway = true;
    savedDocs["orders/order_double_1"] = {
      branchId: "branch_test_1",
      pricing: { grandTotal: 100, split: { branchTransferPaise: 9500 } },
      routeTransferStatus: "transferred",
      // payment.routeTransfer intentionally missing: a missing receipt is a
      // data anomaly, never permission to move money a second time.
    };
    seedIntent("order_double_1");
    const res = await verifyPayment({
      orderId: "order_double_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_double_1",
      razorpaySignature: "mock_signature_valid",
    });
    expect(res.success).toBe(true);
    expect(res.transfer).toBeNull();
    expect(savedDocs["orders/order_double_1"].routeTransferStatus).toBe("transferred");
    expect(savedDocs["orders/order_double_1"]["payment.routeTransfer"]).toBeUndefined();
  });

  it("splits whole paise and fails closed on unrepresentable input", () => {
    expect(() => calculateRouteSplit(0)).toThrow(/positive integer/);
    expect(() => calculateRouteSplit(Number.NaN)).toThrow(/positive integer/);
    expect(() => calculateRouteSplit(-100)).toThrow(/positive integer/);
    expect(() => calculateRouteSplit(100.5)).toThrow(/positive integer/);
    // An impossible courier fee is refused, never clamped.
    expect(() => calculateRouteSplit(10000, 10001)).toThrow(/courierFeePaise/);
    expect(() => calculateRouteSplit(10000, -1)).toThrow(/courierFeePaise/);
    // No per-order royalty (F3): the branch leg is the total minus courier.
    const odd = calculateRouteSplit(9999, 0);
    expect(odd.branchTransferPaise).toBe(9999);
    expect(odd).not.toHaveProperty("brandRoyaltyPaise");
  });
});

describe("autoRefund fail-closed + idempotent (B2-S1)", () => {
  let prevMock: boolean;
  let prevOtp: string | undefined;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.paymentGateway;
    config.mock.paymentGateway = true;
    prevOtp = process.env.OTP_HMAC_SECRET;
    process.env.OTP_HMAC_SECRET = "test_otp_b2s1_only";
  });

  afterEach(() => {
    config.mock.paymentGateway = prevMock;
    if (prevOtp === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prevOtp;
  });

  it("replays a completed refund idempotently instead of re-POSTing", async () => {
    savedDocs["orders/order_rf_1"] = {
      payment: { razorpayPaymentId: "pay_rf_1" },
      pricing: { grandTotal: 100 },
      refundStatus: "refunded",
      refundId: "rfnd_orig_1",
      refundAmount: 50,
    };
    const res = await autoRefund({
      orderId: "order_rf_1",
      razorpayPaymentId: "pay_rf_1",
      amountRupees: 50,
    });
    expect(res).toMatchObject({ id: "rfnd_orig_1", reused: true });
  });

  it("refuses a second refund for a different amount", async () => {
    savedDocs["orders/order_rf_2"] = {
      payment: { razorpayPaymentId: "pay_rf_2" },
      pricing: { grandTotal: 100 },
      refundStatus: "refunded",
      refundId: "rfnd_orig_2",
      refundAmount: 50,
      // Ledger PROOF of full refund. The claim guard is grounded on the
      // recorded money, not the bare status string: the old stamp alone
      // also appeared after the FIRST partial (webhook + record write),
      // wrongly 409-blocking the designed remainder refund.
      refundLedger: { rfnd_orig_2: 10000 },
      refundedTotalPaise: 10000,
    };
    const err: any = await autoRefund({
      orderId: "order_rf_2",
      razorpayPaymentId: "pay_rf_2",
      amountRupees: 60,
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("ALREADY_REFUNDED");
    expect(err?.statusCode).toBe(409);
  });

  it("caps partial refunds at the order total", async () => {
    savedDocs["orders/order_rf_3"] = {
      payment: { razorpayPaymentId: "pay_rf_3" },
      pricing: { grandTotal: 100 },
    };
    const err: any = await autoRefund({
      orderId: "order_rf_3",
      razorpayPaymentId: "pay_rf_3",
      amountRupees: 200,
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("REFUND_AMOUNT_EXCEEDS");
    expect(err?.statusCode).toBe(400);
  });

  it("honours legacy dotted payment.capturedAmountPaise in the pre-tx ceiling check", async () => {
    savedDocs["orders/order_rf_dotted_cap"] = {
      "payment.razorpayPaymentId": "pay_rf_dotted_cap",
      "payment.capturedAmountPaise": 25000,
      pricing: { grandTotal: 100 },
    };
    const res: any = await autoRefund({
      orderId: "order_rf_dotted_cap",
      razorpayPaymentId: "pay_rf_dotted_cap",
      amountRupees: 200,
      reason: "refund up to legacy dotted capture",
    });
    expect(res.status).toBe("processed");
    expect(savedDocs["orders/order_rf_dotted_cap"].refundedTotalPaise).toBe(20000);
  });

  it("refuses COD/unpaid orders loud", async () => {
    savedDocs["orders/order_cod_9"] = { payment: { method: "cod" } };
    const err: any = await autoRefund({
      orderId: "order_cod_9",
      razorpayPaymentId: "pay_cod_9",
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("NO_CAPTURED_PAYMENT");
    expect(err?.statusCode).toBe(409);
  });

  it("404s on a missing order", async () => {
    const err: any = await autoRefund({
      orderId: "order_ghost_9",
      razorpayPaymentId: "pay_ghost_9",
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("ORDER_NOT_FOUND");
    expect(err?.statusCode).toBe(404);
  });
});
import {
  verifyRazorpaySignature,
  computeHmacSha256,
  getOtpHmacSecret,
} from "../src/core/security";

describe("Razorpay Service & Signature Verification", () => {
  const secret = "test_webhook_secret_key_12345";
  const orderId = "order_Nabc12345XYZ";
  const paymentId = "pay_Pabc12345XYZ";

  it("verifies valid Razorpay HMAC signatures timing-safely", () => {
    const validSignature = computeHmacSha256(`${orderId}|${paymentId}`, secret);
    const isValid = verifyRazorpaySignature(orderId, paymentId, validSignature, secret);
    expect(isValid).toBe(true);
  });

  it("rejects tampered payment signatures", () => {
    const fakeSignature = "tampered_signature_hex_value_here";
    const isValid = verifyRazorpaySignature(orderId, paymentId, fakeSignature, secret);
    expect(isValid).toBe(false);
  });

  it("handles missing or malformed inputs gracefully", () => {
    expect(verifyRazorpaySignature("", paymentId, "sig", secret)).toBe(false);
    expect(verifyRazorpaySignature(orderId, "", "sig", secret)).toBe(false);
    expect(verifyRazorpaySignature(orderId, paymentId, "", secret)).toBe(false);
  });

  describe("OTP HMAC secret separation (fail-closed)", () => {
    afterEach(() => {
      delete process.env.OTP_HMAC_SECRET;
    });

    it("prefers the dedicated OTP_HMAC_SECRET when set", () => {
      process.env.OTP_HMAC_SECRET = "otp_dedicated_secret";
      expect(getOtpHmacSecret()).toBe("otp_dedicated_secret");
    });

    it("throws instead of falling back to the webhook secret when unset", () => {
      expect(() => getOtpHmacSecret()).toThrow(/OTP_HMAC_SECRET is unset/);
    });
  });
});

// Track 2 (live gateway): the ZERO-MOCK policy and the rzp_test_* ban have to
// hold at RUNTIME, not only at boot — `verifyPayment` is reachable without ever
// building the SDK client (idempotent intent reuse), so it carries its own
// guard.
describe("Track 2 — ZERO-MOCK + test-key runtime guards", () => {
  let prevEnv: string | undefined;
  let prevMock: boolean;
  let prevKeyId: string;

  beforeEach(() => {
    prevEnv = process.env.BURGONOMICS_ENV;
    prevMock = config.mock.paymentGateway;
    prevKeyId = config.razorpay.keyId;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.BURGONOMICS_ENV;
    else process.env.BURGONOMICS_ENV = prevEnv;
    config.mock.paymentGateway = prevMock;
    config.razorpay.keyId = prevKeyId;
  });

  it("refuses an rzp_test_* key id at checkout in a declared production process", () => {
    process.env.BURGONOMICS_ENV = "production";
    config.razorpay.keyId = "rzp_test_TRACK2GUARD";
    expect(() => getRazorpayKeyId()).toThrow(/test-mode key/);
    // The guard is production-scoped: dev/staging keep working.
    process.env.BURGONOMICS_ENV = "dev";
    expect(getRazorpayKeyId()).toBe("rzp_test_TRACK2GUARD");
  });
});
