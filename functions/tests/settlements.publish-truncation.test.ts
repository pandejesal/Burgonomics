import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: truncation honesty at publish/omit time.
 * 1. A truncated order scan is a floor, not proof of an empty month, so the
 *    scheduler's omitWhenEmpty path must publish the flagged incomplete
 *    statement instead of silently skipping the branch.
 * 2. A pending counter hand-over beyond the scan cap must not abort every
 *    same-bounds rescan forever: publish the truncated floor, retain the
 *    pending entry, and keep payment blocked. On a COMPLETE scan the same
 *    blocking entry still aborts with SETTLEMENT_SCAN_CHANGED.
 */
const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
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
  return { savedDocs, mockDb };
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

// The source imports the modular subpath entrypoints; project the legacy
// root-namespace double above onto each of them (see settlements.service.fixwave.test.ts).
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

import { generateSettlementStatement } from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";

const BRANCH = "br_surat";
const NOV = settlementMonthBounds("2026-11");
const DEC_END = NOV.endMs + 3600_000;
const OWNER = { uid: "u_owner", role: "brand_owner", email: "o@x.com" };
const HANDOVER_AT = NOV.startMs + 60_000;
// One page of two rows: the third row (sorted last) is beyond the cap.
const TINY_LIMITS = { pageSize: 2, maxOrderPages: 1 };

function seedBranch(active: boolean) {
  savedDocs[`branches/${BRANCH}`] = {
    name: "Surat",
    active,
    status: active ? "active" : "inactive",
    settlementFee: 2000,
    createdAt: { toMillis: () => NOV.startMs - 100 * 86400_000 },
  };
}

function seedExcluded(id: string) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    settlementEffectiveAtMs: NOV.startMs + 1000,
    paymentChannel: "razorpay",
    settlementCaptureState: "not_captured",
    payment: { capturedAmountPaise: 50000 },
    status: { code: "DELIVERED" },
  };
}

function seedSale(id: string) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    settlementEffectiveAtMs: NOV.startMs + 2000,
    paymentChannel: "razorpay",
    settlementCaptureState: "confirmed",
    payment: { capturedAmountPaise: 50000 },
    status: { code: "DELIVERED" },
  };
}

function seedCashBeyondCap() {
  savedDocs[`orders/zzz_cash`] = {
    id: "zzz_cash",
    branchId: BRANCH,
    settlementEffectiveAtMs: NOV.startMs + 2000,
    settlementCaptureState: "confirmed",
    customerId: "cust_walkin",
    paymentMethod: "cod",
    status: { code: "COMPLETED" },
    pricing: { grandTotal: 1200 },
    cashCollectedPaise: 120000,
    cashCompletedAtMs: HANDOVER_AT,
  };
  savedDocs[`settlement_versions/${BRANCH}_2026-11`] = {
    branchId: BRANCH,
    monthKey: "2026-11",
    latestVersion: 0,
    pendingCorrections: {
      zzz_cash: { orderId: "zzz_cash", tender: "cash", completedAtMs: HANDOVER_AT, monthKey: "2026-11" },
    },
  };
}

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
});

describe("truncated scans publish honestly instead of vanishing or deadlocking", () => {
  it("omitWhenEmpty does not skip a branch whose scan truncated before any counted trade", async () => {
    seedBranch(false);
    seedExcluded("aaa_excluded_1");
    seedExcluded("aaa_excluded_2");
    seedSale("zzz_sale");
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "scheduler",
      now: DEC_END, omitWhenEmpty: true, scanLimits: TINY_LIMITS,
    });
    expect(statement).not.toBeNull();
    expect(statement!.ordersTruncated).toBe(true);
    expect(statement!.complete).toBe(false);
    expect(statement!.onlineOrders).toBe(0);
    expect(savedDocs[`branch_settlements/${statement!.id}`]).toBeTruthy();
  });

  it("a pending hand-over beyond the cap publishes the truncated floor and retains the entry", async () => {
    seedBranch(true);
    seedExcluded("aaa_excluded_1");
    seedExcluded("aaa_excluded_2");
    seedCashBeyondCap();
    const statement = await generateSettlementStatement({
      branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand",
      now: DEC_END, scanLimits: TINY_LIMITS,
    });
    expect(statement).not.toBeNull();
    expect(statement!.ordersTruncated).toBe(true);
    expect(statement!.complete).toBe(false);
    expect(statement!.cashOrders).toBe(0);
    const versions = savedDocs[`settlement_versions/${BRANCH}_2026-11`];
    expect(versions.latestVersion).toBe(1);
    expect(versions.pendingCorrections).toEqual({
      zzz_cash: { orderId: "zzz_cash", tender: "cash", completedAtMs: HANDOVER_AT, monthKey: "2026-11" },
    });
  });

  it("on a complete scan a blocking pending hand-over still aborts publication", async () => {
    seedBranch(true);
    seedCashBeyondCap();
    // Scanned order carries no completion stamp: the hand-over is not counted.
    delete savedDocs[`orders/zzz_cash`].cashCompletedAtMs;
    await expect(
      generateSettlementStatement({
        branchId: BRANCH, monthKey: "2026-11", caller: OWNER, source: "on_demand", now: DEC_END,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_SCAN_CHANGED", statusCode: 409 });
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("branch_settlements/"))).toEqual([]);
  });
});
