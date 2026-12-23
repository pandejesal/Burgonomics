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
      if (value && typeof value === "object" && (value as any).__delete === true) {
        delete base[key];
      } else if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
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
    delete: () => ({ __delete: true }),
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
  resolveSettlementReferenceConflict,
  settlementReferenceClaimId,
  settlementReferenceConflictDocId,
} from "../src/modules/settlements/settlementService";
import { settlePayoutRecord, reversePayoutRecord } from "../src/modules/payouts/payoutService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";
import { claimDocId as backfillClaimDocId } from "../../scripts/backfill/settlementPaymentReferences";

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

describe("settlementReferenceClaimId: every reference stays an addressable document id", () => {
  it("prefixes only path-reserved or Firestore-reserved shapes", () => {
    // Unchanged behaviour: slashes are percent-encoded, `.`/`..` prefixed.
    expect(settlementReferenceClaimId("NEFT/AXIS/123")).toBe("NEFT%2FAXIS%2F123");
    expect(settlementReferenceClaimId(".")).toBe("ref.");
    expect(settlementReferenceClaimId("..")).toBe("ref..");
    // W34-R5-F3 / R5-P3-2: Firestore reserves __.*__ for itself; the
    // reserved-shape prefix is `ref%2E` so `__NEFT__` does not alias `ref__NEFT__`.
    expect(settlementReferenceClaimId("__NEFT__")).toBe("ref%2E__NEFT__");
    expect(settlementReferenceClaimId("__name__")).toBe("ref%2E__name__");
    expect(settlementReferenceClaimId("ref__NEFT__")).toBe("ref__NEFT__");
    expect(settlementReferenceClaimId("__NEFT__")).not.toBe(
      settlementReferenceClaimId("ref__NEFT__")
    );
    // A single-sided underscore is not reserved: keep it verbatim.
    expect(settlementReferenceClaimId("__NOT_RESERVED")).toBe("__NOT_RESERVED");
    expect(settlementReferenceClaimId("UTR-123")).toBe("UTR-123");
  });

  it("emits valid, collision-free Firestore ids and matches the backfill copy", () => {
    const inputs = [
      "__NEFT__",
      "__name__",
      "ref__NEFT__",
      "ref%2E__NEFT__",
      ".",
      "..",
      "NEFT/AXIS/123",
      "__NOT_RESERVED",
      "UTR-123",
      "UTR 123",
    ];
    const ids = inputs.map((input) => settlementReferenceClaimId(input));
    for (const id of ids) {
      expect(id).not.toBe(".");
      expect(id).not.toBe("..");
      expect(id).not.toContain("/");
      expect(/^__.*__$/.test(id)).toBe(false);
    }
    expect(new Set(ids).size).toBe(inputs.length);
    // encodeURIComponent never emits a literal `%2E` except escaping text that
    // already contains `%2E` (which becomes `%252E`), so `ref%2E` is exclusive.
    expect(settlementReferenceClaimId("ref%2E__NEFT__")).toBe("ref%252E__NEFT__");
    for (let i = 0; i < inputs.length; i += 1) {
      expect(backfillClaimDocId(inputs[i])).toBe(ids[i]);
    }
  });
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

  it("removes INNER whitespace too: a spaced bank UTR is the same money", async () => {
    // "UTR 1234 5678" pasted from a statement and "UTR12345678" typed by hand
    // used to normalise to two different keys (whitespace was collapsed, not
    // removed), so the same transfer could be credited twice and the
    // estate-wide one-UTR-one-branch claim was defeated.
    expect(normalisePaymentReference("UTR 1234 5678")).toBe("UTR12345678");
    expect(normalisePaymentReference(" utr\u00a012345678 ")).toBe("UTR12345678");

    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);
    await markSettlementPaid({
      statementId: statement.id,
      reference: "UTR 1234 5678",
      paidOn: "2026-12-03",
      settledNetPaise: half,
      caller: OWNER,
      now: DEC_10TH,
    });
    await expect(
      markSettlementPaid({
        statementId: statement.id,
        reference: "UTR12345678",
        paidOn: "2026-12-05",
        settledNetPaise: half,
        caller: OWNER,
        now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT" });
    expect(savedDocs[ledgerPath(statement)].payments).toHaveLength(1);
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

  it("W34-R5-F3: keeps a Firestore-reserved '__NEFT__' reference addressable by prefixing the claim id", async () => {
    const statement = await statementFor(BRANCH, "2026-11", NOV, "o_reserved");

    const paid = await markSettlementPaid({
      statementId: statement.id,
      reference: "__NEFT__",
      paidOn: "2026-12-05",
      caller: OWNER,
      now: DEC_10TH,
    });

    expect(paid.reused).toBe(false);
    // The payment is recorded...
    expect(savedDocs[ledgerPath(statement)].payments).toHaveLength(1);
    // ...and its claim lives at the non-reserved, non-aliasing id.
    expect(savedDocs["settlement_payment_references/ref%2E__NEFT__"]).toMatchObject({
      referenceKey: "__NEFT__",
      branchId: BRANCH,
      monthKey: "2026-11",
    });
    expect(savedDocs["settlement_payment_references/__NEFT__"]).toBeUndefined();
    expect(savedDocs["settlement_payment_references/ref__NEFT__"]).toBeUndefined();

    // The same reference on another branch-month is still refused (the claim
    // is addressable, so the guard actually works for this shape).
    const other = await statementFor(BRANCH_2, "2026-11", NOV, "o_reserved_2");
    await expect(
      markSettlementPaid({
        statementId: other.id,
        reference: "__NEFT__",
        paidOn: "2026-12-05",
        caller: OWNER,
        now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT" });

    // R5-P3-2: a different uppercase reference is not blocked by `__NEFT__`'s
    // claim and gets its own row, never the `ref%2E` reserved-shape id.
    const alias = await markSettlementPaid({
      statementId: other.id,
      reference: "REF__NEFT__",
      paidOn: "2026-12-05",
      caller: OWNER,
      now: DEC_10TH,
    });
    expect(alias.reused).toBe(false);
    expect(savedDocs["settlement_payment_references/REF__NEFT__"]).toMatchObject({
      referenceKey: "REF__NEFT__",
      branchId: BRANCH_2,
      monthKey: "2026-11",
    });
    expect(savedDocs["settlement_payment_references/ref%2E__NEFT__"]).toMatchObject({
      referenceKey: "__NEFT__",
      branchId: BRANCH,
      monthKey: "2026-11",
    });
  });

  it("W34-R5-F3: backfills the missing claim inline for a legacy ledger row (replay is reused)", async () => {
    const statement = await statementFor(BRANCH, "2026-11", NOV, "o_inline_backfill");
    const paidAtMs = istDateToMs("2026-12-03");
    // A payment recorded before the claim collection existed: ledger row, no claim.
    savedDocs[ledgerPath(statement)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 50000,
      payments: [
        {
          paidAtMs,
          reference: "UTR-LEGACY-INLINE",
          recordedBy: "u_old",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 50000,
        },
      ],
    };
    const ledgerBefore = JSON.stringify(savedDocs[ledgerPath(statement)]);
    expect(savedDocs[claimPath("UTR-LEGACY-INLINE")]).toBeUndefined();

    const replay = await markSettlementPaid({
      statementId: statement.id,
      // Retyped case/padding: normalisation is what makes it the same payment.
      reference: " utr-legacy-inline ",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_10TH,
    });

    expect(replay.reused).toBe(true);
    // The ledger is untouched (no second credit)...
    expect(JSON.stringify(savedDocs[ledgerPath(statement)])).toBe(ledgerBefore);
    // ...but the claim now exists, naming the ORIGINAL row's date and amount.
    // (Removing the inline backfill makes this assertion fail: no claim is written.)
    expect(savedDocs[claimPath("UTR-LEGACY-INLINE")]).toMatchObject({
      referenceKey: "UTR-LEGACY-INLINE",
      branchId: BRANCH,
      monthKey: "2026-11",
      paidAtMs,
      settledNetPaise: 50000,
      recordedBy: "u_old",
    });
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

  /** A released stale claim (status failed) that a late gateway success can settle. */
  function seedReleasedStalePayout(statement: any, payoutId: string, amountPaise: number) {
    const ledgerKey = `settlement_payments/${statement.branchId}_${statement.monthKey}`;
    savedDocs[ledgerKey] = {
      branchId: statement.branchId,
      monthKey: statement.monthKey,
      settledNetPaise: 0,
      payments: [],
      activePayoutId: payoutId,
      activePayoutStatus: "failed",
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
      amountPaise,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: `pyx_${payoutId}`,
      attemptNumber: 1,
      status: "failed",
      razorpayPayoutId: null,
      utr: null,
      failureReason:
        "PAYOUT_STALE_CLAIM_NO_GATEWAY_PAYOUT: brand-confirmed manual release after by-reference lookup found no RazorpayX payout",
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

  const opsAlertPaths = () =>
    Object.keys(savedDocs).filter((path) =>
      path.startsWith("dev_error_snapshots/ops_settlement_reference_conflict_")
    );
  const conflictRows = () =>
    Object.entries(savedDocs).filter(
      ([path, data]) =>
        path.startsWith("unmatched_payments/") &&
        (data as any)?.reason === "settlement_reference_conflict"
    );

  it("W34-R5-F1: a late UTR claims the bank reference without a second ledger credit", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_late_utr");
    seedPayout(a, "payout_late_utr");

    await settlePayoutRecord({
      payoutRecordId: "payout_late_utr",
      razorpayPayoutId: "pout_late_1",
      utr: null,
      now: PAYOUT_NOW,
    });
    // The settling event had no UTR: the gateway id is claimed instead.
    expect(savedDocs[claimPath("POUT_LATE_1")]).toMatchObject({
      branchId: BRANCH,
      monthKey: "2026-11",
      payoutId: "payout_late_utr",
    });
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);

    const late = await settlePayoutRecord({
      payoutRecordId: "payout_late_utr",
      razorpayPayoutId: "pout_late_1",
      utr: "UTR-LATE",
      now: PAYOUT_NOW + 1000,
    });

    expect(late.status).toBe("processed");
    expect(late.utr).toBe("UTR-LATE");
    // The bank reference is now claimed by the branch-month that got the money.
    expect(savedDocs[claimPath("UTR-LATE")]).toMatchObject({
      referenceKey: "UTR-LATE",
      branchId: BRANCH,
      monthKey: "2026-11",
      statementId: a.id,
      payoutId: "payout_late_utr",
      source: "razorpayx_payout_late_utr",
    });
    // ...and the ledger still has exactly ONE credit row.
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(a.netPayablePaise);
    expect(savedDocs[`settlement_payments/payout_late_utr`].utr).toBe("UTR-LATE");
    // No conflict -> no page.
    expect(opsAlertPaths()).toHaveLength(0);

    // Replay: the stored UTR makes it an early no-op.
    await settlePayoutRecord({
      payoutRecordId: "payout_late_utr",
      razorpayPayoutId: "pout_late_1",
      utr: "UTR-LATE",
      now: PAYOUT_NOW + 2000,
    });
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(0);
    expect(conflictRows()).toHaveLength(0);
  });

  it("W34-R5-F1: a late UTR claimed elsewhere blocks the ledger, keeps the claim and pages once", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_late_foreign_a");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_late_foreign_b");
    const foreignClaim = {
      referenceKey: "UTR-LATE-FOREIGN",
      reference: "UTR-LATE-FOREIGN",
      branchId: BRANCH_2,
      monthKey: "2026-11",
      statementId: b.id,
      paidAtMs: DEC_10TH,
      settledNetPaise: 12345,
      recordedBy: "u_other",
    };
    savedDocs[claimPath("UTR-LATE-FOREIGN")] = { ...foreignClaim };
    seedPayout(a, "payout_late_foreign");

    await settlePayoutRecord({
      payoutRecordId: "payout_late_foreign",
      razorpayPayoutId: "pout_late_f",
      utr: null,
      now: PAYOUT_NOW,
    });
    const late = await settlePayoutRecord({
      payoutRecordId: "payout_late_foreign",
      razorpayPayoutId: "pout_late_f",
      utr: "UTR-LATE-FOREIGN",
      now: PAYOUT_NOW + 1000,
    });

    // The money already moved: the payout is never refused...
    expect(late.status).toBe("processed");
    expect(late.referenceConflict).toMatchObject({ claimedBranchId: BRANCH_2 });
    // ...the foreign claim is never moved...
    expect(savedDocs[claimPath("UTR-LATE-FOREIGN")]).toEqual(foreignClaim);
    // ...the UTR is persisted for audit...
    expect(savedDocs[`settlement_payments/payout_late_foreign`].utr).toBe("UTR-LATE-FOREIGN");
    // ...and the branch-month is held for manual reconciliation.
    expect(savedDocs[ledgerPath(BRANCH)]).toMatchObject({
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
    });
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      payoutId: "payout_late_foreign",
      claimedBranchId: BRANCH_2,
    });
    expect(conflictRows()).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(1);

    // Replay: no second conflict row, no second alert, no second ledger row.
    await settlePayoutRecord({
      payoutRecordId: "payout_late_foreign",
      razorpayPayoutId: "pout_late_f",
      utr: "UTR-LATE-FOREIGN",
      now: PAYOUT_NOW + 2000,
    });
    expect(conflictRows()).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(1);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
  });

  it("W34-R5-F4: a duplicate-reference hold preserves a pre-existing recovery amount", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_marker");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_marker_b");
    savedDocs[claimPath("UTR-MARKER")] = {
      referenceKey: "UTR-MARKER",
      branchId: BRANCH_2,
      monthKey: "2026-11",
      statementId: b.id,
      paidAtMs: DEC_10TH,
    };
    seedPayout(a, "payout_marker");
    savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired = {
      statementId: a.id,
      branchId: BRANCH,
      monthKey: "2026-11",
      outstandingPaise: -45000,
      amountOwedByBranchPaise: 45000,
      surfacedAtMs: PAYOUT_NOW - 5000,
      reason: "negative_outstanding",
    };

    await settlePayoutRecord({
      payoutRecordId: "payout_marker",
      razorpayPayoutId: "pout_marker",
      utr: "UTR-MARKER",
      now: PAYOUT_NOW,
    });

    const marker = savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired;
    expect(marker).toMatchObject({
      reason: "duplicate_payment_reference",
      previousReason: "negative_outstanding",
      // The recovery debt is NOT forgiven by the merge.
      amountOwedByBranchPaise: 45000,
      payoutId: "payout_marker",
      claimedBranchId: BRANCH_2,
      referenceKey: "UTR-MARKER",
    });
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBe(true);
  });

  it("R5-P3-1: a late settle whose UTR is already in the same ledger is held, not credited twice", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_same_ledger_dup");
    const payoutAmount = 250_000;
    // Grow the statement net so ledgerNet + payoutAmount <= net: the old
    // released-stale-claim early guard would NOT catch this double credit.
    savedDocs[`branch_settlements/${a.id}`].netPayablePaise =
      a.netPayablePaise + payoutAmount;
    savedDocs[`branch_settlements/${a.id}`].outstandingPaise =
      a.netPayablePaise + payoutAmount;
    const payoutId = "payout_same_ledger_dup";
    seedReleasedStalePayout(a, payoutId, payoutAmount);
    // Pre-existing recovery marker must keep its debt and previousReason.
    savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired = {
      statementId: a.id,
      branchId: BRANCH,
      monthKey: "2026-11",
      outstandingPaise: -45000,
      amountOwedByBranchPaise: 45000,
      surfacedAtMs: PAYOUT_NOW - 5000,
      reason: "negative_outstanding",
    };

    const utr = "UTR-SAME-LEDGER-DUP";
    const manualPaidAtMs = istDateToMs(SETTLE_DATE);
    const manual = await markSettlementPaid({
      statementId: a.id,
      reference: utr,
      paidOn: SETTLE_DATE,
      settledNetPaise: a.netPayablePaise,
      caller: OWNER,
      now: DEC_10TH,
    });
    expect(manual.reused).toBe(false);
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(a.netPayablePaise);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    const statementBefore = { ...savedDocs[`branch_settlements/${a.id}`] };

    const settled = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: null,
      utr,
      now: PAYOUT_NOW,
    });

    const ledger = savedDocs[ledgerPath(BRANCH)];
    // The payout is persisted terminal with its UTR durable...
    expect(settled.status).toBe("processed");
    expect(settled.utr).toBe(utr);
    expect(settled.referenceConflict).toMatchObject({
      referenceKey: utr,
      reference: utr,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedStatementId: a.id,
      claimedPaidAtMs: manualPaidAtMs,
      detectedAtMs: PAYOUT_NOW,
    });
    expect(savedDocs[`settlement_payments/${payoutId}`]).toMatchObject({
      status: "processed",
      utr,
      settledAtMs: PAYOUT_NOW,
      updatedAtMs: PAYOUT_NOW,
      referenceConflictAtMs: PAYOUT_NOW,
    });
    // ...but the ledger credit is NOT repeated.
    expect(ledger.settledNetPaise).toBe(a.netPayablePaise);
    expect(ledger.payments).toHaveLength(1);
    expect(ledger.payments[0].reference).toBe(utr);
    // Statement payments/outstanding/paidStatus are untouched.
    const statementAfter = savedDocs[`branch_settlements/${a.id}`];
    expect(statementAfter.payments).toEqual(statementBefore.payments);
    expect(statementAfter.outstandingPaise).toBe(statementBefore.outstandingPaise);
    expect(statementAfter.paidStatus).toBe(statementBefore.paidStatus);
    // Ledger hold + marker (preserving prior recovery debt), active claim cleared.
    expect(ledger).toMatchObject({
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
      payoutBlockedAtMs: PAYOUT_NOW,
      activePayoutId: null,
      activePayoutStatus: "processed",
    });
    expect(ledger.manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      previousReason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      payoutId,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      referenceKey: utr,
      reference: utr,
    });
    // Exactly one deterministic conflict row and one HIGH alert snapshot.
    const conflictDocId = settlementReferenceConflictDocId(utr, payoutId);
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      eventId: null,
      event: "payout:settle",
      payoutRecordId: payoutId,
      branchId: BRANCH,
      monthKey: "2026-11",
      reference: utr,
      referenceKey: utr,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedStatementId: a.id,
      claimedPaidAtMs: manualPaidAtMs,
      status: "needs_review",
      reason: "settlement_reference_conflict",
    });
    expect(conflictRows()).toHaveLength(1);
    const alerts = Object.entries(savedDocs).filter(([path]) =>
      path.startsWith("dev_error_snapshots/ops_settlement_reference_conflict_")
    );
    expect(alerts).toHaveLength(1);
    expect((alerts[0][1] as any).message).toContain("same branch-month ledger");
    expect((alerts[0][1] as any).message).toContain("NOT credited again");

    // The resolver clears this same-branch-month hold with the same payoutId.
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "duplicate ledger entry reviewed",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 5000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      branchId: BRANCH,
      monthKey: "2026-11",
      referenceKey: utr,
      conflictDocId,
    });
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlockedReason).toBeUndefined();
    // The duplicate hold is cleared, but the pre-existing negative-outstanding
    // debt recovery marker it superseded is restored, never erased.
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toMatchObject({
      reason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      outstandingPaise: -45000,
    });
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired.payoutId).toBeUndefined();
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired.previousReason).toBeUndefined();
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      status: "resolved",
      resolvedPayoutId: payoutId,
    });
  });

  it("R5-P3-1: a released-stale-claim late settle with a distinct UTR still credits normally", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_same_ledger_distinct");
    const payoutAmount = 250_000;
    const payoutId = "payout_stale_distinct";
    seedReleasedStalePayout(a, payoutId, payoutAmount);

    const settled = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: null,
      utr: "UTR-STALE-DISTINCT",
      now: PAYOUT_NOW,
    });

    expect(settled.status).toBe("processed");
    expect(settled.utr).toBe("UTR-STALE-DISTINCT");
    expect(settled.referenceConflict).toBeUndefined();
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(payoutAmount);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);
    expect(savedDocs[ledgerPath(BRANCH)].payments[0].reference).toBe("UTR-STALE-DISTINCT");
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
    expect(savedDocs[claimPath("UTR-STALE-DISTINCT")]).toMatchObject({
      branchId: BRANCH,
      monthKey: "2026-11",
      payoutId,
    });
    expect(conflictRows()).toHaveLength(0);
    expect(opsAlertPaths()).toHaveLength(0);
  });

  it("R5-P3-1: a direct settle whose reference is already in the same ledger also skips the credit", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_direct_dup");
    const payoutId = "payout_direct_dup";
    seedPayout(a, payoutId);
    const paidAtMs = istDateToMs("2026-12-03");
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 10000,
      payments: [
        {
          paidAtMs,
          reference: " utr-direct-dup ",
          recordedBy: "u_manual",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 10000,
        },
      ],
      activePayoutId: payoutId,
      activePayoutStatus: "processing",
      payoutIds: [payoutId],
    };

    const settled = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_gw_1",
      utr: "UTR-DIRECT-DUP",
      now: PAYOUT_NOW,
    });

    expect(settled.status).toBe("processed");
    expect(settled.utr).toBe("UTR-DIRECT-DUP");
    expect(settled.referenceConflict).toMatchObject({
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedPaidAtMs: paidAtMs,
    });
    const ledger = savedDocs[ledgerPath(BRANCH)];
    expect(ledger.settledNetPaise).toBe(10000);
    expect(ledger.payments).toHaveLength(1);
    expect(ledger.payoutBlocked).toBe(true);
    expect(ledger.activePayoutId).toBeNull();
    // No claim existed: it is created from the existing manual row (its date,
    // amount and recorder), not from the uncredited payout entry.
    expect(savedDocs[claimPath("UTR-DIRECT-DUP")]).toMatchObject({
      referenceKey: "UTR-DIRECT-DUP",
      branchId: BRANCH,
      monthKey: "2026-11",
      paidAtMs,
      settledNetPaise: 10000,
      recordedBy: "u_manual",
      payoutId,
      source: "razorpayx_payout_duplicate_reference",
    });
    expect(savedDocs[`unmatched_payments/${settlementReferenceConflictDocId("UTR-DIRECT-DUP", payoutId)}`]).toMatchObject({
      event: "payout:settle",
      reason: "settlement_reference_conflict",
      referenceKey: "UTR-DIRECT-DUP",
    });
    expect(conflictRows()).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(1);
  });

  it("R5-P1: reversing an uncredited duplicate-settle payout does not subtract a phantom ledger credit", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_rev_uncredited");
    const payoutId = "payout_reverse_uncredited";
    const payoutAmount = 250_000;
    seedPayout(a, payoutId);
    const manualPaidAtMs = istDateToMs("2026-12-03");
    savedDocs[`settlement_payments/${payoutId}`].amountPaise = payoutAmount;
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 10000,
      payments: [
        {
          paidAtMs: manualPaidAtMs,
          reference: " utr-rev-dup ",
          recordedBy: "u_manual",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 10000,
        },
      ],
      activePayoutId: payoutId,
      activePayoutStatus: "processing",
      payoutIds: [payoutId],
      manualRecoveryRequired: {
        statementId: a.id,
        branchId: BRANCH,
        monthKey: "2026-11",
        outstandingPaise: -45000,
        amountOwedByBranchPaise: 45000,
        surfacedAtMs: PAYOUT_NOW - 5000,
        reason: "negative_outstanding",
      },
    };
    const settled = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_reverse_gw",
      utr: "UTR-REV-DUP",
      now: PAYOUT_NOW,
    });
    expect(settled.status).toBe("processed");
    expect(settled.ledgerCreditApplied).toBe(false);
    expect(settled.creditSkippedReason).toBe("duplicate_payment_reference");
    expect(savedDocs[`settlement_payments/${payoutId}`]).toMatchObject({
      ledgerCreditApplied: false,
      creditSkippedReason: "duplicate_payment_reference",
    });
    const conflictDocId = settlementReferenceConflictDocId("UTR-REV-DUP", payoutId);
    const ledgerBefore = JSON.parse(JSON.stringify(savedDocs[ledgerPath(BRANCH)]));
    const statementBefore = JSON.parse(JSON.stringify(savedDocs[`branch_settlements/${a.id}`]));
    const reversalAlertPaths = () =>
      Object.keys(savedDocs).filter((path) =>
        path.startsWith("dev_error_snapshots/ops_settlement_reversal_of_uncredited_payout_")
      );
    expect(reversalAlertPaths()).toHaveLength(0);

    const reversed = await reversePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_reverse_gw",
      failureReason: "beneficiary bank rejected credit",
      now: PAYOUT_NOW + 5000,
    });
    expect(reversed.status).toBe("reversed");
    const ledgerAfter = savedDocs[ledgerPath(BRANCH)];
    expect(ledgerAfter.settledNetPaise).toBe(10000);
    expect(ledgerAfter.payments).toEqual(ledgerBefore.payments);
    expect(ledgerAfter.payments).toHaveLength(1);
    expect(ledgerAfter.payoutBlocked).toBe(true);
    expect(ledgerAfter.payoutBlockedReason).toBe("duplicate_payment_reference");
    expect(ledgerAfter.payoutBlockedAtMs).toBe(PAYOUT_NOW);
    expect(ledgerAfter.manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      previousReason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      payoutId,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      referenceKey: "UTR-REV-DUP",
      reference: "UTR-REV-DUP",
    });
    expect(String(ledgerAfter.manualRecoveryRequired.note)).toContain("reversed");
    expect(String(ledgerAfter.manualRecoveryRequired.note)).toContain("no ledger credit");
    const statementAfter = savedDocs[`branch_settlements/${a.id}`];
    expect(statementAfter.payments).toEqual(statementBefore.payments);
    expect(statementAfter.outstandingPaise).toBe(statementBefore.outstandingPaise);
    expect(statementAfter.paidStatus).toBe(statementBefore.paidStatus);
    expect(savedDocs[`settlement_payments/${payoutId}`]).toMatchObject({
      status: "reversed",
      gatewayStatus: "reversed",
      reversedAtMs: PAYOUT_NOW + 5000,
      updatedAtMs: PAYOUT_NOW + 5000,
      ledgerCreditApplied: false,
      creditSkippedReason: "duplicate_payment_reference",
      reversedWithoutLedgerCredit: true,
    });
    expect(String(savedDocs[`settlement_payments/${payoutId}`].failureReason)).toContain(
      "beneficiary bank rejected credit"
    );
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      status: "needs_review",
      payoutReversed: true,
      payoutReversedAtMs: PAYOUT_NOW + 5000,
      payoutRecordId: payoutId,
      referenceKey: "UTR-REV-DUP",
      reason: "settlement_reference_conflict",
    });
    expect(reversalAlertPaths()).toEqual([
      `dev_error_snapshots/ops_settlement_reversal_of_uncredited_payout_${payoutId}`,
    ]);
    const reversalAlert = savedDocs[reversalAlertPaths()[0]];
    expect(String(reversalAlert.message)).toMatch(/reversed after a duplicate-reference settle/i);
    expect(String(reversalAlert.message)).toContain("no ledger credit existed to reverse");
    expect(String(reversalAlert.message)).toContain("manual recovery hold remains");

    // Replay is a pure no-op: no second alert, no second ledger mutation.
    const replay = await reversePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_reverse_gw",
      failureReason: "beneficiary bank rejected credit",
      now: PAYOUT_NOW + 9000,
    });
    expect(replay.status).toBe("reversed");
    expect(reversalAlertPaths()).toHaveLength(1);
    expect(savedDocs[`settlement_payments/${payoutId}`].reversedAtMs).toBe(PAYOUT_NOW + 5000);
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(10000);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);

    // The re-raised hold can still be resolved by payoutId.
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "uncredited duplicate payout reversed",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 10000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      referenceKey: "UTR-REV-DUP",
      conflictDocId,
    });
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
    // Resolving the re-raised duplicate hold restores the debt marker it
    // superseded instead of deleting it.
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toMatchObject({
      reason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      outstandingPaise: -45000,
    });
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      status: "resolved",
      resolvedPayoutId: payoutId,
    });
  });

  it("resolving a duplicate-reference hold restores a negative-outstanding marker and stays idempotent", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_resolve_restore_debt");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_resolve_restore_debt_b");
    const payoutId = "payout_resolve_restore_debt";
    const utr = "UTR-RESOLVE-RESTORE-DEBT";
    savedDocs[claimPath(utr)] = {
      referenceKey: utr,
      reference: utr,
      branchId: BRANCH_2,
      monthKey: "2026-11",
      statementId: b.id,
      paidAtMs: DEC_10TH,
    };
    seedPayout(a, payoutId);
    const priorMarker = {
      statementId: a.id,
      branchId: BRANCH,
      monthKey: "2026-11",
      outstandingPaise: -45000,
      amountOwedByBranchPaise: 45000,
      surfacedAtMs: PAYOUT_NOW - 5000,
      reason: "negative_outstanding",
    };
    savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired = { ...priorMarker };

    await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_resolve_restore_debt",
      utr,
      now: PAYOUT_NOW,
    });
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      previousReason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      payoutId,
      referenceKey: utr,
    });

    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "duplicate reconciled; debt remains owed",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 5000,
    });
    expect(resolved).toMatchObject({ resolved: true, alreadyResolved: false, payoutId, referenceKey: utr });
    const ledger = savedDocs[ledgerPath(BRANCH)];
    expect(ledger.payoutBlocked).toBeUndefined();
    expect(ledger.payoutBlockedReason).toBeUndefined();
    expect(ledger.manualRecoveryRequired).toEqual(priorMarker);

    // Repeated resolution stays idempotent and leaves the restored debt marker intact.
    const second = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "duplicate reconciled; debt remains owed",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 6000,
    });
    expect(second).toMatchObject({ resolved: false, alreadyResolved: true, payoutId, referenceKey: utr });
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toEqual(priorMarker);
  });

  it("R5-P1: a legacy processed payout without credit evidence fails closed on a same-branch conflict", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_rev_legacy");
    const payoutId = "payout_reverse_legacy";
    const reference = "UTR-LEGACY-REV";
    const manualPaidAtMs = istDateToMs("2026-12-03");
    const conflictDocId = settlementReferenceConflictDocId(reference, payoutId);
    savedDocs[`settlement_payments/${payoutId}`] = {
      recordType: "payout",
      id: payoutId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: "2026-11",
      statementId: a.id,
      statementVersion: a.version,
      amountPaise: 250000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_legacy_rev",
      attemptNumber: 1,
      status: "processed",
      gatewayStatus: "processed",
      razorpayPayoutId: "pout_legacy_gw",
      utr: reference,
      failureReason: null,
      beneficiary: {},
      sourceAccountNumberLast4: "6905",
      initiatedBy: OWNER.uid,
      initiatedByEmail: OWNER.email,
      claimedAtMs: PAYOUT_NOW - 60000,
      updatedAtMs: PAYOUT_NOW,
      referenceConflict: {
        referenceKey: reference,
        reference,
        claimedBranchId: BRANCH,
        claimedMonthKey: "2026-11",
        claimedStatementId: a.id,
        claimedPaidAtMs: manualPaidAtMs,
        detectedAtMs: PAYOUT_NOW,
      },
    };
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 10000,
      payments: [
        {
          paidAtMs: manualPaidAtMs,
          reference,
          recordedBy: "u_manual",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 10000,
        },
      ],
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
      payoutBlockedAtMs: PAYOUT_NOW - 1000,
      activePayoutId: "payout_active_other",
      activePayoutStatus: "processing",
      payoutIds: [payoutId, "payout_active_other"],
      manualRecoveryRequired: {
        statementId: a.id,
        branchId: BRANCH,
        monthKey: "2026-11",
        outstandingPaise: -45000,
        amountOwedByBranchPaise: 45000,
        surfacedAtMs: PAYOUT_NOW - 5000,
        reason: "duplicate_payment_reference",
        previousReason: "negative_outstanding",
        payoutId,
        referenceKey: reference,
        reference,
        claimedBranchId: BRANCH,
        claimedMonthKey: "2026-11",
        note: "old marker",
      },
    };
    savedDocs[`unmatched_payments/${conflictDocId}`] = {
      eventId: null,
      event: "payout:settle",
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_legacy_gw",
      branchId: BRANCH,
      monthKey: "2026-11",
      statementId: a.id,
      reference,
      referenceKey: reference,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedStatementId: a.id,
      claimedPaidAtMs: manualPaidAtMs,
      creditedAmountPaise: 250000,
      status: "needs_review",
      reason: "settlement_reference_conflict",
    };
    const statementBefore = JSON.parse(JSON.stringify(savedDocs[`branch_settlements/${a.id}`]));

    const reversed = await reversePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_legacy_gw",
      now: PAYOUT_NOW + 5000,
    });
    expect(reversed.status).toBe("reversed");
    const ledger = savedDocs[ledgerPath(BRANCH)];
    expect(ledger.settledNetPaise).toBe(10000);
    expect(ledger.payments).toHaveLength(1);
    expect(ledger.payments[0].reference).toBe(reference);
    expect(ledger.activePayoutId).toBe("payout_active_other");
    expect(ledger.activePayoutStatus).toBe("processing");
    expect(ledger.payoutBlocked).toBe(true);
    expect(ledger.payoutBlockedAtMs).toBe(PAYOUT_NOW - 1000);
    expect(ledger.manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      previousReason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      payoutId,
      referenceKey: reference,
      reference,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
    });
    expect(savedDocs[`branch_settlements/${a.id}`].payments).toEqual(statementBefore.payments);
    expect(savedDocs[`branch_settlements/${a.id}`].outstandingPaise).toBe(
      statementBefore.outstandingPaise
    );
    expect(savedDocs[`settlement_payments/${payoutId}`]).toMatchObject({
      status: "reversed",
      ledgerCreditApplied: false,
      reversedWithoutLedgerCredit: true,
    });
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      status: "needs_review",
      payoutReversed: true,
      payoutReversedAtMs: PAYOUT_NOW + 5000,
      payoutRecordId: payoutId,
    });
    expect(
      Object.keys(savedDocs).filter((path) =>
        path.startsWith("dev_error_snapshots/ops_settlement_reversal_of_uncredited_payout_")
      )
    ).toHaveLength(1);
  });

  it("R5-P2: a late UTR already present in the same ledger is surfaced, held and alerted once", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_late_dup_scan");
    const payoutId = "payout_late_dup_scan";
    const utr = "UTR-LATE-DUP-MANUAL";
    seedPayout(a, payoutId);
    const initial = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_gw_scan",
      utr: null,
      now: PAYOUT_NOW,
    });
    expect(initial.status).toBe("processed");
    expect(initial.ledgerCreditApplied).toBe(true);
    expect(initial.creditSkippedReason).toBeNull();
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(1);

    const manualPaidAtMs = istDateToMs("2026-12-04");
    const ledgerBefore = savedDocs[ledgerPath(BRANCH)];
    ledgerBefore.payments = [
      ...ledgerBefore.payments,
      {
        paidAtMs: manualPaidAtMs,
        reference: ` ${utr.toLowerCase()} `,
        recordedBy: "u_manual",
        recordedByEmail: null,
        note: "manual",
        settledNetPaise: 12345,
      },
    ];
    ledgerBefore.settledNetPaise = Number(ledgerBefore.settledNetPaise) + 12345;
    ledgerBefore.manualRecoveryRequired = {
      statementId: a.id,
      branchId: BRANCH,
      monthKey: "2026-11",
      outstandingPaise: -45000,
      amountOwedByBranchPaise: 45000,
      surfacedAtMs: PAYOUT_NOW - 5000,
      reason: "negative_outstanding",
    };
    const ledgerSnapshotBeforeLate = JSON.parse(JSON.stringify(savedDocs[ledgerPath(BRANCH)]));
    const paymentsCountBeforeLate = savedDocs[ledgerPath(BRANCH)].payments.length;
    const settledNetBeforeLate = savedDocs[ledgerPath(BRANCH)].settledNetPaise;

    const late = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_gw_scan",
      utr,
      now: PAYOUT_NOW + 1000,
    });
    expect(late.status).toBe("processed");
    expect(late.utr).toBe(utr);
    expect(late.referenceConflict).toMatchObject({
      referenceKey: utr,
      reference: utr,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedStatementId: a.id,
      claimedPaidAtMs: manualPaidAtMs,
      detectedAtMs: PAYOUT_NOW + 1000,
    });
    const ledger = savedDocs[ledgerPath(BRANCH)];
    expect(ledger.settledNetPaise).toBe(settledNetBeforeLate);
    expect(ledger.payments).toHaveLength(paymentsCountBeforeLate);
    expect(ledger.payments).toEqual(ledgerSnapshotBeforeLate.payments);
    expect(ledger.payoutBlocked).toBe(true);
    expect(ledger.payoutBlockedReason).toBe("duplicate_payment_reference");
    expect(ledger.payoutBlockedAtMs).toBe(PAYOUT_NOW + 1000);
    expect(ledger.manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      previousReason: "negative_outstanding",
      amountOwedByBranchPaise: 45000,
      payoutId,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      referenceKey: utr,
      reference: utr,
    });
    expect(String(ledger.manualRecoveryRequired.note)).toContain("same branch-month ledger");
    expect(savedDocs[`settlement_payments/${payoutId}`]).toMatchObject({
      utr,
      referenceConflictAtMs: PAYOUT_NOW + 1000,
      referenceConflict: { referenceKey: utr, claimedBranchId: BRANCH },
    });
    // Claim created from the existing manual row, not from the late payment entry.
    expect(savedDocs[claimPath(utr)]).toMatchObject({
      referenceKey: utr,
      branchId: BRANCH,
      monthKey: "2026-11",
      paidAtMs: manualPaidAtMs,
      settledNetPaise: 12345,
      recordedBy: "u_manual",
      payoutId,
      source: "razorpayx_payout_late_utr_duplicate_reference",
    });
    const conflictDocId = settlementReferenceConflictDocId(utr, payoutId);
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      event: "payout:late-utr",
      payoutRecordId: payoutId,
      branchId: BRANCH,
      monthKey: "2026-11",
      referenceKey: utr,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedPaidAtMs: manualPaidAtMs,
      status: "needs_review",
      reason: "settlement_reference_conflict",
    });
    expect(conflictRows()).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(1);
    const alert = savedDocs[opsAlertPaths()[0]];
    expect(String(alert.message)).toContain("same branch-month ledger");
    expect(String(alert.message)).toContain("NOT credited again");

    // Replay no-op: no second conflict row, alert or ledger row.
    await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_gw_scan",
      utr,
      now: PAYOUT_NOW + 2000,
    });
    expect(conflictRows()).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(1);
    expect(savedDocs[ledgerPath(BRANCH)].payments).toHaveLength(paymentsCountBeforeLate);
    expect(savedDocs[ledgerPath(BRANCH)].settledNetPaise).toBe(settledNetBeforeLate);
  });

  it("R5-P2: a late UTR equal to the payout's own settle reference is not a duplicate", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_late_own_ref");
    const payoutId = "payout_late_own_ref";
    seedPayout(a, payoutId);
    await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_gw_own",
      utr: null,
      now: PAYOUT_NOW,
    });
    const late = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_gw_own",
      utr: "POUT_GW_OWN",
      now: PAYOUT_NOW + 1000,
    });
    expect(late.status).toBe("processed");
    expect(late.utr).toBe("POUT_GW_OWN");
    expect(late.referenceConflict).toBeUndefined();
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
    expect(conflictRows()).toHaveLength(0);
    expect(opsAlertPaths()).toHaveLength(0);
    expect(savedDocs[claimPath("POUT_GW_OWN")].source).toBe("razorpayx_payout");
  });

  it("R5-P3: a settle duplicate that ALSO collides with a foreign claim surfaces both owners", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_both_settle_a");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_both_settle_b");
    const ref = "UTR-BOTH-OWNERS";
    const payoutId = "payout_both_owners";
    seedPayout(a, payoutId);
    const manualPaidAtMs = istDateToMs("2026-12-03");
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 10000,
      payments: [
        {
          paidAtMs: manualPaidAtMs,
          reference: ref,
          recordedBy: "u_manual",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 10000,
        },
      ],
      activePayoutId: payoutId,
      activePayoutStatus: "processing",
      payoutIds: [payoutId],
    };
    savedDocs[claimPath(ref)] = {
      referenceKey: ref,
      reference: ref,
      branchId: BRANCH_2,
      monthKey: "2026-11",
      statementId: b.id,
      paidAtMs: DEC_10TH,
      settledNetPaise: 12345,
      recordedBy: "u_other",
    };
    const foreignClaim = { ...savedDocs[claimPath(ref)] };
    const settled = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_both_gw",
      utr: ref,
      now: PAYOUT_NOW,
    });
    expect(settled.referenceConflict).toMatchObject({
      referenceKey: ref,
      reference: ref,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedStatementId: a.id,
      claimedPaidAtMs: manualPaidAtMs,
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
    });
    const ledger = savedDocs[ledgerPath(BRANCH)];
    expect(ledger.settledNetPaise).toBe(10000);
    expect(ledger.payments).toHaveLength(1);
    expect(ledger.manualRecoveryRequired).toMatchObject({
      payoutId,
      reason: "duplicate_payment_reference",
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
      referenceKey: ref,
    });
    expect(String(ledger.manualRecoveryRequired.note)).toContain(BRANCH_2);
    const conflictDocId = settlementReferenceConflictDocId(ref, payoutId);
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
      payoutRecordId: payoutId,
      referenceKey: ref,
    });
    expect(savedDocs[claimPath(ref)]).toEqual(foreignClaim);
    expect(opsAlertPaths()).toHaveLength(1);
    const alert = savedDocs[opsAlertPaths()[0]];
    expect(String(alert.message)).toContain("same branch-month ledger");
    expect(String(alert.message)).toContain(a.id);
    expect(String(alert.message)).toContain(`${BRANCH_2} / 2026-11`);
    expect(String(alert.message)).toContain(b.id);
    expect(alert.context).toMatchObject({
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
    });
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "both owners reconciled",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 5000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      referenceKey: ref,
      conflictDocId,
    });
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
  });

  it("R5-P3: a late-UTR duplicate that ALSO collides with a foreign claim surfaces both owners", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_both_late_a");
    const b = await statementFor(BRANCH_2, "2026-11", NOV, "o_both_late_b");
    const ref = "UTR-BOTH-LATE";
    const payoutId = "payout_both_late";
    seedPayout(a, payoutId);
    await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_both_late_gw",
      utr: null,
      now: PAYOUT_NOW,
    });
    const manualPaidAtMs = istDateToMs("2026-12-04");
    const ledger = savedDocs[ledgerPath(BRANCH)];
    ledger.payments = [
      ...ledger.payments,
      {
        paidAtMs: manualPaidAtMs,
        reference: ref,
        recordedBy: "u_manual",
        recordedByEmail: null,
        note: "manual",
        settledNetPaise: 22222,
      },
    ];
    const ledgerNetBefore = ledger.settledNetPaise;
    savedDocs[claimPath(ref)] = {
      referenceKey: ref,
      reference: ref,
      branchId: BRANCH_2,
      monthKey: "2026-11",
      statementId: b.id,
      paidAtMs: DEC_10TH,
      settledNetPaise: 22222,
      recordedBy: "u_other",
    };
    const foreignClaim = { ...savedDocs[claimPath(ref)] };
    const late = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_both_late_gw",
      utr: ref,
      now: PAYOUT_NOW + 1000,
    });
    expect(late.status).toBe("processed");
    expect(late.referenceConflict).toMatchObject({
      referenceKey: ref,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedPaidAtMs: manualPaidAtMs,
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
    });
    const ledgerAfter = savedDocs[ledgerPath(BRANCH)];
    expect(ledgerAfter.settledNetPaise).toBe(ledgerNetBefore);
    expect(ledgerAfter.payments).toHaveLength(2);
    expect(savedDocs[claimPath(ref)]).toEqual(foreignClaim);
    expect(ledgerAfter.manualRecoveryRequired).toMatchObject({
      reason: "duplicate_payment_reference",
      payoutId,
      referenceKey: ref,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
    });
    const conflictDocId = settlementReferenceConflictDocId(ref, payoutId);
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      event: "payout:late-utr",
      payoutRecordId: payoutId,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedMonthKey: "2026-11",
      foreignClaimedStatementId: b.id,
      foreignClaimedPaidAtMs: DEC_10TH,
    });
    expect(conflictRows()).toHaveLength(1);
    expect(opsAlertPaths()).toHaveLength(1);
    const alert = savedDocs[opsAlertPaths()[0]];
    expect(String(alert.message)).toContain("same branch-month ledger");
    expect(String(alert.message)).toContain(`${BRANCH_2} / 2026-11`);
    expect(String(alert.message)).toContain(b.id);
    expect(alert.context).toMatchObject({
      claimedBranchId: BRANCH,
      foreignClaimedBranchId: BRANCH_2,
      foreignClaimedStatementId: b.id,
    });
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "late both reconciled",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 5000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      referenceKey: ref,
      conflictDocId,
    });
  });

  it("R5-P3: reversing a settled payout never clobbers another payout's activePayoutStatus", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_rev_active_other");
    const payoutId = "payout_rev_credited";
    const otherActive = "payout_other_active";
    seedPayout(a, payoutId);
    await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_rev_credited_gw",
      utr: "UTR-REV-CREDITED",
      now: PAYOUT_NOW,
    });
    expect(savedDocs[`settlement_payments/${payoutId}`].ledgerCreditApplied).toBe(true);
    const ledgerPathBranch = ledgerPath(BRANCH);
    savedDocs[ledgerPathBranch].activePayoutId = otherActive;
    savedDocs[ledgerPathBranch].activePayoutStatus = "processing";
    const ledgerNetBefore = savedDocs[ledgerPathBranch].settledNetPaise;
    const paymentsBefore = savedDocs[ledgerPathBranch].payments.length;

    const reversed = await reversePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_rev_credited_gw",
      failureReason: "bank returned",
      now: PAYOUT_NOW + 5000,
    });
    expect(reversed.status).toBe("reversed");
    const ledger = savedDocs[ledgerPathBranch];
    expect(ledger.activePayoutId).toBe(otherActive);
    expect(ledger.activePayoutStatus).toBe("processing");
    expect(ledger.settledNetPaise).toBe(ledgerNetBefore - a.netPayablePaise);
    expect(ledger.payments).toHaveLength(paymentsBefore + 1);
    expect(String(ledger.payments[ledger.payments.length - 1].reference)).toContain("REV:");
  });

  it("R5-P3: resolver uses the marker's reference key among payout candidates and stays idempotent after a late UTR", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_resolver_late_key");
    const payoutId = "payout_resolver_late_key";
    const gatewayId = "pout_gateway_hold_key";
    const lateUtr = "UTR-RESOLVER-LATE";
    const markerKey = normalisePaymentReference(gatewayId);
    const conflictDocId = settlementReferenceConflictDocId(markerKey, payoutId);
    savedDocs[`settlement_payments/${payoutId}`] = {
      recordType: "payout",
      id: payoutId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: "2026-11",
      statementId: a.id,
      statementVersion: a.version,
      amountPaise: 100000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_resolver_late",
      attemptNumber: 1,
      status: "processed",
      gatewayStatus: "processed",
      razorpayPayoutId: gatewayId,
      utr: lateUtr,
      failureReason: null,
      beneficiary: {},
      sourceAccountNumberLast4: "6905",
      initiatedBy: OWNER.uid,
      initiatedByEmail: OWNER.email,
      claimedAtMs: PAYOUT_NOW - 60000,
      updatedAtMs: PAYOUT_NOW,
    };
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 10000,
      payments: [
        {
          paidAtMs: DEC_10TH,
          reference: gatewayId,
          recordedBy: "u_manual",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 10000,
        },
      ],
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
      payoutBlockedAtMs: PAYOUT_NOW,
      manualRecoveryRequired: {
        statementId: a.id,
        branchId: BRANCH,
        monthKey: "2026-11",
        outstandingPaise: -45000,
        amountOwedByBranchPaise: 45000,
        surfacedAtMs: PAYOUT_NOW,
        reason: "duplicate_payment_reference",
        payoutId,
        detectedAtMs: PAYOUT_NOW,
        referenceKey: markerKey,
        reference: gatewayId,
        claimedBranchId: BRANCH,
        claimedMonthKey: "2026-11",
      },
    };
    savedDocs[`unmatched_payments/${conflictDocId}`] = {
      eventId: null,
      event: "payout:settle",
      payoutRecordId: payoutId,
      razorpayPayoutId: gatewayId,
      branchId: BRANCH,
      monthKey: "2026-11",
      statementId: a.id,
      reference: gatewayId,
      referenceKey: markerKey,
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
      claimedStatementId: a.id,
      claimedPaidAtMs: DEC_10TH,
      creditedAmountPaise: 100000,
      status: "needs_review",
      reason: "settlement_reference_conflict",
    };
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "gateway id hold reconciled after late UTR",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 5000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      branchId: BRANCH,
      monthKey: "2026-11",
      referenceKey: markerKey,
      conflictDocId,
    });
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBeUndefined();
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toBeUndefined();
    expect(savedDocs[`unmatched_payments/${conflictDocId}`]).toMatchObject({
      status: "resolved",
      resolvedPayoutId: payoutId,
      referenceKey: markerKey,
    });
    expect(
      savedDocs[`unmatched_payments/${settlementReferenceConflictDocId(lateUtr, payoutId)}`]
    ).toBeUndefined();
    const audits = () =>
      Object.entries(savedDocs).filter(
        ([path, data]) =>
          path.startsWith("admin_audit_logs/") &&
          (data as any)?.action === "settlement_reference_conflict_resolved"
      );
    expect(audits()).toHaveLength(1);
    expect((audits()[0][1] as any).metadata).toMatchObject({
      payoutId,
      referenceKey: markerKey,
    });
    const second = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "gateway id hold reconciled after late UTR",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 6000,
    });
    expect(second).toMatchObject({
      resolved: false,
      alreadyResolved: true,
      payoutId,
      referenceKey: markerKey,
      conflictDocId,
    });
    expect(audits()).toHaveLength(1);
  });

  it("R5-P3: resolver refuses a hold keyed on a reference the payout does not carry", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_resolver_stale_key");
    const payoutId = "payout_resolver_stale_key";
    savedDocs[`settlement_payments/${payoutId}`] = {
      recordType: "payout",
      id: payoutId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: "2026-11",
      statementId: a.id,
      statementVersion: a.version,
      amountPaise: 100000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_resolver_stale",
      attemptNumber: 1,
      status: "processed",
      gatewayStatus: "processed",
      razorpayPayoutId: "pout_now_only",
      utr: "UTR-NOW-ONLY",
      failureReason: null,
      beneficiary: {},
      sourceAccountNumberLast4: "6905",
      initiatedBy: OWNER.uid,
      initiatedByEmail: OWNER.email,
      claimedAtMs: PAYOUT_NOW - 60000,
      updatedAtMs: PAYOUT_NOW,
    };
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 0,
      payments: [],
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
      payoutBlockedAtMs: PAYOUT_NOW,
      manualRecoveryRequired: {
        statementId: a.id,
        branchId: BRANCH,
        monthKey: "2026-11",
        outstandingPaise: 0,
        amountOwedByBranchPaise: 0,
        surfacedAtMs: PAYOUT_NOW,
        reason: "duplicate_payment_reference",
        payoutId,
        detectedAtMs: PAYOUT_NOW,
        referenceKey: "UTR-UNRELATED-OLD",
        reference: "UTR-UNRELATED-OLD",
        claimedBranchId: BRANCH,
        claimedMonthKey: "2026-11",
      },
    };
    await expect(
      resolveSettlementReferenceConflict({
        payoutId,
        reason: "stale key must refuse",
        confirm: true,
        caller: OWNER,
        now: PAYOUT_NOW + 5000,
      })
    ).rejects.toMatchObject({
      code: "SETTLEMENT_REFERENCE_CONFLICT_STALE",
      statusCode: 409,
    });
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBe(true);
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired).toMatchObject({
      payoutId,
      referenceKey: "UTR-UNRELATED-OLD",
    });
  });

  it("R5-P3: a hold keyed on the gateway payout id resolves after a late UTR replaces payout.utr", async () => {
    const a = await statementFor(BRANCH, "2026-11", NOV, "o_resolver_integration");
    const payoutId = "payout_resolver_integration";
    const gatewayId = "pout_gw_integration";
    const manualPaidAtMs = istDateToMs("2026-12-03");
    seedPayout(a, payoutId);
    savedDocs[`settlement_payments/${payoutId}`].razorpayPayoutId = gatewayId;
    savedDocs[ledgerPath(BRANCH)] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      settledNetPaise: 10000,
      payments: [
        {
          paidAtMs: manualPaidAtMs,
          reference: gatewayId,
          recordedBy: "u_manual",
          recordedByEmail: null,
          note: null,
          settledNetPaise: 10000,
        },
      ],
      activePayoutId: payoutId,
      activePayoutStatus: "processing",
      payoutIds: [payoutId],
    };
    const duplicateSettle = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: gatewayId,
      utr: null,
      now: PAYOUT_NOW,
    });
    expect(duplicateSettle.status).toBe("processed");
    expect(duplicateSettle.referenceConflict).toMatchObject({
      referenceKey: normalisePaymentReference(gatewayId),
      claimedBranchId: BRANCH,
      claimedMonthKey: "2026-11",
    });
    expect(savedDocs[ledgerPath(BRANCH)].manualRecoveryRequired.referenceKey).toBe(
      normalisePaymentReference(gatewayId)
    );
    const late = await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: gatewayId,
      utr: "UTR-AFTER-HOLD",
      now: PAYOUT_NOW + 1000,
    });
    expect(late.status).toBe("processed");
    expect(late.utr).toBe("UTR-AFTER-HOLD");
    expect(savedDocs[`settlement_payments/${payoutId}`].utr).toBe("UTR-AFTER-HOLD");
    expect(savedDocs[ledgerPath(BRANCH)].payoutBlocked).toBe(true);
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason: "late UTR arrived; hold reconciled",
      confirm: true,
      caller: OWNER,
      now: PAYOUT_NOW + 5000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      referenceKey: normalisePaymentReference(gatewayId),
      conflictDocId: settlementReferenceConflictDocId(
        normalisePaymentReference(gatewayId),
        payoutId
      ),
    });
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
