import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";

/**
 * Verifies scheduled `refund_pending` polling via `razorpay.refunds.fetch`:
 *  1) `processed` settles ledger, status, `payment.refundStatus`, obligation,
 *     `payment_refund_requests`, `refunds/{row}`, fee adjustment, coupon & coins,
 *     push notification, AND capture-gate / late-capture lanes;
 *  2) partial `processed` stays `partially_refunded` (leaving remainder open);
 *  3) `failed` releases the reservation via `releaseFailedRefund` +
 *     `announceFailedRefund` (and increments `attemptGeneration` so retries
 *     can proceed on a fresh key), plus reopens `captureFulfillmentState: refund_failed`;
 *  4) `pending` leaves the order untouched and advances keyset cursor cleanly;
 *  5) keyset cursoring >50 docs and stopping before failed fetches;
 *  6) duplicate-capture refunds (`duplicate_capture_refunds` `state: "pending"`)
 *     settle/fail in their own lane without mutating primary order truth.
 */
const h = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_refund_poll";

  const docs = new Map<string, any>();
  const notifications: any[] = [];
  const snapshots: any[] = [];
  const couponCalls: any[] = [];
  const coinCalls: any[] = [];
  const refundFetchResults: Record<string, any> = {};
  const refundPosts: Array<{ paymentId: string; body: any; key: string }> = [];

  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const mergeMaps = (base: any, patch: any): any => {
    const out: any = isPlain(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === "object" && (v as any).__delete === true) {
        delete out[k];
      } else if (v && typeof v === "object" && typeof (v as any).__inc === "number") {
        out[k] = (Number(out[k]) || 0) + (v as any).__inc;
      } else if (isPlain(v) && !(v as any).__serverTs) {
        out[k] = mergeMaps(out[k], v);
      } else {
        out[k] = (v as any)?.__serverTs ? "MOCK_TS" : clone(v);
      }
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge: boolean) => {
    const next = merge ? mergeMaps(docs.get(path), data) : mergeMaps({}, data);
    docs.set(path, clone(next));
  };
  const getByPath = (obj: any, field: string) =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, field)
      ? obj[field]
      : field.split(".").reduce((acc: any, k) => (acc == null ? undefined : acc[k]), obj);

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        id,
        ref: docRef(col, id),
        data: () => clone(docs.get(path)),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error(`ALREADY_EXISTS: ${path}`);
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => void docs.delete(path),
    };
  };

  const collectionMock = (col: string): any => {
    const filters: Array<{ field: string; op: string; value: any }> = [];
    let limitN: number | null = null;
    let afterId: string | null = null;
    let orderByName = false;
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return q;
      },
      orderBy: (f: any) => {
        const name = typeof f === "string" ? f : "__name__";
        if (name !== "__name__") throw new Error(`Unsupported fake order: ${name}`);
        orderByName = true;
        return q;
      },
      startAfter: (cursor: any) => {
        afterId = typeof cursor === "string" ? cursor : String(cursor?.id ?? "");
        return q;
      },
      limit: (n: number) => {
        limitN = n;
        return q;
      },
      get: async () => {
        let entries = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${col}/`))
          .filter(([, d]) =>
            filters.every(({ field, op, value }) => {
              const actual = getByPath(d, field);
              if (op === "==") return actual === value;
              if (op === "in") return Array.isArray(value) && value.includes(actual);
              return false;
            })
          );
        if (orderByName) entries.sort(([a], [b]) => a.localeCompare(b));
        if (afterId) entries = entries.filter(([p]) => p.slice(col.length + 1) > afterId!);
        if (typeof limitN === "number") entries = entries.slice(0, limitN);
        const found = entries.map(([p, d]) => {
          const id = p.slice(col.length + 1);
          return { id, exists: true, ref: docRef(col, id), data: () => clone(d) };
        });
        return { empty: found.length === 0, size: found.length, docs: found };
      },
      doc: (id?: string) => docRef(col, id || `auto_${docs.size}`),
    };
    return q;
  };

  const runTransaction = async (fn: (tx: any) => Promise<any>) => {
    const writes: Array<{ path: string; data: any; merge: boolean }> = [];
    const tx = {
      get: async (ref: any) => {
        if (writes.length > 0) {
          const err: any = new Error("FAILED_PRECONDITION: read after write in transaction");
          err.code = 9;
          throw err;
        }
        return {
          exists: docs.has(ref.path),
          id: ref.id,
          ref,
          data: () => clone(docs.get(ref.path)),
        };
      },
      set: (ref: any, data: any, opts?: any) =>
        void writes.push({ path: ref.path, data: clone(data), merge: !!opts?.merge }),
      create: (ref: any, data: any) => {
        if (docs.has(ref.path)) {
          const err: any = new Error(`ALREADY_EXISTS: ${ref.path}`);
          err.code = 6;
          throw err;
        }
        writes.push({ path: ref.path, data: clone(data), merge: false });
      },
      update: (ref: any, data: any) =>
        void writes.push({ path: ref.path, data: clone(data), merge: true }),
    };
    const res = await fn(tx);
    for (const w of writes) applyWrite(w.path, w.data, w.merge);
    return res;
  };

  const db: any = { collection: collectionMock, runTransaction };
  return {
    docs,
    notifications,
    snapshots,
    couponCalls,
    coinCalls,
    refundFetchResults,
    refundPosts,
    db,
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => ({ __serverTs: true }),
    increment: (n: number) => ({ __inc: n }),
    arrayUnion: (i: any) => [i],
    delete: () => ({ __delete: true }),
  };
  const f: any = vi.fn(() => h.db);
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

vi.mock("../src/core/errors", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snap: any, opts?: any) => {
      h.snapshots.push({ ...snap, snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    }),
  };
});

vi.mock("../src/modules/tickets/supportNotifications", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    dispatchCustomerAccountNotification: vi.fn(async (req: any) => {
      h.notifications.push(req);
      return { outcome: "delivered" };
    }),
  };
});

vi.mock("../src/modules/coupons/couponAuthority", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    settleCouponOnTerminalRefund: vi.fn(async (...args: any[]) => {
      h.couponCalls.push(args);
      return "released";
    }),
  };
});

vi.mock("../src/modules/customers/customerCoins", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    restoreRedeemedCoins: vi.fn(async (args: any) => {
      h.coinCalls.push(args);
      return { restored: true };
    }),
  };
});

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      create: vi.fn(async () => ({ id: "unused" })),
      fetchPayments: vi.fn(async () => ({ items: [] })),
    },
    payments: {
      fetch: vi.fn(async () => undefined),
    },
    refunds: {
      fetch: vi.fn(async (refundId: string) => {
        const res = h.refundFetchResults[refundId];
        if (res instanceof Error) throw res;
        return res;
      }),
    },
  }),
  getRazorpayKeyId: () => "rzp_test_refund_poll",
}));

import { pollPendingGatewayRefunds } from "../src/modules/payments/refundPoll";
import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";
import {
  autoRefund,
  computeGatewayRefundKey,
  refundRequestDocId,
  __setRefundPostForTests,
} from "../src/modules/payments/razorpay.service";

function reqDocId(orderId: string, paymentId: string, requestId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([orderId, paymentId, requestId]))
    .digest("hex");
  return `prfnd_${digest.slice(0, 48)}`;
}

function seedPendingRefundOrder(
  orderId: string,
  opts: {
    capturedPaise?: number;
    refundPaise?: number;
    refundId?: string;
    requestId?: string;
    rowStatus?: string;
    gateState?: string;
  } = {}
) {
  const capturedPaise = opts.capturedPaise ?? 50000;
  const refundPaise = opts.refundPaise ?? 50000;
  const refundId = opts.refundId ?? `rfnd_${orderId}`;
  const paymentId = `pay_${orderId}`;
  const requestId = opts.requestId ?? `refundreq_row_${orderId}`;
  const rowId = requestId.replace(/^refundreq_/, "");

  h.docs.set(`orders/${orderId}`, {
    id: orderId,
    customerId: "cust_rp",
    branchId: "branch_rp",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    paymentStatus: "completed",
    payment: {
      method: "online",
      status: "completed",
      razorpayPaymentId: paymentId,
      razorpayOrderId: `rzp_${orderId}`,
      capturedAmountPaise: capturedPaise,
      refundStatus: "pending",
    },
    refundStatus: "refund_pending",
    refundPendingGatewayId: refundId,
    refundPendingSince: "MOCK_TS",
    refundId,
    refundAmount: refundPaise / 100,
    refundedTotalPaise: refundPaise,
    refundLedger: { [refundId]: refundPaise },
    refundKeyedReceipts: { [refundId]: requestId },
    refundObligation: { status: "IN_FLIGHT", gatewayRefundId: refundId },
    couponIntentId: `intent_${orderId}`,
    ...(opts.gateState
      ? {
          captureFulfillment: {
            state: opts.gateState,
            paymentId,
            atMs: Date.now() - 15 * 60_000,
            attempts: 1,
            refundId,
          },
          captureFulfillmentState: opts.gateState,
        }
      : {}),
  });

  h.docs.set(`payment_refund_requests/${reqDocId(orderId, paymentId, requestId)}`, {
    orderId,
    paymentId,
    refundRequestId: requestId,
    requestedPaise: refundPaise,
    reason: "Customer cancelled",
    status: "pending",
    refundId,
    gatewayStatus: "pending",
    gatewayKey: computeGatewayRefundKey(orderId, paymentId, requestId),
    attemptGeneration: 1,
  });

  h.docs.set(`refunds/${rowId}`, {
    id: rowId,
    orderId,
    paymentId,
    amountPaise: refundPaise,
    status: opts.rowStatus ?? "IN_FLIGHT",
    gatewayStatus: "pending",
    gatewayRefundId: refundId,
    refundId,
  });

  return { orderId, paymentId, refundId, requestId, rowId };
}

beforeEach(() => {
  h.docs.clear();
  h.notifications.length = 0;
  h.snapshots.length = 0;
  h.couponCalls.length = 0;
  h.coinCalls.length = 0;
  h.refundPosts.length = 0;
  for (const k of Object.keys(h.refundFetchResults)) delete h.refundFetchResults[k];
  __setRefundPostForTests(null);
});

afterEach(() => {
  __setRefundPostForTests(null);
});

describe("pollPendingGatewayRefunds & captureRecovery webhookless refund settlement", () => {
  it("settles a processed full refund across order, obligation, request, row, coupon, coins, and push (and is idempotent)", async () => {
    const { orderId, paymentId, refundId, requestId, rowId } = seedPendingRefundOrder("ord_full");
    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 50000,
      currency: "INR",
      status: "processed",
    };

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.refundPolled).toBe(1);
    expect(stats.refundSettled).toBe(1);
    expect(stats.failed).toBe(0);

    const order = h.docs.get(`orders/${orderId}`);
    expect(order.refundStatus).toBe("refunded");
    expect(order.payment.refundStatus).toBe("refunded");
    expect(order.refundPendingGatewayId).toBeUndefined();
    expect(order.refundPendingSince).toBeUndefined();
    expect(order.refundObligation).toMatchObject({
      status: "SETTLED",
      settledRefundId: refundId,
    });
    expect(order.settlementProcessedRefunds).toEqual({ [refundId]: 50000 });

    const reqDoc = h.docs.get(`payment_refund_requests/${refundRequestDocId(orderId, paymentId, requestId)}`);
    expect(reqDoc.status).toBe("completed");
    expect(reqDoc.gatewayStatus).toBe("processed");

    const rowDoc = h.docs.get(`refunds/${rowId}`);
    expect(rowDoc.status).toBe("COMPLETED");
    expect(rowDoc.settledPaise).toBe(50000);

    expect(h.couponCalls).toHaveLength(1);
    expect(h.coinCalls).toEqual([{ orderId }]);
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].type).toBe("refund_processed");

    // Second run finds 0 refund_pending docs and repeats nothing.
    const replay = await recoverStuckCaptureFulfilments();
    expect(replay.refundPolled).toBe(0);
    expect(h.notifications).toHaveLength(1);
  });

  it("settles a partial refund as partially_refunded and does not release full coupon/coins", async () => {
    const { orderId, paymentId, refundId } = seedPendingRefundOrder("ord_partial", {
      capturedPaise: 50000,
      refundPaise: 15000,
    });
    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 15000,
      currency: "INR",
      status: "processed",
    };

    const stats = await pollPendingGatewayRefunds();
    expect(stats.settled).toBe(1);

    const order = h.docs.get(`orders/${orderId}`);
    expect(order.refundStatus).toBe("partially_refunded");
    expect(order.payment.refundStatus).toBe("partially_refunded");
    expect(order.refundedTotalPaise).toBe(15000);
    expect(order.refundPendingGatewayId).toBeUndefined();
    expect(h.couponCalls).toHaveLength(0);
    expect(h.coinCalls).toHaveLength(0);
  });

  it("syncs compensation captureFulfillment lane and closes cancel_refund review row when settled", async () => {
    const { orderId, paymentId, refundId } = seedPendingRefundOrder("ord_comp_pending", {
      requestId: "cancel_refund_ord_comp_pending",
      gateState: "refund_pending",
    });
    // Cancel obligation row uses `refunds/refund_cancel_<orderId>`
    h.docs.delete(`refunds/cancel_refund_ord_comp_pending`);
    h.docs.set(`refunds/refund_cancel_${orderId}`, {
      id: `refund_cancel_${orderId}`,
      orderId,
      paymentId,
      amountPaise: 50000,
      status: "PENDING",
      source: "order_cancel",
    });
    h.docs.set(`unmatched_payments/ump_gate_${paymentId}`, {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      reason: "capture_stall",
      alertDelivery: { state: "pending", alertKind: "stuck_decision" },
    });

    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 50000,
      currency: "INR",
      status: "processed",
    };

    const stats = await pollPendingGatewayRefunds();
    expect(stats.settled).toBe(1);
    const order = h.docs.get(`orders/${orderId}`);
    expect(order.captureFulfillmentState).toBe("refunded");
    expect(order.captureFulfillment.state).toBe("refunded");
    expect(h.docs.get(`refunds/refund_cancel_${orderId}`).status).toBe("COMPLETED");
    // retireRefundedCaptureOpsState marks the stalled case refunded_externally.
    expect(h.docs.get(`unmatched_payments/ump_gate_${paymentId}`).status).toBe(
      "refunded_externally"
    );
  });

  it("releases a failed refund via releaseFailedRefund, announces failure, and enables retry on new key", async () => {
    const { orderId, paymentId, refundId, requestId, rowId } = seedPendingRefundOrder(
      "ord_fail_poll",
      { gateState: "refund_pending" }
    );
    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 50000,
      currency: "INR",
      status: "failed",
      error_reason: "bank_account_closed",
      error_description: "Beneficiary bank account closed",
    };

    const stats = await pollPendingGatewayRefunds();
    expect(stats.failedReleased).toBe(1);

    const order = h.docs.get(`orders/${orderId}`);
    expect(order.refundStatus).toBeNull();
    expect(order.refundedTotalPaise).toBe(0);
    expect(order.refundLedger?.[refundId]).toBeUndefined();
    expect(order.refundPendingGatewayId).toBeUndefined();
    expect(order.captureFulfillmentState).toBe("refund_failed");
    expect(order.captureFulfillment.refundId).toBeUndefined();

    const reqDoc = h.docs.get(`payment_refund_requests/${refundRequestDocId(orderId, paymentId, requestId)}`);
    expect(reqDoc.status).toBe("failed");
    expect(reqDoc.attemptGeneration).toBe(2);

    const rowDoc = h.docs.get(`refunds/${rowId}`);
    expect(rowDoc.status).toBe("FAILED");
    expect(h.notifications.some((n) => n.type === "refund_failed")).toBe(true);

    // Operator retry with same requestId now reaches Razorpay on a NEW idempotency key!
    __setRefundPostForTests(async (pid, body, key) => {
      h.refundPosts.push({ paymentId: pid, body, key });
      return { id: "rfnd_retry_2", payment_id: pid, amount: 50000, status: "processed" };
    });
    await autoRefund(
      {
        orderId,
        razorpayPaymentId: paymentId,
        amountRupees: 500,
        refundRequestId: requestId,
        reason: "Customer cancelled",
      },
      null
    );
    expect(h.refundPosts).toHaveLength(1);
    expect(h.refundPosts[0].key).not.toBe(computeGatewayRefundKey(orderId, paymentId, requestId));
    expect(h.docs.get(`orders/${orderId}`).refundStatus).toBe("refunded");
  });

  it("leaves still-pending refunds untouched and pages cursor across >50 docs safely", async () => {
    for (let i = 1; i <= 55; i += 1) {
      const id = `ord_rp_${String(i).padStart(3, "0")}`;
      const seeded = seedPendingRefundOrder(id);
      h.refundFetchResults[seeded.refundId] =
        i === 52
          ? new Error("transient razorpay outage")
          : i <= 50
            ? { id: seeded.refundId, payment_id: seeded.paymentId, amount: 50000, currency: "INR", status: "pending" }
            : { id: seeded.refundId, payment_id: seeded.paymentId, amount: 50000, currency: "INR", status: "processed" };
    }

    const tick1 = await pollPendingGatewayRefunds();
    expect(tick1.scanned).toBe(50);
    expect(tick1.stillPending).toBe(50);
    expect(tick1.settled).toBe(0);

    // Tick 2 polls 051..055: 051 settles, 052 throws (cursor stops before 052).
    const tick2 = await pollPendingGatewayRefunds();
    expect(tick2.settled).toBe(1);
    expect(tick2.failed).toBe(1);
    expect(h.docs.get("orders/ord_rp_051").refundStatus).toBe("refunded");
    expect(h.docs.get("orders/ord_rp_052").refundStatus).toBe("refund_pending");
    expect(h.docs.get("orders/ord_rp_053").refundStatus).toBe("refund_pending");

    // 052 gateway error resolves -> tick 3 resumes right at 052 and finishes 052..055!
    h.refundFetchResults["rfnd_ord_rp_052"] = {
      id: "rfnd_ord_rp_052",
      payment_id: "pay_ord_rp_052",
      amount: 50000,
      currency: "INR",
      status: "processed",
    };
    const tick3 = await pollPendingGatewayRefunds();
    expect(tick3.settled).toBe(4);
    expect(tick3.failed).toBe(0);
    for (const id of ["ord_rp_052", "ord_rp_053", "ord_rp_054", "ord_rp_055"]) {
      expect(h.docs.get(`orders/${id}`).refundStatus).toBe("refunded");
    }
  });

  it("polls pending duplicate-capture refunds without touching primary order truth", async () => {
    h.docs.set("duplicate_capture_refunds/pay_dup_1", {
      orderId: "ord_prim",
      paymentId: "pay_dup_1",
      state: "pending",
      refundId: "rfnd_dup_1",
      amountPaise: 25000,
    });
    h.docs.set("unmatched_payments/ump_term_pay_dup_1", {
      orderId: "ord_prim",
      razorpayPaymentId: "pay_dup_1",
      status: "refund_pending",
    });
    h.refundFetchResults["rfnd_dup_1"] = {
      id: "rfnd_dup_1",
      payment_id: "pay_dup_1",
      amount: 25000,
      currency: "INR",
      status: "processed",
    };

    const stats = await pollPendingGatewayRefunds();
    expect(stats.dupCapSettled).toBe(1);
    expect(h.docs.get("duplicate_capture_refunds/pay_dup_1").state).toBe("processed");
    expect(h.docs.get("unmatched_payments/ump_term_pay_dup_1").status).toBe("auto_refunded");
    expect(h.docs.get("orders/ord_prim")).toBeUndefined();
  });

  it("does NOT close captureFulfillment or lateCaptureRefundRetry on a partial or mismatched refund", async () => {
    const { orderId, paymentId, refundId } = seedPendingRefundOrder("ord_partial_gate", {
      capturedPaise: 50000,
      refundPaise: 15000,
      gateState: "refund_pending",
    });
    const seeded = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...seeded,
      // Explicitly names a DIFFERENT refund id on the gate & retry lane.
      captureFulfillment: { ...seeded.captureFulfillment, refundId: "rfnd_other_full" },
      lateCaptureRefundRetry: {
        state: "refund_pending",
        razorpayPaymentId: paymentId,
        pendingRefundId: "rfnd_other_full",
      },
    });
    h.docs.set(`unmatched_payments/ump_gate_${paymentId}`, {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      reason: "capture_stall",
    });
    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 15000,
      currency: "INR",
      status: "processed",
    };

    await pollPendingGatewayRefunds();
    const afterNamed = h.docs.get(`orders/${orderId}`);
    expect(afterNamed.captureFulfillmentState).toBe("refund_pending");
    expect(afterNamed.captureFulfillment.state).toBe("refund_pending");
    expect(afterNamed.lateCaptureRefundRetry.state).toBe("refund_pending");
    expect(h.docs.get(`unmatched_payments/ump_gate_${paymentId}`).status).toBe("needs_review");

    // Also when gate.refundId / pendingRefundId are absent and refund is partial.
    const o2 = seedPendingRefundOrder("ord_partial_noid", {
      capturedPaise: 50000,
      refundPaise: 15000,
      gateState: "refund_pending",
    });
    const s2 = h.docs.get(`orders/${o2.orderId}`);
    const { refundId: _drop, ...gateNoId } = s2.captureFulfillment;
    h.docs.set(`orders/${o2.orderId}`, {
      ...s2,
      captureFulfillment: gateNoId,
      lateCaptureRefundRetry: {
        state: "refund_pending",
        razorpayPaymentId: o2.paymentId,
      },
    });
    h.refundFetchResults[o2.refundId] = {
      id: o2.refundId,
      payment_id: o2.paymentId,
      amount: 15000,
      currency: "INR",
      status: "processed",
    };
    await pollPendingGatewayRefunds();
    const afterNoId = h.docs.get(`orders/${o2.orderId}`);
    expect(afterNoId.captureFulfillmentState).toBe("refund_pending");
    expect(afterNoId.lateCaptureRefundRetry.state).toBe("refund_pending");
  });

  it("preserves an unreserved accepted pending refund identity when another refund settles", async () => {
    const { orderId, paymentId, refundId } = seedPendingRefundOrder("ord_keep_unreserved", {
      capturedPaise: 50000,
      refundPaise: 20000,
      refundId: "rfnd_A",
    });
    const seeded = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...seeded,
      // Refund B was accepted without a ledger reservation (`refundId` matches `refundPendingGatewayId`).
      refundPendingGatewayId: "rfnd_B",
      refundId: "rfnd_B",
      refundLedger: { rfnd_A: 20000 },
      refundObligation: { status: "IN_FLIGHT", gatewayRefundId: refundId },
    });
    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 20000,
      currency: "INR",
      status: "processed",
    };

    await pollPendingGatewayRefunds();
    const order = h.docs.get(`orders/${orderId}`);
    expect(order.refundPendingGatewayId).toBe("rfnd_B");
    expect(order.refundId).toBe("rfnd_B");
    expect(order.refundStatus).toBe("refund_pending");
    expect(order.payment.refundStatus).toBe("pending");
    expect(order.refundObligation.status).toBe("IN_FLIGHT");
  });

  it("validates entity fields, zero-amount processed refunds, and pending state transactionally in duplicate_capture_refunds", async () => {
    // Mismatched currency / payment_id / zero processed amount must skip cleanly.
    h.docs.set("duplicate_capture_refunds/pay_dup_cur", {
      orderId: "ord_d1",
      paymentId: "pay_dup_cur",
      state: "pending",
      refundId: "rfnd_dup_cur",
      amountPaise: 25000,
    });
    h.refundFetchResults["rfnd_dup_cur"] = {
      id: "rfnd_dup_cur",
      payment_id: "pay_dup_cur",
      amount: 25000,
      currency: "USD",
      status: "processed",
    };
    h.docs.set("duplicate_capture_refunds/pay_dup_zero", {
      orderId: "ord_d2",
      paymentId: "pay_dup_zero",
      state: "pending",
      refundId: "rfnd_dup_zero",
      amountPaise: 25000,
    });
    h.refundFetchResults["rfnd_dup_zero"] = {
      id: "rfnd_dup_zero",
      payment_id: "pay_dup_zero",
      amount: 0,
      currency: "INR",
      status: "processed",
    };
    h.docs.set("duplicate_capture_refunds/pay_dup_paymm", {
      orderId: "ord_d3",
      paymentId: "pay_dup_paymm",
      state: "pending",
      refundId: "rfnd_dup_paymm",
      amountPaise: 25000,
    });
    h.refundFetchResults["rfnd_dup_paymm"] = {
      id: "rfnd_dup_paymm",
      payment_id: "pay_DIFFERENT",
      amount: 25000,
      currency: "INR",
      status: "processed",
    };
    // Concurrently resolved before poll's transaction runs.
    h.docs.set("duplicate_capture_refunds/pay_dup_race", {
      orderId: "ord_d4",
      paymentId: "pay_dup_race",
      state: "pending",
      refundId: "rfnd_dup_race",
      amountPaise: 25000,
    });
    h.docs.set("unmatched_payments/ump_term_pay_dup_race", {
      status: "resolved_by_staff",
    });
    const origRunTx = h.db.runTransaction;
    h.refundFetchResults["rfnd_dup_race"] = {
      id: "rfnd_dup_race",
      payment_id: "pay_dup_race",
      amount: 25000,
      currency: "INR",
      status: "processed",
    };
    h.db.runTransaction = async (fn: any) => {
      const race = h.docs.get("duplicate_capture_refunds/pay_dup_race");
      if (race?.state === "pending") {
        h.docs.set("duplicate_capture_refunds/pay_dup_race", { ...race, state: "manual_required" });
      }
      return origRunTx(fn);
    };

    try {
      const stats = await pollPendingGatewayRefunds();
      expect(stats.dupCapSettled).toBe(0);
      expect(stats.stillPending).toBe(0);
      expect(stats.skipped).toBe(4);
      expect(h.docs.get("duplicate_capture_refunds/pay_dup_cur").state).toBe("pending");
      expect(h.docs.get("duplicate_capture_refunds/pay_dup_zero").state).toBe("pending");
      expect(h.docs.get("duplicate_capture_refunds/pay_dup_paymm").state).toBe("pending");
      expect(h.docs.get("unmatched_payments/ump_term_pay_dup_race").status).toBe(
        "resolved_by_staff"
      );
      expect(
        h.snapshots.some((s) => s.snapshotId === "err_dupcap_poll_amt_pay_dup_zero_rfnd_dup_zero")
      ).toBe(true);
    } finally {
      h.db.runTransaction = origRunTx;
    }
  });

  it("does not increment failedReleased when releaseFailedRefund returns already_released", async () => {
    const { orderId, paymentId, refundId } = seedPendingRefundOrder("ord_fail_noop");
    // Already absent from refundLedger & status not refund_pending — simulate a stale query result.
    const seeded = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...seeded,
      refundLedger: {},
      refundedTotalPaise: 0,
      refundFailedReleasedEvents: { [`poll_${refundId}`]: true },
    });
    h.refundFetchResults[refundId] = {
      id: refundId,
      payment_id: paymentId,
      amount: 50000,
      currency: "INR",
      status: "failed",
    };

    const stats = await pollPendingGatewayRefunds();
    expect(stats.failedReleased).toBe(0);
    expect(stats.skipped).toBe(1);
  });
});
