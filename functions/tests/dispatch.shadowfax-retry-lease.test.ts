import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Shadowfax cancel/ready duplicate-POST protection (two layers):
 *   1. `pollActiveShadowfaxDeliveries` runs ready + cancel retries INSIDE the
 *      `poll-active-shadowfax` scheduler lease, not after lease release.
 *   2. Per-order transactional leases (`shadowfaxReadyRetryLeaseUntilMs` /
 *      `shadowfaxCancelRetryLeaseUntilMs`) serialize overlapping inline/retry
 *      workers before the provider POST and bail without POSTing when fresh
 *      state says already-signalled / already-confirmed or lease is held.
 *
 * Also pins Borzo `providerCanCancel` reporting after Borzo remote cancel:
 * confirmed remote cancels -> `providerCanCancel: true`, manual-required
 * releases -> `providerCanCancel: false`.
 */

const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state: { queryHook: (() => void) | null } = { queryHook: null };

  const write = (path: string, data: any, merge?: boolean) => {
    savedDocs[path] = merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
  };

  const makeRef = (path: string, id: string): any => ({
    id,
    path,
    get: async () => ({
      id,
      exists: savedDocs[path] !== undefined,
      data: () => (savedDocs[path] !== undefined ? { ...savedDocs[path] } : undefined),
      ref: makeRef(path, id),
    }),
    set: async (data: any, opts?: any) => write(path, data, opts?.merge),
    update: async (data: any) => write(path, data, true),
  });

  const matchesFilters = (doc: any, filters: Array<[string, string, any]>) => {
    for (const [field, op, value] of filters) {
      const actual = field.split(".").reduce((acc: any, k: string) => acc?.[k], doc);
      if (op === "==" && actual !== value) return false;
      if (op === "in" && !(Array.isArray(value) && value.includes(actual))) return false;
    }
    return true;
  };

  const makeQuery = (
    col: string,
    filters: Array<[string, string, any]>,
    limit?: number,
    after?: string
  ): any => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(col, [...filters, [field, op, value]], limit, after),
    limit: (n: number) => makeQuery(col, filters, n, after),
    startAfter: (cursor: any) =>
      makeQuery(col, filters, limit, typeof cursor === "string" ? cursor : cursor?.id),
    get: async () => {
      const ids = Object.keys(savedDocs)
        .filter((k) => k.startsWith(`${col}/`))
        .filter((k) => matchesFilters(savedDocs[k], filters))
        .map((k) => k.slice(col.length + 1))
        .sort();
      const start = after ? ids.findIndex((id) => id === after) + 1 : 0;
      const sliced = ids.slice(start, limit ? start + limit : undefined);
      // Firestore snapshots are immutable views from query time.
      const snapshots = sliced.map((id) => {
        const path = `${col}/${id}`;
        const captured = { ...(savedDocs[path] || {}) };
        return {
          id,
          exists: true,
          data: () => captured,
          ref: makeRef(path, id),
        };
      });
      if (state.queryHook) {
        const hook = state.queryHook;
        state.queryHook = null;
        hook();
      }
      return { empty: snapshots.length === 0, docs: snapshots };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) =>
        makeQuery(col, [[field, op, value]]),
    }),
    runTransaction: vi.fn(),
  };

  // Serialize transactions so concurrent workers' claim transactions cannot
  // interleave between their read and their write (mirrors Firestore serializability).
  let chain: Promise<unknown> = Promise.resolve();
  mockDb.runTransaction.mockImplementation((fn: any) => {
    const run = chain.then(async () => {
      const pending: Array<Promise<unknown>> = [];
      const result = await fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          pending.push(Promise.resolve(ref.set(data, opts)));
        },
      });
      await Promise.all(pending);
      return result;
    });
    chain = run.catch(() => undefined);
    return run;
  });

  return { mockDb, savedDocs, state };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "snapshot-id"),
}));

import { signalShadowfaxDispatchReady, retryPendingShadowfaxReadySignals, retryPendingShadowfaxCancels, SHADOWFAX_RETRY_LEASE_MS } from "../src/modules/dispatch/shadowfax.reconcile";
import { providerCanCancelRemotely, buildPendingCancelWrite } from "../src/modules/dispatch/dispatch.cancelPending";
import { dispatchCancel } from "../src/modules/dispatch/dispatch.router";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: ((url: string, init: any) => Response | Promise<Response>) | null = null;
let savedCfg: any;

const readyCalls = () => fetchCalls.filter((c) => c.url.includes("/dispatch-ready/"));
const cancelCalls = () => fetchCalls.filter((c) => c.url.includes("/cancel/"));
const borzoCancelCalls = () => fetchCalls.filter((c) => c.url.includes("/cancel-order"));
const docOf = (id: string): any => savedDocs[`orders/${id}`];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init });
    if (fetchHandler) return fetchHandler(String(url), init);
    return okJson({ message: "done successfully" });
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  fetchCalls = [];
  fetchHandler = null;
  state.queryHook = null;
  savedCfg = {
    shadowfax: { ...config.shadowfax },
    borzo: { ...config.borzo },
    mock: { ...config.mock },
  };
  config.shadowfax.apiKey = "sfx_test_token";
  config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
  config.shadowfax.clientCode = "merchant001";
  config.borzo.enabled = true;
  config.borzo.apiKey = "test_borzo_token";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.mock.shadowfaxDispatch = false;
  config.mock.borzoDispatch = false;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  config.shadowfax = { ...savedCfg.shadowfax };
  config.borzo = { ...savedCfg.borzo };
  config.mock = { ...savedCfg.mock };
});

function seedShadowfaxLive(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "b1",
    deliveryStatus: "dispatched",
    dispatchStatus: "dispatched",
    dispatchProvider: "shadowfax",
    dispatchOrderId: "21030620",
    shadowfaxOrderId: "21030620",
    dispatchClientOrderId: "cr_0123456789abcdef_3",
    ...extra,
  };
}

function seedPendingCancel(id: string, extra: Record<string, any> = {}) {
  seedShadowfaxLive(id, {
    deliveryStatus: "cancelled",
    status: { code: "CANCELLED", kind: "cancelled", terminal: true },
    ...extra,
    dispatchPendingCancel: {
      provider: "shadowfax",
      providerOrderId: "21030620",
      reason: "order_cancelled",
      state: "pending",
      providerCanCancel: true,
      requestedAt: "MOCK_TIMESTAMP",
      requestedBy: "System",
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      confirmedAt: null,
      confirmedBy: null,
      confirmedByName: null,
      confirmedNote: null,
      staffActionRequired: null,
    },
  });
}

describe("pollActiveShadowfaxDeliveries scheduler lease wiring", () => {
  it("runs ready and cancel retries INSIDE the withSchedulerLock callback, not after lease release", () => {
    const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");
    const anchor = "export const pollActiveShadowfaxDeliveries = onSchedule(";
    const start = src.indexOf(anchor);
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("export const ", start + anchor.length);
    const block = src.slice(start, end);

    const cbStart = block.indexOf("const runShadowfaxTick = async () => {");
    const lockIdx = block.indexOf("withSchedulerLock(");
    const ranIdx = block.indexOf("if (!ran)");
    expect(cbStart).toBeGreaterThan(-1);
    expect(lockIdx).toBeGreaterThan(cbStart);
    expect(block.slice(lockIdx, ranIdx)).toContain("runShadowfaxTick");

    const cbBody = block.slice(cbStart, lockIdx);
    for (const call of [
      "pollActiveShadowfaxOrdersWorker()",
      "retryPendingShadowfaxReadySignals()",
      "retryPendingShadowfaxCancels()",
    ]) {
      expect(cbBody).toContain(call);
    }
  });
});

describe("signalShadowfaxDispatchReady per-order lease", () => {
  it("serializes a concurrent inline/retry signal so only ONE provider PUT is sent and clears the lease", async () => {
    seedShadowfaxLive("ord_ready_race");
    const gate = deferred<Response>();
    const enteredFetch = deferred<void>();
    fetchHandler = async () => {
      enteredFetch.resolve();
      return gate.promise;
    };

    const first = signalShadowfaxDispatchReady("ord_ready_race", docOf("ord_ready_race"));
    await enteredFetch.promise;

    // Lease must be visible while the provider call is still in flight.
    const leaseWhileInFlight = docOf("ord_ready_race").shadowfaxReadyRetryLeaseUntilMs;
    expect(typeof leaseWhileInFlight).toBe("number");
    expect(leaseWhileInFlight).toBeGreaterThan(Date.now());

    // Concurrent caller (e.g. overlapping retry tick or second bump signal) bails WITHOUT POSTing.
    const second = await signalShadowfaxDispatchReady("ord_ready_race", docOf("ord_ready_race"));
    expect(second).toEqual({ sent: false, reason: "retry_lease_held" });
    expect(readyCalls()).toHaveLength(1);

    gate.resolve(okJson({ message: "done successfully" }));
    const firstRes = await first;
    expect(firstRes).toEqual({ sent: true });
    expect(readyCalls()).toHaveLength(1);
    expect(docOf("ord_ready_race").shadowfaxDispatchReady.pending).toBe(false);
    expect(docOf("ord_ready_race").shadowfaxReadyRetryLeaseUntilMs).toBeNull();
  });

  it("bails without POSTing when an unexpired lease exists, but honours an expired lease", async () => {
    const pendingMarker = {
      pending: true,
      clientOrderId: "cr_0123456789abcdef_3",
      timestamp: "2026-12-29T05:10:00.000Z",
      attempts: 1,
      lastError: "HTTP 500",
    };
    seedShadowfaxLive("ord_ready_lease", {
      shadowfaxDispatchReady: { ...pendingMarker },
      shadowfaxReadyRetryLeaseUntilMs: Date.now() + 60_000,
    });
    fetchHandler = () => okJson({ message: "done successfully" });

    const skipped = await retryPendingShadowfaxReadySignals();
    expect(skipped.retriedCount).toBe(0);
    expect(readyCalls()).toHaveLength(0);
    expect(docOf("ord_ready_lease").shadowfaxDispatchReady.pending).toBe(true);

    // Expire the lease: the next retry claims it, POSTs once, and clears the lease.
    docOf("ord_ready_lease").shadowfaxReadyRetryLeaseUntilMs = Date.now() - 1_000;
    const retried = await retryPendingShadowfaxReadySignals();
    expect(retried.retriedCount).toBe(1);
    expect(readyCalls()).toHaveLength(1);
    expect(docOf("ord_ready_lease").shadowfaxDispatchReady.pending).toBe(false);
    expect(docOf("ord_ready_lease").shadowfaxReadyRetryLeaseUntilMs).toBeNull();
  });

  it("never POSTs when the FRESH doc says ready was already signalled (stale snapshot says pending)", async () => {
    const pendingMarker = {
      pending: true,
      clientOrderId: "cr_0123456789abcdef_3",
      timestamp: "2026-12-29T05:10:00.000Z",
      attempts: 1,
    };
    seedShadowfaxLive("ord_ready_stale", {
      shadowfaxDispatchReady: { ...pendingMarker },
    });
    state.queryHook = () => {
      // Another worker's PUT lands and marks the marker sent AFTER the scan read.
      docOf("ord_ready_stale").shadowfaxDispatchReady = {
        pending: false,
        clientOrderId: "cr_0123456789abcdef_3",
        timestamp: pendingMarker.timestamp,
        sentAtBookingId: "21030620",
        attempts: 2,
      };
    };

    const res = await retryPendingShadowfaxReadySignals();
    expect(readyCalls()).toHaveLength(0);
    expect(res.failedCount).toBe(0);
    expect(res.retriedCount).toBe(0);
  });

  it("releases the lease on provider failure too so a later retry is not wedged", async () => {
    seedShadowfaxLive("ord_ready_fail_lease", {
      shadowfaxDispatchReady: {
        pending: true,
        clientOrderId: "cr_0123456789abcdef_3",
        timestamp: "2026-12-29T05:10:00.000Z",
        attempts: 0,
      },
    });
    fetchHandler = () => okJson({ detail: "upstream error" }, 503);

    const failed = await signalShadowfaxDispatchReady("ord_ready_fail_lease", docOf("ord_ready_fail_lease"));
    expect(failed).toMatchObject({ sent: false, reason: "provider_error", retryable: true });
    expect(docOf("ord_ready_fail_lease").shadowfaxReadyRetryLeaseUntilMs).toBeNull();
    expect(docOf("ord_ready_fail_lease").shadowfaxDispatchReady.pending).toBe(true);
    expect(SHADOWFAX_RETRY_LEASE_MS).toBe(4 * 60 * 1000);
  });
});

describe("retryPendingShadowfaxCancels per-order lease", () => {
  it("serializes concurrent cancel retry workers so only ONE cancel POST reaches Shadowfax", async () => {
    seedPendingCancel("ord_cancel_race");
    const gate = deferred<Response>();
    const enteredFetch = deferred<void>();
    fetchHandler = async () => {
      enteredFetch.resolve();
      return gate.promise;
    };

    const worker1 = retryPendingShadowfaxCancels();
    await enteredFetch.promise;
    expect(docOf("ord_cancel_race").shadowfaxCancelRetryLeaseUntilMs).toBeGreaterThan(Date.now());

    const worker2 = retryPendingShadowfaxCancels();
    const res2 = await worker2;
    expect(res2.retriedCount).toBe(0);
    expect(cancelCalls()).toHaveLength(1);

    gate.resolve(okJson({ message: "done successfully" }));
    const res1 = await worker1;
    expect(res1.retriedCount).toBe(1);
    expect(cancelCalls()).toHaveLength(1);
    expect(docOf("ord_cancel_race").dispatchPendingCancel.state).toBe("confirmed");
    expect(docOf("ord_cancel_race").shadowfaxCancelRetryLeaseUntilMs).toBeNull();
  });

  it("skips an unexpired cancel lease and clears the lease after a failed attempt", async () => {
    seedPendingCancel("ord_cancel_lease", {
      shadowfaxCancelRetryLeaseUntilMs: Date.now() + 60_000,
    });
    fetchHandler = () => okJson({ detail: "upstream error" }, 500);

    const skipped = await retryPendingShadowfaxCancels();
    expect(skipped.retriedCount).toBe(0);
    expect(cancelCalls()).toHaveLength(0);

    docOf("ord_cancel_lease").shadowfaxCancelRetryLeaseUntilMs = Date.now() - 1_000;
    const attempted = await retryPendingShadowfaxCancels();
    expect(attempted.retriedCount).toBe(0);
    expect(cancelCalls()).toHaveLength(1);
    expect(docOf("ord_cancel_lease").shadowfaxCancelRetryLeaseUntilMs).toBeNull();
    expect(docOf("ord_cancel_lease").dispatchPendingCancel.state).toBe("pending");
  });

  it("never POSTs when the FRESH doc already confirmed the cancel (stale scan said pending)", async () => {
    seedPendingCancel("ord_cancel_stale");
    state.queryHook = () => {
      docOf("ord_cancel_stale").dispatchPendingCancel = {
        ...docOf("ord_cancel_stale").dispatchPendingCancel,
        state: "confirmed",
        confirmedBy: "staff_confirmation",
      };
    };

    await retryPendingShadowfaxCancels();
    expect(cancelCalls()).toHaveLength(0);
    expect(docOf("ord_cancel_stale").dispatchPendingCancel.state).toBe("confirmed");
    expect(docOf("ord_cancel_stale").shadowfaxCancelRetryLeaseUntilMs).toBeUndefined();
  });
});

describe("Borzo providerCanCancel reporting", () => {
  it("keeps providerCanCancelRemotely scoped to the generic Shadowfax retry lane and false on manual Borzo writes", () => {
    expect(providerCanCancelRemotely("shadowfax")).toBe(true);
    expect(providerCanCancelRemotely("borzo")).toBe(false);
    expect(providerCanCancelRemotely("porter")).toBe(false);
    expect(
      buildPendingCancelWrite({
        provider: "borzo",
        providerOrderId: "BRZ-1",
        reason: "staff_cancelled",
        requestedBy: "Ops",
      })
    ).toMatchObject({ state: "manual_required", providerCanCancel: false });
  });

  it("reports providerCanCancel: true + confirmed state after a confirmed remote Borzo cancel", async () => {
    savedDocs["orders/ord_bz_remote"] = {
      branchId: "branch_ahmedabad_1",
      deliveryStatus: "dispatched",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "55001122",
      borzoOrderId: "55001122",
    };
    fetchHandler = () =>
      okJson({
        is_successful: true,
        order: { order_id: 55001122, status: "canceled" },
      });

    const res = await dispatchCancel({ orderId: "ord_bz_remote", staffName: "Ops" });
    expect(res.providerCancel).toBe("confirmed");
    expect(borzoCancelCalls()).toHaveLength(1);
    expect(docOf("ord_bz_remote").dispatchProviderCancel).toBe("confirmed");
    expect(docOf("ord_bz_remote").dispatchPendingCancel).toMatchObject({
      provider: "borzo",
      state: "confirmed",
      providerCanCancel: true,
      confirmedBy: "provider_cancel",
    });
  });

  it("reports providerCanCancel: false + manual_required when Borzo remote cancel is not applicable", async () => {
    savedDocs["orders/ord_bz_manual"] = {
      branchId: "branch_ahmedabad_1",
      deliveryStatus: "dispatched",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-MANUAL-99",
      borzoOrderId: "BRZ-MANUAL-99",
    };

    const res = await dispatchCancel({ orderId: "ord_bz_manual", staffName: "Ops" });
    expect(res.providerCancel).toBe("manual-required");
    expect(borzoCancelCalls()).toHaveLength(0);
    expect(docOf("ord_bz_manual").dispatchProviderCancel).toBe("manual-required");
    expect(docOf("ord_bz_manual").dispatchPendingCancel).toMatchObject({
      provider: "borzo",
      state: "manual_required",
      providerCanCancel: false,
    });
    expect(docOf("ord_bz_manual").dispatchPendingCancel.staffActionRequired).toMatch(/Borzo dashboard/i);
  });
});
