import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * Borzo adapter weight derivation & insurance configuration tests (audit L9).
 *
 * `references/delivery_routing.md` does not document Borzo's per-vehicle
 * weight thresholds or any declared parcel insurance wire field name/threshold.
 * These tests pin:
 *   - `deriveBorzoTotalWeightKg` derives `total_weight_kg` from basket item
 *     quantities with safe fallback, rounding, and clamping;
 *   - `borzoAdapter.quote` / `borzoAdapter.book` transmit `total_weight_kg`
 *     derived from `order.items`;
 *   - `borzoInsuranceConfig` defaults disabled and never emits unverified
 *     insurance fields on the wire.
 */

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
  borzoAdapter,
  borzoInsuranceConfig,
  buildBorzoBookingPayload,
  deriveBorzoTotalWeightKg,
} from "../src/modules/dispatch/providers/borzo.adapter";
import { config } from "../src/config/env";

const PICKUP = { lat: 23.0131, lng: 72.5085 };
const DROP = { lat: 23.0338, lng: 72.5262 };

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let sentBodies: any[] = [];
let fetchHandler: (() => Response) | null = null;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (_url: any, init: any) => {
    sentBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    return fetchHandler ? fetchHandler() : okJson({ is_successful: false }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

let savedEnv: Record<string, string | undefined> = {};
let savedCfg: any = {};

beforeEach(() => {
  savedEnv = {
    BORZO_ITEM_WEIGHT_KG: process.env.BORZO_ITEM_WEIGHT_KG,
    BORZO_MIN_WEIGHT_KG: process.env.BORZO_MIN_WEIGHT_KG,
    BORZO_MAX_WEIGHT_KG: process.env.BORZO_MAX_WEIGHT_KG,
    BORZO_INSURANCE_THRESHOLD_INR: process.env.BORZO_INSURANCE_THRESHOLD_INR,
  };
  delete process.env.BORZO_ITEM_WEIGHT_KG;
  delete process.env.BORZO_MIN_WEIGHT_KG;
  delete process.env.BORZO_MAX_WEIGHT_KG;
  delete process.env.BORZO_INSURANCE_THRESHOLD_INR;

  savedCfg = { borzo: { ...config.borzo }, mock: { ...config.mock } };
  config.borzo.enabled = true;
  config.borzo.apiKey = "test_borzo_key";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.mock.borzoDispatch = false;
  sentBodies = [];
  fetchHandler = null;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  config.borzo = { ...savedCfg.borzo };
  config.mock = { ...savedCfg.mock };
});

describe("deriveBorzoTotalWeightKg (L9)", () => {
  it("falls back to 1 kg when order or items are missing or empty", () => {
    expect(deriveBorzoTotalWeightKg(undefined)).toBe(1);
    expect(deriveBorzoTotalWeightKg({})).toBe(1);
    expect(deriveBorzoTotalWeightKg({ items: [] })).toBe(1);
    expect(deriveBorzoTotalWeightKg({ items: [{ name: "Burger" }, { qty: 0 }, { quantity: -2 }] })).toBe(1);
  });

  it("clamps small baskets to minimum 1 kg and sums multi-item quantities to a ceiling integer", () => {
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 1 }] })).toBe(1);
    expect(
      deriveBorzoTotalWeightKg({ items: [{ quantity: 3 }, { qty: 2 }] })
    ).toBe(3);
    expect(
      deriveBorzoTotalWeightKg({ items: [{ quantity: 3 }] })
    ).toBe(2);
  });

  it("rounds up to an integer and clamps large baskets to the bike ceiling (20 kg default)", () => {
    process.env.BORZO_ITEM_WEIGHT_KG = "0.333";
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 4 }] })).toBe(2);
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 200 }] })).toBe(20);
  });

  it("respects custom env bounds", () => {
    process.env.BORZO_ITEM_WEIGHT_KG = "0.8";
    process.env.BORZO_MIN_WEIGHT_KG = "2";
    process.env.BORZO_MAX_WEIGHT_KG = "10";
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 1 }] })).toBe(2);
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 5 }] })).toBe(4);
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 30 }] })).toBe(10);
  });
});

describe("Borzo wire payload weight & insurance posture (L9)", () => {
  const orderCtx = (items: any[]) => ({
    pickup: PICKUP,
    drop: DROP,
    orderId: "ord_weight_1",
    customerName: "Aarav Shah",
    customerPhone: "+91 99999 88888",
    order: {
      branchName: "Burgonomics CG Road",
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
      deliveryAddress: { full: "102 Shivalik", city: "Ahmedabad", lat: DROP.lat, lng: DROP.lng },
      items,
    },
  });

  it("sends derived total_weight_kg on calculate-order and create-order without unverified insurance fields", async () => {
    fetchHandler = () =>
      okJson({ is_successful: true, order: { payment_amount: "75.00", order_id: "BZ-W-1" } });

    const ctx = orderCtx([{ quantity: 4 }, { quantity: 3 }]);
    const quote = await borzoAdapter.quote(ctx);
    expect(quote.outcome).toBe("ok");
    expect(sentBodies[0].total_weight_kg).toBe(4);
    expect(sentBodies[0].insurance_amount).toBeUndefined();

    const booked = await borzoAdapter.book({ ...ctx, quote });
    expect(booked.kind).toBe("booked");
    expect(sentBodies[1].total_weight_kg).toBe(4);
    expect(sentBodies[1].insurance_amount).toBeUndefined();
  });

  it("keeps buildBorzoBookingPayload at 1 kg fallback when items are absent", () => {
    const payload = buildBorzoBookingPayload(orderCtx([]));
    expect(payload.total_weight_kg).toBe(1);
    expect(borzoInsuranceConfig()).toEqual({ thresholdInr: 0, enabled: false });
  });
});
