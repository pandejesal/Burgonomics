import { describe, it, expect } from "vitest";

/**
 * Sibling PENDING reservations live in `refundLedger` and inflate
 * `refundedTotalPaise` without entering `settlementProcessedRefunds`. Even when
 * another writer stamps a settled-looking status (`partially_refunded`), only
 * proven processed money may reduce statement net, commission and gateway fee.
 */
import {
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
      split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
    },
    ...extra,
  };
}

function summarize(extra: Record<string, any>) {
  return summarizeSettlementOrders([online("ord_refund_mix", extra)], scope);
}

describe("refundedPaiseOf excludes pending refundLedger reservations even when status is partially_refunded", () => {
  it("repro: R1 ₹200 pending (in ledger + scalar, not map) + R2 ₹100 processed returns ₹100, not ₹300", () => {
    const summary = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 30_000,
      refundLedger: { R1: 20_000, R2: 10_000 },
      settlementProcessedRefunds: { R2: 10_000 },
      refundId: "R1",
      refundAmount: 200,
    });

    expect(summary.onlineCollectedPaise).toBe(50_000);
    expect(summary.onlineRefundedPaise).toBe(10_000);
    expect(summary.onlineNetPaise).toBe(40_000);
    expect(summary.gatewayFeePaise).toBe(Math.round(40_000 * 0.0236)); // 944, not 472

    // Statement net, commission base, courier share and fee must match an order
    // that only ever had R2 ₹100 processed.
    const clean = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 10_000,
      refundLedger: { R2: 10_000 },
      settlementProcessedRefunds: { R2: 10_000 },
      refundId: "R2",
      refundAmount: 100,
    });
    expect(summary.brandCommissionPaise).toBe(clean.brandCommissionPaise);
    expect(summary.brandCommissionGstPaise).toBe(clean.brandCommissionGstPaise);
    expect(summary.brandCommissionTotalPaise).toBe(clean.brandCommissionTotalPaise);
    expect(summary.brandCommissionTotalPaise).toBeGreaterThan(0);
    expect(summary.courierFeeCollectedPaise).toBe(clean.courierFeeCollectedPaise);
    expect(summary.gatewayFeePaise).toBe(clean.gatewayFeePaise);

    // Also clean when top-level receipt still names R2 while R1 stays pending.
    const receiptOnR2 = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 30_000,
      refundLedger: { R1: 20_000, R2: 10_000 },
      settlementProcessedRefunds: { R2: 10_000 },
      refundId: "R2",
      refundAmount: 100,
    });
    expect(receiptOnR2.onlineRefundedPaise).toBe(10_000);
  });

  it("returns ₹300 once R1 later processes into settlementProcessedRefunds", () => {
    const summary = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 30_000,
      refundLedger: { R1: 20_000, R2: 10_000 },
      settlementProcessedRefunds: { R1: 20_000, R2: 10_000 },
      refundId: "R1",
      refundAmount: 300,
    });
    expect(summary.onlineRefundedPaise).toBe(30_000);
    expect(summary.onlineNetPaise).toBe(20_000);
  });

  it("returns ₹100 when R1 fails and refundFailureRelease removes its ledger reservation + scalar share", () => {
    const summary = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 10_000,
      refundLedger: { R2: 10_000 },
      settlementProcessedRefunds: { R2: 10_000 },
      // refundFailureRelease deletes top-level refundId/refundAmount for R1.
    });
    expect(summary.onlineRefundedPaise).toBe(10_000);

    // If the reservation never entered the map and was the ONLY refund, a failed
    // release (even with a stale settled status word) deducts nothing.
    const onlyPendingFailed = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 0,
      refundLedger: {},
      settlementProcessedRefunds: {},
    });
    expect(onlyPendingFailed.onlineRefundedPaise).toBe(0);
  });

  it("returns ₹0 for an empty processed map with a pending reservation in refundLedger despite partially_refunded", () => {
    const summary = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 20_000,
      refundLedger: { R1: 20_000 },
      settlementProcessedRefunds: {},
      refundId: "R1",
      refundAmount: 200,
    });
    expect(summary.onlineRefundedPaise).toBe(0);
    expect(summary.onlineNetPaise).toBe(50_000);
  });

  it("legacy doc without refundLedger keeps counting proven scalar excess and unrepresented legacy receipt", () => {
    const scalarExcess = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 20_000,
      settlementProcessedRefunds: { rf_new: 5_000 },
    });
    expect(scalarExcess.onlineRefundedPaise).toBe(20_000);

    const legacyReceipt = summarize({
      refundStatus: "partially_refunded",
      refundedTotalPaise: 5_000,
      settlementProcessedRefunds: { rf_new: 5_000 },
      refundId: "rf_old",
      refundAmount: 150,
    });
    expect(legacyReceipt.onlineRefundedPaise).toBe(20_000);
  });

  it("refundStatus refund_pending returns only proven processed map money, never reservations", () => {
    const withMap = summarize({
      refundStatus: "refund_pending",
      refundedTotalPaise: 30_000,
      refundLedger: { R1: 20_000, R2: 10_000 },
      settlementProcessedRefunds: { R2: 10_000 },
      refundId: "R1",
      refundAmount: 200,
    });
    expect(withMap.onlineRefundedPaise).toBe(10_000);

    const noMap = summarize({
      refundStatus: "refund_pending",
      refundedTotalPaise: 20_000,
      refundLedger: { R1: 20_000 },
      refundId: "R1",
      refundAmount: 200,
    });
    expect(noMap.onlineRefundedPaise).toBe(0);
  });

  it("leaves non-gateway COD cash hand-backs (refundLedger + scalar, no processed map) untouched", () => {
    const summary = summarizeSettlementOrders(
      [
        {
          id: "ord_cash_handback",
          branchId: "br_a",
          settlementEffectiveAtMs: NOV.startMs + 1_000,
          paymentChannel: "cod",
          paymentMethod: "cod",
          status: { code: "DELIVERED" },
          payment: { method: "cod", cashCollectedPaise: 50_000 },
          cashCollectedPaise: 50_000,
          pricing: { grandTotal: 500, foodSubtotal: 450, deliveryFee: 50 },
          refundedTotalPaise: 15_000,
          refundLedger: { cash_return_1: 15_000 },
        },
      ],
      scope
    );
    expect(summary.cashCollectedPaise).toBe(50_000);
    expect(summary.cashCommissionBasePaise).toBeLessThan(45_000 / 1.05);
  });
});
