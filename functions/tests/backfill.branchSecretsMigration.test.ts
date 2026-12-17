import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * SEC-11 migration (A3 finding 1): the one-off move of the branch POS/payment
 * identifiers into the brand-only `branch_secrets` (staging, or explicitly
 * confirmed production).
 *
 * These tests pin the four things a reviewer must be able to trust:
 *  - PLAN never writes (it must be safe to run against staging or prod first);
 *  - APPLY moves the four POS identifiers (including `petpoojaRestId`) and
 *    DROPS the retired Route account id, writing a receipt with removed VALUES;
 *  - ROLLBACK restores exactly what the receipt recorded into branch_secrets;
 *  - the target guard keeps production behind its separate explicit opt-in,
 *    and the CLI initialises a named app only after that guard passes.
 */
const { savedDocs, deleteSentinel, writes, mockDb, apps, initializeApp, firestoreFn } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writes: Array<{ path: string; data: any }> = [];
  const deleteSentinel = "FIELD_DELETED";

  const FieldValue = {
    serverTimestamp: () => "TS",
    delete: () => deleteSentinel,
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({ exists: path in savedDocs, data: () => savedDocs[path] }),
      set: async (data: any, opts?: any) => {
        writes.push({ path, data });
        const base = opts?.merge && savedDocs[path] ? { ...savedDocs[path] } : {};
        for (const [k, v] of Object.entries(data || {})) {
          if (v === deleteSentinel) delete base[k];
          else base[k] = v;
        }
        savedDocs[path] = base;
      },
      update: async (data: any) => {
        writes.push({ path, data });
        const base = { ...(savedDocs[path] || {}) };
        for (const [k, v] of Object.entries(data || {})) {
          if (v === deleteSentinel) delete base[k];
          else base[k] = v;
        }
        savedDocs[path] = base;
      },
    };
  };

  const collection = (col: string): any => {
    const build = (): any => ({
      doc: (id: string) => docRef(col, id),
      orderBy: () => build(),
      startAfter: () => build(),
      limit: () => build(),
      get: async () => ({
        docs: Object.keys(savedDocs)
          .filter((p) => p.startsWith(`${col}/`) && !p.slice(col.length + 1).includes("/"))
          .map((p) => ({ id: p.slice(col.length + 1), data: () => savedDocs[p], ref: docRef(col, p.slice(col.length + 1)) })),
      }),
    });
    return build();
  };

  const mockDb: any = { collection };
  const firestoreFn: any = vi.fn(() => mockDb);
  const apps: Array<{ name: string; options?: { projectId?: string } }> = [];
  const initializeApp: any = vi.fn((options: { projectId: string }, name: string) => {
    const app = { options, name };
    apps.push(app);
    return app;
  });
  return { savedDocs, deleteSentinel, writes, mockDb, apps, initializeApp, firestoreFn };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "TS", delete: () => deleteSentinel };
  const FieldPath = { documentId: () => "__name__" };
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  return {
    default: { firestore: firestoreFn, FieldValue, FieldPath, apps, initializeApp },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    apps,
    initializeApp,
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

// The mirror trigger's module reads `db` from here; point it at the same fake so
// the rollback test can run the REAL trigger logic against the REAL rollback.
vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
  messaging: { send: vi.fn(async () => "m") },
}));

import {
  MIGRATED_FIELDS,
  assertMigrationTarget,
  backfillAppName,
  cli,
  planBranchMigration,
  planBranchSecretsMigration,
  applyBranchSecretsMigration,
  rollbackBranchSecretsMigration,
} from "../../scripts/backfill/branchSecretsMigration";
import { mirrorAndStripBranchSecrets } from "../src/modules/branches/branchSecrets";

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writes.length = 0;
});

function tempReceiptPath(): string {
  return join(mkdtempSync(join(tmpdir(), "bs-receipt-")), "receipt.json");
}

function seedBranching(): void {
  savedDocs["branches/b_linked"] = {
    name: "Surat Adajan",
    city: "Surat",
    petpoojaStoreId: "PP_SURAT_01",
    petpoojaRestId: "rest_surat_01",
    petpooja: { appKey: "k", appSecret: "s", accessToken: "t" },
    restIDs: ["PP_SURAT_01"],
    razorpayAccountId: "acc_retired_1",
  };
  savedDocs["branches/b_unlinked"] = { name: "Vadodara", city: "Vadodara" };
  savedDocs["branches/b_empty_binding"] = { name: "Nadiad", petpoojaStoreId: "" };
}

describe("planBranchMigration (pure)", () => {
  beforeEach(seedBranching);

  it("moves the four POS fields and drops the retired Route account id", () => {
    expect(MIGRATED_FIELDS).toContain("petpoojaRestId");
    const plan = planBranchMigration("b_linked", savedDocs["branches/b_linked"]);
    expect(plan.action).toBe("move");
    expect(plan.secret).toEqual({
      branchId: "b_linked",
      petpoojaStoreId: "PP_SURAT_01",
      petpoojaRestId: "rest_surat_01",
      petpooja: { appKey: "k", appSecret: "s", accessToken: "t" },
      restIDs: ["PP_SURAT_01"],
    });
    expect(plan.secret.razorpayAccountId).toBeUndefined();
    expect(plan.removedFields.sort()).toEqual([
      "petpooja",
      "petpoojaRestId",
      "petpoojaStoreId",
      "razorpayAccountId",
      "restIDs",
    ]);
    expect(plan.droppedFields).toEqual(["razorpayAccountId"]);
  });

  it("plans a branch that carries only petpoojaRestId as a move", () => {
    const plan = planBranchMigration("b_rest_only", {
      name: "Rest-id only",
      petpoojaRestId: "rest_only_01",
    });
    expect(plan.action).toBe("move");
    expect(plan.secret).toEqual({ branchId: "b_rest_only", petpoojaRestId: "rest_only_01" });
    expect(plan.removedFields).toEqual(["petpoojaRestId"]);
    expect(plan.droppedFields).toEqual([]);
  });

  it("skips a branch that carries none of the keys", () => {
    const plan = planBranchMigration("b_unlinked", savedDocs["branches/b_unlinked"]);
    expect(plan).toMatchObject({ action: "skip", removedFields: [], droppedFields: [] });
  });

  it("still drops the retired key when it is the only thing present", () => {
    const plan = planBranchMigration("b_route_only", { name: "x", razorpayAccountId: "acc_1" });
    expect(plan.action).toBe("move");
    expect(plan.secret).toEqual({});
    expect(plan.removedFields).toEqual(["razorpayAccountId"]);
  });
});

describe("PLAN mode is read-only", () => {
  it("reports what would change and writes nothing", async () => {
    seedBranching();
    const result = await planBranchSecretsMigration(mockDb);
    expect(result.mode).toBe("plan");
    expect(result.scanned).toBe(3);
    expect(result.planned).toBe(2);
    expect(result.written).toBe(0);
    expect(writes).toHaveLength(0);
    expect(savedDocs["branch_secrets/b_linked"]).toBeUndefined();
    expect(savedDocs["branches/b_linked"].petpoojaStoreId).toBe("PP_SURAT_01");
  });
});

describe("APPLY mode", () => {
  it("writes the secret, strips the branch and records the removed VALUES", async () => {
    seedBranching();
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);
    expect(applied.written).toBe(2);

    const secret = savedDocs["branch_secrets/b_linked"];
    expect(secret.petpoojaStoreId).toBe("PP_SURAT_01");
    expect(secret.petpoojaRestId).toBe("rest_surat_01");
    expect(secret.razorpayAccountId).toBeUndefined();

    const branch = savedDocs["branches/b_linked"];
    expect(branch.petpoojaStoreId).toBeUndefined();
    expect(branch.petpoojaRestId).toBeUndefined();
    expect(branch.petpooja).toBeUndefined();
    expect(branch.restIDs).toBeUndefined();
    expect(branch.razorpayAccountId).toBeUndefined();
    expect(branch.name).toBe("Surat Adajan");
    expect(branch.city).toBe("Surat");

    const receipt = applied.receipt.find((r) => r.branchId === "b_linked")!;
    expect(receipt.removed.petpoojaStoreId).toBe("PP_SURAT_01");
    expect(receipt.removed.petpoojaRestId).toBe("rest_surat_01");
    expect(receipt.removed.razorpayAccountId).toBe("acc_retired_1");
  });

  it("is idempotent: a second plan finds nothing left to move", async () => {
    seedBranching();
    const first = await planBranchSecretsMigration(mockDb);
    await applyBranchSecretsMigration(mockDb, first.entries);
    const second = await planBranchSecretsMigration(mockDb);
    expect(second.planned).toBe(0);
  });

  it("copies finite numeric outlet ids as strings and strips them", async () => {
    const pure = planBranchMigration("b_num", { petpoojaStoreId: 135148, petpoojaRestId: 246810 });
    expect(pure.secret).toEqual({ branchId: "b_num", petpoojaStoreId: "135148", petpoojaRestId: "246810" });

    savedDocs["branches/b_num"] = { name: "Numeric", petpoojaStoreId: 135148, petpoojaRestId: 246810 };
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);
    expect(applied.written).toBe(1);
    expect(savedDocs["branch_secrets/b_num"].petpoojaStoreId).toBe("135148");
    expect(savedDocs["branch_secrets/b_num"].petpoojaRestId).toBe("246810");
    expect(savedDocs["branches/b_num"].petpoojaStoreId).toBeUndefined();
    expect(savedDocs["branches/b_num"].petpoojaRestId).toBeUndefined();
  });

  it("derives the secret from FRESH branch data, not the plan-time secret (rotation)", async () => {
    savedDocs["branches/b_rot"] = {
      name: "Rotating",
      petpoojaStoreId: "OLD_STORE",
      petpooja: { accessToken: "OLD_TOK" },
    };
    const planned = await planBranchSecretsMigration(mockDb);
    expect(planned.entries[0].secret.petpoojaStoreId).toBe("OLD_STORE");

    // The outlet rotates its credential between PLAN and APPLY.
    savedDocs["branches/b_rot"] = {
      name: "Rotating",
      petpoojaStoreId: "NEW_STORE",
      petpooja: { accessToken: "NEW_TOK" },
    };
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);
    expect(applied.written).toBe(1);
    expect(savedDocs["branch_secrets/b_rot"].petpoojaStoreId).toBe("NEW_STORE");
    expect(savedDocs["branch_secrets/b_rot"].petpooja).toEqual({ accessToken: "NEW_TOK" });
    expect(savedDocs["branches/b_rot"].petpoojaStoreId).toBeUndefined();
    const receipt = applied.receipt.find((r) => r.branchId === "b_rot")!;
    expect(receipt.removed.petpoojaStoreId).toBe("NEW_STORE");
    expect(receipt.secret.petpoojaStoreId).toBe("NEW_STORE");
    expect(receipt.secretBefore).toBeNull();
  });

  it("refuses a branch whose existing secret field conflicts (skip + census, no strip)", async () => {
    const receiptPath = tempReceiptPath();
    savedDocs["branches/b_conf"] = { name: "Conflicting", petpoojaStoreId: "NEW_STORE" };
    savedDocs["branch_secrets/b_conf"] = { petpoojaStoreId: "EXISTING_STORE" };
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.skipped).toBe(1);
    expect(applied.census).toEqual({ conflicting_existing_secret: 1 });
    expect(savedDocs["branches/b_conf"].petpoojaStoreId).toBe("NEW_STORE");
    expect(savedDocs["branch_secrets/b_conf"].petpoojaStoreId).toBe("EXISTING_STORE");
    // The receipt was flushed before any mutation and holds no entry for the
    // refused branch, so a rollback cannot clobber the existing binding.
    expect(existsSync(receiptPath)).toBe(true);
    const receiptFile = JSON.parse(readFileSync(receiptPath, "utf8"));
    expect(receiptFile.receipt).toEqual([]);
    expect(receiptFile.census).toEqual({ conflicting_existing_secret: 1 });
    rmSync(receiptPath, { force: true });
  });

  it("flushes the receipt before the first mutation and rolls back after a mid-loop failure", async () => {
    const receiptPath = tempReceiptPath();
    savedDocs["branches/b_ok"] = { name: "Ok", petpoojaStoreId: "OK1" };
    savedDocs["branches/b_fail"] = {
      name: "Fail",
      petpoojaStoreId: "FAIL1",
      petpooja: { accessToken: "tok_fail" },
    };
    const planned = await planBranchSecretsMigration(mockDb);

    // Inject a failure on b_fail's strip, recording whether the receipt was
    // already on disk at the moment of the first failing mutation.
    const originalCollection = mockDb.collection;
    let receiptReadyAtFailure: boolean | undefined;
    mockDb.collection = (col: string) => {
      const base = originalCollection(col);
      if (col !== "branches") return base;
      const origDoc = base.doc;
      return {
        ...base,
        doc: (id: string) => {
          const ref = origDoc(id);
          if (id !== "b_fail") return ref;
          return {
            ...ref,
            update: async () => {
              receiptReadyAtFailure = existsSync(receiptPath);
              throw new Error("injected branch update failure");
            },
          };
        },
      };
    };
    try {
      await expect(
        applyBranchSecretsMigration(mockDb, planned.entries, receiptPath)
      ).rejects.toThrow("injected branch update failure");
    } finally {
      mockDb.collection = originalCollection;
    }
    expect(receiptReadyAtFailure).toBe(true);

    // Partial state: b_ok fully applied; b_fail's secret written, branch not stripped.
    expect(savedDocs["branches/b_ok"].petpoojaStoreId).toBeUndefined();
    expect(savedDocs["branch_secrets/b_ok"].petpoojaStoreId).toBe("OK1");
    expect(savedDocs["branches/b_fail"].petpoojaStoreId).toBe("FAIL1");
    expect(savedDocs["branch_secrets/b_fail"].petpoojaStoreId).toBe("FAIL1");

    // The flushed receipt already carries BOTH branches — including the
    // failed one's removed VALUES — so rollback is possible.
    const receiptFile = JSON.parse(readFileSync(receiptPath, "utf8"));
    expect(receiptFile.receipt.map((r: any) => r.branchId)).toEqual(["b_ok", "b_fail"]);
    const failEntry = receiptFile.receipt.find((r: any) => r.branchId === "b_fail");
    expect(failEntry.removed.petpoojaStoreId).toBe("FAIL1");
    expect(failEntry.secretBefore).toBeNull();
    expect(failEntry.applied).toBeUndefined();
    expect(receiptFile.receipt.find((r: any) => r.branchId === "b_ok").applied).toBe(true);

    const reverted = await rollbackBranchSecretsMigration(mockDb, receiptFile);
    expect(reverted).toBe(2);
    expect(savedDocs["branch_secrets/b_fail"].petpoojaStoreId).toBe("FAIL1");
    expect(savedDocs["branch_secrets/b_fail"].petpooja).toEqual({ accessToken: "tok_fail" });
    rmSync(receiptPath, { force: true });
  });
});

describe("ROLLBACK mode", () => {
  /**
   * Runs the REAL mirror trigger (`onBranchWrittenSecretsMirror` ->
   * `mirrorAndStripBranchSecrets`) the way the platform would after a write to
   * `branches/{id}`: it sees the document as it now stands and does its
   * mirror+strip. Used to prove the rollback survives the safety net.
   */
  async function fireBranchWriteTrigger(branchId: string) {
    const current = savedDocs[`branches/${branchId}`];
    return mirrorAndStripBranchSecrets(branchId, null, current ? { ...current } : null);
  }

  it("restores the receipt values into branch_secrets and leaves the branch stripped", async () => {
    seedBranching();
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);

    // Between APPLY and the rollback the outlet rotated its token in the
    // canonical doc — the state a rollback has to reason about, because the
    // receipt's values are the OLD ones.
    savedDocs["branch_secrets/b_linked"] = {
      ...savedDocs["branch_secrets/b_linked"],
      petpooja: { appKey: "k", appSecret: "s", accessToken: "ROTATED" },
    };

    const reverted = await rollbackBranchSecretsMigration(mockDb, applied);
    expect(reverted).toBe(2);

    // The moved fields are back where the backend reads them, exactly as the
    // receipt recorded them.
    const secret = savedDocs["branch_secrets/b_linked"];
    expect(secret.petpoojaStoreId).toBe("PP_SURAT_01");
    expect(secret.petpoojaRestId).toBe("rest_surat_01");
    expect(secret.restIDs).toEqual(["PP_SURAT_01"]);
    expect(secret.petpooja).toEqual({ appKey: "k", appSecret: "s", accessToken: "t" });
    expect(secret.razorpayAccountId).toBeUndefined();

    // ...and the world-readable branch document stays stripped. This is the
    // whole point of SEC-11: no identifier may reappear under `isStaff()`.
    const branch = savedDocs["branches/b_linked"];
    for (const key of [
      "petpooja",
      "petpoojaStoreId",
      "petpoojaRestId",
      "restIDs",
      "razorpayAccountId",
    ]) {
      expect(branch[key]).toBeUndefined();
    }
    expect(branch.name).toBe("Surat Adajan");
  });

  it("never writes the secrets onto the branch document", async () => {
    seedBranching();
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);
    writes.length = 0;

    await rollbackBranchSecretsMigration(mockDb, applied);

    // Only `branch_secrets` writes: a `branches` write would hand the values to
    // the mirror trigger, which re-strips them — the rollback would report
    // success while exposing the identifiers for one hop and mutating the
    // canonical copy from a stale receipt.
    expect(writes.map((w) => w.path)).toEqual([
      "branch_secrets/b_linked",
      "branch_secrets/b_empty_binding",
    ]);
  });

  it("survives the mirror trigger firing after the rollback", async () => {
    seedBranching();
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);
    await rollbackBranchSecretsMigration(mockDb, applied);

    const result = await fireBranchWriteTrigger("b_linked");

    // Nothing to mirror (the branch carries no secret keys) and nothing to
    // strip, so the restored canonical values are untouched.
    expect(result.mirrored).toEqual([]);
    expect(result.stripped).toEqual([]);
    expect(savedDocs["branch_secrets/b_linked"].petpooja).toEqual({
      appKey: "k",
      appSecret: "s",
      accessToken: "t",
    });
    expect(savedDocs["branches/b_linked"].petpoojaStoreId).toBeUndefined();
  });

  it("keeps the canonical doc as the single source after the trigger pass", async () => {
    seedBranching();
    const planned = await planBranchSecretsMigration(mockDb);
    const applied = await applyBranchSecretsMigration(mockDb, planned.entries);
    await rollbackBranchSecretsMigration(mockDb, applied);

    // A second rollback (a re-run after a partial failure) is idempotent and
    // still leaves the branch clean.
    const again = await rollbackBranchSecretsMigration(mockDb, applied);
    expect(again).toBe(2);
    await fireBranchWriteTrigger("b_linked");
    expect(savedDocs["branch_secrets/b_linked"].petpoojaStoreId).toBe("PP_SURAT_01");
    expect(savedDocs["branches/b_linked"].petpoojaStoreId).toBeUndefined();
  });
});

describe("target guard", () => {
  it("keeps staging behaviour unchanged", () => {
    expect(
      assertMigrationTarget({
        BACKFIRE_PROJECT: "burgonomics-7faa8",
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).toBe("staging");
  });

  it("still refuses staging without its original confirmation", () => {
    expect(() => assertMigrationTarget({ BACKFIRE_PROJECT: "burgonomics-7faa8" })).toThrow(
      /STAGING_BACKFILL_CONFIRM=yes/
    );
  });

  it("refuses production without the extra confirm and accepts it with it", () => {
    expect(() =>
      assertMigrationTarget({
        BACKFIRE_PROJECT: "burgonomics-prod",
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).toThrow(/BACKFILL_PROD_CONFIRM=yes/);
    expect(
      assertMigrationTarget({
        BACKFIRE_PROJECT: "burgonomics-prod",
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).toBe("production");
  });

  it("refuses any project other than the two reviewed targets", () => {
    expect(() =>
      assertMigrationTarget({
        BACKFIRE_PROJECT: "another-project",
        STAGING_BACKFILL_CONFIRM: "yes",
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
    expect(() => assertMigrationTarget({})).toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
  });
});

describe("CLI app initialization", () => {
  it("initialises a named app for the validated project before using Firestore", async () => {
    apps.length = 0;
    initializeApp.mockClear();
    firestoreFn.mockClear();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cli({
        BACKFIRE_PROJECT: "burgonomics-prod",
        BACKFILL_PROD_CONFIRM: "yes",
        BACKFILL_MODE: "plan",
      });
    } finally {
      log.mockRestore();
    }

    expect(initializeApp).toHaveBeenCalledTimes(1);
    expect(initializeApp).toHaveBeenCalledWith(
      { projectId: "burgonomics-prod" },
      backfillAppName("burgonomics-prod")
    );
    expect(firestoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ name: backfillAppName("burgonomics-prod") })
    );
  });

  it("refuses an unvalidated project before initialising an app or Firestore", async () => {
    apps.length = 0;
    initializeApp.mockClear();
    firestoreFn.mockClear();

    await expect(
      cli({ BACKFIRE_PROJECT: "burgonomics-prod", BACKFILL_MODE: "plan" })
    ).rejects.toThrow(/BACKFILL_PROD_CONFIRM=yes/);
    expect(initializeApp).not.toHaveBeenCalled();
    expect(firestoreFn).not.toHaveBeenCalled();
  });
});

describe("npm entry point", () => {
  it("wires backfill:branch-secrets to the existing migration source", () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8"));
    const script = String(pkg.scripts?.["backfill:branch-secrets"] || "");
    expect(script).toContain("tsc -p ../scripts/backfill/tsconfig.json");
    // Cross-platform: the old `set "NODE_PATH=node_modules" && ...` was
    // cmd.exe-only and broke on macOS/Linux/Git Bash. The portable launcher
    // (scripts/backfill/run.mjs) sets NODE_PATH with path.delimiter.
    expect(script).toContain("node ../scripts/backfill/run.mjs branchSecretsMigration.js");
    expect(script).not.toContain('set "NODE_PATH');
    expect(script).not.toContain("scripts/backfill/dist/");
    expect(
      existsSync(resolve(__dirname, "../../scripts/backfill/branchSecretsMigration.ts"))
    ).toBe(true);
  });
});
