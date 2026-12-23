import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * GPT-6.2 Sol final review 2026-11-22 — M1 / M6 / M7 service regressions.
 * Hermetic in-memory Firestore: queries (both bounds), transactions, increments.
 */
const { savedDocs, mockDb, queries } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const queries: any[] = [];
  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
      } else base[key] = value;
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
    if (typeof value?.toMillis === "function") return Number(value.toMillis());
    return Number(new Date(value));
  };
  const matches = (path: string, filters: any[]) => {
    const data = savedDocs[path] || {};
    return filters.every(({ field, op, value }) => {
      const actual = field.split(".").reduce((n: any, k: string) => n?.[k], data);
      if (op === "==") return actual === value;
      if (op === ">=") return toMillis(actual) >= toMillis(value);
      if (op === "<") return toMillis(actual) < toMillis(value);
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
        makeQuery(col, filters, max, typeof docOrId === "string" ? docOrId : String(docOrId?.id ?? "")),
      get: async () => {
        queries.push({ col, filters, max });
        let paths = Object.keys(savedDocs)
          .filter((p) => p.startsWith(`${col}/`))
          .filter((p) => matches(p, filters))
          .sort();
        if (after) paths = paths.filter((p) => p.slice(col.length + 1) > after);
        const docs = paths.slice(0, max === Infinity ? undefined : max).map((p) => {
          const id = p.slice(col.length + 1);
          return { id, data: () => savedDocs[p], exists: true };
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
      }),
  };
  return { savedDocs, mockDb, queries };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => ({ __inc: n }),
    delete: () => "MOCK_DEL",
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
  DEFAULT_SETTLEMENT_SCAN_LIMITS,
  SETTLEMENT_PAYMENTS,
  generateSettlementStatement,
  markSettlementPaid,
  resolveSettlementScanLimits,
  runMonthlySettlementScheduler,
  SettlementError,
  type SettlementScanLimits,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";

const BRANCH = "br_surat";
const NOV = settlementMonthBounds("2026-11");
const DEC = settlementMonthBounds("2026-12");
const NOV_END = NOV.endMs + 3600_000;
const DEC_END = DEC.endMs + 3600_000;
const OWNER = { uid: "u_owner", role: "brand_owner", email: "o@x.com" };

function seedBranch() {
  savedDocs[`branches/${BRANCH}`] = {
    name: "Surat",
    active: true,
    settlementFee: 2000,
    createdAt: { toMillis: () => NOV.startMs - 100 * 86400_000 },
  };
}

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  queries.length = 0;
  seedBranch();
});

function seedOnline(id: string, atMs: number, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    createdAt: { toMillis: () => atMs },
    settlementEffectiveAtMs: atMs,
    paymentChannel: "razorpay",
    payment: { capturedAmountPaise: 50000 },
    status: { code: "DELIVERED" },
    ...extra,
  };
}

describe('cutover accounting', () => {
  const generate = () => generateSettlementStatement({ branchId: BRANCH, monthKey: '2026-11', caller: OWNER, source: 'on_demand', now: DEC_END });
  const pay = (statementId: string, reference: string) => markSettlementPaid({ statementId, reference, paidOn: '2026-12-03', caller: OWNER, now: DEC_END });

  it('rejects a distinct payment on an unchanged regenerated month', async () => {
    seedOnline('original', NOV.startMs, {payment:{capturedAmountPaise:210000}});
    await pay((await generate())!.id, 'original');
    const revised = (await generate())!;
    await expect(pay(revised.id, 'another')).rejects.toMatchObject({code:'SETTLEMENT_ZERO_DELTA'});
  });

  it('a payment interleaved with regeneration records only the signed delta', async () => {
    seedOnline('interleave', NOV.startMs + 8000, {payment:{capturedAmountPaise:210000}});
    const v1 = (await generate())!;
    await pay(v1.id, 'first');
    const v2 = (await generate())!;
    // The ledger is authoritative inside the transaction: no residual delta.
    expect(v2.outstandingPaise).toBe(0);
    await expect(pay(v2.id, 'again')).rejects.toMatchObject({code:'SETTLEMENT_ZERO_DELTA'});
    savedDocs['orders/interleave'].settlementProcessedRefunds = {rf:5000};
    savedDocs['orders/interleave'].refundedTotalPaise = 5000;
    const v3 = (await generate())!;
    // 205,000 net - 4,838 gateway (2.36% of the net) = 200,162, against 205,044
    // settled: the 5,000 refund less the 118 fee it reversed.
    expect(v3.outstandingPaise).toBe(-4882);
    await pay(v3.id, 'collection');
    // The refund reverses the branch's gateway fee on the refunded amount, so
    // it is 205,000 x 2.36% = 4,838, not 210,000 x 2.36%.
    expect(savedDocs[`settlement_payments/${BRANCH}_2026-11`].settledNetPaise).toBe(200162);
  });

  it('records the signed late refund delta, not the full revised net', async () => {
    seedOnline('original', NOV.startMs, {payment:{capturedAmountPaise:210000}});
    await pay((await generate())!.id, 'original');
    Object.assign(savedDocs['orders/original'], { refundedTotalPaise:500, refundLedger:{rf:500}, settlementProcessedRefunds:{rf:500} });
    const revised = (await generate())!;
    const result = await pay(revised.id, 'collection');
    // The 500 refund also reverses 12 paise of gateway fee (2.36% of 500), so
    // the branch is collected back 488 rather than the full 500.
    expect(result.statement.payments.at(-1)?.settledNetPaise).toBe(-488);
    expect(savedDocs[`branch_settlements/${revised.id}`].outstandingPaise).toBe(0);
    expect(savedDocs[`settlement_payments/${BRANCH}_2026-11`].settledNetPaise).toBe(204556);
  });

  it('voids a pre-ledger statement without issuing a payment', async () => {
    const s=(await generate())!;
    delete savedDocs[`settlement_payments/${BRANCH}_2026-11`];
    delete savedDocs[`branch_settlements/${s.id}`].ledgerSchema;
    await expect(pay(s.id,'old')).rejects.toMatchObject({code:'SETTLEMENT_VOID'});
  });

  it.each([4000,4001])('probes the month boundary with %i orders and later backlog', async n => {
    for(let i=0;i<n;i++) seedOnline(`current-${i}`,NOV.startMs);
    for(let i=0;i<30;i++) seedOnline(`later-${i}`,DEC.startMs);
    const s=(await generate())!;
    expect(s.ordersTruncated).toBe(n>4000);
    expect(s.onlineOrders).toBe(4000);
    const canonical=queries.find(q=>q.filters.some((f:any)=>f.field==='settlementEffectiveAtMs' && f.op==='>='));
    expect(canonical.filters).toEqual(expect.arrayContaining([{field:'settlementEffectiveAtMs',op:'>=',value:NOV.startMs},{field:'settlementEffectiveAtMs',op:'<',value:NOV.endMs}]));
  });

  it.each(['pending','failed','processed'])('deducts only settled gateway refund money: %s',async state=>{
    seedOnline('sale',NOV.startMs,{refundedTotalPaise:400,refundLedger:{rf:400}, refundStatus:state,
      settlementProcessedRefunds:state==='processed'?{rf:400}:{}});
    expect((await generate())!.onlineRefundedPaise).toBe(state==='processed'?400:0);
  });
});

describe("M7 — query both bounds and one shared effective timestamp", () => {
  it("buckets by capture time and never counts a later-month order toward this month", async () => {
    // Placed in November, captured in December.
    seedOnline("ord_cross", NOV.startMs + 1000, {
      settlementEffectiveAtMs: DEC.startMs + 1000,
    });
    seedOnline("ord_nov", NOV.startMs + 2000);

    const nov = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: NOV_END,
    });
    const dec = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-12",
      caller: OWNER,
      source: "on_demand",
      now: DEC_END,
    });
    expect(nov!.onlineOrders).toBe(1);
    expect(dec!.onlineOrders).toBe(1);
    // Both month bounds are part of every time query.
    const timeQueries = queries.filter((q) => q.col === "orders" && q.filters.some((f: any) => f.op === "<"));
    expect(timeQueries.length).toBeGreaterThan(0);
    expect(timeQueries[0].filters).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "branchId", op: "==" })])
    );
  });
});

describe("M6 — payment ledger per branch/month, only the delta payable", () => {
  it("regenerating an unchanged paid month exposes zero outstanding", async () => {
    seedOnline("ord_paid", NOV.startMs + 5000);
    const v1 = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: NOV_END,
    });
    await markSettlementPaid({
      statementId: v1!.id,
      reference: "UTR-PAID",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_END,
    });
    const v2 = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_END,
    });
    expect(v2!.version).toBe(2);
    expect(v2!.priorSettledNetPaise).toBe(v1!.netPayablePaise);
    expect(v2!.outstandingPaise).toBe(0);
    expect(v2!.paidStatus).toBe("paid");
    expect(v2!.payments).toHaveLength(1);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-11`].settledNetPaise).toBe(
      v1!.netPayablePaise
    );
  });

  it("a late refund leaves only the negative delta outstanding", async () => {
    seedOnline("ord_refund", NOV.startMs + 6000);
    const v1 = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: NOV_END,
    });
    await markSettlementPaid({
      statementId: v1!.id,
      reference: "UTR-R",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_END,
    });
    savedDocs["orders/ord_refund"].refundedTotalPaise = 5000;
    savedDocs["orders/ord_refund"].settlementProcessedRefunds = { rf_late: 5000 };
    const v2 = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_END,
    });
    expect(v2!.outstandingPaise).toBe(-4_882);
  });
});

describe("M6 — incomplete statements cannot be marked paid", () => {
  it("blocks a truncated version even if a brand owner asks", async () => {
    seedOnline("ord_trunc", NOV.startMs + 7000);
    const s = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: NOV_END,
    });
    savedDocs[`branch_settlements/${s!.id}`].ordersTruncated = true;
    await expect(
      markSettlementPaid({
        statementId: s!.id,
        reference: "UTR-T",
        paidOn: "2026-12-03",
        caller: OWNER,
        now: DEC_END,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_INCOMPLETE" });
  });
});


describe('r4 unresolved captures and terminal refunds', () => {
  const generate = () => generateSettlementStatement({ branchId: BRANCH, monthKey: '2026-11', caller: OWNER, source: 'on_demand', now: DEC_END });
  const pay = (id: string) => markSettlementPaid({ statementId: id, reference: 'R4', paidOn: '2026-12-03', caller: OWNER, now: DEC_END });

  it('an unresolved capture blocks the statement until provider confirmation', async () => {
    seedOnline('unresolved', NOV.startMs, {
      payment: { capturedAmountPaise: 210000 },
      settlementEffectiveAtMs: undefined,
      settlementCaptureState: 'pending',
      settlementCaptureUnresolved: true,
    });
    const blocked = (await generate())!;
    expect(blocked.unresolvedCaptures).toBe(1);
    expect(blocked.complete).toBe(false);
    await expect(pay(blocked.id)).rejects.toMatchObject({ code: 'SETTLEMENT_INCOMPLETE' });
    savedDocs['orders/unresolved'].settlementEffectiveAtMs = NOV.startMs + 10;
    savedDocs['orders/unresolved'].settlementCaptureState = 'confirmed';
    savedDocs['orders/unresolved'].settlementCaptureUnresolved = false;
    const resolved = (await generate())!;
    expect(resolved.unresolvedCaptures).toBe(0);
    expect(resolved.complete).toBe(true);
    await expect(pay(resolved.id)).resolves.toMatchObject({ reused: false });
  });

  it('deducts only terminal processed refunds, replay is idempotent, failed clears', async () => {
    seedOnline('refundcase', NOV.startMs, {
      payment: { capturedAmountPaise: 210000 },
      settlementProcessedRefunds: {},
    });
    savedDocs['orders/refundcase'].refundedTotalPaise = 500;
    expect((await generate())!.onlineRefundedPaise).toBe(0);
    savedDocs['orders/refundcase'].settlementProcessedRefunds = { rf_1: 500 };
    expect((await generate())!.onlineRefundedPaise).toBe(500);
    expect((await generate())!.onlineRefundedPaise).toBe(500);
    savedDocs['orders/refundcase'].settlementProcessedRefunds = {};
    expect((await generate())!.onlineRefundedPaise).toBe(0);
  });
});


describe("cycle 9c unresolved capture month scope", () => {
  const generateAt = (monthKey: string, now: number) =>
    generateSettlementStatement({ branchId: BRANCH, monthKey, caller: OWNER, source: "on_demand", now });
  const endOf = (y: number, m: number) => Date.UTC(y, m + 1, 1) - 19800000;

  it("a November-created unresolved row blocks November and later, not September or October", async () => {
    savedDocs["orders/unres_nov"] = {
      id: "unres_nov", branchId: BRANCH, paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 10000 }, settlementCaptureUnresolved: true,
      createdAt: new Date(Date.UTC(2026, 10, 10)).toISOString(),
    };
    expect((await generateAt("2026-09", endOf(2026, 8) + 86400000))!.complete).toBe(true);
    expect((await generateAt("2026-10", endOf(2026, 9) + 86400000))!.complete).toBe(true);
    expect((await generateAt("2026-11", endOf(2026, 10) + 86400000))!.complete).toBe(false);
    expect((await generateAt("2026-12", endOf(2026, 11) + 86400000))!.complete).toBe(false);
  });

  it("an order created at 23:59 IST on 31 October blocks October and November", async () => {
    savedDocs["orders/unres_oct"] = {
      id: "unres_oct", branchId: BRANCH, paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 10000 }, settlementCaptureUnresolved: true,
      createdAt: new Date(Date.UTC(2026, 9, 31, 18, 29, 0)).toISOString(),
    };
    expect((await generateAt("2026-09", endOf(2026, 8) + 86400000))!.complete).toBe(true);
    expect((await generateAt("2026-10", endOf(2026, 9) + 86400000))!.complete).toBe(false);
    expect((await generateAt("2026-11", endOf(2026, 10) + 86400000))!.complete).toBe(false);
  });
});


describe("cycle 9c-r2 unresolved scan pages instead of hiding rows behind a cap", () => {
  it("2,000 later-month rows can neither hide nor fake an in-month unresolved capture", async () => {
    for (let i = 0; i < 2000; i += 1) {
      savedDocs[`orders/unres_nov_${String(i).padStart(4, "0")}`] = {
        id: `unres_nov_${i}`, branchId: BRANCH, paymentChannel: "razorpay",
        payment: { capturedAmountPaise: 10000 }, settlementCaptureUnresolved: true,
        createdAt: new Date(Date.UTC(2026, 10, 10)).toISOString(),
      };
    }
    savedDocs["orders/unres_oct"] = {
      id: "unres_oct", branchId: BRANCH, paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 10000 }, settlementCaptureUnresolved: true,
      createdAt: new Date(Date.UTC(2026, 9, 10)).toISOString(),
    };
    const oct = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-10", caller: OWNER, source: "on_demand",
      now: Date.UTC(2026, 10, 2),
    });
    // The old single 2,000-row read could only reach the 2,000 later-month rows,
    // so October was blocked by a TRUNCATION flag rather than by the row that
    // actually matters. The keyset scan reaches row 2,001: the count is exact.
    expect(oct!.unresolvedCaptures).toBe(1);
    expect(oct!.unresolvedTruncated).toBe(false);
    expect(oct!.ordersTruncated).toBe(false);
    expect(oct!.complete).toBe(false);
    expect(oct!.notes.join(" ")).toMatch(/capture/i);
  });
});

describe("scan bounds are config, and a completed scan is payable", () => {
  const generateNovember = (scanLimits?: Partial<SettlementScanLimits>) =>
    generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand",
      now: DEC_END,
      ...(scanLimits ? { scanLimits } : {}),
    });
  const pay = (statementId: string) =>
    markSettlementPaid({
      statementId, reference: "RECOVERY-UTR", paidOn: "2026-12-03",
      caller: OWNER, now: DEC_END,
    });

  function seedLaterMonthUnresolved(count: number) {
    for (let i = 0; i < count; i += 1) {
      const id = `unres_dec_${String(i).padStart(4, "0")}`;
      savedDocs[`orders/${id}`] = {
        id, branchId: BRANCH, paymentChannel: "razorpay",
        payment: { capturedAmountPaise: 10000 }, settlementCaptureUnresolved: true,
        createdAt: new Date(Date.UTC(2026, 11, 10)).toISOString(),
      };
    }
  }

  it("a 2,500-row unresolved backlog from LATER months no longer blocks November for ever", async () => {
    seedOnline("nov_sale", NOV.startMs + 5000, { payment: { capturedAmountPaise: 210000 } });
    seedLaterMonthUnresolved(2500);

    const statement = (await generateNovember())!;
    // Not one of those rows can belong to November (no numeric month key), so
    // November must be complete — the old 2,000 cap wrote "incomplete" here and
    // refused payment with no rescan that could ever clear it.
    expect(statement.unresolvedCaptures).toBe(0);
    expect(statement.unresolvedTruncated).toBe(false);
    expect(statement.ordersTruncated).toBe(false);
    expect(statement.complete).toBe(true);

    const paid = await pay(statement.id);
    expect(paid.reused).toBe(false);
    expect(paid.statement.paidStatus).toBe("paid");
  });

  it("an explicitly too-small bound keeps complete=false and still refuses payment", async () => {
    seedOnline("nov_sale", NOV.startMs + 5000, { payment: { capturedAmountPaise: 210000 } });
    seedLaterMonthUnresolved(2500);

    const capped = (await generateNovember({ pageSize: 500, maxUnresolvedPages: 1 }))!;
    expect(capped.unresolvedTruncated).toBe(true);
    expect(capped.complete).toBe(false);
    expect(capped.notes.join(" ")).toMatch(/cap/i);
    await expect(pay(capped.id)).rejects.toMatchObject({ code: "SETTLEMENT_INCOMPLETE" });
  });

  it("a month past the order cap is recoverable by raising the bound, not stuck", async () => {
    for (let i = 0; i < 4100; i += 1) {
      seedOnline(`cap_${String(i).padStart(4, "0")}`, NOV.startMs + 1000 + i, {
        payment: { capturedAmountPaise: 100 },
      });
    }

    // Default bound: 4,000 rows of payable totals is a real accounting ceiling,
    // so the statement must stay a floor (fail closed) rather than guess.
    const floor = (await generateNovember())!;
    expect(floor.ordersTruncated).toBe(true);
    expect(floor.complete).toBe(false);
    await expect(pay(floor.id)).rejects.toMatchObject({ code: "SETTLEMENT_INCOMPLETE" });

    // The documented recovery: regenerate the same month with a bound that
    // covers it. Only then are all 4,100 orders counted and payable.
    const full = (await generateNovember({ maxOrderPages: 16 }))!;
    expect(full.version).toBe(2);
    expect(full.ordersTruncated).toBe(false);
    expect(full.unresolvedTruncated).toBe(false);
    expect(full.onlineOrders).toBe(4100);
    expect(full.complete).toBe(true);
    await expect(pay(full.id)).resolves.toMatchObject({ reused: false });
  }, 60_000);

  it("resolves the bound from defaults, env and a caller override in that order", async () => {
    expect(resolveSettlementScanLimits()).toEqual(DEFAULT_SETTLEMENT_SCAN_LIMITS);

    vi.stubEnv("SETTLEMENT_SCAN_MAX_UNRESOLVED_PAGES", "64");
    vi.stubEnv("SETTLEMENT_SCAN_PAGE_SIZE", "not-a-number");
    try {
      const fromEnv = resolveSettlementScanLimits();
      expect(fromEnv.maxUnresolvedPages).toBe(64);
      // A junk value falls back to the documented default, never to 0 pages.
      expect(fromEnv.pageSize).toBe(DEFAULT_SETTLEMENT_SCAN_LIMITS.pageSize);

      expect(resolveSettlementScanLimits({ maxUnresolvedPages: 3 }).maxUnresolvedPages).toBe(3);
      // Invalid overrides are ignored rather than shrinking the scan to nothing.
      expect(resolveSettlementScanLimits({ maxUnresolvedPages: 0 }).maxUnresolvedPages).toBe(64);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("R5-F1 un-stamped legacy orders can never be silently omitted", () => {
  const generate = (extra: Record<string, any> = {}) =>
    generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_END,
      ...extra,
    });
  const pay = (statementId: string) =>
    markSettlementPaid({
      statementId,
      reference: "LEGACY-UTR",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_END,
    });

  /** A money-bearing online order with NO settlement month stamp. */
  function seedUnstamped(id: string, atMs: number, extra: Record<string, any> = {}) {
    savedDocs[`orders/${id}`] = {
      id,
      branchId: BRANCH,
      createdAt: { toMillis: () => atMs },
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 70000 },
      status: { code: "DELIVERED" },
      ...extra,
    };
  }

  it("blocks the month and names the backfill until the row is stamped", async () => {
    seedOnline("stamped_sale", NOV.startMs + 1000);
    seedUnstamped("legacy_unstamped", NOV.startMs + 2000);

    const blocked = (await generate())!;
    expect(blocked.legacyUnstampedOrders).toBe(1);
    // The canonical query still cannot see it, so its money is not counted...
    expect(blocked.onlineOrders).toBe(1);
    // ...but the statement can never claim to be complete without it.
    expect(blocked.complete).toBe(false);
    expect(blocked.paidStatus).toBe("unpaid");
    expect(blocked.notes.join(" ")).toMatch(/backfill/i);
    await expect(pay(blocked.id)).rejects.toMatchObject({ code: "SETTLEMENT_INCOMPLETE" });

    // The documented staging backfill stamps it; the next version is complete
    // and the order's money is counted.
    savedDocs["orders/legacy_unstamped"].settlementEffectiveAtMs = NOV.startMs + 2000;
    const fixed = (await generate())!;
    expect(fixed.legacyUnstampedOrders).toBeUndefined();
    expect(fixed.onlineOrders).toBe(2);
    expect(fixed.complete).toBe(true);
    await expect(pay(fixed.id)).resolves.toMatchObject({ reused: false });
  });

  it("counts only money-bearing rows: a cancelled un-stamped order does not block", async () => {
    seedOnline("stamped_ok", NOV.startMs + 1000);
    seedUnstamped("legacy_cancelled", NOV.startMs + 2000, { status: { code: "CANCELLED" } });

    const statement = (await generate())!;
    expect(statement.legacyUnstampedOrders).toBeUndefined();
    expect(statement.complete).toBe(true);
  });

  it("does not treat an abandoned, never-paid online draft as money (W3-R5-F1)", async () => {
    seedOnline("stamped_ok_draft", NOV.startMs + 1000);
    // Exact createOnlineDraft shape: priced split + pending payment + no stamp.
    savedDocs["orders/draft_abandoned"] = {
      id: "draft_abandoned",
      branchId: BRANCH,
      createdAt: { toMillis: () => NOV.startMs + 2000 },
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", label: "Pay Online", status: "pending" },
      status: { code: "PLACED" },
      pricing: { grandTotal: 500, split: { totalAmountPaise: 50000 } },
      onlineDraft: { version: 1, paymentStarted: false },
    };

    const statement = (await generate())!;
    // The draft has no stamp, so it is invisible to the month query — and it is
    // not money, so the completeness probe must not block the month for ever.
    expect(statement.legacyUnstampedOrders).toBeUndefined();
    expect(statement.complete).toBe(true);
    expect(statement.paidStatus).toBe("unpaid");
    await expect(pay(statement.id)).resolves.toMatchObject({ reused: false });
  });

  it("still counts a legacy CAPTURED un-stamped row beside the draft", async () => {
    seedOnline("stamped_ok_draft2", NOV.startMs + 1000);
    savedDocs["orders/draft_abandoned_2"] = {
      id: "draft_abandoned_2",
      branchId: BRANCH,
      createdAt: { toMillis: () => NOV.startMs + 2000 },
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
      status: { code: "PLACED" },
      pricing: { grandTotal: 500, split: { totalAmountPaise: 50000 } },
    };
    seedUnstamped("legacy_paid_no_marker", NOV.startMs + 3000, {
      paymentChannel: undefined,
      paymentStatus: "completed",
      payment: { capturedAmountPaise: 42000, status: "completed" },
    });

    const statement = (await generate())!;
    expect(statement.legacyUnstampedOrders).toBe(1);
    expect(statement.complete).toBe(false);
  });

  it("still publishes an omitWhenEmpty statement when the only order is un-stamped", async () => {
    seedUnstamped("legacy_only", NOV.startMs + 2000);

    const statement = await generate({ omitWhenEmpty: true });
    expect(statement).not.toBeNull();
    expect(statement!.legacyUnstampedOrders).toBe(1);
    expect(statement!.complete).toBe(false);
  });

  it("probes placedAt too, so a legacy row with no createdAt is not skipped", async () => {
    seedOnline("stamped_ok3", NOV.startMs + 1000);
    // A money-bearing row with NO createdAt at all (only placedAt). A range
    // query on createdAt matches nothing for it, so before the fallback the
    // statement could be complete while its money was missing.
    savedDocs["orders/legacy_placed_only"] = {
      id: "legacy_placed_only",
      branchId: BRANCH,
      placedAt: { toMillis: () => NOV.startMs + 2000 },
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 70000 },
      status: { code: "DELIVERED" },
    };
    await generate();

    const placedProbes = queries.filter(
      (q) =>
        q.col === "orders" &&
        q.filters.some((f: any) => f.field === "placedAt" && f.op === ">=") &&
        q.filters.some((f: any) => f.field === "placedAt" && f.op === "<")
    );
    expect(placedProbes.length).toBeGreaterThanOrEqual(2);

    const statement = (await generate())!;
    expect(statement.legacyUnstampedOrders).toBe(1);
    expect(statement.complete).toBe(false);
    expect(statement.notes.join(" ")).toMatch(/backfill/i);
  });

  it("probes createdAt inside the month for the branch (both timestamp and string shapes)", async () => {
    seedOnline("stamped_ok2", NOV.startMs + 1000);
    await generate();

    const probes = queries.filter(
      (q) =>
        q.col === "orders" &&
        q.filters.some((f: any) => f.field === "createdAt" && f.op === ">=") &&
        q.filters.some((f: any) => f.field === "createdAt" && f.op === "<")
    );
    // One pass for Timestamp createdAt, one for the legacy ISO-string shape.
    expect(probes.length).toBeGreaterThanOrEqual(2);
    expect(probes[0].filters).toEqual(
      expect.arrayContaining([
        { field: "branchId", op: "==", value: BRANCH },
      ])
    );
    expect(probes.some((q) => typeof q.filters.find((f: any) => f.field === "createdAt" && f.op === ">=").value === "string")).toBe(true);
  });

  it("a prior-month-created un-stamped captured order keeps the LATER month incomplete (W2-R5-F2)", async () => {
    seedOnline("stamped_dec", DEC.startMs + 1000);
    // Created in November, money captured, never stamped: the December
    // canonical query and the December createdAt window both miss it, so only
    // the prior-created probe can see it.
    seedUnstamped("legacy_prior_month", NOV.startMs + 2000);

    const statement = (await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-12",
      caller: OWNER,
      source: "on_demand",
      now: DEC_END,
    }))!;
    expect(statement.onlineOrders).toBe(1);
    expect(statement.legacyUnstampedOrders).toBe(1);
    expect(statement.complete).toBe(false);
    expect(statement.paidStatus).toBe("unpaid");
    expect(statement.notes.join(" ")).toMatch(/backfill/i);
  });
});

/**
 * W4-R5-F1: an ambiguous row is a BLOCKER, never "no trade".
 *
 * `summarizeSettlementOrders` excludes an ambiguous row from every trade
 * counter (the unplaceable online lane increments neither `onlineOrders` nor
 * the cash/branch-UPI counters), so `traded` stays false. The scheduler's
 * `omitWhenEmpty` path therefore returned null — filing no statement at all —
 * and `runMonthlySettlementScheduler` recorded the branch as "skipped", i.e.
 * as having no blocker. A branch-month whose ONLY row is ambiguous (gateway
 * money plus a cash tender) silently disappeared from settlement.
 */
describe("W4-R5-F1 ambiguous-only months still produce an incomplete statement", () => {
  const AMBIGUOUS_AT = NOV.startMs + 3000;

  /**
   * Gateway money + a cash tender and NO channel marker: `classifyOnlineLane`
   * returns "ambiguous", so the row belongs to neither lane.
   */
  function seedAmbiguousOnly(id: string) {
    savedDocs[`orders/${id}`] = {
      id,
      branchId: BRANCH,
      createdAt: { toMillis: () => AMBIGUOUS_AT },
      settlementEffectiveAtMs: AMBIGUOUS_AT,
      customerId: "cust_walkin",
      paymentMethod: "cod",
      paymentStatus: "completed",
      // The contradictory evidence: a REAL gateway capture on a cash tender.
      payment: { method: "cod", status: "completed", capturedAmountPaise: 31_000 },
      status: { code: "COMPLETED" },
      pricing: { grandTotal: 310, split: { totalAmountPaise: 31_000 } },
      cashCollectedPaise: 31_000,
      cashCompletedAtMs: AMBIGUOUS_AT,
    };
  }

  it("omitWhenEmpty publishes complete:false with the ambiguous-lane note", async () => {
    seedAmbiguousOnly("ambiguous_only");

    const statement = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_END,
      omitWhenEmpty: true,
    });

    expect(statement).not.toBeNull();
    expect(statement!.onlineLaneAmbiguousOrders).toBe(1);
    // Nothing is countable, so the statement owes nothing — but it must STILL
    // exist so the ambiguity is visible and payment stays blocked.
    expect(statement!.onlineOrders).toBe(0);
    expect(statement!.cashOrders).toBe(0);
    expect(statement!.branchUpiOrders).toBe(0);
    expect(statement!.complete).toBe(false);
    expect(statement!.paidStatus).toBe("unpaid");
    expect(statement!.notes.join(" ")).toMatch(/gateway money but also declare a cash tender/i);
    expect(statement!.notes.join(" ")).toMatch(/reconcile/i);
    expect(savedDocs[`branch_settlements/${statement!.id}`]).toBeTruthy();
  });

  it("the scheduler files that statement instead of recording the branch as skipped", async () => {
    seedAmbiguousOnly("ambiguous_only_scheduler");

    const run = await runMonthlySettlementScheduler({
      monthKey: "2026-11",
      branchIds: [BRANCH],
      caller: { uid: "scheduler" },
      now: DEC_END,
    });

    expect(run.skipped).not.toContain(BRANCH);
    expect(run.failed).toEqual([]);
    expect(run.generated.map((s) => s.branchId)).toEqual([BRANCH]);
    expect(run.generated[0].complete).toBe(false);
    expect(run.generated[0].onlineLaneAmbiguousOrders).toBe(1);
    expect(savedDocs[`branch_settlements/${run.generated[0].id}`]).toBeTruthy();
  });

  it("an empty month is still omitted (the gate only yields to blockers)", async () => {
    expect(
      await generateSettlementStatement({
        branchId: BRANCH,
        monthKey: "2026-11",
        caller: OWNER,
        source: "on_demand",
        now: DEC_END,
        omitWhenEmpty: true,
      })
    ).toBeNull();
  });
});
