import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Abandoned unpaid orders (CUS-16): an online customer order that was created
 * before Razorpay opened and left alone must not stay PLACED forever. The
 * sweep cancels it after 30 minutes, but ONLY after asking the gateway — an
 * authorized/captured payment skips it, and an unreachable gateway skips it
 * too. Cancel is transactional and re-checks the fresh order, so a capture
 * landing in the same moment wins.
 */
const { mockDb, savedDocs, control, snapshots } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const snapshots: any[] = [];
  const control = {
    razorpayPayments: {} as Record<string, any>,
    failUpdateFor: null as string | null,
    beforeTxRead: null as null | ((id: string) => void),
    queriedCollections: [] as string[],
    failScan: false,
  };

  const mergeSet = (path: string, data: any) => {
    if (control.failUpdateFor && path === `orders/${control.failUpdateFor}`) {
      throw new Error("write unavailable");
    }
    savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
  };

  const makeRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      get: async () => ({
        exists: Boolean(savedDocs[path]),
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref,
      }),
      set: async (data: any) => mergeSet(path, data),
      update: async (data: any) => {
        if (!savedDocs[path]) throw new Error(`No document to update: ${path}`);
        mergeSet(path, data);
      },
    };
    return ref;
  };

  // The expiry scan filters `status.code` with `in [PLACED, PENDING]`, so the
  // stub must model that operator (an equality-only stub reads an empty lane).
  const queryFor = (colName: string, field: string, op: string, value: any) => {
    control.queriedCollections.push(`${colName}:${field}`);
    return {
      limit: () => ({
        get: async () => {
          if (colName === "orders" && control.failScan) throw new Error("scan unavailable");
          const docs = Object.entries(savedDocs)
            .filter(([path]) => path.startsWith(`${colName}/`))
            .filter(([, data]) => {
              const nested = field.split(".").reduce((acc: any, key) => acc?.[key], data);
              return op === "in" ? Array.isArray(value) && value.includes(nested) : nested === value;
            })
            .map(([path, data]) => ({
              id: path.split("/")[1],
              data: () => ({ ...(data as any) }),
            }));
          return { empty: docs.length === 0, docs };
        },
      }),
    };
  };

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
      where: (field: string, op: string, value: any) => queryFor(colName, field, op, value),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      const id = snapshots.length; // not used; kept for deterministic ordering
      void id;
      return fn({
        get: async (ref: any) => {
          const docId = String(ref.path).split("/")[1];
          control.beforeTxRead?.(docId);
          control.beforeTxRead = null;
          return {
            exists: Boolean(savedDocs[ref.path]),
            data: () => ({ ...(savedDocs[ref.path] || {}) }),
            ref,
          };
        },
        // Firestore transaction writes throw synchronously at call time.
        update: (ref: any, data: any) => mergeSet(ref.path, data),
        set: (ref: any, data: any) => mergeSet(ref.path, data),
      });
    }),
  };

  return { mockDb, savedDocs, control, snapshots };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      fetchPayments: vi.fn(async (razorpayOrderId: string) => {
        const value = control.razorpayPayments[razorpayOrderId];
        if (value instanceof Error) throw value;
        return value ?? { items: [] };
      }),
    },
  }),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      snapshots.push({ ...snapshot, snapshotId: opts?.snapshotId ?? null });
      return opts?.snapshotId ?? "snap_1";
    }),
  };
});

import { expireAbandonedUnpaidOrders } from "../src/modules/orders/expireUnpaidOrders";

const oldIso = new Date(Date.now() - 35 * 60_000).toISOString();
const recentIso = new Date(Date.now() - 5 * 60_000).toISOString();

const abandoned = (id: string, over: Record<string, any> = {}) => ({
  id,
  createdAt: oldIso,
  placedAt: oldIso,
  customerId: "cust_qa",
  userId: "cust_qa",
  fulfillment: "takeaway",
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  payment: { method: "online", label: "Pay Online", status: "pending" },
  ...over,
});

/** The server-owned checkout draft shape createOnlineDraft commits. */
const serverDraft = (id: string, over: Record<string, any> = {}) =>
  abandoned(id, {
    onlineDraft: {
      version: 1,
      source: "server_online_draft",
      orderId: id,
      customerId: "cust_qa",
      attemptId: `attempt_${id}`,
      requestHash: "draft_hash",
      paymentStarted: false,
      createdAtMs: Date.now(),
    },
    ...over,
  });

describe("expireAbandonedUnpaidOrders", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    snapshots.length = 0;
    control.razorpayPayments = {};
    control.failUpdateFor = null;
    control.beforeTxRead = null;
    control.queriedCollections = [];
    control.failScan = false;
  });

  it("cancels a stale unpaid order with no gateway payment", async () => {
    savedDocs["orders/ord_stale"] = abandoned("ord_stale");
    savedDocs["payment_intents/intent_1"] = {
      orderId: "ord_stale",
      razorpayOrderId: "rzp_1",
      createdAtMs: Date.now() - 35 * 60_000,
    };
    control.razorpayPayments["rzp_1"] = { items: [{ id: "pay_1", status: "created" }] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_stale"].status).toMatchObject({
      code: "CANCELLED",
      terminal: true,
    });
    expect(savedDocs["orders/ord_stale"].cancellationReason).toBe("payment_not_completed");
    // F2 (W22-R5): the server-owned origin marker money eligibility reads.
    // It is written only by this sweep, never from a request body.
    expect(savedDocs["orders/ord_stale"].cancellationOrigin).toBe("expiry_sweep");
    expect(stats.cancelled).toBe(1);
  });

  it("marks the cancelled unpaid order's payment failed as the app's release proof", async () => {
    savedDocs["orders/ord_stamp"] = abandoned("ord_stamp");
    savedDocs["payment_intents/intent_s"] = {
      orderId: "ord_stamp",
      razorpayOrderId: "rzp_s",
      createdAtMs: Date.now() - 35 * 60_000,
    };
    // A gateway attempt that was only ever CREATED: nothing authorized/captured.
    control.razorpayPayments["rzp_s"] = { items: [{ id: "pay_created", status: "created" }] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(1);
    expect(savedDocs["orders/ord_stamp"].status.code).toBe("CANCELLED");
    // The customer app releases its durable do-not-pay guard on this value,
    // so the cancel must write it in the same commit as the cancellation.
    expect(savedDocs["orders/ord_stamp"].payment).toMatchObject({
      method: "online",
      label: "Pay Online",
      status: "failed",
      failureReason: "payment_not_completed",
    });
    expect(typeof savedDocs["orders/ord_stamp"].payment.failedAtMs).toBe("number");
    expect(savedDocs["orders/ord_stamp"].paymentStatus).toBe("failed");
    // Still no invented capture truth.
    expect(savedDocs["orders/ord_stamp"].paymentChannel).toBeUndefined();
    expect(savedDocs["orders/ord_stamp"].payment.capturedAmountPaise).toBeUndefined();
  });

  it("never rewrites a payment identity or reconciliation marker to failed", async () => {
    savedDocs["orders/ord_identity"] = abandoned("ord_identity", {
      payment: { method: "online", label: "Pay Online", status: "pending", transactionId: "pay_legacy" },
    });
    savedDocs["payment_intents/intent_i"] = { orderId: "ord_identity", razorpayOrderId: "rzp_i" };
    control.razorpayPayments["rzp_i"] = { items: [] };

    savedDocs["orders/ord_recon"] = abandoned("ord_recon", {
      reconciliation: { state: "payment_review", reason: "confirm_amount_mismatch" },
    });
    savedDocs["payment_intents/intent_r"] = { orderId: "ord_recon", razorpayOrderId: "rzp_r" };
    control.razorpayPayments["rzp_r"] = { items: [] };

    await expireAbandonedUnpaidOrders();

    // Both still cancel (the existing guards allow it), but neither payment
    // state is rewritten: an identity/reconciliation marker is ambiguity.
    expect(savedDocs["orders/ord_identity"].status.code).toBe("CANCELLED");
    expect(savedDocs["orders/ord_identity"].payment.status).toBe("pending");
    expect(savedDocs["orders/ord_identity"].payment.transactionId).toBe("pay_legacy");
    expect(savedDocs["orders/ord_recon"].status.code).toBe("CANCELLED");
    expect(savedDocs["orders/ord_recon"].payment.status).toBe("pending");
    expect(savedDocs["orders/ord_recon"].reconciliation).toEqual({
      state: "payment_review",
      reason: "confirm_amount_mismatch",
    });
  });

  it("skips an order with an authorized or captured payment and raises a snapshot", async () => {
    savedDocs["orders/ord_auth"] = abandoned("ord_auth");
    savedDocs["payment_intents/intent_a"] = {
      orderId: "ord_auth",
      razorpayOrderId: "rzp_auth",
    };
    control.razorpayPayments["rzp_auth"] = {
      items: [{ id: "pay_auth", status: "authorized" }],
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_auth"].status.code).toBe("PLACED");
    // An authorization is a held charge: its payment state is never rewritten.
    expect(savedDocs["orders/ord_auth"].payment.status).toBe("pending");
    expect(stats.skippedAuthorized).toBe(1);
    expect(snapshots.some((s) => s.severity === "high")).toBe(true);
  });

  it("never marks an order failed when the gateway shows a captured payment", async () => {
    savedDocs["orders/ord_cap"] = abandoned("ord_cap");
    savedDocs["payment_intents/intent_cap"] = {
      orderId: "ord_cap",
      razorpayOrderId: "rzp_cap",
    };
    control.razorpayPayments["rzp_cap"] = {
      items: [{ id: "pay_cap", status: "captured" }],
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.skippedAuthorized).toBe(1);
    expect(savedDocs["orders/ord_cap"].status.code).toBe("PLACED");
    expect(savedDocs["orders/ord_cap"].payment.status).toBe("pending");
    expect(savedDocs["orders/ord_cap"].paymentStatus).toBeUndefined();
  });

  it("never cancels when the gateway is unreachable", async () => {
    savedDocs["orders/ord_unknown"] = abandoned("ord_unknown");
    savedDocs["payment_intents/intent_u"] = {
      orderId: "ord_unknown",
      razorpayOrderId: "rzp_unknown",
    };
    control.razorpayPayments["rzp_unknown"] = new Error("gateway timeout");

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_unknown"].status.code).toBe("PLACED");
    expect(stats.skippedUnknown).toBe(1);
    expect(stats.cancelled).toBe(0);
  });

  it("does not cancel when the gateway order has no intent yet (unknown)", async () => {
    savedDocs["orders/ord_no_intent"] = abandoned("ord_no_intent");
    const stats = await expireAbandonedUnpaidOrders();
    expect(savedDocs["orders/ord_no_intent"].status.code).toBe("PLACED");
    expect(stats.skippedUnknown).toBe(1);
  });

  it("leaves recent, paid, cash and already-cancelled orders alone", async () => {
    savedDocs["orders/ord_recent"] = abandoned("ord_recent", { createdAt: recentIso });
    savedDocs["orders/ord_paid"] = abandoned("ord_paid", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
    });
    savedDocs["orders/ord_cash"] = abandoned("ord_cash", {
      payment: { method: "cod", status: "CASH_PENDING" },
    });
    savedDocs["orders/ord_done"] = abandoned("ord_done", {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(stats.cancelled).toBe(0);
    for (const id of ["ord_recent", "ord_paid", "ord_cash", "ord_done"]) {
      expect(savedDocs[`orders/${id}`].status.code).not.toBe(undefined);
    }
    expect(savedDocs["orders/ord_recent"].status.code).toBe("PLACED");
    expect(savedDocs["orders/ord_paid"].status.code).toBe("PLACED");
  });

  it("accepts a Timestamp-shaped createdAt", async () => {
    savedDocs["orders/ord_ts"] = abandoned("ord_ts", {
      createdAt: { toDate: () => new Date(Date.now() - 31 * 60_000) },
    });
    savedDocs["payment_intents/intent_ts"] = {
      orderId: "ord_ts",
      razorpayOrderId: "rzp_ts",
    };
    control.razorpayPayments["rzp_ts"] = { items: [] };

    await expireAbandonedUnpaidOrders();
    expect(savedDocs["orders/ord_ts"].status.code).toBe("CANCELLED");
  });

  it("lets a capture landing during the cancel win", async () => {
    savedDocs["orders/ord_race"] = abandoned("ord_race");
    savedDocs["payment_intents/intent_r"] = {
      orderId: "ord_race",
      razorpayOrderId: "rzp_race",
    };
    control.razorpayPayments["rzp_race"] = { items: [] };
    // The gateway said "no payment", then the capture webhook commits before
    // the cancel transaction reads.
    control.beforeTxRead = (id) => {
      if (id === "ord_race") {
        savedDocs["orders/ord_race"] = {
          ...savedDocs["orders/ord_race"],
          paymentChannel: "razorpay",
          paymentStatus: "completed",
          status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
          payment: { method: "online", status: "completed" },
        };
      }
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_race"].status.code).toBe("CONFIRMED");
    expect(stats.cancelled).toBe(0);
  });

  it("does not let one failed cancel poison the batch", async () => {
    savedDocs["orders/ord_bad"] = abandoned("ord_bad");
    savedDocs["payment_intents/intent_b"] = { orderId: "ord_bad", razorpayOrderId: "rzp_b" };
    control.razorpayPayments["rzp_b"] = { items: [] };

    savedDocs["orders/ord_good"] = abandoned("ord_good");
    savedDocs["payment_intents/intent_g"] = { orderId: "ord_good", razorpayOrderId: "rzp_g" };
    control.razorpayPayments["rzp_g"] = { items: [] };

    control.failUpdateFor = "ord_bad";

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_good"].status.code).toBe("CANCELLED");
    expect(stats.failed).toBe(1);
    expect(stats.cancelled).toBe(1);
  });

  it("skips an order already carrying the blocked-capture marker without re-alerting or re-stamping", async () => {
    const marker = {
      razorpayOrderId: "rzp_blocked",
      razorpayPaymentId: "pay_blocked",
      gatewayStatus: "captured",
      source: "gateway_check",
      detectedAtMs: 12345,
    };
    savedDocs["orders/ord_blocked"] = abandoned("ord_blocked", {
      unpaidExpiryBlockedCapture: marker,
    });
    savedDocs["payment_intents/intent_blocked"] = {
      orderId: "ord_blocked",
      razorpayOrderId: "rzp_blocked",
    };
    control.razorpayPayments["rzp_blocked"] = {
      items: [{ id: "pay_blocked", status: "captured" }],
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_blocked"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedAuthorized).toBe(1);
    expect(snapshots.filter((s) => s.orderId === "ord_blocked")).toHaveLength(0);
    expect(savedDocs["orders/ord_blocked"].unpaidExpiryBlockedCapture).toEqual(marker);
  });

  it("alerts once with a stable snapshotId on first blocked capture; the next sweep stays quiet", async () => {
    savedDocs["orders/ord_auth2"] = abandoned("ord_auth2");
    savedDocs["payment_intents/intent_auth2"] = {
      orderId: "ord_auth2",
      razorpayOrderId: "rzp_auth2",
    };
    control.razorpayPayments["rzp_auth2"] = {
      items: [{ id: "pay_auth2", status: "captured" }],
    };

    await expireAbandonedUnpaidOrders();
    const first = snapshots.filter((s) => s.orderId === "ord_auth2");
    expect(first).toHaveLength(1);
    expect(first[0].severity).toBe("high");
    expect(first[0].snapshotId).toBe("err_unpaid_blocked_capture_ord_auth2");
    const stampedAt = savedDocs["orders/ord_auth2"].unpaidExpiryBlockedCapture.detectedAtMs;
    expect(typeof stampedAt).toBe("number");

    const secondStats = await expireAbandonedUnpaidOrders();
    expect(secondStats.cancelled).toBe(0);
    expect(snapshots.filter((s) => s.orderId === "ord_auth2")).toHaveLength(1);
    expect(
      savedDocs["orders/ord_auth2"].unpaidExpiryBlockedCapture.detectedAtMs
    ).toBe(stampedAt);
  });

  it("uses one stable snapshotId for a persistent scan failure across sweeps", async () => {
    control.failScan = true;

    await expireAbandonedUnpaidOrders();
    await expireAbandonedUnpaidOrders();

    expect(snapshots).toHaveLength(2);
    expect(new Set(snapshots.map((s) => s.snapshotId)).size).toBe(1);
    expect(snapshots[0].snapshotId).toBe("err_unpaid_expiry_scan_failed");
    expect(snapshots[0].severity).toBe("high");
    expect(snapshots[0].message).toMatch(/scan failed/);
  });

  // --- Abandoned draft with no payment intent (A) ---------------------------

  it("expires an aged server draft that never bound an intent and releases its delivery quote", async () => {
    savedDocs["orders/ord_draft"] = serverDraft("ord_draft", {
      orderType: "delivery",
      fulfillment: "delivery",
      deliveryQuoteId: "dfq_draft",
    });
    savedDocs["delivery_fee_quotes/dfq_draft"] = {
      uid: "cust_qa",
      fee: 50,
      usedByOrderId: "ord_draft",
      usedAt: "t0",
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_draft"].status).toMatchObject({
      code: "CANCELLED",
      terminal: true,
    });
    expect(stats.cancelled).toBe(1);
    // The single-use quote is handed back through the shared cancel path.
    expect(savedDocs["delivery_fee_quotes/dfq_draft"].usedByOrderId).toBeNull();
  });

  it("does not expire a draft when an intent document exists even without a parseable gateway id", async () => {
    savedDocs["orders/ord_corrupt_intent"] = serverDraft("ord_corrupt_intent");
    // A payment attempt BEGAN (the intent was written) but its gateway id was
    // lost: this is an unknown, never proof that the customer never paid.
    savedDocs["payment_intents/intent_corrupt"] = {
      orderId: "ord_corrupt_intent",
      createdAtMs: Date.now(),
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_corrupt_intent"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(1);
  });

  it("does not expire a draft whose payment was started or whose order carries a gateway id", async () => {
    savedDocs["orders/ord_fenced"] = serverDraft("ord_fenced", {
      onlineDraft: {
        version: 1,
        source: "server_online_draft",
        orderId: "ord_fenced",
        customerId: "cust_qa",
        attemptId: "attempt_fenced",
        requestHash: "draft_hash",
        paymentStarted: true,
        createdAtMs: Date.now(),
      },
    });
    savedDocs["orders/ord_identified"] = serverDraft("ord_identified", {
      payment: {
        method: "online",
        status: "pending",
        razorpayOrderId: "order_recorded",
      },
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_fenced"].status.code).toBe("PLACED");
    expect(savedDocs["orders/ord_identified"].status.code).toBe("PLACED");
    expect(stats.cancelled).toBe(0);
    expect(stats.skippedUnknown).toBe(2);
  });

  it("keeps a young unstarted draft until the age gate", async () => {
    savedDocs["orders/ord_young_draft"] = serverDraft("ord_young_draft", {
      createdAt: recentIso,
      placedAt: recentIso,
    });

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_young_draft"].status.code).toBe("PLACED");
    expect(stats.candidates).toBe(0);
    expect(stats.cancelled).toBe(0);
  });

  it("scans legacy string-status orders in a separate lane", async () => {
    savedDocs["orders/ord_legacy_status"] = {
      ...abandoned("ord_legacy_status"),
      // Legacy datastore shape: status is a bare string, invisible to
      // where("status.code", "in", ...).
      status: "PLACED",
    };
    savedDocs["payment_intents/intent_legacy_status"] = {
      orderId: "ord_legacy_status",
      razorpayOrderId: "rzp_legacy_status",
    };
    control.razorpayPayments["rzp_legacy_status"] = { items: [] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_legacy_status"].status.code).toBe("CANCELLED");
    expect(stats.cancelled).toBe(1);
  });

  // --- Blocked-capture marker revalidation (B) ------------------------------

  it("re-checks a blocked marker: a released authorization hold no longer blocks expiry", async () => {
    savedDocs["orders/ord_hold"] = abandoned("ord_hold", {
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: "rzp_hold",
        razorpayPaymentId: "pay_hold",
        gatewayStatus: "authorized",
        source: "gateway_check",
        detectedAtMs: 1,
      },
    });
    savedDocs["payment_intents/intent_hold"] = {
      orderId: "ord_hold",
      razorpayOrderId: "rzp_hold",
    };
    control.razorpayPayments["rzp_hold"] = {
      items: [{ id: "pay_hold", status: "authorized" }],
    };

    const blocked = await expireAbandonedUnpaidOrders();
    expect(savedDocs["orders/ord_hold"].status.code).toBe("PLACED");
    expect(blocked.skippedAuthorized).toBe(1);

    // The hold was released at the gateway: the marker must not outlive it.
    control.razorpayPayments["rzp_hold"] = {
      items: [{ id: "pay_hold", status: "failed" }],
    };
    const released = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_hold"].status.code).toBe("CANCELLED");
    expect(savedDocs["orders/ord_hold"].unpaidExpiryBlockedCapture).toBeNull();
    expect(released.cancelled).toBe(1);
  });

  it("clears a stale live-verify marker when the gateway is clean", async () => {
    savedDocs["orders/ord_stale_marker"] = abandoned("ord_stale_marker", {
      unpaidExpiryBlockedCapture: { source: "cancel_tx_refusal", detectedAtMs: 1 },
    });
    savedDocs["payment_intents/intent_stale"] = {
      orderId: "ord_stale_marker",
      razorpayOrderId: "rzp_stale",
    };
    control.razorpayPayments["rzp_stale"] = { items: [] };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_stale_marker"].status.code).toBe("CANCELLED");
    expect(savedDocs["orders/ord_stale_marker"].unpaidExpiryBlockedCapture).toBeNull();
    expect(stats.cancelled).toBe(1);
  });

  it("checks the marker's gateway id even when its intent document is gone", async () => {
    savedDocs["orders/ord_lost_intent"] = abandoned("ord_lost_intent", {
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: "rzp_lost",
        razorpayPaymentId: "pay_lost",
        gatewayStatus: "captured",
        source: "gateway_check",
        detectedAtMs: 1,
      },
    });
    control.razorpayPayments["rzp_lost"] = {
      items: [{ id: "pay_lost", status: "captured" }],
    };

    const stats = await expireAbandonedUnpaidOrders();

    expect(savedDocs["orders/ord_lost_intent"].status.code).toBe("PLACED");
    expect(stats.skippedAuthorized).toBe(1);
    expect(savedDocs["orders/ord_lost_intent"].unpaidExpiryBlockedCapture).toMatchObject({
      razorpayOrderId: "rzp_lost",
      gatewayStatus: "captured",
    });
  });
});
