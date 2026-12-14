import { describe, it, expect, vi, beforeEach } from "vitest";

// P1 race regressions:
// 1) addTicketMessage must re-check terminal status INSIDE its transaction —
//    a concurrent resolve landing between the pre-read and the write must
//    not be reopened by the message.
// 2) escalateTicket to developer_team must fire the developer alert
//    (captureErrorSnapshot) only AFTER the escalation transaction commits —
//    a transaction 409 must never page developers.

const { savedDocs, staleQueues, mockDb, notifyReply, notifyEscalation } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  // Per-path queue of stale snapshots handed out before the live store.
  const staleQueues: Record<string, any[]> = {};
  const notifyReply = vi.fn(async () => {});
  const notifyEscalation = vi.fn(async () => {});
  const docRef = (colName: string, docId: string) => {
    const full = `${colName}/${docId}`;
    return {
      id: docId,
      path: full,
      get: vi.fn(async () => {
        const q = staleQueues[full];
        if (q && q.length > 0) {
          const stale = q.shift();
          return { exists: stale != null, data: () => stale || {} };
        }
        return { exists: full in savedDocs, data: () => savedDocs[full] || {} };
      }),
      set: vi.fn(async (data: any, options?: any) => {
        savedDocs[full] =
          options?.merge && savedDocs[full] ? { ...savedDocs[full], ...data } : data;
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[full] = { ...(savedDocs[full] || {}), ...data };
      }),
    };
  };
  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) =>
        docRef(colName, docId || `mock_${Math.random().toString(36).slice(2, 8)}`),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      })
    ),
  };
  return { savedDocs, staleQueues, mockDb, notifyReply, notifyEscalation };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

vi.mock("../src/core/errors", async (importOriginal: any) => {
  const actual = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "snap_test_1") };
});
vi.mock("../src/modules/tickets/supportNotifications", () => ({
  notifySupportReply: notifyReply,
  notifySupportEscalation: notifyEscalation,
  notifySupportResolution: vi.fn(async () => {}),
  // The staff tier alert reuses the shared dispatch ledger; this suite pins
  // "developer alert only after commit", not the alert transport.
  STAFF_ALERT_PURPOSE: "staffAlerts",
  claimNotificationAttempt: vi.fn(async () => "duplicate"),
  recordNotificationOutcome: vi.fn(async () => {}),
}));

import { addTicketMessage, escalateTicket } from "../src/modules/tickets/tickets.service";
import { captureErrorSnapshot } from "../src/core/errors";

const STAFF = { uid: "staff_1", role: "brand_owner" } as const;

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  for (const k of Object.keys(staleQueues)) delete staleQueues[k];
  vi.mocked(captureErrorSnapshot).mockClear();
  notifyReply.mockClear();
  notifyEscalation.mockClear();
});

describe("addTicketMessage — terminal re-check inside the transaction", () => {
  it("does not reopen a ticket resolved between the pre-read and the write", async () => {
    const resolution = { action: "full_refund", amount: 500 };
    savedDocs["support_tickets/tk_race"] = {
      customerId: "cust_1",
      branchId: "branch_a",
      status: "resolved",
      resolution,
      lastActivityAt: "prior-activity",
    };
    // Pre-read sees the stale "open" doc; the transaction sees live "resolved".
    staleQueues["support_tickets/tk_race"] = [
      { customerId: "cust_1", branchId: "branch_a", status: "open" },
    ];

    const ev = await addTicketMessage({
      ticketId: "tk_race",
      senderId: "staff_1",
      senderRole: "brand_owner",
      text: "Follow-up after resolve",
      caller: STAFF,
    });

    const saved = savedDocs["support_tickets/tk_race"];
    expect(saved.status).toBe("resolved");
    expect(saved.resolution).toEqual(resolution);
    expect(saved.lastActivityAt).toBe("prior-activity");
    expect(saved.timeline).toEqual([ev]);
    expect(notifyReply).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: "tk_race", customerId: "cust_1" })
    );
  });

  it("still moves a non-terminal ticket to in_progress for staff", async () => {
    savedDocs["support_tickets/tk_open"] = {
      customerId: "cust_1",
      branchId: "branch_a",
      status: "open",
    };
    await addTicketMessage({
      ticketId: "tk_open",
      senderId: "staff_1",
      senderRole: "brand_owner",
      text: "On it",
      caller: STAFF,
    });
    expect(savedDocs["support_tickets/tk_open"].status).toBe("in_progress");
  });
});

describe("escalateTicket — developer alert only after commit", () => {
  it("fires no developer snapshot when the transaction 409s on a concurrent resolve", async () => {
    savedDocs["support_tickets/tk_esc_race"] = {
      ticketNumber: "TICK-RACE-1",
      branchId: "branch_a",
      status: "resolved",
      assignedTo: { tier: "brand_support" },
    };
    staleQueues["support_tickets/tk_esc_race"] = [
      {
        ticketNumber: "TICK-RACE-1",
        branchId: "branch_a",
        status: "escalated",
        assignedTo: { tier: "brand_support" },
      },
    ];

    await expect(
      escalateTicket({
        ticketId: "tk_esc_race",
        targetTier: "developer_team",
        reason: "needs devs",
        escalatedBy: "staff_1",
        caller: STAFF,
      } as any)
    ).rejects.toMatchObject({ statusCode: 409, code: "TICKET_ALREADY_RESOLVED" });

    expect(captureErrorSnapshot).not.toHaveBeenCalled();
    expect(notifyEscalation).not.toHaveBeenCalled();
    expect(savedDocs["support_tickets/tk_esc_race"].status).toBe("resolved");
  });

  it("fires the developer snapshot once the escalation commits", async () => {
    savedDocs["support_tickets/tk_esc_ok"] = {
      ticketNumber: "TICK-RACE-2",
      branchId: "branch_a",
      status: "escalated",
      assignedTo: { tier: "brand_support" },
    };

    const res = await escalateTicket({
      ticketId: "tk_esc_ok",
      targetTier: "developer_team",
      reason: "needs devs",
      escalatedBy: "staff_1",
      caller: STAFF,
    } as any);

    expect(res).toMatchObject({ success: true, snapshotId: "snap_test_1" });
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(notifyEscalation).toHaveBeenCalledTimes(1);
    const saved = savedDocs["support_tickets/tk_esc_ok"];
    expect(saved.status).toBe("escalated");
    expect(saved["diagnostics.errorSnapshotId"]).toBe("snap_test_1");
  });
});
