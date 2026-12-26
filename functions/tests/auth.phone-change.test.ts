import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Wave B3 (P-69) — Customer phone-change flow (`POST /auth/phoneChange/{request,confirm}`).
 *
 * Drives the real Express app from `src/index.ts` (real `requireAuth`, real
 * `routeRateLimiter`, real `validateBody`, real `respondRouteError`, real
 * `phoneChange.ts` transaction logic). Only Firebase Admin Auth/Firestore
 * boundaries are doubled so assertions verify actual route and service behavior.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, Record<string, any>>();
  const authUsers = new Map<string, { phoneNumber?: string | null; disabled?: boolean }>();
  let autoIdSeq = 0;
  let throwOnGetUser: Error | null = null;
  let throwOnTransaction: Error | null = null;

  const verifyIdToken = vi.fn(async (token: string) => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (token === "fresh-old-phone") {
      return {
        uid: "cust_1",
        phone_number: "+919800000001",
        email: "asha@example.com",
        email_verified: true,
        auth_time: nowSec - 10,
      };
    }
    if (token === "fresh-new-phone") {
      return {
        uid: "cust_1",
        phone_number: "+919800000002",
        email: "asha@example.com",
        email_verified: true,
        auth_time: nowSec - 10,
      };
    }
    if (token === "fresh-unverified-email") {
      return {
        uid: "cust_1",
        phone_number: "+919800000002",
        email: "spoof@example.com",
        email_verified: false,
        auth_time: nowSec - 10,
      };
    }
    if (token === "fresh-no-phone") {
      return {
        uid: "cust_1",
        auth_time: nowSec - 10,
      };
    }
    if (token === "stale-new-phone") {
      return {
        uid: "cust_1",
        phone_number: "+919800000002",
        auth_time: nowSec - 6 * 60,
      };
    }
    if (token === "future-auth-time") {
      return {
        uid: "cust_1",
        phone_number: "+919800000002",
        auth_time: nowSec + 120,
      };
    }
    if (token === "rate-limit-user") {
      return {
        uid: "cust_rl",
        phone_number: "+919800000001",
        auth_time: nowSec - 5,
      };
    }
    throw new Error("invalid token");
  });

  const getUser = vi.fn(async (uid: string) => {
    if (throwOnGetUser) throw throwOnGetUser;
    const user = authUsers.get(uid);
    if (!user) {
      throw Object.assign(new Error("no user record"), { code: "auth/user-not-found" });
    }
    return user;
  });

  const makeDocRef = (path: string) => ({
    id: path.split("/").pop() || "doc",
    path,
    async get() {
      const data = docs.get(path);
      return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
    },
    async set(data: Record<string, any>, options?: { merge?: boolean }) {
      const prev = docs.get(path);
      docs.set(path, options?.merge && prev ? { ...prev, ...data } : { ...data });
    },
    async update(data: Record<string, any>) {
      const prev = docs.get(path);
      if (!prev) throw new Error(`Missing doc for update: ${path}`);
      docs.set(path, { ...prev, ...data });
    },
  });

  const makeCollection = (name: string) => {
    const query: any = {
      doc: (id?: string) => makeDocRef(`${name}/${id ?? `auto_${++autoIdSeq}`}`),
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      async get() {
        return { empty: true, size: 0, docs: [] };
      },
    };
    return query;
  };

  const db = {
    collection: (name: string) => makeCollection(name),
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      if (throwOnTransaction) throw throwOnTransaction;
      const pendingWrites: Array<() => void> = [];
      let wrote = false;
      const tx = {
        async get(ref: { path: string }) {
          if (wrote) {
            throw new Error("Firestore transaction invariant violated: read after write");
          }
          const data = docs.get(ref.path);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        set(ref: { path: string }, data: Record<string, any>, options?: { merge?: boolean }) {
          wrote = true;
          pendingWrites.push(() => {
            const prev = docs.get(ref.path);
            docs.set(ref.path, options?.merge && prev ? { ...prev, ...data } : { ...data });
          });
        },
        update(ref: { path: string }, data: Record<string, any>) {
          wrote = true;
          pendingWrites.push(() => {
            const prev = docs.get(ref.path);
            if (!prev) throw new Error(`Missing doc for tx.update: ${ref.path}`);
            docs.set(ref.path, { ...prev, ...data });
          });
        },
      };
      const result = await fn(tx);
      for (const apply of pendingWrites) apply();
      return result;
    },
  };

  return {
    docs,
    authUsers,
    verifyIdToken,
    getUser,
    db,
    reset() {
      docs.clear();
      authUsers.clear();
      autoIdSeq = 0;
      throwOnGetUser = null;
      throwOnTransaction = null;
      verifyIdToken.mockClear();
      getUser.mockClear();
    },
    setGetUserError(err: Error | null) {
      throwOnGetUser = err;
    },
    setTxError(err: Error | null) {
      throwOnTransaction = err;
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: {
    verifyIdToken: h.verifyIdToken,
    getUser: h.getUser,
  },
  messaging: {},
}));

import { app } from "../src/index";
import {
  PHONE_CHANGE_ACTION,
  PHONE_CHANGE_REQUESTS_COLLECTION,
  maskPhoneForAudit,
  normalizeCustomerPhoneE164,
} from "../src/modules/auth/phoneChange";
import { isSensitiveAuditAction } from "../src/modules/audit/auditLog";

function auditRows(): Array<Record<string, any>> {
  return [...h.docs.entries()]
    .filter(([key]) => key.startsWith("admin_audit_logs/"))
    .map(([, val]) => val);
}

function requestRows(): Array<Record<string, any>> {
  return [...h.docs.entries()]
    .filter(([key]) => key.startsWith(`${PHONE_CHANGE_REQUESTS_COLLECTION}/`))
    .map(([, val]) => val);
}

describe("customer phone-change helpers", () => {
  it("normalizes Indian mobile numbers strictly and rejects non-+91 or garbage", () => {
    expect(normalizeCustomerPhoneE164("9800000002")).toBe("+919800000002");
    expect(normalizeCustomerPhoneE164("09800000002")).toBe("+919800000002");
    expect(normalizeCustomerPhoneE164("919800000002")).toBe("+919800000002");
    expect(normalizeCustomerPhoneE164("+91 98000-00002")).toBe("+919800000002");
    expect(normalizeCustomerPhoneE164("+16505553434")).toBeNull();
    expect(normalizeCustomerPhoneE164("+449800000002")).toBeNull();
    expect(normalizeCustomerPhoneE164("+19800000002")).toBeNull();
    expect(normalizeCustomerPhoneE164("98000abc0002")).toBeNull();
    expect(normalizeCustomerPhoneE164("12345")).toBeNull();
    expect(normalizeCustomerPhoneE164(null)).toBeNull();
  });

  it("masks phone numbers to last 4 digits and classifies audit action as sensitive", () => {
    expect(maskPhoneForAudit("+919800000002")).toBe("******0002");
    expect(maskPhoneForAudit("12")).toBeNull();
    expect(maskPhoneForAudit(null)).toBeNull();
    expect(isSensitiveAuditAction({ action: PHONE_CHANGE_ACTION })).toBe(true);
  });
});

describe("POST /auth/phoneChange/{request,confirm} (real Express stack)", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  beforeEach(() => {
    h.reset();
    h.docs.set("users/cust_1", { id: "cust_1", phone: "+919800000001", fullName: "Asha" });
    h.docs.set("customers/cust_1", { customerId: "cust_1", phone: "+919800000001" });
    h.authUsers.set("cust_1", { phoneNumber: "+919800000002", disabled: false });
  });

  async function post(path: string, body: unknown, token?: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, headers: res.headers };
  }

  it("rejects unauthenticated requests on both routes", async () => {
    const reqRes = await post("/auth/phoneChange/request", { newPhone: "+919800000002" });
    const confRes = await post("/auth/phoneChange/confirm", { newPhone: "+919800000002" });
    expect(reqRes.status).toBe(401);
    expect(confRes.status).toBe(401);
  });

  it("request: enforces recent auth, valid phone, unchanged check, and fails closed 503 with zero DB writes", async () => {
    const stale = await post(
      "/auth/phoneChange/request",
      { newPhone: "+919800000002" },
      "stale-new-phone",
    );
    expect(stale.status).toBe(401);
    expect(stale.json.code).toBe("REAUTH_REQUIRED");

    const invalid = await post(
      "/auth/phoneChange/request",
      { newPhone: "+16505553434" },
      "fresh-old-phone",
    );
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe("INVALID_PHONE");

    const extraField = await post(
      "/auth/phoneChange/request",
      { newPhone: "+919800000002", mockOtp: "123456" },
      "fresh-old-phone",
    );
    expect(extraField.status).toBe(400);

    const unchanged = await post(
      "/auth/phoneChange/request",
      { newPhone: "9800000001" },
      "fresh-old-phone",
    );
    expect(unchanged.status).toBe(409);
    expect(unchanged.json.code).toBe("PHONE_UNCHANGED");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const closed = await post(
      "/auth/phoneChange/request",
      { newPhone: "+919800000002" },
      "fresh-old-phone",
    );
    expect(closed.status).toBe(503);
    expect(closed.json.code).toBe("PHONE_CHANGE_PROVIDER_UNCONFIGURED");
    expect(closed.json.challengeId).toBeUndefined();
    expect(JSON.stringify(closed.json)).not.toContain("9800000002");
    expect(auditRows()).toHaveLength(0);
    expect(requestRows()).toHaveLength(0);
    const warnings = warnSpy.mock.calls.map((args) => args.join(" "));
    expect(warnings.some((line) => line.includes("[AppCheck]"))).toBe(true);
    expect(warnings.some((line) => line.includes("9800000002"))).toBe(false);
    warnSpy.mockRestore();
  });

  it("confirm: enforces strict schema, recent auth, non-future auth_time, and verified phone claim", async () => {
    const stale = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "stale-new-phone",
    );
    expect(stale.status).toBe(401);
    expect(stale.json.code).toBe("REAUTH_REQUIRED");

    const future = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "future-auth-time",
    );
    expect(future.status).toBe(401);
    expect(future.json.code).toBe("REAUTH_REQUIRED");

    const noPhone = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-no-phone",
    );
    expect(noPhone.status).toBe(403);
    expect(noPhone.json.code).toBe("PHONE_NOT_VERIFIED");

    const mismatch = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-old-phone",
    );
    expect(mismatch.status).toBe(403);
    expect(mismatch.json.code).toBe("PHONE_NOT_VERIFIED");

    const badKey = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002", idempotencyKey: "short" },
      "fresh-new-phone",
    );
    expect(badKey.status).toBe(400);

    // Authoritative Auth record disagrees with the token claim.
    h.authUsers.set("cust_1", { phoneNumber: "+919800000001", disabled: false });
    const authMismatch = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(authMismatch.status).toBe(403);
    expect(authMismatch.json.code).toBe("PHONE_NOT_VERIFIED");
    expect(h.docs.get("users/cust_1")?.phone).toBe("+919800000001");
    expect(auditRows()).toHaveLength(0);
  });

  it("confirm: refuses disabled, missing, and deleted accounts", async () => {
    h.authUsers.set("cust_1", { phoneNumber: "+919800000002", disabled: true });
    const disabled = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(disabled.status).toBe(403);
    expect(disabled.json.code).toBe("ACCOUNT_DISABLED");

    h.authUsers.delete("cust_1");
    const missing = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(missing.status).toBe(403);
    expect(missing.json.code).toBe("ACCOUNT_NOT_FOUND");

    h.authUsers.set("cust_1", { phoneNumber: "+919800000002", disabled: false });
    h.docs.set("users/cust_1", { id: "cust_1", phone: "+919800000001", isDeleted: true });
    const deleted = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(deleted.status).toBe(403);
    expect(deleted.json.code).toBe("ACCOUNT_DELETED");
    expect(auditRows()).toHaveLength(0);
  });

  it("confirm: updates users + customers, audits masked phones in same tx, and is idempotent", async () => {
    const first = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "9800000002", idempotencyKey: "pc-key-0001" },
      "fresh-new-phone",
    );
    expect(first.status).toBe(200);
    expect(first.json.success).toBe(true);
    expect(first.json.phone).toBe("+919800000002");
    expect(first.json.changed).toBe(true);
    expect(first.json.idempotentReplay).toBe(false);
    expect(first.json.requestId).toMatch(/^pc_[0-9a-f]{24}$/);
    expect(typeof first.json.auditLogId).toBe("string");
    expect(first.headers.get("cache-control")).toBe("no-store, private");

    expect(h.docs.get("users/cust_1")?.phone).toBe("+919800000002");
    expect(h.docs.get("users/cust_1")?.fullName).toBe("Asha");
    expect(h.docs.get("customers/cust_1")?.phone).toBe("+919800000002");

    const audits = auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe(PHONE_CHANGE_ACTION);
    expect(audits[0].actorUid).toBe("cust_1");
    expect(audits[0].actorEmail).toBe("asha@example.com");
    expect(audits[0].targetType).toBe("user");
    expect(audits[0].targetId).toBe("cust_1");
    expect(audits[0].metadata).toMatchObject({
      previousPhoneMasked: "******0001",
      newPhoneMasked: "******0002",
      verificationMethod: "firebase_phone_auth_token",
      requestId: first.json.requestId,
    });
    expect(audits[0].expiresAt).toBeInstanceOf(Date);
    expect(JSON.stringify(audits[0])).not.toContain("9800000001");
    expect(JSON.stringify(audits[0])).not.toContain("9800000002");

    const reqDocs = requestRows();
    expect(reqDocs).toHaveLength(1);
    expect(JSON.stringify(reqDocs[0])).not.toContain("9800000002");
    expect(reqDocs[0].newPhoneHash).toMatch(/^[0-9a-f]{64}$/);
    expect(reqDocs[0].expiresAt).toBeInstanceOf(Date);

    // Exact replay with same idempotencyKey returns replay and writes no second audit row.
    const replay = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002", idempotencyKey: "pc-key-0001" },
      "fresh-new-phone",
    );
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual({
      success: true,
      phone: "+919800000002",
      changed: false,
      idempotentReplay: true,
      requestId: first.json.requestId,
      auditLogId: first.json.auditLogId,
    });
    expect(auditRows()).toHaveLength(1);

    // Same idempotencyKey with a different phone fails closed with 409.
    const conflict = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000003", idempotencyKey: "pc-key-0001" },
      "fresh-new-phone",
    );
    // Phone verification runs before ledger check, so mismatched verified claim is 403.
    expect(conflict.status).toBe(403);
    expect(conflict.json.code).toBe("PHONE_NOT_VERIFIED");

    // When verified for another phone, reusing the spent idempotencyKey yields 409.
    h.authUsers.set("cust_1", { phoneNumber: "+919800000001", disabled: false });
    const spentKey = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000001", idempotencyKey: "pc-key-0001" },
      "fresh-old-phone",
    );
    expect(spentKey.status).toBe(409);
    expect(spentKey.json.code).toBe("IDEMPOTENCY_CONFLICT");

    // Repeating without idempotencyKey when already synced emits no duplicate audit row.
    h.authUsers.set("cust_1", { phoneNumber: "+919800000002", disabled: false });
    const noop = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(noop.status).toBe(200);
    expect(noop.json.changed).toBe(false);
    expect(noop.json.idempotentReplay).toBe(false);
    expect(auditRows()).toHaveLength(1);
  });

  it("confirm: canonicalizes formatting and drops unverified actorEmail without spurious audit", async () => {
    h.docs.set("users/cust_1", { id: "cust_1", phone: "9800000002" });
    h.docs.delete("customers/cust_1");

    const canon = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-unverified-email",
    );
    expect(canon.status).toBe(200);
    expect(canon.json.changed).toBe(false);
    expect(h.docs.get("users/cust_1")?.phone).toBe("+919800000002");
    expect(h.docs.has("customers/cust_1")).toBe(false);
    expect(auditRows()).toHaveLength(0);

    // Changing from old phone with unverified email records actorEmail: null.
    h.docs.set("users/cust_1", { id: "cust_1", phone: "+919800000001" });
    const changed = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-unverified-email",
    );
    expect(changed.status).toBe(200);
    expect(changed.json.changed).toBe(true);
    expect(auditRows()[0].actorEmail).toBeNull();
  });

  it("confirm: returns opaque 500 without leaking internal Auth or Firestore errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.setGetUserError(new Error("INTERNAL_AUTH_SECRET_LEAK_123"));
    const authErr = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(authErr.status).toBe(500);
    expect(authErr.json.code).toBe("PHONE_CHANGE_CONFIRM_FAILED");
    expect(JSON.stringify(authErr.json)).not.toContain("INTERNAL_AUTH_SECRET_LEAK_123");

    h.setGetUserError(null);
    h.setTxError(new Error("7 PERMISSION_DENIED: internal tx detail"));
    const txErr = await post(
      "/auth/phoneChange/confirm",
      { newPhone: "+919800000002" },
      "fresh-new-phone",
    );
    expect(txErr.status).toBe(500);
    expect(txErr.json.code).toBe("PHONE_CHANGE_CONFIRM_FAILED");
    expect(JSON.stringify(txErr.json)).not.toContain("PERMISSION_DENIED");
    errSpy.mockRestore();
  });

  it("enforces dedicated per-uid rate limit on /auth/phoneChange/request", async () => {
    let lastStatus = 0;
    let lastCode = "";
    for (let i = 0; i < 21; i += 1) {
      const res = await post(
        "/auth/phoneChange/request",
        { newPhone: "+919800000002" },
        "rate-limit-user",
      );
      lastStatus = res.status;
      lastCode = String(res.json.code ?? "");
    }
    expect(lastStatus).toBe(429);
    expect(lastCode).toBe("RATE_LIMITED");
  });
});
