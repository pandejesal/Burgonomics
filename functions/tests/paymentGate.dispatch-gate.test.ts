import { describe, expect, it } from "vitest";
import {
  assertKitchenAdmissionPaid,
  assertOnlineOrderPaid,
  assertWalkInTenderSettled,
  hasServerConfirmedPayment,
  requiresServerCaptureForKitchen,
} from "../src/modules/orders/paymentGate";

/**
 * F04 extension: dispatch booking / Porter used `assertOnlineOrderPaid`, which
 * returned early for every method label other than the literal "online". A
 * legacy order carrying `upi`/`card`/`wallet` (or no method at all) with no
 * server capture marker could therefore book a courier for money we never
 * received. The helper now applies the kitchen rule (server marker unless
 * walk-in or server cash) plus the walk-in tender gate.
 */
describe("dispatch/Porter payment gate", () => {
  const order = (extra: Record<string, unknown>) => ({
    id: "ord_gate",
    customerId: "cust_gate",
    status: { code: "PLACED" },
    ...extra,
  });

  it.each(["upi", "card", "wallet", "netbanking", "ONLINE", ""])(
    "refuses an unpaid non-walk-in order with method %j",
    (method) => {
      expect(() =>
        assertOnlineOrderPaid(
          order({
            payment: { method, status: "pending" },
            paymentMethod: method,
            paymentStatus: "pending",
          }),
        ),
      ).toThrowError(/server-confirmed payment/i);
    },
  );

  it("refuses an order with no payment block at all (fail closed)", () => {
    expect(() => assertOnlineOrderPaid(order({}))).toThrowError(/server-confirmed payment/i);
  });

  it("admits a server-captured online order", () => {
    expect(() =>
      assertOnlineOrderPaid(
        order({ paymentChannel: "razorpay", payment: { method: "online", status: "completed" } }),
      ),
    ).not.toThrow();
  });

  it("admits a server-marked cash/COD order", () => {
    expect(() =>
      assertOnlineOrderPaid(
        order({ paymentChannel: "cash", payment: { method: "cod", status: "pending" } }),
      ),
    ).not.toThrow();
  });

  it("admits a walk-in cash sale but refuses an unsettled walk-in UPI tender", () => {
    expect(() =>
      assertOnlineOrderPaid(
        order({
          customerId: "cust_walkin",
          payment: { method: "cod", status: "pending" },
          paymentMethod: "cod",
        }),
      ),
    ).not.toThrow();
    expect(() =>
      assertOnlineOrderPaid(
        order({
          customerId: "cust_walkin",
          payment: { method: "upi", status: "pending" },
          paymentMethod: "upi",
        }),
      ),
    ).toThrowError(/UPI payment has not settled/i);
  });

  it("keeps the walk-in tender arm independently callable", () => {
    expect(() =>
      assertWalkInTenderSettled(
        order({ customerId: "cust_walkin", payment: { method: "upi", status: "failed" } }),
      ),
    ).toThrow();
  });

  it("admits a server-paid legacy order that lacks the channel field", () => {
    expect(() =>
      assertOnlineOrderPaid(
        order({ payment: { method: "upi", status: "completed" }, paymentStatus: "completed" }),
      ),
    ).not.toThrow();
    expect(() =>
      assertOnlineOrderPaid(
        order({ payment: { method: "upi", status: "pending" }, paymentStatus: "pending" }),
      ),
    ).toThrowError(/server-confirmed payment/i);
  });

  it("kitchen rule agrees with the dispatch rule for every non-walk-in shape", () => {
    // A non-walk-in order without the server channel marker is refused by both
    // lanes; a marked one is admitted by both. (Walk-in has its own tender gate.)
    const unpaidUpi = order({ payment: { method: "upi", status: "pending" } });
    expect(requiresServerCaptureForKitchen(unpaidUpi)).toBe(true);
    expect(() => assertOnlineOrderPaid(unpaidUpi)).toThrow();
    const captured = order({ paymentChannel: "razorpay" });
    expect(requiresServerCaptureForKitchen(captured)).toBe(true);
    expect(() => assertOnlineOrderPaid(captured)).not.toThrow();
  });
});

/**
 * Legacy-capture alignment: dispatch admitted orders whose persisted doc
 * carries legacy capture evidence (completed status / positive captured
 * amount, no `paymentChannel` marker) while the kitchen refused them —
 * a paid order could be booked but never cooked, and the partner app
 * read the same shape as unpaid. Both lanes now share
 * `hasServerConfirmedPayment`.
 */
describe("legacy captured orders — kitchen and dispatch agree", () => {
  const order = (extra: Record<string, unknown>) => ({
    id: "ord_legacy",
    customerId: "cust_legacy",
    status: { code: "PLACED" },
    payment: { method: "online", status: "pending" },
    ...extra,
  });

  const legacyPaidShapes: Array<[string, Record<string, unknown>]> = [
    ["nested payment.status captured, no channel", { payment: { method: "online", status: "captured" } }],
    ["dotted payment.status paid, no channel", { "payment.status": "paid" }],
    ["top-level capturedAmountPaise > 0, no channel", { capturedAmountPaise: 49900 }],
    ["nested capturedAmountPaise > 0, no channel", { payment: { method: "online", status: "pending", capturedAmountPaise: 49900 } }],
    ["channel marker razorpay", { paymentChannel: "razorpay" }],
  ];

  it.each(legacyPaidShapes)("admits %s at BOTH gates", (_label, extra) => {
    const doc = order(extra);
    expect(hasServerConfirmedPayment(doc)).toBe(true);
    expect(() => assertKitchenAdmissionPaid(doc)).not.toThrow();
    expect(() => assertOnlineOrderPaid(doc)).not.toThrow();
  });

  const unpaidShapes: Array<[string, Record<string, unknown>]> = [
    ["no payment evidence at all", {}],
    // The bare top-level `paymentStatus` is not create-value-constrained:
    // a "completed"/"paid" planted at create is a client label, never proof.
    // (The KOT queue lane shares this predicate via `hasCapturedPayment` in
    // orderPush.isKitchenAdmittedForKotQueue, so it refuses there too.)
    ["bare top-level paymentStatus completed alone", { paymentStatus: "completed" }],
    ["bare top-level paymentStatus paid alone", { paymentStatus: "paid" }],
    ["pending everywhere", { paymentStatus: "pending" }],
    ["failed payment", { payment: { method: "online", status: "failed" }, paymentStatus: "failed" }],
    ["zero captured amount", { capturedAmountPaise: 0, paymentStatus: "pending" }],
    ["client cod label only (no server cash marker)", { payment: { method: "cod", status: "pending" }, paymentMethod: "cod" }],
    ["authorized hold is not a capture", { paymentStatus: "authorized" }],
  ];

  it.each(unpaidShapes)("refuses %s at BOTH gates (fail closed)", (_label, extra) => {
    const doc = order(extra);
    expect(hasServerConfirmedPayment(doc)).toBe(false);
    expect(() => assertKitchenAdmissionPaid(doc)).toThrow(/server-confirmed payment/i);
    expect(() => assertOnlineOrderPaid(doc)).toThrow(/server-confirmed payment/i);
  });

  it("server-marked cash still exempts both lanes without capture proof", () => {
    const cash = order({ paymentChannel: "cash", paymentMethod: "cod" });
    expect(() => assertKitchenAdmissionPaid(cash)).not.toThrow();
    expect(() => assertOnlineOrderPaid(cash)).not.toThrow();
  });
});
