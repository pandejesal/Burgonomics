import { describe, expect, it } from "vitest";
import { respondRouteError } from "../src/core/httpErrors";

/**
 * A deliberate 2xx signal (verifyPayment's 202 CAPTURE_FULFILLMENT_PENDING)
 * must pass through as 202 with its code. `isServiceRefusal` only recognises
 * 4xx/5xx, so without an explicit 2xx branch the opaque-when-untyped rule
 * answered a live capture transfer as a 500 — exactly the re-pay risk the
 * route comment warns about.
 */
function fakeRes() {
  return {
    statusCode: 0 as number,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

describe("respondRouteError", () => {
  it("passes a deliberate 202 through with its code instead of an opaque 500", () => {
    const res = fakeRes();
    const err = Object.assign(new Error("Capture transfer in progress"), {
      statusCode: 202,
      code: "CAPTURE_FULFILLMENT_PENDING",
      retryAfterMs: 2000,
    });

    respondRouteError(res as never, err, 202, {
      scope: "payments/verifyPayment",
      message: "Payment verification failed",
      code: "PAYMENT_VERIFY_FAILED",
      extra: { code: (err as { code?: unknown }).code },
      opaqueWhenUntyped: true,
    });

    expect(res.statusCode).toBe(202);
    expect(res.body).toEqual({
      error: "Capture transfer in progress",
      code: "CAPTURE_FULFILLMENT_PENDING",
    });
  });

  it("still answers an untyped 4xx fallback as an opaque 500", () => {
    const res = fakeRes();
    const err = new TypeError("cannot read properties of undefined");

    respondRouteError(res as never, err, 400, {
      scope: "payments/verifyPayment",
      message: "Payment verification failed",
      code: "PAYMENT_VERIFY_FAILED",
      opaqueWhenUntyped: true,
    });

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: "Payment verification failed" });
  });

  it("keeps a typed 409 refusal's status and wording", () => {
    const res = fakeRes();
    const err = Object.assign(new Error("Payment already refunded"), {
      statusCode: 409,
      code: "ALREADY_REFUNDED",
    });

    respondRouteError(res as never, err, 409, {
      scope: "payments/refund",
      message: "Refund failed",
      code: "REFUND_FAILED",
    });

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: "Payment already refunded" });
  });
});
