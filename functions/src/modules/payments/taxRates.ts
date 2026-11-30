/**
 * Tax and brand-commercial constants (owner decision 2026-11-30).
 *
 * Menu prices are GST-inclusive at 5% (`GST_RATE`). The brand commission is 5%
 * of the PRE-GST net food value, plus 18% GST on the commission itself. Delivery
 * is free for the customer when the net food value (after discounts, GST
 * inclusive) is at least Rs.300; the brand pays the courier quote on those
 * orders.
 */

/** Menu prices are GST-inclusive at 5%. */
export const GST_RATE = 0.05;

/** Brand commission on the pre-GST net food value. */
export const BRAND_COMMISSION_RATE = 0.05;

/** GST charged on the brand commission. */
export const COMMISSION_GST_RATE = 0.18;

/** Free delivery threshold, in paise: Rs.300 of net food. */
export const FREE_DELIVERY_THRESHOLD_PAISE = 30_000;
