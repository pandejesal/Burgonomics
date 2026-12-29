import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";

/**
 * Terminal refund proof — two money-truth regressions:
 *
 * Finding 1 (premature coupon/coin restore on refund.processed):
 *   `refundLedger` and `refundedTotalPaise` include NON-TERMINAL pending
 *   reservations (autoRefund's gateway-pending lane writes both, keeping the
 *   amount OUT of `settlementProcessedRefunds`). Computing `fullyRefunded`
 *   from `nextTotal >= capturedPaise` therefore treated ₹600 pending + ₹400
 *   processed as a full ₹1000 unwind and handed back the coupon + all Grill
 *   Coins before ₹600 had moved — or even though ₹600 then failed.
 *
 * Finding 2 (refund.failed strips settled money once R2 overwrote scalars):
 *   `releaseFailedRefund` checked scalar settlement markers (`settledRefundId`,
 *   correlated completed records) but not the terminal-only per-id map
 *   `settlementProcessedRefunds[refundId]`. Once R2 overwrote the scalar /
 *   obligation markers, a contradictory late `refund.failed` for R1 deleted
 *   `settlementProcessedRefunds[R1]` and subtracted R1's amount from
 *   `refundedTotalPaise`.
 *
 * NO NETWORK: gateway POST is replaced via `__setRefundPostForTests`; webhooks
 * are HMAC-signed and run through the real `handleRazorpayWebhook`.
 */
const { mockDb, docs, control } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_refund_terminal_proof";

  const docs = new Map<string, any>();
  const control = {
    readAfterWriteViolations: 0,
    refundPosts: [] as Array<{ paymentId: string; body: any; key: string }>,
    snapshots: [] as any[],
    notifications: [] as any[],
  };

  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const isDelete = (v: any) => isPlain(v) && v.__fakeDelete === true;

  const mergeInto = (target: any, patch: any): any => {
    const out: any = isPlain(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (isDelete(value)) {
        delete out[key];
        continue;
      }
      if (isPlain(value)) {
        out[key] = mergeInto(out[key], value);
        continue;
      }
      out[key] = value;
    }
    return out;
  };

  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const base = merge ? docs.get(path) : undefined;
    docs.set(path, clone(mergeInto(base, data)));
  };

  const nested = (doc: any, path: string) =>
    path.split(".").reduce((o: any, k) => (o == null ? undefined : o[k]), doc);

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        const exists = docs.has(path);
        const captured = exists ? clone(docs.get(path)) : undefined;
        return { exists, data: () => clone(captured), ref: docRef(col, id) };
      },
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => void docs.delete(path),
    };
  };

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    let limitN: number | null = null;
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
      limit: (n: number) => {
        limitN = n;
        return q;
      },
      orderBy: () => q,
      get: async () => {
        const found = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => nested(d, f.field) === f.value))
          .map(([p]) => {
            const id = p.slice(colName.length + 1);
            const captured = clone(docs.get(p));
            return { id, ref: docRef(colName, id), exists: true, data: () => clone(captured) };
          });
        const page = limitN === null ? found : found.slice(0, limitN);
        return { empty: page.length === 0, size: page.length, docs: page };
      },
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
    const tx = {
      get: async (ref: any) => {
        if (writes.length > 0) {
          control.readAfterWriteViolations += 1;
          const err: any = new Error(
            "FAILED_PRECONDITION: Firestore transactions require all reads to be " +
              "executed before all writes"
          );
          err.code = 9;
          throw err;
        }
        const stored = docs.has(ref.path) ? clone(docs.get(ref.path)) : undefined;
        return { exists: stored !== undefined, data: () => clone(stored), ref };
      },
      set: (ref: any, data: any, opts?: any) =>
        void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
      update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
    };
    const result = await fn(tx);
    for (const w of writes) applyWrite(w.path, w.data, w.merge);
    return result;
  };

  const mockDb: any = { collection: collectionMock, runTransaction };
  return { mockDb, docs, control };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => ({ __fakeDelete: true }),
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

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any) => {
    control.snapshots.push(snapshot);
    return "mock_snapshot";
  }),
}));

vi.mock("../src/modules/tickets/supportNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/tickets/supportNotifications")>()),
  dispatchCustomerAccountNotification: vi.fn(async (request: any) => {
    control.notifications.push(request);
    return { outcome: "unknown", detail: "no_provider_ack" };
  }),
}));

const couponSettle = vi.hoisted(() => ({
  settleCouponOnTerminalRefund: vi.fn(async () => "released"),
}));
const coins = vi.hoisted(() => ({
  restoreRedeemedCoins: vi.fn(async () => ({ restored: 100, balanceAfter: 100, alreadyDone: false })),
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
import { autoRefund, __setRefundPostForTests } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const WEBHOOK_SECRET = "whsec_refund_terminal_proof";
const CAPTURE_PAISE = 100_000; // ₹1000

const orderOf = (orderId: string) => docs.get(`orders/${orderId}`);

const processedPayload = (
  eventId: string,
  refundId: string,
  paymentId: string,
  amountPaise: number,
  orderId: string
) => ({
  id: eventId,
  event: "refund.processed",
  created_at: Math.floor(Date.now() / 1000),
  payload: {
    refund: {
      entity: {
        id: refundId,
        payment_id: paymentId,
        amount: amountPaise,
        currency: "INR",
        status: "processed",
        notes: { orderId },
      },
    },
  },
});

const failedPayload = (
  eventId: string,
  refundId: string,
  paymentId: string,
  amountPaise: number,
  orderId: string
) => ({
  id: eventId,
  event: "refund.failed",
  created_at: Math.floor(Date.now() / 1000),
  payload: {
    refund: {
      entity: {
        id: refundId,
        payment_id: paymentId,
        amount: amountPaise,
        currency: "INR",
        status: "failed",
        error_description: "The customer's bank declined the credit",
        notes: { orderId },
      },
    },
  },
});

function deliver(payload: any) {
  const rawBody = JSON.stringify(payload);
  const signature = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
  const req: any = {
    headers: { "x-razorpay-event-id": payload.id, "x-razorpay-signature": signature },
    rawBody: Buffer.from(rawBody, "utf8"),
    body: payload,
  };
  let statusCode = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return { json: (obj: any) => void (body = obj) };
    },
  };
  return handleRazorpayWebhook(req, res).then(() => ({ statusCode, body }));
}

let nextPostRefundId = "rfnd_pending_600";
let prevMock = true;
let prevSecret = "";

beforeEach(() => {
  docs.clear();
  control.readAfterWriteViolations = 0;
  control.refundPosts = [];
  control.snapshots = [];
  control.notifications = [];
  couponSettle.settleCouponOnTerminalRefund.mockClear();
  coins.restoreRedeemedCoins.mockClear();
  nextPostRefundId = "rfnd_pending_600";
  prevMock = config.mock.paymentGateway;
  prevSecret = config.razorpay.webhookSecret;
  config.mock.paymentGateway = false;
  config.razorpay.webhookSecret = WEBHOOK_SECRET;
  __setRefundPostForTests(async (paymentId: string, body: any, key: string) => {
    control.refundPosts.push({ paymentId, body, key });
    // Gateway ACCEPTS as pending — explicitly NOT a final settlement.
    return {
      id: nextPostRefundId,
      payment_id: paymentId,
      amount: body.amount ?? 60_000,
      status: "pending",
    };
  });
});

afterEach(() => {
  __setRefundPostForTests(null);
  config.mock.paymentGateway = prevMock;
  config.razorpay.webhookSecret = prevSecret;
});

function seedCapturedOrder(orderId: string, paymentId: string, couponIntentId?: string) {
  docs.set(`orders/${orderId}`, {
    id: orderId,
    branchId: "branch_rtp",
    customerId: "cust_rtp",
    paymentStatus: "completed",
    payment: {
      status: "completed",
      razorpayPaymentId: paymentId,
      capturedAmountPaise: CAPTURE_PAISE,
    },
    pricing: { grandTotal: CAPTURE_PAISE / 100 },
    ...(couponIntentId ? { couponIntentId } : {}),
  });
}

/** Runs ₹600 through the real autoRefund pending lane so it reserves ₹600. */
async function reservePending600(orderId: string, paymentId: string) {
  const res: any = await autoRefund({
    orderId,
    razorpayPaymentId: paymentId,
    amountRupees: 600,
    reason: "partial auto refund",
    refundRequestId: `refundreq_${orderId}`,
  });
  expect(res.status).toBe("pending");
  const order = orderOf(orderId);
  expect(order.refundLedger).toEqual({ rfnd_pending_600: 60_000 });
  expect(order.refundedTotalPaise).toBe(60_000);
  expect(order.settlementProcessedRefunds ?? {}).toEqual({});
  expect(order.refundPendingGatewayId).toBe("rfnd_pending_600");
}

describe("Finding 1: refund.processed coupon/coin release requires PROCESSED money", () => {
  it("(a)+(b): ₹600 pending + ₹400 out-of-band processed holds release; when ₹600 later processes, coupon and coins release exactly once", async () => {
    const orderId = "ord_rtp_settle";
    const paymentId = "pay_rtp_settle";
    seedCapturedOrder(orderId, paymentId, "pi_rtp_settle");
    await reservePending600(orderId, paymentId);
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();

    // (a) Out-of-band ₹400 processes while ₹600 is still gateway-pending:
    // the ledger/total now sum to ₹1000, but only ₹400 is proven PROCESSED.
    const partialOut = await deliver(
      processedPayload("evt_rtp_oob_400", "rfnd_oob_400", paymentId, 40_000, orderId)
    );
    expect(partialOut.statusCode).toBe(200);
    expect(control.readAfterWriteViolations).toBe(0);

    const mid = orderOf(orderId);
    // Cap/ledger accounting still reserves both (unchanged partial-refund truth).
    expect(mid.refundLedger).toEqual({ rfnd_pending_600: 60_000, rfnd_oob_400: 40_000 });
    expect(mid.refundedTotalPaise).toBe(100_000);
    expect(mid.settlementProcessedRefunds).toEqual({ rfnd_oob_400: 40_000 });
    // In-flight truth preserved: no settled status words, pending marker kept.
    expect(mid.refundStatus).toBe("refund_pending");
    expect(mid.refundPendingGatewayId).toBe("rfnd_pending_600");
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();

    // (b) ₹600 later processes: total PROCESSED reaches ₹1000, no other
    // reservation remains in flight → release coupon + coins exactly once.
    nextPostRefundId = "rfnd_unused";
    const fullOut = await deliver(
      processedPayload("evt_rtp_pending_600_done", "rfnd_pending_600", paymentId, 60_000, orderId)
    );
    expect(fullOut.statusCode).toBe(200);
    expect(control.readAfterWriteViolations).toBe(0);

    const after = orderOf(orderId);
    expect(after.refundedTotalPaise).toBe(100_000);
    expect(after.settlementProcessedRefunds).toEqual({
      rfnd_oob_400: 40_000,
      rfnd_pending_600: 60_000,
    });
    expect(after.refundStatus).toBe("refunded");
    expect(after.refundPendingGatewayId).toBeUndefined();
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledTimes(1);
    expect(couponSettle.settleCouponOnTerminalRefund).toHaveBeenCalledWith(
      orderId,
      "pi_rtp_settle",
      expect.any(Number),
      { refundProven: true }
    );
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledTimes(1);
    expect(coins.restoreRedeemedCoins).toHaveBeenCalledWith({ orderId });
  });

  it("(c): ₹600 pending + ₹400 processed, then ₹600 fails → still no coupon/coin release and processed money stays ₹400", async () => {
    const orderId = "ord_rtp_fail";
    const paymentId = "pay_rtp_fail";
    seedCapturedOrder(orderId, paymentId, "pi_rtp_fail");
    await reservePending600(orderId, paymentId);

    const partialOut = await deliver(
      processedPayload("evt_rtp_fail_oob_400", "rfnd_oob_400", paymentId, 40_000, orderId)
    );
    expect(partialOut.statusCode).toBe(200);
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();

    const failOut = await deliver(
      failedPayload("evt_rtp_600_failed", "rfnd_pending_600", paymentId, 60_000, orderId)
    );
    expect(failOut.statusCode).toBe(200);
    expect(failOut.body?.outcome).toBe("released");
    expect(control.readAfterWriteViolations).toBe(0);

    const after = orderOf(orderId);
    expect(after.refundLedger).toEqual({ rfnd_oob_400: 40_000 });
    expect(after.refundedTotalPaise).toBe(40_000);
    expect(after.settlementProcessedRefunds).toEqual({ rfnd_oob_400: 40_000 });
    expect(after.refundPendingGatewayId).toBeUndefined();
    expect(couponSettle.settleCouponOnTerminalRefund).not.toHaveBeenCalled();
    expect(coins.restoreRedeemedCoins).not.toHaveBeenCalled();
  });
});

describe("Finding 2: refund.failed honours per-id settlementProcessedRefunds proof", () => {
  it("late refund.failed for settled R1 after R2 overwrote scalars never deletes R1 proof, subtracts R1, or harms pending R2", async () => {
    const orderId = "ord_rtp_r1_r2";
    const paymentId = "pay_rtp_r1_r2";
    // R1 (₹400) already settled out-of-band and is proven in the terminal map.
    // R2 (₹600) was accepted pending afterwards and overwrote scalar refundId /
    // refundAmount, refundObligation markers and the pending marker.
    docs.set(`orders/${orderId}`, {
      id: orderId,
      branchId: "branch_rtp",
      customerId: "cust_rtp",
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: {
        status: "completed",
        razorpayPaymentId: paymentId,
        capturedAmountPaise: CAPTURE_PAISE,
        refundStatus: "pending",
      },
      refundStatus: "refund_pending",
      refundPendingGatewayId: "rfnd_r2",
      refundId: "rfnd_r2",
      refundAmount: 600,
      refundLedger: { rfnd_r1: 40_000, rfnd_r2: 60_000 },
      refundedTotalPaise: 100_000,
      settlementProcessedRefunds: { rfnd_r1: 40_000 },
      refundKeyedReceipts: {
        rfnd_r1: "refundreq_r1_unbound",
        rfnd_r2: "refundreq_r2",
      },
      refundObligation: { status: "IN_FLIGHT", gatewayRefundId: "rfnd_r2" },
    });
    // R1's keyed request row is absent and the order's scalar / obligation
    // fields name R2 — so the OLD scalar-only settledThisRefund guard missed R1.

    const out = await deliver(
      failedPayload("evt_rtp_r1_late_fail", "rfnd_r1", paymentId, 40_000, orderId)
    );
    expect(out.statusCode).toBe(200);
    expect(out.body?.outcome).toBe("already_settled");
    expect(control.readAfterWriteViolations).toBe(0);

    const after = orderOf(orderId);
    expect(after.settlementProcessedRefunds).toEqual({ rfnd_r1: 40_000 });
    expect(after.refundLedger).toEqual({ rfnd_r1: 40_000, rfnd_r2: 60_000 });
    expect(after.refundedTotalPaise).toBe(100_000);
    expect(after.refundKeyedReceipts.rfnd_r1).toBe("refundreq_r1_unbound");
    expect(after.refundKeyedReceipts.rfnd_r2).toBe("refundreq_r2");
    expect(after.refundId).toBe("rfnd_r2");
    expect(after.refundPendingGatewayId).toBe("rfnd_r2");
    expect(after.refundStatus).toBe("refund_pending");

    // Escalated as a contradiction, NOT announced to the customer as a failed refund.
    expect(
      control.snapshots.some(
        (s) =>
          s.severity === "high" &&
          String(s.message).includes("rfnd_r1") &&
          String(s.message).includes("already recorded as settled")
      )
    ).toBe(true);
    expect(control.notifications.some((n) => n.type === "refund_failed")).toBe(false);

    // The sibling R2 reservation was NOT wedged: its OWN genuine failure can
    // still release its ₹600 reservation while R1's settled ₹400 stays intact.
    const r2Fail = await deliver(
      failedPayload("evt_rtp_r2_real_fail", "rfnd_r2", paymentId, 60_000, orderId)
    );
    expect(r2Fail.statusCode).toBe(200);
    expect(r2Fail.body?.outcome).toBe("released");
    const finalOrder = orderOf(orderId);
    expect(finalOrder.refundLedger).toEqual({ rfnd_r1: 40_000 });
    expect(finalOrder.refundedTotalPaise).toBe(40_000);
    expect(finalOrder.settlementProcessedRefunds).toEqual({ rfnd_r1: 40_000 });
    expect(finalOrder.refundPendingGatewayId).toBeUndefined();
  });
});
