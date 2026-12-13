import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * REGRESSION: a correction-job publication must not duplicate a statement
 * version when the post-generation `capturePublicationKey` receipt patch
 * fails. The generator's transaction cannot carry the receipt, so the job
 * first claims the next statement id durably; a retry adopts that exact
 * statement (patching the receipt atomically in the clearance transaction)
 * instead of generating a second version. A human caller is used because
 * their `generatedBy` (email) never matches the synthetic dedup key — the
 * case that previously duplicated.
 */
const { mockDb, docs, control } = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const DELETE = "__field_delete__";
  const control = { patchFails: false, generateCalls: 0 };
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const applyWrite = (path: string, data: any, merge = false) => {
    const next = { ...(merge ? docs.get(path) : {}), ...clone(data) };
    for (const k of Object.keys(next)) if (next[k] === DELETE) delete next[k];
    docs.set(path, next);
  };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id, path,
      get: async () => ({ exists: docs.has(path), id, ref: docRef(col, id), data: () => clone(docs.get(path)) }),
      set: async (data: any, opts?: any) => {
        // Inject the failure window: the standalone receipt patch right after
        // generation. The transactional patch in the clearance tx bypasses
        // this (it applies via applyWrite), exactly as in production.
        if (control.patchFails && path.startsWith("branch_settlements/")
          && Object.keys(data).length === 1 && "capturePublicationKey" in data) {
          control.patchFails = false;
          throw new Error("receipt patch unavailable");
        }
        applyWrite(path, data, !!opts?.merge);
      },
      create: async (data: any) => { if (docs.has(path)) throw new Error("exists"); applyWrite(path, data); },
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => void docs.delete(path),
    };
  };
  const collection = (colName: string, filters: any[] = [], cap = Infinity) => {
    const q: any = {
      where: (...f: any[]) => collection(colName, [...filters, f], cap),
      limit: (n: number) => collection(colName, filters, n),
      get: async () => {
        const found = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every(([field, , value]) => d?.[field] === value))
          .slice(0, cap)
          .map(([p, d]) => ({ id: p.slice(colName.length + 1), ref: docRef(colName, p.slice(colName.length + 1)), data: () => clone(d) }));
        return { docs: found, empty: found.length === 0, size: found.length };
      },
      doc: (id?: string) => docRef(colName, id || `auto-${docs.size}`),
    };
    return q;
  };
  let queue = Promise.resolve();
  const runTransaction = (fn: any) => {
    const run = queue.then(async () => {
      const ops: any[] = [];
      const result = await fn({
        get: async (r: any) => { if (ops.length) throw new Error("reads before writes"); return r.get(); },
        set: (r: any, data: any, opt?: any) => ops.push({ path: r.path, data, merge: !!opt?.merge }),
        update: (r: any, data: any) => ops.push({ path: r.path, data, merge: true }),
        create: (r: any, data: any) => ops.push({ path: r.path, data, create: true }),
        delete: (r: any) => ops.push({ path: r.path }),
      });
      for (const op of ops) if (op.create && docs.has(op.path)) throw new Error("already exists");
      for (const op of ops) if (op.data) applyWrite(op.path, op.data, op.merge); else docs.delete(op.path);
      return result;
    });
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  return { mockDb: { collection, runTransaction }, docs, control };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("firebase-admin/firestore", () => ({
  FieldValue: { delete: () => "__field_delete__", serverTimestamp: () => "TS", increment: (n: number) => n },
  FieldPath: class FieldPath { constructor(public segments: string[]) {} },
}));
vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: vi.fn(async () => "snap") }));
vi.mock("../src/core/schedulerLock", () => ({
  withSchedulerLock: async (_k: string, _l: number, fn: any) => ({ ran: true, result: await fn() }),
}));
vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({ payments: { fetch: vi.fn(async () => null) } }),
}));
vi.mock("../src/modules/payments/monthlyFee", () => ({
  istMonthKey: (ms: number) => {
    const d = new Date(ms + 5.5 * 3_600_000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  },
}));
vi.mock("../src/modules/settlements/settlementService", () => ({
  CAPTURE_REGENERATION: "settlement_capture_regeneration",
  SETTLEMENT_STATEMENTS: "branch_settlements",
  SETTLEMENT_VERSIONS: "settlement_versions",
  withSettlementPublicationLock: async (_b: string, _m: string, fn: any) => ({ ran: true, result: await fn() }),
  generateSettlementStatement: vi.fn(async ({ branchId, monthKey, caller }: any) => {
    control.generateCalls += 1;
    const vPath = `settlement_versions/${branchId}_${monthKey}`;
    const version = (docs.get(vPath)?.latestVersion || 0) + 1;
    const id = `${branchId}_${monthKey}_v${String(version).padStart(3, "0")}`;
    docs.set(vPath, { latestVersion: version });
    docs.set(`branch_settlements/${id}`, {
      id, branchId, monthKey, version, current: true,
      generatedBy: caller?.email || caller?.uid || null,
    });
    return { id };
  }),
}));

import { retryCaptureRegeneration } from "../src/modules/payments/settlementCaptureRecovery";

const M = "2026-10";
const JOB = "late-capture-job1";
const KEY = `settlement-correction:${JOB}`;
const jobPath = `settlement_corrections/${JOB}`;
const versionsPath = `settlement_versions/br_${M}`;
const auditRows = () => [...docs.entries()].filter(([k]) => k.startsWith("settlement_capture_resolutions/")).map(([, v]) => v);

beforeEach(() => {
  docs.clear();
  control.patchFails = false;
  control.generateCalls = 0;
  docs.set(versionsPath, { latestVersion: 1 });
  docs.set(`branch_settlements/br_${M}_v001`, { id: `br_${M}_v001`, branchId: "br", monthKey: M, version: 1, generatedBy: "someone", current: true });
  docs.set(`settlement_capture_regeneration/br_${M}`, { branchId: "br", monthKey: M, pending: { [JOB]: KEY } });
  docs.set(jobPath, {
    orderId: "ord1", kind: "late-capture", branchId: "br", monthKey: M, regenerationPending: true,
    pendingRegeneration: { branchId: "br", publicationKey: KEY, months: [M] },
  });
});

describe("correction-job publication receipt", () => {
  it("adopts the claimed statement after the receipt patch fails — no duplicate version", async () => {
    const caller = { uid: "owner1", email: "owner@example.test", role: "brand_owner" };
    control.patchFails = true;

    const first = await retryCaptureRegeneration(JOB, caller);
    expect(first).toMatchObject({ ok: true, regenerationPending: true });
    expect(control.generateCalls).toBe(1);
    expect(docs.get(versionsPath).latestVersion).toBe(2);
    // Claim survived; receipt did not (the injected failure).
    expect(docs.get(jobPath).publicationClaims?.[M]?.statementId).toBe(`br_${M}_v002`);
    expect(docs.get(`branch_settlements/br_${M}_v002`).capturePublicationKey).toBeUndefined();
    expect(docs.get(jobPath).pendingRegeneration).toBeDefined();

    const second = await retryCaptureRegeneration(JOB, caller);
    expect(second).toMatchObject({ ok: true, regenerationPending: false });
    expect(control.generateCalls).toBe(1); // adopted, not regenerated
    expect(docs.get(versionsPath).latestVersion).toBe(2); // no duplicate version
    expect(docs.has(`branch_settlements/br_${M}_v003`)).toBe(false);
    expect(docs.get(`branch_settlements/br_${M}_v002`).capturePublicationKey).toBe(KEY);
    expect(docs.get(jobPath).pendingRegeneration).toBeUndefined();
    expect(docs.get(jobPath).publicationClaims).toBeUndefined();
    expect(docs.has(`settlement_capture_regeneration/br_${M}`)).toBe(false);
    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]).toMatchObject({
      action: "retry_capture_regeneration", uid: "owner1", orderId: "ord1", jobId: JOB,
      monthKey: M, statementRegenerated: false, publicationKey: KEY,
    });

    const third = await retryCaptureRegeneration(JOB, caller);
    expect(third).toMatchObject({ ok: true, regenerationPending: false });
    expect(control.generateCalls).toBe(1);
    expect(auditRows()).toHaveLength(1);
  });
});
