import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: rebinding an expired/spent delivery quote to an open online
 * draft used to write the fresh `deliveryQuoteId` on the order but return (and
 * keep stored) `attempt.receipt` priced with the OLD courier fare. The draft
 * screen then quoted e.g. Rs 30 delivery while `createPaymentOrder` charged
 * the fresh Rs 70 fare. The rebind must re-price, persist and return one
 * self-consistent bill inside its single transaction.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => value === undefined ? undefined : structuredClone(value);
  const apply = (path: string, data: any, merge = false) =>
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id, path,
      get: async () => ({ exists: docs.has(path), id, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) throw new Error("already exists");
        apply(path, data);
      },
    };
  };
  const collection = (name: string) => ({
    doc: (id: string) => ({ ...ref(name, id), collection: (child: string) => collection(`${name}/${id}/${child}`) }),
  });
  let tail: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection,
    runTransaction: (callback: (tx: any) => Promise<any>) => {
      const run = tail.then(async () => {
        const pending: Array<() => void> = [];
        let wrote = false;
        const result = await callback({
          get: async (reference: any) => {
            if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
            return reference.get();
          },
          set: (reference: any, data: any, options?: { merge?: boolean }) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, options?.merge));
          },
          create: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => {
              if (docs.has(reference.path)) throw new Error("already exists");
              apply(reference.path, data);
            });
          },
          update: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, true));
          },
        });
        for (const write of pending) write();
        return result;
      });
      tail = run.catch(() => undefined);
      return run;
    },
  };
  const gatewayCreate = vi.fn(async () => ({ id: "rzp_order_rebind_receipt" }));
  return { docs, db, gatewayCreate };
});
vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = { serverTimestamp: () => "SERVER_TS", increment: (n: number) => n, arrayUnion: (v: any) => [v], delete: () => "DELETE" };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }],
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
  getRazorpayClient: () => ({ orders: { create: h.gatewayCreate } }),
  getRazorpayKeyId: () => "rzp_live_unittest",
}));

import { assertServerOnlineDraft, createOnlineDraft } from "../src/modules/orders/createOnlineDraft";
import { handleCreateOnlineDraft } from "../src/modules/orders/createOnlineDraftRoute";
import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const CUSTOMER = "customer_rebind_receipt";
const ORDER = "ord_rebind_receipt_1";
const ATTEMPT = "attempt_rebind_receipt_1";
const QA = "dfq_quote_a_30";
const QB = "dfq_quote_b_70";

function request(extra: Record<string, any> = {}) {
  return {
    orderId: ORDER,
    attemptId: ATTEMPT,
    storeId: "s1",
    orderType: "delivery" as const,
    addressId: "addr_1",
    deliveryQuoteId: QA,
    // Two Rs 100 burgers clear the Rs 149 delivery minimum.
    items: [{ productId: "p1", quantity: 2 }],
    ...extra,
  };
}

function seedQuote(id: string, extra: Record<string, any> = {}) {
  h.docs.set(`delivery_fee_quotes/${id}`, {
    uid: CUSTOMER,
    branchId: "branch_a",
    storeId: "s1",
    dropLat: 21.2,
    dropLng: 72.8,
    fee: 30,
    provider: "borzo",
    providerQuoteId: null,
    createdAtMs: Date.now(),
    expiresAt: Date.now() + 600_000,
    usedByOrderId: null,
    ...extra,
  });
}

function attemptDoc() {
  for (const [path, data] of h.docs) {
    if (path.startsWith("online_checkout_attempts/")) return data;
  }
  return undefined;
}

function pay() {
  return createPaymentOrder({ orderId: ORDER, customerId: CUSTOMER, orderType: "delivery", items: [] });
}

beforeEach(() => {
  h.docs.clear();
  h.gatewayCreate.mockClear();
  config.mock.paymentGateway = false;
  config.razorpay.keyId = "rzp_live_unittest";
  config.razorpay.keySecret = "live_secret_unittest";
  h.docs.set("branches/branch_a", { name: "Surat", packagingFee: 15 });
  h.docs.set("products/p1", { name: "Burger", branchId: "branch_a", price: 100, inStock: true });
  h.docs.set("stores/s1", { id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true, pickupEtaMinutes: 17, etaMinutes: 45 });
  h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8, line1: "1 Main" });
  seedQuote(QA, { fee: 30 });
});

describe("online draft quote rebind receipt consistency", () => {
  it("re-prices the receipt from Rs 30 to Rs 70 fare, persists it, and payment charges that exact receipt", async () => {
    const first = await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QA }));
    expect(first.replayed).toBe(false);
    expect(first.totals.deliveryFee).toBe(30);
    // 200 food + 10 GST + 15 packaging + 0.75 GST + 30 courier = 255.75.
    expect(first.amountPaise).toBe(25575);

    // Original quote expires; customer fetches a fresh Rs 70 quote and retries.
    h.docs.set(`delivery_fee_quotes/${QA}`, { ...h.docs.get(`delivery_fee_quotes/${QA}`), expiresAt: 1 });
    seedQuote(QB, { fee: 70 });

    const rebound = await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }));
    expect(rebound.replayed).toBe(true);
    expect(rebound.orderId).toBe(ORDER);
    expect(rebound.attemptId).toBe(ATTEMPT);
    expect(rebound.totals.deliveryFee).toBe(70);
    expect(Math.round((rebound.totals.grandTotal - first.totals.grandTotal) * 100)).toBe(4000);
    expect(rebound.amountPaise).toBe(first.amountPaise + 4000);
    expect(rebound.amountPaise).toBe(29575);

    // Stored order doc is self-consistent before payment intent runs.
    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.deliveryQuoteId).toBe(QB);
    expect(order.pricing.deliveryFee).toBe(70);
    expect(order.pricing.grandTotal).toBe(rebound.totals.grandTotal);
    expect(order.totals.grandTotal).toBe(rebound.totals.grandTotal);
    expect(order.deliveryFee).toBe(70);
    expect(order.total).toBe(rebound.totals.grandTotal);
    expect(Math.round(Number(order.pricing.grandTotal) * 100)).toBe(rebound.amountPaise);
    expect(order.onlineDraftReceipt.amountPaise).toBe(rebound.amountPaise);
    expect(order.onlineDraftReceipt.totals).toEqual(rebound.totals);
    expect(attemptDoc()?.receipt?.amountPaise).toBe(rebound.amountPaise);
    expect(() => assertServerOnlineDraft(order, ORDER, CUSTOMER)).not.toThrow();

    // Old quote claim released, fresh quote claimed by this order.
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBeNull();
    expect(h.docs.get(`delivery_fee_quotes/${QB}`).usedByOrderId).toBe(ORDER);

    // A subsequent identical retry is a pure replay of the UPDATED receipt.
    const replay = await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }));
    expect(replay).toMatchObject({ replayed: true, amountPaise: rebound.amountPaise, totals: rebound.totals });

    // createPaymentOrder binds order's deliveryQuoteId (QB) and charges the SAME amount.
    const payment = await pay();
    expect(payment.amountPaise).toBe(rebound.amountPaise);
    expect(h.gatewayCreate).toHaveBeenCalledTimes(1);
    expect(h.gatewayCreate.mock.calls[0][0]).toMatchObject({ amount: rebound.amountPaise });
  });

  it("keeps receipt totals unchanged when the fresh quote has the same Rs 30 fee", async () => {
    const first = await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QA }));
    expect(first.totals.deliveryFee).toBe(30);

    h.docs.set(`delivery_fee_quotes/${QA}`, { ...h.docs.get(`delivery_fee_quotes/${QA}`), expiresAt: 1 });
    seedQuote(QB, { fee: 30 });

    const rebound = await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }));
    expect(rebound.replayed).toBe(true);
    expect(rebound.totals).toEqual(first.totals);
    expect(rebound.amountPaise).toBe(first.amountPaise);
    expect(rebound.totals.deliveryFee).toBe(30);

    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.deliveryQuoteId).toBe(QB);
    expect(order.onlineDraftReceipt.amountPaise).toBe(first.amountPaise);
    expect(order.pricing.grandTotal).toBe(first.totals.grandTotal);
    expect(() => assertServerOnlineDraft(order, ORDER, CUSTOMER)).not.toThrow();

    const payment = await pay();
    expect(payment.amountPaise).toBe(first.amountPaise);
  });

  it("refuses closed store or sibling-flag 86'd / cross-branch items during quote rebind, and refreshes item prices when catalog moved", async () => {
    await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QA }));
    h.docs.set(`delivery_fee_quotes/${QA}`, { ...h.docs.get(`delivery_fee_quotes/${QA}`), expiresAt: 1 });
    seedQuote(QB, { fee: 45 });

    // Closed storefront must refuse rebind.
    h.docs.set("stores/s1", { ...h.docs.get("stores/s1"), isOpen: false });
    await expect(createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }))).rejects.toMatchObject({
      statusCode: 409,
    });
    h.docs.set("stores/s1", { ...h.docs.get("stores/s1"), isOpen: true });

    // Sibling-flag 86 (`inStock: true, isAvailable: false`) must refuse rebind.
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), inStock: true, isAvailable: false });
    await expect(createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }))).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });

    // Cross-branch item must refuse rebind.
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), isAvailable: true, branchId: "branch_other" });
    await expect(createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }))).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });

    // Price change updates order.items[].unitPrice & price and keeps draft binding hash valid.
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), branchId: "branch_a", price: 120 });
    const rebound = await createOnlineDraft(CUSTOMER, request({ deliveryQuoteId: QB }));
    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.items[0].unitPrice).toBe(120);
    expect(order.items[0].price).toBe(120);
    expect(order.pricing.foodSubtotal).toBe(240);
    expect(rebound.totals.foodSubtotal).toBe(240);
    expect(() => assertServerOnlineDraft(order, ORDER, CUSTOMER)).not.toThrow();
  });

  it("rethrows non-transient errors so the route responds 500 instead of 503", async () => {
    const origRunTx = h.db.runTransaction;
    h.db.runTransaction = () => {
      throw new TypeError("deterministic crash");
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const status = vi.fn().mockReturnThis();
      const json = vi.fn();
      await handleCreateOnlineDraft(
        { user: { uid: CUSTOMER }, body: request({ deliveryQuoteId: QA }) } as any,
        { status, json } as any
      );
      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: "ONLINE_DRAFT_FAILED" }));
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      h.db.runTransaction = origRunTx;
    }
  });
});
