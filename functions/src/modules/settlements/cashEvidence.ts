/**
 * counter-cash-c9: one authoritative way to read the cash an order owes/held.
 *
 * A completed cash order's `cashCollectedPaise` is the server stamp written at
 * handover; older rows have only the server-priced bill. Statements must count
 * exactly one of them, never both.
 *
 * `null` means UNREADABLE (no server-priced amount on the doc at all), which is
 * a different answer from `0` (a real, readable zero-due bill — a coupon-covered
 * counter sale). Callers that decide "paid or not" must not conflate them.
 */
export function cashDuePaiseOrNull(order: any): number | null {
  const collected = Number(order?.cashCollectedPaise);
  if (Number.isFinite(collected) && collected > 0) return Math.round(collected);

  const paise = (raw: unknown, scale: number): number | null => {
    // `null`/`""` must not read as a legitimate zero: only a real number counts.
    if (raw === null || raw === undefined || raw === "") return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.round(value * scale);
  };

  const candidates = [
    paise(order?.pricing?.split?.totalAmountPaise, 1),
    paise(order?.pricing?.grandTotal, 100),
    paise(order?.total, 100),
  ];
  // A recorded amount always wins over a sibling zero, so a bill that carries
  // both `pricing.grandTotal: 0` and a legacy `total` still reads its total.
  const positive = candidates.find((value) => value !== null && value > 0);
  if (positive != null) return positive;
  return candidates.some((value) => value === 0) ? 0 : null;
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

/** Total cash actually held across the given (already filtered) cash orders. */
export function statementCashFromOrders(orders: any[]): { cashCollectedPaise: number; cashOrders: number } {
  let cashCollectedPaise = 0;
  let cashOrders = 0;
  for (const order of orders) {
    if (!order || !isCashHandover(order)) continue;
    cashCollectedPaise += cashDuePaiseOf(order);
    cashOrders += 1;
  }
  return { cashCollectedPaise, cashOrders };
}
