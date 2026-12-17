import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Regression: a staff 86 must survive a stale vendor menu snapshot.
 *
 * Timeline this test pins down:
 *   1. Staff 86 lands in Firestore (`inStock: false`) before the sync runs.
 *   2. The outbound POS push of that 86 fails, so the server ledger holds a
 *      PENDING `pos_sync_divergences` row (`wantInStock: false`) — the POS has
 *      not been told about the 86 yet.
 *   3. The next menu sync applies a vendor feed whose `in_stock=1` predates
 *      that push. While the divergence row exists, the sync must write NO
 *      stock verdict for the item, so the staff 86 survives.
 *   4. The POS accepts the push, the divergence row is cleared (deleted),
 *      and the next sync's vendor `in_stock=1` then applies normally.
 *
 * A control item with no divergence row takes the vendor verdict in the
 * first sync, proving the fence is scoped to the diverged item rather than
 * blanket-preserving every local stock state.
 */

const { mockDb, savedDocs, writeLog } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: string[] = [];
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
        writeLog.push(`set ${path}`);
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
          for (const p of pending) {
            await p.ref.set(p.data, p.opts);
          }
          pending.length = 0;
        }),
      };
    },
    // The sync does not batch-read, but provide it so a future change cannot
    // silently degrade to one read per SKU in this double.
    getAll: vi.fn(async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get()))),
  };

  return { mockDb, savedDocs, writeLog };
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

// The real captured Push Menu body: 2 items, both `in_stock: "2"` in the
// capture. Each sync below overrides both to the §22 In Stock value `1`.
const REAL_PUSH = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/petpooja-menupush-sample.json"), "utf8")
);

const BRANCH = "demo";
const REAL_ITEM_IDS = (REAL_PUSH.items as any[]).map((i) => String(i.itemid));

const latestSyncLog = () =>
  Object.keys(savedDocs)
    .filter((p) => p.startsWith("petpooja_sync_logs/"))
    .map((p) => savedDocs[p])
    .at(-1);
const product = (itemId: string) => savedDocs[`products/prod_${BRANCH}_${itemId}`];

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

/** The vendor snapshot: every item explicitly In Stock (`in_stock: 1`). */
function vendorSnapshotInStock() {
  const body = JSON.parse(JSON.stringify(REAL_PUSH));
  for (const item of body.items) item.in_stock = 1;
  return body;
}

let prevMock: boolean;
let prevStockPushEnabled: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writeLog.length = 0;
  prevMock = config.mock.petpoojaPos;
  prevStockPushEnabled = config.petpooja.stockPushEnabled;
  // Mock mode keeps the POS delisting pass out of this file: this test is
  // about the pending-divergence stock fence only.
  config.mock.petpoojaPos = true;
  // #16: the divergence fence only exists with outbound stock push enabled.
  config.petpooja.stockPushEnabled = true;
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "31z58ciw0h" };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  config.petpooja.stockPushEnabled = prevStockPushEnabled;
});

describe("regression — staff 86 vs pending POS divergence", () => {
  it("survives vendor in_stock=1 while the divergence row is pending, then vendor 1 applies once the row is cleared", async () => {
    const [divergedId, controlId] = REAL_ITEM_IDS;
    const divergencePath = `pos_sync_divergences/${BRANCH}_${divergedId}`;

    // 1. Staff 86, landed before this sync's snapshot.
    seedProduct(divergedId, { inStock: false, manuallySoldOut: true });
    // Control: also locally out of stock, but with NO pending divergence.
    seedProduct(controlId, { inStock: false });

    // 2. The POS push of the 86 failed: a PENDING divergence row exists.
    savedDocs[divergencePath] = {
      branchId: BRANCH,
      itemId: divergedId,
      productId: `prod_${BRANCH}_${divergedId}`,
      wantInStock: false,
      attempts: 0,
      lastError: "petpooja 503",
    };

    // 3. The vendor snapshot predates the POS push and asserts In Stock.
    const body = vendorSnapshotInStock();
    await syncPetpoojaMenu(BRANCH, undefined, body);

    // The diverged item keeps the staff 86…
    expect(product(divergedId).inStock).toBe(false);
    // …while the non-diverged control takes the vendor verdict normally.
    expect(product(controlId).inStock).toBe(true);
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceCount: 1,
      pendingPosDivergencePreservedCount: 1,
      pendingPosDivergenceLoadFailed: false,
    });

    // 4. The POS accepts the push and the divergence row is cleared
    //    (resolvePosSyncDivergence deletes it): the very next sync's
    //    vendor `in_stock=1` now applies.
    delete savedDocs[divergencePath];
    await syncPetpoojaMenu(BRANCH, undefined, body);

    expect(product(divergedId).inStock).toBe(true);
    expect(latestSyncLog()).toMatchObject({
      pendingPosDivergenceCount: 0,
      pendingPosDivergencePreservedCount: 0,
      pendingPosDivergenceLoadFailed: false,
    });
  });
});
