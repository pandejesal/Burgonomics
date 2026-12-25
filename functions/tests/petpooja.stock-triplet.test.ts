import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Stock triplet (`inStock` / `isAvailable` / `available`) — every POS stock
 * writer must write all three together, and idempotence/fence comparisons
 * must compare all three.
 *
 * The Partner app ANDs the flags (`inStock === true && isAvailable !== false
 * && available !== false`), so a POS re-list that wrote only
 * `inStock: true` could never undo a staff 86 recorded as
 * `isAvailable: false` / `available: false` — the item stayed dark in the
 * Partner UI while every server path read it as in stock. Symmetrically a
 * POS 86 that left a sibling `true` was only dark by accident of `inStock`.
 *
 * Addon toggles (`type: "addon"`) name add-on ids, which live inside a
 * product's customizations — never as `products/*` docs — so neither the
 * stock webhook nor a menu feed row may write a product doc for one.
 */
const { mockDb, savedDocs, docMetadata, writeLog, setMockDoc } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docMetadata: Record<string, { updateTime: any }> = {};
  const writeLog: string[] = [];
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
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: async (ref: any, data: any, precondition?: any) =>
          ref.update(data, precondition),
      })
    ),
  };
  return { mockDb, savedDocs, docMetadata, writeLog, setMockDoc };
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
import { syncPetpoojaMenu } from "../src/modules/petpooja/menuSyncWebhook";
import { config } from "../src/config/env";

const BRANCH = "branch_ahmedabad_1";
const REST = "res_ahm_01";
const productPath = (itemId: string) => `products/prod_${BRANCH}_${itemId}`;

function seedProduct(itemId: string, triplet: { inStock: any; isAvailable?: any; available?: any }) {
  setMockDoc(productPath(itemId), {
    id: `prod_${BRANCH}_${itemId}`,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    ...triplet,
  });
}

const tripletOf = (itemId: string) => {
  const doc = savedDocs[productPath(itemId)] || {};
  return { inStock: doc.inStock, isAvailable: doc.isAvailable, available: doc.available };
};

/** A branch product whose add-on group declares `optionId`. */
function seedAddonProduct(
  itemId: string,
  optionId: string,
  isAvailable = true,
  extra: Record<string, any> = {},
) {
  setMockDoc(productPath(itemId), {
    id: `prod_${BRANCH}_${itemId}`,
    branchId: BRANCH,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    inStock: true,
    isAvailable: true,
    available: true,
    stockVersion: 2,
    customizations: [
      {
        id: "17259",
        name: "Soft Drinks",
        kind: "addon",
        minSelections: 0,
        maxSelections: 2,
        posGroupId: 17259,
        options: [
          { id: optionId, name: "Coke", price: 10, isAvailable },
          { id: "other_addon", name: "Fries", price: 20, isAvailable: true },
        ],
      },
    ],
    ...extra,
  });
}

const addonOptions = (itemId: string) =>
  savedDocs[productPath(itemId)]?.customizations?.[0]?.options || [];

const productWrites = (itemId: string) =>
  writeLog.filter((w) => w.includes(productPath(itemId)));

let prevMock = false;
let prevStockPush = false;
let prevStockUrl = "";
const fetchMock = vi.fn();

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  for (const key of Object.keys(docMetadata)) delete docMetadata[key];
  writeLog.length = 0;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  // This suite pins the ENABLED outbound path; stock push is vendor-managed
  // and OFF by default (PETPOOJA_STOCK_PUSH_ENABLED).
  prevStockPush = config.petpooja.stockPushEnabled;
  prevStockUrl = config.petpooja.stockUrl;
  config.petpooja.stockPushEnabled = true;
  config.petpooja.stockUrl = "https://pos.example.test/V1/stock";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);

  setMockDoc(`branches/${BRANCH}`, {
    id: BRANCH,
    name: "Ahmedabad Main",
    petpoojaStoreId: REST,
    active: true,
    acceptingOrdersStatus: "open",
  });
  setMockDoc(`branch_secrets/${BRANCH}`, { petpoojaStoreId: REST });
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  config.petpooja.stockPushEnabled = prevStockPush;
  config.petpooja.stockUrl = prevStockUrl;
  vi.unstubAllGlobals();
});

describe("inbound POS stock webhook — triplet writes", () => {
  it("a POS re-list undoes a staff 86 held only in the sibling flags", async () => {
    seedProduct("30791", { inStock: true, isAvailable: false, available: false });

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: true, itemID: ["30791"] },
      { authenticated: true },
    );

    expect(result.outcome).toBe("applied");
    expect(tripletOf("30791")).toEqual({ inStock: true, isAvailable: true, available: true });
  });

  it("a POS 86 darkens all three flags together", async () => {
    seedProduct("30791", { inStock: true, isAvailable: true, available: true });

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: ["30791"] },
      { authenticated: true },
    );

    expect(result.outcome).toBe("applied");
    expect(tripletOf("30791")).toEqual({ inStock: false, isAvailable: false, available: false });
  });

  it("is idempotent on the triplet: a full replay writes nothing", async () => {
    seedProduct("30791", { inStock: true, isAvailable: true, available: true });
    const payload = { restID: REST, type: "item", inStock: true, itemID: ["30791"] };

    const first = await handlePetpoojaStockWebhook(payload, { authenticated: true });
    expect(first.outcome).toBe("applied");
    expect(productWrites("30791")).toHaveLength(0);

    await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: ["30791"] },
      { authenticated: true },
    );
    const writesAfter86 = productWrites("30791").length;
    expect(writesAfter86).toBeGreaterThan(0);

    const replay = await handlePetpoojaStockWebhook(
      { restID: REST, type: "item", inStock: false, itemID: ["30791"] },
      { authenticated: true },
    );
    expect(replay.outcome).toBe("applied");
    expect(productWrites("30791")).toHaveLength(writesAfter86);
  });

  it("an addon toggle (type=addon) never writes the product doc, even on an id collision", async () => {
    seedProduct("30791", { inStock: true, isAvailable: true, available: true });

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "addon", inStock: false, itemID: ["30791"] },
      { authenticated: true },
    );

    // The addon id is not declared in any product customization, so the toggle
    // is parked for review instead of being applied to the colliding product.
    expect(result.outcome).toBe("ignored");
    expect(result.retryable).toBe(false);
    expect(tripletOf("30791")).toEqual({ inStock: true, isAvailable: true, available: true });
    expect(productWrites("30791")).toEqual([]);
    const parked = Object.entries(savedDocs).find(([path]) =>
      path.startsWith("unmatched_petpooja_stock/"),
    );
    expect(parked?.[1]).toMatchObject({
      branchId: BRANCH,
      itemId: "30791",
      inStock: false,
      status: "needs_review",
    });
    expect(String((parked?.[1] as any)?.reason)).toMatch(/addon option 30791/i);
  });

  it("an addon toggle for an unknown addon id creates no product doc and is parked", async () => {
    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "addon", inStock: true, itemID: ["addon_999"] },
      { authenticated: true },
    );

    expect(result.outcome).toBe("ignored");
    expect(savedDocs[productPath("addon_999")]).toBeUndefined();
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("products/"))).toEqual([]);
    expect(
      Object.values(savedDocs).some(
        (doc: any) =>
          doc?.itemId === "addon_999" && doc?.status === "needs_review",
      ),
    ).toBe(true);
  });

  it("an addon toggle flips isAvailable on every declaring product and bumps the stock fence", async () => {
    seedAddonProduct("5001", "93021");
    seedAddonProduct("5002", "93021");

    const result = await handlePetpoojaStockWebhook(
      { restID: REST, type: "addon", inStock: false, itemID: ["93021"] },
      { authenticated: true },
    );

    expect(result.outcome).toBe("applied");
    for (const itemId of ["5001", "5002"]) {
      expect(addonOptions(itemId)).toEqual([
        { id: "93021", name: "Coke", price: 10, isAvailable: false },
        { id: "other_addon", name: "Fries", price: 20, isAvailable: true },
      ]);
      expect(savedDocs[productPath(itemId)].stockVersion).toBe(3);
      // Only the option moves: the product-level triplet is not the addon's.
      expect(tripletOf(itemId)).toEqual({ inStock: true, isAvailable: true, available: true });
    }
  });

  it("a re-list toggle restores isAvailable and a replay does not bump the version twice", async () => {
    seedAddonProduct("5001", "93021", false);

    const relisted = await handlePetpoojaStockWebhook(
      { restID: REST, type: "addon", inStock: true, itemID: ["93021"] },
      { authenticated: true },
    );
    expect(relisted.outcome).toBe("applied");
    expect(addonOptions("5001")[0].isAvailable).toBe(true);
    expect(savedDocs[productPath("5001")].stockVersion).toBe(3);

    const replay = await handlePetpoojaStockWebhook(
      { restID: REST, type: "addon", inStock: true, itemID: ["93021"] },
      { authenticated: true },
    );
    expect(replay.outcome).toBe("applied");
    expect(savedDocs[productPath("5001")].stockVersion).toBe(3);
  });
});

describe("outbound POS stock push — triplet writes", () => {
  it("writes the triplet on the acknowledged live push", async () => {
    seedProduct("30792", { inStock: true, isAvailable: true, available: true });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", message: "Item status updated successfully" }),
    });

    const res = await pushItemStockToPetpooja(BRANCH, "30792", false);

    expect(res).toBe(true);
    expect(tripletOf("30792")).toEqual({ inStock: false, isAvailable: false, available: false });
  });

  it("refuses a contradictory success status with an explicit negative success", async () => {
    seedProduct("30793", { inStock: true, isAvailable: true, available: true });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: "success", success: "0", message: "Item not found" }),
    });

    const res = await pushItemStockToPetpooja(BRANCH, "30793", false);

    // The body says "success" and "refused" at once. The refusal wins, so the
    // local triplet must not be committed while the POS still has it live.
    expect(res).toBe(false);
    expect(tripletOf("30793")).toEqual({ inStock: true, isAvailable: true, available: true });
  });
});

describe("menu sync — triplet product payload", () => {
  const menuItem = (itemid: string, inStock: any, extra: Record<string, any> = {}) => ({
    itemid,
    itemname: `Item ${itemid}`,
    price: 100,
    itemcategoryid: "cat_1",
    in_stock: inStock,
    ...extra,
  });
  const feed = (items: any[]) => ({ success: "1", categories: [], items });

  beforeEach(() => {
    // Mock mode keeps the delist pass out; this suite is about stock verdicts.
    config.mock.petpoojaPos = true;
  });

  it("vendor `1` re-lists a staff 86 held in the siblings, triplet together", async () => {
    seedProduct("1001", { inStock: true, isAvailable: false, available: false });
    seedProduct("1002", { inStock: false, isAvailable: true, available: true });

    await syncPetpoojaMenu(BRANCH, undefined, feed([menuItem("1001", "1"), menuItem("1002", 1)]));

    expect(tripletOf("1001")).toEqual({ inStock: true, isAvailable: true, available: true });
    expect(tripletOf("1002")).toEqual({ inStock: true, isAvailable: true, available: true });
  });

  it("vendor `0` darkens all three flags together", async () => {
    seedProduct("1001", { inStock: true, isAvailable: true, available: true });

    await syncPetpoojaMenu(BRANCH, undefined, feed([menuItem("1001", "0")]));

    expect(tripletOf("1001")).toEqual({ inStock: false, isAvailable: false, available: false });
  });

  it("a concurrent add-on 86 flip survives the guarded merge (version fence preserves customizations)", async () => {
    seedAddonProduct("5001", "93021");
    const path = productPath("5001");
    const baseRunTransaction = mockDb.runTransaction.getMockImplementation();
    // The add-on toggle COMMITS between the pre-run snapshot and this merge
    // flush: it flips `customizations[].options[].isAvailable` and bumps
    // `stockVersion` precisely to fence the merge (item86ingSync
    // flipAddonAvailability). The guarded write must preserve the whole
    // stock-owned surface, not just the availability triplet.
    //
    // Transaction order in this sync: 1) the menu-sync lease, 2) the guarded
    // product merge below. The flip therefore runs inside the 2nd call,
    // before the merge callback reads its fresh snapshot.
    mockDb.runTransaction
      .mockImplementationOnce(async (fn: any) => baseRunTransaction(fn))
      .mockImplementationOnce(async (fn: any) => {
        const flipped = await handlePetpoojaStockWebhook(
          { restID: REST, type: "addon", inStock: false, itemID: ["93021"] },
          { authenticated: true },
        );
        expect(flipped.outcome).toBe("applied");
        return baseRunTransaction(fn);
      });

    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      categories: [],
      addongroups: [
        {
          addongroupid: "17259",
          addongroup_name: "Soft Drinks",
          addongroupitems: [
            { addonitemid: "93021", addonitem_name: "Coke", addonitem_price: "10", active: "1" },
            { addonitemid: "other_addon", addonitem_name: "Fries", addonitem_price: "20", active: "1" },
          ],
        },
      ],
      items: [
        {
          itemid: "5001",
          itemname: "Item 5001",
          price: 100,
          itemcategoryid: "cat_1",
          // "2" (Do Not Track) forces the pre-run catalogue snapshot, so the
          // merge goes through the guarded transaction (that snapshot is what
          // the version fence compares against).
          in_stock: "2",
          itemallowaddon: "1",
          addon: [
            {
              addon_group_id: "17259",
              addon_item_selection_min: "0",
              addon_item_selection_max: "2",
            },
          ],
        },
      ],
    });

    // The add-on flip is newer than the merge's snapshot: its option stays
    // 86'd and its stock fence is not regressed by the feed's copy.
    expect(addonOptions("5001").find((o: any) => o.id === "93021")?.isAvailable).toBe(false);
    expect(savedDocs[path].stockVersion).toBe(3);
  });

  it("`2` (Do Not Track) keeps the EFFECTIVE state: a sibling-only staff 86 stays dark", async () => {
    seedProduct("1001", { inStock: true, isAvailable: false, available: true });
    seedProduct("1002", { inStock: true, isAvailable: true, available: true });

    await syncPetpoojaMenu(BRANCH, undefined, feed([menuItem("1001", "2"), menuItem("1002", "2")]));

    expect(tripletOf("1001")).toEqual({ inStock: false, isAvailable: false, available: false });
    expect(tripletOf("1002")).toEqual({ inStock: true, isAvailable: true, available: true });
  });

  it("the delist pass darkens all three flags together (live mode)", async () => {
    config.mock.petpoojaPos = false;
    savedDocs[`branches/${BRANCH}`].petpoojaItemCount = 5;
    for (const id of ["2001", "2002", "2003", "2004"]) {
      seedProduct(id, { inStock: true, isAvailable: true, available: true });
    }
    seedProduct("2005", { inStock: true, isAvailable: true, available: true });

    await syncPetpoojaMenu(
      BRANCH,
      undefined,
      feed(["2001", "2002", "2003", "2004"].map((id) => menuItem(id, "1"))),
    );

    expect(tripletOf("2005")).toEqual({ inStock: false, isAvailable: false, available: false });
    expect(savedDocs[productPath("2005")].delistedFromPos).toBe(true);
    expect(tripletOf("2001")).toEqual({ inStock: true, isAvailable: true, available: true });
  });

  it("an addon feed row (type=addon) writes no product doc and is not a valid item", async () => {
    const res = await syncPetpoojaMenu(
      BRANCH,
      undefined,
      feed([
        menuItem("1001", "1"),
        menuItem("9001", "1", { type: "addon", itemname: "Extra Cheese" }),
      ]),
    );

    expect(res.itemCount).toBe(1);
    expect(savedDocs[productPath("9001")]).toBeUndefined();
    expect(tripletOf("1001")).toEqual({ inStock: true, isAvailable: true, available: true });
  });
});
