import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Erasure-completeness hardening (audit wave 2026-12-14):
 *
 *  1. incomplete `account_pii_anonymisation` rows are re-swept (retried with
 *     the identifiers stored on the ledger), complete rows clear those
 *     identifiers, repeated failures raise ONE stable snapshot, and captured
 *     identifiers are purged after a bounded retention window;
 *  2. an email-only account (no phone) can reach `complete: true` and have its
 *     identifiers removed;
 *  3. chat messages are scrubbed by AUTHOR through the `messages` collection
 *     group even when the user is no longer a thread participant, and every
 *     owned field (image, order-reference name, ticket-reference title) is
 *     cleared before the marker is stamped;
 *  4. configuration-class Storage failures never latch a terminal evidence
 *     exhaustion.
 */
const { store, objects, control, snapshotCalls, mockDb, bucket } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const objects = new Map<string, string>();
  const snapshotCalls: Array<{ snapshot: any; opts: any }> = [];
  const control = {
    mode: "ok" as "ok" | "throw" | "bucket_missing",
    tick: 1_000,
    nowMs: 1_000_000,
    queryFail: null as string | null,
  };
  const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";

  const bucket = {
    name: BUCKET,
    deleteFiles: async (opts: { prefix?: string; force?: boolean } = {}) => {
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

  function resolveServerTimestamp(value: any): any {
    if (value === "MOCK_SERVER_TS") {
      control.tick += 1;
      return control.tick;
    }
    return value;
  }

  function mergeWrite(target: any, patch: Record<string, any>, merge: boolean): any {
    const next = merge && target ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === "MOCK_DELETE") {
        delete next[key];
      } else if (
        merge &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.values(value).includes("MOCK_DELETE")
      ) {
        // Nested delete sentinels are leaf masks on the real server.
        const nested: Record<string, any> = { ...(next[key] || {}) };
        for (const [innerKey, innerValue] of Object.entries(value)) {
          if (innerValue === "MOCK_DELETE") delete nested[innerKey];
          else nested[innerKey] = resolveServerTimestamp(innerValue);
        }
        next[key] = nested;
      } else {
        next[key] = resolveServerTimestamp(value);
      }
    }
    return next;
  }

  function applySet(path: string, data: Record<string, any>, merge: boolean): void {
    store.set(path, mergeWrite(store.get(path), data, merge));
  }

  function docRef(path: string): any {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      data: () => store.get(path),
      set: async (data: any, options?: any) => applySet(path, data, !!options?.merge),
      update: async (data: any) => applySet(path, data, true),
      delete: async () => {
        store.delete(path);
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
      listCollections: async () => {
        const names = new Set<string>();
        for (const p of store.keys()) {
          if (!p.startsWith(`${path}/`)) continue;
          const rest = p.slice(path.length + 1).split("/");
          if (rest.length > 1) names.add(rest[0]);
        }
        return [...names].map((name) => collectionRef(`${path}/${name}`));
      },
    };
    ref.ref = ref;
    return ref;
  }

  interface QueryState {
    filters: Array<[string, string, any]>;
    orderField?: string;
    orderDir: "asc" | "desc";
    limitCount?: number;
    afterPath?: string;
    group: boolean;
  }

  function queryRef(name: string, state: QueryState): any {
    const api: any = {
      doc: (id: string) => docRef(`${name}/${id}`),
      add: async (data: any) => {
        const id = `auto_${control.tick++}`;
        applySet(`${name}/${id}`, data, false);
        return docRef(`${name}/${id}`);
      },
      where: (field: string, op: string, value: any) =>
        queryRef(name, { ...state, filters: [...state.filters, [field, op, value]] }),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        queryRef(name, { ...state, orderField: field, orderDir: dir }),
      limit: (n: number) => queryRef(name, { ...state, limitCount: n }),
      startAfter: (cursor: any) =>
        queryRef(name, {
          ...state,
          afterPath: String(cursor?.ref?.path ?? cursor?.path ?? cursor?.id ?? cursor),
        }),
      get: async () => {
        if (control.queryFail === name) throw new Error(`query refused for ${name}`);
        const segments = (path: string) => path.split("/");
        const matchesCollection = (path: string): boolean => {
          const parts = segments(path);
          if (state.group) {
            // A document belongs to collection group `name` when its own
            // collection id (second to last segment) is `name`.
            return parts.length >= 2 && parts[parts.length - 2] === name;
          }
          return path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes("/");
        };
        let matched = [...store.keys()]
          .filter(matchesCollection)
          .filter((path) => {
            const data = store.get(path);
            return state.filters.every(([field, op, value]) => {
              const current = data?.[field];
              if (op === "==") return current === value;
              if (op === "array-contains") return Array.isArray(current) && current.includes(value);
              return false;
            });
          });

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

        if (state.orderField) {
          matched = matched.filter((p) => store.get(p)?.[state.orderField] !== undefined);
        }
        if (state.afterPath) {
          const index = matched.indexOf(state.afterPath);
          if (index >= 0) matched = matched.slice(index + 1);
        }
        if (typeof state.limitCount === "number") matched = matched.slice(0, state.limitCount);

        const docs = matched.map((path) => {
          const ref = docRef(path);
          return { id: ref.id, path, ref, data: () => store.get(path) };
        });
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return api;
  }

  function collectionRef(name: string): any {
    return queryRef(name, { filters: [], orderDir: "asc", group: false });
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
    collectionGroup: (name: string) =>
      queryRef(name, { filters: [], orderDir: "asc", group: true }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, options?: any) =>
          writes.push(() => applySet(ref.path, data, !!options?.merge)),
        update: (ref: any, data: any) => writes.push(() => applySet(ref.path, data, true)),
        delete: (ref: any) => writes.push(() => store.delete(ref.path)),
      };
      const result = await fn(tx);
      for (const write of writes) write();
      return result;
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => store.delete(ref.path)),
        set: (ref: any, data: any, options?: any) =>
          ops.push(() => applySet(ref.path, data, !!options?.merge)),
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

  return { store, objects, control, snapshotCalls, mockDb, bucket };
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
  const storageFn: any = vi.fn(() => ({ bucket: () => bucket }));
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
  ANONYMISED_NAME,
  REDACTED_TEXT,
  anonymiseDeletedUserPii,
  chatMessageAnonymisationPatch,
  chatThreadAnonymisationPatch,
} from "../src/modules/auth/accountAnonymisation";
import {
  onUserDeletedCleanup,
  retryPendingEvidenceErasuresWorker,
  EVIDENCE_RETRY_MAX_ATTEMPTS,
} from "../src/modules/auth/triggers";
import { resweepIncompleteErasuresWorker } from "../src/modules/auth/erasureSweep";
import { resetEvidenceBucketCache } from "../src/modules/tickets/evidenceUrls";

const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";
const UID = "u_erasure_hardening";

function seedSanitisedProfile(uid: string, identifiers: Record<string, any>): void {
  store.set(`users/${uid}`, { isDeleted: true, active: false, role: "customer" });
  store.set(`${ANONYMISATION_LEDGER}/${uid}`, {
    uid,
    complete: false,
    completedAt: null,
    lastRunAt: 100,
    evidenceErased: true,
    evidenceRetryPending: false,
    evidenceFailure: null,
    evidenceFiles: 0,
    failed: 0,
    remaining: 1,
    identifiers,
    identifiersCapturedAt: 500,
    incompleteScopes: ["coin_transactions"],
    completedScopes: [],
  });
}

function ledger(uid: string): any {
  return store.get(`${ANONYMISATION_LEDGER}/${uid}`);
}

beforeEach(() => {
  process.env.FIREBASE_STORAGE_BUCKET = BUCKET;
  resetEvidenceBucketCache();
  store.clear();
  objects.clear();
  snapshotCalls.length = 0;
  control.mode = "ok";
  control.tick = 1_000;
  control.nowMs = 1_000_000;
  control.queryFail = null;
});

afterEach(() => {
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
});

describe("incomplete erasure reconciliation sweep", () => {
  it("re-runs an incomplete row with its ledger identifiers, completes it and clears the identifiers", async () => {
    seedSanitisedProfile(UID, { email: "ada@example.com", phone: null });
    store.set("orders/ord_keep", {
      customerId: UID,
      customerName: "Ada Lovelace",
      customerPhone: "+919800000001",
      totals: { grandTotal: 149 },
      paymentStatus: "paid",
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    expect(stats).toMatchObject({
      scanned: 1,
      completed: 1,
      retried: 0,
      failed: 0,
    });

    // The retained order was scrubbed by the REAL cleanup, not a stub.
    const order = store.get("orders/ord_keep");
    expect(order.customerName).toBeUndefined();
    expect(order.customerPhone).toBeUndefined();
    expect(order.totals).toEqual({ grandTotal: 149 });

    // Email-only identity: the coin phone sweep is not-applicable, so the
    // erasure is genuinely complete and the captured identity is gone.
    const row = ledger(UID);
    expect(row.complete).toBe(true);
    expect(row.completedAt).toBeTruthy();
    expect(row.incompleteScopes).toEqual([]);
    expect(row.identifiers).toBeUndefined();
    expect(row.identifiersCapturedAt).toBeUndefined();
    expect("identifiers" in row).toBe(false);
  });

  it("counts a repeatedly failing row, alerts once per stable id, and caps at max attempts", async () => {
    seedSanitisedProfile(UID, { email: "ada@example.com" });
    // The orders scan fails on every run, so the erasure never completes.
    control.queryFail = "orders";

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let run = 1; run <= 3; run += 1) {
      await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    }
    expect(ledger(UID).resweepAttempts).toBe(3);
    expect(ledger(UID).resweepSnapshotId).toBe(`account_erasure_resweep_${UID}`);
    const ids = snapshotCalls.map((call) => call.opts?.snapshotId);
    expect(ids).toContain(`account_erasure_resweep_${UID}`);

    for (let run = 4; run <= 8; run += 1) {
      await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    }
    expect(ledger(UID).resweepAttempts).toBe(8);
    expect(ledger(UID).resweepBlocked).toBe(true);
    expect(ledger(UID).complete).toBe(false);
    // Same stable snapshot id on every alert - no per-attempt id explosion.
    expect(new Set(snapshotCalls.map((call) => call.opts?.snapshotId)).size).toBe(1);
    expect(snapshotCalls[0].opts.snapshotId).toBe(`account_erasure_resweep_${UID}`);
    expect(snapshotCalls[0].snapshot.severity).toBe("high");

    // A capped row is no longer re-run.
    const before = ledger(UID).resweepAttempts;
    const after = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    expect(after.completed).toBe(0);
    expect(after.retried).toBe(0);
    expect(ledger(UID).resweepAttempts).toBe(before);
    warn.mockRestore();
  });

  it("purges captured identifiers after the retention window and alerts instead of keeping an identity forever", async () => {
    const capturedAt = control.nowMs - 31 * 24 * 60 * 60 * 1000;
    seedSanitisedProfile(UID, { email: "ada@example.com" });
    store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
      ...ledger(UID),
      identifiersCapturedAt: capturedAt,
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    expect(stats.identifiersPurged).toBe(1);

    const row = ledger(UID);
    expect(row.identifiers).toBeUndefined();
    expect(row.identifiersPurgedAt).toBeTruthy();
    expect(row.identifiersPurgedReason).toBe("retention_window");
    expect(row.requiresManualReconciliation).toBe(true);
    expect(
      snapshotCalls.some(
        (call) => call.opts?.snapshotId === `account_erasure_identifiers_expired_${UID}`
      )
    ).toBe(true);
  });

  it("re-arms a configuration-class evidence latch written by an older build", async () => {
    store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
      uid: UID,
      complete: false,
      completedAt: null,
      lastRunAt: 100,
      evidenceErased: false,
      evidenceRetryPending: false,
      evidenceRetryExhausted: true,
      evidenceFailure: "bucket_missing",
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS,
      evidenceRetrySnapshotId: `evidence_erasure_exhausted_${UID}`,
      failed: 1,
      remaining: 0,
    });
    control.mode = "bucket_missing";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await resweepIncompleteErasuresWorker({ now: () => control.nowMs });

    const row = ledger(UID);
    expect(row.evidenceRetryPending).toBe(true);
    expect(row.evidenceRetryExhausted).toBe(false);
    expect(row.evidenceReArmedAt).toBeTruthy();
    warn.mockRestore();
  });

  it("completes a swept row whose ledger records an authoritatively checked-empty identity", async () => {
    store.set(`users/${UID}`, {
      name: "Ada Lovelace",
      fullName: "Ada Lovelace",
      email: "unverified@example.com",
      addresses: [{ line1: "1 Secret Street" }],
      fcmTokens: ["tok_1"],
      role: "customer",
    });
    store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
      uid: UID,
      complete: false,
      completedAt: null,
      lastRunAt: 100,
      identityChecked: true,
      failed: 0,
      remaining: 0,
    });

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    expect(stats).toMatchObject({ scanned: 1, completed: 1, retried: 0 });

    const user = store.get(`users/${UID}`);
    expect(user.isDeleted).toBe(true);
    expect(user.name).toBe("Deleted User");
    expect(user.email).toBeUndefined();
    expect(user.fullName).toBeUndefined();
    expect(user.addresses).toEqual([]);
    expect(user.fcmTokens).toBeUndefined();

    const row = ledger(UID);
    expect(row.complete).toBe(true);
    expect(row.identityChecked).toBeUndefined();
  });

  it("fails closed on a sweep when identity copies are genuinely unavailable", async () => {
    store.set(`users/${UID}`, {
      name: "Ada Lovelace",
      email: "ada@example.com",
      phone: "+919800000001",
      role: "customer",
    });
    store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
      uid: UID,
      complete: false,
      completedAt: null,
      lastRunAt: 100,
      failed: 0,
      remaining: 0,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const stats = await resweepIncompleteErasuresWorker({ now: () => control.nowMs });
    expect(stats.completed).toBe(0);
    expect(stats.retried).toBe(1);

    // The one copy that could still locate phone/email-only rows is retained.
    const user = store.get(`users/${UID}`);
    expect(user.email).toBe("ada@example.com");
    expect(user.phone).toBe("+919800000001");
    expect(user.isDeleted).toBeUndefined();
    const row = ledger(UID);
    expect(row.complete).toBe(false);
    expect(row.resweepAttempts).toBe(1);
    expect(row.incompleteScopes).toContain("coin_transactions");
    expect(row.incompleteScopes).toContain("admin_audit_logs");
    warn.mockRestore();
  });
});

describe("email-only account erasure", () => {
  it("reaches complete:true with no phone and removes the ledger identifiers", async () => {
    store.set(`users/${UID}`, {
      email: "ada@example.com",
      name: "Ada",
      role: "customer",
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ok = await onUserDeletedCleanup(UID, { email: "ada@example.com" });
    warn.mockRestore();

    expect(ok).toBe(true);
    const row = ledger(UID);
    expect(row.complete).toBe(true);
    expect(row.incompleteScopes).toEqual([]);
    expect(row.identifiers).toBeUndefined();
    // The phone-only legacy sweep is not-applicable, not a permanent gap.
    expect(row.completedScopes).toContain("coin_transactions");
    expect(row.completedScopes).toContain("admin_audit_logs");
  });
});

describe("chat message erasure by author", () => {
  it("scrubs a message via the messages collection group when the author left the thread", async () => {
    // The thread no longer lists the deleted user (arrayRemove on suspension
    // or a support thread naming support_team), so participantIds discovery
    // cannot reach this message.
    store.set("chats/chat_left", { participantIds: ["staff_1"], title: "Support" });
    store.set("chats/chat_left/messages/m_author", {
      senderId: UID,
      senderName: "Ada",
      senderEmail: "ada@example.com",
      text: "my burger was cold",
      imageUrl: "https://example.com/ada-photo.jpg",
      orderReference: { orderId: "ord_1", customerName: "Ada Lovelace" },
      ticketReference: { ticketId: "tkt_1", title: "Cold food - Ada" },
      createdAt: 1,
    });
    store.set("chats/chat_left/messages/m_staff", {
      senderId: "staff_1",
      senderName: "Support",
      text: "sorry about that",
      createdAt: 2,
    });

    const counts = await anonymiseDeletedUserPii(UID, {
      identifiers: { email: "ada@example.com", phone: "+919800000001" },
    });

    const scrubbed = store.get("chats/chat_left/messages/m_author");
    expect(scrubbed.senderName).toBe(ANONYMISED_NAME);
    expect(scrubbed.text).toBe(REDACTED_TEXT);
    expect(scrubbed.senderEmail).toBeUndefined();
    expect(scrubbed.imageUrl).toBeUndefined();
    expect(scrubbed.orderReference.customerName).toBeUndefined();
    expect(scrubbed.orderReference.orderId).toBe("ord_1");
    expect(scrubbed.ticketReference.title).toBeUndefined();
    expect(scrubbed.ticketReference.ticketId).toBe("tkt_1");
    expect(scrubbed.piiAnonymisedAt).toBeTruthy();
    expect(counts.messages).toBe(1);

    // Another author's message is not ours to rewrite.
    expect(store.get("chats/chat_left/messages/m_staff").senderName).toBe("Support");
    expect(store.get("chats/chat_left/messages/m_staff").text).toBe("sorry about that");
  });

  it("clears image, order-reference name and ticket-reference title and stamps the marker only when clean", () => {
    const patch = chatMessageAnonymisationPatch(
      {
        senderId: UID,
        senderName: "Ada",
        text: "hello",
        imageUrl: "https://example.com/a.jpg",
        orderReference: { orderId: "ord_1", customerName: "Ada" },
        ticketReference: { ticketId: "tkt_1", title: "Ada's ticket" },
      },
      UID
    );
    expect(patch.senderName).toBe(ANONYMISED_NAME);
    expect(patch.text).toBe(REDACTED_TEXT);
    expect(patch.imageUrl).toBe("MOCK_DELETE");
    expect(patch.orderReference).toEqual({ customerName: "MOCK_DELETE" });
    expect(patch.ticketReference).toEqual({ title: "MOCK_DELETE" });
    expect(patch.piiAnonymisedAt).toBe("MOCK_SERVER_TS");
  });

  it("does not stamp the marker while an owned field survives the scrub", () => {
    const patch = chatMessageAnonymisationPatch(
      { senderId: UID, senderName: "Ada", ticketReference: "tkt_legacy_ada" },
      UID
    );
    expect(patch.senderName).toBe(ANONYMISED_NAME);
    expect(patch.piiAnonymisedAt).toBeUndefined();
  });

  it("repairs a thread already marked by an older build instead of skipping it", () => {
    const patch = chatThreadAnonymisationPatch(
      {
        piiAnonymisedAt: "LEGACY_MARKER",
        participantNames: { [UID]: "Ada", u_adam: "Adam" },
        title: "Ada & Adam",
        lastMessageSender: "Ada",
        lastMessageText: "hi",
      },
      UID
    );
    expect(patch.participantNames).toEqual({ [UID]: ANONYMISED_NAME });
    expect(patch.title).toBe(`${ANONYMISED_NAME} & Adam`);
    expect(patch.lastMessageSender).toBe(ANONYMISED_NAME);
    expect(patch.lastMessageText).toBe(REDACTED_TEXT);
    // The marker is only re-stamped because the projected thread is clean.
    expect(patch.piiAnonymisedAt).toBe("MOCK_SERVER_TS");

    // An already-clean marked thread settles: no perpetual rewrite.
    expect(
      chatThreadAnonymisationPatch(
        {
          piiAnonymisedAt: "LEGACY_MARKER",
          participantNames: { [UID]: ANONYMISED_NAME },
          title: `${ANONYMISED_NAME} & Adam`,
          lastMessageSender: ANONYMISED_NAME,
        },
        UID
      )
    ).toEqual({});
  });
});

describe("evidence retry configuration faults", () => {
  it("never latches a configuration fault and keeps retrying on a slow cadence", async () => {
    store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
      uid: UID,
      complete: false,
      completedAt: null,
      lastRunAt: 100,
      evidenceErased: false,
      evidenceFailure: "bucket_missing",
      evidenceFiles: 0,
      evidenceRetryPending: true,
      evidenceRetryAttempts: EVIDENCE_RETRY_MAX_ATTEMPTS - 1,
      failed: 1,
      remaining: 0,
    });
    control.mode = "bucket_missing";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await retryPendingEvidenceErasuresWorker({
      now: () => control.nowMs,
    });
    expect(first.exhausted).toBe(0);
    expect(first.retried).toBe(1);

    const blocked = ledger(UID);
    expect(blocked.evidenceRetryPending).toBe(true);
    expect(blocked.evidenceRetryExhausted).toBe(false);
    expect(blocked.evidenceRetryAttempts).toBe(EVIDENCE_RETRY_MAX_ATTEMPTS);
    expect(blocked.evidenceConfigBlocked).toBe(true);
    expect(blocked.evidenceRetryNextAtMs).toBeGreaterThan(control.nowMs);

    // Inside the cooldown: no Storage attempt is made.
    const second = await retryPendingEvidenceErasuresWorker({
      now: () => control.nowMs,
    });
    expect(second.skipped).toBe(1);
    expect(second.exhausted).toBe(0);

    // After the cooldown: it tries again instead of staying silent forever.
    control.nowMs = blocked.evidenceRetryNextAtMs + 1;
    const third = await retryPendingEvidenceErasuresWorker({
      now: () => control.nowMs,
    });
    expect(third.retried).toBe(1);
    expect(ledger(UID).evidenceRetryExhausted).toBe(false);
    expect(ledger(UID).evidenceRetryPending).toBe(true);

    // Storage fixed: the row completes and the blocked state clears.
    control.mode = "ok";
    control.nowMs = ledger(UID).evidenceRetryNextAtMs + 1;
    const healed = await retryPendingEvidenceErasuresWorker({
      now: () => control.nowMs,
    });
    expect(healed.erased).toBe(1);
    const done = ledger(UID);
    expect(done.evidenceErased).toBe(true);
    expect(done.evidenceRetryPending).toBe(false);
    expect(done.evidenceConfigBlocked).toBe(false);
    expect(done.complete).toBe(true);
    expect(snapshotCalls.every((call) => call.opts?.snapshotId !== `evidence_erasure_exhausted_${UID}`)).toBe(true);
    warn.mockRestore();
  });
});

describe("scheduler, trigger and index wiring", () => {
  const indexSrc = () =>
    readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");

  function blockAfter(source: string, anchor: string): string {
    const start = source.indexOf(anchor);
    expect(start).toBeGreaterThan(-1);
    const nextExport = source.indexOf("\nexport ", start + anchor.length);
    return nextExport === -1 ? source.slice(start) : source.slice(start, nextExport);
  }

  it("registers the erasure resweep as a locked, scheduled v2 worker", () => {
    const block = blockAfter(indexSrc(), "export const resweepIncompleteAccountErasures = onSchedule(");
    expect(block).toContain('schedule: "*/30 * * * *"');
    expect(block).toContain("region: REGION");
    expect(block).toContain('timeZone: "Asia/Kolkata"');
    expect(block).toMatch(/timeoutSeconds:\s*540/);
    expect(block).toContain("assertScheduledRuntime();");
    expect(block).toContain("withSchedulerLock(");
    expect(block).toContain('"resweep-incomplete-account-erasures"');
    expect(block).toContain("resweepIncompleteErasuresWorker()");
  });

  it("propagates an incomplete Auth-deletion cleanup instead of logging it", () => {
    const block = blockAfter(indexSrc(), "export const onAuthUserDeletedCleanup = functionsV1");
    expect(block).toContain("if (!ok) {");
    expect(block).toContain("throw new Error(");
  });

  it("declares the resweep composite and the messages collection-group index", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(__dirname, "../../firestore.indexes.json"), "utf8")
    );
    const resweep = (manifest.indexes || []).find(
      (idx: any) =>
        idx.collectionGroup === "account_pii_anonymisation" &&
        idx.queryScope === "COLLECTION" &&
        Array.isArray(idx.fields) &&
        idx.fields.length === 2 &&
        idx.fields[0].fieldPath === "complete" &&
        idx.fields[1].fieldPath === "lastRunAt"
    );
    expect(resweep).toBeDefined();

    const messagesOverride = (manifest.fieldOverrides || []).find(
      (override: any) =>
        override.collectionGroup === "messages" && override.fieldPath === "senderId"
    );
    expect(messagesOverride).toBeDefined();
    expect(
      messagesOverride.indexes.some(
        (idx: any) => idx.queryScope === "COLLECTION_GROUP" && idx.order === "ASCENDING"
      )
    ).toBe(true);
  });
});
