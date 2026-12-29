import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Live-order deferral must NOT burn the reconciliation sweep's retry budget.
 *
 * Orders still in fulfilment keep their customer name/phone/address so the
 * kitchen, KOT retry and rider handover keep working; the anonymiser marks the
 * `orders` scope incomplete and flags the ledger row with `liveOrderDeferral`.
 * Without special handling in the sweep, a live order older than
 * maxAttempts x 30min (~4h) would latch `resweepBlocked` and never get its PII
 * scrubbed even after closing.
 */
const { store, objects, control, snapshotCalls, mockDb, bucket } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const objects = new Map<string, string>();
  const snapshotCalls: Array<{ snapshot: any; opts: any }> = [];
  const control = {
    mode: "ok" as "ok" | "throw" | "bucket_missing",
    tick: 1_000,
    nowMs: 1_000_000,
    queryFail: null as string | null,
  };
  const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";

  const bucket = {
    name: BUCKET,
    deleteFiles: async (opts: { prefix?: string; force?: boolean } = {}) => {
      if (control.mode === "throw") {
        throw Object.assign(new Error("transient storage failure"), { code: 503 });
      }
      if (control.mode === "bucket_missing") {
        throw Object.assign(new Error("The specified bucket does not exist."), { code: 404 });
      }
      const prefix = opts.prefix ?? "";
      const removed: Array<{ name: string }> = [];
      for (const name of [...objects.keys()]) {
        if (name.startsWith(prefix)) {
          objects.delete(name);
          removed.push({ name });
        }
      }
      return [removed];
    },
  };

  function resolveServerTimestamp(value: any): any {
    if (value === "MOCK_SERVER_TS") {
      control.tick += 1;
      return control.tick;
    }
    return value;
  }

  function mergeWrite(target: any, patch: Record<string, any>, merge: boolean): any {
    const next = merge && target ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === "MOCK_DELETE") {
        delete next[key];
      } else if (
        merge &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.values(value).includes("MOCK_DELETE")
      ) {
        const nested: Record<string, any> = { ...(next[key] || {}) };
        for (const [innerKey, innerValue] of Object.entries(value)) {
          if (innerValue === "MOCK_DELETE") delete nested[innerKey];
          else nested[innerKey] = resolveServerTimestamp(innerValue);
        }
        next[key] = nested;
      } else {
        next[key] = resolveServerTimestamp(value);
      }
    }
    return next;
  }

  function applySet(path: string, data: Record<string, any>, merge: boolean): void {
    store.set(path, mergeWrite(store.get(path), data, merge));
  }

  function docRef(path: string): any {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      data: () => store.get(path),
      set: async (data: any, options?: any) => applySet(path, data, !!options?.merge),
      update: async (data: any) => applySet(path, data, true),
      delete: async () => {
        store.delete(path);
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
      listCollections: async () => {
        const names = new Set<string>();
        for (const p of store.keys()) {
          if (!p.startsWith(`${path}/`)) continue;
          const rest = p.slice(path.length + 1).split("/");
          if (rest.length > 1) names.add(rest[0]);
        }
        return [...names].map((name) => collectionRef(`${path}/${name}`));
      },
    };
    ref.ref = ref;
    return ref;
  }

  interface QueryState {
    filters: Array<[string, string, any]>;
    orderField?: string;
    orderDir: "asc" | "desc";
    limitCount?: number;
    afterPath?: string;
    group: boolean;
  }

  function queryRef(name: string, state: QueryState): any {
    const api: any = {
      doc: (id: string) => docRef(`${name}/${id}`),
      add: async (data: any) => {
        const id = `auto_${control.tick++}`;
        applySet(`${name}/${id}`, data, false);
        return docRef(`${name}/${id}`);
      },
      where: (field: string, op: string, value: any) =>
        queryRef(name, { ...state, filters: [...state.filters, [field, op, value]] }),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        queryRef(name, { ...state, orderField: field, orderDir: dir }),
      limit: (n: number) => queryRef(name, { ...state, limitCount: n }),
      startAfter: (cursor: any) =>
        queryRef(name, {
          ...state,
          afterPath: String(cursor?.ref?.path ?? cursor?.path ?? cursor?.id ?? cursor),
        }),
      get: async () => {
        if (control.queryFail === name) throw new Error(`query refused for ${name}`);
        const segments = (path: string) => path.split("/");
        const matchesCollection = (path: string): boolean => {
          const parts = segments(path);
          if (state.group) {
            return parts.length >= 2 && parts[parts.length - 2] === name;
          }
          return path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes("/");
        };
        let matched = [...store.keys()]
          .filter(matchesCollection)
          .filter((path) => {
            const data = store.get(path);
            return state.filters.every(([field, op, value]) => {
              const current = data?.[field];
              if (op === "==") return current === value;
              if (op === "array-contains") return Array.isArray(current) && current.includes(value);
              return false;
            });
          });

        matched.sort((left, right) => {
          if (state.orderField) {
            const a = store.get(left)?.[state.orderField];
            const b = store.get(right)?.[state.orderField];
            const cmp = a < b ? -1 : a > b ? 1 : 0;
            const ordered = state.orderDir === "desc" ? -cmp : cmp;
            if (ordered !== 0) return ordered;
          }
          return left < right ? -1 : left > right ? 1 : 0;
        });

        if (state.orderField) {
          matched = matched.filter((p) => store.get(p)?.[state.orderField] !== undefined);
        }
        if (state.afterPath) {
          const index = matched.indexOf(state.afterPath);
          if (index >= 0) matched = matched.slice(index + 1);
        }
        if (typeof state.limitCount === "number") matched = matched.slice(0, state.limitCount);

        const docs = matched.map((path) => {
          const ref = docRef(path);
          return { id: ref.id, path, ref, data: () => store.get(path) };
        });
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return api;
  }

  function collectionRef(name: string): any {
    return queryRef(name, { filters: [], orderDir: "asc", group: false });
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
    collectionGroup: (name: string) =>
      queryRef(name, { filters: [], orderDir: "asc", group: true }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, options?: any) =>
          writes.push(() => applySet(ref.path, data, !!options?.merge)),
        update: (ref: any, data: any) => writes.push(() => applySet(ref.path, data, true)),
        delete: (ref: any) => writes.push(() => store.delete(ref.path)),
      };
      const result = await fn(tx);
      for (const write of writes) write();
      return result;
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => store.delete(ref.path)),
        set: (ref: any, data: any, options?: any) =>
          ops.push(() => applySet(ref.path, data, !!options?.merge)),
        commit: async () => {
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

  return { store, objects, control, snapshotCalls, mockDb, bucket };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("../src/core/errors", async () => {
  const actual = await vi.importActual<typeof import("../src/core/errors")>("../src/core/errors");
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      snapshotCalls.push({ snapshot, opts });
      return actual.captureErrorSnapshot(snapshot, opts);
    }),
  };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "MOCK_DELETE",
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn: any = vi.fn(() => ({ bucket: () => bucket }));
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

import {
  ANONYMISATION_LEDGER,
  anonymiseAndAuditDeletedUser,
} from "../src/modules/auth/accountAnonymisation";
import { onUserDeletedCleanup } from "../src/modules/auth/triggers";
import { resweepIncompleteErasuresWorker } from "../src/modules/auth/erasureSweep";
import { resetEvidenceBucketCache } from "../src/modules/tickets/evidenceUrls";

const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";
const UID = "u_live_order_deferral";
const IDENTIFIERS = { email: "ada@example.com", phone: "+919800000001" };

function seedProfileAndLiveOrder(orderStatus = "PREPARING"): void {
  store.set(`users/${UID}`, {
    isDeleted: true,
    active: false,
    role: "customer",
    email: IDENTIFIERS.email,
    phone: IDENTIFIERS.phone,
  });
  store.set("orders/ord_live", {
    customerId: UID,
    userId: UID,
    customerName: "Ada Lovelace",
    customerPhone: "+919800000001",
    deliveryAddress: { line1: "12 Analytical Engine Way" },
    status: orderStatus,
    totals: { grandTotal: 249 },
  });
}

async function seedDeferredErasure(): Promise<void> {
  seedProfileAndLiveOrder("PREPARING");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await onUserDeletedCleanup(UID, { ...IDENTIFIERS });
  warn.mockRestore();
  const row = ledger(UID);
  expect(row.complete).toBe(false);
  expect(row.liveOrderDeferral).toBe(true);
  expect(row.deferredLiveOrders).toBe(1);
  expect(row.incompleteScopes).toEqual(["orders"]);
  expect(row.failed).toBe(0);
}

function ledger(uid = UID): any {
  return store.get(`${ANONYMISATION_LEDGER}/${uid}`);
}

beforeEach(() => {
  process.env.FIREBASE_STORAGE_BUCKET = BUCKET;
  resetEvidenceBucketCache();
  store.clear();
  objects.clear();
  snapshotCalls.length = 0;
  control.mode = "ok";
  control.tick = 1_000;
  control.nowMs = 1_000_000;
  control.queryFail = null;
});

afterEach(() => {
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
});

describe("resweep accounting for live-order PII deferral", () => {
  it("(a1) runs 12 sweeps with maxAttempts=3 without resweepBlocked, attempt burn or alerts", async () => {
    await seedDeferredErasure();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (let i = 0; i < 12; i += 1) {
      control.nowMs += 30 * 60 * 1000; // advance the 30-minute cron
      const stats = await resweepIncompleteErasuresWorker({
        now: () => control.nowMs,
        maxAttempts: 3,
        alertAfterAttempts: 1,
      });
      expect(stats.completed).toBe(0);
      expect(stats.retried).toBe(0);
      expect(stats.alerted).toBe(0);
      expect(stats.skipped).toBe(1);

      const row = ledger();
      expect(row.complete).toBe(false);
      expect(row.liveOrderDeferral).toBe(true);
      expect(row.resweepBlocked).toBeUndefined();
      expect(row.resweepAttempts).toBeUndefined();
      expect(row.resweepSnapshotId).toBeUndefined();
      expect(snapshotCalls).toHaveLength(0);

      // Live order PII is still intact for fulfilment, profile PII is gone.
      expect(store.get("orders/ord_live").customerPhone).toBe(IDENTIFIERS.phone);
      expect(store.get(`users/${UID}`).email).toBeUndefined();
    }
    warn.mockRestore();
  });

  it("(a2) runs 12 sweeps with default maxAttempts=8 without latching resweepBlocked", async () => {
    await seedDeferredErasure();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (let i = 0; i < 12; i += 1) {
      control.nowMs += 30 * 60 * 1000;
      await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
      const row = ledger();
      expect(row.resweepBlocked).toBeUndefined();
      expect(row.resweepAttempts).toBeUndefined();
    }
    expect(snapshotCalls).toHaveLength(0);
    warn.mockRestore();
  });

  it("(b) scrubs deferred order PII and clears identifiers on the first sweep after closure", async () => {
    await seedDeferredErasure();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Three sweeps while still live (would already exceed maxAttempts=3).
    for (let i = 0; i < 3; i += 1) {
      await resweepIncompleteErasuresWorker({ now: () => control.nowMs, maxAttempts: 3 });
    }
    expect(ledger().complete).toBe(false);
    expect(ledger().resweepBlocked).toBeUndefined();

    // Fulfilment closes.
    store.set("orders/ord_live", { ...store.get("orders/ord_live"), status: "DELIVERED" });

    const stats = await resweepIncompleteErasuresWorker({
      now: () => control.nowMs,
      maxAttempts: 3,
      alertAfterAttempts: 1,
    });
    expect(stats).toMatchObject({ scanned: 1, completed: 1, retried: 0, alerted: 0 });

    const row = ledger();
    expect(row.complete).toBe(true);
    expect(row.liveOrderDeferral).toBe(false);
    expect(row.deferredLiveOrders).toBe(0);
    expect(row.incompleteScopes).toEqual([]);
    expect(row.identifiers).toBeUndefined();
    expect(row.identifiersCapturedAt).toBeUndefined();

    const order = store.get("orders/ord_live");
    expect(order.customerName).toBeUndefined();
    expect(order.customerPhone).toBeUndefined();
    expect(order.totals).toEqual({ grandTotal: 249 });
    expect(snapshotCalls).toHaveLength(0);
    warn.mockRestore();
  });

  it("(c1) preserves maxAttempts, resweepBlocked and alert behaviour for a failing scope", async () => {
    await seedDeferredErasure();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    control.queryFail = "orders";

    const first = await resweepIncompleteErasuresWorker({
      now: () => control.nowMs,
      maxAttempts: 3,
      alertAfterAttempts: 2,
    });
    expect(first.retried).toBe(1);
    expect(ledger().resweepAttempts).toBe(1);
    expect(ledger().resweepBlocked).toBeUndefined();

    // Even though a live order is ALSO deferred, an orders query error is not
    // deferral-only: liveOrderDeferral turns false and normal capping applies.
    expect(ledger().liveOrderDeferral).toBe(false);

    await resweepIncompleteErasuresWorker({
      now: () => control.nowMs,
      maxAttempts: 3,
      alertAfterAttempts: 2,
    });
    expect(ledger().resweepAttempts).toBe(2);
    expect(ledger().resweepBlocked).toBeUndefined();
    expect(snapshotCalls.some((c) => c.opts?.snapshotId === `account_erasure_resweep_${UID}`)).toBe(
      true
    );

    await resweepIncompleteErasuresWorker({
      now: () => control.nowMs,
      maxAttempts: 3,
      alertAfterAttempts: 2,
    });
    expect(ledger().resweepAttempts).toBe(3);
    expect(ledger().resweepBlocked).toBe(true);
    warn.mockRestore();
  });

  it("(c2) treats deferral PLUS another incomplete scope as a normal failure, not deferral-only", async () => {
    await seedDeferredErasure();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    control.queryFail = "delivery_fee_quotes";

    for (let run = 1; run <= 2; run += 1) {
      await resweepIncompleteErasuresWorker({
        now: () => control.nowMs,
        maxAttempts: 2,
        alertAfterAttempts: 1,
      });
      expect(ledger().liveOrderDeferral).toBe(false);
      expect(ledger().incompleteScopes).toEqual(expect.arrayContaining(["orders", "quotes"]));
      expect(ledger().resweepAttempts).toBe(run);
    }
    expect(ledger().resweepBlocked).toBe(true);
    expect(snapshotCalls.length).toBeGreaterThan(0);
    warn.mockRestore();
  });

  it("(d) never sets liveOrderDeferral when orders pagination is ALSO truncated", async () => {
    // ord_a_live sorts first and is deferred; with pageSize=1 and maxPages=1 the
    // orders scan hits page-cap on the very next iteration. Both facts share
    // incompleteScopes === ['orders'], so liveOrderDeferral must stay false.
    store.set(`users/${UID}`, { isDeleted: true, role: "customer" });
    store.set("orders/ord_a_live", {
      customerId: UID,
      customerName: "Ada Lovelace",
      customerPhone: "+919800000001",
      status: "PREPARING",
    });
    store.set("orders/ord_b_closed", {
      customerId: UID,
      customerName: "Ada Lovelace",
      status: "DELIVERED",
    });
    store.set("orders/ord_c_closed", {
      customerId: UID,
      customerName: "Ada Lovelace",
      status: "DELIVERED",
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const counts = await anonymiseAndAuditDeletedUser(UID, {
      identifiers: { ...IDENTIFIERS },
      pageSize: 1,
      maxPages: 1,
    });
    warn.mockRestore();

    expect(counts.deferredLiveOrders).toBe(1);
    expect(counts.failed).toBe(0);
    expect(counts.incompleteScopes).toEqual(["orders"]);
    expect(counts.liveOrderDeferral).toBe(false);
    expect(ledger().liveOrderDeferral).toBe(false);
    expect(ledger().deferredLiveOrders).toBe(1);
  });
});
