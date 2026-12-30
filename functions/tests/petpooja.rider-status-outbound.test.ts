import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  let dbThrows = false;
  const makeRef = (path: string) => ({
    id: path.split("/").pop(),
    path,
    async get() {
      if (dbThrows) throw new Error("firestore unavailable");
      return { exists: path in docs, data: () => (docs[path] ? JSON.parse(JSON.stringify(docs[path])) : undefined) };
    },
    async set(data: any, opts?: any) {
      if (dbThrows) throw new Error("firestore unavailable");
      docs[path] = opts?.merge ? { ...(docs[path] || {}), ...JSON.parse(JSON.stringify(data)) } : JSON.parse(JSON.stringify(data));
    },
  });
  const db = {
    collection: (n: string) => ({ doc: (id: string) => makeRef(`${n}/${id}`) }),
    runTransaction: (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, d: any, o: any) => ref.set(d, o),
      }),
  };
  return {
    db,
    docs,
    setDbThrows: (v: boolean) => {
      dbThrows = v;
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("../src/modules/branches/branchSecrets", () => ({
  loadPetpoojaStoreId: vi.fn(async () => "135148"),
}));
vi.mock("firebase-functions/logger", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { config } from "../src/config/env";
import { getPetpoojaConfig } from "../src/modules/petpooja/client";
import {
  resetPetpoojaRiderInFlightForTests,
  schedulePetpoojaRiderStatusPush,
} from "../src/modules/petpooja/riderStatusUpdate";

const saved = {
  env: process.env.BURGONOMICS_ENV,
  enabled: config.petpooja.enabled,
  riderUrl: config.petpooja.riderStatusUrl,
  orderUrl: config.petpooja.orderUrl,
  appKey: config.petpooja.appKey,
  appSecret: config.petpooja.appSecret,
  accessToken: config.petpooja.accessToken,
  mockPos: config.mock.petpoojaPos,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetPetpoojaRiderInFlightForTests();
  h.setDbThrows(false);
  for (const k of Object.keys(h.docs)) delete h.docs[k];
  process.env.BURGONOMICS_ENV = "dev";
  config.petpooja.enabled = true;
  config.petpooja.riderStatusUrl = "https://pponlineordercb.petpooja.test/rider_status_update";
  config.petpooja.orderUrl = "https://pponlineordercb.petpooja.test/save_order";
  config.petpooja.appKey = "k";
  config.petpooja.appSecret = "s";
  config.petpooja.accessToken = "t";
  config.mock.petpoojaPos = false;
  fetchMock = vi.fn(async () => ({
    status: 200,
    ok: true,
    text: async () => JSON.stringify({ code: "200", success: "success", message: "Rider status saved successfully." }),
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (saved.env === undefined) delete process.env.BURGONOMICS_ENV;
  else process.env.BURGONOMICS_ENV = saved.env;
  config.petpooja.enabled = saved.enabled;
  config.petpooja.riderStatusUrl = saved.riderUrl;
  config.petpooja.orderUrl = saved.orderUrl;
  config.petpooja.appKey = saved.appKey;
  config.petpooja.appSecret = saved.appSecret;
  config.petpooja.accessToken = saved.accessToken;
  config.mock.petpoojaPos = saved.mockPos;
});

describe("getPetpoojaConfig('riderStatus')", () => {
  it("requires PETPOOJA_RIDER_STATUS_URL for the riderStatus operation only", () => {
    config.petpooja.riderStatusUrl = "";
    expect(() => getPetpoojaConfig("riderStatus")).toThrow(/PETPOOJA_RIDER_STATUS_URL/);
    // Order push lane is NOT blocked by a missing optional rider URL.
    expect(getPetpoojaConfig("order").orderUrl).toBe(config.petpooja.orderUrl);
  });

  it("refuses a dev-hosted riderStatusUrl in declared production while accepting the prod vendor endpoint", () => {
    process.env.BURGONOMICS_ENV = "production";
    // Strict validation inspects every configured vendor URL: point the other
    // lanes at the vendor's production hosts too so only riderStatusUrl is under test.
    const savedUrls = {
      menu: config.petpooja.menuUrl,
      order: config.petpooja.orderUrl,
      cancel: config.petpooja.cancelUrl,
      stock: config.petpooja.stockUrl,
    };
    config.petpooja.menuUrl = "https://pponlineordercb.petpooja.com/mapped_restaurant_menus";
    config.petpooja.orderUrl = "https://pponlineordercb.petpooja.com/save_order";
    config.petpooja.cancelUrl = "https://pponlineordercb.petpooja.com/update_order_status";
    config.petpooja.stockUrl = "";
    try {
      config.petpooja.riderStatusUrl =
        "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/rider_status_update";
      expect(() => getPetpoojaConfig("riderStatus")).toThrow(/DEV hosts/i);

      config.petpooja.riderStatusUrl = "https://pponlineordercb.petpooja.com/rider_status_update";
      expect(getPetpoojaConfig("riderStatus").riderStatusUrl).toBe(
        "https://pponlineordercb.petpooja.com/rider_status_update"
      );
    } finally {
      config.petpooja.menuUrl = savedUrls.menu;
      config.petpooja.orderUrl = savedUrls.order;
      config.petpooja.cancelUrl = savedUrls.cancel;
      config.petpooja.stockUrl = savedUrls.stock;
    }
  });

  it("refuses a non-https or malformed riderStatusUrl", () => {
    process.env.BURGONOMICS_ENV = "production";
    const savedUrls = {
      menu: config.petpooja.menuUrl,
      order: config.petpooja.orderUrl,
      cancel: config.petpooja.cancelUrl,
      stock: config.petpooja.stockUrl,
    };
    config.petpooja.menuUrl = "https://pponlineordercb.petpooja.com/mapped_restaurant_menus";
    config.petpooja.orderUrl = "https://pponlineordercb.petpooja.com/save_order";
    config.petpooja.cancelUrl = "https://pponlineordercb.petpooja.com/update_order_status";
    config.petpooja.stockUrl = "";
    try {
      config.petpooja.riderStatusUrl = "http://pponlineordercb.petpooja.com/rider_status_update";
      expect(() => getPetpoojaConfig("riderStatus")).toThrow();
      config.petpooja.riderStatusUrl = "not-a-url";
      expect(() => getPetpoojaConfig("riderStatus")).toThrow();
    } finally {
      config.petpooja.menuUrl = savedUrls.menu;
      config.petpooja.orderUrl = savedUrls.order;
      config.petpooja.cancelUrl = savedUrls.cancel;
      config.petpooja.stockUrl = savedUrls.stock;
    }
  });
});

describe("schedulePetpoojaRiderStatusPush fire-and-forget", () => {
  it("posts asynchronously after scheduling for an eligible POS-accepted courier order", async () => {
    h.docs["orders/ord_sched_1"] = {
      branchId: "hl-road",
      fulfillment: "delivery",
      petpoojaStatus: "synced",
      deliveryStatus: "dispatched",
      riderName: "Ravi",
      riderPhone: "9876543210",
      delivery: { status: "rider_assigned" },
    };
    schedulePetpoojaRiderStatusPush("ord_sched_1");
    // wait for the promise chain + microtasks
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(body).toMatchObject({
      order_id: "ord_sched_1",
      outlet_id: "135148",
      status: "rider-assigned",
      external_order_id: "",
    });
  });

  it("swallows datastore errors without unhandled rejections", async () => {
    h.setDbThrows(true);
    let unhandled = 0;
    const onUnhandled = () => {
      unhandled += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      schedulePetpoojaRiderStatusPush("ord_db_down");
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does nothing synchronously when the POS bridge is disabled", async () => {
    config.petpooja.enabled = false;
    schedulePetpoojaRiderStatusPush("any_order");
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
