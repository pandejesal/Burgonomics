import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Audit edge 5 (Low): the `awaiting_capture` sweep read ONE fixed 50-document
 * page and had no cursor — unlike `captureRecovery.ts` and
 * `expireUnpaidOrders.ts`. With more than 50 parked holds, every order past the
 * first page was starved for ever (the sweep reported `scanned: 50` as if that
 * were the whole lane).
 *
 * Contract pinned here:
 *   1. a parked lane larger than one page is fully scanned (keyset cursor);
 *   2. resolvable holds behind a full page of still-authorized ones ARE reached
 *      in the same tick — the starvation the single page caused;
 *   3. the page bound is reported, not silently treated as a drained lane.
 *
 * NO NETWORK and no secrets: the gateway is the module's own fetch seam.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const control = {
    snapshots: [] as any[],
    snapshotOptions: [] as any[],
    /** Injected write failure: the `call`-th `set` on `path` throws. */
    failSet: null as null | { path: string; call: number },
    /** Injected TRANSACTION write failure on `path` (aborts the whole tx). */
    failTxSet: null as null | { path: string },
    setCalls: new Map<string, number>(),
    reset() {
      docs.clear();
      this.snapshots = [];
      this.snapshotOptions = [];
      this.failSet = null;
      this.failTxSet = null;
      this.setCalls.clear();
    },
  };

  const clone = (value: any) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, clone(merge ? { ...(docs.get(path) ?? {}), ...data } : data));
  };

  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => clone(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => {
        const call = (control.setCalls.get(path) ?? 0) + 1;
        control.setCalls.set(path, call);
        if (control.failSet && control.failSet.path === path && control.failSet.call === call) {
          throw new Error(`injected write failure for ${path} (set #${call})`);
        }
        apply(path, data, options?.merge);
      },
      update: async (data: any) => apply(path, data, true),
    };
    return self;
  };

  const queryBuilder = (collection: string, filter: { field: string; value: any }) => {
    const state = { after: "", max: Infinity };
    const rows = () => {
      let list = [...docs.entries()]
        .filter(([path]) => path.startsWith(`${collection}/`))
        .map(([path, data]) => ({ id: path.slice(collection.length + 1), data }))
        .filter(({ data }) => {
          const nested = filter.field.split(".").reduce((acc: any, key) => acc?.[key], data);
          return Array.isArray(filter.value) ? filter.value.includes(nested) : nested === filter.value;
        });
      list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return state.after ? list.filter(({ id }) => id > state.after) : list;
    };
    const builder: any = {
      orderBy: () => builder,
      startAfter: (cursor: any) => {
        state.after = typeof cursor === "string" ? cursor : String(cursor?.id ?? "");
        return builder;
      },
      limit: (n: number) => {
        state.max = n;
        return builder;
      },
      get: async () => {
        const found = rows().slice(0, state.max === Infinity ? undefined : state.max);
        return {
          empty: found.length === 0,
          docs: found.map((row) => ({ id: row.id, ref: ref(collection, row.id), data: () => clone(row.data) })),
        };
      },
    };
    return builder;
  };

  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (field: string, _op: string, value: any) => queryBuilder(name, { field, value }),
      orderBy: () => queryBuilder(name, { field: "", value: undefined }),
    }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) => {
          if (control.failTxSet && control.failTxSet.path === reference.path) {
            throw new Error(`injected transaction write failure for ${reference.path}`);
          }
          pending.push(() => apply(reference.path, data, options?.merge));
        },
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };

  return { docs, control, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldPath = { documentId: () => "__name__" };
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }],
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
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, options?: any) => {
      h.control.snapshots.push(snapshot);
      h.control.snapshotOptions.push(options);
      return "snap";
    }),
  };
});

import {
  sweepAwaitingCaptureOrders,
  __setAwaitingCaptureFetchForTests,
  AWAITING_CAPTURE_SCAN_LIMIT,
} from "../src/modules/payments/awaitingCaptureSweep";
import { config } from "../src/config/env";

const oldIso = new Date(Date.now() - 35 * 60_000).toISOString();

function park(orderId: string) {
  h.docs.set(`orders/${orderId}`, {
    id: orderId,
    createdAt: oldIso,
    placedAt: oldIso,
    branchId: "branch_a",
    customerId: "cust_qa",
    paymentMethod: "online",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    paymentStatus: "awaiting_capture",
    "payment.status": "awaiting_capture",
    payment: {
      method: "online",
      status: "awaiting_capture",
      awaitingCapturePaymentId: `pay_${orderId}`,
      awaitingCaptureSince: Date.now() - 35 * 60_000,
    },
  });
}

let previousMockGateway = true;

beforeEach(() => {
  h.control.reset();
  previousMockGateway = config.mock.paymentGateway;
  config.mock.paymentGateway = false;
});

afterEach(() => {
  __setAwaitingCaptureFetchForTests(null);
  config.mock.paymentGateway = previousMockGateway;
});

describe("awaiting_capture sweep pages the parked lane", () => {
  it("resolves all 60 parked orders across consecutive ticks", async () => {
    for (let i = 1; i <= 60; i += 1) park(`ord_aw_${String(i).padStart(3, "0")}`);
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: "failed",
    }));

    const first = await sweepAwaitingCaptureOrders();
    const second = await sweepAwaitingCaptureOrders();

    expect(first.resolved + second.resolved).toBe(60);
    for (let i = 1; i <= 60; i += 1) {
      expect(h.docs.get(`orders/ord_aw_${String(i).padStart(3, "0")}`).paymentStatus).toBe("failed");
    }
    // Bounded paging, but the whole lane fit: no cap was hit.
    expect(first.pageCapped ?? false).toBe(false);
  });

  it("reaches resolvable holds that sit behind a full page of authorized ones", async () => {
    // A full first page of holds that CANNOT be resolved must not hide the
    // resolvable tail: with the old single fixed page the tail was never read.
    const authorized = AWAITING_CAPTURE_SCAN_LIMIT - 5; // leaves 5 tail slots on page 1
    for (let i = 1; i <= authorized; i += 1) park(`ord_hold_${String(i).padStart(3, "0")}`);
    for (let i = 1; i <= 15; i += 1) park(`ord_tail_${String(i).padStart(3, "0")}`);
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: paymentId.includes("ord_tail") ? "failed" : "authorized",
    }));

    const stats = await sweepAwaitingCaptureOrders();

    expect(stats.scanned).toBe(authorized + 15);
    expect(stats.stillAuthorized).toBe(authorized);
    expect(stats.resolved).toBe(15);
    for (let i = 1; i <= 15; i += 1) {
      expect(h.docs.get(`orders/ord_tail_${String(i).padStart(3, "0")}`).paymentStatus).toBe("failed");
    }
  });

  it("reports the page bound instead of pretending the lane was drained", async () => {
    const total = AWAITING_CAPTURE_SCAN_LIMIT * 11; // more than the per-tick page bound
    for (let i = 1; i <= total; i += 1) park(`ord_many_${String(i).padStart(4, "0")}`);
    const fetched: string[] = [];
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => {
      fetched.push(paymentId);
      return { id: paymentId, status: "authorized" };
    });

    const stats = await sweepAwaitingCaptureOrders();

    expect(stats.pageCapped).toBe(true);
    expect(stats.scanned).toBeLessThanOrEqual(AWAITING_CAPTURE_SCAN_LIMIT * 10);
    expect(
      h.control.snapshots.some((s) => /page cap|not fully scanned/i.test(String(s.message)))
    ).toBe(true);
    // Deterministic row id: a lane that stays over the cap must not add a new
    // random-id snapshot every tick (W24-R6-01).
    expect(
      h.control.snapshotOptions.some(
        (options) => options?.snapshotId === "err_awaiting_capture_page_cap"
      )
    ).toBe(true);
    // Forward progress: a healthy capped tick persists the end of its window,
    // and the next tick resumes exactly there instead of re-scanning it.
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe("ord_many_0500");
    fetched.length = 0;
    const next = await sweepAwaitingCaptureOrders();
    expect(next.pageCapped ?? false).toBe(false);
    expect(fetched[0]).toBe("pay_ord_many_0501");
    expect(fetched).toHaveLength(50);
    // The drained lane resets the cursor to the head for the tick after.
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe("");
  });

  it("persists the cursor only up to the last order it fully processed (W25-R6-01)", async () => {
    for (let i = 1; i <= 60; i += 1) park(`ord_c_${String(i).padStart(3, "0")}`);
    const fetched: string[] = [];
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => {
      fetched.push(paymentId);
      return { id: paymentId, status: "authorized" };
    });
    // The 3rd order's first write throws: its processing fails.
    h.control.failSet = { path: "orders/ord_c_003", call: 1 };

    const first = await sweepAwaitingCaptureOrders();

    expect(first.failed).toBe(1);
    // Orders 1-2 were fully processed, order 3 was not: the cursor stops
    // BEFORE it. The old code persisted the end of the scan (and a short page
    // reset it to the head), so an unprocessed order could sit behind it.
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe("ord_c_002");

    h.control.failSet = null;
    fetched.length = 0;
    const second = await sweepAwaitingCaptureOrders();

    expect(second.failed).toBe(0);
    // The next tick RESUMES at the unprocessed order, not after it.
    expect(fetched[0]).toBe("pay_ord_c_003");
    expect(fetched).not.toContain("pay_ord_c_001");
    expect(fetched).not.toContain("pay_ord_c_002");
  });

  it("keeps the cursor where the tick started when the first order fails", async () => {
    h.docs.set("scheduler_locks/awaiting-capture-cursor", { cursorId: "ord_c_000" });
    for (let i = 1; i <= 60; i += 1) park(`ord_c_${String(i).padStart(3, "0")}`);
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: "authorized",
    }));
    h.control.failSet = { path: "orders/ord_c_001", call: 1 };

    const stats = await sweepAwaitingCaptureOrders();

    expect(stats.failed).toBe(1);
    // Nothing before the failed order was processed, so the pre-read cursor is
    // kept verbatim (the short page must not reset it to the head).
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe("ord_c_000");
  });

  it("does not count a delivered page as a sweep failure when its marker write fails", async () => {
    park("ord_marker_001");
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: "captured",
    }));
    // 1st set on the order = the checked-at stamp, 2nd = the suppression marker.
    h.control.failSet = { path: "orders/ord_marker_001", call: 2 };

    const stats = await sweepAwaitingCaptureOrders();

    expect(stats.capturedNeedsReconcile).toBe(1);
    // The page was delivered; a lost marker only means it may page again next
    // tick, never that the order was unprocessed.
    expect(stats.failed).toBe(0);
    expect(h.docs.get("orders/ord_marker_001").awaitingCaptureCapturedAlertedAt).toBeUndefined();
    expect(
      h.control.snapshots.some((s) => String(s.message).includes("ord_marker_001"))
    ).toBe(true);
  });

  it("does not count a delivered hold page as a sweep failure when its marker write fails (W26-R6 P3-1)", async () => {
    // A cursor BEFORE the order makes "not blocked" observable: a blocked
    // tick would keep it, a healthy tick persists the end of its scan.
    h.docs.set("scheduler_locks/awaiting-capture-cursor", { cursorId: "ord_a_000" });
    park("ord_a_100");
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: "authorized",
    }));
    // 1st set on the order = the checked-at stamp, 2nd = the suppression marker.
    h.control.failSet = { path: "orders/ord_a_100", call: 2 };
    const holdPages = () =>
      h.control.snapshotOptions.filter(
        (options) => options?.snapshotId === "err_awaiting_capture_hold_ord_a_100"
      ).length;

    const stats = await sweepAwaitingCaptureOrders();

    expect(stats.stillAuthorized).toBe(1);
    // The page WAS delivered: losing its marker is not an unprocessed order.
    expect(stats.failed).toBe(0);
    expect(h.docs.get("orders/ord_a_100").awaitingCaptureAlertedAt).toBeUndefined();
    // The cursor advanced past the order (drained lane -> head reset) instead
    // of being blocked at the pre-tick value.
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe("");
    expect(holdPages()).toBe(1);

    // The marker is absent, so the next tick may page the live hold again.
    await sweepAwaitingCaptureOrders();
    expect(holdPages()).toBe(2);
  });

  it("resolves the park case in the release transaction, so a failed case write keeps the order retryable (W26-R6 P3-2)", async () => {
    park("ord_park_tx");
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: "authorized",
    }));
    const first = await sweepAwaitingCaptureOrders();
    expect(first.stillAuthorized).toBe(1);
    expect(h.docs.get("unmatched_payments/ump_awaiting_ord_park_tx")?.status).toBe(
      "needs_review"
    );

    // The hold is gone, but the park-case write cannot commit.
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => ({
      id: paymentId,
      status: "failed",
    }));
    h.control.failTxSet = { path: "unmatched_payments/ump_awaiting_ord_park_tx" };
    const second = await sweepAwaitingCaptureOrders();

    expect(second.failed).toBe(1);
    expect(second.resolved).toBe(0);
    // The release aborted WITH the case write: the order is still in the lane,
    // so the next tick retries both. Never a released order with an open case.
    expect(h.docs.get("orders/ord_park_tx").paymentStatus).toBe("awaiting_capture");
    expect(h.docs.get("unmatched_payments/ump_awaiting_ord_park_tx").status).toBe(
      "needs_review"
    );

    h.control.failTxSet = null;
    const third = await sweepAwaitingCaptureOrders();

    expect(third.resolved).toBe(1);
    expect(h.docs.get("orders/ord_park_tx").paymentStatus).toBe("failed");
    expect(h.docs.get("unmatched_payments/ump_awaiting_ord_park_tx").status).toBe("resolved");
  });

  it("stops at its time budget and resumes from the last fully processed order (W26-R6 P3-3)", async () => {
    for (let i = 1; i <= 500; i += 1) park(`ord_slow_${String(i).padStart(4, "0")}`);
    let fakeNow = 0;
    const clock = () => fakeNow;

    __setAwaitingCaptureFetchForTests(async (paymentId: string) => {
      fakeNow += 1_000; // each gateway read costs 1s of the budget
      return { id: paymentId, status: "authorized" };
    });

    const first = await sweepAwaitingCaptureOrders(Date.now(), { clock, budgetMs: 5_000 });

    expect(first.deadlineHit).toBe(true);
    expect(first.stillAuthorized).toBe(5);
    // The cursor resumes AFTER the last FULLY processed order, so the orders
    // this tick did not reach are read by the next one (never skipped) and the
    // tick cannot be killed by the schedule timeout before persisting it.
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe(
      "ord_slow_0005"
    );
    expect(
      h.control.snapshotOptions.some(
        (options) => options?.snapshotId === "err_awaiting_capture_deadline"
      )
    ).toBe(true);

    fakeNow = 0;
    const fetched: string[] = [];
    __setAwaitingCaptureFetchForTests(async (paymentId: string) => {
      fetched.push(paymentId);
      fakeNow += 1_000;
      return { id: paymentId, status: "authorized" };
    });
    const second = await sweepAwaitingCaptureOrders(Date.now(), { clock, budgetMs: 5_000 });

    // The next tick starts exactly after the persisted resume point: the tail
    // keeps moving instead of the same prefix being re-read for ever.
    expect(fetched[0]).toBe("pay_ord_slow_0006");
    expect(second.deadlineHit).toBe(true);
    expect(h.docs.get("scheduler_locks/awaiting-capture-cursor").cursorId).toBe(
      "ord_slow_0010"
    );
  });
});
