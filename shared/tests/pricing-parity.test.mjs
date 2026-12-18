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
 * MODEL CHANGE (owner decision 2026-12-16): menu prices are PRE-GST (5%). GST
 * is ADDED at checkout on the DISCOUNTED net food amount AND on the packaging
 * fee; delivery stays untaxed. The grand total is summed in paise:
 * `netFood + foodGst + packagingFee + packagingGst + delivery`. Both engines
 * must keep that exact formula — an edit that silently restores the old
 * GST-INCLUSIVE model (`* rate / (1 + rate)` on the live path) fails here.
 *
 * It reads sources as text: importing the Functions engine would drag in
 * firebase-admin, and importing the customer engine would need TS tooling.
 * Literal/formula-shape pins are exactly the drift surface here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(repoRoot, rel), "utf8");
/** Collapses whitespace so multi-line formulas pin without layout brittleness. */
const squash = (source) => source.replace(/\s+/g, " ");
/**
 * Drops `//` and block comments so a code pin can never be satisfied by the
 * prose that DESCRIBES a formula. A comment explaining a retired expression
 * must not keep its guard green after the code changes.
 */
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** Every source this parity pin needs, by readable name. */
const REQUIRED_SOURCES = {
  sharedConstants: "shared/src/pricing/pricing.constants.ts",
  customer: "burgonomics-foundation-core/src/shared/pricing/pricingEngine.ts",
  functionsRates: "functions/src/modules/payments/taxRates.ts",
  functionsEngine: "functions/src/modules/payments/pricing.engine.ts",
};

const missingSources = Object.entries(REQUIRED_SOURCES)
  .filter(([, rel]) => !existsSync(join(repoRoot, rel)))
  .map(([name, rel]) => `${name} (${rel})`);
/**
 * A root clone has no app checkouts (they are separate repositories and
 * gitignored here), so every read below used to throw ENOENT at import and the
 * suite could never pass on a fresh clone. Skipping is ONLY for that local
 * case: CI (or an explicit SHARED_PARITY_STRICT) must fail instead, because a
 * skipped parity proof is not proof.
 */
const parityStrict =
  Boolean((process.env.SHARED_PARITY_STRICT ?? "").trim()) ||
  process.env.CI === "true" ||
  process.env.GITHUB_ACTIONS === "true";

function registerParityTests() {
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
  const toPaise = (rupees) => Math.round(Number(rupees) * 100);
  /** The one EXCLUSIVE-GST rule both engines must implement, in paise. */
  const addedGst = (amount, rate) => round2(Math.round(toPaise(amount) * rate) / 100);
  /** Client and server must both build the grand total this way. */
  const exclusiveGrandTotal = (netFood, packagingFee, deliveryFee, rate) =>
    (toPaise(netFood) +
      toPaise(addedGst(netFood, rate)) +
      toPaise(packagingFee) +
      toPaise(addedGst(packagingFee, rate)) +
      toPaise(deliveryFee)) / 100;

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

  test("shared constants document the EXCLUSIVE model, not the old inclusive one", () => {
    // The comment block is part of the contract: a stale "GST-inclusive" rule
    // here is how the three copies drifted apart before.
    assert.doesNotMatch(sharedConstants, /Menu prices are GST-INCLUSIVE/i);
    assert.doesNotMatch(sharedConstants, /GST share of an inclusive amount/i);
    assert.match(sharedConstants, /PRE-GST|GST-EXCLUSIVE/i);
  });

  test("both engines ADD GST per component in paise (never extract it inclusively)", () => {
    // Customer: the `addedGst()` helper rounds once per component, in paise.
    assert.match(customer, /export function addedGst\(amount: number, rate: number = GST_RATE\): number/);
    assert.match(customer, /return Math\.round\(toPaise\(value\) \* gstRate\) \/ 100;/);
    assert.match(customer, /const foodGst = addedGst\(taxableAmount, gstRate\);/);
    assert.match(customer, /const packagingGst = addedGst\(packagingFee, gstRate\);/);
    assert.match(customer, /const taxes = round2\(foodGst \+ packagingGst\);/);
    // Functions: 5% on the pre-GST net food and 5% on the packaging fee, each
    // leg rounded once in integer paise, then summed.
    assert.match(functionsEngine, /const foodGstPaise = Math\.round\(netFoodPaise \* GST_RATE\);/);
    assert.match(functionsEngine, /const packagingGstPaise = Math\.round\(packagingFeePaise \* GST_RATE\);/);
    assert.match(functionsEngine, /const gstPaise = foodGstPaise \+ packagingGstPaise;/);
    // The old inclusive extraction must NOT be on either live pricing path.
    assert.doesNotMatch(customer, /return round2\(\(taxableAmount \* gstRate\) \/ \(1 \+ gstRate\)\);/);
    assert.doesNotMatch(functionsEngine, /\(netFood \* GST_RATE\) \/ \(1 \+ GST_RATE\)/);

    // Numeric vectors: GST on a PRE-GST amount is rate * paise, i.e. 5.25 on
    // 105 (the inclusive model reported 5.00 on the same price).
    const rate = constantValue(sharedConstants, "GST_RATE");
    for (const [amount, gst] of [
      [100, 5],
      [105, 5.25],
      [333, 16.65],
      [1109, 55.45],
      [4.5, 0.23],
      [0.55, 0.03],
    ]) {
      assert.equal(addedGst(amount, rate), gst, `GST added on ${amount}`);
    }
  });

  test("delivery is untaxed while packaging is taxed on both sides", () => {
    // Packaging GST exists on both engines...
    assert.match(customer, /const packagingGst = addedGst\(packagingFee, gstRate\);/);
    assert.match(functionsEngine, /const packagingGstPaise = Math\.round\(packagingFeePaise \* GST_RATE\);/);
    // ...and neither engine taxes the delivery fee.
    assert.doesNotMatch(customer, /addedGst\(deliveryFee/);
    assert.doesNotMatch(functionsEngine, /deliveryFeePaise \* GST_RATE/);
  });

  test("grand total is the paise sum netFood + foodGst + packaging + packagingGst + delivery", () => {
    assert.match(
      squash(customer),
      /const grandTotalPaise = toPaise\(taxableAmount\) \+ toPaise\(foodGst\) \+ toPaise\(packagingFee\) \+ toPaise\(packagingGst\) \+ toPaise\(deliveryFee\);/,
    );
    assert.match(
      squash(customer),
      /const grandTotal = Math\.max\(0, grandTotalPaise\) \/ 100;/,
    );
    assert.match(
      squash(functionsEngine),
      /const grandPaise = netFoodPaise \+ foodGstPaise \+ packagingFeePaise \+ packagingGstPaise \+ deliveryFeePaise;/,
    );
    assert.match(functionsEngine, /const grandTotal = grandPaise \/ 100;/);

    // Same vectors the engines must reproduce. Each leg is added, never
    // embedded: 105 food alone is 105 + 5.25 GST = 110.25.
    const rate = constantValue(sharedConstants, "GST_RATE");
    for (const [netFood, packagingFee, deliveryFee, total] of [
      [105, 0, 0, 110.25],
      [100, 4.5, 15, 124.73],
      [333.33, 35, 0, 386.75],
    ]) {
      assert.equal(
        exclusiveGrandTotal(netFood, packagingFee, deliveryFee, rate),
        total,
        `exclusive grand total for ${netFood} + ${packagingFee} + ${deliveryFee}`,
      );
    }
  });

  test("free delivery is measured on the GROSS (pre-discount, pre-GST) subtotal in both engines", () => {
    // Customer compares the pre-discount subtotal in paise against the
    // server-resolved outlet threshold carried in the pricing config (the
    // Rs.300 constant remains only as the legacy fallback).
    assert.match(customer, /toPaise\(subtotal\) >= freeDeliveryThresholdPaise/);
    assert.match(customer, /FREE_DELIVERY_THRESHOLD_PAISE/);
    // Functions compares foodSubtotalPaise (before discount/loyalty) likewise.
    assert.match(functionsEngine, /foodSubtotalPaise >= freeDeliveryThresholdPaise/);
  });

  test("CGST/SGST split the TOTAL tax in paise so they sum back exactly", () => {
    // Customer: one rounded half plus the remainder, both expressed in rupees.
    assert.match(
      squash(customer),
      /const taxesPaise = toPaise\(taxes\); const cgstPaise = Math\.round\(taxesPaise \/ 2\); const cgst = cgstPaise \/ 100; const sgst = \(taxesPaise - cgstPaise\) \/ 100;/,
    );
    // Functions: same split, on the added-GST paise total.
    assert.match(
      squash(functionsEngine),
      /const cgstPaise = Math\.round\(gstPaise \/ 2\); const sgstPaise = gstPaise - cgstPaise;/,
    );
    assert.match(
      squash(functionsEngine),
      /cgst: cgstPaise \/ 100, sgst: sgstPaise \/ 100,/,
    );

    // Odd paise must not lose or invent a paise (5.25 tax -> 2.63 + 2.62).
    for (const gstPaise of [525, 1667, 1, 99]) {
      const cgstPaise = Math.round(gstPaise / 2);
      const sgstPaise = gstPaise - cgstPaise;
      assert.equal(cgstPaise + sgstPaise, gstPaise, `CGST+SGST on ${gstPaise} paise`);
    }
  });

  test("both engines stamp computed totals `taxModel: \"exclusive\"` (absence means legacy)", () => {
    // Interfaces/totals declare the stamp...
    assert.match(customer, /taxModel: "exclusive";/);
    assert.match(functionsEngine, /taxModel: "exclusive";/);
    // ...and every computed result carries it, so order docs inherit the stamp.
    assert.match(customer, /taxModel: "exclusive",/);
    assert.match(functionsEngine, /taxModel: "exclusive",/);
    assert.match(functionsEngine, /taxInclusive: false,/);
    assert.doesNotMatch(customer, /taxInclusive: true/);
    assert.doesNotMatch(functionsEngine, /taxInclusive: true/);
  });

  /* ------------------------------------------------------------------ *
   * Documented legitimate divergences — asserted so they stay explicit.
   * ------------------------------------------------------------------ */

  test("DIVERGENCE (legitimate): legacy GST-inclusive orders are handled only at the seams", () => {
    // Customer keeps the inclusive extraction for pre-change receipt fallbacks
    // (`includedGst`); it is not reachable from `calculateOrderTotals`.
    assert.match(customer, /return round2\(\(amount \* gstRate\) \/ \(1 \+ gstRate\)\);/);
    // Functions never re-derives an inclusive bill: it subtracts the two GST
    // legs the exclusive engine added when verifying a pre-stamp order total.
    assert.match(
      squash(functionsEngine),
      /expectedPaise = Math\.max\(0, expectedPaise - addedGstPaise\);/,
    );
    assert.doesNotMatch(functionsEngine, /\/ \(1 \+ GST_RATE\)/);
  });

  test("DIVERGENCE (legitimate): loyalty redemption exists only server-side", () => {
    // Functions: 1pt = Rs.1, capped at 20% of the food subtotal, in PAISE.
    // Pinned on comment-stripped code: the engine's comment still names the
    // pre-fix rupee expression, and prose must not satisfy the guard.
    const functionsCode = stripComments(functionsEngine);
    assert.match(functionsCode, /const capPaise = Math\.round\(foodSubtotalPaise \* 0\.2\);/);
    assert.doesNotMatch(functionsCode, /Math\.round\(foodSubtotal \* 0\.2\)/);
    // Negative control for the stripper itself: both comment forms really are
    // removed, so the assertion above cannot be kept alive by a comment.
    assert.equal(
      stripComments(
        "const keep = 1; // Math.round(foodSubtotal * 0.2)\n/* Math.round(foodSubtotal * 0.2) */"
      ),
      "const keep = 1; \n"
    );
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
}

if (missingSources.length > 0 && parityStrict) {
  test("pricing parity requires every source (strict mode)", () => {
    assert.fail(
      `Missing source(s): ${missingSources.join("; ")}. ` +
        "SHARED_PARITY_STRICT or CI is set, so a missing app checkout is a failure, not a skip.",
    );
  });
} else if (missingSources.length > 0) {
  test("pricing parity skipped: app checkouts absent", {
    skip: `Missing ${missingSources.join("; ")}. Clone both app repositories beside this one, or set SHARED_PARITY_STRICT=1 (CI does) to turn this into a failure.`,
  }, () => {});
} else {
  registerParityTests();
}
