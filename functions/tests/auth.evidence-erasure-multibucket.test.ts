import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Contract fix (3): erasure must reach EVERY admitted evidence bucket.
 *
 * `evidenceUrls` admits attachments from up to 3 resolved buckets (explicit
 * env override, else the Admin default + conventional names), but
 * `deleteEvidenceForUser` deleted `primaryEvidenceBucket()` only and reported
 * success. A photo in a secondary admitted bucket survived erasure with a
 * live download token — a GDPR erasure that leaves the most exposed copy
 * behind.
 *
 * These tests drive the real writer against an in-memory Firestore fake and a
 * PER-BUCKET in-memory object store, so assertions are about what was
 * actually deleted from each bucket. The Firestore fake mirrors
 * auth.evidence-erasure.test.ts; only the Storage boundary is multi-bucket.
 */

const { store, objectsByBucket, storageCalls, control, mockDb, makeBucket, PRIMARY } =
  vi.hoisted(() => {
    const store = new Map<string, any>();
    /** Object store per bucket, keyed by the full Storage object name. */
    const objectsByBucket = new Map<string, Map<string, string>>();
    const storageCalls: Array<{ bucket: string; prefix: string; force: boolean }> = [];
    const control = {
      /** Bucket whose deleteFiles throws; null means every bucket succeeds. */
      failBucket: null as string | null,
      /** Error code the failing bucket throws (404 -> bucket_missing). */
      failCode: 500 as number,
    };
    const PRIMARY = "unit-primary-bucket";

    const objectsIn = (bucket: string): Map<string, string> => {
      let objects = objectsByBucket.get(bucket);
      if (!objects) {
        objects = new Map<string, string>();
        objectsByBucket.set(bucket, objects);
      }
      return objects;
    };

    function makeBucket(bucketName: string) {
      return {
        name: bucketName,
        deleteFiles: async (opts: { prefix?: string; force?: boolean } = {}) => {
          storageCalls.push({ bucket: bucketName, prefix: opts.prefix ?? "", force: !!opts.force });
          if (control.failBucket === bucketName) {
            const message =
              control.failCode === 404
                ? "The specified bucket does not exist."
                : "transient storage failure";
            throw Object.assign(new Error(message), { code: control.failCode });
          }
          const prefix = opts.prefix ?? "";
          const objects = objectsIn(bucketName);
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
    }

    const filtersMatch = (data: any, filters: Array<[string, string, any]>) =>
      filters.every(([field, op, value]) => {
        const current = data?.[field];
        if (op === "==") return current === value;
        if (op === "array-contains") return Array.isArray(current) && current.includes(value);
        return false;
      });

    function applySet(path: string, data: Record<string, any>, merge: boolean) {
      const next = merge && store.get(path) ? { ...store.get(path) } : {};
      for (const [key, value] of Object.entries(data)) {
        if (value === "MOCK_DELETE") delete next[key];
        else next[key] = value;
      }
      store.set(path, next);
    }

    function docRef(path: string) {
      const ref: any = {
        path,
        id: path.split("/").pop() as string,
        get: async () => ({
          exists: Object.prototype.hasOwnProperty.call(store, path),
          data: () => store.get(path),
        }),
        data: () => store.get(path),
        set: async (data: any, options?: any) => applySet(path, data, !!options?.merge),
        update: async (data: any) => applySet(path, data, true),
        delete: async () => {
          store.delete(path);
        },
        collection: (name: string) => collectionRef(`${path}/${name}`, []),
        listCollections: async () => [],
      };
      ref.ref = ref;
      return ref;
    }

    function collectionRef(name: string, filters: Array<[string, string, any]>) {
      const api: any = {
        doc: (id: string) => docRef(`${name}/${id}`),
        add: async (data: any) => {
          const id = `auto_${store.size + 1}`;
          store.set(`${name}/${id}`, data);
          return { id };
        },
        where: (field: string, op: string, value: any) =>
          collectionRef(name, [...filters, [field, op, value]]),
        orderBy: () => api,
        startAfter: () => api,
        limit: () => api,
        get: async () => {
          const docs = [...store.keys()]
            .filter((p) => {
              if (!p.startsWith(`${name}/`)) return false;
              return !p.slice(name.length + 1).includes("/");
            })
            .filter((p) => filtersMatch(store.get(p), filters))
            .map((p) => docRef(p));
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      };
      return api;
    }

    const mockDb: any = {
      collection: (name: string) => collectionRef(name, []),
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

    return { store, objectsByBucket, storageCalls, control, mockDb, makeBucket, PRIMARY };
  });

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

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
    bucket: (name?: string) => makeBucket(name ?? PRIMARY),
  }));
  const appFn = vi.fn(() => ({ options: { storageBucket: PRIMARY } }));
  return {
    default: {
      app: appFn,
      firestore: firestoreFn,
      auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
      messaging: vi.fn(() => ({})),
      storage: storageFn,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    app: appFn,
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
  anonymiseDeletedUserPii,
  anonymiseAndAuditDeletedUser,
  ANONYMISATION_LEDGER,
} from "../src/modules/auth/accountAnonymisation";
import { deleteEvidenceForUser } from "../src/modules/auth/evidenceStorage";
import {
  resetEvidenceBucketCache,
  resolveEvidenceBuckets,
} from "../src/modules/tickets/evidenceUrls";

const UID = "u_evidence_multi_1";
const OTHER_UID = "u_evidence_multi_2";

function evidenceObject(uid: string, name = "photo.jpg"): string {
  return `support-evidence/${uid}/tkt_ev_1/1700000000000_${name}`;
}

function downloadUrl(objectName: string, bucketName: string): string {
  return `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(
    objectName
  )}?alt=media&token=token_${objectName.length}`;
}

/** The buckets erasure admits in this suite (primary + conventional names). */
function admittedBuckets(): string[] {
  return resolveEvidenceBuckets();
}

function seed(): void {
  store.clear();
  objectsByBucket.clear();
  storageCalls.length = 0;
  control.failBucket = null;
  control.failCode = 500;

  const [first, second] = admittedBuckets();
  store.set(`users/${UID}`, { phone: "+919800000001", name: "Ada", role: "customer" });
  store.set(`support_tickets/tkt_ev_1`, {
    customerId: UID,
    customerName: "Ada Lovelace",
    customerPhone: "+919800000001",
    subject: "Cold food",
    description: "The burger was cold",
    status: "open",
    attachments: [downloadUrl(evidenceObject(UID), first), downloadUrl(evidenceObject(UID, "legacy.jpg"), second)],
  });

  const put = (bucket: string, name: string, bytes: string) => {
    let objects = objectsByBucket.get(bucket);
    if (!objects) {
      objects = new Map<string, string>();
      objectsByBucket.set(bucket, objects);
    }
    objects.set(name, bytes);
  };
  put(first, evidenceObject(UID), "user-1-photo-bytes");
  put(second, evidenceObject(UID, "legacy.jpg"), "user-1-legacy-bytes");
  // Another customer's photo in the primary bucket: prefix scoping must hold.
  put(first, evidenceObject(OTHER_UID), "someone-elses-photo");
}

beforeEach(() => {
  // No explicit bucket override: erasure must resolve the full admitted set.
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
  seed();
});

afterEach(() => {
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
});

describe("multi-bucket erasure deletes every admitted bucket", () => {
  it("deletes the user's prefix in BOTH admitted buckets holding evidence", async () => {
    const [first, second] = admittedBuckets();
    expect(admittedBuckets().length).toBeGreaterThan(1);

    const counts = await anonymiseDeletedUserPii(UID);

    expect(counts.evidenceErased).toBe(true);
    expect(counts.evidenceFiles).toBe(2);
    expect(counts.evidenceFailure).toBeNull();

    // Nothing of the user survives in either bucket; the other customer's
    // photo in the primary bucket is untouched (prefix scoping holds).
    for (const bucket of [first, second]) {
      expect([...(objectsByBucket.get(bucket)?.keys() ?? [])]).toEqual(
        bucket === first ? [evidenceObject(OTHER_UID)] : []
      );
    }
    // Every admitted bucket was actually attempted — not just the primary.
    expect(storageCalls.map((call) => call.bucket).sort()).toEqual(
      [...admittedBuckets()].sort()
    );
    expect(counts.failed).toBe(0);
  });

  it("deleteEvidenceForUser reports the full targeted set on success", async () => {
    const result = await deleteEvidenceForUser(UID);
    expect(result).toMatchObject({ ok: true, reason: "deleted", filesDeleted: 2 });
    expect(result.buckets ?? []).toEqual(admittedBuckets());
  });
});

describe("a failing bucket is reported, never swallowed", () => {
  it("does not mark erasure complete when one admitted bucket fails", async () => {
    const [, second] = admittedBuckets();
    control.failBucket = second;

    const counts = await anonymiseDeletedUserPii(UID);

    expect(counts.evidenceErased).toBe(false);
    expect(counts.evidenceFailure).toBe("failed");
    expect(counts.failed).toBeGreaterThan(0);
    // The healthy bucket was still cleaned (best effort), the failed one kept
    // its object, and no run pretends otherwise.
    expect([...(objectsByBucket.get(admittedBuckets()[0])?.keys() ?? [])]).toEqual([
      evidenceObject(OTHER_UID),
    ]);
    expect([...(objectsByBucket.get(second)?.keys() ?? [])]).toContain(
      evidenceObject(UID, "legacy.jpg")
    );
  });

  it("marks the ledger incomplete with evidenceRetryPending on partial failure", async () => {
    const [, second] = admittedBuckets();
    control.failBucket = second;

    await anonymiseAndAuditDeletedUser(UID);

    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledger).toMatchObject({
      uid: UID,
      complete: false,
      evidenceErased: false,
      evidenceRetryPending: true,
    });
  });

  it("skips a speculative admitted bucket that does not exist when another bucket was walked", async () => {
    // A bucket that does not exist cannot hold an object. The admitted set
    // includes the project's conventional legacy names, so a 404 on one of
    // them used to fail every account deletion permanently ("evidence
    // retry pending" for ever) even though nothing survived.
    const [, second] = admittedBuckets();
    control.failBucket = second;
    control.failCode = 404;

    const result = await deleteEvidenceForUser(UID);
    expect(result).toMatchObject({ ok: true, reason: "deleted" });
    expect(result.buckets ?? []).toEqual(admittedBuckets());
    expect([...(objectsByBucket.get(admittedBuckets()[0])?.keys() ?? [])]).toEqual([
      evidenceObject(OTHER_UID),
    ]);
  });

  it("still fails closed when EVERY admitted bucket is missing", async () => {
    // Nothing was proven reachable, so claiming a completed erasure would be a
    // lie: the deployment does not look like any bucket we can name.
    const ghost = "unit-missing-bucket-404";
    control.failBucket = ghost;
    control.failCode = 404;

    const result = await deleteEvidenceForUser(UID, { bucketName: ghost });
    expect(result).toMatchObject({
      ok: false,
      retryable: true,
      reason: "bucket_missing",
      bucket: ghost,
    });
  });
});
