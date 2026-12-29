import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * Ticket creation priority + branch scope + HTTP 429 mapping:
 *  - a non-staff customer can never self-assert "urgent"/"high" priority (the
 *    born-urgent Firestore trigger pages `branch_<branchId>_tickets` on
 *    `priority === "urgent"` — a customer self-paging staff was the abuse);
 *  - staff priority choice/category default stays intact;
 *  - a customer ticket WITHOUT an orderId must reference an existing, active
 *    `branches/{branchId}` doc (order-linked tickets prove branch via the order);
 *  - `/tickets/create` and `/tickets/message` (via the shared
 *    `respondTicketRouteError` mapper) surface the service's 429 spam/rate
 *    refusals as HTTP 429 with their own code — NOT an opaque 500.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const tokens: Record<string, Record<string, unknown>> = {};

  const verifyIdToken = vi.fn(async (token: string) => {
    const decoded = tokens[token];
    if (!decoded) throw new Error("invalid token");
    return { ...decoded };
  });

  const applySet = (path: string, data: any, opts?: any) => {
    if (opts?.merge && docs.has(path)) {
      docs.set(path, { ...docs.get(path), ...data });
    } else {
      docs.set(path, { ...data });
    }
  };
  const applyUpdate = (path: string, data: any) => {
    const next = { ...(docs.get(path) || {}) };
    for (const [k, v] of Object.entries(data || {})) {
      if (v && typeof v === "object" && "__arrayUnion" in (v as any)) {
        const cur = Array.isArray(next[k]) ? next[k] : [];
        next[k] = [...cur, (v as any).__arrayUnion];
      } else {
        next[k] = v;
      }
    }
    docs.set(path, next);
  };

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: async () => ({
      exists: docs.has(path),
      id: path.split("/").pop(),
      data: () => (docs.has(path) ? { ...docs.get(path) } : undefined),
    }),
    set: async (data: any, options?: any) => applySet(path, data, options),
    update: async (data: any) => applyUpdate(path, data),
    create: async (data: any) => applySet(path, data),
    delete: async () => void docs.delete(path),
    collection: (sub: string) => colRef(`${path}/${sub}`),
  });

  const query = (path: string) => {
    const filters: Array<[string, string, unknown]> = [];
    const orders: Array<[string, string]> = [];
    let limitCount: number | null = null;
    const q: any = {
      where: (field: string, op: string, value: unknown) => {
        filters.push([field, op, value]);
        return q;
      },
      orderBy: (field: string, dir?: string) => {
        orders.push([field, dir || "asc"]);
        return q;
      },
      limit: (n: number) => {
        limitCount = n;
        return q;
      },
      startAfter: () => q,
      get: async () => {
        const prefix = `${path}/`;
        let matched = [...docs.entries()]
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
          .map(([key, value]) => ({ id: key.slice(prefix.length), ref: docRef(key), data: () => value }))
          .filter((entry) =>
            filters.every(([field, op, expected]) => {
              const actual = (entry.data() as any)?.[field];
              if (op === "==") return actual === expected;
              if (op === "in") return Array.isArray(expected) && expected.includes(actual);
              return true;
            })
          );
        for (const [field, dir] of [...orders].reverse()) {
          matched = matched.sort((a, b) => {
            const av = (a.data() as any)?.[field];
            const bv = (b.data() as any)?.[field];
            const cmp = av > bv ? 1 : av < bv ? -1 : 0;
            return dir === "desc" ? -cmp : cmp;
          });
        }
        if (limitCount !== null) matched = matched.slice(0, limitCount);
        return { docs: matched, size: matched.length, empty: matched.length === 0 };
      },
    };
    return q;
  };

  const colRef = (name: string): any => {
    const q = query(name);
    return {
      doc: (id?: string) => docRef(`${name}/${id ?? `auto_${docs.size}`}`),
      where: q.where,
      orderBy: q.orderBy,
      limit: q.limit,
      get: q.get,
      add: async (data: any) => {
        const id = `auto_${docs.size}_${Math.random().toString(36).slice(2, 8)}`;
        docs.set(`${name}/${id}`, { ...data });
        return { id, path: `${name}/${id}` };
      },
    };
  };

  let txQueue: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection: colRef,
    runTransaction: (fn: any) => {
      const run = txQueue.then(async () => {
        const buffered: Array<() => void> = [];
        const tx = {
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: any) => {
            buffered.push(() => applySet(ref.path, data, opts));
          },
          update: (ref: any, data: any) => {
            buffered.push(() => applyUpdate(ref.path, data));
          },
          delete: (ref: any) => {
            buffered.push(() => void docs.delete(ref.path));
          },
        };
        const result = await fn(tx);
        for (const apply of buffered) apply();
        return result;
      });
      txQueue = run.catch(() => undefined);
      return run;
    },
    getAll: async (...refs: any[]) =>
      refs.map((ref) => ({ id: ref.id, exists: docs.has(ref.path), data: () => docs.get(ref.path) })),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: any, data: any, opts?: any) => ops.push(() => applySet(ref.path, data, opts)),
        update: (ref: any, data: any) => ops.push(() => applyUpdate(ref.path, data)),
        commit: async () => {
          for (const op of ops.splice(0)) op();
        },
      };
    },
  };

  const messaging = {
    send: vi.fn(async () => "msg_id"),
    sendEachForMulticast: vi.fn(async (p: any) => ({
      successCount: p?.tokens?.length ?? 0,
      failureCount: 0,
      responses: [],
    })),
    subscribeToTopic: vi.fn(async () => ({ successCount: 1, failureCount: 0 })),
    unsubscribeFromTopic: vi.fn(async () => ({ successCount: 1, failureCount: 0 })),
  };

  return { docs, tokens, verifyIdToken, db, messaging };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: h.messaging,
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: unknown) => ({ __arrayUnion: item }),
    arrayRemove: (item: unknown) => item,
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  const namespace = {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
      messaging: vi.fn(() => h.messaging),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => h.messaging),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
  return namespace;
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
  pushToCustomer: vi.fn(async () => ({ attempted: false, delivered: false, inboxPersisted: false })),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  sendFcmMessage: vi.fn(async () => true),
  sendMulticastFcm: vi.fn(async () => ({ successCount: 0, failureCount: 0, prunedTokens: [] })),
  FCM_SEND_TIMEOUT_MS: 10_000,
}));

import { createTicket } from "../src/modules/tickets/tickets.service";
import { app } from "../src/index";

let server: Server;
let baseUrl: string;
const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let seq = 0;
function registerToken(claims: Record<string, unknown>): string {
  const token = `tok_${++seq}_${String(claims.uid)}`;
  h.tokens[token] = claims;
  return token;
}

function seedActiveUser(uid: string, role?: string) {
  h.docs.set(`users/${uid}`, { uid, active: true, fullName: "Test User" });
  return { uid, ...(role ? { role } : {}) };
}

function ticketPaths() {
  return [...h.docs.keys()].filter((p) => p.startsWith("support_tickets/tkt_"));
}

const baseInput = {
  customerName: "Test Customer",
  branchId: "branch_ok",
  category: "payment_issue" as const,
  subject: "Charged twice for order",
  description: "Card was debited twice at checkout.",
};

beforeEach(() => {
  h.docs.clear();
  for (const k of Object.keys(h.tokens)) delete h.tokens[k];
  h.docs.set("branches/branch_ok", { active: true });
  h.docs.set("branches/branch_off", { active: false });
});

describe("createTicket — customer priority cannot be self-asserted above medium", () => {
  it("coerces customer 'urgent'/'high' and payment_issue default to 'medium' (ticket still succeeds)", async () => {
    for (const [i, priority] of (["urgent", "high", undefined] as const).entries()) {
      const uid = `cust_prio_${i}`;
      seedActiveUser(uid, "customer");
      const created: any = await createTicket({
        ...baseInput,
        customerId: uid,
        ...(priority ? { priority } : {}),
        caller: { uid, role: "customer" },
      });
      expect(created.priority).toBe("medium");
      expect(h.docs.get(`support_tickets/${created.id}`).priority).toBe("medium");
    }
  });

  it("keeps staff explicit urgent and staff category default high unchanged", async () => {
    h.docs.set("admins/staff_prio", { role: "branch_staff", active: true, branchIds: ["branch_ok"] });
    const staff = { uid: "staff_prio", role: "branch_staff", branchIds: ["branch_ok"] };
    const urgent = await createTicket({
      ...baseInput,
      customerId: staff.uid,
      priority: "urgent",
      caller: staff,
    });
    expect(urgent.priority).toBe("urgent");
    const categoryDefault = await createTicket({
      ...baseInput,
      customerId: staff.uid,
      caller: staff,
    });
    expect(categoryDefault.priority).toBe("high");
  });

  it("replays an idempotent retry of a customer's 'urgent' request against stored 'medium' (no false 409)", async () => {
    const uid = "cust_idem_prio";
    seedActiveUser(uid, "customer");
    const input = {
      ...baseInput,
      customerId: uid,
      priority: "urgent" as const,
      idempotencyKey: "customer-prio-retry-01",
      caller: { uid, role: "customer" },
    };
    const first: any = await createTicket(input);
    const replay: any = await createTicket(input);
    expect(first.priority).toBe("medium");
    expect(replay.id).toBe(first.id);
    expect(replay.idempotentReplay).toBe(true);
    expect(ticketPaths()).toHaveLength(1);
  });
});

describe("createTicket — customer non-order branchId must be an existing active branch", () => {
  it("refuses a missing or inactive branch without an orderId (404, nothing written)", async () => {
    for (const branchId of ["branch_missing", "branch_off"]) {
      const uid = `cust_br_${branchId}`;
      seedActiveUser(uid, "customer");
      await expect(
        createTicket({
          ...baseInput,
          branchId,
          customerId: uid,
          caller: { uid, role: "customer" },
        })
      ).rejects.toMatchObject({ code: "TICKET_BRANCH_INVALID", statusCode: 404 });
    }
    expect(ticketPaths()).toEqual([]);
  });

  it("allows a customer order-linked ticket via the order branch proof (no branch doc needed) and leaves staff branchId handling unchanged", async () => {
    const cust = { uid: "cust_linked", role: "customer" };
    seedActiveUser(cust.uid, "customer");
    h.docs.set("orders/ord_own_ok", { customerId: cust.uid, branchId: "branch_unlisted" });
    const linked = await createTicket({
      ...baseInput,
      branchId: "branch_unlisted",
      orderId: "ord_own_ok",
      customerId: cust.uid,
      caller: cust,
    });
    expect(linked.orderId).toBe("ord_own_ok");

    h.docs.set("admins/staff_unlisted", { role: "branch_staff", active: true, branchIds: ["branch_staff_only"] });
    const staffTicket = await createTicket({
      ...baseInput,
      branchId: "branch_staff_only",
      customerId: "staff_unlisted",
      caller: { uid: "staff_unlisted", role: "branch_staff", branchIds: ["branch_staff_only"] },
    });
    expect(staffTicket.branchId).toBe("branch_staff_only");
  });
});

describe("HTTP /tickets routes — customer UI flow + 429 mapper", () => {
  async function post(path: string, body: Record<string, unknown>, token: string, ip: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "x-forwarded-for": ip,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it("POST /tickets/create from customer UI ('urgent' + category payment_issue, no orderId) returns 200 with priority 'medium'", async () => {
    const claims = seedActiveUser("cust_ui_http", "customer");
    // Mirror supportService.ts / useCustomerTickets.ts: payment_issue sends priority "urgent".
    const token = registerToken({ ...claims });
    const res = await post(
      "/tickets/create",
      {
        customerName: "Asha",
        branchId: "branch_ok",
        category: "payment_issue",
        priority: "urgent",
        subject: "Payment issue category from Help",
        description: "Customer help form submission with UI priority.",
      },
      token,
      "198.51.100.11"
    );
    expect(res.status).toBe(200);
    expect(res.body.priority).toBe("medium");
    expect(res.body.customerId).toBe("cust_ui_http");
    const stored = h.docs.get(`support_tickets/${res.body.id}`);
    expect(stored.priority).toBe("medium");
  });

  it("POST /tickets/create refuses a forged non-existent branch for a customer with 404 + code", async () => {
    const claims = seedActiveUser("cust_forged_branch", "customer");
    const token = registerToken(claims); // plain customer token without role claim too
    const res = await post(
      "/tickets/create",
      {
        customerName: "Asha",
        branchId: "branch_does_not_exist",
        category: "general_inquiry",
        priority: "urgent",
        subject: "Trying arbitrary branch",
        description: "Should not page an arbitrary branch topic.",
      },
      token,
      "198.51.100.12"
    );
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("TICKET_BRANCH_INVALID");
  });

  it("POST /tickets/create surfaces spam-guard TICKET_RATE_LIMITED as HTTP 429 with its code (not 500)", async () => {
    const uid = "cust_create_429";
    seedActiveUser(uid, "customer");
    const token = registerToken({ uid, role: "customer" });
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      h.docs.set(`support_tickets/pre_${i}`, {
        customerId: uid,
        branchId: "branch_ok",
        status: "resolved",
        createdAt: now - i * 1000,
      });
    }
    const res = await post(
      "/tickets/create",
      {
        customerName: "Asha",
        branchId: "branch_ok",
        category: "general_inquiry",
        subject: "Fourth ticket inside ten minutes",
        description: "Spam burst should be a 429, never a 500.",
      },
      token,
      "198.51.100.13"
    );
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("TICKET_RATE_LIMITED");
    expect(typeof res.body.error).toBe("string");
    expect(ticketPaths()).toHaveLength(0);
  });

  it("POST /tickets/message surfaces per-ticket message rate limit as HTTP 429 with its code (not 500)", async () => {
    const uid = "cust_msg_429";
    seedActiveUser(uid, "customer");
    const token = registerToken({ uid, role: "customer" });
    h.docs.set("support_tickets/tkt_rate_429", {
      id: "tkt_rate_429",
      ticketNumber: "TICK-2026-0429",
      customerId: uid,
      branchId: "branch_ok",
      status: "open",
      timeline: [],
      createdAt: new Date().toISOString(),
      messageRateLimit: { [uid]: { windowStartMs: Date.now(), count: 10 } },
    });
    const res = await post(
      "/tickets/message",
      { ticketId: "tkt_rate_429", text: "One message too many" },
      token,
      "198.51.100.14"
    );
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("TICKET_RATE_LIMITED");
    expect(h.docs.get("support_tickets/tkt_rate_429").timeline).toEqual([]);
  });
});
