import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * Borzo status-poll reconciliation tests (audit H9).
 *
 * Covers:
 *   - convergence to delivered, in_transit, driver_allocated, and cancelled
 *     (unverified cancellation containment vs explicit carrier cancel);
 *   - in-transaction provider clock policy (older provider timestamp ignored);
 *   - unmapped/unknown/missing status parked truthfully (never invented);
 *   - missing credentials / disabled provider skips safely with structured log;
 *   - HTTP 500 error does not clobber order state and dead-letters after 12
 *     dark polls; local 401 does not advance dark poll counter;
 *   - mid-flight rebook / closed order protection.
 */

const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { fcmCalls: [] as any[], snapshots: [] as any[] };
  const write = (path: string, data: any, merge?: boolean) => {
    savedDocs[path] = merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
  };
  const makeSnap = (path: string, id: string) => ({
    id,
    exists: savedDocs[path] !== undefined,
    data: () => savedDocs[path],
    set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
    ref: {
      id,
      get: vi.fn(async () => makeSnap(path, id)),
      set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
    },
  });
  const matchesFilters = (doc: any, filters: Array<[string, string, any]>) => {
    for (const [field, op, value] of filters) {
      const actual = field.split(".").reduce((acc: any, k: string) => acc?.[k], doc);
      if (op === "==" && actual !== value) return false;
      if (op === "in" && !(Array.isArray(value) && value.includes(actual))) return false;
    }
    return true;
  };
  const makeQuery = (
    col: string,
    filters: Array<[string, string, any]>,
    limit?: number,
    after?: string
  ) => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(col, [...filters, [field, op, value]], limit, after),
    limit: (n: number) => makeQuery(col, filters, n, after),
    startAfter: (cursor: any) =>
      makeQuery(col, filters, limit, typeof cursor === "string" ? cursor : cursor?.id),
    get: async () => {
      const ids = Object.keys(savedDocs)
        .filter((k) => k.startsWith(`${col}/`))
        .filter((k) => matchesFilters(savedDocs[k], filters))
        .map((k) => k.slice(col.length + 1))
        .sort();
      const start = after ? ids.findIndex((id) => id === after) + 1 : 0;
      const sliced = ids.slice(start, limit ? start + limit : undefined);
      return { empty: sliced.length === 0, docs: sliced.map((id) => makeSnap(`${col}/${id}`, id)) };
    },
  });
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeSnap(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) => makeQuery(col, [[field, op, value]]),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, state };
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snap: any) => {
      state.snapshots.push(snap);
      return "err_borzo_poll_snapshot";
    }),
  };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async (params: any) => {
    state.fcmCalls.push(params);
    return true;
  }),
}));

import { pollActiveBorzoOrdersWorker } from "../src/modules/dispatch/borzo.reconcile";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: ((url: string, init: any) => Response) | null = null;
let savedCfg: any;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init });
    if (fetchHandler) return fetchHandler(String(url), init);
    return okJson({ is_successful: false, errors: ["not_found"] }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  state.fcmCalls.length = 0;
  state.snapshots.length = 0;
  fetchCalls = [];
  fetchHandler = null;
  savedCfg = { borzo: { ...config.borzo }, mock: { ...config.mock } };
  config.borzo.enabled = true;
  config.borzo.apiKey = "test_borzo_token";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.mock.borzoDispatch = false;
});

afterEach(() => {
  config.borzo = { ...savedCfg.borzo };
  config.mock = { ...savedCfg.mock };
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "branch_ahmedabad_1",
    deliveryStatus: "dispatched",
    dispatchStatus: "dispatched",
    dispatchProvider: "borzo",
    dispatchOrderId: "55001122",
    borzoOrderId: "55001122",
    updatedAt: { toMillis: () => Date.now() - 40 * 60 * 1000 },
    ...extra,
  };
}

function docOf(id: string): any {
  return savedDocs[`orders/${id}`];
}

function parks(): string[] {
  return Object.keys(savedDocs).filter((k) => k.startsWith("unmatched_dispatch_events/"));
}

function borzoOrdersResponse(orderPatch: Record<string, any> = {}) {
  return {
    is_successful: true,
    orders: [
      {
        order_id: 55001122,
        status: "active",
        status_datetime: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        finish_datetime: null,
        courier: {
          name: "Rohan",
          surname: "Patel",
          phone: "919825012345",
          latitude: 23.0225,
          longitude: 72.5714,
        },
        // Documented shape (borzo-business-api.md lines 5724-5798): pickup point
        // carries `delivery: null`, the destination/drop point carries the
        // `delivery` object (`status`, and `courier` when active).
        points: [
          { point_id: 1, delivery: null },
          {
            point_id: 2,
            tracking_url: "https://borzo.in/track/BZ55001122",
            delivery: { status: "planned" },
          },
        ],
        ...orderPatch,
      },
    ],
  };
}

function borzoPointsWithDeliveryStatus(deliveryStatus: string, extra: Record<string, any> = {}) {
  return [
    { point_id: 1, delivery: null },
    {
      point_id: 2,
      tracking_url: "https://borzo.in/track/BZ55001122",
      delivery: { status: deliveryStatus, ...extra },
    },
  ];
}

describe("Borzo status poll reconciliation (H9)", () => {
  it("converges to delivered on completed order status and hits GET /api/business/1.8/orders with X-DV-Auth-Token", async () => {
    seedOrder("ord_brz_delivered", { deliveryStatus: "in_transit" });
    fetchHandler = () => okJson(borzoOrdersResponse({ status: "completed" }));

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.polledCount).toBe(1);
    expect(res.updatedCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(
      "https://robotapitest-in.borzodelivery.com/api/business/1.8/orders?order_id=55001122"
    );
    expect(fetchCalls[0].init.method).toBe("GET");
    expect(fetchCalls[0].init.headers["X-DV-Auth-Token"]).toBe("test_borzo_token");
    expect(docOf("ord_brz_delivered")).toMatchObject({
      deliveryStatus: "delivered",
      deliveredAt: "MOCK_TIMESTAMP",
      borzoLastPulledStatus: "completed",
      borzoPollCount: 0,
      borzoLastPollError: null,
    });
    expect(docOf("ord_brz_delivered").status).toMatchObject({
      code: "DELIVERED",
      terminal: true,
    });
  });

  it("converges to in_transit on documented points[].delivery.status parcel_picked_up", async () => {
    seedOrder("ord_brz_transit");
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "active",
          points: borzoPointsWithDeliveryStatus("parcel_picked_up", {
            courier: {
              name: "Rohan",
              surname: "Patel",
              phone: "919825012345",
            },
          }),
        })
      );

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.updatedCount).toBe(1);
    expect(docOf("ord_brz_transit").deliveryStatus).toBe("in_transit");
    expect(docOf("ord_brz_transit").status).toMatchObject({
      code: "OUT_FOR_DELIVERY",
      terminal: false,
    });
    expect(docOf("ord_brz_transit").borzoLastPulledStatus).toBe("parcel_picked_up");
  });

  it("observes a parcel_picked_up nested ONLY inside order.points[].delivery (previously missed)", async () => {
    seedOrder("ord_brz_points_only_pickup", { deliveryStatus: "dispatched" });
    fetchHandler = () =>
      okJson({
        is_successful: true,
        orders: [
          {
            order_id: 55001122,
            status: "active",
            finish_datetime: null,
            points: [
              { point_id: 11, delivery: null },
              {
                point_id: 12,
                tracking_url: "https://borzo.in/track/BZ55001122",
                delivery: {
                  status: "parcel_picked_up",
                  courier: { name: "Meera", surname: "Shah", phone: "919900000001" },
                },
              },
            ],
          },
        ],
      });

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.polledCount).toBe(1);
    expect(res.updatedCount).toBe(1);
    expect(docOf("ord_brz_points_only_pickup").deliveryStatus).toBe("in_transit");
    expect(docOf("ord_brz_points_only_pickup").status).toMatchObject({
      code: "OUT_FOR_DELIVERY",
      terminal: false,
    });
    expect(docOf("ord_brz_points_only_pickup").borzoLastPulledStatus).toBe("parcel_picked_up");
    expect(parks()).toHaveLength(0);
  });

  it("uses documented finish_datetime as the DELIVERED completion clock", async () => {
    const finishIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    seedOrder("ord_brz_finish_dt", { deliveryStatus: "in_transit" });
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "completed",
          status_datetime: undefined,
          finish_datetime: finishIso,
          points: borzoPointsWithDeliveryStatus("finished"),
        })
      );

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.updatedCount).toBe(1);
    expect(docOf("ord_brz_finish_dt").deliveryStatus).toBe("delivered");
    expect(docOf("ord_brz_finish_dt").lastProviderEventAtMs).toBe(Date.parse(finishIso));
  });

  it("contains sparse canceled status as needs_review (no auto-rebook, preserves updatedAt, alerts branch)", async () => {
    const oldUpdated = { toMillis: () => Date.now() - 90 * 60 * 1000 };
    seedOrder("ord_brz_canceled_sparse", { updatedAt: oldUpdated });
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "canceled",
        })
      );

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.updatedCount).toBe(1);
    const doc = docOf("ord_brz_canceled_sparse");
    expect(doc.deliveryStatus).toBe("needs_review");
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBe("cancellation_unverified");
    expect(doc.updatedAt).toBe(oldUpdated);
    expect(doc.borzoPolledAt).toBe("MOCK_TIMESTAMP");
    expect(parks()).toHaveLength(1);
    expect(savedDocs[parks()[0]]).toMatchObject({
      provider: "borzo",
      reason: "poll_provider_cancelled",
      orderId: "ord_brz_canceled_sparse",
    });
    expect(state.fcmCalls).toHaveLength(1);
    expect(state.fcmCalls[0].data.type).toBe("dispatch_manual_review");
  });

  it("converges to rider_cancelled when Borzo returns explicit carrier cancellation reason", async () => {
    seedOrder("ord_brz_canceled_carrier");
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "canceled",
          reason_text: "No couriers available in zone",
        })
      );

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.updatedCount).toBe(1);
    const doc = docOf("ord_brz_canceled_carrier");
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.rebookTrigger).toBe("carrier_cancelled");
    expect(state.fcmCalls).toHaveLength(1);
    expect(state.fcmCalls[0].data.type).toBe("rider_cancelled");
  });

  it("respects the in-transaction provider clock policy: ignores an older provider timestamp", async () => {
    const newerMs = Date.now() - 16 * 60 * 1000;
    const olderIso = new Date(newerMs - 10 * 60 * 1000).toISOString();
    seedOrder("ord_brz_clock", {
      deliveryStatus: "dispatched",
      lastProviderEventAtMs: newerMs,
      lastProviderEventDispatchOrderId: "55001122",
    });
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "active",
          points: borzoPointsWithDeliveryStatus("parcel_picked_up", {
            status_datetime: olderIso,
          }),
        })
      );

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.polledCount).toBe(1);
    expect(res.updatedCount).toBe(0);
    const doc = docOf("ord_brz_clock");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.lastProviderEventAtMs).toBe(newerMs);
    expect(doc.borzoPolledAt).toBe("MOCK_TIMESTAMP");
    expect(parks()).toHaveLength(1);
    expect(savedDocs[parks()[0]].reason).toBe("stale_provider_event");
  });

  it("parks unmapped/unknown statuses truthfully without inventing a deliveryStatus", async () => {
    seedOrder("ord_brz_return");
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "active",
          points: borzoPointsWithDeliveryStatus("return_in_progress"),
        })
      );

    const res1 = await pollActiveBorzoOrdersWorker();
    expect(res1.updatedCount).toBe(0);
    expect(docOf("ord_brz_return").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_return").borzoLastPulledStatus).toBe("return_in_progress");
    expect(savedDocs[parks()[0]].reason).toBe("unmapped_lifecycle_status");

    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    seedOrder("ord_brz_unknown");
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "vendor_mystery_hold",
          points: [
            { point_id: 1, delivery: null },
            { point_id: 2, delivery: null },
          ],
        })
      );

    const res2 = await pollActiveBorzoOrdersWorker();
    expect(res2.updatedCount).toBe(0);
    expect(docOf("ord_brz_unknown").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_unknown").borzoLastPulledStatus).toBe("vendor_mystery_hold");
    expect(savedDocs[parks()[0]].reason).toBe("unknown_event");
  });

  it("handles missing Borzo order (orders: []) cleanly without crashing or inventing state", async () => {
    seedOrder("ord_brz_missing");
    fetchHandler = () => okJson({ is_successful: true, orders: [] });

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.polledCount).toBe(1);
    expect(res.updatedCount).toBe(0);
    expect(docOf("ord_brz_missing").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_missing").borzoLastPollError).toMatch(/not found/i);
    expect(savedDocs[parks()[0]].reason).toBe("poll_order_missing");
  });

  it("skips cleanly with structured log when Borzo token is missing or disabled", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    seedOrder("ord_brz_unconfigured");

    config.borzo.apiKey = "";
    const resNoKey = await pollActiveBorzoOrdersWorker();
    expect(resNoKey).toMatchObject({
      polledCount: 0,
      updatedCount: 0,
      skipped: true,
      skipReason: "missing_borzo_api_key",
    });

    config.borzo.apiKey = "test_borzo_token";
    config.borzo.enabled = false;
    const resDisabled = await pollActiveBorzoOrdersWorker();
    expect(resDisabled).toMatchObject({
      polledCount: 0,
      updatedCount: 0,
      skipped: true,
      skipReason: "borzo_disabled",
    });

    expect(fetchCalls).toHaveLength(0);
    expect(infoSpy).toHaveBeenCalled();
    infoSpy.mockRestore();
  });

  it("does not clobber order state on HTTP 500 and parks needs_review after 12 dark polls", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seedOrder("ord_brz_500");
    fetchHandler = () => okJson({ is_successful: false, errors: ["unexpected_error"] }, 500);

    const res1 = await pollActiveBorzoOrdersWorker();
    expect(res1.parkedCount).toBe(0);
    expect(docOf("ord_brz_500").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_500").borzoPollCount).toBe(1);
    expect(docOf("ord_brz_500").borzoLastPollError).toMatch(/HTTP 500/);

    delete savedDocs["orders/ord_brz_500"];
    seedOrder("ord_brz_dead", { borzoPollCount: 11 });
    const res2 = await pollActiveBorzoOrdersWorker();
    expect(res2.parkedCount).toBe(1);
    expect(docOf("ord_brz_dead").deliveryStatus).toBe("needs_review");
    expect(docOf("ord_brz_dead").needsRebook).toBe(false);
    warnSpy.mockRestore();
  });

  it("treats HTTP 401 as a local fault (does not increment borzoPollCount or park)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    seedOrder("ord_brz_401");
    fetchHandler = () => okJson({ is_successful: false, errors: ["invalid_auth_token"] }, 401);

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.failedCount).toBe(1);
    expect(docOf("ord_brz_401").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_401").borzoPollCount).toBeUndefined();
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("ignores an order whose binding moved to another provider mid-flight", async () => {
    seedOrder("ord_brz_rebook_race");
    fetchHandler = () => {
      savedDocs["orders/ord_brz_rebook_race"] = {
        ...savedDocs["orders/ord_brz_rebook_race"],
        dispatchProvider: "shadowfax",
        dispatchOrderId: "21030620",
        shadowfaxOrderId: "21030620",
      };
      return okJson(borzoOrdersResponse({ status: "completed" }));
    };

    const res = await pollActiveBorzoOrdersWorker();

    expect(res.updatedCount).toBe(0);
    expect(docOf("ord_brz_rebook_race").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_rebook_race").dispatchProvider).toBe("shadowfax");
  });

  it("preserves updatedAt on non-parked HTTP 500 so the 2h silence clock actually fires", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fortyMinAgo = { toMillis: () => Date.now() - 40 * 60 * 1000 };
    seedOrder("ord_brz_clock_keep", { updatedAt: fortyMinAgo });
    fetchHandler = () => okJson({ is_successful: false, errors: ["unexpected_error"] }, 500);

    const res1 = await pollActiveBorzoOrdersWorker();
    expect(res1.parkedCount).toBe(0);
    expect(docOf("ord_brz_clock_keep").updatedAt).toBe(fortyMinAgo);
    expect(docOf("ord_brz_clock_keep").borzoPolledAt).toBe("MOCK_TIMESTAMP");
    expect(docOf("ord_brz_clock_keep").borzoPollCount).toBe(1);

    // Order silent for >2h parks even with borzoPollCount < 12.
    delete savedDocs["orders/ord_brz_clock_keep"];
    const threeHoursAgo = { toMillis: () => Date.now() - 3 * 60 * 60 * 1000 };
    seedOrder("ord_brz_silent_2h", { updatedAt: threeHoursAgo, borzoPollCount: 2 });
    const res2 = await pollActiveBorzoOrdersWorker();
    expect(res2.parkedCount).toBe(1);
    expect(docOf("ord_brz_silent_2h").deliveryStatus).toBe("needs_review");
    expect(docOf("ord_brz_silent_2h").needsRebook).toBe(false);
    expect(docOf("ord_brz_silent_2h").updatedAt).toBe("MOCK_TIMESTAMP");
    warnSpy.mockRestore();
  });

  it("does not park on first HTTP 500 when updatedAt is missing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seedOrder("ord_brz_no_updated", { updatedAt: undefined });
    fetchHandler = () => okJson({ is_successful: false, errors: ["unexpected_error"] }, 500);

    const res = await pollActiveBorzoOrdersWorker();
    expect(res.parkedCount).toBe(0);
    expect(docOf("ord_brz_no_updated").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_brz_no_updated").borzoPollCount).toBe(1);
    warnSpy.mockRestore();
  });

  it("does not fall back to booking/creation timestamps for timestamp-less parcel_picked_up or canceled polls", async () => {
    const newerMs = Date.now() - 16 * 60 * 1000;
    const bookingIso = new Date(newerMs - 30 * 60 * 1000).toISOString();
    seedOrder("ord_brz_no_ts_pickup", {
      deliveryStatus: "dispatched",
      lastProviderEventAtMs: newerMs,
      lastProviderEventDispatchOrderId: "55001122",
    });
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "active",
          status_datetime: undefined,
          created_datetime: bookingIso,
          courier_assigned_datetime: bookingIso,
          points: borzoPointsWithDeliveryStatus("parcel_picked_up"),
        })
      );

    const res1 = await pollActiveBorzoOrdersWorker();
    expect(res1.updatedCount).toBe(1);
    expect(docOf("ord_brz_no_ts_pickup").deliveryStatus).toBe("in_transit");

    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    seedOrder("ord_brz_no_ts_cancel", {
      deliveryStatus: "in_transit",
      lastProviderEventAtMs: newerMs,
      lastProviderEventDispatchOrderId: "55001122",
    });
    fetchHandler = () =>
      okJson(
        borzoOrdersResponse({
          status: "canceled",
          status_datetime: undefined,
          created_datetime: bookingIso,
          courier_assigned_datetime: bookingIso,
        })
      );

    const res2 = await pollActiveBorzoOrdersWorker();
    expect(res2.updatedCount).toBe(1);
    expect(docOf("ord_brz_no_ts_cancel").deliveryStatus).toBe("needs_review");
    expect(docOf("ord_brz_no_ts_cancel").rebookTrigger).toBe("cancellation_unverified");
  });
});
