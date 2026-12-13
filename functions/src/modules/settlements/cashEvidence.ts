/**
 * counter-cash-c9: one authoritative way to read the cash an order owes/held.
 *
 * A completed cash order's `cashCollectedPaise` is the server stamp written at
 * handover; older rows have only the server-priced bill. Statements must count
 * exactly one of them, never both.
 *
 * UNIT SAFETY (review 5, finding 4): the explicit server fields are paise
 * (`cashCollectedPaise`, `pricing.split.totalAmountPaise`). `pricing.grandTotal`
 * is rupees in every writer (`createCashOrder`, `createWalkIn`,
 * `createOnlineDraft`, `pricing.engine`). A legacy `order.total` has no schema
 * guarantee, so an integer `25900` could be ₹25,900 or ₹259. Multiplying it by
 * 100 blindly once overstated a statement by 100x.
 *
 *  - `pricing.grandTotal` stays rupee-denominated (the only convention any
 *    writer produces) unless the row's OWN line/pricing evidence contradicts it
 *    by the 100x scale — then it is read as paise.
 *  - A bare `order.total` is resolved only against that same evidence. With no
 *    evidence it is AMBIGUOUS: callers must exclude and flag the row instead of
 *    guessing a unit.
 *
 * `null` means UNREADABLE/AMBIGUOUS (no defensible server-priced amount), which
 * is a different answer from `0` (a real, readable zero-due bill — a
 * coupon-covered counter sale). Callers that decide "paid or not" must not
 * conflate them.
 */
export type CashAmountSource =
  | "collected_stamp"
  | "split_paise"
  | "pricing_rupees"
  | "pricing_paise"
  | "legacy_total_rupees"
  | "legacy_total_paise"
  | "zero"
  | "ambiguous"
  | "unreadable";

export interface CashAmountResolution {
  /** Whole paise, or null when unreadable/ambiguous. */
  paise: number | null;
  /** True when the row has an amount but its unit cannot be proven. */
  ambiguous: boolean;
  source: CashAmountSource;
}

/**
 * A real, non-negative amount: a genuine number, or a non-blank numeric
 * string (the same stamp convention `settlementMath` uses). Everything else
 * is unreadable — never coerced. `Number(true) === 1` and `Number([]) === 0`
 * would otherwise invent a ₹1 sale or a fake zero-due bill out of corrupt
 * fields, and `Number(" ") === 0` would read blank as a legitimate zero.
 */
function finiteNonNegative(raw: unknown): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

/**
 * The bill's own RUPEES total, from its item lines or its pricing siblings.
 * Used only to detect a 100x unit mismatch, never as the charged amount.
 */
function rupeeEvidenceOf(order: any): number | null {
  const pricing =
    order?.pricing && typeof order.pricing === "object" ? order.pricing : null;
  const food = finiteNonNegative(pricing?.foodSubtotal ?? order?.subtotal);
  if (food !== null && food > 0) {
    const discount = finiteNonNegative(pricing?.discount) ?? 0;
    const loyalty = finiteNonNegative(pricing?.loyaltyDiscount) ?? 0;
    const packaging = finiteNonNegative(pricing?.packagingFee) ?? 0;
    const delivery = finiteNonNegative(pricing?.deliveryFee) ?? 0;
    const total = food - discount - loyalty + packaging + delivery;
    if (total > 0) return total;
  }

  if (Array.isArray(order?.items)) {
    let sum = 0;
    let seen = false;
    for (const item of order.items) {
      const unit = finiteNonNegative(item?.unitPrice ?? item?.price);
      const quantity = finiteNonNegative(item?.quantity);
      if (unit === null || quantity === null || quantity <= 0) continue;
      sum += unit * quantity;
      seen = true;
    }
    if (seen && sum > 0) return sum;
  }
  return null;
}

/**
 * Decide paise vs rupees for a candidate using the bill's rupee evidence.
 * `strict` candidates (a bare legacy `total`) are ambiguous without evidence;
 * `pricing.grandTotal` keeps its documented rupee convention in that case.
 */
function scaleCandidate(
  raw: number,
  evidenceRupees: number | null,
  strict: boolean,
  pricingSource: boolean
): CashAmountResolution {
  // A fractional amount cannot be paise (paise are integers), so it is rupees.
  if (!Number.isInteger(raw)) {
    return {
      paise: Math.round(raw * 100),
      ambiguous: false,
      source: pricingSource ? "pricing_rupees" : "legacy_total_rupees",
    };
  }

  if (evidenceRupees !== null && evidenceRupees > 0) {
    const ratio = raw / evidenceRupees;
    // 100x (with slack for packaging/discount drift) proves the value is paise.
    if (ratio >= 50 && ratio <= 200) {
      return {
        paise: Math.round(raw),
        ambiguous: false,
        source: pricingSource ? "pricing_paise" : "legacy_total_paise",
      };
    }
    // The canonical pricing field stays rupees for any other ratio (a heavy
    // coupon can legitimately put it well below the food subtotal). Only a bare
    // legacy total needs the evidence to prove rupees rather than paise.
    if (!strict || (ratio >= 0.5 && ratio <= 2)) {
      return {
        paise: Math.round(raw * 100),
        ambiguous: false,
        source: pricingSource ? "pricing_rupees" : "legacy_total_rupees",
      };
    }
    return { paise: null, ambiguous: true, source: "ambiguous" };
  }

  // No evidence: the canonical pricing field is rupees by writer convention;
  // a bare legacy total cannot be proven either way.
  if (!strict) {
    return { paise: Math.round(raw * 100), ambiguous: false, source: "pricing_rupees" };
  }
  return { paise: null, ambiguous: true, source: "ambiguous" };
}

export function resolveCashAmount(order: any): CashAmountResolution {
  const collected = finiteNonNegative(order?.cashCollectedPaise);
  if (collected !== null && collected > 0) {
    return { paise: Math.round(collected), ambiguous: false, source: "collected_stamp" };
  }

  const splitPaise = finiteNonNegative(order?.pricing?.split?.totalAmountPaise);
  if (splitPaise !== null && splitPaise > 0) {
    return { paise: Math.round(splitPaise), ambiguous: false, source: "split_paise" };
  }

  const evidenceRupees = rupeeEvidenceOf(order);

  const pricingGrand = finiteNonNegative(order?.pricing?.grandTotal);
  if (pricingGrand === 0) {
    // An explicit zero grandTotal is a real zero-due bill (a coupon-covered
    // counter sale), never "unknown". It must win over a legacy `total` that
    // still carries the pre-discount amount: falling through would charge the
    // branch for money nobody paid.
    return { paise: 0, ambiguous: false, source: "zero" };
  }
  if (pricingGrand !== null && pricingGrand > 0) {
    return scaleCandidate(pricingGrand, evidenceRupees, false, true);
  }

  const legacyTotal = finiteNonNegative(order?.total);
  if (legacyTotal !== null && legacyTotal > 0) {
    return scaleCandidate(legacyTotal, evidenceRupees, true, false);
  }

  // A recorded zero is a real, readable zero-due bill (never "unknown").
  if (collected === 0 || splitPaise === 0 || legacyTotal === 0) {
    return { paise: 0, ambiguous: false, source: "zero" };
  }
  // No defensible amount at all. This is NOT a zero-due bill: mark it ambiguous
  // so settlement callers exclude + flag the row (cashAmountAmbiguousOrders,
  // statement incomplete) instead of booking 0 and staying payable.
  return { paise: null, ambiguous: true, source: "unreadable" };
}

export function cashDuePaiseOrNull(order: any): number | null {
  const resolved = resolveCashAmount(order);
  return resolved.ambiguous ? null : resolved.paise;
}

export function cashDuePaiseOf(order: any): number {
  const due = cashDuePaiseOrNull(order);
  return due !== null && due > 0 ? due : 0;
}

const CASH_HANDOVER_CODES = new Set(["picked_up", "completed", "delivered"]);
function statusCodeOf(order: any): string {
  return String(order?.status?.code ?? order?.status ?? "").toLowerCase();
}
export function isCashHandover(order: any): boolean {
  return CASH_HANDOVER_CODES.has(statusCodeOf(order));
}

/**
 * Total cash actually held across the given (already filtered) cash orders.
 * Unreadable/ambiguous rows contribute no paise (never a guessed 0-booking
 * presented as settled) and are counted in `cashAmountAmbiguousOrders` so the
 * caller can mark the statement incomplete.
 */
export function statementCashFromOrders(orders: any[]): {
  cashCollectedPaise: number;
  cashOrders: number;
  cashAmountAmbiguousOrders: number;
} {
  let cashCollectedPaise = 0;
  let cashOrders = 0;
  let cashAmountAmbiguousOrders = 0;
  for (const order of orders) {
    if (!order || !isCashHandover(order)) continue;
    const resolved = resolveCashAmount(order);
    cashOrders += 1;
    if (resolved.ambiguous || resolved.paise === null) {
      cashAmountAmbiguousOrders += 1;
      continue;
    }
    cashCollectedPaise += resolved.paise;
  }
  return { cashCollectedPaise, cashOrders, cashAmountAmbiguousOrders };
}
