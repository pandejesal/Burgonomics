import { describe, expect, it } from "vitest";
import {
  counterUpiCompletionPatch,
  isFirstCounterUpiCompletion,
  isPaidCounterUpiOrder,
} from "../src/modules/settlements/counterUpiCompletion";
import {
  assertWalkInTenderSettled,
  hasServerPaymentChannel,
  isPendingUnsettledWalkInTender,
} from "../src/modules/orders/paymentGate";

const paidUpi = {
  customerId: "cust_walkin",
  paymentMethod: "upi",
  paymentStatus: "completed",
  payment: { method: "upi", status: "completed" },
  counterUpiCollectedPaise: 10_900,
  settlementEffectiveAtMs: 1_700_000_000_000,
};

describe("counter-UPI terminal completion stamp", () => {
  it("stamps only the completion instant on a paid counter-UPI walk-in", () => {
    expect(isPaidCounterUpiOrder(paidUpi)).toBe(true);
    expect(isFirstCounterUpiCompletion(paidUpi)).toBe(true);
    expect(counterUpiCompletionPatch(paidUpi, 1_700_000_100_000)).toEqual({
      counterUpiCompletedAtMs: 1_700_000_100_000,
    });
  });

  it("never rewrites on a repeated hand-over and refuses invalid clocks", () => {
    const completed = { ...paidUpi, counterUpiCompletedAtMs: 1_700_000_100_000 };
    expect(isFirstCounterUpiCompletion(completed)).toBe(false);
    expect(counterUpiCompletionPatch(completed, 1_800_000_000_000)).toBeNull();
    expect(counterUpiCompletionPatch(paidUpi, 0)).toBeNull();
    expect(counterUpiCompletionPatch(paidUpi, Number.NaN)).toBeNull();
  });

  it("clears the unsettled walk-in gate on completed entry, with no gateway marker", () => {
    const pending = {
      ...paidUpi,
      paymentStatus: "pending",
      payment: { method: "upi", status: "pending" },
    };
    expect(isPendingUnsettledWalkInTender(pending)).toBe(true);
    expect(() => assertWalkInTenderSettled(pending)).toThrowError(
      expect.objectContaining({ code: "ORDER_NOT_PAID" })
    );
    expect(isPendingUnsettledWalkInTender(paidUpi)).toBe(false);
    expect(() => assertWalkInTenderSettled(paidUpi)).not.toThrow();
    expect(hasServerPaymentChannel(paidUpi)).toBe(false);
  });

  it("fails closed for walk-in UPI with absent/empty/failed/unknown status", () => {
    const base = { customerId: "cust_walkin", paymentMethod: "upi" };
    for (const order of [
      { ...base },
      { ...base, paymentStatus: "" },
      { ...base, paymentStatus: "   " },
      { ...base, paymentStatus: "failed", payment: { method: "upi", status: "failed" } },
      { ...base, payment: { method: "upi", status: "failed" } },
      { ...base, paymentStatus: "authorized", payment: { method: "upi", status: "authorized" } },
      { ...base, paymentStatus: "pending" },
      // A till amount stamp without a paid/captured proof is not settlement.
      { ...base, counterUpiCollectedPaise: 10_900 },
    ]) {
      expect(isPendingUnsettledWalkInTender(order)).toBe(true);
      expect(() => assertWalkInTenderSettled(order)).toThrowError(
        expect.objectContaining({ code: "ORDER_NOT_PAID" })
      );
    }
  });

  it("admits walk-in UPI only on explicit settled proof", () => {
    const base = { customerId: "cust_walkin", paymentMethod: "upi", paymentStatus: "failed" };
    for (const order of [
      { ...base, paymentChannel: "razorpay" },
      { ...base, paymentChannel: "cash" },
      { ...base, paymentStatus: "completed" },
      { ...base, paymentStatus: "paid" },
      { ...base, payment: { method: "upi", status: "captured" } },
      { ...base, payment: { method: "upi", status: "pending", capturedAmountPaise: 10_900 } },
      { ...base, capturedAmountPaise: 10_900 },
    ]) {
      expect(isPendingUnsettledWalkInTender(order)).toBe(false);
      expect(() => assertWalkInTenderSettled(order)).not.toThrow();
    }
  });

  it("keeps cash/counter and non-walk-in UPI outside this gate", () => {
    for (const order of [
      { customerId: "cust_walkin", paymentMethod: "cod", paymentStatus: "failed" },
      { customerId: "cust_walkin", paymentMethod: "cash" },
      { customerId: "cust_walkin", paymentMethod: "razorpay", paymentStatus: "pending" },
      { customerId: "cust_1", paymentMethod: "upi", paymentStatus: "failed" },
    ]) {
      expect(isPendingUnsettledWalkInTender(order)).toBe(false);
    }
  });

  it("does not stamp cash, pending, online or non-walk-in orders", () => {
    for (const order of [
      { ...paidUpi, paymentStatus: "pending" },
      { ...paidUpi, customerId: "cust_1" },
      { ...paidUpi, paymentMethod: "cod", payment: { method: "cod", status: "completed" } },
      { ...paidUpi, paymentChannel: "razorpay" },
    ]) {
      expect(counterUpiCompletionPatch(order, 1_700_000_100_000)).toBeNull();
    }
  });
});
