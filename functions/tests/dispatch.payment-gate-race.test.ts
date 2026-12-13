import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

/**
 * Payment-gate race (defect 2): dispatchBook/savePorterManualBooking gated
 * payment ONLY on the pre-read snapshot. The claim/paste transactions re-read
 * the order fresh and re-checked terminal/in-house/cancel state — but never
 * payment. An order settled at pre-read and unsettled (refund/unsettle) by
 * claim time therefore still booked a paid courier.
 *
 * Simulation: the underlying stored order is UNPAID; the FIRST orders read
 * (the caller's pre-read) returns a settled snapshot, every later read
 * (claim/paste transaction) returns the true unpaid doc.
 */
const { mockDb, savedDocs, control } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const control = { flipPath: null as string | null, reads: 0 };
  const mergeSet = (path: string, data: any) => {
    savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
  };
  const paidView = (doc: any) => ({
    ...doc,
    paymentChannel: "razorpay",
    paymentStatus: "completed",
    payment: { method: "online", status: "completed" },
  });
  const makeRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      get: async () => {
        const flipping = colName === "orders" && control.flipPath === path;
        if (flipping) control.reads++;
        const stored = savedDocs[path];
        const firstRead = flipping && control.reads === 1;
        return {
          exists: Boolean(stored),
          data: () => (stored ? { ...(firstRead ? paidView(stored) : stored) } : undefined),
          ref,
        };
      },
      set: async (data: any) => mergeSet(path, data),
    };
    return ref;
  };
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
      where: () => ({
        limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any) => mergeSet(ref.path, data),
      })
    ),
  };
  return { mockDb, savedDocs, control };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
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

import { dispatchBook, savePorterManualBooking } from "../src/modules/dispatch/dispatch.router";

const fetchSpy = vi.fn(async () => {
  throw new Error("no provider network in this suite");
});
const originalFetch = globalThis.fetch;
globalThis.fetch = fetchSpy as any;

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** Underlying UNPAID online order (settled only in the first-read view). */
const unpaidOrder = (over: Record<string, any> = {}) => ({
  branchId: "branch_demo",
  fulfillment: "delivery",
  customerPhone: "+919876543210",
  store: { name: "DEMO", phone: "+919876543210" },
  branchCoordinates: { lat: 23.0131, lng: 72.5085 },
  deliveryAddress: { full: "1 Test Road", lat: 23.0338, lng: 72.5317 },
  address: { lat: 23.0338, lng: 72.5317 },
  customerId: "cust_qa",
  userId: "cust_qa",
  status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
  payment: { method: "online", status: "pending" },
  paymentStatus: "pending",
  ...over,
});

describe("dispatch payment gate re-checked on the fresh snapshot (race)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    control.flipPath = null;
    control.reads = 0;
    fetchSpy.mockClear();
    savedDocs["branches/branch_demo"] = {
      name: "DEMO",
      phone: "+919876543210",
      coordinates: { lat: 23.0131, lng: 72.5085 },
    };
  });

  it("dispatchBook: settled at pre-read, unpaid at claim -> ORDER_NOT_PAID, no claim, no provider call", async () => {
    savedDocs["orders/ord_race"] = unpaidOrder();
    control.flipPath = "orders/ord_race";

    await expect(
      dispatchBook({ orderId: "ord_race", staffName: "Staff" } as any)
    ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_PAID" });

    expect(fetchSpy).not.toHaveBeenCalled();
    // Refused inside the claim transaction: no lease was ever parked.
    expect(savedDocs["orders/ord_race"].dispatchStatus).toBeUndefined();
    expect(savedDocs["orders/ord_race"].deliveryStatus).toBeUndefined();
  });

  it("savePorterManualBooking: settled at pre-read, unpaid in paste transaction -> ORDER_NOT_PAID, no flip", async () => {
    savedDocs["orders/ord_race_paste"] = unpaidOrder();
    control.flipPath = "orders/ord_race_paste";

    await expect(
      savePorterManualBooking({
        orderId: "ord_race_paste",
        porterOrderId: "porter_race_1",
        staffName: "Staff",
      } as any)
    ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_PAID" });

    expect(savedDocs["orders/ord_race_paste"].deliveryStatus).toBeUndefined();
    expect(savedDocs["orders/ord_race_paste"].dispatchStatus).toBeUndefined();
  });

  it("control: genuinely paid order still pastes (fence does not over-block)", async () => {
    savedDocs["orders/ord_paid_paste"] = unpaidOrder({
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
    });

    const result: any = await savePorterManualBooking({
      orderId: "ord_paid_paste",
      porterOrderId: "porter_paid_1",
      staffName: "Staff",
    } as any);

    expect(result.success).toBe(true);
    expect(savedDocs["orders/ord_paid_paste"].deliveryStatus).toBe("dispatched");
  });
});
