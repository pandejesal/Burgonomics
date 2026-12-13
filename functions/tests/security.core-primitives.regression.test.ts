import { describe, it, expect, afterEach } from "vitest";
import {
  timingSafeEqual,
  computeHmacSha256,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
  verifyPorterWebhookSignature,
  getOtpHmacSecret,
} from "../src/core/security";

// Regression: security.ts fail-open primitives.
//  1. timingSafeEqual("", "") was true — empty credential material compared
//     equal. Must fail closed.
//  2. computeHmacSha256 signed happily with an empty key (anyone can forge
//     that digest) and getOtpHmacSecret accepted whitespace-only secrets.
//     Blank secrets must throw (mint path) / return false (verify path).

const SECRET = "regression-test-secret-not-empty";

describe("timingSafeEqual fail-closed on empty material", () => {
  it("empty vs empty is false, not an auth bypass", () => {
    expect(timingSafeEqual("", "")).toBe(false);
  });

  it("empty on either side is false", () => {
    expect(timingSafeEqual("", "x")).toBe(false);
    expect(timingSafeEqual("x", "")).toBe(false);
  });

  it("non-empty equality semantics unchanged", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("abcd", "abc")).toBe(false);
  });

  it("non-string runtime input is false", () => {
    expect(timingSafeEqual(undefined as unknown as string, "x")).toBe(false);
    expect(timingSafeEqual("x", null as unknown as string)).toBe(false);
  });
});

describe("computeHmacSha256 refuses blank keys", () => {
  it("matches the well-known HMAC-SHA256 test vector", () => {
    expect(
      computeHmacSha256("The quick brown fox jumps over the lazy dog", "key")
    ).toBe("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });

  it("throws on empty / whitespace-only / non-string secret instead of signing with a forgeable key", () => {
    expect(() => computeHmacSha256("payload", "")).toThrow(/HMAC secret is unset/);
    expect(() => computeHmacSha256("payload", "   ")).toThrow(/HMAC secret is unset/);
    expect(() =>
      computeHmacSha256("payload", undefined as unknown as string)
    ).toThrow(/HMAC secret is unset/);
  });

  it("throws on non-string payload", () => {
    expect(() =>
      computeHmacSha256(undefined as unknown as string, SECRET)
    ).toThrow(TypeError);
  });
});

describe("verify* helpers fail closed (false, never throw) on blank/malformed input", () => {
  it("Razorpay payment signature: valid passes, blank secret denies", () => {
    const sig = computeHmacSha256("order_1|pay_1", SECRET);
    expect(verifyRazorpaySignature("order_1", "pay_1", sig, SECRET)).toBe(true);
    expect(verifyRazorpaySignature("order_1", "pay_1", sig, "")).toBe(false);
    expect(verifyRazorpaySignature("order_1", "pay_1", sig, "   ")).toBe(false);
    expect(verifyRazorpaySignature("order_1", "pay_1", "", SECRET)).toBe(false);
    expect(
      verifyRazorpaySignature("order_1", "pay_1", 42 as unknown as string, SECRET)
    ).toBe(false);
  });

  it("Razorpay/Porter webhook signatures: valid passes, blank secret denies", () => {
    const body = '{"event":"test"}';
    const sig = computeHmacSha256(body, SECRET);
    expect(verifyRazorpayWebhookSignature(body, sig, SECRET)).toBe(true);
    expect(verifyRazorpayWebhookSignature(body, sig, "")).toBe(false);
    expect(verifyRazorpayWebhookSignature(body, "forged", SECRET)).toBe(false);
    expect(
      verifyRazorpayWebhookSignature({} as unknown as string, sig, SECRET)
    ).toBe(false);
    expect(verifyPorterWebhookSignature(body, sig, SECRET)).toBe(true);
    expect(verifyPorterWebhookSignature(body, sig, "  ")).toBe(false);
    expect(verifyPorterWebhookSignature("", sig, SECRET)).toBe(false);
  });
});

describe("getOtpHmacSecret rejects blank env values", () => {
  const prev = process.env.OTP_HMAC_SECRET;
  afterEach(() => {
    if (prev === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prev;
  });

  it("unset throws", () => {
    delete process.env.OTP_HMAC_SECRET;
    expect(() => getOtpHmacSecret()).toThrow(/OTP_HMAC_SECRET is unset/);
  });

  it("whitespace-only throws (was accepted as a 'secret')", () => {
    process.env.OTP_HMAC_SECRET = "   ";
    expect(() => getOtpHmacSecret()).toThrow(/OTP_HMAC_SECRET is unset/);
  });

  it("a real secret is returned verbatim", () => {
    process.env.OTP_HMAC_SECRET = SECRET;
    expect(getOtpHmacSecret()).toBe(SECRET);
  });
});
