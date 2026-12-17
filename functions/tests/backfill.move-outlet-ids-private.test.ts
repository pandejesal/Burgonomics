import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Backfill plan/apply/rollback with a local Firestore double and a temp receipt. */

const DELETE = "__FIELDVALUE_DELETE__";
const harness = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const writes: Array<{ path: string; data: any; options?: any; receiptReady?: boolean }> = [];
  let receiptPath = "";
  const db: any = {
    collection: (collection: string) => ({
      orderBy: () => ({
        limit: () => ({
          startAfter: () => ({
            get: async () => snapshot(collection),
          }),
          get: async () => snapshot(collection),
        }),
      }),
      doc: (id: string) => ({
        get: async () => {
          const key = `${collection}/${id}`;
          return { exists: key in docs, data: () => (docs[key] ? { ...docs[key] } : undefined) };
        },
        set: async (data: any, options?: any) => {
          const key = `${collection}/${id}`;
          writes.push({
            path: key, data, options,
            receiptReady: receiptPath ? fs.existsSync(receiptPath) : undefined,
          });
          const next = { ...(docs[key] || {}) };
          for (const [field, value] of Object.entries(data || {})) {
            if (value === DELETE) delete next[field]; else next[field] = value;
          }
          docs[key] = next;
        },
        update: async (patch: any) => {
          const key = `${collection}/${id}`;
          writes.push({
            path: key, data: patch,
            receiptReady: receiptPath ? fs.existsSync(receiptPath) : undefined,
          });
          const next = { ...(docs[key] || {}) };
          for (const [field, value] of Object.entries(patch)) {
            if (value === DELETE) delete next[field]; else next[field] = value;
          }
          docs[key] = next;
        },
      }),
    }),
  };
  function snapshot(collection: string) {
    return {
      docs: Object.keys(docs)
        .filter((key) => key.startsWith(`${collection}/`))
        .map((key) => ({
          id: key.slice(collection.length + 1),
          data: () => ({ ...docs[key] }),
        })),
    };
  }
  const firestoreFn: any = vi.fn(() => db);
  const apps: Array<{ name: string; options?: { projectId?: string } }> = [];
  const initializeApp: any = vi.fn((options: { projectId: string }, name: string) => {
    const app = { options, name };
    apps.push(app);
    return app;
  });
  return {
    docs, writes, db, firestoreFn, apps, initializeApp,
    setReceiptPath: (value: string) => { receiptPath = value; },
  };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { delete: () => DELETE, serverTimestamp: () => "MOCK_TS" };
  const firestoreFn = harness.firestoreFn;
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = { documentId: () => "DOC_ID" };
  return {
    default: {
      firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
      initializeApp: harness.initializeApp, apps: harness.apps,
    },
    firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
    initializeApp: harness.initializeApp, apps: harness.apps,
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

import {
  PRODUCTION_PROJECT,
  STAGING_PROJECT,
  applyMoveOutletIdsPrivate,
  assertOutletIdsTarget,
  cli,
  initialiseOutletIdsApp,
  outletIdsAppName,
  parseCliArgs,
  planMoveOutletIdsPrivate,
  planOutletIdMove,
  rollbackMoveOutletIdsPrivate,
} from "../../scripts/backfill/moveOutletIdsPrivate";

const receiptPath = path.join(os.tmpdir(), `outlet-ids-receipt-${process.pid}.json`);

beforeEach(() => {
  for (const key of Object.keys(harness.docs)) delete harness.docs[key];
  harness.writes.length = 0;
  harness.setReceiptPath(receiptPath);
  if (fs.existsSync(receiptPath)) fs.unlinkSync(receiptPath);
});
afterEach(() => {
  if (fs.existsSync(receiptPath)) fs.unlinkSync(receiptPath);
  harness.setReceiptPath("");
});

function seed(storeId: string, collection: "stores" | "admin_stores", data: any): void {
  harness.docs[`${collection}/${storeId}`] = data;
}

/**
 * Simulates an external rotation landing AFTER apply's snapshot captured the
 * source doc but BEFORE its apply-time re-read: the first snapshot `data()`
 * still returns the copied before-image, then `mutate()` runs.
 */
function rotateAfterSnapshot(
  collection: string,
  storeId: string,
  mutate: () => void
): () => void {
  const original = harness.db.collection;
  let captures = 0;
  harness.db.collection = (col: string) => {
    const base = original(col);
    if (col !== collection) return base;
    const origDoc = base.doc;
    return {
      ...base,
      doc: (id: string) => {
        const ref = origDoc(id);
        if (id !== storeId) return ref;
        return {
          ...ref,
          get: async () => {
            const snap = await ref.get();
            return {
              ...snap,
              data: () => {
                const data = snap.data();
                captures += 1;
                if (captures === 1) mutate();
                return data;
              },
            };
          },
        };
      },
    };
  };
  return () => {
    harness.db.collection = original;
  };
}

describe("plan", () => {
  it("records field NAMES only — never the moved values", () => {
    expect(
      planOutletIdMove("stores", "s1", { petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH" })
    ).toEqual({ collection: "stores", storeId: "s1", fields: ["petpoojaRestId", "partnerBranchId"] });
    expect(JSON.stringify(planOutletIdMove("stores", "s1", { petpoojaRestId: "x" }))).not.toContain("x");
  });

  it("does not plan empty or non-numeric values that apply would not copy", () => {
    expect(
      planOutletIdMove("stores", "blank", { partnerBranchId: "", petpoojaRestId: " " }).fields
    ).toEqual([]);
    expect(
      planOutletIdMove("stores", "wrong-type", { partnerBranchId: true }).fields
    ).toEqual([]);
    expect(
      planOutletIdMove("stores", "wrong-type", { partnerBranchId: { id: "b1" } }).fields
    ).toEqual([]);
    expect(
      planOutletIdMove("stores", "non-finite", { petpoojaRestId: Number.POSITIVE_INFINITY }).fields
    ).toEqual([]);
  });

  it("plans finite numeric ids (stringified by the shared normalisation)", () => {
    expect(
      planOutletIdMove("stores", "numeric", { petpoojaRestId: 135148, partnerBranchId: 998877 }).fields
    ).toEqual(["petpoojaRestId", "partnerBranchId"]);
  });

  it("scans BOTH collections and skips already-clean docs", async () => {
    seed("s1", "stores", { petpoojaRestId: "r1", partnerBranchId: "b1" });
    seed("s2", "admin_stores", { partnerBranchId: "b2" });
    seed("s3", "admin_stores", { name: "already migrated" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    expect(planned.scanned).toBe(3);
    expect(planned.planned).toBe(2);
    expect(planned.skipped).toBe(1);
    expect(planned.entries.map((entry) => `${entry.collection}/${entry.storeId}`)).toEqual([
      "stores/s1", "admin_stores/s2",
    ]);
    expect(harness.writes).toEqual([]);
  });
});

describe("apply", () => {
  it("saves the full doc, writes private copies, THEN deletes public fields", async () => {
    const before = {
      name: "Kitchen", petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH",
      isOpen: true, pricing: { gstRate: 5 },
    };
    seed("s1", "stores", before);
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);

    expect(applied.written).toBe(1);
    expect(harness.docs["stores/s1"]).toEqual({ name: "Kitchen", isOpen: true, pricing: { gstRate: 5 } });
    expect(harness.docs["admin_stores_private/s1"]).toEqual({
      petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH",
    });
    // Both outlet fields (#4a): outbound needs `petpoojaStoreId`, inbound
    // reverse lookup matches `petpoojaRestId` — one canonical binding.
    expect(harness.docs["branch_secrets/SECRET_BRANCH"]).toEqual({
      petpoojaRestId: "SECRET_REST", petpoojaStoreId: "SECRET_REST",
    });

    const privateWrite = harness.writes.find((w) => w.path === "admin_stores_private/s1");
    const secretWrite = harness.writes.find((w) => w.path === "branch_secrets/SECRET_BRANCH");
    const deleteWrite = harness.writes.find((w) => w.path === "stores/s1");
    expect(privateWrite?.receiptReady).toBe(true);
    expect(secretWrite?.receiptReady).toBe(true);
    expect(deleteWrite?.data).toEqual({ petpoojaRestId: DELETE, partnerBranchId: DELETE });
    expect(privateWrite!.options).toEqual({ merge: true });

    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(receipt.receipt[0].before).toEqual(before);
    expect(receipt.receipt[0].applied).toBe(true);
  });

  it("only writes branch_secrets when BOTH ids exist", async () => {
    seed("s2", "admin_stores", { petpoojaRestId: "only_rest" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(harness.docs["admin_stores_private/s2"]).toEqual({ petpoojaRestId: "only_rest" });
    expect(harness.docs).not.toHaveProperty("branch_secrets/only_rest");
  });

  it("refuses apply without a receipt path", async () => {
    seed("s3", "stores", { partnerBranchId: "b3" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await expect(applyMoveOutletIdsPrivate(harness.db, planned.entries, "")).rejects.toThrow(/receipt/);
  });

  it("copies finite numeric ids as strings and strips them", async () => {
    seed("s_num", "stores", { petpoojaRestId: 135148, partnerBranchId: 998877 });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(applied.written).toBe(1);
    expect(harness.docs["stores/s_num"]).toEqual({});
    expect(harness.docs["admin_stores_private/s_num"]).toEqual({
      petpoojaRestId: "135148", partnerBranchId: "998877",
    });
    expect(harness.docs["branch_secrets/998877"]).toEqual({
      petpoojaRestId: "135148", petpoojaStoreId: "135148",
    });
  });

  it("skips a doc whose moved field rotated after the snapshot (staleness)", async () => {
    seed("s1", "stores", { petpoojaRestId: "OLD_REST", partnerBranchId: "b1" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const restore = rotateAfterSnapshot("stores", "s1", () => {
      harness.docs["stores/s1"].petpoojaRestId = "NEW_REST";
    });
    let applied: Awaited<ReturnType<typeof applyMoveOutletIdsPrivate>>;
    try {
      applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    } finally {
      restore();
    }
    expect(applied!.written).toBe(0);
    expect(applied!.skipped).toBe(1);
    expect(applied!.census).toEqual({ stale_source: 1 });
    // The rotated (fresh) value is left exactly as the external writer put it.
    expect(harness.docs["stores/s1"]).toEqual({ petpoojaRestId: "NEW_REST", partnerBranchId: "b1" });
    expect(harness.docs["admin_stores_private/s1"]).toBeUndefined();
    expect(harness.docs["branch_secrets/b1"]).toBeUndefined();
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(receipt.receipt[0].skippedReason).toBe("stale_source");
    expect(receipt.receipt[0].applied).toBeUndefined();
    expect(receipt.receipt[0].branchSecretBefore).toBeNull();
  });

  it("refuses to overwrite a foreign same-branch binding", async () => {
    seed("s1", "stores", { petpoojaRestId: "R1", partnerBranchId: "B1" });
    harness.docs["branch_secrets/B1"] = { petpoojaRestId: "OTHER_REST", petpoojaStoreId: "OTHER_REST" };
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.census).toEqual({ branch_secret_foreign_binding: 1 });
    expect(harness.docs["stores/s1"]).toEqual({ petpoojaRestId: "R1", partnerBranchId: "B1" });
    expect(harness.docs["admin_stores_private/s1"]).toBeUndefined();
    expect(harness.docs["branch_secrets/B1"]).toEqual({
      petpoojaRestId: "OTHER_REST", petpoojaStoreId: "OTHER_REST",
    });
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(receipt.receipt[0].branchSecretBefore).toEqual({
      petpoojaRestId: "OTHER_REST", petpoojaStoreId: "OTHER_REST",
    });
  });

  it("refuses when another branch already carries the restId in either field", async () => {
    seed("s1", "stores", { petpoojaRestId: "R1", partnerBranchId: "B1" });
    harness.docs["branch_secrets/B_OTHER"] = { petpoojaStoreId: "R1" };
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.census).toEqual({ branch_secret_uniqueness_conflict: 1 });
    expect(harness.docs["stores/s1"]).toEqual({ petpoojaRestId: "R1", partnerBranchId: "B1" });
    expect(harness.docs["admin_stores_private/s1"]).toBeUndefined();
    expect(harness.docs["branch_secrets/B1"]).toBeUndefined();
  });

  it("detects divergent values for one storeId across stores/admin_stores (no last-wins)", async () => {
    seed("same", "stores", { petpoojaRestId: "R1", partnerBranchId: "B1" });
    seed("same", "admin_stores", { petpoojaRestId: "R2", partnerBranchId: "B1" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.skipped).toBe(2);
    expect(applied.census).toEqual({ divergent_store_id: 2 });
    expect(harness.docs["stores/same"]).toEqual({ petpoojaRestId: "R1", partnerBranchId: "B1" });
    expect(harness.docs["admin_stores/same"]).toEqual({ petpoojaRestId: "R2", partnerBranchId: "B1" });
    expect(harness.docs["admin_stores_private/same"]).toBeUndefined();
    expect(harness.docs["branch_secrets/B1"]).toBeUndefined();
  });
});

describe("rollback", () => {
  it("restores ONLY the two moved fields from the full saved document", async () => {
    seed("s1", "stores", {
      name: "Kitchen", petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH", isOpen: true,
    });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    // A legitimate edit after the apply must survive a rollback.
    harness.docs["stores/s1"].isOpen = false;
    harness.writes.length = 0;

    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(await rollbackMoveOutletIdsPrivate(harness.db, receipt)).toBe(1);
    expect(harness.docs["stores/s1"]).toEqual({
      name: "Kitchen", petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH", isOpen: false,
    });
  });

  it("restores the branch_secrets before-image, clearing fields the run created", async () => {
    seed("s1", "stores", { petpoojaRestId: "R1", partnerBranchId: "B1" });
    // Only one outlet field existed before the run; apply adds the canonical twin.
    harness.docs["branch_secrets/B1"] = { petpoojaRestId: "R1" };
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(harness.docs["branch_secrets/B1"]).toEqual({ petpoojaRestId: "R1", petpoojaStoreId: "R1" });

    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(receipt.receipt[0].branchSecretBefore).toEqual({ petpoojaRestId: "R1" });
    expect(await rollbackMoveOutletIdsPrivate(harness.db, receipt)).toBe(1);
    expect(harness.docs["branch_secrets/B1"]).toEqual({ petpoojaRestId: "R1" });
    expect(harness.docs["stores/s1"]).toEqual({ petpoojaRestId: "R1", partnerBranchId: "B1" });
  });

  it("clears both branch_secrets fields on rollback when none existed before", async () => {
    seed("s1", "stores", { petpoojaRestId: "R1", partnerBranchId: "B1" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(harness.docs["branch_secrets/B1"]).toEqual({ petpoojaRestId: "R1", petpoojaStoreId: "R1" });

    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(receipt.receipt[0].branchSecretBefore).toBeNull();
    expect(await rollbackMoveOutletIdsPrivate(harness.db, receipt)).toBe(1);
    expect(harness.docs["branch_secrets/B1"]).toEqual({});
  });
});

describe("cli", () => {
  it("defaults to plan and parses --apply / --rollback <file>", () => {
    expect(parseCliArgs(["node", "script"])).toEqual({ mode: "plan", receiptPath: undefined, rollbackPath: undefined });
    expect(parseCliArgs(["node", "script", "--apply", "--receipt", "r.json"])).toEqual({
      mode: "apply", receiptPath: "r.json", rollbackPath: undefined,
    });
    expect(parseCliArgs(["node", "script", "--rollback", "r.json"])).toEqual({
      mode: "rollback", receiptPath: undefined, rollbackPath: "r.json",
    });
    expect(() => parseCliArgs(["node", "script", "--rollback"])).toThrow(/--rollback needs/);
  });
});

describe("target guard", () => {
  it("keeps staging behaviour unchanged", () => {
    expect(
      assertOutletIdsTarget({
        BACKFIRE_PROJECT: STAGING_PROJECT,
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).toBe("staging");
  });

  it("refuses staging without its original confirmation", () => {
    expect(() => assertOutletIdsTarget({ BACKFIRE_PROJECT: STAGING_PROJECT })).toThrow(
      /STAGING_BACKFILL_CONFIRM=yes/
    );
  });

  it("refuses production without the extra confirm and accepts it with it", () => {
    expect(() =>
      assertOutletIdsTarget({
        BACKFIRE_PROJECT: PRODUCTION_PROJECT,
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).toThrow(/BACKFILL_PROD_CONFIRM=yes/);
    expect(
      assertOutletIdsTarget({
        BACKFIRE_PROJECT: PRODUCTION_PROJECT,
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).toBe("production");
  });

  it("refuses any project other than the two reviewed targets", () => {
    expect(() =>
      assertOutletIdsTarget({
        BACKFIRE_PROJECT: "another-project",
        STAGING_BACKFILL_CONFIRM: "yes",
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
    expect(() => assertOutletIdsTarget({})).toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
  });
});

describe("CLI app initialization", () => {
  function resetAppMocks(): void {
    harness.apps.length = 0;
    harness.initializeApp.mockClear();
    harness.firestoreFn.mockClear();
  }

  async function silentPlan(env: NodeJS.ProcessEnv): Promise<any> {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cli(["node", "script"], env);
      return log.mock.calls.length > 0 ? JSON.parse(String(log.mock.calls[0][0])) : undefined;
    } finally {
      log.mockRestore();
    }
  }

  it("initialises exactly one named app for the validated project and reads through it", async () => {
    resetAppMocks();
    await silentPlan({ BACKFIRE_PROJECT: PRODUCTION_PROJECT, BACKFILL_PROD_CONFIRM: "yes" });

    expect(harness.initializeApp).toHaveBeenCalledTimes(1);
    expect(harness.initializeApp).toHaveBeenCalledWith(
      { projectId: PRODUCTION_PROJECT },
      outletIdsAppName(PRODUCTION_PROJECT)
    );
    expect(harness.firestoreFn).toHaveBeenCalledTimes(1);
    expect(harness.firestoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ name: outletIdsAppName(PRODUCTION_PROJECT) })
    );
  });

  it("reuses a matching named app instead of creating a second one", async () => {
    resetAppMocks();
    harness.apps.push({
      name: outletIdsAppName(STAGING_PROJECT),
      options: { projectId: STAGING_PROJECT },
    });
    await silentPlan({ BACKFIRE_PROJECT: STAGING_PROJECT, STAGING_BACKFILL_CONFIRM: "yes" });

    expect(harness.initializeApp).not.toHaveBeenCalled();
    expect(harness.firestoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ name: outletIdsAppName(STAGING_PROJECT) })
    );
  });

  it("refuses a same-named app without a proven project id before using Firestore", async () => {
    resetAppMocks();
    harness.apps.push({ name: outletIdsAppName(STAGING_PROJECT), options: {} });

    expect(() => initialiseOutletIdsApp("staging")).toThrow(
      `Refusing: named app ${outletIdsAppName(STAGING_PROJECT)} does not match ${STAGING_PROJECT}`
    );
    await expect(
      cli(["node", "script"], {
        BACKFIRE_PROJECT: STAGING_PROJECT,
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).rejects.toThrow(/does not match/);
    expect(harness.firestoreFn).not.toHaveBeenCalled();
    expect(harness.initializeApp).not.toHaveBeenCalled();
  });

  it("refuses an unknown project before creating an app or Firestore client", async () => {
    resetAppMocks();
    await expect(
      cli(["node", "script"], {
        BACKFIRE_PROJECT: "another-project",
        STAGING_BACKFILL_CONFIRM: "yes",
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).rejects.toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
    expect(harness.initializeApp).not.toHaveBeenCalled();
    expect(harness.firestoreFn).not.toHaveBeenCalled();
  });

  it("refuses production without its extra confirm before touching Firebase", async () => {
    resetAppMocks();
    await expect(
      cli(["node", "script"], {
        BACKFIRE_PROJECT: PRODUCTION_PROJECT,
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).rejects.toThrow(/BACKFILL_PROD_CONFIRM=yes/);
    expect(harness.initializeApp).not.toHaveBeenCalled();
    expect(harness.firestoreFn).not.toHaveBeenCalled();
  });

  it("stays read-only in plan mode and prints no moved values", async () => {
    resetAppMocks();
    seed("s1", "stores", { petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH" });
    const output = await silentPlan({
      BACKFIRE_PROJECT: STAGING_PROJECT,
      STAGING_BACKFILL_CONFIRM: "yes",
    });

    expect(output).toMatchObject({ mode: "plan", scanned: 1, planned: 1, writes: 0 });
    expect(JSON.stringify(output)).not.toContain("SECRET_REST");
    expect(JSON.stringify(output)).not.toContain("SECRET_BRANCH");
    expect(harness.writes).toEqual([]);
  });
});
