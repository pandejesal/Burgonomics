import { describe, it, expect } from "vitest";

/**
 * Net cash held by a branch after COD drawer hand-backs (recordCodCashReturn).
 *
 * `cashCollectedPaise` stays GROSS (backwards-compatible sale total); the new
 * additive `cashRefundedTotalPaise` sums each completed cash order's hand-back
 * once, and `max(0, cashCollectedPaise - cashRefundedTotalPaise)` is what the
 * branch actually still holds. CSV reports gross, handed-back and net honestly.
 *
 * Pure module: no Firestore, no clock, no network.
 */

import {
  SETTLEMENT_CSV_HEADERS,
  buildSettlementStatement,
  settlementCsv,
  settlementCsvRow,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };

function codOrder(overrides: Record<string, any> = {}) {
  return {
    id: "ord_cod_1",
    branchId: "br_a",
    customerId: "cust_1",
    status: { code: "DELIVERED" },
    paymentChannel: "cash",
    paymentMethod: "cod",
    payment: { method: "cod", status: "completed" },
    cashCollectedPaise: 43_200,
    settlementEffectiveAtMs: NOV.startMs + 120_000,
    pricing: {
      foodSubtotal: 412.29,
      discount: 0,
      loyaltyDiscount: 0,
      packagingFee: 0,
      deliveryFee: 0,
      grandTotal: 432,
      split: { courierFeePaise: 0, deliverySubsidyPaise: 0 },
    },
    ...overrides,
  };
}

function statementFor(orders: readonly any[]) {
  const summary = summarizeSettlementOrders(orders, scope);
  const statement = buildSettlementStatement({
    branchId: "br_a",
    branchName: "Branch A",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary,
    generatedAtMs: NOV.endMs + 60_000,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 60_000,
  });
  return { summary, statement };
}

describe("settlement net cash held after COD hand-backs", () => {
  it("keeps cashCollectedPaise gross (Rs.432) and reports Rs.100 handed back and Rs.332 net held", () => {
    const { summary, statement } = statementFor([codOrder({ refundedTotalPaise: 10_000 })]);

    expect(summary.cashCollectedPaise).toBe(43_200);
    expect(summary.cashRefundedTotalPaise).toBe(10_000);
    expect(statement.cashCollectedPaise).toBe(43_200);
    expect(statement.cashRefundedTotalPaise).toBe(10_000);

    const netHeldPaise = Math.max(0, statement.cashCollectedPaise - (statement.cashRefundedTotalPaise ?? 0));
    expect(netHeldPaise).toBe(33_200);

    // CSV: honest gross label, explicit refund column, explicit net-held column.
    expect(SETTLEMENT_CSV_HEADERS).toContain("Cash Collected - gross (INR)");
    expect(SETTLEMENT_CSV_HEADERS).toContain("Cash Refunded / Handed Back (INR)");
    expect(SETTLEMENT_CSV_HEADERS).toContain("Cash Branch Holds - net (INR)");
    expect(SETTLEMENT_CSV_HEADERS).not.toContain("Cash Collected - branch holds (INR)");

    const csv = settlementCsv([statement]);
    const lines = csv.split("\r\n");
    expect(lines).toHaveLength(2);
    const row = settlementCsvRow(statement).split(",");
    expect(row.length).toBeGreaterThanOrEqual(SETTLEMENT_CSV_HEADERS.length - 1);
    const at = (header: string) => row[SETTLEMENT_CSV_HEADERS.indexOf(header)];
    expect(at("Cash Collected - gross (INR)")).toBe('"432.00"');
    expect(at("Cash Refunded / Handed Back (INR)")).toBe('"100.00"');
    expect(at("Cash Branch Holds - net (INR)")).toBe('"332.00"');
    expect(lines[1]).toBe(settlementCsvRow(statement));
  });

  it("an order with no hand-back keeps net equal to gross and cashRefundedTotalPaise = 0", () => {
    const { summary, statement } = statementFor([codOrder()]);

    expect(summary.cashCollectedPaise).toBe(43_200);
    expect(summary.cashRefundedTotalPaise).toBe(0);
    expect(statement.cashRefundedTotalPaise).toBe(0);

    const row = settlementCsvRow(statement).split(",");
    const at = (header: string) => row[SETTLEMENT_CSV_HEADERS.indexOf(header)];
    expect(at("Cash Collected - gross (INR)")).toBe('"432.00"');
    expect(at("Cash Refunded / Handed Back (INR)")).toBe('"0.00"');
    expect(at("Cash Branch Holds - net (INR)")).toBe('"432.00"');
  });

  it("sums per-order hand-backs once across multiple cash orders and clamps each at its collection", () => {
    const refundedA = codOrder({ id: "ord_a", cashCollectedPaise: 43_200, refundedTotalPaise: 10_000 });
    const unrefundedB = codOrder({ id: "ord_b", cashCollectedPaise: 20_000 });
    // Cumulative scalar already aggregates multiple hand-backs on one order;
    // settlement must read it once, never sum a refund map on top of it again.
    const refundedC = codOrder({ id: "ord_c", cashCollectedPaise: 15_000, refundedTotalPaise: 5_000 });
    // A hand-back exceeding collection is capped at what was collected.
    const overReturnedD = codOrder({ id: "ord_d", cashCollectedPaise: 10_000, refundedTotalPaise: 12_000 });

    const { summary, statement } = statementFor([refundedA, unrefundedB, refundedC, overReturnedD]);
    // Gross: 43,200 + 20,000 + 15,000 + 10,000 = 88,200
    expect(summary.cashCollectedPaise).toBe(88_200);
    // Refunded: 10,000 + 0 + 5,000 + 10,000 (clamped) = 25,000
    expect(summary.cashRefundedTotalPaise).toBe(25_000);
    expect(statement.cashCollectedPaise).toBe(88_200);
    expect(statement.cashRefundedTotalPaise).toBe(25_000);

    const row = settlementCsvRow(statement).split(",");
    const at = (header: string) => row[SETTLEMENT_CSV_HEADERS.indexOf(header)];
    expect(at("Cash Branch Holds - net (INR)")).toBe('"632.00"');
  });

  it("reads a legacy statement missing cashRefundedTotalPaise as 0 handed back and net = gross", () => {
    const { statement } = statementFor([codOrder({ refundedTotalPaise: 10_000 })]);
    const legacy = { ...statement, cashRefundedTotalPaise: undefined } as typeof statement;
    const row = settlementCsvRow(legacy).split(",");
    const at = (header: string) => row[SETTLEMENT_CSV_HEADERS.indexOf(header)];
    expect(at("Cash Refunded / Handed Back (INR)")).toBe('"0.00"');
    expect(at("Cash Branch Holds - net (INR)")).toBe('"432.00"');
    expect(settlementCsvRow(legacy)).not.toContain("NaN");
  });
});
