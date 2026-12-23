/**
 * Calendar-year cutoff used by age retention.
 *
 * Two mechanical defects: `setFullYear` ran in the process zone (so the cutoff
 * instant could shift) and 29 February normalized to 1 March in a non-leap
 * target year, placing the cutoff one day AFTER the anniversary (a record was
 * retained one extra day). Neither can erase data early; both are pinned here.
 */
import { describe, expect, it } from "vitest";
import { yearsAgoCutoff } from "../src/modules/ops/ageRetention";

describe("yearsAgoCutoff", () => {
  it("subtracts calendar years without shifting the instant", () => {
    const now = Date.UTC(2026, 11, 8, 4, 30, 0);
    const cutoff = yearsAgoCutoff(now, 8);
    expect(cutoff.getUTCFullYear()).toBe(2018);
    expect(cutoff.getUTCMonth()).toBe(11);
    expect(cutoff.getUTCDate()).toBe(8);
    expect(cutoff.getUTCHours()).toBe(4);
    expect(cutoff.getUTCMinutes()).toBe(30);
  });

  it("clamps 29 February to 28 February in a non-leap target year", () => {
    // 2024 is a leap year; 2021 is not.
    const now = Date.UTC(2024, 1, 29, 12, 0, 0);
    const cutoff = yearsAgoCutoff(now, 3);
    expect(cutoff.getUTCFullYear()).toBe(2021);
    expect(cutoff.getUTCMonth()).toBe(1);
    expect(cutoff.getUTCDate()).toBe(28);
    // Never AFTER the true anniversary.
    expect(cutoff.getTime()).toBeLessThanOrEqual(
      new Date(Date.UTC(2021, 1, 29, 12, 0, 0)).getTime() + 1,
    );
  });
});
