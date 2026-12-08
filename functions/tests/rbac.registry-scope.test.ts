import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The review sweep's "Stale token branch scope" finding: `requireRole` already
 * made the `admins/{uid}` row the role authority, but the caller it handed to
 * services still carried the token's `role`/`branchIds`/`isBrandAdmin`. A
 * demoted or reassigned operator therefore kept acting on the OLD scope until
 * their token expired.
 *
 * These tests drive the REAL middleware and then the REAL branch guards. Every
 * admission asserts that req.user is a NEW registry-scoped request snapshot,
 * that the decoded token object is untouched, and that cross-branch access is
 * actually denied — not merely that a field happened to change value.
 */

interface AdminDoc {
  exists: boolean;
  role?: string;
  active?: boolean;
  branchIds?: unknown;
  branchId?: string;
}

const h = vi.hoisted(() => {
  const state = {
    adminDoc: null as AdminDoc | null,
    userDoc: { exists: true, active: true } as { exists: boolean; active?: boolean },
    reads: [] as string[],
  };

  const db = {
    collection: (collectionName: string) => ({
      doc: (docId: string) => ({
        get: async () => {
          state.reads.push(`${collectionName}/${docId}`);
          if (collectionName === "users") {
            const profile = state.userDoc;
            return {
              exists: Boolean(profile?.exists),
              data: () => (profile?.exists ? { active: profile.active } : undefined),
            };
          }
          const doc = state.adminDoc;
          return {
            exists: Boolean(doc?.exists),
            data: () =>
              doc?.exists
                ? {
                    role: doc.role,
                    active: doc.active,
                    ...(doc.branchIds !== undefined ? { branchIds: doc.branchIds } : {}),
                    ...(doc.branchId !== undefined ? { branchId: doc.branchId } : {}),
                  }
                : undefined,
          };
        },
      }),
    }),
  };

  const verifyIdToken = vi.fn(async () => ({ uid: "customer_1", role: "customer" }));
  return { state, db, verifyIdToken };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

import {
  assertBranchAccess,
  assertOrderBranchAccess,
  isBrandAdminClaim,
  requireAuth,
  requireRole,
  type StaffCaller,
} from "../src/core/middleware";
import { config } from "../src/config/env";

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

/** Run the real middleware with a token-shaped caller and a registry row. */
async function admit(
  token: Record<string, unknown>,
  registry: AdminDoc | null,
  allowedRoles: string[] = ["brand_owner", "developer", "support", "branch_owner", "branch_staff"]
) {
  h.state.adminDoc = registry;
  const req: any = { user: token };
  const res = makeRes();
  const next = vi.fn();
  await requireRole(allowedRoles)(req, res, next);
  return { req, res, next };
}

function scopeOf(req: any): StaffCaller {
  return req.user as StaffCaller;
}

describe("requireRole attaches the authoritative registry scope to req.user", () => {
  const previousLegacyFlag = config.auth.allowLegacyClaimAdmin;

  beforeEach(() => {
    h.state.adminDoc = null;
    h.state.userDoc = { exists: true, active: true };
    h.state.reads = [];
    h.verifyIdToken.mockClear();
    config.auth.allowLegacyClaimAdmin = false;
  });

  afterAll(() => {
    config.auth.allowLegacyClaimAdmin = previousLegacyFlag;
  });

  it("stale brand_owner token + branch_staff registry B1: B2 denied, B1 allowed", async () => {
    const token = { uid: "u_stale_brand", role: "brand_owner", isBrandAdmin: true, branchIds: ["B2"] };
    const { req, res, next } = await admit(token, {
      exists: true,
      role: "branch_staff",
      branchIds: ["B1"],
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(scopeOf(req)).toMatchObject({
      uid: "u_stale_brand",
      role: "branch_staff",
      branchIds: ["B1"],
      isBrandAdmin: false,
    });
    // The decoded token object is identity input, not something to rewrite.
    expect(token).toMatchObject({ role: "brand_owner", isBrandAdmin: true, branchIds: ["B2"] });
    expect(isBrandAdminClaim(scopeOf(req))).toBe(false);

    expect(() => assertBranchAccess(scopeOf(req), "B2")).toThrow(/outside your assigned branches/);
    expect(() => assertBranchAccess(scopeOf(req), "B1")).not.toThrow();
  });

  it("token branchIds [B2] + registry [B1]: the stale branch B2 is denied", async () => {
    const token = { uid: "u_reassigned", role: "branch_owner", branchIds: ["B2"] };
    const { req, next } = await admit(token, {
      exists: true,
      role: "branch_owner",
      branchIds: ["B1"],
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req).branchIds).toEqual(["B1"]);
    expect(() => assertBranchAccess(scopeOf(req), "B2")).toThrow(/outside your assigned branches/);
    expect(() => assertBranchAccess(scopeOf(req), "B1")).not.toThrow();
  });

  it("legacy singular registry branchId becomes a one-element scope", async () => {
    const token = { uid: "u_legacy_row", role: "branch_owner", branchIds: ["B2"] };
    const { req, next } = await admit(token, {
      exists: true,
      role: "branch_owner",
      branchId: "B1",
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req).branchIds).toEqual(["B1"]);
    expect(() => assertBranchAccess(scopeOf(req), "B1")).not.toThrow();
    expect(() => assertBranchAccess(scopeOf(req), "B2")).toThrow(/outside your assigned branches/);
  });

  it("registry with no branchIds and no branchId fails closed to []", async () => {
    const token = { uid: "u_no_scope", role: "branch_owner", branchIds: ["B1"] };
    const { req, next } = await admit(token, { exists: true, role: "branch_owner" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req).branchIds).toEqual([]);
    expect(() => assertBranchAccess(scopeOf(req), "B1")).toThrow(/outside your assigned branches/);
    expect(() => assertBranchAccess(scopeOf(req), "B2")).toThrow(/outside your assigned branches/);
  });

  it("brand_owner registry role grants brand-admin status and every branch", async () => {
    const token = { uid: "u_brand", role: "branch_staff", branchIds: ["B1"] };
    const { req, next } = await admit(token, { exists: true, role: "brand_owner" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req)).toMatchObject({ role: "brand_owner", isBrandAdmin: true });
    expect(isBrandAdminClaim(scopeOf(req))).toBe(true);
    expect(() => assertBranchAccess(scopeOf(req), "B1")).not.toThrow();
    expect(() => assertBranchAccess(scopeOf(req), "B2")).not.toThrow();
  });

  it("suspended registry row is still 403 and never gets a scoped caller", async () => {
    const token = { uid: "u_suspended", role: "branch_owner", branchIds: ["B1"] };
    const { req, res, next } = await admit(token, {
      exists: true,
      role: "branch_owner",
      active: false,
      branchIds: ["B1"],
    });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    expect(next).not.toHaveBeenCalled();
    // No scope attach on a refusal: req.user is still the raw token.
    expect(req.user).toBe(token);
  });

  it("order-level guard reads the registry scope too", async () => {
    const token = { uid: "u_orders", role: "branch_staff", branchIds: ["B2"] };
    const { req, next } = await admit(token, {
      exists: true,
      role: "branch_staff",
      branchIds: ["B1"],
    });

    expect(next).toHaveBeenCalledTimes(1);
    await expect(assertOrderBranchAccess(scopeOf(req), { branchId: "B2" })).rejects.toThrow(
      /outside your assigned branches/
    );
    await expect(assertOrderBranchAccess(scopeOf(req), { branchId: "B1" })).resolves.toBe("B1");
  });

  it("non-string/empty registry branch ids are discarded, never trusted", async () => {
    const token = { uid: "u_garbage", role: "branch_staff", branchIds: ["B1"] };
    const { req, next } = await admit(token, {
      exists: true,
      role: "branch_staff",
      branchIds: ["B1", 42, null, undefined, ""],
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req).branchIds).toEqual(["B1"]);
  });

  it("a present-but-empty registry array stays empty (no singular fallback)", async () => {
    const token = { uid: "u_empty_array", role: "branch_staff", branchIds: ["B1"] };
    const { req, next } = await admit(token, {
      exists: true,
      role: "branch_staff",
      branchIds: ["", 42],
      branchId: "B1",
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req).branchIds).toEqual([]);
    expect(() => assertBranchAccess(scopeOf(req), "B1")).toThrow(/outside your assigned branches/);
  });

  it("a promoted registry role and new branches take effect on the next request", async () => {
    const token = { uid: "u_promoted", role: "branch_staff", branchIds: ["B1"] };
    const { req, next } = await admit(token, {
      exists: true,
      role: "branch_owner",
      branchIds: ["B2"],
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeOf(req)).toMatchObject({
      role: "branch_owner",
      branchIds: ["B2"],
      isBrandAdmin: false,
    });
    expect(() => assertBranchAccess(scopeOf(req), "B2")).not.toThrow();
    expect(() => assertBranchAccess(scopeOf(req), "B1")).toThrow(/outside your assigned branches/);
  });

  it("bootstrap claim-only admission attaches the UNVERIFIED claim scope and logs it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      config.auth.allowLegacyClaimAdmin = true;
      const token = { uid: "u_seed", role: "brand_owner", isBrandAdmin: true };
      const { req, res, next } = await admit(token, null, ["branch_staff"]);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      // No registry row: the token scope is kept AS-IS, nothing fabricated.
      expect(req.user).toBe(token);
      expect(scopeOf(req)).toMatchObject({ role: "brand_owner", isBrandAdmin: true });
      expect((scopeOf(req) as any).branchIds).toBeUndefined();
      expect(token).toMatchObject({ role: "brand_owner", isBrandAdmin: true });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toMatch(/LEGACY CLAIM ADMIN/);
      expect(message).toMatch(/UNVERIFIED/);
      expect(message).toMatch(/u_seed/);
    } finally {
      warn.mockRestore();
    }
  });

  it("customer auth middleware is unchanged: it keeps the token object and reads no registry", async () => {
    const decoded = { uid: "customer_unchanged", role: "customer", branchIds: ["B1"] };
    h.verifyIdToken.mockResolvedValueOnce(decoded);
    const req: any = { headers: { authorization: "Bearer customer-token" } };
    const res = makeRes();
    const next = vi.fn();

    await requireAuth(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toBe(decoded);
    expect(h.state.reads).toEqual([]);
    expect(h.verifyIdToken).toHaveBeenCalledWith("customer-token", true);
  });
});
