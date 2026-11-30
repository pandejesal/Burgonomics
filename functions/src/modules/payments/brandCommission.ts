import {
  BRAND_COMMISSION_RATE,
  COMMISSION_GST_RATE,
  GST_RATE,
} from "./taxRates";

/**
 * The brand's cut on one order, in paise.
 *
 * `basePaise` is the pre-GST food value (`netFoodPaise / 1.05`), because menu
 * prices are GST-inclusive. `commissionPaise` is 5% of that base and `gstPaise`
 * is 18% GST on the commission. `totalPaise` is what the brand keeps; the branch
 * receives the rest after the courier fee.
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
 * Commission for a GST-inclusive net-food amount. Non-finite or non-positive
 * inputs produce a zero commission rather than a negative branch debit.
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
