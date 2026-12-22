import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression — savePorterManualBooking must re-authorize the caller on the
 * FRESH order/store link inside its transaction (and fresh fallback snapshot).
 *
 * The pre-read can authorize a branch caller while the order is still linked
 * to their branch; a concurrent store relink (stores/{id}.partnerBranchId)
 * moves the order to another outlet before the paste commits. Without the
 * in-transaction re-check the stale authorization let the paste bind a rider
 * onto an order the caller no longer owns.
 */

const { mockDb, savedDocs, counts } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const counts: Record<string, number> = {};
  const mergeSet = (colName: string, docId: string, data: any) => {
    savedDocs[`${colName}/${docId}`] = {
      ...(savedDocs[`${colName}/${docId}`] || {}),
      ...data,
    };
  };
  const readDoc = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    counts[path] = (counts[path] || 0) + 1;
    // On the SECOND read of the order (inside the paste transaction / fresh
    // fallback read), the store is relinked to another outlet.
    if (path === "orders/ord_relink_err" && counts[path] === 2) {
      savedDocs["stores/store_relink"].partnerBranchId = "branch_surat_01";
    }
    const record = savedDocs[path];
    const ref: any = {
      id: docId,
      path,
      get: vi.fn(async () => readDoc(colName, docId)),
      set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
    };
    return {
      exists: record !== undefined,
      id: docId,
      data: () => (record === undefined ? undefined : { ...record }),
      ref,
    };
  };
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        get: vi.fn(async () => readDoc(colName, docId)),
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
      }),
      where: () => ({
        limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, counts };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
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

import { savePorterManualBooking } from "../src/modules/dispatch/dispatch.router";

const caller = {
  uid: "staff_branch_1",
  role: "branch_staff",
  branchIds: ["branch_ahmedabad_1"],
};

function seedRelinkableOrder(id: string) {
  savedDocs[`orders/${id}`] = {
    branchId: "branch_ahmedabad_1",
    store: { id: "store_relink", name: "Burgonomics CG Road", phone: "+91 98250 12345" },
    branchName: "Burgonomics CG Road",
    branchCoordinates: { lat: 23.0131, lng: 72.5085 },
    deliveryAddress: {
      full: "102, Shivalik Highstreet, Vastrapur",
      lat: 23.0338,
      lng: 72.5262,
    },
    customerPhone: "+91 99999 88888",
    customerName: "Aarav Shah",
    paymentChannel: "razorpay",
    status: "ready",
  };
  savedDocs["stores/store_relink"] = { partnerBranchId: "branch_ahmedabad_1" };
}

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  for (const k of Object.keys(counts)) delete counts[k];
  vi.clearAllMocks();
});

describe("savePorterManualBooking fresh branch re-authorization (store relink)", () => {
  it("transaction: refuses after the store relinks to another branch between pre-read and commit", async () => {
    seedRelinkableOrder("ord_relink_err");

    await expect(
      savePorterManualBooking({
        orderId: "ord_relink_err",
        porterOrderId: "POR-RELINK-1",
        staffName: "Ops",
        caller,
      })
    ).rejects.toThrow(/outside your assigned branches|no resolvable branch/);

    expect(savedDocs["orders/ord_relink_err"].deliveryStatus).not.toBe("dispatched");
    expect(savedDocs["orders/ord_relink_err"].dispatchProvider).toBeUndefined();
    expect(savedDocs["orders/ord_relink_err"].porterOrderId).toBeUndefined();
    expect(savedDocs["dispatch_order_map/POR-RELINK-1"]).toBeUndefined();
    expect(savedDocs["porter_order_map/POR-RELINK-1"]).toBeUndefined();
  });

  it("fallback (no transaction): fresh snapshot re-authorization also refuses the relinked order", async () => {
    seedRelinkableOrder("ord_relink_err");
    const hadTx = mockDb.runTransaction;
    try {
      delete (mockDb as any).runTransaction;
      await expect(
        savePorterManualBooking({
          orderId: "ord_relink_err",
          porterOrderId: "POR-RELINK-2",
          staffName: "Ops",
          caller,
        })
      ).rejects.toThrow(/outside your assigned branches|no resolvable branch/);
    } finally {
      mockDb.runTransaction = hadTx;
    }
    expect(savedDocs["orders/ord_relink_err"].deliveryStatus).not.toBe("dispatched");
    expect(savedDocs["orders/ord_relink_err"].porterOrderId).toBeUndefined();
    expect(savedDocs["dispatch_order_map/POR-RELINK-2"]).toBeUndefined();
    expect(savedDocs["porter_order_map/POR-RELINK-2"]).toBeUndefined();
  });
});
