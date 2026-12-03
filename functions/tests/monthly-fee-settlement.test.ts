import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * F5a — the retired per-order Route settlement lane.
 *
 * The webhook confirm transaction used to stamp
 * `routeTransferStatus: "pending_retry"` + `routeTransferRetryCount: 0` when no
 * lane existed, so the retry worker could finish a crashed confirmation. The
 * worker and the lane are gone, so a confirmation now writes no settlement
 * field at all. These tests pin that: nothing is stamped for a fresh order, and
 * an existing lane is never overwritten by a confirmation.
 *
 * Hermetic: in-memory Firestore, mock gateway, no network.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
      } else {
        base[key] = value;
      }
    }
    savedDocs[path] = base;
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, opts?: any) => applyWrites(path, data, !!opts?.merge),
    };
  };

  const q = (col: string, filters: Array<{ field: string; op: string; value: any }> = [], max = Infinity): any => ({
    where: (field: string, op: string, value: any) =>
      q(col, [...filters, { field, op, value }], max),
    orderBy: () => q(col, filters, max),
    limit: (n: number) => q(col, filters, n),
    startAfter: () => q(col, filters, max),
    get: async () => {
      const docs = Object.keys(savedDocs)
        .filter((path) => path.startsWith(`${col}/`))
        .filter((path) =>
          filters.every(({ field, op, value }) => {
            const data = savedDocs[path] || {};
            const actual = field
              .split(".")
              .reduce((node: any, key: string) => node?.[key], data);
            if (op === "==") return actual === value;
            if (op === "<=") return Number(actual) <= Number(value);
            if (op === ">=") return Number(actual) >= Number(value);
            return false;
          })
        )
        .slice(0, max)
        .map((path) => {
          const id = path.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => savedDocs[path] };
        });
      return { empty: docs.length === 0, docs };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      ...q(col),
      doc: (id?: string) => docRef(col, id as string),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => "MOCK_DELETED",
    arrayUnion: (item: any) => [item],
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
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

import { webhookConfirmSettlementFields } from "../src/modules/payments/webhookHandler";
import { config } from "../src/config/env";

let prevMock: any;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = { mock: { ...config.mock } };
  config.mock.paymentGateway = true;
});

afterEach(() => {
  config.mock = { ...prevMock.mock };
});

describe("F5a retired per-order settlement lane", () => {
  it("writes no settlement stamp for an order with no lane yet", () => {
    const fields = webhookConfirmSettlementFields({});
    expect(fields).toEqual({});
    expect(fields).not.toHaveProperty("routeTransferStatus");
    expect(fields).not.toHaveProperty("routeTransferRetryCount");
    // A placed order without a lane is equally untouched: the retired lane had
    // no drainer, so a confirmation must not park one.
    expect(webhookConfirmSettlementFields({ status: { code: "PLACED" } })).toEqual({});
  });

  it("never overwrites an existing settlement lane", () => {
    for (const status of [
      "transferred",
      "transferring",
      "pending_retry",
      "not_required",
      "needs_reconciliation",
      "failed",
    ]) {
      expect(
        webhookConfirmSettlementFields({ routeTransferStatus: status })
      ).toEqual({});
    }
  });
});
