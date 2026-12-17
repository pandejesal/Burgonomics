import { describe, it, expect, vi } from "vitest";

/**
 * PAY-16: option prices come from the CATALOG, never from the order document.
 *
 * applyCatalogBasePrice re-priced the base but trusted
 * customizations[].price / modifiers[].priceDelta from the cart, so a tampered
 * client could make a paid add-on free (or negative). The product document's
 * own option data — the same `customizations` groups the customer app reads in
 * menuService.mapToCustomizationGroups — is the source of truth.
 *
 * A selection that is not in that data makes the order unpriceable:
 * 422 ITEM_OPTION_UNVERIFIED. A product with no option data plus a selection
 * is unpriceable too. Plain items and zero-priced options are unaffected.
 */

const CATALOG: Record<string, any> = {
  plain: { price: 199, inStock: true },
  with_options: {
    price: 199,
    inStock: true,
    customizations: [
      {
        id: "g_bun",
        name: "Bun",
        options: [
          { id: "opt_brioche", name: "Brioche", price: 30 },
          { id: "opt_plain", name: "Regular", price: 0 },
        ],
      },
      {
        id: "g_sauce",
        name: "Sauce",
        options: [{ id: "opt_extra_sauce", name: "Extra sauce", price: "15" }],
      },
    ],
  },
  no_option_data: { price: 199, inStock: true },
  negative_option: {
    price: 199,
    inStock: true,
    customizations: [
      { id: "g_bad", name: "Bad", options: [{ id: "opt_negative", name: "Bad", price: -30 }] },
    ],
  },
};

const { mockDb } = vi.hoisted(() => {
  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => ({
        id,
        get: async () => {
          if (col === "products") {
            const entry = (CATALOG as any)[id];
            return entry
              ? { exists: true, data: () => ({ ...entry }), id }
              : { exists: false, data: () => ({}), id };
          }
          if (col === "branches") {
            return { exists: true, data: () => ({ packagingFee: 15, royaltyPercentage: 5 }), id };
          }
          return { exists: false, data: () => ({}), id };
        },
        set: async () => {},
      }),
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
  };
  return { mockDb: db };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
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

import { calculateOrderPricing } from "../src/modules/payments/pricing.engine";

function basket(productId: string, line: Record<string, any> = {}) {
  return {
    items: [
      { id: "l1", productId, name: "Burger", price: 199, quantity: 1, ...line },
    ],
    branchId: "b1",
    orderType: "takeaway" as const,
  };
}

async function errorOf(promise: Promise<any>): Promise<any> {
  return promise.then(
    () => null,
    (e) => e
  );
}

describe("PAY-16 options are priced from the catalog", () => {
  it("charges the catalog price for a paid add-on even when the cart says delta 0", async () => {
    const r = await calculateOrderPricing(
      basket("with_options", {
        customizations: [{ id: "opt_brioche", name: "Brioche", price: 0 }],
      })
    );
    // 199 base + catalog 30 brioche; grand adds packaging (15) and both GSTs.
    expect(r.foodSubtotal).toBe(229);
    expect(r.grandTotal).toBe(256.2); // 229 + 11.45 + 15 + 0.75
    expect(r.lineSnapshots).toEqual([
      {
        productId: "with_options",
        basePrice: 199,
        unitPrice: 229,
        optionPrices: { opt_brioche: 30 },
        quantity: 1,
      },
    ]);
  });

  it("prices legacy selectedAddons from the catalog and snapshots them", async () => {
    const r = await calculateOrderPricing(
      basket("with_options", {
        selectedAddons: [{ id: "opt_extra_sauce", name: "Extra sauce", price: 0 }],
      } as any)
    );
    expect(r.foodSubtotal).toBe(214); // 199 + catalog 15, client price ignored
    expect(r.lineSnapshots[0].optionPrices).toEqual({ opt_extra_sauce: 15 });
    expect(r.lineSnapshots[0].unitPrice).toBe(214);
  });

  it("ignores a NEGATIVE client delta and uses the catalog price", async () => {
    const r = await calculateOrderPricing(
      basket("with_options", {
        customizations: [{ id: "opt_brioche", name: "Brioche", price: -500 }],
      })
    );
    expect(r.foodSubtotal).toBe(229);
  });

  it("prices modifiers from the catalog too (string prices included)", async () => {
    const r = await calculateOrderPricing(
      basket("with_options", {
        modifiers: [{ id: "opt_extra_sauce", name: "Extra sauce", priceDelta: 0 }],
      })
    );
    expect(r.foodSubtotal).toBe(214);
  });

  it("refuses a catalog option with a negative price (corrupt catalog)", async () => {
    const err = await errorOf(
      calculateOrderPricing(
        basket("negative_option", {
          customizations: [{ id: "opt_negative", name: "Bad", price: 0 }],
        })
      )
    );
    expect(err).toMatchObject({ statusCode: 422, code: "ITEM_OPTION_UNVERIFIED" });
  });

  it("refuses an option id the catalog does not have", async () => {
    const err = await errorOf(
      calculateOrderPricing(
        basket("with_options", {
          customizations: [{ id: "opt_not_real", name: "Mystery", price: 0 }],
        })
      )
    );
    expect(err).toMatchObject({ statusCode: 422, code: "ITEM_OPTION_UNVERIFIED" });
  });

  it("refuses a selection on a product with no option data", async () => {
    const err = await errorOf(
      calculateOrderPricing(
        basket("no_option_data", {
          modifiers: [{ id: "opt_extra_sauce", name: "Extra sauce", priceDelta: 0 }],
        })
      )
    );
    expect(err).toMatchObject({ statusCode: 422, code: "ITEM_OPTION_UNVERIFIED" });
  });

  it("leaves zero-priced options and plain items unaffected", async () => {
    const withZero = await calculateOrderPricing(
      basket("with_options", {
        customizations: [{ id: "opt_plain", name: "Regular", price: 0 }],
      })
    );
    expect(withZero.foodSubtotal).toBe(199);

    const plain = await calculateOrderPricing(basket("plain"));
    expect(plain.foodSubtotal).toBe(199);
  });

  it("matches what an honest customer app displays, options included (parity)", async () => {
    // The client prices `unitPrice` (base + option priceDelta) from the SAME
    // product document: menuService reads customizations[].options[].price.
    const clientBase = 199;
    const clientBrioche = 30; // from CATALOG.with_options
    const clientExtraSauce = 15;
    const clientUnit = clientBase + clientBrioche + clientExtraSauce;
    const server = await calculateOrderPricing(
      basket("with_options", {
        customizations: [{ id: "opt_brioche", name: "Brioche", price: 30 }],
        modifiers: [{ id: "opt_extra_sauce", name: "Extra sauce", priceDelta: 15 }],
      })
    );
    expect(server.foodSubtotal).toBe(clientUnit);
    // Exclusive: displayed total is pre-GST unit + 5% food GST + packaging
    // + 5% packaging GST. 244 + 12.20 + 15 + 0.75 = 271.95.
    expect(server.grandTotal).toBe(clientUnit + 12.2 + 15 + 0.75);
    expect(server.lineSnapshots).toEqual([
      {
        productId: "with_options",
        basePrice: 199,
        unitPrice: clientUnit,
        optionPrices: { opt_brioche: 30, opt_extra_sauce: 15 },
        quantity: 1,
      },
    ]);
  });

  it("charges the catalog when the cart inflates an option price (tamper-proof)", async () => {
    // The route schemas admit a present option price only bounded, never
    // trusted: the charge must equal the catalog (199 + 30 brioche) no matter
    // what the cart claims the add-on costs.
    const r = await calculateOrderPricing(
      basket("with_options", {
        customizations: [{ id: "opt_brioche", name: "Brioche", price: 9999 }],
        modifiers: [{ id: "opt_extra_sauce", name: "Extra sauce", priceDelta: 9999 }],
      })
    );
    expect(r.foodSubtotal).toBe(229 + 15);
  });

  it("ignores a negative client delta and charges the catalog option price", async () => {
    // Menu data carries legitimate negative display deltas; the client may
    // send one inside the shared [-100000, 100000] schema cap. The engine
    // still charges the catalog price (199 + 30 brioche + 15 sauce).
    const r = await calculateOrderPricing(
      basket("with_options", {
        customizations: [{ id: "opt_brioche", name: "Brioche" }],
        modifiers: [{ id: "opt_extra_sauce", name: "Extra sauce", priceDelta: -50 }],
      })
    );
    expect(r.foodSubtotal).toBe(229 + 15);
  });
});
