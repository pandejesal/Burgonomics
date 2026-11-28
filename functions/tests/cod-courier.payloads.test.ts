import { describe, expect, it } from "vitest";

import { buildBorzoBookingPayload } from "../src/modules/dispatch/providers/borzo.adapter";
import {
  buildShadowfaxOrderDetails,
  buildShadowfaxServiceabilityPayload,
} from "../src/modules/dispatch/providers/shadowfax.adapter";

const ready = { enabled: true, providers: { borzo: true, shadowfax: true } };

const order = (cash: boolean, cashDuePaise = 12345) => ({
  orderType: "delivery",
  branchId: "branch_a",
  branchName: "Burgonomics Surat",
  branchAddress: "Adajan",
  branchCity: "Surat",
  branchState: "Gujarat",
  branchPincode: "395009",
  store: { name: "Burgonomics Surat", phone: "02612222222", city: "Surat" },
  customerPhone: "9999988888",
  deliveryAddress: { full: "12 Test Street", city: "Surat", contactPhone: "9999988888" },
  paymentChannel: cash ? "cash" : "razorpay",
  paymentMethod: cash ? "cod" : "upi",
  payment: { method: cash ? "cod" : "upi", status: cash ? "pending" : "completed" },
  paymentStatus: cash ? "pending" : "completed",
  cashDuePaise: cash ? cashDuePaise : 0,
  pricing: { grandTotal: 999 },
  cashOnDelivery: { courierCod: ready },
  items: [],
});

const ctx = (cash: boolean, cashDuePaise = 12345): any => ({
  orderId: "order_cod_1",
  order: order(cash, cashDuePaise),
  customerName: "Asha",
  customerPhone: "9999988888",
  pickup: { lat: 21.18, lng: 72.81 },
  drop: { lat: 21.19, lng: 72.82 },
});

// The wire body is what the vendor sees; assert the SERIALIZED POST, not just
// an in-memory builder result.
const posted = (cash: boolean, cashDuePaise = 12345) =>
  JSON.parse(JSON.stringify(buildBorzoBookingPayload(ctx(cash, cashDuePaise))));

describe("no rider cash instruction is built for a payable COD order", () => {
  it("throws before a Borzo payload can carry taking_amount on the drop point", () => {
    expect(() => buildBorzoBookingPayload(ctx(true))).toThrow(/paid online/i);
  });

  it("throws before a Shadowfax place-order can carry a collection instruction", () => {
    expect(() => buildShadowfaxOrderDetails(ctx(true))).toThrow(/paid online/i);
    // Serviceability is a quote, not a booking: it must not advertise cash either.
    expect(buildShadowfaxServiceabilityPayload(ctx(true))).not.toMatchObject({ paid: "false" });
  });

  it("keeps the prepaid payload shape and its no-COD-keys protection", () => {
    const payload = posted(false);
    expect(payload.points).toHaveLength(2);
    for (const point of payload.points) {
      expect(point).not.toHaveProperty("taking_amount");
      expect(point).not.toHaveProperty("is_cod_cash_voucher_required");
      expect(point).not.toHaveProperty("is_order_payment_here");
    }
    expect(payload).not.toHaveProperty("taking_amount");
    expect(payload).not.toHaveProperty("is_order_payment_here");
  });

  it("emits no cash instruction for a server-verified zero-due cash order", () => {
    const payload = posted(true, 0);
    expect(payload.points).toHaveLength(2);
    for (const point of payload.points) {
      expect(point).not.toHaveProperty("taking_amount");
      expect(point).not.toHaveProperty("is_cod_cash_voucher_required");
      expect(point).not.toHaveProperty("is_order_payment_here");
    }
    expect(buildShadowfaxOrderDetails(ctx(true, 0))).toMatchObject({ paid: "true", order_value: 0 });
    expect(buildShadowfaxServiceabilityPayload(ctx(true, 0))).toMatchObject({ paid: "true", order_value: 0 });
  });
});

describe("Shadowfax booking uses the documented paid/order_value pair", () => {
  it("never sends paid false or a cash amount for a payable COD order", () => {
    expect(buildShadowfaxServiceabilityPayload(ctx(true))).toMatchObject({ paid: "true" });
    expect(() => buildShadowfaxOrderDetails(ctx(true))).toThrow(/paid online/i);
    // The documented shape stays pinned: no invented collection key.
    const details = buildShadowfaxOrderDetails(ctx(true, 0));
    expect(details).not.toHaveProperty("cod_amount");
    expect(details).toMatchObject({ client_order_id: "order_cod_1" });
  });

  it("keeps prepaid semantics: paid true and the priced order value", () => {
    expect(buildShadowfaxServiceabilityPayload(ctx(false))).toMatchObject({
      paid: "true",
      order_value: 999,
    });
    expect(buildShadowfaxOrderDetails(ctx(false))).toMatchObject({
      paid: "true",
      order_value: 999,
    });
  });
});
