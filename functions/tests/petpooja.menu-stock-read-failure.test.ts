import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * F4 (session 20261129, third-verifier CONFIRMED): a FAILED current-stock read
 * must never relist an 86'd item.
 *
 * `loadCurrentStock()` degrades to an empty map when the read throws, and
 * `resolvePushStock("keep", price, undefined)` then answers "sellable" for every
 * Do-Not-Track ("2") / unknown-encoding item. The batch write carries
 * `inStock: true` with `merge: true`, so a transient Firestore read failure
 * overwrites a staff 86 - the exact opposite of what 86-ing is for.
 *
 * The safe direction when the state could not be read is to write NO stock
 * verdict for keep/unknown items: `merge: true` then preserves whatever the doc
 * already says, and a fresh doc is sellable exactly as before (a missing
 * `inStock` is sellable by contract - see customer menuService 190-201).
 * The vendor's explicit `1` / `0` still write true / false; they do not depend
 * on the previous state at all.
 */

const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { failStockRead: false };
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
      // The one read this file is about: the pre-run stock load.
      if (col === "products" && state.failStockRead) {
        throw new Error("UNAVAILABLE: Firestore read timed out");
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
      const pending: Array<{ data: any; ref: any; opts: any }> = [];
      return {
        set: vi.fn((ref: any, data: any, opts?: any) => {
          pending.push({ data, ref, opts });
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

import { syncPetpoojaMenu } from "../src/modules/petpooja/menuSyncWebhook";
import { config } from "../src/config/env";

const REAL_PUSH = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/petpooja-menupush-sample.json"), "utf8")
);
const BRANCH = "demo";
const ITEM_A = String(REAL_PUSH.items[0].itemid);
const ITEM_B = String(REAL_PUSH.items[1].itemid);

const syncLogs = () =>
  Object.keys(savedDocs)
    .filter((p) => p.startsWith("petpooja_sync_logs/"))
    .map((p) => savedDocs[p]);
const latestSyncLog = () => syncLogs()[syncLogs().length - 1];
const product = (itemId: string) => savedDocs[`products/prod_${BRANCH}_${itemId}`];

function seedProduct(itemId: string, data: Record<string, any>) {
  savedDocs[`products/prod_${BRANCH}_${itemId}`] = {
    id: `prod_${BRANCH}_${itemId}`,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    inStock: true,
    ...data,
  };
}

function pushWith(stockByItemId: Record<string, any>) {
  const body = JSON.parse(JSON.stringify(REAL_PUSH));
  for (const item of body.items) {
    if (Object.prototype.hasOwnProperty.call(stockByItemId, String(item.itemid))) {
      item.in_stock = stockByItemId[String(item.itemid)];
    }
  }
  return body;
}

let prevMock: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  state.failStockRead = false;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = true;
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "31z58ciw0h" };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  state.failStockRead = false;
  vi.restoreAllMocks();
});

describe("Push Menu stock read failure (F4)", () => {
  it("an 86'd item stays 86'd when the current-stock read fails during a Do-Not-Track push", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    seedProduct(ITEM_A, { inStock: false, manuallySoldOut: true });
    seedProduct(ITEM_B, { inStock: true });
    state.failStockRead = true;

    await syncPetpoojaMenu(BRANCH, undefined, pushWith({ [ITEM_A]: "2", [ITEM_B]: "2" }));

    // The read failed, so there is no state to compare against: no stock verdict
    // may be written, and the merge keeps the staff 86 exactly as it was.
    expect(product(ITEM_A).inStock).toBe(false);
    expect(product(ITEM_B).inStock).toBe(true);
    // The degraded run is reported, not silent — and readiness must not go
    // green on unverified keep verdicts.
    expect(latestSyncLog()).toMatchObject({
      existingStockReadFailed: true,
      catalogueReady: false,
      availabilityWarning: "STOCK_STATE_UNVERIFIED",
      stockStateUnverifiedCount: 2,
    });
    expect(warn).toHaveBeenCalled();
  });

  it("a dark catalogue with a failed read reports unverified readiness, never green", async () => {
    seedProduct(ITEM_A, { inStock: false, manuallySoldOut: true });
    seedProduct(ITEM_B, { inStock: false, manuallySoldOut: true });
    state.failStockRead = true;

    await syncPetpoojaMenu(BRANCH, undefined, pushWith({ [ITEM_A]: "2", [ITEM_B]: "2" }));

    expect(product(ITEM_A).inStock).toBe(false);
    expect(product(ITEM_B).inStock).toBe(false);
    expect(latestSyncLog()).toMatchObject({
      catalogueReady: false,
      availabilityWarning: "STOCK_STATE_UNVERIFIED",
      stockStateUnverifiedCount: 2,
    });
  });

  it("trusted-dark plus an unverified keep is unverified, not NO_ITEMS_IN_STOCK", async () => {
    seedProduct(ITEM_A, { inStock: true });
    seedProduct(ITEM_B, { inStock: true });
    state.failStockRead = true;

    await syncPetpoojaMenu(BRANCH, undefined, pushWith({ [ITEM_A]: "0", [ITEM_B]: "2" }));

    expect(latestSyncLog()).toMatchObject({
      catalogueReady: false,
      availabilityWarning: "STOCK_STATE_UNVERIFIED",
      stockStateUnverifiedCount: 1,
    });
  });

  it("a trusted explicit in-stock item still makes the catalogue ready despite an unverified keep", async () => {
    seedProduct(ITEM_A, { inStock: false });
    seedProduct(ITEM_B, { inStock: false });
    state.failStockRead = true;

    await syncPetpoojaMenu(BRANCH, undefined, pushWith({ [ITEM_A]: "1", [ITEM_B]: "2" }));

    expect(product(ITEM_A).inStock).toBe(true);
    expect(latestSyncLog()).toMatchObject({
      catalogueReady: true,
      availabilityWarning: null,
      stockStateUnverifiedCount: 1,
    });
  });

  it("a failed read still lets the vendor's explicit 1 / 0 decide", async () => {
    seedProduct(ITEM_A, { inStock: false });
    seedProduct(ITEM_B, { inStock: true });
    state.failStockRead = true;

    await syncPetpoojaMenu(BRANCH, undefined, pushWith({ [ITEM_A]: "1", [ITEM_B]: "0" }));

    expect(product(ITEM_A).inStock).toBe(true);
    expect(product(ITEM_B).inStock).toBe(false);
  });

  it("with the read healthy, Do-Not-Track still keeps the current state (no regression)", async () => {
    seedProduct(ITEM_A, { inStock: false, manuallySoldOut: true });
    seedProduct(ITEM_B, { inStock: true });

    await syncPetpoojaMenu(BRANCH, undefined, pushWith({ [ITEM_A]: "2", [ITEM_B]: "2" }));

    expect(product(ITEM_A).inStock).toBe(false);
    expect(product(ITEM_B).inStock).toBe(true);
    expect(latestSyncLog()).toMatchObject({
      existingStockReadFailed: false,
      catalogueReady: true,
      availabilityWarning: null,
    });
  });

  it("unsupported variation-scoped add-on writes fail-closed inStock:false even when the pre-run read failed on a keep flag", async () => {
    seedProduct(ITEM_A, { inStock: true, isAvailable: true, available: true });
    seedProduct(ITEM_B, { inStock: true, isAvailable: true, available: true });
    state.failStockRead = true;
    const body = pushWith({ [ITEM_A]: "2", [ITEM_B]: "2" });
    const item = body.items.find((i: any) => String(i.itemid) === ITEM_A);
    item.itemallowvariation = "1";
    // Active variations disagree on their add-on contract → scoped add-on
    // contract is unsupported (fail-closed), but the variations themselves are
    // usable so this is NOT `customizationCensus.forceItemUnsellable`.
    item.variation = [
      {
        id: "var_1",
        variationid: "14178",
        name: "Full",
        groupname: "Customisation",
        price: "199.00",
        active: "1",
        addon: [
          {
            addon_group_id: "17259",
            addon_item_selection_min: "1",
            addon_item_selection_max: "1",
          },
        ],
      },
      {
        id: "var_2",
        variationid: "14179",
        name: "Half",
        groupname: "Customisation",
        price: "149.00",
        active: "1",
        addon: [],
      },
    ];

    await syncPetpoojaMenu(BRANCH, undefined, body);

    // The read failed, so ITEM_B (keep) stays unverified; ITEM_A's fail-closed
    // contract verdict must still be written instead of being dropped and
    // leaving the existing doc orderable.
    expect(product(ITEM_A)).toMatchObject({
      inStock: false,
      isAvailable: false,
      available: false,
    });
    expect(product(ITEM_A).customizations).toBeUndefined();
    expect(latestSyncLog()).toMatchObject({
      existingStockReadFailed: true,
      itemsWithUnsupportedVariationScopedAddons: 1,
      stockStateUnverifiedCount: 1,
      catalogueReady: false,
      availabilityWarning: "STOCK_STATE_UNVERIFIED",
    });
  });
});
