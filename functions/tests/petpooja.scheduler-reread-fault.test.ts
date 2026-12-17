import { describe, it, expect, vi, beforeEach } from "vitest";

const { savedDocs, control } = vi.hoisted(() => ({
  savedDocs: new Map<string, any>(),
  control: {
    rereadError: null as any,
    getCallsByPath: new Map<string, number>(),
  },
}));

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/modules/petpooja/client", () => ({
  isPetpoojaEnabled: () => true,
}));

vi.mock("../src/modules/petpooja/orderPush", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    pushOrderToPetpooja: vi.fn(async () => false),
    wasPushDeferredBusy: vi.fn(() => false),
  };
});

vi.mock("../src/core/firebase", () => {
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        const count = (control.getCallsByPath.get(path) ?? 0) + 1;
        control.getCallsByPath.set(path, count);
        // First get() is inside the claim transaction; second get() is the busy-deferral re-read.
        if (count >= 2 && control.rereadError) {
          throw control.rereadError;
        }
        return {
          exists: savedDocs.has(path),
          id,
          data: () => savedDocs.get(path),
          ref: docRef(col, id),
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        const prev = savedDocs.get(path);
        savedDocs.set(path, opts?.merge && prev ? { ...prev, ...data } : { ...data });
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, val: any) => {
        const q = (filters: Array<{ field: string; val: any }>): any => ({
          where: (f: string, _o: string, v: any) => q([...filters, { field: f, val: v }]),
          orderBy: () => q(filters),
          limit: () => q(filters),
          get: async () => {
            const matched = [...savedDocs.entries()]
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => {
                const id = p.slice(col.length + 1);
                return { id, ref: docRef(col, id), data: () => data };
              })
              .filter((row) => filters.every((f) => row.data()[f.field] === f.val));
            return { docs: matched, empty: matched.length === 0 };
          },
        });
        return q([{ field, val }]);
      },
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };

  return { db: mockDb };
});

import * as logger from "firebase-functions/logger";
import { retryPendingPetpoojaOrdersWorker } from "../src/modules/petpooja/petpooja.scheduler";

describe("petpooja.scheduler busy-deferral re-read fault visibility", () => {
  beforeEach(() => {
    savedDocs.clear();
    control.getCallsByPath.clear();
    control.rereadError = null;
    vi.mocked(logger.error).mockClear();
  });

  it("re-read rejection with code 9 logs at error level with code and is not counted as push failure", async () => {
    savedDocs.set("orders/ord_reread_9", {
      id: "ord_reread_9",
      // Server-cash marker: admitted, so the caller-less claim may take it.
      paymentChannel: "cash",
      petpoojaStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaNextRetryAtMs: Date.now() - 60_000,
      createdAt: 1_000,
    });
    control.rereadError = Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 });

    const tick: any = await retryPendingPetpoojaOrdersWorker();

    expect(tick.failedCount).toBe(0);
    expect(tick.rereadFailedCount).toBe(1);

    const errorLogs = vi.mocked(logger.error).mock.calls
      .map((args) => args.map(String).join(" "))
      .join("\n");
    expect(errorLogs).toMatch(/\b9\b/);
  });
});
