import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W1-R6-F2 — a PROVEN pre-POST refusal must not burn the KOT retry budget.
 *
 * `releaseOwnedClaim` used to increment `petpoojaRetryCount` and schedule
 * backoff for EVERY release, including throws that provably happened before any
 * byte reached the POS:
 *   - `PetpoojaClaimUnavailableError` (`code: PETPOOJA_CLAIM_UNAVAILABLE`) — the
 *     claim transaction failed: no lease, no POST, no consumption;
 *   - `PETPOOJA_DISABLED` / `PETPOOJA_NOT_CONFIGURED` — the bridge never called
 *     the vendor;
 *   - `BLOCKED_CONFIGURATION` typed refusals — thrown strictly pre-POST.
 *
 * Five claim contractions therefore dead-lettered a paid order and paged the
 * branch to "enter the KOT manually" for a ticket that was never even sent.
 * The fix keeps those rows due in `pending_retry` with the count untouched,
 * while a GENUINE failure (anything untyped) still spends an attempt.
 */
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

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
    };
  };

  const query = (
    col: string,
    filters: Array<{ field: string; value: any }>,
    sortField?: string,
    limitCount?: number,
    afterId?: string
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], sortField, limitCount, afterId),
    orderBy: (field: string) => query(col, filters, field, limitCount, afterId),
    limit: (n: number) => query(col, filters, sortField, n, afterId),
    startAfter: (doc: any) =>
      query(col, filters, sortField, limitCount, typeof doc === "string" ? doc : doc?.id),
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
        // `__name__` and any equal-valued timestamp both fall back to id order.
        rows = rows.sort((a, b) => {
          const va = sortField === "__name__" ? 0 : (a.data[sortField] ?? 0);
          const vb = sortField === "__name__" ? 0 : (b.data[sortField] ?? 0);
          if (va === vb) return a.id < b.id ? -1 : 1;
          return va - vb;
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
      return fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
      });
    }),
  };

  return { mockDb, savedDocs };
});

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

const errorCalls: any[] = [];
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snapshot: any) => {
    errorCalls.push(snapshot);
    return "err";
  }),
}));

vi.mock("../src/modules/petpooja/client", async (importOriginal) => {
  const actual: any = await importOriginal();
  // The worker itself must run (enabled flag true); the DISABLED error class
  // and its factory stay real so the test throws exactly what production does.
  return { ...actual, isPetpoojaEnabled: () => true };
});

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
import {
  PetpoojaClaimUnavailableError,
  pushOrderToPetpooja,
} from "../src/modules/petpooja/orderPush";
import { PetpoojaDisabledError } from "../src/modules/petpooja/client";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { PETPOOJA_MAX_RETRY_ATTEMPTS } from "../src/modules/petpooja/retryBackoff";

function seedOrder(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    paymentChannel: "cash",
    branchId: "branch_f2",
    status: "pending",
    petpoojaStatus: "pending_retry",
    petpoojaRetryCount: 0,
    petpoojaNextRetryAtMs: Date.now() - 60_000,
    createdAt: 1_000,
    ...overrides,
  };
}

function deadLetterSnapshots(): any[] {
  return errorCalls.filter((s) =>
    String(s?.message || "").includes("retries exhausted")
  );
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  errorCalls.length = 0;
  vi.mocked(pushOrderToPetpooja).mockReset();
  vi.mocked(pushOrderToPetpooja).mockResolvedValue(true as never);
  vi.mocked(dispatchFCM).mockClear();
});

describe("W1-R6-F2 — claim-unavailable never spends the retry budget", () => {
  it("repeated claim-transaction failures keep the row pending_retry and never dead-letter", async () => {
    seedOrder("ord_claim_unavailable");
    vi.mocked(pushOrderToPetpooja).mockImplementation(async (orderId: string) => {
      throw new PetpoojaClaimUnavailableError(orderId, new Error("contention"), true);
    });

    for (let tick = 0; tick < PETPOOJA_MAX_RETRY_ATTEMPTS + 3; tick++) {
      await retryPendingPetpoojaOrdersWorker();
      const doc = savedDocs["orders/ord_claim_unavailable"];
      expect(doc.petpoojaStatus).toBe("pending_retry");
      // No attempt burned: the same count as the seed.
      expect(doc.petpoojaRetryCount).toBe(0);
      // Due immediately (no invented backoff for work that never happened).
      expect(doc.petpoojaNextRetryAtMs).toBeNull();
      expect(doc.kotSyncFailed).toBeUndefined();
    }

    expect(deadLetterSnapshots()).toHaveLength(0);
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(0);
  });

  it("a disabled bridge (PETPOOJA_DISABLED) never burns the budget either", async () => {
    seedOrder("ord_disabled", { petpoojaRetryCount: 2 });
    vi.mocked(pushOrderToPetpooja).mockImplementation(async () => {
      throw new PetpoojaDisabledError("KOT push");
    });

    for (let tick = 0; tick < PETPOOJA_MAX_RETRY_ATTEMPTS + 1; tick++) {
      await retryPendingPetpoojaOrdersWorker();
      expect(savedDocs["orders/ord_disabled"].petpoojaStatus).toBe("pending_retry");
      expect(savedDocs["orders/ord_disabled"].petpoojaRetryCount).toBe(2);
    }
    expect(deadLetterSnapshots()).toHaveLength(0);
  });
});

describe("W1-R6-F2 — genuine failures still spend an attempt", () => {
  it("an untyped throw increments the count and reschedules backoff as before", async () => {
    seedOrder("ord_genuine", { petpoojaRetryCount: 1 });
    vi.mocked(pushOrderToPetpooja).mockRejectedValueOnce(new Error("socket boom"));

    const before = Date.now();
    await retryPendingPetpoojaOrdersWorker();

    const doc = savedDocs["orders/ord_genuine"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaRetryCount).toBe(2);
    expect(doc.petpoojaNextRetryAtMs).toBeGreaterThanOrEqual(before + 10 * 60 * 1000);
  });

  it("a pre-POST refusal at the LAST attempt does not dead-letter on the next tick", async () => {
    seedOrder("ord_not_dead_lettered", {
      petpoojaRetryCount: PETPOOJA_MAX_RETRY_ATTEMPTS,
    });
    vi.mocked(pushOrderToPetpooja).mockImplementation(async (orderId: string) => {
      throw new PetpoojaClaimUnavailableError(orderId, new Error("contention"), false);
    });

    await retryPendingPetpoojaOrdersWorker();
    expect(savedDocs["orders/ord_not_dead_lettered"].petpoojaRetryCount).toBe(
      PETPOOJA_MAX_RETRY_ATTEMPTS
    );

    // Next tick: the counts are still within budget, so the dead-letter pass
    // must not touch it (the old code flipped it to `failed` here).
    await retryPendingPetpoojaOrdersWorker();
    expect(savedDocs["orders/ord_not_dead_lettered"].petpoojaStatus).toBe("pending_retry");
    expect(savedDocs["orders/ord_not_dead_lettered"].kotSyncFailed).toBeUndefined();
    expect(deadLetterSnapshots()).toHaveLength(0);
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(0);
  });

  it("genuine failures at the last attempt still dead-letter with one branch alert", async () => {
    seedOrder("ord_dead_letters", {
      petpoojaRetryCount: PETPOOJA_MAX_RETRY_ATTEMPTS,
    });
    vi.mocked(pushOrderToPetpooja).mockRejectedValue(new Error("socket boom"));

    // Tick 1 spends the last attempt (count -> MAX+1).
    await retryPendingPetpoojaOrdersWorker();
    expect(savedDocs["orders/ord_dead_letters"].petpoojaRetryCount).toBe(
      PETPOOJA_MAX_RETRY_ATTEMPTS + 1
    );
    // Tick 2 dead-letters it.
    await retryPendingPetpoojaOrdersWorker();

    const doc = savedDocs["orders/ord_dead_letters"];
    expect(doc.petpoojaStatus).toBe("failed");
    expect(doc.kotSyncFailed).toBe(true);
    expect(deadLetterSnapshots()).toHaveLength(1);
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(1);
  });
});
