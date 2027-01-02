import { createHash } from "node:crypto";
import { checkoutEstimatedAt } from "./checkoutEta";
import { planShortCodeReservation } from "./shortCode";
import { whatsappConsentFields } from "../notifications/whatsappConsent";
import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";
import { db } from "../../core/firebase";
import {
  assertCashOnDeliveryAllowed,
  DEFAULT_MONTHLY_FEE_RUPEES,
  DEFAULT_PACKAGING_FEE,
  resolveCashOnDeliveryConfig,
  type BranchPricingConfig,
} from "../payments/branchPricing";
import {
  applyCatalogBasePrice,
  computeSnapshotPricing,
  GST_RATE,
  type PricingBreakdown,
  type PricingLineItem,
  type SnapshotProduct,
} from "../payments/pricing.engine";
import {
  STORE_CLOSED,
  assertStorefrontOpenAndMatching,
  assertOutletOpenForOnlineOrders,
} from "../payments/outletStatus";
import { staffCloseOverrideInForce } from "../stores/storeStatus";
import { resolveStoreOutletIds } from "../stores/privateOutletIds";
import {
  dedupeDocIds,
  getAllInTx,
  snapshotsById,
} from "../../core/utils/firestoreBatchReads";
import { DELIVERY_FEE_QUOTES, assertDeliveryQuoteBindable } from "../payments/deliveryQuotes";
import {
  evaluateCoupon,
  isCouponRefusal,
  normalizeCoupon,
  reserveCouponInTx,
} from "../coupons/couponAuthority";
import { posSyncQueueFields } from "../payments/posSyncQueue";
import { isOrderOwnedByCanonicalUid } from "./orderOwnership";
import { AgeGateError, assertCustomerAgeAllowed } from "../auth/ageGate";
import { petpoojaCatalogMappingGap } from "../products/petpoojaMapping";
import { isTransientDatastoreError } from "../../core/utils/firestoreErrors";

/**
 * Counter-cash / pay-at-counter order creation (takeaway & dine-in only;
 * owner policy 2026-11-26 disables courier cash-on-delivery for delivery
 * orders with HTTP 409 `COURIER_COD_DISABLED` — see `branchPricing.ts`).
 *
 * WHY THE SERVER CREATES THIS DOCUMENT
 * An online order is created by the customer app and only *priced* by the
 * server, because Razorpay will not open without an `orders/{id}` to bind to.
 * Cash has no gateway, so nothing forces a client-written order — and a
 * client-written cash order is exactly the shape that cannot be trusted: its
 * `total` is the amount the rider will collect at the door.
 *
 * So this module owns the whole cash order:
 *   - the branch is resolved from the STORE link (a client `branchId` that
 *     disagrees with the store's link is refused),
 *   - every line is priced from the CATALOG inside the same transaction that
 *     creates the order (`computeSnapshotPricing`), never from the request,
 *   - a delivery is priced from the persisted courier quote, claimed in the
 *     same transaction,
 *   - the branch's COD switch + per-order ceiling are enforced here,
 *   - and the doc is born with the server-only `paymentChannel: "cash"` marker.
 *
 * That marker is what the rest of the system keys on:
 *   - `petpooja/orderPush` sends the KOT immediately for it (the kitchen does
 *     not wait for a payment that will never arrive),
 *   - `orders/deliveryOtp` allows the hand-over code and marks the cash
 *     collected,
 *   - the Partner analytics count it in the cash stream, never as online money.
 * A client-written `payment.method: "cod"` without this marker keeps the old
 * staff-acceptance KOT rule (see `orderPush.isCashKotAcceptTransition`), so
 * nobody can mint a printed ticket by typing "cod" into a payload.
 *
 * Idempotency mirrors `createWalkIn`: the client names the order id, the doc
 * stores a hash of the request, and a retry of the SAME request returns the
 * stored receipt instead of creating a second order or repricing it.
 */

const documentId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !value.includes("/") && value !== "." && value !== "..");

const optionSchema = z.object({
  id: z.string().trim().max(128).optional(),
  optionId: z.string().trim().max(128).optional(),
  // The customer app's CartModifier also carries the GROUP id; it is named here
  // so stripping unknown keys never drops a field the app actually sends.
  groupId: z.string().trim().max(128).optional(),
  name: z.string().trim().max(200).optional(),
  groupName: z.string().trim().max(200).optional(),
  optionName: z.string().trim().max(200).optional(),
  price: z.number().finite().min(0).max(100000).optional(),
  // Negative floor matches the coupon quote bound: menu data carries
  // legitimate negative deltas and the engine re-prices from the catalogue.
  priceDelta: z.number().finite().min(-100000).max(100000).optional(),
});

const cashItemSchema = z
  .object({
    productId: documentId,
    quantity: z.number().int().min(1).max(99),
    customizations: z.array(optionSchema).max(20).optional(),
    modifiers: z.array(optionSchema).max(20).optional(),
    notes: z.string().trim().max(240).optional(),
  })
  .strict();

/**
 * Display-only passthroughs. These are the SAME snapshots the customer app
 * already writes on an online order (`store`, `address`); none of them decides
 * money — every rupee is recomputed below — so they are stored for the
 * confirmation/partner screens and nothing else.
 *
 * `promo` is different: it is ACCEPTED for wire compatibility and then IGNORED.
 * The stored snapshot is built from the server's coupon + totals (F1, session
 * 20261129) because receipts and partner bill print read `promo.discount`.
 *
 * The record is persisted verbatim into the order document, so it is bounded:
 * display snapshots are flat scalars (strings, finite numbers, booleans and the
 * explicit null `partnerBranchId` can carry), and the entry count is capped. A
 * nested object graph or a megabyte string has no display purpose here.
 */
const displayValue = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const displayRecord = z
  .record(z.string().min(1).max(64), displayValue)
  .refine((record) => Object.keys(record).length <= 40, {
    message: "display snapshot must contain at most 40 entries",
  });

export const createCashOrderSchema = z
  .object({
    orderId: documentId,
    attemptId: documentId.optional(),
    addressId: documentId.optional(),
    storeId: documentId.optional(),
    branchId: documentId.optional(),
    orderType: z.enum(["delivery", "takeaway", "dinein"]),
    items: z.array(cashItemSchema).min(1).max(100),
    /** The bill the customer saw. A mismatch is refused, never silently moved. */
    expectedTotalPaise: z.number().int().nonnegative().safe(),
    /** Online checkout with nothing to collect, never a positive cash order. */
    zeroDueOnly: z.literal(true).optional(),
    deliveryQuoteId: z.string().trim().min(8).max(128).optional(),
    couponCode: z.string().trim().max(64).optional(),
    tipAmount: z.number().finite().min(0).max(100000).optional(),
    notes: z.string().trim().max(1000).optional(),
    fulfillmentInstructions: z.string().trim().max(500).optional(),
    tableNumber: z.string().trim().max(64).optional(),
    customerName: z.string().trim().max(200).optional(),
    customerPhone: z.string().trim().max(32).optional(),
    whatsappOptIn: z.boolean().optional(),
    estimatedAt: z.string().trim().max(64).optional(),
    store: displayRecord.optional(),
    address: displayRecord.optional(),
    deliveryAddress: displayRecord.optional(),
    promo: displayRecord.nullable().optional(),
  })
  .strict();

export type CreateCashOrderRequest = z.infer<typeof createCashOrderSchema>;

export interface CashOrderReceipt {
  orderId: string;
  replayed: boolean;
  paymentMethod: "cod";
  paymentChannel: "cash";
  /** What the rider/counter must collect, from the SERVER's own bill. */
  cashDuePaise: number;
  estimatedAt?: string;
  totals: PricingBreakdown;
  status: { code: "PLACED"; label: "Order placed"; kind: "upcoming"; terminal: false };
  settlementEffectiveAtMs: number;
  settlementCaptureState: "confirmed";
  settlementCaptureUnresolved: false;
}

export class CashOrderError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly totals?: PricingBreakdown
  ) {
    super(message);
  }
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const placed: CashOrderReceipt["status"] = {
  code: "PLACED",
  label: "Order placed",
  kind: "upcoming",
  terminal: false,
};

/** Normalised status code off an order doc (object or legacy string shape). */
function orderStatusCodeOf(order: Record<string, any> | null | undefined): string {
  const raw = typeof order?.status === "string" ? order.status : order?.status?.code;
  return typeof raw === "string" ? raw.trim().toUpperCase() : "";
}

/** Closed order codes (canonical completed family + cancelled/failed/refunded spellings). */
const TERMINAL_REPLAY_CODES: ReadonlySet<string> = new Set([
  "CANCELLED",
  "CANCELED",
  "DELIVERED",
  "COMPLETED",
  "PICKED_UP",
  "REFUNDED",
  "FAILED",
  "REJECTED",
]);

/**
 * A hash-verified idempotent replay must return the original receipt for any
 * still-live order — including after kitchen/POS acceptance moved it to
 * CONFIRMED, PREPARING, READY_FOR_PICKUP or OUT_FOR_DELIVERY — so a lost create
 * response still hydrates the existing order and never re-places it. Only a
 * missing or terminal order (cancelled/rejected/completed/refunded) is refused.
 * Kept local (no orderPush import) so this module stays free of that graph.
 */
function assertOrderStillPlaced(order: Record<string, any> | null | undefined): void {
  const kind =
    order && typeof order.status === "object" ? String(order.status?.kind ?? "").trim().toLowerCase() : "";
  if (
    !order ||
    order.status?.terminal === true ||
    order.terminal === true ||
    TERMINAL_REPLAY_CODES.has(orderStatusCodeOf(order)) ||
    kind === "cancelled" ||
    kind === "completed"
  ) {
    throw new CashOrderError(409, "ORDER_NOT_PLACED", "This order is no longer placed.");
  }
}

/** Recursively sorts map keys so reordered customization/modifier keys hash identically. */
const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

function requestHashPayload(input: CreateCashOrderRequest): Record<string, unknown> {
  return {
    orderId: input.attemptId ?? input.orderId,
    ...(input.addressId ? { addressId: input.addressId } : {}),
    ...(input.attemptId && input.tableNumber ? { tableNumber: input.tableNumber } : {}),
    storeId: input.storeId ?? null,
    branchId: input.branchId ?? null,
    orderType: input.orderType,
    items: input.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      customizations: item.customizations ?? null,
      modifiers: item.modifiers ?? null,
    })),
    deliveryQuoteId: input.deliveryQuoteId ?? null,
    // Identity is the SEMANTICS the pricing path uses, not the spelling the
    // wire happened to carry: coupon codes are case-insensitive (stored and
    // reserved upper-cased) and an absent/empty code — like a 0 tip, which
    // the tip gate below treats exactly as no tip — is "none". Hashing the
    // raw spellings made an honest retry that rebuilt the body with
    // `SAVE10` (or dropped `tipAmount: 0`) answer IDEMPOTENCY_CONFLICT
    // instead of replaying the receipt it already paid for.
    couponCode: input.couponCode?.trim().toUpperCase() || null,
    tipAmount: input.tipAmount && input.tipAmount > 0 ? input.tipAmount : null,
    // Distinct receipt authority, without changing existing cash hashes.
    ...(input.zeroDueOnly ? { zeroDueOnly: true } : {}),
    // M4 privacy + reconfirmation: display-only fields (notes, contact,
    // instructions, table) and the confirmation total are NOT identity. They
    // are never persisted in the client replay record, so hashing them would
    // break an honest retry after a PRICE_CHANGED reconfirmation.
  };
}

/** Deterministic, order-independent hash of the request that created the doc. */
function requestHashOf(input: CreateCashOrderRequest): string {
  return digest(JSON.stringify(canonicalize(requestHashPayload(input))));
}

/** Legacy non-canonical hash retained for in-flight orders created prior to canonical key sorting. */
function legacyRequestHashOf(input: CreateCashOrderRequest): string {
  return digest(JSON.stringify(requestHashPayload(input)));
}

/**
 * The branch's own doc is the pricing + COD authority. Read inside the
 * transaction so the switch, the ceiling and the packaging fee are all one
 * consistent snapshot with the order that is being created.
 */
export function branchConfigFromDoc(branch: any, branchId: string): BranchPricingConfig {
  const branchFee = branch?.packagingFee;
  if (branchFee !== undefined && (typeof branchFee !== "number" || !Number.isFinite(branchFee) || branchFee < 0)) {
    throw new CashOrderError(503, "BRANCH_UNAVAILABLE", "Branch pricing is unavailable.");
  }
  let cashOnDelivery;
  try {
    cashOnDelivery = resolveCashOnDeliveryConfig(branch?.cashOnDelivery, branchId);
  } catch {
    throw new CashOrderError(503, "BRANCH_UNAVAILABLE", "Branch configuration is unavailable.");
  }
  return {
    packagingFee: branchFee ?? DEFAULT_PACKAGING_FEE,
    monthlyFeePaise: DEFAULT_MONTHLY_FEE_RUPEES * 100,
    ...(branchFee !== undefined ? { branchPackagingFee: branchFee } : {}),
    packaging: branch?.packaging ?? null,
    cashOnDelivery,
  };
}

/** Creates a server-owned COD / pay-at-counter order with server-computed totals. */
export async function createCashOrder(
  actorUid: string,
  raw: unknown
): Promise<CashOrderReceipt> {
  if (!actorUid) throw new CashOrderError(401, "UNAUTHENTICATED", "Authentication required.");
  const parsed = createCashOrderSchema.safeParse(raw);
  if (!parsed.success) throw new CashOrderError(400, "INVALID_INPUT", "Invalid cash order request.");
  const input = parsed.data;
  const requestHash = requestHashOf(input);
  const acceptedHashes = [requestHash, legacyRequestHashOf(input)];
  const orderRef = db.collection("orders").doc(input.orderId);
  const attemptRef = input.attemptId ? db.collection("cash_checkout_attempts").doc(digest(JSON.stringify([actorUid,input.attemptId]))) : null;
  const couponCode = input.couponCode?.trim().toUpperCase();

  // A4: the close gate is read INSIDE the write transaction below (after the
  // replay check), from the same canonical storefront doc that supplies the
  // branch link. A close racing this create rejects the NEW order; a replay of
  // an already-received receipt still resolves above, without needing a live
  // storefront (otherwise receipt recovery would break during a close).

  let receipt: CashOrderReceipt;
  try {
    receipt = await db.runTransaction(async (tx) => {
      if (attemptRef) {
        const attempt = (await tx.get(attemptRef)).data();
        if (attempt) {
          // P2: the hash keys on attemptId, so it cannot by itself tell
          // orders apart. A reused attemptId must never hand back another
          // order's receipt — bind the replay to the requested orderId.
          if (
            attempt.actorUid !== actorUid ||
            !acceptedHashes.includes(attempt.requestHash) ||
            !attempt.receipt ||
            // The RECEIPT handed back must itself name the requested order.
            // The old `(attempt.orderId ?? receipt.orderId)` test let a
            // matching attempt.orderId vouch for a receipt belonging to a
            // different order, and returned that other order's receipt.
            attempt.receipt.orderId !== input.orderId ||
            (attempt.orderId !== undefined && attempt.orderId !== input.orderId)
          ) {
            throw new CashOrderError(409,"IDEMPOTENCY_CONFLICT","This checkout attempt already has a different receipt.");
          }
          // The cached attempt receipt is not proof the order still exists:
          // re-read it and refuse a missing / no-longer-PLACED order instead
          // of answering "PLACED" for a cancelled or deleted order.
          const replayOrderSnap = await tx.get(orderRef);
          assertOrderStillPlaced(replayOrderSnap.exists ? replayOrderSnap.data() || {} : null);
          return {...attempt.receipt,replayed:true} as CashOrderReceipt;
        }
      }
      // 1. Idempotency first: a retry of the same request converges on the
      // stored receipt, and never reprices against a moved menu.
      const orderSnap = await tx.get(orderRef);
      if (orderSnap.exists) {
        const existing = orderSnap.data() || {};
        // Canonical ownership: `customerId` owns, `userId` is only a legacy
        // fallback while `customerId` is ABSENT. The old OR let a stale alias
        // act on another account's order.
        if (!isOrderOwnedByCanonicalUid(existing, actorUid)) {
          throw new CashOrderError(403, "ORDER_NOT_OWNED", "This order belongs to a different account.");
        }
        if (!acceptedHashes.includes(existing.cashRequestHash)) {
          throw new CashOrderError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "This order id was already used for a different order."
          );
        }
        if (!existing.cashReceipt) {
          throw new CashOrderError(503, "RECEIPT_UNAVAILABLE", "Original receipt is unavailable.");
        }
        if ((existing.cashReceipt as CashOrderReceipt).orderId !== input.orderId) {
          throw new CashOrderError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "This order id was already used for a different order."
          );
        }
        assertOrderStillPlaced(existing);
        return { ...(existing.cashReceipt as CashOrderReceipt), replayed: true };
      }

      // P2: a tip is never priced into this bill (totals/cashDuePaise come
      // solely from computeSnapshotPricing), so accepting one would persist
      // a promised tip nobody collects. Refuse it explicitly instead. This
      // sits after the replay checks so a retry of an already-created
      // receipt (whose hash includes tipAmount) can still recover it.
      if (input.tipAmount !== undefined && input.tipAmount > 0) {
        throw new CashOrderError(
          422,
          "TIP_UNSUPPORTED",
          "Tips cannot be added to a cash order. Please remove the tip and retry."
        );
      }

      // P-74: fail-closed age gate where `dateOfBirth` exists on users/{uid}
      // or customers/{uid}. Still a read (no writes have run yet) and sits
      // after replay checks so retries of already-placed orders stay idempotent.
      await assertCustomerAgeAllowed(actorUid, tx);

      // 2. The branch comes from the STORE link, and a client branchId must
      // agree with it — a caller cannot point a store's order at another
      // outlet's packaging, COD switch or cash ceiling.
      // Canonical store identity comes ONLY from a resolved store doc (its
      // snapshot id, or the branch outlet's storeId) — never from the
      // client-supplied display `store` object, whose `id` is untrusted.
      let resolvedStoreId: string | undefined;
      let branchId = input.branchId ?? null;
      let storeData: Record<string, any> | null = null;
      let linkedRestId: string | null | undefined;
      if (input.storeId) {
        // A4: the same `stores` → `admin_stores` precedence the canonical
        // storefront resolver applies, so a linked fallback outlet works.
        for (const collection of ["stores", "admin_stores"] as const) {
          const storeSnap = await tx.get(db.collection(collection).doc(input.storeId));
          if (storeSnap.exists) {
            storeData = (storeSnap.data() || {}) as Record<string, any>;
            resolvedStoreId =
              typeof storeSnap.id === "string" && storeSnap.id ? storeSnap.id : input.storeId;
            break;
          }
        }
        if (!storeData) {
          throw new CashOrderError(409, "STORE_NOT_LINKED", "This outlet isn't taking orders yet.");
        }
        const { branchId: linked, restId: resolvedRestId } = await resolveStoreOutletIds(
          input.storeId,
          storeData,
          tx
        );
        if (!linked) {
          throw new CashOrderError(409, "STORE_NOT_LINKED", "This outlet isn't taking orders yet.");
        }
        if (branchId && branchId !== linked) {
          throw new CashOrderError(409, "STORE_NOT_LINKED", "This outlet isn't linked to that branch.");
        }
        branchId = linked;
        linkedRestId = resolvedRestId;
        // A4: gate from THIS doc, in this transaction, after the replay check.
        assertStorefrontOpenAndMatching(
          { ...storeData, id: input.storeId },
          input.storeId,
          input.branchId ?? null,
          linked
        );
      } else if (input.branchId) {
        // Branch-only API fallback: resolve the same canonical storefront and
        // read its gate here, inside the create transaction.
        const outlet = await assertOutletOpenForOnlineOrders({ branchId: input.branchId }, tx);
        storeData = outlet.data;
        resolvedStoreId = outlet.storeId;
        const { restId: resolvedRestId } = await resolveStoreOutletIds(
          outlet.storeId,
          storeData,
          tx
        );
        linkedRestId = resolvedRestId;
      }
      if (!branchId) throw new CashOrderError(400, "BRANCH_REQUIRED", "branchId or storeId is required.");

      const branchSnap = await tx.get(db.collection("branches").doc(branchId));
      if (!branchSnap.exists) {
        throw new CashOrderError(503, "BRANCH_UNAVAILABLE", "Branch configuration is unavailable.");
      }
      const branch = branchSnap.data() || {};
      // A4: a staff close override wins even if the storefront card is still
      // marked open (rule C). Re-read inside the write transaction.
      if (staffCloseOverrideInForce(storeData, branch)) {
        throw new CashOrderError(409, STORE_CLOSED, "This outlet is closed right now.");
      }
      const config = branchConfigFromDoc(branch, branchId);

      // 3. Catalog-priced lines: the product docs are read HERE, in the same
      // transaction, so availability and price cannot move between the check
      // and the write.
      const products = new Map<string, SnapshotProduct>();
      const lines: PricingLineItem[] = [];
      // One batched read for the whole cart, deduped by productId: a cart with
      // two variants of the same product reads that product once, not twice.
      // Still inside the transaction and still ahead of every write, so the
      // availability/price check keeps its atomicity.
      const productIds = dedupeDocIds(input.items.map((item) => item.productId));
      const productSnapshots = await getAllInTx(
        tx,
        productIds.map((productId) => db.collection("products").doc(productId))
      );
      const productsById = snapshotsById(productIds, productSnapshots);
      for (const item of input.items) {
        const snapshot = productsById.get(item.productId);
        const product = snapshot?.data();
        if (
          !snapshot?.exists ||
          !product ||
          product.branchId !== branchId ||
          product.inStock !== true ||
          // Availability is a triplet (stockVersionTrigger.PRODUCT_STOCK_FIELDS):
          // a staff 86 can be recorded in a sibling flag alone
          // (`inStock:true, isAvailable:false`); refuse any sibling `false`.
          product.isAvailable === false ||
          product.available === false ||
          // POS tombstones beat a stale `inStock: true` from menuSyncWebhook
          // (soldOutTimer.scheduler isPosDelisted parity).
          product.delistedFromPos === true ||
          product.ghostRetired === true ||
          product.deleted === true ||
          typeof product.price !== "number" ||
          !Number.isFinite(product.price) ||
          product.price < 0 ||
          product.price > 100000 ||
          typeof product.name !== "string" ||
          !product.name.trim() ||
          product.priceAvailable === false
        ) {
          throw new CashOrderError(409, "ITEM_UNAVAILABLE", "An item is unavailable or cannot be verified.");
        }
        const mappingGap = petpoojaCatalogMappingGap({
          productId: item.productId,
          product,
          branchId,
          linkedRestId,
        });
        if (mappingGap) {
          throw new CashOrderError(
            409,
            "ITEM_UNAVAILABLE",
            "An item in your cart can't be sent to the kitchen right now. Please remove it and try again."
          );
        }
        products.set(item.productId, {
          price: product.price,
          inStock: product.inStock,
          customizations: product.customizations,
        });
        lines.push({
          id: item.productId,
          productId: item.productId,
          name: product.name,
          // The catalog price is the authority; the request carries no price
          // at all (the schema refuses one), so this is never a client number.
          price: product.price,
          quantity: item.quantity,
          ...(item.notes ? { notes: item.notes } : {}),
          ...(item.customizations ? { customizations: item.customizations as any } : {}),
          ...(item.modifiers ? { modifiers: item.modifiers as any } : {}),
        });
      }

      // 4. A delivery is priced from the persisted courier quote ONLY, claimed
      // in this same transaction (same rule as the online path: no static fee,
      // no default, and one quote can never back two orders).
      let serverDeliveryFee: number | undefined;
      let freeDeliveryThresholdPaise: number | undefined;
      // Display-only snapshots for the counter lanes; a DELIVERY never takes its
      // coordinates from here (see below).
      let address = input.deliveryAddress ?? input.address;
      const quoteId = input.deliveryQuoteId;
      if (input.orderType === "delivery") {
        // The saved address is the ONLY drop-pin authority for every delivery,
        // with or without an attemptId. The client's display record may carry a
        // cheap near-store pin next to a far text address; binding the quote to
        // it would let the customer pay for one drop and deliver to another.
        // Mirror `createOnlineDraft`: resolve the address in THIS transaction
        // and refuse when it is missing or has no usable coordinates.
        if (!input.addressId) throw new CashOrderError(422, "ADDRESS_REQUIRED", "Select a saved delivery address.");
        const saved = await tx.get(
          db.collection("users").doc(actorUid).collection("addresses").doc(input.addressId)
        );
        const savedAddress = saved.data();
        if (!savedAddress || !Number.isFinite(savedAddress.lat) || !Number.isFinite(savedAddress.lng)) {
          throw new CashOrderError(422, "ADDRESS_REQUIRED", "Select a saved delivery address.");
        }
        address = savedAddress;
        if (!quoteId) {
          throw new CashOrderError(
            409,
            "DELIVERY_QUOTE_REQUIRED",
            "A delivery checkout needs a delivery price — get one and retry."
          );
        }
        const quoteSnap = await tx.get(db.collection(DELIVERY_FEE_QUOTES).doc(quoteId));
        const drop = address ?? {};
        const boundQuote = assertDeliveryQuoteBindable({
          quote: quoteSnap.exists ? quoteSnap.data() : null,
          orderId: input.orderId,
          uid: actorUid,
          branchId,
          dropLat: typeof drop.lat === "number" ? drop.lat : undefined,
          dropLng: typeof drop.lng === "number" ? drop.lng : undefined,
        });
        serverDeliveryFee = boundQuote.fee;
        // Same outlet threshold the quote was minted with, so the cash bill
        // and the online charge cannot waive at different baskets.
        freeDeliveryThresholdPaise = boundQuote.freeDeliveryThresholdPaise;
        // The claim is a WRITE. It is deliberately deferred until after every
        // read (including the coupon authority's reads) — Firestore rejects a
        // tx.get after a tx.set, and the old order of these two lines is the
        // staging 503. See step 7 below.
      } else if (quoteId) {
        // Off-delivery a quote id means nothing; refusing is louder than
        // silently dropping a field the caller thought was used.
        throw new CashOrderError(
          422,
          "DELIVERY_QUOTE_UNSUPPORTED",
          "A delivery quote can only be used on a delivery order."
        );
      }

      // 5. The coupon is the ONLY discount authority (never the request).
      // This is still a READ: no transaction write has happened yet.
      let coupon: any = null;
      if (couponCode) {
        const couponSnap = await tx.get(db.collection("coupons").doc(couponCode));
        coupon = couponSnap.exists ? couponSnap.data() : null;
      }

      // A2 #4: the order's human-readable code is SERVER-derived and uniquely
      // reserved. This is the transaction's last READ — the coupon reservation
      // and the quote claim below both write, and a tx.get after a tx.set is
      // refused at runtime.
      const shortCodePlan = await planShortCodeReservation(tx, input.orderId, { branchId });

      const { packagingUsedFallback: _fallback, ...totals } = computeSnapshotPricing({
        items: lines,
        products,
        branchConfig: config,
        branchId,
        orderType: input.orderType,
        ...(couponCode ? { coupon } : {}),
        ...(couponCode ? { customerId: actorUid } : {}),
        ...(serverDeliveryFee !== undefined ? { serverDeliveryFee } : {}),
        ...(freeDeliveryThresholdPaise !== undefined ? { freeDeliveryThresholdPaise } : {}),
      });

      // A bad code is the CUSTOMER's to fix. Check eligibility with the SAME
      // authority the pricing engine used, before the amount check can turn it
      // into a misleading "price changed". Usage limits are re-checked inside
      // reserveCouponInTx below, against the transactional counters.
      if (couponCode) {
        const evaluation = evaluateCoupon(normalizeCoupon(couponCode, coupon), {
          foodSubtotal: totals.foodSubtotal,
          branchId,
          nowMs: Date.now(),
          customerId: actorUid,
        });
        if (!evaluation.eligible) {
          throw new CashOrderError(400, evaluation.reason, evaluation.message);
        }
      }

      // F8 — the Customer app renders the ONLINE field names. Derive them from
      // this one server calculation (never from a client payload), while the
      // original backend names remain in the same object for the receipt, KOT
      // and Partner cash stream. `unitPrice` is the all-in catalogue price,
      // identical to the value the pricing engine used for `foodSubtotal`.
      const customerLines = lines.map((line, index) => {
        // Same key the pricing engine used for the authoritative price.
        const productKey = String(line.productId || line.id || "");
        const product = products.get(productKey);
        return {
          lineId: `line_cash_${input.orderId}_${index + 1}`,
          id: productKey,
          productId: productKey,
          storeId: resolvedStoreId ?? branchId,
          name: line.name,
          unitPrice: product
            ? applyCatalogBasePrice(line, Number(product.price), product.customizations)
            : Number(line.price) || 0,
          price: Number(line.price) || 0,
          quantity: line.quantity,
          modifiers: line.modifiers ?? [],
          ...(line.notes ? { notes: line.notes } : {}),
          availability: "available",
          ...(line.customizations ? { customizations: line.customizations } : {}),
        };
      });
      const customerTotals = {
        ...totals,
        subtotal: totals.foodSubtotal,
        itemDiscount: 0,
        promoDiscount: totals.discount,
        taxes: totals.gst,
        gstRate: GST_RATE,
        packingFee: totals.packagingFee,
        currency: "INR",
      };

      // 6. The customer agreed to a bill; if the menu moved, refuse and hand
      // back the server's number instead of charging a different one.
      // The zero-due lane never places an order with money due, even if a
      // stale client has already recalculated and sent the new positive total.
      const cashDuePaise = totals.split.totalAmountPaise;
      if (cashDuePaise !== input.expectedTotalPaise || (input.zeroDueOnly && cashDuePaise !== 0)) {
        throw new CashOrderError(
          409,
          "PRICE_CHANGED",
          "The order price changed; please reconfirm.",
          totals
        );
      }

      // Ordinary cash still requires COD approval, even if nothing is due.
      // Only the explicitly zero-only lane can skip that tender check.
      if (!input.zeroDueOnly) {
        try {
          assertCashOnDeliveryAllowed(config.cashOnDelivery, cashDuePaise, input.orderType);
        } catch (err: any) {
          throw new CashOrderError(
            typeof err?.statusCode === "number" ? err.statusCode : 409,
            typeof err?.code === "string" ? err.code : "COD_UNAVAILABLE",
            err?.message || "Cash on delivery is not available for this order."
          );
        }
      }

      // 7. Coupon redemption + BOTH counters are committed INSIDE this same
      // transaction (M3) — there is no cash payment callback that could be lost
      // after the order write. `commitNow` writes a committed redemption, bumps
      // the global and per-customer counters and settles the durable obligation
      // together with the order doc. Two cash checkouts of the last slot still
      // conflict on the stats doc. An ineligible coupon throws its typed 400/409
      // here, before any write and before any order exists.
      if (couponCode) {
        try {
          await reserveCouponInTx(tx, {
            code: couponCode,
            orderId: input.orderId,
            customerId: actorUid,
            branchId,
            foodSubtotal: totals.foodSubtotal,
            expectedDiscount: totals.discount,
            paymentIntentId: input.orderId,
            commitNow: true,
          });
        } catch (err: any) {
          if (isCouponRefusal(err)) {
            throw new CashOrderError(err.statusCode, err.code, err.message);
          }
          throw err;
        }
      }
      if (input.orderType === "delivery" && quoteId) {
        tx.set(
          db.collection(DELIVERY_FEE_QUOTES).doc(quoteId),
          {
            usedByOrderId: input.orderId,
            usedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      const paymentLabel =
        input.orderType === "delivery" ? "Cash on Delivery" : "Pay at Store";
      const placedAtMs = Date.now();
      const estimatedAt = checkoutEstimatedAt(storeData, input.orderType);
      const receipt: CashOrderReceipt = {
        orderId: input.orderId,
        replayed: false,
        paymentMethod: "cod",
        paymentChannel: "cash",
        // One canonical numeric settlement key on every money path.
        settlementEffectiveAtMs: placedAtMs,
        settlementCaptureState: "confirmed",
        settlementCaptureUnresolved: false,
        cashDuePaise,
        ...(estimatedAt ? { estimatedAt } : {}),
        totals,
        status: placed,
      };
      const timestamp = FieldValue.serverTimestamp();
      // The customer service keys its history map on the body `id` and
      // quarantines docs without an ISO `placedAt` string. The paid path writes
      // both at create; cash must have the same customer-readable shape or a
      // valid order is invisible in Orders and Track.
      const placedAtIso = new Date(placedAtMs).toISOString();
      const storeId = resolvedStoreId;
      // An API caller may omit the display snapshot (the app's own cash path
      // sends one). Derive it from the same store doc that supplied the pricing
      // branch, so the confirmation screen has a real outlet to render.
      // Display fields may come from the client snapshot, but the identity
      // fields are forced to the resolved store doc / linked branch above, so
      // a forged display `id`/`partnerBranchId` can never be read back as the
      // canonical outlet.
      const clientStore = (input.store && typeof input.store === "object"
        ? input.store
        : {}) as Record<string, any>;
      // The pickup pin/contact are AUTHORITY, not display: a client-chosen
      // lat/lng made dispatch book the rider to an attacker-supplied pickup.
      // Only keys the server does not derive may pass through.
      const {
        // The pickup PIN is authority, never display: a client-chosen lat/lng
        // made dispatch book the rider to an attacker-supplied pickup. Other
        // display fields may fall back to the client only when the server
        // store document lacks them (server values win below).
        lat: _clientLat,
        lng: _clientLng,
        ...clientStoreDisplay
      } = clientStore;
      const storeSnapshot: Record<string, unknown> | undefined =
        storeData && storeId
          ? {
              ...clientStoreDisplay,
              ...(typeof storeData.name === "string" ? { name: storeData.name } : {}),
              ...(typeof storeData.address === "string" ? { address: storeData.address } : {}),
              ...(typeof storeData.area === "string" ? { area: storeData.area } : {}),
              ...(typeof storeData.city === "string" ? { city: storeData.city } : {}),
              ...(typeof storeData.phone === "string" ? { phone: storeData.phone } : {}),
              ...(typeof storeData.lat === "number" ? { lat: storeData.lat } : {}),
              ...(typeof storeData.lng === "number" ? { lng: storeData.lng } : {}),
              // Identity forced AFTER the client display spread so a forged id
              // can never win, without duplicating the object keys.
              id: storeId,
              partnerBranchId: branchId,
            }
          : undefined;

      // Claim the reserved code in the SAME commit as the order. A crash before
      // the commit leaks one candidate (never a wrong code); the retry finds its
      // own reservation and reuses it.
      shortCodePlan.reserve();
      // KOT DURABILITY: this doc is born server-authorised for an immediate
      // KOT (below it writes `paymentChannel: "cash"` + `payment.method:
      // "cod"` + PLACED — exactly `orderPush.isServerAuthorisedCashOrder`),
      // so stamp the durable `pending_retry` queue in the SAME commit. The
      // on-create trigger's inline push stays the fast path; if the bridge
      // is disabled (thrown before any write), the process dies, or the push
      // claim fails, the retry worker still sees this order. Walk-ins are
      // NOT stamped here — `createWalkIn` is a different module and a
      // walk-in/cash KOT must not print (or queue) before staff acceptance.
      const kotQueueFields = posSyncQueueFields({
        paymentChannel: "cash",
        payment: { method: "cod" },
        status: placed,
      });
      tx.create(orderRef, {
        // Ownership — both fields, exactly as the customer create rule requires.
        customerId: actorUid,
        userId: actorUid,
        // Identity mirrors the paid path: Firestore ref id in the BODY, so the
        // customer list/track can key it without guessing from the ref.
        id: input.orderId,
        orderId: input.orderId,
        branchId,
        ...(storeId ? { storeId } : {}),
        shortCode: shortCodePlan.code,
        // Fulfillment (canonical + the legacy aliases the KOT builder reads).
        orderType: input.orderType,
        fulfillment: input.orderType,
        fulfillmentType: input.orderType,
        // Display snapshots (never money).
        ...(storeSnapshot ? { store: storeSnapshot } : {}),
        ...(address ? { address } : {}),
        ...(address ? { deliveryAddress: address } : {}),
        ...(input.customerName ? { customerName: input.customerName } : {}),
        ...(input.customerPhone ? { customerPhone: input.customerPhone } : {}),
        items: customerLines,
        // F1 (session 20261129): the client's `promo` object is display-only and
        // was stored verbatim while the online path already builds the snapshot
        // from its own coupon + totals. A forged `discount` there reached the
        // receipt and the partner bill print, which fall back to
        // `order.promo.discount`. The server's numbers are the only ones stored.
        ...(couponCode
          ? { promo: { code: couponCode, discount: totals.discount } }
          : {}),
        // Stamp the code the SERVER priced with, as the online path does, so
        // the KOT, receipt, cancel release and support trail agree.
        ...(couponCode ? { couponCode } : {}),
        tipAmount: input.tipAmount ?? 0,
        loyaltyPointsRedeemed: 0,
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.fulfillmentInstructions
          ? { fulfillmentInstructions: input.fulfillmentInstructions }
          : {}),
        ...(input.tableNumber ? { tableNumber: input.tableNumber } : {}),
        // Owner decision 2026-11-25 #3: OFF unless the customer explicitly said
        // yes, with a server-stamped consent time. Never inferred from absence.
        ...whatsappConsentFields(input.whatsappOptIn),
        ...(estimatedAt ? { estimatedAt } : {}),
        ...(quoteId ? { deliveryQuoteId: quoteId } : {}),
        // Server-owned state.
        status: placed,
        paymentMethod: "cod",
        paymentStatus: "pending",
        payment: { method: "cod", label: paymentLabel, status: "pending" },
        // THE marker. Only this module writes it, and every cash-aware reader
        // (KOT-on-create, delivery OTP, Partner cash stream) keys on it.
        paymentChannel: "cash",
        // Durable KOT queue (see kotQueueFields above): visible to the
        // retry worker from the first commit, before any inline push.
        ...kotQueueFields,
        // cycle 9c: the canonical settlement key belongs on the ORDER DOC,
        // not only inside `cashReceipt` (settlementMath queries this field).
        settlementEffectiveAtMs: placedAtMs,
        settlementCaptureState: "confirmed",
        settlementCaptureUnresolved: false,
        cashDuePaise,
        cashOnDelivery: {
          maxOrderValuePaise: config.cashOnDelivery?.maxOrderValuePaise ?? null,
          // Snapshot for dispatch: an unready provider must never book COD,
          // even if the branch config changed after checkout.
          ...(config.cashOnDelivery?.courierCod
            ? {
                courierCod: {
                  enabled: config.cashOnDelivery.courierCod.enabled,
                  providers: { ...config.cashOnDelivery.courierCod.providers },
                },
              }
            : {}),
        },
        pricing: customerTotals,
        totals: customerTotals,
        // Flat mirrors the Partner lists/reports read without normalising.
        subtotal: totals.foodSubtotal,
        tax: totals.gst,
        deliveryFee: totals.deliveryFee,
        total: totals.grandTotal,
        cashRequestHash: requestHash,
        cashReceipt: receipt,
        createdAt: timestamp,
        updatedAt: timestamp,
        placedAt: placedAtIso,
      });

      // The idempotency marker carries `createdAt` (a Firestore Timestamp, not
      // a number) so the 30-day retention sweep can reap it; the replay window
      // itself is unchanged and still 30 days from this stamp.
      if (attemptRef) tx.create(attemptRef, {actorUid, requestHash, orderId: input.orderId, receipt, createdAt:timestamp});
      return receipt;
    });
  } catch (error: unknown) {
    if (error instanceof CashOrderError) throw error;
    if (error instanceof AgeGateError) {
      throw new CashOrderError(error.statusCode, error.code, error.message);
    }
    const statusCode = Number((error as any)?.statusCode);
    const code = String((error as any)?.code || "");
    if (Number.isFinite(statusCode) && statusCode >= 400 && statusCode < 500 && code) {
      // A pricing/quote refusal carries its own typed code + message.
      throw new CashOrderError(statusCode, code, (error as any)?.message || "Cash order refused.");
    }
    if (isTransientDatastoreError(error)) {
      throw new CashOrderError(503, "CASH_ORDER_UNAVAILABLE", "Cash ordering is temporarily unavailable.");
    }
    throw error;
  }
  return receipt;
}
