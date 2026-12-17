import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * POS-11: the POS line price must come from the SERVER CATALOG, not from the
 * price written on the order document (client-written), which now feeds POS
 * `total` through the restaurant-due calculation.
 *
 * Pinned here: a doc line claiming ₹1 for a ₹500 catalog item is relayed at
 * ₹500 (and the POS total follows), and an item that cannot be priced from the
 * catalog parks the order instead of falling back to the document's price.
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

import { pushOrderToPetpooja } from "../src/modules/petpooja/orderPush";
import { config } from "../src/config/env";

const BRANCH = "b_price";
const UID = "uid_price";

let prevMock: boolean;
const fetchMock = vi.fn();

function seedOrder(id: string, items: any[]) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    customerId: UID,
    userId: UID,
    fulfillmentType: "TAKEAWAY",
    paymentMethod: "COD",
    createdAtMs: Date.now() - 60_000,
    items,
    // Server-stamped cart total for the CORRECT price (500 + 15 packing).
    pricing: {
      foodSubtotal: 500,
      gst: 23.81,
      packagingFee: 15,
      deliveryFee: 0,
      discount: 0,
      loyaltyDiscount: 0,
      grandTotal: 515,
    },
  };
}

function payload(): any {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  expect(call).toBeTruthy();
  return JSON.parse(call[1].body);
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ success: "1", orderID: "pp_price_1" }),
  });
  vi.stubGlobal("fetch", fetchMock);
  savedDocs[`branches/${BRANCH}`] = {
    petpoojaStoreId: "PP_B",
    petpoojaTaxes: [
      { id: "11", name: "CGST", rate: 2.5 },
      { id: "12", name: "SGST", rate: 2.5 },
    ],
  };
  savedDocs["products/prod_500"] = {
    id: "prod_500",
    branchId: BRANCH,
    // #19: the printed KOT name is the catalog name.
    name: "Big Burger",
    price: 500,
    inStock: true,
    // P1-J: the POS identity lives on the catalog document.
    petpoojaItemId: "101",
  };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  vi.unstubAllGlobals();
});

describe("POS-11 POS line prices come from the catalog", () => {
  it("relays the catalog price even when the order line claims ₹1", async () => {
    seedOrder("ord_price", [
      { id: "l1", petpoojaItemId: "101", name: "Big", productId: "prod_500", price: 1, quantity: 1 },
    ]);
    expect(await pushOrderToPetpooja("ord_price")).toBe(true);

    const info = payload().orderinfo.OrderInfo;
    // #19: the printed name is the catalog name, not the order line's "Big".
    expect(info.OrderItem.details[0].name).toBe("Big Burger");
    expect(info.OrderItem.details[0].price).toBe("500.00");
    expect(info.OrderItem.details[0].final_price).toBe("500.00");
    // Total follows the catalog price: 500 + 15 packing.
    expect(info.Order.details.total).toBe("515.00");
    // Inclusive menu: the included GST is not asserted on the wire.
    expect(info.Order.details.tax_total).toBe("0.00");
  });

  it("prices a line by line index when the doc mixes a real and a cheap line", async () => {
    savedDocs["products/prod_199"] = {
      id: "prod_199",
      branchId: BRANCH,
      name: "Cheap Fries",
      price: 199,
      inStock: true,
      petpoojaItemId: "101",
    };
    // The expensive line's catalog document carries its own POS identity.
    savedDocs["products/prod_500"] = {
      ...savedDocs["products/prod_500"],
      petpoojaItemId: "102",
    };
    seedOrder("ord_price_mix", [
      { id: "l1", petpoojaItemId: "101", name: "Cheap", productId: "prod_199", price: 1, quantity: 1 },
      { id: "l2", petpoojaItemId: "102", name: "Big", productId: "prod_500", price: 1, quantity: 2 },
    ]);
    // Catalog-priced lines: 199 + 500 x2 = 1199, plus 15 packing.
    savedDocs["orders/ord_price_mix"].pricing = {
      ...savedDocs["orders/ord_price_mix"].pricing,
      foodSubtotal: 1199,
      grandTotal: 1214,
    };
    expect(await pushOrderToPetpooja("ord_price_mix")).toBe(true);
    const lines = payload().orderinfo.OrderInfo.OrderItem.details;
    expect(lines.map((l: any) => l.price)).toEqual(["199.00", "500.00"]);
    expect(lines.map((l: any) => l.final_price)).toEqual(["199.00", "500.00"]);
  });

  it("parks the order instead of falling back to the document price", async () => {
    seedOrder("ord_price_missing", [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Ghost",
        productId: "prod_missing",
        price: 1,
        quantity: 1,
      },
    ]);
    const pushed = await pushOrderToPetpooja("ord_price_missing");
    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_price_missing"].petpoojaStatus).toBe("blocked_configuration");
    expect(String(savedDocs["orders/ord_price_missing"].lastPetpoojaError)).toMatch(/Ghost/);
  });
});

describe("PAY-16 KOT option prices come from the catalog", () => {
  it("relays the catalog add-on price when the order line claims delta 0", async () => {
    savedDocs["products/prod_optioned"] = {
      id: "prod_optioned",
      branchId: BRANCH,
      name: "Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "101",
      customizations: [
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
    seedOrder("ord_option_price", [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Burger",
        productId: "prod_optioned",
        price: 200,
        quantity: 1,
        // M3: the client only names the selection; ids/price come from the
        // catalog option (no client POS ids are trusted any more).
        modifiers: [{ id: "opt_cheese", name: "Cheese", priceDelta: 0 }],
      },
    ]);
    // Catalog-priced line: 200 + the 30 add-on, plus 15 packing.
    savedDocs["orders/ord_option_price"].pricing = {
      ...savedDocs["orders/ord_option_price"].pricing,
      foodSubtotal: 230,
      grandTotal: 245,
    };
    expect(await pushOrderToPetpooja("ord_option_price")).toBe(true);
    const info = payload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].price).toBe("230.00");
    expect(info.OrderItem.details[0].final_price).toBe("230.00");
    expect(info.OrderItem.details[0].AddonItem.details[0]).toMatchObject({
      id: "opt_cheese",
      group_id: 7,
      price: "30.00",
    });
  });

  // P1: variation absolute (160) + add-on (30) = 190, order-independent.
  // The old loop overwrote unitPrice with the absolute, discarding any
  // add-on accumulated before it, so addon-first under-collected on COD.
  const seedComboCatalog = () => {
    savedDocs["products/prod_combo"] = {
      id: "prod_combo",
      branchId: BRANCH,
      name: "Burger",
      price: 100,
      inStock: true,
      petpoojaItemId: "101",
      customizations: [
        {
          id: "gvar",
          name: "Size",
          kind: "variation",
          minSelections: 1,
          maxSelections: 1,
          options: [
            { id: "v_large", name: "Large", price: 0, absolutePrice: 160, isAvailable: true, posItemId: "v_large", posVariationId: "22" },
          ],
        },
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          minSelections: 0,
          maxSelections: 2,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
  };

  it.each([
    ["variation-first", [{ id: "v_large", name: "Large" }, { id: "opt_cheese", name: "Cheese" }]],
    ["addon-first", [{ id: "opt_cheese", name: "Cheese" }, { id: "v_large", name: "Large" }]],
  ])("prices combined variation+addon as absolute+addon (%s)", async (_label, selections) => {
    seedComboCatalog();
    seedOrder("ord_combo", [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Burger",
        productId: "prod_combo",
        price: 100,
        quantity: 1,
        customizations: selections,
      },
    ]);
    savedDocs["orders/ord_combo"].pricing = {
      foodSubtotal: 190, gst: 9.05, packagingFee: 0, deliveryFee: 0,
      discount: 0, loyaltyDiscount: 0, grandTotal: 190,
    };
    expect(await pushOrderToPetpooja("ord_combo")).toBe(true);
    const line = payload().orderinfo.OrderInfo.OrderItem.details[0];
    expect(line.price).toBe("190.00");
    expect(line.final_price).toBe("190.00");
    expect(line.variation_id).toBe("22");
    expect(line.AddonItem.details[0]).toMatchObject({ id: "opt_cheese", group_id: 7, price: "30.00" });
  });

  it("parks the order when a selected option is not on the menu", async () => {
    seedOrder("ord_option_ghost", [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Burger",
        productId: "prod_500",
        price: 500,
        quantity: 1,
        modifiers: [{ id: "opt_not_real", name: "Mystery", priceDelta: 0 }],
      },
    ]);
    expect(await pushOrderToPetpooja("ord_option_ghost")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_option_ghost"].petpoojaStatus).toBe("blocked_configuration");
    expect(String(savedDocs["orders/ord_option_ghost"].lastPetpoojaError)).toMatch(/Mystery/);
  });
});

describe("#19 KOT ticket truth: catalog name and legacy selectedAddons", () => {
  it("parks (no POST) when the catalog product has no name", async () => {
    savedDocs["products/prod_noname"] = {
      id: "prod_noname",
      branchId: BRANCH,
      price: 500,
      inStock: true,
      petpoojaItemId: "101",
    };
    seedOrder("ord_noname", [
      { id: "l1", petpoojaItemId: "101", name: "Premium Label", productId: "prod_noname", price: 500, quantity: 1 },
    ]);
    expect(await pushOrderToPetpooja("ord_noname")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_noname"].petpoojaStatus).toBe("blocked_configuration");
    expect(String(savedDocs["orders/ord_noname"].lastPetpoojaError)).toMatch(/catalog name/);
  });

  it("includes legacy selectedAddons in the KOT and totals reconcile (deduped by id)", async () => {
    savedDocs["products/prod_optioned"] = {
      id: "prod_optioned",
      branchId: BRANCH,
      name: "Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "101",
      customizations: [
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
    // Legacy shape: add-ons only under `selectedAddons` (priced at push time
    // via `modifiers || selectedAddons`, previously omitted from the KOT).
    seedOrder("ord_legacy_addons", [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Tampered Label",
        productId: "prod_optioned",
        price: 1,
        quantity: 1,
        selectedAddons: [{ id: "opt_cheese", name: "Cheese", price: 30 }],
      },
    ]);
    // Catalog-priced line: 200 + 30 add-on, plus 15 packing.
    savedDocs["orders/ord_legacy_addons"].pricing = {
      ...savedDocs["orders/ord_legacy_addons"].pricing,
      foodSubtotal: 230,
      grandTotal: 245,
    };
    expect(await pushOrderToPetpooja("ord_legacy_addons")).toBe(true);
    const info = payload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].name).toBe("Burger");
    expect(info.OrderItem.details[0].price).toBe("230.00");
    expect(info.OrderItem.details[0].AddonItem.details).toHaveLength(1);
    expect(info.OrderItem.details[0].AddonItem.details[0]).toMatchObject({
      id: "opt_cheese",
      group_id: 7,
      price: "30.00",
    });
    expect(info.Order.details.total).toBe("245.00");
  });

  it("dedupes the same add-on present in both modifiers and selectedAddons", async () => {
    savedDocs["products/prod_optioned"] = {
      id: "prod_optioned",
      branchId: BRANCH,
      name: "Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "101",
      customizations: [
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
    seedOrder("ord_both_addons", [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Burger",
        productId: "prod_optioned",
        price: 200,
        quantity: 1,
        modifiers: [{ id: "opt_cheese", name: "Cheese", priceDelta: 30 }],
        selectedAddons: [{ id: "opt_cheese", name: "Cheese", price: 30 }],
      },
    ]);
    savedDocs["orders/ord_both_addons"].pricing = {
      ...savedDocs["orders/ord_both_addons"].pricing,
      foodSubtotal: 230,
      grandTotal: 245,
    };
    expect(await pushOrderToPetpooja("ord_both_addons")).toBe(true);
    const line = payload().orderinfo.OrderInfo.OrderItem.details[0];
    expect(line.price).toBe("230.00");
    expect(line.AddonItem.details).toHaveLength(1);
    expect(payload().orderinfo.OrderInfo.Order.details.total).toBe("245.00");
  });
});

describe("paid-price snapshots (#14) + exclusive GST KOT", () => {
  const exclusivePricing = (overrides: Record<string, any> = {}) => ({
    taxModel: "exclusive",
    taxInclusive: false,
    foodSubtotal: 200,
    foodGst: 10,
    packagingFee: 15,
    packagingGst: 0.75,
    gst: 10.75,
    deliveryFee: 0,
    discount: 0,
    loyaltyDiscount: 0,
    grandTotal: 225.75,
    ...overrides,
  });

  it("uses the paid basePrice snapshot after a catalog price change and reconciles grandTotal", async () => {
    savedDocs["products/prod_snap_base"] = {
      id: "prod_snap_base",
      branchId: BRANCH,
      name: "Snapshot Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "201",
    };
    seedOrder("ord_snap_base", [
      { id: "l1", productId: "prod_snap_base", name: "Tampered", price: 1, quantity: 1 },
    ]);
    savedDocs["orders/ord_snap_base"].pricing = exclusivePricing({
      lineSnapshots: [
        { productId: "prod_snap_base", basePrice: 200, unitPrice: 200, optionPrices: {}, quantity: 1 },
      ],
    });
    // Catalog price changes AFTER payment.
    savedDocs["products/prod_snap_base"].price = 260;

    expect(await pushOrderToPetpooja("ord_snap_base")).toBe(true);
    const info = payload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].name).toBe("Snapshot Burger");
    expect(info.OrderItem.details[0].price).toBe("200.00");
    expect(info.OrderItem.details[0].final_price).toBe("200.00");
    expect(info.OrderItem.details[0].tax_inclusive).toBe(false);
    expect(Array.isArray(info.OrderItem.details[0].item_tax)).toBe(true);
    expect(info.Order.details.pc_tax_amount).toBe("0.75");
    expect(info.Order.details.pc_tax_percentage).toBe("5");
    expect(info.Order.details.pc_gst_details).toEqual([
      { gst_liable: "restaurant", amount: "0.75" },
    ]);
    expect(info.Order.details.tax_total).toBe("10.75");
    expect(info.Order.details.total).toBe("225.75");
    expect(info.Order.details.collect_cash).toBe("225.75");
    // Food GST only is allocated across item_tax/Tax rows.
    const itemTaxPaise = info.OrderItem.details[0].item_tax.reduce(
      (sum: number, row: any) => sum + Math.round(Number(row.amount) * 100),
      0
    );
    const taxRowPaise = info.Tax.details.reduce(
      (sum: number, row: any) => sum + Math.round(Number(row.tax) * 100),
      0
    );
    expect(itemTaxPaise).toBe(1000);
    expect(taxRowPaise).toBe(1000);
    expect(savedDocs["orders/ord_snap_base"].petpoojaStatus).toBe("synced");
  });

  it("uses the paid option price after an addon catalog price changes", async () => {
    savedDocs["products/prod_snap_opt"] = {
      id: "prod_snap_opt",
      branchId: BRANCH,
      name: "Option Burger",
      price: 200,
      inStock: true,
      petpoojaItemId: "202",
      customizations: [
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
    seedOrder("ord_snap_opt", [
      {
        id: "l1",
        productId: "prod_snap_opt",
        name: "Burger",
        price: 1,
        quantity: 1,
        modifiers: [{ id: "opt_cheese", name: "Cheese", priceDelta: 0 }],
      },
    ]);
    savedDocs["orders/ord_snap_opt"].pricing = exclusivePricing({
      foodSubtotal: 230,
      foodGst: 11.5,
      packagingFee: 0,
      packagingGst: 0,
      gst: 11.5,
      grandTotal: 241.5,
      lineSnapshots: [
        {
          productId: "prod_snap_opt",
          basePrice: 200,
          unitPrice: 230,
          optionPrices: { opt_cheese: 30 },
          quantity: 1,
        },
      ],
    });
    // Both base price and the addon price drift in the catalog.
    savedDocs["products/prod_snap_opt"].price = 250;
    savedDocs["products/prod_snap_opt"].customizations[0].options[0].price = 45;

    expect(await pushOrderToPetpooja("ord_snap_opt")).toBe(true);
    const info = payload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].price).toBe("230.00");
    expect(info.OrderItem.details[0].AddonItem.details[0]).toMatchObject({
      id: "opt_cheese",
      group_id: 7,
      price: "30.00",
    });
    expect(info.Order.details.total).toBe("241.50");
    expect(info.Order.details.tax_total).toBe("11.50");
  });

  it("uses paid snapshot deltas for a variation+addon line after catalog drift", async () => {
    savedDocs["products/prod_snap_combo"] = {
      id: "prod_snap_combo",
      branchId: BRANCH,
      name: "Combo Burger",
      price: 100,
      inStock: true,
      petpoojaItemId: "203",
      customizations: [
        {
          id: "gvar",
          name: "Size",
          kind: "variation",
          minSelections: 1,
          maxSelections: 1,
          options: [
            {
              id: "v_large",
              name: "Large",
              price: 60,
              absolutePrice: 160,
              isAvailable: true,
              posItemId: "v_large",
              posVariationId: "22",
            },
          ],
        },
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          minSelections: 0,
          maxSelections: 2,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
    seedOrder("ord_snap_combo", [
      {
        id: "l1",
        productId: "prod_snap_combo",
        name: "Burger",
        price: 1,
        quantity: 1,
        customizations: [{ id: "v_large", name: "Large" }],
        modifiers: [{ id: "opt_cheese", name: "Cheese" }],
      },
    ]);
    savedDocs["orders/ord_snap_combo"].pricing = exclusivePricing({
      foodSubtotal: 190,
      foodGst: 9.5,
      packagingFee: 0,
      packagingGst: 0,
      gst: 9.5,
      grandTotal: 199.5,
      lineSnapshots: [
        {
          productId: "prod_snap_combo",
          basePrice: 100,
          unitPrice: 190,
          optionPrices: { v_large: 60, opt_cheese: 30 },
          quantity: 1,
        },
      ],
    });
    // Catalog drift: base 100->150; variation delta 60->80 (absolute 160->230);
    // addon 30->45.
    const drifted = savedDocs["products/prod_snap_combo"];
    drifted.price = 150;
    drifted.customizations[0].options[0].price = 80;
    drifted.customizations[0].options[0].absolutePrice = 230;
    drifted.customizations[1].options[0].price = 45;

    expect(await pushOrderToPetpooja("ord_snap_combo")).toBe(true);
    const line = payload().orderinfo.OrderInfo.OrderItem.details[0];
    // Effective variation absolute = snapshot.basePrice 100 + delta 60 = 160,
    // plus paid addon delta 30 => 190.
    expect(line.price).toBe("190.00");
    expect(line.final_price).toBe("190.00");
    expect(line.variation_id).toBe("22");
    expect(line.AddonItem.details[0]).toMatchObject({ id: "opt_cheese", price: "30.00" });
    expect(payload().orderinfo.OrderInfo.Order.details.total).toBe("199.50");
  });

  it("gaps when a selected option is missing from snapshot.optionPrices (never falls back to catalog)", async () => {
    savedDocs["products/prod_snap_missing"] = {
      id: "prod_snap_missing",
      branchId: BRANCH,
      name: "Missing Snapshot Option",
      price: 200,
      inStock: true,
      petpoojaItemId: "204",
      customizations: [
        {
          id: "g1",
          name: "Add-ons",
          kind: "addon",
          posGroupId: 7,
          options: [{ id: "opt_cheese", name: "Cheese", price: 30, isAvailable: true }],
        },
      ],
    };
    seedOrder("ord_snap_missing_opt", [
      {
        id: "l1",
        productId: "prod_snap_missing",
        name: "Burger",
        price: 200,
        quantity: 1,
        modifiers: [{ id: "opt_cheese", name: "Cheese" }],
      },
    ]);
    savedDocs["orders/ord_snap_missing_opt"].pricing = exclusivePricing({
      lineSnapshots: [
        {
          productId: "prod_snap_missing",
          basePrice: 200,
          unitPrice: 200,
          optionPrices: {},
          quantity: 1,
        },
      ],
    });

    const pushed = await pushOrderToPetpooja("ord_snap_missing_opt");
    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_snap_missing_opt"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toMatch(/snapshot/i);
    expect(String(doc.lastPetpoojaError)).toMatch(/incomplete/i);
  });

  it("gaps when a selected variation is missing from snapshot.optionPrices", async () => {
    savedDocs["products/prod_snap_missing_var"] = {
      id: "prod_snap_missing_var",
      branchId: BRANCH,
      name: "Missing Snapshot Variation",
      price: 100,
      inStock: true,
      petpoojaItemId: "208",
      customizations: [
        {
          id: "gvar",
          name: "Size",
          kind: "variation",
          minSelections: 1,
          maxSelections: 1,
          options: [
            {
              id: "v_large",
              name: "Large",
              price: 0,
              absolutePrice: 160,
              isAvailable: true,
              posItemId: "v_large",
              posVariationId: "22",
            },
          ],
        },
      ],
    };
    seedOrder("ord_snap_missing_var", [
      {
        id: "l1",
        productId: "prod_snap_missing_var",
        name: "Burger",
        price: 100,
        quantity: 1,
        customizations: [{ id: "v_large", name: "Large" }],
      },
    ]);
    savedDocs["orders/ord_snap_missing_var"].pricing = exclusivePricing({
      foodSubtotal: 100,
      foodGst: 5,
      packagingFee: 0,
      packagingGst: 0,
      gst: 5,
      grandTotal: 105,
      lineSnapshots: [
        {
          productId: "prod_snap_missing_var",
          basePrice: 100,
          unitPrice: 100,
          optionPrices: {},
          quantity: 1,
        },
      ],
    });

    expect(await pushOrderToPetpooja("ord_snap_missing_var")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_snap_missing_var"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toMatch(/snapshot/i);
    expect(String(doc.lastPetpoojaError)).toMatch(/incomplete/i);
  });

  it("still blocks an explicitly 86'd item even when a paid snapshot exists", async () => {
    savedDocs["products/prod_snap_86"] = {
      id: "prod_snap_86",
      branchId: BRANCH,
      name: "Eighty Sixed",
      price: 200,
      inStock: false,
      petpoojaItemId: "205",
    };
    seedOrder("ord_snap_86", [
      { id: "l1", productId: "prod_snap_86", name: "Eighty Sixed", price: 200, quantity: 1 },
    ]);
    savedDocs["orders/ord_snap_86"].pricing = exclusivePricing({
      lineSnapshots: [
        { productId: "prod_snap_86", basePrice: 200, unitPrice: 200, optionPrices: {}, quantity: 1 },
      ],
    });

    expect(await pushOrderToPetpooja("ord_snap_86")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_snap_86"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toMatch(/item_now_out_of_stock/);
  });

  it("falls back to the current catalog for legacy orders with no lineSnapshots", async () => {
    savedDocs["products/prod_legacy_price"] = {
      id: "prod_legacy_price",
      branchId: BRANCH,
      name: "Legacy Burger",
      price: 600,
      inStock: true,
      petpoojaItemId: "206",
    };
    seedOrder("ord_legacy_no_snapshot", [
      { id: "l1", productId: "prod_legacy_price", name: "Legacy", price: 1, quantity: 1 },
    ]);
    savedDocs["orders/ord_legacy_no_snapshot"].pricing = {
      // Legacy GST-inclusive shape: no taxModel, no lineSnapshots.
      foodSubtotal: 600,
      gst: 28.57,
      packagingFee: 15,
      deliveryFee: 0,
      discount: 0,
      loyaltyDiscount: 0,
      grandTotal: 615,
    };

    expect(await pushOrderToPetpooja("ord_legacy_no_snapshot")).toBe(true);
    const info = payload().orderinfo.OrderInfo;
    expect(info.OrderItem.details[0].price).toBe("600.00");
    expect(info.OrderItem.details[0].tax_inclusive).toBe(true);
    expect(info.OrderItem.details[0]).not.toHaveProperty("item_tax");
    expect(info.Tax.details).toEqual([]);
    expect(info.Order.details.total).toBe("615.00");
    expect(info.Order.details.pc_tax_amount).toBe("0.00");
  });

  it("ignores a null catalog petpoojaTaxInclusive flag for new exclusive orders", async () => {
    savedDocs["products/prod_excl_null_tax"] = {
      id: "prod_excl_null_tax",
      branchId: BRANCH,
      name: "Exclusive Null Tax",
      price: 200,
      inStock: true,
      petpoojaItemId: "207",
      petpoojaTaxInclusive: null,
    };
    seedOrder("ord_excl_null_tax", [
      { id: "l1", productId: "prod_excl_null_tax", name: "Burger", price: 200, quantity: 1 },
    ]);
    savedDocs["orders/ord_excl_null_tax"].pricing = exclusivePricing({
      lineSnapshots: [
        {
          productId: "prod_excl_null_tax",
          basePrice: 200,
          unitPrice: 200,
          optionPrices: {},
          quantity: 1,
        },
      ],
    });

    expect(await pushOrderToPetpooja("ord_excl_null_tax")).toBe(true);
    const info = payload().orderinfo.OrderInfo;
    const line = info.OrderItem.details[0];
    expect(line.tax_inclusive).toBe(false);
    expect(Array.isArray(line.item_tax)).toBe(true);
    const itemTaxPaise = line.item_tax.reduce(
      (sum: number, row: any) => sum + Math.round(Number(row.amount) * 100),
      0
    );
    expect(itemTaxPaise).toBe(1000);
    expect(info.Order.details.tax_total).toBe("10.75");
    expect(info.Order.details.total).toBe("225.75");
  });
});
