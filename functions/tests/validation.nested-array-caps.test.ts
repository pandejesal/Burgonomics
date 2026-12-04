import { describe, expect, it } from "vitest";
import { createPaymentOrderSchema } from "../src/core/validation";

/**
 * Finding 4: `pricingLineItemSchema.customizations` / `.modifiers` had no upper
 * bound while every sibling array in the same schema does (items `.max(100)`,
 * the coupon selection arrays `.max(20)`). A single line could therefore carry
 * an unbounded array into pricing, money math and Firestore writes.
 *
 * The caps are 50 per line item — far above any real cart (a burger plus a
 * build-your-own box is a handful of selections) and far below "bounded by the
 * 2 MB body limit".
 */

const MAX_SELECTIONS = 50;

function line(overrides: Record<string, unknown> = {}) {
  return { productId: "prod_burger", name: "Classic Burger", price: 199, quantity: 1, ...overrides };
}

/**
 * A body that is otherwise COMPLETE and valid (`orderId` and branch/store are
 * required by the schema), so a failure can only come from the nested array.
 */
function order(items: Array<Record<string, unknown>>) {
  return {
    orderId: "ord_validation_caps",
    storeId: "store_validation_caps",
    orderType: "takeaway",
    items,
  };
}

function selections(count: number, key: "customizations" | "modifiers") {
  return Array.from({ length: count }, (_, index) => ({
    id: `opt_${index}`,
    name: `Selection ${index}`,
    ...(key === "modifiers" ? { priceDelta: 10 } : { price: 10 }),
  }));
}

describe("nested selection caps (finding 4)", () => {
  it("accepts a normal customised cart", () => {
    const parsed = createPaymentOrderSchema.safeParse(
      order([
        line({
          customizations: [
            { id: "opt_cheese", name: "Extra cheese", price: 30 },
            { id: "opt_bacon", name: "Bacon", price: 60 },
          ],
          modifiers: [{ id: "opt_mayo", name: "No mayo", priceDelta: 0 }],
        }),
      ])
    );
    expect(parsed.success).toBe(true);
  });

  it("accepts exactly the cap on both nested arrays", () => {
    const parsed = createPaymentOrderSchema.safeParse(
      order([
        line({
          customizations: selections(MAX_SELECTIONS, "customizations"),
          modifiers: selections(MAX_SELECTIONS, "modifiers"),
        }),
      ])
    );
    expect(parsed.success).toBe(true);
  });

  it.each([
    ["customizations", 500],
    ["modifiers", 500],
  ] as const)("rejects 500 %s entries (the route answers 400)", (key, count) => {
    const parsed = createPaymentOrderSchema.safeParse(
      order([line({ [key]: selections(count, key) })])
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      // The cap is the REASON it was refused, not a side effect of some other
      // defect in the fixture.
      expect(parsed.error.issues.map((issue) => issue.code)).toEqual(["too_big"]);
      expect(
        parsed.error.issues.some((issue) => issue.path.includes(key) && issue.code === "too_big")
      ).toBe(true);
    }
  });

  it("rejects one entry past the cap", () => {
    const parsed = createPaymentOrderSchema.safeParse(
      order([line({ customizations: selections(MAX_SELECTIONS + 1, "customizations") })])
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.code)).toEqual(["too_big"]);
    }
  });
});
