import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Delivery payment resume after the courier quote's ~10 min TTL expires.
 *
 * On `/payment?orderId=...` the client skips `createOnlineDraft` (so
 * `rebindFreshDeliveryQuote` never runs) and passes the fresh `/checkout/fees`
 * `deliveryQuoteId` straight to `createPaymentOrder`. `createPaymentOrder` must
 * rebind that fresh, server-minted quote to the caller's own draft (re-checking
 * uid, branch, drop pin, expiry and single use atomically) instead of looping
 * on `DELIVERY_QUOTE_EXPIRED` — and must still fail closed when no fresh quote
 * is given or the supplied quote is expired / foreign / spent.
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
        if (docs.has(path)) {
          const err: any = new Error("already exists");
          err.code = 6;
          throw err;
        }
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
  let mintSeq = 0;
  const gatewayCreate = vi.fn(async (input: any) => ({
    id: `rzp_order_resume_${++mintSeq}`,
    amount: input?.amount,
  }));
  return { docs, db, gatewayCreate, resetSeq: () => { mintSeq = 0; } };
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

const CUSTOMER = "customer_resume_quote";
const OTHER = "customer_other_resume";
const ORDER = "ord_resume_quote_1";
const ATTEMPT = "attempt_resume_quote_1";
const QA = "dfq_expired_quote_a";
const QB = "dfq_fresh_quote_b";

function draftRequest(extra: Record<string, any> = {}) {
  return {
    orderId: ORDER,
    attemptId: ATTEMPT,
    storeId: "s1",
    orderType: "delivery" as const,
    addressId: "addr_1",
    deliveryQuoteId: QA,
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

async function createDraft(quoteId = QA) {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn();
  await handleCreateOnlineDraft(
    { user: { uid: CUSTOMER }, body: draftRequest({ deliveryQuoteId: quoteId }) } as any,
    { status, json } as any,
  );
  if (status.mock.calls[0]?.[0] !== 201) {
    throw new Error(`draft creation failed: ${JSON.stringify(json.mock.calls[0]?.[0])}`);
  }
}

async function pay(extra: Record<string, any> = {}) {
  return createPaymentOrder({
    orderId: ORDER,
    customerId: CUSTOMER,
    orderType: "delivery",
    items: [],
    ...extra,
  } as any);
}

beforeEach(async () => {
  h.docs.clear();
  h.gatewayCreate.mockClear();
  h.resetSeq();
  config.mock.paymentGateway = false;
  config.razorpay.keyId = "rzp_live_unittest";
  config.razorpay.keySecret = "live_secret_unittest";
  h.docs.set("branches/branch_a", { name: "Surat", packagingFee: 15 });
  h.docs.set("branches/branch_b", { name: "Other", packagingFee: 15 });
  h.docs.set("products/p1", { name: "Burger", branchId: "branch_a", price: 100, inStock: true });
  h.docs.set("stores/s1", { id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true, pickupEtaMinutes: 17, etaMinutes: 45 });
  h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8, line1: "1 Main" });
  seedQuote(QA);
  await createDraft();
  // Default precondition for this suite: the draft's original quote expired.
  const qa = h.docs.get(`delivery_fee_quotes/${QA}`);
  h.docs.set(`delivery_fee_quotes/${QA}`, { ...qa, expiresAt: Date.now() - 60_000 });
});

describe("createPaymentOrder delivery-quote resume after quote expiry", () => {
  it("1. rebinds the expired stored quote to fresh quote B, persists deliveryQuoteId + receipt, and charges B's fee", async () => {
    const orderBefore = h.docs.get(`orders/${ORDER}`);
    expect(orderBefore.deliveryQuoteId).toBe(QA);
    // Original bill: 200 food + 10 GST + 15 pkg + 0.75 pkgGST + 50 courier = 275.75.
    expect(orderBefore.onlineDraftReceipt.amountPaise).toBe(27575);

    seedQuote(QB, { fee: 65 });
    const res = await pay({ deliveryQuoteId: QB, idempotencyKey: "idem_resume_qb_1" });

    // New bill with B's Rs 65 courier fee: 290.75 -> 29075 paise.
    expect(res.amountPaise).toBe(29075);
    expect(res.pricing.deliveryFee).toBe(65);
    expect(h.gatewayCreate).toHaveBeenCalledTimes(1);
    expect(h.gatewayCreate.mock.calls[0][0]).toMatchObject({ amount: 29075 });

    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.deliveryQuoteId).toBe(QB);
    expect(order.pricing.deliveryFee).toBe(65);
    expect(order.pricing.grandTotal).toBe(290.75);
    expect(order.totals.grandTotal).toBe(290.75);
    expect(order.onlineDraftReceipt.amountPaise).toBe(29075);
    expect(order.onlineDraftReceipt.totals.deliveryFee).toBe(65);
    expect(order.onlineDraftReceipt.totals.grandTotal).toBe(290.75);
    // Draft integrity proof and re-derived requestHash remain valid.
    expect(() => assertServerOnlineDraft(order, ORDER, CUSTOMER)).not.toThrow();
    expect(order.onlineDraft.requestHash).not.toBe(orderBefore.onlineDraft.requestHash);

    // Old quote released from this order; fresh quote claimed by this order only.
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBeNull();
    expect(h.docs.get(`delivery_fee_quotes/${QB}`).usedByOrderId).toBe(ORDER);
  });

  it("1b. also rebinds when paymentStarted was already true from an earlier abandoned attempt", async () => {
    const order = h.docs.get(`orders/${ORDER}`);
    h.docs.set(`orders/${ORDER}`, {
      ...order,
      onlineDraft: { ...order.onlineDraft, paymentStarted: true },
    });
    seedQuote(QB, { fee: 72 });
    const res = await pay({ deliveryQuoteId: QB, idempotencyKey: "idem_resume_after_started" });
    expect(res.pricing.deliveryFee).toBe(72);
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(QB);
    expect(h.docs.get(`delivery_fee_quotes/${QB}`).usedByOrderId).toBe(ORDER);
  });

  it("2. subsequent retries after rebinding to B succeed (same key reuses intent; new key binds B normally)", async () => {
    seedQuote(QB, { fee: 65 });
    const first = await pay({ deliveryQuoteId: QB, idempotencyKey: "idem_resume_retry" });
    expect(first.amountPaise).toBe(29075);

    // Same idempotency key (unchanged quote B on the client) reuses the live intent.
    const sameKeyRetry = await pay({ deliveryQuoteId: QB, idempotencyKey: "idem_resume_retry" });
    expect((sameKeyRetry as any).reused).toBe(true);
    expect(sameKeyRetry.razorpayOrderId).toBe(first.razorpayOrderId);
    expect(sameKeyRetry.amountPaise).toBe(29075);

    // A fresh idempotency key still binds cleanly: the order doc now names B and
    // B is already bound to this order (requireExistingBinding passes).
    const newKeyRetry = await pay({ deliveryQuoteId: QB, idempotencyKey: "idem_resume_retry_2" });
    expect(newKeyRetry.amountPaise).toBe(29075);
    expect(newKeyRetry.pricing.deliveryFee).toBe(65);

    // And with no quote param at all, because the order doc persisted deliveryQuoteId = B.
    const noParamRetry = await pay({ idempotencyKey: "idem_resume_retry_3" });
    expect(noParamRetry.amountPaise).toBe(29075);
    expect(h.docs.get(`delivery_fee_quotes/${QB}`).usedByOrderId).toBe(ORDER);
  });

  it("3. refuses a quote owned by another customer without rebinding or minting a gateway order", async () => {
    seedQuote(QB, { uid: OTHER, fee: 10 });
    await expect(pay({ deliveryQuoteId: QB, idempotencyKey: "idem_foreign_quote" }))
      .rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });

    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.deliveryQuoteId).toBe(QA);
    expect(order.onlineDraftReceipt.amountPaise).toBe(27575);
    expect(h.docs.get(`delivery_fee_quotes/${QB}`).usedByOrderId).toBeNull();
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBe(ORDER);
    expect(h.gatewayCreate).not.toHaveBeenCalled();
    expect([...h.docs.keys()].filter((k) => k.startsWith("payment_intents/"))).toHaveLength(0);
  });

  it.each([
    ["wrong branch", { branchId: "branch_b" }],
    ["wrong drop pin", { dropLat: 21.21 }],
    ["already used by another order", { usedByOrderId: "ord_someone_else" }],
  ])("3b. refuses a fresh replacement quote with %s", async (_label, change) => {
    seedQuote(QB, change);
    await expect(pay({ deliveryQuoteId: QB }))
      .rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(QA);
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBe(ORDER);
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("4. still fails closed with DELIVERY_QUOTE_EXPIRED when no params.deliveryQuoteId is supplied", async () => {
    await expect(pay({ idempotencyKey: "idem_no_quote_param" }))
      .rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(QA);
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBe(ORDER);
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("5. still fails closed with DELIVERY_QUOTE_EXPIRED when params.deliveryQuoteId is also expired", async () => {
    seedQuote(QB, { fee: 65, expiresAt: Date.now() - 1_000 });
    await expect(pay({ deliveryQuoteId: QB, idempotencyKey: "idem_expired_both" }))
      .rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(QA);
    expect(h.docs.get(`delivery_fee_quotes/${QB}`).usedByOrderId).toBeNull();
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBe(ORDER);
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("6. normal fresh checkout with unchanged stored quote is untouched (binds stored quote)", async () => {
    // Restore a live original quote A bound to the draft (as createOnlineDraft left it).
    seedQuote(QA, { usedByOrderId: ORDER });
    const res = await pay({ deliveryQuoteId: QA, idempotencyKey: "idem_normal_checkout" });
    expect(res.amountPaise).toBe(27575);
    expect(res.pricing.deliveryFee).toBe(50);
    expect(h.docs.get(`orders/${ORDER}`).deliveryQuoteId).toBe(QA);
    expect(h.docs.get(`delivery_fee_quotes/${QA}`).usedByOrderId).toBe(ORDER);
  });
});
