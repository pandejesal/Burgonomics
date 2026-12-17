/**
 * Canonical pricing constants for Burgonomics (`@burgonomics/shared`).
 *
 * STATUS (verified by `shared/tests/pricing-parity.test.mjs`): these constants
 * are currently DEAD CODE — neither the customer app
 * (`burgonomics-foundation-core/src/shared/pricing/pricingEngine.ts`) nor
 * Cloud Functions (`functions/src/modules/payments/taxRates.ts`) imports this
 * module. Each duplicates the values below independently.
 *
 * The parity test pins both duplicated literals/formulas to the values here,
 * so an edit on either side that silently diverges fails the test. Wiring the
 * real import in later should delete the duplicates, not weaken the pin.
 *
 * Money rules these constants encode (owner decision 2026-12-16, superseding
 * the 2026-10-31 / 2026-11-30 GST-inclusive model):
 *  - Menu prices are PRE-GST (GST-EXCLUSIVE) at 5%. GST is ADDED at checkout
 *    on BOTH the DISCOUNTED net food amount and the packaging fee, as
 *    `Math.round(paise * GST_RATE) / 100`. Delivery is untaxed.
 *  - Grand total is summed in paise:
 *    `netFood + foodGst + packagingFee + packagingGst + delivery`.
 *  - CGST/SGST split the TOTAL tax paise: `cgst = round(taxesPaise / 2)`,
 *    `sgst = (taxesPaise - cgstPaise) / 100`, so they always sum to `taxes`.
 *  - Every engine-computed total is stamped `taxModel: "exclusive"`. Orders
 *    without that stamp are legacy GST-inclusive rows and must never be
 *    repriced under the exclusive formula.
 *  - Delivery is free when the GROSS (pre-discount, pre-GST) food subtotal
 *    reaches Rs.300; the threshold is compared in paise.
 */

/** Total GST rate ADDED at checkout on pre-GST (GST-exclusive) menu prices. */
export const GST_RATE = 0.05;

/** Free-delivery threshold in paise: Rs.300 gross (pre-discount, pre-GST) food subtotal. */
export const FREE_DELIVERY_THRESHOLD_PAISE = 30_000;
