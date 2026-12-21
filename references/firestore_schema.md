# BURGONOMICS — Firestore Schema & Security (Layer 3 Constraint)

> **Reference Specification**: Data shapes and relations for the Firestore collections. `firestore.rules` is the authoritative source for which collections exist and who may read/write each one; this document explains the fields.
> **Related specs**: [backend_upgrade_spec.md](backend_upgrade_spec.md) and [ui_ux_spec.md](ui_ux_spec.md).

---

## 1. Top-Level Collections Hierarchy

`firestore.rules` is authoritative for every collection and who may read/write it;
this document describes the data shape. The core collections are:

```
/firestore
  ├── branches/{branchId}
  ├── branch_secrets/{branchId}          # brand-only canonical Petpooja outlet binding
  ├── products/{productId}
  ├── users/{uid}
  ├── orders/{orderId}
  ├── support_tickets/{ticketId}
  ├── franchise_leads/{leadId}
  ├── coupons/{couponCode}
  ├── chats/{pairId}/messages/{messageId}
  ├── payment_audits/{auditId}
  └── dev_error_snapshots/{snapshotId}
```

### 1a. Operational collections also present in `firestore.rules`

| Collection | Access (per `firestore.rules`) | Purpose |
|---|---|---|
| `branch_secrets/{branchId}` | brand roles only (`isBrandOwner()`) | Canonical Petpooja outlet binding (`petpoojaStoreId` + `petpoojaRestId`). Supersedes the legacy `branches.petpooja` map. |
| `admin_stores/{storeId}` / `admin_stores_private/{storeId}` | public read on the discovery doc, brand-owner write; the private doc is brand-owner only | Admin-managed store records. The private doc holds the outlet ids and private fields mirrored to `branch_secrets`. |
| `rate_limits/{docId}` | server-only (`allow read, write: if false`) | Hashed OTP/quote windows with an `expiresAt` field. The TTL policy is **NOT registered yet** on either project (checked 2026-12-21); enabling it is an owner action (`PRODUCTION_RUNBOOK.md` §10). |
| `settlement_payments/{docId}` | server-only (`allow read, write: if false`) | One doc per branch+month recording the money actually paid out. |
| `coupon_redemptions/{redemptionId}` | server-only (`allow read, write: if false`) | Redemption ledger written inside the pricing transaction. |
| `coupon_stats/{code}`, `coupon_customer_usage/{usageId}`, `coupon_issues/{issueId}` | server-only | Atomic cap/usage counters built from the redemption ledger. |
| `petpooja_sync_logs/{docId}` | brand-role read, server-only write | Menu/KOT sync diagnostics (first place to look when a push fails). |
| `dispatch_order_map/{docId}` | server-only (`allow read, write: if false`) | Order ↔ Borzo/Shadowfax dispatch correlation. |
| `order_ratings/{orderId}` | server-only (`allow read, write: if false`) | Post-order rating, written through the API. |
| `petpooja_webhook_replays/{docId}` | Admin SDK only — no client rule | Webhook replay ledger with an `expiresAt` field. The TTL policy is **NOT registered yet** on either project (checked 2026-12-21); enabling it is an owner action (`PRODUCTION_RUNBOOK.md` §10). |
| `account_pii_anonymisation/{uid}` | Admin SDK only — no client rule | Per-uid erasure ledger (counts scrubbed + `complete` flag) written by account deletion. |

The same file also owns `stores`, `banners`, `categories`, `combos`, `offers`,
`notifications`, `device_tokens`, the payment/refund audit collections, the
settlement statement/version collections, `POS` webhook audits and the ticket
collections. When this document and `firestore.rules` disagree, the rules win.

---

## 2. Entity Schemas & TypeScript Interfaces

### `branches/{branchId}`
```typescript
interface Branch {
  id: string;
  name: string;                         // "Burgonomics Ahmedabad Prahlad Nagar"
  city: string;                         // "Ahmedabad"
  address: string;                      // "Shop 4, Gala Empire, Prahlad Nagar"
  phone: string;                        // "+919876543210"
  status: 'active' | 'upcoming' | 'paused';
  expectedOpenDate?: string;
  coordinates: {
    lat: number;
    lng: number;
  };
  operatingHours: {
    open: string;                       // "11:00"
    close: string;                      // "23:00"
  };
  supports: {
    delivery: boolean;
    takeaway: boolean;
    dineIn: boolean;
  };
  royaltyPercentage?: number;           // LEGACY: not read by the live 5% + GST commission (see pricing.engine.ts)
  packagingFee?: number;                // e.g. 15 (₹15 standard packaging)
  razorpayAccountId?: string;           // LEGACY Route linked account; live payouts are monthly statements
  features: {
    porterEnabled: boolean;             // HISTORICAL branch-level flag from the retired Porter era; no current code reads it. The only live Porter switch is the backend env opt-in PORTER_ENABLED="true"
  };
  /**
   * LEGACY (pre-`branch_secrets`): per-branch Petpooja credential map on the
   * staff-readable branch doc. The canonical binding is now
   * `branch_secrets/{branchId}` (`petpoojaStoreId` + `petpoojaRestId`), and
   * production runs `BRANCH_SECRETS_STRICT=true`, which suppresses this read
   * entirely. Backfill with `npm run backfill:branch-secrets`; never treat a
   * value here as the live link (see PRODUCTION_RUNBOOK.md §5).
   */
  petpooja?: {
    restId: string;
    appKey: string;
    appSecret: string;
    accessToken: string;
  };
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```

### `products/{productId}`
```typescript
// Doc id: Petpooja-synced items are branch-namespaced as
// `prod_<branchId>_<petpoojaItemId>` (references/petpooja_pos.md P4); older
// seeded/legacy product documents keep their existing ids.
interface Product {
  id: string;
  name: string;                         // "Signature Smash Burger"
  description: string;
  price: number;                        // Authoritative MRP (₹149)
  category: string;                     // "smash_burgers" | "combos" | "sides" | "drinks" | "desserts"
  imageUrl: string;
  veg: boolean;                         // true (100% Pure Veg)
  bestseller: boolean;
  available: boolean;                   // 86ing availability flag — stock triplet member (see below)
  inStock: boolean;                     // Stock triplet: POS/staff 86ing writes inStock, isAvailable and available together (stockTripletPatch)
  isAvailable: boolean;                 // Stock triplet sibling; readers treat an item as available only when none of the triplet is false
  branchId: string;                     // Owning branch (branch-scoped doc prod_<branchId>_<petpoojaItemId>)
  restId: string;                       // Menu scope join key — customer menu queries products where("restId", "==", restId)
  petpoojaItemId?: string;
  branchSpecificId?: string;            // Present if combo created by branch manager for single branch
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```

### `users/{uid}`
```typescript
interface UserProfile {
  uid: string;
  phone: string;
  name: string;
  email?: string;
  role: 'brand_owner' | 'developer' | 'support' | 'regional_manager' | 'branch_owner' | 'branch_staff' | 'driver' | 'customer';
  branchIds?: string[];                 // Scoped branches for branch staff/owners
  cityIds?: string[];                   // Scoped cities for regional managers
  loyaltyPoints: number;                // RETIRED 2026-11-20: legacy Grill Coins balance (1 coin = ₹1, max 20% redemption). No current loyalty programme; redemption answers 409 COIN_REDEMPTION_DISABLED.
  totalOrders: number;
  // NOTE: addresses live in the `users/{uid}/addresses` SUBCOLLECTION
  // (see addressService.ts) — not an inline array. Guest-migration address
  // merges target the users-doc `addresses` field only during migration.
  fcmTokens?: string[];                // Push fan-out list. REMOVAL-ONLY for every client role (arrayRemove on the caller's own doc); only the Admin SDK registerToken/unregisterToken seams add tokens, proving device ownership against device_tokens/{token}. See firestore.rules users/{uid} and references/push_notifications.md.
  active?: boolean;                    // SERVER-OWNED staff-suspension flag; staffActive() requires true for every staff rules arm (missing = denied). Written only by POST /auth/suspendStaff.
  suspendedAt?: Timestamp;             // Server-owned; stamped on suspension, deleted on reactivation.
  suspendedBy?: string;                // Server-owned; suspending actor's uid, deleted on reactivation.
  isDeleted?: boolean;                 // Server-owned account-deletion marker (Auth trigger / anonymisation); rules deny client writes.
  deletedAt?: Timestamp;               // Server-owned; stamped with isDeleted.
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface Address {
  id: string;
  label: 'Home' | 'Work' | 'Other';
  street: string;
  city: string;
  state: string;
  pincode: string;
  lat: number;
  lng: number;
  isDefault: boolean;
}
```

### `orders/{orderId}`
```typescript
interface Order {
  id: string;                           // e.g. "BURG-2026-8921"
  customerId: string;
  customerName: string;
  customerPhone: string;
  branchId: string;
  branchName: string;
  fulfillment: {
    mode: 'delivery' | 'takeaway' | 'dinein';
    deliveryAddress?: Address;
    // pickupPin: RETIRED — no pickup PIN is generated or displayed. Counter
    // collection uses orderNumber/shortCode; the only 4-digit secret is the
    // delivery handover OTP (delivery orders only, deliveryOtp* fields).
  };
  items: Array<{
    productId: string;
    name: string;
    unitPrice: number;
    quantity: number;
    totalPrice: number;
    imageUrl?: string;
  }>;
  specialNotes?: string;
  pricing: {
    // AUTHORITY: functions/src/modules/payments/pricing.engine.ts computes every
    // rupee server-side at checkout (the client preview is an estimate), and
    // razorpay.service.ts stamps this PricingBreakdown verbatim onto the order.
    // Model (owner decision 2026-12-16): menu prices EXCLUDE GST; 5% GST is added
    // at checkout on the discounted net food and on the packaging fee; delivery
    // stays untaxed. Every leg is summed in paise, so the total is paise-exact
    // (no rounding to the rupee). Rows persisted before the taxModel stamp are
    // historical GST-inclusive orders with older field names; settlements detect
    // them by the missing stamp.
    taxModel: 'exclusive';              // server stamp; absent on legacy GST-inclusive rows
    taxInclusive: false;                // always false under the exclusive model
    foodSubtotal: number;               // pre-GST catalog subtotal, before discounts
    packagingFee: number;               // pre-GST branch packaging, else the server default
    deliveryFee: number;                // ₹0 takeaway/dinein; else the SERVER courier quote, ₹0 when free delivery applies
    gst: number;                        // foodGst + packagingGst, paise-exact
    foodGst: number;                    // 5% on the pre-GST net food
    packagingGst: number;               // 5% on packagingFee
    cgst: number;                       // half of gst, paise-split: cgst + sgst === gst exactly
    sgst: number;
    lineSnapshots: PricingLineSnapshot[]; // per-line pre-GST price evidence
    discount: number;                   // coupon discount
    loyaltyDiscount: number;            // LEGACY: retired 2026-11-20 Grill Coins discount; 0 on new orders
    grandTotal: number;                 // paise-exact total (exactly the sum of its legs)
    pricingDegraded: boolean;           // true only when a default input was used; catalog failures refuse (503), never degrade
    freeDeliveryApplied: boolean;       // true when the pre-discount subtotal ≥ the threshold
    freeDeliveryThresholdPaise: number; // Rs.300 = 30_000 (FREE_DELIVERY_THRESHOLD_PAISE, taxRates.ts), enforced server-side
    split: {
      courierFeePaise: number;          // courier fee the customer paid (the brand keeps it)
      courierCostPaise: number;         // the actual courier quote; brand cost when delivery is free
      deliverySubsidyPaise: number;     // the part of courierCostPaise the brand absorbs
      brandCommissionPaise: number;     // 5% of the pre-GST net food
      brandCommissionGstPaise: number;  // 18% GST on the commission
      branchTransferPaise: number;      // branch earnings after courier fee and commission
      totalAmountPaise: number;         // charged total in paise (reconciles the split)
    };
  };
  payment: {
    method: 'razorpay' | 'cash';
    status: 'pending' | 'paid' | 'failed' | 'refunded' | 'partially_refunded';
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    royaltyRetained?: number;           // Amount kept in Brand Master Account
    branchTransferred?: number;         // Net amount routed to Branch Linked Account
  };
  // Persisted order-status object (DeliveryStatusMeta in
  // functions/src/modules/orders/orderStatus.ts) written by bumpOrderStatus and
  // the capture/webhook lanes. Partner API input keys (pending, accepted,
  // preparing, ready, out_for_delivery, delivered, cancelled; legacy aliases
  // placed and ready_for_pickup) map through PARTNER_TO_DELIVERY /
  // resolveStatusMeta, and dine-in/takeaway get fulfillment-specific codes.
  // Old documents may still carry a legacy bare-string status; readers tolerate
  // and normalize it like a code.
  status: {
    code:
      | 'PLACED'
      | 'CONFIRMED'
      | 'PREPARING'
      | 'READY_FOR_PICKUP'
      | 'OUT_FOR_DELIVERY'
      | 'DELIVERED'
      | 'CANCELLED'
      | 'READY_TO_SERVE'
      | 'COMPLETED'
      | 'PICKED_UP';
    label: string;                      // e.g. "Order placed", "Ready to serve"
    kind: 'upcoming' | 'in_progress' | 'completed' | 'cancelled' | 'failed' | 'unknown';
    terminal: boolean;                  // true for DELIVERED / COMPLETED / PICKED_UP / CANCELLED
  };
  petpooja?: {
    petpoojaOrderId?: string;
    status: 'pending' | 'pushed' | 'accepted' | 'rejected' | 'failed';
    lastSyncAt: Timestamp;
  };
  porter?: {
    // HISTORICAL: the retired Porter integration's order sub-object. Kept so legacy
    // orders still parse; new bookings only write it if an operator explicitly
    // re-arms Porter with PORTER_ENABLED="true" (which re-arms full dispatch —
    // no history-only mode).
    orderId?: string;
    trackingUrl?: string;
    driverName?: string;
    driverPhone?: string;
    status?: 'quoted' | 'driver_assigned' | 'in_transit' | 'delivered' | 'cancelled';
  };
  // Multi-Provider Delivery Dispatch (Borzo / Shadowfax / restaurant in-house rider)
  dispatchProvider?: 'borzo' | 'shadowfax' | 'porter'; // 'porter' only if re-armed via PORTER_ENABLED="true"
  dispatchOrderId?: string;                            // Provider order id (porterOrderId kept as legacy alias)
  dispatchStatus?: 'dispatch_pending' | 'dispatched' | 'dispatch_failed' | 'manual_pending' | 'cancelled_by_store' | 'needs_reconciliation' | 'needs_review'; // exact DispatchStatus union (dispatch/types.ts)
  dispatchType?: string;                               // "manual_branch_terminal" when staff assigns restaurant in-house rider via POST /orders/manualDispatch (never customer pickup)
  deliveryStatus?: 'dispatched' | 'in_transit' | 'delivered' | 'rider_cancelled' | 'needs_review' | 'dispatch_failed'; // free-form in Firestore; historical rows may carry 'quoted' or 'cancelled'
  riderName?: string;
  riderPhone?: string;
  riderVehicleNumber?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```

### `support_tickets/{ticketId}`
```typescript
// Source of truth: functions/src/modules/tickets/tickets.service.ts
// (TicketStatus / TicketTier / TicketTimelineEvent / createTicket) and
// ticketReminder.scheduler.ts (escalation ladder).
interface SupportTicket {
  id: string;
  ticketNumber: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  orderId: string | null;              // validated order id, or null
  branchId: string;
  category: 'wrong_item' | 'late_delivery' | 'food_quality' | 'payment_issue' | 'app_bug' | 'general_inquiry';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'open' | 'in_progress' | 'escalated' | 'resolved' | 'closed';
  subject: string;
  description: string;
  // Evidence must be an https URL inside support-evidence/{customerId}/ of
  // this deployment's Storage bucket; anything else is refused at create.
  attachments: string[];
  // Upward-only ladder: branch -> brand_support -> developer_team.
  assignedTo: {
    tier: 'branch' | 'brand_support' | 'developer_team';
  };
  timeline: Array<{
    id?: string;                       // stable event/dedupe id
    action: string;
    actorId?: string;
    actorName?: string;
    actorRole: string;
    message?: string;
    visibility?: 'customer' | 'internal';
    timestamp: string;                 // ISO 8601
  }>;
  diagnostics: {
    razorpayPaymentId?: string;
    porterOrderId?: string;
    petpoojaOrderId?: string;
    errorStack?: string;
    clientAppVersion?: string;
    deviceInfo?: string;
  };
  branchReminderSent: boolean;
  // Set when the inactivity scheduler moves the ticket up a tier.
  escalationTier?: 'branch' | 'brand_support' | 'developer_team';
  pendingEscalationAlertId?: string | null;
  pendingEscalationTier?: string | null;
  escalationAlertSentEventId?: string | null;
  lastEscalationAlertSentAt?: Timestamp | null;
  // A refund path writes the money receipt object; the no-money staff path
  // writes a plain note string. Never client-writable.
  resolution?: string | {
    action: 'full_refund' | 'partial_refund' | 'discount_coupon' | 'explanation';
    amount: number;
    couponCode: string | null;
    refundResult?: unknown;
    resolvedBy: string;
    resolvedByName: string;
    notes: string;
    resolvedAt: Timestamp;
  };
  // Short-lived resolution lease; deleted when the resolution commits.
  resolutionClaim?: { actorUid: string | null; claimedAt: number };
  // Durable in-flight refund marker, written before money moves.
  pendingResolution?: {
    refundRequestId: string;
    action: string;
    amount: number | null;
    amountRupees: number | null;
    amountPaise?: number | null;
    razorpayPaymentId: string | null;
    gatewayRefundId: string | null;
    refundId: string | null;
    status: 'pending' | 'settled';
    refundResult?: unknown;
    markedAt: number;
  };
  lastActivityAt: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```

Internal staff notes live in the subcollection
`support_tickets/{ticketId}/staff_notes/{eventId}`; the parent `timeline` only
carries a text-free `visibility: "internal"` marker for them.

### `payment_audits/{auditId}`

Heterogeneous, append-only audit collection (brand-readable in `firestore.rules`).
There is no single `PaymentAudit` interface: the document id prefix encodes the
writer, and `action` (or `event` on webhook claims) identifies the row. Never
store raw customer/operator free text here — refund reasons and gateway error
messages are kept as a length plus a SHA-256 digest only.

```typescript
// (a) Razorpay payment-webhook idempotency claim — payments/webhookHandler.ts
//     doc id: aud_evt_<eventId> (sanitized; oversize/unsafe ids hash to aud_evt_h_<digest>)
interface PaymentWebhookClaimAudit {
  eventId: string;
  event: string;                        // Razorpay event type
  claimedAt: number;                    // epoch ms lease stamp
  completedAt: Timestamp | null;        // null until the event finishes
}

// (a2) RazorpayX payout-webhook idempotency claim — payouts/payoutWebhook.ts
//      doc id: aud_payout_evt_<eventId>
interface PayoutWebhookClaimAudit extends PaymentWebhookClaimAudit {
  ignored?: boolean;                    // unhandled payout event acknowledged without side effects
  payoutRecordId?: string;              // payout record matched and updated
  razorpayPayoutId?: string;
  payoutStatus?: string;                // status applied to the payout record (e.g. processed, reversed, failed)
}

// (b) Capture audit — payments/razorpay.service.ts finishVerifiedPayment
//     doc id: aud_<epochMs>_<razorpayPaymentId first 10 chars>
interface PaymentCapturedAudit {
  orderId: string;
  razorpayOrderId: string | null;
  razorpayPaymentId: string;
  status: 'success';
  action: 'payment_captured';
  amountPaise: number | null;
  transferResult: unknown;
  createdAt: Timestamp;
}

// (c) Refund audit — payments/razorpay.service.ts autoRefund
//     doc id: aud_rfnd_<epochMs>_<refundId>
interface RefundProcessedAudit {
  orderId: string;
  razorpayPaymentId: string;
  refundId: string;
  amountRupees: number | null;
  action: 'refund_processed';
  reasonRedacted: true;                 // raw reason stays on payment_refund_requests/{prfnd_*}, client-denied
  reasonLength: number;
  reasonHash: string | null;            // sha256(reason), first 32 hex chars
  refundRequestId: string | null;
  createdAt: Timestamp;
}

// (d) Failed-mint coupon-release audit — payments/razorpay.service.ts compensateDefinitiveCouponMintFailure
//     doc id: aud_mint_<orderId>_<sha256(idempotencyKey) first 24 hex chars>
interface CouponReleasedAfterGatewayRefusalAudit {
  orderId: string;
  action: 'coupon_released_after_gateway_refusal';
  gatewayStatus: string;
  paymentIntentHash: string;
  errorMessageHash: string;             // sha256(errorMessage), first 32 hex chars
  errorMessageLength: number;
  fenceCleared: boolean;
  reason: 'gateway_mint_refused';
  createdAt: Timestamp;
}
```

### `dev_error_snapshots/{snapshotId}`
```typescript
interface DevErrorSnapshot {
  id: string;
  // 'porter' stays in the union so legacy retired-provider snapshots keep parsing
  // (matches functions/src/core/errors.ts:7); new Porter captures occur only if re-armed.
  source: 'payments' | 'petpooja' | 'porter' | 'dispatch' | 'tickets' | 'notifications' | 'auth' | 'system';
  severity: 'low' | 'medium' | 'high' | 'p0_critical';
  message: string;
  orderId?: string;
  branchId?: string;
  customerId?: string;                  // PII Masked in external webhooks (e.g. cu****12)
  errorStack?: string;
  context?: Record<string, unknown>;
  createdAt: Timestamp;
}
```

### `chats/{pairId}/messages/{messageId}`
```typescript
interface StaffMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: string;
  text: string;
  orderReferenceId?: string;
  ticketReferenceId?: string;
  createdAt: Timestamp;
}
```
