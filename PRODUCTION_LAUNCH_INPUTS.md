# Production launch inputs — live status (2026-12-03)

This file is the precise hand-off for the remaining owner actions. Do **not**
paste secret values into chat; put them in the paths below and tell me the file
is ready. I will deploy/read them through the tooling without printing values.

> **Current state, 2026-12-21 (read first; the dated sections below are snapshots):**
> On `burgonomics-prod` the old **Petpooja-only `api` is deployed**; the **full API is
> NOT**. Petpooja live keys/endpoints, the HL Road binding (`petpoojaStoreId: dzk8i3gy`,
> numeric alias `135148`), the 47 POS-mapped products and a 2026-12-21 menu sync are
> verified; `PETPOOJA_STOCK_PUSH_ENABLED=false`. Borzo production values and the
> callback are configured in the production profile (read-only quote verified
> 2026-12-21; Borzo confirmed on 2026-12-21 that both order and delivery
> callbacks are enabled and no IP whitelist is needed; wallet ₹0 with a
> self-serve top-up path that needs owner payment; commercials via Sangita
> Bhatia), Shadowfax has been requested
> but is not contracted, Razorpay onboarding is blocked at the Business PAN
> upload, and the per-outlet FSSAI licence remains the release-blocking legal
> fact (a public FoSCoS candidate at the HL Road premises is not yet confirmed
> for the app legal entity; covered by the owner's time-boxed risk acceptance
> for the functions rollout only; store submission stays excluded). The full-launch deploy path is
> `scripts/release/production-rollout.mjs` with `functions/.env.burgonomics-prod` (see
> "Blocking: put these in `functions/.env.burgonomics-prod`"). The `deploy-production.yml`
> / `deploy-staging.yml` lanes propagate Borzo/Shadowfax env (production with
> fail-closed gating and live-host validation; staging without the production
> live-host gate); dispatch still stays fail-closed in any lane until a provider's
> required credentials/config are present. Production Petpooja env shapes are
> validated by `production-rollout.mjs --check-petpooja-env` before `.env` write.
> Firestore index counts and "Functions not deployed" statements in the dated
> sections below are historical and superseded: `firestore.indexes.json` plus
> `node scripts/verify-firestore-indexes.mjs --project <projectId>` are authoritative.
> For the two-day HL Road launch, run `node scripts/release/hl-road-readiness.mjs --live`
> and follow `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md`.

## Review-5 launch-critical behavior (2026-12-07)

Addendum; the earlier sections below are unchanged. These are launch gates, not
credentials — no secret values belong here.

- **First production admin (verify before seeding):** `requireRole` reads
  `admins/{uid}` as the sole role authority; a token claim alone admits nobody.
  Admin row counts are dated, conflicting snapshots (0 `admins` rows on
  2026-12-04; 1 brand owner seeded per 2026-12-08) and cannot be read from this
  repo. Run a read-only check before seeding: the `seedFirstAdmin` plan
  (`npm --prefix functions run backfill:seed-admin -- --uid <uid> --email "<owner email>" --phone "<E.164 phone>" --outlets <outlets.json> --project burgonomics-prod`)
  prints the existing admin count with zero writes, or
  `node scripts/audit-staff-rule-access.mjs --project burgonomics-prod`.
  If no brand-owner row exists, seed `admins/{uid}` + `users/{uid}` (`active: true`)
  and set claims via the Admin SDK. The existing
  `scripts/pilot-20261128/provision-kitchen-login.mjs` documents that document
  shape but refuses `burgonomics-prod` (staging-only). `ALLOW_LEGACY_CLAIM_ADMIN`
  is a one-time bootstrap fallback, default `false` — unset it after seeding.
- **Petpooja replay auth:** inbound auth accepts the optional
  `PETPOOJA_WEBHOOK_TOKENS` `restID`→token map, and that map is **exclusive once
  configured**: the payload's restID must map to the presented token, and
  `PETPOOJA_WEBHOOK_SECRET` authenticates only while the map is empty (not as a
  per-outlet fallback). A malformed map denies every callback and fails closed.
  Replay keys hash the raw body plus event/timestamp
  headers into `petpooja_webhook_replays`. **The Firestore TTL policy on
  `petpooja_webhook_replays.expiresAt` is NOT registered** (checked 2026-12-21:
  no TTL policy exists on production or staging), so replay documents do not
  expire until an owner enables it:
  `gcloud firestore fields ttls update expiresAt --collection-group=petpooja_webhook_replays --enable-ttl --project=burgonomics-prod`
  (`PRODUCTION_RUNBOOK.md` §10 has the full command set). Vendor callbacks are header-less today:
  they still get body-hash dedup and are marked `replayGuard: "timestamp_absent"`.
  Set `PETPOOJA_REQUIRE_REPLAY_HEADERS=true` only after the vendor actually
  sends those headers.
- **Staging mocks:** staging bans mocks by default. `ALLOW_STAGING_MOCKS=true`
  is an explicit opt-in on a non-`burgonomics-prod` project only; it is refused
  on production and never weakens a production boot.
- **Partner release build:** a production-mode `npm run build` requires
  `VITE_FIREBASE_PROJECT_ID=burgonomics-prod` (the allowlisted production id;
  no override, staging refused). `VITE_API_BASE` is required and must be the
  HTTPS production Cloud Functions base
  (`https://asia-south1-burgonomics-prod.cloudfunctions.net`);
  `VITE_FUNCTIONS_API_URL` and `VITE_PETPOOJA_PROXY_URL` are optional, but when
  set each must use that same exact production host. Placeholders fail closed in
  `burgonomics-partner/scripts/release-config.ts`. CI uses `--mode staging`.
  Do not weaken the guard to make a build pass.
- **Customer release build:** a release bundle fails at boot on a blank,
  non-HTTPS or `.example` API base. The customer base is `VITE_API_BASE_URL`
  (`VITE_API_URL` is the native alias); `VITE_API_BASE` is the partner-side
  variable. Both must be real for release. See
  `burgonomics-foundation-core/src/core/config/env.ts`.
- **Branch creation:** outlets are born `active: false` with `status` of
  `coming_soon` or `paused`; launch goes through `POST /stores/setOperatingStatus`.
  A direct client create of `active: true` / `status: active` is denied.
- **Deferred config/data:** App Check stays monitor-only until
  `APP_CHECK_ENFORCEMENT=true`; remove `products.costPrice` from public docs
  and legacy private fields from `admin_stores` (data migration); pin chat
  `senderName` from the caller profile (deferred).

### Post-fix operational gates (2026-12-07, appended)

1. **Deploy gate — first admin.** Re-check the live admin count read-only before
   deploying (the snapshots conflict: 0 `admins` rows on 2026-12-04 vs 1 brand
   owner seeded per 2026-12-08; see the 2026-12-07 note above). Do not deploy
   functions or rules until a real `admins/{uid}` row exists with a `role`,
   `users/{uid}.active: true`, and matching claims. Two acceptable sequences:
   (a) seed via Admin SDK/console before deploy; (b) deploy with
   `ALLOW_LEGACY_CLAIM_ADMIN=true`, call `POST /auth/assignRole` for the first
   brand owner, then redeploy with that flag unset. Verify a brand owner and a
   branch owner can each call a real staff route after seeding. Note:
   `deploy-production.yml` does not propagate `ALLOW_LEGACY_CLAIM_ADMIN`, so the
   legacy-claim bootstrap path must run through the local
   `node scripts/release/production-rollout.mjs --confirm burgonomics-prod`
   profile (temporarily add `ALLOW_LEGACY_CLAIM_ADMIN=true` to
   `functions/.env.burgonomics-prod`, then remove and redeploy), or seed the
   first `admins/{uid}` row via Admin SDK/console before deploying through CI.
2. **Shadowfax before enabling.** `SHADOWFAX_CONTRACT_VERIFIED` and
   `SHADOWFAX_HMAC_CONFIRMED` remain `false` until one live payload per status
   is captured, the timestamp field used by `eventTimestampMs` is confirmed,
   and raw-body HMAC-SHA256 callback signing is agreed (declared production
   refuses the static shared-header fallback). A mapped state change with no
   recognized timestamp is parked for review, not applied. Do not set the flags
   without that evidence (credentials alone never enable it).
3. **Emulator schedules.** A fresh clone has no `functions/.env`, so the new
   scheduler guard fails closed. Set `BURGONOMICS_ENV=dev` for local emulator
   runs; from the repo root, PowerShell one-liner:
   `$env:BURGONOMICS_ENV="dev"; firebase emulators:start --only functions,firestore`
   (bash: `BURGONOMICS_ENV=dev firebase emulators:start --only functions,firestore`).
4. **Known residual (KDS).** Low residual: on an outlet/operator scope switch,
   an order arriving before the first hydrated snapshot may be primed as
   already seen and miss the arrival cue (the alarm count still arms). Logged
   as a residual only; no code change claimed.

## Verified state — 2026-12-04

Update to the earlier 2026-12-03 sections below, which are kept unchanged.
Only the facts listed here were verified on 2026-12-04.

### VERIFIED

**Heads & CI (all pipelines green at the time of writing)**

- Monorepo `ef39b14` (code `a4add4a`), customer `0d25401`, partner `68cdb9c`.
- Android JUnit + iOS simulator + both boot-budget gates run in CI.

**Security**

- Firestore rules now make `admins/{uid}` the sole role authority (token-claim fallback removed) — demotion takes effect immediately for direct client access; deployed to prod (hash `778f28bd`).
- Suspension now blocks settlement downloads and store-directory writes; invites refuse unverified pre-registered emails; account deletion requires `auth_time` < 5 min; the bonus phone oracle is closed.
- HTTP surface: uid-keyed limiter (per-instance ceiling documented), stricter OTP/quote budgets, opaque 500 bodies, JSON 404/500, no-store on authenticated responses, no `x-powered-by` + nosniff/HSTS/referrer headers — verified live on staging.
- PII: production error screen no longer exposes stack/paths/UA; spaced-format phone numbers are masked before snapshots/alerts; GPS, ticket, draft and notification-pref caches purge on account deletion; partner offline cache trimmed to id/name/role/branchIds.

**Feature**

- Order ratings now persist server-side (`POST /orders/rate`, `order_ratings/{orderId}` server-only) with honest success/error copy; one rating per order, owner + terminal status enforced.

**Perf**

- Boot budgets enforced (customer 412,918 B gzip / budget 455k; partner 449,081 B gzip / budget 494k, measured on the real pre-paint closure).
- Petpooja scan/menu-sync read amplification cut (25→5 queries, 6→3 catalogue walks, 100 tx.get→1 getAll, 500-doc badge scan→count aggregation).
- E2E 28/28 (18 axe routes + 10 webview).

### GAPS (owner)

- **Dated snapshot 2026-12-04 (superseded 2026-12-18):** Production Functions still undeployed at that date (Cloud Functions/Run APIs disabled; Razorpay live keys absent). Current: the old Petpooja-only `api` is deployed; the full API is not (see the 2026-12-18 statement at the top).
- Legal pages still show 5 `[TO BE SUPPLIED]`.
- iOS AASA missing for `partner.burgonomics.com` and a 37-byte placeholder on `burgonomics.web.app`.
- Petpooja token + numeric outlet IDs pending.
- Tenant mapping resolved: `burgonomics-prod` = production, `burgonomics-7faa8` = staging; staging has 4 legacy admins-doc holders that the new rules would deny — `scripts/audit-staff-rule-access.mjs` is the mandatory preflight before deploying rules there.

## Late findings — 2026-12-04 (evening)

Addendum to the verified state above. Only the facts listed here were verified
on the evening of 2026-12-04.

### 1. POS alert worker regression, found and fixed

- Today's read-cost change switched `posPendingAlerts` to
  `orderBy(createdAt desc)`, but `firestore.indexes.json` only declared the
  ASCENDING composite, so all five status scans failed with code 9
  FAILED_PRECONDITION.
- The worker caught each failure as a warning, so 2-minute and 5-minute staff
  alerts were silently dead from the 09:49Z staging deploy until the fix.
- Evidence: 400+ warning lines 11:27Z–12:46Z ('The query requires an index');
  probe of both projects failed all five statuses pre-fix.
- Fix: DESC composite added and deployed to prod + staging (READY); both
  projects now return OK for all five; the worker logs
  `[POS Pending Alerts] 2m=0 5m=0` with no warnings.
- Code follow-up: a code-9 fault now raises a high-severity snapshot instead
  of a warning, plus `scripts/verify-firestore-indexes.mjs` as a pre-deploy
  gate.

### 2. Production catalogue has no POS identity

- `burgonomics-prod` products: 1568 total, 0 with `petpoojaItemId`, 0 with a
  legacy `prod_<branchId>_<itemId>` doc id; `restId` present on all 1568,
  `branchId` on all 1568.
- Staging: 1735 products, 223 with `petpoojaItemId`, 167 legacy `prod_` ids.
- Consequence: `catalogPosItemId()` resolves `""` for every prod product, so
  order push cannot emit a KOT line until vendor item ids are mapped.
- Needs the numeric Petpooja item ids (owner input) plus a mapping/backfill;
  this is a launch blocker independent of the missing live keys.
- Also 112 prod products point at a `branchId` with no `branches` doc, and
  1 `admin_stores` doc has no branch link.

### 3. Disaster recovery

- Both projects: PITR enabled (7-day retention), daily backup schedule (7-day
  retention, 7 READY snapshots each), delete protection enabled, single
  region `asia-south1`.
- Dated 2026-12-04 record (superseded 2026-12-21): No export jobs to Cloud Storage; Firestore TTL is enabled only on `rate_limits` and `petpooja_webhook_replays` (accepted-residuals §11/§18), with no TTL on the audit/snapshot/quote collections. **Correction:** no TTL policy is registered on either project (checked with `gcloud firestore fields ttls list`) — see `PRODUCTION_RUNBOOK.md` §10 for the enable commands.
- Unbounded-growth evidence in staging: `dev_error_snapshots` 3106 (oldest
  2026-10-15), `admin_audit_logs` 1964, `petpooja_sync_logs` 1515,
  `delivery_fee_quotes` 441, notifications subcollections 274.
- Spend budget could not be verified (billing budgets API disabled/403).
- Recommended: 90-day weekly backup schedule, TTL on the
  audit/snapshot/quotes collections, off-site export bucket, and a
  console-verified budget.

### 4. Schedulers

- Dated snapshot 2026-12-04: staging had 19 Cloud Scheduler jobs for
  the then-19 `onSchedule` exports, all in `asia-south1`, 18 ENABLED and
  `monthlyBranchSettlements` PAUSED. **Current correction (live 2026-12-22):**
  `functions/src/index.ts` exports 25 `onSchedule` functions; staging has 22
  jobs live (missing `anonymiseAgedRecords`, `archiveAdminAuditLogs`,
  `resweepIncompleteAccountErasures`) and `monthlyBranchSettlements` is
  ENABLED. Re-run `gcloud scheduler jobs list` before quoting counts/states.
- Dated snapshot 2026-12-04: prod had none (Cloud Scheduler/Functions/Run APIs
  not enabled at that date); a first prod functions deploy creates the jobs for
  the scheduled exports automatically. Current prod only has the Petpooja-only
  `api`, so no scheduler jobs exist there today.

## Verified state — 2026-12-03 (evening)

Update to the earlier 2026-12-03 section below, which is kept unchanged.
Only the facts listed here were re-verified this evening.

### VERIFIED

**Code & CI (all three repos green on HEAD)**

| Repo | HEAD | Signal |
|---|---|---|
| monorepo | `7c44503` | green |
| customer | `f92c27e` | green, Android JUnit (`./gradlew testDebugUnitTest`) runs on every build; first run caught a real compile error, fixed; iOS simulator build green |
| partner | `f5d2a02` | green |
| E2E (Playwright) | — | 10/10 against freshly built bundles; discovery pinned to the root spec |

**Security / deps**

| Area | Before → after | Notes |
|---|---|---|
| functions `npm audit` | → 0 advisories | after the firebase-admin 14 modular migration (364 files); staging redeployed and live-verified: `/health` 200, unauthenticated Petpooja callback 401, Get Store Status 200 with a real Firestore read |
| partner `npm audit` | 12 → 6 advisories, 2 → 0 critical | react-router patched; web FCM dead export removed; boot JS reduced |
| customer `npm audit` | 30 → 27 advisories, 2 → 0 critical | remaining highs are the `@grpc/grpc-js` Firestore chain (browser bundle unaffected) plus dev-only tar/minimatch with no non-breaking fix |

**Firestore / data**

- **Prod composite indexes (historical snapshot, 2026-12-03):** the then-deployed set was rechecked after the three builds finished. Do not quote a count from this snapshot: `firestore.indexes.json` is the source of truth for the expected set and `node scripts/verify-firestore-indexes.mjs --project burgonomics-prod` is the check (`gcloud firestore indexes composite list --project burgonomics-prod` for raw state).
- **Commercial-fee migration COMPLETE:** secrets backfilled for 28 branches (`toCopy 0`), fields removed from every branch doc (`toRemove 0`), partner UI brand-only.
- **Firestore + Storage rules deployed from repo** (CLI reported `released rules`); a read-only dry-run proves compilation but cannot diff the live release — a deploy by an authorised operator is the closure.

### GAPS (owner inputs, unchanged)

- **Production Functions (superseded historical snapshot, 2026-12-03):** at that date Functions were NOT deployed (`cloudfunctions.googleapis.com` / `run.googleapis.com` disabled; API 404 was platform-level). Current state is the 2026-12-18 statement at the top of this file: the old Petpooja-only `api` is deployed; the full API is not. The full rollout is still blocked on live Razorpay keys.
- **Legal pages (superseded by later legal-facts update — see `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0):** generated `LEGAL-FACTS-NEEDED.md` reports **0 facts missing, 2 facts unverified (1 release-blocking)** — per-outlet FSSAI licence (masked constant omitted; **blocks store submission**) and operational monitoring of the temporary `tech@burgonomics.com` contact (owner instruction 2026-12-28, Aditya Dave; supersedes the 2026-12-16 `support@burgonomics.com` placeholder; dedicated support@/privacy/nodal mailboxes are not printed and remain a follow-up). CIN resolved (partnership firm, no CIN applies); named Grievance Officer/phone not required (owner decision 2026-12-10). Partner Terms/EULA are now drafted in the Partner app `/terms` route (legal review recommended).
- **iOS Universal Links:** `burgonomics.web.app/.well-known/apple-app-site-association` is an empty 37-byte placeholder and `partner.burgonomics.com/.well-known/apple-app-site-association` is missing. Android assetlinks are present. AASA must be generated with the real TEAM_ID and published per host before store submission; otherwise links fall back to the browser.
- **Petpooja production token delivery + numeric outlet IDs still pending;** static egress IP `34.180.60.7` verified IN_USE.

## Verified state — 2026-12-03

Re-checked today against prod. Only evidence present in the repo or observed
today was used; anything not re-checked is marked NOT VERIFIABLE rather than
assumed.

### VERIFIED

- **Firestore + Storage rules on prod equal the repo.** The CLI reported
  `latest version already up to date` and then `released rules
  firestore.rules` (hash `4230F4BE…`); Storage rules behaved the same
  (`already up to date` → released). Deployed content equals repo content.
- **Composite indexes (historical snapshot, 2026-12-03):** prod and staging
  were READY for the then-current manifest. This snapshot is superseded and its
  count must not be quoted: the manifest is `firestore.indexes.json`, and a
  project's deployed set is checked with
  `node scripts/verify-firestore-indexes.mjs --project <projectId>`.
- **Static egress:** connector `burgonomics-conn` READY, NAT
  `burgonomics-nat` MANUAL_ONLY on router `burgonomics-router`, reserved IP
  `34.180.60.7` IN_USE.
- **Hosting:** root, `/legal/privacy`, `/legal/terms`,
  `/legal/refund-policy`, `/legal/grievance` and
  `/.well-known/assetlinks.json` all return 200; the assetlinks fingerprint
  is present.
- **Partner notification tray** reads `users/{uid}/notifications`. Direct
  staff sends persist a row; topic broadcasts do not (by design).

### BLOCKED

- **Production Cloud Functions (historical snapshot, 2026-12-03; superseded).**
  At that date `gcloud functions list --project burgonomics-prod` reported the
  Cloud Functions API had never been used and prod `/api` returned the platform
  404 page, while staging `/api/health` returned 200. Current state (2026-12-18,
  top of this file): the old Petpooja-only `api` is deployed; the full API is
  not. Blocker for the full rollout: live Razorpay keys still absent (owner
  item 3 below).
- **Legal pages (current state supersedes this 2026-12-03 snapshot):** 0
  `[TO BE SUPPLIED]` marks; still blocking on 2 unverified facts — mailbox
  confirmation and per-outlet FSSAI (see checklist §0). Owner items 1–2 below
  reflect the current blockers.
- **Notification dependency (new):** if no developer-alert channel
  (`SLACK_DEV_WEBHOOK_URL` / `DISCORD_DEV_WEBHOOK_URL`) is configured, a
  notification-store outage causes visible trigger redeliveries for customer
  confirmations. This is the intended `noisy beats silent` tradeoff. Setting
  one of the two vars is recommended (owner item 12).

### NOT VERIFIABLE (from the repo alone)

- Whether the Petpooja vendor whitelisted `34.180.60.7` (needs vendor
  confirmation — owner item 4).
- Live Razorpay KYC/keys, APNs key, Play Console access, real-OTP SMS
  behaviour (owner items 3, 6, 7, 9).

## Already done

- Production Firebase project `burgonomics-prod` is active on Blaze.
- Production Firestore rules, Storage rules and the composite-index set of the
  2026-12-03 snapshot were deployed. Do not quote that index count: the current
  expected set is `firestore.indexes.json`, checked with
  `node scripts/verify-firestore-indexes.mjs --project burgonomics-prod`.
  Production Cloud Functions: only the **old Petpooja-only `api`** is deployed.
  The coordinated full rollout (new exclusive-GST API + rules/functions,
  `PETPOOJA_ONLY` off) is prepared in
  `scripts/release/production-rollout.mjs` and remains blocked on the live
  Razorpay keys and per-outlet FSSAI data below.
- Production Authentication (2026-12-17): **Phone provider enabled**, authorized
  domains include `burgonomics.web.app` and `burgonomics-partner-prod.web.app`,
  SMS region policy is India allowlist. **1 test phone number is configured** in
  production and an API-level `sendVerificationCode` + `signInWithPhoneNumber`
  check with the fixed code succeeded on 2026-12-17 (test Auth user created, no
  SMS sent). The test number and fixed code are **not reproduced here** — they
  belong only in App Store Connect / Google Play review notes, never in this
  repo. App UI OTP sign-in on physical Android/iOS is **still NOT verified** (an
  API-level check does not prove the app UI; the emulator previously hit a
  reCAPTCHA timeout); this remains a blocking pre-submission item — see
  `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.4.
- Production Cloud Messaging V1 enabled; **Web Push key pair generated**.
- Release SHA-1 + SHA-256 registered for both Android apps.
- Production Android/iOS/Web SDK configs downloaded to
  `.session-evidence/20261129/prod-configs/` (not committed).
- Legal identity from the GST REG-06: **PANCHTATVA FOODS**, GSTIN
  **24ABHFP6677N1ZG**, A-802 Unicus Shyamal, Shyamal Cross Road, Satellite,
  Ahmedabad 380015; CIN is **Not applicable (partnership firm)**.
- Customer web/mobile bundles no longer expose `window.useAuthStore`, demo
  payment copy, synthetic zero-charge or unsigned payment signatures.
- Deck lime `#c2d929` added to the brand tokens; customer UI still uses the
  forest-green + mascot + MonstroSolid/Montserrat language.

## Blocking: put these in `functions/.env.burgonomics-prod`

The file already exists with `BURGONOMICS_ENV=production`, a generated
`OTP_HMAC_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, the live Petpooja bridge config
(`PETPOOJA_ENABLED=true`, keys + production endpoints + HL Road binding), Borzo
production values (`BORZO_ENABLED=true`, production token + webhook secret set,
`BORZO_BASE_URL` unset), and Shadowfax/Porter disabled. It is currently `PETPOOJA_ONLY=true` (API
serves only `/health` and `/petpooja/*`). For the full Customer/payments rollout:
set `PETPOOJA_ONLY=false` (or remove it), add the live Razorpay server
credentials, and add the live Razorpay publishable key to
`burgonomics-foundation-core/.env.production.local` (and the GitHub
`MOBILE_PRODUCTION_ENV` secret). GitHub environments (2026-12-21): `production`
exists with the owner as required reviewer and currently holds only
`OTP_HMAC_SECRET` and `GOOGLE_SERVICES_JSON_BASE64`; `FIREBASE_SERVICE_ACCOUNT`,
`APPLE_TEAM_ID` and `MOBILE_PRODUCTION_ENV` are still absent
(`android-release-customer` / `android-release-partner` were created empty):

```ini
RAZORPAY_KEY_ID=rzp_live_...
RAZORPAY_KEY_SECRET=...
```

For HL Road delivery end-to-end, Borzo's production values are already set in
`functions/.env.burgonomics-prod` (2026-12-21; Shadowfax is added only once its
contract is verified):

```ini
BORZO_ENABLED=true
BORZO_API_KEY=...          # set; value never printed
BORZO_WEBHOOK_SECRET=...    # set; value never printed
# BORZO_BASE_URL stays unset to use the production default
# https://robot-in.borzodelivery.com
```

The production token answered `GET /client` HTTP 200 and a read-only production
quote from HL Road to the Burgonomics office returned HTTP 200
`is_successful:true`, `order_price` 69.49 (no booking created). After the HL Road
pin correction, a re-run read-only production calculate-order on 2026-12-21 with
both contact phones supplied returned HTTP 200 `is_successful:true`,
`payment_amount` 75.07, route distance 4,203 m and no warnings/errors; no booking
was created (the 69.49 quote remains as history). The cabinet
callback URL is the production `/api/dispatch/webhooks/borzo` with a callback
token. Borzo API Support (Igor) confirmed on 2026-12-21 that the account is
registered for the Ahmedabad region, both order and delivery callbacks are
enabled and no IP whitelisting is needed (production API calls are allowed);
commercial terms go through Sangita Bhatia. Still pending: the wallet shows ₹0
(self-serve top-up unpaid), 0 bound bank cards and company requisites.

The test-host Borzo token in `functions/.env` is NOT production-ready; never
place `robotapitest-in.borzodelivery.com` in the production profile. Check the
complete live/read-only state first (Firestore data, production API, hosting,
local profile, courier readiness):

```bash
node scripts/release/hl-road-readiness.mjs --live
node scripts/release/production-rollout.mjs --check
```

Then run the guarded rollout from the repository root:

```bash
node scripts/release/production-rollout.mjs --confirm burgonomics-prod
```

`--check` fails closed on any missing live key, `PETPOOJA_ONLY=true`, wrong
native Firebase config, or a release-blocking FSSAI fact without a valid owner
risk acceptance. The per-outlet FSSAI fact is the only one the owner may waive
(`_config/owner-risk-acceptances.json`): the acceptance must be at most 30 days
old, still valid through its Asia/Kolkata expiry day, scoped to
`functions-full-rollout` and exclude `store-submission`, and it produces a
warning instead of a pass (the fact stays unverified and the legal pages are
unchanged). Missing facts and every other blocking fact still fail closed. The
confirmed run performs the staff-rule and index preflights, builds `functions`,
deploys `functions,firestore` with `firebase.json` to `burgonomics-prod` using
production env temporarily, and verifies `/api/health`. No hosting deploy is
performed by this script; see `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md` for
the manual hosting/app deploy prerequisites. A storage-only redeploy must always
use the explicit project form so it cannot hit the staging default in
`.firebaserc`:

```bash
firebase deploy --config firebase.json --project burgonomics-prod --only storage
```

### Live webhook URLs to register (go live only after the Functions deploy)

Production currently serves the old Petpooja-only `api`; the full API routes
are in the coordinated rollout above. Register/confirm these after the deploy
(this list matches `client-handover/STORE_SUBMISSION_CHECKLIST.md` §2):

- Razorpay: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments/webhook`
- Petpooja order: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook`
- Petpooja stock: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/stockWebhook`
- Petpooja menu sync: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/menu-sync`
- Borzo: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/borzo`
  (cabinet callback URL + token set 2026-12-21; Borzo confirmed 2026-12-21 that both order and delivery callbacks are enabled and no IP whitelist is needed; still contract-gated for the final dispatch rollout)
- Shadowfax: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/shadowfax`
  (contract-gated: requires `SHADOWFAX_CONTRACT_VERIFIED`, `SHADOWFAX_HMAC_CONFIRMED` for raw-body HMAC-SHA256 production callbacks, and vendor confirmation first)

## Blocking: frontend production build

Write two separate files (do not commit them). The rollout preflight
(`node scripts/release/production-rollout.mjs --check`) enforces exactly the
variables each app reads — they are not interchangeable:

**Both apps** (`burgonomics-foundation-core/.env.production.local` and
`burgonomics-partner/.env.production.local`):

- `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`,
  `VITE_FIREBASE_PROJECT_ID=burgonomics-prod`,
  `VITE_FIREBASE_STORAGE_BUCKET=burgonomics-prod.firebasestorage.app`,
  `VITE_FIREBASE_MESSAGING_SENDER_ID=411634422858`,
  the matching web `VITE_FIREBASE_APP_ID`
- `VITE_APP_ENV=production`
- `VITE_RAZORPAY_KEY_ID=rzp_live_...` (publishable; Customer only — required live)
- `VITE_MAPS_API_KEY=...` (Google Maps; address picker)
- `VITE_PETPOOJA_ENABLED=false` until the vendor endpoint persists orders
  (`save_order`; see owner item 4 below). The runbook flips it to `true` only
  after that vendor confirmation.

**Customer only** — `burgonomics-foundation-core` reads these
(`src/core/config/env.ts`; `VITE_API_URL` is a legacy alias, leave it unset):

- `VITE_API_BASE_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api`
- `VITE_PAYMENTS_API_BASE_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments`
- `VITE_PUSH_ENABLED=true` (the Customer push kill-switch; the Partner app has
  no src reader for it)
- `VITE_PUSH_VAPID_PUBLIC_KEY=BAZJogEgFFY0L_daBRUHjn7kkHBepQbqmA2e6b_IYfo1d8F-7M6P2kAjwL7VpborZ7qeXcfDjnnQNVx38wnqGeI`
  (web push; the Customer app reads this name. Its `pushNotifications.ts` also
  accepts the legacy `VITE_FCM_VAPID_KEY` fallback, but the Partner name below is
  not the Customer's documented variable)

**Partner only** — the Partner app reads `VITE_FUNCTIONS_API_URL`
(`src/services/partnerFunctionsApi.ts`) and `VITE_API_BASE`
(`src/core/config/env.ts`; required or its production build fails closed). It
does NOT read `VITE_API_BASE_URL` / `VITE_PAYMENTS_API_BASE_URL`:

- `VITE_FUNCTIONS_API_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api`
- `VITE_API_BASE=https://asia-south1-burgonomics-prod.cloudfunctions.net/api`
- `VITE_FCM_VAPID_KEY=<the Firebase project's Web Push public key>` (web push;
  the Partner app reads this name, NOT `VITE_PUSH_VAPID_PUBLIC_KEY`)

Without the live Razorpay key the production Customer build intentionally fails
closed; I will not bypass that guard.

## Still owner-supplied

1. **FSSAI licence number for every live outlet** (real 14-digit number per
   outlet; the masked constant must be replaced) and the outlet list (name,
   full address, coordinates, opening hours). The customer app must show the
   licence of the kitchen that cooks the order. Public FoSCoS candidate
   2026-12-21 (not recorded as a legal fact): active Registration
   `20726033001301` at the HL Road premises under
   `HIGHSPRIT CREATIONS LLP (BURGONOMICS)` (older premises records inactive);
   Panchtatva Foods has only its active Motera registration `20726034000103`
   and no HL Road record. Owner/legal must confirm whether the franchise
   outlet registration may be used/displayed by the app legal entity.
2. **Temporary support contact / mailboxes**: owner instruction 2026-12-28
   (Aditya Dave) uses `tech@burgonomics.com` as the temporary printed
   privacy/grievance/nodal contact while dedicated support@/`privacy@`/`nodal@`
   mailboxes are arranged; confirm tech@ is monitored (external test email
   received and answered) and create dedicated mailboxes as an operational
   follow-up. A named Grievance Officer and officer phone are **not required**
   (owner decision 2026-12-10); CIN is resolved as partnership firm, no CIN
   applies.
3. **Razorpay live KYC/keys** — **[STILL BLOCKED]** production
   `RAZORPAY_KEY_ID` (rzp_live_*), `RAZORPAY_KEY_SECRET` and customer
   `VITE_RAZORPAY_KEY_ID` are absent; the webhook secret is set. *(Dated snapshot
   2026-12-03: webhook secret open; superseded.)* Onboarding 2026-12-21: the
   existing account is in Test Mode, 10% complete; the website
   `https://burgonomics.web.app`, channels (Website/Android App/iOS App) and
   business type (Registered / Partnership) are entered, and it is blocked at
   the Business PAN upload: the firm GST REG-06 certificate PDF was rejected by
   the OCR ("Provided image is not clear please re-upload clear image"), so the
   actual firm PAN card image/PDF is required (no substitute document was made;
   the temporary upload is not stored in this repository), with
   KYC/bank/current-account documents incomplete.
4. **Petpooja** — **[LIVE BRIDGE CONFIGURED 2026-12-21; SITE VERIFICATION OPEN]**
   Live keys/endpoints are set, HL Road is bound to `dzk8i3gy` (numeric alias
   `135148`), 47/1,568 products are POS-mapped under `dzk8i3gy`, and the
   2026-12-21 menu sync updated 47/deleted 0 (`catalogueReady:true`). Still
   required before flipping `VITE_PETPOOJA_ENABLED` to true: vendor
   confirmation that `save_order` persists orders plus the on-site physical KOT
   and real 86ing test. Other outlets still need per-outlet mappings. GCP egress
   remains whitelisted: static egress **`34.180.60.7`** (`burgonomics-egress-ip`,
   asia-south1; connector `burgonomics-conn` 10.8.0.0/28 READY; NAT
   `burgonomics-nat`; manual-IP mode, all subnets, re-confirmed IN_USE
   2026-12-03) covers ALL outlets and ALL inbound API calls (save_order,
   rider_information, update_order_status). *(Dated snapshot 2026-12-03: keys
   and vendor persistence confirmation pending; superseded.)*
5. **Borzo** production token + callback secret + written contract —
   **[PRODUCTION PROFILE CONFIGURED 2026-12-21; WALLET PENDING, CALLBACKS ENABLED]**:
   `BORZO_ENABLED=true`, a production token and webhook secret are set, the
   callback URL/token are in the cabinet, and a read-only production quote
   passed (no booking). Borzo API Support (Igor) replied 2026-12-21: the
   account is registered for the Ahmedabad region, both order and delivery
   callbacks are enabled, and no IP whitelisting is needed (production calls
   allowed); commercial terms go through Sangita Bhatia. Still pending: wallet
   funding (₹0; a self-serve top-up path exists via the header balance → Add
   balance with Razorpay/PayTM/Invoice, but no payment was completed), 0 bound
   bank cards (`GET /api/business/1.8/bank-cards`) and company requisites
   (Payments & bills asks for a GST number for invoices; saving requisites
   previously failed on missing bank/IFSC/branch). **Shadowfax** contract, token,
   client code, callback secret and `SHADOWFAX_CONTRACT_VERIFIED` —
   **[REQUESTED 2026-12-21; STILL BLOCKED]** (`SHADOWFAX_ENABLED=false`; the
   Hyperlocal form was submitted and a follow-up email referencing ticket
   #VJSF-1005282 was sent; the vendor has only auto-acknowledged, no human
   reply yet). Delivery checkout requires
   at least one live provider quote; exact env names and callback URLs are in
   `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md`.
6. **Apple APNs auth key** (`.p8`, Key ID, Team ID) for iOS push; Apple
   Developer/App Store Connect access and TestFlight secrets.
7. **Google Play Console** app access/service account for uploads, and the
   production signing-key backup.
8. **Monitoring**: alert email/phone and a monthly budget threshold.
9. **Test phone number / OTP** — **done 2026-12-17:** production has 1 reviewer
   test number configured and API-level sign-in with the fixed code verified
   (no SMS sent; values are kept only in store review notes). Remaining: physical
   Android/iOS app-UI OTP verification on the production build; permission to
   incur real SMS charges for a live non-test OTP send/receive test.
10. Confirm the official support WhatsApp number. I used the deck's
    **+91 63576 80401** in the app.
11. Confirm whether production should start with Petpooja/Borzo/Shadowfax
    disabled (orders + KDS + counter cash work) or wait for those integrations.
12. **Recommended (not blocking launch):** set `SLACK_DEV_WEBHOOK_URL` or
    `DISCORD_DEV_WEBHOOK_URL` in the Functions env so a notification-store
    outage pages a developer channel instead of surfacing as visible
    trigger redeliveries on customer confirmations.
13. **Franchise bank details for every outlet** (account holder, account number,
    IFSC) for the manual month-end payout. All online money is collected
    centrally by Panchtatva Foods; the statement shows the net payable after the
    5% pre-GST food commission, 18% GST on that commission, the customer-paid
    courier fee, the 2.36% gateway fee confirmed by Aditya Dave 2026-12-07, and
    the separate 5% + GST cash commission. The flat monthly fee and per-order
    Razorpay Route transfers were retired 2026-11-30. No payout rail is live by
    default: the RazorpayX payout worker exists behind disabled-by-default,
    fail-closed flags (`RAZORPAYX_PAYOUTS_ENABLED` /
    `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED`, see `functions/ASSUMPTIONS.md`), and
    with it disabled `settlement_payments` only records a payout
    reference, it does not move money. Store the details through a secure
    owner-controlled channel, not in chat or app code.
14. **Commercial model confirmed by Aditya Dave 2026-12-07**: the owner decided
    on 2026-12-06 that the ~2.36% gateway fee is charged to the branch on online
    net after refunds (a refund reverses the fee), and that completed cash AND
    counter-UPI sales carry the separate 5% + 18% GST commission. Aditya
    confirmed the blended 2.36% rate across payment methods and that the fee
    stays charged to the branch.

## Production catalogue — migrated 2026-12-01

`burgonomics-prod` is no longer empty. Deploying rules/indexes never copied
data; the real catalogue lived only in `burgonomics-7faa8`. It was copied with
the demo and test rows excluded:

| Collection | Docs | Source |
|---|---:|---|
| `branches` | 28 | 26 migrated + `akshar-chowk`, `kota` created from their storefronts |
| `stores` | 16 | all non-demo storefronts |
| `admin_stores` | 16 | admin mirror |
| `products` | 1,568 | 56 shared items per outlet, identical menu everywhere |
| `categories` | 15 | full taxonomy |
| `petpooja_categories` / `petpooja_products` | 13 / 63 | POS catalogue |
| `banners` | 4 | local image paths |
| `app_settings` | 1 | pricing config |

Excluded on purpose: `demo` branch/store, 335 demo products, 112 menus keyed to
outlets that have no branch record, and all orders, payments, users, admins,
refunds, settlements, audits and logs.

Every one of the 16 storefronts now has `partnerBranchId`, a matching branch
document, and exactly 56 products joined by
`products.restId == stores.petpoojaRestId`.

**Open data caveat:** those `rest_*` values are seed identifiers, not live
Petpooja outlet codes. They keep the menu join working today. When the real
Petpooja account is connected, menu sync must rewrite each outlet's `restId`
and the branch/store `petpoojaRestId` together, or the outlet will show an
empty menu.

## How to verify after deploy

Read-only checks (nothing here prints secret values):

```bash
gcloud functions list --project burgonomics-prod
gcloud firestore indexes composite list --project=burgonomics-prod
```

Rules/storage freshness check — re-running must report `already up to date`
when prod already matches the repo:

```bash
firebase deploy --config firebase.json --project burgonomics-prod --only firestore:rules
firebase deploy --config firebase.json --project burgonomics-prod --only storage
```

Hosting + legal pages (all must return 200; then confirm no `[TO BE
SUPPLIED]` remains on the rendered pages):

```bash
for p in "" "legal/privacy" "legal/terms" "legal/refund-policy" "legal/grievance" ".well-known/assetlinks.json"; do
  curl -s -o /dev/null -w "%{http_code} $p\n" "https://burgonomics.web.app/$p"
done
curl -s -o /dev/null -w "%{http_code} staging /api/health\n" "https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api/health"
```
