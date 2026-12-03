import { randomUUID } from "node:crypto";
import * as admin from "firebase-admin";
import { db } from "../../core/firebase";
// DELIBERATELY LAZY (see the delivery branch below): the multi-provider router
// is ~2,500 lines and binds every provider adapter at module scope. Only a
// DELIVERY checkout quotes providers, so importing it here put the whole
// dispatch stack on every cold start (and on every pickup/dine-in fee call).
import {
  dropGpsMissingError,
  isRealCoordinatePair,
  pickupGpsMissingError,
  resolvePickupCoordinates,
} from "../../core/utils/pickupCoords";
import { resolveBranchId } from "./branchResolver";
import { assertOutletOpenForOnlineOrders } from "./outletStatus";
import {
  computePackagingFee,
  defaultCashOnDeliveryConfig,
  effectiveCashOnDeliveryForCheckout,
  resolveBranchPricingConfig,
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
  await assertOutletOpenForOnlineOrders({ storeId: input.storeId, branchId });
  const config = await resolveBranchPricingConfig(branchId);
  const cashOnDelivery = effectiveCashOnDeliveryForCheckout(
    config.cashOnDelivery ?? defaultCashOnDeliveryConfig(),
    input.orderType
  );
  // P2: the SAME helper the pricing engine uses. Dine-in is 0 inside it, so
  // the screen and the bill cannot disagree about packaging.
  const packagingFee = await computePackagingFee({
    packaging: config.packaging ?? null,
    branchFee: config.branchPackagingFee,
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
  const pickup = await resolvePickupCoordinates({ branchId });
  if (!pickup) throw pickupGpsMissingError();

  // Fetched here, not at module scope: a pickup/dine-in checkout never quotes a
  // provider, and this module is on the cold-start path of every request.
  const { dispatchQuote } = await import("../dispatch/dispatch.router");
  const quote = await dispatchQuote({
    pickupLat: pickup.lat,
    pickupLng: pickup.lng,
    dropLat: Number(input.dropLat),
    dropLng: Number(input.dropLng),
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
      provider: String(quote?.winner || ""),
      providerQuoteId: typeof quote?.quoteId === "string" ? quote.quoteId : null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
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
    freeDeliveryThresholdPaise: FREE_DELIVERY_THRESHOLD_PAISE,
    deliveryQuoteId,
    provider: String(quote?.winner || ""),
    expiresAt,
    cashOnDelivery,
  };
}
