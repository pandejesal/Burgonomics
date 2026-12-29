import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { franchiseLeadSchema } from "../src/core/validation";

type StoredDoc = Record<string, unknown>;

const store = vi.hoisted(() => {
  const docs = new Map<string, StoredDoc>();
  let forceError: Error | null = null;

  const makeRef = (path: string) => ({
    id: path.split("/").pop() ?? "",
    path,
    async get() {
      if (forceError) throw forceError;
      const data = docs.get(path);
      return {
        exists: data !== undefined,
        data: () => (data ? { ...data } : undefined),
      };
    },
    async set(data: StoredDoc) {
      if (forceError) throw forceError;
      docs.set(path, { ...data });
    },
  });

  const db = {
    collection(name: string) {
      return {
        doc(id: string) {
          return makeRef(`${name}/${id}`);
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      if (forceError) throw forceError;
      const tx = {
        get: (ref: ReturnType<typeof makeRef>) => ref.get(),
        set: (ref: ReturnType<typeof makeRef>, data: StoredDoc) => {
          docs.set(ref.path, { ...data });
        },
      };
      return fn(tx);
    },
  };

  return {
    docs,
    db,
    setForceError(err: Error | null) {
      forceError = err;
    },
    reset() {
      docs.clear();
      forceError = null;
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: store.db,
  auth: {
    verifyIdToken: vi.fn(async (token: string) => {
      if (token === "tok_alice") return { uid: "cust_alice" };
      if (token === "tok_bob") return { uid: "cust_bob" };
      throw new Error("invalid token");
    }),
  },
  messaging: {},
}));

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "SERVER_TIMESTAMP",
  },
}));

vi.mock("../src/core/middleware", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const header = String(req.headers.authorization ?? "");
    if (header === "Bearer tok_alice") {
      req.user = { uid: "cust_alice" };
      next();
      return;
    }
    if (header === "Bearer tok_bob") {
      req.user = { uid: "cust_bob" };
      next();
      return;
    }
    res.status(401).json({ code: "UNAUTHORIZED", error: "Unauthorized" });
  },
}));

import {
  deriveFranchiseLeadId,
  registerFranchiseLeadRoutes,
} from "../src/modules/franchise/franchiseLeadRoute";

const ROOT = resolve(__dirname, "../..");
const indexSrc = readFileSync(resolve(ROOT, "functions/src/index.ts"), "utf8");

describe("franchiseLeadSchema validation", () => {
  it("accepts a valid payload and trims strings", () => {
    const parsed = franchiseLeadSchema.safeParse({
      customerId: "cust_alice",
      name: "  Asha Patel  ",
      phone: " +91 98765 43210 ",
      city: " Ahmedabad ",
      message: "  Interested in opening a store.  ",
      idempotencyKey: "lead-key-1234",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.name).toBe("Asha Patel");
      expect(parsed.data.city).toBe("Ahmedabad");
      expect(parsed.data.message).toBe("Interested in opening a store.");
    }
  });

  it("rejects empty/oversized fields, short phone, bad customerId, and bad idempotencyKey", () => {
    const base = {
      customerId: "cust_alice",
      name: "Asha Patel",
      phone: "+919876543210",
      city: "Ahmedabad",
    };
    expect(franchiseLeadSchema.safeParse({ ...base, name: "   " }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, name: "a".repeat(121) }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, phone: "12345" }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, phone: "1".repeat(21) }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, city: "" }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, city: "c".repeat(121) }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, message: "m".repeat(2001) }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, customerId: "bad/id" }).success).toBe(false);
    expect(franchiseLeadSchema.safeParse({ ...base, idempotencyKey: "short" }).success).toBe(false);
  });
});

describe("POST /franchise/leads route", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerFranchiseLeadRoutes(app);
    await new Promise<void>((done) => {
      server = app.listen(0, "127.0.0.1", () => done());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  beforeEach(() => {
    store.reset();
  });

  it("is enrolled in requireAppCheck and mounted in functions/src/index.ts", () => {
    const start = indexSrc.indexOf("app.use(\n  [");
    const end = indexSrc.indexOf("requireAppCheck", start);
    expect(start).toBeGreaterThan(-1);
    expect(indexSrc.slice(start, end)).toContain('"/franchise/leads"');
    expect(indexSrc).toContain("registerFranchiseLeadRoutes(app);");
  });

  it("rejects unauthenticated requests with 401 and writes nothing", async () => {
    const res = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customerId: "cust_alice",
        name: "Asha",
        phone: "9876543210",
        city: "Surat",
      }),
    });
    expect(res.status).toBe(401);
    expect(store.docs.size).toBe(0);
  });

  it("rejects spoofed customerId with 403 and writes nothing", async () => {
    const res = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_alice",
      },
      body: JSON.stringify({
        customerId: "cust_bob",
        name: "Asha",
        phone: "9876543210",
        city: "Surat",
      }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("FRANCHISE_CUSTOMER_MISMATCH");
    expect(store.docs.size).toBe(0);
  });

  it("writes franchise_leads/{id} with server-owned status, requestId, and timestamps", async () => {
    const res = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_alice",
      },
      body: JSON.stringify({
        customerId: "cust_alice",
        name: "  Asha Patel  ",
        phone: "9876543210",
        city: "Ahmedabad",
        message: "Looking for a corner location.",
        status: "approved",
        isApproved: true,
        requestId: "forged_id",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      requestId: string;
      status: string;
    };
    expect(body.id).toMatch(/^fl_[a-f0-9]{24}$/);
    expect(body.requestId).toBe(body.id);
    expect(body.status).toBe("new");

    const saved = store.docs.get(`franchise_leads/${body.id}`);
    expect(saved).toEqual({
      id: body.id,
      requestId: body.id,
      customerId: "cust_alice",
      name: "Asha Patel",
      phone: "9876543210",
      city: "Ahmedabad",
      message: "Looking for a corner location.",
      status: "new",
      createdAt: "SERVER_TIMESTAMP",
      updatedAt: "SERVER_TIMESTAMP",
    });
  });

  it("replays identical idempotencyKey without duplicating and rejects conflicting reuse with 409", async () => {
    const payload = {
      customerId: "cust_alice",
      name: "Asha Patel",
      phone: "9876543210",
      city: "Vadodara",
      message: "First enquiry",
      idempotencyKey: "same-key-0001",
    };

    const first = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_alice",
      },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { id: string; requestId: string };
    expect(firstBody.id).toBe(deriveFranchiseLeadId("cust_alice", "same-key-0001"));

    const replay = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_alice",
      },
      body: JSON.stringify(payload),
    });
    expect(replay.status).toBe(201);
    const replayBody = (await replay.json()) as {
      id: string;
      requestId: string;
      idempotentReplay?: boolean;
    };
    expect(replayBody.id).toBe(firstBody.id);
    expect(replayBody.requestId).toBe(firstBody.requestId);
    expect(replayBody.idempotentReplay).toBe(true);
    expect(
      [...store.docs.keys()].filter((path) => path.startsWith("franchise_leads/")),
    ).toHaveLength(1);

    const conflict = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_alice",
      },
      body: JSON.stringify({ ...payload, city: "Rajkot" }),
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { code?: string };
    expect(conflictBody.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(store.docs.get(`franchise_leads/${firstBody.id}`)?.city).toBe("Vadodara");

    // Same key used by another account hashes to a distinct document id.
    const bobRes = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_bob",
      },
      body: JSON.stringify({ ...payload, customerId: "cust_bob" }),
    });
    expect(bobRes.status).toBe(201);
    const bobBody = (await bobRes.json()) as { id: string };
    expect(bobBody.id).not.toBe(firstBody.id);
    expect(
      [...store.docs.keys()].filter((path) => path.startsWith("franchise_leads/")),
    ).toHaveLength(2);
  });

  it("returns an opaque 500 error when Firestore fails (no raw detail leak)", async () => {
    store.setForceError(new Error("SECRET_FIRESTORE_INTERNALS"));
    const res = await fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_alice",
      },
      body: JSON.stringify({
        customerId: "cust_alice",
        name: "Asha",
        phone: "9876543210",
        city: "Surat",
      }),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain("FRANCHISE_LEAD_WRITE_FAILED");
    expect(text).not.toContain("SECRET_FIRESTORE_INTERNALS");
  });
});
