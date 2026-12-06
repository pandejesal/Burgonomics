import { describe, expect, it } from "vitest";
import {
  BRAND_COMMISSION_RATE,
  COMMISSION_GST_RATE,
  GST_RATE,
} from "../src/modules/payments/taxRates";
import {
  buildSettlementStatement,
  SETTLEMENT_ASSUMPTIONS_VERSION,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

/**
 * Statement totals are round-of-sum, never sum-of-rounded.
 *
 * RED evidence (pre-fix): `summarizeSettlementOrders` rounded the courier share
 * and the net-food base per order, and `brandCommissionForNetFood` rounded a
 * third time for GST. With many small orders that per-order rounding drifts
 * away from rounding the exact month total — the branch is paid the wrong
 * amount and the error grows with volume.
 *
 * GREEN: exact per-order shares are accumulated, then rounded once at the
 * statement total. The per-order `pricing.split` stays intentionally rounded
 * for the receipt (asserted by the parity suites, untouched here).
 */
const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };

/** 1001 paise of net food, half the capture refunded, 101 paise courier fee. */
function driftedOrder(id: string) {
  return {
    id,
    branchId: "br_a",
    status: { code: "DELIVERED" },
    paymentChannel: "razorpay",
    settlementEffectiveAtMs: NOV.startMs + 60_000,
    // Captured 2002, refunded 1001 → keptRatio 0.5 exactly.
    payment: { capturedAmountPaise: 2_002 },
    settlementProcessedRefunds: { ["rf_" + id]: 1_001 },
    pricing: {
      foodSubtotal: 10.01, // 1001 paise GST-inclusive net food
      discount: 0,
      loyaltyDiscount: 0,
      packagingFee: 0,
      deliveryFee: 1.01,
      grandTotal: 11.02,
      split: { courierFeePaise: 101, deliverySubsidyPaise: 0 },
    },
  };
}

const orders = Array.from({ length: 50 }, (_, index) => driftedOrder(`ord_${index}`));

/**
 * The per-order three-step contract (`brandCommissionForNetFood`): round the
 * net food, round the pre-GST base, round the commission, round the GST. Right
 * for one receipt; used here as the pre-fix oracle and as the single-order
 * parity reference.
 */
function perOrderRoundedCommission(netFoodPaise: number, keptRatio: number): number {
  const net = Math.round(netFoodPaise * keptRatio);
  const base = Math.round(net / (1 + GST_RATE));
  const commission = Math.round(base * BRAND_COMMISSION_RATE);
  const gst = Math.round(commission * COMMISSION_GST_RATE);
  return commission + gst;
}

describe("settlement rounding — one rounding point at the statement total", () => {
  it("sums exact shares over 50 orders instead of 50 rounded shares", () => {
    const summary = summarizeSettlementOrders(orders, scope);

    // Exact month sums: 50 x (101 x 0.5) = 2525 courier paise, and
    // 50 x (1001 x 0.5) / 1.05 = 23833.33… pre-GST base paise.
    // Rounding those totals once gives commission 1192, GST 215.
    expect(summary.onlineCollectedPaise).toBe(100_100);
    expect(summary.onlineRefundedPaise).toBe(50_050);
    expect(summary.onlineNetPaise).toBe(50_050);
    expect(summary.courierFeeCollectedPaise).toBe(2_525);
    expect(summary.brandCommissionPaise).toBe(1_192);
    expect(summary.brandCommissionGstPaise).toBe(215);
    expect(summary.brandCommissionTotalPaise).toBe(1_407);

    // Measured drift on this fixture: the pre-fix sum-of-rounded totals were
    // 2_550 courier (50 x 51) and 1_400 commission + GST (50 x 28). Single
    // rounding gives 2_525 and 1_407, so the old statement overstated the
    // deduction by 25 paise on courier and 7 on commission — 18 paise short.
    expect(summary.courierFeeCollectedPaise).not.toBe(50 * Math.round(101 * 0.5));
    expect(summary.brandCommissionTotalPaise).not.toBe(
      50 * perOrderRoundedCommission(1_001, 0.5)
    );
    // Guard the fixture against silently changing shape.
    expect(perOrderRoundedCommission(1_001, 0.5)).toBe(28);
  });

  it("carries the single-rounded totals into the statement without re-rounding", () => {
    const summary = summarizeSettlementOrders(orders, scope);
    const statement = buildSettlementStatement({
      branchId: "br_a",
      branchName: "A",
      monthKey: "2026-11",
      month: NOV,
      version: 1,
      summary,
      fee: { feePaise: 0, source: "default", invalid: false },
      feeApplicable: { applicable: true, reason: "branch-active" },
      generatedAtMs: NOV.endMs + 1,
      generatedBy: "test",
      source: "on_demand",
      monthClosed: true,
      now: NOV.endMs + 1,
    });

    expect(statement.courierFeePaise).toBe(2_525);
    expect(statement.brandCommissionPaise).toBe(1_192);
    expect(statement.brandCommissionGstPaise).toBe(215);
    expect(statement.platformFeePaise).toBe(1_407);
    // Gateway fee on the 50,050 NET after refunds, rounded once: 1,181.18 → 1,181.
    expect(statement.gatewayFeePaise).toBe(1_181);
    expect(statement.netPayablePaise).toBe(50_050 - 2_525 - 1_407 - 1_181);
    // The rule is stamped with the assumption version that documents it
    // (ASSUMPTIONS.md item 9), not as a per-statement note — branch callers
    // never see internal notes, so a note would fork the owner/branch CSV.
    expect(statement.assumptionsVersion).toBe(SETTLEMENT_ASSUMPTIONS_VERSION);
  });

  it("rounds an exact half paise once, at the total", () => {
    // 1 order x 101 x 0.5 = 50.5 exact → 51 on its own; two such orders must
    // give round(101) = 101, not 51 + 51 = 102.
    const summary = summarizeSettlementOrders(
      [driftedOrder("ord_half_a"), driftedOrder("ord_half_b")],
      scope
    );
    expect(summary.courierFeeCollectedPaise).toBe(101);
    expect(summary.courierFeeCollectedPaise).not.toBe(102);
  });

  it("keeps a single order identical to the per-order commission contract", () => {
    const single = summarizeSettlementOrders([driftedOrder("ord_single")], scope);
    // Same fixture, one order: 500.5 net food → base 476.67 → 24 commission
    // and 4 GST, exactly what the per-order helper produces.
    expect(single.brandCommissionPaise + single.brandCommissionGstPaise).toBe(
      perOrderRoundedCommission(1_001, 0.5)
    );
  });
});
