import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CASH-FLOWS (owner decision 2026-11-20): cash on delivery and counter cash are
 * both in the launch. This suite is the backend contract for the COD lane:
 *
 *   - the SERVER creates the order and computes every rupee (a client price
 *     cannot reach the doc),
 *   - the branch's own COD switch + per-order ceiling are enforced,
 *   - a delivery is priced from the persisted courier quote, claimed once,
 *   - the server-only `paymentChannel: "cash"` marker is what the rest of the
 *     system keys on (KOT-on-create, hand-over, cash stream),
 *   - cash is collected AT HAND-OFF through the delivery OTP,
 *   - cancelling a COD order owes no refund (F24 + the refund planner).
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    collection: (name: string) => ({ doc: (childId: string) => ref(`${collection}/${id}/${name}`, childId) }),
    get: async () => ({
      exists: docs.has(`${collection}/${id}`),
      id,
      data: () => copy(docs.get(`${collection}/${id}`)),
    }),
    set: async (data: any, options?: { merge?: boolean }) => apply(`${collection}/${id}`, data, options?.merge),
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) => {
          if (docs.has(reference.path)) throw new Error("already exists");
          pending.push(() => apply(reference.path, data, false));
        },
        update: (reference: any, data: any) =>
          pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };
  return {
    docs,
    db,
    reset: () => docs.clear(),
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore: vi.fn(() => h.db), auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
    auth: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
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

import { createCashOrder, createCashOrderSchema, CashOrderError } from "../src/modules/orders/createCashOrder";
import { cancelOrderAsCustomer } from "../src/modules/orders/customerCancel";
import { planCancelRefundObligation } from "../src/modules/orders/cancelRefundObligation";
import { computeDeliveryOtpHash, deriveDeliveryOtp } from "../src/modules/orders/deliveryOtp";
import { verifyDeliveryOtp } from "../src/modules/orders/deliveryHandover.service";

const CUSTOMER = "customer_a";
const ORDER = "ord_cash_1";

function seed(overrides: Record<string, any> = {}) {
  h.docs.set("branches/branch_a", {
    name: "Surat Adajan",
    city: "Surat",
    packagingFee: 15,
    cashOnDelivery: {
      enabled: true,
      maxOrderValuePaise: 500000,
      courierCod: { enabled: true, providers: { borzo: true, shadowfax: true } },
    },
    ...overrides,
  });
  h.docs.set("branches/branch_b", {
    name: "Rajkot Yagnik Road",
    city: "Rajkot",
    packagingFee: 20,
  });
  h.docs.set("products/p1", {
    name: "Paneer Makhani Burger",
    branchId: "branch_a",
    price: 100,
    inStock: true,
    petpoojaItemId: "PP-1",
  });
  h.docs.set("stores/s1", { partnerBranchId: "branch_a" });
}

/** 100 food (pre-GST) + 5 food GST + 15 packaging + 0.75 packaging GST = 120.75. */
const baseInput = (extra: Record<string, any> = {}) => ({
  orderId: ORDER,
  storeId: "s1",
  orderType: "takeaway" as const,
  items: [{ productId: "p1", quantity: 1 }],
  expectedTotalPaise: 12075,
  ...extra,
});

beforeEach(() => {
  h.reset();
  seed();
  h.docs.set(`users/${CUSTOMER}/addresses/saved_home`, {
    lat: 21.2,
    lng: 72.8,
    city: "Surat",
    line1: "1 Main Road",
  });
});

/**
 * F8 — the Customer app reads an Order/CartLine/CartTotals. Pin every field it
 * reads, not just the grand total: a rename such as `foodSubtotal` → `subtotal`
 * or `price` → `unitPrice` must fail here even when the payable amount is right.
 */
const CUSTOMER_ORDER_FIELDS = [
  "id",
  "orderId",
  "shortCode",
  "branchId",
  "storeId",
  "store",
  "orderType",
  "fulfillment",
  "fulfillmentType",
  "status",
  "paymentMethod",
  "paymentStatus",
  "payment",
  "paymentChannel",
  "cashDuePaise",
  "placedAt",
  "createdAt",
  "updatedAt",
  "items",
  "totals",
  "pricing",
  "tipAmount",
  "loyaltyPointsRedeemed",
  "whatsappOptIn",
  "cashRequestHash",
  "cashReceipt",
  "cashOnDelivery",
  // Flat mirrors the partner lists read; keep them while adding canonical ones.
  "subtotal",
  "tax",
  "deliveryFee",
  "total",
];

const CUSTOMER_ITEM_FIELDS = [
  "lineId",
  "id",
  "productId",
  "storeId",
  "name",
  "unitPrice",
  "price",
  "quantity",
  "modifiers",
  "availability",
];

const CUSTOMER_TOTALS_FIELDS = [
  "subtotal",
  "itemDiscount",
  "promoDiscount",
  "taxes",
  "cgst",
  "sgst",
  "gstRate",
  "deliveryFee",
  "packingFee",
  "grandTotal",
  "currency",
  // Cash/backend breakdown stays for the receipt and the Partner cash stream.
  "foodSubtotal",
  "packagingFee",
  "gst",
  "discount",
  "loyaltyDiscount",
  "split",
];

function expectOwnFields(label: string, object: unknown, fields: readonly string[]): void {
  for (const field of fields) {
    expect(
      Object.prototype.hasOwnProperty.call(object, field),
      `${label} is missing Customer-read field "${field}"`,
    ).toBe(true);
    expect((object as Record<string, unknown>)[field], `${label}.${field} is undefined`).not.toBe(
      undefined,
    );
  }
}

function expectFullCustomerCashShape(
  doc: any,
  expected: {
    deliveryFee: number;
    promoDiscount: number;
    taxes: number;
    grandTotal: number;
  },
): void {
  expectOwnFields("order", doc, CUSTOMER_ORDER_FIELDS);
  expectOwnFields("order.totals", doc.totals, CUSTOMER_TOTALS_FIELDS);
  expect(Array.isArray(doc.items)).toBe(true);
  expect(doc.items).toHaveLength(1);
  expectOwnFields("order.items[0]", doc.items[0], CUSTOMER_ITEM_FIELDS);

  expect(doc.items[0]).toMatchObject({
    lineId: expect.any(String),
    id: "p1",
    productId: "p1",
    storeId: "s1",
    name: "Paneer Makhani Burger",
    unitPrice: 100,
    price: 100,
    quantity: 1,
    availability: "available",
  });
  // The Customer UI adds `Σ unitPrice × quantity` itself. It must equal the
  // server's food subtotal, or the item list and the bill disagree.
  expect(
    doc.items.reduce(
      (sum: number, item: any) => sum + item.unitPrice * item.quantity,
      0,
    ),
  ).toBe(doc.totals.subtotal);

  expect(doc.totals).toMatchObject({
    subtotal: 100,
    itemDiscount: 0,
    promoDiscount: expected.promoDiscount,
    taxes: expected.taxes,
    gstRate: 0.05,
    deliveryFee: expected.deliveryFee,
    packingFee: 15,
    grandTotal: expected.grandTotal,
    currency: "INR",
    foodSubtotal: 100,
    packagingFee: 15,
    gst: expected.taxes,
    discount: expected.promoDiscount,
    loyaltyDiscount: 0,
    split: { totalAmountPaise: Math.round(expected.grandTotal * 100) },
  });
  // Customer's price summary (exclusive GST): subtotal - discounts + taxes
  // (added at checkout on food + packing) + packing + delivery.
  expect(
    doc.totals.subtotal -
      doc.totals.itemDiscount -
      doc.totals.promoDiscount +
      doc.totals.taxes +
      doc.totals.packingFee +
      doc.totals.deliveryFee,
  ).toBeCloseTo(doc.totals.grandTotal, 2);
  expect(doc.totals.cgst + doc.totals.sgst).toBeCloseTo(doc.totals.taxes, 2);
}

describe("COD order creation — the server owns the money", () => {
  it("creates the order with catalog prices and the server cash marker", async () => {
    const receipt = await createCashOrder(CUSTOMER, baseInput());
    const doc = h.docs.get(`orders/${ORDER}`);

    expect(receipt).toMatchObject({
      orderId: ORDER,
      replayed: false,
      paymentMethod: "cod",
      paymentChannel: "cash",
      cashDuePaise: 12075,
      totals: { foodSubtotal: 100, packagingFee: 15, grandTotal: 120.75 },
    });
    expect(doc).toMatchObject({
      customerId: CUSTOMER,
      userId: CUSTOMER,
      branchId: "branch_a",
      orderType: "takeaway",
      status: { code: "PLACED", terminal: false },
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      // THE marker every cash-aware reader keys on.
      paymentChannel: "cash",
      // KOT durability: the pending_retry queue is stamped in the SAME
      // commit as the create, so the retry worker sees this order even if
      // the on-create inline push is refused (disabled bridge), crashes,
      // or fails its claim.
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      cashDuePaise: 12075,
      // Flat mirrors the Partner lists/reports read without normalising.
      subtotal: 100,
      tax: 5.75,
      deliveryFee: 0,
      total: 120.75,
      pricing: { grandTotal: 120.75 },
      totals: { grandTotal: 120.75 },
      items: [expect.objectContaining({ productId: "p1", price: 100, quantity: 1 })],
    });
    // No gateway shape may ever appear on a cash order.
    expect(doc.payment.capturedAmountPaise).toBeUndefined();
    expect(doc.capturedPaymentId).toBeUndefined();
    expect(doc.cashCollectedAt).toBeUndefined();
  });

  it("refuses a bill the customer did not see, and returns the server total", async () => {
    await expect(
      createCashOrder(CUSTOMER, baseInput({ expectedTotalPaise: 1 }))
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "PRICE_CHANGED",
      totals: { grandTotal: 120.75 },
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("prices from the catalog, never from a client-supplied price", async () => {
    // The schema is strict: a price field is a refusal, not a hint.
    expect(
      createCashOrderSchema.safeParse({
        ...baseInput(),
        items: [{ productId: "p1", quantity: 1, price: 1 }],
      }).success
    ).toBe(false);
    for (const field of ["total", "pricing", "paymentChannel", "status", "paymentStatus"]) {
      expect(createCashOrderSchema.safeParse({ ...baseInput(), [field]: 1 }).success).toBe(false);
    }
    // And the stored price is the catalogue's, not the cart's.
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), price: 250 });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      code: "PRICE_CHANGED",
      totals: { grandTotal: 278.25 },
    });
    const receipt = await createCashOrder(CUSTOMER, baseInput({ expectedTotalPaise: 27825 }));
    expect(receipt.totals.foodSubtotal).toBe(250);
  });

  it("refuses an unavailable item and an unlinked store", async () => {
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), inStock: false });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
    h.reset();
    seed();
    await expect(
      createCashOrder(CUSTOMER, baseInput({ storeId: "s_missing" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "STORE_NOT_LINKED" });
  });

  it("refuses a branch that disagrees with the store link", async () => {
    await expect(
      createCashOrder(CUSTOMER, baseInput({ branchId: "branch_b" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "STORE_NOT_LINKED" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });
});

describe("customer-readable document shape for server-created cash orders", () => {
  const STORE_SNAPSHOT = {
    partnerBranchId: "branch_a",
    name: "Surat Adajan",
    address: "1 Main Road",
    area: "Adajan",
    city: "Surat",
    phone: "+919876543210",
    lat: 21.2,
    lng: 72.8,
  };

  it("writes the body id, store snapshot and ISO placedAt the customer service reads", async () => {
    h.docs.set("stores/s1", { ...STORE_SNAPSHOT });
    const snapshot = { id: "s1", name: "Surat Adajan", address: "1 Main Road" };
    await createCashOrder(CUSTOMER, baseInput({ store: snapshot }));

    const doc = h.docs.get(`orders/${ORDER}`);
    expect(doc).toMatchObject({
      // The Firestore ref id is the customer app's key. Without this body field
      // listOrders quarantines the doc and tracking says "Order not found".
      id: ORDER,
      // A2 #4 (preprod audit cycle 11): the code is now SERVER-derived from a
      // hash of the order id and reserved in `shorts/`, no longer the caller's
      // own id suffix (which let two ids collide on one code). The shape the
      // customer surface renders is unchanged.
      store: snapshot,
      customerId: CUSTOMER,
      userId: CUSTOMER,
      branchId: "branch_a",
      fulfillment: "takeaway",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      payment: { method: "cod", label: "Pay at Store", status: "pending" },
      items: [expect.objectContaining({ productId: "p1", price: 100, quantity: 1 })],
      totals: expect.objectContaining({ grandTotal: 120.75 }),
    });
    // A Firestore serverTimestamp becomes a Timestamp object on read; the
    // customer history filter only accepts an ISO string. The paid path writes
    // a string, and cash must have the same customer-readable shape.
    expect(typeof doc.placedAt).toBe("string");
    expect(Number.isNaN(Date.parse(doc.placedAt))).toBe(false);
    // The code is still present and still six unambiguous characters; only its
    // DERIVATION changed (server hash + `shorts/` reservation, A2 #4).
    expect(doc.shortCode).toMatch(/^BG-[0-9A-Z]{6}$/);
    expect(doc.shortCode).not.toBe(`BG-${ORDER.slice(-6).toUpperCase()}`);
  });

  it("writes a store snapshot and body id when an API caller omits the display store", async () => {
    h.docs.set("stores/s1", { ...STORE_SNAPSHOT });
    await createCashOrder(CUSTOMER, baseInput());

    const doc = h.docs.get(`orders/${ORDER}`);
    expect(doc.id).toBe(ORDER);
    expect(doc.store).toMatchObject({
      id: "s1",
      name: "Surat Adajan",
      address: "1 Main Road",
      city: "Surat",
    });
    expect(typeof doc.placedAt).toBe("string");
  });
});

describe("F8 — full Customer-read field parity for server-created cash orders", () => {
  const STORE_SNAPSHOT = {
    id: "s1",
    name: "Surat Adajan",
    address: "1 Main Road",
    area: "Adajan",
    city: "Surat",
    phone: "+919876543210",
    partnerBranchId: "branch_a",
  };

  it("writes every Customer-read field for a walk-in counter order", async () => {
    await createCashOrder(CUSTOMER, baseInput({ store: STORE_SNAPSHOT }));
    const doc = h.docs.get(`orders/${ORDER}`);
    expectFullCustomerCashShape(doc, {
      deliveryFee: 0,
      promoDiscount: 0,
      taxes: 5.75,
      grandTotal: 120.75,
    });
    expect(doc.store).toMatchObject({ id: "s1", name: "Surat Adajan" });
    expect(typeof doc.placedAt).toBe("string");
  });

  it("still writes every Customer-read field for a pre-launch COD delivery", async () => {
    const address = { lat: 21.2, lng: 72.8, city: "Surat", line1: "1 Main Road" };
    // New payable cash deliveries are refused at launch. Seed the historical
    // shape from the server's own (takeaway) order write, then reflect it to the
    // old delivery document so the independent Customer-field protection stays.
    await createCashOrder(CUSTOMER, baseInput({ store: STORE_SNAPSHOT }));
    const placed = h.docs.get(`orders/${ORDER}`);
    const deliveryTotals = {
      ...placed.totals,
      deliveryFee: 50,
      // Exclusive re-stamp of the placed takeaway bill as a delivery: the
      // placed taxes (5.75 on food+packing) carry over, delivery adds 50.
      grandTotal: 170.75,
      split: { ...placed.totals.split, totalAmountPaise: 17075 },
    };
    h.docs.set(`orders/${ORDER}`, {
      ...placed,
      orderType: "delivery",
      fulfillment: "delivery",
      fulfillmentType: "delivery",
      address,
      deliveryAddress: address,
      deliveryQuoteId: "dfq_cash_1",
      deliveryFee: 50,
      total: 170.75,
      cashDuePaise: 17075,
      totals: deliveryTotals,
      pricing: { ...placed.pricing, ...deliveryTotals },
    });
    const doc = h.docs.get(`orders/${ORDER}`);
    expectFullCustomerCashShape(doc, {
      deliveryFee: 50,
      promoDiscount: 0,
      taxes: 5.75,
      grandTotal: 170.75,
    });
    expect(doc.address).toMatchObject(address);
    expect(doc.deliveryAddress).toMatchObject(address);
    expect(doc.deliveryQuoteId).toBe("dfq_cash_1");
  });

  it("maps a server coupon discount to the Customer promoDiscount field", async () => {
    h.docs.set("coupons/SAVE10", {
      code: "SAVE10",
      active: true,
      discountType: "flat",
      value: 10,
      maxDiscount: null,
      minOrder: 0,
      validFromMs: null,
      validToMs: null,
      perCustomerLimit: null,
      totalCap: null,
      branchScope: "all",
      customerScope: null,
    });
    await createCashOrder(
      CUSTOMER,
      baseInput({
        store: STORE_SNAPSHOT,
        couponCode: "SAVE10",
        promo: { code: "SAVE10", discount: 10 },
        expectedTotalPaise: 11025,
      }),
    );
    const doc = h.docs.get(`orders/${ORDER}`);
    expectFullCustomerCashShape(doc, {
      deliveryFee: 0,
      promoDiscount: 10,
      // Net food 90 (pre-GST): taxes = 4.50 food GST + 0.75 packaging GST.
      taxes: 5.25,
      grandTotal: 110.25,
    });
    expect(doc.promo).toMatchObject({ code: "SAVE10", discount: 10 });
  });
});

describe("per-branch COD switch and ceiling", () => {
  it("refuses an unconfigured branch — cash is fail-closed by default", async () => {
    seed({ cashOnDelivery: undefined });
    expect(h.docs.get("branches/branch_a").cashOnDelivery).toBeUndefined();
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "COD_UNAVAILABLE",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("keeps an explicitly enabled branch working", async () => {
    seed({ cashOnDelivery: { enabled: true, maxOrderValuePaise: 500000 } });
    const receipt = await createCashOrder(CUSTOMER, baseInput());
    expect(receipt).toMatchObject({ orderId: ORDER, paymentChannel: "cash", cashDuePaise: 12075 });
  });

  it("refuses when the branch has switched COD off", async () => {
    seed({ cashOnDelivery: { enabled: false } });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "COD_UNAVAILABLE",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("refuses an order above the branch's cash ceiling", async () => {
    seed({ cashOnDelivery: { enabled: true, maxOrderValuePaise: 10000 } });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "COD_LIMIT_EXCEEDED",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("fails closed on a malformed switch instead of guessing", async () => {
    seed({ cashOnDelivery: { enabled: "yes" } });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 503,
      code: "BRANCH_UNAVAILABLE",
    });
  });
});

describe("idempotency and ownership", () => {
  it("replays the stored receipt instead of creating or repricing a second order", async () => {
    const first = await createCashOrder(CUSTOMER, baseInput());
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), price: 999 });
    const replay = await createCashOrder(CUSTOMER, baseInput());
    expect(replay).toEqual({ ...first, replayed: true });
    expect([...h.docs.keys()].filter((path) => path.startsWith("orders/"))).toHaveLength(1);
  });

  it("refuses the same order id for a different basket", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    await expect(
      createCashOrder(CUSTOMER, baseInput({ items: [{ productId: "p1", quantity: 2 }], expectedTotalPaise: 22575 }))
    ).rejects.toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_CONFLICT" });
  });

  it("binds an attempt replay to the requested orderId — a reused attemptId conflicts, the same orderId replays", async () => {
    const first = await createCashOrder(CUSTOMER, baseInput({ attemptId: "attempt_bound_1" }));
    await expect(
      createCashOrder(CUSTOMER, baseInput({ attemptId: "attempt_bound_1", orderId: "ord_cash_other" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect(h.docs.has("orders/ord_cash_other")).toBe(false);
    const replay = await createCashOrder(CUSTOMER, baseInput({ attemptId: "attempt_bound_1" }));
    expect(replay).toEqual({ ...first, replayed: true });
  });

  it("rejects a non-zero tip explicitly instead of persisting it unpriced", async () => {
    await expect(
      createCashOrder(CUSTOMER, baseInput({ tipAmount: 10, expectedTotalPaise: 13075 }))
    ).rejects.toMatchObject({ statusCode: 422, code: "TIP_UNSUPPORTED" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    const receipt = await createCashOrder(CUSTOMER, baseInput({ tipAmount: 0 }));
    expect(receipt.cashDuePaise).toBe(12075);
    expect(h.docs.get(`orders/${ORDER}`).tipAmount).toBe(0);
  });

  it("refuses an order id owned by another account", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    await expect(createCashOrder("customer_b", baseInput())).rejects.toMatchObject({
      statusCode: 403,
      code: "ORDER_NOT_OWNED",
    });
  });

  it("refuses a stale legacy userId alias that disagrees with the canonical customerId", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    h.docs.set(`orders/${ORDER}`, { ...h.docs.get(`orders/${ORDER}`), userId: "customer_b" });
    await expect(createCashOrder("customer_b", baseInput())).rejects.toMatchObject({
      statusCode: 403,
      code: "ORDER_NOT_OWNED",
    });
    // The canonical owner is not locked out by the stale alias.
    await expect(createCashOrder(CUSTOMER, baseInput())).resolves.toMatchObject({
      orderId: ORDER,
      replayed: true,
    });
  });

  it("keeps the userId fallback for a legacy order with no customerId", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    const legacy = { ...h.docs.get(`orders/${ORDER}`) };
    delete legacy.customerId;
    h.docs.set(`orders/${ORDER}`, legacy);
    await expect(createCashOrder(CUSTOMER, baseInput())).resolves.toMatchObject({
      orderId: ORDER,
      replayed: true,
    });
  });

  it("requires an authenticated caller", async () => {
    await expect(createCashOrder("", baseInput())).rejects.toBeInstanceOf(CashOrderError);
    await expect(createCashOrder("", baseInput())).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("delivery COD is refused at launch even with a legacy-ready branch", () => {
  const deliveryInput = (extra: Record<string, any> = {}) =>
    baseInput({
      orderType: "delivery",
      addressId: "saved_home",
      address: { lat: 21.2, lng: 72.8, city: "Surat" },
      deliveryAddress: { lat: 21.2, lng: 72.8, city: "Surat" },
      deliveryQuoteId: "dfq_cash_1",
      expectedTotalPaise: 17075,
      ...extra,
    });

  it("refuses a delivery without a quote — never a default fee", async () => {
    await expect(
      createCashOrder(CUSTOMER, deliveryInput({ deliveryQuoteId: undefined }))
    ).rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_REQUIRED" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("never creates or claims a payable cash delivery, even with courier flags ready", async () => {
    h.docs.set("delivery_fee_quotes/dfq_cash_1", {
      uid: CUSTOMER,
      branchId: "branch_a",
      dropLat: 21.2,
      dropLng: 72.8,
      fee: 50,
      expiresAt: Date.now() + 600_000,
      usedByOrderId: null,
    });
    await expect(createCashOrder(CUSTOMER, deliveryInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "COURIER_COD_DISABLED",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    expect(h.docs.get("delivery_fee_quotes/dfq_cash_1").usedByOrderId).toBeNull();
  });

  it("refuses another customer's quote and an expired one", async () => {
    h.docs.set("delivery_fee_quotes/dfq_cash_1", {
      uid: "customer_b",
      branchId: "branch_a",
      dropLat: 21.2,
      dropLng: 72.8,
      fee: 50,
      expiresAt: Date.now() + 600_000,
      usedByOrderId: null,
    });
    await expect(createCashOrder(CUSTOMER, deliveryInput())).rejects.toBeInstanceOf(CashOrderError);

    h.docs.set("delivery_fee_quotes/dfq_cash_1", {
      uid: CUSTOMER,
      branchId: "branch_a",
      dropLat: 21.2,
      dropLng: 72.8,
      fee: 50,
      expiresAt: Date.now() - 1,
      usedByOrderId: null,
    });
    await expect(createCashOrder(CUSTOMER, deliveryInput())).rejects.toBeInstanceOf(CashOrderError);
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });
});

describe("delivery cash address authority", () => {
  function seedQuote(id: string, lat: number, lng: number, fee = 50) {
    h.docs.set(`delivery_fee_quotes/${id}`, {
      uid: CUSTOMER,
      branchId: "branch_a",
      dropLat: lat,
      dropLng: lng,
      fee,
      expiresAt: Date.now() + 600_000,
      usedByOrderId: null,
    });
  }

  it("refuses a delivery cash order without a saved addressId", async () => {
    seedQuote("dfq_no_address", 21.2, 72.8);
    await expect(
      createCashOrder(
        CUSTOMER,
        baseInput({
          orderType: "delivery",
          deliveryQuoteId: "dfq_no_address",
          expectedTotalPaise: 17075,
          address: { lat: 21.2, lng: 72.8 },
        })
      )
    ).rejects.toMatchObject({ statusCode: 422, code: "ADDRESS_REQUIRED" });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("refuses a quote whose coordinates do not match the saved address", async () => {
    // The attack: quote the cheap near-store pin, then type a far address.
    // The client display record repeats the cheap pin; the saved address does
    // not, so the bind must fail 409 instead of pricing the far drop cheaply.
    seedQuote("dfq_mismatch", 23.0338, 72.5262);
    await expect(
      createCashOrder(
        CUSTOMER,
        baseInput({
          orderType: "delivery",
          addressId: "saved_home",
          address: { lat: 23.0338, lng: 72.5262, city: "Ahmedabad" },
          deliveryAddress: { lat: 23.0338, lng: 72.5262, city: "Ahmedabad" },
          deliveryQuoteId: "dfq_mismatch",
          expectedTotalPaise: 17075,
        })
      )
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DELIVERY_QUOTE_EXPIRED",
      message: /delivery address changed/i,
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    expect(h.docs.get("delivery_fee_quotes/dfq_mismatch").usedByOrderId).toBeNull();
    expect(h.docs.get(`users/${CUSTOMER}/addresses/saved_home`).lat).toBe(21.2);
  });

  it("prices from the saved address and stores it, ignoring the client display pin", async () => {
    // Zero-due lane: the launch COD gate refuses payable deliveries, so this
    // is the path that creates a real delivery cash order end to end.
    h.docs.set("branches/branch_a", {
      ...h.docs.get("branches/branch_a"),
      packagingFee: 0,
      cashOnDelivery: { enabled: false },
    });
    h.docs.set("coupons/DELIVERY_ZERO", {
      code: "DELIVERY_ZERO",
      active: true,
      discountType: "percent",
      value: 100,
      maxDiscount: null,
      minOrder: 0,
      validFromMs: null,
      validToMs: null,
      perCustomerLimit: null,
      totalCap: null,
      branchScope: "all",
      customerScope: null,
    });
    // Positive fee is required by the quote authority; rounding makes it a
    // zero-rupee fee, so the 100% coupon can take the whole bill to zero.
    seedQuote("dfq_saved_ok", 21.2, 72.8, 0.001);
    const fakePin = { lat: 23.0338, lng: 72.5262, city: "Ahmedabad" };
    const receipt = await createCashOrder(
      CUSTOMER,
      baseInput({
        orderType: "delivery",
        addressId: "saved_home",
        address: fakePin,
        deliveryAddress: fakePin,
        deliveryQuoteId: "dfq_saved_ok",
        couponCode: "DELIVERY_ZERO",
        zeroDueOnly: true,
        expectedTotalPaise: 0,
      })
    );
    const doc = h.docs.get(`orders/${ORDER}`);
    expect(receipt).toMatchObject({ orderId: ORDER, cashDuePaise: 0, replayed: false });
    expect(doc.address).toMatchObject({ lat: 21.2, lng: 72.8, city: "Surat" });
    expect(doc.deliveryAddress).toMatchObject({ lat: 21.2, lng: 72.8, city: "Surat" });
    expect(doc.address).not.toMatchObject(fakePin);
    expect(doc.deliveryQuoteId).toBe("dfq_saved_ok");
    expect(h.docs.get("delivery_fee_quotes/dfq_saved_ok").usedByOrderId).toBe(ORDER);
  });

  it("leaves counter orders untouched: no addressId, no quote, display snapshot kept", async () => {
    const display = { lat: 21.2, lng: 72.8, city: "Surat" };
    await createCashOrder(CUSTOMER, baseInput({ address: display, deliveryAddress: display }));
    const doc = h.docs.get(`orders/${ORDER}`);
    expect(doc.orderType).toBe("takeaway");
    expect(doc.address).toMatchObject(display);
    expect(doc.deliveryAddress).toMatchObject(display);
    expect(doc).not.toHaveProperty("addressId");
    expect(doc).not.toHaveProperty("deliveryQuoteId");
  });
});

describe("delivery cash prices from the quote's outlet threshold", () => {
  function seedThresholdQuote(id: string, threshold?: number, fee = 50) {
    h.docs.set(`delivery_fee_quotes/${id}`, {
      uid: CUSTOMER,
      branchId: "branch_a",
      dropLat: 21.2,
      dropLng: 72.8,
      fee,
      expiresAt: Date.now() + 600_000,
      usedByOrderId: null,
      ...(threshold !== undefined ? { freeDeliveryThresholdPaise: threshold } : {}),
    });
  }

  /**
   * Forces the server's PRICE_CHANGED refusal, which carries the bill it just
   * computed. The cash delivery lane then refuses the tender, but the returned
   * totals prove which threshold the pricing used.
   */
  async function pricedBill(quantity: number, quoteId: string) {
    return createCashOrder(
      CUSTOMER,
      baseInput({
        orderType: "delivery",
        addressId: "saved_home",
        deliveryQuoteId: quoteId,
        items: [{ productId: "p1", quantity }],
        expectedTotalPaise: 0,
      })
    ).then(
      () => null,
      (err) => err
    );
  }

  it("charges below Rs.499 and waives at/above it", async () => {
    seedThresholdQuote("dfq_thr_499_charged", 49_900);
    const charged: any = await pricedBill(4, "dfq_thr_499_charged");
    expect(charged).toMatchObject({ code: "PRICE_CHANGED" });
    expect(charged.totals).toMatchObject({
      deliveryFee: 50,
      freeDeliveryThresholdPaise: 49_900,
      freeDeliveryApplied: false,
    });

    seedThresholdQuote("dfq_thr_499_free", 49_900);
    const free: any = await pricedBill(5, "dfq_thr_499_free");
    expect(free).toMatchObject({ code: "PRICE_CHANGED" });
    expect(free.totals).toMatchObject({
      deliveryFee: 0,
      freeDeliveryThresholdPaise: 49_900,
      freeDeliveryApplied: true,
    });
  });

  it("uses Rs.300 only for a legacy quote with no stored threshold", async () => {
    seedThresholdQuote("dfq_legacy_no_threshold");
    const legacy: any = await pricedBill(4, "dfq_legacy_no_threshold");
    expect(legacy).toMatchObject({ code: "PRICE_CHANGED" });
    expect(legacy.totals).toMatchObject({
      deliveryFee: 0,
      freeDeliveryThresholdPaise: 30_000,
      freeDeliveryApplied: true,
    });
  });
});

describe("cash is collected at hand-off through the delivery OTP", () => {
  const STAFF = { uid: "staff_a", role: "branch_staff", branchIds: ["branch_a"] };

  function seedOutForDelivery(extra: Record<string, any> = {}) {
    vi.stubEnv("OTP_HMAC_SECRET", "hermetic_cash_handover_secret");
    const otp = deriveDeliveryOtp(ORDER);
    h.docs.set(`orders/${ORDER}`, {
      id: ORDER,
      customerId: CUSTOMER,
      userId: CUSTOMER,
      branchId: "branch_a",
      orderType: "delivery",
      fulfillment: "delivery",
      status: { code: "OUT_FOR_DELIVERY", label: "Out for delivery", kind: "in_progress", terminal: false },
      deliveryStatus: "dispatched",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      paymentChannel: "cash",
      cashDuePaise: 16500,
      total: 165,
      deliveryOtpHash: computeDeliveryOtpHash(otp, ORDER, 2),
      deliveryOtpVersion: 2,
      ...extra,
    });
    return otp;
  }

  it("marks the cash collected with the server's own amount", async () => {
    const otp = seedOutForDelivery();
    await expect(verifyDeliveryOtp({ orderId: ORDER, otp, caller: STAFF })).resolves.toMatchObject({
      success: true,
      orderId: ORDER,
    });
    const doc = h.docs.get(`orders/${ORDER}`);
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(doc.paymentStatus).toBe("paid");
    expect(doc.cashCollectedPaise).toBe(16500);
    expect(doc.payment).toMatchObject({ method: "cod", status: "completed", cashCollectedPaise: 16500 });
    // Never a gateway shape: a collected banknote is not a captured card.
    expect(doc.paymentChannel).toBe("cash");
    expect(doc.payment.capturedAmountPaise).toBeUndefined();
    expect(doc["payment.capturedAmountPaise"]).toBeUndefined();
  });

  it("refuses a client-typed cod order with no server cash marker", async () => {
    const otp = seedOutForDelivery({ paymentChannel: undefined, cashDuePaise: undefined });
    await expect(verifyDeliveryOtp({ orderId: ORDER, otp, caller: STAFF })).rejects.toMatchObject({
      code: "ORDER_NOT_PAID",
    });
    expect(h.docs.get(`orders/${ORDER}`).status.code).toBe("OUT_FOR_DELIVERY");
  });

  it("refuses a cash order that was already collected", async () => {
    const otp = seedOutForDelivery({ cashCollectedPaise: 16500 });
    await expect(verifyDeliveryOtp({ orderId: ORDER, otp, caller: STAFF })).rejects.toMatchObject({
      code: "ORDER_NOT_PAID",
    });
  });
});

describe("cancellation follows F24 and owes no refund on cash", () => {
  it("cancels a COD order and plans no refund", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    await expect(
      cancelOrderAsCustomer({ orderId: ORDER, uid: CUSTOMER, reason: "changed my mind" })
    ).resolves.toMatchObject({ orderId: ORDER, alreadyCancelled: false });
    const doc = h.docs.get(`orders/${ORDER}`);
    expect(doc.status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(doc.cancellationReason).toBe("changed my mind");
    // The refund planner accepts ONLY the gateway marker: cash owes nothing.
    expect(planCancelRefundObligation(doc)).toEqual({
      eligible: false,
      reason: "no_server_channel",
    });
  });

  it("still refuses a foreign account's cancel", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    await expect(
      cancelOrderAsCustomer({ orderId: ORDER, uid: "customer_b" })
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});


describe("Petpooja catalog mapping guard on cash orders", () => {
  function linkStorefrontAndProduct(product: Record<string, any>) {
    h.docs.set("stores/s1", {
      partnerBranchId: "branch_a",
      isOpen: true,
      petpoojaRestId: "rest_live",
    });
    h.docs.set("products/p1", {
      name: "Paneer Makhani Burger",
      branchId: "branch_a",
      price: 100,
      inStock: true,
      ...product,
    });
  }

  it("rejects a legacy unmapped prd_* product at checkout with 409 ITEM_UNAVAILABLE", async () => {
    linkStorefrontAndProduct({
      id: "prd_branch_a_legacy",
      restId: "rest_legacy",
      petpoojaItemId: null,
    });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("rejects a mapped item whose restId belongs to a different storefront", async () => {
    linkStorefrontAndProduct({
      restId: "rest_other",
      petpoojaItemId: "PP-1",
    });
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("accepts a product with a verified petpoojaItemId and matching restId", async () => {
    linkStorefrontAndProduct({
      restId: "rest_live",
      petpoojaItemId: "PP-1",
    });
    const receipt = await createCashOrder(CUSTOMER, baseInput());
    expect(receipt).toMatchObject({ orderId: ORDER, status: { code: "PLACED" } });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(true);
  });
});

describe("cycle 9c cash settlement stamp (real createCashOrder)", () => {
  it.each(["takeaway", "dinein"] as const)("%s cash order stamps the top level with the receipt values", async (orderType) => {
    let body = baseInput({ orderType });
    let receipt: any;
    try {
      receipt = await createCashOrder(CUSTOMER, body);
    } catch (err: any) {
      if (err?.code !== "PRICE_CHANGED") throw err;
      body = { ...body, expectedTotalPaise: err.totals.split.totalAmountPaise };
      receipt = await createCashOrder(CUSTOMER, body);
    }
    const order = h.docs.get(`orders/${ORDER}`) as any;
    expect(order.settlementEffectiveAtMs).toBe(receipt.settlementEffectiveAtMs);
    expect(order.settlementCaptureState).toBe("confirmed");
    expect(order.settlementCaptureUnresolved).toBe(false);
    expect(order.cashReceipt).toMatchObject({
      settlementEffectiveAtMs: receipt.settlementEffectiveAtMs,
      settlementCaptureState: "confirmed",
      settlementCaptureUnresolved: false,
    });
  });
});
