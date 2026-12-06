import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Behavioural coverage for the REAL requireRole() middleware
 * (src/core/middleware.ts) — the role guard that fronts the role-gated routes.
 *
 * Existing coverage is a source-text pin (security.route-rbac.test.ts) plus a
 * mocked middleware in petpooja.resolve-kot-route.test.ts, so a wrong-role
 * caller reaching the handler was never observed. These tests drive the actual
 * exported factory with a real request/response/next triple: every denial
 * asserts the handler (`next`) was never reached, so a schema/body rejection
 * elsewhere cannot masquerade as a pass.
 *
 * Only the datastore boundary is stubbed. `admins/{uid}` is the ROLE AUTHORITY
 * (review-5 finding 1): the token claim may only CONFIRM the registry role, so a
 * stale elevated claim opposite a demoted registry row is denied. `users/{uid}
 * .active` is the server-owned suspension state (F06). The activation read is
 * lazy — it runs only on a path that would otherwise have been admitted — and
 * every test pins the exact read sequence it caused.
 *
 * The bootstrap fallback (`ALLOW_LEGACY_CLAIM_ADMIN`) is exercised explicitly:
 * default OFF, claim-only admission when ON, and a log line every time it is
 * used.
 */

const h = vi.hoisted(() => {
  const state = {
    // admins/{uid}.get(); null = the document does not exist.
    adminDoc: null as { exists: boolean; role?: string; active?: boolean } | null,
    // users/{uid}.get() (F06 activation profile); null = missing.
    userDoc: null as { exists: boolean; active?: boolean } | null,
    throwOnRead: false,
    throwOnUserRead: false,
    reads: [] as string[],
  };

  const db = {
    collection: (collectionName: string) => ({
      doc: (docId: string) => ({
        get: async () => {
          state.reads.push(`${collectionName}/${docId}`);
          if (collectionName === "users") {
            if (state.throwOnUserRead) throw new Error("firestore unavailable");
            const profile = state.userDoc;
            return {
              exists: Boolean(profile?.exists),
              id: docId,
              data: () => (profile?.exists ? { active: profile.active } : undefined),
            };
          }
          if (state.throwOnRead) throw new Error("firestore unavailable");
          const doc = state.adminDoc;
          return {
            exists: Boolean(doc?.exists),
            id: docId,
            data: () =>
              doc?.exists
                ? {
                    role: doc.role,
                    ...(doc.active !== undefined ? { active: doc.active } : {}),
                  }
                : undefined,
          };
        },
      }),
    }),
  };

  return { state, db };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: vi.fn() },
  messaging: {},
}));

import { requireRole } from "../src/core/middleware";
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

/** Run the real middleware. `undefined` user means req.user was never set. */
async function invoke(user: Record<string, unknown> | undefined, allowedRoles: string[]) {
  const req: any = user === undefined ? {} : { user };
  const res = makeRes();
  const next = vi.fn();
  await requireRole(allowedRoles)(req, res, next);
  return { res, next };
}

function expectDenied(res: any, next: any, status: number) {
  expect(res.status).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(status);
  expect(res.json).toHaveBeenCalledTimes(1);
  expect(res.body?.error).toEqual(expect.any(String));
  expect(next).not.toHaveBeenCalled();
}

function expectAdmitted(res: any, next: any) {
  expect(next).toHaveBeenCalledTimes(1);
  expect(res.status).not.toHaveBeenCalled();
  expect(res.json).not.toHaveBeenCalled();
}

describe("requireRole — real middleware, role-mutation guard", () => {
  const previousLegacyFlag = config.auth.allowLegacyClaimAdmin;

  beforeEach(() => {
    h.state.adminDoc = null;
    // F06 default: the staff profile exists and is ACTIVE, so the pre-existing
    // positive controls keep their meaning. Tests that care about the gate set
    // it explicitly.
    h.state.userDoc = { exists: true, active: true };
    h.state.throwOnRead = false;
    h.state.throwOnUserRead = false;
    h.state.reads = [];
    config.auth.allowLegacyClaimAdmin = false;
  });

  afterAll(() => {
    config.auth.allowLegacyClaimAdmin = previousLegacyFlag;
  });

  it("401s without calling next when req.user is absent", async () => {
    const { res, next } = await invoke(undefined, ["branch_staff"]);

    expectDenied(res, next, 401);
    expect(res.body.error).toMatch(/Authentication required/);
    // No authenticated uid exists, so the registry must not be read.
    expect(h.state.reads).toEqual([]);
  });

  it("403s a customer claim when no admins doc grants access", async () => {
    const { res, next } = await invoke(
      { uid: "cust_1", role: "customer" },
      ["branch_staff"]
    );

    expectDenied(res, next, 403);
    expect(res.body.error).toMatch(/Insufficient privileges/);
    // The registry read is FIRST; a missing row with the default flag denies and
    // never reaches the activation read.
    expect(h.state.reads).toEqual(["admins/cust_1"]);
  });

  it("403s a support claim when no admins doc exists (claim alone never admits)", async () => {
    const { res, next } = await invoke(
      { uid: "support_1", role: "support" },
      ["branch_staff"]
    );

    expectDenied(res, next, 403);
    expect(h.state.reads).toEqual(["admins/support_1"]);
  });

  it("403s a token with no role claim when no admins doc exists", async () => {
    const { res, next } = await invoke({ uid: "norole_1" }, ["branch_staff"]);

    expectDenied(res, next, 403);
    expect(h.state.reads).toEqual(["admins/norole_1"]);
  });

  it("admits branch_staff when the registry role matches the claim", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff" };
    const { res, next } = await invoke(
      { uid: "staff_1", role: "branch_staff" },
      ["branch_staff"]
    );

    expectAdmitted(res, next);
    expect(h.state.reads).toEqual(["admins/staff_1", "users/staff_1"]);
  });

  it("admits branch_owner when it is an allowed role (positive control)", async () => {
    // branch_owner is a scoped role, not a bypass: the middleware's bypass is
    // brand_owner/developer only. Admission here is genuine list membership.
    h.state.adminDoc = { exists: true, role: "branch_owner" };
    const { res, next } = await invoke(
      { uid: "owner_1", role: "branch_owner" },
      ["branch_owner", "developer"]
    );

    expectAdmitted(res, next);
    expect(h.state.reads).toEqual(["admins/owner_1", "users/owner_1"]);
  });

  it("403s a matching branch_owner registry row when the allowed list omits it", async () => {
    h.state.adminDoc = { exists: true, role: "branch_owner" };
    const { res, next } = await invoke(
      { uid: "owner_3", role: "branch_owner" },
      ["branch_staff"]
    );

    expectDenied(res, next, 403);
    expect(res.body.error).toMatch(/Insufficient privileges/);
    // Denied by the registry role test: no activation read is needed.
    expect(h.state.reads).toEqual(["admins/owner_3"]);
  });

  it("admits a brand_owner claim even when the allowed list excludes it (registry bypass)", async () => {
    h.state.adminDoc = { exists: true, role: "brand_owner" };
    const { res, next } = await invoke(
      { uid: "owner_2", role: "brand_owner" },
      ["branch_staff"]
    );

    expectAdmitted(res, next);
    expect(h.state.reads).toEqual(["admins/owner_2", "users/owner_2"]);
  });

  it("admits a developer claim even when allowedRoles excludes it (registry bypass)", async () => {
    h.state.adminDoc = { exists: true, role: "developer" };
    const { res, next } = await invoke(
      { uid: "dev_1", role: "developer" },
      ["branch_staff"]
    );

    expectAdmitted(res, next);
  });

  it("admits an isBrandAdmin claim against a brand registry row", async () => {
    // isBrandAdmin with no role claim: the registry supplies the role, the
    // claim confirms the privilege class.
    h.state.adminDoc = { exists: true, role: "brand_owner" };
    const { res, next } = await invoke(
      { uid: "brand_flag_1", isBrandAdmin: true },
      ["branch_staff"]
    );

    expectAdmitted(res, next);
  });

  it("admits a registry role when the token carries no role claim", async () => {
    h.state.adminDoc = { exists: true, role: "branch_staff" };
    const { res, next } = await invoke({ uid: "norole_2" }, ["branch_staff"]);

    expectAdmitted(res, next);
    expect(h.state.reads).toEqual(["admins/norole_2", "users/norole_2"]);
  });

  // -------------------------------------------------------------------------
  // Review-5 finding 1 — the registry is the authority, the claim grants nothing.
  // -------------------------------------------------------------------------
  describe("registry is the role authority", () => {
    it("403s a STALE brand claim on a brand-only route after demotion to branch_staff", async () => {
      // The pre-fix bug: isBrandAdmin/brand_owner in the still-valid token
      // admitted the brand bypass until expiry, even after the registry
      // demotion. Brand-only routes now see the registry role only.
      h.state.adminDoc = { exists: true, role: "branch_staff" };
      const { res, next } = await invoke(
        { uid: "demoted_1", role: "brand_owner", isBrandAdmin: true },
        ["brand_owner", "developer"]
      );

      expectDenied(res, next, 403);
      expect(h.state.reads).toEqual(["admins/demoted_1"]);
    });

    it("admits a stale brand claim only at the demoted REGISTRY role it is allowed for", async () => {
      // A demotion to branch_staff leaves genuine branch-staff access — but the
      // stale brand claim contributes nothing (no brand bypass on a route that
      // excludes it).
      h.state.adminDoc = { exists: true, role: "branch_staff" };
      const { res, next } = await invoke(
        { uid: "demoted_1b", role: "brand_owner", isBrandAdmin: true },
        ["branch_staff"]
      );

      expectAdmitted(res, next);
      expect(h.state.reads).toEqual(["admins/demoted_1b", "users/demoted_1b"]);
    });

    it("403s a stale branch_staff claim after the registry demoted it to customer", async () => {
      h.state.adminDoc = { exists: true, role: "customer" };
      const { res, next } = await invoke(
        { uid: "demoted_2", role: "branch_staff" },
        ["branch_staff"]
      );

      expectDenied(res, next, 403);
      expect(h.state.reads).toEqual(["admins/demoted_2"]);
    });

    it("403s a stale elevated claim when the registry row was deleted", async () => {
      h.state.adminDoc = null;
      const { res, next } = await invoke(
        { uid: "demoted_3", role: "brand_owner", isBrandAdmin: true },
        ["branch_staff"]
      );

      expectDenied(res, next, 403);
      expect(h.state.reads).toEqual(["admins/demoted_3"]);
    });

    it("403s when the registry row carries no role (fail closed)", async () => {
      h.state.adminDoc = { exists: true };
      const { res, next } = await invoke(
        { uid: "legacy_1", role: "branch_staff" },
        ["branch_staff"]
      );

      expectDenied(res, next, 403);
      expect(h.state.reads).toEqual(["admins/legacy_1"]);
    });
  });

  // -------------------------------------------------------------------------
  // Bootstrap fallback — off unless explicitly enabled, and loud when used.
  // -------------------------------------------------------------------------
  describe("ALLOW_LEGACY_CLAIM_ADMIN migration fallback", () => {
    it("denies a claim-only caller by DEFAULT (registry missing)", async () => {
      h.state.adminDoc = null;
      const { res, next } = await invoke(
        { uid: "seed_1", role: "brand_owner", isBrandAdmin: true },
        ["branch_staff"]
      );

      expectDenied(res, next, 403);
      expect(h.state.reads).toEqual(["admins/seed_1"]);
    });

    it("admits a claim-only caller when enabled, and logs the exception", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        config.auth.allowLegacyClaimAdmin = true;
        h.state.adminDoc = null;
        const { res, next } = await invoke(
          { uid: "seed_2", role: "brand_owner", isBrandAdmin: true },
          ["branch_staff"]
        );

        expectAdmitted(res, next);
        expect(h.state.reads).toEqual(["admins/seed_2", "users/seed_2"]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toMatch(/LEGACY CLAIM ADMIN/);
        expect(String(warn.mock.calls[0][0])).toMatch(/seed_2/);
      } finally {
        warn.mockRestore();
      }
    });

    it("still denies a claim that does not satisfy the allowed roles when enabled", async () => {
      config.auth.allowLegacyClaimAdmin = true;
      h.state.adminDoc = null;
      const { res, next } = await invoke(
        { uid: "seed_3", role: "customer" },
        ["branch_staff"]
      );

      expectDenied(res, next, 403);
      // Denied before the activation read: the fallback only covers role checks.
      expect(h.state.reads).toEqual(["admins/seed_3"]);
    });

    it("the fallback still requires an active profile", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        config.auth.allowLegacyClaimAdmin = true;
        h.state.adminDoc = null;
        h.state.userDoc = { exists: true, active: false };
        const { res, next } = await invoke(
          { uid: "seed_4", role: "brand_owner" },
          ["branch_staff"]
        );

        expectDenied(res, next, 403);
        expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("403s and fails closed when the registry read throws", async () => {
    h.state.throwOnRead = true;
    const { res, next } = await invoke(
      { uid: "stale_3", role: "customer" },
      ["branch_staff"]
    );

    expectDenied(res, next, 403);
    expect(res.body.error).toMatch(/Insufficient privileges/);
    expect(h.state.reads).toEqual(["admins/stale_3"]);
  });

  // -------------------------------------------------------------------------
  // F06 — suspension is an authorization input, not a roster label.
  // -------------------------------------------------------------------------
  describe("F06 — account activation gate", () => {
    it("403s a SUSPENDED registry row even though the role matches", async () => {
      h.state.adminDoc = { exists: true, role: "branch_staff", active: false };
      const { res, next } = await invoke({ uid: "staff_1", role: "branch_staff" }, ["branch_staff"]);

      expectDenied(res, next, 403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
      // Denied on the registry row before the users read.
      expect(h.state.reads).toEqual(["admins/staff_1"]);
    });

    it("403s a SUSPENDED staff claim even though the role is allowed", async () => {
      h.state.adminDoc = { exists: true, role: "branch_staff" };
      h.state.userDoc = { exists: true, active: false };
      const { res, next } = await invoke({ uid: "staff_1", role: "branch_staff" }, ["branch_staff"]);

      expectDenied(res, next, 403);
      expect(res.body.error).toMatch(/suspended/i);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
      expect(h.state.reads).toEqual(["admins/staff_1", "users/staff_1"]);
    });

    it("403s a staff claim whose profile document is MISSING (fail closed)", async () => {
      h.state.adminDoc = { exists: true, role: "branch_staff" };
      h.state.userDoc = null;
      const { res, next } = await invoke({ uid: "staff_1", role: "branch_staff" }, ["branch_staff"]);

      expectDenied(res, next, 403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    });

    it("403s a staff claim whose profile carries no active flag (legacy provisioning)", async () => {
      h.state.adminDoc = { exists: true, role: "branch_staff" };
      h.state.userDoc = { exists: true };
      const { res, next } = await invoke({ uid: "staff_1", role: "branch_staff" }, ["branch_staff"]);

      expectDenied(res, next, 403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    });

    it("403s a staff claim when the profile read throws (fail closed)", async () => {
      h.state.adminDoc = { exists: true, role: "branch_staff" };
      h.state.throwOnUserRead = true;
      const { res, next } = await invoke({ uid: "staff_1", role: "branch_staff" }, ["branch_staff"]);

      expectDenied(res, next, 403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
    });

    it("brand bypass also requires an active profile", async () => {
      h.state.adminDoc = { exists: true, role: "brand_owner" };
      h.state.userDoc = { exists: true, active: false };
      const { res, next } = await invoke(
        { uid: "brand_1", role: "brand_owner", isBrandAdmin: true },
        ["branch_staff"]
      );

      expectDenied(res, next, 403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
      expect(h.state.reads).toEqual(["admins/brand_1", "users/brand_1"]);
    });

    it("a denied role test performs NO activation read (no extra cost on refusals)", async () => {
      h.state.adminDoc = { exists: true, role: "customer" };
      const { res, next } = await invoke({ uid: "cust_1", role: "customer" }, ["branch_staff"]);

      expectDenied(res, next, 403);
      expect(h.state.reads).toEqual(["admins/cust_1"]);
    });
  });
});
