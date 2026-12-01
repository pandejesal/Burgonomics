/**
 * Retained pure helpers from the retired per-order Razorpay Route rail.
 *
 * The per-order transfer path (`attemptRouteTransfer` and its retry worker) is
 * gone: franchise earnings settle through the month-end statement instead.
 * What remains is the split arithmetic, the linked-account payload shape, and
 * the terminal-order predicate the live payment lanes still read.
 */

export interface RoutePricingSplit {
  branchTransferPaise: number;
  /** The courier fee the brand keeps (D6), never transferred. */
  courierFeePaise?: number;
  /** The part of this order's earnings held against the fixed monthly fee. */
  monthlyFeeHoldPaise?: number;
  totalAmountPaise?: number;
}

/**
 * Pure split arithmetic retained for callers/tests that only have a total and
 * a courier fee. The live money split is `pricing.engine.ts`
 * (`brandCommissionPaise` / `brandCommissionGstPaise`), not this helper.
 */
export function calculateRouteSplit(
  totalAmountPaise: number,
  courierFeePaise = 0
): RoutePricingSplit {
  const total = Number(totalAmountPaise);
  const courier = Number(courierFeePaise);
  if (!Number.isInteger(total) || total <= 0) {
    throw new Error(
      `calculateRouteSplit: totalAmountPaise must be a positive integer of whole paise (got ${String(totalAmountPaise)})`
    );
  }
  if (!Number.isInteger(courier) || courier < 0 || courier > total) {
    throw new Error(
      `calculateRouteSplit: courierFeePaise must be a whole, non-negative paise amount not above the total (got ${String(courierFeePaise)})`
    );
  }
  return {
    branchTransferPaise: total - courier,
    totalAmountPaise: total,
  };
}

/**
 * Legacy account-payload shape, retained for fixtures and payload-shape tests.
 * Nothing posts it: the per-order transfer rail is retired.
 */
export function buildRouteTransferPayload(
  accountId: string,
  amountPaise: number,
  orderId: string,
  branchId: string,
  monthlyFeeHoldPaise?: number
) {
  return [
    {
      account: accountId,
      amount: amountPaise,
      currency: "INR",
      notes: {
        orderId,
        branchId,
        // F6: the amount of THIS order's earnings held against the monthly fee.
        monthlyFeeHoldPaise: monthlyFeeHoldPaise ?? 0,
      },
      linked_account_notes: ["orderId"],
      on_hold: false,
    },
  ];
}

export interface OrderTerminalCheckResult {
  isTerminal: boolean;
  reason?: "capture_on_cancelled_order" | "capture_on_refunded_order";
  orderStatus?: string;
}

/**
 * Checks if an order or payment is in a terminal cancelled or refunded state.
 * Supports canonical status.code, legacy string status, and payment refund markers.
 * Deliberately excludes legitimate fulfilled terminal states (e.g. PICKED_UP, DELIVERED).
 */
export function isOrderTerminalForRouteTransfer(
  order: any
): OrderTerminalCheckResult {
  if (!order) return { isTerminal: false };
  const rawStatus =
    typeof order.status === "string" ? order.status : order.status?.code;
  const normalized = String(rawStatus || "").toUpperCase();

  const isRefunded =
    normalized === "REFUNDED" ||
    String(order.payment?.status || "").toLowerCase() === "refunded" ||
    String(order.paymentStatus || "").toLowerCase() === "refunded" ||
    String(order.refundStatus || "").toLowerCase() === "refunded";

  if (isRefunded) {
    return {
      isTerminal: true,
      reason: "capture_on_refunded_order",
      orderStatus: normalized || "REFUNDED",
    };
  }

  const isCancelled =
    normalized === "CANCELLED" ||
    normalized === "CANCELED" ||
    String(order.cancellationStatus || "").toLowerCase() === "cancelled";

  if (isCancelled) {
    return {
      isTerminal: true,
      reason: "capture_on_cancelled_order",
      orderStatus: normalized || "CANCELLED",
    };
  }

  return { isTerminal: false, orderStatus: normalized };
}
