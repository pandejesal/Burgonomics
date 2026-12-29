import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Foreign SECOND capture on an already-compensated order — automatic full refund
 * to the SECOND payment's own Razorpay payment id (`autoRefundSecondCapture`),
 * with atomic per-payment claim, deterministic `dupcap_<paymentId>` idempotency
 * key, honest pending/processed copy, manual fallback on any failure, and zero
 * impact on the order's primary payment binding, coupon, ledger, or status.
 *
 * Datastore: an in-memory Firestore double with optimistic-concurrency
 * transactions (read-version CAS + retry, so concurrent claim transactions are
 * genuinely tested for atomicity — not serialized by a mutex). Every module
 * under test resolves `db` through `firebase-admin/firestore` → `getFirestore`,
 * so `guardCaptureFulfillment`, `autoRefundSecondCapture`, `verifyPayment` and
 * `handleRazorpayWebhook` all share this one store.
 */

const { mockDb, docs, versions, writeLog, snapshots, control } = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const versions = new Map<string, number>();
  const writeLog: Array<{ path: string; data: any; merge: boolean }> = [];
  const snapshots: any[] = [];
  const control = { concurrentHook: null as null | (() => void) };

  const deepClone = (value: any): any => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(deepClone);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepClone(v);
    return out;
  };

  const assertNoUndefined = (value: any, path: string) => {
    if (value === undefined) throw new Error(`undefined is not a Firestore value (${path})`);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) {
        assertNoUndefined(v, path ? `${path}.${k}` : k);
      }
    }
  };

  const isSentinel = (v: any) =>
    v &&
    typeof v === "object" &&
    (v.__delete === true || v.__serverTs === true || typeof v.__inc === "number");

  const applyValue = (current: any, patch: any, merge: boolean): any => {
    if (isSentinel(patch)) return deepClone(patch);
    if (patch && typeof patch === "object" && !Array.isArray(patch)) {
      const out: Record<string, any> =
        merge && current && typeof current === "object" && !Array.isArray(current)
          ? { ...current }
          : {};
      for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === "object" && v.__delete === true) {
          delete out[k];
        } else if (v && typeof v === "object" && v.__serverTs === true) {
          out[k] = "MOCK_SERVER_TS";
        } else if (v && typeof v === "object" && typeof v.__inc === "number") {
          out[k] = (Number(out[k]) || 0) + v.__inc;
        } else if (v && typeof v === "object" && !Array.isArray(v)) {
          out[k] = applyValue(out[k], v, merge);
        } else {
          out[k] = deepClone(v);
        }
      }
      return out;
    }
    return deepClone(patch);
  };

  const readField = (doc: any, field: any): any => {
    if (field && typeof field === "object" && Array.isArray(field.segments)) {
      const segs: string[] = field.segments;
      if (segs.length === 1) return doc?.[segs[0]];
      let cur = doc;
      for (const seg of segs) {
        if (cur == null) return undefined;
        cur = cur[seg];
      }
      return cur;
    }
    return String(field)
      .split(".")
      .reduce((o, k) => (o == null ? undefined : o[k]), doc);
  };

  const commitWrite = (type: string, path: string, data: any, opts?: any) => {
    writeLog.push({ path, data: deepClone(data), merge: type === "set" && !!opts?.merge });
    if (type === "set") {
      const prev = docs.get(path);
      docs.set(path, applyValue(prev, data, !!opts?.merge));
    } else if (type === "update") {
      docs.set(path, applyValue(docs.get(path), data, true));
    } else if (type === "delete") {
      docs.delete(path);
    }
    versions.set(path, (versions.get(path) || 0) + 1);
  };

  const makeSnap = (path: string, id: string, col: string, ref: any) => ({
    id,
    path,
    exists: docs.has(path),
    ref,
    data: () => (docs.has(path) ? deepClone(docs.get(path)) : undefined),
  });

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      collection: (sub: string) => collectionRef(`${path}/${sub}`),
      get: async () => makeSnap(path, id, col, docRef(col, id)),
      set: async (data: any, opts?: any) => {
        assertNoUndefined(data, path);
        commitWrite("set", path, data, opts);
      },
      update: async (data: any) => {
        assertNoUndefined(data, path);
        commitWrite("update", path, data, { merge: true });
      },
      create: async (data: any) => {
        assertNoUndefined(data, path);
        if (docs.has(path)) {
          const err: any = new Error("ALREADY_EXISTS");
          err.code = 6;
          throw err;
        }
        commitWrite("set", path, data, { merge: false });
      },
      delete: async () => commitWrite("delete", path, undefined),
    };
  };

  const queryRef = (colPath: string, filters: any[], limitN: number | null): any => ({
    where: (field: any, op: string, value: any) =>
      queryRef(colPath, [...filters, { field, op, value }], limitN),
    limit: (n: number) => queryRef(colPath, filters, n),
    orderBy: () => queryRef(colPath, filters, limitN),
    startAfter: () => queryRef(colPath, filters, limitN),
    get: async () => {
      const docsList: any[] = [];
      for (const [path, data] of docs.entries()) {
        const lastSlash = path.lastIndexOf("/");
        const parent = lastSlash >= 0 ? path.slice(0, lastSlash) : "";
        if (parent !== colPath) continue;
        const ok = filters.every(({ field, op, value }) => {
          const actual = readField(data, field);
          if (op === "==") return actual === value;
          if (op === "in") return Array.isArray(value) && value.includes(actual);
          return true;
        });
        if (!ok) continue;
        const id = path.slice(lastSlash + 1);
        docsList.push({
          id,
          path,
          exists: true,
          ref: { path, get: async () => makeSnap(path, id, "", docRef(colPath, id)) },
          data: () => deepClone(data),
        });
      }
      const sliced = limitN !== null ? docsList.slice(0, limitN) : docsList;
      return { docs: sliced, size: sliced.length, empty: sliced.length === 0 };
    },
  });

  const collectionRef = (col: string): any => ({
    doc: (id?: string) => docRef(col, id ?? `auto_${docs.size + 1}`),
    where: (field: any, op: string, value: any) => queryRef(col, [{ field, op, value }], null),
    limit: (n: number) => queryRef(col, [], n),
    get: async () => queryRef(col, [], null).get(),
  });

  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const readVersions = new Map<string, number>();
      const staged: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => {
          readVersions.set(ref.path, versions.get(ref.path) || 0);
          return {
            exists: docs.has(ref.path),
            data: () => (docs.has(ref.path) ? deepClone(docs.get(ref.path)) : undefined),
          };
        },
        set: (ref: any, data: any, opts?: any) => {
          assertNoUndefined(data, ref.path);
          staged.push(() => commitWrite("set", ref.path, data, opts));
        },
        update: (ref: any, data: any) => {
          assertNoUndefined(data, ref.path);
          staged.push(() => commitWrite("update", ref.path, data, { merge: true }));
        },
        delete: (ref: any) => {
          staged.push(() => commitWrite("delete", ref.path, undefined));
        },
      };
      control.concurrentHook?.();
      const result = await fn(tx);
      let conflict = false;
      for (const [path, version] of readVersions) {
        if ((versions.get(path) || 0) !== version) {
          conflict = true;
          break;
        }
      }
      if (!conflict) {
        for (const apply of staged) apply();
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error("transaction contention retries exhausted");
  };

  const mockDb: any = {
    collection: (col: string) => collectionRef(col),
    runTransaction,
  };
  return { mockDb, docs, versions, writeLog, snapshots, control };
});

vi.mock("firebase-admin", () => {
  class FieldPath {
    segments: string[];
    constructor(...segments: string[]) {
      this.segments = segments;
    }
    static documentId() {
      return new FieldPath("__name__");
    }
  }
  class Timestamp {
    constructor(public ms: number) {}
    toMillis() {
      return this.ms;
    }
    static now() {
      return new Timestamp(Date.now());
    }
    static fromMillis(ms: number) {
      return new Timestamp(ms);
    }
  }
  const FieldValue = {
    serverTimestamp: () => ({ __serverTs: true }),
    delete: () => ({ __delete: true }),
    increment: (n: number) => ({ __inc: n }),
    arrayUnion: (...items: any[]) => items,
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  firestoreFn.Timestamp = Timestamp;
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
  captureErrorSnapshot: async (s: any) => {
    snapshots.push(s);
    return null;
  },
  serviceError: (code: string, technical: string, statusCode: number) =>
    Object.assign(new Error(technical), { code, statusCode }),
}));

vi.mock("../src/modules/payments/outletStatus", () => ({
  assertOutletOpenForOnlineOrders: async () => undefined,
  isStorefrontOpen: () => true,
  STORE_CLOSED: "STORE_CLOSED",
}));

import {
  autoRefundSecondCapture,
  duplicateCaptureIdempotencyKey,
  __setDuplicateCaptureRefundDepsForTests,
  DUPLICATE_CAPTURE_REFUND_COLLECTION,
} from "../src/modules/payments/duplicateCaptureRefund";
import { guardCaptureFulfillment } from "../src/modules/payments/captureFulfillment";
import {
  verifyPayment,
  __setPaymentsFetchForTests,
} from "../src/modules/payments/razorpay.service";
import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import {
  refundedPaiseOf,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const KEY_SECRET = "live_key_secret_dupcapture_1";
const WEBHOOK_SECRET = "whsec_dupcapture_test_1";
const AMOUNT_PAISE = 10000;

interface GatewayStub {
  payments: Map<string, any>;
  fetchPayment: ReturnType<typeof vi.fn>;
  postRefund: ReturnType<typeof vi.fn>;
}

function makeGatewayStub(
  entries: Record<string, any>,
  refundBehavior: (paymentId: string, body: any, key: string, callNo: number) => Promise<any> | any
): GatewayStub {
  const payments = new Map<string, any>(Object.entries(entries));
  let calls = 0;
  const fetchPayment = vi.fn(async (id: string) => {
    if (!payments.has(id)) throw new Error(`payment ${id} not found`);
    return JSON.parse(JSON.stringify(payments.get(id)));
  });
  const postRefund = vi.fn(async (id: string, body: any, key: string) => {
    calls += 1;
    return refundBehavior(id, body, key, calls);
  });
  return { payments, fetchPayment, postRefund };
}

function useGateway(stub: GatewayStub, nowMs?: () => number) {
  __setDuplicateCaptureRefundDepsForTests({
    fetchPayment: stub.fetchPayment,
    postRefund: stub.postRefund,
    ...(nowMs ? { nowMs } : {}),
  });
}

function compensatedOrderDoc(orderId: string, primaryId = "pay_P1", gatewayOrderId = "order_gw_1") {
  return {
    id: orderId,
    branchId: "branch_dup_cap",
    customerId: "cust_dup_cap",
    items: [{ productId: "prod_burger_1", quantity: 1, price: 100 }],
    paymentChannel: "razorpay",
    paymentStatus: "completed",
    payment: {
      method: "upi",
      status: "completed",
      razorpayPaymentId: primaryId,
      razorpayOrderId: gatewayOrderId,
      capturedAmountPaise: AMOUNT_PAISE,
      refundStatus: "refunded",
    },
    "payment.razorpayPaymentId": primaryId,
    "payment.capturedAmountPaise": AMOUNT_PAISE,
    pricing: { grandTotal: 100, split: { branchTransferPaise: 9500 } },
    refundStatus: "refunded",
    refundId: "rfnd_P1_primary",
    refundAmount: 100,
    refundedTotalPaise: AMOUNT_PAISE,
    refundLedger: { rfnd_P1_primary: AMOUNT_PAISE },
    settlementProcessedRefunds: { rfnd_P1_primary: AMOUNT_PAISE },
    settlementEffectiveAtMs: Date.now(),
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    captureFulfillment: {
      state: "refunded",
      paymentId: primaryId,
      atMs: Date.now() - 60_000,
      attempts: 1,
      refundId: "rfnd_P1_primary",
    },
    captureFulfillmentState: "refunded",
    couponIntentId: `intent_${orderId}`,
  };
}

function seedCompensatedOrder(orderId: string, primaryId = "pay_P1", gatewayOrderId = "order_gw_1") {
  const order = compensatedOrderDoc(orderId, primaryId, gatewayOrderId);
  docs.set(`orders/${orderId}`, JSON.parse(JSON.stringify(order)));
  docs.set(`payment_intents/intent_${orderId}`, {
    razorpayOrderId: gatewayOrderId,
    orderId,
    amountPaise: AMOUNT_PAISE,
    customerId: "cust_dup_cap",
  });
  docs.set(`coupon_redemptions/${orderId}`, {
    code: "DUPCAP50",
    orderId,
    status: "reserved",
    discount: 50,
  });
  return order;
}

function capturedPaymentEntity(orderId: string, paymentId: string, gatewayOrderId: string, amount = AMOUNT_PAISE) {
  return {
    id: paymentId,
    entity: "payment",
    amount,
    currency: "INR",
    status: "captured",
    captured: true,
    order_id: gatewayOrderId,
    notes: { orderId },
    created_at: Math.floor(Date.now() / 1000),
  };
}

async function deliverWebhook(payload: any) {
  const rawBody = JSON.stringify(payload);
  const req: any = {
    headers: {
      "content-type": "application/json",
      "x-razorpay-signature": computeHmacSha256(rawBody, WEBHOOK_SECRET),
      ...(payload.id ? { "x-razorpay-event-id": payload.id } : {}),
    },
    rawBody: Buffer.from(rawBody, "utf8"),
    body: payload,
  };
  let statusCode = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return {
        json: (obj: any) => {
          body = obj;
        },
      };
    },
  };
  await handleRazorpayWebhook(req, res);
  return { statusCode, body };
}

describe("duplicate capture auto-refund", () => {
  let prevMock: boolean;
  let prevKeyId: string;
  let prevKeySecret: string;
  let prevWebhookSecret: string;

  beforeEach(() => {
    docs.clear();
    versions.clear();
    writeLog.length = 0;
    snapshots.length = 0;
    control.concurrentHook = null;
    __setDuplicateCaptureRefundDepsForTests(null);
    __setPaymentsFetchForTests(null);

    prevMock = config.mock.paymentGateway;
    prevKeyId = config.razorpay.keyId;
    prevKeySecret = config.razorpay.keySecret;
    prevWebhookSecret = config.razorpay.webhookSecret;
    config.mock.paymentGateway = false;
    config.razorpay.keyId = "rzp_test_dupcapture_keyid";
    config.razorpay.keySecret = KEY_SECRET;
    config.razorpay.webhookSecret = WEBHOOK_SECRET;
  });

  afterEach(() => {
    __setDuplicateCaptureRefundDepsForTests(null);
    __setPaymentsFetchForTests(null);
    config.mock.paymentGateway = prevMock;
    config.razorpay.keyId = prevKeyId;
    config.razorpay.keySecret = prevKeySecret;
    config.razorpay.webhookSecret = prevWebhookSecret;
  });

  describe("autoRefundSecondCapture — specific-payment proof & full refund", () => {
    it("happy path processed: fetches P2 only, refunds full payment.amount with dupcap_P2 to P2 (never P1), resolves ump_term and leaves order/coupon/gate untouched", async () => {
      const orderId = "ord_dup_happy";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P2: {
            id: "pay_P2",
            status: "captured",
            amount: AMOUNT_PAISE,
            currency: "INR",
            order_id: "order_gw_1",
            amount_refunded: 0,
          },
        },
        async (id) => ({ id: "rfnd_dup_P2", payment_id: id, status: "processed", amount: AMOUNT_PAISE })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P2",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
        capturedAmountPaise: AMOUNT_PAISE,
      });

      expect(res).toMatchObject({
        state: "processed",
        refundId: "rfnd_dup_P2",
        amountPaise: AMOUNT_PAISE,
        refundProven: true,
        acceptedByGateway: true,
        manualRequired: false,
      });
      expect(stub.fetchPayment).toHaveBeenCalledWith("pay_P2");
      expect(stub.fetchPayment).not.toHaveBeenCalledWith("pay_P1");
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      const [postTarget, postBody, postKey] = stub.postRefund.mock.calls[0];
      expect(postTarget).toBe("pay_P2");
      expect(postKey).toBe("dupcap_pay_P2");
      expect(postBody.amount).toBe(AMOUNT_PAISE);

      const claim = docs.get(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2`);
      expect(claim).toMatchObject({
        orderId,
        razorpayPaymentId: "pay_P2",
        state: "processed",
        refundId: "rfnd_dup_P2",
        amountPaise: AMOUNT_PAISE,
      });

      const ump = docs.get("unmatched_payments/ump_term_pay_P2");
      expect(ump).toMatchObject({
        status: "auto_refunded",
        autoRefundState: "processed",
        refundId: "rfnd_dup_P2",
        autoRefundId: "rfnd_dup_P2",
        staffAction: null,
        reason: "duplicate_capture_on_compensated_order",
        razorpayPaymentId: "pay_P2",
      });

      // Order's primary binding, refund ledger, gate, status, coupon are all unchanged.
      const afterOrder = docs.get(`orders/${orderId}`);
      expect(afterOrder).toEqual(JSON.parse(JSON.stringify(order)));
      expect(afterOrder.payment.razorpayPaymentId).toBe("pay_P1");
      expect(afterOrder.refundLedger).toEqual({ rfnd_P1_primary: AMOUNT_PAISE });
      expect(afterOrder.refundId).toBe("rfnd_P1_primary");
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
      expect(writeLog.filter((w) => w.path.startsWith(`coupon_redemptions/`))).toHaveLength(0);

      // Full second-charge refund of an already-refunded first charge: refundedPaiseOf
      // on the order still reflects ONLY the first capture's own refund (no double deduction).
      expect(refundedPaiseOf(afterOrder)).toBe(AMOUNT_PAISE);
    });

    it("refunds full authoritative payment.amount from Razorpay, never caller's wrong capturedAmountPaise", async () => {
      const orderId = "ord_dup_authoritative_amt";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P2_amt: {
            id: "pay_P2_amt",
            status: "captured",
            amount: 12000,
            currency: "INR",
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_amt", status: "processed" })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P2_amt",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
        capturedAmountPaise: 5000,
      });
      expect(res.amountPaise).toBe(12000);
      expect(stub.postRefund.mock.calls[0][1].amount).toBe(12000);
    });

    it("pending response → refundProven stays false, ump status refund_pending (NOT needs_review), replay dedupes with NO second POST", async () => {
      const orderId = "ord_dup_pending";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P2_pend: {
            id: "pay_P2_pend",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_pend_1", status: "pending" })
      );
      useGateway(stub);

      const first = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P2_pend",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(first).toMatchObject({
        state: "pending",
        refundProven: false,
        acceptedByGateway: true,
        manualRequired: false,
        refundId: "rfnd_pend_1",
      });
      expect(docs.get("unmatched_payments/ump_term_pay_P2_pend")).toMatchObject({
        status: "refund_pending",
        autoRefundState: "pending",
        refundId: "rfnd_pend_1",
      });
      expect(docs.get(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2_pend`).state).toBe("pending");

      // Second invocation (webhook redelivery / verify retry): no second fetch or POST needed.
      const second = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P2_pend",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(second).toMatchObject({ state: "pending", refundProven: false, reused: true });
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });

    it("concurrent 5 invocations (Promise.all) with optimistic transaction fake → AT MOST ONE refund POST", async () => {
      const orderId = "ord_dup_conc5";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P2_conc: {
            id: "pay_P2_conc",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => {
          // Hold the POST on the wire briefly so all 5 contenders overlap.
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { id: "rfnd_conc_once", status: "processed" };
        }
      );
      useGateway(stub);

      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          autoRefundSecondCapture({
            orderId,
            razorpayPaymentId: "pay_P2_conc",
            gateClaimPaymentId: "pay_P1",
            orderData: order,
            razorpayOrderId: "order_gw_1",
          })
        )
      );

      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      expect(stub.postRefund.mock.calls[0][0]).toBe("pay_P2_conc");
      for (const r of results) {
        expect(["processed", "claiming"]).toContain(r.state);
        expect(r.refundProven === true || r.state === "claiming").toBe(true);
      }
      // Every caller that did NOT win the lease sees the winner's outcome (processed
      // or in-flight claiming) — never a second refund or manual queue entry.
      expect(docs.get("unmatched_payments/ump_term_pay_P2_conc").status).toBe("auto_refunded");
      expect(docs.get(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2_conc`).state).toBe("processed");
    });

    it("refuses primary payment id (order primary or gate claim payment id) — zero fetch/POST/park writes", async () => {
      const orderId = "ord_dup_refuse_primary";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P1: { id: "pay_P1", status: "captured", amount: AMOUNT_PAISE, order_id: "order_gw_1" },
        },
        async () => ({ id: "rfnd_never", status: "processed" })
      );
      useGateway(stub);

      const r1 = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P1",
        gateClaimPaymentId: "pay_P_other",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(r1.manualRequired).toBe(true);
      expect(r1.reasonCode).toBe("primary_payment_refused");

      const r2 = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P_gate",
        gateClaimPaymentId: "pay_P_gate",
        orderData: { ...order, payment: {} },
        razorpayOrderId: "order_gw_1",
      });
      expect(r2.reasonCode).toBe("primary_payment_refused");
      expect(stub.fetchPayment).not.toHaveBeenCalled();
      expect(stub.postRefund).not.toHaveBeenCalled();
      expect(docs.get("unmatched_payments/ump_term_pay_P1")).toBeUndefined();
    });

    it("Razorpay fetch shows status authorized (not captured) → NO refund POST, manual fallback park + HIGH alert", async () => {
      const orderId = "ord_dup_not_captured";
      const order = seedCompensatedOrder(orderId);
      const stub = makeGatewayStub(
        {
          pay_auth_only: {
            id: "pay_auth_only",
            status: "authorized",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_never", status: "processed" })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_auth_only",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(res).toMatchObject({ state: "manual_required", refundProven: false, manualRequired: true });
      expect(stub.postRefund).not.toHaveBeenCalled();
      expect(docs.get("unmatched_payments/ump_term_pay_auth_only")).toMatchObject({
        status: "needs_review",
        autoRefundState: "manual_required",
        autoRefundAttempted: false,
        staffAction: "refund_second_capture",
      });
      expect(snapshots.some((s) => s.severity === "high" && /manual refund required/.test(s.message))).toBe(true);
    });

    it("payment fetch throws → NO refund POST, manual fallback park, never claims refunded", async () => {
      const orderId = "ord_dup_fetch_throws";
      const order = seedCompensatedOrder(orderId);
      const stub = makeGatewayStub({}, async () => ({ id: "rfnd_never", status: "processed" }));
      stub.fetchPayment.mockRejectedValue(new Error("network unreachable supersecret_should_not_leak"));
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_fetch_fail",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(res.state).toBe("manual_required");
      expect(res.refundProven).toBe(false);
      expect(stub.postRefund).not.toHaveBeenCalled();
      const park = docs.get("unmatched_payments/ump_term_pay_fetch_fail");
      expect(park).toMatchObject({ status: "needs_review", autoRefundState: "manual_required" });
      expect(JSON.stringify(park)).not.toContain("supersecret_should_not_leak");
      expect(snapshots.some((s) => s.severity === "high")).toBe(true);
    });

    it("refund POST throws → manual_required claim + manual park with error code only (no raw secret) + HIGH alert; redelivery does not retry POST", async () => {
      const orderId = "ord_dup_post_throws";
      const order = seedCompensatedOrder(orderId);
      const stub = makeGatewayStub(
        {
          pay_post_err: {
            id: "pay_post_err",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => {
          const err: any = new Error("gateway internal dump with supersecret_should_not_leak");
          err.statusCode = 500;
          throw err;
        }
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_post_err",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(res).toMatchObject({ state: "manual_required", refundProven: false, manualRequired: true });
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      const claim = docs.get(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_post_err`);
      expect(claim).toMatchObject({ state: "manual_required", lastErrorCode: "http_500" });
      expect(JSON.stringify(claim)).not.toContain("supersecret_should_not_leak");
      const park = docs.get("unmatched_payments/ump_term_pay_post_err");
      expect(park).toMatchObject({
        status: "needs_review",
        autoRefundAttempted: true,
        autoRefundState: "manual_required",
        autoRefundErrorCode: "http_500",
        staffAction: "refund_second_capture",
      });
      expect(JSON.stringify(park)).not.toContain("supersecret_should_not_leak");
      expect(snapshots.some((s) => s.severity === "high")).toBe(true);

      // A later redelivery sees state manual_required and never POSTs again (staff owns it now).
      const retry = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_post_err",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(retry).toMatchObject({ state: "manual_required", reused: true });
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
    });

    it("refund POST returns failed status → manual fallback with refundId preserved for staff, never claims refund", async () => {
      const orderId = "ord_dup_post_failed_status";
      const order = seedCompensatedOrder(orderId);
      const stub = makeGatewayStub(
        {
          pay_post_fail: {
            id: "pay_post_fail",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_failed_gw", status: "failed" })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_post_fail",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(res).toMatchObject({ state: "manual_required", refundProven: false, refundId: "rfnd_failed_gw" });
      expect(docs.get("unmatched_payments/ump_term_pay_post_fail")).toMatchObject({
        status: "needs_review",
        autoRefundState: "manual_required",
        autoRefundAttempted: true,
        refundId: "rfnd_failed_gw",
      });
    });

    it("ownership unproven (payment.order_id not bound to order in order or payment_intents) → NO POST, manual park", async () => {
      const orderId = "ord_dup_owner_guard";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_OWN");
      const stub = makeGatewayStub(
        {
          pay_other_order: {
            id: "pay_other_order",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_OTHER",
          },
        },
        async () => ({ id: "rfnd_never", status: "processed" })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_other_order",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_OTHER",
      });
      expect(res.reasonCode).toBe("ownership_unproven");
      expect(stub.postRefund).not.toHaveBeenCalled();
      expect(docs.get("unmatched_payments/ump_term_pay_other_order").status).toBe("needs_review");
    });

    it("re-minted gateway order bound via payment_intents(orderId) is accepted as owned (second checkout intent on same order)", async () => {
      const orderId = "ord_dup_remint";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      // Second intent minted for the SAME internal order on a NEW gateway order id.
      docs.set("payment_intents/intent_second_mint", {
        orderId,
        razorpayOrderId: "order_gw_2_remint",
        amountPaise: AMOUNT_PAISE,
      });
      const stub = makeGatewayStub(
        {
          pay_remint: {
            id: "pay_remint",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_2_remint",
          },
        },
        async () => ({ id: "rfnd_remint", status: "processed" })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_remint",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_2_remint",
      });
      expect(res.state).toBe("processed");
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      expect(stub.postRefund.mock.calls[0][0]).toBe("pay_remint");
    });

    it("already partially refunded foreign payment is NEVER full-refunded on top — manual review only", async () => {
      const orderId = "ord_dup_partial_prior";
      const order = seedCompensatedOrder(orderId);
      const stub = makeGatewayStub(
        {
          pay_part_ref: {
            id: "pay_part_ref",
            status: "captured",
            amount: AMOUNT_PAISE,
            amount_refunded: 4000,
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_never", status: "processed" })
      );
      useGateway(stub);

      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_part_ref",
        gateClaimPaymentId: "pay_P1",
        orderData: order,
        razorpayOrderId: "order_gw_1",
      });
      expect(res.reasonCode).toBe("already_partially_refunded");
      expect(stub.postRefund).not.toHaveBeenCalled();
    });

    it("idempotency key helper produces dupcap_<paymentId>", () => {
      expect(duplicateCaptureIdempotencyKey("pay_ABC123")).toBe("dupcap_pay_ABC123");
    });
  });

  describe("guardCaptureFulfillment — live gate foreign-capture branch", () => {
    it("returns provenance foreign_capture with refundProven true ONLY when this payment's refund is processed; gate stays keyed to P1", async () => {
      const orderId = "ord_gate_dup_processed";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P2_gate: {
            id: "pay_P2_gate",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_gate_dup", status: "processed" })
      );
      useGateway(stub);

      const outcome = await guardCaptureFulfillment({
        orderRef: { path: `orders/${orderId}` },
        orderId,
        razorpayPaymentId: "pay_P2_gate",
        razorpayOrderId: "order_gw_1",
        orderData: order,
        capturedAmountPaise: AMOUNT_PAISE,
      });
      expect(outcome).toMatchObject({
        outcome: "already_compensated",
        state: "refunded",
        provenance: "foreign_capture",
        refundProven: true,
        foreignRefundState: "processed",
        foreignRefundId: "rfnd_gate_dup",
      });
      expect(docs.get(`orders/${orderId}`).captureFulfillment).toMatchObject({
        state: "refunded",
        paymentId: "pay_P1",
      });
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });

    it("pending auto-refund keeps refundProven false (never reports settled before bank settles)", async () => {
      const orderId = "ord_gate_dup_pending";
      const order = seedCompensatedOrder(orderId, "pay_P1", "order_gw_1");
      const stub = makeGatewayStub(
        {
          pay_P2_pend_gate: {
            id: "pay_P2_pend_gate",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: "order_gw_1",
          },
        },
        async () => ({ id: "rfnd_gate_pend", status: "pending" })
      );
      useGateway(stub);

      const outcome = await guardCaptureFulfillment({
        orderRef: { path: `orders/${orderId}` },
        orderId,
        razorpayPaymentId: "pay_P2_pend_gate",
        razorpayOrderId: "order_gw_1",
        orderData: order,
        capturedAmountPaise: AMOUNT_PAISE,
      });
      expect(outcome).toMatchObject({
        outcome: "already_compensated",
        provenance: "foreign_capture",
        refundProven: false,
        foreignRefundState: "pending",
      });
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });
  });

  describe("verifyPayment — 409 SECOND_CAPTURE_REFUND_QUEUED honest copy (end-to-end gate wiring)", () => {
    function seedIntentForVerify(orderId: string, gatewayOrderId: string) {
      // loadPaymentIntent queries payment_intents by razorpayOrderId — seeded by seedCompensatedOrder.
      return {
        orderId,
        razorpayOrderId: gatewayOrderId,
        razorpayPaymentId: "pay_verify_P2",
        razorpaySignature: computeHmacSha256(`${gatewayOrderId}|pay_verify_P2`, KEY_SECRET),
      };
    }

    it("processed foreign refund on compensated order → 409 says refund has been processed, keeps coupon reserved, no confirm/KOT", async () => {
      const orderId = "ord_verify_dup_proc";
      const gw = "order_gw_verify_proc";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = capturedPaymentEntity(orderId, "pay_verify_P2", gw);
      __setPaymentsFetchForTests(async () => ({ ...p2Entity }));
      const stub = makeGatewayStub(
        { pay_verify_P2: { ...p2Entity, amount_refunded: 0 } },
        async () => ({ id: "rfnd_verify_proc", status: "processed" })
      );
      useGateway(stub);

      const err: any = await verifyPayment(seedIntentForVerify(orderId, gw)).then(
        (r) => ({ unexpectedSuccess: r }),
        (e) => e
      );
      expect(err.unexpectedSuccess).toBeUndefined();
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe("SECOND_CAPTURE_REFUND_QUEUED");
      expect(err.message.toLowerCase()).toContain("refund has been processed");
      expect(err.message.toLowerCase()).not.toContain("manual refund");
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      expect(stub.postRefund.mock.calls[0][0]).toBe("pay_verify_P2");
      expect(docs.get(`orders/${orderId}`).status.code).toBe("PLACED");
      expect(docs.get(`orders/${orderId}`).payment.razorpayPaymentId).toBe("pay_P1");
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
      expect(docs.get("payment_discrepancies/dis_ord_verify_dup_proc_pay_verify_P2")).toBeUndefined();
    });

    it("pending foreign refund on compensated order → 409 says refund INITIATED (never claims money already refunded), coupon untouched", async () => {
      const orderId = "ord_verify_dup_pend";
      const gw = "order_gw_verify_pend";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = capturedPaymentEntity(orderId, "pay_verify_P2", gw);
      __setPaymentsFetchForTests(async () => ({ ...p2Entity }));
      const stub = makeGatewayStub(
        { pay_verify_P2: { ...p2Entity, amount_refunded: 0 } },
        async () => ({ id: "rfnd_verify_pend", status: "pending" })
      );
      useGateway(stub);

      const err: any = await verifyPayment(seedIntentForVerify(orderId, gw)).then(
        (r) => ({ unexpectedSuccess: r }),
        (e) => e
      );
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe("SECOND_CAPTURE_REFUND_QUEUED");
      expect(err.message).toContain("full refund has been initiated");
      expect(err.message.toLowerCase()).not.toContain("refund has been processed");
      expect(err.message.toLowerCase()).not.toContain("has been refunded");
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });

    it("failed auto-refund on verify falls back to manual review copy (manual refund) and never claims refunded", async () => {
      const orderId = "ord_verify_dup_fail";
      const gw = "order_gw_verify_fail";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = capturedPaymentEntity(orderId, "pay_verify_P2", gw);
      __setPaymentsFetchForTests(async () => ({ ...p2Entity }));
      const stub = makeGatewayStub(
        { pay_verify_P2: { ...p2Entity, amount_refunded: 0 } },
        async () => {
          throw new Error("boom gateway 502");
        }
      );
      useGateway(stub);

      const err: any = await verifyPayment(seedIntentForVerify(orderId, gw)).then(
        (r) => ({ unexpectedSuccess: r }),
        (e) => e
      );
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe("SECOND_CAPTURE_REFUND_QUEUED");
      expect(err.message.toLowerCase()).toContain("manual refund");
      expect(err.message.toLowerCase()).not.toContain("refund has been processed");
      expect(docs.get("unmatched_payments/ump_term_pay_verify_P2")).toMatchObject({
        status: "needs_review",
        autoRefundState: "manual_required",
      });
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });
  });

  describe("webhookHandler — payment.captured foreign capture + refund.processed / refund.failed interaction", () => {
    function capturedEvent(eventId: string, orderId: string, paymentId: string, gw: string) {
      return {
        id: eventId,
        event: "payment.captured",
        created_at: Math.floor(Date.now() / 1000),
        payload: { payment: { entity: capturedPaymentEntity(orderId, paymentId, gw) } },
      };
    }

    it("payment.captured foreign P2 on compensated order auto-refunds P2 (processed), parks resolved rows, leaves order & coupon untouched", async () => {
      const orderId = "ord_wh_foreign_proc";
      const gw = "order_gw_wh_proc";
      const beforeOrder = seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = { ...capturedPaymentEntity(orderId, "pay_P2", gw), amount_refunded: 0 };
      const stub = makeGatewayStub({ pay_P2: p2Entity }, async () => ({ id: "rfnd_wh_P2", status: "processed" }));
      useGateway(stub);

      const out = await deliverWebhook(capturedEvent("evt_wh_foreign_proc", orderId, "pay_P2", gw));
      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ status: "second_capture_refunded" });
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      expect(stub.postRefund.mock.calls[0][0]).toBe("pay_P2");
      expect(stub.postRefund.mock.calls[0][2]).toBe("dupcap_pay_P2");

      expect(docs.get("unmatched_payments/ump_term_pay_P2")).toMatchObject({
        status: "auto_refunded",
        refundId: "rfnd_wh_P2",
      });
      expect(docs.get("unmatched_payments/ump_evt_wh_foreign_proc")).toMatchObject({
        status: "auto_refunded",
        reason: "second_capture_auto_refunded",
        refundId: "rfnd_wh_P2",
      });
      expect(docs.get(`orders/${orderId}`)).toMatchObject({
        status: { code: "PLACED" },
        payment: { razorpayPaymentId: "pay_P1" },
        refundStatus: "refunded",
        refundId: "rfnd_P1_primary",
      });
      expect(docs.get(`orders/${orderId}`).refundLedger).toEqual({ rfnd_P1_primary: AMOUNT_PAISE });
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
      expect(beforeOrder.captureFulfillment.paymentId).toBe("pay_P1");
      expect(docs.get(`orders/${orderId}`).captureFulfillment.paymentId).toBe("pay_P1");
      // No KOT / POS push / confirmation audit was produced for the foreign capture.
      expect(writeLog.filter((w) => w.path.startsWith("payment_audits/aud_cf_"))).toHaveLength(0);
    });

    it("refund.processed webhook for our foreign refund NEVER touches order ledger/refundStatus/coupon/coins and promotes pending claim to processed", async () => {
      const orderId = "ord_wh_rfnd_proc";
      const gw = "order_gw_wh_rp";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      // Order's primary P1 refund is pending/in-flight on the order doc — foreign P2 refund must not disturb it.
      const order = docs.get(`orders/${orderId}`);
      order.refundStatus = "refund_pending";
      order.refundLedger = { rfnd_P1_primary: AMOUNT_PAISE };
      order.refundedTotalPaise = AMOUNT_PAISE;
      delete order.settlementProcessedRefunds;
      order.settlementProcessedRefunds = {};
      docs.set(`orders/${orderId}`, order);
      const orderBefore = JSON.parse(JSON.stringify(docs.get(`orders/${orderId}`)));

      // Claim already exists in `pending` from our gateway-accepted POST.
      docs.set(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2`, {
        orderId,
        razorpayPaymentId: "pay_P2",
        state: "pending",
        refundId: "rfnd_wh_late_settle",
        amountPaise: AMOUNT_PAISE,
        attempts: 1,
      });
      docs.set("unmatched_payments/ump_term_pay_P2", {
        status: "refund_pending",
        autoRefundState: "pending",
        reason: "duplicate_capture_on_compensated_order",
      });

      const out = await deliverWebhook({
        id: "evt_dup_refund_processed",
        event: "refund.processed",
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          refund: {
            entity: {
              id: "rfnd_wh_late_settle",
              payment_id: "pay_P2",
              amount: AMOUNT_PAISE,
              currency: "INR",
              status: "processed",
            },
          },
        },
      });
      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ status: "duplicate_capture_refund_processed" });

      // Order doc byte-identical: no refundLedger entry, no refundStatus overwrite,
      // no coupon release, no refundStatus → refunded stamp.
      expect(docs.get(`orders/${orderId}`)).toEqual(orderBefore);
      expect(docs.get(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2`)).toMatchObject({
        state: "processed",
        refundId: "rfnd_wh_late_settle",
      });
      expect(docs.get("unmatched_payments/ump_term_pay_P2")).toMatchObject({
        status: "auto_refunded",
        autoRefundState: "processed",
        refundId: "rfnd_wh_late_settle",
        staffAction: null,
      });
      // NO unmatched refund park noise (`ump_refund_*`) for our tracked refund.
      expect(docs.get("unmatched_payments/ump_refund_evt_dup_refund_processed")).toBeUndefined();
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });

    it("refund.failed webhook for a pending foreign refund parks manual review + HIGH alert WITHOUT touching order or sending primary-refund release", async () => {
      const orderId = "ord_wh_rfnd_fail";
      const gw = "order_gw_wh_rf";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const orderBefore = JSON.parse(JSON.stringify(docs.get(`orders/${orderId}`)));
      docs.set(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2_fail`, {
        orderId,
        razorpayPaymentId: "pay_P2_fail",
        state: "pending",
        refundId: "rfnd_bank_failed_1",
        amountPaise: AMOUNT_PAISE,
        attempts: 1,
      });
      docs.set("unmatched_payments/ump_term_pay_P2_fail", {
        status: "refund_pending",
        autoRefundState: "pending",
      });

      const out = await deliverWebhook({
        id: "evt_dup_refund_failed",
        event: "refund.failed",
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          refund: {
            entity: {
              id: "rfnd_bank_failed_1",
              payment_id: "pay_P2_fail",
              amount: AMOUNT_PAISE,
              currency: "INR",
              status: "failed",
              notes: { orderId },
              error_description: "Bank account closed",
            },
          },
        },
      });
      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ status: "duplicate_capture_refund_failed_parked" });
      // Order doc completely untouched (no refundLastFailure, no ledger change, coupon untouched).
      expect(docs.get(`orders/${orderId}`)).toEqual(orderBefore);
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
      expect(docs.get(`${DUPLICATE_CAPTURE_REFUND_COLLECTION}/pay_P2_fail`).state).toBe("manual_required");
      expect(docs.get("unmatched_payments/ump_term_pay_P2_fail")).toMatchObject({
        status: "needs_review",
        autoRefundState: "manual_required",
        autoRefundBankFailed: true,
        refundId: "rfnd_bank_failed_1",
        staffAction: "refund_second_capture",
      });
      expect(snapshots.some((s) => s.severity === "high" && s.razorpayPaymentId === "pay_P2_fail")).toBe(true);
    });

    it("webhook redelivery of payment.captured after processed auto-refund → idempotent, still exactly ONE refund POST", async () => {
      const orderId = "ord_wh_replay_dedup";
      const gw = "order_gw_wh_replay";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = { ...capturedPaymentEntity(orderId, "pay_P2", gw), amount_refunded: 0 };
      const stub = makeGatewayStub({ pay_P2: p2Entity }, async () => ({ id: "rfnd_once", status: "processed" }));
      useGateway(stub);

      const first = await deliverWebhook(capturedEvent("evt_replay_1", orderId, "pay_P2", gw));
      // Different Razorpay event id (gateway retried capture notification under a new id)
      // AND same event id (standard redelivery):
      const redelivery = await deliverWebhook(capturedEvent("evt_replay_1", orderId, "pay_P2", gw));
      const secondEvent = await deliverWebhook(capturedEvent("evt_replay_2", orderId, "pay_P2", gw));

      expect(first.statusCode).toBe(200);
      expect(redelivery.statusCode).toBe(200);
      expect(secondEvent.statusCode).toBe(200);
      expect(stub.postRefund).toHaveBeenCalledTimes(1);
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });
    it("webhook payment.captured with gateway PENDING auto-refund → initiated response, refund_pending rows, coupon still reserved", async () => {
      const orderId = "ord_wh_foreign_pend";
      const gw = "order_gw_wh_pend";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = { ...capturedPaymentEntity(orderId, "pay_P2", gw), amount_refunded: 0 };
      const stub = makeGatewayStub({ pay_P2: p2Entity }, async () => ({ id: "rfnd_wh_pend_2", status: "pending" }));
      useGateway(stub);

      const out = await deliverWebhook(capturedEvent("evt_wh_foreign_pend", orderId, "pay_P2", gw));
      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ status: "second_capture_refund_initiated" });
      expect(docs.get("unmatched_payments/ump_term_pay_P2")).toMatchObject({
        status: "refund_pending",
        autoRefundState: "pending",
        refundId: "rfnd_wh_pend_2",
      });
      expect(docs.get("unmatched_payments/ump_evt_wh_foreign_pend")).toMatchObject({
        status: "refund_pending",
        reason: "second_capture_auto_refund_pending",
        refundId: "rfnd_wh_pend_2",
      });
      expect(docs.get(`orders/${orderId}`).status.code).toBe("PLACED");
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });

    it("webhook payment.captured when auto-refund POST fails → manual park rows (ump_term manual_required + event needs_review), HIGH alert, 200 ack", async () => {
      const orderId = "ord_wh_foreign_manual";
      const gw = "order_gw_wh_man";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      const p2Entity = { ...capturedPaymentEntity(orderId, "pay_P2", gw), amount_refunded: 0 };
      const stub = makeGatewayStub({ pay_P2: p2Entity }, async () => {
        throw new Error("socket hang up — raw transport text");
      });
      useGateway(stub);

      const out = await deliverWebhook(capturedEvent("evt_wh_foreign_man", orderId, "pay_P2", gw));
      expect(out.statusCode).toBe(200);
      expect(out.body).toEqual({ status: "second_capture_refund_queued" });
      expect(docs.get("unmatched_payments/ump_term_pay_P2")).toMatchObject({
        status: "needs_review",
        autoRefundAttempted: true,
        autoRefundState: "manual_required",
        staffAction: "refund_second_capture",
      });
      expect(docs.get("unmatched_payments/ump_evt_wh_foreign_man")).toMatchObject({
        status: "needs_review",
        reason: "second_capture_manual_refund",
        staffAction: "refund_second_capture",
      });
      expect(snapshots.some((s) => s.severity === "high" && s.razorpayPaymentId === "pay_P2")).toBe(true);
      expect(docs.get(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    });
  });

  describe("accounting / branch settlement statement safety", () => {
    it("refundedPaiseOf and summarizeSettlementOrders reflect only order money kept/refunded — no double deduction, never negative net", async () => {
      const orderId = "ord_settle_dup";
      const gw = "order_gw_settle";
      seedCompensatedOrder(orderId, "pay_P1", gw);
      // Give order proper capturedAt/scope fields for summarizeSettlementOrders.
      const orderDoc = docs.get(`orders/${orderId}`);
      orderDoc.payment.capturedAmountPaise = AMOUNT_PAISE;
      docs.set(`orders/${orderId}`, orderDoc);

      // P2 auto-refund happens in full (processed) — refund is on P2, NOT order P1.
      const stub = makeGatewayStub(
        {
          pay_P2_settle: {
            id: "pay_P2_settle",
            status: "captured",
            amount: AMOUNT_PAISE,
            order_id: gw,
          },
        },
        async () => ({ id: "rfnd_settle_P2", status: "processed" })
      );
      useGateway(stub);
      const res = await autoRefundSecondCapture({
        orderId,
        razorpayPaymentId: "pay_P2_settle",
        gateClaimPaymentId: "pay_P1",
        orderData: orderDoc,
        razorpayOrderId: gw,
      });
      expect(res.state).toBe("processed");

      const afterOrder = docs.get(`orders/${orderId}`);
      // Order already refunded its P1 capture (10000) — P2's separate 10000 refund is NOT
      // added to the order's refunded total (which would be 20000 on a 10000 capture).
      expect(refundedPaiseOf(afterOrder)).toBe(AMOUNT_PAISE);

      const scope = {
        branchId: "branch_dup_cap",
        startMs: orderDoc.settlementEffectiveAtMs - 60_000,
        endMs: orderDoc.settlementEffectiveAtMs + 60_000,
      };
      const summary = summarizeSettlementOrders([afterOrder], scope);
      expect(summary.onlineCollectedPaise).toBe(AMOUNT_PAISE);
      expect(summary.onlineRefundedPaise).toBe(AMOUNT_PAISE);
      expect(summary.onlineNetPaise).toBe(0); // never negative from a second-charge refund

      // And an order that KEPT its first capture (e.g. compensated gate for a prior intent but
      // P1 still retained on a later active order) also suffers zero deduction from P2's refund.
      const activeOrder = {
        ...afterOrder,
        refundStatus: "",
        refundId: null,
        refundAmount: 0,
        refundedTotalPaise: 0,
        refundLedger: {},
        settlementProcessedRefunds: {},
        payment: { ...afterOrder.payment, refundStatus: "" },
        status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
      };
      expect(refundedPaiseOf(activeOrder)).toBe(0);
      const summaryKept = summarizeSettlementOrders([activeOrder], scope);
      expect(summaryKept.onlineRefundedPaise).toBe(0);
      expect(summaryKept.onlineNetPaise).toBe(AMOUNT_PAISE);
    });
  });
});
