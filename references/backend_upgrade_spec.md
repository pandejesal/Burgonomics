# BURGONOMICS BACKEND UPGRADE — MASTER SPECIFICATION (Layer 3 Reference)

> **Architecture Target:** Firebase Cloud Functions v2 (Blaze in `asia-south1`), Cloud Firestore, Petpooja POS, Multi-Provider Dispatch (Borzo/Shadowfax **adapters** - Borzo has a configured production profile and a read-only production quote verified 2026-12-21, with live booking/callback use pending wallet funding and the full functions rollout; Shadowfax is contract-gated and stays out of the fan-out until `SHADOWFAX_CONTRACT_VERIFIED=true`, `SHADOWFAX_HMAC_CONFIRMED=true` and a production webhook secret; Porter **retired**, opt-in via `PORTER_ENABLED="true"`; restaurant in-house riders via `/orders/manualDispatch`), central Razorpay collections with 5% + GST brand commission in monthly franchise statements (Razorpay Route retired 2026-11-30; see §3.1), Support Ticket Escalator, FCM, and Capacitor Native iOS/Android Apps.
> **Source of Truth:** Interpretable Context Methodology (ICM) — Authoritative Execution Plan.

---

## 1. Executive Architecture Overview

```mermaid
flowchart TD
    subgraph Clients["Native Mobile Clients (Capacitor iOS & Android)"]
        CA["Customer App (burgonomics-foundation-core)\n- Order Placement & Live Tracking\n- Ticket Raiser & Issue Reporting\n- Phone Auth & Address Management"]
        PA["Partner POS & Admin App (burgonomics-partner)\n- Live Orders & KOT Stream\n- Dispatch Panel (Borzo / Shadowfax adapters / in-house rider)\n- Support Ticket Resolution & Escalator\n- Dev Diagnostics Console"]
    end

    subgraph FirebaseCloud["Firebase Platform (Blaze Plan - asia-south1 Mumbai)"]
        subgraph Functions["Firebase Cloud Functions v2 (TypeScript in /functions)"]
            F_RP["payments: createOrder / verifyPayment / autoRefund (Route split retired)"]
            F_PP["petpooja: syncMenu / pushOrder / petpoojaWebhook / stockWebhook"]
            F_DISP["dispatch (multi-provider): quote / book / rebook / cancel / borzo & shadowfax webhooks / manualDispatch"]
            F_PR["porter (RETIRED, opt-in): getQuote / bookRider / porterWebhook / rebookRider — cold unless PORTER_ENABLED='true'"]
            F_TICKETS["tickets: createTicket / resolveTicket / escalateTicket / reminderCron"]
            F_FCM["notifications: dispatchFCM / audioAlarmTrigger"]
            F_AUTH["auth: setClaims / assignRole / revokeRole / migrateGuest / verifyBonusEligibility (read-only; minter retired)"]
        end

        subgraph DB["Cloud Firestore (Real-time NoSQL)"]
            COL_ORDERS["orders/{orderId}"]
            COL_BRANCHES["branches/{branchId}"]
            COL_PRODUCTS["products/{productId}"]
            COL_USERS["users/{uid}"]
            COL_TICKETS["support_tickets/{ticketId}"]
            COL_NOTIFS["users/{uid}/notifications"]
            COL_AUDIT["payment_audits/{id}"]
            COL_DEVLOGS["dev_error_snapshots/{id}"]
        end

        subgraph Sched["Cloud Scheduler"]
            CRON_PP["Hourly Petpooja Menu Sync"]
            CRON_RETRY["Order Push Retry Queue Worker"]
            CRON_TICKETS["60-Minute Ticket Inactivity Reminder Worker"]
        end
    end

    subgraph External["External Service Gateways"]
        GW_RP["Razorpay PG (central collection to Panchtatva Foods; no Route transfers)"]
        GW_PP["Petpooja POS API (Menu V1 & Push Order V1)"]
        GW_DISP["Borzo & Shadowfax Logistics APIs (Cheapest-Wins Dispatch)"]
        GW_PR["Porter Logistics API (Quote & Dispatch) — RETIRED partner; reachable only when explicitly re-armed"]
        GW_FCM["Firebase Cloud Messaging (APNS & FCM)"]
        GW_DEV["Slack / Discord Webhooks (P0 Developer Alerts)"]
    end

    %% Client Interactions
    CA -->|Hosted Razorpay Checkout (web layer) / Phone Auth| F_RP
    CA -->|Submit Issue / Raise Ticket| F_TICKETS
    CA -->|Live Order Tracking & Menu Stream| DB
    PA -->|Dispatch via Borzo / Shadowfax / in-house rider| F_DISP
    PA -.->|Porter legacy / opt-in dispatch (if re-armed)| F_PR
    PA -->|Resolve / Refund / Escalate Ticket| F_TICKETS
    PA -->|Dev Diagnostics & Logs Review| DB

    %% Backend Flows
    F_RP <-->|Create Order / Verify HMAC / Refunds| GW_RP
    F_PP <-->|Hourly Ingestion / KOT Push / 86ing Webhooks| GW_PP
    F_DISP <-->|Parallel Quotes & Driver Dispatch| GW_DISP
    F_PR <-->|Fare Quotes & Driver Dispatch (opt-in only)| GW_PR
    F_TICKETS -->|Alert Dev Team on Technical Failures| GW_DEV
    F_FCM -->|Push Triggers & Loud Audio Alerts| GW_FCM

    %% Database Writes
    F_RP -->|Update Payment Status & Commission Records| COL_ORDERS
    F_PP -->|Update KOT / Kitchen Status| COL_ORDERS
    F_DISP -->|Update Dispatch Status & Rider Tracking| COL_ORDERS
    F_PR -->|Update Porter Rider Tracking (retired provider; historical/opt-in orders)| COL_ORDERS
    F_TICKETS -->|Manage Ticket State & Audit Trail| COL_TICKETS
    CRON_PP -->|Update Menu Items & Modifiers| COL_PRODUCTS
```

---

## 2. Core Decisions Matrix (Authoritative Grill Ledger)

| Dimension | Decision | Detailed Rationale & Mechanism |
| :--- | :--- | :--- |
| **Backend Runtime** | **Firebase Cloud Functions v2 (Blaze, `asia-south1`)** | Native Firestore triggers, Cloud Scheduler, zero cross-cloud latency to Indian gateways (Petpooja, Borzo/Shadowfax dispatch, Razorpay). Decommissions Netlify Functions. |
| **Client Target** | **Mobile Native Only (iOS & Android via Capacitor)** | Pure App Store & Play Store native builds with native `@capacitor/push-notifications`, `@capacitor/geolocation`, and hosted Razorpay Checkout in the web layer (no native Razorpay SDK or `capacitor-razorpay` dependency). |
| **Project Structure** | **Root `/functions` Package** | Unified TypeScript backend codebase serving both Customer and Partner apps against a single Firestore database. |
| **Franchise Commission** | **5% + GST brand commission (monthly statement)** | Owner decision 2026-11-30, confirmed 2026-12-06: all outlets are franchise-owned and all online money is collected centrally by Panchtatva Foods. The brand retains 5% of the pre-GST net food value plus 18% GST on that commission, and keeps the customer-paid courier fee; the remainder is the net payable to the franchise in the month-end statement. Counter cash stays at the outlet and is informational only. The flat monthly fee was retired 2026-11-30; Razorpay Route per-order transfers are retired — payouts are manual, recorded in `settlement_payments`, and require the franchise's bank details. See §3.1. |
| **Ticketing System** | **Customer Ticket Raiser + 3-Tier Escalator** | Customer raises ticket (auto-assigned to Branch Manager). Branch Manager resolves with full/partial refunds or coupons, or manually escalates to **Brand Owner**, **Support Team**, or **Developer Team**. 60-minute inactivity re-ping alert for branches. |
| **Dev Diagnostics** | **Error Snapshots + Dev Console** | Dev Team tickets automatically capture failed API payloads, Razorpay IDs, provider dispatch status, and Petpooja response codes with optional Slack/Discord webhook alerts for P0 bugs. |
| **Petpooja POS** | **Event Push + Instant 86ing Webhook + Staff-Approved Refund Requests** | Pushes orders on payment confirmation with exponential backoff retries (5m, 10m, 20m, 40m; max 4 attempts in `retryBackoff.ts`, superseding the earlier 1m/5m/30m draft). Item out-of-stock webhooks instantly disable items. Kitchen item rejection/cancellation post-checkout never auto-refunds: it parks a `PENDING` refund request (`refunds/refund_pos_cancel_<orderId>`) and sets `payment.refundStatus: PENDING_APPROVAL` for staff approval (recorded 2026-09-23 decision; `order_flow.md` §3). |
| **Delivery Dispatch** | **Borzo / Shadowfax multi-provider router + restaurant in-house riders** | Customer pays the best serviceable Borzo/Shadowfax quote at checkout (parallel quote fan-out, cheapest serviceable wins - see `delivery_routing.md`; Borzo has a configured production profile and a read-only production quote verified 2026-12-21, with live booking/callback use pending wallet funding and the full rollout; Shadowfax stays out of the fan-out until `SHADOWFAX_CONTRACT_VERIFIED=true`, `SHADOWFAX_HMAC_CONFIRMED=true` and a production webhook secret). Staff dispatch from the Partner dispatch panel; if no provider is serviceable or staff prefers it, the restaurant assigns its **own rider** via `POST /orders/manualDispatch` (`deliveryStatus: dispatched`, `dispatchType: "manual_branch_terminal"`) — that is a restaurant-driven delivery, never customer pickup. **Porter is retired: quotes, paid booking and rebooking only exist when the operator explicitly sets `PORTER_ENABLED="true"`; there is no history-only mode.** Rider-cancellation alerts carry a 1-click rebook / restaurant in-house delivery path; fare drift is staff-confirmed per the router. |
| **Payments** | **Razorpay Dual Verification + Counter Cash + Staff-Approved Refunds** | Server-created Razorpay orders, HMAC signature verification, idempotent webhooks (`payment.captured`/`order.paid`), full & partial refund support (human-approved, never automatic on POS cancel), and counter-only cash/UPI for takeaway & dine-in (delivery is online-only; courier COD returns `409 COURIER_COD_DISABLED`). |
| **Push Notifications** | **FCM + Firestore Notifications + Loud POS Audio** | High-priority native push notifications, in-app notification center, and looping audio alarm on Partner POS for new orders. |
| **Auth & RBAC** | **Firebase Phone OTP (Customer) + Registry RBAC (Partner)** | Secure SMS OTP for buyers; the `admins/{uid}` registry is the sole role and scope authority for POS & strict Firestore security rules, using the 8 canonical role strings `brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`, `branch_staff`, `driver`, `customer`. The same strings are mirrored into custom claims for display only; claims are never consulted for Firestore or Express authorization. Older assign-time spellings (`branch_manager`, `cashier`, `kitchen_staff`, `superadmin`, `support_agent`) are normalized to those roles at claim-assignment time, never stored as claims. |
| **Sandbox & Secrets** | **dotenv-injected env (`functions/.env`) + fail-closed boot** | The Firebase CLI injects `functions/.env` as plain environment variables at deploy time and the code reads `process.env` (no `defineSecret`/`runWith({ secrets })`); production boot refuses mock or missing gateway keys instead of falling back. |

---

## 3. Deep Component Specifications

### 3.1. Franchise settlement — central collections, commission, monthly statement (Route retired)

All outlets are franchise-owned, and **all online money is collected centrally
by Panchtatva Foods** (owner decision 2026-11-30, confirmed 2026-12-06). From
those collections the brand retains:

- **5% of the pre-GST net food value** as brand commission;
- **18% GST on that commission**;
- **the customer-paid courier fee** (Borzo / Shadowfax), which is retained by
  the brand and never paid to the franchise. On a completed cash delivery the
  outlet collected that fee in cash, so it is recovered in the statement
  (`cashCourierFeePaise`); pending cash orders are noted and recovered when the
  month is regenerated after completion.
- **a separate 5% + 18% GST commission on completed cash AND counter-UPI
  walk-in sales** (owner decision 2026-12-06; confirmed by Aditya Dave
  2026-12-07), summed over the month and settled in the same statement
  as its own line (`cashCommission*`); if it exceeds the online payable the
  branch owes the balance;
- **the 2.36% Razorpay gateway fee** (2% + 18% GST) on online **net after
  refunds**, charged to the branch; a refund reverses the fee on the refunded
  amount (`gatewayFeePaise`).

The remainder is the **net payable to the franchise**. It is paid after
month-end against the franchise statement, not per order. **Cash and counter-UPI
food money stays at the outlet**; it is not part of the online payable. Completed
cash and counter-UPI sales carry the separate commission above. The flat monthly
fee was **retired
2026-11-30**. **Razorpay Route per-order transfers are retired**. No payout
rail is live by default: the RazorpayX payout worker
(`functions/src/modules/payouts/*`, with the `monthlyBranchPayouts` scheduler)
exists behind `RAZORPAYX_PAYOUTS_ENABLED` / `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED`,
both default `false` and fail-closed (`functions/ASSUMPTIONS.md`). With it
disabled, `POST /settlements/markPaid` only records a payment reference and date
in the `settlement_payments` ledger — no money moves through the app. The
franchise's bank details are required for the manual payout; see
`PRODUCTION_RUNBOOK.md` §1d for the month-end flow.

#### 1. Split calculation

```ts
// LEGACY: loyalty was retired 2026-11-20; loyaltyDiscount is 0 for new orders.
const netFoodPaise = Math.round((foodSubtotal - discount - loyaltyDiscount) * 100);
const commission = brandCommissionForPreGstNetFood(netFoodPaise); // 5% of pre-GST netFood + 18% GST
const customerCourierPaise = Math.round(customerDeliveryFee * 100); // 0 when free
const branchTransferPaise =
  grandTotalPaise - customerCourierPaise - commission.totalPaise; // net payable to the franchise
```

Free delivery applies when the **gross food subtotal** is at least Rs.300
(30,000 paise): the customer pays Rs.0 delivery and the courier quote is stored
as `deliverySubsidyPaise`, a brand cost. Below the threshold the customer pays
the server quote and the brand keeps it to pay the courier.

> Commission helpers (`functions/src/modules/payments/brandCommission.ts`):
> `brandCommissionForPreGstNetFood` is the current exclusive-model helper and
> `brandCommissionForTotalNetFood` is the exactly-summed month-statement helper.
> `brandCommissionForNetFood` (`netFoodPaise / (1 + GST_RATE)`) is the LEGACY
> GST-inclusive extraction kept only for legacy orders without
> `pricing.taxModel`.

#### 2. Refunds

Refunds reduce the captured amount; the statement pro-rates the commission and
the customer-paid courier by the net-collected ratio and zeroes both on a full
refund. Razorpay Route transfer/reversal calls are not part of the live path
(`attemptRouteTransfer` is a retired stub).

---

### 3.2. Support Ticketing & Multi-Tier Escalation System

#### 1. Customer Ticket Raiser (Customer App)
- **Entry Points**:
  - `Order Details Screen` → "Need Help with this Order"
  - `Profile / Drawer` → "Help & Support" → "Raise a New Ticket"
- **Categories**:
  - `wrong_item` (Missing or incorrect item delivered)
  - `late_delivery` (Delivery significantly delayed)
  - `food_quality` (Taste, hygiene, or packaging damage)
  - `payment_issue` (Charged but order not placed, refund pending)
  - `app_bug` (App crash, UI error, coupon failure)
  - `general_inquiry` (Franchise, general feedback)
- **Data Model (`support_tickets/{ticketId}`)**:
  ```ts
  interface SupportTicket {
    id: string;
    ticketNumber: string; // e.g. "TICK-2026-8942"
    customerId: string;
    customerName: string;
    customerPhone: string;
    orderId?: string;
    branchId: string;
    category: TicketCategory;
    priority: "low" | "medium" | "high" | "urgent";
    status: "open" | "in_progress" | "escalated" | "resolved" | "closed";
    subject: string;
    description: string;
    attachments: string[]; // Firebase Storage URLs
    assignedTo: {
      tier: "branch" | "brand_support" | "developer_team";
      assigneeId?: string;
      assigneeName?: string;
    };
    timeline: TicketEvent[];
    resolution?: {
      // LEGACY/refused: "loyalty_credit" survives only for historical tickets;
      // tickets.service.ts refuses it (refuseRetiredLoyalty) since loyalty was retired 2026-11-20.
      action: "full_refund" | "partial_refund" | "discount_coupon" | "loyalty_credit" | "explanation";
      amount?: number;
      couponCode?: string;
      resolvedBy: string;
      resolvedAt: Timestamp;
      notes: string;
    };
    diagnostics?: {
      razorpayPaymentId?: string;
      porterOrderId?: string;      // kept for historical Porter tickets; provider is retired
      // (the committed snapshot source union still lists "porter" so legacy rows parse)
      petpoojaOrderId?: string;
      errorStack?: string;
      clientAppVersion?: string;
      deviceInfo?: string;
    };
    createdAt: Timestamp;
    updatedAt: Timestamp;
    lastActivityAt: Timestamp;
    branchReminderSent: boolean;
  }
  ```

#### 2. Branch Manager Resolution (Partner App)
- Real-time alert in Partner POS when a customer raises an order issue.
- **Resolution Options**:
  1. **Instant Full Refund**: Issues 100% refund via Razorpay with Route transfer reversal (transfer reversal is historical; no transfers exist since the Route retirement, §3.1).
  2. **Instant Partial Refund**: Selects specific missing/damaged items, computes amount, executes partial Razorpay refund.
  3. **Goodwill Coupon**: Issues a custom promo coupon (e.g. ₹100 OFF next order). Loyalty-point credit is retired (2026-11-20) and must not be offered.
  4. **Chat & Explanation**: Sends message to customer in-app ticket conversation.

#### 3. Escalator & Inactivity Reminder
- **60-Minute Inactivity Cron**: A scheduled Cloud Function checks for tickets with `status: "open"` and `assignedTo.tier: "branch"` created >60 minutes ago without activity. Dispatches high-priority reminder notification & sound alert to the branch manager.
- **Manual Escalation Buttons in Partner POS**:
  - **[ 🏢 Escalate to Brand Support ]**: For major customer disputes, franchise policy questions, or brand-level compensation.
  - **[ 💻 Escalate to Developer Team ]**: For app crashes, payment transaction drops, POS sync errors, or webhook failures.

#### 4. Developer Team Diagnostics Pipeline
- When a ticket is escalated to `developer_team`:
  - The backend automatically attaches an `errorSnapshot` (capturing failed API payloads, Razorpay IDs, dispatch provider status, Petpooja KOT responses, and client stack traces; the source union still lists `"porter"` so legacy Porter rows keep parsing - the provider itself is retired).
  - Saved to `dev_error_snapshots/{id}`.
  - Dispatches an automated alert to the Developer Slack / Discord Webhook channel `#burgonomics-alerts-p0`.
  - Accessible directly in Partner App under `System Settings` → `Developer Diagnostics Console`.

---

### 3.3. Petpooja POS Integration & Menu Sync Hardening

1. **Menu Pull (`menuSyncWebhook`)**:
   - Petpooja notifies us of a catalog change at `POST /petpooja/menu-sync`; we then re-pull that outlet's authoritative menu from the Petpooja `/mapped_restaurant_menus` endpoint (`PETPOOJA_MENU_URL`). There is no outbound menu push.
   - Maps categories, items, variant attributes, and add-on groups.
   - Updates the `products` collection with `petpoojaItemId`, `inStock`, `mrpPrice`, `lastPetpoojaSync`.

2. **Instant Stock Out (86ing) Webhook (`/petpooja/stockWebhook`)**:
   - Petpooja calls `POST /petpooja/stockWebhook` when kitchen turns off an item/modifier.
   - Instantly updates the `products/{productId}` documents (`branchId` + `restId` scoped, joined by `petpoojaItemId`) to `inStock = false` and disables add-on modifiers.
   - Customer App receives instant Firestore `onSnapshot` update, disabling the "Add to Cart" button in real-time.

3. **Order Push & Outage Tolerance (`pushOrderToPetpooja`)**:
   - Pushes KOT to the Petpooja Save Order API (`POST …/V1/save_order`, nested `orderinfo`; see `references/petpooja_save_order_api.md`) upon payment confirmation.
   - If Petpooja API returns an error or times out:
     - Sets `orders/{orderId}.petpoojaStatus = "pending_retry"`.
     - Cloud Scheduler retry worker retries at 5m, 10m, 20m, and 40m (max 4 retry attempts per `retryBackoff.ts`).
     - Partner POS displays an urgent "Retry Petpooja Push" button for manual submission.

4. **Kitchen Item Rejection & Staff-Approved Refund Request**:
   - If the kitchen marks an item unavailable (or cancels an order) after order placement, Petpooja sends a rejection/cancel webhook.
   - The backend never auto-refunds. It parks a `PENDING` refund request (`refunds/refund_pos_cancel_<orderId>`, `gatewayStatus: awaiting_approval`) and sets `payment.refundStatus: PENDING_APPROVAL`; staff review the rejected item and approve any partial or full refund through the authorised refund service (captured-state, cumulative and idempotency guards apply). The customer is notified via FCM.
   - Recorded product decision 2026-09-23: there is no human-less refund (`order_flow.md` §3, `item86ingSync.ts`).

---

### 3.4. Delivery Dispatch & Partner 'Book Rider' Panel (Porter is retired)

> **Retirement note (2026-10-22; code retirement in root `086b60d`, business sign-off date not recorded here).** Porter is cancelled as a dispatch
> partner. Dispatch is **Borzo**, **Shadowfax** (multi-provider router, `delivery_routing.md`), or
> the restaurant's **own rider** via `POST /orders/manualDispatch`
> (`deliveryStatus: "dispatched"`, `dispatchType: "manual_branch_terminal"` — a restaurant-driven
> delivery, never customer pickup). Porter code stays
> dormant behind `PORTER_ENABLED=`**`"true"`** (default false; disabled bookings are refused before
> any database/provider I/O) and re-arming is **full** re-activation (new quotes, paid booking,
> rebooking) — there is **no history-only mode**. The Porter flow below is kept as the historical
> record of the retired integration (the adapter, webhook HMAC, paste lane and reconciliation
> remain real code paths).

1. **Checkout Fare Quote (`getDeliveryQuote`)**:
   - Multi-provider quote fan-out (Borzo / Shadowfax) based on branch pickup GPS to customer drop GPS; the cheapest serviceable quote is displayed at checkout.
   - Historical Porter behaviour (retired): the live Porter 2-Wheeler (Bike) fare via `api.porter.in/v1/orders/quote`.

2. **Dispatch Panel in Partner POS**:
   - When food preparation is nearly complete (`food_ready`), staff open the order on the **Delivery Dispatch Screen**.
   - Displays:
     - Delivery Address, Distance, Customer Phone
     - Food Ready Status
     - Best serviceable provider quote (Borzo / Shadowfax adapters; e.g. ₹52)
     - **[ 🛵 Book Provider Rider ]** Action Button (Borzo / Shadowfax)
     - **[ 👤 Assign In-House Rider ]** Action Button - the restaurant's own rider, never customer pickup
   - Porter instructions/button appear only if the operator has explicitly re-armed Porter.

3. **Provider Webhook & Driver Tracking (Borzo / Shadowfax first; Porter historical)**:
   - Each provider webhook verifies its own secret (normalized dispatch router per `delivery_routing.md`; the retired Porter webhook verified HMAC with `PORTER_WEBHOOK_SECRET`).
   - Event updates:
     - `DRIVER_ALLOCATED` → Stores driver name, phone, vehicle number, and live tracking URL.
     - `ARRIVED_AT_PICKUP` → Alerts Partner POS with audio chime ("Rider has arrived at store").
     - `STARTED_DELIVERY` → Sets `status.code = "OUT_FOR_DELIVERY"` with `status.kind = "in_progress"`.
     - `DELIVERED` → Sets `status.code = "DELIVERED"` with `status.kind = "completed"` and `terminal: true`.

4. **Rider Cancellation & No-Show Resilience**:
   - If a provider sends `RIDER_CANCELLED` / `NO_RIDERS_FOUND` (or no provider is serviceable):
     - Sets `orders/{id}.deliveryStatus = "rider_cancelled"`.
     - Displays high-priority banner on Partner POS with **[ 🔄 Re-book Provider ]** or **[ 🛵 Assign In-House Rider ]**.
      - Any fare delta during re-booking is staff-confirmed per the router; an in-house assignment carries no external fare.

---

### 3.5. FCM Push Notifications & Capacitor Native Capabilities

1. **Native Capacitor Plugins**:
   - `@capacitor/push-notifications`: Native APNS (iOS) & FCM (Android) token registration.
   - `@capacitor/geolocation`: High-accuracy GPS positioning with reverse geocoding.
   - `capacitor-razorpay` / a native Razorpay SDK is **not** a dependency of either app: payments run through the server-created Razorpay order and hosted Razorpay Checkout in the web layer.

2. **Notification Topics & Sounds** (current allowlist, `functions/src/modules/notifications/topics.ts`):
   - `branch_<id>_orders`: new incoming orders with **custom loud ringing sound (`new_order.wav`)** looping until acknowledged by branch staff.
   - `branch_<id>_tickets`: ticket escalations for that outlet.
   - `regional_managers`: regional-manager fan-out.
   - `superadmins`: brand-admin fan-out.
   - `tickets_escalated`: cross-branch escalation fan-out (brand/support/regional audience).
   - Historical topic names (`order_{orderId}`, `brand`, `support_ticket_{ticketId}`) are no longer published.

3. **In-App Notification Center**:
   - Backed by `users/{uid}/notifications` Firestore collection as source of truth.

---

## 4. Environment Variables & Secret Configuration

```bash
# ILLUSTRATIVE ONLY - never deploy this block as-is.
# Source of truth: functions/.env.example (every key with its fail-closed notes).
# Production boot REFUSES to start with any mock flag on, an empty required
# secret, or a DEV/sandbox vendor host: the gateway URLs below are dev/staging
# defaults only, and every endpoint must be a full clean https URL.

# Firebase Cloud Functions (asia-south1)
# Never set FIREBASE_PROJECT_ID / FIREBASE_REGION (or any FIREBASE_/X_GOOGLE_/
# EXT_/KIT_ key) in functions/.env: firebase-tools 15.34.2 reserves those
# prefixes and refuses the deploy, and the runtime supplies GCLOUD_PROJECT and
# FUNCTION_REGION itself.
BURGONOMICS_ENV=dev   # REQUIRED, no default: dev | staging | production

# Razorpay (Production / Sandbox)
RAZORPAY_KEY_ID=rzp_live_xxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=whsec_xxxxxxxxxxxx
OTP_HMAC_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx

# Petpooja POS - outbound credentials + inbound static-bearer trust
PETPOOJA_ENABLED=true
PETPOOJA_APP_KEY=xxxxxxxx
PETPOOJA_APP_SECRET=xxxxxxxx
PETPOOJA_ACCESS_TOKEN=xxxxxxxx
# Inbound callbacks are unsigned bearer calls (no HMAC). The per-outlet map is
# EXCLUSIVE once configured.
PETPOOJA_WEBHOOK_SECRET=xxxxxxxx
# PETPOOJA_WEBHOOK_TOKENS={"<restID>":"<per-outlet token>"}
# Full endpoint URLs - production must use the live merchant-issued hosts.
PETPOOJA_MENU_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus
PETPOOJA_ORDER_URL=https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1/save_order
PETPOOJA_CANCEL_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_order_status

# Dispatch Delivery Providers (Porter is RETIRED; Borzo/Shadowfax or in-house rider)
PORTER_ENABLED=false
PORTER_API_KEY=prt_live_xxxxxxxx
PORTER_CUSTOMER_ID=cust_xxxxxxxx
PORTER_WEBHOOK_SECRET=prt_whsec_xxxxxxxx
BORZO_ENABLED=true
BORZO_API_KEY=xxxxxxxx
BORZO_CUSTOMER_ID=xxxxxxxx
BORZO_WEBHOOK_SECRET=xxxxxxxx
SHADOWFAX_ENABLED=true
SHADOWFAX_API_KEY=xxxxxxxx
SHADOWFAX_CLIENT_CODE=xxxxxxxx
SHADOWFAX_WEBHOOK_SECRET=xxxxxxxx
SHADOWFAX_CONTRACT_VERIFIED=false   # human-set only after the vendor contract is confirmed; production also requires raw-body HMAC-SHA256 callbacks
SHADOWFAX_HMAC_CONFIRMED=false     # production: human-set only after raw-body HMAC callback signing is confirmed

# Developer Alerting Webhooks
SLACK_DEV_WEBHOOK_URL=https://hooks.slack.com/services/xxx/yyy/zzz
DISCORD_DEV_WEBHOOK_URL=https://discord.com/api/webhooks/xxx/yyy

# Sandbox mocks - exact "true" only; production refuses to boot with any on.
MOCK_PAYMENT_GATEWAY=false
MOCK_PORTER_DISPATCH=false
MOCK_PETPOOJA_POS=false
MOCK_BORZO_DISPATCH=false
MOCK_SHADOWFAX_DISPATCH=false
```

---

## 5. Execution Roadmap & Verification Gates

### Stage 1: Firebase Project & Functions Scaffold
- [x] Initialize `/functions` workspace with TypeScript, Node.js 22 (`functions/package.json` engines), and Firebase Functions v2 (`firebase-functions/v2`).
- [x] Configure `firebase.json` with `asia-south1` deployment region and dotenv environment injection (`functions/.env` read by the CLI; no Secret Manager definitions in the bundle).
- [x] Implement sandbox mock engine for all external APIs so smoke tests pass without live keys.

### Stage 2: Authoritative Server Pricing, Razorpay Route & Split Settlement

> Historical stage record: the Route-split checklist item below was real work at
> the time, but per-order Route transfers were retired 2026-11-30. The live
> settlement model is §3.1 (central collections, 5% + GST commission, monthly
> statement payouts). Keep the row as evidence, not as a current requirement.

- [x] Build `pricing.engine.ts` supporting Petpooja MRP, 5% GST, loyalty points, coupons, and the delivery fee (from the multi-provider dispatch quote; historical: Porter's rate card). *Loyalty points / Grill Coins were retired on 2026-11-20 (redemption now answers `409 COIN_REDEMPTION_DISABLED`); the row records the work done at the time, not a current capability.*
- [x] Implement `createRazorpayOrder` and `verifyRazorpayPayment` with timing-safe HMAC validation.
- [x] Implement **Razorpay Route** marketplace transfers splitting Brand Royalty % vs Branch net earnings.
- [x] Implement `razorpayWebhook` idempotent receiver and auto-refund / split reversal triggers.

### Stage 3: Support Ticketing System & 3-Tier Escalator
- [x] Implement Customer Ticket Raiser API (`createTicket`, `getTickets`, `addTicketMessage`).
- [x] Build Partner App Ticket Resolution UI with instant partial/full refund, goodwill coupon issuance, and manual escalation.
- [x] Build 60-Minute Inactivity Reminder Cloud Scheduler worker.
- [x] Implement Developer Diagnostics pipeline saving `dev_error_snapshots` and triggering Slack/Discord P0 webhooks.

### Stage 4: Petpooja POS Integration & Stock Hardening
- [x] Implement Cloud Scheduler hourly `syncPetpoojaMenu` and on-demand sync endpoint.
- [x] Implement `/petpooja/stockWebhook` for instant 86ing (Out-of-Stock) item synchronization.
- [x] Implement `pushOrderToPetpooja` upon payment confirmation with retry queue (implemented at 5m, 10m, 20m, 40m; max 4 attempts in `retryBackoff.ts`).
- [x] Implement `petpoojaWebhook` for real-time kitchen state transitions (`accepted`, `food_ready`, `cancelled`) and the staff-approved refund request park (no auto-refund).

### Stage 5: Delivery Logistics & Partner 'Book Rider' Panel (historical record)

> Historical stage record: Stage 5 was executed while Porter was the only API provider; Porter has
> since been retired and replaced by the multi-provider router (`delivery_routing.md`) plus
> restaurant in-house riders. The `[x]` items below are not a current requirement list.

- [x] Build Porter Quote API client for live checkout delivery fare calculations (retired provider; code dormant behind `PORTER_ENABLED="true"`).
- [x] Implement `bookPorterRider` Cloud Function invoked by the Partner App (now refuses `409 PORTER_RETIRED` unless Porter is re-armed).
- [x] Implement `porterWebhook` tracking driver allocation, pickup, in-transit, and delivery completion (key-authenticated historical callbacks still accepted).
- [x] Add 'Book Rider' and 'Assign In-House' UI states to Partner POS with rider cancellation auto-alerts (now targets Borzo / Shadowfax / in-house).

### Stage 6: Push Notifications & Capacitor Mobile Hardening
- [x] Implement `dispatchFCM` Cloud Function targeting the current topic allowlist (`branch_<id>_orders`, `branch_<id>_tickets`, `regional_managers`, `superadmins`, `tickets_escalated`).
- [x] Configure `@capacitor/push-notifications` with native sound channels on Android (`new_order.wav`) and APNS on iOS.
- [x] Set up `@capacitor/geolocation` and hosted Razorpay Checkout in the mobile web layer (no native Razorpay SDK).

### Stage 7: Security Verification & Final Smoke Gate
- [x] Run each package's own gate (there is no root `tsconfig.json` and no root build): `npm test --prefix shared`, `npm test --prefix functions` then `npm run build --prefix functions`, and the app gates documented in each app repo (`AGENTS.md` / CI).
- [x] Verify Firestore Security Rules against the canonical role registry (`admins/{uid}` is the sole authority; the registry and rules use the 8 canonical role strings `brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`, `branch_staff`, `driver`, `customer`, while custom claims are a display mirror never consulted by rules).
- [x] Execute end-to-end sandbox purchase flow: Cart → Realtime provider Quote → Razorpay Route Split Payment → Petpooja KOT Push → Partner Book Rider → Ticket Creation → Escalation to Dev Team (historical run while Porter was the API provider and per-order Route splits were live; today the dispatch leg runs through Borzo / Shadowfax / in-house and settlement uses the §3.1 monthly statement).
