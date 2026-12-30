import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { store, state, mockDb } = vi.hoisted(() => {
  const store: Record<string, any> = {};
  const state = {
    productDocReads: 0,
    productQueryReads: 0,
    lastProductQueryLimit: 0,
    failProductReads: false,
  };
  const mockDb = {
    collection: (col: string) => ({
      doc: (id: string) => ({
        get: async () => {
          const key = `${col}/${id}`;
          if (col === "products") {
            state.productDocReads++;
            if (state.failProductReads) {
              throw new Error("simulated products doc outage");
            }
          }
          const data = store[key];
          return {
            exists: Object.prototype.hasOwnProperty.call(store, key),
            id,
            data: () => data,
          };
        },
      }),
      where: (field: string, op: string, val: any) => {
        const makeQuery = (limitN?: number): any => ({
          limit: (n: number) => {
            if (col === "products") state.lastProductQueryLimit = n;
            return makeQuery(n);
          },
          orderBy: () => makeQuery(limitN),
          get: async () => {
            if (col === "products") {
              state.productQueryReads++;
              if (state.failProductReads) {
                throw new Error("simulated products query outage");
              }
            }
            const docs = Object.entries(store)
              .filter(([key]) => key.startsWith(`${col}/`))
              .filter(([, data]) =>
                op === "==" ? data?.[field] === val : true
              )
              .slice(0, limitN ?? Number.MAX_SAFE_INTEGER)
              .map(([key, data]) => ({
                id: key.slice(col.length + 1),
                data: () => data,
              }));
            return { docs, empty: docs.length === 0 };
          },
        });
        return makeQuery();
      },
    }),
  };
  return { store, state, mockDb };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: {},
  messaging: {},
}));

import { runPetpoojaTestScenario } from "../src/modules/petpooja/testRunner";
import { config } from "../src/config/env";

const BRANCH = "branch_catalog_bind";

function seedProduct(itemId: string, fields: Record<string, any> = {}): void {
  const docId = `prod_${BRANCH}_${itemId}`;
  store[`products/${docId}`] = {
    id: docId,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Synced Item ${itemId}`,
    price: 100,
    inStock: true,
    petpoojaTaxUnsupported: false,
    petpoojaGstType: "services",
    ...fields,
  };
}

const ADDON_GROUP = (options: any[], extra: Record<string, any> = {}) => ({
  id: "8881",
  name: "Cold Beverages",
  kind: "addon",
  minSelections: 0,
  maxSelections: 1,
  posGroupId: 8881,
  options,
  ...extra,
});

const VARIATION_GROUP = (options: any[]) => ({
  id: "variation",
  name: "Size",
  kind: "variation",
  minSelections: 1,
  maxSelections: 1,
  options,
});

const FETCH_SUCCESS = {
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({ success: "1", message: "Your order is saved." }),
  json: async () => ({ success: "1", message: "Your order is saved." }),
};

describe("Petpooja testRunner live relay catalogue binding", () => {
  const fetchMock = vi.fn();
  const savedConfig = {
    mockPetpoojaPos: config.mock.petpoojaPos,
    petpooja: { ...config.petpooja },
  };

  function sentOrderInfo(): any {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as any).body));
    return body.orderinfo.OrderInfo;
  }

  /** Verifies the POS payload's totals reconcile with its own lines/taxes. */
  function assertInternallyConsistent(info: any, expectedGrandTotal: number, expectedTaxTotal: number): void {
    const lines = info.OrderItem.details;
    const lineNet = lines.reduce(
      (sum: number, line: any) => sum + Number(line.final_price) * Number(line.quantity),
      0
    );
    for (const line of lines) {
      expect(Number(line.final_price)).toBe(
        Number(line.price) - Number(line.item_discount)
      );
    }
    const summaryFoodTax = info.Tax.details.reduce(
      (sum: number, row: any) => sum + Number(row.tax),
      0
    );
    const itemTax = lines.reduce(
      (sum: number, line: any) =>
        sum +
        (line.item_tax || []).reduce(
          (n: number, row: any) => n + Number(row.amount),
          0
        ),
      0
    );
    expect(itemTax).toBeCloseTo(summaryFoodTax, 2);
    const orderDetails = info.Order.details;
    expect(
      lineNet -
        Number(orderDetails.discount_total) +
        summaryFoodTax +
        Number(orderDetails.packing_charges) +
        Number(orderDetails.pc_tax_amount) +
        Number(orderDetails.delivery_charges)
    ).toBeCloseTo(expectedGrandTotal, 2);
    expect(Number(orderDetails.total)).toBeCloseTo(expectedGrandTotal, 2);
    expect(orderDetails.collect_cash).toBe(orderDetails.total);
    expect(Number(orderDetails.tax_total)).toBeCloseTo(expectedTaxTotal, 2);
    expect(
      summaryFoodTax + Number(orderDetails.pc_tax_amount)
    ).toBeCloseTo(expectedTaxTotal, 2);
  }

  beforeEach(() => {
    for (const key of Object.keys(store)) delete store[key];
    state.productDocReads = 0;
    state.productQueryReads = 0;
    state.lastProductQueryLimit = 0;
    state.failProductReads = false;

    config.mock.petpoojaPos = false;
    config.petpooja.enabled = true;
    config.petpooja.appKey = "test_app_key";
    config.petpooja.appSecret = "test_app_secret";
    config.petpooja.accessToken = "test_access_token";

    store[`branches/${BRANCH}`] = {
      petpoojaStoreId: "pp_outlet_bind",
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
    };

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(FETCH_SUCCESS);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    config.mock.petpoojaPos = savedConfig.mockPetpoojaPos;
    Object.assign(config.petpooja, savedConfig.petpooja);
    vi.unstubAllGlobals();
  });

  it("(a) blocks addon scenarios on an outlet with no addon configuration and never calls fetch", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [],
    });

    for (const scenarioId of ["takeaway-with-modifiers", "addons"]) {
      const caught: any = await runPetpoojaTestScenario({
        scenarioId,
        branchId: BRANCH,
      }).catch((e) => e);
      expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
      expect(caught?.statusCode).toBe(409);
      expect(caught?.petpoojaDetail).toEqual([
        expect.objectContaining({ field: "OrderItem.details[].AddonItem" }),
      ]);
      expect(String(caught?.petpoojaDetail?.[0]?.reason)).toMatch(
        /synced menu has no available add-on configuration/i
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("(a) treats a placeholder group id (0) as no addon configuration", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [
        ADDON_GROUP(
          [{ id: "555001", name: "Lime Soda", price: 35, isAvailable: true }],
          { id: "0", posGroupId: 0 }
        ),
      ],
    });

    const caught: any = await runPetpoojaTestScenario({
      scenarioId: "takeaway-with-modifiers",
      branchId: BRANCH,
    }).catch((e) => e);
    expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
    expect(caught?.petpoojaDetail?.[0]?.field).toBe(
      "OrderItem.details[].AddonItem"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("(a) blocks variation scenarios on an outlet with no variation configuration and never calls fetch", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [
        ADDON_GROUP([
          { id: "555001", name: "Lime Soda", price: 35, isAvailable: true },
        ]),
      ],
    });

    const caught: any = await runPetpoojaTestScenario({
      scenarioId: "delivery-gst-fee",
      branchId: BRANCH,
    }).catch((e) => e);
    expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
    expect(caught?.statusCode).toBe(409);
    expect(caught?.petpoojaDetail).toEqual([
      expect.objectContaining({ field: "OrderItem.details[].variation_id" }),
    ]);
    expect(String(caught?.petpoojaDetail?.[0]?.reason)).toMatch(
      /synced menu has no available variation configuration/i
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("(a) blocks bulk-party-order when the outlet has variations but no addon anywhere", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [
        VARIATION_GROUP([
          {
            id: "900111",
            name: "Regular",
            price: 0,
            absolutePrice: 275,
            isAvailable: true,
            posItemId: "900111",
            posVariationId: "7772",
          },
        ]),
      ],
    });

    const caught: any = await runPetpoojaTestScenario({
      scenarioId: "bulk-party-order",
      branchId: BRANCH,
    }).catch((e) => e);
    expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
    expect(caught?.petpoojaDetail?.[0]?.field).toBe(
      "OrderItem.details[].AddonItem"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("(b) delivery-gst-fee POSTs the synced variation ids and absolutePrice with consistent totals", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 315, // base differs from the variation's absolute price: line must use 275
      customizations: [
        VARIATION_GROUP([
          {
            id: "900111",
            name: "Regular",
            price: 0,
            absolutePrice: 275,
            isAvailable: true,
            posItemId: "900111",
            posVariationId: "7772",
          },
        ]),
      ],
    });

    const result = await runPetpoojaTestScenario({
      scenarioId: "delivery-gst-fee",
      branchId: BRANCH,
    });
    expect(result.success).toBe(true);
    expect(result.simulated).toBe(false);
    expect(result.petpoojaOrderId).toBeNull();

    const info = sentOrderInfo();
    expect(info.OrderItem.details).toHaveLength(1);
    expect(info.OrderItem.details[0]).toMatchObject({
      id: "900111",
      variation_id: "7772",
      variation_name: "Regular",
      name: "Kadhai Paneer (Regular)",
      price: "275.00",
      final_price: "275.00",
      quantity: "2",
      AddonItem: { details: [] },
    });
    // 275 x 2 = 550; 5% food GST = 27.50; delivery 49 -> 626.50.
    assertInternallyConsistent(info, 626.5, 27.5);
    expect(info.Order.details).toMatchObject({
      delivery_charges: "49.00",
      packing_charges: "0.00",
      total: "626.50",
      tax_total: "27.50",
    });
    const wire = JSON.stringify(info);
    expect(wire).not.toContain("14178");
    expect(wire).not.toContain("93021");
    expect(wire).not.toContain("17259");
  });

  it("(b) takeaway-with-modifiers POSTs the synced addon option/group ids and consistent totals", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [
        ADDON_GROUP([
          { id: "555002", name: "Hidden Drink", price: 10, isAvailable: false },
          { id: "555001", name: "Lime Soda", price: 35, isAvailable: true },
        ]),
      ],
    });

    const result = await runPetpoojaTestScenario({
      scenarioId: "takeaway-with-modifiers",
      branchId: BRANCH,
    });
    expect(result.success).toBe(true);

    const info = sentOrderInfo();
    expect(info.OrderItem.details).toHaveLength(1);
    expect(info.OrderItem.details[0]).toMatchObject({
      id: "401001",
      name: "Kadhai Paneer",
      price: "275.00",
      final_price: "275.00",
      quantity: "1",
      variation_id: "",
      AddonItem: {
        details: [
          {
            id: "555001",
            name: "Lime Soda",
            group_name: "Cold Beverages",
            price: "35.00",
            group_id: 8881,
            quantity: "1",
          },
        ],
      },
    });
    // 240 + 35 = 275; food GST 13.75; packing 20 + 1.00 GST -> 309.75.
    assertInternallyConsistent(info, 309.75, 14.75);
    expect(info.Order.details).toMatchObject({
      packing_charges: "20.00",
      pc_tax_amount: "1.00",
      total: "309.75",
      tax_total: "14.75",
    });
    const wire = JSON.stringify(info);
    expect(wire).not.toContain("93021");
    expect(wire).not.toContain("17259");
  });

  it("(b) prefers an available addon option matching the scenario's preferred name", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [
        ADDON_GROUP([
          { id: "555001", name: "Lime Soda", price: 35, isAvailable: true },
          { id: "555009", name: "Coke", price: 20, isAvailable: true },
        ]),
      ],
    });

    await runPetpoojaTestScenario({
      scenarioId: "takeaway-with-modifiers",
      branchId: BRANCH,
    });
    const info = sentOrderInfo();
    expect(info.OrderItem.details[0].AddonItem.details[0]).toMatchObject({
      id: "555009",
      name: "Coke",
      price: "20.00",
      group_id: 8881,
    });
  });

  it("(b) bulk-party-order uses one combined line when a product publishes both variation and addon", async () => {
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 315,
      customizations: [
        VARIATION_GROUP([
          {
            id: "900111",
            name: "Regular",
            price: 0,
            absolutePrice: 275,
            isAvailable: true,
            posItemId: "900111",
            posVariationId: "7772",
          },
        ]),
        ADDON_GROUP([
          { id: "555001", name: "Lime Soda", price: 35, isAvailable: true },
        ]),
      ],
    });

    await runPetpoojaTestScenario({
      scenarioId: "bulk-party-order",
      branchId: BRANCH,
    });

    const info = sentOrderInfo();
    expect(info.OrderItem.details).toHaveLength(1);
    expect(info.OrderItem.details[0]).toMatchObject({
      id: "900111",
      variation_id: "7772",
      variation_name: "Regular",
      name: "Kadhai Paneer (Regular)",
      price: "310.00", // 275 absolute + 35 addon
      final_price: "310.00",
      quantity: "1",
      AddonItem: {
        details: [
          {
            id: "555001",
            name: "Lime Soda",
            group_id: 8881,
            price: "35.00",
          },
        ],
      },
    });
    // 310 + 15.50 food GST + 40 packing + 2.00 packaging GST = 367.50.
    assertInternallyConsistent(info, 367.5, 17.5);
    expect(info.Order.details).toMatchObject({
      packing_charges: "40.00",
      pc_tax_amount: "2.00",
      total: "367.50",
      tax_total: "17.50",
    });
    const wire = JSON.stringify(info);
    expect(wire).not.toContain("30672");
    expect(wire).not.toContain("14178");
    expect(wire).not.toContain("93021");
    expect(wire).not.toContain("17259");
  });

  it("(b) bulk-party-order composes a variation line and a separate addon line when no single product has both", async () => {
    seedProduct("402001", {
      name: "Paneer Tikka",
      price: 320,
      customizations: [
        VARIATION_GROUP([
          {
            id: "900111",
            name: "Full",
            price: 0,
            absolutePrice: 275,
            isAvailable: true,
            posItemId: "900111",
            posVariationId: "7772",
          },
        ]),
      ],
    });
    seedProduct("403001", {
      name: "Masala Papad",
      price: 60,
      customizations: [
        ADDON_GROUP([
          { id: "555001", name: "Lime Soda", price: 15, isAvailable: true },
        ]),
      ],
    });

    await runPetpoojaTestScenario({
      scenarioId: "bulk-party-order",
      branchId: BRANCH,
    });

    const info = sentOrderInfo();
    const lines = info.OrderItem.details;
    expect(lines).toHaveLength(2);

    const variationLine = lines.find((line: any) => line.variation_id === "7772");
    expect(variationLine).toMatchObject({
      id: "900111",
      variation_id: "7772",
      variation_name: "Full",
      name: "Paneer Tikka (Full)",
      price: "275.00",
      final_price: "275.00",
      AddonItem: { details: [] },
    });

    const addonLine = lines.find(
      (line: any) => (line.AddonItem?.details || []).length > 0
    );
    expect(addonLine).toMatchObject({
      id: "403001",
      name: "Masala Papad",
      price: "75.00", // 60 base + 15 addon
      final_price: "75.00",
      variation_id: "",
      AddonItem: {
        details: [
          {
            id: "555001",
            name: "Lime Soda",
            group_name: "Cold Beverages",
            group_id: 8881,
            price: "15.00",
          },
        ],
      },
    });

    // itemTotal 275 + 75 = 350; food GST 17.50; packing 40 + 2.00 GST -> 409.50.
    assertInternallyConsistent(info, 409.5, 19.5);
    expect(info.Order.details).toMatchObject({
      total: "409.50",
      tax_total: "19.50",
    });
    const wire = JSON.stringify(info);
    expect(wire).not.toContain("30672");
    expect(wire).not.toContain("14178");
    expect(wire).not.toContain("93021");
    expect(wire).not.toContain("17259");
  });

  it("(c) dinein-basic-kot replaces absent preset ids with real synced branch items and recomputes pricing", async () => {
    seedProduct("700001", { name: "Veg Biryani", price: 180 });
    seedProduct("700002", { name: "Masala Dosa", price: 90 });

    const result = await runPetpoojaTestScenario({
      scenarioId: "dinein-basic-kot",
      branchId: BRANCH,
    });
    expect(result.success).toBe(true);

    const info = sentOrderInfo();
    expect(info.OrderItem.details.map((line: any) => line.id)).toEqual([
      "700001",
      "700002",
    ]);
    expect(info.OrderItem.details.map((line: any) => line.name)).toEqual([
      "Veg Biryani",
      "Masala Dosa",
    ]);
    expect(info.OrderItem.details.map((line: any) => line.price)).toEqual([
      "180.00",
      "90.00",
    ]);
    // 180 + 90 = 270; food GST 13.50 -> 283.50.
    assertInternallyConsistent(info, 283.5, 13.5);
    const wire = JSON.stringify(info);
    expect(wire).not.toContain("30791");
    expect(wire).not.toContain("30787");
  });

  it("(c) dinein-basic-kot keeps preferred preset ids when the branch's synced products contain them", async () => {
    seedProduct("30791", { name: "Tandoori Dahi Kebab", price: 350 });
    seedProduct("30787", { name: "French Fries", price: 220 });

    await runPetpoojaTestScenario({
      scenarioId: "dinein-basic-kot",
      branchId: BRANCH,
    });

    const info = sentOrderInfo();
    expect(info.OrderItem.details.map((line: any) => line.id)).toEqual([
      "30791",
      "30787",
    ]);
    assertInternallyConsistent(info, 598.5, 28.5);
    expect(info.Order.details).toMatchObject({
      total: "598.50",
      tax_total: "28.50",
    });
  });

  it("refuses out-of-stock, delisted, retired, deleted and non-positive-price products", async () => {
    seedProduct("800001", { price: 100, inStock: false });
    seedProduct("800002", { price: 100, delistedFromPos: true });
    seedProduct("800003", { price: 100, ghostRetired: true });
    seedProduct("800004", { price: 100, deleted: true });
    seedProduct("800005", { price: 0 });
    seedProduct("800006", { price: -5 });

    const caught: any = await runPetpoojaTestScenario({
      scenarioId: "dinein-basic-kot",
      branchId: BRANCH,
    }).catch((e) => e);
    expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
    expect(caught?.statusCode).toBe(409);
    expect(caught?.petpoojaDetail?.[0]?.field).toBe("OrderItem.details[].id");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed with BLOCKED_CONFIGURATION when the products catalogue is empty", async () => {
    const caught: any = await runPetpoojaTestScenario({
      scenarioId: "dinein-basic-kot",
      branchId: BRANCH,
    }).catch((e) => e);
    expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
    expect(caught?.statusCode).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed with BLOCKED_CONFIGURATION when the products catalogue read fails", async () => {
    seedProduct("700001", { name: "Veg Biryani", price: 180 });
    state.failProductReads = true;

    const caught: any = await runPetpoojaTestScenario({
      scenarioId: "takeaway-with-modifiers",
      branchId: BRANCH,
    }).catch((e) => e);
    expect(caught?.code).toBe("BLOCKED_CONFIGURATION");
    expect(caught?.statusCode).toBe(409);
    expect(String(caught?.petpoojaDetail?.[0]?.reason)).toMatch(
      /catalogue read failed/i
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("bounds the branch catalogue query to 30 products", async () => {
    for (let i = 0; i < 40; i++) {
      seedProduct(String(600000 + i), {
        name: `Bulk Item ${i}`,
        price: 50 + i,
      });
    }

    await runPetpoojaTestScenario({
      scenarioId: "dinein-basic-kot",
      branchId: BRANCH,
    });

    expect(state.lastProductQueryLimit).toBe(30);
    expect(state.productDocReads).toBeLessThanOrEqual(30);
    expect(state.productQueryReads).toBe(1);
  });

  it("(d) mock mode stays simulated with zero product catalogue reads and no fetch", async () => {
    config.mock.petpoojaPos = true;
    seedProduct("401001", {
      name: "Kadhai Paneer",
      price: 240,
      customizations: [],
    });

    for (const scenarioId of [
      "dinein-basic-kot",
      "takeaway-with-modifiers",
      "delivery-gst-fee",
      "bulk-party-order",
    ]) {
      const result = await runPetpoojaTestScenario({
        scenarioId,
        branchId: BRANCH,
      });
      expect(result.success).toBe(true);
      expect(result.simulated).toBe(true);
      expect(result.petpoojaOrderId).toBeNull();
      expect(result.petpoojaOrderIdReturned).toBe(false);
      expect(result.clientOrderID).toMatch(new RegExp(`^pp_test_${scenarioId}_\\d+$`));
    }

    expect(state.productDocReads).toBe(0);
    expect(state.productQueryReads).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
