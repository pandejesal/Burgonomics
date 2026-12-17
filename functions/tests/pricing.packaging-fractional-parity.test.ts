import { describe, expect, it, vi } from "vitest";

const { mockDb } = vi.hoisted(() => {
  const fees: Record<string, number> = { fractional: 1.005, integer: 15 };
  const ref = (collection: string, id: string) => ({
    id,
    get: async () => ({
      id,
      exists: true,
      data: () => collection === "products"
        ? { price: 100, inStock: true }
        : { packagingFee: fees[id] },
    }),
  });
  return { mockDb: {
    collection: (collection: string) => ({ doc: (id: string) => ref(collection, id) }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r) => r.get())),
  } };
});

vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => mockDb);
  firestore.FieldValue = { serverTimestamp: () => "timestamp" };
  const initializeApp = vi.fn();
  const apps = [{ name: "mock" }];
  const auth = vi.fn(() => ({}));
  const messaging = vi.fn(() => ({}));
  return { default: { firestore, apps, initializeApp, auth, messaging }, firestore, apps, initializeApp, auth, messaging };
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

import { calculateOrderPricing, computeSnapshotPricing } from "../src/modules/payments/pricing.engine";
import { brandCommissionForPreGstNetFood } from "../src/modules/payments/brandCommission";
import { clearBranchPricingCache } from "../src/modules/payments/branchPricing";

describe("checkout and snapshot packaging parity", () => {
  // Exclusive GST: food 100 -> +5.00; packaging fee -> +5% of its paise value.
  // Fractional fee 1.005 -> 100 paise (Math.round(1.005*100) = 100 in float),
  // packaging GST 5 paise: grand = 10000+500+100+5 = 10605.
  // Integer fee 15 -> 1500 + 75 GST: grand = 10000+500+1500+75 = 12075.
  it.each([
    { branchId: "fractional", fee: 1.005, total: 106.05, paise: 10605 },
    { branchId: "integer", fee: 15, total: 120.75, paise: 12075 },
  ])("preserves totals for $branchId packaging", async ({ branchId, fee, total, paise }) => {
    clearBranchPricingCache();
    const items = [{ id: "line", productId: "burger", name: "Burger", price: 100, quantity: 1 }];
    const checkout = await calculateOrderPricing({ items, branchId, orderType: "takeaway" });
    const snapshot = computeSnapshotPricing({
      items,
      branchId,
      orderType: "takeaway",
      products: new Map([["burger", { price: 100, inStock: true }]]),
      branchConfig: { packagingFee: fee, branchPackagingFee: fee, packaging: null, monthlyFeePaise: 250000 },
    });
    expect(snapshot.grandTotal).toBe(total);
    expect(checkout.grandTotal).toBe(snapshot.grandTotal);
    expect(checkout.split).toEqual(snapshot.split);
    const commission = brandCommissionForPreGstNetFood(10_000);
    expect(checkout.split).toEqual({
      courierFeePaise: 0,
      courierCostPaise: 0,
      deliverySubsidyPaise: 0,
      brandCommissionPaise: commission.commissionPaise,
      brandCommissionGstPaise: commission.gstPaise,
      branchTransferPaise: paise - commission.totalPaise,
      totalAmountPaise: paise,
    });
    for (const value of Object.values(checkout.split)) expect(Number.isInteger(value)).toBe(true);
  });
});
