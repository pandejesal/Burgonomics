import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * Borzo credential/base fail-closed + quote-fare blank-string + tracking-URL
 * hardening (regression suite, new file).
 *
 * Defects pinned here (borzo.adapter.ts / shared.ts):
 *  1. A whitespace/empty BORZO_API_KEY passed isEligible truthiness and was
 *     sent verbatim; the resulting 401 classified transient, so the router
 *     walked to another courier for a LOCAL config fault. Now: trimmed
 *     eligibility + a plain 503 DISPATCH_PROVIDER_UNCONFIGURED before any
 *     fetch (Shadowfax parity), zero wire calls.
 *  2. A garbage/http BORZO_BASE_URL reached fetch verbatim (token in
 *     cleartext over http; unparseable base parked a BOOK as
 *     PROVIDER_BOOK_AMBIGUOUS). Now refused pre-wire with
 *     DISPATCH_PROVIDER_MISCONFIGURED, and the error never echoes userinfo.
 *  3. `pickFiniteNumber("")` returned 0 (Number("")===0), so a blank
 *     payment_amount presented a ₹0 Borzo fare instead of falling through.
 *  4. A whitespace/javascript:/http: tracking_url from create-order was
 *     bound verbatim into the customer-visible order. Only trimmed absolute
 *     https URLs now bind; anything else drops to "".
 * Cancel/tracking-poll for Borzo remain manual (no documented cancel API in
 * references/delivery_routing.md) — deliberately unchanged here.
 */

const { mockDb } = vi.hoisted(() => {
  const docData = {
    branchName: "Burgonomics CG Road",
    customerPhone: "+91 99999 88888",
    status: "ready",
  };
  const readDoc: any = (colName: string, docId: string) => ({
    id: docId,
    exists: true,
    data: () => docData,
    ref: { get: vi.fn(async () => readDoc(colName, docId)), set: vi.fn(async () => ({})) },
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async () => ({})),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({ get: (ref: any) => ref.get(), set: (ref: any, d: any) => ref.set(d) })
    ),
  };
  return { mockDb };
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

import { borzoAdapter } from "../src/modules/dispatch/providers/borzo.adapter";
import { isProviderDispatchError } from "../src/modules/dispatch/types";
import { pickFiniteNumber } from "../src/modules/dispatch/providers/shared";
import { config } from "../src/config/env";

const PICKUP = { lat: 23.0131, lng: 72.5085 };
const DROP = { lat: 23.0338, lng: 72.5262 };

function borzoCtx(orderId: string) {
  return {
    pickup: PICKUP,
    drop: DROP,
    customerName: "Aarav Shah",
    customerPhone: "+91 99999 88888",
    orderId,
    order: {
      branchName: "Burgonomics CG Road",
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
      deliveryAddress: { full: "102, Shivalik Highstreet", city: "Ahmedabad", lat: DROP.lat, lng: DROP.lng },
    },
  };
}

const QUOTE = {
  provider: "borzo" as const,
  outcome: "ok" as const,
  fare: 60,
  distanceKm: 5,
  pickupEtaMinutes: 8,
  quoteId: "QTE-BORZO-failclosed-test",
  expiresAt: Date.now() + 60_000,
  source: "borzo_mock_rate_card",
};

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

async function capture(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected rejection, but it resolved");
}

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: ((url: string, init: any) => Response) | null = null;
let saved: any = {};

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    if (fetchHandler) return fetchHandler(u, init);
    return okJson({ message: "no handler" }, 404);
  }) as any;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  saved = { borzo: { ...config.borzo }, mock: { ...config.mock } };
  config.borzo.enabled = true;
  config.borzo.apiKey = "test_borzo_key";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.mock.borzoDispatch = false;
  fetchCalls = [];
  fetchHandler = null;
});
afterEach(() => {
  config.borzo = { ...saved.borzo };
  config.mock = { ...saved.mock };
});

describe("borzo credential fail-closed (no wire call, no walk)", () => {
  it("whitespace-only key: ineligible, and quote/book refuse pre-wire with plain 503", async () => {
    config.borzo.apiKey = "   ";
    expect(borzoAdapter.isEligible()).toBe(false);

    const qErr: any = await capture(borzoAdapter.quote(borzoCtx("ord_ws_quote")));
    expect(qErr.code).toBe("DISPATCH_PROVIDER_UNCONFIGURED");
    expect(qErr.statusCode).toBe(503);
    expect(isProviderDispatchError(qErr)).toBe(false);

    const bErr: any = await capture(borzoAdapter.book({ ...borzoCtx("ord_ws_book"), quote: QUOTE }));
    expect(bErr.code).toBe("DISPATCH_PROVIDER_UNCONFIGURED");
    expect(bErr.code).not.toBe("PROVIDER_BOOK_AMBIGUOUS");
    expect(fetchCalls).toHaveLength(0);
  });

  it("empty key at book time is DISPATCH_PROVIDER_UNCONFIGURED, never ambiguity/walk", async () => {
    config.borzo.apiKey = "";
    const err: any = await capture(borzoAdapter.book({ ...borzoCtx("ord_empty_book"), quote: QUOTE }));
    expect(err.code).toBe("DISPATCH_PROVIDER_UNCONFIGURED");
    expect(isProviderDispatchError(err)).toBe(false);
    expect(fetchCalls).toHaveLength(0);
  });

  it("a pasted key with surrounding whitespace is sent trimmed (positive control)", async () => {
    config.borzo.apiKey = "  test_borzo_key  ";
    fetchHandler = () => okJson({ is_successful: true, order: { payment_amount: "60.00" } });
    const quote = await borzoAdapter.quote(borzoCtx("ord_trim_key"));
    expect(quote.fare).toBe(60);
    expect(fetchCalls[0].init.headers["X-DV-Auth-Token"]).toBe("test_borzo_key");
    expect(fetchCalls[0].url).toContain("robotapitest-in.borzodelivery.com/api/business/1.8/calculate-order");
  });
});

describe("borzo base fail-closed", () => {
  it("http:// base is refused pre-wire (token never sent in cleartext)", async () => {
    config.borzo.baseUrl = "http://robot-in.borzodelivery.com";
    const err: any = await capture(borzoAdapter.quote(borzoCtx("ord_http_base")));
    expect(err.code).toBe("DISPATCH_PROVIDER_MISCONFIGURED");
    expect(isProviderDispatchError(err)).toBe(false);
    expect(fetchCalls).toHaveLength(0);
  });

  it("garbage base at book time is MISCONFIGURED, not PROVIDER_BOOK_AMBIGUOUS", async () => {
    config.borzo.baseUrl = "not a url at all";
    const err: any = await capture(borzoAdapter.book({ ...borzoCtx("ord_bad_base"), quote: QUOTE }));
    expect(err.code).toBe("DISPATCH_PROVIDER_MISCONFIGURED");
    expect(err.code).not.toBe("PROVIDER_BOOK_AMBIGUOUS");
    expect(fetchCalls).toHaveLength(0);
  });

  it("userinfo-bearing base is refused and the secret never reaches the error", async () => {
    config.borzo.baseUrl = "https://sekret123@robot-in.borzodelivery.com";
    const err: any = await capture(borzoAdapter.quote(borzoCtx("ord_userinfo")));
    expect(err.code).toBe("DISPATCH_PROVIDER_MISCONFIGURED");
    expect(String(err.message)).not.toContain("sekret123");
    expect(fetchCalls).toHaveLength(0);
  });

  it("versioned base with trailing slash still works (positive control)", async () => {
    config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com/api/business/1.8/";
    fetchHandler = () => okJson({ is_successful: true, order: { payment_amount: "60.00" } });
    const quote = await borzoAdapter.quote(borzoCtx("ord_versioned"));
    expect(quote.fare).toBe(60);
    expect(fetchCalls[0].url).toBe(
      "https://robotapitest-in.borzodelivery.com/api/business/1.8/calculate-order"
    );
  });
});

describe("quote fare blank-string contract", () => {
  it("pickFiniteNumber skips blank strings instead of returning 0", () => {
    expect(pickFiniteNumber("", "  ", "55.00")).toBe(55);
    expect(pickFiniteNumber("")).toBeNull();
    expect(pickFiniteNumber(undefined, null)).toBeNull();
  });

  it("blank payment_amount falls through to the next documented fallback", async () => {
    fetchHandler = () =>
      okJson({ is_successful: true, order: { payment_amount: "" }, price: "55.00" });
    const quote = await borzoAdapter.quote(borzoCtx("ord_blank_fare"));
    expect(quote.fare).toBe(55);
  });

  it("blank fare with no fallback is unparseable, never a ₹0 quote", async () => {
    fetchHandler = () => okJson({ is_successful: true, order: { payment_amount: "  " } });
    const err: any = await capture(borzoAdapter.quote(borzoCtx("ord_zero_fare")));
    expect(isProviderDispatchError(err)).toBe(true);
    expect(err.kind).toBe("transient");
  });
});

describe("tracking URL binding", () => {
  const bookOk = (tracking: unknown) => () => {
    fetchHandler = () =>
      okJson({
        is_successful: true,
        order: {
          order_id: "BZ-TRACK-1",
          points: [{ tracking_url: "https://track.borzodelivery.com/t/pickup" }, { tracking_url: tracking }],
        },
        tracking_url: "https://track.borzodelivery.com/t/top",
      });
  };

  it("trims a valid https tracking URL (drop point wins)", async () => {
    bookOk("  https://track.borzodelivery.com/t/drop  ")();
    const booked: any = await borzoAdapter.book({ ...borzoCtx("ord_track_ok"), quote: QUOTE });
    expect(booked.trackingUrl).toBe("https://track.borzodelivery.com/t/drop");
  });

  it("drops a javascript: tracking URL to empty instead of binding it", async () => {
    // Drop point carries the bad URL; pickup point would be next — but the
    // adapter must not persist the script scheme. Top-level https fallback
    // is the documented-shape loser, so expect "" when points are unusable
    // and only the script URL exists; emulate that with empty pickup.
    fetchHandler = () =>
      okJson({
        is_successful: true,
        order: { order_id: "BZ-TRACK-2", points: [{ tracking_url: "javascript:alert(1)" }] },
        tracking_url: "http://insecure.example/t",
      });
    const booked: any = await borzoAdapter.book({ ...borzoCtx("ord_track_bad"), quote: QUOTE });
    expect(booked.trackingUrl).toBe("");
  });
});
