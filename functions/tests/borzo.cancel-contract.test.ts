import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * Borzo remote-cancel + reconcile contract tests.
 *
 * Borzo Business API 1.8 documents `POST /api/business/1.8/cancel-order`
 * (`order_id` integer body, `X-DV-Auth-Token` header; success `{ is_successful: true,
 * order: { status: "canceled", ... } }`). Staff `dispatchCancel` must remote-cancel
 * a live numeric Borzo API booking BEFORE local release using the exact
 * conservative guard/failure semantics Shadowfax already uses — never releasing
 * local state on an unproven remote cancel and never calling remote cancel for
 * missing-id, in-house, already-cancelled, or delivered bookings.
 *
 * NO real rider is ever booked: `globalThis.fetch` is fully mocked and all
 * bookings are seeded directly in the in-memory Firestore double.
 */

const { mockDb, savedDocs, defaultRunTxImpl } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const write = (path: string, data: any, merge?: boolean) => {
    savedDocs[path] = merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
  };
  const makeSnap = (path: string, id: string): any => {
    const ref = {
      id,
      get: vi.fn(async () => makeSnap(path, id)),
      set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
    };
    return {
      id,
      ref,
      get: vi.fn(async () => makeSnap(path, id)),
      get exists() {
        return savedDocs[path] !== undefined;
      },
      data: () => savedDocs[path],
      set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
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
      return { empty: sliced.length === 0, docs: sliced.map((id) => makeSnap(`${col}/${id}`, id)) };
    },
  });
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeSnap(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) => makeQuery(col, [[field, op, value]]),
    }),
    runTransaction: vi.fn(),
  };
  const defaultRunTxImpl = async (fn: any) =>
    fn({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
    });
  mockDb.runTransaction.mockImplementation(defaultRunTxImpl);
  return { mockDb, savedDocs, defaultRunTxImpl };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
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

import { dispatchCancel } from "../src/modules/dispatch/dispatch.router";
import { cancelBorzoOrder } from "../src/modules/dispatch/providers/borzo.adapter";
import { pollActiveBorzoOrdersWorker } from "../src/modules/dispatch/borzo.reconcile";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const cancelSuccessBody = (orderId = 55001122) => ({
  is_successful: true,
  order: {
    order_id: orderId,
    type: "standard",
    status: "canceled",
    status_description: "Customer is not responding",
    finish_datetime: null,
    points: [
      { point_id: 1, delivery: null },
      { point_id: 2, delivery: { status: "canceled" } },
    ],
  },
});

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: ((url: string, init: any) => Response | Promise<Response>) | null = null;
let savedCfg: any;

const cancelCalls = () => fetchCalls.filter((c) => c.url.includes("/cancel-order"));

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init });
    if (fetchHandler) return fetchHandler(String(url), init);
    return okJson({ is_successful: false, errors: ["not_found"] }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  fetchCalls = [];
  fetchHandler = null;
  (mockDb.runTransaction as any).mockImplementation(defaultRunTxImpl);
  savedCfg = { borzo: { ...config.borzo }, mock: { ...config.mock } };
  config.borzo.enabled = true;
  config.borzo.apiKey = "test_borzo_token";
  config.borzo.baseUrl = "https://robotapitest-in.borzodelivery.com";
  config.mock.borzoDispatch = false;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  config.borzo = { ...savedCfg.borzo };
  config.mock = { ...savedCfg.mock };
});

function seedBorzoOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "branch_ahmedabad_1",
    deliveryStatus: "dispatched",
    dispatchStatus: "dispatched",
    dispatchProvider: "borzo",
    dispatchOrderId: "55001122",
    borzoOrderId: "55001122",
    updatedAt: { toMillis: () => Date.now() - 40 * 60 * 1000 },
    ...extra,
  };
}

const docOf = (id: string): any => savedDocs[`orders/${id}`];

describe("cancelBorzoOrder adapter contract", () => {
  it("POSTs { order_id: <integer> } to /api/business/1.8/cancel-order with X-DV-Auth-Token", async () => {
    fetchHandler = () => okJson(cancelSuccessBody());
    await expect(cancelBorzoOrder("55001122")).resolves.toBeUndefined();

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(
      "https://robotapitest-in.borzodelivery.com/api/business/1.8/cancel-order"
    );
    expect(fetchCalls[0].init.method).toBe("POST");
    expect(fetchCalls[0].init.headers["X-DV-Auth-Token"]).toBe("test_borzo_token");
    expect(JSON.parse(fetchCalls[0].init.body)).toEqual({ order_id: 55001122 });
  });

  it("refuses a non-numeric Borzo order id locally before any network call", async () => {
    await expect(cancelBorzoOrder("BRZ-ORD-9")).rejects.toMatchObject({
      code: "DISPATCH_PROVIDER_ORDER_ID_INVALID",
      statusCode: 422,
    });
    expect(fetchCalls).toHaveLength(0);
  });
});

describe("dispatchCancel remote Borzo cancellation contract", () => {
  it("remote-cancels Borzo first and then releases the local binding as confirmed", async () => {
    seedBorzoOrder("ord_brz_remote_ok");
    fetchHandler = () => okJson(cancelSuccessBody());

    const res = await dispatchCancel({ orderId: "ord_brz_remote_ok", staffName: "Ops" });

    expect(res).toMatchObject({
      success: true,
      orderId: "ord_brz_remote_ok",
      provider: "borzo",
      providerCancel: "confirmed",
      message: "Borzo confirmed cancellation.",
    });
    expect(res.staffActionRequired).toBeUndefined();
    expect(cancelCalls()).toHaveLength(1);

    const doc = docOf("ord_brz_remote_ok");
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.dispatchStatus).toBe("cancelled_by_store");
    expect(doc.dispatchProviderCancel).toBe("confirmed");
    expect(doc.dispatchProvider).toBeNull();
    expect(doc.dispatchOrderId).toBeNull();
    expect(doc.borzoOrderId).toBeNull();
    expect(doc.dispatchCancelPending ?? null).toBeNull();
    expect(doc.dispatchPendingCancel).toMatchObject({
      provider: "borzo",
      providerOrderId: "55001122",
      state: "confirmed",
      providerCanCancel: true,
      confirmedBy: "provider_cancel",
    });
    expect(doc.dispatchReleasedBindings).toEqual([
      expect.objectContaining({ provider: "borzo", providerOrderId: "55001122" }),
    ]);
  });

  it("treats an explicit 'already canceled' refusal from Borzo as a successful cancel", async () => {
    seedBorzoOrder("ord_brz_already_msg");
    fetchHandler = () =>
      okJson(
        {
          is_successful: false,
          errors: ["order_cannot_be_canceled"],
          error_description: "Order is already canceled",
        },
        400
      );

    const res = await dispatchCancel({ orderId: "ord_brz_already_msg", staffName: "Ops" });
    expect(res.providerCancel).toBe("confirmed");
    expect(docOf("ord_brz_already_msg").deliveryStatus).toBe("rider_cancelled");
    expect(cancelCalls()).toHaveLength(1);
  });

  it("treats a returned order with status 'canceled' as already cancelled", async () => {
    seedBorzoOrder("ord_brz_already_status");
    fetchHandler = () =>
      okJson(
        {
          is_successful: false,
          errors: ["order_cannot_be_canceled"],
          order: { order_id: 55001122, status: "canceled" },
        },
        400
      );

    const res = await dispatchCancel({ orderId: "ord_brz_already_status", staffName: "Ops" });
    expect(res.providerCancel).toBe("confirmed");
    expect(docOf("ord_brz_already_status").dispatchProvider).toBeNull();
  });

  it("does NOT treat a generic order_cannot_be_canceled (courier may have visited) as cancelled", async () => {
    seedBorzoOrder("ord_brz_cannot_cancel");
    fetchHandler = () =>
      okJson(
        {
          is_successful: false,
          errors: ["order_cannot_be_canceled"],
          error_description: "Order cannot be canceled.",
        },
        400
      );

    await expect(
      dispatchCancel({ orderId: "ord_brz_cannot_cancel", staffName: "Ops" })
    ).rejects.toThrow(/order_cannot_be_canceled/);

    const doc = docOf("ord_brz_cannot_cancel");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.dispatchOrderId).toBe("55001122");
    expect(doc.dispatchProvider).toBe("borzo");
    expect(doc.dispatchCancelPending ?? null).toBeNull();
  });

  it("transient remote cancel failure (HTTP 500) keeps the local binding, releases the guard, and allows retry (Shadowfax parity)", async () => {
    seedBorzoOrder("ord_brz_500_cancel");
    fetchHandler = () => okJson({ is_successful: false, errors: ["unexpected_error"] }, 500);

    await expect(
      dispatchCancel({ orderId: "ord_brz_500_cancel", staffName: "Ops" })
    ).rejects.toMatchObject({ kind: "transient" });

    const failedDoc = docOf("ord_brz_500_cancel");
    expect(failedDoc.deliveryStatus).toBe("dispatched");
    expect(failedDoc.dispatchStatus).toBe("dispatched");
    expect(failedDoc.dispatchOrderId).toBe("55001122");
    expect(failedDoc.borzoOrderId).toBe("55001122");
    expect(failedDoc.dispatchProvider).toBe("borzo");
    expect(failedDoc.dispatchCancelPending ?? null).toBeNull();

    fetchHandler = () => okJson(cancelSuccessBody());
    const retry = await dispatchCancel({ orderId: "ord_brz_500_cancel", staffName: "Ops" });
    expect(retry.providerCancel).toBe("confirmed");
    expect(cancelCalls()).toHaveLength(2);
  });

  it("network/timeout failure during remote cancel leaves no half-released order", async () => {
    seedBorzoOrder("ord_brz_net_cancel");
    fetchHandler = () => {
      throw new TypeError("fetch failed");
    };

    await expect(
      dispatchCancel({ orderId: "ord_brz_net_cancel", staffName: "Ops" })
    ).rejects.toThrow();

    const doc = docOf("ord_brz_net_cancel");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.dispatchOrderId).toBe("55001122");
    expect(doc.dispatchProvider).toBe("borzo");
    expect(doc.dispatchCancelPending ?? null).toBeNull();
  });

  it("ambiguous 2xx (order still active or missing is_successful) is NOT confirmed and keeps the local binding", async () => {
    for (const [id, body] of [
      ["ord_brz_ambig_active", { is_successful: true, order: { order_id: 55001122, status: "active" } }],
      ["ord_brz_ambig_empty", {}],
    ] as const) {
      seedBorzoOrder(id);
      fetchHandler = () => okJson(body);

      await expect(dispatchCancel({ orderId: id, staffName: "Ops" })).rejects.toMatchObject({
        code: "PROVIDER_CANCEL_UNCONFIRMED",
      });
      expect(docOf(id).deliveryStatus).toBe("dispatched");
      expect(docOf(id).dispatchOrderId).toBe("55001122");
      expect(docOf(id).dispatchCancelPending ?? null).toBeNull();
    }
  });

  it("persists remoteCancelled on finalize failure and retries WITHOUT calling Borzo a second time", async () => {
    seedBorzoOrder("ord_brz_finalize_fail");
    fetchHandler = () => okJson(cancelSuccessBody());
    // Tx1 = guard set (ok), Tx2 = mark remoteCancelled (ok), Tx3 = finalize (throws).
    const runTx = mockDb.runTransaction as any;
    runTx.mockImplementationOnce(defaultRunTxImpl);
    runTx.mockImplementationOnce(defaultRunTxImpl);
    runTx.mockImplementationOnce(async () => {
      throw new Error("simulated finalize transaction failure");
    });

    await expect(
      dispatchCancel({ orderId: "ord_brz_finalize_fail", staffName: "Ops" })
    ).rejects.toThrow(/simulated finalize transaction failure/);

    expect(docOf("ord_brz_finalize_fail").dispatchCancelPending).toMatchObject({
      provider: "borzo",
      providerOrderId: "55001122",
      remoteCancelled: true,
    });
    expect(cancelCalls()).toHaveLength(1);

    const retry = await dispatchCancel({ orderId: "ord_brz_finalize_fail", staffName: "Ops" });
    expect(retry.providerCancel).toBe("confirmed");
    expect(cancelCalls()).toHaveLength(1);
    expect(docOf("ord_brz_finalize_fail").dispatchCancelPending ?? null).toBeNull();
  });

  it("serializes concurrent Borzo cancels with 409 DISPATCH_CANCEL_IN_PROGRESS on a fresh borzo guard", async () => {
    seedBorzoOrder("ord_brz_concurrent_guard", {
      dispatchCancelPending: {
        provider: "borzo",
        providerOrderId: "55001122",
        startedAtMs: Date.now(),
      },
    });

    await expect(
      dispatchCancel({ orderId: "ord_brz_concurrent_guard", staffName: "Ops" })
    ).rejects.toMatchObject({ statusCode: 409, code: "DISPATCH_CANCEL_IN_PROGRESS" });
    expect(cancelCalls()).toHaveLength(0);
    expect(docOf("ord_brz_concurrent_guard").dispatchOrderId).toBe("55001122");
  });

  it("NEVER calls remote Borzo cancel for missing id, in-house assignment, mock id, or delivered order", async () => {
    // 1. Missing Borzo providerOrderId (still an active dispatch claim).
    seedBorzoOrder("ord_brz_no_id", {
      dispatchOrderId: undefined,
      borzoOrderId: undefined,
    });
    const rNoId = await dispatchCancel({ orderId: "ord_brz_no_id", staffName: "Ops" });
    expect(rNoId.providerCancel).toBe("manual-required");

    // 2. In-house (`manual_branch_terminal`) assignment carrying a numeric id.
    seedBorzoOrder("ord_brz_in_house", {
      dispatchType: "manual_branch_terminal",
      dispatchedBy: "manual_branch_terminal",
    });
    const rInHouse = await dispatchCancel({ orderId: "ord_brz_in_house", staffName: "Ops" });
    expect(rInHouse.providerCancel).toBe("manual-required");

    // 3. Non-numeric mock/manual-paste Borzo id — never a Borzo API integer order_id.
    seedBorzoOrder("ord_brz_mock_id", { dispatchOrderId: "BRZ-ORD-7", borzoOrderId: "BRZ-ORD-7" });
    const rMock = await dispatchCancel({ orderId: "ord_brz_mock_id", staffName: "Ops" });
    expect(rMock.providerCancel).toBe("manual-required");

    // 4. Delivered order stays locked upfront and makes zero provider calls.
    seedBorzoOrder("ord_brz_delivered_lock", {
      deliveryStatus: "delivered",
      status: { code: "DELIVERED", kind: "completed", terminal: true },
    });
    await expect(
      dispatchCancel({ orderId: "ord_brz_delivered_lock", staffName: "Ops" })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(cancelCalls()).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  it("remote-cancels Borzo on the cleanupOnly lane when the order is already CANCELLED with a live numeric booking", async () => {
    seedBorzoOrder("ord_brz_already_cancelled_order", { status: "CANCELLED" });
    fetchHandler = () => okJson(cancelSuccessBody());

    const rCancelled = await dispatchCancel({
      orderId: "ord_brz_already_cancelled_order",
      staffName: "Ops",
    });
    expect(rCancelled.providerCancel).toBe("confirmed");
    expect(docOf("ord_brz_already_cancelled_order").status).toBe("CANCELLED");
    expect(cancelCalls()).toHaveLength(1);
  });
});

describe("Borzo poller terminal non-regression on documented payloads", () => {
  it("converges to delivered from points[].delivery.status finished with finish_datetime clock", async () => {
    const finishIso = new Date(Date.now() - 8 * 60 * 1000).toISOString();
    seedBorzoOrder("ord_brz_poll_finished_points", { deliveryStatus: "in_transit" });
    fetchHandler = (url) => {
      expect(url).toContain("/api/business/1.8/orders?order_id=55001122");
      return okJson({
        is_successful: true,
        orders: [
          {
            order_id: 55001122,
            status: "active",
            finish_datetime: finishIso,
            points: [
              { point_id: 1, delivery: null },
              {
                point_id: 2,
                delivery: { status: "finished" },
              },
            ],
          },
        ],
      });
    };

    const res = await pollActiveBorzoOrdersWorker();
    expect(res.updatedCount).toBe(1);
    expect(docOf("ord_brz_poll_finished_points").deliveryStatus).toBe("delivered");
    expect(docOf("ord_brz_poll_finished_points").lastProviderEventAtMs).toBe(Date.parse(finishIso));
    expect(cancelCalls()).toHaveLength(0);
  });

  it("never regresses a locally terminal/cancelled order when points still report parcel_picked_up", async () => {
    seedBorzoOrder("ord_brz_terminal_no_regress", {
      deliveryStatus: "in_transit",
      status: { code: "CANCELLED", kind: "cancelled", terminal: true },
    });
    fetchHandler = () =>
      okJson({
        is_successful: true,
        orders: [
          {
            order_id: 55001122,
            status: "active",
            points: [
              { point_id: 1, delivery: null },
              { point_id: 2, delivery: { status: "parcel_picked_up" } },
            ],
          },
        ],
      });

    const res = await pollActiveBorzoOrdersWorker();
    // The poller may pull the provider snapshot before re-checking terminal
    // state inside the transaction, but it must NEVER write/mutate local state.
    expect(res.updatedCount).toBe(0);
    expect(cancelCalls()).toHaveLength(0);
    const after = docOf("ord_brz_terminal_no_regress");
    expect(after.deliveryStatus).toBe("in_transit");
    expect(after.status).toEqual({ code: "CANCELLED", kind: "cancelled", terminal: true });
    expect(after.borzoLastPulledStatus).toBeUndefined();
  });
});
