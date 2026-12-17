import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * READ COST of the retry scheduler's claim transaction.
 *
 * The claim used to read one candidate at a time — up to
 * PETPOOJA_SCAN_CLAIM_LIMIT (100) sequential `tx.get()` round trips inside a
 * single transaction. A 100-order backlog therefore opened 100 round trips
 * before the first write, which is exactly the latency that makes the
 * transaction invalidate and retry.
 *
 * `getAllInTx` collapses them into one request, in request order, and still
 * degrades to the previous per-document reads when the transaction object has no
 * `getAll` (the unit-test shims, and the pre-existing fallback contract in
 * core/utils/firestoreBatchReads).
 *
 * Reads still happen before the first write: the fake transaction below throws
 * if any read is attempted after a write, like real Firestore.
 */
const { mockDb, savedDocs, stats, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  /** Observed read shapes: how many refs each getAll covered, and tx.get count. */
  const stats = { getAll: [] as number[], txGet: 0 };
  const hooks = { getAllSupported: true };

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
      update: vi.fn(async (data: any) => {
        if (!savedDocs[path]) throw new Error(`Document ${path} does not exist`);
        savedDocs[path] = { ...savedDocs[path], ...data };
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => {
        const q = (
          filters: Array<{ field: string; value: any }>,
          order?: { field: string; dir: "asc" | "desc" },
          cursorId?: string,
          limitCount?: number
        ): any => ({
          where: (f: string, _o: string, v: any) =>
            q([...filters, { field: f, value: v }], order, cursorId, limitCount),
          orderBy: (f: string, dir: "asc" | "desc" = "asc") =>
            q(filters, { field: f, dir }, cursorId, limitCount),
          limit: (n: number) => q(filters, order, cursorId, n),
          startAfter: (doc: any) =>
            q(filters, order, typeof doc === "string" ? doc : doc?.id, limitCount),
          get: async () => {
            let rows = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => ({
                id: p.slice(col.length + 1),
                data,
                ref: docRef(col, p.slice(col.length + 1)),
              }))
              .filter((d) => filters.every((f) => d.data[f.field] === f.value));
            if (order) {
              rows = rows.sort((a, b) => {
                const va = a.data[order.field] ?? 0;
                const vb = b.data[order.field] ?? 0;
                return order.dir === "desc" ? vb - va : va - vb;
              });
            }
            if (cursorId) {
              const at = rows.findIndex((r) => r.id === cursorId);
              if (at >= 0) rows = rows.slice(at + 1);
            }
            if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
            return {
              docs: rows.map((r) => ({ ...r, data: () => r.data })),
              empty: rows.length === 0,
            };
          },
        });
        return q([{ field, value }]);
      },
    }),
    runTransaction: vi.fn(async (fn: any) => {
      let hasWritten = false;
      const guardRead = () => {
        if (hasWritten) {
          throw new Error(
            "Firestore transactions require all reads to be executed before all writes."
          );
        }
      };
      const tx: any = {
        get: async (ref: any) => {
          guardRead();
          stats.txGet += 1;
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => {
          hasWritten = true;
          return ref.set(data, opts);
        },
        update: (ref: any, data: any) => {
          hasWritten = true;
          return ref.update(data);
        },
      };
      if (hooks.getAllSupported) {
        tx.getAll = async (...refs: any[]) => {
          guardRead();
          stats.getAll.push(refs.length);
          return Promise.all(refs.map((ref) => ref.get()));
        };
      }
      return fn(tx);
    }),
  };

  return { mockDb, savedDocs, stats, hooks };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));
// The KOT POST itself is not what this suite measures: the claim transaction is.
// Everything else in orderPush stays real.
vi.mock("../src/modules/petpooja/orderPush", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, pushOrderToPetpooja: vi.fn(async () => true) };
});

import { retryPendingPetpoojaOrdersWorker } from "../src/modules/petpooja/petpooja.scheduler";
import { pushOrderToPetpooja } from "../src/modules/petpooja/orderPush";

function seedDueOrder(id: string, createdAt: number) {
  savedDocs[`orders/${id}`] = {
    id,
    // Server-cash marker: admitted, so the caller-less claim may take it.
    paymentChannel: "cash",
    branchId: "branch_ahmedabad_1",
    fulfillment: "takeaway",
    payment: { method: "cod" },
    items: [
      {
        id: `itm_${id}`,
        productId: "prod_branch_ahmedabad_1_7765862",
        petpoojaItemId: "7765862",
        name: "Burger",
        price: 150,
        quantity: 1,
      },
    ],
    pricing: { grandTotal: 150, gst: 7.5 },
    status: "pending",
    petpoojaStatus: "pending_retry",
    petpoojaRetryCount: 0,
    createdAt,
  };
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  stats.getAll.length = 0;
  stats.txGet = 0;
  hooks.getAllSupported = true;
  vi.mocked(pushOrderToPetpooja).mockClear();
});

describe("Petpooja retry claim — one batched read", () => {
  it("reads 100 claim candidates with ONE getAll and zero tx.get", async () => {
    const base = Date.now() - 10 * 60 * 1000;
    for (let i = 0; i < 100; i++) seedDueOrder(`ord_claim_${i}`, base + i);

    const result = await retryPendingPetpoojaOrdersWorker();

    expect(result).toEqual({ retriedCount: 100, failedCount: 0 });
    expect(stats.getAll).toEqual([100]);
    expect(stats.txGet).toBe(0);
    expect(pushOrderToPetpooja).toHaveBeenCalledTimes(100);
    // The claim landed: every candidate left the retry lane.
    for (let i = 0; i < 100; i++) {
      expect(savedDocs[`orders/ord_claim_${i}`].petpoojaStatus).toBe("processing");
      expect(savedDocs[`orders/ord_claim_${i}`].petpoojaClaimedAt).toBeTypeOf("number");
    }
  });

  it("falls back to per-document tx.get when the transaction exposes no getAll", async () => {
    hooks.getAllSupported = false;
    const base = Date.now() - 10 * 60 * 1000;
    seedDueOrder("ord_shim_1", base);
    seedDueOrder("ord_shim_2", base + 1);

    const result = await retryPendingPetpoojaOrdersWorker();

    expect(result).toEqual({ retriedCount: 2, failedCount: 0 });
    expect(stats.getAll).toEqual([]);
    expect(stats.txGet).toBe(2);
    expect(savedDocs["orders/ord_shim_1"].petpoojaStatus).toBe("processing");
    expect(savedDocs["orders/ord_shim_2"].petpoojaStatus).toBe("processing");
  });
});
