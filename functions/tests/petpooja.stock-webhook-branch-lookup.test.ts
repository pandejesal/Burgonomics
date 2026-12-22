import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression (Petpooja stock webhook branch resolution):
 *
 * The inbound 86/un-86 path used `resolveBranchIdForRestId` (null-collapsing)
 * for `branch_secrets` reverse lookups, so a transient Firestore read failure
 * parked the toggle as "unlinked outlet" and answered HTTP 200 (non-retryable).
 * Petpooja therefore never redelivered and the 86/un-86 was silently lost.
 *
 * The handler now uses `resolveBranchIdForRestIdOutcome`:
 *   - unavailable → retryable result (route replies HTTP 503) so the vendor redelivers;
 *   - not_found / ambiguous → park evidence for review, no throw, non-retryable;
 *   - found → apply the toggle.
 * Both item and addon paths share this resolution.
 */
const { mockDb, savedDocs, docMetadata, setMockDoc, findBranchOutcomeMock } = vi.hoisted(() => {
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

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        const exists = Object.prototype.hasOwnProperty.call(savedDocs, path);
        const dataSnapshot =
          exists && savedDocs[path] ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined;
        return {
          exists,
          id,
          data: () => (dataSnapshot ? JSON.parse(JSON.stringify(dataSnapshot)) : undefined),
          updateTime: docMetadata[path]?.updateTime,
          ref: docRef(col, id),
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
        docMetadata[path] = { updateTime: makeTimestamp(versionCounter++) };
      }),
      update: vi.fn(async (data: any, precondition?: any) => {
        if (!savedDocs[path]) throw new Error(`Document ${path} does not exist`);
        if (precondition?.lastUpdateTime && docMetadata[path]?.updateTime) {
          if (!docMetadata[path].updateTime.isEqual(precondition.lastUpdateTime)) {
            throw new Error("FAILED_PRECONDITION: The precondition on the document was not met.");
          }
        }
        savedDocs[path] = { ...savedDocs[path], ...data };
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
      where: (field: string, _op: string, val: any) => ({
        limit: () => ({
          get: async () => {
            const matched = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => {
                const id = p.slice(col.length + 1);
                return {
                  id,
                  ref: docRef(col, id),
                  exists: true,
                  data: () => JSON.parse(JSON.stringify(data)),
                  updateTime: docMetadata[p]?.updateTime,
                };
              })
              .filter((d) => d.data()[field] === val);
            return { docs: matched, empty: matched.length === 0 };
          },
        }),
        get: async () => {
          const matched = Object.entries(savedDocs)
            .filter(([p]) => p.startsWith(`${col}/`))
            .map(([p, data]) => {
              const id = p.slice(col.length + 1);
              return {
                id,
                ref: docRef(col, id),
                exists: true,
                data: () => JSON.parse(JSON.stringify(data)),
                updateTime: docMetadata[p]?.updateTime,
              };
            })
            .filter((d) => d.data()[field] === val);
          return { docs: matched, empty: matched.length === 0 };
        },
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: async (ref: any, data: any, precondition?: any) =>
          ref.update(data, precondition),
        delete: async (ref: any) => ref.delete(),
      })
    ),
  };

  const findBranchOutcomeMock = vi.fn();
  return { mockDb, savedDocs, docMetadata, setMockDoc, findBranchOutcomeMock };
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

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => {}),
}));

vi.mock("../src/modules/branches/branchSecrets", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/modules/branches/branchSecrets")>();
  return {
    ...actual,
    findBranchIdByPetpoojaStoreIdOutcome: findBranchOutcomeMock,
  };
});

import {
  handlePetpoojaStockWebhook,
  stockWebhookReply,
  PETPOOJA_STOCK_FAILED,
} from "../src/modules/petpooja/item86ingSync";

const REST = "res_outlet_1";
const BRANCH = "branch_1";
const ITEM_ID = "30791";

function seedProduct(itemId = ITEM_ID) {
  setMockDoc(`products/prod_${BRANCH}_${itemId}`, {
    id: `prod_${BRANCH}_${itemId}`,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    inStock: true,
    isAvailable: true,
    available: true,
    stockVersion: 1,
  });
}

function unmatchedDocs() {
  return Object.keys(savedDocs)
    .filter((p) => p.startsWith("unmatched_petpooja_stock/"))
    .map((p) => savedDocs[p]);
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  for (const key of Object.keys(docMetadata)) delete docMetadata[key];
  findBranchOutcomeMock.mockReset();
  vi.clearAllMocks();
});

describe("Petpooja stock webhook — outcome-aware branch resolution", () => {
  it("returns retryable (HTTP 503) when the branch lookup is temporarily unavailable, without parking or mutating stock", async () => {
    seedProduct();
    findBranchOutcomeMock.mockResolvedValue({
      status: "unavailable",
      failures: [
        { kind: "canonical_read_failed", collection: "branch_secrets", code: "UNAVAILABLE" },
      ],
      code: "UNAVAILABLE",
      collection: "branch_secrets",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: [ITEM_ID] },
      { authenticated: true }
    );

    expect(result.outcome).toBe("retry");
    expect(result.retryable).toBe(true);
    expect(result.reason).toMatch(/unavailable/i);
    expect(stockWebhookReply(result)).toEqual({
      httpStatus: 503,
      body: PETPOOJA_STOCK_FAILED,
    });
    expect(savedDocs[`products/prod_${BRANCH}_${ITEM_ID}`]).toMatchObject({
      inStock: true,
      isAvailable: true,
      available: true,
    });
    expect(unmatchedDocs()).toHaveLength(0);
    warn.mockRestore();
  });

  it("returns retryable (HTTP 503) for an addon toggle when the branch lookup is unavailable", async () => {
    findBranchOutcomeMock.mockResolvedValue({
      status: "unavailable",
      failures: [
        { kind: "canonical_read_failed", collection: "branch_secrets", code: "UNAVAILABLE" },
      ],
      code: "UNAVAILABLE",
      collection: "branch_secrets",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "addon", inStock: false, itemID: ["opt_1"] },
      { authenticated: true }
    );

    expect(result.outcome).toBe("retry");
    expect(result.retryable).toBe(true);
    expect(stockWebhookReply(result).httpStatus).toBe(503);
    expect(unmatchedDocs()).toHaveLength(0);
    warn.mockRestore();
  });

  it("parks a definitive not_found outlet for review without throwing or retrying", async () => {
    findBranchOutcomeMock.mockResolvedValue({ status: "not_found" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: [ITEM_ID] },
      { authenticated: true }
    );

    expect(result.outcome).toBe("ignored");
    expect(result.retryable).toBe(false);
    const parked = unmatchedDocs();
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ branchId: null, itemId: ITEM_ID, inStock: false });
    expect(parked[0].reason).toMatch(/did not resolve to a linked branch/);
    warn.mockRestore();
  });

  it("parks an ambiguous outlet binding for review without throwing or guessing", async () => {
    findBranchOutcomeMock.mockResolvedValue({
      status: "ambiguous",
      branchIds: ["branch_1", "branch_2"],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: true, itemID: [ITEM_ID] },
      { authenticated: true }
    );

    expect(result.outcome).toBe("ignored");
    expect(result.retryable).toBe(false);
    const parked = unmatchedDocs();
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ branchId: null, itemId: ITEM_ID, inStock: true });
    expect(parked[0].reason).toMatch(/ambiguous outlet binding/);
    warn.mockRestore();
  });

  it("applies the toggle when the branch lookup resolves to a linked branch", async () => {
    seedProduct();
    findBranchOutcomeMock.mockResolvedValue({ status: "found", branchId: BRANCH });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: [ITEM_ID] },
      { authenticated: true }
    );

    expect(result).toEqual({ outcome: "applied", retryable: false });
    expect(findBranchOutcomeMock).toHaveBeenCalledWith(REST);
    expect(savedDocs[`products/prod_${BRANCH}_${ITEM_ID}`]).toMatchObject({
      inStock: false,
      isAvailable: false,
      available: false,
    });
    expect(unmatchedDocs()).toHaveLength(0);
    warn.mockRestore();
  });
});
