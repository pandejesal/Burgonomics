import { randomUUID } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
// DELIBERATELY LAZY (see the delivery branch below): the multi-provider router
// is ~2,500 lines and binds every provider adapter at module scope. Only a
// DELIVERY checkout quotes providers, so importing it here put the whole
// dispatch stack on every cold start (and on every pickup/dine-in fee call).
import {
  dropGpsMissingError,
  isRealCoordinatePair,
  pickupCoordinatesFromBranch,
  pickupGpsMissingError,
} from "../../core/utils/pickupCoords";
import { resolveBranchId } from "./branchResolver";
import { assertOutletOpenForOnlineOrders } from "./outletStatus";
import {
  computePackagingFee,
  defaultCashOnDeliveryConfig,
  effectiveCashOnDeliveryForCheckout,
  resolveCashOnDeliveryConfig,
} from "./branchPricing";
import { DELIVERY_FEE_QUOTES } from "./deliveryQuotes";
import { FREE_DELIVERY_THRESHOLD_PAISE } from "./taxRates";

/**
 * POST /checkout/fees (owner decision 2026-10-31, R5).
 *
 * The checkout screen no longer computes a fee: it asks the server, which
 *   1. resolves the branch exactly like createPaymentOrder,
 *   2. takes PACKAGING from the same shared branch source the engine uses,
 *   3. for delivery, quotes the couriers with SERVER-ONLY pickup coordinates
 *      (the client cannot name where the rider collects from), and
 *   4. persists the winning fare as a single-use quote.
 *
 * There is no static fare and no markup. This route quotes the courier and
 * returns its fare; it makes NO free-delivery decision. The waiver depends on
 * the food subtotal, and the only subtotal this route could ask for is the
 * caller's own number — a tampered/stale value would display a waiver the
 * priced order never honours. The single authoritative waiver is applied by
 * `computeSnapshotPricing` from the SERVER-priced basket, so this route returns
 * the courier fare and the threshold only, and the priced order decides.
 */

export interface CheckoutFeesInput {
  storeId?: string;
  branchId?: string;
  orderType: "delivery" | "takeaway" | "dinein";
  dropLat?: number;
  dropLng?: number;
  /** Authenticated caller. The route binds this from the verified token. */
  customerId: string | null | undefined;
}

export interface CheckoutFeesResult {
  serviceable: boolean;
  packagingFee: number;
  /** Present only when serviceable (never a zero placeholder). */
  deliveryFee?: number;
  /**
   * The free-delivery rule, for display copy only. This route never decides
   * whether it applies: the priced order does, from its own server subtotal.
   */
  freeDeliveryThresholdPaise?: number;
  deliveryQuoteId?: string;
  provider?: string;
  expiresAt?: number;
  reason?: string;
  message?: string;
  /**
   * Owner decision 2026-11-20: whether THIS branch offers cash on delivery and
   * its per-order ceiling. Returned so the checkout screen never offers a cash
   * lane the create route will refuse. The create route re-reads the same
   * branch config and enforces it — this field is advisory, never the gate.
   */
  cashOnDelivery: {
    enabled: boolean;
    maxOrderValuePaise: number | null;
    /** Server's own checkout message when the cash lane is refused. */
    reason?: string | null;
  };
}

function unauthenticatedError(): Error {
  const err: any = new Error("Unauthorized: Authentication required");
  err.statusCode = 401;
  return err;
}

/**
 * The store's free-delivery threshold, in paise.
 *
 * ONE scope wins: the storefront's `pricing` block, then any other storefront
 * paise field, then the same two shapes on the branch document. Within a scope
 * the two spellings are MUTUALLY EXCLUSIVE evidence of the same rule:
 *   - `freeDeliveryThreshold` is RUPEES (the legacy storefront shape) and is
 *     multiplied by 100;
 *   - `freeDeliveryThresholdPaise` is already paise.
 * If both are present in one scope and disagree, the value is ambiguous and the
 * documented Rs.300 default is used with a warning — never "whichever is bigger".
 * The old first-match loop tried the rupees field first, so `30000` in it
 * (a value that is really paise) became 3,000,000 paise and waived ALL delivery.
 *
 * A threshold above Rs.2,000 (200,000 paise) is implausible for this business
 * and is refused the same way: a malformed number must never read as
 * "delivery is always free". Absent/non-numeric/non-positive values fail closed
 * to the same default.
 */
export const MAX_PLAUSIBLE_FREE_DELIVERY_THRESHOLD_PAISE = 200_000;

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function warnThreshold(message: string): void {
  console.warn(`[checkout] free-delivery threshold unusable: ${message}; using the documented Rs.300 default`);
}

/**
 * Resolve one scope's two spellings. Returns the paise value, `null` when the
 * scope declares neither, or `"conflict"` when both are present and disagree.
 */
function resolveThresholdScope(
  scope: Record<string, unknown> | null,
  rupeesKey: string,
  paiseKey: string,
  label: string
): number | null | "conflict" {
  if (!scope) return null;
  const rupees = positiveNumber(scope[rupeesKey]);
  const paise = positiveNumber(scope[paiseKey]);
  const rupeesPaise = rupees === null ? null : Math.round(rupees * 100);
  if (rupeesPaise !== null && paise !== null && rupeesPaise !== paise) {
    warnThreshold(
      `${label} carries both ${rupeesKey}=${rupees} (Rs.) and ${paiseKey}=${paise}, which disagree`
    );
    return "conflict";
  }
  return paise ?? rupeesPaise;
}

export function resolveFreeDeliveryThresholdPaise(
  storefront: unknown,
  branch: unknown
): number {
  const asRecord = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const store = asRecord(storefront);
  const branchDoc = asRecord(branch);
  const storePricing = asRecord(store?.pricing);
  const branchPricing = asRecord(branchDoc?.pricing);

  const scopes: Array<{ value: number | null | "conflict"; label: string }> = [
    {
      value: resolveThresholdScope(
        storePricing,
        "freeDeliveryThreshold",
        "freeDeliveryThresholdPaise",
        "store pricing"
      ),
      label: "store pricing",
    },
    {
      // Legacy storefront root: paise spelling only.
      value: positiveNumber(store?.freeDeliveryThresholdPaise),
      label: "store",
    },
    {
      value: resolveThresholdScope(
        branchPricing,
        "freeDeliveryThreshold",
        "freeDeliveryThresholdPaise",
        "branch pricing"
      ),
      label: "branch pricing",
    },
    {
      value: positiveNumber(branchDoc?.freeDeliveryThresholdPaise),
      label: "branch",
    },
  ];

  for (const scope of scopes) {
    if (scope.value === "conflict") return FREE_DELIVERY_THRESHOLD_PAISE;
    if (scope.value === null) continue;
    const paise = Math.round(scope.value);
    if (!Number.isSafeInteger(paise) || paise <= 0) continue;
    if (paise > MAX_PLAUSIBLE_FREE_DELIVERY_THRESHOLD_PAISE) {
      warnThreshold(`${scope.label} declares ${paise} paise, above the Rs.2,000 plausible maximum`);
      return FREE_DELIVERY_THRESHOLD_PAISE;
    }
    return paise;
  }
  return FREE_DELIVERY_THRESHOLD_PAISE;
}

function branchConfigUnavailable(reason: string, branchId: string): Error {
  const err: any = new Error("Branch configuration unavailable — cannot calculate pricing");
  err.statusCode = 503;
  err.branchId = branchId;
  err.reason = reason;
  return err;
}

function invalidQuoteError(detail: string): Error {
  const err: any = new Error(
    `No usable courier fare was returned — ${detail}. Please retry the delivery quote.`
  );
  err.statusCode = 503;
  err.code = "NO_SERVICEABLE_PROVIDER";
  return err;
}

export async function resolveCheckoutFees(
  input: CheckoutFeesInput
): Promise<CheckoutFeesResult> {
  // Auth is enforced at the route; this guard makes a direct/internal call
  // without an identity fail closed rather than mint an unowned quote.
  if (typeof input.customerId !== "string" || input.customerId.length === 0) {
    throw unauthenticatedError();
  }

  const branchId = await resolveBranchId({
    branchId: input.branchId,
    storeId: input.storeId,
  });
  // F2 (staging 2026-11-21, Test 9): a staff "close" is not a shop window. The
  // server answered serviceable:true with a live COD offer for a closed outlet,
  // so a customer who reached checkout by a deep link or a restored cart could
  // still pay. Refuse BEFORE quoting anything — a fee for a closed outlet is a
  // price nobody can accept. `storeId` is the document the customer storefront
  // reads; the branch is only the fallback when a caller names no store.
  // ONE `branches/{id}` read per request. The outlet gate already reads the
  // branch (staff-close override); capturing that snapshot through its reader
  // seam lets pricing, COD, pickup coordinates and the free-delivery threshold
  // all derive from it, instead of resolveBranchPricingConfig and
  // resolvePickupCoordinates each re-reading the same document (three reads).
  let branchSnap: any;
  const branchPath = `branches/${branchId}`;
  const singleBranchReader = {
    get: async (reference: any) => {
      const snap = await reference.get();
      if (reference?.path === branchPath) branchSnap = snap;
      return snap;
    },
  };
  const storefront = await assertOutletOpenForOnlineOrders(
    { storeId: input.storeId, branchId },
    singleBranchReader
  );
  const branchData: Record<string, any> = branchSnap?.exists
    ? branchSnap.data() || {}
    : {};
  if (!branchSnap?.exists) {
    // Fail closed, exactly as resolveBranchPricingConfig did: pricing off a
    // missing branch doc would silently misprice the order.
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot({
      source: "payments",
      severity: "p0_critical",
      message: `branch doc missing for ${branchId} — cannot price without verified royalty/packaging`,
      branchId,
    });
    throw branchConfigUnavailable("BRANCH_DOC_MISSING", branchId);
  }
  let branchPackagingFee: number | undefined;
  let cashOnDeliveryConfig;
  try {
    if (typeof branchData.packagingFee === "number") {
      if (!Number.isFinite(branchData.packagingFee) || branchData.packagingFee < 0) {
        throw new Error(
          `branch packagingFee ${String(branchData.packagingFee)} is invalid for ${branchId} — refusing to price`
        );
      }
      branchPackagingFee = branchData.packagingFee;
    }
    cashOnDeliveryConfig = resolveCashOnDeliveryConfig(branchData.cashOnDelivery, branchId);
  } catch (err: any) {
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot({
      source: "payments",
      severity: "p0_critical",
      message: `branch config read failed for ${branchId} — cannot price without verified royalty/packaging`,
      branchId,
      errorStack: err?.stack,
    });
    throw branchConfigUnavailable("BRANCH_CONFIG_UNREADABLE", branchId);
  }
  const cashOnDelivery = effectiveCashOnDeliveryForCheckout(
    cashOnDeliveryConfig ?? defaultCashOnDeliveryConfig(),
    input.orderType
  );
  // The store-specific threshold (fail-closed Rs.300 default), resolved from
  // the storefront the gate just read — no extra document read.
  const freeDeliveryThresholdPaise = resolveFreeDeliveryThresholdPaise(
    storefront.data,
    branchData
  );
  // P2: the SAME helper the pricing engine uses. Dine-in is 0 inside it, so
  // the screen and the bill cannot disagree about packaging.
  const packagingFee = await computePackagingFee({
    packaging: branchData.packaging ?? null,
    branchFee: branchPackagingFee,
    orderType: input.orderType,
    branchId,
  });

  if (input.orderType !== "delivery") {
    // Non-delivery: no provider call, ever.
    return { serviceable: true, packagingFee, deliveryFee: 0, cashOnDelivery };
  }

  if (!isRealCoordinatePair(input.dropLat, input.dropLng)) {
    throw dropGpsMissingError();
  }

  // R5: pickup comes ONLY from server data for this branch/store. The request
  // body carries just the drop pin; there is no accepted pickup field at all.
  // From the ONE canonical branch snapshot above — never a second branch read
  // and never the client-writable order snapshot.
  const pickup = pickupCoordinatesFromBranch(branchData);
  if (!pickup) throw pickupGpsMissingError();

  // Fetched here, not at module scope: a pickup/dine-in checkout never quotes a
  // provider, and this module is on the cold-start path of every request.
  const { dispatchQuote } = await import("../dispatch/dispatch.router");
  const quote = await dispatchQuote({
    pickupLat: pickup.lat,
    pickupLng: pickup.lng,
    dropLat: Number(input.dropLat),
    dropLng: Number(input.dropLng),
    // Reuse the ONE canonical branch snapshot already read above: its configured
    // delivery radius applies without a second branch read.
    branchId,
    branchData,
  });

  // Out of zone is a 200 with serviceable:false — the address is simply not
  // served, which is not an error the client should retry as a failure.
  if (quote?.serviceable !== true) {
    return {
      serviceable: false,
      packagingFee,
      reason: String(quote?.reason || "not_serviced"),
      message: String(
        quote?.message || "Delivery isn't available to this address."
      ),
      cashOnDelivery,
    };
  }

  const fee = Math.round(Number(quote?.estimatedFare) * 100) / 100;
  // Never a static or zero fare: an unusable winner fare is a provider
  // failure, not a price.
  if (!Number.isFinite(fee) || fee <= 0) {
    throw invalidQuoteError("the winning provider returned no fare");
  }

  const nowMs = Date.now();
  const validForSeconds = Number(quote?.validForSeconds) > 0 ? Number(quote.validForSeconds) : 600;
  const expiresAt =
    Number(quote?.expiresAt) > nowMs ? Number(quote.expiresAt) : nowMs + validForSeconds * 1000;
  const deliveryQuoteId = `dfq_${randomUUID()}`;

  await db
    .collection(DELIVERY_FEE_QUOTES)
    .doc(deliveryQuoteId)
    .set({
      uid: input.customerId,
      branchId,
      storeId: input.storeId || null,
      dropLat: Number(input.dropLat),
      dropLng: Number(input.dropLng),
      fee,
      // Stamped so the priced order passes the STORE threshold to the pricing
      // engine (its `freeDeliveryThresholdPaise` input) instead of the default.
      freeDeliveryThresholdPaise,
      provider: String(quote?.winner || ""),
      providerQuoteId: typeof quote?.quoteId === "string" ? quote.quoteId : null,
      createdAt: FieldValue.serverTimestamp(),
      // Numeric clock for the expiry check (a serverTimestamp sentinel has no
      // toMillis on a later read).
      createdAtMs: nowMs,
      expiresAt,
      usedByOrderId: null,
    });

  return {
    serviceable: true,
    packagingFee,
    // The courier's fare, always. The free-delivery waiver is NOT applied here:
    // it depends on the food subtotal and this route has no server-side basket
    // to derive one from, so waiving on a caller-supplied number would show a
    // discount the priced order never honours. `computeSnapshotPricing` applies
    // the single authoritative waiver from the server-priced order.
    deliveryFee: fee,
    freeDeliveryThresholdPaise,
    deliveryQuoteId,
    provider: String(quote?.winner || ""),
    expiresAt,
    cashOnDelivery,
  };
}
