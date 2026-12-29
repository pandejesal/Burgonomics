import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * ATOMIC TICKET BURST GUARD — 3 per 10 minutes, enforced inside the ticket write
 * transaction on `support_ticket_rate_limits/{customerId}`.
 *
 * Pins the race fix: before the counter lived inside the create transaction,
 * 20 parallel POST /tickets/create calls all read `recent < 3` before any write
 * and ALL committed. Here `runTransaction` is an OPTIMISTIC version-checked
 * transaction engine (reads yield to the microtask/macrotask loop so concurrent
 * callbacks genuinely interleave; conflicting read versions roll back the
 * buffered writes and re-run the callback) — not a global mutex — so a broken
 * non-atomic implementation fails these tests.
 */

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const versions = new Map<string, number>();
  const stats = { txRuns: 0, txRetries: 0 };

  const clone = (v: any): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const applySet = (path: string, data: any, opts?: { merge?: boolean }) => {
    const next =
      opts?.merge && docs.has(path) ? { ...clone(docs.get(path)), ...clone(data) } : clone(data);
    docs.set(path, next);
    versions.set(path, (versions.get(path) || 0) + 1);
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        const exists = docs.has(path);
        return {
          exists,
          id,
          ref: docRef(col, id),
          data: () => (exists ? clone(docs.get(path)) : undefined),
        };
      },
      set: async (data: any, opts?: any) => applySet(path, data, opts),
      update: async (data: any) => applySet(path, data, { merge: true }),
    };
  };

  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    let orderField: string | null = null;
    let orderDir = "asc";
    let limitN: number | null = null;
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      orderBy: (f: string, dir: string) => {
        orderField = f;
        orderDir = dir;
        return q;
      },
      limit: (n: number) => {
        limitN = n;
        return q;
      },
      get: async () => {
        let rows = [...docs.keys()]
          .filter((p) => p.startsWith(`${col}/`) && !p.slice(col.length + 1).includes("/"))
          .filter((p) =>
            filters.every(([f, op, v]) => (op === "==" ? docs.get(p)?.[f] === v : true))
          )
          .map((p) => {
            const id = p.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => clone(docs.get(p)) };
          });
        if (orderField) {
          rows = rows.sort((a, b) => {
            const av = a.data()?.[orderField!] ?? 0;
            const bv = b.data()?.[orderField!] ?? 0;
            return orderDir === "desc" ? bv - av : av - bv;
          });
        }
        if (limitN !== null) rows = rows.slice(0, limitN);
        return { docs: rows, size: rows.length, empty: rows.length === 0 };
      },
    };
    return q;
  };

  const runTransaction = async (fn: any) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      stats.txRuns++;
      if (attempt > 0) stats.txRetries++;
      const readVersions = new Map<string, number>();
      const buffered: Array<() => void> = [];
      const tx: any = {
        get: async (ref: any) => {
          // Force real interleaving between concurrent transaction callbacks.
          await new Promise((resolve) => setImmediate(resolve));
          const p: string = ref.path;
          readVersions.set(p, versions.get(p) || 0);
          const exists = docs.has(p);
          return {
            exists,
            id: ref.id,
            ref,
            data: () => (exists ? clone(docs.get(p)) : undefined),
          };
        },
        set: (ref: any, data: any, opts?: any) => {
          buffered.push(() => applySet(ref.path, data, opts));
          return tx;
        },
        update: (ref: any, data: any) => {
          buffered.push(() => applySet(ref.path, data, { merge: true }));
          return tx;
        },
      };

      const result = await fn(tx);

      // Atomic check-and-apply section (no awaits between check and commit).
      let conflict = false;
      for (const [p, v] of readVersions) {
        if ((versions.get(p) || 0) !== v) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      for (const apply of buffered) apply();
      return result;
    }
    throw new Error("In-memory transaction exhausted retries");
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (f: string, op: string, v: any) => query(col).where(f, op, v),
    }),
    runTransaction,
  };

  return { docs, versions, stats, mockDb, runTransaction };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (...items: any[]) => ({ __arrayUnion: items }),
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

vi.mock("../src/modules/payments/razorpay.service", () => ({
  autoRefund: vi.fn(async () => ({ refunded: false })),
}));
vi.mock("../src/modules/tickets/supportNotifications", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    notifySupportEscalation: vi.fn(async () => "sent"),
    notifySupportReply: vi.fn(async () => "sent"),
    notifySupportResolution: vi.fn(async () => "sent"),
  };
});
vi.mock("../src/modules/tickets/notificationDispatcher", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, dispatchTicketEscalationAlert: vi.fn(async () => undefined) };
});

import { createTicket } from "../src/modules/tickets/tickets.service";

const RATE_LIMIT_CODE = "TICKET_RATE_LIMITED";
const WINDOW_MS = 10 * 60 * 1000;
const RECENT_LIMIT = 3;

const baseTicket = {
  customerName: "Test Customer",
  branchId: "branch_atomic_1",
  category: "food_quality" as const,
  subject: "Cold fries on arrival",
  description: "The fries were cold when the rider arrived.",
};

function ticketPathsFor(uid: string): string[] {
  return [...h.docs.keys()].filter(
    (p) => p.startsWith("support_tickets/") && h.docs.get(p)?.customerId === uid
  );
}

function counterPath(uid: string): string {
  return `support_ticket_rate_limits/${uid}`;
}

beforeEach(() => {
  h.docs.clear();
  h.versions.clear();
  h.stats.txRuns = 0;
  h.stats.txRetries = 0;
  h.mockDb.runTransaction = h.runTransaction;
  h.docs.set("branches/branch_atomic_1", { active: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createTicket — atomic per-customer burst counter (3 per 10m)", () => {
  it("commits AT MOST 3 tickets for 10 concurrent keyed creates with distinct idempotency keys", async () => {
    const uid = "cust_atomic_burst";
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        createTicket({
          ...baseTicket,
          customerId: uid,
          idempotencyKey: `burst-key-${uid}-${String(i).padStart(4, "0")}`,
        })
      )
    );

    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(RECENT_LIMIT);
    expect(rejected).toHaveLength(10 - RECENT_LIMIT);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ code: RATE_LIMIT_CODE, statusCode: 429 });
      expect(String(r.reason.message)).toContain("tickets in 10m");
    }

    // Exactly 3 ticket documents exist, and the counter matches them (rolled-back
    // transactions never consumed quota).
    expect(ticketPathsFor(uid)).toHaveLength(RECENT_LIMIT);
    const counter = h.docs.get(counterPath(uid));
    expect(counter).toBeDefined();
    expect(counter.recentMs).toHaveLength(RECENT_LIMIT);
    expect(counter.recentMs.length).toBeLessThanOrEqual(RECENT_LIMIT);
    expect(typeof counter.updatedAtMs).toBe("number");

    // Prove the fake actually interleaved/conflicted (not an accidental serial run).
    expect(h.stats.txRetries).toBeGreaterThan(0);
  });

  it("commits AT MOST 3 tickets for 10 concurrent keyless creates (random doc ids)", async () => {
    const uid = "cust_atomic_keyless";
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        createTicket({ ...baseTicket, customerId: uid })
      )
    );

    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(RECENT_LIMIT);
    const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(10 - RECENT_LIMIT);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ code: RATE_LIMIT_CODE, statusCode: 429 });
    }
    expect(ticketPathsFor(uid)).toHaveLength(RECENT_LIMIT);
    expect(h.docs.get(counterPath(uid)).recentMs).toHaveLength(RECENT_LIMIT);
  });

  it("allows 3 sequential creates, refuses the 4th with 429, and resets after the 10m window", async () => {
    const uid = "cust_atomic_seq";
    for (let i = 0; i < RECENT_LIMIT; i++) {
      const res = await createTicket({
        ...baseTicket,
        customerId: uid,
        idempotencyKey: `seq-key-${uid}-${i}000`,
      });
      expect(res.id).toBeTruthy();
    }

    await expect(
      createTicket({
        ...baseTicket,
        customerId: uid,
        idempotencyKey: `seq-key-${uid}-overflow`,
      })
    ).rejects.toMatchObject({ code: RATE_LIMIT_CODE, statusCode: 429 });
    expect(ticketPathsFor(uid)).toHaveLength(RECENT_LIMIT);

    // Advance clock beyond the 10-minute window: stale entries prune and write
    // resets the burst window without rewriting the ticket cap. Fake ONLY Date
    // (leave setImmediate real for the in-memory transaction fake's yields).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + WINDOW_MS + 1000);
    const next = await createTicket({
      ...baseTicket,
      customerId: uid,
      idempotencyKey: `seq-key-${uid}-next-window`,
    });
    expect(next.id).toBeTruthy();
    expect(ticketPathsFor(uid)).toHaveLength(RECENT_LIMIT + 1);
    expect(h.docs.get(counterPath(uid)).recentMs).toHaveLength(1);
  });

  it("prunes stale entries from a pre-existing counter doc on write so recentMs stays bounded", async () => {
    const uid = "cust_atomic_prune";
    const now = Date.now();
    h.docs.set(counterPath(uid), {
      recentMs: [now - 30 * 60_000, now - 25 * 60_000, now - 120_000],
      updatedAtMs: now - 120_000,
    });

    await createTicket({ ...baseTicket, customerId: uid });
    const counter = h.docs.get(counterPath(uid));
    expect(counter.recentMs).toHaveLength(2); // 1 recent kept + 1 new appended
    expect(counter.recentMs[0]).toBe(now - 120_000);
  });

  it("replays an existing idempotency key at/above the burst limit without 429 or counter changes", async () => {
    const uid = "cust_atomic_replay";
    const firstInput = {
      ...baseTicket,
      customerId: uid,
      idempotencyKey: "replay-key-aaaaaaaa",
    };
    const first = await createTicket(firstInput);
    await createTicket({ ...baseTicket, customerId: uid, idempotencyKey: "replay-key-bbbbbbbb" });
    await createTicket({ ...baseTicket, customerId: uid, idempotencyKey: "replay-key-cccccccc" });

    const beforeCounter = [...h.docs.get(counterPath(uid)).recentMs];

    // Sequential replay.
    const replay = await createTicket(firstInput);
    expect(replay.id).toBe(first.id);
    expect(replay.idempotentReplay).toBe(true);
    expect(h.docs.get(counterPath(uid)).recentMs).toEqual(beforeCounter);

    // Concurrent replay storm of the same key also neither 429s nor burns quota.
    const storm = await Promise.all(
      Array.from({ length: 10 }, () => createTicket(firstInput))
    );
    for (const r of storm) {
      expect(r.id).toBe(first.id);
      expect((r as any).idempotentReplay).toBe(true);
    }
    expect(ticketPathsFor(uid)).toHaveLength(RECENT_LIMIT);
    expect(h.docs.get(counterPath(uid)).recentMs).toEqual(beforeCounter);

    // A genuinely NEW key still gets 429 while the window is full.
    await expect(
      createTicket({ ...baseTicket, customerId: uid, idempotencyKey: "replay-key-dddddddd" })
    ).rejects.toMatchObject({ code: RATE_LIMIT_CODE, statusCode: 429 });
  });

  it("replays cleanly when concurrent same-key creates race past the pre-check", async () => {
    const uid = "cust_atomic_same_key_race";
    const input = {
      ...baseTicket,
      customerId: uid,
      idempotencyKey: "same-key-race-0001",
    };
    // Warm the counter to 2 so the winning create makes it 3, and the losing
    // in-tx replays must not push it to 4 or trip 429.
    await createTicket({ ...baseTicket, customerId: uid, idempotencyKey: "warm-key-000000001" });
    await createTicket({ ...baseTicket, customerId: uid, idempotencyKey: "warm-key-000000002" });

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => createTicket(input))
    );
    // Some race in before the winner commits and replay in-tx; any that read
    // AFTER the winner committed replay via the early pre-check. ALL succeed.
    const fulfilled = results.filter((s) => s.status === "fulfilled");
    expect(fulfilled).toHaveLength(8);
    const ids = new Set(fulfilled.map((s: any) => s.value.id));
    expect(ids.size).toBe(1);
    expect(ticketPathsFor(uid)).toHaveLength(3);
    expect(h.docs.get(counterPath(uid)).recentMs).toHaveLength(3);
  });

  it("preserves the exact guard scope: staff creators (by caller.uid) and caller-less internal calls", async () => {
    // Staff creator: counter is keyed by caller.uid (not customer body field).
    const staffCaller = { uid: "staff_atomic_1", role: "support", branchIds: [] };
    for (let i = 0; i < RECENT_LIMIT; i++) {
      await createTicket({
        ...baseTicket,
        customerId: "body_customer_should_not_be_used",
        caller: staffCaller,
      });
    }
    expect(h.docs.get(counterPath("staff_atomic_1")).recentMs).toHaveLength(RECENT_LIMIT);
    await expect(
      createTicket({ ...baseTicket, customerId: "body_customer_should_not_be_used", caller: staffCaller })
    ).rejects.toMatchObject({ code: RATE_LIMIT_CODE, statusCode: 429 });

    // Caller-less internal module call: keyed by input.customerId (same as the
    // non-transactional assertTicketSpamGuards(customerId) call before it).
    const internalUid = "internal_atomic_cust";
    for (let i = 0; i < RECENT_LIMIT; i++) {
      await createTicket({ ...baseTicket, customerId: internalUid });
    }
    await expect(
      createTicket({ ...baseTicket, customerId: internalUid })
    ).rejects.toMatchObject({ code: RATE_LIMIT_CODE, statusCode: 429 });
  });

  it("legacy non-transactional fallback still enforces the counter when runTransaction is absent", async () => {
    const uid = "cust_legacy_fallback";
    delete h.mockDb.runTransaction;

    for (let i = 0; i < RECENT_LIMIT; i++) {
      await createTicket({ ...baseTicket, customerId: uid });
    }
    await expect(createTicket({ ...baseTicket, customerId: uid })).rejects.toMatchObject({
      code: RATE_LIMIT_CODE,
      statusCode: 429,
    });
    expect(ticketPathsFor(uid)).toHaveLength(RECENT_LIMIT);
    expect(h.docs.get(counterPath(uid)).recentMs).toHaveLength(RECENT_LIMIT);
  });
});
