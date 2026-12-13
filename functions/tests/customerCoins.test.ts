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

import {
  adjustCustomerCoins,
  coinAdjustmentLedgerId,
  restoreRedeemedCoins,
} from "../src/modules/customers/customerCoins";

const STAFF_A = { uid: "staff_a", role: "branch_staff", branchIds: ["branch_surat_01"] };
const STAFF_MULTI = {
  uid: "staff_multi",
  role: "branch_owner",
  branchIds: ["branch_surat_01", "branch_ahmedabad_01"],
};
const ADMIN = { uid: "admin_1", role: "brand_owner", isBrandAdmin: true };

function resetCustomer(): void {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  addedDocs.length = 0;
  savedDocs["customers/cust_1"] = {
    loyaltyPoints: 100,
    favoriteBranchId: "branch_surat_01",
  };
  savedDocs["customers/cust_2"] = {
    loyaltyPoints: 100,
    favoriteBranchId: "branch_surat_01",
  };
  // Server-owned link for the scoped-staff lanes; a favoriteBranchId alone
  // never substitutes for this order.
  savedDocs["orders/ord_cust_1"] = {
    customerId: "cust_1",
    userId: "cust_1",
    branchId: "branch_surat_01",
  };
}

describe("Staff Grill-Coins adjustment (server-side, audited)", () => {
  beforeEach(resetCustomer);

  it("brand admin credits the balance and writes one actor-attributed ledger row", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 50, reason: "Order compensation", requestId: "adjust_admin_credit_1" },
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
        { customerId: "cust_1", delta: 5000, reason: "Order compensation", requestId: "adjust_staff_mint_1" },
        STAFF_A
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_POSITIVE_DELTA_BRAND_ONLY" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("allows a negative branch-staff correction in scope", async () => {
    const res = await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -20,
        reason: "Mistaken credit correction",
        requestId: "adjust_staff_debit_1",
        orderId: "ord_cust_1",
      },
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
        { customerId: "admin_1", delta: 5000, reason: "Self service bonus", requestId: "adjust_self_1" },
        ADMIN
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_SELF_ADJUSTMENT_DENIED" });
    expect(savedDocs["customers/admin_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("brand owner may apply a signed negative delta as well as a positive one", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: -30, reason: "Manual correction", requestId: "adjust_admin_debit_1" },
      ADMIN
    );
    expect(res.balanceAfter).toBe(70);
    expect(addedDocs[0].data).toMatchObject({ delta: -30, actorUid: "admin_1" });
  });

  it("clamps debits at zero instead of going negative", async () => {
    const res = await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -500,
        reason: "Manual balance correction",
        requestId: "adjust_clamp_1",
        orderId: "ord_cust_1",
      },
      STAFF_A
    );
    expect(res.balanceAfter).toBe(0);
    expect(res.applied).toBe(-100);
  });

  it("does not turn a debit into a credit when the stored balance is negative", async () => {
    savedDocs["customers/cust_1"].loyaltyPoints = -100;
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: -50, reason: "Manual balance correction", requestId: "adjust_neg_stored_1" },
      ADMIN
    );
    // Current clamps to 0 before the delta: a -50 debit applies nothing and
    // must never credit +100 (next - (-100)) as the unclamped code did.
    expect(res.balanceAfter).toBe(0);
    expect(res.applied).toBe(0);
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(0);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(1);
    expect(addedDocs[0].data).toMatchObject({ delta: 0, applied: 0, balanceAfter: 0, requestedDelta: -50 });
  });

  it("refuses to resolve branch scope from the customer-writable favoriteBranchId", async () => {
    // A customer can edit this field; it must never grant a multi-branch
    // operator a narrower branch they did not already hold unambiguously.
    savedDocs["customers/cust_1"].favoriteBranchId = "branch_surat_01";
    await expect(
      adjustCustomerCoins(
        {
          customerId: "cust_1",
          delta: -50,
          reason: "Order compensation correction",
          requestId: "adjust_scope_unresolved_1",
        },
        STAFF_MULTI
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_BRANCH_SCOPE_UNRESOLVED" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("lets brand admins adjust any customer", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 10, reason: "Customer delight", requestId: "adjust_admin_any_1" },
      ADMIN
    );
    expect(res.balanceAfter).toBe(110);
  });

  it("rejects anonymous callers and invalid payloads", async () => {
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: 10, reason: "Order compensation", requestId: "adjust_anon_1" },
        undefined
      )
    ).rejects.toThrow(/authentication required/);
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: 0, reason: "Order compensation", requestId: "adjust_zero_1" },
        STAFF_A
      )
    ).rejects.toThrow();
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: 10, reason: "x", requestId: "adjust_short_reason_1" },
        STAFF_A
      )
    ).rejects.toThrow();
  });
});

describe("adjustCustomerCoins idempotency", () => {
  beforeEach(resetCustomer);

  it("applies the same key once and returns the same result on replay", async () => {
    const body = {
      customerId: "cust_1",
      delta: 25,
      reason: "Order compensation",
      requestId: "adjust_retry_1",
    };
    const first = await adjustCustomerCoins(body, ADMIN);
    const replay = await adjustCustomerCoins(body, ADMIN);
    expect(replay).toEqual(first);
    expect(replay).toMatchObject({ applied: 25, balanceAfter: 125 });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(125);
    const ledger = addedDocs.filter((d) => d.col === "coin_transactions");
    expect(ledger).toHaveLength(1);
    expect(savedDocs[`coin_transactions/${coinAdjustmentLedgerId("cust_1", "adjust_retry_1")}`]).toMatchObject({
      delta: 25,
      applied: 25,
      balanceAfter: 125,
      idempotencyKey: "adjust_retry_1",
    });
  });

  it("applies two different keys twice", async () => {
    const first = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 10, reason: "Order compensation", requestId: "adjust_first_1" },
      ADMIN
    );
    const second = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 10, reason: "Order compensation", requestId: "adjust_second_1" },
      ADMIN
    );
    expect(first.balanceAfter).toBe(110);
    expect(second.balanceAfter).toBe(120);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(2);
  });

  it("scopes the ledger id to the customer: the same key on another customer applies there", async () => {
    const first = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 10, reason: "Order compensation", requestId: "shared_key_1" },
      ADMIN
    );
    const other = await adjustCustomerCoins(
      { customerId: "cust_2", delta: -10, reason: "Order compensation", requestId: "shared_key_1" },
      ADMIN
    );
    expect(first).toMatchObject({ applied: 10, balanceAfter: 110 });
    // The old global id made this call return cust_1's receipt and never
    // touched cust_2; here it is a distinct adjustment with its own result.
    expect(other).toMatchObject({ customerId: "cust_2", applied: -10, balanceAfter: 90 });
    expect(savedDocs["customers/cust_2"].loyaltyPoints).toBe(90);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(2);
    expect(coinAdjustmentLedgerId("cust_1", "shared_key_1")).not.toBe(
      coinAdjustmentLedgerId("cust_2", "shared_key_1")
    );
  });

  it("refuses a replay whose delta changed under the same key", async () => {
    const first = await adjustCustomerCoins(
      { customerId: "cust_1", delta: 10, reason: "Order compensation", requestId: "adjust_conflict_delta" },
      ADMIN
    );
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: 20, reason: "Order compensation", requestId: "adjust_conflict_delta" },
        ADMIN
      )
    ).rejects.toMatchObject({ statusCode: 409, code: "COINS_IDEMPOTENCY_CONFLICT" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(first.balanceAfter);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(1);
  });

  it("refuses a ledger row whose stored customerId does not match the request", async () => {
    savedDocs[`coin_transactions/${coinAdjustmentLedgerId("cust_1", "adjust_tampered_customer")}`] = {
      customerId: "cust_2",
      delta: -10,
      requestedDelta: -10,
      applied: -10,
      balanceAfter: 90,
      type: "staff_adjustment",
      actorUid: "admin_1",
      idempotencyKey: "adjust_tampered_customer",
    };
    await expect(
      adjustCustomerCoins(
        { customerId: "cust_1", delta: -10, reason: "Order compensation", requestId: "adjust_tampered_customer" },
        ADMIN
      )
    ).rejects.toMatchObject({ statusCode: 409, code: "COINS_IDEMPOTENCY_CONFLICT" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
  });

  it("refuses a missing key before any write", async () => {
    await expect(
      adjustCustomerCoins({ customerId: "cust_1", delta: -10, reason: "Order compensation" }, ADMIN)
    ).rejects.toMatchObject({ statusCode: 400, code: "COINS_IDEMPOTENCY_KEY_REQUIRED" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("treats the route's Idempotency-Key header and a body requestId as the same key", async () => {
    const first = await adjustCustomerCoins(
      { customerId: "cust_1", delta: -5, reason: "Order compensation" },
      ADMIN,
      "adjust_header_1"
    );
    const second = await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -5,
        reason: "Order compensation",
        requestId: "adjust_header_1",
      },
      ADMIN
    );
    expect(second).toEqual(first);
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(95);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(1);
  });
});

describe("adjustCustomerCoins branch scope from server-owned data", () => {
  beforeEach(() => {
    resetCustomer();
    savedDocs["orders/ord_scope"] = {
      customerId: "cust_1",
      userId: "cust_1",
      branchId: "branch_surat_01",
    };
    savedDocs["orders/ord_foreign"] = {
      customerId: "customer_b",
      userId: "customer_b",
      branchId: "branch_surat_01",
    };
    savedDocs["orders/ord_outside"] = {
      customerId: "cust_1",
      userId: "cust_1",
      branchId: "branch_ahmedabad_01",
    };
  });

  it("resolves a multi-branch operator's scope from the order, not favoriteBranchId", async () => {
    savedDocs["customers/cust_1"].favoriteBranchId = "branch_ahmedabad_01";
    const res = await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -20,
        reason: "Mistaken credit correction",
        requestId: "adjust_order_scope_1",
        orderId: "ord_scope",
      },
      STAFF_MULTI
    );
    expect(res.balanceAfter).toBe(80);
    expect(savedDocs[`coin_transactions/${coinAdjustmentLedgerId("cust_1", "adjust_order_scope_1")}`]).toMatchObject({
      orderId: "ord_scope",
      delta: -20,
    });
  });

  it("refuses an order in a branch outside the caller's registry scope", async () => {
    await expect(
      adjustCustomerCoins(
        {
          customerId: "cust_1",
          delta: -20,
          reason: "Mistaken credit correction",
          requestId: "adjust_order_outside_1",
          orderId: "ord_outside",
        },
        STAFF_A
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("refuses an order belonging to another customer", async () => {
    await expect(
      adjustCustomerCoins(
        {
          customerId: "cust_1",
          delta: -20,
          reason: "Mistaken credit correction",
          requestId: "adjust_order_foreign_1",
          orderId: "ord_foreign",
        },
        STAFF_MULTI
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_ORDER_NOT_OWNED" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("refuses a replay whose orderId changed, even with the same key", async () => {
    const first = await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -20,
        reason: "Mistaken credit correction",
        requestId: "adjust_replay_scope_1",
        orderId: "ord_scope",
      },
      STAFF_MULTI
    );
    // Scope is checked BEFORE the stored receipt is returned: the old code
    // replayed from the ledger and skipped this ownership check entirely.
    await expect(
      adjustCustomerCoins(
        {
          customerId: "cust_1",
          delta: -20,
          reason: "Mistaken credit correction",
          requestId: "adjust_replay_scope_1",
          orderId: "ord_foreign",
        },
        STAFF_MULTI
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_ORDER_NOT_OWNED" });
    expect(savedDocs["customers/cust_1"].loyaltyPoints).toBe(first.balanceAfter);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(1);
  });

  it("refuses a replay by a caller whose registry scope cannot be proven", async () => {
    await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -20,
        reason: "Mistaken credit correction",
        requestId: "adjust_replay_caller_1",
        orderId: "ord_scope",
      },
      STAFF_MULTI
    );
    await expect(
      adjustCustomerCoins(
        {
          customerId: "cust_1",
          delta: -20,
          reason: "Mistaken credit correction",
          requestId: "adjust_replay_caller_1",
          orderId: "ord_scope",
        },
        { uid: "staff_none", role: "branch_staff", branchIds: [] }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_BRANCH_SCOPE_DENIED" });
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(1);
  });

  it("refuses a single-branch staffer adjusting a stranger with no shared order", async () => {
    savedDocs["customers/cust_stranger"] = { loyaltyPoints: 100, favoriteBranchId: "branch_surat_01" };
    await expect(
      adjustCustomerCoins(
        {
          customerId: "cust_stranger",
          delta: -15,
          reason: "Mistaken credit correction",
          requestId: "adjust_stranger_1",
        },
        STAFF_A
      )
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_BRANCH_SCOPE_UNRESOLVED" });
    expect(savedDocs["customers/cust_stranger"].loyaltyPoints).toBe(100);
    expect(addedDocs).toHaveLength(0);
  });

  it("allows a single-branch staffer only with an order at their branch", async () => {
    savedDocs["customers/cust_1"].favoriteBranchId = "some_other_branch";
    const res = await adjustCustomerCoins(
      {
        customerId: "cust_1",
        delta: -15,
        reason: "Mistaken credit correction",
        requestId: "adjust_single_scope_1",
        orderId: "ord_cust_1",
      },
      STAFF_A
    );
    expect(res.balanceAfter).toBe(85);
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
