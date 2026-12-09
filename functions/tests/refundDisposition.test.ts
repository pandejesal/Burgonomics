import { describe, it, expect, vi, beforeEach } from "vitest";

// Loop 7/120: drives the REAL disposeRefundRequest against a mocked
// Firestore — the reject path must prove it records server-side and refuses
// missing/settled requests loudly.
//
// The mock models Firestore's optimistic concurrency: runTransaction re-runs
// its callback (discarding that attempt's writes) when a document it read was
// modified before commit. That is what makes the interleave tests meaningful —
// a read-then-write implementation cannot pass them.

const { mockDb, savedDocs, docVersions, docReads, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  // Per-document version counter: bumped by every committed write, used by
  // runTransaction to detect "something changed under me" and retry.
  const docVersions: Record<string, number> = {};
  // Per-document read counter: proves a transaction attempt was re-run after
  // contention (Firestore semantics) instead of blind-writing the stale read.
  const docReads: Record<string, number> = {};
  const hooks: { beforeCommit?: (attempt: number) => void | Promise<void> } = {};

  const bump = (path: string) => {
    docVersions[path] = (docVersions[path] ?? 0) + 1;
  };
  const snapshotOf = (path: string) => {
    docReads[path] = (docReads[path] ?? 0) + 1;
    return {
      path,
      exists: !!savedDocs[path],
      data: () => savedDocs[path] || {},
    };
  };
  const writeDoc = (path: string, data: any, options?: any) => {
    savedDocs[path] =
      options?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
    bump(path);
  };

  const docRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    return {
      id: docId,
      path,
      get: vi.fn(async () => snapshotOf(path)),
      set: vi.fn(async (data: any, options?: any) => writeDoc(path, data, options)),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
        bump(path);
      }),
    };
  };

  const runTransaction = vi.fn(async (callback: (tx: any) => Promise<any>) => {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const readVersions: Record<string, number> = {};
      const pendingWrites: Array<() => void> = [];
      const tx = {
        get: vi.fn(async (ref: any) => {
          // Record the version read; if it moves before commit we retry.
          readVersions[ref.path] = docVersions[ref.path] ?? 0;
          return snapshotOf(ref.path);
        }),
        set: vi.fn((ref: any, data: any, options?: any) => {
          pendingWrites.push(() => writeDoc(ref.path, data, options));
        }),
        update: vi.fn((ref: any, data: any) => {
          pendingWrites.push(() => {
            savedDocs[ref.path] = { ...(savedDocs[ref.path] || {}), ...data };
            bump(ref.path);
          });
        }),
      };
      const result = await callback(tx);
      if (hooks.beforeCommit) await hooks.beforeCommit(attempt);
      const stale = Object.entries(readVersions).some(
        ([path, version]) => (docVersions[path] ?? 0) !== version
      );
      if (stale) {
        // Contention: drop this attempt's writes and re-run against fresh state.
        continue;
      }
      for (const write of pendingWrites) write();
      return result;
    }
    throw new Error("mock runTransaction: contention never resolved");
  });

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId?: string) => docRef(colName, docId || `mock_${Math.random().toString(36).slice(2, 8)}`),
    }),
    runTransaction,
  };
  return { mockDb, savedDocs, docVersions, docReads, hooks };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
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

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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

import { disposeRefundRequest } from "../src/modules/payments/refundRequests";

describe("disposeRefundRequest", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    for (const key of Object.keys(docVersions)) delete docVersions[key];
    for (const key of Object.keys(docReads)) delete docReads[key];
    hooks.beforeCommit = undefined;
  });

  it("rejects a PENDING request and records reason + decider", async () => {
    savedDocs["refunds/rf_1"] = {
      orderId: "ord_1",
      amountPaise: 5000,
      status: "PENDING",
    };
    const res = await disposeRefundRequest({
      refundId: "rf_1",
      reason: "Duplicate request",
      decidedBy: "finance_1",
    });
    expect(res).toMatchObject({ id: "rf_1", status: "REJECTED" });
    expect(savedDocs["refunds/rf_1"].disposition).toMatchObject({
      decision: "rejected",
      reason: "Duplicate request",
      decidedBy: "finance_1",
    });
  });

  it("404s a missing request (no silent no-op)", async () => {
    await expect(
      disposeRefundRequest({ refundId: "rf_missing", reason: "x" })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("409s an already-settled request (no rewrite of COMPLETED rows)", async () => {
    savedDocs["refunds/rf_done"] = { orderId: "ord_2", status: "COMPLETED" };
    await expect(
      disposeRefundRequest({ refundId: "rf_done", reason: "changed mind" })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(savedDocs["refunds/rf_done"].disposition).toBeUndefined();
  });

  it("409s when an auto-refund completes the row between the read and the commit", async () => {
    savedDocs["refunds/rf_race"] = { orderId: "ord_race", status: "PENDING" };
    let interleaved = false;
    // Land the COMPLETED write after the transaction has read PENDING and
    // before it commits — exactly the window the old read-then-write had.
    hooks.beforeCommit = () => {
      if (interleaved) return;
      interleaved = true;
      savedDocs["refunds/rf_race"] = {
        ...savedDocs["refunds/rf_race"],
        status: "COMPLETED",
        gatewayRefundId: "pay_race_1",
      };
      docVersions["refunds/rf_race"] = (docVersions["refunds/rf_race"] ?? 0) + 1;
    };

    await expect(
      disposeRefundRequest({ refundId: "rf_race", reason: "kitchen closed" })
    ).rejects.toMatchObject({ statusCode: 409, code: "REFUND_REQUEST_NOT_PENDING" });

    // The race really was injected, and the service re-read inside the
    // transaction after Firestore reported the contention: the refund doc is
    // read on the stale attempt AND on the retry, which is only possible when
    // the check-and-set runs inside runTransaction. A read-then-write
    // implementation would read once and blindly overwrite COMPLETED.
    expect(interleaved).toBe(true);
    expect(docReads["refunds/rf_race"]).toBe(2);
    expect(savedDocs["refunds/rf_race"].status).toBe("COMPLETED");
    expect(savedDocs["refunds/rf_race"].gatewayRefundId).toBe("pay_race_1");
    expect(savedDocs["refunds/rf_race"].disposition).toBeUndefined();
  });

  it("lets exactly one of two concurrent disposes win; the loser gets 409", async () => {
    savedDocs["refunds/rf_double"] = { orderId: "ord_double", status: "PENDING" };
    const reasons = ["duplicate a", "duplicate b"];

    const outcomes = await Promise.allSettled([
      disposeRefundRequest({ refundId: "rf_double", reason: reasons[0], decidedBy: "staff_a" }),
      disposeRefundRequest({ refundId: "rf_double", reason: reasons[1], decidedBy: "staff_b" }),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
      code: "REFUND_REQUEST_NOT_PENDING",
    });

    // The single disposition belongs to the winner — the loser wrote nothing.
    const winnerIndex = outcomes.findIndex((o) => o.status === "fulfilled");
    expect(savedDocs["refunds/rf_double"].status).toBe("REJECTED");
    expect(savedDocs["refunds/rf_double"].disposition).toMatchObject({
      decision: "rejected",
      reason: reasons[winnerIndex],
    });
  });

  it("still denies a scoped caller outside the order's branch (guard runs in the tx)", async () => {
    savedDocs["refunds/rf_scope"] = { orderId: "ord_scope", status: "PENDING" };
    savedDocs["orders/ord_scope"] = { branchId: "br_2" };

    await expect(
      disposeRefundRequest({
        refundId: "rf_scope",
        reason: "x",
        caller: { uid: "u1", role: "branch_staff", branchIds: ["br_1"] },
      })
    ).rejects.toThrow(/outside your assigned branches/);

    expect(savedDocs["refunds/rf_scope"].status).toBe("PENDING");
    expect(savedDocs["refunds/rf_scope"].disposition).toBeUndefined();
  });

  // A machine-cut cancel refund is the capture the branch is paid for. A
  // branch rejection leaves the capture undeducted from settlement (and for
  // counter-UPI the till keeps the money), so only brand/support may dispose.
  it.each([
    ["ownership", { ownership: "machine" }],
    ["order-cancel source", { source: "order_cancel" }],
  ])("403s branch staff disposing a %s row on their own order", async (_label, marker) => {
    savedDocs["refunds/rf_machine"] = {
      orderId: "ord_machine",
      status: "PENDING",
      amountPaise: 10_900,
      ...marker,
    };
    savedDocs["orders/ord_machine"] = { branchId: "br_machine" };

    await expect(
      disposeRefundRequest({
        refundId: "rf_machine",
        reason: "not needed",
        caller: { uid: "till_1", role: "branch_staff", branchIds: ["br_machine"] },
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "REFUND_DISPOSE_BRAND_ONLY" });

    expect(savedDocs["refunds/rf_machine"].status).toBe("PENDING");
    expect(savedDocs["refunds/rf_machine"].disposition).toBeUndefined();
  });

  it.each([
    ["brand_owner", { uid: "brand_1", role: "brand_owner", branchIds: [] }],
    ["support", { uid: "support_1", role: "support", branchIds: [] }],
  ])("lets %s dispose a machine row on any branch", async (_label, caller) => {
    savedDocs["refunds/rf_machine_global"] = {
      orderId: "ord_machine_global",
      status: "PENDING",
      ownership: "machine",
      source: "order_cancel",
      channel: "counter_upi",
    };
    savedDocs["orders/ord_machine_global"] = { branchId: "br_global" };

    const res = await disposeRefundRequest({
      refundId: "rf_machine_global",
      reason: "already returned at the counter",
      caller: caller as any,
    });

    expect(res).toMatchObject({ id: "rf_machine_global", status: "REJECTED" });
    expect(savedDocs["refunds/rf_machine_global"].status).toBe("REJECTED");
  });

  it("keeps human-created rows disposable by branch staff on their own branch", async () => {
    savedDocs["refunds/rf_human"] = {
      orderId: "ord_human",
      status: "PENDING",
      ownership: "human",
    };
    savedDocs["orders/ord_human"] = { branchId: "br_human" };

    const res = await disposeRefundRequest({
      refundId: "rf_human",
      reason: "duplicate request",
      caller: { uid: "till_1", role: "branch_staff", branchIds: ["br_human"] },
    });

    expect(res).toMatchObject({ id: "rf_human", status: "REJECTED" });
  });
});
