import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W3-R6-F2 — the missing-`createdAt` alert sweep persisted its cursor BEFORE
 * the caller dispatched the page.
 *
 * `scanStatusWithoutCreatedAt` marked every row of its bounded page in the
 * shared `seen` set AND advanced the persisted `scheduler_locks` cursor to the
 * page TAIL, while the caller dispatched the page afterwards in chunks of four
 * under the tick deadline. A tick that ran out of budget mid-page left the tail
 * of that page unalerted but already behind the cursor, so those orders waited
 * for the whole cursor to wrap around the lane before staff could ever be
 * paged — the exact starvation the sweep exists to prevent.
 *
 * The cursor may only move past rows this tick actually DISPATCHED (the
 * `lastAcceptedId` rule `petpooja.scheduler.ts` already follows for its own
 * sweep). These tests seed one full page of timestamp-less candidates, burn the
 * tick budget on the first dispatch chunk, and pin both the persisted cursor
 * and the next tick's catch-up.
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
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
      update: vi.fn(async (data: any) => {
        if (!savedDocs[path]) throw new Error(`Document ${path} does not exist`);
        savedDocs[path] = { ...savedDocs[path], ...data };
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
          const va = a.data[order.field]?.toMillis?.() ?? a.data[order.field] ?? 0;
          const vb = b.data[order.field]?.toMillis?.() ?? b.data[order.field] ?? 0;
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

  // Serialised like the real SDK (one transaction at a time): the dispatch
  // chunks run concurrently and the alert lease is claimed inside a transaction.
  let txChain: Promise<unknown> = Promise.resolve();
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) =>
        query(col, [{ field, value }], null, null, null),
    }),
    runTransaction: (fn: any) => {
      const run = txChain.then(() =>
        fn({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        })
      );
      txChain = run.catch(() => undefined);
      return run;
    },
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

import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import {
  POS_PENDING_ALERT_MS,
  posPendingAlertsWorker,
} from "../src/modules/petpooja/posPendingAlerts";

const MINUTE = 60_000;
const CURSOR_PATH =
  "scheduler_locks/pos-pending-alert-missing-createdAt-accepted_unconfirmed";

/**
 * A paid, POS-pending order the newest-first `orderBy(createdAt desc)` scan can
 * never return: deliberately NO `createdAt`, 3 minutes old (one 2m alert owed).
 */
function seedUntimedCandidate(id: string) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_sweep",
    shortCode: `BUR-${id.slice(-3).toUpperCase()}`,
    paymentStatus: "completed",
    payment: { status: "completed", verifiedAt: Date.now() - (POS_PENDING_ALERT_MS + MINUTE) },
    petpoojaStatus: "accepted_unconfirmed",
    petpoojaAcceptedNoId: true,
    // deliberately NO createdAt
  };
}

function alertedIds(): string[] {
  return vi
    .mocked(dispatchFCM)
    .mock.calls.map((c) => (c[0] as any)?.data?.orderId)
    .filter((id: any): id is string => typeof id === "string");
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  vi.mocked(dispatchFCM).mockReset();
  vi.mocked(dispatchFCM).mockResolvedValue(true as never);
});

describe("W3-R6-F2 — the alert sweep cursor follows DISPATCH, not the page tail", () => {
  it("persists the last DISPATCHED id when the tick deadline hits mid-page, and the next tick dispatches the rest", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `ord_no_ts_${String(i).padStart(3, "0")}`;
      ids.push(id);
      seedUntimedCandidate(id);
    }

    // Tick 1: every dispatch burns the whole 1s budget, so the tick dies after
    // the FIRST chunk of four and leaves 96 rows of the page undispatched.
    let clock = Date.now();
    vi.mocked(dispatchFCM).mockImplementation(async () => {
      clock += 60_000;
      return true as never;
    });

    const tick1 = await posPendingAlertsWorker({ now: () => clock, tickBudgetMs: 1_000 });

    // Exactly the first chunk was dispatched.
    const firstTickAlerted = alertedIds();
    expect(tick1.alerts2m).toBe(4);
    expect(firstTickAlerted).toHaveLength(4);
    expect([...firstTickAlerted].sort()).toEqual(ids.slice(0, 4).sort());

    // The cursor is the last DISPATCHED id — NOT the page tail (ord_no_ts_099),
    // which is what stranded the unalerted tail before this fix.
    expect(savedDocs[CURSOR_PATH]?.cursorId).toBe("ord_no_ts_003");

    // Tick 2: the undispatched remainder is still reachable from that cursor.
    vi.mocked(dispatchFCM).mockReset();
    vi.mocked(dispatchFCM).mockResolvedValue(true as never);
    const tick2 = await posPendingAlertsWorker({
      now: () => Date.now(),
      tickBudgetMs: 60_000,
    });

    const caughtUp = new Set(alertedIds());
    expect(tick2.alerts2m).toBe(96);
    for (const id of ids.slice(4)) expect(caughtUp.has(id)).toBe(true);
    // Every seeded order alerted exactly once across the two ticks.
    for (const id of ids) {
      expect(savedDocs[`orders/${id}`].posPendingAlert2mAt).toBeTypeOf("number");
    }
    // A completed walk resets the cursor instead of pinning it on a tail id.
    expect(savedDocs[CURSOR_PATH]?.cursorId).toBe("");
  });

  it("advances to the page tail when the whole page WAS dispatched (no regression)", async () => {
    for (let i = 0; i < 120; i++) {
      seedUntimedCandidate(`ord_full_${String(i).padStart(3, "0")}`);
    }

    const tick = await posPendingAlertsWorker({
      now: () => Date.now(),
      tickBudgetMs: 60_000,
    });

    // 100-row page fully dispatched -> cursor continues at the page tail.
    expect(tick.alerts2m).toBe(100);
    expect(savedDocs[CURSOR_PATH]?.cursorId).toBe("ord_full_099");
  });
});
