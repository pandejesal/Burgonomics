import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * POST /orders/whatsappOptIn — server-stamped WhatsApp order consent.
 *
 * Pins the bug fix end to end: a customer tapping the WhatsApp toggle used to
 * write `whatsappOptIn: true` from the browser WITHOUT `whatsappOptInAt`, so
 * `hasWhatsappConsent` / `checkWhatsappConsent` refused the consent. These
 * cases drive the real Express route + service transaction and then run the
 * REAL sender-gate functions from `whatsappConsent.ts` against the resulting
 * stored document state (resolving serverTimestamp / delete sentinels on
 * commit, as Firestore does).
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const SERVER_TS = { __sentinel: "serverTimestamp" };
  const DELETE_FIELD = { __sentinel: "delete" };

  class FakeTimestamp {
    constructor(
      public readonly seconds: number,
      public readonly nanoseconds: number = 0
    ) {}
    toMillis() {
      return this.seconds * 1000 + Math.floor(this.nanoseconds / 1_000_000);
    }
    toDate() {
      return new Date(this.toMillis());
    }
  }

  const docs = new Map<string, any>();
  const writes: Array<{ path: string; data: any }> = [];
  const reads: string[] = [];
  let clockMs = 1_800_000_000_000;

  const isServerTs = (v: any) => v && typeof v === "object" && v.__sentinel === "serverTimestamp";
  const isDelete = (v: any) => v && typeof v === "object" && v.__sentinel === "delete";

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const base = merge && docs.has(path) ? { ...docs.get(path) } : {};
    for (const [key, value] of Object.entries(data)) {
      if (isDelete(value)) {
        delete base[key];
      } else if (isServerTs(value)) {
        base[key] = new FakeTimestamp(Math.floor(clockMs / 1000), (clockMs % 1000) * 1_000_000);
      } else {
        base[key] = value;
      }
    }
    writes.push({ path, data });
    docs.set(path, base);
  };

  const snapshotOf = (path: string) => ({
    exists: docs.has(path),
    data: () => docs.get(path),
  });

  const verifyIdToken = vi.fn(async (token: string) => {
    if (token.startsWith("uid:")) {
      const uid = token.slice(4);
      const anonymous = uid.startsWith("anon_");
      return {
        uid,
        role: "customer",
        firebase: { sign_in_provider: anonymous ? "anonymous" : "password" },
      };
    }
    throw new Error("invalid token");
  });

  const makeDocRef = (path: string): any => ({
    path,
    id: path.split("/").pop(),
    get: async () => {
      reads.push(path);
      return snapshotOf(path);
    },
    set: async (data: any, opts?: { merge?: boolean }) => {
      applyWrite(path, data, opts?.merge);
    },
    collection: (sub: string) => ({
      doc: (id: string) => makeDocRef(`${path}/${sub}/${id}`),
    }),
  });

  const db: any = {
    collection(name: string) {
      return {
        doc: (id: string) => makeDocRef(`${name}/${id}`),
      };
    },
    runTransaction: async (fn: any) => {
      const pending: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          reads.push(ref.path);
          return snapshotOf(ref.path);
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          pending.push({ path: ref.path, data, merge: opts?.merge });
        },
        update: (ref: any, data: any) => {
          pending.push({ path: ref.path, data, merge: true });
        },
      };
      const result = await fn(tx);
      for (const write of pending) applyWrite(write.path, write.data, write.merge);
      return result;
    },
  };

  const messaging = {
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
  };

  const FieldValue = {
    serverTimestamp: () => SERVER_TS,
    delete: () => DELETE_FIELD,
    increment: (n: number) => ({ __increment: n }),
    arrayUnion: (value: unknown) => ({ __union: value }),
    arrayRemove: (value: unknown) => ({ __remove: value }),
  };

  return {
    docs,
    writes,
    reads,
    db,
    messaging,
    FieldValue,
    FakeTimestamp,
    verifyIdToken,
    advanceClock: (ms: number) => {
      clockMs += ms;
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: h.messaging,
}));

vi.mock("firebase-admin", () => {
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = h.FieldValue;
  firestoreFn.Timestamp = h.FakeTimestamp;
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
import {
  setOrderWhatsappOptIn,
  whatsappOptInSchema,
} from "../src/modules/orders/whatsappOptIn";
import {
  checkWhatsappConsent,
  hasWhatsappConsent,
} from "../src/modules/notifications/whatsappConsent";

let server: Server;
let baseUrl: string;
let ownerUid = "u_owner_1";
let uidSeq = 0;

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
  h.reads.length = 0;
  uidSeq += 1;
  ownerUid = `u_owner_${uidSeq}`;
  h.docs.set(`orders/ord_mine`, {
    customerId: ownerUid,
    userId: ownerUid,
    status: { code: "CONFIRMED" },
  });
});

function post(body: unknown, uid: string | null = ownerUid) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (uid) headers.Authorization = `Bearer uid:${uid}`;
  return fetch(`${baseUrl}/orders/whatsappOptIn`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("POST /orders/whatsappOptIn — server-stamped consent", () => {
  it("owner opt-in writes whatsappOptIn:true + a server stamp that passes BOTH real consent gates", async () => {
    const res = await post({ orderId: "ord_mine", optIn: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, orderId: "ord_mine", whatsappOptIn: true });

    const stored = h.docs.get("orders/ord_mine");
    expect(stored.customerId).toBe(ownerUid); // merge preserved other fields
    expect(stored.whatsappOptIn).toBe(true);
    expect(stored.whatsappOptInAt).toBeInstanceOf(h.FakeTimestamp);

    expect(hasWhatsappConsent(stored)).toBe(true);
    const gate = await checkWhatsappConsent(stored, { db: h.db });
    expect(gate).toMatchObject({
      allowed: true,
      reason: "allowed",
      ownerUid,
      consentState: "granted",
    });
  });

  it("also clears a prior account-level consent_state withdrawal so checkWhatsappConsent allows", async () => {
    // Customer withdrew whatsapp_updates in settings earlier: even a stamped
    // order opt-in is vetoed by consent_state until that withdrawal is cleared.
    h.docs.set(`users/${ownerUid}/consent_state/whatsapp_updates`, {
      purpose: "whatsapp_updates",
      granted: false,
      noticeVersion: "2026-12-14",
      method: "settings",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    h.docs.set("orders/ord_mine", {
      customerId: ownerUid,
      whatsappOptIn: true,
      whatsappOptInAt: "2026-12-01T00:00:00.000Z",
    });
    expect((await checkWhatsappConsent(h.docs.get("orders/ord_mine"), { db: h.db })).allowed).toBe(
      false
    );

    const res = await post({ orderId: "ord_mine", optIn: true });
    expect(res.status).toBe(200);

    const state = h.docs.get(`users/${ownerUid}/consent_state/whatsapp_updates`);
    expect(state).toMatchObject({ purpose: "whatsapp_updates", granted: true });
    expect(typeof state.noticeVersion).toBe("string");
    const events = [...h.docs.entries()].filter(([path]) =>
      path.startsWith(`users/${ownerUid}/consent_events/`)
    );
    expect(events).toHaveLength(1);
    expect(events[0][1]).toMatchObject({ granted: true, actor: "customer" });

    const gate = await checkWhatsappConsent(h.docs.get("orders/ord_mine"), { db: h.db });
    expect(gate.allowed).toBe(true);
    expect(gate.consentState).toBe("granted");
  });

  it("opt-out clears the stamp so hasWhatsappConsent and checkWhatsappConsent refuse", async () => {
    expect((await post({ orderId: "ord_mine", optIn: true })).status).toBe(200);
    expect(hasWhatsappConsent(h.docs.get("orders/ord_mine"))).toBe(true);

    const res = await post({ orderId: "ord_mine", optIn: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      orderId: "ord_mine",
      whatsappOptIn: false,
    });

    const stored = h.docs.get("orders/ord_mine");
    expect(stored.whatsappOptIn).toBe(false);
    expect(stored).not.toHaveProperty("whatsappOptInAt");
    expect(hasWhatsappConsent(stored)).toBe(false);
    const gate = await checkWhatsappConsent(stored, { db: h.db });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("order_opt_in_missing");
  });

  it("re-enabling after opt-out records a FRESH server stamp (not a client timestamp or old stamp)", async () => {
    h.docs.set("orders/ord_mine", {
      customerId: ownerUid,
      whatsappOptIn: true,
      // Legacy unstamped doc is NOT consent even before toggle:
      whatsappOptInAt: undefined,
    });
    delete h.docs.get("orders/ord_mine").whatsappOptInAt;
    expect(hasWhatsappConsent(h.docs.get("orders/ord_mine"))).toBe(false);

    expect((await post({ orderId: "ord_mine", optIn: true })).status).toBe(200);
    const firstMs = h.docs.get("orders/ord_mine").whatsappOptInAt.toMillis();

    expect((await post({ orderId: "ord_mine", optIn: false })).status).toBe(200);
    expect(h.docs.get("orders/ord_mine").whatsappOptInAt).toBeUndefined();

    h.advanceClock(5 * 60_000);
    expect((await post({ orderId: "ord_mine", optIn: true })).status).toBe(200);
    const secondStamp = h.docs.get("orders/ord_mine").whatsappOptInAt;
    expect(secondStamp.toMillis()).toBeGreaterThan(firstMs);
    expect(hasWhatsappConsent(h.docs.get("orders/ord_mine"))).toBe(true);
  });

  it("never trusts a client-supplied whatsappOptInAt stamp (strict body)", async () => {
    const res = await post({
      orderId: "ord_mine",
      optIn: true,
      whatsappOptInAt: "2020-01-01T00:00:00.000Z",
    });
    expect(res.status).toBe(400);
    expect(h.docs.get("orders/ord_mine")).not.toHaveProperty("whatsappOptIn");
  });

  it("is idempotent: setting the same value repeatedly succeeds", async () => {
    expect((await post({ orderId: "ord_mine", optIn: true })).status).toBe(200);
    const second = await post({ orderId: "ord_mine", optIn: true });
    expect(second.status).toBe(200);
    expect(hasWhatsappConsent(h.docs.get("orders/ord_mine"))).toBe(true);

    expect((await post({ orderId: "ord_mine", optIn: false })).status).toBe(200);
    expect((await post({ orderId: "ord_mine", optIn: false })).status).toBe(200);
    expect(h.docs.get("orders/ord_mine").whatsappOptIn).toBe(false);
  });

  it("accepts a legacy order owned only by userId", async () => {
    h.docs.set("orders/ord_legacy", { userId: ownerUid });
    const res = await post({ orderId: "ord_legacy", optIn: true });
    expect(res.status).toBe(200);
    expect(hasWhatsappConsent(h.docs.get("orders/ord_legacy"))).toBe(true);
  });
});

describe("POST /orders/whatsappOptIn — auth, ownership, guests, input validation", () => {
  it("refuses a non-owner with 403 and writes nothing", async () => {
    const res = await post({ orderId: "ord_mine", optIn: true }, "u_other");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORDER_NOT_OWNED");
    expect(h.docs.get("orders/ord_mine")).not.toHaveProperty("whatsappOptIn");
  });

  it("refuses the disagreeing userId alias on an order with a canonical customerId", async () => {
    h.docs.set("orders/ord_alias", { customerId: ownerUid, userId: "u_alias" });
    const byAlias = await post({ orderId: "ord_alias", optIn: true }, "u_alias");
    expect(byAlias.status).toBe(403);
    expect(hasWhatsappConsent(h.docs.get("orders/ord_alias"))).toBe(false);
  });

  it("answers a missing order with 404 ORDER_NOT_FOUND and writes nothing", async () => {
    const res = await post({ orderId: "ord_missing", optIn: true });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("ORDER_NOT_FOUND");
    expect(h.writes).toHaveLength(0);
  });

  it("refuses a Firebase anonymous guest with 403 GUEST_NOT_ALLOWED and no writes", async () => {
    const guestUid = "anon_guest_1";
    h.docs.set("orders/ord_guest", { customerId: guestUid });
    const res = await post({ orderId: "ord_guest", optIn: true }, guestUid);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("GUEST_NOT_ALLOWED");
    expect(h.writes).toHaveLength(0);
  });

  it("requires a verified bearer token (401 before body/ownership checks)", async () => {
    const res = await post({ orderId: "ord_mine", optIn: true }, null);
    expect(res.status).toBe(401);
    expect(h.writes).toHaveLength(0);
  });

  it("refuses body spoofing of customerId / uid and other unknown fields via .strict()", async () => {
    for (const extra of [
      { customerId: "u_other" },
      { uid: "u_other" },
      { updatedAt: "2020-01-01T00:00:00.000Z" },
      { extra: true },
    ]) {
      const res = await post({ orderId: "ord_mine", optIn: true, ...extra });
      expect(res.status).toBe(400);
    }
    expect(h.writes).toHaveLength(0);
  });

  it("rejects invalid orderId or optIn shapes with 400 at the Zod boundary", async () => {
    for (const body of [
      { optIn: true },
      { orderId: "", optIn: true },
      { orderId: "x".repeat(129), optIn: true },
      { orderId: "a/b", optIn: true },
      { orderId: "ord_mine" },
      { orderId: "ord_mine", optIn: "true" },
    ]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(h.writes).toHaveLength(0);
  });

  it("pins whatsappOptInSchema.strict() directly", () => {
    expect(whatsappOptInSchema.safeParse({ orderId: "ord_1", optIn: false }).success).toBe(true);
    expect(whatsappOptInSchema.safeParse({ orderId: "ord_1", optIn: 1 }).success).toBe(false);
    expect(
      whatsappOptInSchema.safeParse({ orderId: "ord_1", optIn: true, customerId: "x" }).success
    ).toBe(false);
  });

  it("repeats guest / bad-id / bad-optIn guards for direct service callers (no raw SDK throw)", async () => {
    await expect(
      setOrderWhatsappOptIn({ customerId: "guest", orderId: "ord_mine", optIn: true })
    ).rejects.toMatchObject({ statusCode: 403, code: "GUEST_NOT_ALLOWED" });
    await expect(
      setOrderWhatsappOptIn({
        customerId: "u_anon",
        isAnonymous: true,
        orderId: "ord_mine",
        optIn: true,
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "GUEST_NOT_ALLOWED" });
    await expect(
      setOrderWhatsappOptIn({ customerId: ownerUid, orderId: "a/b", optIn: true })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_ORDER_ID" });
    await expect(
      setOrderWhatsappOptIn({
        customerId: ownerUid,
        orderId: "ord_mine",
        optIn: "yes" as unknown as boolean,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_WHATSAPP_OPT_IN" });
  });

  it("answers opaque 500 without leaking internal error detail on unexpected failures", async () => {
    const spy = vi
      .spyOn(h.db, "runTransaction")
      .mockRejectedValueOnce(new Error("7 PERMISSION_DENIED: internal firestore detail"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await post({ orderId: "ord_mine", optIn: true });
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        error: "Failed to update WhatsApp preference",
        code: "WHATSAPP_OPT_IN_FAILED",
      });
      expect(text).not.toContain("PERMISSION_DENIED");
    } finally {
      spy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("IS enrolled in App Check: under enforcement=true a missing App Check token is 403 before auth", async () => {
    const { config } = await import("../src/config/env");
    const prev = config.appCheck.enforcement;
    config.appCheck.enforcement = true;
    try {
      // No Authorization and no X-Firebase-AppCheck: if enrolled, App Check
      // answers 403 (not requireAuth's 401).
      const res = await fetch(`${baseUrl}/orders/whatsappOptIn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: "ord_mine", optIn: true }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Forbidden: missing App Check token" });
    } finally {
      config.appCheck.enforcement = prev;
    }
  });
});
