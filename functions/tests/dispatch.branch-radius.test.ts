import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Branch-scoped delivery radius for quote, checkout fees and book.
 *
 * Canonical branch field: `deliveryRadiusKm` (written by partner `useBranches`
 * and branch settings); legacy brand-only `servicedRadiusKm` is the fallback,
 * and DEFAULT_SERVICED_RADIUS_KM (8.0 km) applies when neither is a finite
 * positive number.
 */

const { mockDb, savedDocs, branchReads } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const branchReads = { count: 0 };
  const defaultOrder = () => ({
    branchId: "branch_radius",
    branchName: "Burgonomics Test Branch",
    store: { name: "Burgonomics Test Branch", phone: "+91 98250 12345" },
    deliveryAddress: {
      full: "Test Drop Address",
      lat: 23.0675,
      lng: 72.5714,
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
        path: `${colName}/${docId}`,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => {
          if (colName === "branches") branchReads.count += 1;
          return readDoc(colName, docId);
        }),
      }),
      where: () => ({
        limit: () => ({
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
  return { mockDb, savedDocs, branchReads };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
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
  dispatchQuote,
  dispatchBook,
  dispatchDistanceKm,
  resolveBranchDeliveryRadiusKm,
  DEFAULT_SERVICED_RADIUS_KM,
} from "../src/modules/dispatch/dispatch.router";
import { resolveCheckoutFees } from "../src/modules/payments/checkoutFees";
import { clearBranchPricingCache } from "../src/modules/payments/branchPricing";
import { config } from "../src/config/env";

const PICKUP = { lat: 23.0225, lng: 72.5714 };
const BRANCH_ID = "branch_radius";

/** A drop coordinate ~km kilometres due north of PICKUP. */
function dropAtKm(km: number) {
  return { lat: PICKUP.lat + km / 110.94, lng: PICKUP.lng };
}

let savedConfig: any = {};

function seedBranch(radiusFields: Record<string, unknown> = {}) {
  savedDocs[`branches/${BRANCH_ID}`] = {
    name: "Burgonomics Test Branch",
    phone: "+91 98250 12345",
    coordinates: { ...PICKUP },
    packagingFee: 15,
    ...radiusFields,
  };
}

function seedOrder(orderId: string, kmFromBranch: number) {
  savedDocs[`orders/${orderId}`] = {
    branchId: BRANCH_ID,
    branchName: "Burgonomics Test Branch",
    store: { name: "Burgonomics Test Branch", phone: "+91 98250 12345" },
    deliveryAddress: { full: "Test Drop Address", ...dropAtKm(kmFromBranch) },
    customerPhone: "+91 99999 88888",
    customerName: "Aarav Shah",
    paymentChannel: "razorpay",
    status: "ready",
  };
}

beforeEach(() => {
  savedConfig = {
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
  config.porter.enabled = false;
  config.mock.borzoDispatch = true;
  config.mock.shadowfaxDispatch = true;
  config.mock.porterDispatch = false;
  clearBranchPricingCache();

  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  branchReads.count = 0;
});

afterEach(() => {
  config.borzo = { ...savedConfig.borzo };
  config.shadowfax = { ...savedConfig.shadowfax };
  config.porter = { ...savedConfig.porter };
  config.mock = { ...savedConfig.mock };
});

describe("resolveBranchDeliveryRadiusKm", () => {
  it("prefers finite positive deliveryRadiusKm, then servicedRadiusKm, then 8 km", () => {
    expect(resolveBranchDeliveryRadiusKm({ deliveryRadiusKm: 3, servicedRadiusKm: 10 })).toBe(3);
    expect(resolveBranchDeliveryRadiusKm({ servicedRadiusKm: 10 })).toBe(10);
    expect(resolveBranchDeliveryRadiusKm({ deliveryRadiusKm: 0, servicedRadiusKm: 6 })).toBe(6);
    expect(resolveBranchDeliveryRadiusKm({})).toBe(DEFAULT_SERVICED_RADIUS_KM);
    expect(resolveBranchDeliveryRadiusKm(null)).toBe(DEFAULT_SERVICED_RADIUS_KM);
  });

  it("ignores non-finite, zero, negative and non-number values (never unlimited)", () => {
    for (const bad of [NaN, Infinity, -Infinity, 0, -4, "5", null, undefined]) {
      expect(
        resolveBranchDeliveryRadiusKm({ deliveryRadiusKm: bad, servicedRadiusKm: bad })
      ).toBe(DEFAULT_SERVICED_RADIUS_KM);
    }
  });
});

describe("dispatchQuote honours branch delivery radius", () => {
  it("3 km branch rejects a drop 5 km away (allowed under the old 8 km gate) with existing not_serviced shape", async () => {
    seedBranch({ deliveryRadiusKm: 3 });
    const drop = dropAtKm(5);
    expect(dispatchDistanceKm(PICKUP, drop)).toBeGreaterThan(4.5);
    expect(dispatchDistanceKm(PICKUP, drop)).toBeLessThan(5.5);

    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: drop.lat,
      dropLng: drop.lng,
      branchId: BRANCH_ID,
    });

    expect(res.serviceable).toBe(false);
    expect(res.reason).toBe("not_serviced");
    expect(res.servicedRadiusKm).toBe(3);
    expect(res.message).toBeTruthy();
    expect(res.winner).toBeUndefined(); // rejected before fan-out
  });

  it("12 km branch allows a drop 9 km away (refused by the old 8 km gate)", async () => {
    seedBranch({ deliveryRadiusKm: 12 });
    const drop = dropAtKm(9);
    expect(dispatchDistanceKm(PICKUP, drop)).toBeGreaterThan(8.5);

    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: drop.lat,
      dropLng: drop.lng,
      branchId: BRANCH_ID,
    });

    expect(res.serviceable).toBe(true);
    expect(res.winner).toBe("borzo");
  });

  it("absent radius keeps the 8 km default; non-finite/negative radius falls back to 8 km, never unlimited", async () => {
    for (const fields of [{}, { deliveryRadiusKm: NaN }, { deliveryRadiusKm: -10 }, { deliveryRadiusKm: Infinity }]) {
      seedBranch(fields);
      const at9 = await dispatchQuote({
        pickupLat: PICKUP.lat,
        pickupLng: PICKUP.lng,
        dropLat: dropAtKm(9).lat,
        dropLng: dropAtKm(9).lng,
        branchId: BRANCH_ID,
      });
      expect(at9.serviceable).toBe(false);
      expect(at9.servicedRadiusKm).toBe(8.0);

      const at50 = await dispatchQuote({
        pickupLat: PICKUP.lat,
        pickupLng: PICKUP.lng,
        dropLat: dropAtKm(50).lat,
        dropLng: dropAtKm(50).lng,
        branchId: BRANCH_ID,
      });
      expect(at50.serviceable).toBe(false);
    }
  });

  it("falls back to servicedRadiusKm and resolves branch from orderId when branchId is omitted", async () => {
    seedBranch({ servicedRadiusKm: 4 });
    seedOrder("ord_radius_1", 5);

    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: dropAtKm(5).lat,
      dropLng: dropAtKm(5).lng,
      orderId: "ord_radius_1",
    });

    expect(res.serviceable).toBe(false);
    expect(res.servicedRadiusKm).toBe(4);
  });

  it("reuses server-passed branchData without reading branches again", async () => {
    const res = await dispatchQuote({
      pickupLat: PICKUP.lat,
      pickupLng: PICKUP.lng,
      dropLat: dropAtKm(5).lat,
      dropLng: dropAtKm(5).lng,
      branchId: BRANCH_ID,
      branchData: { deliveryRadiusKm: 3 },
    });

    expect(res.serviceable).toBe(false);
    expect(res.servicedRadiusKm).toBe(3);
    expect(branchReads.count).toBe(0);
  });
});

describe("checkoutFees and dispatchBook honour branch delivery radius", () => {
  it("checkoutFees uses the branch's 3 km radius on its already-fetched branch doc (0 extra branch reads)", async () => {
    seedBranch({ deliveryRadiusKm: 3 });
    savedDocs["stores/store_radius"] = { id: "store_radius", partnerBranchId: BRANCH_ID };

    const res = await resolveCheckoutFees({
      storeId: "store_radius",
      branchId: BRANCH_ID,
      orderType: "delivery",
      dropLat: dropAtKm(5).lat,
      dropLng: dropAtKm(5).lng,
      customerId: "uid_radius_1",
    });

    expect(res.serviceable).toBe(false);
    expect(res.reason).toBe("not_serviced");
    expect(Object.keys(savedDocs).filter((k) => k.startsWith("delivery_fee_quotes/"))).toHaveLength(0);
    // checkoutFees already read branches/branch_radius once; dispatchQuote added 0 more.
    expect(branchReads.count).toBe(1);
  });

  it("dispatchBook refuses booking a drop outside the branch's 3 km radius with 409 NOT_SERVICED", async () => {
    seedBranch({ deliveryRadiusKm: 3 });
    seedOrder("ord_book_radius_1", 5);

    await expect(
      dispatchBook({ orderId: "ord_book_radius_1", staffName: "Test Staff" })
    ).rejects.toMatchObject({ statusCode: 409, code: "NOT_SERVICED" });
  });
});
