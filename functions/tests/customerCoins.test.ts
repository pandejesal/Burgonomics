import { describe, it, expect, vi, beforeEach } from "vitest";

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
    // Serializes the transaction body against the same store (mirrors
    // Firestore's all-or-nothing from the test's point of view).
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

import { adjustCustomerCoins, restoreRedeemedCoins } from "../src/modules/customers/customerCoins";

const STAFF_A = { uid: "staff_a", role: "branch_staff", branchIds: ["branch_surat_01"] };
const STAFF_B = { uid: "staff_b", role: "branch_staff", branchIds: ["branch_ahmedabad_01"] };
const ADMIN = { uid: "admin_1", role: "brand_owner", isBrandAdmin: true };

describe("Staff Grill-Coins adjustment (server-side, audited)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    addedDocs.length = 0;
    savedDocs["customers/cust_1"] = {
      loyaltyPoints: 100,
      favoriteBranchId: "branch_surat_01",
    };
  });

  it("brand admin credits the balance and writes one actor-attributed ledger row", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 50, reason: "Order compensation" },
      ADMIN
    );
    expect(res.success).toBe(true);
    expect(res.balanceAfter).toBe(150);
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
    const ledger = addedDocs.filter((d) => d.col === "coin_transactions");
    expect(ledger).toHaveLength(1);
    expect(ledger[0].data).toMatchObject({
      customerId: "cust_1",
      delta: 50,
      balanceAfter: 150,
      type: "staff_adjustment",
      actorUid: "admin_1",
    });
  });

  it("denies a branch staff +5000 mint before any transaction write", async () => {
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: 5000, reason: "Order compensation" },
        STAFF_A
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_POSITIVE_DELTA_BRAND_ONLY" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("allows a negative branch-staff correction in scope", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: -20, reason: "Mistaken credit correction" },
      STAFF_A
    );
    expect(res.balanceAfter).toBe(80);
    const ledger = addedDocs.filter((d) => d.col === "coin_transactions");
    expect(ledger).toHaveLength(1);
    expect(ledger[0].data).toMatchObject({ delta: -20, actorUid: "staff_a" });
  });

  it("denies self-adjustment even for a brand admin", async () => {
    savedDocs["customers/admin_1"] = { loyaltyPoints: 100, favoriteBranchId: "branch_surat_01" };
    await expect(
      adjustCustomerCoins(
        { customerId: "admin_1", delta: 5000, reason: "Self service bonus" },
        ADMIN
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_SELF_ADJUSTMENT_DENIED" });
    expect(savedDocs["customers/admin_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("brand owner may apply a signed negative delta as well as a positive one", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: -30, reason: "Manual correction" },
      ADMIN
    );
    expect(res.balanceAfter).toBe(70);
    expect(addedDocs[0].data).toMatchObject({ delta: -30, actorUid: "admin_1" });
  });

  it("clamps debits at zero instead of going negative", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: -500, reason: "Manual balance correction" },
      STAFF_A
    );
    expect(res.balanceAfter).toBe(0);
    expect(res.applied).toBe(-100);
  });

  it("denies staff outside the customer's home branch", async () => {
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: -50, reason: "Order compensation correction" },
        STAFF_B
      )
    ).rejects.toThrow(/outside your assigned branches/);
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("lets brand admins adjust any customer", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 10, reason: "Customer delight" },
      ADMIN
    );
    expect(res.balanceAfter).toBe(110);
  });

  it("rejects anonymous callers and invalid payloads", async () => {
    await expect(
      adjustCustomerCoins({ customerId: "cust_1", delta: 10, reason: "Order compensation" }, undefined)
    ).rejects.toThrow(/authentication required/);
    await expect(
      adjustCustomerCoins({ customerId: "cust_1", delta: 0, reason: "Order compensation" }, STAFF_A)
    ).rejects.toThrow();
    await expect(
      adjustCustomerCoins({ customerId: "cust_1", delta: 10, reason: "x" }, STAFF_A)
    ).rejects.toThrow();
  });
});

describe("restoreRedeemedCoins (PAY-03)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    addedDocs.length = 0;
    savedDocs["customers/cust_1"] = { loyaltyPoints: 50 };
    savedDocs["orders/ord_restore_1"] = {
      payment: { razorpayOrderId: "rzp_restore_1" },
    };
    // Clamped debit: 200 requested, only 100 actually taken.
    savedDocs["coin_transactions/coin_redemption_rzp_restore_1"] = {
      customerId: "cust_1",
      delta: -100,
      balanceAfter: 0,
      type: "redemption",
      orderId: "ord_restore_1",
    };
  });

  it("restores exactly the debited amount, not the requested redemption", async () => {
    const res = await restoreRedeemedCoins({ orderId: "ord_restore_1" });
    expect(res).toMatchObject({ restored: 100, balanceAfter: 150, alreadyDone: false });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
    expect(savedDocs["coin_transactions/coin_redemption_restore_ord_restore_1"]).toMatchObject({
      customerId: "cust_1",
      delta: 100,
      type: "redemption_restore",
      orderId: "ord_restore_1",
    });
  });

  it("is idempotent: a replay restores nothing twice", async () => {
    await restoreRedeemedCoins({ orderId: "ord_restore_1" });
    const second = await restoreRedeemedCoins({ orderId: "ord_restore_1" });
    expect(second.alreadyDone).toBe(true);
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(150);
  });

  it("restores nothing when no debit record exists", async () => {
    delete savedDocs["coin_transactions/coin_redemption_rzp_restore_1"];
    const res = await restoreRedeemedCoins({ orderId: "ord_restore_1" });
    expect(res).toMatchObject({ restored: 0, alreadyDone: true });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(50);
    expect(savedDocs["coin_transactions/coin_redemption_restore_ord_restore_1"]).toBeUndefined();
  });
});
