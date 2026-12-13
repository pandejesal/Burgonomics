import { describe, it, expect } from "vitest";

/**
 * Review 5 finding 3 — a legacy order whose `refundStatus` says FULL refund but
 * whose processed-refund evidence is missing must never stay payable from the
 * capture alone.
 *
 * The deliberate rule that a cancelled-but-not-refunded capture still counts is
 * preserved: only a FULL-REFUND status with absent/zero evidence is netted to
 * zero. Evidence that is present (full or partial) always wins.
 */
import {
  buildSettlementStatement,
  settlementMonthBounds,
  summarizeSettlementOrders,
  type SettlementFeeResolution,
} from "../src/modules/settlements/settlementMath";

const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "br_a", startMs: NOV.startMs, endMs: NOV.endMs };
const FEE: SettlementFeeResolution = { feePaise: 0, source: "settlementFee", invalid: false };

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

function statementOf(
  summary: ReturnType<typeof summarizeSettlementOrders>,
  extra: Partial<Parameters<typeof buildSettlementStatement>[0]> = {}
) {
  return buildSettlementStatement({
    branchId: "br_a",
    branchName: "A",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary,
    fee: FEE,
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: NOV.endMs + 1,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 1,
    ...extra,
  });
}

describe("settlement refund evidence (review 5 finding 3)", () => {
  it("counts a full refund with processed evidence exactly once (net 0)", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_full_evidence", {
          refundStatus: "refunded",
          settlementProcessedRefunds: { rfnd_1: 50_000 },
          refundedTotalPaise: 50_000,
        }),
      ],
      scope
    );

    expect(summary.onlineCollectedPaise).toBe(50_000);
    expect(summary.onlineRefundedPaise).toBe(50_000);
    expect(summary.onlineNetPaise).toBe(0);
    expect(summary.refundEvidenceMissingOrders).toBe(0);
    expect(summary.brandCommissionTotalPaise).toBe(0);
    expect(summary.courierFeeCollectedPaise).toBe(0);
  });

  it("nets a FULL-refund status to zero when the processed evidence is missing", () => {
    const summary = summarizeSettlementOrders(
      [online("ord_full_no_evidence", { refundStatus: "refunded" })],
      scope
    );

    // The capture is real and is shown, and its offset is shown too — the row
    // must not stay payable just because the evidence write was lost.
    expect(summary.onlineCollectedPaise).toBe(50_000);
    expect(summary.onlineRefundedPaise).toBe(50_000);
    expect(summary.onlineNetPaise).toBe(0);
    expect(summary.refundEvidenceMissingOrders).toBe(1);
    expect(summary.brandCommissionTotalPaise).toBe(0);
    expect(summary.courierFeeCollectedPaise).toBe(0);
    expect(summary.gatewayFeePaise).toBe(0);

    const statement = statementOf(summary);
    expect(statement.refundEvidenceMissingOrders).toBe(1);
    expect(statement.notes.join(" ")).toContain("no processed-refund evidence");
  });

  it("blocks `paid` on a zero-evidence full-refund row even when the payable nets to zero", () => {
    const summary = summarizeSettlementOrders(
      [online("ord_full_no_evidence", { refundStatus: "refunded" })],
      scope
    );

    // A carried record with nothing outstanding would otherwise be the exact
    // shape of a settled month: the completeness gate is the only thing that
    // stops a statement whose payable rests on an unverified refund claim.
    const statement = statementOf(summary, {
      priorPaymentRecords: [
        {
          paidAtMs: NOV.endMs + 1,
          reference: "UTR-ZERO",
          recordedBy: "owner",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 0,
        },
      ],
    });

    expect(statement.onlineCollectedPaise).toBe(50_000);
    expect(statement.onlineRefundedPaise).toBe(50_000);
    expect(statement.netPayablePaise).toBe(0);
    expect(statement.outstandingPaise).toBe(0);
    expect(statement.refundEvidenceMissingOrders).toBe(1);
    expect(statement.complete).toBe(false);
    expect(statement.paidStatus).toBe("unpaid");
  });

  it("is complete and payable once the refund evidence is recorded", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_full_evidence", {
          refundStatus: "refunded",
          settlementProcessedRefunds: { rfnd_1: 50_000 },
          refundedTotalPaise: 50_000,
        }),
      ],
      scope
    );
    const statement = statementOf(summary, {
      priorPaymentRecords: [
        {
          paidAtMs: NOV.endMs + 1,
          reference: "UTR-ZERO",
          recordedBy: "owner",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 0,
        },
      ],
    });

    // The payable maths is untouched by the gate: still net zero, no fee, no
    // commission — only completeness (and therefore "paid") changes.
    expect(statement.onlineCollectedPaise).toBe(50_000);
    expect(statement.onlineRefundedPaise).toBe(50_000);
    expect(statement.netPayablePaise).toBe(0);
    expect(statement.gatewayFeePaise).toBe(0);
    expect(statement.brandCommissionPaise).toBe(0);
    expect(statement.brandCommissionGstPaise).toBe(0);
    expect(statement.platformFeePaise).toBe(0);
    expect(statement.refundEvidenceMissingOrders).toBe(0);
    expect(statement.complete).toBe(true);
    expect(statement.paidStatus).toBe("paid");
  });

  it("treats an explicit empty processed map as missing evidence too", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_empty_map", {
          refundStatus: "fully_refunded",
          settlementProcessedRefunds: {},
          refundedTotalPaise: 0,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(50_000);
    expect(summary.refundEvidenceMissingOrders).toBe(1);
  });

  it("preserves partial-refund maths: evidence wins and only the returned money is deducted", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_partial", {
          refundStatus: "partially_refunded",
          settlementProcessedRefunds: { rfnd_part: 12_500 },
          refundedTotalPaise: 12_500,
        }),
      ],
      scope
    );

    expect(summary.onlineRefundedPaise).toBe(12_500);
    expect(summary.onlineNetPaise).toBe(37_500);
    expect(summary.refundEvidenceMissingOrders).toBe(0);
    expect(summary.brandCommissionTotalPaise).toBeGreaterThan(0);
  });

  it("does NOT exclude a cancelled order that was never refunded (the brand still holds the money)", () => {
    const summary = summarizeSettlementOrders(
      [online("ord_cancelled_no_refund", { status: { code: "CANCELLED" } })],
      scope
    );

    expect(summary.onlineCollectedPaise).toBe(50_000);
    expect(summary.onlineRefundedPaise).toBe(0);
    expect(summary.onlineNetPaise).toBe(50_000);
    expect(summary.refundEvidenceMissingOrders).toBe(0);
    expect(summary.onlineOrders).toBe(1);
  });
});

describe("refundedPaiseOf scalar/map reconciliation (P1)", () => {
  it("map-empty: a proven legacy scalar total still counts", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_map_empty", {
          refundStatus: "partially_refunded",
          settlementProcessedRefunds: {},
          refundedTotalPaise: 20_000,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(20_000);
    expect(summary.onlineNetPaise).toBe(30_000);
    expect(summary.refundEvidenceMissingOrders).toBe(0);
  });

  it("map-smaller-than-scalar: pre-map refunds in the scalar are not dropped", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_map_smaller", {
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

  it("map-smaller-than-scalar: an unrepresented scalar receipt adds to the map without double-counting the scalar", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_unrepresented_receipt", {
          refundStatus: "partially_refunded",
          settlementProcessedRefunds: { rf_new: 5_000 },
          refundedTotalPaise: 5_000,
          refundId: "rf_old",
          refundAmount: 150,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(20_000);
    expect(summary.onlineNetPaise).toBe(30_000);
  });

  it("map-larger: the map sum wins and a represented scalar receipt is not counted twice", () => {
    const summary = summarizeSettlementOrders(
      [
        online("ord_map_larger", {
          refundStatus: "partially_refunded",
          settlementProcessedRefunds: { rf_1: 12_000, rf_2: 8_000 },
          refundedTotalPaise: 12_500,
          refundId: "rf_1",
          refundAmount: 120,
        }),
      ],
      scope
    );
    expect(summary.onlineRefundedPaise).toBe(20_000);
    expect(summary.onlineNetPaise).toBe(30_000);
  });
});
