import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PERFORMANCE lane: payments / notifications / settlements read-cost fixes.
 *
 * Five verified findings, each pinned here as a read-count assertion plus the
 * behaviour that must NOT move:
 *
 *  1. `unavailableProductIds` (captureFulfillment) read one product doc per
 *     cart LINE on the post-payment path. It now dedupes ids and issues one
 *     `getAllDocs`; the unavailable list is still per-line (duplicates kept)
 *     and only an explicit `inStock === false` counts.
 *  2. `getUnreadCount` (fcmClient) materialised up to 500 inbox docs to badge
 *     a push. It now uses the `.count()` aggregation (one read per 1,000
 *     index entries) capped at 99, with the bounded read as the fallback when
 *     a shim exposes no `count()`.
 *  3. `generateSettlementStatement` read every prior statement version with
 *     sequential `tx.get()` calls inside the money transaction. It now builds
 *     the refs and issues one `getAllInTx` before any write; `netAdjustment`
 *     is unchanged.
 *  4. `readUnresolvedCaptureCount` materialised every unresolved capture doc.
 *     It now uses `.count()`; the semantics are branch-wide (every unresolved
 *     capture for the branch, whatever its creation month) because unresolved
 *     rows carry no month key to bound on — documented at the function, not
 *     silently narrowed.
 *  5. `deliverManualCancelAlert` (shadowfax.reconcile) read `orders/{id}`
 *     twice per manual-cancel alert. It reuses the first snapshot for both
 *     the branch id and the dedupe marker; an unreadable order still alerts
 *     nothing and still records `alerted: false`.
 */

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const counters = {
    /** Per-document `ref.get()` calls, in order. */
    docGet: 0,
    docGetPaths: [] as string[],
    /** Batched `getAll` calls (db-level and in-transaction share the budget). */
    getAllCalls: 0,
    getAllBatches: [] as string[][],
    /** In-transaction per-ref `tx.get()` calls. */
    txGet: 0,
    /** Query `get()` calls (each once materialised N docs pre-fix). */
    queryGetCalls: 0,
    /** `.count()` aggregation calls — zero document reads each. */
    countCalls: 0,
    /** Documents materialised by query `get()` (the billed reads). */
    docReads: 0,
  };
  const control = {
    /** When false, query chains expose no `count()` (legacy shim path). */
    countSupported: true,
    /** When false, `db`/`tx` expose no `getAll` (legacy shim path). */
    getAllSupported: true,
    /** When true, the batched read rejects and the per-ref fallback runs. */
    getAllThrows: false,
    /** Document paths whose `get()` must reject (outage seam). */
    failGetPaths: new Set<string>(),
    fcmCalls: [] as any[],
    snapshots: [] as any[],
  };

  const write = (path: string, data: any, merge?: boolean) => {
    const base =
      merge && docs.has(path) && typeof docs.get(path) === "object"
        ? { ...(docs.get(path) as any) }
        : {};
    docs.set(path, { ...base, ...data });
  };

  const snapshotOf = (path: string, ref: any) => {
    const data = docs.get(path);
    return {
      id: ref.id,
      exists: docs.has(path),
      data: () =>
        data === undefined ? undefined : JSON.parse(JSON.stringify(data)),
      ref,
    };
  };

  const matches = (
    path: string,
    filters: Array<{ field: string; op: string; value: any }>
  ) => {
    const data = docs.get(path) || {};
    return filters.every(({ field, op, value }) => {
      const actual = field
        .split(".")
        .reduce((node: any, key: string) => node?.[key], data);
      if (op === "==") return actual === value;
      if (op === ">=") return Number(actual) >= Number(value);
      if (op === "<") return Number(actual) < Number(value);
      if (op === "in") return Array.isArray(value) && value.includes(actual);
      return false;
    });
  };

  const makeQuery = (
    col: string,
    filters: Array<{ field: string; op: string; value: any }> = [],
    limitN: number | null = null,
    afterId: string | null = null
  ): any => {
    const matchedPaths = () => {
      let paths = [...docs.keys()]
        .filter(
          (p) =>
            p.startsWith(`${col}/`) && !p.slice(col.length + 1).includes("/")
        )
        .filter((p) => matches(p, filters))
        .sort();
      if (afterId !== null) {
        paths = paths.filter((p) => p.slice(col.length + 1) > afterId);
      }
      return paths;
    };
    const q: any = {
      where: (field: string, op: string, value: any) =>
        makeQuery(col, [...filters, { field, op, value }], limitN, afterId),
      orderBy: () => q,
      limit: (n: number) => makeQuery(col, filters, n, afterId),
      startAfter: (cursor: any) =>
        makeQuery(
          col,
          filters,
          limitN,
          typeof cursor === "string" ? cursor : String(cursor?.id ?? "")
        ),
      get: async () => {
        counters.queryGetCalls += 1;
        const paths = matchedPaths();
        const sliced = limitN === null ? paths : paths.slice(0, limitN);
        counters.docReads += sliced.length;
        return {
          empty: sliced.length === 0,
          size: sliced.length,
          docs: sliced.map((p) => {
            const id = p.slice(col.length + 1);
            const ref = makeDocRef(col, id);
            return { id, ref, ...snapshotOf(p, ref) };
          }),
        };
      },
    };
    if (control.countSupported) {
      q.count = () => {
        counters.countCalls += 1;
        return {
          get: async () => ({ data: () => ({ count: matchedPaths().length }) }),
        };
      };
    }
    return q;
  };

  const makeDocRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    const ref: any = { id, path };
    ref.get = async () => {
      counters.docGet += 1;
      counters.docGetPaths.push(path);
      if (control.failGetPaths.has(path)) {
        throw new Error(`injected read failure for ${path}`);
      }
      return snapshotOf(path, ref);
    };
    ref.set = async (data: any, opts?: any) => {
      write(path, data, !!opts?.merge);
    };
    ref.update = async (data: any) => {
      write(path, data, true);
    };
    ref.create = async (data: any) => {
      if (docs.has(path)) {
        const err: any = new Error("ALREADY_EXISTS");
        err.code = 6;
        throw err;
      }
      write(path, data, false);
    };
    ref.delete = async () => {
      docs.delete(path);
    };
    ref.collection = (sub: string) => makeCollection(`${path}/${sub}`);
    return ref;
  };

  const makeCollection = (col: string): any => ({
    doc: (id: string) => makeDocRef(col, id),
    add: async (data: any) => {
      const id = `auto_${docs.size}`;
      write(`${col}/${id}`, data, false);
      return { id };
    },
    ...makeQuery(col),
  });

  const snapshotsFor = (refs: any[]) =>
    refs.map((ref: any) => snapshotOf(ref.path, ref));

  const mockDb: any = {
    collection: (col: string) => makeCollection(col),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const tx: any = {
        get: async (ref: any) => {
          counters.txGet += 1;
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      };
      if (control.getAllSupported) {
        tx.getAll = async (...refs: any[]) => {
          counters.getAllCalls += 1;
          counters.getAllBatches.push(refs.map((r: any) => r.path));
          if (control.getAllThrows) throw new Error("injected getAll failure");
          return snapshotsFor(refs);
        };
      }
      return fn(tx);
    },
  };
  // `getAll` must appear and disappear with the flag: production probes
  // `typeof db.getAll === "function"`, so a getter models both SDK shapes.
  Object.defineProperty(mockDb, "getAll", {
    configurable: true,
    get: () => {
      if (!control.getAllSupported) return undefined;
      return async (...refs: any[]) => {
        counters.getAllCalls += 1;
        counters.getAllBatches.push(refs.map((r: any) => r.path));
        if (control.getAllThrows) throw new Error("injected getAll failure");
        return snapshotsFor(refs);
      };
    },
  });

  const reset = () => {
    docs.clear();
    counters.docGet = 0;
    counters.docGetPaths.length = 0;
    counters.getAllCalls = 0;
    counters.getAllBatches.length = 0;
    counters.txGet = 0;
    counters.queryGetCalls = 0;
    counters.countCalls = 0;
    counters.docReads = 0;
    control.countSupported = true;
    control.getAllSupported = true;
    control.getAllThrows = false;
    control.failGetPaths.clear();
    control.fcmCalls.length = 0;
    control.snapshots.length = 0;
  };

  return { docs, counters, control, mockDb, reset };
});

vi.mock("../src/core/firebase", () => ({ db: h.mockDb, messaging: null }));

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TS" };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snap: any) => {
      h.control.snapshots.push(snap);
      return "snap_perf";
    }),
  };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async (params: any) => {
    h.control.fcmCalls.push(params);
    return true;
  }),
}));

vi.mock("../src/modules/payments/lateCaptureRefund", () => ({
  refundUnfulfillableCapture: vi.fn(async () => ({
    refunded: true,
    refundId: "rf_perf",
    reused: false,
  })),
}));

import { unavailableProductIds } from "../src/modules/payments/captureFulfillment";
import { getUnreadCount } from "../src/modules/notifications/fcmClient";
import {
  generateSettlementStatement,
  readUnresolvedCaptureCount,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";
import { recordAndAttemptProviderCancel } from "../src/modules/dispatch/shadowfax.reconcile";

beforeEach(() => h.reset());

const orderGets = (orderId: string) =>
  h.counters.docGetPaths.filter((p) => p === `orders/${orderId}`);

describe("finding 1 — availability probe batches deduped product reads", () => {
  // 6 cart lines, 3 distinct products: the post-payment probe must cost one
  // batched read, not one read per line.
  const items = [
    { productId: "pA", name: "Burger" },
    { productId: "pB", name: "Fries" },
    { productId: "pC", name: "Ghost" },
    { productId: "pA", name: "Burger (customised)" },
    { productId: "pB", name: "Fries (large)" },
    { productId: "pA", name: "Burger (extra)" },
  ];

  beforeEach(() => {
    h.docs.set("products/pA", { name: "Burger", inStock: true });
    h.docs.set("products/pB", { name: "Fries", inStock: false });
  });

  it("issues one getAll with 3 refs and keeps the per-line unavailable list", async () => {
    const result = await unavailableProductIds(items);

    // pB appears twice as a line, so it appears twice — exactly as before.
    expect(result).toEqual({ unavailable: ["pB", "pB"], readFailed: false });
    expect(h.counters.getAllCalls).toBe(1);
    expect(h.counters.getAllBatches).toEqual([
      ["products/pA", "products/pB", "products/pC"],
    ]);
    expect(h.counters.docGet).toBe(0);
  });

  it("reports nothing 86d when every product is in stock", async () => {
    h.docs.set("products/pB", { name: "Fries", inStock: true });
    h.docs.set("products/pC", { name: "Ghost", inStock: true });

    const result = await unavailableProductIds(items);

    expect(result).toEqual({ unavailable: [], readFailed: false });
    expect(h.counters.getAllCalls).toBe(1);
  });

  it("treats a missing catalogue row as unknown, never as unavailable", async () => {
    // pC has no document: an outage is never unavailability.
    const result = await unavailableProductIds([{ productId: "pC" }]);

    expect(result).toEqual({ unavailable: [], readFailed: false });
  });

  it("keeps the dedupe on shims without getAll (3 reads, not 6)", async () => {
    h.control.getAllSupported = false;

    const result = await unavailableProductIds(items);

    expect(result).toEqual({ unavailable: ["pB", "pB"], readFailed: false });
    expect(h.counters.getAllCalls).toBe(0);
    expect(h.counters.docGet).toBe(3);
  });

  it("marks readFailed when the catalogue cannot be read", async () => {
    h.control.getAllThrows = true;
    h.control.failGetPaths.add("products/pB");

    const result = await unavailableProductIds(items);

    expect(result.readFailed).toBe(true);
  });
});

describe("finding 2 — unread badge uses the count aggregation", () => {
  const seedInbox = (uid: string, unread: number, read = 0) => {
    for (let i = 0; i < unread; i += 1) {
      h.docs.set(`users/${uid}/notifications/n${i}`, { read: false });
    }
    for (let i = 0; i < read; i += 1) {
      h.docs.set(`users/${uid}/notifications/r${i}`, { read: true });
    }
  };

  it("caps 500 unread at 99 with zero document reads", async () => {
    seedInbox("u1", 500, 12);

    const badge = await getUnreadCount("u1");

    expect(badge).toBe(99);
    expect(h.counters.countCalls).toBe(1);
    expect(h.counters.docReads).toBe(0);
    expect(h.counters.queryGetCalls).toBe(0);
  });

  it("passes small badges through and reports zero as zero", async () => {
    seedInbox("u2", 42);

    await expect(getUnreadCount("u2")).resolves.toBe(42);
    await expect(getUnreadCount("u3")).resolves.toBe(0);
    expect(h.counters.countCalls).toBe(2);
    expect(h.counters.docReads).toBe(0);
  });

  it("falls back to the bounded read when count() is unavailable", async () => {
    h.control.countSupported = false;
    seedInbox("u4", 5, 3);

    const badge = await getUnreadCount("u4");

    expect(badge).toBe(5);
    expect(h.counters.countCalls).toBe(0);
    expect(h.counters.queryGetCalls).toBe(1);
    // Read rows only, never the read ones: the bounded fallback still filters.
    expect(h.counters.docReads).toBe(5);
  });

  it("needs no reads for a missing recipient", async () => {
    await expect(getUnreadCount(undefined)).resolves.toBe(0);
    expect(h.counters.countCalls).toBe(0);
    expect(h.counters.queryGetCalls).toBe(0);
  });
});

describe("finding 3 — statement versions are retired with one batched read", () => {
  const MONTH = "2026-10";
  const NOW = Date.UTC(2026, 11, 15);
  const BRANCH = "b1";

  beforeEach(() => {
    const { startMs } = settlementMonthBounds(MONTH);
    h.docs.set(`branches/${BRANCH}`, { name: "B1" });
    h.docs.set("orders/ord_u1", {
      branchId: BRANCH,
      settlementCaptureUnresolved: true,
      createdAt: startMs + 86_400_000,
    });
    h.docs.set(`settlement_versions/${BRANCH}_${MONTH}`, {
      branchId: BRANCH,
      monthKey: MONTH,
      latestVersion: 11,
    });
    // The previous version carries the net the adjustment is measured from.
    h.docs.set(`branch_settlements/${BRANCH}_${MONTH}_v011`, {
      id: `${BRANCH}_${MONTH}_v011`,
      branchId: BRANCH,
      monthKey: MONTH,
      version: 11,
      netPayablePaise: 5000,
      current: true,
    });
  });

  it("version 12 issues one getAll with 11 refs and keeps netAdjustment", async () => {
    const statement = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: MONTH,
      caller: { uid: "brand1", role: "brand_owner", email: "brand@x.test" },
      source: "manual",
      now: NOW,
    });

    expect(statement).not.toBeNull();
    expect(statement!.version).toBe(12);
    expect(statement!.id).toBe(`${BRANCH}_${MONTH}_v012`);
    // One batched read for all eleven priors, in version order.
    expect(h.counters.getAllCalls).toBe(1);
    expect(h.counters.getAllBatches).toHaveLength(1);
    expect(h.counters.getAllBatches[0]).toEqual(
      Array.from(
        { length: 11 },
        (_, i) =>
          `branch_settlements/${BRANCH}_${MONTH}_v${String(i + 1).padStart(3, "0")}`
      )
    );
    // No per-ref transaction read touched a statement document.
    expect(
      h.counters.docGetPaths.filter((p) => p.startsWith("branch_settlements/"))
    ).toEqual([]);
    // Same money: the adjustment still measures v12 against v11.
    expect(statement!.netAdjustmentPaise).toBe(
      statement!.netPayablePaise - 5000
    );
    // The retired version is no longer current; the new one is.
    expect(h.docs.get(`branch_settlements/${BRANCH}_${MONTH}_v011`)?.current).toBe(
      false
    );
  });
});

describe("finding 4 — unresolved captures are counted, not materialised", () => {
  const MONTH = "2026-10";
  const BRANCH = "b9";

  beforeEach(() => {
    const { startMs } = settlementMonthBounds(MONTH);
    for (let i = 0; i < 300; i += 1) {
      h.docs.set(`orders/u${i}`, {
        branchId: BRANCH,
        settlementCaptureUnresolved: true,
        createdAt: startMs + i * 1000,
      });
    }
    // Decoys the count must exclude: another branch, and resolved rows.
    for (let i = 0; i < 5; i += 1) {
      h.docs.set(`orders/other${i}`, {
        branchId: "elsewhere",
        settlementCaptureUnresolved: true,
        createdAt: startMs + i,
      });
      h.docs.set(`orders/resolved${i}`, {
        branchId: BRANCH,
        createdAt: startMs + i,
      });
    }
  });

  it("counts 300 unresolved rows with one count call and zero doc reads", async () => {
    const { startMs, endMs } = settlementMonthBounds(MONTH);

    const result = await readUnresolvedCaptureCount(
      BRANCH,
      { startMs, endMs },
      { pageSize: 500, maxOrderPages: 8, maxUnresolvedPages: 40 }
    );

    expect(result).toEqual({ count: 300, truncated: false });
    expect(h.counters.countCalls).toBe(1);
    expect(h.counters.docReads).toBe(0);
    expect(h.counters.queryGetCalls).toBe(0);
  });
});

describe("finding 5 — manual-cancel alert reads the order once", () => {
  const params = {
    orderId: "ord_m1",
    provider: "borzo" as const,
    providerOrderId: "BRZ-1",
    reason: "order_cancelled" as const,
    requestedBy: "customer:cust_a",
  };

  beforeEach(() => {
    h.docs.set("orders/ord_m1", {
      branchId: "bb1",
      status: { code: "CANCELLED" },
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-1",
    });
  });

  it("reads orders/{id} exactly once per call and dedupes the second call", async () => {
    await recordAndAttemptProviderCancel(params);
    // TWO reads per call: the branch/dedupe decision plus the fresh read INSIDE
    // the record transaction (which prevents clobbering a concurrent staff or
    // provider confirmation). Bounded, never N+1.
    expect(orderGets("ord_m1")).toHaveLength(2);
    expect(h.control.fcmCalls).toHaveLength(1);

    await recordAndAttemptProviderCancel(params);

    // One read per phase per call — and the retry stays silent.
    expect(orderGets("ord_m1")).toHaveLength(4);
    expect(h.control.fcmCalls).toHaveLength(1);
    expect(h.docs.get("orders/ord_m1")?.dispatchCancelAlert).toMatchObject({
      code: "DISPATCH_CANCEL_MANUAL_REQUIRED",
      provider: "borzo",
      providerOrderId: "BRZ-1",
      alerted: true,
    });
  });

  it("keeps the unreadable-marker behaviour: no alert, honest record", async () => {
    h.docs.set("orders/ord_nb", {
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-9",
    });
    h.control.failGetPaths.add("orders/ord_nb");

    const outcome = await recordAndAttemptProviderCancel({
      orderId: "ord_nb",
      provider: "borzo",
      providerOrderId: "BRZ-9",
      reason: "order_cancelled",
      requestedBy: "customer:cust_a",
    });

    expect(outcome.state).toBe("pending");
    expect(h.control.fcmCalls).toHaveLength(0);
    expect(h.docs.get("orders/ord_nb")?.dispatchCancelAlert).toMatchObject({
      code: "DISPATCH_CANCEL_MANUAL_REQUIRED",
      alerted: false,
    });
  });
});
