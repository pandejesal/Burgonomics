import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";

/**
 * #28 cancel retry-worker hardening:
 *  - attempt budget consumed at claim time; write errors distinguished from a
 *    lost lease and reported honestly;
 *  - typed branch_secrets loader failure is retryable (with snapshot), never a
 *    terminal blocked_configuration;
 *  - config/auth/4xx vendor answers block terminally with parsed vendor code;
 *    5xx/429/timeouts stay retryable; non-OK bodies remain in audit state;
 *  - persistent cursor paging + tick deadline budget;
 *  - marker-bearing stale processing rows recover instead of deadlocking;
 *  - POS-originated cancels retire pending outbound intents;
 *  - real cancellation reason classes are threaded and persisted;
 *  - cancel alerts get honest snapshots/logs + durable retry markers;
 *  - zero-mock runtime guard on the cancel path.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = {
    enabled: true,
    fcmMode: "ok" as "ok" | "false" | "throw",
    snapshotFailOnce: false,
    getFailures: new Map<string, any>(),
    failTxCall: null as number | null,
    txCallCount: 0,
    beforeTxHook: null as null | (() => void),
    fcmCalls: [] as any[],
    snapshots: [] as any[],
    warns: [] as any[],
    errors: [] as any[],
  };

  const isIncrement = (v: any) =>
    v && typeof v === "object" && typeof v.__increment === "number";
  const applyPatch = (path: string, data: Record<string, any>, merge: boolean) => {
    const prev = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    const next: Record<string, any> = merge ? prev : {};
    for (const [key, value] of Object.entries(data || {})) {
      next[key] = isIncrement(value)
        ? Number(prev[key] || 0) + (value as any).__increment
        : value;
    }
    savedDocs[path] = next;
  };

  const makeRef = (path: string, id: string): any => ({
    id,
    __path: path,
    get: vi.fn(async () => {
      if (state.getFailures.has(path)) throw state.getFailures.get(path);
      return {
        id,
        exists: savedDocs[path] !== undefined,
        data: () => savedDocs[path],
        ref: makeRef(path, id),
      };
    }),
    set: vi.fn(async (data: any, opts?: any) => {
      applyPatch(path, data, opts?.merge === true);
    }),
    update: vi.fn(async (data: any) => {
      if (savedDocs[path] === undefined) throw new Error(`No document to update: ${path}`);
      applyPatch(path, data, true);
    }),
    delete: vi.fn(async () => {
      delete savedDocs[path];
    }),
  });

  const buildQuery = (
    col: string,
    filters: Array<{ field: string; op: string; value: any }>,
    orderField: string | null = null,
    cursorId: string | null = null,
    limitN = Number.POSITIVE_INFINITY
  ): any => {
    const query: any = {
      where: (field: string, op: string, value: any) =>
        buildQuery(col, [...filters, { field, op, value }], orderField, cursorId, limitN),
      orderBy: (field: string, _dir?: string) =>
        buildQuery(col, filters, field, cursorId, limitN),
      startAfter: (doc: any) =>
        buildQuery(
          col,
          filters,
          orderField,
          typeof doc === "string" ? doc : doc?.id ?? null,
          limitN
        ),
      limit: (n: number) => buildQuery(col, filters, orderField, cursorId, n),
      get: async () => {
        let keys = Object.keys(savedDocs)
          .filter((k) => k.startsWith(`${col}/`))
          .filter((k) => !k.slice(col.length + 1).includes("/"))
          .filter((k) =>
            filters.every(({ field, op, value }) => {
              const actual = field === "__name__" ? k.slice(col.length + 1) : savedDocs[k]?.[field];
              if (op === "==") return actual === value;
              if (op === "<=") return Number(actual) <= Number(value);
              if (op === "<") return Number(actual) < Number(value);
              if (op === ">=") return Number(actual) >= Number(value);
              if (op === ">") return Number(actual) > Number(value);
              return false;
            })
          );
        if (orderField === "__name__") keys.sort();
        if (cursorId !== null) {
          const idx = keys.findIndex((k) => k.slice(col.length + 1) === cursorId);
          keys =
            idx >= 0
              ? keys.slice(idx + 1)
              : keys.filter((k) => k.slice(col.length + 1) > (cursorId as string));
        }
        const docs = keys.slice(0, limitN).map((k) => {
          const id = k.slice(col.length + 1);
          return {
            id,
            exists: true,
            data: () => ({ ...savedDocs[k] }),
            ref: makeRef(k, id),
          };
        });
        return { empty: docs.length === 0, docs };
      },
    };
    return query;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      ...buildQuery(col, []),
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) =>
        buildQuery(col, [{ field, op, value }]),
    }),
    runTransaction: async (fn: any) => {
      state.txCallCount++;
      if (state.failTxCall !== null && state.txCallCount === state.failTxCall) {
        throw new Error("simulated transaction write failure");
      }
      if (state.beforeTxHook) {
        const hook = state.beforeTxHook;
        state.beforeTxHook = null;
        hook();
      }
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      });
    },
  };

  return { savedDocs, state, mockDb };
});

const { savedDocs, state, mockDb } = h;

vi.mock("firebase-functions/logger", () => ({
  warn: vi.fn((...args: any[]) => {
    state.warns.push(args);
  }),
  error: vi.fn((...args: any[]) => {
    state.errors.push(args);
  }),
  info: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ms };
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

vi.mock("../src/modules/petpooja/client", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, isPetpoojaEnabled: () => state.enabled };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async (p: any) => {
    state.fcmCalls.push(p);
    if (state.fcmMode === "throw") throw new Error("FCM dispatch unavailable");
    return state.fcmMode !== "false";
  }),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      if (state.snapshotFailOnce) {
        state.snapshotFailOnce = false;
        throw new Error("snapshot store unavailable");
      }
      state.snapshots.push(snapshot);
      return "snap_test";
    }),
  };
});

import { config } from "../src/config/env";
import {
  requestPetpoojaOrderCancel,
  retryPendingPetpoojaOrderCancelsWorker,
  alertCancelUndelivered,
  planPetpoojaOrderCancel,
  readPosCancelAck,
  recordPosCancelSuccessIfOwned,
  posOriginatedCancelRetirementPatch,
  POS_ORIGINATED_CANCEL_STATUS,
  PETPOOJA_CANCEL_CLAIM_TTL_MS,
} from "../src/modules/petpooja/orderCancel";
import {
  loadBranchSecrets,
  loadBranchSecretsOutcome,
} from "../src/modules/branches/branchSecrets";
import { PETPOOJA_MAX_RETRY_ATTEMPTS } from "../src/modules/petpooja/retryBackoff";

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; body: any; redirect?: string }> = [];
let fetchHandler: ((url: string, init: any, body: any) => Response | Promise<Response>) | null =
  null;

const json = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const ackFor = (body: any, extra: Record<string, any> = {}) =>
  json({
    success: "1",
    message: "Order status updated successfully.",
    restID: body?.restID || "",
    clientOrderID: body?.clientorderID || "",
    orderID: body?.orderID || "",
    status: "-1",
    ...extra,
  });

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    fetchCalls.push({ url: String(url), body, redirect: init?.redirect });
    if (fetchHandler) return fetchHandler(String(url), init, body);
    return ackFor(body);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  fetchCalls = [];
  fetchHandler = null;
  state.enabled = true;
  state.fcmMode = "ok";
  state.snapshotFailOnce = false;
  state.getFailures.clear();
  state.failTxCall = null;
  state.txCallCount = 0;
  state.beforeTxHook = null;
  state.fcmCalls.length = 0;
  state.snapshots.length = 0;
  state.warns.length = 0;
  state.errors.length = 0;
  savedDocs["branch_secrets/b1"] = { petpoojaStoreId: "31z58ciw0h" };
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "b1",
    customerId: "cust_1",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    ...extra,
  };
}
const orderOf = (id: string) => savedDocs[`orders/${id}`];
const warnText = () => JSON.stringify(state.warns);

describe("branchSecrets loader outcome vs legacy loader", () => {
  it("distinguishes definitive missing/legacy from a transient read failure", async () => {
    savedDocs["branches/b_legacy"] = { petpoojaStoreId: "pp_legacy" };
    expect((await loadBranchSecrets("b_legacy")).source).toBe("branches_legacy");
    expect((await loadBranchSecrets("b_missing")).source).toBe("none");

    const ok = await loadBranchSecretsOutcome("b1");
    expect(ok).toMatchObject({ ok: true, source: "branch_secrets" });
    expect((await loadBranchSecretsOutcome("b_missing"))).toMatchObject({
      ok: true,
      source: "none",
    });

    state.getFailures.set(
      "branch_secrets/b_fail",
      Object.assign(new Error("backend unavailable"), { code: "UNAVAILABLE" })
    );
    savedDocs["branches/b_fail"] = { petpoojaStoreId: "pp_legacy" };
    // Legacy loader keeps its historical compatibility fallback.
    expect((await loadBranchSecrets("b_fail")).source).toBe("branches_legacy");
    // Review #2 fix: a USABLE legacy fallback hit is a completed lookup —
    // the canonical failure must not be retained to discard the binding.
    const failed = await loadBranchSecretsOutcome("b_fail");
    expect(failed).toMatchObject({
      ok: true,
      source: "branches_legacy",
      secrets: { petpoojaStoreId: "pp_legacy" },
    });
  });

  it("transient branch_secrets failure during cancel retries with snapshot, not blocked_configuration", async () => {
    seedOrder("ord_loader_fail", { petpoojaOrderId: "POS-LOADER" });
    state.getFailures.set(
      "branch_secrets/b1",
      Object.assign(new Error("backend unavailable"), { code: "UNAVAILABLE" })
    );

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_loader_fail" });

    expect(outcome).toBe("pending_retry");
    expect(fetchCalls).toHaveLength(0);
    const order = orderOf("ord_loader_fail");
    expect(order.petpoojaCancelStatus).toBe("pending_retry");
    expect(order.petpoojaCancelAttemptCount).toBe(1);
    expect(order.petpoojaCancelNextRetryAtMs).toBeGreaterThan(Date.now());
    expect(order.kotCancelFailed).toBeUndefined();
    expect(String(order.lastPetpoojaCancelError)).toMatch(/branch_secrets/);
    expect(String(order.lastPetpoojaCancelError)).toMatch(/UNAVAILABLE/);
    expect(
      state.snapshots.some(
        (s) =>
          /branch_secrets read failed/i.test(String(s.message)) &&
          s.context?.reason === "branch_secrets_read_failed"
      )
    ).toBe(true);
    expect(state.fcmCalls).toHaveLength(0);
  });
});

describe("attempt budget and result-write failures", () => {
  it("success-write failure reports honestly, consumes the attempt, and does not dead-letter as lease-lost", async () => {
    seedOrder("ord_success_write_fail", { petpoojaOrderId: "POS-SWF" });
    state.failTxCall = 2; // tx 1 = claim, tx 2 = success result write

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_success_write_fail" });

    expect(outcome).toBe("pending_retry");
    expect(fetchCalls).toHaveLength(1);
    expect(state.snapshots).toHaveLength(0);
    const order = orderOf("ord_success_write_fail");
    expect(order.petpoojaCancelStatus).toBe("processing");
    expect(order.petpoojaCancelAttemptCount).toBe(1);
    expect(order.petpoojaCancelClaimedAt).toBeTypeOf("number");
    expect(warnText()).toMatch(/could not be persisted \(write error\)/);
    expect(warnText()).not.toMatch(/lease moved on/);
  });

  it("failure-write failure consumes the attempt at claim and reports a write error, not a lost lease", async () => {
    seedOrder("ord_failure_write_fail", { petpoojaOrderId: "POS-FWF" });
    fetchHandler = () => json({ errorCode: "GN_500", message: "upstream down" }, 503);
    state.failTxCall = 2; // tx 1 = claim, tx 2 = failure result write

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_failure_write_fail" });

    expect(outcome).toBe("pending_retry");
    expect(fetchCalls).toHaveLength(1);
    const order = orderOf("ord_failure_write_fail");
    expect(order.petpoojaCancelStatus).toBe("processing");
    expect(order.petpoojaCancelAttemptCount).toBe(1);
    expect(warnText()).toMatch(/failure state .* could not be persisted \(write error\)/);
    expect(warnText()).not.toMatch(/lease moved on/);
  });

  it("recordPosCancelSuccessIfOwned exposes write_error separately from skipped lease loss", async () => {
    const claimedAt = Date.now() - 1000;
    seedOrder("ord_direct_write_error", {
      petpoojaOrderId: "POS-DWE",
      petpoojaCancelStatus: "processing",
      petpoojaCancelClaimedAt: claimedAt,
    });
    state.failTxCall = 1;

    const ack = {
      ok: true,
      message: "ok",
      posOrderId: "POS-DWE",
      clientOrderId: "ord_direct_write_error",
      restId: "31z58ciw0h",
    };
    expect(await recordPosCancelSuccessIfOwned("ord_direct_write_error", ack, claimedAt)).toBe(
      "write_error"
    );

    // Lost lease (claimedAt mismatch) keeps its historical "skipped" result.
    state.failTxCall = null;
    expect(
      await recordPosCancelSuccessIfOwned("ord_direct_write_error", ack, claimedAt + 5000)
    ).toBe("skipped");
  });
});

describe("vendor/config/4xx classification and audit preservation", () => {
  it("400 with vendor errorCode/body blocks terminally and preserves the parsed error", async () => {
    seedOrder("ord_400", { petpoojaOrderId: "POS-400" });
    fetchHandler = () =>
      json({ success: "0", errorCode: "GN_105", message: "Invalid order state" }, 400);

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_400" });

    expect(outcome).toBe("blocked_configuration");
    expect(fetchCalls).toHaveLength(1);
    const order = orderOf("ord_400");
    expect(order.petpoojaCancelStatus).toBe("blocked_configuration");
    expect(String(order.lastPetpoojaCancelError)).toMatch(/HTTP 400/);
    expect(String(order.lastPetpoojaCancelError)).toMatch(/GN_105/);
    expect(String(order.lastPetpoojaCancelError)).toMatch(/Invalid order state/);
    expect(order.lastPetpoojaCancelErrorCode).toBe("GN_105");
    expect(order.lastPetpoojaCancelHttpStatus).toBe(400);
    expect(order.lastPetpoojaCancelVendorMessage).toBe("Invalid order state");
    expect(order.petpoojaCancelNextRetryAtMs).toBeNull();
    expect(order.kotCancelFailed).toBeUndefined();
    expect(state.fcmCalls).toHaveLength(1);
  });

  it("401 auth failure blocks terminally as configuration", async () => {
    seedOrder("ord_401", { petpoojaOrderId: "POS-401" });
    fetchHandler = () =>
      new Response(JSON.stringify({ error: "Unauthorized", code: "AUTH_401" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_401" })).toBe(
      "blocked_configuration"
    );
    expect(orderOf("ord_401").petpoojaCancelStatus).toBe("blocked_configuration");
    expect(orderOf("ord_401").lastPetpoojaCancelErrorCode).toBe("AUTH_401");
    expect(orderOf("ord_401").lastPetpoojaCancelHttpStatus).toBe(401);
    expect(state.fcmCalls).toHaveLength(1);
  });

  it("5xx, 429 and transport timeouts stay retryable and preserve non-OK bodies", async () => {
    seedOrder("ord_503", { petpoojaOrderId: "POS-503" });
    fetchHandler = () =>
      json({ errorCode: "GN_500", message: "upstream down" }, 503);
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_503" })).toBe("pending_retry");
    expect(orderOf("ord_503").petpoojaCancelStatus).toBe("pending_retry");
    expect(orderOf("ord_503").lastPetpoojaCancelErrorCode).toBe("GN_500");
    expect(orderOf("ord_503").lastPetpoojaCancelHttpStatus).toBe(503);
    expect(orderOf("ord_503").lastPetpoojaCancelVendorMessage).toBe("upstream down");
    expect(orderOf("ord_503").petpoojaCancelNextRetryAtMs).toBeGreaterThan(Date.now());

    seedOrder("ord_429", { petpoojaOrderId: "POS-429" });
    fetchHandler = () => json({ message: "rate limited" }, 429);
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_429" })).toBe("pending_retry");
    expect(orderOf("ord_429").petpoojaCancelStatus).toBe("pending_retry");

    seedOrder("ord_timeout", { petpoojaOrderId: "POS-TIMEOUT" });
    fetchHandler = () => {
      throw Object.assign(new Error("socket timeout"), { name: "AbortError" });
    };
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_timeout" })).toBe(
      "pending_retry"
    );
    expect(orderOf("ord_timeout").petpoojaCancelStatus).toBe("pending_retry");
    expect(String(orderOf("ord_timeout").lastPetpoojaCancelError)).toMatch(/socket timeout/);
  });

  it("200 refusal preserves the parsed vendor code and stays retryable", async () => {
    seedOrder("ord_refuse", { petpoojaOrderId: "POS-REFUSE" });
    fetchHandler = () =>
      json({ success: "0", errorCode: "GN_105", message: "Cannot cancel right now" });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_refuse" })).toBe(
      "pending_retry"
    );
    const order = orderOf("ord_refuse");
    expect(order.petpoojaCancelStatus).toBe("pending_retry");
    expect(order.lastPetpoojaCancelErrorCode).toBe("GN_105");
    expect(String(order.lastPetpoojaCancelError)).toMatch(/Cannot cancel right now/);
    expect(readPosCancelAck({ success: "0", errorCode: "GN_105" }).vendorCode).toBe("GN_105");
  });

  it("missing cancel URL or credentials blocks terminally without burning retries", async () => {
    const originalCancelUrl = config.petpooja.cancelUrl;
    config.petpooja.cancelUrl = "";
    seedOrder("ord_no_url", { petpoojaOrderId: "POS-NOURL" });
    try {
      expect(await requestPetpoojaOrderCancel({ orderId: "ord_no_url" })).toBe(
        "blocked_configuration"
      );
    } finally {
      config.petpooja.cancelUrl = originalCancelUrl;
    }
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_no_url").petpoojaCancelStatus).toBe("blocked_configuration");
    expect(orderOf("ord_no_url").lastPetpoojaCancelErrorCode).toBe("PETPOOJA_NOT_CONFIGURED");
    expect(state.fcmCalls).toHaveLength(1);

    seedOrder("ord_no_creds", { petpoojaOrderId: "POS-NOCREDS" });
    vi.stubEnv("BURGONOMICS_ENV", "production");
    let outcome: string;
    try {
      outcome = await requestPetpoojaOrderCancel({ orderId: "ord_no_creds" });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(outcome).toBe("blocked_configuration");
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_no_creds").petpoojaCancelStatus).toBe("blocked_configuration");
    expect(orderOf("ord_no_creds").lastPetpoojaCancelErrorCode).toBe("PETPOOJA_NOT_CONFIGURED");
  });

  it("zero-mock runtime guard blocks a production process with MOCK_PETPOOJA_POS active", async () => {
    seedOrder("ord_mock_guard", { petpoojaOrderId: "POS-MOCK" });
    const prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = true;
    vi.stubEnv("BURGONOMICS_ENV", "production");
    let outcome: string;
    try {
      outcome = await requestPetpoojaOrderCancel({ orderId: "ord_mock_guard" });
    } finally {
      config.mock.petpoojaPos = prevMock;
      vi.unstubAllEnvs();
    }
    expect(outcome).toBe("blocked_configuration");
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_mock_guard").petpoojaCancelStatus).toBe("blocked_configuration");
    expect(String(orderOf("ord_mock_guard").lastPetpoojaCancelError)).toMatch(
      /MOCK_PETPOOJA_POS/
    );
  });
});

describe("cancellation reason classes", () => {
  it("staff cancels send staff cancellation and persist the class", async () => {
    seedOrder("ord_staff_reason", {
      petpoojaOrderId: "POS-STAFF",
      cancellationReason: "Customer refused to pay at the door",
      petpoojaCancelRequestedBy: "staff_1",
      petpoojaCancelStatus: "pending",
      petpoojaCancelReasonClass: "order_cancelled",
    });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_staff_reason" })).toBe(
      "cancelled"
    );
    expect(fetchCalls[0].body.cancelReason).toMatch(/staff cancellation/);
    expect(orderOf("ord_staff_reason").petpoojaCancelReasonClass).toBe("staff_cancelled");
  });

  it("expiry cancels send payment not completed", async () => {
    seedOrder("ord_expiry_reason", {
      petpoojaOrderId: "POS-EXPIRY",
      cancellationReason: "payment_not_completed",
      payment: { method: "upi", status: "failed", failureReason: "payment_not_completed" },
      petpoojaCancelRequestedBy: "Branch Staff",
      petpoojaCancelStatus: "pending",
      petpoojaCancelReasonClass: "order_cancelled",
    });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_expiry_reason" })).toBe(
      "cancelled"
    );
    expect(fetchCalls[0].body.cancelReason).toMatch(/payment not completed/);
    expect(orderOf("ord_expiry_reason").petpoojaCancelReasonClass).toBe(
      "payment_not_completed"
    );
  });

  it("direct-claim retry persists the reason class across the backoff retry", async () => {
    seedOrder("ord_direct_retry", {
      petpoojaOrderId: "POS-DIRECT-RETRY",
      petpoojaCancelRequestedBy: "staff_9",
    });
    let call = 0;
    fetchHandler = (_url, _init, body) => {
      call++;
      if (call === 1) return json({ message: "temporary" }, 503);
      return ackFor(body);
    };

    expect(
      await requestPetpoojaOrderCancel({
        orderId: "ord_direct_retry",
        reason: "staff_cancelled",
        requestedBy: "staff_9",
      })
    ).toBe("pending_retry");
    expect(orderOf("ord_direct_retry").petpoojaCancelReasonClass).toBe("staff_cancelled");

    orderOf("ord_direct_retry").petpoojaCancelNextRetryAtMs = Date.now() - 1000;
    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(tick.cancelledCount).toBe(1);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1].body.cancelReason).toMatch(/staff cancellation/);
    expect(orderOf("ord_direct_retry").petpoojaCancelReasonClass).toBe("staff_cancelled");
  });
});

describe("marker-bearing processing rows and POS-originated retirement", () => {
  it("a marker-bearing stale processing row recovers and cancels instead of deferring forever", async () => {
    seedOrder("ord_marker_deadlock", {
      petpoojaStatus: "processing",
      petpoojaOrderId: "POS-MARKER",
      petpoojaPushClaimedAt: Date.now() - PETPOOJA_CANCEL_CLAIM_TTL_MS - 1000,
      petpoojaCancelStatus: "pending",
    });
    expect(planPetpoojaOrderCancel(orderOf("ord_marker_deadlock")).kind).toBe("send");

    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(tick.cancelledCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    // Credentials ride in the cancel POST: redirects are never followed.
    expect(fetchCalls[0].redirect).toBe("error");
    expect(orderOf("ord_marker_deadlock").petpoojaCancelStatus).toBe("cancelled");
  });

  it("a marker-bearing processing row with a LIVE push lease still defers", () => {
    const order = {
      petpoojaStatus: "processing",
      petpoojaAcceptedNoId: true,
      petpoojaPushClaimedAt: Date.now(),
    };
    expect(planPetpoojaOrderCancel(order).kind).toBe("defer");
  });

  it("a pending_retry row carrying a send claim defers instead of recording a terminal not_pushed", () => {
    // A sender that crashed after taking the send claim can leave
    // `pending_retry` stamped over a claim it never cleared. That row is NOT
    // provably absent from the POS, so recording the terminal `not_pushed`
    // would mean no cancel was ever POSTed while the kitchen holds a live
    // ticket - and nothing re-opens a terminal row.
    const withClaim = {
      petpoojaStatus: "pending_retry",
      petpoojaPushClaimedAt: Date.now() - PETPOOJA_CANCEL_CLAIM_TTL_MS - 60_000,
    };
    expect(planPetpoojaOrderCancel(withClaim).kind).toBe("defer");
    // No claim: the row really was never sent, so the skip stands.
    const noClaim = { petpoojaStatus: "pending_retry" };
    expect(planPetpoojaOrderCancel(noClaim).kind).toBe("skip");
  });

  it("POS-originated cancel obligation retires a pending outbound intent without a vendor POST", async () => {
    seedOrder("ord_pos_originated", {
      petpoojaOrderId: "POS-ORIG",
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: Date.now() - 1000,
      // A leftover branch-alert retry marker from an earlier failed cancel:
      // retirement must clear it or the alert lane keeps paging the branch
      // to hand-cancel a ticket the POS already closed.
      petpoojaCancelAlertPending: true,
      petpoojaCancelAlertMessage: "gateway 503",
      petpoojaCancelAlertLastError: "fcm_delivery_false",
      petpoojaCancelAlertLastAttemptAtMs: Date.now() - 1000,
      petpoojaCancelAlertAttempts: 2,
    });
    savedDocs["petpoojaCancelSideEffectObligations/pcs_ord_pos_originated"] = {
      orderId: "ord_pos_originated",
      type: "pos_originated_cancel",
      status: "done",
    };

    const tick = await retryPendingPetpoojaOrderCancelsWorker();

    expect(fetchCalls).toHaveLength(0);
    expect(tick.cancelledCount).toBe(0);
    expect(tick.manualRequiredCount).toBe(0);
    expect(tick.failedCount).toBe(0);
    const order = orderOf("ord_pos_originated");
    expect(order.petpoojaCancelStatus).toBe(POS_ORIGINATED_CANCEL_STATUS);
    expect(String(order.petpoojaCancelSkippedReason)).toMatch(/POS-originated/);
    expect(state.fcmCalls).toHaveLength(0);

    // Direct replay also sees the terminal POS-originated state and never re-POSTs.
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_pos_originated" })).toBe(
      "skipped_pos_originated"
    );
    expect(fetchCalls).toHaveLength(0);

    // The retirement cleared the seeded alert-retry marker (and the tick's
    // alert lane therefore sent nothing — fcmCalls stayed empty above).
    expect(order.petpoojaCancelAlertPending).toBe(false);
    expect(order.petpoojaCancelAlertMessage).toBeNull();
    expect(order.petpoojaCancelAlertLastError).toBeNull();
    expect(order.petpoojaCancelAlertLastAttemptAtMs).toBeNull();
    expect(order.petpoojaCancelAlertAttempts).toBe(0);

    const patch = posOriginatedCancelRetirementPatch("explicit reason");
    expect(patch.petpoojaCancelStatus).toBe(POS_ORIGINATED_CANCEL_STATUS);
    expect(patch.petpoojaCancelClaimedAt).toBeNull();
    expect(patch.petpoojaCancelNextRetryAtMs).toBeNull();
    expect(patch.petpoojaCancelAlertPending).toBe(false);
    expect(patch.petpoojaCancelAlertLastError).toBeNull();
    expect(patch.petpoojaCancelAlertLastAttemptAtMs).toBeNull();
    expect(patch.petpoojaCancelAlertAttempts).toBe(0);
  });
});

describe("alertCancelUndelivered truth and retry markers", () => {
  it("FCM delivery false writes a durable retry marker and the worker clears it after delivery", async () => {
    seedOrder("ord_alert_marker");
    state.fcmMode = "false";

    await alertCancelUndelivered("ord_alert_marker", "b1", "gateway 503");

    expect(state.snapshots).toHaveLength(2);
    expect(
      state.snapshots.some((s) =>
        String(s.message).includes(
          "POS cancel alert for order ord_alert_marker reached no device"
        )
      )
    ).toBe(true);
    const order = orderOf("ord_alert_marker");
    expect(order.petpoojaCancelAlertPending).toBe(true);
    expect(order.petpoojaCancelAlertMessage).toBe("gateway 503");
    expect(order.petpoojaCancelAlertLastError).toBe("fcm_delivery_false");
    expect(order.petpoojaCancelAlertAttempts).toBe(1);
    expect(warnText()).toMatch(/reported no delivery/);

    // Next tick delivers and clears the marker.
    state.fcmMode = "ok";
    order.petpoojaCancelAlertLastAttemptAtMs = Date.now() - 1000;
    state.fcmCalls.length = 0;
    await retryPendingPetpoojaOrderCancelsWorker();
    expect(state.fcmCalls).toHaveLength(1);
    expect(state.fcmCalls[0].data).toMatchObject({
      type: "kot_cancel_failed",
      orderId: "ord_alert_marker",
    });
    expect(orderOf("ord_alert_marker").petpoojaCancelAlertPending).toBe(false);
    expect(orderOf("ord_alert_marker").petpoojaCancelAlertDeliveredAtMs).toBeTypeOf("number");
    expect(orderOf("ord_alert_marker").petpoojaCancelAlertLastError).toBeNull();
  });

  it("FCM throw writes a second snapshot and a retry marker", async () => {
    seedOrder("ord_alert_throw");
    state.fcmMode = "throw";

    await alertCancelUndelivered("ord_alert_throw", "b1", "gateway 503");

    expect(
      state.snapshots.some(
        (s) =>
          /POS cancel alert for order ord_alert_throw could not be sent/.test(String(s.message)) &&
          s.context?.reason === "cancel_alert_dispatch_threw"
      )
    ).toBe(true);
    expect(warnText()).toMatch(/branch alert failed/);
    const order = orderOf("ord_alert_throw");
    expect(order.petpoojaCancelAlertPending).toBe(true);
    expect(order.petpoojaCancelAlertLastError).toMatch(/FCM dispatch unavailable/);
  });

  it("a failed first snapshot is logged, not silently swallowed, and does not block the branch page", async () => {
    seedOrder("ord_alert_snapfail");
    state.snapshotFailOnce = true;

    await alertCancelUndelivered("ord_alert_snapfail", "b1", "gateway 503");

    expect(
      state.errors.some((args) =>
        JSON.stringify(args).includes("failed to capture error snapshot")
      )
    ).toBe(true);
    expect(state.fcmCalls).toHaveLength(1);
  });
});

describe("worker cursor paging and tick deadline budget", () => {
  it("persists a cursor across ticks so a >100 backlog of not-due rows cannot starve a due cancel", async () => {
    for (let i = 0; i < 150; i++) {
      seedOrder(`ord_future_${String(i).padStart(3, "0")}`, {
        petpoojaOrderId: `POS-FUTURE-${i}`,
        petpoojaCancelStatus: "pending_retry",
        petpoojaCancelAttemptCount: 1,
        petpoojaCancelNextRetryAtMs: Date.now() + 60 * 60 * 1000,
      });
    }
    seedOrder("ord_zz_due_behind", {
      petpoojaOrderId: "POS-DUE-BEHIND",
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: Date.now() - 1000,
    });

    const first = await retryPendingPetpoojaOrderCancelsWorker({ maxScanPages: 1 });
    expect(first.cancelledCount).toBe(0);
    expect(fetchCalls).toHaveLength(0);
    expect(
      savedDocs["scheduler_locks/petpooja-cancel-scan-pending_retry"]?.cursorId
    ).toBe("ord_future_099");

    const second = await retryPendingPetpoojaOrderCancelsWorker({ maxScanPages: 1 });
    expect(second.cancelledCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].body.clientorderID).toBe("ord_zz_due_behind");
    expect(orderOf("ord_zz_due_behind").petpoojaCancelStatus).toBe("cancelled");
    // Reached the end of the lane: cursor resets for the next full pass.
    expect(
      savedDocs["scheduler_locks/petpooja-cancel-scan-pending_retry"]?.cursorId
    ).toBe("");
  });

  it("stops gracefully at the tick deadline without sending the remaining rows", async () => {
    seedOrder("ord_deadline_a", {
      petpoojaOrderId: "POS-DL-A",
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: Date.now() - 1000,
    });
    seedOrder("ord_deadline_b", {
      petpoojaOrderId: "POS-DL-B",
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: Date.now() - 1000,
    });
    const baseNow = Date.now();
    let fakeNow = baseNow;
    fetchHandler = (_url, _init, body) => {
      fakeNow = baseNow + 5000 + 1000;
      return ackFor(body);
    };

    const tick = await retryPendingPetpoojaOrderCancelsWorker({
      now: () => fakeNow,
      tickBudgetMs: 5000,
      maxScanPages: 5,
    });

    expect(fetchCalls).toHaveLength(1);
    expect(tick.cancelledCount).toBe(1);
    expect(orderOf("ord_deadline_a").petpoojaCancelStatus).toBe("cancelled");
    expect(orderOf("ord_deadline_b").petpoojaCancelStatus).toBe("pending_retry");
    expect(warnText()).toMatch(/tick deadline reached/);
  });

  it("propagates the specific identityProblem into logs and branch FCM alert on manual_required", async () => {
    seedOrder("ord_echo_ref");
    delete savedDocs["orders/ord_echo_ref"].petpoojaOrderId;
    savedDocs["orders/ord_echo_ref"].petpoojaStatus = "accepted_unconfirmed";
    fetchHandler = () =>
      json({
        success: "1",
        message: "ok",
        orderID: "ord_echo_ref",
        clientorderID: "ord_echo_ref",
        restID: "31z58ciw0h",
      });

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_echo_ref" });
    expect(outcome).toBe("manual_required");
    expect(orderOf("ord_echo_ref").petpoojaCancelStatus).toBe("manual_required");
    expect(orderOf("ord_echo_ref").petpoojaCancelSkippedReason).toMatch(
      /echoes our client reference/
    );
    expect(warnText()).toMatch(/echoes our client reference/);
    expect(
      state.snapshots.some((s) => /echoes our client reference/.test(JSON.stringify(s)))
    ).toBe(true);
    expect(state.fcmCalls).toHaveLength(1);
  });
});

// Keep the imported constant referenced for future budget assertions.
void PETPOOJA_MAX_RETRY_ATTEMPTS;
