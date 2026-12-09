import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Firestore } from "firebase-admin/firestore";

/**
 * First-brand-owner seeder. These tests own the fake Firestore at the Admin
 * SDK boundary and pin the four claims a reviewer must be able to trust:
 *  - no uid, no run (the tool never creates an Auth user);
 *  - any existing admins row refuses (with a count), unless explicitly forced;
 *  - outlet ids are validated against existing branches and unknown ones fail;
 *  - dry-run writes nothing, apply writes exactly two documents whose shape
 *    passes the REAL requireRole brand-owner assertions.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writes: Array<{ path: string; data: any; via: string }> = [];
  const FieldValue = { serverTimestamp: () => "TS", delete: () => "DELETE" };

  const docRef = (collectionName: string, id: string): any => {
    const path = `${collectionName}/${id}`;
    return {
      id,
      path,
      get: async () => ({ exists: path in savedDocs, data: () => savedDocs[path] }),
      create: async (data: any) => {
        if (path in savedDocs) throw new Error("document already exists");
        writes.push({ path, data, via: "create" });
        savedDocs[path] = data;
      },
      set: async (data: any) => {
        writes.push({ path, data, via: "set" });
        savedDocs[path] = data;
      },
    };
  };

  const collection = (collectionName: string): any => {
    const docsOf = () =>
      Object.keys(savedDocs)
        .filter(
          (path) =>
            path.startsWith(`${collectionName}/`) &&
            !path.slice(collectionName.length + 1).includes("/")
        )
        .map((path) => {
          const id = path.slice(collectionName.length + 1);
          return { id, data: () => savedDocs[path], ref: docRef(collectionName, id) };
        });
    return {
      doc: (id: string) => docRef(collectionName, id),
      get: async () => {
        const docs = docsOf();
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    };
  };

  const db: any = {
    collection,
    batch: () => {
      const ops: Array<{ path: string; data: any }> = [];
      return {
        create: (ref: any, data: any) => {
          ops.push({ path: ref.path, data });
        },
        commit: async () => {
          for (const op of ops) {
            if (op.path in savedDocs) throw new Error("document already exists");
          }
          for (const op of ops) {
            savedDocs[op.path] = op.data;
            writes.push({ ...op, via: "batch.create" });
          }
        },
      };
    },
  };
  return { savedDocs, writes, FieldValue, db };
});

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: h.FieldValue,
  FieldPath: { documentId: () => "__name__" },
  getFirestore: vi.fn(() => h.db),
}));
vi.mock("firebase-admin/app", () => ({
  getApps: () => [{}],
  initializeApp: vi.fn(() => ({})),
}));
vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: vi.fn() },
  messaging: {},
}));

import {
  parseSeedAdminArgs,
  runSeedFirstAdmin,
  type SeedAdminCliArgs,
} from "../../scripts/backfill/seedFirstAdmin";
import { assertBranchAccess, isBrandAdminClaim, requireRole } from "../src/core/middleware";

const db = h.db as unknown as Firestore;
const UID = "owner_uid_1";
const EMAIL = "pandejesal@gmail.com";
const PHONE = "+91 9106515036";
const NORMALIZED_PHONE = "+919106515036";
const tempDir = mkdtempSync(join(tmpdir(), "seed-first-admin-"));
const outletsPath = join(tempDir, "outlets.json");

function writeOutlets(ids: unknown[]): void {
  writeFileSync(outletsPath, JSON.stringify(ids));
}

function argsFor(overrides: Partial<SeedAdminCliArgs> = {}): SeedAdminCliArgs {
  return {
    uid: UID,
    email: EMAIL,
    phone: PHONE,
    outlets: outletsPath,
    apply: false,
    force: false,
    ...overrides,
  };
}

function seedBranches(): void {
  h.savedDocs["branches/b1"] = { name: "Surat Adajan" };
  h.savedDocs["branches/b2"] = { name: "Vadodara" };
}

function makeRes(): any {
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

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  h.writes.length = 0;
  seedBranches();
  writeOutlets(["b1", "b2"]);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("CLI arguments", () => {
  it("requires a value for each value flag and refuses unknown flags", () => {
    expect(() => parseSeedAdminArgs(["--uid"])).toThrow(/--uid needs a value/);
    expect(() => parseSeedAdminArgs(["--token", "x"])).toThrow(/Unknown flag/);
    expect(() => parseSeedAdminArgs(["--apply", "--apply"])).toThrow(/Duplicate --apply/);
  });

  it("refuses to run without a uid and never touches Firestore", async () => {
    const args = argsFor();
    delete args.uid;
    const error = await runSeedFirstAdmin(db, args, {}).catch((err: unknown) => err);

    expect(error).toMatchObject({ name: "SeedAdminError", code: "MISSING_UID" });
    expect(String((error as Error).message)).toMatch(/--uid/);
    expect(h.writes).toHaveLength(0);
  });
});

describe("existing admins and outlet validation", () => {
  it("refuses when ANY admins document already exists and reports the count", async () => {
    h.savedDocs["admins/other_owner"] = { role: "brand_owner" };
    h.savedDocs["admins/other_staff"] = { role: "branch_staff" };

    const error = await runSeedFirstAdmin(db, argsFor(), {}).catch((err: unknown) => err);

    expect(error).toMatchObject({ code: "ADMINS_EXIST" });
    expect(String((error as Error).message)).toMatch(/2 admins document/);
    expect(h.writes).toHaveLength(0);
  });

  it("--force passes the pre-existing-admins check but still never overwrites the target", async () => {
    h.savedDocs["admins/other_owner"] = { role: "brand_owner" };
    const result = await runSeedFirstAdmin(
      db,
      argsFor({ force: true, apply: true }),
      { SEED_ADMIN_CONFIRM: "yes" }
    );

    expect(result.written).toBe(2);
    expect(h.savedDocs["admins/other_owner"]).toEqual({ role: "brand_owner" });

    h.savedDocs[`admins/${UID}`] = { role: "branch_staff" };
    const error = await runSeedFirstAdmin(
      db,
      argsFor({ force: true, apply: true }),
      { SEED_ADMIN_CONFIRM: "yes" }
    ).catch((err: unknown) => err);
    expect(error).toMatchObject({ code: "TARGET_EXISTS" });
    expect(h.savedDocs[`admins/${UID}`]).toEqual({ role: "branch_staff" });
  });

  it("reports every unknown outlet id and creates no branch or admin", async () => {
    writeOutlets(["b1", "b_missing", "b_other"]);
    const error = await runSeedFirstAdmin(db, argsFor(), {}).catch((err: unknown) => err);

    expect(error).toMatchObject({ code: "UNKNOWN_OUTLETS" });
    const message = String((error as Error).message);
    expect(message).toContain("b_missing");
    expect(message).toContain("b_other");
    expect(h.savedDocs["branches/b_missing"]).toBeUndefined();
    expect(h.savedDocs[`admins/${UID}`]).toBeUndefined();
    expect(h.writes).toHaveLength(0);
  });
});

describe("plan vs apply", () => {
  it("dry-run writes nothing and prints the full plan", async () => {
    const result = await runSeedFirstAdmin(db, argsFor(), {});

    expect(result.mode).toBe("plan");
    expect(result.written).toBe(0);
    expect(result.branchIds).toEqual(["b1", "b2"]);
    expect(result.writes.map((write) => write.path)).toEqual([
      `admins/${UID}`,
      `users/${UID}`,
    ]);
    expect(h.writes).toHaveLength(0);
    expect(h.savedDocs[`admins/${UID}`]).toBeUndefined();

    const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string);
    expect(printed.mode).toBe("plan");
    expect(printed.writes[0].fields.role).toBe("brand_owner");
    expect(printed.writes[0].fields.branchIds).toEqual(["b1", "b2"]);
    expect(JSON.stringify(printed)).not.toMatch(/password|secret|credential|bearer/i);
  });

  it("refuses --apply without the explicit confirm env", async () => {
    const error = await runSeedFirstAdmin(db, argsFor({ apply: true }), {}).catch(
      (err: unknown) => err
    );

    expect(error).toMatchObject({ code: "CONFIRM_REQUIRED" });
    expect(String((error as Error).message)).toMatch(/SEED_ADMIN_CONFIRM=yes/);
    expect(h.writes).toHaveLength(0);
  });

  it("apply writes exactly the expected admins and users documents", async () => {
    const result = await runSeedFirstAdmin(
      db,
      argsFor({ apply: true }),
      { SEED_ADMIN_CONFIRM: "yes" }
    );

    expect(result.mode).toBe("apply");
    expect(result.written).toBe(2);
    expect(h.writes.map((write) => write.path)).toEqual([
      `admins/${UID}`,
      `users/${UID}`,
    ]);
    expect(h.savedDocs[`admins/${UID}`]).toEqual({
      role: "brand_owner",
      branchIds: ["b1", "b2"],
      active: true,
      isBrandAdmin: true,
      email: EMAIL,
      phone: NORMALIZED_PHONE,
      createdAt: "TS",
      updatedAt: "TS",
    });
    expect(h.savedDocs[`users/${UID}`]).toEqual({
      role: "brand_owner",
      branchIds: ["b1", "b2"],
      isStaff: true,
      isBrandAdmin: true,
      active: true,
      email: EMAIL,
      phone: NORMALIZED_PHONE,
      createdAt: "TS",
      updatedAt: "TS",
    });
    expect(Object.keys(h.savedDocs).sort()).toEqual([
      "admins/owner_uid_1",
      "branches/b1",
      "branches/b2",
      "users/owner_uid_1",
    ]);
  });
});

describe("runtime acceptance", () => {
  it("the seeded shape passes the real requireRole brand-owner assertions", async () => {
    await runSeedFirstAdmin(db, argsFor({ apply: true }), {
      SEED_ADMIN_CONFIRM: "yes",
    });

    // No role claim in the token: the admins registry must supply the role and
    // the users doc must supply activation, exactly as rbac.* tests assert.
    const req: any = { user: { uid: UID, role: "customer", branchIds: [] } };
    const res = makeRes();
    const next = vi.fn();
    await requireRole(["branch_staff"])(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toMatchObject({
      uid: UID,
      role: "brand_owner",
      branchIds: ["b1", "b2"],
      isBrandAdmin: true,
    });
    expect(isBrandAdminClaim(req.user)).toBe(true);
    expect(() => assertBranchAccess(req.user, "b1")).not.toThrow();
    expect(() => assertBranchAccess(req.user, "b_unlisted_outlet")).not.toThrow();

    // Same suspension assertion as rbac.requireRole.behavior.test.ts.
    h.savedDocs[`users/${UID}`].active = false;
    const suspendedReq: any = { user: { uid: UID, role: "brand_owner" } };
    const suspendedRes = makeRes();
    const suspendedNext = vi.fn();
    await requireRole(["branch_staff"])(suspendedReq, suspendedRes, suspendedNext);
    expect(suspendedNext).not.toHaveBeenCalled();
    expect(suspendedRes.status).toHaveBeenCalledWith(403);
    expect(suspendedRes.body.code).toBe("ACCOUNT_SUSPENDED");
  });

  it("is wired into the npm scripts and documented for the release lane", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(__dirname, "../package.json"), "utf8")
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["backfill:seed-admin"]).toContain("seedFirstAdmin.js");
    expect(
      existsSync(resolve(__dirname, "../../scripts/backfill/README-SEED-ADMIN.md"))
    ).toBe(true);
  });
});
