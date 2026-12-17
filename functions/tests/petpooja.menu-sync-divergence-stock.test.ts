import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * #16: the pending-divergence fence is directional against the row's WANT,
 * and only runs when outbound stock push is enabled (`stockPushEnabled`).
 *  - want=false fences a stale vendor `1` (would resurrect a staff 86);
 *  - want=true fences a stale vendor `0` (would undo a staff re-list);
 *  - a verdict AGREEING with the want writes normally;
 *  - a FAILED divergence load fences both explicit directions (fail-closed);
 *  - vendor-managed mode (`stockPushEnabled` off) never loads or fences.
 * Rest ids are normalised through the canonical extractor everywhere, so
 * unknown/padded/non-string aliases cannot shadow a usable outlet id.
 */
const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { failDivergenceLoad: false, useTx: false, failTx: false };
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
    // Default: a no-callback shim (the historical shape this harness pinned —
    // the lease bypasses and guarded writes fall back to batch). `state.useTx`
    // upgrades to a real transactional surface for the #10 lease integration
    // tests; `state.failTx` faults the store (fail-closed lease check).
    runTransaction: vi.fn(async (fn: any) => {
      if (state.failTx) throw new Error("lease store unavailable");
      if (!state.useTx) return undefined;
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        delete: async (ref: any) => {
          delete savedDocs[ref.path];
        },
      });
    }),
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

import {
  syncPetpoojaMenu,
  extractMenuRestId,
  menuSyncFailureStatus,
} from "../src/modules/petpooja/menuSyncWebhook";
import { MenuSyncBusyError, MenuSyncLeaseUnavailableError } from "../src/modules/petpooja/menuSyncLease";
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

function seedDivergence(itemId: string, wantInStock = false) {
  savedDocs[`pos_sync_divergences/${BRANCH}_${itemId}`] = {
    branchId: BRANCH,
    itemId,
    productId: `prod_${BRANCH}_${itemId}`,
    wantInStock,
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
let prevStockPushEnabled: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  state.failDivergenceLoad = false;
  state.useTx = false;
  state.failTx = false;
  prevMock = config.mock.petpoojaPos;
  prevStockPushEnabled = config.petpooja.stockPushEnabled;
  config.mock.petpoojaPos = true;
  // The fence only exists when outbound stock push is enabled (#16); the
  // vendor-managed skip is covered by its own test below.
  config.petpooja.stockPushEnabled = true;
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "31z58ciw0h" };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  config.petpooja.stockPushEnabled = prevStockPushEnabled;
});

describe("pending-divergence fence — directional against the want (#16)", () => {
  it("writes an explicit in_stock=0 that AGREES with a want=false divergence", async () => {
    seedProduct("1001", { inStock: true, isAvailable: true, available: true });
    seedDivergence("1001", false);
    await syncPetpoojaMenu(BRANCH, undefined, feed("0"));
    expect(product("1001")).toMatchObject({ inStock: false, isAvailable: false, available: false });
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceLoadFailed: false,
      pendingPosDivergencePreservedCount: 0,
      stockStateUnverifiedCount: 0,
    });
  });

  it("fences an explicit in_stock=0 when the divergence load fails (fail-closed both ways)", async () => {
    seedProduct("1001", { inStock: true, isAvailable: true, available: true });
    state.failDivergenceLoad = true;
    await syncPetpoojaMenu(BRANCH, undefined, feed(0));
    // No want map could be read, so no explicit verdict is trusted this run:
    // local stock is preserved rather than risking either direction.
    expect(product("1001")).toMatchObject({ inStock: true, isAvailable: true, available: true });
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceLoadFailed: true,
      pendingPosDivergencePreservedCount: 1,
    });
  });

  it("fences an explicit in_stock=0 against a want=true divergence (staff re-list survives)", async () => {
    seedProduct("1001", { inStock: true, isAvailable: true, available: true });
    seedDivergence("1001", true);
    await syncPetpoojaMenu(BRANCH, undefined, feed("0"));
    expect(product("1001")).toMatchObject({ inStock: true, isAvailable: true, available: true });
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceLoadFailed: false,
      pendingPosDivergencePreservedCount: 1,
      stockStateUnverifiedCount: 1,
    });
  });

  it("vendor-managed mode (stock push disabled) never loads or fences", async () => {
    config.petpooja.stockPushEnabled = false;
    seedProduct("1001", { inStock: false, isAvailable: false, available: false });
    seedDivergence("1001", false);
    // Even a divergence store that would throw is never consulted.
    state.failDivergenceLoad = true;
    await syncPetpoojaMenu(BRANCH, undefined, feed("1"));
    expect(product("1001").inStock).toBe(true);
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceCount: 0,
      pendingPosDivergenceLoadFailed: false,
      pendingPosDivergencePreservedCount: 0,
      pendingPosDivergenceStockPushEnabled: false,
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

describe("#10 lease refusals on the vendor PUSH route map to retryable 503", () => {
  // Vendor retry semantics for a 503 are UNCONFIRMED (Petpooja may never
  // redeliver); the deliberate fail-closed choice is 503 + audit over racing
  // a concurrent ingest — the next hourly pull recovers a dropped push.
  // The manual staff route maps busy to a typed 409 instead (index.ts).
  it("maps busy and lease-unavailable to 503 (not the generic 400)", () => {
    expect(menuSyncFailureStatus(new MenuSyncBusyError(BRANCH))).toBe(503);
    expect(menuSyncFailureStatus(new MenuSyncLeaseUnavailableError(BRANCH, new Error("store down")))).toBe(503);
    expect(menuSyncFailureStatus(Object.assign(new Error("vendor down"), { vendorRefusal: true }))).toBe(503);
    expect(menuSyncFailureStatus(new Error("Missing rest_id"))).toBe(400);
  });
});

describe("#10 per-branch lease around syncPetpoojaMenu (integration)", () => {
  const leasePath = `scheduler_locks/petpooja_menu_sync_${BRANCH}`;

  it("refuses the sync with the typed busy error while a live lease is held", async () => {
    state.useTx = true;
    seedProduct("1001", { inStock: true });
    savedDocs[leasePath] = {
      owner: "another-sync",
      claimedAtMs: Date.now(),
      ttlMs: 900_000,
      branchId: BRANCH,
    };
    await expect(syncPetpoojaMenu(BRANCH, undefined, feed("1"))).rejects.toBeInstanceOf(
      MenuSyncBusyError,
    );
    // Nothing was ingested and the holder's lease is untouched.
    expect(product("1001").inStock).toBe(true);
    expect(savedDocs[leasePath].owner).toBe("another-sync");
  });

  it("fails closed (typed unavailable) when the lease store faults", async () => {
    state.failTx = true;
    await expect(syncPetpoojaMenu(BRANCH, undefined, feed("1"))).rejects.toBeInstanceOf(
      MenuSyncLeaseUnavailableError,
    );
    expect(product("1001")).toBeUndefined();
  });

  it("releases its own lease in a finally when the sync succeeds", async () => {
    state.useTx = true;
    await syncPetpoojaMenu(BRANCH, undefined, feed("1"));
    expect(product("1001").inStock).toBe(true);
    // Released (deleted, or liveness cleared) — the branch is syncable again.
    const lease = savedDocs[leasePath];
    expect(lease === undefined || lease.claimedAtMs === 0 || !lease.owner).toBe(true);
    // A follow-up sync is not refused by our own stale lease.
    await expect(syncPetpoojaMenu(BRANCH, undefined, feed("1"))).resolves.toBeTruthy();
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
