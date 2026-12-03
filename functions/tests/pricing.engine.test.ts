import { describe, it, expect, vi } from "vitest";

const { mockDb } = vi.hoisted(() => {
  const couponDocs: Record<string, any> = {
    WELCOME50: { discount: 50, type: "flat", active: true },
  };
  // Authoritative catalog. The engine refuses to price a line whose product it
  // cannot look up (it will not charge the client's request price), so each
  // fixture id carries its own catalog price and availability.
  const catalogPrices: Record<string, number> = {
    prod_0: 0,
    prod_105: 105,
    prod_200: 200,
    prod_300: 300,
    prod_400: 400,
    prod_500: 500,
  };
  const mockDb = {
    collection: (col: string) => ({
      doc: (docId: string) => ({
        get: async () => {
          if (col === "coupons") {
            const coupon = couponDocs[docId];
            return coupon
              ? { exists: true, data: () => coupon }
              : { exists: false, data: () => ({}) };
          }
          if (col === "products") {
            const price = catalogPrices[docId];
            return price === undefined
              ? { exists: false, data: () => ({}) }
              : { exists: true, data: () => ({ price, inStock: true }) };
          }
          return {
            exists: true,
            data: () => ({
              royaltyPercentage: 7,
              packagingFee: 15,
            }),
          };
        },
        set: async () => {},
      }),
    }),
  };
  return { mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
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
  calculateOrderPricing,
  computeItemUnitPrice,
  repriceOrderForVerification,
} from "../src/modules/payments/pricing.engine";
import { brandCommissionForNetFood } from "../src/modules/payments/brandCommission";

/** The brand's 5% + 18% GST cut on a GST-inclusive net-food amount. */
function expectedCommission(netFoodRupees: number) {
  return brandCommissionForNetFood(Math.round(netFoodRupees * 100));
}

describe("Pricing Engine", () => {
  it("calculates item unit price with modifiers and customizations", () => {
    const item = {
      id: "item_1",
      productId: "prod_1",
      name: "Smash Burger",
      price: 199,
      quantity: 1,
      customizations: [{ id: "c1", name: "Extra Cheese", price: 30 }],
      modifiers: [{ id: "m1", name: "Gluten Free Bun", priceDelta: 20 }],
    };

    const unitPrice = computeItemUnitPrice(item);
    expect(unitPrice).toBe(249);
  });

  it("prices a delivery below Rs.300 with the courier quote, GST and commission", async () => {
    const breakdown = await calculateOrderPricing({
      items: [{ id: "1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "delivery",
      deliveryFee: 50,
      serverDeliveryFee: 35,
      packagingFee: 15,
    });

    expect(breakdown.foodSubtotal).toBe(200);
    expect(breakdown.packagingFee).toBe(15);
    // Client-sent 50 is ignored: the server courier quote is Rs.35.
    expect(breakdown.deliveryFee).toBe(35);
    expect(breakdown.freeDeliveryApplied).toBe(false);
    expect(breakdown.gst).toBe(9.52); // 200 x 5/105
    expect(breakdown.grandTotal).toBe(250); // 200 + 15 + 35
    expect(breakdown.split.courierFeePaise).toBe(3500);
    expect(breakdown.split.courierCostPaise).toBe(3500);
    expect(breakdown.split.deliverySubsidyPaise).toBe(0);
    const c = expectedCommission(200);
    expect(breakdown.split.brandCommissionPaise).toBe(c.commissionPaise);
    expect(breakdown.split.brandCommissionGstPaise).toBe(c.gstPaise);
    expect(breakdown.split.branchTransferPaise).toBe(25000 - 3500 - c.totalPaise);
  });

  it("makes delivery free at Rs.300 of net food and records the brand subsidy", async () => {
    const breakdown = await calculateOrderPricing({
      items: [{ id: "1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "delivery",
      deliveryFee: 40,
      serverDeliveryFee: 35,
      packagingFee: 15,
    });

    expect(breakdown.freeDeliveryApplied).toBe(true);
    expect(breakdown.freeDeliveryThresholdPaise).toBe(30_000);
    expect(breakdown.deliveryFee).toBe(0);
    expect(breakdown.grandTotal).toBe(415); // 400 + 15, delivery waived
    expect(breakdown.split.courierFeePaise).toBe(0);
    expect(breakdown.split.courierCostPaise).toBe(3500);
    // The brand pays the courier; the branch is not charged for it.
    expect(breakdown.split.deliverySubsidyPaise).toBe(3500);
    const c = expectedCommission(400);
    expect(breakdown.split.branchTransferPaise).toBe(41500 - c.totalPaise);
    expect(breakdown.split.totalAmountPaise).toBe(41500);
  });

  it("applies coupon discounts and loyalty points accurately", async () => {
    const breakdown = await calculateOrderPricing({
      items: [{ id: "1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
      branchId: "branch_1",
      orderType: "takeaway",
      couponCode: "WELCOME50",
      loyaltyPointsToRedeem: 20,
      packagingFee: 15,
    });

    expect(breakdown.foodSubtotal).toBe(400);
    expect(breakdown.discount).toBe(50);
    expect(breakdown.loyaltyDiscount).toBe(20);
    // Net food = 400 - 50 - 20 = 330
    // Included GST = 330 x 5/105 = 15.71
    expect(breakdown.gst).toBe(15.71);
    expect(breakdown.deliveryFee).toBe(0);
    // Commission is on the post-discount net food, not the list price.
    const c = expectedCommission(330);
    expect(breakdown.split.brandCommissionPaise).toBe(c.commissionPaise);
    expect(breakdown.split.branchTransferPaise).toBe(34500 - c.totalPaise);
  });

  it("applies no discount when coupon document does not exist (no hardcoded fallback)", async () => {
    const breakdown = await calculateOrderPricing({
      items: [{ id: "1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      branchId: "branch_1",
      orderType: "delivery",
      packagingFee: 15,
      serverDeliveryFee: 35,
      couponCode: "UNKNOWN50",
    });

    expect(breakdown.foodSubtotal).toBe(200);
    expect(breakdown.discount).toBe(0);
    // GST included = 9.52; delivery is the server courier quote (Rs.35)
    expect(breakdown.grandTotal).toBe(250); // 200 + 15 + 35
  });

  it("prices cash and online identically for the same cart (single truth)", async () => {
    const cart = {
      items: [{ id: "1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "delivery" as const,
      deliveryFee: 50,
      serverDeliveryFee: 35,
      packagingFee: 15,
    };
    const cashLeg = await calculateOrderPricing(cart);
    const onlineLeg = await calculateOrderPricing({ ...cart });
    expect(onlineLeg.grandTotal).toBe(cashLeg.grandTotal);
    expect(onlineLeg.grandTotal).toBe(250);
    expect(onlineLeg.split.branchTransferPaise).toBe(cashLeg.split.branchTransferPaise);
  });

  it("charges the server courier fee below the threshold and ignores the client deliveryFee", async () => {
    const base = {
      items: [{ id: "1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "delivery" as const,
      serverDeliveryFee: 35,
      packagingFee: 15,
    };
    const zero = await calculateOrderPricing({ ...base, deliveryFee: 0 });
    expect(zero.deliveryFee).toBe(35);
    const inflated = await calculateOrderPricing({ ...base, deliveryFee: 999 });
    expect(inflated.deliveryFee).toBe(35);
    // Above the threshold the customer pays 0 regardless of the client fee.
    const above = await calculateOrderPricing({
      ...base,
      items: [{ id: "1", productId: "prod_500", name: "Burger", price: 500, quantity: 1 }],
      deliveryFee: 999,
    });
    expect(above.deliveryFee).toBe(0);
    expect(above.freeDeliveryApplied).toBe(true);
    // Takeaway never carries a delivery fee, and needs no courier quote.
    const takeaway = await calculateOrderPricing({ ...base, orderType: "takeaway", deliveryFee: 35 });
    expect(takeaway.deliveryFee).toBe(0);
  });

  it("matches the honest client's checkout total exactly below the threshold", async () => {
    const items = [{ id: "1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }];
    const server = await calculateOrderPricing({
      items,
      branchId: "branch_ahmedabad_1",
      orderType: "delivery",
      deliveryFee: 0,
      serverDeliveryFee: 35,
      packagingFee: 15,
    });
    const clientDeliveryFee = 35;
    const clientNetFood = 200;
    const clientGst = Math.round((clientNetFood * 0.05 / 1.05) * 100) / 100;
    const clientGrandTotal =
      Math.round((clientNetFood + 15 + clientDeliveryFee) * 100) / 100;
    expect(clientGst).toBe(9.52);
    expect(server.grandTotal).toBe(clientGrandTotal);
    expect(server.grandTotal).toBe(250);
  });
});

/**
 * The new commercial contract (owner decision 2026-11-30):
 *
 *   netFood     = foodSubtotal - discount - loyaltyDiscount (GST-inclusive)
 *   gst         = round2(netFood x 0.05 / 1.05)          (reported, never added)
 *   delivery    = 0 when netFood >= Rs.300, else the server courier quote
 *   grandTotal  = netFood + packaging + delivery
 *   commission  = 5% of netFood/1.05 + 18% GST on that commission
 *   branch      = grandTotal - customer-paid courier - commission
 *
 * The courier quote is still required for every delivery; above the threshold it
 * becomes `deliverySubsidyPaise` (the brand pays it) and the customer pays 0.
 */
describe("GST-inclusive pricing + 5% commission + free delivery (2026-11-30)", () => {
  interface Case {
    name: string;
    items: Array<{ id: string; productId: string; name: string; price: number; quantity: number }>;
    orderType: "delivery" | "takeaway" | "dinein";
    couponCode?: string;
    loyaltyPointsToRedeem?: number;
    serverDeliveryFee?: number;
    netFood: number;
    packaging: number;
    delivery: number;
    gst: number;
    cgst: number;
    sgst: number;
    grandTotal: number;
  }

  const CASES: Case[] = [
    {
      name: "Rs.105 food: the included share is exactly Rs.5.00, not Rs.5.25",
      items: [{ id: "l1", productId: "prod_105", name: "Burger", price: 105, quantity: 1 }],
      orderType: "takeaway",
      netFood: 105,
      packaging: 15,
      delivery: 0,
      gst: 5,
      cgst: 2.5,
      sgst: 2.5,
      grandTotal: 120,
    },
    {
      name: "a Rs.50 coupon + Rs.20 loyalty reduces the GST base to Rs.330",
      items: [{ id: "l1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
      orderType: "takeaway",
      couponCode: "WELCOME50",
      loyaltyPointsToRedeem: 20,
      netFood: 330,
      packaging: 15,
      delivery: 0,
      gst: 15.71,
      cgst: 7.86,
      sgst: 7.85,
      grandTotal: 345,
    },
    {
      name: "delivery below the threshold adds the courier quote and no tax on top",
      items: [{ id: "l1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      orderType: "delivery",
      serverDeliveryFee: 35,
      netFood: 200,
      packaging: 15,
      delivery: 35,
      gst: 9.52,
      cgst: 4.76,
      sgst: 4.76,
      grandTotal: 250,
    },
    {
      name: "delivery at Rs.400 is free; the brand absorbs the Rs.35 quote",
      items: [{ id: "l1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
      orderType: "delivery",
      serverDeliveryFee: 35,
      netFood: 400,
      packaging: 15,
      delivery: 0,
      gst: 19.05,
      cgst: 9.53,
      sgst: 9.52,
      grandTotal: 415,
    },
    {
      name: "paise-bearing quote below the threshold stays exact in paise",
      items: [{ id: "l1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      orderType: "delivery",
      serverDeliveryFee: 42.55,
      netFood: 200,
      packaging: 15,
      delivery: 42.55,
      gst: 9.52,
      cgst: 4.76,
      sgst: 4.76,
      grandTotal: 257.55,
    },
    {
      name: "dine-in Rs.105: no packaging, no delivery, total is the menu price",
      items: [{ id: "l1", productId: "prod_105", name: "Burger", price: 105, quantity: 1 }],
      orderType: "dinein",
      netFood: 105,
      packaging: 0,
      delivery: 0,
      gst: 5,
      cgst: 2.5,
      sgst: 2.5,
      grandTotal: 105,
    },
    {
      name: "Rs.0 total: nothing to tax, nothing to commission, nothing to split",
      items: [{ id: "l1", productId: "prod_0", name: "Comp", price: 0, quantity: 1 }],
      orderType: "dinein",
      netFood: 0,
      packaging: 0,
      delivery: 0,
      gst: 0,
      cgst: 0,
      sgst: 0,
      grandTotal: 0,
    },
  ];

  it.each(CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const b = await calculateOrderPricing({
      items: c.items,
      branchId: "branch_ahmedabad_1",
      orderType: c.orderType,
      couponCode: c.couponCode,
      loyaltyPointsToRedeem: c.loyaltyPointsToRedeem,
      serverDeliveryFee: c.serverDeliveryFee,
    });

    expect(b.gst).toBe(c.gst);
    expect(b.cgst).toBe(c.cgst);
    expect(b.sgst).toBe(c.sgst);
    expect(Math.round(b.cgst * 100) + Math.round(b.sgst * 100)).toBe(
      Math.round(b.gst * 100)
    );
    expect(b.cgst + b.sgst).toBeCloseTo(b.gst, 10);

    expect(b.packagingFee).toBe(c.packaging);
    expect(b.deliveryFee).toBe(c.delivery);
    expect(b.grandTotal).toBe(c.grandTotal);
    expect(b.grandTotal).toBe(
      Math.round(Math.max(0, c.netFood + c.packaging + c.delivery) * 100) / 100
    );
    if (c.gst > 0) {
      expect(b.grandTotal).toBeLessThan(
        c.netFood + c.packaging + c.delivery + b.gst
      );
    }

    const commission = expectedCommission(c.netFood);
    const courierPaise = Math.round(c.delivery * 100);
    expect(b.split.courierFeePaise).toBe(courierPaise);
    expect(b.split.brandCommissionPaise).toBe(commission.commissionPaise);
    expect(b.split.brandCommissionGstPaise).toBe(commission.gstPaise);
    expect(b.split.branchTransferPaise).toBe(
      Math.round(c.grandTotal * 100) - courierPaise - commission.totalPaise
    );
    expect(
      b.split.courierFeePaise +
        b.split.brandCommissionPaise +
        b.split.brandCommissionGstPaise +
        b.split.branchTransferPaise
    ).toBe(Math.round(c.grandTotal * 100));
  });

  it("computes the commission on the pre-GST food value, not the inclusive amount", () => {
    // Rs.105 inclusive contains Rs.100 of food and Rs.5 of GST.
    const c = brandCommissionForNetFood(10_500);
    expect(c.basePaise).toBe(10_000);
    expect(c.commissionPaise).toBe(500); // 5% of 100
    expect(c.gstPaise).toBe(90); // 18% of 5
    expect(c.totalPaise).toBe(590);
  });

  it("threshold is inclusive: exactly Rs.300 is free delivery", async () => {
    const b = await calculateOrderPricing({
      items: [{ id: "l1", productId: "prod_300", name: "Burger", price: 300, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "delivery",
      serverDeliveryFee: 35,
    });
    expect(b.freeDeliveryApplied, JSON.stringify(b)).toBe(true);
    expect(b.deliveryFee).toBe(0);
    expect(b.grandTotal).toBe(315); // 300 + 15 packaging
  });

  it("reports the inclusive GST share, which is never 5% of the inclusive amount", async () => {
    const b = await calculateOrderPricing({
      items: [{ id: "l1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "takeaway",
    });
    expect(b.gst).toBe(19.05); // 400 x 5/105
    expect(b.gst).not.toBe(20); // the old add-on-top 5%
  });

  it("refuses to price a delivery order without a server courier fee", async () => {
    await expect(
      calculateOrderPricing({
        items: [{ id: "l1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
        branchId: "branch_ahmedabad_1",
        orderType: "delivery",
      })
    ).rejects.toMatchObject({ statusCode: 422, code: "DELIVERY_FEE_REQUIRED" });
  });

  it("ignores a client deliveryFee even when a server fee is supplied", async () => {
    const base = {
      items: [{ id: "l1", productId: "prod_200", name: "Burger", price: 200, quantity: 1 }],
      branchId: "branch_ahmedabad_1",
      orderType: "delivery" as const,
      serverDeliveryFee: 61.25,
    };
    for (const clientFee of [0, 35, 999]) {
      const b = await calculateOrderPricing({ ...base, deliveryFee: clientFee });
      expect(b.deliveryFee).toBe(61.25);
      expect(b.grandTotal).toBe(276.25);
    }
  });
});

describe("repriceOrderForVerification (B2-S1 server truth)", () => {
  const storedCart = {
    items: [{ id: "1", productId: "prod_400", name: "Burger", price: 400, quantity: 1 }],
    branchId: "branch_ahmedabad_1",
    orderType: "delivery",
    // Client-writable top-level fields: deliberately wrong. R7 says they must
    // never be read - the server-written `pricing` snapshot is the source.
    deliveryFee: 0,
    packagingFee: 0,
    pricing: {
      grandTotal: 415,
      deliveryFee: 0,
      packagingFee: 15,
      freeDeliveryThresholdPaise: 30_000,
    },
  };

  it("matches when the stored total equals the server recomputation", async () => {
    const res = await repriceOrderForVerification({ ...storedCart });
    expect(res.matches).toBe(true);
    expect(res.expectedGrandTotal).toBe(415);
    expect(res.expectedPaise).toBe(41500);
    expect(res.storedPaise).toBe(41500);
  });

  it("keeps a legacy order's agreed total when it has no threshold stamp", async () => {
    const res = await repriceOrderForVerification({
      ...storedCart,
      pricing: { grandTotal: 450, deliveryFee: 35, packagingFee: 15 },
    });
    // The old order was sold with a delivery fee; the new rule must not
    // retroactively waive it and flag every historical order as a mismatch.
    expect(res.matches).toBe(true);
    expect(res.expectedGrandTotal).toBe(450);
    expect(res.expectedPaise).toBe(45000);
  });

  it("mismatches when the stored total drifted from catalog truth", async () => {
    const res = await repriceOrderForVerification({
      ...storedCart,
      pricing: { ...storedCart.pricing, grandTotal: 400 },
    });
    expect(res.matches).toBe(false);
    expect(res.expectedPaise).toBe(41500);
    expect(res.storedPaise).toBe(40000);
  });

  it("reports no match when no stored total exists", async () => {
    const res = await repriceOrderForVerification({
      ...storedCart,
      pricing: { deliveryFee: 0, packagingFee: 15, freeDeliveryThresholdPaise: 30_000 },
    });
    expect(res.matches).toBe(false);
    expect(res.storedPaise).toBeNull();
    expect(res.expectedPaise).toBe(41500);
  });

  it("reuses the stored server courier fee instead of a live quote (R7)", async () => {
    const res = await repriceOrderForVerification({
      ...storedCart,
      pricing: {
        grandTotal: 476.25,
        deliveryFee: 61.25,
        packagingFee: 15,
      },
    });
    // Legacy order: no threshold stamp, so the stored courier fee is preserved.
    expect(res.expectedGrandTotal).toBe(476.25);
    expect(res.expectedPaise).toBe(47625);
    expect(res.matches).toBe(true);
  });

  it("throws 422 UNPRICEABLE on missing items instead of coercing", async () => {
    const err: any = await repriceOrderForVerification({
      branchId: "branch_ahmedabad_1",
      orderType: "delivery",
      pricing: { grandTotal: 485 },
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("UNPRICEABLE");
    expect(err?.statusCode).toBe(422);
  });

  it("throws 422 UNPRICEABLE on an unknown order type", async () => {
    const err: any = await repriceOrderForVerification({
      ...storedCart,
      orderType: "drone",
    }).then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("UNPRICEABLE");
    expect(err?.statusCode).toBe(422);
  });
});
