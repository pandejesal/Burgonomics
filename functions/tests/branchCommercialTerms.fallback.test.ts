import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * AR-01 closure regression: the `branches/{id}` commercial-terms fallback was
 * retired after all 28 production branches were backfilled into
 * `branch_secrets` and cleared on `branches` (2026-12-03).
 *
 * Pins two properties:
 *  - a leftover/stale commercial field on `branches` NEVER resurfaces as a
 *    money value, whether the secrets doc is missing, partial, or carries no
 *    commercial fields at all;
 *  - a settlement quote whose legacy branch fee would silently change money
 *    (fall to the default, or lose to a lower-precedence canonical monthlyFee)
 *    fails closed with the existing `SettlementError` instead of guessing,
 *    while normal migrated docs and canonical fees behave unchanged.
 */
const { store, db } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          const path = `${name}/${id}`;
          const failure = store.get(`${path}#__error`);
          if (failure) throw failure;
          return { exists: store.has(path), data: () => store.get(path) };
        },
      }),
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
  loadBranchCommercialTerms,
  resolveSettlementFeePaiseForBranch,
  resolveMonthlyFeeRawForBranch,
} from "../src/modules/settlements/branchCommercialTerms";
import { SettlementError } from "../src/modules/settlements/settlementService";
import { DEFAULT_SETTLEMENT_FEE_RUPEES } from "../src/modules/settlements/settlementMath";

beforeEach(() => {
  store.clear();
});

describe("AR-01: branches fallback retired (no stale money resurfacing)", () => {
  it("partial secrets doc: missing fields are absent, never filled from branches", async () => {
    store.set("branches/b1", {
      settlementFee: 9999,
      monthlyFee: 9999,
      royaltyPercentage: 25,
      brandRoyaltyPercent: 25,
    });
    store.set("branch_secrets/b1", { monthlyFee: 1200 });

    const { terms, fromSecrets } = await loadBranchCommercialTerms("b1", store.get("branches/b1"));
    expect(fromSecrets).toBe(true);
    expect(terms.values).toEqual({
      settlementFee: undefined,
      monthlyFee: 1200,
      royaltyPercentage: undefined,
      brandRoyaltyPercent: undefined,
    });
    expect(terms.sources).toEqual({
      settlementFee: "absent",
      monthlyFee: "branch_secrets",
      royaltyPercentage: "absent",
      brandRoyaltyPercent: "absent",
    });
  });

  it("secrets doc with no commercial fields, or missing doc: branch fields are never returned", async () => {
    const legacyBranch = { monthlyFee: 3100, settlementFee: 1700, royaltyPercentage: 7 };
    store.set("branch_secrets/b1", { petpoojaStoreId: "pp_1" });
    store.set("branch_secrets/b2", { petpoojaStoreId: "pp_2" });

    const monthly = await resolveMonthlyFeeRawForBranch("b1", legacyBranch);
    expect(monthly).toEqual({ raw: undefined, source: "absent" });
    const missingDoc = await resolveMonthlyFeeRawForBranch("b3", legacyBranch);
    expect(missingDoc).toEqual({ raw: undefined, source: "absent" });

    // Canonical 0 is honoured while a stale non-zero branch fee is ignored.
    store.set("branch_secrets/b1", { monthlyFee: 0 });
    expect(await resolveMonthlyFeeRawForBranch("b1", { monthlyFee: 3100 })).toEqual({
      raw: 0,
      source: "branch_secrets",
    });
  });

  it("pure merge ignores every branch value (canonical-only)", () => {
    const terms = resolveBranchCommercialTerms(
      { settlementFee: 1, monthlyFee: 2, royaltyPercentage: 3, brandRoyaltyPercent: 4 },
      null
    );
    for (const value of Object.values(terms.values)) expect(value).toBeUndefined();
    for (const source of Object.values(terms.sources)) expect(source).toBe("absent");
  });

  it("a secrets read error still rethrows (never a silent branch fallback)", async () => {
    const err: any = new Error("permission-denied");
    err.code = "permission-denied";
    store.set("branch_secrets/b1#__error", err);
    await expect(
      resolveMonthlyFeeRawForBranch("b1", { monthlyFee: 1800 })
    ).rejects.toThrow("permission-denied");
  });
});

describe("AR-01: legacy settlement quotes fail closed instead of defaulting silently", () => {
  it("legacy branch monthlyFee with no canonical fee throws SettlementError (503), not the default", async () => {
    let caught: unknown;
    try {
      await resolveSettlementFeePaiseForBranch("b1", { monthlyFee: 1800 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SettlementError);
    expect(caught).toMatchObject({
      code: "SETTLEMENT_COMMERCIAL_TERMS_MISSING",
      statusCode: 503,
    });
    // Never silently resolved to the documented 2500 default.
    expect(DEFAULT_SETTLEMENT_FEE_RUPEES * 100).toBe(250_000);
  });

  it("legacy branch settlementFee with no canonical settlementFee is blocked", async () => {
    await expect(
      resolveSettlementFeePaiseForBranch("b1", { settlementFee: 400 }, { secretsData: null })
    ).rejects.toMatchObject({ code: "SETTLEMENT_COMMERCIAL_TERMS_MISSING", statusCode: 503 });
  });

  it("legacy branch settlementFee is NOT silently replaced by a canonical monthlyFee", async () => {
    await expect(
      resolveSettlementFeePaiseForBranch(
        "b1",
        { settlementFee: 400 },
        { secretsData: { monthlyFee: 1000 } }
      )
    ).rejects.toBeInstanceOf(SettlementError);
  });

  it("normal migrated docs (branch cleared) resolve from canonical secrets unchanged", async () => {
    store.set("branches/b1", { name: "Surat", packagingFee: 15 });
    store.set("branch_secrets/b1", { settlementFee: 1500, monthlyFee: 1000 });

    const fee = await resolveSettlementFeePaiseForBranch("b1", store.get("branches/b1"));
    expect(fee).toMatchObject({
      feePaise: 150_000,
      source: "settlementFee",
      invalid: false,
      fromSecrets: true,
    });

    // Canonical settlementFee outranks a leftover branch monthlyFee — safe to resolve.
    const withStaleMonthly = await resolveSettlementFeePaiseForBranch(
      "b1",
      { monthlyFee: 2500 },
      { secretsData: { settlementFee: 1500 } }
    );
    expect(withStaleMonthly).toMatchObject({ feePaise: 150_000, source: "settlementFee" });

    // Canonical monthlyFee alone resolves when the branch doc has no legacy settlementFee.
    store.set("branch_secrets/b1", { monthlyFee: 1000 });
    const monthlyOnly = await resolveSettlementFeePaiseForBranch("b1", store.get("branches/b1"));
    expect(monthlyOnly).toMatchObject({ feePaise: 100_000, source: "monthlyFee" });
  });
});
