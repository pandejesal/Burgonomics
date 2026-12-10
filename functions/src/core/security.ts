import * as crypto from "crypto";

/**
 * Timing-safe string equality comparison to prevent timing attacks.
 *
 * Length mismatch must not short-circuit: returning early leaks the expected
 * secret's length to a timing observer. Hash both sides to a fixed 32-byte
 * digest first, then compare — equal length by construction, constant time.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Computes SHA256 HMAC.
 */
export function computeHmacSha256(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Timing-safe Razorpay payment signature verification.
 */
export function verifyRazorpaySignature(
  orderId: string,
  paymentId: string,
  signature: string,
  secret: string
): boolean {
  if (!orderId || !paymentId || !signature || !secret) {
    return false;
  }
  const expectedSignature = computeHmacSha256(`${orderId}|${paymentId}`, secret);
  return timingSafeEqual(expectedSignature, signature);
}

/**
 * Timing-safe Razorpay Webhook signature verification.
 */
export function verifyRazorpayWebhookSignature(
  rawBody: string,
  signature: string,
  secret: string
): boolean {
  if (!rawBody || !signature || !secret) {
    return false;
  }
  const expectedSignature = computeHmacSha256(rawBody, secret);
  return timingSafeEqual(expectedSignature, signature);
}

/**
 * Timing-safe Porter webhook signature verification.
 */
export function verifyPorterWebhookSignature(
  rawBody: string,
  signature: string,
  secret: string
): boolean {
  if (!rawBody || !signature || !secret) {
    return false;
  }
  const expectedSignature = computeHmacSha256(rawBody, secret);
  return timingSafeEqual(expectedSignature, signature);
}

/**
 * Dedicated HMAC secret for delivery OTP hashes — FAIL-CLOSED (H-M24/C4/M16).
 * Throws when OTP_HMAC_SECRET is unset/empty. The Razorpay webhook secret is
 * NEVER reused: sharing one secret across OTPs and webhooks means a webhook
 * rotation invalidates outstanding OTPs (or a leaked OTP hash weakens webhook
 * trust). Set OTP_HMAC_SECRET before going live; see functions/.env.example.
 */
export function getOtpHmacSecret(): string {
  const dedicated = process.env.OTP_HMAC_SECRET;
  if (!dedicated) {
    throw new Error(
      "FATAL: OTP_HMAC_SECRET is unset — set a dedicated OTP HMAC secret in " +
        "functions/.env. The Razorpay webhook secret is never reused for OTPs."
    );
  }
  return dedicated;
}

/**
 * Fail-closed document-id guard for webhook-derived identifiers. Firestore
 * doc ids containing `/` (or empty ids) throw or path-escape at write time —
 * a crafted `notes.orderId` / `request_id` would 500-retry-storm or fork
 * orphan docs. Callers reject (never coerce) on false.
 */
const SAFE_DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function isSafeDocId(value: unknown): value is string {
  return typeof value === "string" && SAFE_DOC_ID.test(value);
}


