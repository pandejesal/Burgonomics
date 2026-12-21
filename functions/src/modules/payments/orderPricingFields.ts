/**
 * Derived order-money fields.
 *
 * The online draft persists one priced bill in several shapes at once:
 * `pricing` and `totals` (the server breakdown plus the customer-app aliases),
 * the flat `subtotal`/`tax`/`deliveryFee`/`total` mirrors, and the draft
 * receipt's `amountPaise`/`totals`. `createPaymentOrder` RE-PRICES the order at
 * intent time, so writing only `pricing` left every other copy quoting the
 * draft-time bill: the gateway charged the new total while the KOT, dispatch
 * and settlement readers could still see the old one.
 *
 * These helpers derive every copy from ONE breakdown so a re-price can never
 * split the bill again. Field names and units match what createOnlineDraft /
 * createCashOrder persist: rupees for the document fields, integer paise for
 * the receipt amount.
 */
import { GST_RATE } from "./taxRates";
import type { PricingBreakdown } from "./pricing.engine";

/**
 * The customer-facing totals object the order creation paths persist as
 * `pricing`/`totals`: the server breakdown with the legacy customer-app
 * aliases (subtotal, promoDiscount, taxes, packingFee, ...) alongside it.
 */
export interface CustomerTotals extends PricingBreakdown {
  subtotal: number;
  itemDiscount: number;
  promoDiscount: number;
  taxes: number;
  gstRate: number;
  packingFee: number;
  currency: "INR";
}

/** Project a server breakdown onto the customer-facing totals shape. */
export function customerTotalsOf(pricing: PricingBreakdown): CustomerTotals {
  return {
    ...pricing,
    subtotal: pricing.foodSubtotal,
    itemDiscount: 0,
    promoDiscount: pricing.discount,
    taxes: pricing.gst,
    gstRate: GST_RATE,
    packingFee: pricing.packagingFee,
    currency: "INR",
  };
}

/** Every order-document money field that must move together on a re-price. */
export interface OrderPricingFields {
  /**
   * The SAME customer-facing totals shape the draft persists as `pricing` —
   * never the bare breakdown. The intent stamp MERGES into the draft's map, so
   * a partial shape would leave the draft-time aliases (subtotal, taxes,
   * promoDiscount, packingFee, ...) untouched and quoting the old bill.
   */
  pricing: CustomerTotals;
  totals: CustomerTotals;
  subtotal: number;
  tax: number;
  deliveryFee: number;
  total: number;
}

/** Derive the flat mirrors and totals from the authoritative breakdown. */
export function orderPricingFieldsOf(pricing: PricingBreakdown): OrderPricingFields {
  const totals = customerTotalsOf(pricing);
  return {
    // `pricing` and `totals` are the same full shape the draft wrote, so the
    // merged write overwrites every alias with the re-priced values.
    pricing: totals,
    totals,
    subtotal: pricing.foodSubtotal,
    tax: pricing.gst,
    deliveryFee: pricing.deliveryFee,
    total: pricing.grandTotal,
  };
}

/** Exact gateway amount in paise (the same rounding as the payable gate). */
export function amountPaiseOf(pricing: Pick<PricingBreakdown, "grandTotal">): number {
  return Math.round(Number(pricing.grandTotal) * 100);
}

/**
 * Refresh the customer-facing draft receipt after a re-price. Unrelated receipt
 * fields (order/attempt identity, estimated time, status, replay flag) are
 * preserved; only the money claims are replaced.
 */
export function refreshedOnlineDraftReceipt<T extends object>(
  receipt: T,
  pricing: PricingBreakdown
): T & { amountPaise: number; totals: CustomerTotals } {
  return {
    ...receipt,
    amountPaise: amountPaiseOf(pricing),
    totals: customerTotalsOf(pricing),
  };
}
