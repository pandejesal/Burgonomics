import { createHash } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";
import { db } from "../../core/firebase";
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
} from "../payments/outletStatus";
import { staffCloseOverrideInForce } from "../stores/storeStatus";
import { resolveStoreOutletIds } from "../stores/privateOutletIds";
import {
  dedupeDocIds,
  getAllInTx,
  snapshotsById,
} from "../../core/utils/firestoreBatchReads";
import { checkoutEstimatedAt } from "./checkoutEta";
import {
  DELIVERY_FEE_QUOTES,
  assertDeliveryQuoteBindable,
  releaseBoundDeliveryQuote,
} from "../payments/deliveryQuotes";
import {
  evaluateCoupon,
  isCouponRefusal,
  normalizeCoupon,
} from "../coupons/couponAuthority";
import { branchConfigFromDoc } from "./createCashOrder";
import { isUnpaidCancelSafeToMarkFailed } from "./paymentGate";
import { planShortCodeReservation } from "./shortCode";
import { whatsappConsentFields } from "../notifications/whatsappConsent";
import { isOrderOwnedByCanonicalUid } from "./orderOwnership";
import { AgeGateError, assertCustomerAgeAllowed } from "../auth/ageGate";
import { petpoojaCatalogMappingGap } from "../products/petpoojaMapping";
import { isTransientDatastoreError } from "../../core/utils/firestoreErrors";

/**
 * Server-owned online order draft. The client sends only catalogue selections
 * and references; identity, outlet state, address, quote, coupon and every
 * rupee are resolved in this transaction. No client may birth an order doc.
 */
const documentId = z.string().trim().min(1).max(128).refine((value) => !value.includes("/") && value !== "." && value !== "..");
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
const itemSchema = z.object({
  productId: documentId,
  quantity: z.number().int().min(1).max(99),
  customizations: z.array(optionSchema).max(20).optional(),
  modifiers: z.array(optionSchema).max(20).optional(),
  notes: z.string().trim().max(240).optional(),
}).strict();

export const createOnlineDraftSchema = z.object({
  orderId: documentId,
  attemptId: documentId,
  storeId: documentId,
  branchId: documentId.optional(),
  orderType: z.enum(["delivery", "takeaway", "dinein"]),
  items: z.array(itemSchema).min(1).max(100),
  deliveryQuoteId: z.string().trim().min(8).max(128).optional(),
  addressId: documentId.optional(),
  couponCode: z.string().trim().max(64).optional(),
  tipAmount: z.number().finite().min(0).max(100000).optional(),
  notes: z.string().trim().max(1000).optional(),
  fulfillmentInstructions: z.string().trim().max(500).optional(),
  tableNumber: z.string().trim().max(64).optional(),
  whatsappOptIn: z.boolean().optional(),
}).strict();

export type CreateOnlineDraftRequest = z.infer<typeof createOnlineDraftSchema>;

const retireOnlineDraftSchema = z.object({
  operation: z.literal("retire"),
  orderId: documentId,
  attemptId: documentId,
}).strict();

export const onlineDraftRouteSchema = z.union([createOnlineDraftSchema, retireOnlineDraftSchema]);

export interface OnlineDraftReceipt {
  orderId: string;
  attemptId: string;
  replayed: boolean;
  amountPaise: number;
  estimatedAt?: string;
  totals: PricingBreakdown;
  status: { code: "PLACED"; label: "Order placed"; kind: "upcoming"; terminal: false };
}

export class OnlineDraftError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
  }
}

const placed = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false } as const;
/** Recursively sorts map keys so Firestore's read-time key order cannot change the hash. */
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
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
// Hashes written before canonicalisation existed: accepted so an in-flight
// draft created seconds before this deploy is not falsely rejected.
const legacyDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function onlineDraftBindingPayload(order: any): Record<string, unknown> {
  return {
    customerId: order?.customerId ?? null,
    userId: order?.userId ?? null,
    orderId: order?.orderId ?? null,
    branchId: order?.branchId ?? null,
    storeId: order?.storeId ?? null,
    orderType: order?.orderType ?? null,
    fulfillment: order?.fulfillment ?? null,
    fulfillmentType: order?.fulfillmentType ?? null,
    items: (order?.items ?? []).map((item: any) => ({
      lineId: item?.lineId ?? null,
      id: item?.id ?? null,
      productId: item?.productId ?? null,
      storeId: item?.storeId ?? null,
      name: item?.name ?? null,
      unitPrice: item?.unitPrice ?? null,
      price: item?.price ?? null,
      quantity: item?.quantity ?? null,
      customizations: item?.customizations ?? null,
      modifiers: item?.modifiers ?? null,
      notes: item?.notes ?? null,
    })),
    couponCode: order?.couponCode ?? null,
    tipAmount: order?.tipAmount ?? null,
    deliveryQuoteId: order?.deliveryQuoteId ?? null,
    tableNumber: order?.tableNumber ?? null,
    address: order?.address ?? null,
    deliveryAddress: order?.deliveryAddress ?? null,
    notes: order?.notes ?? null,
    fulfillmentInstructions: order?.fulfillmentInstructions ?? null,
  };
}

/** Identity of the immutable basket/context, excluding later server payment stamps. */
export function onlineDraftBindingHash(order: any): string {
  return digest(onlineDraftBindingPayload(order));
}

function legacyOnlineDraftBindingHash(order: any): string {
  return legacyDigest(onlineDraftBindingPayload(order));
}

/** Fail closed before any gateway call: only an intact server draft is payable. */
export function assertServerOnlineDraft(order: any, orderId: string, customerId: string): void {
  const proof = order?.onlineDraft;
  const invalid = () => {
    const error: any = new Error("This order was not created by the server checkout draft path.");
    error.statusCode = 409;
    error.code = "ORDER_DRAFT_INVALID";
    throw error;
  };
  if (!proof || proof.version !== 1 || proof.source !== "server_online_draft") invalid();
  if (proof.orderId !== orderId || proof.customerId !== customerId || order.customerId !== customerId || order.userId !== customerId) invalid();
  if (typeof proof.attemptId !== "string" || !proof.attemptId || typeof proof.requestHash !== "string") invalid();
  if (
    onlineDraftBindingHash(order) !== proof.requestHash &&
    legacyOnlineDraftBindingHash(order) !== proof.requestHash
  ) invalid();
  const pendingStates = new Set(["pending", "failed"]);
  if (order.paymentChannel !== undefined || order.paymentMethod !== "online" ||
      !pendingStates.has(String(order.paymentStatus)) || order.payment?.method !== "online" ||
      !pendingStates.has(String(order.payment?.status))) invalid();
  if (order.status?.code !== "PLACED" || order.status?.terminal === true) invalid();
  if (order.orderType === "delivery" && typeof order.deliveryQuoteId !== "string") invalid();
}

function legacyRequestHash(input: CreateOnlineDraftRequest, actorUid: string): string {
  const { notes: _notes, fulfillmentInstructions: _instructions, whatsappOptIn: _optIn, ...identity } = input;
  return digest({ actorUid, ...identity, items: identity.items.map(({ notes: _lineNote, ...item }) => item) });
}

function requestHash(input: CreateOnlineDraftRequest, actorUid: string): string {
  // Free text and display opt-in are not checkout identity: the durable client
  // replay record intentionally omits them, so a second tab/reload must still
  // converge on the same attempt. The draft binding hash remains stricter.
  const { notes: _notes, fulfillmentInstructions: _instructions, whatsappOptIn: _optIn, ...identity } = input;
  // Semantically-empty optionals are not identity either: the client sends
  // tipAmount only sometimes (the durable replay record spreads it when it is
  // a number, the live service omits a zero tip), and a coupon code is
  // case-insensitive (storage/lookup are upper-case). Without this, the same
  // attempt retried in the other shape 409s as IDEMPOTENCY_CONFLICT instead
  // of replaying. A non-zero tip stays in the hash (legacy tipped drafts).
  if (identity.tipAmount === 0) delete identity.tipAmount;
  if (identity.couponCode !== undefined) {
    const code = identity.couponCode.trim().toUpperCase();
    if (code) identity.couponCode = code;
    else delete identity.couponCode;
  }
  return digest({ actorUid, ...identity, items: identity.items.map(({ notes: _lineNote, ...item }) => item) });
}

async function validateAndLoadOrderProducts(
  tx: any,
  args: {
    items: CreateOnlineDraftRequest["items"];
    branchId: string;
    linkedRestId: string | null | undefined;
  }
): Promise<{ products: Map<string, SnapshotProduct>; lines: PricingLineItem[] }> {
  const { items, branchId, linkedRestId } = args;
  const products = new Map<string, SnapshotProduct>();
  const lines: PricingLineItem[] = [];
  // Batched, deduped cart read — one round trip for the whole basket
  // instead of one per line. Reads still precede every write.
  const productIds = dedupeDocIds(items.map((item) => item.productId));
  const productSnapshots = await getAllInTx(
    tx,
    productIds.map((productId) => db.collection("products").doc(productId))
  );
  const productsById = snapshotsById(productIds, productSnapshots);
  for (const item of items) {
    const snapshot = productsById.get(item.productId);
    const product = snapshot?.data();
    if (
      !snapshot?.exists ||
      !product ||
      product.branchId !== branchId ||
      product.inStock !== true ||
      // Availability is a triplet (stockVersionTrigger.PRODUCT_STOCK_FIELDS):
      // Partner ANDs inStock/isAvailable/available, and a staff 86 can be
      // recorded in a sibling flag alone (`inStock:true, isAvailable:false`).
      // Checking inStock alone would sell a marked-sold-out item.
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
      throw new OnlineDraftError(409, "ITEM_UNAVAILABLE", "An item is unavailable or cannot be verified.");
    }
    const mappingGap = petpoojaCatalogMappingGap({
      productId: item.productId,
      product,
      branchId,
      linkedRestId,
    });
    if (mappingGap) {
      throw new OnlineDraftError(
        409,
        "ITEM_UNAVAILABLE",
        "An item in your cart can't be sent to the kitchen right now. Please remove it and try again."
      );
    }
    products.set(item.productId, {
      price: product.price,
      inStock: true,
      delistedFromPos: false,
      ghostRetired: false,
      deleted: false,
      customizations: product.customizations,
    });
    lines.push({
      id: item.productId,
      productId: item.productId,
      name: product.name,
      price: product.price,
      quantity: item.quantity,
      ...(item.customizations ? { customizations: item.customizations as any } : {}),
      ...(item.modifiers ? { modifiers: item.modifiers as any } : {}),
      ...(item.notes ? { notes: item.notes } : {}),
    });
  }
  return { products, lines };
}

function buildCustomerLines(
  orderId: string,
  resolvedStoreId: string,
  lines: PricingLineItem[],
  products: Map<string, SnapshotProduct>
) {
  return lines.map((line, index) => {
    const product = products.get(String(line.productId || line.id));
    return {
      lineId: `line_online_${orderId}_${index + 1}`,
      id: String(line.productId || line.id),
      productId: String(line.productId || line.id),
      storeId: resolvedStoreId,
      name: line.name,
      unitPrice: product
        ? applyCatalogBasePrice(line, Number(product.price), product.customizations)
        : Number(line.price) || 0,
      price: Number(line.price) || 0,
      quantity: line.quantity,
      modifiers: line.modifiers ?? [],
      availability: "available",
      ...(line.customizations ? { customizations: line.customizations } : {}),
      ...((line as any).notes ? { notes: (line as any).notes } : {}),
    };
  });
}

const draftAttemptRef = (uid: string, attemptId: string) =>
  db.collection("online_checkout_attempts").doc(digest([uid, attemptId]));

/**
 * A courier quote is short-lived (the provider TTL, ~10 minutes by default)
 * while the draft and its attempt are not. When the quote expires, the
 * documented recovery is to fetch a fresh one and retry the SAME draft. That
 * retry used to answer 409 IDEMPOTENCY_CONFLICT because the quote id is part
 * of the attempt fingerprint, so the only way out was retire-and-rebuild.
 *
 * This rebinds a fresh quote to an existing, still-unpaid draft when (and only
 * when) the retry differs from the fingerprinted request by the quote id
 * alone: the fingerprint is re-derived with the draft's stored quote id put
 * back, and must match BOTH the attempt and the order. The fresh quote is then
 * validated with the same server-side binding rules payment applies (owner,
 * branch, drop pin, expiry, single use) before it is claimed.
 *
 * The draft is re-priced with the rebound quote's fee in the same transaction,
 * so its stored receipt, pricing mirrors and returned receipt already quote
 * the amount `createPaymentOrder` charges. Returns null when this is not a
 * quote-only retry; the caller keeps its 409.
 */
async function rebindFreshDeliveryQuote(
  tx: any,
  args: {
    input: CreateOnlineDraftRequest;
    actorUid: string;
    attempt: any;
    order: any | null;
  }
): Promise<OnlineDraftReceipt | null> {
  const { input, actorUid, attempt, order } = args;
  const freshQuoteId = input.deliveryQuoteId;
  const boundQuoteId = typeof order?.deliveryQuoteId === "string" ? order.deliveryQuoteId : "";
  if (
    !order ||
    !freshQuoteId ||
    !boundQuoteId ||
    freshQuoteId === boundQuoteId ||
    order.orderType !== "delivery" ||
    input.orderType !== "delivery" ||
    order.onlineDraft?.attemptId !== input.attemptId ||
    attempt?.receipt?.orderId !== input.orderId
  ) {
    return null;
  }
  // Only-quote proof: the same request with the draft's quote put back must be
  // exactly what the attempt and the order were fingerprinted with. A changed
  // basket, address, branch, coupon or order type never matches and stays 409.
  const original = { ...input, deliveryQuoteId: boundQuoteId };
  const originalHashes = [requestHash(original, actorUid), legacyRequestHash(original, actorUid)];
  if (
    !originalHashes.includes(attempt.requestHash) ||
    !originalHashes.includes(order.checkoutFingerprint)
  ) {
    return null;
  }
  // The order must still be an intact server draft (owner, binding hash,
  // pending payment, PLACED) before its quote is allowed to move.
  assertServerOnlineDraft(order, input.orderId, actorUid);
  // A payment that already started owns this draft: rebinding underneath a
  // live gateway intent would strand it. Same fence as the retire path, and a
  // missing `paymentStarted` is deliberately NOT proof that no payment exists.
  if (
    order.onlineDraft.paymentStarted !== false ||
    order.couponIntentId ||
    order.razorpayOrderId ||
    order.payment?.razorpayOrderId
  ) {
    throw new OnlineDraftError(
      409,
      "DRAFT_PAYMENT_IN_PROGRESS",
      "Finish the previous online payment before starting another checkout."
    );
  }

  const quoteRef = db.collection(DELIVERY_FEE_QUOTES).doc(freshQuoteId);
  const quoteSnap = await tx.get(quoteRef);
  const branchId = String(order.branchId || "");
  const boundQuote = assertDeliveryQuoteBindable({
    quote: quoteSnap.exists ? quoteSnap.data() : null,
    orderId: input.orderId,
    uid: actorUid,
    branchId,
    // The draft's frozen drop pin, never the address collection's current one.
    dropLat: order.deliveryAddress?.lat ?? order.address?.lat,
    dropLng: order.deliveryAddress?.lng ?? order.address?.lng,
  });

  // Re-price with the fresh quote's fee using the SAME storefront-open gate,
  // product validation, engine and branch/coupon inputs as the normal draft
  // path, so the draft receipt and stored line items stay consistent with what
  // `createPaymentOrder` charges for `freshQuoteId`.
  // All tx reads MUST finish before `releaseBoundDeliveryQuote` (its tx.set is
  // the first write; Firestore forbids reads after a write).
  const storeLookupId =
    typeof order.storeId === "string" && order.storeId ? order.storeId : input.storeId;
  let storeData: Record<string, any> | null = null;
  let resolvedStoreId = storeLookupId;
  for (const collection of ["stores", "admin_stores"] as const) {
    const snapshot = await tx.get(db.collection(collection).doc(storeLookupId));
    if (snapshot.exists) {
      storeData = snapshot.data() || {};
      resolvedStoreId =
        typeof snapshot.id === "string" && snapshot.id ? snapshot.id : storeLookupId;
      break;
    }
  }
  if (!storeData) {
    throw new OnlineDraftError(409, "STORE_NOT_LINKED", "This outlet isn't taking orders yet.");
  }
  const { branchId: linkedBranch, restId: linkedRestId } = await resolveStoreOutletIds(
    resolvedStoreId,
    storeData,
    tx
  );
  if (!linkedBranch || linkedBranch !== branchId) {
    throw new OnlineDraftError(409, "STORE_NOT_LINKED", "This outlet isn't linked to that branch.");
  }
  assertStorefrontOpenAndMatching(
    { ...storeData, id: resolvedStoreId },
    resolvedStoreId,
    branchId,
    linkedBranch
  );
  const branchSnap = await tx.get(db.collection("branches").doc(branchId));
  if (!branchSnap.exists) throw new OnlineDraftError(503, "BRANCH_UNAVAILABLE", "Branch configuration is unavailable.");
  const branch = branchSnap.data() || {};
  if (staffCloseOverrideInForce(storeData, branch)) {
    throw new OnlineDraftError(409, STORE_CLOSED, "This outlet is closed right now.");
  }
  const branchConfig = branchConfigFromDoc(branch, branchId);
  const { products, lines } = await validateAndLoadOrderProducts(tx, {
    items: input.items,
    branchId,
    linkedRestId,
  });
  const customerLines = buildCustomerLines(input.orderId, resolvedStoreId, lines, products);
  const couponCode = order.couponCode ? String(order.couponCode).trim().toUpperCase() : undefined;
  let coupon: any = null;
  if (couponCode) {
    const couponSnap = await tx.get(db.collection("coupons").doc(couponCode));
    coupon = couponSnap.exists ? couponSnap.data() : null;
  }

  // Read the old claim before the first write (release reads the quote doc).
  await releaseBoundDeliveryQuote(input.orderId, boundQuoteId, tx as any);

  const { packagingUsedFallback: _fallback, ...totals } = computeSnapshotPricing({
    items: lines,
    products,
    branchConfig,
    branchId,
    orderType: "delivery",
    ...(couponCode ? { coupon, customerId: actorUid } : {}),
    serverDeliveryFee: boundQuote.fee,
    ...(boundQuote.freeDeliveryThresholdPaise !== undefined
      ? { freeDeliveryThresholdPaise: boundQuote.freeDeliveryThresholdPaise }
      : {}),
  });
  if (couponCode) {
    const evaluation = evaluateCoupon(normalizeCoupon(couponCode, coupon), {
      foodSubtotal: totals.foodSubtotal, branchId, nowMs: Date.now(), customerId: actorUid,
    });
    if (!evaluation.eligible) throw new OnlineDraftError(400, evaluation.reason, evaluation.message);
  }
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
  const updatedOrder = {
    ...order,
    items: customerLines,
    deliveryQuoteId: freshQuoteId,
    pricing: customerTotals,
  };
  const storedReceipt = receiptOf(updatedOrder, false);

  const timestamp = FieldValue.serverTimestamp();
  const reboundHash = requestHash(input, actorUid);
  tx.set(quoteRef, { usedByOrderId: input.orderId, usedAt: timestamp }, { merge: true });
  tx.update(db.collection("orders").doc(input.orderId), {
    items: customerLines,
    deliveryQuoteId: freshQuoteId,
    checkoutFingerprint: reboundHash,
    // Keep every stored money copy in step (same fields createPaymentOrder's
    // intent stamp refreshes via orderPricingFieldsOf + receipt refresh).
    pricing: customerTotals,
    totals: customerTotals,
    subtotal: totals.foodSubtotal,
    tax: totals.gst,
    deliveryFee: totals.deliveryFee,
    total: totals.grandTotal,
    ...(couponCode ? { promo: { code: couponCode, discount: totals.discount } } : {}),
    onlineDraftReceipt: storedReceipt,
    onlineDraft: {
      ...order.onlineDraft,
      requestHash: onlineDraftBindingHash(updatedOrder),
    },
    updatedAt: timestamp,
  });
  tx.set(draftAttemptRef(actorUid, input.attemptId), { requestHash: reboundHash, receipt: storedReceipt }, { merge: true });
  return { ...storedReceipt, replayed: true } as OnlineDraftReceipt;
}

const CLOSED_TERMINAL_DRAFT_CODES = new Set(["CANCELLED", "CANCELED", "EXPIRED"]);
const UNPAID_PAYMENT_STATES = new Set(["pending", "failed"]);

function draftStatusCode(order: any): string {
  const raw = typeof order?.status === "string" ? order.status : order?.status?.code;
  return String(raw ?? "").trim().toUpperCase();
}

/**
 * Server proof that closing/abandoning this draft cannot strand a capture, a
 * held authorization, a live verification or a parked reconciliation. Uses
 * the payment gate's own transactional predicates (`paymentGate.ts`): a bare
 * Razorpay ORDER id (or a failed attempt's `lastFailedPaymentId`) is not
 * capture proof, so a declined customer can close the draft and start fresh.
 */
function isDraftProvenUnpaidForClose(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (!UNPAID_PAYMENT_STATES.has(String(order.paymentStatus ?? "").trim().toLowerCase())) return false;
  if (order.payment?.status !== undefined &&
      !UNPAID_PAYMENT_STATES.has(String(order.payment?.status).trim().toLowerCase())) return false;
  if (order["payment.status"] !== undefined &&
      !UNPAID_PAYMENT_STATES.has(String(order["payment.status"]).trim().toLowerCase())) return false;
  return isUnpaidCancelSafeToMarkFailed(order);
}

/**
 * Fence delayed creates and terminalize only a positively never-payable draft.
 *
 * Closable without a new total:
 *  - a fresh never-payable draft (`paymentStarted === false`, still `pending`);
 *  - a draft whose payment the gateway reported `failed` (proven unpaid);
 *  - an order already in terminal CANCELLED/EXPIRED state (e.g. after the 30-min
 *    expiry sweep), which is fenced by attempt marker and never reused.
 * A PLACED draft with `paymentStarted` and `paymentStatus: "pending"` (no
 * gateway failure) stays fail-closed `DRAFT_PAYMENT_IN_PROGRESS`.
 */
export async function retireOnlineDraft(actorUid: string, raw: unknown) {
  if (!actorUid) throw new OnlineDraftError(401, "UNAUTHENTICATED", "Authentication required.");
  const parsed = retireOnlineDraftSchema.safeParse(raw);
  if (!parsed.success) throw new OnlineDraftError(400, "INVALID_INPUT", "Invalid checkout attempt.");
  const { orderId, attemptId } = parsed.data;
  const orderRef = db.collection("orders").doc(orderId);
  const attemptRef = draftAttemptRef(actorUid, attemptId);
  return db.runTransaction(async (tx) => {
    const stamp = FieldValue.serverTimestamp();
    const attempt = (await tx.get(attemptRef)).data();
    if (attempt?.actorUid === actorUid && attempt?.retiredOrderId === orderId) return { retired: true, orderId, attemptId };
    if (attempt && (attempt.actorUid !== actorUid || attempt.receipt?.orderId !== orderId)) {
      throw new OnlineDraftError(409, "IDEMPOTENCY_CONFLICT", "This checkout attempt belongs to a different order.");
    }
    const order = (await tx.get(orderRef)).data();
    if (order) {
      // Draft identity + ownership + attempt match only. `assertServerOnlineDraft`
      // additionally requires status PLACED and pending payment, which by design
      // rejects the closed/failed drafts this path exists to retire.
      const proof = order?.onlineDraft;
      if (
        !proof || proof.version !== 1 || proof.source !== "server_online_draft" ||
        proof.orderId !== orderId || proof.customerId !== actorUid ||
        !isOrderOwnedByCanonicalUid(order, actorUid)
      ) {
        throw new OnlineDraftError(409, "ORDER_DRAFT_INVALID", "This order was not created by the server checkout draft path.");
      }
      if (order.onlineDraft.attemptId !== attemptId) {
        throw new OnlineDraftError(409, "IDEMPOTENCY_CONFLICT", "This draft belongs to a different attempt.");
      }

      const statusCode = draftStatusCode(order);
      const alreadyClosedUnpaid = CLOSED_TERMINAL_DRAFT_CODES.has(statusCode) &&
        (order.status?.terminal !== false) &&
        isDraftProvenUnpaidForClose(order);
      if (alreadyClosedUnpaid) {
        // Already terminal (e.g. cancelled by the 30-min unpaid expiry sweep):
        // never rewrite its terminal status/cancellationReason, never reuse it.
        // Releasing our quote claim and fencing the attempt is all that remains.
        await releaseBoundDeliveryQuote(orderId, order.deliveryQuoteId, tx as any);
      } else if (statusCode === "PLACED" && order.status?.terminal !== true) {
        const failedUnpaid = order.paymentStatus === "failed" && isDraftProvenUnpaidForClose(order);
        const unstartedPending =
          order.onlineDraft.paymentStarted === false && order.paymentStatus === "pending" &&
          order.payment?.status === "pending" && !order.couponIntentId &&
          !order.razorpayOrderId && !order.payment?.razorpayOrderId &&
          isDraftProvenUnpaidForClose(order);
        if (!failedUnpaid && !unstartedPending) {
          throw new OnlineDraftError(409, "DRAFT_PAYMENT_IN_PROGRESS", "Finish the previous online payment before starting another checkout.");
        }
        // Same release path the expiry sweep reaches through its cancel
        // side-effects: only THIS order's claim is handed back. Cancelling the
        // internal order also fences `createPaymentOrder` (ORDER_TERMINAL); a
        // late capture on a CANCELLED order follows the existing late-capture
        // refund/park lane, and the coupon obligation worker settles the slot.
        await releaseBoundDeliveryQuote(orderId, order.deliveryQuoteId, tx as any);
        tx.update(orderRef, {
          status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
          cancellationReason: "checkout_draft_replaced",
          completedAt: stamp,
          updatedAt: stamp,
        });
      } else {
        // Paid, in-progress kitchen lifecycle, refunded or otherwise non-open:
        // never retire silently. Report invalid so a client with server proof
        // the payment is already settled/uncaptured can drop its stale local record.
        throw new OnlineDraftError(409, "ORDER_DRAFT_INVALID", "This order is no longer an open checkout draft.");
      }
    } else if (attempt?.receipt) {
      // A missing read does not disprove the previously recorded order.
      throw new OnlineDraftError(503, "DRAFT_UNAVAILABLE", "The original checkout draft is unavailable.");
    }
    // A retire marker can be created for an attempt that never had a receipt
    // row. Stamp `createdAt` then, but KEEP the original stamp when one exists
    // so retiring never restarts (or shortens) the 30-day replay window.
    // Retention only reaps markers whose createdAt is a real Firestore
    // Timestamp, so a marker without it would otherwise live forever.
    tx.set(
      attemptRef,
      {
        actorUid,
        retiredOrderId: orderId,
        ...(attempt?.createdAt ? {} : { createdAt: stamp }),
      },
      { merge: true }
    );
    return { retired: true, orderId, attemptId };
  });
}

function receiptOf(order: any, replayed: boolean): OnlineDraftReceipt {
  return {
    orderId: order.orderId,
    attemptId: order.onlineDraft.attemptId,
    replayed,
    amountPaise: Math.round(Number(order.pricing.grandTotal) * 100),
    ...(order.estimatedAt ? { estimatedAt: order.estimatedAt } : {}),
    totals: order.pricing,
    status: placed,
  };
}

export async function createOnlineDraft(actorUid: string, raw: unknown): Promise<OnlineDraftReceipt> {
  if (!actorUid) throw new OnlineDraftError(401, "UNAUTHENTICATED", "Authentication required.");
  const parsed = createOnlineDraftSchema.safeParse(raw);
  if (!parsed.success) throw new OnlineDraftError(400, "INVALID_INPUT", "Invalid online order draft.");
  const input = parsed.data;
  const hash = requestHash(input, actorUid);
  // Drafts written before hash normalisation replay under their original
  // fingerprint when the retry arrives in the identical shape; new drafts
  // are always written with the normalised hash.
  const legacyHash = legacyRequestHash(input, actorUid);
  const hashMatches = (stored: unknown) => stored === hash || stored === legacyHash;
  const orderRef = db.collection("orders").doc(input.orderId);
  const attemptRef = draftAttemptRef(actorUid, input.attemptId);
  const couponCode = input.couponCode?.trim().toUpperCase();

  try {
    return await db.runTransaction(async (tx) => {
      const attempt = (await tx.get(attemptRef)).data();
      if (attempt) {
        if (attempt.actorUid === actorUid && attempt.retiredOrderId === input.orderId) {
          throw new OnlineDraftError(409, "DRAFT_RETIRED", "This checkout attempt has been retired.");
        }
        const existing = await tx.get(orderRef);
        if (attempt.actorUid === actorUid && hashMatches(attempt.requestHash) && attempt.receipt) {
          if (!existing.exists) throw new OnlineDraftError(503, "DRAFT_UNAVAILABLE", "The original checkout draft is unavailable.");
          const order = existing.data();
          if (!hashMatches(order?.checkoutFingerprint)) {
            throw new OnlineDraftError(409, "IDEMPOTENCY_CONFLICT", "The original checkout context could not be verified.");
          }
          assertServerOnlineDraft(order, input.orderId, actorUid);
          return { ...attempt.receipt, replayed: true } as OnlineDraftReceipt;
        }
        if (attempt.actorUid !== actorUid || !attempt.receipt) {
          throw new OnlineDraftError(409, "IDEMPOTENCY_CONFLICT", "This checkout attempt already has a different draft.");
        }
        // The original courier quote may have expired: a retry that names a
        // fresh one rebinds it instead of forcing retire-and-rebuild.
        const rebound = await rebindFreshDeliveryQuote(tx, {
          input,
          actorUid,
          attempt,
          order: existing.exists ? existing.data() : null,
        });
        if (rebound) return rebound;
        throw new OnlineDraftError(409, "IDEMPOTENCY_CONFLICT", "This checkout attempt already has a different draft.");
      }

      const existing = await tx.get(orderRef);
      if (existing.exists) {
        const order = existing.data() || {};
        // Canonical ownership (same rule as customerCancel): `customerId`
        // owns, `userId` is only a legacy fallback while `customerId` is
        // ABSENT. A stale alias must never reach the draft replay below.
        if (!isOrderOwnedByCanonicalUid(order, actorUid)) {
          throw new OnlineDraftError(403, "ORDER_NOT_OWNED", "This order belongs to a different account.");
        }
        if (order.onlineDraft?.attemptId !== input.attemptId || !hashMatches(order.checkoutFingerprint) || !order.onlineDraftReceipt) {
          throw new OnlineDraftError(409, "IDEMPOTENCY_CONFLICT", "This order id was already used for a different checkout.");
        }
        assertServerOnlineDraft(order, input.orderId, actorUid);
        return { ...order.onlineDraftReceipt, replayed: true } as OnlineDraftReceipt;
      }

      // P2: a tip is never priced into this bill (totals come solely from
      // computeSnapshotPricing), so accepting one would persist a promised
      // tip nobody collects. Refuse it explicitly instead. This sits after
      // the replay checks so a retry of an already-created draft (whose
      // fingerprint includes tipAmount) can still recover it.
      if (input.tipAmount !== undefined && input.tipAmount > 0) {
        throw new OnlineDraftError(
          422,
          "TIP_UNSUPPORTED",
          "Tips cannot be added to an online order. Please remove the tip and retry."
        );
      }

      // P-74: fail-closed age gate where `dateOfBirth` exists on users/{uid}
      // or customers/{uid}. Still a read (no writes have run yet) and sits
      // after replay checks so retries of already-created drafts stay idempotent.
      await assertCustomerAgeAllowed(actorUid, tx);

      let storeData: Record<string, any> | null = null;
      // Canonical store identity comes from the resolved store doc's snapshot
      // id, never from a client-claimed identifier alone.
      let resolvedStoreId = input.storeId;
      for (const collection of ["stores", "admin_stores"] as const) {
        const snapshot = await tx.get(db.collection(collection).doc(input.storeId));
        if (snapshot.exists) {
          storeData = snapshot.data() || {};
          resolvedStoreId =
            typeof snapshot.id === "string" && snapshot.id ? snapshot.id : input.storeId;
          break;
        }
      }
      if (!storeData) throw new OnlineDraftError(409, "STORE_NOT_LINKED", "This outlet isn't taking orders yet.");
      const { branchId: linkedBranch, restId: linkedRestId } = await resolveStoreOutletIds(
        resolvedStoreId,
        storeData,
        tx
      );
      if (!linkedBranch) {
        throw new OnlineDraftError(409, "STORE_NOT_LINKED", "This outlet isn't linked to a branch.");
      }
      if (input.branchId && input.branchId !== linkedBranch) {
        throw new OnlineDraftError(409, "STORE_NOT_LINKED", "This outlet isn't linked to that branch.");
      }
      assertStorefrontOpenAndMatching(
        { ...storeData, id: resolvedStoreId },
        resolvedStoreId,
        input.branchId ?? null,
        linkedBranch
      );
      const branchId = linkedBranch;
      const branchSnap = await tx.get(db.collection("branches").doc(branchId));
      if (!branchSnap.exists) throw new OnlineDraftError(503, "BRANCH_UNAVAILABLE", "Branch configuration is unavailable.");
      const branch = branchSnap.data() || {};
      if (staffCloseOverrideInForce(storeData, branch)) throw new OnlineDraftError(409, STORE_CLOSED, "This outlet is closed right now.");
      const branchConfig = branchConfigFromDoc(branch, branchId);

      const { products, lines } = await validateAndLoadOrderProducts(tx, {
        items: input.items,
        branchId,
        linkedRestId,
      });

      let address: Record<string, any> | undefined;
      let serverDeliveryFee: number | undefined;
      let freeDeliveryThresholdPaise: number | undefined;
      if (input.orderType === "delivery") {
        if (!input.addressId) throw new OnlineDraftError(422, "ADDRESS_REQUIRED", "Select a saved delivery address.");
        const addressSnap = await tx.get(db.collection("users").doc(actorUid).collection("addresses").doc(input.addressId));
        const savedAddress = addressSnap.data();
        if (!savedAddress || !Number.isFinite(savedAddress.lat) || !Number.isFinite(savedAddress.lng)) {
          throw new OnlineDraftError(422, "ADDRESS_REQUIRED", "Select a saved delivery address.");
        }
        address = savedAddress;
        if (!input.deliveryQuoteId) throw new OnlineDraftError(409, "DELIVERY_QUOTE_REQUIRED", "A delivery checkout needs a delivery price.");
        const quote = await tx.get(db.collection(DELIVERY_FEE_QUOTES).doc(input.deliveryQuoteId));
        const boundQuote = assertDeliveryQuoteBindable({
          quote: quote.exists ? quote.data() : null,
          orderId: input.orderId,
          uid: actorUid,
          branchId,
          dropLat: savedAddress.lat,
          dropLng: savedAddress.lng,
        });
        serverDeliveryFee = boundQuote.fee;
        // The outlet's threshold travels with the quote the server just bound,
        // so the draft total uses the same rule the payment will. Absent on a
        // legacy quote: the engine keeps its documented Rs.300 default.
        freeDeliveryThresholdPaise = boundQuote.freeDeliveryThresholdPaise;
      } else {
        if (input.addressId) throw new OnlineDraftError(422, "ADDRESS_UNSUPPORTED", "A delivery address is only valid for delivery.");
        if (input.deliveryQuoteId) throw new OnlineDraftError(422, "DELIVERY_QUOTE_UNSUPPORTED", "A delivery quote is only valid for delivery.");
        if (input.orderType === "dinein" && !input.tableNumber) throw new OnlineDraftError(422, "TABLE_REQUIRED", "A dine-in draft needs a table number.");
      }

      let coupon: any = null;
      if (couponCode) {
        const couponSnap = await tx.get(db.collection("coupons").doc(couponCode));
        coupon = couponSnap.exists ? couponSnap.data() : null;
      }
      // A2 #4: server-derived, uniquely reserved display code. Planned here (a
      // read) and claimed with the order create below, because Firestore forbids
      // a read after the first write.
      const shortCodePlan = await planShortCodeReservation(tx, input.orderId, { branchId });
      const { packagingUsedFallback: _fallback, ...totals } = computeSnapshotPricing({
        items: lines,
        products,
        branchConfig,
        branchId,
        orderType: input.orderType,
        ...(couponCode ? { coupon, customerId: actorUid } : {}),
        ...(serverDeliveryFee !== undefined ? { serverDeliveryFee } : {}),
        ...(freeDeliveryThresholdPaise !== undefined ? { freeDeliveryThresholdPaise } : {}),
      });
      if (couponCode) {
        const evaluation = evaluateCoupon(normalizeCoupon(couponCode, coupon), {
          foodSubtotal: totals.foodSubtotal, branchId, nowMs: Date.now(), customerId: actorUid,
        });
        if (!evaluation.eligible) throw new OnlineDraftError(400, evaluation.reason, evaluation.message);
      }

      const customerLines = buildCustomerLines(input.orderId, resolvedStoreId, lines, products);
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
      const estimatedAt = checkoutEstimatedAt(storeData, input.orderType);
      const timestamp = FieldValue.serverTimestamp();
      const order: Record<string, any> = {
        id: input.orderId, orderId: input.orderId, customerId: actorUid, userId: actorUid,
        branchId, storeId: resolvedStoreId, shortCode: shortCodePlan.code,
        orderType: input.orderType, fulfillment: input.orderType, fulfillmentType: input.orderType,
        store: {
          id: resolvedStoreId,
          ...(typeof storeData.name === "string" ? { name: storeData.name } : {}),
          ...(typeof storeData.address === "string" ? { address: storeData.address } : {}),
          ...(typeof storeData.area === "string" ? { area: storeData.area } : {}),
          ...(typeof storeData.city === "string" ? { city: storeData.city } : {}),
          ...(typeof storeData.phone === "string" ? { phone: storeData.phone } : {}),
          ...(typeof storeData.etaMinutes === "number" ? { etaMinutes: storeData.etaMinutes } : {}),
          ...(typeof storeData.pickupEtaMinutes === "number" ? { pickupEtaMinutes: storeData.pickupEtaMinutes } : {}),
          ...(typeof storeData.lat === "number" ? { lat: storeData.lat } : {}),
          ...(typeof storeData.lng === "number" ? { lng: storeData.lng } : {}),
          partnerBranchId: branchId,
        },
        ...(address ? { address, deliveryAddress: address } : {}),
        items: customerLines,
        ...(couponCode ? { couponCode, promo: { code: couponCode, discount: totals.discount } } : {}),
        tipAmount: input.tipAmount ?? 0,
        loyaltyPointsRedeemed: 0,
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.fulfillmentInstructions ? { fulfillmentInstructions: input.fulfillmentInstructions } : {}),
        ...(input.tableNumber ? { tableNumber: input.tableNumber } : {}),
        // Owner decision 2026-11-25 #3: OFF unless the customer explicitly said
        // yes, with a server-stamped consent time. Never inferred from absence.
        ...whatsappConsentFields(input.whatsappOptIn),
        ...(input.deliveryQuoteId ? { deliveryQuoteId: input.deliveryQuoteId } : {}),
        status: placed,
        paymentMethod: "online",
        paymentStatus: "pending",
        payment: { method: "online", label: "Pay Online", status: "pending" },
        pricing: customerTotals,
        totals: customerTotals,
        subtotal: totals.foodSubtotal,
        tax: totals.gst,
        deliveryFee: totals.deliveryFee,
        total: totals.grandTotal,
        checkoutFingerprint: hash,
        createdAt: timestamp,
        updatedAt: timestamp,
        placedAt: new Date().toISOString(),
        ...(estimatedAt ? { estimatedAt } : {}),
      };
      order.onlineDraft = {
        version: 1,
        source: "server_online_draft",
        orderId: input.orderId,
        customerId: actorUid,
        attemptId: input.attemptId,
        requestHash: onlineDraftBindingHash(order),
        // Missing on older drafts is deliberately NOT proof of no payment.
        paymentStarted: false,
        createdAtMs: Date.now(),
      };
      const receipt = receiptOf(order, false);
      order.onlineDraftReceipt = receipt;

      // All reads above are complete. Writes are committed atomically below.
      shortCodePlan.reserve();
      if (input.deliveryQuoteId) {
        tx.set(db.collection(DELIVERY_FEE_QUOTES).doc(input.deliveryQuoteId), {
          usedByOrderId: input.orderId,
          usedAt: timestamp,
        }, { merge: true });
      }
      tx.create(orderRef, order);
      tx.create(attemptRef, { actorUid, requestHash: hash, receipt, createdAt: timestamp });
      return receipt;
    });
  } catch (error: unknown) {
    if (error instanceof OnlineDraftError) throw error;
    if (error instanceof AgeGateError) {
      throw new OnlineDraftError(error.statusCode, error.code, error.message);
    }
    if (isCouponRefusal(error)) {
      const refusal = error as Error & { code: string; statusCode: number };
      throw new OnlineDraftError(refusal.statusCode, refusal.code, refusal.message);
    }
    const statusCode = Number((error as any)?.statusCode);
    const code = String((error as any)?.code || "");
    if (Number.isFinite(statusCode) && statusCode >= 400 && statusCode < 500 && code) {
      throw new OnlineDraftError(statusCode, code, (error as any)?.message || "Online draft refused.");
    }
    if (isTransientDatastoreError(error)) {
      throw new OnlineDraftError(503, "ONLINE_DRAFT_UNAVAILABLE", "Online checkout is temporarily unavailable.");
    }
    throw error;
  }
}
