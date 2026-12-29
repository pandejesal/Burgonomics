import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Canonical commercial terms (`settlementFee`, `monthlyFee`,
 * `royaltyPercentage`, `brandRoyaltyPercent`) are read ONLY from
 * `branch_secrets/{branchId}` after AR-01 closed (prod `branches` fields cleared).
 *
 * Covered here, through the real modules with a fake Firestore:
 * - secrets values are used and never fall back to `branches` values;
 * - missing secrets doc (NOT_FOUND) reads as absent; any OTHER read error
 *   fails closed (rethrown — never a silent different fee);
 * - settlement quotes refuse unbacked legacy branch fees rather than defaulting;
 * - the backfill planner is idempotent: dry-run prints, apply merges once,
 *   and a set secret value is never overwritten.
 */
const { store, db } = vi.hoisted(() => {
  const store = new Map<string, any>();

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => {
      const failure = store.get(`${path}#__error`);
      if (failure) throw failure;
      return { exists: store.has(path), data: () => store.get(path) };
    },
    set: async (data: any, options?: any) => {
      const next = options?.merge && store.get(path) ? { ...store.get(path) } : {};
      Object.assign(next, data);
      store.set(path, next);
    },
    update: async (data: any) => {
      Object.assign(store.get(path) || {}, data);
    },
  });

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => docRef(`${name}/${id}`),
    }),
  };
  return { store, db };
});

vi.mock("../src/core/firebase", () => ({ db }));
vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "TS",
    increment: (amount: number) => amount,
    delete: () => "DELETE",
  };
  const firestoreFn: any = vi.fn(() => db);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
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
  resolveBranchCommercialTerms,
  loadBranchCommercialSecrets,
  loadBranchCommercialTerms,
  resolveSettlementFeePaiseForBranch,
  resolveMonthlyFeeRawForBranch,
  BRANCH_COMMERCIAL_FEE_FIELDS,
} from "../src/modules/settlements/branchCommercialTerms";
import { resolveSettlementFeePaise } from "../src/modules/settlements/settlementMath";
import {
  resolveBranchPricingConfig,
  clearBranchPricingCache,
  DEFAULT_MONTHLY_FEE_RUPEES,
} from "../src/modules/payments/branchPricing";
import {
  COMMERCIAL_FIELDS,
  planBranchCommercialTerms,
  summarizeCommercialPlans,
  planBranchCommercialRemoval,
  summarizeCommercialRemovals,
  commercialRemovalValuesEqual,
  resolveRuntimeConfig,
  initDb,
} from "../scripts/backfill-branch-commercial-terms.mjs";

beforeEach(() => {
  store.clear();
  clearBranchPricingCache();
});

describe("resolveBranchCommercialTerms (canonical-only merge)", () => {
  it("names exactly the four migrating fields", () => {
    expect([...BRANCH_COMMERCIAL_FEE_FIELDS]).toEqual([
      "settlementFee",
      "monthlyFee",
      "royaltyPercentage",
      "brandRoyaltyPercent",
    ]);
  });

  it("secret values win and fields absent from secrets are absent (never from branches)", () => {
    const terms = resolveBranchCommercialTerms(
      { settlementFee: 2000, monthlyFee: 2500, royaltyPercentage: 5, brandRoyaltyPercent: 5 },
      { settlementFee: 1500, monthlyFee: 1000 }
    );
    expect(terms.values.settlementFee).toBe(1500);
    expect(terms.values.monthlyFee).toBe(1000);
    expect(terms.sources.settlementFee).toBe("branch_secrets");
    expect(terms.sources.monthlyFee).toBe("branch_secrets");
    expect(terms.values.royaltyPercentage).toBeUndefined();
    expect(terms.sources.royaltyPercentage).toBe("absent");
  });

  it("never reads branch values when the secrets doc is absent", () => {
    const terms = resolveBranchCommercialTerms({ settlementFee: 2000, monthlyFee: 2500 }, null);
    expect(terms.values.settlementFee).toBeUndefined();
    expect(terms.values.monthlyFee).toBeUndefined();
    expect(terms.sources.settlementFee).toBe("absent");
  });

  it("0 is a real configured value in secrets, never read from branches", () => {
    expect(resolveBranchCommercialTerms({}, { monthlyFee: 0 }).values.monthlyFee).toBe(0);
    expect(resolveBranchCommercialTerms({ monthlyFee: 0 }, {}).values.monthlyFee).toBeUndefined();
    // Secret 0 beats a stale branch 2500: "no fee" is a brand decision, not a gap.
    expect(
      resolveBranchCommercialTerms({ monthlyFee: 2500 }, { monthlyFee: 0 }).values.monthlyFee
    ).toBe(0);
  });

  it("empty-string secrets do NOT fall back to a branch value", () => {
    const terms = resolveBranchCommercialTerms({ monthlyFee: 2500 }, { monthlyFee: " " });
    expect(terms.values.monthlyFee).toBeUndefined();
    expect(terms.sources.monthlyFee).toBe("absent");
  });
});

describe("loadBranchCommercialSecrets (fail-closed read)", () => {
  it("returns null when the secrets doc does not exist (NOT_FOUND falls back)", async () => {
    store.set("branches/b1", { monthlyFee: 2500 });
    await expect(loadBranchCommercialSecrets("b1")).resolves.toBeNull();
  });

  it("returns null when the doc exists but carries no commercial fields", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: "pp_1" });
    await expect(loadBranchCommercialSecrets("b1")).resolves.toBeNull();
  });

  it("returns the doc when it carries a commercial field", async () => {
    store.set("branch_secrets/b1", { monthlyFee: 1000 });
    expect(await loadBranchCommercialSecrets("b1")).toMatchObject({ monthlyFee: 1000 });
  });

  it("treats a not-found STATUS as absent (transaction-shaped errors still fall back)", async () => {
    const err: any = new Error("not found");
    err.code = 5;
    store.set("branch_secrets/b1#__error", err);
    await expect(loadBranchCommercialSecrets("b1")).resolves.toBeNull();
  });

  it("RETHROWS any other read error: a fee must never be guessed from another doc", async () => {
    const err: any = new Error("permission-denied");
    err.code = "permission-denied";
    store.set("branch_secrets/b1#__error", err);
    await expect(loadBranchCommercialSecrets("b1")).rejects.toThrow("permission-denied");
  });
});

describe("settlement fee canonical read", () => {
  it("uses the documented default when neither doc configures a fee, and refuses unbacked legacy branch fees", async () => {
    const emptyActual = await resolveSettlementFeePaiseForBranch("b1", {});
    expect(emptyActual).toMatchObject(resolveSettlementFeePaise({}));
    expect(emptyActual.fromSecrets).toBe(false);

    for (const branchData of [{ settlementFee: 1500 }, { monthlyFee: 2500 }, { settlementFee: 0 }]) {
      await expect(resolveSettlementFeePaiseForBranch("b1", branchData)).rejects.toMatchObject({
        name: "SettlementError",
        statusCode: 503,
      });
    }
  });

  it("a secrets settlementFee wins over the branch monthlyFee", async () => {
    store.set("branch_secrets/b1", { settlementFee: 1500 });
    const resolved = await resolveSettlementFeePaiseForBranch("b1", { monthlyFee: 2500 });
    expect(resolved).toMatchObject({ feePaise: 150_000, source: "settlementFee", fromSecrets: true });
  });

  it("a secrets monthlyFee wins when neither doc sets settlementFee", async () => {
    store.set("branch_secrets/b1", { monthlyFee: 1000 });
    const resolved = await resolveSettlementFeePaiseForBranch("b1", { monthlyFee: 2500 });
    expect(resolved).toMatchObject({ feePaise: 100_000, source: "monthlyFee", fromSecrets: true });
  });
});

describe("pricing monthly-fee canonical read", () => {
  it("reads monthlyFee from branch_secrets on migrated branch docs", async () => {
    store.set("branches/b1", { packagingFee: 15 });
    store.set("branch_secrets/b1", { monthlyFee: 2500 });
    const config = await resolveBranchPricingConfig("b1");
    expect(config.monthlyFeePaise).toBe(250_000);
    expect(config.monthlyFeeInvalid).toBeUndefined();
  });

  it("does NOT price from a leftover branch monthlyFee when canonical secrets lack it", async () => {
    store.set("branches/b1", { monthlyFee: 1800, packagingFee: 15 });
    const config = await resolveBranchPricingConfig("b1");
    // Caller's documented default (2500), never the stale 1800 branch value.
    expect(config.monthlyFeePaise).toBe(250_000);
  });

  it("a secrets monthlyFee wins over the branch value", async () => {
    store.set("branches/b1", { monthlyFee: 2500, packagingFee: 15 });
    store.set("branch_secrets/b1", { monthlyFee: 1000 });
    const config = await resolveBranchPricingConfig("b1");
    expect(config.monthlyFeePaise).toBe(100_000);
    expect(config.monthlyFeeInvalid).toBeUndefined();
  });

  it("a secrets monthlyFee of 0 prices as no fee", async () => {
    store.set("branches/b1", { monthlyFee: 2500, packagingFee: 15 });
    store.set("branch_secrets/b1", { monthlyFee: 0 });
    const config = await resolveBranchPricingConfig("b1");
    expect(config.monthlyFeePaise).toBe(0);
  });

  it("an invalid secrets fee is flagged, never silently replaced", async () => {
    store.set("branches/b1", { monthlyFee: 2500, packagingFee: 15 });
    store.set("branch_secrets/b1", { monthlyFee: -5 });
    const config = await resolveBranchPricingConfig("b1");
    expect(config.monthlyFeeInvalid).toBe(true);
    expect(config.monthlyFeePaise).toBe(DEFAULT_MONTHLY_FEE_RUPEES * 100);
  });

  it("a secrets read error fails the pricing call closed (503, no guessed fee)", async () => {
    store.set("branches/b1", { monthlyFee: 2500, packagingFee: 15 });
    const err: any = new Error("permission-denied");
    err.code = "permission-denied";
    store.set("branch_secrets/b1#__error", err);
    await expect(resolveBranchPricingConfig("b1")).rejects.toMatchObject({ statusCode: 503 });
  });

  it("resolveMonthlyFeeRawForBranch reports its source per call", async () => {
    store.set("branch_secrets/b1", { monthlyFee: 1000 });
    expect(await resolveMonthlyFeeRawForBranch("b1", { monthlyFee: 2500 })).toEqual({
      raw: 1000,
      source: "branch_secrets",
    });
    expect(await resolveMonthlyFeeRawForBranch("b2", { monthlyFee: 2500 })).toEqual({
      raw: undefined,
      source: "absent",
    });
  });
});

describe("loadBranchCommercialTerms shares one read within the call", () => {
  it("a caller-supplied secrets payload skips the Firestore read", async () => {
    const err: any = new Error("must not be read");
    store.set("branch_secrets/b1#__error", err);
    const { terms, fromSecrets } = await loadBranchCommercialTerms("b1", { monthlyFee: 2500 }, {
      secretsData: { monthlyFee: 1000 },
    });
    expect(terms.values.monthlyFee).toBe(1000);
    expect(fromSecrets).toBe(true);
  });
});

describe("backfill runtime config (wrong-project guard)", () => {
  it("binds the --project value (trimmed), never an ambient default", () => {
    expect(
      resolveRuntimeConfig({
        project: "  burgonomics-7faa8 ",
        apply: false,
        prodAck: false,
        emulatorHost: "",
      })
    ).toEqual({ resolvedProject: "burgonomics-7faa8", usingEmulator: false });
  });

  it("refuses live mode with no project instead of using the ADC default", () => {
    expect(() =>
      resolveRuntimeConfig({ project: "", apply: false, prodAck: false, emulatorHost: "" })
    ).toThrow(/no project resolved/i);
    expect(() =>
      resolveRuntimeConfig({ project: "   ", apply: true, prodAck: true, emulatorHost: "" })
    ).toThrow(/no project resolved/i);
  });

  it("emulator mode keeps the demo-test default", () => {
    expect(
      resolveRuntimeConfig({
        project: "",
        apply: false,
        prodAck: false,
        emulatorHost: "127.0.0.1:8080",
      })
    ).toEqual({ resolvedProject: "demo-test", usingEmulator: true });
  });

  it("evaluates the prod guard on the RESOLVED project for --apply", () => {
    const plan = { project: "burgonomics-prod", apply: false, prodAck: false, emulatorHost: "" };
    expect(resolveRuntimeConfig(plan).resolvedProject).toBe("burgonomics-prod");
    expect(() =>
      resolveRuntimeConfig({ ...plan, apply: true })
    ).toThrow(/i-know-this-is-prod/);
    expect(
      resolveRuntimeConfig({ ...plan, apply: true, prodAck: true }).resolvedProject
    ).toBe("burgonomics-prod");
  });

  it("initializeApp is called with the resolved projectId", () => {
    const calls: any[] = [];
    const fakeDb = { kind: "firestore" };
    const fakeAdmin = {
      apps: [] as any[],
      initializeApp: (opts: any) => {
        calls.push(opts);
        fakeAdmin.apps.push({ options: opts });
      },
      firestore: () => fakeDb,
    };
    expect(initDb(fakeAdmin, "burgonomics-7faa8")).toBe(fakeDb);
    expect(calls).toEqual([{ projectId: "burgonomics-7faa8" }]);
  });

  it("refuses when the SDK is already bound to a different project", () => {
    const fakeAdmin = {
      apps: [{ options: { projectId: "someone-else" } }],
      initializeApp: () => {
        throw new Error("must not re-init");
      },
      firestore: () => ({}),
    };
    expect(() => initDb(fakeAdmin, "burgonomics-prod")).toThrow(/already bound.*someone-else/);
  });

  it("reuses an SDK already bound to the same project", () => {
    const fakeDb = { kind: "firestore" };
    let inits = 0;
    const fakeAdmin = {
      apps: [{ options: { projectId: "burgonomics-prod" } }],
      initializeApp: () => {
        inits += 1;
      },
      firestore: () => fakeDb,
    };
    expect(initDb(fakeAdmin, "burgonomics-prod")).toBe(fakeDb);
    expect(inits).toBe(0);
  });
});

describe("backfill planner (dry-run default, merge-only apply)", () => {
  it("plans copies for branch fields missing from secrets", () => {
    const plan = planBranchCommercialTerms(
      "b1",
      { settlementFee: 1500, monthlyFee: 2500, name: "Surat" },
      null
    );
    expect(plan.action).toBe("copy");
    expect(plan.copies).toEqual({ settlementFee: 1500, monthlyFee: 2500 });
  });

  it("never overwrites a set secret value, even when it differs", () => {
    const plan = planBranchCommercialTerms("b1", { monthlyFee: 2500 }, { monthlyFee: 1000 });
    expect(plan.action).toBe("skip");
    expect(plan.copies).toEqual({});
    expect(plan.kept).toEqual({ monthlyFee: 1000 });
  });

  it("merges per-field: copies the gap, keeps the configured secret", () => {
    const plan = planBranchCommercialTerms(
      "b1",
      { monthlyFee: 2500, royaltyPercentage: 5 },
      { monthlyFee: 1000 }
    );
    expect(plan.action).toBe("copy");
    expect(plan.copies).toEqual({ royaltyPercentage: 5 });
    expect(plan.kept).toEqual({ monthlyFee: 1000 });
  });

  it("the plan is idempotent: apply-once leaves a second plan with nothing to do", () => {
    const branch = { settlementFee: 1500, monthlyFee: 2500 };
    let secrets: any = null;
    const first = planBranchCommercialTerms("b1", branch, secrets);
    expect(first.action).toBe("copy");
    // Simulate --apply (merge, never overwrite):
    secrets = { ...(secrets || {}), ...first.copies };
    const second = planBranchCommercialTerms("b1", branch, secrets);
    expect(second.action).toBe("skip");
    expect(summarizeCommercialPlans([second])).toMatchObject({
      scanned: 1,
      toCopy: 0,
      skipped: 1,
    });
  });

  it("summarizes a mixed run", () => {
    const plans = [
      planBranchCommercialTerms("b1", { monthlyFee: 2500 }, null),
      planBranchCommercialTerms("b2", {}, null),
      planBranchCommercialTerms("b3", { monthlyFee: 2500 }, { monthlyFee: 1000 }),
    ];
    expect(summarizeCommercialPlans(plans)).toMatchObject({
      scanned: 3,
      toCopy: 1,
      skipped: 2,
      fields: { monthlyFee: 1, settlementFee: 0 },
    });
  });
});

describe("removal planner (STEP 3 exposure close)", () => {
  it("removes a field only when the secret copy is present and strictly equal", () => {
    expect(commercialRemovalValuesEqual(2500, 2500)).toBe(true);
    expect(commercialRemovalValuesEqual(0, 0)).toBe(true);
    expect(commercialRemovalValuesEqual(2500, "2500")).toBe(false);
    expect(commercialRemovalValuesEqual(2500, 2500.5)).toBe(false);
    expect(commercialRemovalValuesEqual(Number.NaN, Number.NaN)).toBe(false);
  });

  it("proposes every equal field across all four knobs", () => {
    const branch = {
      settlementFee: 1500,
      monthlyFee: 2500,
      royaltyPercentage: 5,
      brandRoyaltyPercent: 5,
    };
    const plan = planBranchCommercialRemoval("b1", branch, { ...branch });
    expect(plan.action).toBe("remove");
    expect(plan.removes).toEqual({ ...branch });
    expect(plan.blocked).toEqual({});
    expect(plan.absent).toEqual([]);
  });

  it("keeps a branch-only field when the secret copy is missing", () => {
    const plan = planBranchCommercialRemoval("b1", { monthlyFee: 2500 }, null);
    expect(plan.action).toBe("skip");
    expect(plan.removes).toEqual({});
    expect(plan.blocked.monthlyFee.reason).toBe("secret-missing");
    expect(plan.blocked.monthlyFee.branch).toBe(2500);
  });

  it("keeps a field when the secret copy differs, but still removes the equal ones", () => {
    const plan = planBranchCommercialRemoval(
      "b1",
      { monthlyFee: 2500, settlementFee: 1500 },
      { monthlyFee: 1000, settlementFee: 1500 }
    );
    expect(plan.action).toBe("remove");
    expect(plan.removes).toEqual({ settlementFee: 1500 });
    expect(plan.blocked.monthlyFee.reason).toBe("secret-differs");
    expect(plan.blocked.monthlyFee).toMatchObject({
      branch: 2500,
      secrets: 1000,
    });
  });

  it("skips when the branch carries no commercial fields at all", () => {
    const plan = planBranchCommercialRemoval("b1", { name: "Surat" }, { monthlyFee: 1000 });
    expect(plan.action).toBe("skip");
    expect(plan.removes).toEqual({});
    expect(plan.blocked).toEqual({});
    expect(plan.absent).toEqual([
      "settlementFee",
      "monthlyFee",
      "royaltyPercentage",
      "brandRoyaltyPercent",
    ]);
  });

  it("treats 0 as a real value on both sides (0 == 0 removes; branch 0 with no secret is kept)", () => {
    expect(planBranchCommercialRemoval("b1", { monthlyFee: 0 }, { monthlyFee: 0 }).removes).toEqual({
      monthlyFee: 0,
    });
    const kept = planBranchCommercialRemoval("b1", { monthlyFee: 0 }, {});
    expect(kept.action).toBe("skip");
    expect(kept.blocked.monthlyFee.reason).toBe("secret-missing");
  });

  it("never proposes anything but the four named fields (never a document delete)", () => {
    const plan = planBranchCommercialRemoval(
      "b1",
      { monthlyFee: 2500, name: "Surat" },
      { monthlyFee: 2500 }
    );
    expect(Object.keys(plan.removes).every((f) => COMMERCIAL_FIELDS.includes(f as any))).toBe(true);
    expect(plan).not.toHaveProperty("deleteDoc");
    expect(plan).not.toHaveProperty("delete");
  });

  it("is idempotent: a second run after the removal has nothing to do", () => {
    const branch = { settlementFee: 1500, monthlyFee: 2500 };
    const secrets = { settlementFee: 1500, monthlyFee: 2500 };
    const first = planBranchCommercialRemoval("b1", branch, secrets);
    expect(first.action).toBe("remove");
    // Simulate --apply: the removed fields leave the branch document.
    const after: any = { ...branch };
    for (const field of Object.keys(first.removes)) delete after[field];
    const second = planBranchCommercialRemoval("b1", after, secrets);
    expect(second.action).toBe("skip");
    expect(second.removes).toEqual({});
    expect(summarizeCommercialRemovals([second])).toMatchObject({
      scanned: 1,
      toRemove: 0,
      skipped: 1,
    });
  });

  it("summarizes a mixed removal run, counting blocked fields separately", () => {
    const plans = [
      planBranchCommercialRemoval("b1", { monthlyFee: 2500 }, { monthlyFee: 2500 }),
      planBranchCommercialRemoval("b2", { monthlyFee: 2500 }, null),
      planBranchCommercialRemoval(
        "b3",
        { monthlyFee: 2500, settlementFee: 1500 },
        { monthlyFee: 1000, settlementFee: 1500 }
      ),
      planBranchCommercialRemoval("b4", { name: "Empty" }, null),
    ];
    expect(summarizeCommercialRemovals(plans)).toMatchObject({
      scanned: 4,
      toRemove: 2,
      skipped: 2,
      fields: { monthlyFee: 1, settlementFee: 1, royaltyPercentage: 0, brandRoyaltyPercent: 0 },
      blockedFields: { monthlyFee: 2, settlementFee: 0 },
    });
  });
});
