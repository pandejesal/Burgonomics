import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Review-5 finding 5: staging mirrors production secrets, so a mock POS/rider/
 * gateway there is not harmless. Mocks are now banned by default; the escape
 * hatch is exact `ALLOW_STAGING_MOCKS=true` AND a non-production Firebase
 * project (burgonomics-prod is the live tenant per PRODUCTION_RUNBOOK.md).
 */

const CORE = {
  BURGONOMICS_ENV: "staging",
  VITEST: "true",
  GCLOUD_PROJECT: "burgonomics-7faa8",
  FIREBASE_PROJECT_ID: "burgonomics-7faa8",
  RAZORPAY_KEY_ID: "rzp_live_unit_only",
  RAZORPAY_KEY_SECRET: "live_unit_secret",
  RAZORPAY_WEBHOOK_SECRET: "live_unit_webhook",
  OTP_HMAC_SECRET: "live_unit_otp",
  PETPOOJA_ENABLED: "false",
  PORTER_ENABLED: "false",
  BORZO_ENABLED: "false",
  SHADOWFAX_ENABLED: "false",
  MOCK_PAYMENT_GATEWAY: undefined,
  MOCK_PETPOOJA_POS: undefined,
  MOCK_PORTER_DISPATCH: undefined,
  MOCK_BORZO_DISPATCH: undefined,
  MOCK_SHADOWFAX_DISPATCH: undefined,
  ALLOW_STAGING_MOCKS: undefined,
} as Record<string, string | undefined>;

async function inFreshEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (env: typeof import("../src/config/env")) => T
): Promise<T> {
  const keys = [...Object.keys(CORE), ...Object.keys(overrides)];
  const previous: Record<string, string | undefined> = {};
  for (const key of keys) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(CORE)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  try {
    return fn(await import("../src/config/env"));
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

afterEach(() => vi.resetModules());

describe("staging mock ban", () => {
  it("refuses a mock POS flag by default", async () => {
    await inFreshEnv({ MOCK_PETPOOJA_POS: "true" }, (env) => {
      expect(() => env.assertProductionKeys()).toThrow(/mock mode active in staging/);
    });
  });

  it("refuses mock payment and rider flags by default", async () => {
    await inFreshEnv(
      { MOCK_PAYMENT_GATEWAY: "true", MOCK_SHADOWFAX_DISPATCH: "true" },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/MOCK_PAYMENT_GATEWAY.*MOCK_SHADOWFAX_DISPATCH/);
      }
    );
  });

  it("allows mocks only with the exact flag on a non-production project", async () => {
    await inFreshEnv(
      {
        MOCK_PETPOOJA_POS: "true",
        MOCK_PAYMENT_GATEWAY: "true",
        ALLOW_STAGING_MOCKS: "true",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("ignores non-exact opt-in values", async () => {
    await inFreshEnv(
      { MOCK_PETPOOJA_POS: "true", ALLOW_STAGING_MOCKS: "1" },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/mock mode active in staging/);
      }
    );
  });

  it("never allows mocks on burgonomics-prod even when declared staging", async () => {
    await inFreshEnv(
      { MOCK_PETPOOJA_POS: "true", ALLOW_STAGING_MOCKS: "true", GCLOUD_PROJECT: "burgonomics-prod" },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/mock mode active in staging/);
      }
    );
  });

  it("does not let the staging escape weaken a declared production boot", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "production",
        MOCK_PETPOOJA_POS: "true",
        ALLOW_STAGING_MOCKS: "true",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/mock mode active in production/);
      }
    );
  });
});
