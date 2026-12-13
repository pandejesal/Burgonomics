import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression rig for the P2 restore-identity defect: restoreRedeemedCoins
// restored the debit named by razorpayOrderId without checking the debit's
// recorded orderId, so a duplicate order sharing that razorpayOrderId could
// claim (and, via the restore markers, block) another live order's coins.

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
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
        options?.merge && savedDocs[docPath] ? { ...savedDocs[docPath], ...data } : data;
    }),
  });
  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${colName}_${Math.random().toString(36).slice(2, 8)}`),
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
  return { mockDb, savedDocs };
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

import { restoreRedeemedCoins } from "../src/modules/customers/customerCoins";

function reset(): void {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  savedDocs["customers/cust_1"] = { loyaltyPoints: 50 };
  // Two Firestore orders share one razorpayOrderId; the debit belongs to ord_real.
  savedDocs["orders/ord_real"] = { payment: { razorpayOrderId: "rzp_shared" } };
  savedDocs["orders/ord_dup"] = { payment: { razorpayOrderId: "rzp_shared" } };
  savedDocs["coin_transactions/coin_redemption_rzp_shared"] = {
    customerId: "cust_1",
    delta: -100,
    balanceAfter: 0,
    type: "redemption",
    orderId: "ord_real",
  };
}

describe("restoreRedeemedCoins order identity", () => {
  beforeEach(reset);

  it("a duplicate order sharing the razorpayOrderId cannot claim the debit or block the real restore", async () => {
    const dup = await restoreRedeemedCoins({ orderId: "ord_dup" });
    expect(dup).toEqual({ restored: 0, balanceAfter: 0, alreadyDone: true });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(50);
    // Nothing claimed: no order-scoped restore row, no debit-scoped marker.
    expect(savedDocs["coin_transactions/coin_redemption_restore_ord_dup"]).toBeUndefined();
    expect(savedDocs["coin_transactions/coin_redemption_restore_for_rzp_shared"]).toBeUndefined();

    const real = await restoreRedeemedCoins({ orderId: "ord_real" });
    expect(real).toMatchObject({ restored: 100, balanceAfter: 150, alreadyDone: false });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
  });

  it("the duplicate still gets nothing after the real order has restored", async () => {
    await restoreRedeemedCoins({ orderId: "ord_real" });
    const dup = await restoreRedeemedCoins({ orderId: "ord_dup" });
    expect(dup).toEqual({ restored: 0, balanceAfter: 0, alreadyDone: true });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
    expect(savedDocs["coin_transactions/coin_redemption_restore_ord_dup"]).toBeUndefined();
  });

  it("mismatch is refused with an explicit razorpayOrderId too, and a true replay still converges", async () => {
    const dup = await restoreRedeemedCoins({
      orderId: "ord_dup",
      razorpayOrderId: "rzp_shared",
    });
    expect(dup).toEqual({ restored: 0, balanceAfter: 0, alreadyDone: true });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(50);

    const first = await restoreRedeemedCoins({ orderId: "ord_real" });
    const replay = await restoreRedeemedCoins({ orderId: "ord_real" });
    expect(replay).toMatchObject({
      restored: first.restored,
      balanceAfter: first.balanceAfter,
      alreadyDone: true,
    });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
  });
});
