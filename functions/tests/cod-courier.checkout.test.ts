import { describe, expect, it } from "vitest";

import {
  defaultCashOnDeliveryConfig,
  effectiveCashOnDeliveryForCheckout,
} from "../src/modules/payments/branchPricing";

describe("checkout advertises the server's courier-COD decision", () => {
  it("disables delivery cash by default and returns the server's own reason", () => {
    const cashOnDelivery = effectiveCashOnDeliveryForCheckout(
      defaultCashOnDeliveryConfig(),
      "delivery"
    );
    expect(cashOnDelivery.enabled).toBe(false);
    expect(cashOnDelivery.maxOrderValuePaise).toBe(500_000);
    expect(cashOnDelivery.reason).toMatch(/paid online/i);
  });

  it("leaves takeaway cash enabled with no reason", () => {
    expect(effectiveCashOnDeliveryForCheckout(defaultCashOnDeliveryConfig(), "takeaway")).toEqual({
      enabled: true,
      maxOrderValuePaise: 500_000,
    });
  });

  it("never advertises delivery cash even with an explicitly ready courier", () => {
    const config = {
      ...defaultCashOnDeliveryConfig(),
      courierCod: { enabled: true, providers: { borzo: true, shadowfax: false } },
    };
    expect(effectiveCashOnDeliveryForCheckout(config, "delivery")).toEqual({
      enabled: false,
      maxOrderValuePaise: 500_000,
      reason: expect.stringMatching(/paid online/i),
    });
    // Counter cash is untouched by the legacy courier flags.
    expect(effectiveCashOnDeliveryForCheckout(config, "takeaway")).toEqual({
      enabled: true,
      maxOrderValuePaise: 500_000,
    });
    expect(effectiveCashOnDeliveryForCheckout(config, "dinein")).toEqual({
      enabled: true,
      maxOrderValuePaise: 500_000,
    });
  });
});
