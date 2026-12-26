import { describe, expect, it } from "vitest";
import {
  petpoojaStatusSchema,
  settlementReconcileCaptureMonthSchema,
  settlementReleaseStaleClaimSchema,
  settlementResolveCaptureSchema,
  settlementResolveNotCapturedSchema,
  settlementRetryCaptureRegenerationSchema,
} from "../src/core/validation";

describe("boundary Zod schemas for Petpooja status & settlement recovery routes", () => {
  it("accepts valid branchId and rejects empty or invalid branchId on /petpooja/status", () => {
    expect(petpoojaStatusSchema.safeParse({ branchId: " hl-road_01 " }).success).toBe(true);
    expect(petpoojaStatusSchema.safeParse({ branchId: "" }).success).toBe(false);
    expect(petpoojaStatusSchema.safeParse({ branchId: "a/b" }).success).toBe(false);
    expect(petpoojaStatusSchema.safeParse({}).success).toBe(false);
  });

  it("validates resolveCapture inputs with safe integer past timestamp and YYYY-MM month", () => {
    const now = Date.now();
    expect(
      settlementResolveCaptureSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "pay_abc123",
        capturedAtMs: now - 1000,
        reason: "Verified on Razorpay dashboard",
        istMonthKey: "2026-12",
      }).success
    ).toBe(true);

    expect(
      settlementResolveCaptureSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "pay_abc123",
        capturedAtMs: -1,
        reason: "bad time",
      }).success
    ).toBe(false);

    expect(
      settlementResolveCaptureSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "pay_abc123",
        capturedAtMs: now + 60 * 60 * 1000,
        reason: "future time",
      }).success
    ).toBe(false);

    expect(
      settlementResolveCaptureSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "not_a_pay_id",
        capturedAtMs: now - 1000,
        reason: "bad pay id",
      }).success
    ).toBe(false);

    expect(
      settlementResolveCaptureSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "pay_abc123",
        capturedAtMs: now - 1000,
        reason: "   ",
      }).success
    ).toBe(false);

    expect(
      settlementResolveCaptureSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "pay_abc123",
        capturedAtMs: now - 1000,
        reason: "ok",
        istMonthKey: "2026-13",
      }).success
    ).toBe(false);
  });

  it("validates resolveNotCaptured, reconcileCaptureMonth, and retryCaptureRegeneration", () => {
    expect(
      settlementResolveNotCapturedSchema.safeParse({
        orderId: "ord_123",
        razorpayPaymentId: "pay_xyz",
        reason: "Authorization expired",
      }).success
    ).toBe(true);
    expect(
      settlementResolveNotCapturedSchema.safeParse({
        orderId: "ord/123",
        razorpayPaymentId: "pay_xyz",
        reason: "ok",
      }).success
    ).toBe(false);

    expect(
      settlementReconcileCaptureMonthSchema.safeParse({
        orderId: "ord_123",
        keepMonth: "2026-12",
        reason: "Keep webhook month",
      }).success
    ).toBe(true);
    expect(
      settlementReconcileCaptureMonthSchema.safeParse({
        orderId: "ord_123",
        keepMonth: "2026-00",
        reason: "bad month",
      }).success
    ).toBe(false);

    expect(settlementRetryCaptureRegenerationSchema.safeParse({ orderId: "ord_123" }).success).toBe(true);
    expect(settlementRetryCaptureRegenerationSchema.safeParse({ orderId: "" }).success).toBe(false);
  });

  it("rejects non-string payout identifiers on releaseStaleClaim while letting confirm pass to service", () => {
    expect(settlementReleaseStaleClaimSchema.safeParse({ payoutId: "pay_1", confirm: false }).success).toBe(true);
    expect(settlementReleaseStaleClaimSchema.safeParse({ payoutRecordId: "sp_1", confirm: true }).success).toBe(true);
    expect(settlementReleaseStaleClaimSchema.safeParse({ payoutId: 123, confirm: true }).success).toBe(false);
    expect(settlementReleaseStaleClaimSchema.safeParse({ payoutRecordId: {} }).success).toBe(false);
  });
});
