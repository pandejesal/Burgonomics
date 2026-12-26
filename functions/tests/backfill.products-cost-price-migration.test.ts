import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  PRIVATE_COLLECTION,
  PRIVATE_PRODUCT_FIELDS,
  PRODUCTION_PROJECT,
  SOURCE_COLLECTION,
  STAGING_PROJECT,
  applyProductsCostPriceMigration,
  assertMigrationTarget,
  backfillAppName,
  mode,
  planProductCostPriceMigration,
  planProductsCostPriceMigration,
  publicPlan,
  rollbackProductsCostPriceMigration,
} from "../../scripts/backfill/productsCostPriceMigration";

/**
 * Unit coverage for `scripts/backfill/productsCostPriceMigration.ts` (P-57):
 * plan-only privacy (never prints cost values), receipt-before-write and
 * copy-before-delete apply ordering, preservation of existing admin-only
 * `products_private` values (including explicit `null`), private-only rollback,
 * and fail-closed target/mode guards.
 */

const DELETE = "__FIELDVALUE_DELETE__";

interface Harness {
  docs: Record<string, Record<string, unknown>>;
  writes: Array<{ path: string; op: "set" | "update"; data: Record<string, unknown>; receiptReady: boolean }>;
  db: any;
  receiptPath: string;
}

const tempDirs: string[] = [];

function createHarness(initial: Record<string, Record<string, unknown>>): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burg-p57-cost-"));
  tempDirs.push(dir);
  const receiptPath = path.join(dir, "receipt.json");
  const docs: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(initial)) docs[k] = { ...v };
  const writes: Harness["writes"] = [];

  const applyMutation = (
    key: string,
    op: "set" | "update",
    data: Record<string, unknown>,
    merge?: boolean
  ) => {
    writes.push({ path: key, op, data: { ...data }, receiptReady: fs.existsSync(receiptPath) });
    const base = op === "update" || merge ? { ...(docs[key] ?? {}) } : {};
    for (const [field, value] of Object.entries(data)) {
      if (value && typeof value === "object" && (value as any).constructor?.name === "DeleteTransform") {
        delete base[field];
      } else if (value === DELETE) {
        delete base[field];
      } else {
        base[field] = value;
      }
    }
    docs[key] = base;
  };

  const snapshot = (collection: string) => ({
    docs: Object.keys(docs)
      .filter((k) => k.startsWith(`${collection}/`))
      .sort()
      .map((k) => ({ id: k.slice(collection.length + 1), data: () => ({ ...docs[k] }) })),
  });

  const makeQuery = (collection: string) => {
    const q: any = {
      orderBy: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => snapshot(collection),
    };
    return q;
  };

  const db: any = {
    collection: (collection: string) => ({
      ...makeQuery(collection),
      doc: (id: string) => {
        const key = `${collection}/${id}`;
        return {
          get: async () => ({
            exists: key in docs,
            data: () => (docs[key] ? { ...docs[key] } : undefined),
          }),
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            applyMutation(key, "set", data, opts?.merge);
          },
          update: async (data: Record<string, unknown>) => {
            applyMutation(key, "update", data, true);
          },
        };
      },
    }),
  };

  return { docs, writes, db, receiptPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("planProductCostPriceMigration (pure)", () => {
  it("plans moving costPrice including 0 and null placeholders", () => {
    expect(PRIVATE_PRODUCT_FIELDS).toEqual(["costPrice"]);
    expect(planProductCostPriceMigration("p1", { name: "Burger", costPrice: 42.5 })).toEqual({
      productId: "p1",
      action: "move",
      fields: ["costPrice"],
      privateDoc: { costPrice: 42.5 },
    });
    expect(planProductCostPriceMigration("p2", { name: "Water", costPrice: 0 }).action).toBe("move");
    expect(planProductCostPriceMigration("p3", { name: "Promo", costPrice: null }).action).toBe("move");
  });

  it("never prints costPrice values in publicPlan output", () => {
    const printed = JSON.stringify(
      publicPlan(planProductCostPriceMigration("p_secret", { name: "Burger", costPrice: 98.76 }))
    );
    expect(printed).toContain("costPrice");
    expect(printed).toContain("p_secret");
    expect(printed).not.toContain("98.76");
  });

  it("skips clean docs and non-object inputs", () => {
    expect(planProductCostPriceMigration("p_clean", { name: "Clean", price: 199 })).toMatchObject({
      action: "skip",
      fields: [],
    });
    expect(planProductCostPriceMigration("p_null", null).action).toBe("skip");
  });
});

describe("plan/apply/rollback productsCostPriceMigration", () => {
  it("plan scans products without writing", async () => {
    const h = createHarness({
      [`${SOURCE_COLLECTION}/p1`]: { name: "Paneer Burger", price: 180, costPrice: 64 },
      [`${SOURCE_COLLECTION}/p2`]: { name: "Fries", price: 99 },
    });
    const res = await planProductsCostPriceMigration(h.db);
    expect(res).toMatchObject({ mode: "plan", scanned: 2, planned: 1, skipped: 1, written: 0 });
    expect(res.entries.map((e) => e.productId)).toEqual(["p1"]);
    expect(h.writes).toEqual([]);
  });

  it("apply writes receipt first, copies before deleting public field, and preserves public catalog fields", async () => {
    const h = createHarness({
      [`${SOURCE_COLLECTION}/p1`]: { name: "Paneer Burger", price: 180, inStock: true, costPrice: 64 },
    });
    const planned = await planProductsCostPriceMigration(h.db);
    const applied = await applyProductsCostPriceMigration(h.db, planned.entries, h.receiptPath);

    expect(applied).toMatchObject({ mode: "apply", written: 1, skipped: 0 });
    expect(h.writes.map((w) => `${w.op}:${w.path}`)).toEqual([
      `set:${PRIVATE_COLLECTION}/p1`,
      `update:${SOURCE_COLLECTION}/p1`,
    ]);
    expect(h.writes.every((w) => w.receiptReady)).toBe(true);
    expect(h.docs[`${PRIVATE_COLLECTION}/p1`]?.costPrice).toBe(64);
    expect(h.docs[`${SOURCE_COLLECTION}/p1`]).toEqual({
      name: "Paneer Burger",
      price: 180,
      inStock: true,
    });

    const receipt = JSON.parse(fs.readFileSync(h.receiptPath, "utf8"));
    expect(receipt.receipt).toEqual([
      {
        productId: "p1",
        removed: { costPrice: 64 },
        copiedFields: ["costPrice"],
        applied: true,
      },
    ]);
  });

  it("apply refuses without BACKFILL_RECEIPT_PATH", async () => {
    const h = createHarness({ [`${SOURCE_COLLECTION}/p1`]: { costPrice: 64 } });
    const planned = await planProductsCostPriceMigration(h.db);
    await expect(applyProductsCostPriceMigration(h.db, planned.entries, "")).rejects.toThrow(
      /BACKFILL_RECEIPT_PATH/
    );
    expect(h.writes).toEqual([]);
  });

  it("apply does not overwrite an existing admin-only value (including explicit null) and skips stale clean docs", async () => {
    const h = createHarness({
      [`${SOURCE_COLLECTION}/p_existing`]: { name: "Burger", costPrice: 50 },
      [`${PRIVATE_COLLECTION}/p_existing`]: { costPrice: null },
      [`${SOURCE_COLLECTION}/p_stale`]: { name: "Fries", costPrice: 20 },
    });
    const planned = await planProductsCostPriceMigration(h.db);
    // Simulate concurrent scrub before apply runs.
    delete h.docs[`${SOURCE_COLLECTION}/p_stale`].costPrice;

    const applied = await applyProductsCostPriceMigration(h.db, planned.entries, h.receiptPath);
    expect(applied).toMatchObject({ written: 1, skipped: 1 });
    expect(h.writes.map((w) => `${w.op}:${w.path}`)).toEqual([
      `update:${SOURCE_COLLECTION}/p_existing`,
    ]);
    expect(h.docs[`${PRIVATE_COLLECTION}/p_existing`]).toEqual({ costPrice: null });
    expect("costPrice" in h.docs[`${SOURCE_COLLECTION}/p_existing`]).toBe(false);
    expect(applied.receipt[0].copiedFields).toEqual([]);
  });

  it("rollback restores copied fields into products_private only and skips pre-existing private docs", async () => {
    const h = createHarness({
      [`${SOURCE_COLLECTION}/p1`]: { name: "Burger", price: 180 },
      [`${PRIVATE_COLLECTION}/p2`]: { costPrice: 99 },
    });
    const reverted = await rollbackProductsCostPriceMigration(h.db, {
      receipt: [
        { productId: "p1", removed: { costPrice: 64 }, copiedFields: ["costPrice"], applied: true },
        { productId: "p2", removed: { costPrice: 50 }, copiedFields: [], applied: true },
      ],
    });
    expect(reverted).toBe(1);
    expect(h.docs[`${PRIVATE_COLLECTION}/p1`]?.costPrice).toBe(64);
    expect(h.docs[`${PRIVATE_COLLECTION}/p2`]?.costPrice).toBe(99);
    expect("costPrice" in h.docs[`${SOURCE_COLLECTION}/p1`]).toBe(false);
  });
});

describe("target guard, mode, and named app", () => {
  it("guards staging, production, and unknown projects separately", () => {
    expect(
      assertMigrationTarget({
        BACKFIRE_PROJECT: STAGING_PROJECT,
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).toBe("staging");
    expect(() => assertMigrationTarget({ BACKFIRE_PROJECT: STAGING_PROJECT })).toThrow(
      /STAGING_BACKFILL_CONFIRM=yes/
    );
    expect(() =>
      assertMigrationTarget({
        BACKFIRE_PROJECT: PRODUCTION_PROJECT,
        STAGING_BACKFILL_CONFIRM: "yes",
      })
    ).toThrow(/BACKFILL_PROD_CONFIRM=yes/);
    expect(
      assertMigrationTarget({
        BACKFIRE_PROJECT: PRODUCTION_PROJECT,
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).toBe("production");
    expect(() =>
      assertMigrationTarget({
        BACKFIRE_PROJECT: "other-project",
        STAGING_BACKFILL_CONFIRM: "yes",
        BACKFILL_PROD_CONFIRM: "yes",
      })
    ).toThrow(/must be burgonomics-7faa8 or burgonomics-prod/);
  });

  it("defaults mode to plan and names the admin app after the project", () => {
    expect(mode({})).toBe("plan");
    expect(mode({ BACKFILL_MODE: "rollback" })).toBe("rollback");
    expect(() => mode({ BACKFILL_MODE: "nuke" })).toThrow(/unknown BACKFILL_MODE/);
    expect(backfillAppName(STAGING_PROJECT)).toBe(
      `products-cost-price-backfill-${STAGING_PROJECT}`
    );
  });
});
