import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Erasure of support-ticket PHOTO EVIDENCE (Cloud Storage).
 *
 * FOUND BY AUDIT: `anonymiseDeletedUserPii` redacted every retained Firestore
 * field but explicitly KEPT `support_tickets.attachments`, and nothing in the
 * backend could delete a Storage object at all (no `admin.storage` usage). So a
 * "GDPR erasure" left the actual photographs in the bucket, where a Firebase
 * download URL — a permanent public bearer credential that security rules do
 * not cover — kept them fetchable by anyone who had ever held the link.
 *
 * These tests drive the real writer (`anonymiseDeletedUserPii` /
 * `anonymiseAndAuditDeletedUser` / `onUserDeletedCleanup`) against an in-memory
 * Firestore fake AND an in-memory object store, so the assertions are about
 * what was actually deleted, not about the shape of a helper.
 */

const { store, objects, control, storageCalls, mockDb, bucket } = vi.hoisted(() => {
  const store = new Map<string, any>();
  /** Object store, keyed by the full Storage object name. */
  const objects = new Map<string, string>();
  const storageCalls: Array<{ prefix: string; force: boolean }> = [];
  const control = {
    /** "ok" | "throw" | "bucket_missing" | "no_storage" */
    mode: "ok" as "ok" | "throw" | "bucket_missing" | "no_storage",
  };
  const BUCKET_NAME = "demo-burgonomics-storage-rules.firebasestorage.app";

  const bucket = {
    name: BUCKET_NAME,
    deleteFiles: async (opts: { prefix?: string; force?: boolean } = {}) => {
      if (control.mode === "no_storage") {
        // Handled by the storage() factory below; never reached.
        throw new Error("unreachable");
      }
      storageCalls.push({ prefix: opts.prefix ?? "", force: !!opts.force });
      if (control.mode === "throw") {
        throw Object.assign(new Error("transient storage failure"), { code: 500 });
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

  return { store, objects, control, storageCalls, mockDb, bucket };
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
  anonymiseDeletedUserPii,
  anonymiseAndAuditDeletedUser,
  ticketAnonymisationPatch,
  ANONYMISATION_LEDGER,
} from "../src/modules/auth/accountAnonymisation";
import { deleteEvidenceForUser } from "../src/modules/auth/evidenceStorage";
import { resetEvidenceBucketCache } from "../src/modules/tickets/evidenceUrls";
import { onUserDeletedCleanup } from "../src/modules/auth/triggers";

const UID = "u_evidence_1";
// Direct calls must carry the identity copies captured before profile erasure;
// fail-closed coverage is intentional, so these suites pass them explicitly.
const WITH_IDENTIFIERS = {
  identifiers: { email: "evidence@example.com", phone: "+919800000001" },
};
const OTHER_UID = "u_evidence_2";
const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";

function evidenceObject(uid: string, name = "photo.jpg"): string {
  return `support-evidence/${uid}/tkt_ev_1/1700000000000_${name}`;
}

function downloadUrl(objectName: string, bucketName = BUCKET): string {
  return `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(
    objectName
  )}?alt=media&token=token_${objectName.length}`;
}

function seed(): void {
  store.clear();
  objects.clear();
  storageCalls.length = 0;
  control.mode = "ok";

  store.set(`users/${UID}`, { phone: "+919800000001", name: "Ada", role: "customer" });
  store.set(`support_tickets/tkt_ev_1`, {
    customerId: UID,
    customerName: "Ada Lovelace",
    customerPhone: "+919800000001",
    subject: "Cold food",
    description: "The burger was cold",
    status: "open",
    attachments: [downloadUrl(evidenceObject(UID))],
  });
  // The same customer's second ticket, already anonymised by an EARLIER version
  // of the module: marked, but still carrying its evidence links.
  store.set(`support_tickets/tkt_ev_old`, {
    customerId: UID,
    subject: "[redacted: account deleted]",
    attachments: [downloadUrl(evidenceObject(UID, "legacy.jpg"))],
    piiAnonymisedAt: "MOCK_SERVER_TS",
  });

  objects.set(evidenceObject(UID), "user-1-photo-bytes");
  objects.set(evidenceObject(UID, "legacy.jpg"), "user-1-legacy-bytes");
  objects.set(evidenceObject(OTHER_UID), "someone-elses-photo");
}

beforeEach(() => {
  process.env.FIREBASE_STORAGE_BUCKET = BUCKET;
  resetEvidenceBucketCache();
  seed();
});

afterEach(() => {
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
});

describe("anonymisation erases the evidence objects, not just the URLs", () => {
  it("deletes exactly the user's prefix and leaves another customer's photo alone", async () => {
    const counts = await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);

    expect(counts.evidenceErased).toBe(true);
    expect(counts.evidenceFiles).toBe(2);
    expect(counts.evidenceFailure).toBeNull();

    expect([...objects.keys()]).toEqual([evidenceObject(OTHER_UID)]);
    // One call, the caller's prefix, force-deleting old versions too.
    expect(storageCalls).toEqual([{ prefix: `support-evidence/${UID}/`, force: true }]);
  });

  it("strips the attachment URLs from the ticket, including one already anonymised", async () => {
    await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);

    const ticket = store.get("support_tickets/tkt_ev_1");
    expect(ticket.attachments).toBeUndefined();
    // The case itself is retained for support history.
    expect(ticket.status).toBe("open");
    expect(ticket.customerName).toBe("Deleted User");

    // A ticket marked by the OLD module (attachments kept) is finished too —
    // otherwise the leak survives every future erasure run.
    expect(store.get("support_tickets/tkt_ev_old").attachments).toBeUndefined();
    expect(store.get("support_tickets/tkt_ev_old").piiAnonymisedAt).toBe("MOCK_SERVER_TS");
  });

  it("is idempotent: a second run deletes nothing more and reports no failure", async () => {
    await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);
    storageCalls.length = 0;

    const second = await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);
    expect(second.evidenceErased).toBe(true);
    expect(second.evidenceFiles).toBe(0);
    expect(second.failed).toBe(0);
    expect(second.remaining).toBe(0);
    // Still asks Storage (it cannot know without asking) - and finds nothing.
    expect(storageCalls).toEqual([{ prefix: `support-evidence/${UID}/`, force: true }]);
    expect([...objects.keys()]).toEqual([evidenceObject(OTHER_UID)]);
  });

  it("a customer with no evidence is a no-op SUCCESS, not a failure", async () => {
    objects.delete(evidenceObject(UID));
    objects.delete(evidenceObject(UID, "legacy.jpg"));

    const counts = await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);
    expect(counts.evidenceErased).toBe(true);
    expect(counts.evidenceFiles).toBe(0);
    expect(counts.failed).toBe(0);
    expect(counts.evidenceFailure).toBeNull();
  });
});

describe("a storage failure is surfaced, never swallowed", () => {
  it("records the failure, keeps the run incomplete and still scrubs the rest", async () => {
    control.mode = "throw";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const counts = await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);

    expect(counts.evidenceErased).toBe(false);
    expect(counts.evidenceFailure).toBe("failed");
    expect(counts.failed).toBeGreaterThan(0);
    // Honesty: the objects are still there, and the run does not pretend.
    expect([...objects.keys()]).toContain(evidenceObject(UID));
    // The Firestore scrub still ran: one failure must not skip the rest.
    expect(store.get("support_tickets/tkt_ev_1").customerPhone).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("treats a missing bucket as a retryable failure, not as success", async () => {
    control.mode = "bucket_missing";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const counts = await anonymiseDeletedUserPii(UID, WITH_IDENTIFIERS);
    expect(counts.evidenceErased).toBe(false);
    expect(counts.evidenceFailure).toBe("bucket_missing");
    expect(counts.failed).toBeGreaterThan(0);
    warn.mockRestore();
  });

  it("marks the ledger complete:false with a retryable evidence marker", async () => {
    control.mode = "throw";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const audit = vi.spyOn(console, "warn").mockImplementation(() => {});

    await anonymiseAndAuditDeletedUser(UID, WITH_IDENTIFIERS);

    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledger).toMatchObject({
      uid: UID,
      complete: false,
      evidenceErased: false,
      evidenceFailure: "failed",
      evidenceRetryPending: true,
    });
    // A successful run clears the marker again.
    control.mode = "ok";
    await anonymiseAndAuditDeletedUser(UID, WITH_IDENTIFIERS);
    const after = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(after).toMatchObject({ complete: true, evidenceErased: true, evidenceRetryPending: false });
    warn.mockRestore();
    audit.mockRestore();
  });

  it("onUserDeletedCleanup reports the incomplete erasure (resolves false)", async () => {
    control.mode = "throw";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(onUserDeletedCleanup(UID)).resolves.toBe(false);
    expect([...objects.keys()]).toContain(evidenceObject(UID));
    warn.mockRestore();
  });
});

describe("deleteEvidenceForUser — fail-closed inputs", () => {
  it("refuses a uid that is not one safe path segment and touches no object", async () => {
    const result = await deleteEvidenceForUser(`../${OTHER_UID}`);
    expect(result).toMatchObject({ ok: false, retryable: false, reason: "invalid_uid" });
    expect(storageCalls).toEqual([]);
    expect([...objects.keys()]).toContain(evidenceObject(OTHER_UID));
  });

  it("refuses when no bucket can be resolved", async () => {
    const result = await deleteEvidenceForUser(UID, { bucketName: null });
    expect(result).toMatchObject({ ok: false, retryable: true, reason: "no_bucket" });
    expect(storageCalls).toEqual([]);
  });

  it("reports the target bucket and prefix without ever logging a URL", async () => {
    const result = await deleteEvidenceForUser(UID);
    expect(result).toMatchObject({
      ok: true,
      reason: "deleted",
      bucket: BUCKET,
      prefix: `support-evidence/${UID}/`,
      filesDeleted: 2,
    });
    expect(JSON.stringify(result)).not.toContain("token_");
  });
});

describe("ticketAnonymisationPatch — attachment handling", () => {
  it("still yields NO patch for an already-anonymised ticket with no attachments", () => {
    // Idempotence by marker must survive the new attachment rule.
    expect(ticketAnonymisationPatch({ piiAnonymisedAt: "MOCK_SERVER_TS" })).toEqual({});
    expect(
      ticketAnonymisationPatch({ piiAnonymisedAt: "MOCK_SERVER_TS", attachments: [] })
    ).toEqual({});
  });

  it("deletes a non-empty attachments array even when the marker is already set", () => {
    expect(
      ticketAnonymisationPatch({ piiAnonymisedAt: "MOCK_SERVER_TS", attachments: ["https://x/y"] })
    ).toEqual({ attachments: "MOCK_DELETE" });
  });
});
