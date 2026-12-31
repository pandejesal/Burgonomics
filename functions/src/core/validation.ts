import { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { isAbsoluteHttpsUrl } from "../modules/tickets/evidenceUrls";
import {
  MAX_FIRESTORE_DOC_ID_LENGTH,
  firestoreDocIdSchema,
  firebaseTokenDocIdSchema,
  makeFirestoreDocIdSchema,
  makeFirebaseTokenDocIdSchema,
  makeSingleSegmentDocIdSchema,
  isValidFirestoreDocId,
  isValidFirebaseTokenDocId,
  isReservedFirestoreDocId,
} from "./docIds";

export {
  MAX_FIRESTORE_DOC_ID_LENGTH,
  firestoreDocIdSchema,
  firebaseTokenDocIdSchema,
  makeFirestoreDocIdSchema,
  makeFirebaseTokenDocIdSchema,
  makeSingleSegmentDocIdSchema,
  isValidFirestoreDocId,
  isValidFirebaseTokenDocId,
  isReservedFirestoreDocId,
} from "./docIds";

/**
 * Request validation for money- and dispatch-critical routes.
 * Malformed bodies are rejected with 400 BEFORE any handler touches
 * Firestore, Razorpay, Petpooja, or Porter — fail fast, never half-apply.
 */

const nonEmptyString = z.string().min(1);
// Finite + capped: Infinity/NaN used to flow into Math.max(0, x) and produce
// Infinity totals downstream. Cap matches the per-line-item ceiling.
const optionalNonNegative = z.number().finite().min(0).max(100000).optional();

// Selection identity, bounded: the same caps the cash/online option schemas
// use. Naming the keys (instead of `.passthrough()`) means an unknown key is
// STRIPPED rather than carried into money-adjacent logic, while the ids a real
// cart sends (`id`/`optionId`) survive. Client money is OPTIONAL everywhere
// here and never charged: resumed-payment payloads send only `{ id }` per
// option and the pricing engine re-prices every line from the catalogue, so
// demanding a client price 400'd abandoned customized orders at checkout.
// Caps still apply when a price IS present (a present value is bounded, an
// absent one is simply unpriced client-side). priceDelta shares the
// [-100000, 100000] coupon bound: menu data carries legitimate negative
// deltas and the quote schema already admits them.
const pricingSelectionId = z.string().trim().min(1).max(128);
const pricingSelectionName = z.string().trim().max(200);

const pricingLineItemSchema = z.object({
  id: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  name: z.string().max(200).optional(),
  // Finite, sane bounds: price "abc"/NaN/Infinity and quantity 0/negative
  // used to coerce into free items or phantom +1 units downstream.
  price: z.number().finite().min(0).max(100000),
  quantity: z.number().int().min(1).max(99),
  // BOUNDED, like every sibling array in this file (`items` .max(100), the
  // coupon selection arrays .max(20)). Without a cap a single line could carry
  // a body-sized array into the pricing engine, the money math and the order
  // document. 50 is far above any real configuration (a burger plus a
  // build-your-own box is a handful of selections) and far below "the 2 MB body
  // limit is the only bound".
  customizations: z
    .array(
      z.object({
        id: pricingSelectionId.optional(),
        optionId: pricingSelectionId.optional(),
        name: pricingSelectionName.optional(),
        groupName: pricingSelectionName.optional(),
        price: z.number().finite().min(0).max(100000).optional(),
      })
    )
    .max(50)
    .optional(),
  modifiers: z
    .array(
      z.object({
        id: pricingSelectionId.optional(),
        optionId: pricingSelectionId.optional(),
        name: pricingSelectionName.optional(),
        groupName: pricingSelectionName.optional(),
        priceDelta: z.number().finite().min(-100000).max(100000).optional(),
      })
    )
    .max(50)
    .optional(),
});

// PAYMENTS_CONTRACT_SPEC §1: `orderType` stays canonical; `fulfillment` is a
// backward-compatible alias with two legacy spellings mapped onto the canonical
// enum ("pickup" -> takeaway, "dine-in" -> dinein).
const canonicalOrderType = z.enum(["delivery", "takeaway", "dinein"]);
const fulfillmentAlias = z.enum(["delivery", "takeaway", "dinein", "pickup", "dine-in"]);

/** Maps the wire shapes ({orderType} | legacy {fulfillment}) to the canonical enum. */
export function normalizeOrderType(input: {
  orderType?: "delivery" | "takeaway" | "dinein";
  fulfillment?: "delivery" | "takeaway" | "dinein" | "pickup" | "dine-in";
}): "delivery" | "takeaway" | "dinein" {
  if (input.orderType) return input.orderType;
  switch (input.fulfillment) {
    case "pickup":
      return "takeaway";
    case "dine-in":
      return "dinein";
    default:
      // Schema-guaranteed: delivery | takeaway | dinein.
      return input.fulfillment as "delivery" | "takeaway" | "dinein";
  }
}

export const createPaymentOrderSchema = z
  .object({
    items: z.array(pricingLineItemSchema).min(1).max(100),
    branchId: firestoreDocIdSchema.optional(),
    storeId: firestoreDocIdSchema.optional(),
    orderType: canonicalOrderType.optional(),
    fulfillment: fulfillmentAlias.optional(),
    deliveryFee: optionalNonNegative,
    packagingFee: optionalNonNegative,
    // R6: the persisted courier quote from POST /checkout/fees. REQUIRED for
    // delivery; the fee itself is read from the quote document server-side,
    // never from this body.
    deliveryQuoteId: z.string().min(8).max(128).optional(),
    couponCode: z.string().trim().max(64).optional(),
    loyaltyPointsToRedeem: z.number().int().min(0).max(100000).optional(),
    // Kept for shape compatibility ONLY — the route binds customerId from the
    // verified token (or "guest"); a body customerId is never honoured.
    customerId: z.string().optional(),
    // REQUIRED (PAYMENTS_CONTRACT_SPEC §1): the server verifies the internal
    // orders/{orderId} doc exists AND is unpaid AND owned by the caller
    // BEFORE minting a payable gateway order. No internal id, no checkout.
    orderId: firestoreDocIdSchema,
    idempotencyKey: z.string().min(8).max(128).optional(),
  })
  .refine((d) => d.branchId || d.storeId, {
    message: "branchId or storeId is required",
  })
  .refine((d) => !!d.orderType || !!d.fulfillment, {
    message: "orderType (or fulfillment alias) is required",
  });

// PAYMENTS_CONTRACT_SPEC §2: canonical wire names, plus the legacy
// checkout-shim body { paymentId, orderId, signature, method } where the lone
// orderId is the GATEWAY order id (the internal order id resolves server-side
// through the payment-intent record keyed by razorpayOrderId). `method` is
// accepted and ignored — old clients always sent it.
export const verifyPaymentSchema = z
  .object({
    orderId: firestoreDocIdSchema,
    razorpayOrderId: firestoreDocIdSchema,
    razorpayPaymentId: firestoreDocIdSchema,
    // Empty is ALLOWED through validation on purpose: a missing/blank
    // signature is an auth failure, not a malformed body, and must answer
    // 401 INVALID_SIGNATURE from the HMAC layer (verifyRazorpaySignature
    // refuses any falsy signature before touching an order) instead of a
    // generic 400 validation error.
    razorpaySignature: z.string(),
  })
  .or(
    z.object({
      paymentId: firestoreDocIdSchema,
      orderId: firestoreDocIdSchema,
      signature: z.string(),
      method: z.string().max(32).optional(),
    })
  );

export const refundRequestIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(
    /^[A-Za-z0-9_-]+$/,
    "refundRequestId must contain only alphanumeric characters, underscores, and hyphens (8-128 chars)"
  );

export const refundSchema = z.object({
  orderId: firestoreDocIdSchema,
  razorpayPaymentId: firestoreDocIdSchema,
  amountRupees: z.number().finite().positive().max(100000).optional(),
  reason: z.string().max(2000).optional(),
  refundRequestId: refundRequestIdSchema.optional(),
});

// Loop 7/120: refund-request disposition (reject path). Reason is REQUIRED —
// a rejection without a recorded reason is a silent decision.
export const disposeRefundSchema = z.object({
  refundId: firestoreDocIdSchema,
  reason: nonEmptyString,
});

/**
 * Branch-scoped refund ledger read for the staff console. All filters are
 * OPTIONAL and only ever NARROW the result: branch scope is re-proved against
 * each row's linked order inside the service, never taken from this body.
 * `status` mirrors the canonical writer statuses; `limit` is bounded so one
 * request cannot pull an unbounded ledger into memory.
 */
export const listRefundsSchema = z.object({
  branchId: firestoreDocIdSchema.optional(),
  status: z.enum(["PENDING", "COMPLETED", "FAILED", "REJECTED", "WITHDRAWN"]).optional(),
  // Server-side paging: the cursor is the last scanned refund document id.
  // Refund ids are order-derived (`refund_cancel_<orderId>`) and may exceed
  // 128 chars even though they are one safe document segment; match the
  // service's 512-char cursor contract without permitting path separators.
  cursor: makeSingleSegmentDocIdSchema({ min: 1, max: 512 }).optional(),
  statuses: z
    .array(z.enum(["PENDING", "COMPLETED", "FAILED", "REJECTED", "WITHDRAWN"]))
    .max(6)
    .optional(),
  limit: z.number().int().positive().max(200).optional(),
});

/**
 * Counter-UPI till return. No gateway id is accepted: this endpoint only
 * closes a human-review row by recording money returned at the outlet. The
 * customer chose HOW it came back — `method` ("upi" back through UPI, or
 * "cash" handed over at the counter) is REQUIRED so the receipt can say which.
 */
const optionalOutstandingState = z.number().int().nonnegative().optional();

/**
 * Counter-UPI till return. `outstandingBeforePaise` is an ALIAS for the
 * canonical `expectedOutstandingPaise`: the shipped partner client already
 * sends the alias, so both names are accepted for the same optional integer.
 * A conflicting pair is rejected (HTTP 400) instead of silently choosing one.
 */
export const markCounterReturnSchema = z
  .object({
    refundId: firestoreDocIdSchema,
    returnedPaise: z.number().int().positive(),
    /** HOW the money went back, at the customer's choice. Part of the replay identity. */
    method: z.enum(["upi", "cash"]),
    note: z.string().max(200).optional(),
    /** State part of the idempotency key, echoed from the previous response. */
    expectedOutstandingPaise: optionalOutstandingState,
    /** Shipped-client alias for expectedOutstandingPaise. */
    outstandingBeforePaise: optionalOutstandingState,
  })
  .refine(
    (body) =>
      body.expectedOutstandingPaise === undefined ||
      body.outstandingBeforePaise === undefined ||
      body.expectedOutstandingPaise === body.outstandingBeforePaise,
    {
      message: "expectedOutstandingPaise and outstandingBeforePaise must agree when both are present",
      path: ["outstandingBeforePaise"],
    }
  );

/**
 * Delivered-COD cash hand-back. No gateway id is accepted: there is no gateway
 * payment on a COD order to refund through. The branch records cash it handed
 * back; the service re-proves the CASH tender + delivered state + outstanding
 * amount against the order itself. `refundId` is OPTIONAL: when omitted the
 * server derives a deterministic id from (orderId, outstanding-before state,
 * amount); when supplied it names the one accumulating return row, exactly
 * like the counter-UPI row id. `expectedOutstandingPaise` (and its shipped
 * alias `outstandingBeforePaise`) is the state part of the replay identity —
 * amount alone never dedupes a second legitimate partial return.
 */
export const recordCashReturnSchema = z
  .object({
    refundId: firestoreDocIdSchema.optional(),
    orderId: firestoreDocIdSchema,
    returnedPaise: z.number().int().positive(),
    /** Short bounded staff reason recorded on the refund row and audit metadata. */
    reason: z.string().trim().min(1).max(64),
    note: z.string().max(200).optional(),
    /** State part of the idempotency key, echoed from the previous response. */
    expectedOutstandingPaise: optionalOutstandingState,
    /** Alias for expectedOutstandingPaise. */
    outstandingBeforePaise: optionalOutstandingState,
  })
  .refine(
    (body) =>
      body.expectedOutstandingPaise === undefined ||
      body.outstandingBeforePaise === undefined ||
      body.expectedOutstandingPaise === body.outstandingBeforePaise,
    {
      message: "expectedOutstandingPaise and outstandingBeforePaise must agree when both are present",
      path: ["outstandingBeforePaise"],
    }
  );

// Loop 25/120: discrepancy resolution. Resolution label + optional note are
// recorded server-side; unresolved rows are the ops review queue.
export const resolveDiscrepancySchema = z.object({
  discrepancyId: firestoreDocIdSchema,
  resolution: nonEmptyString,
  note: z.string().max(500).optional(),
});

export const pushOrderSchema = z.object({
  orderId: firestoreDocIdSchema,
});

/**
 * P1-K: staff reconciliation of an ambiguous KOT. Petpooja exposes no order
 * lookup, so a human who can see the outlet decides one of two truths:
 * `printed` (the ticket is at the POS — record it, stop all retries) or `retry`
 * (it is not — allow exactly one deliberate push).
 */
export const resolveKotAmbiguitySchema = z.object({
  orderId: firestoreDocIdSchema,
  resolution: z.enum(["printed", "retry"]),
  /**
   * OPTIONAL client decision token. The UI may generate one per staff decision
   * and resend the SAME value when it retries the same press; the server then
   * never sends a second KOT for it. Omitting it is fully supported — the
   * server already binds each decision to the acceptance generation.
   */
  idempotencyToken: z.string().trim().min(1).max(100).optional(),
});

export const syncMenuSchema = z.object({
  branchId: firestoreDocIdSchema,
});

export const pushStockSchema = z.object({
  branchId: firestoreDocIdSchema,
  itemId: firestoreDocIdSchema,
  inStock: z.boolean(),
});

/**
 * POS-sync divergence ledger (server-owned `pos_sync_divergences`).
 *
 * `itemId` is the PETPOOJA item id — the retry's re-push target — not the
 * Firestore product doc id. `productId` rides along for menu-name rendering
 * only. Ids are bounded to the doc-id charset because they are concatenated
 * into the row id (`{branchId}_{itemId}`); `lastError` is bounded because it is
 * rendered verbatim to staff and would otherwise be an unbounded client string
 * in a document every device at the outlet reads.
 */
export const reportPosSyncDivergenceSchema = z.object({
  branchId: firestoreDocIdSchema,
  itemId: firestoreDocIdSchema,
  productId: firestoreDocIdSchema.optional(),
  wantInStock: z.boolean(),
  lastError: z.string().max(300).optional(),
  // Epoch ms of the failed attempt. Present only for a FAILED RETRY: `attempts`
  // counts retries, and the server ignores a value it has already counted.
  attemptedAtMs: z.number().int().finite().nonnegative().optional(),
});

export const resolvePosSyncDivergenceSchema = z.object({
  branchId: firestoreDocIdSchema,
  itemId: firestoreDocIdSchema,
  // CAS guards (#16, both optional/back-compatible): clear only the exact
  // divergence generation/want the caller resolved against.
  wantInStock: z.boolean().optional(),
  generation: z.number().int().positive().optional(),
});

// MT-01: Petpooja sandbox test relay. scenarioId is bounded (not enum'd) so
// new sandbox scenarios can ship without a schema change — the runner itself
// rejects unknown ids with the valid catalog in the error message.
export const petpoojaTestRunnerSchema = z.object({
  scenarioId: z.string().min(1),
  branchId: firestoreDocIdSchema.optional(),
});

export const porterBookSchema = z.object({
  orderId: firestoreDocIdSchema,
  staffName: z.string().max(128).optional(),
});

export const porterCancelSchema = z.object({
  orderId: firestoreDocIdSchema,
  staffName: z.string().max(128).optional(),
});

const optionalLatitude = z.number().finite().min(-90).max(90).optional();
const optionalLongitude = z.number().finite().min(-180).max(180).optional();

export const porterQuoteSchema = z.object({
  pickupLat: optionalLatitude,
  pickupLng: optionalLongitude,
  dropLat: optionalLatitude,
  dropLng: optionalLongitude,
  customerName: z.string().max(120).optional(),
  customerPhone: z.string().max(32).optional(),
});

// ---- Multi-provider dispatch (references/delivery_routing.md) ----

const latitude = z.number().finite().min(-90).max(90);
const longitude = z.number().finite().min(-180).max(180);

// Pre-order quote: coordinates are REQUIRED — the radius gate cannot run on
// undefined, and a missing drop lat/lng would fan out providers with a
// garbage point.
export const dispatchQuoteSchema = z.object({
  pickupLat: latitude,
  pickupLng: longitude,
  dropLat: latitude,
  dropLng: longitude,
  customerName: z.string().max(120).optional(),
  customerPhone: z.string().max(32).optional(),
  orderId: firestoreDocIdSchema.optional(),
  branchId: firestoreDocIdSchema.optional(),
});

// POST /checkout/fees (owner decision 2026-10-31, R5). DROP pin only: the
// pickup pin is server data and there is deliberately no request field that
// could set it. `fulfillment` is the same legacy alias createPaymentOrder
// accepts.
export const checkoutFeesSchema = z
  .object({
    storeId: z.string().min(1).max(128).optional(),
    branchId: z.string().min(1).max(128).optional(),
    orderType: canonicalOrderType.optional(),
    fulfillment: fulfillmentAlias.optional(),
    dropLat: optionalLatitude,
    dropLng: optionalLongitude,
    // A caller-supplied `cartSubtotalPaise` is deliberately NOT part of this
    // contract: the fee route makes no waiver decision, and trusting a client
    // subtotal let a tampered value display free delivery the priced order
    // would charge for. Unknown keys are stripped, so older clients that still
    // send it are unaffected.
  })
  .refine((d) => d.branchId || d.storeId, {
    message: "branchId or storeId is required",
  })
  .refine((d) => !!d.orderType || !!d.fulfillment, {
    message: "orderType (or fulfillment alias) is required",
  });

export const dispatchBookSchema = z.object({
  orderId: firestoreDocIdSchema,
  staffName: z.string().max(128).optional(),
  // Staff-confirmed fare from the quote card. REQUIRED here so the HTTP
  // boundary can never book a fare nobody saw; the DR7 delta check compares it
  // against the fresh re-quote.
  quotedFare: z.number().finite().min(0).max(100000),
  confirmFare: z.boolean().optional(),
  preferredProvider: z.enum(["borzo", "shadowfax", "porter"]).optional(),
});

export const dispatchRebookSchema = z.object({
  orderId: firestoreDocIdSchema,
  staffName: z.string().max(128).optional(),
  quotedFare: z.number().finite().min(0).max(100000).optional(),
  confirmFare: z.boolean().optional(),
  preferredProvider: z.enum(["borzo", "shadowfax", "porter"]).optional(),
});

export const dispatchPorterManualSchema = z.object({
  orderId: firestoreDocIdSchema,
  porterOrderId: z.string().min(1).max(64),
  trackingUrl: z.string().max(512).optional(),
  staffName: z.string().max(128).optional(),
});

export const dispatchCancelSchema = z.object({
  orderId: firestoreDocIdSchema,
  staffName: z.string().max(128).optional(),
});

/**
 * Staff confirmation that a released booking was cancelled in the provider's
 * own dashboard (P1-D). The optional note is the staff member's reference.
 */
export const dispatchCancelConfirmSchema = z.object({
  orderId: firestoreDocIdSchema,
  staffName: z.string().max(128).optional(),
  note: z.string().max(300).optional(),
});

// Delivery OTP endpoints deliberately reject padded ids (the original regex
// had no trim); keep that exact boundary while sharing charset/reserved rules.
const deliveryOrderId = makeFirestoreDocIdSchema({ trim: false });

export const deliveryOtpSchema = z.object({ orderId: deliveryOrderId }).strict();

export const verifyDeliveryOtpSchema = z.object({
  orderId: deliveryOrderId,
  otp: z.string().regex(/^\d{4}$/, "OTP must be exactly 4 digits"),
  staffName: z.string().optional(),
});

export const manualDispatchSchema = z.object({
  orderId: firestoreDocIdSchema,
  riderName: z.string().min(1).max(120),
  riderPhone: z.string().min(1).max(32),
  staffName: z.string().max(128).optional(),
  notes: z.string().max(500).optional(),
});

// F24: the customer-owned cancellation body. The customer identity comes from
// the verified ID token (`req.user.uid`), never from this body — there is
// deliberately no customerId/uid field to spoof.
export const customerCancelSchema = z
  .object({
    orderId: firestoreDocIdSchema,
    /** Optional free-text reason recorded on the order's audit trail. */
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

// POST /orders/rate — the customer order rating.
//
// Identity is NOT in the body: the route writes uid from the verified ID token,
// exactly like /orders/customerCancel, so a caller cannot rate as somebody else.
// `stars` is required (an empty rating is not a rating); `tags` is a bounded
// vocabulary of short labels the customer app renders as chips, and the
// service ALSO trims/dedupes so a direct service call cannot store duplicates.
// `.strict()` rejects unknown keys instead of silently dropping them — a
// misspelt field must be a 400, never a rating that quietly lost its tags.
export const orderRatingTagSchema = z.string().trim().min(1).max(40);

/**
 * A Firestore document id, which is what `orderId` is used for
 * (`orders/{id}`, `order_ratings/{id}`). A slash or `..` makes the Admin SDK
 * throw a raw FirebaseError, so it is refused at the boundary with a message
 * that carries no Firestore internals. The service repeats this test for
 * direct callers.
 */
export const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Max order id length, mirrored by the service. */
export const MAX_ORDER_ID_LENGTH = 128;
/** Max stored comment length, mirrored by the service. */
export const MAX_RATING_COMMENT_LENGTH = 1000;

export const orderRatingSchema = z
  .object({
    orderId: firestoreDocIdSchema,
    stars: z.number().int().min(1).max(5),
    tags: z.array(orderRatingTagSchema).max(5).optional(),
    comment: z.string().trim().max(MAX_RATING_COMMENT_LENGTH).optional(),
  })
  .strict();

export const orderBumpSchema = z.object({
  orderId: firestoreDocIdSchema,
  status: z.enum([
    "pending",
    "accepted",
    "preparing",
    "ready",
    "out_for_delivery",
    "delivered",
    "cancelled",
    "placed",
    "ready_for_pickup",
  ]),
  cancellationReason: z.string().trim().min(1).max(500).optional(),
  /**
   * Optimistic-concurrency precondition (partner KDS/detail send the
   * status.code their screen is showing). When present the server only applies
   * the bump if it still matches — a stale screen or a delayed double-tap can
   * no longer overwrite a newer status written by another staff member.
   */
  expectedStatus: z.string().trim().max(64).optional(),
  /** Staff name for the cancellation audit trail (P1-E rider cleanup). */
  staffName: z.string().trim().max(128).optional(),
  timelineEvent: z
    .object({
      title: z.string().trim().min(1).max(120),
      actor: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().min(1).max(500).optional(),
    })
    .optional(),
});

export const adjustCoinsSchema = z.object({
  customerId: firestoreDocIdSchema,
  delta: z.number().int().min(-5000).max(5000).refine((n) => n !== 0, {
    message: "delta cannot be zero",
  }),
  reason: z.string().trim().min(3).max(200),
  notes: z.string().max(500).optional(),
  // One of these is required by adjustCustomerCoins; the header is the
  // transport form, requestId the explicit body form.
  requestId: z.string().trim().min(1).max(128).optional(),
  orderId: firestoreDocIdSchema.optional(),
});

// ---------------------------------------------------------------------------
// B5-S1 support tickets + franchise leads (spam/abuse guards live in the
// service; these schemas enforce shape + length at the route boundary so
// unbounded free-text never reaches Firestore or a lock-screen push body).
// ---------------------------------------------------------------------------

const ticketCategorySchema = z.enum([
  "wrong_item",
  "late_delivery",
  "food_quality",
  "payment_issue",
  "app_bug",
  "general_inquiry",
]);

// Ticket photo evidence: an absolute HTTPS URL ONLY.
//
// `z.string().url()` was the whole check, and it accepts `javascript:` and
// `data:` (`new URL("javascript:alert(1)")` parses), so the scheme was never
// restricted. The host/bucket/uid binding is enforced where the caller's uid
// and the deployed bucket are known (requireCallerBoundEvidence in
// modules/tickets/evidenceUrls.ts, plus the same predicate in the writer,
// createTicket in modules/tickets/tickets.service.ts).
//
// The cap is 3, not 5: the customer app never uploads more (CreateTicketForm
// and supportService.uploadEvidence both slice to 3, and the ticket read path
// slices to 3 again), so a larger array is not a shape any client produces.
const evidenceUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(isAbsoluteHttpsUrl, {
    message: "evidence URL must be an absolute https URL",
  });

/**
 * Client-supplied idempotency key for the three customer-write support routes
 * (ticket create, ticket message, feedback).
 *
 * WHY: none of these routes accepted a key, so a request whose response was
 * LOST (client timeout / dropped connection) but which committed server-side was
 * indistinguishable from one that never arrived. A user's retry therefore
 * created a second ticket / message / feedback row. The key makes the retry
 * land on the SAME document: the services derive the doc id from
 * sha256(uid + ":" + key), so retries converge and different users can never
 * collide (the uid is inside the hash).
 *
 * Bounds: 8..128 chars after trimming, and a URL-safe charset only — the value
 * is hashed, but an unbounded/arbitrary payload has no legitimate use and a
 * non-string would stringify into strange digests. Absent = today's behaviour
 * (random id, no dedupe).
 */
const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8, "idempotencyKey must be at least 8 characters")
  .max(128, "idempotencyKey must be at most 128 characters")
  .regex(/^[A-Za-z0-9._:-]+$/, "idempotencyKey contains unsupported characters")
  .optional();

export const createTicketSchema = z.object({
  customerId: firestoreDocIdSchema.optional(),
  customerName: z.string().trim().min(1).max(120),
  customerPhone: z.string().trim().max(20).optional(),
  orderId: firestoreDocIdSchema.optional(),
  branchId: firestoreDocIdSchema,
  category: ticketCategorySchema,
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
  subject: z.string().trim().min(4).max(120),
  description: z.string().trim().min(1).max(2000),
  attachments: z.array(evidenceUrlSchema).max(3).optional(),
  // Optional retry key: same key -> same ticket document (never a duplicate).
  idempotencyKey: idempotencyKeySchema,
});

export const ticketMessageSchema = z.object({
  ticketId: makeSingleSegmentDocIdSchema({ trim: false }),
  senderId: makeSingleSegmentDocIdSchema({ trim: false, max: 128 }).optional(),
  senderName: z.string().trim().min(1).max(120).optional(),
  text: z.string().trim().min(1).max(2000),
  // "internal" is a staff-only note: the NOTE TEXT is stored in
  // `support_tickets/{ticketId}/staff_notes/{noteId}` and never on the parent
  // ticket (which the customer can read as a whole document — the parent only
  // keeps a text-free timeline marker), and it is never push-notified.
  // Absent = "customer" (backward compatible: every existing client sends no
  // visibility).
  visibility: z.enum(["customer", "internal"]).optional(),
  // Optional retry key: same key -> same stored message (never a duplicate
  // reply, and the customer/staff push is not re-sent).
  idempotencyKey: idempotencyKeySchema,
});

// POST /support/feedback — customer star rating + optional comment.
//
// No customerId here on purpose: identity comes from the verified token at the
// route (index.ts), so a caller cannot file feedback as somebody else. Lengths
// are bounded at the boundary so unbounded free text never reaches Firestore.
export const supportFeedbackSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(2000).optional(),
  orderId: firestoreDocIdSchema.optional(),
  // Optional retry key: same key -> the SAME support_feedback document.
  idempotencyKey: idempotencyKeySchema,
});

export const resolveTicketSchema = z.object({
  ticketId: makeSingleSegmentDocIdSchema({ trim: false }),
  resolvedBy: z.string().min(1).max(128).optional(),
  resolvedByName: z.string().trim().min(1).max(120).optional(),
  action: z.enum(["full_refund", "partial_refund", "discount_coupon", "loyalty_credit", "explanation"]),
  amount: z.number().finite().min(0).max(100000).optional(),
  couponCode: z.string().trim().min(1).max(64).optional(),
  notes: z.string().trim().min(1).max(2000),
});

export const escalateTicketSchema = z.object({
  ticketId: makeSingleSegmentDocIdSchema({ trim: false }),
  targetTier: z.enum(["brand_support", "developer_team"]),
  reason: z.string().trim().min(3).max(1000),
  escalatedBy: z.string().min(1).max(128).optional(),
  escalatedByName: z.string().trim().min(1).max(120).optional(),
});

export const resolveNoteSchema = z.object({
  ticketId: makeSingleSegmentDocIdSchema({ trim: false }),
  resolution: z.string().trim().min(1).max(2000),
});

// MOP-S1 (B5-S1 follow-up): mark-read intake. Empty body marks the whole
// unread inbox; explicit ids mark only those (capped at 200, service-side).
export const markReadSchema = z
  .object({
    notificationIds: z.array(firestoreDocIdSchema).max(200).optional(),
  })
  .strict();

/**
 * Notification control-plane schemas (N-03). `.strict()` is deliberate: a body
 * carrying `uid`, `category`, `security`, or any unknown key is a 400 — the
 * recipient is always the verified caller and the category is server-mapped
 * from `purpose`.
 */
export const notificationInstallationIdSchema = z
  .string()
  .min(8, "installationId must be at least 8 characters")
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "installationId contains unsupported characters")
  .refine(
    (value) =>
      value !== "." &&
      value !== ".." &&
      !value.includes("/") &&
      !isReservedFirestoreDocId(value),
    "installationId is not a valid document id"
  );

export const notificationPrefsSchema = z
  .object({
    offers: z.boolean().optional(),
    orderUpdates: z.boolean().optional(),
    announcements: z.boolean().optional(),
    supportReplies: z.boolean().optional(),
  })
  .strict()
  .refine((prefs) => Object.keys(prefs).length > 0, {
    message: "at least one notification preference is required",
  });

export const updateNotificationPreferencesSchema = z
  .object({
    installationId: notificationInstallationIdSchema,
    notificationPrefs: notificationPrefsSchema,
    // Version is the only ordering primitive (contract §7): 0 creates at v1,
    // a mismatch is a 409, a replay is idempotent.
    expectedVersion: z.number().int().min(0).max(1_000_000),
    mutationId: z.string().min(8).max(128).optional(),
  })
  .strict();

// Notification dispatch: exactly one of topic or token, bounded copy. The
// purpose is an explicit, server-validated intent; `data.type` never classifies.
//
// `data` lands in BOTH the FCM payload (a 4 KB message cap, so an unbounded map
// is a guaranteed transport failure) and the customer's inbox row. Keys and
// values are capped and the entry count is bounded instead of accepting any
// record a caller can serialize.
export const dispatchNotificationDataSchema = z
  .record(z.string().min(1).max(64), z.string().max(1024))
  .refine((data) => Object.keys(data).length <= 10, {
    message: "data must contain at most 10 entries",
  });

export const dispatchNotificationSchema = z
  .object({
    topic: z.string().min(1).max(128).optional(),
    token: makeFirebaseTokenDocIdSchema({ min: 1, max: 500 }).optional(),
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(500),
    data: dispatchNotificationDataSchema.optional(),
    purpose: z.enum(["operational", "orderUpdates", "supportReplies"]).optional(),
  })
  .strict()
  .refine((d) => (d.topic ? 1 : 0) + (d.token ? 1 : 0) === 1, {
    message: "exactly one of topic or token is required",
  });

// Notification token registration (uid is never accepted from the body).
export const registerTokenSchema = z
  .object({
    token: makeFirebaseTokenDocIdSchema({ min: 10, max: 500 }),
    platform: z.enum(["ios", "android", "web"]).optional(),
    appVersion: z.string().max(64).optional(),
    installationId: notificationInstallationIdSchema.optional(),
  })
  .strict();

// Token unregistration
export const unregisterTokenSchema = z
  .object({
    token: makeFirebaseTokenDocIdSchema({ min: 10, max: 500 }),
  })
  .strict();

// Topic subscription/unsubscription
export const topicSubscriptionSchema = z
  .object({
    token: makeFirebaseTokenDocIdSchema({ min: 10, max: 500 }),
    topics: z.array(z.string().min(1).max(128)).min(1).max(50),
  })
  .strict();

// Auth: set custom claims
export const setClaimsSchema = z.object({
  targetUid: firestoreDocIdSchema,
  role: z.enum(["brand_owner", "developer", "support", "regional_manager", "branch_owner", "branch_staff"]),
  branchIds: z.array(firestoreDocIdSchema).max(50).optional(),
  // SEC-03: without this the route's parsed body stripped cityIds and every
  // role edit silently wiped a regional manager's/support user's city grants.
  cityIds: z.array(z.string().min(1).max(128)).max(50).optional(),
});

// Auth: assign/revoke role
export const assignRoleSchema = z.object({
  targetUid: firestoreDocIdSchema,
  role: z.enum(["support", "regional_manager", "branch_owner", "branch_staff"]),
  branchIds: z.array(firestoreDocIdSchema).max(50).optional(),
  cityIds: z.array(z.string().min(1).max(128)).max(50).optional(),
});

export const revokeRoleSchema = z.object({
  targetUid: firestoreDocIdSchema,
});

// Auth: migrate guest. FIX2 (C1): this route schema previously kept only
// {permanentUid, phone, email} and validateBody REPLACED req.body with that
// subset - the service never saw guestSessionId/anonymousUid/name/addresses/
// guestProof and the endpoint silently migrated NOTHING while still answering
// success:true. The route now binds the SERVICE's own bounded schema
// (modules/auth/guestMigration.schema.ts, pure zod) so every accepted field
// reaches the service, with caps and .strict() making oversized/unknown
// payloads a loud 400 instead of a truncated relink.
export { MigrateGuestSchema as migrateGuestSchema } from "../modules/auth/guestMigration.schema";

// Auth: verify bonus eligibility
export const verifyBonusSchema = z.object({
  phone: z.string().min(6).max(20),
  uid: firestoreDocIdSchema.optional(),
});

// Auth: delete account
export const deleteAccountSchema = z.object({
  confirm: z.literal(true),
});

// Auth: customer phone-change flow (P-69).
// `request` validates and fails closed while no server-side SMS OTP provider is
// configured; `confirm` requires a fresh Firebase ID token + Auth user record
// whose verified `phone_number` already equals `newPhone`.
export const phoneChangeRequestSchema = z
  .object({
    newPhone: z.string().trim().min(6).max(20),
  })
  .strict();

export const phoneChangeConfirmSchema = z
  .object({
    newPhone: z.string().trim().min(6).max(20),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

// Ops: legal hold on one admin_audit_logs row (brand-only route). The case id
// is mandatory because a hold without a case reference cannot be released or
// defended later; free-text reason is optional and capped.
export const auditLegalHoldSchema = z
  .object({
    auditLogId: firestoreDocIdSchema,
    hold: z.boolean(),
    caseId: z.string().trim().min(3).max(120),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

// Franchise settlement (owner decision 2026-11-20). Months are `YYYY-MM`; the
// service re-proves every key, so these schemas only reject shapeless bodies.
export const settlementGenerateSchema = z.object({
  branchId: firestoreDocIdSchema,
  monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});

export const settlementListSchema = z.object({
  monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  branchId: firestoreDocIdSchema.optional(),
  allVersions: z.boolean().optional(),
});

export const settlementCsvSchema = z.object({
  monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  branchId: firestoreDocIdSchema.optional(),
});

// "Mark as paid" records evidence only — it moves no money. The reference is
// the bank UTR / cheque number / cash voucher, and the date is the day the
// money left the brand's account.
//
// A statement can never be over-settled: a second payment is accepted only
// while the signed residual (net payable minus the fresh ledger total) is
// nonzero, and the service refuses any amount beyond it. Split / partial
// payouts work through that residual, not through a flag. A legacy client
// still sending `additionalPayment` has it stripped here and it authorizes
// nothing.
//
// The signed amount is BOUNDED but not non-negative: `netPayablePaise` is a
// signed balance (settlementMath.ts `branchOwes`), so a collect-back month
// legitimately settles with a negative amount and the service itself compares
// signs against the residual (settlementService.ts `SETTLEMENT_INVALID_AMOUNT`).
// A `.min(0)` here would 400 the documented branch-owes-brand flow.
const settlementPaise = z.number().int().min(-100_000_000).max(100_000_000);

export const settlementMarkPaidSchema = z.object({
  statementId: firestoreDocIdSchema,
  reference: nonEmptyString.max(120),
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().max(500).optional(),
  settledNetPaise: settlementPaise.optional(),
});

export const settlementPayoutSchema = z.object({
  statementId: firestoreDocIdSchema,
});

// W34-R6-F3: brand-only release of a duplicate-payment-reference hold. The
// service re-proves every field (and the marker's identity) inside its
// transaction; this schema only rejects a shapeless body. `confirm` must be
// literally true: a missing/false flag is a refusal, never an implicit yes.
export const settlementResolveReferenceConflictSchema = z.object({
  payoutId: firestoreDocIdSchema,
  reason: z.string().trim().min(3).max(500),
  confirm: z.literal(true),
});

// Franchise lead intake: customerId MUST equal the caller UID (rules bind it
// too) — kills victim-id stamping at both layers (M14 follow-up).
export const franchiseLeadSchema = z.object({
  customerId: firestoreDocIdSchema,
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(6).max(20),
  city: z.string().trim().min(1).max(120),
  message: z.string().trim().max(2000).optional(),
  idempotencyKey: idempotencyKeySchema,
});

// Staff open/close for an outlet (owner rule C, fix wave 2026-11-20).
//
// `status` is deliberately a closed enum: "busy" is a Partner surge control,
// not a customer gate, and it stays on the branch flag. `reason` is optional
// free text (a gas leak, a power cut) capped so it cannot become a payload
// dumping ground in `stores/*`.
export const storeOperatingStatusSchema = z
  .object({
    branchId: firestoreDocIdSchema,
    status: z.enum(["open", "closed"]),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const petpoojaStatusSchema = z.object({
  branchId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/),
});

// Capture-recovery boundary schemas (preserve the routes' exact 400
// `{ code: "invalid_request" }` response shape via `.safeParse` in index.ts).
const RECOVERY_FUTURE_BUFFER_MS = 5 * 60 * 1000;
const recoveryOrderIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const recoveryPaymentIdSchema = z.string().regex(/^pay_[A-Za-z0-9_-]{1,100}$/);
const recoveryMonthKeySchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const recoveryReasonSchema = z
  .string()
  .max(500)
  .refine((v) => v.trim().length > 0, "reason is required");
const recoveryCapturedAtMsSchema = z
  .number()
  .int()
  .min(0)
  .refine(
    (v) => Number.isSafeInteger(v) && v <= Date.now() + RECOVERY_FUTURE_BUFFER_MS,
    "capturedAtMs out of range"
  );

export const settlementResolveCaptureSchema = z.object({
  orderId: recoveryOrderIdSchema,
  razorpayPaymentId: recoveryPaymentIdSchema,
  capturedAtMs: recoveryCapturedAtMsSchema,
  reason: recoveryReasonSchema,
  istMonthKey: recoveryMonthKeySchema.optional(),
});

export const settlementResolveNotCapturedSchema = z.object({
  orderId: recoveryOrderIdSchema,
  razorpayPaymentId: recoveryPaymentIdSchema,
  reason: recoveryReasonSchema,
});

export const settlementReconcileCaptureMonthSchema = z.object({
  orderId: recoveryOrderIdSchema,
  keepMonth: recoveryMonthKeySchema,
  reason: recoveryReasonSchema,
});

export const settlementRetryCaptureRegenerationSchema = z.object({
  orderId: recoveryOrderIdSchema,
});

// Keep `confirm` open for `releaseStaleSettlementPayoutClaim` so its explicit
// `PAYOUT_STALE_CLAIM_CONFIRM_REQUIRED` / `PAYOUT_ID_REQUIRED` codes remain intact.
export const settlementReleaseStaleClaimSchema = z
  .object({
    payoutId: z.string().optional(),
    payoutRecordId: z.string().optional(),
    confirm: z.unknown().optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Inbound provider webhook envelope schemas (post-auth / post-HMAC boundary).
//
// Each schema rejects non-plain-object JSON values (null, arrays, primitives,
// class instances) and validates the types of the known envelope keys read by
// each handler while preserving vendor extensions via `.passthrough()`. No
// undocumented vendor fields are invented or required here.
// ---------------------------------------------------------------------------

function isPlainWebhookObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function webhookEnvelopeSchema<T extends z.ZodRawShape>(shape: T) {
  return z
    .unknown()
    .refine(isPlainWebhookObject, "Webhook payload must be a JSON object")
    .pipe(z.object(shape).passthrough());
}

const webhookIdScalarSchema = z.union([z.string().max(256), z.number().finite()]);
const webhookTimestampSchema = z.union([z.number().finite(), z.string().max(64)]);
const webhookStatusScalarSchema = z.union([
  z.string().max(128),
  z.number().finite(),
  z.boolean(),
]);
const webhookCoordScalarSchema = z.union([z.number().finite(), z.string().max(64)]);
const webhookRecordSchema = z.record(z.string(), z.unknown());

export const razorpayWebhookEnvelopeSchema = webhookEnvelopeSchema({
  event: z.string().trim().min(1).max(128),
  id: z.string().max(256).optional(),
  created_at: webhookTimestampSchema.optional(),
  payload: webhookRecordSchema.optional(),
});

// `event` stays optional on RazorpayX payouts so missing/unknown events keep
// hitting the handler's idempotent `200 { status: "ignored" }` ack path.
export const razorpayXPayoutWebhookEnvelopeSchema = webhookEnvelopeSchema({
  event: z.string().max(128).optional(),
  id: z.string().max(256).optional(),
  created_at: webhookTimestampSchema.optional(),
  payload: webhookRecordSchema.optional(),
});

export const petpoojaStockWebhookEnvelopeSchema = webhookEnvelopeSchema({
  rest_id: webhookIdScalarSchema.nullable().optional(),
  restId: webhookIdScalarSchema.nullable().optional(),
  restID: webhookIdScalarSchema.nullable().optional(),
  restaurantid: webhookIdScalarSchema.nullable().optional(),
  item_id: z.union([webhookIdScalarSchema, z.array(z.unknown())]).nullable().optional(),
  itemID: z.union([webhookIdScalarSchema, z.array(z.unknown())]).nullable().optional(),
  itemId: z.union([webhookIdScalarSchema, z.array(z.unknown())]).nullable().optional(),
  in_stock: webhookStatusScalarSchema.nullable().optional(),
  inStock: webhookStatusScalarSchema.nullable().optional(),
  type: z.string().max(64).nullable().optional(),
});

export const petpoojaMenuSyncWebhookEnvelopeSchema = webhookEnvelopeSchema({
  rest_id: webhookIdScalarSchema.nullable().optional(),
  restId: webhookIdScalarSchema.nullable().optional(),
  restID: webhookIdScalarSchema.nullable().optional(),
  restaurantid: webhookIdScalarSchema.nullable().optional(),
  restaurantId: webhookIdScalarSchema.nullable().optional(),
  restaurant_id: webhookIdScalarSchema.nullable().optional(),
  restaurants: z.array(z.unknown()).nullable().optional(),
  items: z.array(z.unknown()).nullable().optional(),
  success: webhookStatusScalarSchema.nullable().optional(),
  status: webhookStatusScalarSchema.nullable().optional(),
  message: z.string().max(1000).nullable().optional(),
});

export const petpoojaOrderWebhookEnvelopeSchema = webhookEnvelopeSchema({
  rest_id: webhookIdScalarSchema.nullable().optional(),
  restId: webhookIdScalarSchema.nullable().optional(),
  restID: webhookIdScalarSchema.nullable().optional(),
  restaurantid: webhookIdScalarSchema.nullable().optional(),
  order_id: webhookIdScalarSchema.nullable().optional(),
  orderID: webhookIdScalarSchema.nullable().optional(),
  clientOrderID: webhookIdScalarSchema.nullable().optional(),
  client_order_id: webhookIdScalarSchema.nullable().optional(),
  petpooja_order_id: webhookIdScalarSchema.nullable().optional(),
  status: webhookStatusScalarSchema.nullable().optional(),
  order_status: webhookStatusScalarSchema.nullable().optional(),
  store_status: webhookStatusScalarSchema.nullable().optional(),
  storeStatus: webhookStatusScalarSchema.nullable().optional(),
  cancel_reason: z.string().max(1000).nullable().optional(),
});

export const borzoWebhookEnvelopeSchema = webhookEnvelopeSchema({
  event: z.string().max(128).nullable().optional(),
  event_type: z.string().max(128).nullable().optional(),
  type: z.string().max(128).nullable().optional(),
  status: z.string().max(128).nullable().optional(),
  event_datetime: webhookTimestampSchema.nullable().optional(),
  order: webhookRecordSchema.nullable().optional(),
  delivery: webhookRecordSchema.nullable().optional(),
  order_id: webhookIdScalarSchema.nullable().optional(),
  provider_order_id: webhookIdScalarSchema.nullable().optional(),
  delivery_id: webhookIdScalarSchema.nullable().optional(),
  client_order_id: webhookIdScalarSchema.nullable().optional(),
  request_id: webhookIdScalarSchema.nullable().optional(),
  merchant_order_id: webhookIdScalarSchema.nullable().optional(),
  order_ref: webhookIdScalarSchema.nullable().optional(),
  correlation_id: webhookIdScalarSchema.nullable().optional(),
});

export const shadowfaxWebhookEnvelopeSchema = webhookEnvelopeSchema({
  order_status: z.string().max(128).nullable().optional(),
  event: z.string().max(128).nullable().optional(),
  event_type: z.string().max(128).nullable().optional(),
  type: z.string().max(128).nullable().optional(),
  status: z.string().max(128).nullable().optional(),
  timestamp: webhookTimestampSchema.nullable().optional(),
  sfx_order_id: webhookIdScalarSchema.nullable().optional(),
  order_id: webhookIdScalarSchema.nullable().optional(),
  provider_order_id: webhookIdScalarSchema.nullable().optional(),
  delivery_id: webhookIdScalarSchema.nullable().optional(),
  client_order_id: webhookIdScalarSchema.nullable().optional(),
  COID: webhookIdScalarSchema.nullable().optional(),
  request_id: webhookIdScalarSchema.nullable().optional(),
  merchant_order_id: webhookIdScalarSchema.nullable().optional(),
  order_ref: webhookIdScalarSchema.nullable().optional(),
  rider_latitude: webhookCoordScalarSchema.nullable().optional(),
  rider_longitude: webhookCoordScalarSchema.nullable().optional(),
});

export const porterWebhookEnvelopeSchema = webhookEnvelopeSchema({
  event: z.string().max(128).nullable().optional(),
  order_id: webhookIdScalarSchema.nullable().optional(),
  request_id: z.string().max(256).nullable().optional(),
  driver_details: webhookRecordSchema.nullable().optional(),
  driver: webhookRecordSchema.nullable().optional(),
  rider: webhookRecordSchema.nullable().optional(),
});

export function validateBody<T>(schema: z.ZodType<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid request body",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }
    req.body = parsed.data;
    next();
  };
}

// ---------------------------------------------------------------------------
// Query-parameter schemas (P-51): appended for GET routes whose filters used
// to flow into services unvalidated. Valid requests resolve to the exact same
// values the routes previously derived by hand.
// ---------------------------------------------------------------------------

const optionalCouponScopeId = z
  .string()
  .trim()
  .max(128)
  .transform((value) => (value.length > 0 ? value : undefined))
  .optional();

/** GET /coupons/available query (`storeId` and/or `branchId`; blanks map to null downstream). */
export const couponAvailableQuerySchema = z.object({
  storeId: optionalCouponScopeId,
  branchId: optionalCouponScopeId,
});

/**
 * GET /coupons/list query. `handleListCoupons` takes NO server-side filters
 * (scoping is actor-only via `couponActor(req)` and `listCoupons(actor)`), so
 * any query keys are ignored just as the handler ignores them today.
 */
export const couponListQuerySchema = z.looseObject({});

/**
 * GET /coupons/usage query. `limit` is coerced from its string query form to an
 * integer in [1, 500] (matching the service's own `.limit(min(500, max(1, ...)))`
 * clamp), defaulting to 100 when omitted; anything else is a 400, never a silent
 * fallback. `code` keeps the raw string so the service's `normalizeCouponCode`
 * stays the single authority on code casing/format (and its exact 400 copy).
 */
export const couponUsageQuerySchema = z.object({
  code: z.string().min(1).max(256),
  limit: z.preprocess(
    (value: unknown) => {
      if (value === undefined) return undefined;
      if (typeof value === "number") return value;
      if (typeof value !== "string" || value.trim() === "") return Number.NaN;
      return Number(value);
    },
    z.number().int().min(1).max(500).default(100)
  ),
});

/**
 * GET /settlements/payoutStatus query. Fields are optional at the shape layer;
 * the service still enforces the cross-field requirement (statementId, payoutId,
 * or branchId+monthKey) with its existing `PAYOUT_QUERY_INVALID` 400. Doc ids
 * and `monthKey` bounds mirror `getPayoutStatus`'s own `isSafeDocId` and
 * `settlementMonthBounds` rules.
 */
export const payoutStatusQuerySchema = z.object({
  statementId: firestoreDocIdSchema.optional(),
  branchId: firestoreDocIdSchema.optional(),
  monthKey: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  payoutId: firestoreDocIdSchema.optional(),
});

/**
 * GET /petpooja/unmatched query (`status`: `open` (default) or `all`).
 * Unknown query keys are stripped; duplicate params (arrays), empty/mixed-case
 * strings, objects, and non-matching values fail validation and answer 400.
 */
export const petpoojaUnmatchedQuerySchema = z.object({
  status: z.enum(["open", "all"]).default("open"),
});
