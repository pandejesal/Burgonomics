import { createHash } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const sends: Array<{ tokens: string[]; payload: any; opts: any }> = [];
  let autoId = 0;
  let txChain: Promise<unknown> = Promise.resolve();
  let failDeviceTokensRead = false;
  let failSendMulticast = false;

  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    const base = merge && docs.get(path) ? { ...docs.get(path) } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "__DELETE__") delete base[key];
      else base[key] = copy(value);
    }
    docs.set(path, base);
  };

  const makeRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: docs.has(path),
        id,
        data: () => copy(docs.get(path)),
      })),
      set: vi.fn(async (data: any, opts?: { merge?: boolean }) => apply(path, data, opts?.merge)),
      update: vi.fn(async (data: any) => apply(path, data, true)),
      delete: vi.fn(async () => void docs.delete(path)),
      collection: (sub: string) => ({
        doc: (childId: string) => makeRef(`${col}/${id}/${sub}`, childId),
      }),
    };
  };

  const db: any = {
    collection: (col: string) => ({
      doc: (id?: string) => {
        if (!id) {
          autoId += 1;
          id = `auto_${autoId}`;
        }
        return makeRef(col, id);
      },
      limit: (_n: number) => ({
        get: vi.fn(async () => {
          if (col === "device_tokens" && failDeviceTokensRead) {
            throw new Error("firestore read unavailable");
          }
          const matched = [...docs.entries()]
            .filter(([p]) => p.startsWith(`${col}/`) && p.split("/").length === 2)
            .map(([p, d]) => ({ id: p.split("/")[1], data: () => copy(d) }));
          return { docs: matched, forEach: (fn: any) => matched.forEach(fn) };
        }),
      }),
      add: vi.fn(async (data: any) => {
        autoId += 1;
        const id = `auto_${autoId}`;
        docs.set(`${col}/${id}`, copy(data));
        return { id };
      }),
    }),
    getAll: async (...refs: any[]) =>
      refs.map((r) => ({ id: r.id, exists: docs.has(r.path), data: () => copy(docs.get(r.path)) })),
    runTransaction: (callback: (tx: any) => Promise<any>) => {
      const run = txChain.then(async () => {
        const pending: Array<() => void> = [];
        const result = await callback({
          get: async (ref: any) => ref.get(),
          set: (ref: any, data: any, opts?: { merge?: boolean }) =>
            pending.push(() => apply(ref.path, data, opts?.merge)),
          update: (ref: any, data: any) => pending.push(() => apply(ref.path, data, true)),
          delete: (ref: any) => pending.push(() => docs.delete(ref.path)),
        });
        for (const write of pending) write();
        return result;
      });
      txChain = run.catch(() => undefined);
      return run;
    },
  };

  const sendMulticastFcm = vi.fn(async (tokens: string[], payload: any, _uid: any, opts: any) => {
    if (failSendMulticast) throw new Error("FCM transient error");
    sends.push({ tokens, payload, opts });
    return {
      successCount: tokens.length,
      failureCount: 0,
      prunedTokens: [],
      providerAccepted: tokens.length,
      providerFailed: 0,
    };
  });

  return {
    docs,
    sends,
    db,
    sendMulticastFcm,
    setFailDeviceTokensRead: (v: boolean) => {
      failDeviceTokensRead = v;
    },
    setFailSendMulticast: (v: boolean) => {
      failSendMulticast = v;
    },
    reset: () => {
      docs.clear();
      sends.length = 0;
      autoId = 0;
      txChain = Promise.resolve();
      failDeviceTokensRead = false;
      failSendMulticast = false;
      sendMulticastFcm.mockClear();
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => "MOCK_TS",
      arrayRemove: (...items: any[]) => items,
      delete: () => "__DELETE__",
    },
  },
}));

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
  sendMulticastFcm: h.sendMulticastFcm,
}));

import { broadcastToDevices } from "../src/modules/notifications/broadcast";

const CALLER = { uid: "brand_1", email: "owner@burgonomics.in" };

beforeEach(() => {
  h.reset();
  h.docs.set("device_tokens/tok_1", { token: "tok_1", userId: "u1" });
  h.docs.set("device_tokens/tok_2", { token: "tok_2", userId: "u2" });
});

describe("P-79(b) broadcast idempotencyKey", () => {
  it("hashes idempotencyKey into a safe deterministic doc id and replays prior summary without re-sending", async () => {
    const rawKey = "  campaign/2026/bogo__launch  ";
    const expectedHash = createHash("sha256").update(rawKey.trim()).digest("hex");
    const expectedDocId = `idem_${expectedHash}`;

    const first = await broadcastToDevices(
      {
        title: "BOGO",
        body: "Double cheese today",
        purpose: "offers",
        idempotencyKey: rawKey,
      },
      CALLER
    );
    expect(first.broadcastId).toBe(expectedDocId);
    expect(first.reused).toBeUndefined();
    expect(first.success).toBe(true);
    expect(first.sentCount).toBe(2);
    expect(h.sends).toHaveLength(1);

    const saved = h.docs.get(`broadcasts/${expectedDocId}`);
    expect(saved.idempotencyState).toBe("completed");
    expect(saved.idempotencyKeyHash).toBe(expectedHash);
    expect(saved.idempotencyKey).toBeUndefined();

    const replay = await broadcastToDevices(
      {
        title: "BOGO",
        body: "Double cheese today",
        purpose: "offers",
        idempotencyKey: rawKey.trim(),
      },
      CALLER
    );
    expect(replay.reused).toBe(true);
    expect(replay.broadcastId).toBe(expectedDocId);
    expect(replay.sentCount).toBe(2);
    expect(replay.successCount).toBe(2);
    expect(replay.targeted).toBe(2);
    expect(replay.status).toBe("sent");
    expect(replay.nextCursor).toBeNull();
    // No second push and no duplicate audit log.
    expect(h.sends).toHaveLength(1);
    const audits = [...h.docs.keys()].filter((k) => k.startsWith("admin_audit_logs/"));
    expect(audits).toHaveLength(1);
  });

  it("lets exactly one concurrent broadcast send for the same idempotencyKey", async () => {
    const results = await Promise.allSettled([
      broadcastToDevices(
        { title: "Flash", body: "Now", purpose: "offers", idempotencyKey: "flash-1" },
        CALLER
      ),
      broadcastToDevices(
        { title: "Flash", body: "Now", purpose: "offers", idempotencyKey: "flash-1" },
        CALLER
      ),
    ]);
    expect(h.sends).toHaveLength(1);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    // Any rejected concurrent call must fail with 409 in-progress.
    for (const r of results) {
      if (r.status === "rejected") {
        expect((r.reason as any)?.statusCode).toBe(409);
      }
    }
  });

  it("sends independently when idempotencyKey differs or is omitted", async () => {
    const a = await broadcastToDevices(
      { title: "A", body: "Body A", purpose: "offers", idempotencyKey: "key-a" },
      CALLER
    );
    const b = await broadcastToDevices(
      { title: "B", body: "Body B", purpose: "offers", idempotencyKey: "key-b" },
      CALLER
    );
    const c = await broadcastToDevices(
      { title: "C", body: "Body C", purpose: "offers" },
      CALLER
    );
    expect(h.sends).toHaveLength(3);
    expect(new Set([a.broadcastId, b.broadcastId, c.broadcastId]).size).toBe(3);
  });

  it("releases the claim if an error occurs before fan-out so a retry succeeds", async () => {
    h.setFailDeviceTokensRead(true);
    await expect(
      broadcastToDevices(
        { title: "Retryable", body: "Body", purpose: "offers", idempotencyKey: "retry-1" },
        CALLER
      )
    ).rejects.toThrow("firestore read unavailable");
    expect(h.sends).toHaveLength(0);

    h.setFailDeviceTokensRead(false);
    const retried = await broadcastToDevices(
      { title: "Retryable", body: "Body", purpose: "offers", idempotencyKey: "retry-1" },
      CALLER
    );
    expect(retried.success).toBe(true);
    expect(retried.sentCount).toBe(2);
    expect(h.sends).toHaveLength(1);
  });

  it("keeps the claim (409) if fan-out already started and threw, preventing double-send", async () => {
    h.setFailSendMulticast(true);
    await expect(
      broadcastToDevices(
        { title: "Ambiguous", body: "Body", purpose: "offers", idempotencyKey: "ambig-1" },
        CALLER
      )
    ).rejects.toThrow("FCM transient error");

    h.setFailSendMulticast(false);
    await expect(
      broadcastToDevices(
        { title: "Ambiguous", body: "Body", purpose: "offers", idempotencyKey: "ambig-1" },
        CALLER
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(h.sends).toHaveLength(0);
  });
});
