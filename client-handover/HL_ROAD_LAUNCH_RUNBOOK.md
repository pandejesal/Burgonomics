# HL Road Real-Branch Launch Runbook (two-day readiness)

**Prepared:** 2026-12-21  
**Updated:** 2026-12-22 (dispatch/webhook, KDS/OMS, rules hardening; live readiness re-run)  
**Scope:** real HL Road (Navrangpura) outlet, `burgonomics-prod`, Petpooja POS, Borzo/Shadowfax courier paths, and the in-house fallback.  
**Owner safety rule:** HL Road is a live outlet - never interrupt a real order/payment, never fabricate vendor keys, rider bookings, KOT receipts, or FSSAI facts, and never print or commit secret values.

## 1. Current verified state (2026-12-22)

| Area | State | Evidence / note |
|---|---|---|
| Readiness snapshot | Blocked (10 blocker checks) | `node scripts/release/hl-road-readiness.mjs --live --json`, 2026-12-22: Firestore 13/13 PASS, 0 blockers. Local profile 4 blockers + 4 warnings: blockers are `PETPOOJA_ONLY=true`, `RAZORPAY_KEY_ID` not `rzp_live_*`, `RAZORPAY_KEY_SECRET` missing, and customer `VITE_RAZORPAY_KEY_ID` not live; warnings are `VITE_PETPOOJA_ENABLED=false` in both apps, stock push off, Shadowfax off, and the owner-accepted FSSAI fact. Endpoints 3 blockers: `menu-scope` 503, `checkout-config` 503, stale live legal terms. Deployed runtime 3 blockers (`api`-only with 0 Cloud Scheduler jobs, `PETPOOJA_ONLY=true`, missing VPC connector `burgonomics-conn`/`ALL_TRAFFIC`) + 2 supporting warnings (Razorpay server keys, no courier env); OTP check PASS. |
| Production API | Petpooja-only `api` healthy | `GET /api/health` HTTP 200 (2026-12-21). Only `api` (GEN2, `asia-south1`) is deployed: 0 Cloud Scheduler jobs, no VPC connector on the deployed revision, Razorpay key id/secret absent (webhook secret present), and no Borzo/Shadowfax env or credentials in the deployed runtime (`BORZO_ENABLED=false`; `BORZO_API_KEY`, `BORZO_BASE_URL`, `BORZO_WEBHOOK_SECRET` absent; Shadowfax disabled) even though the local production profile has Borzo configured. |
| Petpooja credentials | Live outbound keys + production endpoints configured | `PETPOOJA_ENABLED=true`, key/secret/token/webhook secret present; endpoints on `pponlineordercb.petpooja.com`; `BORZO_ENABLED=true` (production profile, 2026-12-21), `SHADOWFAX_ENABLED=false`, `PETPOOJA_ONLY=true`. |
| HL Road binding | Corrected and verified | `branch_secrets/hl-road.petpoojaStoreId=dzk8i3gy` (outbound source); numeric alias `petpoojaRestId=135148` retained for reverse lookups. |
| Storefront link | Corrected and verified | `stores/str_001` + `admin_stores_private/str_001` -> `hl-road` / `dzk8i3gy`; `isOpen=true`, delivery supported, phone `+917878182109` on branch/store. |
| Menu catalogue | 47 POS-mapped items under `dzk8i3gy` | All 47 carry `petpoojaItemId` and `petpoojaTaxInclusive=false`; 44 in stock; 56 legacy `rest_navrangpura` products remain untouched but are excluded from storefront scope. |
| Menu sync | Live sync completed | 2026-12-21 `petpooja_sync_logs`: `COMPLETED`, `updated:47`, `deleted:0`, `catalogueReady:true`, no error. |
| Pricing | Aligned | Store `gstRate=0.05`, `freeDeliveryThreshold=300`, `app_settings/pricing.freeDeliveryThreshold=300`; branch Petpooja CGST 2.5% + SGST 2.5% = 5%. |
| Vendor callbacks | Traffic observed | Production `pos_webhook_audits` has successful Petpooja callbacks; 27 successful rows seen in the readiness scan. |
| Borzo | Production profile configured 2026-12-21; wallet pending, callbacks enabled | `BORZO_ENABLED=true`, a production `BORZO_API_KEY` and `BORZO_WEBHOOK_SECRET` are set in `functions/.env.burgonomics-prod` (values never printed), `BORZO_BASE_URL` is absent so the production default `https://robot-in.borzodelivery.com` applies. The production token answered `GET /client` HTTP 200 (`allowed_payment_methods: balance,bank_card`), and a read-only production quote from HL Road (branch pin since corrected to 23.034362,72.5548094) to the Burgonomics office (A-802, Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad 380015; approx 23.0265,72.5230) returned HTTP 200 `is_successful:true`, `order_price` 69.49 with only the expected contact-phone-required warnings. After the pin correction, a read-only re-quote with both contact phones supplied returned HTTP 200 `is_successful:true`, `payment_amount` 75.07, route distance 4,203 m and no warnings/errors (69.49 is history; no booking was created either time). The cabinet callback URL is set to the production `/api/dispatch/webhooks/borzo` and a callback token is configured. Borzo API Support (Igor) replied 2026-12-21: the account is registered for the Ahmedabad region (confirmed), both order and delivery callbacks are enabled (confirmed), no IP whitelisting is needed and production API calls are allowed; commercial terms are handled by Sangita Bhatia. Still pending: the cabinet wallet shows ₹0 (a self-serve top-up path exists under the header balance → Add balance: Pay Online via Razorpay, Pay via PayTM or Invoice; the Razorpay top-up opens with Amount 500.00, but no payment was completed) and `GET /api/business/1.8/bank-cards` returned 0 bound cards (read-only); Payments & bills asks for a GST number for invoices; saving company requisites previously failed on missing bank/IFSC/branch. The callback route is still blocked locally by `PETPOOJA_ONLY=true` until the full rollout. |
| Shadowfax | Request submitted 2026-12-21; fail-closed; NOT contracted | `SHADOWFAX_ENABLED=false`, no production credentials, `SHADOWFAX_CONTRACT_VERIFIED=false`, `SHADOWFAX_HMAC_CONFIRMED=false`. The Hyperlocal "Get in touch" form was submitted with the Burgonomics/Panchtatva Foods details (Hyperlocal, Gujarat, Ahmedabad, city list, token/client_code/callback request, static egress 34.180.60.7) and a follow-up email referencing ticket #VJSF-1005282 went to hello@shadowfax.in, website.queries@shadowfax.in and support@shadowfax.in. The vendor has only auto-acknowledged; no human reply, contract, token, client_code or callback secret exists yet. |
| Razorpay / full rollout | Blocked | `RAZORPAY_KEY_ID`/`KEY_SECRET` empty and customer `VITE_RAZORPAY_KEY_ID` empty; the existing account is in Test Mode with onboarding 10% complete, now blocked at "Upload your Business PAN": a real firm PAN card image/PDF is required after the GST REG-06 certificate PDF was rejected by the OCR ("Provided image is not clear please re-upload clear image"), and KYC/bank/current-account documents are still incomplete; `PETPOOJA_ONLY=true`. The per-outlet FSSAI release fact is owner-accepted for `functions-full-rollout` only until 2027-01-20 (§2.2; a public FoSCoS candidate record now exists but is not confirmed for the app legal entity), so the guard warns on it while store submission stays blocked. |
| Hosting | Serves a STAGING bundle; stale legal content; blocked | `https://burgonomics.web.app` serves a `burgonomics-7faa8` bundle (env/firebase chunks; deployment files last modified 2026-12-02), with stale legal content (placeholders, uncreated mailboxes, GST-inclusive Terms) and empty customer + partner AASA files. `node scripts/verify-live-hosting.mjs` fails until hosting is rebuilt and redeployed with production credentials (owner `APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT`, `MOBILE_PRODUCTION_ENV`). The verifier now asserts the served customer/partner bundles name `burgonomics-prod` and not `burgonomics-7faa8`. |
| Staff access | Ready | 1 active `brand_owner` in `admins` and 1 active `users` profile. |
| Store hours | Configured 2026-12-21 | `stores/str_001.hours` and `admin_stores/str_001.hours` were absent, which made the Customer app fail closed with "Outlet hours are not configured yet" (the server's legacy `isOpen` is not enough for the client). Both are now `{open:'11:00 AM', close:'11:30 PM'}`, matching `branches/hl-road.operatingHours`. |
| Storefront pin | Resolved 2026-12-21 | `branches/hl-road.coordinates` was corrected from ~23.0371,72.5484 (Gujarat University/Panjrapole) to 23.034362,72.5548094, matching `stores/str_001` and the external Google-place listing (Navrangpura 380009). The earlier ~0.72 km storefront-vs-courier-pickup difference was a stale branch pin, not two real locations; `stores/str_001` coordinates were unchanged (already finite). |

Run the read-only readiness gate (local profile + production Firestore + public API/hosting):

```bash
node scripts/release/hl-road-readiness.mjs --live
node scripts/release/production-rollout.mjs --check
```

The first command uses `FIRESTORE_ACCESS_TOKEN`/`FIRESTORE_TOKEN` if set, otherwise the active `gcloud` account. It never writes, deploys, books a rider, or prints a secret value. Both commands intentionally exit non-zero until every blocker below is closed.

## 2. Owner inputs still required before real orders can run

Set secret values only in the named gitignored env files or provider dashboard — never in chat, tickets, docs, or commits.

### 2.1 Live Razorpay keys (blocks full backend + Customer production build)

- Account onboarding state 2026-12-21: the existing account is in Test Mode, 10% complete. Website `https://burgonomics.web.app`, channels (Website/Android App/iOS App) and business type (Registered / Partnership) are entered. It is blocked at "Upload your Business PAN": the firm GST REG-06 certificate PDF (PANCHTATVA FOODS, GSTIN 24ABHFP6677N1ZG) was attempted in the Business PAN OCR slot and rejected with "Provided image is not clear please re-upload clear image", so the owner must supply the actual firm PAN card image/PDF. No substitute document was made, and the uploaded temporary copy is not stored in this repository. KYC, bank and current-account documents remain incomplete.
- `functions/.env.burgonomics-prod`: `RAZORPAY_KEY_ID=rzp_live_...`, `RAZORPAY_KEY_SECRET=...` (the webhook secret is already set; confirm it matches the live Razorpay webhook).
- `burgonomics-foundation-core/.env.production.local`: `VITE_RAZORPAY_KEY_ID=rzp_live_...` (must equal the server key id).
- Update GitHub production/mobile build secret `MOBILE_PRODUCTION_ENV` with the same publishable key for CI builds.
- Register/confirm the live webhook after the full API deploy: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments/webhook`.
- Set `PETPOOJA_ONLY=false` (or remove the line) in `functions/.env.burgonomics-prod` only as part of the guarded rollout.

### 2.2 Real per-outlet FSSAI licence (owner-accepted for the functions rollout only)

- Supply the real 14-digit licence number for HL Road (and every other live outlet) through owner handover; follow `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.2 and `client-handover/OWNER_INFO_NEEDED.md` A1.
- Do not put a guessed or placeholder number in code. After the real fact is recorded, run the customer legal gates and regenerate legal HTML before rebuilding/redeploying.
- The owner has deferred this input for now. On 2026-12-21 the owner accepted exactly this legal-fact risk for the full functions rollout, recorded in `_config/owner-risk-acceptances.json`: factId `fssai-per-outlet`, scope `functions-full-rollout` only, `store-submission` explicitly excluded, accepted 2026-12-21, expires 2027-01-20. `production-rollout.mjs --check` therefore prints a `::warning::OWNER-ACCEPTED LEGAL RISK` for this fact instead of an error; every other blocker still applies.
- The fact remains unverified and the legal pages are unchanged (no FSSAI number is printed). Store submission stays blocked until the real licence is recorded and verified; the acceptance expires 2027-01-20 and must be removed once the fact no longer blocks.
- Public-record candidate (2026-12-21, deliberately NOT recorded as a legal fact): an official FoSCoS read-only lookup found an active FSSAI Registration `20726033001301` (14 digits, Registration category, refid `128226797`, `licenseactiveflag` true; the public no-captcha response does not expose validity dates) at the HL Road premises (Shop-A/2, Neelamber Complex, St. Xavier's Corner, Navrangpura, Ahmedabad 380009) under the FBO name `YASHKUMAR SHARADBHAI KAKKAD C/O HIGHSPRIT CREATIONS LLP (BURGONOMICS)`. Older records at the same premises (`20725034002478`, `20724034001201`, `20723034001160`) are inactive. Panchtatva Foods has an active Motera registration `20726034000103` (Shop No. 07, Aditya Avenue, Motera 380005) and no record at the HL Road address. It is not entered in `LEGAL-FACTS-NEEDED.md`, `app.ts` or the legal pages: owner/legal must confirm whether a franchise outlet's registration may be used/displayed by the app legal entity Panchtatva Foods. Store submission stays blocked and the owner risk acceptance remains in force until then.

### 2.3 Borzo production credentials + callback (configured 2026-12-21; wallet pending, callbacks confirmed enabled)

Configured in `functions/.env.burgonomics-prod` on 2026-12-21 (names only here; values never printed):

- `BORZO_ENABLED=true`
- `BORZO_API_KEY=<production token>` (never the test token from `functions/.env`)
- `BORZO_WEBHOOK_SECRET=<Callback Secret Key>`
- `BORZO_BASE_URL` is unset, so the production default `https://robot-in.borzodelivery.com` applies; set it only to that live host. Never use `robotapitest-in.borzodelivery.com` in production.
- The cabinet callback URL is `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/borzo` with a generated callback token. Borzo API Support (Igor) confirmed on 2026-12-21 that both order and delivery callbacks are enabled, that the account is registered for the Ahmedabad region, and that no IP whitelisting is needed (production API calls are allowed).
- Verified read-only: `GET /client` HTTP 200 (`allowed_payment_methods: balance,bank_card`); a production quote from HL Road (branch pin since corrected to 23.034362,72.5548094) to the Burgonomics office (approx 23.0265,72.5230) returned HTTP 200 `is_successful:true`, `order_price` 69.49, with only the expected contact-phone-required warnings. A re-quote after the pin correction (both contact phones supplied) returned HTTP 200 `is_successful:true`, `payment_amount` 75.07, route distance 4,203 m and no warnings/errors; 69.49 is history. No booking was created.
- Still pending before automated delivery can be trusted: the cabinet wallet shows ₹0. A self-serve top-up path exists (header balance → Add balance → Pay Online via Razorpay / Pay via PayTM / Invoice; the Razorpay top-up opens with Amount 500.00), but it needs owner payment and none was completed. `GET /api/business/1.8/bank-cards` returned 0 bound cards (read-only). Payments & bills asks for a GST number for invoices; saving company requisites previously failed on missing bank/IFSC/branch. Commercial terms go through Sangita Bhatia (Borzo's referral). The callback route is still blocked locally by `PETPOOJA_ONLY=true` until the full rollout.
- These values sit in the production profile only. The production API is still the Petpooja-only `api` and `PETPOOJA_ONLY=true`, so dispatch/webhook routes remain blocked until the full rollout. The production boot refuses an enabled keyed Borzo without `BORZO_WEBHOOK_SECRET`; delivery checkout fails closed without a serviceable quote.

### 2.4 Shadowfax contract + credentials + callback (second provider; fail-closed)

- Requested 2026-12-21: the Hyperlocal "Get in touch" form was submitted with the Burgonomics/Panchtatva Foods details (Hyperlocal, Gujarat, Ahmedabad, city list, token/client_code/callback request, static egress 34.180.60.7) and a follow-up email was sent to hello@shadowfax.in, website.queries@shadowfax.in and support@shadowfax.in referencing ticket #VJSF-1005282. The vendor has only auto-acknowledged; no human reply, contract, token, client_code or callback secret has arrived yet.
- Obtain the vendor's official API contract packet and confirm the live payload shape/timestamp field per status (see the exact vendor questions in `PRODUCTION_HANDOFF.md` §4).
- Only after human verification, add `SHADOWFAX_ENABLED=true`, `SHADOWFAX_API_KEY`, `SHADOWFAX_CLIENT_CODE`, `SHADOWFAX_WEBHOOK_SECRET`, and set `SHADOWFAX_CONTRACT_VERIFIED=true` (conditional on the verified contract; keys alone are never enough). **Production callbacks must sign each raw body with HMAC-SHA256** using `SHADOWFAX_WEBHOOK_SECRET`: the static `x-shadowfax-signature` shared-header compatibility form is refused in declared production (it is non-production only) so one leaked header cannot forge `DELIVERED`/`RIDER_CANCELLED`. After confirming that raw-body HMAC contract, also set `SHADOWFAX_HMAC_CONFIRMED=true` (required by the production deploy gate, rollout preflight and runtime eligibility). Do not enable Shadowfax in production on a static-header-only contract. Leave `SHADOWFAX_BASE_URL` unset (live default `https://api.shadowfax.in`) or set that exact host - never the staging host.
- Register the callback after the full API deploy: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/shadowfax`.
- Until then Shadowfax stays excluded from the fan-out; Borzo can still carry the delivery once its wallet funding above is arranged (callbacks are confirmed enabled).

### 2.5 Hosting / app deploy prerequisites

- Production hosting redeploy needs owner `APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT`, `MOBILE_PRODUCTION_ENV` and `GOOGLE_SERVICES_JSON_BASE64` in the production GitHub environment (or equivalent secure operator path). Status 2026-12-21: the `production` environment exists with the owner as required reviewer, and `android-release-customer` / `android-release-partner` were created (empty). `production` currently holds only `OTP_HMAC_SECRET` and `GOOGLE_SERVICES_JSON_BASE64`; `FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID` and `MOBILE_PRODUCTION_ENV` are still absent. The deploy workflow builds both apps, substitutes the AASA team id, validates the mobile hosting files, publishes `--only hosting` to `burgonomics-prod`, and then reads the live sites.
- `deploy-hosting.yml` prefers per-app secrets `MOBILE_PRODUCTION_ENV_CUSTOMER` / `MOBILE_PRODUCTION_ENV_PARTNER` and `GOOGLE_SERVICES_JSON_CUSTOMER` / `GOOGLE_SERVICES_JSON_PARTNER`; if an app-specific secret is absent it falls back to the shared `MOBILE_PRODUCTION_ENV` / `GOOGLE_SERVICES_JSON_BASE64`. A shared `MOBILE_PRODUCTION_ENV` must still carry the union of both apps' required keys (or supply both per-app secrets).
- Build the production Customer app only after `VITE_RAZORPAY_KEY_ID` is live. Checked 2026-12-21: the local `dist/mobile` is staging-built, the Customer release AAB/APK are staging-targeted (do NOT upload them), and the Partner release AAB is production-shaped. The signed Partner APK (built from committed partner source) can be used for KDS/order testing, but the full customer ordering surface needs the live Customer build/hosted app.
- After deploy, verify `/legal/privacy`, `/legal/terms`, `/legal/refund-policy`, `/legal/grievance`, `/legal/delete-account` and the AASA/assetlinks files with `node scripts/verify-live-hosting.mjs`. It now also asserts that the served customer/partner bundles name `burgonomics-prod` and never `burgonomics-7faa8`; the live site currently fails that (staging bundle, §1).
- `VITE_PETPOOJA_ENABLED=true` in either app is allowed only after Petpooja confirms `save_order` persists orders and the on-site KOT test passes; keep it `false` until then. The Partner Petpooja Operations admin surface stays in fail-closed standby; server KOT/menu sync is independent.
- `APPLE_TEAM_ID` is NOT an Android Customer build blocker: the Android lane does not read it. The hosting lane needs it (and `FIREBASE_SERVICE_ACCOUNT` + `MOBILE_PRODUCTION_ENV`) to generate the AASA team id and deploy.

### 2.6 GitHub Actions environments and secret scopes (2026-12-21)

Set values in GitHub → Settings → Environments (or the repository scope named below); never paste them into this repository. The deploy lanes read exactly these names.

| Scope | Secrets | Variables |
|---|---|---|
| `production` (functions deploy, `deploy-production.yml`) | `OTP_HMAC_SECRET`; `RZP_LIVE_KEY_ID` or `RAZORPAY_KEY_ID`; `RZP_LIVE_KEY_SECRET` or `RAZORPAY_KEY_SECRET`; `RZP_LIVE_WEBHOOK_SECRET` or `RAZORPAY_WEBHOOK_SECRET`; `PETPOOJA_APP_KEY`, `PETPOOJA_APP_SECRET`, `PETPOOJA_ACCESS_TOKEN`, `PETPOOJA_WEBHOOK_SECRET`, optional `PETPOOJA_WEBHOOK_TOKENS`, `PETPOOJA_MENU_URL`, `PETPOOJA_ORDER_URL`, `PETPOOJA_CANCEL_URL`, optional `PETPOOJA_STOCK_URL` / `PETPOOJA_CALLBACK_URL`; `BORZO_API_KEY`, `BORZO_CUSTOMER_ID`, `BORZO_WEBHOOK_SECRET`; `SHADOWFAX_API_KEY`, `SHADOWFAX_CLIENT_CODE`, `SHADOWFAX_WEBHOOK_SECRET`; optional `SLACK_DEV_WEBHOOK_URL` / `DISCORD_DEV_WEBHOOK_URL` | `PETPOOJA_ENABLED`, `PETPOOJA_STOCK_PUSH_ENABLED`, `PETPOOJA_REQUIRE_REPLAY_HEADERS`, `BORZO_ENABLED`, `BORZO_BASE_URL`, `SHADOWFAX_ENABLED`, `SHADOWFAX_BASE_URL`, `SHADOWFAX_CONTRACT_VERIFIED`, `SHADOWFAX_HMAC_CONFIRMED` |
| `production` (hosting deploy, `deploy-hosting.yml`) | `FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID`, `MOBILE_PRODUCTION_ENV_CUSTOMER` / `MOBILE_PRODUCTION_ENV_PARTNER` (or shared fallback `MOBILE_PRODUCTION_ENV`), `GOOGLE_SERVICES_JSON_CUSTOMER` / `GOOGLE_SERVICES_JSON_PARTNER` (or shared fallback `GOOGLE_SERVICES_JSON_BASE64`) | - |
| `android-release-customer` / `android-release-partner` (root signed-AAB lane, `android-release-aab.yml`) | `RELEASE_KEYSTORE_BASE64`, `RELEASE_STORE_PASSWORD`, `RELEASE_KEY_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_CERT_SHA256`, `PLAY_APP_SIGNING_CERT_SHA256` (customer; needed after Play App Signing enrollment), `MOBILE_PRODUCTION_ENV`, `GOOGLE_SERVICES_JSON_BASE64` | — |
| Customer repo `android-build.yml` (repository-level, no environment) | the same release set including `PLAY_APP_SIGNING_CERT_SHA256` | — |
| Partner repo `ci.yml` (`android-release` environment) | the same release set | `ANDROID_RELEASE_ENABLED` |
| Customer repo `ios-distribution.yml` (`ios-distribution` environment) | `MOBILE_PRODUCTION_ENV`, `GOOGLE_SERVICE_INFO_PLIST_BASE64`, `ASC_API_KEY_BASE64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `APPLE_TEAM_ID`, `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64` | `IOS_DISTRIBUTION_ENABLED` |

The scopes are different on purpose: the app-repo lanes read their own repository/environment secrets, while the root AAB lane reads the per-app `android-release-*` environments. A value set in only one scope does not reach the others.

## 3. Guarded rollout sequence once inputs are present

From the clean pushed root checkout:

```bash
node scripts/release/hl-road-readiness.mjs --live
node scripts/release/production-rollout.mjs --check
node scripts/verify-firestore-indexes.mjs --project burgonomics-prod
node scripts/audit-staff-rule-access.mjs --project burgonomics-prod
```

Only when `production-rollout.mjs --check` is clean and the readiness blockers are intentionally closed:

```bash
node scripts/release/production-rollout.mjs --confirm burgonomics-prod
```

The rollout swaps `functions/.env` ↔ `functions/.env.burgonomics-prod` temporarily, deploys `functions,firestore` with `firebase.json` to `burgonomics-prod`, restores the local env, and verifies `/api/health`. It does not deploy hosting. `--confirm` also runs the staff-rule access audit, which shells out to the `gcloud` CLI for an ADC token, so `gcloud` must be installed on `PATH` in addition to valid ADC (including when `GOOGLE_APPLICATION_CREDENTIALS` points at a service-account file).

Post-rollout checks:

1. `GET https://asia-south1-burgonomics-prod.cloudfunctions.net/api/health` → `.status == "healthy"`.
2. `GET .../api/stores/str_001/menu-scope` → HTTP 200 `{ "restId": "dzk8i3gy" }`.
3. `GET .../api/stores/str_001/checkout-config` → HTTP 200 with `branchId: "hl-road"`, `acceptsOnline: true`, `pricing.freeDeliveryThreshold: 300`.
4. Confirm scheduler jobs exist (production currently has none from the Petpooja-only `api` deploy):
   `gcloud scheduler jobs list --project burgonomics-prod --location asia-south1 --format="table(name.basename(), schedule, state)"`
   — confirm the 25 `onSchedule` exports are present and enabled (including KOT retry/expiry/dispatch reconcile jobs).
5. Confirm the object-creation trigger/queue for server order writes and all functions are deployed from the full profile, not only `api`.
6. Confirm provider dashboards show verified callbacks for Petpooja, Razorpay, Borzo and (if enabled) Shadowfax.
7. Re-run `node scripts/release/hl-road-readiness.mjs --live`; only expected warnings may remain (see runbook test day notes).
8. Confirm the deployed `api` now carries the VPC connector (it does not today):
   `gcloud functions describe api --region asia-south1 --gen2 --project burgonomics-prod --format="value(serviceConfig.vpcConnector)"`
   must print `projects/burgonomics-prod/locations/asia-south1/connectors/burgonomics-conn`; egress is static `34.180.60.7`.
9. After the hosting redeploy: `node scripts/verify-live-hosting.mjs` must pass (production bundle names, legal copy, CSP, AASA/assetlinks).

## 4. On-site HL Road test-day sequence (real branch)

Do this only after the rollout, apps, and provider keys are live. Use a small real order with owner/manager approval; do not create fake orders against the real outlet, and do not alter other live orders.

1. **Pre-open equipment check**
   - Confirm `branches/hl-road` is active/open, `stores/str_001` is open (hours `11:00 AM`–`11:30 PM`), phone is valid, and the outlet GPS pin matches the real shop (the branch pin was corrected 2026-12-21 to 23.034362,72.5548094; the earlier 0.72 km advisory is resolved).
   - Confirm the physical Petpooja terminal/printer is online and the HL Road outlet is the one bound to `dzk8i3gy`.
   - Sign in to the Partner app with the brand owner / branch operator; confirm HL Road is in scope and KDS is connected.
   - Confirm the Customer app is the production build pointing at `burgonomics-prod` and `VITE_PETPOOJA_ENABLED` state matches the vendor confirmation.

2. **Petpooja menu + inbound 86ing**
   - Verify the HL Road menu shows the 47 POS-mapped items (44 in stock initially) and none of the 56 legacy unmapped items.
   - In Petpooja POS, 86 one safe item; confirm Firestore `products/{id}.inStock` flips false and Customer app disables it in real time. Restore the item in POS and confirm it returns.
   - `PETPOOJA_STOCK_PUSH_ENABLED=false` means POS→app inbound 86ing is the testable direction; staff app→POS outbound stock push is disabled unless separately configured and tested (do not flip it without owner approval).
   - Trigger/receive a menu-sync webhook or manual live sync; verify `petpooja_sync_logs` remains `COMPLETED`, `deleted:0`, `catalogueReady:true`.

3. **Real order + payment + KOT**
   - In the Customer app, sign in with a real staff/customer test identity, place a small delivery order to a real drop pin inside the 7 km zone (use a staff-controlled nearby address; never use a customer's private address). The Burgonomics office (A-802, Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad 380015; approx 23.0265,72.5230) is a suitable staff-controlled drop pin and is also the firm's GST registered principal place of business.
   - Pay via live Razorpay Checkout. Verify payment capture in Firestore/Razorpay and the order appears in Partner KDS with the server-priced exclusive-GST total.
   - Verify the KOT reaches the HL Road Petpooja terminal and physically prints/cooks the ticket with correct item ids, add-ons/variations, `tax_inclusive:false`, CGST/SGST and packaging fields. If `save_order` does not persist/create the ticket, stop and report the exact payload/response; do not claim KOT verified.
   - Mark the order accepted/preparing/ready in Petpooja and verify status callbacks update the Partner/Customer order timeline; check `pos_webhook_audits` for the resulting rows.

4. **Delivery dispatch (Borzo once the full rollout is done and the wallet is funded; Shadowfax if enabled)**
   - In Partner order detail, request a fresh delivery quote; confirm a serviceable provider (Borzo, or Shadowfax once verified) with an unexpired fare/ETA and pickup pin from `branches/hl-road`.
   - Book the courier only after owner/manager approval; verify provider booking id, rider details/tracking URL, and that callbacks move the order through dispatched/in-transit/delivered. Confirm the delivery OTP handover flow.
   - Record fare, provider order id, callback timestamps and any fare-confirm prompt; never bypass the server fare-confirm gate.
   - If the provider is unavailable or fails before booking, verify the order parks or offers rebook/in-house according to the server response; do not manually edit order state to fake success.
   - Test in-house fallback separately with a real staff rider: the Partner UI in-house control is gated by `VITE_INHOUSE_RIDERS_ENABLED` (default false); `burgonomics-partner/src/pages/DeliveryQueuePage.tsx:155` reads `appConfig.featureFlags.inHouseRidersEnabled`, parsed in `burgonomics-partner/src/core/config/env.ts:125`. After the owner decision, enable it by configuration, not a code change. Until enabled, `POST /orders/manualDispatch` (`dispatchType: manual_branch_terminal`, `deliveryStatus: dispatched`) via API tooling is the only path, and Customer tracking must show a staff rider, never customer pickup/takeaway.
   - Cancellation/refund telemetry: test only if owner approves any cancellation fees/real refund; otherwise record as not exercised on the day.

5. **Evidence and close-out**
   - Record order ids, timestamps, provider booking ids, status timeline, KOT photo/reference (stored securely outside git), and any failure text in the run ledger.
   - Do not commit screenshots, receipt photos, secrets, or temp logs. Keep the production env files unchanged after the test except intended live provider keys.
   - If a real order is affected by a defect, stop the rollout of that path, preserve evidence, and follow the rollback steps below.

## 5. Rollback / safety

- Never force-push or rewrite production data to hide a failed test.
- If full rollout causes a live-order risk: revert the production profile to the last known-good env (without exposing secrets), redeploy the previous pushed functions profile, and keep the storefront status honest via the supported Partner/staff close path. Do not disable Petpooja mid-order.
- If a courier booking is ambiguous (timeout/crash after create-order), do not book a second rider; use the dispatch reconciliation flow and provider dashboard.
- If Petpooja returns non-200/does not persist `save_order`, keep `VITE_PETPOOJA_ENABLED=false`, leave the order pending/retry state intact, and report the vendor response.
- Keep the HL Road legacy 56 products untouched; they are not in storefront scope and deleting them is not required for launch.

## 6. Read-only checks and references

- `node scripts/release/hl-road-readiness.mjs --live` — local profile + Firestore + production API/hosting readiness.
- `node scripts/release/production-rollout.mjs --check` — full rollout gate; refuses missing live Razorpay/PETPOOJA_ONLY issues and warns on the owner-accepted FSSAI fact (§2.2).
- `node scripts/verify-firestore-indexes.mjs --project burgonomics-prod` — all composite index shapes READY.
- `node scripts/audit-staff-rule-access.mjs --project burgonomics-prod` — staff registry preflight.
- `node scripts/verify-live-hosting.mjs` — live legal/AASA/assetlinks verification after hosting deploy.
- `client-handover/OWNER_INFO_NEEDED.md` — owner facts/keys checklist (A1 FSSAI, E2 Razorpay, E3 Petpooja status, E8 Borzo/Shadowfax).
- `client-handover/STORE_SUBMISSION_CHECKLIST.md` — legal/store gates.
- `PRODUCTION_HANDOFF.md` §4 — current blockers + exact Shadowfax vendor questions.
- `PRODUCTION_RUNBOOK.md` §1f — HL Road readiness summary and commands.

## 7. Release hardening landed 2026-12-21/22 (repo state; deployment caveats)

Current reviewed code HEADs: root `87e56cc` (this docs snapshot follows on root `main`), customer `39bda33f` and partner `df17d31`. These are reviewed code/docs commits; **they are not live until the relevant deploy or rebuild runs**. Nothing below changes the blockers in §1.

- **Dispatch webhook hardening (2026-12-22).** `verifyDispatchWebhookSignature` refuses Shadowfax's static shared-header compatibility form in declared production (non-production only, and still gated by `SHADOWFAX_CONTRACT_VERIFIED=true`); production requires raw-body HMAC-SHA256 over the raw body or a future per-booking token contract, and the new `SHADOWFAX_HMAC_CONFIRMED=true` flag is required by the production deploy writer, local rollout preflight, readiness checks and runtime eligibility. Pending-correlation promotion requires both a valid correlation token and exact provider evidence (`pending.provider`, or the server correlation-map provider for legacy rows), and `dispatchBook` stamps the selected provider onto `dispatchPendingCorrelation` before the remote create-order POST for crash/ambiguity evidence. Tests: `dispatch.router.test.ts`, `dispatch.reconciliation-recovery.stress.test.ts`, `env.dispatch-webhook-secrets.test.ts`; Functions CI + Root guards + Web E2E green at `924783a`; Root guards and Functions CI green at `012716a` and `87e56cc` for the rules changes.
- **Order lifecycle, KDS/OMS and rules hardening (2026-12-22).** A rider-allocation callback now clears `dispatchAcceptOverdue` in both Borzo/Shadowfax and Porter webhooks, and Partner hides the overdue cancel/rebook panel once rider identity is present. Customer tracking keeps `RIDER_CANCELLED` non-terminal ("Courier cancelled - arranging another rider") and maps its delivery timeline to the current ready-for-courier step instead of an all-future/cancelled screen. Partner KDS page alarm sync now runs only on mute->unmute (the hook owns count-driven sync and silent priming across real scope switches; fresh mount with no prior scope stamp retains its initial arrival-alert behavior). OMS/detail cancel allows parked rider-cancelled orders despite retained provider ids; stale async status responses re-check the currently selected order; the delivery OTP modal uses a synchronous ref latch against same-tick Enter+click double verification; read-only roles no longer get status stepper write controls. Customer support photo upload rejects SVG locally (matching Storage rules). Firestore rules (canonical + both app mirrors): only `branch_owner` may create products (branch_staff cannot mint priced combos), product update masks protect `isVeg/veg/imageUrl/sortOrder/lastSyncedAt`, `admin_stores` pricing/deliveryFee values are bounded non-negative (shape kept under Firestore's 1,000-expression evaluation cap), and `storeStatusSource` is pinned on store/branch updates.

- **VPC egress fixed at the source (not yet deployed).** `functions/src/config/vpcEgress.ts` is imported first by `functions/src/index.ts` and calls `setGlobalOptions` with `projects/burgonomics-prod/locations/asia-south1/connectors/burgonomics-conn` + `ALL_TRAFFIC` when the runtime project is `burgonomics-prod`. firebase-tools 15.34.2 does not turn `firebase.json` `functions[].vpcConnector` into a 2nd-gen `serviceConfig.vpcConnector`; the JSON stanza stays as the declarative record and staging-parity assertion. Static egress is `34.180.60.7`. Verify after the next production deploy with the command in §3.8.
- **Deploy workflows hardened.** Reserved `FIREBASE_*` env writes were removed (firebase-tools rejects `FIREBASE_`/`X_GOOGLE_`/`EXT_`/`KIT_` keys; the runtime supplies `GCLOUD_PROJECT`/`FUNCTION_REGION`). `deploy-production.yml` now propagates Borzo/Shadowfax from secrets/variables with fail-closed gating and live-host validation (`robot-in.borzodelivery.com`, `api.shadowfax.in`), runs `--check-otp` (32+ chars, non-placeholder), `--check-legal` (owner risk acceptance), `--check-provider-hosts`, and refuses multiline secret values before writing `.env`; the signing keystore is decoded only after all app-repo build/test code has run. Both the local full rollout (`scripts/release/production-rollout.mjs`) and the GitHub deploy lane (`production-rollout.mjs --verify-store-surface`, full functions profile only) probe `menu-scope` + `checkout-config` after deploy, not only `/health`. Exact secret/variable names: §2.6.
- **Secret hygiene.** A root gitleaks history-scan lane (`.github/workflows/secret-history-scan.yml`, gitleaks 8.30.1, weekly + manual) uses `.gitleaks.toml`; credential-file patterns were hardened in `.gitignore` across all three repos.
- **Hosting/bundle truth.** `scripts/verify-live-hosting.mjs` asserts the served bundles name `burgonomics-prod`. The live customer site serves the staging bundle, and the local `dist/mobile` + Customer release AAB/APK are staging-targeted (§1, §2.5).
- **Auth, CSP and App Check.** The customer app shell and the customer Hosting target CSP (`firebase.json`, `firebase.staging.json`) allow `https://recaptcha.google.com`; the QuickAuthSheet resend path keeps `RecaptchaHost` mounted. App Check stays monitor/unenforced (`APP_CHECK_ENFORCEMENT=false`): the web site key `VITE_RECAPTCHA_SITE_KEY` is missing and the current reCAPTCHA key allows `burgonomics-prod.web.app`/`burgonomics-prod.firebaseapp.com` but not `burgonomics.web.app`. The production phone provider is enabled (test number masked) and authorized domains include `burgonomics-prod.firebaseapp.com`, `burgonomics-prod.web.app`, `burgonomics.web.app` and `burgonomics-partner-prod.web.app`; localhost is not authorized. Route enrolment for App Check remains a deliberate follow-up; keep enforcement off until the site key, domains and device tests are done.
- **Android release origin.** The production Android release lanes run `burgonomics-foundation-core/scripts/apply-android-origin.mjs` after `cap sync android` (customer lanes only; run with the customer app as cwd) to set the packaged `server.hostname = "burgonomics.web.app"` while assets stay local; it refuses remote `server.url` mode. Staging compile and the iOS lanes are untouched. This addresses Firebase Phone Auth reCAPTCHA rejecting `https://localhost`. It still needs physical-device verification (test number + one real SMS, `location.origin`, app links, offline assets, Razorpay); upgrading from an older build triggers a one-time storage scope change. iOS AASA/Team ID and the iOS `WKAppBoundDomains`/localhost issue remain outstanding.
- **Mobile release hardening.** The customer `android-build.yml`, `ios-distribution.yml` and the root `android-release-aab.yml` enforce the mobile boot budget; the root AAB lane verifies the customer App Links certificate before signing; partner `prepare-native-config` refuses stale `.env.production.local`/`.env.local` and writes only `.env.production`; the partner mobile preflight merges Vite env in the correct order. Local Android release builds need JDK 21 (the Android Studio bundled JBR).
- **Backend/partner/customer fixes (brief).** Root: stock field fail-closed/dedup, KOT prep time (`prepTimeMinutes`) plus reprice totals/receipt, Petpooja replay naive-IST pin, legacy delivery-OTP eligibility alignment, canonical ownership, refund-cancel obligation reconciliation, counter-UPI settlement corrections, server-owned dispatch cancel fields in the rules mirrors, VPC. Partner: OMS live-courier cancel guard, role gating, dispatch+OTP modal, scope-denial and 409 conflict classifier, CSP-safe print/order notes, dispatch guards, quote retries. Customer: CSP-safe receipt, quote-store binding, unrounded geofence, QuickAuth resend. Customer and partner rule mirrors were updated.
- **Rules/index/data status.** Firestore rules deployed are the 2026-12-20 snapshot; repo rules have since advanced (order ownership/server-owned fields, owner-only combo creation, bounded store pricing, and the admin-store shape fix under Firestore's expression cap) and await an approved deploy. Root and both app mirrors are byte-identical. Storage rules are one boundary character behind: the active Storage ruleset (created 2026-12-02) has `request.resource.size < 5 * 1024 * 1024`, the repo has `<=`; deploy `--only storage` after approval. 47/47 composite indexes are READY (21/21 backend query shapes answer). No TTL policy is registered on either project. No orders or payments exist in production yet.
