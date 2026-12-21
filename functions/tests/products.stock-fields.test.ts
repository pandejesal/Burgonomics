import { describe, it, expect } from "vitest";
import {
  PRODUCT_STOCK_FIELDS,
  effectiveStockValue,
  hasStockTripletChanged,
  stockVersionOf,
} from "../src/modules/products/stockFields";

/**
 * The triplet helpers are the ONE definition every reader/writer shares.
 *
 * `effectiveStockValue` must fail CLOSED on a present flag that is not
 * strictly `true`: the old `every(v => v !== false)` read `0`, `"false"`,
 * `"true"` and objects as AVAILABLE. Only `undefined`/`null` mean "not
 * asserted" (legacy docs that carry a subset of the triplet).
 */

describe("effectiveStockValue", () => {
  it("is true when every present flag is true", () => {
    expect(effectiveStockValue({ inStock: true, isAvailable: true, available: true })).toBe(true);
  });

  it("keeps legacy docs: a subset of flags is judged by the flags present", () => {
    expect(effectiveStockValue({ inStock: true })).toBe(true);
    expect(effectiveStockValue({ inStock: true, isAvailable: null, available: undefined })).toBe(true);
    expect(effectiveStockValue({ isAvailable: true })).toBe(true);
  });

  it("is false when any present flag is false", () => {
    expect(effectiveStockValue({ inStock: true, isAvailable: false })).toBe(false);
    expect(effectiveStockValue({ inStock: false })).toBe(false);
  });

  it("fails closed on a present non-boolean flag instead of reading it as available", () => {
    expect(effectiveStockValue({ inStock: 0, isAvailable: true })).toBe(false);
    expect(effectiveStockValue({ inStock: "false", isAvailable: true })).toBe(false);
    expect(effectiveStockValue({ inStock: "true", isAvailable: true })).toBe(false);
    expect(effectiveStockValue({ inStock: true, available: {} })).toBe(false);
    expect(effectiveStockValue({ inStock: 1 })).toBe(false);
  });

  it("fails closed when valid and invalid flags are mixed", () => {
    expect(
      effectiveStockValue({ inStock: true, isAvailable: true, available: "false" }),
    ).toBe(false);
    expect(
      effectiveStockValue({ inStock: true, isAvailable: 1, available: false }),
    ).toBe(false);
  });

  it("is undefined when nothing is asserted", () => {
    expect(effectiveStockValue({})).toBeUndefined();
    expect(effectiveStockValue({ inStock: undefined, isAvailable: null })).toBeUndefined();
    expect(effectiveStockValue({ name: "Burger", price: 200 })).toBeUndefined();
    expect(effectiveStockValue(null)).toBeUndefined();
    expect(effectiveStockValue(undefined)).toBeUndefined();
    expect(effectiveStockValue("products/x" as any)).toBeUndefined();
  });

  it("covers the whole canonical triplet", () => {
    expect(PRODUCT_STOCK_FIELDS).toEqual(["inStock", "isAvailable", "available"]);
    for (const field of PRODUCT_STOCK_FIELDS) {
      expect(effectiveStockValue({ [field]: false })).toBe(false);
      expect(effectiveStockValue({ [field]: true })).toBe(true);
    }
  });
});

describe("stockVersionOf", () => {
  it("reads a numeric or numeric-string version", () => {
    expect(stockVersionOf({ stockVersion: 7 })).toBe(7);
    expect(stockVersionOf({ stockVersion: "7" })).toBe(7);
    expect(stockVersionOf({ stockVersion: 7.5 })).toBe(7.5);
  });

  it("normalises absence and garbage to 0, never NaN", () => {
    expect(stockVersionOf({})).toBe(0);
    expect(stockVersionOf(null)).toBe(0);
    expect(stockVersionOf(undefined)).toBe(0);
    expect(stockVersionOf({ stockVersion: "" })).toBe(0);
    expect(stockVersionOf({ stockVersion: "not-a-version" })).toBe(0);
    expect(stockVersionOf({ stockVersion: Number.NaN })).toBe(0);
    expect(stockVersionOf({ stockVersion: Number.POSITIVE_INFINITY })).toBe(0);
    expect(stockVersionOf({ stockVersion: {} })).toBe(0);
    // A Firestore Timestamp (or any object) is not a version.
    expect(stockVersionOf({ stockVersion: { seconds: 10, nanoseconds: 0 } })).toBe(0);
  });

  it("treats 0 and a missing version the same", () => {
    expect(stockVersionOf({ stockVersion: 0 })).toBe(stockVersionOf({}));
  });
});

describe("hasStockTripletChanged", () => {
  it("detects a change in any one flag", () => {
    const before = { inStock: true, isAvailable: true, available: true };
    expect(hasStockTripletChanged(before, { ...before, inStock: false })).toBe(true);
    expect(hasStockTripletChanged(before, { ...before, isAvailable: false })).toBe(true);
    expect(hasStockTripletChanged(before, { ...before, available: false })).toBe(true);
  });

  it("is false when the triplet (and unrelated fields) are unchanged", () => {
    const before = { inStock: true, isAvailable: true, available: true };
    expect(hasStockTripletChanged(before, { ...before, name: "Renamed", stockVersion: 9 })).toBe(false);
    expect(hasStockTripletChanged({}, {})).toBe(false);
  });

  it("ignores a missing side: there is no triplet to compare", () => {
    expect(hasStockTripletChanged(null, { inStock: true })).toBe(false);
    expect(hasStockTripletChanged({ inStock: true }, undefined)).toBe(false);
  });
});
