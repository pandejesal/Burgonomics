import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Capture-issue listing honesty: one document can satisfy two lanes (open AND
 * regeneration-pending), and a lane that fills its 200-row bound hides the
 * rest. The list must dedupe and disclose the bound.
 */
const h = vi.hoisted(() => {
  const lanes: Record<string, any[]> = { open: [], conflict: [], regen: [] };
  const queryFor = (lane: string) => ({
    limit: () => ({
      get: async () => ({ docs: lanes[lane] ?? [] }),
    }),
  });
  const db = {
    collection: () => ({
      where: (field: string, op: string, value: any) => {
        if (field === "status" && value === "open") return queryFor("open");
        if (field === "status" && value === "conflict") return queryFor("conflict");
        if (field === "regenerationPending" && value === true) return queryFor("regen");
        throw new Error(`unexpected query ${field} ${op} ${String(value)}`);
      },
    }),
  };
  return { lanes, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, default: { db: h.db } }));

import { listCaptureIssues } from "../src/modules/payments/settlementCaptureRecovery";

const doc = (id: string, data: Record<string, any> = {}) => ({
  id,
  data: () => data,
});

beforeEach(() => {
  h.lanes.open = [];
  h.lanes.conflict = [];
  h.lanes.regen = [];
});

describe("listCaptureIssues", () => {
  it("dedupes a document that matches two lanes", async () => {
    h.lanes.open = [doc("ord_a", { status: "open", regenerationPending: true })];
    h.lanes.regen = [doc("ord_a", { status: "open", regenerationPending: true })];
    const result = await listCaptureIssues();
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].id).toBe("ord_a");
    expect(result.truncated).toBe(false);
  });

  it("discloses a saturated lane instead of calling the list complete", async () => {
    h.lanes.open = Array.from({ length: 200 }, (_, i) => doc(`ord_${i}`));
    const result = await listCaptureIssues();
    expect(result.issues).toHaveLength(200);
    expect(result.truncated).toBe(true);
    expect(result.truncatedCount).toBe(200);
  });
});
