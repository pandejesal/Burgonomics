import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * A `lastUpdateTime` precondition fails at transaction COMMIT, not inside
 * `tx.update`. The outer catch must map that FAILED_PRECONDITION (code 9)
 * to `stale_conflict`: inbound parks + asks redelivery, outbound re-asserts
 * the current local availability to the POS instead of skipping it.
 */
const { mockDb, savedDocs, docMetadata, writeLog, setMockDoc, control } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docMetadata: Record<string, { updateTime: any }> = {};
  const writeLog: string[] = [];
  const control = { failProductUpdateCommits: 0 };
  let versionCounter = 100;
  let autoId = 0;

  const makeTimestamp = (v: number) => ({
    seconds: Math.floor(v),
    nanoseconds: 0,
    toMillis: () => v * 1000,
    isEqual: (other: any) =>
      other && typeof other.toMillis === "function" && other.toMillis() === v * 1000,
  });
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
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
        const dataSnapshot = exists ? clone(savedDocs[path]) : undefined;
        return {
          id,
          exists,
          data: () => clone(dataSnapshot),
          updateTime: docMetadata[path]?.updateTime,
          ref: docRef(col, id),
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        writeLog.push(`set ${path}`);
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
        writeLog.push(`update ${path}`);
        savedDocs[path] = { ...savedDocs[path], ...data };
        docMetadata[path] = { updateTime: makeTimestamp(versionCounter++) };
      }),
    };
  };

  const makeQuery = (col: string) => {
    const filters: Array<{ field: string; val: any }> = [];
    let limitN: number | undefined;
    let afterPath: string | null = null;
    const query: any = {
      where: (field: string, _op: string, val: any) => {
        filters.push({ field, val });
        return query;
      },
      orderBy: () => query,
      limit: (n: number) => {
        limitN = n;
        return query;
      },
      startAfter: (doc: any) => {
        afterPath = doc?.ref?.path || (doc?.id ? `${col}/${doc.id}` : null);
        return query;
      },
      get: vi.fn(async () => {
        let paths = Object.keys(savedDocs)
          .filter((p) => p.startsWith(`${col}/`))
          .sort();
        if (afterPath) paths = paths.filter((p) => p > afterPath!);
        let docs = paths.map((p) => {
          const id = p.slice(col.length + 1);
          return {
            id,
            ref: docRef(col, id),
            exists: true,
            data: () => clone(savedDocs[p]),
            updateTime: docMetadata[p]?.updateTime,
          };
        });
        for (const { field, val } of filters) {
          docs = docs.filter((d) => d.data()[field] === val);
        }
        if (limitN !== undefined) docs = docs.slice(0, limitN);
        return { docs, empty: docs.length === 0 };
      }),
    };
    return query;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
      where: (field: string, op: string, val: any) => makeQuery(col).where(field, op, val),
      orderBy: () => makeQuery(col),
      limit: (n: number) => makeQuery(col).limit(n),
      get: () => makeQuery(col).get(),
    }),
    batch: () => {
      const pending: Array<{ ref: any; data: any; opts: any }> = [];
      return {
        set: vi.fn((ref: any, data: any, opts?: any) => {
          pending.push({ ref, data, opts });
        }),
        commit: vi.fn(async () => {
          for (const p of pending) await p.ref.set(p.data, p.opts);
          pending.length = 0;
        }),
      };
    },
    getAll: vi.fn(async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get()))),
    // Real Firestore semantics: tx.update only queues; the precondition is
    // judged at COMMIT. `control.failProductUpdateCommits` makes the next
    // product-update commit throw code 9 instead of applying.
    runTransaction: vi.fn(async (fn: any) => {
      const pending: Array<() => Promise<void>> = [];
      let productUpdate = false;
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          pending.push(() => ref.set(data, opts));
        },
        update: (ref: any, data: any, precondition?: any) => {
          if (ref.path?.startsWith("products/")) productUpdate = true;
          pending.push(() => ref.update(data, precondition));
        },
      };
      const result = await fn(tx);
      if (productUpdate && control.failProductUpdateCommits > 0) {
        control.failProductUpdateCommits--;
        throw Object.assign(new Error("9 FAILED_PRECONDITION: the precondition on the document was not met"), {
          code: 9,
        });
      }
      for (const op of pending) await op();
      return result;
    }),
  };
  return { mockDb, savedDocs, docMetadata, writeLog, setMockDoc, control };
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

import {
  handlePetpoojaStockWebhook,
  pushItemStockToPetpooja,
} from "../src/modules/petpooja/item86ingSync";
import { config } from "../src/config/env";

const BRANCH = "branch_ahmedabad_1";
const REST = "res_ahm_01";
const productPath = (itemId: string) => `products/prod_${BRANCH}_${itemId}`;
const fetchMock = vi.fn();
let prevMock = false;
let prevStockPush = false;
let prevStockUrl = "";

function seedProduct(itemId: string) {
  setMockDoc(productPath(itemId), {
    id: `prod_${BRANCH}_${itemId}`,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    inStock: true,
    isAvailable: true,
    available: true,
    stockVersion: 3,
  });
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  for (const key of Object.keys(docMetadata)) delete docMetadata[key];
  writeLog.length = 0;
  control.failProductUpdateCommits = 0;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  // This suite pins the ENABLED outbound path; stock push is vendor-managed
  // and OFF by default (PETPOOJA_STOCK_PUSH_ENABLED).
  prevStockPush = config.petpooja.stockPushEnabled;
  prevStockUrl = config.petpooja.stockUrl;
  config.petpooja.stockPushEnabled = true;
  config.petpooja.stockUrl = "https://pos.example.test/V1/stock";
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ success: "1", message: "Item status updated successfully" }),
  });
  vi.stubGlobal("fetch", fetchMock);
  setMockDoc(`branches/${BRANCH}`, { id: BRANCH, name: "Ahmedabad Main", petpoojaStoreId: REST });
  setMockDoc(`branch_secrets/${BRANCH}`, { petpoojaStoreId: REST });
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  config.petpooja.stockPushEnabled = prevStockPush;
  config.petpooja.stockUrl = prevStockUrl;
  vi.unstubAllGlobals();
});

describe("commit-time FAILED_PRECONDITION → stale_conflict", () => {
  it("outbound push: re-asserts current availability to the POS", async () => {
    seedProduct("4001");
    control.failProductUpdateCommits = 1;

    const res = await pushItemStockToPetpooja(BRANCH, "4001", false);

    expect(res).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    // Local state stayed available (ACK commit failed), so the re-assert
    // must send in_stock=1, not the stale false from the first send.
    expect(secondBody.in_stock).toBe(1);
  });

  it("inbound webhook: parks for review and answers retryable", async () => {
    seedProduct("4002");
    control.failProductUpdateCommits = 1;

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: ["4002"] },
      { authenticated: true },
    );

    expect(result.outcome).toBe("retry");
    expect(result.retryable).toBe(true);
    expect(result.reason).toContain("concurrent stock update");
    const parked = Object.entries(savedDocs).find(
      ([p]) => p.startsWith("unmatched_petpooja_stock/"),
    );
    expect(parked?.[1].reason).toBe("concurrent stock update");
    expect(savedDocs[productPath("4002")].inStock).toBe(true);
  });
});
