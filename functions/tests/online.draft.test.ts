import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Server-created online drafts: no client-priced order may reach Razorpay. */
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
  const gatewayCreate = vi.fn(async () => ({ id: "rzp_order_server_draft" }));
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

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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

import { createOnlineDraft, onlineDraftBindingHash, retireOnlineDraft } from "../src/modules/orders/createOnlineDraft";
import { handleCreateOnlineDraft } from "../src/modules/orders/createOnlineDraftRoute";
import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { bumpOrderStatus } from "../src/modules/orders/orderStatus";
import { config } from "../src/config/env";
import { formatPetpoojaOrderPayload } from "../src/modules/petpooja/orderPush";
import { checkoutCookingNoteBody } from "./helpers/checkoutCookingNotes";

const CUSTOMER = "customer_online";
const OTHER = "customer_other";
const ORDER = "ord_online_draft_1";
const staff = { uid: "staff_1", role: "branch_staff", branchIds: ["branch_a"] };

function request(extra: Record<string, any> = {}) {
  return {
    orderId: ORDER,
    attemptId: "attempt_online_1",
    storeId: "s1",
    orderType: "takeaway" as const,
    items: [{ productId: "p1", quantity: 1 }],
    notes: "No onions",
    ...extra,
  };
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
  h.docs.set("admins/staff_1", { role: "branch_owner", branchId: "branch_a", active: true });
  h.docs.set("users/staff_1", { active: true });
  h.docs.set("coupons/QA20", {
    code: "QA20", active: true, discountType: "percent", value: 20, maxDiscount: 200,
    minOrder: 0, validFromMs: null, validToMs: null, perCustomerLimit: null,
    totalCap: null, branchScope: ["branch_a"], customerScope: null,
  });
});

async function create(body: unknown = request()) {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn();
  await handleCreateOnlineDraft(
    { user: { uid: CUSTOMER }, body } as any,
    { status, json } as any,
  );
  return { status, json };
}

describe("server online draft creation", () => {
  it("sends the line note to the KOT and allows a privacy-minimal replay without that note", async () => {
    await create(request({ items: [{ productId: "p1", quantity: 1, notes: "Toast both sides" }] }));
    const retry = await create();
    expect(retry.status).toHaveBeenCalledWith(200);
    const order = h.docs.get(`orders/${ORDER}`);
    expect(order.items[0].notes).toBe("Toast both sides");
    const captured = { ...order, paymentChannel: "razorpay", paymentStatus: "completed" };
    const payload = formatPetpoojaOrderPayload(captured, {
      name: "Surat",
      // Captured outlet tax rows: new exclusive-model orders carry food GST
      // and require matched tax rows (owner decision 2026-12-16).
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
    }, "PP_B1", "branch_a", ORDER,
      undefined, [{ posItemId: "PP-1", unitPrice: 100, name: "Burger", addons: [] }]);
    expect(payload.orderinfo.OrderInfo.OrderItem.details[0].description).toBe("Toast both sides");
  });

  it("stores the first successful online retry's cooking note and sends it to the KOT", async () => {
    h.docs.set("stores/str_fulfill", { partnerBranchId: "branch_a", isOpen: true });
    h.docs.set("products/burger_1", { name: "Burger", branchId: "branch_a", price: 109, inStock: true });
    const body = checkoutCookingNoteBody("online-retry", "/orders/createOnlineDraft", request({
      storeId: "str_fulfill", items: [{ productId: "burger_1", quantity: 1, notes: "Toast both sides" }],
    }));
    const orderPath = `orders/${body.orderId}`;
    expect(h.docs.has(orderPath)).toBe(false); // original POST never reached the handler
    expect((await create(body)).status).toHaveBeenCalledWith(201);
    const order = h.docs.get(orderPath);
    expect(order.items[0].notes).toBe("Toast both sides");
    const captured = { ...order, paymentChannel: "razorpay", paymentStatus: "completed" };
    const payload = formatPetpoojaOrderPayload(captured, {
      name: "Surat",
      // Captured outlet tax rows: new exclusive-model orders carry food GST
      // and require matched tax rows (owner decision 2026-12-16).
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
    }, "PP_B1", "branch_a", body.orderId,
      undefined, [{ posItemId: "PP-1", unitPrice: 109, name: "Burger", addons: [] }]);
    expect(payload.orderinfo.OrderInfo.OrderItem.details[0].description).toBe("Toast both sides");
  });

  it("fences a rejected attempt against late retries before using a corrected coupon", async () => {
    const invalid = await create(request({ couponCode: "BAD" }));
    expect(invalid.status).toHaveBeenCalledWith(400);
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    const retired = await create({ operation: "retire", orderId: ORDER, attemptId: "attempt_online_1" });
    expect(retired.status).toHaveBeenCalledWith(200);
    const late = await create();
    expect(late.status).toHaveBeenCalledWith(409);
    expect(late.json.mock.calls[0][0]).toMatchObject({ code: "DRAFT_RETIRED" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    expect((await create(request({ orderId: "ord_coupon_fixed", attemptId: "attempt_coupon_fixed", couponCode: "QA20" }))).status)
      .toHaveBeenCalledWith(201);
  });

  it("refuses a stale legacy userId alias that disagrees with the canonical customerId", async () => {
    expect((await create()).status).toHaveBeenCalledWith(201);
    h.docs.set(`orders/${ORDER}`, { ...h.docs.get(`orders/${ORDER}`), userId: OTHER });
    // OTHER has no attempt record, so this replay reaches the order branch.
    const status = vi.fn().mockReturnThis();
    const json = vi.fn();
    await handleCreateOnlineDraft(
      { user: { uid: OTHER }, body: request() } as any,
      { status, json } as any,
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(json.mock.calls[0][0]).toMatchObject({ code: "ORDER_NOT_OWNED" });
  });

  it("still replays the canonical owner's draft from the order when the attempt record is gone", async () => {
    expect((await create()).status).toHaveBeenCalledWith(201);
    for (const key of [...h.docs.keys()]) {
      if (key.startsWith("online_checkout_attempts/")) h.docs.delete(key);
    }
    const replay = await create();
    expect(replay.status).toHaveBeenCalledWith(200);
    expect(replay.json.mock.calls[0][0]).toMatchObject({ orderId: ORDER, replayed: true });
  });

  it("replaces an unpayable delivery draft using the refreshed quote and refuses its predecessor", async () => {
    // Two burgers: a delivery basket must clear the Rs 149 delivery minimum (C6).
    const original = request({ orderType: "delivery", addressId: "addr_1", deliveryQuoteId: "quote_stale_123",
      items: [{ productId: "p1", quantity: 2 }] });
    h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8, line1: "1 Main" });
    const quote = { uid: CUSTOMER, branchId: "branch_a", dropLat: 21.2, dropLng: 72.8, fee: 50,
      expiresAt: Date.now() + 600_000, usedByOrderId: null };
    h.docs.set("delivery_fee_quotes/quote_stale_123", quote);
    expect((await create(original)).status).toHaveBeenCalledWith(201);
    h.docs.set("delivery_fee_quotes/quote_stale_123", { ...quote, usedByOrderId: ORDER, expiresAt: 1 });
    const pay = (orderId: string, deliveryQuoteId?: string) => createPaymentOrder({
      orderId, customerId: CUSTOMER, orderType: "delivery", deliveryQuoteId, items: [],
    });
    h.docs.set("delivery_fee_quotes/quote_fresh_123", { ...quote, fee: 65 });
    // An EXPIRED replacement quote is still refused (a valid fresh quote now
    // rebinds at payment time and is covered by payments.resume-quote-expired).
    h.docs.set("delivery_fee_quotes/quote_expired_param_123", { ...quote, fee: 65, expiresAt: 1 });
    await expect(pay(ORDER, "quote_expired_param_123")).rejects.toMatchObject({ code: "DELIVERY_QUOTE_EXPIRED" });
    expect((await create({ operation: "retire", orderId: ORDER, attemptId: original.attemptId })).status)
      .toHaveBeenCalledWith(200);
    expect(h.docs.get(`orders/${ORDER}`).status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(h.docs.get("delivery_fee_quotes/quote_stale_123").usedByOrderId).toBeNull();
    await expect(pay(ORDER)).rejects.toMatchObject({ statusCode: 409 });
    expect(h.gatewayCreate).not.toHaveBeenCalled();
    const refreshedId = "ord_quote_refreshed";
    const refreshed = await create({ ...original, orderId: refreshedId, attemptId: "attempt_refreshed_1", deliveryQuoteId: "quote_fresh_123" });
    expect(refreshed.status).toHaveBeenCalledWith(201);
    await expect(pay(refreshedId)).resolves.toMatchObject({ amountPaise: 29075 });
    const fenced = await create({ operation: "retire", orderId: refreshedId, attemptId: "attempt_refreshed_1" });
    expect(fenced.json.mock.calls[0][0]).toMatchObject({ code: "DRAFT_PAYMENT_IN_PROGRESS" });
    expect(h.gatewayCreate).toHaveBeenCalledTimes(1);
  });

  it("resolves owner, store, branch, price and coupon in the real handler", async () => {
    const { status, json } = await create(request({ couponCode: "QA20" }));
    expect(status).toHaveBeenCalledWith(201);
    expect(json.mock.calls[0][0]).toMatchObject({ orderId: ORDER, replayed: false, amountPaise: 9975 });
    expect(h.docs.get(`orders/${ORDER}`)).toMatchObject({
      customerId: CUSTOMER, userId: CUSTOMER, branchId: "branch_a", storeId: "s1",
      orderType: "takeaway", fulfillment: "takeaway",
      paymentMethod: "online", paymentStatus: "pending", payment: { method: "online", status: "pending" },
      status: { code: "PLACED" },
      pricing: { grandTotal: 99.75, discount: 20 }, totals: { grandTotal: 99.75, promoDiscount: 20 },
      couponCode: "QA20", notes: "No onions",
      onlineDraft: { version: 1, source: "server_online_draft", orderId: ORDER, customerId: CUSTOMER, attemptId: "attempt_online_1" },
    });
    expect(h.docs.get(`orders/${ORDER}`).items[0]).toMatchObject({ productId: "p1", quantity: 1, unitPrice: 100 });
    expect(h.docs.get(`orders/${ORDER}`)).not.toHaveProperty("paymentChannel");
    expect(h.docs.get(`orders/${ORDER}`)).not.toHaveProperty("cashDuePaise");
  });

  function etaRequest(orderType: "delivery" | "takeaway" | "dinein") {
    if (orderType === "delivery") {
      h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8 });
      h.docs.set("delivery_fee_quotes/quote_eta_123", { uid: CUSTOMER, branchId: "branch_a", dropLat: 21.2,
        dropLng: 72.8, fee: 50, expiresAt: Date.now() + 600_000, usedByOrderId: null });
    }
    return request({ orderType, ...(orderType === "delivery" ? { addressId: "addr_1", deliveryQuoteId: "quote_eta_123" } : {}),
      ...(orderType === "dinein" ? { tableNumber: "7" } : {}) });
  }

  it.each([["delivery", 45], ["takeaway", 17], ["dinein", 17]] as const)("stores and returns the storefront's %s ETA", async (mode, minutes) => {
    const before = Date.now();
    const result = await create(etaRequest(mode));
    expect(result.status).toHaveBeenCalledWith(201);
    const stored = h.docs.get(`orders/${ORDER}`).estimatedAt;
    expect(result.json).toHaveBeenCalledWith(expect.objectContaining({ estimatedAt: stored }));
    expect(Date.parse(stored)).toBeGreaterThanOrEqual(before + minutes * 60_000);
    expect(Date.parse(stored)).toBeLessThanOrEqual(Date.now() + minutes * 60_000);
  });

  it.each([undefined, null, 0, -1, NaN, Infinity])("omits an unknown/invalid ETA (%s) in both the receipt and document", async (eta) => {
    h.docs.set("stores/s1", { ...h.docs.get("stores/s1"), etaMinutes: eta, pickupEtaMinutes: eta });
    for (const mode of ["delivery", "takeaway", "dinein"] as const) {
      const orderId = `ord_eta_${mode}`;
      const result = await create({ ...etaRequest(mode), orderId, attemptId: `attempt_eta_${mode}` });
      expect(result.status).toHaveBeenCalledWith(201);
      expect(result.json.mock.calls[0][0]).not.toHaveProperty("estimatedAt");
      expect(h.docs.get(`orders/${orderId}`)).not.toHaveProperty("estimatedAt");
    }
  });

  it("replays the same attempt from a second tab without a second order", async () => {
    const first = await create();
    const second = await create(request({ notes: undefined, fulfillmentInstructions: undefined }));
    expect(first.status).toHaveBeenCalledWith(201);
    expect(second.status).toHaveBeenCalledWith(200);
    expect(second.json.mock.calls[0][0]).toMatchObject({ orderId: ORDER, replayed: true, amountPaise: 12075 });
    expect([...h.docs.keys()].filter((path) => path.startsWith("orders/"))).toHaveLength(1);
  });

  it("refuses a different basket on the same attempt", async () => {
    await create();
    const { status, json } = await create(request({ items: [{ productId: "p1", quantity: 2 }] }));
    expect(status).toHaveBeenCalledWith(409);
    expect(json.mock.calls[0][0]).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect([...h.docs.keys()].filter((path) => path.startsWith("orders/"))).toHaveLength(1);
  });

  it("persists a retry fingerprint and refuses the same delivery attempt for a different address", async () => {
    const original = etaRequest("delivery");
    expect((await create(original)).status).toHaveBeenCalledWith(201);
    const before = h.docs.get(`orders/${ORDER}`);
    expect(before.checkoutFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const response = await create({ ...original, addressId: "different_address" });
    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json.mock.calls[0][0]).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(h.docs.get(`orders/${ORDER}`)).toEqual(before);
  });

  it("fails closed without a checkout fingerprint, even with a matching sidecar receipt", async () => {
    expect((await create()).status).toHaveBeenCalledWith(201);
    const { checkoutFingerprint: _removed, ...stored } = h.docs.get(`orders/${ORDER}`);
    h.docs.set(`orders/${ORDER}`, stored);
    const response = await create();
    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json.mock.calls[0][0]).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(h.docs.get(`orders/${ORDER}`)).toEqual(stored);
  });

  it("reads the saved address and courier quote for delivery inside the transaction", async () => {
    h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8, line1: "1 Main", city: "Surat" });
    h.docs.set("delivery_fee_quotes/quote_12345", {
      uid: CUSTOMER, branchId: "branch_a", dropLat: 21.2, dropLng: 72.8,
      fee: 50, expiresAt: Date.now() + 600_000, usedByOrderId: null,
    });
    const { status } = await create(request({
      orderId: "ord_online_delivery", orderType: "delivery", addressId: "addr_1", deliveryQuoteId: "quote_12345",
    }));
    expect(status).toHaveBeenCalledWith(201);
    expect(h.docs.get("orders/ord_online_delivery")).toMatchObject({
      address: { line1: "1 Main", lat: 21.2, lng: 72.8 }, deliveryQuoteId: "quote_12345",
      pricing: { grandTotal: 170.75, deliveryFee: 50 },
    });
    expect(h.docs.get("delivery_fee_quotes/quote_12345").usedByOrderId).toBe("ord_online_delivery");
  });

  function seedThresholdQuote(id: string, threshold?: number, fee = 50) {
    h.docs.set(`delivery_fee_quotes/${id}`, {
      uid: CUSTOMER, branchId: "branch_a", dropLat: 21.2, dropLng: 72.8,
      fee, expiresAt: Date.now() + 600_000, usedByOrderId: null,
      ...(threshold !== undefined ? { freeDeliveryThresholdPaise: threshold } : {}),
    });
  }

  it("prices a delivery draft at the quote's Rs.499 threshold, and the charge agrees", async () => {
    h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8 });
    seedThresholdQuote("quote_thr_499_charge", 49_900);
    const orderId = "ord_thr_499_charged";
    const created = await create(request({
      orderId, attemptId: "attempt_thr_charged", orderType: "delivery", addressId: "addr_1",
      deliveryQuoteId: "quote_thr_499_charge", items: [{ productId: "p1", quantity: 4 }],
    }));
    expect(created.status).toHaveBeenCalledWith(201);
    // 400 food + 15 packaging + 50 courier: Rs.400 is below the outlet's Rs.499.
    expect(h.docs.get(`orders/${orderId}`).pricing).toMatchObject({
      deliveryFee: 50, freeDeliveryThresholdPaise: 49_900, grandTotal: 485.75,
    });

    const paid = await createPaymentOrder({ orderId, customerId: CUSTOMER, orderType: "delivery", items: [] });
    // The charge uses the SAME bound quote threshold as the draft.
    expect(paid.pricing).toMatchObject({
      deliveryFee: 50, freeDeliveryThresholdPaise: 49_900, grandTotal: 485.75,
    });
    expect(paid.amountPaise).toBe(48575);
  });

  it("waives delivery above the quote's Rs.499 threshold and records the brand subsidy", async () => {
    h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8 });
    seedThresholdQuote("quote_thr_499_free", 49_900);
    const orderId = "ord_thr_499_free";
    const created = await create(request({
      orderId, attemptId: "attempt_thr_free", orderType: "delivery", addressId: "addr_1",
      deliveryQuoteId: "quote_thr_499_free", items: [{ productId: "p1", quantity: 5 }],
    }));
    expect(created.status).toHaveBeenCalledWith(201);
    expect(h.docs.get(`orders/${orderId}`).pricing).toMatchObject({
      deliveryFee: 0, freeDeliveryThresholdPaise: 49_900, grandTotal: 540.75,
      split: { deliverySubsidyPaise: 5000 },
    });

    const paid = await createPaymentOrder({ orderId, customerId: CUSTOMER, orderType: "delivery", items: [] });
    expect(paid.pricing).toMatchObject({ deliveryFee: 0, freeDeliveryThresholdPaise: 49_900, grandTotal: 540.75 });
    expect(paid.amountPaise).toBe(54075);
  });

  it("keeps the Rs.300 fallback for a legacy quote with no stored threshold", async () => {
    h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8 });
    seedThresholdQuote("quote_legacy_no_threshold");
    const orderId = "ord_legacy_threshold";
    const created = await create(request({
      orderId, attemptId: "attempt_legacy_threshold", orderType: "delivery", addressId: "addr_1",
      deliveryQuoteId: "quote_legacy_no_threshold", items: [{ productId: "p1", quantity: 4 }],
    }));
    expect(created.status).toHaveBeenCalledWith(201);
    // Rs.400 clears the legacy Rs.300 default even though it would not clear 499.
    expect(h.docs.get(`orders/${orderId}`).pricing).toMatchObject({
      deliveryFee: 0, freeDeliveryThresholdPaise: 30_000,
    });
  });

  it("refuses a client-supplied threshold: only the server quote decides", async () => {
    const { status } = await create(request({ freeDeliveryThresholdPaise: 1 }));
    expect(status).toHaveBeenCalledWith(400);
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("refuses an invalid coupon before writing a draft", async () => {
    h.docs.set("coupons/BAD", { ...h.docs.get("coupons/QA20"), active: false });
    const { status, json } = await create(request({ couponCode: "BAD" }));
    expect(status).toHaveBeenCalledWith(400);
    expect(json.mock.calls[0][0].code).toBe("COUPON_INACTIVE");
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("refuses a closed storefront before writing", async () => {
    h.docs.set("stores/s1", { id: "s1", partnerBranchId: "branch_a", isOpen: false });
    const { status, json } = await create();
    expect(status).toHaveBeenCalledWith(409);
    expect(json.mock.calls[0][0].code).toBe("STORE_CLOSED");
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("rejects a non-zero tip explicitly instead of persisting it unpriced", async () => {
    const { status, json } = await create(request({ tipAmount: 10 }));
    expect(status).toHaveBeenCalledWith(422);
    expect(json.mock.calls[0][0]).toMatchObject({ code: "TIP_UNSUPPORTED" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    const ok = await create(request({ tipAmount: 0 }));
    expect(ok.status).toHaveBeenCalledWith(201);
    expect(h.docs.get(`orders/${ORDER}`).tipAmount).toBe(0);
  });

  it("still replays a legacy draft created with a tip (tip check sits after replay)", async () => {
    const canonicalize = (value: any): any => Array.isArray(value)
      ? value.map(canonicalize)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
        : value;
    const fingerprint = createHash("sha256").update(JSON.stringify(canonicalize({
      actorUid: CUSTOMER, orderId: ORDER, attemptId: "attempt_online_1", storeId: "s1",
      orderType: "takeaway", items: [{ productId: "p1", quantity: 1 }], tipAmount: 10,
    }))).digest("hex");
    const placedStatus = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false };
    const receipt = { orderId: ORDER, attemptId: "attempt_online_1", replayed: false, amountPaise: 11500, totals: { grandTotal: 115 }, status: placedStatus };
    const legacy: Record<string, any> = {
      id: ORDER, orderId: ORDER, customerId: CUSTOMER, userId: CUSTOMER, branchId: "branch_a", storeId: "s1",
      orderType: "takeaway", fulfillment: "takeaway", fulfillmentType: "takeaway",
      status: placedStatus, paymentMethod: "online", paymentStatus: "pending",
      payment: { method: "online", label: "Pay Online", status: "pending" },
      items: [{ lineId: `line_online_${ORDER}_1`, id: "p1", productId: "p1", storeId: "s1", name: "Burger", unitPrice: 100, price: 100, quantity: 1, modifiers: [], availability: "available" }],
      tipAmount: 10, pricing: { grandTotal: 115 }, totals: { grandTotal: 115 },
      checkoutFingerprint: fingerprint, onlineDraftReceipt: receipt,
    };
    legacy.onlineDraft = {
      version: 1, source: "server_online_draft", orderId: ORDER, customerId: CUSTOMER,
      attemptId: "attempt_online_1", requestHash: onlineDraftBindingHash(legacy), paymentStarted: false, createdAtMs: 1,
    };
    h.docs.set(`orders/${ORDER}`, legacy);
    const replay = await create(request({ tipAmount: 10 }));
    expect(replay.status).toHaveBeenCalledWith(200);
    expect(replay.json.mock.calls[0][0]).toMatchObject({ orderId: ORDER, replayed: true });
  });

  it("maps retire of a non-server draft to 409 ORDER_DRAFT_INVALID, not 503", async () => {
    h.docs.set(`orders/${ORDER}`, {
      customerId: CUSTOMER, userId: CUSTOMER, branchId: "branch_a", orderType: "takeaway",
      status: { code: "PLACED" }, paymentMethod: "online", paymentStatus: "pending",
      payment: { method: "online", status: "pending" }, items: [{ productId: "p1", quantity: 1 }],
    });
    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId: ORDER, attemptId: "attempt_online_1" }))
      .rejects.toMatchObject({ statusCode: 409, code: "ORDER_DRAFT_INVALID" });
    const { status, json } = await create({ operation: "retire", orderId: ORDER, attemptId: "attempt_online_1" });
    expect(status).toHaveBeenCalledWith(409);
    expect(json.mock.calls[0][0]).toMatchObject({ code: "ORDER_DRAFT_INVALID" });
  });
});

describe("server draft → real payment handler", () => {
  const payment = () => createPaymentOrder({
    orderId: ORDER, customerId: CUSTOMER, orderType: "takeaway", items: [],
    idempotencyKey: "pay_attempt_online_1",
  });

  it("creates and replays one gateway order, while kitchen admission waits for capture", async () => {
    await create(request({ couponCode: "QA20" }));
    await expect(bumpOrderStatus({ orderId: ORDER, status: "preparing", caller: staff }))
      .rejects.toMatchObject({ code: "ORDER_NOT_PAID" });
    const first = await payment();
    const replay = await payment();
    expect(first.amountPaise).toBe(9975);
    expect(replay.id).toBe(first.id);
    expect(h.gatewayCreate).toHaveBeenCalledTimes(1);
    expect(h.docs.get(`orders/${ORDER}`).pricing.grandTotal).toBe(99.75);
    await expect(bumpOrderStatus({ orderId: ORDER, status: "preparing", caller: staff }))
      .rejects.toMatchObject({ code: "ORDER_NOT_PAID" });
    h.docs.set(`orders/${ORDER}`, {
      ...h.docs.get(`orders/${ORDER}`), paymentChannel: "razorpay", paymentStatus: "completed",
      payment: { ...h.docs.get(`orders/${ORDER}`).payment, status: "completed" },
    });
    await bumpOrderStatus({ orderId: ORDER, status: "preparing", caller: staff });
    expect(h.docs.get(`orders/${ORDER}`).status.code).toBe("PREPARING");
  });

  it("ignores a body-only coupon that the server draft never validated", async () => {
    await create();
    const result = await createPaymentOrder({
      orderId: ORDER, customerId: CUSTOMER, orderType: "takeaway", items: [],
      couponCode: "QA20", idempotencyKey: "pay_body_coupon",
    });
    expect(result.pricing.discount).toBe(0);
    expect(h.docs.get(`orders/${ORDER}`).couponCode).toBeUndefined();
    expect(h.docs.has(`coupon_redemptions/${ORDER}`)).toBe(false);
  });

  it("refuses a draft owned by another customer", async () => {
    await create();
    await expect(createPaymentOrder({ orderId: ORDER, customerId: OTHER, orderType: "takeaway", items: [] }))
      .rejects.toMatchObject({ code: "ORDER_NOT_OWNED" });
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("refuses a draft whose server binding or basket was tampered with", async () => {
    await create();
    const original = h.docs.get(`orders/${ORDER}`);
    h.docs.set(`orders/${ORDER}`, { ...original, items: [{ ...original.items[0], quantity: 9 }] });
    await expect(payment()).rejects.toMatchObject({ code: "ORDER_DRAFT_INVALID" });
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("refuses a client-created lookalike with no server draft proof", async () => {
    h.docs.set(`orders/${ORDER}`, {
      customerId: CUSTOMER, userId: CUSTOMER, branchId: "branch_a", orderType: "takeaway",
      status: { code: "PLACED" }, paymentMethod: "online", paymentStatus: "pending",
      payment: { method: "online", status: "pending" }, items: [{ productId: "p1", quantity: 1 }],
    });
    await expect(payment()).rejects.toMatchObject({ code: "ORDER_DRAFT_INVALID" });
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("rejects an unmapped legacy product before creating an online draft on a POS-linked outlet", async () => {
    h.docs.set("stores/s1", {
      id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true,
      petpoojaRestId: "rest_live",
    });
    h.docs.set("products/p1", {
      id: "prd_branch_a_legacy", name: "Burger", branchId: "branch_a",
      restId: "rest_legacy", price: 100, inStock: true, petpoojaItemId: null,
    });
    const response = await create();
    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json.mock.calls[0][0]).toMatchObject({ code: "ITEM_UNAVAILABLE" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    expect(h.gatewayCreate).not.toHaveBeenCalled();
  });

  it("rejects a product whose restId does not match the linked storefront", async () => {
    h.docs.set("stores/s1", {
      id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true,
      petpoojaRestId: "rest_live",
    });
    h.docs.set("products/p1", {
      name: "Burger", branchId: "branch_a", restId: "rest_other",
      price: 100, inStock: true, petpoojaItemId: "PP-1",
    });
    const response = await create();
    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json.mock.calls[0][0]).toMatchObject({ code: "ITEM_UNAVAILABLE" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("accepts a mapped product with matching restId on a POS-linked outlet", async () => {
    h.docs.set("stores/s1", {
      id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true,
      petpoojaRestId: "rest_live", pickupEtaMinutes: 17, etaMinutes: 45,
    });
    h.docs.set("products/p1", {
      name: "Burger", branchId: "branch_a", restId: "rest_live",
      price: 100, inStock: true, petpoojaItemId: "PP-1",
    });
    const response = await create();
    expect(response.status).toHaveBeenCalledWith(201);
    expect(h.docs.has(`orders/${ORDER}`)).toBe(true);
  });
});
