import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * P1-G — a delivery order must not be told "out for delivery" with nobody
 * coming.
 *
 * LIVE FINDING: `POST /orders/bumpStatus` let READY_FOR_PICKUP move straight to
 * OUT_FOR_DELIVERY on a delivery order with no courier booking and no in-house
 * rider. The customer tracker then promises food on the way while no rider
 * exists — worse than a delay, because the customer stops worrying about it.
 *
 * The fix under test: that specific transition is refused with a typed 409 when
 * the order has no live booking, UNLESS it legitimately has one:
 *   - an in-house assignment (`/orders/manualDispatch`, dispatchType
 *     manual_branch_terminal + active deliveryStatus), or
 *   - a live provider booking (dispatchProvider + dispatchOrderId in an active
 *     state, or an owned live booking), or
 *   - a `needsRebook` / `needs_review` park, which is a staff decision state and
 *     already handled by the dispatch queue, not a silent handover.
 * Courier webhooks never use this route (they are pinned separate by
 * orderBump.test.ts), so neither the Borzo webhook nor the Porter poller is
 * affected.
 */

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const makeRef = (colName: string, docId: string) => ({
    id: docId,
    __path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      const p = `${colName}/${docId}`;
      savedDocs[p] =
        opts?.merge && savedDocs[p] ? { ...savedDocs[p], ...data } : data;
    }),
    update: vi.fn(async (data: any) => {
      const p = `${colName}/${docId}`;
      if (!savedDocs[p]) throw new Error(`No document to update: ${p}`);
      savedDocs[p] = { ...savedDocs[p], ...data };
    }),
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) =>
      fn({
        get: async (ref: any) => ({
          exists: !!savedDocs[ref.__path],
          data: () => savedDocs[ref.__path] || {},
        }),
        update: async (ref: any, data: any) => {
          if (!savedDocs[ref.__path]) throw new Error(`No document to update: ${ref.__path}`);
          savedDocs[ref.__path] = { ...savedDocs[ref.__path], ...data };
        },
        set: async (ref: any, data: any) => {
          savedDocs[ref.__path] = data;
        },
      }),
  };
  return { mockDb, savedDocs };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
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

import { bumpOrderStatus } from "../src/modules/orders/orderStatus";

describe("P1-G: OUT_FOR_DELIVERY needs a real rider on a delivery order", () => {
  const ownBranchCaller = { uid: "staff_1", role: "branch_staff", branchIds: ["b1"] };

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  function seedReadyDelivery(id: string, extra: Record<string, any> = {}) {
    savedDocs[`orders/${id}`] = {
      branchId: "b1",
      orderType: "delivery",
      fulfillment: "delivery",
      status: { code: "READY_FOR_PICKUP", label: "Ready for pickup", kind: "in_progress", terminal: false },
      // F04: P1-G asserts the COURIER-admission rule on an already-cooking
      // delivery order, so the payment lane must be explicit. COD (collected at
      // the door) is the admissible non-gateway lane; the server-only
      // `paymentChannel: "razorpay"` capture marker is never fabricated.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
      ...extra,
    };
  }

  it("refuses ready -> out_for_delivery with no courier booking and no in-house rider", async () => {
    seedReadyDelivery("ord_p1g_norider");

    await expect(
      bumpOrderStatus({ orderId: "ord_p1g_norider", status: "out_for_delivery", caller: ownBranchCaller })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DISPATCH_RIDER_REQUIRED",
    });

    // Nothing was written: the customer is never told a rider is coming.
    expect(savedDocs["orders/ord_p1g_norider"].status).toMatchObject({
      code: "READY_FOR_PICKUP",
    });
  });

  it("allows it for an in-house assignment (what /orders/manualDispatch writes)", async () => {
    seedReadyDelivery("ord_p1g_inhouse", {
      dispatchType: "manual_branch_terminal",
      deliveryStatus: "dispatched",
      riderName: "Local Rider",
      riderPhone: "9825011223",
    });

    const res: any = await bumpOrderStatus({
      orderId: "ord_p1g_inhouse",
      status: "out_for_delivery",
      caller: ownBranchCaller,
    });
    expect(res.status).toMatchObject({ code: "OUT_FOR_DELIVERY" });
    expect(savedDocs["orders/ord_p1g_inhouse"].status).toMatchObject({
      code: "OUT_FOR_DELIVERY",
    });
  });

  it("allows it for a live provider booking", async () => {
    seedReadyDelivery("ord_p1g_borzo", {
      deliveryStatus: "dispatched",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BRZ-P1G-1",
      borzoOrderId: "BRZ-P1G-1",
      riderName: "[TEST] Borzo Rider Kiran",
    });

    const res: any = await bumpOrderStatus({
      orderId: "ord_p1g_borzo",
      status: "out_for_delivery",
      caller: ownBranchCaller,
    });
    expect(res.status).toMatchObject({ code: "OUT_FOR_DELIVERY" });
  });

  it("refuses parked/rebook-decision states — a parked order is not a rider", async () => {
    const cases: Array<{ name: string; extra: Record<string, any> }> = [
      {
        name: "rebook",
        extra: {
          deliveryStatus: "needs_review",
          needsRebook: true,
          rebookTrigger: "carrier_cancelled",
        },
      },
      {
        name: "rider_cancelled",
        extra: { deliveryStatus: "rider_cancelled", needsRebook: true },
      },
      {
        name: "dispatch_failed",
        extra: { dispatchStatus: "dispatch_failed", needsRebook: true },
      },
      {
        name: "manual_pending",
        extra: { dispatchStatus: "manual_pending", needsRebook: false },
      },
    ];
    for (const c of cases) {
      const id = `ord_p1g_${c.name}`;
      seedReadyDelivery(id, c.extra);
      await expect(
        bumpOrderStatus({
          orderId: id,
          status: "out_for_delivery",
          caller: ownBranchCaller,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "DISPATCH_RIDER_REQUIRED",
      });
      expect(savedDocs[`orders/${id}`].status).toMatchObject({
        code: "READY_FOR_PICKUP",
      });
    }
  });

  it("refuses out-for-delivery on takeaway and dine-in (no courier, no delivery stage)", async () => {
    savedDocs["orders/ord_p1g_away"] = {
      branchId: "b1",
      orderType: "takeaway",
      status: { code: "READY_FOR_PICKUP", terminal: false },
      // F04: no-courier fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    // The rider gate does NOT fire for a takeaway (there is no courier), but the
    // delivery-only stage must still be refused instead of being written onto
    // the order.
    const awayErr: any = await bumpOrderStatus({
      orderId: "ord_p1g_away",
      status: "out_for_delivery",
      caller: ownBranchCaller,
    }).then(
      () => null,
      (e) => e,
    );
    expect(awayErr?.code).toBe("STATUS_NOT_APPLICABLE");
    expect(savedDocs["orders/ord_p1g_away"].status).toMatchObject({ code: "READY_FOR_PICKUP" });

    savedDocs["orders/ord_p1g_dine"] = {
      branchId: "b1",
      orderType: "dinein",
      status: { code: "READY_TO_SERVE", terminal: false },
      // F04: no-courier fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    const dineErr: any = await bumpOrderStatus({
      orderId: "ord_p1g_dine",
      status: "out_for_delivery",
      caller: ownBranchCaller,
    }).then(
      () => null,
      (e) => e,
    );
    expect(dineErr?.code).toBe("STATUS_NOT_APPLICABLE");
    expect(savedDocs["orders/ord_p1g_dine"].status).toMatchObject({ code: "READY_TO_SERVE" });
  });
});
