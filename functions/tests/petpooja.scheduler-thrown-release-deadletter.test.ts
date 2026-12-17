import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression tests for two scheduler defects:
 *
 * 1. LEASE RELEASE ON A THROWN PUSH never spent the attempt: it wrote
 *    `pending_retry` + a next-retry time computed from the OLD
 *    `petpoojaRetryCount` but did not increment the count. A push that kept
 *    throwing before its own failure write (e.g. pre-claim) therefore looped
 *    at the first backoff step forever and never dead-lettered. orderPush's
 *    failure write increments the count and schedules on the incremented
 *    value; the scheduler's release must do the same.
 *
 * 2. DEAD-LETTER RECHECK trusted the scan snapshot: inside its transaction it
 *    never verified the row still existed, was still `pending_retry`, or was
 *    still over budget. A racer claiming the row after the scan (status
 *    `processing`, push claim not yet written) read as classify="none" and
 *    was flipped to `failed` mid-attempt, paging the branch to hand-enter a
 *    KOT an in-flight push might still deliver.
 */
const { mockDb, savedDocs, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const hooks: { mutateBeforeFirstTx: null | ((docs: Record<string, any>) => void) } = {
    mutateBeforeFirstTx: null,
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
    sortField?: string,
    sortDir: "asc" | "desc" = "asc",
    limitCount?: number,
    afterId?: string
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], sortField, sortDir, limitCount, afterId),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
      query(col, filters, field, dir, limitCount, afterId),
    limit: (n: number) => query(col, filters, sortField, sortDir, n, afterId),
    startAfter: (doc: any) =>
      query(col, filters, sortField, sortDir, limitCount, typeof doc === "string" ? doc : doc?.id),
    get: async () => {
      let rows = Object.entries(savedDocs)
        .filter(([p]) => p.startsWith(`${col}/`))
        .map(([p, data]) => ({
          id: p.slice(col.length + 1),
          data,
          ref: docRef(col, p.slice(col.length + 1)),
        }))
        .filter((row) => filters.every((f) => row.data[f.field] === f.value));
      if (sortField) {
        rows = rows.sort((a, b) => {
          const va = a.data[sortField] ?? 0;
          const vb = b.data[sortField] ?? 0;
          if (va === vb) return a.id < b.id ? -1 : 1;
          return sortDir === "desc" ? vb - va : va - vb;
        });
      }
      if (afterId) {
        const at = rows.findIndex((r) => r.id === afterId);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
      return {
        docs: rows.map((r) => ({ ...r, data: () => r.data })),
        empty: rows.length === 0,
      };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => query(col, [{ field, value }]),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      if (hooks.mutateBeforeFirstTx) {
        const mutate = hooks.mutateBeforeFirstTx;
        hooks.mutateBeforeFirstTx = null;
        mutate(savedDocs);
      }
      let hasWritten = false;
      return fn({
        get: async (ref: any) => {
          if (hasWritten) {
            throw new Error(
              "Firestore transactions require all reads to be executed before all writes."
            );
          }
          return ref.get();
        },
        set: async (ref: any, data: any, opts?: any) => {
          hasWritten = true;
          return ref.set(data, opts);
        },
        update: async (ref: any, data: any) => {
          hasWritten = true;
          return ref.update(data);
        },
      });
    }),
  };

  return { mockDb, savedDocs, hooks };
});

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => {}),
}));
vi.mock("../src/modules/petpooja/client", () => ({
  isPetpoojaEnabled: () => true,
}));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));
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
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { PETPOOJA_MAX_RETRY_ATTEMPTS } from "../src/modules/petpooja/retryBackoff";

const MINUTE = 60 * 1000;

function seedOrder(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    // Server-cash marker: admitted, so the caller-less claim may take it.
    paymentChannel: "cash",
    branchId: "branch_scheduler_1",
    status: "pending",
    petpoojaStatus: "pending_retry",
    petpoojaRetryCount: 1,
    petpoojaNextRetryAtMs: Date.now() - MINUTE,
    createdAt: 1_000,
    ...overrides,
  };
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  hooks.mutateBeforeFirstTx = null;
  vi.mocked(pushOrderToPetpooja).mockReset();
  vi.mocked(pushOrderToPetpooja).mockResolvedValue(true as never);
  vi.mocked(dispatchFCM).mockClear();
});

describe("Petpooja scheduler — thrown-push lease release spends the attempt", () => {
  it("increments petpoojaRetryCount and schedules backoff on the incremented count", async () => {
    seedOrder("ord_thrown_release", { petpoojaRetryCount: 1 });
    vi.mocked(pushOrderToPetpooja).mockRejectedValueOnce(new Error("pre-claim boom"));

    const before = Date.now();
    const tick = await retryPendingPetpoojaOrdersWorker();
    const after = Date.now();

    expect(tick).toEqual({ retriedCount: 0, failedCount: 1 });
    const doc = savedDocs["orders/ord_thrown_release"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaClaimedAt).toBeNull();
    // Attempt 2 spent: count 1 -> 2, delay is the 10-minute second step.
    expect(doc.petpoojaRetryCount).toBe(2);
    expect(doc.petpoojaNextRetryAtMs).toBeGreaterThanOrEqual(before + 10 * MINUTE);
    expect(doc.petpoojaNextRetryAtMs).toBeLessThanOrEqual(after + 10 * MINUTE);
  });
});

describe("Petpooja scheduler — dead-letter recheck revalidates fresh state", () => {
  it("does not dead-letter a row a racer claimed (processing) after the scan", async () => {
    seedOrder("ord_deadletter_claimed", {
      petpoojaRetryCount: PETPOOJA_MAX_RETRY_ATTEMPTS + 1,
    });
    // Racer claims between the scan and the dead-letter transaction: status
    // flips to processing, no push claim written yet.
    hooks.mutateBeforeFirstTx = (docs) => {
      docs["orders/ord_deadletter_claimed"].petpoojaStatus = "processing";
      docs["orders/ord_deadletter_claimed"].petpoojaClaimedAt = Date.now();
    };

    const tick = await retryPendingPetpoojaOrdersWorker();

    expect(tick.failedCount).toBe(0);
    const doc = savedDocs["orders/ord_deadletter_claimed"];
    expect(doc.petpoojaStatus).toBe("processing");
    expect(doc.kotSyncFailed).toBeUndefined();
    expect(vi.mocked(dispatchFCM).mock.calls.length).toBe(0);
  });

  it("does not dead-letter a row whose budget was replenished after the scan", async () => {
    seedOrder("ord_deadletter_reset", {
      petpoojaRetryCount: PETPOOJA_MAX_RETRY_ATTEMPTS + 1,
    });
    hooks.mutateBeforeFirstTx = (docs) => {
      docs["orders/ord_deadletter_reset"].petpoojaRetryCount = 0;
    };

    const tick = await retryPendingPetpoojaOrdersWorker();

    expect(tick.failedCount).toBe(0);
    const doc = savedDocs["orders/ord_deadletter_reset"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.kotSyncFailed).toBeUndefined();
    expect(vi.mocked(dispatchFCM).mock.calls.length).toBe(0);
  });
});
