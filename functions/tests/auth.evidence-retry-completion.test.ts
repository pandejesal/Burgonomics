import { describe, it, expect, vi, beforeEach } from "vitest";

const { store, objects, mockDb, bucket } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const objects = new Map<string, string>();
  const BUCKET_NAME = "test-bucket";
  const bucket = {
    name: BUCKET_NAME,
    deleteFiles: async (opts: { prefix?: string } = {}) => {
      const prefix = opts.prefix ?? "";
      const removed: Array<{ name: string }> = [];
      for (const name of [...objects.keys()]) {
        if (name.startsWith(prefix)) { objects.delete(name); removed.push({ name }); }
      }
      return [removed];
    },
  };
  function applySet(path: string, data: Record<string, any>, merge: boolean) {
    const next = merge && store.get(path) ? { ...store.get(path) } : {};
    for (const [k, v] of Object.entries(data)) {
      if (v === "MOCK_DELETE") delete next[k];
      else next[k] = v === "MOCK_SERVER_TS" ? 2000 : v;
    }
    store.set(path, next);
  }
  function docRef(path: string) {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      data: () => store.get(path),
      set: async (data: any, o?: any) => applySet(path, data, !!o?.merge),
      collection: (n: string) => collectionRef(`${path}/${n}`),
      listCollections: async () => [],
    };
    ref.ref = ref;
    return ref;
  }
  function collectionRef(name: string, filters: Array<[string, string, any]> = [], orderField?: string, limitCount?: number) {
    const api: any = {
      doc: (id: string) => docRef(`${name}/${id}`),
      where: (f: string, op: string, v: any) => collectionRef(name, [...filters, [f, op, v]], orderField, limitCount),
      orderBy: (f: string) => collectionRef(name, filters, f, limitCount),
      limit: (n: number) => collectionRef(name, filters, orderField, n),
      get: async () => {
        let matched = [...store.keys()]
          .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
          .filter((p) => filters.every(([f, op, v]) => (op === "==" ? store.get(p)?.[f] === v : false)));
        if (orderField) matched = matched.filter((p) => store.get(p)?.[orderField] !== undefined)
          .sort((a, b) => { const va = store.get(a)?.[orderField], vb = store.get(b)?.[orderField]; return va < vb ? -1 : va > vb ? 1 : 0; });
        if (typeof limitCount === "number") matched = matched.slice(0, limitCount);
        return { docs: matched.map((p) => docRef(p)), empty: matched.length === 0, size: matched.length };
      },
    };
    return api;
  }
  const mockDb: any = {
    collection: (n: string) => collectionRef(n),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const writes: Array<() => void> = [];
      const tx = { get: async (ref: any) => ref.get(), set: (ref: any, d: any, o?: any) => writes.push(() => applySet(ref.path, d, !!o?.merge)) };
      const r = await fn(tx);
      for (const w of writes) w();
      return r;
    },
    batch: () => ({ delete: () => {}, set: () => {}, commit: async () => {} }),
  };
  return { store, objects, mockDb, bucket };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb, auth: { revokeRefreshTokens: vi.fn(async () => {}) } }));
vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: vi.fn(async () => {}) }));
vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_SERVER_TS", delete: () => "MOCK_DELETE" };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue; firestoreFn.FieldPath = FieldPath;
  const storageFn = vi.fn(() => ({ bucket: (_n?: string) => bucket }));
  return { default: { firestore: firestoreFn, auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })), messaging: vi.fn(() => ({})), storage: storageFn, initializeApp: vi.fn(), apps: [] }, firestore: firestoreFn, FieldValue, FieldPath, storage: storageFn };
});
async function __adminModules() { const { moduleMocks } = await import("./helpers/firebaseAdminMock"); return moduleMocks(await import("firebase-admin")); }
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

import { ANONYMISATION_LEDGER } from "../src/modules/auth/accountAnonymisation";
import { retryPendingEvidenceErasuresWorker } from "../src/modules/auth/triggers";

const UID = "u_retry_complete";
function seed(overrides: Record<string, any> = {}) {
  store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
    uid: UID, complete: false, completedAt: null, lastRunAt: 500,
    evidenceErased: false, evidenceFailure: "failed", evidenceFiles: 0,
    evidenceRetryPending: true, failed: 1, remaining: 0,
    identifiers: { email: "retry@example.com", phone: "+919800000002" },
    incompleteScopes: ["evidence"], completedScopes: ["orders"],
    ...overrides,
  });
  objects.set(`support-evidence/${UID}/tkt_1/photo.jpg`, "bytes");
}
beforeEach(() => { store.clear(); objects.clear(); });

describe("evidence retry completion reconciliation", () => {
  it("on nextComplete deletes identifiers and moves evidence incomplete->completed", async () => {
    seed();
    const stats = await retryPendingEvidenceErasuresWorker({ bucketName: "test-bucket" });
    expect(stats.erased).toBe(1);
    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledger.complete).toBe(true);
    expect(ledger.completedAt).toBeTruthy();
    expect(ledger.identifiers).toBeUndefined();
    expect("identifiers" in ledger).toBe(false);
    expect(ledger.incompleteScopes).toEqual([]);
    expect(ledger.completedScopes).toEqual(["orders", "evidence"]);
  });

  it("keeps identifiers and scope arrays when another failure remains", async () => {
    seed({ failed: 2 });
    const stats = await retryPendingEvidenceErasuresWorker({ bucketName: "test-bucket" });
    expect(stats.erased).toBe(1);
    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledger.complete).toBe(false);
    expect(ledger.identifiers).toEqual({ email: "retry@example.com", phone: "+919800000002" });
    expect(ledger.incompleteScopes).toEqual(["evidence"]);
    expect(ledger.completedScopes).toEqual(["orders"]);
  });
});
