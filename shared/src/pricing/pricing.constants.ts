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
 * Money rules these constants encode (owner decision 2026-10-31 / 2026-11-30):
 *  - Menu prices are GST-INCLUSIVE at 5%. The GST share of an inclusive
 *    amount is `amount * GST_RATE / (1 + GST_RATE)` — reported, never added
 *    on top of the total.
 *  - Delivery is free when the GROSS (pre-discount) food subtotal reaches
 *    Rs.300; the threshold is compared in paise.
 */

/** Total GST rate embedded in every (GST-inclusive) menu price. */
export const GST_RATE = 0.05;

/** Free-delivery threshold in paise: Rs.300 gross food subtotal. */
export const FREE_DELIVERY_THRESHOLD_PAISE = 30_000;
