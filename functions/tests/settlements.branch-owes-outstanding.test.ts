import { describe, expect, it } from "vitest";
import {
  SETTLEMENT_CSV_HEADERS,
  buildSettlementStatement,
  settlementCsvRow,
  settlementMonthBounds,
  type SettlementOrderSummary,
  type SettlementStatement,
} from "../src/modules/settlements/settlementMath";

const month = settlementMonthBounds("2026-11");
const owesColumn = SETTLEMENT_CSV_HEADERS.indexOf("Branch Owes Brand");

const baseSummary: SettlementOrderSummary = {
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
  onlineOrders: 1,
  cashCollectedPaise: 0,
  cashOrders: 0,
  cashPendingOrders: 0,
  branchUpiCollectedPaise: 0,
  branchUpiOrders: 0,
  excludedOrders: 0,
  outOfScopeOrders: 0,
  ordersScanned: 1,
  truncated: false,
  captureUnresolved: 0,
  unresolvedTruncated: false,
};

function build(priorSettledNetPaise: number, overrides: Partial<SettlementOrderSummary> = {}): SettlementStatement {
  return buildSettlementStatement({
    branchId: "b1",
    branchName: "Surat",
    monthKey: "2026-11",
    month,
    version: 1,
    summary: { ...baseSummary, ...overrides },
    fee: { feePaise: 0, source: "default", invalid: false },
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: month.endMs + 60_000,
    generatedBy: "test",
    source: "scheduler",
    monthClosed: true,
    now: month.endMs + 60_000,
    priorSettledNetPaise,
  });
}

function csvOwes(statement: SettlementStatement): string {
  return settlementCsvRow(statement).split(",")[owesColumn] ?? "";
}

describe("branchOwes uses outstandingPaise (net minus prior payments)", () => {
  it("collect-back: positive net overpaid by prior payments owes in both places", () => {
    const statement = build(15_000, { onlineNetPaise: 10_000 });
    expect(statement.netPayablePaise).toBe(10_000);
    expect(statement.outstandingPaise).toBe(-5_000);
    expect(statement.branchOwes).toBe(true);
    expect(csvOwes(statement)).toBe('"yes"');
  });

  it("negative net already offset by a negative prior settlement does not owe", () => {
    const statement = build(-5_000, { gatewayFeePaise: 1_000 });
    expect(statement.netPayablePaise).toBe(-1_000);
    expect(statement.outstandingPaise).toBe(4_000);
    expect(statement.branchOwes).toBe(false);
    expect(csvOwes(statement)).toBe('"no"');
  });

  it("with no prior payments both agree with the net sign", () => {
    const owes = build(0, { gatewayFeePaise: 1_000 });
    expect(owes.branchOwes).toBe(true);
    expect(csvOwes(owes)).toBe('"yes"');
    const clear = build(0, { onlineNetPaise: 1_000 });
    expect(clear.branchOwes).toBe(false);
    expect(csvOwes(clear)).toBe('"no"');
  });
});
