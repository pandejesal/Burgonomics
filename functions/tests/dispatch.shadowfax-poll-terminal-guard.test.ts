import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * Regression: Shadowfax poll must never overwrite a parked/terminal order,
 * and a poll-observed CANCELLED must only park/stamp/update when containment
 * actually applied to the still-owned booking.
 */

const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { fcmCalls: [] as any[], snapshots: [] as any[] };
  const write = (path: string, data: any, merge?: boolean) => {
    savedDocs[path] = merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
  };
  const makeSnap = (path: string, id: string) => ({
    id,
    exists: savedDocs[path] !== undefined,
    data: () => savedDocs[path],
    set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
    ref: {
      id,
      get: vi.fn(async () => makeSnap(path, id)),
      set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
    },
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
  ) => ({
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
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, state };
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snap: any) => {
      state.snapshots.push(snap);
      return "err_test_snapshot";
    }),
  };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async (params: any) => {
    state.fcmCalls.push(params);
    return true;
  }),
}));

import {
  buildShadowfaxPollPatch,
  pollActiveShadowfaxOrdersWorker,
} from "../src/modules/dispatch/shadowfax.reconcile";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const originalFetch = globalThis.fetch;
let fetchHandler: ((url: string, init: any) => Response) | null = null;
let savedCfg: any;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    if (fetchHandler) return fetchHandler(String(url), init);
    return okJson({ message: "no fetch handler" }, 404);
  }) as any;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});
beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  state.fcmCalls.length = 0;
  state.snapshots.length = 0;
  fetchHandler = null;
  savedCfg = { shadowfax: { ...config.shadowfax }, mock: { ...config.mock } };
  config.shadowfax.apiKey = "your_api_token";
  config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
  config.shadowfax.clientCode = "merchant001";
  config.mock.shadowfaxDispatch = false;
});
afterEach(() => {
  config.shadowfax = savedCfg.shadowfax;
  config.mock = savedCfg.mock;
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "branch_ahmedabad_1",
    deliveryStatus: "dispatched",
    dispatchProvider: "shadowfax",
    dispatchOrderId: "21030620",
    shadowfaxOrderId: "21030620",
    updatedAt: { toMillis: () => Date.now() - 40 * 60 * 1000 },
    ...extra,
  };
}
function pullBody(status: string) {
  return {
    message: "ok",
    data: {
      client_code: "merchant001",
      status,
      sfx_order_id: 21030620,
      cancel_reason: 5,
      cancel_reason_text: "Operational Issue with order",
    },
  };
}
const docOf = (id: string) => savedDocs[`orders/${id}`];
const parks = () => Object.keys(savedDocs).filter((k) => k.startsWith("unmatched_dispatch_events/"));

describe("Shadowfax poll terminal/needs_review guard", () => {
  it("buildShadowfaxPollPatch returns null for parked, cancelled and terminal-status orders", () => {
    const ts = "MOCK_TIMESTAMP";
    expect(buildShadowfaxPollPatch({ deliveryStatus: "needs_review" }, { status: "DELIVERED" }, ts)).toBeNull();
    expect(buildShadowfaxPollPatch({ deliveryStatus: "needs_review" }, { status: "DISPATCHED" }, ts)).toBeNull();
    expect(buildShadowfaxPollPatch({ deliveryStatus: "cancelled" }, { status: "DISPATCHED" }, ts)).toBeNull();
    expect(
      buildShadowfaxPollPatch(
        { deliveryStatus: "dispatched", status: { code: "DELIVERED", terminal: true, kind: "completed" } },
        { status: "DISPATCHED" },
        ts
      )
    ).toBeNull();
    // Sanity: a live order still gets a patch.
    expect(buildShadowfaxPollPatch({ deliveryStatus: "dispatched" }, { status: "DISPATCHED" }, ts)).not.toBeNull();
  });

  it("buildShadowfaxPollPatch refuses rider_cancelled, needsRebook, needs_reconciliation, and code-only/bare-string terminal statuses", () => {
    const ts = "MOCK_TIMESTAMP";
    const blocked = [
      { deliveryStatus: "rider_cancelled" },
      { deliveryStatus: "rider_cancelled", needsRebook: true },
      { deliveryStatus: "dispatched", needsRebook: true },
      { deliveryStatus: "dispatched", dispatchStatus: "needs_reconciliation" },
      { deliveryStatus: "dispatched", status: { code: "CANCELLED" } },
      { deliveryStatus: "dispatched", status: { code: "canceled" } },
      { deliveryStatus: "dispatched", status: "CANCELLED" },
      { deliveryStatus: "dispatched", status: "cancelled" },
      { deliveryStatus: "dispatched", status: { terminal: true } },
      { deliveryStatus: "dispatched", status: { kind: "cancelled" } },
      { deliveryStatus: "dispatched", status: { code: "COMPLETED" } },
      { deliveryStatus: "dispatched", status: "delivered" },
    ];
    for (const current of blocked) {
      expect(buildShadowfaxPollPatch(current, { status: "DISPATCHED" }, ts)).toBeNull();
      expect(buildShadowfaxPollPatch(current, { status: "DELIVERED" }, ts)).toBeNull();
    }
  });

  it("mid-flight rider_cancelled/needsRebook wind-down wins over a DELIVERED pull (no overwrite, no delivered flip)", async () => {
    seedOrder("ord_rider_cancel_race");
    fetchHandler = () => {
      // Auto-rebook wind-down lands while the pull is in flight.
      savedDocs["orders/ord_rider_cancel_race"] = {
        ...savedDocs["orders/ord_rider_cancel_race"],
        deliveryStatus: "rider_cancelled",
        needsRebook: true,
        rebookTrigger: "carrier_cancelled",
        status: {
          code: "RIDER_CANCELLED",
          label: "Rider cancelled — rebook required",
          kind: "in_progress",
          terminal: false,
        },
      };
      return okJson(pullBody("DELIVERED"));
    };

    const res = await pollActiveShadowfaxOrdersWorker();

    expect(res.updatedCount).toBe(0);
    const doc = docOf("ord_rider_cancel_race");
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.rebookTrigger).toBe("carrier_cancelled");
    expect(doc.status?.code).toBe("RIDER_CANCELLED");
    expect(doc.deliveredAt).toBeUndefined();
    expect(doc.shadowfaxPollCount).toBeUndefined();
    expect(doc.shadowfaxPolledAt).toBeUndefined();
  });

  it("mid-flight code-only CANCELLED status blocks a DELIVERED pull (no overwrite, no COD settlement)", async () => {
    seedOrder("ord_code_cancel_race", {
      paymentChannel: "cash",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      cashDuePaise: 10900,
      settlementEffectiveAtMs: Date.now() - 86_400_000,
    });
    fetchHandler = () => {
      savedDocs["orders/ord_code_cancel_race"] = {
        ...savedDocs["orders/ord_code_cancel_race"],
        // Legacy code-only cancelled status without terminal:true/kind.
        status: { code: "CANCELLED" },
      };
      return okJson(pullBody("DELIVERED"));
    };

    const res = await pollActiveShadowfaxOrdersWorker();

    expect(res.updatedCount).toBe(0);
    const doc = docOf("ord_code_cancel_race");
    expect(doc.status).toEqual({ code: "CANCELLED" });
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.deliveredAt).toBeUndefined();
    expect(doc.cashCollectedPaise).toBeUndefined();
    expect(doc.paymentStatus).toBe("pending");
    expect(doc.shadowfaxPolledAt).toBeUndefined();
  });

  it("mid-flight needs_review park wins over a DELIVERED pull (no un-park, no delivered flip)", async () => {
    seedOrder("ord_parked_race");
    fetchHandler = () => {
      // Webhook containment lands while the pull is in flight.
      savedDocs["orders/ord_parked_race"] = {
        ...savedDocs["orders/ord_parked_race"],
        deliveryStatus: "needs_review",
        needsRebook: false,
        rebookTrigger: "cancellation_unverified",
      };
      return okJson(pullBody("DELIVERED"));
    };

    const res = await pollActiveShadowfaxOrdersWorker();

    expect(res.updatedCount).toBe(0);
    const doc = docOf("ord_parked_race");
    expect(doc.deliveryStatus).toBe("needs_review");
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBe("cancellation_unverified");
    expect(doc.status?.code).not.toBe("DELIVERED");
    expect(doc.deliveredAt).toBeUndefined();
  });

  it("CANCELLED pull after a mid-flight rebook: no park row, no poll stamp, not counted updated", async () => {
    seedOrder("ord_rebook_cancel_race");
    fetchHandler = () => {
      savedDocs["orders/ord_rebook_cancel_race"] = {
        ...savedDocs["orders/ord_rebook_cancel_race"],
        dispatchProvider: "borzo",
        dispatchOrderId: "BRZ-ORD-9",
        shadowfaxOrderId: "BRZ-ORD-9",
      };
      return okJson(pullBody("CANCELLED"));
    };

    const res = await pollActiveShadowfaxOrdersWorker();

    expect(res.polledCount).toBe(1);
    expect(res.updatedCount).toBe(0);
    expect(parks()).toHaveLength(0);
    expect(state.fcmCalls).toHaveLength(0);
    const doc = docOf("ord_rebook_cancel_race");
    expect(doc.dispatchProvider).toBe("borzo");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.shadowfaxPolledAt).toBeUndefined();
    expect(doc.shadowfaxLastPollError).toBeUndefined();
  });

  it("still contains + parks + updates a genuinely owned CANCELLED pull", async () => {
    seedOrder("ord_cancel_owned");
    fetchHandler = () => okJson(pullBody("CANCELLED"));

    const res = await pollActiveShadowfaxOrdersWorker();

    expect(res.updatedCount).toBe(1);
    expect(docOf("ord_cancel_owned").deliveryStatus).toBe("needs_review");
    expect(docOf("ord_cancel_owned").shadowfaxPolledAt).toBe("MOCK_TIMESTAMP");
    expect(parks()).toHaveLength(1);
    expect(state.fcmCalls).toHaveLength(1);
  });
});
