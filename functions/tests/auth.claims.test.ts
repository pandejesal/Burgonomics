import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockDb, mockAuth, savedDocs, customClaimsRecord, revokedTokens, control, auditRows } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const customClaimsRecord: Record<string, any> = {};
  const revokedTokens: string[] = [];
  const auditRows: any[] = [];
  /**
   * Failure switches for the scope-preservation reads (Auth / one users doc).
   * The users failure is per-document: the caller re-verification and the
   * authority transaction also read users docs and must keep working.
   */
  const control = {
    failGetUser: false,
    failUserDocGetFor: null as string | null,
    failSetClaims: false,
    failRevoke: false,
  };

  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any, options?: any) => {
          const docPath = `${colName}/${docId}`;
          if (options?.merge && savedDocs[docPath]) {
            savedDocs[docPath] = { ...savedDocs[docPath], ...data };
          } else {
            savedDocs[docPath] = data;
          }
        }),
        get: vi.fn(async () => {
          if (control.failUserDocGetFor && colName === "users" && docId === control.failUserDocGetFor) {
            throw new Error("13 INTERNAL: Firestore users read failed");
          }
          const docPath = `${colName}/${docId}`;
          return {
            exists: !!savedDocs[docPath],
            data: () => savedDocs[docPath] || {},
          };
        }),
        delete: vi.fn(async () => {
          delete savedDocs[`${colName}/${docId}`];
        }),
        create: vi.fn(async (data: any) => {
          const docPath = `${colName}/${docId}`;
          // Mirrors Firestore: create() fails when the document exists.
          if (savedDocs[docPath] !== undefined) {
            const err: any = new Error("6 ALREADY_EXISTS: Document already exists");
            err.code = 6;
            throw err;
          }
          savedDocs[docPath] = data;
        }),
      }),
      add: vi.fn(async (data: any) => {
        if (colName === "admin_audit_logs") auditRows.push(data);
        return { id: `audit_${auditRows.length}` };
      }),
      // The regional scope resolver asks `branches.where("city", "in", …)`.
      // Filtering the in-memory docs keeps those suites honest: a seeded
      // branch in the assigned city is what the claim list must contain.
      where: (field: string, op: string, value: any) => {
        const values = Array.isArray(value) ? value : [value];
        return {
          get: vi.fn(async () => {
            const prefix = `${colName}/`;
            const docs = Object.keys(savedDocs)
              .filter((path) => path.startsWith(prefix))
              .filter((path) => !path.slice(prefix.length).includes("/"))
              .filter((path) => {
                const data = savedDocs[path] || {};
                return op === "in" ? values.includes(data[field]) : data[field] === values[0];
              })
              .map((path) => ({ id: path.slice(prefix.length), data: () => savedDocs[path] }));
            return { docs, empty: docs.length === 0, size: docs.length };
          }),
        };
      },
    }),
  };

  const mockAuth = {
    // Mirrors the minted claims: no record -> no claims object (legacy user),
    // so the loader falls through to the Firestore mirror.
    getUser: vi.fn(async (uid: string) => {
      if (control.failGetUser) throw new Error("auth/internal-error: Auth read failed");
      return { uid, customClaims: customClaimsRecord[uid] };
    }),
    setCustomUserClaims: vi.fn(async (uid: string, claims: any) => {
      if (control.failSetClaims) throw new Error("auth/internal-error: claims write failed");
      customClaimsRecord[uid] = claims;
    }),
    revokeRefreshTokens: vi.fn(async (uid: string) => {
      if (control.failRevoke) throw new Error("auth/internal-error: revocation failed");
      revokedTokens.push(uid);
    }),
  };

  return { mockDb, mockAuth, savedDocs, customClaimsRecord, revokedTokens, control, auditRows };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
  };

  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;

  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => mockAuth),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => mockAuth),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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

import {
  validateAndNormalizeRole,
  assertCallerCanAssignRole,
  assertBrandTierCeiling,
  setUserCustomClaims,
  assignUserRole,
  revokeUserRole,
  APP_USER_ROLES,
  EXISTING_SCOPE_UNAVAILABLE,
} from "../src/modules/auth/claimsManager";
import { requireRole } from "../src/core/middleware";
import {
  assignRoleSchema,
  setClaimsSchema,
} from "../src/core/validation";

describe("Auth Module — Claims Manager & Privilege Escalation Prevention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    for (const key of Object.keys(customClaimsRecord)) delete customClaimsRecord[key];
    revokedTokens.length = 0;
    control.failGetUser = false;
    control.failUserDocGetFor = null;
    control.failSetClaims = false;
    control.failRevoke = false;
    auditRows.length = 0;
  });

  describe("1. Role Validation Schema & Normalization", () => {
    it("accepts and validates all 8 canonical Burgonomics roles", () => {
      for (const role of APP_USER_ROLES) {
        expect(validateAndNormalizeRole(role)).toBe(role);
      }
    });

    it("normalizes enterprise and legacy role aliases seamlessly", () => {
      expect(validateAndNormalizeRole("superadmin")).toBe("brand_owner");
      expect(validateAndNormalizeRole("branch_manager")).toBe("branch_owner");
      expect(validateAndNormalizeRole("kitchen")).toBe("branch_staff");
      expect(validateAndNormalizeRole("cashier")).toBe("branch_staff");
      expect(validateAndNormalizeRole("kitchen_staff")).toBe("branch_staff");
      expect(validateAndNormalizeRole("support_agent")).toBe("support");
    });

    it("strictly rejects unapproved or malicious role strings", () => {
      expect(() => validateAndNormalizeRole("root")).toThrow(/Invalid role/);
      expect(() => validateAndNormalizeRole("hacker")).toThrow(/Invalid role/);
      expect(() => validateAndNormalizeRole("")).toThrow(/Invalid role/);
    });
  });

  describe("2. Caller Privilege Verification (Privilege Escalation Prevention)", () => {
    it("allows authorized Superadmins / Brand Owners and Developers", () => {
      expect(() =>
        assertCallerCanAssignRole({ uid: "brand_1", role: "brand_owner" } as any)
      ).not.toThrow();
      expect(() =>
        assertCallerCanAssignRole({ uid: "brand_1", role: "developer" } as any)
      ).not.toThrow();
      expect(() =>
        assertCallerCanAssignRole({ uid: "brand_1", role: "superadmin" } as any)
      ).not.toThrow();
      expect(() =>
        assertCallerCanAssignRole({ uid: "brand_1", isBrandAdmin: true } as any)
      ).not.toThrow();
    });

    it("vetoes contradictory role and isBrandAdmin signals", () => {
      expect(() =>
        assertCallerCanAssignRole({
          uid: "staff_1",
          role: "branch_staff",
          isBrandAdmin: true,
        } as any)
      ).toThrow(/Permission denied/);
      expect(() =>
        assertCallerCanAssignRole({
          uid: "brand_1",
          role: "brand_owner",
          isBrandAdmin: false,
        } as any)
      ).toThrow(/Permission denied/);
    });

    it("refuses a brand role without a verified caller UID (no self-ban bypass)", () => {
      expect(() => assertCallerCanAssignRole({ role: "brand_owner" } as any)).toThrow(
        /caller UID is missing/
      );
      expect(() => assertCallerCanAssignRole({ role: "brand_owner" } as any, { internal: true })).not.toThrow();
    });

    it("a DEVELOPER cannot grant a brand-level role (tier ceiling)", async () => {
      expect(() =>
        assertBrandTierCeiling({ role: "developer" } as any, "brand_owner")
      ).toThrow(/only a Brand Owner/);
      expect(() =>
        assertBrandTierCeiling({ role: "developer" } as any, "developer")
      ).toThrow(/only a Brand Owner/);
      // The top tier may still grant either brand role, and operators are not
      // gated at all.
      expect(() =>
        assertBrandTierCeiling({ role: "brand_owner" } as any, "developer")
      ).not.toThrow();
      expect(() =>
        assertBrandTierCeiling({ role: "developer" } as any, "branch_staff")
      ).not.toThrow();
      expect(() =>
        assertBrandTierCeiling({ role: "developer" } as any, "brand_owner", { internal: true })
      ).not.toThrow();

      // Enforced at the WRITE path too, not only by the helper: a developer
      // caller minting a brand_owner is refused.
      await expect(
        setUserCustomClaims(
          { targetUid: "usr_target", role: "brand_owner", branchIds: [], cityIds: [] },
          { uid: "dev_caller", role: "developer" } as any
        )
      ).rejects.toThrow(/only a Brand Owner/);
    });

    it("strictly blocks unauthorized callers (support, branch staff, customer, unauthenticated)", () => {
      expect(() => assertCallerCanAssignRole(null)).toThrow(/Missing authentication token/);
      expect(() => assertCallerCanAssignRole({ role: "customer" } as any)).toThrow(/Permission denied/);
      expect(() => assertCallerCanAssignRole({ role: "branch_staff" } as any)).toThrow(/Permission denied/);
      expect(() => assertCallerCanAssignRole({ role: "branch_owner" } as any)).toThrow(/Permission denied/);
      expect(() => assertCallerCanAssignRole({ role: "support" } as any)).toThrow(/Permission denied/);
    });
  });

  describe("3. Custom Claims Injection & Refresh Token Invalidation", () => {
    it("provisions custom claims, revokes refresh tokens, and updates Firestore", async () => {
      const targetUid = "usr_staff_surat_01";
      const result = await setUserCustomClaims(
        {
          targetUid,
          role: "branch_staff",
          branchIds: ["branch_surat_01"],
          cityIds: ["Surat"],
        },
        { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any
      );

      expect(result.success).toBe(true);
      expect(result.role).toBe("branch_staff");
      expect(customClaimsRecord[targetUid]).toEqual({
        role: "branch_staff",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat"],
        isStaff: true,
        isBrandAdmin: false,
      });

      // Token invalidation check
      expect(revokedTokens).toContain(targetUid);

      // Firestore synchronization check
      const saved = savedDocs[`users/${targetUid}`];
      expect(saved).toBeDefined();
      expect(saved.role).toBe("branch_staff");
      expect(saved.isStaff).toBe(true);
      expect(saved.claimsUpdatedAt).toBe("MOCK_SERVER_TIMESTAMP");
    });

    it("provisions full brand administrator privileges for brand_owner and developer", async () => {
      const targetUid = "usr_founder_01";
      // Contract update (staff/users audit): brand-level GRANTS are ceiling-gated,
      // so the caller must itself be the top tier. A developer minting a
      // brand_owner is now refused (covered by the tier-ceiling test above).
      await setUserCustomClaims(
        {
          targetUid,
          role: "brand_owner",
        },
        { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any
      );

      expect(customClaimsRecord[targetUid].isBrandAdmin).toBe(true);
      expect(customClaimsRecord[targetUid].isStaff).toBe(true);
    });

    // MEDIUM (audit): a first-time provision wrote role/branchIds but NEVER
    // `active`, so isAccountActive() was false and every requireRole route
    // 403'd the freshly provisioned operator (a phantom suspension).
    it("initializes active === true for a FIRST-TIME provision", async () => {
      const caller = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any;
      await setUserCustomClaims(
        { targetUid: "usr_first_provision", role: "branch_staff", branchIds: ["b1"], cityIds: [] },
        caller
      );

      expect(savedDocs["users/usr_first_provision"].role).toBe("branch_staff");
      expect(savedDocs["users/usr_first_provision"].active).toBe(true);
    });

    it("never touches active on an EXISTING suspended profile", async () => {
      savedDocs["users/usr_suspended"] = { role: "branch_staff", active: false };
      await setUserCustomClaims(
        {
          targetUid: "usr_suspended",
          role: "branch_owner",
          branchIds: ["b1"],
          cityIds: [],
        },
        { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any
      );

      expect(savedDocs["users/usr_suspended"].active).toBe(false);
      expect(savedDocs["users/usr_suspended"].role).toBe("branch_owner");
    });

    it("admits a first-time provisioned account through the REAL requireRole gate", async () => {
      const uid = "usr_route_ok";
      await setUserCustomClaims(
        { targetUid: uid, role: "branch_staff", branchIds: ["b1"], cityIds: [] },
        { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any
      );

      const req: any = { user: { uid, role: "branch_staff", branchIds: ["b1"] } };
      const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
      const next = vi.fn();

      await requireRole(["branch_staff"])(req, res, next);

      // Before the fix: 403 ACCOUNT_SUSPENDED because the profile had no
      // `active` flag. The operator now passes.
      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe("4. End-to-End assignUserRole & revokeUserRole Workflows", () => {
    it("executes full role assignment when called by authorized brand_owner", async () => {
      const callerClaims = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true };
      const result = await assignUserRole(callerClaims as any, {
        targetUid: "usr_kitchen_99",
        role: "kitchen_staff", // alias for branch_staff
        branchIds: ["branch_ahmedabad_01"],
      });

      expect(result.success).toBe(true);
      expect(result.role).toBe("branch_staff");
      expect(customClaimsRecord["usr_kitchen_99"].role).toBe("branch_staff");
    });

    it("rejects role assignment if caller is unauthorized", async () => {
      const callerClaims = { role: "branch_staff" };
      await expect(
        assignUserRole(callerClaims as any, {
          targetUid: "usr_victim_99",
          role: "brand_owner",
        })
      ).rejects.toThrow(/Permission denied/);
    });

    it("revokes user elevated role back to customer", async () => {
      const callerClaims = { uid: "brand_caller", role: "developer" };
      const targetUid = "usr_staff_retired";

      // Stale admins doc from the staff era — the classic backdoor remnant.
      savedDocs[`admins/${targetUid}`] = { role: "branch_staff", branchIds: ["branch_surat_01"] };

      const result = await revokeUserRole(callerClaims as any, targetUid);
      expect(result.success).toBe(true);
      expect(result.role).toBe("customer");
      expect(customClaimsRecord[targetUid].isStaff).toBe(false);
      expect(customClaimsRecord[targetUid].isBrandAdmin).toBe(false);
      expect(revokedTokens).toContain(targetUid);
      // The admins-registry doc must die with the demotion, or requireRole()'s
      // fallback keeps the ex-staffer authorized.
      expect(savedDocs[`admins/${targetUid}`]).toBeUndefined();
    });

    it("mirrors operator roles into the admins registry on assignment", async () => {
      const callerClaims = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true };
      const targetUid = "usr_new_manager";
      await assignUserRole(callerClaims as any, {
        targetUid,
        role: "branch_owner",
        branchIds: ["branch_surat_01"],
      });
      expect(savedDocs[`admins/${targetUid}`]?.role).toBe("branch_owner");
    });
  });

  describe("5. In-Function Caller Assert (B3-S1: deny even if the route is miswired)", () => {
    const brandCaller = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any;

    it("denies setUserCustomClaims for every non-brand caller role", async () => {
      for (const role of ["customer", "branch_staff", "branch_owner", "support", "regional_manager", "driver"]) {
        await expect(
          setUserCustomClaims({ targetUid: "usr_victim_1", role: "branch_staff" }, { role } as any)
        ).rejects.toThrow(/Permission denied/);
      }
      // Nothing minted on denial.
      expect(customClaimsRecord["usr_victim_1"]).toBeUndefined();
      expect(savedDocs["users/usr_victim_1"]).toBeUndefined();
    });

    it("denies setUserCustomClaims with no caller (fail-closed, not fail-open)", async () => {
      await expect(
        setUserCustomClaims({ targetUid: "usr_victim_2", role: "support" })
      ).rejects.toThrow(/Caller authorization required/);
      await expect(
        setUserCustomClaims({ targetUid: "usr_victim_2", role: "support" }, null)
      ).rejects.toThrow(/Caller authorization required/);
      expect(customClaimsRecord["usr_victim_2"]).toBeUndefined();
    });

    it("denies a revoked (stale-claim customer) caller attempting to mint roles", async () => {
      // Ex-staffer whose token still carries branch_staff but whose registry
      // was revoked would present customer claims after refresh — either way,
      // a non-brand caller cannot mint.
      await expect(
        assignUserRole({ role: "customer", isBrandAdmin: false } as any, {
          targetUid: "usr_accomplice",
          role: "branch_owner",
        })
      ).rejects.toThrow(/Permission denied/);
      expect(customClaimsRecord["usr_accomplice"]).toBeUndefined();
    });

    it("lets a brand caller mint through the setter directly", async () => {
      const result = await setUserCustomClaims(
        { targetUid: "usr_direct_1", role: "support" },
        brandCaller
      );
      expect(result.success).toBe(true);
      expect(customClaimsRecord["usr_direct_1"].role).toBe("support");
    });
  });

  describe("6. City/branch scope survives role edits (SEC-03)", () => {
    const caller = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as const;

    it("keeps cityIds through route validation and the assign flow", async () => {
      savedDocs["branches/branch_surat_01"] = { city: "Surat" };
      const parsed = assignRoleSchema.parse({
        targetUid: "usr_rm_01",
        role: "regional_manager",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat", "Ahmedabad"],
      });
      expect(parsed.cityIds).toEqual(["Surat", "Ahmedabad"]);

      const result = await assignUserRole(caller as any, parsed);
      expect(result.claims.cityIds).toEqual(["Surat", "Ahmedabad"]);
      expect(customClaimsRecord["usr_rm_01"].cityIds).toEqual(["Surat", "Ahmedabad"]);
      expect(savedDocs["users/usr_rm_01"].cityIds).toEqual(["Surat", "Ahmedabad"]);
      expect(savedDocs["admins/usr_rm_01"].cityIds).toEqual(["Surat", "Ahmedabad"]);
    });

    it("also keeps cityIds on the setClaims route schema", () => {
      const parsed = setClaimsSchema.parse({
        targetUid: "usr_support_01",
        role: "support",
        cityIds: ["Surat"],
      });
      expect(parsed.cityIds).toEqual(["Surat"]);
    });

    it("preserves stored cityIds and branchIds when the edit omits them", async () => {
      savedDocs["branches/branch_surat_01"] = { city: "Surat" };
      savedDocs["users/usr_rm_02"] = {
        role: "regional_manager",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat"],
      };
      const result = await assignUserRole(caller as any, {
        targetUid: "usr_rm_02",
        role: "regional_manager",
        branchIds: ["branch_surat_01"],
      });
      expect(result.claims.cityIds).toEqual(["Surat"]);
      expect(customClaimsRecord["usr_rm_02"].cityIds).toEqual(["Surat"]);
      expect(savedDocs["admins/usr_rm_02"].cityIds).toEqual(["Surat"]);
    });

    it("preserves branchIds when the edit omits them too", async () => {
      savedDocs["users/usr_bo_01"] = {
        role: "branch_owner",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat"],
      };
      const result = await assignUserRole(caller as any, {
        targetUid: "usr_bo_01",
        role: "branch_owner",
      });
      expect(result.claims.branchIds).toEqual(["branch_surat_01"]);
      expect(result.claims.cityIds).toEqual(["Surat"]);
    });

    it("still clears with an explicit empty array", async () => {
      savedDocs["users/usr_rm_03"] = {
        role: "regional_manager",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat"],
      };
      const result = await assignUserRole(caller as any, {
        targetUid: "usr_rm_03",
        role: "regional_manager",
        branchIds: [],
        cityIds: [],
      });
      expect(result.claims.cityIds).toEqual([]);
      expect(result.claims.branchIds).toEqual([]);
      expect(customClaimsRecord["usr_rm_03"].cityIds).toEqual([]);
    });
  });

  // F06 — `active` is the SERVER-OWNED suspension state. A role grant,
  // re-invite or revocation must never resurrect a suspended operator; only
  // POST /auth/suspendStaff may flip it. Retained guard: an EXISTING profile's
  // value is never rewritten, so a future edit that "helpfully" re-activates
  // on assignment turns this red. Only a FIRST-TIME provision initializes it
  // (otherwise the profile has no activation state at all).
  describe("7. F06 — role assignment never reactivates an account", () => {
    const caller = { uid: "brand_1", role: "brand_owner", isBrandAdmin: true } as any;

    it("assigning a role keeps an existing suspended profile suspended", async () => {
      savedDocs["users/usr_suspended_01"] = {
        role: "customer",
        active: false,
        suspendedAt: "2026-11-17T00:00:00Z",
        suspendedBy: "brand_1",
      };
      const result = await setUserCustomClaims(
        {
          targetUid: "usr_suspended_01",
          role: "branch_staff",
          branchIds: ["b1"],
          cityIds: [],
        },
        caller
      );
      expect(result.success).toBe(true);
      expect(savedDocs["users/usr_suspended_01"].role).toBe("branch_staff");
      // The suspension survives the role change untouched.
      expect(savedDocs["users/usr_suspended_01"].active).toBe(false);
      expect(savedDocs["users/usr_suspended_01"].suspendedBy).toBe("brand_1");
    });

    it("a FIRST-TIME provision initializes active:true (no phantom suspension)", async () => {
      // MEDIUM (audit): withholding `active` entirely made isAccountActive()
      // false for every fresh operator, so requireRole 403'd them. First
      // provision must initialize it; an EXISTING profile is still never
      // rewritten (the two tests above/below pin that).
      await setUserCustomClaims(
        { targetUid: "usr_active_01", role: "support", branchIds: [], cityIds: [] },
        caller
      );
      expect(savedDocs["users/usr_active_01"].active).toBe(true);
    });

    it("revoking a role never writes `active` either", async () => {
      savedDocs["users/usr_suspended_02"] = { role: "branch_staff", active: false };
      await revokeUserRole(caller, "usr_suspended_02");
      expect(savedDocs["users/usr_suspended_02"].role).toBe("customer");
      expect(savedDocs["users/usr_suspended_02"].active).toBe(false);
    });
  });

  // A failed Auth/Firestore scope read is unreadable, not empty. Collapsing
  // it to [] would let an edit that omits scope silently wipe the operator's
  // grants and report success — the edit must abort (503) and mint nothing.
  describe("8. Unreadable existing scope aborts instead of wiping to []", () => {
    const caller = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any;

    it("aborts when the Auth read fails, even if the mirror holds scope", async () => {
      savedDocs["users/usr_scope_authfail"] = {
        role: "branch_owner",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat"],
      };
      control.failGetUser = true;

      await expect(
        assignUserRole(caller, { targetUid: "usr_scope_authfail", role: "branch_owner" })
      ).rejects.toMatchObject({ statusCode: 503, code: EXISTING_SCOPE_UNAVAILABLE });

      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
      expect(customClaimsRecord["usr_scope_authfail"]).toBeUndefined();
      expect(savedDocs["users/usr_scope_authfail"].branchIds).toEqual(["branch_surat_01"]);
      expect(savedDocs["admins/usr_scope_authfail"]).toBeUndefined();
    });

    it("aborts when the Firestore mirror read fails and only one field is omitted", async () => {
      control.failUserDocGetFor = "usr_scope_fsfail";

      await expect(
        assignUserRole(caller, {
          targetUid: "usr_scope_fsfail",
          role: "branch_owner",
          branchIds: ["branch_surat_01"],
          // cityIds omitted -> preservation read is required.
        })
      ).rejects.toMatchObject({ statusCode: 503, code: EXISTING_SCOPE_UNAVAILABLE });

      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
      expect(customClaimsRecord["usr_scope_fsfail"]).toBeUndefined();
      expect(savedDocs["users/usr_scope_fsfail"]).toBeUndefined();
    });

    it("still applies an explicit [] clear without a preservation read", async () => {
      // The loader's first source (Auth) is unreadable: an explicit [] must
      // never need it. The users doc read stays healthy because the authority
      // transaction legitimately reads the target profile.
      control.failGetUser = true;

      const result = await assignUserRole(caller, {
        targetUid: "usr_scope_explicit_clear",
        role: "branch_owner",
        branchIds: [],
        cityIds: [],
      });

      expect(result.success).toBe(true);
      expect(result.claims.branchIds).toEqual([]);
      expect(result.claims.cityIds).toEqual([]);
      expect(customClaimsRecord["usr_scope_explicit_clear"].branchIds).toEqual([]);
    });

    it("applies a genuinely empty stored scope from a successful read", async () => {
      customClaimsRecord["usr_scope_genuine_empty"] = {
        role: "branch_owner",
        branchIds: [],
        cityIds: [],
      };

      const result = await assignUserRole(caller, {
        targetUid: "usr_scope_genuine_empty",
        role: "branch_owner",
      });

      expect(result.success).toBe(true);
      expect(result.claims.branchIds).toEqual([]);
      expect(result.claims.cityIds).toEqual([]);
    });
  });

  // The `admins/{uid}` registry + `users/{uid}` mirror are the authority
  // middleware and rules read; claims are secondary. A demotion must therefore
  // land the registry FIRST: a later claims/revocation failure may not leave
  // the old staff role authoritative.
  describe("9. Demotion ordering and secondary-failure honesty", () => {
    const caller = { uid: "brand_caller", role: "brand_owner", isBrandAdmin: true } as any;
    const target = "usr_demote_registry";

    beforeEach(() => {
      savedDocs[`admins/${target}`] = {
        role: "branch_owner",
        branchIds: ["b1"],
        cityIds: [],
      };
      savedDocs[`users/${target}`] = {
        role: "branch_owner",
        branchIds: ["b1"],
        cityIds: [],
        active: true,
      };
    });

    it("a claims write failure leaves the registry no longer granting the old role", async () => {
      control.failSetClaims = true;

      await expect(revokeUserRole(caller, target)).rejects.toThrow(/claims write failed/);

      expect(savedDocs[`admins/${target}`]).toBeUndefined();
      expect(savedDocs[`users/${target}`].role).toBe("customer");
      expect(customClaimsRecord[target]).toBeUndefined();
    });

    it("a revocation failure is surfaced (not a silent warning) after the registry demotion", async () => {
      control.failRevoke = true;

      await expect(revokeUserRole(caller, target)).rejects.toMatchObject({
        code: "REFRESH_TOKEN_REVOCATION_FAILED",
        statusCode: 503,
      });

      // Registry authority is already gone, claims/profile already demoted.
      expect(savedDocs[`admins/${target}`]).toBeUndefined();
      expect(savedDocs[`users/${target}`].role).toBe("customer");
      expect(customClaimsRecord[target].role).toBe("customer");
      // The audit row is kept on the failure path.
      expect(auditRows.some((row) => row.action === "role_revoked")).toBe(true);
      expect(auditRows.some((row) => row.metadata?.revocationFailed === true)).toBe(true);
    });

    it("a successful demotion updates claims and profile and deletes the registry row", async () => {
      const result = await revokeUserRole(caller, target);

      expect(result.role).toBe("customer");
      expect(result.revocation?.status).toBe("succeeded");
      expect(result.warnings).toEqual([]);
      expect(customClaimsRecord[target].role).toBe("customer");
      expect(savedDocs[`users/${target}`].role).toBe("customer");
      expect(savedDocs[`admins/${target}`]).toBeUndefined();
      expect(revokedTokens).toContain(target);
    });

    it("a staff-to-staff demotion rewrites the registry role in lockstep", async () => {
      const result = await assignUserRole(caller, {
        targetUid: target,
        role: "branch_staff",
        branchIds: ["b1"],
      });

      expect(result.role).toBe("branch_staff");
      expect(savedDocs[`admins/${target}`].role).toBe("branch_staff");
      expect(savedDocs[`users/${target}`].role).toBe("branch_staff");
      expect(customClaimsRecord[target].role).toBe("branch_staff");
    });

    it("a legacy claims object without scope arrays falls through to the registry", async () => {
      // Old claims shape: only `role`. The registry still holds the grants.
      customClaimsRecord[target] = { role: "branch_owner" };
      savedDocs[`admins/${target}`] = { branchIds: ["branch_registry"], cityIds: ["Surat"] };
      savedDocs[`users/${target}`] = { branchIds: ["branch_profile"], cityIds: ["Rajkot"] };

      const result = await assignUserRole(caller, { targetUid: target, role: "branch_owner" });

      // Registry is preferred over the users mirror.
      expect(result.claims.branchIds).toEqual(["branch_registry"]);
      expect(result.claims.cityIds).toEqual(["Surat"]);
    });

    it("an existing active:true profile is never rewritten to a different activation state", async () => {
      savedDocs[`users/${target}`] = { role: "branch_staff", active: true };

      await setUserCustomClaims(
        { targetUid: target, role: "support", branchIds: [], cityIds: [] },
        caller
      );

      expect(savedDocs[`users/${target}`].active).toBe(true);
      expect(savedDocs[`users/${target}`].role).toBe("support");
    });

    it("refuses a caller object with no uid instead of skipping the self-change ban", async () => {
      await expect(
        setUserCustomClaims(
          { targetUid: target, role: "support", branchIds: [], cityIds: [] },
          { role: "brand_owner", isBrandAdmin: true } as any
        )
      ).rejects.toThrow(/caller UID is missing/);
      // Nothing was written.
      expect(savedDocs[`admins/${target}`].role).toBe("branch_owner");
      expect(customClaimsRecord[target]).toBeUndefined();
    });
  });
});
