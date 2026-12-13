import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression tests for two payout defects:
 *  1. settle/reverse updated only the payout record's original statement.
 *     When that statement had been superseded, the CURRENT statement's
 *     outstandingPaise/paidStatus stayed stale (a reversal after regeneration
 *     left the current statement at outstanding 0, blocking re-payout).
 *  2. applyGatewayPayoutEntity let a terminal entity status outrank a
 *     contradictory signed terminal webhook event, settling money the
 *     signed event said had failed.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && (value as any).__delete === true) delete base[key];
      else if (value && typeof value === "object" && typeof (value as any).__inc === "number")
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
      else base[key] = value;
    }
    savedDocs[path] = base;
  };
  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, opts?: any) => applyWrites(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("ALREADY_EXISTS");
          err.code = "already-exists";
          throw err;
        }
        applyWrites(path, data, false);
      },
      update: async (data: any) => applyWrites(path, data, true),
    };
  };
  const makeQuery = (col: string): any => {
    const self: any = {
      where: () => self,
      orderBy: () => self,
      limit: () => self,
      startAfter: () => self,
      get: async () => ({ empty: true, docs: [], size: 0 }),
    };
    return self;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      ...makeQuery(col),
      add: async (data: any) => {
        const id = `auto_${Object.keys(savedDocs).length}`;
        applyWrites(`${col}/${id}`, data, false);
        return { id };
      },
      doc: (id?: string) => docRef(col, id as string),
    }),
    runTransaction: async (fn: any) =>
      await fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };
  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => ({ __delete: true }),
    arrayUnion: (item: any) => [item],
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: { firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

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

import {
  settlePayoutRecord,
  reversePayoutRecord,
  applyGatewayPayoutEntity,
} from "../src/modules/payouts/payoutService";
import {
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
} from "../src/modules/settlements/settlementService";

const BRANCH = "br_surat";
const MONTH = "2026-11";
const LEDGER = `${BRANCH}_${MONTH}`;
const V1 = `${BRANCH}_${MONTH}_v001`;
const V2 = `${BRANCH}_${MONTH}_v002`;
const PAYOUT_ID = `payout_${V1}_a1`;
const AMOUNT = 100000;

function seedStmt(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`${SETTLEMENT_STATEMENTS}/${id}`] = {
    id,
    branchId: BRANCH,
    branchName: "Burgonomics - Surat",
    monthKey: MONTH,
    version: id === V2 ? 2 : 1,
    netPayablePaise: AMOUNT,
    outstandingPaise: AMOUNT,
    paidStatus: "unpaid",
    paidAtMs: null,
    paymentReference: null,
    payments: [],
    ledgerSchema: 1,
    current: true,
    complete: true,
    ...overrides,
  };
}

function seedPayout(overrides: Record<string, any> = {}) {
  savedDocs[`${SETTLEMENT_PAYMENTS}/${PAYOUT_ID}`] = {
    recordType: "payout",
    id: PAYOUT_ID,
    branchId: BRANCH,
    branchName: "Burgonomics - Surat",
    monthKey: MONTH,
    statementId: V1,
    statementVersion: 1,
    amountPaise: AMOUNT,
    currency: "INR",
    mode: "IMPS",
    purpose: "payout",
    idempotencyKey: "pyx_test",
    attemptNumber: 1,
    status: "processing",
    gatewayStatus: "processing",
    razorpayPayoutId: "pout_1",
    utr: null,
    failureReason: null,
    beneficiary: { fundAccountId: "fa_1" },
    sourceAccountNumberLast4: "6905",
    initiatedBy: "u_owner",
    initiatedByEmail: null,
    claimedAtMs: 1000,
    updatedAtMs: 1000,
    ...overrides,
  };
}

function seedLedger(overrides: Record<string, any> = {}) {
  savedDocs[`${SETTLEMENT_PAYMENTS}/${LEDGER}`] = {
    branchId: BRANCH,
    monthKey: MONTH,
    settledNetPaise: 0,
    payments: [],
    activePayoutId: PAYOUT_ID,
    activePayoutStatus: "processing",
    payoutAttemptCount: 1,
    payoutIds: [PAYOUT_ID],
    ...overrides,
  };
}

describe("payout stale-statement regressions", () => {
  beforeEach(() => {
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  });

  it("settle updates the CURRENT statement when the payout's statement was superseded", async () => {
    seedStmt(V1, { current: false });
    seedStmt(V2, { current: true });
    savedDocs[`${SETTLEMENT_VERSIONS}/${LEDGER}`] = { branchId: BRANCH, monthKey: MONTH, latestVersion: 2 };
    seedPayout();
    seedLedger();

    const settled = await settlePayoutRecord({
      payoutRecordId: PAYOUT_ID,
      razorpayPayoutId: "pout_1",
      utr: "UTR1",
      db: mockDb,
      now: 5000,
    });

    expect(settled.status).toBe("processed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${LEDGER}`].settledNetPaise).toBe(AMOUNT);
    const v2 = savedDocs[`${SETTLEMENT_STATEMENTS}/${V2}`];
    expect(v2.outstandingPaise).toBe(0);
    expect(v2.paidStatus).toBe("paid");
    expect(v2.payments).toHaveLength(1);
    expect(v2.payments[0].settledNetPaise).toBe(AMOUNT);
  });

  it("reverse updates the CURRENT statement when the payout's statement was superseded", async () => {
    const entry = { paidAtMs: 2000, reference: "pout_1", recordedBy: "razorpayx-payout", recordedByEmail: null, note: "x", settledNetPaise: AMOUNT };
    seedStmt(V1, { current: false, outstandingPaise: 0, paidStatus: "paid", payments: [entry] });
    seedStmt(V2, { current: true, outstandingPaise: 0, paidStatus: "paid", payments: [entry] });
    savedDocs[`${SETTLEMENT_VERSIONS}/${LEDGER}`] = { branchId: BRANCH, monthKey: MONTH, latestVersion: 2 };
    seedPayout({ status: "processed", gatewayStatus: "processed", settledAtMs: 2000 });
    seedLedger({ settledNetPaise: AMOUNT, payments: [entry], activePayoutId: null });

    const reversed = await reversePayoutRecord({
      payoutRecordId: PAYOUT_ID,
      razorpayPayoutId: "pout_1",
      failureReason: "bank rejected",
      db: mockDb,
      now: 9000,
    });

    expect(reversed.status).toBe("reversed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${LEDGER}`].settledNetPaise).toBe(0);
    const v2 = savedDocs[`${SETTLEMENT_STATEMENTS}/${V2}`];
    expect(v2.outstandingPaise).toBe(AMOUNT);
    expect(v2.paidStatus).toBe("unpaid");
    expect(v2.payments).toHaveLength(2);
    expect(v2.payments[1].settledNetPaise).toBe(-AMOUNT);
  });

  it("parks a contradictory signed terminal event instead of settling on the entity status", async () => {
    seedStmt(V1);
    savedDocs[`${SETTLEMENT_VERSIONS}/${LEDGER}`] = { branchId: BRANCH, monthKey: MONTH, latestVersion: 1 };
    seedPayout();
    seedLedger();

    const result = await applyGatewayPayoutEntity({
      payoutRecordId: PAYOUT_ID,
      entity: { id: "pout_1", status: "processed", amount: AMOUNT } as any,
      source: "webhook:payout.failed",
      db: mockDb,
      now: 7000,
      eventStatus: "failed",
    });

    expect(result.status).toBe("uncertain");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${LEDGER}`].settledNetPaise).toBe(0);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${V1}`].paidStatus).toBe("unpaid");
  });

  it("still fails on a rejected entity delivered by a failed event (same failure class)", async () => {
    seedStmt(V1);
    savedDocs[`${SETTLEMENT_VERSIONS}/${LEDGER}`] = { branchId: BRANCH, monthKey: MONTH, latestVersion: 1 };
    seedPayout();
    seedLedger();

    const result = await applyGatewayPayoutEntity({
      payoutRecordId: PAYOUT_ID,
      entity: { id: "pout_1", status: "rejected", amount: AMOUNT } as any,
      source: "webhook:payout.rejected",
      db: mockDb,
      now: 7000,
      eventStatus: "failed",
    });

    expect(result.status).toBe("failed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${LEDGER}`].activePayoutId).toBeNull();
  });
});
