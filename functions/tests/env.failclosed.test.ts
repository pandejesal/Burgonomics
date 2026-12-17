import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Boot-with-empty-env negative test (H-M2/C3/C4/M16): an empty env must deny
// every webhook/signature path and never mint order_mock_* ids.

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
  };
  const firestoreFn: any = vi.fn(() => ({}));
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

const SECRET_KEYS = [
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "PETPOOJA_APP_KEY",
  "PETPOOJA_APP_SECRET",
  "PETPOOJA_ACCESS_TOKEN",
  "PETPOOJA_WEBHOOK_SECRET",
  "PORTER_API_KEY",
  "PORTER_CUSTOMER_ID",
  "PORTER_WEBHOOK_SECRET",
  "OTP_HMAC_SECRET",
  "BURGONOMICS_ENV",
  "PETPOOJA_ENABLED",
  "BORZO_ENABLED",
  "SHADOWFAX_ENABLED",
  "MOCK_PAYMENT_GATEWAY",
  "MOCK_PORTER_DISPATCH",
  "MOCK_PETPOOJA_POS",
];

/**
 * Petpooja endpoint overrides set by the production-boot case. They are not
 * secrets, but they are process env: leaving them behind made later cases
 * inherit production-shaped URLs (and hid the "missing URL" default).
 */
const PETPOOJA_URL_KEYS = [
  "PETPOOJA_MENU_URL",
  "PETPOOJA_ORDER_URL",
  "PETPOOJA_STOCK_URL",
  "PETPOOJA_CANCEL_URL",
  "PETPOOJA_CALLBACK_URL",
];

const ISOLATED_KEYS = [...SECRET_KEYS, ...PETPOOJA_URL_KEYS, "GCLOUD_PROJECT"];

let savedEnv: Record<string, string | undefined> = {};
let savedNodeEnv: string | undefined;

beforeEach(() => {
  savedEnv = {};
  for (const k of ISOLATED_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  savedNodeEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  vi.resetModules();
});

afterEach(() => {
  for (const k of ISOLATED_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedNodeEnv;
  vi.resetModules();
});

describe("fail-closed boot on empty env", () => {
  it("defaults every secret to empty and every mock flag to false", async () => {
    const { config } = await import("../src/config/env");
    expect(config.razorpay.keyId).toBe("");
    expect(config.razorpay.keySecret).toBe("");
    expect(config.razorpay.webhookSecret).toBe("");
    expect(config.petpooja.appKey).toBe("");
    expect(config.petpooja.appSecret).toBe("");
    expect(config.petpooja.accessToken).toBe("");
    expect(config.petpooja.webhookSecret).toBe("");
    expect(config.porter.apiKey).toBe("");
    expect(config.porter.webhookSecret).toBe("");
    expect(config.mock.paymentGateway).toBe(false);
    expect(config.mock.porterDispatch).toBe(false);
    expect(config.mock.petpoojaPos).toBe(false);
  });

  it("mock flags engage ONLY on the exact string 'true'", async () => {
    process.env.MOCK_PAYMENT_GATEWAY = "1";
    process.env.MOCK_PORTER_DISPATCH = "yes";
    process.env.MOCK_PETPOOJA_POS = "";
    const { config } = await import("../src/config/env");
    expect(config.mock.paymentGateway).toBe(false);
    expect(config.mock.porterDispatch).toBe(false);
    expect(config.mock.petpoojaPos).toBe(false);
  });

  it("assertWebhookSecrets throws on empty env and passes when fully set", async () => {
    let mod = await import("../src/config/env");
    expect(() => mod.assertWebhookSecrets()).toThrow(/missing secrets/);
    for (const k of SECRET_KEYS.filter((k) => !k.startsWith("MOCK_"))) {
      process.env[k] = `test_value_for_${k}`;
    }
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(() => mod.assertWebhookSecrets()).not.toThrow();
  });

  it("assertProductionKeys refuses empty env, mock flags, and mock-like secrets", async () => {
    process.env.NODE_ENV = "production";
    let mod = await import("../src/config/env");
    expect(() => mod.assertProductionKeys()).toThrow(/FATAL/);
    for (const k of SECRET_KEYS.filter((k) => !k.startsWith("MOCK_"))) {
      process.env[k] = `live_value_for_${k}`;
    }
    // Production Petpooja must name explicit live endpoints: the vendor's dev
    // hosts are refused at boot (see env.ts PETPOOJA_DEV_HOSTS).
    process.env.PETPOOJA_MENU_URL = "https://pos.example.test/V1/menu";
    process.env.PETPOOJA_ORDER_URL = "https://pos.example.test/V1/order";
    process.env.PETPOOJA_CANCEL_URL = "https://pos.example.test/V1/cancel";
    process.env.PETPOOJA_CALLBACK_URL = "https://api.example.test/petpooja/webhook";
    // The loop above stamps a placeholder into PETPOOJA_ENABLED too; an
    // unrecognized flag value is now refused in production (fail closed), so
    // this case — which means "enabled" — must say so explicitly.
    process.env.PETPOOJA_ENABLED = "true";
    // Declared production now also refuses an undeterminable project identity.
    process.env.GCLOUD_PROJECT = "unit-project";
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(() => mod.assertProductionKeys()).not.toThrow();
    process.env.MOCK_PORTER_DISPATCH = "true";
    vi.resetModules();
    const mod2 = await import("../src/config/env");
    expect(() => mod2.assertProductionKeys()).toThrow(/mock mode active in production/);
  });

  it("production boots without unused disabled-integration keys, but never without an enabled one", async () => {
    process.env.NODE_ENV = "production";
    process.env.PETPOOJA_ENABLED = "false";
    process.env.BORZO_ENABLED = "false";
    process.env.SHADOWFAX_ENABLED = "false";
    for (const k of [
      "RAZORPAY_KEY_ID",
      "RAZORPAY_KEY_SECRET",
      "RAZORPAY_WEBHOOK_SECRET",
      "OTP_HMAC_SECRET",
    ]) {
      process.env[k] = `live_value_for_${k}`;
    }
    process.env.GCLOUD_PROJECT = "unit-project";
    vi.resetModules();
    let mod = await import("../src/config/env");
    expect(() => mod.assertProductionKeys()).not.toThrow();

    // Flipping Petpooja on makes its credentials mandatory again.
    process.env.PETPOOJA_ENABLED = "true";
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(() => mod.assertProductionKeys()).toThrow(/PETPOOJA_APP_KEY/);
  });

  it("deploymentEnv refuses ambiguity and honors explicit declaration (Readiness-2)", async () => {
    // Neither BURGONOMICS_ENV nor NODE_ENV (beforeEach cleared both) → FATAL.
    let mod = await import("../src/config/env");
    expect(() => mod.deploymentEnv()).toThrow(/BURGONOMICS_ENV/);
    expect(() => mod.assertProductionKeys()).toThrow(/BURGONOMICS_ENV/);

    process.env.BURGONOMICS_ENV = "bogus";
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(() => mod.deploymentEnv()).toThrow(/BURGONOMICS_ENV/);

    process.env.BURGONOMICS_ENV = "staging";
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(mod.deploymentEnv()).toBe("staging");
    // Staging enforces secrets on empty env but allows mocks.
    expect(() => mod.assertProductionKeys()).toThrow(/missing secrets/);

    process.env.BURGONOMICS_ENV = "dev";
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(mod.deploymentEnv()).toBe("dev");
    expect(() => mod.assertProductionKeys()).not.toThrow();

    process.env.BURGONOMICS_ENV = "production";
    vi.resetModules();
    mod = await import("../src/config/env");
    expect(mod.deploymentEnv()).toBe("production");
    // Production WITHOUT NODE_ENV now enforces — the old code slept here.
    expect(() => mod.assertProductionKeys()).toThrow(/FATAL/);
  });

  it("forged webhooks deny on empty env with zero writes possible", async () => {
    const security = await import("../src/core/security");
    const { config } = await import("../src/config/env");
    // Empty secrets deny: every verifier returns false on !secret.
    expect(
      security.verifyRazorpayWebhookSignature("raw", "forged", config.razorpay.webhookSecret)
    ).toBe(false);
    expect(
      security.verifyPorterWebhookSignature("raw", "forged", config.porter.webhookSecret)
    ).toBe(false);
    // Petpooja has no HMAC path: inbound trust is the static Bearer token in
    // verifyPetpoojaAuth (pinned below), so there is no Petpooja signature
    // helper left to deny with here.
    // Dedicated OTP secret throws instead of reusing the webhook secret.
    expect(() => security.getOtpHmacSecret()).toThrow(/OTP_HMAC_SECRET is unset/);
  });

  it("Petpooja middleware 401s on empty env and accepts the shared token as Bearer or x-petpooja-token", async () => {
    const { verifyPetpoojaAuth } = await import("../src/core/middleware");
    const { config } = await import("../src/config/env");
    const res: any = {
      status: vi.fn(() => ({ json: vi.fn() })),
    };
    const next = vi.fn();

    // Empty PETPOOJA_WEBHOOK_SECRET: deny everything, never next(). An unset
    // secret must never run a callback open.
    config.petpooja.webhookSecret = "";
    verifyPetpoojaAuth({ headers: {}, body: {} } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();

    // Configured: the exact Bearer token passes — one token for all outlets.
    config.petpooja.webhookSecret = "test_pp_webhook_token";
    const res2: any = { status: vi.fn(() => ({ json: vi.fn() })) };
    const next2 = vi.fn();
    verifyPetpoojaAuth(
      {
        path: "/petpooja/stockWebhook",
        headers: { authorization: "Bearer test_pp_webhook_token" },
        body: {},
      } as any,
      res2,
      next2
    );
    expect(next2).toHaveBeenCalledTimes(1);
    expect(res2.status).not.toHaveBeenCalled();

    // Petpooja's production header: the same shared token in x-petpooja-token.
    const resVendor: any = { status: vi.fn(() => ({ json: vi.fn() })) };
    const nextVendor = vi.fn();
    verifyPetpoojaAuth(
      {
        path: "/petpooja/stockWebhook",
        headers: { "x-petpooja-token": "test_pp_webhook_token" },
        body: {},
      } as any,
      resVendor,
      nextVendor
    );
    expect(nextVendor).toHaveBeenCalledTimes(1);
    expect(resVendor.status).not.toHaveBeenCalled();

    // A wrong Bearer cannot be rescued by a valid vendor header.
    const resConflict: any = { status: vi.fn(() => ({ json: vi.fn() })) };
    const nextConflict = vi.fn();
    verifyPetpoojaAuth(
      {
        path: "/petpooja/stockWebhook",
        headers: {
          authorization: "Bearer wrong",
          "x-petpooja-token": "test_pp_webhook_token",
        },
        body: {},
      } as any,
      resConflict,
      nextConflict
    );
    expect(resConflict.status).toHaveBeenCalledWith(401);
    expect(nextConflict).not.toHaveBeenCalled();

    // Legacy/caller-controlled/outbound credentials are NOT inbound credentials.
    config.petpooja.appKey = "test_pp_app_key";
    config.petpooja.accessToken = "test_pp_access_token";
    config.petpooja.appSecret = "test_pp_app_secret";
    for (const headers of [
      { "x-petpooja-token": "test_pp_app_key" },
      { content_key: "test_pp_app_key" },
      { "content-key": "test_pp_app_key" },
      { authorization: "Bearer test_pp_access_token" },
      { authorization: "Bearer test_pp_app_secret" },
      { authorization: "Bearer wrong" },
    ]) {
      const r: any = { status: vi.fn(() => ({ json: vi.fn() })) };
      const n = vi.fn();
      verifyPetpoojaAuth({ path: "/petpooja/stockWebhook", headers, body: {} } as any, r, n);
      expect(r.status).toHaveBeenCalledWith(401);
      expect(n).not.toHaveBeenCalled();
    }

    // Body-only app_key no longer authenticates.
    const rBody: any = { status: vi.fn(() => ({ json: vi.fn() })) };
    const nBody = vi.fn();
    verifyPetpoojaAuth(
      { headers: {}, body: { app_key: "test_pp_app_key" } } as any,
      rBody,
      nBody
    );
    expect(rBody.status).toHaveBeenCalledWith(401);
    expect(nBody).not.toHaveBeenCalled();
  });

  it("admits ONLY the documented bare {restID} Get Store Status without a credential", async () => {
    const { verifyPetpoojaAuth } = await import("../src/core/middleware");
    const { config } = await import("../src/config/env");
    config.petpooja.webhookSecret = "test_pp_webhook_token";

    // An order-status callback now REQUIRES the token: the old credential-less
    // SHAPE admission is gone (vendor-confirmed bearer contract).
    for (const body of [
      { restID: "31z58ciw0h", orderID: "PP-1", status: "Accept" },
      { restID: "31z58ciw0h", status: "1" },
      { restID: "31z58ciw0h", status: "Accept" },
      { restID: "31z58ciw0h", status: "" },
      { restID: "31z58ciw0h", order_status: "Accept" },
      { restID: "31z58ciw0h", orderID: "PP-1" },
    ]) {
      const r: any = { status: vi.fn(() => ({ json: vi.fn() })) };
      const n = vi.fn();
      verifyPetpoojaAuth({ path: "/petpooja/webhook", headers: {}, body } as any, r, n);
      expect(r.status).toHaveBeenCalledWith(401);
      expect(n).not.toHaveBeenCalled();
    }

    // The same order callback WITH the token is admitted as authenticated.
    const rOk: any = { status: vi.fn(() => ({ json: vi.fn() })) };
    const nOk = vi.fn();
    const okReq: any = {
      path: "/petpooja/webhook",
      headers: { authorization: "Bearer test_pp_webhook_token" },
      body: { restID: "31z58ciw0h", orderID: "PP-1", status: "Accept" },
    };
    verifyPetpoojaAuth(okReq, rOk, nOk);
    expect(nOk).toHaveBeenCalledTimes(1);
    expect(rOk.status).not.toHaveBeenCalled();
    expect(okReq.petpoojaAuthenticated).toBe(true);

    // The allowance is SCOPED to the order route: the sibling routes share this
    // middleware and have no read-only handler, so the bare `{restID}` still
    // 401s there.
    for (const path of ["/petpooja/stockWebhook", "/petpooja/menu-sync"]) {
      for (const body of [{ restID: "31z58ciw0h" }, { restID: "31z58ciw0h", status: "1" }]) {
        const r: any = { status: vi.fn(() => ({ json: vi.fn() })) };
        const n = vi.fn();
        verifyPetpoojaAuth({ path, headers: {}, body } as any, r, n);
        expect(r.status).toHaveBeenCalledWith(401);
        expect(n).not.toHaveBeenCalled();
      }
    }

    // The documented Get Store Status request is a bare `{"restID"}` with no
    // credential. It stays open BY DESIGN and read-only: it only reports
    // open/closed, which `stores/*` already exposes publicly.
    const rGet: any = { status: vi.fn(() => ({ json: vi.fn() })) };
    const nGet = vi.fn();
    const getReq: any = {
      path: "/petpooja/webhook",
      headers: {},
      body: { restID: "31z58ciw0h" },
    };
    verifyPetpoojaAuth(getReq, rGet, nGet);
    expect(nGet).toHaveBeenCalledTimes(1);
    expect(rGet.status).not.toHaveBeenCalled();
    // …and the admission claims no integrity: the request is marked untrusted,
    // so every handler write path still refuses it.
    expect(getReq.petpoojaAuthenticated).toBe(false);

    // Everything else keeps the 401.
    for (const body of [{}, { status: "Accept" }, { app_key: "test_pp_app_key" }]) {
      const r: any = { status: vi.fn(() => ({ json: vi.fn() })) };
      const n = vi.fn();
      verifyPetpoojaAuth({ path: "/petpooja/webhook", headers: {}, body } as any, r, n);
      expect(r.status).toHaveBeenCalledWith(401);
      expect(n).not.toHaveBeenCalled();
    }
  });
});
