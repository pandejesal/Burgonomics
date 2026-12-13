import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Atomic scheduler lock: two ticks that overlap must not BOTH run. The old
// read-then-write lock let both callers read an unclaimed lease before either
// wrote, so a slow tick and the next one double-processed the same queue.
const { mockDb, lockDocs, control, stats, snapshotCalls } = vi.hoisted(() => {
  const lockDocs: Record<string, any> = {};
  const control: { failReads: boolean; failWrites: boolean; failError: any; transactions: number } = {
    failReads: false,
    failWrites: false,
    failError: null,
    transactions: 0,
  };
  const snapshotCalls: Array<{ snapshot: any; opts: any }> = [];
  const stats = { transactions: 0 };
  const refFor = (docId: string) => ({
    id: docId,
    path: `scheduler_locks/${docId}`,
    get: async () => {
      if (control.failReads) throw control.failError ?? new Error("read unavailable");
      return {
        exists: Object.prototype.hasOwnProperty.call(lockDocs, docId),
        data: () => (lockDocs[docId] ? { ...lockDocs[docId] } : undefined),
      };
    },
    set: async (data: any, options?: any) => {
      if (control.failWrites) throw control.failError ?? new Error("write unavailable");
      lockDocs[docId] =
        options?.merge && lockDocs[docId] ? { ...lockDocs[docId], ...data } : { ...data };
    },
    delete: async () => {
      if (control.failWrites) throw control.failError ?? new Error("write unavailable");
      delete lockDocs[docId];
    },
  });
  // Firestore serializes transactions; mirror that so a transactional claim is
  // observably different from the old read-then-write pair.
  let chain: Promise<unknown> = Promise.resolve();
  const mockDb: any = {
    collection: (col: string) => ({ doc: (docId: string) => refFor(docId) }),
    runTransaction: (fn: any) => {
      stats.transactions++;
      const run = chain.then(async () => {
        // Firestore commits writes at the end of the transaction; mirror that
        // so a failed write rejects runTransaction (and the lock fails open).
        const writes: Array<Promise<unknown>> = [];
        const result = await fn({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, options?: any) => {
            writes.push(Promise.resolve(ref.set(data, options)));
          },
          delete: (ref: any) => {
            writes.push(Promise.resolve(ref.delete()));
          },
        });
        await Promise.all(writes);
        return result;
      });
      // Keep the queue alive and attach a handler so a rejected transaction is
      // reported to its caller, not as an unhandled rejection here.
      run.catch(() => undefined);
      chain = run.catch(() => undefined);
      return run;
    },
  };
  void control.transactions;
  return { mockDb, lockDocs, control, stats, snapshotCalls };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts: any) => {
    snapshotCalls.push({ snapshot, opts });
    return opts?.snapshotId ?? "test-snapshot";
  }),
}));

import { withSchedulerLock } from "../src/core/schedulerLock";

const TTL = 60_000;

describe("withSchedulerLock (POS-02)", () => {
  beforeEach(() => {
    for (const key of Object.keys(lockDocs)) delete lockDocs[key];
    control.failReads = false;
    control.failWrites = false;
    control.failError = null;
    stats.transactions = 0;
    snapshotCalls.length = 0;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const codedError = (code: unknown, message: string) =>
    Object.assign(new Error(message), { code });

  it("lets exactly one of two concurrent callers run, then releases the lease", async () => {
    let releaseWork!: () => void;
    let enteredWork!: () => void;
    const workEntered = new Promise<void>(resolve => { enteredWork = resolve; });
    const workGate = new Promise<void>(resolve => { releaseWork = resolve; });
    const work = vi.fn(async () => { enteredWork(); await workGate; return "done"; });
    const first = withSchedulerLock("overlap", TTL, work);
    await workEntered;
    // Second caller while the first run is still in progress must skip.
    await expect(withSchedulerLock("overlap", TTL, work)).resolves.toEqual({ ran: false });
    expect(work).toHaveBeenCalledTimes(1);
    releaseWork();
    await expect(first).resolves.toEqual({ ran: true, result: "done" });
    expect(work).toHaveBeenCalledTimes(1);
    // Lease released in finally (previously pinned as never released).
    expect(lockDocs["overlap"]).toBeUndefined();
  });

  it("releases after a successful run so the next tick runs within the TTL", async () => {
    const work = vi.fn(async () => "done");
    await expect(withSchedulerLock("cadence", TTL, work)).resolves.toEqual({ ran: true, result: "done" });
    expect(lockDocs["cadence"]).toBeUndefined();
    await expect(withSchedulerLock("cadence", TTL, work)).resolves.toEqual({ ran: true, result: "done" });
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("releases in finally and propagates the error when the run throws", async () => {
    const boom = new Error("boom");
    await expect(withSchedulerLock("fails", TTL, async () => { throw boom; })).rejects.toBe(boom);
    expect(lockDocs["fails"]).toBeUndefined();
    await expect(withSchedulerLock("fails", TTL, async () => "recovered")).resolves.toEqual({ ran: true, result: "recovered" });
  });

  it("does not delete a lease taken over by another owner", async () => {
    let releaseWork!: () => void;
    let enteredWork!: () => void;
    const workEntered = new Promise<void>(resolve => { enteredWork = resolve; });
    const workGate = new Promise<void>(resolve => { releaseWork = resolve; });
    const first = withSchedulerLock("fenced", TTL, async () => { enteredWork(); await workGate; return "done"; });
    await workEntered;
    lockDocs["fenced"] = { owner: "other-owner", claimedAtMs: Date.now() };
    releaseWork();
    await expect(first).resolves.toEqual({ ran: true, result: "done" });
    expect(lockDocs["fenced"]?.owner).toBe("other-owner");
  });

  it("skips while a live lease is held", async () => {
    lockDocs["live"] = { claimedAtMs: Date.now() - 1_000 };
    const work = vi.fn();
    await expect(withSchedulerLock("live", TTL, work)).resolves.toEqual({ ran: false });
    expect(work).not.toHaveBeenCalled();
  });

  it("takes over an expired lease", async () => {
    lockDocs["stale"] = { claimedAtMs: Date.now() - (TTL + 1_000) };
    const work = vi.fn(async () => 7);
    await expect(withSchedulerLock("stale", TTL, work)).resolves.toEqual({
      ran: true,
      result: 7,
    });
    // Takeover succeeded (result 7) and the new lease was released in finally.
    expect(lockDocs["stale"]).toBeUndefined();
  });

  it("fails OPEN when the lease cannot be read", async () => {
    control.failReads = true;
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("unreadable", TTL, work)).resolves.toEqual({
      ran: true,
      result: "ran",
    });
  });

  it("fails OPEN when the lease cannot be written", async () => {
    control.failWrites = true;
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("unwritable", TTL, work)).resolves.toEqual({
      ran: true,
      result: "ran",
    });
  });

  it.each(["unavailable", "aborted", "deadline-exceeded"])(
    "fails OPEN without degraded/snapshot for transient %s",
    async code => {
      control.failReads = true;
      control.failError = codedError(code, `${code}: retry later`);
      const work = vi.fn(async () => "ran");
      await expect(withSchedulerLock("transient-lock", TTL, work)).resolves.toEqual({
        ran: true,
        result: "ran",
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(snapshotCalls).toHaveLength(0);
      expect(console.warn).toHaveBeenCalled();
    }
  );

  it("fails open with degraded:true and a stable-id snapshot for permission-denied reads", async () => {
    control.failReads = true;
    control.failError = codedError("permission-denied", "Missing or insufficient permissions");
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("perm-read", TTL, work)).resolves.toEqual({
      ran: true,
      result: "ran",
      degraded: true,
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0]?.opts?.snapshotId).toBe(
      "scheduler-lock-permanent-perm-read-permission-denied"
    );
    expect(snapshotCalls[0]?.snapshot).toMatchObject({
      source: "system",
      severity: "high",
      context: { schedulerLock: "perm-read", lockErrorCode: "permission-denied", degraded: true },
    });
    expect(console.error).toHaveBeenCalled();
    // Stable id: the next tick overwrites/dedupes the same snapshot row.
    await withSchedulerLock("perm-read", TTL, work);
    expect(snapshotCalls).toHaveLength(2);
    expect(snapshotCalls[1]?.opts?.snapshotId).toBe(snapshotCalls[0]?.opts?.snapshotId);
  });

  it("fails open with degraded:true and a snapshot for numeric invalid-argument writes (code 3)", async () => {
    control.failWrites = true;
    control.failError = codedError(3, "INVALID_ARGUMENT: bad path");
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("perm-write", TTL, work)).resolves.toEqual({
      ran: true,
      result: "ran",
      degraded: true,
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0]?.opts?.snapshotId).toBe(
      "scheduler-lock-permanent-perm-write-invalid-argument"
    );
  });

  it("still runs and reports degraded when the work itself throws after a permanent lock fault", async () => {
    control.failReads = true;
    control.failError = codedError(7, "PERMISSION_DENIED");
    const boom = new Error("work boom");
    await expect(
      withSchedulerLock("perm-throws", TTL, async () => {
        throw boom;
      })
    ).rejects.toBe(boom);
    expect(snapshotCalls).toHaveLength(1);
  });

  it("claims and releases through transactions", async () => {
    await withSchedulerLock("tx", TTL, async () => undefined);
    // One transaction to claim, one owner-fenced transaction to release.
    expect(stats.transactions).toBe(2);
    expect(lockDocs["tx"]).toBeUndefined();
  });
});
