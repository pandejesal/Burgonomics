import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertDeliveryOtpOrderActive,
  DeliveryOtpError,
  mintCashDeliveryOtp,
} from "../src/modules/orders/deliveryOtp";

/**
 * F5 (session 20261129, third-verifier CONFIRMED): a zero-due delivery must get
 * a handover code.
 *
 * `createCashOrder` has an explicit zero-due lane (`zeroDueOnly: true`, e.g. a
 * coupon covers the whole bill) that writes `paymentChannel: "cash"` with
 * `cashDuePaise: 0`, and dispatch admits it. Both the mint and the handover
 * check required `due > 0`, so that order reached the door with no code and no
 * way to confirm hand-over: the exact failure the COD OTP lane was built to fix,
 * one rupee lower.
 *
 * The OTP proves HAND-OVER, not payment: nothing to collect still needs proof
 * that the food was delivered. A missing, negative, non-integer or already
 * collected amount is still refused.
 */

const CASH_DELIVERY = {
  id: "ord_zero_due",
  orderType: "delivery",
  paymentChannel: "cash",
  paymentMethod: "cod",
  payment: { method: "cod", status: "pending" },
  status: { code: "CONFIRMED" },
  cashDuePaise: 0,
};

/** The same order once a rider is carrying it: the handover gate opens. */
const DISPATCHED = { ...CASH_DELIVERY, status: { code: "OUT_FOR_DELIVERY" } };

function refusal(order: any): string | null {
  try {
    assertDeliveryOtpOrderActive(order, true);
    return null;
  } catch (err) {
    return err instanceof DeliveryOtpError ? err.code : `UNEXPECTED:${String(err)}`;
  }
}

beforeEach(() => vi.stubEnv("OTP_HMAC_SECRET", "hermetic_zero_due_secret"));
afterEach(() => vi.unstubAllEnvs());

describe("zero-due delivery handover (F5)", () => {
  it("mints a code for a server-stamped zero-due cash delivery", () => {
    const minted = mintCashDeliveryOtp({ ...CASH_DELIVERY }, "ord_zero_due");
    expect(minted).toBeDefined();
    expect(minted?.otp).toMatch(/^[1-9][0-9]{3}$/);
    expect(minted?.deliveryOtpVersion).toBe(2);
  });

  it("accepts the zero-due order at hand-over", () => {
    expect(refusal({ ...DISPATCHED })).toBeNull();
  });

  it("still works for an ordinary positive cash delivery (no regression)", () => {
    const order = { ...DISPATCHED, cashDuePaise: 11500 };
    expect(mintCashDeliveryOtp(order, "ord_zero_due")).toBeDefined();
    expect(refusal(order)).toBeNull();
  });

  it("still refuses a hand-over before dispatch, zero-due or not", () => {
    expect(refusal({ ...CASH_DELIVERY })).toBe("DELIVERY_NOT_DISPATCHED");
  });

  it.each([
    ["missing", undefined],
    ["negative", -1],
    ["fractional", 10.5],
    ["not a number", "0"],
  ])("refuses a %s collectible amount", (_label, cashDuePaise) => {
    const order: any = { ...DISPATCHED, cashDuePaise };
    expect(mintCashDeliveryOtp(order, "ord_zero_due")).toBeUndefined();
    expect(refusal(order)).toBe("ORDER_NOT_PAID");
  });

  it("refuses a zero-due order whose cash was already collected", () => {
    const order: any = { ...DISPATCHED, cashCollectedAt: "2026-11-29T10:00:00Z", cashCollectedPaise: 0 };
    expect(mintCashDeliveryOtp(order, "ord_zero_due")).toBeUndefined();
    expect(refusal(order)).toBe("ORDER_NOT_PAID");
  });

  it("refuses a zero-due order that claims a gateway payment", () => {
    const order: any = { ...DISPATCHED, payment: { method: "cod", status: "captured" } };
    expect(refusal(order)).toBe("ORDER_NOT_PAID");
  });

  it("refuses any refund recorded against a zero-due order", () => {
    const order: any = { ...DISPATCHED, refundedTotalPaise: 1 };
    expect(refusal(order)).toBe("DELIVERY_OTP_UNAVAILABLE");
  });
});
