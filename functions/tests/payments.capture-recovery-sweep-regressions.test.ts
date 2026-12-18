import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression tests for two capture-recovery sweep defects:
 *
 * 1. Stuck-decision alert RETRIES never claimed/incremented their attempt:
 *    `retryStuckDecisionAlert` sent without a lease claim, and the post-send
 *    recorder refused to persist a failed outcome whenever `attempts > 1`.
 *    The counter stayed at 1 forever, so the backoff never grew past the
 *    base delay and concurrent sweeps could duplicate the send.
 * 2. Coupon settlement on the terminal retire path released the slot on
 *    order status ALONE: a merely CANCELLED order (refund unproven, possibly
 *    pending/refusable) returned the coupon. Only a REFUNDED lifecycle — or a
 *    guard-proven refund — may release it.
 */
const { mockDb, docs, writeLog, control, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_sweep_regressions";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const control: any = {
    refundPosts: [] as any[],
  };

  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const mergeMaps = (base: any, patch: any): any => {
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      out[k] =
        v && typeof v === "object" && !Array.isArray(v)
          ? mergeMaps(base?.[k] || {}, v)
          : v;
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge?: boolean) => {
    docs.set(path, clone(merge ? mergeMaps(docs.get(path) || {}, data) : data));
    writeLog.push({ path, data: clone(data), merge: !!merge });
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => (docs.has(path) ? clone(docs.get(path)) : undefined),
        ref: docRef(col, id),
      }),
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

  const getByPath = (obj: any, path: string) =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, path)
      ? obj[path]
      : path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    let limitN: number | null = null;
    let afterId: string | null = null;
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
      orderBy: (field: any) => {
        const name = typeof field === "string" ? field : "__name__";
        if (name !== "__name__") throw new Error(`Unsupported fake order: ${name}`);
        return q;
      },
      startAfter: (cursor: any) => {
        afterId = String(typeof cursor === "string" ? cursor : cursor?.id ?? "");
        return q;
      },
      limit: (n: number) => {
        limitN = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
        return q;
      },
      get: async () => {
        const all = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => getByPath(d, f.field) === f.value))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([p, d]) => {
            const id = p.slice(colName.length + 1);
            return { id, ref: docRef(colName, id), data: () => clone(d) };
          });
        const after = afterId === null ? all : all.filter((d) => d.id > afterId!);
        const found = limitN === null ? after : after.slice(0, limitN);
        return { empty: found.length === 0, size: found.length, docs: found };
      },
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const runTransaction = (fn: (tx: any) => any): Promise<any> => {
    const attempt = async (): Promise<any> => {
      for (let tries = 0; tries <= 8; tries++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
            reads.set(ref.path, JSON.stringify(docs.get(ref.path) ?? null));
            const data = docs.get(ref.path);
            return {
              exists: data !== undefined,
              data: () => (data === undefined ? undefined : clone(data)),
              ref,
            };
          },
          set: (ref: any, data: any, opts?: any) =>
            void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
          update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
        };
        const result = await fn(tx);
        if ([...reads.entries()].some(([p, v]) => JSON.stringify(docs.get(p) ?? null) !== v)) continue;
        for (const w of writes) applyWrite(w.path, w.data, w.merge);
        return result;
      }
      const err: any = new Error("ABORTED");
      err.code = 10;
      throw err;
    };
    return attempt();
  };

  const mockDb: any = { collection: collectionMock, runTransaction };

  return { mockDb, docs, writeLog, control, snapshots };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const f: any = vi.fn(() => mockDb);
  f.FieldValue = FieldValue;
  f.FieldPath = { documentId: () => "__name__" };
  return {
    default: {
      firestore: f,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: f,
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      create: vi.fn(async () => ({ id: "order_unused" })),
      fetchPayments: vi.fn(async () => ({ items: [] })),
    },
    payments: { fetch: vi.fn(async () => undefined) },
  }),
  getRazorpayKeyId: () => "rzp_test_sweep_regressions",
}));

// Confirmation always fails here: the stuck order stays in its decision lane,
// which is exactly what the alert-retry path operates on.
vi.mock("../src/modules/payments/razorpay.service", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    completeRecoveredCapture: vi.fn(async () => false),
  };
});

vi.mock("../src/core/errors", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    }),
  };
});

const defaultSnapshotImpl = async (snapshot: any, opts?: any): Promise<string> => {
  snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null });
  return "snap_1";
};

import { captureErrorSnapshot } from "../src/core/errors";
import {
  __setPaymentsFetchForTests,
  __setRefundPostForTests,
} from "../src/modules/payments/razorpay.service";
import {
  recoverStuckCaptureFulfilments,
  alertRetryDelayMs,
} from "../src/modules/payments/captureRecovery";
import {
  CAPTURE_RECOVERY_AFTER_MS,
  guardCaptureFulfillment,
} from "../src/modules/payments/captureFulfillment";
import { config } from "../src/config/env";

const BRANCH = "branch_sweep";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];
const CODE = "REC50";

const orderOf = (id: string) => docs.get(`orders/${id}`);
const caseOf = (paymentId: string) => docs.get(`unmatched_payments/ump_gate_${paymentId}`);

function seedOrder(orderId: string, state: "checking" | "fulfillable", over: Record<string, any> = {}) {
  const paymentId = `pay_${orderId}`;
  docs.set(`orders/${orderId}`, {
    id: orderId,
    customerId: "cust_stall",
    userId: "cust_stall",
    branchId: BRANCH,
    orderType: "takeaway",
    items: ITEMS,
    payment: {
      method: "online",
      status: "completed",
      razorpayPaymentId: paymentId,
      razorpayOrderId: `rzp_${orderId}`,
      capturedAmountPaise: 10000,
    },
    "payment.status": "completed",
    "payment.razorpayPaymentId": paymentId,
    "payment.capturedAmountPaise": 10000,
    pricing: { grandTotal: 100, split: { branchTransferPaise: 10000 } },
    paymentStatus: "completed",
    routeTransferStatus: "not_required",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    captureFulfillment: {
      state,
      paymentId,
      atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
      attempts: 1,
      detail: "p1",
    },
    captureFulfillmentState: state,
    ...over,
  });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
}

const seedCouponSlot = (orderId: string, gatewayOrderId: string) => {
  const expiresAtMs = Date.now() + 60 * 60_000;
  docs.set(`coupons/${CODE}`, {
    code: CODE,
    active: true,
    discountType: "flat",
    value: 50,
    minOrder: 0,
    branchScope: "all",
    totalCap: 1,
  });
  docs.set(`coupon_stats/${CODE}`, {
    code: CODE,
    committed: 0,
    reservations: { [orderId]: { expiresAtMs, held: true } },
  });
  docs.set(`coupon_customer_usage/${CODE}__cust_stall`, {
    code: CODE,
    customerId: "cust_stall",
    committed: 0,
    reservations: { [orderId]: { expiresAtMs, held: true } },
  });
  docs.set(`coupon_redemptions/${orderId}`, {
    code: CODE,
    orderId,
    customerId: "cust_stall",
    branchId: BRANCH,
    discount: 50,
    status: "reserved",
    paymentIntentId: `intent_${orderId}`,
    gatewayOrderId,
    version: 1,
    reservedAtMs: Date.now(),
    expiresAtMs,
  });
  docs.set(`coupon_obligations/${orderId}`, {
    code: CODE,
    orderId,
    customerId: "cust_stall",
    paymentIntentId: `intent_${orderId}`,
    gatewayOrderId,
    slotId: orderId,
    version: 1,
    status: "pending",
    createdAtMs: Date.now(),
  });
  docs.set(`coupon_gateway_bindings/${gatewayOrderId}`, {
    orderId,
    slotId: orderId,
    gatewayOrderId,
    version: 1,
    code: CODE,
    customerId: "cust_stall",
  });
};

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  writeLog.length = 0;
  snapshots.length = 0;
  control.refundPosts = [];
  vi.mocked(captureErrorSnapshot).mockImplementation(defaultSnapshotImpl as any);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-03T09:00:00Z"));
  config.mock.paymentGateway = false;
  config.mock.petpoojaPos = true;
  config.razorpay.keySecret = "rzp_sweep_secret";
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
  __setRefundPostForTests(async (paymentId: string, body: any) => {
    control.refundPosts.push({ paymentId, body });
    return { id: `rfnd_${paymentId}`, payment_id: paymentId, amount: 10000, status: "processed" };
  });
  __setPaymentsFetchForTests(async (paymentId: string) => ({
    id: paymentId,
    order_id: `rzp_${paymentId}`,
    amount: 10000,
    currency: "INR",
    status: "captured",
    amount_refunded: 0,
    notes: {},
  }));
});

afterEach(() => {
  vi.useRealTimers();
  __setRefundPostForTests(null);
  __setPaymentsFetchForTests(null);
});

describe("stuck-decision alert retry claims (attempt counter + backoff)", () => {
  it("each failed retry increments attempts and backs off exponentially", async () => {
    seedOrder("ord_retry", "fulfillable");
    docs.set("unmatched_payments/ump_gate_pay_ord_retry", {
      eventId: "gate_pay_ord_retry",
      orderId: "ord_retry",
      razorpayPaymentId: "pay_ord_retry",
      claimedOrderId: "ord_retry",
      amount: null,
      currency: "INR",
      status: "needs_review",
      reason: "capture_decision_stuck",
      gateState: "fulfillable",
      attempts: 13,
      staffAction: "confirm_or_refund_manually",
      receivedAt: "MOCK_TS",
      alertDelivery: {
        state: "pending",
        attempts: 1,
        lastError: "slack_transport",
        leaseUntilMs: 0,
        nextAttemptAtMs: 0,
      },
    });
    // The alert transport always fails; non-alert snapshots still resolve.
    vi.mocked(captureErrorSnapshot).mockImplementation(async (snapshot: any, opts?: any) => {
      if (opts?.requireAlertDelivery) {
        const err: any = new Error("alert transport down");
        err.code = "ALERT_DELIVERY_FAILED";
        throw err;
      }
      snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    });

    const t0 = Date.now();
    await recoverStuckCaptureFulfilments();
    let delivery = caseOf("pay_ord_retry").alertDelivery;
    expect(delivery.state).toBe("pending");
    expect(delivery.attempts).toBe(2);
    expect(delivery.nextAttemptAtMs).toBe(t0 + alertRetryDelayMs(2));

    // Retry becomes due again (backoff elapsed): the counter must move to 3
    // and the delay must double again — never frozen at the base delay.
    docs.set("unmatched_payments/ump_gate_pay_ord_retry", {
      ...caseOf("pay_ord_retry"),
      alertDelivery: { ...delivery, nextAttemptAtMs: 0 },
    });
    await recoverStuckCaptureFulfilments();
    delivery = caseOf("pay_ord_retry").alertDelivery;
    expect(delivery.state).toBe("pending");
    expect(delivery.attempts).toBe(3);
    expect(delivery.nextAttemptAtMs).toBe(t0 + alertRetryDelayMs(3));
  });
});

describe("terminal retire path: coupon released only on proven refund", () => {
  it("CANCELLED keeps the slot reserved; REFUNDED releases it", async () => {
    seedOrder("ord_cancelled", "fulfillable", {
      couponIntentId: "intent_ord_cancelled",
      status: { code: "CANCELLED", label: "Order cancelled", kind: "terminal", terminal: true },
    });
    seedCouponSlot("ord_cancelled", "rzp_ord_cancelled");

    seedOrder("ord_refunded", "fulfillable", {
      couponIntentId: "intent_ord_refunded",
      status: { code: "REFUNDED", label: "Order refunded", kind: "terminal", terminal: true },
    });
    seedCouponSlot("ord_refunded", "rzp_ord_refunded");

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.failed).toBe(0);

    // CANCELLED alone does not prove the money went back: the slot must stay
    // reserved for the lane that proves the refund settlement.
    expect(docs.get("coupon_redemptions/ord_cancelled")!.status).toBe("reserved");
    // REFUNDED is proof: the slot is returned.
    const refundedRedemption = docs.get("coupon_redemptions/ord_refunded")!;
    expect(refundedRedemption.status).toBe("released");
    expect(refundedRedemption.releaseReason).toBe("capture_refunded_terminal");
    expect(orderOf("ord_cancelled").captureFulfillmentState).toBe("confirmed");
  });
});

describe("W10-R6-F1 — guard provenance separates a foreign second capture from this payment", () => {
  const seedForeignCompensated = (orderId: string, foreignPaymentId: string) => {
    docs.set(`orders/${orderId}`, {
      id: orderId,
      customerId: "cust_stall",
      branchId: BRANCH,
      items: ITEMS,
      payment: {
        method: "online",
        status: "completed",
        razorpayPaymentId: foreignPaymentId,
        razorpayOrderId: `rzp_${foreignPaymentId}`,
      },
      pricing: { grandTotal: 100, split: { branchTransferPaise: 10000 } },
      paymentStatus: "pending",
      routeTransferStatus: "not_required",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      captureFulfillment: {
        state: "refunded",
        paymentId: foreignPaymentId,
        atMs: Date.now() - 60_000,
        attempts: 2,
      },
      captureFulfillmentState: "refunded",
    });
    return docs.get(`orders/${orderId}`);
  };

  it("reports `foreign_capture` with refundProven:false and parks the second capture", async () => {
    const orderData = seedForeignCompensated("ord_guard_foreign", "pay_first_capture");

    const outcome = await guardCaptureFulfillment({
      orderRef: mockDb.collection("orders").doc("ord_guard_foreign"),
      orderId: "ord_guard_foreign",
      razorpayPaymentId: "pay_second_capture",
      razorpayOrderId: "rzp_second_capture",
      orderData,
      capturedAmountPaise: 10000,
    });

    expect(outcome).toMatchObject({
      outcome: "already_compensated",
      state: "refunded",
      provenance: "foreign_capture",
      refundProven: false,
    });
    // The second capture is durably visible for a manual refund…
    expect(docs.get("unmatched_payments/ump_term_pay_second_capture")).toMatchObject({
      reason: "duplicate_capture_on_compensated_order",
      razorpayPaymentId: "pay_second_capture",
    });
    // …and the FIRST capture's record is never rewritten.
    expect(orderOf("ord_guard_foreign").captureFulfillment).toMatchObject({
      state: "refunded",
      paymentId: "pay_first_capture",
    });
  });

  it("reports `payment` provenance with a proven refund for the SAME capture", async () => {
    const orderData = seedForeignCompensated("ord_guard_own", "pay_own_capture");

    const outcome = await guardCaptureFulfillment({
      orderRef: mockDb.collection("orders").doc("ord_guard_own"),
      orderId: "ord_guard_own",
      razorpayPaymentId: "pay_own_capture",
      razorpayOrderId: "rzp_pay_own_capture",
      orderData,
      capturedAmountPaise: 10000,
    });

    expect(outcome).toMatchObject({
      outcome: "already_compensated",
      state: "refunded",
      provenance: "payment",
      refundProven: true,
    });
    expect(docs.get("unmatched_payments/ump_term_pay_own_capture")).toBeUndefined();
  });
});

describe("W10-R6-F2 — a probe-proven gateway refund retires the case AND the stall", () => {
  it("clears `captureStall` with the case verdict and writes nothing on a replay", async () => {
    seedOrder("ord_probe_refund", "fulfillable", {
      captureStall: {
        paymentId: "pay_ord_probe_refund",
        gateState: "fulfillable",
        failedAttempts: 13,
        firstFailureAtMs: Date.now() - 2 * 60 * 60_000,
        lastFailureAtMs: Date.now() - 60_000,
        escalatedAtMs: Date.now() - 60_000,
      },
    });
    docs.set("unmatched_payments/ump_gate_pay_ord_probe_refund", {
      eventId: "gate_pay_ord_probe_refund",
      orderId: "ord_probe_refund",
      razorpayPaymentId: "pay_ord_probe_refund",
      claimedOrderId: "ord_probe_refund",
      amount: null,
      currency: "INR",
      status: "needs_review",
      reason: "capture_decision_stuck",
      gateState: "fulfillable",
      attempts: 13,
      staffAction: "confirm_or_refund_manually",
      receivedAt: "MOCK_TS",
      alertDelivery: {
        state: "delivered",
        attempts: 1,
        deliveredAtMs: 12_345,
        leaseUntilMs: 0,
        nextAttemptAtMs: 0,
      },
    });
    // The gateway says the money is already back.
    __setPaymentsFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      order_id: `rzp_${paymentId}`,
      amount: 10000,
      currency: "INR",
      status: "captured",
      amount_refunded: 10000,
      notes: {},
    }));

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.failed).toBe(0);

    const caseDoc = caseOf("pay_ord_probe_refund");
    expect(caseDoc.status).toBe("refunded_externally");
    expect(caseDoc.staffAction).toBe("refund_already_issued_do_not_confirm");
    // F2: the unified retirement clears the stall too — the earlier code left it
    // live for money the gateway had already returned.
    expect(orderOf("ord_probe_refund").captureStall).toBeNull();
    // Never confirmed, and no second refund POST (the money is already back).
    expect(orderOf("ord_probe_refund").status).toMatchObject({ code: "PLACED" });
    expect(control.refundPosts).toHaveLength(0);

    const caseWritesAfterFirst = writeLog.filter(
      (w) => w.path === "unmatched_payments/ump_gate_pay_ord_probe_refund"
    ).length;
    const caseAfterFirst = JSON.parse(JSON.stringify(caseDoc));

    await recoverStuckCaptureFulfilments();
    expect(
      writeLog.filter((w) => w.path === "unmatched_payments/ump_gate_pay_ord_probe_refund")
    ).toHaveLength(caseWritesAfterFirst);
    expect(caseOf("pay_ord_probe_refund")).toEqual(caseAfterFirst);
  });
});
