# Burgonomics — Backend Cloud Functions v2

> **Firebase Cloud Functions v2 (TypeScript) in region `asia-south1` (Mumbai)**  
> Authoritative backend service handling payments, commission settlement, POS syncing, logistics dispatch, ticketing escalator, push notifications, and RBAC enforcement.

---

## 1. ⚡ Architecture Overview

The backend is organized in `/functions` as a single TypeScript package executing on **Firebase Cloud Functions v2** (Google Cloud 2nd Gen infrastructure).

```
functions/
├── src/
│   ├── config/                 # Runtime env parsing (plain process.env, dotenv-injected) & fail-closed boot guard
│   ├── core/                   # Auth & RBAC middleware, pricing engine, Zod validators, error logger
│   │   ├── middleware.ts       # requireAuth, requireRole, verifyPetpoojaAuth
│   │   ├── firebase.ts         # Firebase Admin & Firestore references
│   │   └── errors.ts           # DPDP PII-masked dev error snapshot & webhook dispatch
│   ├── modules/
│   │   ├── auth/               # setUserCustomClaims (canonical 8 app roles) & token revocation
│   │   ├── payments/           # Razorpay HMAC verification, refunds & webhook idempotency
│   │   ├── settlements/        # 5% + GST brand commission and month-end branch statements
│   │   ├── petpooja/           # Menu ingestion, KOT order push & 86ing stock webhook
│   │   ├── dispatch/           # Borzo / Shadowfax quotes, booking & tracking webhooks
│   │   ├── porter/             # Retired Porter adapter (409 PORTER_RETIRED unless re-armed)
│   │   ├── tickets/            # 3-tier escalation, refunds & tier inactivity reminder cron
│   │   └── notifications/      # FCM topic dispatch & loud POS audio triggers
│   └── index.ts                # Cloud Functions v2 endpoint exports & CORS whitelist
├── tsconfig.json
└── package.json
```

Razorpay Route per-order splits are retired (2026-11-30): online money is
collected centrally, the brand keeps 5% of pre-GST food value + 18% GST on that
commission plus the courier fee, and the franchise is paid in the month-end
statement (`settlements/`). Porter is retired as well — Borzo, Shadowfax and
restaurant in-house riders are the live delivery paths.

---

## 2. 🛡️ Security & Middleware Pipeline (`core/middleware.ts`)

1. **Bearer Token Authentication (`requireAuth`)**:
   - Validates incoming `Authorization: Bearer <ID_TOKEN>`.
   - Enforces `auth.verifyIdToken(token, true)` with `checkRevoked: true` to prevent usage of revoked tokens.
2. **Role-Based Access Control (`requireRole`)**:
   - Enforces the canonical app-user claim roles: `brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`, `branch_staff`, `driver`, `customer` (assign-time aliases such as `branch_manager`, `cashier`, `kitchen_staff` normalize to these; they are not stored as claims).
   - Registry-first: `admins/{uid}` is the sole role and scope authority. A missing registry row denies unless the one-time `ALLOW_LEGACY_CLAIM_ADMIN` bootstrap is enabled, and every admission passes `isAccountActive` (`403 ACCOUNT_SUSPENDED`). The token claim is not a privilege grant.
3. **Webhook Verification (`verifyPetpoojaAuth`)**:
   - Authenticates Petpooja POS webhook tokens and headers before ingesting orders or stock updates.
4. **Token Invalidation on Role Changes**:
   - `setUserCustomClaims` automatically executes `auth.revokeRefreshTokens(uid)` upon role assignment.
5. **Strict CORS Whitelist**:
   - Exact-origin allowlist in `core/cors.ts` (`APP_ALLOWED_ORIGINS`): the production hosting sites `burgonomics.web.app` / `burgonomics.firebaseapp.com` and `burgonomics-partner-prod.web.app` / `.firebaseapp.com`, the brand domains `burgonomics.com`, `www.burgonomics.com` and `partner.burgonomics.com`, the legacy staging hosts `burgonomics-7faa8.web.app` / `.firebaseapp.com` / `burgonomics-partner.web.app` / `.firebaseapp.com`, and the Capacitor shells `capacitor://localhost` / `https://localhost`. Plain-http localhost dev origins are allowed only outside production. An operator may temporarily trust additional EXACT https origins (for example a Firebase Hosting preview channel) through the comma-separated `APP_EXTRA_ALLOWED_ORIGINS` env var; entries must be bare https origins — wildcards, non-https schemes, paths, queries and malformed ports are ignored. No wildcard and no regex matching.
6. **DPDP Act 2023 PII Masking**:
   - Automated masking for customer phone numbers and IDs in error alerts.

---

## 3. 🔌 HTTP Endpoint Table (Express `api`, `asia-south1`)

Implementation-module names are NOT endpoints — curl these paths (all POST except `/health`):

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /health` | public | `{status:"healthy", timestamp, service}` — assert `.status`, not the exact body |
| `/payments/createPaymentOrder` | optional + schema | server-priced order (MRP from `products`, 5% GST, packaging, coupons); coin/loyalty redemption is retired and answers `409 COIN_REDEMPTION_DISABLED`, idempotent retries |
| `/payments/verifyPayment` | optional + schema | HMAC verify + idempotent fulfilment (Route per-order splits are retired; franchise payouts run through the month-end statement) |
| `/payments/refund` | staff | full/partial refund (no Route reversal — Route is retired) |
| `/payments/webhook` | Razorpay HMAC | capture/fail/refund events; claim-first idempotency |
| `/petpooja/syncMenu` | staff | on-demand branch menu sync |
| `/petpooja/pushOrder` | staff | push one KOT now |
| `/petpooja/pushStock` | staff | single-item 86-ing push |
| `/petpooja/stockWebhook` | Petpooja token | POS → us stock updates |
| `/petpooja/menu-sync` | Petpooja token | menu-push webhook: the outlet's Petpooja POS notifies us of a catalog change and we re-pull that outlet's authoritative menu (valid but unlinked outlet answers 200 with `success:false`; vendor lookup refusal answers 503 so Petpooja retries) |
| `/petpooja/webhook` | Petpooja token | KOT status callbacks |
| `/porter/quote` | optional + schema | retired adapter: fails `409 PORTER_RETIRED` first unless `PORTER_ENABLED="true"` re-arms it; only then is missing pickup/drop GPS a **400 `PORTER_QUOTE_GPS_MISSING`** |
| `/porter/book`, `/porter/rebook` | staff + branch scope | retired adapter (same `409 PORTER_RETIRED` gate); live dispatch is Borzo / Shadowfax / in-house |
| `/porter/webhook` | Porter HMAC | historical callbacks from the retired Porter adapter only; live rider lifecycle arrives from Borzo / Shadowfax |
| `/orders/verifyDeliveryOtp` | staff + branch scope | 4-digit handover OTP (3 attempts, 15-min lockout) |
| `/orders/manualDispatch` | staff + branch scope | in-house rider fallback |
| `/tickets/create`, `/tickets/message` | auth | customer tickets + replies |
| `/tickets/resolve`, `/tickets/escalate` | staff | resolve (refund actions fail LOUD without a captured payment) / escalate |
| `/notifications/dispatch` | brand roles | FCM dispatch |
| `/notifications/subscribe` | auth + ownership-checked | device → branch topic subscription |
| `/customers/adjustCoins` | staff + branch scope | legacy Grill-Coins ledger compensation (the loyalty programme is retired; redemption itself answers `409 COIN_REDEMPTION_DISABLED`) |
| `/auth/setClaims`, `/auth/assignRole`, `/auth/revokeRole` | brand | RBAC (revocation deletes the `admins/` fallback doc) |
| `/auth/migrateGuest` | auth | guest→permanent migration (anonymous-source proof required) |
| `/auth/verifyBonusEligibility` | auth | welcome-bonus check (advisory; grant is atomic) |

Schedulers: hourly menu sync, 5-min KOT + cancel retries, 1-min pending-order alerts, sold-out restore, 15-min ticket reminders, Shadowfax delivery poll (Borzo has no status poller by design; the Porter poll only runs while the retired adapter is explicitly re-armed), dispatch claim sweeps, monthly branch statements + payouts, and retention/erasure maintenance. Auth user-deletion cleanup trigger included.

---

## 4. 🔐 Environment & Secret Configuration

Server keys come from the **`functions/.env` dotenv file** (NOT `firebase functions:config`,
NOT Secret Manager bindings — the code reads plain `process.env`; anything else never
reaches runtime, and a production process then refuses to boot through
`assertProductionKeys` instead of running mocked). Copy `.env.example`, fill, redeploy:

```bash
# Runtime identity: do NOT set FIREBASE_PROJECT_ID / FIREBASE_REGION (or any
# FIREBASE_/X_GOOGLE_/EXT_/KIT_ key) in functions/.env. firebase-tools 15.34.2
# reserves those prefixes and refuses the deploy; the Functions runtime supplies
# GCLOUD_PROJECT and FUNCTION_REGION itself.

# Gateway Secrets
RAZORPAY_KEY_ID=rzp_live_xxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=whsec_xxxxxxxxxxxx
OTP_HMAC_SECRET=<openssl rand -hex 32>   # set BEFORE first deploy; rotating the webhook secret without it kills in-flight OTPs
PETPOOJA_APP_KEY=xxxxxxxx
PETPOOJA_APP_SECRET=xxxxxxxx
PETPOOJA_ACCESS_TOKEN=xxxxxxxx
# Optional rider_info_webhook outbound lane (§06, rider_status_update). Default
# empty in every environment (never falls back to a dev host); required for
# rider-status pushes on enable_delivery: 0 third-party courier orders. Prod:
# PETPOOJA_RIDER_STATUS_URL=https://pponlineordercb.petpooja.com/rider_status_update
PETPOOJA_RIDER_STATUS_URL=
# Hourly menu pull is PUSH-ONLY by default (Petpooja 2026-12-15 ruling: menus
# arrive by inbound push/portal trigger). Manual staff pulls still work when
# PETPOOJA_MENU_URL is set; set PETPOOJA_MENU_PULL_ENABLED=true ONLY if Petpooja
# approves automated hourly outbound menu pulls.
PETPOOJA_MENU_PULL_ENABLED=false
# Porter is retired (2026-10-22): leave these unset. It participates only when
# explicitly re-armed (PORTER_ENABLED="true" restores full dispatch; there is no
# history-only mode); otherwise quote/book calls fail closed with 409 PORTER_RETIRED.
PORTER_API_KEY=prt_live_xxxxxxxx
PORTER_CUSTOMER_ID=cust_xxxxxxxx
PORTER_WEBHOOK_SECRET=prt_whsec_xxxxxxxx
```

Production boot **refuses** a missing Razorpay, Petpooja or `OTP_HMAC_SECRET` value (`assertProductionKeys`), and refuses a keyed Borzo/Shadowfax provider without its webhook secret. Two carve-outs are deliberate: Petpooja secrets are demanded only while the bridge is enabled (`PETPOOJA_ENABLED=false` is a valid, explicit "off"), and the `PETPOOJA_ONLY=true` profile (`petpooja_only` in the deploy lanes) intentionally ships without Razorpay and the delivery OTP, so those are not required in that profile. Porter is retired and is never required.

`BURGONOMICS_ENV` must be `production`, `staging`, or `dev` (ambiguous values are fatal on
the first request/scheduler tick). **Staging also bans every `MOCK_*` flag by default** —
it mirrors live-shaped secrets and a fake KOT/rider there is still acted on. For an
explicit staging exercise only, set `ALLOW_STAGING_MOCKS=true` together with a
non-production `GCLOUD_PROJECT`/`FIREBASE_PROJECT_ID` (`burgonomics-7faa8` today). That
flag is ignored outright on `burgonomics-prod`, and it never weakens a declared
production boot. Schedulers call the same boot guard as HTTP requests, so a scheduler
cannot bypass a misconfigured environment.

Inbound Petpooja callbacks are authenticated by a bearer token. `PETPOOJA_WEBHOOK_TOKENS`
is an optional JSON map `'{"restID":"per-outlet-token"}'` and it is **exclusive once
non-empty**: the payload's `restID` must map to the presented token, and
`PETPOOJA_WEBHOOK_SECRET` no longer authenticates anything — not an unmapped outlet and
not a restID-less payload. The global `PETPOOJA_WEBHOOK_SECRET` authenticates callbacks
**only while that map is empty**, which is the legacy single-secret deployment.
A malformed map fails closed: it denies every callback (401) rather than falling back to
the global secret (`middleware.ts` `verifyPetpoojaAuth`). A Firestore TTL policy on
`petpooja_webhook_replays.expiresAt` is **NOT registered yet** on either project
(checked 2026-12-21; enabling it is an owner action, commands in
`PRODUCTION_RUNBOOK.md` §10): exact
duplicate deliveries (raw body + event/timestamp headers) are refused for the dedup
window. A `x-petpooja-timestamp` header (epoch seconds/ms or ISO) outside ±5 minutes
is rejected; header-less live callbacks are deduped by body hash and marked
`replayGuard: "timestamp_absent"`. Set `PETPOOJA_REQUIRE_REPLAY_HEADERS=true` only after
the vendor actually sends those headers.

**Ticket evidence bucket (optional override).** Support-ticket attachments are only accepted
when the URL points into THIS deployment's Storage bucket under the caller's own
`support-evidence/<uid>/` folder. The bucket is derived at runtime from the Admin SDK's
configured default (`FIREBASE_CONFIG.storageBucket`, i.e. `<project>.firebasestorage.app`),
so there is nothing to configure normally. Set `FIREBASE_STORAGE_BUCKET` only if a custom
bucket serves evidence: when it is set it is the ONLY accepted bucket. Account erasure
deletes `support-evidence/<uid>/**` from that same bucket with the Admin SDK.

---

## 5. 🛠️ Development & Deployment

### Local Emulation & Testing

Run from this `functions/` directory, one command per line (PowerShell 5.1 cannot
chain commands with `&&`):

```bash
# 1. Install dependencies
npm install

# 2. Type check (0 errors)
npm run typecheck

# 3. Run the test suite (counts live in CI, not in this file)
npm test

# 4. Build TypeScript bundle (output: dist/index.js)
npm run build

# 5. Start Firebase Emulators
npm run serve
# or, from the repository root: firebase emulators:start --only functions,firestore
```

### Test Suites

`npm test` is the authority — the list of suites and the test count grow with every
hardening lane, and the functions CI job (`.github/workflows/functions-ci.yml`) records
the actual counts for the commit it runs on. Do not quote a total from this file.

### Production Deployment

Production and staging are separate projects with separate configs. Every command names
BOTH the config and the project; `.firebaserc` defaults to staging, so a command that
names only a project can borrow the wrong deploy surface.

```bash
# Production (project burgonomics-prod, config firebase.json; the effective VPC
# connector is applied in code by functions/src/config/vpcEgress.ts).
# Run from the repository root; the predeploy hook builds functions, or build it first:
npm run build --prefix functions
npx firebase-tools deploy --config firebase.json --project burgonomics-prod --only functions

# Staging (project burgonomics-7faa8, config firebase.staging.json — never firebase.json)
npm run build --prefix functions
npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 --only functions
```

The approval-gated lanes (`deploy-production.yml` / `deploy-staging.yml`) are the normal
path for Petpooja/rules-scoped deploys. Both write `functions/.env` from gated
secrets: the Razorpay/OTP/Petpooja set plus alert webhooks. The **production**
lane (since 2026-12-21) also propagates Borzo/Shadowfax from repository or
`production`-environment secrets/variables, with fail-closed gating and live-host
validation, so a configured provider is not silently dropped there; the
**staging** lane does not propagate dispatch providers. For a full
dispatch-enabled launch, use `node scripts/release/production-rollout.mjs` with
`functions/.env.burgonomics-prod` as the complete profile: it also probes the
store surface (`menu-scope`, `checkout-config`), not just `/health` (see
[PRODUCTION_LAUNCH_INPUTS.md](../PRODUCTION_LAUNCH_INPUTS.md)).
See [RELEASE_AND_INTEGRATION_GUIDE.md](../RELEASE_AND_INTEGRATION_GUIDE.md) and
[PRODUCTION_RUNBOOK.md](../PRODUCTION_RUNBOOK.md) §7a.

