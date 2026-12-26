import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockDb } = vi.hoisted(() => {
  const docRef = (path: string) => ({
    id: path.split("/").pop() || "id",
    path,
    get: vi.fn(async () => ({ exists: false, data: () => undefined })),
    set: vi.fn(async () => undefined),
    create: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  });
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id = "auto") => docRef(`${col}/${id}`),
      where: () => ({ limit: () => ({ get: vi.fn(async () => ({ empty: true, docs: [] })) }) }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any) => ref.set(data),
        update: (ref: any, data: any) => ref.update(data),
      })
    ),
  };
  return { mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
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

import {
  borzoWebhookEnvelopeSchema,
  petpoojaMenuSyncWebhookEnvelopeSchema,
  petpoojaOrderWebhookEnvelopeSchema,
  petpoojaStockWebhookEnvelopeSchema,
  porterWebhookEnvelopeSchema,
  razorpayWebhookEnvelopeSchema,
  razorpayXPayoutWebhookEnvelopeSchema,
  shadowfaxWebhookEnvelopeSchema,
} from "../src/core/validation";
import { config } from "../src/config/env";
import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { handleRazorpayXPayoutWebhook } from "../src/modules/payouts/payoutWebhook";
import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { handlePorterWebhook } from "../src/modules/porter/porter.service";

const signHex = (raw: string, secret: string) =>
  createHmac("sha256", secret).update(raw).digest("hex");

function makeRes() {
  let statusCode = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return {
        json: (obj: any) => {
          body = obj;
        },
      };
    },
  };
  return { res, out: () => ({ statusCode, body }) };
}

describe("boundary Zod envelope schemas for all 8 inbound webhook routes", () => {
  it("validates razorpayWebhookEnvelopeSchema and preserves extra vendor keys", () => {
    const ok = razorpayWebhookEnvelopeSchema.safeParse({
      event: "payment.captured",
      id: "evt_123",
      created_at: 1735200000,
      payload: { payment: { entity: { id: "pay_1" } } },
      account_id: "acc_test",
      contains: ["payment"],
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.account_id).toBe("acc_test");
      expect(ok.data.contains).toEqual(["payment"]);
    }

    for (const bad of [
      null,
      undefined,
      [],
      "text",
      42,
      new Date(),
      {},
      { event: "   " },
      { event: 123 },
      { event: "payment.captured", id: 999 },
      { event: "payment.captured", payload: [] },
      { event: "payment.captured", payload: null },
      { event: "payment.captured", created_at: Infinity },
    ]) {
      expect(razorpayWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates razorpayXPayoutWebhookEnvelopeSchema while keeping event optional for ignored acks", () => {
    const ok = razorpayXPayoutWebhookEnvelopeSchema.safeParse({
      event: "payout.processed",
      id: "evt_po_1",
      payload: { payout: { entity: { id: "pout_1" } } },
      entity: "event",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.entity).toBe("event");
    expect(razorpayXPayoutWebhookEnvelopeSchema.safeParse({}).success).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      "text",
      new Date(),
      { event: 123 },
      { id: {} },
      { payload: "bad" },
      { payload: [] },
    ]) {
      expect(razorpayXPayoutWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates petpoojaStockWebhookEnvelopeSchema for scalar/array itemID and extra vendor keys", () => {
    const ok = petpoojaStockWebhookEnvelopeSchema.safeParse({
      restID: 135148,
      itemID: ["7532306", 7865402],
      inStock: 0,
      type: "item",
      autoTurnOnTime: "18:00",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.autoTurnOnTime).toBe("18:00");
    expect(petpoojaStockWebhookEnvelopeSchema.safeParse({}).success).toBe(true);
    expect(
      petpoojaStockWebhookEnvelopeSchema.safeParse({
        rest_id: "rest_1",
        item_id: "item_1",
        in_stock: false,
        type: null,
      }).success
    ).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      "text",
      new Date(),
      { restID: {} },
      { itemID: { nested: true } },
      { in_stock: [] },
      { type: 123 },
    ]) {
      expect(petpoojaStockWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates petpoojaMenuSyncWebhookEnvelopeSchema and preserves menu payload keys", () => {
    const ok = petpoojaMenuSyncWebhookEnvelopeSchema.safeParse({
      restaurants: [{ details: { menusharingcode: "dzk8i3gy" } }],
      items: [{ itemid: "1" }],
      success: "1",
      message: "ok",
      categories: [],
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.categories).toEqual([]);
    expect(petpoojaMenuSyncWebhookEnvelopeSchema.safeParse({}).success).toBe(true);
    expect(
      petpoojaMenuSyncWebhookEnvelopeSchema.safeParse({
        restaurants: null,
        items: null,
        restaurant_id: 135148,
      }).success
    ).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      123,
      new Date(),
      { restaurants: "not-an-array" },
      { items: {} },
      { restID: [] },
      { message: 123 },
    ]) {
      expect(petpoojaMenuSyncWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates petpoojaOrderWebhookEnvelopeSchema including bare restID and null status", () => {
    expect(petpoojaOrderWebhookEnvelopeSchema.safeParse({ restID: "31z58ciw0h" }).success).toBe(true);
    expect(
      petpoojaOrderWebhookEnvelopeSchema.safeParse({
        restID: "31z58ciw0h",
        order_id: "ord_1",
        status: null,
        order_status: "",
        store_status: 0,
        cancel_reason: "86ed",
        customVendorField: "keep-me",
      }).success
    ).toBe(true);
    expect(petpoojaOrderWebhookEnvelopeSchema.safeParse({}).success).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      "raw",
      new Date(),
      { restID: {} },
      { orderID: [] },
      { status: {} },
      { store_status: {} },
      { cancel_reason: 404 },
    ]) {
      expect(petpoojaOrderWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates borzoWebhookEnvelopeSchema and preserves nested order/delivery extensions", () => {
    const ok = borzoWebhookEnvelopeSchema.safeParse({
      event_type: "delivery_changed",
      event_datetime: "2026-12-26T12:00:00Z",
      order: { order_id: 99, status: "active" },
      delivery: { client_order_id: "ord_1", status: "courier_assigned" },
      signature_meta: "kept",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.signature_meta).toBe("kept");
    expect(borzoWebhookEnvelopeSchema.safeParse({}).success).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      "raw",
      new Date(),
      { order: "bad" },
      { delivery: [] },
      { order_id: {} },
      { event: 123 },
      { event_datetime: Infinity },
    ]) {
      expect(borzoWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates shadowfaxWebhookEnvelopeSchema including numeric and string rider coords", () => {
    const ok = shadowfaxWebhookEnvelopeSchema.safeParse({
      order_status: "ALLOTTED",
      sfx_order_id: "SFX-123",
      COID: "ord_1",
      rider_latitude: 23.0338,
      rider_longitude: "72.5262",
      timestamp: 1735200000000,
      vendor_extra: true,
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.vendor_extra).toBe(true);
    expect(shadowfaxWebhookEnvelopeSchema.safeParse({}).success).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      42,
      new Date(),
      { order_status: 123 },
      { sfx_order_id: {} },
      { rider_latitude: Number.NaN },
      { rider_longitude: {} },
      { timestamp: [] },
    ]) {
      expect(shadowfaxWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates porterWebhookEnvelopeSchema and rejects non-string request_id", () => {
    const ok = porterWebhookEnvelopeSchema.safeParse({
      event: "IN_TRANSIT",
      order_id: "PRTR-1",
      request_id: "REQ-ord_1",
      driver_details: { name: "Rider" },
      extra: 1,
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.extra).toBe(1);
    expect(porterWebhookEnvelopeSchema.safeParse({}).success).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      "raw",
      new Date(),
      { event: 123 },
      { order_id: {} },
      { request_id: 12345 },
      { driver: [] },
      { driver_details: "bad" },
      { rider: 7 },
    ]) {
      expect(porterWebhookEnvelopeSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("post-auth Zod validation preserves 401-before-400 ordering in webhook handlers", () => {
  const savedMockPay = config.mock.paymentGateway;
  const savedRzpSecret = config.razorpay.webhookSecret;
  const savedRzpXSecret = config.razorpayX.webhookSecret;
  const savedBorzoSecret = config.borzo.webhookSecret;
  const savedSfxSecret = config.shadowfax.webhookSecret;
  const savedSfxVerified = config.shadowfax.contractVerified;
  const savedPorterSecret = config.porter.webhookSecret;

  beforeEach(() => {
    (config.mock as any).paymentGateway = false;
    (config.razorpay as any).webhookSecret = "whsec_rzp_zod_test";
    (config.razorpayX as any).webhookSecret = "whsec_rzpx_zod_test";
    (config.borzo as any).webhookSecret = "whsec_borzo_zod_test";
    (config.shadowfax as any).webhookSecret = "whsec_sfx_zod_test";
    (config.shadowfax as any).contractVerified = true;
    (config.porter as any).webhookSecret = "whsec_porter_zod_test";
  });

  afterEach(() => {
    (config.mock as any).paymentGateway = savedMockPay;
    (config.razorpay as any).webhookSecret = savedRzpSecret;
    (config.razorpayX as any).webhookSecret = savedRzpXSecret;
    (config.borzo as any).webhookSecret = savedBorzoSecret;
    (config.shadowfax as any).webhookSecret = savedSfxSecret;
    (config.shadowfax as any).contractVerified = savedSfxVerified;
    (config.porter as any).webhookSecret = savedPorterSecret;
  });

  it("Razorpay payments webhook keeps 401 on bad HMAC and answers 400 on invalid JSON/envelope", async () => {
    const arrayRaw = JSON.stringify([]);
    const badSig = makeRes();
    await handleRazorpayWebhook(
      {
        headers: { "content-type": "application/json", "x-razorpay-signature": "wrong" },
        rawBody: Buffer.from(arrayRaw),
        body: [],
      } as any,
      badSig.res
    );
    expect(badSig.out().statusCode).toBe(401);

    const malformedRaw = "{bad-json";
    const malformedRes = makeRes();
    await handleRazorpayWebhook(
      {
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": signHex(malformedRaw, config.razorpay.webhookSecret),
        },
        rawBody: Buffer.from(malformedRaw),
        body: malformedRaw,
      } as any,
      malformedRes.res
    );
    expect(malformedRes.out()).toMatchObject({ statusCode: 400, body: { code: "INVALID_JSON" } });

    const badEnv = makeRes();
    await handleRazorpayWebhook(
      {
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": signHex(arrayRaw, config.razorpay.webhookSecret),
        },
        rawBody: Buffer.from(arrayRaw),
        body: [],
      } as any,
      badEnv.res
    );
    expect(badEnv.out()).toMatchObject({
      statusCode: 400,
      body: { code: "INVALID_WEBHOOK_PAYLOAD" },
    });
  });

  it("RazorpayX payouts webhook keeps 401 on bad HMAC and answers 400 on array/invalid envelope", async () => {
    const arrayRaw = JSON.stringify([]);
    const badSig = makeRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: { "content-type": "application/json", "x-razorpay-signature": "wrong" },
        rawBody: Buffer.from(arrayRaw),
        body: [],
      } as any,
      badSig.res
    );
    expect(badSig.out().statusCode).toBe(401);

    const badEnv = makeRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": signHex(arrayRaw, config.razorpayX.webhookSecret),
        },
        rawBody: Buffer.from(arrayRaw),
        body: [],
      } as any,
      badEnv.res
    );
    expect(badEnv.out()).toMatchObject({
      statusCode: 400,
      body: { code: "INVALID_WEBHOOK_PAYLOAD" },
    });
  });

  it("Borzo and Shadowfax handlers keep 401 on bad signature and throw 400 INVALID_WEBHOOK_PAYLOAD", async () => {
    const raw = JSON.stringify({ order: "not-an-object" });
    await expect(
      handleDispatchWebhook("borzo", raw, "wrong", { order: "not-an-object" })
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      handleDispatchWebhook("borzo", raw, signHex(raw, config.borzo.webhookSecret), {
        order: "not-an-object",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_WEBHOOK_PAYLOAD" });

    const sfxRaw = JSON.stringify([]);
    await expect(
      handleDispatchWebhook("shadowfax", sfxRaw, "wrong", [])
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      handleDispatchWebhook("shadowfax", sfxRaw, config.shadowfax.webhookSecret, [])
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_WEBHOOK_PAYLOAD" });
  });

  it("Porter handler keeps 401 on bad signature and throws 400 INVALID_WEBHOOK_PAYLOAD on non-string request_id", async () => {
    const raw = JSON.stringify({ request_id: 12345 });
    await expect(
      handlePorterWebhook(raw, "wrong", { request_id: 12345 })
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      handlePorterWebhook(raw, signHex(raw, config.porter.webhookSecret), { request_id: 12345 })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_WEBHOOK_PAYLOAD" });
  });
});
