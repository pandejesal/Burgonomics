import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * Regression: documented typed refusals must keep their 4xx/5xx + code.
 *  - /tickets/message + /tickets/escalate used respondInternalError, collapsing
 *    deliberate 403 TICKET_FORBIDDEN / 404 TICKET_NOT_FOUND into an opaque 500.
 *  - /auth/assignRole mapped every non-"Permission denied" throw to 400,
 *    collapsing the retryable typed 503 REGIONAL_BRANCH_SCOPE_UNAVAILABLE
 *    (no claims minted) into a non-retryable malformed-request verdict.
 * Real Express app + real services; only the datastore/token boundary faked.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const state = { branchesThrow: false };
  const tokens: Record<string, Record<string, unknown>> = {
    customer: { uid: "cust_1", role: "customer", branchIds: [] },
    brand: { uid: "brand_1", role: "brand_owner", isBrandAdmin: true, branchIds: [] },
  };
  const verifyIdToken = vi.fn(async (token: string) => {
    const decoded = tokens[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
  });

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: async () => ({
      exists: docs.has(path),
      data: () => (docs.has(path) ? { ...docs.get(path) } : undefined),
    }),
    set: async (data: any, options?: any) => {
      if (options?.merge) docs.set(path, { ...(docs.get(path) || {}), ...data });
      else docs.set(path, { ...data });
    },
    create: async (data: any) => docs.set(path, { ...data }),
    update: async (data: any) => docs.set(path, { ...(docs.get(path) || {}), ...data }),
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
        if (path === "branches" && state.branchesThrow) {
          throw new Error("branches lookup exploded (test double)");
        }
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

  const auth = {
    verifyIdToken,
    getUser: vi.fn(async () => ({ customClaims: {} })),
    setCustomUserClaims: vi.fn(async () => undefined),
    revokeRefreshTokens: vi.fn(async () => undefined),
  };
  const messaging = {
    subscribeToTopic: vi.fn(async () => ({ successCount: 1, failureCount: 0 })),
    unsubscribeFromTopic: vi.fn(async () => ({ successCount: 1, failureCount: 0 })),
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
    sendMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
  };
  return { docs, state, tokens, verifyIdToken, db, auth, messaging };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: h.auth, messaging: h.messaging }));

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
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => h.auth),
      messaging: vi.fn(() => h.messaging),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => h.auth),
    messaging: vi.fn(() => h.messaging),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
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
  pushToCustomer: vi.fn(async () => ({ attempted: false, delivered: false, inboxPersisted: false })),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  sendFcmMessage: vi.fn(async () => true),
  sendMulticastFcm: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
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

beforeEach(() => {
  h.docs.clear();
  h.state.branchesThrow = false;
  h.docs.set("users/cust_1", { uid: "cust_1", active: true });
  h.docs.set("users/brand_1", { uid: "brand_1", active: true });
  h.docs.set("admins/brand_1", { role: "brand_owner", active: true, branchIds: [] });
  h.docs.set("support_tickets/tkt_cust_2", {
    id: "tkt_cust_2",
    customerId: "cust_2",
    branchId: "branch_b",
    status: "open",
    timeline: [],
  });
  warnSpy.mockClear();
  errorSpy.mockClear();
});

async function post(path: string, body: Record<string, unknown>, token: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe("route error mapping regression", () => {
  it("tickets/message: another customer's ticket is 403 TICKET_FORBIDDEN, not 500", async () => {
    const res = await post("/tickets/message", { ticketId: "tkt_cust_2", text: "hi" }, "customer");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("TICKET_FORBIDDEN");
    expect((h.docs.get("support_tickets/tkt_cust_2") as any).timeline).toHaveLength(0);
  });

  it("tickets/message: missing ticket is 404 TICKET_NOT_FOUND, not 500", async () => {
    const res = await post("/tickets/message", { ticketId: "tkt_missing", text: "hi" }, "customer");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("TICKET_NOT_FOUND");
  });

  it("tickets/escalate: missing ticket is 404 TICKET_NOT_FOUND, not 500", async () => {
    const res = await post(
      "/tickets/escalate",
      { ticketId: "tkt_missing", targetTier: "brand_support", reason: "needs brand help" },
      "brand"
    );
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("TICKET_NOT_FOUND");
  });

  it("auth/assignRole: failed regional scope lookup is retryable 503 with its code, not 400", async () => {
    h.state.branchesThrow = true;
    const res = await post(
      "/auth/assignRole",
      { targetUid: "target_1", role: "regional_manager", branchIds: ["branch_x"], cityIds: ["CityX"] },
      "brand"
    );
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("REGIONAL_BRANCH_SCOPE_UNAVAILABLE");
  });
});
