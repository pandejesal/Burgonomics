import { describe, it, expect } from "vitest";

/**
 * Franchise settlement: month-end statement maths (owner decision 2026-11-30).
 *
 * The flat monthly fee was retired; statements are commission-only:
 *
 *   net payable = online collected centrally - online refunds - courier fees
 *                 - gateway fee - online commission+GST - counter commission+GST
 *   cash sales (COD + counter) are shown for information only, they never move
 *   the net payable because the branch already holds that money.
 *
 * Pure module: no Firestore, no clock, no network.
 */

import { DEFAULT_MONTHLY_FEE_RUPEES } from "../src/modules/payments/branchPricing";
import {
  DEFAULT_SETTLEMENT_FEE_RUPEES,
  SETTLEMENT_ASSUMPTIONS_VERSION,
  SETTLEMENT_CSV_HEADERS,
  buildSettlementStatement,
  isBranchFeeApplicable,
  previousSettlementMonthKey,
  resolveSettlementFeePaise,
  settlementCsv,
  settlementCsvRow,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

const DAY = 24 * 60 * 60 * 1000;

describe("settlement month buckets (Asia/Kolkata)", () => {
  it("2026-11 starts at 18:30Z on 31 Oct and ends at 18:30Z on 30 Nov", () => {
    const { startMs, endMs } = settlementMonthBounds("2026-11");
    expect(startMs).toBe(Date.UTC(2026, 9, 31, 18, 30, 0, 0));
    expect(endMs).toBe(Date.UTC(2026, 10, 30, 18, 30, 0, 0));
    expect(endMs - startMs).toBe(30 * DAY);
  });

    it("2026-02 is a 28-day bucket and 2026-12 rolls the year", () => {
    const feb = settlementMonthBounds("2026-02");
    expect(feb.endMs - feb.startMs).toBe(28 * DAY);
    const dec = settlementMonthBounds("2026-12");
    const jan = settlementMonthBounds("2027-01");
    expect(dec.endMs).toBe(jan.startMs);
  });

  it("rejects malformed month keys", () => {
    expect(() => settlementMonthBounds("2026-13")).toThrow(/month key/i);
    expect(() => settlementMonthBounds("202611")).toThrow(/month key/i);
    expect(() => settlementMonthBounds("")).toThrow(/month key/i);
  });

  it("previous month of January is December of the year before", () => {
    expect(previousSettlementMonthKey("2026-01")).toBe("2025-12");
    expect(previousSettlementMonthKey("2026-11")).toBe("2026-10");
    expect(previousSettlementMonthKey("bad")).toBe("");
  });
});

describe("legacy flat monthly fee resolution (retired model)", () => {
  it("defaults to the ONE live monthly-fee default, so the two can never drift", () => {
    const resolved = resolveSettlementFeePaise({});
    expect(resolved.feePaise).toBe(DEFAULT_SETTLEMENT_FEE_RUPEES * 100);
    expect(resolved.source).toBe("default");
    // W2-R5-F5: settlementMath used to carry a conflicting ₹2,000 default while
    // the live pricing constant is ₹2,500. The retired helper now mirrors it.
    expect(DEFAULT_SETTLEMENT_FEE_RUPEES).toBe(DEFAULT_MONTHLY_FEE_RUPEES);
  });

  it("a branch's own settlementFee wins, then monthlyFee, then the default", () => {
    expect(resolveSettlementFeePaise({ settlementFee: 1500 })).toMatchObject({
      feePaise: 150000,
      source: "settlementFee",
    });
    expect(resolveSettlementFeePaise({ monthlyFee: 2500 })).toMatchObject({
      feePaise: 250000,
      source: "monthlyFee",
    });
    expect(resolveSettlementFeePaise({ settlementFee: 1200, monthlyFee: 2500 })).toMatchObject({
      feePaise: 120000,
      source: "settlementFee",
    });
  });

  it("₹0 is a real configured value: no fee, not a fallback", () => {
    const resolved = resolveSettlementFeePaise({ settlementFee: 0 });
    expect(resolved.feePaise).toBe(0);
    expect(resolved.source).toBe("settlementFee");
    expect(resolved.invalid).toBe(false);
  });

  it("a negative or non-finite fee is refused loudly, not silently charged", () => {
    const negative = resolveSettlementFeePaise({ settlementFee: -50 });
    expect(negative.feePaise).toBe(DEFAULT_SETTLEMENT_FEE_RUPEES * 100);
    expect(negative.invalid).toBe(true);
    const nan = resolveSettlementFeePaise({ settlementFee: "not-a-number" as never });
    expect(nan.invalid).toBe(true);
  });
});

describe("which months a branch is charged for", () => {
  const month = settlementMonthBounds("2026-11");

  it("charges the full fee once for a branch with sales in the month", () => {
    expect(
      isBranchFeeApplicable({ active: true, createdAtMs: month.startMs - DAY }, true, month)
    ).toMatchObject({ applicable: true });
  });

  it("charges a branch that opened mid-month even with no sales yet", () => {
    expect(
      isBranchFeeApplicable(
        { active: true, createdAtMs: month.startMs + 10 * DAY },
        false,
        month
      )
    ).toMatchObject({ applicable: true });
  });

  it("never charges a branch that opened after the month ended", () => {
    expect(
      isBranchFeeApplicable({ active: true, createdAtMs: month.endMs + DAY }, false, month)
    ).toMatchObject({ applicable: false, reason: "branch-opened-after-month" });
  });

  it("never charges a branch switched off for the whole month", () => {
    expect(
      isBranchFeeApplicable({ active: false, createdAtMs: month.startMs - DAY }, false, month)
    ).toMatchObject({ applicable: false, reason: "branch-inactive" });
    expect(
      isBranchFeeApplicable({ status: "inactive", createdAtMs: month.startMs - DAY }, false, month)
    ).toMatchObject({ applicable: false });
  });

    it("a branch switched off but that did trade in the month still pays", () => {
    expect(
      isBranchFeeApplicable({ active: false, createdAtMs: month.startMs - DAY }, true, month)
    ).toMatchObject({ applicable: true });
  });
});

describe("order aggregation", () => {
  const month = settlementMonthBounds("2026-11");
  const at = (d: number) => new Date(month.startMs + d * 1000).toISOString();

  const orders = [
    // Captured online, partially refunded: 1000 collected, 200 back.
    {
      branchId: "b1",
      createdAt: at(3600),
      settlementEffectiveAtMs: month.startMs + 3600 * 1000,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 100000 },
      refundedTotalPaise: 20000,
          settlementProcessedRefunds: { rf_test: 20000 },
      status: { code: "DELIVERED" },
    },
    // Captured online, no refund, still in the kitchen: money is collected.
    {
      branchId: "b1",
      createdAt: at(7200),
      settlementEffectiveAtMs: month.startMs + 7200 * 1000,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 50000 },
      status: { code: "PREPARING" },
    },
    // Unpaid online: never a sale.
    {
      branchId: "b1",
      createdAt: at(1000),
      settlementEffectiveAtMs: month.startMs + 1000 * 1000,
      status: { code: "PLACED" },
      pricing: { grandTotal: 300 },
    },
    // Counter cash order, completed: the branch holds it.
    {
      branchId: "b1",
      createdAt: at(2000),
      settlementEffectiveAtMs: month.startMs + 2000 * 1000,
      customerId: "cust_walkin",
      paymentMethod: "cod",
      status: { code: "COMPLETED" },
      pricing: { grandTotal: 250 },
    },
    // Counter cash order still open: receivable, not yet in hand.
    {
      branchId: "b1",
      createdAt: at(9000),
      settlementEffectiveAtMs: month.startMs + 9000 * 1000,
      customerId: "cust_walkin",
      paymentMethod: "cod",
      status: { code: "PREPARING" },
      pricing: { grandTotal: 100 },
    },
    // Cash delivery completed.
    {
      branchId: "b1",
      createdAt: at(3000),
      settlementEffectiveAtMs: month.startMs + 3000 * 1000,
      paymentMethod: "cod",
      status: { code: "DELIVERED" },
      pricing: { grandTotal: 400 },
    },
    // Cancelled: excluded everywhere.
    {
      branchId: "b1",
      createdAt: at(4000),
      settlementEffectiveAtMs: month.startMs + 4000 * 1000,
      paymentMethod: "cod",
      status: { code: "CANCELLED" },
      pricing: { grandTotal: 700 },
    },
    // Another branch and another month: never counted.
    {
      branchId: "b2",
      createdAt: at(5000),
      settlementEffectiveAtMs: month.startMs + 5000 * 1000,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 90000 },
      status: { code: "DELIVERED" },
    },
    {
      branchId: "b1",
      createdAt: new Date(month.endMs + DAY).toISOString(),
      settlementEffectiveAtMs: month.endMs + DAY,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 70000 },
      status: { code: "DELIVERED" },
    },
  ];

  const summary = summarizeSettlementOrders(orders, { branchId: "b1", ...month });

  it("nets online captures against online refunds only", () => {
    expect(summary.onlineCollectedPaise).toBe(150000);
    expect(summary.onlineRefundedPaise).toBe(20000);
    expect(summary.onlineNetPaise).toBe(130000);
    expect(summary.onlineOrders).toBe(2);
  });

  it("counts only completed cash as money the branch holds", () => {
    expect(summary.cashCollectedPaise).toBe(65000);
    expect(summary.cashOrders).toBe(2);
    expect(summary.cashPendingOrders).toBe(1);
  });

  it("ignores unpaid, cancelled, other-branch and out-of-month docs", () => {
    expect(summary.excludedOrders).toBe(2); // unpaid + cancelled
    expect(summary.outOfScopeOrders).toBe(2); // other branch + next month
    expect(summary.onlineCollectedPaise).not.toBe(240000);
  });

  it("falls back to the priced capture when the gateway amount is absent", () => {
    const priced = summarizeSettlementOrders(
      [
        {
          branchId: "b1",
          createdAt: at(100),
      settlementEffectiveAtMs: month.startMs + 100 * 1000,
          paymentChannel: "razorpay",
          pricing: { split: { totalAmountPaise: 42000 }, grandTotal: 420 },
          status: { code: "DELIVERED" },
        },
      ],
      { branchId: "b1", ...month }
    );
    expect(priced.onlineCollectedPaise).toBe(42000);
  });

  it("uses the cumulative refund total for legacy orders without the processed map", () => {
    const legacy = summarizeSettlementOrders(
      [
        {
          branchId: "b1",
          createdAt: at(100),
          settlementEffectiveAtMs: month.startMs + 100 * 1000,
          paymentChannel: "razorpay",
          payment: { capturedAmountPaise: 50000 },
          refundedTotalPaise: 12500,
          refundStatus: "partially_refunded",
          status: { code: "DELIVERED" },
        },
      ],
      { branchId: "b1", ...month }
    );
    expect(legacy.onlineRefundedPaise).toBe(12500);
    expect(legacy.onlineNetPaise).toBe(37500);
  });

  it("never lets a refund exceed the capture (no negative online money)", () => {
    const overRefunded = summarizeSettlementOrders(
      [
        {
          branchId: "b1",
          createdAt: at(100),
      settlementEffectiveAtMs: month.startMs + 100 * 1000,
          paymentChannel: "razorpay",
          payment: { capturedAmountPaise: 42000 },
          refundedTotalPaise: 60000,
          settlementProcessedRefunds: { rf_test: 60000 },
          status: { code: "DELIVERED" },
        },
      ],
      { branchId: "b1", ...month }
    );
    expect(overRefunded.onlineRefundedPaise).toBe(42000);
    expect(overRefunded.onlineNetPaise).toBe(0);
  });
});

describe("statement arithmetic", () => {
  const month = settlementMonthBounds("2026-11");
  const summary = {
    onlineCollectedPaise: 1300000,
    onlineRefundedPaise: 20000,
    onlineNetPaise: 1280000,
    courierFeeCollectedPaise: 35000,
    cashCourierFeePaise: 0,
    brandCommissionPaise: 60000,
    brandCommissionGstPaise: 10800,
    brandCommissionTotalPaise: 70800,
    // 5,000.00 of completed cash food: pre-GST base 4,761.90, the same 5% + GST.
    cashCommissionBasePaise: 476190,
    cashCommissionPaise: 23810,
    cashCommissionGstPaise: 4286,
    cashCommissionTotalPaise: 28096,
    gatewayFeePaise: 30208,
    deliverySubsidyPaise: 0,
    onlineOrders: 40,
    cashCollectedPaise: 500000,
    cashOrders: 12,
    cashPendingOrders: 1,
    excludedOrders: 3,
    outOfScopeOrders: 0,
    ordersScanned: 56,
    truncated: false,
  };

  it("subtracts the commission and courier fee once from online money only, keeping cash informational", () => {
    const statement = buildSettlementStatement({
      branchId: "b1",
      branchName: "Surat - VR Mall",
      monthKey: "2026-11",
      month,
      version: 1,
      summary,
      fee: { feePaise: 200000, source: "default", invalid: false },
      feeApplicable: { applicable: true, reason: "branch-active" },
      generatedAtMs: month.endMs + 60_000,
      generatedBy: "scheduler",
      source: "scheduler",
      monthClosed: true,
      now: month.endMs + 60_000,
    });

    // 12,800 - 350 courier - 302.08 gateway - 708 online commission+GST
    // - 280.96 cash commission.
    expect(statement.netPayablePaise).toBe(1115896);
    expect(statement.branchOwes).toBe(false);
    expect(statement.platformFeePaise).toBe(70800);
    expect(statement.gatewayFeePaise).toBe(30208);
    expect(statement.cashCommissionTotalPaise).toBe(28096);
    expect(statement.courierFeePaise).toBe(35000);
    expect(statement.brandCommissionPaise).toBe(60000);
    expect(statement.brandCommissionGstPaise).toBe(10800);
    expect(statement.platformFeeSource).toBe("commission");
    expect(statement.cashCollectedPaise).toBe(500000);
    // Cash FOOD money is NOT part of the payable: 12,800 - 350 - 302.08 - 708
    // - 280.96, never plus the 5,000 the branch already holds. The cash
    // COMMISSION is its own line and nothing is counted twice.
    expect(statement.netPayablePaise).not.toBe(1580000);
    expect(statement.netPayablePaise).toBe(
      statement.onlineNetPaise -
        statement.courierFeePaise -
        statement.gatewayFeePaise -
        statement.platformFeePaise -
        statement.cashCommissionTotalPaise
    );
    expect(statement.feeNote).toContain("GST");
    expect(statement.feeNote).toContain("commission");
    expect(statement.assumptionsVersion).toBe(SETTLEMENT_ASSUMPTIONS_VERSION);
    expect(statement.paidStatus).toBe("unpaid");
    expect(statement.payments).toEqual([]);
    expect(statement.currency).toBe("INR");
    expect(statement.immutable).toBe(true);
  });

  it("can be negative - the branch then owes the brand", () => {
    const statement = buildSettlementStatement({
      branchId: "b2",
      branchName: "New outlet",
      monthKey: "2026-11",
      month,
      version: 1,
      summary: {
        ...summary,
        onlineCollectedPaise: 10000,
        onlineRefundedPaise: 0,
        onlineNetPaise: 10000,
        courierFeeCollectedPaise: 0,
        cashCourierFeePaise: 0,
        brandCommissionPaise: 15000,
        brandCommissionGstPaise: 2700,
        brandCommissionTotalPaise: 17700,
        cashCommissionBasePaise: 0,
        cashCommissionPaise: 0,
        cashCommissionGstPaise: 0,
        cashCommissionTotalPaise: 0,
        gatewayFeePaise: 236,
        onlineOrders: 1,
        cashOrders: 0,
        cashCollectedPaise: 0,
      },
      fee: { feePaise: 200000, source: "default", invalid: false },
      feeApplicable: { applicable: true, reason: "branch-active" },
      generatedAtMs: month.endMs + 60_000,
      generatedBy: "owner_uid",
      source: "on_demand",
      monthClosed: true,
      now: month.endMs + 60_000,
    });
    // 100.00 online - 177.00 commission - 2.36 gateway fee.
    expect(statement.netPayablePaise).toBe(-7936);
    expect(statement.branchOwes).toBe(true);
  });

  it("charges no commission, gateway fee or cash commission on a month with no sales", () => {
    const statement = buildSettlementStatement({
      branchId: "b3",
      branchName: "Closed outlet",
      monthKey: "2026-11",
      month,
      version: 1,
      summary: {
        ...summary,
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
        onlineOrders: 0,
        cashCollectedPaise: 0,
        cashOrders: 0,
      },
      fee: { feePaise: 200000, source: "default", invalid: false },
      feeApplicable: { applicable: false, reason: "branch-inactive" },
      generatedAtMs: month.endMs + 60_000,
      generatedBy: "scheduler",
      source: "scheduler",
      monthClosed: true,
      now: month.endMs + 60_000,
    });
    expect(statement.platformFeePaise).toBe(0);
    expect(statement.netPayablePaise).toBe(0);
    expect(statement.platformFeeSource).toBe("commission");
  });

  it("reports no retired flat fee at all — there is nothing to charge (W2-R5-F5)", () => {
    // A caller still passing the retired fee inputs must not make the statement
    // report a fee it never charges.
    const statement = buildSettlementStatement({
      branchId: "b5",
      branchName: "Late outlet",
      monthKey: "2026-11",
      month,
      version: 1,
      summary,
      fee: { feePaise: 200000, source: "settlementFee", invalid: true },
      feeApplicable: { applicable: true, reason: "branch-active" },
      generatedAtMs: month.endMs + 60_000,
      generatedBy: "scheduler",
      source: "scheduler",
      monthClosed: true,
      now: month.endMs + 60_000,
    });
    expect(statement).not.toHaveProperty("feeApplicable");
    expect(statement).not.toHaveProperty("feeApplicableReason");
    expect(statement).not.toHaveProperty("platformFeeInvalid");
    expect(statement).not.toHaveProperty("platformFeeInputPaise");
    // `platformFeePaise` remains the LEGACY NAME for the online commission line.
    expect(statement.platformFeeSource).toBe("commission");
    expect(statement.platformFeePaise).toBe(statement.brandCommissionPaise + statement.brandCommissionGstPaise);
  });

  it("records a truncated scan instead of pretending the totals are complete", () => {
    const statement = buildSettlementStatement({
      branchId: "b4",
      branchName: "Busy outlet",
      monthKey: "2026-11",
      month,
      version: 3,
      summary: { ...summary, truncated: true },
      fee: { feePaise: 200000, source: "default", invalid: false },
      feeApplicable: { applicable: true, reason: "branch-active" },
      generatedAtMs: month.endMs + 60_000,
      generatedBy: "scheduler",
      source: "scheduler",
      monthClosed: true,
      now: month.endMs + 60_000,
    });
    expect(statement.ordersTruncated).toBe(true);
    expect(statement.version).toBe(3);
    expect(statement.notes.join(" ")).toMatch(/truncat/i);
  });
});

describe("statement CSV", () => {
  const month = settlementMonthBounds("2026-11");

  const statement = buildSettlementStatement({
    branchId: "b1",
    branchName: "Surat - VR Mall",
    monthKey: "2026-11",
    month,
    version: 1,
    summary: {
      onlineCollectedPaise: 1300000,
      onlineRefundedPaise: 20000,
      onlineNetPaise: 1280000,
      courierFeeCollectedPaise: 35000,
      cashCourierFeePaise: 4500,
      brandCommissionPaise: 60000,
      brandCommissionGstPaise: 10800,
      brandCommissionTotalPaise: 70800,
      cashCommissionBasePaise: 476190,
      cashCommissionPaise: 23810,
      cashCommissionGstPaise: 4286,
      cashCommissionTotalPaise: 28096,
      gatewayFeePaise: 30208,
      deliverySubsidyPaise: 0,
      onlineOrders: 40,
      cashCollectedPaise: 500000,
      cashOrders: 12,
      cashPendingOrders: 0,
      branchUpiCollectedPaise: 0,
      branchUpiOrders: 0,
      excludedOrders: 3,
      outOfScopeOrders: 0,
      ordersScanned: 56,
      truncated: false,
      captureUnresolved: 0,
      unresolvedTruncated: false,
    },
    fee: { feePaise: 0, source: "commission", invalid: false },
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: month.endMs + 60_000,
    generatedBy: "scheduler",
    source: "scheduler",
    monthClosed: true,
    now: month.endMs + 60_000,
  });

  it("puts the cash courier column next to the online courier fee and deducts it", () => {
    const feeColumn = SETTLEMENT_CSV_HEADERS.indexOf("Courier Fee Retained (INR)");
    expect(feeColumn).toBeGreaterThanOrEqual(0);
    expect(SETTLEMENT_CSV_HEADERS[feeColumn + 1]).toBe("Cash Courier Recovered (INR)");

    // 12,800 - 350 - 45 - 302.08 gateway - 708 online commission - 280.96 cash.
    expect(statement.netPayablePaise).toBe(1111396);
    expect(statement.cashCourierFeePaise).toBe(4500);

    // Same whole-rupee/paise format as the online courier column.
    const row = settlementCsvRow(statement).split(",");
    expect(row[feeColumn]).toBe('"350.00"');
    expect(row[feeColumn + 1]).toBe('"45.00"');

    const lines = settlementCsv([statement]).split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"Cash Courier Recovered (INR)"');
    expect(lines[1]).toBe(settlementCsvRow(statement));
  });

  it("carries the gateway fee and both commission blocks, header-aligned with the row", () => {
    const row = settlementCsvRow(statement).split(",");
    // The 2026-12-06 decision: the online commission is named as ONLINE, the
    // cash commission has its own block, and the gateway fee sits between the
    // cash courier recovery and the online commission.
    expect(SETTLEMENT_CSV_HEADERS.indexOf("Online Commission 5% (INR)")).toBe(
      SETTLEMENT_CSV_HEADERS.indexOf("Cash Courier Recovered (INR)") + 2
    );
    expect(SETTLEMENT_CSV_HEADERS.slice(
      SETTLEMENT_CSV_HEADERS.indexOf("Gateway Fee 2.36% (INR)"),
      SETTLEMENT_CSV_HEADERS.indexOf("Delivery Subsidy - brand cost (INR)")
    )).toEqual([
      "Gateway Fee 2.36% (INR)",
      "Online Commission 5% (INR)",
      "Online Commission GST 18% (INR)",
      "Cash Commission Base (INR)",
      "Cash Commission 5% (INR)",
      "Cash Commission GST 18% (INR)",
      "Cash Commission Total (INR)",
      "Online Commission + GST (INR)",
    ]);
    // Header and row must stay the same width, in the same order.
    expect(row).toHaveLength(SETTLEMENT_CSV_HEADERS.length);

    const at = (header: string) => row[SETTLEMENT_CSV_HEADERS.indexOf(header as any)];
    expect(at("Gateway Fee 2.36% (INR)")).toBe('"302.08"');
    expect(at("Online Commission 5% (INR)")).toBe('"600.00"');
    expect(at("Online Commission GST 18% (INR)")).toBe('"108.00"');
    expect(at("Cash Commission Base (INR)")).toBe('"4761.90"');
    expect(at("Cash Commission 5% (INR)")).toBe('"238.10"');
    expect(at("Cash Commission GST 18% (INR)")).toBe('"42.86"');
    expect(at("Cash Commission Total (INR)")).toBe('"280.96"');
    // The legacy platform-fee column stays the ONLINE commission + GST.
    expect(at("Online Commission + GST (INR)")).toBe('"708.00"');
  });

  it("reads the gateway fee and cash commission columns of an older statement as 0.00", () => {
    // `asStatement` is a cast, so a legacy Firestore document reaches the CSV
    // with the fields missing. Such a statement deducted nothing for those
    // lines, so 0.00 is the true figure — what must never appear is NaN.
    const legacy = {
      ...statement,
      cashCourierFeePaise: undefined,
      gatewayFeePaise: undefined,
      cashCommissionBasePaise: undefined,
      cashCommissionPaise: undefined,
      cashCommissionGstPaise: undefined,
      cashCommissionTotalPaise: undefined,
    } as typeof statement;
    const row = settlementCsvRow(legacy).split(",");
    expect(row).toHaveLength(SETTLEMENT_CSV_HEADERS.length);
    for (const header of [
      "Cash Courier Recovered (INR)",
      "Gateway Fee 2.36% (INR)",
      "Cash Commission Base (INR)",
      "Cash Commission 5% (INR)",
      "Cash Commission GST 18% (INR)",
      "Cash Commission Total (INR)",
    ]) {
      expect(row[SETTLEMENT_CSV_HEADERS.indexOf(header as any)]).toBe('"0.00"');
    }
    expect(settlementCsvRow(legacy)).not.toContain("NaN");
  });

  it("marks an INCOMPLETE statement's money as a floor in the CSV", () => {
    // A blocked statement's stored net is a floor. Without these columns a
    // spreadsheet reader treated it as final money.
    const blocked = {
      ...statement,
      complete: false,
      current: false,
      ordersTruncated: true,
      unresolvedCaptures: 3,
    } as typeof statement;
    const row = settlementCsvRow(blocked).split(",");
    expect(row).toHaveLength(SETTLEMENT_CSV_HEADERS.length);
    const at = (header: string) => row[SETTLEMENT_CSV_HEADERS.indexOf(header as any)];
    expect(at("Complete")).toBe('"no"');
    expect(at("Current")).toBe('"no"');
    expect(at("Orders Scan Truncated")).toBe('"yes"');
    expect(at("Unresolved Captures")).toBe('"3"');
    expect(at("Ledger Schema")).toBe(`"${statement.ledgerSchema}"`);
  });

  it("marks 'Branch Owes Brand' from the signed outstanding, including an overpayment collect-back", () => {
    // A regenerated statement can have a negative outstanding even when the
    // month's net payable is positive: prior payments exceeded the revised net.
    // That overpayment is still money the branch owes back (markSettlementPaid
    // requires the collect-back to match this sign). `branchOwes` is only the
    // narrower "the month's net itself is negative" flag.
    const collectBack = {
      ...statement,
      priorSettledNetPaise: 2_000_000,
      outstandingPaise: statement.netPayablePaise - 2_000_000,
    };
    expect(collectBack.netPayablePaise).toBeGreaterThanOrEqual(0);
    expect(collectBack.outstandingPaise).toBeLessThan(0);
    expect(collectBack.branchOwes).toBe(false);
    const column = SETTLEMENT_CSV_HEADERS.indexOf("Branch Owes Brand");
    expect(column).toBeGreaterThanOrEqual(0);
    expect(settlementCsvRow(collectBack).split(",")[column]).toBe('"yes"');

    const negativeMonth = {
      ...statement,
      netPayablePaise: -1_000,
      outstandingPaise: -1_000,
      branchOwes: true,
    };
    expect(settlementCsvRow(negativeMonth).split(",")[column]).toBe('"yes"');
  });
});

describe("review sweep: cash status boundary and CSV formula escaping", () => {
  const month = settlementMonthBounds("2026-11");
  const cashOrder = (code: string) => ({
    branchId: "b1",
    createdAt: new Date(month.startMs + 60_000).toISOString(),
    settlementEffectiveAtMs: month.startMs + 60_000,
    paymentMethod: "cod",
    status: { code, label: code, kind: "in_progress", terminal: false },
    pricing: { grandTotal: 250 },
  });
  const summaryFor = (code: string) =>
    summarizeSettlementOrders([cashOrder(code)], { branchId: "b1", ...month });

  it("READY_TO_SERVE is non-terminal: zero cash and zero commission", () => {
    const summary = summaryFor("READY_TO_SERVE");
    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.cashOrders).toBe(0);
    expect(summary.cashCommissionBasePaise).toBe(0);
    expect(summary.cashCommissionPaise).toBe(0);
    expect(summary.cashCommissionTotalPaise).toBe(0);
    expect(summary.cashPendingOrders).toBe(1);
  });

  it("a completed handover still counts as cash in hand", () => {
    const summary = summaryFor("HANDED_OVER");
    expect(summary.cashCollectedPaise).toBe(25000);
    expect(summary.cashOrders).toBe(1);
    expect(summary.cashCommissionPaise).toBeGreaterThan(0);
    expect(summary.cashCommissionTotalPaise).toBeGreaterThan(0);
  });

  const csvCellFor = (branchName: string) => {
    const statement = {
      id: "stmt_1",
      branchName,
      branchId: "b1",
      monthKey: "2026-11",
      version: 1,
      generatedAtMs: month.endMs + 60_000,
      notes: [],
      paidStatus: "unpaid",
      outstandingPaise: 0,
      netPayablePaise: 0,
      netAdjustmentPaise: 0,
    } as any;
    return settlementCsvRow(statement).split(",")[1];
  };

  it.each([
    ["-1+cmd|calc", '"\'-1+cmd|calc"'],
    ["-1.2.3", '"\'-1.2.3"'],
    ["=", '"\'="'],
    ["@SUM(A1)", '"\'@SUM(A1)"'],
    ["+1+cmd", '"\'+1+cmd"'],
    ["\t=cmd", '"\'\t=cmd"'],
    ["\r=cmd", '"\'\r=cmd"'],
    ["\n=SUM(A1:A9)", '"\'\n=SUM(A1:A9)"'],
    ["\f=cmd", '"\'\f=cmd"'],
    ["\v=cmd", '"\'\v=cmd"'],
  ])("prefixes the injection payload %j", (value, expected) => {
    expect(csvCellFor(value)).toBe(expected);
  });

  it.each(["-1", "-1.00", "12", "-5000", "-0.5"])(
    "leaves the pure signed number %s unprefixed",
    (value) => {
      expect(csvCellFor(value)).toBe(`"${value}"`);
    }
  );
});
