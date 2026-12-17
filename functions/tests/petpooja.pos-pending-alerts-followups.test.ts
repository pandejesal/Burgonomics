import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Follow-up regressions for `posPendingAlerts.ts`, complementing the lease /
 * read-cost / starvation / index-fault suites:
 *
 *   - PARTIAL ESCALATION (generic + dead-letter): an escalation is complete
 *     only when BOTH legs accepted. A half-delivered escalation persists only
 *     the landed leg; the next tick retries just the missing leg and never
 *     re-pages the leg that already landed.
 *   - ALL-FALSE DISPATCH: when every attempted leg fails, the marker stays
 *     unset AND a loud log + ONE deduped snapshot per order+stage is raised.
 *   - TERMINAL EXCLUSION: cancelled/delivered orders owe no ticket — no
 *     alert, no marker, and not even an expired-horizon count.
 *   - PAGE-2 DEAD-LETTER: a page of just-alerted dead-letters (escalation
 *     not yet due) must keep the scan walking so a due dead-letter escalation
 *     sitting on page 2 is still reached.
 *   - DEADLINE INTERLEAVE: page 1 dispatches before later pages/statuses are
 *     scanned; once the tick budget blows, the worker stops gracefully
 *     instead of starving the tail behind a slow scan.
 *   - PERMANENT non-index scan faults (code 7 PERMISSION_DENIED) raise a
 *     deduped snapshot without stopping the healthy statuses.
 *   - COD COHORT COPY: an unpaid cash order was "placed", not "paid" — its
 *     alert copy must not send staff hunting for a payment.
 *   - One candidate's THROWING dispatch is isolated (lease released, other
 *     candidates still alert, next tick retries).
 *   - 24h horizon: a never-alerted order crossing the horizon is counted
 *     and raised in a deduped per-status snapshot.
 */
const { mockDb, savedDocs, hooks, queryReads } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const queryReads: string[] = [];
  const hooks: { scanFailures: Map<string, any> } = { scanFailures: new Map() };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
  };

  let txChain: Promise<unknown> = Promise.resolve();

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => {
        const q = (
          filters: Array<{ field: string; value: any }>,
          order?: { field: string; dir: "asc" | "desc" },
          cursorId?: string,
          limitCount?: number
        ): any => ({
          where: (f: string, _o: string, v: any) =>
            q([...filters, { field: f, value: v }], order, cursorId, limitCount),
          orderBy: (f: string, dir: "asc" | "desc" = "asc") =>
            q(filters, { field: f, dir }, cursorId, limitCount),
          limit: (n: number) => q(filters, order, cursorId, n),
          startAfter: (doc: any) =>
            q(filters, order, typeof doc === "string" ? doc : doc?.id, limitCount),
          get: async () => {
            const statusFilter = filters.find((f) => f.field === "petpoojaStatus");
            const status = String(statusFilter?.value);
            queryReads.push(status);
            const failure = hooks.scanFailures.get(status);
            if (failure) throw failure;
            let rows = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => ({
                id: p.slice(col.length + 1),
                data,
                ref: docRef(col, p.slice(col.length + 1)),
              }))
              .filter((d) => filters.every((f) => d.data[f.field] === f.value));
            if (order) {
              rows = rows.sort((a, b) => {
                const va = a.data[order.field]?.toMillis?.() ?? a.data[order.field] ?? 0;
                const vb = b.data[order.field]?.toMillis?.() ?? b.data[order.field] ?? 0;
                return order.dir === "desc" ? vb - va : va - vb;
              });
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
        return q([{ field, value }]);
      },
    }),
    runTransaction: (fn: any) => {
      const run = txChain.then(() =>
        fn({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        })
      );
      txChain = run.catch(() => undefined);
      return run;
    },
  };

  return { mockDb, savedDocs, hooks, queryReads };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => {}),
}));
vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import * as logger from "firebase-functions/logger";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { captureErrorSnapshot } from "../src/core/errors";
import {
  POS_PENDING_ALERT_MAX_AGE_MS,
  POS_PENDING_ALERT_MS,
  POS_PENDING_ESCALATION_MS,
  posPendingAlertsWorker,
} from "../src/modules/petpooja/posPendingAlerts";

const MINUTE = 60_000;
const ESCALATED_TOPIC = "tickets_escalated";

function paidOrder(id: string, paidAgoMs: number, overrides: Record<string, any> = {}) {
  const now = Date.now();
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_b1",
    shortCode: `BUR-${id.slice(-4).toUpperCase()}`,
    paymentStatus: "completed",
    payment: { status: "completed", verifiedAt: now - paidAgoMs },
    createdAt: new Date(now - paidAgoMs),
    petpoojaStatus: "pending_retry",
    ...overrides,
  };
}

function deadLetterOrder(
  id: string,
  opts: { alertedAgoMs?: number; createdAgoMs: number; failedAgoMs?: number }
) {
  const now = Date.now();
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_b1",
    shortCode: `BUR-${id.slice(-4).toUpperCase()}`,
    paymentStatus: "completed",
    payment: { status: "completed", verifiedAt: now - 60 * MINUTE },
    createdAt: new Date(now - opts.createdAgoMs),
    petpoojaStatus: "failed",
    petpoojaSyncStatus: "failed",
    kotSyncFailed: true,
    kotSyncFailedAt: now - (opts.failedAgoMs ?? 30 * MINUTE),
    ...(opts.alertedAgoMs !== undefined
      ? { kotDeadLetterAlertAt: now - opts.alertedAgoMs }
      : {}),
  };
}

function dispatchCalls() {
  return vi.mocked(dispatchFCM).mock.calls.map((c) => c[0] as any);
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  hooks.scanFailures.clear();
  queryReads.length = 0;
  vi.mocked(dispatchFCM).mockReset();
  vi.mocked(dispatchFCM).mockResolvedValue(true);
  vi.mocked(captureErrorSnapshot).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.warn).mockClear();
});

describe("partial escalation — per-leg completion", () => {
  it("generic: branch leg landed + topic leg failed → next tick retries ONLY the topic leg", async () => {
    paidOrder("ord_partial_generic", POS_PENDING_ESCALATION_MS + MINUTE, {
      petpoojaRetryCount: 2,
    });
    vi.mocked(dispatchFCM).mockImplementation(async (msg: any) =>
      msg.topic === ESCALATED_TOPIC ? false : true
    );

    const tick1 = await posPendingAlertsWorker();
    expect(tick1).toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(dispatchCalls().map((c) => c.topic)).toEqual([
      "branch_branch_b1_orders",
      ESCALATED_TOPIC,
    ]);
    const doc1 = savedDocs["orders/ord_partial_generic"];
    expect(doc1.posPendingEscalated5mBranchAt).toBeTypeOf("number");
    expect(doc1.posPendingEscalated5mTopicAt).toBeUndefined();
    expect(doc1.posPendingEscalated5mAt).toBeUndefined(); // NOT complete
    expect(doc1.posPendingEscalatedGeneration).toBe(2);
    const branchLegAt = doc1.posPendingEscalated5mBranchAt;

    vi.mocked(dispatchFCM).mockClear();
    vi.mocked(dispatchFCM).mockResolvedValue(true);
    const tick2 = await posPendingAlertsWorker();
    expect(tick2).toEqual({ alerts2m: 0, escalations5m: 1 });
    // Only the missing leg is dispatched — the landed branch leg is not re-paged.
    expect(dispatchCalls().map((c) => c.topic)).toEqual([ESCALATED_TOPIC]);
    const doc2 = savedDocs["orders/ord_partial_generic"];
    expect(doc2.posPendingEscalated5mAt).toBeTypeOf("number");
    expect(doc2.posPendingEscalated5mBranchAt).toBe(branchLegAt);
    expect(doc2.posPendingEscalated5mTopicAt).toBeTypeOf("number");
  });

  it("dead-letter: branch leg landed + topic leg failed → next tick completes with only the topic leg", async () => {
    deadLetterOrder("ord_partial_dead", {
      alertedAgoMs: POS_PENDING_ESCALATION_MS + MINUTE,
      createdAgoMs: 40 * MINUTE,
    });
    vi.mocked(dispatchFCM).mockImplementation(async (msg: any) =>
      msg.topic === ESCALATED_TOPIC ? false : true
    );

    const tick1 = await posPendingAlertsWorker();
    expect(tick1).toEqual({ alerts2m: 0, escalations5m: 0 });
    const doc1 = savedDocs["orders/ord_partial_dead"];
    expect(doc1.kotDeadLetterEscalatedBranchAt).toBeTypeOf("number");
    expect(doc1.kotDeadLetterEscalatedTopicAt).toBeUndefined();
    expect(doc1.kotDeadLetterEscalatedAt).toBeUndefined();

    vi.mocked(dispatchFCM).mockClear();
    vi.mocked(dispatchFCM).mockResolvedValue(true);
    const tick2 = await posPendingAlertsWorker();
    expect(tick2).toEqual({ alerts2m: 0, escalations5m: 1 });
    expect(dispatchCalls().map((c) => c.topic)).toEqual([ESCALATED_TOPIC]);
    expect(savedDocs["orders/ord_partial_dead"].kotDeadLetterEscalatedAt).toBeTypeOf("number");
  });
});

describe("all-false dispatch — loud log + deduped snapshot", () => {
  it("2m: transport false leaves no marker, releases the lease and snapshots once per order+stage", async () => {
    paidOrder("ord_allfalse_2m", POS_PENDING_ALERT_MS + 10_000);
    vi.mocked(dispatchFCM).mockResolvedValue(false);

    const tick = await posPendingAlertsWorker();

    expect(tick).toEqual({ alerts2m: 0, escalations5m: 0 });
    const doc = savedDocs["orders/ord_allfalse_2m"];
    expect(doc.posPendingAlert2mAt).toBeUndefined();
    expect(doc.posPendingAlert2mLeaseAt).toBe(0);
    const snapshotIds = vi
      .mocked(captureErrorSnapshot)
      .mock.calls.map((c) => (c[1] as any)?.snapshotId);
    expect(snapshotIds).toContain("pos_pending_dispatch_failed_ord_allfalse_2m_2m");
    const errorLogs = vi.mocked(logger.error).mock.calls.map((a) => String(a[0])).join("\n");
    expect(errorLogs).toContain("ord_allfalse_2m");
  });

  it("5m: both legs false leaves no leg markers and no complete marker", async () => {
    paidOrder("ord_allfalse_5m", POS_PENDING_ESCALATION_MS + MINUTE);
    vi.mocked(dispatchFCM).mockResolvedValue(false);

    const tick = await posPendingAlertsWorker();

    expect(tick).toEqual({ alerts2m: 0, escalations5m: 0 });
    const doc = savedDocs["orders/ord_allfalse_5m"];
    expect(doc.posPendingEscalated5mBranchAt).toBeUndefined();
    expect(doc.posPendingEscalated5mTopicAt).toBeUndefined();
    expect(doc.posPendingEscalated5mAt).toBeUndefined();
    const snapshotIds = vi
      .mocked(captureErrorSnapshot)
      .mock.calls.map((c) => (c[1] as any)?.snapshotId);
    expect(snapshotIds).toContain("pos_pending_dispatch_failed_ord_allfalse_5m_5m");
  });
});

describe("terminal exclusion", () => {
  it("never alerts cancelled/delivered orders and never counts them at the horizon", async () => {
    paidOrder("ord_term_cancelled", POS_PENDING_ESCALATION_MS + MINUTE, {
      status: "cancelled",
    });
    paidOrder("ord_term_delivered", 10 * MINUTE, { status: "delivered" });
    paidOrder("ord_term_old", POS_PENDING_ALERT_MAX_AGE_MS + 60 * MINUTE, {
      status: { code: "COMPLETED", kind: "completed", terminal: true },
    });

    const result = await posPendingAlertsWorker();

    expect(result).toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(dispatchFCM).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_term_cancelled"].posPendingEscalated5mAt).toBeUndefined();
  });
});

describe("page-2 dead-letter reachability", () => {
  it("reaches a due dead-letter escalation on page 2 behind a page of just-alerted dead-letters", async () => {
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      deadLetterOrder(`ord_dl_page1_${i}`, {
        alertedAgoMs: MINUTE, // alerted, escalation NOT yet due
        createdAgoMs: 20 * MINUTE + i * 1000,
        failedAgoMs: 10 * MINUTE,
      });
    }
    void now;
    deadLetterOrder("ord_dl_due_page2", {
      alertedAgoMs: POS_PENDING_ESCALATION_MS + MINUTE, // escalation DUE
      createdAgoMs: 60 * MINUTE,
      failedAgoMs: 40 * MINUTE,
    });

    const result = await posPendingAlertsWorker();

    expect(result.escalations5m).toBe(1);
    expect(savedDocs["orders/ord_dl_due_page2"].kotDeadLetterEscalatedAt).toBeTypeOf("number");
    // Two newest-first pages plus the one bounded missing-createdAt sweep page
    // (W1-R6-F5: rows without `createdAt` are invisible to an ordered scan).
    expect(queryReads.filter((s) => s === "failed").length).toBe(3);
    const escalatedIds = dispatchCalls()
      .filter((c) => c.data?.stage === "dead_letter_escalation")
      .map((c) => c.data?.orderId);
    expect(escalatedIds).toEqual(["ord_dl_due_page2", "ord_dl_due_page2"]);
  });
});

describe("deadline interleave", () => {
  it("dispatches page 1, then stops gracefully at the tick deadline without scanning later statuses", async () => {
    paidOrder("ord_deadline_2m", POS_PENDING_ALERT_MS + 10_000);
    let clock = Date.now();
    const startNow = clock;
    paidOrder("ord_deadline_2m", 0, {}); // re-seed against the frozen clock below
    savedDocs["orders/ord_deadline_2m"].payment.verifiedAt = startNow - (POS_PENDING_ALERT_MS + 10_000);
    savedDocs["orders/ord_deadline_2m"].createdAt = new Date(startNow - (POS_PENDING_ALERT_MS + 10_000));
    vi.mocked(dispatchFCM).mockImplementation(async () => {
      clock += 60_000; // the dispatch itself burns far past the 1s budget
      return true;
    });

    const result = await posPendingAlertsWorker({
      now: () => clock,
      tickBudgetMs: 1000,
    });

    // Page-1 work was NOT starved by the scan: it dispatched + marked.
    expect(result.alerts2m).toBe(1);
    expect(savedDocs["orders/ord_deadline_2m"].posPendingAlert2mAt).toBeTypeOf("number");
    // Later statuses were never scanned this tick.
    expect(queryReads).toEqual(["pending_retry"]);
  });
});

describe("permanent non-index scan fault", () => {
  it("snapshots a code-7 PERMISSION_DENIED scan failure (deduped) and keeps other statuses alerting", async () => {
    paidOrder("ord_perm_due", POS_PENDING_ESCALATION_MS + MINUTE);
    hooks.scanFailures.set(
      "processing",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );

    const result = await posPendingAlertsWorker();

    expect(result.escalations5m).toBe(1);
    expect(dispatchFCM).toHaveBeenCalled();
    const calls = vi.mocked(captureErrorSnapshot).mock.calls as any[];
    const perm = calls.find((c) => c[1]?.snapshotId === "pos_pending_alerts_scan_perm_processing_7");
    expect(perm).toBeTruthy();
    expect(perm[0].severity).toBe("high");
    expect(perm[0].context).toMatchObject({ status: "processing", errorCode: 7 });
  });
});

describe("COD cohort copy", () => {
  it("says a cash order was PLACED (not paid) and anchors age on placement time", async () => {
    paidOrder("ord_cod_copy", 3 * MINUTE, {
      paymentStatus: "pending",
      paymentMethod: "COD",
      payment: { status: "pending" },
      createdAt: new Date(Date.now() - 3 * MINUTE),
    });
    delete (savedDocs["orders/ord_cod_copy"].payment as any).verifiedAt;

    const result = await posPendingAlertsWorker();

    expect(result.alerts2m).toBe(1);
    const [call] = dispatchCalls();
    expect(call.title).toMatch(/Cash order/);
    expect(call.body).toMatch(/was placed 3 min ago/);
    expect(call.body).not.toMatch(/was paid/);
  });
});

describe("candidate isolation", () => {
  it("a throwing dispatch for one order releases its lease and does not stop the other candidate", async () => {
    paidOrder("ord_throw_bad", POS_PENDING_ALERT_MS + 10_000);
    paidOrder("ord_throw_good", POS_PENDING_ALERT_MS + 20_000);
    vi.mocked(dispatchFCM).mockImplementation(async (msg: any) => {
      if (msg.data?.orderId === "ord_throw_bad") throw new Error("transport exploded");
      return true;
    });

    const tick1 = await posPendingAlertsWorker();
    expect(tick1.alerts2m).toBe(1);
    expect(savedDocs["orders/ord_throw_good"].posPendingAlert2mAt).toBeTypeOf("number");
    expect(savedDocs["orders/ord_throw_bad"].posPendingAlert2mAt).toBeUndefined();
    expect(savedDocs["orders/ord_throw_bad"].posPendingAlert2mLeaseAt).toBe(0);

    vi.mocked(dispatchFCM).mockClear();
    vi.mocked(dispatchFCM).mockResolvedValue(true);
    const tick2 = await posPendingAlertsWorker();
    expect(tick2.alerts2m).toBe(1);
    expect(dispatchCalls().map((c) => c.data?.orderId)).toEqual(["ord_throw_bad"]);
  });
});

describe("24h horizon", () => {
  it("counts a never-alerted crossing and raises ONE deduped snapshot per status", async () => {
    paidOrder("ord_expired_fu", POS_PENDING_ALERT_MAX_AGE_MS + 60 * MINUTE);

    const result = await posPendingAlertsWorker();

    expect(result).toEqual({ alerts2m: 0, escalations5m: 0, expiredCount: 1 });
    expect(dispatchFCM).not.toHaveBeenCalled();
    const calls = vi.mocked(captureErrorSnapshot).mock.calls as any[];
    const expired = calls.filter(
      (c) => c[1]?.snapshotId === "pos_pending_alerts_expired_pending_retry"
    );
    expect(expired).toHaveLength(1);
    expect(expired[0][0].severity).toBe("high");
    expect(expired[0][0].context).toMatchObject({
      status: "pending_retry",
      expiredCount: 1,
      orderIds: ["ord_expired_fu"],
    });
  });
});
