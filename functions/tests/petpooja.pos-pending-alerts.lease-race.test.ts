import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: alert lease + resolve race in posPendingAlertsWorker.
 *
 * Defect 1 (no lease / dedupe): the stage marker was written only AFTER
 * dispatch via an unconditional set, so two overlapping ticks both saw a
 * missing marker and both paged the branch. The worker now claims the
 * stage with a lease in a transaction before dispatching.
 *
 * Defect 2 (resolve race): the scan snapshot was trusted at dispatch time,
 * so an order confirmed/resolved between scan and dispatch still paged
 * staff. The claim re-reads the fresh document and refuses when the stage
 * is no longer owed.
 */
const { mockDb, savedDocs, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const hooks: { beforeTx?: () => void } = {};
  let txChain: Promise<unknown> = Promise.resolve();

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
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
          startAfter: (doc: any) => q(filters, order, doc?.id, limitCount),
          get: async () => {
            let rows = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => ({ id: p.slice(col.length + 1), data, ref: docRef(col, p.slice(col.length + 1)) }))
              .filter((d) => filters.every((f) => d.data[f.field] === f.value));
            if (order) {
              rows = rows.sort((a, b) => {
                const va = a.data[order.field]?.toMillis?.() ?? a.data[order.field] ?? 0;
                const vb = b.data[order.field]?.toMillis?.() ?? b.data[order.field] ?? 0;
                return order.dir === "desc" ? vb - va : va - vb;
              });
            }
            if (cursorId) {
              const at = rows.findIndex((r) => r.id === cursorId);
              if (at >= 0) rows = rows.slice(at + 1);
            }
            if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
            return { docs: rows.map((r) => ({ ...r, data: () => r.data })), empty: rows.length === 0 };
          },
        });
        return q([{ field, value }]);
      },
    }),
    // Serialized transactions, like Firestore's contention handling: a
    // second claim cannot interleave inside the first claim's tx.
    runTransaction: (fn: any) => {
      const run = txChain.then(async () => {
        hooks.beforeTx?.();
        return fn({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        });
      });
      txChain = run.catch(() => undefined);
      return run;
    },
  };

  return { mockDb, savedDocs, hooks };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { posPendingAlertsWorker } from "../src/modules/petpooja/posPendingAlerts";

const MINUTE = 60_000;

function addOrder(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "b1",
    shortCode: "BUR-123",
    paymentStatus: "completed",
    petpoojaStatus: "pending_retry",
    payment: { status: "completed", verifiedAt: Date.now() - 3 * MINUTE },
    ...overrides,
  };
}

describe("POS pending alerts — lease and resolve race", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    delete hooks.beforeTx;
    vi.mocked(dispatchFCM).mockClear();
    vi.mocked(dispatchFCM).mockReset();
    vi.mocked(dispatchFCM).mockResolvedValue(true);
  });

  it("overlapping ticks dispatch a stage only once (lease dedupe)", async () => {
    addOrder("race_dup");
    let releaseDispatch!: () => void;
    const gate = new Promise<void>((resolve) => (releaseDispatch = resolve));
    vi.mocked(dispatchFCM).mockImplementation(async () => {
      await gate;
      return true;
    });

    const first = posPendingAlertsWorker();
    await vi.waitFor(() => expect(dispatchFCM).toHaveBeenCalledTimes(1));

    // Second tick starts while the first is still inside dispatchFCM.
    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 0, escalations5m: 0 });
    releaseDispatch();
    await expect(first).resolves.toEqual({ alerts2m: 1, escalations5m: 0 });

    expect(dispatchFCM).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/race_dup"].posPendingAlert2mAt).toBeTypeOf("number");
    expect(savedDocs["orders/race_dup"].posPendingAlert2mLeaseAt).toBe(0);
  });

  it("does not alert an order resolved between scan and dispatch", async () => {
    addOrder("race_resolved");
    // The KOT confirms after the scan read the order but before the claim
    // transaction reads it fresh.
    hooks.beforeTx = () => {
      savedDocs["orders/race_resolved"] = {
        ...savedDocs["orders/race_resolved"],
        petpoojaStatus: "confirmed",
        petpoojaOrderId: "pp_99",
      };
      delete hooks.beforeTx;
    };

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(dispatchFCM).not.toHaveBeenCalled();
    expect(savedDocs["orders/race_resolved"].posPendingAlert2mAt).toBeUndefined();
  });

  it("releases the lease on transport failure so the next tick retries", async () => {
    addOrder("race_retry");
    vi.mocked(dispatchFCM).mockResolvedValueOnce(false);

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(savedDocs["orders/race_retry"].posPendingAlert2mAt).toBeUndefined();
    expect(savedDocs["orders/race_retry"].posPendingAlert2mLeaseAt).toBe(0);

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 1, escalations5m: 0 });
    expect(dispatchFCM).toHaveBeenCalledTimes(2);
  });

  it("a crashed 2m claim from an older failure generation does not suppress the new generation's alert", async () => {
    addOrder("race_crash_gen_2m", {
      petpoojaRetryCount: 0,
      posPendingAlert2mLeaseAt: Date.now(),
      posPendingAlert2mLeaseGeneration: 0,
    });
    // A new failure increments the generation while the crashed lease is still
    // inside its 10-minute TTL.
    savedDocs["orders/race_crash_gen_2m"].petpoojaRetryCount = 1;

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 1, escalations5m: 0 });
    expect(dispatchFCM).toHaveBeenCalledTimes(1);
    const doc = savedDocs["orders/race_crash_gen_2m"];
    expect(doc.posPendingAlert2mAt).toBeTypeOf("number");
    expect(doc.posPendingAlert2mGeneration).toBe(1);
    expect(doc.posPendingAlert2mLeaseAt).toBe(0);
    expect(doc.posPendingAlert2mLeaseGeneration).toBe(0);
  });

  it("treats an unstamped legacy lease as stale once a newer failure generation exists", async () => {
    addOrder("race_crash_legacy_2m", {
      petpoojaRetryCount: 1,
      posPendingAlert2mLeaseAt: Date.now(),
    });

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 1, escalations5m: 0 });
    expect(dispatchFCM).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/race_crash_legacy_2m"].posPendingAlert2mGeneration).toBe(1);
  });

  it("still suppresses a duplicate alert for a fresh lease stamped with the current generation", async () => {
    addOrder("race_same_gen_2m", {
      petpoojaRetryCount: 1,
      posPendingAlert2mLeaseAt: Date.now(),
      posPendingAlert2mLeaseGeneration: 1,
    });

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(dispatchFCM).not.toHaveBeenCalled();
  });

  it("a crashed 5m escalation claim from an older failure generation does not suppress the new generation's escalation", async () => {
    addOrder("race_crash_gen_5m", {
      petpoojaRetryCount: 2,
      posPendingEscalated5mLeaseAt: Date.now(),
      posPendingEscalated5mLeaseGeneration: 2,
    });
    savedDocs["orders/race_crash_gen_5m"].payment.verifiedAt = Date.now() - 6 * MINUTE;
    savedDocs["orders/race_crash_gen_5m"].petpoojaRetryCount = 3;

    await expect(posPendingAlertsWorker()).resolves.toEqual({ alerts2m: 0, escalations5m: 1 });
    expect(dispatchFCM).toHaveBeenCalledTimes(2);
    const doc = savedDocs["orders/race_crash_gen_5m"];
    expect(doc.posPendingEscalatedGeneration).toBe(3);
    expect(doc.posPendingEscalated5mLeaseAt).toBe(0);
    expect(doc.posPendingEscalated5mLeaseGeneration).toBe(0);
  });
});
