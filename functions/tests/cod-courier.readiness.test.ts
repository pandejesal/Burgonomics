import { describe, expect, it } from "vitest";

import {
  assertCashOnDeliveryAllowed,
  defaultCashOnDeliveryConfig,
  resolveCashOnDeliveryConfig,
} from "../src/modules/payments/branchPricing";
import {
  assertCourierCodBookingAllowed,
  assertCourierCodProviderReady,
  borzoMoneyString,
  codReadyQuotes,
  courierCashDuePaise,
  courierCodReady,
  resolveCourierCodReadiness,
} from "../src/modules/dispatch/providers/cashCollection";

const baseOrder = (extra: Record<string, any> = {}) => ({
  orderType: "delivery",
  branchId: "branch_a",
  paymentChannel: "cash",
  paymentMethod: "cod",
  payment: { method: "cod" },
  cashDuePaise: 12345,
  pricing: { grandTotal: 999 },
  ...extra,
});

describe("courier COD readiness (off until the owner confirms)", () => {
  it("refuses payable delivery cash by default and keeps takeaway/dine-in cash", () => {
    const readiness = resolveCourierCodReadiness(undefined);
    expect(readiness.enabled).toBe(false);
    expect(courierCodReady(readiness, "borzo")).toBe(false);
    expect(courierCodReady(readiness, "shadowfax")).toBe(false);

    const config = { ...defaultCashOnDeliveryConfig(), enabled: true, courierCod: readiness };
    expect(() => assertCashOnDeliveryAllowed(config, 12345, "takeaway")).not.toThrow();
    expect(() => assertCashOnDeliveryAllowed(config, 12345, "dinein")).not.toThrow();
    expect(() => assertCashOnDeliveryAllowed(config, 12345, "delivery")).toThrowError(
      expect.objectContaining({
        code: "COURIER_COD_DISABLED",
        statusCode: 409,
      })
    );
    expect(() => assertCashOnDeliveryAllowed(config, 12345, "delivery")).toThrow(
      /paid online/i
    );
  });

  it("ignores legacy per-provider readiness for a payable cash delivery", () => {
    const readiness = resolveCourierCodReadiness({ enabled: true, providers: { borzo: true } });
    expect(courierCodReady(readiness, "borzo")).toBe(true);
    expect(courierCodReady(readiness, "shadowfax")).toBe(false);

    const order = baseOrder({ cashOnDelivery: { courierCod: readiness } });
    // Legacy flags still describe readiness, but cannot authorise a cash booking.
    expect(() => assertCourierCodProviderReady(order, "borzo")).toThrowError(
      expect.objectContaining({ provider: "borzo", kind: "not_serviced" })
    );
    expect(() => assertCourierCodProviderReady(order, "shadowfax")).toThrowError(
      expect.objectContaining({ provider: "shadowfax", kind: "not_serviced" })
    );

    const config = { ...defaultCashOnDeliveryConfig(), enabled: true, courierCod: readiness };
    expect(() => assertCashOnDeliveryAllowed(config, 12345, "delivery")).toThrowError(
      expect.objectContaining({ code: "COURIER_COD_DISABLED", statusCode: 409 })
    );
  });

  it("refuses a delivery for every total inside the guard — including undefined, NaN and 0", () => {
    // The guard only ever sees non-zero-due calls: `createCashOrder` bypasses it
    // for the server-verified `zeroDueOnly` lane. So a delivery that reaches it
    // must be refused regardless of the amount, or an undefined/NaN total would
    // skip the check and be authorised as cash.
    const enabled = { ...defaultCashOnDeliveryConfig(), enabled: true };
    for (const total of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, 12345]) {
      expect(() =>
        assertCashOnDeliveryAllowed(enabled, total as number, "delivery")
      ).toThrowError(expect.objectContaining({ code: "COURIER_COD_DISABLED", statusCode: 409 }));
    }
  });

  it("fails closed on a non-finite or negative takeaway/dine-in total (W5-R5-F1)", () => {
    const enabled = { ...defaultCashOnDeliveryConfig(), enabled: true };
    for (const orderType of ["takeaway", "dinein", undefined]) {
      for (const total of [Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, "12345"]) {
        expect(() =>
          assertCashOnDeliveryAllowed(enabled, total as number, orderType)
        ).toThrowError(expect.objectContaining({ code: "COD_AMOUNT_INVALID", statusCode: 409 }));
      }
    }
    // A finite amount equal to the cap still passes; one paisa above refuses.
    const cap = enabled.maxOrderValuePaise;
    expect(() => assertCashOnDeliveryAllowed(enabled, cap, "takeaway")).not.toThrow();
    expect(() => assertCashOnDeliveryAllowed(enabled, cap + 1, "takeaway")).toThrowError(
      expect.objectContaining({ code: "COD_LIMIT_EXCEEDED", statusCode: 409 })
    );
  });

  it("refuses a payable cash booking even when the order snapshot and branch both say ready", async () => {
    const readyReadiness = resolveCourierCodReadiness({ enabled: true, providers: { borzo: true } });
    const order = baseOrder({
      branchId: undefined,
      cashOnDelivery: { courierCod: readyReadiness },
    });
    expect(() => assertCourierCodProviderReady(order, "borzo", readyReadiness)).toThrowError(
      expect.objectContaining({ provider: "borzo", kind: "not_serviced" })
    );
    await expect(assertCourierCodBookingAllowed(order, "borzo")).rejects.toThrow(/paid online/i);
  });

  it("filters Porter and unready quotes before ranking, fare confirm and booking", () => {
    const quotes = [
      { provider: "shadowfax", fare: 1 },
      { provider: "borzo", fare: 2 },
      { provider: "porter", fare: 0 },
    ];
    const borzoOnly = resolveCourierCodReadiness({ enabled: true, providers: { borzo: true } });
    expect(codReadyQuotes(quotes, borzoOnly).map((q) => q.provider)).toEqual(["borzo"]);
    // Revoked after checkout: no quote may be ranked, so no fare is confirmed.
    expect(codReadyQuotes(quotes, resolveCourierCodReadiness(undefined))).toEqual([]);
  });

  it("disables only delivery COD when the stored readiness is malformed", () => {
    const parsed = resolveCashOnDeliveryConfig(
      { enabled: true, maxOrderValuePaise: 500000, courierCod: { enabled: "yes" } },
      "branch_a"
    );
    // Prepaid pricing and takeaway cash keep working: no 503 is thrown.
    expect(parsed.enabled).toBe(true);
    expect(courierCodReady(parsed.courierCod, "borzo")).toBe(false);
    expect(() => assertCashOnDeliveryAllowed(parsed, 12345, "takeaway")).not.toThrow();
    expect(() => assertCashOnDeliveryAllowed(parsed, 12345)).not.toThrow();
    expect(() => assertCashOnDeliveryAllowed(parsed, 12345, "delivery")).toThrowError(
      expect.objectContaining({ code: "COURIER_COD_DISABLED", statusCode: 409 })
    );
  });

  it("fails closed on malformed readiness config instead of assuming a ready courier", () => {
    expect(() => resolveCourierCodReadiness({ enabled: "yes" })).toThrow(/courier/i);
    expect(() => resolveCourierCodReadiness({ enabled: true, providers: { porter: true } })).toThrow(
      /provider/i
    );
    const parsed = resolveCashOnDeliveryConfig(
      { enabled: true, courierCod: { enabled: true, providers: { shadowfax: true } } },
      "branch_a"
    );
    expect(parsed.courierCod?.enabled).toBe(true);
    expect(courierCodReady(parsed.courierCod, "shadowfax")).toBe(true);
  });

  it("keeps a server-verified zero-due cash order free of any collection instruction", async () => {
    const order = baseOrder({ cashDuePaise: 0, branchId: undefined });
    expect(courierCashDuePaise(order)).toBe(0);
    expect(() => assertCourierCodProviderReady(order, "borzo")).not.toThrow();
    await expect(assertCourierCodBookingAllowed(order, "borzo")).resolves.toBeUndefined();
  });

  it("fails closed on a missing server cash amount even with a legacy-ready flag", async () => {
    const readyReadiness = resolveCourierCodReadiness({ enabled: true, providers: { borzo: true } });
    const order = baseOrder({
      cashDuePaise: undefined,
      cashOnDelivery: { courierCod: readyReadiness },
    });
    expect(() => assertCourierCodProviderReady(order, "borzo")).toThrowError(
      expect.objectContaining({ code: "COD_CASH_DUE_MISSING", statusCode: 409 })
    );
    await expect(assertCourierCodBookingAllowed(order, "borzo")).rejects.toMatchObject({
      code: "COD_CASH_DUE_MISSING",
      statusCode: 409,
    });
  });
});

describe("unconfigured branch COD is fail-closed", () => {
  it("defaults an unconfigured branch to cash DISABLED", () => {
    expect(defaultCashOnDeliveryConfig()).toMatchObject({
      enabled: false,
      maxOrderValuePaise: 500_000,
    });
    expect(resolveCashOnDeliveryConfig(undefined, "branch_a").enabled).toBe(false);
    expect(resolveCashOnDeliveryConfig(null, "branch_a").enabled).toBe(false);
    // An empty block is the same as absent: `enabledRaw === undefined`.
    expect(resolveCashOnDeliveryConfig({}, "branch_a").enabled).toBe(false);
    expect(
      resolveCashOnDeliveryConfig({ maxOrderValuePaise: 25000 }, "branch_a")
    ).toMatchObject({ enabled: false, maxOrderValuePaise: 25000 });
  });

  it("refuses takeaway cash with COD_UNAVAILABLE when the config is missing", () => {
    for (const config of [undefined, defaultCashOnDeliveryConfig()]) {
      expect(() => assertCashOnDeliveryAllowed(config, 12345, "takeaway")).toThrowError(
        expect.objectContaining({ code: "COD_UNAVAILABLE", statusCode: 409 })
      );
    }
  });

  it("still allows an explicitly enabled branch", () => {
    const enabled = resolveCashOnDeliveryConfig({ enabled: true }, "branch_a");
    expect(enabled.enabled).toBe(true);
    expect(() => assertCashOnDeliveryAllowed(enabled, 12345, "takeaway")).not.toThrow();
    expect(() => assertCashOnDeliveryAllowed(enabled, 12345, "dinein")).not.toThrow();
    // The documented ceiling still applies to the enabled branch.
    expect(() => assertCashOnDeliveryAllowed(enabled, 600_000, "takeaway")).toThrowError(
      expect.objectContaining({ code: "COD_LIMIT_EXCEEDED", statusCode: 409 })
    );
  });
});

describe("server cash amount for courier collection", () => {
  it("uses the order's server cashDuePaise, never the displayed grand total", () => {
    expect(courierCashDuePaise(baseOrder())).toBe(12345);
    // A fully discounted COD order has a real zero due, not a missing one.
    expect(courierCashDuePaise(baseOrder({ cashDuePaise: 0 }))).toBe(0);
    expect(courierCashDuePaise(baseOrder({ paymentChannel: "razorpay", payment: { method: "upi" } }))).toBeNull();
    expect(() => courierCashDuePaise(baseOrder({ cashDuePaise: undefined }))).toThrow(/cashDuePaise/i);
    expect(() => courierCashDuePaise(baseOrder({ cashDuePaise: null }))).toThrow(/cashDuePaise/i);
    expect(() => courierCashDuePaise(baseOrder({ cashDuePaise: "" }))).toThrow(/cashDuePaise/i);
    expect(() => courierCashDuePaise(baseOrder({ cashDuePaise: "12345" }))).toThrow(/cashDuePaise/i);
    expect(() => courierCashDuePaise(baseOrder({ cashDuePaise: 1.5 }))).toThrow(/cashDuePaise/i);
  });

  it("formats Borzo money with integer rupees and a padded remainder", () => {
    expect(borzoMoneyString(12345)).toBe("123.45");
    expect(borzoMoneyString(5)).toBe("0.05");
    expect(borzoMoneyString(1)).toBe("0.01");
    expect(borzoMoneyString(0)).toBe("0.00");
    expect(borzoMoneyString(500000)).toBe("5000.00");
    expect(() => borzoMoneyString(1.5)).toThrow(/Invalid Borzo money/);
  });
});
