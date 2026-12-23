import { describe, it, expect, vi, beforeEach } from "vitest";

const { handlers, configs, fcmMocks, errorMocks, ticketWrites } = vi.hoisted(() => {
  const handlers: { created: any[]; updated: any[] } = { created: [], updated: [] };
  const configs: { created: any[]; updated: any[] } = { created: [], updated: [] };
  const fcmMocks = {
    sendFcmMessage: vi.fn(async () => true),
    sendMulticastFcm: vi.fn(async () => ({ successCount: 1 })),
    writeCustomerInboxDoc: vi.fn(async () => {}),
  };
  const errorMocks = {
    captureErrorSnapshot: vi.fn(async () => "err_test_123"),
  };
  /** Every marker write the urgent triggers make on the ticket doc. */
  const ticketWrites: Array<Record<string, unknown>> = [];
  return { handlers, configs, fcmMocks, errorMocks, ticketWrites };
});

// Capture the raw handlers so the trigger logic can be unit-invoked without
// the firebase-functions runtime.
vi.mock("firebase-functions/v2/firestore", () => ({
  onDocumentCreated: (cfg: any, handler: any) => {
    handlers.created.push(handler);
    configs.created.push(cfg);
    return handler;
  },
  onDocumentUpdated: (cfg: any, handler: any) => {
    handlers.updated.push(handler);
    configs.updated.push(cfg);
    return handler;
  },
  // Transitive imports (e.g. products/stockVersionTrigger via the petpooja
  // menu-sync webhook) register onDocumentWritten handlers at module scope;
  // the double must expose it or import of the trigger module fails.
  onDocumentWritten: (cfg: any, handler: any) => {
    handlers.created.push(handler);
    configs.created.push(cfg);
    return handler;
  },
}));

vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: fcmMocks.sendFcmMessage,
  sendMulticastFcm: fcmMocks.sendMulticastFcm,
  writeCustomerInboxDoc: fcmMocks.writeCustomerInboxDoc,
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: errorMocks.captureErrorSnapshot,
}));

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
  const firestoreFn: any = vi.fn(() => ({ collection: () => ({ doc: () => ({ get: async () => ({ data: () => ({}) }) }) }) }));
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

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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

import {
  onTicketCreatedUrgentTrigger,
  onTicketEscalatedNotificationTrigger,
} from "../src/modules/notifications/triggers";

/**
 * P2 (finding 14): the escalation trigger previously had no try/catch — a
 * throwing FCM send rejected the Firestore trigger (retry storm) while the
 * SLA clock kept running silently. It must snapshot loudly instead.
 */

function ticketRefFor() {
  return {
    set: async (data: Record<string, unknown>) => {
      ticketWrites.push(data);
    },
  };
}

function escalationEvent(before: any, after: any) {
  return {
    data: {
      before: { data: () => before },
      after: { data: () => after, ref: ticketRefFor() },
    },
    params: { ticketId: "tkt_900" },
  } as any;
}

beforeEach(() => {
  fcmMocks.sendFcmMessage.mockClear().mockResolvedValue(true as any);
  errorMocks.captureErrorSnapshot.mockClear();
  ticketWrites.length = 0;
});

describe("onTicketEscalatedNotificationTrigger (P2 finding 14)", () => {
  it("registers on the canonical support_tickets collection", () => {
    expect(typeof onTicketEscalatedNotificationTrigger).toBe("function");
    // The test double hands back the handler itself, so associate the captured
    // config with THIS export rather than any other updated-document trigger.
    const index = handlers.updated.indexOf(onTicketEscalatedNotificationTrigger);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(configs.updated[index]?.document).toBe("support_tickets/{ticketId}");
  });

  it("a throwing alert is caught, snapshotted, and never rejects the trigger", async () => {
    fcmMocks.sendFcmMessage.mockRejectedValueOnce(new Error("FCM transport exploded"));

    await expect(
      onTicketEscalatedNotificationTrigger(
        escalationEvent(
          { priority: "high", branchId: "b1", ticketNumber: "T-77" },
          { priority: "urgent", branchId: "b1", ticketNumber: "T-77" }
        )
      )
    ).resolves.toBeUndefined();

    expect(fcmMocks.sendFcmMessage).toHaveBeenCalledTimes(1);
    expect(errorMocks.captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(errorMocks.captureErrorSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "notifications",
        severity: "high",
        message: expect.stringMatching(/escalation alert failed for ticket tkt_900/),
      })
    );
    // The page was LOST: a durable marker lets the reminder scheduler re-send
    // it instead of waiting for the 60-minute SLA ladder.
    expect(ticketWrites.some((write) => write.urgentAlertPending === true)).toBe(true);
  });

  it("a healthy escalation sends the alert without snapshots", async () => {
    await onTicketEscalatedNotificationTrigger(
      escalationEvent(
        { priority: "normal", branchId: "b1" },
        { priority: "urgent", branchId: "b1", ticketNumber: "T-78" }
      )
    );

    expect(fcmMocks.sendFcmMessage).toHaveBeenCalledTimes(1);
    expect(errorMocks.captureErrorSnapshot).not.toHaveBeenCalled();
    // A landed page clears any retry marker left by an earlier tick.
    expect(ticketWrites.some((write) => write.urgentAlertPending === false)).toBe(true);
  });

  it("non-escalation priority changes (or no change) never alert", async () => {
    await onTicketEscalatedNotificationTrigger(
      escalationEvent({ priority: "urgent" }, { priority: "urgent" })
    );
    await onTicketEscalatedNotificationTrigger(
      escalationEvent({ priority: "urgent" }, { priority: "high" })
    );

    expect(fcmMocks.sendFcmMessage).not.toHaveBeenCalled();
    expect(errorMocks.captureErrorSnapshot).not.toHaveBeenCalled();
  });
});

/**
 * W9-R5-F3: a ticket without a branchId used to publish on
 * `branch_global_tickets` — a topic ZERO devices can subscribe to (the client
 * allowlist only admits `branch_<realId>_orders|_tickets`), so the most urgent
 * alert was delivered to nobody and nothing recorded the silence.
 */
describe("branchless urgent ticket alerts (W9-R5-F3)", () => {
  /** The message the trigger handed to FCM (typed as `any`: the mock has no params). */
  function sentMessage(index = 0): any {
    const calls = fcmMocks.sendFcmMessage.mock.calls as unknown as any[][];
    return calls[index]?.[0];
  }

  function createdEvent(ticket: any) {
    return {
      data: { data: () => ticket, ref: ticketRefFor() },
      params: { ticketId: "tkt_branchless" },
    } as any;
  }

  it("keeps the branch topic when the ticket names a branch", async () => {
    await onTicketCreatedUrgentTrigger(
      createdEvent({ priority: "urgent", branchId: "b1", ticketNumber: "T-90" })
    );

    expect(fcmMocks.sendFcmMessage).toHaveBeenCalledTimes(1);
    const message: any = sentMessage();
    expect(message.topic).toBe("branch_b1_tickets");
    expect(message.data.branchId).toBe("b1");
    expect(errorMocks.captureErrorSnapshot).not.toHaveBeenCalled();
  });

  it("routes a BORN-URGENT branchless ticket to tickets_escalated and snapshots", async () => {
    await onTicketCreatedUrgentTrigger(
      createdEvent({ priority: "urgent", ticketNumber: "T-91" })
    );

    expect(fcmMocks.sendFcmMessage).toHaveBeenCalledTimes(1);
    const message: any = sentMessage();
    // Never the unreachable ghost topic.
    expect(message.topic).toBe("tickets_escalated");
    expect(message.topic).not.toBe("branch_global_tickets");
    // No branch was invented for the tap scoping either.
    expect(message.data.branchId).toBeUndefined();
    expect(message.data.type).toBe("TICKET_ESCALATION");
    expect(errorMocks.captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(errorMocks.captureErrorSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "notifications",
        severity: "high",
        message: expect.stringMatching(/tkt_branchless.*tickets_escalated/),
      })
    );
  });

  it("routes an ESCALATED branchless ticket to tickets_escalated and snapshots", async () => {
    await onTicketEscalatedNotificationTrigger(
      escalationEvent(
        { priority: "high", ticketNumber: "T-92" },
        { priority: "urgent", ticketNumber: "T-92" }
      )
    );

    expect(fcmMocks.sendFcmMessage).toHaveBeenCalledTimes(1);
    const message: any = sentMessage();
    expect(message.topic).toBe("tickets_escalated");
    expect(message.data.branchId).toBeUndefined();
    expect(errorMocks.captureErrorSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ source: "notifications", severity: "high" })
    );
  });

  it("treats a blank branchId as branchless", async () => {
    await onTicketCreatedUrgentTrigger(
      createdEvent({ priority: "urgent", branchId: "   ", ticketNumber: "T-93" })
    );

    const message: any = sentMessage();
    expect(message.topic).toBe("tickets_escalated");
    expect(errorMocks.captureErrorSnapshot).toHaveBeenCalledTimes(1);
  });
});
