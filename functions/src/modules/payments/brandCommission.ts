import {
  BRAND_COMMISSION_RATE,
  COMMISSION_GST_RATE,
  GST_RATE,
} from "./taxRates";

/**
 * The brand's cut on one order, in paise.
 *
 * `basePaise` is the pre-GST food value. `commissionPaise` is 5% of that base
 * and `gstPaise` is 18% GST on the commission. `totalPaise` is what the brand
 * keeps; the branch receives the rest after the courier fee.
 */
export interface BrandCommission {
  basePaise: number;
  commissionPaise: number;
  gstPaise: number;
  totalPaise: number;
}

const ZERO: BrandCommission = Object.freeze({
  basePaise: 0,
  commissionPaise: 0,
  gstPaise: 0,
  totalPaise: 0,
});

/**
 * Commission for a pre-GST (exclusive-model) net-food amount — the current
 * model, where catalog prices exclude GST so `netFoodPaise` IS the commission
 * base. Same rounding as the legacy helper: base, commission and GST each
 * round to whole paise for a single receipt. Non-finite or non-positive
 * inputs produce a zero commission rather than a negative branch debit.
 */
export function brandCommissionForPreGstNetFood(
  preGstNetFoodPaise: number
): BrandCommission {
  const net = Number(preGstNetFoodPaise);
  if (!Number.isFinite(net) || net <= 0) return { ...ZERO };
  const basePaise = Math.round(net);
  const commissionPaise = Math.round(basePaise * BRAND_COMMISSION_RATE);
  const gstPaise = Math.round(commissionPaise * COMMISSION_GST_RATE);
  return {
    basePaise,
    commissionPaise,
    gstPaise,
    totalPaise: commissionPaise + gstPaise,
  };
}

/**
 * LEGACY (pre-2026-12-16): commission for a GST-INCLUSIVE net-food amount.
 * The pre-GST base is extracted as `netFoodPaise / (1 + GST_RATE)` because old
 * menu prices included GST. Kept for backward compatibility and legacy-order
 * tests; new pricing uses `brandCommissionForPreGstNetFood`, and settlements
 * extract the legacy base only for orders without `pricing.taxModel`.
 */
export function brandCommissionForNetFood(netFoodPaise: number): BrandCommission {
  const net = Number(netFoodPaise);
  if (!Number.isFinite(net) || net <= 0) return { ...ZERO };
  const basePaise = Math.round(net / (1 + GST_RATE));
  const commissionPaise = Math.round(basePaise * BRAND_COMMISSION_RATE);
  const gstPaise = Math.round(commissionPaise * COMMISSION_GST_RATE);
  return {
    basePaise,
    commissionPaise,
    gstPaise,
    totalPaise: commissionPaise + gstPaise,
  };
}

/**
 * Commission on an EXACTLY SUMMED pre-GST base, for a month statement.
 *
 * The per-order helpers above round three times (base, commission, GST)
 * because a single receipt needs integers at each step. A statement must not
 * add up per-order rounded shares: sum-of-rounded drifts from round-of-sum as
 * the order count grows. The caller therefore accumulates each order's exact
 * pre-GST base (the net food paise itself under the exclusive model, or
 * `netFoodPaise / (1 + GST_RATE)` for legacy inclusive orders, refund ratio
 * applied unrounded) and rounds exactly ONCE here, at the statement total.
 *
 * `exactBasePaise` is the pre-GST base, not the GST-inclusive net food.
 */
export function brandCommissionForTotalNetFood(exactBasePaise: number): BrandCommission {
  const base = Number(exactBasePaise);
  if (!Number.isFinite(base) || base <= 0) return { ...ZERO };
  const commissionPaise = Math.round(base * BRAND_COMMISSION_RATE);
  const gstPaise = Math.round(commissionPaise * COMMISSION_GST_RATE);
  return {
    basePaise: Math.round(base),
    commissionPaise,
    gstPaise,
    totalPaise: commissionPaise + gstPaise,
  };
}
