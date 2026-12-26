import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  PRIVATE_COLLECTION,
  PRIVATE_FIELDS,
  PRODUCTION_PROJECT,
  SOURCE_COLLECTION,
  STAGING_PROJECT,
  applyAdminStoresPrivatePiiMigration,
  assertMigrationTarget,
  mode,
  planAdminStorePiiMigration,
  planAdminStoresPrivatePiiMigration,
  publicPlan,
  rollbackAdminStoresPrivatePiiMigration,
} from "../../../../scripts/backfill/adminStoresPrivatePiiMigration";

/**
 * Plan-only coverage for the one-off legacy-PII migration
 * (`scripts/backfill/adminStoresPrivatePiiMigration.ts`): the plan must name
 * exactly the private fields, preserve every public storefront key and the
 * staff-close markers, never leak a moved value into printable output, and
 * perform no writes. Apply/rollback are exercised by the release lane
 * against a reviewed staging receipt, not here.
 */

const LEGACY_DOC = {
  // Public storefront projection (must survive untouched).
  title: "Surat Adajan",
  name: "Surat Adajan",
  city: "Surat",
  phone: "+919825100001",
  isOpen: true,
  isActive: true,
  petpoojaRestId: "rest_public",
  partnerBranchId: "branch_public",
  hours: { open: "11:00", close: "23:00" },
  // Server-owned staff-close markers (must survive untouched).
  storeStatusOverride: true,
  storeStatusSource: "manual",
  storeStatusUpdatedAt: "PRE_CLOSE_TS",
  // Legacy private fields (must move to admin_stores_private).
  email: "manager-secret@example.com",
  managerName: "Secret Manager",
  managerPhone: "+919999999999",
  staff: [{ name: "Secret Staff", phone: "+918888888888" }],
  documents: [{ kind: "fssai", number: "SECRET_DOC" }],
  webhookUrl: "https://example.invalid/SECRET_HOOK",
  todayRevenue: 12345,
  weeklyRevenueTrend: [1, 2, 3],
  richHours: { monday: { open: "10:00", close: "22:00" } },
  // Unknown non-public key: reported by name, never moved or deleted.
  someFutureField: "leave-me-alone",
};

describe("planAdminStorePiiMigration (pure)", () => {
  it("plans a move of exactly the private fields present, in PRIVATE_FIELDS order", () => {
    const plan = planAdminStorePiiMigration("store_1", LEGACY_DOC);
    expect(plan.action).toBe("move");
    expect(plan.fields).toEqual(
      PRIVATE_FIELDS.filter((field) => field in LEGACY_DOC)
    );
    expect(plan.fields).toContain("staff");
    expect(plan.fields).toContain("managerPhone");
    expect(plan.fields).toContain("todayRevenue");
    expect(plan.privateDoc.managerPhone).toBe("+919999999999");
    expect(plan.privateDoc.staff).toEqual(LEGACY_DOC.staff);
  });

  it("never plans a public storefront key or a staff-close marker", () => {
    const plan = planAdminStorePiiMigration("store_1", LEGACY_DOC);
    for (const key of [
      "title", "name", "city", "phone", "isOpen", "isActive",
      "petpoojaRestId", "partnerBranchId", "hours",
      "storeStatusOverride", "storeStatusSource", "storeStatusUpdatedAt",
    ]) {
      expect(plan.fields).not.toContain(key);
      expect(plan.privateDoc).not.toHaveProperty(key);
    }
  });

  it("reports unknown non-public keys by name without planning them", () => {
    const plan = planAdminStorePiiMigration("store_1", LEGACY_DOC);
    expect(plan.unknownFields).toEqual(["someFutureField"]);
    expect(plan.privateDoc).not.toHaveProperty("someFutureField");
  });

  it("printable plan output contains field names and ids only — no values", () => {
    const printed = JSON.stringify(publicPlan(planAdminStorePiiMigration("store_1", LEGACY_DOC)));
    expect(printed).toContain("managerPhone");
    expect(printed).not.toContain("Secret Manager");
    expect(printed).not.toContain("+919999999999");
    expect(printed).not.toContain("SECRET_HOOK");
    expect(printed).not.toContain("12345");
  });

  it("skips an already-clean public document", () => {
    const plan = planAdminStorePiiMigration("store_clean", {
      title: "Clean", phone: "+911", isOpen: false, storeStatusOverride: true,
    });
    expect(plan).toMatchObject({ action: "skip", fields: [], unknownFields: [] });
  });

  it("skips non-object data", () => {
    expect(planAdminStorePiiMigration("store_x", null).action).toBe("skip");
    expect(planAdminStorePiiMigration("store_x", "nope").action).toBe("skip");
  });
});

describe("planAdminStoresPrivatePiiMigration (collection scan)", () => {
  it("scans admin_stores, counts moves/skips, and writes nothing", async () => {
    const writes: string[] = [];
    const seeded: Record<string, Record<string, unknown>> = {
      store_legacy: LEGACY_DOC,
      store_clean: { title: "Clean", isOpen: true },
    };
    const snapshot = {
      docs: Object.entries(seeded).map(([id, data]) => ({ id, data: () => ({ ...data }) })),
    };
    const query: any = {
      orderBy: () => query,
      limit: () => query,
      startAfter: () => query,
      get: async () => snapshot,
    };
    const fakeDb: any = {
      collection: (name: string) => ({
        ...query,
        doc: (id: string) => ({
          get: async () => ({ exists: id in seeded, data: () => seeded[id] }),
          set: async () => { writes.push(`set:${name}/${id}`); },
          update: async () => { writes.push(`update:${name}/${id}`); },
        }),
      }),
    };

    const result = await planAdminStoresPrivatePiiMigration(fakeDb);
    expect(result.mode).toBe("plan");
    expect(result.scanned).toBe(2);
    expect(result.planned).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.written).toBe(0);
    expect(result.entries.map((e) => e.storeId)).toEqual(["store_legacy"]);
    expect(writes).toEqual([]);
  });
});

describe("target guard + mode", () => {
  it("keeps staging behind its confirmation and production behind its own", () => {
    expect(assertMigrationTarget({
      BACKFIRE_PROJECT: STAGING_PROJECT, STAGING_BACKFILL_CONFIRM: "yes",
    })).toBe("staging");
    expect(() => assertMigrationTarget({ BACKFIRE_PROJECT: STAGING_PROJECT }))
      .toThrow(/STAGING_BACKFILL_CONFIRM=yes/);
    expect(() => assertMigrationTarget({
      BACKFIRE_PROJECT: PRODUCTION_PROJECT, STAGING_BACKFILL_CONFIRM: "yes",
    })).toThrow(/BACKFILL_PROD_CONFIRM=yes/);
    expect(assertMigrationTarget({
      BACKFIRE_PROJECT: PRODUCTION_PROJECT, BACKFILL_PROD_CONFIRM: "yes",
    })).toBe("production");
    expect(() => assertMigrationTarget({
      BACKFIRE_PROJECT: "another-project",
      STAGING_BACKFILL_CONFIRM: "yes", BACKFILL_PROD_CONFIRM: "yes",
    })).toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
  });

  it("defaults to plan and accepts only plan|apply|rollback", () => {
    expect(mode({})).toBe("plan");
    expect(mode({ BACKFILL_MODE: "apply" })).toBe("apply");
    expect(() => mode({ BACKFILL_MODE: "destroy" })).toThrow(/unknown BACKFILL_MODE/);
  });
});

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("apply/rollback preserve existing private values", () => {
  it("copies only missing private fields, writes receipt before mutating, and restores private-only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burg-admin-stores-pii-"));
    tempDirs.push(dir);
    const receiptPath = path.join(dir, "receipt.json");
    const docs: Record<string, Record<string, unknown>> = {
      [`${SOURCE_COLLECTION}/store_1`]: { ...LEGACY_DOC },
      [`${PRIVATE_COLLECTION}/store_1`]: { staff: [] },
    };
    const writes: Array<{ op: string; path: string; receiptReady: boolean }> = [];
    const db: any = {
      collection: (col: string) => ({
        doc: (id: string) => {
          const key = `${col}/${id}`;
          return {
            get: async () => ({ exists: key in docs, data: () => (docs[key] ? { ...docs[key] } : undefined) }),
            set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
              writes.push({ op: "set", path: key, receiptReady: fs.existsSync(receiptPath) });
              docs[key] = opts?.merge ? { ...(docs[key] ?? {}), ...data } : { ...data };
            },
            update: async (patch: Record<string, unknown>) => {
              writes.push({ op: "update", path: key, receiptReady: fs.existsSync(receiptPath) });
              const next = { ...(docs[key] ?? {}) };
              for (const [k, v] of Object.entries(patch)) {
                if (v && typeof v === "object" && (v as any).constructor?.name === "DeleteTransform") {
                  delete next[k];
                } else {
                  next[k] = v;
                }
              }
              docs[key] = next;
            },
          };
        },
      }),
    };

    const plan = planAdminStorePiiMigration("store_1", LEGACY_DOC);
    const applied = await applyAdminStoresPrivatePiiMigration(db, [plan], receiptPath);
    expect(applied.written).toBe(1);
    expect(writes.map((w) => `${w.op}:${w.path}`)).toEqual([
      `set:${PRIVATE_COLLECTION}/store_1`,
      `update:${SOURCE_COLLECTION}/store_1`,
    ]);
    expect(writes.every((w) => w.receiptReady)).toBe(true);
    // Intentional empty roster already on admin_stores_private must NOT be resurrected.
    expect(docs[`${PRIVATE_COLLECTION}/store_1`].staff).toEqual([]);
    expect(docs[`${PRIVATE_COLLECTION}/store_1`].managerPhone).toBe("+919999999999");
    expect("staff" in docs[`${SOURCE_COLLECTION}/store_1`]).toBe(false);
    expect("managerPhone" in docs[`${SOURCE_COLLECTION}/store_1`]).toBe(false);
    expect(docs[`${SOURCE_COLLECTION}/store_1`].title).toBe("Surat Adajan");
    expect(applied.receipt[0].copiedFields).not.toContain("staff");
    expect(applied.receipt[0].copiedFields).toContain("managerPhone");

    const rollbackDocs: Record<string, Record<string, unknown>> = {
      [`${SOURCE_COLLECTION}/store_1`]: { title: "Clean" },
      [`${PRIVATE_COLLECTION}/store_1`]: { staff: [] },
    };
    const rollbackDb: any = {
      collection: (col: string) => ({
        doc: (id: string) => ({
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            const key = `${col}/${id}`;
            rollbackDocs[key] = opts?.merge ? { ...(rollbackDocs[key] ?? {}), ...data } : { ...data };
          },
        }),
      }),
    };
    const reverted = await rollbackAdminStoresPrivatePiiMigration(rollbackDb, applied.receipt);
    expect(reverted).toBe(1);
    expect(rollbackDocs[`${PRIVATE_COLLECTION}/store_1`].staff).toEqual([]);
    expect(rollbackDocs[`${PRIVATE_COLLECTION}/store_1`].managerPhone).toBe("+919999999999");
    expect(rollbackDocs[`${SOURCE_COLLECTION}/store_1`]).toEqual({ title: "Clean" });
  });
});
