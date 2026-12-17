import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression — every `admin_audit_logs` writer stamps `expiresAt` ~730 days out.
 *
 * The retention bound is enforced by the Firestore TTL policy on
 * `admin_audit_logs.expiresAt`: a row written WITHOUT the field can never
 * expire, so any writer that forgets the stamp silently keeps audit rows
 * forever (see `adminAuditLogExpiresAt` in modules/audit/auditLog.ts).
 *
 * There are five writers of the collection and each is pinned here against
 * its own real execution path (not a re-implementation of the stamp):
 *   1. canonical      — `writeAuditLog` (modules/audit/auditLog.ts)
 *   2. settlement     — `writeSettlementAudit` via generate + mark-paid
 *                       (modules/settlements/settlementService.ts)
 *   3. payout         — `writePayoutAudit` via initiateSettlementPayout
 *                       (modules/payouts/payoutService.ts)
 *   4. walk-in        — the counter-sale audit receipt in createWalkIn
 *                       (modules/orders/createWalkIn.ts)
 *   5. staff susp.    — the transactional audit row in setStaffActive
 *                       (modules/auth/staffSuspension.ts)
 *
 * Hermetic: one in-memory Firestore double behind `core/firebase`, no
 * network, no gateway — only the datastore + Admin-Auth + RazorpayX
 * transport boundaries are stubbed.
 */

const { savedDocs, mockDb, mockAuth } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let seq = 0;

  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && (value as any).__delete === true) {
        delete base[key];
      } else if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
      } else if (value && typeof value === "object" && (value as any).__arrayRemove !== undefined) {
        const existing = Array.isArray(base[key]) ? base[key] : [];
        base[key] = existing.filter((item: unknown) => item !== (value as any).__arrayRemove);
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
        ref: docRef(col, id),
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
      update: async (data: any) => {
        if (!Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          throw new Error(`No document: ${path}`);
        }
        applyWrites(path, data, true);
      },
      delete: async () => {
        delete savedDocs[path];
      },
    };
  };

  const toMillis = (value: any): number => {
    if (value === null || value === undefined) return NaN;
    if (typeof value === "number") return value;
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
      if (op === "<=") return toMillis(actual) <= toMillis(value);
      if (op === ">") return toMillis(actual) > toMillis(value);
      if (op === "in") return Array.isArray(value) && value.includes(actual);
      if (op === "array-contains") return Array.isArray(actual) && actual.includes(value);
      return false;
    });
  };

  // No `.count()` on purpose: settlement scans then take their proven paged
  // fallback path instead of an aggregation this double does not model.
  const makeQuery = (col: string, filters: any[] = [], max = Infinity, after?: string): any => {
    const self: any = {
      where: (field: string, op: string, value: any) =>
        makeQuery(col, [...filters, { field, op, value }], max, after),
      orderBy: () => self,
      limit: (n: number) => makeQuery(col, filters, n, after),
      startAfter: (docOrId: any) =>
        makeQuery(col, filters, max, typeof docOrId === "string" ? docOrId : String(docOrId?.id ?? "")),
      get: async () => {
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
        seq += 1;
        const id = `auto_${seq}`;
        applyWrites(`${col}/${id}`, data, false);
        return { id };
      },
      doc: (id?: string) => docRef(col, id ?? `auto_${++seq}`),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
        delete: (ref: any) => ref.delete(),
      }),
    batch: () => {
      const ops: Array<() => Promise<void>> = [];
      return {
        set: (ref: any, data: any, opts?: any) => ops.push(() => ref.set(data, opts)),
        update: (ref: any, data: any) => ops.push(() => ref.update(data)),
        delete: (ref: any) => ops.push(() => ref.delete()),
        commit: async () => {
          for (const op of ops) await op();
        },
      };
    },
    // Deliberately no `getAll`: batch-read helpers degrade to per-ref reads,
    // the path the existing per-writer suites already exercise.
  };

  const mockAuth = {
    revokeRefreshTokens: vi.fn(async () => undefined),
  };

  return { savedDocs, mockDb, mockAuth };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => ({ __delete: true }),
    arrayUnion: (item: any) => [item],
    arrayRemove: (item: any) => ({ __arrayRemove: item }),
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => mockAuth),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => mockAuth),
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

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: mockAuth,
  messaging: {},
}));

import { writeAuditLog, adminAuditLogExpiresAt } from "../src/modules/audit/auditLog";
import { ADMIN_AUDIT_LOG_RETENTION_DAYS } from "../src/modules/ops/retention";
import {
  generateSettlementStatement,
  markSettlementPaid,
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";
import { initiateSettlementPayout } from "../src/modules/payouts/payoutService";
import type { RazorpayXRequest, RazorpayXTransport } from "../src/modules/payouts/payoutClient";
import { createWalkIn } from "../src/modules/orders/createWalkIn";
import { setStaffActive } from "../src/modules/auth/staffSuspension";
import { config } from "../src/config/env";

const RETENTION_MS = ADMIN_AUDIT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** The stamp must be a real Date ~730 days after the write instant. */
function expectAuditExpiresAt(row: any, beforeMs: number, afterMs: number): void {
  expect(row, "audit row must exist").toBeTruthy();
  expect(row.expiresAt, "audit row must carry expiresAt").toBeInstanceOf(Date);
  const expiresMs = row.expiresAt.getTime();
  expect(Number.isFinite(expiresMs)).toBe(true);
  expect(expiresMs).toBeGreaterThanOrEqual(beforeMs + RETENTION_MS);
  expect(expiresMs).toBeLessThanOrEqual(afterMs + RETENTION_MS);
}

function auditRows(action?: string): Array<{ path: string; row: any }> {
  return Object.entries(savedDocs)
    .filter(([path]) => path.startsWith("admin_audit_logs/"))
    .map(([path, row]) => ({ path, row: row as any }))
    .filter(({ row }) => action === undefined || row?.action === action);
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
});

describe("regression: every admin_audit_logs writer stamps expiresAt ~730 days ahead", () => {
  it("canonical writer (writeAuditLog) stamps expiresAt now + 730d", async () => {
    const before = Date.now();
    const ok = await writeAuditLog({
      actorUid: "brand_1",
      actorEmail: "owner@burgonomics.in",
      action: "refund_processed",
      targetType: "order",
      targetId: "ord_1",
      metadata: { amountRupees: 200 },
    });
    const after = Date.now();

    expect(ok).toBe(true);
    const rows = auditRows("refund_processed");
    expect(rows).toHaveLength(1);
    expectAuditExpiresAt(rows[0].row, before, after);

    // The shared helper every bespoke writer must route through.
    expect(ADMIN_AUDIT_LOG_RETENTION_DAYS).toBe(730);
    expect(adminAuditLogExpiresAt(1_700_000_000_000).getTime()).toBe(1_700_000_000_000 + RETENTION_MS);
  });

  it("settlement writer stamps expiresAt on generated and marked-paid rows", async () => {
    const BRANCH = "br_audit";
    const NOV = settlementMonthBounds("2026-11");
    const DEC_1ST = NOV.endMs + 60 * 60 * 1000;
    const DEC_10TH = Date.UTC(2026, 11, 10);
    const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@x.com" };

    savedDocs[`branches/${BRANCH}`] = {
      name: "Burgonomics - Audit",
      active: true,
      createdAt: { toMillis: () => NOV.startMs - 100 * 24 * 3600 * 1000 },
    };
    savedDocs[`orders/o1`] = {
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

    const beforeGenerate = Date.now();
    const statement = await generateSettlementStatement({
      branchId: BRANCH,
      monthKey: "2026-11",
      caller: OWNER,
      source: "on_demand",
      now: DEC_1ST,
    });
    const afterGenerate = Date.now();
    expect(statement).not.toBeNull();

    const generatedRows = auditRows("settlement_generated");
    expect(generatedRows).toHaveLength(1);
    expect(generatedRows[0].row.targetId).toBe(statement!.id);
    expectAuditExpiresAt(generatedRows[0].row, beforeGenerate, afterGenerate);

    const beforePaid = Date.now();
    const paid = await markSettlementPaid({
      statementId: statement!.id,
      reference: "NEFT-AUDIT-EXPIRY-1",
      paidOn: "2026-12-03",
      caller: OWNER,
      now: DEC_10TH,
    });
    const afterPaid = Date.now();
    expect(paid.reused).toBe(false);

    const paidRows = auditRows("settlement_marked_paid");
    expect(paidRows).toHaveLength(1);
    expect(paidRows[0].row.targetId).toBe(statement!.id);
    expectAuditExpiresAt(paidRows[0].row, beforePaid, afterPaid);
  });

  describe("payout writer", () => {
    const savedConfig = { ...config.razorpayX };
    const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@burgonomics.in" };
    const BRANCH = "br_surat";
    const MONTH = "2026-11";
    const NOV = settlementMonthBounds(MONTH);

    afterEach(() => {
      Object.assign(config.razorpayX, savedConfig);
    });

    it("stamps expiresAt now + 730d on the payout_initiated audit row", async () => {
      config.razorpayX.enabled = true;
      config.razorpayX.schedulerEnabled = false;
      config.razorpayX.keyId = "rzp_live_payouts_key";
      config.razorpayX.keySecret = "payouts_secret_value";
      config.razorpayX.webhookSecret = "payouts_webhook_secret_only";
      config.razorpayX.accountNumber = "2323230041626905";

      const statementId = `${BRANCH}_${MONTH}_v001`;
      savedDocs[`${SETTLEMENT_STATEMENTS}/${statementId}`] = {
        id: statementId,
        branchId: BRANCH,
        branchName: "Burgonomics - Surat",
        monthKey: MONTH,
        monthStartMs: NOV.startMs,
        monthEndMs: NOV.endMs,
        monthClosed: true,
        version: 1,
        currency: "INR",
        netPayablePaise: 150000,
        priorSettledNetPaise: 0,
        outstandingPaise: 150000,
        paidStatus: "unpaid",
        paidAtMs: null,
        paymentReference: null,
        payments: [],
        ledgerSchema: 1,
        current: true,
        complete: true,
        ordersTruncated: false,
        unresolvedTruncated: false,
        unresolvedCaptures: 0,
        refundEvidenceMissingOrders: 0,
        cashAmountAmbiguousOrders: 0,
      };
      savedDocs[`${SETTLEMENT_VERSIONS}/${BRANCH}_${MONTH}`] = {
        branchId: BRANCH,
        monthKey: MONTH,
        latestVersion: 1,
      };
      savedDocs[`branch_secrets/${BRANCH}`] = {
        beneficiaryName: "Surat Franchise LLP",
        accountNumber: "123456789012",
        ifsc: "HDFC0001234",
        bankUpdatedAt: 1700000000000,
        bankUpdatedByUid: OWNER.uid,
      };

      let seq = 0;
      const transport: RazorpayXTransport = async (req: RazorpayXRequest) => {
        seq += 1;
        if (req.method === "POST" && req.path === "/v1/contacts") {
          return { statusCode: 200, bodyText: JSON.stringify({ id: `cont_${seq}`, entity: "contact" }) };
        }
        if (req.method === "POST" && req.path === "/v1/fund_accounts") {
          return { statusCode: 200, bodyText: JSON.stringify({ id: `fa_${seq}`, entity: "fund_account" }) };
        }
        if (req.method === "POST" && req.path === "/v1/payouts") {
          const parsed = JSON.parse(req.body || "{}");
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              id: `pout_${seq}`,
              entity: "payout",
              amount: parsed.amount,
              currency: "INR",
              status: "processing",
              reference_id: parsed.reference_id,
              utr: null,
            }),
          };
        }
        return { statusCode: 404, bodyText: JSON.stringify({ error: { description: "Not found" } }) };
      };

      const before = Date.now();
      const res = await initiateSettlementPayout({
        statementId,
        caller: OWNER,
        transport,
        now: 1733100000000,
      });
      const after = Date.now();
      expect(res.reused).toBe(false);
      // The ledger doc id is not an audit row; guard the import stays used
      // semantically by asserting no payout record masquerades as audit.
      expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`]).toBeTruthy();

      const rows = auditRows("payout_initiated");
      expect(rows).toHaveLength(1);
      expect(rows[0].row.targetId).toBe(res.payout.id);
      expectAuditExpiresAt(rows[0].row, before, after);
    });
  });

  it("walk-in writer stamps expiresAt now + 730d on the counter-sale audit receipt", async () => {
    savedDocs["admins/staff"] = { role: "branch_staff", branchIds: ["b1"] };
    savedDocs["users/staff"] = { active: true };
    savedDocs["branches/b1"] = {};
    savedDocs["products/p1"] = {
      name: "Burger",
      branchId: "b1",
      price: 100,
      inStock: true,
      petpoojaItemId: "pos1",
    };

    const before = Date.now();
    const result = await createWalkIn("staff", {
      requestId: "request-audit-expiry",
      branchId: "b1",
      orderType: "dinein",
      tender: "cash",
      items: [{ productId: "p1", quantity: 1 }],
      // Dine-in carries no packaging: ₹100 pre-GST food + 5% GST ₹5 = ₹105.
      expectedTotalPaise: 10500,
    });
    const after = Date.now();

    const rows = auditRows("walkin_created");
    expect(rows).toHaveLength(1);
    expect(rows[0].path).toBe(`admin_audit_logs/${result.orderId}`);
    expect(rows[0].row.actorUid).toBe("staff");
    expect(rows[0].row.targetId).toBe(result.orderId);
    expectAuditExpiresAt(rows[0].row, before, after);
  });

  it("staff suspension writer stamps expiresAt now + 730d on the transactional audit row", async () => {
    const ACTOR = "brand_owner_1";
    const TARGET = "staff_1";
    savedDocs[`admins/${ACTOR}`] = { role: "brand_owner" };
    savedDocs[`users/${ACTOR}`] = { role: "brand_owner", active: true };
    savedDocs[`users/${TARGET}`] = { role: "branch_staff", active: true, branchIds: ["b1"] };

    const caller = {
      uid: ACTOR,
      role: "brand_owner",
      isBrandAdmin: true,
      email: "brand@fixture.test",
    } as any;

    const before = Date.now();
    const res = await setStaffActive(
      { targetUid: TARGET, active: false, reason: "left the company" },
      caller
    );
    const after = Date.now();

    expect(res).toMatchObject({ success: true, targetUid: TARGET, active: false, changed: true });
    const rows = auditRows("staff_suspended");
    expect(rows).toHaveLength(1);
    expect(rows[0].row.actorUid).toBe(ACTOR);
    expect(rows[0].row.targetId).toBe(TARGET);
    expectAuditExpiresAt(rows[0].row, before, after);
  });
});
