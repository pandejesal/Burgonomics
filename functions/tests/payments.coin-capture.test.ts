import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * P1-H capture: the reservation and the balance debit are ONE money move.
 *
 * The defect these tests pin: the transaction only DECIDED (consume / already /
 * released / legacy) and the debit then ran OUTSIDE it, clamped to whatever
 * balance was left. A spend that landed between the two steps, or a legacy
 * intent with no reservation at all, took a different number of coins than the
 * discount had been honoured for.
 *
 * The rig below is an optimistic-concurrency Firestore double: every read is
 * snapshotted, a write only lands if nothing it read changed meanwhile, and a
 * conflicting attempt is RE-RUN (as Firestore retries). That is what makes the
 * double-debit race testable here instead of only in production.
 */
const { mockDb, docs, committed } = vi.hoisted(() => {
  const docs = new Map<string, any>();
  /** Committed writes only — a retried attempt that conflicts records nothing. */
  const committed: Array<{ path: string; data: any }> = [];

  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    const next =
      merge &&
      existing &&
      typeof existing === "object" &&
      typeof data === "object" &&
      !Array.isArray(data)
        ? { ...existing, ...data }
        : { ...data };
    docs.set(path, next);
    committed.push({ path, data: clone(next) });
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => clone(docs.get(path)),
        ref: docRef(col, id),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      update: async (data: any) => applyWrite(path, data, true),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
    runTransaction: vi.fn(async (fn: any) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge: boolean }> = [];
        const result = await fn({
          get: async (ref: any) => {
            reads.set(ref.path, JSON.stringify(docs.get(ref.path) ?? null));
            return {
              exists: docs.has(ref.path),
              data: () => clone(docs.get(ref.path)),
              ref,
            };
          },
          set: (ref: any, data: any, opts?: any) =>
            writes.push({ path: ref.path, data, merge: !!opts?.merge }),
          update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
        });
        const conflicted = [...reads.entries()].some(
          ([path, snapshot]) => JSON.stringify(docs.get(path) ?? null) !== snapshot
        );
        if (conflicted) continue;
        for (const write of writes) applyWrite(write.path, write.data, write.merge);
        return result;
      }
      const err: any = new Error("ABORTED: too many transaction retries");
      err.code = 10;
      throw err;
    }),
  };

  return { mockDb, docs, committed };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

import { debitRedeemedCoinsIfReserved } from "../src/modules/payments/coinCapture";
import { coinReservationId } from "../src/modules/payments/coinReservations";

const CUSTOMER = "cust_capture_1";
const customerPath = `customers/${CUSTOMER}`;
const accountPath = `coin_reservation_accounts/${CUSTOMER}`;

const ledgerPath = (razorpayOrderId: string) =>
  `coin_transactions/coin_redemption_${razorpayOrderId}`;
const reservationPath = (razorpayOrderId: string) =>
  `coin_reservations/${coinReservationId(razorpayOrderId)}`;

const seedCustomer = (loyaltyPoints: number) => {
  docs.set(customerPath, { id: CUSTOMER, loyaltyPoints });
};

const seedReservation = (
  razorpayOrderId: string,
  overrides: Record<string, any> = {}
) => {
  const reservation = {
    customerId: CUSTOMER,
    coins: 60,
    orderId: "ord_capture",
    razorpayOrderId,
    status: "reserved",
    reservedAtMs: Date.now() - 60_000,
    expiresAtMs: Date.now() + 60 * 60 * 1000,
    ...overrides,
  };
  docs.set(reservationPath(razorpayOrderId), reservation);
  docs.set(accountPath, {
    customerId: CUSTOMER,
    reservations: {
      [coinReservationId(razorpayOrderId)]: {
        coins: reservation.coins,
        expiresAtMs: reservation.expiresAtMs,
      },
    },
  });
  return reservation;
};

const balanceWrites = () => committed.filter((write) => write.path === customerPath);

describe("P1-H capture: consume and debit are one transaction", () => {
  beforeEach(() => {
    docs.clear();
    committed.length = 0;
    mockDb.runTransaction.mockClear();
  });

  it("a spend that lands across the commit cannot shrink the debit", async () => {
    seedCustomer(100);
    seedReservation("rzp_split_1");

    // Simulate another worker spending the balance WHILE the capture is in
    // flight, by injecting the spend at each transaction boundary. When the
    // money move is split in two transactions the spend lands BETWEEN them and
    // the debit clamps; as one commit it can only land before or after.
    const originalTransaction = mockDb.runTransaction.getMockImplementation()!;
    let boundaries = 0;
    mockDb.runTransaction.mockImplementation(async (fn: any) => {
      const result = await originalTransaction(fn);
      boundaries += 1;
      if (boundaries === 1) {
        // An external write (a staff adjustment bypasses the reservation
        // ledger), applied straight to the store, not through a transaction.
        const customer = docs.get(customerPath);
        docs.set(customerPath, {
          ...customer,
          loyaltyPoints: Math.max(0, customer.loyaltyPoints - 70),
        });
      }
      return result;
    });

    try {
      const result = await debitRedeemedCoinsIfReserved({
        customerId: CUSTOMER,
        orderId: "ord_capture",
        razorpayOrderId: "rzp_split_1",
      });

      expect(result.debited).toBe(60);
      expect(docs.get(ledgerPath("rzp_split_1")).delta).toBe(-60);
      expect(docs.get(reservationPath("rzp_split_1")).status).toBe("consumed");
    } finally {
      mockDb.runTransaction.mockImplementation(originalTransaction);
    }
  });

  it("fails closed on a reservation with an unrecognised status", async () => {
    seedCustomer(100);
    seedReservation("rzp_odd_1", { status: "reserved_by_a_future_version" });

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_odd_1",
    });

    expect(result.reason).toBe("reservation_released");
    expect(result.debited).toBe(0);
    expect(balanceWrites()).toEqual([]);
    expect(docs.get(ledgerPath("rzp_odd_1"))).toBeUndefined();
  });

  it("debits exactly the reserved coins and consumes the reservation", async () => {
    seedCustomer(100);
    seedReservation("rzp_live_1");

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_live_1",
    });

    expect(result).toMatchObject({
      debited: 60,
      balanceAfter: 40,
      alreadyDone: false,
      reason: "debited",
    });
    expect(docs.get(customerPath).loyaltyPoints).toBe(40);
    expect(docs.get(reservationPath("rzp_live_1")).status).toBe("consumed");
    // The ledger row is the shape `restoreRedeemedCoins` reads back (PAY-03).
    expect(docs.get(ledgerPath("rzp_live_1"))).toMatchObject({
      customerId: CUSTOMER,
      delta: -60,
      balanceAfter: 40,
      type: "redemption",
      orderId: "ord_capture",
      razorpayOrderId: "rzp_live_1",
    });
    // The held coins are released from the per-customer aggregate, so the
    // consumed entry can never be counted as available again. (MOCK_DELETE is
    // what the mocked FieldValue.delete() returns; a value left in place would
    // keep the coins locked forever.)
    expect(docs.get(accountPath).reservations[coinReservationId("rzp_live_1")]).toBe(
      "MOCK_DELETE"
    );
    // ONE transaction: consume and debit share a single commit. The old shape
    // needed two (decide, then debit) — that gap is the defect, so splitting it
    // again must fail here.
    expect(mockDb.runTransaction).toHaveBeenCalledTimes(1);
  });

  it("refuses a partial debit instead of calling a drained reservation funded", async () => {
    // A staff adjustment can still drain a held balance. The capture lane must
    // NOT take 30 of 60 and consume the reservation as fully spent: that would
    // honour a 60-coin discount for 30 coins. It moves nothing and leaves the
    // hold live so the caller compensates with a refund.
    seedCustomer(30);
    seedReservation("rzp_short_1");

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_short_1",
    });

    expect(result).toMatchObject({ debited: 0, balanceAfter: 30, alreadyDone: false });
    expect(docs.get(customerPath).loyaltyPoints).toBe(30);
    expect(docs.get(ledgerPath("rzp_short_1"))).toBeUndefined();
    expect(docs.get(reservationPath("rzp_short_1")).status).toBe("reserved");
  });

  it("two concurrent captures debit the reservation EXACTLY once", async () => {
    seedCustomer(100);
    seedReservation("rzp_race_1");

    const capture = () =>
      debitRedeemedCoinsIfReserved({
        customerId: CUSTOMER,
        orderId: "ord_capture",
        razorpayOrderId: "rzp_race_1",
      });

    // Both callers believe they own the same captured payment (webhook replay
    // racing verify) — the classic two-step double-debit window.
    const results = await Promise.all([capture(), capture()]);

    for (const result of results) {
      expect(result.reason).toBe("debited");
      // The replay reports the debit that actually happened, never a second one.
      expect(result.debited).toBe(60);
    }
    // One real debit, one replay of its ledger row.
    expect(results.map((r) => r.alreadyDone).sort()).toEqual([false, true]);

    // Exactly one balance write and one ledger row: the losing transaction
    // retried, saw the winner's row, and moved nothing.
    expect(balanceWrites()).toHaveLength(1);    expect(docs.get(customerPath).loyaltyPoints).toBe(40);
    expect(
      [...docs.keys()].filter((path) => path.startsWith("coin_transactions/"))
    ).toEqual([ledgerPath("rzp_race_1")]);
    expect(docs.get(reservationPath("rzp_race_1")).status).toBe("consumed");
  });

  it("a released reservation debits NOTHING and reports reservation_released", async () => {
    seedCustomer(100);
    seedReservation("rzp_rel_1", {
      status: "released",
      releasedAtMs: Date.now() - 1_000,
      releaseReason: "intent_cancelled",
    });

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_rel_1",
    });

    expect(result).toEqual({
      debited: 0,
      balanceAfter: 0,
      alreadyDone: true,
      reason: "reservation_released",
    });
    expect(balanceWrites()).toEqual([]);
    expect(docs.get(customerPath).loyaltyPoints).toBe(100);
    expect(docs.get(ledgerPath("rzp_rel_1"))).toBeUndefined();
    expect(docs.get(reservationPath("rzp_rel_1")).status).toBe("released");
  });

  it("an expired reservation is treated as released and debits nothing", async () => {
    seedCustomer(100);
    seedReservation("rzp_expired_1", { expiresAtMs: Date.now() - 1_000 });

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_expired_1",
    });

    expect(result.reason).toBe("reservation_released");
    expect(result.debited).toBe(0);
    expect(balanceWrites()).toEqual([]);
    expect(docs.get(ledgerPath("rzp_expired_1"))).toBeUndefined();
  });

  it("no reservation means no debit — the free-form coin claim cannot be taken", async () => {
    seedCustomer(100);
    // A legacy intent that still claims a 25-coin discount, with no reservation
    // behind it. The old fallback debited whatever the caller named.
    docs.set("payment_intents/key_legacy_1", {
      razorpayOrderId: "rzp_legacy_1",
      customerId: CUSTOMER,
      pricing: { loyaltyDiscount: 25, grandTotal: 500 },
    });

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_legacy_1",
    });

    expect(result).toEqual({
      debited: 0,
      balanceAfter: 0,
      alreadyDone: true,
      reason: "nothing_reserved",
    });
    expect(balanceWrites()).toEqual([]);
    expect(docs.get(customerPath).loyaltyPoints).toBe(100);
    expect(docs.get(ledgerPath("rzp_legacy_1"))).toBeUndefined();
  });

  it("refuses to debit when the reservation belongs to another customer", async () => {
    seedCustomer(100);
    seedReservation("rzp_other_1", { customerId: "cust_somebody_else" });
    docs.set("customers/cust_somebody_else", { id: "cust_somebody_else", loyaltyPoints: 100 });

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_other_1",
    });

    expect(result.reason).toBe("nothing_reserved");
    expect(result.debited).toBe(0);
    expect(balanceWrites()).toEqual([]);
    expect(docs.get("customers/cust_somebody_else").loyaltyPoints).toBe(100);
    expect(docs.get(ledgerPath("rzp_other_1"))).toBeUndefined();
  });

  it("completes the debit when the OLD two-step path consumed a reservation without one", async () => {
    // State a crashed capture could leave behind: reservation consumed, ledger
    // row missing. The debit must still be exactly the reserved coins, once.
    seedCustomer(100);
    seedReservation("rzp_half_1", { status: "consumed", consumedAtMs: Date.now() - 5_000 });

    const result = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_half_1",
    });

    expect(result).toMatchObject({ debited: 60, balanceAfter: 40, alreadyDone: false });
    expect(docs.get(customerPath).loyaltyPoints).toBe(40);
    expect(docs.get(ledgerPath("rzp_half_1")).delta).toBe(-60);

    // A retry of the same repair replays instead of debiting twice.
    const replay = await debitRedeemedCoinsIfReserved({
      customerId: CUSTOMER,
      orderId: "ord_capture",
      razorpayOrderId: "rzp_half_1",
    });
    expect(replay).toMatchObject({ debited: 60, alreadyDone: true });
    expect(docs.get(customerPath).loyaltyPoints).toBe(40);
    expect(balanceWrites()).toHaveLength(1);
  });

  it("is a no-op for guests and for a missing gateway order id", async () => {
    seedCustomer(100);

    await expect(
      debitRedeemedCoinsIfReserved({
        customerId: "guest",
        orderId: "ord_capture",
        razorpayOrderId: "rzp_guest_1",
      })
    ).resolves.toMatchObject({ debited: 0, alreadyDone: true, reason: "guest" });

    await expect(
      debitRedeemedCoinsIfReserved({
        customerId: CUSTOMER,
        orderId: "ord_capture",
        razorpayOrderId: "",
      })
    ).resolves.toMatchObject({ debited: 0, alreadyDone: true, reason: "nothing_reserved" });

    expect(balanceWrites()).toEqual([]);
    // Neither no-op opened a transaction at all.
    expect(mockDb.runTransaction).not.toHaveBeenCalled();
  });
});
