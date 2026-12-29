import { describe, expect, it, vi } from "vitest";

/**
 * Regression: (1) a duplicated option selection was charged per entry while
 * `validateOptionSelections` counts distinct ids — same id in customizations
 * twice, or in both arrays, added its catalog price every time.
 * (2) Unit/subtotal money was never rounded to paise, so 1.10 + 2.20 priced
 * as 3.3000000000000003 on the bill.
 */

const { mockDb } = vi.hoisted(() => {
  const ref = (collection: string, id: string) => ({
    id,
    get: async () => ({
      id,
      exists: true,
      data: () => (collection === "products" ? { price: 100, inStock: true } : { packagingFee: 15 }),
    }),
  });
  return {
    mockDb: {
      collection: (collection: string) => ({ doc: (id: string) => ref(collection, id) }),
      getAll: async (...refs: any[]) => Promise.all(refs.map((r) => r.get())),
    },
  };
});

vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => mockDb);
  firestore.FieldValue = { serverTimestamp: () => "timestamp" };
  const initializeApp = vi.fn();
  const apps = [{ name: "mock" }];
  const auth = vi.fn(() => ({}));
  const messaging = vi.fn(() => ({}));
  return { default: { firestore, apps, initializeApp, auth, messaging }, firestore, apps, initializeApp, auth, messaging };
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
  applyCatalogBasePrice,
  computeItemUnitPrice,
  computeSnapshotPricing,
} from "../src/modules/payments/pricing.engine";

const branchConfig = {
  packagingFee: 15,
  branchPackagingFee: 15,
  packaging: null,
  monthlyFeePaise: 250_000,
} as any;

const cheeseGroups = [
  {
    id: "g_addons",
    name: "Add-ons",
    // Client maps an omitted maxSelections to max(min, 1) = 1 (single-select);
    // this multi-option group declares the cap it was written to exercise.
    minSelections: 0,
    maxSelections: 2,
    options: [
      { id: "opt_cheese", name: "Cheese", price: 30 },
      { id: "opt_sauce", name: "Sauce", price: 15 },
    ],
  },
];

function priceWith(item: any, product: any) {
  return computeSnapshotPricing({
    items: [item],
    orderType: "takeaway",
    branchId: "b1",
    products: new Map([["burger", product]]),
    branchConfig,
  });
}

describe("duplicate option selections are charged once", () => {
  const product = { price: 199, inStock: true, customizations: cheeseGroups };

  it("charges the same option once across repeated and cross-array entries", () => {
    const r = priceWith(
      {
        id: "l1", productId: "burger", name: "Burger", price: 199, quantity: 1,
        customizations: [
          { id: "opt_cheese", name: "Cheese", price: 30 },
          { id: "opt_cheese", name: "Cheese", price: 30 },
        ],
        modifiers: [{ id: "opt_cheese", name: "Cheese", priceDelta: 30 }],
      },
      product
    );
    expect(r.foodSubtotal).toBe(229); // 199 + 30 once, not three times
    // + 15 packaging, + 11.45 food GST (5% of 229), + 0.75 packaging GST.
    expect(r.grandTotal).toBe(256.2);
    expect(r.lineSnapshots).toEqual([
      {
        productId: "burger",
        basePrice: 199,
        unitPrice: 229,
        optionPrices: { opt_cheese: 30 },
        quantity: 1,
      },
    ]);
  });

  it("still charges each distinct option", () => {
    const r = priceWith(
      {
        id: "l1", productId: "burger", name: "Burger", price: 199, quantity: 1,
        customizations: [{ id: "opt_cheese", name: "Cheese", price: 30 }],
        modifiers: [{ id: "opt_sauce", name: "Sauce", priceDelta: 15 }],
      },
      product
    );
    expect(r.foodSubtotal).toBe(244);
  });

  it("dedupes in computeItemUnitPrice and applyCatalogBasePrice too", () => {
    expect(
      computeItemUnitPrice({
        id: "l1", productId: "burger", name: "Burger", price: 100, quantity: 1,
        customizations: [{ id: "a", name: "A", price: 30 }, { id: "a", name: "A", price: 30 }],
        modifiers: [{ id: "a", name: "A", priceDelta: 30 }],
      } as any)
    ).toBe(130);
    expect(
      applyCatalogBasePrice(
        {
          id: "l1", productId: "burger", name: "Burger", price: 199, quantity: 1,
          customizations: [
            { id: "opt_cheese", name: "Cheese", price: 0 },
            { id: "opt_cheese", name: "Cheese", price: 0 },
          ],
        } as any,
        199,
        cheeseGroups
      )
    ).toBe(229);
  });
});

describe("paise-exact rounding", () => {
  it("1.10 + 2.20 prices as exactly 3.30 at unit and subtotal level", () => {
    expect(
      computeItemUnitPrice({
        id: "l1", productId: "burger", name: "Burger", price: 1.1, quantity: 1,
        customizations: [{ id: "a", name: "A", price: 2.2 }],
      } as any)
    ).toBe(3.3);

    const r = priceWith(
      {
        id: "l1", productId: "burger", name: "Burger", price: 1.1, quantity: 3,
        customizations: [{ id: "opt_cheese", name: "Cheese", price: 2.2 }],
      },
      {
        price: 1.1,
        inStock: true,
        customizations: [{ id: "g", name: "G", options: [{ id: "opt_cheese", name: "Cheese", price: 2.2 }] }],
      }
    );
    expect(r.foodSubtotal).toBe(9.9); // 3.30 x 3, no float drift
    // 9.90 + 15 packaging + 0.50 food GST (5% of 9.90 = 49.5p → 50p) + 0.75.
    expect(r.grandTotal).toBe(26.15);
    expect(r.discount + r.loyaltyDiscount + 9.9).toBe(r.foodSubtotal);
  });
});
