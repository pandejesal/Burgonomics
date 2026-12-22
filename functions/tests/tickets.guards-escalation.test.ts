import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Service-level ticket guards:
 *  - H1: ticketId/orderId/senderId must be a single Firestore document segment
 *    before any `.doc()`; malformed ids are typed 400 errors, never 500s.
 *  - H2: addTicketMessage enforces a per-sender/per-ticket message rate guard
 *    inside its transaction (429 typed error) so a customer reply loop cannot
 *    fan out unbounded staff pushes.
 *  - T3: the operator escalation reason is never persisted on the
 *    customer-readable parent timeline.
 */

const h = vi.hoisted(() => {
  const store: Record<string, any> = {};
  const dispatchAlerts = vi.fn(async () => "sent");
  const notifyResolution = vi.fn(async () => ({
    dispatched: true,
    attemptId: "supportReplies:mock",
    result: { outcome: "sent" as const },
  }));
  const notifyEscalation = vi.fn(async () => ({
    dispatched: true,
    attemptId: "supportReplies:mock",
    result: { outcome: "sent" as const },
  }));
  const notifyReply = vi.fn(async () => ({
    dispatched: true,
    attemptId: "supportReplies:mock",
    result: { outcome: "sent" as const },
  }));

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
    update: vi.fn(async (data: Record<string, any>) => {
      applyWrite(path, data, true);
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
        get: vi.fn(async () => {
          const prefix = `${col}/`;
          const docs = Object.keys(store)
            .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
            .filter((p) =>
              clauses.every(([f, o, v]) => {
                const actual = store[p]?.[f];
                if (o === "==") return actual === v;
                if (o === "in") return Array.isArray(v) && v.includes(actual);
                return true;
              })
            )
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
      })
    ),
  };
  return {
    store,
    db,
    dispatchAlerts,
    notifyResolution,
    notifyEscalation,
    notifyReply,
  };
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
  sendFcmMessage: vi.fn(async () => true),
  sendMulticastFcm: vi.fn(async () => ({ successCount: 1 })),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  pushToCustomer: vi.fn(async () => undefined),
}));
vi.mock("../src/modules/notifications/sendGate", () => ({
  TRUSTED_SERVER_ACTOR: { trusted: true },
}));
vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "snap"),
}));
vi.mock("../src/modules/tickets/supportNotifications", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    notifySupportReply: h.notifyReply,
    notifySupportResolution: h.notifyResolution,
    notifySupportEscalation: h.notifyEscalation,
  };
});
vi.mock("../src/modules/tickets/notificationDispatcher", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, dispatchTicketEscalationAlert: h.dispatchAlerts };
});

import {
  addTicketMessage,
  createTicket,
  escalateTicket,
  resolveTicket,
  resolveTicketNote,
  TICKET_MESSAGE_RATE_FIELD,
  TICKET_MESSAGE_RATE_MAX_PER_WINDOW,
} from "../src/modules/tickets/tickets.service";

const STAFF = { uid: "staff_1", role: "support" } as const;

const seedTicket = (id: string, over: Record<string, any> = {}) => {
  h.store[`support_tickets/${id}`] = {
    id,
    ticketNumber: "T-1",
    customerId: "cust_1",
    branchId: "branch_1",
    status: "open",
    assignedTo: { tier: "branch" },
    timeline: [],
    ...over,
  };
};

beforeEach(() => {
  for (const key of Object.keys(h.store)) delete h.store[key];
  h.dispatchAlerts.mockClear();
  h.notifyResolution.mockClear();
  h.notifyEscalation.mockClear();
  h.notifyReply.mockClear();
});

describe("H1 single-segment ticket/order/sender IDs", () => {
  it.each(["a/b", "../x", "..", ".", "a\\b", "   "])(
    "rejects malformed ticketId %j with typed 400 before .doc()",
    async (badId) => {
      seedTicket("tk_ok");
      for (const call of [
        () => resolveTicketNote({ ticketId: badId, resolution: "done", caller: STAFF as any }),
        () =>
          resolveTicket({
            ticketId: badId,
            resolvedBy: "staff_1",
            action: "explanation",
            notes: "done",
            caller: STAFF as any,
          }),
        () =>
          escalateTicket({
            ticketId: badId,
            targetTier: "brand_support",
            reason: "needs review",
            escalatedBy: "staff_1",
            caller: STAFF as any,
          }),
        () =>
          addTicketMessage({
            ticketId: badId,
            senderId: "cust_1",
            senderRole: "customer",
            text: "hello",
            caller: { uid: "cust_1", role: "customer" },
          }),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: "TICKET_INVALID_INPUT",
          statusCode: 400,
        });
      }
    }
  );

  it("rejects a malformed orderId on ticket creation with typed 400 before orders.doc()", async () => {
    await expect(
      createTicket({
        customerId: "cust_1",
        customerName: "Asha",
        branchId: "branch_1",
        orderId: "orders/../../secret",
        category: "general_inquiry",
        subject: "Need help",
        description: "details",
      } as any)
    ).rejects.toMatchObject({ code: "TICKET_INVALID_INPUT", statusCode: 400 });
    expect(Object.keys(h.store).filter((p) => p.startsWith("support_tickets/"))).toEqual([]);
  });

  it("rejects a malformed senderId in addTicketMessage with typed 400", async () => {
    seedTicket("tk_ok");
    await expect(
      addTicketMessage({
        ticketId: "tk_ok",
        senderId: "bad/sender",
        senderRole: "customer",
        text: "hello",
        caller: { uid: "bad/sender", role: "customer" },
      })
    ).rejects.toMatchObject({ code: "TICKET_INVALID_INPUT", statusCode: 400 });
    expect(h.store["support_tickets/tk_ok"].timeline).toEqual([]);
  });
});

describe("H2 per-sender/per-ticket message rate guard", () => {
  it("allows the ceiling then rejects with typed 429 without writing another message", async () => {
    seedTicket("tk_rate");
    for (let i = 0; i < TICKET_MESSAGE_RATE_MAX_PER_WINDOW; i++) {
      await addTicketMessage({
        ticketId: "tk_rate",
        senderId: "cust_1",
        senderRole: "customer",
        text: `message ${i}`,
        caller: { uid: "cust_1", role: "customer" },
      });
    }
    expect(h.store["support_tickets/tk_rate"].timeline).toHaveLength(
      TICKET_MESSAGE_RATE_MAX_PER_WINDOW
    );
    await expect(
      addTicketMessage({
        ticketId: "tk_rate",
        senderId: "cust_1",
        senderRole: "customer",
        text: "one too many",
        caller: { uid: "cust_1", role: "customer" },
      })
    ).rejects.toMatchObject({ code: "TICKET_RATE_LIMITED", statusCode: 429 });
    expect(h.store["support_tickets/tk_rate"].timeline).toHaveLength(
      TICKET_MESSAGE_RATE_MAX_PER_WINDOW
    );
    expect(h.store["support_tickets/tk_rate"].timeline[0].message).toBe("message 0");
    // The rejected message's staff push was never dispatched.
    expect(h.dispatchAlerts).toHaveBeenCalledTimes(TICKET_MESSAGE_RATE_MAX_PER_WINDOW);
  });

  it("scopes the ceiling per sender and per ticket", async () => {
    seedTicket("tk_rate_a");
    seedTicket("tk_rate_b");
    for (let i = 0; i < TICKET_MESSAGE_RATE_MAX_PER_WINDOW; i++) {
      await addTicketMessage({
        ticketId: "tk_rate_a",
        senderId: "cust_1",
        senderRole: "customer",
        text: `customer ${i}`,
        caller: { uid: "cust_1", role: "customer" },
      });
    }
    // A different sender on the same ticket is unaffected.
    await expect(
      addTicketMessage({
        ticketId: "tk_rate_a",
        senderId: "staff_1",
        senderRole: "support",
        text: "staff reply",
        caller: STAFF,
      })
    ).resolves.toMatchObject({ action: "message_added" });
    // The same sender on another ticket is unaffected.
    await expect(
      addTicketMessage({
        ticketId: "tk_rate_b",
        senderId: "cust_1",
        senderRole: "customer",
        text: "different ticket",
        caller: { uid: "cust_1", role: "customer" },
      })
    ).resolves.toMatchObject({ action: "message_added" });
  });

  it("does not reset the ceiling when a stored window starts in the future (clock skew)", async () => {
    seedTicket("tk_rate_skew", {
      [TICKET_MESSAGE_RATE_FIELD]: {
        cust_1: {
          windowStartMs: Date.now() + 60_000,
          count: TICKET_MESSAGE_RATE_MAX_PER_WINDOW,
        },
      },
    });
    await expect(
      addTicketMessage({
        ticketId: "tk_rate_skew",
        senderId: "cust_1",
        senderRole: "customer",
        text: "backward clock instance",
        caller: { uid: "cust_1", role: "customer" },
      })
    ).rejects.toMatchObject({ code: "TICKET_RATE_LIMITED", statusCode: 429 });
  });
});

describe("T3 escalation reason is not persisted on the customer timeline", () => {
  it("keeps a generic escalation event while stripping operator free text", async () => {
    seedTicket("tk_esc_reason");
    const secret = "Customer phone 9876543210 at flat 4B Shivalik Plaza";
    const result = await escalateTicket({
      ticketId: "tk_esc_reason",
      targetTier: "brand_support",
      reason: secret,
      escalatedBy: "staff_1",
      escalatedByName: "Staff One",
      caller: STAFF as any,
    });
    expect(result.success).toBe(true);
    const ticket = h.store["support_tickets/tk_esc_reason"];
    expect(ticket.status).toBe("escalated");
    expect(ticket.assignedTo.tier).toBe("brand_support");
    const event = ticket.timeline.find(
      (entry: any) => entry.action === "escalated_to_brand_support"
    );
    expect(event).toBeDefined();
    expect(event.id).toBe("esc_tk_esc_reason_brand_support");
    expect(event.message).toBe("Escalated to brand support.");
    expect(JSON.stringify(ticket.timeline)).not.toContain("9876543210");
    expect(JSON.stringify(ticket.timeline)).not.toContain("Shivalik");
    expect(JSON.stringify(ticket.timeline)).not.toContain(secret);
    expect(h.dispatchAlerts).toHaveBeenCalledTimes(1);
  });
});
