import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POS tombstones (`delistedFromPos`, `ghostRetired`, `deleted`) must refuse
 * checkout even while `menuSyncWebhook` leaves a stale `inStock: true` on the
 * product document. Canonical rule: `soldOutTimer.scheduler.isPosDelisted`.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string): any => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      collection: (name: string) => ({ doc: (childId: string) => ref(`${path}/${name}`, childId) }),
      get: async () => ({
        exists: docs.has(path),
        id,
        data: () => copy(docs.get(path)),
      }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) throw new Error("already exists");
        apply(path, data, false);
      },
    };
  };
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r) => r.get())),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      let wrote = false;
      const result = await callback({
        get: async (reference: any) => {
          if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
          return reference.get();
        },
        set: (reference: any, data: any, options?: { merge?: boolean }) => {
          wrote = true;
          pending.push(() => apply(reference.path, data, options?.merge));
        },
        create: (reference: any, data: any) => {
          wrote = true;
          pending.push(() => {
            if (docs.has(reference.path)) throw new Error("already exists");
            apply(reference.path, data, false);
          });
        },
        update: (reference: any, data: any) => {
          wrote = true;
          pending.push(() => apply(reference.path, data, true));
        },
      });
      for (const write of pending) write();
      return result;
    },
  };
  return { docs, db, reset: () => docs.clear() };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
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
  calculateOrderPricing,
  computeSnapshotPricing,
} from "../src/modules/payments/pricing.engine";
import { createOnlineDraft } from "../src/modules/orders/createOnlineDraft";
import { createCashOrder } from "../src/modules/orders/createCashOrder";
import { walkInLineFor } from "../src/modules/orders/walkInBill";

const TOMBSTONES = ["delistedFromPos", "ghostRetired", "deleted"] as const;
const branchConfig = {
  packagingFee: 15,
  branchPackagingFee: 15,
  packaging: null,
  monthlyFeePaise: 250_000,
} as any;

function seed(productExtra: Record<string, any> = {}) {
  h.docs.set("branches/branch_a", {
    name: "Surat",
    packagingFee: 15,
    cashOnDelivery: { enabled: true, maxOrderValuePaise: 500000 },
  });
  h.docs.set("stores/s1", {
    id: "s1",
    name: "Demo",
    partnerBranchId: "branch_a",
    isOpen: true,
    pickupEtaMinutes: 17,
    etaMinutes: 45,
  });
  h.docs.set("products/p1", {
    name: "Burger",
    branchId: "branch_a",
    price: 100,
    inStock: true,
    ...productExtra,
  });
}

const onlineRequest = () => ({
  orderId: "ord_tomb_online",
  attemptId: "attempt_tomb_online",
  storeId: "s1",
  orderType: "takeaway" as const,
  items: [{ productId: "p1", quantity: 1 }],
});

const cashRequest = () => ({
  orderId: "ord_tomb_cash",
  attemptId: "attempt_tomb_cash",
  storeId: "s1",
  orderType: "takeaway" as const,
  items: [{ productId: "p1", quantity: 1 }],
  expectedTotalPaise: 12075,
});

beforeEach(() => {
  h.reset();
  seed();
});

describe("POS tombstones refuse checkout despite stale inStock:true", () => {
  it.each(TOMBSTONES)("computeSnapshotPricing refuses %s:true with 409 ITEM_UNAVAILABLE", (flag) => {
    expect(() =>
      computeSnapshotPricing({
        items: [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }],
        orderType: "takeaway",
        branchId: "branch_a",
        products: new Map([
          ["p1", { price: 100, inStock: true, [flag]: true }],
        ]),
        branchConfig,
      })
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "ITEM_UNAVAILABLE" }));
  });

  it.each(TOMBSTONES)("calculateOrderPricing (live catalog read) refuses %s:true with 409 ITEM_UNAVAILABLE", async (flag) => {
    seed({ [flag]: true });
    await expect(
      calculateOrderPricing({
        items: [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }],
        orderType: "takeaway",
        branchId: "branch_a",
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "ITEM_UNAVAILABLE" });
  });

  it.each(TOMBSTONES)("createOnlineDraft refuses %s:true with 409 ITEM_UNAVAILABLE and writes no order", async (flag) => {
    seed({ [flag]: true });
    await expect(createOnlineDraft("cust_tomb", onlineRequest())).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
    expect(h.docs.has("orders/ord_tomb_online")).toBe(false);
  });

  it.each(TOMBSTONES)("createCashOrder refuses %s:true with 409 ITEM_UNAVAILABLE and writes no order", async (flag) => {
    seed({ [flag]: true });
    await expect(createCashOrder("cust_tomb", cashRequest())).rejects.toMatchObject({
      statusCode: 409,
      code: "ITEM_UNAVAILABLE",
    });
    expect(h.docs.has("orders/ord_tomb_cash")).toBe(false);
  });

  it.each(TOMBSTONES)("walkInLineFor refuses %s:true with ITEM_UNAVAILABLE (existing WalkInError status 503)", (flag) => {
    expect(() =>
      walkInLineFor({ name: "Burger", branchId: "branch_a", price: 100, inStock: true, [flag]: true }, true, "branch_a", "p1", 1)
    ).toThrowError(expect.objectContaining({ statusCode: 503, code: "ITEM_UNAVAILABLE" }));
  });

  it("does not treat non-true tombstone values as tombstones", () => {
    const clean = {
      name: "Burger",
      branchId: "branch_a",
      price: 100,
      inStock: true,
      delistedFromPos: false,
      ghostRetired: false,
      deleted: false,
    };
    expect(walkInLineFor(clean, true, "branch_a", "p1", 1).snapshot.price).toBe(100);
    expect(
      computeSnapshotPricing({
        items: [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }],
        orderType: "takeaway",
        branchId: "branch_a",
        products: new Map([["p1", clean]]),
        branchConfig,
      }).foodSubtotal
    ).toBe(100);
  });
});
