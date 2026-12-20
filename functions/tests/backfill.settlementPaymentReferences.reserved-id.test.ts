import { describe, expect, it } from "vitest";

/**
 * W34-R5-F3: the claim document id is built from an operator-typed bank
 * reference. `encodeURIComponent` handles `/` and the `.`/`..` path ids were
 * already prefixed, but Firestore ALSO reserves the `__.*__` shape for its own
 * documents: `__NEFT__` encoded to itself and every write to it failed. Both
 * the live service and this backfill now prefix those shapes with `ref`.
 *
 * Pure planner assertions: no Firestore, no emulator, no network.
 */
import {
  claimDocId,
  planSettlementReferenceClaims,
} from "../../scripts/backfill/settlementPaymentReferences";

describe("settlementPaymentReferences claim document ids", () => {
  it("prefixes reserved id shapes and keeps the existing slash/./.. behaviour", () => {
    // R5-P3-2: reserved shapes use `ref%2E`, never `ref`, so `__NEFT__` cannot
    // alias the ordinary reference `ref__NEFT__`.
    expect(claimDocId("__NEFT__")).toBe("ref%2E__NEFT__");
    expect(claimDocId("__name__")).toBe("ref%2E__name__");
    expect(claimDocId("ref__NEFT__")).toBe("ref__NEFT__");
    expect(claimDocId("__NEFT__")).not.toBe(claimDocId("ref__NEFT__"));
    expect(claimDocId(".")).toBe("ref.");
    expect(claimDocId("..")).toBe("ref..");
    expect(claimDocId("NEFT/AXIS/1")).toBe("NEFT%2FAXIS%2F1");
    // Only a fully reserved shape is prefixed.
    expect(claimDocId("__NOT_RESERVED")).toBe("__NOT_RESERVED");
    expect(claimDocId("UTR-123")).toBe("UTR-123");
    for (const input of [
      "__NEFT__",
      "__name__",
      "ref__NEFT__",
      "ref%2E__NEFT__",
      ".",
      "..",
      "NEFT/AXIS/1",
      "__NOT_RESERVED",
      "UTR-123",
    ]) {
      const id = claimDocId(input);
      expect(id).not.toBe(".");
      expect(id).not.toBe("..");
      expect(id).not.toContain("/");
      expect(/^__.*__$/.test(id)).toBe(false);
    }
  });

  it("the planner emits the prefixed id for a __NEFT__ ledger row", () => {
    const plan = planSettlementReferenceClaims([
      {
        id: "br1_2026-11",
        branchId: "br1",
        monthKey: "2026-11",
        payments: [
          { reference: "__NEFT__", paidAtMs: 1000, settledNetPaise: 5000, recordedBy: "s" },
        ],
      },
    ]);

    expect(plan.duplicates).toEqual([]);
    expect(plan.claims).toHaveLength(1);
    expect(plan.claims[0]).toMatchObject({
      referenceKey: "__NEFT__",
      docId: "ref%2E__NEFT__",
      branchId: "br1",
      monthKey: "2026-11",
    });
  });
});
