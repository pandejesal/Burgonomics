import * as crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { store, control, snapshotCalls, cleanupMock, mockDb } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const snapshotCalls: Array<{ snapshot: any; opts: any }> = [];
  const control = {
    tick: 1_000,
    nowMs: 1_000_000,
    snapshotShouldFail: false,
  };

  function resolveValue(value: any): any {
    if (value === "MOCK_SERVER_TS") {
      control.tick += 1;
      return control.tick;
    }
    return value;
  }

  function applySet(path: string, patch: Record<string, any>, merge: boolean): void {
    const next = merge && store.get(path) ? { ...store.get(path) } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === "MOCK_DELETE") {
        delete next[key];
      } else {
        next[key] = resolveValue(value);
      }
    }
    store.set(path, next);
  }

  function docRef(path: string): any {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      set: async (data: any, options?: any) => applySet(path, data, !!options?.merge),
      update: async (data: any) => applySet(path, data, true),
    };
    ref.ref = ref;
    return ref;
  }

  interface QueryState {
    filters: Array<[string, string, any]>;
    orderField?: string;
    orderDir: "asc" | "desc";
    limitCount?: number;
  }

  function queryRef(name: string, state: QueryState): any {
    return {
      doc: (id: string) => docRef(`${name}/${id}`),
      where: (field: string, op: string, value: any) =>
        queryRef(name, { ...state, filters: [...state.filters, [field, op, value]] }),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        queryRef(name, { ...state, orderField: field, orderDir: dir }),
      limit: (n: number) => queryRef(name, { ...state, limitCount: n }),
      get: async () => {
        let matched = [...store.keys()]
          .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
          .filter((path) => {
            const data = store.get(path);
            return state.filters.every(([field, op, value]) => {
              if (op === "==") return data?.[field] === value;
              return false;
            });
          });

        if (state.orderField) {
          matched = matched.filter((p) => store.get(p)?.[state.orderField!] !== undefined);
        }
        matched.sort((left, right) => {
          if (state.orderField) {
            const a = store.get(left)?.[state.orderField];
            const b = store.get(right)?.[state.orderField];
            const cmp = a < b ? -1 : a > b ? 1 : 0;
            const ordered = state.orderDir === "desc" ? -cmp : cmp;
            if (ordered !== 0) return ordered;
          }
          return left < right ? -1 : left > right ? 1 : 0;
        });
        if (typeof state.limitCount === "number") {
          matched = matched.slice(0, state.limitCount);
        }
        const docs = matched.map((path) => {
          const ref = docRef(path);
          return { id: ref.id, path, ref, data: () => store.get(path) };
        });
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  }

  const cleanupMock = vi.fn(async (uid: string) => {
    const path = `account_pii_anonymisation/${uid}`;
    const existing = store.get(path) || {};
    store.set(path, { ...existing, complete: true, completedAt: control.nowMs });
    return true;
  });

  const mockDb: any = {
    collection: (name: string) => queryRef(name, { filters: [], orderDir: "asc" }),
  };

  return { store, control, snapshotCalls, cleanupMock, mockDb };
});

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "MOCK_DELETE",
  },
}));

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
    snapshotCalls.push({ snapshot, opts });
    if (control.snapshotShouldFail) {
      throw new Error("snapshot transport down");
    }
    return opts?.snapshotId ?? "mock_snap";
  }),
}));

vi.mock("../src/modules/auth/triggers", () => ({
  isEvidenceConfigClassReason: () => false,
  onUserDeletedCleanup: cleanupMock,
}));

import { ANONYMISATION_LEDGER } from "../src/modules/auth/accountAnonymisation";
import {
  ERASURE_DIVERGENT_UID_LOG_LIMIT,
  resweepIncompleteErasuresWorker,
} from "../src/modules/auth/erasureSweep";

function expectedHashedRef(uid: string): string {
  const digest = crypto.createHash("sha256").update(uid).digest("hex").slice(0, 16);
  return `account_erasure_ledger_diverged_sha256_${digest}`;
}

function ledger(uid: string): any {
  return store.get(`${ANONYMISATION_LEDGER}/${uid}`);
}

describe("erasureSweep divergent-uid parked metric and summary alert (AR-05)", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    store.clear();
    snapshotCalls.length = 0;
    cleanupMock.mockClear();
    control.tick = 1_000;
    control.nowMs = 1_000_000;
    control.snapshotShouldFail = false;
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("(a) counts a newly divergent row, emits one PII-free summary warn with hashed ref, and flags the row", async () => {
    const docId = "cust_doc_secret_123";
    const rowUid = "cust_row_other_999";
    store.set(`${ANONYMISATION_LEDGER}/${docId}`, {
      uid: rowUid,
      complete: false,
      lastRunAt: 100,
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });

    expect(stats).toEqual({
      scanned: 1,
      completed: 0,
      retried: 0,
      alerted: 0,
      identifiersPurged: 0,
      skipped: 1,
      failed: 0,
      divergentUidParked: 1,
    });
    expect(cleanupMock).not.toHaveBeenCalled();

    // Snapshot creation retains the existing contract for the divergent row.
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0].opts?.snapshotId).toBe(`account_erasure_ledger_diverged_${docId}`);

    const row = ledger(docId);
    expect(row.requiresManualReconciliation).toBe(true);
    expect(row.resweepSnapshotId).toBe(`account_erasure_ledger_diverged_${docId}`);
    // Alert was not previously recorded, so rotation waits until next tick.
    expect(row.lastRunAt).toBe(100);

    // Exactly one summary warning, containing the hashed ref and NO raw uid/docId/row.uid.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [message, payload] = warnSpy.mock.calls[0];
    const serialized = JSON.stringify(warnSpy.mock.calls[0]);
    expect(String(message)).toContain("parked 1 divergent-uid ledger row(s)");
    expect(payload).toEqual({
      divergentUidParked: 1,
      snapshotRefs: [expectedHashedRef(docId)],
      truncated: 0,
    });
    expect(serialized).not.toContain(docId);
    expect(serialized).not.toContain(rowUid);
  });

  it("(b) counts an already-flagged divergent row on a later tick without re-emitting a snapshot, and rotates it", async () => {
    const docId = "cust_doc_already_flagged";
    const rowUid = "cust_row_mismatch_456";
    const existingSnapId = `account_erasure_ledger_diverged_${docId}`;
    store.set(`${ANONYMISATION_LEDGER}/${docId}`, {
      uid: rowUid,
      complete: false,
      lastRunAt: 200,
      resweepSnapshotId: existingSnapId,
      requiresManualReconciliation: true,
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });

    expect(stats.divergentUidParked).toBe(1);
    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(0);
    expect(snapshotCalls).toHaveLength(0);
    expect(cleanupMock).not.toHaveBeenCalled();

    // Row rotates behind newer work.
    expect(ledger(docId).lastRunAt).toBeGreaterThan(200);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [, payload] = warnSpy.mock.calls[0];
    const serialized = JSON.stringify(warnSpy.mock.calls[0]);
    expect(payload).toEqual({
      divergentUidParked: 1,
      snapshotRefs: [expectedHashedRef(docId)],
      truncated: 0,
    });
    expect(serialized).not.toContain(docId);
    expect(serialized).not.toContain(rowUid);
  });

  it("caps summary snapshotRefs at ERASURE_DIVERGENT_UID_LOG_LIMIT and reports omitted count without raw uids", async () => {
    const total = ERASURE_DIVERGENT_UID_LOG_LIMIT + 2;
    const seededIds: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const docId = `cust_batch_doc_${i}`;
      seededIds.push(docId);
      store.set(`${ANONYMISATION_LEDGER}/${docId}`, {
        uid: `cust_batch_row_${i}`,
        complete: false,
        lastRunAt: 100 + i,
        resweepSnapshotId: `account_erasure_ledger_diverged_${docId}`,
        requiresManualReconciliation: true,
      });
    }

    const stats = await resweepIncompleteErasuresWorker({
      limit: 20,
      now: () => control.nowMs,
    });

    expect(stats.divergentUidParked).toBe(total);
    expect(stats.skipped).toBe(total);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [message, payload] = warnSpy.mock.calls[0];
    expect(String(message)).toContain(`showing ${ERASURE_DIVERGENT_UID_LOG_LIMIT}, 2 omitted`);
    expect(payload.divergentUidParked).toBe(total);
    expect(payload.snapshotRefs).toHaveLength(ERASURE_DIVERGENT_UID_LOG_LIMIT);
    expect(payload.truncated).toBe(2);
    const serialized = JSON.stringify(warnSpy.mock.calls[0]);
    for (const id of seededIds) {
      expect(serialized).not.toContain(id);
    }
    expect(serialized).not.toContain("cust_batch_row_");
  });

  it("still counts and warns when snapshot emission fails for a divergent row without rotating it", async () => {
    const docId = "cust_unsent_alert_789";
    const rowUid = "cust_other_alert_000";
    control.snapshotShouldFail = true;
    store.set(`${ANONYMISATION_LEDGER}/${docId}`, {
      uid: rowUid,
      complete: false,
      lastRunAt: 150,
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });

    expect(stats.divergentUidParked).toBe(1);
    expect(stats.skipped).toBe(1);
    // Undelivered alert stays at the head for retry.
    expect(ledger(docId).lastRunAt).toBe(150);
    expect(ledger(docId).resweepSnapshotId).toBeUndefined();

    // One warn from emitStableSnapshot failure + one summary warn.
    const summaryCalls = warnSpy.mock.calls.filter(([msg]) =>
      String(msg).includes("divergent-uid ledger row(s)")
    );
    expect(summaryCalls).toHaveLength(1);
    const serialized = JSON.stringify(summaryCalls[0]);
    expect(serialized).toContain(expectedHashedRef(docId));
    expect(serialized).not.toContain(docId);
    expect(serialized).not.toContain(rowUid);
  });

  it("(c) emits no warning and reports divergentUidParked: 0 when no divergent rows exist", async () => {
    const emptyStats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    expect(emptyStats).toEqual({
      scanned: 0,
      completed: 0,
      retried: 0,
      alerted: 0,
      identifiersPurged: 0,
      skipped: 0,
      failed: 0,
      divergentUidParked: 0,
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("(d) keeps non-divergent row completion unchanged with divergentUidParked: 0 and no warning", async () => {
    const docId = "cust_normal_ok";
    store.set(`${ANONYMISATION_LEDGER}/${docId}`, {
      uid: docId,
      complete: false,
      lastRunAt: 100,
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });

    expect(stats).toEqual({
      scanned: 1,
      completed: 1,
      retried: 0,
      alerted: 0,
      identifiersPurged: 0,
      skipped: 0,
      failed: 0,
      divergentUidParked: 0,
    });
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expect(cleanupMock).toHaveBeenCalledWith(docId);
    expect(ledger(docId).complete).toBe(true);
    expect(snapshotCalls).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
