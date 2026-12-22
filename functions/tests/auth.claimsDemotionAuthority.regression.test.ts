import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: two auth-authority holes in the owned modules.
 *
 * 1. claimsManager minted roles on the caller's TOKEN CLAIM alone. A brand
 *    token issued before a demotion/suspension remained mint-capable inside
 *    setUserCustomClaims (the function that promises to deny even when the
 *    route is miswired), while requireRole/setStaffActive already re-read
 *    the admins registry + users.active per request.
 * 2. staffSuspension coerced `active` with `=== true`, so a legacy profile
 *    with NO active field counted as "already suspended": suspending it was
 *    a no-op with no audit row and no chat purge.
 */

const { mockDb, mockAuth, savedDocs, customClaimsRecord, auditWrites } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const customClaimsRecord: Record<string, any> = {};
  const auditWrites: any[] = [];
  let seq = 0;

  const makeRef = (path: string) => ({
    __path: path,
    id: path.split("/").pop()!,
    get: vi.fn(async () => ({
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      ref: makeRef(path),
    })),
    set: vi.fn(async (d: any, o?: any) => {
      const next: any = o?.merge ? { ...(savedDocs[path] || {}), ...d } : { ...d };
      savedDocs[path] = next;
      if (path.startsWith("admin_audit_logs/")) auditWrites.push(next);
    }),
    update: vi.fn(async (d: any) => {
      if (savedDocs[path] === undefined) throw new Error(`No document: ${path}`);
      savedDocs[path] = { ...savedDocs[path], ...d };
    }),
    create: vi.fn(async (d: any) => {
      if (savedDocs[path] !== undefined) {
        const err: any = new Error("6 ALREADY_EXISTS: Document already exists");
        err.code = 6;
        throw err;
      }
      savedDocs[path] = { ...d };
    }),
    delete: vi.fn(async () => {
      delete savedDocs[path];
    }),
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id?: string) => makeRef(`${col}/${id ?? `auto_${++seq}`}`),
      where: () => ({ get: vi.fn(async () => ({ docs: [], empty: true, size: 0 })) }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, d: any, o?: any) => ref.set(d, o),
        update: (ref: any, d: any) => ref.update(d),
        create: (ref: any, d: any) => ref.create(d),
      }),
  };

  const mockAuth = {
    getUser: vi.fn(async (uid: string) => ({ uid, customClaims: customClaimsRecord[uid] })),
    setCustomUserClaims: vi.fn(async (uid: string, claims: any) => {
      customClaimsRecord[uid] = claims;
    }),
    revokeRefreshTokens: vi.fn(async (_uid: string) => undefined),
  };

  return { mockDb, mockAuth, savedDocs, customClaimsRecord, auditWrites };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    arrayRemove: (v: any) => ["__arrayRemove__", v],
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

vi.mock("../src/core/firebase", () => ({ db: mockDb, auth: mockAuth, messaging: {} }));
vi.mock("../src/modules/audit/auditLog", () => ({
  writeAuditLog: vi.fn(async () => true),
  adminAuditLogExpiresAt: () => new Date(),
}));

import { setUserCustomClaims } from "../src/modules/auth/claimsManager";
import { setStaffActive } from "../src/modules/auth/staffSuspension";

const staleBrandToken = (uid: string) =>
  ({ uid, role: "brand_owner", isBrandAdmin: true, email: "ex@fixture.test" }) as any;

describe("claimsManager caller authority re-verification (demotion/suspension)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    for (const k of Object.keys(customClaimsRecord)) delete customClaimsRecord[k];
    auditWrites.length = 0;
  });

  it("denies a caller demoted in the registry whose token still claims brand_owner", async () => {
    savedDocs["admins/ex_brand"] = { role: "branch_owner", branchIds: ["b1"] };
    savedDocs["users/ex_brand"] = { role: "branch_owner", active: true };
    await expect(
      setUserCustomClaims(
        { targetUid: "victim", role: "branch_staff", branchIds: ["b1"], cityIds: [] },
        staleBrandToken("ex_brand")
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/no longer an active brand/),
    });
    expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
    expect(customClaimsRecord["victim"]).toBeUndefined();
  });

  it("denies a demoted-to-customer caller (registry row deleted, profile role customer)", async () => {
    savedDocs["users/ex_brand2"] = { role: "customer", active: true };
    await expect(
      setUserCustomClaims(
        { targetUid: "victim2", role: "support", branchIds: [], cityIds: [] },
        staleBrandToken("ex_brand2")
      )
    ).rejects.toThrow(/no longer an active brand/);
    expect(customClaimsRecord["victim2"]).toBeUndefined();
  });

  it("denies a suspended brand caller even though the registry still says brand_owner", async () => {
    savedDocs["admins/susp_brand"] = { role: "brand_owner" };
    savedDocs["users/susp_brand"] = { role: "brand_owner", active: false };
    await expect(
      setUserCustomClaims(
        { targetUid: "victim3", role: "branch_staff", branchIds: [], cityIds: [] },
        staleBrandToken("susp_brand")
      )
    ).rejects.toThrow(/no longer an active brand/);
    expect(customClaimsRecord["victim3"]).toBeUndefined();
  });

  it("still mints for a verified active brand caller (positive control)", async () => {
    savedDocs["admins/brand_1"] = { role: "brand_owner" };
    savedDocs["users/brand_1"] = { role: "brand_owner", active: true };
    const result = await setUserCustomClaims(
      { targetUid: "new_staff", role: "branch_staff", branchIds: ["b1"], cityIds: [] },
      staleBrandToken("brand_1")
    );
    expect(result.success).toBe(true);
    expect(customClaimsRecord["new_staff"]).toMatchObject({ role: "branch_staff", branchIds: ["b1"] });
  });
});

describe("staffSuspension: profile with no active field is not silently already-suspended", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    auditWrites.length = 0;
    savedDocs["admins/brand_1"] = { role: "brand_owner" };
    savedDocs["users/brand_1"] = { role: "brand_owner", active: true };
    savedDocs["users/legacy_staff"] = { role: "branch_staff", branchIds: ["b1"] };
  });

  it("writes active:false + audit when suspending a legacy profile that lacks the flag", async () => {
    const res = await setStaffActive(
      { targetUid: "legacy_staff", active: false, reason: "left" },
      staleBrandToken("brand_1")
    );
    expect(res.changed).toBe(true);
    expect(savedDocs["users/legacy_staff"].active).toBe(false);
    expect(savedDocs["users/legacy_staff"].suspendedBy).toBe("brand_1");
    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0]).toMatchObject({ action: "staff_suspended", targetId: "legacy_staff" });
  });

  it("keeps the exact-match no-op for an explicitly suspended profile (no duplicate audit)", async () => {
    savedDocs["users/legacy_staff"].active = false;
    const res = await setStaffActive(
      { targetUid: "legacy_staff", active: false },
      staleBrandToken("brand_1")
    );
    expect(res.changed).toBe(false);
    expect(auditWrites).toHaveLength(0);
  });
});
