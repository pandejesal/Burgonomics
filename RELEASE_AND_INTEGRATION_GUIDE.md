# BURGONOMICS — Master Release, Integration & Store Publication Guide

> **Release, Integration & Store Publication Guide - Petpooja POS, Borzo/Shadowfax delivery, production deployment, and App Store / Google Play publishing.**
> **Scope (current):** the Borzo and Shadowfax dispatch adapters and their callback routes ship in `functions/` but are **outside this guide** and remain contract-gated — see §9.
> **Target Project ID**: `burgonomics-prod` (production) | **Staging rehearsal twin**: `burgonomics-7faa8` | **Region**: `asia-south1` (Mumbai)
> **System verification (historical snapshot; the original record carries no date)**: 602 tests reported passing (230 Functions, 151 Partner POS, 221 Customer App). This is **not current evidence** — the suite inventory has grown since; run §8 at the current commit and record the SHA, date and actual counts.

---

## 📑 Table of Contents

1. [Architecture & Live Gateway Operations](#1-architecture--live-gateway-operations)
2. [Petpooja POS Bridge Deep Dive (Live vs Mock)](#2-petpooja-pos-bridge-deep-dive-live-vs-mock)
3. [Delivery Providers (Borzo / Shadowfax; Porter retired)](#3-delivery-providers-borzo--shadowfax-porter-retired)
4. [Apple App Store Publication Guide](#4-apple-app-store-publication-guide)
5. [Google Play Store Publication Guide](#5-google-play-store-publication-guide)
6. [Reviewer Demo Credentials & Sandbox Mode](#6-reviewer-demo-credentials--sandbox-mode)
7. [Environment Secrets & Production Deployment Checklist](#7-environment-secrets--production-deployment-checklist)
8. [Automated Verification & Build Commands](#8-automated-verification--build-commands)
9. [Current limitations](#9-current-limitations-recorded-2026-10-20)

---

## 1. Architecture & Live Gateway Operations

Burgonomics operates as a modern dual-app QSR platform powered by Firebase Cloud Functions v2 and Google Cloud infrastructure in `asia-south1` (Mumbai):

```
                               ┌─────────────────────────────────────────┐
                               │   Customer App (BURGONOMICS)            │
                               │   • 3-Way Fulfillment (Delivery/Take/Dine)│
                               │   • 1-Tap Add & MiniCart                │
                               │   • Razorpay Checkout & Live Tracking   │
                               └────────────────────┬────────────────────┘
                                                    │
                               ┌────────────────────▼────────────────────┐
                               │     Firebase Cloud Functions v2         │
                               │     (Serverless Backend in asia-south1) │
                               └──────────────┬──────────────┬───────────┘
                                              │              │
                     ┌────────────────────────┘              └────────────────────────┐
                     ▼                                                                ▼
   ┌───────────────────────────────────┐                            ┌───────────────────────────────────┐
   │        PETPOOJA POS BRIDGE        │                            │   DELIVERY PROVIDERS              │
   ├───────────────────────────────────┤                            │   Borzo / Shadowfax / in-house    │
   │ • Menu Sync: /mapped_restaurant   │                            │   rider (Porter retired)          │
   │ • Live KOT Push: /save_order      │                            ├───────────────────────────────────┤
   │ • Instant 86ing: /item_stock_up.  │                            │ • Live Quote: multi-provider fan  │
   │ • Webhooks: Status & Refund Park  │                            │ • Dispatch: Borzo / Shadowfax /   │
   └───────────────────────────────────┘                            │   manual in-house rider           │
                                                                    │ • Signed Webhooks: Milestones     │
                                                                    │ • Handover OTP: 4-digit delivery  │
                                                                    └───────────────────────────────────┘
```

Gateway behaviour is **fail-closed**, not fail-open:
- Mocks are explicit opt-in flags (`MOCK_PETPOOJA_POS`, `MOCK_PORTER_DISPATCH`, `MOCK_BORZO_DISPATCH`, `MOCK_SHADOWFAX_DISPATCH`; exact `"true"` only). Missing credentials do **not** return simulated data — a dispatch provider simply becomes ineligible and the quote fails closed.
- In **production mode**, live credentials with the mock flags set to `false` execute real HTTP requests; production boot refuses active mocks (`assertProductionKeys`).

---

## 2. Petpooja POS Bridge Deep Dive (Live vs Mock)

### Implementation Overview
- **Service Files**:
  - Client & Config: [`functions/src/modules/petpooja/client.ts`](functions/src/modules/petpooja/client.ts)
  - Order Push: [`functions/src/modules/petpooja/orderPush.ts`](functions/src/modules/petpooja/orderPush.ts)
  - Menu Ingestion: [`functions/src/modules/petpooja/menuSyncWebhook.ts`](functions/src/modules/petpooja/menuSyncWebhook.ts)
  - Stock 86ing & Webhooks: [`functions/src/modules/petpooja/item86ingSync.ts`](functions/src/modules/petpooja/item86ingSync.ts)
  - Schedulers: [`functions/src/modules/petpooja/petpooja.scheduler.ts`](functions/src/modules/petpooja/petpooja.scheduler.ts)

### How Each Operation Works

| Operation | Trigger | Live API Endpoint & Payload | Action Taken |
|---|---|---|---|
| **KOT Push** | Payment capture (`verifyPayment` or `payment.captured` webhook) | `POST /save_order` with `app_key`, `app_secret`, `access_token`, and nested `orderinfo` (including `clientOrderID` dedup hook). | Sends order to kitchen thermal printer; saves returned `petpoojaOrderId` to Firestore. |
| **Menu Ingestion** | Hourly Cloud Scheduler (`hourlyPetpoojaMenuSync`) or Manual Partner Trigger | `POST /mapped_restaurant_menus` (Menu API host) with `rest_id` and auth headers. | Writes items to Firestore `products` collection with MRP, `isVeg`, `inStock`, and category mappings. |
| **Instant 86ing (Stock Out)** | Petpooja POS Terminal toggle | `POST /api/petpooja/stockWebhook` (Inbound webhook) | Sets `inStock = false` on the specific product doc in real time, disabling it on customer app. |
| **Kitchen Webhook & Refund** | Chef cancels item or entire order in Petpooja POS | `POST /api/petpooja/webhook` (Inbound webhook) | Sets the order to the cancelled state and **parks a refund request for staff approval** (`refunds/refund_pos_cancel_<orderId>`, `status: PENDING`, `payment.refundStatus: PENDING_APPROVAL`). It does **not** auto-refund — per the recorded 2026-09-23 product decision in `item86ingSync.ts`. |

### How to Switch to Live Petpooja
In `functions/.env` (gitignored; the CLI injects it as plain environment variables at deploy time — the bundle has no `defineSecret`/Secret Manager binding):
```ini
PETPOOJA_ENABLED=true
MOCK_PETPOOJA_POS=false
PETPOOJA_APP_KEY=your_live_app_key
PETPOOJA_APP_SECRET=your_live_app_secret
PETPOOJA_ACCESS_TOKEN=your_live_access_token
PETPOOJA_WEBHOOK_SECRET=your_inbound_webhook_token
PETPOOJA_MENU_URL=https://<live-menu-host>/V1/mapped_restaurant_menus
PETPOOJA_ORDER_URL=https://<live-order-host>/V1/save_order
PETPOOJA_CANCEL_URL=https://<live-order-host>/V1/update_order_status
```
The full variable set, the documented dev gateway endpoint paths and the optional
stock-push keys live in `functions/.env.example` (single source of truth).
Production REFUSES the dev hosts: the Petpooja URLs must be the live merchant
endpoints issued for this account, and `PETPOOJA_CANCEL_URL` is required
whenever the bridge is on.
*In Firestore: set the branch's Petpooja **menu-sharing code** at `branch_secrets/{branchId}.petpoojaStoreId` (read first by KOT push, menu sync and 86ing; the legacy fallback `branches/{branchId}.petpoojaStoreId` is never read under `BRANCH_SECRETS_STRICT=true` (production)). A nested `petpooja.restId` is not read anywhere and will fail closed ("no linked Petpooja outlet").*

---

## 3. Delivery Providers (Borzo / Shadowfax; Porter retired)

Porter is retired in the live code. `PORTER_ENABLED` defaults false and the
direct quote/book paths return `409 PORTER_RETIRED`; do not configure it for
launch. Active providers are Borzo and Shadowfax.

- **Borzo** (`functions/src/modules/dispatch/providers/borzo.adapter.ts`):
  `BORZO_ENABLED`, `BORZO_API_KEY`, `BORZO_CUSTOMER_ID`, `BORZO_WEBHOOK_SECRET`,
  `BORZO_BASE_URL`. Staging uses the test host, but a booking can still be a
  real rider unless the provider confirms a sandbox.
- **Shadowfax** (`functions/src/modules/dispatch/providers/shadowfax.adapter.ts`):
  contract-gated by `SHADOWFAX_CONTRACT_VERIFIED`; also
  `SHADOWFAX_ENABLED`, `SHADOWFAX_API_KEY`, `SHADOWFAX_CLIENT_CODE`,
  `SHADOWFAX_WEBHOOK_SECRET`, `SHADOWFAX_BASE_URL`. Declared production
  requires raw-body HMAC-SHA256 verification; the static shared-header
  compatibility form is accepted only outside declared production and is
  refused in production (do not enable Shadowfax there on a static-header-only
  contract).
- **In-house riders**: `POST /orders/manualDispatch` exists for branches that
  actually have them. The current pilot has none; use Borzo/Shadowfax.

---

## 4. Apple App Store Publication Guide

### App Identifiers
- **Customer App**: `com.burgonomics`
- **Partner POS App**: `com.burgonomics.partner`

### Prerequisites
1. **Apple Developer Account** enrolled at [developer.apple.com](https://developer.apple.com).
2. **Xcode 26+ (iOS SDK 26+)** installed on macOS.
3. Place `GoogleService-Info.plist` in:
   - `burgonomics-foundation-core/ios/App/App/GoogleService-Info.plist`
   - `burgonomics-partner/ios/App/App/GoogleService-Info.plist`

### Build & Upload Commands (macOS)
```bash
# 1. Compile and prepare Customer App
cd burgonomics-foundation-core
chmod +x mac-build.sh
./mac-build.sh

# 2. Compile and prepare Partner App
cd ../burgonomics-partner
chmod +x mac-build.sh
./mac-build.sh
```

### Xcode Archive & Distribution
1. Open the project in Xcode. There is no CocoaPods workspace and no `Podfile`:
   both apps use Swift Package Manager (`CapApp-SPM` + `LocalPackages` sit in the
   project), so open the `.xcodeproj`, never an `.xcworkspace`:
   - Customer: `burgonomics-foundation-core/ios/App/App.xcodeproj`
   - Partner: `burgonomics-partner/ios/App/App.xcodeproj`
2. Select the `App` scheme and **Any iOS Device (arm64)** as build target.
3. In the top menu, click **Product → Archive**.
4. Once the Organizer opens, click **Distribute App → App Store Connect / TestFlight**.
5. Select automatic signing and click **Upload**.

> No local Mac is required: both app repos carry a manual `ios-distribution.yml`
> lane that runs on GitHub's hosted macOS runner. It is blocked only on the
> Apple Developer signing secrets and `IOS_DISTRIBUTION_ENABLED=true` (see
> `client-handover/STORE_SUBMISSION_CHECKLIST.md`). These Xcode steps are the
> local-Mac alternative.

---

## 5. Google Play Store Publication Guide

### App Identifiers
- **Customer App**: `com.burgonomics`
- **Partner POS App**: `com.burgonomics.partner`

### Prerequisites
1. **Google Play Console Account** at [play.google.com/console](https://play.google.com/console).
2. Place `google-services.json` in:
   - `burgonomics-foundation-core/android/app/google-services.json`
   - `burgonomics-partner/android/app/google-services.json`
3. Register your upload key SHA-1 and SHA-256 in Firebase Console under Project Settings → Your Apps.

### Compilation Commands (Windows / macOS / Linux)
```powershell
# 1. Customer App (.aab) - run from the workspace root
cd burgonomics-foundation-core
npm run cap:sync:android
cd android
./gradlew bundleRelease

# 2. Partner POS App (.aab)
cd ../../burgonomics-partner
npm run cap:sync:android
cd android
./gradlew bundleRelease
```
*Generated output paths:*
- Customer AAB: `burgonomics-foundation-core/android/app/build/outputs/bundle/release/app-release.aab`
- Partner AAB: `burgonomics-partner/android/app/build/outputs/bundle/release/app-release.aab`

---

## 6. Reviewer Demo Credentials & Sandbox Mode

> [!WARNING]
> **There is no sandbox mode, and no reviewer credential belongs in this file.** Phone numbers, fixed codes
> and passwords live in the team's secure store (`_secrets\` on the release workstation and the Burgonomics
> password manager) and are typed straight into App Store Connect / Google Play Console at submission time.

Live Auth config (test phone numbers and authorized domains): read the current, dated facts from
`STORE_SUBMISSION_GUIDE.md` §2, the single source. This guide does not restate counts: an earlier
20 November 2026 snapshot printed here is superseded, and any number this guide used to print must not be
followed.

### Customer App Reviewer Login
- **Login Method**: Phone OTP with a fixed code (no SMS reaches a test number).
- **Number and fixed code**: in the secure store, never here.
- **Reviewer Note**:
  > "Enter the phone number provided in App Review Information and tap Continue, then enter the fixed code
  > provided there. Use this note ONLY for the staging rehearsal build: it uses our rehearsal environment,
  > so outlet and menu data may be limited. Payments run in the provider's test mode and no money moves.
  > Do NOT use this note for a production build."
  >
  > "Production build variant: 'Enter the phone number in App Review Information and tap Continue, then enter
  > the fixed code provided there. This build is connected to our production environment; payments use the
  > live gateway.'"

### Partner POS App Reviewer Login
- **Login Method**: Email & Password, role `branch_owner`.
- **Email, password and branch**: in the secure store, never here. No successful sign-in with this account is
  on record, so confirm it exists before submitting.
- **Reviewer Note**:
  > "Burgonomics Partner is an internal operations app for authorised franchise staff. Sign in with the email
  > and password in App Review Information to open the kitchen display, change item availability and view
  > tickets and reports."

---

## 7. Environment Secrets & Production Deployment Checklist

### Production `.env` for Cloud Functions (`functions/.env`)

`functions/.env.example` is the single source of truth for every variable and
its comment. The block below is the boot-required profile for a **full** production
runtime, as enforced by `assertProductionKeys`; values are placeholders, never real
secrets. It is **not** exactly what the CI deploy lanes write. `deploy-production.yml` /
`deploy-staging.yml` gate and write the Razorpay/OTP/Petpooja set (plus alert
webhooks); since 2026-12-21 the production lane also propagates
Borzo/Shadowfax from repository or `production`-environment secrets/variables
(fail-closed, live-host validated), while the staging lane does not. The
authoritative full-launch path is still
`node scripts/release/production-rollout.mjs` with
`functions/.env.burgonomics-prod` as the complete profile, because it also probes
the store surface after deploying. Without provider keys the dispatch routes stay
unconfigured and fail closed; use the CI lanes for Petpooja/rules-scoped deploys.

```ini
# Firebase Cloud Functions (asia-south1)
# Do NOT set FIREBASE_PROJECT_ID / FIREBASE_REGION here: firebase-tools 15.34.2
# reserves the FIREBASE_/X_GOOGLE_/EXT_/KIT_ prefixes and refuses the deploy.
# The runtime supplies GCLOUD_PROJECT and FUNCTION_REGION.
BURGONOMICS_ENV=production
# Production boot refuses without this (run backfill:branch-secrets, confirm zero planned, then set true).
BRANCH_SECRETS_STRICT=true

# Razorpay (Live / Production)
RAZORPAY_KEY_ID=rzp_live_xxxxxxxxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=whsec_xxxxxxxxxxxxxxxxxxxx

# Delivery OTP HMAC (REQUIRED; dedicated, never reuse the Razorpay webhook secret)
OTP_HMAC_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Petpooja POS (Live / Production) - FULL endpoint URLs, never gateway bases
PETPOOJA_ENABLED=true
PETPOOJA_APP_KEY=xxxxxxxxxxxxxxxxxxxxxxxx
PETPOOJA_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
PETPOOJA_ACCESS_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxx
PETPOOJA_WEBHOOK_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
# Optional per-outlet token map; EXCLUSIVE once set (the global secret then authenticates nothing)
# PETPOOJA_WEBHOOK_TOKENS={"<restID>":"<per-outlet token>"}
# The hosts/paths below are the documented DEV gateway defaults; production REFUSES them
# and requires the live merchant endpoints issued for this account.
PETPOOJA_MENU_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus
PETPOOJA_ORDER_URL=https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1/save_order
PETPOOJA_CANCEL_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_order_status
# Stock push is vendor-managed by default; enabling it makes PETPOOJA_STOCK_URL required.
PETPOOJA_STOCK_PUSH_ENABLED=false
# PETPOOJA_STOCK_URL=<live stock endpoint>
# PETPOOJA_CALLBACK_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook

# Delivery providers (Live / Production) - a provider with an empty key is simply excluded.
# deploy-production.yml also propagates Borzo/Shadowfax from repository or
# production-environment secrets/variables (fail-closed, live-host validated);
# the complete dispatch profile still ships through
# scripts/release/production-rollout.mjs with functions/.env.burgonomics-prod.
BORZO_ENABLED=true
BORZO_API_KEY=xxxxxxxxxxxxxxxx
BORZO_CUSTOMER_ID=xxxxxxxxxxxxxxxx
BORZO_WEBHOOK_SECRET=xxxxxxxxxxxxxxxx
BORZO_BASE_URL=https://robot-in.borzodelivery.com

SHADOWFAX_ENABLED=true
SHADOWFAX_API_KEY=xxxxxxxxxxxxxxxx
SHADOWFAX_CLIENT_CODE=xxxxxxxxxxxxxxxx
SHADOWFAX_WEBHOOK_SECRET=xxxxxxxxxxxxxxxx
SHADOWFAX_BASE_URL=https://api.shadowfax.in
# Keep false until the vendor contract is confirmed; only a human sets true.
# Production refuses the static-header auth path, so enabling Shadowfax live
# in production also requires SHADOWFAX_HMAC_CONFIRMED=true after confirming
# raw-body HMAC-SHA256 callback signing.
SHADOWFAX_CONTRACT_VERIFIED=false
SHADOWFAX_HMAC_CONFIRMED=false

# Porter is retired (2026-10-22); keep false.
PORTER_ENABLED=false

# Sandbox mocks - all false in production (boot refuses any active mock)
MOCK_PAYMENT_GATEWAY=false
MOCK_PORTER_DISPATCH=false
MOCK_BORZO_DISPATCH=false
MOCK_SHADOWFAX_DISPATCH=false
MOCK_PETPOOJA_POS=false
```

### Full Deployment Execution

Every command names BOTH the config and the project: `.firebaserc` defaults to staging
(`burgonomics-7faa8`), so a command with only `--project` silently borrows the production
connector from `firebase.json` or the staging absence from `firebase.staging.json`.
Production and staging are not interchangeable.

```bash
# Production (project burgonomics-prod) — firebase.json keeps the declarative VPC
# stanza, but the connector that ships is applied in code by
# functions/src/config/vpcEgress.ts (firebase-tools 15.34.2 ignores the JSON stanza).
# 1. Deploy Firestore Security Rules & Indexes
npx firebase-tools deploy --config firebase.json --project burgonomics-prod --only firestore

# 2. Build and deploy Cloud Functions v2 (one command per line; PowerShell 5.1 cannot chain with &&)
npm run build --prefix functions
npx firebase-tools deploy --config firebase.json --project burgonomics-prod --only functions

# 3. Deploy Multi-Site Web Hosting. The publish dirs are `dist/mobile` (customer,
#    vite.mobile.config.ts) and `dist` (partner) — a plain `npm run build` does NOT
#    produce the customer publish dir. The manual deploy-hosting.yml lane is the
#    normal path: it builds both publish dirs with APPLE_TEAM_ID, runs the AASA/
#    assetlinks validator, then deploys hosting only. To do it by hand, build both
#    publish dirs, validate, and only then deploy:
npm run build:mobile --prefix burgonomics-foundation-core
npm run build:mobile --prefix burgonomics-partner
node scripts/validate-mobile-hosting.cjs
npx firebase-tools deploy --config firebase.json --project burgonomics-prod --only hosting:burgonomics-app,hosting:burgonomics-partner
node scripts/verify-live-hosting.mjs

# Staging (project burgonomics-7faa8) — NEVER firebase.json here: it points at a
# production VPC resource. Use the staging config and name the staging project.
npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 --only firestore
npm run build --prefix functions
npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 --only functions
```

---

## 8. Automated Verification & Build Commands

**Historical record only — not current evidence.** The counts below were recorded in an earlier snapshot and have not been re-verified by this document. Run the commands at the current commit and record the SHA, date and actual counts instead of quoting this table. The root has no `tsconfig.json` and no build: each package owns its commands, one per line (never joined with `&&` — PowerShell 5.1 cannot chain them).

```bash
# 1. Backend Functions (historical count: 230)
npm test --prefix functions
npm run build --prefix functions

# 2. Partner POS App (historical count: 151) — the app repo's full web-job gate.
# Native/release node tests and Python guards run from burgonomics-partner/ per AGENTS.md.
npm run typecheck --prefix burgonomics-partner
npm run typecheck:config --prefix burgonomics-partner
npm run typecheck:test-harness --prefix burgonomics-partner
npm run typecheck:new-tests --prefix burgonomics-partner
npm run lint --prefix burgonomics-partner
npm test --prefix burgonomics-partner
npm run build:staging --prefix burgonomics-partner
npm run check:budget --prefix burgonomics-partner

# 3. Customer App (historical count: 221) - local gate is the staging build + boot budget
npm test --prefix burgonomics-foundation-core
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core
```

| Package | Test Suites (historical) | Total Tests (historical) | Status |
|---|---|---|---|
| **Backend Functions** (`functions/`) | 23 Suites | **230 passed** | Historical snapshot — re-run to verify |
| **Partner POS App** (`burgonomics-partner/`) | 30 Suites | **151 passed** | Historical snapshot — re-run to verify |
| **Customer App** (`burgonomics-foundation-core/`) | 38 Suites | **221 passed** | Historical snapshot — re-run to verify |
| **Total Monorepo Suite** | **91 Suites** | **602 passed** | **Not a release-readiness claim** |

---

## 9. Current limitations (recorded 2026-10-20)

- **Borzo / Shadowfax dispatch** ship in `functions/src/modules/dispatch/**` with callback routes `POST /dispatch/webhooks/borzo` and `POST /dispatch/webhooks/shadowfax`, but are **not** covered by this guide. Their environment keys live in `functions/.env.example` (single source of truth) and both remain contract-gated: Shadowfax additionally requires `SHADOWFAX_CONTRACT_VERIFIED` and, in declared production, raw-body HMAC-SHA256 callback verification (the static shared-header compatibility form is non-production only). Do not register vendor callbacks or enable live traffic from this document alone.
- **App identifiers are `com.burgonomics` (customer) and `com.burgonomics.partner` (Partner) on both stores** — Android `applicationId`, Capacitor `appId` and the iOS `PRODUCT_BUNDLE_IDENTIFIER` all agree. Any other identifier in older handover material is stale.
- **Verification counts in §8 are historical.** This guide must not be cited as evidence that a suite is currently green.
- **Reviewer credentials** referenced in §6 are not reproduced as proof of anything and are pending an owner decision (rotate and store outside the repository, or formally accept). This document does not assert they are live or usable.
