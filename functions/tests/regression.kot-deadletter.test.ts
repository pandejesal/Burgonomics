import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression: a dead-lettered KOT (`petpoojaStatus: "failed"` +
 * `kotSyncFailed: true`, no POS acceptance) must stay staff-visible without
 * ever being blindly re-POSTed:
 *
 *   1. the dead-letter alert lane scans it and alerts the branch ONCE
 *      (its own durable markers — the generic 2m/5m markers consumed while
 *      the order was still `pending_retry` must not suppress this);
 *   2. it escalates to the staff topic exactly once after the wait;
 *   3. a direct `pushOrderToPetpooja` still refuses (returns false, no
 *      vendor POST) at every point before a staff decision;
 *   4. in-branch staff can resolve it — `printed` settles it, `retry`
 *      re-queues exactly one deliberate push through the retry worker.
 *
 * The alert-escalation and resolve behaviours are pinned separately for
 * other parked states elsewhere; this file pins them end-to-end for the
 * dead-lettered shape specifically, in lifecycle order.
 */
const { mockDb, savedDocs, messagingSendSpy } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const messagingSendSpy = vi.fn(async () => "mock_msg_id");

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
      update: vi.fn(async (data: any) => {
        if (!savedDocs[path]) throw new Error(`Document ${path} does not exist`);
        savedDocs[path] = { ...savedDocs[path], ...data };
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, val: any) => {
        const queryBuilder = (
          filters: Array<{ field: string; val: any }>,
          sortField?: string,
          sortDir: string = "asc",
          limitCount?: number
        ): any => ({
          where: (f: string, _o: string, v: any) =>
            queryBuilder([...filters, { field: f, val: v }], sortField, sortDir, limitCount),
          orderBy: (sf: string, dir: string = "asc") =>
            queryBuilder(filters, sf, dir, limitCount),
          limit: (n: number) => queryBuilder(filters, sortField, sortDir, n),
          startAfter: () => queryBuilder(filters, sortField, sortDir, limitCount),
          get: async () => {
            let matched = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => ({
                id: p.slice(col.length + 1),
                ref: docRef(col, p.slice(col.length + 1)),
                data: () => data,
              }))
              .filter((d) => filters.every((f) => d.data()[f.field] === f.val));
            if (sortField) {
              matched = matched.sort((a, b) => {
                const va = a.data()[sortField] || 0;
                const vb = b.data()[sortField] || 0;
                return sortDir === "desc" ? (vb > va ? 1 : -1) : (va > vb ? 1 : -1);
              });
            }
            if (typeof limitCount === "number") matched = matched.slice(0, limitCount);
            return { docs: matched, empty: matched.length === 0 };
          },
        });
        return queryBuilder([{ field, val }]);
      },
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  return { mockDb, savedDocs, messagingSendSpy };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  const messagingStub = { send: messagingSendSpy };
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => messagingStub),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => messagingStub),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

// The source imports the modular subpath entrypoints, so project the legacy
// root-namespace double above onto each of them.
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

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import {
  pushOrderToPetpooja,
  resolvePetpoojaKotAmbiguity,
} from "../src/modules/petpooja/orderPush";
import { retryPendingPetpoojaOrdersWorker } from "../src/modules/petpooja/petpooja.scheduler";
import {
  POS_PENDING_ESCALATION_MS,
  posPendingAlertsWorker,
} from "../src/modules/petpooja/posPendingAlerts";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { config } from "../src/config/env";

const BRANCH = "branch_deadletter";
const MINUTE = 60_000;

const staff = { uid: "staff_deadletter", role: "branch_staff", branchIds: [BRANCH] };
const otherBranchStaff = {
  uid: "staff_elsewhere",
  role: "branch_staff",
  branchIds: ["branch_elsewhere"],
};

let prevMock: boolean;
const fetchMock = vi.fn();

function seedBranchAndProduct() {
  savedDocs[`branches/${BRANCH}`] = {
    name: "Dead-Letter Outlet",
    petpoojaStoreId: "res_deadletter",
    petpoojaTaxes: [
      { id: "3928", name: "CGST", rate: 2.5 },
      { id: "3929", name: "SGST", rate: 2.5 },
    ],
  };
  savedDocs["products/prod_deadletter"] = {
    id: "prod_deadletter",
    branchId: BRANCH,
    name: "Smash Burger",
    price: 250,
    inStock: true,
    petpoojaItemId: "7765862",
  };
}

/** A paid order whose KOT retries were exhausted: failed + kotSyncFailed. */
function seedDeadLetter(id: string, extra: Record<string, any> = {}) {
  const now = Date.now();
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    shortCode: "BUR-DEAD",
    customerId: "cust_deadletter",
    userId: "cust_deadletter",
    fulfillment: "takeaway",
    paymentMethod: "cod",
    paymentStatus: "completed",
    payment: { status: "completed", verifiedAt: now - 40 * MINUTE },
    customerName: "Dead-Letter Customer",
    customerPhone: "+919825000444",
    items: [
      {
        id: "l1",
        productId: "prod_deadletter",
        name: "Smash Burger",
        price: 250,
        quantity: 1,
      },
    ],
    pricing: { grandTotal: 250, gst: 11.9 },
    status: "pending",
    petpoojaStatus: "failed",
    petpoojaSyncStatus: "failed",
    petpoojaRetryCount: 4,
    kotSyncFailed: true,
    kotSyncFailedAt: now - 60_000,
    lastPetpoojaError: "vendor unavailable after retries",
    // Generic lane markers were consumed while this order was still
    // pending_retry; they must not suppress the dead-letter alert.
    posPendingAlert2mAt: now - 30 * MINUTE,
    posPendingEscalated5mAt: now - 25 * MINUTE,
    ...extra,
  };
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false; // live path; the POST is stubbed via fetchMock
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(dispatchFCM).mockClear();
  vi.mocked(dispatchFCM).mockResolvedValue(true);
  seedBranchAndProduct();
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  vi.unstubAllGlobals();
});

describe("regression: dead-lettered KOT (failed + kotSyncFailed)", () => {
  it("alerts once, escalates once after the wait, refuses blind re-POST, then settles when staff confirm the print", async () => {
    seedDeadLetter("ord_dead_letter_printed");

    // 1) The dead-letter lane scans `failed` and alerts the branch once,
    //    despite the consumed generic markers.
    await expect(posPendingAlertsWorker()).resolves.toEqual({
      alerts2m: 1,
      escalations5m: 0,
    });
    expect(dispatchFCM).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dispatchFCM).mock.calls[0][0]).toMatchObject({
      topic: `branch_${BRANCH}_orders`,
      data: {
        type: "kot_sync_failed",
        stage: "dead_letter",
        orderId: "ord_dead_letter_printed",
        branchId: BRANCH,
      },
    });
    expect(vi.mocked(dispatchFCM).mock.calls[0][0].body).toMatch(
      /retry the push or confirm it printed/
    );
    expect(savedDocs["orders/ord_dead_letter_printed"].kotDeadLetterAlertAt).toBeTypeOf(
      "number"
    );

    // Next tick: no second alert.
    await expect(posPendingAlertsWorker()).resolves.toEqual({
      alerts2m: 0,
      escalations5m: 0,
    });
    expect(dispatchFCM).toHaveBeenCalledTimes(1);

    // 2) Direct push refuses a blind re-POST while dead-lettered: honest
    //    false, no vendor call, dead-letter state untouched.
    await expect(pushOrderToPetpooja("ord_dead_letter_printed")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_dead_letter_printed"].petpoojaStatus).toBe("failed");
    expect(savedDocs["orders/ord_dead_letter_printed"].kotSyncFailed).toBe(true);

    // 3) After the escalation wait, one bounded escalation to branch +
    //    staff topic — and never again.
    savedDocs["orders/ord_dead_letter_printed"].kotDeadLetterAlertAt =
      Date.now() - (POS_PENDING_ESCALATION_MS + 10_000);
    await expect(posPendingAlertsWorker()).resolves.toEqual({
      alerts2m: 0,
      escalations5m: 1,
    });
    expect(vi.mocked(dispatchFCM).mock.calls.map((c) => c[0].topic)).toEqual([
      `branch_${BRANCH}_orders`,
      `branch_${BRANCH}_orders`,
      "tickets_escalated",
    ]);
    const escalationCalls = vi.mocked(dispatchFCM).mock.calls.slice(1);
    for (const call of escalationCalls) {
      expect(call[0].data).toMatchObject({
        type: "kot_sync_failed",
        stage: "dead_letter_escalation",
        orderId: "ord_dead_letter_printed",
        branchId: BRANCH,
      });
    }
    expect(savedDocs["orders/ord_dead_letter_printed"].kotDeadLetterEscalatedAt).toBeTypeOf(
      "number"
    );

    await expect(posPendingAlertsWorker()).resolves.toEqual({
      alerts2m: 0,
      escalations5m: 0,
    });
    expect(dispatchFCM).toHaveBeenCalledTimes(3);

    // Escalation does not unblock a blind re-POST either.
    await expect(pushOrderToPetpooja("ord_dead_letter_printed")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // 4) In-branch staff confirm the ticket printed: the dead-letter
    //    settles with staff evidence and its alert markers are cleared so
    //    they cannot suppress a later dead-letter of a future order.
    const resolved = await resolvePetpoojaKotAmbiguity(
      "ord_dead_letter_printed",
      "printed",
      staff
    );
    expect(resolved).toMatchObject({ resolved: "printed", orderId: "ord_dead_letter_printed" });

    const doc = savedDocs["orders/ord_dead_letter_printed"];
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.kotSyncFailed).toBe(false);
    expect(doc.kotPrinted).toBe(true);
    expect(doc.kotPrintedSource).toBe("staff_confirmed");
    expect(doc.petpoojaResolvedBy).toBe("staff_deadletter");
    expect(doc.kotDeadLetterAlertAt).toBeNull();
    expect(doc.kotDeadLetterEscalatedAt).toBeNull();

    // Resolved: the alert lane leaves it alone, and a replayed push is
    // deduped from the staff-confirmed acceptance — still no vendor POST.
    await expect(posPendingAlertsWorker()).resolves.toEqual({
      alerts2m: 0,
      escalations5m: 0,
    });
    expect(dispatchFCM).toHaveBeenCalledTimes(3);
    await expect(pushOrderToPetpooja("ord_dead_letter_printed")).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("staff retry resolution re-queues exactly one deliberate push through the retry worker", async () => {
    seedDeadLetter("ord_dead_letter_retry");

    // Blind re-POST is refused before the staff decision, too.
    await expect(pushOrderToPetpooja("ord_dead_letter_retry")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const resolved = await resolvePetpoojaKotAmbiguity(
      "ord_dead_letter_retry",
      "retry",
      staff
    );
    // The decision itself sends nothing; the single-push worker lane owns
    // the one deliberate attempt.
    expect(resolved).toMatchObject({
      resolved: "retry",
      orderId: "ord_dead_letter_retry",
      pushed: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const doc = savedDocs["orders/ord_dead_letter_retry"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    expect(doc.kotSyncFailed).toBe(false);
    expect(doc.petpoojaRetryCount).toBe(0);
    expect(doc.petpoojaResolvedBy).toBe("staff_deadletter");
    expect(doc.kotDeadLetterAlertAt).toBeNull();
    expect(doc.kotDeadLetterEscalatedAt).toBeNull();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", orderID: "pp_deadletter_retry" }),
    });
    const tick = await retryPendingPetpoojaOrdersWorker();
    expect(tick.retriedCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/ord_dead_letter_retry"].petpoojaOrderId).toBe(
      "pp_deadletter_retry"
    );

    // Accepted now: any further push dedupes without a second POST.
    await expect(pushOrderToPetpooja("ord_dead_letter_retry")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("staff from another branch cannot resolve the dead-letter, and the order stays parked", async () => {
    seedDeadLetter("ord_dead_letter_scoped");

    await expect(
      resolvePetpoojaKotAmbiguity("ord_dead_letter_scoped", "printed", otherBranchStaff)
    ).rejects.toThrow(/Forbidden/);

    const doc = savedDocs["orders/ord_dead_letter_scoped"];
    expect(doc.petpoojaStatus).toBe("failed");
    expect(doc.kotSyncFailed).toBe(true);
    expect(doc.kotPrinted).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
