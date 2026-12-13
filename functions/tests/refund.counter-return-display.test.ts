import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * displayCounterReturn must never fabricate ₹0 for unreadable/legacy money
 * fields: a till receipt showing outstandingPaise 0 while cash is still owed
 * hides the debt. Only parsed amounts surface; when none parse, the whole
 * counterReturn is omitted. Genuine recorded 0s still emit.
 */
const h = vi.hoisted(() => {
  const state: { docs: any[] } = { docs: [] };
  const query: any = {
    orderBy: () => query,
    limit: () => query,
    startAfter: () => query,
    get: async () => ({ docs: state.docs }),
  };
  const db: any = {
    collection: (col: string) =>
      col === "refunds"
        ? query
        : { doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) },
  };
  return { state, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));

import { listRefundsForStaff } from "../src/modules/payments/refundRequests";

const SUPPORT = { uid: "support_1", role: "support", branchIds: [] } as any;

function seed(counterReturn: unknown, topLevel: Record<string, unknown> = {}) {
  h.state.docs = [
    {
      id: "rf_1",
      data: () => ({
        status: "PENDING",
        amountPaise: 5_000,
        createdAt: 1_765_100_000_000,
        counterReturn,
        ...topLevel,
      }),
    },
  ];
}

async function listOne() {
  const { refunds } = await listRefundsForStaff({ caller: SUPPORT, limit: 1 });
  expect(refunds).toHaveLength(1);
  return refunds[0];
}

beforeEach(() => {
  h.state.docs = [];
});

describe("counterReturn display: no fabricated zeros", () => {
  it("omits counterReturn entirely when no money field parses (legacy/unreadable)", async () => {
    seed({
      outstandingBeforePaise: "5000",
      returnedPaise: Number.NaN,
      outstandingPaise: { amount: 5000 },
      fullyReturned: false,
      returnMethod: "cash",
    });
    const row = await listOne();
    expect(row).not.toHaveProperty("counterReturn");
  });

  it("omits counterReturn for an empty legacy object", async () => {
    seed({});
    expect(await listOne()).not.toHaveProperty("counterReturn");
  });

  it("emits only the parsed amount when some fields are unreadable", async () => {
    seed(
      {
        outstandingBeforePaise: 5_000,
        returnedPaise: "bad",
        fullyReturned: "yes" as unknown as boolean,
        returnMethod: "card" as unknown as "cash",
      },
      { returnMethod: "cash" }
    );
    const row = await listOne();
    expect(row.counterReturn).toEqual({
      outstandingBeforePaise: 5_000,
      fullyReturned: false,
      returnMethod: "cash",
    });
    expect(row.counterReturn).not.toHaveProperty("returnedPaise");
    expect(row.counterReturn).not.toHaveProperty("outstandingPaise");
  });

  it("does not fabricate outstandingPaise 0 when only returnedPaise parses", async () => {
    seed({ returnedPaise: 2_000, fullyReturned: false });
    const row = await listOne();
    expect(row.counterReturn).toEqual({ returnedPaise: 2_000, fullyReturned: false });
    expect(row.counterReturn).not.toHaveProperty("outstandingPaise");
  });

  it("still emits genuine recorded zeros", async () => {
    seed({
      outstandingBeforePaise: 5_000,
      returnedPaise: 5_000,
      outstandingPaise: 0,
      fullyReturned: true,
      returnMethod: "upi",
    });
    const row = await listOne();
    expect(row.counterReturn).toEqual({
      outstandingBeforePaise: 5_000,
      returnedPaise: 5_000,
      outstandingPaise: 0,
      fullyReturned: true,
      returnMethod: "upi",
    });
  });
});
