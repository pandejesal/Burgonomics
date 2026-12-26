# BURGONOMICS — Production Runbook

> Single reference for going live and staying live. Last updated: 2026-12-23.
> Rule: **Petpooja is the only POS.** Everything else is a dev fallback.

## 1. System map

| Part | Path | Deploy target | Gate |
|---|---|---|---|
| Delivery / Customer app | `burgonomics-foundation-core/` | Firebase Hosting `burgonomics-app` → `dist/mobile` | `npm test --prefix burgonomics-foundation-core`, then `npm run build:mobile:staging --prefix burgonomics-foundation-core` and `npm run test:budget:mobile --prefix burgonomics-foundation-core` (staging build + boot budget; a production build is fail-closed; one command per line, no `&&`) |
| Partner / POS Ops app | `burgonomics-partner/` | Firebase Hosting `burgonomics-partner` → `dist` | Full `web` job of the partner repo's `.github/workflows/ci.yml`: `typecheck`, `typecheck:config`, `typecheck:test-harness`, `typecheck:new-tests`, `lint`, `test`, `build:staging`, then `check:budget`, each as `npm run <script> --prefix burgonomics-partner`; the native/release node tests and Python guards are in `burgonomics-partner/AGENTS.md` and run from that directory. `typecheck && build` alone is **not** the gate. |
| Backend API + schedulers | `functions/` | Cloud Functions `asia-south1`, `api` entrypoint | `npm test --prefix functions`, then `npm run build --prefix functions` |
| DB + rules | `firestore.rules`, `firestore.indexes.json` | `firebase deploy --config firebase.json --project burgonomics-prod --only firestore` | — |
| Hosting assets (both apps) | app repos `dist/mobile` + `dist` | `.github/workflows/deploy-hosting.yml` (`--only hosting`) | AASA/assetlinks validator (fail closed) |
| Legacy (do not deploy) | `_archive/`, `*/netlify/functions` | — | reference only |

Firebase projects (region `asia-south1`):

| Role | Project id | Hosting site | API base |
|---|---|---|---|
| **Production** | **`burgonomics-prod`** | `burgonomics` (`burgonomics.web.app`), partner `burgonomics-partner-prod` | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api` |
| Staging / sandbox | `burgonomics-7faa8` | `burgonomics-7faa8`, partner `burgonomics-partner` | `https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api` |

API override: `VITE_FUNCTIONS_API_URL`. Health: `GET /health`. `burgonomics-7faa8`
is the `.firebaserc` `default` alias, so every deploy must name `-P production`
(or `--project burgonomics-prod`) explicitly.

> Historical confusion: this runbook was first written against
> `burgonomics-7faa8` (still the CLI default), while the launch inputs, the live
> `burgonomics.web.app` hosting target and the VPC connector all identify
> `burgonomics-prod` as production.

**Deploy config split (do not mix):** production deploys use
`npx firebase-tools deploy --config firebase.json -P production ...`. `firebase.json`
keeps the production-only VPC stanza as a declarative record, but firebase-tools
15.34.2 does not apply `functions[].vpcConnector` to 2nd-gen functions: the
connector that actually ships is applied in code by
`functions/src/config/vpcEgress.ts` (imported first by `functions/src/index.ts`)
through `setGlobalOptions` for `burgonomics-prod` (`ALL_TRAFFIC`; static egress
`34.180.60.7`). Staging deploys use
`npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 ...`
(no connector). A staging deploy must never reference a production resource;
the full commands and the rule are in `README.md` §4, enforced by
`npm run test:deploy-config`.

## 1a. Mandatory staff-access preflight (read-only)

Before ANY change to `firestore.rules` or any staff-role / `admins` / claims
migration, audit the exact project you are about to change:

```bash
node scripts/audit-staff-rule-access.mjs --project burgonomics-prod
```

Requires ADC, uses GET requests only, and refuses to guess a project from
`.firebaserc`. Output contains only aggregate counts, `sha256(uid)` truncated
to 8 hex chars and a classification: `OK`, `MISSING_ADMINS`, `ROLE_MISMATCH`,
`INACTIVE_OR_MISSING_USERS`, `ADMIN_DOC_NO_STAFF_CLAIM`, `ORPHAN` or
`CASE_VARIANT_ROLE`. No name, email, phone, token or raw uid is printed.
Exit `0` = no account would be denied by the deployed `hasRole` /
`staffActive` rules; `1` = denials, remediate before deploying; `2` = usage,
ADC or read failure, never treat as a pass. The role list mirrors
`firestore.rules`; re-check it whenever those roles change.

## 1b. Staging staff-registry caveat (`burgonomics-7faa8`, 2026-12-04)

A read-only preflight on staging found 14 auth users and 9 `admins` docs. Four
admins-doc holders would be denied by the registry-only rules: one role
`Developer` (case variant — the rules' exact `in roles` check fails), two
missing `users/{uid}` profiles, and one `users/{uid}` without `active: true`.
A fifth holder has no staff claim (drift warning, not a rule denial). This is
staging data: recorded here, not modified. **Do NOT deploy the new
registry-only rules to `burgonomics-7faa8` until those four accounts have been
confirmed and either backfilled or their `admins` docs deleted.** Production
(`burgonomics-prod`) had 1 user / 0 `admins` docs in this 2026-12-04 snapshot and
passed with exit `0` (a later 2026-12-08 snapshot records 1 brand owner seeded —
re-verify read-only, §1e).

### Planned: Blaze (not started)
Third app (rider/delivery-ops). When created: same production project
(`burgonomics-prod`), reuse
`orders` contract (`utils/orderContract.ts` pattern), add its hosting target
to `firebase.json`, add a row to this table.

## 1c. Scheduler jobs on staging (`burgonomics-7faa8`, live checked 2026-12-22)

`functions/src/index.ts` exports 25 `onSchedule` functions. Live `gcloud scheduler jobs list --project burgonomics-7faa8 --location asia-south1` on 2026-12-22 returns **22 jobs** - the 2026-12-04 snapshot below was 19 and three exports are still missing on staging (`anonymiseAgedRecords`, `archiveAdminAuditLogs`, `resweepIncompleteAccountErasures`). `monthlyBranchSettlements` is **ENABLED** (not paused) in the live staging scheduler as of 2026-12-22, so it runs daily as a real staging money-statement job. Always re-read live state before reporting counts/states:

```powershell
gcloud scheduler jobs list --project burgonomics-7faa8 --location asia-south1 --format="table(name.basename(), schedule, state)"
```

**Do not assume production scheduler state from a deploy.** The schedule in
`functions/src/index.ts` is the source; a project's deployed job keeps the
schedule it was last created with until the next functions deploy reconciles it, so
a changed cron can lag. A partial deploy (the Petpooja-only `api` profile) may
already have created a subset of the jobs, so read the live list before reporting
counts or states:

```powershell
gcloud scheduler jobs list --project burgonomics-prod --location asia-south1 --format="table(name.basename(), schedule, state)"
```

A full functions deploy creates the jobs for the scheduled exports in that
profile; the staging scheduler state is project state and does not travel with a
deploy. The 2026-12-04 pause/resume procedure for `monthlyBranchSettlements` is
historical: the job is already ENABLED on staging; confirm live state instead of
re-enabling or pausing it blindly.

## 1d. Franchise money flow (owner-confirmed 2026-12-06; GST model updated 2026-12-16)

Owner decision 2026-12-16: menu prices are **ex-GST**; 5% GST (CGST 2.5% + SGST
2.5%) is added at checkout on the discounted food amount **and on the packaging
fee**; delivery is untaxed. New orders are stamped `pricing.taxModel =
"exclusive"` with `foodGst`/`packagingGst`; orders saved before 2026-12-16
without that stamp remain GST-inclusive legacy rows. Petpooja KOTs for new
orders send `tax_inclusive:false` + food `item_tax`, packaging GST in the
`pc_*` fields, and use the order's paid-price snapshot so menu price changes
after payment do not block or reprice the kitchen ticket. The manual menu-sync
button and vendor-triggered menu pushes both remain active
(`PETPOOJA_MENU_URL` must be configured for manual sync).

All outlets are franchise-owned. All online money is collected centrally by
Panchtatva Foods. The brand retains 5% of the pre-GST net food value, 18% GST on
that commission, and the customer-paid courier fee (Borzo / Shadowfax); on a
completed cash delivery the outlet collected that fee in cash, so the same fee
is recovered in the statement. Owner decision 2026-12-06 (commercial policy
confirmed by Aditya Dave 2026-12-07): completed cash AND counter-UPI walk-in
sales carry a separate 5% + 18% GST commission, and the 2.36% Razorpay gateway
fee is charged to the branch on online net after refunds (a refund reverses the
fee on the refunded amount). The counter commission is settled through the same
statement; if it exceeds the online payable the branch owes the balance. Cash
and counter-UPI food money otherwise stays at the outlet. The flat monthly fee
was retired 2026-11-30, and
per-order Razorpay Route transfers are retired. **No payout rail is live by
default**: the RazorpayX payout worker (`functions/src/modules/payouts/*`, with
the `monthlyBranchPayouts` scheduler) exists behind `RAZORPAYX_PAYOUTS_ENABLED`
and `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED`, both default `false` and fail-closed
(see `functions/ASSUMPTIONS.md` §"Automated RazorpayX Franchise Payouts").

Month-end flow:

1. **Generate statements** — `POST /settlements/generate` (or the
   `monthlyBranchSettlements` scheduler, which runs daily at 00:20 Asia/Kolkata as
   an idempotent retry for the previous month: the first successful pass writes
   `settlement_runs/{monthKey}.completed` and later days are no-ops), using
   `POST /settlements/list` and `/settlements/csv` to review them.
2. **Review unpaid** — work only statements that are complete and not yet paid;
   incomplete scans and unmatched captures must be resolved first.
3. **Record payout reference** — call `POST /settlements/markPaid` with the
   bank transfer reference and date. The `settlement_payments` ledger records
   the payout; it does not initiate one unless the RazorpayX payout worker is
   explicitly enabled.
4. **Franchise paid** — with the payout worker disabled (the default), the
   manual bank transfer to the franchise's bank details is the actual payment;
   the ledger entry and the statement move no money. `POST /settlements/payout`
   and the `monthlyBranchPayouts` scheduler can disburse a statement only when
   the owner enables `RAZORPAYX_PAYOUTS_ENABLED` /
   `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED` and configures the RazorpayX secrets
   (`functions/ASSUMPTIONS.md`).

The estate-wide `settlement_payment_references/{referenceKey}` claim prevents
one bank UTR from crediting two branch-months across manual mark-paid and
RazorpayX payout settlement. A detected duplicate-reference conflict blocks the
ledger (`payoutBlocked` / `manualRecoveryRequired`), writes a deterministic
`unmatched_payments` row and raises one HIGH ops alert; manual mark-paid and new
payouts refuse until a `brand_owner`/`developer` resolves it with
`POST /settlements/resolveReferenceConflict` (`{ payoutId, reason, confirm: true }`,
authenticated + App Check), which marks the row resolved, clears the block only
when the marker still names that payout, and writes an `admin_audit_logs` entry
(`settlement_reference_conflict_resolved`). A stale marker is refused; a second
resolve is a no-op.

The full calculation and supersession notes are in
`references/backend_upgrade_spec.md` §3.1 and `functions/ASSUMPTIONS.md`.

## 1e. Review-5 launch-critical behavior (2026-12-07)

Short addendum; sections above and below are unchanged. More context is in
`PRODUCTION_LAUNCH_INPUTS.md`; env contracts are in `functions/.env.example`.

1. **Seed the first admin before any `/auth/assignRole` call.** `requireRole`
   treats `admins/{uid}` as the sole role authority — a token claim alone admits
   nobody. Admin counts are dated snapshots (§1b: 0 on 2026-12-04; 1 brand owner
   seeded per 2026-12-08), so re-check read-only first: run the `seedFirstAdmin`
   plan or `node scripts/audit-staff-rule-access.mjs --project burgonomics-prod`.
   If no brand-owner row exists, create the `admins/{uid}`
   registry row plus `users/{uid}.active: true` and claims through the Admin SDK
   first. `scripts/pilot-20261128/provision-kitchen-login.mjs` documents that
   shape but is staging-only (it refuses `burgonomics-prod`).
   `ALLOW_LEGACY_CLAIM_ADMIN` (default `false`) is a bootstrap-only fallback —
   unset it after seeding.
2. **Petpooja replay auth.** Inbound callbacks are unsigned BEARER calls
   (`Authorization: Bearer <token>` or the vendor's `x-petpooja-token` header)
   — there is no inbound HMAC. `PETPOOJA_WEBHOOK_TOKENS` is a per-outlet
   `restID`→token map and is **exclusive once configured**: the payload's
   restID must map to the presented token, and the global
   `PETPOOJA_WEBHOOK_SECRET` no longer authenticates unmapped or restID-less
   payloads (the global secret applies only while the map is empty). A
   malformed map denies every callback. The Firestore TTL policy on
   `petpooja_webhook_replays.expiresAt` is **NOT registered yet** (§10 has the
   exact enable command); header-less callbacks still get
   body-hash dedup and are marked `replayGuard: "timestamp_absent"`. Set
   `PETPOOJA_REQUIRE_REPLAY_HEADERS=true` only after the vendor sends
   timestamp/event headers.
3. **Staging mocks.** `ALLOW_STAGING_MOCKS=true` is an explicit opt-in on a
   non-`burgonomics-prod` project only; staging bans mocks by default and the
   flag is refused on production.
4. **Partner release build.** A production-mode `npm run build` requires
   `VITE_FIREBASE_PROJECT_ID=burgonomics-prod` (the allowlisted production id;
   there is no override, and the staging id is refused outright).
   `VITE_API_BASE` is required and must be the HTTPS production Cloud Functions
   base (`https://asia-south1-burgonomics-prod.cloudfunctions.net`);
   `VITE_FUNCTIONS_API_URL` and `VITE_PETPOOJA_PROXY_URL` are optional, but when
   set each must use that same exact production host. CI uses `--mode staging`.
   Do not weaken `burgonomics-partner/scripts/release-config.ts` to make a
   build pass.
5. **Customer release build.** A release bundle refuses a blank, non-HTTPS or
   `.example` API base at boot. Set the customer base `VITE_API_BASE_URL`
   (`VITE_API_URL` on native) to the real HTTPS backend; `VITE_API_BASE` is the
   partner-side variable. Do not weaken
   `burgonomics-foundation-core/src/core/config/env.ts`.
6. **Branch creation.** Outlets are born `active: false` with `status` of
   `coming_soon` or `paused`; activation goes through
   `POST /stores/setOperatingStatus`. A direct client create of `active: true`
   / `status: active` is denied.
7. **Deferred config/data.** App Check is monitor-only until
   `APP_CHECK_ENFORCEMENT=true`; public `products.costPrice` and legacy private
   `admin_stores` fields need a data migration; chat `senderName` pinning is
   deferred.

### Post-fix operational gates (2026-12-07, appended)

1. **Deploy gate — first admin.** Re-check the live count first (the snapshots
   differ: 0 `admins` rows on 2026-12-04 vs 1 brand owner seeded per 2026-12-08;
   §1b). Do not deploy functions or rules until a real
   `admins/{uid}` row exists with a `role`, `users/{uid}.active: true`, and
   matching claims. Two acceptable sequences: (a) seed with the Admin SDK or the
   console BEFORE deploying; (b) deploy with `ALLOW_LEGACY_CLAIM_ADMIN=true`,
   call `POST /auth/assignRole` for the first brand owner, then redeploy with
   `ALLOW_LEGACY_CLAIM_ADMIN` unset. After seeding, verify a brand owner AND a
   branch owner can each call a real staff route. Note: `deploy-production.yml`
   does not propagate `ALLOW_LEGACY_CLAIM_ADMIN`, so the legacy-claim bootstrap
   path must run through the local
   `node scripts/release/production-rollout.mjs --confirm burgonomics-prod`
   profile (temporarily add `ALLOW_LEGACY_CLAIM_ADMIN=true` to
   `functions/.env.burgonomics-prod`, then remove and redeploy), or seed the
   first `admins/{uid}` row via Admin SDK/console before deploying through CI.
2. **Shadowfax before enabling.** `SHADOWFAX_CONTRACT_VERIFIED` and
   `SHADOWFAX_HMAC_CONFIRMED` stay `false` until one live payload per status
   has been captured AND the timestamp field actually used by `eventTimestampMs`
   is confirmed AND production callback signing is agreed. Declared production
   accepts only raw-body HMAC-SHA256, not a static shared header, so do not
   enable Shadowfax in production on a static-header-only contract (the
   production deploy gate, rollout preflight, readiness and runtime eligibility
   all require the HMAC confirmation flag). A mapped state change with no
   recognized timestamp is parked for review, not applied. Do not set the flags
   without that evidence; keys alone never enable it.
3. **Emulator schedules.** A fresh clone has no `functions/.env`; the new
   scheduler guard (`assertScheduledRuntime`) fails closed on an unset
   `BURGONOMICS_ENV`. For local emulator runs set it explicitly, from the repo
   root (PowerShell):
   `$env:BURGONOMICS_ENV="dev"; firebase emulators:start --only "functions,firestore"`
   (bash: `BURGONOMICS_ENV=dev firebase emulators:start --only functions,firestore`).
4. **Known residual (KDS).** Low residual: on an outlet/operator scope switch,
   an order arriving before the first hydrated snapshot may be primed as
   already seen and miss the arrival cue (the alarm count still arms). Recorded
   only; no code change claimed.

## 1f. HL Road two-day real-branch readiness (2026-12-21)

Use this when the team visits the real HL Road (Navrangpura) branch to place
real orders and run delivery end to end. The full operator sequence, owner
inputs, site test script and rollback are in
`client-handover/HL_ROAD_LAUNCH_RUNBOOK.md`.

Current verified state on `burgonomics-prod`:

- **Readiness (2026-12-23, `hl-road-readiness.mjs --live --json`):**
  Firestore 12/13 PASS (1 blocker: menu sync 35h stale > 24h). Local profile: 4 blockers (`PETPOOJA_ONLY=true`,
  non-live/missing Razorpay server keys, non-live customer `VITE_RAZORPAY_KEY_ID`)
  and 4 warnings (`VITE_PETPOOJA_ENABLED=false` both apps, stock push off,
  Shadowfax off, owner-accepted FSSAI). Endpoints: 3 blockers (`menu-scope` 503,
  `checkout-config` 503, stale live legal terms) and `/health` PASS. Deployed
  runtime: 3 blockers (`api`-only with 0 Cloud Scheduler jobs, `PETPOOJA_ONLY=true`,
  missing VPC connector `burgonomics-conn`/`ALL_TRAFFIC`), 2 supporting warnings
  (Razorpay server keys, no courier env), OTP PASS and deployed Petpooja config
  check PASS (enabled + credentials + live URLs); total 11 BLOCK / 6 WARN / 18 PASS (adds `firestore.menu_sync` stale > 24h while the api-only deployment has no scheduler job).
- **VPC egress (fixed in source 2026-12-21, not yet deployed):** the deployed
  `api` has no VPC connector. `functions/src/config/vpcEgress.ts`, imported first
  by `functions/src/index.ts`, now applies `burgonomics-conn` + `ALL_TRAFFIC` via
  `setGlobalOptions` on `burgonomics-prod` (firebase-tools 15.34.2 ignores the
  `firebase.json` stanza). It takes effect on the next production functions
  deploy; static egress is `34.180.60.7`. Verify:
  `gcloud functions describe api --region asia-south1 --gen2 --project burgonomics-prod --format="value(serviceConfig.vpcConnector)"`.
- **Petpooja data/bridge:** `branch_secrets/hl-road.petpoojaStoreId` is
  `dzk8i3gy` (numeric alias `petpoojaRestId: 135148` retained for reverse
  lookups); `branches/hl-road.phone` is set; 47/1,568 products are POS-mapped
  under `restId: dzk8i3gy` with `petpoojaTaxInclusive:false`; the 56 legacy
  `rest_navrangpura` products are excluded from the storefront menu scope.
  `stores/str_001` + `admin_stores_private/str_001` resolve to
  `hl-road`/`dzk8i3gy`; the HL Road free-delivery threshold is Rs.300. A live
  menu sync on 2026-12-21 updated 47, deleted 0 and reported
  `catalogueReady:true`; vendor callback traffic is present. Live keys and
  production endpoints are configured. Still unverified: live `save_order`
  persistence, physical KOT printout and real POS 86ing; `PETPOOJA_STOCK_PUSH_ENABLED=false`
  and `VITE_PETPOOJA_ENABLED=false` (standby until `save_order` persistence is
  confirmed).
- **Borzo (2026-12-21):** production values and the callback are configured in
  `functions/.env.burgonomics-prod` (`BORZO_ENABLED=true`, production token +
  webhook secret set, `BORZO_BASE_URL` unset so the live host applies). The
  production token answered `GET /client` HTTP 200 and a read-only production
  quote from HL Road to the Burgonomics office returned HTTP 200
  `is_successful:true`, `order_price` 69.49 (no booking). After the HL Road pin
  correction, a re-run read-only production calculate-order with both contact
  phones supplied returned HTTP 200 `is_successful:true`, `payment_amount`
  75.07, route distance 4,203 m and no warnings/errors; the 69.49 quote stays
  as history. No booking was created. Borzo API Support
  (Igor) confirmed on 2026-12-21 that the account is registered for the
  Ahmedabad region, both order and delivery callbacks are enabled, and no IP
  whitelisting is needed (production calls allowed); commercial terms go
  through Sangita Bhatia. Pending: the wallet shows ₹0 (a self-serve top-up
  path exists via the header balance → Add balance with Razorpay/PayTM/Invoice,
  but needs owner payment), 0 bank cards are bound (`GET
  /api/business/1.8/bank-cards`), and company requisites remain open. The
  callback route is still blocked locally by `PETPOOJA_ONLY=true` until the
  full rollout.
- **Storefront data repairs (2026-12-21):** `stores/str_001.hours` and
  `admin_stores/str_001.hours` are `{open:'11:00 AM', close:'11:30 PM'}`
  matching `branches/hl-road.operatingHours`; their absence made the Customer
  app fail closed with "Outlet hours are not configured yet" (the server's
  legacy `isOpen` is not enough for the client). `branches/hl-road.coordinates`
  was corrected from ~23.0371,72.5484 (Gujarat University/Panjrapole) to
  23.034362,72.5548094, matching `stores/str_001` and the external Google-place
  listing (Navrangpura 380009); `stores/str_001` coordinates were unchanged
  (already finite). All 47 POS-mapped products under `dzk8i3gy` already carry
  `branchId: hl-road` (44 in stock; 3 unavailable on all three triplet flags)
  and the 56 legacy `rest_navrangpura` products stay excluded. Live readiness
  reported 0 Firestore blockers/warnings at the 2026-12-21 snapshot; the
  2026-12-23 run has one stale `firestore.menu_sync` blocker. `store.pricing.packingChargePerItem=5`
  exists, while the branch's Petpooja packaging sync is understood as
  `applicableOn:NONE, charge:0` (unchanged by this work).
- **Still blocked:** live Razorpay keys (`RAZORPAY_KEY_ID`/`KEY_SECRET` empty;
  customer publishable key absent; the account is in Test Mode, onboarding 10%,
  blocked at the Business PAN upload after the GST REG-06 certificate PDF was
  rejected by the OCR, so the actual firm PAN card is required), per-outlet
  FSSAI release fact (deferred by the owner; the only waivable fact, accepted
  2026-12-21 for `functions-full-rollout` only in
  `_config/owner-risk-acceptances.json` through 2027-01-20 inclusive
  (Asia/Kolkata) with `store-submission` excluded; the acceptance must stay at
  most 30 days old, so the preflight warns instead of blocking on it while the
  fact stays unverified and the legal pages unchanged),
  Shadowfax contract and
  credentials (`SHADOWFAX_ENABLED=false`, `SHADOWFAX_CONTRACT_VERIFIED=false`;
  the Hyperlocal form was submitted 2026-12-21 with a follow-up email
  referencing ticket #VJSF-1005282; only an auto-acknowledgement so far), the
  full functions rollout (production currently has only the Petpooja-only
  `api`: 0 scheduler jobs, no VPC connector, no Razorpay server keys and no
  courier env in the deployed runtime), and hosting/app redeploy with owner
  `APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT` and `MOBILE_PRODUCTION_ENV`
  (the live customer site still serves the staging bundle). Delivery checkout
  fails closed without at least one live provider quote. `production-rollout.mjs --check` remains
  blocked on `PETPOOJA_ONLY=true` plus the missing live Razorpay server keys and
  customer `VITE_RAZORPAY_KEY_ID`, with the owner-accepted FSSAI fact as a
  warning.
- **Storefront pin (resolved 2026-12-21):** `branches/hl-road.coordinates` is
  now 23.034362,72.5548094 (was ~23.0371,72.5484), matching the storefront and
  the external Google-place listing; the earlier ~0.72 km storefront-vs-courier
  advisory came from that stale branch pin and no longer applies.

Run the read-only readiness gate before changing anything and again after the
owner inputs land:

```bash
node scripts/release/hl-road-readiness.mjs --live
node scripts/release/production-rollout.mjs --check
```

## 2. Key inventory — where every credential comes from

### 2a. Server (`functions/.env` dotenv file — never `firebase functions:config`, never in client bundles)

> The v2 backend reads plain `process.env` via dotenv (`functions/src/config/env.ts`).
> `firebase functions:config` is dead on this runtime and unbound Secret Manager
> secrets are unread — keys set through either mechanism NEVER reach the code and
> production refuses to boot (fail-closed through `assertProductionKeys`; a mock
> engages only on an explicit `MOCK_*="true"`). Copy `functions/.env.example` → `functions/.env`.
>
> **Deploying from a checkout that lacks `functions/.env` reproduces this
> failure.** `.env` is gitignored, so a fresh clone, a CI runner or a
> `git worktree` has NO env file: the deploy packages 0 variables and the
> functions refuse to boot in production through `assertProductionKeys`
> (staging/production never fall back to mock mode). If you deploy from anywhere other than this working tree,
> copy `functions/.env` across FIRST and prove it landed; `firebase deploy`
> prints `Loaded environment variables from functions\.env` when it did.
> **Do not "fix" this by removing `.env*` / `**/.env*` from `functions.ignore`
> in `firebase.json`.** That list keeps the dotenv file out of the uploaded
> source bundle on purpose: the CLI reads it locally and injects the values as
> function environment. Uploading it would ship your secrets to Cloud Storage
> and would make the console the source of truth for credentials.
> Second trap, same class: the CLI's source-analysis step must load the whole
> bundle within 10 s. A cold cache (fresh worktree, first run) takes ~30 s and
> fails with "User code failed to load. Cannot determine backend specification.
> Timeout after 10000" — warm the cache and re-run before suspecting the code.

| Variable | From | Format | Used by |
|---|---|---|---|
| `PETPOOJA_APP_KEY` | Petpooja team via `developerapi.petpooja.com` | 32 chars | outbound only: save_order body / menu headers |
| `PETPOOJA_APP_SECRET` | Petpooja team (same panel) | 40 chars | outbound only: save_order body. NEVER an inbound credential — callbacks are unsigned bearers, there is no webhook HMAC |
| `PETPOOJA_ACCESS_TOKEN` | Petpooja team (same panel) | 40 chars | outbound `Authorization: Bearer` |
| `PETPOOJA_WEBHOOK_SECRET` | set per environment | — | inbound shared bearer (only while `PETPOOJA_WEBHOOK_TOKENS` is empty) |
| `PETPOOJA_WEBHOOK_TOKENS` | JSON `restID -> token` map | — | per-outlet inbound bearers; EXCLUSIVE once configured (no global fallback) |
| `PETPOOJA_MENU_URL` / `PETPOOJA_ORDER_URL` / `PETPOOJA_CANCEL_URL` | live endpoints issued for this merchant | clean `https://…`, no userinfo | menu / order push / cancel. REQUIRED in production when the bridge is on — the AWS dev/sandbox hosts are refused there, never a default |
| `RAZORPAY_KEY_ID` / `KEY_SECRET` / `WEBHOOK_SECRET` | Razorpay dashboard | `rzp_live_…` | payments; deploy **refuses** to boot in production on mock keys (`assertProductionKeys`) |
| `OTP_HMAC_SECRET` | `openssl rand -hex 32` — set BEFORE first prod deploy | 64 hex chars | delivery-OTP HMAC. Dedicated secret, no fallback: `assertProductionKeys` refuses to boot in production without it |
| `PORTER_*` | — | — | **RETIRED, opt-in only** (`PORTER_ENABLED=true` re-arms). Not required at boot and never in the required-key checklist: finishing the retirement (blank keys) must not brick production |
| `FIREBASE_SERVICE_ACCOUNT` | GitHub `production` environment (deploy secret) | JSON | Firebase CLI / Admin SDK at deploy time — it is NOT a `functions/.env` key |
| Project id / region | Functions runtime | `GCLOUD_PROJECT` / `FUNCTION_REGION` | Never write `FIREBASE_PROJECT_ID` / `FIREBASE_REGION` (or any `FIREBASE_`/`X_GOOGLE_`/`EXT_`/`KIT_` key) into `functions/.env`: firebase-tools 15.34.2 reserves those prefixes and refuses the deploy |

Mock semantics (server): a mock engages **only** on the exact string
`MOCK_*="true"` (`functions/src/config/env.ts` `explicitMock`). A missing,
empty, renamed or mistyped flag is LIVE, fail-closed — production boot refuses
any active mock and stages demand live keys for enabled integrations. There is
no missing-key auto-mock: blank keys deny webhooks and refuse enabled paths,
they never mint mock orders/riders.

### 2b. Clients (`.env`, Vite — safe to ship, no secrets)

| Variable | Meaning |
|---|---|
| `VITE_PETPOOJA_ENABLED` | `true` ONLY after Petpooja confirms `save_order` persists orders (`PRODUCTION_LAUNCH_INPUTS.md` owner item 4); default `false` until then = the Petpooja admin surface runs in standby and the gateway refuses to start on use (fail-closed, no fallback gateway) |
| `VITE_PETPOOJA_PROXY_URL` | override Functions base (default derived from project id) |
| `VITE_API_BASE_URL` | Customer app's canonical API base (production: the `burgonomics-prod` `/api` URL) |
| `VITE_FUNCTIONS_API_URL` | override Functions base (Partner `partnerFunctionsApi.ts`; Customer functions helper) |
| `VITE_API_BASE` | Partner app's `appConfig.api.baseUrl` — REQUIRED in a production build (fails closed) |
| `VITE_PAYMENTS_API_BASE_URL` | payments base (Delivery) |
| `VITE_RAZORPAY_KEY_ID` | publishable key only (`rzp_live_…` in prod) |
| `VITE_FIREBASE_*` / `VITE_FIREBASE_CONFIG` | Firebase web config (browser-public by design) |

## 3. Go-live checklist (in this order)

0. **Staff preflight (mandatory, §1a)**: run the read-only audit against the
   exact project before any `firestore.rules` change or staff migration. An
   exit of `1` (denials) or `2` (read/ADC failure) blocks the change.
1. **Keys**: Petpooja key set (outbound trio + inbound bearer/map + live
   `PETPOOJA_MENU_URL`/`PETPOOJA_ORDER_URL`/`PETPOOJA_CANCEL_URL`) → Functions
   env. Razorpay live keys → Functions env + client publishable key. Porter is
   retired and NOT part of go-live (opt-in only, §2a).
2. **Link outlets** (§5): write the canonical `branch_secrets/{branchId}`
   outlet binding + set `stores/{id}.partnerBranchId` + confirm restIDs.
3. **Deploy backend**: run the composite-index preflight below, then from the
   repo root (naming BOTH the config and the project — `.firebaserc` defaults to
   staging, so a bare `--only` deploy would hit `burgonomics-7faa8`):
   ```bash
   firebase deploy --config firebase.json --project burgonomics-prod --only "functions,firestore"
   # storage.rules is not part of the rollout script; ship it explicitly when it changed:
   firebase deploy --config firebase.json --project burgonomics-prod --only storage
   ```
4. **Verify backend**: `GET …/api/health` → assert the FIELD, not the exact body:
   `$health = Invoke-RestMethod -Uri "https://<production-host>/api/health"; if ($health.status -ne "healthy") { throw "health check failed" }`
   (the handler returns `{status, timestamp, service}` — exact-match checks false-fail).
5. **Flip clients (conditional)**: set `VITE_PETPOOJA_ENABLED=true` in both apps
   ONLY after Petpooja confirms `save_order` persists orders (the vendor
   confirmation tracked in `PRODUCTION_LAUNCH_INPUTS.md` → "Still
   owner-supplied" item 4); until then keep `VITE_PETPOOJA_ENABLED=false` (see
   `PRODUCTION_LAUNCH_INPUTS.md` → "Blocking: frontend production build").
   Then rebuild → deploy hosting:
   ```powershell
   firebase deploy --config firebase.json --project burgonomics-prod --only "hosting:burgonomics-app,hosting:burgonomics-partner"
   node scripts/verify-live-hosting.mjs
   ```
   The credential-free path is the manual `Deploy hosting (manual)` workflow
   (`.github/workflows/deploy-hosting.yml`): it builds both publish dirs with
   `APPLE_TEAM_ID`, runs `scripts/validate-mobile-hosting.cjs` (AASA +
   assetlinks, fail closed), records each app's resolved commit id in the job
   summary, runs `--only hosting` against `burgonomics-prod`, and finally runs
   `scripts/verify-live-hosting.mjs`, which now also asserts the served bundles
   name `burgonomics-prod` (not `burgonomics-7faa8`).
6. **Smoke test**: place a test order → KOT prints (Partner Orders), menu sync pulls
   (Partner Dashboard → Petpooja sync), a live dispatch provider (Borzo /
   Shadowfax) or the branch's in-house rider is assigned.
7. **Watch**: Functions logs, `petpooja_sync_logs`, `petpooja_webhook_logs`,
   Partner Admin → Petpooja dashboard (outbox depth must be 0).

Rollback (reverse of step 5): set `VITE_PETPOOJA_ENABLED=false` in both apps, rebuild and redeploy hosting. The partner gateway refuses the Petpooja POS surface unless the flag is `true`; the apps fail closed. There are no runtime customer mocks in production, so mocks do not "resume" on rollback.

### Pre-deploy: verify composite indexes

`firebase deploy` reports indexes as deployed while their builds are still
running, and a missing/not-READY composite is not a degraded read: Firestore
answers with gRPC code `9` FAILED_PRECONDITION and the query returns nothing.
That is how the POS pending-alert worker stayed silently dead — it scanned
`petpoojaStatus + createdAt DESC` while only the ASCENDING composite existed.

Run this from the repository root against the **same project id you are about to
deploy**, with Application Default Credentials (`gcloud auth application-default
login`):

```bash
node scripts/verify-firestore-indexes.mjs --project <id>
```

It executes every composite-dependent query shape the backend depends on,
read-only and `limit(1)`, and prints `OK`/`FAIL` per shape. **A `FAIL` with code
`9` blocks the deploy** — add or wait for the index (`firebase firestore:indexes
--project <id>` shows build state) and re-run until the check exits `0`. Exit
`2` means the check itself could not run (no `--project`, ADC/setup, or a
non-index read error), so it is not a pass either.

## 4. Petpooja contract reference (verified vs official V2.1.0 docs)

- Docs: `onlineorderingapisv210.docs.apiary.io`. All APIs are POST.
- Menu base `https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1`
  (`/mapped_restaurant_menus`); Orders base
  `https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1` (`/save_order`).
  These two AWS hosts are the vendor's **DEV/sandbox gateways**: they are the
  staging/dev defaults only. Production must set the live merchant endpoints
  (`PETPOOJA_MENU_URL`, `PETPOOJA_ORDER_URL`, `PETPOOJA_CANCEL_URL`) —
  `assertProductionKeys` refuses dev hosts, http and credentialed URLs there,
  and the runtime client re-refuses them per call.
- Order auth: `Content_key: <app_key>` + `Authorization: Bearer <access_token>` headers,
  `rest_id` per outlet; body carries `app_key/app_secret/access_token`.
- KOT callback statuses: `-1` cancelled, `1/2/3` accepted, `4` dispatch (+ rider),
  `5` food ready, `10` delivered. Handled by `POST /petpooja/webhook`.
- Stock toggles from Petpooja: `POST /petpooja/stockWebhook` (86-ing).
- ⚠️ If the Petpooja team issues different endpoint paths with the keys, update
  `PETPOOJA_MENU_URL` / `PETPOOJA_ORDER_URL` only — no code changes.

## 5. Outlet linking (store ↔ branch) — ops procedure

Delivery (`stores/*`) and Partner (`branches/*`) were seeded independently.
Until linked, customer orders appear only under **All Outlets**, and the
Delivery menu for the store is empty.

1. In the Petpooja panel, confirm the outlet's restID, then write the outlet
   binding **canonically on `branch_secrets/{branchId}` — BOTH fields**:
   `petpoojaStoreId` (the KOT/cancel address) and `petpoojaRestId` (the
   branch's rest code). Production runs with `BRANCH_SECRETS_STRICT=true`,
   which suppresses the legacy `branches.petpoojaStoreId` read entirely: a
   binding written only on the staff-readable `branches` doc is invisible to
   every outbound POS path. Also keep the restID mirrored on
   `stores/{storeId}.petpoojaRestId` (the legacy transitional Delivery-menu
   fallback — see the warning below), and verify the outlet-config linkage plus
   test every store's menu before and after.
2. Set Firestore `stores/{storeId}.partnerBranchId = "{branchId}"`.

> **Do NOT "clean up" old `rest_*` / `str_*` values without reading this.**
> `stores/{id}.petpoojaRestId` looks like a placeholder when it holds
> `rest_<slug>`, but the Delivery menu resolves its product scope through
> `burgonomics-foundation-core` `menuService.resolveVerifiedMenuScope(storeId)`:
> it first calls `outletConfigService.getMenuScope(storeId)` — the outlet-config
> HTTP endpoint is the source of truth and a successful answer is cached per
> store. Only if that fails does it try `readLegacyStoreRestId(storeId)`, reading
> `stores/{storeId}.petpoojaRestId` as an **uncached** transitional fallback; it
> NEVER falls back to the raw store id. If neither resolves it returns
> `MENU_SCOPE_UNRESOLVED` and callers fail closed with an empty menu. Products
> are queried with `where("restId", "==", restId)` and the seeded products carry
> the matching value. Do not blank the legacy field while it is still the
> fallback, keep the restID mirrored on `stores/{storeId}.petpoojaRestId`, and
> verify outlet-config linkage plus test every store's menu before and after
> such a change.
> `branches/{id}.petpoojaStoreId` is the opposite case: it is the LEGACY
> binding field on a staff-readable document. Under
> `BRANCH_SECRETS_STRICT=true` (production) it is not read at all — the
> canonical binding is `branch_secrets/{branchId}` (both fields, step 1) —
> and a value left there must be backfilled away
> (`npm run backfill:branch-secrets`), never trusted as a link. A placeholder
> there makes a non-strict process call Petpooja with an outlet code that
> maps to nothing (silent `created: 0` sync logs every run) instead of
> failing closed. See `references/petpooja_save_order_api.md` §16.9.
3. Add the same pair to Partner `utils/storeBranchRegistry.ts` with
   `verified: true` (covers historical orders lacking `branchId`).
4. Run Partner menu sync for the branch (or wait for the hourly scheduler).
5. Verify: branch-scoped Orders/KDS/Analytics show the outlet's orders AND
   the Delivery menu + Partner menu show the same items with live 86-ing.

## 6. Porter reference (RETIRED — historical implementation notes)

> Porter is retired as a dispatch partner (contract cancelled) and is opt-in
> only (`PORTER_ENABLED=true` re-arms it). It is not required for go-live and
> its keys are not part of the production checklist. The notes below remain
> only so historical orders can still be reconciled.

- Enterprise: `porter.in/api-integrations`. Covers Ahmedabad, Surat, Vadodara
  (all brand cities). Activation ~1 business day, training included.
- API: `https://api.porter.in`, `x-api-key` header, `request_id` + `pickup_details` /
  `drop_details` with `contact_details{name, phone_number}`, `2_WHEELER`.
  Mirrored 1:1 in `functions/src/modules/porter/client.ts`.
- Wallet is prepaid — top up before volume. Webhook secret → `PORTER_WEBHOOK_SECRET`.

## 7. GitHub (wired 2026-09-04)

| Local | Remote | Branch pushed |
|---|---|---|
| `burgonomics-foundation-core/` | `github.com/pandejesal/Burgonomics-App` | `main` |
| `burgonomics-partner/` | `github.com/pandejesal/Burgonomics-Partner` | `main` |
| repo root (functions, rules, docs) | `github.com/pandejesal/Burgonomics` | `main` |

All three repositories use `main` as their only long-lived branch (`master`
was renamed on 2026-11-28). Verify each checkout's remotes before pushing
(`git remote -v`); a local tool may configure a local `no-mistakes` remote path
instead of the https GitHub URL, and credentials/tokens must never be embedded
in remote URLs. repos are public;
make private via `gh repo edit <name> --visibility private` if desired.
- ⚠️ **STILL REQUIRED — rotate the classic token**: it was removed from disk
  but is still valid on GitHub (and appeared in a chat log). GitHub → Settings
  → Developer settings → Personal access tokens → revoke the `ghp_…` token.
  Note: the `gh` CLI session token in this environment cannot push (read-only
  scope) — after revoking, run `gh auth login` once to restore push access.

### 7a. Deploy lanes (GitHub Actions, all manual)

| Workflow | Target | Inputs | Notes |
|---|---|---|---|
| `.github/workflows/deploy-production.yml` | `burgonomics-prod` (`firebase.json`) | `confirm_project`, `deploy_scope` (functions / firestore / storage / both), `petpooja_only` | `production` environment approval; typed-target + service-account gates for every scope. Live-key / OTP / Petpooja-URL gates run only when functions are in scope (W5-R7-F9), so a `firestore`/`storage` rules hotfix is not blocked on payment keys; the index preflight runs for functions/both. Also `--check-legal`, `--check-provider-hosts`, `--check-petpooja-env` (URL/callback/token shapes), and `scripts/audit-staff-rule-access.mjs --project burgonomics-prod` for firestore/both before deploy; Borzo/Shadowfax propagation with fail-closed gating. Never writes reserved `FIREBASE_*` keys. `storage.rules` only via `deploy_scope=storage` |
| `.github/workflows/deploy-staging.yml` | `burgonomics-7faa8` (`firebase.staging.json`) | `confirm_project`, `deploy_scope` (functions / firestore / storage / both), `petpooja_only` | refuses `burgonomics-prod`; an enabled Petpooja bridge requires its menu/order/cancel URLs (+ `PETPOOJA_STOCK_URL` when stock push is on) and passes `--check-petpooja-shapes` (staging hosts allowed, duplicate/truncated maps rejected) before `.env` write; firestore/both runs `scripts/audit-staff-rule-access.mjs --project burgonomics-7faa8` first (currently exits 1 until §1b admin-doc remediation) |
| `.github/workflows/deploy-hosting.yml` | `burgonomics-prod` hosting only | `confirm_project`, `customer_ref`, `partner_ref` (both default `main`) | builds both publish dirs, validates AASA/assetlinks, records the resolved commit ids in the job summary, then `--only hosting`; a post-deploy step (`scripts/verify-live-hosting.mjs`) fails unless the live bundles name `burgonomics-prod` (not `burgonomics-7faa8`) and the sites serve the fixed legal copy (exclusive GST), web.app canonical/OG, a CSP without script `unsafe-inline`/`unsafe-eval`, and non-empty AASA/assetlinks |
| `.github/workflows/android-release-aab.yml` | signed AAB artifacts | `app`, `ref`, version inputs | Credential-free `test` job first (the signing job `needs` it); per-app `android-release-*` environment; customer boot budget, App Links certificate check (`PLAY_APP_SIGNING_CERT_SHA256` takes precedence when set; otherwise repository variable `PLAY_APP_SIGNING_NOT_ENROLLED=true` is required) and production WebView origin patch; artifact only — never uploads to Play |
| `.github/workflows/root-guards.yml` | none (read-only) | — | `npm test` + `npm test --prefix shared`, credential-free |

Every lane runs a credential-free guard job before any secret-bearing step.
None of them relies on the `.firebaserc` default.

**Env scope of the functions lanes:** both write the Razorpay/OTP/Petpooja set
(plus alert webhooks) into `functions/.env`, and both propagate Borzo/Shadowfax
from repository or environment secrets/variables. The **production** lane adds
fail-closed gating and live-host validation; the **staging** lane propagates the
same providers without the production live-host gate (staging hosts are allowed
there). The full dispatch-enabled launch path remains
`node scripts/release/production-rollout.mjs` with
`functions/.env.burgonomics-prod` as the complete profile, because it also probes
the store surface after deploy (see `PRODUCTION_LAUNCH_INPUTS.md`). Exact
secret/variable names are in `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md` §2.6.

## 8. Debugging rules (why fallbacks were removed)

- Production never shows fake data: seed catalogs/orders/tickets/stats are dev-only.
  Empty backend ⇒ empty/error states, never invented numbers.
- No invented contact data: counter orders require a real phone for delivery;
  KOT/Porter pushes throw (loudly, into the outbox/retry path) rather than
  dialing fake numbers. Zero-total KOTs raise error snapshots.
- Partial dashboards show an amber "Partial data" banner naming the failed source.
- Mock riders are `[TEST]`-prefixed with `dispatchSource: "mock"`.
- Every external call fails loudly (toast + log + persisted outbox for orders).
- `petpooja_sync_logs` / `petpooja_webhook_logs` are the first place to look.

## 9. Research findings & remaining gaps (4 parallel lanes, 2026-09-04)

> Historical 2026-09-04 record, kept verbatim. The Route-related bullets below
> are superseded by the 2026-11-30 settlement decision (§1d above): per-order
> Route transfers, Route reversals and linked-account payouts are retired.

**Applied from lanes:**
- Razorpay: `partial_payment:false` on orders (Route requirement), boolean
  `reverse_all`/`on_hold`, `transfer.processed/failed/reversed` webhook handlers,
  dedicated `OTP_HMAC_SECRET`, canonical object order-status writes everywhere.
- Petpooja: correct AWS fallback URLs, `success:"1"` response parsing,
  `callback_url` on save_order (KOT updates flow back), canonical object status
  on Petpooja webhooks.
- Porter: payload interface corrected (`street_address1`, state/pincode/country,
  structured instructions); dead duplicate `bookingService.ts` deleted (it held a
  `"1234"`-default OTP bypass — the live verifier throws when no OTP exists).
- FCM: server templates now target channels that actually exist on device
  (`burgonomics_orders_channel` + bundled `new_order` sound); `dispatchFCM`
  returns the real outcome.
- Indexes: added `support_tickets`/`tickets (branchId,status,createdAt)` and
  `orders (customerId,createdAt)` composites.
- Seeds are dev-only: production shows honest empty/error states (Runbook §8).

**Verify-live list (weak public evidence — confirm with live keys, do NOT code against yet):**
- Porter quote endpoint shape, webhook header name/algorithm, tracking URL
  format, cancel endpoint. No sandbox exists — first live booking is the test.
- Petpooja nested `OrderInfo.details` payload claim (third-party mirror only);
  current flat shape is used consistently in 3 places — confirm via Petpooja's
  Postman collection before changing.
- KOT numeric callback codes (community consensus + in-repo simulation agree).

**Still open (historical):**
0. ~~Deploy `firestore.rules` + `firestore.indexes.json`~~ **Done earlier;
   superseded 2026-12-22:** the deployed Firestore ruleset is the 2026-12-20
   snapshot and 47/47 composite indexes are READY (all 23 preflight query shapes
   — 22 backend + 1 Partner divergence — answered OK on 2026-12-22). Repo rules
   have advanced since (`7a8b58ee`, `3211c31f`, `87e56cc5`, `63f0c4f5`, `18f8461`,
   `1a5795f`) and await an owner-approved `--only firestore` deploy (plus
   Storage rules `--only storage`); do not redeploy from this historical note
   without running the readiness/rollout gates.
1. ~~Menu pipeline~~ DONE 2026-09-04: canonical `products` collection (server
   writes with `branchId` + `restId`; Partner reads by `branchId`, Delivery by
   `restId`; `petpoojaItemId` is the 86-ing join key both ways; category toggle
   86s the whole category). Legacy `petpooja_products` / `petpooja_categories` /
   `menu/{branchId}/…` are deprecated — verify Firestore holds no live data
   there before deleting. Home-screen rails (bestsellers/combos) are still
   mock-fed (separate feature, not the menu page).
2. ~~Backfill~~ DONE 2026-09-04: `npm run backfill:orders` (dry-run default) in
   `functions/`, `--apply` to write. Fills ONLY missing
   `customerId/createdAt/updatedAt/branchId` (never overwrites); branchId only
   from the embedded store link. Needs `GOOGLE_APPLICATION_CREDENTIALS` or ADC.
3. ~~OTP lockout~~ DONE: 3 attempts → 15-min lock, counter cleared on success.
4. ~~Pricing reads~~ DONE: batched catalog fetch + 60s branch cache (branch
   config still wins over client input).
5. ~~Branch topics~~ DONE: `POST /notifications/subscribe` + Partner subscribes
   on token registration. ~~Web push~~ DONE (Delivery): SW + VAPID + token→user
   linking; needs `VITE_FCM_VAPID_KEY` from Firebase Console. Native Play
   Integrity / App Attest still open (no native plugin).
6. ~~App Check~~ DONE (monitor mode + native wiring 2026-09-23): clients
   attest (reCAPTCHA v3 web; Play Integrity / App Attest on native via
   `@capacitor-firebase/app-check`, wired in both apps' firebase config with
   graceful null fallback), server verifies on app routes, webhooks excluded.
   To enforce (needs Firebase Console, cannot be done from code alone):
   a) Console → App Check → register both Android apps (SHA-256 from the
      release keystore) with Play Integrity, both iOS apps with App Attest;
   b) ship `VITE_RECAPTCHA_SITE_KEY` in both clients; c) run `npx cap sync`
      in both apps (registers the native plugin) and rebuild; d) set
      functions `APP_CHECK_ENFORCEMENT=true` and redeploy. Verify with a
      release build calling a guarded route before flipping, or legit
      traffic 403s.
7. ~~Validation + parity~~ DONE: Zod on 10 money/dispatch routes, 20-basket
   parity suite, zod/vitest patch alignment (functions vitest 1.x and TS majors
   intentionally left — major bumps need a dedicated pass).
8. ~~Admin orders board (`burgonomics-partner` AdminOrdersPage + adminOrdersService)
   queries phantom fields (`orderStatus`, `store.id`)~~ **Superseded 2026-12-21:**
   the board reads through the normalized order contract
   (`normalizeOrderDoc` in
   `burgonomics-partner/src/admin/services/adminOrdersService.ts`), so the
   phantom-field / permanently-empty-board claim no longer applies.
9. Audit-lane follow-ups (4 lanes, 2026-09-04 — fixed: KDS topic, Android
   channel, menu re-read path, dead orderService, cancel persistence, webhook
   rest_id resolution, branch-id defaults, combo restId; queued, needs product
   call): `orders` create-rule field mask (requires clients to stop sending
   `totals` first), `device_tokens` ownership binding, App Check native
   (Play Integrity plugin), web-push topic subscription for ticket alerts.
3. ~~Remove `*/netlify/functions` once Firebase Functions serve all traffic.~~ **Archived (verified 2026-12-27):** 0 tracked `*netlify*` files remain in root, `burgonomics-foundation-core`, or `burgonomics-partner`; legacy code sits only in gitignored `_archive/netlify-legacy/` (not deployed).
4. App Check enforcement, web-push client, branch-topic subscriptions (FCM gaps).
5. Blaze app: not started (§1).

## 10. Global strict rate limiting (OTP + quotes)

The in-memory Express limiter shards its counters per instance and the API
runs with `maxInstances: 20`, so a per-instance 20/15-min budget was really up
to 20x that for traffic spread across instances. The four strict lanes — the
guessable delivery-OTP attempt (`POST /orders/verifyDeliveryOtp`, 4-digit code)
and the four expensive quote surfaces (`POST /coupons/quote`,
`/checkout/fees`, `/porter/quote`, `/dispatch/quote`) - are therefore enforced
GLOBALLY as well:
after the in-memory limiter admits a request, a second gate
(`functions/src/core/rateLimitStore.ts`) consumes one unit from a single
shared document in `rate_limits/{docId}` in ONE Firestore transaction
(`{count, windowStartMs, expiresAt}`, fixed 15-min window, reset to 1 on a new
window). The general 100/15-min limiter stays per-instance BY DESIGN — it is a
burst damper on every request, and a datastore round trip there would tax all
traffic. Only admitted strict-lane requests pay the extra transaction.

Privacy: `{docId}` is the SHA-256 hex of the caller key (first 32 chars).
Raw IPs, uids, order ids and paths are hashed, never persisted — in the id or
in any field. Client SDKs have no lane at all (`firestore.rules`:
`allow read, write: if false` tripwire on `rate_limits/{docId}`).

Failure policy: if the transaction rejects (unavailable, permission, timeout),
the request is ADMITTED on the in-memory decision — a counter outage must not
become a customer outage. The Firestore code is logged at error level and one
`high`-severity snapshot (`dev_error_snapshots`, stable id
`global-rate-limit-unavailable-<otp|quote>`, at most one per lane per window)
pages so a persistent misconfiguration still surfaces. The per-order OTP
lockout (`deliveryOtpAttempts` / `deliveryOtpLockedUntil`) is untouched and
remains authoritative.

Ops:

TTL is **NOT registered** on either project (checked 2026-12-21:
`gcloud firestore fields ttls list --project burgonomics-prod` and
`--project burgonomics-7faa8` both returned `[]`). The `expiresAt` fields are
written, but expired documents are not deleted until an owner enables TTL.
Enable it once per project (and re-enable after any collection-group TTL
reset), naming the project explicitly:

```bash
# rate_limits: production and staging
gcloud firestore fields ttls update expiresAt --collection-group=rate_limits --enable-ttl --project=burgonomics-prod
gcloud firestore fields ttls update expiresAt --collection-group=rate_limits --enable-ttl --project=burgonomics-7faa8
# petpooja_webhook_replays: production
gcloud firestore fields ttls update expiresAt --collection-group=petpooja_webhook_replays --enable-ttl --project=burgonomics-prod
```

Cost: one strict-lane request = 1 transaction = 1 read + 1 write while under
the cap; a request refused at the cap costs 1 read only (no write). At the
20/15-min cap the ceiling per bucket per window is 20 writes + denied-reads —
the gate cannot move the Firestore bill on its own.

## 11. CI deploy lanes (2026-12-12, manual + approval gated)

No push or PR ever deploys. `functions-ci.yml` is CI-only (build/test/rules
emulators, no secrets). Deploys run only from these `workflow_dispatch`
workflows, each behind a GitHub **environment** (Settings → Environments;
the `environment:` key is the approval gate, and secrets below are scoped to
that environment). Status 2026-12-21: `production` exists with the owner as
required reviewer and holds only `OTP_HMAC_SECRET` and
`GOOGLE_SERVICES_JSON_BASE64`; `FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID` and
`MOBILE_PRODUCTION_ENV_CUSTOMER` / `MOBILE_PRODUCTION_ENV_PARTNER` (or shared
`MOBILE_PRODUCTION_ENV` union) are still absent, and `android-release-customer` /
`android-release-partner` were created empty. Configure required reviewers on
`staging` too:

| Workflow | Trigger | Target | Fail-loud gates |
|---|---|---|---|
| `deploy-production.yml` | manual dispatch + `production` approval; type `burgonomics-prod` | `firebase.json`, `--project burgonomics-prod` (functions/firestore/storage/both) | Credential-free `test` job first (deploy `needs` it). Target mismatch → exit 1. **Live keys** (functions/both scope only — a firestore/storage rules hotfix skips them, W5-R7-F9): `scripts/release/check-live-keys.mjs` exits 1 when `RAZORPAY_KEY_ID`/`RZP_LIVE_KEY_ID` is absent, not `rzp_live_*`, or mock-like, or when `RAZORPAY_KEY_SECRET`/`RAZORPAY_WEBHOOK_SECRET` (or `RZP_LIVE_*` aliases) are absent — no mock success, no deploy. `FIREBASE_SERVICE_ACCOUNT` absent → exit 1 for every scope. Also `--check-legal` (owner risk acceptance), `--check-otp` (32+ chars), `--check-provider-hosts`, `--check-petpooja-env` (Petpooja URL/callback/token shapes before `.env` write), fail-closed Borzo/Shadowfax propagation, and `scripts/audit-staff-rule-access.mjs --project burgonomics-prod` for firestore/both before deploy. Never writes reserved `FIREBASE_*` keys. |
| `deploy-staging.yml` | manual dispatch + `staging` approval; type `burgonomics-7faa8` | `firebase.staging.json`, `--project burgonomics-7faa8` (hardcoded; functions/firestore/storage/both) | Credential-free `test` job first (deploy `needs` it). Target mismatch → exit 1; `burgonomics-prod` is refused unconditionally (`assert-project.mjs`). Staging never runs the live-key gate (test keys / opt-in mocks, §1e.3). Enabled Petpooja passes `--check-petpooja-shapes` before `.env` write; firestore/both runs the staff-access preflight for `burgonomics-7faa8`, which currently fails until §1b legacy admins-doc holders are remediated. |
| `android-release-aab.yml` | manual dispatch (`app`: customer/partner/both, `ref` default `main`) | Signed AAB artifact per app (no Play upload) | Credential-free `test` job first (the signing jobs `needs` it): `node --test scripts/validate-android-release-workflow.test.cjs scripts/release/check-release-secrets.test.mjs`, no secrets. Then `scripts/release/check-release-secrets.mjs` exits 1 naming each absent `RELEASE_KEYSTORE_BASE64`, `RELEASE_STORE_PASSWORD`, `RELEASE_KEY_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_CERT_SHA256`, and refuses a cert pin that does not normalise to exactly 64 hex chars (non-hex chars stripped), in that app's `android-release-*` environment. Customer App Links gate additionally requires `PLAY_APP_SIGNING_CERT_SHA256` or explicit repository variable `PLAY_APP_SIGNING_NOT_ENROLLED=true`. No unsigned/debug fallback, no generated keystore. |

Production lane notes: a CI checkout has no `functions/.env` (§2a), so the lane
writes one from the gated secrets (`BURGONOMICS_ENV=production`,
`BRANCH_SECRETS_STRICT=true`, the Razorpay trio + OTP, or `PETPOOJA_ONLY=true`,
the Petpooja set, and Borzo/Shadowfax flags + credentials when configured)
before deploying. It never writes reserved `FIREBASE_*` keys: firebase-tools
15.34.2 refuses the `FIREBASE_`/`X_GOOGLE_`/`EXT_`/`KIT_` prefixes and the
Functions runtime supplies `GCLOUD_PROJECT`/`FUNCTION_REGION`. Both production
and staging lanes propagate Borzo/Shadowfax (production enforces fail-closed
gating and live hosts only; staging allows staging hosts). The full
dispatch-enabled launch still uses
`scripts/release/production-rollout.mjs` with `functions/.env.burgonomics-prod`.
The production lane ends with `GET /api/health` on `asia-south1-burgonomics-prod`
and the full-profile store-surface probe
(`production-rollout.mjs --verify-store-surface`, functions/both scope without
`petpooja_only`). The staging lane ends with the staging `GET /api/health`
check only and does not run the store-surface probe. Config split:
`firebase.json` is production-only
(declarative VPC stanza; the effective connector is applied in code by
`functions/src/config/vpcEgress.ts`), `firebase.staging.json` is staging-only.

**Petpooja-only profile (`petpooja_only=true` dispatch input, both lanes):**
brings the POS bridge live before payments KYC. The Razorpay live-key gate and
the OTP requirement are skipped, `PETPOOJA_ONLY=true` is written, the Petpooja
runtime knobs (`PETPOOJA_WEBHOOK_TOKENS`, `PETPOOJA_STOCK_PUSH_ENABLED`,
`PETPOOJA_REQUIRE_REPLAY_HEADERS`, alert webhook URLs) propagate from the
environment, and only the Petpooja functions deploy (`api`,
`retryPetpoojaOrders`, `retryPetpoojaOrderCancels`,
`alertPendingPetpoojaOrders`, `restoreSoldOutItems`). It requires an enabled,
fully configured bridge and a functions-scoped deploy. `hourlyPetpoojaMenuSync`
(the vendor-pull menu sync) is deliberately excluded from that list pending a
vendor-confirmation decision — menu ingest arrives via the push webhook in
this profile; the pull ships via a normal full functions deploy. The runtime
serves only `/health` and `/petpooja/*` in this profile (everything else 503).
`PETPOOJA_ENABLED` accepts the runtime spellings (`true/1/yes/on`,
`false/0/no/off`, case/space-insensitive) in both lanes.
