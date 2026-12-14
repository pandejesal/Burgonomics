/**
 * Pricing parity pin: `shared/` constants vs the two live implementations.
 *
 * Run:  node --test shared/tests/pricing-parity.test.mjs
 *   or  npm test --prefix shared
 *
 * FINDING (2026-12-12): there was NO pricing module in `shared/` before this
 * change, and neither live implementation imports `@burgonomics/shared`:
 *  - Customer: burgonomics-foundation-core/src/shared/pricing/pricingEngine.ts
 *    (its own `src/shared/`, zero imports, duplicates GST_RATE/threshold).
 *  - Functions: functions/src/modules/payments/taxRates.ts + pricing.engine.ts
 *    (relative imports only, duplicates the same literals).
 * So `shared/src/pricing/pricing.constants.ts` is DEAD until wired in. This
 * test is the guard that stops the three copies drifting apart meanwhile:
 * it pins the duplicated literals and formula shapes in both implementations
 * to the shared constants, and asserts the divergences that are legitimate
 * (documented inline) instead of pretending they do not exist.
 *
 * It reads sources as text: importing the Functions engine would drag in
 * firebase-admin, and importing the customer engine would need TS tooling.
 * Literal/formula-shape pins are exactly the drift surface here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(repoRoot, rel), "utf8");

const sharedConstants = read("shared/src/pricing/pricing.constants.ts");
const customer = read(
  "burgonomics-foundation-core/src/shared/pricing/pricingEngine.ts",
);
const functionsRates = read("functions/src/modules/payments/taxRates.ts");
const functionsEngine = read("functions/src/modules/payments/pricing.engine.ts");

/** Extract `export const NAME = <number>;` as a Number (strips `_` separators). */
function constantValue(source, name) {
  const match = source.match(
    new RegExp(`export const ${name} = ([0-9_]+(?:\\.[0-9]+)?);`),
  );
  assert.ok(match, `${name} not found as a numeric export`);
  return Number(match[1].replaceAll("_", ""));
}

const round2 = (n) => Math.round(n * 100) / 100;
/** The one inclusive-GST formula both engines must implement. */
const includedGst = (amount, rate) => round2((amount * rate) / (1 + rate));

test("shared pricing module is not imported by either live implementation (dead until wired)", () => {
  for (const [label, source] of [
    ["customer pricingEngine", customer],
    ["functions taxRates", functionsRates],
    ["functions pricing.engine", functionsEngine],
  ]) {
    assert.doesNotMatch(
      source,
      /@burgonomics\/shared/,
      `${label} now imports @burgonomics/shared: delete the duplicated ` +
        `literals, keep this pin on the shared values, and update this test.`,
    );
  }
});

test("GST_RATE is 0.05 in shared, customer and functions", () => {
  const shared = constantValue(sharedConstants, "GST_RATE");
  assert.equal(shared, 0.05);
  assert.equal(constantValue(customer, "GST_RATE"), shared);
  assert.equal(constantValue(functionsRates, "GST_RATE"), shared);
});

test("FREE_DELIVERY_THRESHOLD_PAISE is 30000 (Rs.300) in all three", () => {
  const shared = constantValue(sharedConstants, "FREE_DELIVERY_THRESHOLD_PAISE");
  assert.equal(shared, 30_000);
  assert.equal(constantValue(customer, "FREE_DELIVERY_THRESHOLD_PAISE"), shared);
  assert.equal(constantValue(functionsRates, "FREE_DELIVERY_THRESHOLD_PAISE"), shared);
});

test("inclusive-GST formula shape matches in both engines, and reproduces the shared vectors", () => {
  // Customer: includedGst() helper. Functions: inline in computeSnapshotPricing.
  assert.match(customer, /\(amount \* gstRate\) \/ \(1 \+ gstRate\)/);
  assert.match(functionsEngine, /\(netFood \* GST_RATE\) \/ \(1 \+ GST_RATE\)/);
  // Both round to paise the same way.
  assert.match(customer, /Math\.round\([^)]*\* 100\) \/ 100/);
  assert.match(functionsEngine, /Math\.round\([^)]*\* 100\) \/ 100/);
  // The R1 vectors both existing suites assert (105 -> exactly 5, never 5.25).
  const rate = constantValue(sharedConstants, "GST_RATE");
  for (const [amount, gst] of [
    [100, 4.76],
    [105, 5],
    [333, 15.86],
    [1109, 52.81],
  ]) {
    assert.equal(includedGst(amount, rate), gst, `GST on ${amount}`);
  }
});

test("grand total adds fees only (no tax on top) in both engines", () => {
  assert.match(customer, /taxableAmount \+ packagingFee \+ deliveryFee/);
  assert.match(functionsEngine, /netFood \+ packagingFee \+ deliveryFee/);
});

test("free delivery is measured on the GROSS subtotal in both engines", () => {
  // Customer compares the pre-discount subtotal in paise against the
  // server-resolved outlet threshold carried in the pricing config (the
  // Rs.300 constant remains only as the legacy fallback).
  assert.match(customer, /toPaise\(subtotal\) >= freeDeliveryThresholdPaise/);
  assert.match(customer, /FREE_DELIVERY_THRESHOLD_PAISE/);
  // Functions compares foodSubtotalPaise (before discount/loyalty) likewise.
  assert.match(functionsEngine, /foodSubtotalPaise >= freeDeliveryThresholdPaise/);
});

test("CGST/SGST split sums back to GST exactly in both engines", () => {
  assert.match(customer, /round2\(taxes - cgst\)/);
  assert.match(functionsEngine, /gstPaise - cgstPaise/);
});

/* ------------------------------------------------------------------ *
 * Documented legitimate divergences — asserted so they stay explicit.
 * ------------------------------------------------------------------ */

test("DIVERGENCE (legitimate): loyalty redemption exists only server-side", () => {
  // Functions: 1pt = Rs.1, capped at 20% of the food subtotal.
  assert.match(functionsEngine, /Math\.round\(foodSubtotal \* 0\.2\)/);
  // Customer engine has no loyalty parameter at all (handled outside it).
  assert.doesNotMatch(customer, /loyalty/i);
});

test("DIVERGENCE (legitimate): functions prices from the catalog, customer from the cart line", () => {
  // Functions refuses unverifiable lines and never charges the client's price.
  assert.match(functionsEngine, /ITEM_PRICE_UNVERIFIED/);
  assert.match(functionsEngine, /applyCatalogBasePrice/);
  assert.doesNotMatch(customer, /ITEM_PRICE_UNVERIFIED/);
  // Customer trusts an all-in `unitPrice` when present (no re-adding add-ons).
  assert.match(customer, /item\.unitPrice !== undefined/);
});

test("DIVERGENCE (legitimate): delivery fee is server-required vs client placeholder 0", () => {
  // Functions throws without a persisted courier quote.
  assert.match(functionsEngine, /DELIVERY_FEE_REQUIRED/);
  // Customer default config carries 0 and checkout blocks until quoted.
  assert.match(customer, /export const DEFAULT_PRICING_CONFIG[\s\S]*?deliveryFee: 0,/);
});

test("DIVERGENCE (legitimate): brand-commission split is server-only", () => {
  assert.equal(constantValue(functionsRates, "BRAND_COMMISSION_RATE"), 0.05);
  assert.equal(constantValue(functionsRates, "COMMISSION_GST_RATE"), 0.18);
  assert.doesNotMatch(customer, /BRAND_COMMISSION_RATE|COMMISSION_GST_RATE/);
});
