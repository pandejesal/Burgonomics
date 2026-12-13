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
        queryCalls.push({ collection: name, cutoffMs: millisOf(cutoff), limit });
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
  it("anonymises tickets >3y and orders >8y, skips marked/fresh, records ops counts", async () => {
    const fake = createFakeFirestore(seed());
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });

    expect(summary.failed).toBe(0);
    expect(summary.anonymised).toBe(2);
    expect(summary.skipped).toBe(2); // one already-marked per collection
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
    expect(fake.store.get("support_tickets/marked_ticket").customerName).toBe("Ada Lovelace");
    expect(fake.store.get("orders/marked_order").customerName).toBe("Ada Lovelace");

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
    expect(ops).toMatchObject({ anonymised: 2, skipped: 2, failed: 0 });
    expect(ops.collections.support_tickets).toMatchObject({ years: 3, anonymised: 1, skipped: 1 });
    expect(ops.collections.orders).toMatchObject({ years: 8, anonymised: 1, skipped: 1 });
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
});
