import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * IDEMPOTENCY — retry-safe customer writes (ticket create + ticket message).
 *
 * FOUND BY AUDIT: every customer write minted its document id from the clock
 * (`tkt_${Date.now()}_${random}`) and every message from `crypto.randomUUID()`.
 * A request that COMMITTED but whose response was lost (client timeout,
 * dropped connection, app killed mid-await) looked identical to one that never
 * arrived, so the user's retry created a SECOND ticket / message — and, for a
 * reply, paged staff/customer again.
 *
 * These cases pin the fix:
 *  - same key + same user  -> same document, one allocation, no second push
 *  - different key         -> a separate ticket
 *  - same key, other user  -> a separate ticket (uid is inside the hash)
 *  - no key                -> legacy behaviour (new document every time)
 *  - malformed key         -> typed 400 before any write
 *  - replay                -> never re-runs the spam ceiling that exists to
 *                             rate-limit NEW load only
 */

const h = vi.hoisted(() => {
  const store: Record<string, any> = {};

  /** Apply a Firestore-shaped write, expanding the arrayUnion sentinel. */
  const applyWrite = (path: string, data: Record<string, any>, opts?: { merge?: boolean }) => {
    const base = opts?.merge && store[path] ? { ...store[path] } : {};
    const target = store[path] ? base : {};
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && "__arrayUnion" in (value as any)) {
        const existing = Array.isArray(target[key]) ? target[key] : [];
        const extra = (value as any).__arrayUnion;
        target[key] = [...existing, ...(Array.isArray(extra) ? extra : [extra])];
      } else {
        target[key] = value;
      }
    }
    store[path] = target;
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(store, path),
        data: () => (store[path] ? { ...store[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: Record<string, any>, opts?: { merge?: boolean }) => {
        applyWrite(path, data, opts);
      }),
      update: vi.fn(async (data: Record<string, any>) => {
        applyWrite(path, data, { merge: true });
      }),
      collection: (sub: string) => colRef(`${path}/${sub}`),
    };
  };

  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push([field, op, value]);
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      get: vi.fn(async () => {
        const docs = Object.keys(store)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              filters.every(([field, op, value]) =>
                op === "==" ? store[p]?.[field] === value : true
              )
          )
          .map((p) => {
            const id = p.slice(col.length + 1);
            return { id, exists: true, ref: docRef(col, id), data: () => store[p] };
          });
        return { docs, empty: docs.length === 0 };
      }),
    };
    return q;
  };

  const colRef = (col: string): any => ({
    doc: (id: string) => docRef(col, id),
    where: (field: string, op: string, value: any) => query(col).where(field, op, value),
  });

  const mockDb: any = {
    collection: (col: string) => colRef(col),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      })
    ),
  };

  return { store, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (...items: any[]) => ({
      __arrayUnion: items.length === 1 ? items[0] : items,
    }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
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

// The source imports the modular subpath entrypoints, so project the legacy
// root-namespace double above onto each of them.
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

// Count the pushes instead of running the FCM stack: the point of these cases is
// that a REPLAY dispatches nothing at all.
const notifySpies = vi.hoisted(() => ({
  reply: vi.fn(async () => "sent"),
  escalation: vi.fn(async () => "sent"),
}));
vi.mock("../src/modules/tickets/supportNotifications", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, notifySupportReply: notifySpies.reply };
});
vi.mock("../src/modules/tickets/notificationDispatcher", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, dispatchTicketEscalationAlert: notifySpies.escalation };
});

import {
  createTicket,
  addTicketMessage,
  normalizeIdempotencyKey,
  deriveIdempotentDocId,
} from "../src/modules/tickets/tickets.service";

const baseTicket = {
  customerName: "Test Customer",
  branchId: "branch_sg_1",
  category: "food_quality" as const,
  subject: "Cold fries on arrival",
  description: "The fries were cold when the rider arrived.",
};

const KEY_A = "retry-key-aaaa-0001";
const KEY_B = "retry-key-bbbb-0002";

function ticketPaths(uid?: string) {
  return Object.keys(h.store).filter(
    (p) => p.startsWith("support_tickets/") && (!uid || p.startsWith(`support_tickets/tkt_${uid}_`)),
  );
}

function reset() {
  for (const key of Object.keys(h.store)) delete h.store[key];
  notifySpies.reply.mockClear();
  notifySpies.escalation.mockClear();
}
beforeEach(reset);

describe("ticket create — idempotent retries", () => {
  it("returns the SAME ticket for a retried key and allocates one document", async () => {
    const first = await createTicket({ ...baseTicket, customerId: "u_a", idempotencyKey: KEY_A });
    const second = await createTicket({ ...baseTicket, customerId: "u_a", idempotencyKey: KEY_A });

    expect(first.id).toBe(second.id);
    expect(first.ticketNumber).toBe(second.ticketNumber);
    expect((second as any).idempotentReplay).toBe(true);
    expect(ticketPaths()).toHaveLength(1);
    // One ticket number was burnt, not two.
    expect(first.id).toBe(deriveIdempotentDocId("tkt", "u_a", KEY_A));

    // The stored document is the first attempt's (the retry wrote nothing).
    const stored = h.store[`support_tickets/${first.id}`];
    expect(stored.subject).toBe(baseTicket.subject);
    expect(stored.customerId).toBe("u_a");
  });

  it("refuses a reused key whose ticket content differs (no silent fake success)", async () => {
    const first = await createTicket({ ...baseTicket, customerId: "u_conflict", idempotencyKey: KEY_A });
    await expect(
      createTicket({
        ...baseTicket,
        customerId: "u_conflict",
        idempotencyKey: KEY_A,
        subject: "A completely different complaint",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
    expect(ticketPaths("u_conflict")).toEqual([`support_tickets/${first.id}`]);
  });

  it("creates a separate ticket for a different key", async () => {
    const a = await createTicket({ ...baseTicket, customerId: "u_a", idempotencyKey: KEY_A });
    const b = await createTicket({ ...baseTicket, customerId: "u_a", idempotencyKey: KEY_B });

    expect(a.id).not.toBe(b.id);
    expect(ticketPaths()).toHaveLength(2);
  });

  it("binds the caller uid into the hash: another user's key never hits this ticket", async () => {
    const mine = await createTicket({ ...baseTicket, customerId: "u_a", idempotencyKey: KEY_A });
    const theirs = await createTicket({ ...baseTicket, customerId: "u_b", idempotencyKey: KEY_A });

    expect(theirs.id).not.toBe(mine.id);
    expect(ticketPaths("u_a")).toEqual([`support_tickets/${mine.id}`]);
    expect(ticketPaths("u_b")).toEqual([`support_tickets/${theirs.id}`]);
  });

  it("keeps the legacy behaviour when no key is sent (new document every time)", async () => {
    const a = await createTicket({ ...baseTicket, customerId: "u_legacy" });
    const b = await createTicket({ ...baseTicket, customerId: "u_legacy" });

    expect(a.id).not.toBe(b.id);
    expect(a.id.startsWith("tkt_u_legacy_")).toBe(false);
    expect(a.id.startsWith("tkt_")).toBe(true);
    expect(ticketPaths()).toHaveLength(2);
    expect((a as any).idempotentReplay).toBeUndefined();
  });

  it("does not re-run the spam ceiling for a replay (it gates NEW load only)", async () => {
    const created = await createTicket({ ...baseTicket, customerId: "u_spam", idempotencyKey: KEY_A });
    // Three recent tickets now exist for this customer besides the keyed one
    // (the harness stores serverTimestamp as a sentinel string, which the guard
    // cannot age), so a NEW create is refused with 429.
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      h.store[`support_tickets/seeded_${i}`] = {
        customerId: "u_spam",
        status: "resolved",
        createdAt: now - i * 1000,
      };
    }

    await expect(
      createTicket({ ...baseTicket, customerId: "u_spam", idempotencyKey: KEY_B }),
    ).rejects.toThrow(/created 3 tickets in 10m/);

    const replay = await createTicket({ ...baseTicket, customerId: "u_spam", idempotencyKey: KEY_A });
    expect(replay.id).toBe(created.id);
    expect(ticketPaths("u_spam")).toHaveLength(1);
  });

  it("refuses a malformed key with a typed 400 before any write", async () => {
    await expect(
      createTicket({ ...baseTicket, customerId: "u_bad", idempotencyKey: "short" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID", statusCode: 400 });
    await expect(
      createTicket({ ...baseTicket, customerId: "u_bad", idempotencyKey: "key with spaces" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID", statusCode: 400 });
    await expect(
      // Non-string key (a JSON body can carry anything).
      createTicket({ ...baseTicket, customerId: "u_bad", idempotencyKey: 12345678 as any }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID", statusCode: 400 });
    expect(ticketPaths()).toHaveLength(0);
  });
});

describe("ticket message — idempotent retries", () => {
  const seedTicket = (customerId = "u_msg") => {
    const path = "support_tickets/tkt_msg_1";
    h.store[path] = {
      id: "tkt_msg_1",
      ticketNumber: "TICK-2026-9001",
      customerId,
      branchId: "branch_sg_1",
      status: "open",
      assignedTo: { tier: "branch" },
      timeline: [],
    };
    return path;
  };

  it("stores ONE message for a retried key and pushes once", async () => {
    seedTicket();
    const caller = { uid: "u_msg", role: "customer" };
    const params = { ticketId: "tkt_msg_1", senderRole: "customer", text: "Any update?", caller };

    const first = await addTicketMessage({ ...params, idempotencyKey: KEY_A });
    const second = await addTicketMessage({ ...params, idempotencyKey: KEY_A });

    expect(second.id).toBe(first.id);
    expect(first.id).toBe(deriveIdempotentDocId("msg", "u_msg", KEY_A));
    const stored = h.store["support_tickets/tkt_msg_1"];
    expect(stored.timeline).toHaveLength(1);
    expect(stored.timeline[0].id).toBe(first.id);
    // The customer push fires exactly once (the replay dispatches nothing).
    expect(notifySpies.reply).toHaveBeenCalledTimes(1);
  });

  it("refuses a reused key whose MESSAGE text differs", async () => {
    seedTicket();
    const caller = { uid: "u_msg", role: "customer" };
    const params = { ticketId: "tkt_msg_1", senderRole: "customer", text: "Any update?", caller };
    await addTicketMessage({ ...params, idempotencyKey: KEY_A });
    await expect(
      addTicketMessage({ ...params, idempotencyKey: KEY_A, text: "A different question" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
    expect(h.store["support_tickets/tkt_msg_1"].timeline).toHaveLength(1);
    expect(notifySpies.reply).toHaveBeenCalledTimes(1);
  });

  it("appends two distinct messages for two different keys", async () => {
    seedTicket();
    const caller = { uid: "u_msg", role: "customer" };
    const params = { ticketId: "tkt_msg_1", senderRole: "customer", text: "Hello", caller };

    const a = await addTicketMessage({ ...params, idempotencyKey: KEY_A });
    const b = await addTicketMessage({ ...params, idempotencyKey: KEY_B, text: "Second question" });

    expect(a.id).not.toBe(b.id);
    expect(h.store["support_tickets/tkt_msg_1"].timeline).toHaveLength(2);
    expect(notifySpies.reply).toHaveBeenCalledTimes(2);
  });

  it("keeps the legacy behaviour without a key (two sends, two messages)", async () => {
    seedTicket();
    const caller = { uid: "u_msg", role: "customer" };
    const params = { ticketId: "tkt_msg_1", senderRole: "customer", text: "Hello", caller };

    await addTicketMessage(params);
    await addTicketMessage(params);

    expect(h.store["support_tickets/tkt_msg_1"].timeline).toHaveLength(2);
    expect(notifySpies.reply).toHaveBeenCalledTimes(2);
  });

  it("refuses a malformed key before touching the thread", async () => {
    seedTicket();
    const caller = { uid: "u_msg", role: "customer" };
    await expect(
      addTicketMessage({
        ticketId: "tkt_msg_1",
        senderRole: "customer",
        text: "Hello",
        caller,
        idempotencyKey: "nope",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_INVALID", statusCode: 400 });
    expect(h.store["support_tickets/tkt_msg_1"].timeline).toHaveLength(0);
  });
});

describe("normalizeIdempotencyKey", () => {
  it("trims, accepts the documented charset and rejects everything else", () => {
    expect(normalizeIdempotencyKey(undefined, "x")).toBeNull();
    expect(normalizeIdempotencyKey(null, "x")).toBeNull();
    expect(normalizeIdempotencyKey("  retry-key-1234  ", "x")).toBe("retry-key-1234");
    expect(normalizeIdempotencyKey("a".repeat(128), "x")).toHaveLength(128);
    expect(() => normalizeIdempotencyKey("a".repeat(7), "x")).toThrow();
    expect(() => normalizeIdempotencyKey("a".repeat(129), "x")).toThrow();
    expect(() => normalizeIdempotencyKey("bad key", "x")).toThrow();
    expect(() => normalizeIdempotencyKey({}, "x")).toThrow();
  });

  it("derives stable, uid-scoped, prefix-preserving document ids", () => {
    const id = deriveIdempotentDocId("tkt", "u_a", KEY_A);
    expect(id).toBe(deriveIdempotentDocId("tkt", "u_a", KEY_A));
    expect(id.startsWith("tkt_u_a_")).toBe(true);
    expect(deriveIdempotentDocId("tkt", "u_b", KEY_A)).not.toBe(id);
    expect(deriveIdempotentDocId("fb", "u_a", KEY_A)).not.toBe(
      deriveIdempotentDocId("tkt", "u_a", KEY_A),
    );
  });
});

  it("refuses a reused key whose DESCRIPTION was edited (the old replay lost the edit)", async () => {
    // A draft key is minted per draft. A submit that committed but lost its
    // response, followed by an EDITED description and a retry, used to replay
    // the FIRST ticket as success - the edit vanished. The comparison now
    // covers description (and priority), so the edited retry is a conflict.
    const first = await createTicket({ ...baseTicket, customerId: "u_edit", idempotencyKey: KEY_B });
    await expect(
      createTicket({
        ...baseTicket,
        customerId: "u_edit",
        idempotencyKey: KEY_B,
        description: "Different details: the drink was missing too.",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
    expect(ticketPaths("u_edit")).toEqual([`support_tickets/${first.id}`]);
  });

  it("still replays when the whole payload is identical", async () => {
    const first = await createTicket({ ...baseTicket, customerId: "u_same", idempotencyKey: KEY_B });
    const second = await createTicket({ ...baseTicket, customerId: "u_same", idempotencyKey: KEY_B });
    expect(second.id).toBe(first.id);
    expect((second as any).idempotentReplay).toBe(true);
  });
