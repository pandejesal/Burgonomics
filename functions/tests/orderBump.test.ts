import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const makeRef = (colName: string, docId: string) => ({
    id: docId,
    // Transaction refs must resolve back to the same doc.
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
    // Minimal transaction shim: reads see the same store, updates commit
    // straight through (the tests assert post-state, not isolation).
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
        set: async (ref: any, data: any, opts?: any) => {
          // Honor Firestore's `{merge:true}`. The POS-cancel funnel records its
          // decision as a merge patch; an unconditional overwrite here would
          // wipe the rest of the order (cancellationReason, payment, …) — a lie
          // about what production does, since real Firestore merges.
          savedDocs[ref.__path] = opts?.merge
            ? { ...(savedDocs[ref.__path] || {}), ...data }
            : data;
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

describe("bumpOrderStatus (server-side KDS bump)", () => {
  const ownBranchCaller = { uid: "staff_1", role: "branch_staff", branchIds: ["b1"] };
  const branchOwnerCaller = { uid: "owner_1", role: "branch_owner", branchIds: ["b1"] };
  const brandCaller = { uid: "brand_1", role: "brand_owner", isBrandAdmin: true };

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    // F04: these cases exercise the BUMP mechanics, not gateway capture, so the
    // seed states the admissible non-gateway lane explicitly (counter cash/COD,
    // exempt from the kitchen admission gate). It never fabricates the
    // server-only `paymentChannel: "razorpay"` capture marker.
    savedDocs["orders/ord_1"] = {
      branchId: "b1",
      status: { code: "PLACED" },
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
  });

  it("writes the Delivery-compatible object form for a forward bump", async () => {
    const res: any = await bumpOrderStatus({ orderId: "ord_1", status: "preparing", caller: ownBranchCaller });
    expect(res.status).toMatchObject({ code: "PREPARING", terminal: false });
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PREPARING" });
  });

  it("normalizes legacy aliases (ready_for_pickup -> ready)", async () => {
    const res: any = await bumpOrderStatus({ orderId: "ord_1", status: "ready_for_pickup", caller: ownBranchCaller });
    expect(res.status).toMatchObject({ code: "READY_FOR_PICKUP" });
  });

  it("404s a missing order", async () => {
    await expect(
      bumpOrderStatus({ orderId: "ord_missing", status: "ready", caller: ownBranchCaller })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("denies a cross-branch staffer (Forbidden)", async () => {
    const other = { uid: "staff_2", role: "branch_staff", branchIds: ["b2"] };
    await expect(
      bumpOrderStatus({ orderId: "ord_1", status: "ready", caller: other })
    ).rejects.toThrow(/^Forbidden/);
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PLACED" });
  });

  it("records cancellationReason when supplied", async () => {
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "cancelled",
      cancellationReason: "Customer asked to cancel",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_1"].cancellationReason).toBe("Customer asked to cancel");
    expect(savedDocs["orders/ord_1"].status.terminal).toBe(true);
  });

  // F2 (W22-R5): the expiry marker is server-owned. A staff/HTTP cancel never
  // mints it (the reason text is caller-typed), and a caller-supplied staff
  // label cannot impersonate the server's `customer:<uid>` marker.
  it("writes the expiry origin marker only for the internal sweep", async () => {
    const cashLane = {
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    savedDocs["orders/ord_staff_cancel"] = { branchId: "b1", status: { code: "PLACED" }, ...cashLane };
    await bumpOrderStatus({
      orderId: "ord_staff_cancel",
      status: "cancelled",
      cancellationReason: "payment_not_completed",
      staffName: "customer:spoofed",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_staff_cancel"].cancellationOrigin).toBeUndefined();
    // Attribution is the VERIFIED caller (staff_1), not the body label: a
    // "customer:spoofed" staffName used to be neutralised but a real colleague's
    // name would have been accepted.
    expect(savedDocs["orders/ord_staff_cancel"].petpoojaCancelRequestedBy).toBe("staff_1");

    savedDocs["orders/ord_sweep_cancel"] = { branchId: "b1", status: { code: "PLACED" }, ...cashLane };
    await bumpOrderStatus({
      orderId: "ord_sweep_cancel",
      status: "cancelled",
      cancellationReason: "payment_not_completed",
      cancellationOrigin: "expiry_sweep",
    });
    expect(savedDocs["orders/ord_sweep_cancel"].cancellationOrigin).toBe("expiry_sweep");
  });

  it("restores redeemed coins when an order moves to CANCELLED (PAY-03)", async () => {
    savedDocs["orders/ord_1"] = {
      branchId: "b1",
      status: { code: "PLACED" },
      payment: { razorpayOrderId: "rzp_cancel_1" },
    };
    savedDocs["customers/cust_cancel"] = { loyaltyPoints: 20 };
    savedDocs["coin_transactions/coin_redemption_rzp_cancel_1"] = {
      customerId: "cust_cancel",
      delta: -80,
      balanceAfter: 0,
      type: "redemption",
      orderId: "ord_1",
    };
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "cancelled",
      cancellationReason: "Customer asked to cancel",
      caller: ownBranchCaller,
    });
    expect(savedDocs["customers/cust_cancel"].loyaltyPoints).toBe(100);
    expect(
      savedDocs["coin_transactions/coin_redemption_restore_ord_1"]
    ).toMatchObject({ customerId: "cust_cancel", delta: 80, type: "redemption_restore" });
  });

  // Regression: a stale KDS screen / delayed second tap must not reverse a
  // newer status written by another staff member (was blind last-write-wins).
  it("applies the bump when expectedStatus still matches the stored state", async () => {
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "preparing",
      expectedStatus: "PLACED",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PREPARING" });
  });

  it("matches expectedStatus against a legacy bare-string status (bump and cancel)", async () => {
    const cashLane = {
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    // Bare-string status: `current.code` is empty, so comparing only it made
    // every accompanied bump/cancel 409 STALE forever.
    savedDocs["orders/ord_legacy"] = { branchId: "b1", status: "pending", ...cashLane };
    await bumpOrderStatus({
      orderId: "ord_legacy",
      status: "preparing",
      expectedStatus: "pending",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_legacy"].status).toMatchObject({ code: "PREPARING" });

    savedDocs["orders/ord_legacy_cancel"] = { branchId: "b1", status: "PLACED", ...cashLane };
    await bumpOrderStatus({
      orderId: "ord_legacy_cancel",
      status: "cancelled",
      expectedStatus: "pending",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_legacy_cancel"].status).toMatchObject({ code: "CANCELLED", terminal: true });
  });

  it("rejects a bump whose expectedStatus is stale (409 STALE_ORDER_STATUS)", async () => {
    savedDocs["orders/ord_1"].status = { code: "PREPARING", terminal: false };
    await expect(
      bumpOrderStatus({
        orderId: "ord_1",
        status: "cancelled",
        expectedStatus: "PLACED", // screen still shows the old state
        caller: ownBranchCaller,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "STALE_ORDER_STATUS" });
    // Nothing was written: the newer state survives.
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PREPARING" });
  });

  // Regression: terminal orders are frozen — a late/reordered bump used to be
  // able to walk DELIVERED back to PREPARING (or cancel a delivered order).
  it("refuses any bump on a terminal order (409 ORDER_STATUS_CONFLICT)", async () => {
    savedDocs["orders/ord_1"].status = { code: "DELIVERED", terminal: true };
    for (const status of ["preparing", "cancelled", "ready"] as const) {
      await expect(
        bumpOrderStatus({ orderId: "ord_1", status, caller: ownBranchCaller })
      ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_STATUS_CONFLICT" });
    }
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "DELIVERED" });
  });

  // -------------------------------------------------------------------------
  // G1 pins: expectedStatus is Partner vocabulary; expected/actual compare via
  // the canonical tables incl. fulfillment forks; response carries the meta
  // the server WROTE; cancellationReason is a cancellation-only attribute.
  // -------------------------------------------------------------------------

  it("matches a Partner-vocabulary expectedStatus against a Delivery-code state", async () => {
    savedDocs["orders/ord_1"].status = { code: "CONFIRMED" };
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "preparing",
      expectedStatus: "accepted", // partner vocab the KDS screen actually sends
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PREPARING" });
  });

  it("matches a dinein expectedStatus through the READY_TO_SERVE fork", async () => {
    // The dinein order sits at CONFIRMED-your vocab "accepted"; a later bump
    // leaves it READY_TO_SERVE. THEN the client re-refs with expectedStatus
    // "ready" and the screen's stored state must still count as the same state
    // (the fork, not the generic READY_FOR_PICKUP).
    savedDocs["orders/ord_dinein"] = {
      branchId: "b1",
      fulfillmentType: "dinein",
      status: { code: "CONFIRMED" },
      // F04: bump-mechanics fixture, explicit counter cash lane (see beforeEach).
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    await bumpOrderStatus({ orderId: "ord_dinein", status: "ready", caller: ownBranchCaller });
    expect(savedDocs["orders/ord_dinein"].status).toMatchObject({ code: "READY_TO_SERVE", terminal: false });
    // the fork-for-back match:
    await bumpOrderStatus({
      orderId: "ord_dinein",
      status: "delivered",
      expectedStatus: "ready",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_dinein"].status).toMatchObject({ code: "COMPLETED", terminal: true });
  });

  it("responds with the meta actually written (dinein READY_TO_SERVE, not generic READY_FOR_PICKUP)", async () => {
    savedDocs["orders/ord_dinein2"] = {
      branchId: "b1",
      fulfillmentType: "dinein",
      status: { code: "CONFIRMED" },
      // F04: bump-mechanics fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    const res: any = await bumpOrderStatus({
      orderId: "ord_dinein2",
      status: "ready",
      caller: ownBranchCaller,
    });
    expect(res.status).toMatchObject({ code: "READY_TO_SERVE" });
    expect(savedDocs["orders/ord_dinein2"].status).toMatchObject({ code: "READY_TO_SERVE" });
  });

  it("refuses out-for-delivery on a dine-in order", async () => {
    savedDocs["orders/ord_dinein_ofd"] = {
      branchId: "b1",
      fulfillmentType: "dinein",
      status: { code: "CONFIRMED" },
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    const err: any = await bumpOrderStatus({
      orderId: "ord_dinein_ofd",
      status: "out_for_delivery",
      caller: ownBranchCaller,
    }).then(
      () => null,
      (e) => e,
    );
    expect(err?.code).toBe("STATUS_NOT_APPLICABLE");
    expect(savedDocs["orders/ord_dinein_ofd"].status).toMatchObject({ code: "CONFIRMED" });
  });

  it("responds with takeaway PICKED_UP on delivered", async () => {
    savedDocs["orders/ord_away"] = {
      branchId: "b1",
      fulfillmentType: "takeaway",
      status: { code: "READY_FOR_PICKUP" },
      // F04: bump-mechanics fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    const res: any = await bumpOrderStatus({
      orderId: "ord_away",
      status: "delivered",
      caller: ownBranchCaller,
    });
    expect(res.status).toMatchObject({ code: "PICKED_UP", terminal: true });
  });

  it("accepts canonical Delivery codes and case-insensitive spellings in expectedStatus", async () => {
    savedDocs["orders/ord_ofd"] = {
      branchId: "b1",
      status: { code: "OUT_FOR_DELIVERY" },
      // F04: bump-mechanics fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    await bumpOrderStatus({
      orderId: "ord_ofd",
      status: "delivered",
      expectedStatus: "out_for_delivery", // lowercase canonical spelling
      caller: brandCaller,
    });
    expect(savedDocs["orders/ord_ofd"].status).toMatchObject({ code: "DELIVERED", terminal: true });
  });

  // OTP-01 (SEC-01): clients can no longer write status, so this route is the
  // ONLY path — and it must not let branch staff skip the customer's handover
  // OTP. The rules block the direct write for exactly this reason.
  it("refuses a branch-level bump to delivered on a delivery order (409 DELIVERY_OTP_REQUIRED)", async () => {
    savedDocs["orders/ord_otp"] = {
      branchId: "b1",
      orderType: "delivery",
      status: { code: "OUT_FOR_DELIVERY", terminal: false },
    };
    for (const caller of [ownBranchCaller, branchOwnerCaller]) {
      await expect(
        bumpOrderStatus({ orderId: "ord_otp", status: "delivered", caller })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "DELIVERY_OTP_REQUIRED",
      });
    }
    // Nothing was written: the order is still out for delivery.
    expect(savedDocs["orders/ord_otp"].status).toMatchObject({
      code: "OUT_FOR_DELIVERY",
      terminal: false,
    });
  });

  it("lets a brand owner force delivered, with the audit timeline entry", async () => {
    savedDocs["orders/ord_otp_brand"] = {
      branchId: "b1",
      orderType: "delivery",
      status: { code: "OUT_FOR_DELIVERY", terminal: false },
      // F04: brand-override handover fixture, explicit COD lane (cash collected
      // at the door); no fabricated gateway capture marker.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    await bumpOrderStatus({
      orderId: "ord_otp_brand",
      status: "delivered",
      caller: brandCaller,
      timelineEvent: {
        title: "Marked delivered (brand override)",
        actor: "owner@burgonomics.test",
        description: "Courier handover confirmed by phone",
      },
    });
    expect(savedDocs["orders/ord_otp_brand"].status).toMatchObject({
      code: "DELIVERED",
      terminal: true,
    });
    expect(savedDocs["orders/ord_otp_brand"].timeline).toHaveLength(1);
    expect(savedDocs["orders/ord_otp_brand"].timeline[0]).toMatchObject({
      title: "Marked delivered (brand override)",
      // Server-stamped attribution: the client-chosen actor is overridden by
      // the verified caller so a fabricated note cannot look server-authored.
      actor: "brand_1",
    });
    // Terminal sidecar: the carrier fences (Porter/Shadowfax) and the cancel
    // side-effects read deliveryStatus, not the canonical status, so an override
    // that skipped it left the delivery "live" for every poller.
    expect(savedDocs["orders/ord_otp_brand"].deliveryStatus).toBe("delivered");
    expect(savedDocs["orders/ord_otp_brand"].deliveredAt).toBeDefined();
    expect(savedDocs["orders/ord_otp_brand"].deliveryVerifiedBy).toBe("brand_override");
  });

  it("does not affect takeaway completion (PICKED_UP) or dine-in completion (COMPLETED)", async () => {
    savedDocs["orders/ord_otp_away"] = {
      branchId: "b1",
      orderType: "takeaway",
      status: { code: "READY_FOR_PICKUP", terminal: false },
      // F04: completion-vocabulary fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    const away: any = await bumpOrderStatus({
      orderId: "ord_otp_away",
      status: "delivered",
      caller: ownBranchCaller,
    });
    expect(away.status).toMatchObject({ code: "PICKED_UP", terminal: true });

    savedDocs["orders/ord_otp_dine"] = {
      branchId: "b1",
      orderType: "dinein",
      status: { code: "READY_TO_SERVE", terminal: false },
      // F04: completion-vocabulary fixture, explicit counter cash lane.
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "CASH_PENDING",
      payment: { method: "cod", status: "CASH_PENDING" },
    };
    const dine: any = await bumpOrderStatus({
      orderId: "ord_otp_dine",
      status: "delivered",
      caller: ownBranchCaller,
    });
    expect(dine.status).toMatchObject({ code: "COMPLETED", terminal: true });
  });

  it("keeps the courier webhooks off this route (they complete delivery themselves)", async () => {
    // The webhook handlers own delivery completion from provider truth; if one
    // of them ever started calling this bump, the OTP gate would block a real
    // delivery. Pin the separation instead of assuming it.
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    for (const file of [
      "../src/modules/dispatch/dispatch.webhooks.ts",
      "../src/modules/porter/porter.service.ts",
    ]) {
      const source = readFileSync(resolve(__dirname, file), "utf8");
      expect(source).not.toContain("bumpOrderStatus");
    }
  });

  it("matches UPPERCASE member vocabulary through the lowercase-keyed tables", async () => {
    savedDocs["orders/ord_1"].status = { code: "CONFIRMED" };
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "preparing",
      expectedStatus: "ACCEPTED",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PREPARING" });
  });

  it("treats an EMPTY expectedStatus as a client bug (400), never a silent guard drop", async () => {
    savedDocs["orders/ord_1"].status = { code: "PLACED" };
    for (const empty of ["", "   "]) {
      await expect(
        bumpOrderStatus({
          orderId: "ord_1",
          status: "preparing",
          expectedStatus: empty,
          caller: ownBranchCaller,
        })
      ).rejects.toMatchObject({ code: "STALE_ORDER_STATUS", statusCode: 400 });
      expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PLACED" });
    }
  });

  it("rejects unknown expected vocabulary (409 STALE_ORDER_STATUS, not a silent apply)", async () => {
    savedDocs["orders/ord_1"].status = { code: "PLACED" };
    for (const bad of ["quarantine", "banana"]) {
      await expect(
        bumpOrderStatus({
          orderId: "ord_1",
          status: "preparing",
          expectedStatus: bad,
          caller: ownBranchCaller,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: "STALE_ORDER_STATUS" });
      expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PLACED" });
    }
  });

  it("rejects a CONFLICTING valid alias (expected not the real current state)", async () => {
    savedDocs["orders/ord_1"].status = { code: "PLACED" };
    await expect(
      bumpOrderStatus({
        orderId: "ord_1",
        status: "preparing",
        expectedStatus: "ready", // valid vocab, wrong state
        caller: ownBranchCaller,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "STALE_ORDER_STATUS" });
  });

  it("cancellationReason rides cancellation only, never a live cooking bump", async () => {
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "preparing",
      cancellationReason: "stray reason on a live order",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_1"].cancellationReason).toBeUndefined();
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "PREPARING" });
  });

  it("terminal orders stay frozen even when expectedStatus matches", async () => {
    savedDocs["orders/ord_term"] = { branchId: "b1", status: { code: "DELIVERED", terminal: true } };
    await expect(
      bumpOrderStatus({
        orderId: "ord_term",
        status: "pending",
        expectedStatus: "delivered",
        caller: ownBranchCaller,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_STATUS_CONFLICT" });
  });

  it("still allows a backward recall between non-terminal states", async () => {
    savedDocs["orders/ord_1"].status = { code: "PREPARING", terminal: false };
    await bumpOrderStatus({
      orderId: "ord_1",
      status: "accepted",
      expectedStatus: "PREPARING",
      caller: ownBranchCaller,
    });
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "CONFIRMED" });
  });
});
