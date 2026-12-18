import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Auth-side bearer scheme casing (companion to W6-R5-F4).
 *
 * RFC 7235 §2.1 makes the auth-scheme case-insensitive. `optionalAuthWithRevocationCheck`
 * always accepted `/^bearer\s+(\S+)\s*$/i`, while `requireAuth`/`optionalAuth`
 * used an exact-case `startsWith("Bearer ")` — so the SAME header authenticated
 * on checkout/quote routes and was 401'd on every `requireAuth` route.
 *
 * These tests drive the REAL middlewares (only Firestore and token verification
 * are doubles) and pin that the fix changes ONLY the spelling that is accepted:
 * missing, empty, foreign-scheme and unverifiable credentials keep their exact
 * pre-existing refusals, and `next` is never reached by a refusal.
 */

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    const known: Record<string, Record<string, unknown>> = {
      "valid-token": { uid: "uid_valid", role: "customer" },
      "staff-token": { uid: "uid_staff", role: "brand_owner" },
    };
    const decoded = known[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
  });

  const db = {
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: false, data: () => undefined }),
      }),
    }),
  };

  return { verifyIdToken, db };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

import {
  optionalAuth,
  optionalAuthWithRevocationCheck,
  parseBearerToken,
  requireAuth,
} from "../src/core/middleware";

function makeRes() {
  const res: any = { statusCode: undefined as number | undefined, body: undefined as any };
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
}

/** `authorization: undefined` omits the header entirely. */
function makeReq(authorization?: string) {
  return {
    headers: authorization === undefined ? {} : { authorization },
  } as any;
}

async function invokeRequireAuth(authorization?: string) {
  const req = makeReq(authorization);
  const res = makeRes();
  const next = vi.fn();
  await requireAuth(req, res, next);
  return { req, res, next };
}

async function invokeOptionalAuth(authorization?: string) {
  const req = makeReq(authorization);
  const res = makeRes();
  const next = vi.fn();
  await optionalAuth(req, res, next);
  return { req, res, next };
}

/** The money-route variant. `authorization` may be an array (duplicate header). */
async function invokeOptionalAuthRevocation(authorization?: unknown) {
  const req: any = {
    headers: authorization === undefined ? {} : { authorization },
  };
  const res = makeRes();
  const next = vi.fn();
  await optionalAuthWithRevocationCheck(req, res, next);
  return { req, res, next };
}

beforeEach(() => {
  h.verifyIdToken.mockClear();
});

describe("requireAuth accepts any casing of the bearer scheme", () => {
  for (const header of [
    "Bearer valid-token",
    "bearer valid-token",
    "BEARER valid-token",
    "bEaReR   valid-token",
    "bearer\tvalid-token",
    "bearer valid-token  ",
  ]) {
    it(`admits ${JSON.stringify(header)} exactly like the canonical spelling`, async () => {
      const { req, res, next } = await invokeRequireAuth(header);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.user).toMatchObject({ uid: "uid_valid" });
      // Revocation checking is unchanged: checkRevoked = true.
      expect(h.verifyIdToken).toHaveBeenCalledWith("valid-token", true);
    });
  }

  it("does not confuse the scheme case with the token itself (tokens stay case-sensitive)", async () => {
    await invokeRequireAuth("bearer STAFF-TOKEN");
    // The verifier saw the token byte-for-byte; it simply does not exist.
    expect(h.verifyIdToken).toHaveBeenCalledWith("STAFF-TOKEN", true);
  });
});

describe("requireAuth refusals are unchanged", () => {
  it("401 'Missing or invalid' with no Authorization header, and no verification", async () => {
    const { req, res, next } = await invokeRequireAuth();
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Missing or invalid Bearer token/);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
    expect(h.verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([
    "Token valid-token",
    "Basic valid-token",
    "BearerToken valid-token",
    "valid-token",
    // A bare scheme with no separator was refused as "missing or invalid"
    // before (it does not match `startsWith("Bearer ")`), and still is.
    "Bearer",
    "bearer",
  ])("401 'Missing or invalid' for the non-bearer header %j", async (header) => {
    const { req, res, next } = await invokeRequireAuth(header);
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Missing or invalid Bearer token/);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
    expect(h.verifyIdToken).not.toHaveBeenCalled();
  });

  // The "empty token" shape the old exact-case `split("Bearer ")` produced.
  // On the wire a trailing space is stripped by the HTTP parser, so a client
  // sending `Authorization: Bearer ` is answered by the branch above — exactly
  // as before.
  it.each(["Bearer ", "bearer ", "BEARER   "])(
    "401 'Empty token provided' for the bare scheme %j",
    async (header) => {
      const { res, next } = await invokeRequireAuth(header);
      expect(res.statusCode).toBe(401);
      expect(res.body.error).toMatch(/Empty token provided/);
      expect(next).not.toHaveBeenCalled();
      expect(h.verifyIdToken).not.toHaveBeenCalled();
    }
  );

  it("401 'Token verification failed or revoked' for a lowercase bearer with a bad token", async () => {
    const { req, res, next } = await invokeRequireAuth("bearer not-a-real-token");
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Token verification failed or revoked/);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });
});

describe("optionalAuth recognises the same spellings", () => {
  it("populates req.user for a lowercase bearer and continues", async () => {
    const { req, res, next } = await invokeOptionalAuth("bearer valid-token");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toMatchObject({ uid: "uid_valid" });
    // Optional lanes never revoke-check (unchanged).
    expect(h.verifyIdToken).toHaveBeenCalledWith("valid-token", false);
  });

  it("stays a guest for a foreign scheme without calling the verifier", async () => {
    const { req, res, next } = await invokeOptionalAuth("Token valid-token");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
    expect(h.verifyIdToken).not.toHaveBeenCalled();
  });

  it("stays a guest for an unverifiable lowercase bearer", async () => {
    const { req, res, next } = await invokeOptionalAuth("bearer not-a-real-token");
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBeUndefined();
  });

  it("stays a guest with no header", async () => {
    const { req, next } = await invokeOptionalAuth();
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBeUndefined();
  });
});

describe("optionalAuthWithRevocationCheck shares the parser (W7-R5-F2)", () => {
  it("admits a lowercase/uppercase bearer with revocation checking", async () => {
    for (const header of ["bearer valid-token", "BEARER valid-token", "Bearer valid-token"]) {
      const { req, res, next } = await invokeOptionalAuthRevocation(header);
      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.user).toMatchObject({ uid: "uid_valid" });
      expect(h.verifyIdToken).toHaveBeenCalledWith("valid-token", true);
    }
  });

  it("keeps the guest lane for a truly absent header", async () => {
    const { res, next } = await invokeOptionalAuthRevocation();
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(h.verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([
    ["Bearer"],
    ["Bearer "],
    ["bearer"],
    ["Basic valid-token"],
    ["Token valid-token"],
    ["Bearer abc def"],
    [""],
  ])("refuses the malformed header %j with 401, never a 500", async (header) => {
    const { req, res, next } = await invokeOptionalAuthRevocation(header);
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Token verification failed or revoked/);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
    expect(h.verifyIdToken).not.toHaveBeenCalled();
  });

  it("refuses a duplicated/array Authorization header with 401 instead of throwing", async () => {
    // The old inline `authHeader.trim()` threw a TypeError here (a 500 on a
    // money route) and two credentials in one header are never "close enough".
    for (const value of [
      ["bearer valid-token", "Bearer valid-token"],
      ["bearer valid-token"],
      ["Bearer valid-token, Bearer valid-token"],
    ]) {
      const { req, res, next } = await invokeOptionalAuthRevocation(value);
      expect(res.statusCode).toBe(401);
      expect(next).not.toHaveBeenCalled();
      expect(req.user).toBeUndefined();
      expect(h.verifyIdToken).not.toHaveBeenCalled();
    }
  });

  it("refuses a lowercase bearer whose token does not verify (401, unchanged)", async () => {
    const { req, res, next } = await invokeOptionalAuthRevocation("bearer not-a-real-token");
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Token verification failed or revoked/);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });
});

describe("parseBearerToken — the shared parser", () => {
  it("is case-insensitive and tolerant of surrounding whitespace", () => {
    expect(parseBearerToken("Bearer abc")).toBe("abc");
    expect(parseBearerToken("bearer abc")).toBe("abc");
    expect(parseBearerToken("BEARER\tabc")).toBe("abc");
  });

  it("returns null for a missing, empty, foreign or multi-field header", () => {
    expect(parseBearerToken(undefined)).toBeNull();
    expect(parseBearerToken("")).toBeNull();
    expect(parseBearerToken("Bearer")).toBeNull();
    expect(parseBearerToken("Bearer   ")).toBeNull();
    expect(parseBearerToken("Token abc")).toBeNull();
    // Two fields are not "close enough": the header must name ONE token.
    expect(parseBearerToken("Bearer abc def")).toBeNull();
  });

  it("reads the first value of a duplicated header array", () => {
    expect(parseBearerToken(["bearer abc", "Bearer def"])).toBe("abc");
    expect(parseBearerToken([])).toBeNull();
  });
});
