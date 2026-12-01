import { describe, expect, it } from "vitest";
import {
  reportPosSyncDivergenceSchema,
  resolvePosSyncDivergenceSchema,
} from "../src/core/validation";

/**
 * Route-boundary validation for the POS divergence ledger (the two writes that
 * are the ONLY writers of `pos_sync_divergences` — firestore.rules denies every
 * client write).
 *
 * `itemId` is the Petpooja item id and is concatenated into the row id
 * (`{branchId}_{itemId}`), so it is pinned to the doc-id charset here: a slash
 * would path-escape the write, and an unbounded value would mint a doc id no
 * reader can query. `lastError` is rendered verbatim to staff, so it is bounded
 * at the boundary rather than at each reader.
 */
describe("reportPosSyncDivergenceSchema", () => {
  const valid = {
    branchId: "branch_one",
    itemId: "pp_paneer",
    productId: "prod_paneer",
    wantInStock: false,
    lastError: "petpooja 503",
    attemptedAtMs: 1_700_000_000_000,
  };

  it("accepts the documented body", () => {
    expect(reportPosSyncDivergenceSchema.safeParse(valid).success).toBe(true);
  });

  it("accepts a first-failure report with no attempt timestamp and no product id", () => {
    expect(
      reportPosSyncDivergenceSchema.safeParse({
        branchId: "branch_one",
        itemId: "7532306",
        wantInStock: true,
      }).success,
    ).toBe(true);
  });

  it("rejects a missing/empty branchId or itemId", () => {
    expect(reportPosSyncDivergenceSchema.safeParse({ ...valid, branchId: "" }).success).toBe(false);
    expect(reportPosSyncDivergenceSchema.safeParse({ ...valid, itemId: "" }).success).toBe(false);
    const { branchId: _b, ...noBranch } = valid;
    expect(reportPosSyncDivergenceSchema.safeParse(noBranch).success).toBe(false);
  });

  it("rejects a non-boolean wantInStock (never coerced)", () => {
    expect(reportPosSyncDivergenceSchema.safeParse({ ...valid, wantInStock: "false" }).success).toBe(
      false,
    );
    expect(reportPosSyncDivergenceSchema.safeParse({ ...valid, wantInStock: 0 }).success).toBe(false);
  });

  it("rejects an id that could escape the doc-id path or exceed it", () => {
    expect(reportPosSyncDivergenceSchema.safeParse({ ...valid, itemId: "pp/paneer" }).success).toBe(
      false,
    );
    expect(reportPosSyncDivergenceSchema.safeParse({ ...valid, itemId: "a".repeat(129) }).success).toBe(
      false,
    );
    expect(
      reportPosSyncDivergenceSchema.safeParse({ ...valid, productId: "prod/paneer" }).success,
    ).toBe(false);
  });

  it("bounds the staff-visible error text", () => {
    expect(
      reportPosSyncDivergenceSchema.safeParse({ ...valid, lastError: "x".repeat(301) }).success,
    ).toBe(false);
    expect(
      reportPosSyncDivergenceSchema.safeParse({ ...valid, lastError: "x".repeat(300) }).success,
    ).toBe(true);
  });

  it("rejects a nonsensical attempt timestamp", () => {
    expect(
      reportPosSyncDivergenceSchema.safeParse({ ...valid, attemptedAtMs: -1 }).success,
    ).toBe(false);
    expect(
      reportPosSyncDivergenceSchema.safeParse({ ...valid, attemptedAtMs: 1.5 }).success,
    ).toBe(false);
  });

  it("strips unknown keys instead of writing them to the document", () => {
    const parsed = reportPosSyncDivergenceSchema.parse({
      ...valid,
      attempts: 99,
      branchId_ownedByClient: "forged",
    });
    expect(parsed).toEqual(valid);
  });
});

describe("resolvePosSyncDivergenceSchema", () => {
  it("accepts a clear by outlet + POS item", () => {
    expect(
      resolvePosSyncDivergenceSchema.safeParse({ branchId: "branch_one", itemId: "pp_paneer" })
        .success,
    ).toBe(true);
  });

  it("requires both identifiers", () => {
    expect(resolvePosSyncDivergenceSchema.safeParse({ branchId: "branch_one" }).success).toBe(false);
    expect(resolvePosSyncDivergenceSchema.safeParse({ itemId: "pp_paneer" }).success).toBe(false);
    expect(
      resolvePosSyncDivergenceSchema.safeParse({ branchId: "branch_one", itemId: "pp/paneer" })
        .success,
    ).toBe(false);
  });

  it("never accepts a body-supplied `productId` as an identity", () => {
    // The row is keyed by the POS item id; a stray productId is dropped, so a
    // caller cannot clear a row by naming a different product.
    const parsed = resolvePosSyncDivergenceSchema.parse({
      branchId: "branch_one",
      itemId: "pp_paneer",
      productId: "prod_other",
    });
    expect(parsed).toEqual({ branchId: "branch_one", itemId: "pp_paneer" });
  });
});
