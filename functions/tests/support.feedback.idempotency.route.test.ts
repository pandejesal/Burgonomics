import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * IDEMPOTENCY — POST /support/feedback.
 *
 * The route used to mint `fb_${Date.now()}_${random}`, so a feedback post that
 * COMMITTED but whose response was lost (client timeout) was indistinguishable
 * from one that never arrived: the customer's retry wrote a second row. With a
 * client `idempotencyKey` the document id is derived from
 * sha256(customerId + ":" + key), so retries converge on ONE row, and the same
 * key sent by another account can never land on it.
 *
 * These cases drive the REAL Express handler (real middleware, real schema), and
 * stub only Firestore + the token verifier.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const writes: Array<{ path: string; data: any }> = [];
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "owner-token") return { uid: "u_owner", role: "customer" };
    if (token === "other-token") return { uid: "u_other", role: "customer" };
    throw new Error("invalid token");
  });

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    set: async (data: any, options?: any) => {
      writes.push({ path, data });
      const next = options?.merge && docs.get(path) ? { ...docs.get(path) } : {};
      for (const [k, v] of Object.entries(data)) {
        if (v === "DELETE") delete next[k];
        else next[k] = v;
      }
      docs.set(path, next);
    },
  });

  const db = {
    collection(name: string) {
      return {
        doc: (id: string) => docRef(`${name}/${id}`),
      };
    },
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  const messaging = {
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
    subscribeToTopic: vi.fn(async () => ({ failureCount: 0 })),
    unsubscribeFromTopic: vi.fn(async () => ({ failureCount: 0 })),
  };

  return { docs, writes, verifyIdToken, db, messaging };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: h.messaging,
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "UNIT_TIMESTAMP",
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  return {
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

import { app } from "../src/index";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  h.docs.clear();
  h.writes.length = 0;
  h.docs.set("orders/ord_mine", { customerId: "u_owner", totals: { grandTotal: 100 } });
});

function post(body: Record<string, unknown>, token = "owner-token") {
  return fetch(`${baseUrl}/support/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

function feedbackWrites() {
  return h.writes.filter((w) => w.path.startsWith("support_feedback/"));
}

describe("POST /support/feedback idempotency", () => {
  it("returns the SAME id for a retried key and writes one row", async () => {
    const key = "feedback-retry-key-1";
    const first = await post({ rating: 5, comment: "great", idempotencyKey: key });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { id: string };

    const second = await post({ rating: 5, comment: "great", idempotencyKey: key });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { id: string; idempotentReplay?: boolean };

    expect(secondBody.id).toBe(firstBody.id);
    expect(secondBody.idempotentReplay).toBe(true);
    expect(feedbackWrites()).toHaveLength(1);
    expect(feedbackWrites()[0].data.customerId).toBe("u_owner");
  });

  it("rejects a REUSED key with different content as a conflict", async () => {
    const key = "feedback-conflict-key-1";
    const first = await post({ rating: 5, comment: "great", idempotencyKey: key });
    expect(first.status).toBe(201);
    // Same key, different rating: answering "already submitted" would hide that
    // the new feedback was never stored.
    const replay = await post({ rating: 1, comment: "terrible", idempotencyKey: key });
    expect(replay.status).toBe(409);
    expect((await replay.json()) as Record<string, unknown>).toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(feedbackWrites()).toHaveLength(1);
  });

  it("writes a separate row for a different key", async () => {
    const a = (await (await post({ rating: 4, idempotencyKey: "feedback-key-aaaa" })).json()) as {
      id: string;
    };
    const b = (await (await post({ rating: 2, idempotencyKey: "feedback-key-bbbb" })).json()) as {
      id: string;
    };
    expect(a.id).not.toBe(b.id);
    expect(feedbackWrites()).toHaveLength(2);
  });

  it("binds the uid: the same key from another account is a separate row", async () => {
    const mine = (await (await post({ rating: 3, idempotencyKey: "shared-feedback-key" })).json()) as {
      id: string;
    };
    const theirs = (
      await (await post({ rating: 3, idempotencyKey: "shared-feedback-key" }, "other-token")).json()
    ) as { id: string };
    expect(theirs.id).not.toBe(mine.id);
    expect(feedbackWrites()).toHaveLength(2);
    expect(feedbackWrites().map((w) => w.data.customerId)).toEqual(["u_owner", "u_other"]);
  });

  it("keeps the legacy behaviour without a key (a row per submission)", async () => {
    const a = (await (await post({ rating: 3, comment: "fine" })).json()) as { id: string };
    const b = (await (await post({ rating: 3, comment: "fine" })).json()) as { id: string };
    expect(a.id.startsWith("fb_u_owner_")).toBe(false);
    expect(a.id.startsWith("fb_")).toBe(true);
    expect(feedbackWrites()).toHaveLength(2);
  });

  it("rejects a malformed key with 400 and writes nothing", async () => {
    for (const bad of ["short", "key with spaces", "a".repeat(129)]) {
      const res = await post({ rating: 5, idempotencyKey: bad });
      expect(res.status, bad).toBe(400);
      // The body-level schema refuses it before the handler (validateBody) and
      // the handler's own guard is the second layer for non-route callers.
      const body = (await res.json()) as { details?: string[] };
      expect(
        (body.details ?? []).some((d) => d.includes("idempotencyKey")),
        `no idempotencyKey in ${JSON.stringify(body)}`,
      ).toBe(true);
    }
    expect(feedbackWrites()).toHaveLength(0);
  });

  it("still refuses a foreign order on a fresh key (nothing written)", async () => {
    h.docs.set("orders/ord_someone_else", { customerId: "u_other" });
    const res = await post({
      rating: 1,
      orderId: "ord_someone_else",
      idempotencyKey: "foreign-order-key",
    });
    expect(res.status).toBe(403);
    expect(feedbackWrites()).toHaveLength(0);
  });
});
