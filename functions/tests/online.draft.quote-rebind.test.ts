import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P2 regression: a courier quote lives ~10 minutes while the online draft and
 * its attempt live much longer. Retrying the SAME draft with a FRESH quote
 * after the original expired must rebind it (re-validating owner, branch, drop
 * pin, expiry and single use) instead of answering 409 IDEMPOTENCY_CONFLICT.
 * Everything else must stay frozen: a changed basket/address/branch is still a
 * conflict, a quote for another checkout is still refused, and an unchanged
 * retry is still a pure replay.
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
  const gatewayCreate = vi.fn(async () => ({ id: "rzp_order_quote_rebind" }));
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

import { assertServerOnlineDraft } from "../src/modules/orders/createOnlineDraft";
import { handleCreateOnlineDraft } from "../src/modules/orders/createOnlineDraftRoute";
import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const CUSTOMER = "customer_quote_rebind";
const OTHER = "customer_someone_else";
const ORDER = "ord_quote_rebind_1";
const ATTEMPT = "attempt_quote_rebind_1";
const Q1 = "dfq_original_quote_1";
const Q2 = "dfq_fresh_quote_2";

function request(extra: Record<string, any> = {}) {
  return {
    orderId: ORDER,
    attemptId: ATTEMPT,
    storeId: "s1",
    orderType: "delivery" as const,
    addressId: "addr_1",
    deliveryQuoteId: Q1,
    // Two burgers clear the Rs 149 delivery minimum.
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
    fee: 50,
    provider: "borzo",
    providerQuoteId: null,
    createdAtMs: Date.now(),
    expiresAt: Date.now() + 600_000,
    usedByOrderId: null,
    ...extra,
  });
}

async function create(body: unknown = request()) {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn();
  await handleCreateOnlineDraft(
    { user: { uid: CUSTOMER }, body } as any,
    { status, json } as any,
  );
  return { status, json, code: json.mock.calls[0]?.[0]?.code };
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
  seedQuote(Q1);
});

describe("online draft delivery-quote rebind", () => {
  it("rebinds a fresh quote to the same draft after the original quote expired", async () => {
    const first = await create();
    expect(first.status).toHaveBeenCalledWith(201);
    // The courier quote is now past its TTL; the draft is not.
    h.docs.set(`delivery_fee_quotes/${Q1}`, { ...h.docs.get(`delivery_fee_quotes/${Q1}`), expiresAt: 1 });
    seedQuote(Q2, { fee: 65 });

    const retry = await create(request({ deliveryQuoteId: Q2 }));
    expect(retry.status).toHaveBeenCalledWith(200);
    expect(retry.json.mock.calls[0][0]).toMatchObject({ orderId: ORDER, replayed: true });

    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.deliveryQuoteId).toBe(Q2);
    // The order still satisfies the payment gate's draft proof.
    expect(() => assertServerOnlineDraft(order, ORDER, CUSTOMER)).not.toThrow();
    expect(h.docs.get(`delivery_fee_quotes/${Q1}`).usedByOrderId).toBeNull();
    expect(h.docs.get(`delivery_fee_quotes/${Q2}`).usedByOrderId).toBe(ORDER);

    // A second identical retry is now a pure replay.
    const replay = await create(request({ deliveryQuoteId: Q2 }));
    expect(replay.status).toHaveBeenCalledWith(200);
    expect(h.docs.get(`orders/${ORDER}`)).toEqual(order);

    // Payment prices the rebound quote: 200 food + 10 GST + 15 packaging +
    // 0.75 GST + 65 courier = 290.75.
    await expect(pay()).resolves.toMatchObject({ amountPaise: 29075 });
  });

  it("still refuses an expired or already-spent replacement quote", async () => {
    await create();
    h.docs.set(`delivery_fee_quotes/${Q1}`, { ...h.docs.get(`delivery_fee_quotes/${Q1}`), expiresAt: 1 });
    seedQuote("dfq_expired", { expiresAt: 1 });
    seedQuote("dfq_spent", { usedByOrderId: "other_order" });

    const expired = await create(request({ deliveryQuoteId: "dfq_expired" }));
    expect(expired.status).toHaveBeenCalledWith(409);
    expect(expired.code).toBe("DELIVERY_QUOTE_EXPIRED");
    const spent = await create(request({ deliveryQuoteId: "dfq_spent" }));
    expect(spent.status).toHaveBeenCalledWith(409);
    expect(spent.code).toBe("DELIVERY_QUOTE_EXPIRED");

    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(Q1);
    expect(h.docs.get("delivery_fee_quotes/dfq_expired").usedByOrderId).toBeNull();
    expect(h.docs.get("delivery_fee_quotes/dfq_spent").usedByOrderId).toBe("other_order");
    // The stale quote the draft still names is refused at payment.
    await expect(pay()).rejects.toMatchObject({ code: "DELIVERY_QUOTE_EXPIRED" });
  });

  it.each([
    ["address", { addressId: "addr_other" }],
    ["branch", { branchId: "branch_other" }],
    ["basket", { items: [{ productId: "p1", quantity: 3 }] }],
    ["order type", { orderType: "takeaway" as const, addressId: undefined, deliveryQuoteId: undefined }],
  ])("refuses a changed %s even when a fresh quote is offered", async (_label, change) => {
    await create();
    seedQuote(Q2);
    const res = await create(request({ deliveryQuoteId: Q2, ...change }));
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(Q1);
    expect(h.docs.get(`delivery_fee_quotes/${Q2}`).usedByOrderId).toBeNull();
  });

  it.each([
    ["branch", { branchId: "branch_other" }],
    ["drop pin", { dropLat: 21.3 }],
    ["owner", { uid: OTHER }],
  ])("refuses a fresh quote whose %s does not match the draft", async (_label, change) => {
    await create();
    seedQuote(Q2, change);
    const res = await create(request({ deliveryQuoteId: Q2 }));
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.code).toBe("DELIVERY_QUOTE_EXPIRED");
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(Q1);
    expect(h.docs.get(`delivery_fee_quotes/${Q2}`).usedByOrderId).toBeNull();
  });

  it("refuses to rebind while a payment owns the draft", async () => {
    await create();
    const order = h.docs.get(`orders/${ORDER}`);
    h.docs.set(`orders/${ORDER}`, {
      ...order,
      onlineDraft: { ...order.onlineDraft, paymentStarted: true },
    });
    seedQuote(Q2);
    const res = await create(request({ deliveryQuoteId: Q2 }));
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.code).toBe("DRAFT_PAYMENT_IN_PROGRESS");
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(Q1);
  });

  it("keeps the unchanged retry a pure replay with the original quote", async () => {
    const first = await create();
    expect(first.status).toHaveBeenCalledWith(201);
    const before = h.docs.get(`orders/${ORDER}`);
    const retry = await create();
    expect(retry.status).toHaveBeenCalledWith(200);
    // 200 food + 10 GST + 15 packaging + 0.75 GST + 50 courier = 275.75.
    expect(retry.json.mock.calls[0][0]).toMatchObject({ replayed: true, amountPaise: 27575 });
    expect(h.docs.get(`orders/${ORDER}`)).toEqual(before);
    expect(h.docs.get(`delivery_fee_quotes/${Q1}`).usedByOrderId).toBe(ORDER);
  });
});
