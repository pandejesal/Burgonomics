import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * autoRefund post-POST coupon release / Grill-Coins restore (`fullyRefunded`).
 *
 * Mirrors webhookHandler's `settlementProcessedRefunds` principle: coupon and
 * redeemed coins may be returned ONLY when PROCESSED refund amounts reach the
 * known capture with no sibling pending reservation in flight — never merely
 * because a full-amount refund was requested (`isFullRequest`) or because
 * `nextTotal` (which includes PENDING `refundLedger` reservations) reached the
 * capture, and never while the refund itself is gateway-pending.
 */
const { mockDb, docs, DELETE_SENTINEL } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_autorefund_fullyrefunded";
  const DELETE_SENTINEL = "__FV_DELETE__";
  const docs = new Map<string, any>();

  const isPlainObject = (v: any) => v !== null && typeof v === "object" && !Array.isArray(v);
  const mergeInto = (base: any, patch: any): any => {
    const out: Record<string, any> = isPlainObject(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === DELETE_SENTINEL) delete out[k];
      else if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeInto(out[k], v);
      else out[k] = isPlainObject(v) ? mergeInto({}, v) : Array.isArray(v) ? [...v] : v;
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge?: boolean, existsRule?: "create" | "update") => {
    if (existsRule === "create" && docs.has(path)) {
      const err: any = new Error("ALREADY_EXISTS");
      err.code = 6;
      throw err;
    }
    docs.set(path, merge ? mergeInto(docs.get(path), data) : mergeInto({}, data));
  };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => (docs.has(path) ? structuredClone(docs.get(path)) : undefined),
        ref: docRef(col, id),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      create: async (data: any) => applyWrite(path, data, false, "create"),
      update: async (data: any) => applyWrite(path, data, true, "update"),
    };
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
    }),
    runTransaction: async (fn: any) => {
      const writes: Array<() => void> = [];
      const result = await fn({
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          writes.push(() => applyWrite(ref.path, data, !!opts?.merge));
        },
        update: (ref: any, data: any) => {
          writes.push(() => applyWrite(ref.path, data, true, "update"));
        },
        create: (ref: any, data: any) => {
          writes.push(() => applyWrite(ref.path, data, false, "create"));
        },
      });
      for (const w of writes) w();
      return result;
    },
  };
  return { mockDb, docs, DELETE_SENTINEL };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => DELETE_SENTINEL,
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

import { autoRefund, __setRefundPostForTests } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const seedPaidOrder = (orderId: string, extra: Record<string, any> = {}) => {
  docs.set(`orders/${orderId}`, {
    id: orderId,
    paymentStatus: "completed",
    couponIntentId: `pi_${orderId}`,
    status: { code: "CONFIRMED", label: "Confirmed", kind: "in_progress", terminal: false },
    payment: {
      razorpayPaymentId: `pay_${orderId}`,
      status: "completed",
      capturedAmountPaise: 30000,
      method: "online",
    },
    pricing: { grandTotal: 300 },
    ...extra,
  });
};

describe("autoRefund post-POST fullyRefunded coupon/coin settlement (processed-only + sibling-pending guard)", () => {
  const prevMock = config.mock.paymentGateway;

  beforeEach(() => {
    docs.clear();
    couponSettle.settleCouponOnTerminalRefund.mockClear();
    coins.restoreRedeemedCoins.mockClear();
    config.mock.paymentGateway = false;
  });

  afterEach(() => {
    __setRefundPostForTests(null);
    config.mock.paymentGateway = prevMock;
  });

  it("does NOT settle coupon or restore coins when sibling PENDING reservations prop nextTotal up to the capture (partial processed)", async () => {
    const orderId = "ord_ar_sib_partial";
    seedPaidOrder(orderId, {
      // Sibling 200pa is reserved in ledger but NOT proven processed; its status
      // words are partially_refunded so the claim guard admits the remainder.
      refundLedger: { rf_sibling_pending: 20000 },
      refundedTotalPaise: 20000,
      settlementProcessedRefunds: {},
      refundStatus: "partially_refunded",
    });
    __setRefundPostForTests(async () => ({ id: "rf_ar_part_new", amount: 10000, status: "processed" }));

    await autoRefund({
      orderId,
      razorpayPaymentId: `pay_${orderId}`,
      amountRupees: 100,
      refundRequestId: "refundreq_ar_sib_partial_1",
      reason: "partial remainder",
    });

    // nextTotal reaches 30000 in the ledger, but processed money is only 10000.
    expect(docs.get(`orders/${orderId}`).refundedTotalPaise).toBe(30000);
    expect(docs.get(`orders/${orderId}`).settlementProcessedRefunds).toEqual({ rf_ar_part_new: 10000 });
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();
  });

  it("does NOT settle coupon or restore coins on a FULL-amount request when a sibling PENDING refund lands mid-flight", async () => {
    const orderId = "ord_ar_sib_fullreq";
    seedPaidOrder(orderId);
    // Full request claims on a clean ledger, but while our POST is in flight a
    // sibling 200pa refund reserves `refundLedger` and marks an in-flight
    // obligation. Post-POST tx sees nextTotal = 30000 + 20000 and isFullRequest=true.
    __setRefundPostForTests(async (_paymentId, payload) => {
      const prior = docs.get(`orders/${orderId}`);
      docs.set(`orders/${orderId}`, {
        ...prior,
        refundLedger: { ...(prior.refundLedger ?? {}), rf_sibling_midflight: 20000 },
        refundPendingGatewayId: "rf_sibling_midflight",
        refundObligation: { status: "IN_FLIGHT", gatewayRefundId: "rf_sibling_midflight" },
      });
      return { id: "rf_ar_full_midflight_proc", amount: payload.amount ?? 30000, status: "processed" };
    });

    await autoRefund({
      orderId,
      razorpayPaymentId: `pay_${orderId}`,
      // amountRupees omitted: full-amount request — the exact `isFullRequest` trap.
      refundRequestId: "refundreq_ar_sib_fullreq_1",
      reason: "full unwind request",
    });

    const stored = docs.get(`orders/${orderId}`);
    expect(stored.refundedTotalPaise).toBeGreaterThanOrEqual(50000);
    expect(stored.settlementProcessedRefunds).toEqual({ rf_ar_full_midflight_proc: 30000 });
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();
  });

  it("does NOT settle coupon or restore coins when THIS refund is gateway-pending (even for a full request)", async () => {
    const orderId = "ord_ar_self_pending";
    seedPaidOrder(orderId);
    __setRefundPostForTests(async (_paymentId, payload) => ({
      id: "rf_ar_self_pending_id",
      amount: payload.amount ?? 30000,
      status: "pending",
    }));

    await autoRefund({
      orderId,
      razorpayPaymentId: `pay_${orderId}`,
      refundRequestId: "refundreq_ar_self_pending_1",
      reason: "full request pending echo",
    });

    expect(docs.get(`orders/${orderId}`).settlementProcessedRefunds ?? {}).not.toHaveProperty("rf_ar_self_pending_id");
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();
  });

  it("STILL settles the committed coupon and restores coins once the FULL capture is proven processed with no sibling pending", async () => {
    const orderId = "ord_ar_full_proven";
    seedPaidOrder(orderId);
    __setRefundPostForTests(async (_paymentId, payload) => ({
      id: "rf_ar_full_proven_id",
      amount: payload.amount ?? 30000,
      status: "processed",
    }));

    await autoRefund({
      orderId,
      razorpayPaymentId: `pay_${orderId}`,
      refundRequestId: "refundreq_ar_full_proven_1",
      reason: "full proven refund",
    });

    expect(docs.get(`orders/${orderId}`).settlementProcessedRefunds).toEqual({ rf_ar_full_proven_id: 30000 });
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledTimes(1);
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledWith(
      orderId,
      `pi_${orderId}`,
      expect.any(Number),
      { refundProven: true },
    );
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledTimes(1);
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledWith({ orderId });
  });

  it("settles coupon and coins after two sequential processed partials sum to the known capture (no pending left)", async () => {
    const orderId = "ord_ar_two_partials";
    seedPaidOrder(orderId);
    let seq = 0;
    __setRefundPostForTests(async (_paymentId, payload) => {
      seq += 1;
      return { id: `rf_ar_seq_${seq}`, amount: payload.amount, status: "processed" };
    });

    await autoRefund({
      orderId,
      razorpayPaymentId: `pay_${orderId}`,
      amountRupees: 120,
      refundRequestId: "refundreq_ar_two_partials_1",
      reason: "first partial",
    });
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();

    await autoRefund({
      orderId,
      razorpayPaymentId: `pay_${orderId}`,
      amountRupees: 180,
      refundRequestId: "refundreq_ar_two_partials_2",
      reason: "second partial to full",
    });
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledTimes(1);
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledTimes(1);
  });
});
