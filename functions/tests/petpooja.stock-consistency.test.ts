import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockDb, savedDocs, docMetadata, setMockDoc } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docMetadata: Record<string, { updateTime: any }> = {};
  let versionCounter = 100;

  const makeTimestamp = (v: number) => ({
    seconds: Math.floor(v),
    nanoseconds: 0,
    toMillis: () => v * 1000,
    isEqual: (other: any) =>
      other && typeof other.toMillis === "function" && other.toMillis() === v * 1000,
  });

  const setMockDoc = (path: string, data: any) => {
    savedDocs[path] = { ...data };
    docMetadata[path] = { updateTime: makeTimestamp(versionCounter++) };
  };

  // Resolve the FieldValue.increment sentinel (below) against current values,
  // as real Firestore does, so stockVersion assertions see the true bump.
  const resolveMockIncrements = (existing: any, data: any) => {
    const resolved = { ...data };
    for (const [field, value] of Object.entries(resolved)) {
      if (value && typeof value === "object" && "__mockIncrement" in (value as any)) {
        resolved[field] = Number(existing?.[field] || 0) + (value as any).__mockIncrement;
      }
    }
    return resolved;
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        const exists = Object.prototype.hasOwnProperty.call(savedDocs, path);
        const dataSnapshot = exists && savedDocs[path] ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined;
        return {
          exists,
          data: () => (dataSnapshot ? JSON.parse(JSON.stringify(dataSnapshot)) : undefined),
          updateTime: docMetadata[path]?.updateTime,
          ref: docRef(col, id),
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        const resolved = resolveMockIncrements(savedDocs[path], data);
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...resolved } : { ...resolved };
        docMetadata[path] = { updateTime: makeTimestamp(versionCounter++) };
      }),
      update: vi.fn(async (data: any, precondition?: any) => {
        if (!savedDocs[path]) throw new Error(`Document ${path} does not exist`);
        if (precondition?.lastUpdateTime && docMetadata[path]?.updateTime) {
          if (!docMetadata[path].updateTime.isEqual(precondition.lastUpdateTime)) {
            throw new Error("FAILED_PRECONDITION: The precondition on the document was not met.");
          }
        }
        savedDocs[path] = { ...savedDocs[path], ...resolveMockIncrements(savedDocs[path], data) };
        docMetadata[path] = { updateTime: makeTimestamp(versionCounter++) };
      }),
      delete: vi.fn(async () => {
        delete savedDocs[path];
        delete docMetadata[path];
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const matched = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => {
                const id = p.slice(col.length + 1);
                return {
                  id,
                  ref: docRef(col, id),
                  data: () => JSON.parse(JSON.stringify(data)),
                  updateTime: docMetadata[p]?.updateTime,
                };
              })
              .filter((d) => d.data()[field] === val)
              .slice(0, n);
            return { docs: matched, empty: matched.length === 0 };
          },
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      return fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: async (ref: any, data: any, precondition?: any) => ref.update(data, precondition),
        delete: async (ref: any) => ref.delete(),
      });
    }),
  };
  return { mockDb, savedDocs, docMetadata, setMockDoc };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __mockIncrement: n }),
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
  pushItemStockToPetpooja,
  handlePetpoojaStockWebhook,
  computeStockQuarantineDocId,
} from "../src/modules/petpooja/item86ingSync";
import { config } from "../src/config/env";

describe("Petpooja Stock Consistency & Canonical Product Updates (Part B)", () => {
  let prevMock: boolean;
  let prevStockPush: boolean;
  let prevStockUrl: string;
  const fetchMock = vi.fn();

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    for (const key of Object.keys(docMetadata)) delete docMetadata[key];
    prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = false; // Live path
    // This suite pins the ENABLED outbound path; stock push is vendor-managed
    // and OFF by default (PETPOOJA_STOCK_PUSH_ENABLED).
    prevStockPush = config.petpooja.stockPushEnabled;
    prevStockUrl = config.petpooja.stockUrl;
    config.petpooja.stockPushEnabled = true;
    config.petpooja.stockUrl = "https://pos.example.test/V1/stock";
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);

    setMockDoc("branches/branch_ahmedabad_1", {
      name: "Ahmedabad Main",
      petpoojaStoreId: "res_ahm_01",
    });
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    config.petpooja.stockPushEnabled = prevStockPush;
    config.petpooja.stockUrl = prevStockUrl;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reproduces live POS stock push success updating canonical existing product in Firestore", async () => {
    setMockDoc("products/prod_branch_ahmedabad_1_item_burger_1", {
      id: "prod_branch_ahmedabad_1_item_burger_1",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_burger_1",
      name: "Classic Smash Cheese Burger",
      inStock: true,
      updatedAt: 1000,
    });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: "1",
        message: "Item status updated successfully",
      }),
    });

    const res = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_burger_1", false);
    expect(res).toBe(true);
    expect(savedDocs["products/prod_branch_ahmedabad_1_item_burger_1"].inStock).toBe(false);
  });

  it("stock push fetch refuses redirects (#18)", async () => {
    setMockDoc("products/prod_branch_ahmedabad_1_item_redirect", {
      id: "prod_branch_ahmedabad_1_item_redirect",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_redirect",
      name: "Redirect Probe Burger",
      inStock: true,
      updatedAt: 1000,
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", message: "Item status updated successfully" }),
    });
    const res = await pushItemStockToPetpooja(
      "branch_ahmedabad_1",
      "item_redirect",
      false
    );
    expect(res).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });

  it("guards against stale POS acknowledgement overwriting fresher UI toggle", async () => {
    const baseTime = 1700000000000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    setMockDoc("products/prod_branch_ahmedabad_1_item_burger_2", {
      id: "prod_branch_ahmedabad_1_item_burger_2",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_burger_2",
      name: "Bacon Burger",
      inStock: false,
      updatedAt: baseTime - 1000,
    });

    // Simulate in-flight delay where UI toggles item to true while old push for false is pending
    fetchMock.mockImplementationOnce(async () => {
      // Simulate race: Staff turns item back to true in UI with newer timestamp/updateTime
      setMockDoc("products/prod_branch_ahmedabad_1_item_burger_2", {
        id: "prod_branch_ahmedabad_1_item_burger_2",
        branchId: "branch_ahmedabad_1",
        petpoojaItemId: "item_burger_2",
        name: "Bacon Burger",
        inStock: true,
        updatedAt: baseTime + 2000,
      });

      return {
        ok: true,
        status: 200,
        json: async () => ({ success: "1", message: "Item status updated successfully" }),
      };
    });

    // Request was to set inStock: false initiated at baseTime
    const result = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_burger_2", false);

    // Finding 2: Stale/local conflict after ACK returns false, never true!
    expect(result).toBe(false);
    // The newer UI toggle (inStock: true) must NOT have been overwritten by stale response!
    expect(savedDocs["products/prod_branch_ahmedabad_1_item_burger_2"].inStock).toBe(true);
  });

  it("detects race AFTER post-ACK read and equal milliseconds/clock skew without overwriting newer local stock", async () => {
    const baseTime = 1700000000000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    setMockDoc("products/prod_branch_ahmedabad_1_item_burger_toctou", {
      id: "prod_branch_ahmedabad_1_item_burger_toctou",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_burger_toctou",
      name: "TOCTOU Burger",
      inStock: true,
      updatedAt: baseTime,
    });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", message: "Item status updated successfully" }),
    });

    // Emulate another writer committing a local toggle in the same millisecond (clock skew/equal ms)
    // right before our atomic commit phase
    const origRunTx = mockDb.runTransaction;
    mockDb.runTransaction = vi.fn(async (fn: any) => {
      // Simulate another client write landing concurrently
      setMockDoc("products/prod_branch_ahmedabad_1_item_burger_toctou", {
        id: "prod_branch_ahmedabad_1_item_burger_toctou",
        branchId: "branch_ahmedabad_1",
        petpoojaItemId: "item_burger_toctou",
        name: "TOCTOU Burger",
        inStock: true, // Local staff re-enabled stock in same ms
        updatedAt: baseTime, // Exact same millisecond wall clock
      });
      return origRunTx(fn);
    });

    try {
      const res = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_burger_toctou", false);
      expect(res).toBe(false);
      // Canonical local stock is preserved and NOT overwritten
      expect(savedDocs["products/prod_branch_ahmedabad_1_item_burger_toctou"].inStock).toBe(true);
    } finally {
      mockDb.runTransaction = origRunTx;
    }
  });

  it("refuses stock push BEFORE wire when product doc has contradictory vendor item ownership or missing branch ownership", async () => {
    // Case 1: Product doc has contradictory petpoojaItemId metadata
    setMockDoc("products/prod_branch_ahmedabad_1_item_mismatch_1", {
      id: "prod_branch_ahmedabad_1_item_mismatch_1",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "different_vendor_id_99",
      name: "Mismatched Item",
      inStock: true,
    });

    const res1 = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_mismatch_1", false);
    expect(res1).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Case 2: Product doc has missing branch ownership (partial product)
    setMockDoc("products/prod_branch_ahmedabad_1_item_nobranch_1", {
      id: "prod_branch_ahmedabad_1_item_nobranch_1",
      name: "No Branch Item",
      inStock: true,
    });

    const res2 = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_nobranch_1", false);
    expect(res2).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to create orphan or partial product when product does not exist", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: "1",
        message: "Item status updated successfully",
      }),
    });

    const res = await pushItemStockToPetpooja("branch_ahmedabad_1", "nonexistent_item_999", false);
    expect(res).toBe(false);
    expect(savedDocs["products/prod_branch_ahmedabad_1_nonexistent_item_999"]).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not update canonical product on vendor rejection or network failure", async () => {
    setMockDoc("products/prod_branch_ahmedabad_1_item_burger_3", {
      id: "prod_branch_ahmedabad_1_item_burger_3",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_burger_3",
      name: "Truffle Burger",
      inStock: true,
      updatedAt: 1000,
    });

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      json: async () => ({ success: "0", message: "POS crash" }),
    });

    const res = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_burger_3", false);
    expect(res).toBe(false);
    expect(savedDocs["products/prod_branch_ahmedabad_1_item_burger_3"].inStock).toBe(true);
  });

  it("incoming unlinked-outlet webhook does not mutate canonical products and writes bounded safe quarantine doc", async () => {
    // Unlinked rest_id (not in branches)
    await handlePetpoojaStockWebhook(
      {
      rest_id: "unlinked_outlet_99",
      item_id: "pp_item_99",
      in_stock: 0,
      },
      { authenticated: true }
    );

    expect(savedDocs["products/prod_unlinked_pp_item_99"]).toBeUndefined();
    const productKeys = Object.keys(savedDocs).filter((k) => k.startsWith("products/"));
    expect(productKeys).toHaveLength(0);

    const qId = computeStockQuarantineDocId("unlinked_outlet_99", "pp_item_99");
    const evidence = savedDocs[`unmatched_petpooja_stock/${qId}`];
    expect(evidence).toBeDefined();
    expect(evidence.restId).toBe("unlinked_outlet_99");
    expect(evidence.itemId).toBe("pp_item_99");
    expect(evidence.inStock).toBe(false);
    expect(evidence.rawInStock).toBe(0);
    expect(evidence.status).toBe("needs_review");
  });

  it("quarantine doc ID uses bounded safe hash and avoids path escape on slashes or oversized outlet IDs", async () => {
    // Malicious slash input and oversized string
    const unsafeOutlet = "outlet/with/path/escape/../../../etc/" + "X".repeat(500);
    const itemId = "item_safe_1";

    await handlePetpoojaStockWebhook(
      {
      rest_id: unsafeOutlet,
      item_id: itemId,
      in_stock: 0,
      },
      { authenticated: true }
    );

    const qId = computeStockQuarantineDocId(unsafeOutlet, itemId);
    // Bounded and safe format
    expect(qId).toMatch(/^ups_[a-f0-9]{32}$/);
    expect(qId.includes("/")).toBe(false);

    const evidence = savedDocs[`unmatched_petpooja_stock/${qId}`];
    expect(evidence).toBeDefined();
    expect(evidence.restId.length).toBeLessThanOrEqual(128);
    expect(evidence.itemId).toBe(itemId);
  });

  it("omitted in_stock asserts nothing: ignored, no quarantine row, stock unchanged", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_pp_item_omit";
    setMockDoc(productPath, {
      id: "prod_branch_ahmedabad_1_pp_item_omit",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "pp_item_omit",
      inStock: true,
      stockVersion: 3,
    });

    const result = await handlePetpoojaStockWebhook(
      {
        rest_id: "res_ahm_01",
        item_id: "pp_item_omit",
        // in_stock omitted entirely
      },
      { authenticated: true }
    );

    expect(result).toMatchObject({ outcome: "ignored", retryable: false });
    expect(savedDocs[productPath].inStock).toBe(true);
    expect(savedDocs[productPath].stockVersion).toBe(3);
    const qId = computeStockQuarantineDocId("unlinked_outlet_omit", "pp_item_omit");
    expect(savedDocs[`unmatched_petpooja_stock/${qId}`]).toBeUndefined();
  });

  it("unknown in_stock values assert nothing (ignored like 2, state kept)", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_pp_item_unknown";
    for (const unknown of [99, "yes", null, 2, "2"] as const) {
      setMockDoc(productPath, {
        id: "prod_branch_ahmedabad_1_pp_item_unknown",
        branchId: "branch_ahmedabad_1",
        petpoojaItemId: "pp_item_unknown",
        inStock: true,
        stockVersion: 3,
      });
      const result = await handlePetpoojaStockWebhook(
        { rest_id: "res_ahm_01", item_id: "pp_item_unknown", in_stock: unknown },
        { authenticated: true }
      );
      expect(result).toMatchObject({ outcome: "ignored", retryable: false });
      expect(savedDocs[productPath].inStock).toBe(true);
      expect(savedDocs[productPath].stockVersion).toBe(3);
    }
  });

  it("only explicit 0/false (incl. \"0\") mark unavailable", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_pp_item_explicit";
    for (const explicit of [false, "0", 0] as const) {
      setMockDoc(productPath, {
        id: "prod_branch_ahmedabad_1_pp_item_explicit",
        branchId: "branch_ahmedabad_1",
        petpoojaItemId: "pp_item_explicit",
        inStock: true,
        stockVersion: 3,
      });
      const result = await handlePetpoojaStockWebhook(
        { rest_id: "res_ahm_01", item_id: "pp_item_explicit", in_stock: explicit },
        { authenticated: true }
      );
      expect(result).toMatchObject({ outcome: "applied", retryable: false });
      expect(savedDocs[productPath].inStock).toBe(false);
      expect(savedDocs[productPath].stockVersion).toBe(4);
    }
  });

  it("no-runTransaction POS ack bumps stockVersion like the transactional ACK", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_item_fallback_ack";
    setMockDoc(productPath, {
      id: "prod_branch_ahmedabad_1_item_fallback_ack",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_fallback_ack",
      name: "Fallback ACK Burger",
      inStock: true,
      stockVersion: 3,
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", message: "Item status updated successfully" }),
    });

    const origRunTx = mockDb.runTransaction;
    mockDb.runTransaction = undefined;
    try {
      const res = await pushItemStockToPetpooja("branch_ahmedabad_1", "item_fallback_ack", false);
      expect(res).toBe(true);
    } finally {
      mockDb.runTransaction = origRunTx;
    }

    expect(savedDocs[productPath].inStock).toBe(false);
    // The menu-merge fence: without this bump a stale merge re-lists the item.
    expect(savedDocs[productPath].stockVersion).toBe(4);
  });

  it("incoming stock webhook for existing product with branch or item ownership mismatch is parked for review instead of overwriting ownership", async () => {
    // Product exists at branch_ahmedabad_1, but has vendor item id pp_original_item
    setMockDoc("products/prod_branch_ahmedabad_1_pp_item_clobber", {
      id: "prod_branch_ahmedabad_1_pp_item_clobber",
      branchId: "branch_other_outlet", // Belongs to different branch!
      petpoojaItemId: "pp_original_item",
      inStock: true,
    });

    // Incoming webhook claims outlet res_ahm_01 (branch_ahmedabad_1)
    await handlePetpoojaStockWebhook(
      {
      rest_id: "res_ahm_01",
      item_id: "pp_item_clobber",
      in_stock: 0,
      },
      { authenticated: true }
    );

    // Existing product ownership must NOT be overwritten!
    const canonical = savedDocs["products/prod_branch_ahmedabad_1_pp_item_clobber"];
    expect(canonical.branchId).toBe("branch_other_outlet");
    expect(canonical.petpoojaItemId).toBe("pp_original_item");
    expect(canonical.inStock).toBe(true); // NOT clobbered!

    // Instead, evidence is safely quarantined
    const qId = computeStockQuarantineDocId("branch_ahmedabad_1", "pp_item_clobber");
    const evidence = savedDocs[`unmatched_petpooja_stock/${qId}`];
    expect(evidence).toBeDefined();
    expect(evidence.status).toBe("needs_review");
    expect(evidence.reason).toContain("ownership mismatch");
  });

  it("incoming stock webhook cannot overwrite newer concurrent staff toggle and is quarantined with reason 'concurrent stock update'", async () => {
    setMockDoc("products/prod_branch_ahmedabad_1_item_concurrent_86", {
      id: "prod_branch_ahmedabad_1_item_concurrent_86",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_concurrent_86",
      name: "Concurrent Stock Burger",
      inStock: false,
    });

    // Staff toggles product concurrently right before webhook's commit transaction runs
    const origRunTx = mockDb.runTransaction;
    mockDb.runTransaction = vi.fn(async (fn: any) => {
      // Staff turns item back in stock in UI with newer updateTime
      setMockDoc("products/prod_branch_ahmedabad_1_item_concurrent_86", {
        id: "prod_branch_ahmedabad_1_item_concurrent_86",
        branchId: "branch_ahmedabad_1",
        petpoojaItemId: "item_concurrent_86",
        name: "Concurrent Stock Burger",
        inStock: true,
      });
      return origRunTx(fn);
    });

    try {
      await handlePetpoojaStockWebhook(
      {
        rest_id: "res_ahm_01",
        item_id: "item_concurrent_86",
        in_stock: 0,
      },
      { authenticated: true }
    );

      // Canonical state is preserved with staff's newer toggle (inStock: true)
      const canonical = savedDocs["products/prod_branch_ahmedabad_1_item_concurrent_86"];
      expect(canonical.inStock).toBe(true);

      // Conflicted webhook payload is quarantined with reason "concurrent stock update"
      const qId = computeStockQuarantineDocId("branch_ahmedabad_1", "item_concurrent_86");
      const evidence = savedDocs[`unmatched_petpooja_stock/${qId}`];
      expect(evidence).toBeDefined();
      expect(evidence.status).toBe("needs_review");
      expect(evidence.reason).toBe("concurrent stock update");
      expect(evidence.inStock).toBe(false);
    } finally {
      mockDb.runTransaction = origRunTx;
    }
  });

  it("bumps stockVersion on an inbound 86 so a concurrent menu merge cannot overwrite it", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_item_versioned_86";
    setMockDoc(productPath, {
      id: "prod_branch_ahmedabad_1_item_versioned_86",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "item_versioned_86",
      name: "Versioned Burger",
      inStock: true,
      stockVersion: 3,
    });

    const result = await handlePetpoojaStockWebhook(
      { rest_id: "res_ahm_01", item_id: "item_versioned_86", in_stock: 0 },
      { authenticated: true }
    );

    expect(result.outcome).toBe("applied");
    expect(savedDocs[productPath].inStock).toBe(false);
    // The fence menuSyncWebhook compares against its pre-run snapshot.
    expect(savedDocs[productPath].stockVersion).toBe(4);
  });

  it("applies a stock toggle carrying a numeric rest_id exactly like its string form", async () => {
    setMockDoc("branches/branch_numeric", {
      petpoojaStoreId: "98765",
      name: "Numeric Outlet",
    });
    const productPath = "products/prod_branch_numeric_pp_item_num";
    setMockDoc(productPath, {
      id: "prod_branch_numeric_pp_item_num",
      branchId: "branch_numeric",
      petpoojaItemId: "pp_item_num",
      name: "Numeric Burger",
      inStock: true,
      stockVersion: 3,
    });

    const result = await handlePetpoojaStockWebhook(
      { rest_id: 98765, item_id: "pp_item_num", in_stock: 0 },
      { authenticated: true }
    );

    expect(result.outcome).toBe("applied");
    expect(savedDocs[productPath].inStock).toBe(false);
  });

  it("applies a duplicated itemID once and does not race itself into a retry", async () => {
    // The documented `itemID` is an array, and a redelivered batch can legally
    // list the same id twice. Both entries share one batch snapshot, so writing
    // the document per entry would let the second write trip the first write's
    // version precondition and turn the whole batch retryable.
    const productPath = "products/prod_branch_ahmedabad_1_7532306";
    setMockDoc(productPath, {
      id: "prod_branch_ahmedabad_1_7532306",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "7532306",
      name: "Duplicate Listed Burger",
      // Opposite of the payload's `in_stock: 0`, so the toggle is a real change.
      inStock: true,
    });
    const versionBefore = docMetadata[productPath].updateTime.toMillis();
    // The harness's `runTransaction` is a spy, so the transaction count is the
    // one deterministic signal here: `tx.update` is intentionally not awaited
    // (Firestore's returns void), which means a duplicate write surfaces as an
    // unhandled rejection in this mock rather than in the returned outcome.
    const transactionsBefore = mockDb.runTransaction.mock.calls.length;

    const result = await handlePetpoojaStockWebhook(
      {
        rest_id: "res_ahm_01",
        item_id: ["7532306", "7532306"],
        in_stock: 0,
      },
      { authenticated: true }
    );

    // Both list entries resolve to the same applied outcome — no self-inflicted
    // version conflict, no retryable batch.
    expect(result.retryable).toBe(false);
    expect(result.outcome).toBe("applied");
    expect(savedDocs[productPath].inStock).toBe(false);

    // ONE product transaction for the duplicated id: dedupe collapses the
    // repeat before it can race the first copy on the same snapshot. The
    // second transaction is the #16 divergence-ledger reconcile (clearing
    // any pending row now that the POS toggle has landed locally) — it
    // touches `pos_sync_divergences`, never the product doc, which the
    // single-write version assertion below proves.
    expect(mockDb.runTransaction.mock.calls.length - transactionsBefore).toBe(2);

    // And exactly one committed write. The harness stamps a fresh doc version
    // (toMillis = counter * 1000) per write, so one step proves a single write.
    const writtenVersions =
      docMetadata[productPath].updateTime.toMillis() - versionBefore;
    expect(writtenVersions).toBe(1000);
  });

  it("#16: an applied POS stock webhook clears the item's pending divergence row", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_7532306";
    setMockDoc(productPath, {
      id: "prod_branch_ahmedabad_1_7532306",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "7532306",
      name: "Diverged Burger",
      inStock: true,
    });
    // Staff 86'd locally; the outbound push failed, so the ledger holds a
    // pending want=false row. The POS now toggles it off itself.
    const divergencePath = "pos_sync_divergences/branch_ahmedabad_1_7532306";
    setMockDoc(divergencePath, {
      branchId: "branch_ahmedabad_1",
      itemId: "7532306",
      productId: productPath,
      wantInStock: false,
      attempts: 1,
      generation: 1,
    });

    const result = await handlePetpoojaStockWebhook(
      { rest_id: "res_ahm_01", item_id: "7532306", in_stock: 0 },
      { authenticated: true },
    );

    expect(result).toMatchObject({ outcome: "applied", retryable: false });
    expect(savedDocs[productPath].inStock).toBe(false);
    // POS and app now agree — the divergence row is obsolete.
    expect(savedDocs[divergencePath]).toBeUndefined();
  });

  it("#16: an UNCHANGED POS stock webhook (already in state) also clears the pending divergence", async () => {
    const productPath = "products/prod_branch_ahmedabad_1_7532306";
    setMockDoc(productPath, {
      id: "prod_branch_ahmedabad_1_7532306",
      branchId: "branch_ahmedabad_1",
      petpoojaItemId: "7532306",
      name: "Diverged Burger",
      inStock: false,
      isAvailable: false,
      available: false,
    });
    const divergencePath = "pos_sync_divergences/branch_ahmedabad_1_7532306";
    setMockDoc(divergencePath, {
      branchId: "branch_ahmedabad_1",
      itemId: "7532306",
      productId: productPath,
      wantInStock: false,
      attempts: 2,
      generation: 1,
    });

    const result = await handlePetpoojaStockWebhook(
      { rest_id: "res_ahm_01", item_id: "7532306", in_stock: 0 },
      { authenticated: true },
    );

    expect(result).toMatchObject({ outcome: "applied", retryable: false });
    expect(savedDocs[divergencePath]).toBeUndefined();
  });
});
