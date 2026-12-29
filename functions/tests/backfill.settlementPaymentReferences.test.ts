import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Operational-safety update: `runBackfill` now refuses apply without a non-empty
 * `receiptPath` (previously staging apply could write unreceipted claims). The
 * apply tests below supply temp receipt paths; the unreceipted refusal is pinned
 * explicitly in its own test below.
 */
const tmpDirs: string[] = [];
function tempReceiptPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "settlement-refs-backfill-"));
  tmpDirs.push(dir);
  return path.join(dir, "receipt.json");
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

/**
 * W12-R6-F1 (P2) — the settlement payment-reference backfill must never
 * overwrite a claim. Its old read-then-set raced the live `markSettlementPaid`
 * transaction: a claim created between the get and the set was silently moved
 * to the backfill's tuple. The write is now an exclusive `create` inside a
 * transaction, and a final ALREADY_EXISTS is reported as a conflict that keeps
 * the existing tuple.
 *
 * The fake datastore below runs transactions against the CURRENT map, so the
 * `beforeClaimCreate` hook can commit a concurrent claim exactly between the
 * transaction's read (absent) and its write.
 */
vi.mock("firebase-admin/firestore", () => ({
  getFirestore: () => ({}),
  FieldPath: { documentId: () => "__name__" },
}));

import { CLAIM_COLLECTION, runBackfill } from "../../scripts/backfill/settlementPaymentReferences";

const ALREADY_EXISTS = Object.assign(
  new Error("6 ALREADY_EXISTS: Document already exists"),
  { code: 6 }
);

interface FakeOptions {
  /** Runs once, just before the first claim create: a concurrent commit. */
  beforeClaimCreate?: (docs: Map<string, any>) => void;
}

function makeFakeDb(
  ledgers: Array<[string, any]>,
  options: FakeOptions = {}
): { db: any; docs: Map<string, any>; writes: Array<{ path: string; data: any }> } {
  const docs = new Map<string, any>(ledgers.map(([p, d]) => [p, structuredClone(d)]));
  const writes: Array<{ path: string; data: any }> = [];
  let hooked = false;

  const docRef = (collection: string, id: string) => {
    const docPath = `${collection}/${id}`;
    return {
      id,
      path: docPath,
      get: async () => ({ exists: docs.has(docPath), data: () => docs.get(docPath) }),
      set: async (data: any) => {
        writes.push({ path: docPath, data });
        docs.set(docPath, { ...(docs.get(docPath) || {}), ...data });
      },
      // Throws SYNCHRONOUSLY on an existing document, like the real SDK's
      // transaction `create`; the promise form matters only outside a tx.
      create: (data: any) => {
        if (!hooked && options.beforeClaimCreate) {
          hooked = true;
          options.beforeClaimCreate(docs);
        }
        if (docs.has(docPath)) throw ALREADY_EXISTS;
        writes.push({ path: docPath, data });
        docs.set(docPath, structuredClone(data));
        return Promise.resolve();
      },
    };
  };

  const query = (name: string) => ({
    orderBy: () => query(name),
    limit: () => query(name),
    startAfter: () => query(name),
    get: async () => ({
      docs: [...docs.entries()]
        .filter(([p]) => p.startsWith(`${name}/`))
        .map(([p, data]) => ({ id: p.slice(name.length + 1), data: () => data })),
    }),
  });

  const db: any = {
    collection: (name: string) => ({ ...query(name), doc: (id: string) => docRef(name, id) }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        create: (ref: any, data: any) => ref.create(data),
        set: (ref: any, data: any) => ref.set(data),
      }),
  };

  return { db, docs, writes };
}

const ledger = (over: Record<string, any> = {}) => ({
  branchId: "br1",
  monthKey: "2026-11",
  payments: [
    { reference: "utr 123", paidAtMs: 1_000, settledNetPaise: 5_000, recordedBy: "staff_a" },
  ],
  ...over,
});

describe("settlementPaymentReferences backfill", () => {
  it("apply creates one claim for a normalised reference", async () => {
    const { db, docs, writes } = makeFakeDb([["settlement_payments/br1_2026-11", ledger()]]);

    const result = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(result.written).toBe(1);
    expect(result.alreadyClaimed).toBe(0);
    expect(result.conflicts).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe(`${CLAIM_COLLECTION}/UTR%20123`);
    expect(docs.get(`${CLAIM_COLLECTION}/UTR%20123`)).toMatchObject({
      referenceKey: "UTR 123",
      branchId: "br1",
      monthKey: "2026-11",
      paidAtMs: 1_000,
      settledNetPaise: 5_000,
      recordedBy: "staff_a",
      source: "backfill:settlementPaymentReferences",
    });
  });

  it("plan mode reports but never writes", async () => {
    const { db, writes } = makeFakeDb([["settlement_payments/br1_2026-11", ledger()]]);

    const result = await runBackfill(db, { apply: false });

    expect(result.mode).toBe("plan");
    expect(result.plannedClaims).toBe(1);
    expect(result.written).toBe(0);
    expect(writes).toHaveLength(0);
  });

  it("refuses an apply without a non-empty receipt path (zero writes)", async () => {
    const { db, writes } = makeFakeDb([["settlement_payments/br1_2026-11", ledger()]]);
    await expect(runBackfill(db, { apply: true })).rejects.toThrow(/receiptPath/);
    await expect(runBackfill(db, { apply: true, receiptPath: "  " })).rejects.toThrow(/receiptPath/);
    expect(writes).toHaveLength(0);
  });

  it("a claim created between the read and the write is never overwritten", async () => {
    const original = {
      referenceKey: "UTR 123",
      branchId: "br9",
      monthKey: "2026-01",
      paidAtMs: 42,
      settledNetPaise: 900,
    };
    const { db, docs, writes } = makeFakeDb([["settlement_payments/br1_2026-11", ledger()]], {
      beforeClaimCreate: (claims) => {
        // A live markSettlementPaid commits after our transaction read the
        // claim as absent but before our write.
        claims.set(`${CLAIM_COLLECTION}/UTR%20123`, original);
      },
    });

    const result = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(result.written).toBe(0);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({
      referenceKey: "UTR 123",
      owners: [{ branchId: "br9", monthKey: "2026-01", paidAtMs: 42 }],
    });
    // The concurrent owner's tuple survives byte for byte.
    expect(docs.get(`${CLAIM_COLLECTION}/UTR%20123`)).toEqual(original);
    expect(writes).toHaveLength(0);
  });

  it("replaying the same plan is a no-op, not a conflict", async () => {
    const { db, writes } = makeFakeDb([["settlement_payments/br1_2026-11", ledger()]]);

    const first = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });
    const second = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(first.written).toBe(1);
    expect(second.written).toBe(0);
    expect(second.alreadyClaimed).toBe(1);
    expect(second.conflicts).toEqual([]);
    expect(writes).toHaveLength(1);
  });

  it("reports an existing different claim in plan mode too", async () => {
    const { db } = makeFakeDb([["settlement_payments/br1_2026-11", ledger()]]);
    await db
      .collection(CLAIM_COLLECTION)
      .doc("UTR%20123")
      .create({ branchId: "br9", monthKey: "2026-01", paidAtMs: 42 });

    const result = await runBackfill(db, { apply: false });

    expect(result.written).toBe(0);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].owners[0]).toMatchObject({ branchId: "br9", monthKey: "2026-01" });
  });
});
