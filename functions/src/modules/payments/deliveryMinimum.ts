/**
 * Delivery minimum order, enforced where the server prices the basket.
 *
 * C6 (session 20261129, customer-logic verification): the Rs 149 delivery
 * minimum lived only in the customer app's `PaymentRepository.validateForPayment`,
 * which only the `/payment` route calls. The primary path (cart -> `/checkout`
 * -> `createPaymentOrder` -> Razorpay) never checked it, and nothing on the
 * server did either, so a Rs 100 delivery basket was charged and dispatched.
 *
 * The rule mirrors the customer app's `shared/pricing/pricingEngine.ts`
 * (`checkMinimumOrder`) exactly: delivery only; the storefront's
 * `pricing.minOrderAmount` overrides the default when it is a positive number;
 * the comparison is on the server-priced FOOD subtotal. Takeaway and dine-in
 * have no minimum.
 */
export const DELIVERY_MIN_ORDER_AMOUNT = 149;

export function resolveDeliveryMinimum(override: unknown): number {
  const n = Number(override);
  return Number.isFinite(n) && n > 0
    ? Math.floor(n)
    : DELIVERY_MIN_ORDER_AMOUNT;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function deliveryMinimumError(
  required: number,
  foodSubtotal: number,
): Error {
  const shortfall = round2(required - Math.max(0, foodSubtotal));
  const err: any = new Error(
    `Add items worth ₹${shortfall} more to meet the ₹${required} minimum order.`,
  );
  err.statusCode = 400;
  err.code = "MIN_ORDER";
  err.details = { minOrderAmount: required, shortfall };
  return err;
}

/** Throws a typed 400 `MIN_ORDER` for a below-minimum delivery basket. */
export function assertDeliveryMinimum(args: {
  orderType: string;
  foodSubtotal: number;
  minOrderAmount?: unknown;
}): void {
  if (args.orderType !== "delivery") return;
  const required = resolveDeliveryMinimum(args.minOrderAmount);
  const subtotal = Number(args.foodSubtotal);
  const safe = Number.isFinite(subtotal) && subtotal > 0 ? subtotal : 0;
  if (safe < required) throw deliveryMinimumError(required, safe);
}
