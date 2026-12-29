import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type StoredDoc = Record<string, unknown>;

const store = vi.hoisted(() => {
  const docs = new Map<string, StoredDoc>();
  let useTransactions = true;

  const snapFor = (path: string, staged?: Map<string, StoredDoc>) => {
    const data = staged?.has(path) ? staged.get(path) : docs.get(path);
    return {
      exists: data !== undefined,
      data: () => (data ? { ...data } : undefined),
    };
  };

  const makeRef = (path: string) => ({
    id: path.split("/").pop() ?? "",
    path,
    async get() {
      return snapFor(path);
    },
    async set(data: StoredDoc) {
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
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      if (!useTransactions) throw new Error("Transactions disabled in fake");
      const staged = new Map<string, StoredDoc>();
      const tx = {
        get: async (ref: { path: string }) => snapFor(ref.path, staged),
        set: (ref: { path: string }, data: StoredDoc) => {
          staged.set(ref.path, { ...data });
        },
      };
      const result = await fn(tx);
      for (const [path, value] of staged) {
        docs.set(path, value);
      }
      return result;
    },
  };

  return {
    docs,
    db,
    setTransactionsEnabled(enabled: boolean) {
      useTransactions = enabled;
    },
    reset() {
      docs.clear();
      useTransactions = true;
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: store.db,
  auth: { verifyIdToken: vi.fn() },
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
    if (header.startsWith("Bearer uid:")) {
      req.user = { uid: header.slice("Bearer uid:".length) };
      next();
      return;
    }
    res.status(401).json({ code: "UNAUTHORIZED", error: "Unauthorized" });
  },
}));

import {
  FRANCHISE_LEAD_DAILY_LIMIT,
  franchiseLeadIstDayKey,
  registerFranchiseLeadRoutes,
} from "../src/modules/franchise/franchiseLeadRoute";

function payloadFor(uid: string, idempotencyKey?: string) {
  return {
    customerId: uid,
    name: "Asha Patel",
    phone: "9876543210",
    city: "Ahmedabad",
    message: "Interested in a franchise outlet.",
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

function leadPathsFor(uid: string): string[] {
  return [...store.docs.entries()]
    .filter(
      ([path, doc]) =>
        path.startsWith("franchise_leads/") && doc.customerId === uid,
    )
    .map(([path]) => path);
}

describe("POST /franchise/leads per-uid daily quota", () => {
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const submit = (uid: string, body: Record<string, unknown>) =>
    fetch(`${baseUrl}/franchise/leads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer uid:${uid}`,
      },
      body: JSON.stringify(body),
    });

  it("exports a daily limit of 10 and allows 10 keyless leads before returning 429 on the 11th without writing", async () => {
    expect(FRANCHISE_LEAD_DAILY_LIMIT).toBe(10);
    const uid = "cap_user_daily_1";

    for (let i = 0; i < FRANCHISE_LEAD_DAILY_LIMIT; i++) {
      const res = await submit(uid, payloadFor(uid));
      expect(res.status).toBe(201);
    }
    expect(leadPathsFor(uid)).toHaveLength(10);

    const eleventh = await submit(uid, payloadFor(uid));
    expect(eleventh.status).toBe(429);
    const body = (await eleventh.json()) as { code?: string; error?: string };
    expect(body.code).toBe("FRANCHISE_LEAD_RATE_LIMITED");
    expect(body.error).toBe(
      "Too many franchise applications submitted today. Please try again tomorrow or contact us directly.",
    );

    // No 11th lead doc and no extra quota increment committed.
    expect(leadPathsFor(uid)).toHaveLength(10);
    expect(store.docs.get(`franchise_lead_quota/${uid}`)).toEqual({
      dayKey: franchiseLeadIstDayKey(),
      count: 10,
    });
  });

  it("never consumes quota on idempotent replays, even after quota is exhausted", async () => {
    const uid = "cap_user_replay_1";
    const firstKey = "replay-key-cap-0001";
    const firstPayload = payloadFor(uid, firstKey);

    const first = await submit(uid, firstPayload);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { id: string };

    // Fill remaining 9 slots of today's quota with distinct keyed leads.
    for (let i = 1; i < FRANCHISE_LEAD_DAILY_LIMIT; i++) {
      const res = await submit(uid, payloadFor(uid, `fill-key-cap-${String(i).padStart(4, "0")}`));
      expect(res.status).toBe(201);
    }
    expect(leadPathsFor(uid)).toHaveLength(10);

    // A brand-new key is refused with 429.
    const newLead = await submit(uid, payloadFor(uid, "fresh-key-cap-after-full"));
    expect(newLead.status).toBe(429);

    // Replaying the original lead still succeeds cleanly without touching quota.
    const replay = await submit(uid, firstPayload);
    expect(replay.status).toBe(201);
    const replayBody = (await replay.json()) as {
      id: string;
      idempotentReplay?: boolean;
    };
    expect(replayBody.id).toBe(firstBody.id);
    expect(replayBody.idempotentReplay).toBe(true);

    expect(leadPathsFor(uid)).toHaveLength(10);
    expect(store.docs.get(`franchise_lead_quota/${uid}`)?.count).toBe(10);
  });

  it("enforces quota per uid so another uid on the same day is unaffected", async () => {
    const uidA = "cap_user_iso_a";
    const uidB = "cap_user_iso_b";

    for (let i = 0; i < FRANCHISE_LEAD_DAILY_LIMIT; i++) {
      expect((await submit(uidA, payloadFor(uidA))).status).toBe(201);
    }
    expect((await submit(uidA, payloadFor(uidA))).status).toBe(429);

    const bobFirst = await submit(uidB, payloadFor(uidB));
    expect(bobFirst.status).toBe(201);
    expect(leadPathsFor(uidA)).toHaveLength(10);
    expect(leadPathsFor(uidB)).toHaveLength(1);
  });

  it("resets the counter when the IST calendar day changes", async () => {
    // 18:29:59 UTC = 23:59:59 IST on 2026-12-29; +2s crosses midnight IST.
    const beforeMidnightIst = Date.parse("2026-12-29T18:29:59.000Z");
    const afterMidnightIst = beforeMidnightIst + 2000;
    expect(franchiseLeadIstDayKey(beforeMidnightIst)).toBe("2026-12-29");
    expect(franchiseLeadIstDayKey(afterMidnightIst)).toBe("2026-12-30");

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(beforeMidnightIst);
    const uid = "cap_user_ist_rollover";

    for (let i = 0; i < FRANCHISE_LEAD_DAILY_LIMIT; i++) {
      expect((await submit(uid, payloadFor(uid))).status).toBe(201);
    }
    expect((await submit(uid, payloadFor(uid))).status).toBe(429);
    expect(store.docs.get(`franchise_lead_quota/${uid}`)).toEqual({
      dayKey: "2026-12-29",
      count: 10,
    });

    nowSpy.mockReturnValue(afterMidnightIst);
    expect((await submit(uid, payloadFor(uid))).status).toBe(201);
    expect(store.docs.get(`franchise_lead_quota/${uid}`)).toEqual({
      dayKey: "2026-12-30",
      count: 1,
    });
    expect(leadPathsFor(uid)).toHaveLength(11);
  });

  it("also enforces quota on the non-transaction fallback when runTransaction is unavailable", async () => {
    store.setTransactionsEnabled(false);
    const rawDb = store.db as { runTransaction?: unknown };
    const savedRunTransaction = rawDb.runTransaction;
    rawDb.runTransaction = undefined;

    try {
      const uid = "cap_user_no_tx_1";
      for (let i = 0; i < FRANCHISE_LEAD_DAILY_LIMIT; i++) {
        expect((await submit(uid, payloadFor(uid))).status).toBe(201);
      }
      expect((await submit(uid, payloadFor(uid))).status).toBe(429);
      expect(leadPathsFor(uid)).toHaveLength(10);
      expect(store.docs.get(`franchise_lead_quota/${uid}`)?.count).toBe(10);
    } finally {
      rawDb.runTransaction = savedRunTransaction;
    }
  });
});
