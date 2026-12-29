import { describe, expect, it } from "vitest";
import {
  BRAND_COMMISSION_RATE,
  COMMISSION_GST_RATE,
  GST_RATE,
  RAZORPAY_GATEWAY_FEE_RATE,
} from "../src/modules/payments/taxRates";
import {
  buildSettlementStatement,
  SETTLEMENT_ASSUMPTIONS_VERSION,
  SETTLEMENT_FEE_NOTE,
  settlementMonthBounds,
  summarizeSettlementOrders,
  type SettlementOrderSummary,
} from "../src/modules/settlements/settlementMath";

/**
 * Owner decision 2026-12-06 (r3):
 *
 *  - a completed cash sale AND a completed branch-UPI counter sale carry the
 *    SAME 5% + 18% GST commission as an online order, on the pre-GST food base,
 *    counted across the month's counter total and settled as its OWN line;
 *  - the ~2.36% Razorpay gateway fee (2% + 18% GST) is charged to the BRANCH, on
 *    the online net after refunds (a refund reverses the fee too).
 *
 * Counter food money itself still stays with the branch: only the commission and
 * the recovered courier fee cross the statement.
 */
const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };

/** Food 200.00, no discount: the exact pre-GST base is 20000 / 1.05. */
const CASH_BASE_EXACT_PAISE = 20_000 / (1 + GST_RATE);
const CASH_COMMISSION_PAISE = Math.round(CASH_BASE_EXACT_PAISE * BRAND_COMMISSION_RATE);
const CASH_COMMISSION_GST_PAISE = Math.round(CASH_COMMISSION_PAISE * COMMISSION_GST_RATE);

function onlineOrder(overrides: Record<string, any> = {}) {
  return {
    id: "ord_online_1",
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
      split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
    },
    ...overrides,
  };
}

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
      deliveryFee: 0,
      grandTotal: 200,
      split: { courierFeePaise: 0, deliverySubsidyPaise: 0 },
    },
    ...overrides,
  };
}

function summaryOf(overrides: Partial<SettlementOrderSummary> = {}): SettlementOrderSummary {
  return {
    onlineCollectedPaise: 0,
    onlineRefundedPaise: 0,
    onlineNetPaise: 0,
    courierFeeCollectedPaise: 0,
    cashCourierFeePaise: 0,
    brandCommissionPaise: 0,
    brandCommissionGstPaise: 0,
    brandCommissionTotalPaise: 0,
    cashCommissionBasePaise: 0,
    cashCommissionPaise: 0,
    cashCommissionGstPaise: 0,
    cashCommissionTotalPaise: 0,
    gatewayFeePaise: 0,
    deliverySubsidyPaise: 0,
    onlineOrders: 0,
    cashCollectedPaise: 0,
    cashRefundedTotalPaise: 0,
    cashOrders: 0,
    cashPendingOrders: 0,
    branchUpiCollectedPaise: 0,
    branchUpiOrders: 0,
    excludedOrders: 0,
    outOfScopeOrders: 0,
    ordersScanned: 0,
    truncated: false,
    captureUnresolved: 0,
    unresolvedTruncated: false,
    ...overrides,
  };
}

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

describe("cash commission (owner decision 2026-12-06)", () => {
  it("charges 5% + GST on the pre-GST base of a completed cash sale", () => {
    const summary = summarizeSettlementOrders([cashOrder()], scope);

    expect(summary.cashOrders).toBe(1);
    expect(summary.cashCollectedPaise).toBe(20_000);
    // The base is PRE-GST: menu prices are GST-inclusive, so 200.00 gross is
    // 190.48 of food value. Rounding happens once, here.
    expect(summary.cashCommissionBasePaise).toBe(19_048);
    expect(summary.cashCommissionPaise).toBe(952);
    expect(summary.cashCommissionGstPaise).toBe(171);
    expect(summary.cashCommissionTotalPaise).toBe(1_123);
    expect(summary.cashCommissionTotalPaise).toBe(
      summary.cashCommissionPaise + summary.cashCommissionGstPaise
    );
    // Independent of the online commission, which has no orders here.
    expect(summary.brandCommissionPaise).toBe(0);
    expect(summary.brandCommissionGstPaise).toBe(0);
    expect(summary.brandCommissionTotalPaise).toBe(0);
  });

  it("is a separate statement line and is deducted from the net payable", () => {
    const summary = summarizeSettlementOrders([cashOrder()], scope);
    const statement = statementOf(summary);

    expect(statement.cashCommissionBasePaise).toBe(19_048);
    expect(statement.cashCommissionPaise).toBe(952);
    expect(statement.cashCommissionGstPaise).toBe(171);
    expect(statement.cashCommissionTotalPaise).toBe(1_123);
    // No online money: the cash commission alone makes the branch owe the
    // brand, which is settled through the same month-end statement.
    expect(statement.netPayablePaise).toBe(-1_123);
    expect(statement.branchOwes).toBe(true);
    // The cash food money itself never enters the payable.
    expect(statement.cashCollectedPaise).toBe(20_000);
    expect(statement.platformFeePaise).toBe(0);
    // The branch-visible note must name the real cause, not blame online money
    // on a month that had no online sales at all.
    expect(statement.notes.join(" ")).toContain("Deductions");
    expect(statement.notes.join(" ")).not.toContain("Online money did not cover");
  });

  it("charges nothing for pending and cancelled orders", () => {
    const pending = summarizeSettlementOrders([cashOrder({ status: { code: "PREPARING" } })], scope);
    expect(pending.cashPendingOrders).toBe(1);
    expect(pending.cashOrders).toBe(0);
    expect(pending.cashCommissionBasePaise).toBe(0);
    expect(pending.cashCommissionTotalPaise).toBe(0);

    const cancelled = summarizeSettlementOrders([cashOrder({ status: { code: "CANCELLED" } })], scope);
    expect(cancelled.excludedOrders).toBe(1);
    expect(cancelled.cashCommissionTotalPaise).toBe(0);

    const pendingWalkInUpi = summarizeSettlementOrders(
      [cashOrder({ paymentMethod: "upi", customerId: "cust_walkin", status: { code: "PREPARING" } })],
      scope
    );
    expect(pendingWalkInUpi.excludedOrders).toBe(1);
    expect(pendingWalkInUpi.cashCommissionTotalPaise).toBe(0);
  });

  it("keeps the cash summary byte-identical (no counter-UPI leakage)", () => {
    expect(summarizeSettlementOrders([cashOrder()], scope)).toEqual(
      summaryOf({
        cashCollectedPaise: 20_000,
        cashOrders: 1,
        cashCommissionBasePaise: 19_048,
        cashCommissionPaise: 952,
        cashCommissionGstPaise: 171,
        cashCommissionTotalPaise: 1_123,
        cashAmountAmbiguousOrders: 0,
        refundEvidenceMissingOrders: 0,
        onlineLaneAmbiguousOrders: 0,
        // Audit fix: a marked gateway row with no readable amount is now
        // counted separately (and blocks completeness) instead of vanishing
        // into `excludedOrders`. Zero here: this summary has no online row.
        onlineAmountUnreadableOrders: 0,
        ordersScanned: 1,
      })
    );
  });

  it("counts a paid counter-UPI sale in its ENTRY month from its own stamp", () => {
    const entryMs = NOV.startMs + 5 * 60_000;
    const paidAtEntry = cashOrder({
      id: "ord_upi_entry",
      paymentMethod: "upi",
      customerId: "cust_walkin",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      counterUpiCollectedPaise: 20_000,
      receiptEvidence: { kind: "counter_upi", paise: 20_000, stampedAtMs: entryMs, by: "server" },
      settlementEffectiveAtMs: entryMs,
      // A stale cash field must never be reused for a UPI order.
      cashCollectedPaise: 999_999,
    });
    const summary = summarizeSettlementOrders([paidAtEntry], scope);
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.branchUpiCollectedPaise).toBe(20_000);
    expect(summary.cashOrders).toBe(0);
    expect(summary.cashCollectedPaise).toBe(0);
    // Owner decision: the month is the till-entry month, never the hand-over.
    const dec = settlementMonthBounds("2026-12");
    expect(
      summarizeSettlementOrders([paidAtEntry], {
        branchId: "br_a", startMs: dec.startMs, endMs: dec.endMs,
      }).branchUpiOrders
    ).toBe(0);
  });

  it("commissions a completed branch-UPI counter sale exactly like cash", () => {
    const walkInUpi = summarizeSettlementOrders(
      [cashOrder({ paymentMethod: "upi", customerId: "cust_walkin" })],
      scope
    );
    // The walk-in UPI totals stay informational, but the sale is completed
    // counter money for commission and courier-recovery purposes.
    expect(walkInUpi.branchUpiOrders).toBe(1);
    expect(walkInUpi.branchUpiCollectedPaise).toBe(20_000);
    expect(walkInUpi.cashOrders).toBe(0);
    expect(walkInUpi.cashCommissionBasePaise).toBe(19_048);
    expect(walkInUpi.cashCommissionPaise).toBe(952);
    expect(walkInUpi.cashCommissionGstPaise).toBe(171);
    expect(walkInUpi.cashCommissionTotalPaise).toBe(1_123);
  });

  it("pro-rates a partially returned branch-UPI sale's commission and courier recovery", () => {
    // 20% returned at the till (4,700 of 23,500): the kept ratio 0.8 scales
    // the courier fee AND the pre-GST food base exactly like cash — gross
    // collected stays gross, only the shares the branch deducts shrink.
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          id: "ord_upi_return_partial",
          paymentMethod: "upi",
          customerId: "cust_walkin",
          counterUpiCollectedPaise: 23_500,
          refundedTotalPaise: 4_700,
          pricing: {
            foodSubtotal: 200,
            discount: 0,
            loyaltyDiscount: 0,
            deliveryFee: 35,
            grandTotal: 235,
            split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
          },
        }),
      ],
      scope
    );
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.branchUpiCollectedPaise).toBe(23_500);
    expect(summary.cashCourierFeePaise).toBe(2_800); // 3,500 x 0.8
    expect(summary.cashCommissionBasePaise).toBe(15_238); // 19,047.619... x 0.8
    expect(summary.cashCommissionPaise).toBe(762);
    expect(summary.cashCommissionGstPaise).toBe(137);
    expect(summary.cashCommissionTotalPaise).toBe(899);
  });

  it("zeroes a fully returned branch-UPI sale's commission and courier recovery", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder({
          id: "ord_upi_return_full",
          paymentMethod: "upi",
          customerId: "cust_walkin",
          counterUpiCollectedPaise: 23_500,
          settlementProcessedRefunds: { rf_counter_return: 23_500 },
          pricing: {
            foodSubtotal: 200,
            discount: 0,
            loyaltyDiscount: 0,
            deliveryFee: 35,
            grandTotal: 235,
            split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
          },
        }),
      ],
      scope
    );
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.branchUpiCollectedPaise).toBe(23_500); // gross stays gross
    expect(summary.cashCourierFeePaise).toBe(0);
    expect(summary.cashCommissionBasePaise).toBe(0);
    expect(summary.cashCommissionPaise).toBe(0);
    expect(summary.cashCommissionGstPaise).toBe(0);
    expect(summary.cashCommissionTotalPaise).toBe(0);
  });

  it("commissions cash and branch-UPI as ONE monthly counter base, rounded once", () => {
    const summary = summarizeSettlementOrders(
      [
        cashOrder(),
        cashOrder({ id: "ord_upi_1", paymentMethod: "upi", customerId: "cust_walkin" }),
      ],
      scope
    );
    expect(summary.cashOrders).toBe(1);
    expect(summary.branchUpiOrders).toBe(1);
    // 2 x 19047.619… = 38095.238… pre-GST base paise: one month total, one
    // rounding point, so 1,905 + 343 = 2,248 — not 2 x 1,123 = 2,246.
    expect(summary.cashCommissionBasePaise).toBe(38_095);
    expect(summary.cashCommissionPaise).toBe(1_905);
    expect(summary.cashCommissionGstPaise).toBe(343);
    expect(summary.cashCommissionTotalPaise).toBe(2_248);
    expect(summary.cashCommissionTotalPaise).not.toBe(2 * 1_123);
  });

  it("counts the cash commission once, alongside the online commission", () => {
    const summary = summarizeSettlementOrders([onlineOrder(), cashOrder()], scope);
    const statement = statementOf(summary);

    // Online: 200.00 of food at the same rates, plus the 3,500 courier fee.
    expect(statement.brandCommissionPaise).toBe(952);
    expect(statement.brandCommissionGstPaise).toBe(171);
    expect(statement.cashCommissionTotalPaise).toBe(1_123);
    // platformFeePaise is the legacy ONLINE commission line: folding the cash
    // commission into it would deduct 2,246 instead of 1,123 here.
    expect(statement.platformFeePaise).toBe(1_123);
    expect(statement.platformFeePaise).toBe(
      statement.brandCommissionPaise + statement.brandCommissionGstPaise
    );
    expect(statement.gatewayFeePaise).toBe(590); // round(25,000 x 2.36%)
    expect(statement.netPayablePaise).toBe(25_000 - 3_500 - 590 - 1_123 - 1_123);
    expect(statement.netPayablePaise).toBe(18_664);
  });

  it("sums the month's exact cash base before rounding, like the online path", () => {
    // Three 200.00 cash sales: 3 x 19047.619… = 57142.857… base paise, so the
    // month rounds once (57,143) instead of adding three rounded bases.
    const summary = summarizeSettlementOrders(
      [1, 2, 3].map((n) => cashOrder({ id: `ord_cash_${n}` })),
      scope
    );
    expect(summary.cashCommissionBasePaise).toBe(57_143);
    expect(summary.cashCommissionPaise).toBe(2_857);
    expect(summary.cashCommissionGstPaise).toBe(514);
    expect(summary.cashCommissionTotalPaise).toBe(3_371);
    // Not 3 x 1,123 = 3,369 from per-order rounding.
    expect(summary.cashCommissionTotalPaise).not.toBe(3 * 1_123);
  });
});

describe("Razorpay gateway fee charged to the branch (2026-12-06, r3)", () => {
  it("takes 2.36% of the processed online amount when nothing is refunded", () => {
    const summary = summarizeSettlementOrders(
      [onlineOrder({ payment: { capturedAmountPaise: 1_300_000 }, pricing: undefined })],
      scope
    );
    expect(RAZORPAY_GATEWAY_FEE_RATE).toBe(0.0236);
    expect(summary.onlineCollectedPaise).toBe(1_300_000);
    // 2% + 18% GST on the 2% = 2.36%. With no refunds, net = gross.
    expect(summary.gatewayFeePaise).toBe(30_680);
    expect(statementOf(summary).netPayablePaise).toBe(1_300_000 - 30_680);
  });

  it("is zero when no online money was processed", () => {
    const summary = summarizeSettlementOrders([cashOrder()], scope);
    expect(summary.onlineCollectedPaise).toBe(0);
    expect(summary.gatewayFeePaise).toBe(0);
    expect(statementOf(summary).gatewayFeePaise).toBe(0);
  });

  it("is reversed by a refund: 2.36% of the online NET after refunds", () => {
    // A refund returns goods money AND reverses the branch's fee on it, so the
    // fee is computed on the 60,000 that stayed collected, not the 100,000
    // capture.
    const summary = summarizeSettlementOrders(
      [
        onlineOrder({
          payment: { capturedAmountPaise: 100_000 },
          pricing: undefined,
          settlementProcessedRefunds: { rf_1: 40_000 },
        }),
      ],
      scope
    );
    expect(summary.onlineCollectedPaise).toBe(100_000);
    expect(summary.onlineNetPaise).toBe(60_000);
    expect(summary.gatewayFeePaise).toBe(1_416); // round(60,000 x 2.36%)
    expect(statementOf(summary).netPayablePaise).toBe(60_000 - 1_416);
  });

  it("is zero on a full refund", () => {
    const summary = summarizeSettlementOrders(
      [
        onlineOrder({
          payment: { capturedAmountPaise: 25_000 },
          pricing: undefined,
          settlementProcessedRefunds: { rf_full: 25_000 },
          refundStatus: "refunded",
        }),
      ],
      scope
    );
    expect(summary.onlineNetPaise).toBe(0);
    expect(summary.gatewayFeePaise).toBe(0);
    expect(statementOf(summary).netPayablePaise).toBe(0);
  });

  it("equals the formula for a mixed month, with nothing double counted", () => {
    const summary = summarizeSettlementOrders(
      [
        onlineOrder({ payment: { capturedAmountPaise: 100_000 } }),
        onlineOrder({
          id: "ord_online_2",
          payment: { capturedAmountPaise: 50_000 },
          pricing: undefined,
          settlementProcessedRefunds: { rf_2: 10_000 },
        }),
        cashOrder(),
      ],
      scope
    );
    const statement = statementOf(summary);

    expect(statement.netPayablePaise).toBe(
      statement.onlineNetPaise -
        statement.courierFeePaise -
        statement.cashCourierFeePaise -
        statement.gatewayFeePaise -
        statement.platformFeePaise -
        statement.cashCommissionTotalPaise
    );
    // 140,000 net - 3,500 courier - 3,304 gateway (2.36% of 140,000)
    // - 1,123 online commission - 1,123 counter commission.
    expect(statement.gatewayFeePaise).toBe(3_304);
    expect(statement.netPayablePaise).toBe(130_950);
  });
});

describe("statement contract for the 2026-12-06 decision", () => {
  it("stamps the new assumptions version and spells out every fee", () => {
    const statement = statementOf(summaryOf());
    expect(SETTLEMENT_ASSUMPTIONS_VERSION).toBe("2026-12-16-exclusive-gst");
    expect(statement.assumptionsVersion).toBe("2026-12-16-exclusive-gst");
    expect(SETTLEMENT_FEE_NOTE).toMatch(/online/i);
    expect(SETTLEMENT_FEE_NOTE).toMatch(/cash/i);
    expect(SETTLEMENT_FEE_NOTE).toContain("5%");
    expect(SETTLEMENT_FEE_NOTE).toContain("18%");
    expect(SETTLEMENT_FEE_NOTE).toContain("2.36%");
    expect(SETTLEMENT_FEE_NOTE).toMatch(/after\s+refunds/i);
    expect(statement.feeNote).toBe(SETTLEMENT_FEE_NOTE);
  });

  it("normalises a malformed summary amount instead of deducting NaN", () => {
    const statement = statementOf(
      summaryOf({ gatewayFeePaise: Number.NaN, cashCommissionTotalPaise: Number.NaN })
    );
    expect(statement.gatewayFeePaise).toBe(0);
    expect(statement.cashCommissionTotalPaise).toBe(0);
    expect(Number.isFinite(statement.netPayablePaise)).toBe(true);
    expect(statement.netPayablePaise).toBe(0);
  });
});
