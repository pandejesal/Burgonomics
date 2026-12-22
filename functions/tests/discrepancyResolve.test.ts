import { describe, it, expect, vi, beforeEach } from "vitest";

// Loop 25/120: drives the REAL resolveDiscrepancy against a mocked
// Firestore — resolution must record server-side and refuse missing/settled
// rows loudly.

const { mockDb, savedDocs, control } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const control: { beforeTransaction?: () => void } = {};
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] =
        options?.merge && savedDocs[docPath] ? { ...savedDocs[docPath], ...data } : data;
    }),
    update: vi.fn(async (data: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] = { ...(savedDocs[docPath] || {}), ...data };
    }),
  });
  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) => docRef(colName, docId || `mock_${Math.random().toString(36).slice(2, 8)}`),
    }),
    // Mirrors real transaction semantics for this lane: the closure runs
    // against the CURRENT store, so a row resolved by anyone else before the
    // closure's read is observed (the loser gets 409, never a silent rewrite).
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      control.beforeTransaction?.();
      return fn({
        get: (ref: any) => ref.get(),
        update: (ref: any, data: any) => ref.update(data),
        set: (ref: any, data: any, options?: any) => ref.set(data, options),
      });
    },
  };
  return { mockDb, savedDocs, control };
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

import { resolveDiscrepancy } from "../src/modules/payments/discrepancies";

describe("resolveDiscrepancy", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it("resolves a needs_review row with an attributed record", async () => {
    savedDocs["payment_discrepancies/dis_1"] = {
      orderId: "ord_1",
      reason: "AMOUNT_MISMATCH",
      status: "needs_review",
    };
    const res = await resolveDiscrepancy({
      discrepancyId: "dis_1",
      resolution: "refunded",
      note: "Released via Razorpay",
      decidedBy: "finance_1",
    });
    expect(res).toMatchObject({ id: "dis_1", status: "RESOLVED" });
    expect(savedDocs["payment_discrepancies/dis_1"].resolution).toMatchObject({
      decision: "refunded",
      note: "Released via Razorpay",
      decidedBy: "finance_1",
    });
  });

  it("404s a missing row (no silent no-op)", async () => {
    await expect(
      resolveDiscrepancy({ discrepancyId: "dis_missing", resolution: "resolved" })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("409s an already-resolved row (no rewrite)", async () => {
    savedDocs["payment_discrepancies/dis_done"] = { orderId: "ord_2", status: "resolved" };
    await expect(
      resolveDiscrepancy({ discrepancyId: "dis_done", resolution: "resolved" })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(savedDocs["payment_discrepancies/dis_done"].resolution).toBeUndefined();
  });

  it("refuses a second resolution that lands between the caller's read and the write", async () => {
    savedDocs["payment_discrepancies/dis_race"] = {
      orderId: "ord_3",
      status: "needs_review",
    };
    // Another staff member (or a retry) resolves the row after our pre-read and
    // before the transaction's read. The loser must 409 instead of overwriting
    // the first decision.
    control.beforeTransaction = () => {
      savedDocs["payment_discrepancies/dis_race"] = {
        ...savedDocs["payment_discrepancies/dis_race"],
        status: "resolved",
        resolution: { decision: "first", decidedBy: "staff_a" },
      };
      control.beforeTransaction = undefined;
    };
    await expect(
      resolveDiscrepancy({
        discrepancyId: "dis_race",
        resolution: "second",
        decidedBy: "staff_b",
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(savedDocs["payment_discrepancies/dis_race"].resolution).toMatchObject({
      decision: "first",
      decidedBy: "staff_a",
    });
  });
});
