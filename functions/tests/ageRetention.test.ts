import { describe, expect, it, vi } from "vitest";

/**
 * Age-based anonymisation (modules/ops/ageRetention.ts): support_tickets
 * older than 3 years and orders older than 8 years are anonymised (never
 * deleted) via the reviewed account-deletion patch builders, already-marked
 * docs are skipped, batches are bounded, and counts land in an ops doc.
 * Driven against an in-memory fake implementing only the query/batch/doc
 * shapes the worker uses.
 */
const { placeholderDb } = vi.hoisted(() => ({ placeholderDb: { collection: () => ({}) } }));

vi.mock("../src/core/firebase", () => ({
  db: placeholderDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "__DELETE__",
    increment: (n: number) => n,
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => placeholderDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  return {
    default: { firestore: firestoreFn, FieldValue, FieldPath, storage: storageFn },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    storage: storageFn,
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
  AGE_RETENTION_OPS_COLLECTION,
  anonymiseAgedRecordsWorker,
  yearsAgoCutoff,
} from "../src/modules/ops/ageRetention";
import { ANONYMISED_NAME, REDACTED_TEXT } from "../src/modules/auth/accountAnonymisation";

const NOW = Date.UTC(2026, 11, 8, 4, 30, 0);
const DELETE_TOKEN = "__DELETE__";

function millisOf(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  ) {
    return (value as { toMillis: () => number }).toMillis();
  }
  return Number.NaN;
}

function yearsAgo(years: number, extraMs = 0): Date {
  const d = new Date(NOW);
  d.setFullYear(d.getFullYear() - years);
  return new Date(d.getTime() - extraMs);
}

function applyMerge(target: any, patch: Record<string, any>): any {
  const next = target ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === DELETE_TOKEN) delete next[key];
    else if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value).includes(DELETE_TOKEN)
    ) {
      const nested: Record<string, any> = { ...(next[key] || {}) };
      for (const [innerKey, innerValue] of Object.entries(value)) {
        if (innerValue === DELETE_TOKEN) delete nested[innerKey];
        else nested[innerKey] = innerValue;
      }
      next[key] = nested;
    } else next[key] = value;
  }
  return next;
}

interface QueryCall {
  collection: string;
  cutoffMs: number;
  limit: number;
  usedCursor: boolean;
}

function createFakeFirestore(seed: Record<string, Array<{ id: string; data: any }>>) {
  const store = new Map<string, any>();
  for (const [collection, docs] of Object.entries(seed)) {
    for (const doc of docs) store.set(`${collection}/${doc.id}`, { ...doc.data });
  }
  const queryCalls: QueryCall[] = [];
  const commitSizes: number[] = [];

  function collection(name: string) {
    let cutoff: unknown;
    let limit = Number.MAX_SAFE_INTEGER;
    let after: { id: string; value: number } | undefined;
    const query: any = {
      doc(id: string) {
        const path = `${name}/${id}`;
        return {
          path,
          id,
          set: async (data: any, opts?: any) => {
            store.set(path, opts?.merge ? applyMerge(store.get(path), data) : { ...data });
          },
          get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
        };
      },
      where(_field: string, _op: string, value: unknown) {
        cutoff = value;
        return query;
      },
      orderBy() {
        return query;
      },
      limit(count: number) {
        limit = count;
        return query;
      },
      startAfter(cursor: any) {
        after = { id: String(cursor?.id), value: millisOf(cursor?.data?.()?.createdAt) };
        return query;
      },
      async get() {
        queryCalls.push({ collection: name, cutoffMs: millisOf(cutoff), limit, usedCursor: after !== undefined });
        const rows = [...store.entries()]
          .filter(
            ([path]) =>
              path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes("/")
          )
          .filter(([, data]) => millisOf(data.createdAt) < millisOf(cutoff))
          .filter(([path, data]) => {
            if (!after) return true;
            const value = millisOf(data.createdAt);
            const id = path.slice(name.length + 1);
            return value > after.value || (value === after.value && id > after.id);
          })
          .sort((a, b) => {
            const byTime = millisOf(a[1].createdAt) - millisOf(b[1].createdAt);
            return byTime !== 0 ? byTime : a[0].localeCompare(b[0]);
          })
          .slice(0, limit)
          .map(([path, data]) => {
            const id = path.slice(name.length + 1);
            return { id, ref: { path, id }, data: () => data };
          });
        return { docs: rows, empty: rows.length === 0 };
      },
    };
    return query;
  }

  const db: any = {
    collection,
    batch() {
      const writes: Array<() => void> = [];
      return {
        set(ref: any, patch: any) {
          writes.push(() => store.set(ref.path, applyMerge(store.get(ref.path), patch)));
        },
        async commit() {
          commitSizes.push(writes.length);
          for (const write of writes) write();
        },
      };
    },
  };
  return { db, store, queryCalls, commitSizes };
}

function seed() {
  return {
    support_tickets: [
      {
        id: "old_ticket",
        data: {
          createdAt: yearsAgo(4),
          customerName: "Ada Lovelace",
          customerPhone: "+919000000001",
          customerEmail: "ada@example.com",
          subject: "Order never arrived",
          description: "Ring me at +919000000001",
          timeline: [
            { actorRole: "customer", actorName: "Ada Lovelace", actorId: "u1", message: "hi" },
          ],
          attachments: ["https://example.com/photo"],
        },
      },
      {
        id: "fresh_ticket",
        data: { createdAt: yearsAgo(1), customerName: "Fresh Person", subject: "new" },
      },
      {
        id: "marked_ticket",
        data: {
          createdAt: yearsAgo(5),
          piiAnonymisedAt: "MOCK_SERVER_TS",
          customerName: "Ada Lovelace",
        },
      },
    ],
    orders: [
      {
        id: "old_order",
        data: {
          createdAt: yearsAgo(9),
          customerName: "Ada Lovelace",
          customerPhone: "+919000000001",
          address: { line1: "1 Secret Street", phone: "+919000000001" },
          totals: { grandTotal: 499 },
        },
      },
      {
        id: "mid_order",
        data: { createdAt: yearsAgo(5), customerName: "Mid Person", totals: { grandTotal: 1 } },
      },
      {
        id: "marked_order",
        data: {
          createdAt: yearsAgo(10),
          piiAnonymisedAt: "MOCK_SERVER_TS",
          customerName: "Ada Lovelace",
        },
      },
    ],
  };
}

describe("anonymiseAgedRecordsWorker", () => {
  it("anonymises tickets >3y and orders >8y, including marked rows that still carry PII, and leaves fresh rows", async () => {
    const fake = createFakeFirestore(seed());
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });

    expect(summary.failed).toBe(0);
    // two old rows + two marked rows that an older build marked without
    // actually scrubbing the residual name.
    expect(summary.anonymised).toBe(4);
    expect(summary.skipped).toBe(0);
    expect(summary.opsRecorded).toBe(true);

    const ticket = fake.store.get("support_tickets/old_ticket");
    expect(ticket.customerName).toBe(ANONYMISED_NAME);
    expect(ticket.customerPhone).toBeUndefined();
    expect(ticket.customerEmail).toBeUndefined();
    expect(ticket.subject).toBe(REDACTED_TEXT);
    expect(ticket.description).toBe(REDACTED_TEXT);
    expect(ticket.attachments).toBeUndefined();
    expect(ticket.piiAnonymisedAt).toBe("MOCK_SERVER_TS");
    expect(ticket.timeline[0].actorName).toBe(ANONYMISED_NAME);
    expect(ticket.timeline[0].message).toBe(REDACTED_TEXT);

    const order = fake.store.get("orders/old_order");
    expect(order.customerName).toBeUndefined();
    expect(order.customerPhone).toBeUndefined();
    expect(order.address).toEqual({});
    expect(order.totals).toEqual({ grandTotal: 499 }); // tax content kept
    expect(order.piiAnonymisedAt).toBe("MOCK_SERVER_TS");

    // Untouched rows stay byte-identical in the fake.
    expect(fake.store.get("support_tickets/fresh_ticket").customerName).toBe("Fresh Person");
    expect(fake.store.get("support_tickets/fresh_ticket").piiAnonymisedAt).toBeUndefined();
    expect(fake.store.get("orders/mid_order").customerName).toBe("Mid Person");
    // Marked rows were repaired because they still carried a real name.
    expect(fake.store.get("support_tickets/marked_ticket").customerName).toBe(
      ANONYMISED_NAME,
    );
    expect(fake.store.get("orders/marked_order").customerName).toBeUndefined();

    // Nothing was deleted.
    expect(fake.store.has("support_tickets/old_ticket")).toBe(true);
    expect(fake.store.has("orders/old_order")).toBe(true);

    // Separate calendar-year cutoffs per collection.
    const ticketQuery = fake.queryCalls.find((c) => c.collection === "support_tickets");
    const orderQuery = fake.queryCalls.find((c) => c.collection === "orders");
    expect(ticketQuery?.cutoffMs).toBe(yearsAgoCutoff(NOW, 3).getTime());
    expect(orderQuery?.cutoffMs).toBe(yearsAgoCutoff(NOW, 8).getTime());

    // Counts recorded in the ops doc.
    const ops = fake.store.get(`${AGE_RETENTION_OPS_COLLECTION}/${summary.runId}`);
    expect(ops).toMatchObject({ anonymised: 4, skipped: 0, failed: 0 });
    expect(ops.collections.support_tickets).toMatchObject({ years: 3, anonymised: 2, skipped: 0 });
    expect(ops.collections.orders).toMatchObject({ years: 8, anonymised: 2, skipped: 0 });
  });

  it("is idempotent: a second run anonymises nothing", async () => {
    const fake = createFakeFirestore(seed());
    await anonymiseAgedRecordsWorker({ db: fake.db, now: () => NOW, logger: () => {} });
    const second = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });
    expect(second.anonymised).toBe(0);
    expect(second.skipped).toBe(4);
  });

  it("stops at the per-run cap and reports truncation", async () => {
    const fake = createFakeFirestore(seed());
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      maxUpdatesPerRun: 1,
      logger: () => {},
    });
    expect(summary.anonymised).toBe(1);
    expect(summary.collections.some((c) => c.truncated)).toBe(true);
    expect(fake.commitSizes).toEqual([1]);
  });

  it("scanned counts only documents the run examined, not the whole fetched page", async () => {
    const base = yearsAgo(4).getTime();
    const tickets = Array.from({ length: 3 }, (_, i) => ({
      id: `s${i}`,
      data: { createdAt: new Date(base + i * 1000), customerName: `Person ${i}` },
    }));
    const fake = createFakeFirestore({ support_tickets: tickets, orders: [] });
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      batchLimit: 3,
      maxUpdatesPerRun: 1,
      logger: () => {},
    });
    expect(summary.anonymised).toBe(1);
    const ticketResult = summary.collections.find((c) => c.collection === "support_tickets");
    // The budget break stops after the 2nd document; the 3rd was fetched but
    // never examined, so it must not be reported as scanned.
    expect(ticketResult?.scanned).toBe(2);
  });

  it("resumes from the persisted cursor after a truncated run instead of rescanning the head", async () => {
    const base = yearsAgo(4).getTime();
    const tickets = Array.from({ length: 6 }, (_, i) => ({
      id: `t${i}`,
      data: {
        createdAt: new Date(base + i * 1000),
        ...(i < 3
          ? { piiAnonymisedAt: "MOCK_SERVER_TS" }
          : { customerName: `Person ${i}` }),
      },
    }));
    const fake = createFakeFirestore({ support_tickets: tickets, orders: [] });
    const options = {
      db: fake.db,
      now: () => NOW,
      batchLimit: 2,
      maxUpdatesPerRun: 1,
      logger: () => {},
    };

    const first = await anonymiseAgedRecordsWorker(options);
    expect(first.truncated).toBe(true);
    const cursorDoc = fake.store.get("scheduler_locks/age-retention-cursors");
    expect(typeof cursorDoc.support_tickets).toBe("string");
    const savedCursor = cursorDoc.support_tickets;

    const queriesBefore = fake.queryCalls.length;
    const second = await anonymiseAgedRecordsWorker(options);
    const resumedQuery = fake.queryCalls
      .slice(queriesBefore)
      .find((call) => call.collection === "support_tickets");
    // The second run starts AFTER the saved document, not at the oldest row.
    expect(resumedQuery?.usedCursor).toBe(true);
    expect(second.collections[0].resumedFrom).toBe(savedCursor);
    expect(second.truncated).toBe(true);

    // A completed pass wraps the cursor so skipped rows are revisited.
    await anonymiseAgedRecordsWorker({ ...options, maxUpdatesPerRun: 2000 });
    expect(fake.store.get("scheduler_locks/age-retention-cursors").support_tickets).toBe("");
  });

  it("leaves a ticket unmarked and retryable when Storage evidence deletion fails", async () => {
    const fake = createFakeFirestore({
      support_tickets: [
        {
          id: "old_ticket",
          data: {
            createdAt: yearsAgo(4),
            customerId: "u_evidence",
            customerName: "Ada Lovelace",
            attachments: ["https://firebasestorage.googleapis.com/v0/b/bucket/o/photo"],
          },
        },
      ],
      orders: [],
    });
    const seen: Array<{ attachments: unknown; uid: string }> = [];
    const failed = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
      deleteTicketEvidence: async (attachments, uid) => {
        seen.push({ attachments, uid });
        return { ok: false, retryable: true, reason: "failed", filesDeleted: 0 };
      },
    });

    expect(failed.evidenceFailed).toBe(1);
    expect(seen[0]).toMatchObject({ uid: "u_evidence" });
    const afterFailure = fake.store.get("support_tickets/old_ticket");
    // The patch (which drops the attachment URLs) must NOT be applied: once
    // the URLs are gone the objects can never be found again.
    expect(afterFailure.attachments).toHaveLength(1);
    expect(afterFailure.piiAnonymisedAt).toBeUndefined();
    expect(afterFailure.customerName).toBe("Ada Lovelace");

    const retried = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
      deleteTicketEvidence: async () => ({
        ok: true,
        retryable: false,
        reason: "deleted",
        filesDeleted: 2,
      }),
    });
    expect(retried.collections[0].evidenceDeleted).toBe(2);
    const afterSuccess = fake.store.get("support_tickets/old_ticket");
    expect(afterSuccess.attachments).toBeUndefined();
    expect(afterSuccess.piiAnonymisedAt).toBe("MOCK_SERVER_TS");
  });

  it("does not delete evidence for a later row once the per-run budget is full", async () => {
    const fake = createFakeFirestore({
      support_tickets: [
        {
          id: "t_first",
          data: {
            createdAt: yearsAgo(4, 10_000),
            customerId: "u_first",
            customerName: "First Person",
            attachments: ["https://example.com/a.jpg"],
          },
        },
        {
          id: "t_second",
          data: {
            createdAt: yearsAgo(4, 5_000),
            customerId: "u_second",
            customerName: "Second Person",
            attachments: ["https://example.com/b.jpg"],
          },
        },
      ],
      orders: [],
    });
    const seen: Array<{ attachments: unknown; uid: string }> = [];
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      maxUpdatesPerRun: 1,
      logger: () => {},
      deleteTicketEvidence: async (attachments, uid) => {
        seen.push({ attachments, uid });
        return { ok: true, retryable: false, reason: "deleted", filesDeleted: 1 };
      },
    });

    // Only the committed first row may delete Storage evidence; the
    // budget-capped second row must stay byte-identical and retryable.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ uid: "u_first" });
    expect(summary.collections[0].truncated).toBe(true);
    expect(summary.collections[0].evidenceDeleted).toBe(1);
    expect(summary.collections[0].evidenceFailed).toBe(0);
    const first = fake.store.get("support_tickets/t_first");
    expect(first.piiAnonymisedAt).toBe("MOCK_SERVER_TS");
    expect(first.attachments).toBeUndefined();
    const second = fake.store.get("support_tickets/t_second");
    expect(second.customerName).toBe("Second Person");
    expect(second.attachments).toEqual(["https://example.com/b.jpg"]);
    expect(second.piiAnonymisedAt).toBeUndefined();
  });

  it("keeps the row unmarked and retryable when Firestore batch commit fails after evidence deletion", async () => {
    const fake = createFakeFirestore({
      support_tickets: [
        {
          id: "old_ticket",
          data: {
            createdAt: yearsAgo(4),
            customerId: "u_commit_fail",
            customerName: "Ada Lovelace",
            attachments: ["https://example.com/photo.jpg"],
          },
        },
      ],
      orders: [],
    });
    const failingDb: any = {
      collection: fake.db.collection,
      batch: () => {
        const inner = fake.db.batch();
        return {
          set: (ref: any, data: any, options?: any) => inner.set(ref, data, options),
          commit: async () => {
            throw new Error("simulated batch commit failure");
          },
        };
      },
    };
    const seen: Array<{ attachments: unknown; uid: string }> = [];
    const summary = await anonymiseAgedRecordsWorker({
      db: failingDb,
      now: () => NOW,
      logger: () => {},
      deleteTicketEvidence: async (attachments, uid) => {
        seen.push({ attachments, uid });
        return { ok: true, retryable: false, reason: "deleted", filesDeleted: 1 };
      },
    });

    // Evidence is deliberately deleted BEFORE the Firestore patch commit; a
    // commit failure must leave the row PII-bearing and unmarked so a retry
    // (idempotent Storage delete + fresh commit) still converges.
    expect(seen).toHaveLength(1);
    expect(summary.failed).toBe(1);
    expect(summary.collections[0].failed).toBe(true);
    expect(summary.collections[0].anonymised).toBe(0);
    const row = fake.store.get("support_tickets/old_ticket");
    expect(row.attachments).toEqual(["https://example.com/photo.jpg"]);
    expect(row.customerName).toBe("Ada Lovelace");
    expect(row.piiAnonymisedAt).toBeUndefined();
  });

  it("deletes the ticket's own Storage evidence before dropping its attachment references", async () => {
    const { resolveEvidenceBuckets } = await import("../src/modules/tickets/evidenceUrls");
    const bucket = resolveEvidenceBuckets()[0];
    const objectPath = "support-evidence/u_real/tkt_1/photo.jpg";
    const url = `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(objectPath)}?alt=media`;
    const fake = createFakeFirestore({
      support_tickets: [
        {
          id: "old_ticket",
          data: { createdAt: yearsAgo(4), customerId: "u_real", attachments: [url] },
        },
      ],
      orders: [],
    });

    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });

    expect(summary.collections[0].evidenceFailed).toBe(0);
    const row = fake.store.get("support_tickets/old_ticket");
    expect(row.attachments).toBeUndefined();
    expect(row.piiAnonymisedAt).toBe("MOCK_SERVER_TS");
  });

  it("anonymises an order's customer:<uid> requestedBy using the order owner (customerId or legacy userId)", async () => {
    const fake = createFakeFirestore({
      support_tickets: [],
      orders: [
        {
          id: "ord_customer",
          data: {
            createdAt: yearsAgo(9),
            customerId: "u_age_owner_1",
            userId: "u_age_owner_1",
            customerName: "Ada Lovelace",
            requestedBy: "customer:u_age_owner_1",
            cancellationReason: "changed my mind",
            totals: { grandTotal: 100 },
          },
        },
        {
          id: "ord_legacy_user",
          data: {
            createdAt: yearsAgo(9),
            userId: "u_age_owner_2",
            requestedBy: "customer:u_age_owner_2",
            totals: { grandTotal: 200 },
          },
        },
        {
          id: "ord_staff_marker",
          data: {
            createdAt: yearsAgo(9),
            customerId: "u_age_owner_3",
            requestedBy: "staff_9",
            totals: { grandTotal: 300 },
          },
        },
      ],
    });

    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });
    expect(summary.failed).toBe(0);

    const customerOrder = fake.store.get("orders/ord_customer");
    expect(customerOrder.requestedBy).toBe("customer:anonymised");
    expect(customerOrder.cancellationReason).toBe(REDACTED_TEXT);
    expect(customerOrder.customerName).toBeUndefined();
    expect(customerOrder.totals).toEqual({ grandTotal: 100 });

    const legacyOrder = fake.store.get("orders/ord_legacy_user");
    expect(legacyOrder.requestedBy).toBe("customer:anonymised");
    expect(legacyOrder.totals).toEqual({ grandTotal: 200 });

    // Staff-shaped markers are third-party data and must stay byte-identical.
    expect(fake.store.get("orders/ord_staff_marker").requestedBy).toBe("staff_9");
  });
});
