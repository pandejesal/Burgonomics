import { describe, expect, it } from "vitest";
import {
  assertOnlineOrderPaid,
  clearPaymentVerificationInFlight,
  hasCapturedPayment,
  hasLivePaymentAttempt,
  isUnsafeToExpire,
  PAYMENT_ATTEMPT_MARKER_TTL_MS,
} from "../src/modules/orders/paymentGate";

/**
 * Regressions for two paymentGate defects:
 * 1. Legacy split payment shapes — `hasCapturedPayment` read only the first
 *    present status (`payment.status ?? paymentStatus`), so a stale nested
 *    "pending" shadowed a dotted "completed", and a top-level
 *    `capturedAmountPaise` was ignored entirely. (The bare top-level
 *    `paymentStatus` is deliberately NOT trusted: it is not
 *    create-value-constrained, unlike the pending-only nested status.)
 * 2. Verify-marker TTL — a future-dated `startedAt` satisfied `age < TTL`
 *    indefinitely (wedged expiry), and a Timestamp-shaped `startedAt`
 *    parsed to NaN (live verify read as aged-out).
 */
describe("hasCapturedPayment legacy split shapes", () => {
  it("sees a paid status on the nested/dotted spellings, not only the first present one", () => {
    expect(hasCapturedPayment({ payment: { status: "pending" }, "payment.status": "captured" })).toBe(true);
    expect(hasCapturedPayment({ payment: { status: "failed" }, "payment.status": " Paid " })).toBe(true);
    expect(hasCapturedPayment({ "payment.status": "completed" })).toBe(true);
    expect(hasCapturedPayment({ payment: { status: "completed" } })).toBe(true);
  });

  it("does NOT trust a bare top-level paymentStatus (not create-value-constrained)", () => {
    // A forged "completed"/"paid" at create is a client label: the nested
    // status is pending-only at create, the bare spelling is not. Bare
    // alone must never read as a capture.
    expect(hasCapturedPayment({ paymentStatus: "completed" })).toBe(false);
    expect(hasCapturedPayment({ paymentStatus: "paid" })).toBe(false);
    expect(hasCapturedPayment({ payment: { status: "pending" }, paymentStatus: "completed" })).toBe(false);
    expect(hasCapturedPayment({ payment: { status: "failed" }, paymentStatus: " Paid " })).toBe(false);
  });

  it("sees a positive captured amount on any spelling", () => {
    expect(hasCapturedPayment({ capturedAmountPaise: 10_900 })).toBe(true);
    expect(hasCapturedPayment({ capturedAmountPaise: "10900", payment: { status: "pending" } })).toBe(true);
    expect(hasCapturedPayment({ "payment.capturedAmountPaise": 5 })).toBe(true);
    expect(hasCapturedPayment({ payment: { capturedAmountPaise: 5 } })).toBe(true);
  });

  it("stays false for pending/failed/authorized-only and empty amounts", () => {
    expect(hasCapturedPayment({ payment: { status: "pending" }, paymentStatus: "pending" })).toBe(false);
    expect(hasCapturedPayment({ payment: { status: "authorized" }, paymentStatus: "failed" })).toBe(false);
    expect(hasCapturedPayment({ capturedAmountPaise: 0, paymentStatus: "pending" })).toBe(false);
    expect(hasCapturedPayment({ capturedAmountPaise: "n/a", paymentStatus: "pending" })).toBe(false);
    expect(hasCapturedPayment({})).toBe(false);
  });

  it("admits a split-field legacy paid order at dispatch and blocks its expiry", () => {
    const legacyPaid = {
      customerId: "cust_1",
      status: { code: "PLACED" },
      payment: { method: "upi", status: "pending" },
      "payment.status": "completed",
    };
    expect(() => assertOnlineOrderPaid(legacyPaid)).not.toThrow();
    expect(isUnsafeToExpire(legacyPaid)).toBe(true);
  });

  it("refuses a bare-paymentStatus-only order at dispatch and lets it expire", () => {
    const forged = {
      customerId: "cust_1",
      status: { code: "PLACED" },
      payment: { method: "upi", status: "pending" },
      paymentStatus: "completed",
    };
    expect(() => assertOnlineOrderPaid(forged)).toThrowError(/server-confirmed payment/i);
    expect(isUnsafeToExpire(forged)).toBe(false);
  });
});

describe("payment-attempt marker TTL", () => {
  const now = 1_800_000_000_000;
  const marker = (startedAt: unknown, status: unknown = "verifying") => ({
    paymentAttempt: { status, startedAt },
  });

  it("is live inside [0, TTL) and dead at/after TTL", () => {
    expect(hasLivePaymentAttempt(marker(now), now)).toBe(true);
    expect(hasLivePaymentAttempt(marker(now - PAYMENT_ATTEMPT_MARKER_TTL_MS + 1), now)).toBe(true);
    expect(hasLivePaymentAttempt(marker(now - PAYMENT_ATTEMPT_MARKER_TTL_MS), now)).toBe(false);
    expect(hasLivePaymentAttempt(marker(now - PAYMENT_ATTEMPT_MARKER_TTL_MS - 1), now)).toBe(false);
  });

  it("does not stay live forever for future-dated stamps", () => {
    expect(hasLivePaymentAttempt(marker(now + 5_000), now)).toBe(false);
    expect(hasLivePaymentAttempt(marker(now + 365 * 24 * 3600_000), now)).toBe(false);
  });

  it("reads legacy Timestamp-shaped and numeric-string stamps", () => {
    const seconds = Math.floor(now / 1000);
    expect(hasLivePaymentAttempt(marker({ seconds, nanoseconds: 0 }), now)).toBe(true);
    expect(hasLivePaymentAttempt(marker({ seconds: seconds - 3600, nanoseconds: 0 }), now)).toBe(false);
    expect(hasLivePaymentAttempt(marker({ toMillis: () => now - 1_000 }), now)).toBe(true);
    expect(hasLivePaymentAttempt(marker(String(now - 1_000)), now)).toBe(true);
    expect(hasLivePaymentAttempt(marker(now), now)).toBe(true);
    expect(hasLivePaymentAttempt(marker(now - 1_000, "settled"), now)).toBe(false);
  });

  it("CAS-clears a Timestamp-stamped marker only on identity match", async () => {
    const startedAtMs = now - 60_000;
    const doc: any = {
      paymentAttempt: {
        status: "verifying",
        startedAt: { seconds: startedAtMs / 1000, nanoseconds: 0 },
        razorpayPaymentId: "pay_ts",
      },
    };
    const ref: any = {
      get: async () => ({ exists: true, data: () => doc }),
      set: async (patch: any) => {
        doc.paymentAttempt = patch.paymentAttempt;
      },
    };

    // Wrong startedAt: stored marker is left exactly as-is.
    expect(
      await clearPaymentVerificationInFlight(ref, "CAPTURE_NOT_CONFIRMED", {
        razorpayPaymentId: "pay_ts",
        startedAt: startedAtMs + 1,
      })
    ).toBe(false);
    expect(doc.paymentAttempt.status).toBe("verifying");

    // Matching numeric identity settles the Timestamp-stamped marker.
    expect(
      await clearPaymentVerificationInFlight(ref, "CAPTURE_NOT_CONFIRMED", {
        razorpayPaymentId: "pay_ts",
        startedAt: startedAtMs,
      })
    ).toBe(true);
    expect(doc.paymentAttempt.status).toBe("settled");
  });

  it("refuses a release with no attempt identity, so a concurrent verify keeps its marker", async () => {
    const doc: any = {
      paymentAttempt: {
        status: "verifying",
        startedAt: now - 1_000,
        razorpayPaymentId: "pay_concurrent",
      },
    };
    const ref: any = {
      get: async () => ({ exists: true, data: () => doc }),
      set: async (patch: any) => {
        doc.paymentAttempt = patch.paymentAttempt;
      },
    };

    // null / undefined / empty fields cannot fence which attempt is released.
    expect(await clearPaymentVerificationInFlight(ref, "CAPTURE_NOT_CONFIRMED")).toBe(false);
    expect(await clearPaymentVerificationInFlight(ref, "CAPTURE_NOT_CONFIRMED", null)).toBe(false);
    expect(
      await clearPaymentVerificationInFlight(ref, "CAPTURE_NOT_CONFIRMED", {
        razorpayPaymentId: "   ",
        startedAt: 0,
      })
    ).toBe(false);
    expect(doc.paymentAttempt).toMatchObject({
      status: "verifying",
      razorpayPaymentId: "pay_concurrent",
    });

    // A real identity still settles it.
    expect(
      await clearPaymentVerificationInFlight(ref, "CAPTURE_NOT_CONFIRMED", {
        razorpayPaymentId: "pay_concurrent",
      })
    ).toBe(true);
    expect(doc.paymentAttempt.status).toBe("settled");
  });
});
