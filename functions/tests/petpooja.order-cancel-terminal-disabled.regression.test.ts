import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";

/**
 * Regression: POS-cancel terminal guard + disabled-bridge intent write.
 *
 * Defect 1 (idempotency/terminal): `manual_required` is in TERMINAL_STATUSES
 * (vendor ack could not prove which ticket closed; staff paged to cancel by
 * hand) but claimCancelAttempt never checked it — a funnel replay re-POSTed
 * the cancel to Petpooja and could overwrite the human-handoff state.
 *
 * Defect 2 (lease/backoff ordering): the PETPOOJA_ENABLED=false path did a
 * plain read-modify-write of intentPatch, which nulls petpoojaCancelClaimedAt
 * (clobbering a live `processing` lease) and wipes a `pending_retry` backoff
 * schedule. The intent write must be transactional and preserve both.
 */

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { enabled: true };
  const makeRef = (path: string, id: string): any => ({
    id,
    __path: path,
    get: vi.fn(async () => ({
      id,
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      ref: makeRef(path, id),
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
    }),
    update: vi.fn(async (data: any) => {
      if (savedDocs[path] === undefined) throw new Error(`No document to update: ${path}`);
      savedDocs[path] = { ...savedDocs[path], ...data };
    }),
  });
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .filter((k) => (op === "==" ? savedDocs[k]?.[field] === value : false))
              .slice(0, n)
              .map((k) => {
                const id = k.slice(col.length + 1);
                return { id, exists: true, data: () => savedDocs[k], ref: makeRef(k, id) };
              });
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };
  return { savedDocs, state, mockDb };
});

const { savedDocs, state, mockDb } = h;

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ms };
  return {
    default: { firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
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
  dispatchFCM: vi.fn(async () => true),
}));
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err_test") };
});

import { requestPetpoojaOrderCancel } from "../src/modules/petpooja/orderCancel";

const originalFetch = globalThis.fetch;
let fetchCalls = 0;
const json = (data: any, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

beforeAll(() => {
  globalThis.fetch = vi.fn(async () =>
    json({ success: "1", message: "Order status updated successfully.", orderID: "POS-9911", status: "-1" })
  ) as any;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});
beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  fetchCalls = 0;
  (globalThis.fetch as any).mockClear();
  state.enabled = true;
  savedDocs["branches/b1"] = { id: "b1", petpoojaStoreId: "31z58ciw0h" };
});

void fetchCalls;

function seedCancelled(id: string, extra: Record<string, any>) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "b1",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    petpoojaOrderId: "POS-9911",
    ...extra,
  };
}
const orderOf = (id: string) => savedDocs[`orders/${id}`];

describe("POS cancel replay against a terminal manual_required row", () => {
  it("sends nothing and keeps the human handoff", async () => {
    seedCancelled("ord_mr", { petpoojaCancelStatus: "manual_required" });

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_mr", requestedBy: "customer:c1" });

    expect(outcome).toBe("manual_required");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(orderOf("ord_mr").petpoojaCancelStatus).toBe("manual_required");
  });
});

describe("disabled bridge intent recording", () => {
  it("preserves a live processing lease", async () => {
    const claimedAt = Date.now();
    seedCancelled("ord_live", {
      petpoojaCancelStatus: "processing",
      petpoojaCancelClaimedAt: claimedAt,
      petpoojaCancelAttemptCount: 2,
    });
    state.enabled = false;

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_live" })).toBe("disabled");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(orderOf("ord_live").petpoojaCancelStatus).toBe("processing");
    expect(orderOf("ord_live").petpoojaCancelClaimedAt).toBe(claimedAt);
  });

  it("preserves a pending_retry backoff schedule and reason class", async () => {
    const nextRetryAt = Date.now() + 20 * 60 * 1000;
    seedCancelled("ord_retry", {
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: nextRetryAt,
      petpoojaCancelReasonClass: "staff_cancelled",
    });
    state.enabled = false;

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_retry" })).toBe("disabled");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(orderOf("ord_retry").petpoojaCancelStatus).toBe("pending_retry");
    expect(orderOf("ord_retry").petpoojaCancelNextRetryAtMs).toBe(nextRetryAt);
    expect(orderOf("ord_retry").petpoojaCancelReasonClass).toBe("staff_cancelled");
  });

  it("still records the intent for a fresh cancelled order", async () => {
    seedCancelled("ord_fresh", {});
    state.enabled = false;

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_fresh" })).toBe("disabled");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(orderOf("ord_fresh").petpoojaCancelStatus).toBe("pending");
  });
});
