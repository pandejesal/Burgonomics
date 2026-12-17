import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * POS DELISTING — an item deleted/retired on the POS must stop being orderable.
 *
 * The sync only MERGES over items present in the push, so a SKU removed on the
 * POS stayed live and the kitchen had to reject it. A tombstone pass already
 * existed, but it had NO ownership guard: any branch-scoped product carrying a
 * `petpoojaItemId` that the push omitted was fair game. On the staging DEMO
 * branch that means the 56 docs written by tools/menu-load-demo.cjs (tagged
 * `demoMenuLoad: "qa_20261102_demo_menu"`, borrowing unused sandbox item ids)
 * would all be delisted — an empty menu at lunch.
 *
 * The contract pinned here, driven through the REAL sync with only Firestore
 * faked:
 *   - only products THIS sync owns for THIS branch are candidates: a
 *     `prod_<branchId>_<itemid>` doc with a `petpoojaItemId`, not a combo, and
 *     not tagged `qa_20261102_demo_menu`;
 *   - a confirmed-delisted item is `inStock:false` + `delistedFromPos:true` +
 *     `delistedAt`, and is NEVER deleted;
 *   - a partial/empty feed prunes nothing, keeps the merge, warns in the sync
 *     log and raises a HIGH snapshot;
 *   - a reappearing item clears the marker and takes its stock from the push;
 *   - prune writes respect the 500-write Firestore batch limit;
 *   - a prune failure is recorded and never loses the sync result.
 *
 * Real document shapes only: branches/{id}, products/{id}, petpooja_sync_logs/*.
 */

const DEMO_REST_ID = "31z58ciw0h";
const DEMO_TAG = "qa_20261102_demo_menu";

const { mockDb, savedDocs, batchLog, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  /** Every committed batch, so a test can assert the 500-write limit. */
  const batchLog: Array<{ ops: number }> = [];
  const hooks = {
    /** Throw on a delisting write once more than this many have succeeded. */
    failDelistAfterWrites: 0,
    delistWritesSeen: 0,
    /** Throw when the branch stamp (branches/{id}.set) is attempted. */
    failBranchStamp: false,
    /** Throw on the NEXT branch stamp only (a dedicated retry then succeeds). */
    failBranchStampOnce: false,
    /** Throw on a guarded menu-merge tx write once more than this many succeeded (-1 = off). */
    failMenuGuardedTxAfterWrites: -1,
    menuGuardedTxWritesSeen: 0,
    /** Product paths an 86 webhook "lands" on (each once) before a tx reads it. */
    simulate86Paths: new Set<string>(),
    /** Throw on the first batch commit that carries a delisting write. */
    failDelistCommit: false,
    /** Throw on the first batch commit that carries a restore write. */
    failRestoreCommit: false,
    /** Throw on any batch commit that carries a product merge write. */
    failProductCommit: false,
    /** Product path an 86 webhook "lands" on (once) before the merge tx reads it. */
    simulate86Path: "" as string,
    /**
     * Like simulate86Path, but flips `inStock` WITHOUT bumping `stockVersion`
     * (a plain client staff 86) — exercises the inStock-moved fence alone.
     */
    simulate86NoVersionBumpPath: "" as string,
    /**
     * Product path whose delist marker a "concurrent staff re-list" clears on
     * a transaction read. `markerClearAfterGets` lets the merge read pass first
     * so the clear lands exactly between the snapshot and the restore write.
     */
    simulateMarkerClearPath: "" as string,
    markerClearAfterGets: 0,
  };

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
        if (hooks.failBranchStampOnce && col === "branches") {
          hooks.failBranchStampOnce = false;
          throw new Error("simulated branch stamp failure");
        }
        if (hooks.failBranchStamp && col === "branches") {
          throw new Error("simulated branch stamp failure");
        }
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
        const delists = pending.some((w) => w.data?.delistedFromPos === true);
        const restores = pending.some((w) => w.data?.delistedFromPos === false);
        const productWrites = pending.some((w) => w.path.startsWith("products/"));
        if (
          (hooks.failDelistCommit && delists) ||
          (hooks.failRestoreCommit && restores) ||
          (hooks.failProductCommit && productWrites && !delists && !restores)
        ) {
          throw new Error("simulated batch commit failure");
        }
        for (const w of pending) {
          savedDocs[w.path] =
            w.merge && savedDocs[w.path] ? { ...savedDocs[w.path], ...w.data } : { ...w.data };
        }
        batchLog.push({ ops: pending.length });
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
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => {
          // Simulate an inbound 86 landing after the sync's snapshot but
          // before its merge transaction reads the doc: fresher stock state
          // AND a bumped stockVersion, exactly as item86ingSync writes.
          if (hooks.simulate86Path && ref.path === hooks.simulate86Path) {
            hooks.simulate86Path = "";
            const cur = savedDocs[ref.path] || {};
            savedDocs[ref.path] = {
              ...cur,
              inStock: false,
              stockVersion: Number(cur.stockVersion || 0) + 1,
            };
          }
          if (hooks.simulate86Paths.has(ref.path)) {
            hooks.simulate86Paths.delete(ref.path);
            const cur = savedDocs[ref.path] || {};
            savedDocs[ref.path] = {
              ...cur,
              inStock: false,
              stockVersion: Number(cur.stockVersion || 0) + 1,
            };
          }
          if (
            hooks.simulate86NoVersionBumpPath &&
            ref.path === hooks.simulate86NoVersionBumpPath
          ) {
            hooks.simulate86NoVersionBumpPath = "";
            const cur = savedDocs[ref.path] || {};
            // No stockVersion bump: only the inStock-moved fence can save this.
            savedDocs[ref.path] = { ...cur, inStock: false };
          }
          if (
            hooks.simulateMarkerClearPath &&
            ref.path === hooks.simulateMarkerClearPath
          ) {
            if (hooks.markerClearAfterGets > 0) {
              hooks.markerClearAfterGets--;
            } else {
              hooks.simulateMarkerClearPath = "";
              const cur = savedDocs[ref.path] || {};
              // Concurrent staff re-list: the marker is gone before the
              // restore transaction rechecks it.
              savedDocs[ref.path] = {
                ...cur,
                delistedFromPos: false,
                ghostRetired: false,
                delistedAt: null,
              };
            }
          }
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => {
          // The delist/restore pass now writes inside its recheck transaction;
          // the failure hooks apply to those writes (the merge never carries a
          // delist marker). Thrown synchronously, like a real tx.set failure.
          if (data?.delistedFromPos === true) {
            hooks.delistWritesSeen++;
            if (hooks.failDelistCommit && hooks.delistWritesSeen > hooks.failDelistAfterWrites) {
              throw new Error("simulated batch commit failure");
            }
          }
          if (hooks.failRestoreCommit && data?.delistedFromPos === false) {
            throw new Error("simulated batch commit failure");
          }
          // Guarded menu-merge writes carry a petpoojaItemId and no delist
          // marker (unlike the delist/restore patches above).
          if (data?.petpoojaItemId && !("delistedFromPos" in Object(data))) {
            hooks.menuGuardedTxWritesSeen++;
            if (
              hooks.failMenuGuardedTxAfterWrites >= 0 &&
              hooks.menuGuardedTxWritesSeen > hooks.failMenuGuardedTxAfterWrites
            ) {
              throw new Error("simulated guarded tx failure");
            }
          }
          return ref.set(data, opts);
        },
        update: async (ref: any, data: any) => ref.set(data, { merge: true }),
      })
    ),
  };

  return { mockDb, savedDocs, batchLog, hooks };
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

import {
  syncPetpoojaMenu,
  DELIST_BASELINE_RESET_REFUSAL_THRESHOLD,
  delistBaselineResetSnapshotId,
  isDelistBaselineAckHonoured,
} from "../src/modules/petpooja/menuSyncWebhook";
import { config } from "../src/config/env";

let prevMock: boolean;

const syncLogRows = () =>
  Object.keys(savedDocs).filter((k) => k.startsWith("petpooja_sync_logs/"));
const snapshotRows = () =>
  Object.keys(savedDocs).filter((k) => k.startsWith("dev_error_snapshots/"));
const lastSyncLog = () => {
  const rows = syncLogRows();
  return rows.length ? savedDocs[rows[rows.length - 1]] : undefined;
};
/** The HIGH snapshot raised for a refused/empty prune, if any. */
const highSnapshots = () =>
  snapshotRows()
    .map((p) => savedDocs[p])
    .filter((s) => s?.severity === "high");

function seedBranch(branchId: string, knownItemCount = 0) {
  savedDocs[`branches/${branchId}`] = {
    name: `${branchId} outlet`,
    petpoojaStoreId: DEMO_REST_ID,
    ...(knownItemCount ? { petpoojaItemCount: knownItemCount } : {}),
  };
}

/** Exactly the shape the sync itself writes (see the productPayload builder). */
function seedOwnedProduct(itemId: string, extra: Record<string, any> = {}, branchId = "demo") {
  const id = `prod_${branchId}_${itemId}`;
  savedDocs[`products/${id}`] = {
    id,
    branchId,
    restId: DEMO_REST_ID,
    petpoojaItemId: itemId,
    name: `Item ${itemId}`,
    price: 100,
    inStock: true,
    lastPetpoojaSync: "MOCK_TIMESTAMP",
    ...extra,
  };
  return `products/${id}`;
}

function feedItem(itemId: string) {
  return {
    itemid: itemId,
    itemname: `Item ${itemId}`,
    price: 100,
    itemcategoryid: "cat_1",
    in_stock: 1,
    item_attributeid: "1",
  };
}

function push(items: any[]) {
  return syncPetpoojaMenu("demo", undefined, {
    success: "1",
    restaurants: [{ restaurantid: "5439", details: { menusharingcode: DEMO_REST_ID } }],
    categories: [{ categoryid: "cat_1", categoryname: "Burgers" }],
    items,
  });
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  batchLog.length = 0;
  hooks.failDelistCommit = false;
  hooks.failDelistAfterWrites = 0;
  hooks.delistWritesSeen = 0;
  hooks.failBranchStamp = false;
  hooks.failBranchStampOnce = false;
  hooks.failMenuGuardedTxAfterWrites = -1;
  hooks.menuGuardedTxWritesSeen = 0;
  hooks.simulate86Paths = new Set<string>();
  hooks.failRestoreCommit = false;
  hooks.failProductCommit = false;
  hooks.simulate86Path = "";
  hooks.simulateMarkerClearPath = "";
  hooks.markerClearAfterGets = 0;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false; // LIVE path — the prune pass is live-only
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
});

describe("POS delisting — an item removed on the POS stops being orderable", () => {
  it("marks the absent owned SKU out of stock with the delist marker, and never deletes it", async () => {
    // A realistic menu size: with a 20%-per-run ceiling a 3-item menu could
    // never delist even one SKU (33%), so the fixture must be big enough for
    // the guarantee to be meaningful rather than the assertion weakened.
    seedBranch("demo", 20);
    const gone = seedOwnedProduct("gone", { name: "Retired Burger", price: 249, categoryId: "cat_1" });
    for (let i = 0; i < 19; i++) seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
    const feed = [];
    for (let i = 0; i < 19; i++) feed.push(feedItem(`keep${String(i).padStart(2, "0")}`));

    await push(feed);

    const doc = savedDocs[gone];
    expect(doc).toBeDefined(); // NEVER deleted: history/favourites/orders point here
    expect(doc).toMatchObject({
      inStock: false,
      delistedFromPos: true,
      delistedAt: "MOCK_TIMESTAMP",
      // The document keeps its own identity and history.
      name: "Retired Burger",
      price: 249,
      petpoojaItemId: "gone",
      branchId: "demo",
    });
    // The feed's own items stay orderable and untouched by the prune.
    expect(savedDocs["products/prod_demo_keep00"].inStock).toBe(true);
    expect(savedDocs["products/prod_demo_keep18"].inStock).toBe(true);

    expect(lastSyncLog()).toMatchObject({ prunedCount: 1, skippedPruneReason: null });
  });

  it("restores a reappearing SKU: clears the marker and takes its stock from the push", async () => {
    seedBranch("demo", 2);
    const path = seedOwnedProduct("back", {
      inStock: false,
      delistedFromPos: true,
      delistedAt: "OLD_DELIST",
    });

    await push([feedItem("back"), feedItem("other")]);

    const doc = savedDocs[path];
    expect(doc.delistedFromPos).toBe(false);
    expect(doc.delistedAt).toBeNull();
    // Stock comes from the push (in_stock: 1), not from the stale delist.
    expect(doc.inStock).toBe(true);
  });

  it("skips a delist row that moved after the snapshot (concurrent POS 86) and counts it", async () => {
    seedBranch("demo", 20);
    const raced = seedOwnedProduct("raced", { inStock: true, stockVersion: 5 });
    const feed = [];
    for (let i = 0; i < 19; i++) {
      seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(2, "0")}`));
    }
    // The 86 lands between the pre-run snapshot and the delist transaction.
    hooks.simulate86Path = raced;

    await push(feed);

    const doc = savedDocs[raced];
    // The concurrent 86 survives: no stale delist write overwrites it.
    expect(doc.inStock).toBe(false);
    expect(doc.stockVersion).toBe(6);
    expect(doc.delistedFromPos).toBeUndefined();
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      delistSkippedMovedCount: 1,
    });
  });

  it("skips a restore row whose delist marker was cleared after the snapshot and counts it", async () => {
    seedBranch("demo", 2);
    const path = seedOwnedProduct("back", {
      inStock: false,
      delistedFromPos: true,
      delistedAt: "OLD_DELIST",
    });
    // The staff re-list clears the marker after the snapshot; the merge read
    // passes first, the restore transaction then sees the moved marker.
    hooks.simulateMarkerClearPath = path;
    hooks.markerClearAfterGets = 1;

    await push([feedItem("back"), feedItem("other")]);

    expect(savedDocs[path].delistedFromPos).toBe(false);
    expect(lastSyncLog()).toMatchObject({
      restoredCount: 0,
      restoreSkippedMovedCount: 1,
    });
  });

  it("keeps a manual 86 on a PRESENT item exactly as today (the push owns in_stock)", async () => {
    seedBranch("demo", 1);
    const path = seedOwnedProduct("present", { inStock: false });

    await push([{ ...feedItem("present"), in_stock: 1 }]);

    // The push carries in_stock 1, so the merge sets it back — unchanged
    // behaviour. The prune must not add a delist marker to a present SKU.
    expect(savedDocs[path].inStock).toBe(true);
    expect(savedDocs[path].delistedFromPos).toBeUndefined();
  });

  it("prunes NOTHING on a partial push and raises a HIGH snapshot", async () => {
    // 10 known SKUs, a 3-item feed: well under the 50% completeness bar.
    seedBranch("demo", 10);
    for (let i = 0; i < 10; i++) seedOwnedProduct(`sku${i}`);

    await push([feedItem("sku0"), feedItem("sku1"), feedItem("sku2")]);

    for (let i = 3; i < 10; i++) {
      const doc = savedDocs[`products/prod_demo_sku${i}`];
      expect(doc.inStock, `sku${i} must stay orderable`).toBe(true);
      expect(doc.delistedFromPos).toBeUndefined();
    }
    // The normal merge still ran for the items that DID arrive.
    expect(savedDocs["products/prod_demo_sku0"].inStock).toBe(true);
    expect(savedDocs["products/prod_demo_sku2"].inStock).toBe(true);

    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
      status: "COMPLETED",
    });
    expect(highSnapshots().some((s) => /prune|retire|delist/i.test(String(s.message)))).toBe(true);
  });

  it("prunes NOTHING on an empty push and still records the warning", async () => {
    seedBranch("demo", 2);
    seedOwnedProduct("x");
    seedOwnedProduct("y");

    await push([]);

    for (const id of ["x", "y"]) {
      const doc = savedDocs[`products/prod_demo_${id}`];
      expect(doc.inStock).toBe(true);
      expect(doc.delistedFromPos).toBeUndefined();
    }
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "empty_feed",
    });
    expect(highSnapshots().length).toBeGreaterThan(0);
  });

  it("never touches another branch, even with an identical petpoojaItemId", async () => {
    seedBranch("demo", 2);
    seedBranch("westbank", 0);
    const foreign = "products/prod_westbank_70001";
    savedDocs[foreign] = {
      id: "prod_westbank_70001",
      branchId: "westbank",
      restId: "westbank-rest-id",
      petpoojaItemId: "gone",
      name: "Westbank Malai Kofta",
      price: 349,
      inStock: true,
      updatedAt: "SEEDED_WESTBANK",
    };
    const before = JSON.parse(JSON.stringify(savedDocs[foreign]));
    seedOwnedProduct("a");
    seedOwnedProduct("b");

    await push([feedItem("a"), feedItem("b")]);

    expect(savedDocs[foreign]).toEqual(before);
  });

  it("never touches a product tagged qa_20261102_demo_menu, even on the same branch and doc-id shape", async () => {
    seedBranch("demo", 2);
    // Deliberately the EXACT doc-id shape and branch this sync writes, so the
    // tag — not the id shape — is what has to protect it.
    const tagged = seedOwnedProduct("stand1", {
      demoMenuLoad: DEMO_TAG,
      demoStandInFor: "Borrowed Sandbox Item",
      name: "Demo Stand-In Burger",
    });
    seedOwnedProduct("a");
    seedOwnedProduct("b");

    await push([feedItem("a"), feedItem("b")]);

    const doc = savedDocs[tagged];
    expect(doc.inStock).toBe(true);
    expect(doc.delistedFromPos).toBeUndefined();
    expect(doc.demoMenuLoad).toBe(DEMO_TAG);
    expect(doc.petpoojaItemId).toBe("stand1");
  });

  it("never touches a product that is not sourced from Petpooja", async () => {
    seedBranch("demo", 2);
    const local = "products/prod_demo_local_combo";
    savedDocs[local] = {
      id: "prod_demo_local_combo",
      branchId: "demo",
      name: "Locally authored combo",
      price: 399,
      inStock: true,
      isCombo: true,
    };
    const localNoPosId = "products/prd_demo_house_special";
    savedDocs[localNoPosId] = {
      id: "prd_demo_house_special",
      branchId: "demo",
      name: "House special (no POS mapping)",
      price: 199,
      inStock: true,
    };
    seedOwnedProduct("a");
    seedOwnedProduct("b");

    await push([feedItem("a"), feedItem("b")]);

    expect(savedDocs[local]).toMatchObject({ inStock: true, isCombo: true });
    expect(savedDocs[local].delistedFromPos).toBeUndefined();
    expect(savedDocs[localNoPosId]).toMatchObject({ inStock: true });
    expect(savedDocs[localNoPosId].delistedFromPos).toBeUndefined();
  });

  it("is a no-op on a first-ever sync with no existing products", async () => {
    seedBranch("demo", 0); // no petpoojaItemCount, no products

    const result = await push([feedItem("new1"), feedItem("new2")]);

    expect(result.itemCount).toBe(2);
    expect(savedDocs["products/prod_demo_new1"]).toMatchObject({ inStock: true });
    expect(savedDocs["products/prod_demo_new2"]).toMatchObject({ inStock: true });
    // Nothing existed to delist, so nothing is refused and nobody is paged.
    expect(lastSyncLog()).toMatchObject({ prunedCount: 0, skippedPruneReason: null });
    expect(highSnapshots()).toEqual([]);
  });

  it("delists a large backlog within the 500-write batch limit", async () => {
    // 620 delistings in one run has to fit BOTH the 500-write batch cap and the
    // 20%-per-run ceiling, so the baseline is 3100 (20% = 620). The feed is
    // 2480 present — 80% of the baseline, the largest allowed drop.
    const total = 620;
    const present = 2480;
    seedBranch("demo", present + total);
    for (let i = 0; i < total; i++) seedOwnedProduct(`old${String(i).padStart(4, "0")}`);
    const feed = [];
    for (let i = 0; i < present; i++) {
      seedOwnedProduct(`keep${String(i).padStart(4, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(4, "0")}`));
    }

    await push(feed);

    // Every absent SKU is delisted, none is skipped by a half-written batch.
    const delisted = Object.keys(savedDocs).filter(
      (p) => p.startsWith("products/") && savedDocs[p].delistedFromPos === true
    );
    expect(delisted).toHaveLength(total);
    expect(savedDocs["products/prod_demo_keep0000"].delistedFromPos).toBeUndefined();
    expect(savedDocs["products/prod_demo_keep0000"].inStock).toBe(true);

    expect(lastSyncLog()).toMatchObject({ prunedCount: total, skippedPruneReason: null });
    // Firestore caps a batch at 500 writes; nothing may exceed it.
    expect(batchLog.length).toBeGreaterThan(1);
    for (const entry of batchLog) expect(entry.ops).toBeLessThanOrEqual(500);
  });

  it("never lowers the guard's catalogue memory when it prunes nothing", async () => {
    // A refused/empty run must not overwrite petpoojaItemCount with its own
    // (small) item count, or the NEXT tick's 50% bar drops to a size that a
    // partial feed can clear — the guard would disarm itself.
    seedBranch("demo", 10);
    for (let i = 0; i < 10; i++) seedOwnedProduct(`sku${i}`);

    await push([feedItem("sku0")]);

    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(10);
    expect(lastSyncLog()).toMatchObject({ skippedPruneReason: "feed_below_threshold" });
  });

  it("reports a prune failure honestly without losing the sync result", async () => {
    // 1 of 20 absent = a 5% drop, inside the 20% ceiling, so the pass is
    // ALLOWED and the failure comes from the commit itself.
    seedBranch("demo", 20);
    seedOwnedProduct("gone");
    const feed = [];
    for (let i = 0; i < 19; i++) {
      seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(2, "0")}`));
    }
    hooks.failDelistCommit = true;

    const result = await push(feed);

    // The main sync still merged its items, but the additive readiness fields
    // report the refused/failed prune as degraded.
    expect(result).toEqual({
      itemCount: 19,
      categoriesCount: 1,
      catalogueReady: true,
      availabilityWarning: null,
      syncState: "degraded",
      degradedReasons: ["prune_skipped:prune_failed"],
      prunedCount: 0,
      skippedPruneReason: "prune_failed",
      simulated: false,
      error: null,
    });
    expect(savedDocs["products/prod_demo_keep00"].inStock).toBe(true);
    expect(savedDocs["products/prod_demo_keep18"].inStock).toBe(true);
    // The failed prune is NOT reported as a clean run.
    expect(lastSyncLog()).toMatchObject({
      status: "COMPLETED",
      prunedCount: 0,
      skippedPruneReason: "prune_failed",
    });
    expect(savedDocs["products/prod_demo_gone"].inStock).toBe(true);
  });

  it("never writes the pre-run inStock snapshot back over a newer 86 write", async () => {
    seedBranch("demo", 1);
    const path = seedOwnedProduct("raced", { inStock: true, stockVersion: 3 });
    // An 86 webhook lands after the snapshot, before the merge tx reads:
    // inStock flips false and stockVersion bumps to 4 (item86ingSync).
    hooks.simulate86Path = path;

    // §22 "2" = Do Not Track: the merge would previously write the
    // snapshot's `inStock: true` back over the fresher 86.
    await push([{ ...feedItem("raced"), itemname: "Renamed Raced", in_stock: "2" }]);

    const doc = savedDocs[path];
    expect(doc.inStock).toBe(false); // the newer 86 survives
    expect(doc.stockVersion).toBe(4); // ... and its fence is not clobbered
    expect(doc.name).toBe("Renamed Raced"); // the rest of the merge still lands
    expect(lastSyncLog()).toMatchObject({ newerStockWritesPreserved: 1 });
  });

  it("records a FAILED sync-log row and stops before delisting when a catalogue chunk fails", async () => {
    seedBranch("demo", 20);
    for (let i = 0; i < 19; i++) seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
    const gone = seedOwnedProduct("gone");
    hooks.failProductCommit = true;
    // New feed SKUs take the batch path, so the failing commit is the merge.
    const feed = [feedItem("new1"), feedItem("new2")];

    await expect(push(feed)).rejects.toThrow("simulated batch commit failure");

    const failed = syncLogRows()
      .map((k) => savedDocs[k])
      .find((r) => r?.status === "FAILED");
    expect(failed).toBeDefined();
    expect(failed).toMatchObject({
      status: "FAILED",
      partialWrite: false,
      chunksCommitted: 0,
      catalogueReady: false,
    });
    expect(String(failed.error)).toContain("simulated batch commit failure");
    // Stopped before the delist pass: nothing was delisted, and the branch
    // stamp (written after the ingest) never landed either.
    expect(savedDocs[gone].inStock).toBe(true);
    expect(savedDocs[gone].delistedFromPos).toBeUndefined();
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(20);
  });
});

describe("POS delisting — REVIEW BLOCKERS: ratchet limits, visibility, re-listing", () => {
  /**
   * The 20% ceiling, exactly as the source computes it:
   *   truncatedFeed = feed < baseline * 0.8
   *   massDelisting = candidates > baseline * 0.2
   * Delist candidates are the owned SKUs absent from the feed, so a feed of N
   * with baseline B has B-N candidates. Both guards are evaluated on the
   * baseline `max(petpoojaItemCount, this run's scan)`.
   */
  const BASELINE = 100;
  const seedMenu = (absent: number, present: number) => {
    seedBranch("demo", BASELINE);
    for (let i = 0; i < absent; i++) seedOwnedProduct(`gone${String(i).padStart(3, "0")}`);
    const feed = [];
    for (let i = 0; i < present; i++) {
      seedOwnedProduct(`keep${String(i).padStart(3, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(3, "0")}`));
    }
    return feed;
  };

  it("a 79% feed prunes nothing and raises the HIGH snapshot", async () => {
    // 21 absent of 100 = 79% feed: one item past the 20% ceiling.
    await push(seedMenu(21, 79));

    for (let i = 0; i < 21; i++) {
      expect(
        savedDocs[`products/prod_demo_gone${String(i).padStart(3, "0")}`].inStock,
        `gone${i} must stay orderable`
      ).toBe(true);
    }
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
    });
    expect(highSnapshots().some((s) => /REFUSED to delist/.test(String(s.message)))).toBe(true);
    // Nothing was delisted, so the baseline memory is preserved.
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(BASELINE);
  });

  it("an 80% feed prunes, and alerts exactly once at HIGH", async () => {
    // Exactly 20 of 100: the largest allowed drop.
    await push(seedMenu(20, 80));

    const delisted = Object.keys(savedDocs).filter(
      (p) => p.startsWith("products/") && savedDocs[p].delistedFromPos === true
    );
    expect(delisted).toHaveLength(20);
    expect(lastSyncLog()).toMatchObject({ prunedCount: 20, skippedPruneReason: null });

    // Exactly ONE snapshot for the whole sync — not one per item — at HIGH.
    expect(snapshotRows()).toHaveLength(1);
    const snap = savedDocs[snapshotRows()[0]];
    expect(snap).toMatchObject({ source: "petpooja", severity: "high", branchId: "demo" });
    // The count is named, so a slow ratchet is never silent.
    expect(String(snap.message)).toContain("20");
    expect(String(snap.message)).toContain("demo");
  });

  it("the 100/60/36/21 slide cannot delist beyond the first refused step", async () => {
    // The ratchet the review found: each drop passes a coarse 50% guard, and
    // lowering petpoojaItemCount after a prune let the baseline follow the menu
    // down (100 -> 60 -> 36 -> 21 wipes ~80% across ticks, silently). With a
    // 20% ceiling the FIRST drop (100 -> 60, 40 absent) is already refused, and
    // because a refused pass preserves the baseline, every later step is
    // measured against the real 100. Nothing is delisted at any step.
    seedBranch("demo", BASELINE);
    const allIds: string[] = [];
    for (let i = 0; i < BASELINE; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      allIds.push(id);
      seedOwnedProduct(id);
    }

    const delistedNow = () =>
      Object.keys(savedDocs).filter(
        (p) => p.startsWith("products/") && savedDocs[p].delistedFromPos === true
      );

    for (const feedSize of [60, 36, 21]) {
      await push(allIds.slice(0, feedSize).map(feedItem));

      expect(delistedNow(), `feed of ${feedSize} must delist nothing`).toHaveLength(0);
      // The baseline never ratchets down, so the next step cannot smuggle in a
      // proportionally larger drop.
      expect(
        savedDocs["branches/demo"].petpoojaItemCount,
        `baseline after a ${feedSize}-item feed`
      ).toBe(BASELINE);
      expect(lastSyncLog()).toMatchObject({
        prunedCount: 0,
        skippedPruneReason: "feed_below_threshold",
      });
    }

    // Every SKU is still orderable: the failure direction is "menu stays up,
    // a human is told".
    for (const id of allIds) {
      expect(savedDocs[`products/prod_demo_${id}`].inStock).toBe(true);
    }
  });

  it("a repeated 19% shrink cannot ratchet the baseline down", async () => {
    // 100 -> 81 passes both guards (19% < 20%) and prunes 19. The bug: that
    // run used to stamp petpoojaItemCount=81, so a further shrink to 66
    // (19% of 81) passed too, and so on down. The baseline is now a stable
    // high-water mark, so the second shrink is measured against 100 and
    // refused (66 < 80% of 100).
    seedBranch("demo", BASELINE);
    const allIds: string[] = [];
    for (let i = 0; i < BASELINE; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      allIds.push(id);
      seedOwnedProduct(id);
    }
    const delistedNow = () =>
      Object.keys(savedDocs).filter(
        (p) => p.startsWith("products/") && savedDocs[p].delistedFromPos === true
      );

    await push(allIds.slice(0, 81).map(feedItem));
    expect(delistedNow()).toHaveLength(19);
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(BASELINE);
    expect(savedDocs["branches/demo"].petpoojaItemCountHighWater).toBe(BASELINE);

    await push(allIds.slice(0, 66).map(feedItem));
    // No further delisting: only the first run's 19, and sku066..sku080 stay live.
    expect(delistedNow()).toHaveLength(19);
    for (const id of allIds.slice(66, 81)) {
      expect(savedDocs[`products/prod_demo_${id}`].inStock).toBe(true);
      expect(savedDocs[`products/prod_demo_${id}`].delistedFromPos).toBeUndefined();
    }
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(BASELINE);
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
    });
  });

  it("re-delists a staff re-listed SKU that is still absent from the POS", async () => {
    // Staff flipped a delisted, POS-absent SKU back to orderable. Nothing about
    // the POS changed, so the next sync must put it back out of stock.
    seedBranch("demo", BASELINE);
    const path = seedOwnedProduct("resurrected", {
      inStock: true,
      delistedFromPos: true,
      delistedAt: "OLD_DELIST",
    });
    const feed = [];
    for (let i = 0; i < 95; i++) {
      seedOwnedProduct(`keep${String(i).padStart(3, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(3, "0")}`));
    }
    // 5 absent (4 more below), well inside the 20% ceiling.
    for (let i = 0; i < 4; i++) seedOwnedProduct(`gone${i}`);

    await push(feed);

    expect(savedDocs[path]).toMatchObject({
      inStock: false,
      delistedFromPos: true,
    });
    expect(savedDocs[path].delistedAt).toBe("MOCK_TIMESTAMP");
  });
});

describe("POS delisting — operator-confirmed baseline reset (bounded escape)", () => {
  const seedShrunkMenu = (present: number, total = 100) => {
    seedBranch("demo", total);
    const ids: string[] = [];
    for (let i = 0; i < total; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedOwnedProduct(id);
    }
    return ids;
  };
  const delistedNow = () =>
    Object.keys(savedDocs).filter(
      (p) => p.startsWith("products/") && savedDocs[p].delistedFromPos === true
    );
  const stableSnapshot = () =>
    savedDocs[`dev_error_snapshots/${delistBaselineResetSnapshotId("demo")}`];

  it("honours an ack only after the threshold, with a count and a timestamp", () => {
    const t = DELIST_BASELINE_RESET_REFUSAL_THRESHOLD;
    expect(isDelistBaselineAckHonoured(t - 1, t, "2026-12-13T00:00:00Z")).toBe(false);
    expect(isDelistBaselineAckHonoured(t, t - 1, "2026-12-13T00:00:00Z")).toBe(false);
    expect(isDelistBaselineAckHonoured(t, t, null)).toBe(false);
    expect(isDelistBaselineAckHonoured(t, t, "")).toBe(false);
    expect(isDelistBaselineAckHonoured(t, t, "2026-12-13T00:00:00Z")).toBe(true);
  });

  it("counts consecutive refusals, escalates at the threshold, and delists nothing meanwhile", async () => {
    const ids = seedShrunkMenu(60);
    const feed = ids.slice(0, 60).map(feedItem);

    await push(feed);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(1);
    expect(stableSnapshot()).toBeUndefined();
    expect(delistedNow()).toHaveLength(0);

    await push(feed);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(2);
    expect(stableSnapshot()).toBeUndefined();

    // Third consecutive truncated feed: still refused (a single push — and
    // even three pushes without an ack — never delists), but the stable-id
    // HIGH snapshot now asks an operator to confirm the shrink.
    await push(feed);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(3);
    expect(delistedNow()).toHaveLength(0);
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(100);
    const snap = stableSnapshot();
    expect(snap).toMatchObject({ severity: "high", branchId: "demo" });
    expect(String(snap.message)).toContain("petpoojaDelistBaselineAckCount=3");
    expect(String(snap.message)).toContain("petpoojaDelistBaselineAckAt");
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
      delistRefusalCount: 3,
      delistBaselineReset: false,
    });
  });

  it("does not honour an early or timestamp-less ack", async () => {
    const ids = seedShrunkMenu(60);
    const feed = ids.slice(0, 60).map(feedItem);

    await push(feed); // refusal 1
    // Operator acks prematurely (before the threshold is reached).
    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T00:00:00Z",
    };
    await push(feed);
    expect(delistedNow()).toHaveLength(0);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(2);

    // Reach the threshold, then ack the count but omit the timestamp.
    await push(feed);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(3);
    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: null,
    };
    await push(feed);
    expect(delistedNow()).toHaveLength(0);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(4);
  });

  it("the next sync after a matching ack resets the baseline and delists the absent SKUs, once", async () => {
    const ids = seedShrunkMenu(60);
    const feed = ids.slice(0, 60).map(feedItem);
    for (let i = 0; i < 3; i++) await push(feed);
    expect(delistedNow()).toHaveLength(0);

    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T01:00:00Z",
    };
    await push(feed);

    expect(delistedNow()).toHaveLength(40);
    for (const id of ids.slice(60)) {
      expect(savedDocs[`products/prod_demo_${id}`]).toMatchObject({
        inStock: false,
        delistedFromPos: true,
      });
    }
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaItemCount: 60,
      petpoojaItemCountHighWater: 60,
      petpoojaDelistRefusalCount: 0,
      petpoojaDelistBaselineAckCount: 0,
      petpoojaDelistBaselineAckAt: null,
      petpoojaDelistBaselineLastAckCount: 3,
      petpoojaDelistBaselineLastAckAt: "2026-12-13T01:00:00Z",
      petpoojaDelistBaselineResetFeedSize: 60,
    });
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 40,
      delistBaselineReset: true,
      delistBaselineAckCount: 3,
    });

    // The ack is spent: a further 50% shrink is refused again, not replayed.
    await push(ids.slice(0, 30).map(feedItem));
    expect(delistedNow()).toHaveLength(40);
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(60);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(1);
  });

  it("re-pushes the acked 60-item feed cleanly (ghost docs do not re-truncate it)", async () => {
    const ids = seedShrunkMenu(60);
    const feed = ids.slice(0, 60).map(feedItem);
    for (let i = 0; i < 3; i++) await push(feed);
    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T01:00:00Z",
    };
    await push(feed);
    expect(delistedNow()).toHaveLength(40);
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(60);

    // The 40 delisted-dark docs are now ghosts in the snapshot. Counting them
    // in the denominator (60 active + 40 ghosts = 100) made every later
    // stable 60-feed read as truncated; the ACTIVE denominator stays 60.
    const result = await push(feed);
    expect(result.skippedPruneReason).toBeNull();
    expect(result.prunedCount).toBe(0);
    expect(delistedNow()).toHaveLength(40);
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaItemCount: 60,
      petpoojaDelistRefusalCount: 0,
    });
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: null,
      delistRefusalCount: 0,
      delistKnownItems: 60,
    });
  });

  it("does not honour an ack minted for a 60-shrink against a changed 10-item feed, and does not consume it", async () => {
    const ids = seedShrunkMenu(60);
    const feed60 = ids.slice(0, 60).map(feedItem);
    for (let i = 0; i < 3; i++) await push(feed60);

    // Escalation persisted the exact shrink shape on the branch.
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaDelistBaselineAckFeedPresentCount: 60,
      petpoojaDelistBaselineAckCandidateCount: 40,
      petpoojaDelistBaselineAckBaselineCount: 100,
    });

    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T02:00:00Z",
    };

    // A materially different feed: fresh refusal, ack left unconsumed.
    const result = await push(ids.slice(0, 10).map(feedItem));
    expect(result.skippedPruneReason).toBe("feed_below_threshold");
    expect(delistedNow()).toHaveLength(0);
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaItemCount: 100,
      petpoojaDelistRefusalCount: 4,
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T02:00:00Z",
    });
    expect(savedDocs["branches/demo"].petpoojaDelistBaselineLastAckCount).toBeUndefined();
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
      delistBaselineReset: false,
      delistBaselineAckCount: 0,
    });
  });

  it("consumes the ack with a dedicated write when the branch stamp fails after an ack-honoured delist", async () => {
    const ids = seedShrunkMenu(60);
    const feed = ids.slice(0, 60).map(feedItem);
    for (let i = 0; i < 3; i++) await push(feed);
    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T03:00:00Z",
    };
    // Main stamp fails once; the dedicated ack-consume retry must land.
    hooks.failBranchStampOnce = true;

    await expect(push(feed)).rejects.toThrow("simulated branch stamp failure");

    // The ack-honoured delist committed, and the ack cannot be replayed.
    expect(delistedNow()).toHaveLength(40);
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaItemCount: 60,
      petpoojaItemCountHighWater: 60,
      petpoojaDelistRefusalCount: 0,
      petpoojaDelistBaselineAckCount: 0,
      petpoojaDelistBaselineAckAt: null,
      petpoojaDelistBaselineAckFeedPresentCount: null,
      petpoojaDelistBaselineAckCandidateCount: null,
      petpoojaDelistBaselineAckBaselineCount: null,
      petpoojaDelistBaselineAckContext: null,
      petpoojaDelistBaselineLastAckCount: 3,
      petpoojaDelistBaselineLastAckAt: "2026-12-13T03:00:00Z",
      petpoojaDelistBaselineResetFeedSize: 60,
    });
    const failed = syncLogRows()
      .map((k) => savedDocs[k])
      .find((r) => r?.status === "FAILED");
    expect(failed).toBeDefined();

    // A different shrink afterwards is refused, not replayed under the ack.
    await push(ids.slice(0, 30).map(feedItem));
    expect(delistedNow()).toHaveLength(40);
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(60);
    expect(lastSyncLog()).toMatchObject({ skippedPruneReason: "feed_below_threshold" });
  });

  it("a healthy full feed resets the consecutive-refusal count", async () => {
    const ids = seedShrunkMenu(100);
    await push(ids.slice(0, 60).map(feedItem));
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(1);

    await push(ids.map(feedItem));
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(0);
    expect(delistedNow()).toHaveLength(0);
  });
});

describe("menu-sync integrity — delist denominator, dedupe, truthful counters, partials", () => {
  const delistedNow = () =>
    Object.keys(savedDocs).filter(
      (p) => p.startsWith("products/") && savedDocs[p].delistedFromPos === true
    );

  it("refuses a mass delist smuggled behind 490 invented SKUs (100 owned / 10 present / 490 new)", async () => {
    seedBranch("demo", 100);
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedOwnedProduct(id);
    }
    const feed = [
      ...ids.slice(0, 10).map(feedItem),
      ...Array.from({ length: 490 }, (_v, i) => feedItem(`new${String(i).padStart(3, "0")}`)),
    ];

    const result = await push(feed);

    expect(result.itemCount).toBe(500);
    expect(delistedNow()).toHaveLength(0);
    for (const id of ids.slice(10)) {
      expect(savedDocs[`products/prod_demo_${id}`].inStock).toBe(true);
      expect(savedDocs[`products/prod_demo_${id}`].delistedFromPos).toBeUndefined();
    }
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
    });
    // A refused run must not raise the baseline with its inflated feed.
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(100);
  });

  it("dedupes a repeated itemid first-wins and does not inflate counts or baseline", async () => {
    seedBranch("demo", 2);
    seedOwnedProduct("a");
    seedOwnedProduct("b");

    const result = await push([
      { ...feedItem("a"), itemname: "First A", price: 111 },
      { ...feedItem("a"), itemname: "Second A", price: 999 },
      feedItem("b"),
    ]);

    expect(result.itemCount).toBe(2);
    expect(savedDocs["products/prod_demo_a"]).toMatchObject({ name: "First A", price: 111 });
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(2);
    expect(lastSyncLog()).toMatchObject({ created: 0, updated: 2, deleted: 0 });
    expect(lastSyncLog().anomalyCensus).toMatchObject({ duplicate_itemid: 1 });
  });

  it("reports truthful created/updated/deleted against the pre-run snapshot", async () => {
    seedBranch("demo", 20);
    for (let i = 0; i < 20; i++) seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
    const feed = [
      ...Array.from({ length: 19 }, (_v, i) => feedItem(`keep${String(i).padStart(2, "0")}`)),
      feedItem("brandnew"),
    ];

    const result = await push(feed);

    expect(result.itemCount).toBe(20);
    expect(result.prunedCount).toBe(1);
    expect(lastSyncLog()).toMatchObject({
      created: 1,
      updated: 19,
      deleted: 1,
      prunedCount: 1,
    });
  });

  it("restores a returning SKU even while the delist pass is refused", async () => {
    seedBranch("demo", 100);
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedOwnedProduct(
        id,
        i === 0 ? { inStock: false, delistedFromPos: true, delistedAt: "OLD_DELIST" } : {}
      );
    }

    await push(ids.slice(0, 10).map(feedItem));

    const back = savedDocs["products/prod_demo_sku000"];
    expect(back.delistedFromPos).toBe(false);
    expect(back.delistedAt).toBeNull();
    expect(back.inStock).toBe(true);
    expect(lastSyncLog()).toMatchObject({
      restoredCount: 1,
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
    });
    expect(delistedNow()).toHaveLength(0);
  });

  it("does not consume an ack or reset the baseline when every delist candidate moved", async () => {
    seedBranch("demo", 100);
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedOwnedProduct(id);
    }
    const feed = ids.slice(0, 60).map(feedItem);
    for (let i = 0; i < 3; i++) await push(feed);
    expect(savedDocs["branches/demo"].petpoojaDelistRefusalCount).toBe(3);

    savedDocs["branches/demo"] = {
      ...savedDocs["branches/demo"],
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T01:00:00Z",
    };
    for (const id of ids.slice(60)) hooks.simulate86Paths.add(`products/prod_demo_${id}`);

    await push(feed);

    expect(delistedNow()).toHaveLength(0);
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaItemCount: 100,
      petpoojaDelistRefusalCount: 3,
      petpoojaDelistBaselineAckCount: 3,
      petpoojaDelistBaselineAckAt: "2026-12-13T01:00:00Z",
    });
    expect(savedDocs["branches/demo"].petpoojaDelistBaselineLastAckCount).toBeUndefined();
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      delistSkippedMovedCount: 40,
      delistBaselineReset: false,
      delistBaselineAckCount: 0,
      skippedPruneReason: "delist_skipped_moved",
    });
  });

  it("preserves committed counts when a later delist chunk fails (partial prune)", async () => {
    // 750 owned: 600 present (80%) + 150 absent — two delist tx chunks.
    seedBranch("demo", 750);
    const goneIds: string[] = [];
    for (let i = 0; i < 150; i++) {
      const id = `gone${String(i).padStart(3, "0")}`;
      goneIds.push(id);
      seedOwnedProduct(id);
    }
    const feed = [];
    for (let i = 0; i < 600; i++) {
      seedOwnedProduct(`keep${String(i).padStart(3, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(3, "0")}`));
    }
    hooks.failDelistCommit = true;
    hooks.failDelistAfterWrites = 100; // first 100-write chunk commits, second fails

    const result = await push(feed);

    expect(result.prunedCount).toBe(100);
    expect(result.skippedPruneReason).toBe("prune_failed");
    expect(delistedNow()).toHaveLength(100);
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 100,
      deleted: 100,
      partialPrune: true,
      skippedPruneReason: "prune_failed",
    });
  });

  it("skips a missing-itemname row without aborting the chunk and preserves its previous doc", async () => {
    seedBranch("demo", 20);
    const badPath = seedOwnedProduct("bad", {
      name: "Original Bad",
      price: 321,
      inStock: true,
    });
    const feed: any[] = [
      { itemid: "bad", price: 100, itemcategoryid: "cat_1", in_stock: 1, item_attributeid: "1" },
      { itemid: "badnew", price: 100, itemcategoryid: "cat_1", in_stock: 1, item_attributeid: "1" },
    ];
    for (let i = 0; i < 19; i++) {
      seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(2, "0")}`));
    }

    const result = await push(feed);

    expect(result.itemCount).toBe(19);
    expect(savedDocs[badPath]).toMatchObject({
      name: "Original Bad",
      price: 321,
      inStock: true,
    });
    expect(savedDocs[badPath].delistedFromPos).toBeUndefined();
    expect(savedDocs["products/prod_demo_badnew"]).toBeUndefined();
    expect(savedDocs["products/prod_demo_keep00"].inStock).toBe(true);
    expect(lastSyncLog()).toMatchObject({ malformedItemCount: 2, created: 0, updated: 19 });
    expect(lastSyncLog().anomalyCensus).toMatchObject({ missing_itemname: 2 });
  });

  it("refuses the padded mass delist on a STAMP-LESS branch (prev=0, 100 owned / 10 present / 490 new)", async () => {
    seedBranch("demo", 0); // no petpoojaItemCount stamp at all
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedOwnedProduct(id);
    }
    const feed = [
      ...ids.slice(0, 10).map(feedItem),
      ...Array.from({ length: 490 }, (_v, i) => feedItem(`new${String(i).padStart(3, "0")}`)),
    ];

    const result = await push(feed);

    expect(result.itemCount).toBe(500);
    expect(delistedNow()).toHaveLength(0);
    for (const id of ids.slice(10)) {
      expect(savedDocs[`products/prod_demo_${id}`].inStock).toBe(true);
      expect(savedDocs[`products/prod_demo_${id}`].delistedFromPos).toBeUndefined();
    }
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
      delistKnownItems: 100,
    });
    // Refused stamp uses the ACTIVE denominator (100), not the padded
    // observed/valid counts (590/500).
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(100);
    expect(savedDocs["branches/demo"].petpoojaItemCountHighWater).toBe(100);
  });

  it("does not count absent delisted-dark ghost docs in the denominator", async () => {
    // 60 active + 40 ghosts, baseline already stamped at the acked 60.
    seedBranch("demo", 60);
    const feed = [];
    for (let i = 0; i < 60; i++) {
      seedOwnedProduct(`sku${String(i).padStart(3, "0")}`);
      feed.push(feedItem(`sku${String(i).padStart(3, "0")}`));
    }
    for (let i = 60; i < 100; i++) {
      seedOwnedProduct(`sku${String(i).padStart(3, "0")}`, {
        inStock: false,
        delistedFromPos: true,
        delistedAt: "OLD_DELIST",
      });
    }

    const result = await push(feed);

    expect(result.skippedPruneReason).toBeNull();
    expect(result.prunedCount).toBe(0);
    expect(savedDocs["branches/demo"]).toMatchObject({
      petpoojaItemCount: 60,
      petpoojaDelistRefusalCount: 0,
    });
    expect(lastSyncLog()).toMatchObject({
      prunedCount: 0,
      skippedPruneReason: null,
      delistKnownItems: 60,
    });
  });

  it("degrades (but stays catalogueReady) when 99 of 100 feed rows carry no usable name", async () => {
    seedBranch("demo", 100);
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `sku${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedOwnedProduct(id, { name: `Original ${id}` });
    }
    const feed: any[] = [
      feedItem("sku000"),
      ...ids.slice(1).map((id) => ({
        itemid: id,
        price: 100,
        itemcategoryid: "cat_1",
        in_stock: 1,
        item_attributeid: "1",
      })),
    ];

    const result = await push(feed);

    expect(result.itemCount).toBe(1);
    expect(result.catalogueReady).toBe(true);
    expect(result.syncState).toBe("degraded");
    expect(result.degradedReasons).toContain("malformed_items:99");
    expect(delistedNow()).toHaveLength(0);
    // Malformed rows preserve their previous docs untouched.
    expect(savedDocs["products/prod_demo_sku001"]).toMatchObject({
      name: "Original sku001",
      inStock: true,
    });
    expect(lastSyncLog()).toMatchObject({
      malformedItemCount: 99,
      catalogueReady: true,
      skippedPruneReason: null,
    });
  });

  it("skips numeric / object / whitespace itemname variants (not just absent) without poisoning the chunk", async () => {
    seedBranch("demo", 24);
    const badIds = ["badnum", "badobj", "badws", "badabsent"];
    for (const id of badIds) seedOwnedProduct(id, { name: `Original ${id}`, price: 321 });
    const feed: any[] = [
      { ...feedItem("badnum"), itemname: 123 },
      { ...feedItem("badobj"), itemname: { en: "Object Name" } },
      { ...feedItem("badws"), itemname: "   " },
      { itemid: "badabsent", price: 100, itemcategoryid: "cat_1", in_stock: 1, item_attributeid: "1" },
      { ...feedItem("badnew"), itemname: 42 },
    ];
    for (let i = 0; i < 19; i++) {
      seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
      feed.push(feedItem(`keep${String(i).padStart(2, "0")}`));
    }

    const result = await push(feed);

    expect(result.itemCount).toBe(19);
    expect(result.catalogueReady).toBe(true);
    expect(result.syncState).toBe("degraded");
    expect(result.degradedReasons).toContain("malformed_items:5");
    for (const id of badIds) {
      expect(savedDocs[`products/prod_demo_${id}`]).toMatchObject({
        name: `Original ${id}`,
        price: 321,
        inStock: true,
      });
      expect(savedDocs[`products/prod_demo_${id}`].delistedFromPos).toBeUndefined();
    }
    expect(savedDocs["products/prod_demo_badnew"]).toBeUndefined();
    expect(savedDocs["products/prod_demo_keep00"].inStock).toBe(true);
    expect(lastSyncLog()).toMatchObject({ malformedItemCount: 5, created: 0, updated: 19 });
    expect(lastSyncLog().anomalyCensus).toMatchObject({ missing_itemname: 5 });
  });

  it("reports guarded-tx commits made before a chunk failure on the FAILED row (created/updated split)", async () => {
    seedBranch("demo", 20);
    for (let i = 0; i < 20; i++) seedOwnedProduct(`keep${String(i).padStart(2, "0")}`);
    // First guarded tx (an existing doc) commits; the next guarded tx throws.
    // The new SKU in between is batch-buffered and never commits.
    hooks.failMenuGuardedTxAfterWrites = 1;
    const feed = [feedItem("keep00"), feedItem("brandnew"), feedItem("keep01")];

    await expect(push(feed)).rejects.toThrow("simulated guarded tx failure");

    const failed = syncLogRows()
      .map((k) => savedDocs[k])
      .find((r) => r?.status === "FAILED");
    expect(failed).toBeDefined();
    expect(failed).toMatchObject({
      status: "FAILED",
      partialWrite: true,
      chunksCommitted: 0,
      itemsCommitted: 1,
      created: 0,
      updated: 1,
    });
    // The first guarded write really landed; the failed and buffered ones did not.
    expect(savedDocs["products/prod_demo_keep00"].inStock).toBe(true);
    expect(savedDocs["products/prod_demo_brandnew"]).toBeUndefined();
    expect(savedDocs["branches/demo"].petpoojaItemCount).toBe(20);
  });

  it("writes a FAILED partial sync-log row when the branch stamp fails after ingest", async () => {
    seedBranch("demo", 0);
    hooks.failBranchStamp = true;

    await expect(push([feedItem("new1"), feedItem("new2")])).rejects.toThrow(
      "simulated branch stamp failure"
    );

    expect(savedDocs["products/prod_demo_new1"]).toMatchObject({ inStock: true });
    const failed = syncLogRows()
      .map((k) => savedDocs[k])
      .find((r) => r?.status === "FAILED");
    expect(failed).toBeDefined();
    expect(failed).toMatchObject({
      status: "FAILED",
      partialWrite: true,
      itemsCommitted: 2,
    });
    expect(String(failed.error)).toContain("simulated branch stamp failure");
  });
});
