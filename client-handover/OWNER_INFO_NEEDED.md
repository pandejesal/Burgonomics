# Burgonomics — Owner / Ops Info Needed

> **WHO IS WHO (confirmed by the agency 2026-12-26).** Burgonomics is owned by its
> partners **Aditya Dave, Nehh Kakkad and Yash Kakkad** — the client/owner side.
> **Erowan** (Jesal Pande) is the contracted agency that builds and operates the
> software. Consequence for every request in this file: account ownership,
> funding and contracts belong to the Burgonomics partners; Erowan requests
> access or a decision, and never treats a vendor credential as its own asset.
> **Agreed credential channel (owner decision, 2026-12-26): WhatsApp or email.**
> A key transferred that way is still never committed to the repo, pasted into
> docs, or bundled into the apps; it is loaded into `functions/.env` / the
> hosting dashboard and rotated if the thread was shared with anyone else.

One file for everything the Burgonomics team must still supply before production.
Items below are limited to facts that are **not already recorded** in this
repository; the recorded legal identity is reproduced here so nobody re-asks for
it. Items marked **[BLOCKING]** hold up store submission or legal compliance.

> How to use: replace each `___` with the real value, tick the box, return.
> Nothing here is a secret — but production keys (section E) must be set in the
> hosting dashboard / `functions/.env`, NEVER pasted into chat or docs.

> **HL Road readiness (2026-12-23):** Petpooja live production keys/endpoints,
> the HL Road outlet binding (`petpoojaStoreId: dzk8i3gy`, numeric alias
> `135148`), the 47 POS-mapped products and a live menu sync are verified, and
> production Firestore readiness is 12/13 PASS (the hourly menu sync is 35h stale > 24h because the api-only deployment has no scheduler job). Borzo production credentials and
> the callback are configured (read-only quotes: 69.49 before the pin correction,
> 75.07 after; callbacks confirmed enabled, no IP whitelist needed; wallet still
> pending), and the Shadowfax Hyperlocal request was submitted. The two-day HL
> Road real-branch test is still blocked on **live Razorpay keys** (E2), the
> **Borzo wallet** (currently ₹0) if 3PL delivery is tested (E8), and the full
> functions rollout: production currently runs only the Petpooja-only `api`
> (no scheduler jobs, no VPC connector, no Razorpay server keys, no courier env
> in the deployed runtime). The owner has accepted the unverified per-outlet
> FSSAI fact for `functions-full-rollout` until 2027-01-20 (rollout warning
> only), but **store submission remains blocked** (A1). Shadowfax (E8) is
> optional for the test; contract/credentials are absent and it stays
> fail-closed disabled. Hosting/app redeploy still needs
> the production `APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT` and
> `MOBILE_PRODUCTION_ENV` (the `production` GitHub environment exists with the
> owner as required reviewer and holds only `OTP_HMAC_SECRET` and
> `GOOGLE_SERVICES_JSON_BASE64`); the live customer site still serves a staging
> bundle. Full steps and safety gates: `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md`;
> check live state with `node scripts/release/hl-road-readiness.mjs --live`.

---

## A. Legal & company identity

Recorded from the GST REG-06 certificate (see `references/changelog.md` and
`client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.3). **No action needed** — do
not re-confirm or "correct" these:

- **Legal entity**: `PANCHTATVA FOODS`, a **partnership firm** (trading as
  Burgonomics). The legal pages and invoices read this from
  `src/core/constants/app.ts` (`legalEntity`).
- **GSTIN**: `24ABHFP6677N1ZG` (same constant, `gstin`).
- **Registered address**: `A-802, Unicus Shyamal, Shyamal Cross Road, Satellite,
  Ahmedabad, Gujarat 380015`.
- **Company identification number**: not applicable — a partnership firm has no
  CIN, and the pages print "Not applicable (partnership firm)".
- **Named Grievance Officer / officer phone**: not required (owner decision
  2026-12-10). Complaints route through the monitored mailbox.
- **Privacy / grievance / nodal contact**: the temporary, monitored
  `tech@burgonomics.com` (owner instruction 2026-12-28, Aditya Dave; supersedes
  the 2026-12-16 `support@burgonomics.com` placeholder because no support
  mailbox exists yet). Dedicated support@/privacy/nodal mailboxes do not exist
  yet and are not printed.

### A1. FSSAI licence number for each outlet **[BLOCKING]**

One real 14-digit licence number **per live outlet**, not per brand. The app's
`fssaiLicense` constant still holds the masked `1072XXXXXXXXXX` value, so the
release gate blocks and the Terms page omits the row until supplied.
`src/core/constants/app.ts` (`fssaiLicense`), `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.2.
The owner has deferred this input for now; it remains the release-blocking
legal fact for store submission. The owner risk acceptance of 2026-12-21
(`functions-full-rollout` only, expires 2027-01-20) makes the rollout preflight
print a warning instead of blocking, while store submission remains blocked
until the real licence is recorded.

Public-record candidate (2026-12-21, **not recorded as a legal fact**): an
official FoSCoS read-only lookup found an active FSSAI Registration
`20726033001301` (14 digits, Registration category, refid `128226797`,
`licenseactiveflag` true; the public no-captcha response does not expose
validity dates) at the HL Road premises (Shop-A/2, Neelamber Complex,
St. Xavier's Corner, Navrangpura, Ahmedabad 380009) under the FBO name
`YASHKUMAR SHARADBHAI KAKKAD C/O HIGHSPRIT CREATIONS LLP (BURGONOMICS)`.
Older records at the same premises (`20725034002478`, `20724034001201`,
`20723034001160`) are inactive. Panchtatva Foods has an active Motera
registration `20726034000103` (Shop No. 07, Aditya Avenue, Motera 380005) and
no record at the HL Road address. Owner/legal must confirm whether the
franchise outlet's registration may be used/displayed by the app legal entity
Panchtatva Foods before it is entered in `app.ts` or the legal pages; store
submission stays blocked meanwhile.

- [ ] **Owner/legal decision:** may the app legal entity Panchtatva Foods display/use the HL Road premises registration `20726033001301`? It is **not** recorded as a legal fact today. Decision: ___

HL Road (Navrangpura): ___ | other live outlets: ___

---

## B. Support & grievance operations

- [ ] **B1. Confirm `tech@burgonomics.com` is monitored every day** and that
  privacy, grievance and nodal email is answered within the printed timelines
  (acknowledge 24 hours, resolve 15 days). Operational note, not a store gate.
  (Owner instruction 2026-12-28: use tech@ until a dedicated support mailbox
  exists.) `src/core/constants/app.ts` (`supportEmail`, `grievanceEmail`, `nodalEmail`)
  Confirmed by / date: ___
- [ ] **B2. Support channel values** shown by the app. There is NO
  `GET /v1/support/channels` endpoint (it never existed; the old
  `src/features/support/services/supportService.ts` call was a dead path).
  Channels are built locally from `APP` constants. Confirm the support email,
  the WhatsApp URL (today labelled franchise enquiries, NOT order support),
  the privacy/grievance email and availability in
  `src/features/support/data/channels.ts` + `src/core/constants/app.ts`, and
  whether a call number should exist at all.
  Values: ___
- [ ] **B3. FAQs + ticket categories** (today the fallback is an honest "No FAQs").
  `src/features/support/services/supportService.ts`
  Values: ___
- [ ] **B4. Retention promises** — GST invoices 8 years, addresses until
  erasure, OTP logs 180 days, tickets 3 years, storage in Mumbai
  (`asia-south1`) only. Confirm the printed policy matches the owner's decision.
  `src/features/legal/content/legalContent.ts`
  Confirmed: ___
- [ ] **B5. About → restaurant wording** - `PANCHTATVA FOODS (trading as
  Burgonomics)` followed by `Vegetarian kitchens`. Confirm the shipped wording
  (no FSSAI/audit claim is made on that page).
  `src/routes/about.tsx`
  Confirmed: ___

## C. Social links

- [ ] **C1. Real URLs for Instagram, X, YouTube, LinkedIn** — the chips are
  currently inert and say "launching alongside our next store".
  `src/routes/about.tsx`
  URLs: ___

## D. Brand copy sign-off

- [ ] **D1. Our story** (two paragraphs, about page) `src/routes/about.tsx`
  Approved / edits: ___
- [ ] **D2. "100% Pure Veg" promise** (the app deliberately makes no
  zero-cross-contamination claim; adding one would need new copy and evidence)
  `src/core/constants/app.ts`, `src/features/legal/content/legalContent.ts`
  Approved / edits: ___
- [ ] **D3. Home trust guarantees** ("Mascot Approved" etc.)
  `src/features/home/components/TrustSection.tsx`
  Approved / edits: ___
- [ ] **D4. Tagline + SEO** — "The House of DAMN GOOD BURGERS!!"
  `src/core/constants/app.ts`
  Approved / edits: ___

## E. Production integration keys **[BLOCKING]** (set in dashboards, never here)

- [ ] **E1. Firebase project** — production is `burgonomics-prod` (staging is
  `burgonomics-7faa8`). Confirm the seven `VITE_FIREBASE_*` values point at
  `burgonomics-prod` in the production secret store.
  `.env.example`
  Done: ___
- [ ] **E2. Razorpay live key [STILL BLOCKED]** — `rzp_live_*` publishable key
  in `burgonomics-foundation-core/.env.production.local` (and the production
  mobile build secret); server `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` in
  `functions/.env.burgonomics-prod` (the webhook secret is already set; keep it
  aligned with the live Razorpay dashboard webhook). The API base is the Cloud
  Functions host, `https://asia-south1-burgonomics-prod.cloudfunctions.net/api`
  (there is no static-function proxy path). The full rollout is refused until
  the live keys exist; `PETPOOJA_ONLY=true` stays until then.
  Account status 2026-12-21: the existing account is in Test Mode with
  onboarding 10% complete; the website `https://burgonomics.web.app`, channels
  (Website/Android App/iOS App) and business type (Registered / Partnership)
  are entered, and onboarding is blocked at "Upload your Business PAN". The firm
  GST REG-06 certificate PDF was attempted in the PAN OCR slot and rejected
  ("Provided image is not clear please re-upload clear image"), so the owner must
  supply the actual firm PAN card image/PDF; no substitute document was made and
  the uploaded temporary copy is not stored in this repository. KYC, bank and
  current-account documents remain incomplete.
  `.env.example`
  Done: ___
- [ ] **E3. Petpooja merchant keys [LIVE BRIDGE CONFIGURED; SITE VERIFICATION OPEN]**
  — production app key/secret/access token + live endpoints are set in
  `functions/.env.burgonomics-prod`; HL Road is bound to `dzk8i3gy` (numeric
  alias `135148`) and a 2026-12-21 menu sync updated 47/deleted 0. Supply the
  per-store `petpoojaStoreId` for any other outlet before enabling it. Set
  `VITE_PETPOOJA_ENABLED=true` in the production app env **only after**
  Petpooja confirms `save_order` persists orders and the on-site KOT test
  succeeds (keep `false` until then; the Partner Petpooja Operations surface
  stays fail-closed standby, while server KOT/menu sync works independently).
  Still to confirm on site: live `save_order` order persistence, physical KOT
  printout, real POS 86ing callback; `PETPOOJA_STOCK_PUSH_ENABLED=false`
  currently means inbound POS→app 86ing only.
  `.env.example`
  Done: ___
- [ ] **E4. Push/FCM** — native push (APNs/FCM) is driven by the platform and
  device registration, not by an env switch: `VITE_FCM_ENABLED` is legacy and
  read by NO code (setting it cannot enable push). Web push (browser
  notifications) is the only consumer of a VAPID key
  (`VITE_PUSH_VAPID_PUBLIC_KEY` customer / `VITE_FCM_VAPID_KEY` partner) and is
  optional; supply the key only if web push is in scope.
  `.env.example`
  VAPID key / web-push decision: ___
- [ ] **E5. reCAPTCHA / App Check** — site key (web), Play Integrity / App Attest
  (native). The web site key `VITE_RECAPTCHA_SITE_KEY` is missing, and the current
  reCAPTCHA key allows `burgonomics-prod.web.app` / `burgonomics-prod.firebaseapp.com`
  but not `burgonomics.web.app`. App Check stays monitor/unenforced
  (`APP_CHECK_ENFORCEMENT=false`) until the site key, allowed domains and device
  tests are done.
  `.env.example`
  Done: ___
- [ ] **E6. Maps key + API base confirmation**. Current production builds leave
  `VITE_MAPS_API_KEY` empty; the current customer address picker does not read
  `mapsApiKey`, so this is optional unless a Maps-backed picker is added.
  `.env.example`
  Done: ___
- [ ] **E7. Server/admin misc** — OTP HMAC secret (set),
  `BRANCH_SECRETS_STRICT` (set), Firebase service account (for hosting deploy),
  analytics key, seed RBAC admins (production has 1 active `brand_owner`; add
  branch operators as needed).
  `functions/.env.example`
  Done: ___
- [ ] **E8. Borzo & Shadowfax live delivery [BORZO PRODUCTION PROFILE CONFIGURED 2026-12-21; WALLET PENDING, CALLBACKS ENABLED; SHADOWFAX REQUESTED]** — set in
  `functions/.env.burgonomics-prod` (values never in chat/docs):
  - **Borzo:** `BORZO_ENABLED=true`, a production `BORZO_API_KEY` and
    `BORZO_WEBHOOK_SECRET` are configured (values never printed); `BORZO_BASE_URL`
    is unset, so the live host `https://robot-in.borzodelivery.com` applies
    (never use the TEST host here). The callback
    `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/borzo`
    and a callback token are set in the Borzo cabinet. Verified read-only
    2026-12-21: `GET /client` HTTP 200 and a production quote (HL Road to the
    Burgonomics office) HTTP 200 `is_successful:true`, `order_price` 69.49, no
    booking created. After the HL Road pin correction, a re-quote with both
    contact phones returned HTTP 200 `is_successful:true`, `payment_amount`
    75.07, route distance 4,203 m and no warnings/errors (69.49 is history; no
    booking was created either time). Borzo API Support (Igor) replied 2026-12-21: the account
    is registered for the Ahmedabad region (confirmed), both order and delivery
    callbacks are enabled (confirmed), no IP whitelisting is needed and
    production API calls are allowed; commercial terms are handled by Sangita
    Bhatia. Still pending: the cabinet wallet shows ₹0 (a self-serve top-up
    path exists via the header balance → Add balance with Razorpay, PayTM or
    Invoice, but no payment was completed) and 0 bank cards are bound
    (`GET /api/business/1.8/bank-cards`, read-only); Payments & bills asks for a
    GST number for invoices; saving company requisites previously failed on
    missing bank/IFSC/branch. The callback route is still blocked locally by
    `PETPOOJA_ONLY=true` until the full rollout.
  - **Shadowfax:** the Hyperlocal "Get in touch" form was submitted 2026-12-21
    with the Burgonomics/Panchtatva Foods details (Hyperlocal, Gujarat,
    Ahmedabad, city list, token/client_code/callback request, static egress
    `34.180.60.7`), and a follow-up email referencing ticket #VJSF-1005282 was
    sent to the vendor's published role mailboxes. The vendor has only
    auto-acknowledged; no human reply, contract, token, client_code or callback
    secret exists yet. Provide the official contract/API
    packet + one confirmed live payload per status, then set
    `SHADOWFAX_ENABLED=true`, `SHADOWFAX_API_KEY`,
    `SHADOWFAX_CLIENT_CODE`, `SHADOWFAX_WEBHOOK_SECRET` and only afterward
    `SHADOWFAX_CONTRACT_VERIFIED=true` (human confirmation; keys alone are not
    enough). **Production requires raw-body HMAC-SHA256 verification** with
    `SHADOWFAX_WEBHOOK_SECRET`; a static shared callback header is refused in
    production, so do not enable Shadowfax there on a static-header-only
    contract and set `SHADOWFAX_HMAC_CONFIRMED=true` only after confirming that
    HMAC contract. Register
    `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/shadowfax`.
    Shadowfax stays fail-closed excluded until then.
  - **Delivery checkout requires at least one live provider quote**; if no
    provider can quote, the server refuses delivery checkout
    (`503 NO_SERVICEABLE_PROVIDER`).
  Done: ___

## F. Stores & ops data **[BLOCKING for menu/orders]**

- [ ] **F1. Real outlet list** — name, address, city/state/pincode, phone,
  lat/lng, `petpoojaRestId`, hours, fulfillment modes, ETA, delivery fee/radius,
  pricing overrides.
  `functions/src/modules/stores/resolveStoreWrite.ts`, `scripts/backfill/store-hours.mjs`, `burgonomics-foundation-core/src/features/stores/models/Store.ts`
  Values: ___
- [ ] **F2. Confirm the production fallback values** (Ahmedabad defaults,
  support phone, 11:00–23:00, delivery fee, radius).
  `src/features/stores/services/storesService.ts`
  Confirmed: ___
- [ ] **F3. Confirm ops economics** — menu prices are **pre-GST**; 5% GST
  (CGST 2.5% + SGST 2.5%) is added at checkout on food and packaging only (never
  on delivery); packaging fee, delivery fee, free-delivery threshold, rider
  payout. GST exclusive is owner decision 2026-12-16.
  `functions/src/modules/payments/pricing.engine.ts` (with `branchPricing.ts`), `src/features/legal/content/legalContent.ts`
  Confirmed: ___
- [ ] **F4. Per-store FSSAI field** — Terms promises per-store display but the
  Store model has no licence field. Approve adding it, then supply per A1.
  `src/features/stores/models/Store.ts`
  Approved: ___
- [x] **F5. Demo leftovers removal** — verified in the current tree: no payment
  path defaults to a demo `str_ahmedabad_01` store id (it appears nowhere under
  `burgonomics-foundation-core/src`), and `src/routes/stores.tsx` has no
  mock-coordinate fallback — a blocked browser location shows an honest message
  and lets the customer browse. Nothing left to confirm; keep it that way.
  `burgonomics-foundation-core/src/features/payments/`, `burgonomics-foundation-core/src/routes/stores.tsx`

## G. Placeholders & inconsistencies to resolve

- [ ] **G1.** Confirm the synthetic profile email domain (`.in` vs `.com`).
  `src/features/profile/state/profileStore.ts`
  Decision: ___
- [ ] **G2.** Petpooja customer email + address in the pushed order — the live
  payload sends the order's real values (empty when absent; no fabricated
  fallback) from `functions/src/modules/petpooja/orderPush.ts`; the old
  customer-side Petpooja mapper fallback path no longer exists.
  Confirm empty-when-absent is acceptable to Petpooja, or require a real value.
  Decision: ___
- [ ] **G3.** Support email guard sample (`support@burgonomics.example`) — fine
  as-is?
  `src/shared/utils/urlSafety.ts`
  Confirmed: ___

## H. GitHub Actions environments & release inputs (2026-12-21)

Set values in GitHub → Settings → Environments (or the repository scope named
below) with the password-manager console; never in this repository. The deploy
lanes read exactly these names.

- **`production` (functions deploy):** secrets `FIREBASE_SERVICE_ACCOUNT`; `OTP_HMAC_SECRET`; `RZP_LIVE_KEY_ID` or `RAZORPAY_KEY_ID`; `RZP_LIVE_KEY_SECRET` or `RAZORPAY_KEY_SECRET`; `RZP_LIVE_WEBHOOK_SECRET` or `RAZORPAY_WEBHOOK_SECRET`; `PETPOOJA_APP_KEY`, `PETPOOJA_APP_SECRET`, `PETPOOJA_ACCESS_TOKEN`, `PETPOOJA_WEBHOOK_SECRET`, optional `PETPOOJA_WEBHOOK_TOKENS`, `PETPOOJA_MENU_URL`, `PETPOOJA_ORDER_URL`, `PETPOOJA_CANCEL_URL`, optional `PETPOOJA_STOCK_URL` / `PETPOOJA_CALLBACK_URL`; `BORZO_API_KEY`, `BORZO_CUSTOMER_ID`, `BORZO_WEBHOOK_SECRET`; `SHADOWFAX_API_KEY`, `SHADOWFAX_CLIENT_CODE`, `SHADOWFAX_WEBHOOK_SECRET`; optional `SLACK_DEV_WEBHOOK_URL` / `DISCORD_DEV_WEBHOOK_URL`. Variables: `PETPOOJA_ENABLED`, `PETPOOJA_STOCK_PUSH_ENABLED`, `PETPOOJA_REQUIRE_REPLAY_HEADERS`, `BORZO_ENABLED`, `BORZO_BASE_URL`, `SHADOWFAX_ENABLED`, `SHADOWFAX_BASE_URL`, `SHADOWFAX_CONTRACT_VERIFIED`, `SHADOWFAX_HMAC_CONFIRMED`.
- **`production` (hosting deploy):** secrets `FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID`, and either per-app `MOBILE_PRODUCTION_ENV_CUSTOMER` + `MOBILE_PRODUCTION_ENV_PARTNER` / `GOOGLE_SERVICES_JSON_CUSTOMER` + `GOOGLE_SERVICES_JSON_PARTNER` or the shared `MOBILE_PRODUCTION_ENV` / `GOOGLE_SERVICES_JSON_BASE64` fallback. A shared `MOBILE_PRODUCTION_ENV` must carry the union of both apps' required keys; per-app secrets avoid that coupling.
- **`android-release-customer` / `android-release-partner` (root signed-AAB lane):** `RELEASE_KEYSTORE_BASE64`, `RELEASE_STORE_PASSWORD`, `RELEASE_KEY_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_CERT_SHA256`, `PLAY_APP_SIGNING_CERT_SHA256` (customer; when Play App Signing is enabled), `MOBILE_PRODUCTION_ENV`, `GOOGLE_SERVICES_JSON_BASE64`. When the app is NOT enrolled in Play App Signing, set the repository variable `PLAY_APP_SIGNING_NOT_ENROLLED=true` (root repo; and the customer repo for `android-build.yml`) instead; the release lane now fails closed until one of the two is configured.
- **Other scopes:** customer repo `android-build.yml` uses the `android-release` environment (required reviewers) and variable `ANDROID_RELEASE_ENABLED=true`; its release secrets are read in that environment/repository scope. Partner repo `ci.yml` uses the `android-release` environment (variable `ANDROID_RELEASE_ENABLED`). Customer repo `ios-distribution.yml` uses the `ios-distribution` environment (variable `IOS_DISTRIBUTION_ENABLED` plus `APPLE_TEAM_ID`, `ASC_*`, `IOS_CERTIFICATE_*`, `IOS_PROFILE_BASE64`, `GOOGLE_SERVICE_INFO_PLIST_BASE64`, `MOBILE_PRODUCTION_ENV`). A value set in one scope does not reach the others.
- [ ] Supply the missing `production` values: `FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID`, and per-app `MOBILE_PRODUCTION_ENV_CUSTOMER` / `MOBILE_PRODUCTION_ENV_PARTNER` (or a shared `MOBILE_PRODUCTION_ENV` union). Only `OTP_HMAC_SECRET` and `GOOGLE_SERVICES_JSON_BASE64` are present today; add per-app `GOOGLE_SERVICES_JSON_CUSTOMER` / `GOOGLE_SERVICES_JSON_PARTNER` if the shared file does not suit both apps.
- [ ] Populate the empty `android-release-customer` / `android-release-partner` environments with each app's keystore secrets. Create the customer repo `android-release` environment with required reviewers and set its repository variable `ANDROID_RELEASE_ENABLED=true` (plus release secrets there or at repository scope); `android-build.yml` is skipped until that variable is `true` and fails closed off the default branch.
- [ ] Confirm Play Console App Signing enrollment: if ENROLLED supply `PLAY_APP_SIGNING_CERT_SHA256` (the Play app-signing key fingerprint; keeps assetlinks matching Play-signed installs). If NOT enrolled set repository variable `PLAY_APP_SIGNING_NOT_ENROLLED=true` in both `pandejesal/Burgonomics` (or root repo) and `pandejesal/Burgonomics-App`. The Android release lanes now fail closed when neither is configured instead of assuming the upload certificate is the installed-app certificate.
- [ ] Physical Android device verification (not a GitHub secret): install the rebuilt production app, use the OTP test number plus one real SMS, and check `location.origin`, app links, offline assets and Razorpay.
- [ ] Post-deploy legacy `deliveryOtp` plaintext scrub (owner go-ahead required; new orders already store hash only, and Partner never reads plaintext, but legacy rows keep plaintext `deliveryOtp` until scrubbed): run from an operator machine with Application Default Credentials and `OTP_HMAC_SECRET` pulled from Secret Manager into the process env (never paste the secret into chat or docs). First run dry-run plan (0 writes): set `OTP_HMAC_SECRET` and `BACKFIRE_PROJECT=burgonomics-prod`, run `npm run backfill:delivery-otp --prefix functions`. After reviewing the plan and getting owner approval, apply with receipt journal: set `BACKFILL_RECEIPT_PATH` (local JSON path), `ALLOW_PROD_OTP_SCRUB=true`, and run `npm run backfill:delivery-otp --prefix functions -- --project burgonomics-prod --apply`. Named Admin app binds to the target `projectId` and refuses a mismatched `GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT`; prod without BOTH `ALLOW_PROD_OTP_SCRUB=true` and literal `--project burgonomics-prod` is refused.
