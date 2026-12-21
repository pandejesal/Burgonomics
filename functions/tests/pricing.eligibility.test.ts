import { describe, it, expect, vi } from "vitest";

/**
 * Money-time product eligibility + truthful degradation.
 *
 * Before this, the cart was the ONLY availability gate and it is client-side:
 * the pricing engine read `products/{id}.price` and never looked at `inStock`,
 * so a line that went 86 after it entered the cart (or came from a stale menu)
 * was still priced, charged, and pushed to the kitchen.
 *
 * These tests pin the server contract: an explicit `inStock: false` blocks the
 * line, a missing availability field (combo/import docs) is refused too (only
 * an explicit true is sellable), and a line whose catalog read threw refuses
 * the basket with a retryable 503 instead of being priced from client input.
 */

const CATALOG: Record<
  string,
  { price: number; inStock?: boolean; isAvailable?: boolean; available?: boolean }
> = {
  prod_ok: { price: 100, inStock: true },
  prod_off: { price: 100, inStock: false },
  // Staff 86 recorded in a sibling flag alone: `inStock` stays true.
  prod_partner_off: { price: 100, inStock: true, isAvailable: false },
  prod_unknown: { price: 100 }, // doc predates the availability field
  prod_free: { price: 0, inStock: true }, // a legitimate zero-price component
};

const { mockDb } = vi.hoisted(() => {
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (docId: string) => ({
        id: docId,
        get: async () => {
          if (col === "products") {
            if (docId === "prod_read_fail") {
              throw new Error("Firestore transient read error");
            }
            const entry = (CATALOG as any)[docId];
            return entry === undefined
              ? { exists: false, data: () => ({}), id: docId }
              : { exists: true, data: () => ({ ...entry }), id: docId };
          }
          if (col === "branches") {
            return { exists: true, data: () => ({ royaltyPercentage: 5, packagingFee: 15 }), id: docId };
          }
          return { exists: false, data: () => ({}), id: docId };
        },
        set: async () => {},
      }),
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
  };
  return { mockDb };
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

import {
  calculateOrderPricing,
  repriceOrderForVerification,
} from "../src/modules/payments/pricing.engine";

const basket = (productId: string, price = 100) => ({
  items: [{ id: "l1", productId, name: "Item", price, quantity: 1 }],
  orderType: "takeaway" as const,
  branchId: "b1",
  deliveryFee: 0,
  packagingFee: 15,
});

describe("money-time product eligibility (server, authoritative)", () => {
  it("prices a product that is explicitly in stock", async () => {
    const r = await calculateOrderPricing(basket("prod_ok"));
    expect(r.foodSubtotal).toBe(100);
    expect(r.pricingDegraded).toBe(false);
  });

  it("refuses an explicitly out-of-stock product instead of charging for it", async () => {
    await expect(calculateOrderPricing(basket("prod_off"))).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
  });

  it("refuses a product 86'd via a sibling availability flag (inStock stays true)", async () => {
    // The Partner app ANDs inStock/isAvailable/available; a staff 86 can land
    // in `isAvailable:false` alone. Reading only `inStock` would charge for it.
    await expect(calculateOrderPricing(basket("prod_partner_off"))).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
  });

  it("REFUSES a combo/legacy product with no inStock flag (only an explicit true is sellable)", async () => {
    // Fail CLOSED (money-time eligibility): an absent `inStock` is not evidence
    // the item is sellable. Combo-builder/brand-import docs must be backfilled
    // with `inStock` before they can be charged — the customer sees a refresh
    // prompt instead of paying for an item the kitchen may have 86'd.
    await expect(calculateOrderPricing(basket("prod_unknown"))).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });

    // The same refusal holds at payment verification (no silent re-price).
    await expect(
      repriceOrderForVerification({
        items: basket("prod_unknown").items,
        branchId: "b1",
        orderType: "takeaway",
        pricing: { grandTotal: 115 },
      })
    ).rejects.toMatchObject({ code: "ITEM_UNAVAILABLE" });
  });

  it("a product doc read failure refuses the basket with a retryable 503 (never a client-priced line)", async () => {
    // 1. Partial read failure in a multi-line order: the readable line must
    // not buy a "degraded" subtotal for the failed line — the whole basket is
    // refused with the same retryable outage a catalog-layer failure returns.
    const multiBasket = {
      items: [
        { id: "l1", productId: "prod_ok", name: "Ok Item", price: 100, quantity: 1 },
        { id: "l2", productId: "prod_read_fail", name: "Failing Item", price: 120, quantity: 1 },
      ],
      orderType: "takeaway" as const,
      branchId: "b1",
      deliveryFee: 0,
      packagingFee: 15,
    };
    await expect(calculateOrderPricing(multiBasket)).rejects.toMatchObject({
      statusCode: 503,
      message: "Menu pricing is temporarily unavailable — please retry checkout.",
    });

    // 2. Single failing line: same retryable 503, never 409 ITEM_PRICE_UNVERIFIED.
    await expect(calculateOrderPricing(basket("prod_read_fail", 120))).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it("REFUSES a line whose product cannot be looked up, instead of charging the client price", async () => {
    // The catalog is the only authoritative price source. Charging the price
    // the client happened to send for a product we cannot verify would let an
    // arbitrary request value set the amount - so this fails CLOSED.
    await expect(calculateOrderPricing(basket("prod_ghost", 120))).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_PRICE_UNVERIFIED",
    });
  });

  it("allows a legitimate zero-price component that is explicitly in stock", async () => {
    // Zero price is not the defect; an unverifiable SOURCE is. Do not ban 0.
    const r = await calculateOrderPricing(basket("prod_free", 0));
    expect(r.foodSubtotal).toBe(0);
    expect(r.pricingDegraded).toBe(false);
  });
});
