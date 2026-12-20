import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Franchise settlement service (owner decision 2026-11-20): month-end
 * statements per branch, stored immutably, regenerated as a new version, with a
 * server-recorded "mark as paid" (reference + date) for owner/brand roles.
 *
 * Hermetic: in-memory Firestore shim (queries, transactions, FieldValue
 * increments), no network, no gateway, no clock dependency (every call takes
 * `now`).
 */

const { savedDocs, mockDb, queries } = vi.hoisted(() => {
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
      // Timestamps arrive as Firestore-shaped objects in the seed, so every
      // ordering comparison goes through millis rather than Number().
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
        if (after) {
          paths = paths.filter((path) => path.slice(col.length + 1) > after);
        }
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
  return { savedDocs, mockDb, queries };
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

import {
  SETTLEMENT_PAYMENT_REFERENCES,
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
  classifySettlementPendingCorrections,
  generateSettlementStatement,
  listSettlements,
  markSettlementPaid,
  exportSettlementsCsv,
  runMonthlySettlementScheduler,
  SettlementError,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds, settlementStatementId } from "../src/modules/settlements/settlementMath";

const BRANCH = "br_surat";
const OTHER = "br_ahmedabad";
const NOV = settlementMonthBounds("2026-11");
const DEC_1ST = NOV.endMs + 60 * 60 * 1000;

const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@x.com" };
const BRAND_MGR = { uid: "u_brand", role: "developer" };
const BRANCH_OWNER = { uid: "u_br", role: "branch_owner", branchIds: [BRANCH] };
const OTHER_BRANCH_OWNER = { uid: "u_br2", role: "branch_owner", branchIds: [OTHER] };
const STAFF = { uid: "u_staff", role: "branch_staff", branchIds: [BRANCH] };

function seedBranch(id = BRANCH, extra: Record<string, any> = {}) {
  savedDocs[`branches/${id}`] = {
    name: id === BRANCH ? "Burgonomics - Surat" : "Burgonomics - Ahmedabad",
    active: true,
    createdAt: { toMillis: () => NOV.startMs - 100 * 24 * 3600 * 1000 },
    ...extra,
  };
}

function seedOnline(id: string, branchId: string, atMs: number, collectedPaise: number, refunded = 0) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId,
    createdAt: { toMillis: () => atMs },
    settlementEffectiveAtMs: atMs,
    paymentChannel: "razorpay",
    payment: { capturedAmountPaise: collectedPaise },
    refundedTotalPaise: refunded,
    settlementProcessedRefunds: refunded ? { rf_seed: refunded } : {},
    status: { code: "DELIVERED" },
  };
}

function seedCash(id: string, branchId: string, atMs: number, rupees: number, code = "COMPLETED") {
  savedDocs[`orders/${id}`] = {
    id,
    branchId,
    createdAt: { toMillis: () => atMs },
    settlementEffectiveAtMs: atMs,
    settlementCaptureState: "confirmed",
    customerId: "cust_walkin",
    paymentMethod: "cod",
    status: { code },
    pricing: { grandTotal: rupees },
  };
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  queries.length = 0;
  seedBranch();
  seedBranch(OTHER);
});

describe("generateSettlementStatement", () => {
  it("RED->GREEN: builds a closed month statement and no longer applies a flat fee", async () => {
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 500000);
    seedCash("c1", BRANCH, NOV.startMs + 2000, 1200);
    const statement = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_1ST,
    });
    expect(statement).not.toBeNull();

    expect(statement!.id).toBe(settlementStatementId(BRANCH, "2026-11", 1));
    expect(statement!.onlineCollectedPaise).toBe(500000);
    expect(statement!.cashCollectedPaise).toBe(120000);
    // This legacy fixture has no pricing split, so there is no ONLINE commission
    // and the old flat fee is gone. The 5,000.00 online collection loses the
    // 2.36% gateway fee (11,800), and the completed 1,200.00 cash sale carries
    // its own 5% + GST (6,743).
    expect(statement!.platformFeePaise).toBe(0);
    expect(statement!.gatewayFeePaise).toBe(11800);
    expect(statement!.cashCommissionTotalPaise).toBe(6743);
    expect(statement!.netPayablePaise).toBe(481457);
    expect(statement!.monthClosed).toBe(true);
    expect(statement!.version).toBe(1);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${statement!.id}`]).toMatchObject({
      netPayablePaise: 481457,
      paidStatus: "unpaid",
    });
  });

  it("refuses a branch_owner generating a statement (owner/brand only)", async () => {
    seedBranch();
    await expect(
      generateSettlementStatement({
        branchId: BRANCH,
        monthKey: "2026-11",
        caller: BRANCH_OWNER,
        source: "on_demand",
        now: DEC_1ST,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_FORBIDDEN" });
  });

  it("refuses a month that has not closed yet", async () => {
    seedBranch();
    await expect(
      generateSettlementStatement({
        branchId: BRANCH,
        monthKey: "2026-11",
        caller: OWNER,
        source: "on_demand",
        now: NOV.startMs + 5 * 24 * 3600 * 1000,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_MONTH_OPEN" });
  });

  it("a regeneration writes a NEW version and leaves v1 byte-identical", async () => {
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 500000);
    const first = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_1ST,
    });
    const v1 = { ...savedDocs[`${SETTLEMENT_STATEMENTS}/${first.id}`] };

    seedOnline("o2", BRANCH, NOV.startMs + 3000, 250000);
    const second = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_1ST,
    });

    expect(second.version).toBe(2);
    expect(second.id).not.toBe(first.id);
    // 7,500.00 collected with no pricing break: 2.36% gateway fee only.
    expect(second.gatewayFeePaise).toBe(17700);
    expect(second.netPayablePaise).toBe(732300);
    const after = savedDocs[`${SETTLEMENT_STATEMENTS}/${first.id}`];
    // Only the `current` marker moves; every amount stays immutable.
    expect({ ...after, current: v1.current }).toEqual(v1);
    expect(after.current).toBe(false);
  });

  it("refuses an unknown branch instead of inventing a statement", async () => {
    await expect(
      generateSettlementStatement({
        branchId: "br_missing",
        monthKey: "2026-11",
        caller: OWNER,
        source: "on_demand",
        now: DEC_1ST,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_BRANCH_UNKNOWN" });
  });

  it("marks a truncated scan on the stored statement", async () => {
    // 1300 orders in the month with a page cap of 500 → 3 pages, still under
    // the 4000 cap, so nothing is truncated. Push past the cap instead.
    for (let i = 0; i < 4010; i++) {
      seedOnline(`bulk_${i}`, BRANCH, NOV.startMs + 1000 + i, 10000);
    }
    const statement = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_1ST,
    });
    expect(statement.ordersTruncated).toBe(true);
    expect(statement.notes.join(" ")).toMatch(/truncat/i);
  }, 60_000);
});

describe("listSettlements", () => {
  it("owner sees every branch, branch owner sees only their own", async () => {
    await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    await generateSettlementStatement({
      branchId: OTHER, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });

    const ownerView = await listSettlements({ caller: OWNER, monthKey: "2026-11" });
    expect(ownerView.map((s) => s.branchId).sort()).toEqual([BRANCH, OTHER].sort());

    const branchView = await listSettlements({ caller: BRANCH_OWNER, monthKey: "2026-11" });
    expect(branchView.map((s) => s.branchId)).toEqual([BRANCH]);

    const foreignView = await listSettlements({ caller: OTHER_BRANCH_OWNER, monthKey: "2026-11" });
    expect(foreignView.map((s) => s.branchId)).toEqual([OTHER]);
  });

  it("returns the latest version per branch unless all versions are asked for", async () => {
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 100000);
    await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });

    const latest = await listSettlements({ caller: OWNER, monthKey: "2026-11" });
    expect(latest).toHaveLength(1);
    expect(latest[0].version).toBe(2);

    const all = await listSettlements({ caller: OWNER, monthKey: "2026-11", allVersions: true });
    expect(all.map((s) => s.version).sort()).toEqual([1, 2]);
  });

  it("gives a support/staff caller nothing", async () => {
    await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    await expect(listSettlements({ caller: STAFF, monthKey: "2026-11" })).rejects.toMatchObject({
      code: "SETTLEMENT_FORBIDDEN",
    });
  });

  it("reads a statement stored before the cash courier, gateway and cash-commission columns as 0", async () => {
    await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    const [generated] = await listSettlements({ caller: OWNER, monthKey: "2026-11" });
    expect(generated.cashCourierFeePaise).toBe(0);

    // A row written before the columns existed: the stored document has no
    // fields, and `asStatement` is a cast, so the reader must supply 0, never
    // undefined and never NaN. The stored net payable is NOT recomputed — an
    // immutable statement keeps the net it was issued with.
    const stored = savedDocs[`${SETTLEMENT_STATEMENTS}/${generated.id}`];
    const issuedNetPayablePaise = stored.netPayablePaise;
    for (const field of [
      "cashCourierFeePaise",
      "gatewayFeePaise",
      "cashCommissionBasePaise",
      "cashCommissionPaise",
      "cashCommissionGstPaise",
      "cashCommissionTotalPaise",
    ]) {
      delete stored[field];
    }
    const [legacy] = await listSettlements({ caller: OWNER, monthKey: "2026-11" });
    expect(legacy.cashCourierFeePaise).toBe(0);
    expect(legacy.gatewayFeePaise).toBe(0);
    expect(legacy.cashCommissionBasePaise).toBe(0);
    expect(legacy.cashCommissionPaise).toBe(0);
    expect(legacy.cashCommissionGstPaise).toBe(0);
    expect(legacy.cashCommissionTotalPaise).toBe(0);
    for (const value of [
      legacy.cashCourierFeePaise,
      legacy.gatewayFeePaise,
      legacy.cashCommissionTotalPaise,
      legacy.netPayablePaise,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(legacy.netPayablePaise).toBe(issuedNetPayablePaise);
    // The CSV path reads through the same cast: the new columns must render
    // 0.00 rather than NaN or an empty cell.
    const exported = await exportSettlementsCsv({ caller: OWNER, monthKey: "2026-11" });
    expect(exported.csv).toContain('"Gateway Fee 2.36% (INR)"');
    expect(exported.csv).not.toContain("NaN");
    expect(exported.csv).not.toContain("undefined");
  });
});

describe("markSettlementPaid", () => {
  async function makeStatement() {
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 500000);
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    expect(statement).not.toBeNull();
    return statement!;
  }

  /** A statement exists and was paid on 3 Dec, viewed on 10 Dec. */
  const DEC_10TH = Date.UTC(2026, 11, 10);

  it("records a reference and date, keeps every amount untouched", async () => {
    const statement = await makeStatement();
    const paid = await markSettlementPaid({
      statementId: statement.id,
      reference: "NEFT-UTRN-8891",
      paidOn: "2026-12-03",
      note: "December payout",
      caller: OWNER,
      now: DEC_10TH,
    });

    expect(paid.statement.paidStatus).toBe("paid");
    expect(paid.statement.paymentReference).toBe("NEFT-UTRN-8891");
    // 2026-12-03 00:00 IST is 2026-12-02T18:30Z.
    expect(paid.statement.paidAtMs).toBe(Date.UTC(2026, 11, 2, 18, 30));
    expect(paid.statement.netPayablePaise).toBe(statement.netPayablePaise);
    expect(paid.statement.platformFeePaise).toBe(statement.platformFeePaise);
    expect(paid.statement.payments).toHaveLength(1);
    expect(paid.statement.payments[0]).toMatchObject({
      reference: "NEFT-UTRN-8891",
      recordedBy: "u_owner",
      recordedByEmail: "owner@x.com",
    });
  });

  it("treats an identical reference+date as a replay, not a second payment", async () => {
    const statement = await makeStatement();
    const first = await markSettlementPaid({
      statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH,
    });
    const again = await markSettlementPaid({
      statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: BRAND_MGR, now: DEC_10TH,
    });
    expect(again.reused).toBe(true);
    expect(again.statement.payments).toHaveLength(1);
    expect(again.statement.payments[0].reference).toBe("R1");
    // One settlement_marked_paid audit row, for the payment that happened once.
    const markAudits = Object.entries(savedDocs).filter(
      ([path, data]) =>
        path.startsWith("admin_audit_logs/") &&
        (data as any)?.action === "settlement_marked_paid"
    );
    expect(markAudits).toHaveLength(1);
    // Canonical 730-day retention stamp on every audit writer's payload.
    const auditRow: any = (markAudits[0] as any)[1];
    expect(auditRow.expiresAt).toBeInstanceOf(Date);
    const retentionMs = 730 * 24 * 60 * 60 * 1000;
    expect(auditRow.expiresAt.getTime()).toBeGreaterThan(Date.now() + retentionMs - 60_000);
    expect(auditRow.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + retentionMs);
  });

  it("N1: refuses a second payment on an already-paid statement", async () => {
    // Staging 2026-11-21, Test 10 note N1: pressing "mark as paid" twice
    // appended a second payments[] row with a different UTR, so one statement
    // ended up claiming two bank payments. A second payment is a different
    // accounting event and is accepted only while a NEW residual exists (next
    // test); a fully paid statement refuses it with no override.
    const statement = await makeStatement();
    const first = await markSettlementPaid({
      statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH,
    });
    expect(first.statement.payments).toHaveLength(1);
    await expect(
      markSettlementPaid({
        statementId: statement.id, reference: "R2", paidOn: "2026-12-05", caller: BRAND_MGR, now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_ALREADY_PAID", statusCode: 409 });
    // Cycle 11 (A4 §5): the specific refusal fires when the version is fully
    // paid. A statement can never be over-settled, so there is no flag that
    // turns this into a top-up. It is still a 409 that writes nothing.
    // The refusal must not write: no second row, no second mark-paid audit row.
    expect(savedDocs[`branch_settlements/${statement.id}`].payments).toHaveLength(1);
    const markAudits = Object.entries(savedDocs).filter(
      ([path, data]) =>
        path.startsWith("admin_audit_logs/") &&
        (data as any)?.action === "settlement_marked_paid"
    );
    expect(markAudits).toHaveLength(1);
  });

  it("R5: a legacy additionalPayment flag cannot authorize a second payment", async () => {
    const statement = await makeStatement();
    await markSettlementPaid({
      statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH,
    });
    const ledgerBefore = { ...savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-11`] };
    const claimsBefore = Object.keys(savedDocs).filter((p) => p.startsWith(`${SETTLEMENT_PAYMENT_REFERENCES}/`));

    await expect(
      markSettlementPaid({
        statementId: statement.id,
        reference: "R2",
        paidOn: "2026-12-05",
        caller: BRAND_MGR,
        now: DEC_10TH,
        // A pre-fix client / stale bundle still sends the removed flag.
        additionalPayment: true,
      } as any)
    ).rejects.toMatchObject({ code: "SETTLEMENT_ALREADY_PAID", statusCode: 409 });

    // No second payment row, no ledger movement and no reference claim.
    expect(savedDocs[`branch_settlements/${statement.id}`].payments).toHaveLength(1);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-11`]).toEqual(ledgerBefore);
    expect(Object.keys(savedDocs).filter((p) => p.startsWith(`${SETTLEMENT_PAYMENT_REFERENCES}/`))).toEqual(claimsBefore);
  });

  it("R5: a legacy additionalPayment flag cannot top up a regenerated fully-covered version", async () => {
    const statement = await makeStatement();
    await markSettlementPaid({
      statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH,
    });
    const revised = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_10TH,
    });
    expect(revised!.outstandingPaise).toBe(0);
    const ledgerBefore = { ...savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-11`] };

    await expect(
      markSettlementPaid({
        statementId: revised!.id,
        reference: "R2",
        paidOn: "2026-12-05",
        caller: OWNER,
        now: DEC_10TH,
        additionalPayment: true,
      } as any)
    ).rejects.toMatchObject({ code: "SETTLEMENT_ZERO_DELTA", statusCode: 409 });

    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-11`]).toEqual(ledgerBefore);
    expect(savedDocs[`branch_settlements/${revised!.id}`].payments).toHaveLength(1);
  });

  it("R5: split payouts keep recording until the residual is zero and keep the first reference", async () => {
    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);
    const rest = statement.netPayablePaise - half;
    expect(half).toBeGreaterThan(0);
    expect(rest).toBeGreaterThan(0);

    const first = await markSettlementPaid({
      statementId: statement.id, reference: "SPLIT-A", paidOn: "2026-12-03",
      settledNetPaise: half, caller: OWNER, now: DEC_10TH,
    });
    expect(first.statement.paidStatus).toBe("unpaid");
    expect(first.statement.paymentReference).toBe("SPLIT-A");
    expect(first.statement.outstandingPaise).toBe(rest);

    const second = await markSettlementPaid({
      statementId: statement.id, reference: "SPLIT-B", paidOn: "2026-12-04",
      settledNetPaise: rest, caller: BRAND_MGR, now: DEC_10TH,
    });
    expect(second.statement.paidStatus).toBe("paid");
    expect(second.statement.outstandingPaise).toBe(0);
    expect(second.statement.paymentReference).toBe("SPLIT-A");
    expect(second.statement.payments.map((p) => p.reference)).toEqual(["SPLIT-A", "SPLIT-B"]);

    // Only now that the residual is zero is a third payment refused.
    await expect(
      markSettlementPaid({
        statementId: statement.id, reference: "SPLIT-C", paidOn: "2026-12-05", caller: OWNER, now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_ALREADY_PAID" });
  });

  it("R5: the same normalized reference and date can never be recorded twice", async () => {
    const statement = await makeStatement();
    const half = Math.floor(statement.netPayablePaise / 2);
    await markSettlementPaid({
      statementId: statement.id, reference: "UTR-DUP", paidOn: "2026-12-03",
      settledNetPaise: half, caller: OWNER, now: DEC_10TH,
    });

    // Retyped case/padding on the same date is the SAME payment: a replay.
    const replay = await markSettlementPaid({
      statementId: statement.id, reference: "  utr-dup ", paidOn: "2026-12-03",
      settledNetPaise: half, caller: BRAND_MGR, now: DEC_10TH,
    });
    expect(replay.reused).toBe(true);
    expect(replay.statement.payments).toHaveLength(1);

    // A different amount for the same reference+date is a conflict, not a row.
    await expect(
      markSettlementPaid({
        statementId: statement.id, reference: "UTR-DUP", paidOn: "2026-12-03",
        settledNetPaise: half - 1, caller: OWNER, now: DEC_10TH,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT" });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-11`].payments).toHaveLength(1);
  });

  it("N1: a distinct payment is recorded only against a NEW delta", async () => {
    const statement = await makeStatement();
    await markSettlementPaid({ statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH });
    seedOnline("o2", BRANCH, NOV.startMs + 9000, 100000);
    const revised = await generateSettlementStatement({ branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_10TH });
    const second = await markSettlementPaid({ statementId: revised!.id, reference: "R2", paidOn: "2026-12-05", caller: BRAND_MGR, now: DEC_10TH });
    expect(second.reused).toBe(false);
    expect(second.statement.payments.map((p) => p.reference)).toEqual(["R1", "R2"]);
    expect(savedDocs[`branch_settlements/${revised!.id}`].outstandingPaise).toBe(0);
  });

  it("N1: replaying the same payment on the current delta is a no-op", async () => {
    const statement = await makeStatement();
    await markSettlementPaid({ statementId: statement.id, reference: "R1", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH });
    seedOnline("o3", BRANCH, NOV.startMs + 10000, 100000);
    const revised = await generateSettlementStatement({ branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_10TH });
    await markSettlementPaid({ statementId: revised!.id, reference: "R2", paidOn: "2026-12-05", caller: BRAND_MGR, now: DEC_10TH });
    const replay = await markSettlementPaid({ statementId: revised!.id, reference: "R2", paidOn: "2026-12-05", caller: BRAND_MGR, now: DEC_10TH });
    expect(replay.reused).toBe(true);
    expect(replay.statement.payments.map((p) => p.reference)).toEqual(["R1", "R2"]);
  });

  it("refuses a branch owner, a staff caller and an empty reference", async () => {
    const statement = await makeStatement();
    await expect(
      markSettlementPaid({ statementId: statement.id, reference: "R", paidOn: "2026-12-03", caller: BRANCH_OWNER, now: DEC_10TH })
    ).rejects.toMatchObject({ code: "SETTLEMENT_FORBIDDEN" });
    await expect(
      markSettlementPaid({ statementId: statement.id, reference: "R", paidOn: "2026-12-03", caller: STAFF, now: DEC_10TH })
    ).rejects.toMatchObject({ code: "SETTLEMENT_FORBIDDEN" });
    await expect(
      markSettlementPaid({ statementId: statement.id, reference: "   ", paidOn: "2026-12-03", caller: OWNER, now: DEC_10TH })
    ).rejects.toMatchObject({ code: "SETTLEMENT_INVALID_REFERENCE" });
  });

  it("refuses a paid date in the future and a malformed date", async () => {
    const statement = await makeStatement();
    await expect(
      markSettlementPaid({ statementId: statement.id, reference: "R", paidOn: "2027-06-01", caller: OWNER, now: DEC_10TH })
    ).rejects.toMatchObject({ code: "SETTLEMENT_INVALID_PAID_ON" });
    await expect(
      markSettlementPaid({ statementId: statement.id, reference: "R", paidOn: "03/12/2026", caller: OWNER, now: DEC_10TH })
    ).rejects.toMatchObject({ code: "SETTLEMENT_INVALID_PAID_ON" });
    // 31 February is not a real date, so a naive parser would roll it to March.
    await expect(
      markSettlementPaid({ statementId: statement.id, reference: "R", paidOn: "2026-02-31", caller: OWNER, now: DEC_10TH })
    ).rejects.toMatchObject({ code: "SETTLEMENT_INVALID_PAID_ON" });
  });

  it("404s an unknown statement", async () => {
    await expect(
      markSettlementPaid({
        statementId: "br_nope_2026-11_v001",
        reference: "R",
        paidOn: "2026-05-03",
        caller: OWNER,
        now: Date.UTC(2026, 5, 1),
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_NOT_FOUND" });
  });
});

describe("exportSettlementsCsv", () => {
  it("exports the latest statements of the month, scoped to the caller", async () => {
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 500000);
    const generated = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    expect(generated).not.toBeNull();
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${generated!.id}`]).toBeTruthy();

    const ownerCsv = await exportSettlementsCsv({ caller: OWNER, monthKey: "2026-11" });
    expect(ownerCsv.filename).toContain("2026-11");
    expect(ownerCsv.csv.split("\r\n")).toHaveLength(2);
    expect(ownerCsv.csv).toContain("Online Commission + GST (INR)");
    expect(ownerCsv.csv).toContain("Gateway Fee 2.36% (INR)");
    // Legacy fixture without a pricing split: 0 online commission, 5,000 net
    // collected, 118.00 gateway fee.
    expect(ownerCsv.csv).toContain("5000.00");
    expect(ownerCsv.csv).toContain("118.00");

    const branchCsv = await exportSettlementsCsv({ caller: BRANCH_OWNER, monthKey: "2026-11" });
    expect(branchCsv.csv).toBe(ownerCsv.csv);

    // A branch owner of a DIFFERENT branch gets an honest "nothing in your
    // scope" instead of an empty file that could read as zero sales.
    await expect(
      exportSettlementsCsv({ caller: OTHER_BRANCH_OWNER, monthKey: "2026-11" })
    ).rejects.toMatchObject({ code: "SETTLEMENT_NONE" });
  });

  it("refuses an unreadable month key", async () => {
    await expect(
      exportSettlementsCsv({ caller: OWNER, monthKey: "November" })
    ).rejects.toMatchObject({ code: "SETTLEMENT_BAD_MONTH" });
  });
});

describe("runMonthlySettlementScheduler", () => {
  it("generates the previous month for every branch, once", async () => {
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 500000);
    seedCash("c1", OTHER, NOV.startMs + 2000, 800);

    const first = await runMonthlySettlementScheduler({ now: DEC_1ST, caller: { uid: "scheduler" } });
    expect(first.generated).toHaveLength(2);
    expect(first.skipped).toHaveLength(0);

    const second = await runMonthlySettlementScheduler({ now: DEC_1ST + 60_000, caller: { uid: "scheduler" } });
    // The progress document says the month completed, so a retry is a no-op
    // rather than a second branch scan.
    expect(second.generated).toHaveLength(0);
    expect(second.skipped).toHaveLength(0);
    expect(queries.length).toBeGreaterThan(0);
  });

  it("never writes a statement for a branch switched off months ago", async () => {
    savedDocs[`branches/${OTHER}`] = { name: "Closed", active: false, status: "inactive" };
    seedOnline("o1", BRANCH, NOV.startMs + 1000, 500000);
    const run = await runMonthlySettlementScheduler({ now: DEC_1ST, caller: { uid: "scheduler" } });
    expect(run.generated.map((s) => s.branchId)).toEqual([BRANCH]);
    expect(run.skipped).toContain(OTHER);
  });

  it("resumes an abandoned older month before the current target", async () => {
    // A run for 2026-09 was killed and the calendar rolled over twice. The
    // scheduler can only name the previous month, so without an explicit
    // resume this doc would stay completed:false forever and its branches
    // would never get a statement.
    savedDocs["settlement_runs/2026-09"] = {
      monthKey: "2026-09",
      lastBranchId: null,
      completed: false,
    };
    seedOnline("o_sep", BRANCH, new Date("2026-09-10T05:00:00Z").getTime(), 100000);

    const run = await runMonthlySettlementScheduler({
      now: DEC_1ST,
      caller: { uid: "scheduler" },
    });

    expect(run.monthKey).toBe("2026-09");
    expect(savedDocs["settlement_runs/2026-09"].completed).toBe(true);
  });

  it("is a no-op on the first of a month before the previous month closed", async () => {
    const run = await runMonthlySettlementScheduler({
      now: NOV.startMs + 60_000,
      caller: { uid: "scheduler" },
    });
    // The month it would settle is 2026-10, which closed; but no branch has
    // orders there, so each branch still gets a (zero-sales) statement.
    expect(run.monthKey).toBe("2026-10");
    expect(run.generated.length + run.skipped.length).toBe(2);
  });
});

describe("SettlementError", () => {
  it("carries a stable code and HTTP status", () => {
    const err = new SettlementError("SETTLEMENT_FORBIDDEN", "no", 403);
    expect(err.code).toBe("SETTLEMENT_FORBIDDEN");
    expect(err.statusCode).toBe(403);
  });
});


describe("cycle 9c cash in statements", () => {
  it("counts a collected cash order as cash information and charges only its commission", async () => {
    seedCash("c9_collected_cash", BRANCH, NOV.startMs + 5000, 1200, "DELIVERED");
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    expect(statement!.cashCollectedPaise).toBe(120000);
    // No online money and no online orders, so the online commission is zero.
    expect(statement!.onlineNetPaise).toBe(0);
    expect(statement!.platformFeePaise).toBe(0);
    // The cash FOOD money stays with the branch, but the 2026-12-06 decision
    // puts the same 5% + GST on completed cash sales: 1,200.00 gross is
    // 1,142.86 pre-GST, so 57.14 commission + 10.29 GST = 67.43, and the branch
    // owes that balance.
    expect(statement!.cashCommissionBasePaise).toBe(114286);
    expect(statement!.cashCommissionTotalPaise).toBe(6743);
    expect(statement!.netPayablePaise).toBe(-6743);
    expect(statement!.branchOwes).toBe(true);
  });
});

describe("mid-flight counter hand-over (pending corrections)", () => {
  const HANDOVER_AT = NOV.startMs + 60_000;

  function seedPending(orderId: string, tender: string, completedAtMs: number) {
    savedDocs[`settlement_versions/${BRANCH}_2026-11`] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      latestVersion: 0,
      pendingCorrections: {
        [orderId]: { orderId, tender, completedAtMs, monthKey: "2026-11" },
      },
    };
  }

  it("classifies pending entries by the exact completion stamp in the scan", () => {
    const pending = {
      a: { orderId: "a", tender: "cash", completedAtMs: 111 },
      b: { orderId: "b", tender: "counter_upi", completedAtMs: 222 },
      c: { orderId: "c", tender: "cash", completedAtMs: 333 },
    };
    const scanned = [
      { id: "a", cashCompletedAtMs: 111 },
      { id: "b", counterUpiCompletedAtMs: 999 },
    ];
    expect(classifySettlementPendingCorrections(pending, scanned)).toEqual({
      includedOrderIds: ["a"],
      blockingOrderIds: ["b", "c"],
    });
    expect(classifySettlementPendingCorrections(null, scanned)).toEqual({
      includedOrderIds: [],
      blockingOrderIds: [],
    });
  });

  it("clears a pending correction the scan already counted and publishes it", async () => {
    seedCash("mid_cash", BRANCH, NOV.startMs + 2000, 1200);
    savedDocs[`orders/mid_cash`].cashCompletedAtMs = HANDOVER_AT;
    seedPending("mid_cash", "cash", HANDOVER_AT);
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    expect(statement!.cashOrders).toBe(1);
    expect(savedDocs[`settlement_versions/${BRANCH}_2026-11`].pendingCorrections).toEqual({});
    expect(savedDocs[`settlement_versions/${BRANCH}_2026-11`].latestVersion).toBe(1);
  });

  it("refuses to publish (no statement) while a pending hand-over is missing from the scan", async () => {
    seedCash("mid_missing", BRANCH, NOV.startMs + 2000, 1200);
    seedPending("mid_missing", "cash", HANDOVER_AT);
    await expect(
      generateSettlementStatement({
        branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_SCAN_CHANGED", statusCode: 409 });
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("branch_settlements/"))).toEqual([]);
  });

  it("clears an entry by its orderId even when the map KEY differs (W3-R5-F3)", async () => {
    seedCash("mid_keyed", BRANCH, NOV.startMs + 2000, 1200);
    savedDocs["orders/mid_keyed"].cashCompletedAtMs = HANDOVER_AT;
    // Legacy shape: the map key is NOT the orderId. The old clearer matched on
    // the key only, so this entry survived every publication for ever.
    savedDocs[`settlement_versions/${BRANCH}_2026-11`] = {
      branchId: BRANCH,
      monthKey: "2026-11",
      latestVersion: 0,
      pendingCorrections: {
        legacy_key_xyz: {
          orderId: "mid_keyed", tender: "cash", completedAtMs: HANDOVER_AT, monthKey: "2026-11",
        },
      },
    };
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    expect(statement!.cashOrders).toBe(1);
    expect(savedDocs[`settlement_versions/${BRANCH}_2026-11`].pendingCorrections).toEqual({});
  });

  it("drops an entry whose order was deleted instead of blocking the month for ever (W3-R5-F3)", async () => {
    seedOnline("alive_sale", BRANCH, NOV.startMs + 1000, 50000);
    // The order is gone: no rescan can ever carry its completion stamp, so the
    // entry could never be discharged and every generation aborted 409.
    seedPending("deleted_order", "cash", HANDOVER_AT);
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
    });
    expect(statement).not.toBeNull();
    expect(statement!.onlineOrders).toBe(1);
    expect(savedDocs[`settlement_versions/${BRANCH}_2026-11`].pendingCorrections).toEqual({});
    // The drop is surfaced, never silent.
    expect((statement!.notes || []).join(" ")).toMatch(/pending counter hand-over/i);
  });

  it("aborts the pre-hand-over scan, rescans, and publishes WITH the mid-flight hand-over", async () => {
    seedCash("mid_race", BRANCH, NOV.startMs + 2000, 1200, "READY_FOR_PICKUP");
    const originalCollection = mockDb.collection;
    let landed = false;
    mockDb.collection = (col: string) => {
      if (col !== "settlement_versions") return originalCollection(col);
      const real = originalCollection(col);
      return {
        ...real,
        doc: (id?: string) => {
          const ref = real.doc(id);
          return {
            ...ref,
            // The pending-corrections PEEK runs after the order scan and before
            // the publish transaction. Landing the hand-over on that first read
            // reproduces scan-before / publish-after; every later read (the
            // transaction's authoritative versions read) stays real.
            get: async () => {
              if (!landed) {
                landed = true;
                savedDocs[`orders/mid_race`] = {
                  ...savedDocs[`orders/mid_race`],
                  status: { code: "COMPLETED" },
                  cashCompletedAtMs: HANDOVER_AT,
                  cashCollectedPaise: 120000,
                };
                seedPending("mid_race", "cash", HANDOVER_AT);
              }
              return ref.get();
            },
          };
        },
      };
    };
    try {
      const statement = await generateSettlementStatement({
        branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_1ST,
      });
      expect(landed).toBe(true);
      expect(statement!.cashOrders).toBe(1);
      expect(statement!.cashCollectedPaise).toBe(120000);
      expect(savedDocs[`settlement_versions/${BRANCH}_2026-11`].pendingCorrections).toEqual({});
    } finally {
      mockDb.collection = originalCollection;
    }
  });
});
