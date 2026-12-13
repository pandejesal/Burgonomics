import { describe, expect, it } from "vitest";
import {
  assertOnlineOrderPaid,
  assertWalkInTenderSettled,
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
