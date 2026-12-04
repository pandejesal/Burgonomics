import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { control, savedDocs, snapshots } = vi.hoisted(() => ({
  control: {
    failReconciliationSet: null as any,
    failSnapshot: null as any,
  },
  savedDocs: new Map<string, any>(),
  snapshots: [] as any[],
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snap: any) => {
    snapshots.push(snap);
    if (control.failSnapshot) throw control.failSnapshot;
    return "snap_mint_recon";
  }),
}));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: (col: string) => ({
      doc: (id: string) => ({
        id,
        path: `${col}/${id}`,
        set: vi.fn(async (data: any, opts?: any) => {
          if (col === "payment_intent_reconciliation" && control.failReconciliationSet) {
            throw control.failReconciliationSet;
          }
          const path = `${col}/${id}`;
          const prev = savedDocs.get(path);
          savedDocs.set(path, opts?.merge && prev ? { ...prev, ...data } : { ...data });
        }),
      }),
    }),
  },
}));

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "SERVER_TS",
  },
}));

import { captureErrorSnapshot } from "../src/core/errors";
import * as razorpayService from "../src/modules/payments/razorpay.service";

describe("razorpay.service recordMintReconciliation dual-failure handling", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    control.failReconciliationSet = null;
    control.failSnapshot = null;
    savedDocs.clear();
    snapshots.length = 0;
    vi.mocked(captureErrorSnapshot).mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("fail only the reconciliation set -> snapshot is still attempted and no throw", async () => {
    control.failReconciliationSet = Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 });

    await expect(
      (razorpayService as any).recordMintReconciliation({
        razorpayOrderId: "order_rzp_single_fail",
        orderId: "ord_single_fail",
        reason: "intent_store_failed",
        status: "needs_review",
        error: new Error("intent write failed"),
      })
    ).resolves.toBeUndefined();

    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(snapshots[0]).toMatchObject({
      severity: "high",
      orderId: "ord_single_fail",
    });
  });

  it("fail both the reconciliation set and captureErrorSnapshot -> logs error with both codes and rejects with 503", async () => {
    control.failReconciliationSet = Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 });
    control.failSnapshot = Object.assign(new Error("UNAVAILABLE"), { code: 14 });

    const err: any = await (razorpayService as any)
      .recordMintReconciliation({
        razorpayOrderId: "order_rzp_dual_fail",
        orderId: "ord_dual_fail",
        reason: "intent_store_failed",
        status: "persistence_unknown",
        error: new Error("intent write failed"),
      })
      .then(
        (v: any) => ({ unexpectedSuccess: v }),
        (e: any) => e
      );

    expect(err.unexpectedSuccess).toBeUndefined();
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe("PAYMENT_RECONCILIATION_UNAVAILABLE");

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\b9\b/);
    expect(errorLogs).toMatch(/\b14\b/);
  });
});
