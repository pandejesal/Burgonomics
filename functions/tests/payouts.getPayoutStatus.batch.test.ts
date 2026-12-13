import { describe, it, expect, vi } from "vitest";

const { mockDb } = vi.hoisted(() => {
  const docRef = (col: string, id: string): any => ({
    id,
    path: `${col}/${id}`,
    get: async () => ({ id, exists: false, data: () => undefined }),
    set: async () => undefined,
  });
  const mockDb: any = {
    collection: (col: string) => ({ doc: (id?: string) => docRef(col, id as string) }),
    runTransaction: async (fn: any) => fn({ get: (r: any) => r.get() }),
  };
  return { mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => ({ __delete: true }),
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

import { getPayoutStatus } from "../src/modules/payouts/payoutService";

const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@burgonomics.in" };
const LEDGER_ID = "br_surat_2026-11";

function makeDb(opts: { withGetAll: boolean }) {
  const docs: Record<string, any> = {
    [LEDGER_ID]: {
      settledNetPaise: 12300,
      payoutIds: ["p1", "missing", "p2", "p3"],
    },
    p1: { id: "p1", status: "processed", amountPaise: 100 },
    p2: { id: "p2", status: "failed", amountPaise: 200 },
    p3: { id: "p3", status: "claimed", amountPaise: 300 },
  };
  const payoutGetIds: string[] = [];
  let active = 0;
  let maxActive = 0;
  const snapFor = (id: string) => ({
    id,
    exists: Object.prototype.hasOwnProperty.call(docs, id),
    data: () => docs[id],
  });
  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => ({
        id,
        path: `${col}/${id}`,
        get: async () => {
          if (id !== LEDGER_ID) {
            payoutGetIds.push(id);
            active += 1;
            maxActive = Math.max(maxActive, active);
            await Promise.resolve();
            active -= 1;
          }
          return snapFor(id);
        },
      }),
    }),
  };
  const getAll = vi.fn(async (...refs: any[]) => refs.map((r: any) => snapFor(r.id)));
  if (opts.withGetAll) db.getAll = getAll;
  return { db, getAll, payoutGetIds, maxActive: () => maxActive };
}

describe("getPayoutStatus payout batching", () => {
  it("reads all payouts via one getAll, preserving order and skipping missing docs", async () => {
    const { db, getAll, payoutGetIds } = makeDb({ withGetAll: true });

    const status = await getPayoutStatus({
      caller: OWNER,
      branchId: "br_surat",
      monthKey: "2026-11",
      db,
    });

    expect(getAll).toHaveBeenCalledTimes(1);
    expect(getAll.mock.calls[0].map((r: any) => r.id)).toEqual(["p1", "missing", "p2", "p3"]);
    expect(payoutGetIds).toEqual([]);
    expect(status.payouts.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    expect(status.settledNetPaise).toBe(12300);
  });

  it("falls back to concurrent reads when getAll is unavailable", async () => {
    const { db, payoutGetIds, maxActive } = makeDb({ withGetAll: false });

    const status = await getPayoutStatus({
      caller: OWNER,
      branchId: "br_surat",
      monthKey: "2026-11",
      db,
    });

    expect(status.payouts.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    // All four reads started before any resolved: not a serial loop.
    expect(payoutGetIds).toEqual(["p1", "missing", "p2", "p3"]);
    expect(maxActive()).toBe(4);
  });
});
