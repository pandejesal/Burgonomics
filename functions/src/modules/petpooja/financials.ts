/**
 * Petpooja financial primitives.
 *
 * SUPERSEDED RULE — Petpooja's binding 2 November 2026 ruling (vendor review of
 * our sandbox orders) replaces the internal 2026-10-31 "restaurant due"
 * decision for `total`:
 *   "If these orders have delivery_charges then they should be included in the
 *    total. Also if there is any GST in delivery charges then they should also
 *    be added in the total_tax key and the total key as well. Same goes with
 *    packing charge and its GST."
 *   "in a COD order this [collect_cash] key must match total."
 *
 * So `total` is the amount the CUSTOMER pays for this order at the outlet:
 * items + their GST (only when the menu prices are ex-GST) + packing +
 * delivery + any GST charged on packing/delivery. `enable_delivery` still
 * distinguishes who delivers (0 = third-party courier, 1 = our own rider).
 *
 * Tax shape follows the same ruling: a GST-INCLUSIVE line (legacy orders
 * without `pricing.taxModel`) carries NO item_tax at all (the key is omitted),
 * and the bottom Tax block only ever describes FOOD GST that was actually
 * added — i.e. the lines of a non-inclusive menu. New orders carry
 * `pricing.taxModel === "exclusive"` (owner decision 2026-12-16): menu prices
 * are EX-GST, every line declares `tax_inclusive: false` with its food-GST
 * `item_tax` rows, and the bottom Tax block is those rows' exact sum.
 * `tax_total` is that food GST plus `chargeTax` — now the 5% GST charged on the
 * packaging fee (`pricing.packagingGst`); delivery stays untaxed. `total`
 * always reconciles to the customer's `pricing.grandTotal`
 * (food - discounts + food GST + packaging + packaging GST + delivery).
 *
 * The food GST may only be split across the captured outlet rows that COMPOSE
 * its rate: `resolveFoodGstTaxRows` is the ONE subset search both the KOT
 * builder and the sandbox relay use, so a mixed-rate catalogue (CGST 2.5 +
 * SGST 2.5 + an 18% packing row) still sends a 5% food split — never an even
 * spread across unrelated rates.
 *
 * The vendor's written liability instruction controls: all GST is
 * restaurant-liable. Captured gst_type is metadata, not wire authority.
 *
 * All arithmetic is integer paise; every output is a 2dp string, the vendor's
 * shape for money.
 *
 * Every refusal here is a typed `BlockedConfigurationError`: these checks run
 * pre-POST, so orderPush parks them `blocked_configuration` with the retry
 * budget untouched instead of burning automatic retries on data no retry can
 * fix (see blockedConfiguration.ts).
 */

import { BlockedConfigurationError } from "./blockedConfiguration";
import { GST_RATE } from "../payments/taxRates";
import { taxAmountToPaise } from "./taxAmounts";

export { BlockedConfigurationError };

export type PetpoojaGstLiability = "vendor" | "restaurant";

/**
 * The FOOD GST rate the exclusive model adds at checkout, in percentage points
 * (5). Single source of truth: `GST_RATE` in `payments/taxRates.ts`, so the KOT
 * tax-row selection below can never drift from the rate the customer was
 * actually charged.
 */
export const PETPOOJA_FOOD_GST_RATE_PCT = Math.round(GST_RATE * 100);

/**
 * Percentage-point tolerance for "these captured rows compose this rate".
 * Outlet catalogues publish 2.5 + 2.5 (CGST/SGST) or a single 5 row, and a rate
 * derived from rounded rupee amounts can land a hundredth off; 0.05pp accepts
 * both without ever admitting an unrelated 12/18% row.
 */
const FOOD_GST_RATE_TOLERANCE_PCT = 0.05 + 1e-9;

/** One captured Petpooja tax row (an outlet's `petpoojaTaxes[]` entry). */
export interface PetpoojaTaxCatalogueRow {
  id: string;
  name: string;
  /** The vendor's percentage, as a NUMBER ("2.5" -> 2.5). */
  rate: number;
}

/**
 * Which captured outlet tax rows compose a target GST rate (food GST).
 *
 * The ONE shared subset search — used by the sandbox runner (`testRunner.ts`)
 * and by the production KOT builder (`orderPush.ts`) so the outlet catalogue is
 * read the same way in both. Petpooja needs `item_tax[]` ids that exist on the
 * outlet, and the bottom `Tax.details` must sum to the `item_tax` rows: an
 * outlet that captures CGST 2.5 + SGST 2.5 + a packing/service row at 18% must
 * send only the 2.5 + 2.5 pair for a 5% food line, never an even split across
 * all three (that asserts 6% of rate against a 5% amount).
 *
 * The search is exhaustive and mathematical (catalogues are tiny): every
 * non-empty subset is scored, the FEWEST rows that land within tolerance win
 * (so a single 5% row beats a 2.5 + 2.5 pair when the outlet publishes both),
 * then the closest sum, then catalogue order. `gap` carries an operator-facing
 * reason when no representable subset exists; callers decide whether that is a
 * structural block (both current callers block).
 */
export function resolveFoodGstTaxRows(
  catalogue: unknown,
  targetRatePct: number
): { rows: PetpoojaTaxCatalogueRow[]; gap: string | null } {
  if (!Number.isFinite(targetRatePct) || targetRatePct <= 0) {
    return {
      rows: [],
      gap: `food GST rate ${String(targetRatePct)}% is not a usable target — refusing to guess tax rows`,
    };
  }
  const valid = (Array.isArray(catalogue) ? catalogue : []).filter(
    (row: any) =>
      row &&
      typeof row === "object" &&
      String(row.id ?? "").trim() !== "" &&
      Number.isFinite(Number(row.rate)) &&
      Number(row.rate) > 0
  );
  if (valid.length === 0) {
    return {
      rows: [],
      gap:
        "no captured Petpooja tax catalogue for this branch (menu push pending/invalid) — re-run the branch's menu sync",
    };
  }
  const rows: PetpoojaTaxCatalogueRow[] = valid.map((row: any) => ({
    id: String(row.id).trim(),
    name: String(row.name ?? ""),
    rate: Number(row.rate),
  }));
  let best: { rows: PetpoojaTaxCatalogueRow[]; deviation: number } | null = null;
  // Exhaustive over every non-empty subset. Bounded to the 12 LOWEST-rate rows
  // so a pathological catalogue can never spin: real outlet catalogues are a
  // handful of rows (2.5 + 2.5 + a packing row), and the rows this search must
  // exclude are the HIGH ones, so the cap never hides a usable food row.
  const searchRows =
    rows.length > 12
      ? rows.slice().sort((a, b) => a.rate - b.rate).slice(0, 12)
      : rows;
  const subsetCount = 2 ** searchRows.length;
  for (let mask = 1; mask < subsetCount; mask++) {
    const subset = searchRows.filter(
      (_, index) => Math.floor(mask / 2 ** index) % 2 === 1
    );
    const deviation = Math.abs(
      subset.reduce((sum, row) => sum + row.rate, 0) - targetRatePct
    );
    if (deviation > FOOD_GST_RATE_TOLERANCE_PCT) continue;
    if (
      !best ||
      subset.length < best.rows.length ||
      (subset.length === best.rows.length && deviation < best.deviation)
    ) {
      best = { rows: subset, deviation };
    }
  }
  if (best) return { rows: best.rows, gap: null };
  return {
    rows: [],
    gap: `captured tax catalogue ${rows
      .map((row) => `${row.id}@${row.rate}%`)
      .join(", ")} cannot represent the ${targetRatePct}% GST — vendor decision needed`,
  };
}

/**
 * Weights for splitting ONE line's food GST across the selected rows: the
 * captured rate itself, so a 2.5/2.5 pair splits 50/50 and a single 5 row takes
 * everything. A missing/zero rate would make the split impossible, so it
 * degrades to 1 (equal) instead of a blocked allocation.
 */
export function foodGstRowWeights(rows: PetpoojaTaxCatalogueRow[]): number[] {
  return rows.map((row) => (Number.isFinite(row.rate) && row.rate > 0 ? row.rate : 1));
}

/** Written vendor instruction overrides the menu's services/goods inference. */
export function petpoojaGstLiability(_gstType: unknown): PetpoojaGstLiability {
  return "restaurant";
}

function paise(value: number | string, field: string): number {
  if (value === "" || typeof value === "boolean" || value == null) {
    throw new BlockedConfigurationError(`BLOCKED_CONFIGURATION: invalid ${field}`);
  }
  if (typeof value !== "number" && typeof value !== "string") {
    throw new BlockedConfigurationError(`BLOCKED_CONFIGURATION: invalid ${field}`);
  }
  try {
    return taxAmountToPaise(value);
  } catch {
    throw new BlockedConfigurationError(`BLOCKED_CONFIGURATION: invalid ${field}`);
  }
}

export interface FinancialItem {
  final_price: string;
  quantity: string;
  /** Absent means restaurant-liable (our menu, R4); unknown values block. */
  gst_liability?: PetpoojaGstLiability;
  /**
   * Omitted entirely for GST-inclusive lines (vendor ruling 2026-11-02: "item_tax
   * should not be calculated and avoided" for those items).
   */
  item_tax?: Array<{ id: string; amount: string }>;
}

/** The restaurant-liable share of one tax row, in rupees (vendor shape). */
export function restaurantLiableItemTax(items: FinancialItem[], taxId: string): number {
  return items.reduce((sum, item) => sum +
    (item.item_tax || []).reduce((tax, row) => tax + (row.id === taxId ? paise(row.amount, "item tax") : 0), 0), 0) / 100;
}

export interface PetpoojaFinancialInput {
  items: FinancialItem[];
  discount: number;
  packagingFee: number;
  deliveryFee: number;
  customerTotal: number;
  isDelivery: boolean;
  /** True only when the restaurant delivers it itself (in-house rider). */
  restaurantDelivery: boolean;
  paymentType: string;
  /** True when `final_price` already contains GST (our menu prices do). */
  taxIncluded: boolean;
  /**
   * GST charged on the delivery + packing charges, in rupees. Owner decision
   * 2026-12-16: 5% GST is charged on the packaging fee (`pricing.packagingGst`);
   * delivery stays untaxed (0). The value is threaded as one number so the
   * vendor rule ("add charge GST to total_tax and total") stays expressible and
   * total, tax_total and the detail rows can never drift apart.
   */
  chargeTax?: number;
}

export interface PetpoojaFinancials {
  /** Amount collected for this order, including delivery + packing (+ their GST). */
  total: string;
  /** FOOD GST actually added (exclusive menus only) plus packaging/charge GST. */
  taxTotal: string;
  enable_delivery: number;
  collect_cash: string;
  /**
   * The ONE order discount that was subtracted from the item subtotal to reach
   * `total` — coupon + coin (loyalty) combined, as a 2dp string.
   *
   * It is returned from here — rather than re-read by the payload builder — so
   * `discount_total` on the wire can never drift from the discount that drives
   * `total`/`collect_cash`. They were previously two independent reads, and a
   * coin-discounted order reported a smaller POS discount than the total it
   * collected (audit A5 finding 2).
   */
  discountTotal: string;
}

/**
 * POS financials per Petpooja's binding 2 November 2026 ruling.
 *
 * `total` = item final amounts - order discount
 *         + item GST (ONLY when the menu prices are ex-GST)
 *         + packing + delivery + charge GST (packaging GST).
 * COD collects exactly `total`; prepaid online collects nothing at the counter.
 * `enable_delivery` is 1 only when the restaurant's own rider delivers.
 */
export function petpoojaFinancials(input: PetpoojaFinancialInput): PetpoojaFinancials {
  let itemNet = 0;
  let itemTax = 0;
  for (const item of input.items) {
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new BlockedConfigurationError("BLOCKED_CONFIGURATION: invalid item quantity");
    }
    if (
      item.gst_liability !== undefined &&
      item.gst_liability !== "vendor" &&
      item.gst_liability !== "restaurant"
    ) {
      throw new BlockedConfigurationError("BLOCKED_CONFIGURATION: unknown item GST liability");
    }
    itemNet += paise(item.final_price, "item final price") * quantity;
    // All tax belongs to the restaurant, including stale vendor-labelled input.
    itemTax += (item.item_tax || []).reduce(
      (sum, row) => sum + paise(row.amount, "item tax"), 0
    );
  }

  const discount = paise(input.discount, "order discount");
  if (discount > itemNet) {
    throw new BlockedConfigurationError("BLOCKED_CONFIGURATION: discount exceeds item total");
  }
  const packing = paise(input.packagingFee, "packing charge");
  const delivery = paise(input.deliveryFee, "delivery charge");
  const chargeTax = paise(input.chargeTax ?? 0, "charge tax");
  paise(input.customerTotal, "customer total");

  // An inclusive line already contains its GST, so only an exclusive menu adds
  // item tax on top. Charge GST (packaging GST today; delivery untaxed) is
  // always on top of the fee.
  const addedItemTax = input.taxIncluded ? 0 : itemTax;
  const total = itemNet - discount + addedItemTax + packing + delivery + chargeTax;
  const taxTotal = addedItemTax + chargeTax;

  if (!Number.isSafeInteger(total) || total < 0) {
    throw new BlockedConfigurationError("BLOCKED_CONFIGURATION: unsafe order total");
  }
  if (!Number.isSafeInteger(taxTotal) || taxTotal < 0) {
    throw new BlockedConfigurationError("BLOCKED_CONFIGURATION: unsafe tax total");
  }

  return {
    total: (total / 100).toFixed(2),
    taxTotal: (taxTotal / 100).toFixed(2),
    enable_delivery: input.isDelivery && input.restaurantDelivery ? 1 : 0,
    // Vendor ruling: on a COD order collect_cash MUST equal total exactly, in
    // the same 2dp string form. Prepaid (ONLINE) collects nothing at the door.
    collect_cash: ((input.paymentType === "COD" ? total : 0) / 100).toFixed(2),
    // The SAME paise figure `total` was computed from, so the POS ticket's
    // `discount_total` (coupon + coins) always explains the total it collects.
    discountTotal: (discount / 100).toFixed(2),
  };
}
