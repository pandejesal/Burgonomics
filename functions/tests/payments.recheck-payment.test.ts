import { beforeEach, describe, expect, it, vi } from "vitest";
import { isServiceRefusal } from "../src/core/httpErrors";
import {
  isAbandonedUnpaidOnlineOrder,
  isUnpaidCancelSafeToMarkFailed,
} from "../src/modules/orders/paymentGate";
import {
  recheckDraftPayment,
  recheckPaymentSchema,
} from "../src/modules/payments/recheckPayment";

const { state, mockDb, defaultGetRazorpayClient } = vi.hoisted(() => {
  const state = {
    docs: {} as Record<string, any>,
    writeCount: 0,
    txCount: 0,
    beforeTxRead: null as null | (() => void),
    failIntentQuery: false,
  };

  const clone = (value: any): any =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const isPlainObject = (value: any): boolean =>
    !!value && typeof value === "object" && !Array.isArray(value);

  const setNested = (target: Record<string, any>, key: string, value: any, merge: boolean) => {
    const segments = key.split(".");
    let cursor = target;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!isPlainObject(cursor[seg])) cursor[seg] = {};
      cursor = cursor[seg];
    }
    const leaf = segments[segments.length - 1];
    if (merge && isPlainObject(value) && isPlainObject(cursor[leaf])) {
      cursor[leaf] = { ...cursor[leaf], ...clone(value) };
    } else {
      cursor[leaf] = clone(value);
    }
  };

  const mergeInto = (target: Record<string, any>, patch: Record<string, any>, merge: boolean) => {
    const next = merge ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      setNested(next, key, value, merge);
    }
    return next;
  };

  const getField = (data: any, field: string): any =>
    field.split(".").reduce((acc: any, key) => (acc == null ? undefined : acc[key]), data);

  const makeRef = (colName: string, id: string) => {
    const path = `${colName}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(state.docs, path),
        id,
        data: () => clone(state.docs[path]),
        ref,
      }),
    };
    return ref;
  };

  const makeQuery = (
    colName: string,
    field: string,
    _op: string,
    value: any,
    sortField?: string,
    afterId?: string,
    limitN?: number
  ): any => ({
    orderBy: (f: any) =>
      makeQuery(colName, field, _op, value, typeof f === "string" ? f : "__id", afterId, limitN),
    startAfter: (id: string) =>
      makeQuery(colName, field, _op, value, sortField, id, limitN),
    limit: (n: number) =>
      makeQuery(colName, field, _op, value, sortField, afterId, n),
    get: async () => {
      if (state.failIntentQuery && colName === "payment_intents") {
        throw new Error("payment_intents unavailable");
      }
      let entries = Object.entries(state.docs)
        .filter(([path]) => path.startsWith(`${colName}/`))
        .filter(([, data]) => getField(data, field) === value);
      if (sortField === "__id") {
        entries.sort(([a], [b]) => a.split("/")[1].localeCompare(b.split("/")[1]));
      }
      if (afterId) {
        entries = entries.filter(([path]) => path.split("/")[1] > afterId);
      }
      if (typeof limitN === "number") entries = entries.slice(0, limitN);
      const docs = entries.map(([path, data]) => ({
        id: path.split("/")[1],
        data: () => clone(data),
      }));
      return { empty: docs.length === 0, docs, size: docs.length };
    },
  });

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (id: string) => makeRef(colName, id),
      where: (field: string, op: string, value: any) =>
        makeQuery(colName, field, op, value),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      state.txCount += 1;
      const staged: Array<{ path: string; data: any; merge: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          state.beforeTxRead?.();
          state.beforeTxRead = null;
          return {
            exists: Object.prototype.hasOwnProperty.call(state.docs, ref.path),
            id: ref.id,
            data: () => clone(state.docs[ref.path]),
            ref,
          };
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          staged.push({ path: ref.path, data: clone(data), merge: opts?.merge === true });
        },
      };
      const result = await fn(tx);
      for (const write of staged) {
        const prev = state.docs[write.path] ?? {};
        state.docs[write.path] = mergeInto(prev, write.data, write.merge);
        state.writeCount += 1;
      }
      return result;
    }),
  };

  const defaultGetRazorpayClient = vi.fn(() => {
    throw new Error("Razorpay live keys missing — refusing gateway call (fail-closed).");
  });

  return { state, mockDb, defaultGetRazorpayClient };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));
vi.mock("firebase-admin/firestore", () => ({
  FieldValue: { serverTimestamp: () => "MOCK_SERVER_TS" },
  FieldPath: { documentId: () => "__name__" },
  getFirestore: () => mockDb,
}));
vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => defaultGetRazorpayClient(),
}));

const CUSTOMER = "cust_qa";

function seedOnlineDraft(
  id: string,
  over: Record<string, any> = {},
  rzpOrderIds: string[] = ["rzp_ord_1"]
) {
  state.docs[`orders/${id}`] = {
    customerId: CUSTOMER,
    userId: CUSTOMER,
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    paymentChannel: "razorpay_pending_label_only", // not server marker; keep realistic below
    payment: { method: "online", label: "Pay Online", status: "pending", razorpayOrderId: rzpOrderIds[0] },
    paymentStatus: "pending",
    ...over,
  };
  // Never plant a truthy paymentChannel by accident unless explicitly overridden.
  if (!Object.prototype.hasOwnProperty.call(over, "paymentChannel")) {
    delete state.docs[`orders/${id}`].paymentChannel;
  }
  rzpOrderIds.forEach((rzpId, index) => {
    state.docs[`payment_intents/intent_${id}_${index}`] = {
      orderId: id,
      razorpayOrderId: rzpId,
      createdAtMs: 1_000 - index,
    };
  });
}

function fakeRazorpay(handlers: Record<string, any> | ((rzpOrderId: string) => any)) {
  const fetchPayments = vi.fn(async (rzpOrderId: string) => {
    const value = typeof handlers === "function" ? handlers(rzpOrderId) : handlers[rzpOrderId];
    if (value instanceof Error) throw value;
    if (typeof value === "function") return value();
    return value !== undefined ? value : { items: [] };
  });
  return { client: { orders: { fetchPayments } }, fetchPayments };
}

async function expectRecheckError(
  promise: Promise<unknown>,
  statusCode: number,
  code: string
) {
  try {
    await promise;
  } catch (err: any) {
    expect(err.statusCode).toBe(statusCode);
    expect(err.code).toBe(code);
    expect(isServiceRefusal(err)).toBe(true);
    return err;
  }
  throw new Error(`Expected rejection ${statusCode} ${code}, but resolved`);
}

describe("recheckDraftPayment", () => {
  beforeEach(() => {
    state.docs = {};
    state.writeCount = 0;
    state.txCount = 0;
    state.beforeTxRead = null;
    state.failIntentQuery = false;
    defaultGetRazorpayClient.mockClear();
  });

  it("validates orderId with a strict bounded schema", () => {
    expect(recheckPaymentSchema.parse({ orderId: "  ord_1  " })).toEqual({ orderId: "ord_1" });
    expect(recheckPaymentSchema.safeParse({ orderId: "" }).success).toBe(false);
    expect(recheckPaymentSchema.safeParse({ orderId: "x".repeat(129) }).success).toBe(false);
    expect(recheckPaymentSchema.safeParse({ orderId: "ord_1", extra: 1 }).success).toBe(false);
  });

  it("rejects a missing order with 404 ORDER_NOT_FOUND and no writes", async () => {
    const rzp = fakeRazorpay({});
    const err = await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_missing",
        getRazorpayClient: () => rzp.client,
      }),
      404,
      "ORDER_NOT_FOUND"
    );
    expect(err.message).toBeTruthy();
    expect(state.writeCount).toBe(0);
    expect(state.txCount).toBe(0);
  });

  it("rejects another customer's order (and a stale disagreeing userId alias) with 403 ORDER_FORBIDDEN", async () => {
    seedOnlineDraft("ord_other", { customerId: "cust_owner", userId: "cust_owner" });
    const rzp = fakeRazorpay({ rzp_ord_1: { items: [{ id: "pay_1", status: "failed" }] } });
    await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_other",
        getRazorpayClient: () => rzp.client,
      }),
      403,
      "ORDER_FORBIDDEN"
    );

    // Conflicting alias: canonical customerId wins; stale userId is refused.
    seedOnlineDraft("ord_conflict", { customerId: "cust_owner", userId: CUSTOMER });
    await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_conflict",
        getRazorpayClient: () => rzp.client,
      }),
      403,
      "ORDER_FORBIDDEN"
    );
    expect(rzp.fetchPayments).not.toHaveBeenCalled();
    expect(state.writeCount).toBe(0);
  });

  it("rejects non-online COD / cash / walk-in orders with 400 RECHECK_NOT_ONLINE and no write", async () => {
    seedOnlineDraft("ord_cod", { payment: { method: "cod", status: "pending" }, paymentMethod: "cod" });
    seedOnlineDraft("ord_cash", { payment: { method: "cash", status: "pending" }, paymentChannel: "cash" });
    seedOnlineDraft("ord_walkin_upi", {
      customerId: "cust_walkin",
      payment: { method: "upi", status: "pending" },
    });

    for (const [orderId, uid] of [
      ["ord_cod", CUSTOMER],
      ["ord_cash", CUSTOMER],
      ["ord_walkin_upi", "cust_walkin"],
    ]) {
      await expectRecheckError(
        recheckDraftPayment({
          db: mockDb,
          customerId: uid,
          internalOrderId: orderId,
          getRazorpayClient: () => {
            throw new Error("must not reach gateway for cash orders");
          },
        }),
        400,
        "RECHECK_NOT_ONLINE"
      );
    }
    expect(state.writeCount).toBe(0);
    expect(state.txCount).toBe(0);
    expect(state.docs["orders/ord_cod"].payment.status).toBe("pending");
  });

  it("returns outcome paid on a Razorpay captured payment even while Firestore still says pending (no failed write)", async () => {
    seedOnlineDraft("ord_captured");
    const rzp = fakeRazorpay({
      rzp_ord_1: { items: [{ id: "pay_cap", status: "captured", amount: 50000 }] },
    });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_captured",
      getRazorpayClient: () => rzp.client,
    });
    expect(res).toEqual({ outcome: "paid", orderId: "ord_captured" });
    expect(state.docs["orders/ord_captured"].payment.status).toBe("pending");
    expect(state.docs["orders/ord_captured"].paymentStatus).toBe("pending");
    expect(state.writeCount).toBe(0);
  });

  it("finds a captured payment on an OLDER bound payment_intent while the newest intent failed", async () => {
    seedOnlineDraft("ord_multi", {}, ["rzp_new", "rzp_old"]);
    // Reorder createdAtMs so rzp_new sorts newest.
    state.docs["payment_intents/intent_ord_multi_0"].createdAtMs = 2000;
    state.docs["payment_intents/intent_ord_multi_1"].createdAtMs = 1000;
    const rzp = fakeRazorpay({
      rzp_new: { items: [{ id: "pay_fail", status: "failed" }] },
      rzp_old: { items: [{ id: "pay_cap", status: "captured" }] },
    });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_multi",
      getRazorpayClient: () => rzp.client,
    });
    expect(res.outcome).toBe("paid");
    expect(rzp.fetchPayments).toHaveBeenCalledWith("rzp_new");
    expect(rzp.fetchPayments).toHaveBeenCalledWith("rzp_old");
    expect(state.writeCount).toBe(0);
  });

  it("returns paid for a refunded payment without writing", async () => {
    seedOnlineDraft("ord_refunded");
    const rzp = fakeRazorpay({
      rzp_ord_1: { items: [{ id: "pay_ref", status: "refunded" }] },
    });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_refunded",
      getRazorpayClient: () => rzp.client,
    });
    expect(res.outcome).toBe("paid");
    expect(state.writeCount).toBe(0);
  });

  it("returns pending (no failed write) for authorized and created payments", async () => {
    for (const status of ["authorized", "created"]) {
      const id = `ord_${status}`;
      seedOnlineDraft(id);
      const rzp = fakeRazorpay({
        rzp_ord_1: { items: [{ id: `pay_${status}`, status }] },
      });
      const res = await recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: id,
        getRazorpayClient: () => rzp.client,
      });
      expect(res).toEqual({ outcome: "pending", orderId: id });
      expect(state.docs[`orders/${id}`].payment.status).toBe("pending");
      expect(state.writeCount).toBe(0);
    }
  });

  it("returns pending when an older attempt failed but another bound attempt is created", async () => {
    seedOnlineDraft("ord_mixed", {}, ["rzp_a", "rzp_b"]);
    const rzp = fakeRazorpay({
      rzp_a: { items: [{ id: "pay_f", status: "failed" }] },
      rzp_b: { items: [{ id: "pay_c", status: "created" }] },
    });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_mixed",
      getRazorpayClient: () => rzp.client,
    });
    expect(res.outcome).toBe("pending");
    expect(state.writeCount).toBe(0);
  });

  it("marks the draft failed (uncaptured) when Razorpay returns 0 payment records, matching payment.failed webhook fields", async () => {
    seedOnlineDraft("ord_zero_pay");
    const rzp = fakeRazorpay({ rzp_ord_1: { items: [] } });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_zero_pay",
      nowMs: 1_700_000_000_000,
      getRazorpayClient: () => rzp.client,
    });
    expect(res).toEqual({ outcome: "uncaptured", orderId: "ord_zero_pay" });

    const stored = state.docs["orders/ord_zero_pay"];
    expect(stored.paymentStatus).toBe("failed");
    expect(stored.payment.status).toBe("failed");
    expect(stored["payment.status"]).toBeUndefined(); // dotted key merged into nested object
    expect(stored.payment.failedAt).toBe("MOCK_SERVER_TS");
    expect(stored.updatedAt).toBe("MOCK_SERVER_TS");
    expect(stored.payment.method).toBe("online");
    // Order status is NOT cancelled by recheck — retirement owns that.
    expect(stored.status.code).toBe("PLACED");

    // Proven-uncaptured readers see a failed, safe-to-retire/expiry-cancel draft.
    expect(isUnpaidCancelSafeToMarkFailed(stored)).toBe(true);
    expect(isAbandonedUnpaidOnlineOrder(stored)).toBe(true);
  });

  it("marks the draft failed (uncaptured) when every gateway payment record is failed", async () => {
    seedOnlineDraft("ord_all_failed");
    const rzp = fakeRazorpay({
      rzp_ord_1: {
        items: [
          { id: "pay_fail_1", status: "failed" },
          { id: "pay_fail_2", status: "failed" },
        ],
      },
    });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_all_failed",
      getRazorpayClient: () => rzp.client,
    });
    expect(res).toEqual({ outcome: "uncaptured", orderId: "ord_all_failed" });
    const stored = state.docs["orders/ord_all_failed"];
    expect(stored.paymentStatus).toBe("failed");
    expect(stored.payment.status).toBe("failed");
    expect(stored.payment.lastFailedPaymentId).toBe("pay_fail_1");
    expect(isUnpaidCancelSafeToMarkFailed(stored)).toBe(true);
    expect(isAbandonedUnpaidOnlineOrder(stored)).toBe(true);
  });

  it("treats an intent doc with NO readable gateway order id as pending (unknown), never failed", async () => {
    seedOnlineDraft("ord_corrupt_intent", {}, []);
    state.docs["payment_intents/corrupt_1"] = { orderId: "ord_corrupt_intent" };
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_corrupt_intent",
      getRazorpayClient: () => {
        throw new Error("should not need Razorpay when no gateway id is bound");
      },
    });
    expect(res).toEqual({ outcome: "pending", orderId: "ord_corrupt_intent" });
    expect(state.writeCount).toBe(0);
  });

  it("rejects 503 RECHECK_GATEWAY_UNAVAILABLE with ZERO Firestore writes when fetchPayments rejects", async () => {
    seedOnlineDraft("ord_gw_throw");
    const rzp = fakeRazorpay({
      rzp_ord_1: new Error("502 Bad Gateway from provider"),
    });
    await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_gw_throw",
        getRazorpayClient: () => rzp.client,
      }),
      503,
      "RECHECK_GATEWAY_UNAVAILABLE"
    );
    expect(state.writeCount).toBe(0);
    expect(state.txCount).toBe(0);
    expect(state.docs["orders/ord_gw_throw"].payment.status).toBe("pending");
  });

  it("rejects 503 RECHECK_GATEWAY_UNAVAILABLE with ZERO writes on malformed gateway response", async () => {
    seedOnlineDraft("ord_gw_bad_shape");
    const rzp = fakeRazorpay({ rzp_ord_1: { unexpected: true } });
    await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_gw_bad_shape",
        getRazorpayClient: () => rzp.client,
      }),
      503,
      "RECHECK_GATEWAY_UNAVAILABLE"
    );
    expect(state.writeCount).toBe(0);
  });

  it("rejects 503 on a hung Razorpay fetch (deadline budget) without writing failed", async () => {
    vi.useFakeTimers();
    try {
      seedOnlineDraft("ord_gw_hang");
      const rzp = fakeRazorpay({
        rzp_ord_1: () => new Promise(() => undefined),
      });
      const pending = recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_gw_hang",
        getRazorpayClient: () => rzp.client,
      });
      const assertion = expectRecheckError(pending, 503, "RECHECK_GATEWAY_UNAVAILABLE");
      await vi.advanceTimersByTimeAsync(4_000);
      await assertion;
      expect(state.writeCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects 503 RECHECK_UNAVAILABLE when default Razorpay client factory throws (unconfigured keys), zero writes", async () => {
    seedOnlineDraft("ord_no_keys");
    await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_no_keys",
      }),
      503,
      "RECHECK_UNAVAILABLE"
    );
    expect(defaultGetRazorpayClient).toHaveBeenCalledTimes(1);
    expect(state.writeCount).toBe(0);
  });

  it("rejects 503 with zero writes when payment_intents binding read fails", async () => {
    seedOnlineDraft("ord_intent_fail");
    state.failIntentQuery = true;
    const rzp = fakeRazorpay({});
    await expectRecheckError(
      recheckDraftPayment({
        db: mockDb,
        customerId: CUSTOMER,
        internalOrderId: "ord_intent_fail",
        getRazorpayClient: () => rzp.client,
      }),
      503,
      "RECHECK_BINDING_UNAVAILABLE"
    );
    expect(rzp.fetchPayments).not.toHaveBeenCalled();
    expect(state.writeCount).toBe(0);
  });

  it("tx guard catches a concurrent razorpayPaymentId capture marker committed after gateway fetch -> pending, no overwrite", async () => {
    seedOnlineDraft("ord_race_capture");
    const rzp = fakeRazorpay({ rzp_ord_1: { items: [] } });
    state.beforeTxRead = () => {
      state.docs["orders/ord_race_capture"] = {
        ...state.docs["orders/ord_race_capture"],
        payment: {
          ...state.docs["orders/ord_race_capture"].payment,
          status: "captured",
          razorpayPaymentId: "pay_race_123",
          capturedAmountPaise: 50000,
        },
        paymentChannel: "razorpay",
        paymentStatus: "captured",
      };
    };
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_race_capture",
      getRazorpayClient: () => rzp.client,
    });
    expect(res).toEqual({ outcome: "pending", orderId: "ord_race_capture" });
    const stored = state.docs["orders/ord_race_capture"];
    expect(stored.payment.status).toBe("captured");
    expect(stored.payment.razorpayPaymentId).toBe("pay_race_123");
    expect(stored.paymentStatus).toBe("captured");
    expect(state.writeCount).toBe(0);
  });

  it("tx guard refuses to fail an order that advanced past PLACED/PENDING after fetch -> pending", async () => {
    seedOnlineDraft("ord_race_pos");
    const rzp = fakeRazorpay({ rzp_ord_1: { items: [] } });
    state.beforeTxRead = () => {
      state.docs["orders/ord_race_pos"] = {
        ...state.docs["orders/ord_race_pos"],
        status: { code: "PREPARING", label: "Preparing", kind: "upcoming", terminal: false },
      };
    };
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_race_pos",
      getRazorpayClient: () => rzp.client,
    });
    expect(res.outcome).toBe("pending");
    expect(state.docs["orders/ord_race_pos"].status.code).toBe("PREPARING");
    expect(state.docs["orders/ord_race_pos"].payment.status).toBe("pending");
    expect(state.writeCount).toBe(0);
  });

  it("tx guard refuses when reconciliation marker is present even with 0 gateway payments -> pending", async () => {
    seedOnlineDraft("ord_recon", { reconciliation: { state: "payment_review" } });
    const rzp = fakeRazorpay({ rzp_ord_1: { items: [] } });
    const res = await recheckDraftPayment({
      db: mockDb,
      customerId: CUSTOMER,
      internalOrderId: "ord_recon",
      getRazorpayClient: () => rzp.client,
    });
    expect(res.outcome).toBe("pending");
    expect(state.docs["orders/ord_recon"].payment.status).toBe("pending");
    expect(state.writeCount).toBe(0);
  });
});
