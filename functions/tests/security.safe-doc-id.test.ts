import { describe, expect, it } from "vitest";
import { isSafeDocId } from "../src/core/security";

/**
 * W34-R5-F3: `isSafeDocId` guarded `/` and empty ids but accepted the
 * `__.*__` shape Firestore reserves for itself, so a webhook-supplied value
 * like `__NEFT__` passed the guard and then failed the write inside a
 * transaction (a 500 no retry can fix).
 */
describe("isSafeDocId", () => {
  it("accepts ordinary webhook-safe ids", () => {
    expect(isSafeDocId("evt_proc_1")).toBe(true);
    expect(isSafeDocId("payout_br_surat_2026-11_v001_a1")).toBe(true);
  });

  it("refuses Firestore-reserved __.*__ ids even though they are alphanumeric", () => {
    expect(isSafeDocId("__NEFT__")).toBe(false);
    expect(isSafeDocId("__name__")).toBe(false);
    expect(isSafeDocId("__x__")).toBe(false);
    // Only the fully reserved shape is refused; a leading underscore is fine.
    expect(isSafeDocId("__foo")).toBe(true);
    expect(isSafeDocId("foo__")).toBe(true);
  });

  it("keeps refusing path-unsafe and empty ids", () => {
    expect(isSafeDocId("a/b")).toBe(false);
    expect(isSafeDocId("a.b")).toBe(false);
    expect(isSafeDocId("")).toBe(false);
    expect(isSafeDocId(null)).toBe(false);
    expect(isSafeDocId(42)).toBe(false);
  });
});
