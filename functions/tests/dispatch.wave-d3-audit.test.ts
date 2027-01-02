import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * Wave D3 adversarial dispatch audit regressions:
 *   1. dispatch.router.ts:
 *      - `isCancelledOrder` parity with `terminalDeliveryStatus` across
 *        `autoRebookDispatchWorker`, `dispatchCancel` cleanup lane, and
 *        `markAcceptOverdueDispatches` (bare-string `"CANCELLED"`, US spelling
 *        `"CANCELED"`, `"COMPLETED"`, `needsRebook: true`, non-dispatched
 *        `dispatchStatus`).
 *      - `claimDispatch` refuses an orphaned `dispatchPendingCorrelation` when
 *        `dispatchStatus !== "dispatch_pending"` (tx and no-tx fallback) and
 *        evaluates the fresh `claimOrder` snapshot in the no-tx fallback.
 *   2. dispatch.webhooks.ts:
 *      - Correlated `alreadyBound` path preserves sticky
 *        `isContainedManualReview` when `deliveryStatus` is still `"dispatched"`.
 *   3. shadowfax.reconcile.ts:
 *      - Pull-observed `DELIVERED` calls `logCashCompletionAfterStatement`
 *        post-commit when a cash order completes after statement issuance.
 *   4. porter.service.ts:
 *      - `manualBranchDispatch` refuses an orphaned `dispatchPendingCorrelation`.
 *      - `handlePorterWebhook` refuses `ARRIVED_AT_PICKUP` after `in_transit`
 *        and scopes `lastProviderEventAtMs` to `lastProviderEventDispatchOrderId`.
 *      - `pollActivePorterOrdersWorker` preserves `updatedAt` on non-escalated
 *        HTTP 500 failures, throttles via `lastPolledAt`, and parks at 2h silence.
 */

vi.hoisted(() => {
  process.env.PORTER_ENABLED = "true";
});

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = {
    useTx: true,
    onOrderRead: null as null | ((path: string, count: number) => void),
    orderReadCounts: new Map<string, number>(),
  };
  const write = (path: string, data: any, merge?: boolean) => {
    savedDocs[path] = merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
  };
  const makeSnap = (path: string, id: string): any => {
    const get = vi.fn(async () => {
      if (path.startsWith("orders/")) {
        const next = (state.orderReadCounts.get(path) || 0) + 1;
        state.orderReadCounts.set(path, next);
        state.onOrderRead?.(path, next);
      }
      return makeSnap(path, id);
    });
    const set = vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge));
    return {
      id,
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      get,
      set,
      ref: { id, get, set },
    };
  };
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
  ) => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(col, [...filters, [field, op, value]], limit, after),
    orderBy: () => makeQuery(col, filters, limit, after),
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
      return { empty: sliced.length === 0, docs: sliced.map((id) => makeSnap(`${col}/${id}`, id)) };
    },
  });
  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeSnap(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) => makeQuery(col, [[field, op, value]]),
    }),
  };
  const runTransaction = vi.fn(async (fn: any) =>
    fn({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
    })
  );
  Object.defineProperty(db, "runTransaction", {
    configurable: true,
    enumerable: true,
    get: () => (state.useTx ? runTransaction : undefined),
  });
  return { savedDocs, state, db, runTransaction };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => [v],
  };
  const fn: any = vi.fn(() => h.db);
  fn.FieldValue = FieldValue;
  return {
    default: {
      firestore: fn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: fn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

async function adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await adminModules()).appCheck);

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "snap_d3") };
});
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));
vi.mock("../src/modules/settlements/cashCompletion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/settlements/cashCompletion")>();
  return {
    ...actual,
    logCashCompletionAfterStatement: vi.fn(),
  };
});
vi.mock("../src/modules/orders/settlements/providerDeliveredCash", () => ({
  applyProviderDeliveredCashSettlementInTx: vi.fn(async () => ({
    patch: { paymentStatus: "paid", cashCollectedPaise: 10900 },
    statementFlag: { orderId: "ord_sfx_stmt", branchId: "branch_1", month: "2026-11" },
    pendingCorrection: null,
    applied: true,
  })),
}));

import {
  autoRebookDispatchWorker,
  dispatchBook,
  dispatchCancel,
  markAcceptOverdueDispatches,
} from "../src/modules/dispatch/dispatch.router";
import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { pollActiveShadowfaxOrdersWorker } from "../src/modules/dispatch/shadowfax.reconcile";
import {
  handlePorterWebhook,
  manualBranchDispatch,
  pollActivePorterOrdersWorker,
} from "../src/modules/porter/porter.service";
import { logCashCompletionAfterStatement } from "../src/modules/settlements/cashCompletion";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchHandler: ((url: string, init: any) => Response) | null = null;
let fetchCalls: string[] = [];
let savedCfg: any;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push(String(url));
    if (fetchHandler) return fetchHandler(String(url), init);
    return okJson({ message: "no handler" }, 500);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  h.state.useTx = true;
  h.state.onOrderRead = null;
  h.state.orderReadCounts.clear();
  fetchCalls = [];
  fetchHandler = null;
  vi.mocked(logCashCompletionAfterStatement).mockClear();
  savedCfg = {
    borzo: { ...config.borzo },
    shadowfax: { ...config.shadowfax },
    porter: { ...config.porter },
    mock: { ...config.mock },
  };
  config.borzo.enabled = true;
  config.borzo.apiKey = "test_borzo_key";
  config.borzo.webhookSecret = "test_borzo_whsec";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.shadowfax.enabled = true;
  config.shadowfax.apiKey = "test_sfx_key";
  config.shadowfax.clientCode = "merchant001";
  config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
  config.porter.enabled = true;
  config.porter.apiKey = "test_porter_key";
  config.porter.webhookSecret = "test_porter_whsec";
  config.porter.baseUrl = "https://api.porter.in";
  config.mock.borzoDispatch = false;
  config.mock.shadowfaxDispatch = false;
  config.mock.porterDispatch = false;
});

afterEach(() => {
  config.borzo = { ...savedCfg.borzo };
  config.shadowfax = { ...savedCfg.shadowfax };
  config.porter = { ...savedCfg.porter };
  config.mock = { ...savedCfg.mock };
});

function seedBranch(id = "branch_1") {
  h.savedDocs[`branches/${id}`] = {
    name: "Test Branch",
    phone: "+919825000001",
    city: "Ahmedabad",
    coordinates: { lat: 23.0225, lng: 72.5714 },
  };
}

function bookableOrder(extra: Record<string, any> = {}) {
  return {
    branchId: "branch_1",
    orderType: "delivery",
    paymentMethod: "online",
    paymentChannel: "razorpay",
    paymentStatus: "completed",
    payment: { method: "online", status: "completed" },
    customerName: "Asha",
    customerPhone: "+919825000002",
    deliveryAddress: {
      street: "SG Highway",
      city: "Ahmedabad",
      lat: 23.03,
      lng: 72.58,
    },
    status: { code: "PREPARING", kind: "in_progress", terminal: false },
    deliveryStatus: "rider_cancelled",
    ...extra,
  };
}

describe("Wave D3 dispatch.router terminal parity & claim fences", () => {
  it("autoRebookDispatchWorker skips bare-string CANCELLED, CANCELED, and COMPLETED orders", async () => {
    h.savedDocs["orders/ord_str_cancel"] = {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
      status: "CANCELLED",
    };
    h.savedDocs["orders/ord_us_canceled"] = {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
      status: { code: "CANCELED" },
    };
    h.savedDocs["orders/ord_completed"] = {
      needsRebook: true,
      rebookTrigger: "dispatch_failed",
      deliveryStatus: "dispatched",
      status: { code: "COMPLETED" },
    };

    const res = await autoRebookDispatchWorker();

    expect(res.scanned).toBe(3);
    expect(res.skipped).toBe(3);
    expect(res.rebooked).toBe(0);
    expect(res.failed).toBe(0);
    expect(h.savedDocs["orders/ord_str_cancel"].needsRebook).toBe(false);
    expect(h.savedDocs["orders/ord_us_canceled"].needsRebook).toBe(false);
    expect(h.savedDocs["orders/ord_completed"].needsRebook).toBe(false);
    expect(fetchCalls).toHaveLength(0);
  });

  it("dispatchCancel allows cleanupOnly on legacy bare-string CANCELLED and code-only CANCELED orders", async () => {
    h.savedDocs["orders/ord_cleanup_str"] = {
      branchId: "branch_1",
      status: "CANCELLED",
      deliveryStatus: "dispatched",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "55001",
      borzoOrderId: "55001",
    };
    h.savedDocs["orders/ord_cleanup_us"] = {
      branchId: "branch_1",
      status: { code: "CANCELED" },
      deliveryStatus: "dispatched",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "55002",
      borzoOrderId: "55002",
    };

    fetchHandler = (url) => {
      if (url.includes("/cancel-order")) {
        return okJson({ is_successful: true, order: { status: "canceled" } });
      }
      return okJson({ message: "unexpected url" }, 500);
    };

    const r1 = await dispatchCancel({ orderId: "ord_cleanup_str", staffName: "Staff" });
    const r2 = await dispatchCancel({ orderId: "ord_cleanup_us", staffName: "Staff" });

    expect(fetchCalls.filter((u) => u.includes("/cancel-order"))).toHaveLength(2);
    expect(r1.success).toBe(true);
    expect(r1.providerCancel).toBe("confirmed");
    expect(h.savedDocs["orders/ord_cleanup_str"].status).toBe("CANCELLED");
    expect(h.savedDocs["orders/ord_cleanup_str"].deliveryStatus).toBe("dispatched");
    expect(r2.success).toBe(true);
    expect(r2.providerCancel).toBe("confirmed");
    expect(h.savedDocs["orders/ord_cleanup_us"].status).toEqual({ code: "CANCELED" });
  });

  it("markAcceptOverdueDispatches skips terminal/legacy-cancelled, needsRebook, and non-dispatched dispatchStatus", async () => {
    const oldMs = Date.now() - 20 * 60 * 1000;
    const base = {
      dispatchStatus: "dispatched",
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "77001",
      dispatchedAt: oldMs,
    };
    h.savedDocs["orders/ord_ao_str_cancel"] = { ...base, status: "CANCELLED" };
    h.savedDocs["orders/ord_ao_us_cancel"] = { ...base, status: { code: "CANCELED" } };
    h.savedDocs["orders/ord_ao_completed"] = { ...base, status: { code: "COMPLETED" } };
    h.savedDocs["orders/ord_ao_rebook"] = {
      ...base,
      status: { code: "PREPARING", terminal: false },
      needsRebook: true,
    };
    h.savedDocs["orders/ord_ao_live"] = {
      ...base,
      status: { code: "PREPARING", terminal: false },
    };

    const res = await markAcceptOverdueDispatches();

    expect(res.marked).toBe(1);
    expect(h.savedDocs["orders/ord_ao_str_cancel"].dispatchAcceptOverdue).toBeUndefined();
    expect(h.savedDocs["orders/ord_ao_us_cancel"].dispatchAcceptOverdue).toBeUndefined();
    expect(h.savedDocs["orders/ord_ao_completed"].dispatchAcceptOverdue).toBeUndefined();
    expect(h.savedDocs["orders/ord_ao_rebook"].dispatchAcceptOverdue).toBeUndefined();
    expect(h.savedDocs["orders/ord_ao_live"].dispatchAcceptOverdue).toBe(true);
  });

  it("claimDispatch refuses an orphaned dispatchPendingCorrelation (tx and no-tx fallback) and uses fresh snapshot in no-tx fallback", async () => {
    seedBranch();
    h.savedDocs["orders/ord_orphan_tx"] = bookableOrder({
      dispatchStatus: "dispatch_failed",
      dispatchPendingCorrelation: { token: "cr_orphan_1", provider: "borzo", generation: 1 },
    });

    await expect(dispatchBook({ orderId: "ord_orphan_tx", staffName: "Staff" })).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_RECONCILIATION_REQUIRED",
    });
    expect(fetchCalls).toHaveLength(0);

    // No-transaction fallback: stale pre-read lacks the terminal cancel that lands before claim read.
    h.state.useTx = false;
    h.savedDocs["orders/ord_notx_fresh"] = bookableOrder({
      dispatchStatus: null,
    });
    h.state.onOrderRead = (path, count) => {
      if (path === "orders/ord_notx_fresh" && count === 1) {
        h.savedDocs[path] = {
          ...h.savedDocs[path],
          status: { code: "CANCELLED", kind: "cancelled", terminal: true },
        };
      }
    };
    await expect(dispatchBook({ orderId: "ord_notx_fresh", staffName: "Staff" })).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_LOCKED",
    });
    expect(fetchCalls).toHaveLength(0);

    h.state.onOrderRead = null;
    h.savedDocs["orders/ord_orphan_notx"] = bookableOrder({
      dispatchStatus: "dispatch_failed",
      dispatchPendingCorrelation: { token: "cr_orphan_2", provider: "borzo", generation: 1 },
    });
    await expect(dispatchBook({ orderId: "ord_orphan_notx", staffName: "Staff" })).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_RECONCILIATION_REQUIRED",
    });
  });
});

describe("Wave D3 dispatch.webhooks correlated alreadyBound containment", () => {
  it("preserves sticky manual-review containment on alreadyBound when deliveryStatus is still dispatched", async () => {
    const token = "cr_contained_1";
    const providerOrderId = 88123;
    h.savedDocs[`dispatch_correlation_map/${token}`] = {
      orderId: "ord_contained_race",
      generation: 1,
      provider: "borzo",
    };
    h.savedDocs["orders/ord_contained_race"] = {
      branchId: "branch_1",
      dispatchStatus: "dispatched",
      deliveryStatus: "dispatched",
      dispatchProvider: null,
      dispatchOrderId: null,
      rebookTrigger: "customer_cancelled",
      needsRebook: false,
    };

    // Simulate the booking landing between hint pre-read and the correlated transaction.
    h.state.onOrderRead = (path, count) => {
      if (path === "orders/ord_contained_race" && count === 1) {
        h.savedDocs[path] = {
          ...h.savedDocs[path],
          dispatchProvider: "borzo",
          dispatchOrderId: String(providerOrderId),
          deliveryStatus: "dispatched",
          rebookTrigger: "customer_cancelled",
          needsRebook: false,
        };
      }
    };

    const body = JSON.stringify({
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: {
        order_id: providerOrderId,
        client_order_id: token,
        status: "canceled",
        status_description: "No riders available",
      },
    });
    const sig = computeHmacSha256(body, config.borzo.webhookSecret);
    await handleDispatchWebhook("borzo", body, sig, JSON.parse(body));

    const doc = h.savedDocs["orders/ord_contained_race"];
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBe("customer_cancelled");
    expect(doc.deliveryStatus).toBe("dispatched");
  });
});

describe("Wave D3 shadowfax.reconcile post-commit statement flag log", () => {
  it("calls logCashCompletionAfterStatement after committing a pull-observed DELIVERED cash settlement", async () => {
    h.savedDocs["orders/ord_sfx_stmt"] = {
      branchId: "branch_1",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "21030620",
      shadowfaxOrderId: "21030620",
      deliveryStatus: "in_transit",
      paymentChannel: "cash",
      updatedAt: { toMillis: () => Date.now() - 40 * 60 * 1000 },
    };
    fetchHandler = () =>
      okJson({
        message: "ok",
        data: { client_code: "merchant001", status: "DELIVERED", sfx_order_id: 21030620 },
      });

    const res = await pollActiveShadowfaxOrdersWorker();

    expect(res.updatedCount).toBe(1);
    expect(logCashCompletionAfterStatement).toHaveBeenCalledTimes(1);
    expect(logCashCompletionAfterStatement).toHaveBeenCalledWith({
      orderId: "ord_sfx_stmt",
      branchId: "branch_1",
      month: "2026-11",
    });
  });
});

describe("Wave D3 porter.service in-house fence, webhook guards, and poll silence clock", () => {
  it("manualBranchDispatch refuses an orphaned dispatchPendingCorrelation marker", async () => {
    h.savedDocs["orders/ord_inhouse_orphan"] = {
      branchId: "branch_1",
      paymentChannel: "cash",
      status: { code: "READY_FOR_PICKUP", terminal: false },
      deliveryStatus: "pending",
      dispatchStatus: "dispatch_failed",
      dispatchPendingCorrelation: { token: "cr_inhouse_1", provider: "borzo", generation: 1 },
    };

    await expect(
      manualBranchDispatch({
        orderId: "ord_inhouse_orphan",
        riderName: "Ravi",
        riderPhone: "+919825000099",
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_RECONCILIATION_REQUIRED",
    });
    expect(h.savedDocs["orders/ord_inhouse_orphan"].dispatchType).toBeUndefined();
  });

  it("handlePorterWebhook does not rewind delivery.status on late ARRIVED_AT_PICKUP after in_transit", async () => {
    h.savedDocs["orders/ord_prt_arrived"] = {
      branchId: "branch_1",
      porterOrderId: "PRT-10",
      dispatchOrderId: "PRT-10",
      dispatchProvider: "porter",
      deliveryStatus: "in_transit",
      delivery: { status: "in_transit", provider: "porter", providerOrderId: "PRT-10" },
    };
    const body = JSON.stringify({
      event: "ARRIVED_AT_PICKUP",
      order_id: "PRT-10",
      request_id: "REQ-ord_prt_arrived",
      timestamp: Date.now(),
    });
    await handlePorterWebhook(body, computeHmacSha256(body, config.porter.webhookSecret), JSON.parse(body));

    const doc = h.savedDocs["orders/ord_prt_arrived"];
    expect(doc.deliveryStatus).toBe("in_transit");
    expect(doc.delivery.status).toBe("in_transit");
    expect(doc.riderArrivedAtStore).toBeUndefined();
  });

  it("handlePorterWebhook scopes lastProviderEventAtMs to lastProviderEventDispatchOrderId", async () => {
    const nowMs = Date.now();
    h.savedDocs["orders/ord_prt_scope"] = {
      branchId: "branch_1",
      porterOrderId: "PRT-20",
      dispatchOrderId: "PRT-20",
      dispatchProvider: "porter",
      deliveryStatus: "dispatched",
      lastProviderEventAtMs: nowMs + 60_000,
      lastProviderEventDispatchOrderId: "OLD-BORZO-1",
    };
    const body = JSON.stringify({
      event: "STARTED_DELIVERY",
      order_id: "PRT-20",
      request_id: "REQ-ord_prt_scope",
      timestamp: nowMs,
    });
    await handlePorterWebhook(body, computeHmacSha256(body, config.porter.webhookSecret), JSON.parse(body));

    const doc = h.savedDocs["orders/ord_prt_scope"];
    expect(doc.deliveryStatus).toBe("in_transit");
    expect(doc.lastProviderEventAtMs).toBe(nowMs);
    expect(doc.lastProviderEventDispatchOrderId).toBe("PRT-20");
  });

  it("pollActivePorterOrdersWorker preserves updatedAt on non-escalated 500, throttles via lastPolledAt, and parks at 2h silence", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fortyMinAgo = { toMillis: () => Date.now() - 40 * 60 * 1000 };
    h.savedDocs["orders/ord_prt_clock"] = {
      branchId: "branch_1",
      porterOrderId: "PRT-30",
      dispatchProvider: "porter",
      deliveryStatus: "dispatched",
      updatedAt: fortyMinAgo,
    };
    fetchHandler = () => okJson({ error: "boom" }, 500);

    await pollActivePorterOrdersWorker().catch(() => undefined);
    const afterFirst = h.savedDocs["orders/ord_prt_clock"];
    expect(afterFirst.updatedAt).toBe(fortyMinAgo);
    expect(afterFirst.lastPolledAt).toBe("MOCK_TIMESTAMP");
    expect(afterFirst.porterPollCount).toBe(1);

    // Recent numeric lastPolledAt suppresses immediate re-poll even when updatedAt is old.
    fetchCalls = [];
    afterFirst.lastPolledAt = Date.now();
    await pollActivePorterOrdersWorker();
    expect(fetchCalls).toHaveLength(0);

    // Order silent >2h escalates even with porterPollCount < 12.
    delete h.savedDocs["orders/ord_prt_clock"];
    h.savedDocs["orders/ord_prt_silent_2h"] = {
      branchId: "branch_1",
      porterOrderId: "PRT-31",
      dispatchProvider: "porter",
      deliveryStatus: "dispatched",
      porterPollCount: 2,
      updatedAt: { toMillis: () => Date.now() - 3 * 60 * 60 * 1000 },
    };
    await pollActivePorterOrdersWorker().catch(() => undefined);
    expect(h.savedDocs["orders/ord_prt_silent_2h"].deliveryStatus).toBe("needs_review");
    expect(h.savedDocs["orders/ord_prt_silent_2h"].needsRebook).toBe(true);
    expect(h.savedDocs["orders/ord_prt_silent_2h"].updatedAt).toBe("MOCK_TIMESTAMP");
    warnSpy.mockRestore();
  });
});
