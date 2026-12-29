import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Combined regression tests for three small production fixes:
 *  1. orderPush.normalizeCustomerPhone: 11-digit `0…` trunk numbers map to the
 *     Indian `+91` national form (never `+98` Iran), and 10-digit `0…` trunk
 *     strings are rejected instead of accepted as mobiles.
 *  2. pricing.engine.computeSnapshotPricing: `decision.fee` (e.g. fallback
 *     branch packaging fee `10.006`) is rounded to 2 decimals once before paise
 *     conversion, so receipt `packagingFee`, GST and `grandTotal` reconcile.
 *  3. menuSyncWebhook per-SKU guarded write loop: bounded 40s budget from
 *     handler start. On exceeding it, the loop stops starting new per-SKU writes
 *     and fails with a retryable outcome (HTTP 503 via `menuSyncFailureStatus`)
 *     so `guardPetpoojaReplay` releases its claim on `finish` (instead of a 60s
 *     timeout holding the claim for 30 min). An idempotent redelivery then
 *     completes, and small menus sync normally.
 */

const { mockDb, savedDocs, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoSeq = 0;

  const clone = (value: any): any => {
    if (value === undefined || value === null || typeof value !== "object") return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) return value.map(clone);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out;
  };

  const applySet = (path: string, data: any, opts?: any) => {
    const exists = Object.prototype.hasOwnProperty.call(savedDocs, path);
    savedDocs[path] =
      opts?.merge && exists
        ? { ...savedDocs[path], ...clone(data) }
        : clone(data);
  };

  const hooks = {
    /** Optional hook invoked on each product transaction read. */
    onProductTxRead: undefined as undefined | (() => void),
  };

  const docRef = (col: string, id?: string): any => {
    const docId = id ?? `auto_${++autoSeq}`;
    const path = `${col}/${docId}`;
    return {
      id: docId,
      path,
      get: async () => ({
        id: docId,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
        ref: docRef(col, docId),
      }),
      set: async (data: any, opts?: any) => applySet(path, data, opts),
      update: async (data: any) => {
        applySet(path, data, { merge: true });
      },
      delete: async () => {
        delete savedDocs[path];
      },
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("Document already exists");
          err.code = 6; // ALREADY_EXISTS (gRPC)
          throw err;
        }
        applySet(path, data);
      },
    };
  };

  const makeQuery = (
    col: string,
    filters: Array<{ field: string; value: any }> = [],
    max = Infinity,
    afterId = ""
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      makeQuery(col, [...filters, { field, value }], max, afterId),
    orderBy: (_field: string) => makeQuery(col, filters, max, afterId),
    limit: (n: number) => makeQuery(col, filters, n, afterId),
    startAfter: (doc: any) =>
      makeQuery(col, filters, max, String(doc?.id ?? doc?.ref?.id ?? doc ?? "")),
    get: async () => {
      const entries = Object.keys(savedDocs)
        .filter((path) => {
          const rest = path.slice(col.length + 1);
          return path.startsWith(`${col}/`) && rest && !rest.includes("/");
        })
        .map((path) => ({ path, id: path.slice(col.length + 1) }))
        .filter((e) => e.id > afterId)
        .filter((e) =>
          filters.every((f) => savedDocs[e.path]?.[f.field] === f.value)
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, max);
      const docs = entries.map((e) => ({
        id: e.id,
        ref: docRef(col, e.id),
        exists: true,
        data: () => clone(savedDocs[e.path]),
      }));
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      ...makeQuery(col),
      doc: (id?: string) => docRef(col, id),
      add: async (data: any) => {
        const ref = docRef(col);
        await ref.set(data);
        return ref;
      },
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
    batch: () => {
      const ops: Array<{ ref: any; data: any; opts?: any }> = [];
      return {
        set: (ref: any, data: any, opts?: any) => {
          ops.push({ ref, data, opts });
        },
        commit: async () => {
          for (const op of ops) applySet(op.ref.path, op.data, op.opts);
        },
      };
    },
    runTransaction: async (fn: any) => {
      // Firestore Transaction writes are buffered synchronously and applied
      // when the callback resolves; applying on the synchronous tx.set/delete
      // calls below matches that commit boundary for these tests.
      const tx = {
        get: async (ref: any) => {
          if (String(ref.path).startsWith("products/")) {
            hooks.onProductTxRead?.();
          }
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => {
          applySet(ref.path, data, opts);
        },
        update: (ref: any, data: any) => {
          applySet(ref.path, data, { merge: true });
        },
        delete: (ref: any) => {
          delete savedDocs[ref.path];
        },
      };
      return fn(tx);
    },
  };

  return { mockDb, savedDocs, hooks };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    delete: () => "MOCK_DELETE",
    arrayUnion: (item: any) => [item],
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

import { normalizeCustomerPhone } from "../src/modules/petpooja/orderPush";
import { computeSnapshotPricing } from "../src/modules/payments/pricing.engine";
import {
  syncPetpoojaMenu,
  menuSyncFailureStatus,
} from "../src/modules/petpooja/menuSyncWebhook";
import { guardPetpoojaReplay } from "../src/core/petpoojaReplayGuard";
import { respondRouteError } from "../src/core/httpErrors";
import { config } from "../src/config/env";

// ---------------------------------------------------------------------------
// Fix 1 — normalizeCustomerPhone
// ---------------------------------------------------------------------------

describe("Fix 1: normalizeCustomerPhone trunk-prefix handling", () => {
  it("maps 11-digit 09876543210 to +919876543210 (Indian +91, never +98 Iran)", () => {
    expect(normalizeCustomerPhone("09876543210")).toBe("+919876543210");
    expect(normalizeCustomerPhone("09876543210")).not.toBe("+9876543210");
  });

  it("keeps 91-prefixed and +91-prefixed numbers unchanged in shape", () => {
    expect(normalizeCustomerPhone("919876543210")).toBe("+919876543210");
    expect(normalizeCustomerPhone("+919876543210")).toBe("+919876543210");
  });

  it("keeps plain 10-digit mobiles unchanged", () => {
    // Note: the literal "9876543210" is in orderPush's pre-existing DUMMY_PHONES
    // placeholder set (line 60, outside this fix's edit scope), so it is still
    // refused by design; other 10-digit mobiles pass through unchanged.
    expect(normalizeCustomerPhone("9876543211")).toBe("9876543211");
    expect(normalizeCustomerPhone("9825012345")).toBe("9825012345");
    expect(normalizeCustomerPhone("9876543210")).toBe("");
  });

  it("rejects 10-digit inputs starting with 0 (landline / trunk form)", () => {
    expect(normalizeCustomerPhone("0123456789")).toBe("");
    expect(normalizeCustomerPhone("0261222222")).toBe("");
  });

  it("still refuses non-phones, dummy numbers and double-zero trunk garbage", () => {
    expect(normalizeCustomerPhone("")).toBe("");
    expect(normalizeCustomerPhone(null)).toBe("");
    expect(normalizeCustomerPhone("abc")).toBe("");
    expect(normalizeCustomerPhone("00123456789")).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Fix 2 — packagingFee rounding parity
// ---------------------------------------------------------------------------

function priceWithPackaging(fee: number) {
  const items = [
    { id: "l1", productId: "burger", name: "Burger", price: 100, quantity: 1 },
  ];
  return computeSnapshotPricing({
    items,
    orderType: "takeaway",
    branchId: "b1",
    products: new Map([["burger", { price: 100, inStock: true }]]),
    branchConfig: {
      packagingFee: fee,
      branchPackagingFee: fee,
      packaging: null,
      monthlyFeePaise: 250_000,
    },
  });
}

function expectReceiptSumConsistent(r: ReturnType<typeof computeSnapshotPricing>) {
  const totalPaise = Math.round(r.grandTotal * 100);
  expect(r.split.totalAmountPaise).toBe(totalPaise);
  expect(totalPaise).toBe(
    Math.round(r.foodSubtotal * 100) -
      Math.round(r.discount * 100) -
      Math.round(r.loyaltyDiscount * 100) +
      Math.round(r.packagingFee * 100) +
      Math.round(r.deliveryFee * 100) +
      Math.round(r.gst * 100)
  );
  expect(Math.round(r.cgst * 100) + Math.round(r.sgst * 100)).toBe(
    Math.round(r.gst * 100)
  );
  expect(Math.round(r.foodGst * 100) + Math.round(r.packagingGst * 100)).toBe(
    Math.round(r.gst * 100)
  );
  expect(Number(r.packagingFee.toFixed(2))).toBe(r.packagingFee);
}

describe("Fix 2: packagingFee is rounded to 2 decimals before paise and GST", () => {
  it("rounds fallback 10.006 to 10.01 on the receipt and reconciles GST/grandTotal", () => {
    const r = priceWithPackaging(10.006);
    expect(r.packagingFee).toBe(10.01);
    // Paise-exact legs: food 100.00 (GST 5.00 = 500p), packaging 10.01
    // (1001p, 5% GST = round(50.05) = 50p = 0.50). Grand = 11551p = ₹115.51.
    expect(r.packagingGst).toBe(0.5);
    expect(r.foodGst).toBe(5);
    expect(r.gst).toBe(5.5);
    expect(r.grandTotal).toBe(115.51);
    expectReceiptSumConsistent(r);
  });

  it("does not regress exact 10.00 or 7.5 packaging fees", () => {
    const ten = priceWithPackaging(10);
    expect(ten.packagingFee).toBe(10);
    expect(ten.grandTotal).toBe(115.5); // 100 + 10 + 5 + 0.5
    expectReceiptSumConsistent(ten);

    const sevenHalf = priceWithPackaging(7.5);
    expect(sevenHalf.packagingFee).toBe(7.5);
    // Packaging GST = round(750 * 0.05) = 38p = 0.38 -> grand 112.88.
    expect(sevenHalf.grandTotal).toBe(112.88);
    expectReceiptSumConsistent(sevenHalf);
  });
});

// ---------------------------------------------------------------------------
// Fix 3 — menu sync per-SKU write deadline + replay-claim release
// ---------------------------------------------------------------------------

const BRANCH_ID = "demo";
const REST_ID = "31z58ciw0h";

interface FakeResponse extends EventEmitter {
  statusCode: number;
  body?: unknown;
  status(code: number): FakeResponse;
  json(payload: unknown): FakeResponse;
}

function makeResponse(): FakeResponse {
  const res = new EventEmitter() as FakeResponse;
  res.statusCode = 200;
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

function seedLiveBranchAndExistingSkus(count: number) {
  savedDocs[`branch_secrets/${BRANCH_ID}`] = { petpoojaStoreId: REST_ID };
  savedDocs[`branches/${BRANCH_ID}`] = {
    name: "Demo Outlet",
    petpoojaStoreId: REST_ID,
    petpoojaItemCount: count,
  };
  for (let i = 1; i <= count; i++) {
    const itemId = `sku_${i}`;
    savedDocs[`products/prod_${BRANCH_ID}_${itemId}`] = {
      id: `prod_${BRANCH_ID}_${itemId}`,
      branchId: BRANCH_ID,
      petpoojaItemId: itemId,
      restId: REST_ID,
      name: `Old Name ${i}`,
      price: 50,
      inStock: true,
      stockVersion: 1,
    };
  }
}

function menuPushBody(count: number) {
  return {
    success: "1",
    // Real menu pushes nest the code under restaurants[].details.menusharingcode
    // with NO top-level rest_id (a bare top-level rest_id with no status/stock
    // keys is classified by the replay guard as the read-only store-status poll).
    restaurants: [{ restaurantid: "5439", details: { menusharingcode: REST_ID } }],
    categories: [{ categoryid: "cat_1", categoryname: "Burgers" }],
    items: Array.from({ length: count }, (_, idx) => ({
      itemid: `sku_${idx + 1}`,
      itemname: `Fresh Name ${idx + 1}`,
      price: 120,
      itemcategoryid: "cat_1",
      in_stock: 1,
      item_attributeid: "1",
    })),
  };
}

const replayClaimDocs = () =>
  Object.keys(savedDocs).filter((k) =>
    k.startsWith("petpooja_webhook_replays/")
  );
const syncLogRows = () =>
  Object.keys(savedDocs)
    .filter((k) => k.startsWith("petpooja_sync_logs/"))
    .map((k) => savedDocs[k]);

/**
 * Runs the /petpooja/menu-sync route pipeline (replay guard -> sync handler ->
 * menuSyncFailureStatus + respondRouteError on error -> `finish` -> settlement),
 * matching functions/src/index.ts:2056-2111 and core/petpoojaReplayGuard.ts.
 */
async function runMenuPushRoute(payload: any) {
  const req: any = {
    path: "/petpooja/menu-sync",
    headers: {},
    body: payload,
    rawBody: JSON.stringify(payload),
    petpoojaAuthenticated: true,
  };
  const res = makeResponse();
  let admitted = false;
  await guardPetpoojaReplay(req, res, () => {
    admitted = true;
  });
  if (admitted) {
    try {
      const result = await syncPetpoojaMenu(BRANCH_ID, undefined, payload);
      res.status(200).json({ success: "1", itemCount: result.itemCount });
    } catch (err: any) {
      const status = menuSyncFailureStatus(err);
      respondRouteError(res as any, err, status, {
        scope: "petpooja/menu-sync",
        message: "Menu webhook failed",
        code: "MENU_WEBHOOK_FAILED",
      });
    }
  }
  res.emit("finish");
  if (req.petpoojaReplaySettlement) {
    await req.petpoojaReplaySettlement;
  }
  // Allow the EventEmitter's async release/complete chain to finish.
  await new Promise<void>((resolve) => setImmediate(resolve));
  return {
    status: res.statusCode,
    body: res.body as any,
    admitted,
  };
}

describe("Fix 3: menu sync write-budget deadline releases replay claim for redelivery", () => {
  let prevMockPetpoojaPos: boolean;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    hooks.onProductTxRead = undefined;
    prevMockPetpoojaPos = config.mock.petpoojaPos;
    config.mock.petpoojaPos = false; // live path; per-SKU guarded transactions
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMockPetpoojaPos;
    hooks.onProductTxRead = undefined;
    vi.restoreAllMocks();
  });

  it("stops starting new per-SKU writes past 40s, answers retryable 503 and RELEASES the replay claim, then redelivery completes", async () => {
    const SKU_COUNT = 8;
    seedLiveBranchAndExistingSkus(SKU_COUNT);
    const body = menuPushBody(SKU_COUNT);

    let fakeNowMs = 1_700_000_000_000;
    const dateNowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => fakeNowMs);

    let perSkuTxStarted = 0;
    hooks.onProductTxRead = () => {
      perSkuTxStarted++;
      // Each per-SKU transaction is slow: 18 seconds of wall-clock time.
      // SKU 1 starts at elapsed 0s (->18s), SKU 2 at 18s (->36s),
      // SKU 3 at 36s (->54s). Before SKU 4 the loop sees elapsed 54s >= 40s
      // and must STOP without starting SKU 4..8.
      fakeNowMs += 18_000;
    };

    const first = await runMenuPushRoute(body);
    dateNowSpy.mockRestore();

    expect(first.admitted).toBe(true);
    expect(first.status).toBe(503);
    expect(first.status).toBeGreaterThanOrEqual(500);
    // Stopped after budget was exceeded — only 3 slow per-SKU txs started.
    expect(perSkuTxStarted).toBe(3);
    expect(perSkuTxStarted).toBeLessThan(SKU_COUNT);
    // Elapsed stayed below the 60s Cloud Function timeout.
    expect(fakeNowMs - 1_700_000_000_000).toBe(54_000);

    // Replay claim was RELEASED (not left `claimed` for 30 min, and not
    // stamped `completed`), so an identical redelivery is not a 409.
    expect(replayClaimDocs()).toEqual([]);
    // Branch lease released in `finally` too.
    expect(
      Object.keys(savedDocs).filter((k) => k.startsWith("scheduler_locks/"))
    ).toEqual([]);

    // Partial run recorded FAILED (partial write), never COMPLETED, and the
    // delist/branch-stamp pass did NOT run against a partial catalogue.
    const logs = syncLogRows();
    expect(logs.some((l) => l.status === "FAILED" && l.partialWrite === true)).toBe(
      true
    );
    expect(logs.some((l) => l.status === "COMPLETED")).toBe(false);
    expect(savedDocs[`branches/${BRANCH_ID}`].petpoojaItemCount).toBe(SKU_COUNT);
    const committedDocs = Object.keys(savedDocs)
      .filter((k) => k.startsWith(`products/prod_${BRANCH_ID}_`))
      .map((k) => savedDocs[k]);
    expect(committedDocs.every((d) => d.delistedFromPos !== true)).toBe(true);

    // Redelivery of the exact same body: passes the replay guard (200, not 409)
    // and completes every SKU idempotently now that writes are fast.
    perSkuTxStarted = 0;
    hooks.onProductTxRead = () => {
      perSkuTxStarted++;
    };
    const redelivery = await runMenuPushRoute(body);
    expect(redelivery.status).toBe(200);
    expect(redelivery.admitted).toBe(true);
    expect(perSkuTxStarted).toBe(SKU_COUNT);
    for (let i = 1; i <= SKU_COUNT; i++) {
      const doc = savedDocs[`products/prod_${BRANCH_ID}_sku_${i}`];
      expect(doc.name).toBe(`Fresh Name ${i}`);
      expect(doc.price).toBe(120);
      expect(doc.inStock).toBe(true);
    }
    expect(syncLogRows().some((l) => l.status === "COMPLETED")).toBe(true);
  });

  it("leaves a small menu completely unaffected: all SKUs write in guarded txs and return 200", async () => {
    const SKU_COUNT = 4;
    seedLiveBranchAndExistingSkus(SKU_COUNT);
    let perSkuTxStarted = 0;
    hooks.onProductTxRead = () => {
      perSkuTxStarted++;
    };

    const res = await runMenuPushRoute(menuPushBody(SKU_COUNT));
    expect(res.status).toBe(200);
    expect(res.admitted).toBe(true);
    expect(perSkuTxStarted).toBe(SKU_COUNT);
    for (let i = 1; i <= SKU_COUNT; i++) {
      expect(savedDocs[`products/prod_${BRANCH_ID}_sku_${i}`].name).toBe(
        `Fresh Name ${i}`
      );
    }
    expect(savedDocs[`branches/${BRANCH_ID}`].petpoojaItemCount).toBe(SKU_COUNT);
    const logs = syncLogRows();
    expect(logs.some((l) => l.status === "COMPLETED")).toBe(true);
    expect(logs.some((l) => l.status === "FAILED")).toBe(false);
    // A 200 response stamps the claim `completed` (normal dedup, no leak).
    expect(replayClaimDocs().length).toBe(1);
    const claim = savedDocs[replayClaimDocs()[0]];
    expect(claim.state).toBe("completed");
  });
});
