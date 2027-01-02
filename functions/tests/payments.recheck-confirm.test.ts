import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Verifies foreground recovery on `POST /payments/recheckPayment` (and
 * `recheckDraftPayment({ ..., confirmIfCaptured: true })`):
 *
 * When a customer returns after UPI / mobile redirect whose `verifyPayment` did
 * not complete AND webhooks are failing (e.g. 401), `recheckPayment` must:
 *  - validate amount, currency, intent, and order bindings;
 *  - confirm the order, mint delivery OTP, stamp paymentChannel, commit coupons,
 *    and push KOT via the shared guarded capture path;
 *  - compensate / park terminal or 86'd / mismatched captures safely;
 *  - remain replay-idempotent and preserve `{ outcome: "paid" }` so a payer is
 *    never allowed to pay twice;
 *  - keep default `confirmIfCaptured: false` callers read-only on `"paid"`.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.OTP_HMAC_SECRET = "test_otp_recheck_confirm";
  process.env.MOCK_PAYMENT_GATEWAY = "false";
  process.env.RAZORPAY_KEY_ID = "rzp_test_recheck_confirm";
  process.env.RAZORPAY_KEY_SECRET = "rzp_secret_recheck_confirm";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge: boolean }> = [];
  const snapshots: any[] = [];
  const kotPushedOrderIds: string[] = [];
  const refundPosts: Array<{ paymentId: string; body: any; key: string }> = [];
  const gatewayOrders: Record<string, any> = {};
  const gatewayPaymentsById: Record<string, any> = {};

  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const mergeMaps = (base: any, patch: any): any => {
    const out: any = isPlain(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === "object" && (v as any).__delete === true) {
        delete out[k];
      } else if (v && typeof v === "object" && typeof (v as any).__inc === "number") {
        out[k] = (Number(out[k]) || 0) + (v as any).__inc;
      } else if (isPlain(v) && !((v as any).__serverTs === true)) {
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
    writeLog.push({ path, data: clone(data), merge });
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
      collection: (sub: string) => collectionMock(`${path}/${sub}`),
    };
  };

  const collectionMock = (col: string): any => {
    const filters: Array<{ field: string; op: string; value: any }> = [];
    let limitN: number | null = null;
    let afterId: string | null = null;
    let orderedByName = false;
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return q;
      },
      orderBy: (f: any) => {
        if (f === "__name__" || typeof f === "string") orderedByName = true;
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
          .filter(([p]) => p.startsWith(`${col}/`) && p.indexOf("/", col.length + 1) === -1)
          .filter(([, d]) =>
            filters.every(({ field, op, value }) => {
              const actual = getByPath(d, field);
              if (op === "==") return actual === value;
              if (op === "in") return Array.isArray(value) && value.includes(actual);
              return false;
            })
          );
        if (orderedByName) {
          entries.sort(([a], [b]) => a.localeCompare(b));
        }
        if (afterId) {
          entries = entries.filter(([p]) => p.slice(col.length + 1) > afterId!);
        }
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
      get: async (ref: any) => ({
        exists: docs.has(ref.path),
        id: ref.id,
        ref,
        data: () => clone(docs.get(ref.path)),
      }),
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

  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "cust-token") return { uid: "cust_upi", role: "customer" };
    if (token === "other-token") return { uid: "cust_other", role: "customer" };
    throw new Error("invalid token");
  });

  const db: any = { collection: collectionMock, runTransaction };
  return {
    docs,
    writeLog,
    snapshots,
    kotPushedOrderIds,
    refundPosts,
    gatewayOrders,
    gatewayPaymentsById,
    verifyIdToken,
    db,
  };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: { send: vi.fn(async () => "msg_1") },
}));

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
      auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
      messaging: vi.fn(() => ({})),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: f,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => ({})),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      create: vi.fn(async () => ({ id: "rzp_unused" })),
      fetchPayments: vi.fn(async (rzpOrderId: string) => {
        const entry = h.gatewayOrders[rzpOrderId];
        if (entry instanceof Error) throw entry;
        return entry ?? { items: [] };
      }),
    },
    payments: {
      fetch: vi.fn(async (paymentId: string) => h.gatewayPaymentsById[paymentId]),
    },
  }),
  getRazorpayKeyId: () => "rzp_test_recheck_confirm",
}));

vi.mock("../src/modules/petpooja", () => ({
  pushOrderToPetpooja: vi.fn(async (orderId: string) => {
    const order = h.docs.get(`orders/${orderId}`);
    if (!order || order.petpoojaOrderId) return true;
    h.kotPushedOrderIds.push(orderId);
    h.docs.set(`orders/${orderId}`, {
      ...order,
      petpoojaStatus: "synced",
      petpoojaOrderId: `pp_${orderId}`,
    });
    return true;
  }),
  queueOrderForPetpoojaRetry: vi.fn(async () => true),
}));

import { app } from "../src/index";
import { recheckDraftPayment } from "../src/modules/payments/recheckPayment";
import { __setRefundPostForTests } from "../src/modules/payments/razorpay.service";

const CUSTOMER = "cust_upi";
const BRANCH = "branch_rc";
const STORE = "store_rc";
const COUPON = "BURGO50";

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function seedCheckoutOrder(
  orderId: string,
  over: Record<string, any> = {},
  options: { coupon?: boolean; inStock?: boolean } = {}
) {
  const gatewayOrderId = `rzp_${orderId}`;
  const intentId = `intent_${orderId}`;
  const nowMs = Date.now();
  h.docs.set(`branches/${BRANCH}`, {
    id: BRANCH,
    isOpen: true,
    packagingFee: 0,
    monthlyFee: 0,
  });
  h.docs.set(`stores/${STORE}`, { id: STORE, isOpen: true, partnerBranchId: BRANCH });
  h.docs.set("products/p_burger", {
    id: "p_burger",
    name: "Crispy Burger",
    price: 250,
    inStock: options.inStock !== false,
  });

  h.docs.set(`orders/${orderId}`, {
    id: orderId,
    orderId,
    customerId: CUSTOMER,
    userId: CUSTOMER,
    branchId: BRANCH,
    storeId: STORE,
    orderType: "delivery",
    fulfillment: "delivery",
    items: [{ id: "p_burger", productId: "p_burger", name: "Crispy Burger", price: 250, quantity: 2 }],
    pricing: {
      grandTotal: 500,
      discount: options.coupon ? 50 : 0,
      split: { branchTransferPaise: 50000 },
    },
    totals: { grandTotal: 500 },
    paymentMethod: "online",
    paymentStatus: "pending",
    payment: {
      method: "online",
      label: "Pay Online",
      status: "pending",
      razorpayOrderId: gatewayOrderId,
    },
    onlineDraft: {
      version: 1,
      source: "server_online_draft",
      orderId,
      customerId: CUSTOMER,
      attemptId: `att_${orderId}`,
      requestHash: "h1",
      paymentStarted: true,
      createdAtMs: nowMs - 180_000,
    },
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    createdAt: new Date(nowMs - 180_000).toISOString(),
    placedAt: new Date(nowMs - 180_000).toISOString(),
    ...(options.coupon ? { couponCode: COUPON, couponIntentId: intentId } : {}),
    ...over,
  });

  h.docs.set(`payment_intents/${intentId}`, {
    orderId,
    razorpayOrderId: gatewayOrderId,
    amountPaise: 50000,
    customerId: CUSTOMER,
    branchId: BRANCH,
    storeId: STORE,
    orderType: "delivery",
    pricing: { grandTotal: 500, split: { branchTransferPaise: 50000 } },
    createdAtMs: nowMs - 170_000,
    expiresAtMs: nowMs + 86_400_000,
    ...(options.coupon
      ? {
          couponSlot: {
            slotId: orderId,
            orderId,
            gatewayOrderId,
            version: 1,
            code: COUPON,
            customerId: CUSTOMER,
          },
        }
      : {}),
  });

  if (options.coupon) {
    const exp = nowMs + 86_400_000;
    h.docs.set(`coupons/${COUPON}`, {
      code: COUPON,
      type: "flat",
      value: 50,
      minOrderAmount: 100,
      active: true,
      maxUses: 10,
      maxUsesPerCustomer: 1,
    });
    h.docs.set(`coupon_stats/${COUPON}`, {
      code: COUPON,
      committed: 0,
      reservations: { [orderId]: { expiresAtMs: exp, held: true } },
    });
    h.docs.set(`coupon_customer_usage/${COUPON}__${CUSTOMER}`, {
      code: COUPON,
      customerId: CUSTOMER,
      committed: 0,
      reservations: { [orderId]: { expiresAtMs: exp, held: true } },
    });
    h.docs.set(`coupon_redemptions/${orderId}`, {
      code: COUPON,
      orderId,
      customerId: CUSTOMER,
      branchId: BRANCH,
      discount: 50,
      status: "reserved",
      paymentIntentId: intentId,
      gatewayOrderId,
      version: 1,
      reservedAtMs: nowMs - 170_000,
      expiresAtMs: exp,
    });
    h.docs.set(`coupon_obligations/${orderId}`, {
      code: COUPON,
      orderId,
      customerId: CUSTOMER,
      paymentIntentId: intentId,
      gatewayOrderId,
      slotId: orderId,
      version: 1,
      status: "pending",
      createdAtMs: nowMs - 170_000,
    });
    h.docs.set(`coupon_gateway_bindings/${gatewayOrderId}`, {
      slotId: orderId,
      orderId,
      gatewayOrderId,
      version: 1,
      code: COUPON,
      customerId: CUSTOMER,
    });
  }
  return gatewayOrderId;
}

beforeEach(() => {
  h.docs.clear();
  h.writeLog.length = 0;
  h.snapshots.length = 0;
  h.kotPushedOrderIds.length = 0;
  h.refundPosts.length = 0;
  for (const key of Object.keys(h.gatewayOrders)) delete h.gatewayOrders[key];
  for (const key of Object.keys(h.gatewayPaymentsById)) delete h.gatewayPaymentsById[key];
  h.docs.set(`users/${CUSTOMER}`, { active: true });
  h.docs.set("users/cust_other", { active: true });
  __setRefundPostForTests(async (paymentId, body, key) => {
    h.refundPosts.push({ paymentId, body, key });
    return {
      id: `rfnd_${paymentId}`,
      payment_id: paymentId,
      amount: body.amount ?? 50000,
      status: "processed",
    };
  });
});

afterEach(() => {
  __setRefundPostForTests(null);
});

describe("recheckPayment confirmation recovery (dropped verify + dead webhook)", () => {
  it("POST /payments/recheckPayment confirms captured draft, mints OTP, commits coupon, and pushes KOT", async () => {
    const gwOrderId = seedCheckoutOrder("ord_route_confirm", {}, { coupon: true });
    h.gatewayOrders[gwOrderId] = {
      items: [
        {
          id: "pay_route_1",
          order_id: gwOrderId,
          status: "captured",
          amount: 50000,
          currency: "INR",
          created_at: Math.floor((Date.now() - 60_000) / 1000),
          notes: { orderId: "ord_route_confirm" },
        },
      ],
    };

    const res = await fetch(`${baseUrl}/payments/recheckPayment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer cust-token",
      },
      body: JSON.stringify({ orderId: "ord_route_confirm" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "paid", orderId: "ord_route_confirm" });

    const order = h.docs.get("orders/ord_route_confirm");
    expect(order.status.code).toBe("CONFIRMED");
    expect(order.paymentStatus).toBe("completed");
    expect(order.paymentChannel).toBe("razorpay");
    expect(order.payment.razorpayPaymentId).toBe("pay_route_1");
    expect(order.payment.capturedAmountPaise).toBe(50000);
    expect(typeof order.deliveryOtpHash).toBe("string");
    expect(order.deliveryOtpHash.length).toBeGreaterThan(10);
    expect(h.kotPushedOrderIds).toEqual(["ord_route_confirm"]);
    expect(h.docs.get("payment_captures/pay_route_1")?.orderId).toBe("ord_route_confirm");
    expect(h.docs.get("coupon_redemptions/ord_route_confirm")?.status).toBe("committed");
    expect(h.docs.get(`coupon_stats/${COUPON}`)?.committed).toBe(1);

    // Replay on POST /payments/recheckPayment is completely idempotent (no 2nd KOT push).
    const replay = await fetch(`${baseUrl}/payments/recheckPayment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer cust-token",
      },
      body: JSON.stringify({ orderId: "ord_route_confirm" }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "paid", orderId: "ord_route_confirm" });
    expect(h.kotPushedOrderIds).toEqual(["ord_route_confirm"]);
  });

  it("refuses confirmation and parks discrepancy on amount mismatch, while still returning paid", async () => {
    const gwOrderId = seedCheckoutOrder("ord_amt_mismatch");
    h.gatewayOrders[gwOrderId] = {
      items: [
        {
          id: "pay_cheap",
          order_id: gwOrderId,
          status: "captured",
          amount: 100, // ₹1 vs ₹500 order
          currency: "INR",
        },
      ],
    };

    const res = await recheckDraftPayment({
      db: h.db,
      customerId: CUSTOMER,
      internalOrderId: "ord_amt_mismatch",
      confirmIfCaptured: true,
    });
    expect(res).toEqual({ outcome: "paid", orderId: "ord_amt_mismatch" });

    const order = h.docs.get("orders/ord_amt_mismatch");
    expect(order.status.code).toBe("PLACED");
    expect(order.paymentStatus).toBe("pending");
    expect(order.paymentChannel).toBeUndefined();
    expect(order.reconciliation).toMatchObject({
      state: "payment_review",
      reason: "confirm_amount_mismatch",
      razorpayPaymentId: "pay_cheap",
    });
    expect(h.docs.get("payment_discrepancies/dis_ord_amt_mismatch_pay_cheap")).toMatchObject({
      orderId: "ord_amt_mismatch",
      reason: "AMOUNT_MISMATCH",
      expectedPaise: 50000,
      actualPaise: 100,
    });
    expect(h.kotPushedOrderIds).toEqual([]);
  });

  it("compensates 86'd items via refund gate without confirming or KOTing", async () => {
    const gwOrderId = seedCheckoutOrder("ord_86d", {}, { coupon: true, inStock: false });
    h.gatewayOrders[gwOrderId] = {
      items: [
        {
          id: "pay_86d",
          order_id: gwOrderId,
          status: "captured",
          amount: 50000,
          currency: "INR",
        },
      ],
    };

    const res = await recheckDraftPayment({
      db: h.db,
      customerId: CUSTOMER,
      internalOrderId: "ord_86d",
      confirmIfCaptured: true,
    });
    expect(res).toEqual({ outcome: "paid", orderId: "ord_86d" });

    const order = h.docs.get("orders/ord_86d");
    expect(order.status.code).toBe("PLACED");
    expect(order.captureFulfillmentState).toBe("refunded");
    expect(h.refundPosts).toHaveLength(1);
    expect(h.refundPosts[0].paymentId).toBe("pay_86d");
    expect(h.kotPushedOrderIds).toEqual([]);
    expect(h.docs.get("coupon_redemptions/ord_86d")?.status).toBe("released");
  });

  it("triggers late-capture auto-refund when order expired cancelled before capture recovery", async () => {
    const gwOrderId = seedCheckoutOrder("ord_cancelled_late", {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      cancellationOrigin: "expiry_sweep",
      cancellationReason: "payment_not_completed",
    });
    h.gatewayOrders[gwOrderId] = {
      items: [
        {
          id: "pay_late_1",
          order_id: gwOrderId,
          status: "captured",
          amount: 50000,
          currency: "INR",
        },
      ],
    };

    const res = await recheckDraftPayment({
      db: h.db,
      customerId: CUSTOMER,
      internalOrderId: "ord_cancelled_late",
      confirmIfCaptured: true,
    });
    expect(res).toEqual({ outcome: "paid", orderId: "ord_cancelled_late" });

    const order = h.docs.get("orders/ord_cancelled_late");
    expect(order.status.code).toBe("CANCELLED");
    expect(h.refundPosts).toHaveLength(1);
    expect(h.refundPosts[0].paymentId).toBe("pay_late_1");
    expect(h.docs.get("unmatched_payments/ump_term_pay_late_1")).toMatchObject({
      orderId: "ord_cancelled_late",
      status: "auto_refunded",
    });
    expect(h.kotPushedOrderIds).toEqual([]);
  });

  it("keeps default confirmIfCaptured=false strictly read-only on captured payment", async () => {
    const gwOrderId = seedCheckoutOrder("ord_ro");
    h.gatewayOrders[gwOrderId] = {
      items: [{ id: "pay_ro", order_id: gwOrderId, status: "captured", amount: 50000 }],
    };

    const writesBefore = h.writeLog.length;
    const res = await recheckDraftPayment({
      db: h.db,
      customerId: CUSTOMER,
      internalOrderId: "ord_ro",
    });
    expect(res).toEqual({ outcome: "paid", orderId: "ord_ro" });
    expect(h.writeLog.length).toBe(writesBefore);
    expect(h.docs.get("orders/ord_ro").status.code).toBe("PLACED");
  });

  it("enforces ownership on HTTP POST /payments/recheckPayment", async () => {
    const gwOrderId = seedCheckoutOrder("ord_other_cust");
    h.gatewayOrders[gwOrderId] = {
      items: [{ id: "pay_other", order_id: gwOrderId, status: "captured", amount: 50000 }],
    };

    const res = await fetch(`${baseUrl}/payments/recheckPayment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer other-token",
      },
      body: JSON.stringify({ orderId: "ord_other_cust" }),
    });
    expect(res.status).toBe(403);
    expect(h.docs.get("orders/ord_other_cust").status.code).toBe("PLACED");
  });
});
