import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * POST /checkout/fees (owner decision 2026-10-31, R5).
 *
 * Contract pinned here:
 *  - auth is required (the route's requireAuth; the service fails closed too),
 *  - the branch resolves exactly like createPaymentOrder (unlinked store 409),
 *  - PACKAGING comes from the shared server branch source (dine-in = 0),
 *  - non-delivery returns instantly and calls NO provider,
 *  - delivery uses SERVER-ONLY pickup coordinates (client pickup is ignored),
 *  - an out-of-zone address is a 200 serviceable:false, never an error,
 *  - zero eligible providers is a 503 and never a static fare,
 *  - the winner's fare is persisted as a single-use quote and returned.
 *
 * Mock-only, in-memory store: no network, no Firestore, no provider calls.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        const data = savedDocs[path];
        if (data !== undefined) return { exists: true, data: () => data };
        return { exists: false, data: () => undefined };
      },
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
      create: async (data: any) => {
        if (savedDocs[path] !== undefined) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = data;
      },
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: () => ({
        limit: () => ({
          get: async () => ({ empty: true, docs: [] }),
        }),
      }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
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

import { resolveCheckoutFees } from "../src/modules/payments/checkoutFees";
import { clearBranchPricingCache } from "../src/modules/payments/branchPricing";
import { config } from "../src/config/env";

const PICKUP = { lat: 23.0225, lng: 72.5714 }; // stores/demo + branches/demo
const DROP = { lat: 23.0338, lng: 72.5262 }; // ~4.8 km away, inside 8 km
const FAR_DROP = { lat: 23.9, lng: 73.9 }; // far outside the radius

let saved: any = {};

beforeEach(() => {
  saved = {
    borzo: { ...config.borzo },
    shadowfax: { ...config.shadowfax },
    porter: { ...config.porter },
    mock: { ...config.mock },
  };
  config.borzo.enabled = true;
  config.borzo.apiKey = "";
  config.borzo.customerId = "";
  config.shadowfax.enabled = true;
  config.shadowfax.apiKey = "";
  config.shadowfax.clientCode = "";
  config.shadowfax.contractVerified = false;
  config.porter.enabled = false; // deterministic two-provider field
  config.mock.borzoDispatch = true;
  config.mock.shadowfaxDispatch = true;
  config.mock.porterDispatch = false;

  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  savedDocs["branches/branch_demo"] = {
    name: "Burgonomics Demo",
    coordinates: PICKUP,
    packagingFee: 15,
  };
  savedDocs["stores/demo"] = {
    id: "demo",
    partnerBranchId: "branch_demo",
    lat: PICKUP.lat,
    lng: PICKUP.lng,
    radius: 7,
  };
  savedDocs["stores/unlinked"] = { id: "unlinked" };
  clearBranchPricingCache();
});

afterEach(() => {
  config.borzo = { ...saved.borzo };
  config.shadowfax = { ...saved.shadowfax };
  config.porter = { ...saved.porter };
  config.mock = { ...saved.mock };
});

function quoteDocs(): string[] {
  return Object.keys(savedDocs).filter((k) => k.startsWith("delivery_fee_quotes/"));
}

describe("POST /checkout/fees (R5)", () => {
  it("requires an authenticated caller", async () => {
    await expect(
      resolveCheckoutFees({
        storeId: "demo",
        orderType: "takeaway",
        customerId: undefined,
      })
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("returns packaging only for takeaway and never calls a provider", async () => {
    // Every provider is ineligible: a provider call could only fail here.
    config.mock.borzoDispatch = false;
    config.mock.shadowfaxDispatch = false;
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "takeaway",
      customerId: "uid_1",
    });
    expect(res).toEqual({
      serviceable: true,
      packagingFee: 15,
      deliveryFee: 0,
      // Fail-closed launch default: a branch that never configured COD does not
      // offer cash, so the checkout screen cannot advertise a lane the create
      // route would refuse.
      cashOnDelivery: {
        enabled: false,
        maxOrderValuePaise: 500000,
        reason: "Cash on delivery is not available at this outlet. Please pay online.",
      },
    });
    expect(quoteDocs()).toHaveLength(0);
  });

  it("offers takeaway cash for an explicitly enabled branch", async () => {
    savedDocs["branches/branch_demo"].cashOnDelivery = {
      enabled: true,
      maxOrderValuePaise: 500000,
    };
    clearBranchPricingCache();
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "takeaway",
      customerId: "uid_1",
    });
    expect(res.cashOnDelivery).toEqual({ enabled: true, maxOrderValuePaise: 500000 });
  });

  it("charges no packaging for dine-in", async () => {
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "dinein",
      customerId: "uid_1",
    });
    expect(res.packagingFee).toBe(0);
    expect(res.deliveryFee).toBe(0);
  });

  it("uses the branch packaging value from the shared server source", async () => {
    savedDocs["branches/branch_demo"].packagingFee = 22;
    clearBranchPricingCache();
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "takeaway",
      customerId: "uid_1",
    });
    expect(res.packagingFee).toBe(22);
  });

  it("refuses an unlinked store with 409 STORE_NOT_LINKED", async () => {
    await expect(
      resolveCheckoutFees({
        storeId: "unlinked",
        orderType: "takeaway",
        customerId: "uid_1",
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "STORE_NOT_LINKED" });
  });

  it("requires a drop pin for delivery (422, no provider call)", async () => {
    await expect(
      resolveCheckoutFees({
        storeId: "demo",
        orderType: "delivery",
        customerId: "uid_1",
      })
    ).rejects.toMatchObject({ statusCode: 422, code: "DISPATCH_GPS_MISSING" });
    expect(quoteDocs()).toHaveLength(0);
  });

  it("returns 200 serviceable:false outside the zone, with no fee", async () => {
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "delivery",
      dropLat: FAR_DROP.lat,
      dropLng: FAR_DROP.lng,
      customerId: "uid_1",
    });
    expect(res.serviceable).toBe(false);
    expect(res.reason).toBe("not_serviced");
    expect(res.message).toBeTruthy();
    expect(res.packagingFee).toBe(15);
    expect(res).not.toHaveProperty("deliveryFee");
    expect(res).not.toHaveProperty("deliveryQuoteId");
    expect(quoteDocs()).toHaveLength(0);
  });

  it("fails closed 503 NO_SERVICEABLE_PROVIDER and never invents a fare", async () => {
    config.mock.borzoDispatch = false;
    config.mock.shadowfaxDispatch = false;
    await expect(
      resolveCheckoutFees({
        storeId: "demo",
        orderType: "delivery",
        dropLat: DROP.lat,
        dropLng: DROP.lng,
        customerId: "uid_1",
      })
    ).rejects.toMatchObject({ statusCode: 503, code: "NO_SERVICEABLE_PROVIDER" });
    expect(quoteDocs()).toHaveLength(0);
  });

  it("prices delivery from the winner and persists a single-use quote", async () => {
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "delivery",
      dropLat: DROP.lat,
      dropLng: DROP.lng,
      customerId: "uid_1",
    });
    expect(res.serviceable).toBe(true);
    expect(res.packagingFee).toBe(15);
    expect(res.deliveryFee).toBeGreaterThan(0);
    expect(res.provider).toBe("borzo");
    expect(res.deliveryQuoteId).toMatch(/^dfq_/);
    expect(res.expiresAt).toBeGreaterThan(Date.now());

    const docs = quoteDocs();
    expect(docs).toHaveLength(1);
    const quote = savedDocs[docs[0]];
    expect(quote).toMatchObject({
      uid: "uid_1",
      branchId: "branch_demo",
      storeId: "demo",
      dropLat: DROP.lat,
      dropLng: DROP.lng,
      fee: res.deliveryFee,
      provider: "borzo",
      usedByOrderId: null,
      createdAt: "MOCK_TIMESTAMP",
    });
    expect(typeof quote.providerQuoteId).toBe("string");
    expect(quote.expiresAt).toBe(res.expiresAt);
    expect(quote.fee).toBe(Math.round(quote.fee * 100) / 100);
  });

  it("never waives the courier fee from a caller-supplied subtotal", async () => {
    // The waiver needs a SERVER subtotal, and this route has none: the only
    // number it could use is the caller's. Two fabricated values must produce
    // the same charge, and the response must carry no waiver decision at all.
    const belowThreshold = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "delivery",
      dropLat: DROP.lat,
      dropLng: DROP.lng,
      customerId: "uid_1",
      // @ts-expect-error — the field is deliberately not part of the contract.
      cartSubtotalPaise: 1,
    });
    const aboveThreshold = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "delivery",
      dropLat: DROP.lat,
      dropLng: DROP.lng,
      customerId: "uid_1",
      // @ts-expect-error — the field is deliberately not part of the contract.
      cartSubtotalPaise: 99_999_999,
    });

    expect(belowThreshold.serviceable).toBe(true);
    expect(belowThreshold.deliveryFee).toBeGreaterThan(0);
    expect(aboveThreshold.deliveryFee).toBe(belowThreshold.deliveryFee);
    // The persisted quote is the fare the customer is actually charged.
    const [firstDoc, secondDoc] = quoteDocs();
    expect(savedDocs[firstDoc].fee).toBe(belowThreshold.deliveryFee);
    expect(savedDocs[secondDoc].fee).toBe(aboveThreshold.deliveryFee);
    // No display-only waiver the priced order would contradict.
    expect(belowThreshold).not.toHaveProperty("freeDeliveryApplied");
    expect(aboveThreshold).not.toHaveProperty("freeDeliveryApplied");
    expect(belowThreshold).not.toHaveProperty("deliverySubsidyPaise");
    // The RULE is still published for display copy; only the decision is absent.
    expect(belowThreshold.freeDeliveryThresholdPaise).toBe(30_000);
  });

  it("takes the pickup pin only from server data — a client pickup is ignored", async () => {
    // (0,0) from the client would be a null-island refusal if it were used.
    const res = await resolveCheckoutFees({
      storeId: "demo",
      orderType: "delivery",
      dropLat: DROP.lat,
      dropLng: DROP.lng,
      customerId: "uid_1",
      // @ts-expect-error — the service/route accept no pickup fields at all.
      pickupLat: 0,
      pickupLng: 0,
    });
    expect(res.serviceable).toBe(true);
    expect(res.deliveryFee).toBeGreaterThan(0);
  });

  it("is wired to requireAuth, the App Check list, the schema and the normal limiter", () => {
    const source = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    // App Check protected list
    expect(source).toContain('"/checkout/fees"');
    // Route with auth + zod validation
    const route = source.slice(source.indexOf('app.post("/checkout/fees"'));
    expect(route).toContain("requireAuth");
    expect(route).toContain("validateBody(checkoutFeesSchema)");
    // Normal rate limit: the fee route must NOT be webhook-scoped. The webhook
    // path set is derived (isWebhookRateLimitedPath) rather than a frozen array,
    // so the anchor is that derived set's source: everything between the
    // endpoint list and the general limiter must never name this route.
    const exemptStart = source.indexOf("const WEBHOOK_ENDPOINT_PATHS");
    const exemptEnd = source.indexOf("const limiter = rateLimit");
    // Both anchors must EXIST, or the slice below silently becomes empty and
    // this assertion would pass for the wrong reason.
    expect(exemptStart).toBeGreaterThan(-1);
    expect(exemptEnd).toBeGreaterThan(exemptStart);
    const exempt = source.slice(exemptStart, exemptEnd);
    expect(exempt).toContain("/payments/webhook");
    expect(exempt).not.toContain("/checkout/fees");
  });
});
