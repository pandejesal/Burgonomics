import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Porter is retired (opt-in). This suite exercises Porter booking, so it
// declares the capability explicitly; hoisted so config sees it at import time.
vi.hoisted(() => {
  process.env.PORTER_ENABLED = "true";
});

const { mockDb, savedDocs, defaultOrder } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    // The real field real orders carry (client OrderStoreSnapshot.phone).
    store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
    branchName: "Burgonomics CG Road",
    branchCoordinates: { lat: 23.0131, lng: 72.5085 },
    deliveryAddress: {
      full: "102, Shivalik Highstreet, Vastrapur",
      lat: 23.0338,
      lng: 72.5262,
    },
    customerPhone: "+91 99999 88888",
    customerName: "Aarav Shah",
    paymentChannel: "razorpay",
    status: "ready",
  });
  const mergeSet = (colName: string, docId: string, data: any) => {
    savedDocs[`${colName}/${docId}`] = {
      ...(savedDocs[`${colName}/${docId}`] || {}),
      ...data,
    };
  };
  // Refreshable snapshot: ref.get() re-reads savedDocs so transaction
  // re-reads (claim-then-work) observe writes, exactly like Firestore.
  const readDoc: any = (colName: string, docId: string) => {
    const snap: any = {
      exists: true,
      data: () => savedDocs[`${colName}/${docId}`] || defaultOrder(),
      ref: {
        get: vi.fn(async () => readDoc(colName, docId)),
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
      },
    };
    return snap;
  };
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: (field: string, op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => ({
            empty: false,
            docs: [
              {
                ref: {
                  set: vi.fn(async (data: any) => {
                    savedDocs[`${colName}/matched_order`] = {
                      ...(savedDocs[`${colName}/matched_order`] || {}),
                      ...data,
                    };
                  }),
                },
                data: () => ({ status: "ready" }),
              },
            ],
          }),
        }),
      }),
    }),
    // Transaction shim: runs the callback against live refs (serially, like
    // a single Firestore transaction attempt) so claim-then-work paths are
    // exercised rather than skipped.
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, defaultOrder };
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

import {
  getDeliveryQuote,
  normalizePorterEvent,
  bookPorterRider,
  rebookPorterRider,
  resolveDropAddress,
  resolvePickupContactPhone,
  cancelPorterBooking,
  handlePorterWebhook,
  generateDeliveryOtp,
  verifyDeliveryOtp,
  manualBranchDispatch,
  pollActivePorterOrdersWorker,
} from "../src/modules/porter/porter.service";
import { checkBranchDeliveryServiceability } from "../src/core/geo";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

// Fail-closed test rig (H-M2/H-M3): sandbox paths engage ONLY via explicit
// opt-in flags — never auto-mock. Webhook + OTP secrets are test-only values.
const TEST_PORTER_WEBHOOK_SECRET = "test_porter_whsec_vitest_only";
const TEST_OTP_SECRET = "test_otp_hmac_vitest_only";

let prevMockPorter = false;
let prevPorterSecret = "";
let prevOtpSecret: string | undefined;

beforeEach(() => {
  prevMockPorter = config.mock.porterDispatch;
  config.mock.porterDispatch = true;
  prevPorterSecret = config.porter.webhookSecret;
  config.porter.webhookSecret = TEST_PORTER_WEBHOOK_SECRET;
  prevOtpSecret = process.env.OTP_HMAC_SECRET;
  process.env.OTP_HMAC_SECRET = TEST_OTP_SECRET;
  // Canonical outlet records: pickup GPS comes ONLY from
  // branches/{branchId}.coordinates (the client-writable order snapshot is not
  // authority). Coordinates match each suite's order fixtures.
  savedDocs["branches/branch_ahmedabad_1"] = {
    name: "Burgonomics CG Road",
    phone: "+91 98250 12345",
    coordinates: { lat: 23.0131, lng: 72.5085 },
  };
  savedDocs["branches/branch_bengaluru_1"] = {
    name: "Burgonomics Indiranagar",
    phone: "+91 98250 12345",
    coordinates: { lat: 12.9719, lng: 77.6412 },
  };
});

afterEach(() => {
  config.mock.porterDispatch = prevMockPorter;
  config.porter.webhookSecret = prevPorterSecret;
  if (prevOtpSecret === undefined) delete process.env.OTP_HMAC_SECRET;
  else process.env.OTP_HMAC_SECRET = prevOtpSecret;
});

const porterSig = (rawBody: string) =>
  computeHmacSha256(rawBody, TEST_PORTER_WEBHOOK_SECRET);

describe("Porter Logistics Service", () => {
  describe("getDeliveryQuote", () => {
    it("calculates live fare quote based on pickup and drop distance", async () => {
      const quote = await getDeliveryQuote({
        pickupLat: 23.0131,
        pickupLng: 72.5085,
        dropLat: 23.0338,
        dropLng: 72.5262,
      });

      expect(quote).toBeDefined();
      expect(quote.estimatedDistanceKm).toBeGreaterThan(0);
      expect(quote.estimatedFare).toBeGreaterThanOrEqual(40);
      expect(quote.vehicleType).toContain("2-Wheeler");
      expect(quote.validForSeconds).toBe(600);
      expect(quote.expiresAt).toBeGreaterThan(Date.now());
      // Full GPS → the standard rate card, never a fallback/estimate source.
      expect(quote.source).toBe("porter_standard_rate_card");
      expect(quote).not.toHaveProperty("isEstimate");
    });

    it("applies base minimum fare of ₹40 for short trips under 2km", async () => {
      const quote = await getDeliveryQuote({
        pickupLat: 23.0131,
        pickupLng: 72.5085,
        dropLat: 23.0141, // very close (~150m)
        dropLng: 72.509,
      });

      expect(quote.estimatedFare).toBe(40);
    });

    it("refuses a direct quote before any provider call when Porter is retired", async () => {
      const previousEnabled = config.porter.enabled;
      const previousFetch = globalThis.fetch;
      const fetchSpy = vi.fn();
      config.porter.enabled = false;
      globalThis.fetch = fetchSpy as any;
      try {
        await expect(
          getDeliveryQuote({
            pickupLat: 23.0131,
            pickupLng: 72.5085,
            dropLat: 23.0338,
            dropLng: 72.5262,
          })
        ).rejects.toMatchObject({ statusCode: 409, code: "PORTER_RETIRED" });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        config.porter.enabled = previousEnabled;
        globalThis.fetch = previousFetch;
      }
    });

    // REGRESSION (audit: porter.service.ts, invented Ahmedabad hop): a missing
    // pin used to be silently replaced with a fixed coordinate pair and the
    // resulting fare returned in the SAME shape as a real quote. Any caller not
    // reading the soft `isEstimate` flag then charged for a trip nobody asked
    // for. A quote now needs BOTH ends of the trip or it is a typed 400.
    it("refuses to price a quote with no GPS instead of inventing a hop", async () => {
      await expect(getDeliveryQuote({})).rejects.toMatchObject({
        statusCode: 400,
        code: "PORTER_QUOTE_GPS_MISSING",
        missing: ["pickupLat/pickupLng", "dropLat/dropLng"],
      });
    });

    it("refuses when only the drop pin is missing and names that end", async () => {
      await expect(
        getDeliveryQuote({ pickupLat: 23.0131, pickupLng: 72.5085 })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "PORTER_QUOTE_GPS_MISSING",
        missing: ["dropLat/dropLng"],
      });
    });

    it("refuses when only the pickup pin is missing and names that end", async () => {
      await expect(
        getDeliveryQuote({ dropLat: 23.0338, dropLng: 72.5262 })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "PORTER_QUOTE_GPS_MISSING",
        missing: ["pickupLat/pickupLng"],
      });
    });

    it("refuses null-island (0,0) pins instead of pricing the Gulf of Guinea", async () => {
      await expect(
        getDeliveryQuote({
          pickupLat: 0,
          pickupLng: 0,
          dropLat: 23.0338,
          dropLng: 72.5262,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "PORTER_QUOTE_GPS_MISSING",
        missing: ["pickupLat/pickupLng"],
      });
    });

    it("never hands the dispatch fan-out a priceable quote built from a missing pin", async () => {
      // The fan-out feeds POST /checkout/fees and the persisted delivery fee
      // quote: an "ok" outcome here becomes a chargeable fare. A missing drop
      // pin must surface as a provider error, never as a priceable quote.
      const { porterAdapter } = await import("../src/modules/dispatch/providers/porter.adapter");
      const { ProviderDispatchError } = await import("../src/modules/dispatch/types");
      await expect(
        porterAdapter.quote({
          pickup: { lat: 23.0131, lng: 72.5085 },
          drop: {},
        } as any)
      ).rejects.toBeInstanceOf(ProviderDispatchError);
    });

    it("refuses to price an unkeyed coverage quote when a pin is missing", async () => {
      // The unkeyed rate-card lane is still a real quote: haversine from a
      // missing pin is NaN, so the old code returned a NaN fare wrapped as
      // outcome "ok" — a price the fan-out would treat as chargeable.
      const { porterAdapter } = await import("../src/modules/dispatch/providers/porter.adapter");
      const { ProviderDispatchError } = await import("../src/modules/dispatch/types");
      const previousMock = config.mock.porterDispatch;
      const previousApiKey = config.porter.apiKey;
      const previousCustomerId = config.porter.customerId;
      const previousSecret = config.porter.webhookSecret;
      config.mock.porterDispatch = false;
      config.porter.apiKey = "";
      config.porter.customerId = "";
      config.porter.webhookSecret = "";
      try {
        await expect(
          porterAdapter.quote({
            pickup: { lat: 23.0131, lng: 72.5085 },
            drop: {},
          } as any)
        ).rejects.toBeInstanceOf(ProviderDispatchError);
      } finally {
        config.mock.porterDispatch = previousMock;
        config.porter.apiKey = previousApiKey;
        config.porter.customerId = previousCustomerId;
        config.porter.webhookSecret = previousSecret;
      }
    });
  });

  describe("getDeliveryQuote - live money truth (provider guard)", () => {
    let prevLiveMock = false;
    let prevApiKey = "";
    let prevCustomerId = "";
    let originalFetch: any;

    const coords = {
      pickupLat: 23.0131,
      pickupLng: 72.5085,
      dropLat: 23.0338,
      dropLng: 72.5262,
    };

    const okJson = (body: any) =>
      ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      }) as any;

    beforeEach(() => {
      prevLiveMock = config.mock.porterDispatch;
      prevApiKey = config.porter.apiKey;
      prevCustomerId = config.porter.customerId;
      config.mock.porterDispatch = false; // exercise the LIVE branch
      config.porter.apiKey = "test_porter_key_vitest_only";
      config.porter.customerId = "test_porter_customer_vitest_only";
      originalFetch = globalThis.fetch;
    });

    afterEach(() => {
      config.mock.porterDispatch = prevLiveMock;
      config.porter.apiKey = prevApiKey;
      config.porter.customerId = prevCustomerId;
      globalThis.fetch = originalFetch;
    });

    it("refuses a coordinate-less quote before any provider request", async () => {
      const fetchSpy = vi.fn(async (_url: any, _init: any) =>
        okJson({ fare: 57.5, distance: 5 })
      );
      globalThis.fetch = fetchSpy as any;
      await expect(getDeliveryQuote({})).rejects.toMatchObject({
        statusCode: 400,
        code: "PORTER_QUOTE_GPS_MISSING",
      });
      // No invented coordinates ever leave the process.
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("fails closed instead of inventing a live fare when the provider omits it", async () => {
      globalThis.fetch = vi.fn(async (_url: any, _init: any) =>
        okJson({ distance: 5, eta: 4 })
      );
      await expect(getDeliveryQuote(coords)).rejects.toMatchObject({
        statusCode: 503,
      });
    });

    it("fails closed when the provider fare is not a finite number", async () => {
      globalThis.fetch = vi.fn(async (_url: any, _init: any) =>
        okJson({ fare: "N/A", distance: 5 })
      );
      await expect(getDeliveryQuote(coords)).rejects.toMatchObject({
        statusCode: 503,
      });
    });

    it("returns the provider's finite fare unaltered and labels it porter_api_live", async () => {
      globalThis.fetch = vi.fn(async (_url: any, _init: any) =>
        okJson({ fare: 57.5, distance: 5, eta: 4, quote_id: "Q-TEST-1" })
      );
      const quote = await getDeliveryQuote(coords);
      expect(quote.estimatedFare).toBe(57.5);
      expect(quote.source).toBe("porter_api_live");
      expect(quote.estimatedDistanceKm).toBe(5);
      expect(quote.estimatedPickupMinutes).toBe(4);
      // Provider data, so it must NOT be labelled as our estimate.
      expect(quote.etaEstimated).toBe(false);
      expect(quote.quoteId).toBe("Q-TEST-1");
    });

    it("flags the ETA as estimated when the live response carries none", async () => {
      // fare is present (so the quote is usable) but eta is missing: the old
      // shape returned a local 8 labelled porter_api_live with nothing to
      // distinguish it from Porter's own number.
      globalThis.fetch = vi.fn(async (_url: any, _init: any) =>
        okJson({ fare: 57.5, distance: 5, quote_id: "Q-TEST-2" })
      );
      const quote = await getDeliveryQuote(coords);
      expect(quote.etaEstimated).toBe(true);
      expect(Number.isFinite(quote.estimatedPickupMinutes)).toBe(true);
    });

    it("never propagates a non-numeric provider distance into a numeric field", async () => {
      globalThis.fetch = vi.fn(async (_url: any, _init: any) =>
        okJson({ fare: 57.5, distance: "N/A" })
      );
      const quote = await getDeliveryQuote(coords);
      expect(typeof quote.estimatedDistanceKm).toBe("number");
      expect(Number.isFinite(quote.estimatedDistanceKm)).toBe(true);
      expect(quote.estimatedDistanceKm).toBeGreaterThan(0);
    });
  });

  describe("normalizePorterEvent", () => {
    it("reconciles Porter standard events with platform events", () => {
      expect(normalizePorterEvent("ASSIGNED")).toBe("DRIVER_ALLOCATED");
      expect(normalizePorterEvent("DRIVER_ALLOCATED")).toBe("DRIVER_ALLOCATED");
      expect(normalizePorterEvent("ARRIVED_AT_PICKUP")).toBe("ARRIVED_AT_PICKUP");
      expect(normalizePorterEvent("IN_TRANSIT")).toBe("STARTED_DELIVERY");
      expect(normalizePorterEvent("STARTED_DELIVERY")).toBe("STARTED_DELIVERY");
      expect(normalizePorterEvent("DELIVERED")).toBe("DELIVERED");
      expect(normalizePorterEvent("CANCELLED")).toBe("RIDER_CANCELLED");
      expect(normalizePorterEvent("RIDER_CANCELLED")).toBe("RIDER_CANCELLED");
    });
  });

  describe("bookPorterRider & handlePorterWebhook", () => {
    it("books Porter rider and stores dispatch metadata", async () => {
      const result = await bookPorterRider("order_prt_101", "Store Manager");
      expect(result).toBeDefined();
      expect(result.porterOrderId).toMatch(/^PRTR-ORD-/);
      expect(result.riderName).toBeDefined();
      expect(result.status).toBe("dispatched");
      expect(savedDocs["orders/order_prt_101"]?.deliveryStatus).toBe("dispatched");
      // Geo provenance is the contract: live_gps, never absent, and never a
      // fallback pin (missing GPS is a typed refusal before any POST).
      expect(result.geoSource).toBeDefined();
      expect(savedDocs["orders/order_prt_101"]?.dispatchGeoSource).toBeDefined();
    });

    it("does not resurrect an order cancelled while the provider create POST was in flight", async () => {
      // The router fences its own commit, but this service used to write the
      // booking unconditionally - leaving a cancelled order with
      // deliveryStatus "dispatched" and a live Porter id.
      savedDocs["orders/order_prt_race"] = defaultOrder();
      const previousMock = config.mock.porterDispatch;
      const previousFetch = globalThis.fetch;
      config.mock.porterDispatch = false;
      globalThis.fetch = vi.fn(async () => {
        savedDocs["orders/order_prt_race"].status = { code: "CANCELLED", kind: "cancelled" };
        return {
          ok: true,
          status: 200,
          json: async () => ({ order_id: "PRTR-RACE-1" }),
          text: async () => "",
        } as any;
      }) as any;
      try {
        const result = await bookPorterRider("order_prt_race", "Store Manager");
        expect(result.porterOrderId).toBe("PRTR-RACE-1");
      } finally {
        config.mock.porterDispatch = previousMock;
        globalThis.fetch = previousFetch;
      }
      expect(savedDocs["orders/order_prt_race"].deliveryStatus).toBeUndefined();
      expect(savedDocs["orders/order_prt_race"].porterOrderId).toBeUndefined();
    });

    it("never invents the pickup locality on a live create-order payload", async () => {
      // The order carries no store.city / branchCity (see defaultOrder): the
      // previous payload filled "Ahmedabad"/"Gujarat"/"380015", so a store in
      // another city was labelled Ahmedabad on a live booking (audit finding 6
      // class, pickup side). Locality is now empty rather than fabricated.
      const previousMock = config.mock.porterDispatch;
      const previousFetch = globalThis.fetch;
      const sentBodies: any[] = [];
      config.mock.porterDispatch = false;
      globalThis.fetch = vi.fn(async (_url: any, init: any) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return {
          ok: true,
          status: 200,
          json: async () => ({ order_id: "PRTR-LIVE-1" }),
          text: async () => "",
        } as any;
      }) as any;
      try {
        await bookPorterRider("order_prt_locality", "Store Manager");
      } finally {
        config.mock.porterDispatch = previousMock;
        globalThis.fetch = previousFetch;
      }

      expect(sentBodies).toHaveLength(1);
      const pickupAddress = sentBodies[0].pickup_details.address;
      expect(pickupAddress.city).toBe("");
      expect(pickupAddress.state).toBe("");
      expect(pickupAddress.pincode).toBe("");
      // The real pin still carries the position.
      expect(pickupAddress.lat).toBe(23.0131);
      expect(pickupAddress.lng).toBe(72.5085);
    });

    it("uses the real branch locality when the order carries one", async () => {
      savedDocs["orders/order_prt_locality_real"] = {
        branchId: "branch_bengaluru_1",
        store: {
          name: "Burgonomics Indiranagar",
          phone: "+91 98250 12345",
          city: "Bengaluru",
        },
        branchState: "Karnataka",
        branchPincode: "560038",
        branchCoordinates: { lat: 12.9719, lng: 77.6412 },
        deliveryAddress: { full: "100 Ft Road, Indiranagar", lat: 12.9784, lng: 77.6408 },
        customerPhone: "+91 99999 88888",
        customerName: "Aarav Shah",
        paymentChannel: "razorpay",
        status: "ready",
      };
      const previousMock = config.mock.porterDispatch;
      const previousFetch = globalThis.fetch;
      const sentBodies: any[] = [];
      config.mock.porterDispatch = false;
      globalThis.fetch = vi.fn(async (_url: any, init: any) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return {
          ok: true,
          status: 200,
          json: async () => ({ order_id: "PRTR-LIVE-2" }),
          text: async () => "",
        } as any;
      }) as any;
      try {
        await bookPorterRider("order_prt_locality_real", "Store Manager");
      } finally {
        config.mock.porterDispatch = previousMock;
        globalThis.fetch = previousFetch;
      }
      const pickupAddress = sentBodies[0].pickup_details.address;
      expect(pickupAddress.city).toBe("Bengaluru");
      expect(pickupAddress.state).toBe("Karnataka");
      expect(pickupAddress.pincode).toBe("560038");
    });

    it("refuses a direct Porter booking over a live external booking whose delivery sidecar was not rewound", async () => {
      savedDocs["orders/order_prt_owned"] = {
        branchId: "branch_ahmedabad_1",
        store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
        branchCoordinates: { lat: 23.0131, lng: 72.5085 },
        deliveryAddress: { full: "102, Shivalik Highstreet, Vastrapur", lat: 23.0338, lng: 72.5262 },
        customerPhone: "+91 99999 88888",
        customerName: "Aarav Shah",
        paymentChannel: "razorpay",
        status: "ready",
        // Promoted correlated callback: binding is live, the protected
        // deliveryStatus sidecar still reads cancelled.
        dispatchStatus: "dispatched",
        dispatchProvider: "borzo",
        dispatchOrderId: "BZ-OWNED-9",
        deliveryStatus: "rider_cancelled",
      };

      await expect(bookPorterRider("order_prt_owned", "Store Manager")).rejects.toMatchObject({
        statusCode: 409,
        code: "DISPATCH_EXISTS",
      });
      expect(savedDocs["orders/order_prt_owned"].porterOrderId).toBeUndefined();
    });

    it("processes Porter webhook transit and delivery events", async () => {
      // The webhook ownership fence only applies an event to the order that
      // CURRENTLY owns the booking; seed that binding. A stale/superseded
      // booking is covered by the dedicated ownership tests.
      savedDocs["orders/order_prt_101"] = {
        ...savedDocs["orders/order_prt_101"],
        porterOrderId: "PRTR-ORD-12345",
        dispatchProvider: "porter",
      };
      // 1. In Transit (valid HMAC - the enforced live path, no mock bypass)
      await handlePorterWebhook("raw_body", porterSig("raw_body"), {
        event: "IN_TRANSIT",
        request_id: "REQ-order_prt_101",
        order_id: "PRTR-ORD-12345",
      });
      expect(savedDocs["orders/order_prt_101"]?.status).toMatchObject({
        code: "OUT_FOR_DELIVERY",
        kind: "in_progress",
      });
      expect(savedDocs["orders/order_prt_101"]?.deliveryStatus).toBe("in_transit");

      // 2. Delivered
      await handlePorterWebhook("raw_body", porterSig("raw_body"), {
        event: "DELIVERED",
        request_id: "REQ-order_prt_101",
        order_id: "PRTR-ORD-12345",
      });
      expect(savedDocs["orders/order_prt_101"]?.status).toMatchObject({
        code: "DELIVERED",
        kind: "completed",
        terminal: true,
      });
      expect(savedDocs["orders/order_prt_101"]?.deliveryStatus).toBe("delivered");
    });

    it("settles a COD cash order on Porter DELIVERED webhook (collection stamp in same write)", async () => {
      savedDocs["orders/order_prt_cod"] = {
        branchId: "b1",
        porterOrderId: "PRTR-COD-1",
        dispatchProvider: "porter",
        deliveryStatus: "in_transit",
        paymentChannel: "cash",
        paymentMethod: "cod",
        paymentStatus: "pending",
        payment: { method: "cod", status: "pending" },
        cashDuePaise: 10900,
        settlementEffectiveAtMs: Date.now() - 86_400_000,
        store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
      };
      await handlePorterWebhook("raw_body", porterSig("raw_body"), {
        event: "DELIVERED",
        request_id: "REQ-order_prt_cod",
        order_id: "PRTR-COD-1",
      });
      const doc = savedDocs["orders/order_prt_cod"];
      expect(doc.deliveryStatus).toBe("delivered");
      expect(doc.cashCollectedPaise).toBe(10900);
      expect(doc.paymentStatus).toBe("paid");
      expect(typeof doc.cashCompletedAtMs).toBe("number");
      expect(doc.settlementEffectiveAtMs).toBe(doc.cashCompletedAtMs);
      expect(doc.receiptEvidence).toMatchObject({ kind: "cash", paise: 10900, by: "server" });
    });

    it("rejects a forged Porter webhook with 401 semantics and zero writes", async () => {      const before = Object.keys(savedDocs).length;
      const err: any = await handlePorterWebhook("raw_body", "forged_signature", {
        event: "DELIVERED",
        request_id: "REQ-order_prt_forged",
        order_id: "PRTR-ORD-99999",
      }).then(
        () => null,
        (e) => e
      );
      expect(err?.message).toMatch(/Invalid Porter webhook signature/);
      expect(err?.statusCode).toBe(401);
      // Fail-closed: no order flip, no parked doc, no writes at all.
      expect(Object.keys(savedDocs).length).toBe(before);
      expect(savedDocs["orders/order_prt_forged"]).toBeUndefined();
    });
  });

  describe("Delivery OTP Verification & Manual Dispatch", () => {
    it("generates a 4-digit numeric OTP in the documented 1000..9999 range", () => {
      for (let i = 0; i < 50; i++) {
        const otp = generateDeliveryOtp();
        expect(otp).toMatch(/^\d{4}$/);
        const value = Number(otp);
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(1000);
        expect(value).toBeLessThanOrEqual(9999);
      }
    });

    const validOrderProps = (id: string, hashOrOtp: { deliveryOtpHash?: string; deliveryOtp?: string }, branchId = "branch_ahmedabad_1") => ({
      id,
      branchId,
      orderType: "delivery",
      paymentChannel: "razorpay",
      payment: {
        status: "completed",
        capturedAmountPaise: 49900,
        razorpayPaymentId: `pay_${id}`,
      },
      status: "out_for_delivery",
      ...hashOrOtp,
    });
    const staffCaller = { uid: "staff_1", role: "branch_staff", branchIds: ["branch_ahmedabad_1"] };

    it("verifies valid customer OTP and marks order delivered", async () => {
      savedDocs["orders/order_otp_101"] = validOrderProps("order_otp_101", {
        deliveryOtpHash: computeHmacSha256("4589", TEST_OTP_SECRET),
      });

      const res = await verifyDeliveryOtp({
        orderId: "order_otp_101",
        otp: "4589",
        staffName: "Karan Cashier",
        caller: staffCaller,
      });

      expect(res.success).toBe(true);
      expect(savedDocs["orders/order_otp_101"]?.status).toMatchObject({
        code: "DELIVERED",
        kind: "completed",
        terminal: true,
      });
      expect(savedDocs["orders/order_otp_101"]?.deliveryVerifiedBy).toBe("customer_otp");
    });

    it("rejects invalid delivery OTP with descriptive error", async () => {
      savedDocs["orders/order_otp_102"] = validOrderProps("order_otp_102", {
        deliveryOtpHash: computeHmacSha256("8899", TEST_OTP_SECRET),
      });

      await expect(
        verifyDeliveryOtp({
          orderId: "order_otp_102",
          otp: "1234",
          caller: staffCaller,
        })
      ).rejects.toThrow(/Invalid Delivery OTP/);
    });

    it("locks out after 3 wrong attempts and recovers on expiry", async () => {
      savedDocs["orders/order_otp_109"] = validOrderProps("order_otp_109", {
        deliveryOtpHash: computeHmacSha256("7777", TEST_OTP_SECRET),
      });

      await expect(verifyDeliveryOtp({ orderId: "order_otp_109", otp: "0000", caller: staffCaller })).rejects.toThrow(
        /Invalid Delivery OTP/
      );
      await expect(verifyDeliveryOtp({ orderId: "order_otp_109", otp: "0001", caller: staffCaller })).rejects.toThrow(
        /Invalid Delivery OTP/
      );
      await expect(verifyDeliveryOtp({ orderId: "order_otp_109", otp: "0002", caller: staffCaller })).rejects.toThrow(
        /Too many wrong attempts/
      );
      // Locked: even the right code is rejected until expiry
      await expect(verifyDeliveryOtp({ orderId: "order_otp_109", otp: "7777", caller: staffCaller })).rejects.toThrow(
        /Too many wrong attempts/
      );
      expect(savedDocs["orders/order_otp_109"]?.deliveryOtpAttempts).toBe(3);

      // After expiry the right code succeeds and clears the counter
      savedDocs["orders/order_otp_109"].deliveryOtpLockedUntil = Date.now() - 1000;
      const res = await verifyDeliveryOtp({ orderId: "order_otp_109", otp: "7777", caller: staffCaller });
      expect(res.success).toBe(true);
      expect(savedDocs["orders/order_otp_109"]?.deliveryOtpAttempts).toBe(0);
    });

    it("refuses a legacy plaintext-only order: no verifier means OTP_REQUIRED (403)", async () => {
      savedDocs["orders/order_otp_103"] = validOrderProps("order_otp_103", {
        deliveryOtp: "4589",
      });

      await expect(
        verifyDeliveryOtp({
          orderId: "order_otp_103",
          otp: "4589",
          staffName: "Karan Cashier",
          caller: staffCaller,
        })
      ).rejects.toMatchObject({ code: "OTP_REQUIRED", statusCode: 403 });
      expect(savedDocs["orders/order_otp_103"]?.status).toBe("out_for_delivery");
      expect(savedDocs["orders/order_otp_103"]?.deliveryOtp).toBe("4589");
      expect(savedDocs["orders/order_otp_103"]?.deliveryOtpAttempts ?? 0).toBe(0);
    });

    it("burns the OTP (hash and any plaintext copy) on success — no replay after handover", async () => {
      savedDocs["orders/order_otp_burn_hash"] = validOrderProps("order_otp_burn_hash", {
        deliveryOtpHash: computeHmacSha256("2468", TEST_OTP_SECRET),
        deliveryOtp: "2468", // legacy copy must never be the verifier
      });
      savedDocs["orders/order_otp_burn_verified"] = validOrderProps("order_otp_burn_verified", {
        deliveryOtpHash: computeHmacSha256("1357", TEST_OTP_SECRET),
      });

      await verifyDeliveryOtp({ orderId: "order_otp_burn_hash", otp: "2468", caller: staffCaller });
      await verifyDeliveryOtp({ orderId: "order_otp_burn_verified", otp: "1357", caller: staffCaller });

      // The secret no longer outlives the handover on either order shape.
      expect(savedDocs["orders/order_otp_burn_hash"]?.deliveryOtpHash).toBeNull();
      expect(savedDocs["orders/order_otp_burn_hash"]?.deliveryOtp).toBeNull();
      expect(savedDocs["orders/order_otp_burn_verified"]?.deliveryOtpHash).toBeNull();

      // Replaying the same OTP on the delivered order now fails closed.
      await expect(
        verifyDeliveryOtp({ orderId: "order_otp_burn_hash", otp: "2468", caller: staffCaller })
      ).rejects.toThrow();
      await expect(
        verifyDeliveryOtp({ orderId: "order_otp_burn_verified", otp: "1357", caller: staffCaller })
      ).rejects.toThrow();
    });

    it("denies OTP verification and dispatch for staff outside the order branch", async () => {
      savedDocs["orders/order_branch_a"] = validOrderProps("order_branch_a", {
        deliveryOtpHash: computeHmacSha256("1111", TEST_OTP_SECRET),
      }, "branch_surat_01");
      const outsider = { uid: "staff_b", role: "branch_staff", branchIds: ["branch_ahmedabad_01"] };

      await expect(
        verifyDeliveryOtp({ orderId: "order_branch_a", otp: "1111", caller: outsider })
      ).rejects.toThrow(/outside your assigned branches/);
      await expect(
        manualBranchDispatch({
          orderId: "order_branch_a",
          riderName: "Rider X",
          riderPhone: "+91 90000 00000",
          caller: outsider,
        })
      ).rejects.toThrow(/outside your assigned branches/);
      // Failed auth must not burn OTP attempts
      expect(savedDocs["orders/order_branch_a"]?.deliveryOtpAttempts || 0).toBe(0);
    });

    it("allows OTP verification for staff holding the order branch", async () => {
      savedDocs["orders/order_branch_b"] = validOrderProps("order_branch_b", {
        deliveryOtpHash: computeHmacSha256("2222", TEST_OTP_SECRET),
      }, "branch_surat_01");
      const insider = { uid: "staff_a", role: "branch_staff", branchIds: ["branch_surat_01"] };

      const res = await verifyDeliveryOtp({
        orderId: "order_branch_b",
        otp: "2222",
        caller: insider,
      });
      expect(res.success).toBe(true);
    });

    it("dispatches order manually via Branch POS Terminal fallback", async () => {
      savedDocs["orders/order_manual_103"] = {
        id: "order_manual_103",
        paymentChannel: "razorpay",
        status: "ready",
      };

      const result = await manualBranchDispatch({
        orderId: "order_manual_103",
        riderName: "Vikram Local Rider",
        riderPhone: "+91 98980 12345",
        staffName: "Branch Manager",
      });

      expect(result.success).toBe(true);
      expect(savedDocs["orders/order_manual_103"]?.dispatchType).toBe("manual_branch_terminal");
      expect(savedDocs["orders/order_manual_103"]?.riderName).toBe("Vikram Local Rider");
      expect(savedDocs["orders/order_manual_103"]?.deliveryStatus).toBe("dispatched");
    });

    it("runs 5-minute polling fallback worker safely", async () => {
      const result = await pollActivePorterOrdersWorker();
      expect(result).toBeDefined();
      expect(typeof result.polledCount).toBe("number");
      expect(typeof result.updatedCount).toBe("number");
    });

    it("accurately evaluates branch delivery serviceability within and outside radius", () => {
      const branchLat = 21.1518;
      const branchLng = 72.7758;

      // Drop ~2km away (serviced)
      const nearResult = checkBranchDeliveryServiceability(branchLat, branchLng, 21.1650, 72.7850, 8.0);
      expect(nearResult.isServiced).toBe(true);
      expect(nearResult.distanceKm).toBeLessThanOrEqual(8.0);

      // Drop ~15km away (not serviced)
      const farResult = checkBranchDeliveryServiceability(branchLat, branchLng, 21.2800, 72.8800, 8.0);
      expect(farResult.isServiced).toBe(false);
      expect(farResult.distanceKm).toBeGreaterThan(8.0);
      expect(farResult.reason).toContain("exceeds the 8km branch delivery zone");
    });
  });

  describe("book/rebook idempotency + GPS fail-closed (B2-S1)", () => {
    const gpsOrder = (overrides: Record<string, any> = {}) => ({
      branchId: "branch_ahmedabad_1",
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
      orderType: "delivery",
      customerPhone: "+91 99999 88888",
      customerName: "Aarav Shah",
      paymentChannel: "razorpay",
      branchCoordinates: { lat: 23.0131, lng: 72.5085 },
      deliveryAddress: {
        full: "102, Shivalik Highstreet, Vastrapur",
        lat: 23.0338,
        lng: 72.5262,
      },
      ...overrides,
    });

    it("replays an already-dispatched order without re-POSTing", async () => {
      savedDocs["orders/order_reuse_1"] = gpsOrder({
        porterOrderId: "PRTR-ORD-OLD",
        deliveryStatus: "dispatched",
        riderName: "Old Rider",
        riderPhone: "+91 90000 00001",
        riderTrackingUrl: "https://tracking.porter.in/track/PRTR-ORD-OLD",
        dispatchGeoSource: "live_gps",
      });
      const res = await bookPorterRider("order_reuse_1", "Store Manager");
      expect(res).toMatchObject({
        porterOrderId: "PRTR-ORD-OLD",
        riderName: "Old Rider",
        reused: true,
      });
      // No second booking minted.
      expect(savedDocs["orders/order_reuse_1"].porterOrderId).toBe("PRTR-ORD-OLD");
    });

    it("fresh pending claim returns an immediate 202", async () => {
      savedDocs["orders/order_pending_1"] = gpsOrder({
        porterDispatchStatus: "dispatch_pending",
        porterDispatchClaimedAt: { toMillis: () => Date.now() },
      });
      const started = Date.now();
      const err: any = await bookPorterRider("order_pending_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("DISPATCH_IN_PROGRESS");
      expect(err?.statusCode).toBe(202);
      expect(Date.now() - started).toBeLessThan(1500);
    });

    it("stale pending claim is taken over and dispatched", async () => {
      savedDocs["orders/order_stale_1"] = gpsOrder({
        porterDispatchStatus: "dispatch_pending",
        porterDispatchClaimedAt: { toMillis: () => Date.now() - 11 * 60 * 1000 },
      });
      const res = await bookPorterRider("order_stale_1", "Store Manager");
      expect(res.porterOrderId).toMatch(/^PRTR-ORD-/);
      expect(savedDocs["orders/order_stale_1"].porterDispatchStatus).toBe("dispatched");
    });

    it("delivery without GPS fails closed with 422 and no dispatch", async () => {
      savedDocs["orders/order_nogps_1"] = gpsOrder({
        deliveryAddress: { full: "Bopal crossroads, Ahmedabad" }, // no lat/lng
      });
      const err: any = await bookPorterRider("order_nogps_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("DISPATCH_GPS_MISSING");
      expect(err?.statusCode).toBe(422);
      expect(savedDocs["orders/order_nogps_1"].porterOrderId).toBeUndefined();
      expect(savedDocs["orders/order_nogps_1"].deliveryStatus).toBeUndefined();
    });

    it("resolves the pickup contact phone from the store snapshot, never a literal", () => {
      // `store.phone` is the field real orders carry (client OrderStoreSnapshot);
      // `branchPhone` never existed in the data model.
      expect(
        resolvePickupContactPhone({
          store: { phone: "+91 98250 12345" },
          branchPhone: "+91 90000 00000",
          customerPhone: "+91 99999 88888",
        })
      ).toBe("+91 98250 12345");
      expect(resolvePickupContactPhone({ branchPhone: "+91 90000 00000" })).toBe("+91 90000 00000");
      // The customer bridge was removed on review: a pickup contact must never
      // resolve to a different person's number.
      expect(resolvePickupContactPhone({ customerPhone: "+91 99999 88888" })).toBeUndefined();
      expect(resolvePickupContactPhone({})).toBeUndefined();
      expect(resolvePickupContactPhone(undefined)).toBeUndefined();
      // The old live payload ended this chain in a hardcoded stranger's number.
      expect(resolvePickupContactPhone({})).not.toBe("+919876543210");
    });

    it("never invents a locality for the delivery address (finding 6 class, drop side)", () => {
      // A real order carries the required OrderAddressSnapshot locality fields.
      expect(
        resolveDropAddress({
          house: "102",
          full: "102, Shivalik Highstreet, Vastrapur",
          city: "Surat",
          state: "Gujarat",
          pincode: "395007",
        })
      ).toEqual({
        house: "102",
        street: "102, Shivalik Highstreet, Vastrapur",
        city: "Surat",
        state: "Gujarat",
        pincode: "395007",
      });

      // Absent locality stays EMPTY: the old payload labelled a drop pin in any
      // city as "Ahmedabad"/"Gujarat"/"380015" and shipped the wrong locality to
      // the provider. The real lat/lng pin still carries the position.
      const bare = resolveDropAddress({ full: "Some street" });
      expect(bare.street).toBe("Some street");
      expect(bare.house).toBe("");
      expect(bare.city).toBe("");
      expect(bare.state).toBe("");
      expect(bare.pincode).toBe("");

      // The "Customer Delivery Address" placeholder is gone too.
      expect(resolveDropAddress(undefined).street).toBe("");
      expect(Object.values(resolveDropAddress(undefined))).not.toContain("Ahmedabad");
      expect(Object.values(resolveDropAddress(undefined))).not.toContain("380015");
    });

    it("rebook is refused when the order is not rebookable", async () => {
      // Default mock order: no needsRebook, no cancelled/failed status.
      const err: any = await rebookPorterRider("order_rebook_nope", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("NOT_REBOOKABLE");
      expect(err?.statusCode).toBe(409);
    });

    it("rebook proceeds for a cancelled dispatch", async () => {
      savedDocs["orders/order_rebook_ok"] = gpsOrder({
        needsRebook: true,
        deliveryStatus: "rider_cancelled",
      });
      const res = await rebookPorterRider("order_rebook_ok", "Store Manager");
      expect(res.porterOrderId).toBeDefined();
      expect(res.status).toBe("dispatched");
      expect(savedDocs["orders/order_rebook_ok"].deliveryStatus).toBe("dispatched");
    });
  });

  // DR-CONTRACT parity with the Borzo adapter (dispatch.provider-contract
  // .test.ts:529): a 2xx create-order with NO usable order id is an AMBIGUOUS
  // booking, not a retryable failure — the delivery may already exist, so a
  // blind staff retry could book a SECOND real rider. The live Porter branch
  // (porter.service.ts:553-611) had no coverage at all before this.
  describe("live Porter booking truth (no-mock, ambiguous create-order)", () => {
    let prevLiveMock = false;
    let prevApiKey = "";
    let originalFetch: any;

    const okJson = (body: any) =>
      ({
        ok: true,
        status: 200,
        json: async () => body,
      }) as any;

    const liveOrder = () => ({
      branchId: "branch_ahmedabad_1",
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
      orderType: "delivery",
      customerPhone: "+91 99999 88888",
      customerName: "Aarav Shah",
      paymentChannel: "razorpay",
      branchCoordinates: { lat: 23.0131, lng: 72.5085 },
      deliveryAddress: {
        full: "102, Shivalik Highstreet, Vastrapur",
        lat: 23.0338,
        lng: 72.5262,
      },
    });

    beforeEach(() => {
      prevLiveMock = config.mock.porterDispatch;
      prevApiKey = config.porter.apiKey;
      config.mock.porterDispatch = false; // exercise the LIVE create-order branch
      config.porter.apiKey = "test_porter_key_vitest_only";
      originalFetch = globalThis.fetch;
    });

    afterEach(() => {
      config.mock.porterDispatch = prevLiveMock;
      config.porter.apiKey = prevApiKey;
      globalThis.fetch = originalFetch;
    });

    it("parks an accepted-but-id-less booking as needs_reconciliation, never dispatched", async () => {
      savedDocs["orders/order_ambig_1"] = liveOrder();
      // 2xx with an empty body: the create-order may have already succeeded
      // provider-side, so this must NOT read as a plain dispatch_failed.
      globalThis.fetch = vi.fn(async (_url: any, _init: any) => okJson({}));

      const err: any = await bookPorterRider("order_ambig_1", "Store Manager").then(
        () => null,
        (e) => e
      );

      expect(err?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(err?.statusCode).toBe(502);
      const doc = savedDocs["orders/order_ambig_1"];
      expect(doc.porterDispatchStatus).toBe("needs_reconciliation");
      expect(doc.porterDispatchError).toMatch(/no order id/i);
      // Never persisted as a live dispatch, and no invented id.
      expect(doc.porterOrderId).toBeUndefined();
      expect(doc.deliveryStatus).toBeUndefined();
    });

    const errJson = (status: number, body: any = { message: "upstream fault" }) =>
      ({ ok: false, status, json: async () => body }) as any;

    it("parks a 5xx create outcome as needs_reconciliation, never retryable dispatch_failed", async () => {
      savedDocs["orders/order_5xx_1"] = liveOrder();
      globalThis.fetch = vi.fn(async () => errJson(503));
      const err: any = await bookPorterRider("order_5xx_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(err?.statusCode).toBe(502);
      const doc = savedDocs["orders/order_5xx_1"];
      expect(doc.porterDispatchStatus).toBe("needs_reconciliation");
      expect(doc.porterOrderId).toBeUndefined();
    });

    it("parks a timeout/abort during create as needs_reconciliation", async () => {
      savedDocs["orders/order_timeout_1"] = liveOrder();
      const timeout: any = new Error("The operation was aborted due to timeout");
      timeout.name = "TimeoutError";
      globalThis.fetch = vi.fn(async () => {
        throw timeout;
      });
      const err: any = await bookPorterRider("order_timeout_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(savedDocs["orders/order_timeout_1"].porterDispatchStatus).toBe(
        "needs_reconciliation"
      );
    });

    it("parks an unparseable 2xx body as needs_reconciliation (parse failure is uncertainty)", async () => {
      savedDocs["orders/order_parse_1"] = liveOrder();
      globalThis.fetch = vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError("Unexpected token < in JSON at position 0");
            },
          }) as any
      );
      const err: any = await bookPorterRider("order_parse_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(savedDocs["orders/order_parse_1"].porterDispatchStatus).toBe("needs_reconciliation");
      expect(savedDocs["orders/order_parse_1"].porterOrderId).toBeUndefined();
    });

    it("parks an unknown transport throw as needs_reconciliation", async () => {
      savedDocs["orders/order_unknown_1"] = liveOrder();
      globalThis.fetch = vi.fn(async () => {
        throw new TypeError("fetch failed");
      });
      const err: any = await bookPorterRider("order_unknown_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(savedDocs["orders/order_unknown_1"].porterDispatchStatus).toBe(
        "needs_reconciliation"
      );
    });

    it("parks an accidental 429 as needs_reconciliation, not a proven refusal", async () => {
      savedDocs["orders/order_429_1"] = liveOrder();
      globalThis.fetch = vi.fn(async () => errJson(429, { message: "rate limited" }));
      const err: any = await bookPorterRider("order_429_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(savedDocs["orders/order_429_1"].porterDispatchStatus).toBe("needs_reconciliation");
    });

    it("only a proven non-accidental 4xx refusal is retryable dispatch_failed (422 control)", async () => {
      savedDocs["orders/order_422_1"] = liveOrder();
      globalThis.fetch = vi.fn(async () => errJson(422, { message: "invalid drop pin" }));
      const err: any = await bookPorterRider("order_422_1", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(err?.code).not.toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(err?.httpStatus).toBe(422);
      expect(savedDocs["orders/order_422_1"].porterDispatchStatus).toBe("dispatch_failed");
    });

    it("refuses a retry from the parked needs_reconciliation state without POSTing again", async () => {
      savedDocs["orders/order_retry_blocked"] = liveOrder();
      const fetchSpy = vi.fn(async () => errJson(500));
      globalThis.fetch = fetchSpy;
      const first: any = await bookPorterRider("order_retry_blocked", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(first?.code).toBe("PROVIDER_BOOK_AMBIGUOUS");
      expect(savedDocs["orders/order_retry_blocked"].porterDispatchStatus).toBe(
        "needs_reconciliation"
      );
      // Even with Porter now healthy, the parked order must not re-POST.
      fetchSpy.mockImplementation(async () => okJson({ order_id: "PRTR-SHOULD-NOT-BOOK" }));
      const second: any = await bookPorterRider("order_retry_blocked", "Store Manager").then(
        () => null,
        (e) => e
      );
      expect(second?.code).toBe("DISPATCH_RECONCILIATION_REQUIRED");
      expect(second?.statusCode).toBe(409);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(savedDocs["orders/order_retry_blocked"].porterOrderId).toBeUndefined();
    });

    it("a live 2xx WITH an order id still dispatches (positive control)", async () => {
      savedDocs["orders/order_live_ok_1"] = liveOrder();
      globalThis.fetch = vi.fn(async (_url: any, _init: any) =>
        okJson({ order_id: "PRTR-LIVE-777", driver_details: { name: "Real Rider" } })
      );

      const res = await bookPorterRider("order_live_ok_1", "Store Manager");
      expect(res.porterOrderId).toBe("PRTR-LIVE-777");
      expect(res.status).toBe("dispatched");
      const doc = savedDocs["orders/order_live_ok_1"];
      expect(doc.porterOrderId).toBe("PRTR-LIVE-777");
      expect(doc.deliveryStatus).toBe("dispatched");
      expect(doc.porterDispatchStatus).not.toBe("needs_reconciliation");
    });
  });

  describe("cancelPorterBooking (staff cancel, honest provider contract)", () => {
    const ownBranchCaller = { uid: "staff_1", role: "branch_staff", branchIds: ["branch_ahmedabad_1"] };
    const otherBranchCaller = { uid: "staff_2", role: "branch_staff", branchIds: ["branch_other"] };

    it("releases an active booking locally and flags manual dashboard confirm", async () => {
      savedDocs["orders/order_cancel_1"] = {
        branchId: "branch_ahmedabad_1",
        porterOrderId: "PRTR-ORD-LIVE",
        deliveryStatus: "dispatched",
      };
      const res = await cancelPorterBooking("order_cancel_1", "Store Manager", ownBranchCaller);
      expect(res.success).toBe(true);
      expect(res.providerCancel).toBe("manual-required");
      const doc = savedDocs["orders/order_cancel_1"];
      expect(doc.deliveryStatus).toBe("rider_cancelled");
      expect(doc.needsRebook).toBe(true);
      expect(doc.porterDispatchStatus).toBe("cancelled_by_store");
      // The local release MUST carry the blocking pending-cancel record:
      // the remote rider may still be live until the dashboard cancel is
      // confirmed, so no replacement dispatch may proceed.
      expect(doc.dispatchPendingCancel).toMatchObject({
        provider: "porter",
        providerOrderId: "PRTR-ORD-LIVE",
        reason: "staff_cancelled",
        state: "manual_required",
        providerCanCancel: false,
        requestedBy: "Store Manager",
      });
      expect(doc.dispatchPendingCancel.staffActionRequired).toMatch(/Porter enterprise dashboard/);
    });

    it("blocks rebook after a staff cancel until the remote cancel is confirmed", async () => {
      savedDocs["orders/order_cancel_rebook_block"] = {
        branchId: "branch_ahmedabad_1",
        store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
        orderType: "delivery",
        customerPhone: "+91 99999 88888",
        customerName: "Aarav Shah",
        paymentChannel: "razorpay",
        branchCoordinates: { lat: 23.0131, lng: 72.5085 },
        deliveryAddress: {
          full: "102, Shivalik Highstreet, Vastrapur",
          lat: 23.0338,
          lng: 72.5262,
        },
        porterOrderId: "PRTR-ORD-LIVE3",
        deliveryStatus: "dispatched",
      };
      await cancelPorterBooking("order_cancel_rebook_block", "Store Manager", ownBranchCaller);
      const err: any = await rebookPorterRider(
        "order_cancel_rebook_block",
        "Store Manager",
        ownBranchCaller
      ).then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("DISPATCH_CANCEL_UNCONFIRMED");
      expect(err?.statusCode).toBe(409);
      // No replacement booking was minted on top of the unconfirmed cancel.
      expect(savedDocs["orders/order_cancel_rebook_block"].porterOrderId).toBe("PRTR-ORD-LIVE3");
      expect(savedDocs["orders/order_cancel_rebook_block"].deliveryStatus).toBe("rider_cancelled");
    });

    it("409s when no active Porter booking exists", async () => {
      savedDocs["orders/order_cancel_none"] = {
        branchId: "branch_ahmedabad_1",
        deliveryStatus: "ready",
      };
      const err: any = await cancelPorterBooking("order_cancel_none", "Store Manager", ownBranchCaller).then(
        () => null,
        (e) => e
      );
      expect(err?.code).toBe("NOTHING_TO_CANCEL");
      expect(err?.statusCode).toBe(409);
    });

    it("denies a cross-branch staffer (Forbidden)", async () => {
      savedDocs["orders/order_cancel_2"] = {
        branchId: "branch_ahmedabad_1",
        porterOrderId: "PRTR-ORD-LIVE2",
        deliveryStatus: "in_transit",
      };
      const err: any = await cancelPorterBooking("order_cancel_2", "Store Manager", otherBranchCaller).then(
        () => null,
        (e) => e
      );
      expect(String(err?.message || "")).toMatch(/^Forbidden/);
      // Booking untouched by the denied caller.
      expect(savedDocs["orders/order_cancel_2"].deliveryStatus).toBe("in_transit");
    });

    it("legacy-only local release works when PORTER_ENABLED=false and never calls Porter HTTP", async () => {
      const prevEnabled = config.porter.enabled;
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      config.porter.enabled = false;
      try {
        savedDocs["orders/order_cancel_legacy_retired"] = {
          branchId: "branch_ahmedabad_1",
          porterOrderId: "PRTR-ORD-HIST-99",
          dispatchProvider: "porter",
          dispatchOrderId: "PRTR-ORD-HIST-99",
          deliveryStatus: "dispatched",
        };

        const res = await cancelPorterBooking(
          "order_cancel_legacy_retired",
          "Store Manager",
          ownBranchCaller
        );

        expect(res.success).toBe(true);
        expect(res.providerCancel).toBe("manual-required");
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(savedDocs["orders/order_cancel_legacy_retired"].deliveryStatus).toBe("rider_cancelled");
        expect(savedDocs["orders/order_cancel_legacy_retired"].porterProviderCancel).toBe(
          "manual-required"
        );
      } finally {
        fetchSpy.mockRestore();
        config.porter.enabled = prevEnabled;
      }
    });
  });
});

/**
 * W22-R6-01 (P3): Porter was the last lane persisting a provider-supplied
 * tracking URL verbatim. The create-order response wrote `data.tracking_url`
 * straight into `dispatchResult.trackingUrl` (→ `riderTrackingUrl` /
 * `delivery.trackingUrl`), and the DRIVER_ALLOCATED webhook took the first
 * NON-EMPTY candidate without validating it. Every other writer (Borzo /
 * Shadowfax book adapters, dispatch webhook) goes through
 * `sanitizeTrackingUrl`; these cases pin the same rule here:
 *   - javascript: / http: / whitespace-only are never persisted,
 *   - a padded https URL is persisted trimmed,
 *   - the webhook takes the first VALID candidate (an unsafe first field does
 *     not shadow a usable later one).
 */
describe("Porter tracking links are sanitized like every other writer (W22-R6-01)", () => {
  const okJson = (body: any) =>
    ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }) as any;

  const bookingOrder = (id: string) => ({
    id,
    branchId: "branch_ahmedabad_1",
    store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
    orderType: "delivery",
    customerPhone: "+91 99999 88888",
    customerName: "Aarav Shah",
    paymentChannel: "razorpay",
    branchCoordinates: { lat: 23.0131, lng: 72.5085 },
    deliveryAddress: {
      full: "102, Shivalik Highstreet, Vastrapur",
      lat: 23.0338,
      lng: 72.5262,
    },
  });

  describe("create-order response", () => {
    let prevLiveMock = false;
    let prevApiKey = "";
    let originalFetch: any;

    beforeEach(() => {
      prevLiveMock = config.mock.porterDispatch;
      prevApiKey = config.porter.apiKey;
      config.mock.porterDispatch = false; // exercise the LIVE create-order branch
      config.porter.apiKey = "test_porter_key_vitest_only";
      originalFetch = globalThis.fetch;
    });

    afterEach(() => {
      config.mock.porterDispatch = prevLiveMock;
      config.porter.apiKey = prevApiKey;
      globalThis.fetch = originalFetch;
    });

    it("drops javascript:, http: and blank tracking URLs instead of persisting them", async () => {
      const unsafe = ["javascript:alert(1)", "http://insecure.example/track", "   "];
      for (const [i, tracking] of unsafe.entries()) {
        const orderId = `order_track_bad_${i}`;
        savedDocs[`orders/${orderId}`] = bookingOrder(orderId);
        globalThis.fetch = vi.fn(async () =>
          okJson({ order_id: `PRTR-TRACK-BAD-${i}`, tracking_url: tracking })
        ) as any;

        await bookPorterRider(orderId, "Store Manager");

        const doc = savedDocs[`orders/${orderId}`];
        // The unsafe link reaches neither customer-visible field. An absent
        // link is cleared ("" / null), never left as the raw provider value.
        expect(doc.riderTrackingUrl || "").toBe("");
        expect(doc.delivery?.trackingUrl ?? null).toBeNull();
        expect(doc.riderTrackingUrl).not.toBe(tracking);
      }
    });

    it("persists a padded https URL trimmed in both fields", async () => {
      savedDocs["orders/order_track_ok"] = bookingOrder("order_track_ok");
      globalThis.fetch = vi.fn(async () =>
        okJson({
          order_id: "PRTR-TRACK-OK-1",
          tracking_url: " https://tracking.porter.in/track/OK-1 ",
        })
      ) as any;

      await bookPorterRider("order_track_ok", "Store Manager");

      const doc = savedDocs["orders/order_track_ok"];
      expect(doc.riderTrackingUrl).toBe("https://tracking.porter.in/track/OK-1");
      expect(doc.delivery?.trackingUrl).toBe("https://tracking.porter.in/track/OK-1");
    });
  });

  describe("DRIVER_ALLOCATED webhook", () => {
    async function allocate(
      orderId: string,
      porterOrderId: string,
      tracking: Record<string, any>
    ): Promise<any> {
      savedDocs[`orders/${orderId}`] = {
        ...bookingOrder(orderId),
        status: "ready",
        porterOrderId,
        dispatchProvider: "porter",
        deliveryStatus: "dispatched",
      };
      const payload = {
        event: "DRIVER_ALLOCATED",
        order_id: porterOrderId,
        request_id: `REQ-${orderId}`,
        driver_details: {
          name: "Rider One",
          phone: "+91 90000 00000",
          vehicle_number: "GJ-01-XX-0001",
        },
        ...tracking,
      };
      const raw = JSON.stringify(payload);
      await handlePorterWebhook(raw, porterSig(raw), payload);
      return savedDocs[`orders/${orderId}`];
    }

    it("drops javascript:/http:/whitespace-only links instead of persisting them", async () => {
      const unsafe = ["javascript:alert(1)", "http://insecure.example/track", "   "];
      for (const [i, tracking] of unsafe.entries()) {
        const doc = await allocate(`ord_wh_track_bad_${i}`, `PRTR-WH-TRACK-BAD-${i}`, {
          tracking_url: tracking,
        });
        expect(doc.riderTrackingUrl).toBeUndefined();
        expect(doc.delivery?.trackingUrl).toBeUndefined();
      }
    });

    it("persists a padded https link trimmed in both fields", async () => {
      const doc = await allocate("ord_wh_track_ok", "PRTR-WH-TRACK-OK-1", {
        tracking_url: " https://tracking.porter.in/track/OK-1 ",
      });
      expect(doc.riderTrackingUrl).toBe("https://tracking.porter.in/track/OK-1");
      expect(doc.delivery?.trackingUrl).toBe("https://tracking.porter.in/track/OK-1");
    });

    it("takes the first VALID candidate: an unsafe first field never shadows a usable later one", async () => {
      const doc = await allocate("ord_wh_track_first_valid", "PRTR-WH-TRACK-FV-1", {
        tracking_url: "javascript:alert(1)",
        tracking_link: " https://tracking.porter.in/track/2 ",
        track_url: "https://other.example/track/3",
      });
      expect(doc.riderTrackingUrl).toBe("https://tracking.porter.in/track/2");
      expect(doc.delivery?.trackingUrl).toBe("https://tracking.porter.in/track/2");
    });

    it("clears the 8-minute accept-overdue marker when a driver is allocated", async () => {
      const orderId = "ord_wh_accept_overdue_clear";
      const porterOrderId = "PRTR-WH-ACCEPT-CLEAR";
      savedDocs[`orders/${orderId}`] = {
        ...bookingOrder(orderId),
        status: "ready",
        porterOrderId,
        dispatchProvider: "porter",
        deliveryStatus: "dispatched",
        dispatchAcceptOverdue: true,
        dispatchAcceptOverdueAtMs: 12345,
        dispatchAcceptOverdueProvider: "porter",
      };
      const payload = {
        event: "DRIVER_ALLOCATED",
        order_id: porterOrderId,
        request_id: `REQ-${orderId}`,
        driver_details: { name: "Rider Accepted", phone: "+91 90000 00000" },
      };
      const raw = JSON.stringify(payload);
      await handlePorterWebhook(raw, porterSig(raw), payload);
      const doc = savedDocs[`orders/${orderId}`];
      expect(doc.riderName).toBe("Rider Accepted");
      expect(doc.dispatchAcceptOverdue).toBe(false);
      expect(doc.dispatchAcceptOverdueAtMs).toBeNull();
      expect(doc.dispatchAcceptOverdueProvider).toBeNull();
    });
  });
});
