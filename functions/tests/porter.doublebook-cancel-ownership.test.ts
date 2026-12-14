import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression tests for two Porter defects:
// 1. double-book: `driver_allocated` was missing from the idempotent-replay
//    check in claimPorterDispatch, so a repeat tap on a live allocated
//    booking POSTed a second paid rider.
// 2. cancel ownership: cancelPorterBooking never verified the order still
//    belonged to Porter, so a stale porterOrderId on an order rebooked to
//    another carrier let a Porter cancel release that carrier's dispatch.

vi.hoisted(() => {
  process.env.PORTER_ENABLED = "true";
});

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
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
  });
  const mergeSet = (colName: string, docId: string, data: any) => {
    savedDocs[`${colName}/${docId}`] = {
      ...(savedDocs[`${colName}/${docId}`] || {}),
      ...data,
    };
  };
  const readDoc: any = (colName: string, docId: string) => {
    const snap: any = {
      exists: true,
      data: () => savedDocs[`${colName}/${docId}`] || defaultOrder(),
      ref: {
        get: vi.fn(async () => readDoc(colName, docId)),
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
      },
    };
    return snap;
  };
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: () => ({
        limit: () => ({
          get: async () => ({ empty: true, docs: [] }),
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs };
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

import { bookPorterRider, cancelPorterBooking } from "../src/modules/porter/porter.service";
import { config } from "../src/config/env";

let prevMockPorter = false;

beforeEach(() => {
  prevMockPorter = config.mock.porterDispatch;
  config.mock.porterDispatch = true;
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  // Canonical outlet record: pickup GPS comes ONLY from
  // branches/{branchId}.coordinates (client-writable order snapshots are not
  // authority).
  savedDocs["branches/branch_ahmedabad_1"] = {
    name: "Burgonomics CG Road",
    phone: "+91 98250 12345",
    coordinates: { lat: 23.0131, lng: 72.5085 },
  };
});

afterEach(() => {
  config.mock.porterDispatch = prevMockPorter;
});

describe("Porter double-book / cancel-ownership regressions", () => {
  it("replays a live driver_allocated booking instead of booking a second rider", async () => {
    savedDocs["orders/order_alloc_1"] = {
      branchId: "branch_ahmedabad_1",
      store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
      branchCoordinates: { lat: 23.0131, lng: 72.5085 },
      deliveryAddress: { full: "102, Shivalik Highstreet, Vastrapur", lat: 23.0338, lng: 72.5262 },
      customerPhone: "+91 99999 88888",
      customerName: "Aarav Shah",
      paymentChannel: "razorpay",
      status: "ready",
      porterOrderId: "PRTR-ALLOC-1",
      dispatchOrderId: "PRTR-ALLOC-1",
      dispatchProvider: "porter",
      deliveryStatus: "driver_allocated",
      porterDispatchStatus: "dispatched",
      riderName: "Allocated Rider",
    };

    const res: any = await bookPorterRider("order_alloc_1");

    expect(res.reused).toBe(true);
    expect(res.porterOrderId).toBe("PRTR-ALLOC-1");
    const doc = savedDocs["orders/order_alloc_1"];
    expect(doc.porterOrderId).toBe("PRTR-ALLOC-1");
    expect(doc.deliveryStatus).toBe("driver_allocated");
    expect(doc.porterDispatchStatus).toBe("dispatched");
  });

  it("refuses to cancel a Porter booking the order no longer owns (rebooked to Borzo)", async () => {
    savedDocs["orders/order_foreign_1"] = {
      branchId: "branch_ahmedabad_1",
      porterOrderId: "PRTR-STALE-1",
      dispatchOrderId: "BORZO-LIVE-1",
      dispatchProvider: "borzo",
      deliveryStatus: "dispatched",
    };

    const err: any = await cancelPorterBooking("order_foreign_1", "Store Manager").then(
      () => null,
      (e) => e
    );

    expect(err?.code).toBe("NOTHING_TO_CANCEL");
    expect(err?.statusCode).toBe(409);
    const doc = savedDocs["orders/order_foreign_1"];
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.dispatchPendingCancel).toBeUndefined();
    expect(doc.needsRebook).toBeUndefined();
  });

  it("still cancels a booking the order genuinely owns", async () => {
    savedDocs["orders/order_owned_1"] = {
      branchId: "branch_ahmedabad_1",
      porterOrderId: "PRTR-OWNED-1",
      dispatchOrderId: "PRTR-OWNED-1",
      dispatchProvider: "porter",
      deliveryStatus: "driver_allocated",
    };

    const res = await cancelPorterBooking("order_owned_1", "Store Manager");

    expect(res.success).toBe(true);
    const doc = savedDocs["orders/order_owned_1"];
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.dispatchPendingCancel).toMatchObject({ provider: "porter", providerOrderId: "PRTR-OWNED-1" });
  });
});
