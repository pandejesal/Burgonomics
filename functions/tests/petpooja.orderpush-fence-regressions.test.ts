import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// Regressions for two orderPush defects:
//  1. The manual-reconciliation / dead-letter fence read ONLY `petpoojaStatus`,
//     so a row parked (or dead-lettered) on `petpoojaSyncStatus` alone was
//     blindly re-POSTed by a direct push.
//  2. The acceptance-generation / cover fields were computed from the stale
//     pre-claim snapshot, so a staff retry decision that landed while the POST
//     was in flight was not honoured by the acceptance write.
//
// Firestore snapshots are copies: `data()` returns a fresh object per read, so
// a concurrent writer's later mutation never leaks into an earlier snapshot.
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
    };
  };
  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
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

import { pushOrderToPetpooja } from "../src/modules/petpooja/orderPush";
import { config } from "../src/config/env";

describe("Petpooja KOT push — fence / acceptance-generation regressions", () => {
  let prevMock: boolean;
  const fetchMock = vi.fn();

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = false;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    savedDocs["branches/branch_k1"] = {
      petpoojaStoreId: "res_k1",
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
    };
    savedDocs["products/prod_branch_k1_7765862"] = {
      id: "prod_branch_k1_7765862",
      branchId: "branch_k1",
      name: "Burger",
      petpoojaItemId: "7765862",
      price: 199,
      inStock: true,
      petpoojaTaxInclusive: false,
    };
    savedDocs["orders/kot_1"] = {
      id: "kot_1",
      fulfillment: "takeaway",
      payment: { method: "cod" },
      branchId: "branch_k1",
      customerName: "Test Customer",
      customerPhone: "+919825000001",
      items: [
        {
          id: "itm_1",
          productId: "prod_branch_k1_7765862",
          petpoojaItemId: "7765862",
          name: "Burger",
          price: 199,
          quantity: 1,
        },
      ],
      // New-model (ex-GST) order: carries the pricing engine's exclusive stamp
      // (a legacy row without taxModel is GST-inclusive by definition).
      pricing: { taxModel: "exclusive", taxInclusive: false, grandTotal: 208.95, gst: 9.95 },
      status: "pending",
    };
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    vi.unstubAllGlobals();
  });

  it("blocks a direct push parked on petpoojaSyncStatus alone — no POST, no mutation", async () => {
    savedDocs["orders/kot_1"].petpoojaStatus = "pending_retry";
    savedDocs["orders/kot_1"].petpoojaSyncStatus = "reconciliation_required";

    const pushed = await pushOrderToPetpooja("kot_1");

    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaSyncStatus).toBe("reconciliation_required");
    expect(doc.petpoojaPushClaimedAt).toBeUndefined();
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaAcceptedNoId).toBeUndefined();
  });

  it("blocks a direct push of a syncStatus-only dead-letter — no POST", async () => {
    savedDocs["orders/kot_1"].petpoojaStatus = "pending_retry";
    savedDocs["orders/kot_1"].petpoojaSyncStatus = "failed";
    savedDocs["orders/kot_1"].kotSyncFailed = true;

    const pushed = await pushOrderToPetpooja("kot_1");

    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/kot_1"].petpoojaSyncStatus).toBe("failed");
    expect(savedDocs["orders/kot_1"].petpoojaOrderId).toBeUndefined();
  });

  it("computes the acceptance generation from the ack-time document, honouring a staff decision that landed mid-POST", async () => {
    fetchMock.mockImplementationOnce(async () => {
      // A staff retry decision lands while our POST is in flight: it moves the
      // acceptance generation to 5 and marks the next acceptance as covered.
      savedDocs["orders/kot_1"].petpoojaAcceptanceGeneration = 5;
      savedDocs["orders/kot_1"].petpoojaResolvedGeneration = 5;
      savedDocs["orders/kot_1"].petpoojaRetryCoversNextAcceptance = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: "1", message: "Your order is saved.", orderID: "" }),
      };
    });

    const pushed = await pushOrderToPetpooja("kot_1");

    expect(pushed).toBe(true);
    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaAcceptedNoId).toBe(true);
    // Bumped from the CURRENT generation (5 -> 6), not the stale pre-claim 0.
    expect(doc.petpoojaAcceptanceGeneration).toBe(6);
    // The decision that authorised this push covers the acceptance it produced.
    expect(doc.petpoojaResolvedGeneration).toBe(6);
    expect(doc.petpoojaRetryCoversNextAcceptance).toBe(false);
  });
});
