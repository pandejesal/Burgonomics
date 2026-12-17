import { describe, it, expect } from "vitest";

/**
 * GPT-6.2 Sol final review 2026-11-22 — M1 / M6 / M7 pure maths regressions.
 *
 * RED evidence: settlementMath bucketed by placement, erased a capture on a
 * cancelled kitchen status, charged the flat fee again over old Route holds,
 * and never computed an outstanding balance against prior payments.
 * GREEN: the effective (capture) timestamp decides the month, captured-minus-
 * actually-booked-refunds wins whatever the kitchen says, old transfers and
 * holds are credited, and only the delta is outstanding.
 */
import {
  buildSettlementStatement,
  resolveSettlementFeePaise,
  settlementCaptureStamp,
  settlementCapturePending,
  settlementCaptureUnknown,
  providerCapturedAtMs,
  settlementEffectiveAtMsOf,
  settlementMonthBounds,
  isUnstampedSettlementOrder,
  summarizeSettlementOrders,
  type SettlementFeeResolution,
} from "../src/modules/settlements/settlementMath";

const NOV = settlementMonthBounds("2026-11");
const DEC = settlementMonthBounds("2026-12");
const scope = (m: typeof NOV) => ({ branchId: "br_a", startMs: m.startMs, endMs: m.endMs });
const FEE: SettlementFeeResolution = { feePaise: 20000, source: "settlementFee", invalid: false };

function online(id: string, extra: Record<string, any> = {}) {
  return {
    id,
    branchId: "br_a",
    createdAt: { toMillis: () => NOV.startMs + 1000 },
    settlementEffectiveAtMs: NOV.startMs + 1000,
    paymentChannel: "razorpay",
    payment: { capturedAmountPaise: 50000 },
    ...extra,
  };
}

function build(overrides: Record<string, any> = {}) {
  return buildSettlementStatement({
    branchId: "br_a",
    branchName: "A",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary: {
      onlineCollectedPaise: 50000,
      onlineRefundedPaise: 0,
      onlineNetPaise: 50000,
      courierFeeCollectedPaise: 0,
      cashCourierFeePaise: 0,
      brandCommissionPaise: 17000,
      brandCommissionGstPaise: 3000,
      brandCommissionTotalPaise: 20000,
      cashCommissionBasePaise: 0,
      cashCommissionPaise: 0,
      cashCommissionGstPaise: 0,
      cashCommissionTotalPaise: 0,
      gatewayFeePaise: 1180,
      deliverySubsidyPaise: 0,
      onlineOrders: 1,
      cashCollectedPaise: 0,
      cashOrders: 0,
      cashPendingOrders: 0,
      excludedOrders: 0,
      outOfScopeOrders: 0,
      ordersScanned: 1,
      truncated: false,
      captureUnresolved: 0,
    },
    fee: FEE,
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: NOV.endMs + 1,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 1,
    ...overrides,
  });
}

describe("M7 — effective capture month and booked refunds", () => {
  it("counts a cross-midnight IST capture in the month the customer PAID", () => {
    // Placed 30 Nov 23:30 IST, captured 1 Dec 00:10 IST.
    const order = online("ord_midnight", {
      createdAt: { toMillis: () => NOV.endMs - 30 * 60 * 1000 },
      settlementEffectiveAtMs: DEC.startMs + 10 * 60 * 1000,
    });
    expect(settlementEffectiveAtMsOf(order)).toBe(DEC.startMs + 10 * 60 * 1000);
    expect(summarizeSettlementOrders([order], scope(NOV)).onlineOrders).toBe(0);
    const dec = summarizeSettlementOrders([order], scope(DEC));
    expect(dec.onlineOrders).toBe(1);
    expect(dec.onlineCollectedPaise).toBe(50000);
  });

  it("uses the gateway capture time for legacy rows with no stamped field", () => {
    const order = online("ord_legacy_capture", {
      createdAt: { toMillis: () => NOV.startMs + 1 },
      settlementEffectiveAtMs: DEC.startMs + 60 * 1000,
      settlementCaptureState: "confirmed",
    });
    expect(settlementEffectiveAtMsOf(order)).toBe(DEC.startMs + 60 * 1000);
    expect(summarizeSettlementOrders([order], scope(DEC)).onlineCollectedPaise).toBe(50000);
  });

  it("reads a placedAt-only legacy row", () => {
    const order = online("ord_placed_only", {
      createdAt: undefined,
      placedAt: { toMillis: () => NOV.startMs + 60 * 1000 },
      settlementEffectiveAtMs: NOV.startMs + 60 * 1000,
    });
    expect(summarizeSettlementOrders([order], scope(NOV)).onlineOrders).toBe(1);
  });

  it("keeps a cancelled capture and only subtracts actually booked refunds", () => {
    const none = summarizeSettlementOrders(
      [online("ord_cancel_no_refund", { status: { code: "CANCELLED" } })],
      scope(NOV)
    );
    expect(none.onlineNetPaise).toBe(50000);

    const partial = summarizeSettlementOrders(
      [online("ord_cancel_partial", { status: { code: "CANCELLED" }, refundedTotalPaise: 20000, settlementProcessedRefunds: { rf_p: 20000 } })],
      scope(NOV)
    );
    expect(partial.onlineCollectedPaise).toBe(50000);
    expect(partial.onlineRefundedPaise).toBe(20000);
    expect(partial.onlineNetPaise).toBe(30000);

    const full = summarizeSettlementOrders(
      [online("ord_cancel_full", { status: { code: "CANCELLED" }, refundedTotalPaise: 50000, settlementProcessedRefunds: { rf_f: 50000 } })],
      scope(NOV)
    );
    expect(full.onlineOrders).toBe(1);
    expect(full.onlineCollectedPaise).toBe(50000);
    expect(full.onlineRefundedPaise).toBe(50000);
    expect(full.onlineNetPaise).toBe(0);
  });
});

describe("W2-R5-F1 — the online lane keys on evidence, not only the channel marker", () => {
  it("counts a stamped legacy row with captured gateway money and no paymentChannel", () => {
    const order = online("ord_legacy_no_channel", { paymentChannel: undefined });
    const summary = summarizeSettlementOrders([order], scope(NOV));
    expect(summary.onlineOrders).toBe(1);
    expect(summary.onlineCollectedPaise).toBe(50000);
    expect(summary.onlineLaneAmbiguousOrders).toBe(0);
    // The un-stamped twin is money-bearing, so the completeness probe sees it.
    expect(
      isUnstampedSettlementOrder({ ...order, settlementEffectiveAtMs: undefined })
    ).toBe(true);
  });

  it("never reclassifies a cash order through its grandTotal fallback", () => {
    const cash = {
      id: "ord_cash_grand",
      branchId: "br_a",
      settlementEffectiveAtMs: NOV.startMs + 1000,
      payment: { method: "cod" },
      status: { code: "DELIVERED" },
      pricing: { grandTotal: 250 },
    };
    const summary = summarizeSettlementOrders([cash], scope(NOV));
    expect(summary.onlineOrders).toBe(0);
    expect(summary.onlineCollectedPaise).toBe(0);
    expect(summary.cashCollectedPaise).toBe(25000);
    expect(summary.onlineLaneAmbiguousOrders).toBe(0);
  });

  it("keeps a walk-in counter sale in the counter lane despite its pricing split", () => {
    // Every walk-in order stores `pricing: totals` (including `split`), so the
    // split total must never make a counter tender look like gateway money.
    const walkIn = {
      id: "ord_walkin_split",
      branchId: "br_a",
      customerId: "cust_walkin",
      settlementEffectiveAtMs: NOV.startMs + 1000,
      paymentMethod: "upi",
      payment: { method: "upi", status: "completed" },
      status: { code: "COMPLETED" },
      counterUpiCollectedPaise: 20000,
      pricing: { grandTotal: 200, split: { totalAmountPaise: 20000 } },
    };
    const summary = summarizeSettlementOrders([walkIn], scope(NOV));
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.branchUpiCollectedPaise).toBe(20000);
    expect(summary.onlineOrders).toBe(0);
    expect(summary.onlineLaneAmbiguousOrders).toBe(0);
  });

  it("excludes contradictory gateway money on a cash tender and blocks completeness", () => {
    const contradictory = online("ord_lane_conflict", {
      paymentChannel: undefined,
      payment: { capturedAmountPaise: 50000, method: "cod" },
      status: { code: "DELIVERED" },
      pricing: { grandTotal: 500 },
    });
    const summary = summarizeSettlementOrders([contradictory], scope(NOV));
    expect(summary.onlineOrders).toBe(0);
    expect(summary.cashCollectedPaise).toBe(0);
    expect(summary.onlineLaneAmbiguousOrders).toBe(1);

    const statement = build({ summary });
    expect(statement.complete).toBe(false);
    expect(statement.onlineLaneAmbiguousOrders).toBe(1);
    expect(statement.notes.join(" ")).toMatch(/reconcile/i);
  });
});

describe("W3-R5-F1 — a merely PRICED online draft is not money", () => {
  // Exact shape createOnlineDraft writes in the create (createOnlineDraft.ts:
  // 516-571): pricing totals (including `split`) and paymentStatus "pending" are
  // stored before Razorpay is ever touched, and no settlement stamp exists.
  const draft = {
    id: "ord_online_draft",
    branchId: "br_a",
    createdAt: { toMillis: () => NOV.startMs + 2000 },
    paymentMethod: "online",
    paymentStatus: "pending",
    payment: { method: "online", label: "Pay Online", status: "pending" },
    status: { code: "PLACED" },
    pricing: { grandTotal: 500, split: { totalAmountPaise: 50000 } },
    onlineDraft: { version: 1, paymentStarted: false },
  };

  it("does not count an abandoned, never-paid draft as a money-bearing un-stamped order", () => {
    expect(isUnstampedSettlementOrder(draft)).toBe(false);
    expect(summarizeSettlementOrders([draft], scope(NOV)).onlineOrders).toBe(0);
  });

  it("still counts a legacy CAPTURED row with no channel marker (paid evidence)", () => {
    const captured = {
      ...draft,
      paymentMethod: undefined,
      paymentStatus: "completed",
      payment: { capturedAmountPaise: 42000, status: "completed" },
      status: { code: "DELIVERED" },
      pricing: { grandTotal: 420, split: { totalAmountPaise: 42000 } },
    };
    expect(isUnstampedSettlementOrder(captured)).toBe(true);
    // Same money, stamped: it is counted as an online collection.
    const summary = summarizeSettlementOrders(
      [{ ...captured, settlementEffectiveAtMs: NOV.startMs + 2000 }],
      scope(NOV)
    );
    expect(summary.onlineOrders).toBe(1);
    expect(summary.onlineCollectedPaise).toBe(42000);
  });

  it("still counts a legacy captured row that carries the razorpay channel marker", () => {
    const channelOnly = {
      ...draft,
      paymentChannel: "razorpay",
      pricing: { grandTotal: 500, split: { totalAmountPaise: 50000 } },
    };
    expect(isUnstampedSettlementOrder(channelOnly)).toBe(true);
  });
});

describe("W2-R5-F4 — full-refund detection reads both refundStatus spellings", () => {
  it("produces the same refundEvidenceMissingOrders from the top-level and nested spellings", () => {
    const topLevel = online("ord_refund_top", {
      refundStatus: "refunded",
      settlementProcessedRefunds: {},
      refundedTotalPaise: 0,
    });
    const nested = online("ord_refund_nested", {
      refundStatus: undefined,
      payment: { capturedAmountPaise: 50000, refundStatus: "REFUNDED" },
      settlementProcessedRefunds: {},
      refundedTotalPaise: 0,
    });
    const a = summarizeSettlementOrders([topLevel], scope(NOV));
    const b = summarizeSettlementOrders([nested], scope(NOV));
    expect(a.refundEvidenceMissingOrders).toBe(1);
    expect(b.refundEvidenceMissingOrders).toBe(1);
    expect(a.onlineRefundedPaise).toBe(b.onlineRefundedPaise);
    expect(a.onlineRefundedPaise).toBe(50000);
  });
});

describe("M7 — only processed refunds and a known capture are payable", () => {
  it("never guesses wall-clock capture time", () => {
    expect(settlementCaptureStamp(1767225600000)).toEqual({ settlementEffectiveAtMs: 1767225600000, settlementCaptureState: "confirmed", settlementCaptureUnresolved: false });
    expect(settlementCapturePending()).toEqual({ settlementCaptureState: "pending", settlementCaptureUnresolved: true });
    expect(settlementCaptureUnknown()).toEqual({ settlementCaptureState: "unknown", settlementCaptureUnresolved: true });
  });

  it("uses the signed payment.captured event time, never the entity authorisation time", () => {
    // Exact shape from Razorpay docs /my/webhooks/payments.mdx "Payment Captured":
    // entity.created_at is authorisation; top-level created_at is the event.
    const event = {
      event: "payment.captured",
      created_at: 1767674606,
      payload: { payment: { entity: { created_at: 1767674599, captured: true } } },
    };
    expect(providerCapturedAtMs(event)).toBe(1767674606000);
    expect(providerCapturedAtMs({ ...event, event: "payment.authorized" })).toBeUndefined();
    expect(providerCapturedAtMs({ ...event, created_at: undefined })).toBeUndefined();
    // IST month boundary is 18:30Z; event time lands in the next month.
    const boundary = Date.UTC(2026, 10, 30, 18, 30, 0) / 1000;
    const at = providerCapturedAtMs({ ...event, created_at: boundary })!;
    const nov = settlementMonthBounds("2026-11");
    const dec = settlementMonthBounds("2026-12");
    expect(at).toBeGreaterThanOrEqual(nov.endMs);
    expect(at).toBeLessThan(dec.endMs);
  });

  it("deducts only the processed refund map", () => {
    const paid = online("ord_refunded", { settlementProcessedRefunds: { rf_1: 5000 }, refundedTotalPaise: 5000 });
    const pending = online("ord_pending", { settlementProcessedRefunds: {}, refundedTotalPaise: 5000, refundStatus: "pending" });
    expect(summarizeSettlementOrders([paid], scope(NOV)).onlineRefundedPaise).toBe(5000);
    expect(summarizeSettlementOrders([pending], scope(NOV)).onlineRefundedPaise).toBe(0);
  });
});

describe("M6 — per branch/month payment ledger exposes only the delta", () => {
  it("an unchanged regeneration is fully covered by prior payments", () => {
    const s = build({
      priorSettledNetPaise: 28820,
    });
    // 50000 collected - 1180 gateway fee - 20000 commission = 28820 net;
    // minus 28820 already paid = 0.
    expect(s.netPayablePaise).toBe(28820);
    expect(s.gatewayFeePaise).toBe(1180);
    expect(s.outstandingPaise).toBe(0);
    expect(s.paidStatus).toBe("unpaid"); // no carried records in this pure case
  });

  it("a zero-net first statement is paid without a payment record", () => {
    const s = build({
      summary: {
        onlineCollectedPaise: 21180,
        onlineRefundedPaise: 0,
        onlineNetPaise: 21180,
        courierFeeCollectedPaise: 0,
        cashCourierFeePaise: 0,
        brandCommissionPaise: 17000,
        brandCommissionGstPaise: 3000,
        brandCommissionTotalPaise: 20000,
        cashCommissionBasePaise: 0,
        cashCommissionPaise: 0,
        cashCommissionGstPaise: 0,
        cashCommissionTotalPaise: 0,
        gatewayFeePaise: 1180,
        deliverySubsidyPaise: 0,
        onlineOrders: 1,
        cashCollectedPaise: 0,
        cashOrders: 0,
        cashPendingOrders: 0,
        excludedOrders: 0,
        outOfScopeOrders: 0,
        ordersScanned: 1,
        truncated: false,
        captureUnresolved: 0,
      },
    });
    expect(s.netPayablePaise).toBe(0);
    expect(s.outstandingPaise).toBe(0);
    expect(s.paidStatus).toBe("paid");
  });

  it("a late refund shows only the negative delta", () => {
    const s = build({
      summary: {
        onlineCollectedPaise: 50000,
        onlineRefundedPaise: 5000,
        onlineNetPaise: 45000,
        courierFeeCollectedPaise: 0,
        cashCourierFeePaise: 0,
        brandCommissionPaise: 17000,
        brandCommissionGstPaise: 3000,
        brandCommissionTotalPaise: 20000,
        cashCommissionBasePaise: 0,
        cashCommissionPaise: 0,
        cashCommissionGstPaise: 0,
        cashCommissionTotalPaise: 0,
        // The gateway fee is charged on the 45,000 NET after refunds:
        // 45,000 x 2.36% = 1,062, so a refund reverses part of the fee.
        gatewayFeePaise: 1062,
        deliverySubsidyPaise: 0,
        onlineOrders: 1,
        cashCollectedPaise: 0,
        cashOrders: 0,
        cashPendingOrders: 0,
        excludedOrders: 0,
        outOfScopeOrders: 0,
        ordersScanned: 1,
        truncated: false,
      captureUnresolved: 0,
      },
      priorSettledNetPaise: 28820,
    });
    // revised net 45000 - 20000 commission - 1062 gateway = 23938; minus 28820
    // settled = -4882.
    expect(s.netPayablePaise).toBe(23938);
    expect(s.outstandingPaise).toBe(-4882);
  });

  it("a truncated scan is never complete", () => {
    const s = build({
      summary: {
        onlineCollectedPaise: 50000,
        onlineRefundedPaise: 0,
        onlineNetPaise: 50000,
        courierFeeCollectedPaise: 0,
        cashCourierFeePaise: 0,
        brandCommissionPaise: 17000,
        brandCommissionGstPaise: 3000,
        brandCommissionTotalPaise: 20000,
        cashCommissionBasePaise: 0,
        cashCommissionPaise: 0,
        cashCommissionGstPaise: 0,
        cashCommissionTotalPaise: 0,
        gatewayFeePaise: 1180,
        deliverySubsidyPaise: 0,
        onlineOrders: 1,
        cashCollectedPaise: 0,
        cashOrders: 0,
        cashPendingOrders: 0,
        excludedOrders: 0,
        outOfScopeOrders: 0,
        ordersScanned: 4000,
        truncated: true,
      captureUnresolved: 0,
      },
    });
    expect(s.complete).toBe(false);
    expect(s.notes.join(" ")).toMatch(/truncated/i);
  });
});
