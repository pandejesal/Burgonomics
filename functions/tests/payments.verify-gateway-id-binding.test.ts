import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F3 — verifyPayment when the client dropped internalOrderId (draft superseded).
 *
 * `paymentsService.verify` posts `orderId: internalOrderId ?? result.orderId`.
 * When local internalOrderId was dropped, `orderId` carries the RAZORPAY gateway
 * order id (identical to `razorpayOrderId`) or is omitted. Once signature HMAC
 * and the server-written payment intent for `razorpayOrderId` are verified,
 * the server must resolve `orderId` from `intent.orderId` — never from an
 * unverified body claim — and still reject a DIFFERENT explicit internal id.
 */
const { mockDb, docs, control, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_verify_gw_id";
  const docs = new Map<string, any>();
  const snapshots: any[] = [];
  const control = { payment: null as any, mintCounter: 0 };

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    const next =
      merge && existing && typeof existing === "object" && typeof data === "object"
        ? { ...existing, ...data }
        : { ...data };
    docs.set(path, next);
  };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => (docs.has(path) ? JSON.parse(JSON.stringify(docs.get(path))) : undefined),
        ref: docRef(col, id),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error("ALREADY_EXISTS");
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
    };
  };
  const matches = (data: any, field: string, value: any) => {
    const nested = field.split(".").reduce((o: any, k) => (o == null ? undefined : o[k]), data);
    return nested === value;
  };
  const mockDb: any = {
    collection: (col: string) => {
      const filters: Array<[string, any]> = [];
      const q: any = {
        where: (f: string, _op: string, v: any) => {
          filters.push([f, v]);
          return q;
        },
        limit: () => q,
        get: async () => {
          const found = [...docs.entries()]
            .filter(([p]) => p.startsWith(`${col}/`))
            .filter(([, d]) => filters.every(([f, v]) => matches(d, f, v)))
            .map(([p, d]) => {
              const id = p.slice(col.length + 1);
              return { id, ref: docRef(col, id), data: () => JSON.parse(JSON.stringify(d)) };
            });
          return { empty: found.length === 0, docs: found };
        },
        doc: (id: string) => docRef(col, id),
      };
      return q;
    },
    runTransaction: vi.fn(async (fn: any) => {
      const writes: Array<{ path: string; data: any; merge: boolean }> = [];
      const result = await fn({
        get: async (ref: any) => ({
          exists: docs.has(ref.path),
          data: () => (docs.has(ref.path) ? JSON.parse(JSON.stringify(docs.get(ref.path))) : undefined),
          ref,
        }),
        set: (ref: any, data: any, opts?: any) => writes.push({ path: ref.path, data, merge: !!opts?.merge }),
        update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
      });
      for (const w of writes) applyWrite(w.path, w.data, w.merge);
      return result;
    }),
  };
  return { mockDb, docs, control, snapshots };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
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
      create: vi.fn(async (args: any) => {
        control.mintCounter += 1;
        return {
          id: `order_gwbind_${control.mintCounter}`,
          amount: args.amount,
          currency: args.currency,
          notes: args.notes,
        };
      }),
      fetchPayments: vi.fn(async () => ({ items: [] })),
    },
    payments: {
      fetch: vi.fn(async () => control.payment),
    },
  }),
  getRazorpayKeyId: () => "rzp_test_gwbind",
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (s: any) => {
      snapshots.push(s);
      return "snap_1";
    }),
  };
});

import {
  createPaymentOrder,
  verifyPayment,
  __setPaymentsFetchForTests,
} from "../src/modules/payments/razorpay.service";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const SECRET = "gwbind_secret";
const OWNER = "cust_gwbind_owner";
const sign = (razorpayOrderId: string, razorpayPaymentId: string) =>
  computeHmacSha256(`${razorpayOrderId}|${razorpayPaymentId}`, SECRET);

const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 250, unitPrice: 250, quantity: 1 }];

const seedOrder = (orderId: string) => {
  docs.set(`orders/${orderId}`, serverOnlineDraft({
    id: orderId,
    orderId,
    customerId: OWNER,
    userId: OWNER,
    branchId: "branch_a",
    storeId: "store_a",
    orderType: "takeaway",
    fulfillment: "takeaway",
    fulfillmentType: "takeaway",
    items: ITEMS,
    pricing: { grandTotal: 250 },
  }));
};

const livePayment = (over: Record<string, any> = {}) => ({
  id: "pay_gwbind_1",
  order_id: "order_gwbind_1",
  amount: 25000,
  currency: "INR",
  status: "captured",
  ...over,
});

/** Exact HTTP body shape `paymentsService.verify` posts when internalOrderId is unknown. */
const clientVerifyBody = (gatewayOrderId: string, paymentId: string) => ({
  orderId: gatewayOrderId,
  razorpayOrderId: gatewayOrderId,
  razorpayPaymentId: paymentId,
  razorpaySignature: sign(gatewayOrderId, paymentId),
  paymentId,
  signature: sign(gatewayOrderId, paymentId),
  method: "upi",
});

describe("verifyPayment resolves internal order from verified intent when orderId is gateway id / omitted (F3)", () => {
  const prevMock = config.mock.paymentGateway;
  const prevSecret = config.razorpay.keySecret;
  const prevKeyId = config.razorpay.keyId;

  beforeEach(() => {
    docs.clear();
    snapshots.length = 0;
    control.mintCounter = 0;
    control.payment = null;
    config.mock.paymentGateway = false;
    config.razorpay.keyId = "rzp_test_gwbind";
    config.razorpay.keySecret = SECRET;
    docs.set("branches/branch_a", {
      id: "branch_a",
      name: "Branch A",
      isOpen: true,
      isAcceptingOrders: true,
      pricing: { packagingFee: 0, deliveryFee: 0, taxRate: 0 },
      items: [],
    });
    docs.set("stores/store_a", openStorefront("branch_a"));
    docs.set("products/p1", { id: "p1", name: "Burger", price: 250, inStock: true, customizations: [] });
  });

  afterEach(() => {
    config.mock.paymentGateway = prevMock;
    config.razorpay.keyId = prevKeyId;
    config.razorpay.keySecret = prevSecret;
    __setPaymentsFetchForTests(null);
  });

  it("confirms the REAL captured internal order when client posts orderId === razorpayOrderId (client-shaped body)", async () => {
    seedOrder("ord_gwbind_real_1");
    const created: any = await createPaymentOrder({
      orderId: "ord_gwbind_real_1",
      items: ITEMS as any,
      branchId: "branch_a",
      orderType: "takeaway",
      customerId: OWNER,
      idempotencyKey: "idem_gwbind_1",
    });
    control.payment = livePayment({
      id: "pay_gwbind_1",
      order_id: created.razorpayOrderId,
      amount: created.amountPaise,
      notes: { orderId: "ord_gwbind_real_1" },
    });
    __setPaymentsFetchForTests(async () => control.payment);

    const res: any = await verifyPayment(
      clientVerifyBody(created.razorpayOrderId, "pay_gwbind_1") as any,
      { uid: OWNER },
    );
    expect(res.success).toBe(true);
    expect(res.confirmedOrderId).toBe("ord_gwbind_real_1");
    const confirmed = docs.get("orders/ord_gwbind_real_1");
    expect(confirmed.paymentStatus).toBe("completed");
    expect(confirmed.status.code).toBe("CONFIRMED");
    expect(confirmed.payment.razorpayPaymentId).toBe("pay_gwbind_1");
  });

  it("confirms the internal order from the verified intent when orderId is omitted entirely", async () => {
    seedOrder("ord_gwbind_real_2");
    const created: any = await createPaymentOrder({
      orderId: "ord_gwbind_real_2",
      items: ITEMS as any,
      branchId: "branch_a",
      orderType: "takeaway",
      customerId: OWNER,
      idempotencyKey: "idem_gwbind_2",
    });
    control.payment = livePayment({
      id: "pay_gwbind_2",
      order_id: created.razorpayOrderId,
      amount: created.amountPaise,
      notes: { orderId: "ord_gwbind_real_2" },
    });
    __setPaymentsFetchForTests(async () => control.payment);

    const { orderId: _omit, ...withoutOrderId } = clientVerifyBody(created.razorpayOrderId, "pay_gwbind_2");
    const res: any = await verifyPayment(withoutOrderId as any, { uid: OWNER });
    expect(res.success).toBe(true);
    expect(res.confirmedOrderId).toBe("ord_gwbind_real_2");
    expect(docs.get("orders/ord_gwbind_real_2").paymentStatus).toBe("completed");
  });

  it("still rejects ORDER_MISMATCH when a DIFFERENT explicit internal orderId is supplied", async () => {
    seedOrder("ord_gwbind_real_3");
    seedOrder("ord_gwbind_other_3");
    const created: any = await createPaymentOrder({
      orderId: "ord_gwbind_real_3",
      items: ITEMS as any,
      branchId: "branch_a",
      orderType: "takeaway",
      customerId: OWNER,
      idempotencyKey: "idem_gwbind_3",
    });
    control.payment = livePayment({
      id: "pay_gwbind_3",
      order_id: created.razorpayOrderId,
      amount: created.amountPaise,
      notes: { orderId: "ord_gwbind_real_3" },
    });
    __setPaymentsFetchForTests(async () => control.payment);

    await expect(verifyPayment(
      { ...clientVerifyBody(created.razorpayOrderId, "pay_gwbind_3"), orderId: "ord_gwbind_other_3" } as any,
      { uid: OWNER },
    )).rejects.toMatchObject({ statusCode: 409, code: "ORDER_MISMATCH" });
    expect(docs.get("orders/ord_gwbind_other_3").paymentStatus).toBe("pending");
    expect(docs.get("orders/ord_gwbind_real_3").paymentStatus).toBe("pending");
  });

  it("never invents a binding from a client orderId===razorpayOrderId claim when no durable intent exists", async () => {
    seedOrder("ord_gwbind_ghost_4");
    const ghostGateway = "order_orphan_gwbind_4";
    control.payment = livePayment({
      id: "pay_gwbind_4",
      order_id: ghostGateway,
      amount: 25000,
      notes: { orderId: "ord_gwbind_ghost_4" },
    });
    __setPaymentsFetchForTests(async () => control.payment);

    await expect(verifyPayment(
      clientVerifyBody(ghostGateway, "pay_gwbind_4") as any,
      { uid: OWNER },
    )).rejects.toMatchObject({ statusCode: 409, code: "ORDER_MISMATCH" });
    expect(docs.get("orders/ord_gwbind_ghost_4").paymentStatus).toBe("pending");
  });

  it("still refuses an invalid signature before resolving the intent binding", async () => {
    seedOrder("ord_gwbind_sig_5");
    const created: any = await createPaymentOrder({
      orderId: "ord_gwbind_sig_5",
      items: ITEMS as any,
      branchId: "branch_a",
      orderType: "takeaway",
      customerId: OWNER,
      idempotencyKey: "idem_gwbind_5",
    });
    await expect(verifyPayment(
      { ...clientVerifyBody(created.razorpayOrderId, "pay_bad_sig_5"), razorpaySignature: "forged" } as any,
      { uid: OWNER },
    )).rejects.toMatchObject({ statusCode: 401, code: "INVALID_SIGNATURE" });
    expect(docs.get("orders/ord_gwbind_sig_5").paymentStatus).toBe("pending");
  });
});
