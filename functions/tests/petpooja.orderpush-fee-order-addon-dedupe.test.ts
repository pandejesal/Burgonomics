import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * P1: the customer-payable delivery fee must be resolved AFTER
 * ensureAuthoritativeOrderPricing writes pricing. A COD order with no stored
 * pricing and food at/above the free-delivery threshold gets
 * pricing.deliveryFee=0 (subsidy split); relaying the raw courier quote
 * resolved before pricing overrode that and made the rider collect it.
 *
 * P2: pricing.engine charges each distinct option id once, so duplicate
 * selections (repeated, or in both customizations and modifiers) must not
 * add their price — or a second add-on row — again on the KOT.
 *
 * Mock-only, in-memory store: no network, no Firestore, no real provider.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref,
      }),
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
    };
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => {
        const query: any = {
          limit: () => query,
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .filter((k) => savedDocs[k]?.[field] === value)
              .map((k) => {
                const id = k.slice(col.length + 1);
                return { id, data: () => savedDocs[k], ref: docRef(col, id) };
              });
            return { empty: docs.length === 0, docs };
          },
        };
        return query;
      },
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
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

import { pushOrderToPetpooja } from "../src/modules/petpooja/orderPush";
import { config } from "../src/config/env";

const BRANCH = "b1";
const UID = "uid_fee_dedupe";
const DROP = { lat: 23.0338, lng: 72.5262 };
const CREATED_AT = Date.now() - 60 * 60_000;

let prevMock: boolean;
let prevEnabled: boolean;
const fetchMock = vi.fn();

function deliveredPayload(): any {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  expect(call).toBeTruthy();
  return JSON.parse(call[1].body);
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  prevEnabled = config.petpooja.enabled;
  config.petpooja.enabled = true;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ success: "1", orderID: "pp_fee_dedupe" }),
  });
  vi.stubGlobal("fetch", fetchMock);
  savedDocs[`branches/${BRANCH}`] = {
    petpoojaStoreId: "PP_B1",
    packagingFee: 15,
    petpoojaTaxes: [
      { id: "11", name: "CGST", rate: 2.5 },
      { id: "12", name: "SGST", rate: 2.5 },
    ],
  };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  config.petpooja.enabled = prevEnabled;
  vi.unstubAllGlobals();
});

describe("P1 — delivery fee resolved after pricing is written", () => {
  it("free-delivery COD with no stored pricing relays 0, not the courier quote", async () => {
    savedDocs["products/prod_free"] = {
      id: "prod_free",
      branchId: BRANCH,
      name: "Feast",
      price: 400,
      inStock: true,
      petpoojaItemId: "201",
    };
    savedDocs["delivery_fee_quotes/dfq_free"] = {
      uid: UID,
      branchId: BRANCH,
      storeId: "demo",
      dropLat: DROP.lat,
      dropLng: DROP.lng,
      fee: 60,
      provider: "borzo",
      providerQuoteId: "QTE-FREE",
      createdAtMs: CREATED_AT,
      expiresAt: CREATED_AT + 15 * 60_000,
      usedByOrderId: null,
    };
    // Deliberately NO `pricing`: ensureAuthoritativeOrderPricing must write
    // it (food 400 >= Rs.300 threshold -> free delivery, Rs.60 subsidy).
    savedDocs["orders/ord_free_no_pricing"] = {
      id: "ord_free_no_pricing",
      branchId: BRANCH,
      customerId: UID,
      userId: UID,
      customerPhone: "9123456789",
      fulfillmentType: "DELIVERY",
      paymentMethod: "COD",
      createdAtMs: CREATED_AT,
      deliveryQuoteId: "dfq_free",
      deliveryAddress: { lat: DROP.lat, lng: DROP.lng },
      items: [{ id: "l1", productId: "prod_free", name: "Feast", price: 400, quantity: 1 }],
    };

    expect(await pushOrderToPetpooja("ord_free_no_pricing")).toBe(true);

    const written = savedDocs["orders/ord_free_no_pricing"].pricing;
    expect(written.deliveryFee).toBe(0);
    expect(written.split.deliverySubsidyPaise).toBe(6000);
    // Every money copy moves with the re-price, not just `pricing`.
    const stored = savedDocs["orders/ord_free_no_pricing"];
    expect(stored.totals).toEqual(written);
    expect(stored.subtotal).toBe(written.foodSubtotal);
    expect(stored.tax).toBe(written.gst);
    expect(stored.deliveryFee).toBe(written.deliveryFee);
    expect(stored.total).toBe(written.grandTotal);

    const details = deliveredPayload().orderinfo.OrderInfo.Order.details;
    expect(details.delivery_charges).toBe("0.00");
    expect(details.total).toBe(Number(written.grandTotal).toFixed(2));
    expect(details.collect_cash).toBe(details.total);
    expect(savedDocs["orders/ord_free_no_pricing"].deliveryFeeUnverified).toBe(false);
  });

  it("re-price writes totals, flat mirrors and the draft receipt in the same write", async () => {
    savedDocs["products/prod_receipt"] = {
      id: "prod_receipt",
      branchId: BRANCH,
      name: "Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "203",
    };
    savedDocs["orders/ord_receipt_no_pricing"] = {
      id: "ord_receipt_no_pricing",
      branchId: BRANCH,
      customerId: UID,
      userId: UID,
      customerPhone: "9123456789",
      fulfillmentType: "TAKEAWAY",
      paymentMethod: "COD",
      createdAtMs: CREATED_AT,
      items: [{ id: "l1", productId: "prod_receipt", name: "Burger", price: 200, quantity: 1 }],
      // Present-but-unusable pricing still re-prices; the promo field the
      // breakdown does not know about must survive the merge.
      pricing: { grandTotal: "not-a-number", promoCode: "SAVE10" },
      onlineDraftReceipt: {
        orderId: "ord_receipt_no_pricing",
        attemptId: "att_1",
        status: { code: "PLACED", terminal: false },
        amountPaise: 1,
        totals: { grandTotal: 1, subtotal: 1 },
      },
    };

    expect(await pushOrderToPetpooja("ord_receipt_no_pricing")).toBe(true);

    const stored = savedDocs["orders/ord_receipt_no_pricing"];
    const written = stored.pricing;
    expect(written.grandTotal).toBeGreaterThan(0);
    expect(written.promoCode).toBe("SAVE10");
    // `totals` is the same bill; the promo field existed only on `pricing`.
    const { promoCode: _promo, ...totals } = written;
    expect(stored.totals).toEqual(totals);
    expect(stored.subtotal).toBe(written.foodSubtotal);
    expect(stored.tax).toBe(written.gst);
    expect(stored.deliveryFee).toBe(written.deliveryFee);
    expect(stored.total).toBe(written.grandTotal);
    // The receipt is the customer-facing copy of the same bill.
    expect(stored.onlineDraftReceipt.amountPaise).toBe(Math.round(written.grandTotal * 100));
    expect(stored.onlineDraftReceipt.totals.grandTotal).toBe(written.grandTotal);
    expect(stored.onlineDraftReceipt.orderId).toBe("ord_receipt_no_pricing");
    expect(stored.onlineDraftReceipt.attemptId).toBe("att_1");
    expect(stored.onlineDraftReceipt.status).toMatchObject({ code: "PLACED" });
  });
});

describe("P2 — duplicate option selections are charged once", () => {
  it("same add-on repeated across customizations/modifiers prices and prints once", async () => {
    savedDocs["products/prod_addon"] = {
      id: "prod_addon",
      branchId: BRANCH,
      name: "Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "202",
      customizations: [
        {
          id: "g_add",
          name: "Add-ons",
          posGroupId: 77,
          options: [{ id: "opt_cheese", name: "Cheese", price: 50 }],
        },
      ],
    };
    savedDocs["orders/ord_dup_addon"] = {
      id: "ord_dup_addon",
      branchId: BRANCH,
      customerId: UID,
      userId: UID,
      customerPhone: "9123456789",
      fulfillmentType: "TAKEAWAY",
      paymentMethod: "COD",
      createdAtMs: CREATED_AT,
      items: [
        {
          id: "l1",
          productId: "prod_addon",
          name: "Burger",
          price: 200,
          quantity: 1,
          customizations: [
            { id: "opt_cheese", name: "Cheese", price: 50 },
            { id: "opt_cheese", name: "Cheese", price: 50 },
          ],
          modifiers: [{ id: "opt_cheese", name: "Cheese", priceDelta: 50 }],
        },
      ],
      pricing: {
        foodSubtotal: 250,
        gst: 11.9,
        packagingFee: 15,
        deliveryFee: 0,
        discount: 0,
        loyaltyDiscount: 0,
        grandTotal: 265,
      },
    };

    expect(await pushOrderToPetpooja("ord_dup_addon")).toBe(true);

    const info = deliveredPayload().orderinfo.OrderInfo;
    const line = info.OrderItem.details[0];
    expect(line.price).toBe("250.00");
    expect(line.final_price).toBe("250.00");
    expect(line.AddonItem.details).toHaveLength(1);
    expect(line.AddonItem.details[0].price).toBe("50.00");
    expect(info.Order.details.total).toBe("265.00");
    expect(info.Order.details.collect_cash).toBe("265.00");
  });
});
