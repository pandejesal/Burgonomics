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
  istDateToMs,
  markSettlementPaid,
  normalisePaymentReference,
} from "../src/modules/settlements/settlementService";
import { settlePayoutRecord } from "../src/modules/payouts/payoutService";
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

/**
 * W9-R5-F2: ONE bank reference is ONE payment for the WHOLE estate.
 *
 * The per-branch-month ledger could only prove a reference was unused inside
 * that one ledger, so the same UTR entered against another month (or another
 * branch) was accepted and BOTH statements were credited for money the bank
 * sent once. `markSettlementPaid` now writes a global claim
 * (`settlement_payment_references/{referenceKey}`) in the same transaction as
 * the payment row.
 */
describe("W9-R5-F2: one UTR settles exactly one branch-month in the estate", () => {
  const BRANCH_2 = "br_navsari";
  const OCT = settlementMonthBounds("2026-10");

  function seedBranchMonth(branchId: string, month: { startMs: number }, orderId: string) {
    savedDocs[`branches/${branchId}`] = {
      name: `Burgonomics - ${branchId}`,
      active: true,
      createdAt: { toMillis: () => month.startMs - 120 * 24 * 3600 * 1000 },
    };
    savedDocs[`orders/${orderId}`] = {
      id: orderId,
      branchId,
      createdAt: { toMillis: () => month.startMs + 1000 },
      settlementEffectiveAtMs: month.startMs + 1000,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 500000 },
      refundedTotalPaise: 0,
      settlementProcessedRefunds: {},
      status: { code: "DELIVERED" },
    };
  }

  async function statementFor(
    branchId: string,
    monthKey: string,
    month: { startMs: number },
    orderId: string
  ) {
    seedBranchMonth(branchId, month, orderId);
    const statement = await generateSettlementStatement({
      branchId,
      monthKey,
      caller: OWNER,
      source: "on_demand",
      now: DEC_10TH,
    });
    expect(statement).not.toBeNull();
    return statement!;
  }

  const claimPath = (referenceKey: string) =>
    `settlement_payment_references/${encodeURIComponent(referenceKey)}`;

  it("refuses the same UTR on ANOTHER MONTH and names the recorded branch-month", async () => {
    const october = await statementFor(BRANCH, "2026-10", OCT, "o_oct");
    const november = await statementFor(BRANCH, "2026-11", NOV, "o_nov");

    await markSettlementPaid({
      statementId: october.id,
      reference: "UTR-ESTATE",
      paidOn: "2026-11-02",
      caller: OWNER,
      now: DEC_10TH,
    });

    const err = await markSettlementPaid({
      statementId: november.id,
      // Re-typed in another case: normalisation must not make it a new UTR.
      reference: " utr-estate ",
      paidOn: "2026-12-02",
      caller: OWNER,
      now: DEC_10TH,
    }).catch((e) => e);

    expect(err).toMatchObject({
      code: "SETTLEMENT_REFERENCE_CONFLICT",
      statusCode: 409,
    });
    // The refusal names the branch AND month that own the reference.
    expect(String(err.message)).toContain(`${BRANCH} / 2026-10`);
    // Nothing was written against November: no ledger, no payment row.
    expect(savedDocs[ledgerPath(november)]).toBeUndefined();
    expect(savedDocs[`branch_settlements/${november.id}`].payments).toEqual([]);
    // The claim still names the FIRST (October) payment.
    expect(savedDocs[claimPath("UTR-ESTATE")]).toMatchObject({
      referenceKey: "UTR-ESTATE",
      branchId: BRANCH,
      monthKey: "2026-10",
      statementId: october.id,
      recordedBy: OWNER.uid,
    });
  });

  it("refuses the same UTR on ANOTHER BRANCH for the same month", async () => {
    const surat = await statementFor(BRANCH, "2026-11", NOV, "o_surat_nov");
    const navsari = await statementFor(BRANCH_2, "2026-11", NOV, "o_navsari_nov");

    await markSettlementPaid({
      statementId: surat.id,
      reference: "UTR-BRANCH",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_10TH,
    });

    const err = await markSettlementPaid({
      statementId: navsari.id,
      reference: "UTR-BRANCH",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_10TH,
    }).catch((e) => e);

    expect(err).toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT", statusCode: 409 });
    expect(String(err.message)).toContain(`${BRANCH} / 2026-11`);
    expect(savedDocs[ledgerPath(navsari)]).toBeUndefined();
    expect(savedDocs[`branch_settlements/${navsari.id}`].paidStatus).not.toBe("paid");
  });

  it("treats an exact replay as a replay and leaves the claim untouched", async () => {
    const statement = await statementFor(BRANCH, "2026-11", NOV, "o_replay");

    await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR-REPLAY",
      paidOn: "2026-12-04",
      caller: OWNER,
      now: DEC_10TH,
    });
    const claimBefore = { ...savedDocs[claimPath("UTR-REPLAY")] };

    const replay = await markSettlementPaid({
      statementId: statement.id,
      reference: "utr-replay",
      paidOn: "2026-12-04",
      caller: BRAND_MGR,
      now: DEC_10TH,
    });

    expect(replay.reused).toBe(true);
    expect(replay.statement.payments).toHaveLength(1);
    // A replay never rewrites the claim's owner.
    expect(savedDocs[claimPath("UTR-REPLAY")]).toMatchObject({
      branchId: claimBefore.branchId,
      monthKey: claimBefore.monthKey,
      recordedBy: claimBefore.recordedBy,
      paidAtMs: claimBefore.paidAtMs,
    });
  });

  it("still records a genuinely distinct UTR on another branch-month", async () => {
    const surat = await statementFor(BRANCH, "2026-11", NOV, "o_surat_d");
    const navsari = await statementFor(BRANCH_2, "2026-11", NOV, "o_navsari_d");

    await markSettlementPaid({
      statementId: surat.id,
      reference: "UTR-ONE",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_10TH,
    });
    const second = await markSettlementPaid({
      statementId: navsari.id,
      reference: "UTR-TWO",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_10TH,
    });

    expect(second.reused).toBe(false);
    expect(savedDocs[ledgerPath(navsari)].payments).toHaveLength(1);
    // Two claims, one per reference, each naming its own branch.
    expect(savedDocs[claimPath("UTR-ONE")]).toMatchObject({ branchId: BRANCH });
    expect(savedDocs[claimPath("UTR-TWO")]).toMatchObject({ branchId: BRANCH_2 });
  });

  it("keeps a reference containing a slash addressable (document id is a path segment)", async () => {
    const statement = await statementFor(BRANCH, "2026-11", NOV, "o_slash");

    await markSettlementPaid({
      statementId: statement.id,
      reference: "NEFT/AXIS/99231",
      paidOn: "2026-12-05",
      caller: OWNER,
      now: DEC_10TH,
    });

    const claimId = encodeURIComponent("NEFT/AXIS/99231");
    expect(claimId).toContain("%2F");
    expect(savedDocs[`settlement_payment_references/${claimId}`]).toMatchObject({
      referenceKey: "NEFT/AXIS/99231",
      branchId: BRANCH,
      monthKey: "2026-11",
    });

    // ...and the same reference is still refused as a second payment.
    const other = await statementFor(BRANCH_2, "2026-11", NOV, "o_slash_2");
    await expect(
      markSettlementPaid({
        statementId: other.id,
        reference: "NEFT/AXIS/99231",
        paidOn: "2026-12-05",
        caller: OWNER,
        now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT" });
  });
});

/**
 * W33-R5-F1: the estate-wide claim must also be honoured by the RazorpayX
 * settlement path. It appended the payout UTR to the branch-month ledger
 * without reading or writing `settlement_payment_references`, so one UTR could
 * credit two branch-months (payout then manual, or manual then payout).
 *
 * The payout ALWAYS settles (the gateway money moved), never moves an existing
 * claim, and parks a durable conflict + hold marker for a human instead.
 */
describe("W33-R5-F1: a RazorpayX payout UTR is claimed estate-wide", () => {
  const BRANCH_2 = "br_navsari";
  const PAYOUT_NOW = Date.UTC(2026, 11, 6, 4, 30);
  const SETTLE_DATE = "2026-12-06";

  function seedBranchMonth(branchId: string, month: { startMs: number }, orderId: string) {
    savedDocs[`branches/${branchId}`] = {
      name: `Burgonomics - ${branchId}`,
      active: true,
      createdAt: { toMillis: () => month.startMs - 120 * 24 * 3600 * 1000 },
    };
    savedDocs[`orders/${orderId}`] = {
      id: orderId,
      branchId,
      createdAt: { toMillis: () => month.startMs + 1000 },
      settlementEffectiveAtMs: month.startMs + 1000,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 500000 },
      refundedTotalPaise: 0,
      settlementProcessedRefunds: {},
      status: { code: "DELIVERED" },
    };
  }

  async function statementFor(
    branchId: string,
    monthKey: string,
    month: { startMs: number },
    orderId: string
  ) {
    seedBranchMonth(branchId, month, orderId);
    const statement = await generateSettlementStatement({
      branchId,
      monthKey,
      caller: OWNER,
      source: "on_demand",
      now: DEC_10TH,
    });
    expect(statement).not.toBeNull();
    return statement!;
  }

  function seedPayout(statement: any, payoutId: string) {
    savedDocs[`settlement_payments/${statement.branchId}_${statement.monthKey}`] = {
      branchId: statement.branchId,
      monthKey: statement.monthKey,
      settledNetPaise: 0,
      payments: [],
      activePayoutId: payoutId,
      activePayoutStatus: "processing",
      payoutIds: [payoutId],
    };
    savedDocs[`settlement_payments/${payoutId}`] = {
      recordType: "payout",
      id: payoutId,
      branchId: statement.branchId,
      branchName: statement.branchName,
      monthKey: statement.monthKey,
      statementId: statement.id,
      statementVersion: statement.version,
      amountPaise: statement.netPayablePaise,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: `pyx_${payoutId}`,
      attemptNumber: 1,
      status: "processing",
      razorpayPayoutId: "pout_gw_1",
      utr: null,
      failureReason: null,
      beneficiary: {},
      sourceAccountNumberLast4: "6905",
      initiatedBy: OWNER.uid,
      initiatedByEmail: OWNER.email,
      claimedAtMs: PAYOUT_NOW - 60_000,
      updatedAtMs: PAYOUT_NOW - 60_000,
    };
  }

  const claimPath = (referenceKey: string) =>
    `settlement_payment_references/${encodeURIComponent(referenceKey)}`;
  const ledgerPath = (branchId: string, monthKey = "2026-11") =>
    `settlement_payments/${branchId}_${monthKey}`;

  it("claims a settled payout UTR, and a manual entry on another branch-month is a 409 that writes nothing", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_pay_a");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_pay_b");
    seedPayout(a, "payout_w33_1");

    const settled = await settlePayoutRecord({
      payoutRecordId: "payout_w33_1",
      razorpayPayoutId: "pout_gw_1",
      utr: " utr-w33-shared ",
      now: PAYOUT_NOW,
    });
    expect(settled.status).toBe("processed");
    expect(settled.referenceConflict).toBeUndefined();
    // The claim names the branch-month the payout credited (normalised key,
    // original reference text, payout provenance).
    expect(savedDocs[claimPath("UTR-W33-SHARED")]).toMatchObject({
      referenceKey: "UTR-W33-SHARED",
      reference: "utr-w33-shared",
      branchId: BRANCH,
      monthKey: "2026-11",
      statementId: a.id,
      paidAtMs: PAYOUT_NOW,
      settledNetPaise: a.netPayablePaise,
      payoutId: "payout_w33_1",
    });

    const err = await markSettlementPaid({
      statementId: b.id,
      reference: "UTR-W33-SHARED",
      paidOn: SETTLE_DATE,
      caller: OWNER,
      now: DEC_10TH,
    }).catch((e) => e);
    expect(err).toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT", statusCode: 409 });
    expect(String(err.message)).toContain(`${BRANCH} / 2026-11`);
    // Nothing was written against the second branch-month.
    expect(savedDocs[ledgerPath(BRANCH_2)]).toBeUndefined();
    expect(savedDocs[`branch_settlements/${b.id}`].payments).toEqual([]);
    // ...and the claim still names the payout's branch-month.
    expect(savedDocs[claimPath("UTR-W33-SHARED")].branchId).toBe(BRANCH);
  });

  it("manual claim first: the payout settles exactly once, records a durable conflict and never moves the claim", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_conf_a");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_conf_b");

    await markSettlementPaid({
      statementId: b.id,
      reference: "UTR-W33-MANUAL",
      paidOn: SETTLE_DATE,
      caller: OWNER,
      now: DEC_10TH,
    });
    const manualClaim = { ...savedDocs[claimPath("UTR-W33-MANUAL")] };
    expect(manualClaim.branchId).toBe(BRANCH_2);

    seedPayout(a, "payout_w33_conflict");
    const settled = await settlePayoutRecord({
      payoutRecordId: "payout_w33_conflict",
      razorpayPayoutId: "pout_gw_conflict",
      utr: "UTR-W33-MANUAL",
      now: PAYOUT_NOW,
    });

    // The payout is never refused or rolled back: the money already moved.
    expect(settled.status).toBe("processed");
    expect(settled.referenceConflict).toMatchObject({
      claimedBranchId: BRANCH_2,
      claimedMonthKey: "2026-11",
    });
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(a.netPayablePaise);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    // The existing claim keeps its owner: never overwritten.
    expect(savedDocs[claimPath("UTR-W33-MANUAL")]).toEqual(manualClaim);
    // Durable hold markers on the credited ledger.
    expect(savedDocs[ledgerPath(BRANCH)]).toMatchObject({
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
    });
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      payoutId: "payout_w33_conflict",
      claimedBranchId: BRANCH_2,
    });
    // ...a durable conflict row...
    const conflictRows = Object.entries(savedDocs).filter(
      ([path, data]) =>
        path.startsWith("unmatched_payments/") &&
        (data as any)?.reason === "settlement_reference_conflict"
    );
    expect(conflictRows).toHaveLength(1);
    expect(conflictRows[0][1]).toMatchObject({
      payoutRecordId: "payout_w33_conflict",
      branchId: BRANCH,
      claimedBranchId: BRANCH_2,
    });
    // ...and exactly one HIGH alert document.
    const alertPaths = () =>
      Object.keys(savedDocs).filter((path) =>
        path.startsWith("dev_error_snapshots/ops_settlement_reference_conflict_")
      );
    expect(alertPaths()).toHaveLength(1);

    // Replay: no second ledger row, no second conflict row, no second alert.
    const replay = await settlePayoutRecord({
      payoutRecordId: "payout_w33_conflict",
      razorpayPayoutId: "pout_gw_conflict",
      utr: "UTR-W33-MANUAL",
      now: PAYOUT_NOW + 5000,
    });
    expect(replay.status).toBe("processed");
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(a.netPayablePaise);
    expect(alertPaths()).toHaveLength(1);
    expect(
      Object.entries(savedDocs).filter(
        ([path, data]) =>
          path.startsWith("unmatched_payments/") &&
          (data as any)?.reason === "settlement_reference_conflict"
      )
    ).toHaveLength(1);
    // The manual branch-month's own exact replay still works.
    const manualReplay = await markSettlementPaid({
      statementId: b.id,
      reference: "UTR-W33-MANUAL",
      paidOn: SETTLE_DATE,
      caller: OWNER,
      now: DEC_10TH,
    });
    expect(manualReplay.reused).toBe(true);
    expect(savedDocs[claimPath("UTR-W33-MANUAL")]).toEqual(manualClaim);
  });

  it("same branch-month payout settle + replay leaves one ledger row and one claim", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_same_a");
    seedPayout(a, "payout_w33_same");

    await settlePayoutRecord({
      payoutRecordId: "payout_w33_same",
      razorpayPayoutId: "pout_gw_same",
      utr: "UTR-W33-SAME",
      now: PAYOUT_NOW,
    });
    const claim = { ...savedDocs[claimPath("UTR-W33-SAME")] };

    const replay = await settlePayoutRecord({
      payoutRecordId: "payout_w33_same",
      razorpayPayoutId: "pout_gw_same",
      utr: "UTR-W33-SAME",
      now: PAYOUT_NOW + 1000,
    });

    expect(replay.status).toBe("processed");
    expect(savedDocs[claimPath("UTR-W33-SAME")]).toEqual(claim);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
  });
});

/**
 * W33-R5-F1 (P3): the replay branch of `markSettlementPaid` returned
 * `{reused:true}` whenever the ledger row matched, even when the estate-wide
 * claim named a DIFFERENT branch-month/date. The tuple check further down was
 * unreachable. A replay must now verify the claim's owner (and write nothing on
 * a mismatch); a same-owner replay stays a no-op that never rewrites the claim.
 */
describe("W33-R5-F1: a replay is only a reuse when the claim names the same owner", () => {
  const BRANCH_2 = "br_navsari";
  const REFERENCE = "UTR-W33-P3";
  const claimPath = (referenceKey: string) =>
    `settlement_payment_references/${encodeURIComponent(referenceKey)}`;

  function seedBranchMonth(branchId: string, month: { startMs: number }, orderId: string) {
    savedDocs[`branches/${branchId}`] = {
      name: `Burgonomics - ${branchId}`,
      active: true,
      createdAt: { toMillis: () => month.startMs - 120 * 24 * 3600 * 1000 },
    };
    savedDocs[`orders/${orderId}`] = {
      id: orderId,
      branchId,
      createdAt: { toMillis: () => month.startMs + 1000 },
      settlementEffectiveAtMs: month.startMs + 1000,
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 500000 },
      refundedTotalPaise: 0,
      settlementProcessedRefunds: {},
      status: { code: "DELIVERED" },
    };
  }

  it("refuses a pre-seeded ledger row whose claim names another branch-month, then reuses the exact owner", async () => {
    seedBranchMonth(BRANCH_2, NOV, "o_p3_b");
    const b = await generateSettlementStatement({
      branchId: BRANCH_2,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_10TH,
    });
    expect(b).not.toBeNull();

    const paidAtMs = istDateToMs("2026-12-04");
    savedDocs[`settlement_payments/${BRANCH_2}_2026-11`] = {
      branchId: BRANCH_2,
      monthKey: "2026-11",
      settledNetPaise: 50000,
      payments: [
        {
          paidAtMs,
          reference: REFERENCE,
          recordedBy: "u_old",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 50000,
        },
      ],
    };
    savedDocs[claimPath(REFERENCE)] = {
      referenceKey: REFERENCE,
      reference: REFERENCE,
      branchId: BRANCH, // foreign owner
      monthKey: "2026-11",
      statementId: "br_surat_2026-11_v001",
      paidAtMs,
      settledNetPaise: 50000,
      recordedBy: "u_old",
    };

    const ledgerBefore = JSON.stringify(savedDocs[`settlement_payments/${BRANCH_2}_2026-11`]);
    const err = await markSettlementPaid({
      statementId: b!.id,
      reference: REFERENCE,
      paidOn: "2026-12-04",
      caller: OWNER,
      now: DEC_10TH,
    }).catch((e) => e);

    expect(err).toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT", statusCode: 409 });
    expect(String(err.message)).toContain(`${BRANCH} / 2026-11`);
    // Nothing was written: ledger, statement and claim are untouched.
    expect(JSON.stringify(savedDocs[`settlement_payments/${BRANCH_2}_2026-11`])).toBe(ledgerBefore);
    expect(savedDocs[`branch_settlements/${b!.id}`].payments).toEqual([]);
    expect(savedDocs[claimPath(REFERENCE)].branchId).toBe(BRANCH);

    // Same branch/month/date claim: a true replay, claim never rewritten.
    savedDocs[claimPath(REFERENCE)] = {
      ...savedDocs[claimPath(REFERENCE)],
      branchId: BRANCH_2,
      statementId: b!.id,
      recordedBy: "u_same",
    };
    const sameClaim = { ...savedDocs[claimPath(REFERENCE)] };
    const replay = await markSettlementPaid({
      statementId: b!.id,
      reference: REFERENCE,
      paidOn: "2026-12-04",
      caller: OWNER,
      now: DEC_10TH,
    });
    expect(replay.reused).toBe(true);
    expect(savedDocs[claimPath(REFERENCE)]).toEqual(sameClaim);
  });
});
