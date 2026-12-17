import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: cash replay identity must bind SEMANTICS, not wire spelling.
 *  - Coupon codes are case-insensitive in pricing/reservation (stored
 *    upper-cased), so `save10` and `SAVE10` are the same order.
 *  - `tipAmount: 0` is refused exactly like a tip above 0 is refused, and a
 *    0 tip is persisted as plain "no tip", so omitting it on a retry must
 *    still replay instead of answering IDEMPOTENCY_CONFLICT.
 *  - An attempt replay must verify the RECEIPT it hands back names the
 *    requested order; a matching attempt.orderId must not vouch for a
 *    receipt belonging to a different order.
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
const ORDER = "ord_cash_replay_1";

function seed() {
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
  });
  h.docs.set("stores/s1", { partnerBranchId: "branch_a" });
  h.docs.set("coupons/SAVE10", {
    code: "SAVE10",
    active: true,
    discountType: "flat",
    value: 10,
    maxDiscount: null,
    minOrder: 0,
    validFromMs: null,
    validToMs: null,
    perCustomerLimit: null,
    totalCap: null,
    branchScope: "all",
    customerScope: null,
  });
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

describe("cash replay identity binds semantics, not wire spelling", () => {
  it("replays when a retry upper-cases the coupon code the first send spelled lower-case", async () => {
    // ₹10 flat coupon on ₹100 pre-GST food → ₹90 net food + ₹4.50 food GST
    // + ₹15 packaging + ₹0.75 packaging GST = ₹110.25 (11025 paise).
    const first = await createCashOrder(
      CUSTOMER,
      baseInput({ couponCode: "save10", expectedTotalPaise: 11025 })
    );
    expect(first).toMatchObject({ orderId: ORDER, cashDuePaise: 11025, replayed: false });

    const replay = await createCashOrder(
      CUSTOMER,
      baseInput({ couponCode: "SAVE10", expectedTotalPaise: 11025 })
    );
    expect(replay).toEqual({ ...first, replayed: true });
    expect([...h.docs.keys()].filter((path) => path.startsWith("orders/"))).toHaveLength(1);
  });

  it("replays when a retry omits the tipAmount: 0 the first send carried", async () => {
    const first = await createCashOrder(CUSTOMER, baseInput({ tipAmount: 0 }));
    const replay = await createCashOrder(CUSTOMER, baseInput());
    expect(replay).toEqual({ ...first, replayed: true });
  });

  it("refuses an attempt replay whose stored receipt names a different order", async () => {
    await createCashOrder(CUSTOMER, baseInput({ attemptId: "att_replay_1" }));
    const attemptPath = [...h.docs.keys()].find((path) => path.startsWith("cash_checkout_attempts/"));
    expect(attemptPath).toBeTruthy();
    const attempt = h.docs.get(attemptPath!);
    // attempt.orderId still names ORDER; only the receipt points elsewhere.
    expect(attempt.orderId).toBe(ORDER);
    h.docs.set(attemptPath!, {
      ...attempt,
      receipt: { ...attempt.receipt, orderId: "ord_cash_other" },
    });

    await expect(
      createCashOrder(CUSTOMER, baseInput({ attemptId: "att_replay_1" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect(h.docs.has("orders/ord_cash_other")).toBe(false);
  });
});
