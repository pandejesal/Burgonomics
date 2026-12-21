import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * KOT financial/blocker follow-ups (reviewer-proven, no customer price-model
 * change):
 *  1. A reconciled ₹0 order (100% coupon, resolved == expected == 0) pushes;
 *     item-less orders block in the formatter/ensure path.
 *  2. Deterministic pre-POST financial/tax/config refusals are typed
 *     structural blocks: `blocked_configuration`, no POST, retry budget
 *     untouched — and a blocked row is resolvable by staff `retry` after the
 *     mapping/config fix (one deliberate requeue, nothing auto-retries).
 *  3. Invalid catalog line data (explicit 86, variation without a valid
 *     absolutePrice, add-on with a negative/NaN price) parks structurally
 *     instead of silently falling back/coercing.
 *  4. A present-but-undecodable `petpoojaTaxInclusive` (null included) parks
 *     instead of being assumed inclusive; absent stays legacy-allowed.
 *  6. The valid inclusive path is unchanged.
 *
 * OPEN (owner decision, deliberately NOT faked here): whether the pricing
 * engine's customer-side GST model reconciles with the KOT fence for every
 * exclusive (`petpoojaTaxInclusive:false`) menu. No test here asserts a fix
 * for that model.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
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

import {
  pushOrderToPetpooja,
  formatPetpoojaOrderPayload,
  resolvePetpoojaKotAmbiguity,
  classifyKotFailure,
} from "../src/modules/petpooja/orderPush";
import { petpoojaFinancials } from "../src/modules/petpooja/financials";
import {
  allocatePetpoojaTax,
  sumPetpoojaItemTax,
  InvalidPetpoojaTaxAmountError,
} from "../src/modules/petpooja/taxAmounts";
import {
  BlockedConfigurationError,
  isBlockedConfigurationError,
} from "../src/modules/petpooja/blockedConfiguration";
import { config } from "../src/config/env";

const BRANCH = "b_fin";
const fetchMock = vi.fn();
let prevMock: boolean;

function seedProduct(overrides: Record<string, any> = {}) {
  savedDocs["products/prod_fin"] = {
    id: "prod_fin",
    branchId: BRANCH,
    name: "Fixture Burger",
    price: 100,
    inStock: true,
    petpoojaTaxInclusive: true,
    petpoojaItemId: "101",
    ...overrides,
  };
}

function seedOrder(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    customerId: "cust_fin",
    userId: "cust_fin",
    fulfillmentType: "TAKEAWAY",
    paymentMethod: "COD",
    customerPhone: "+919825000001",
    petpoojaRetryCount: 2,
    items: [
      { id: "l1", productId: "prod_fin", name: "Fixture Burger", price: 100, quantity: 1 },
    ],
    pricing: {
      foodSubtotal: 100,
      gst: 0,
      packagingFee: 0,
      deliveryFee: 0,
      discount: 0,
      loyaltyDiscount: 0,
      grandTotal: 100,
    },
    ...overrides,
  };
}

function lastPayload(): any {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  expect(call).toBeTruthy();
  return JSON.parse(call[1].body);
}

function expectBlocked(id: string, retryCount = 2) {
  expect(fetchMock).not.toHaveBeenCalled();
  const doc = savedDocs[`orders/${id}`];
  expect(doc.petpoojaStatus).toBe("blocked_configuration");
  expect(doc.petpoojaSyncStatus).toBe("blocked_configuration");
  expect(doc.kotSyncFailed).toBe(true);
  expect(doc.petpoojaRetryCount).toBe(retryCount);
  expect(doc.petpoojaNextRetryAtMs).toBeNull();
  expect(doc.petpoojaOrderId).toBeUndefined();
  return doc;
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ success: "1", orderID: "pp_fin_1" }),
  });
  vi.stubGlobal("fetch", fetchMock);
  savedDocs[`branches/${BRANCH}`] = {
    petpoojaStoreId: "PP_FIN",
    petpoojaTaxes: [
      { id: "11", name: "CGST", rate: 2.5 },
      { id: "12", name: "SGST", rate: 2.5 },
    ],
  };
  seedProduct();
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  vi.unstubAllGlobals();
});

describe("1. reconciled zero orders push; item-less orders block", () => {
  it("pushes a 100%-coupon ₹0 COD order with total/collect_cash 0.00", async () => {
    seedOrder("ord_zero_coupon", {
      pricing: {
        foodSubtotal: 100, gst: 0, packagingFee: 0, deliveryFee: 0,
        discount: 100, loyaltyDiscount: 0, grandTotal: 0,
      },
    });

    expect(await pushOrderToPetpooja("ord_zero_coupon")).toBe(true);
    const info = lastPayload().orderinfo.OrderInfo;
    expect(info.Order.details.total).toBe("0.00");
    expect(info.Order.details.collect_cash).toBe("0.00");
    expect(info.Order.details.discount_total).toBe("100.00");
    expect(info.OrderItem.details).toHaveLength(1);
    expect(savedDocs["orders/ord_zero_coupon"].petpoojaStatus).toBe("synced");
  });

  it("blocks an item-less order in the formatter even at a reconciled ₹0", async () => {
    seedOrder("ord_no_items", {
      items: [],
      pricing: {
        foodSubtotal: 0, gst: 0, packagingFee: 0, deliveryFee: 0,
        discount: 0, loyaltyDiscount: 0, grandTotal: 0,
      },
    });

    expect(await pushOrderToPetpooja("ord_no_items")).toBe(false);
    const doc = expectBlocked("ord_no_items");
    expect(String(doc.lastPetpoojaError)).toMatch(/no items/);
    expect(() =>
      formatPetpoojaOrderPayload(savedDocs["orders/ord_no_items"], null, "PP_FIN")
    ).toThrow(/no items/);
  });

  it("blocks an item-less unpriced order in the ensure-pricing path", async () => {
    seedOrder("ord_no_items_unpriced", { items: [], pricing: undefined });

    expect(await pushOrderToPetpooja("ord_no_items_unpriced")).toBe(false);
    const doc = expectBlocked("ord_no_items_unpriced");
    expect(String(doc.lastPetpoojaError)).toMatch(/no items/);
  });
});

describe("2. deterministic financial/tax/config refusals park without burning retries", () => {
  it("discount greater than the item net blocks (no POST, retry unchanged)", async () => {
    seedOrder("ord_discount_over", {
      pricing: {
        foodSubtotal: 100, gst: 0, packagingFee: 0, deliveryFee: 0,
        discount: 150, loyaltyDiscount: 0, grandTotal: 0,
      },
    });

    expect(await pushOrderToPetpooja("ord_discount_over")).toBe(false);
    const doc = expectBlocked("ord_discount_over");
    expect(String(doc.lastPetpoojaError)).toMatch(/BLOCKED_CONFIGURATION.*discount exceeds/);
  });

  it.each([1.5, -1])("quantity %s blocks (no POST, retry unchanged)", async (quantity) => {
    const id = `ord_qty_${String(quantity).replace(".", "_").replace("-", "neg")}`;
    seedOrder(id, {
      items: [{ id: "l1", productId: "prod_fin", name: "Fixture Burger", price: 100, quantity }],
    });

    expect(await pushOrderToPetpooja(id)).toBe(false);
    const doc = expectBlocked(id);
    expect(String(doc.lastPetpoojaError)).toMatch(/invalid item quantity/);
  });

  it("an unlinked outlet blocks (no POST to a guessed outlet, retry unchanged)", async () => {
    delete savedDocs[`branches/${BRANCH}`].petpoojaStoreId;
    seedOrder("ord_unlinked");

    expect(await pushOrderToPetpooja("ord_unlinked")).toBe(false);
    const doc = expectBlocked("ord_unlinked");
    expect(String(doc.lastPetpoojaError)).toMatch(/unlinked outlet|Store ID not configured/);
  });

  it("financial/tax helpers throw the typed structural error, classified never_sent", () => {
    const baseItem = { final_price: "100.00", quantity: "1", gst_liability: "restaurant" as const };
    const financialInput = {
      items: [baseItem],
      discount: 150,
      packagingFee: 0,
      deliveryFee: 0,
      customerTotal: 0,
      isDelivery: false,
      restaurantDelivery: false,
      paymentType: "COD",
      taxIncluded: true,
    };

    let caught: any;
    try {
      petpoojaFinancials(financialInput as any);
    } catch (err: any) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BlockedConfigurationError);
    expect(caught.code).toBe("BLOCKED_CONFIGURATION");
    expect(isBlockedConfigurationError(caught)).toBe(true);
    expect(classifyKotFailure(caught)).toBe("never_sent");

    expect(() => petpoojaFinancials({ ...financialInput, discount: 0, items: [{ ...baseItem, quantity: "1.5" }] } as any))
      .toThrow(BlockedConfigurationError);
    expect(() => allocatePetpoojaTax(-1, [1])).toThrow(BlockedConfigurationError);
    expect(() => allocatePetpoojaTax(1, [0])).toThrow(BlockedConfigurationError);

    let taxCaught: any;
    try {
      sumPetpoojaItemTax([{ item_tax: [{ id: "gst", amount: "abc" }] }], "gst");
    } catch (err: any) {
      taxCaught = err;
    }
    expect(taxCaught).toBeInstanceOf(InvalidPetpoojaTaxAmountError);
    expect(taxCaught).toBeInstanceOf(BlockedConfigurationError);
    expect(isBlockedConfigurationError(taxCaught)).toBe(true);
    expect(classifyKotFailure(taxCaught)).toBe("never_sent");
  });

  it("a blocked_configuration row is resolvable: staff retry requeues exactly one attempt", async () => {
    seedOrder("ord_blocked_resolve", {
      petpoojaStatus: "blocked_configuration",
      petpoojaSyncStatus: "blocked_configuration",
      kotSyncFailed: true,
      petpoojaRetryCount: 3,
      petpoojaNextRetryAtMs: null,
    });
    const staff = { uid: "staff_fin", role: "branch_staff", branchIds: [BRANCH] };

    const result = await resolvePetpoojaKotAmbiguity("ord_blocked_resolve", "retry", staff as any);

    expect(result).toMatchObject({ resolved: "retry", pushed: false });
    // The staff decision itself POSTs nothing: it hands exactly one attempt to
    // the worker lane (fresh budget) — no auto-duplicate of a never-sent KOT.
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_blocked_resolve"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    expect(doc.kotSyncFailed).toBe(false);
    expect(doc.petpoojaRetryCount).toBe(0);
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
  });
});

describe("3. invalid catalog line data parks structurally", () => {
  it("an explicitly 86'd product never POSTs (item_now_out_of_stock)", async () => {
    seedProduct({ inStock: false });
    seedOrder("ord_86d");

    expect(await pushOrderToPetpooja("ord_86d")).toBe(false);
    const doc = expectBlocked("ord_86d");
    expect(String(doc.lastPetpoojaError)).toMatch(/item_now_out_of_stock/);
  });

  it("a product 86'd via a sibling availability flag never POSTs (item_now_out_of_stock)", async () => {
    // A staff 86 can be recorded as `isAvailable:false` (or `available:false`)
    // while `inStock` stays true; the KOT gate must apply the same triplet AND.
    seedProduct({ inStock: true, isAvailable: false });
    seedOrder("ord_86d_sibling");

    expect(await pushOrderToPetpooja("ord_86d_sibling")).toBe(false);
    const doc = expectBlocked("ord_86d_sibling");
    expect(String(doc.lastPetpoojaError)).toMatch(/item_now_out_of_stock/);
  });

  const seedVariation = (absolutePrice: any) => {
    const option: any = {
      id: "v_large", name: "Large", price: 0, isAvailable: true,
      posItemId: "101", posVariationId: "22",
    };
    if (absolutePrice !== undefined) option.absolutePrice = absolutePrice;
    seedProduct({
      price: 100,
      customizations: [
        { id: "gvar", name: "Size", kind: "variation", minSelections: 0, maxSelections: 1, options: [option] },
      ],
    });
    seedOrder("ord_variation", {
      items: [{
        id: "l1", productId: "prod_fin", name: "Fixture Burger", price: 100, quantity: 1,
        customizations: [{ id: "v_large", name: "Large" }],
      }],
    });
  };

  it.each([
    ["missing", undefined],
    ["negative", -5],
    ["non-numeric", "abc"],
  ])("a variation with %s absolutePrice blocks instead of falling back to base", async (_label, absolutePrice) => {
    fetchMock.mockClear();
    seedVariation(absolutePrice);

    expect(await pushOrderToPetpooja("ord_variation")).toBe(false);
    const doc = expectBlocked("ord_variation");
    expect(String(doc.lastPetpoojaError)).toMatch(/absolutePrice/);
  });

  it.each([
    ["negative", -5],
    ["NaN", Number.NaN],
  ])("an add-on with a %s catalog price blocks instead of coercing to 0", async (_label, price) => {
    fetchMock.mockClear();
    seedProduct({
      customizations: [
        {
          id: "g1", name: "Add-ons", kind: "addon", posGroupId: 7,
          minSelections: 0, maxSelections: 2,
          options: [{ id: "opt_cheese", name: "Cheese", price, isAvailable: true }],
        },
      ],
    });
    seedOrder("ord_addon_bad_price", {
      items: [{
        id: "l1", productId: "prod_fin", name: "Fixture Burger", price: 100, quantity: 1,
        modifiers: [{ id: "opt_cheese", name: "Cheese" }],
      }],
    });

    expect(await pushOrderToPetpooja("ord_addon_bad_price")).toBe(false);
    const doc = expectBlocked("ord_addon_bad_price");
    expect(String(doc.lastPetpoojaError)).toMatch(/invalid catalog price/);
  });
});

describe("4. undecodable tax flag parks; absent stays legacy-allowed", () => {
  it.each([
    ["null", null],
    ["string", "yes"],
  ])("petpoojaTaxInclusive %s blocks instead of assuming inclusive", async (_label, flag) => {
    fetchMock.mockClear();
    seedProduct({ petpoojaTaxInclusive: flag });
    seedOrder("ord_tax_flag");

    expect(await pushOrderToPetpooja("ord_tax_flag")).toBe(false);
    const doc = expectBlocked("ord_tax_flag");
    expect(String(doc.lastPetpoojaError)).toMatch(/tax_inclusive_undecodable/);
  });

  it("a valid inclusive order pushes unchanged (absent inStock = legacy allowed)", async () => {
    // No petpoojaTaxInclusive field and no inStock field: the legacy shape.
    const product = savedDocs["products/prod_fin"];
    delete product.petpoojaTaxInclusive;
    delete product.inStock;
    product.price = 200;
    seedOrder("ord_valid_inclusive", {
      items: [{ id: "l1", productId: "prod_fin", name: "Fixture Burger", price: 200, quantity: 1 }],
      pricing: {
        foodSubtotal: 200, gst: 9.52, packagingFee: 15, deliveryFee: 0,
        discount: 0, loyaltyDiscount: 0, grandTotal: 215,
      },
    });

    expect(await pushOrderToPetpooja("ord_valid_inclusive")).toBe(true);
    const info = lastPayload().orderinfo.OrderInfo;
    expect(info.Order.details.total).toBe("215.00");
    expect(info.Order.details.tax_total).toBe("0.00");
    expect(info.OrderItem.details[0].tax_inclusive).toBe(true);
    expect(info.OrderItem.details[0]).not.toHaveProperty("item_tax");
    expect(savedDocs["orders/ord_valid_inclusive"].petpoojaStatus).toBe("synced");
  });
});

/**
 * Audit finding (legacy/mixed classification): `pricing.taxModel` — not the
 * catalog's `petpoojaTaxInclusive` flag — decides an order's tax model. These
 * tests run the REAL push path, so the ticket-total fence (which parks a KOT
 * whose total cannot reconcile to `pricing.grandTotal`) is part of the proof.
 */
describe("5. legacy vs exclusive tax model on the push path", () => {
  it("keeps a legacy order (no taxModel) inclusive even after the catalog flag flips to ex-GST", async () => {
    fetchMock.mockClear();
    // Menu sync re-ran AFTER the customer paid and now claims an ex-GST item.
    // The persisted order carries no taxModel, so it stays GST-inclusive.
    seedProduct({ petpoojaTaxInclusive: false });
    seedOrder("ord_legacy_flag_flip", {
      pricing: {
        foodSubtotal: 100, gst: 4.76, packagingFee: 0, deliveryFee: 0,
        discount: 0, loyaltyDiscount: 0, grandTotal: 100,
      },
    });

    expect(await pushOrderToPetpooja("ord_legacy_flag_flip")).toBe(true);
    const info = lastPayload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].tax_inclusive).toBe(true);
    expect(info.OrderItem.details[0]).not.toHaveProperty("item_tax");
    expect(info.Tax.details).toEqual([]);
    expect(info.Order.details.tax_total).toBe("0.00");
    // The fence's expectation: the KOT collects exactly what was paid.
    expect(info.Order.details.total).toBe("100.00");
    expect(info.Order.details.collect_cash).toBe("100.00");
    expect(savedDocs["orders/ord_legacy_flag_flip"].petpoojaStatus).toBe("synced");
  });

  it("keeps an explicit legacy pricing.taxInclusive:false order ex-GST (item_tax added on top)", async () => {
    fetchMock.mockClear();
    seedProduct({ petpoojaTaxInclusive: false });
    seedOrder("ord_legacy_explicit_exclusive", {
      pricing: {
        // The pre-2026-12-16 ex-GST fixture stamp: GST was ADDED, no packaging GST.
        taxInclusive: false,
        foodSubtotal: 100, gst: 5, packagingFee: 0, deliveryFee: 0,
        discount: 0, loyaltyDiscount: 0, grandTotal: 105,
      },
    });

    expect(await pushOrderToPetpooja("ord_legacy_explicit_exclusive")).toBe(true);
    const info = lastPayload().orderinfo.OrderInfo;
    const line = info.OrderItem.details[0];
    expect(line.tax_inclusive).toBe(false);
    expect(line.item_tax.map((row: any) => row.amount)).toEqual(["2.50", "2.50"]);
    expect(info.Tax.details.map((row: any) => row.id)).toEqual(["11", "12"]);
    expect(info.Tax.details.map((row: any) => row.tax)).toEqual(["2.50", "2.50"]);
    expect(info.Order.details.tax_total).toBe("5.00");
    expect(info.Order.details.total).toBe("105.00");
  });

  it("parks a legacy order whose stored total includes GST it never declared", async () => {
    fetchMock.mockClear();
    // No taxModel and no explicit taxInclusive: the order is legacy-inclusive
    // (total 100), but its stored grandTotal is 105 — an exclusive-shaped
    // total. The ticket fence must NOT print an inclusive KOT that under-
    // collects, nor invent item_tax the order never declared.
    seedProduct({ petpoojaTaxInclusive: false });
    seedOrder("ord_legacy_ambiguous_total", {
      pricing: {
        foodSubtotal: 100, gst: 5, packagingFee: 0, deliveryFee: 0,
        discount: 0, loyaltyDiscount: 0, grandTotal: 105,
      },
    });

    expect(await pushOrderToPetpooja("ord_legacy_ambiguous_total")).toBe(false);
    const doc = expectBlocked("ord_legacy_ambiguous_total");
    expect(String(doc.lastPetpoojaError)).toMatch(/does not reconcile to the customer grandTotal/);
  });

  it("excludes an unrelated 18% packing row from an exclusive order's food GST", async () => {
    fetchMock.mockClear();
    savedDocs[`branches/${BRANCH}`].petpoojaTaxes = [
      { id: "11", name: "CGST", rate: 2.5 },
      { id: "12", name: "SGST", rate: 2.5 },
      { id: "13", name: "Packing GST", rate: 18 },
    ];
    seedProduct({ petpoojaTaxInclusive: false });
    seedOrder("ord_exclusive_mixed_rows", {
      pricing: {
        taxModel: "exclusive", taxInclusive: false,
        foodSubtotal: 100, foodGst: 5, packagingFee: 0, packagingGst: 0,
        gst: 5, deliveryFee: 0, discount: 0, loyaltyDiscount: 0, grandTotal: 105,
      },
    });

    expect(await pushOrderToPetpooja("ord_exclusive_mixed_rows")).toBe(true);
    const info = lastPayload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].item_tax.map((row: any) => row.id)).toEqual(["11", "12"]);
    expect(info.Tax.details.map((row: any) => row.id)).toEqual(["11", "12"]);
    expect(info.Tax.details.map((row: any) => row.price)).toEqual(["2.5", "2.5"]);
    expect(info.Order.details.tax_total).toBe("5.00");
    expect(info.Order.details.total).toBe("105.00");
  });

  it("parks an exclusive order when the captured catalogue cannot represent 5% food GST", async () => {
    fetchMock.mockClear();
    savedDocs[`branches/${BRANCH}`].petpoojaTaxes = [
      { id: "13", name: "Packing GST", rate: 18 },
    ];
    seedProduct({ petpoojaTaxInclusive: false });
    seedOrder("ord_exclusive_unrepresentable", {
      pricing: {
        taxModel: "exclusive", taxInclusive: false,
        foodSubtotal: 100, foodGst: 5, packagingFee: 0, packagingGst: 0,
        gst: 5, deliveryFee: 0, discount: 0, loyaltyDiscount: 0, grandTotal: 105,
      },
    });

    expect(await pushOrderToPetpooja("ord_exclusive_unrepresentable")).toBe(false);
    const doc = expectBlocked("ord_exclusive_unrepresentable");
    expect(String(doc.lastPetpoojaError)).toMatch(/food_gst_rows_unrepresentable/);
    expect(String(doc.lastPetpoojaError)).toMatch(/cannot represent the 5%/);
    expect(doc.petpoojaOrderId).toBeUndefined();
  });
});
