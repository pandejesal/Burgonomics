import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * P3-1: dispatch-cancel intent/outcome is server-only. These fields are
 * written by functions/src/modules/dispatch (dispatch.router,
 * dispatch.cancelPending, shadowfax.reconcile); a branch/brand client must
 * not clear a pending provider cancel, forge an outcome, or silence the
 * staff alert. The emulator suites stay runnable; this static contract pins
 * the key list in the canonical rules file.
 */
const rules = readFileSync(resolve(__dirname, "../..", "firestore.rules"), "utf8");
const block = rules.slice(
  rules.indexOf("function orderServerOwnedKeys()"),
  rules.indexOf("function ", rules.indexOf("function orderServerOwnedKeys()") + 10)
);

const DISPATCH_CANCEL_KEYS = [
  "dispatchPendingCancel",
  "dispatchProviderCancel",
  "dispatchCancelPending",
  "dispatchCancelAlert",
];

describe("P3-1 — rules: dispatch-cancel state is server-owned", () => {
  it("lists every dispatch-cancel field in orderServerOwnedKeys()", () => {
    for (const key of DISPATCH_CANCEL_KEYS) {
      expect(block, `missing ${key}`).toContain(`'${key}'`);
    }
  });

  it("is enforced by both staff update arms", () => {
    expect(rules.match(/affectedKeys\(\)\.hasAny\(orderServerOwnedKeys\(\)\)/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
