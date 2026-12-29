import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * P-74 write-once server-owned date of birth (`POST /auth/dateOfBirth`).
 *
 * Drives the real Express app from `src/index.ts` (real `requireAuth`, real
 * `routeRateLimiter`, real `validateBody`, real `respondRouteError` and the real
 * `setDateOfBirthForUser` transaction logic). Only Firebase Admin Auth/Firestore
 * boundaries are doubled so tests run in plain Node without an emulator.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, Record<string, any>>();
  let failBeforeCommit: Error | null = null;

  const verifyIdToken = vi.fn(async (token: string) => {
    if (token.startsWith("tok:")) {
      return {
        uid: token.slice(4),
        auth_time: Math.floor(Date.now() / 1000) - 10,
      };
    }
    throw new Error("invalid token");
  });

  const makeDocRef = (path: string) => ({
    id: path.split("/").pop() || "doc",
    path,
    async get() {
      const data = docs.get(path);
      return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
    },
  });

  const db = {
    collection: (name: string) => ({
      doc: (id: string) => makeDocRef(`${name}/${id}`),
    }),
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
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
      };
      const result = await fn(tx);
      if (failBeforeCommit) throw failBeforeCommit;
      for (const apply of pendingWrites) apply();
      return result;
    },
  };

  return {
    docs,
    db,
    verifyIdToken,
    setFailBeforeCommit(err: Error | null) {
      failBeforeCommit = err;
    },
    reset() {
      docs.clear();
      failBeforeCommit = null;
      verifyIdToken.mockClear();
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: {
    verifyIdToken: h.verifyIdToken,
    getUser: vi.fn(async () => ({})),
  },
  messaging: {},
}));

import { app } from "../src/index";
import { AgeGateError, assertCustomerAgeAllowed, calendarDateInIst } from "../src/modules/auth/ageGate";
import { validateSettableDateOfBirth } from "../src/modules/auth/setDateOfBirth";

function dobYearsAgo(years: number): string {
  const today = calendarDateInIst(Date.now());
  const year = today.year - years;
  const day = Math.min(today.day, 28);
  return `${String(year).padStart(4, "0")}-${String(today.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

describe("validateSettableDateOfBirth (calendar + 13..120 age bounds, IST)", () => {
  it("accepts ages 13, 18, 120 and rejects 12 and 121", () => {
    expect(validateSettableDateOfBirth(dobYearsAgo(13))).toBe(dobYearsAgo(13));
    expect(validateSettableDateOfBirth(dobYearsAgo(18))).toBe(dobYearsAgo(18));
    expect(validateSettableDateOfBirth(dobYearsAgo(120))).toBe(dobYearsAgo(120));

    for (const bad of [dobYearsAgo(12), dobYearsAgo(121)]) {
      try {
        validateSettableDateOfBirth(bad);
        expect.unreachable("expected INVALID_DATE_OF_BIRTH");
      } catch (err: any) {
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe("INVALID_DATE_OF_BIRTH");
        expect(err.message).not.toContain(bad);
      }
    }
  });

  it("rejects malformed, non-calendar and future dates", () => {
    const nextYear = calendarDateInIst(Date.now()).year + 1;
    for (const bad of [
      "1990/05/01",
      "1990-5-1",
      "1990-02-30",
      "2023-02-29",
      `${nextYear}-01-01`,
      "1990-05-01T00:00:00Z",
      "",
      12345,
      null,
      undefined,
    ]) {
      expect(() => validateSettableDateOfBirth(bad)).toThrowError(
        expect.objectContaining({ statusCode: 400, code: "INVALID_DATE_OF_BIRTH" })
      );
    }
  });
});

describe("POST /auth/dateOfBirth (real Express stack, write-once)", () => {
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
  });

  async function post(body: unknown, uid?: string) {
    const res = await fetch(`${baseUrl}/auth/dateOfBirth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(uid ? { Authorization: `Bearer tok:${uid}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  it("requires authentication (401 without a valid Bearer token)", async () => {
    const anon = await post({ dateOfBirth: dobYearsAgo(30) });
    expect(anon.status).toBe(401);

    const res = await fetch(`${baseUrl}/auth/dateOfBirth`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer bad-token" },
      body: JSON.stringify({ dateOfBirth: dobYearsAgo(30) }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects invalid calendar dates, future dates and ages outside 13..120 with zero writes", async () => {
    const uid = "dob_invalid_user";
    const cases = [
      { dateOfBirth: "1990-02-30" },
      { dateOfBirth: "not-a-date" },
      { dateOfBirth: dobYearsAgo(12) },
      { dateOfBirth: dobYearsAgo(121) },
    ];
    for (const body of cases) {
      const res = await post(body, uid);
      expect(res.status).toBe(400);
      expect(res.json.code).toBe("INVALID_DATE_OF_BIRTH");
    }

    const shapeBad = await post({}, uid);
    expect(shapeBad.status).toBe(400);
    expect(h.docs.size).toBe(0);
  });

  it("sets dateOfBirth and dateOfBirthSetAt atomically on BOTH users and customers docs", async () => {
    const uid = "dob_happy_user";
    const dob = dobYearsAgo(29);
    h.docs.set(`users/${uid}`, { id: uid, fullName: "Asha" });
    h.docs.set(`customers/${uid}`, { customerId: uid, loyaltyPoints: 50 });

    const res = await post({ dateOfBirth: dob }, uid);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ success: true, dateOfBirth: dob });

    const u = h.docs.get(`users/${uid}`)!;
    const c = h.docs.get(`customers/${uid}`)!;
    expect(u.dateOfBirth).toBe(dob);
    expect(c.dateOfBirth).toBe(dob);
    expect(u.dateOfBirthSetAt).toBeDefined();
    expect(c.dateOfBirthSetAt).toBeDefined();
    // Merge preserved unrelated fields
    expect(u.fullName).toBe("Asha");
    expect(c.loyaltyPoints).toBe(50);
  });

  it("creates/merges missing profile docs so DOB is stored on both collections", async () => {
    const uid = "dob_partial_docs";
    const dob = dobYearsAgo(25);
    // Neither doc exists beforehand.
    const res = await post({ dateOfBirth: dob }, uid);
    expect(res.status).toBe(200);
    expect(h.docs.get(`users/${uid}`)?.dateOfBirth).toBe(dob);
    expect(h.docs.get(`customers/${uid}`)?.dateOfBirth).toBe(dob);

    // Only users doc existed beforehand.
    const uid2 = "dob_partial_docs_2";
    h.docs.set(`users/${uid2}`, { fullName: "Existing User" });
    const res2 = await post({ dateOfBirth: dob }, uid2);
    expect(res2.status).toBe(200);
    expect(h.docs.get(`customers/${uid2}`)?.dateOfBirth).toBe(dob);
  });

  it("refuses a second write with 409 DOB_ALREADY_SET and never changes the stored DOB", async () => {
    const uid = "dob_once_user";
    const dob = dobYearsAgo(24);
    h.docs.set(`users/${uid}`, { fullName: "Once" });
    const first = await post({ dateOfBirth: dob }, uid);
    expect(first.status).toBe(200);

    const same = await post({ dateOfBirth: dob }, uid);
    expect(same.status).toBe(409);
    expect(same.json.code).toBe("DOB_ALREADY_SET");

    const clearAttempt = await post({ dateOfBirth: dobYearsAgo(40) }, uid);
    expect(clearAttempt.status).toBe(409);
    expect(h.docs.get(`users/${uid}`)?.dateOfBirth).toBe(dob);
    expect(h.docs.get(`customers/${uid}`)?.dateOfBirth).toBe(dob);
  });

  it("rejects with 409 when a valid DOB pre-exists on ONLY one of the two docs", async () => {
    const uidUserOnly = "dob_pre_user";
    h.docs.set(`users/${uidUserOnly}`, { dateOfBirth: "1991-03-04" });
    h.docs.set(`customers/${uidUserOnly}`, { customerId: uidUserOnly });
    const r1 = await post({ dateOfBirth: dobYearsAgo(20) }, uidUserOnly);
    expect(r1.status).toBe(409);
    expect(r1.json.code).toBe("DOB_ALREADY_SET");
    expect(h.docs.get(`users/${uidUserOnly}`)?.dateOfBirth).toBe("1991-03-04");
    expect(h.docs.get(`customers/${uidUserOnly}`)?.dateOfBirth).toBeUndefined();

    const uidCustOnly = "dob_pre_cust";
    h.docs.set(`users/${uidCustOnly}`, { id: uidCustOnly });
    h.docs.set(`customers/${uidCustOnly}`, { dateOfBirth: "1988-08-19" });
    const r2 = await post({ dateOfBirth: dobYearsAgo(20) }, uidCustOnly);
    expect(r2.status).toBe(409);
    expect(r2.json.code).toBe("DOB_ALREADY_SET");
    expect(h.docs.get(`customers/${uidCustOnly}`)?.dateOfBirth).toBe("1988-08-19");
    expect(h.docs.get(`users/${uidCustOnly}`)?.dateOfBirth).toBeUndefined();
  });

  it("allows setting once over a legacy invalid (non-verifiable) DOB string", async () => {
    const uid = "dob_legacy_invalid";
    h.docs.set(`users/${uid}`, { dateOfBirth: "garbage" });
    h.docs.set(`customers/${uid}`, { dateOfBirth: "2023-02-30" });
    const dob = dobYearsAgo(31);
    const res = await post({ dateOfBirth: dob }, uid);
    expect(res.status).toBe(200);
    expect(h.docs.get(`users/${uid}`)?.dateOfBirth).toBe(dob);
    expect(h.docs.get(`customers/${uid}`)?.dateOfBirth).toBe(dob);
  });

  it("is atomic on transaction failure: 503 DOB_UNAVAILABLE, zero docs changed, no full DOB in logs", async () => {
    const uid = "dob_tx_fail";
    const dob = "1987-11-23";
    h.docs.set(`users/${uid}`, { dateOfBirth: null });
    h.docs.set(`customers/${uid}`, { fullName: "Untouched" });
    h.setFailBeforeCommit(new Error(`simulated commit abort for ${dob}`));

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const res = await post({ dateOfBirth: dob }, uid);
      expect(res.status).toBe(503);
      expect(res.json.code).toBe("DOB_UNAVAILABLE");
      expect(h.docs.get(`users/${uid}`)).toEqual({ dateOfBirth: null });
      expect(h.docs.get(`customers/${uid}`)).toEqual({ fullName: "Untouched" });
      for (const call of errorSpy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(dob);
      }
    } finally {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("locks an under-18 DOB against clearing so the checkout age gate keeps denying them", async () => {
    const uid = "dob_minor_locked";
    const minorDob = dobYearsAgo(15);
    h.docs.set(`users/${uid}`, { id: uid });
    h.docs.set(`customers/${uid}`, { customerId: uid });

    const setRes = await post({ dateOfBirth: minorDob }, uid);
    expect(setRes.status).toBe(200);

    // Age gate sees the stored DOB and refuses checkout with 403 AGE_GATE_UNDER_18.
    let caught: unknown;
    try {
      await assertCustomerAgeAllowed(uid);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AgeGateError);
    expect((caught as AgeGateError).statusCode).toBe(403);
    expect((caught as AgeGateError).code).toBe("AGE_GATE_UNDER_18");

    // Attempting to change DOB via the endpoint is refused with 409.
    const clear = await post({ dateOfBirth: dobYearsAgo(30) }, uid);
    expect(clear.status).toBe(409);
    expect(clear.json.code).toBe("DOB_ALREADY_SET");
    expect(h.docs.get(`users/${uid}`)?.dateOfBirth).toBe(minorDob);
    expect(h.docs.get(`customers/${uid}`)?.dateOfBirth).toBe(minorDob);
  });

  it("launch policy: absent DOB remains allowed by the age gate (owner decision pending)", async () => {
    const uid = "dob_absent_policy";
    h.docs.set(`users/${uid}`, { id: uid, fullName: "No DOB" });
    await expect(assertCustomerAgeAllowed(uid)).resolves.toBeUndefined();
  });
});
