# BURGONOMICS — Order Flow Lifecycle & State Machine (Layer 3 Constraint)

> **Reference Specification**: State machines, 3-way fulfillment lifecycles, Razorpay prepaid payments with central collection and monthly franchise statements (Route retired 2026-11-30), and cancellation flows.

---

## 1. 🔄 Order State Machine

```
               [PLACED] (checkout initiated / payment authorized)
                  │
                  ▼
              [CONFIRMED] (KOT pushed to Petpooja / POS acknowledged)
                  │
                  ▼
              [PREPARING] (grilling in kitchen)
                  │
                  ▼
        [READY_FOR_PICKUP] (assembled & packed)
                  │
      ┌───────────┴────────────────────────┐
      │ (Delivery)                         │ (Dine-In)
      ▼                                    ▼
[OUT_FOR_DELIVERY] (courier en route)  [READY_TO_SERVE] (dine-in only)
      │
      ▼
  [DELIVERED] (terminal)

Takeaway collection reuses [READY_FOR_PICKUP]; the tracking screen shows the real
order reference. [CANCELLED] is terminal. These are the persisted literals from
`functions/src/modules/orders/orderStatus.ts` (PLACED/CONFIRMED/PREPARING/
READY_FOR_PICKUP/OUT_FOR_DELIVERY/DELIVERED/CANCELLED, plus the dine-in
READY_TO_SERVE/COMPLETED forks and the takeaway PICKED_UP fork; see
`references/firestore_schema.md` for the full Order.status vocabulary); partner
keys such as `accepted`/`ready` are internal inputs, not customer-facing state codes.
```

---

## 2. 🍔 Fulfillment Modes & Invariants

1. **🛵 Delivery**:
   - Requires verified street address and GPS coordinates.
   - Triggers a real-time courier fee quote at checkout (multi-provider dispatch: Borzo / Shadowfax, cheapest serviceable wins — see `references/delivery_routing.md`; providers without credentials are skipped, not simulated. Porter is **retired**: it only participates if an operator explicitly re-arms it with `PORTER_ENABLED="true"`, which re-arms FULL dispatch — there is no history-only mode). Delivery is free for the customer once the pre-GST gross food subtotal reaches Rs.300 (`FREE_DELIVERY_THRESHOLD_PAISE` in `functions/src/modules/payments/taxRates.ts`); below that, the delivery fee is the live multi-provider courier quote, never a static rate card.
   - Partner POS features a dispatch screen (Borzo / Shadowfax) to dispatch the courier upon reaching `ready`; the restaurant may instead assign its own in-house rider via `POST /orders/manualDispatch` (`deliveryStatus: "dispatched"`, `dispatchType: "manual_branch_terminal"`) — a restaurant-driven delivery, never customer pickup.
2. **🛍️ Takeaway**:
   - Customer chooses pickup outlet and sees dynamic preparation ETA (e.g. 10–15 mins).
   - No pickup PIN is generated or displayed. The tracking screen shows the real order reference (`orderNumber` / `shortCode`) for counter collection. The only 4-digit secret in the system is the **delivery** handover OTP (`deliveryOtpHash`), which applies to delivery orders only.
   - Zero delivery fee.
3. **🍽️ Dine-In**:
   - Frictionless in-store ordering without table number input friction.
   - Order sent directly to the branch kitchen KOT. The fulfillment marker is read from `fulfillmentType` / `orderType` / `fulfillment` as the string `"dinein"` (not a nested object). Customer collects with the order number / dining token.

---

## 3. 💳 Payment & Settlement Flow
- **Razorpay Pre-paid**:
  - `POST /payments/createPaymentOrder` creates the Razorpay order; the amount is recomputed server-side and the full payment is collected centrally by Panchtatva Foods. There is no per-order Route transfer: the brand retains 5% of pre-GST net food plus 18% GST on the commission and the customer-paid courier fee; a 2.36% gateway fee is charged to the branch on online net after refunds, and completed cash and counter-UPI sales carry a separate 5% + GST commission. The remainder is paid to the franchise from the month-end statement (see `backend_upgrade_spec.md` §3.1).
  - The **`payment.captured` webhook is the authoritative confirmation**: it writes the `CONFIRMED` literal (never `accepted`) and pushes KOT once. Client `verifyPayment` is a guarded, idempotent shim for the same path.
- **Cash / Pay at Counter**:
  - Cash is a COUNTER lane only (takeaway/dine-in), and only for a branch that has enabled `cashOnDelivery`: the order is confirmed with `payment.status: 'pending'` and settled at the counter. Delivery is ONLINE-ONLY (owner policy 2026-11-26): a delivery cash order is refused with HTTP 409 `COURIER_COD_DISABLED` (`assertCashOnDeliveryAllowed` in `functions/src/modules/payments/branchPricing.ts`) regardless of the branch cash switch or cap.
  - Direct client creation of `customerId: 'cust_walkin'` is denied for every role and payment state; walk-ins must use the server-priced `POST /orders/createWalkIn` path (supports `tender: "cash" | "upi"`; completed cash and counter-UPI sales are settled in the month-end franchise statement per `settlementMath.ts`). Ordinary customer creation and the counter-cash path remain unchanged.
- **Refunds are parked, not automatic**:
  - A Petpooja cancel/86ing after payment writes a `PENDING` refund request (`refunds/refund_pos_cancel_<orderId>`) plus `payment.refundStatus: PENDING_APPROVAL` for staff approval — per the recorded 2026-09-23 decision there is no human-less refund.
  - The inbound cancel webhook never calls `autoRefund`; ticket/staff refunds use the authorised refund service (captured-state, cumulative and idempotency guards apply).

### 3.1 Customer cancellation (F24) — owner window, server-owned (deployed 2026-11-19)

The customer can cancel only through the server route `POST /orders/customerCancel`
(`requireAuth` only, deliberately NOT in the App Check allowlist so the customer flow
needs no App Check token).

- **Window**: cancellable only while the order is non-terminal and its status rank is
  ≤ `PREPARING`, **and** no rider is assigned. `CUSTOMER_CANCEL_MAX_RANK = 2` over
  `STATUS_RANK` (PLACED/ORDER_PLACED/PENDING 0, CONFIRMED/ACCEPTED 1, PREPARING 2,
  READY/READY_FOR_PICKUP 3, PICKED_UP 4, OUT_FOR_DELIVERY 5; an unranked status refuses).
  Once a rider is assigned, or the order is ready/picked-up/out-for-delivery, the route
  answers 409. The rider guard is `riderName`/`riderPhone` present OR `deliveryStatus in
  (dispatched, driver_allocated, rider_assigned, in_transit)`.
- **Server-first**: the customer client calls the server FIRST and releases local state
  only after confirmation (UID guards kept). Rules deny direct client cancellation in
  every mirror — the customer order-write arm accepts only `whatsappOptIn`+`updatedAt`.
  A client that still mocks only `firebase/firestore` therefore fails: cancel is no
  longer a local write.
- **Atomicity**: ownership and state are rechecked on the fresh order inside the same
  transaction; retries are idempotent (coin restore is a no-op at launch) and a
  rider-bearing booking records durable provider-cancel intent through the shared
  `applyCancelSideEffects` helper (writes `dispatchPendingCancel` before the wire call,
  excludes delivered bookings).

---

## 4. 📦 Delivery Handover & Customer OTP (Approved Contract, 3 Nov 2026)

1. **Deterministic v2 Delivery Codes**:
   - Server-minted delivery codes carry `deliveryOtpVersion: 2`.
   - The 4-digit code is derived deterministically from domain-separated HMAC of the canonical Firestore document ID with `OTP_HMAC_SECRET` (`burgonomics:delivery-otp:v2\0<canonicalOrderId>`), mapping to 1000–9999 (never leading zero).
   - Stored in Firestore as salted verifier `deliveryOtpHash: HMAC(OTP_HMAC_SECRET, "v2:" + canonicalOrderId + ":" + otp)` with `deliveryOtpVersion: 2`. Plaintext is never persisted.
   - Both client payment verification and webhook-first confirmation share the same mint logic; an existing hash is never overwritten.

2. **Owner-Only Repeatable Retrieval (`POST /orders/deliveryOtp`)**:
   - Endpoint uses revoked-token-checked `requireAuth` and strict canonical customer ownership (`customerId` primary; unambiguous legacy `userId` fallback only when `customerId` is absent and non-conflicting; denies guest, walk-in, staff, and admin bypass).
   - Read-only, no-store/private cache-control, no mutations or lockout resets.
   - Returns genuine code only for active paid delivery orders with server Razorpay capture proof and unconsumed v2 code.
   - Historical unversioned random codes return `LEGACY_OTP_UNAVAILABLE` byte-for-byte untouched (no replacement or brute-force).
   - Never logs, exposes via URLs, or stores plain code on public documents.

3. **Atomic Staff Handover Transaction (`POST /orders/verifyDeliveryOtp`)**:
   - Single atomic transaction: branch authorization recheck (with fallback to `admins/{uid}` carrying `branchIds`), payment and active delivery lifecycle guard (`assertDeliveryOtpOrderActive`), and serialized guess attempts.
   - Invalid attempts commit incremented attempt counter before throwing; 3-attempt lockout (15 min). Lockout expiry resets prior attempts so the first attempt after expiry does not immediately re-lock.
   - Successful verification atomically sets `DELIVERED` terminal status, burns `deliveryOtpHash` and legacy plaintext `deliveryOtp`, stamps `deliveryOtpConsumedAt`, and resets attempt counters.
   - `verifiedByStaff` binds to authenticated staff identity (`caller.email || caller.uid`).
   - Concurrency: only one verification can succeed; competing cancellation/terminal state wins.
