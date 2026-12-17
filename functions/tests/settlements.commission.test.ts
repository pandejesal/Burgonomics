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
  type SettlementOrderSummary,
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

/** The statement a summary produces, so two months can be compared on net payable. */
function statementOf(summary: SettlementOrderSummary) {
  return buildSettlementStatement({
    branchId: "br_a",
    branchName: "A",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary,
    fee: { feePaise: 0, source: "commission", invalid: false },
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: NOV.endMs + 1,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 1,
  });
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
      25_000 - 3_500 - 590 - commission.totalPaise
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
    // The branch keeps the full 415 food+packaging minus commission and the
    // 2.36% gateway fee on the 41,500 processed (979 paise); the 35 courier
    // subsidy is the brand's cost, not a branch deduction.
    expect(statement.netPayablePaise).toBe(41_500 - 979 - commission.totalPaise);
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

/**
 * Owner decision 2026-12-06: every outlet is franchise-owned and the brand holds
 * the Borzo/Shadowfax courier account, so the brand pays the courier on a cash
 * delivery while the customer pays the delivery fee to the outlet in cash. That
 * fee must be recovered in the statement. Cash staying at the outlet is true of
 * the FOOD money; it is not true of the courier fee the brand fronted.
 */
describe("cash courier recovery (2026-12-06)", () => {
  function cashOrder(overrides: Record<string, any> = {}) {
    return {
      id: "ord_cash_1",
      branchId: "br_a",
      status: { code: "DELIVERED" },
      paymentMethod: "cod",
      settlementEffectiveAtMs: NOV.startMs + 120_000,
      pricing: {
        foodSubtotal: 200,
        discount: 0,
        loyaltyDiscount: 0,
        deliveryFee: 45,
        grandTotal: 245,
        split: {
          courierFeePaise: 4_500,
          courierCostPaise: 4_500,
          deliverySubsidyPaise: 0,
        },
      },
      ...overrides,
    };
  }

  it("recovers the 4,500-paise courier fee on a completed cash delivery", () => {
    const onlineOnly = summarizeSettlementOrders([order()], scope);
    const withCash = summarizeSettlementOrders([order(), cashOrder()], scope);

    expect(onlineOnly.cashCourierFeePaise).toBe(0);
    expect(withCash.cashCourierFeePaise).toBe(4_500);
    // The cash order must not disturb the online side.
    expect(withCash.onlineNetPaise).toBe(onlineOnly.onlineNetPaise);
    expect(withCash.courierFeeCollectedPaise).toBe(onlineOnly.courierFeeCollectedPaise);
    expect(withCash.cashCollectedPaise).toBe(24_500);

    const before = statementOf(onlineOnly);
    const after = statementOf(withCash);
    expect(after.cashCourierFeePaise).toBe(4_500);
    // 4,500 of fronted courier fee plus the cash order's own 1,123 cash
    // commission: two separate lines, each counted once.
    expect(after.cashCommissionTotalPaise).toBe(1_123);
    expect(before.netPayablePaise - after.netPayablePaise).toBe(4_500 + 1_123);
  });

  it("adds nothing for a free-delivery cash order", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          pricing: {
            foodSubtotal: 400,
            discount: 0,
            loyaltyDiscount: 0,
            deliveryFee: 0,
            grandTotal: 400,
            split: {
              courierFeePaise: 0,
              courierCostPaise: 3_500,
              deliverySubsidyPaise: 3_500,
            },
          },
        }),
      ],
      scope
    );
    expect(summary.cashOrders).toBe(1);
    expect(summary.cashCollectedPaise).toBe(40_000);
    expect(summary.cashCourierFeePaise).toBe(0);
    expect(statementOf(summary).cashCourierFeePaise).toBe(0);
  });

  it("adds nothing for a pending cash order and says the fee is still to come", () => {
    const summary = summarizeSettlementOrders([cashOrder({ status: { code: "PREPARING" } })], scope);
    expect(summary.cashPendingOrders).toBe(1);
    expect(summary.cashOrders).toBe(0);
    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.cashCourierFeePaise).toBe(0);

    const statement = statementOf(summary);
    expect(statement.netPayablePaise).toBe(0);
    expect(statement.notes.join(" ")).toMatch(/not yet completed/i);
    expect(statement.notes.join(" ")).toMatch(/courier/i);
    // W4-R5-F4: a cash sale is booked at HAND-OVER (cashCompletion moves
    // settlementEffectiveAtMs), so a later hand-over belongs to that month's
    // statement — the note must not tell ops to regenerate this month.
    expect(statement.notes.join(" ")).toMatch(/hand-over/i);
    expect(statement.notes.join(" ")).toMatch(/regenerate that month/i);
    expect(statement.notes.join(" ")).not.toMatch(/picked up when the month is regenerated/i);
  });

  it("says nothing about pending cash when there are none", () => {
    const statement = statementOf(summarizeSettlementOrders([order()], scope));
    expect(statement.notes.join(" ")).not.toMatch(/not yet completed/i);
  });

  it("adds nothing for a cancelled cash order", () => {
    const summary = summarizeSettlementOrders(
      [cashOrder({ status: { code: "CANCELLED" } })],
      scope
    );
    expect(summary.excludedOrders).toBe(1);
    expect(summary.cashOrders).toBe(0);
    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.cashCourierFeePaise).toBe(0);
  });

  it("recovers a delivery fee on a completed branch-UPI counter sale too", () => {
    // A counter walk-in normally has no delivery fee, so this is a no-op for
    // pure walk-ins. This fixture carries 4,500 to prove the fee is recovered
    // exactly like cash when such an order ever does carry one.
    const summary = summarizeSettlementOrders(
      [cashOrder({ paymentMethod: "upi", customerId: "cust_walkin" })],
      scope
    );
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.branchUpiCollectedPaise).toBe(24_500);
    expect(summary.cashOrders).toBe(0);
    expect(summary.cashCourierFeePaise).toBe(4_500);
    expect(summary.cashCommissionTotalPaise).toBe(1_123);
  });

  it("adds no courier fee on a branch-UPI counter sale without one", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          paymentMethod: "upi",
          customerId: "cust_walkin",
          pricing: {
            foodSubtotal: 200,
            discount: 0,
            loyaltyDiscount: 0,
            deliveryFee: 0,
            grandTotal: 200,
            split: { courierFeePaise: 0, deliverySubsidyPaise: 0 },
          },
        }),
      ],
      scope
    );
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.cashCourierFeePaise).toBe(0);
    expect(summary.cashCommissionTotalPaise).toBe(1_123);
  });

  it("sums the courier fee across cash orders and rounds the month total once", () => {
    const summary = summarizeSettlementOrders(
      [1, 2, 3].map((n) => cashOrder({ id: `ord_cash_${n}` })),
      scope
    );
    expect(summary.cashOrders).toBe(3);
    expect(summary.cashCourierFeePaise).toBe(13_500); // 3 x 4,500, rounded once
  });
});

/**
 * Exclusive-GST model (2026-12-16): an order stamped
 * `pricing.taxModel === "exclusive"` stores pre-GST net food, so the commission
 * base is used DIRECTLY. An unstamped legacy order stores GST-inclusive net
 * food and keeps the `/ (1 + GST_RATE)` extraction. All three accumulation
 * sites (online, completed cash, branch-UPI counter) must agree.
 */
describe("exclusive vs legacy GST commission base (2026-12-16)", () => {
  function exclusiveOnlineOrder(overrides: Record<string, any> = {}) {
    return order({
      payment: { capturedAmountPaise: 26_075 },
      pricing: {
        taxModel: "exclusive",
        taxInclusive: false,
        foodSubtotal: 200,
        discount: 0,
        loyaltyDiscount: 0,
        packagingFee: 15,
        deliveryFee: 35,
        gst: 10.75,
        grandTotal: 260.75,
        split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
      },
      ...overrides,
    });
  }

  it("online exclusive: base is the stored pre-GST net food, no /1.05", () => {
    const summary = summarizeSettlementOrders([exclusiveOnlineOrder()], scope);
    // Base 20,000 exactly → 5% = 1,000, GST 18% = 180.
    expect(summary.brandCommissionPaise).toBe(1_000);
    expect(summary.brandCommissionGstPaise).toBe(180);
    expect(summary.brandCommissionTotalPaise).toBe(1_180);
    // The legacy unstamped twin keeps the extraction (952 + 171 = 1,123).
    const legacy = summarizeSettlementOrders([order()], scope);
    expect(legacy.brandCommissionTotalPaise).toBe(1_123);
  });

  it("mixed month: legacy and exclusive bases sum exactly, rounded once", () => {
    const summary = summarizeSettlementOrders(
      [order({ id: "ord_legacy" }), exclusiveOnlineOrder({ id: "ord_excl" })],
      scope
    );
    // Exact base = 20,000/1.05 (legacy) + 20,000 (exclusive) = 39,047.619…
    const baseExact = 20_000 / (1 + GST_RATE) + 20_000;
    const commissionPaise = Math.round(baseExact * BRAND_COMMISSION_RATE);
    const gstPaise = Math.round(commissionPaise * COMMISSION_GST_RATE);
    expect(summary.brandCommissionPaise).toBe(commissionPaise);
    expect(summary.brandCommissionGstPaise).toBe(gstPaise);
  });

  it("online exclusive partial refund scales the direct base", () => {
    const summary = summarizeSettlementOrders(
      [
        exclusiveOnlineOrder({
          settlementProcessedRefunds: { rf_1: 5_215 },
          refundedTotalPaise: 5_215,
          refundStatus: "partially_refunded",
        }),
      ],
      scope
    );
    // Kept ratio = (26,075 - 5,215) / 26,075 = 0.8 → base 16,000 exactly.
    expect(summary.brandCommissionPaise).toBe(800);
    expect(summary.brandCommissionGstPaise).toBe(144);
    expect(summary.brandCommissionTotalPaise).toBe(944);
  });

  it("cash + branch-UPI exclusive: direct base on both counter sites", () => {
    const cash = {
      id: "ord_cash_excl",
      branchId: "br_a",
      status: { code: "DELIVERED" },
      paymentMethod: "cod",
      settlementEffectiveAtMs: NOV.startMs + 120_000,
      pricing: {
        taxModel: "exclusive",
        taxInclusive: false,
        foodSubtotal: 200,
        discount: 0,
        loyaltyDiscount: 0,
        deliveryFee: 45,
        grandTotal: 260.75,
        split: { courierFeePaise: 4_500, deliverySubsidyPaise: 0 },
      },
    };
    const codSummary = summarizeSettlementOrders([cash], scope);
    expect(codSummary.cashCommissionBasePaise).toBe(20_000);
    expect(codSummary.cashCommissionPaise).toBe(1_000);
    expect(codSummary.cashCommissionGstPaise).toBe(180);
    expect(codSummary.cashCommissionTotalPaise).toBe(1_180);

    const upiSummary = summarizeSettlementOrders(
      [{ ...cash, id: "ord_upi_excl", paymentMethod: "upi", customerId: "cust_walkin" }],
      scope
    );
    expect(upiSummary.branchUpiOrders).toBe(1);
    expect(upiSummary.cashCommissionBasePaise).toBe(20_000);
    expect(upiSummary.cashCommissionTotalPaise).toBe(1_180);
  });
});
