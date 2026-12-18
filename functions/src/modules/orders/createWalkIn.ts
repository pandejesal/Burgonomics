import { createHash } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import type { PricingBreakdown, PricingLineItem, SnapshotProduct } from "../payments/pricing.engine";
import { receiptEvidenceStamp } from "../payments/receiptEvidence";
import {
  assertWalkInScope,
  priceWalkInLines,
  walkInBranchConfig,
  walkInLineFor,
} from "./walkInBill";
import { WalkInError } from "./walkInErrors";
import { createWalkInSchema, type CreateWalkInRequest } from "./walkInSchema";
import { planShortCodeReservation } from "./shortCode";
import {
  dedupeDocIds,
  getAllInTx,
  snapshotsById,
} from "../../core/utils/firestoreBatchReads";
import { adminAuditLogExpiresAt } from "../audit/auditLog";

/** Re-exported so the route wiring and its tests keep one import site. */
export { createWalkInSchema };
export type { CreateWalkInRequest };

export interface WalkInReceipt {
  orderId: string;
  replayed: boolean;
  status: { code: "PLACED"; label: "Order placed"; kind: "upcoming"; terminal: false };
  paymentStatus: "pending" | "completed";
  totals: PricingBreakdown;
  settlementAvailable: false;
  /** The REAL outlet this order belongs to (never a client guess). */
  branchId: string;
  branchName: string;
}

/** Re-exported so `createWalkInRoute` and its tests keep one import site. */
export { WalkInError };

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const placed: WalkInReceipt["status"] = {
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

/**
 * A stored receipt is a snapshot of the CREATE, not of the order's lifecycle:
 * replaying it for a cancelled or otherwise terminal order would answer
 * "PLACED, paid" for an order that no longer exists in that state. Same rule as
 * createCashOrder's replay guard (W14-R5-F1).
 */
function assertReplayStillPlaced(order: Record<string, any> | null | undefined): void {
  if (!order || orderStatusCodeOf(order) !== "PLACED" || order.status?.terminal === true) {
    throw new WalkInError(409, "ORDER_NOT_PLACED", "This order is no longer placed.");
  }
}

/**
 * The ORDER identity of a counter request: the cashier's request id, the outlet,
 * the tender, the cart and the notes. The confirmed total is deliberately NOT
 * part of it (F5).
 *
 * A counter bill is confirmed in two steps: the till posts the total it
 * previewed, the server re-prices the cart and refuses a stale figure with
 * PRICE_CHANGED, then the till posts the server's total under the SAME request
 * id. Hashing the total made the refused body and the accepted body differ, so
 * a replay of either answered IDEMPOTENCY_CONFLICT instead of the receipt. The
 * expected total is a CONFIRMATION of the server's price, not a second identity:
 * one cashier + one request id + one cart is one order, at whatever price the
 * server sanctioned. A genuinely different cart/outlet/tender still conflicts.
 */
export function walkInIdentityHash(input: CreateWalkInRequest): string {
  // Reconstruct a fixed-key object so JSON property ordering sent by clients is irrelevant.
  const canonical = {
    requestId: input.requestId,
    branchId: input.branchId,
    orderType: input.orderType,
    tender: input.tender,
    items: input.items.map(({ productId, quantity, notes }) => ({
      productId, quantity, ...(notes ? { notes } : {}),
    })),
    tableNumber: input.tableNumber ?? null,
    notes: input.notes ?? null,
    customerName: input.customerName ?? null,
    customerPhone: input.customerPhone ?? null,
  };
  return digest(JSON.stringify(canonical));
}

/**
 * The pre-F5 hash, expected total included. Kept ONLY so counter orders written
 * before this fix stay replayable: their stored `walkInRequestHash` is this
 * value, and comparing it against the identity hash would turn an honest replay
 * of yesterday's bill into a conflict. New orders never store it.
 */
export function walkInLegacyHash(input: CreateWalkInRequest): string {
  const canonical = {
    requestId: input.requestId,
    branchId: input.branchId,
    orderType: input.orderType,
    tender: input.tender,
    items: input.items.map(({ productId, quantity, notes }) => ({
      productId, quantity, ...(notes ? { notes } : {}),
    })),
    expectedTotalPaise: input.expectedTotalPaise,
    tableNumber: input.tableNumber ?? null,
    notes: input.notes ?? null,
    customerName: input.customerName ?? null,
    customerPhone: input.customerPhone ?? null,
  };
  return digest(JSON.stringify(canonical));
}

/** Creates a pending-payment walk-in and audit receipt atomically. */
export async function createWalkIn(actorUid: string, raw: unknown): Promise<WalkInReceipt> {
  if (!actorUid) throw new WalkInError(401, "UNAUTHENTICATED", "Authentication required.");
  const parsed = createWalkInSchema.safeParse(raw);
  if (!parsed.success) throw new WalkInError(400, "INVALID_INPUT", "Invalid walk-in request.");
  const input = parsed.data;
  // The till offers no coupon entry and no opt-in flag exists. Refuse loudly
  // with the coupon vocabulary instead of silently dropping the code or
  // charging a discount no till can explain (F9, 2026-11-22).
  if (input.couponCode?.trim()) {
    throw new WalkInError(
      400,
      "COUPON_NOT_SUPPORTED_FOR_WALKIN",
      "Coupons are not available on the Partner till. Remove the coupon or use the customer app."
    );
  }
  if (input.orderType === "delivery") {
    throw new WalkInError(
      422,
      "ORDER_TYPE_UNSUPPORTED",
      "Delivery is not supported for walk-ins."
    );
  }
  const orderType = input.orderType;
  const requestHash = walkInIdentityHash(input);
  const legacyHash = walkInLegacyHash(input);
  const orderId = `walkin_${digest(JSON.stringify([actorUid, input.requestId]))}`;
  const orderRef = db.collection("orders").doc(orderId);
  const auditRef = db.collection("admin_audit_logs").doc(orderId);
  try {
    return await db.runTransaction(async (tx) => {
      // F06 — read the authoritative activation flag INSIDE the create
      // transaction, not from the token (an already-issued token outlives a
      // suspension). A suspended operator cannot book a counter sale.
      const actorUserSnap = await tx.get(db.collection("users").doc(actorUid));
      if (!actorUserSnap.exists || (actorUserSnap.data() as any)?.active !== true) {
        throw new WalkInError(403, "ACCOUNT_INACTIVE", "This account is not active.");
      }
      const adminSnap = await tx.get(db.collection("admins").doc(actorUid));
      assertWalkInScope(adminSnap.exists ? adminSnap.data() : undefined, input.branchId, "create");
      // The replay check runs BEFORE the branch-document read on purpose: a
      // replay is answered from the stored receipt alone (no repricing, no
      // stock re-check), so it must not depend on the mutable branch catalogue
      // doc still existing. Scope and account-active were already re-checked
      // above, so an out-of-scope actor still gets no receipt. A genuinely new
      // order still requires the branch doc below.
      const orderSnap = await tx.get(orderRef);
      if (orderSnap.exists) {
        const existing = orderSnap.data();
        const stored = existing?.walkInRequestHash;
        // Two accepted hashes because two honest writers exist: the identity
        // hash (this fix) and the legacy price-included hash for a counter order
        // booked before it. Anything else is a different order.
        if (stored !== requestHash && stored !== legacyHash) {
          throw new WalkInError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Request ID was already used for a different order."
          );
        }
        if (!existing?.walkInReceipt) {
          throw new WalkInError(
            503,
            "RECEIPT_UNAVAILABLE",
            "Original receipt is unavailable."
          );
        }
        // Lifecycle check LAST, from the same orderSnap read: an honest replay
        // of a still-PLACED order keeps its receipt unchanged, while a
        // cancelled/terminal order is refused instead of answered with a stale
        // PLACED/paid receipt.
        assertReplayStillPlaced(existing ?? null);
        return { ...(existing.walkInReceipt as WalkInReceipt), replayed: true };
      }
      const branchSnap = await tx.get(db.collection("branches").doc(input.branchId));
      if (!branchSnap.exists) {
        throw new WalkInError(
          503,
          "BRANCH_UNAVAILABLE",
          "Branch configuration is unavailable."
        );
      }
      // Identical lines (same product + same notes) are ONE kitchen line: the
      // till's cart is keyed by product, so a split line is a client bug, not a
      // second item. Merging also closes the split-line bypass of the schema's
      // and pricing engine's 1–99 quantity cap (60 + 60 otherwise prices as two
      // legal lines of 60). The identity hash above stays on the RAW request,
      // so a replay of a pre-merge split-line body still matches its receipt.
      const mergedItems: Array<{ productId: string; quantity: number; notes?: string }> = [];
      const mergedIndexByKey = new Map<string, number>();
      for (const item of input.items) {
        const key = `${item.productId}\0${item.notes ?? ""}`;
        const existingIndex = mergedIndexByKey.get(key);
        if (existingIndex === undefined) {
          mergedIndexByKey.set(key, mergedItems.length);
          mergedItems.push({ ...item });
        } else {
          mergedItems[existingIndex].quantity += item.quantity;
        }
      }
      if (mergedItems.some((item) => item.quantity > 99)) {
        throw new WalkInError(
          400,
          "INVALID_INPUT",
          "Quantity for a single item must be between 1 and 99."
        );
      }
      const products = new Map<string, SnapshotProduct>();
      const lines: PricingLineItem[] = [];
      // Batched, deduped read: the till's basket is priced from one round trip.
      // Reads stay ahead of the reservation write below (transaction rule).
      const productIds = dedupeDocIds(mergedItems.map((item) => item.productId));
      const productSnapshots = await getAllInTx(
        tx,
        productIds.map((productId) => db.collection("products").doc(productId))
      );
      const productsById = snapshotsById(productIds, productSnapshots);
      for (const item of mergedItems) {
        const snapshot = productsById.get(item.productId);
        const { snapshot: product, line } = walkInLineFor(
          snapshot?.data(),
          snapshot?.exists === true,
          input.branchId,
          item.productId,
          item.quantity
        );
        products.set(item.productId, product);
        lines.push(item.notes ? { ...line, notes: item.notes } : line);
      }
      const branch = branchSnap.data() ?? {};
      const totals = priceWalkInLines({
        lines,
        products,
        branchConfig: walkInBranchConfig(branch, input.branchId),
        branchId: input.branchId,
        orderType,
      });
      // A2 #4: the code is SERVER-derived and uniquely reserved. Planned here
      // (a read) and claimed with the order create below, because Firestore
      // forbids a read after the first write.
      const shortCodePlan = await planShortCodeReservation(tx, orderId, {
        branchId: input.branchId,
      });
      if (totals.split.totalAmountPaise !== input.expectedTotalPaise) {
        throw new WalkInError(
          409,
          "PRICE_CHANGED",
          "The order price changed; please reconfirm.",
          totals
        );
      }
      // Owner decision 2026-12-08: counter UPI is collected AT TILL ENTRY —
      // staff confirms the customer's UPI before ringing the order. This create
      // write is therefore the payment event: the order is born paid and its
      // settlement month is the entry month. Cash keeps its existing
      // hand-over-at-delivery semantics unchanged.
      const counterUpi = input.tender === "upi";
      const receipt: WalkInReceipt = {
        orderId,
        replayed: false,
        status: placed,
        paymentStatus: counterUpi ? "completed" : "pending",
        totals,
        settlementAvailable: false,
        branchId: input.branchId,
        branchName: "",
      };
      const timestamp = FieldValue.serverTimestamp();
      // The REAL outlet identity, read from the branch document that was just
      // authorised. The Partner modal used to guess it from a two-value ternary
      // on the branch id, so 15 of 17 outlets recorded counter revenue under the
      // wrong store name. Never fall back to a guess: an unnamed branch keeps
      // its id and an empty name, which is visibly wrong instead of plausibly
      // wrong.
      const branchName =
        typeof branch.name === "string" && branch.name.trim() ? branch.name.trim() : "";
      const city =
        typeof branch.city === "string" && branch.city.trim() ? branch.city.trim() : "";
      const tenderMethod = counterUpi ? "upi" : "cod";
      // cycle 9c: same approved cash semantics as createCashOrder.ts —
      // the server's placed instant, confirmed, never unresolved.
      const placedAtMs = Date.now();
      receipt.branchName = branchName;
      shortCodePlan.reserve();
      tx.create(orderRef, {
        customerId: "cust_walkin",
        // A2 #3 (preprod audit cycle 11): a counter sale is NOT the booking staff
        // member's own order. `userId: actorUid` put every walk-in they rang up
        // into their personal customer history (the read rule and the app's
        // `where("userId","==",uid)` query both key on this field), showing other
        // customers' names and phones on the customer surface. The sentinel keeps
        // the order out of every customer-scoped query; the real actor is in
        // `walkInActorUid` (server-owned) and in the audit row.
        userId: "cust_walkin",
        walkInActorUid: actorUid,
        branchId: input.branchId,
        branchName,
        city,
        shortCode: shortCodePlan.code,
        orderType,
        fulfillment: orderType,
        fulfillmentType: orderType,
        items: lines,
        status: placed,
        paymentMethod: tenderMethod,
        // "completed" (NOT "paid"/"captured"): orderPush.paidWalkIn and the
        // unsettled-walk-in gate both key on this exact spelling. No
        // `paymentChannel` — only "razorpay" would claim a gateway capture.
        paymentStatus: counterUpi ? "completed" : "pending",
        payment: { method: tenderMethod, status: counterUpi ? "completed" : "pending" },
        ...(counterUpi
          ? {
              // Server-priced amount, deliberately NOT `cashCollectedPaise`:
              // that field belongs to the cash hand-over ledger. The month is
              // already the entry month via `settlementEffectiveAtMs`; the
              // terminal hand-over stamp is added on completion in orderStatus.
              counterUpiCollectedPaise: totals.split.totalAmountPaise,
              receiptEvidence: receiptEvidenceStamp("counter_upi", totals.split.totalAmountPaise),
            }
          : {}),
        settlementEffectiveAtMs: placedAtMs,
        settlementCaptureState: "confirmed",
        settlementCaptureUnresolved: false,
        pricing: totals,
        totals,
        subtotal: totals.foodSubtotal,
        tax: totals.gst,
        deliveryFee: totals.deliveryFee,
        total: totals.grandTotal,
        ...(input.tableNumber !== undefined ? { tableNumber: input.tableNumber } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.customerName !== undefined ? { customerName: input.customerName } : {}),
        ...(input.customerPhone !== undefined ? { customerPhone: input.customerPhone } : {}),
        walkInRequestHash: requestHash,
        walkInReceipt: receipt,
        createdAt: timestamp,
        updatedAt: timestamp,
        placedAt: timestamp,
      });
      tx.create(auditRef, {
        actorUid,
        actorEmail: null,
        action: "walkin_created",
        targetType: "order",
        targetId: orderId,
        metadata: { branchId: input.branchId, tender: input.tender },
        createdAt: timestamp,
        expiresAt: adminAuditLogExpiresAt(placedAtMs),
      });
      return receipt;
    });
  } catch (error: unknown) {
    if (error instanceof WalkInError) throw error;
    throw new WalkInError(
      503,
      "WALKIN_UNAVAILABLE",
      "Walk-in creation is temporarily unavailable."
    );
  }
}
