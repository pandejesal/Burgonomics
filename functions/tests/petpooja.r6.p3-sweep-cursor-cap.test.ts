import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W2-R6-F3 - the missing-`createdAt` sweep moved its cursor past rows it never
 * collected.
 *
 * The retry worker's timestamp-less sweep persists a `__name__` cursor in
 * `scheduler_locks` and collects one bounded page per tick. The cursor used to
 * advance to the LAST id of the page even when every row on that page had been
 * dropped by the shared claim cap, and the sweep ran AFTER the createdAt-ordered
 * scan (which fills that cap). Result: a tail of timestamp-less rows was
 * "collected but dropped" every tick while the cap refilled, so it was skipped
 * forever.
 *
 * The sweep now runs FIRST (it owns a share of the cap every tick) and stops the
 * page at the first cap-dropped row WITHOUT advancing past it. These tests seed
 * the exact starvation shape: 100 timestamped rows that would fill the cap plus
 * 5 timestamp-less rows that sort AFTER them.
 */
const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        id,
        exists: savedDocs[path] !== undefined,
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
  };

  const query = (
    col: string,
    filters: Array<{ field: string; value: any }>,
    order: { field: string; dir: "asc" | "desc" } | null,
    cursorId: string | null,
    limitCount: number | null
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], order, cursorId, limitCount),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
      query(col, filters, { field, dir }, cursorId, limitCount),
    startAfter: (doc: any) =>
      query(
        col,
        filters,
        order,
        typeof doc === "string" ? doc : doc?.id,
        limitCount
      ),
    limit: (n: number) => query(col, filters, order, cursorId, n),
    get: async () => {
      let rows = Object.entries(savedDocs)
        .filter(([p]) => p.startsWith(`${col}/`))
        .map(([p, data]) => ({
          id: p.slice(col.length + 1),
          data: data as any,
          ref: docRef(col, p.slice(col.length + 1)),
        }))
        .filter((row) => filters.every((f) => row.data[f.field] === f.value));
      if (order && order.field !== "__name__") {
        // FIRESTORE SEMANTICS: a doc without the ordered field is not indexed
        // for that order and is therefore ABSENT from the result set.
        rows = rows.filter(
          (row) => row.data[order.field] !== undefined && row.data[order.field] !== null
        );
        rows = rows.sort((a, b) => {
          const va = a.data[order.field] ?? 0;
          const vb = b.data[order.field] ?? 0;
          return order.dir === "desc" ? vb - va : va - vb;
        });
      } else if (order) {
        rows = rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      if (cursorId) {
        const at = rows.findIndex((r) => r.id === cursorId);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
      return {
        docs: rows.map((r) => ({ id: r.id, ref: r.ref, data: () => ({ ...r.data }) })),
        empty: rows.length === 0,
      };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) =>
        query(col, [{ field, value }], null, null, null),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };

  return { savedDocs, mockDb };
});

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/modules/petpooja/client", () => ({ isPetpoojaEnabled: () => true }));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err") };
});
vi.mock("../src/modules/petpooja/orderPush", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    pushOrderToPetpooja: vi.fn(async () => true),
    wasPushDeferredBusy: vi.fn(() => false),
  };
});

import { retryPendingPetpoojaOrdersWorker } from "../src/modules/petpooja/petpooja.scheduler";
import { pushOrderToPetpooja } from "../src/modules/petpooja/orderPush";

const MINUTE = 60_000;

function seedPending(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    paymentChannel: "cash",
    payment: { method: "cod" },
    branchId: "branch_r6_sweep",
    status: "pending",
    petpoojaStatus: "pending_retry",
    petpoojaRetryCount: 0,
    petpoojaNextRetryAtMs: Date.now() - MINUTE,
    ...overrides,
  };
}

/** The mocked push does what a real successful push does: leaves the lane. */
function installSuccessfulPush() {
  vi.mocked(pushOrderToPetpooja).mockImplementation(async (orderId: string) => {
    const doc = savedDocs[`orders/${orderId}`];
    if (doc) {
      savedDocs[`orders/${orderId}`] = {
        ...doc,
        petpoojaStatus: "synced",
        petpoojaSyncStatus: "synced",
        petpoojaClaimedAt: null,
        petpoojaPushClaimedAt: null,
      };
    }
    return true as never;
  });
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  vi.mocked(pushOrderToPetpooja).mockReset();
  installSuccessfulPush();
});

describe("W2-R6-F3 - the timestamp-less sweep is not starved by the claim cap", () => {
  it("pushes all 5 timestamp-less rows behind 100 timestamped ones over 2 ticks", async () => {
    // 100 timestamped rows: enough to fill PETPOOJA_SCAN_CLAIM_LIMIT on their own.
    for (let i = 0; i < 100; i++) {
      seedPending(`ord_ts_${String(i).padStart(3, "0")}`, { createdAt: 1_000 + i });
    }
    // 5 timestamp-less rows that sort AFTER every timestamped id in `__name__`
    // order - the tail the old cursor skipped while the cap was full.
    const noTsIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `ord_z_no_ts_${i}`;
      noTsIds.push(id);
      seedPending(id); // deliberately NO createdAt
    }

    await retryPendingPetpoojaOrdersWorker();
    await retryPendingPetpoojaOrdersWorker();

    const pushedIds = vi.mocked(pushOrderToPetpooja).mock.calls.map((c) => c[0]);
    const uniquePushed = new Set(pushedIds);
    // Every seeded order was pushed exactly once across the two ticks.
    expect(uniquePushed.size).toBe(105);
    expect(pushedIds).toHaveLength(105);
    for (const id of noTsIds) {
      expect(uniquePushed.has(id)).toBe(true);
    }
    for (const id of noTsIds) {
      expect(savedDocs[`orders/${id}`].petpoojaStatus).toBe("synced");
    }
  });

  it("walks a lane of 120 timestamp-less rows with the persisted __name__ cursor (no row lost)", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) {
      const id = `ord_no_ts_${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedPending(id); // deliberately NO createdAt
    }

    await retryPendingPetpoojaOrdersWorker();
    // The cursor persisted after the first bounded page (100 rows).
    const cursor = savedDocs[
      "scheduler_locks/petpooja-retry-missing-createdAt-pending_retry"
    ];
    expect(cursor?.cursorId).toBe("ord_no_ts_099");

    await retryPendingPetpoojaOrdersWorker();

    const pushed = new Set(vi.mocked(pushOrderToPetpooja).mock.calls.map((c) => c[0]));
    expect(pushed.size).toBe(120);
    // A completed walk resets the cursor instead of pinning it at the last id.
    expect(
      savedDocs["scheduler_locks/petpooja-retry-missing-createdAt-pending_retry"]
        ?.cursorId
    ).toBe("");
  });
});
