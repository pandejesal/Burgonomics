import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * VISIBILITY of a permanent index fault in the POS pending-alert worker.
 *
 * The incident: `orders.where(petpoojaStatus == X).orderBy(createdAt desc)`
 * failed with code 9 FAILED_PRECONDITION for every one of the five statuses
 * because `firestore.indexes.json` only declared the ASCENDING composite. The
 * per-status catch logged `warn` and the whole 2-minute/5-minute alert worker
 * was dead for as long as nobody read logs.
 *
 * Contract pinned here:
 *   - code 9 raises a HIGH-severity snapshot naming the status and the reason;
 *   - a transient read failure is logged at `error` but raises no snapshot;
 *   - neither stops the remaining statuses from scanning/alerting.
 */
const state = vi.hoisted(() => {
  const failures = new Map<string, any>();
  const docsByStatus = new Map<string, any[]>();
  /** One entry per executed orders query, in creation order. */
  const scanned: string[] = [];

  const makeDoc = (id: string, data: any) => ({
    id,
    data: () => data,
    ref: { set: vi.fn(async () => undefined) },
  });

  const mockDb: any = {
    collection: () => {
      let status = "";
      const query: any = {
        where: (field: string, _op: string, value: any) => {
          if (field === "petpoojaStatus" || field === "petpoojaSyncStatus") {
            status = String(value);
          }
          return query;
        },
        orderBy: () => query,
        limit: () => query,
        startAfter: () => query,
        get: async () => {
          scanned.push(status);
          const failure = failures.get(status);
          if (failure) throw failure;
          return { docs: docsByStatus.get(status) ?? [] };
        },
      };
      return query;
    },
  };

  return { failures, docsByStatus, scanned, makeDoc, mockDb };
});

vi.mock("../src/core/firebase", () => ({ db: state.mockDb }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "err_pos_alerts_snapshot"),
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
import { captureErrorSnapshot } from "../src/core/errors";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { posPendingAlertsWorker } from "../src/modules/petpooja/posPendingAlerts";

const STATUSES = [
  "pending_retry",
  "processing",
  "accepted_unconfirmed",
  "blocked_configuration",
  "reconciliation_required",
  "failed",
];

function firestoreError(code: number, message: string): any {
  return Object.assign(new Error(message), { code });
}

/** A paid, id-less order old enough to owe the 5-minute escalation. */
function dueOrder(id: string) {
  return state.makeDoc(id, {
    branchId: "branch_b1",
    shortCode: id.slice(-6).toUpperCase(),
    paymentStatus: "completed",
    payment: { status: "completed", verifiedAt: Date.now() - 10 * 60_000 },
    petpoojaStatus: "pending_retry",
  });
}

beforeEach(() => {
  state.failures.clear();
  state.docsByStatus.clear();
  state.scanned.length = 0;
  vi.mocked(dispatchFCM).mockClear();
  vi.mocked(dispatchFCM).mockResolvedValue(true);
  vi.mocked(captureErrorSnapshot).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.warn).mockClear();
});

describe("POS pending alerts — index-fault visibility", () => {
  it("raises a high-severity snapshot for code 9 and keeps the other statuses working", async () => {
    state.failures.set(
      "processing",
      firestoreError(9, "The query requires an index. You can create it here: …")
    );
    state.docsByStatus.set("pending_retry", [dueOrder("ord_due_pending")]);

    const result = await posPendingAlertsWorker();

    // The healthy status still alerted staff while `processing` was broken.
    expect(result).toEqual({ alerts2m: 0, escalations5m: 1 });
    expect(vi.mocked(dispatchFCM)).toHaveBeenCalled();
    // Every status was attempted — the fault never escaped the loop. (Each
    // healthy status reads three times: newest-first page + missing-`createdAt`
    // sweep + mirror-status sweep, so the set of scanned statuses is what
    // proves coverage.)
    expect(new Set(state.scanned)).toEqual(new Set(STATUSES));
    expect(state.scanned[0]).toBe("pending_retry");

    const snapshotCalls = vi.mocked(captureErrorSnapshot).mock.calls;
    expect(snapshotCalls).toHaveLength(1);
    const [snapshot, options] = snapshotCalls[0];
    expect(snapshot.source).toBe("petpooja");
    expect(snapshot.severity).toBe("high");
    expect(snapshot.message).toContain("processing");
    expect(snapshot.message).toContain("missing Firestore index");
    expect(snapshot.context).toMatchObject({
      status: "processing",
      reason: "missing Firestore index",
      errorCode: 9,
    });
    // Deterministic id: a permanent fault overwrites one row per status.
    expect(options?.snapshotId).toBe("pos_pending_alerts_missing_index_processing");

    const errorLog = vi
      .mocked(logger.error)
      .mock.calls.map((call) => String(call[0]))
      .join("\n");
    expect(errorLog).toContain("processing");
    expect(errorLog).toContain("missing Firestore index");
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
  });

  it("logs a transient failure at error level but raises no snapshot", async () => {
    state.failures.set("accepted_unconfirmed", firestoreError(14, "UNAVAILABLE: backend"));
    state.docsByStatus.set("pending_retry", [dueOrder("ord_due_pending")]);

    const result = await posPendingAlertsWorker();

    expect(result).toEqual({ alerts2m: 0, escalations5m: 1 });
    expect(new Set(state.scanned)).toEqual(new Set(STATUSES));
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
    const errorLog = vi
      .mocked(logger.error)
      .mock.calls.map((call) => String(call[0]))
      .join("\n");
    expect(errorLog).toContain("accepted_unconfirmed");
    expect(errorLog).not.toContain("missing Firestore index");
  });

  it("survives a code 9 on every status and reports one snapshot per status", async () => {
    for (const status of STATUSES) {
      state.failures.set(status, firestoreError(9, `no index for ${status}`));
    }

    await expect(posPendingAlertsWorker()).resolves.toEqual({
      alerts2m: 0,
      escalations5m: 0,
    });

    const snapshotIds = vi
      .mocked(captureErrorSnapshot)
      .mock.calls.map((call) => call[1]?.snapshotId);
    expect(snapshotIds).toEqual(
      STATUSES.map((status) => `pos_pending_alerts_missing_index_${status}`)
    );
    expect(new Set(snapshotIds).size).toBe(STATUSES.length);
  });
});
