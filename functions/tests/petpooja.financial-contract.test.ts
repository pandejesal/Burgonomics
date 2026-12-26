import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Corrected R4 â€” the POS `total` is the RESTAURANT DUE, not the customer total
 * (owner decision 2026-10-31, after the vendor emails and branch
 * fix/petpooja-vendor-contract-20261031).
 *
 * Pinned here:
 *  - `tax_inclusive` stays TRUE and line price/final_price stay inclusive (R4
 *    first bullet is unchanged);
 *  - each line's item_tax is its exact share of gstIncluded IN PAISE, and the
 *    Tax rows are the exact sum of the serialized item tax;
 *  - a courier fee appears in delivery_charges and NOT in total;
 *  - a restaurant self-delivery fee does appear in total;
 *  - `enable_delivery` is 1 only for self-delivery;
 *  - COD `collect_cash` equals restaurant total, including takeaway;
 *  - online `collect_cash` remains zero;
 *  - the payload matches the vendor attachment's documented keys/types.
 */

const { savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  return { savedDocs };
});

const { mockDb } = vi.hoisted(() => {
  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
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
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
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

import {
  formatPetpoojaOrderPayload,
  pushOrderToPetpooja,
  PetpoojaStructuralError,
} from "../src/modules/petpooja/orderPush";
import { petpoojaFinancials, petpoojaGstLiability, restaurantLiableItemTax } from "../src/modules/petpooja/financials";
import { formatPetpoojaV21Payload } from "../src/modules/petpooja/testRunner";
import { config } from "../src/config/env";

const TAXES = [
  { id: "11", name: "CGST", rate: 2.5 },
  { id: "12", name: "SGST", rate: 2.5 },
];
const BRANCH = { id: "b1", petpoojaStoreId: "PP_B1", petpoojaTaxes: TAXES };

/**
 * 235x2 + 105x1 = 575 inclusive; included GST = round2(575 * 5/105) = 27.38;
 * packaging 15; courier 60; customer total 650.
 */
function order(extra: Record<string, any> = {}) {
  return {
    id: "ord_r4b_1",
    branchId: "b1",
    paymentMethod: "COD",
    customerName: "Aarav Mehta",
    customerPhone: "+919825100001",
    address: { street: "123 Adajan Main Rd" },
    items: [
      { id: "l1", petpoojaItemId: "101", name: "Burger", price: 235, quantity: 2 },
      { id: "l2", petpoojaItemId: "102", name: "Fries", price: 105, quantity: 1 },
    ],
    pricing: {
      foodSubtotal: 575,
      gst: 27.38,
      packagingFee: 15,
      deliveryFee: 60,
      discount: 0,
      loyaltyDiscount: 0,
      grandTotal: 650,
    },
    ...extra,
  };
}

function details(o: any, options?: { taxInclusive?: boolean }) {
  return formatPetpoojaOrderPayload(o, BRANCH, "PP_B1", "b1", o.id, undefined, undefined, undefined, options)
    .orderinfo.OrderInfo;
}

describe("R4b restaurant due, delivery flags and cash collection", () => {
  it("serializes a customer takeaway COD using its real nested fields", () => {
    const info = details(order({ fulfillment: "takeaway", paymentMethod: undefined, payment: { method: "cod" }, createdAt: "2026-11-01T09:11:08.034Z", pricing: { foodSubtotal: 10, gst: 0, packagingFee: 0, deliveryFee: 0, discount: 0, loyaltyDiscount: 0, grandTotal: 10 }, items: [{ id: "l1", petpoojaItemId: "101", name: "Item", price: 10, quantity: 1 }] }));
    expect(info.Order.details).toMatchObject({ order_type: "P", payment_type: "COD", collect_cash: "10.00", enable_delivery: 0, total: "10.00" });
  });

  it("serializes a walk-in counter order", () => {
    const info = details(order({ customerId: "cust_walkin", orderType: "dinein", paymentMethod: "cod", createdAt: { toDate: () => new Date("2026-11-01T09:11:08.034Z") }, pricing: { foodSubtotal: 10, gst: 0, packagingFee: 0, deliveryFee: 0, discount: 0, loyaltyDiscount: 0, grandTotal: 10 }, items: [{ itemId: "l1", petpoojaItemId: "101", name: "Item", price: 10, quantity: 1 }] }));
    expect(info.Order.details).toMatchObject({ order_type: "D", payment_type: "COD", collect_cash: "10.00", enable_delivery: 0, total: "10.00" });
  });

  it("uses the customer app's address-only delivery contact", () => {
    const info = details(order({ fulfillment: "delivery", customerName: undefined, customerPhone: undefined, deliveryAddress: undefined, address: { contactName: "Test Contact", contactPhone: "9825100001", line1: "Test Street" }, payment: { method: "cod" } }));
    expect(info.Customer.details).toMatchObject({ name: "Test Contact", phone: "9825100001", address: "Test Street" });
  });

  it("relays paid staff walk-in UPI and card tenders as CARD only", () => {
    for (const paymentMethod of ["upi", "razorpay"]) {
      const walkin = order({ customerId: "cust_walkin", userId: "staff_1", paymentStatus: "completed", orderType: "takeaway", paymentMethod, pricing: { grandTotal: 10, gst: 0 }, items: [{ itemId: "l1", petpoojaItemId: "101", name: "Item", price: 10, quantity: 1 }] });
      expect(details(walkin).Order.details).toMatchObject({ order_type: "P", payment_type: "CARD", collect_cash: "0.00", enable_delivery: 0, total: "10.00" });
      expect(() => details({ ...walkin, customerId: "customer_1" })).toThrow(/unverified payment type/);
      expect(() => details({ ...walkin, userId: "cust_walkin" })).toThrow(/unverified payment type/);
      expect(() => details({ ...walkin, paymentStatus: "pending" })).toThrow(/unverified payment type/);
    }
  });

  it("reads the walk-in actor from walkInActorUid on a post-A2 #3 counter sale", () => {
    // A2 #3 (preprod audit cycle 11): a walk-in no longer stamps the staff uid in
    // `userId` (that field put other customers' orders into the staff member's
    // own customer history). The actor now lives in the server-written
    // `walkInActorUid`; the paid walk-in classification must follow it, and must
    // still fail closed when neither identity is present.
    for (const paymentMethod of ["upi", "razorpay"]) {
      const walkin = order({
        customerId: "cust_walkin",
        userId: "cust_walkin",
        walkInActorUid: "staff_1",
        paymentStatus: "completed",
        orderType: "takeaway",
        paymentMethod,
        pricing: { grandTotal: 10, gst: 0 },
        items: [{ itemId: "l1", petpoojaItemId: "101", name: "Item", price: 10, quantity: 1 }],
      });
      expect(details(walkin).Order.details).toMatchObject({ order_type: "P", payment_type: "CARD", collect_cash: "0.00", total: "10.00" });
      // A blank actor is not proof of anything: no payment type, no ticket.
      expect(() => details({ ...walkin, walkInActorUid: "  " })).toThrow(/unverified payment type/);
      expect(() => details({ ...walkin, walkInActorUid: undefined })).toThrow(/unverified payment type/);
    }
  });

  it("refuses unknown fulfillment or tender", () => {
    expect(() => details(order({ fulfillment: "unknown", paymentMethod: "cod" }))).toThrow(PetpoojaStructuralError);
    expect(() => details(order({ fulfillment: "takeaway", paymentMethod: "unknown" }))).toThrow(PetpoojaStructuralError);
    expect(() => details(order({ fulfillment: "takeaway", paymentMethod: "razorpay" }))).toThrow(/unverified payment type/);
  });

  it("keeps GST-inclusive line prices and declares tax_inclusive true", () => {
    const info = details(order({ fulfillmentType: "DELIVERY" }));
    for (const line of info.OrderItem.details) {
      expect(line.tax_inclusive).toBe(true);
      expect(line.price).toBe(line.final_price);
    }
  });

  it("asserts no per-line tax for an inclusive order (vendor ruling 2026-11-02)", () => {
    const info = details(order({ fulfillmentType: "DELIVERY" }));
    // An inclusive line omits item_tax entirely and the bottom block asserts no
    // food GST, so nothing can disagree with total_tax.
    for (const line of info.OrderItem.details) {
      expect(line.tax_inclusive).toBe(true);
      expect(line).not.toHaveProperty("item_tax");
    }
    expect(info.Tax.details).toEqual([]);
    expect(Number(info.Order.details.tax_total)).toBe(0);
  });

  it("conserves item tax in paise when the menu is EXCLUSIVE", () => {
    const info = details(order({ fulfillmentType: "DELIVERY" }), { taxInclusive: false });
    const allItemTaxPaise = info.OrderItem.details.reduce(
      (sum: number, line: any) =>
        sum + line.item_tax.reduce((s: number, t: any) => s + Math.round(Number(t.amount) * 100), 0),
      0
    );
    expect(allItemTaxPaise).toBe(2738);
    expect(Number(info.Order.details.tax_total)).toBe(27.38);

    const taxRowPaise = info.Tax.details.reduce(
      (sum: number, row: any) => sum + Math.round(Number(row.tax) * 100),
      0
    );
    expect(taxRowPaise).toBe(allItemTaxPaise);
    // Per tax row, the summary equals the serialized item rows of that id.
    for (const row of info.Tax.details) {
      const fromItems = info.OrderItem.details.reduce(
        (sum: number, line: any) =>
          sum +
          line.item_tax
            .filter((t: any) => t.id === row.id)
            .reduce((s: number, t: any) => s + Math.round(Number(t.amount) * 100), 0),
        0
      );
      expect(Math.round(Number(row.tax) * 100)).toBe(fromItems);
      expect(row.restaurant_liable_amt).toBe(row.tax);
    }
  });

  it("courier delivery: the fee is in delivery_charges AND inside total (vendor ruling)", () => {
    const info = details(
      order({ fulfillmentType: "DELIVERY", paymentMethod: "COD", dispatchProvider: "borzo" })
    );
    expect(info.Order.details.delivery_charges).toBe("60.00");
    // 575 inclusive + 15 packaging + the courier's 60 = the customer's 650.
    expect(info.Order.details.total).toBe("650.00");
    expect(info.Order.details.enable_delivery).toBe(0);
    // COD: collect_cash equals total exactly.
    expect(info.Order.details.collect_cash).toBe("650.00");
    expect(info.Order.details.collect_cash).toBe(info.Order.details.total);
  });

  it("self-delivery COD: total includes the fee and cash to collect is the customer total", () => {
    const info = details(
      order({
        fulfillmentType: "DELIVERY",
        paymentMethod: "COD",
        dispatchType: "manual_branch_terminal",
      })
    );
    expect(info.Order.details.delivery_charges).toBe("60.00");
    expect(info.Order.details.total).toBe("650.00");
    expect(info.Order.details.enable_delivery).toBe(1);
    expect(info.Order.details.collect_cash).toBe("650.00");
  });

  it("self-delivery online collects no cash", () => {
    const info = details(
      order({
        fulfillmentType: "DELIVERY",
        paymentMethod: "RAZORPAY",
        paymentChannel: "razorpay",
        dispatchType: "manual_branch_terminal",
      })
    );
    expect(info.Order.details.enable_delivery).toBe(1);
    expect(info.Order.details.collect_cash).toBe("0.00");
  });

  it("takeaway COD collects the total, with no delivery charge at all", () => {
    const info = details(
      order({ fulfillmentType: "TAKEAWAY", paymentMethod: "COD", dispatchType: "manual_branch_terminal" })
    );
    // A takeaway order is delivered by nobody: a stale stored fee must not be
    // reported as a charge (that was the vendor's exact complaint).
    expect(info.Order.details.delivery_charges).toBe("0.00");
    expect(info.Order.details.total).toBe("590.00"); // 575 + 15 packaging
    expect(info.Order.details.enable_delivery).toBe(0);
    expect(info.Order.details.collect_cash).toBe("590.00");
  });

  it("applies coupon and coin discounts to the total, and reports BOTH as the ticket discount", () => {
    const o = order({ fulfillmentType: "DELIVERY", paymentMethod: "COD", dispatchProvider: "borzo" });
    o.pricing.discount = 50;
    o.pricing.loyaltyDiscount = 20;
    o.pricing.grandTotal = 580;
    const info = details(o);
    // 575 - 50 - 20 + 15 packaging + 60 courier
    expect(info.Order.details.total).toBe("580.00");
    // A5 finding 2: the POS ticket's discount must EQUAL the discount that
    // reduced the total. It used to report only the coupon (50) while the total
    // was 70 lower — till/settlement reconciliation disagreed by the coins.
    expect(info.Order.details.discount_total).toBe("70.00");
    expect(info.Order.details.discount_type).toBe("F");
    expect(info.Order.details.collect_cash).toBe("580.00");
  });
});

describe("R4b vendor attachment shape", () => {
  const fixture = JSON.parse(
    readFileSync(
      resolve(__dirname, "fixtures/petpooja-vendor-attachment-shape.json"),
      "utf8"
    )
  ).shape;

  function typeOf(value: any): string {
    if (Array.isArray(value)) return "array";
    if (value === null) return "null";
    return typeof value;
  }

  /**
   * The attachment stores TYPE NAMES as the leaf values ("string", "number",
   * "boolean"), so a leaf is compared as a declared type, not as a sample
   * value. Everything is reported, never silently skipped.
   */
  function diffShape(expected: any, actual: any, path: string, gaps: string[]): void {
    if (typeof expected === "string") {
      const actualType = typeOf(actual);
      if (actualType !== expected) {
        gaps.push(`${path}: expected ${expected}, got ${actualType}`);
      }
      return;
    }
    const expectedType = typeOf(expected);
    const actualType = typeOf(actual);
    if (expectedType !== actualType) {
      gaps.push(`${path}: expected ${expectedType}, got ${actualType}`);
      return;
    }
    if (expectedType === "array") {
      if (actual.length === 0) return;
      if (expected.length === 0) return;
      diffShape(expected[0], actual[0], `${path}[]`, gaps);
      return;
    }
    if (expectedType === "object") {
      for (const key of Object.keys(expected)) {
        if (!(key in actual)) {
          // Petpooja ruling 2026-11-02: `item_tax` is OPTIONAL and MUST be
          // absent on a tax-inclusive line. Nothing else may be missing.
          if (key === "item_tax" && actual.tax_inclusive === true) continue;
          gaps.push(`${path}.${key}: MISSING`);
          continue;
        }
        diffShape(expected[key], actual[key], `${path}.${key}`, gaps);
      }
    }
  }

  it("matches the attachment's OrderInfo keys and types", () => {
    const payload = formatPetpoojaOrderPayload(
      order({ fulfillmentType: "DELIVERY", paymentMethod: "COD", dispatchProvider: "borzo" }),
      BRANCH,
      "PP_B1",
      "b1",
      "ord_r4b_1"
    );
    const gaps: string[] = [];
    // Attachment root also carries the credentials, which this builder adds at
    // POST time (never in the payload object). Compare the orderinfo subtree.
    diffShape(fixture.orderinfo, payload.orderinfo, "orderinfo", gaps);
    expect(gaps).toEqual([]);
  });
});

describe("R4b no fabricated ids", () => {
  const base = order({ fulfillmentType: "DELIVERY", paymentMethod: "COD", dispatchProvider: "borzo" });

  it("refuses an addon without verified POS ids instead of sending 'addon' / group_id 0", () => {
    const withAddon = {
      ...base,
      items: [
        {
          id: "l1",
          petpoojaItemId: "101",
          name: "Burger",
          price: 235,
          quantity: 1,
          modifiers: [{ id: "bun_brioche", name: "Brioche Bun", priceDelta: 20 }],
        },
      ],
    };
    let err: any = null;
    try {
      formatPetpoojaOrderPayload(withAddon, BRANCH, "PP_B1", "b1", "ord_addon");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PetpoojaStructuralError);
    expect(String(err.message)).toContain("Brioche Bun");
    expect(String(err.message)).toMatch(/group|addon id/i);
  });

  it("sends verified addon ids and group ids unchanged", () => {
    const withAddon = {
      ...base,
      items: [
        {
          id: "l1",
          petpoojaItemId: "101",
          name: "Burger",
          price: 235,
          quantity: 1,
          modifiers: [
            {
              id: "local_1",
              name: "Brioche Bun",
              priceDelta: 20,
              petpoojaItemId: "201",
              petpoojaGroupId: 7,
            },
          ],
        },
      ],
    };
    const info = details(withAddon);
    expect(info.OrderItem.details[0].AddonItem.details[0]).toMatchObject({
      id: "201",
      group_id: 7,
      name: "Brioche Bun",
    });
  });

  it("refuses an unverified variation instead of sending a name/id the POS cannot match", () => {
    const withVariation = {
      ...base,
      items: [
        {
          id: "l1",
          petpoojaItemId: "101",
          name: "Burger",
          price: 235,
          quantity: 1,
          variationName: "Half",
        },
      ],
    };
    expect(() =>
      formatPetpoojaOrderPayload(withVariation, BRANCH, "PP_B1", "b1", "ord_var")
    ).toThrow(PetpoojaStructuralError);
  });

  it("leaves plain items unaffected", () => {
    expect(() => details({ ...base, fulfillmentType: "TAKEAWAY" })).not.toThrow();
  });
});

describe("R4b structural park (no relay)", () => {
  let prevMock: boolean;
  const fetchMock = vi.fn();

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = false;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    savedDocs["branches/b1"] = { ...BRANCH };
    // POS-11: the line must be priceable from the catalog so the test parks on
    // the ADD-ON mapping (its actual subject), not on a missing product.
    savedDocs["products/l1"] = { price: 235, inStock: true };
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    vi.unstubAllGlobals();
  });

  it("parks the order with an operator-visible reason and never POSTs", async () => {
    savedDocs["orders/ord_struct"] = {
      ...order({ fulfillmentType: "TAKEAWAY" }),
      id: "ord_struct",
      items: [
        {
          id: "l1",
          petpoojaItemId: "101",
          name: "Burger",
          price: 235,
          quantity: 1,
          modifiers: [{ id: "bun_brioche", name: "Brioche Bun", priceDelta: 20 }],
        },
      ],
    };
    const pushed = await pushOrderToPetpooja("ord_struct");
    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_struct"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toMatch(/Brioche Bun/);
    // Not queued for the retry worker: nothing would change on a retry.
    expect(doc.petpoojaStatus).not.toBe("pending_retry");
  });
});


/**
 * Vendor-accepted financial primitives (36cdd6b / 3c2dafc), reconciled with
 * R1/R4: all GST belongs to the restaurant; `tax_included` decides
 * whether tax is ADDED or already inside the line price.
 */
describe("financial primitives: restaurant liability and inclusive-vs-exclusive", () => {
  const line = (liability: "restaurant" | "vendor") => ({
    final_price: "200.00",
    quantity: "1",
    gst_liability: liability,
    item_tax: [
      { id: "11", amount: "5.00" },
      { id: "12", amount: "5.00" },
    ],
  });
  const base = {
    discount: 0,
    packagingFee: 20,
    deliveryFee: 40,
    customerTotal: 270,
    isDelivery: true,
    restaurantDelivery: false,
    paymentType: "COD",
  };

  it("uses the vendor's written restaurant liability regardless of captured gst_type", () => {
    expect(petpoojaGstLiability("services")).toBe("restaurant");
    expect(petpoojaGstLiability("goods")).toBe("restaurant");
    expect(petpoojaGstLiability(undefined)).toBe("restaurant");
    expect(petpoojaGstLiability("unknown")).toBe("restaurant");
  });

  it("does not allow an order discount larger than its items", () => {
    expect(() =>
      petpoojaFinancials({
        items: [],
        discount: 1,
        packagingFee: 0,
        deliveryFee: 0,
        customerTotal: 0,
        isDelivery: false,
        restaurantDelivery: false,
        paymentType: "COD",
        taxIncluded: true,
      })
    ).toThrow(/BLOCKED_CONFIGURATION/);
  });

  it("adds all restaurant GST with EXCLUSIVE prices, ignoring stale vendor liability", () => {
    const goods = petpoojaFinancials({ ...base, items: [line("restaurant")], taxIncluded: false });
    // 200 + 10 kept tax + 20 packaging + 40 delivery (vendor ruling: fee is in total)
    expect(goods.total).toBe("270.00");
    const vendor = petpoojaFinancials({ ...base, items: [line("vendor")], taxIncluded: false });
    expect(vendor.total).toBe("270.00"); // stale liability metadata cannot remove restaurant GST
    expect(goods.taxTotal).toBe("10.00");
    expect(goods.enable_delivery).toBe(0);
    expect(goods.collect_cash).toBe(goods.total);
    expect(restaurantLiableItemTax([line("vendor")], "11")).toBe(5);
  });

  it("never adds the included GST again when prices are INCLUSIVE (R1/R4)", () => {
    const goods = petpoojaFinancials({ ...base, items: [line("restaurant")], taxIncluded: true });
    const vendor = petpoojaFinancials({ ...base, items: [line("vendor")], taxIncluded: true });
    // 200 + 20 packaging + 40 delivery; the 10 inside the price is not re-added
    expect(goods.total).toBe("260.00");
    expect(vendor.total).toBe("260.00");
    // Nothing was added, so nothing is reported as added tax.
    expect(goods.taxTotal).toBe("0.00");
  });

  it.each(["COD", "ONLINE"])("balances inclusive/exclusive totals and cash for %s", (paymentType) => {
    for (const taxIncluded of [true, false]) {
      for (const mode of ["pickup", "courier", "self"] as const) {
        const result = petpoojaFinancials({ ...base, items: [line("restaurant")], taxIncluded, paymentType,
          isDelivery: mode !== "pickup", restaurantDelivery: mode === "self",
          // A pick-up order is delivered by nobody, so it carries no fee.
          deliveryFee: mode === "pickup" ? 0 : 40 });
    // The courier fee is inside total for every delivery mode (vendor ruling).
    const expected = 200 + 20 + (taxIncluded ? 0 : 10) + (mode === "pickup" ? 0 : 40);
        expect(result.total).toBe(expected.toFixed(2));        expect(result.taxTotal).toBe(taxIncluded ? "0.00" : "10.00");
        expect(result.collect_cash).toBe(paymentType === "COD" ? result.total : "0.00");
        expect(result.enable_delivery).toBe(mode === "self" ? 1 : 0);
      }
    }
  });

  it("sandbox runner declares tax_inclusive false and keeps the captured tax rows", () => {
    const payload: any = formatPetpoojaV21Payload(
      {
        scenarioId: "financial-contract",
        orderType: "delivery",
        status: "placed",
        items: [
          { id: "101", name: "Synthetic test item", price: 200, quantity: 1, isVeg: true, gstType: "goods" },
        ],
        pricing: {
          taxModel: "exclusive",
          taxInclusive: false,
          itemTotal: 200,
          discount: 0,
          gst: 11,
          foodGst: 10,
          packagingGst: 1,
          packagingFee: 20,
          deliveryFee: 40,
          grandTotal: 271,
        },
      } as any,
      "fixture_res",
      "bgx_financial_contract",
      "https://example.test/callback",
      new Date(),
      [
        { id: "11", name: "CGST", rate: 2.5 },
        { id: "12", name: "SGST", rate: 2.5 },
      ]
    );
    const info = payload.orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].tax_inclusive).toBe(false);
    expect(info.OrderItem.details[0].gst_liability).toBe("restaurant");
    // The runner is EXCLUSIVE; total carries 40 delivery + 5% packaging GST.
    expect(info.Order.details.total).toBe("271.00");
    expect(info.Order.details.tax_total).toBe("11.00");
    expect(info.Order.details.pc_tax_amount).toBe("1.00");
    expect(info.Order.details.pc_tax_percentage).toBe("5");
    expect(info.Order.details.pc_gst_details).toEqual([
      { gst_liable: "restaurant", amount: "1.00" },
    ]);
    expect(info.Tax.details.map((row: any) => row.restaurant_liable_amt)).toEqual(["5.00", "5.00"]);
    expect(info.Order.details.enable_delivery).toBe(0);
    expect(info.Order.details.collect_cash).toBe("271.00");
  });
});

describe("exclusive-GST model (owner decision 2026-12-16): KOT lines, food vs packaging GST", () => {
  const exclusiveOrder = (
    pricing: Record<string, any> = {},
    extra: Record<string, any> = {}
  ) =>
    order({
      fulfillmentType: "DELIVERY",
      paymentMethod: "COD",
      dispatchProvider: "borzo",
      ...extra,
      items: extra.items ?? [
        { id: "l1", petpoojaItemId: "101", name: "Burger", price: 235, quantity: 2 },
        { id: "l2", petpoojaItemId: "102", name: "Fries", price: 105, quantity: 1 },
      ],
      pricing: {
        taxModel: "exclusive",
        taxInclusive: false,
        foodSubtotal: 575,
        foodGst: 28.75,
        packagingFee: 15,
        packagingGst: 0.75,
        gst: 29.5,
        deliveryFee: 60,
        discount: 0,
        loyaltyDiscount: 0,
        grandTotal: 679.5,
        ...pricing,
      },
    });

  it("emits EX-GST lines with food item_tax rows, adds 5% packaging GST, and reconciles grandTotal", () => {
    const o = exclusiveOrder();
    const info = formatPetpoojaOrderPayload(o, BRANCH, "PP_B1", "b1", o.id).orderinfo.OrderInfo;
    for (const line of info.OrderItem.details) {
      expect(line.tax_inclusive).toBe(false);
      expect(Array.isArray(line.item_tax)).toBe(true);
      expect(line.price).toBe(line.final_price);
    }
    const itemTaxPaise = info.OrderItem.details.reduce(
      (sum: number, line: any) =>
        sum + line.item_tax.reduce((s: number, t: any) => s + Math.round(Number(t.amount) * 100), 0),
      0
    );
    expect(itemTaxPaise).toBe(2875); // FOOD GST only; packaging GST excluded
    const taxRowPaise = info.Tax.details.reduce(
      (sum: number, row: any) => sum + Math.round(Number(row.tax) * 100),
      0
    );
    expect(taxRowPaise).toBe(2875);
    expect(info.Order.details).toMatchObject({
      packing_charges: "15.00",
      pc_tax_amount: "0.75",
      pc_tax_percentage: "5",
      dc_tax_percentage: "0",
      dc_tax_amount: "0.00",
      tax_total: "29.50",
      total: "679.50",
      collect_cash: "679.50",
    });
    expect(info.Order.details.pc_gst_details).toEqual([
      { gst_liable: "restaurant", amount: "0.75" },
    ]);
    expect(info.Order.details.dc_gst_details).toEqual([
      { gst_liable: "restaurant", amount: "0.00" },
    ]);
  });

  it("falls back to gst - packagingGst when pricing.foodGst is absent", () => {
    const o = exclusiveOrder({ foodGst: undefined });
    const info = formatPetpoojaOrderPayload(o, BRANCH, "PP_B1", "b1", o.id).orderinfo.OrderInfo;
    const itemTaxPaise = info.OrderItem.details.reduce(
      (sum: number, line: any) =>
        sum + line.item_tax.reduce((s: number, t: any) => s + Math.round(Number(t.amount) * 100), 0),
      0
    );
    expect(itemTaxPaise).toBe(2875);
    expect(info.Order.details.tax_total).toBe("29.50");
    expect(info.Order.details.total).toBe("679.50");
  });

  it("ignores the per-item captured catalog taxInclusive flag for new exclusive orders", () => {
    const o = exclusiveOrder();
    const catalogLines = [
      {
        unitPrice: 235,
        name: "Burger",
        posItemId: "101",
        addons: [],
        taxInclusive: true,
      },
      {
        unitPrice: 105,
        name: "Fries",
        posItemId: "102",
        addons: [],
        taxInclusive: null as any,
      },
    ];
    const info = formatPetpoojaOrderPayload(
      o,
      BRANCH,
      "PP_B1",
      "b1",
      o.id,
      undefined,
      catalogLines
    ).orderinfo.OrderInfo;
    for (const line of info.OrderItem.details) {
      expect(line.tax_inclusive).toBe(false);
      expect(Array.isArray(line.item_tax)).toBe(true);
    }
  });

  it("charges packaging GST without blocking on missing branch tax rows when food GST is 0", () => {
    const o = exclusiveOrder(
      {
        foodSubtotal: 200,
        foodGst: 0,
        packagingFee: 15,
        packagingGst: 0.75,
        gst: 0.75,
        deliveryFee: 0,
        grandTotal: 215.75,
      },
      {
        items: [{ id: "l1", petpoojaItemId: "101", name: "Burger", price: 200, quantity: 1 }],
      }
    );
    const branchNoTaxes = { id: "b1", petpoojaStoreId: "PP_B1", petpoojaTaxes: [] };
    const info = formatPetpoojaOrderPayload(o, branchNoTaxes, "PP_B1", "b1", o.id).orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].item_tax).toEqual([]);
    expect(info.Tax.details).toEqual([]);
    expect(info.Order.details.pc_tax_amount).toBe("0.75");
    expect(info.Order.details.pc_tax_percentage).toBe("5");
    expect(info.Order.details.tax_total).toBe("0.75");
    expect(info.Order.details.total).toBe("215.75");
  });

  it("still blocks an exclusive order with positive food GST but no captured tax rows", () => {
    const o = exclusiveOrder();
    const branchNoTaxes = { id: "b1", petpoojaStoreId: "PP_B1", petpoojaTaxes: [] };
    expect(() =>
      formatPetpoojaOrderPayload(o, branchNoTaxes, "PP_B1", "b1", o.id)
    ).toThrow(/positive order GST has no matched tax rows/);
  });
});

/**
 * Audit finding (KOT tax allocation): the food GST used to be divided EVENLY
 * across every captured outlet row, so an outlet catalogue of CGST 2.5 +
 * SGST 2.5 + an 18% packing/service row printed 6% of rate against a 5% amount
 * and put packing tax on the food lines. Only the rows that COMPOSE the food
 * rate may carry food GST now, and an outlet whose catalogue cannot represent
 * it parks instead of asserting a percentage the amounts do not follow.
 */
describe("exclusive food-GST row selection (mixed outlet catalogue)", () => {
  const MIXED_TAXES = [
    { id: "11", name: "CGST", rate: 2.5 },
    { id: "12", name: "SGST", rate: 2.5 },
    { id: "13", name: "Packing GST", rate: 18 },
  ];
  const paiseOf = (wire: string) => Math.round(Number(wire) * 100);
  const lineRows = (line: any) => (line.item_tax || []) as Array<{ id: string; amount: string; tax_percentage: string }>;

  // 575 pre-GST food -> 28.75 food GST (5%), packaging 15 -> 0.75 packaging GST.
  const exclusivePricing = (overrides: Record<string, any> = {}) => ({
    taxModel: "exclusive",
    taxInclusive: false,
    foodSubtotal: 575,
    foodGst: 28.75,
    packagingFee: 15,
    packagingGst: 0.75,
    gst: 29.5,
    deliveryFee: 0,
    discount: 0,
    loyaltyDiscount: 0,
    grandTotal: 619.5,
    ...overrides,
  });
  const twoItems = () => [
    { id: "l1", petpoojaItemId: "101", name: "Burger", price: 235, quantity: 2 },
    { id: "l2", petpoojaItemId: "102", name: "Fries", price: 105, quantity: 1 },
  ];
  const build = (
    taxes: Array<{ id: string; name: string; rate: number }>,
    pricing: Record<string, any> = {},
    items: any[] = twoItems()
  ) =>
    formatPetpoojaOrderPayload(
      order({ fulfillmentType: "DELIVERY", paymentMethod: "COD", items, pricing: exclusivePricing(pricing) }),
      { id: "b1", petpoojaStoreId: "PP_B1", petpoojaTaxes: taxes },
      "PP_B1",
      "b1",
      "ord_rows"
    ).orderinfo.OrderInfo;

  it("splits 5% food GST across the CGST/SGST pair only, never the 18% packing row", () => {
    const info = build(MIXED_TAXES);
    // The bottom Tax block is the SELECTED food subset, exact sum included.
    expect(info.Tax.details.map((row: any) => row.id)).toEqual(["11", "12"]);
    expect(info.Tax.details.map((row: any) => row.price)).toEqual(["2.5", "2.5"]);
    const summaryPaise = info.Tax.details.reduce(
      (sum: number, row: any) => sum + paiseOf(row.tax),
      0
    );
    expect(summaryPaise).toBe(2875);
    for (const line of info.OrderItem.details) {
      const rows = lineRows(line);
      expect(rows.map((row) => row.id)).toEqual(["11", "12"]);
      expect(rows.map((row) => row.tax_percentage)).toEqual(["2.5", "2.5"]);
      // Rate-weighted (2.5/2.5 => as close to 50/50 as paise allows).
      expect(Math.abs(paiseOf(rows[0].amount) - paiseOf(rows[1].amount))).toBeLessThanOrEqual(1);
    }
    const itemPaise = info.OrderItem.details.reduce(
      (sum: number, line: any) => sum + lineRows(line).reduce((n, row) => n + paiseOf(row.amount), 0),
      0
    );
    expect(itemPaise).toBe(summaryPaise);
    // Packaging GST stays in the Order's packing fields, never in food rows.
    expect(info.Order.details.pc_tax_amount).toBe("0.75");
    expect(info.Order.details.pc_tax_percentage).toBe("5");
    expect(info.Order.details.tax_total).toBe("29.50");
    expect(info.Order.details.total).toBe("619.50");
  });

  it("uses a single 5% row when the outlet publishes one", () => {
    const info = build([
      { id: "15", name: "GST 5%", rate: 5 },
      { id: "13", name: "Packing GST", rate: 18 },
    ]);
    expect(info.Tax.details.map((row: any) => row.id)).toEqual(["15"]);
    expect(info.Tax.details.map((row: any) => row.tax)).toEqual(["28.75"]);
    for (const line of info.OrderItem.details) {
      const rows = lineRows(line);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: "15", tax_percentage: "5" });
    }
    const itemPaise = info.OrderItem.details.reduce(
      (sum: number, line: any) => sum + lineRows(line).reduce((n, row) => n + paiseOf(row.amount), 0),
      0
    );
    expect(itemPaise).toBe(2875);
  });

  it("prefers the fewest rows when a single 5% row and a 2.5 pair both exist", () => {
    const info = build([
      { id: "11", name: "CGST", rate: 2.5 },
      { id: "12", name: "SGST", rate: 2.5 },
      { id: "15", name: "GST 5%", rate: 5 },
    ]);
    expect(info.Tax.details.map((row: any) => row.id)).toEqual(["15"]);
  });

  it("weights the split by the captured rate instead of splitting evenly", () => {
    const info = build(
      [
        { id: "21", name: "State share", rate: 1.5 },
        { id: "22", name: "Central share", rate: 3.5 },
      ],
      { foodSubtotal: 200, foodGst: 10, packagingFee: 0, packagingGst: 0, gst: 10, grandTotal: 210 },
      [{ id: "l1", petpoojaItemId: "101", name: "Burger", price: 200, quantity: 1 }]
    );
    const rows = lineRows(info.OrderItem.details[0]);
    // 10.00 split 1.5 : 3.5 => 3.00 / 7.00, not 5.00 / 5.00.
    expect(rows.map((row) => row.amount)).toEqual(["3.00", "7.00"]);
    expect(info.Tax.details.map((row: any) => row.tax)).toEqual(["3.00", "7.00"]);
  });

  it("conserves every paise in the largest remainder (odd food GST, exact sum)", () => {
    const info = build(
      MIXED_TAXES,
      { foodSubtotal: 199, foodGst: 9.95, packagingFee: 0, packagingGst: 0, gst: 9.95, grandTotal: 208.95 },
      [{ id: "l1", petpoojaItemId: "101", name: "Burger", price: 199, quantity: 1 }]
    );
    const rows = lineRows(info.OrderItem.details[0]);
    // 9.95 across 2.5/2.5: 4.98 + 4.97 — never 4.97/4.97 with a lost paise.
    expect(rows.map((row) => row.amount)).toEqual(["4.98", "4.97"]);
    expect(rows.reduce((n, row) => n + paiseOf(row.amount), 0)).toBe(995);
    expect(info.Tax.details.map((row: any) => row.tax)).toEqual(["4.98", "4.97"]);
    expect(info.Order.details.tax_total).toBe("9.95");
    expect(info.Order.details.total).toBe("208.95");
  });

  it("blocks when the captured catalogue cannot represent 5% food GST", () => {
    for (const taxes of [
      // A lone 18% packing row: the food rate is simply not in the catalogue.
      [{ id: "13", name: "Packing GST", rate: 18 }],
      // No subset sums to 5%: 2.5, 12, 14.5 and 14.5 are all outside tolerance.
      [
        { id: "11", name: "CGST", rate: 2.5 },
        { id: "13", name: "Packing GST", rate: 12 },
      ],
    ]) {
      const caught = (() => {
        try {
          build(taxes);
          return null;
        } catch (err: any) {
          return err;
        }
      })();
      expect(caught).toBeInstanceOf(PetpoojaStructuralError);
      expect(String(caught.message)).toContain("food_gst_rows_unrepresentable");
      expect(String(caught.message)).toContain("cannot represent the 5%");
      expect(caught.gaps?.[0]?.field).toBe("Tax.details");
    }
  });
});

/**
 * Audit finding (legacy/mixed classification): a persisted order WITHOUT
 * `pricing.taxModel` is GST-inclusive by definition. A catalog flag flipped
 * after payment must not restate a paid ticket as ex-GST.
 */
describe("legacy tax-model classification (transition)", () => {
  const paiseOf = (wire: string) => Math.round(Number(wire) * 100);
  const legacyPricing = () => ({
    foodSubtotal: 575,
    gst: 27.38,
    packagingFee: 15,
    deliveryFee: 60,
    discount: 0,
    loyaltyDiscount: 0,
    grandTotal: 650,
  });

  it("keeps a legacy order inclusive even when today's catalog flag says ex-GST", () => {
    const o = order({ fulfillmentType: "DELIVERY", paymentMethod: "COD", pricing: legacyPricing() });
    const catalogLines = [
      { unitPrice: 235, name: "Burger", posItemId: "101", addons: [], taxInclusive: false },
      { unitPrice: 105, name: "Fries", posItemId: "102", addons: [], taxInclusive: false },
    ];
    const info = formatPetpoojaOrderPayload(
      o,
      BRANCH,
      "PP_B1",
      "b1",
      o.id,
      undefined,
      catalogLines
    ).orderinfo.OrderInfo;
    for (const line of info.OrderItem.details) {
      expect(line.tax_inclusive).toBe(true);
      expect(line).not.toHaveProperty("item_tax");
    }
    expect(info.Tax.details).toEqual([]);
    expect(info.Order.details.tax_total).toBe("0.00");
    // The push path's ticket-total fence compares this to pricing.grandTotal:
    // an inclusive KOT collects exactly what the legacy customer paid.
    expect(Number(info.Order.details.total) * 100).toBe(
      Math.round(o.pricing.grandTotal * 100)
    );
    expect(info.Order.details.collect_cash).toBe("650.00");
  });

  it("keeps an explicit legacy pricing.taxInclusive:false order ex-GST", () => {
    // A pre-2026-12-16 ex-GST row: GST was ADDED on the pre-GST food and no
    // packaging GST existed yet.
    const o = order({
      fulfillmentType: "DELIVERY",
      paymentMethod: "COD",
      pricing: {
        taxInclusive: false,
        foodSubtotal: 575,
        gst: 28.75,
        packagingFee: 15,
        deliveryFee: 60,
        discount: 0,
        loyaltyDiscount: 0,
        grandTotal: 678.75,
      },
    });
    const info = formatPetpoojaOrderPayload(o, BRANCH, "PP_B1", "b1", o.id).orderinfo.OrderInfo;
    for (const line of info.OrderItem.details) {
      expect(line.tax_inclusive).toBe(false);
      expect(Array.isArray(line.item_tax)).toBe(true);
    }
    const summaryPaise = info.Tax.details.reduce(
      (sum: number, row: any) => sum + paiseOf(row.tax),
      0
    );
    expect(summaryPaise).toBe(2875);
    expect(info.Order.details.tax_total).toBe("28.75");
    expect(info.Order.details.pc_tax_amount).toBe("0.00");
    expect(Number(info.Order.details.total) * 100).toBe(67875);
  });

  it("never emits a basket that mixes inclusive and ex-GST lines", () => {
    // One persisted tax model decides EVERY line, so a caller cannot produce a
    // half-inclusive ticket that no single GST allocation could explain. (The
    // formatter's mixed-basket guard would park such a basket outright; it is
    // unreachable through the order-level stamp, which is the point.)
    const o = order({ fulfillmentType: "TAKEAWAY", paymentMethod: "COD", pricing: legacyPricing() });
    const catalogLines = [
      { unitPrice: 235, name: "Burger", posItemId: "101", addons: [], taxInclusive: true },
      { unitPrice: 105, name: "Fries", posItemId: "102", addons: [], taxInclusive: false },
    ];
    const legacyInfo = formatPetpoojaOrderPayload(
      o, BRANCH, "PP_B1", "b1", o.id, undefined, catalogLines
    ).orderinfo.OrderInfo;
    expect(new Set(legacyInfo.OrderItem.details.map((line: any) => line.tax_inclusive))).toEqual(
      new Set([true])
    );

    const exclusiveInfo = formatPetpoojaOrderPayload(
      {
        ...o,
        pricing: {
          taxModel: "exclusive",
          taxInclusive: false,
          foodSubtotal: 575,
          foodGst: 28.75,
          packagingFee: 15,
          packagingGst: 0.75,
          gst: 29.5,
          deliveryFee: 0,
          discount: 0,
          loyaltyDiscount: 0,
          grandTotal: 619.5,
        },
      },
      BRANCH, "PP_B1", "b1", o.id, undefined, catalogLines
    ).orderinfo.OrderInfo;
    expect(new Set(exclusiveInfo.OrderItem.details.map((line: any) => line.tax_inclusive))).toEqual(
      new Set([false])
    );
  });

  it("rounds sub-paise amounts half-up via decimal strings (parity with taxAmounts)", () => {
    const item = (amount: string) => ({
      final_price: "1.005",
      quantity: "1",
      gst_liability: "restaurant" as const,
      item_tax: [{ id: "11", amount }],
    });
    expect(restaurantLiableItemTax([item("1.005")], "11")).toBe(1.01);
    const result = petpoojaFinancials({
      items: [item("1.005")],
      discount: 0,
      packagingFee: 0,
      deliveryFee: 0,
      customerTotal: 2.02,
      isDelivery: false,
      restaurantDelivery: false,
      paymentType: "COD",
      taxIncluded: false,
      chargeTax: 1.005,
    });
    expect(result.taxTotal).toBe("2.02");
    expect(result.total).toBe("3.03");
    expect(result.collect_cash).toBe("3.03");
  });

  it.each(["", "   ", "-1", "abc", true, null])(
    "refuses invalid financial input %j with BLOCKED_CONFIGURATION",
    (bad) => {
      expect(() =>
        restaurantLiableItemTax(
          [{ final_price: "1.00", quantity: "1", item_tax: [{ id: "11", amount: bad as any }] }],
          "11"
        )
      ).toThrow(/BLOCKED_CONFIGURATION: invalid item tax/);
    }
  );
});

