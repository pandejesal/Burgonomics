import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * A direct client staff 86 flips `inStock`/`isAvailable`/`available` without
 * bumping `stockVersion`. When the POS push then fails, no server writer
 * fences the toggle either, so a menu sync holding a pre-toggle snapshot can
 * pass its version check and re-list the item. This trigger is the fence:
 * it bumps `stockVersion` in a transaction whenever stock changed in a write
 * that did not already bump it — and its own bump must not re-fire it.
 */

const { mockDb, savedDocs, writeLog } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: string[] = [];
  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const refs = new Map<string, any>();
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    const cached = refs.get(path);
    if (cached) return cached;
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        writeLog.push(`set ${path}`);
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
      update: vi.fn(async (data: any) => {
        writeLog.push(`update ${path}`);
        savedDocs[path] = { ...savedDocs[path], ...data };
      }),
    };
    refs.set(path, ref);
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => ({
          exists: Object.prototype.hasOwnProperty.call(savedDocs, ref.path),
          data: () => clone(savedDocs[ref.path]),
        }),
        update: async (ref: any, data: any) => {
          writeLog.push(`update ${ref.path}`);
          savedDocs[ref.path] = { ...savedDocs[ref.path], ...data };
        },
        set: async (ref: any, data: any) => {
          writeLog.push(`set ${ref.path}`);
          savedDocs[ref.path] = { ...savedDocs[ref.path], ...data };
        },
      })
    ),
  };

  return { mockDb, savedDocs, writeLog };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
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

const { writtenTriggers } = vi.hoisted(() => {
  const writtenTriggers: Array<{ config: any; handler: any }> = [];
  return { writtenTriggers };
});

vi.mock("firebase-functions/v2/firestore", () => ({
  onDocumentWritten: (config: any, handler: any) => {
    writtenTriggers.push({ config, handler });
    return handler;
  },
  onDocumentCreated: (config: any, handler: any) => {
    writtenTriggers.push({ config, handler });
    return handler;
  },
}));

import {
  needsStockVersionBump,
  stockVersionOf,
} from "../src/modules/products/stockVersionTrigger";

const PRODUCT = "prod_stock_1";
const PATH = `products/${PRODUCT}`;

const BEFORE = {
  id: PRODUCT,
  name: "Smash Burger",
  inStock: true,
  isAvailable: true,
  available: true,
  stockVersion: 3,
};

/** A client staff 86 with a failed POS push: stock flips, version does not. */
const STAFF_86 = { ...BEFORE, inStock: false, isAvailable: false, available: false };

function eventFor(before: any, after: any) {
  const ref = mockDb.collection("products").doc(PRODUCT);
  return {
    params: { productId: PRODUCT },
    data: {
      before: { exists: before !== null, data: () => before },
      after: { exists: after !== null, data: () => after, ref },
    },
  };
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writeLog.length = 0;
  savedDocs[PATH] = JSON.parse(JSON.stringify(STAFF_86));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("needsStockVersionBump — the unfenced client toggle", () => {
  it("is true when stock flips without a version bump (client 86, failed POS push)", () => {
    expect(needsStockVersionBump(BEFORE, STAFF_86)).toBe(true);
  });

  it("is true when only one availability alias flips", () => {
    expect(needsStockVersionBump(BEFORE, { ...BEFORE, available: false })).toBe(true);
    expect(needsStockVersionBump(BEFORE, { ...BEFORE, isAvailable: false })).toBe(true);
  });

  it("is false when the same write already bumped stockVersion (server writer)", () => {
    expect(needsStockVersionBump(BEFORE, { ...STAFF_86, stockVersion: 4 })).toBe(false);
  });

  it("is false when stock did not change (including this trigger's own bump write)", () => {
    expect(needsStockVersionBump(STAFF_86, { ...STAFF_86, stockVersion: 4 })).toBe(false);
    expect(needsStockVersionBump(BEFORE, { ...BEFORE, name: "Renamed" })).toBe(false);
  });

  it("is false for a create (no before) and a delete (no after)", () => {
    expect(needsStockVersionBump(null, STAFF_86)).toBe(false);
    expect(needsStockVersionBump(BEFORE, null)).toBe(false);
  });

  it("normalises an absent stockVersion to 0 on both sides", () => {
    expect(stockVersionOf({})).toBe(0);
    expect(stockVersionOf(null)).toBe(0);
    const { stockVersion: _drop, ...noVersion } = BEFORE;
    expect(needsStockVersionBump(noVersion, { ...noVersion, inStock: false })).toBe(true);
  });
});

describe("the products stockVersion trigger", () => {
  const latestTrigger = () => writtenTriggers[writtenTriggers.length - 1];

  it("registers on products/{productId}", () => {
    expect(latestTrigger()).toBeDefined();
    expect(latestTrigger().config.document).toBe("products/{productId}");
  });

  it("bumps stockVersion transactionally for an unfenced staff 86, keeping the toggle", async () => {
    await latestTrigger().handler(eventFor(BEFORE, STAFF_86));

    expect(savedDocs[PATH].stockVersion).toBe(4);
    expect(savedDocs[PATH].inStock).toBe(false);
    expect(savedDocs[PATH].isAvailable).toBe(false);
    expect(savedDocs[PATH].available).toBe(false);
    expect(writeLog).toEqual([`update ${PATH}`]);
    expect(mockDb.runTransaction).toHaveBeenCalled();
  });

  it("does not double-bump when the document was already fenced since the snapshot", async () => {
    // A server writer bumped the version after this event's snapshot landed.
    savedDocs[PATH] = { ...STAFF_86, stockVersion: 9 };

    await latestTrigger().handler(eventFor(BEFORE, STAFF_86));

    expect(savedDocs[PATH].stockVersion).toBe(9);
  });

  it("writes nothing when the toggle already carried a version bump", async () => {
    savedDocs[PATH] = { ...STAFF_86, stockVersion: 4 };

    await latestTrigger().handler(eventFor(BEFORE, { ...STAFF_86, stockVersion: 4 }));

    expect(writeLog).toEqual([]);
    expect(savedDocs[PATH].stockVersion).toBe(4);
  });

  it("is self-terminating: its own bump write re-fires and writes nothing more", async () => {
    await latestTrigger().handler(eventFor(BEFORE, STAFF_86));
    const fenced = JSON.parse(JSON.stringify(savedDocs[PATH])); // stockVersion now 4
    const writesAfterBump = writeLog.length;

    await latestTrigger().handler(eventFor(STAFF_86, fenced));

    expect(writeLog.length).toBe(writesAfterBump);
    expect(savedDocs[PATH].stockVersion).toBe(4);
  });

  it("writes nothing for a create, a delete, or an unrelated edit", async () => {
    await latestTrigger().handler(eventFor(null, STAFF_86));
    await latestTrigger().handler(eventFor(BEFORE, null));
    await latestTrigger().handler(eventFor(BEFORE, { ...BEFORE, name: "Renamed" }));

    expect(writeLog).toEqual([]);
  });
});

describe("route wiring", () => {
  const source = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");

  it("exports the trigger from src/index.ts", () => {
    expect(source).toMatch(
      /export\s*\{[^}]*onProductStockVersionBump[^}]*\}\s*from\s*"\.\/modules\/products\/stockVersionTrigger"/
    );
  });
});
