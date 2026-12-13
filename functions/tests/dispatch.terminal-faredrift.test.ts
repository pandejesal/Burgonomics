import { describe, it, expect, vi, beforeEach } from "vitest";

// Scripted providers: Borzo is the only eligible adapter. Its first quote is
// the fare the worker confirms; its second quote drifts far past the DR7
// threshold, so the confirm retry lands back on needsFareConfirm — the
// fare-drift path under test. Books are never reached on that path.
const adapterState = vi.hoisted(() => ({ borzoQuotes: 0, borzoBooks: 0 }));
vi.mock("../src/modules/dispatch/providers/borzo.adapter", () => ({
  borzoAdapter: {
    provider: "borzo",
    isEligible: () => true,
    quote: async () => {
      adapterState.borzoQuotes++;
      return {
        provider: "borzo",
        outcome: "ok",
        fare: adapterState.borzoQuotes === 1 ? 100 : 1000,
        distanceKm: 2.5,
        pickupEtaMinutes: 8,
        quoteId: "QTE-BORZO-TEST",
        expiresAt: Date.now() + 600_000,
        source: "mock",
      };
    },
    book: async () => {
      adapterState.borzoBooks++;
      return {
        kind: "booked",
        provider: "borzo",
        providerOrderId: "BRZ-TEST-1",
        riderName: "[TEST] Rider",
        riderPhone: "+91 90000 00000",
        riderVehicleNumber: "GJ-01-T-0001",
        trackingUrl: "",
        source: "mock",
      };
    },
  },
}));
vi.mock("../src/modules/dispatch/providers/shadowfax.adapter", () => ({
  shadowfaxAdapter: {
    provider: "shadowfax",
    isEligible: () => false,
    quote: async () => {
      throw new Error("shadowfax not eligible in this suite");
    },
    book: async () => {
      throw new Error("shadowfax not eligible in this suite");
    },
  },
  cancelShadowfaxOrder: async () => ({}),
}));
vi.mock("../src/modules/dispatch/providers/porter.adapter", () => ({
  porterAdapter: {
    provider: "porter",
    isEligible: () => false,
    quote: async () => {
      throw new Error("porter not eligible in this suite");
    },
    book: async () => {
      throw new Error("porter not eligible in this suite");
    },
  },
}));

const { mockDb, savedDocs, defaultOrder } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    branchName: "Burgonomics CG Road",
    store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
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
  const readDoc: any = (colName: string, docId: string) => ({
    exists: true,
    id: docId,
    data: () => savedDocs[`${colName}/${docId}`] || defaultOrder(),
    ref: {
      get: vi.fn(async () => readDoc(colName, docId)),
      set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
    },
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: (field: string, _op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${colName}/`))
              .map((k) => ({ id: k.slice(colName.length + 1) }))
              .filter((d) => savedDocs[`${colName}/${d.id}`]?.[field] === val)
              .slice(0, n)
              .map((d) => ({
                id: d.id,
                data: () => savedDocs[`${colName}/${d.id}`],
                ref: readDoc(colName, d.id).ref,
              }));
            return { empty: docs.length === 0, docs };
          },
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
  return { mockDb, savedDocs, defaultOrder };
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

import {
  terminalDeliveryStatus,
  autoRebookDispatchWorker,
  dispatchBook,
  AUTO_REBOOK_MAX_ATTEMPTS,
} from "../src/modules/dispatch/dispatch.router";

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = { ...defaultOrder(), ...extra };
}
function docOf(id: string): any {
  return savedDocs[`orders/${id}`];
}

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  savedDocs["branches/branch_ahmedabad_1"] = {
    name: "Burgonomics CG Road",
    phone: "+91 98250 12345",
    coordinates: { lat: 23.0131, lng: 72.5085 },
  };
  adapterState.borzoQuotes = 0;
  adapterState.borzoBooks = 0;
});

describe("terminalDeliveryStatus parses every datastore shape", () => {
  it("locks code-only cancelled statuses (object and bare string)", () => {
    expect(terminalDeliveryStatus({ status: { code: "CANCELLED" } })).toBe("cancelled");
    expect(terminalDeliveryStatus({ status: { code: "canceled" } })).toBe("cancelled");
    expect(terminalDeliveryStatus({ status: { kind: "cancelled" } })).toBe("cancelled");
    expect(terminalDeliveryStatus({ status: "CANCELLED" })).toBe("cancelled");
    expect(terminalDeliveryStatus({ status: "cancelled" })).toBe("cancelled");
    expect(terminalDeliveryStatus({ deliveryStatus: "cancelled" })).toBe("cancelled");
  });

  it("locks terminal codes/kinds without terminal:true", () => {
    for (const code of ["DELIVERED", "COMPLETED", "PICKED_UP", "REFUNDED", "FAILED"]) {
      expect(terminalDeliveryStatus({ status: { code } })).not.toBeNull();
      expect(terminalDeliveryStatus({ status: code.toLowerCase() })).not.toBeNull();
    }
    expect(terminalDeliveryStatus({ status: { kind: "failed" } })).not.toBeNull();
    expect(terminalDeliveryStatus({ deliveryStatus: "delivered" })).toBe("delivered");
  });

  it("does not lock live statuses", () => {
    expect(terminalDeliveryStatus({ status: "ready" })).toBeNull();
    expect(terminalDeliveryStatus({ status: { code: "CONFIRMED", kind: "confirmed" } })).toBeNull();
    expect(terminalDeliveryStatus({ deliveryStatus: "dispatched" })).toBeNull();
    expect(terminalDeliveryStatus({})).toBeNull();
  });

  it("refuses dispatchBook on a code-only cancelled order before any quote/book", async () => {
    seedOrder("ord_code_cancelled", {
      deliveryStatus: "dispatched",
      status: { code: "CANCELLED" },
    });
    await expect(dispatchBook({ orderId: "ord_code_cancelled", staffName: "Ops" })).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_LOCKED",
    });
    expect(adapterState.borzoQuotes).toBe(0);
    expect(adapterState.borzoBooks).toBe(0);
  });
});

describe("auto-rebook fare-drift path counts attempts", () => {
  it("increments autoRebookAttempts and keeps needsRebook below the max", async () => {
    seedOrder("ord_drift_mid", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
      autoRebookAttempts: 0,
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, failed: 1, exhausted: 0, rebooked: 0 });
    const doc = docOf("ord_drift_mid");
    expect(doc.autoRebookAttempts).toBe(1);
    expect(doc.needsRebook).toBe(true);
    expect(doc.autoRebookExhaustedAt).toBeUndefined();
  });

  it("increments and clears needsRebook at the max so the order leaves the scan", async () => {
    seedOrder("ord_drift_max", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
      autoRebookAttempts: AUTO_REBOOK_MAX_ATTEMPTS - 1,
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, failed: 1, exhausted: 1, rebooked: 0 });
    const doc = docOf("ord_drift_max");
    expect(doc.autoRebookAttempts).toBe(AUTO_REBOOK_MAX_ATTEMPTS);
    expect(doc.needsRebook).toBe(false);
    expect(doc.autoRebookExhaustedAt).toBe("MOCK_TIMESTAMP");
    const again = await autoRebookDispatchWorker();
    expect(again).toMatchObject({ scanned: 0 });
  });
});
