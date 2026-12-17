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

import { pushOrderToPetpooja, queueOrderForPetpoojaRetry } from "../src/modules/petpooja/orderPush";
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

/**
 * W2-R6-F2 - the non-atomic fallback writes contradicted the fail-closed rule.
 *
 * Two lanes used to write the order document WITHOUT an atomic recheck when a
 * guarded transaction was unavailable:
 *   1. `pushOrderToPetpooja`'s catch: a failed guarded failure write fell
 *      through to a plain `set({petpoojaStatus, petpoojaRetryCount, claims:null})`
 *      with no fresh re-read - it could regress a row a concurrent sender had
 *      just marked `synced`.
 *   2. `queueOrderForPetpoojaRetry`: a plain read-then-set `pending_retry` stamp.
 *
 * Both now FAIL CLOSED: on a missing/failed transaction nothing is written and
 * the row keeps its claims for the scheduler's transactional crash lane (or an
 * operator). These tests pin the "no write" contract on a datastore double with
 * no `runTransaction` at all.
 */
describe("Petpooja KOT push - non-atomic failure writes fail closed (W2-R6-F2)", () => {
  let prevMock: boolean;
  const fetchMock = vi.fn();
  let originalRunTransaction: any;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = false;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    originalRunTransaction = mockDb.runTransaction;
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
      pricing: { taxModel: "exclusive", taxInclusive: false, grandTotal: 208.95, gst: 9.95 },
      status: "pending",
    };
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
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    mockDb.runTransaction = originalRunTransaction;
    vi.unstubAllGlobals();
  });

  it("a failed POST with no runTransaction writes NO failure state to the order", async () => {
    mockDb.runTransaction = undefined;
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ success: "0", message: "Item not found" }),
    });

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(false);

    const doc = savedDocs["orders/kot_1"];
    // No retry stamp, no park, no burned attempt, no claim bookkeeping.
    expect(doc.petpoojaStatus).toBeUndefined();
    expect(doc.petpoojaSyncStatus).toBeUndefined();
    expect(doc.petpoojaRetryCount).toBeUndefined();
    expect(doc.petpoojaPushClaimedAt).toBeUndefined();
    expect(doc.petpoojaClaimedAt).toBeUndefined();
    expect(doc.lastPetpoojaError).toBeUndefined();
    expect(doc.kotSyncFailed).toBeUndefined();
    expect(doc.petpoojaOrderId).toBeUndefined();
  });

  it("a failed guarded failure write writes NOTHING (no plain fallback regressing a synced row)", async () => {
    const racingSynced = {
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
      petpoojaOrderId: "pp_racer_1",
      petpoojaClaimedAt: null,
      petpoojaPushClaimedAt: null,
    };
    let txCalls = 0;
    mockDb.runTransaction = vi.fn(async (fn: any) => {
      txCalls++;
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      };
      // Call 1: the claim transaction succeeds (claims the row) and the POST
      // then fails. Call 2 is the guarded FAILURE write: a racer's acceptance
      // has already committed and the transaction itself fails.
      if (txCalls === 1) return fn(tx);
      savedDocs["orders/kot_1"] = { ...savedDocs["orders/kot_1"], ...racingSynced };
      throw new Error("transaction unavailable");
    });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ success: "0", message: "Item not found" }),
    });

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(false);

    const doc = savedDocs["orders/kot_1"];
    // The racer's server truth survives: no pending_retry, no park, no retry burn.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaOrderId).toBe("pp_racer_1");
    expect(doc.petpoojaRetryCount).toBeUndefined();
    expect(doc.lastPetpoojaError).toBeUndefined();
    expect(doc.kotSyncFailed).toBeUndefined();
  });

  it("queueOrderForPetpoojaRetry refuses to stamp pending_retry without a transaction", async () => {
    savedDocs["orders/kot_1"].paymentChannel = "cash";
    mockDb.runTransaction = undefined;

    const queued = await queueOrderForPetpoojaRetry("kot_1");
    expect(queued).toBe(false);

    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaStatus).toBeUndefined();
    expect(doc.petpoojaSyncStatus).toBeUndefined();
  });

  it("queueOrderForPetpoojaRetry still stamps an admitted row when a transaction IS available", async () => {
    savedDocs["orders/kot_1"].paymentChannel = "cash";

    const queued = await queueOrderForPetpoojaRetry("kot_1");
    expect(queued).toBe(true);

    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
  });
});
