import { describe, it, expect, vi, beforeEach } from "vitest";

// Guest-cart cleanup (P2): the old worker read the oldest 500 stale carts
// overall and only then filtered by guest_/anon_ prefix, so 500+ stale
// non-guest carts starved it forever. It also counted docs before commit and
// swallowed commit failures into a success-shaped result.
const { mockDb, store, control } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const control = { failCommit: false };

  function makeDoc(path: string) {
    return {
      path,
      id: path.slice(path.lastIndexOf("/") + 1),
      ref: null as any,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      set: async (data: any) => { store.set(path, data); },
      delete: async () => { store.delete(path); },
      collection: (name: string) => queryRef(`${path}/${name}`),
      listCollections: async () => [],
    };
  }

  function queryRef(
    path: string,
    filters: Array<[string, string, any]> = [],
    cursorId: string | undefined = undefined,
    limitVal: number | undefined = undefined,
  ) {
    const api: any = {
      path,
      doc: (id: string) => makeDoc(`${path}/${id}`),
      orderBy: () => api,
      where: (field: string, op: string, value: any) =>
        queryRef(path, [...filters, [String(field), op, value]], cursorId, limitVal),
      startAfter: (cursor: any) => {
        const id = typeof cursor === "string" ? cursor : cursor?.id;
        return queryRef(path, filters, id, limitVal);
      },
      limit: (n: number) => queryRef(path, filters, cursorId, n),
      get: async () => {
        let ids = [...store.keys()]
          .filter((p) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/"))
          .map((p) => p.slice(path.length + 1))
          .sort();
        if (cursorId !== undefined) ids = ids.filter((id) => id > cursorId);
        ids = ids.filter((id) =>
          filters.every(([field, op, value]) => {
            const actual = field === "__name__" ? id : store.get(`${path}/${id}`)?.[field];
            const actualMs =
              actual && typeof actual === "object" && typeof actual.toMillis === "function"
                ? actual.toMillis()
                : actual;
            const valueMs =
              value && typeof value === "object" && typeof value.toMillis === "function"
                ? value.toMillis()
                : value;
            switch (op) {
              case ">=": return actualMs >= valueMs;
              case ">": return actualMs > valueMs;
              case "<": return actualMs < valueMs;
              case "<=": return actualMs <= valueMs;
              default: return actualMs === valueMs;
            }
          }),
        );
        if (limitVal !== undefined) ids = ids.slice(0, limitVal);
        const docs = ids.map((id) => {
          const ref = makeDoc(`${path}/${id}`);
          ref.ref = ref;
          return { id, ref, data: () => store.get(`${path}/${id}`) };
        });
        return { docs, empty: docs.length === 0 };
      },
    };
    return api;
  }

  const mockDb: any = {
    collection: (name: string) => queryRef(name),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => store.delete(ref.path)),
        set: (ref: any, data: any) => ops.push(() => store.set(ref.path, data)),
        commit: async () => {
          if (control.failCommit) throw new Error("simulated commit failure");
          for (const op of ops) op();
        },
      };
    },
    recursiveDelete: async (ref: any) => {
      for (const p of [...store.keys()]) {
        if (p === ref.path || p.startsWith(`${ref.path}/`)) store.delete(p);
      }
    },
  };

  return { mockDb, store, control };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    delete: () => "MOCK_DELETE",
  };
  const FieldPath = { documentId: () => "__name__" };
  const Timestamp = { fromMillis: (ms: number) => ({ toMillis: () => ms }) };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  firestoreFn.Timestamp = Timestamp;
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
      messaging: vi.fn(() => ({})),
      storage: storageFn,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    Timestamp,
    auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
    messaging: vi.fn(() => ({})),
    storage: storageFn,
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

import { cleanupExpiredGuestSessionsWorker } from "../src/modules/auth/triggers";

const DAY_MS = 24 * 60 * 60 * 1000;
const ts = (ms: number) => ({ toMillis: () => ms });

function seed() {
  store.clear();
  control.failCommit = false;
  const now = Date.now();
  for (let i = 0; i < 600; i++) {
    const id = `user_${String(i).padStart(4, "0")}`;
    store.set(`carts/${id}`, { updatedAt: ts(now - 30 * DAY_MS), items: [] });
  }
  store.set("carts/guest_stale1", { updatedAt: ts(now - 10 * DAY_MS), items: [] });
  store.set("carts/anon_stale1", { updatedAt: ts(now - 9 * DAY_MS), items: [] });
  store.set("carts/guest_fresh1", { updatedAt: ts(now - 1 * DAY_MS), items: [] });
}

describe("cleanupExpiredGuestSessionsWorker (P2)", () => {
  beforeEach(seed);

  it("cleans stale guest/anon carts despite 600 older stale non-guest carts", async () => {
    await expect(cleanupExpiredGuestSessionsWorker()).resolves.toEqual({
      cleanedCartsCount: 2,
    });
    expect(store.has("carts/guest_stale1")).toBe(false);
    expect(store.has("carts/anon_stale1")).toBe(false);
    expect(store.has("carts/guest_fresh1")).toBe(true);
    expect(store.has("carts/user_0000")).toBe(true);
    expect(store.has("carts/user_0599")).toBe(true);
  });

  it("surfaces a batch commit failure instead of returning a success count", async () => {
    control.failCommit = true;
    await expect(cleanupExpiredGuestSessionsWorker()).rejects.toThrow(
      "simulated commit failure",
    );
    expect(store.has("carts/guest_stale1")).toBe(true);
    expect(store.has("carts/anon_stale1")).toBe(true);
  });

  it("returns zero and deletes nothing when no guest cart is stale", async () => {
    store.delete("carts/guest_stale1");
    store.delete("carts/anon_stale1");
    await expect(cleanupExpiredGuestSessionsWorker()).resolves.toEqual({
      cleanedCartsCount: 0,
    });
    expect(store.has("carts/guest_fresh1")).toBe(true);
  });
});
