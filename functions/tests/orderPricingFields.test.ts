import { describe, it, expect } from "vitest";
import type { PricingBreakdown } from "../src/modules/payments/pricing.engine";
import {
  amountPaiseOf,
  customerTotalsOf,
  orderPricingFieldsOf,
  refreshedOnlineDraftReceipt,
} from "../src/modules/payments/orderPricingFields";

function breakdown(overrides: Partial<PricingBreakdown> = {}): PricingBreakdown {
  return {
    taxModel: "exclusive",
    taxInclusive: false,
    foodSubtotal: 199,
    packagingFee: 15,
    deliveryFee: 40,
    gst: 10.7,
    foodGst: 9.95,
    packagingGst: 0.75,
    cgst: 5.35,
    sgst: 5.35,
    lineSnapshots: [],
    discount: 20,
    loyaltyDiscount: 0,
    grandTotal: 244.7,
    pricingDegraded: false,
    freeDeliveryApplied: false,
    freeDeliveryThresholdPaise: 30000,
    split: {
      courierFeePaise: 4000,
      courierCostPaise: 4000,
      deliverySubsidyPaise: 0,
      brandCommissionPaise: 8.95,
      brandCommissionGstPaise: 1.61,
      branchTransferPaise: 23344,
      totalAmountPaise: 24470,
    },
    ...overrides,
  };
}

describe("orderPricingFieldsOf", () => {
  it("derives totals and every flat mirror from one breakdown (rupees)", () => {
    const pricing = breakdown();
    const fields = orderPricingFieldsOf(pricing);

    // `pricing` is written in the full customer-totals shape (same as the
    // draft), NOT the bare breakdown: the intent stamp merges into the draft
    // map, so every alias must be overwritten too.
    expect(fields.pricing).toEqual(customerTotalsOf(pricing));
    expect(fields.pricing).toBe(fields.totals);
    expect(fields.pricing.subtotal).toBe(199);
    expect(fields.pricing.taxes).toBe(10.7);
    expect(fields.pricing.promoDiscount).toBe(20);
    expect(fields.pricing.packingFee).toBe(15);
    expect(fields.pricing.currency).toBe("INR");
    expect(fields.subtotal).toBe(199);
    expect(fields.tax).toBe(10.7);
    expect(fields.deliveryFee).toBe(40);
    expect(fields.total).toBe(244.7);

    expect(fields.totals).toMatchObject({
      foodSubtotal: 199,
      subtotal: 199,
      itemDiscount: 0,
      promoDiscount: 20,
      taxes: 10.7,
      gstRate: 0.05,
      packingFee: 15,
      packagingFee: 15,
      deliveryFee: 40,
      discount: 20,
      grandTotal: 244.7,
      currency: "INR",
    });
  });

  it("keeps the total additive: subtotal - discounts + fees + taxes", () => {
    const { totals } = orderPricingFieldsOf(breakdown());
    const rowSum =
      totals.subtotal - totals.itemDiscount - totals.promoDiscount + totals.packingFee + totals.deliveryFee;
    expect(Math.round((rowSum + totals.taxes) * 100) / 100).toBe(totals.grandTotal);
  });
});

describe("amountPaiseOf", () => {
  it("rounds rupees to exact integer paise like the payable gate", () => {
    expect(amountPaiseOf({ grandTotal: 224.7 })).toBe(22470);
    expect(amountPaiseOf({ grandTotal: 1065.75 })).toBe(106575);
    expect(amountPaiseOf({ grandTotal: 0 })).toBe(0);
  });
});

describe("refreshedOnlineDraftReceipt", () => {
  it("replaces only the money claims and preserves identity/status", () => {
    const receipt = {
      orderId: "ord_1",
      attemptId: "attempt_1",
      replayed: false,
      amountPaise: 17325,
      estimatedAt: "2026-12-21T10:00:00+05:30",
      totals: { grandTotal: 173.25 },
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    };

    const refreshed = refreshedOnlineDraftReceipt(receipt, breakdown());

    expect(refreshed.amountPaise).toBe(24470);
    expect(refreshed.totals.grandTotal).toBe(244.7);
    expect(refreshed.totals.subtotal).toBe(199);
    expect(refreshed.orderId).toBe("ord_1");
    expect(refreshed.attemptId).toBe("attempt_1");
    expect(refreshed.replayed).toBe(false);
    expect(refreshed.estimatedAt).toBe("2026-12-21T10:00:00+05:30");
    expect(refreshed.status).toEqual(receipt.status);
  });
});
