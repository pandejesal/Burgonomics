import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Review-5 finding 1: schedulers used to bypass the HTTP-only production-key
 * guard, so an ambiguous BURGONOMICS_ENV + MOCK_PETPOOJA_POS could reach the
 * Petpooja/KOT mock branches. Every onSchedule handler must now call the shared
 * guard, which re-checks deploymentEnv() and the once-only key assertion.
 */

const ENV_KEYS = [
  "BURGONOMICS_ENV",
  "NODE_ENV",
  "VITEST",
  "MOCK_PAYMENT_GATEWAY",
  "MOCK_PORTER_DISPATCH",
  "MOCK_PETPOOJA_POS",
  "MOCK_BORZO_DISPATCH",
  "MOCK_SHADOWFAX_DISPATCH",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "OTP_HMAC_SECRET",
  "PETPOOJA_ENABLED",
  "PETPOOJA_APP_KEY",
  "PETPOOJA_APP_SECRET",
  "PETPOOJA_ACCESS_TOKEN",
  "PETPOOJA_WEBHOOK_SECRET",
  "BORZO_ENABLED",
  "SHADOWFAX_ENABLED",
  "PORTER_ENABLED",
  "ALLOW_STAGING_MOCKS",
  "BRANCH_SECRETS_STRICT",
  "GCLOUD_PROJECT",
];

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  // The real Vitest runner sets this; pin it so dotenv never leaks a local
  // functions/.env into the case.
  process.env.VITEST = "true";
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.resetModules();
});

async function loadGuard() {
  return await import("../src/config/runtimeGuard");
}

describe("shared scheduler runtime guard", () => {
  it("refuses an ambiguous env with a mock flag BEFORE any handler write", async () => {
    process.env.MOCK_PETPOOJA_POS = "true";
    const { assertScheduledRuntime } = await loadGuard();
    expect(() => assertScheduledRuntime()).toThrow(/BURGONOMICS_ENV/);
  });

  it("also refuses an invalid declaration even with every mock off", async () => {
    process.env.BURGONOMICS_ENV = "not-an-env";
    const { assertScheduledRuntime } = await loadGuard();
    expect(() => assertScheduledRuntime()).toThrow(/BURGONOMICS_ENV/);
  });

  it("proceeds in a fully configured declared-production process", async () => {
    process.env.BURGONOMICS_ENV = "production";
    process.env.RAZORPAY_KEY_ID = "rzp_live_unit_only";
    process.env.RAZORPAY_KEY_SECRET = "live_unit_secret";
    process.env.RAZORPAY_WEBHOOK_SECRET = "live_unit_webhook";
    process.env.OTP_HMAC_SECRET = "live_unit_otp";
    process.env.PETPOOJA_ENABLED = "false";
    process.env.BORZO_ENABLED = "false";
    process.env.SHADOWFAX_ENABLED = "false";
    process.env.PORTER_ENABLED = "false";
    // SEC-11: production must have retired the legacy branches credential read.
    process.env.BRANCH_SECRETS_STRICT = "true";
    // Declared production now also refuses an undeterminable project identity.
    process.env.GCLOUD_PROJECT = "unit-project";
    const { assertScheduledRuntime } = await loadGuard();
    expect(() => assertScheduledRuntime()).not.toThrow();
  });

  it("refuses declared production that never retired the legacy branch secrets", async () => {
    process.env.BURGONOMICS_ENV = "production";
    process.env.RAZORPAY_KEY_ID = "rzp_live_unit_only";
    process.env.RAZORPAY_KEY_SECRET = "live_unit_secret";
    process.env.RAZORPAY_WEBHOOK_SECRET = "live_unit_webhook";
    process.env.OTP_HMAC_SECRET = "live_unit_otp";
    process.env.PETPOOJA_ENABLED = "false";
    process.env.BORZO_ENABLED = "false";
    process.env.SHADOWFAX_ENABLED = "false";
    process.env.PORTER_ENABLED = "false";
    process.env.GCLOUD_PROJECT = "unit-project";
    const { assertScheduledRuntime } = await loadGuard();
    expect(() => assertScheduledRuntime()).toThrow(/BRANCH_SECRETS_STRICT/);
  });

  it("keeps refusing after a failed assert (latch never falls open)", async () => {
    const { assertScheduledRuntime, enforceProductionKeysOnce } =
      await loadGuard();
    expect(() => enforceProductionKeysOnce()).toThrow(/BURGONOMICS_ENV/);
    expect(() => assertScheduledRuntime()).toThrow(/BURGONOMICS_ENV/);
  });
});

describe("every scheduled export is wired to the guard", () => {
  const source = readFileSync(resolve(process.cwd(), "src/index.ts"), "utf8");
  const schedulerSection = source.slice(source.indexOf("6. CLOUD SCHEDULERS"));

  it("has one guard for each of the 25 onSchedule exports", () => {
    const exports = [
      ...schedulerSection.matchAll(/export const \w+ = onSchedule\(/g),
    ];
    expect(exports.length).toBe(25);
    const guards = [
      ...schedulerSection.matchAll(/assertScheduledRuntime\(\);/g),
    ];
    expect(guards.length).toBe(exports.length);
  });

  it("calls the guard as the FIRST statement of every handler", () => {
    const handlers = [
      ...schedulerSection.matchAll(/  async \(\) => \{\r?\n\s*([^\r\n]+)/g),
    ];
    expect(handlers.length).toBe(25);
    for (const handler of handlers) {
      expect(handler[1].trim()).toBe("assertScheduledRuntime();");
    }
  });
});
