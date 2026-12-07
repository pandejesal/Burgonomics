import { describe, it, expect } from "vitest";

/**
 * Review 5 finding 4 — legacy cash totals have no enforced unit.
 *
 * `cashCollectedPaise` and `pricing.split.totalAmountPaise` are explicit paise.
 * `pricing.grandTotal` is rupees in every writer. A bare legacy `order.total`
 * could be either, so it is resolved against the row's own item/pricing
 * evidence, or excluded and flagged — never multiplied by 100 blindly.
 */
import {
  buildSettlementStatement,
  settlementMonthBounds,
  summarizeSettlementOrders,
  type SettlementFeeResolution,
} from "../src/modules/settlements/settlementMath";
import { resolveCashAmount } from "../src/modules/settlements/cashEvidence";

const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };
const FEE: SettlementFeeResolution = { feePaise: 0, source: "settlementFee", invalid: false };

/** A completed cash sale with ₹259 of item evidence (25900 paise). */
function cashOrder(extra: Record<string, any> = {}) {
  return {
    id: "ord_cash_units",
    branchId: "br_a",
    status: { code: "COMPLETED" },
    paymentMethod: "cod",
    settlementEffectiveAtMs: NOV.startMs + 1_000,
    items: [{ productId: "p1", name: "Burger", price: 259, quantity: 1 }],
    ...extra,
  };
}

function statementOf(summary: ReturnType<typeof summarizeSettlementOrders>) {
  return buildSettlementStatement({
    branchId: "br_a",
    branchName: "A",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary,
    fee: FEE,
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: NOV.endMs + 1,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 1,
  });
}

describe("legacy cash total units (review 5 finding 4)", () => {
  it("reads a paise-stored legacy total as paise (25900 stays 25,900 — not ₹25,900)", () => {
    const summary = summarizeSettlementOrders([cashOrder({ total: 25_900 })], scope);

    expect(summary.cashCollectedPaise).toBe(25_900);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });

  it("reads a rupee-stored legacy total as rupees (259 becomes 25,900 paise)", () => {
    const summary = summarizeSettlementOrders([cashOrder({ total: 259 })], scope);

    expect(summary.cashCollectedPaise).toBe(25_900);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });

  it("detects a paise-stored pricing.grandTotal against its rupee siblings", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          pricing: { foodSubtotal: 259, packagingFee: 0, deliveryFee: 0, grandTotal: 25_900 },
        }),
      ],
      scope
    );

    expect(summary.cashCollectedPaise).toBe(25_900);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });

  it("keeps the canonical rupee grandTotal at face value (259 -> 25,900 paise)", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          pricing: { foodSubtotal: 259, packagingFee: 0, deliveryFee: 0, grandTotal: 259 },
        }),
      ],
      scope
    );

    expect(summary.cashCollectedPaise).toBe(25_900);
  });

  it("keeps a heavily discounted rupee grandTotal at face value (not ambiguous)", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          pricing: {
            foodSubtotal: 259,
            discount: 180,
            packagingFee: 0,
            deliveryFee: 0,
            grandTotal: 79,
          },
        }),
      ],
      scope
    );

    expect(summary.cashCollectedPaise).toBe(7_900);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });

  it("lets an explicit cashCollectedPaise stamp win over a conflicting total unit", () => {
    const summary = summarizeSettlementOrders(
      [cashOrder({ cashCollectedPaise: 25_900, pricing: { grandTotal: 259 } })],
      scope
    );

    expect(summary.cashCollectedPaise).toBe(25_900);
  });

  it("excludes and flags an ambiguous bare total with no evidence instead of guessing", () => {
    const summary = summarizeSettlementOrders(
      [cashOrder({ items: undefined, total: 25_900 })],
      scope
    );

    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.cashOrders).toBe(1);
    expect(summary.cashAmountAmbiguousOrders).toBe(1);

    const statement = statementOf(summary);
    expect(statement.cashAmountAmbiguousOrders).toBe(1);
    expect(statement.complete).toBe(false);
    expect(statement.notes.join(" ")).toContain("ambiguous total unit");
  });

  it("applies the same unit safety to a completed branch-UPI counter sale", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          id: "ord_upi_units",
          paymentMethod: "upi",
          customerId: "cust_walkin",
          total: 25_900,
        }),
      ],
      scope
    );

    expect(summary.branchUpiCollectedPaise).toBe(25_900);
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });

  it("resolves the same scale through the shared cash helper", () => {
    expect(resolveCashAmount(cashOrder({ total: 25_900 })).paise).toBe(25_900);
    expect(resolveCashAmount(cashOrder({ total: 259 })).paise).toBe(25_900);
    expect(resolveCashAmount(cashOrder({ items: undefined, total: 25_900 }))).toMatchObject({
      paise: null,
      ambiguous: true,
    });
  });
});

describe("explicit zero-due bills (review 5 round 2)", () => {
  it("a coupon-covered branch-UPI row contributes 0, not the stale pre-discount legacy total", () => {
    const order = cashOrder({
      id: "ord_upi_zero_due",
      paymentMethod: "upi",
      customerId: "cust_walkin",
      total: 25_900,
      pricing: { grandTotal: 0 },
    });

    expect(resolveCashAmount(order)).toMatchObject({ paise: 0, source: "zero" });

    const summary = summarizeSettlementOrders([order], scope);
    expect(summary.branchUpiCollectedPaise).toBe(0);
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });

  it("an explicit zero grandTotal also resolves a completed cash row to 0", () => {
    const summary = summarizeSettlementOrders(
      [cashOrder({ total: 25_900, pricing: { grandTotal: 0 } })],
      scope
    );
    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.cashOrders).toBe(1);
  });

  it("a missing grandTotal still evidence-scales the legacy total", () => {
    const paiseLegacy = cashOrder({
      id: "ord_upi_legacy_paise",
      paymentMethod: "upi",
      customerId: "cust_walkin",
      total: 25_900,
      pricing: { foodSubtotal: 259, packagingFee: 0, deliveryFee: 0 },
    });
    const rupeeLegacy = cashOrder({
      id: "ord_upi_legacy_rupee",
      paymentMethod: "upi",
      customerId: "cust_walkin",
      total: 259,
      pricing: { foodSubtotal: 259, packagingFee: 0, deliveryFee: 0 },
    });

    expect(resolveCashAmount(paiseLegacy)).toMatchObject({
      paise: 25_900,
      source: "legacy_total_paise",
    });
    expect(resolveCashAmount(rupeeLegacy)).toMatchObject({
      paise: 25_900,
      source: "legacy_total_rupees",
    });

    const summary = summarizeSettlementOrders([paiseLegacy, rupeeLegacy], scope);
    expect(summary.branchUpiCollectedPaise).toBe(51_800);
    expect(summary.cashAmountAmbiguousOrders).toBe(0);
  });
});
