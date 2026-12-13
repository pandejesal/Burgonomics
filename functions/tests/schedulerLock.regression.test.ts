import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression tests for two schedulerLock defects:
// 1. CAS/TTL: a far-future (or non-finite) claimedAtMs suppressed ticks
//    unboundedly — the strict path lacked even the finite guard the normal
//    path had — instead of being bounded by ttlMs.
// 2. Fail-open classification: resource-exhausted / cancelled are transient
//    (quota / contention siblings) but fell through to unknown/permanent,
//    firing degraded high-severity snapshots on every tick.
const { mockDb, lockDocs, control, snapshotCalls } = vi.hoisted(() => {
  const lockDocs: Record<string, any> = {};
  const control: { failReads: boolean; failWrites: boolean; failError: any } = {
    failReads: false,
    failWrites: false,
    failError: null,
  };
  const snapshotCalls: Array<{ snapshot: any; opts: any }> = [];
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
  let chain: Promise<unknown> = Promise.resolve();
  const mockDb: any = {
    collection: (col: string) => ({ doc: (docId: string) => refFor(docId) }),
    runTransaction: (fn: any) => {
      const run = chain.then(async () => {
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
      run.catch(() => undefined);
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return { mockDb, lockDocs, control, snapshotCalls };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts: any) => {
    snapshotCalls.push({ snapshot, opts });
    return opts?.snapshotId ?? "test-snapshot";
  }),
}));

import { withSchedulerLock, classifySchedulerLockError } from "../src/core/schedulerLock";

const TTL = 60_000;
const codedError = (code: unknown, message: string) =>
  Object.assign(new Error(message), { code });

describe("withSchedulerLock regressions", () => {
  beforeEach(() => {
    for (const key of Object.keys(lockDocs)) delete lockDocs[key];
    control.failReads = false;
    control.failWrites = false;
    control.failError = null;
    snapshotCalls.length = 0;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("takes over a far-future lease instead of suppressing ticks unboundedly (normal mode)", async () => {
    lockDocs["future"] = { owner: "skewed", claimedAtMs: Date.now() + 10 * TTL };
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("future", TTL, work)).resolves.toEqual({
      ran: true,
      result: "ran",
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(lockDocs["future"]).toBeUndefined();
  });

  it("takes over a far-future lease in strict-operation mode", async () => {
    lockDocs["future-strict"] = { owner: "skewed", claimedAtMs: Date.now() + 10 * TTL };
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("future-strict", TTL, work, "strict-operation")).resolves.toEqual({
      ran: true,
      result: "ran",
    });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("takes over a non-finite claimedAtMs in strict-operation mode (parity with normal mode)", async () => {
    lockDocs["inf-strict"] = { owner: "corrupt", claimedAtMs: Number.POSITIVE_INFINITY };
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("inf-strict", TTL, work, "strict-operation")).resolves.toEqual({
      ran: true,
      result: "ran",
    });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("still honours a near-future lease within clock-skew tolerance", async () => {
    lockDocs["skew-live"] = { owner: "other", claimedAtMs: Date.now() + 1_000 };
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("skew-live", TTL, work)).resolves.toEqual({ ran: false });
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    [8, "RESOURCE_EXHAUSTED: quota"],
    ["resource-exhausted", "quota exhausted"],
    ["RESOURCE_EXHAUSTED", "quota exhausted"],
    [1, "CANCELLED: operation cancelled"],
    ["cancelled", "operation cancelled"],
  ])("classifies %s as transient and fails open without degraded/snapshot", async (code, message) => {
    control.failReads = true;
    control.failError = codedError(code, message);
    const work = vi.fn(async () => "ran");
    await expect(withSchedulerLock("transient-reg", TTL, work)).resolves.toEqual({
      ran: true,
      result: "ran",
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(snapshotCalls).toHaveLength(0);
  });

  it("classifySchedulerLockError maps numeric 8/1 to transient codes", () => {
    expect(classifySchedulerLockError(codedError(8, "x"))).toEqual({
      kind: "transient",
      code: "resource-exhausted",
    });
    expect(classifySchedulerLockError(codedError(1, "x"))).toEqual({
      kind: "transient",
      code: "cancelled",
    });
  });
});
