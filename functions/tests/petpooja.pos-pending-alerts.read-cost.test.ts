import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * READ COST of the paid-but-POS-pending alert scan.
 *
 * The scan pages each status NEWEST-FIRST and only continues while the page can
 * still hold work. It used to count a doc as "useful" whenever it was paid, had
 * no POS id and was inside the 24h horizon — which is EVERY doc on a branch
 * where those alerts HAVE ALREADY FIRED. Five pages x five statuses x 100 docs
 * were read every tick (~2,500 order reads / 5 min, ~720k/day) while the tick
 * alerted nobody.
 *
 * A doc is work only while it still OWES a stage. A page whose docs either owe
 * nothing (fully alerted) or can never owe anything (past the horizon, already
 * POS-confirmed) ends the scan for that status.
 *
 * The scan must still not SKIP work: an order that has not reached its 2-minute
 * threshold yet is not "no work" — it will owe an alert later — so a page that
 * carries one keeps the scan walking deeper. That is what the page-2 test pins.
 *
 * Real document shapes only (orders/* as the sync itself writes them).
 */
const { mockDb, savedDocs, queryReads } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  /** One entry per order query executed, tagged with the status it scanned. */
  const queryReads: Array<{ status: string }> = [];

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
            const statusFilter = filters.find(
              (f) => f.field === "petpoojaStatus" || f.field === "petpoojaSyncStatus"
            );
            queryReads.push({ status: String(statusFilter?.value) });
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
  };
  return { mockDb, savedDocs, queryReads };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import {
  POS_PENDING_ALERT_MAX_AGE_MS,
  posPendingAlertsWorker,
} from "../src/modules/petpooja/posPendingAlerts";

const MINUTE = 60_000;
const SCAN_LIMIT = 100;
const MAX_SCAN_PAGES = 5;
/** The six statuses the worker scans (mirrors ALERT_STATUSES). */
const STATUSES = [
  "pending_retry",
  "processing",
  "accepted_unconfirmed",
  "blocked_configuration",
  "reconciliation_required",
  "failed",
];

let seq = 0;

function paidOrder(id: string, paidAtMs: number, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_b1",
    shortCode: `BUR-${id.slice(-4).toUpperCase()}`,
    paymentStatus: "completed",
    payment: { status: "completed", verifiedAt: paidAtMs },
    createdAt: new Date(paidAtMs),
    petpoojaStatus: "pending_retry",
    ...overrides,
  };
  return id;
}

/**
 * A paid, id-less order BOTH stages have already alerted for: it owes nothing.
 * `seq` breaks createdAt ties so paging is deterministic.
 */
function alreadyAlertedOrder(id: string, paidAtMs: number, status: string) {
  const at = paidAtMs - seq++ * 10;
  return paidOrder(id, at, {
    petpoojaStatus: status,
    petpoojaAcceptedNoId: true,
    posPendingAlert2mAt: at + 60_000,
    posPendingEscalated5mAt: at + 120_000,
  });
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  queryReads.length = 0;
  seq = 0;
  vi.mocked(dispatchFCM).mockClear();
  vi.mocked(dispatchFCM).mockResolvedValue(true);
});

describe("POS pending alert scan — read cost", () => {
  it("reads ONE page per status when every paid id-less order is already alerted", async () => {
    const now = Date.now();
    // The real shape this bug scans: a full backlog per status, every row paid,
    // id-less and inside the horizon — and already alerted at both stages.
    for (const status of STATUSES) {
      for (let i = 0; i < MAX_SCAN_PAGES * SCAN_LIMIT; i++) {
        alreadyAlertedOrder(`ord_${status}_${i}`, now - (6 * MINUTE + i), status);
      }
    }

    const result = await posPendingAlertsWorker();

    expect(result).toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(dispatchFCM).not.toHaveBeenCalled();
    // Before the fix this was 6 statuses x 5 pages = 30 reads. Now each status
    // costs exactly THREE reads: one newest-first page, the bounded
    // missing-`createdAt` sweep page (W1-R6-F5, an ordered scan can never
    // return a row without the ordered field), and the bounded mirror-status
    // sweep page (W16-R6-F2, rows carrying only `petpoojaSyncStatus`).
    expect(queryReads.length).toBe(STATUSES.length * 3);
    for (const status of STATUSES) {
      expect(queryReads.filter((read) => read.status === status).length).toBe(3);
    }
  });

  it("still alerts a due order on page 2 exactly once (a not-yet-due order keeps the scan alive)", async () => {
    const now = Date.now();
    // Page 1: a brand-new paid order that is not due yet, then 99 fully
    // alerted ones. The young order means "this page is not the end of the
    // live window" — deeper pages must still be read.
    paidOrder("ord_just_paid", now - 20_000, { petpoojaAcceptedNoId: true });
    for (let i = 0; i < SCAN_LIMIT - 1; i++) {
      alreadyAlertedOrder(`ord_page1_${i}`, now - (6 * MINUTE + i), "pending_retry");
    }
    // Older than everything above, so it lands on page 2.
    paidOrder("ord_due_page2", now - (10 * MINUTE), {
      petpoojaStatus: "pending_retry",
      petpoojaAcceptedNoId: true,
    });
    // One more fully-alerted row so page 2 is not just the due order.
    paidOrder("ord_page2_filler", now - (11 * MINUTE), {
      petpoojaStatus: "pending_retry",
      petpoojaAcceptedNoId: true,
      posPendingAlert2mAt: now - 9 * MINUTE,
      posPendingEscalated5mAt: now - 8 * MINUTE,
    });

    const result = await posPendingAlertsWorker();

    // Past 5 minutes and unescalated: exactly one escalation, no 2m alert.
    expect(result).toEqual({ alerts2m: 0, escalations5m: 1 });
    const orderIds = vi.mocked(dispatchFCM).mock.calls.map((call) => call[0].data?.orderId);
    expect(orderIds).toEqual(["ord_due_page2", "ord_due_page2"]);
    expect(savedDocs["orders/ord_due_page2"].posPendingAlert2mAt).toBeTypeOf("number");
    expect(savedDocs["orders/ord_due_page2"].posPendingEscalated5mAt).toBeTypeOf("number");
    // The not-yet-due order must NOT be alerted.
    expect(savedDocs["orders/ord_just_paid"].posPendingAlert2mAt).toBeUndefined();
    // Two pages for pending_retry (page 1 kept it alive), one for the rest, plus
    // the bounded missing-`createdAt` sweep and mirror-status sweep pages per
    // status (W1-R6-F5 / W16-R6-F2).
    expect(queryReads.filter((read) => read.status === "pending_retry").length).toBe(4);

    // A second tick re-reads once and alerts nobody again.
    queryReads.length = 0;
    vi.mocked(dispatchFCM).mockClear();
    expect(await posPendingAlertsWorker()).toEqual({ alerts2m: 0, escalations5m: 0 });
    expect(dispatchFCM).not.toHaveBeenCalled();
    // Page 2 is re-read ONLY because page 1 still carries the not-yet-due order
    // (proof the deeper page is not skipped while it could still owe work); the
    // already-alerted rows themselves add no depth. The third/fourth reads are
    // the missing-`createdAt` sweep and mirror-status sweep pages.
    expect(queryReads.filter((read) => read.status === "pending_retry").length).toBe(4);
  });

  it("stops at the horizon instead of walking pages of dead orders", async () => {
    const now = Date.now();
    for (let i = 0; i < MAX_SCAN_PAGES * SCAN_LIMIT; i++) {
      // Paid, never alerted, but far past the live window: it can never alert.
      paidOrder(`ord_stale_${i}`, now - (POS_PENDING_ALERT_MAX_AGE_MS + MINUTE + i), {
        petpoojaStatus: "blocked_configuration",
      });
    }

    // One page is read; the 100 stale rows on it are counted EXPLICITLY as
    // horizon crossings (expiredCount) instead of being silently skipped.
    expect(await posPendingAlertsWorker()).toEqual({
      alerts2m: 0,
      escalations5m: 0,
      expiredCount: SCAN_LIMIT,
    });
    expect(dispatchFCM).not.toHaveBeenCalled();
    // One newest-first page + one bounded missing-`createdAt` sweep page + the
    // bounded mirror-status sweep page (W16-R6-F2).
    expect(queryReads.filter((read) => read.status === "blocked_configuration").length).toBe(3);
  });
});
