import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W6-R5-F6 — Grill-Coins order ownership is PROVEN, not matched by alias.
 *
 * `assertAdjustmentScope` used to accept `order.customerId === customerId ||
 * order.userId === customerId`. An order whose two aliases disagreed
 * (customerId=A, userId=B) therefore authorised a branch-scoped correction
 * against EITHER account: a staffer holding a branch link to A's order could
 * also debit/credit B. Ownership now mirrors `deliveryHandover.service.ts`:
 * `customerId` is canonical, `userId` is a fallback ONLY when `customerId` is
 * absent (legacy orders), and a present-but-disagreeing second alias is refused.
 *
 * The one accepted exception is a guest-migrated order: the migration rewrites
 * `orders.customerId` to the permanent uid, leaves `userId` on the anonymous uid
 * and stamps it in `originalCustomerId` (auth/guestMigration.ts). That stamped
 * pairing is the permanent account's own order and must keep working.
 */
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
  adjustCustomerCoins,
  coinAdjustmentLedgerId,
} from "../src/modules/customers/customerCoins";

const BRANCH = "branch_surat_01";
const STAFF = { uid: "staff_a", role: "branch_staff", branchIds: [BRANCH] };
const ADMIN = { uid: "admin_1", role: "brand_owner", isBrandAdmin: true };

function reset(): void {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  addedDocs.length = 0;
  savedDocs["customers/cust_a"] = { loyaltyPoints: 100 };
  savedDocs["customers/cust_b"] = { loyaltyPoints: 100 };
  // The customer's OWN order: both aliases agree.
  savedDocs["orders/ord_own"] = {
    customerId: "cust_a",
    userId: "cust_a",
    branchId: BRANCH,
  };
  // Legacy order carrying only `userId` (no canonical `customerId`).
  savedDocs["orders/ord_legacy"] = { userId: "cust_a", branchId: BRANCH };
  // Guest migration: customerId was relinked to the permanent uid, userId is
  // still the anonymous uid and is stamped as `originalCustomerId`.
  savedDocs["orders/ord_migrated"] = {
    customerId: "cust_a",
    userId: "anon_guest_1",
    originalCustomerId: "anon_guest_1",
    branchId: BRANCH,
  };
  // Two DISAGREEING aliases with no migration stamp.
  savedDocs["orders/ord_conflict"] = {
    customerId: "cust_a",
    userId: "cust_b",
    branchId: BRANCH,
  };
}

function debit(customerId: string, orderId: string, requestId: string) {
  return adjustCustomerCoins(
    { customerId, delta: -15, reason: "Mistaken credit correction", requestId, orderId },
    STAFF
  );
}

describe("coin adjustment order ownership (W6-R5-F6)", () => {
  beforeEach(reset);

  it("allows the customer's OWN order (both aliases agreeing)", async () => {
    const res = await debit("cust_a", "ord_own", "own_order_1");
    expect(res).toMatchObject({ success: true, customerId: "cust_a", balanceAfter: 85 });
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(1);
    expect(
      savedDocs[`coin_transactions/${coinAdjustmentLedgerId("cust_a", "own_order_1")}`]
    ).toMatchObject({ orderId: "ord_own", delta: -15 });
  });

  it("refuses an adjustment naming the DISAGREEING alias (customerId=A, userId=B)", async () => {
    // Pre-fix this succeeded: `order.userId === "cust_b"` matched the request
    // even though the canonical customer of that order is cust_a.
    await expect(debit("cust_b", "ord_conflict", "alias_b_1")).rejects.toMatchObject({
      statusCode: 403,
      code: "COINS_ORDER_NOT_OWNED",
    });
    expect(savedDocs["customers/cust_b"].loyaltyPoints).toBe(100);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(0);
  });

  it("refuses the CANONICAL alias too while a second alias disagrees", async () => {
    // The conflict is the order's, not the request's: neither account may use
    // it until it is reconciled.
    await expect(debit("cust_a", "ord_conflict", "alias_a_1")).rejects.toMatchObject({
      statusCode: 403,
      code: "COINS_ORDER_NOT_OWNED",
    });
    expect(savedDocs["customers/cust_a"].loyaltyPoints).toBe(100);
    expect(addedDocs.filter((d) => d.col === "coin_transactions")).toHaveLength(0);
  });

  it("keeps a legacy userId-only order usable for its owner", async () => {
    const res = await debit("cust_a", "ord_legacy", "legacy_order_1");
    expect(res.balanceAfter).toBe(85);
  });

  it("keeps a GUEST-MIGRATED order usable for the permanent customer", async () => {
    const res = await debit("cust_a", "ord_migrated", "migrated_order_1");
    expect(res.balanceAfter).toBe(85);
    expect(
      savedDocs[`coin_transactions/${coinAdjustmentLedgerId("cust_a", "migrated_order_1")}`]
    ).toMatchObject({ orderId: "ord_migrated" });
  });

  it("refuses a migration-shaped order when the anonymous uid is NOT stamped", async () => {
    savedDocs["orders/ord_fake_migration"] = {
      customerId: "cust_a",
      userId: "anon_guest_2",
      branchId: BRANCH,
    };
    await expect(
      debit("cust_a", "ord_fake_migration", "fake_migration_1")
    ).rejects.toMatchObject({ statusCode: 403, code: "COINS_ORDER_NOT_OWNED" });
    expect(savedDocs["customers/cust_a"].loyaltyPoints).toBe(100);
  });

  it("still refuses a fully foreign order and a missing order", async () => {
    savedDocs["orders/ord_foreign"] = {
      customerId: "cust_b",
      userId: "cust_b",
      branchId: BRANCH,
    };
    await expect(debit("cust_a", "ord_foreign", "foreign_1")).rejects.toMatchObject({
      statusCode: 403,
      code: "COINS_ORDER_NOT_OWNED",
    });
    await expect(debit("cust_a", "ord_missing", "missing_1")).rejects.toMatchObject({
      statusCode: 404,
      code: "COINS_ORDER_MISSING",
    });
  });

  it("does not apply the ownership rule to brand admins (no order required)", async () => {
    const res = await adjustCustomerCoins(
      { customerId: "cust_b", delta: -5, reason: "Brand correction", requestId: "brand_1" },
      ADMIN
    );
    expect(res.balanceAfter).toBe(95);
  });
});
