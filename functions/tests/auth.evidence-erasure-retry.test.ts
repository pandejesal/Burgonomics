import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Scheduled retry worker for failed Storage evidence erasures (`account_pii_anonymisation`).
 *
 * Covers:
 *  - pending marker + successful delete clears `evidenceRetryPending` & `evidenceFailure`
 *    and is idempotent on re-run (no double-delete, no counter corruption)
 *  - storage failure keeps `evidenceRetryPending: true`, increments `evidenceRetryAttempts`,
 *    and fails closed (`evidenceErased: false`, `complete: false`)
 *  - exhausted attempts surface exactly one `high`-severity snapshot via
 *    `captureErrorSnapshot`, stop retrying, and keep `evidenceErased: false`
 *  - unrelated ledger docs and other customers' Storage objects stay untouched
 *  - batch bound (`limit`, default 50) + oldest-first rotation by `lastRunAt`
 *  - scheduler registration in `src/index.ts` (`* /30 * * * *`) & composite index in
 *    `firestore.indexes.json`
 */

const { store, objects, control, storageCalls, mockDb, bucket, snapshotCalls } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const objects = new Map<string, string>();
  const storageCalls: Array<{ prefix: string; force: boolean }> = [];
  const snapshotCalls: Array<any> = [];
  const control = {
    mode: "ok" as "ok" | "throw" | "bucket_missing" | "no_storage",
    tickTs: 1_000,
    // Fires once, on the first transactional read of a tick. Lets a test
    // rewrite a ledger row between the batch query and the worker's fresh
    // transactional re-read (a concurrent writer / stale-field scenario).
    onTransactionRead: null as null | (() => void),
  };
  const BUCKET_NAME = "demo-burgonomics-storage-rules.firebasestorage.app";

  const bucket = {
    name: BUCKET_NAME,
    deleteFiles: async (opts: { prefix?: string; force?: boolean } = {}) => {
      if (control.mode === "no_storage") {
        throw new Error("unreachable");
      }
      storageCalls.push({ prefix: opts.prefix ?? "", force: !!opts.force });
      if (control.mode === "throw") {
        throw Object.assign(new Error("transient storage failure"), { code: 503 });
      }
      if (control.mode === "bucket_missing") {
        throw Object.assign(new Error("The specified bucket does not exist."), { code: 404 });
      }
      const prefix = opts.prefix ?? "";
      const removed: Array<{ name: string }> = [];
      for (const name of [...objects.keys()]) {
        if (name.startsWith(prefix)) {
          objects.delete(name);
          removed.push({ name });
        }
      }
      return [removed];
    },
  };

  function resolveServerTimestamp(val: any): any {
    if (val === "MOCK_SERVER_TS") {
      control.tickTs += 1;
      return control.tickTs;
    }
    return val;
  }

  function applySet(path: string, data: Record<string, any>, merge: boolean) {
    const next = merge && store.get(path) ? { ...store.get(path) } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "MOCK_DELETE") delete next[key];
      else next[key] = resolveServerTimestamp(value);
    }
    store.set(path, next);
  }

  function docRef(path: string) {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => ({
        exists: store.has(path),
        data: () => store.get(path),
      }),
      data: () => store.get(path),
      set: async (data: any, options?: any) => applySet(path, data, !!options?.merge),
      update: async (data: any) => applySet(path, data, true),
      delete: async () => {
        store.delete(path);
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
      listCollections: async () => [],
    };
    ref.ref = ref;
    return ref;
  }

  function collectionRef(
    name: string,
    filters: Array<[string, string, any]> = [],
    orderField?: string,
    orderDir: "asc" | "desc" = "asc",
    limitCount?: number
  ) {
    const api: any = {
      doc: (id: string) => docRef(`${name}/${id}`),
      where: (field: string, op: string, value: any) =>
        collectionRef(name, [...filters, [field, op, value]], orderField, orderDir, limitCount),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        collectionRef(name, filters, field, dir, limitCount),
      limit: (n: number) =>
        collectionRef(name, filters, orderField, orderDir, n),
      get: async () => {
        let matched = [...store.keys()]
          .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
          .filter((p) => {
            const data = store.get(p);
            return filters.every(([field, op, value]) => {
              const current = data?.[field];
              if (op === "==") return current === value;
              if (op === "array-contains") return Array.isArray(current) && current.includes(value);
              return false;
            });
          });

        if (orderField) {
          // Real Firestore excludes docs missing the orderBy field.
          matched = matched
            .filter((p) => store.get(p)?.[orderField] !== undefined)
            .sort((a, b) => {
              const va = store.get(a)?.[orderField];
              const vb = store.get(b)?.[orderField];
              const cmp = va < vb ? -1 : va > vb ? 1 : 0;
              return orderDir === "desc" ? -cmp : cmp;
            });
        }

        if (typeof limitCount === "number") {
          matched = matched.slice(0, limitCount);
        }

        const docs = matched.map((p) => docRef(p));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return api;
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => {
          if (control.onTransactionRead) {
            const hook = control.onTransactionRead;
            control.onTransactionRead = null;
            hook();
          }
          return ref.get();
        },
        set: (ref: any, data: any, options?: any) => {
          writes.push(() => applySet(ref.path, data, !!options?.merge));
        },
        update: (ref: any, data: any) => {
          writes.push(() => applySet(ref.path, data, true));
        },
      };
      const result = await fn(tx);
      for (const write of writes) write();
      return result;
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => store.delete(ref.path)),
        set: (ref: any, data: any, options?: any) => {
          ops.push(() => applySet(ref.path, data, !!options?.merge));
        },
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    recursiveDelete: async (ref: any) => {
      for (const p of [...store.keys()]) {
        if (p === ref.path || p.startsWith(`${ref.path}/`)) store.delete(p);
      }
    },
  };

  return { store, objects, control, storageCalls, mockDb, bucket, snapshotCalls };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("../src/core/errors", async () => {
  const actual = await vi.importActual<typeof import("../src/core/errors")>("../src/core/errors");
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      snapshotCalls.push({ snapshot, opts });
      return actual.captureErrorSnapshot(snapshot, opts);
    }),
  };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "MOCK_DELETE",
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn = vi.fn(() => ({
    bucket: (name?: string) => ({ ...bucket, name: name || bucket.name }),
  }));
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
      messaging: vi.fn(() => ({})),
      storage: storageFn,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
    messaging: vi.fn(() => ({})),
    storage: storageFn,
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
  ANONYMISATION_LEDGER,
  anonymiseAndAuditDeletedUser,
} from "../src/modules/auth/accountAnonymisation";
import {
  EVIDENCE_RETRY_BATCH_LIMIT,
  EVIDENCE_RETRY_MAX_ATTEMPTS,
  retryPendingEvidenceErasuresWorker,
} from "../src/modules/auth/triggers";
import { captureErrorSnapshot } from "../src/core/errors";
import { resetEvidenceBucketCache } from "../src/modules/tickets/evidenceUrls";

const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";
const UID_PENDING = "u_retry_pending_1";
const UID_OTHER = "u_unrelated_2";
const WITH_IDENTIFIERS = {
  identifiers: { email: "retry@example.com", phone: "+919800000002" },
};

function evidenceObject(uid: string, name = "photo.jpg"): string {
  return `support-evidence/${uid}/tkt_1/1700000000000_${name}`;
}

function seedPendingLedger(uid: string, overrides: Record<string, any> = {}): void {
  store.set(`${ANONYMISATION_LEDGER}/${uid}`, {
    uid,
    complete: false,
    completedAt: null,
    lastRunAt: 500,
    evidenceErased: false,
    evidenceFailure: "failed",
    evidenceFiles: 0,
    evidenceRetryPending: true,
    failed: 1,
    remaining: 0,
    ...overrides,
  });
}

beforeEach(() => {
  process.env.FIREBASE_STORAGE_BUCKET = BUCKET;
  resetEvidenceBucketCache();
  store.clear();
  objects.clear();
  storageCalls.length = 0;
  snapshotCalls.length = 0;
  control.mode = "ok";
  control.tickTs = 1_000;
  control.onTransactionRead = null;
});

afterEach(() => {
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
});

describe("retryPendingEvidenceErasuresWorker", () => {
  it("deletes Storage evidence for a pending marker, clears flags, and is idempotent on re-run", async () => {
    // 1. Simulate initial deletion failure leaving evidenceRetryPending: true
    control.mode = "throw";
    objects.set(evidenceObject(UID_PENDING, "a.jpg"), "bytes-a");
    objects.set(evidenceObject(UID_PENDING, "b.jpg"), "bytes-b");
    objects.set(evidenceObject(UID_OTHER, "keep.jpg"), "bytes-other");
    store.set(`${ANONYMISATION_LEDGER}/${UID_OTHER}`, {
      uid: UID_OTHER,
      complete: true,
      completedAt: 100,
      lastRunAt: 100,
      evidenceErased: true,
      evidenceFailure: null,
      evidenceFiles: 1,
      evidenceRetryPending: false,
      failed: 0,
      remaining: 0,
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await anonymiseAndAuditDeletedUser(UID_PENDING, WITH_IDENTIFIERS);
    warn.mockRestore();

    const beforeRetry = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(beforeRetry).toMatchObject({
      evidenceRetryPending: true,
      evidenceErased: false,
      complete: false,
      failed: 1,
    });

    // 2. Storage recovers; worker runs and clears the pending marker
    control.mode = "ok";
    storageCalls.length = 0;

    const first = await retryPendingEvidenceErasuresWorker();
    expect(first).toEqual({
      scanned: 1,
      erased: 1,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      failed: 0,
    });

    expect([...objects.keys()]).toEqual([evidenceObject(UID_OTHER, "keep.jpg")]);
    expect(storageCalls).toEqual([{ prefix: `support-evidence/${UID_PENDING}/`, force: true }]);

    const afterRetry = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(afterRetry).toMatchObject({
      uid: UID_PENDING,
      evidenceRetryPending: false,
      evidenceRetryExhausted: false,
      evidenceErased: true,
      evidenceFailure: null,
      evidenceFiles: 2,
      evidenceRetryAttempts: 1,
      failed: 0,
      complete: true,
    });
    expect(afterRetry.completedAt).toBeTruthy();

    // Unrelated doc untouched
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID_OTHER}`)).toEqual({
      uid: UID_OTHER,
      complete: true,
      completedAt: 100,
      lastRunAt: 100,
      evidenceErased: true,
      evidenceFailure: null,
      evidenceFiles: 1,
      evidenceRetryPending: false,
      failed: 0,
      remaining: 0,
    });

    // 3. Re-running is idempotent: no double-delete, no counter changes
    storageCalls.length = 0;
    const second = await retryPendingEvidenceErasuresWorker();
    expect(second).toEqual({
      scanned: 0,
      erased: 0,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(storageCalls).toEqual([]);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`).evidenceFiles).toBe(2);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`).evidenceRetryAttempts).toBe(1);
    // The evidence retry itself must not alert. A sensitive-action audit
    // write may alert (auditLog now pages on failure); that is a separate lane.
    const nonAudit = snapshotCalls.filter(
      (s) => !/audit/i.test(String(s?.snapshot?.message ?? ""))
    );
    expect(nonAudit).toHaveLength(0);
  });

  it("keeps complete:false when another anonymisation failure remains after evidence succeeds", async () => {
    seedPendingLedger(UID_PENDING, { failed: 2, remaining: 0 });
    objects.set(evidenceObject(UID_PENDING), "bytes");

    const stats = await retryPendingEvidenceErasuresWorker();
    expect(stats.erased).toBe(1);

    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(ledger).toMatchObject({
      evidenceRetryPending: false,
      evidenceErased: true,
      evidenceFailure: null,
      failed: 1,
      complete: false,
    });
  });

  it("keeps evidenceRetryPending:true, increments attempts, and fails closed on Storage errors", async () => {
    seedPendingLedger(UID_PENDING);
    objects.set(evidenceObject(UID_PENDING), "bytes");
    control.mode = "bucket_missing";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const run1 = await retryPendingEvidenceErasuresWorker();
    expect(run1).toEqual({
      scanned: 1,
      erased: 0,
      retried: 1,
      exhausted: 0,
      skipped: 0,
      failed: 0,
    });

    const afterRun1 = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(afterRun1).toMatchObject({
      evidenceRetryPending: true,
      evidenceErased: false,
      complete: false,
      evidenceFailure: "bucket_missing",
      evidenceRetryAttempts: 1,
      evidenceRetryLastErrorCode: "404",
    });

    control.mode = "throw";
    const run2 = await retryPendingEvidenceErasuresWorker();
    expect(run2.retried).toBe(1);

    const afterRun2 = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(afterRun2).toMatchObject({
      evidenceRetryPending: true,
      evidenceErased: false,
      complete: false,
      evidenceFailure: "failed",
      evidenceRetryAttempts: 2,
      evidenceRetryLastErrorCode: "503",
    });

    expect(snapshotCalls).toHaveLength(0);
    expect([...objects.keys()]).toEqual([evidenceObject(UID_PENDING)]);
    warn.mockRestore();
  });

  it("emits exactly one high-severity error snapshot on exhausted attempts and stops retrying", async () => {
    seedPendingLedger(UID_PENDING);
    objects.set(evidenceObject(UID_PENDING), "bytes");
    control.mode = "throw";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (let i = 1; i < EVIDENCE_RETRY_MAX_ATTEMPTS; i += 1) {
      const res = await retryPendingEvidenceErasuresWorker();
      expect(res.retried).toBe(1);
      expect(res.exhausted).toBe(0);
    }
    expect(snapshotCalls).toHaveLength(0);

    // Final allowed attempt fails -> exhausts and surfaces ONE high snapshot
    const exhaustedRun = await retryPendingEvidenceErasuresWorker();
    expect(exhaustedRun).toEqual({
      scanned: 1,
      erased: 0,
      retried: 0,
      exhausted: 1,
      skipped: 0,
      failed: 0,
    });

    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0].snapshot).toMatchObject({
      source: "auth",
      severity: "high",
      customerId: UID_PENDING,
    });
    expect(snapshotCalls[0].opts).toEqual({
      snapshotId: `evidence_erasure_exhausted_${UID_PENDING}`,
    });
    const persistedSnapshot = store.get(
      `dev_error_snapshots/evidence_erasure_exhausted_${UID_PENDING}`
    );
    expect(persistedSnapshot).toMatchObject({
      source: "auth",
      severity: "high",
      id: `evidence_erasure_exhausted_${UID_PENDING}`,
    });

    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(ledger).toMatchObject({
      evidenceRetryPending: false,
      evidenceRetryExhausted: true,
      evidenceErased: false,
      complete: false,
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS,
      evidenceRetrySnapshotId: `evidence_erasure_exhausted_${UID_PENDING}`,
    });

    // Subsequent runs do NOT retry and do NOT emit a second snapshot
    storageCalls.length = 0;
    const afterExhaustion = await retryPendingEvidenceErasuresWorker();
    expect(afterExhaustion).toEqual({
      scanned: 0,
      erased: 0,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(storageCalls).toEqual([]);
    expect(snapshotCalls).toHaveLength(1);
    warn.mockRestore();
  });

  it("SECURITY: derives the Storage prefix from the ledger doc id and refuses a divergent uid field", async () => {
    // `account_pii_anonymisation/{uid}` is written via `.doc(uid)`, so the
    // document id is canonical. The `uid` FIELD is denormalised and mutable; a
    // stale/divergent value must never point the erasure at another customer.
    const DOC_ID = "user-A";
    const FOREIGN_UID = "user-B";
    const seeded = {
      uid: FOREIGN_UID,
      complete: false,
      completedAt: null,
      lastRunAt: 500,
      evidenceErased: false,
      evidenceFailure: "failed",
      evidenceFiles: 0,
      evidenceRetryPending: true,
      failed: 1,
      remaining: 0,
    };
    store.set(`${ANONYMISATION_LEDGER}/${DOC_ID}`, { ...seeded });
    objects.set(evidenceObject(FOREIGN_UID, "victim.jpg"), "victim-bytes");
    objects.set(evidenceObject(DOC_ID, "own.jpg"), "own-bytes");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stats = await retryPendingEvidenceErasuresWorker();
    warn.mockRestore();

    expect(stats).toEqual({
      scanned: 1,
      erased: 0,
      retried: 0,
      exhausted: 0,
      skipped: 1,
      failed: 0,
    });
    // No prefix was touched at all — not the divergent one, not the doc id's.
    expect(storageCalls).toEqual([]);
    expect([...objects.keys()].sort()).toEqual(
      [evidenceObject(FOREIGN_UID, "victim.jpg"), evidenceObject(DOC_ID, "own.jpg")].sort()
    );
    // Flags: the row is handed to manual reconciliation and rotated behind
    // newer work. Leaving `evidenceRetryPending` set pinned it at the head of
    // the oldest-first window forever, starving every retry behind it.
    const after = store.get(`${ANONYMISATION_LEDGER}/${DOC_ID}`);
    expect(after.evidenceRetryPending).toBe(false);
    expect(after.requiresManualReconciliation).toBe(true);
    expect(after.evidenceRetryLastErrorCode).toBe("divergent_uid");
    expect(after.evidenceErased).toBe(false);
    expect(snapshotCalls).toHaveLength(0);
  });

  it("re-reads the ledger under a transaction and refuses to delete when the uid field diverges mid-tick", async () => {
    const DOC_ID = "user-C";
    const FOREIGN_UID = "user-D";
    seedPendingLedger(DOC_ID, { lastRunAt: 500 });
    objects.set(evidenceObject(DOC_ID, "own.jpg"), "own-bytes");
    objects.set(evidenceObject(FOREIGN_UID, "victim.jpg"), "victim-bytes");

    // Simulate a concurrent writer: the batch query saw uid === user-C, but by
    // the time the worker re-reads the row before deleting, it says user-D.
    control.onTransactionRead = () => {
      const current = store.get(`${ANONYMISATION_LEDGER}/${DOC_ID}`);
      store.set(`${ANONYMISATION_LEDGER}/${DOC_ID}`, { ...current, uid: FOREIGN_UID });
    };

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stats = await retryPendingEvidenceErasuresWorker();
    warn.mockRestore();

    expect(stats.scanned).toBe(1);
    expect(stats.erased).toBe(0);
    expect(stats.skipped).toBe(1);
    expect(stats.failed).toBe(0);
    // The delete must not have run against EITHER uid.
    expect(storageCalls).toEqual([]);
    expect(objects.has(evidenceObject(DOC_ID, "own.jpg"))).toBe(true);
    expect(objects.has(evidenceObject(FOREIGN_UID, "victim.jpg"))).toBe(true);
    expect(store.get(`${ANONYMISATION_LEDGER}/${DOC_ID}`).evidenceRetryPending).toBe(true);
  });

  it("keeps an exhausted row retryable when the alert fails, then emits exactly one snapshot and latches", async () => {
    seedPendingLedger(UID_PENDING, {
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS - 1,
    });
    objects.set(evidenceObject(UID_PENDING), "bytes");
    control.mode = "throw";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // The alert lane is down for the first exhaustion attempt.
    vi.mocked(captureErrorSnapshot).mockRejectedValueOnce(
      new Error("developer alert transport unavailable")
    );

    const firstRun = await retryPendingEvidenceErasuresWorker();
    expect(firstRun).toEqual({
      scanned: 1,
      erased: 0,
      retried: 0,
      // The alert did not land, so NOTHING was latched: the run is counted as
      // skipped, not exhausted, and the row stays in the retry query.
      exhausted: 0,
      skipped: 1,
      failed: 0,
    });
    expect(snapshotCalls).toHaveLength(0);

    // No snapshot was delivered, so NOTHING may be latched and the row must
    // stay in the retry query — otherwise it leaves forever un-alerted.
    const afterFailedAlert = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(afterFailedAlert).toMatchObject({
      evidenceRetryPending: true,
      evidenceRetryExhausted: false,
      evidenceErased: false,
      complete: false,
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS,
    });
    expect(afterFailedAlert.evidenceRetrySnapshotId).toBeUndefined();
    expect(afterFailedAlert.evidenceRetryExhaustedAt).toBeUndefined();

    // Alert lane restored: the same row is picked up again and alerts once.
    const secondRun = await retryPendingEvidenceErasuresWorker();
    expect(secondRun).toEqual({
      scanned: 1,
      erased: 0,
      retried: 0,
      exhausted: 1,
      skipped: 0,
      failed: 0,
    });
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0].opts).toEqual({
      snapshotId: `evidence_erasure_exhausted_${UID_PENDING}`,
    });
    expect(
      store.get(`dev_error_snapshots/evidence_erasure_exhausted_${UID_PENDING}`)
    ).toMatchObject({ severity: "high", source: "auth" });

    const latched = store.get(`${ANONYMISATION_LEDGER}/${UID_PENDING}`);
    expect(latched).toMatchObject({
      evidenceRetryPending: false,
      evidenceRetryExhausted: true,
      evidenceErased: false,
      complete: false,
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS,
      evidenceRetrySnapshotId: `evidence_erasure_exhausted_${UID_PENDING}`,
    });
    expect(latched.evidenceRetryExhaustedAt).toBeTruthy();

    // Exactly one snapshot in total: a third tick has no row to alert on.
    const thirdRun = await retryPendingEvidenceErasuresWorker();
    expect(thirdRun).toEqual({
      scanned: 0,
      erased: 0,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(snapshotCalls).toHaveLength(1);
    warn.mockRestore();
  });

  it("heals an already-erased pending row into a self-consistent terminal state without touching Storage", async () => {
    seedPendingLedger("u_heal_erased", {
      evidenceErased: true,
      evidenceRetryPending: true,
      failed: 1,
      remaining: 0,
      complete: false,
      completedAt: null,
      evidenceFiles: 1,
    });
    objects.set(evidenceObject("u_heal_erased"), "already-gone-bytes");

    const stats = await retryPendingEvidenceErasuresWorker();
    expect(stats).toEqual({
      scanned: 1,
      erased: 0,
      retried: 0,
      exhausted: 0,
      skipped: 1,
      failed: 0,
    });
    expect(storageCalls).toEqual([]);
    expect(snapshotCalls).toHaveLength(0);
    expect(objects.has(evidenceObject("u_heal_erased"))).toBe(true);

    const healed = store.get(`${ANONYMISATION_LEDGER}/u_heal_erased`);
    expect(healed).toMatchObject({
      evidenceRetryPending: false,
      evidenceErased: true,
      evidenceRetryExhausted: false,
      evidenceFailure: null,
      failed: 0,
      complete: true,
    });
    expect(healed.completedAt).toBeTruthy();
  });

  it("keeps an already-exhausted pending row fail-closed and consistent, without re-alerting", async () => {
    seedPendingLedger("u_heal_exhausted", {
      evidenceErased: false,
      evidenceRetryPending: true,
      evidenceRetryExhausted: true,
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS,
      failed: 1,
      remaining: 0,
      complete: false,
      completedAt: null,
    });
    objects.set(evidenceObject("u_heal_exhausted"), "still-there-bytes");

    const stats = await retryPendingEvidenceErasuresWorker();
    expect(stats.skipped).toBe(1);
    expect(storageCalls).toEqual([]);
    expect(snapshotCalls).toHaveLength(0);

    const healed = store.get(`${ANONYMISATION_LEDGER}/u_heal_exhausted`);
    expect(healed).toMatchObject({
      evidenceRetryPending: false,
      evidenceRetryExhausted: true,
      evidenceErased: false,
      complete: false,
      failed: 1,
    });
    expect(healed.completedAt).toBeNull();
  });

  it("bounds work per run (default 50) and rotates oldest-first without starving later docs", async () => {
    expect(EVIDENCE_RETRY_BATCH_LIMIT).toBe(50);

    for (let i = 1; i <= 55; i += 1) {
      const uid = `u_batch_${String(i).padStart(2, "0")}`;
      seedPendingLedger(uid, { lastRunAt: i });
      objects.set(evidenceObject(uid), `bytes-${i}`);
    }

    const tick1 = await retryPendingEvidenceErasuresWorker();
    expect(tick1.scanned).toBe(50);
    expect(tick1.erased).toBe(50);

    const tick2 = await retryPendingEvidenceErasuresWorker();
    expect(tick2.scanned).toBe(5);
    expect(tick2.erased).toBe(5);

    expect(objects.size).toBe(0);

    // Also verify failing docs rotate via lastRunAt instead of starving tail docs
    for (let i = 1; i <= 3; i += 1) {
      seedPendingLedger(`u_rotate_${i}`, { lastRunAt: i * 10 });
    }
    control.mode = "throw";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cap1 = await retryPendingEvidenceErasuresWorker({ limit: 2 });
    expect(cap1.scanned).toBe(2);
    expect(cap1.retried).toBe(2);
    expect(store.get(`${ANONYMISATION_LEDGER}/u_rotate_1`).evidenceRetryAttempts).toBe(1);
    expect(store.get(`${ANONYMISATION_LEDGER}/u_rotate_2`).evidenceRetryAttempts).toBe(1);
    expect(store.get(`${ANONYMISATION_LEDGER}/u_rotate_3`).evidenceRetryAttempts).toBeUndefined();

    // Next tick picks up u_rotate_3 first because its lastRunAt (30) is older than tick 1 writes (>1000)
    const cap2 = await retryPendingEvidenceErasuresWorker({ limit: 1 });
    expect(cap2.scanned).toBe(1);
    expect(store.get(`${ANONYMISATION_LEDGER}/u_rotate_3`).evidenceRetryAttempts).toBe(1);
    warn.mockRestore();
  });

  it("leaves unrelated docs untouched and skips non-pending/already-exhausted rows", async () => {
    seedPendingLedger("u_done", {
      evidenceRetryPending: false,
      evidenceErased: true,
      complete: true,
      evidenceFailure: null,
      failed: 0,
      lastRunAt: 10,
    });
    seedPendingLedger("u_already_exhausted", {
      evidenceRetryPending: false,
      evidenceRetryExhausted: true,
      evidenceErased: false,
      evidenceRetryAttempts: 5,
      evidenceRetrySnapshotId: "evidence_erasure_exhausted_u_already_exhausted",
      lastRunAt: 20,
    });
    objects.set(evidenceObject("u_done"), "done-bytes");
    objects.set(evidenceObject("u_already_exhausted"), "exhausted-bytes");

    const stats = await retryPendingEvidenceErasuresWorker();
    expect(stats).toEqual({
      scanned: 0,
      erased: 0,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(storageCalls).toEqual([]);
    expect(snapshotCalls).toHaveLength(0);
    expect(objects.has(evidenceObject("u_done"))).toBe(true);
    expect(objects.has(evidenceObject("u_already_exhausted"))).toBe(true);
  });
});

describe("evidence erasure retry scheduler & Firestore index contract", () => {
  it("registers retryPendingEvidenceErasures on a 30-minute v2 onSchedule in src/index.ts", () => {
    const indexSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(
      /\r\n/g,
      "\n"
    );
    const anchor = "export const retryPendingEvidenceErasures = onSchedule(";
    const start = indexSrc.indexOf(anchor);
    expect(start).toBeGreaterThan(-1);

    const open = indexSrc.indexOf("{", start);
    let depth = 0;
    let optionsBlock = "";
    for (let i = open; i < indexSrc.length; i += 1) {
      if (indexSrc[i] === "{") depth += 1;
      else if (indexSrc[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          optionsBlock = indexSrc.slice(open, i + 1);
          break;
        }
      }
    }
    expect(optionsBlock).toContain('schedule: "*/30 * * * *"');
    expect(optionsBlock).toContain("region: REGION");
    expect(optionsBlock).toContain('timeZone: "Asia/Kolkata"');
    expect(optionsBlock).toMatch(/timeoutSeconds:\s*300/);

    const nextExport = indexSrc.indexOf("\nexport ", start + anchor.length);
    const fnBlock = nextExport === -1 ? indexSrc.slice(start) : indexSrc.slice(start, nextExport);
    expect(fnBlock).toContain('withSchedulerLock(');
    expect(fnBlock).toContain('"retry-pending-evidence-erasures"');
    expect(fnBlock).toContain("retryPendingEvidenceErasuresWorker()");
  });

  it("declares the (evidenceRetryPending ASC, lastRunAt ASC) index in firestore.indexes.json", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(__dirname, "../../firestore.indexes.json"), "utf8")
    );
    const match = (manifest.indexes || []).find(
      (idx: any) =>
        idx.collectionGroup === "account_pii_anonymisation" &&
        idx.queryScope === "COLLECTION" &&
        Array.isArray(idx.fields) &&
        idx.fields.length === 2 &&
        idx.fields[0].fieldPath === "evidenceRetryPending" &&
        idx.fields[0].order === "ASCENDING" &&
        idx.fields[1].fieldPath === "lastRunAt" &&
        idx.fields[1].order === "ASCENDING"
    );
    expect(match).toBeDefined();
  });
});
