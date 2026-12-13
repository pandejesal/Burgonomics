import { describe, it, expect } from "vitest";

/**
 * Regression: (1) a PENDING gateway refund reserves `refundedTotalPaise` but
 * returns no money — settlement must deduct only the processed map while the
 * order is stamped `refund_pending`/`pending`, even when an earlier processed
 * refund exists; (2) month keys for years below 1000 must stay four digits
 * and `Date.UTC`'s 0-99 -> 1900s mapping must not move the bucket.
 */
import {
  previousSettlementMonthKey,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };

function online(id: string, extra: Record<string, any> = {}) {
  return {
    id,
    branchId: "br_a",
    settlementEffectiveAtMs: NOV.startMs + 1_000,
    paymentChannel: "razorpay",
    status: { code: "DELIVERED" },
    payment: { capturedAmountPaise: 50_000 },
    pricing: {
      foodSubtotal: 400,
      discount: 0,
      loyaltyDiscount: 0,
      packagingFee: 15,
      deliveryFee: 35,
      grandTotal: 450,
    },
    ...extra,
  };
}

describe("pending refund reservation is not deducted as returned money", () => {
  it("counts only the processed map when a later refund is pending (scalar inflated)", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_pending_after_processed", {
          refundStatus: "refund_pending",
          payment: { capturedAmountPaise: 50_000, refundStatus: "pending" },
          settlementProcessedRefunds: { rf_old: 10_000 },
          // 10,000 processed + 15,000 pending reservation.
          refundedTotalPaise: 25_000,
          refundId: "rf_pending",
          refundAmount: 150,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(10_000);
    expect(summary.onlineNetPaise).toBe(40_000);
  });

  it("counts nothing on a legacy no-map order whose only refund is pending", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_pending_no_map", {
          refundStatus: "refund_pending",
          refundedTotalPaise: 15_000,
          refundId: "rf_pending",
          refundAmount: 150,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(0);
    expect(summary.onlineNetPaise).toBe(50_000);
  });

  it("still trusts the scalar excess once the status proves the refund returned", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_proven_scalar_excess", {
          refundStatus: "partially_refunded",
          settlementProcessedRefunds: { rf_new: 5_000 },
          refundedTotalPaise: 20_000,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(20_000);
    expect(summary.onlineNetPaise).toBe(30_000);
  });
});

describe("month bounds for years below 1000", () => {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const literalUtcMs = (year: number, monthIndex: number): number => {
    const date = new Date(0);
    date.setUTCFullYear(year, monthIndex, 1);
    date.setUTCHours(0, 0, 0, 0);
    return date.getTime();
  };

  it("pads the previous month's year to four digits", () => {
    expect(previousSettlementMonthKey("1000-01")).toBe("0999-12");
    expect(previousSettlementMonthKey("0100-01")).toBe("0099-12");
    expect(previousSettlementMonthKey("0000-01")).toBe("");
    expect(previousSettlementMonthKey("2026-01")).toBe("2025-12");
  });

  it("does not map years 0-99 onto the 1900s", () => {
    const jan99 = settlementMonthBounds("0099-01");
    expect(jan99.startMs).toBe(literalUtcMs(99, 0) - IST_OFFSET_MS);
    expect(jan99.endMs).toBe(literalUtcMs(99, 1) - IST_OFFSET_MS);
  });

  it("rolls December of year 99 into January of year 100", () => {
    const dec99 = settlementMonthBounds("0099-12");
    const jan100 = settlementMonthBounds("0100-01");
    expect(dec99.endMs).toBe(jan100.startMs);
    expect(dec99.endMs - dec99.startMs).toBe(31 * 24 * 60 * 60 * 1000);
  });
});
