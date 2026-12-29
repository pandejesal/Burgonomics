import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * End-to-end coverage for the four shared customer/staff routes. Only the
 * datastore boundary, the token verifier and the FCM transport are faked: the
 * REAL Express app, the new registry gate, the ticket services and the topic
 * matrix all run. This is what proves a stale token claim cannot survive a
 * registry demotion/reassignment on either ticket or topic paths.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();

  const tokens: Record<string, Record<string, unknown>> = {
    customer: { uid: "cust_1", role: "customer", branchIds: ["branch_a"] },
    otherCustomer: { uid: "cust_2", role: "customer" },
    staffStaleA: { uid: "staff_a", role: "branch_staff", branchIds: ["branch_a"] },
    brandStaleA: {
      uid: "brand_1",
      role: "brand_owner",
      isBrandAdmin: true,
      branchIds: ["branch_a"],
    },
    suspended: { uid: "staff_suspended", role: "branch_staff", branchIds: ["branch_b"] },
    inactive: { uid: "staff_inactive", role: "branch_staff", branchIds: ["branch_b"] },
    demoted: { uid: "staff_demoted", role: "branch_staff", branchIds: ["branch_a"] },
    ghostStaff: { uid: "ghost_staff", role: "branch_staff", branchIds: ["branch_a"] },
    support1: { uid: "support_1", role: "support", branchIds: [] },
    legacyStoreStaff: { uid: "legacy_store_staff", role: "branch_staff", branchIds: ["branch_a"] },
    dualLegacyStaff: { uid: "dual_legacy_staff", role: "branch_staff", branchIds: ["branch_b"] },
  };

  const verifyIdToken = vi.fn(async (token: string) => {
    const decoded = tokens[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
  });

  const applyUpdate = (path: string, data: Record<string, unknown>) => {
    const next: Record<string, unknown> = { ...(docs.get(path) || {}) };
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && "__arrayUnion" in (value as any)) {
        const item = (value as any).__arrayUnion;
        next[key] = [...(Array.isArray(next[key]) ? next[key] : []), item];
      } else if (value && typeof value === "object" && "__arrayRemove" in (value as any)) {
        const drop = (value as any).__arrayRemove;
        next[key] = (Array.isArray(next[key]) ? next[key] : []).filter(
          (entry: unknown) => entry !== drop,
        );
      } else if (value === "MOCK_DELETE") {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    docs.set(path, next);
  };

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: async () => ({ exists: docs.has(path), data: () => (docs.has(path) ? { ...docs.get(path) } : undefined) }),
    set: async (data: any, options?: any) => {
      if (options?.merge) applyUpdate(path, data);
      else docs.set(path, { ...data });
    },
    create: async (data: any) => {
      docs.set(path, { ...data });
    },
    update: async (data: any) => applyUpdate(path, data),
    collection: (sub: string) => colRef(`${path}/${sub}`),
  });

  const query = (path: string) => {
    const filters: Array<[string, unknown]> = [];
    const q: any = {
      where: (field: string, _op: string, value: unknown) => {
        filters.push([field, value]);
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const matched = [...docs.entries()]
          .filter(([key]) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes("/"))
          .filter(([, value]) => filters.every(([field, expected]) => value?.[field] === expected))
          .map(([key, value]) => ({ id: key.slice(path.length + 1), ref: docRef(key), data: () => value }));
        return { docs: matched, empty: matched.length === 0 };
      },
    };
    return q;
  };

  const colRef = (name: string): any => ({
    doc: (id: string) => docRef(`${name}/${id}`),
    where: (field: string, op: string, value: unknown) => query(name).where(field, op, value),
    orderBy: () => query(name),
    get: async () => query(name).get(),
    // Audit writers (admin_audit_logs) add() a row; model the write so the
    // dispatch audit assertion can read it back from the same store.
    add: async (data: any) => {
      const id = `auto_${docs.size}_${Math.random().toString(36).slice(2, 8)}`;
      docs.set(`${name}/${id}`, { ...data });
      return { id };
    },
  });

  const db = {
    collection: colRef,
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      })
    ),
    getAll: vi.fn(async (...refs: any[]) =>
      refs.map((ref) => ({ id: ref.id, exists: docs.has(ref.path), data: () => docs.get(ref.path) }))
    ),
    batch: () => ({ update: vi.fn(), set: vi.fn(), commit: vi.fn(async () => undefined) }),
  };

  const subscribeToTopic = vi.fn(async () => ({ successCount: 1, failureCount: 0 }));
  const unsubscribeFromTopic = vi.fn(async () => ({ successCount: 1, failureCount: 0 }));
  const messaging = {
    subscribeToTopic,
    unsubscribeFromTopic,
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
    sendMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
  };

  return { docs, tokens, verifyIdToken, db, messaging, subscribeToTopic, unsubscribeFromTopic };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: h.messaging,
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (item: unknown) => ({ __arrayUnion: item }),
    arrayRemove: (item: unknown) => ({ __arrayRemove: item }),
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

// Keep the ticket reply publisher off the transport; the route's authorization
// decision is the thing under test, not FCM delivery.
vi.mock("../src/modules/notifications/fcmClient", () => ({
  pushToCustomer: vi.fn(async () => ({ attempted: false, delivered: false, inboxPersisted: false })),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  sendFcmMessage: vi.fn(async () => true),
  sendMulticastFcm: vi.fn(async () => ({ successCount: 0, failureCount: 0, prunedTokens: [] })),
  FCM_SEND_TIMEOUT_MS: 10_000,
}));

import { app } from "../src/index";

let server: Server;
let baseUrl: string;
const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function seed() {
  h.docs.clear();
  // Verified identities: users.active is the server-owned suspension flag.
  for (const uid of [
    "cust_1",
    "cust_2",
    "staff_a",
    "brand_1",
    "staff_inactive",
    "staff_demoted",
    "ghost_staff",
    "support_1",
    "legacy_store_staff",
    "dual_legacy_staff",
    "cust_9",
  ]) {
    h.docs.set(`users/${uid}`, { uid, active: true, fullName: uid });
  }
  h.docs.set("users/staff_suspended", { uid: "staff_suspended", active: true });

  // The registry is the ONLY staff scope source. Stale tokens claim branch_a;
  // every real operator below is assigned branch_b (or demoted).
  h.docs.set("admins/staff_a", { role: "branch_staff", active: true, branchIds: ["branch_b"] });
  h.docs.set("admins/brand_1", { role: "branch_staff", active: true, branchIds: ["branch_b"] });
  h.docs.set("admins/staff_suspended", { role: "branch_staff", active: false, branchIds: ["branch_b"] });
  h.docs.set("admins/staff_inactive", { role: "branch_staff", active: true, branchIds: ["branch_b"] });
  h.docs.set("admins/staff_demoted", { role: "customer", branchIds: [] });
  h.docs.set("admins/support_1", { role: "support", active: true, branchIds: [] });
  // Legacy registry row: only the singular store field carries the scope.
  h.docs.set("admins/legacy_store_staff", {
    role: "branch_staff",
    active: true,
    assignedStoreId: "branch_b",
  });
  // Both singular fields present: branchId must win, never a two-branch union.
  h.docs.set("admins/dual_legacy_staff", {
    role: "branch_staff",
    active: true,
    branchId: "branch_a",
    assignedStoreId: "branch_b",
  });
  h.docs.set("users/staff_inactive", { uid: "staff_inactive", active: false });

  // device_tokens ledger rows for the topic routes: ownership is now required
  // (fail closed) on BOTH subscribe and unsubscribe.
  const device = (id: string, uid: string) =>
    h.docs.set(`device_tokens/${id}`, { token: id, userId: uid, platform: "android" });
  device("device_staff", "staff_a");
  device("device_brand", "brand_1");
  device("device_legacy", "legacy_store_staff");
  device("device_dual", "dual_legacy_staff");
  device("device_customer", "cust_1");
  device("device_ghost", "ghost_staff");
  device("device_suspended", "staff_suspended");
  device("device_foreign", "cust_2");
  // Legacy ownerless row: no userId, must never be usable.
  h.docs.set("device_tokens/device_ownerless", { token: "device_ownerless", platform: "android" });

  h.docs.set("orders/ord_mine", { customerId: "cust_1", branchId: "branch_b" });
  h.docs.set("orders/ord_other", { customerId: "cust_2", branchId: "branch_b" });
  h.docs.set("orders/ord_b", { customerId: "cust_9", branchId: "branch_b" });
  h.docs.set("orders/ord_a", { customerId: "cust_9", branchId: "branch_a" });
  // Existing active branches for customer non-order tickets (branch doc check).
  h.docs.set("branches/branch_a", { active: true });
  h.docs.set("branches/branch_b", { active: true });

  const ticket = (id: string, customerId: string, branchId: string) =>
    h.docs.set(`support_tickets/${id}`, {
      id,
      ticketNumber: id,
      customerId,
      customerName: customerId,
      branchId,
      category: "general_inquiry",
      status: "open",
      timeline: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  ticket("tkt_cust_1", "cust_1", "branch_b");
  ticket("tkt_cust_2", "cust_2", "branch_b");
  ticket("tkt_branch_b", "cust_9", "branch_b");
  ticket("tkt_branch_a", "cust_9", "branch_a");
  ticket("tkt_demoted", "staff_demoted", "branch_b");
  ticket("tkt_ghost", "ghost_staff", "branch_b");

  h.subscribeToTopic.mockClear();
  h.unsubscribeFromTopic.mockClear();
  warnSpy.mockClear();
  errorSpy.mockClear();
  h.verifyIdToken.mockClear();
}

beforeEach(seed);

async function post(path: string, body: Record<string, unknown>, token: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const createBody = (over: Record<string, unknown> = {}) => ({
  customerName: "Counter Customer",
  branchId: "branch_b",
  category: "general_inquiry",
  subject: "Please check my counter receipt",
  description: "The counter said the receipt was missing.",
  ...over,
});

const ticketIds = () => [...h.docs.keys()].filter((key) => key.startsWith("support_tickets/tkt_"));

/**
 * Ticket service refusals are documented typed errors: /tickets/create and
 * /tickets/message now surface them as 403 with the service's own
 * machine-readable code (TICKET_FORBIDDEN / TICKET_ORDER_NOT_YOURS) instead of
 * collapsing every refusal into an opaque 500. A denial is observable as
 * "no write + 403 + a code", like the middleware refusals below.
 */
function expectServiceRefusal(res: { status: number; body: Record<string, any> }, _code?: string) {
  expect(res.status).toBe(403);
  expect(typeof res.body.code).toBe("string");
  expect(res.body.code.length).toBeGreaterThan(0);
}

describe("ticket routes — registry scope for staff, customer lane unchanged", () => {
  it("customer creates a ticket on its own order", async () => {
    const before = new Set(ticketIds());
    const res = await post(
      "/tickets/create",
      createBody({ orderId: "ord_mine" }),
      "customer"
    );
    expect(res.status).toBe(200);
    const created = ticketIds().find((id) => !before.has(id));
    expect(created).toBeDefined();
    expect(h.docs.get(created!)).toMatchObject({
      customerId: "cust_1",
      branchId: "branch_b",
      orderId: "ord_mine",
    });
  });

  it("customer cannot attach another customer's order or another branch's ticket", async () => {
    const foreignOrder = await post(
      "/tickets/create",
      createBody({ orderId: "ord_other" }),
      "customer"
    );
    expectServiceRefusal(foreignOrder, "TICKET_CREATE_FAILED");

    const foreignBranch = await post(
      "/tickets/create",
      createBody({ branchId: "branch_a", orderId: "ord_mine" }),
      "customer"
    );
    expectServiceRefusal(foreignBranch, "TICKET_CREATE_FAILED");
    expect(ticketIds()).toHaveLength(6); // only the six seeded tickets remain
  });

  it("customer messages its own ticket but not another customer's ticket", async () => {
    const own = await post(
      "/tickets/message",
      { ticketId: "tkt_cust_1", text: "Any update on this?" },
      "customer"
    );
    expect(own.status).toBe(200);
    expect((h.docs.get("support_tickets/tkt_cust_1") as any).timeline).toHaveLength(1);

    const other = await post(
      "/tickets/message",
      { ticketId: "tkt_cust_2", text: "Trying someone else's thread" },
      "customer"
    );
    expectServiceRefusal(other, "TICKET_MESSAGE_FAILED");
    expect((h.docs.get("support_tickets/tkt_cust_2") as any).timeline).toHaveLength(0);
  });

  it("branch staff in the registry scope can create and message on branch_b", async () => {
    const created = await post("/tickets/create", createBody(), "staffStaleA");
    expect(created.status).toBe(200);
    const message = await post(
      "/tickets/message",
      { ticketId: "tkt_branch_b", text: "Checked with the outlet." },
      "staffStaleA"
    );
    expect(message.status).toBe(200);
    expect((h.docs.get("support_tickets/tkt_branch_b") as any).timeline[0]).toMatchObject({
      actorRole: "branch_staff",
    });
  });

  it("stale token branch_a + registry branch_b: create and message on branch_a are denied", async () => {
    const created = await post(
      "/tickets/create",
      createBody({ branchId: "branch_a", orderId: "ord_a" }),
      "staffStaleA"
    );
    expectServiceRefusal(created, "TICKET_CREATE_FAILED");

    const message = await post(
      "/tickets/message",
      { ticketId: "tkt_branch_a", text: "Acting on my stale branch claim" },
      "staffStaleA"
    );
    expectServiceRefusal(message, "TICKET_MESSAGE_FAILED");
    expect((h.docs.get("support_tickets/tkt_branch_a") as any).timeline).toHaveLength(0);
  });

  it("demoted brand token + registry branch_staff: only the registry branch works", async () => {
    const denied = await post(
      "/tickets/message",
      { ticketId: "tkt_branch_a", text: "Brand override attempt" },
      "brandStaleA"
    );
    expectServiceRefusal(denied, "TICKET_MESSAGE_FAILED");

    const allowed = await post(
      "/tickets/message",
      { ticketId: "tkt_branch_b", text: "Registry-scoped reply" },
      "brandStaleA"
    );
    expect(allowed.status).toBe(200);
    expect((h.docs.get("support_tickets/tkt_branch_b") as any).timeline[0]).toMatchObject({
      actorRole: "branch_staff",
    });
  });

  it("suspended and inactive staff are 403 on both ticket paths", async () => {
    for (const token of ["suspended", "inactive"]) {
      expect((await post("/tickets/create", createBody(), token)).status).toBe(403);
      const message = await post(
        "/tickets/message",
        { ticketId: "tkt_branch_b", text: "Should not land" },
        token
      );
      expect(message.status).toBe(403);
      expect(message.body.code).toBe("ACCOUNT_SUSPENDED");
    }
    expect((h.docs.get("support_tickets/tkt_branch_b") as any).timeline).toHaveLength(0);
  });

  it("demotion to registry customer lets the operator message only its OWN ticket", async () => {
    const own = await post(
      "/tickets/message",
      { ticketId: "tkt_demoted", text: "Customer-lane reply" },
      "demoted"
    );
    expect(own.status).toBe(200);

    const other = await post(
      "/tickets/message",
      { ticketId: "tkt_branch_b", text: "Still acting as staff" },
      "demoted"
    );
    expectServiceRefusal(other, "TICKET_MESSAGE_FAILED");
    expect((h.docs.get("support_tickets/tkt_branch_b") as any).timeline).toHaveLength(0);
  });

  it("staff claim with no registry gets the customer-only ticket path, never staff scope", async () => {
    const created = await post("/tickets/create", createBody(), "ghostStaff");
    expect(created.status).toBe(200);
    const newTicket = [...h.docs.entries()].find(
      ([key, value]) => key.startsWith("support_tickets/tkt_") && value.customerId === "ghost_staff"
    );
    expect(newTicket).toBeDefined();

    const own = await post("/tickets/message", { ticketId: "tkt_ghost", text: "Own thread" }, "ghostStaff");
    expect(own.status).toBe(200);
    const other = await post(
      "/tickets/message",
      { ticketId: "tkt_branch_b", text: "Someone else's thread" },
      "ghostStaff"
    );
    expectServiceRefusal(other, "TICKET_MESSAGE_FAILED");
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes("UNVERIFIED_CLAIM"))).toBe(true);
  });
});

describe("topic routes — subscriptions follow the registry branch scope", () => {
  const topics = ["branch_branch_a_orders", "branch_branch_b_orders", "tickets_escalated"];

  it("subscribe stays registry branch_b; unsubscribe releases every topic the owned token holds", async () => {
    const subscribed = await post(
      "/notifications/subscribe",
      { token: "device_staff", topics },
      "staffStaleA"
    );
    expect(subscribed.status).toBe(200);
    // tickets_escalated is brand/support/regional-scoped: a branch_staff
    // subscribe is filtered to its own branch topic only.
    expect(subscribed.body.subscribed).toEqual(["branch_branch_b_orders"]);
    expect(h.subscribeToTopic).toHaveBeenCalledTimes(1);
    expect(h.subscribeToTopic.mock.calls.map((call) => call[1])).toEqual([
      "branch_branch_b_orders",
    ]);

    // Branch switch: the OLD branch topic is no longer in the caller's scope,
    // but the token is proven to be theirs, so release must not filter it out.
    const unsubscribed = await post(
      "/notifications/unsubscribe",
      { token: "device_staff", topics },
      "staffStaleA"
    );
    expect(unsubscribed.status).toBe(200);
    expect(unsubscribed.body.unsubscribed).toEqual(topics);
    expect(h.unsubscribeFromTopic).toHaveBeenCalledTimes(3);
  });

  it("a rejected subscribe call is one failed topic, never a 500 nor a fake ledger entry", async () => {
    // One rejected FCM call used to reject the whole Promise.all: the route
    // answered 500 and the topics that DID subscribe were never recorded.
    h.subscribeToTopic.mockImplementationOnce(async () => {
      throw new Error("FCM subscribe failed");
    });
    const res = await post(
      "/notifications/subscribe",
      { token: "device_staff", topics },
      "staffStaleA"
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: false, failures: 1, subscribed: [] });
    // The ledger must not claim a topic that never landed.
    const ledger = h.docs.get("device_tokens/device_staff") ?? {};
    expect(ledger.topics ?? []).not.toContain("branch_branch_b_orders");
  });

  it("a demoted brand token cannot subscribe to the stale brand branch", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_brand", topics },
      "brandStaleA"
    );
    expect(res.status).toBe(200);
    // Registry role is branch_staff now: no stale branch A, and no
    // cross-branch tickets_escalated audience either.
    expect(res.body.subscribed).toEqual(["branch_branch_b_orders"]);
    expect(res.body.subscribed).not.toContain("branch_branch_a_orders");
    expect(res.body.subscribed).not.toContain("tickets_escalated");
  });

  it("legacy assignedStoreId registry scope still grants the assigned outlet's topics", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_legacy", topics },
      "legacyStoreStaff"
    );
    expect(res.status).toBe(200);
    expect(res.body.subscribed).toEqual(["branch_branch_b_orders"]);
    expect(res.body.subscribed).not.toContain("branch_branch_a_orders");
  });

  it("branchId wins over assignedStoreId: no extra branch topic", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_dual", topics },
      "dualLegacyStaff"
    );
    expect(res.status).toBe(200);
    expect(res.body.subscribed).toEqual(["branch_branch_a_orders"]);
    expect(res.body.subscribed).not.toContain("branch_branch_b_orders");
  });

  it("customers get no branch topics", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_customer", topics },
      "customer"
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no subscribable branch topics/);
    expect(h.subscribeToTopic).not.toHaveBeenCalled();
  });

  it("unverified staff claims get no branch topics on either route", async () => {
    for (const path of ["/notifications/subscribe", "/notifications/unsubscribe"]) {
      h.subscribeToTopic.mockClear();
      h.unsubscribeFromTopic.mockClear();
      const res = await post(path, { token: "device_ghost", topics }, "ghostStaff");
      expect(res.status).toBe(400);
      expect(h.subscribeToTopic).not.toHaveBeenCalled();
      expect(h.unsubscribeFromTopic).not.toHaveBeenCalled();
    }
  });

  it("suspended staff get 403, not a subscription", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_suspended", topics },
      "suspended"
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    expect(h.subscribeToTopic).not.toHaveBeenCalled();
  });

  it("ownerless device token is denied on subscribe (fail closed, no wildcard admit)", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_ownerless", topics },
      "staffStaleA"
    );
    expect(res.status).toBe(403);
    expect(h.subscribeToTopic).not.toHaveBeenCalled();
  });

  it("unknown device token is denied on subscribe", async () => {
    const res = await post(
      "/notifications/subscribe",
      { token: "device_never_registered", topics },
      "staffStaleA"
    );
    expect(res.status).toBe(403);
    expect(h.subscribeToTopic).not.toHaveBeenCalled();
  });

  it("another account's token is denied on both topic routes", async () => {
    for (const path of ["/notifications/subscribe", "/notifications/unsubscribe"]) {
      h.subscribeToTopic.mockClear();
      h.unsubscribeFromTopic.mockClear();
      const res = await post(path, { token: "device_foreign", topics }, "staffStaleA");
      expect(res.status).toBe(403);
      expect(h.subscribeToTopic).not.toHaveBeenCalled();
      expect(h.unsubscribeFromTopic).not.toHaveBeenCalled();
    }
  });

  it("branch-switch unsubscribe is authorized by token ownership, not current branch scope", async () => {
    // staff_a is registered to branch_b now; the token still holds branch_a
    // topics from the previous assignment. Releasing them must succeed.
    const res = await post(
      "/notifications/unsubscribe",
      { token: "device_staff", topics: ["branch_branch_a_orders", "branch_branch_a_tickets"] },
      "staffStaleA"
    );
    expect(res.status).toBe(200);
    expect(res.body.unsubscribed).toEqual([
      "branch_branch_a_orders",
      "branch_branch_a_tickets",
    ]);
    expect(h.unsubscribeFromTopic).toHaveBeenCalledTimes(2);
  });
});

// HTTP topic PUBLISH (POST /notifications/dispatch) must not reuse the
// subscribe allowlist: branch_staff previously could fan arbitrary
// title/body/data out to tickets_escalated/superadmins. Publish is now
// brand/support for globals, own-branch + allowlisted data keys for
// branch-scoped roles, and every accepted publish is audited (no copy).
describe("topic dispatch route — publish authorization", () => {
  const dispatch = (token: string, body: Record<string, unknown>) =>
    post("/notifications/dispatch", body, token);

  it("branch_staff cannot publish to global escalation topics", async () => {
    for (const topic of ["tickets_escalated", "regional_managers", "superadmins"]) {
      const res = await dispatch("staffStaleA", { topic, title: "Hi", body: "All branches paged" });
      expect(res.status).toBe(403);
    }
  });

  it("branch_staff may publish to its registry branch topic with template data only", async () => {
    // requireAuth replaces role/branchIds from the admins registry, so
    // staffStaleA's stale branch_a CLAIM grants nothing: registry branch_b
    // is its publish scope (the same authority subscribe uses).
    const ok = await dispatch("staffStaleA", {
      topic: "branch_branch_b_orders",
      title: "Launch",
      body: "We are live",
      data: { type: "NEW_KOT", orderId: "o1", branchId: "branch_b" },
    });
    expect(ok.status).toBe(200);

    const staleClaimBranch = await dispatch("staffStaleA", {
      topic: "branch_branch_a_orders",
      title: "Launch",
      body: "We are live",
    });
    expect(staleClaimBranch.status).toBe(403);

    const rogueData = await dispatch("staffStaleA", {
      topic: "branch_branch_b_orders",
      title: "Launch",
      body: "We are live",
      data: { click_action: "https://evil.example/phish" },
    });
    expect(rogueData.status).toBe(403);
  });

  it("support may publish globally with allowlisted data, and the publish is audited without copy", async () => {
    const res = await dispatch("support1", {
      topic: "tickets_escalated",
      title: "Escalation copy must not be audited",
      body: "Body copy must not be audited either",
      data: { type: "ticket_escalated", ticketId: "tk_1", branchId: "branch_a" },
    });
    expect(res.status).toBe(200);

    const audits = [...h.docs.entries()].filter(([k]) => k.startsWith("admin_audit_logs/"));
    expect(audits).toHaveLength(1);
    const row = audits[0][1];
    expect(row.action).toBe("notification_broadcast_topic_dispatch");
    expect(row.targetId).toBe("tickets_escalated");
    expect(row.actorUid).toBe("support_1");
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("Escalation copy must not be audited");
    expect(serialized).not.toContain("Body copy must not be audited");
  });

  it("brand admin may publish to any branch topic; customers are refused by role middleware", async () => {
    const res = await dispatch("brandStaleA", {
      topic: "branch_branch_b_tickets",
      title: "Heads up",
      body: "Please check tickets",
      data: { type: "ticket_reminder", ticketId: "tk_2" },
    });
    expect(res.status).toBe(200);

    const customer = await dispatch("customer", {
      topic: "branch_branch_a_orders",
      title: "Hi",
      body: "spam",
    });
    expect(customer.status).toBe(403);
  });
});
