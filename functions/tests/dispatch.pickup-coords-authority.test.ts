import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * P0 regression (audit 2026-12-14, finding 67): the courier pickup pin must come
 * from the CANONICAL branch document, never from client-writable order data.
 *
 * `branchCoordinates` and `store` are client-supplied order fields. Direct
 * client order create is denied in firestore.rules today, but legacy and
 * server-written documents can still carry a forged or stale value, so neither
 * may decide a pickup point. Before the fix `resolvePickupCoordinates` returned
 * the order snapshot FIRST and only read `branches/{branchId}.coordinates` as a
 * fallback, so the forged pin was what a paid rider was dispatched to.
 *
 * Contract pinned here, through the PUBLIC dispatchBook entry point with the
 * REAL Borzo adapter and only the provider transport mocked:
 *   - a forged `branchCoordinates` / `store.lat,lng` never changes the pickup
 *     point on the wire;
 *   - a branch document without valid `coordinates` fails closed with the typed
 *     422 DISPATCH_PICKUP_GPS_MISSING even when the order carries a perfectly
 *     valid forged pin;
 *   - a missing branch document / missing or unsafe branchId fails the same
 *     way, before any claim or provider request.
 */

const { mockDb, savedDocs, mockAuth } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const mergeSet = (colName: string, docId: string, data: any) => {
    savedDocs[`${colName}/${docId}`] = {
      ...(savedDocs[`${colName}/${docId}`] || {}),
      ...data,
    };
  };
  const readDoc: any = (colName: string, docId: string) => {
    const rec = savedDocs[`${colName}/${docId}`];
    return {
      exists: !!rec,
      id: docId,
      data: () => (rec ? rec : undefined),
      ref: {
        get: vi.fn(async () => readDoc(colName, docId)),
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
      },
    };
  };
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: () => ({
        limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  const mockAuth: any = {
    getUser: vi.fn(async (uid: string) => ({
      uid,
      phoneNumber: "+919825012345",
      displayName: "Aarav Shah",
    })),
  };
  return { mockDb, savedDocs, mockAuth };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => mockAuth);
  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: authFn,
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

import { dispatchBook } from "../src/modules/dispatch/dispatch.router";
import { config } from "../src/config/env";

// The canonical outlet pin (Ahmedabad) and an attacker-chosen one (Delhi).
const BRANCH_PICKUP = { lat: 23.0131, lng: 72.5085 };
const FORGED_PICKUP = { lat: 28.6139, lng: 77.209 };

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: ((url: string) => Response) | null = null;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init });
    if (fetchHandler) return fetchHandler(String(url));
    return okJson({ message: "no fetch handler registered" }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

let saved: any = {};

beforeEach(() => {
  saved = {
    borzo: { ...config.borzo },
    shadowfax: { ...config.shadowfax },
    porter: { ...config.porter },
    mock: { ...config.mock },
    dispatch: { ...config.dispatch },
  };
  config.borzo.enabled = true;
  config.borzo.apiKey = "k_borzo_test";
  config.borzo.customerId = "c_borzo_test";
  config.borzo.webhookSecret = "test_borzo_whsec_vitest_only";
  config.mock.borzoDispatch = false;
  config.shadowfax.enabled = false;
  config.shadowfax.apiKey = "";
  config.shadowfax.clientCode = "";
  config.mock.shadowfaxDispatch = false;
  config.porter.enabled = false;
  config.porter.apiKey = "";
  config.mock.porterDispatch = false;
  config.dispatch.requireLive = false;

  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  fetchCalls = [];
  fetchHandler = null;
});

afterEach(() => {
  config.borzo = { ...saved.borzo };
  config.shadowfax = { ...saved.shadowfax };
  config.porter = { ...saved.porter };
  config.mock = { ...saved.mock };
  config.dispatch = { ...saved.dispatch };
});

/**
 * A paid, ready delivery order whose pickup fields are FULLY forged: the
 * client-writable snapshot and inline store both carry the attacker pin.
 */
function seedForgedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "demo",
    branchName: "Burgonomics Demo",
    branchCoordinates: FORGED_PICKUP,
    store: { name: "Burgonomics Demo", lat: FORGED_PICKUP.lat, lng: FORGED_PICKUP.lng },
    orderType: "delivery",
    fulfillment: "delivery",
    deliveryStatus: "ready_for_pickup",
    status: "ready",
    paymentChannel: "razorpay",
    paymentStatus: "paid",
    customerId: "uid_demo_customer",
    userId: "uid_demo_customer",
    customerName: "Demo Customer",
    customerPhone: "+91 99999 88888",
    deliveryAddress: {
      full: "102, Shivalik Highstreet, Vastrapur",
      city: "Ahmedabad",
      lat: 23.0338,
      lng: 72.5262,
    },
    ...extra,
  };
}

function seedBranch(id: string, data: Record<string, any>) {
  savedDocs[`branches/${id}`] = {
    name: "Burgonomics Demo",
    phone: "+91 98250 12345",
    ...data,
  };
}

function borzoWire(providerOrderId: string) {
  fetchHandler = (url) => {
    if (url.includes("/calculate-order")) {
      return okJson({ is_successful: true, order: { payment_amount: "48.00" } });
    }
    if (url.includes("/create-order")) {
      return okJson({
        is_successful: true,
        order: {
          order_id: providerOrderId,
          points: [{ tracking_url: `https://track.borzodelivery.com/t/${providerOrderId}` }],
        },
      });
    }
    return okJson({ message: "not found" }, 404);
  };
}

const createOrderCalls = () => fetchCalls.filter((c) => c.url.includes("/create-order"));
const createOrderBody = () => JSON.parse(createOrderCalls()[0]!.init.body);

describe("pickup coordinates come from the canonical branch document only", () => {
  it("a forged branchCoordinates / store.lat,lng never changes the pickup point", async () => {
    seedForgedOrder("ord_forged_pickup");
    seedBranch("demo", { coordinates: BRANCH_PICKUP });
    borzoWire("BRZ-PICKUP-1");

    await dispatchBook({ orderId: "ord_forged_pickup", staffName: "Ops" });

    expect(createOrderCalls()).toHaveLength(1);
    const body = createOrderBody();
    expect(body.points[0].latitude).toBe(String(BRANCH_PICKUP.lat));
    expect(body.points[0].longitude).toBe(String(BRANCH_PICKUP.lng));
    // The attacker pin appears nowhere on the wire.
    expect(JSON.stringify(body)).not.toContain(String(FORGED_PICKUP.lat));
    expect(JSON.stringify(body)).not.toContain(String(FORGED_PICKUP.lng));
  });

  it("fails closed when the branch document has no coordinates, even with a valid forged pin", async () => {
    seedForgedOrder("ord_branch_no_coords");
    seedBranch("demo", {}); // canonical record exists, no coordinates
    borzoWire("BRZ-NEVER");

    const err: any = await dispatchBook({ orderId: "ord_branch_no_coords" }).catch((e) => e);

    expect(err).toMatchObject({
      statusCode: 422,
      code: "DISPATCH_PICKUP_GPS_MISSING",
    });
    expect(fetchCalls).toHaveLength(0);
    const doc = savedDocs["orders/ord_branch_no_coords"];
    expect(doc.dispatchStatus).toBeUndefined();
    expect(doc.dispatchClaimedAt).toBeUndefined();
    expect(doc.dispatchGeneration).toBeUndefined();
  });

  it("fails closed when the branch document is missing (forged snapshot is not authority)", async () => {
    seedForgedOrder("ord_no_branch_doc");
    borzoWire("BRZ-NEVER");

    const err: any = await dispatchBook({ orderId: "ord_no_branch_doc" }).catch((e) => e);

    expect(err).toMatchObject({
      statusCode: 422,
      code: "DISPATCH_PICKUP_GPS_MISSING",
    });
    expect(fetchCalls).toHaveLength(0);
    expect(savedDocs["orders/ord_no_branch_doc"].dispatchStatus).toBeUndefined();
  });

  it("fails closed when branchId is absent or unsafe, even with a valid forged pin", async () => {
    for (const [id, branchId] of [
      ["ord_no_branch_id", undefined],
      ["ord_unsafe_branch_id", "demo/../evil"],
    ] as const) {
      seedForgedOrder(id, { branchId });
      seedBranch("demo", { coordinates: BRANCH_PICKUP });
      borzoWire("BRZ-NEVER");

      const err: any = await dispatchBook({ orderId: id }).catch((e) => e);

      expect(err).toMatchObject({
        statusCode: 422,
        code: "DISPATCH_PICKUP_GPS_MISSING",
      });
      expect(fetchCalls).toHaveLength(0);
      expect(savedDocs[`orders/${id}`].dispatchStatus).toBeUndefined();
    }
  });

  it("rejects an invalid branch coordinate pair instead of the forged one", async () => {
    seedForgedOrder("ord_branch_bad_coords");
    seedBranch("demo", { coordinates: { lat: 0, lng: 0 } }); // null island
    borzoWire("BRZ-NEVER");

    const err: any = await dispatchBook({ orderId: "ord_branch_bad_coords" }).catch((e) => e);

    expect(err).toMatchObject({
      statusCode: 422,
      code: "DISPATCH_PICKUP_GPS_MISSING",
    });
    expect(fetchCalls).toHaveLength(0);
  });
});
