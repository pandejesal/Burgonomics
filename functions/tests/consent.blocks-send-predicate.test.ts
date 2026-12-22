import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  blocksPromotionalSend,
  blocksSend,
  type ConsentDecision,
} from "../src/modules/consent/consentGate";

/**
 * W8-R5-F3 — ONE predicate decides what a recorded consent decision means.
 *
 * `blocksSend()` was written for the W7-R5-F1 gate and never imported: both
 * real call sites (the direct-send gate and the broadcast wave) compared
 * `=== "withdrawn"` inline. Two copies of the same rule drift — the predicate
 * is now the single source of truth, used by both.
 *
 * Behaviour of the senders themselves is covered by
 * consent.promotional-gate.test.ts; these cases pin the predicate's contract and
 * the wiring, which is what had rotted.
 */

const DECISIONS: ConsentDecision[] = ["granted", "withdrawn", "absent", "unreadable"];

describe("consentGate.blocksSend", () => {
  it("blocks on exactly one decision: an explicit withdrawal", () => {
    expect(blocksSend("withdrawn")).toBe(true);
    for (const decision of DECISIONS.filter((value) => value !== "withdrawn")) {
      expect(blocksSend(decision), `${decision} must not block`).toBe(false);
    }
  });

  it("is total: every declared decision has an answer", () => {
    for (const decision of DECISIONS) {
      expect(typeof blocksSend(decision)).toBe("boolean");
    }
  });

  it("blocksPromotionalSend fails closed on withdrawal OR unreadable (H9)", () => {
    for (const decision of DECISIONS) {
      expect(blocksPromotionalSend(decision), `${decision} promotional verdict`).toBe(
        decision === "withdrawn" || decision === "unreadable"
      );
    }
  });
});

describe("W8-R5-F3: both consent call sites use the shared predicate", () => {
  const read = (relative: string) =>
    readFileSync(resolve(__dirname, relative), "utf8").replace(/\r\n/g, "\n");

  const sendGate = read("../src/modules/notifications/sendGate.ts");
  const broadcast = read("../src/modules/notifications/broadcast.ts");

  it("sendGate imports blocksSend and no longer compares the string inline", () => {
    expect(sendGate).toMatch(/import\s*\{[^}]*blocksSend[^}]*\}\s*from\s*"\.\.\/consent\/consentGate"/s);
    expect(sendGate).toContain("blocksSend(decision)");
    expect(sendGate).not.toMatch(/===\s*["']withdrawn["']/);
  });

  it("broadcast imports blocksSend and no longer compares the string inline", () => {
    expect(broadcast).toMatch(/import\s*\{[^}]*blocksSend[^}]*\}\s*from\s*"\.\.\/consent\/consentGate"/s);
    expect(broadcast).toContain("blocksSend(");
    expect(broadcast).not.toMatch(/===\s*["']withdrawn["']/);
  });
});
