import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config/env";
import {
  PetpoojaNotConfiguredError,
  getPetpoojaConfig,
} from "../src/modules/petpooja/client";

/**
 * Runtime boundary for outbound Petpooja config (client.ts getPetpoojaConfig):
 * a DECLARED staging/production process must never hand a caller empty bearers
 * or an unsafe vendor URL, however config was mutated after boot. Declared dev
 * (and undeclared local/test processes) keep the historical permissive read so
 * hermetic suites with stubbed fetch keep working; boot asserts refuse an
 * undeclared process before handlers run in a real deploy.
 */

const FIELDS = [
  "appKey",
  "appSecret",
  "accessToken",
  "webhookSecret",
  "menuUrl",
  "orderUrl",
  "stockUrl",
  "cancelUrl",
  "stockPushEnabled",
] as const;

let saved: Record<string, unknown> = {};
let savedEnv: string | undefined;

function validStrictConfig(): void {
  config.petpooja.appKey = "live_app_key";
  config.petpooja.appSecret = "live_app_secret";
  config.petpooja.accessToken = "live_access_token";
  config.petpooja.menuUrl = "https://pos.example.test/V1/menu";
  config.petpooja.orderUrl = "https://pos.example.test/V1/order";
  config.petpooja.cancelUrl = "https://pos.example.test/V1/cancel";
  config.petpooja.stockUrl = "";
  config.petpooja.stockPushEnabled = false;
}

beforeEach(() => {
  saved = {};
  for (const f of FIELDS) saved[f] = config.petpooja[f];
  savedEnv = process.env.BURGONOMICS_ENV;
});

afterEach(() => {
  for (const f of FIELDS) {
    (config.petpooja as any)[f] = saved[f];
  }
  if (savedEnv === undefined) delete process.env.BURGONOMICS_ENV;
  else process.env.BURGONOMICS_ENV = savedEnv;
});

describe("getPetpoojaConfig — declared staging/production", () => {
  it.each(["staging", "production"])(
    "%s refuses empty outbound credentials with the typed not-configured error",
    (envName) => {
      process.env.BURGONOMICS_ENV = envName;
      validStrictConfig();
      config.petpooja.appKey = "";
      config.petpooja.appSecret = "   ";
      config.petpooja.accessToken = "";
      let caught: unknown;
      try {
        getPetpoojaConfig();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(PetpoojaNotConfiguredError);
      expect((caught as PetpoojaNotConfiguredError).code).toBe("PETPOOJA_NOT_CONFIGURED");
      expect((caught as PetpoojaNotConfiguredError).statusCode).toBe(503);
      expect(String((caught as Error).message)).toMatch(/PETPOOJA_APP_KEY/);
      expect(String((caught as Error).message)).toMatch(/PETPOOJA_APP_SECRET/);
      expect(String((caught as Error).message)).toMatch(/PETPOOJA_ACCESS_TOKEN/);
    }
  );

  it("returns trimmed credentials and URLs for a fully configured process", () => {
    process.env.BURGONOMICS_ENV = "production";
    validStrictConfig();
    config.petpooja.appKey = "  live_app_key  ";
    config.petpooja.menuUrl = "  https://pos.example.test/V1/menu  ";
    const cfg = getPetpoojaConfig();
    expect(cfg.appKey).toBe("live_app_key");
    expect(cfg.menuUrl).toBe("https://pos.example.test/V1/menu");
  });

  it.each([
    ["PETPOOJA_MENU_URL", "menuUrl", "http://pos.example.test/V1/menu"],
    ["PETPOOJA_ORDER_URL", "orderUrl", "https://user:pass@pos.example.test/V1/order"],
    ["PETPOOJA_CANCEL_URL", "cancelUrl", "not a url"],
  ])("staging refuses an unsafe vendor URL: %s", (name, field, value) => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    (config.petpooja as any)[field] = value;
    expect(() => getPetpoojaConfig()).toThrow(PetpoojaNotConfiguredError);
    expect(() => getPetpoojaConfig()).toThrow(new RegExp(name));
    expect(() => getPetpoojaConfig()).toThrow(/https/);
  });

  it("production refuses a vendor DEV host, naming the URL", () => {
    process.env.BURGONOMICS_ENV = "production";
    validStrictConfig();
    config.petpooja.menuUrl =
      "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus";
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_MENU_URL/);
    expect(() => getPetpoojaConfig()).toThrow(/DEV hosts in production/);
  });

  it("staging still accepts the vendor sandbox (dev) hosts by design", () => {
    // env.ts deliberately defaults staging at the vendor sandbox gateways;
    // the dev-host refusal is production-scoped (boot + runtime).
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.menuUrl =
      "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus";
    expect(() => getPetpoojaConfig()).not.toThrow();
  });

  it("requires PETPOOJA_STOCK_URL when the outbound stock push is enabled", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.stockPushEnabled = true;
    config.petpooja.stockUrl = "";
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_STOCK_URL/);
  });

  it("validates a configured stock URL in staging even before enabling the push", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.stockUrl = "http://pos.example.test/V1/stock";
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_STOCK_URL/);
    expect(() => getPetpoojaConfig()).toThrow(/https/);
  });

  it("an empty stock URL stays valid while the push is disabled", () => {
    process.env.BURGONOMICS_ENV = "production";
    validStrictConfig();
    expect(getPetpoojaConfig().stockUrl).toBe("");
  });
});

describe("getPetpoojaConfig — per-operation URL matrix", () => {
  it("a missing menu URL still allows order/cancel but refuses menu and default all", () => {
    process.env.BURGONOMICS_ENV = "production";
    validStrictConfig();
    config.petpooja.menuUrl = "";
    expect(getPetpoojaConfig("order").orderUrl).toBe(
      "https://pos.example.test/V1/order"
    );
    expect(getPetpoojaConfig("cancel").cancelUrl).toBe(
      "https://pos.example.test/V1/cancel"
    );
    expect(() => getPetpoojaConfig("menu")).toThrow(PetpoojaNotConfiguredError);
    expect(() => getPetpoojaConfig("menu")).toThrow(/PETPOOJA_MENU_URL/);
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_MENU_URL/);
  });

  it("a missing order URL allows cancel/menu but refuses order and default all", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.orderUrl = "";
    expect(getPetpoojaConfig("cancel").cancelUrl).toBe(
      "https://pos.example.test/V1/cancel"
    );
    expect(getPetpoojaConfig("menu").menuUrl).toBe(
      "https://pos.example.test/V1/menu"
    );
    expect(() => getPetpoojaConfig("order")).toThrow(/PETPOOJA_ORDER_URL/);
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_ORDER_URL/);
  });

  it("a missing cancel URL allows order/menu but refuses cancel and default all", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.cancelUrl = "";
    expect(getPetpoojaConfig("order").orderUrl).toBe(
      "https://pos.example.test/V1/order"
    );
    expect(getPetpoojaConfig("menu").menuUrl).toBe(
      "https://pos.example.test/V1/menu"
    );
    expect(() => getPetpoojaConfig("cancel")).toThrow(/PETPOOJA_CANCEL_URL/);
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_CANCEL_URL/);
  });

  it("stock requires only the stock URL", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.menuUrl = "";
    config.petpooja.orderUrl = "";
    config.petpooja.cancelUrl = "";
    config.petpooja.stockUrl = "https://pos.example.test/V1/stock";
    expect(getPetpoojaConfig("stock").stockUrl).toBe(
      "https://pos.example.test/V1/stock"
    );
    config.petpooja.stockUrl = "";
    expect(() => getPetpoojaConfig("stock")).toThrow(/PETPOOJA_STOCK_URL/);
  });

  it("order does not require the stock URL even when the stock push is enabled", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.stockPushEnabled = true;
    config.petpooja.stockUrl = "";
    expect(getPetpoojaConfig("order").orderUrl).toBe(
      "https://pos.example.test/V1/order"
    );
    expect(getPetpoojaConfig("cancel").cancelUrl).toBe(
      "https://pos.example.test/V1/cancel"
    );
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_STOCK_URL/);
  });

  it("credentials are still required for every operation in declared environments", () => {
    process.env.BURGONOMICS_ENV = "staging";
    validStrictConfig();
    config.petpooja.stockUrl = "https://pos.example.test/V1/stock";
    config.petpooja.accessToken = "   ";
    for (const op of ["all", "order", "cancel", "menu", "stock"] as const) {
      expect(() => getPetpoojaConfig(op)).toThrow(/PETPOOJA_ACCESS_TOKEN/);
    }
  });

  it.each([
    ["staging", "http://pos.example.test/V1/menu"],
    ["production", "not a url"],
  ] as const)(
    "%s refuses a non-empty unsafe configured URL even when the operation does not require it",
    (envName, unsafeMenuUrl) => {
      process.env.BURGONOMICS_ENV = envName;
      validStrictConfig();
      config.petpooja.menuUrl = unsafeMenuUrl;
      expect(() => getPetpoojaConfig("order")).toThrow(PetpoojaNotConfiguredError);
      expect(() => getPetpoojaConfig("order")).toThrow(/PETPOOJA_MENU_URL/);
    }
  );

  it("production refuses a non-empty DEV-host URL even when the operation does not require it", () => {
    process.env.BURGONOMICS_ENV = "production";
    validStrictConfig();
    config.petpooja.menuUrl =
      "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus";
    expect(() => getPetpoojaConfig("order")).toThrow(/PETPOOJA_MENU_URL/);
    expect(() => getPetpoojaConfig("order")).toThrow(/DEV hosts in production/);
  });

  it("declared dev allows order with an empty menu URL but default all still refuses it", () => {
    process.env.BURGONOMICS_ENV = "dev";
    validStrictConfig();
    config.petpooja.menuUrl = "";
    expect(getPetpoojaConfig("order").menuUrl).toBe("");
    expect(() => getPetpoojaConfig()).toThrow(
      /PETPOOJA_NOT_CONFIGURED: .*PETPOOJA_MENU_URL/
    );
  });
});

describe("getPetpoojaConfig — declared dev / undeclared (legacy preserved)", () => {
  it("dev keeps the permissive read: empty credentials and http localhost URLs pass", () => {
    process.env.BURGONOMICS_ENV = "dev";
    config.petpooja.appKey = "";
    config.petpooja.appSecret = "";
    config.petpooja.accessToken = "";
    config.petpooja.menuUrl = "http://127.0.0.1:9000/V1/menu";
    config.petpooja.orderUrl = "http://localhost:9000/V1/order";
    config.petpooja.cancelUrl = "http://127.0.0.1:9000/V1/cancel";
    config.petpooja.stockUrl = "";
    config.petpooja.stockPushEnabled = false;
    const cfg = getPetpoojaConfig();
    expect(cfg.appKey).toBe("");
    expect(cfg.menuUrl).toBe("http://127.0.0.1:9000/V1/menu");
  });

  it("dev still refuses a missing required URL", () => {
    process.env.BURGONOMICS_ENV = "dev";
    validStrictConfig();
    config.petpooja.cancelUrl = "";
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_NOT_CONFIGURED: .*PETPOOJA_CANCEL_URL/);
  });

  it("dev refuses an enabled stock push with no stock URL", () => {
    process.env.BURGONOMICS_ENV = "dev";
    validStrictConfig();
    config.petpooja.stockPushEnabled = true;
    config.petpooja.stockUrl = "  ";
    expect(() => getPetpoojaConfig()).toThrow(/PETPOOJA_STOCK_URL/);
  });
});
