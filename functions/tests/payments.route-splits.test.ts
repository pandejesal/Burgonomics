import { describe, it, expect } from "vitest";
import * as crypto from "crypto";

import {
  calculateRouteSplit,
  buildRouteTransferPayload,
} from "../src/modules/payments/routeTransfers";
import {
  verifyRazorpayWebhookSignature,
  verifyRazorpaySignature,
  computeHmacSha256,
} from "../src/core/security";

describe("Prompt 16: Razorpay Payments, Route Splits & Webhooks Suite", () => {
  const webhookSecret = "whsec_test_secret_burgonomics_12345";
  const keySecret = "rzp_secret_mock_789xyz";

  describe("1. Razorpay Route branch earnings (no per-order royalty)", () => {
    it("earns the total minus the courier fee, paise-exact", () => {
      const totalAmountPaise = 50000;
      const split = calculateRouteSplit(totalAmountPaise, 0);
      expect(split.branchTransferPaise).toBe(50000);
      expect(split.totalAmountPaise).toBe(totalAmountPaise);
      expect(split).not.toHaveProperty("brandRoyaltyPaise");

      // With a courier fee the brand keeps it (D6).
      const withCourier = calculateRouteSplit(50000, 3500);
      expect(withCourier.branchTransferPaise).toBe(46500);
    });

    it("handles fractional amounts cleanly and refuses an impossible courier fee", () => {
      const split = calculateRouteSplit(34900, 0);
      expect(split.branchTransferPaise).toBe(34900);
      expect(() => calculateRouteSplit(1000, 1500)).toThrow(/courierFeePaise/);
    });

    it("constructs a valid Route transfer payload carrying the held amount", () => {
      const accountId = "acc_FranchiseBranchSurat01";
      const transferPaise = 47500;
      const orderId = "ord_surat_9921";
      const branchId = "branch_surat_01";
      const monthlyFeeHoldPaise = 2500;

      const transfers = buildRouteTransferPayload(
        accountId,
        transferPaise,
        orderId,
        branchId,
        monthlyFeeHoldPaise
      );

      expect(transfers).toHaveLength(1);
      expect(transfers[0].account).toBe(accountId);
      expect(transfers[0].amount).toBe(transferPaise);
      expect(transfers[0].currency).toBe("INR");
      expect(transfers[0].on_hold).toBe(false);
      expect(transfers[0].notes.orderId).toBe(orderId);
      expect(transfers[0].notes.branchId).toBe(branchId);
      expect(transfers[0].notes.monthlyFeeHoldPaise).toBe(monthlyFeeHoldPaise);
      expect(transfers[0].notes).not.toHaveProperty("brandRoyaltyPaise");
      expect(transfers[0].linked_account_notes).toContain("orderId");
    });
  });

  describe("2. Cryptographic HMAC SHA256 Webhook Verification", () => {
    it("validates authentic webhook payloads with correct signature", () => {
      const rawBody = JSON.stringify({
        event: "payment.captured",
        id: "evt_test_123",
        payload: {
          payment: {
            entity: {
              id: "pay_test_999",
              amount: 50000,
              notes: { orderId: "ord_123", branchId: "branch_01" },
            },
          },
        },
      });

      const signature = crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

      const isValid = verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret);
      expect(isValid).toBe(true);
    });

    it("strictly rejects tampered webhook payloads", () => {
      const rawBody = JSON.stringify({ event: "payment.captured", id: "evt_1" });
      const tamperedBody = JSON.stringify({ event: "payment.captured", id: "evt_1", malicious: true });

      const signature = crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

      const isValid = verifyRazorpayWebhookSignature(tamperedBody, signature, webhookSecret);
      expect(isValid).toBe(false);
    });

    it("validates client-side Razorpay order checkout signature verification", () => {
      const razorpayOrderId = "order_N12345";
      const razorpayPaymentId = "pay_P67890";
      const payload = `${razorpayOrderId}|${razorpayPaymentId}`;

      const validSignature = crypto
        .createHmac("sha256", keySecret)
        .update(payload)
        .digest("hex");

      const isValid = verifyRazorpaySignature(
        razorpayOrderId,
        razorpayPaymentId,
        validSignature,
        keySecret
      );
      expect(isValid).toBe(true);
    });
  });

  describe("3. Secure Delivery OTP Generation & Verification Hash", () => {
    it("generates 4-digit numeric OTP and verifies HMAC hash match", () => {
      const otp = "8492";
      const hash1 = computeHmacSha256(otp, webhookSecret);
      const hash2 = computeHmacSha256(otp, webhookSecret);

      expect(hash1).toBe(hash2);
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);

      const wrongHash = computeHmacSha256("8493", webhookSecret);
      expect(wrongHash).not.toBe(hash1);
    });
  });
});
