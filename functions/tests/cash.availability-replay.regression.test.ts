import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression:
 *  - Sellability must refuse ANY sibling availability `false`
 *    (`isAvailable`/`available`/`priceAvailable`): a staff 86 recorded as
 *    `inStock:true, isAvailable:false` must not sell.
 *  - An attempt replay must re-read the order and refuse a missing or
 *    no-longer-PLACED (e.g. cancelled) order instead of answering a cached
 *    PLACED receipt.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    collection: (name: string) => ({ doc: (childId: string) => ref(`${collection}/${id}/${name}`, childId) }),
    get: async () => ({
      exists: docs.has(`${collection}/${id}`),
      id,
      data: () => copy(docs.get(`${collection}/${id}`)),
    }),
    set: async (data: any, options?: { merge?: boolean }) => apply(`${collection}/${id}`, data, options?.merge),
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) => {
          if (docs.has(reference.path)) throw new Error("already exists");
          pending.push(() => apply(reference.path, data, false));
        },
        update: (reference: any, data: any) =>
          pending.push(() => apply(reference.path, data, true)),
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
    default: { firestore: vi.fn(() => h.db), auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
    auth: vi.fn(() => ({})),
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

import { createCashOrder } from "../src/modules/orders/createCashOrder";

const CUSTOMER = "customer_a";
const ORDER = "ord_cash_avail_1";

function seed(productExtra: Record<string, any> = {}) {
  h.docs.set("branches/branch_a", {
    name: "Surat Adajan",
    packagingFee: 15,
    cashOnDelivery: { enabled: true, maxOrderValuePaise: 500000 },
  });
  h.docs.set("products/p1", {
    name: "Paneer Makhani Burger",
    branchId: "branch_a",
    price: 100,
    inStock: true,
    ...productExtra,
  });
  h.docs.set("stores/s1", { partnerBranchId: "branch_a" });
}

/**
 * Exclusive GST (owner decision 2026-12-16): ₹100 pre-GST food + ₹15 packaging
 * + 5% GST on each leg (₹5 + ₹0.75) = ₹120.75 (12075 paise), no discount.
 */
const baseInput = (extra: Record<string, any> = {}) => ({
  orderId: ORDER,
  storeId: "s1",
  orderType: "takeaway" as const,
  items: [{ productId: "p1", quantity: 1 }],
  expectedTotalPaise: 12075,
  ...extra,
});

beforeEach(() => {
  h.reset();
  seed();
});

describe("cash sellability refuses any sibling availability false", () => {
  it.each(["isAvailable", "available", "priceAvailable"])(
    "refuses inStock:true with %s:false and creates no order",
    async (field) => {
      seed({ [field]: false });
      await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
        statusCode: 409,
        code: "ITEM_UNAVAILABLE",
      });
      expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
    }
  );

  it("sells when sibling flags are explicitly true", async () => {
    seed({ isAvailable: true, available: true, priceAvailable: true });
    await expect(createCashOrder(CUSTOMER, baseInput())).resolves.toMatchObject({
      orderId: ORDER,
      replayed: false,
    });
  });
});

describe("cash replay re-reads the order and refuses non-PLACED/missing", () => {
  const ATTEMPT = { attemptId: "att_avail_1" };

  it("replays a cached attempt receipt while the order is still PLACED", async () => {
    const first = await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).resolves.toEqual({
      ...first,
      replayed: true,
    });
  });

  it("refuses an attempt replay after the order was cancelled", async () => {
    await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    h.docs.get(`orders/${ORDER}`).status = {
      code: "CANCELLED",
      label: "Cancelled",
      kind: "cancelled",
      terminal: true,
    };
    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
  });

  it("refuses an attempt replay after the order was deleted", async () => {
    await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    h.docs.delete(`orders/${ORDER}`);
    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
  });

  it("refuses an order-id replay after cancellation too", async () => {
    await createCashOrder(CUSTOMER, baseInput());
    h.docs.get(`orders/${ORDER}`).status = "CANCELLED";
    await expect(createCashOrder(CUSTOMER, baseInput())).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
  });
});
