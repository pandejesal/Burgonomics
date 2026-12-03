import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * F8 (session 20261129, third-verifier CONFIRMED, High): deletion must not leave
 * customer free text behind.
 *
 * The module's own contract says "No NAME, phone, address, email or free text
 * survives", and the shipped copy promises the customer "all other personal data
 * is removed immediately". What the scrub actually did:
 *   - support_tickets: rewrote customerName/phone and timeline actorName, but kept
 *     `subject` and `description` - the two fields a customer types their own
 *     phone number and address into;
 *   - chats: rewrote senderName on messages and the thread's participantNames /
 *     title, but kept every message `text` and the thread's `lastMessageText`;
 *   - support_feedback: never queried at all, so `comment` (customer free text)
 *     survived untouched.
 *
 * These tests drive the real writer against the same in-memory Firestore fake the
 * neighbouring suite uses (equality + array-contains queries, subcollections).
 */
const { store, mockDb } = vi.hoisted(() => {
  const store = new Map<string, any>();

  const matches = (data: any, filters: Array<[string, string, any]>) =>
    filters.every(([field, op, value]) => {
      const current = data?.[field];
      if (op === "==") return current === value;
      if (op === "array-contains") return Array.isArray(current) && current.includes(value);
      return false;
    });

  function mergeWrite(target: any, patch: Record<string, any>, merge: boolean): any {
    const next = merge && target ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === "MOCK_DELETE") delete next[key];
      else next[key] = value;
    }
    return next;
  }

  function docRef(path: string) {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      set: async (data: any, options?: any) => {
        store.set(path, mergeWrite(store.get(path), data, !!options?.merge));
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
    };
    return ref;
  }

  function collectionRef(name: string, filters: Array<[string, string, any]> = []) {
    const api: any = {
      doc: (id?: string) => docRef(`${name}/${id ?? `auto_${filters.length}`}`),
      add: async (data: any) => {
        const id = `auto_${store.size + 1}`;
        store.set(`${name}/${id}`, { ...data });
        return docRef(`${name}/${id}`);
      },
      where: (field: string, op: string, value: any) =>
        collectionRef(name, [...filters, [field, op, value]]),
      limit: () => collectionRef(name, filters),
      get: async () => {
        const docs = [...store.entries()]
          .filter(([path, data]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes("/"))
          .filter(([, data]) => matches(data, filters))
          .map(([path, data]) => ({ id: path.split("/").pop(), data: () => data, ref: docRef(path) }));
        return { empty: docs.length === 0, docs };
      },
    };
    return api;
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
  };
  return { store, mockDb };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => mockDb);
  firestore.FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    increment: (n: number) => n,
    delete: () => "MOCK_DELETE",
    arrayUnion: (v: any) => v,
  };
  // Account erasure also deletes support-evidence/{uid}/** from Cloud Storage;
  // this suite seeds no objects, so the empty prefix is a no-op SUCCESS.
  const storage: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  return {
    default: {
      firestore: vi.fn(() => mockDb),
      auth: vi.fn(() => ({})),
      storage,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore,
    auth: vi.fn(() => ({})),
    storage,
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
vi.mock("../src/modules/audit/auditLog", () => ({ writeAuditLog: vi.fn(async () => undefined) }));

import { anonymiseDeletedUserPii } from "../src/modules/auth/accountAnonymisation";

const UID = "uid_free_text";
const REDACTED = "[redacted: account deleted]";

beforeEach(() => {
  store.clear();
  store.set(`users/${UID}`, { uid: UID, name: "Asha Verma" });
  store.set(`support_tickets/tkt_1`, {
    customerId: UID,
    customerName: "Asha Verma",
    customerPhone: "+919800000002",
    subject: "Asha at 12 Shivalik Plaza",
    description: "My address is 12 Shivalik Plaza, call me on 98000 00002",
    timeline: [
      {
        action: "ticket_created",
        actorId: UID,
        actorName: "Asha Verma",
        actorRole: "customer",
        message: "Ticket raised: Asha at 12 Shivalik Plaza",
        timestamp: "2026-11-01T10:00:00.000Z",
      },
      {
        action: "staff_reply",
        actorId: "staff_1",
        actorName: "Support",
        actorRole: "support",
        message: "We are looking into this.",
        timestamp: "2026-11-01T10:05:00.000Z",
      },
    ],
  });
  store.set("chats/chat_1", {
    participantIds: [UID, "staff_1"],
    participantNames: { [UID]: "Asha Verma", staff_1: "Support" },
    lastMessageSender: "Asha Verma",
    lastMessageText: "my number is 98000 00002",
  });
  store.set("chats/chat_1/messages/m1", {
    senderId: UID,
    senderName: "Asha Verma",
    text: "my number is 98000 00002, flat 12 Shivalik Plaza",
  });
  store.set("chats/chat_1/messages/m2", {
    senderId: "staff_1",
    senderName: "Support",
    text: "Noted, thank you.",
  });
  store.set("support_feedback/fb_1", {
    id: "fb_1",
    customerId: UID,
    rating: 5,
    comment: "Great food. Reach me on 98000 00002, Asha.",
    orderId: "ord_1",
  });
});

describe("deletion removes customer free text (F8)", () => {
  it("redacts the ticket subject, description and the customer's timeline message", async () => {
    await anonymiseDeletedUserPii(UID);
    const ticket = store.get("support_tickets/tkt_1");

    expect(ticket.subject).toBe(REDACTED);
    expect(ticket.description).toBe(REDACTED);

    const [created, staffReply] = ticket.timeline;
    expect(created.message).toBe(REDACTED);
    expect(created.actorName).toBe("Deleted User");
    expect(created.actorId).toBeUndefined();
    // The staff reply is not ours to rewrite.
    expect(staffReply.message).toBe("We are looking into this.");
    expect(staffReply.actorName).toBe("Support");
  });

  it("redacts the customer's chat messages and the thread's last-message preview", async () => {
    await anonymiseDeletedUserPii(UID);

    const mine = store.get("chats/chat_1/messages/m1");
    expect(mine.text).toBe(REDACTED);
    expect(mine.senderName).toBe("Deleted User");

    const theirs = store.get("chats/chat_1/messages/m2");
    expect(theirs.text).toBe("Noted, thank you.");

    const thread = store.get("chats/chat_1");
    expect(thread.lastMessageText).toBe(REDACTED);
  });

  it("scrubs the support_feedback comment", async () => {
    await anonymiseDeletedUserPii(UID);
    const feedback = store.get("support_feedback/fb_1");
    expect(feedback.comment).toBe(REDACTED);
    // Non-personal business facts survive.
    expect(feedback.rating).toBe(5);
    expect(feedback.orderId).toBe("ord_1");
  });

  it("is idempotent and reports the feedback it scrubbed", async () => {
    const first = await anonymiseDeletedUserPii(UID);
    expect(first.feedback).toBe(1);
    const snapshot = JSON.stringify([...store.entries()].sort());
    await anonymiseDeletedUserPii(UID);
    expect(JSON.stringify([...store.entries()].sort())).toBe(snapshot);
  });
});
