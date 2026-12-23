import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

const { mockDb, savedDocs, defaultOrder, control } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const control = { failUnmatchedSet: false };
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    branchName: "Burgonomics CG Road",
    // Real orders carry the branch's own number as `store.phone` — a required
    // field of the client's OrderStoreSnapshot, written at order creation. The
    // dispatch adapters read it for the pickup contact, so an order fixture
    // without it cannot exercise a live create-order call.
    store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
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
        set: vi.fn(async (data: any) => {
          if (colName === "unmatched_dispatch_events" && control.failUnmatchedSet) {
            throw new Error("unmatched_dispatch_events write refused");
          }
          return mergeSet(colName, docId, data);
        }),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: (field: string, op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => ({ empty: true, docs: [] }),
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, defaultOrder, control };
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
  dispatchQuote,
  dispatchBook,
  dispatchRebook,
  savePorterManualBooking,
  dispatchCancel,
  dispatchDistanceKm,
} from "../src/modules/dispatch/dispatch.router";
import {
  handleDispatchWebhook,
  verifyDispatchWebhookSignature,
  normalizeDispatchEvent,
} from "../src/modules/dispatch/dispatch.webhooks";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const TEST_BORZO_WEBHOOK_SECRET = "test_borzo_whsec_vitest_only";
const TEST_SFX_WEBHOOK_SECRET = "test_sfx_shared_secret_vitest_only";

const PICKUP = { lat: 23.0131, lng: 72.5085 };
const DROP = { lat: 23.0338, lng: 72.5262 };
// ~21km from the branch — outside the 8km service radius.
const FAR_DROP = { lat: 23.15, lng: 72.65 };

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: ((url: string, init: any) => Response) | null = null;

// Full config snapshot so every test starts from (and restores to) a clean,
// explicit state — no cross-test mock/secret bleed.
let saved: any = {};

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    if (fetchHandler) return fetchHandler(u, init);
    return okJson({ message: "no fetch handler registered" }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = { ...defaultOrder(), ...extra };
}

function docOf(id: string): any {
  return savedDocs[`orders/${id}`];
}

function keysWithPrefix(prefix: string): string[] {
  return Object.keys(savedDocs).filter((k) => k.startsWith(prefix));
}

beforeEach(() => {
  saved = {
    borzo: { ...config.borzo },
    shadowfax: { ...config.shadowfax },
    porter: { ...config.porter },
    mock: { ...config.mock },
  };
  // Baseline: borzo + shadowfax mocked live; porter enabled but unkeyed and
  // unmocked (quote-as-coverage → manual lane).
  config.borzo.enabled = true;
  config.borzo.apiKey = "";
  config.borzo.customerId = "";
  config.borzo.webhookSecret = "";
  config.shadowfax.enabled = true;
  config.shadowfax.apiKey = "";
  config.shadowfax.clientCode = "";
  config.shadowfax.webhookSecret = "";
  // This legacy suite pins the agreed static-header callback path; the HMAC
  // path is covered by the hardening suites. The flag selects the documented
  // compat arm.
  config.shadowfax.contractVerified = true;
  config.porter.enabled = true;
  config.porter.apiKey = "";
  config.porter.customerId = "";
  config.porter.webhookSecret = "";
  config.mock.borzoDispatch = true;
  config.mock.shadowfaxDispatch = true;
  config.mock.porterDispatch = false;
  config.dispatch.fareConfirmDeltaInr = 20;
  config.dispatch.quoteTimeoutMs = 6000;

  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  control.failUnmatchedSet = false;
  // Canonical branch record: the pickup contact is resolved ONLY from
  // `branches/{branchId}` (client-writable `order.store` is not an authority).
  savedDocs["branches/branch_ahmedabad_1"] = {
    name: "Burgonomics CG Road",
    phone: "+91 98250 12345",
    coordinates: { lat: 23.0131, lng: 72.5085 },
  };
  fetchCalls = [];
  fetchHandler = null;
});

afterEach(() => {
  config.borzo = { ...saved.borzo };
  config.shadowfax = { ...saved.shadowfax };
  config.porter = { ...saved.porter };
  config.mock = { ...saved.mock };
});

describe("dispatchQuote (DR1/DR4/DR5)", () => {
  it("returns cheapest serviceable winner (borzo < shadowfax mock fares)", async () => {
    config.porter.enabled = false; // deterministic two-provider field
    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: DROP.lat,
      dropLng: DROP.lng,
    });

    const km = dispatchDistanceKm(PICKUP, DROP);
    expect(res.serviceable).toBe(true);
    expect(res.winner).toBe("borzo");
    expect(res.estimatedFare).toBe(Math.round(38 + 9 * km));
    expect(res.providers).toHaveLength(2);
    expect(res.providers[0]).toMatchObject({ provider: "borzo", outcome: "ok" });
    expect(res.providers[1]).toMatchObject({ provider: "shadowfax", outcome: "ok" });
    expect(res.quoteId).toMatch(/^QTE-BORZO-/);
    expect(res.validForSeconds).toBe(600);
  });

  it("returns serviceable:false (200, not an error) outside the 8km radius", async () => {
    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: FAR_DROP.lat,
      dropLng: FAR_DROP.lng,
    });
    expect(res.serviceable).toBe(false);
    expect(res.reason).toBe("not_serviced");
    expect(res.distanceKm).toBeGreaterThan(8);
    expect(fetchCalls).toHaveLength(0); // gate runs before any fan-out
  });

  it("fails closed 422 DISPATCH_COORDINATES_INVALID on a null-island pin", async () => {
    // Pickup (0,0): a broken store pin must not be quoted as a real pickup.
    await expect(
      dispatchQuote({
        pickupLat: 0,
        pickupLng: 0,
        dropLat: DROP.lat,
        dropLng: DROP.lng,
      })
    ).rejects.toMatchObject({ statusCode: 422, code: "DISPATCH_COORDINATES_INVALID" });

    // Drop (0,0): a missing customer pin must not reach the fan-out either.
    await expect(
      dispatchQuote({
        pickupLat: PICKUP.lat,
        pickupLng: PICKUP.lng,
        dropLat: 0,
        dropLng: 0,
      })
    ).rejects.toMatchObject({ statusCode: 422, code: "DISPATCH_COORDINATES_INVALID" });

    expect(fetchCalls).toHaveLength(0); // guard runs before any carrier call
  });

  it("keeps a keyed Shadowfax out of the fan-out until the contract flag is set (zero wire calls)", async () => {
    // GAP 2 at the level that actually matters: not "the report says so", but
    // "no request leaves the process". Keys are present and the provider is
    // enabled — only the human contract flag is missing.
    config.porter.enabled = false;
    config.mock.borzoDispatch = true; // keep a usable provider so the quote succeeds
    config.mock.shadowfaxDispatch = false;
    config.shadowfax.enabled = true;
    config.shadowfax.apiKey = "test_sfx_token";
    config.shadowfax.clientCode = "test_sfx_client";
    config.shadowfax.contractVerified = false;
    // Any response here would be an acceptable-shaped provider reply, so a leak
    // would show up as a successful shadowfax quote rather than a parse error.
    fetchHandler = () => okJson({ serviceable: true, delivery_cost: 42 });

    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: DROP.lat,
      dropLng: DROP.lng,
    });

    expect(res.winner).toBe("borzo");
    expect(res.providers.map((p: any) => p.provider)).not.toContain("shadowfax");
    expect(fetchCalls.filter((c) => /shadowfax/i.test(c.url))).toHaveLength(0);

    // Positive control: with the flag the provider DOES join the fan-out, so the
    // assertion above cannot pass by shadowfax being unreachable for some other
    // reason (disabled, unkeyed, misconfigured).
    config.shadowfax.contractVerified = true;
    const withContract = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: DROP.lat,
      dropLng: DROP.lng,
    });
    expect(withContract.providers.map((p: any) => p.provider)).toContain("shadowfax");
    expect(fetchCalls.some((c) => /shadowfax/i.test(c.url))).toBe(true);
  });

  it("fails closed 503 NO_SERVICEABLE_PROVIDER when no provider is eligible", async () => {
    config.porter.enabled = false;
    config.mock.borzoDispatch = false;
    config.mock.shadowfaxDispatch = false;

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        dispatchQuote({
          pickupLat: PICKUP.lat,
          pickupLng: PICKUP.lng,
          dropLat: DROP.lat,
          dropLng: DROP.lng,
        })
      ).rejects.toMatchObject({ statusCode: 503, code: "NO_SERVICEABLE_PROVIDER" });

      // Stage 4: the safe 503 must not be the ONLY trace — the provider's real
      // reason is logged, structured, server-side.
      const structured = warn.mock.calls.find((call) =>
        String(call[1] ?? "").includes("dispatch.quote.no_serviceable_provider")
      );
      expect(structured).toBeTruthy();
      const payload = JSON.parse(String(structured![1]));
      expect(Array.isArray(payload.outcomes)).toBe(true);
      expect(Array.isArray(payload.eligibleProviders)).toBe(true);
      // No provider was even eligible here, so both lists are empty — the log
      // still records the attempt with the coordinates and the event name.
      expect(payload.eligibleProviders).toEqual([]);
      expect(payload.outcomes).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("dispatchBook (§3 lifecycle)", () => {
  it("books the cheapest provider and persists the normalized lifecycle", async () => {
    config.porter.enabled = false;
    seedOrder("ord_book_1");

    const res = await dispatchBook({ orderId: "ord_book_1", staffName: "Test Staff" });

    expect(res.provider).toBe("borzo");
    expect(res.status).toBe("dispatched");
    expect(res.failover).toBeUndefined();
    expect(res.reused).toBe(false);
    expect(res.riderName).toContain("[TEST]"); // DR11 mock marking
    expect(res.providerOrderId).toMatch(/^BRZ-ORD-/);

    const doc = docOf("ord_book_1");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.dispatchStatus).toBe("dispatched");
    expect(doc.dispatchProvider).toBe("borzo");
    expect(doc.dispatchOrderId).toMatch(/^BRZ-ORD-/);
    expect(doc.dispatchedBy).toBe("Test Staff");
    expect(doc.dispatchedAt).toBe("MOCK_TIMESTAMP");
    expect(doc.dispatchGeoSource).toBe("live_gps");
    expect(doc.dispatchSource).toBe("mock");
    expect(doc.needsRebook).toBe(false);

    // Server-side providerOrderId → orderId binding for webhook resolution.
    const mapKeys = keysWithPrefix("dispatch_order_map/");
    expect(mapKeys).toHaveLength(1);
    expect(savedDocs[mapKeys[0]]).toMatchObject({ orderId: "ord_book_1", provider: "borzo" });
  });

  it("refuses outside the radius with 409 NOT_SERVICED and releases the claim", async () => {
    seedOrder("ord_far", { deliveryAddress: { full: "Off-zone address", lat: FAR_DROP.lat, lng: FAR_DROP.lng } });

    await expect(dispatchBook({ orderId: "ord_far" })).rejects.toMatchObject({
      statusCode: 409,
      code: "NOT_SERVICED",
    });

    const doc = docOf("ord_far");
    expect(doc.dispatchStatus).toBeNull(); // idle release, not failed
    expect(doc.deliveryStatus).toBeUndefined();
    expect(doc.dispatchOrderId).toBeUndefined();
  });

  it("fails closed 503 when zero providers are eligible, leaving the order clean", async () => {
    config.porter.enabled = false;
    config.mock.borzoDispatch = false;
    config.mock.shadowfaxDispatch = false;
    seedOrder("ord_noel");

    await expect(dispatchBook({ orderId: "ord_noel" })).rejects.toMatchObject({
      statusCode: 503,
      code: "NO_SERVICEABLE_PROVIDER",
    });

    const doc = docOf("ord_noel");
    expect(doc.dispatchStatus).toBeNull();
    expect(doc.deliveryStatus).toBeUndefined();
  });

  it("refuses dispatch when the drop pin has no GPS coordinates (422, pre-claim)", async () => {
    seedOrder("ord_nogps", { deliveryAddress: { full: "Text-only address", street: "CG Road" } });

    await expect(dispatchBook({ orderId: "ord_nogps" })).rejects.toMatchObject({
      statusCode: 422,
      code: "DISPATCH_GPS_MISSING",
    });
    expect(docOf("ord_nogps").dispatchStatus).toBeUndefined(); // never claimed
  });

  it("returns 202 DISPATCH_IN_PROGRESS on a fresh competing claim (double-tap)", async () => {
    seedOrder("ord_busy", { dispatchStatus: "dispatch_pending", dispatchClaimedAt: Date.now() });

    await expect(dispatchBook({ orderId: "ord_busy" })).rejects.toMatchObject({
      statusCode: 202,
      code: "DISPATCH_IN_PROGRESS",
      retryAfterMs: 2000,
    });
    expect(fetchCalls).toHaveLength(0); // rejected before any provider call
  });

  it("replays an already-active dispatch as reused:true (idempotent double-tap)", async () => {
    seedOrder("ord_active", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-ORD-777777",
      riderName: "[TEST] Existing Rider",
      dispatchSource: "mock",
      dispatchGeoSource: "live_gps",
    });

    const res = await dispatchBook({ orderId: "ord_active" });
    expect(res).toMatchObject({
      reused: true,
      provider: "borzo",
      providerOrderId: "BRZ-ORD-777777",
      status: "dispatched",
      riderName: "[TEST] Existing Rider",
    });
    expect(fetchCalls).toHaveLength(0);
  });

  it("asks for fare confirmation when the fresh quote drifted past threshold (DR7)", async () => {
    config.porter.enabled = false;
    seedOrder("ord_fare");

    const res = await dispatchBook({ orderId: "ord_fare", quotedFare: 10 });
    expect(res.needsFareConfirm).toBe(true);
    expect(res.provider).toBe("borzo");
    expect(res.newFare).toBeGreaterThan(10);
    expect(res.threshold).toBe(20); // max(20, 10% of 10)
    expect(res.delta).toBeGreaterThanOrEqual(20);

    const doc = docOf("ord_fare");
    expect(doc.deliveryStatus).toBeUndefined(); // nothing committed
    expect(doc.dispatchStatus).toBeNull(); // claim released for the confirm retry
    expect(doc.dispatchQuote).toBeTruthy();

    // The confirmed retry passes the fare the staff actually approved (the
    // fresh newFare), so the delta is zero and the booking commits. Confirming
    // the OLD fare must not bypass the check.
    seedOrder("ord_fare_ok");
    const ok = await dispatchBook({
      orderId: "ord_fare_ok",
      quotedFare: res.newFare as number,
      confirmFare: true,
    });
    expect(ok.provider).toBe("borzo");
    expect(ok.status).toBe("dispatched");
  });

  it("fails over to the next provider on a DEFINITE book-time rejection (DR6)", async () => {
    // Borzo live-keyed (so its create-order actually hits the wire), shadowfax
    // mocked, porter off. Cheapest quote: borzo 60 < shadowfax 71.
    config.borzo.apiKey = "test_borzo_key";
    config.mock.borzoDispatch = false;
    config.porter.enabled = false;
    fetchHandler = (url) => {
      if (url.includes("/calculate-order")) {
        // Real Business API 1.8 shape: fare at order.payment_amount (string).
        return okJson({ is_successful: true, order: { payment_amount: "60.00" } });
      }
      if (url.includes("/create-order")) {
        // F08: a 5xx create-order is now UNCERTAINTY (it parks for
        // reconciliation — see tests/dispatch.book-ambiguity.f08.test.ts).
        // A provider-REFUSED order (not_serviced code) is still a definite
        // rejection, so bounded failover must keep working for it.
        return okJson({ is_successful: false, errors: ["invalid_region"] }, 400);
      }
      return okJson({ message: "not found" }, 404);
    };
    seedOrder("ord_fo");

    const res = await dispatchBook({ orderId: "ord_fo" });

    expect(res.provider).toBe("shadowfax");
    expect(res.failover).toEqual({ from: "borzo", to: "shadowfax", cheapestProvider: "borzo" });
    expect(res.attempts).toEqual([
      expect.objectContaining({ provider: "borzo", outcome: "not_serviced" }),
      expect.objectContaining({ provider: "shadowfax", outcome: "booked" }),
    ]);
    expect(res.riderName).toContain("[TEST]");
    expect(fetchCalls.map((c) => c.url)).toHaveLength(2); // calculate + create, no more

    const doc = docOf("ord_fo");
    expect(doc.dispatchProvider).toBe("shadowfax");
    expect(doc.dispatchAttempts).toHaveLength(2);
  });

  it("never persists a provider-supplied unsafe tracking url (W20-R6-01)", async () => {
    // Shadowfax live, create-order echoes a javascript: track_url. The adapter
    // sanitises it to "", so neither the top-level riderTrackingUrl nor the
    // delivery mirror may carry it into the customer-visible order.
    config.borzo.enabled = false;
    config.porter.enabled = false;
    config.mock.shadowfaxDispatch = false;
    config.shadowfax.apiKey = "test_sfx_token";
    config.shadowfax.clientCode = "test_sfx_client";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    fetchHandler = (url) => {
      if (url.includes("/order-serviceability/")) {
        return okJson({ serviceable: true, pickup_eta: 10, drop_eta: 35, delivery_cost: 42 });
      }
      if (url.includes("/api/v2/orders/")) {
        return okJson(
          {
            message: "Order placed",
            data: { sfx_order_id: 21030621, track_url: "javascript:alert(1)" },
          },
          201
        );
      }
      return okJson({ message: "not found" }, 404);
    };
    seedOrder("ord_sfx_unsafe_track", {
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345", city: "Ahmedabad" },
      deliveryAddress: {
        full: "102, Shivalik Highstreet, Vastrapur",
        city: "Ahmedabad",
        lat: DROP.lat,
        lng: DROP.lng,
      },
    });

    const res = await dispatchBook({ orderId: "ord_sfx_unsafe_track" });
    expect(res.provider).toBe("shadowfax");

    const doc = docOf("ord_sfx_unsafe_track");
    expect(doc.riderTrackingUrl).toBeNull();
    expect(doc.delivery.trackingUrl).toBeNull();
  });

  it("persists a valid https tracking url from Shadowfax in both fields", async () => {
    config.borzo.enabled = false;
    config.porter.enabled = false;
    config.mock.shadowfaxDispatch = false;
    config.shadowfax.apiKey = "test_sfx_token";
    config.shadowfax.clientCode = "test_sfx_client";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    fetchHandler = (url) => {
      if (url.includes("/order-serviceability/")) {
        return okJson({ serviceable: true, pickup_eta: 10, drop_eta: 35, delivery_cost: 42 });
      }
      if (url.includes("/api/v2/orders/")) {
        return okJson(
          {
            message: "Order placed",
            data: {
              sfx_order_id: 21030622,
              track_url: " https://shadowfax.in/track/9 ",
            },
          },
          201
        );
      }
      return okJson({ message: "not found" }, 404);
    };
    seedOrder("ord_sfx_safe_track", {
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345", city: "Ahmedabad" },
      deliveryAddress: {
        full: "102, Shivalik Highstreet, Vastrapur",
        city: "Ahmedabad",
        lat: DROP.lat,
        lng: DROP.lng,
      },
    });

    await dispatchBook({ orderId: "ord_sfx_safe_track" });

    const doc = docOf("ord_sfx_safe_track");
    expect(doc.riderTrackingUrl).toBe("https://shadowfax.in/track/9");
    expect(doc.delivery.trackingUrl).toBe("https://shadowfax.in/track/9");
  });

  it("routes an unkeyed-Porter-only field to the manual lane (DR8, no status flip)", async () => {
    config.borzo.enabled = false;
    config.shadowfax.enabled = false;
    seedOrder("ord_manual");

    const res = await dispatchBook({ orderId: "ord_manual" });

    expect(res).toMatchObject({
      manual_action_required: true,
      provider: "porter",
      pasteEndpoint: "/dispatch/porter-manual",
      orderId: "ord_manual",
    });
    expect(res.attempts).toEqual([
      expect.objectContaining({ provider: "porter", outcome: "manual_required" }),
    ]);

    const doc = docOf("ord_manual");
    expect(doc.dispatchStatus).toBe("manual_pending");
    expect(doc.deliveryStatus).toBeUndefined(); // order stays actionable
    expect(doc.dispatchQuote.winner).toBe("porter");
    expect(doc.dispatchSource).toBeUndefined();
  });
});

describe("dispatchRebook", () => {
  it("409 NOT_REBOOKABLE for an order that is not waiting on a rebook", async () => {
    seedOrder("ord_rb_no");
    await expect(dispatchRebook({ orderId: "ord_rb_no" })).rejects.toMatchObject({
      statusCode: 409,
      code: "NOT_REBOOKABLE",
    });
  });

  it("re-enters the book flow for a needsRebook order", async () => {
    config.porter.enabled = false;
    seedOrder("ord_rb", { needsRebook: true, deliveryStatus: "rider_cancelled" });

    // Rebook now returns the DR7 fare gate (no recorded fare for this order)
    // instead of auto-confirming; the confirm tap re-enters /dispatch/book.
    const gate = await dispatchRebook({ orderId: "ord_rb", staffName: "Rebook Staff" });
    expect(gate.needsFareConfirm).toBe(true);
    expect(gate.confirmEndpoint).toBe("/dispatch/book");
    expect(docOf("ord_rb").deliveryStatus).toBe("rider_cancelled"); // nothing booked yet

    const res = await dispatchBook({
      orderId: "ord_rb",
      staffName: "Rebook Staff",
      quotedFare: gate.newFare,
      confirmFare: true,
    });
    expect(res.provider).toBe("borzo");
    expect(res.status).toBe("dispatched");

    const doc = docOf("ord_rb");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.needsRebook).toBe(false);
    expect(doc.dispatchedBy).toBe("Rebook Staff");
  });

  it("returns the DR7 fare gate for a drifted re-quote instead of auto-booking", async () => {
    config.porter.enabled = false;
    seedOrder("ord_rb_drift", {
      needsRebook: true,
      deliveryStatus: "rider_cancelled",
      // Recorded baseline far below the fresh quote: rebook must NOT spend
      // money at a fare staff never approved.
      dispatchQuote: {
        winner: "borzo",
        providers: [{ provider: "borzo", outcome: "ok", fare: 1 }],
        quotedAt: Date.now(),
      },
    });

    const res = await dispatchRebook({ orderId: "ord_rb_drift", staffName: "Rebook Staff" });

    expect(res.needsFareConfirm).toBe(true);
    expect(res.provider).toBe("borzo");
    // The card shows the baseline the gate compared against: the persisted
    // quote fare (1), not `undefined` (the caller passed no quotedFare).
    expect(res.quotedFare).toBe(1);
    expect(res.delta).toBeGreaterThanOrEqual(20);
    expect(res.confirmEndpoint).toBe("/dispatch/book");

    const doc = docOf("ord_rb_drift");
    expect(doc.deliveryStatus).toBe("rider_cancelled"); // nothing booked
    expect(doc.dispatchStatus).toBeNull(); // claim released for the confirm retry
    expect(doc.riderName).toBeUndefined();
    // The fresh quote is persisted so the confirm screen can show the number.
    expect(doc.dispatchQuote.providers.length).toBeGreaterThan(1);
  });
});

describe("savePorterManualBooking (DR8 paste lane)", () => {
  it("persists exactly what an API book would, with both map bindings", async () => {
    seedOrder("ord_paste");
    const res = await savePorterManualBooking({
      orderId: "ord_paste",
      porterOrderId: "POR-12345",
      trackingUrl: "https://porter.in/track/POR-12345",
      staffName: "Ops",
    });

    expect(res).toMatchObject({
      success: true,
      provider: "porter",
      orderId: "ord_paste",
      porterOrderId: "POR-12345",
      status: "dispatched",
      source: "manual_paste",
    });

    const doc = docOf("ord_paste");
    expect(doc.deliveryStatus).toBe("dispatched"); // poller eligibility
    expect(doc.dispatchStatus).toBe("dispatched");
    expect(doc.dispatchProvider).toBe("porter");
    expect(doc.dispatchOrderId).toBe("POR-12345");
    expect(doc.porterOrderId).toBe("POR-12345");
    expect(doc.dispatchSource).toBe("manual_paste");
    expect(doc.riderTrackingUrl).toBe("https://porter.in/track/POR-12345");
    expect(doc.dispatchedBy).toBe("Ops");
    expect(doc.needsRebook).toBe(false);

    expect(savedDocs["dispatch_order_map/POR-12345"]).toMatchObject({ orderId: "ord_paste", provider: "porter" });
    expect(savedDocs["porter_order_map/POR-12345"]).toMatchObject({ orderId: "ord_paste" });
  });

  it("is idempotent on replay of the same porter order id", async () => {
    seedOrder("ord_replay");
    await savePorterManualBooking({ orderId: "ord_replay", porterOrderId: "POR-777" });
    const again = await savePorterManualBooking({ orderId: "ord_replay", porterOrderId: "POR-777" });
    expect(again).toMatchObject({ reused: true, provider: "porter", providerOrderId: "POR-777" });
    expect(docOf("ord_replay").deliveryStatus).toBe("dispatched");
  });

  it("400 INVALID_PORTER_ORDER_ID for an unsafe id", async () => {
    seedOrder("ord_badid");
    await expect(
      savePorterManualBooking({ orderId: "ord_badid", porterOrderId: "bad/id" })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_PORTER_ORDER_ID" });
    expect(docOf("ord_badid").deliveryStatus).toBeUndefined();
  });

  it("400 TRACKING_URL_INVALID for a non-porter.in link", async () => {
    seedOrder("ord_badurl");
    await expect(
      savePorterManualBooking({
        orderId: "ord_badurl",
        porterOrderId: "POR-1",
        trackingUrl: "http://evil.example.com/track",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "TRACKING_URL_INVALID" });
    expect(docOf("ord_badurl").deliveryStatus).toBeUndefined();
  });

  it("409 DISPATCH_EXISTS when another provider owns the active dispatch", async () => {
    seedOrder("ord_conflict", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-ORD-9",
    });
    await expect(
      savePorterManualBooking({ orderId: "ord_conflict", porterOrderId: "POR-9" })
    ).rejects.toMatchObject({ statusCode: 409, code: "DISPATCH_EXISTS" });
    expect(docOf("ord_conflict").dispatchOrderId).toBe("BRZ-ORD-9"); // untouched
  });

  it("202 when a live API book claim is already in flight", async () => {
    seedOrder("ord_pend", { dispatchStatus: "dispatch_pending", dispatchClaimedAt: Date.now() });
    await expect(
      savePorterManualBooking({ orderId: "ord_pend", porterOrderId: "POR-2" })
    ).rejects.toMatchObject({ statusCode: 202, code: "DISPATCH_IN_PROGRESS" });
  });
});

describe("dispatchCancel", () => {
  it("does not send concurrent Shadowfax cancellation requests", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_concurrent", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    let release!: (response: Response) => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    fetchHandler = (() => {
      if (fetchCalls.length > 1) return new Response(null, { status: 500 });
      started(); return new Promise<Response>((resolve) => { release = resolve; });
    }) as any;
    const first = dispatchCancel({ orderId: "ord_sfx_concurrent" });
    await waiting;
    const second = dispatchCancel({ orderId: "ord_sfx_concurrent" });
    const result = await second.catch((err) => err);
    release(new Response(null, { status: 200 }));
    await first;
    expect(result).toMatchObject({ code: "DISPATCH_CANCEL_IN_PROGRESS" });
    expect(fetchCalls).toHaveLength(1);
  });
  it("cancels Shadowfax remotely before releasing its binding", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_cancel", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => new Response(null, { status: 200 });
    const res = await dispatchCancel({ orderId: "ord_sfx_cancel", staffName: "Ops" });
    expect(fetchCalls[0].url).toBe("https://hlbackend.staging.shadowfax.in/api/v2/orders/21030620/cancel/");
    expect(res.providerCancel).toBe("confirmed");
    expect(docOf("ord_sfx_cancel").dispatchProviderCancel).toBe("confirmed");
  });

  it("keeps the Shadowfax binding when provider cancellation fails", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_failure", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => new Response(null, { status: 500 });
    await expect(dispatchCancel({ orderId: "ord_sfx_failure" })).rejects.toThrow();
    expect(docOf("ord_sfx_failure").dispatchOrderId).toBe("21030620");
  });

  it("releases the cancellation guard after a failed Shadowfax cancel so staff can retry", async () => {
    // The guard exists to serialize CONCURRENT cancel requests, not to blacklist
    // the order: leaving it set after a provider fault wedges the booking on
    // `dispatched` forever (no cancel, and no rebook past the active binding).
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_retry", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => new Response(null, { status: 500 });
    await expect(dispatchCancel({ orderId: "ord_sfx_retry" })).rejects.toThrow();
    expect(docOf("ord_sfx_retry").dispatchCancelPending ?? null).toBeNull();
    expect(docOf("ord_sfx_retry").dispatchOrderId).toBe("21030620");

    fetchHandler = () => new Response(null, { status: 200 });
    const res = await dispatchCancel({ orderId: "ord_sfx_retry", staffName: "Ops" });
    expect(res.providerCancel).toBe("confirmed");
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1].url).toBe(
      "https://hlbackend.staging.shadowfax.in/api/v2/orders/21030620/cancel/"
    );
  });

  it("does not clear a newer cancellation's guard when an older attempt fails", async () => {
    // Fresh-binding recheck on the CLEANUP path: the failing attempt may only
    // release the guard while it still names the booking it tried to cancel. A
    // concurrent attempt that took the guard over (same order, newer booking)
    // keeps it, so its remote cancel is never de-serialized by a stale failure.
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_stale_fail", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => {
      // The winner replaces the binding + guard while our request is in flight.
      savedDocs["orders/ord_sfx_stale_fail"] = {
        ...savedDocs["orders/ord_sfx_stale_fail"],
        dispatchOrderId: "21030621",
        dispatchCancelPending: { provider: "shadowfax", providerOrderId: "21030621" },
      };
      return new Response(null, { status: 500 });
    };
    await expect(dispatchCancel({ orderId: "ord_sfx_stale_fail" })).rejects.toThrow();
    expect(docOf("ord_sfx_stale_fail").dispatchCancelPending).toEqual({
      provider: "shadowfax",
      providerOrderId: "21030621",
    });
  });

  it("persists remoteCancelled when finalize throws after a successful remote cancel; retry finalizes WITHOUT calling the provider again", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_finalize_throw", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => new Response(null, { status: 200 });
    // Tx1 = guard set (ok), Tx2 = mark remote cancelled (ok),
    // Tx3 = finalize (throws), Tx4 = settle keeps the remoteCancelled guard (ok).
    const runTx = mockDb.runTransaction as any;
    const origImpl = runTx.getMockImplementation();
    runTx.mockImplementationOnce(origImpl);
    runTx.mockImplementationOnce(origImpl);
    runTx.mockImplementationOnce(async () => { throw new Error("finalize boom"); });
    await expect(dispatchCancel({ orderId: "ord_sfx_finalize_throw" })).rejects.toThrow("finalize boom");
    const afterFail = docOf("ord_sfx_finalize_throw");
    expect(afterFail.dispatchCancelPending).toMatchObject({
      provider: "shadowfax",
      providerOrderId: "21030620",
      remoteCancelled: true,
    });
    expect(fetchCalls).toHaveLength(1);

    // Retry: the persisted remoteCancelled fact skips the provider call and
    // only re-runs finalization.
    const retry = await dispatchCancel({ orderId: "ord_sfx_finalize_throw", staffName: "Ops" });
    expect(retry).toMatchObject({ success: true, provider: "shadowfax", providerCancel: "confirmed" });
    expect(fetchCalls).toHaveLength(1);
    expect(docOf("ord_sfx_finalize_throw").dispatchCancelPending ?? null).toBeNull();
    expect(docOf("ord_sfx_finalize_throw").dispatchProviderCancel).toBe("confirmed");
  });

  it("recovers a STALE Shadowfax cancel guard instead of 409-wedging forever", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_stale_guard", {
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "21030620",
      dispatchCancelPending: {
        provider: "shadowfax",
        providerOrderId: "21030620",
        startedAtMs: Date.now() - 11 * 60 * 1000,
      },
    });
    fetchHandler = () => new Response(null, { status: 200 });
    const res = await dispatchCancel({ orderId: "ord_sfx_stale_guard", staffName: "Ops" });
    expect(res).toMatchObject({ success: true, provider: "shadowfax", providerCancel: "confirmed" });
    expect(fetchCalls).toHaveLength(1);
    expect(docOf("ord_sfx_stale_guard").dispatchCancelPending ?? null).toBeNull();
  });

  it("recovers a legacy un-timestamped Shadowfax cancel guard", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_legacy_guard", {
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "21030620",
      dispatchCancelPending: { provider: "shadowfax", providerOrderId: "21030620" },
    });
    fetchHandler = () => new Response(null, { status: 200 });
    const res = await dispatchCancel({ orderId: "ord_sfx_legacy_guard", staffName: "Ops" });
    expect(res).toMatchObject({ success: true, provider: "shadowfax", providerCancel: "confirmed" });
    expect(fetchCalls).toHaveLength(1);
    expect(docOf("ord_sfx_legacy_guard").dispatchCancelPending ?? null).toBeNull();
  });

  it("still rejects a FRESH Shadowfax cancel guard (in-progress conflict safety)", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_fresh_guard", {
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "21030620",
      dispatchCancelPending: {
        provider: "shadowfax",
        providerOrderId: "21030620",
        startedAtMs: Date.now(),
      },
    });
    fetchHandler = () => new Response(null, { status: 200 });
    await expect(dispatchCancel({ orderId: "ord_sfx_fresh_guard" })).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_CANCEL_IN_PROGRESS",
    });
    expect(fetchCalls).toHaveLength(0);
    expect(docOf("ord_sfx_fresh_guard").dispatchOrderId).toBe("21030620");
  });

  it("releases the guard when finalize exits non-success (terminal) after a successful remote cancel", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_finalize_terminal", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => {
      savedDocs["orders/ord_sfx_finalize_terminal"] = {
        ...savedDocs["orders/ord_sfx_finalize_terminal"],
        deliveryStatus: "delivered",
      };
      return new Response(null, { status: 200 });
    };
    await expect(dispatchCancel({ orderId: "ord_sfx_finalize_terminal" })).rejects.toMatchObject({
      code: "DISPATCH_LOCKED",
    });
    expect(docOf("ord_sfx_finalize_terminal").dispatchCancelPending ?? null).toBeNull();
  });

  it("preserves a newer guard when finalize fails bindingChanged after a successful remote cancel", async () => {
    config.shadowfax.apiKey = "your_api_token";
    config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
    seedOrder("ord_sfx_finalize_newer", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    fetchHandler = () => {
      savedDocs["orders/ord_sfx_finalize_newer"] = {
        ...savedDocs["orders/ord_sfx_finalize_newer"],
        dispatchOrderId: "21030621",
        dispatchCancelPending: { provider: "shadowfax", providerOrderId: "21030621" },
      };
      return new Response(null, { status: 200 });
    };
    await expect(dispatchCancel({ orderId: "ord_sfx_finalize_newer" })).rejects.toMatchObject({
      code: "DISPATCH_BINDING_CHANGED",
    });
    expect(docOf("ord_sfx_finalize_newer").dispatchCancelPending).toEqual({
      provider: "shadowfax",
      providerOrderId: "21030621",
    });
  });
  it("409 NOTHING_TO_CANCEL when no dispatch is active", async () => {
    seedOrder("ord_cxl_no");
    await expect(dispatchCancel({ orderId: "ord_cxl_no" })).rejects.toMatchObject({
      statusCode: 409,
      code: "NOTHING_TO_CANCEL",
    });
  });

  it("releases a borzo dispatch locally with manual-required honesty", async () => {
    seedOrder("ord_cxl", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-ORD-9",
      riderName: "[TEST] Borzo Rider Kiran",
    });

    const res = await dispatchCancel({ orderId: "ord_cxl", staffName: "Ops" });
    expect(res).toMatchObject({
      success: true,
      provider: "borzo",
      providerCancel: "manual-required",
    });

    const doc = docOf("ord_cxl");
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.dispatchStatus).toBe("cancelled_by_store");
    expect(doc.dispatchProviderCancel).toBe("manual-required");
    expect(doc.needsRebook).toBe(true);
    expect(doc.cancelledBy).toBe("Ops");
  });

  it("delegates a porter dispatch to cancelPorterBooking (porter field semantics)", async () => {
    seedOrder("ord_pcxl", {
      deliveryStatus: "dispatched",
      dispatchProvider: "porter",
      dispatchOrderId: "POR-1",
      porterOrderId: "POR-1",
    });

    const res = await dispatchCancel({ orderId: "ord_pcxl", staffName: "Ops" });
    expect(res).toMatchObject({ success: true, provider: "porter", providerCancel: "manual-required" });

    const doc = docOf("ord_pcxl");
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.porterDispatchStatus).toBe("cancelled_by_store"); // porter's own field
    expect(doc.needsRebook).toBe(true);
  });
});

describe("dispatch webhooks (DR10)", () => {
  it("applies the official Shadowfax location callback to its current correlated booking", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2017-11-30T09:25:18.000Z"));
    config.shadowfax.webhookSecret = TEST_SFX_WEBHOOK_SECRET;
    seedOrder("ord_location", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620" });
    savedDocs["dispatch_correlation_map/8145671314"] = { orderId: "ord_location", provider: "shadowfax", generation: 1, providerOrderId: "21030620" };
    savedDocs["dispatch_order_map/21030620"] = { orderId: "ord_location", provider: "shadowfax" };
    const payload = { order_id: "8145671314", rider_name: "Amit Kumar", rider_longitude: 77.66824096441269, time: "2017-11-30T09:25:17.000000Z", rider_latitude: 12.991595437657885, sfx_rider_id: 3419, location_accuracy: "31.0", pickup_eta: 3, drop_eta: 18 };
    await handleDispatchWebhook("shadowfax", JSON.stringify(payload), TEST_SFX_WEBHOOK_SECRET, payload);
    expect(docOf("ord_location").delivery.riderLocation).toEqual({ lat: payload.rider_latitude, lng: payload.rider_longitude });
    expect(docOf("ord_location").deliveryStatus).toBe("dispatched");
    vi.useRealTimers();
  });

  it("resolves a location callback that carries the provider order id instead of our token", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2017-11-30T09:25:18.000Z"));
    config.shadowfax.webhookSecret = TEST_SFX_WEBHOOK_SECRET;
    seedOrder("ord_location_sfxid", {
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "21030620",
    });
    // No correlation-map row: the vendor sent its own order id.
    savedDocs["dispatch_order_map/21030620"] = { orderId: "ord_location_sfxid", provider: "shadowfax" };
    const payload = {
      order_id: "21030620",
      rider_name: "Amit Kumar",
      rider_longitude: 77.66824096441269,
      time: "2017-11-30T09:25:17.000000Z",
      rider_latitude: 12.991595437657885,
      sfx_rider_id: 3419,
      location_accuracy: "31.0",
      pickup_eta: 3,
      drop_eta: 18,
    };
    await handleDispatchWebhook("shadowfax", JSON.stringify(payload), TEST_SFX_WEBHOOK_SECRET, payload);
    expect(docOf("ord_location_sfxid").delivery.riderLocation).toEqual({
      lat: payload.rider_latitude,
      lng: payload.rider_longitude,
    });
    vi.useRealTimers();
  });

  it("does not overwrite the current rider location with an old Shadowfax callback", async () => {
    config.shadowfax.webhookSecret = TEST_SFX_WEBHOOK_SECRET;
    seedOrder("ord_stale_location", { deliveryStatus: "dispatched", dispatchProvider: "shadowfax", dispatchOrderId: "21030620", delivery: { riderLocation: { lat: 12.9, lng: 77.6 } } });
    savedDocs["dispatch_correlation_map/8145671314"] = { orderId: "ord_stale_location", provider: "shadowfax", generation: 1, providerOrderId: "21030620" };
    savedDocs["dispatch_order_map/21030620"] = { orderId: "ord_stale_location", provider: "shadowfax" };
    const payload = { order_id: "8145671314", rider_name: "Amit Kumar", rider_longitude: 77.66824096441269, time: "2017-11-30T09:25:17.000000Z", rider_latitude: 12.991595437657885, sfx_rider_id: 3419, location_accuracy: "31.0", pickup_eta: 3, drop_eta: 18 };
    await handleDispatchWebhook("shadowfax", JSON.stringify(payload), TEST_SFX_WEBHOOK_SECRET, payload);
    expect(docOf("ord_stale_location").delivery.riderLocation).toEqual({ lat: 12.9, lng: 77.6 });
  });
  const borzoSig = (rawBody: string) => computeHmacSha256(rawBody, TEST_BORZO_WEBHOOK_SECRET);

  beforeEach(() => {
    config.borzo.webhookSecret = TEST_BORZO_WEBHOOK_SECRET;
  });

  it("verifyDispatchWebhookSignature accepts sha256= prefixed signatures and denies empty secrets", () => {
    const raw = JSON.stringify({ event: "DELIVERED" });
    const sig = computeHmacSha256(raw, TEST_BORZO_WEBHOOK_SECRET);
    expect(verifyDispatchWebhookSignature("borzo", raw, sig)).toBe(true);
    expect(verifyDispatchWebhookSignature("borzo", raw, `sha256=${sig}`)).toBe(true);
    expect(verifyDispatchWebhookSignature("borzo", raw, "deadbeef")).toBe(false);
    expect(verifyDispatchWebhookSignature("borzo", raw, "")).toBe(false);

    const prev = config.borzo.webhookSecret;
    config.borzo.webhookSecret = ""; // fail-closed: empty secret denies
    expect(verifyDispatchWebhookSignature("borzo", raw, sig)).toBe(false);
    config.borzo.webhookSecret = prev;
  });

  it("accepts both standard encodings of the documented HMAC (vendor doc omits encoding)", () => {
    const raw = JSON.stringify({
      event_type: "delivery_changed",
      delivery: { status: "parcel_picked_up", order_id: 1250032 },
    });
    const hex = computeHmacSha256(raw, TEST_BORZO_WEBHOOK_SECRET);
    const b64 = Buffer.from(hex, "hex").toString("base64");

    expect(verifyDispatchWebhookSignature("borzo", raw, hex)).toBe(true);
    expect(verifyDispatchWebhookSignature("borzo", raw, hex.toUpperCase())).toBe(true);
    expect(verifyDispatchWebhookSignature("borzo", raw, b64)).toBe(true);
    expect(verifyDispatchWebhookSignature("borzo", raw, `sha256=${b64}`)).toBe(true);

    // The SAME secret is still required: a digest under another key never
    // verifies in either encoding, so this widening is not an auth bypass.
    const wrongKey = computeHmacSha256(raw, "not_the_callback_secret");
    expect(verifyDispatchWebhookSignature("borzo", raw, wrongKey)).toBe(false);
    expect(
      verifyDispatchWebhookSignature(
        "borzo",
        raw,
        Buffer.from(wrongKey, "hex").toString("base64")
      )
    ).toBe(false);
    expect(verifyDispatchWebhookSignature("borzo", raw, "")).toBe(false);
  });

  it("verifies Shadowfax's agreed static header, not an invented HMAC", () => {
    const raw = JSON.stringify({ order_id: "8145671314", rider_name: "Amit Kumar", rider_longitude: 77.66824096441269, time: "2017-11-30T09:25:17.000000Z", rider_latitude: 12.991595437657885, sfx_rider_id: 3419, location_accuracy: "31.0", pickup_eta: 3, drop_eta: 18 });
    config.shadowfax.webhookSecret = TEST_SFX_WEBHOOK_SECRET;

    // Shadowfax has no native HMAC; under the human-verified contract flag the
    // team's static shared header is accepted. A real HMAC over the same
    // secret is always accepted (it proves knowledge of the secret).
    expect(verifyDispatchWebhookSignature("shadowfax", raw, TEST_SFX_WEBHOOK_SECRET)).toBe(true);
    expect(
      verifyDispatchWebhookSignature(
        "shadowfax",
        raw,
        computeHmacSha256(raw, TEST_SFX_WEBHOOK_SECRET)
      )
    ).toBe(true);
    expect(verifyDispatchWebhookSignature("shadowfax", raw, "deadbeef")).toBe(false);
    expect(verifyDispatchWebhookSignature("shadowfax", raw, "")).toBe(false);

    // Without the contract flag the static header is refused; the HMAC form
    // still works.
    config.shadowfax.contractVerified = false;
    expect(verifyDispatchWebhookSignature("shadowfax", raw, TEST_SFX_WEBHOOK_SECRET)).toBe(false);
    expect(
      verifyDispatchWebhookSignature(
        "shadowfax",
        raw,
        computeHmacSha256(raw, TEST_SFX_WEBHOOK_SECRET)
      )
    ).toBe(true);

    config.shadowfax.webhookSecret = "";
    expect(verifyDispatchWebhookSignature("shadowfax", raw, TEST_SFX_WEBHOOK_SECRET)).toBe(false);
  });

  it("refuses the Shadowfax static header in declared production while accepting HMAC", () => {
    const raw = JSON.stringify({ order_id: "8145671314", order_status: "ALLOTTED" });
    const prevEnv = process.env.BURGONOMICS_ENV;
    config.shadowfax.webhookSecret = TEST_SFX_WEBHOOK_SECRET;
    config.shadowfax.contractVerified = true;
    try {
      process.env.BURGONOMICS_ENV = "production";
      expect(verifyDispatchWebhookSignature("shadowfax", raw, TEST_SFX_WEBHOOK_SECRET)).toBe(false);
      expect(
        verifyDispatchWebhookSignature(
          "shadowfax",
          raw,
          computeHmacSha256(raw, TEST_SFX_WEBHOOK_SECRET)
        )
      ).toBe(true);
      process.env.BURGONOMICS_ENV = "staging";
      expect(verifyDispatchWebhookSignature("shadowfax", raw, TEST_SFX_WEBHOOK_SECRET)).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.BURGONOMICS_ENV;
      else process.env.BURGONOMICS_ENV = prevEnv;
    }
  });

  it("normalizes provider aliases to the canonical lifecycle", () => {
    expect(normalizeDispatchEvent("RIDER_ASSIGNED")).toBe("DRIVER_ALLOCATED");
    // Courier holds the parcel → already out for delivery (STARTED_DELIVERY),
    // not merely arrived at pickup. Matches parcel_picked_up below.
    expect(normalizeDispatchEvent("picked-up")).toBe("STARTED_DELIVERY");
    expect(normalizeDispatchEvent(" out_for_delivery ")).toBe("STARTED_DELIVERY");
    expect(normalizeDispatchEvent("COMPLETED")).toBe("DELIVERED");
    expect(normalizeDispatchEvent("NO_RIDERS_FOUND")).toBe("RIDER_CANCELLED");
    expect(normalizeDispatchEvent("TELEPORTED")).toBeNull();
    // Borzo delivery statuses (doc-confirmed) + scope-dependent `active`.
    expect(normalizeDispatchEvent("parcel_picked_up")).toBe("STARTED_DELIVERY");
    expect(normalizeDispatchEvent("finished")).toBe("DELIVERED");
    expect(normalizeDispatchEvent("courier_assigned")).toBe("DRIVER_ALLOCATED");
    expect(normalizeDispatchEvent("active", "order")).toBe("DRIVER_ALLOCATED");
    expect(normalizeDispatchEvent("active", "delivery")).toBe("STARTED_DELIVERY");
    // Shadowfax order_status callbacks (doc-confirmed).
    expect(normalizeDispatchEvent("ALLOTTED")).toBe("DRIVER_ALLOCATED");
    expect(normalizeDispatchEvent("ARRIVED")).toBe("ARRIVED_AT_PICKUP");
    expect(normalizeDispatchEvent("DISPATCHED")).toBe("STARTED_DELIVERY");
    expect(normalizeDispatchEvent("CANCELLED_BY_CUSTOMER")).toBe("RIDER_CANCELLED");
  });

  it("applies a valid DELIVERED event through dispatch_order_map and dedups redelivery", async () => {
    seedOrder("ord_hook", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-DEL-1",
    });
    savedDocs["dispatch_order_map/BZ-DEL-1"] = { orderId: "ord_hook", provider: "borzo" };

    const payload = { event: "DELIVERED", order_id: "BZ-DEL-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_hook");
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(doc.deliveredAt).toBe("MOCK_TIMESTAMP");
    expect(doc.dispatchWebhookEvent).toBe("DELIVERED");

    const dedupKeys = keysWithPrefix("dispatch_webhook_events/dwe_borzo_DELIVERED_BZ-DEL-1_");
    expect(dedupKeys).toHaveLength(1);
    expect(savedDocs[dedupKeys[0]].status).toBe("processed");

    // Redelivery with the same raw body must be skipped (status-gated dedup).
    savedDocs["orders/ord_hook"].deliveryStatus = "in_transit";
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);
    expect(docOf("ord_hook").deliveryStatus).toBe("in_transit"); // untouched
  });

  it("rejects forged signatures with 401 and leaves the order untouched", async () => {
    seedOrder("ord_forge", { deliveryStatus: "in_transit" });
    const payload = { event: "DELIVERED", order_id: "BZ-DEL-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);

    await expect(handleDispatchWebhook("borzo", raw, "deadbeef", payload)).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(docOf("ord_forge").deliveryStatus).toBe("in_transit");
  });

  it("parks unknown events without touching the order", async () => {
    seedOrder("ord_unknown", { deliveryStatus: "in_transit" });
    savedDocs["dispatch_order_map/BZ-DEL-1"] = { orderId: "ord_unknown", provider: "borzo" };

    const payload = { event: "TELEPORTED", order_id: "BZ-DEL-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_unknown").deliveryStatus).toBe("in_transit"); // untouched
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({
      provider: "borzo",
      reason: "unknown_event",
      status: "needs_review",
    });
  });

  it("answers a RETRYABLE error when the durable park write fails (never a silent 200)", async () => {
    seedOrder("ord_park_fail", { deliveryStatus: "in_transit" });
    control.failUnmatchedSet = true;
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-DEL-1",
      reason: "Rider too busy",
      timestamp: Date.now() - 20 * 60 * 1000,
    };
    const raw = JSON.stringify(payload);

    await expect(handleDispatchWebhook("borzo", raw, borzoSig(raw), payload)).rejects.toMatchObject({
      statusCode: 503,
      code: "DISPATCH_PARK_WRITE_FAILED",
    });
    // No park row was written, so the provider MUST be told to retry - a 200
    // here would end its retries with the event applied nowhere.
    control.failUnmatchedSet = false;
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("lets the provider clock decide for a stale RETRY so an unapplied event can still apply", async () => {
    // The old wall-clock gate parked this retry and answered 200, ending the
    // provider's retries for an event we had never applied (Borzo has no poller).
    // With a scoped clock 40 min old and this event 20 min old, the event is
    // NEWER than what was applied: it must apply.
    seedOrder("ord_stale", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-DEL-1",
      lastProviderEventAtMs: Date.now() - 40 * 60 * 1000,
      lastProviderEventDispatchOrderId: "BZ-DEL-1",
      branchId: "branch_ahmedabad_1",
    });
    savedDocs["dispatch_order_map/BZ-DEL-1"] = { orderId: "ord_stale", provider: "borzo" };
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-DEL-1",
      reason: "Rider too busy",
      timestamp: Date.now() - 20 * 60 * 1000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_stale").deliveryStatus).toBe("rider_cancelled");
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("still parks an ancient state-changing event when NO scoped clock exists", async () => {
    seedOrder("ord_stale_empty_clock", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-DEL-2",
      branchId: "branch_ahmedabad_1",
    });
    savedDocs["dispatch_order_map/BZ-DEL-2"] = {
      orderId: "ord_stale_empty_clock",
      provider: "borzo",
    };
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-DEL-2",
      reason: "Rider too busy",
      timestamp: Date.now() - 20 * 60 * 1000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_stale_empty_clock").deliveryStatus).toBe("in_transit");
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({ reason: "stale_provider_event" });
  });

  it("still refuses an event OLDER than the applied one", async () => {
    seedOrder("ord_clock_older", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-DEL-3",
      lastProviderEventAtMs: Date.now() - 10 * 60 * 1000,
      lastProviderEventDispatchOrderId: "BZ-DEL-3",
      branchId: "branch_ahmedabad_1",
    });
    savedDocs["dispatch_order_map/BZ-DEL-3"] = { orderId: "ord_clock_older", provider: "borzo" };
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-DEL-3",
      reason: "old news",
      timestamp: Date.now() - 20 * 60 * 1000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_clock_older").deliveryStatus).toBe("in_transit");
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({ reason: "stale_provider_event" });
  });

  it("still parks a FUTURE-skewed state-changing event (clock poisoning)", async () => {
    seedOrder("ord_future", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-DEL-4",
      branchId: "branch_ahmedabad_1",
    });
    savedDocs["dispatch_order_map/BZ-DEL-4"] = { orderId: "ord_future", provider: "borzo" };
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-DEL-4",
      reason: "clock skew",
      timestamp: Date.now() + 10 * 60 * 1000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_future").deliveryStatus).toBe("in_transit");
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({ reason: "stale_event" });
  });

  it("applies a late DELIVERED because it is forward-only", async () => {
    seedOrder("ord_late_del", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-DEL-1",
      branchId: "branch_ahmedabad_1",
    });
    savedDocs["dispatch_order_map/BZ-DEL-1"] = { orderId: "ord_late_del", provider: "borzo" };

    const payload = {
      event: "DELIVERED",
      order_id: "BZ-DEL-1",
      timestamp: Date.now() - 20 * 60 * 1000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    // Borzo has no status poller; parking a late completion left the order in
    // transit forever and COD unsettled. The terminal guard still refuses this
    // event on a cancelled booking.
    expect(docOf("ord_late_del").deliveryStatus).toBe("delivered");
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("applies RIDER_CANCELLED with needsRebook and marks the dedup doc processed", async () => {
    seedOrder("ord_rc", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-RC-1",
      branchId: "branch_ahmedabad_1",
    });
    savedDocs["dispatch_order_map/BZ-RC-1"] = { orderId: "ord_rc", provider: "borzo" };

    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-RC-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_rc");
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.riderCancellationReason).toBe("Rider too busy");
    expect(doc.status).toMatchObject({ code: "RIDER_CANCELLED", terminal: false });

    const dedupKeys = keysWithPrefix("dispatch_webhook_events/dwe_borzo_RIDER_CANCELLED_BZ-RC-1_");
    expect(dedupKeys).toHaveLength(1);
    expect(savedDocs[dedupKeys[0]].status).toBe("processed");
  });

  it("parks a hint/binding conflict (map wins, order never flipped)", async () => {
    seedOrder("ord_bound", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-REAL-1",
    });
    savedDocs["dispatch_order_map/BZ-REAL-1"] = { orderId: "ord_bound", provider: "borzo" };

    const payload = {
      event: "DELIVERED",
      order_id: "BZ-REAL-1",
      merchant_order_id: "ord_other", // hint disagrees with the map
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_bound").deliveryStatus).toBe("dispatched"); // untouched
    expect(savedDocs["orders/ord_other"]).toBeUndefined(); // never resolved, never flipped
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({ reason: "order_id_conflict" });
  });

  it("applies real Borzo delivery callbacks (nested delivery.status + courier)", async () => {
    seedOrder("ord_bzcb", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "12345",
    });
    savedDocs["dispatch_order_map/12345"] = { orderId: "ord_bzcb", provider: "borzo" };

    // 1) courier_assigned → DRIVER_ALLOCATED: nested courier becomes rider fields.
    const assignPayload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: {
        order_id: 12345, // numeric full order id — map lookup via String()
        status: "courier_assigned",
        client_order_id: "ord_bzcb", // point-level hint (matches map)
        tracking_url: "https://track.borzodelivery.com/t/abc",
        courier: { surname: "Kumar", name: "Amit", phone: "918880000001" },
      },
    };
    await handleDispatchWebhook(
      "borzo",
      JSON.stringify(assignPayload),
      borzoSig(JSON.stringify(assignPayload)),
      assignPayload
    );
    const afterAssign = docOf("ord_bzcb");
    expect(afterAssign.deliveryStatus).toBe("dispatched");
    expect(afterAssign.riderName).toBe("Kumar Amit");
    expect(afterAssign.riderPhone).toBe("918880000001");
    expect(afterAssign.riderTrackingUrl).toBe("https://track.borzodelivery.com/t/abc");
    expect(afterAssign.dispatchWebhookEvent).toBe("courier_assigned");

    // 2) parcel_picked_up → STARTED_DELIVERY: status flips, no park.
    const pickedPayload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: { order_id: 12345, status: "parcel_picked_up", client_order_id: "ord_bzcb" },
    };
    await handleDispatchWebhook(
      "borzo",
      JSON.stringify(pickedPayload),
      borzoSig(JSON.stringify(pickedPayload)),
      pickedPayload
    );
    const doc = docOf("ord_bzcb");
    expect(doc.deliveryStatus).toBe("in_transit");
    expect(doc.status).toMatchObject({ code: "OUT_FOR_DELIVERY", terminal: false });
    expect(doc.dispatchWebhookEvent).toBe("parcel_picked_up");
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("maps order-scope Borzo `active` to DRIVER_ALLOCATED and delivery-scope to STARTED_DELIVERY", async () => {
    seedOrder("ord_ordact", { dispatchProvider: "borzo", dispatchOrderId: "888" });
    savedDocs["dispatch_order_map/888"] = { orderId: "ord_ordact", provider: "borzo" };

    const orderPayload = {
      event_datetime: new Date().toISOString(),
      event_type: "order_changed",
      order: { order_id: 888, status: "active", client_order_id: "ord_ordact" },
    };
    await handleDispatchWebhook(
      "borzo",
      JSON.stringify(orderPayload),
      borzoSig(JSON.stringify(orderPayload)),
      orderPayload
    );
    expect(docOf("ord_ordact").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_ordact").dispatchWebhookEvent).toBe("active");

    seedOrder("ord_delact", { deliveryStatus: "dispatched", dispatchProvider: "borzo", dispatchOrderId: "889" });
    savedDocs["dispatch_order_map/889"] = { orderId: "ord_delact", provider: "borzo" };
    const deliveryPayload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: { order_id: 889, status: "active", client_order_id: "ord_delact" },
    };
    await handleDispatchWebhook(
      "borzo",
      JSON.stringify(deliveryPayload),
      borzoSig(JSON.stringify(deliveryPayload)),
      deliveryPayload
    );
    expect(docOf("ord_delact").deliveryStatus).toBe("in_transit");
  });

  it("courier_departed under-claims: en route TO pickup never flips in_transit (DOC VERIFIED meaning)", async () => {
    seedOrder("ord_bzdeparted", { deliveryStatus: "dispatched", dispatchProvider: "borzo", dispatchOrderId: "890" });
    savedDocs["dispatch_order_map/890"] = { orderId: "ord_bzdeparted", provider: "borzo" };
    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      // Documented Business API 1.8 meaning: "Courier departed to the pick-up
      // point" - the parcel is NOT moving, so this must NOT resolve to
      // STARTED_DELIVERY (in_transit). parcel_picked_up is that event.
      delivery: {
        order_id: 890,
        status: "courier_departed",
        client_order_id: "ord_bzdeparted",
        courier: { surname: "Patel", name: "Dev", phone: "918881111111" },
      },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_bzdeparted");
    // Deliberate under-claim: identity attaches, the customer view never
    // claims the parcel is on the way.
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.status?.code).not.toBe("OUT_FOR_DELIVERY");
    // Status field is untouched by DRIVER_ALLOCATED (order stays PREPARING/READY).
    expect(doc.status?.code).not.toBe("IN_TRANSIT");
    expect(doc.delivery?.status).toBe("rider_assigned");
    expect(doc.riderName).toBe("Patel Dev");
    expect(doc.dispatchWebhookEvent).toBe("courier_departed");
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("courier_departed WITHOUT a courier leaves the customer view 'pending', never a fabricated rider", async () => {
    seedOrder("ord_bzdep2", { deliveryStatus: "dispatched", dispatchProvider: "borzo", dispatchOrderId: "891" });
    savedDocs["dispatch_order_map/891"] = { orderId: "ord_bzdep2", provider: "borzo" };
    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: { order_id: 891, status: "courier_departed", client_order_id: "ord_bzdep2" },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_bzdep2");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.delivery?.status).toBe("pending");
    expect(doc.riderName).toBeUndefined();
  });

  it("marks known-but-inert Borzo lifecycle noise processed without parking", async () => {
    seedOrder("ord_ign", { deliveryStatus: "in_transit", dispatchProvider: "borzo", dispatchOrderId: "111" });
    savedDocs["dispatch_order_map/111"] = { orderId: "ord_ign", provider: "borzo" };

    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "order_changed",
      order: { order_id: 111, status: "new", client_order_id: "ord_ign" },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_ign").deliveryStatus).toBe("in_transit"); // untouched
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0); // no park, no alert
    const dedupKeys = keysWithPrefix("dispatch_webhook_events/");
    expect(dedupKeys).toHaveLength(1);
    expect(savedDocs[dedupKeys[0]].status).toBe("processed"); // retries stop
  });

  it("ignores a late non-terminal callback after delivery (no rewind)", async () => {
    seedOrder("ord_late", {
      deliveryStatus: "delivered",
      dispatchProvider: "borzo",
      dispatchOrderId: "777",
      status: { code: "DELIVERED", terminal: true },
    });
    savedDocs["dispatch_order_map/777"] = { orderId: "ord_late", provider: "borzo" };

    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: { order_id: 777, status: "courier_arrived", client_order_id: "ord_late" },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_late");
    expect(doc.deliveryStatus).toBe("delivered"); // never rewound
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("applies a real Shadowfax ALLOTTED + DELIVERED callback chain", async () => {
    config.shadowfax.webhookSecret = TEST_SFX_WEBHOOK_SECRET;
    seedOrder("ord_sfx", {
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "SFX-901",
    });
    savedDocs["dispatch_order_map/SFX-901"] = { orderId: "ord_sfx", provider: "shadowfax" };

    const allotPayload = {
      order_status: "ALLOTTED",
      sfx_order_id: "SFX-901",
      client_order_id: "ord_sfx",
      rider_name: "Ravi Kumar",
      rider_contact: "9876543210",
      allot_time: new Date().toISOString(),
      track_url: "https://in.shadowfax.in/track/SFX-901",
    };
    await handleDispatchWebhook(
      "shadowfax",
      JSON.stringify(allotPayload),
      TEST_SFX_WEBHOOK_SECRET, // static shared-secret header form
      allotPayload
    );
    const afterAllot = docOf("ord_sfx");
    expect(afterAllot.deliveryStatus).toBe("dispatched");
    expect(afterAllot.riderName).toBe("Ravi Kumar");
    expect(afterAllot.riderPhone).toBe("9876543210");
    expect(afterAllot.riderTrackingUrl).toBe("https://in.shadowfax.in/track/SFX-901");

    const deliverPayload = {
      order_status: "DELIVERED",
      sfx_order_id: "SFX-901",
      client_order_id: "ord_sfx",
      delivery_time: new Date().toISOString(),
    };
    await handleDispatchWebhook(
      "shadowfax",
      JSON.stringify(deliverPayload),
      TEST_SFX_WEBHOOK_SECRET,
      deliverPayload
    );
    const afterDeliver = docOf("ord_sfx");
    expect(afterDeliver.deliveryStatus).toBe("delivered");
    expect(afterDeliver.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });
});

describe("payable COD dispatch is refused at launch regardless of legacy readiness", () => {
  const cod = {
    orderType: "delivery",
    paymentChannel: "cash",
    payment: { method: "cod", status: "pending" },
    cashDuePaise: 12345,
  };

  it("refuses a payable cash delivery even when legacy flags make both couriers ready", async () => {
    config.porter.enabled = false;
    // Checkout snapshot allowed ONLY Shadowfax; the branch later enabled Borzo
    // too. At launch neither legacy flag may authorise a cash booking.
    seedOrder("ord_cod_newcheap", {
      ...cod,
      cashOnDelivery: {
        maxOrderValuePaise: 500000,
        courierCod: { enabled: true, providers: { shadowfax: true, borzo: false } },
      },
    });
    savedDocs["branches/branch_ahmedabad_1"].cashOnDelivery = {
      courierCod: { enabled: true, providers: { shadowfax: true, borzo: true } },
    };

    await expect(
      dispatchBook({ orderId: "ord_cod_newcheap", quotedFare: 1 })
    ).rejects.toMatchObject({ code: "COURIER_COD_DISABLED", statusCode: 409 });
    expect(fetchCalls).toHaveLength(0);
    expect(docOf("ord_cod_newcheap").dispatchStatus).toBeUndefined();
  });

  it("refuses when no courier is eligible under both checks", async () => {
    config.porter.enabled = false;
    seedOrder("ord_cod_noready", {
      ...cod,
      cashOnDelivery: {
        maxOrderValuePaise: 500000,
        courierCod: { enabled: true, providers: { shadowfax: true } },
      },
    });
    savedDocs["branches/branch_ahmedabad_1"].cashOnDelivery = {
      courierCod: { enabled: true, providers: { borzo: false, shadowfax: false } },
    };

    await expect(dispatchBook({ orderId: "ord_cod_noready" })).rejects.toMatchObject({
      code: "COURIER_COD_DISABLED",
      statusCode: 409,
    });
  });

  it("rejects a malformed snapshot with a typed denial before claiming a lease", async () => {
    config.porter.enabled = false;
    seedOrder("ord_cod_badsnapshot", {
      ...cod,
      cashOnDelivery: {
        maxOrderValuePaise: 500000,
        // A typo must be refused cleanly, not after a 10-minute claim.
        courierCod: { enabled: "yes", providers: { borzo: true } },
      },
    });
    savedDocs["branches/branch_ahmedabad_1"].cashOnDelivery = {
      courierCod: { enabled: true, providers: { borzo: true } },
    };

    await expect(dispatchBook({ orderId: "ord_cod_badsnapshot" })).rejects.toMatchObject({
      code: "COURIER_COD_DISABLED",
      statusCode: 409,
    });
    expect(fetchCalls).toHaveLength(0);
    expect(docOf("ord_cod_badsnapshot").dispatchStatus).toBeUndefined();
  });

  it("refuses a payable cash booking before fan-out, so no quote can be committed", async () => {
    config.porter.enabled = false;
    config.shadowfax.enabled = false;
    config.borzo.apiKey = "test_borzo_key";
    config.mock.borzoDispatch = false;
    seedOrder("ord_cod_revoked_midquote", {
      ...cod,
      cashOnDelivery: {
        maxOrderValuePaise: 500000,
        courierCod: { enabled: true, providers: { borzo: true } },
      },
    });
    savedDocs["branches/branch_ahmedabad_1"].cashOnDelivery = {
      courierCod: { enabled: true, providers: { borzo: true } },
    };
    let revoked = false;
    fetchHandler = (url) => {
      if (url.includes("/calculate-order")) {
        // Revocation happens DURING the quote fan-out, after the pre-claim read.
        if (!revoked) {
          revoked = true;
          savedDocs["branches/branch_ahmedabad_1"].cashOnDelivery.courierCod = {
            enabled: false,
            providers: { borzo: false, shadowfax: false },
          };
        }
        return okJson({ is_successful: true, order: { payment_amount: "60.00" } });
      }
      return okJson({ message: "not found" }, 404);
    };

    await expect(
      dispatchBook({ orderId: "ord_cod_revoked_midquote", quotedFare: 1 })
    ).rejects.toMatchObject({ code: "COURIER_COD_DISABLED", statusCode: 409 });
    expect(fetchCalls).toHaveLength(0);
    // No claim was ever taken: historical bookings replay read-only, new cash
    // bookings never start a lease.
    expect(docOf("ord_cod_revoked_midquote").dispatchStatus).toBeUndefined();
  });
});
