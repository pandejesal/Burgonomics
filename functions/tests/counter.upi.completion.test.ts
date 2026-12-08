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
