import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Follow-up regressions for the Petpooja retry scheduler
 * (`petpooja.scheduler.ts`), complementing the thrown-release / claim-reads /
 * reread-fault suites:
 *
 *   - KILL/DEADLINE: a tick killed (or deadline-stopped) after claiming but
 *     before pushing must NOT mass-park never-sent orders. The crash lane
 *     returns stale `processing` rows with NO send claim to `pending_retry`
 *     (no retry budget burned); only rows WITH an expired send claim park.
 *   - Crash-lane parity: terminal never-sent rows retire `not_applicable`;
 *     a live send claim is left untouched; a far-future (unreadable via the
 *     shared lease parser) send claim parks instead of reading "busy".
 *   - Shared-parser parity in the claim lane: a terminal row whose send
 *     claim is a fresh `{seconds}` object is BUSY (sender owns it) — the old
 *     number/toMillis-only classifier parked it as unresolved.
 *   - Fulfilled-`false` release: a push that returns false without writing
 *     state releases OUR scheduler claim (still ours, no acceptance, no send
 *     claim) and spends the attempt with backoff.
 *   - Claim-transaction failure never aborts the tick: no pushes happen, but
 *     the dead-letter lane still retires exhausted rows and alerts.
 *   - Index fault: a permanent (code 9) pending_retry scan failure raises
 *     ONE deduped snapshot and returns gracefully.
 *   - No-transaction stores fail closed: no claim, no push, no dead-letter.
 *   - Admission recheck preserved: an unadmitted legacy row is never claimed
 *     or pushed caller-less.
 */
const { mockDb, savedDocs, hooks, runTxImpl } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const hooks: {
    failTxAtCalls: Set<number>;
    scanFailures: Map<string, any>;
    mutateBeforeTxCall: Map<number, (docs: Record<string, any>) => void>;
    txCalls: number;
  } = {
    failTxAtCalls: new Set(),
    scanFailures: new Map(),
    mutateBeforeTxCall: new Map(),
    txCalls: 0,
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
      const statusFilter = filters.find((f) => f.field === "petpoojaStatus");
      const failure = statusFilter ? hooks.scanFailures.get(String(statusFilter.value)) : undefined;
      if (failure) throw failure;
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

  const runTxImpl = vi.fn(async (fn: any) => {
    hooks.txCalls += 1;
    const call = hooks.txCalls;
    const mutate = hooks.mutateBeforeTxCall.get(call);
    if (mutate) {
      hooks.mutateBeforeTxCall.delete(call);
      mutate(savedDocs);
    }
    if (hooks.failTxAtCalls.has(call)) {
      throw Object.assign(new Error("claim transaction contention"), { code: 10 });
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
      getAll: async (...refs: any[]) => {
        if (hasWritten) {
          throw new Error(
            "Firestore transactions require all reads to be executed before all writes."
          );
        }
        return Promise.all(refs.map((ref) => ref.get()));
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
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => query(col, [{ field, value }]),
    }),
    runTransaction: runTxImpl,
  };

  return { mockDb, savedDocs, hooks, runTxImpl };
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
import { captureErrorSnapshot } from "../src/core/errors";
import { warn } from "firebase-functions/logger";
import { PETPOOJA_MAX_RETRY_ATTEMPTS } from "../src/modules/petpooja/retryBackoff";

const MINUTE = 60_000;
const CLAIM_TTL_MS = 10 * MINUTE;

let fakeNow = Date.now();

/** Admitted (server-cash marker) due retry row. */
function seedDue(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    paymentChannel: "cash",
    branchId: "branch_scheduler_fu",
    status: "pending",
    petpoojaStatus: "pending_retry",
    petpoojaRetryCount: 1,
    petpoojaNextRetryAtMs: fakeNow - MINUTE,
    createdAt: fakeNow - 60 * MINUTE,
    ...overrides,
  };
}

function frozenTick(opts?: { tickBudgetMs?: number }) {
  return retryPendingPetpoojaOrdersWorker({
    now: () => fakeNow,
    tickBudgetMs: opts?.tickBudgetMs ?? 8 * 60 * 1000,
  });
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  hooks.failTxAtCalls.clear();
  hooks.scanFailures.clear();
  hooks.mutateBeforeTxCall.clear();
  hooks.txCalls = 0;
  fakeNow = Date.now();
  mockDb.runTransaction = runTxImpl;
  vi.mocked(pushOrderToPetpooja).mockReset();
  vi.mocked(pushOrderToPetpooja).mockResolvedValue(true as never);
  vi.mocked(dispatchFCM).mockClear();
  vi.mocked(captureErrorSnapshot).mockClear();
  vi.mocked(warn).mockClear();
});

describe("crash lane — never-sent rows return, send-claimed rows park", () => {
  it("returns a stale processing row with NO send claim to pending_retry without burning budget", async () => {
    seedDue("ord_crash_never_sent", {
      petpoojaStatus: "processing",
      petpoojaSyncStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 2,
      petpoojaNextRetryAtMs: null,
    });

    const tick = await frozenTick();

    expect(tick.failedCount).toBe(0);
    // The crash lane returns the row to pending_retry FIRST; the same tick's
    // scan then claims and pushes it for real (the scan only reads
    // pending_retry, so this push proves the return happened). Crucially it
    // was never parked and no retry budget was burned by the return.
    expect(vi.mocked(pushOrderToPetpooja)).toHaveBeenCalledWith("ord_crash_never_sent");
    const doc = savedDocs["orders/ord_crash_never_sent"];
    expect(doc.petpoojaStatus).toBe("processing"); // re-claimed by this tick's claim tx
    expect(doc.petpoojaClaimedAt).toBe(fakeNow);
    expect(doc.petpoojaRetryCount).toBe(2); // no budget burned
    expect(doc.kotSyncFailed).toBeUndefined();
  });

  it("parks a stale processing row WITH an expired send claim for reconciliation (no re-POST)", async () => {
    seedDue("ord_crash_sent", {
      petpoojaStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaPushClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 1,
    });

    const tick = await frozenTick();

    expect(tick.failedCount).toBe(1);
    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_crash_sent"];
    expect(doc.petpoojaStatus).toBe("reconciliation_required");
    expect(doc.petpoojaSyncStatus).toBe("reconciliation_required");
  });

  it("retires a terminal never-sent stale processing row as not_applicable", async () => {
    seedDue("ord_crash_terminal", {
      petpoojaStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      status: "cancelled",
    });

    const tick = await frozenTick();

    expect(tick.failedCount).toBe(0);
    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_crash_terminal"];
    expect(doc.petpoojaStatus).toBe("not_applicable");
    expect(doc.kotSyncFailed).toBeUndefined();
  });

  it("leaves a row whose {seconds} send claim is still live completely untouched", async () => {
    seedDue("ord_crash_busy_seconds", {
      petpoojaStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaPushClaimedAt: { seconds: Math.floor((fakeNow - MINUTE) / 1000), nanoseconds: 0 },
    });

    const tick = await frozenTick();

    expect(tick.failedCount).toBe(0);
    const doc = savedDocs["orders/ord_crash_busy_seconds"];
    expect(doc.petpoojaStatus).toBe("processing");
    expect(doc.petpoojaPushClaimedAt).toEqual({
      seconds: Math.floor((fakeNow - MINUTE) / 1000),
      nanoseconds: 0,
    });
  });

  it("parks a far-future send claim (unreadable via the shared parser) instead of treating it as busy forever", async () => {
    seedDue("ord_crash_future_claim", {
      petpoojaStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaPushClaimedAt: fakeNow + 60 * MINUTE,
    });

    const tick = await frozenTick();

    expect(tick.failedCount).toBe(1);
    expect(savedDocs["orders/ord_crash_future_claim"].petpoojaStatus).toBe(
      "reconciliation_required"
    );
  });

  it("logs a bounded warning when the park alert write fails (park + failedCount still stand)", async () => {
    seedDue("ord_park_alert_fail", {
      petpoojaStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaPushClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 1,
    });
    vi.mocked(captureErrorSnapshot).mockRejectedValueOnce(new Error("alert writer down"));

    const tick = await frozenTick();

    // The alert is best-effort; the park and its failure count are not undone.
    expect(tick.failedCount).toBe(1);
    expect(savedDocs["orders/ord_park_alert_fail"].petpoojaStatus).toBe(
      "reconciliation_required"
    );
    const warnCalls = vi.mocked(warn).mock.calls;
    expect(
      warnCalls.some(
        (call) =>
          String(call[0]).includes("park alert failed (non-blocking)") &&
          String(call[1]).includes("alert writer down")
      )
    ).toBe(true);
  });
});

describe("claim lane — shared-parser parity + admission", () => {
  it("treats a fresh {seconds} send claim as busy for a newly-terminal row (no park, no push)", async () => {
    seedDue("ord_claim_seconds_busy");
    // Cancellation + a live sender land between the scan and the claim tx
    // (first tx of the tick is the claim tx: no processing rows seeded).
    hooks.mutateBeforeTxCall.set(1, (docs) => {
      docs["orders/ord_claim_seconds_busy"].status = "cancelled";
      docs["orders/ord_claim_seconds_busy"].petpoojaPushClaimedAt = {
        seconds: Math.floor((fakeNow - MINUTE) / 1000),
        nanoseconds: 0,
      };
    });

    await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_claim_seconds_busy"];
    // Busy = a sender owns it: neither parked nor retired nor claimed by us.
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaClaimedAt).toBeUndefined();
  });

  it("never claims or pushes an unadmitted legacy row (admission recheck preserved)", async () => {
    savedDocs["orders/ord_unadmitted"] = {
      id: "ord_unadmitted",
      branchId: "branch_scheduler_fu",
      status: "pending",
      petpoojaStatus: "pending_retry",
      petpoojaRetryCount: 0,
      createdAt: fakeNow - 60 * MINUTE,
    };

    const tick = await frozenTick();

    expect(tick).toEqual({ retriedCount: 0, failedCount: 0 });
    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_unadmitted"].petpoojaClaimedAt).toBeUndefined();
    expect(savedDocs["orders/ord_unadmitted"].petpoojaStatus).toBe("pending_retry");
  });
});

describe("fulfilled-false release", () => {
  it("releases our claim and spends the attempt when push returns false without writing state", async () => {
    seedDue("ord_false_release", { petpoojaRetryCount: 1 });
    vi.mocked(pushOrderToPetpooja).mockResolvedValue(false as never);

    const before = fakeNow;
    const tick = await frozenTick();

    expect(tick.failedCount).toBe(1);
    const doc = savedDocs["orders/ord_false_release"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaRetryCount).toBe(2);
    expect(doc.petpoojaNextRetryAtMs).toBe(before + 10 * MINUTE);
  });
});

describe("kill / deadline — claimed-but-unpushed rows are returned, never parked", () => {
  it("stops at the tick deadline and the next tick's crash lane hands the unpushed chunk back for a real send", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `ord_kill_${i}`);
    ids.forEach((id, i) =>
      seedDue(id, { createdAt: fakeNow - 60 * MINUTE + i, petpoojaRetryCount: 1 })
    );
    // First chunk's pushes blow the tick budget (slow POS): the mutable clock
    // jumps past the deadline while chunk 1 is in flight. The mock emulates
    // orderPush's own success write (`synced`) for the rows it "sends".
    vi.mocked(pushOrderToPetpooja).mockImplementation(async (id: string) => {
      fakeNow += 2 * MINUTE;
      savedDocs[`orders/${id}`].petpoojaStatus = "synced";
      return true as never;
    });

    const tick1 = await frozenTick({ tickBudgetMs: MINUTE });
    expect(tick1.retriedCount).toBe(4);
    expect(vi.mocked(pushOrderToPetpooja)).toHaveBeenCalledTimes(4);
    // Chunk 2 was claimed but never sent: still processing, NO send claim,
    // and crucially NOT parked.
    for (const id of ids.slice(4)) {
      expect(savedDocs[`orders/${id}`].petpoojaStatus).toBe("processing");
      expect(savedDocs[`orders/${id}`].petpoojaPushClaimedAt).toBeUndefined();
    }

    // Next tick, after the scheduler claim TTL: crash lane returns them to
    // pending_retry (no budget burned), the same tick then claims + pushes.
    fakeNow += CLAIM_TTL_MS + MINUTE;
    vi.mocked(pushOrderToPetpooja).mockReset();
    vi.mocked(pushOrderToPetpooja).mockResolvedValue(true as never);
    const tick2 = await frozenTick({ tickBudgetMs: 8 * MINUTE });

    expect(tick2.retriedCount).toBe(4);
    for (const id of ids.slice(4)) {
      const doc = savedDocs[`orders/${id}`];
      expect(doc.petpoojaStatus).toBe("processing"); // claimed by tick2's push mock (no terminal write)
      expect(doc.petpoojaRetryCount).toBe(1); // crash-lane return burned nothing
    }
  });
});

describe("claim-transaction failure", () => {
  it("pushes nothing, but the dead-letter lane still runs and alerts", async () => {
    seedDue("ord_claimfail_due", { petpoojaRetryCount: 1 });
    seedDue("ord_claimfail_exhausted", {
      petpoojaRetryCount: PETPOOJA_MAX_RETRY_ATTEMPTS + 1,
    });
    // First transaction of the tick = the claim transaction.
    hooks.failTxAtCalls.add(1);

    const tick = await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_claimfail_due"].petpoojaStatus).toBe("pending_retry");
    expect(savedDocs["orders/ord_claimfail_due"].petpoojaClaimedAt).toBeUndefined();
    const exhausted = savedDocs["orders/ord_claimfail_exhausted"];
    expect(exhausted.petpoojaStatus).toBe("failed");
    expect(exhausted.kotSyncFailed).toBe(true);
    expect(vi.mocked(dispatchFCM)).toHaveBeenCalled();
    expect(tick.failedCount).toBe(1);
  });
});

describe("scan index fault", () => {
  it("captures ONE deduped snapshot for a code-9 pending_retry scan failure and returns gracefully", async () => {
    seedDue("ord_indexfault_due");
    hooks.scanFailures.set(
      "pending_retry",
      Object.assign(new Error("The query requires an index."), { code: 9 })
    );

    const tick = await frozenTick();

    expect(tick).toEqual({ retriedCount: 0, failedCount: 0 });
    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    const calls = vi.mocked(captureErrorSnapshot).mock.calls;
    expect(calls).toHaveLength(1);
    const [snapshot, options] = calls[0] as any[];
    expect(snapshot.source).toBe("petpooja");
    expect(snapshot.severity).toBe("high");
    expect(options?.snapshotId).toBe("petpooja_retry_scan_perm_pending_retry");
  });
});

describe("no-transaction stores fail closed", () => {
  it("claims nothing, pushes nothing and dead-letters nothing without runTransaction", async () => {
    seedDue("ord_notx_due", { petpoojaRetryCount: 1 });
    seedDue("ord_notx_exhausted", {
      petpoojaRetryCount: PETPOOJA_MAX_RETRY_ATTEMPTS + 1,
    });
    mockDb.runTransaction = undefined;

    const tick = await frozenTick();

    expect(tick).toEqual({ retriedCount: 0, failedCount: 0 });
    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchFCM)).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_notx_due"].petpoojaStatus).toBe("pending_retry");
    expect(savedDocs["orders/ord_notx_due"].petpoojaClaimedAt).toBeUndefined();
    expect(savedDocs["orders/ord_notx_exhausted"].petpoojaStatus).toBe("pending_retry");
    expect(savedDocs["orders/ord_notx_exhausted"].kotSyncFailed).toBeUndefined();
  });
});

/**
 * W17-R6-01 (P3): the terminal-retirement recheck used to read
 * `petpoojaStatus` ONLY, while the mirror sweep feeds it rows that may carry
 * `petpoojaSyncStatus` alone. Such a row was collected every tick and skipped
 * forever inside the transaction (never retired, never paged, and its 100-row
 * cap could starve genuine retirements). The recheck now uses the same
 * canonical-non-empty-wins-else-mirror rule as the claim/dead-letter lanes.
 */
describe("terminal retirement recheck uses the effective status spelling", () => {
  it("retires a mirror-only terminal row to not_applicable and leaves nothing for the next tick", async () => {
    savedDocs["orders/ord_mirror_terminal_retire"] = {
      id: "ord_mirror_terminal_retire",
      branchId: "branch_scheduler_fu",
      status: "cancelled",
      // ONLY the mirror spelling: no petpoojaStatus, no createdAt, no
      // recorded acceptance. Reachable solely through the mirror sweep.
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaClaimedAt: fakeNow - 30 * MINUTE,
    };

    const tick = await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchFCM)).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_mirror_terminal_retire"];
    expect(doc.petpoojaStatus).toBe("not_applicable");
    expect(doc.petpoojaSyncStatus).toBe("not_applicable");
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
    expect(doc.kotSyncFailed).toBeUndefined();
    expect(tick).toEqual({ retriedCount: 0, failedCount: 0 });

    // Next tick: the row left both spellings, so no lane collects it again.
    const afterFirstTick = savedDocs["orders/ord_mirror_terminal_retire"];
    const txCallsAfterFirst = hooks.txCalls;
    await frozenTick();
    expect(hooks.txCalls).toBe(txCallsAfterFirst);
    expect(savedDocs["orders/ord_mirror_terminal_retire"]).toBe(afterFirstTick);
  });

  it("still skips retirement when the canonical status moved off pending_retry", async () => {
    seedDue("ord_terminal_canonical_moved", {
      status: "cancelled",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 0,
    });
    // A racer settles the canonical spelling between the scan and the
    // retirement transaction; the stale mirror still says pending_retry.
    hooks.mutateBeforeTxCall.set(1, (docs) => {
      docs["orders/ord_terminal_canonical_moved"].petpoojaStatus = "synced";
    });

    await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchFCM)).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_terminal_canonical_moved"];
    // Non-empty canonical wins: no retirement, no rewrite of either field.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    expect(doc.lastPetpoojaError).toBeUndefined();
    expect(doc.petpoojaClaimedAt).toBeUndefined();
  });

  it("leaves a mirror-only terminal row with recorded acceptance untouched", async () => {
    const claimedAt = fakeNow - 5 * MINUTE;
    savedDocs["orders/ord_mirror_terminal_accepted"] = {
      id: "ord_mirror_terminal_accepted",
      branchId: "branch_scheduler_fu",
      status: "cancelled",
      petpoojaSyncStatus: "pending_retry",
      petpoojaOrderId: "pp_already_at_pos",
      petpoojaClaimedAt: claimedAt,
      petpoojaPushClaimedAt: claimedAt,
    };

    await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchFCM)).not.toHaveBeenCalled();
    // Collected by the mirror sweep but excluded from retirement by the
    // acceptance guard: no transaction ran, nothing was rewritten.
    expect(hooks.txCalls).toBe(0);
    const doc = savedDocs["orders/ord_mirror_terminal_accepted"];
    expect(doc.petpoojaStatus).toBeUndefined();
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    expect(doc.petpoojaOrderId).toBe("pp_already_at_pos");
    expect(doc.petpoojaClaimedAt).toBe(claimedAt);
    expect(doc.petpoojaPushClaimedAt).toBe(claimedAt);
  });
});

/**
 * W22-R6-02 (P3): the crash lane could not see OR return mirror-only
 * `processing` rows. Its scan read `petpoojaStatus == "processing"` only, and
 * its transactional recheck read `freshData.petpoojaStatus` only, so a row
 * carrying `petpoojaSyncStatus: "processing"` alone (canonical empty, stale or
 * absent scheduler claim, no unresolved send claim) was returned by neither
 * this lane nor the pending_retry lane: stuck forever. The lane now pages the
 * mirror spelling once (deduped by doc id with the canonical page) and judges
 * the EFFECTIVE status in the recheck (non-empty canonical wins, mirror decides
 * only when canonical is empty), the same rule as `resolvePendingRetrySpelling`
 * and posPendingAlerts' `effectivePosStatus`.
 */
describe("crash lane reaches mirror-only processing rows (W22-R6-02)", () => {
  it("returns a mirror-only stale row with no send claim to pending_retry without a POST or budget burn", async () => {
    savedDocs["orders/ord_mirror_crash_never_sent"] = {
      id: "ord_mirror_crash_never_sent",
      branchId: "branch_scheduler_fu",
      status: "pending",
      // ONLY the mirror spelling: no petpoojaStatus, no createdAt. Reachable
      // solely through the crash lane's new mirror page. Deliberately
      // unadmitted (no server payment marker), so the same tick's retry claim
      // recheck refuses to push it: the return itself is what is observed.
      petpoojaSyncStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 2,
      petpoojaNextRetryAtMs: null,
    };

    const tick = await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(tick.failedCount).toBe(0);
    const doc = savedDocs["orders/ord_mirror_crash_never_sent"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    expect(doc.petpoojaRetryCount).toBe(2); // no budget burned by the return
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(doc.kotSyncFailed).toBeUndefined();
  });

  it("parks a mirror-only stale row with an unresolved send claim for reconciliation (no re-POST)", async () => {
    savedDocs["orders/ord_mirror_crash_sent"] = {
      id: "ord_mirror_crash_sent",
      branchId: "branch_scheduler_fu",
      status: "pending",
      petpoojaSyncStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaPushClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 1,
    };

    const tick = await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(tick.failedCount).toBe(1);
    const doc = savedDocs["orders/ord_mirror_crash_sent"];
    expect(doc.petpoojaStatus).toBe("reconciliation_required");
    expect(doc.petpoojaSyncStatus).toBe("reconciliation_required");
    expect(doc.kotSyncFailed).toBe(true);
    expect(doc.petpoojaAmbiguousProcessing).toBe(true);
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(doc.petpoojaClaimedAt).toBeNull();
  });

  it("records the canonical acceptance status for a mirror-only row with a recorded acceptance (no POST)", async () => {
    savedDocs["orders/ord_mirror_crash_accepted"] = {
      id: "ord_mirror_crash_accepted",
      branchId: "branch_scheduler_fu",
      status: "pending",
      petpoojaSyncStatus: "processing",
      petpoojaOrderId: "pp_accepted_1",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 1,
    };

    const tick = await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(tick.failedCount).toBe(0);
    const doc = savedDocs["orders/ord_mirror_crash_accepted"];
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
  });

  it("processes a row carrying BOTH spellings exactly once", async () => {
    savedDocs["orders/ord_crash_both_spellings"] = {
      id: "ord_crash_both_spellings",
      branchId: "branch_scheduler_fu",
      status: "pending",
      petpoojaStatus: "processing",
      petpoojaSyncStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaPushClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
      petpoojaRetryCount: 1,
    };

    const tick = await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    expect(tick.failedCount).toBe(1);
    // ONE crash recheck: the shared seen set merged the doc returned by both
    // pages. Without the dedupe this would be two transactions.
    expect(hooks.txCalls).toBe(1);
    expect(savedDocs["orders/ord_crash_both_spellings"].petpoojaStatus).toBe(
      "reconciliation_required"
    );
  });

  it("leaves a mirror-only row whose send claim is still live completely untouched", async () => {
    const livePushClaim = {
      seconds: Math.floor((fakeNow - MINUTE) / 1000),
      nanoseconds: 0,
    };
    const staleSchedulerClaim = fakeNow - CLAIM_TTL_MS - MINUTE;
    savedDocs["orders/ord_mirror_crash_busy"] = {
      id: "ord_mirror_crash_busy",
      branchId: "branch_scheduler_fu",
      status: "pending",
      petpoojaSyncStatus: "processing",
      petpoojaClaimedAt: staleSchedulerClaim,
      petpoojaPushClaimedAt: livePushClaim,
      petpoojaRetryCount: 1,
    };

    await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_mirror_crash_busy"];
    // A live sender owns it: neither spelling nor either claim is rewritten.
    expect(doc.petpoojaStatus).toBeUndefined();
    expect(doc.petpoojaSyncStatus).toBe("processing");
    expect(doc.petpoojaPushClaimedAt).toEqual(livePushClaim);
    expect(doc.petpoojaClaimedAt).toBe(staleSchedulerClaim);
  });

  it("lets a non-empty canonical status win over a stale mirror 'processing' (no write)", async () => {
    savedDocs["orders/ord_mirror_crash_canonical_wins"] = {
      id: "ord_mirror_crash_canonical_wins",
      branchId: "branch_scheduler_fu",
      status: "pending",
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "processing",
      petpoojaClaimedAt: fakeNow - CLAIM_TTL_MS - MINUTE,
    };

    await frozenTick();

    expect(vi.mocked(pushOrderToPetpooja)).not.toHaveBeenCalled();
    // The mirror page returned it, but the effective status is the canonical
    // one: the recheck skips without rewriting either spelling.
    const doc = savedDocs["orders/ord_mirror_crash_canonical_wins"];
    expect(doc.petpoojaStatus).toBe("reconciliation_required");
    expect(doc.petpoojaSyncStatus).toBe("processing");
  });
});
