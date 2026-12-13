import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * P1/P2: the pending-divergence fence must block ONLY the resurrecting
 * direction. An explicit vendor `in_stock=0` always writes (a dropped 0 left
 * an 86'd SKU orderable), while an explicit `in_stock=1` stays fenced until
 * the divergence clears — including when the divergence load itself fails.
 * Rest ids are normalised through the canonical extractor everywhere, so
 * unknown/padded/non-string aliases cannot shadow a usable outlet id.
 */
const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { failDivergenceLoad: false };
  let autoId = 0;
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const refs = new Map<string, any>();
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    const cached = refs.get(path);
    if (cached) return cached;
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
    refs.set(path, ref);
    return ref;
  };

  const query = (col: string): any => ({
    where: () => query(col),
    orderBy: () => query(col),
    limit: () => query(col),
    startAfter: () => query(col),
    get: vi.fn(async () => {
      if (col === "pos_sync_divergences" && state.failDivergenceLoad) {
        throw new Error("divergence read boom");
      }
      const docs = Object.keys(savedDocs)
        .filter((p) => p.startsWith(`${col}/`))
        .sort()
        .map((p) => {
          const id = p.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => clone(savedDocs[p]) };
        });
      return { empty: docs.length === 0, docs };
    }),
  });

  const mockDb: any = {
    collection: (col: string) => ({
      ...query(col),
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
    }),
    batch: () => {
      const pending: Array<{ path: string; data: any; ref: any; opts: any }> = [];
      return {
        set: vi.fn((ref: any, data: any, opts?: any) => {
          pending.push({ path: ref.path, data, ref, opts });
        }),
        commit: vi.fn(async () => {
          for (const p of pending) await p.ref.set(p.data, p.opts);
          pending.length = 0;
        }),
      };
    },
    getAll: vi.fn(async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get()))),
  };

  return { mockDb, savedDocs, state };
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

import { syncPetpoojaMenu, extractMenuRestId } from "../src/modules/petpooja/menuSyncWebhook";
import { config } from "../src/config/env";

const BRANCH = "demo";
const product = (itemId: string) => savedDocs[`products/prod_${BRANCH}_${itemId}`];
const latestSyncLog = () =>
  Object.keys(savedDocs)
    .filter((p) => p.startsWith("petpooja_sync_logs/"))
    .map((p) => savedDocs[p])
    .at(-1);

function seedProduct(itemId: string, data: Record<string, any>) {
  savedDocs[`products/prod_${BRANCH}_${itemId}`] = {
    id: `prod_${BRANCH}_${itemId}`,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    ...data,
  };
}

function seedDivergence(itemId: string) {
  savedDocs[`pos_sync_divergences/${BRANCH}_${itemId}`] = {
    branchId: BRANCH,
    itemId,
    productId: `prod_${BRANCH}_${itemId}`,
    wantInStock: false,
    attempts: 0,
    lastError: "petpooja 503",
  };
}

const feed = (inStock: string | number) => ({
  success: "1",
  categories: [{ categoryid: "cat1", categoryname: "Burgers" }],
  items: [
    {
      itemid: "1001",
      itemname: "Item 1001",
      price: 100,
      itemcategoryname: "Burgers",
      itemcategoryid: "cat1",
      in_stock: inStock,
      item_attributeid: "1",
    },
  ],
});

let prevMock: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  state.failDivergenceLoad = false;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = true;
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "31z58ciw0h" };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
});

describe("pending-divergence fence — only explicit 1 is fenced", () => {
  it("writes an explicit in_stock=0 for a diverged item", async () => {
    seedProduct("1001", { inStock: true, isAvailable: true, available: true });
    seedDivergence("1001");
    await syncPetpoojaMenu(BRANCH, undefined, feed("0"));
    expect(product("1001")).toMatchObject({ inStock: false, isAvailable: false, available: false });
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceLoadFailed: false,
      pendingPosDivergencePreservedCount: 0,
      stockStateUnverifiedCount: 0,
    });
  });

  it("writes an explicit in_stock=0 when the divergence load fails", async () => {
    seedProduct("1001", { inStock: true, isAvailable: true, available: true });
    state.failDivergenceLoad = true;
    await syncPetpoojaMenu(BRANCH, undefined, feed(0));
    expect(product("1001")).toMatchObject({ inStock: false, isAvailable: false, available: false });
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceLoadFailed: true,
      pendingPosDivergencePreservedCount: 0,
    });
  });

  it("still fences an explicit in_stock=1 for a diverged item", async () => {
    seedProduct("1001", { inStock: false, isAvailable: false, available: false });
    seedDivergence("1001");
    await syncPetpoojaMenu(BRANCH, undefined, feed("1"));
    expect(product("1001").inStock).toBe(false);
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergencePreservedCount: 1,
      stockStateUnverifiedCount: 1,
    });
  });

  it("still fences an explicit in_stock=1 when the divergence load fails", async () => {
    seedProduct("1001", { inStock: false, isAvailable: false, available: false });
    state.failDivergenceLoad = true;
    await syncPetpoojaMenu(BRANCH, undefined, feed(1));
    expect(product("1001").inStock).toBe(false);
    expect(latestSyncLog()).toMatchObject({ pendingPosDivergenceLoadFailed: true });
  });
});

describe("canonical rest-id normalisation", () => {
  it("reads nested canonical aliases via the extractor (rest_id is no longer ignored)", () => {
    expect(extractMenuRestId({ restaurants: [{ details: { rest_id: "canonical_code" } }] })).toBe(
      "canonical_code"
    );
  });

  it("refuses conflicting canonical aliases on one nested object instead of letting restID shadow rest_id", () => {
    expect(
      extractMenuRestId({ restaurants: [{ details: { rest_id: "canonical_code", restID: "alias_code" } }] })
    ).toBeNull();
  });

  it("normalises a numeric nested restID through the canonical extractor", () => {
    expect(extractMenuRestId({ restaurants: [{ details: { restID: 5439 } }] })).toBe("5439");
  });

  it("keeps sharing-code precedence over canonical aliases", () => {
    expect(
      extractMenuRestId({
        restaurants: [{ details: { menusharingcode: "share_code", restID: "alias_code" } }],
      })
    ).toBe("share_code");
  });

  it("never lets a whitespace-only stored outlet id shadow the branch fallback", async () => {
    savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "   " };
    await syncPetpoojaMenu(BRANCH, undefined, feed("1"));
    expect(product("1001").restId).toBe(BRANCH);
  });

  it("stringifies a numeric stored outlet id through the canonical normaliser", async () => {
    savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: 5439 };
    await syncPetpoojaMenu(BRANCH, undefined, feed("1"));
    expect(product("1001").restId).toBe("5439");
  });
});
