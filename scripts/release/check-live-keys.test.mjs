import test from "node:test";
import assert from "node:assert/strict";
import { validateLiveKeys } from "./check-live-keys.mjs";

const valid = {
  RAZORPAY_KEY_ID: "rzp_live_ABC123xyz",
  RAZORPAY_KEY_SECRET: "live-secret-value",
  RAZORPAY_WEBHOOK_SECRET: "live-webhook-secret",
};

test("validateLiveKeys accepts live canonical keys", () => {
  const result = validateLiveKeys(valid);
  assert.deepEqual(result.problems, []);
  assert.equal(result.values.RAZORPAY_KEY_ID, valid.RAZORPAY_KEY_ID);
});

test("validateLiveKeys accepts RZP_LIVE_* aliases when canonical names are absent", () => {
  const result = validateLiveKeys({
    RZP_LIVE_KEY_ID: "rzp_live_Alias123",
    RZP_LIVE_KEY_SECRET: "aliased-secret",
    RZP_LIVE_WEBHOOK_SECRET: "aliased-webhook",
  });
  assert.deepEqual(result.problems, []);
});

test("canonical keys win over aliases without printing values", () => {
  const result = validateLiveKeys({
    ...valid,
    RZP_LIVE_KEY_ID: "rzp_test_alias",
  });
  assert.deepEqual(result.problems, []);
  assert.equal(result.values.RAZORPAY_KEY_ID, valid.RAZORPAY_KEY_ID);
});

test("missing keys fail closed by name", () => {
  const result = validateLiveKeys({});
  assert.equal(result.problems.length, 3);
  assert.ok(result.problems.some((p) => p.includes("RAZORPAY_KEY_ID is absent")));
  assert.ok(result.problems.some((p) => p.includes("RAZORPAY_KEY_SECRET is absent")));
  assert.ok(result.problems.some((p) => p.includes("RAZORPAY_WEBHOOK_SECRET is absent")));
});

test("test keys, bare prefixes and malformed key ids are refused", () => {
  for (const key of [
    "rzp_test_12345678",
    "rzp_live_",
    "rzp_live_bad-dash",
    "rzp_live_has space",
    "live_without_prefix",
  ]) {
    const result = validateLiveKeys({ ...valid, RAZORPAY_KEY_ID: key });
    assert.ok(
      result.problems.some((p) => p.includes("RAZORPAY_KEY_ID is not a live key")),
      key,
    );
  }
});

test("mock/placeholder and implausibly short secrets fail without echoing values", () => {
  const mock = validateLiveKeys({ ...valid, RAZORPAY_KEY_SECRET: "changeme-live-secret" });
  assert.ok(mock.problems.some((p) => p.includes("RAZORPAY_KEY_SECRET looks like a mock")));
  assert.ok(!mock.problems.join("\n").includes("changeme-live-secret"));

  const short = validateLiveKeys({ ...valid, RAZORPAY_WEBHOOK_SECRET: "zz9" });
  assert.ok(short.problems.some((p) => p.includes("plausibly short")));
  assert.ok(!short.problems.join("\n").includes("zz9"));
});
