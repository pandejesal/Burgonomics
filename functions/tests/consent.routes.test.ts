import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * DPDP consent HTTP surface — POST /consent/record, GET /consent/state.
 *
 * W6-R5-F2: the routes had no tests at all. They are the only way a customer's
 * banner/settings decision becomes durable evidence, so the wire contract is
 * pinned here against the REAL Express app and the REAL service:
 *
 *  - 401 when no bearer token is presented (both routes);
 *  - 400 INVALID_CONSENT for a body that is not a known purpose + boolean;
 *  - 200 + the stored row on success;
 *  - 503 CONSENT_RECORD_FAILED when the datastore write fails (and no state row
 *    is left behind — the service commits state + evidence atomically);
 *  - 400 INVALID_NOTICE_VERSION when the client asserts a notice version this
 *    server never published (nothing is written), and the current version is
 *    accepted (W7-R5-F3);
 *  - a typed ConsentError keeps its own status/code: withdrawing `essential` is
 *    409 ESSENTIAL_NOT_WITHDRAWABLE (W6-R5-F5), granting it still works;
 *  - GET answers 503 CONSENT_READ_FAILED with a fixed body on a read fault —
 *    the same class the write path already answered 503 for (W7-R5-F4) — and
 *    projects a legacy `essential:false` row to granted while reporting skipped
 *    /repaired rows instead of dropping them silently (W7-R5-F5);
 *  - the uid ALWAYS comes from the verified token, never from the body: a body
 *    that names another account cannot write that account's consent rows.
 *
 * Only Firestore and the token verifier are doubles; every middleware, the
 * schema and the consent service are the shipped code.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const commitLog: string[] = [];
  let failNextCommit = false;
  let failNextRead = false;

  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "consent-token") return { uid: "u_consent", role: "customer" };
    if (token === "consent-token-b") return { uid: "u_consent_b", role: "customer" };
    throw new Error("invalid token");
  });

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    set: async (data: Record<string, any>, options?: { merge?: boolean }) => {
      const next =
        options?.merge && docs.get(path) ? { ...docs.get(path), ...data } : { ...data };
      docs.set(path, next);
    },
    get: async () => ({
      exists: docs.has(path),
      data: () => docs.get(path),
    }),
    collection: (name: string) => collection(`${path}/${name}`),
  });

  const collection = (path: string): any => ({
    doc: (id: string) => docRef(`${path}/${id}`),
    add: async (data: Record<string, any>) => {
      const id = `auto_${docs.size + 1}`;
      docs.set(`${path}/${id}`, { ...data });
      return { id };
    },
    get: async () => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error("simulated datastore read failure");
      }
      const prefix = `${path}/`;
      return {
        docs: [...docs.entries()]
          .filter(
            ([p]) =>
              p.startsWith(prefix) && !p.slice(prefix.length).includes("/")
          )
          .map(([p, data]) => ({
            id: p.slice(prefix.length),
            data: () => data,
          })),
      };
    },
  });

  const db = {
    collection,
    batch() {
      const ops: Array<{
        ref: { path: string };
        data: Record<string, any>;
        options?: { merge?: boolean };
      }> = [];
      return {
        set(
          ref: { path: string },
          data: Record<string, any>,
          options?: { merge?: boolean }
        ) {
          ops.push({ ref, data, options });
        },
        async commit() {
          if (failNextCommit) {
            failNextCommit = false;
            throw new Error("simulated datastore commit failure");
          }
          for (const op of ops) {
            commitLog.push(op.ref.path);
            const next =
              op.options?.merge && docs.get(op.ref.path)
                ? { ...docs.get(op.ref.path), ...op.data }
                : { ...op.data };
            docs.set(op.ref.path, next);
          }
        },
      };
    },
  };

  return {
    docs,
    commitLog,
    verifyIdToken,
    db,
    failNextCommit: () => {
      failNextCommit = true;
    },
    failNextRead: () => {
      failNextRead = true;
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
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
      messaging: vi.fn(() => ({})),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => ({})),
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
  server = app.listen(0, "127.0.0.1");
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
  h.commitLog.length = 0;
});

const AUTH = { authorization: "Bearer consent-token" };

function record(body: unknown, headers: Record<string, string> = AUTH) {
  return fetch(`${baseUrl}/consent/record`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("POST /consent/record — contract", () => {
  it("is 401 without a bearer token, before any validation", async () => {
    const res = await record({ purpose: "analytics", granted: true }, {});
    expect(res.status).toBe(401);
    await res.text();
    expect(h.docs.size).toBe(0);
  });

  it("answers 400 INVALID_CONSENT for an unknown purpose or a missing decision", async () => {
    const unknownPurpose = await record({ purpose: "advertising", granted: true });
    expect(unknownPurpose.status).toBe(400);
    expect(await unknownPurpose.json()).toMatchObject({ code: "INVALID_CONSENT" });

    const missingDecision = await record({ purpose: "analytics" });
    expect(missingDecision.status).toBe(400);
    expect(await missingDecision.json()).toMatchObject({ code: "INVALID_CONSENT" });

    // Neither bad request may leave evidence behind.
    expect(h.commitLog).toEqual([]);
    expect(h.docs.size).toBe(0);
  });

  it("answers 200 with the stored row and commits state + event together", async () => {
    const res = await record({ purpose: "analytics", granted: true, method: "banner" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      consent: { purpose: "analytics", granted: true, method: "banner" },
    });
    expect(typeof body.consent.updatedAt).toBe("string");

    expect(h.docs.get("users/u_consent/consent_state/analytics")).toMatchObject({
      purpose: "analytics",
      granted: true,
      method: "banner",
    });
    const events = [...h.docs.keys()].filter((p) =>
      p.startsWith("users/u_consent/consent_events/")
    );
    expect(events).toHaveLength(1);
    expect(h.docs.get(events[0])).toMatchObject({
      purpose: "analytics",
      granted: true,
      actor: "customer",
    });
  });

  it("takes the uid from the verified token, never from the body", async () => {
    const res = await record({
      purpose: "marketing",
      granted: true,
      uid: "u_other",
      customerId: "u_other",
    });
    expect(res.status).toBe(200);
    await res.text();

    expect(h.docs.has("users/u_consent/consent_state/marketing")).toBe(true);
    expect(
      [...h.docs.keys()].some((p) => p.startsWith("users/u_other/"))
    ).toBe(false);
    // The caller's own identity is the only account touched.
    expect(
      [...h.docs.keys()].every((p) => p.startsWith("users/u_consent/"))
    ).toBe(true);
  });

  it("answers 503 CONSENT_RECORD_FAILED when the write fails, writing nothing", async () => {
    h.failNextCommit();
    const res = await record({ purpose: "whatsapp_updates", granted: true });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "CONSENT_RECORD_FAILED" });
    expect(h.docs.size).toBe(0);
  });

  it("passes a typed ConsentError through: essential cannot be withdrawn (409)", async () => {
    const res = await record({ purpose: "essential", granted: false });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "ESSENTIAL_NOT_WITHDRAWABLE" });
    expect(body.error).toMatch(/essential/i);
    expect(h.docs.size).toBe(0);
    expect(h.commitLog).toEqual([]);
  });

  it("still records a GRANT of essential (the banner path)", async () => {
    const res = await record({ purpose: "essential", granted: true, method: "banner" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      consent: { purpose: "essential", granted: true },
    });
    expect(h.docs.get("users/u_consent/consent_state/essential")).toMatchObject({
      granted: true,
    });
  });

  it("withdraws an optional purpose normally", async () => {
    await record({ purpose: "personalized_ads", granted: true });
    const res = await record({ purpose: "personalized_ads", granted: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      consent: { purpose: "personalized_ads", granted: false },
    });
    expect(
      [...h.docs.keys()].filter((p) =>
        p.startsWith("users/u_consent/consent_events/")
      )
    ).toHaveLength(2);
  });
});

describe("GET /consent/state — contract", () => {
  it("is 401 without a bearer token", async () => {
    const res = await fetch(`${baseUrl}/consent/state`);
    expect(res.status).toBe(401);
    await res.text();
  });

  it("returns the caller's own state and nothing from another account", async () => {
    h.docs.set("users/u_consent_b/consent_state/analytics", {
      purpose: "analytics",
      granted: false,
      noticeVersion: "2026-12-14",
      method: "settings",
      updatedAt: "2026-12-14T09:00:00.000Z",
    });
    await record({ purpose: "marketing", granted: true });

    const res = await fetch(`${baseUrl}/consent/state`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.uid).toBe("u_consent");
    expect(body.purposes.map((p: any) => p.purpose)).toEqual(["marketing"]);
    expect(body.purposes[0]).toMatchObject({ granted: true });
  });

  it("answers a fixed 503 CONSENT_READ_FAILED when the read breaks (no detail leaks) (W7-R5-F4)", async () => {
    h.failNextRead();
    const res = await fetch(`${baseUrl}/consent/state`, { headers: AUTH });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ code: "CONSENT_READ_FAILED" });
    expect(body.error).toBe("Failed to read consent state");
    expect(JSON.stringify(body)).not.toMatch(/simulated datastore read failure/);
  });

  it("projects a legacy essential:false row to granted and reports malformed rows (W7-R5-F5)", async () => {
    h.docs.set("users/u_consent/consent_state/essential", {
      purpose: "essential",
      granted: false,
      noticeVersion: "2026-12-14",
      method: "settings",
      updatedAt: "2026-12-01T08:30:00.000Z",
    });
    h.docs.set("users/u_consent/consent_state/broken", { purpose: "broken" });
    h.docs.set("users/u_consent/consent_state/analytics", {
      purpose: "analytics",
      granted: true,
    });

    const res = await fetch(`${baseUrl}/consent/state`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = await res.json();
    const essential = body.purposes.find((row: any) => row.purpose === "essential");
    // The client contract is unchanged for a normal row; the projection never
    // lets a "withdrawn essential" leak to the app.
    expect(essential).toMatchObject({
      granted: true,
      method: "settings",
      updatedAt: "2026-12-01T08:30:00.000Z",
    });
    expect(body.projection).toEqual({ repaired: 1, skipped: 1, essentialCoerced: 1 });
  });

  it("refuses a client-asserted notice version with 400 INVALID_NOTICE_VERSION and writes nothing (W7-R5-F3)", async () => {
    const res = await record({
      purpose: "marketing",
      granted: true,
      noticeVersion: "2027-01-01",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_NOTICE_VERSION" });
    expect(h.docs.size).toBe(0);
    expect(h.commitLog).toEqual([]);
  });

  it("accepts the reviewed notice version and stamps it", async () => {
    const res = await record({
      purpose: "analytics",
      granted: true,
      noticeVersion: "2026-12-14",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      consent: { purpose: "analytics", noticeVersion: "2026-12-14" },
    });
  });
});
