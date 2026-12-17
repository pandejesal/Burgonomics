import { describe, it, expect, vi, afterEach } from "vitest";

/**
 * Petpooja inbound blackout guard (contract fix, same class as F2):
 *
 * `verifyPetpoojaAuth` denies EVERY inbound Petpooja callback with 401 while
 * `config.petpooja.webhookSecret` (PETPOOJA_WEBHOOK_SECRET) is empty — so a
 * declared production/staging boot with Petpooja enabled but the inbound
 * token absent buys a silent inbound POS blackout (status callbacks, stock
 * pushes and menu syncs all 401, orders freeze mid-flight). The boot guard
 * must refuse that deployment loudly instead, exactly like the Borzo /
 * Shadowfax callback secrets already do.
 *
 * Semantics pinned here (mirroring DISPATCH_WEBHOOK_SECRETS through the
 * existing `integrationEnabledForSecret` gate):
 *   - required only when Petpooja is ENABLED (PETPOOJA_ENABLED=true/default);
 *   - enforced on the declared-production AND staging boot paths;
 *   - never required for a declared dev boot;
 *   - a whitespace-only value is not a secret.
 */

/** Core-path secrets with no off switch (payments + delivery OTP). */
const CORE: Record<string, string> = {
  // A determinable, non-sentinel project: declared staging/production boots
  // now refuse an undeterminable project identity, and these cases mean
  // "secrets only" — every pass below would otherwise die on the identity lock.
  GCLOUD_PROJECT: "unit-project",
  RAZORPAY_KEY_ID: "rzp_live_unit_only",
  RAZORPAY_KEY_SECRET: "unit-only",
  RAZORPAY_WEBHOOK_SECRET: "unit-only",
  OTP_HMAC_SECRET: "unit-only",
  PETPOOJA_ENABLED: "true",
  PETPOOJA_APP_KEY: "unit-only",
  PETPOOJA_APP_SECRET: "unit-only",
  PETPOOJA_ACCESS_TOKEN: "unit-only",
  // Dispatch providers stay out of the fan-out so they cannot widen the
  // missing-secret surface of these cases.
  PORTER_ENABLED: "false",
  BORZO_ENABLED: "false",
  SHADOWFAX_ENABLED: "false",
};

/** Every env key this suite touches; reset between cases so nothing leaks. */
const TOUCHED = [
  ...Object.keys(CORE),
  "PETPOOJA_WEBHOOK_SECRET",
  "PETPOOJA_ONLY",
  "PETPOOJA_MENU_URL",
  "PETPOOJA_ORDER_URL",
  "PETPOOJA_STOCK_URL",
  "PETPOOJA_CANCEL_URL",
  "PETPOOJA_CALLBACK_URL",
  "BRANCH_SECRETS_STRICT",
  "BURGONOMICS_ENV",
  "NODE_ENV",
];

async function inFreshEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (env: typeof import("../src/config/env")) => T
): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const key of TOUCHED) {
    previous[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(CORE)) process.env[key] = value;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  vi.resetModules();
  try {
    const env = await import("../src/config/env");
    return await fn(env);
  } finally {
    for (const key of TOUCHED) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

afterEach(() => {
  vi.resetModules();
});

describe("petpooja inbound secret: enabled production boot needs PETPOOJA_WEBHOOK_SECRET", () => {
  it("declared production + Petpooja enabled + outbound keys but no inbound secret -> refuses, naming it", async () => {
    await inFreshEnv(
      { BURGONOMICS_ENV: "production", PETPOOJA_WEBHOOK_SECRET: undefined },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_WEBHOOK_SECRET/);
      }
    );
  });

  it("declared production passes once the inbound secret is present", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "production",
        PETPOOJA_WEBHOOK_SECRET: "unit_pp_inbound_token",
        // Declared production also refuses the vendor's dev hosts, so the
        // test must name real endpoints the way the runbook does.
        PETPOOJA_MENU_URL: "https://pos.example.test/V1/menu",
        PETPOOJA_ORDER_URL: "https://pos.example.test/V1/order",
        PETPOOJA_CANCEL_URL: "https://pos.example.test/V1/cancel",
        PETPOOJA_CALLBACK_URL: "https://api.example.test/petpooja/webhook",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("staging (per-enabled) also refuses the enabled-but-tokenless Petpooja", async () => {
    await inFreshEnv(
      { BURGONOMICS_ENV: "staging", PETPOOJA_WEBHOOK_SECRET: undefined },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_WEBHOOK_SECRET/);
      }
    );
  });

  it("a whitespace-only inbound secret is not a secret", async () => {
    await inFreshEnv(
      { BURGONOMICS_ENV: "production", PETPOOJA_WEBHOOK_SECRET: "   " },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_WEBHOOK_SECRET/);
      }
    );
  });

  it("a whitespace-only outbound credential is unset, not a secret", async () => {
    await inFreshEnv(
      { BURGONOMICS_ENV: "production", PETPOOJA_APP_KEY: "   " },
      (env) => {
        expect(env.config.petpooja.appKey).toBe("");
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_APP_KEY/);
      }
    );
  });

  it("padded outbound credentials are trimmed at parse time and boot clean", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "production",
        PETPOOJA_WEBHOOK_SECRET: "unit_pp_inbound_token",
        PETPOOJA_APP_KEY: "  unit-only  ",
        PETPOOJA_APP_SECRET: "  unit-only  ",
        PETPOOJA_ACCESS_TOKEN: "  unit-only  ",
        PETPOOJA_MENU_URL: "https://pos.example.test/V1/menu",
        PETPOOJA_ORDER_URL: "https://pos.example.test/V1/order",
        PETPOOJA_CANCEL_URL: "https://pos.example.test/V1/cancel",
        PETPOOJA_CALLBACK_URL: "https://api.example.test/petpooja/webhook",
      },
      (env) => {
        expect(env.config.petpooja.appKey).toBe("unit-only");
        expect(env.config.petpooja.appSecret).toBe("unit-only");
        expect(env.config.petpooja.accessToken).toBe("unit-only");
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("a deliberately disabled Petpooja does not demand a token it can never use", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "production",
        PETPOOJA_ENABLED: "false",
        PETPOOJA_APP_KEY: undefined,
        PETPOOJA_APP_SECRET: undefined,
        PETPOOJA_ACCESS_TOKEN: undefined,
        PETPOOJA_WEBHOOK_SECRET: undefined,
      },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("a declared dev boot never demands the inbound secret", async () => {
    await inFreshEnv(
      { BURGONOMICS_ENV: "dev", PETPOOJA_WEBHOOK_SECRET: undefined },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });
});

describe("Petpooja-only production profile", () => {
  it("boots without Razorpay keys when Petpooja-only and fully configured", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "production",
        PETPOOJA_ONLY: "true",
        PETPOOJA_ENABLED: "true",
        PETPOOJA_WEBHOOK_SECRET: "unit_pp_inbound_token",
        PETPOOJA_MENU_URL:
          "https://pponlineordercb.petpooja.com/mapped_restaurant_menus",
        PETPOOJA_ORDER_URL: "https://pponlineordercb.petpooja.com/save_order",
        PETPOOJA_CANCEL_URL:
          "https://pponlineordercb.petpooja.com/update_order_status",
        PETPOOJA_CALLBACK_URL:
          "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook",
        RAZORPAY_KEY_ID: undefined,
        RAZORPAY_KEY_SECRET: undefined,
        RAZORPAY_WEBHOOK_SECRET: undefined,
        OTP_HMAC_SECRET: undefined,
        BRANCH_SECRETS_STRICT: "true",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("refuses Petpooja-only when Petpooja itself is disabled", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "production",
        PETPOOJA_ONLY: "true",
        PETPOOJA_ENABLED: "false",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_ONLY/);
      }
    );
  });
});
