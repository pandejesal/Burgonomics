import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * CODE_REVIEW_SWEEP_2026-12-07 — account erasure PII coverage.
 *
 * The earlier suites prove the orders/quotes/tickets/chats scrub. This one pins
 * the collections that were silently missed: `order_ratings` comments, the
 * `coin_transactions` actor copies, `admin_audit_logs`, and customer-authored
 * cancellation text on orders. The fake HONOURS limit/startAfter, so a capped
 * page cannot masquerade as a complete scan.
 */
const { store, audits, control, mockDb } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const audits: any[] = [];
  const control = {
    queryFail: null as string | null,
    nextAutoId: 1,
    orderByCalls: [] as string[],
    failUserGet: false,
    failCustomerGet: false,
    ledgerSetFailuresRemaining: 0,
  };
  const DELETE = "__DELETE__";

  const matches = (data: any, filters: Array<[string, string, any]>) =>
    filters.every(([field, op, value]) => {
      const current = data?.[field];
      if (op === "==") return current === value;
      if (op === "array-contains") return Array.isArray(current) && current.includes(value);
      return false;
    });

  function mergeWrite(target: any, patch: Record<string, any>, merge: boolean): any {
    const next = merge && target ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === DELETE) delete next[key];
      else next[key] = value;
    }
    return next;
  }

  function docRef(path: string): any {
    const ref: any = {
      path,
      id: path.split("/").pop() as string,
      get: async () => {
        if (control.failUserGet && path === `users/${UID}`) {
          throw new Error("transient user read failure");
        }
        if (control.failCustomerGet && path === `customers/${UID}`) {
          throw new Error("transient customer read failure");
        }
        return { exists: store.has(path), data: () => store.get(path) };
      },
      set: async (data: any, options?: any) => {
        if (control.ledgerSetFailuresRemaining > 0 && path.startsWith("account_pii_anonymisation/")) {
          control.ledgerSetFailuresRemaining -= 1;
          throw new Error("transient ledger write failure");
        }
        store.set(path, mergeWrite(store.get(path), data, !!options?.merge));
      },
      delete: async () => {
        store.delete(path);
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
      listCollections: async () => [],
    };
    ref.ref = ref;
    return ref;
  }

  function collectionRef(name: string, filters: Array<[string, string, any]> = []): any {
    // Mutable state on THIS query object: where() returns a fresh query, then
    // orderBy/limit/startAfter refine it exactly as Firestore does.
    const state: { after: string | null; limit: number } = { after: null, limit: Number.POSITIVE_INFINITY };
    const api: any = {
      doc: (id: string) => docRef(`${name}/${id}`),
      add: async (data: any) => {
        const id = `auto_${control.nextAutoId++}`;
        audits.push({ id, ...data });
        store.set(`${name}/${id}`, data);
        return docRef(`${name}/${id}`);
      },
      where: (field: string, op: string, value: any) =>
        collectionRef(name, [...filters, [field, op, value]]),
      orderBy: (field: string) => {
        control.orderByCalls.push(`${name}:${String(field)}`);
        return api;
      },
      limit: (n: number) => {
        state.limit = n;
        return api;
      },
      startAfter: (cursor: any) => {
        state.after = String(cursor?.id ?? cursor);
        return api;
      },
      get: async () => {
        if (control.queryFail === name) throw new Error(`query refused for ${name}`);
        const docs = [...store.keys()]
          .filter((path) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes("/"))
          .filter((path) => {
            const id = path.split("/").pop() as string;
            return state.after === null || id > state.after;
          })
          .filter((path) => matches(store.get(path), filters))
          // Firestore orders document ids by byte value, not locale collation.
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
          .slice(0, state.limit === Number.POSITIVE_INFINITY ? undefined : state.limit)
          .map((path) => {
            const ref = docRef(path);
            return { id: ref.id, path, data: () => store.get(path), ref };
          });
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return api;
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => store.delete(ref.path)),
        set: (ref: any, data: any, options?: any) =>
          ops.push(() => {
            store.set(ref.path, mergeWrite(store.get(ref.path), data, !!options?.merge));
          }),
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    recursiveDelete: async (ref: any) => {
      for (const path of [...store.keys()]) {
        if (path === ref.path || path.startsWith(`${ref.path}/`)) store.delete(path);
      }
    },
  };

  return { store, audits, control, mockDb };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "__DELETE__",
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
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
  anonymiseAndAuditDeletedUser,
  anonymiseDeletedUserPii,
  auditLogAnonymisationPatch,
  ERASURE_SCOPES,
} from "../src/modules/auth/accountAnonymisation";
import { onUserDeletedCleanup } from "../src/modules/auth/triggers";

const UID = "u_pii_coverage";
const REDACTED = "[redacted: account deleted]";
const IDENTIFIERS = { email: "ada@example.com", phone: "+919800000001" };
const WITH_IDENTIFIERS = { identifiers: IDENTIFIERS };

function seed(): void {
  store.clear();
  audits.length = 0;
  control.queryFail = null;
  control.nextAutoId = 1;
  control.orderByCalls.length = 0;
  control.failUserGet = false;
  control.failCustomerGet = false;
  control.ledgerSetFailuresRemaining = 0;

  store.set(`users/${UID}`, {
    uid: UID,
    name: "Ada Lovelace",
    email: "ada@example.com",
    phone: "+919800000001",
    role: "customer",
  });
  store.set(`customers/${UID}`, {
    name: "Ada Lovelace",
    email: "ada@example.com",
    phone: "+919800000001",
  });

  store.set("orders/ord_1", {
    customerId: UID,
    userId: UID,
    customerName: "Ada Lovelace",
    customerPhone: "+919800000001",
    cancellationReason: "Please call me on 98000 00001, I am Ada",
    requestedBy: `customer:${UID}`,
    // Third-party copies: a CUSTOMER erasure must leave every byte alone.
    riderName: "Ravi Kumar",
    riderPhone: "+919999999999",
    verifiedByStaff: "staff@example.com",
    staffName: "Staff One",
    walkInActorUid: "staff_1",
    items: [{ id: "p1", name: "Burger", price: 149, quantity: 1 }],
    totals: { grandTotal: 248 },
    cashDuePaise: 24800,
    paymentStatus: "paid",
  });

  store.set("order_ratings/r1", {
    uid: UID,
    orderId: "ord_1",
    stars: 5,
    tags: ["tasty"],
    comment: "Great food — call me at 98000 00001",
    branchId: "b1",
    storeId: "s1",
    createdAt: "MOCK_SERVER_TS",
  });

  store.set("coin_transactions/tx_1", {
    customerId: UID,
    actorUid: UID,
    actorEmail: "ada@example.com",
    phone: "+919800000001",
    reason: "Loyalty correction",
    notes: "Ada asked for a callback",
    delta: 50,
    balanceAfter: 150,
    type: "staff_adjustment",
    orderId: "ord_1",
    createdAt: "MOCK_SERVER_TS",
  });

  store.set("admin_audit_logs/audit_1", {
    actorUid: UID,
    actorEmail: "ada@example.com",
    action: "coins_adjusted",
    targetType: "customer",
    targetId: UID,
    role: "customer",
    metadata: {
      email: "ada@example.com",
      phone: "+919800000001",
      notes: "Ada called 98000 00001 about points",
      amount: 5000,
    },
    createdAt: "MOCK_SERVER_TS",
  });
  // A receipt from an earlier run: the scrub must never erase its own audit.
  store.set("admin_audit_logs/receipt_old", {
    actorUid: null,
    actorEmail: null,
    action: "account_deletion_pii_anonymised",
    targetType: "user",
    targetId: UID,
    metadata: { complete: true },
    createdAt: "MOCK_SERVER_TS",
  });
}

function ratingPaths(): string[] {
  return [...store.keys()].filter((path) => path.startsWith("order_ratings/"));
}

function pinnedPaths(): string[] {
  return [
    "orders/ord_1",
    "order_ratings/r1",
    "coin_transactions/tx_1",
    "admin_audit_logs/audit_1",
    "admin_audit_logs/receipt_old",
  ];
}

function snapshot(paths: string[]): string {
  return JSON.stringify(paths.map((path) => [path, store.get(path)]));
}

describe("account erasure covers ratings, coins, audit logs and order cancellation text", () => {
  beforeEach(seed);

  it("redacts the rating comment but keeps the score, ids and order linkage", async () => {
    await expect(onUserDeletedCleanup(UID, IDENTIFIERS)).resolves.toBe(true);
    const rating = store.get("order_ratings/r1");
    expect(rating.comment).toBe(REDACTED);
    expect(rating.uid).toBe(UID);
    expect(rating.orderId).toBe("ord_1");
    expect(rating.stars).toBe(5);
    expect(rating.tags).toEqual(["tasty"]);
    expect(rating.branchId).toBe("b1");
    expect(rating.storeId).toBe("s1");
    expect(rating.createdAt).toBe("MOCK_SERVER_TS");
    expect(rating.piiAnonymisedAt).toBeTruthy();
  });

  it("removes coin actor email/phone, redacts notes, and leaves every accounting figure", async () => {
    const before = store.get("coin_transactions/tx_1");
    await onUserDeletedCleanup(UID);
    const after = store.get("coin_transactions/tx_1");
    expect(after.actorEmail).toBeUndefined();
    expect(after.phone).toBeUndefined();
    expect(after.notes).toBe(REDACTED);
    // Staff-authored reason is NOT silently rewritten without an owner decision.
    expect(after.reason).toBe(before.reason);
    for (const field of ["customerId", "actorUid", "delta", "balanceAfter", "type", "orderId", "createdAt"] as const) {
      expect(after[field]).toBe(before[field]);
    }
    expect(after.piiAnonymisedAt).toBeTruthy();
  });

  it("keeps the audit actor email and event, redacts metadata PII, never touches its own receipt", async () => {
    await onUserDeletedCleanup(UID, IDENTIFIERS);
    const audit = store.get("admin_audit_logs/audit_1");
    // Owner decision 2026-12-09: the row-level actor identity is retained for
    // accountability; it is NOT personal data this erasure removes.
    expect(audit.actorEmail).toBe("ada@example.com");
    expect(audit.metadata.email).toBe(REDACTED);
    expect(audit.metadata.phone).toBe(REDACTED);
    expect(audit.metadata.notes).toBe(REDACTED);
    expect(audit.metadata.amount).toBe(5000);
    expect(audit.action).toBe("coins_adjusted");
    expect(audit.targetType).toBe("customer");
    expect(audit.targetId).toBe(UID);
    expect(audit.role).toBe("customer");
    expect(audit.createdAt).toBe("MOCK_SERVER_TS");
    expect(audit.piiAnonymisedAt).toBeTruthy();

    const priorReceipt = store.get("admin_audit_logs/receipt_old");
    expect(priorReceipt.piiAnonymisedAt).toBeUndefined();
    expect(priorReceipt.targetId).toBe(UID);
    const freshReceipt = audits.find((row) => row.action === "account_deletion_pii_anonymised");
    expect(freshReceipt?.targetId).toBe(UID);
    expect(freshReceipt?.metadata.complete).toBe(true);
  });

  it("scrubs customer cancellation text/requester but leaves rider and staff copies byte-identical", async () => {
    const before = store.get("orders/ord_1");
    await onUserDeletedCleanup(UID);
    const after = store.get("orders/ord_1");
    expect(after.cancellationReason).toBe(REDACTED);
    expect(after.requestedBy).toBe("customer:anonymised");
    for (const field of ["riderName", "riderPhone", "verifiedByStaff", "staffName", "walkInActorUid"] as const) {
      expect(after[field]).toBe(before[field]);
    }
    expect(after.customerName).toBeUndefined();
    expect(after.customerPhone).toBeUndefined();
    expect(after.totals).toEqual({ grandTotal: 248 });
    expect(after.cashDuePaise).toBe(24800);
  });

  it("keeps system cancellation strings so refund automation still reads them", async () => {
    store.set("orders/ord_expiry", {
      customerId: UID,
      cancellationReason: "payment_not_completed",
      requestedBy: "system",
      totals: { grandTotal: 10 },
    });
    await onUserDeletedCleanup(UID);
    expect(store.get("orders/ord_expiry").cancellationReason).toBe("payment_not_completed");
    expect(store.get("orders/ord_expiry").requestedBy).toBe("system");
  });

  it("cannot report complete until every erasure scope has been scanned", async () => {
    const counts = await anonymiseAndAuditDeletedUser(UID, WITH_IDENTIFIERS);
    expect(counts.ratings).toBe(1);
    expect(counts.coinTransactions).toBe(1);
    expect(counts.auditLogs).toBe(1);
    expect(counts.incompleteScopes).toEqual([]);
    expect(counts.completedScopes).toEqual([...ERASURE_SCOPES]);
    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledger.complete).toBe(true);
    expect(ledger.completedAt).toBeTruthy();
    expect(ledger.ratings).toBe(1);
  });

  it("is idempotent: a second run changes no PII document and writes nothing", async () => {
    await onUserDeletedCleanup(UID);
    const pinned = snapshot(pinnedPaths());
    const second = await anonymiseDeletedUserPii(UID);
    expect(second.ratings).toBe(0);
    expect(second.coinTransactions).toBe(0);
    expect(second.auditLogs).toBe(0);
    expect(second.skipped).toBeGreaterThan(0);
    expect(snapshot(pinnedPaths())).toBe(pinned);
  });

  it("fails closed when captured phone/email identifiers are missing", async () => {
    store.set("coin_transactions/tx_phone_only", {
      phone: "+919800000777",
      delta: 10,
      type: "welcome_bonus",
      createdAt: "MOCK_SERVER_TS",
    });
    store.set("admin_audit_logs/audit_email_only", {
      actorEmail: "ada@example.com",
      action: "staff_invited",
      targetType: "user",
      targetId: "someone_else",
      createdAt: "MOCK_SERVER_TS",
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const counts = await anonymiseAndAuditDeletedUser(UID, { identifiers: {} });
    warn.mockRestore();

    expect(counts.incompleteScopes).toContain("coin_transactions");
    expect(counts.incompleteScopes).toContain("admin_audit_logs");
    expect(counts.remaining).toBeGreaterThan(0);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
    // Unfindable rows are left alone — and honestly reported as a gap.
    expect(store.get("coin_transactions/tx_phone_only").phone).toBe("+919800000777");
    expect(store.get("admin_audit_logs/audit_email_only").actorEmail).toBe("ada@example.com");
  });

  it("fails closed for a direct call with NO options (phone-only ledger row)", async () => {
    store.set("coin_transactions/tx_phone_only", {
      phone: "+919800000777",
      delta: 10,
      type: "welcome_bonus",
      createdAt: "MOCK_SERVER_TS",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const counts = await anonymiseAndAuditDeletedUser(UID);
    warn.mockRestore();
    expect(counts.incompleteScopes).toContain("coin_transactions");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
    expect(store.get("coin_transactions/tx_phone_only").phone).toBe("+919800000777");
  });

  it("sanitises the retained profile when the Auth identity was authoritatively checked and empty", async () => {
    store.set(`users/${UID}`, {
      ...store.get(`users/${UID}`),
      fullName: "Ada Lovelace",
      displayName: "Ada",
      dateOfBirth: "1990-01-01",
      gender: "female",
      photoUrl: "https://example.com/ada.jpg",
      addresses: [{ line1: "1 Secret Street" }],
      fcmTokens: ["tok_1"],
      // Client-writable display fields are untrusted and must not be required
      // to sanitise the profile (the Auth record had only an unverified email).
      email: "unverified@example.com",
      phone: "+919999999999",
    });

    const ok = await onUserDeletedCleanup(UID, { email: null, phone: null });
    expect(ok).toBe(true);

    const user = store.get(`users/${UID}`);
    expect(user.isDeleted).toBe(true);
    expect(user.active).toBe(false);
    expect(user.role).toBe("customer");
    expect(user.name).toBe("Deleted User");
    for (const field of [
      "phone",
      "email",
      "fullName",
      "displayName",
      "dateOfBirth",
      "gender",
      "photoUrl",
      "fcmTokens",
    ] as const) {
      expect(user[field]).toBeUndefined();
    }
    expect(user.addresses).toEqual([]);

    const ledger = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledger.complete).toBe(true);
    expect(ledger.incompleteScopes).toEqual([]);
    expect(ledger.identifiers).toBeUndefined();
    expect(ledger.identityChecked).toBeUndefined();
    expect(ledger.completedScopes).toContain("coin_transactions");
    expect(ledger.completedScopes).toContain("admin_audit_logs");
  });

  it("persists the checked-empty marker so a retry without Auth identity can settle after a partial failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    control.queryFail = "orders";

    const first = await onUserDeletedCleanup(UID, { email: null, phone: null });
    expect(first).toBe(false);
    const profileAfterFirst = store.get(`users/${UID}`);
    expect(profileAfterFirst.isDeleted).toBe(true);
    expect(profileAfterFirst.name).toBe("Deleted User");
    expect(profileAfterFirst.email).toBeUndefined();

    const ledgerAfterFirst = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledgerAfterFirst.complete).toBe(false);
    expect(ledgerAfterFirst.identityChecked).toBe(true);
    expect(ledgerAfterFirst.identifiers).toBeUndefined();
    expect(ledgerAfterFirst.incompleteScopes).toContain("orders");

    // The retry/sweep has no Auth identity argument, but the persisted marker
    // proves the identity was checked empty instead of unavailable.
    control.queryFail = null;
    const second = await onUserDeletedCleanup(UID);
    expect(second).toBe(true);
    const ledgerAfterSecond = store.get(`${ANONYMISATION_LEDGER}/${UID}`);
    expect(ledgerAfterSecond.complete).toBe(true);
    expect(ledgerAfterSecond.identityChecked).toBeUndefined();
    expect(ledgerAfterSecond.incompleteScopes).toEqual([]);
    warn.mockRestore();
  });

  it("does not wedge retries when the first identity read fails", async () => {
    store.set("coin_transactions/tx_phone_only", {
      phone: "+919800000001",
      delta: 10,
      type: "welcome_bonus",
      createdAt: "MOCK_SERVER_TS",
    });
    store.set("admin_audit_logs/audit_email_only", {
      actorEmail: "ada@example.com",
      action: "staff_invited",
      targetType: "user",
      targetId: "someone_else",
      createdAt: "MOCK_SERVER_TS",
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // First run has NO trusted identity (the Auth record is gone and nothing
    // was captured on the ledger yet): it must refuse to strip the profile and
    // report incomplete so a retry can still find the phone/email-only rows.
    const first = await onUserDeletedCleanup(UID);
    expect(first).toBe(false);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
    expect(store.get(`users/${UID}`).email).toBe("ada@example.com");

    // The retry carries the Auth identity the onDelete event delivered.
    await expect(onUserDeletedCleanup(UID, IDENTIFIERS)).resolves.toBe(true);
    expect(store.get("coin_transactions/tx_phone_only").phone).toBeUndefined();
    // The audit row is matched and scrubbed, but its actor email is retained.
    expect(store.get("admin_audit_logs/audit_email_only").actorEmail).toBe("ada@example.com");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(true);
    // Persisted PII is cleared once the erasure is proven complete.
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).identifiers).toBeUndefined();
    warn.mockRestore();
  });

  it("keeps profile PII when the ledger identifier write fails, then settles on retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    control.ledgerSetFailuresRemaining = 1;

    await expect(onUserDeletedCleanup(UID, IDENTIFIERS)).resolves.toBe(false);
    // The persist failed, so the profile must NOT be stripped: it is the only
    // remaining copy of the email/phone the phone/email-only sweeps need.
    expect(store.get(`users/${UID}`).email).toBe("ada@example.com");
    expect(store.get(`users/${UID}`).phone).toBe("+919800000001");

    // The fake fails exactly once; the retry persists, strips and completes.
    await expect(onUserDeletedCleanup(UID, IDENTIFIERS)).resolves.toBe(true);
    expect(store.get(`users/${UID}`).email).toBeUndefined();
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(true);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).identifiers).toBeUndefined();
    warn.mockRestore();
  });

  it("never scrubs an unrelated audit row just because it has an actorEmail", () => {
    const unrelated = {
      actorUid: "staff_2",
      actorEmail: "other@example.com",
      action: "refund_processed",
      targetId: "ord_other",
      metadata: { notes: "monthly reconciliation OK", amount: 5000 },
    };
    expect(auditLogAnonymisationPatch(unrelated, UID, { email: "ada@example.com" })).toEqual({});
    // Without a captured email, a bare actorEmail is not proof either.
    expect(auditLogAnonymisationPatch({ actorEmail: "ada@example.com" }, UID)).toEqual({});
  });

  it("keeps business metadata text/amounts byte-identical on a matched audit row", async () => {
    store.set("admin_audit_logs/audit_business", {
      actorUid: UID,
      actorEmail: "ada@example.com",
      action: "reconciliation",
      targetType: "branch",
      targetId: "b1",
      metadata: { notes: "monthly reconciliation OK", amount: 5000, role: "customer" },
      createdAt: "MOCK_SERVER_TS",
    });
    await onUserDeletedCleanup(UID);
    const audit = store.get("admin_audit_logs/audit_business");
    expect(audit.metadata).toMatchObject({
      notes: "monthly reconciliation OK",
      amount: 5000,
      role: "customer",
    });
    expect(audit.actorEmail).toBe("ada@example.com");
    expect(audit.piiAnonymisedAt).toBeTruthy();
  });

  it("preserves row-level audit actorEmail but redacts actorEmail nested in metadata", () => {
    const log = {
      actorUid: UID,
      actorEmail: "ada@example.com",
      action: "role_changed",
      targetType: "user",
      targetId: UID,
      role: "customer",
      metadata: {
        actorEmail: "ada@example.com",
        customerPhone: "+919800000001",
        reason: "manual adjustment",
      },
      createdAt: "MOCK_SERVER_TS",
    };
    const patch = auditLogAnonymisationPatch(log, UID, IDENTIFIERS);
    // The row-level actor identity survives (owner decision 2026-12-09).
    expect(patch.actorEmail).toBeUndefined();
    // An email COPY inside the metadata map is still known PII and is redacted.
    expect(patch.metadata.actorEmail).toBe(REDACTED);
    expect(patch.metadata.customerPhone).toBe(REDACTED);
    expect(patch.metadata.reason).toBe("manual adjustment");
    expect(patch.piiAnonymisedAt).toBeTruthy();
  });

  it("persists a nested metadata actorEmail redaction while the row-level actorEmail survives", async () => {
    store.set("admin_audit_logs/audit_meta_actor", {
      actorUid: UID,
      actorEmail: "ada@example.com",
      action: "role_changed",
      targetType: "user",
      targetId: UID,
      role: "customer",
      metadata: { actorEmail: "ada@example.com", customerPhone: "+919800000001" },
      createdAt: "MOCK_SERVER_TS",
    });
    await onUserDeletedCleanup(UID);
    const audit = store.get("admin_audit_logs/audit_meta_actor");
    expect(audit.actorEmail).toBe("ada@example.com");
    expect(audit.metadata.actorEmail).toBe(REDACTED);
    expect(audit.metadata.customerPhone).toBe(REDACTED);
    expect(audit.piiAnonymisedAt).toBeTruthy();
  });

  it("does not write a marker or count clean ratings/coin rows", async () => {
    store.delete("order_ratings/r1");
    store.delete("coin_transactions/tx_1");
    store.set("order_ratings/r_clean", { uid: UID, orderId: "ord_2", stars: 4, tags: [] });
    store.set("coin_transactions/tx_clean", {
      customerId: UID,
      delta: 5,
      balanceAfter: 20,
      type: "redemption",
    });
    const counts = await anonymiseDeletedUserPii(UID);
    expect(counts.ratings).toBe(0);
    expect(counts.coinTransactions).toBe(0);
    expect(store.get("order_ratings/r_clean").piiAnonymisedAt).toBeUndefined();
    expect(store.get("coin_transactions/tx_clean").piiAnonymisedAt).toBeUndefined();
  });

  it("paginates by startAfter only: no orderBy(__name__) composite index needed", async () => {
    for (let index = 0; index < 5; index += 1) {
      store.set(`order_ratings/idx_${index}`, {
        uid: UID,
        orderId: `ord_${index}`,
        stars: 3,
        comment: `call ${index}`,
      });
    }
    const counts = await anonymiseDeletedUserPii(UID, { pageSize: 2 });
    expect(control.orderByCalls).toEqual([]);
    expect(counts.ratings).toBe(6); // seeded r1 + 5 new rows, all drained
  });

  it("leaves complete false and retries when a collection query fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    control.queryFail = "order_ratings";
    await onUserDeletedCleanup(UID);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
    expect(store.get("orders/ord_1").customerPhone).toBeUndefined();
    expect(store.get("coin_transactions/tx_1").actorEmail).toBeUndefined();
    control.queryFail = null;
    const retry = await anonymiseAndAuditDeletedUser(UID, WITH_IDENTIFIERS);
    expect(retry.completedScopes).toContain("ratings");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(true);
    warn.mockRestore();
  });
});

describe("paged erasure under a small budget", () => {
  beforeEach(seed);

  it("reports remaining/complete=false on a page cap, then drains on retry and settles", async () => {
    for (let index = 0; index < 610; index += 1) {
      const id = `r_${String(index).padStart(4, "0")}`;
      store.set(`order_ratings/${id}`, {
        uid: UID,
        orderId: `ord_${index}`,
        stars: (index % 5) + 1,
        tags: [],
        comment: `call me on 98000 ${String(index).padStart(5, "0")}`,
        createdAt: "MOCK_SERVER_TS",
      });
    }

    const capped = await anonymiseAndAuditDeletedUser(UID, {
      pageSize: 2,
      maxPages: 3,
      ...WITH_IDENTIFIERS,
    });
    expect(capped.remaining).toBeGreaterThan(0);
    expect(capped.incompleteScopes).toContain("ratings");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
    expect(capped.ratings).toBe(6); // 3 pages × 2 rows

    const drained = await anonymiseAndAuditDeletedUser(UID, {
      pageSize: 200,
      maxPages: 50,
      ...WITH_IDENTIFIERS,
    });
    expect(drained.ratings).toBe(605);
    expect(drained.incompleteScopes).toEqual([]);
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(true);

    for (const path of ratingPaths()) {
      expect(store.get(path).comment).toBe(REDACTED);
      expect(store.get(path).stars).toBeGreaterThanOrEqual(1);
      expect(store.get(path).stars).toBeLessThanOrEqual(5);
    }

    const settled = await anonymiseDeletedUserPii(UID, {
      pageSize: 200,
      maxPages: 50,
      ...WITH_IDENTIFIERS,
    });
    expect(settled.ratings).toBe(0);
    expect(settled.skipped).toBeGreaterThan(0);
  });

  it("uses a per-query page budget for coin customerId/actorUid passes", async () => {
    store.delete("coin_transactions/tx_1");
    for (let index = 0; index < 5; index += 1) {
      store.set(`coin_transactions/customer_${index}`, {
        customerId: UID,
        delta: 1,
        balanceAfter: index + 1,
        type: "redemption",
        notes: `customer note ${index}`,
        actorEmail: "ada@example.com",
      });
      store.set(`coin_transactions/actor_${index}`, {
        customerId: "someone_else",
        actorUid: UID,
        delta: 2,
        balanceAfter: index + 2,
        type: "staff_adjustment",
        notes: `actor note ${index}`,
        actorEmail: "ada@example.com",
      });
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const counts = await anonymiseDeletedUserPii(UID, {
      pageSize: 2,
      maxPages: 3,
      identifiers: { email: "ada@example.com", phone: "+919800000001" },
    });
    warn.mockRestore();
    expect(counts.incompleteScopes).not.toContain("coin_transactions");
    expect(counts.coinTransactions).toBe(10);
    for (const path of [...store.keys()].filter((key) => key.startsWith("coin_transactions/"))) {
      expect(store.get(path).notes).toBe(REDACTED);
      expect(store.get(path).actorEmail).toBeUndefined();
    }
  });

  it("shares one page budget across all chat threads' message scans", async () => {
    for (let thread = 0; thread < 5; thread += 1) {
      store.set(`chats/chat_${thread}`, { participantIds: [UID] });
      for (let message = 0; message < 7; message += 1) {
        store.set(`chats/chat_${thread}/messages/m${message}`, {
          senderId: UID,
          text: "my private line",
          createdAt: "MOCK_SERVER_TS",
        });
      }
    }
    const counts = await anonymiseDeletedUserPii(UID, { pageSize: 2, maxPages: 3 });
    expect(counts.completedScopes).toContain("chats");
    expect(counts.incompleteScopes).toContain("chat_messages");
    expect(counts.remaining).toBeGreaterThan(0);
    // The first thread ran out of budget; later threads were not visited at all.
    expect(store.get("chats/chat_4/messages/m0").piiAnonymisedAt).toBeUndefined();
  });

  it("reports remaining/complete=false when the shared budget expires mid-scan", async () => {
    let tick = 0;
    const now = () => ++tick;
    const counts = await anonymiseAndAuditDeletedUser(UID, { now, budgetMs: 0, pageSize: 2 });
    expect(counts.remaining).toBeGreaterThan(0);
    expect(counts.completedScopes).not.toContain("orders");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
  });
});

describe("resume cursor fail-closed", () => {
  beforeEach(seed);

  it("keeps the cursor and refuses to guess when the resume document is gone", async () => {
    // A persisted cursor pointing at a doc that no longer exists must NOT restart
    // from the head (that livelocks the cap) and must NOT skip: the scope fails
    // closed with the entry kept so the sweep escalates.
    store.set(`order_ratings/stale_pii`, {
      uid: UID,
      orderId: "ord_stale",
      stars: 5,
      tags: [],
      comment: "call me on 98000 12345",
      createdAt: "MOCK_SERVER_TS",
    });
    store.set(`${ANONYMISATION_LEDGER}/${UID}`, {
      uid: UID,
      complete: false,
      scanCursors: { "ratings:q0": "order_ratings/doc_that_is_gone" },
    });
    const counts = await anonymiseAndAuditDeletedUser(UID, WITH_IDENTIFIERS);

    expect(counts.incompleteScopes).toContain("ratings");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).complete).toBe(false);
    // The row was not silently scrubbed by a restarted walk, and the cursor
    // survives for the operator/retry path.
    expect(store.get("order_ratings/stale_pii").comment).toContain("98000");
    expect(store.get(`${ANONYMISATION_LEDGER}/${UID}`).scanCursors).toMatchObject({
      "ratings:q0": "order_ratings/doc_that_is_gone",
    });
  });
});
