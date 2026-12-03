import { describe, it, expect } from "vitest";
import { createPaymentOrderSchema } from "../src/core/validation";
import { couponQuoteSchema } from "../src/modules/coupons/couponRoutes";
import { createCashOrderSchema } from "../src/modules/orders/createCashOrder";
import { createOnlineDraftSchema } from "../src/modules/orders/createOnlineDraft";

/**
 * Contract fixes (2) + (4): resumed-payment and negative-delta option shapes.
 *
 * (2) The customer app's resumed-payment payload sends only `{ id }` per
 * option — the server re-prices every line from the catalogue
 * (applyCatalogBasePrice ignores the cart's price/priceDelta), so the route
 * schema must not demand client money it will never read. Requiring
 * `customizations[].price` / `modifiers[].priceDelta` 400'd every abandoned
 * customized order at POST /payments/createPaymentOrder.
 *
 * (4) Menu data carries legitimate negative option deltas. couponQuoteSchema
 * already bounds them to [-100000, 100000]; the checkout schemas still used
 * min(0), so a basket that quoted fine 400'd at checkout. All option
 * priceDelta bounds are now min(-100000).max(100000); caps still apply.
 */

const RESUMED_ITEM = {
  productId: "prod_burger_1",
  price: 199,
  quantity: 2,
  // Resumed payload: option identity only, no client money.
  customizations: [{ id: "opt_brioche" }],
  modifiers: [{ id: "opt_extra_sauce" }],
};

const resumedPaymentBody = (item: Record<string, unknown> = RESUMED_ITEM) => ({
  items: [item],
  branchId: "branch_a",
  orderType: "delivery" as const,
  orderId: "ord_resumed_1",
});

describe("resumed customized payload validates at createPaymentOrder", () => {
  it("accepts option selections carrying only { id }", () => {
    expect(createPaymentOrderSchema.safeParse(resumedPaymentBody()).success).toBe(true);
  });

  it("accepts a negative option delta inside the shared cap", () => {
    const body = resumedPaymentBody({
      ...RESUMED_ITEM,
      modifiers: [{ id: "opt_no_cheese", priceDelta: -50 }],
    });
    expect(createPaymentOrderSchema.safeParse(body).success).toBe(true);
  });

  it("still caps a present option price on both sides", () => {
    const over = resumedPaymentBody({
      ...RESUMED_ITEM,
      customizations: [{ id: "opt_brioche", price: 100001 }],
    });
    expect(createPaymentOrderSchema.safeParse(over).success).toBe(false);

    const negativePrice = resumedPaymentBody({
      ...RESUMED_ITEM,
      customizations: [{ id: "opt_brioche", price: -1 }],
    });
    expect(createPaymentOrderSchema.safeParse(negativePrice).success).toBe(false);

    const overDelta = resumedPaymentBody({
      ...RESUMED_ITEM,
      modifiers: [{ id: "opt_extra_sauce", priceDelta: 100001 }],
    });
    expect(createPaymentOrderSchema.safeParse(overDelta).success).toBe(false);

    const underDelta = resumedPaymentBody({
      ...RESUMED_ITEM,
      modifiers: [{ id: "opt_extra_sauce", priceDelta: -100001 }],
    });
    expect(createPaymentOrderSchema.safeParse(underDelta).success).toBe(false);
  });
});

describe("negative option deltas quote and validate end to end", () => {
  const NEGATIVE_DELTA = [{ id: "opt_no_cheese", priceDelta: -50 }];

  it("coupon quote accepts a negative option delta", () => {
    expect(
      couponQuoteSchema.safeParse({
        code: "WELCOME10",
        branchId: "branch_a",
        items: [{ productId: "prod_burger_1", quantity: 1, modifiers: NEGATIVE_DELTA }],
      }).success
    ).toBe(true);
  });

  it("createPaymentOrder accepts the same negative-delta basket it quoted", () => {
    expect(
      createPaymentOrderSchema.safeParse(
        resumedPaymentBody({ ...RESUMED_ITEM, modifiers: NEGATIVE_DELTA })
      ).success
    ).toBe(true);
  });

  it("cash create accepts a negative option delta within the cap", () => {
    expect(
      createCashOrderSchema.safeParse({
        orderId: "ord_cash_neg_1",
        orderType: "takeaway",
        items: [
          {
            productId: "prod_burger_1",
            quantity: 1,
            modifiers: NEGATIVE_DELTA,
          },
        ],
        expectedTotalPaise: 0,
      }).success
    ).toBe(true);
  });

  it("online draft accepts a negative option delta within the cap", () => {
    expect(
      createOnlineDraftSchema.safeParse({
        orderId: "ord_draft_neg_1",
        attemptId: "attempt_neg_1",
        storeId: "store_a",
        orderType: "takeaway",
        items: [
          {
            productId: "prod_burger_1",
            quantity: 1,
            customizations: [{ id: "opt_brioche" }],
            modifiers: NEGATIVE_DELTA,
          },
        ],
      }).success
    ).toBe(true);
  });

  it("all three checkout schemas still reject a delta below the floor", () => {
    const tooLow = [{ id: "opt_no_cheese", priceDelta: -100001 }];
    expect(
      createPaymentOrderSchema.safeParse(
        resumedPaymentBody({ ...RESUMED_ITEM, modifiers: tooLow })
      ).success
    ).toBe(false);
    expect(
      createCashOrderSchema.safeParse({
        orderId: "ord_cash_neg_2",
        orderType: "takeaway",
        items: [{ productId: "prod_burger_1", quantity: 1, modifiers: tooLow }],
        expectedTotalPaise: 0,
      }).success
    ).toBe(false);
    expect(
      createOnlineDraftSchema.safeParse({
        orderId: "ord_draft_neg_2",
        attemptId: "attempt_neg_2",
        storeId: "store_a",
        orderType: "takeaway",
        items: [{ productId: "prod_burger_1", quantity: 1, modifiers: tooLow }],
      }).success
    ).toBe(false);
  });
});
