/**
 * Tax and brand-commercial constants (owner decision 2026-12-16).
 *
 * Menu prices are now EXCLUDING GST at 5% (`GST_RATE`): catalog prices are
 * pre-GST, GST is added at checkout on BOTH the (discounted) net food and the
 * packaging fee, and delivery stays untaxed. The brand commission is 5% of the
 * pre-GST net food value, plus 18% GST on the commission itself. Delivery is
 * free for the customer when the GROSS food subtotal (before discounts, still
 * measured on the pre-tax menu subtotal — the same Rs.300 rule as before) is at
 * least Rs.300; the brand pays the courier quote on those orders.
 *
 * Orders priced under the previous GST-INCLUSIVE menu model carry no
 * `pricing.taxModel` stamp; settlements and reprice-verification keep the old
 * `/ (1 + GST_RATE)` extraction for those legacy rows only.
 */

/** GST added at checkout on net food and on the packaging fee: 5%. */
export const GST_RATE = 0.05;

/** Brand commission on the pre-GST net food value. */
export const BRAND_COMMISSION_RATE = 0.05;

/** GST charged on the brand commission. */
export const COMMISSION_GST_RATE = 0.18;

/**
 * Razorpay processing fee on ONLINE money, charged to the BRANCH.
 *
 * 2% + 18% GST on that 2% = 2.36% of the online net after refunds. Confirmed by
 * Aditya Dave 2026-12-07: charged to the franchise payout; math unchanged. The
 * fee used to be absorbed by the brand, and it now appears as its own
 * statement line. A refund reverses the fee on the refunded amount, so a full
 * refund leaves a zero fee.
 */
export const RAZORPAY_GATEWAY_FEE_RATE = 0.0236;

/**
 * Free delivery threshold, in paise: Rs.300 on the pre-discount menu subtotal
 * (pre-GST catalog prices). The rule itself is unchanged by the exclusive-GST
 * model — only what the catalog numbers mean has flipped.
 */
export const FREE_DELIVERY_THRESHOLD_PAISE = 30_000;
