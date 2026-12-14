import { describe, it, expect, vi, beforeEach } from "vitest";

// Readiness-6 rig: staff invites mint Auth accounts + role claims through
// the guarded setter. Mocks Admin Auth (lookup/create/claims) and an
// in-memory Firestore.
const { mockDb, savedDocs, mockAuth } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const p = `${colName}/${docId}`;
      savedDocs[p] =
        options?.merge && savedDocs[p] ? { ...savedDocs[p], ...data } : data;
    }),
    create: vi.fn(async (data: any) => {
      const p = `${colName}/${docId}`;
      if (savedDocs[p] !== undefined) {
        const err: any = new Error("6 ALREADY_EXISTS: Document already exists");
        err.code = 6;
        throw err;
      }
      savedDocs[p] = data;
    }),
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => docRef(colName, docId),
      // Only the shape the regional scope resolver uses: where(field, "in", v).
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
              .map((path) => {
                const id = path.slice(prefix.length);
                return { id, data: () => savedDocs[path] };
              });
            return { docs, empty: docs.length === 0, size: docs.length };
          }),
        };
      },
    }),
  };
  const mockAuth: any = {
    getUserByEmail: vi.fn(),
    createUser: vi.fn(),
    setCustomUserClaims: vi.fn(async () => undefined),
    revokeRefreshTokens: vi.fn(async () => undefined),
    // The Admin SDK cannot send mail; it mints the single-use link the brand
    // delivers out of band. Returning a value proves the call happened.
    generatePasswordResetLink: vi.fn(async (email: string) => `https://reset.example/${email}`),
  };
  return { mockDb, savedDocs, mockAuth };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

import { InviteStaffSchema, inviteStaffMember } from "../src/modules/auth/staffInvite";

const BRAND_CALLER: any = { uid: "brand_1", role: "brand_owner" };

const invite = (over: Record<string, any> = {}) =>
  inviteStaffMember(
    {
      name: "New Staffer",
      email: "staffer@burgonomics.in",
      phone: "+919876543210",
      role: "branch_staff",
      branchIds: ["branch_surat_01"],
      cityIds: [],
      ...over,
    },
    BRAND_CALLER
  );

describe("Readiness-6: server staff invite", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    vi.clearAllMocks();
  });

  it("creates an Auth account, applies claims, and writes the staff profile", async () => {
    mockAuth.getUserByEmail.mockRejectedValueOnce({ code: "auth/user-not-found" });
    mockAuth.createUser.mockResolvedValueOnce({ uid: "uid_new_1" });
    const res = await invite();
    expect(res).toMatchObject({
      success: true,
      uid: "uid_new_1",
      email: "staffer@burgonomics.in",
      role: "branch_staff",
      invited: true,
    });
    // Every new Admin-SDK account needs a credential; the invite mints the
    // single-use set-password link (nothing emails it).
    expect(res.passwordResetLink).toBe("https://reset.example/staffer@burgonomics.in");
    expect(mockAuth.generatePasswordResetLink).toHaveBeenCalledWith("staffer@burgonomics.in");
    expect(mockAuth.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: "staffer@burgonomics.in" })
    );
    expect(mockAuth.setCustomUserClaims).toHaveBeenCalledWith(
      "uid_new_1",
      expect.objectContaining({ role: "branch_staff", isStaff: true })
    );
    expect(savedDocs["users/uid_new_1"].role).toBe("branch_staff");
    expect(savedDocs["users/uid_new_1"].active).toBe(true);
    expect(savedDocs["admins/uid_new_1"].role).toBe("branch_staff");
  });

  it("refuses to take over a verified existing account instead of duplicating it", async () => {
    mockAuth.getUserByEmail.mockResolvedValueOnce({
      uid: "uid_old_9",
      emailVerified: true,
      providerData: [{ providerId: "password" }],
    });
    await expect(invite({ email: "veteran@burgonomics.in" })).rejects.toMatchObject({
      statusCode: 409,
      code: "STAFF_INVITE_ACCOUNT_NOT_TRANSFERABLE",
    });
    expect(mockAuth.createUser).not.toHaveBeenCalled();
    expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();
    expect(mockAuth.generatePasswordResetLink).not.toHaveBeenCalled();
    expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
  });

  it("denies non-brand callers before touching Auth", async () => {
    await expect(
      inviteStaffMember(
        { name: "X", email: "x@burgonomics.in", role: "branch_staff" },
        { uid: "staff_1", role: "branch_staff" } as any
      )
    ).rejects.toThrow(/Permission denied/);
    expect(mockAuth.getUserByEmail).not.toHaveBeenCalled();
    expect(mockAuth.createUser).not.toHaveBeenCalled();
  });

  it("refuses customer role and client-supplied PINs loudly", async () => {
    await expect(invite({ role: "customer" })).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(invite({ pin: "4321" } as any)).rejects.toThrow();
    expect(mockAuth.createUser).not.toHaveBeenCalled();
  });

  it("rejects malformed email and unknown roles", async () => {
    await expect(invite({ email: "not-an-email" })).rejects.toThrow();
    await expect(invite({ role: "ceo_of_everything" })).rejects.toThrow(/Invalid role/);
    expect(mockAuth.createUser).not.toHaveBeenCalled();
  });

  // F06 — the invite path used to stamp `active: true` with `{merge:true}` on
  // EVERY invite/re-invite, silently resurrecting a suspended operator. The
  // profile now initialises `active` only when the document does not exist yet.
  it("F06: re-inviting an EXISTING suspended profile keeps active === false", async () => {
    mockAuth.getUserByEmail.mockResolvedValueOnce({
      uid: "uid_old_9",
      emailVerified: false,
      providerData: [],
    });
    savedDocs["users/uid_old_9"] = { role: "branch_staff", active: false };

    const res = await invite({ email: "veteran@burgonomics.in" });

    expect(res.uid).toBe("uid_old_9");
    expect(savedDocs["users/uid_old_9"].active).toBe(false);
    expect(savedDocs["users/uid_old_9"].role).toBe("branch_staff");
  });

  it("F06: inviting a brand-new account initialises active === true", async () => {
    mockAuth.getUserByEmail.mockRejectedValueOnce({ code: "auth/user-not-found" });
    mockAuth.createUser.mockResolvedValueOnce({ uid: "uid_new_active" });

    const res = await invite({ email: "fresh@burgonomics.in" });

    expect(res.invited).toBe(true);
    expect(savedDocs["users/uid_new_active"].active).toBe(true);
  });

  // Re-invites used to default an omitted scope to [] and then treat it as an
  // explicit clear, silently wiping the operator's branches/cities.
  describe("scope on re-invite: omitted preserves, explicit [] clears", () => {
    const seedExistingOperator = () => {
      mockAuth.getUserByEmail.mockResolvedValueOnce({
        uid: "uid_existing_scope",
        emailVerified: false,
        providerData: [],
      });
      savedDocs["users/uid_existing_scope"] = {
        role: "branch_owner",
        branchIds: ["branch_keep_01"],
        cityIds: ["Surat"],
        active: false,
      };
      savedDocs["admins/uid_existing_scope"] = {
        role: "branch_owner",
        branchIds: ["branch_keep_01"],
        cityIds: ["Surat"],
      };
    };

    it("the invite schema keeps an omitted scope as undefined (no [] default)", () => {
      const parsed = InviteStaffSchema.parse({
        name: "No Scope",
        email: "noscope@burgonomics.in",
        role: "branch_owner",
      });
      expect(parsed.branchIds).toBeUndefined();
      expect(parsed.cityIds).toBeUndefined();
    });

    it("re-inviting without a scope preserves the existing grants", async () => {
      seedExistingOperator();

      await inviteStaffMember(
        { name: "Existing", email: "existing@burgonomics.in", role: "branch_owner" },
        BRAND_CALLER
      );

      expect(savedDocs["admins/uid_existing_scope"].branchIds).toEqual(["branch_keep_01"]);
      expect(savedDocs["admins/uid_existing_scope"].cityIds).toEqual(["Surat"]);
      expect(savedDocs["users/uid_existing_scope"].branchIds).toEqual(["branch_keep_01"]);
      // A re-invite never resurrects a suspended operator either.
      expect(savedDocs["users/uid_existing_scope"].active).toBe(false);
    });

    it("re-inviting with an explicit [] clears the grants", async () => {
      seedExistingOperator();

      await inviteStaffMember(
        {
          name: "Existing",
          email: "existing@burgonomics.in",
          role: "branch_owner",
          branchIds: [],
          cityIds: [],
        },
        BRAND_CALLER
      );

      expect(savedDocs["admins/uid_existing_scope"].branchIds).toEqual([]);
      expect(savedDocs["admins/uid_existing_scope"].cityIds).toEqual([]);
      expect(savedDocs["users/uid_existing_scope"].branchIds).toEqual([]);
    });
  });

  // A regional manager's branches are DERIVED from their cities; the invite used
  // to pass the client list through, which is how a partner UI default of
  // `['branch_surat_01']` ended up in the registry scope the rules read.
  describe("regional_manager invites derive their branch scope", () => {
    it("derives branchIds from cityIds and mirrors them into claims, profile and registry", async () => {
      mockAuth.getUserByEmail.mockRejectedValueOnce({ code: "auth/user-not-found" });
      mockAuth.createUser.mockResolvedValueOnce({ uid: "uid_regional_1" });
      savedDocs["branches/branch_surat_01"] = { city: "Surat" };
      savedDocs["branches/branch_surat_02"] = { city: "Surat" };
      savedDocs["branches/branch_rajkot_01"] = { city: "Rajkot" };

      const res = await invite({
        email: "regional@burgonomics.in",
        role: "regional_manager",
        branchIds: ["branch_rajkot_01"], // forged / stale UI default
        cityIds: ["Surat"],
      });

      expect(res.role).toBe("regional_manager");
      expect(mockAuth.setCustomUserClaims).toHaveBeenCalledWith(
        "uid_regional_1",
        expect.objectContaining({
          role: "regional_manager",
          branchIds: ["branch_surat_01", "branch_surat_02"],
          cityIds: ["Surat"],
        })
      );
      expect(savedDocs["users/uid_regional_1"].branchIds).toEqual([
        "branch_surat_01",
        "branch_surat_02",
      ]);
      expect(savedDocs["admins/uid_regional_1"].branchIds).toEqual([
        "branch_surat_01",
        "branch_surat_02",
      ]);
    });

    it("refuses a regional invite whose branches no city justifies, before creating the account", async () => {
      await expect(
        invite({
          email: "contradictory@burgonomics.in",
          role: "regional_manager",
          branchIds: ["branch_surat_01"],
          cityIds: [],
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "REGIONAL_BRANCH_SCOPE_CONTRADICTION",
      });

      // The pre-flight runs before the Auth lookup and before any write, so a
      // refused request leaves no orphan identity and no claims behind.
      expect(mockAuth.getUserByEmail).not.toHaveBeenCalled();
      expect(mockAuth.createUser).not.toHaveBeenCalled();
      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
      expect(savedDocs["users/uid_should_not_change"]).toBeUndefined();
    });
  });

  // MEDIUM (audit): `getUserByEmail` returns ANY account owning the address,
  // including one the attacker self-registered before the invite. Granting
  // staff claims to that account hands over the brand's authority.
  describe("reusing a pre-existing account", () => {
    it("refuses an unverified SELF-REGISTERED password account with 409 and grants nothing", async () => {
      mockAuth.getUserByEmail.mockResolvedValueOnce({
        uid: "uid_attacker",
        emailVerified: false,
        providerData: [{ providerId: "password" }],
      });

      await expect(invite({ email: "attacker@burgonomics.in" })).rejects.toMatchObject({
        statusCode: 409,
        code: "STAFF_INVITE_EMAIL_UNVERIFIED",
      });

      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
      expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(mockAuth.generatePasswordResetLink).not.toHaveBeenCalled();
      expect(savedDocs["users/uid_attacker"]).toBeUndefined();
      expect(savedDocs["admins/uid_attacker"]).toBeUndefined();
    });

    it("refuses an unverified account whose providers are unknown (fail closed)", async () => {
      mockAuth.getUserByEmail.mockResolvedValueOnce({
        uid: "uid_unknown",
        emailVerified: false,
      });

      await expect(invite({ email: "unknown@burgonomics.in" })).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
    });

    it.each([
      ["customer", "uid_verified_customer", "verified-customer@burgonomics.in", "customer"],
      ["staff", "uid_verified_staff", "verified-staff@burgonomics.in", "branch_staff"],
    ])(
      "refuses a VERIFIED self-registered %s with no takeover side effects",
      async (_kind, uid, email, role) => {
        mockAuth.getUserByEmail.mockResolvedValueOnce({
          uid,
          emailVerified: true,
          providerData: [{ providerId: "password" }],
        });
        // A verified staff account may already have a profile and registry row:
        // the 409 must leave BOTH exactly as they were.
        savedDocs[`users/${uid}`] = { role, active: true, name: "Untouched" };
        savedDocs[`admins/${uid}`] = { role, active: true };
        const beforeProfile = JSON.stringify(savedDocs[`users/${uid}`]);
        const beforeRegistry = JSON.stringify(savedDocs[`admins/${uid}`]);

        await expect(invite({ email })).rejects.toMatchObject({
          statusCode: 409,
          code: "STAFF_INVITE_ACCOUNT_NOT_TRANSFERABLE",
        });

        expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();
        expect(mockAuth.generatePasswordResetLink).not.toHaveBeenCalled();
        expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
        expect(JSON.stringify(savedDocs[`users/${uid}`])).toBe(beforeProfile);
        expect(JSON.stringify(savedDocs[`admins/${uid}`])).toBe(beforeRegistry);
      }
    );

    it("accepts an unverified BRAND-ISSUED account (created by Admin SDK, never signed in)", async () => {
      mockAuth.getUserByEmail.mockResolvedValueOnce({
        uid: "uid_brand_issued",
        emailVerified: false,
        providerData: [],
      });

      const res = await invite({ email: "pending@burgonomics.in" });

      expect(res.invited).toBe(false);
      expect(mockAuth.setCustomUserClaims).toHaveBeenCalled();
      expect(res.passwordResetLink).toBeDefined();
    });
  });
});
