import { describe, it, expect, vi } from "vitest";

// This suite tests the redemption MATHS behind the launch switch: enable the
// switch explicitly so the seam applies the discount it asserts on.
// Production leaves it unset (disabled) — see loyalty.redeem.test.ts.
vi.hoisted(() => {
  process.env.GRILL_COINS_REDEMPTION_ENABLED = "true";
});

/**
 * 20-basket pricing parity suite: every basket must satisfy the engine's
 * money invariants, on BOTH the batched (getAll) and sequential read paths.
 * Catches rounding drift, cap violations, and split mismatches that would
 * otherwise surface as Razorpay amount mismatches in production.
 */

const CATALOG: Record<string, number> = {
  prod_hero: 99,
  prod_bigbang: 249,
  prod_fries: 89,
  prod_shake: 159,
  prod_momos: 129,
};

// PAY-16: an add-on is priced from the product's own catalog option data, so
// the parity basket's m1 must exist there (the customer app reads the same
// `customizations` groups).
const CATALOG_OPTIONS: Record<string, any[]> = {
  prod_hero: [
    { id: "g1", name: "Add-ons", options: [{ id: "m1", name: "Cheese", price: 30 }] },
  ],
};

const { mockDb, getAllCalls } = vi.hoisted(() => {
  const getAllCalls = { count: 0 };
  const docGet = async (col: string, docId: string) => {
    if (col === "products") {
      const price = (CATALOG as any)[docId];
      return price === undefined
        ? { exists: false, data: () => ({}), id: docId }
        : {
            exists: true,
            data: () => ({
              price,
              inStock: true,
              ...(CATALOG_OPTIONS[docId] ? { customizations: CATALOG_OPTIONS[docId] } : {}),
            }),
            id: docId,
          };
    }
    if (col === "branches") {
      return { exists: true, data: () => ({ royaltyPercentage: 5, packagingFee: 15 }), id: docId };
    }
    if (col === "coupons") {
      if (docId === "FLAT50") return { exists: true, data: () => ({ discount: 50, type: "flat", active: true }), id: docId };
      if (docId === "PERC10") {
        return { exists: true, data: () => ({ discount: 10, type: "percent", active: true, maxDiscount: 80 }), id: docId };
      }
      if (docId === "PERC150") {
        return { exists: true, data: () => ({ discount: 150, type: "percent", active: true }), id: docId };
      }
      if (docId === "NEG50") {
        return { exists: true, data: () => ({ discount: -50, type: "flat", active: true }), id: docId };
      }
      if (docId === "FLAT500") {
        return { exists: true, data: () => ({ discount: 500, type: "flat", active: true }), id: docId };
      }
      return { exists: false, data: () => ({}), id: docId };
    }
    return { exists: false, data: () => ({}), id: docId };
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (docId: string) => ({ get: () => docGet(col, docId), set: async () => {} }),
    }),
    getAll: async (...refs: any[]) => {
      getAllCalls.count += 1;
      return Promise.all(refs.map((r) => r.get()));
    },
  };
  // refs carry their doc id for getAll
  mockDb.collection = (col: string) => ({
    doc: (docId: string) => {
      const ref: any = { id: docId, get: () => docGet(col, docId), set: async () => {} };
      return ref;
    },
  });
  return { mockDb, getAllCalls };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: { firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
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

import { calculateOrderPricing } from "../src/modules/payments/pricing.engine";
import { brandCommissionForPreGstNetFood } from "../src/modules/payments/brandCommission";

interface Basket {
  name: string;
  items: Array<{ id: string; productId: string; name: string; price: number; quantity: number; modifiers?: Array<{ id: string; name: string; priceDelta: number }> }>;
  orderType: "delivery" | "takeaway" | "dinein";
  couponCode?: string;
  loyaltyPointsToRedeem?: number;
  branchId: string;
}

const BASKETS: Basket[] = [
  { name: "single burger takeaway", items: [{ id: "l1", productId: "prod_hero", name: "Hero", price: 99, quantity: 1 }], orderType: "takeaway", branchId: "b1" },
  { name: "double bigbang delivery", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 2 }], orderType: "delivery", branchId: "b1" },
  { name: "family mix dinein", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 2 }, { id: "l2", productId: "prod_fries", name: "F", price: 89, quantity: 2 }, { id: "l3", productId: "prod_shake", name: "S", price: 159, quantity: 2 }], orderType: "dinein", branchId: "b1" },
  { name: "flat coupon", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 1 }], orderType: "takeaway", branchId: "b1", couponCode: "FLAT50" },
  { name: "percent coupon capped", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 4 }], orderType: "delivery", branchId: "b1", couponCode: "PERC10" },
  { name: "bad coupon ignored", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }], orderType: "takeaway", branchId: "b1", couponCode: "NOPE" },
  { name: "loyalty capped 20pct", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }], orderType: "takeaway", branchId: "b1", loyaltyPointsToRedeem: 500 },
  { name: "loyalty exact", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 2 }], orderType: "delivery", branchId: "b1", loyaltyPointsToRedeem: 40 },
  { name: "coupon plus loyalty", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 2 }], orderType: "delivery", branchId: "b1", couponCode: "FLAT50", loyaltyPointsToRedeem: 60 },
  { name: "modifiers priced", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1, modifiers: [{ id: "m1", name: "Cheese", priceDelta: 30 }] }], orderType: "takeaway", branchId: "b1" },
  { name: "catalog-priced single", items: [{ id: "l1", productId: "prod_fries", name: "F", price: 89, quantity: 1 }], orderType: "takeaway", branchId: "b1" },
  { name: "single qty", items: [{ id: "l1", productId: "prod_fries", name: "F", price: 89, quantity: 1 }], orderType: "takeaway", branchId: "b1" },
  { name: "bulk qty", items: [{ id: "l1", productId: "prod_momos", name: "M", price: 129, quantity: 10 }], orderType: "delivery", branchId: "b1" },
  { name: "all categories", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }, { id: "l2", productId: "prod_bigbang", name: "B", price: 249, quantity: 1 }, { id: "l3", productId: "prod_fries", name: "F", price: 89, quantity: 1 }, { id: "l4", productId: "prod_shake", name: "S", price: 159, quantity: 1 }, { id: "l5", productId: "prod_momos", name: "M", price: 129, quantity: 1 }], orderType: "delivery", branchId: "b1", couponCode: "PERC10", loyaltyPointsToRedeem: 100 },
  { name: "same item twice merges by math", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }, { id: "l2", productId: "prod_hero", name: "H", price: 99, quantity: 3 }], orderType: "takeaway", branchId: "b1" },
  { name: "dinein no packaging", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 1 }], orderType: "dinein", branchId: "b1" },
  { name: "takeaway no delivery fee", items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 1 }], orderType: "takeaway", branchId: "b1" },
  { name: "tiny subtotal coupon floor", items: [{ id: "l1", productId: "prod_fries", name: "F", price: 89, quantity: 1 }], orderType: "takeaway", branchId: "b1", couponCode: "FLAT50" },
  { name: "zero loyalty ignored", items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }], orderType: "takeaway", branchId: "b1", loyaltyPointsToRedeem: 0 },
  { name: "second branch isolation", items: [{ id: "l1", productId: "prod_shake", name: "S", price: 159, quantity: 2 }], orderType: "delivery", branchId: "b2" },
];

describe("pricing parity — 20 baskets", () => {
  it.each(BASKETS.map((b) => [b.name, b] as const))("%s balances", async (_name, b) => {
    const r = await calculateOrderPricing({
      ...b,
      serverDeliveryFee: 35,
      packagingFee: 15,
    });

    // Recomputed books must match reported books: menu prices are PRE-GST
    // (exclusive model), so 5% is ADDED on the net food and on the packaging
    // fee; delivery is untaxed. Everything is summed in paise integers.
    expect(r.taxModel).toBe("exclusive");
    expect(r.taxInclusive).toBe(false);
    const netFood = Math.max(0, r.foodSubtotal - r.discount - r.loyaltyDiscount);
    const packing = b.orderType === "dinein" ? 0 : 15;
    // Free delivery is measured on the GROSS (pre-discount, pre-GST catalog)
    // food subtotal (owner decision 2026-11-30): Rs.300+ pays no courier fee.
    const delivery =
      b.orderType === "delivery" && r.foodSubtotal < 300 ? 35 : 0;
    const netFoodPaise = Math.round(netFood * 100);
    const foodGstPaise = Math.round(netFoodPaise * 0.05);
    const packagingGstPaise = Math.round(Math.round(packing * 100) * 0.05);
    expect(r.foodGst).toBe(foodGstPaise / 100);
    expect(r.packagingGst).toBe(packagingGstPaise / 100);
    expect(r.gst).toBe((foodGstPaise + packagingGstPaise) / 100);
    expect(r.packagingFee).toBe(packing);
    expect(r.deliveryFee).toBe(delivery);
    expect(r.grandTotal).toBe(
      (netFoodPaise +
        foodGstPaise +
        Math.round(packing * 100) +
        packagingGstPaise +
        Math.round(delivery * 100)) /
        100
    );
    // lineSnapshots: one per input line, in order, pre-GST prices.
    expect(r.lineSnapshots).toHaveLength(b.items.length);
    expect(
      Math.round(
        r.lineSnapshots.reduce((s, l) => s + l.unitPrice * l.quantity, 0) * 100
      )
    ).toBe(Math.round(r.foodSubtotal * 100));

    // Caps hold
    expect(r.discount).toBeLessThanOrEqual(r.foodSubtotal);
    expect(r.loyaltyDiscount).toBeLessThanOrEqual(Math.round(r.foodSubtotal * 0.2));
    if (b.loyaltyPointsToRedeem) {
      expect(r.loyaltyDiscount).toBeLessThanOrEqual(b.loyaltyPointsToRedeem);
    }

    // 2026-11-30: branch earnings are the charged total minus the customer-paid
    // courier fee minus the 5% + GST brand commission; the four parts sum exactly.
    const commission = brandCommissionForPreGstNetFood(Math.round(netFood * 100));
    const courierPaise = Math.round(delivery * 100);
    expect(r.split.courierFeePaise).toBe(courierPaise);
    expect(r.split.brandCommissionPaise).toBe(commission.commissionPaise);
    expect(r.split.brandCommissionGstPaise).toBe(commission.gstPaise);
    expect(r.split.branchTransferPaise).toBe(
      Math.round(r.grandTotal * 100) - courierPaise - commission.totalPaise
    );
    expect(
      r.split.courierFeePaise +
        r.split.brandCommissionPaise +
        r.split.brandCommissionGstPaise +
        r.split.branchTransferPaise
    ).toBe(Math.round(r.grandTotal * 100));

    // Non-negative, finite everywhere
    for (const v of [r.foodSubtotal, r.gst, r.discount, r.loyaltyDiscount, r.grandTotal]) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
    expect(Number.isInteger(r.split.courierFeePaise)).toBe(true);
    expect(Number.isInteger(r.split.branchTransferPaise)).toBe(true);
  });

  it("batched catalog path is exercised", () => {
    expect(getAllCalls.count).toBeGreaterThan(0);
  });

  it("corrupt >100% percent coupon is clamped, never negative", async () => {
    const r = await calculateOrderPricing({
      items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }],
      branchId: "b1",
      orderType: "takeaway",
      couponCode: "PERC150",
    });
    expect(r.discount).toBeLessThanOrEqual(99);
    expect(r.grandTotal).toBeGreaterThanOrEqual(0);
  });

  it("corrupt negative flat coupon never inflates the bill (floors at 0)", async () => {
    const r = await calculateOrderPricing({
      items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }],
      branchId: "b1",
      orderType: "takeaway",
      couponCode: "NEG50",
    });
    expect(r.discount).toBe(0);
    // Full pre-GST price (₹99) + 5% food GST (4.95) + packaging (15 + 0.75).
    expect(r.grandTotal).toBe(119.7);
  });

  it("flat coupon larger than the subtotal is clamped to the subtotal", async () => {
    const r = await calculateOrderPricing({
      items: [{ id: "l1", productId: "prod_hero", name: "H", price: 99, quantity: 1 }],
      branchId: "b1",
      orderType: "takeaway",
      couponCode: "FLAT500",
    });
    expect(r.discount).toBeLessThanOrEqual(99);
    expect(r.grandTotal).toBeGreaterThanOrEqual(0);
  });

  it("rejects unpriceable items instead of coercing them", async () => {
    // qty 0 used to become a phantom +1 unit; price "abc" a free item.
    await expect(
      calculateOrderPricing({
        items: [{ id: "l1", productId: "prod_fries", name: "F", price: 89, quantity: 0 }],
        branchId: "b1",
        orderType: "takeaway",
      } as any)
    ).rejects.toThrow(/price and quantity/);
    await expect(
      calculateOrderPricing({
        items: [{ id: "l1", productId: "prod_fries", name: "F", price: "abc", quantity: 1 }],
        branchId: "b1",
        orderType: "takeaway",
      } as any)
    ).rejects.toThrow(/price and quantity/);
  });

  it("golden basket: percent coupon capped at 80", async () => {
    // 4 x 249 = 996; 10% = 99.6 → capped 80; net food (pre-GST) 916;
    // food GST 45.80 + packaging GST 0.75 = 46.55 added; gross 996 is above
    // Rs.300, so delivery is free: 916 + 46.55 + 15 = 977.55.
    const r = await calculateOrderPricing({
      items: [{ id: "l1", productId: "prod_bigbang", name: "BB", price: 249, quantity: 4 }],
      branchId: "b1",
      orderType: "delivery",
      serverDeliveryFee: 35,
      packagingFee: 15,
      couponCode: "PERC10",
    });
    expect(r.discount).toBe(80);
    expect(r.foodGst).toBe(45.8);
    expect(r.packagingGst).toBe(0.75);
    expect(r.gst).toBe(46.55);
    expect(r.grandTotal).toBe(977.55);
  });
});
