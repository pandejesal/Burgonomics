import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression for two defects in ticketReminder.scheduler:
// 1) Partial FCM delivery counted as sent: publishTicketAlert succeeded when
//    ANY one topic landed, so the pending-escalation marker was cleared (and
//    branchReminderSent stamped) even though the other topic's staff were
//    never paged — with no later retry. Now every attempt must land.
// 2) Stale pending tier on retry: if staff manually escalated a ticket to a
//    higher tier while its escalation alert was pending, the retry paged the
//    OLD pending tier's team. pendingEscalationAlert now takes the higher of
//    the pending and current tiers.

const { mockDb, savedDocs, alertState } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const alertState = {
    failTopics: new Set<string>(),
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
    // `false` models the real client's resolve-false-on-failure contract.
    return !alertState.failTopics.has(msg.topic);
  }),
}));
vi.mock("../src/modules/notifications/sendGate", () => ({
  TRUSTED_SERVER_ACTOR: { trusted: true },
}));
vi.mock("../src/modules/notifications/templates", () => ({
  truncatePushText: (s: string) => s,
  buildParityExtras: () => ({}),
}));

import {
  checkTicketInactivityReminders,
  pendingEscalationAlert,
} from "../src/modules/tickets/ticketReminder.scheduler";

const now = Date.now();
const MIN = 60 * 1000;
const BRANCH_TOPIC = "branch_branch_t1_tickets";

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

const callsOn = (topic: string) => alertState.calls.filter((c) => c.topic === topic);

describe("partial FCM delivery + stale pending tier (ticket escalator)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    alertState.calls = [];
    alertState.failTopics = new Set<string>();
  });

  it("pendingEscalationAlert never resolves below the higher recorded tier", () => {
    // Manual upward escalation after the failed send: higher current tier wins.
    expect(
      pendingEscalationAlert({
        pendingEscalationAlertId: "auto_esc_t_branch_brand_support",
        pendingEscalationTier: "brand_support",
        assignedTo: { tier: "developer_team" },
      })
    ).toEqual({
      eventId: "auto_esc_t_branch_brand_support",
      targetTier: "developer_team",
    });
    // Ticket tier lost/reset: the committed pending tier must not downgrade.
    expect(
      pendingEscalationAlert({
        pendingEscalationAlertId: "auto_esc_t_brand_support_developer_team",
        pendingEscalationTier: "developer_team",
        assignedTo: { tier: "branch" },
      })?.targetTier
    ).toBe("developer_team");
    // Unchanged case still returns the pending tier.
    expect(
      pendingEscalationAlert({
        pendingEscalationAlertId: "e1",
        pendingEscalationTier: "brand_support",
        assignedTo: { tier: "brand_support" },
      })?.targetTier
    ).toBe("brand_support");
  });

  it("partial delivery (branch topic fails) keeps the pending marker; full retry clears it", async () => {
    seedTicket("tk_partial");
    const eventId = "auto_esc_tk_partial_branch_brand_support";

    alertState.failTopics = new Set([BRANCH_TOPIC]);
    await checkTicketInactivityReminders();
    const afterPartial = savedDocs["support_tickets/tk_partial"];
    expect(afterPartial.assignedTo.tier).toBe("brand_support");
    expect(afterPartial.timeline).toHaveLength(1);
    // Escalated topic landed but branch topic did not: NOT sent.
    expect(afterPartial.pendingEscalationAlertId).toBe(eventId);
    expect(afterPartial.escalationAlertSentEventId).toBeFalsy();
    expect(callsOn("tickets_escalated")).toHaveLength(1);
    expect(callsOn(BRANCH_TOPIC)).toHaveLength(1);

    alertState.failTopics = new Set<string>();
    await checkTicketInactivityReminders();
    const afterRetry = savedDocs["support_tickets/tk_partial"];
    expect(afterRetry.pendingEscalationAlertId).toBeNull();
    expect(afterRetry.escalationAlertSentEventId).toBe(eventId);
    expect(afterRetry.timeline).toHaveLength(1);
    expect(callsOn("tickets_escalated")).toHaveLength(2);
    expect(callsOn(BRANCH_TOPIC)).toHaveLength(2);
  });

  it("partial reminder delivery does not stamp branchReminderSent", async () => {
    seedTicket("tk_remind", {
      // Recent activity => no escalation; old creation => branch reminder due.
      // Reminder path requires a Timestamp-shaped createdAt.
      createdAt: { toMillis: () => now - 70 * MIN },
      lastActivityAt: new Date(now - 10 * MIN).toISOString(),
    });

    alertState.failTopics = new Set(["tickets_escalated"]);
    await checkTicketInactivityReminders();
    expect(savedDocs["support_tickets/tk_remind"].branchReminderSent).toBe(false);

    alertState.failTopics = new Set<string>();
    await checkTicketInactivityReminders();
    expect(savedDocs["support_tickets/tk_remind"].branchReminderSent).toBe(true);
  });

  it("retry after a manual upward tier change pages the higher tier", async () => {
    const eventId = "auto_esc_tk_tier_branch_brand_support";
    seedTicket("tk_tier", {
      status: "escalated",
      assignedTo: { tier: "developer_team" },
      escalationTier: "developer_team",
      timeline: [
        {
          id: eventId,
          action: "auto_escalated_to_brand_support",
          actorId: "system",
          timestamp: new Date(now - 10 * MIN).toISOString(),
        },
      ],
      pendingEscalationAlertId: eventId,
      pendingEscalationTier: "brand_support",
      lastActivityAt: new Date(now - 10 * MIN).toISOString(),
    });

    await checkTicketInactivityReminders();
    const doc = savedDocs["support_tickets/tk_tier"];
    expect(callsOn("tickets_escalated")).toHaveLength(1);
    expect(callsOn("tickets_escalated")[0].notification.body).toContain("developer team");
    expect(callsOn("tickets_escalated")[0].notification.body).not.toContain("brand support");
    expect(doc.assignedTo.tier).toBe("developer_team");
    expect(doc.timeline).toHaveLength(1);
    expect(doc.pendingEscalationAlertId).toBeNull();
    expect(doc.escalationAlertSentEventId).toBe(eventId);
  });
});
