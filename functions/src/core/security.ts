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
  // Fail closed on empty material: a missing credential/proof/hash must never
  // compare equal to another missing one ("" === "" is a classic auth bypass
  // when an upstream guard forgets to reject empty input).
  if (a.length === 0 || b.length === 0) {
    return false;
  }
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Computes SHA256 HMAC.
 *
 * Fail-closed on misconfiguration: Node happily HMACs with an EMPTY key, and
 * anyone can reproduce that digest — so an unset/blank secret must throw here
 * rather than mint forgeable signatures. (The verify* helpers below return
 * false on blank secrets before reaching this; direct callers that mint
 * proofs fail loudly instead of silently signing with a known key.)
 */
export function computeHmacSha256(payload: string, secret: string): string {
  if (typeof payload !== "string") {
    throw new TypeError("computeHmacSha256: payload must be a string");
  }
  if (typeof secret !== "string" || secret.trim().length === 0) {
    throw new Error(
      "FATAL: HMAC secret is unset/blank — refusing to sign with an empty key"
    );
  }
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
  // Type guards first: malformed (non-string) runtime input fails closed as
  // `false`, never as a thrown TypeError from the HMAC layer.
  if (
    typeof orderId !== "string" || typeof paymentId !== "string" ||
    typeof signature !== "string" || typeof secret !== "string" ||
    !orderId || !paymentId || !signature || secret.trim().length === 0
  ) {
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
  if (
    typeof rawBody !== "string" || typeof signature !== "string" ||
    typeof secret !== "string" ||
    !rawBody || !signature || secret.trim().length === 0
  ) {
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
  if (
    typeof rawBody !== "string" || typeof signature !== "string" ||
    typeof secret !== "string" ||
    !rawBody || !signature || secret.trim().length === 0
  ) {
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
  if (!dedicated || dedicated.trim().length === 0) {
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
 *
 * W34-R5-F3: Firestore also reserves the `__.*__` shape for its own document
 * ids, and a webhook-supplied value such as `__NEFT__` passes the character
 * class while still failing the write. Refuse it here, where the caller can
 * park/handle it, instead of letting it become a 500 inside a transaction.
 */
const SAFE_DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RESERVED_DOC_ID = /^__.*__$/;

export function isSafeDocId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SAFE_DOC_ID.test(value) &&
    !RESERVED_DOC_ID.test(value)
  );
}


