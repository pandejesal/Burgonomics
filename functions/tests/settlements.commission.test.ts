import { describe, expect, it } from "vitest";
import { brandCommissionForNetFood } from "../src/modules/payments/brandCommission";
import {
  BRAND_COMMISSION_RATE,
  COMMISSION_GST_RATE,
  GST_RATE,
} from "../src/modules/payments/taxRates";
import {
  buildSettlementStatement,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

/**
 * Owner decision 2026-11-30: the branch statement must deduct the 5% + GST brand
 * commission and the customer-paid courier fee, and must not pay the branch for
 * a free-delivery courier cost the brand absorbed.
 *
 * Expectations use the STATEMENT contract (single rounding at the total), not
 * `brandCommissionForNetFood`, which rounds base, commission and GST per order.
 * That triple-rounding is right for one receipt and drifts when summed.
 */
const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };

/** Exact pre-GST base per order, summed unrounded, then rounded once. */
function statementCommission(...netFoodExactPaise: number[]) {
  const baseExactPaise = netFoodExactPaise.reduce(
    (sum, net) => sum + net / (1 + GST_RATE),
    0
  );
  const commissionPaise = Math.round(baseExactPaise * BRAND_COMMISSION_RATE);
  const gstPaise = Math.round(commissionPaise * COMMISSION_GST_RATE);
  return { commissionPaise, gstPaise, totalPaise: commissionPaise + gstPaise };
}

function order(overrides: Record<string, any> = {}) {
  return {
    id: "ord_1",
    branchId: "br_a",
    status: { code: "DELIVERED" },
    paymentChannel: "razorpay",
    settlementEffectiveAtMs: NOV.startMs + 60_000,
    payment: { capturedAmountPaise: 25_000 },
    pricing: {
      foodSubtotal: 200,
      discount: 0,
      loyaltyDiscount: 0,
      packagingFee: 15,
      deliveryFee: 35,
      grandTotal: 250,
      freeDeliveryApplied: false,
      freeDeliveryThresholdPaise: 30_000,
      split: {
        courierFeePaise: 3_500,
        courierCostPaise: 3_500,
        deliverySubsidyPaise: 0,
        brandCommissionPaise: 952,
        brandCommissionGstPaise: 171,
      },
    },
    ...overrides,
  };
}

describe("settlement commission + courier deduction (2026-11-30)", () => {
  it("deducts the customer-paid courier fee and the 5% + GST commission", () => {
    const summary = summarizeSettlementOrders([order()], scope);
    const commission = statementCommission(20_000);
    expect(summary.onlineNetPaise).toBe(25_000);
    expect(summary.courierFeeCollectedPaise).toBe(3_500);
    expect(summary.brandCommissionPaise).toBe(commission.commissionPaise);
    expect(summary.brandCommissionGstPaise).toBe(commission.gstPaise);
    expect(summary.brandCommissionTotalPaise).toBe(commission.totalPaise);

    const statement = buildSettlementStatement({
      branchId: "br_a",
      branchName: "A",
      monthKey: "2026-11",
      month: NOV,
      version: 1,
      summary,
      fee: { feePaise: 200_000, source: "default", invalid: false },
      feeApplicable: { applicable: true, reason: "branch-active" },
      generatedAtMs: NOV.endMs + 1,
      generatedBy: "test",
      source: "on_demand",
      monthClosed: true,
      now: NOV.endMs + 1,
    });

    expect(statement.netPayablePaise).toBe(
      25_000 - 3_500 - commission.totalPaise
    );
    expect(statement.platformFeePaise).toBe(commission.totalPaise);
    expect(statement.platformFeeSource).toBe("commission");
    expect(statement.feeNote).toContain("5%");
  });

  it("does not charge the branch for a free-delivery courier subsidy", () => {
    const summary = summarizeSettlementOrders(
      [
        order({
          payment: { capturedAmountPaise: 41_500 },
          pricing: {
            foodSubtotal: 400,
            discount: 0,
            loyaltyDiscount: 0,
            packagingFee: 15,
            deliveryFee: 0,
            grandTotal: 415,
            freeDeliveryApplied: true,
            freeDeliveryThresholdPaise: 30_000,
            split: {
              courierFeePaise: 0,
              courierCostPaise: 3_500,
              deliverySubsidyPaise: 3_500,
              brandCommissionPaise: 1_905,
              brandCommissionGstPaise: 343,
            },
          },
        }),
      ],
      scope
    );
    const commission = statementCommission(40_000);
    expect(summary.courierFeeCollectedPaise).toBe(0); // customer paid nothing
    expect(summary.deliverySubsidyPaise).toBe(3_500); // brand cost, not a branch debit
    expect(summary.brandCommissionTotalPaise).toBe(commission.totalPaise);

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
    // The branch keeps the full 415 food+packaging minus commission; the 35
    // courier subsidy is the brand's cost, not a branch deduction.
    expect(statement.netPayablePaise).toBe(41_500 - commission.totalPaise);
    expect(statement.deliverySubsidyPaise).toBe(3_500);
  });

  it("charges no commission and no courier fee on a fully refunded order", () => {
    const summary = summarizeSettlementOrders(
      [
        order({
          settlementProcessedRefunds: { rf_1: 25_000 },
          refundedTotalPaise: 25_000,
          refundStatus: "refunded",
        }),
      ],
      scope
    );
    expect(summary.onlineNetPaise).toBe(0);
    expect(summary.courierFeeCollectedPaise).toBe(0);
    expect(summary.brandCommissionTotalPaise).toBe(0);
    expect(summary.brandCommissionPaise).toBe(0);
    expect(summary.brandCommissionGstPaise).toBe(0);
  });

  it("pro-rates commission and courier on a partial refund", () => {
    const summary = summarizeSettlementOrders(
      [
        order({
          settlementProcessedRefunds: { rf_1: 5_000 },
          refundedTotalPaise: 5_000,
          refundStatus: "partially_refunded",
        }),
      ],
      scope
    );
    // Exact, unrounded share: the statement applies the kept ratio before it
    // sums, so the expectation must not pre-round it either.
    const netFoodExactPaise = 20_000 * (20_000 / 25_000);
    const commission = statementCommission(netFoodExactPaise);
    expect(summary.onlineNetPaise).toBe(20_000);
    expect(summary.courierFeeCollectedPaise).toBe(2_800); // 3,500 x 0.8
    expect(summary.brandCommissionTotalPaise).toBe(commission.totalPaise);
    expect(summary.brandCommissionPaise).toBe(commission.commissionPaise);
    expect(summary.brandCommissionGstPaise).toBe(commission.gstPaise);
  });

  it("reconstructs the base from legacy pricing without a split", () => {
    const summary = summarizeSettlementOrders(
      [
        order({
          pricing: {
            foodSubtotal: 200,
            discount: 0,
            loyaltyDiscount: 0,
            packagingFee: 15,
            deliveryFee: 35,
            grandTotal: 250,
          },
          payment: { capturedAmountPaise: 25_000 },
        }),
      ],
      scope
    );
    const commission = statementCommission(20_000);
    expect(summary.courierFeeCollectedPaise).toBe(3_500);
    expect(summary.brandCommissionTotalPaise).toBe(commission.totalPaise);
  });

  it("agrees with the per-order commission contract when there is one order", () => {
    // One order has no sum to drift from: statement-level rounding and the
    // per-order helper must land on the same paise, which is what keeps a
    // single-order statement consistent with its receipt.
    const summary = summarizeSettlementOrders([order()], scope);
    const perOrder = brandCommissionForNetFood(20_000);
    expect(summary.brandCommissionPaise).toBe(perOrder.commissionPaise);
    expect(summary.brandCommissionGstPaise).toBe(perOrder.gstPaise);
    expect(summary.brandCommissionTotalPaise).toBe(perOrder.totalPaise);
  });
});
