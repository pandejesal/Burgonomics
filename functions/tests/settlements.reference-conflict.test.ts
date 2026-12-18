import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W8-R5-F2 — one bank reference is ONE payment, even across dates.
 *
 * `markSettlementPaid` keyed replay on `(reference, paidAtMs)`. On a PARTIALLY
 * paid statement the same UTR re-entered with a different `paidOn` therefore
 * looked like a new payment and credited the branch twice for money the bank
 * sent once. The guard is now: exact (normalised reference, date) is a replay;
 * the same reference on ANY other date is a 409 naming both dates.
 *
 * Hermetic: in-memory Firestore shim (queries, transactions, FieldValue), no
 * network, no clock dependency (every call takes `now`).
 */

const { savedDocs, queries, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const queries: any[] = [];

  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
      } else {
        base[key] = value;
      }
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

  const toMillis = (value: any): number => {
    if (value === null || value === undefined) return NaN;
    if (typeof value?.toMillis === "function") {
      const ms = Number(value.toMillis());
      return Number.isFinite(ms) ? ms : NaN;
    }
    return Number(new Date(value));
  };

  const matches = (path: string, filters: any[]) => {
    const data = savedDocs[path] || {};
    return filters.every(({ field, op, value }) => {
      const actual = field.split(".").reduce((node: any, key: string) => node?.[key], data);
      if (op === "==") return actual === value;
      if (op === ">=") return toMillis(actual) >= toMillis(value);
      if (op === "<") return toMillis(actual) < toMillis(value);
      if (op === "in") return Array.isArray(value) && value.includes(actual);
      return false;
    });
  };

  const makeQuery = (col: string, filters: any[] = [], max = Infinity, after?: string): any => {
    const self: any = {
      where: (field: string, op: string, value: any) =>
        makeQuery(col, [...filters, { field, op, value }], max, after),
      orderBy: () => self,
      limit: (n: number) => makeQuery(col, filters, n, after),
      startAfter: (docOrId: any) =>
        makeQuery(
          col,
          filters,
          max,
          typeof docOrId === "string" ? docOrId : String(docOrId?.id ?? "")
        ),
      get: async () => {
        queries.push({ col, filters, max });
        let paths = Object.keys(savedDocs)
          .filter((path) => path.startsWith(`${col}/`))
          .filter((path) => matches(path, filters))
          .sort();
        if (after) paths = paths.filter((path) => path.slice(col.length + 1) > after);
        const docs = paths.slice(0, max === Infinity ? undefined : max).map((path) => {
          const id = path.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => savedDocs[path], exists: true };
        });
        return { empty: docs.length === 0, docs, size: docs.length };
      },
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
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };

  return { savedDocs, queries, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => "MOCK_DELETED",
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
  generateSettlementStatement,
  markSettlementPaid,
  normalisePaymentReference,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";

const BRANCH = "br_surat";
const NOV = settlementMonthBounds("2026-11");
const DEC_1ST = NOV.endMs + 60 * 60 * 1000;
const DEC_10TH = Date.UTC(2026, 11, 10);

const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@x.com" };
const BRAND_MGR = { uid: "u_brand", role: "developer" };

function seedStatementInputs() {
  savedDocs[`branches/${BRANCH}`] = {
    name: "Burgonomics - Surat",
    active: true,
    createdAt: { toMillis: () => NOV.startMs - 100 * 24 * 3600 * 1000 },
  };
  savedDocs["orders/o1"] = {
    id: "o1",
    branchId: BRANCH,
    createdAt: { toMillis: () => NOV.startMs + 1000 },
    settlementEffectiveAtMs: NOV.startMs + 1000,
    paymentChannel: "razorpay",
    payment: { capturedAmountPaise: 500000 },
    refundedTotalPaise: 0,
    settlementProcessedRefunds: {},
    status: { code: "DELIVERED" },
  };
}

async function makeStatement() {
  seedStatementInputs();
  const statement = await generateSettlementStatement({
    branchId: BRANCH,
    monthKey: "2026-11",
    caller: OWNER,
    source: "on_demand",
    now: DEC_1ST,
  });
  expect(statement).not.toBeNull();
  return statement!;
}

const ledgerPath = (statement: any) =>
  `settlement_payments/${statement.branchId}_${statement.monthKey}`;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  queries.length = 0;
});

describe("W8-R5-F2: one UTR is one payment regardless of the date typed", () => {
  it("refuses the same reference on a different paidOn on a PARTIALLY paid statement", async () => {
    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);
    expect(half).toBeGreaterThan(0);

    const first = await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9X",
      paidOn: "2026-12-03",
      settledNetPaise: half,
      caller: OWNER,
      now: DEC_10TH,
    });
    expect(first.reused).toBe(false);
    expect(first.statement.payments).toHaveLength(1);
    const ledgerAfterFirst = { ...savedDocs[ledgerPath(statement)] };

    await expect(
      markSettlementPaid({
        statementId: statement.id,
        reference: "UTR-9X",
        paidOn: "2026-12-04",
        settledNetPaise: half,
        caller: BRAND_MGR,
        now: DEC_10TH,
      })
    ).rejects.toMatchObject({
      code: "SETTLEMENT_REFERENCE_CONFLICT",
      statusCode: 409,
    });

    // The refusal names BOTH dates, so an operator can see what to correct.
    const error = await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9X",
      paidOn: "2026-12-04",
      settledNetPaise: half,
      caller: BRAND_MGR,
      now: DEC_10TH,
    }).catch((err) => err);
    expect(String(error.message)).toContain("2026-12-03");
    expect(String(error.message)).toContain("2026-12-04");

    // Nothing was written: the ledger total and history are exactly as after
    // the first (partial) payment, so the money cannot be counted twice.
    expect(savedDocs[ledgerPath(statement)].settledNetPaise).toBe(
      ledgerAfterFirst.settledNetPaise
    );
    expect(savedDocs[ledgerPath(statement)].payments).toHaveLength(1);
    expect(savedDocs[`branch_settlements/${statement.id}`].payments).toHaveLength(1);
    expect(savedDocs[`branch_settlements/${statement.id}`].outstandingPaise).toBe(
      statement.netPayablePaise - half
    );
  });

  it("normalises case and padding, so a retyped UTR is still the same payment", async () => {
    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);

    await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9X",
      paidOn: "2026-12-03",
      settledNetPaise: half,
      caller: OWNER,
      now: DEC_10TH,
    });

    await expect(
      markSettlementPaid({
        statementId: statement.id,
        reference: "  utr-9x ",
        paidOn: "2026-12-05",
        settledNetPaise: half,
        caller: OWNER,
        now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT" });

    expect(savedDocs[ledgerPath(statement)].payments).toHaveLength(1);
    expect(normalisePaymentReference("  utr-9x ")).toBe("UTR-9X");
  });

  it("still treats an exact (reference, date) retry as a replay", async () => {
    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);

    await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9X",
      paidOn: "2026-12-03",
      settledNetPaise: half,
      caller: OWNER,
      now: DEC_10TH,
    });
    const replay = await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9X",
      paidOn: "2026-12-03",
      settledNetPaise: half,
      caller: BRAND_MGR,
      now: DEC_10TH,
    });

    expect(replay.reused).toBe(true);
    expect(replay.statement.payments).toHaveLength(1);
    expect(savedDocs[ledgerPath(statement)].payments).toHaveLength(1);
  });

  it("allows a genuinely distinct UTR on another date to cover the rest", async () => {
    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);
    const rest = statement.netPayablePaise - half;

    await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9X",
      paidOn: "2026-12-03",
      settledNetPaise: half,
      caller: OWNER,
      now: DEC_10TH,
    });
    const second = await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-9Y",
      paidOn: "2026-12-04",
      settledNetPaise: rest,
      caller: BRAND_MGR,
      now: DEC_10TH,
    });

    expect(second.reused).toBe(false);
    expect(second.statement.payments.map((entry) => entry.reference)).toEqual([
      "UTR-9X",
      "UTR-9Y",
    ]);
    expect(savedDocs[`branch_settlements/${statement.id}`].outstandingPaise).toBe(0);
    expect(savedDocs[`branch_settlements/${statement.id}`].paidStatus).toBe("paid");
  });
});
