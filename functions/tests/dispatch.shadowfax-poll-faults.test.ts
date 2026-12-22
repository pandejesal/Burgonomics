import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

const { mockDb, savedDocs, failSetOrderIds } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const failSetOrderIds = new Map<string, any>();

  const makeSnap = (path: string, id: string) => ({
    id,
    exists: savedDocs[path] !== undefined,
    data: () => savedDocs[path],
    ref: {
      id,
      get: vi.fn(async () => makeSnap(path, id)),
      set: vi.fn(async (data: any, opts?: any) => {
        if (path.startsWith("orders/") && failSetOrderIds.has(id)) {
          throw failSetOrderIds.get(id);
        }
        savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...data } : data;
      }),
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeSnap(`${col}/${id}`, id),
      where: () => ({
        limit: () => ({
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .map((k) => makeSnap(k, k.slice(col.length + 1)));
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, failSetOrderIds };
});

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "snap_sfx_poll"),
}));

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

import { captureErrorSnapshot } from "../src/core/errors";
import { pollActiveShadowfaxOrdersWorker } from "../src/modules/dispatch/shadowfax.reconcile";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const originalFetch = globalThis.fetch;
let fetchHandler: ((url: string) => Response) | null = null;
let savedConfig: any;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any) => {
    if (fetchHandler) return fetchHandler(String(url));
    return okJson({ message: "not found" }, 404);
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  failSetOrderIds.clear();
  fetchHandler = null;
  vi.mocked(captureErrorSnapshot).mockClear();
  savedConfig = { shadowfax: { ...config.shadowfax }, mock: { ...config.mock } };
  config.shadowfax.apiKey = "your_api_token";
  config.shadowfax.baseUrl = "https://hlbackend.staging.shadowfax.in";
  config.shadowfax.clientCode = "merchant001";
  config.mock.shadowfaxDispatch = false;
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  config.shadowfax = { ...savedConfig.shadowfax };
  config.mock = { ...savedConfig.mock };
  errorSpy.mockRestore();
});

function seedOrder(id: string, providerOrderId: string) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_1",
    dispatchProvider: "shadowfax",
    dispatchOrderId: providerOrderId,
    shadowfaxOrderId: providerOrderId,
    deliveryStatus: "dispatched",
    updatedAt: { toMillis: () => Date.now() - 40 * 60 * 1000 },
  };
}

describe("Shadowfax poll rejected-promise accounting and alerting", () => {
  it("one rejection + one success -> failedCount=1, polledCount=1, error logged, no tick-wide snapshot", async () => {
    seedOrder("ord_fail", "1001");
    seedOrder("ord_ok", "1002");

    failSetOrderIds.set("ord_fail", Object.assign(new Error("UNAVAILABLE"), { code: 14 }));

    fetchHandler = (url) => {
      if (url.includes("/1001/")) return okJson({ detail: "boom" }, 500);
      return okJson({
        message: "ok",
        data: { client_code: "merchant001", status: "ALLOTTED", sfx_order_id: 1002 },
      });
    };

    const res: any = await pollActiveShadowfaxOrdersWorker();

    expect(res.failedCount).toBe(1);
    expect(res.polledCount).toBe(1);
    expect(res.updatedCount).toBe(1);

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/ord_fail/);
    expect(errorLogs).toMatch(/\(code 14\)/);
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
  });

  it("all items reject with permanent code 9 -> raises exactly one high-severity snapshot", async () => {
    seedOrder("ord_p1", "2001");
    seedOrder("ord_p2", "2002");

    const code9 = Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 });
    failSetOrderIds.set("ord_p1", code9);
    failSetOrderIds.set("ord_p2", code9);

    fetchHandler = () => okJson({ detail: "boom" }, 500);

    const res: any = await pollActiveShadowfaxOrdersWorker();

    expect(res.failedCount).toBe(2);
    expect(res.polledCount).toBe(0);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureErrorSnapshot).mock.calls[0][0]).toMatchObject({
      severity: "high",
      source: "dispatch",
    });
  });

  it("a provider 500 that lands after the order was delivered must not park or overwrite it", async () => {
    seedOrder("ord_delivered_race", "3001");
    fetchHandler = (url) => {
      if (url.includes("/3001/")) {
        savedDocs["orders/ord_delivered_race"].deliveryStatus = "delivered";
        return okJson({ detail: "boom" }, 500);
      }
      return okJson({ message: "not found" }, 404);
    };

    const res: any = await pollActiveShadowfaxOrdersWorker();

    expect(res.parkedCount).toBe(0);
    const doc = savedDocs["orders/ord_delivered_race"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.shadowfaxPollCount).toBeUndefined();
    expect(doc.shadowfaxLastPollError).toBeUndefined();
  });

  it("a provider 500 after a rider_cancelled/needsRebook wind-down must not overwrite or re-park it", async () => {
    seedOrder("ord_rc_race", "3004");
    fetchHandler = (url) => {
      if (url.includes("/3004/")) {
        savedDocs["orders/ord_rc_race"] = {
          ...savedDocs["orders/ord_rc_race"],
          deliveryStatus: "rider_cancelled",
          needsRebook: true,
          rebookTrigger: "carrier_cancelled",
        };
        return okJson({ detail: "boom" }, 500);
      }
      return okJson({ message: "not found" }, 404);
    };

    const res: any = await pollActiveShadowfaxOrdersWorker();

    expect(res.parkedCount).toBe(0);
    const doc = savedDocs["orders/ord_rc_race"];
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.rebookTrigger).toBe("carrier_cancelled");
    expect(doc.shadowfaxPollCount).toBeUndefined();
    expect(doc.shadowfaxLastPollError).toBeUndefined();
  });

  it("a provider 500 after a rebook must not increment the dead-letter on the new booking", async () => {
    seedOrder("ord_rebook_race", "3002");
    fetchHandler = (url) => {
      if (url.includes("/3002/")) {
        savedDocs["orders/ord_rebook_race"] = {
          ...savedDocs["orders/ord_rebook_race"],
          dispatchProvider: "borzo",
          dispatchOrderId: "BZ-NEW-9",
          shadowfaxOrderId: "BZ-NEW-9",
        };
        return okJson({ detail: "boom" }, 500);
      }
      return okJson({ message: "not found" }, 404);
    };

    const res: any = await pollActiveShadowfaxOrdersWorker();

    expect(res.parkedCount).toBe(0);
    const doc = savedDocs["orders/ord_rebook_race"];
    expect(doc.dispatchProvider).toBe("borzo");
    expect(doc.shadowfaxPollCount).toBeUndefined();
    expect(doc.shadowfaxLastPollError).toBeUndefined();
  });

  it("a local Firestore fault is a failed tick but not a provider-dark poll", async () => {
    seedOrder("ord_local_fault", "3003");
    // The provider call succeeds; OUR write fails with a local code. That must
    // not increment the provider-dark counter or park the healthy booking.
    failSetOrderIds.set("ord_local_fault", Object.assign(new Error("LOCAL_DENIED"), { code: 9 }));
    fetchHandler = () => okJson({ message: "ok", data: { status: "ALLOTTED" } });

    const res: any = await pollActiveShadowfaxOrdersWorker();

    expect(res.failedCount).toBe(1);
    const doc = savedDocs["orders/ord_local_fault"];
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.shadowfaxPollCount).toBeUndefined();
    expect(doc.shadowfaxLastPollError).toBeUndefined();
  });
});
