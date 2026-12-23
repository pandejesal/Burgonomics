import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression: the escalator committed the tier change + stable timeline
// event BEFORE attempting the FCM alert, and keyed "already handled" off
// that timeline event. A failed alert therefore suppressed every later
// tick (`alreadyRecorded` → skip) and the escalation was never re-alerted.
// The fix splits alert delivery from escalation idempotency: the escalation
// transaction stamps a durable `pendingEscalationAlertId` marker, cleared
// only after a fulfilled send, and later ticks retry the alert from that
// marker without re-escalating.

const { mockDb, savedDocs, alertState } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const alertState = {
    mode: "success" as "success" | "fail" | "reject",
    calls: [] as any[],
  };

  const normalizeValue = (existing: any, value: any) => {
    if (value && typeof value === "object" && value.__sentinel === "arrayUnion") {
      const arr = Array.isArray(existing) ? [...existing] : [];
      const exists = arr.some((item) => JSON.stringify(item) === JSON.stringify(value.item));
      if (!exists) arr.push(value.item);
      return arr;
    }
    return value;
  };

  const applyData = (target: Record<string, any>, data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data)) {
      target[key] = normalizeValue(target[key], value);
    }
    return target;
  };

  const docRef = (col: string, id: string) => {
    const path = col + "/" + id;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] = applyData(opts?.merge && savedDocs[path] ? { ...savedDocs[path] } : {}, data);
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = applyData({ ...(savedDocs[path] || {}) }, data);
      }),
    };
  };

  const collectionRef = (col: string) => {
    const filters: Array<{ kind: "in" | "eq"; field: string; value: any }> = [];
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ kind: op === "in" ? "in" : "eq", field, value });
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      startAfter: () => q,
      get: vi.fn(async () => {
        const docs = Object.keys(savedDocs)
          .filter((p) => p.startsWith(col + "/"))
          .filter((p) =>
            filters.every((f) =>
              f.kind === "in"
                ? Array.isArray(f.value) && f.value.includes(savedDocs[p]?.[f.field])
                : savedDocs[p]?.[f.field] === f.value
            )
          )
          .map((p) => {
            const id = p.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[p] };
          });
        return { docs, empty: docs.length === 0 };
      }),
    };
    return q;
  };

  const batch = () => {
    const ops: Array<() => void> = [];
    const b: any = {
      update: (ref: any, data: any) => {
        ops.push(() => applyData(savedDocs[ref.path] || (savedDocs[ref.path] = {}), data));
        return b;
      },
      set: (ref: any, data: any, opts?: any) => {
        ops.push(() =>
          applyData(opts?.merge && savedDocs[ref.path] ? savedDocs[ref.path] : (savedDocs[ref.path] = {}), data)
        );
        return b;
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
    return b;
  };

  const mockDb: any = {
    collection: (col: string) => {
      const c: any = collectionRef(col);
      c.doc = (id?: string) => docRef(col, id || "auto");
      return c;
    },
    batch,
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, d: any, o?: any) => ref.set(d, o),
        update: (ref: any, d: any) => ref.update(d),
      })
    ),
  };
  return { mockDb, savedDocs, alertState };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => ({ __sentinel: "serverTimestamp" }),
    increment: (n: number) => ({ __sentinel: "increment", n }),
    arrayUnion: (item: any) => ({ __sentinel: "arrayUnion", item }),
    delete: () => ({ __sentinel: "delete" }),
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

vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: vi.fn(async (msg: any) => {
    alertState.calls.push(msg);
    if (alertState.mode === "reject") throw new Error("FCM transport down");
    // `false` models the real client's resolve-false-on-failure contract.
    return alertState.mode === "success";
  }),
}));
vi.mock("../src/modules/notifications/sendGate", () => ({
  TRUSTED_SERVER_ACTOR: { trusted: true },
}));
vi.mock("../src/modules/notifications/templates", () => ({
  truncatePushText: (s: string) => s,
  buildParityExtras: () => ({}),
  // The urgent-page retry (tickets/urgentPage) uses the same builders as the
  // triggers; the mock must project them or the retry throws on access.
  buildTicketAlertMessage: (branchId: string, alert: any) => ({
    topic: `branch_${branchId}_tickets`,
    notification: { title: "Urgent ticket", body: `Ticket ${alert.id}` },
    data: { type: "ticket_urgent", ticketId: String(alert.id) },
  }),
  buildTicketEscalationFanoutMessage: (alert: any) => ({
    topic: "tickets_escalated",
    notification: { title: "Urgent ticket", body: `Ticket ${alert.id}` },
    data: { type: "ticket_urgent", ticketId: String(alert.id) },
  }),
}));

import {
  checkTicketInactivityReminders,
  pendingCustomerReplyAlert,
  pendingEscalationAlert,
} from "../src/modules/tickets/ticketReminder.scheduler";

const now = Date.now();
const MIN = 60 * 1000;

const seedTicket = (id: string, over: Record<string, any> = {}) => {
  savedDocs["support_tickets/" + id] = {
    id,
    ticketNumber: "TICK-2026-0042",
    branchId: "branch_t1",
    status: "open",
    assignedTo: { tier: "branch" },
    timeline: [],
    branchReminderSent: false,
    createdAt: new Date(now - 70 * MIN).toISOString(),
    updatedAt: new Date(now - 70 * MIN).toISOString(),
    lastActivityAt: new Date(now - 70 * MIN).toISOString(),
    ...over,
  };
};

const escalatedCalls = () =>
  alertState.calls.filter((c) => c.topic === "tickets_escalated");

describe("escalation alert retry (pending marker split from timeline idempotency)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    alertState.calls = [];
    alertState.mode = "success";
  });

  it("pendingEscalationAlert parses the marker and falls back to current tier", () => {
    expect(pendingEscalationAlert({})).toBeNull();
    expect(pendingEscalationAlert({ pendingEscalationAlertId: "" })).toBeNull();
    expect(
      pendingEscalationAlert({
        pendingEscalationAlertId: "auto_esc_t1_branch_brand_support",
        pendingEscalationTier: "brand_support",
        assignedTo: { tier: "brand_support" },
      })
    ).toEqual({ eventId: "auto_esc_t1_branch_brand_support", targetTier: "brand_support" });
    expect(
      pendingEscalationAlert({
        pendingEscalationAlertId: "auto_esc_t1_brand_support_developer_team",
        pendingEscalationTier: "bogus",
        assignedTo: { tier: "developer_team" },
      })?.targetTier
    ).toBe("developer_team");
  });

  it("re-sends an urgent page left pending by the triggers and clears the marker", async () => {
    // The triggers record `urgentAlertPending` when the FCM send fails; the
    // scheduler retries the page after the ladder and clears it on delivery.
    savedDocs["support_tickets/tk_urgent_pending"] = {
      id: "tk_urgent_pending",
      status: "open",
      priority: "urgent",
      branchId: "branch_a",
      ticketNumber: "T-URG",
      createdAt: Date.now(),
      assignedTo: { tier: "branch" },
      urgentAlertPending: true,
    };
    await checkTicketInactivityReminders();
    expect(savedDocs["support_tickets/tk_urgent_pending"].urgentAlertPending).toBe(false);
    expect(alertState.calls.some((c) => c.topic === "branch_branch_a_tickets")).toBe(true);
  });

  it("drops a pending urgent marker once the ticket is resolved without paging", async () => {
    savedDocs["support_tickets/tk_urgent_resolved"] = {
      id: "tk_urgent_resolved",
      status: "resolved",
      priority: "urgent",
      branchId: "branch_a",
      createdAt: Date.now(),
      urgentAlertPending: true,
    };
    const callsBefore = alertState.calls.length;
    await checkTicketInactivityReminders();
    expect(savedDocs["support_tickets/tk_urgent_resolved"].urgentAlertPending).toBe(false);
    expect(alertState.calls.length).toBe(callsBefore);
  });

  it("failed fresh-escalation alert keeps the pending marker and retries next tick without double-escalating", async () => {
    seedTicket("tk_retry");
    const eventId = "auto_esc_tk_retry_branch_brand_support";

    alertState.mode = "fail";
    await checkTicketInactivityReminders();
    const afterFail = savedDocs["support_tickets/tk_retry"];
    expect(afterFail.assignedTo.tier).toBe("brand_support");
    expect(afterFail.timeline).toHaveLength(1);
    expect(afterFail.pendingEscalationAlertId).toBe(eventId);
    expect(afterFail.pendingEscalationTier).toBe("brand_support");
    expect(afterFail.escalationAlertSentEventId).toBeFalsy();
    expect(escalatedCalls()).toHaveLength(1);

    alertState.mode = "success";
    await checkTicketInactivityReminders();
    const afterRetry = savedDocs["support_tickets/tk_retry"];
    expect(escalatedCalls()).toHaveLength(2);
    expect(afterRetry.assignedTo.tier).toBe("brand_support");
    expect(afterRetry.timeline).toHaveLength(1);
    expect(afterRetry.pendingEscalationAlertId).toBeNull();
    expect(afterRetry.pendingEscalationTier).toBeNull();
    expect(afterRetry.escalationAlertSentEventId).toBe(eventId);

    await checkTicketInactivityReminders();
    expect(escalatedCalls()).toHaveLength(2);
    expect(savedDocs["support_tickets/tk_retry"].timeline).toHaveLength(1);
  });

  it("successful fresh-escalation alert clears the pending marker in the same tick", async () => {
    seedTicket("tk_ok");
    await checkTicketInactivityReminders();
    const doc = savedDocs["support_tickets/tk_ok"];
    expect(doc.assignedTo.tier).toBe("brand_support");
    expect(doc.timeline).toHaveLength(1);
    expect(doc.pendingEscalationAlertId).toBeNull();
    expect(doc.escalationAlertSentEventId).toBe("auto_esc_tk_ok_branch_brand_support");
    expect(escalatedCalls()).toHaveLength(1);

    await checkTicketInactivityReminders();
    expect(escalatedCalls()).toHaveLength(1);
    expect(savedDocs["support_tickets/tk_ok"].timeline).toHaveLength(1);
  });

  it("every scheduler alert copy carries the updates channel + branchId for tap scoping", async () => {
    seedTicket("tk_chan");
    await checkTicketInactivityReminders();
    // tickets_escalated copy + branch_<id>_tickets copy.
    expect(alertState.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of alertState.calls) {
      expect(call.android?.notification?.channelId).toBe("burgonomics_updates_channel");
      expect(call.data?.branchId).toBe("branch_t1");
    }
    expect(alertState.calls.map((c) => c.topic).sort()).toEqual([
      "branch_branch_t1_tickets",
      "tickets_escalated",
    ]);
  });

  it("retries a pending alert on a final-tier (developer_team) ticket", async () => {
    const eventId = "auto_esc_tk_final_brand_support_developer_team";
    seedTicket("tk_final", {
      status: "escalated",
      assignedTo: { tier: "developer_team" },
      escalationTier: "developer_team",
      timeline: [
        {
          id: eventId,
          action: "auto_escalated_to_developer_team",
          actorId: "system",
          timestamp: new Date(now - 10 * MIN).toISOString(),
        },
      ],
      pendingEscalationAlertId: eventId,
      pendingEscalationTier: "developer_team",
      lastActivityAt: new Date(now - 10 * MIN).toISOString(),
    });
    await checkTicketInactivityReminders();
    const doc = savedDocs["support_tickets/tk_final"];
    expect(escalatedCalls()).toHaveLength(1);
    expect(escalatedCalls()[0].notification.body).toContain("developer team");
    expect(doc.assignedTo.tier).toBe("developer_team");
    expect(doc.timeline).toHaveLength(1);
    expect(doc.pendingEscalationAlertId).toBeNull();
    expect(doc.escalationAlertSentEventId).toBe(eventId);
  });

  it("failed retry (rejected send) leaves the marker for a later tick", async () => {
    const eventId = "auto_esc_tk_pend_branch_brand_support";
    seedTicket("tk_pend", {
      status: "escalated",
      assignedTo: { tier: "brand_support" },
      escalationTier: "brand_support",
      timeline: [
        {
          id: eventId,
          action: "auto_escalated_to_brand_support",
          actorId: "system",
          timestamp: new Date(now - 70 * MIN).toISOString(),
        },
      ],
      pendingEscalationAlertId: eventId,
      pendingEscalationTier: "brand_support",
      lastActivityAt: new Date(now - 10 * MIN).toISOString(),
    });

    alertState.mode = "reject";
    await checkTicketInactivityReminders();
    expect(savedDocs["support_tickets/tk_pend"].pendingEscalationAlertId).toBe(eventId);
    expect(savedDocs["support_tickets/tk_pend"].timeline).toHaveLength(1);
    expect(escalatedCalls()).toHaveLength(1);

    alertState.mode = "success";
    await checkTicketInactivityReminders();
    expect(savedDocs["support_tickets/tk_pend"].pendingEscalationAlertId).toBeNull();
    expect(savedDocs["support_tickets/tk_pend"].escalationAlertSentEventId).toBe(eventId);
    expect(savedDocs["support_tickets/tk_pend"].assignedTo.tier).toBe("brand_support");
    expect(savedDocs["support_tickets/tk_pend"].timeline).toHaveLength(1);
    expect(escalatedCalls()).toHaveLength(2);
  });

  it("pending retry defers the next hop instead of escalating twice in one tick", async () => {
    const eventId = "auto_esc_tk_defer_branch_brand_support";
    seedTicket("tk_defer", {
      status: "escalated",
      assignedTo: { tier: "brand_support" },
      escalationTier: "brand_support",
      timeline: [
        {
          id: eventId,
          action: "auto_escalated_to_brand_support",
          actorId: "system",
          timestamp: new Date(now - 130 * MIN).toISOString(),
        },
      ],
      pendingEscalationAlertId: eventId,
      pendingEscalationTier: "brand_support",
      // Past the brand_support SLA too — must still only retry the alert.
      lastActivityAt: new Date(now - 130 * MIN).toISOString(),
    });
    await checkTicketInactivityReminders();
    const doc = savedDocs["support_tickets/tk_defer"];
    expect(escalatedCalls()).toHaveLength(1);
    expect(doc.assignedTo.tier).toBe("brand_support");
    expect(doc.timeline).toHaveLength(1);
    expect(doc.pendingEscalationAlertId).toBeNull();
  });
});

/**
 * A customer reply's staff page is dispatched after the message commits and is
 * fire-once. The message transaction now stamps `pendingCustomerReplyAlertId`,
 * and the scheduler retries it through the same ledger: a recorded FAILED
 * fan-out (which delivered nothing) may be re-opened once; a recorded SENT one
 * is never re-sent.
 */
describe("customer-reply staff alert retry", () => {
  const REPLY_JOB = "msg_reply_retry_1";

  const seedReplyTicket = (id: string, over: Record<string, any> = {}) =>
    seedTicket(id, {
      status: "open",
      assignedTo: { tier: "branch" },
      createdAt: new Date(now - 10 * MIN).toISOString(),
      lastActivityAt: new Date(now - 10 * MIN).toISOString(),
      pendingCustomerReplyAlertId: REPLY_JOB,
      ...over,
    });

  const seedLedger = (outcome: string) => {
    savedDocs[`notification_dispatch/staffAlerts:${REPLY_JOB}`] = {
      purpose: "staffAlerts",
      stableId: REPLY_JOB,
      targetId: "tk_reply_retry",
      outcome,
    };
  };

  const replyCalls = () =>
    alertState.calls.filter((c) => c.data?.type === "ticket_customer_reply");

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    alertState.calls = [];
    alertState.mode = "success";
  });

  it("parses the marker and ignores empty values", () => {
    expect(pendingCustomerReplyAlert({})).toBeNull();
    expect(pendingCustomerReplyAlert({ pendingCustomerReplyAlertId: "" })).toBeNull();
    expect(
      pendingCustomerReplyAlert({ pendingCustomerReplyAlertId: REPLY_JOB })
    ).toBe(REPLY_JOB);
  });

  it("retries a failed dispatch, clears the marker, and does not send twice", async () => {
    seedReplyTicket("tk_reply_retry");
    seedLedger("failed");

    await checkTicketInactivityReminders();
    expect(replyCalls()).toHaveLength(1);
    expect(savedDocs["support_tickets/tk_reply_retry"].pendingCustomerReplyAlertId).toBeNull();
    expect(savedDocs[`notification_dispatch/staffAlerts:${REPLY_JOB}`].outcome).toBe("sent");

    await checkTicketInactivityReminders();
    expect(replyCalls()).toHaveLength(1);
  });

  it("never re-pages when the ledger already records a sent alert", async () => {
    seedReplyTicket("tk_reply_retry");
    seedLedger("sent");

    await checkTicketInactivityReminders();
    expect(replyCalls()).toHaveLength(0);
    expect(savedDocs["support_tickets/tk_reply_retry"].pendingCustomerReplyAlertId).toBeNull();
  });

  it("keeps the marker when the retry fails again", async () => {
    seedReplyTicket("tk_reply_retry");
    seedLedger("failed");
    alertState.mode = "reject";

    await checkTicketInactivityReminders();
    expect(replyCalls()).toHaveLength(1);
    expect(savedDocs["support_tickets/tk_reply_retry"].pendingCustomerReplyAlertId).toBe(REPLY_JOB);
    expect(savedDocs[`notification_dispatch/staffAlerts:${REPLY_JOB}`].outcome).toBe("failed");

    alertState.mode = "success";
    await checkTicketInactivityReminders();
    expect(replyCalls()).toHaveLength(2);
    expect(savedDocs["support_tickets/tk_reply_retry"].pendingCustomerReplyAlertId).toBeNull();
  });
});
