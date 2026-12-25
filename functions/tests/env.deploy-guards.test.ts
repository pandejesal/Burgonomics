import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Deploy guards in src/config/env.ts: every one of these must turn the suite
 * red when deleted. Each case builds a COMPLETE, otherwise-valid production
 * env and changes exactly one thing, so the assertion can only pass because
 * of the guard it names.
 *
 * config is captured at module load, so every case re-imports with
 * vi.resetModules() and this file's own env helper (it deletes every key it
 * touches first, and restores them afterwards, so no case inherits another's
 * production-shaped values).
 */

const PROD_BASE: Record<string, string | undefined> = {
  BURGONOMICS_ENV: "production",
  GCLOUD_PROJECT: "burgonomics-prod",
  FIREBASE_PROJECT_ID: "burgonomics-prod",
  RAZORPAY_KEY_ID: "rzp_live_unit_only",
  RAZORPAY_KEY_SECRET: "live_unit_secret",
  RAZORPAY_WEBHOOK_SECRET: "live_unit_webhook",
  OTP_HMAC_SECRET: "live_unit_otp",
  PETPOOJA_ENABLED: "true",
  PETPOOJA_APP_KEY: "live_pp_app_key",
  PETPOOJA_APP_SECRET: "live_pp_app_secret",
  PETPOOJA_ACCESS_TOKEN: "live_pp_access_token",
  PETPOOJA_WEBHOOK_SECRET: "live_pp_inbound",
  PETPOOJA_MENU_URL: "https://pponlineordercb.petpooja.com/mapped_restaurant_menus",
  PETPOOJA_ORDER_URL: "https://pponlineordercb.petpooja.com/save_order",
  PETPOOJA_CANCEL_URL: "https://pponlineordercb.petpooja.com/update_order_status",
  PETPOOJA_CALLBACK_URL:
    "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook",
  PORTER_ENABLED: "false",
  BORZO_ENABLED: "false",
  SHADOWFAX_ENABLED: "false",
  MOCK_PAYMENT_GATEWAY: undefined,
  MOCK_PORTER_DISPATCH: undefined,
  MOCK_PETPOOJA_POS: undefined,
  MOCK_BORZO_DISPATCH: undefined,
  MOCK_SHADOWFAX_DISPATCH: undefined,
  PETPOOJA_STOCK_PUSH_ENABLED: undefined,
  ALLOW_STAGING_MOCKS: undefined,
  RAZORPAYX_PAYOUTS_ENABLED: undefined,
  RAZORPAYX_PAYOUT_SCHEDULER_ENABLED: undefined,
  RAZORPAYX_KEY_ID: undefined,
  RAZORPAYX_KEY_SECRET: undefined,
  RAZORPAYX_WEBHOOK_SECRET: undefined,
  RAZORPAYX_ACCOUNT_NUMBER: undefined,
};

/** RazorpayX fields a payouts-enabled boot needs. */
const RAZORPAYX_LIVE = {
  RAZORPAYX_KEY_ID: "rzp_live_unit_only",
  RAZORPAYX_KEY_SECRET: "live_unit_secret",
  RAZORPAYX_WEBHOOK_SECRET: "live_unit_webhook",
  RAZORPAYX_ACCOUNT_NUMBER: "1234567890",
};

async function inFreshEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (env: typeof import("../src/config/env")) => T
): Promise<T> {
  const merged = { ...PROD_BASE, ...overrides };
  const keys = Object.keys(merged);
  const previous: Record<string, string | undefined> = {};
  for (const key of keys) {
    previous[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) process.env[key] = value;
  }

  vi.resetModules();
  try {
    return await fn(await import("../src/config/env"));
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

afterEach(() => vi.resetModules());

describe("production boot guards", () => {
  it("the complete live env is accepted (control)", async () => {
    await inFreshEnv({}, (env) => {
      expect(() => env.assertProductionKeys()).not.toThrow();
    });
  });

  it.each(["PETPOOJA_ORDER_URL", "PETPOOJA_CANCEL_URL"])(
    "refuses an enabled Petpooja with %s unset, naming it",
    async (key) => {
      await inFreshEnv({ [key]: undefined }, (env) => {
        expect(() => env.assertProductionKeys()).toThrow(new RegExp(key));
        expect(() => env.assertProductionKeys()).toThrow(/unset/);
      });
    }
  );

  it("does not require PETPOOJA_MENU_URL at boot: a dead menu pull must not gate KOT/cancel", async () => {
    await inFreshEnv({ PETPOOJA_MENU_URL: undefined }, (env) => {
      expect(env.config.petpooja.menuUrl).toBe("");
      expect(() => env.assertProductionKeys()).not.toThrow();
    });
  });

  it("still validates an explicitly configured PETPOOJA_MENU_URL at boot (http refused)", async () => {
    await inFreshEnv(
      { PETPOOJA_MENU_URL: "http://pos.example.test/V1/menu" },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_MENU_URL/);
        expect(() => env.assertProductionKeys()).toThrow(/https/);
      }
    );
  });

  it("does not require PETPOOJA_STOCK_URL: item stock push is vendor-managed", async () => {
    // Petpooja's integration consumes our stock webhook and toggles happen at
    // the POS, so we must not call update_item_stock. An empty stock URL is a
    // valid production configuration; the URL stays parsed for a future
    // approved endpoint only.
    await inFreshEnv({ PETPOOJA_STOCK_URL: undefined }, (env) => {
      expect(() => env.assertProductionKeys()).not.toThrow();
      expect(env.config.petpooja.stockPushEnabled).toBe(false);
    });
  });

  it("opts into the outbound stock push only on the exact string 'true'", async () => {
    await inFreshEnv({ PETPOOJA_STOCK_PUSH_ENABLED: "TRUE" }, (env) => {
      expect(env.config.petpooja.stockPushEnabled).toBe(false);
    });
    await inFreshEnv({ PETPOOJA_STOCK_PUSH_ENABLED: "true" }, (env) => {
      expect(env.config.petpooja.stockPushEnabled).toBe(true);
    });
  });

  it("refuses a production Petpooja URL pointing at the vendor's DEV host", async () => {
    await inFreshEnv(
      {
        PETPOOJA_MENU_URL:
          "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /PETPOOJA_MENU_URL points at Petpooja's DEV hosts/
        );
      }
    );
  });

  it("refuses a production Petpooja URL on the DEV host spelled in upper case", async () => {
    await inFreshEnv(
      {
        PETPOOJA_MENU_URL:
          "https://QLE1YY2YDC.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /PETPOOJA_MENU_URL points at Petpooja's DEV hosts/
        );
      }
    );
  });

  it.each([
    ["PETPOOJA_MENU_URL", "http://pos.example.test/V1/menu"],
    ["PETPOOJA_ORDER_URL", "https://user:pass@pos.example.test/V1/order"],
    ["PETPOOJA_CANCEL_URL", "not a url"],
    ["PETPOOJA_CALLBACK_URL", "http://api.example.test/petpooja/webhook"],
  ])("refuses a non-https/malformed production Petpooja URL: %s=%s", async (key, value) => {
    await inFreshEnv({ [key]: value }, (env) => {
      expect(() => env.assertProductionKeys()).toThrow(new RegExp(key));
      expect(() => env.assertProductionKeys()).toThrow(/https/);
    });
  });

  it("refuses burgonomics-prod declaring BURGONOMICS_ENV=staging", async () => {
    await inFreshEnv(
      { BURGONOMICS_ENV: "staging", GCLOUD_PROJECT: "burgonomics-prod" },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /burgonomics-prod declared BURGONOMICS_ENV=staging/
        );
      }
    );
  });

  it("refuses burgonomics-prod declaring BURGONOMICS_ENV=dev (dev-declaration hole)", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "dev",
        GCLOUD_PROJECT: "burgonomics-prod",
        FIREBASE_PROJECT_ID: "burgonomics-prod",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /burgonomics-prod declared BURGONOMICS_ENV=dev/
        );
      }
    );
  });

  it("still allows dev on a non-production project (control)", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "dev",
        GCLOUD_PROJECT: "burgonomics-7faa8",
        FIREBASE_PROJECT_ID: "burgonomics-7faa8",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("refuses the staging project declaring production", async () => {
    await inFreshEnv(
      { GCLOUD_PROJECT: "burgonomics-7faa8", FIREBASE_PROJECT_ID: "burgonomics-7faa8" },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /staging project burgonomics-7faa8 declared production/
        );
      }
    );
  });

  it("refuses a mock-like live secret, naming it", async () => {
    await inFreshEnv({ RAZORPAY_KEY_SECRET: "mock_secret" }, (env) => {
      expect(() => env.assertProductionKeys()).toThrow(/mock-like secrets in production/);
      expect(() => env.assertProductionKeys()).toThrow(/RAZORPAY_KEY_SECRET/);
    });
  });

  it.each([
    ["False", false],
    ["FALSE", false],
    ["0", false],
    ["no", false],
    ["off", false],
    [" false ", false],
    ["true", true],
    ["TRUE", true],
    ["1", true],
    ["yes", true],
    ["on", true],
    [undefined, true],
  ] as Array<[string | undefined, boolean]>)(
    "parses PETPOOJA_ENABLED=%j as enabled=%s (trim/lowercase; unset stays enabled)",
    async (raw, expected) => {
      await inFreshEnv({ PETPOOJA_ENABLED: raw }, (env) => {
        expect(env.config.petpooja.enabled).toBe(expected);
      });
    }
  );

  it("a 'False' spelling disables the bridge at boot: no Petpooja secrets demanded", async () => {
    await inFreshEnv(
      {
        PETPOOJA_ENABLED: "False",
        PETPOOJA_APP_KEY: undefined,
        PETPOOJA_APP_SECRET: undefined,
        PETPOOJA_ACCESS_TOKEN: undefined,
        PETPOOJA_WEBHOOK_SECRET: undefined,
      },
      (env) => {
        expect(env.config.petpooja.enabled).toBe(false);
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  it("refuses production on an unrecognized PETPOOJA_ENABLED value (fail closed)", async () => {
    await inFreshEnv({ PETPOOJA_ENABLED: "garbage" }, (env) => {
      expect(env.config.petpooja.enabled).toBe(false);
      expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_ENABLED/);
      expect(() => env.assertProductionKeys()).toThrow(/not a recognized boolean/);
    });
  });

  it.each(["PETPOOJA_APP_KEY", "PETPOOJA_APP_SECRET", "PETPOOJA_ACCESS_TOKEN"])(
    "refuses a whitespace-only Petpooja outbound credential: %s",
    async (key) => {
      await inFreshEnv({ [key]: "   " }, (env) => {
        expect(() => env.assertProductionKeys()).toThrow(new RegExp(key));
      });
    }
  );

  it("refuses production when the outbound stock push is enabled but PETPOOJA_STOCK_URL is unset", async () => {
    await inFreshEnv(
      { PETPOOJA_STOCK_PUSH_ENABLED: "true", PETPOOJA_STOCK_URL: undefined },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_STOCK_URL/);
        expect(() => env.assertProductionKeys()).toThrow(/unset/);
      }
    );
  });

  it("refuses production when an enabled stock push URL is not clean https", async () => {
    await inFreshEnv(
      {
        PETPOOJA_STOCK_PUSH_ENABLED: "true",
        PETPOOJA_STOCK_URL: "http://pos.example.test/V1/stock",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(/PETPOOJA_STOCK_URL/);
        expect(() => env.assertProductionKeys()).toThrow(/https/);
      }
    );
  });

  it("accepts a clean https stock URL when the outbound stock push is enabled (control)", async () => {
    await inFreshEnv(
      {
        PETPOOJA_STOCK_PUSH_ENABLED: "true",
        PETPOOJA_STOCK_URL: "https://pos.example.test/V1/stock",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });

  const NO_PROJECT_SOURCES: Record<string, string | undefined> = {
    GCLOUD_PROJECT: undefined,
    GOOGLE_CLOUD_PROJECT: undefined,
    FIREBASE_PROJECT_ID: undefined,
    FIREBASE_CONFIG: undefined,
    FIREBASE_SERVICE_ACCOUNT: undefined,
  };

  it("refuses burgonomics-prod declaring staging when identity comes only from the service account", async () => {
    await inFreshEnv(
      {
        ...NO_PROJECT_SOURCES,
        BURGONOMICS_ENV: "staging",
        FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
          project_id: "burgonomics-prod",
          client_email: "svc@burgonomics-prod.iam.gserviceaccount.com",
        }),
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /burgonomics-prod declared BURGONOMICS_ENV=staging/
        );
      }
    );
  });

  it("closes the dev-declaration hole for a service-account-only production identity", async () => {
    await inFreshEnv(
      {
        ...NO_PROJECT_SOURCES,
        BURGONOMICS_ENV: "dev",
        FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ project_id: "burgonomics-prod" }),
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /burgonomics-prod declared BURGONOMICS_ENV=dev/
        );
      }
    );
  });

  it("refuses burgonomics-prod declaring staging via GOOGLE_CLOUD_PROJECT alone", async () => {
    await inFreshEnv(
      {
        ...NO_PROJECT_SOURCES,
        BURGONOMICS_ENV: "staging",
        GOOGLE_CLOUD_PROJECT: "burgonomics-prod",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /burgonomics-prod declared BURGONOMICS_ENV=staging/
        );
      }
    );
  });

  it("refuses the staging project declaring production when identity comes only from FIREBASE_CONFIG", async () => {
    await inFreshEnv(
      {
        ...NO_PROJECT_SOURCES,
        FIREBASE_CONFIG: JSON.stringify({ projectId: "burgonomics-7faa8" }),
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /staging project burgonomics-7faa8 declared production/
        );
      }
    );
  });

  it.each(["production", "staging"])(
    "refuses a declared-%s boot when no project identity source is set",
    async (declared) => {
      await inFreshEnv(
        { ...NO_PROJECT_SOURCES, BURGONOMICS_ENV: declared },
        (env) => {
          expect(() => env.assertProductionKeys()).toThrow(
            /cannot determine the Firebase project id/
          );
        }
      );
    }
  );

  it("ignores a malformed FIREBASE_SERVICE_ACCOUNT without leaking its contents, other sources still lock", async () => {
    const leakMarker = "do-not-leak-this-value";
    let message = "";
    await inFreshEnv(
      {
        ...NO_PROJECT_SOURCES,
        GOOGLE_CLOUD_PROJECT: "unit-project",
        FIREBASE_SERVICE_ACCOUNT: `{"project_id":"${leakMarker}" trailing-garbage`,
      },
      (env) => {
        try {
          env.assertProductionKeys();
        } catch (e: any) {
          message = String(e?.message || e);
        }
        expect(env.config.firebase.projectId).toBe("unit-project");
      }
    );
    expect(message).not.toContain(leakMarker);
  });

  it("trims padded Petpooja outbound credentials at parse time", async () => {
    await inFreshEnv(
      {
        PETPOOJA_APP_KEY: "  live_pp_app_key  ",
        PETPOOJA_APP_SECRET: "  live_pp_app_secret  ",
        PETPOOJA_ACCESS_TOKEN: "  live_pp_access_token  ",
        PETPOOJA_WEBHOOK_SECRET: "  live_pp_inbound  ",
      },
      (env) => {
        expect(env.config.petpooja.appKey).toBe("live_pp_app_key");
        expect(env.config.petpooja.appSecret).toBe("live_pp_app_secret");
        expect(env.config.petpooja.accessToken).toBe("live_pp_access_token");
        expect(env.config.petpooja.webhookSecret).toBe("live_pp_inbound");
        expect(() => env.assertProductionKeys()).not.toThrow();
      }
    );
  });
});

describe("RazorpayX payout guards", () => {
  it("refuses the payout scheduler while payouts themselves are disabled", async () => {
    await inFreshEnv(
      {
        ...RAZORPAYX_LIVE,
        RAZORPAYX_PAYOUTS_ENABLED: "false",
        RAZORPAYX_PAYOUT_SCHEDULER_ENABLED: "true",
      },
      (env) => {
        expect(() => env.assertProductionKeys()).toThrow(
          /RAZORPAYX_PAYOUT_SCHEDULER_ENABLED is true while RAZORPAYX_PAYOUTS_ENABLED is false/
        );
      }
    );
  });

  it("assertPayoutsConfigured refuses a mock-like RazorpayX secret in production", async () => {
    await inFreshEnv(
      {
        ...RAZORPAYX_LIVE,
        RAZORPAYX_PAYOUTS_ENABLED: "true",
        RAZORPAYX_KEY_SECRET: "mock_secret",
      },
      (env) => {
        expect(() => env.assertPayoutsConfigured()).toThrow(
          /mock-like RazorpayX secrets in production/
        );
      }
    );
  });

  it("assertPayoutsConfigured refuses an rzp_test_* RazorpayX key in production", async () => {
    await inFreshEnv(
      {
        ...RAZORPAYX_LIVE,
        RAZORPAYX_PAYOUTS_ENABLED: "true",
        RAZORPAYX_KEY_ID: "rzp_test_unit_only",
      },
      (env) => {
        expect(() => env.assertPayoutsConfigured()).toThrow(
          /rzp_test_\* RazorpayX key in production/
        );
      }
    );
  });
});

describe("M11 non-prod Petpooja defaults", () => {
  it("defaults PETPOOJA_STOCK_URL to empty (never forbidden update_item_stock) and PETPOOJA_ORDER_URL to staging host qle1yy2ydc", async () => {
    await inFreshEnv(
      {
        BURGONOMICS_ENV: "staging",
        GCLOUD_PROJECT: "burgonomics-7faa8",
        FIREBASE_PROJECT_ID: "burgonomics-7faa8",
        PETPOOJA_ORDER_URL: undefined,
        PETPOOJA_STOCK_URL: undefined,
      },
      (env) => {
        expect(env.config.petpooja.stockUrl).toBe("");
        expect(env.config.petpooja.orderUrl).toBe(
          "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/save_order"
        );
      }
    );
  });
});
