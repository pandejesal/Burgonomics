import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression rig for two ledger-identity defects in customerCoins:
//  1. A redemption-debit replay addressed to a different customer/order
//     inherited the first row's debit receipt (funded on paper, never taken).
//  2. Restore was keyed by orderId only: a second order pointing at the same
//     debit restored it AGAIN (mint), and an order re-pointed at a new debit
//     was silently absorbed by its old restore row.

const { mockDb, savedDocs, addedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const addedDocs: Array<{ col: string; data: any }> = [];
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] =
        options?.merge && savedDocs[docPath]
          ? { ...savedDocs[docPath], ...data }
          : data;
      if (colName === "coin_transactions") {
        addedDocs.push({ col: colName, data: savedDocs[docPath] });
      }
    }),
  });
  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${colName}_${Math.random().toString(36).slice(2, 8)}`),
      add: vi.fn(async (data: any) => {
        addedDocs.push({ col: colName, data });
        return { id: `auto_${addedDocs.length}` };
      }),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, options?: any) => ref.set(data, options),
        update: (ref: any, data: any) => ref.set(data, { merge: true }),
        delete: (ref: any) => {
          delete savedDocs[ref.path];
        },
      };
      return fn(tx);
    }),
  };
  return { mockDb, savedDocs, addedDocs };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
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
  debitRedeemedCoins,
  restoreRedeemedCoins,
} from "../src/modules/customers/customerCoins";

function reset(): void {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  addedDocs.length = 0;
  savedDocs["customers/cust_1"] = { loyaltyPoints: 500 };
  savedDocs["customers/cust_2"] = { loyaltyPoints: 500 };
}

describe("debitRedeemedCoins replay identity", () => {
  beforeEach(reset);

  it("a replay for a different customer never inherits the first debit", async () => {
    const first = await debitRedeemedCoins({
      customerId: "cust_1",
      coins: 200,
      orderId: "ord_1",
      razorpayOrderId: "rzp_shared_1",
    });
    expect(first).toMatchObject({ debited: 200, balanceAfter: 300, alreadyDone: false });

    const replay = await debitRedeemedCoins({
      customerId: "cust_2",
      coins: 200,
      orderId: "ord_1",
      razorpayOrderId: "rzp_shared_1",
    });
    // Refused as a no-op: cust_2 was not debited and gets no funded receipt.
    expect(replay).toMatchObject({ debited: 0, alreadyDone: true });
    expect(savedDocs["customers/cust_2"].loyaltyPoints).toBe(500);
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(300);
  });

  it("a replay for a different order never inherits the first debit", async () => {
    await debitRedeemedCoins({
      customerId: "cust_1",
      coins: 200,
      orderId: "ord_1",
      razorpayOrderId: "rzp_shared_2",
    });
    const replay = await debitRedeemedCoins({
      customerId: "cust_1",
      coins: 200,
      orderId: "ord_other",
      razorpayOrderId: "rzp_shared_2",
    });
    expect(replay).toMatchObject({ debited: 0, alreadyDone: true });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(300);
  });

  it("a true replay (same customer and order) still converges on one debit", async () => {
    const first = await debitRedeemedCoins({
      customerId: "cust_1",
      coins: 200,
      orderId: "ord_1",
      razorpayOrderId: "rzp_ok_1",
    });
    const replay = await debitRedeemedCoins({
      customerId: "cust_1",
      coins: 200,
      orderId: "ord_1",
      razorpayOrderId: "rzp_ok_1",
    });
    expect(replay).toMatchObject({ debited: 200, balanceAfter: first.balanceAfter, alreadyDone: true });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(300);
  });
});

describe("restoreRedeemedCoins debit identity", () => {
  beforeEach(() => {
    reset();
    savedDocs["customers/cust_1"] = { loyaltyPoints: 50 };
    savedDocs["orders/ord_a"] = { payment: { razorpayOrderId: "rzp_a" } };
    savedDocs["orders/ord_b"] = { payment: { razorpayOrderId: "rzp_a" } };
    savedDocs["coin_transactions/coin_redemption_rzp_a"] = {
      customerId: "cust_1",
      delta: -100,
      balanceAfter: 0,
      type: "redemption",
      orderId: "ord_a",
    };
  });

  it("restores a given debit once even when a second order points at it", async () => {
    const first = await restoreRedeemedCoins({ orderId: "ord_a" });
    expect(first).toMatchObject({ restored: 100, balanceAfter: 150, alreadyDone: false });

    const second = await restoreRedeemedCoins({ orderId: "ord_b" });
    // The debit names a DIFFERENT order: refuse/absorb nothing (no second mint
    // and no marker that would block the real order's restore).
    expect(second).toMatchObject({ restored: 0, balanceAfter: 0, alreadyDone: true });
    // No double mint: the balance moved exactly once.
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
  });

  it("conflicts instead of absorbing a second debit under the same order", async () => {
    await restoreRedeemedCoins({ orderId: "ord_a" });
    // The order is re-pointed at a NEW razorpay debit (re-attempted payment):
    // the old restore row must not quietly swallow this restore.
    savedDocs["orders/ord_a"] = { payment: { razorpayOrderId: "rzp_b" } };
    savedDocs["coin_transactions/coin_redemption_rzp_b"] = {
      customerId: "cust_1",
      delta: -40,
      balanceAfter: 10,
      type: "redemption",
      orderId: "ord_a",
    };
    await expect(restoreRedeemedCoins({ orderId: "ord_a" })).rejects.toMatchObject({
      statusCode: 409,
      code: "COINS_RESTORE_IDEMPOTENCY_CONFLICT",
    });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
  });

  it("a true replay still returns the original restore", async () => {
    const first = await restoreRedeemedCoins({ orderId: "ord_a" });
    const replay = await restoreRedeemedCoins({ orderId: "ord_a" });
    expect(replay).toMatchObject({
      restored: first.restored,
      balanceAfter: first.balanceAfter,
      alreadyDone: true,
    });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
  });
});
