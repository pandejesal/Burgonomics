import { describe, it, expect, vi } from "vitest";
import * as crypto from "crypto";
import { verifyRazorpaySignature, computeHmacSha256 } from "../src/core/security";
import { generateDeliveryOtp } from "../src/modules/porter/porter.service";

// porter.service imports the Firestore singleton at module scope. This suite
// only exercises its pure OTP generator, so keep that import offline.
vi.mock("firebase-admin", () => {
  const firestoreFn: any = vi.fn(() => ({}));
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

describe("Functions Backend — Webhooks, Signatures & Crypto OTP Hardening", () => {
  const testSecret = "sec_test_mock_webhook_secret_9988";

  it("verifies Razorpay payment signature correctly with valid secret", () => {
    const orderId = "order_rzp_987123";
    const paymentId = "pay_rzp_654321";
    const payload = `${orderId}|${paymentId}`;
    const validSignature = crypto.createHmac("sha256", testSecret).update(payload).digest("hex");

    const isValid = verifyRazorpaySignature(orderId, paymentId, validSignature, testSecret);
    expect(isValid).toBe(true);
  });

  it("strictly rejects forged or tampered Razorpay signatures", () => {
    const orderId = "order_rzp_987123";
    const paymentId = "pay_rzp_654321";
    const forgedSignature = "0000000000000000000000000000000000000000000000000000000000000000";

    const isValid = verifyRazorpaySignature(orderId, paymentId, forgedSignature, testSecret);
    expect(isValid).toBe(false);
  });

  it("computes reproducible and secure HMAC-SHA256 hashes for delivery OTP verification", () => {
    const otp = "5849";
    const hash1 = computeHmacSha256(otp, testSecret);
    const hash2 = computeHmacSha256(otp, testSecret);

    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[a-f0-9]{64}$/);

    const wrongOtp = "5848";
    const wrongHash = computeHmacSha256(wrongOtp, testSecret);
    expect(wrongHash).not.toBe(hash1);
  });

  it("safely generates a 4-digit numeric OTP in the range 1000..9999", () => {
    for (let i = 0; i < 50; i++) {
      const otp = generateDeliveryOtp();
      expect(otp).toMatch(/^\d{4}$/);
      const value = Number(otp);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(1000);
      expect(value).toBeLessThanOrEqual(9999);
    }
  });
});
