import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W1-R6-F5 — `orderBy` silently excludes documents missing that field.
 *
 * Both Petpooja workers scan a status lane with an ORDERED query
 * (`petpooja.scheduler`: `orderBy("createdAt","asc")` over `pending_retry`;
 * `posPendingAlerts`: `orderBy("createdAt","desc")` per status). Firestore
 * omits every document that does not carry the ordered field, so a legacy or
 * hand-written row with no `createdAt` was unreachable FOREVER:
 *   - the KOT retry worker never retried it (and its comment falsely claimed
 *     such rows were "the oldest by construction — always inside the first
 *     pages"), and
 *   - the POS-pending alert worker never paged staff about it.
 *
 * This suite seeds exactly those rows on a datastore double that reproduces the
 * exclusion, and pins the dedicated bounded `__name__` sweep that now collects
 * them into the same lanes.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        id,
        exists: savedDocs[path] !== undefined,
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
  };

  const query = (
    col: string,
    filters: Array<{ field: string; value: any }>,
    order: { field: string; dir: "asc" | "desc" } | null,
    cursorId: string | null,
    limitCount: number | null
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], order, cursorId, limitCount),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
      query(col, filters, { field, dir }, cursorId, limitCount),
    startAfter: (doc: any) =>
      query(
        col,
        filters,
        order,
        typeof doc === "string" ? doc : doc?.id,
        limitCount
      ),
    limit: (n: number) => query(col, filters, order, cursorId, n),
    get: async () => {
      let rows = Object.entries(savedDocs)
        .filter(([p]) => p.startsWith(`${col}/`))
        .map(([p, data]) => ({
          id: p.slice(col.length + 1),
          data,
          ref: docRef(col, p.slice(col.length + 1)),
        }))
        .filter((row) => filters.every((f) => row.data[f.field] === f.value));
      if (order && order.field !== "__name__") {
        // FIRESTORE SEMANTICS: a doc without the ordered field is not indexed
        // for that order and is therefore ABSENT from the result set.
        rows = rows.filter(
          (row) => row.data[order.field] !== undefined && row.data[order.field] !== null
        );
        rows = rows.sort((a, b) => {
          const va = a.data[order.field]?.toMillis?.() ?? a.data[order.field] ?? 0;
          const vb = b.data[order.field]?.toMillis?.() ?? b.data[order.field] ?? 0;
          return order.dir === "desc" ? vb - va : va - vb;
        });
      } else if (order) {
        rows = rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      if (cursorId) {
        const at = rows.findIndex((r) => r.id === cursorId);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
      return {
        docs: rows.map((r) => ({ ...r, data: () => r.data })),
        empty: rows.length === 0,
      };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) =>
        query(col, [{ field, value }], null, null, null),
    }),
    runTransaction: async (fn: any) => {
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      };
      return fn(tx);
    },
  };

  return { savedDocs, mockDb };
});
const { savedDocs, mockDb } = h;

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/core/firebase", () => ({ db: h.mockDb }));
vi.mock("../src/modules/petpooja/client", () => ({ isPetpoojaEnabled: () => true }));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err") };
});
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
import {
  posPendingAlertsWorker,
  POS_PENDING_ALERT_MS,
} from "../src/modules/petpooja/posPendingAlerts";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";

const MINUTE = 60_000;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  vi.mocked(pushOrderToPetpooja).mockReset();
  vi.mocked(pushOrderToPetpooja).mockResolvedValue(true as never);
  vi.mocked(dispatchFCM).mockClear();
  vi.mocked(dispatchFCM).mockResolvedValue(true as never);
});

describe("W16-R6-F2 — mirror-only POS status rows are not invisible", () => {
  it("retries a row whose only spelling is petpoojaSyncStatus (with createdAt) exactly once", async () => {
    // `petpoojaStatus` is canonical but legacy/partial rows carry only the
    // mirror. The ordered scan reads only the canonical field, so this row is
    // reachable just through the mirror sweep.
    savedDocs["orders/ord_mirror_only"] = {
      id: "ord_mirror_only",
      paymentChannel: "cash",
      branchId: "branch_legacy",
      status: "pending",
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      createdAt: 2_000,
    };

    const tick = await retryPendingPetpoojaOrdersWorker();

    expect(vi.mocked(pushOrderToPetpooja).mock.calls.map((c) => c[0])).toEqual([
      "ord_mirror_only",
    ]);
    expect(tick.retriedCount).toBe(1);
    // The claim repairs the canonical spelling and keeps the mirror in step.
    expect(savedDocs["orders/ord_mirror_only"].petpoojaStatus).toBe("processing");
    expect(savedDocs["orders/ord_mirror_only"].petpoojaSyncStatus).toBe("processing");
  });

  it("processes a row carrying BOTH spellings exactly once", async () => {
    savedDocs["orders/ord_both_spellings"] = {
      id: "ord_both_spellings",
      paymentChannel: "cash",
      branchId: "branch_legacy",
      status: "pending",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      // No createdAt: the canonical sweep and the mirror sweep both return it.
    };

    const tick = await retryPendingPetpoojaOrdersWorker();

    expect(vi.mocked(pushOrderToPetpooja)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pushOrderToPetpooja).mock.calls[0][0]).toBe("ord_both_spellings");
    expect(tick.retriedCount).toBe(1);
  });
});

describe("W1-R6-F5 — KOT retry worker reaches a pending_retry row without createdAt", () => {
  it("claims and pushes a timestamp-less pending_retry order (ordered scan omits it)", async () => {
    // Firestore would never return this row from orderBy("createdAt").
    savedDocs["orders/ord_legacy_no_ts"] = {
      id: "ord_legacy_no_ts",
      paymentChannel: "cash",
      branchId: "branch_legacy",
      status: "pending",
      petpoojaStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      // deliberately NO createdAt
    };
    // A normal sibling proves the ordered scan still works alongside the sweep.
    savedDocs["orders/ord_with_ts"] = {
      id: "ord_with_ts",
      paymentChannel: "cash",
      branchId: "branch_legacy",
      status: "pending",
      petpoojaStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      createdAt: 1_000,
    };

    const tick = await retryPendingPetpoojaOrdersWorker();

    const pushed = vi.mocked(pushOrderToPetpooja).mock.calls.map((c) => c[0]);
    expect(pushed).toContain("ord_legacy_no_ts");
    expect(pushed).toContain("ord_with_ts");
    expect(tick.retriedCount).toBe(2);
  });

  it("never dead-letters the timestamp-less row just because it was invisible before", async () => {
    savedDocs["orders/ord_legacy_over_budget"] = {
      id: "ord_legacy_over_budget",
      paymentChannel: "cash",
      branchId: "branch_legacy",
      status: "pending",
      petpoojaStatus: "pending_retry",
      petpoojaRetryCount: 99,
      petpoojaNextRetryAtMs: null,
    };

    await retryPendingPetpoojaOrdersWorker();

    // The sweep hands it to the SAME dead-letter lane as any other row.
    const doc = savedDocs["orders/ord_legacy_over_budget"];
    expect(doc.petpoojaStatus).toBe("failed");
    expect(doc.kotSyncFailed).toBe(true);
    expect(vi.mocked(pushOrderToPetpooja).mock.calls).toHaveLength(0);
  });
});

describe("W1-R6-F5 — POS-pending alert worker reaches a row without createdAt", () => {
  it("alerts staff for a paid, POS-pending order the newest-first scan cannot return", async () => {
    const now = Date.now();
    savedDocs["orders/ord_no_ts_alert"] = {
      id: "ord_no_ts_alert",
      branchId: "branch_alert",
      shortCode: "BUR-NOTS",
      paymentStatus: "completed",
      // 3 minutes old: past the 2-minute threshold, before the 5-minute
      // escalation — exactly one 2m branch alert is owed.
      payment: { status: "completed", verifiedAt: now - (POS_PENDING_ALERT_MS + MINUTE) },
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaAcceptedNoId: true,
      // deliberately NO createdAt
    };

    const res = await posPendingAlertsWorker();

    expect(res.alerts2m).toBe(1);
    const alerts = vi
      .mocked(dispatchFCM)
      .mock.calls.map((c) => c[0] as any)
      .filter((m) => m?.data?.orderId === "ord_no_ts_alert");
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(alerts[0].topic).toBe("branch_branch_alert_orders");
    expect(savedDocs["orders/ord_no_ts_alert"].posPendingAlert2mAt).toBeTruthy();
  });

  it("still alerts a timestamped order normally (no regression)", async () => {
    const now = Date.now();
    savedDocs["orders/ord_ts_alert"] = {
      id: "ord_ts_alert",
      branchId: "branch_alert",
      shortCode: "BUR-TS",
      paymentStatus: "completed",
      payment: { status: "completed", verifiedAt: now - POS_PENDING_ALERT_MS - MINUTE },
      createdAt: new Date(now - 10 * MINUTE),
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaAcceptedNoId: true,
    };

    const res = await posPendingAlertsWorker();

    expect(res.alerts2m).toBe(1);
    expect(
      vi
        .mocked(dispatchFCM)
        .mock.calls.map((c) => (c[0] as any)?.data?.orderId)
        .filter((id) => id === "ord_ts_alert")
    ).toHaveLength(1);
  });
});
