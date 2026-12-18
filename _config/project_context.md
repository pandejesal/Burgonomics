# BURGONOMICS — Project Context & Product Domain (Layer 3 Constraint)

> **Factory Configuration**: Product background, business logic, customer ordering journeys, partner operations, and core tech stack.

---

## 1. Brand Background & Proposition
- **Brand**: Burgonomics — 100% Pure Vegetarian QSR Gourmet Burger Chain.
- **Outlets**: 16+ active and upcoming franchise outlets across Gujarat (Ahmedabad, Surat, Vadodara, Rajkot, etc.).
- **Fulfillment Modes**:
  1. **🛵 Delivery**: Doorstep delivery dispatched through Borzo or Shadowfax (or an in-house rider), with order-status tracking. Porter is retired; it participates only when explicitly re-armed (`PORTER_ENABLED="true"` restores full dispatch, with no history-only mode).
  2. **🛍️ Takeaway**: Store pickup with counter ETA, pickup notifications, and the real order reference (`orderNumber` / `shortCode`) for counter collection. No pickup PIN is generated or displayed.
  3. **🍽️ Dine-In**: Seamless in-store dining order routed to kitchen POS without table selection friction.

---

## 2. Two-App Strategy
1. **Customer App (`burgonomics-foundation-core`)**:
   - Built with React, Vite, TanStack Router, Tailwind CSS, and Capacitor for iOS/Android.
   - Food-first, La Pino'z inspired visual design with strict 60-30-10 palette.
   - 1-tap quick add for burgers and combos; transparent billing (no loyalty/coins programme — Grill Coins is retired by the owner's 2026-11-20 decision).
2. **Partner POS & Operations App (`burgonomics-partner`)**:
   - Built for Branch Managers, Kitchen Staff, Brand Owners, Support, and Developers.
   - Live order stream & KOT dispatch; a dispatch screen for Borzo / Shadowfax / in-house riders (Porter retired).
   - Outlet-specific combo creation (Branch Managers); Brand-wide combos (Brand Owners/Dev).
   - 3-tier support ticket resolution and auto-escalator.

---

## 3. Technology Stack & Integrations
- **Database**: Google Cloud Firestore (Single source of truth in `asia-south1`).
- **Serverless Backend**: Firebase Cloud Functions v2 (TypeScript in `/functions`).
- **POS Bridge**: Petpooja API (Hourly menu ingestion & payment-confirmed KOT push).
- **Payment Gateway**: Razorpay PG with server-verified webhooks and auto-refunds. Razorpay Route, linked accounts and per-order royalty splits are retired (owner decision 2026-11-30); franchise settlement is a month-end manual statement.
- **Logistics**: Borzo and Shadowfax APIs (courier quotes & dispatch) plus in-house riders. Porter is retired; it participates only when explicitly re-armed (`PORTER_ENABLED="true"` restores full dispatch, with no history-only mode).
- **Push Notifications**: Firebase Cloud Messaging (FCM) + Loud POS Audio alarms.
