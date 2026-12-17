import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * READ COST of one menu push.
 *
 * The sync read the branch's whole product catalogue TWICE on the normal path:
 * once before the ingest loop to learn each item's current stock state (a
 * `keep`/unknown `in_stock` flag needs it) and once more for the delist/restore
 * pass. With a 3-page catalogue (500 docs/page) that is 6 product-page reads for
 * one push; nothing but the page count changed between them.
 *
 * One pre-pass now answers both questions. It still runs BEFORE any write, so
 * "current state" is always the state before this push (never this run's own
 * half-committed batches), and ownership for the delist pass is decided from the
 * same rows.
 *
 * The assertions below are read counts, not timing: `productPageReads` counts
 * `products` query executions only.
 */
const DEMO_REST_ID = "31z58ciw0h";

const { mockDb, savedDocs, productPageReads, batchLog } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const productPageReads: string[] = [];
  const batchLog: Array<{ writes: number }> = [];

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        id,
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
  };

  const makeBatch = () => {
    const pending: Array<{ path: string; data: any; merge: boolean }> = [];
    return {
      set: (ref: any, data: any, opts?: any) => {
        pending.push({ path: ref.path, data, merge: opts?.merge === true });
      },
      commit: vi.fn(async () => {
        for (const w of pending) {
          savedDocs[w.path] =
            w.merge && savedDocs[w.path] ? { ...savedDocs[w.path], ...w.data } : { ...w.data };
        }
        batchLog.push({ writes: pending.length });
        pending.length = 0;
      }),
    };
  };

  const query = (
    col: string,
    filters: Array<{ field: string; value: any }> = [],
    max = Infinity,
    afterId = ""
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], max, afterId),
    orderBy: (field: string) => {
      if (field !== "__name__") throw new Error(`Unsupported query order: ${field}`);
      return query(col, filters, max, afterId);
    },
    limit: (n: number) => query(col, filters, n, afterId),
    startAfter: (doc: { id: string }) => query(col, filters, max, doc.id),
    get: vi.fn(async () => {
      if (col === "products") productPageReads.push(afterId || "first");
      const docs = Object.keys(savedDocs)
        .filter((path) => path.startsWith(`${col}/`))
        .sort()
        .filter((path) => path.slice(col.length + 1) > afterId)
        .filter((path) => filters.every((f) => savedDocs[path][f.field] === f.value))
        .slice(0, max)
        .map((path) => {
          const id = path.slice(col.length + 1);
          return { id, data: () => savedDocs[path], ref: docRef(col, id) };
        });
      return { empty: docs.length === 0, docs };
    }),
  });

  const mockDb: any = {
    collection: (col: string) => ({
      ...query(col),
      doc: (id?: string) => docRef(col, id as string),
    }),
    batch: () => makeBatch(),
    // The delist/restore pass rechecks its pre-run snapshot in a transaction
    // before writing.
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };

  return { mockDb, savedDocs, productPageReads, batchLog };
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

import { syncPetpoojaMenu } from "../src/modules/petpooja/menuSyncWebhook";
import { config } from "../src/config/env";

const BRANCH = "demo";
/** 1000 feed SKUs + 3 catalogue-only rows = 1003 docs = 3 pages of 500. */
const FEED_SIZE = 1000;

const itemId = (n: number) => String(n).padStart(4, "0");

const productPath = (id: string) => `products/prod_${BRANCH}_${id}`;

function seedProduct(id: string, extra: Record<string, any> = {}) {
  savedDocs[productPath(id)] = {
    id: `prod_${BRANCH}_${id}`,
    branchId: BRANCH,
    restId: DEMO_REST_ID,
    petpoojaItemId: id,
    name: `Item ${id}`,
    price: 100,
    inStock: true,
    lastPetpoojaSync: "MOCK_TIMESTAMP",
    ...extra,
  };
}

/** The canonical §22 encodings, one per interesting stock decision. */
function feedStockFlag(id: string): any {
  if (id === "0002") return "2"; // Do Not Track — keep the current state
  if (id === "0003") return undefined; // absent — keep the current state
  if (id === "0004") return 0; // explicitly Out Of Stock
  return 1; // explicitly In Stock
}

function feedItem(id: string) {
  const payload: Record<string, any> = {
    itemid: id,
    itemname: `Item ${id}`,
    price: 100,
    itemcategoryid: "cat_1",
    item_attributeid: "1",
  };
  const flag = feedStockFlag(id);
  if (flag !== undefined) payload.in_stock = flag;
  return payload;
}

let prevMock: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  productPageReads.length = 0;
  batchLog.length = 0;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false; // LIVE path — the delist pass is live-only

  savedDocs[`branches/${BRANCH}`] = {
    name: "demo outlet",
    petpoojaStoreId: DEMO_REST_ID,
    petpoojaItemCount: FEED_SIZE,
  };

  for (let n = 1; n <= FEED_SIZE; n++) {
    const id = itemId(n);
    // 0002 is 86'd on the branch; 0003 is sellable. Both must survive a push
    // that does not assert a stock state.
    seedProduct(id, { inStock: id === "0002" ? false : true });
  }
  // Returned to the feed after being delisted: the pass must clear the marker.
  savedDocs[productPath("0005")] = {
    ...savedDocs[productPath("0005")],
    delistedFromPos: true,
    delistedAt: "OLD",
    ghostRetired: true,
    ghostRetiredAt: "OLD",
    inStock: false,
  };
  // Absent from the feed and still owned: delisted (never deleted).
  seedProduct("9999");
  // Absent, delisted AND already out of stock: nothing to write.
  seedProduct("8888", { delistedFromPos: true, ghostRetired: true, inStock: false });
  // Absent but re-listed by staff while the POS still omits it: delisted again.
  seedProduct("7777", { delistedFromPos: true, ghostRetired: true, inStock: true });
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
});

describe("menu push — one catalogue pre-pass", () => {
  it("reads the 3-page catalogue 3 times, not 6, and keeps every stock/delist decision", async () => {
    const items = Array.from({ length: FEED_SIZE }, (_, index) => feedItem(itemId(index + 1)));

    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      restaurants: [{ restaurantid: "5439", details: { menusharingcode: DEMO_REST_ID } }],
      categories: [{ categoryid: "cat_1", categoryname: "Burgers" }],
      items,
    });

    // 1003 catalogue docs at 500/page = 3 pages. Before the fix the same push
    // read 3 pages for stock + 3 pages for delist/restore = 6.
    expect(productPageReads.length).toBe(3);
    // HIGH-WATER baseline: 1000 feed items + the 2 still-owned absent docs
    // (0005 was delisted) exceed the seeded 1000. A later shrink is measured
    // against this, not against the smaller feed.
    expect(savedDocs[`branches/${BRANCH}`].petpoojaItemCount).toBe(FEED_SIZE + 2);
    expect(savedDocs[`branches/${BRANCH}`].petpoojaItemCountHighWater).toBe(FEED_SIZE + 2);

    // Stock decisions (unchanged): explicit flags decide, keep/absent keeps.
    expect(savedDocs[productPath("0001")].inStock).toBe(true);
    expect(savedDocs[productPath("0002")].inStock).toBe(false); // staff 86 survives "2"
    expect(savedDocs[productPath("0003")].inStock).toBe(true); // absent flag keeps sellable
    expect(savedDocs[productPath("0004")].inStock).toBe(false);
    expect(savedDocs[productPath("0005")].inStock).toBe(true); // feed 1 wins

    // Restore: back in the feed, markers cleared.
    expect(savedDocs[productPath("0005")].delistedFromPos).toBe(false);
    expect(savedDocs[productPath("0005")].ghostRetired).toBe(false);

    // Delist: absent owned SKUs flipped out of stock, never deleted.
    expect(savedDocs[productPath("9999")].inStock).toBe(false);
    expect(savedDocs[productPath("9999")].delistedFromPos).toBe(true);
    expect(savedDocs[productPath("7777")].inStock).toBe(false);
    expect(savedDocs[productPath("7777")].delistedFromPos).toBe(true);
    // Already delisted + out of stock + still absent: untouched.
    expect(savedDocs[productPath("8888")].delistedAt).toBeUndefined();
    // Nothing was deleted.
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("products/")).length).toBe(FEED_SIZE + 3);
  });

  it("still reads the catalogue once when no item asks for its current state but the delist pass runs", async () => {
    const items = Array.from({ length: FEED_SIZE }, (_, index) =>
      // Every item asserts 1/0, so nothing needs the pre-run stock state; the
      // delist guard still needs the owned rows.
      feedItem(itemId(index + 1))
    ).map((item, index) => ({
      ...item,
      in_stock: index % 2 === 0 ? 1 : 0,
    }));

    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      restaurants: [{ restaurantid: "5439", details: { menusharingcode: DEMO_REST_ID } }],
      categories: [{ categoryid: "cat_1", categoryname: "Burgers" }],
      items,
    });

    expect(productPageReads.length).toBe(3);
    expect(savedDocs[productPath("9999")].delistedFromPos).toBe(true);
    expect(savedDocs[productPath("0001")].inStock).toBe(true);
    expect(savedDocs[productPath("0002")].inStock).toBe(false);
  });

  it("reads nothing when the feed is empty (an empty push prunes nothing)", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      restaurants: [{ restaurantid: "5439", details: { menusharingcode: DEMO_REST_ID } }],
      categories: [{ categoryid: "cat_1", categoryname: "Burgers" }],
      items: [],
    });

    expect(productPageReads.length).toBe(0);
    expect(savedDocs[productPath("9999")].delistedFromPos).toBeUndefined();
  });
});

/**
 * The per-item tax census asks the SAME question twice ("does this id name a
 * captured tax row?"), once per id in the item's CSV and once for the
 * unsupported flag. It is answered from one hoisted Set instead of a `.some`
 * over the catalogue rows for every ask. The census values must not move.
 */
describe("menu push — tax census without a per-item row scan", () => {
  const taxes = [
    { id: "T1", name: "CGST", rate: 2.5 },
    { id: "T2", name: "SGST", rate: 2.5 },
  ];

  it("keeps the unresolvable-row census exact (Set lookup, same counts)", async () => {
    for (const key of Object.keys(savedDocs)) {
      if (key.startsWith("products/")) delete savedDocs[key];
    }
    seedProduct("1001");
    seedProduct("1002");
    seedProduct("1003");
    // The guard's memory of the catalogue size must match this small feed, or
    // the pruning pass (unrelated to the tax census) raises its own snapshot.
    savedDocs[`branches/${BRANCH}`].petpoojaItemCount = 3;

    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      restaurants: [{ restaurantid: "5439", details: { menusharingcode: DEMO_REST_ID } }],
      categories: [{ categoryid: "cat_1", categoryname: "Burgers" }],
      taxes,
      items: [
        // Both ids are captured rows: resolvable, representable.
        { itemid: "1001", itemname: "A", price: 100, itemcategoryid: "cat_1", in_stock: 1, item_tax: "T1,T2" },
        // An id the catalogue does not name: ONE unresolvable row.
        { itemid: "1002", itemname: "B", price: 100, itemcategoryid: "cat_1", in_stock: 1, item_tax: "T9" },
        // Mixed: T1 resolves, T9 does not — TWO unresolvable rows in total.
        { itemid: "1003", itemname: "C", price: 100, itemcategoryid: "cat_1", in_stock: 1, item_tax: "T1,T9" },
      ],
    });

    // Exclusive-GST model: these items carry no `tax_inclusive` (null =
    // undecodable), so we cannot know they are ex-GST — even the
    // fully-resolvable 1001 is flagged unsupported.
    expect(savedDocs[productPath("1001")].petpoojaTaxUnsupported).toBe(true);
    expect(savedDocs[productPath("1001")].petpoojaItemTaxIds).toEqual(["T1", "T2"]);
    expect(savedDocs[productPath("1002")].petpoojaTaxUnsupported).toBe(true);
    expect(savedDocs[productPath("1003")].petpoojaTaxUnsupported).toBe(true);

    const snapshots = Object.keys(savedDocs)
      .filter((path) => path.startsWith("dev_error_snapshots/"))
      .map((path) => savedDocs[path]);
    expect(snapshots).toHaveLength(1);
    // The census is computed once per id and reported once for the sync.
    expect(snapshots[0].message).toMatch(/2 item-tax row\(s\) not named by the captured catalogue/);
  });
});
