import { describe, it, expect, vi } from "vitest";

/**
 * Outlet free-delivery threshold (P1): the threshold resolved by
 * POST /checkout/fees is stamped on the delivery quote and must drive the
 * pricing engine. The Rs.300 constant is only the legacy fallback for a quote
 * that genuinely carries no threshold.
 *
 * Pure seam only: no Firestore, no provider, no writes.
 */

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

import { computeSnapshotPricing } from "../src/modules/payments/pricing.engine";

const BRANCH_CONFIG = { packagingFee: 0, branchPackagingFee: 0, monthlyFeePaise: 0 } as const;
const COURIER_FEE = 40;

/** One product line worth exactly `basket` rupees, priced through the seam. */
function bill(basket: number, threshold?: number, courierFee = COURIER_FEE) {
  return computeSnapshotPricing({
    items: [
      { id: "l1", productId: "p1", name: "Burger", price: basket, quantity: 1 },
    ],
    products: new Map([["p1", { price: basket, inStock: true }]]),
    branchConfig: BRANCH_CONFIG as any,
    orderType: "delivery",
    serverDeliveryFee: courierFee,
    ...(threshold !== undefined ? { freeDeliveryThresholdPaise: threshold } : {}),
  });
}

describe("computeSnapshotPricing honours the outlet threshold", () => {
  it("branch at Rs.499: charges delivery for a Rs.350 basket", () => {
    const b = bill(350, 49_900);
    expect(b.freeDeliveryThresholdPaise).toBe(49_900);
    expect(b.freeDeliveryApplied).toBe(false);
    expect(b.deliveryFee).toBe(COURIER_FEE);
    expect(b.split.courierFeePaise).toBe(COURIER_FEE * 100);
    expect(b.split.deliverySubsidyPaise).toBe(0);
  });

  it("branch at Rs.499: waives delivery for a Rs.500 basket and records the brand subsidy", () => {
    const b = bill(500, 49_900);
    expect(b.freeDeliveryThresholdPaise).toBe(49_900);
    expect(b.freeDeliveryApplied).toBe(true);
    expect(b.deliveryFee).toBe(0);
    expect(b.split.courierFeePaise).toBe(0);
    expect(b.split.courierCostPaise).toBe(COURIER_FEE * 100);
    expect(b.split.deliverySubsidyPaise).toBe(COURIER_FEE * 100);
  });

  it("branch at Rs.200: charges delivery below it", () => {
    const b = bill(150, 20_000);
    expect(b.freeDeliveryThresholdPaise).toBe(20_000);
    expect(b.freeDeliveryApplied).toBe(false);
    expect(b.deliveryFee).toBe(COURIER_FEE);
  });

  it("branch at Rs.200: waives a Rs.250 basket too (threshold is a floor, not a band)", () => {
    // The defect charged Rs.250 at this branch because the engine used Rs.300.
    const b = bill(250, 20_000);
    expect(b.freeDeliveryThresholdPaise).toBe(20_000);
    expect(b.freeDeliveryApplied).toBe(true);
    expect(b.deliveryFee).toBe(0);
  });

  it("branch at Rs.200: waives delivery at exactly Rs.200 (threshold is inclusive)", () => {
    const b = bill(200, 20_000);
    expect(b.freeDeliveryThresholdPaise).toBe(20_000);
    expect(b.freeDeliveryApplied).toBe(true);
    expect(b.deliveryFee).toBe(0);
  });

  it("legacy quote with no threshold keeps the Rs.300 default", () => {
    const below = bill(250);
    expect(below.freeDeliveryThresholdPaise).toBe(30_000);
    expect(below.freeDeliveryApplied).toBe(false);
    expect(below.deliveryFee).toBe(COURIER_FEE);

    const atDefault = bill(300);
    expect(atDefault.freeDeliveryThresholdPaise).toBe(30_000);
    expect(atDefault.freeDeliveryApplied).toBe(true);
    expect(atDefault.deliveryFee).toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "a malformed stored threshold (%s) fails closed to Rs.300, never 'always free'",
    (bad) => {
      const b = bill(250, bad);
      expect(b.freeDeliveryThresholdPaise).toBe(30_000);
      expect(b.deliveryFee).toBe(COURIER_FEE);
    }
  );

  it("does not change exclusive-GST semantics when the waiver applies", () => {
    const free = bill(500, 49_900);
    // GST is added on the pre-GST food (500 x 5% = 25.00); packaging here is
    // Rs.0, so no packaging GST. Delivery waived, but GST is not.
    expect(free.foodGst).toBe(25);
    expect(free.packagingGst).toBe(0);
    expect(free.gst).toBe(25);
    expect(free.grandTotal).toBe(525);
  });
});
