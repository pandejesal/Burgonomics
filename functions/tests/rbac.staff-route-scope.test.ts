import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The four shared-lane routes (/tickets/create, /tickets/message,
 * /notifications/subscribe, /notifications/unsubscribe) cannot use
 * `requireRole`: customers own those paths. Before this gate they used bare
 * `requireAuth`, so the token's role/branchIds/isBrandAdmin decided what a
 * STAFF caller could do — a demotion or reassignment stayed live until expiry.
 *
 * These tests drive the REAL middleware (only Firestore and token verification
 * are faked). Every admission checks that a NEW request-scoped caller was
 * attached from the registry and the decoded token was left untouched; every
 * refusal checks `next` was never reached.
 */

interface RegistryRow {
  exists: boolean;
  role?: string;
  active?: boolean;
  branchIds?: unknown;
  branchId?: string;
  assignedStoreId?: string;
}

const h = vi.hoisted(() => {
  const state: {
    adminDoc: RegistryRow | null;
    userDoc: { exists: boolean; active?: boolean };
    tokens: Record<string, Record<string, unknown>>;
    throwOnAdminRead: boolean;
    throwOnUserRead: boolean;
    reads: string[];
  } = {
    adminDoc: null,
    userDoc: { exists: true, active: true },
    tokens: {},
    throwOnAdminRead: false,
    throwOnUserRead: false,
    reads: [],
  };

  const db = {
    collection(name: string) {
      return {
        doc(id: string) {
          return {
            get: async () => {
              state.reads.push(`${name}/${id}`);
              if (name === "users") {
                if (state.throwOnUserRead) throw new Error("firestore unavailable");
                const profile = state.userDoc;
                return {
                  exists: Boolean(profile.exists),
                  data: () => (profile.exists ? { active: profile.active } : undefined),
                };
              }
              if (state.throwOnAdminRead) throw new Error("firestore unavailable");
              const row = state.adminDoc;
              return {
                exists: Boolean(row?.exists),
                data: () =>
                  row?.exists
                    ? {
                        role: row.role,
                        active: row.active,
                        ...(row.branchIds !== undefined ? { branchIds: row.branchIds } : {}),
                        ...(row.branchId !== undefined ? { branchId: row.branchId } : {}),
                        ...(row.assignedStoreId !== undefined
                          ? { assignedStoreId: row.assignedStoreId }
                          : {}),
                      }
                    : undefined,
              };
            },
          };
        },
      };
    },
  };

  const verifyIdToken = vi.fn(async (token: string) => {
    const decoded = state.tokens[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
  });

  return { state, db, verifyIdToken };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

import { requireAuthWithStaffRegistryScope } from "../src/core/middleware";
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

async function invoke(token?: string, body?: unknown) {
  const req: any = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body,
  };
  const res = makeRes();
  const next = vi.fn();
  await requireAuthWithStaffRegistryScope(req, res, next);
  return { req, res, next };
}

function expectDenied(res: any, next: any, status: number) {
  expect(res.status).toHaveBeenCalledWith(status);
  expect(res.body.error).toEqual(expect.any(String));
  expect(next).not.toHaveBeenCalled();
}

describe("requireAuthWithStaffRegistryScope — shared customer/staff routes", () => {
  const previousLegacyFlag = config.auth.allowLegacyClaimAdmin;

  beforeEach(() => {
    h.state.adminDoc = null;
    h.state.userDoc = { exists: true, active: true };
    h.state.throwOnAdminRead = false;
    h.state.throwOnUserRead = false;
    h.state.reads = [];
    h.verifyIdToken.mockClear();
    config.auth.allowLegacyClaimAdmin = false;
    h.state.tokens = {
      customer: { uid: "cust_1", role: "customer" },
      staff: { uid: "staff_1", role: "branch_staff", branchIds: ["B2"] },
      brand: { uid: "brand_1", role: "brand_owner", isBrandAdmin: true, branchIds: ["B2"] },
      noRole: { uid: "no_role_1" },
      support: { uid: "support_1", role: "support" },
    };
  });

  afterAll(() => {
    config.auth.allowLegacyClaimAdmin = previousLegacyFlag;
  });

  // --- authentication is unchanged -------------------------------------------------
  it("missing bearer -> the existing 401, with no datastore reads", async () => {
    const { req, res, next } = await invoke();
    expectDenied(res, next, 401);
    expect(res.body.error).toMatch(/Missing or invalid Bearer token/);
    expect(h.state.reads).toEqual([]);
    expect(req.user).toBeUndefined();
  });

  it("invalid/revoked token -> the existing 401, with no datastore reads", async () => {
    const { res, next } = await invoke("not-a-real-token");
    expectDenied(res, next, 401);
    expect(res.body.error).toMatch(/Token verification failed or revoked/);
    expect(h.state.reads).toEqual([]);
  });

  // --- customer lane ---------------------------------------------------------------
  it("plain customer passes through unchanged and reads only the admins row", async () => {
    const token = h.state.tokens.customer;
    const { req, res, next } = await invoke("customer", { branchId: "B_other" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toBe(token); // same object, not a rewritten caller
    expect(h.state.reads).toEqual(["admins/cust_1"]);
    expect(h.verifyIdToken).toHaveBeenCalledWith("customer", true);
  });

  it("customer with legacy branchIds claims is still a customer (claims grant no staff scope)", async () => {
    const token = { uid: "cust_2", role: "customer", branchIds: ["B2"] };
    h.state.tokens.customerWithClaim = token;

    const { req, next } = await invoke("customerWithClaim", { branchId: "B2" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBe(token);
  });

  it("token without a role and without a registry row is treated as a customer", async () => {
    const token = h.state.tokens.noRole;
    const { req, next } = await invoke("noRole");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBe(token);
    expect(h.state.reads).toEqual(["admins/no_role_1"]);
  });

  // --- staff lane: registry scope --------------------------------------------------
  it("attaches the registry role/branchIds/isBrandAdmin on a fresh request caller", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff", branchIds: ["B1"] };
    const token = h.state.tokens.staff;

    const { req, next } = await invoke("staff");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).not.toBe(token);
    expect(req.user).toMatchObject({ uid: "staff_1", role: "branch_staff", branchIds: ["B1"], isBrandAdmin: false });
    // Identity input is never rewritten: a downstream holder sees the old token.
    expect(token).toMatchObject({ role: "branch_staff", branchIds: ["B2"] });
    expect(h.state.reads).toEqual(["admins/staff_1", "users/staff_1"]);
  });

  it("a registry row alone promotes a caller with NO staff claim", async () => {
    h.state.adminDoc = { exists: true, role: "branch_owner", branchId: "B1" };
    const { req, next } = await invoke("noRole");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toMatchObject({ role: "branch_owner", branchIds: ["B1"], isBrandAdmin: false });
  });

  it("stale brand token + registry branch_staff -> only the registry branch remains", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff", branchIds: ["B1"] };
    const { req, next } = await invoke("brand");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toMatchObject({ role: "branch_staff", branchIds: ["B1"], isBrandAdmin: false });
  });

  it("a demoted registry role strips the stale staff claim instead of trusting it", async () => {
    h.state.adminDoc = { exists: true, role: "customer", branchIds: [] };
    const { req, next } = await invoke("staff");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toMatchObject({ role: "customer", branchIds: [], isBrandAdmin: false });
  });

  it("global ticket staff (support) keeps brand-wide reach with an empty branch list", async () => {
    h.state.adminDoc = { exists: true, role: "support", branchIds: [] };
    const { req, next } = await invoke("support", { branchId: "B2" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toMatchObject({ role: "support", branchIds: [] });
  });

  it("is scope-only: it attaches the branch list but leaves body.branchId to the ticket service", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff", branchIds: ["B1"] };
    const { req, res, next } = await invoke("staff", { branchId: "B2" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toMatchObject({ branchIds: ["B1"] });
    // createTicket's own guard is what refuses B2; see tickets.branch-scope.test.ts.
  });

  // --- suspension / failure --------------------------------------------------------
  it("inactive registry row -> 403 ACCOUNT_SUSPENDED, no caller attached", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff", active: false, branchIds: ["B1"] };
    const token = h.state.tokens.staff;
    const { req, res, next } = await invoke("staff", { branchId: "B1" });

    expectDenied(res, next, 403);
    expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    expect(req.user).toBe(token);
    expect(h.state.reads).toEqual(["admins/staff_1"]);
  });

  it("users.active=false -> 403 ACCOUNT_SUSPENDED even with a valid token", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff", branchIds: ["B1"] };
    h.state.userDoc = { exists: true, active: false };
    const { res, next } = await invoke("staff", { branchId: "B1" });

    expectDenied(res, next, 403);
    expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
  });

  it("registry read failure fails closed for a staff claim", async () => {
    h.state.throwOnAdminRead = true;
    const { res, next } = await invoke("staff");
    expectDenied(res, next, 403);
    expect(h.state.reads).toEqual(["admins/staff_1"]);
  });

  it("registry read failure does NOT lock a plain customer out of its ticket lane", async () => {
    h.state.throwOnAdminRead = true;
    for (const tokenName of ["customer", "noRole"]) {
      h.state.reads = [];
      const token = h.state.tokens[tokenName];
      const { req, res, next } = await invoke(tokenName);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.user).toBe(token); // no rewrite, no staff scope invented
      expect(h.state.reads).toEqual([`admins/${token.uid}`]); // no users read either
    }
  });

  it("explicit registry active=false denies a non-staff row too", async () => {
    h.state.adminDoc = { exists: true, role: "customer", active: false };
    const { req, res, next } = await invoke("customer");

    expectDenied(res, next, 403);
    expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    expect(req.user).toBe(h.state.tokens.customer);
  });

  it("legacy assignedStoreId supplies the registry branch scope", async () => {
    h.state.adminDoc = {
      exists: true,
      role: "branch_staff",
      assignedStoreId: "B1",
    };
    const { req, next } = await invoke("staff");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toMatchObject({ role: "branch_staff", branchIds: ["B1"] });
  });

  it("branchId wins over assignedStoreId — the two are never unioned", async () => {
    h.state.adminDoc = {
      exists: true,
      role: "branch_staff",
      branchId: "A",
      assignedStoreId: "B",
    };
    const { req, next } = await invoke("staff");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user?.branchIds).toEqual(["A"]);
    expect(req.user?.branchIds).not.toContain("B");
  });

  it("a present branchIds array wins over assignedStoreId", async () => {
    h.state.adminDoc = {
      exists: true,
      role: "branch_staff",
      branchIds: ["A"],
      assignedStoreId: "B",
    };
    const { req, next } = await invoke("staff");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user?.branchIds).toEqual(["A"]);
  });

  it("assignedStoreId alone is used exactly once", async () => {
    h.state.adminDoc = {
      exists: true,
      role: "branch_staff",
      assignedStoreId: "B",
    };
    const { req, next } = await invoke("staff");

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user?.branchIds).toEqual(["B"]);
  });

  // --- unverified claims are NEVER a staff bootstrap on shared routes --------------
  it("staff claim with no registry row -> customer lane and an UNVERIFIED_CLAIM log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const token = h.state.tokens.brand;
      const { req, res, next } = await invoke("brand");

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.user).not.toBe(token);
      expect(req.user).toMatchObject({ role: "customer", branchIds: [], isBrandAdmin: false });
      expect(token).toMatchObject({ role: "brand_owner", isBrandAdmin: true });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toMatch(/UNVERIFIED_CLAIM/);
      expect(message).toMatch(/brand_1/);
      expect(h.state.reads).toEqual(["admins/brand_1", "users/brand_1"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("ALLOW_LEGACY_CLAIM_ADMIN does not restore staff privilege on these routes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      config.auth.allowLegacyClaimAdmin = true;
      const { req, res, next } = await invoke("staff");

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.user).toMatchObject({ role: "customer", branchIds: [], isBrandAdmin: false });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/UNVERIFIED_CLAIM/);
    } finally {
      warn.mockRestore();
    }
  });

  it("an unverified claim with a suspended profile is still 403", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      h.state.userDoc = { exists: true, active: false };
      const { res, next } = await invoke("brand");
      expectDenied(res, next, 403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    } finally {
      warn.mockRestore();
    }
  });

  it("a plain customer stays a customer even with the legacy flag enabled", async () => {
    config.auth.allowLegacyClaimAdmin = true;
    const { req, res, next } = await invoke("customer");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toBe(h.state.tokens.customer);
  });
});
