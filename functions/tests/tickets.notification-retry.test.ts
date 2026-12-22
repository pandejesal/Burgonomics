import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * T6 — manual escalation/resolution post-commit notifications must be durable.
 *
 * The transition transaction stamps pending markers; the immediate publisher
 * runs after commit. On a failed/unproven send the marker survives (retrying
 * the API call 409s because the timeline/terminal marker already exists), and
 * the reminder scheduler retries the owed staff/customer notification through
 * the same stable transition id + dispatch ledger. A proven sent outcome (or
 * an already-sent ledger record) clears the marker with no duplicate send.
 */

const h = vi.hoisted(() => {
  const store: Record<string, any> = {};
  const state = {
    pushShouldThrow: false,
    pushReport: {
      attempted: true,
      delivered: true,
      inboxPersisted: true,
      inboxRef: "inbox_1",
      successCount: 1,
      failureCount: 0,
      suppressedAll: false,
    },
    pushCalls: [] as any[],
    sendShouldThrow: false,
    sendShouldFailFalse: false,
    sendCalls: [] as any[],
  };

  const applyWrite = (path: string, data: Record<string, any>, merge: boolean) => {
    const target: Record<string, any> =
      merge && store[path] && typeof store[path] === "object" ? { ...store[path] } : {};
    const setPath = (key: string, value: any, root: Record<string, any>) => {
      if (!key.includes(".")) {
        root[key] = value;
        return;
      }
      const parts = key.split(".");
      let cursor: any = root;
      for (const part of parts.slice(0, -1)) {
        cursor[part] =
          cursor[part] && typeof cursor[part] === "object" ? { ...cursor[part] } : {};
        cursor = cursor[part];
      }
      cursor[parts[parts.length - 1]] = value;
    };
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && "__arrayUnion" in (value as any)) {
        const existing = Array.isArray(target[key]) ? [...target[key]] : [];
        const items = (value as any).__arrayUnion;
        for (const item of Array.isArray(items) ? items : [items]) {
          if (!existing.some((entry: any) => JSON.stringify(entry) === JSON.stringify(item))) {
            existing.push(item);
          }
        }
        setPath(key, existing, target);
        continue;
      }
      if (value === "MOCK_DELETE") {
        delete target[key];
        continue;
      }
      setPath(key, value, target);
    }
    store[path] = target;
  };

  const matches = (record: any, field: string, op: string, value: any) => {
    const actual = record?.[field];
    if (op === "==") return actual === value;
    if (op === "in") return Array.isArray(value) && value.includes(actual);
    if (op === "<") return typeof actual === "number" && actual < value;
    return true;
  };

  const docRef = (path: string, id: string): any => ({
    id,
    path,
    get: vi.fn(async () => ({
      exists: Object.prototype.hasOwnProperty.call(store, path),
      id,
      data: () => store[path],
    })),
    set: vi.fn(async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      applyWrite(path, data, opts?.merge === true);
    }),
    create: vi.fn(async (data: Record<string, any>) => {
      if (Object.prototype.hasOwnProperty.call(store, path)) {
        const err: any = new Error("already exists");
        err.code = 6;
        throw err;
      }
      applyWrite(path, data, false);
    }),
    update: vi.fn(async (data: Record<string, any>) => {
      applyWrite(path, data, true);
    }),
    delete: vi.fn(async () => {
      delete store[path];
    }),
    collection: (sub: string) => colRef(`${path}/${sub}`),
  });

  const colRef = (col: string): any => ({
    doc: (id?: string) => docRef(`${col}/${id || "mock"}`, id || "mock"),
    where: (field: string, op: string, value: any) => {
      const clauses: Array<[string, string, any]> = [[field, op, value]];
      const q: any = {
        where: (f: string, o: string, v: any) => {
          clauses.push([f, o, v]);
          return q;
        },
        orderBy: () => q,
        limit: () => q,
        startAfter: () => q,
        get: vi.fn(async () => {
          const prefix = `${col}/`;
          const docs = Object.keys(store)
            .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
            .filter((p) => clauses.every(([f, o, v]) => matches(store[p], f, o, v)))
            .map((p) => {
              const id = p.slice(prefix.length);
              return { id, ref: docRef(p, id), exists: true, data: () => store[p] };
            });
          return { docs, empty: docs.length === 0, size: docs.length };
        }),
      };
      return q;
    },
  });

  const db: any = {
    collection: (col: string) => colRef(col),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
        delete: (ref: any) => ref.delete(),
      })
    ),
  };

  return { store, state, db };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (...items: any[]) => ({ __arrayUnion: items }),
    arrayRemove: (...items: any[]) => ({ __arrayRemove: items }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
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

vi.mock("../src/modules/notifications/fcmClient", () => ({
  pushToCustomer: vi.fn(async (...args: any[]) => {
    h.state.pushCalls.push(args);
    if (h.state.pushShouldThrow) throw new Error("unit push down");
    return { ...h.state.pushReport };
  }),
  sendFcmMessage: vi.fn(async (message: any) => {
    h.state.sendCalls.push(message);
    if (h.state.sendShouldThrow) throw new Error("unit FCM down");
    return h.state.sendShouldFailFalse ? false : true;
  }),
  sendMulticastFcm: vi.fn(async () => ({
    successCount: 1,
    failureCount: 0,
    prunedTokens: [],
    inboxPersisted: true,
  })),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  FCM_SEND_TIMEOUT_MS: 10_000,
}));
vi.mock("../src/modules/notifications/sendGate", () => ({
  TRUSTED_SERVER_ACTOR: { trusted: true },
}));
vi.mock("../src/modules/notifications/templates", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    truncatePushText: (s: string) => s,
    buildParityExtras: () => ({}),
  };
});
vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "snap"),
}));

import {
  escalateTicket,
  resolveTicketNote,
} from "../src/modules/tickets/tickets.service";
import { checkTicketInactivityReminders } from "../src/modules/tickets/ticketReminder.scheduler";

const STAFF = { uid: "staff_support", role: "support" } as const;
const nowIso = () => new Date().toISOString();

const seedTicket = (id: string, over: Record<string, any> = {}) => {
  h.store[`support_tickets/${id}`] = {
    id,
    ticketNumber: "T-RETRY",
    customerId: "cust_retry",
    branchId: "branch_1",
    status: "open",
    assignedTo: { tier: "branch" },
    timeline: [],
    branchReminderSent: true,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    lastActivityAt: nowIso(),
    ...over,
  };
};

beforeEach(() => {
  for (const key of Object.keys(h.store)) delete h.store[key];
  h.state.pushShouldThrow = false;
  h.state.pushReport = {
    attempted: true,
    delivered: true,
    inboxPersisted: true,
    inboxRef: "inbox_1",
    successCount: 1,
    failureCount: 0,
    suppressedAll: false,
  };
  h.state.pushCalls.length = 0;
  h.state.sendShouldThrow = false;
  h.state.sendShouldFailFalse = false;
  h.state.sendCalls.length = 0;
});

describe("T6 manual resolution notification durable retry", () => {
  it("failed send keeps the marker; scheduler retries and clears on proven sent", async () => {
    seedTicket("tk_res_retry");
    h.state.pushReport = {
      attempted: true,
      delivered: false,
      inboxPersisted: false,
      inboxRef: "inbox_1",
      successCount: 0,
      failureCount: 1,
      suppressedAll: false,
    };

    const result = await resolveTicketNote({
      ticketId: "tk_res_retry",
      resolution: "Closed while FCM was down.",
      caller: STAFF as any,
    });
    expect(result).toEqual({ success: true, ticketId: "tk_res_retry" });
    const afterManual = h.store["support_tickets/tk_res_retry"];
    expect(afterManual.status).toBe("resolved");
    expect(afterManual.pendingResolutionNoticeOpen).toBe(true);
    expect(afterManual.pendingResolutionNoticeId).toMatch(/^res_tk_res_retry_/);
    const transitionId = afterManual.pendingResolutionNoticeId;
    expect(afterManual.pendingResolutionNoticeRefunded).toBe(false);
    expect(h.state.pushCalls).toHaveLength(1);
    const ledgerPath = `notification_dispatch/supportReplies:${transitionId}`;
    expect(h.store[ledgerPath]).toMatchObject({ outcome: "failed", detail: "zero_delivery" });

    // A retried API call is refused (terminal guard); the scheduler owns retry.
    await expect(
      resolveTicketNote({
        ticketId: "tk_res_retry",
        resolution: "retry",
        caller: STAFF as any,
      })
    ).rejects.toMatchObject({ code: "TICKET_NOT_PENDING" });

    h.state.pushReport = {
      attempted: true,
      delivered: true,
      inboxPersisted: true,
      inboxRef: "inbox_1",
      successCount: 1,
      failureCount: 0,
      suppressedAll: false,
    };
    await checkTicketInactivityReminders();

    expect(h.state.pushCalls).toHaveLength(2);
    expect(h.store[ledgerPath]).toMatchObject({ outcome: "sent", detail: "provider_accepted" });
    const afterRetry = h.store["support_tickets/tk_res_retry"];
    expect(afterRetry.pendingResolutionNoticeId).toBeNull();
    expect(afterRetry.pendingResolutionNoticeOpen).toBeNull();
    expect(afterRetry.status).toBe("resolved");

    // Cleared marker => a later tick never re-sends.
    await checkTicketInactivityReminders();
    expect(h.state.pushCalls).toHaveLength(2);
  });

  it("unknown outcome is never auto-retried (at-most-once) and keeps the marker", async () => {
    seedTicket("tk_res_unknown");
    h.state.pushShouldThrow = true;

    await resolveTicketNote({
      ticketId: "tk_res_unknown",
      resolution: "Closed while provider response was lost.",
      caller: STAFF as any,
    });
    const afterManual = h.store["support_tickets/tk_res_unknown"];
    const transitionId = afterManual.pendingResolutionNoticeId;
    const ledgerPath = `notification_dispatch/supportReplies:${transitionId}`;
    expect(h.store[ledgerPath]).toMatchObject({ outcome: "unknown", detail: "sender_threw" });
    expect(h.state.pushCalls).toHaveLength(1);

    // A thrown provider call may already have been accepted; an automatic
    // retry could duplicate the push/inbox row, so the scheduler must withhold.
    h.state.pushShouldThrow = false;
    await checkTicketInactivityReminders();
    expect(h.state.pushCalls).toHaveLength(1);
    expect(h.store[ledgerPath]).toMatchObject({ outcome: "unknown", detail: "sender_threw" });
    expect(h.store["support_tickets/tk_res_unknown"].pendingResolutionNoticeId).toBe(transitionId);
  });

  it("proven sent clears the marker in the same request and the scheduler stays silent", async () => {
    seedTicket("tk_res_ok");
    const result = await resolveTicketNote({
      ticketId: "tk_res_ok",
      resolution: "All sorted.",
      caller: STAFF as any,
    });
    expect(result.success).toBe(true);
    expect(h.state.pushCalls).toHaveLength(1);
    const ticket = h.store["support_tickets/tk_res_ok"];
    expect(ticket.pendingResolutionNoticeId).toBeNull();
    expect(ticket.pendingResolutionNoticeOpen).toBeNull();
    const ledger = Object.entries(h.store).find(([key]) =>
      key.startsWith("notification_dispatch/supportReplies:res_tk_res_ok_")
    )?.[1] as any;
    expect(ledger).toMatchObject({ outcome: "sent", detail: "provider_accepted" });

    await checkTicketInactivityReminders();
    expect(h.state.pushCalls).toHaveLength(1);
  });
});

describe("T6 manual escalation notification durable retry", () => {
  it("failed staff and customer escalations keep markers; scheduler retries both and clears without re-escalating", async () => {
    seedTicket("tk_esc_retry");
    h.state.sendShouldThrow = true;
    h.state.pushReport = {
      attempted: true,
      delivered: false,
      inboxPersisted: false,
      inboxRef: "inbox_1",
      successCount: 0,
      failureCount: 1,
      suppressedAll: false,
    };

    const result = await escalateTicket({
      ticketId: "tk_esc_retry",
      targetTier: "brand_support",
      reason: "needs brand review",
      escalatedBy: "staff_support",
      escalatedByName: "Support",
      caller: STAFF as any,
    });
    expect(result.success).toBe(true);
    const transitionId = "esc_tk_esc_retry_brand_support";
    const afterEsc = h.store["support_tickets/tk_esc_retry"];
    expect(afterEsc.status).toBe("escalated");
    expect(afterEsc.assignedTo.tier).toBe("brand_support");
    expect(afterEsc.timeline).toHaveLength(1);
    expect(afterEsc.pendingEscalationAlertId).toBe(transitionId);
    expect(afterEsc.pendingEscalationTier).toBe("brand_support");
    expect(afterEsc.pendingCustomerEscalationNoticeId).toBe(transitionId);
    expect(afterEsc.pendingCustomerEscalationNoticeOpen).toBe(true);
    expect(afterEsc.escalationAlertSentEventId).toBeUndefined();
    expect(h.state.sendCalls.length).toBeGreaterThanOrEqual(3);
    expect(h.state.pushCalls).toHaveLength(1);
    expect(
      h.store[`notification_dispatch/staffAlerts:${transitionId}`]
    ).toMatchObject({ outcome: "failed" });
    expect(
      h.store[`notification_dispatch/supportReplies:${transitionId}`]
    ).toMatchObject({ outcome: "failed", detail: "zero_delivery" });

    h.state.sendShouldThrow = false;
    h.state.pushReport = {
      attempted: true,
      delivered: true,
      inboxPersisted: true,
      inboxRef: "inbox_1",
      successCount: 1,
      failureCount: 0,
      suppressedAll: false,
    };
    const sendsBeforeRetry = h.state.sendCalls.length;
    await checkTicketInactivityReminders();

    // Staff alert retried through the tier-aware ledger dispatcher (L2 pages
    // regional_managers + tickets_escalated + branch tickets).
    expect(h.state.sendCalls.length).toBe(sendsBeforeRetry + 3);
    expect(h.state.sendCalls.slice(sendsBeforeRetry).map((m: any) => m.topic).sort()).toEqual(
      ["branch_branch_1_tickets", "regional_managers", "tickets_escalated"]
    );
    expect(
      h.store[`notification_dispatch/staffAlerts:${transitionId}`]
    ).toMatchObject({ outcome: "sent", detail: "topic_fanout" });
    // Customer notice retried through the same ledger/stable transition id.
    expect(h.state.pushCalls).toHaveLength(2);
    const afterRetry = h.store["support_tickets/tk_esc_retry"];
    expect(afterRetry.timeline).toHaveLength(1);
    expect(afterRetry.pendingEscalationAlertId).toBeNull();
    expect(afterRetry.pendingEscalationTier).toBeNull();
    expect(afterRetry.escalationAlertSentEventId).toBe(transitionId);
    expect(afterRetry.pendingCustomerEscalationNoticeId).toBeNull();
    expect(afterRetry.pendingCustomerEscalationNoticeOpen).toBeNull();
    expect(afterRetry.status).toBe("escalated");
    expect(h.store[`notification_dispatch/supportReplies:${transitionId}`]).toMatchObject({
      outcome: "sent",
    });

    // Next tick: no duplicate escalation push or customer notice.
    const sendsAfterRetry = h.state.sendCalls.length;
    await checkTicketInactivityReminders();
    expect(h.state.sendCalls.length).toBe(sendsAfterRetry);
    expect(h.state.pushCalls).toHaveLength(2);
    expect(h.store["support_tickets/tk_esc_retry"].timeline).toHaveLength(1);
  });

  it("proven staff and customer escalation success clears both markers immediately", async () => {
    seedTicket("tk_esc_ok");
    const result = await escalateTicket({
      ticketId: "tk_esc_ok",
      targetTier: "brand_support",
      reason: "needs brand review",
      escalatedBy: "staff_support",
      escalatedByName: "Support",
      caller: STAFF as any,
    });
    expect(result.success).toBe(true);
    const transitionId = "esc_tk_esc_ok_brand_support";
    const ticket = h.store["support_tickets/tk_esc_ok"];
    expect(ticket.pendingEscalationAlertId).toBeNull();
    expect(ticket.pendingEscalationTier).toBeNull();
    expect(ticket.escalationAlertSentEventId).toBe(transitionId);
    expect(ticket.pendingCustomerEscalationNoticeId).toBeNull();
    expect(ticket.pendingCustomerEscalationNoticeOpen).toBeNull();
    expect(h.state.pushCalls).toHaveLength(1);
    expect(h.store[`notification_dispatch/supportReplies:${transitionId}`]).toMatchObject({
      outcome: "sent",
    });

    const sendsBefore = h.state.sendCalls.length;
    await checkTicketInactivityReminders();
    expect(h.state.sendCalls.length).toBe(sendsBefore);
    expect(h.state.pushCalls).toHaveLength(1);
  });
});
