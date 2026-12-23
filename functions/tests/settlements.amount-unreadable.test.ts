import { describe, it, expect } from "vitest";

/**
 * Analytics/settlement audit (High): an ONLINE-lane row (capture evidence
 * present) whose amount could not be read at all was "excluded" and forgotten.
 * `excludedOrders` is not part of the statement's `complete` conjunction, so a
 * month could publish `complete: true` and be PAID while that gateway money was
 * in no total; the un-stamped probe mirrored the blind spot by returning false
 * for the same row.
 */
import {
  buildSettlementStatement,
  isUnstampedSettlementOrder,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };

/** Channel-marked (razorpay) but with NO capture amount and NO priced total. */
const unreadableOnlineRow = {
  id: "ord_unreadable",
  branchId: "br_a",
  createdAt: { toMillis: () => NOV.startMs + 1000 },
  settlementEffectiveAtMs: NOV.startMs + 1000,
  paymentChannel: "razorpay",
  status: { code: "DELIVERED" },
};

const readableOnlineRow = {
  ...unreadableOnlineRow,
  id: "ord_readable",
  payment: { capturedAmountPaise: 50000 },
};

function build(overrides: Record<string, any> = {}) {
  return buildSettlementStatement({
    branchId: "br_a",
    branchName: "A",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary: {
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
      cashOrders: 0,
      cashPendingOrders: 0,
      excludedOrders: 1,
      outOfScopeOrders: 0,
      ordersScanned: 1,
      truncated: false,
      captureUnresolved: 0,
      onlineAmountUnreadableOrders: 1,
      notes: [],
      paidStatus: "unpaid",
      paidAtMs: null,
      paymentReference: null,
      payments: [],
      ledgerSchema: 1,
      current: true,
      priorSettledNetPaise: 0,
      outstandingPaise: 0,
      complete: false,
      generatedAtMs: NOV.endMs + 1,
      generatedBy: "test",
      source: "on_demand",
      immutable: true,
      unresolvedTruncated: false,
    },
    fee: { feePaise: 0, source: "settlementFee", invalid: false },
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: NOV.endMs + 1,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 1,
    ...overrides,
  });
}

describe("online row with an unreadable amount", () => {
  it("is counted as unreadable, not silently dropped", () => {
    const summary = summarizeSettlementOrders([unreadableOnlineRow], scope);
    expect(summary.onlineOrders).toBe(0);
    expect(summary.onlineCollectedPaise).toBe(0);
    expect(summary.excludedOrders).toBe(1);
    expect(summary.onlineAmountUnreadableOrders).toBe(1);
  });

  it("still blocks the un-stamped completeness probe", () => {
    // The probe only judges rows with NO readable month stamp; the same
    // unreadable-amount shape must block instead of passing as "not money".
    const unstampedUnreadable = {
      ...unreadableOnlineRow,
      createdAt: undefined,
      settlementEffectiveAtMs: undefined,
    };
    const unstampedReadable = {
      ...readableOnlineRow,
      createdAt: undefined,
      settlementEffectiveAtMs: undefined,
    };
    expect(isUnstampedSettlementOrder(unstampedUnreadable)).toBe(true);
    expect(isUnstampedSettlementOrder(unstampedReadable)).toBe(true);
    // A stamped row is never the probe's business.
    expect(isUnstampedSettlementOrder(unreadableOnlineRow)).toBe(false);
  });

  it("blocks completeness and payment, with a note - never a silent exclusion", () => {
    const statement = build();
    expect(statement.complete).toBe(false);
    expect(statement.paidStatus).toBe("unpaid");
    expect(statement.onlineAmountUnreadableOrders).toBe(1);
    expect(statement.notes.join(" ")).toContain("no readable amount");
    expect(statement.notes.join(" ")).toContain("payment is blocked");
  });

  it("control: the same row with a readable capture amount trades normally", () => {
    const summary = summarizeSettlementOrders([readableOnlineRow], scope);
    expect(summary.onlineOrders).toBe(1);
    expect(summary.onlineCollectedPaise).toBe(50000);
    expect(summary.onlineAmountUnreadableOrders).toBe(0);
  });
});
