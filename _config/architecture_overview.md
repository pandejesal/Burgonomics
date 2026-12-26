# BURGONOMICS — Ecosystem Architecture Overview (Layer 3 Constraint)

> **Factory Configuration**: Ecosystem architecture, two-app topology, Firebase Cloud Functions v2 backend, Petpooja POS bridge, Borzo/Shadowfax/in-house rider dispatch (Porter retired), Razorpay PG with a month-end manual settlement statement (Route retired), and support ticket escalator.  
> **Source of Truth**: [backend_upgrade_spec.md](../references/backend_upgrade_spec.md) and [ui_ux_spec.md](../references/ui_ux_spec.md).

---

## 1. Ecosystem Topology

```mermaid
flowchart TD
    subgraph Clients["Native Mobile Clients (Capacitor iOS & Android)"]
        CA["Customer App (burgonomics-foundation-core)\n- La Pino'z 3-Way Fulfillment (Delivery, Takeaway, Dine-In)\n- 1-Tap Quick Add (Customizer Opens Only for Declared Modifier Groups)\n- Floating Mini-Cart & Single-Page Checkout\n- Live Animated Order Tracker & Ticket Raiser"]
        PA["Partner POS & Admin App (burgonomics-partner)\n- Live KOT Stream & Outlet Operations\n- Rider Dispatch Screen (Borzo / Shadowfax / in-house)\n- Branch-Specific Combo/Offer Creator\n- 3-Tier Ticket Escalator (Brand / Support / Dev)"]
    end

    subgraph FirebasePlatform["Firebase Backend (asia-south1 Mumbai - Blaze)"]
        subgraph Functions["Cloud Functions v2 (TypeScript in /functions)"]
            F_RP["payments: createOrder / verifyPayment / autoRefund (Route splits retired)"]
            F_PP["petpooja: syncMenu / pushOrder / petpoojaWebhook / stockWebhook"]
            F_PR["dispatch: quote / bookRider / webhooks / rebook (Borzo + Shadowfax, Porter legacy only)"]
            F_TICKETS["tickets: createTicket / resolveTicket / escalateTicket / reminderCron"]
            F_FCM["notifications: dispatchFCM / audioAlarmTrigger"]
            F_AUTH["auth: setClaims / assignRole / revokeRole / migrateGuest / verifyBonusEligibility (read-only; minter retired)"]
        end

        subgraph DB["Cloud Firestore (Single Source of Truth)"]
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
            CRON_TICKETS["60-Minute Ticket Inactivity Reminder"]
        end
    end

    subgraph Gateways["External Service Gateways"]
        GW_RP["Razorpay PG (Route API retired — no per-order splits or linked accounts)"]
        GW_PP["Petpooja POS API (Menu V1 & Push Order V1)"]
        GW_PR["Borzo & Shadowfax Dispatch APIs (Porter retired)"]
        GW_FCM["Firebase Cloud Messaging (FCM & APNS)"]
        GW_DEV["Slack / Discord Webhooks (P0 Dev Alerts)"]
    end

    %% Client Connections
    CA -->|Phone Auth & Payments| F_RP
    CA -->|Submit Issue / Raise Ticket| F_TICKETS
    CA -->|Live Tracking & Realtime Data| DB
    PA -->|Dispatch via Borzo / Shadowfax / in-house rider| F_PR
    PA -->|Resolve / Escalate Ticket| F_TICKETS
    PA -->|Live Operations & Dev Logs| DB

    %% Backend Integrations
    F_RP <-->|Verify HMAC / Refund| GW_RP
    F_PP <-->|Hourly Ingestion / KOT Push / 86ing| GW_PP
    F_PR <-->|Fare Quotes & Rider Dispatch| GW_PR
    F_TICKETS -->|Alert Dev Team on Tech Failures| GW_DEV
    F_FCM -->|Push Triggers & Loud Audio Alerts| GW_FCM

    %% DB Updates
    F_RP -->|Update Order Payment & Settlement Ledger| COL_ORDERS
    F_PP -->|Update KOT / Kitchen Status| COL_ORDERS
    F_PR -->|Update Rider Tracking & Delivery Status| COL_ORDERS
    F_TICKETS -->|Manage Ticket State & Audit Trail| COL_TICKETS
    CRON_PP -->|Update Products & Modifiers| COL_PRODUCTS
```

---

## 2. Core Architectural Invariants

1. **Pricing — Petpooja is Truth**: Menu item MRP is ingested hourly from Petpooja API. Authoritative totals are recomputed server-side in `createOrder` / `verifyPayment` Cloud Functions.
2. **Single Database**: Cloud Firestore is the single source of truth for customers, orders, branches and tickets (the loyalty/coins ledger is retired — see _config/project_context.md).
3. **Payments, no Route**: Razorpay PG captures the full order amount to the brand account and refunds go back to the original method. Razorpay Route, linked accounts and per-order royalty splits are retired (owner decision 2026-11-30): franchise payout is one month-end settlement statement per branch (`settlement_payments` records the manual payout reference and moves no money by default; the optional RazorpayX worker is disabled unless `RAZORPAYX_PAYOUTS_ENABLED` / `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED` are set true, fail-closed — see `functions/ASSUMPTIONS.md`).
4. **Dispatch (Borzo / Shadowfax / in-house)**: real-time quotes at checkout from the configured provider, a partner dispatch screen with manual booking, webhook-driven delivery status, and rebook or in-house fallback on provider failure. Porter is retired; it participates only when explicitly re-armed (`PORTER_ENABLED="true"` restores full dispatch, with no history-only mode).
5. **Ticketing Escalator**: 3-tier escalation (Customer → Branch Manager → Brand Owner / Support / Developer) with automated 60-minute inactivity reminders and developer error snapshots.
6. **Unified Combos & Offers**: Burgers and sides open the product customizer only for product-declared modifier groups (matching `_config/design_system.md` and `stages/08_menu/CONTEXT.md`; no ad-hoc modifier builder). Combos are created via Partner POS (Branch Owner for branch-only; Brand Owner/Support/Dev for all branches).
