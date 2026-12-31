import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * P-51 — Zod query validation for GET /petpooja/unmatched.
 *
 * Verifies that `petpoojaUnmatchedQuerySchema` matches the exact contract of
 * the replaced manual `parseUnmatchedStatusFilter` helper:
 *   - omitted `status` defaults to `"open"`
 *   - `"open"` and `"all"` are accepted
 *   - unknown extra query keys are stripped/ignored
 *   - duplicate (`string[]`), empty, mixed-case, unknown, null, object, and
 *     numeric values are rejected with HTTP 400 and the exact error body
 *     `{ error: "Invalid status filter — use open or all" }`
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.ALLOW_LEGACY_CLAIM_ADMIN = "";
});

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const verifyIdToken = vi.fn();

  const makeDoc = (collectionName: string, docId: string): any => {
    const path = `${collectionName}/${docId}`;
    return {
      id: docId,
      path,
      async get() {
        return {
          id: docId,
          exists: docs[path] !== undefined,
          data: () => (docs[path] === undefined ? undefined : { ...docs[path] }),
        };
      },
      async set() {},
      async update() {},
      async delete() {},
    };
  };

  const makeQuery = (name: string): any => {
    const q: any = {
      where: () => q,
      orderBy: () => q,
      startAfter: () => q,
      limit: () => q,
      async get() {
        const rows = Object.keys(docs)
          .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
          .map((p) => {
            const id = p.slice(name.length + 1);
            return {
              id,
              exists: true,
              ref: makeDoc(name, id),
              data: () => ({ ...docs[p] }),
            };
          });
        return { docs: rows, empty: rows.length === 0 };
      },
    };
    return q;
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => makeDoc(name, id),
      orderBy: () => makeQuery(name),
      limit: () => makeQuery(name),
      where: () => makeQuery(name),
      startAfter: () => makeQuery(name),
      get: () => makeQuery(name).get(),
    }),
    async runTransaction(fn: any) {
      return fn({
        get: (ref: any) => ref.get(),
        set: () => {},
        update: () => {},
        delete: () => {},
      });
    },
  };

  return { docs, verifyIdToken, db };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    delete: () => "MOCK_DELETE",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => v,
    arrayRemove: (...v: unknown[]) => v,
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => ({ verifyIdToken: h.verifyIdToken }));
  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({ send: vi.fn() })),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: authFn,
    messaging: vi.fn(() => ({ send: vi.fn() })),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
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

import { petpoojaUnmatchedQuerySchema } from "../src/core/validation";
import { app } from "../src/index";

const EXPECTED_400_BODY = { error: "Invalid status filter — use open or all" };

describe("petpoojaUnmatchedQuerySchema (unit)", () => {
  it("defaults omitted status to open", () => {
    expect(petpoojaUnmatchedQuerySchema.safeParse({})).toEqual({
      success: true,
      data: { status: "open" },
    });
    expect(petpoojaUnmatchedQuerySchema.safeParse({ status: undefined })).toEqual({
      success: true,
      data: { status: "open" },
    });
  });

  it("accepts open and all and strips unrelated query keys", () => {
    expect(petpoojaUnmatchedQuerySchema.safeParse({ status: "open" })).toEqual({
      success: true,
      data: { status: "open" },
    });
    expect(petpoojaUnmatchedQuerySchema.safeParse({ status: "all", extra: "ignored" })).toEqual({
      success: true,
      data: { status: "all" },
    });
  });

  it.each([
    ["unknown string", { status: "bogus" }],
    ["empty string", { status: "" }],
    ["uppercase", { status: "OPEN" }],
    ["leading/trailing whitespace", { status: " open " }],
    ["duplicate query array", { status: ["open", "all"] }],
    ["single-element array", { status: ["open"] }],
    ["nested object", { status: { a: "open" } }],
    ["null", { status: null }],
    ["number", { status: 1 }],
    ["boolean", { status: true }],
  ])("rejects %s", (_label, input) => {
    const parsed = petpoojaUnmatchedQuerySchema.safeParse(input);
    expect(parsed.success).toBe(false);
  });

  it("is wired into GET /petpooja/unmatched in src/index.ts", () => {
    const indexSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    expect(indexSrc).toContain("petpoojaUnmatchedQuerySchema.safeParse(req.query ?? {})");
    expect(indexSrc).not.toContain("parseUnmatchedStatusFilter");
  });
});

describe("GET /petpooja/unmatched Zod query validation (route)", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolveListen, reject) => {
      server.once("listening", () => resolveListen());
      server.once("error", reject);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  beforeEach(() => {
    for (const key of Object.keys(h.docs)) delete h.docs[key];
    h.verifyIdToken.mockReset();
    h.verifyIdToken.mockResolvedValue({
      uid: "uid_brand",
      auth_time: Math.floor(Date.now() / 1000),
    });
    h.docs["users/uid_brand"] = { active: true };
    h.docs["admins/uid_brand"] = { role: "brand_owner", branchIds: [] };
    h.docs["unmatched_petpooja_orders/upo_open"] = { status: "needs_review", receivedAtMs: 100 };
    h.docs["unmatched_petpooja_orders/upo_done"] = { status: "reviewed", reviewedBy: "uid_brand", receivedAtMs: 200 };
  });

  const get = (path: string) =>
    fetch(`${baseUrl}${path}`, { headers: { Authorization: "Bearer staff-token" } });

  it("returns open rows when status is omitted or open, and all rows for status=all", async () => {
    const omitted = await get("/petpooja/unmatched");
    expect(omitted.status).toBe(200);
    expect((await omitted.json()).orders.map((r: any) => r.id)).toEqual(["upo_open"]);

    const explicitOpen = await get("/petpooja/unmatched?status=open&unrelated=1");
    expect(explicitOpen.status).toBe(200);
    expect((await explicitOpen.json()).orders.map((r: any) => r.id)).toEqual(["upo_open"]);

    const all = await get("/petpooja/unmatched?status=all");
    expect(all.status).toBe(200);
    expect((await all.json()).orders.map((r: any) => r.id).sort()).toEqual(["upo_done", "upo_open"]);
  });

  it.each([
    "?status=bogus",
    "?status=",
    "?status=OPEN",
    "?status=open&status=all",
    "?status=open&status=open",
  ])("returns 400 with exact error shape for %s", async (query) => {
    const res = await get(`/petpooja/unmatched${query}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(EXPECTED_400_BODY);
  });

  it("ignores Express 5 simple-parser bracket key ?status[a]=open (matches previous handler)", async () => {
    // Express 5 defaults to `simple` query parsing (`status[a]` is an unrelated
    // literal key, not a nested `status` object), so `status` is omitted -> `open`.
    const res = await get("/petpooja/unmatched?status[a]=open");
    expect(res.status).toBe(200);
    expect((await res.json()).orders.map((r: any) => r.id)).toEqual(["upo_open"]);
  });
});
