import { describe, expect, it, vi } from "vitest";

/**
 * R5-F2: the pricing seam must not apply a loyalty discount while Grill-Coins
 * redemption is disabled.
 *
 * The public checkout path refuses a non-zero redemption in
 * `resolveRedeemableCoins` before pricing runs, but `computeSnapshotPricing` is
 * exported and reachable from direct/internal callers (walk-in transaction,
 * repricing). Before this fix it read `loyaltyPointsToRedeem` from the bare
 * input and granted up to 20% off with no switch check — an unfunded discount.
 *
 * The switch is pinned DISABLED here (the production default); the enabled-path
 * maths is covered by pricing.walkin-snapshots.test.ts / pricing.parity.test.ts.
 */
vi.hoisted(() => {
  process.env.GRILL_COINS_REDEMPTION_ENABLED = "false";
});

import { computeSnapshotPricing } from "../src/modules/payments/pricing.engine";
import type { BranchPricingConfig } from "../src/modules/payments/branchPricing";

const branchConfig: BranchPricingConfig = {
  packagingFee: 15,
  monthlyFeePaise: 0,
  packaging: null,
};

const products = new Map([
  ["prod_199", { price: 199, inStock: true }],
]);

const items = [{ id: "l1", productId: "prod_199", name: "Burger", price: 199, quantity: 1 }];

function price(loyaltyPointsToRedeem?: number) {
  return computeSnapshotPricing({
    items,
    orderType: "takeaway",
    products,
    branchConfig,
    branchId: "b1",
    ...(loyaltyPointsToRedeem === undefined ? {} : { loyaltyPointsToRedeem }),
  });
}

describe("R5-F2 loyalty redemption is refused by the pricing seam while disabled", () => {
  it("throws a typed COIN_REDEMPTION_DISABLED instead of granting an unfunded discount", () => {
    try {
      price(20);
      throw new Error("expected the seam to refuse a disabled redemption");
    } catch (err: any) {
      expect(err?.code).toBe("COIN_REDEMPTION_DISABLED");
      expect(err?.statusCode).toBe(409);
    }
  });

  it("keeps pricing a zero/absent redemption exactly as before", () => {
    const without = price();
    const zero = price(0);
    expect(without.loyaltyDiscount).toBe(0);
    expect(zero.loyaltyDiscount).toBe(0);
    expect(zero.grandTotal).toBe(without.grandTotal);
    // Rs.199 + 5% GST (9.95) + packaging 15 + 5% packaging GST (0.75).
    expect(without.grandTotal).toBe(224.7);
  });
});
