import { describe, it, expect, vi, beforeEach } from "vitest";

// N-07 — customer-facing support publishers (contract §10/§11).
//
// What is pinned here:
//  - a staff reply pages the customer ONCE, classified `supportReplies`, with
//    `targetId` = ticket id and a stable message id;
//  - a customer's own reply or a non-staff author pages nobody (identity comes
//    from the verified caller, never the body);
//  - duplicate stable ids are not a second push, and a failing push never fails
//    the persisted message;
//  - resolution/escalation copy carries no ticket number, no name, no reason.
//
// HONESTY LIMIT: the transport is mocked at the notifications-core boundary
// (`pushToCustomer`), the store is in-process, and nothing touches the network
// or a real FCM provider. Delivery is asserted only as "not claimed".

const hoisted = vi.hoisted(() => {
  const store: Record<string, any> = {};
  const pushToCustomer = vi.fn(async (..._args: any[]) => undefined);
  const coreCalls: any[] = [];

  const docRef = (path: string, id: string) => {
    const full = `${path}/${id}`;
    // Models the two FieldValue shapes the service actually writes: arrayUnion
    // must APPEND (a fake that stores the sentinel would hide the timeline) and
    // dotted keys must expand (escalation writes "assignedTo.tier").
    const applyUpdate = (data: any) => {
      const next: any = { ...(store[full] || {}) };
      for (const [key, value] of Object.entries(data)) {
        if (value && typeof value === "object" && "__arrayUnion" in (value as any)) {
          const items = (value as any).__arrayUnion;
          const current = Array.isArray(next[key]) ? next[key] : [];
          next[key] = [...current, ...(Array.isArray(items) ? items : [items])];
          continue;
        }
        if (value === "MOCK_DELETE") {
          delete next[key];
          continue;
        }
        if (key.includes(".")) {
          const parts = key.split(".");
          let cursor: any = next;
          for (const part of parts.slice(0, -1)) {
            cursor[part] = cursor[part] && typeof cursor[part] === "object" ? { ...cursor[part] } : {};
            cursor = cursor[part];
          }
          cursor[parts[parts.length - 1]] = value;
          continue;
        }
        next[key] = value;
      }
      store[full] = next;
    };

    const ref: any = {
      id,
      path: full,
      get: vi.fn(async () => ({
        exists: full in store,
        data: () => store[full] || {},
      })),
      set: vi.fn(async (data: any, options?: any) => {
        if (options?.merge) applyUpdate(data);
        else store[full] = data;
      }),
      create: vi.fn(async (data: any) => {
        if (full in store) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        store[full] = data;
      }),
      update: vi.fn(async (data: any) => {
        applyUpdate(data);
      }),
      collection: (sub: string) => colRef(`${full}/${sub}`),
    };
    return ref;
  };

  const runQuery = (path: string) => {
    const prefix = `${path}/`;
    const docs = Object.entries(store)
      .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
      .map(([k, v]) => ({ id: k.slice(prefix.length), ref: docRef(path, k.slice(prefix.length)), data: () => v }));
    return { docs, size: docs.length, empty: docs.length === 0 };
  };

  const colRef = (path: string): any => ({
    doc: (id?: string) => docRef(path, id || `mock_${Math.random().toString(36).slice(2, 8)}`),
    where: () => {
      const q: any = {
        where: () => q,
        orderBy: () => q,
        limit: () => ({ get: vi.fn(async () => runQuery(path)) }),
        get: vi.fn(async () => runQuery(path)),
      };
      return q;
    },
  });

  const mockDb: any = {
    collection: (name: string) => colRef(name),
    getAll: vi.fn(async (...refs: any[]) =>
      refs.map((ref: any) => ({ id: ref.id, exists: ref.path in store, data: () => store[ref.path] || {} }))
    ),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
        delete: (ref: any) => ref.delete?.(),
      })
    ),
    batch: () => ({ update: vi.fn(), set: vi.fn(), commit: vi.fn(async () => undefined) }),
  };

  pushToCustomer.mockImplementation(async () => {
    // Snapshot the ticket state AT SEND: proves dispatch happens after commit.
    coreCalls.push({ ticket: JSON.parse(JSON.stringify(store)) });
  });

  return { store, pushToCustomer, coreCalls, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (...items: any[]) => ({ __arrayUnion: items }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => hoisted.mockDb);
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

// The notifications core (N-05) owns classification, suppression and inbox
// persistence; mocking its exported sender is the correct unit seam.
vi.mock("../src/modules/notifications/fcmClient", () => ({
  pushToCustomer: hoisted.pushToCustomer,
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  sendFcmMessage: vi.fn(async () => true),
  sendMulticastFcm: vi.fn(async () => ({ successCount: 0, failureCount: 0, prunedTokens: [] })),
  FCM_SEND_TIMEOUT_MS: 10_000,
}));

import {
  addTicketMessage,
  escalateTicket,
  resolveTicket,
  resolveTicketNote,
} from "../src/modules/tickets/tickets.service";
import {
  notifySupportReply,
  notificationAttemptId,
  supportResolutionBody,
  SUPPORT_ESCALATION_BODY,
  SUPPORT_REPLY_BODY,
  SUPPORT_REPLY_TITLE,
} from "../src/modules/tickets/supportNotifications";
import {
  dispatchTicketEscalationAlert,
  resolveEscalationTopic,
} from "../src/modules/tickets/notificationDispatcher";
import { filterSubscribableTopics } from "../src/modules/notifications/topics";
import { sendFcmMessage } from "../src/modules/notifications/fcmClient";

const { store, pushToCustomer, coreCalls } = hoisted;

interface SentRequest {
  uid: string;
  title: string;
  body: string;
  data: Record<string, string>;
  opts: { purpose?: string };
}

function sentRequests(): SentRequest[] {
  return pushToCustomer.mock.calls.map((call: any[]) => ({
    uid: call[0],
    title: call[1],
    body: call[2],
    data: call[3],
    opts: call[4] || {},
  }));
}

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  coreCalls.length = 0;
  vi.clearAllMocks();
  pushToCustomer.mockImplementation(async () => {
    coreCalls.push({ ticket: JSON.parse(JSON.stringify(store)) });
  });
});

function seedTicket(id: string, overrides: Record<string, any> = {}) {
  store[`support_tickets/${id}`] = {
    id,
    ticketNumber: "TICK-2026-1234",
    customerId: "cust_1",
    branchId: "b1",
    status: "open",
    timeline: [],
    ...overrides,
  };
}

const STAFF = { uid: "staff_1", role: "branch_staff", branchIds: ["b1"] };

describe("support reply publisher", () => {
  it("pages the customer once, classified supportReplies, after the message is committed", async () => {
    seedTicket("tk_reply");

    const event: any = await addTicketMessage({
      ticketId: "tk_reply",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "branch_staff",
      text: "We have refunded the missing item.",
      caller: STAFF,
    });

    expect(event.id).toMatch(/^msg_/);
    // No visibility from this (legacy) caller = customer-visible.
    expect(event.visibility).toBe("customer");
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    const [request] = sentRequests();
    expect(request.uid).toBe("cust_1");
    expect(request.title).toBe(SUPPORT_REPLY_TITLE);
    expect(request.body).toBe(SUPPORT_REPLY_BODY);
    // Contract §2: the purpose is supplied by server state, never data.type.
    expect(request.opts.purpose).toBe("supportReplies");
    // Inbox pointer only — no order/ticket id or free text claimed by copy.
    expect(request.data).toEqual({ type: "support_reply", targetId: "tk_reply" });
    expect(request.body).not.toContain("TICK-2026-1234");
    expect(request.body).not.toContain("Staff One");
    expect(request.body).not.toContain("refunded the missing item");

    // The push was dispatched only after the timeline carried the message.
    const atSend = coreCalls[0].ticket["support_tickets/tk_reply"];
    expect(atSend.timeline).toHaveLength(1);
    expect(atSend.timeline[0].id).toBe(event.id);

    // At-most-once bookkeeping, keyed by purpose + stable message id.
    const attempt = store[`notification_dispatch/${notificationAttemptId("supportReplies", event.id)}`];
    expect(attempt).toMatchObject({
      purpose: "supportReplies",
      targetId: "tk_reply",
      outcome: "unknown",
    });
    // Delivery is never claimed without a provider ACK.
    expect(attempt.outcome).not.toBe("sent");
  });

  it("stores an internal note with visibility internal, pages nobody, and leaves the customer-facing clock alone", async () => {
    seedTicket("tk_internal", { status: "open" });

    const event: any = await addTicketMessage({
      ticketId: "tk_internal",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "branch_staff",
      text: "Suspected fraud — do not promise a refund.",
      visibility: "internal",
      caller: STAFF,
    });

    expect(event.visibility).toBe("internal");
    // Never push staff-only text to the customer.
    expect(pushToCustomer).not.toHaveBeenCalled();

    const stored = store["support_tickets/tk_internal"];
    expect(stored.timeline).toHaveLength(1);
    expect(stored.timeline[0]).toMatchObject({ id: event.id, visibility: "internal" });
    // The marker carries no author identity either: the staff author lives
    // only in the staff-only note, never on the customer-readable parent.
    expect(stored.timeline[0].actorId).toBeUndefined();
    expect(stored.timeline[0].actorName).toBeUndefined();
    // The note TEXT is stored in the staff-only subcollection, under the same
    // event id, with everything the partner renderer needs.
    const notePath = `support_tickets/tk_internal/staff_notes/${event.id}`;
    expect(store[notePath]).toMatchObject({
      id: event.id,
      message: "Suspected fraud — do not promise a refund.",
      visibility: "internal",
      actorId: "staff_1",
      actorRole: "branch_staff",
      // W9-R5-F1: the note carries its OWN branch/customer scope, taken from
      // the ticket. Rules can only read a document's own fields, so without
      // these the only expressible read arm was the brand-wide `isStaff()` —
      // which let a branch role of any outlet read every branch's notes.
      branchId: "b1",
      customerId: "cust_1",
    });
    expect(typeof store[notePath].actorName).toBe("string");
    expect(typeof store[notePath].atMs).toBe("number");
    // ...and NOWHERE on the customer-readable parent document: the timeline
    // marker is text-free and author-free so an SDK/devtools read of the
    // ticket cannot leak the note or who wrote it.
    expect(stored.timeline[0].message).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain("Suspected fraud");
    expect(JSON.stringify(stored)).not.toContain("do not promise a refund");
    expect(JSON.stringify(stored)).not.toContain(store[notePath].actorName);
    // Internal paperwork must not reopen, flip status, or re-clock activity
    // (the reminder/escalation clock reads lastActivityAt).
    expect(stored.status).toBe("open");
    expect(stored.lastActivityAt).toBeUndefined();
  });

  it("never invents a branch for a branchless ticket's internal note", async () => {
    // A legacy/branchless ticket has nothing to scope to. The note must not
    // INVENT `"global"` (the old trigger fallback problem): `null` is exactly
    // what the rules read as "brand/support only, no branch arm".
    seedTicket("tk_branchless", { branchId: undefined });

    const event: any = await addTicketMessage({
      ticketId: "tk_branchless",
      senderId: "staff_support",
      senderName: "Support",
      senderRole: "support",
      text: "No outlet linked to this ticket.",
      visibility: "internal",
      caller: { uid: "staff_support", role: "support" },
    });

    const notePath = `support_tickets/tk_branchless/staff_notes/${event.id}`;
    expect(store[notePath].branchId).toBeNull();
    expect(store[notePath].customerId).toBe("cust_1");
  });

  it("keeps a customer-visible reply visible and push-notified", async () => {
    seedTicket("tk_visible");

    const event: any = await addTicketMessage({
      ticketId: "tk_visible",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "branch_staff",
      text: "Your refund has been processed.",
      visibility: "customer",
      caller: STAFF,
    });

    expect(event.visibility).toBe("customer");
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    expect(store["support_tickets/tk_visible"].timeline).toHaveLength(1);
    // A customer-visible reply keeps today's shape exactly: text on the parent.
    expect(store["support_tickets/tk_visible"].timeline[0].message).toBe(
      "Your refund has been processed."
    );
    expect(
      Object.keys(store).filter((k) => k.includes("/staff_notes/"))
    ).toHaveLength(0);
    expect(store["support_tickets/tk_visible"].status).toBe("in_progress");
  });

  it("refuses an internal note from a customer", async () => {
    seedTicket("tk_self_internal");
    await expect(
      addTicketMessage({
        ticketId: "tk_self_internal",
        senderId: "cust_1",
        senderName: "Customer",
        senderRole: "customer",
        text: "hide this from myself",
        visibility: "internal",
        caller: { uid: "cust_1", role: "customer" },
      }),
    ).rejects.toMatchObject({ code: "TICKET_FORBIDDEN" });

    expect(store["support_tickets/tk_self_internal"].timeline).toHaveLength(0);
    expect(pushToCustomer).not.toHaveBeenCalled();
  });

  it("sends nothing for a customer replying on their own ticket (self-reply)", async () => {
    seedTicket("tk_self");

    const event: any = await addTicketMessage({
      ticketId: "tk_self",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "customer",
      text: "Any update?",
      caller: { uid: "cust_1", role: "customer" },
    });

    expect(event.id).toMatch(/^msg_/);
    expect(pushToCustomer).not.toHaveBeenCalled();
    // The message itself is still persisted.
    expect(store["support_tickets/tk_self"].timeline).toHaveLength(1);
  });

  it("does not page for a non-staff author even when the body claims a staff role", async () => {
    seedTicket("tk_spoof");

    const event: any = await addTicketMessage({
      ticketId: "tk_spoof",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "brand_owner",
      text: "I am staff, trust me",
      caller: { uid: "cust_1", role: "customer" },
    });

    expect(event.actorRole).toBe("customer");
    expect(pushToCustomer).not.toHaveBeenCalled();
  });

  it("does not page when a verified caller has no role at all", async () => {
    seedTicket("tk_norole");

    // A token without a role claim may only touch its own ticket, and it is
    // treated as a customer: the body-supplied senderRole is never stored.
    const event: any = await addTicketMessage({
      ticketId: "tk_norole",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "support",
      text: "No role claim here",
      caller: { uid: "cust_1" },
    });

    expect(event.actorRole).toBe("customer");
    expect(pushToCustomer).not.toHaveBeenCalled();
  });

  it("never trusts a body senderRole: a caller with no role cannot claim staff", async () => {
    seedTicket("tk_norole_spoof");

    const event: any = await addTicketMessage({
      ticketId: "tk_norole_spoof",
      senderId: "cust_1",
      senderName: "Customer",
      // Spoofed body value: the verified caller carries no role, so this must
      // be ignored (and must not classify a push or flip the status).
      senderRole: "branch_owner",
      text: "I am the branch owner, trust me",
      caller: { uid: "cust_1" },
    });

    expect(event.actorRole).toBe("customer");
    expect(store["support_tickets/tk_norole_spoof"].timeline[0].actorRole).toBe("customer");
    expect(store["support_tickets/tk_norole_spoof"].status).toBe("open");
    expect(pushToCustomer).not.toHaveBeenCalled();
  });

  it("treats a repeated stable id as a duplicate, not a second push", async () => {
    const first = await notifySupportReply({
      ticketId: "tk_dup",
      customerId: "cust_1",
      authorUid: "staff_1",
      authorRole: "support",
      messageId: "msg_stable_1",
    });
    const second = await notifySupportReply({
      ticketId: "tk_dup",
      customerId: "cust_1",
      authorUid: "staff_1",
      authorRole: "support",
      messageId: "msg_stable_1",
    });

    expect(first.dispatched).toBe(true);
    expect(second.dispatched).toBe(false);
    expect(second.reason).toBe("duplicate");
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
  });

  it("keeps two distinct messages as two distinct pushes", async () => {
    seedTicket("tk_two");

    const one: any = await addTicketMessage({
      ticketId: "tk_two",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "support",
      text: "First reply",
      caller: { uid: "staff_1", role: "support" },
    });
    const two: any = await addTicketMessage({
      ticketId: "tk_two",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "support",
      text: "Second reply",
      caller: { uid: "staff_1", role: "support" },
    });

    expect(one.id).not.toBe(two.id);
    expect(pushToCustomer).toHaveBeenCalledTimes(2);
  });

  it("never fails the persisted message when the push fails, and never retries it", async () => {
    seedTicket("tk_fail");
    pushToCustomer.mockRejectedValueOnce(new Error("messaging/registration-token-not-registered"));

    const event: any = await addTicketMessage({
      ticketId: "tk_fail",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "support",
      text: "Reply while FCM is down",
      caller: { uid: "staff_1", role: "support" },
    });

    expect(event.id).toMatch(/^msg_/);
    expect(store["support_tickets/tk_fail"].timeline).toHaveLength(1);

    const attempt = store[`notification_dispatch/${notificationAttemptId("supportReplies", event.id)}`];
    expect(attempt.outcome).toBe("unknown");
    expect(attempt.detail).toBe("sender_threw");
    expect(attempt.outcome).not.toBe("sent");

    // A retry of the same persisted message does not re-send.
    const replay = await notifySupportReply({
      ticketId: "tk_fail",
      customerId: "cust_1",
      authorUid: "staff_1",
      authorRole: "support",
      messageId: event.id,
    });
    expect(replay.dispatched).toBe(false);
    expect(replay.reason).toBe("duplicate");
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
  });

  it("skips cleanly when the ticket has no customer or the id is missing", async () => {
    const noRecipient = await notifySupportReply({
      ticketId: "tk_x",
      authorUid: "staff_1",
      authorRole: "support",
      messageId: "msg_x",
    });
    const noId = await notifySupportReply({
      ticketId: "tk_x",
      customerId: "cust_1",
      authorUid: "staff_1",
      authorRole: "support",
      messageId: "",
    });
    expect(noRecipient).toMatchObject({ dispatched: false, reason: "no_recipient" });
    expect(noId).toMatchObject({ dispatched: false, reason: "no_stable_id" });
    expect(pushToCustomer).not.toHaveBeenCalled();
  });

  it("classifies exactly the ticket-staff role set — no role widening", async () => {
    const staffRoles = [
      "brand_owner",
      "developer",
      "support",
      "regional_manager",
      "branch_owner",
      "branch_staff",
    ];
    for (const role of staffRoles) {
      const outcome = await notifySupportReply({
        ticketId: "tk_role",
        customerId: "cust_1",
        authorUid: `uid_${role}`,
        authorRole: role,
        messageId: `msg_${role}`,
      });
      expect(outcome.dispatched, `role ${role} should page`).toBe(true);
    }
    expect(pushToCustomer).toHaveBeenCalledTimes(staffRoles.length);

    for (const role of ["customer", "rider", "admin", "", "BRAND_OWNER"]) {
      const outcome = await notifySupportReply({
        ticketId: "tk_role",
        customerId: "cust_1",
        authorUid: `uid_${role || "empty"}`,
        authorRole: role,
        messageId: `msg_x_${role || "empty"}`,
      });
      expect(outcome.dispatched, `role ${role} must not page`).toBe(false);
      expect(outcome.reason).toBe("not_staff");
    }
    expect(pushToCustomer).toHaveBeenCalledTimes(staffRoles.length);
  });
});

describe("staff alerts for customer replies (branch/tier topics)", () => {
  const sendMock = () => vi.mocked(sendFcmMessage as any) as any;

  it("pages staff once on an open ticket, never the customer, and dedupes the message id", async () => {
    seedTicket("tk_cust_open");

    const event: any = await addTicketMessage({
      ticketId: "tk_cust_open",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "customer",
      text: "Any update on my refund?",
      caller: { uid: "cust_1", role: "customer" },
    });

    // No customer push for the customer's own reply; the message persisted.
    expect(pushToCustomer).not.toHaveBeenCalled();
    expect(store["support_tickets/tk_cust_open"].timeline).toHaveLength(1);
    expect(store["support_tickets/tk_cust_open"].timeline[0].id).toBe(event.id);

    // One branch-tier staff page, generic copy, targetId = ticketId.
    expect(sendMock()).toHaveBeenCalledTimes(1);
    const [message, opts] = sendMock().mock.calls[0];
    expect(message.topic).toBe("branch_b1_tickets");
    expect(message.data).toMatchObject({
      type: "ticket_customer_reply",
      ticketId: "tk_cust_open",
      targetId: "tk_cust_open",
    });
    expect(message.notification.body).not.toContain("Any update on my refund?");
    expect(message.notification.body).not.toContain("TICK-2026-1234");
    expect(opts.purpose).toBe("operational");

    // At-most-once ledger keyed by the stable message id.
    expect(
      store[`notification_dispatch/${notificationAttemptId("staffAlerts", event.id)}`]
    ).toMatchObject({ purpose: "staffAlerts", targetId: "tk_cust_open", outcome: "sent" });

    // A duplicate delivery of the SAME persisted message id is not a page.
    await dispatchTicketEscalationAlert({
      ticketId: "tk_cust_open",
      ticketNumber: "TICK-2026-1234",
      branchId: "b1",
      escalationLevel: "L1_STORE",
      kind: "customer_reply",
      stableId: event.id,
    });
    expect(sendMock()).toHaveBeenCalledTimes(1);
  });

  it("keeps the persisted message when the staff alert transport fails", async () => {
    seedTicket("tk_alert_fail");
    sendMock().mockRejectedValueOnce(new Error("messaging/internal-error"));

    const event: any = await addTicketMessage({
      ticketId: "tk_alert_fail",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "customer",
      text: "Still waiting",
      caller: { uid: "cust_1", role: "customer" },
    });

    // The write stands; the failed alert is recorded, never retried into a
    // duplicate and never thrown into the caller.
    expect(store["support_tickets/tk_alert_fail"].timeline).toHaveLength(1);
    expect(store["support_tickets/tk_alert_fail"].timeline[0].id).toBe(event.id);
    // The page is still OWED: the durable marker survives for the scheduler.
    expect(store["support_tickets/tk_alert_fail"].pendingCustomerReplyAlertId).toBe(event.id);
    expect(
      store[`notification_dispatch/${notificationAttemptId("staffAlerts", event.id)}`]
    ).toMatchObject({ outcome: "failed", detail: "topic_delivery_incomplete" });
  });

  it("reopens a resolved ticket on a customer reply, records it, and pages staff", async () => {
    const resolution = { action: "explanation", notes: "already handled" };
    seedTicket("tk_cust_resolved", {
      status: "resolved",
      resolution,
      lastActivityAt: "old-activity",
    });

    const event: any = await addTicketMessage({
      ticketId: "tk_cust_resolved",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "customer",
      text: "It happened again",
      caller: { uid: "cust_1", role: "customer" },
    });

    const stored = store["support_tickets/tk_cust_resolved"];
    // Back in the queue and on the SLA clock; the money resolution survives.
    expect(stored.status).toBe("open");
    expect(stored.reopenedFrom).toBe("resolved");
    expect(stored.lastActivityAt).toBe("MOCK_SERVER_TIMESTAMP");
    expect(stored.resolution).toEqual(resolution);
    expect(stored.timeline).toHaveLength(2);
    expect(stored.timeline[0].id).toBe(event.id);
    expect(stored.timeline[1]).toMatchObject({
      id: `reopen_${event.id}`,
      action: "ticket_reopened",
      actorId: "cust_1",
      actorRole: "customer",
    });
    // The reopened ticket is visible to staff.
    expect(sendMock()).toHaveBeenCalledTimes(1);
    // A successful fan-out retires the retry marker in the same request.
    expect(store["support_tickets/tk_cust_resolved"].pendingCustomerReplyAlertId).toBeNull();
  });

  it("keeps the terminal guard for staff replies (no reopen, no staff alert)", async () => {
    seedTicket("tk_staff_terminal", { status: "closed" });

    await addTicketMessage({
      ticketId: "tk_staff_terminal",
      senderId: "staff_1",
      senderName: "Staff One",
      senderRole: "branch_staff",
      text: "Wrapping up.",
      caller: STAFF,
    });

    expect(store["support_tickets/tk_staff_terminal"].status).toBe("closed");
    expect(store["support_tickets/tk_staff_terminal"].timeline).toHaveLength(1);
    // A staff reply never arms the customer-reply retry marker.
    expect(store["support_tickets/tk_staff_terminal"].pendingCustomerReplyAlertId).toBeUndefined();
    // Staff-authored replies still notify the CUSTOMER only.
    expect(sendMock()).not.toHaveBeenCalled();
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
  });
});

/**
 * W10-R5-F2 — BRANCHLESS tickets.
 *
 * A ticket filed without an outlet (an app-level complaint, a brand-wide issue)
 * used to page `branch_general_tickets`, a topic that exists in NO subscriber
 * allowlist (`notifications/topics.ts`). FCM ACKs a publish to an unsubscribed
 * topic, so the dispatcher answered `sent`, the customer-reply retry marker was
 * cleared, and the staff page was silently dropped with no record that it was
 * owed. Branchless alerts now ride the `tickets_escalated` fan-out the reminder
 * scheduler already uses for every ticket.
 */
describe("branchless staff alerts (W10-R5-F2)", () => {
  const sendMock = () => vi.mocked(sendFcmMessage as any) as any;

  function seedBranchlessTicket(id: string, overrides: Record<string, any> = {}) {
    store[`support_tickets/${id}`] = {
      id,
      ticketNumber: "TICK-2026-9001",
      customerId: "cust_1",
      branchId: null,
      status: "open",
      timeline: [],
      ...overrides,
    };
  }

  it("publishes a branchless customer reply to tickets_escalated and retires the marker", async () => {
    seedBranchlessTicket("tk_branchless");

    const event: any = await addTicketMessage({
      ticketId: "tk_branchless",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "customer",
      text: "Nobody has answered me",
      caller: { uid: "cust_1", role: "customer" },
    });

    // Exactly one page, on the topic brand/support/regional devices subscribe
    // to — never the dead `branch_general_tickets` name.
    expect(sendMock()).toHaveBeenCalledTimes(1);
    const message = sendMock().mock.calls[0][0];
    expect(message.topic).toBe("tickets_escalated");
    expect(sendMock().mock.calls.map((c: any[]) => c[0].topic)).not.toContain(
      "branch_general_tickets"
    );
    // Deep link + copy stay PII-free and the payload claims no branch.
    expect(message.data).toMatchObject({
      type: "ticket_customer_reply",
      ticketId: "tk_branchless",
      targetId: "tk_branchless",
    });
    expect(message.data.branchId).toBeUndefined();
    expect(message.notification.body).not.toContain("Nobody has answered me");

    // The page is PROVEN delivered to a subscribed audience, so the durable
    // retry marker is retired in the same request.
    expect(store["support_tickets/tk_branchless"].pendingCustomerReplyAlertId).toBeNull();
    expect(
      store[`notification_dispatch/${notificationAttemptId("staffAlerts", event.id)}`]
    ).toMatchObject({ purpose: "staffAlerts", targetId: "tk_branchless", outcome: "sent" });
  });

  it("keeps the branchless retry marker when the fan-out publish fails", async () => {
    seedBranchlessTicket("tk_branchless_fail");
    sendMock().mockRejectedValueOnce(new Error("messaging/internal-error"));

    const event: any = await addTicketMessage({
      ticketId: "tk_branchless_fail",
      senderId: "cust_1",
      senderName: "Customer",
      senderRole: "customer",
      text: "Still nothing",
      caller: { uid: "cust_1", role: "customer" },
    });

    // Message persisted, marker still owed, ledger records the failure so the
    // scheduler's retry (same stable id) may re-open exactly one fan-out.
    expect(store["support_tickets/tk_branchless_fail"].timeline).toHaveLength(1);
    expect(store["support_tickets/tk_branchless_fail"].pendingCustomerReplyAlertId).toBe(
      event.id
    );
    expect(
      store[`notification_dispatch/${notificationAttemptId("staffAlerts", event.id)}`]
    ).toMatchObject({ outcome: "failed", detail: "topic_delivery_incomplete" });
  });

  it("dedupes a branchless L1 escalation to ONE publish, not two", async () => {
    seedBranchlessTicket("tk_branchless_esc");

    await escalateTicket({
      ticketId: "tk_branchless_esc",
      targetTier: "brand_support",
      reason: "no outlet",
      escalatedBy: "staff_1",
      escalatedByName: "Staff One",
      caller: { uid: "staff_1", role: "support" },
    });

    // brand_support is L2: regional_managers + tickets_escalated, and NO branch
    // copy because the ticket names no branch.
    const topics = sendMock()
      .mock.calls.map((c: any[]) => c[0].topic)
      .sort();
    expect(topics).toEqual(["regional_managers", "tickets_escalated"]);

    // A branchless L1 alert resolves to tickets_escalated, which the escalation
    // half also targets: the fan-out is a SET, so it must page once.
    sendMock().mockClear();
    await dispatchTicketEscalationAlert({
      ticketId: "tk_branchless_esc",
      ticketNumber: "TICK-2026-9001",
      escalationLevel: "L1_STORE",
      kind: "escalation",
      stableId: "esc_branchless_l1",
    });
    expect(sendMock()).toHaveBeenCalledTimes(1);
    expect(sendMock().mock.calls[0][0].topic).toBe("tickets_escalated");
  });

  it("only ever routes to topics a real staff device can subscribe to", () => {
    // Drift guard for the vocabulary split: topics.ts is the ONLY subscriber
    // allowlist, so a resolver output it cannot admit is a page nobody receives.
    const topics = [
      resolveEscalationTopic("L1_STORE"),
      resolveEscalationTopic("L1_STORE", "b1"),
      resolveEscalationTopic("L2_REGIONAL"),
      resolveEscalationTopic("L2_REGIONAL", "b1"),
      resolveEscalationTopic("L3_EXECUTIVE"),
      resolveEscalationTopic("L3_EXECUTIVE", "b1"),
    ];
    const audiences = [
      { role: "brand_owner", isBrandAdmin: true },
      { role: "support" },
      { role: "regional_manager", branchIds: ["b1"] },
      { role: "branch_staff", branchIds: ["b1"] },
      { role: "branch_owner", branchIds: ["b1"] },
    ];
    for (const topic of topics) {
      const reachable = audiences.some((caller) =>
        filterSubscribableTopics([topic], caller).includes(topic)
      );
      expect(reachable, `${topic} has no subscribable audience`).toBe(true);
    }
  });
});

describe("customer-visible escalation publisher", () => {
  it("notifies the customer generically after the escalation commits", async () => {
    seedTicket("tk_esc");

    const result = await escalateTicket({
      ticketId: "tk_esc",
      targetTier: "brand_support",
      reason: "Customer's phone 9876543210 and flat 4B Shivalik Plaza",
      escalatedBy: "staff_1",
      escalatedByName: "Staff One",
      caller: { uid: "staff_1", role: "support" },
    });

    expect(result.success).toBe(true);
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    const [request] = sentRequests();
    expect(request.uid).toBe("cust_1");
    expect(request.opts.purpose).toBe("supportReplies");
    expect(request.data).toEqual({ type: "ticket_escalated", targetId: "tk_esc" });
    // No internal tier name, no ticket number, no operator free text.
    expect(request.body).toBe(SUPPORT_ESCALATION_BODY);
    expect(request.body).not.toContain("brand support");
    expect(request.body).not.toContain("TICK-2026-1234");
    expect(request.body).not.toContain("9876543210");
    expect(request.body).not.toContain("Shivalik");
    // Escalation reached the DB before the push.
    expect((coreCalls[0].ticket["support_tickets/tk_esc"] as any).status).toBe("escalated");
  });

  it("does not re-page on a retried escalation transition", async () => {
    seedTicket("tk_esc2");
    const caller = { uid: "staff_1", role: "support" };

    await escalateTicket({
      ticketId: "tk_esc2",
      targetTier: "brand_support",
      reason: "first",
      escalatedBy: "staff_1",
      escalatedByName: "Staff One",
      caller,
    });
    // The monotonic guard refuses the replay before any side effect.
    await expect(
      escalateTicket({
        ticketId: "tk_esc2",
        targetTier: "brand_support",
        reason: "replay",
        escalatedBy: "staff_1",
        escalatedByName: "Staff One",
        caller,
      })
    ).rejects.toMatchObject({ code: "TICKET_ESCALATION_NOT_UPWARD" });

    expect(pushToCustomer).toHaveBeenCalledTimes(1);
  });

  it("pages the escalation tier once on manual escalation and never on replay", async () => {
    seedTicket("tk_manual_esc");
    const caller = { uid: "staff_1", role: "support" };
    const send = vi.mocked(sendFcmMessage as any) as any;

    await escalateTicket({
      ticketId: "tk_manual_esc",
      targetTier: "brand_support",
      reason: "customer phone 9876543210",
      escalatedBy: "staff_1",
      escalatedByName: "Staff One",
      caller,
    });

    // The customer notice is unchanged...
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    // ...and the tier is paged on its topic, the shared escalation topic and
    // the branch topic.
    expect(send).toHaveBeenCalledTimes(3);
    const topics = send.mock.calls.map((c: any[]) => c[0].topic).sort();
    expect(topics).toEqual(["branch_b1_tickets", "regional_managers", "tickets_escalated"]);
    const regional = send.mock.calls
      .map((c: any[]) => c[0])
      .find((m: any) => m.topic === "regional_managers");
    expect(regional.notification.body).not.toContain("9876543210");
    // Stale minute claims from the old dispatcher copy are gone.
    expect(regional.notification.body).not.toContain("15m");
    expect(regional.data).toMatchObject({
      type: "ticket_escalated",
      ticketId: "tk_manual_esc",
    });

    // At-most-once ledger keyed by the stable transition id.
    expect(
      store[
        `notification_dispatch/${notificationAttemptId(
          "staffAlerts",
          "esc_tk_manual_esc_brand_support"
        )}`
      ]
    ).toMatchObject({ outcome: "sent", targetId: "tk_manual_esc" });

    // A direct replay of the same transition is a no-op...
    await dispatchTicketEscalationAlert({
      ticketId: "tk_manual_esc",
      ticketNumber: "TICK-2026-1234",
      branchId: "b1",
      escalationLevel: "L2_REGIONAL",
      stableId: "esc_tk_manual_esc_brand_support",
    });
    expect(send).toHaveBeenCalledTimes(3);

    // ...and the service retry is refused before any side effect.
    await expect(
      escalateTicket({
        ticketId: "tk_manual_esc",
        targetTier: "brand_support",
        reason: "replay",
        escalatedBy: "staff_1",
        escalatedByName: "Staff One",
        caller,
      })
    ).rejects.toMatchObject({ code: "TICKET_ESCALATION_NOT_UPWARD" });
    expect(send).toHaveBeenCalledTimes(3);
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
  });
});

describe("resolution publisher", () => {
  it("drops the ticket number from resolution copy and classifies the send", async () => {
    seedTicket("tk_res");

    const result: any = await resolveTicket({
      ticketId: "tk_res",
      resolvedBy: "staff_1",
      resolvedByName: "Staff One",
      action: "explanation",
      notes: "Explained and closed.",
      caller: { uid: "staff_1", role: "support" },
    });

    expect(result.success).toBe(true);
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    const [request] = sentRequests();
    expect(request.uid).toBe("cust_1");
    expect(request.opts.purpose).toBe("supportReplies");
    expect(request.data).toEqual({ type: "ticket_resolved", targetId: "tk_res" });
    expect(request.body).not.toContain("TICK-2026-1234");
    expect(request.body).not.toContain("tk_res");
    expect(request.body).toContain("resolved");
  });

  it("names the refund only when money actually moved", () => {
    expect(supportResolutionBody(false)).not.toContain("refund");
    expect(supportResolutionBody(true)).toContain("refund");
  });
});

describe("note-only resolution publisher (resolveTicketNote)", () => {
  it("pages the customer once when a non-money note closes the ticket", async () => {
    seedTicket("tk_note");

    const result: any = await resolveTicketNote({
      ticketId: "tk_note",
      resolution: "Explained the delay; nothing to refund.",
      caller: { uid: "staff_1", role: "support" },
    });

    expect(result).toEqual({ success: true, ticketId: "tk_note" });
    // The close is persisted before the push.
    expect(store["support_tickets/tk_note"].status).toBe("resolved");
    expect(store["support_tickets/tk_note"].resolution).toBe(
      "Explained the delay; nothing to refund."
    );
    expect(pushToCustomer).toHaveBeenCalledTimes(1);

    const [request] = sentRequests();
    expect(request.uid).toBe("cust_1");
    expect(request.opts.purpose).toBe("supportReplies");
    expect(request.data).toEqual({ type: "ticket_resolved", targetId: "tk_note" });
    // Generic copy: no staff note, no ticket number, no refund claim.
    expect(request.body).not.toContain("Explained the delay");
    expect(request.body).not.toContain("TICK-2026-1234");
    expect(request.body).not.toContain("refund");
    // Push happened after the commit.
    expect((coreCalls[0].ticket["support_tickets/tk_note"] as any).status).toBe("resolved");
  });

  it("does not push a second time for a duplicate note-resolution attempt", async () => {
    seedTicket("tk_note_dup");
    const caller = { uid: "staff_1", role: "support" };

    await resolveTicketNote({ ticketId: "tk_note_dup", resolution: "Closed once.", caller });
    await expect(
      resolveTicketNote({ ticketId: "tk_note_dup", resolution: "Closed twice.", caller })
    ).rejects.toMatchObject({ code: "TICKET_NOT_PENDING" });

    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    // The record still reflects the FIRST resolution.
    expect(store["support_tickets/tk_note_dup"].resolution).toBe("Closed once.");
  });

  it("keeps the persisted note when the push fails, and never retries it", async () => {
    seedTicket("tk_note_fail");
    pushToCustomer.mockRejectedValueOnce(new Error("messaging/internal-error"));

    const result: any = await resolveTicketNote({
      ticketId: "tk_note_fail",
      resolution: "Closed while FCM was down.",
      caller: { uid: "staff_1", role: "support" },
    });

    expect(result.success).toBe(true);
    expect(store["support_tickets/tk_note_fail"].status).toBe("resolved");
    expect(store["support_tickets/tk_note_fail"].resolution).toBe("Closed while FCM was down.");

    const attempts = Object.keys(store).filter((k) => k.startsWith("notification_dispatch/supportReplies:"));
    expect(attempts).toHaveLength(1);
    const attempt = store[attempts[0]];
    expect(attempt.outcome).toBe("unknown");
    expect(attempt.detail).toBe("sender_threw");
    // A replay is refused by the terminal-status guard, so no second push.
    await expect(
      resolveTicketNote({
        ticketId: "tk_note_fail",
        resolution: "retry",
        caller: { uid: "staff_1", role: "support" },
      })
    ).rejects.toMatchObject({ code: "TICKET_NOT_PENDING" });
    expect(pushToCustomer).toHaveBeenCalledTimes(1);
  });

  it("shares one resolution transition id shape with the money path (no cross-path double push)", async () => {
    seedTicket("tk_note_cross");
    await resolveTicketNote({
      ticketId: "tk_note_cross",
      resolution: "Closed by note.",
      caller: { uid: "staff_1", role: "support" },
    });

    // The money path on an already-closed ticket refuses before any side effect.
    await expect(
      resolveTicket({
        ticketId: "tk_note_cross",
        resolvedBy: "staff_1",
        resolvedByName: "Staff One",
        action: "explanation",
        notes: "money-style close",
        caller: { uid: "staff_1", role: "support" },
      })
    ).rejects.toMatchObject({ code: "TICKET_ALREADY_RESOLVED" });

    expect(pushToCustomer).toHaveBeenCalledTimes(1);
    const attempts = Object.keys(store).filter((k) =>
      k.startsWith("notification_dispatch/supportReplies:res_tk_note_cross_")
    );
    expect(attempts).toHaveLength(1);
  });

  it("keeps the staff/branch authorization boundary and pushes nothing on refusal", async () => {
    seedTicket("tk_note_auth", { branchId: "b1" });

    // Non-staff caller.
    await expect(
      resolveTicketNote({
        ticketId: "tk_note_auth",
        resolution: "customer self-close",
        caller: { uid: "cust_1", role: "customer" },
      })
    ).rejects.toMatchObject({ code: "TICKET_FORBIDDEN" });

    // Scoped staff outside the ticket's branch.
    await expect(
      resolveTicketNote({
        ticketId: "tk_note_auth",
        resolution: "other branch",
        caller: { uid: "staff_2", role: "branch_staff", branchIds: ["b2"] },
      })
    ).rejects.toMatchObject({ code: "TICKET_FORBIDDEN" });

    expect(pushToCustomer).not.toHaveBeenCalled();
    expect(store["support_tickets/tk_note_auth"].status).toBe("open");
  });
});
