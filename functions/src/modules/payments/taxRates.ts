/**
 * Tax and brand-commercial constants (owner decision 2026-11-30).
 *
 * Menu prices are GST-inclusive at 5% (`GST_RATE`). The brand commission is 5%
 * of the PRE-GST net food value, plus 18% GST on the commission itself. Delivery
 * is free for the customer when the GROSS food subtotal (before discounts, GST
 * inclusive) is at least Rs.300; the brand pays the courier quote on those
 * orders. This is the owner decision of 2026-11-30: the gross threshold is
 * deliberate, including on a heavily discounted basket.
 */

/** Menu prices are GST-inclusive at 5%. */
export const GST_RATE = 0.05;

/** Brand commission on the pre-GST net food value. */
export const BRAND_COMMISSION_RATE = 0.05;

/** GST charged on the brand commission. */
export const COMMISSION_GST_RATE = 0.18;

/**
 * Razorpay processing fee on ONLINE money, charged to the BRANCH.
 *
 * 2% + 18% GST on that 2% = 2.36% of the online net after refunds. Provisional
 * owner decision 2026-12-06, pending Aditya Dave's confirmation of the blended
 * rate: the fee used to be absorbed by the brand, and it now appears as its own
 * statement line. A refund reverses the fee on the refunded amount, so a full
 * refund leaves a zero fee.
 */
export const RAZORPAY_GATEWAY_FEE_RATE = 0.0236;

/** Free delivery threshold, in paise: Rs.300 gross food (before discounts). */
export const FREE_DELIVERY_THRESHOLD_PAISE = 30_000;
