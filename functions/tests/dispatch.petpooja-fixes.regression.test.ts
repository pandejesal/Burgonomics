import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

const { mockDb, savedDocs, txHooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const txHooks = { failNextTx: false, beforeCommit: null as null | (() => void) };

  const deepMerge = (target: any, src: any): any => {
    const out = { ...(target || {}) };
    for (const [k, v] of Object.entries(src || {})) {
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = { ...out[k], ...v };
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  const makeRef = (path: string, id: string): any => ({
    id,
    path,
    get: vi.fn(async () => makeSnap(path, id)),
    set: vi.fn(async (data: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? deepMerge(savedDocs[path], data) : { ...data };
    }),
  });

  const makeSnap = (path: string, id: string): any => ({
    id,
    ref: makeRef(path, id),
    get exists() {
      return savedDocs[path] !== undefined;
    },
    data: () => (savedDocs[path] !== undefined ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined),
    get: vi.fn(async () => makeSnap(path, id)),
    set: vi.fn(async (data: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? deepMerge(savedDocs[path], data) : { ...data };
    }),
  });

  const matches = (doc: any, filters: Array<[string, string, any]>) =>
    filters.every(([f, op, val]) => {
      const actual = f.split(".").reduce((acc: any, key: string) => acc?.[key], doc);
      if (op === "==") return actual === val;
      if (op === "in") return Array.isArray(val) && val.includes(actual);
      return false;
    });

  const makeQuery = (col: string, filters: Array<[string, string, any]>, lim?: number): any => ({
    where: (f: string, op: string, val: any) => makeQuery(col, [...filters, [f, op, val]], lim),
    limit: (n: number) => makeQuery(col, filters, n),
    startAfter: () => makeQuery(col, filters, lim),
    get: async () => {
      const docs = Object.keys(savedDocs)
        .filter((k) => k.startsWith(`${col}/`) && matches(savedDocs[k], filters))
        .sort()
        .slice(0, lim ?? 100)
        .map((k) => makeSnap(k, k.slice(col.length + 1)));
      return { empty: docs.length === 0, docs };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: (f: string, op: string, val: any) => makeQuery(col, [[f, op, val]]),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      if (txHooks.failNextTx) {
        txHooks.failNextTx = false;
        throw new Error("simulated commit tx contention");
      }
      const staged: Array<{ ref: any; data: any; opts?: any }> = [];
      const res = await fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          staged.push({ ref, data, opts });
        },
      });
      if (txHooks.beforeCommit) {
        const hook = txHooks.beforeCommit;
        txHooks.beforeCommit = null;
        hook();
      }
      for (const s of staged) {
        savedDocs[s.ref.path] = s.opts?.merge
          ? deepMerge(savedDocs[s.ref.path], s.data)
          : { ...s.data };
      }
      return res;
    }),
  };

  return { mockDb, savedDocs, txHooks };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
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

vi.mock("../src/modules/branches/branchSecrets", () => ({
  loadPetpoojaStoreId: vi.fn(async () => "135148"),
}));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err_reg_test") };
});
vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

import { pickupAddressBlock } from "../src/modules/dispatch/providers/shared";
import {
  borzoAdapter,
  classifyBorzoError,
  deriveBorzoTotalWeightKg,
} from "../src/modules/dispatch/providers/borzo.adapter";
import {
  buildShadowfaxServiceabilityPayload,
  shadowfaxAdapter,
} from "../src/modules/dispatch/providers/shadowfax.adapter";
import { buildShadowfaxPollPatch } from "../src/modules/dispatch/shadowfax.reconcile";
import { pollActiveBorzoOrdersWorker } from "../src/modules/dispatch/borzo.reconcile";
import {
  computeWebhookEventPatch,
  handleDispatchWebhook,
} from "../src/modules/dispatch/dispatch.webhooks";
import {
  autoRebookDispatchWorker,
  dispatchBook,
  savePorterManualBooking,
} from "../src/modules/dispatch/dispatch.router";
import {
  flushPetpoojaRiderStatusPush,
  pushPetpoojaRiderStatusForOrder,
  resetPetpoojaRiderQueueForTests,
} from "../src/modules/petpooja/riderStatusUpdate";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const PICKUP = { lat: 23.0131, lng: 72.5085 };
const DROP = { lat: 23.0338, lng: 72.5262 };

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchHandler: ((url: string, init: any) => Response | Promise<Response>) | null = null;
let fetchCalls: Array<{ url: string; init: any }> = [];
let savedCfg: any;
let savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init });
    if (fetchHandler) return await fetchHandler(String(url), init);
    return okJson({ is_successful: false }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  txHooks.failNextTx = false;
  txHooks.beforeCommit = null;
  fetchCalls = [];
  fetchHandler = null;
  resetPetpoojaRiderQueueForTests();
  savedEnv = { BURGONOMICS_ENV: process.env.BURGONOMICS_ENV };
  process.env.BURGONOMICS_ENV = "dev";
  savedCfg = {
    borzo: { ...config.borzo },
    shadowfax: { ...config.shadowfax },
    porter: { ...config.porter },
    mock: { ...config.mock },
    dispatch: { ...config.dispatch },
    petpooja: { ...config.petpooja },
  };
  config.borzo.enabled = true;
  config.borzo.apiKey = "bz_key";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.borzo.webhookSecret = "whsec_borzo";
  config.shadowfax.enabled = true;
  config.shadowfax.apiKey = "sfx_key";
  config.shadowfax.clientCode = "merchant001";
  config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
  config.shadowfax.contractVerified = true;
  config.shadowfax.webhookSecret = "whsec_sfx";
  config.porter.enabled = false;
  config.mock.borzoDispatch = false;
  config.mock.shadowfaxDispatch = false;
  config.mock.porterDispatch = false;
  config.mock.petpoojaPos = false;
  config.dispatch.fareConfirmDeltaInr = 20;
  config.petpooja.enabled = true;
  config.petpooja.riderStatusUrl = "https://pponlineordercb.petpooja.test/rider_status_update";
  config.petpooja.appKey = "k";
  config.petpooja.appSecret = "s";
  config.petpooja.accessToken = "t";
  savedDocs["branches/br_1"] = {
    name: "Burgonomics CG Road",
    phone: "+91 98250 12345",
    coordinates: PICKUP,
  };
});

afterEach(() => {
  if (savedEnv.BURGONOMICS_ENV === undefined) delete process.env.BURGONOMICS_ENV;
  else process.env.BURGONOMICS_ENV = savedEnv.BURGONOMICS_ENV;
  config.borzo = { ...savedCfg.borzo };
  config.shadowfax = { ...savedCfg.shadowfax };
  config.porter = { ...savedCfg.porter };
  config.mock = { ...savedCfg.mock };
  config.dispatch = { ...savedCfg.dispatch };
  config.petpooja = { ...savedCfg.petpooja };
  vi.restoreAllMocks();
});

const baseOrder = (extra: Record<string, any> = {}) => ({
  branchId: "br_1",
  store: {
    name: "Burgonomics CG Road",
    address: "101 Navrangpura Main Rd",
    area: "Navrangpura",
    city: "Ahmedabad",
    phone: "+91 98250 12345",
  },
  deliveryAddress: {
    full: "102 Shivalik Highstreet",
    city: "Ahmedabad",
    lat: DROP.lat,
    lng: DROP.lng,
  },
  customerName: "Aarav",
  customerPhone: "+91 99999 88888",
  paymentChannel: "razorpay",
  paymentStatus: "completed",
  status: { code: "READY_FOR_PICKUP", label: "Ready for pickup", kind: "in_progress", terminal: false },
  items: [{ quantity: 3 }],
  ...extra,
});

describe("dispatch & petpooja verified bug regressions", () => {
  it("pickupAddressBlock reads order.store.* with branch fallbacks", () => {
    expect(
      pickupAddressBlock({
        store: {
          name: "Store Name",
          address: "12 CG Road",
          area: "Navrangpura",
          city: "Ahmedabad",
        },
        branchName: "Legacy Name",
        branchState: "Gujarat",
        branchPincode: "380009",
      })
    ).toBe("Store Name, 12 CG Road, Navrangpura, Ahmedabad, Gujarat, 380009");
  });

  it("borzo weight returns clamped integer, order_is_duplicate preserves namedOrderId, order_cannot_be_canceled is 409", async () => {
    expect(deriveBorzoTotalWeightKg({ items: [{ quantity: 3 }] })).toBe(2);
    expect(Number.isInteger(deriveBorzoTotalWeightKg({ items: [{ quantity: 5 }] }))).toBe(true);

    const cannotCancel = classifyBorzoError("borzo", 400, {
      is_successful: false,
      errors: ["order_cannot_be_canceled"],
    });
    expect((cannotCancel as any).statusCode).toBe(409);

    fetchHandler = () =>
      okJson(
        {
          is_successful: false,
          errors: ["order_is_duplicate"],
          order: { order_id: "BZ-DUP-77" },
        },
        400
      );
    await expect(
      borzoAdapter.book({
        pickup: PICKUP,
        drop: DROP,
        orderId: "cr_dup",
        customerName: "Aarav",
        customerPhone: "+91 99999 88888",
        order: baseOrder(),
        quote: {
          provider: "borzo",
          outcome: "ok",
          fare: 50,
          distanceKm: 3,
          pickupEtaMinutes: 8,
          quoteId: "q1",
          expiresAt: Date.now() + 60_000,
          source: "test",
        },
      })
    ).rejects.toThrow(/BZ-DUP-77/);
  });

  it("shadowfax book reads rider_name/rider_phone and pre-order quote sends paid:'true'", async () => {
    expect(
      buildShadowfaxServiceabilityPayload({ pickup: PICKUP, drop: DROP })
    ).toMatchObject({ paid: "true", order_value: 0 });
    expect(
      buildShadowfaxServiceabilityPayload({
        pickup: PICKUP,
        drop: DROP,
        order: { paymentChannel: "razorpay", paymentStatus: "pending" },
      })
    ).toMatchObject({ paid: "false" });

    fetchHandler = () =>
      okJson({
        message: "ok",
        data: {
          sfx_order_id: 998877,
          rider_details: { rider_name: "Kiran Patel", rider_phone: "9825011223" },
        },
      });
    const booked = await shadowfaxAdapter.book({
      pickup: PICKUP,
      drop: DROP,
      orderId: "cr_sfx_1",
      customerName: "Aarav",
      customerPhone: "+91 99999 88888",
      order: baseOrder(),
      quote: {
        provider: "shadowfax",
        outcome: "ok",
        fare: 60,
        distanceKm: 3,
        pickupEtaMinutes: 8,
        quoteId: "q_sfx",
        expiresAt: Date.now() + 60_000,
        source: "test",
      },
    });
    expect(booked).toMatchObject({
      kind: "booked",
      riderName: "Kiran Patel",
      riderPhone: "9825011223",
    });
  });

  it("shadowfax.reconcile parses string coords and does not rewind at_pickup on ALLOTTED", () => {
    const patch = buildShadowfaxPollPatch(
      {
        dispatchProvider: "shadowfax",
        dispatchOrderId: "21030620",
        deliveryStatus: "dispatched",
        riderArrivedAtStore: true,
        riderName: "Kiran",
        riderPhone: "9825011223",
        delivery: { status: "at_pickup", assignedAt: "OLD_TS" },
      },
      {
        status: "ALLOTTED",
        rider_details: {
          rider_name: "Kiran",
          rider_phone: "9825011223",
          rider_location: { lat: "23.0225", lng: "72.5714" },
        },
      },
      "NOW_TS"
    );
    expect(patch).not.toBeNull();
    expect(patch?.delivery?.status).toBe("at_pickup");
    expect(patch?.delivery?.assignedAt).toBe("OLD_TS");
    expect(patch?.delivery?.riderLocation).toEqual({ lat: 23.0225, lng: 72.5714 });

    const emptyCoord = buildShadowfaxPollPatch(
      { dispatchProvider: "shadowfax", dispatchOrderId: "21030620", deliveryStatus: "dispatched" },
      { status: "ALLOTTED", rider_details: { rider_name: "K", rider_phone: "99", rider_location: { lat: "", lng: null } } },
      "NOW_TS"
    );
    expect(emptyCoord?.delivery?.riderLocation).toBeUndefined();
  });

  it("borzo.reconcile treats order.status=active + delivery.status=planned as DRIVER_ALLOCATED", async () => {
    savedDocs["orders/ord_brz_active_planned"] = baseOrder({
      deliveryStatus: "dispatched",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "550099",
      borzoOrderId: "550099",
      updatedAt: { toMillis: () => Date.now() - 40 * 60 * 1000 },
    });
    fetchHandler = () =>
      okJson({
        is_successful: true,
        orders: [
          {
            order_id: 550099,
            status: "active",
            courier: { name: "Rohan", surname: "Shah", phone: "919825012345" },
            points: [
              { point_id: 1, delivery: null },
              {
                point_id: 2,
                tracking_url: "https://borzo.in/track/550099",
                delivery: { status: "planned" },
              },
            ],
          },
        ],
      });
    const res = await pollActiveBorzoOrdersWorker();
    expect(res.updatedCount).toBe(1);
    expect(savedDocs["orders/ord_brz_active_planned"].riderName).toContain("Rohan");
    expect(savedDocs["orders/ord_brz_active_planned"].delivery?.status).toBe("rider_assigned");
  });

  it("dispatch.webhooks prevents DRIVER_ALLOCATED rewind from at_pickup and extracts rider/points on STARTED_DELIVERY & DELIVERED", () => {
    const atPickup = computeWebhookEventPatch(
      {
        deliveryStatus: "dispatched",
        riderArrivedAtStore: true,
        delivery: { status: "at_pickup", assignedAt: "OLD_ASSIGN" },
      },
      "DRIVER_ALLOCATED",
      "ALLOTTED",
      "shadowfax",
      "SF-1",
      { rider_name: "New Name" },
      {},
      undefined,
      null
    );
    expect(atPickup.updateData.delivery.status).toBe("at_pickup");
    expect(atPickup.updateData.delivery.assignedAt).toBe("OLD_ASSIGN");
    expect(atPickup.updateData.riderName).toBe("New Name");

    const started = computeWebhookEventPatch(
      { deliveryStatus: "dispatched", delivery: { status: "pending" } },
      "STARTED_DELIVERY",
      "DISPATCHED",
      "borzo",
      "BZ-1",
      {
        rider_name: "Asha",
        rider_contact: "9876543210",
        order: { points: [{}, { tracking_url: "https://track.borzo.in/x" }] },
      },
      {},
      undefined,
      null
    );
    expect(started.updateData.riderName).toBe("Asha");
    expect(started.updateData.riderPhone).toBe("9876543210");
    expect(started.updateData.riderTrackingUrl).toBe("https://track.borzo.in/x");
    expect(started.updateData.delivery.trackingUrl).toBe("https://track.borzo.in/x");

    const delivered = computeWebhookEventPatch(
      { deliveryStatus: "in_transit", delivery: { status: "in_transit" } },
      "DELIVERED",
      "DELIVERED",
      "shadowfax",
      "SF-1",
      { rider_name: "Asha", rider_contact: "9876543210", track_url: "https://track.sfx.in/y" },
      {},
      undefined,
      null
    );
    expect(delivered.updateData.riderName).toBe("Asha");
    expect(delivered.updateData.riderTrackingUrl).toBe("https://track.sfx.in/y");
  });

  it("dispatch.webhooks accepts numeric order_id & string coords for shadowfaxLocation and writes qualified map + guards null clock", async () => {
    savedDocs["orders/ord_corr_1"] = baseOrder({
      dispatchStatus: "needs_reconciliation",
      dispatchGeneration: 1,
      dispatchPendingCorrelation: {
        token: "cr_tok_1",
        provider: "borzo",
        generation: 1,
        branchId: "br_1",
        orderId: "ord_corr_1",
      },
    });
    savedDocs["dispatch_correlation_map/cr_tok_1"] = {
      orderId: "ord_corr_1",
      provider: "borzo",
      generation: 1,
      branchId: "br_1",
    };

    const payload = {
      event_type: "order_changed",
      order: {
        order_id: 777111,
        status: "active",
        points: [{ client_order_id: "cr_tok_1", tracking_url: "https://track.borzo.in/777111" }],
      },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, computeHmacSha256(raw, "whsec_borzo"), payload);

    expect(savedDocs["dispatch_order_map_provider/borzo_777111"]?.orderId).toBe("ord_corr_1");
    expect(savedDocs["orders/ord_corr_1"].lastProviderEventAtMs).toBeNull();

    // Now an ancient timestamped event arrives after the null-clock event — must park stale_provider_event!
    const ancient = {
      event_type: "order_changed",
      event_datetime: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      order: { order_id: 777111, status: "active" },
    };
    const ancientRaw = JSON.stringify(ancient);
    await handleDispatchWebhook("borzo", ancientRaw, computeHmacSha256(ancientRaw, "whsec_borzo"), ancient);
    expect(
      Object.values(savedDocs).some((d: any) => d?.reason === "stale_provider_event")
    ).toBe(true);

    // Shadowfax location with numeric order_id and string lat/lng resolves cleanly.
    savedDocs["orders/ord_sfx_loc"] = baseOrder({
      dispatchProvider: "shadowfax",
      dispatchOrderId: "223344",
      deliveryStatus: "in_transit",
      dispatchStatus: "dispatched",
    });
    savedDocs["dispatch_order_map_provider/shadowfax_223344"] = {
      orderId: "ord_sfx_loc",
      provider: "shadowfax",
    };
    const locPayload = {
      order_id: 223344,
      rider_latitude: "23.025",
      rider_longitude: "72.55",
      timestamp: Date.now(),
    };
    const locRaw = JSON.stringify(locPayload);
    await handleDispatchWebhook("shadowfax", locRaw, computeHmacSha256(locRaw, "whsec_sfx"), locPayload);
    expect(savedDocs["orders/ord_sfx_loc"].delivery?.riderLocation).toEqual({
      lat: 23.025,
      lng: 72.55,
    });

    // Empty string coords must NOT be treated as RIDER_LOCATION_UPDATE
    const badLoc = { order_id: 223344, rider_latitude: "", rider_longitude: "72.55", timestamp: Date.now() };
    const badRaw = JSON.stringify(badLoc);
    await handleDispatchWebhook("shadowfax", badRaw, computeHmacSha256(badRaw, "whsec_sfx"), badLoc);
    expect(Object.values(savedDocs).some((d: any) => d?.reason === "unknown_event")).toBe(true);
  });

  it("dispatchBook marks quote-only nonRetryableAccountFailure as needsRebook:false & nonRetryable:true", async () => {
    config.shadowfax.enabled = false;
    savedDocs["orders/ord_quote_bal"] = baseOrder();
    fetchHandler = () =>
      okJson({ is_successful: false, errors: ["insufficient_balance"] }, 400);

    await expect(
      dispatchBook({ orderId: "ord_quote_bal", staffName: "Ops" })
    ).rejects.toMatchObject({ nonRetryable: true });
    expect(savedDocs["orders/ord_quote_bal"].needsRebook).toBe(false);
    expect(savedDocs["orders/ord_quote_bal"].rebookTrigger).toBeNull();
  });

  it("dispatchBook rebook appends replaced booking to dispatchReleasedBindings and clears stale arrival/cancel fields", async () => {
    config.borzo.enabled = false;
    savedDocs["orders/ord_rebook_clean"] = baseOrder({
      deliveryStatus: "rider_cancelled",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-PRIOR-1",
      borzoOrderId: "BZ-PRIOR-1",
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      riderArrivedAtStore: true,
      riderArrivedAt: "OLD_ARRIVAL",
      riderCancellationReason: "old cancel",
      delivery: {
        status: "rider_cancelled",
        riderArrivedAt: "OLD_ARRIVAL",
        riderCancellationReason: "old cancel",
      },
    });
    fetchHandler = (url) => {
      if (url.includes("order-serviceability")) {
        return okJson({ serviceable: true, delivery_cost: 60, estimated_pickup_time: 5 });
      }
      return okJson({ data: { sfx_order_id: 556677, rider_details: { rider_name: "Raj", rider_phone: "9999900000" } } });
    };

    const res = await dispatchBook({ orderId: "ord_rebook_clean", staffName: "Ops", quotedFare: 60 });
    expect(res.provider).toBe("shadowfax");
    const doc = savedDocs["orders/ord_rebook_clean"];
    expect(doc.dispatchProvider).toBe("shadowfax");
    expect(doc.dispatchOrderId).toBe("556677");
    expect(doc.dispatchReleasedBindings).toEqual([
      expect.objectContaining({ provider: "borzo", providerOrderId: "BZ-PRIOR-1" }),
    ]);
    expect(doc.riderArrivedAtStore).toBe(false);
    expect(doc.riderArrivedAt).toBeNull();
    expect(doc.riderCancellationReason).toBeNull();
    expect(doc.delivery.riderArrivedAt).toBeNull();
    expect(doc.delivery.riderCancellationReason).toBeNull();
  });

  it("dispatchBook failover needsFareConfirm includes preferredProvider and autoRebookDispatchWorker passes it on retry", async () => {
    savedDocs["orders/ord_failover_confirm"] = baseOrder({
      needsRebook: true,
      rebookTrigger: "dispatch_failed",
      dispatchQuote: {
        providers: [{ provider: "borzo", outcome: "ok", fare: 50 }],
      },
    });
    fetchHandler = (url, init) => {
      if (url.includes("/calculate-order")) {
        return okJson({ is_successful: true, order: { payment_amount: "50.00" } });
      }
      if (url.includes("/create-order")) {
        return okJson({ is_successful: false, errors: ["invalid_parameters"] }, 400);
      }
      if (url.includes("order-serviceability")) {
        return okJson({ serviceable: true, delivery_cost: 80, estimated_pickup_time: 5 });
      }
      if (url.includes("/api/v2/orders/")) {
        return okJson({ data: { sfx_order_id: 889900, rider_details: { rider_name: "Sam", rider_phone: "9876500000" } } });
      }
      return okJson({ init }, 404);
    };

    const first = await dispatchBook({ orderId: "ord_failover_confirm", staffName: "Ops", quotedFare: 50 });
    expect(first).toMatchObject({
      needsFareConfirm: true,
      provider: "shadowfax",
      preferredProvider: "shadowfax",
      newFare: 80,
    });

    // Reset borzo fail so auto-rebook retries with preferredProvider=shadowfax.
    savedDocs["orders/ord_failover_auto"] = baseOrder({
      needsRebook: true,
      rebookTrigger: "dispatch_failed",
      dispatchQuote: {
        providers: [{ provider: "borzo", outcome: "ok", fare: 50 }],
      },
    });
    const autoRes = await autoRebookDispatchWorker();
    expect(autoRes.rebooked).toBe(2);
    expect(savedDocs["orders/ord_failover_confirm"].dispatchProvider).toBe("shadowfax");
    expect(savedDocs["orders/ord_failover_auto"].dispatchProvider).toBe("shadowfax");
  });

  it("savePorterManualBooking restores RIDER_CANCELLED, appends prior binding, and clears stale arrival/cancel fields", async () => {
    savedDocs["orders/ord_paste_restore"] = baseOrder({
      status: { code: "RIDER_CANCELLED", label: "Rider cancelled", kind: "in_progress", terminal: false },
      deliveryStatus: "rider_cancelled",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-OLD-9",
      borzoOrderId: "BZ-OLD-9",
      riderArrivedAtStore: true,
      riderArrivedAt: "OLD_TS",
      riderCancellationReason: "no rider",
      dispatchProviderCancel: "manual-required",
      dispatchCancelAlert: { message: "old" },
      delivery: {
        status: "rider_cancelled",
        riderArrivedAt: "OLD_TS",
        riderCancellationReason: "no rider",
      },
    });

    await savePorterManualBooking({
      orderId: "ord_paste_restore",
      porterOrderId: "PRTR-12345",
      staffName: "Ops",
    });

    const doc = savedDocs["orders/ord_paste_restore"];
    expect(doc.status.code).toBe("READY_FOR_PICKUP");
    expect(doc.dispatchProvider).toBe("porter");
    expect(doc.dispatchReleasedBindings).toEqual([
      expect.objectContaining({ provider: "borzo", providerOrderId: "BZ-OLD-9" }),
    ]);
    expect(doc.riderArrivedAtStore).toBe(false);
    expect(doc.riderArrivedAt).toBeNull();
    expect(doc.riderCancellationReason).toBeNull();
    expect(doc.dispatchProviderCancel).toBeNull();
    expect(doc.dispatchCancelAlert).toBeNull();
    expect(doc.delivery.riderArrivedAt).toBeNull();
    expect(doc.delivery.riderCancellationReason).toBeNull();
  });

  it("flushPetpoojaRiderStatusPush handles 5th concurrent nudge without dropping or leaking, releases lease on commit tx error, and sets pendingRetry on Order Id not found", async () => {
    savedDocs["orders/ord_pp_1"] = {
      branchId: "br_1",
      fulfillment: "delivery",
      petpoojaStatus: "synced",
      petpoojaOrderId: "PP-1",
      deliveryStatus: "dispatched",
      riderName: "Ravi",
      riderPhone: "9876543210",
      delivery: { status: "rider_assigned" },
    };

    // 1. Order Id not found sets petpoojaRiderPendingRetry: true
    fetchHandler = () =>
      okJson({ code: "400", success: "failed", message: "Order Id not found." }, 400);
    const failed = await pushPetpoojaRiderStatusForOrder("ord_pp_1");
    expect(failed.ok).toBe(false);
    expect(savedDocs["orders/ord_pp_1"].petpoojaRiderPendingRetry).toBe(true);

    // 2. Post-HTTP commit tx failure releases lease instead of holding 60s
    fetchHandler = async () => {
      txHooks.failNextTx = true;
      return okJson({ code: "200", success: "success", message: "saved" }, 200);
    };
    const commitErr = await pushPetpoojaRiderStatusForOrder("ord_pp_1");
    expect(commitErr.ok).toBe(false);
    expect(savedDocs["orders/ord_pp_1"].petpoojaRiderStatusInFlight).toBeNull();
    expect(savedDocs["orders/ord_pp_1"].petpoojaRiderPendingRetry).toBe(true);

    // 3. 5th concurrent nudge during pass 4 triggers a fresh pass after cap (no drop, no leak)
    let calls = 0;
    let releaseCall4!: () => void;
    let extraCall5: Promise<any> | null = null;
    const extraPromises: Array<Promise<any>> = [];
    const call4Started = new Promise<void>((r) => {
      fetchHandler = async () => {
        calls += 1;
        if (calls <= 3) {
          extraPromises.push(flushPetpoojaRiderStatusPush("ord_pp_1"));
        } else if (calls === 4) {
          r();
          await new Promise<void>((res) => {
            releaseCall4 = res;
          });
        }
        return okJson({ code: "400", success: "failed", message: "Order Id not found." }, 400);
      };
    });
    const p1 = flushPetpoojaRiderStatusPush("ord_pp_1");
    await call4Started;
    extraCall5 = flushPetpoojaRiderStatusPush("ord_pp_1");
    releaseCall4();
    await Promise.all([p1, ...extraPromises, extraCall5]);
    expect(calls).toBe(5);
  });

  it("dispatchBook stale generation does not overwrite a newer booking on releaseClaimFailed / PROVIDER_BOOK_AMBIGUOUS", async () => {
    savedDocs["orders/ord_stale_gen"] = baseOrder({ dispatchGeneration: 0 });
    let bumpDone = false;
    fetchHandler = (url) => {
      if (url.includes("/calculate-order")) {
        return okJson({ is_successful: true, order: { payment_amount: "50.00" } });
      }
      if (url.includes("/create-order")) {
        if (!bumpDone) {
          bumpDone = true;
          savedDocs["orders/ord_stale_gen"] = {
            ...savedDocs["orders/ord_stale_gen"],
            dispatchGeneration: 9,
            dispatchProvider: "shadowfax",
            dispatchOrderId: "SFX-NEW-9",
            dispatchStatus: "dispatched",
            deliveryStatus: "dispatched",
          };
        }
        return okJson({ is_successful: false, errors: ["order_is_duplicate"] }, 400);
      }
      return okJson({ serviceable: false }, 404);
    };
    config.shadowfax.enabled = false;
    await expect(
      dispatchBook({ orderId: "ord_stale_gen", staffName: "Ops", quotedFare: 50 })
    ).rejects.toMatchObject({ code: "PROVIDER_BOOK_AMBIGUOUS" });
    expect(savedDocs["orders/ord_stale_gen"].dispatchGeneration).toBe(9);
    expect(savedDocs["orders/ord_stale_gen"].dispatchProvider).toBe("shadowfax");
    expect(savedDocs["orders/ord_stale_gen"].dispatchOrderId).toBe("SFX-NEW-9");
    expect(savedDocs["orders/ord_stale_gen"].dispatchStatus).toBe("dispatched");
  });

  it("dispatch.webhooks redelivery of already-processed event re-flushes Petpooja when petpoojaRiderPendingRetry is true", async () => {
    savedDocs["orders/ord_retry_redelivery"] = baseOrder({
      fulfillment: "delivery",
      petpoojaStatus: "synced",
      petpoojaOrderId: "PP-99",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-RETRY-99",
      deliveryStatus: "dispatched",
      riderName: "Ravi",
      riderPhone: "9876543210",
      delivery: { status: "rider_assigned" },
      petpoojaRiderPendingRetry: true,
    });
    savedDocs["dispatch_order_map_provider/borzo_BZ-RETRY-99"] = {
      orderId: "ord_retry_redelivery",
      provider: "borzo",
    };
    fetchHandler = () =>
      okJson({ code: "200", success: "success", message: "Rider status saved successfully." }, 200);

    const payload = {
      event_type: "order_changed",
      order: { order_id: "BZ-RETRY-99", status: "active", points: [{ client_order_id: "ord_retry_redelivery" }] },
    };
    const raw = JSON.stringify(payload);
    const sig = computeHmacSha256(raw, "whsec_borzo");
    await handleDispatchWebhook("borzo", raw, sig, payload);
    const callsAfterFirst = fetchCalls.length;
    expect(callsAfterFirst).toBe(1);
    expect(savedDocs["orders/ord_retry_redelivery"].petpoojaRiderPendingRetry).toBe(false);

    // Simulate transient retry flag flipping back on for a duplicate redelivery.
    savedDocs["orders/ord_retry_redelivery"].petpoojaRiderPendingRetry = true;
    savedDocs["orders/ord_retry_redelivery"].petpoojaRiderLastSentRank = 0;
    await handleDispatchWebhook("borzo", raw, sig, payload);
    expect(fetchCalls.length).toBe(2);
    expect(savedDocs["orders/ord_retry_redelivery"].petpoojaRiderPendingRetry).toBe(false);
  });
});
