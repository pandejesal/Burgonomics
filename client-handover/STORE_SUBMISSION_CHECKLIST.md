# BURGONOMICS — Store Submission & Launch Checklist

**Target**: Google Play Store & Apple App Store Launch  
**Firebase Backend (production host)**: `https://asia-south1-burgonomics-prod.cloudfunctions.net/api` (`asia-south1`, project `burgonomics-prod`) — as of 2026-12-18 only the **Petpooja-only `api`** is deployed there; the full API is not. Register non-Petpooja webhooks only after the full rollout.
**Artifacts reviewed**: partner `code3` locally signed production build **rebuilt 2026-12-20** from `526730c` (historical folder label `2026-12-17`) — **provenance caveat (2026-12-22): partner HEAD has since advanced through `633e292` to `6c4d0f7`, so this artifact predates the rules/test hardening and must be rebuilt from current HEAD before it is treated as the production upload candidate**; checklist last reviewed 2026-12-22

---

## 🚫 0. Legal facts — BLOCKING (do not submit either app while any item is open)

Apple and Google both require a **live privacy-policy URL**, and Indian law requires a refund/cancellation
policy, a grievance contact and the FSSAI licence of the kitchen that cooks the food. The Customer app
ships all four documents as static legal HTML and publishes them at stable public paths on **its own
hosting** (not `burgonomics.com`, which is out of scope for this wave and remains unattached):

| Public URL (append to the Customer app hosting base) | Document | In-app route |
|---|---|---|
| `/legal/privacy` | Privacy Policy | `/privacy` |
| `/legal/terms` | Terms of Use | `/terms` |
| `/legal/refund-policy` | Refund & Cancellation Policy | `/refund-policy` |
| `/legal/grievance` | Grievance Redressal | `/grievance` |
| `/legal/` | index of the four | — |

The static files live at `burgonomics-foundation-core/public/legal/<slug>/index.html`.
Production hosting base: `https://burgonomics.web.app` (project `burgonomics-prod`, target
`burgonomics-app` → site `burgonomics`; base reachable, HTTP 200 observed 2026-12-20) → e.g.
`https://burgonomics.web.app/legal/privacy`. **The live legal content is NOT verified:** as of
2026-12-20 the production pages still serve the pre-2026-12-19 stale build and
`/legal/delete-account` returns the SPA shell; a redeploy is pending owner-supplied
`APPLE_TEAM_ID` and live Customer Razorpay key/deploy credentials. The staging twin stays
`https://burgonomics-7faa8.web.app/legal/<slug>` for rehearsal only; never paste the staging
`burgonomics-7faa8.web.app` URL into a production store form. AASA `TEAM_ID` publication is a
separate deploy item that still needs the production `APPLE_TEAM_ID` secret.

**Play account-deletion web URL.** Google Play requires a web URL where users can request
account deletion. The static publisher generates `public/legal/delete-account/index.html`
(Customer in-app steps + email channel, and Burgonomics Partner staff-account steps) and the
legal index links to it. Enter `https://burgonomics.web.app/legal/delete-account` in both Play
Console forms only once that exact page serves the static deletion page (not the SPA shell)
after the legal-content redeploy (staging twin:
`https://burgonomics-7faa8.web.app/legal/delete-account`). Never paste the staging URL into a
production store form.

### 0.1 Missing facts — 0 open

The generated `burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md` states **status today: 0 facts missing,
2 facts unverified (1 release-blocking)**. The committed source renders no `[TO BE SUPPLIED: …]` mark, but
the LIVE legal pages still serve the pre-2026-12-19 stale build as of 2026-12-20 (those marks included) and
must be redeployed before they are verified.
The old F1-F4 list (FSSAI-as-page-mark, Grievance Officer name, Grievance Officer phone, CIN) is
superseded by §0.2-§0.3. The two unverified facts are C1 (the temporary support mailbox monitoring
note, non-blocking) and C2 (the per-outlet FSSAI licence, the one release blocker).

### 0.2 Printed but never verified — 1 open release-blocking owner item (FSSAI)

No mark appears on the page for this fact, so a wrong value would be silent. **Do not claim it is
verified until the owner closes it with evidence.** The mailbox item (C1) is no longer an open
blocking item — owner decision 2026-12-16 routes it to the monitored support mailbox; see the
operational note in §0.3.

- [ ] **C2. FSSAI licence number for each outlet.** One real 14-digit licence number per live outlet, not
      per brand. The app's `fssaiLicense` constant still holds the masked `1072XXXXXXXXXX` value (the
      mask is not rendered on customer pages; the Terms page omits the row until supplied), so the release gate
      still blocks. Done when every live outlet's real FSSAI number is recorded per outlet, printed on
      that outlet's menu/checkout legal surface, and the masked constant is gone. Owner: Owner /
      Burgonomics team (`src/core/constants/app.ts` — `fssaiLicense`).

### 0.3 Resolved — NOT blocking requirements

- **Privacy / grievance / nodal contact — temporary `tech@burgonomics.com`** (owner instruction
  2026-12-28, Aditya Dave WhatsApp: no support mailbox exists yet, use `tech@burgonomics.com` for now;
  supersedes the 2026-12-16 `support@burgonomics.com` placeholder). Dedicated support@/`privacy@`/`nodal@`
  mailboxes do not exist, so the customer and partner legal pages print `tech@burgonomics.com` for
  support, privacy, grievance and nodal requests. This removes the old uncreated-mailbox blocker.
  DNS MX/SPF confirms `burgonomics.com` is hosted on Google Workspace (`smtp.google.com`) as of
  2026-12-17; engineering tooling cannot read the inbox. **Operational note (not a submission
  blocker):** keep `tech@` monitored and answer within the printed timelines (acknowledge within
  24 hours, resolve within 15 days); create the dedicated privacy/nodal mailboxes later (and
  `support@burgonomics.com` when ready) and, when they exist, update `src/core/constants/app.ts`
  (`supportEmail`, `grievanceEmail`, `nodalEmail`) and re-run `npm run legal:facts`,
  `npm run legal:html` and the legal tests.
- **CIN — resolved.** The GST REG-06 names PANCHTATVA FOODS as a partnership firm, so no CIN applies;
  the legal pages print "Not applicable (partnership firm)".
- **Named Grievance Officer and officer phone — not required** (owner decision 2026-12-10). Complaints
  route through the monitored mailbox printed on the page. Do not carry a named officer or
  phone number as a blocking requirement.
- **GSTIN and registered address — confirmed** against the GST REG-06 certificate (GSTIN
  `24ABHFP6677N1ZG`; registered address
  `A-802, Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad, Gujarat 380015`) and not on the open
  list. `LEGAL-FACTS-NEEDED.md` remains the source of truth for what is still open.

### 0.4 Other blocking pre-submission gates

- [ ] **Customer reviewer phone test number and app UI OTP sign-in — production test number configured
      2026-12-17; physical-device app UI sign-in still NOT verified (blocker).** Production Firebase now
      has **1 test phone number** configured (the same owner test number used on staging), and an
      API-level Identity Toolkit `sendVerificationCode` + `signInWithPhoneNumber` check with the fixed
      code succeeded against `burgonomics-prod` on 2026-12-17 (a test Auth user was created, no SMS sent).
      However the app's own UI OTP sign-in on physical Android/iOS is **still NOT verified** — an
      API-level check does not prove the app UI (the emulator previously hit a reCAPTCHA timeout). Verify
      sign-in through the app UI on physical Android and iOS before submission, and keep the number + fixed
      code **only** in the App Store Connect / Google Play review notes — never in this repository, docs, chat or commits.
- [ ] **Play account-deletion web URL — page shipped; live production URL still to enter.** The
      generated `/legal/delete-account` page now exists for Customer and Partner staff accounts
      (staging: `https://burgonomics-7faa8.web.app/legal/delete-account`). After `deploy-hosting`, verify
      the production URL returns HTTP 200 and enter it in both Play Console forms. Do not claim a live
      production URL before then.
- [ ] **Partner app Terms/EULA — drafted and shipped in the Partner app `/terms` route (owner decision
      2026-12-16); internal consistency review completed 2026-12-17, independent lawyer review
      recommended before submission (not a store gate).** The text now lives with the Partner app
      rather than waiting on a separate document, but the Customer `/legal/terms` page is still not a
      substitute and no partner terms are invented here. Remaining work: confirm the store form's terms
      field can point at the Partner app route (or a public web URL if the store requires one). Do not
      paste Customer terms.
- [ ] **AASA `TEAM_ID` publication.** The production hosting base is known: `https://burgonomics.web.app`
      (reachable, HTTP 200 observed 2026-12-20; the legal CONTENT is stale as of 2026-12-20 and awaits a
      redeploy). The remaining piece is the production AASA `TEAM_ID`: `deploy-hosting` must run with the
      production `APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT`, `MOBILE_PRODUCTION_ENV` and
      `GOOGLE_SERVICES_JSON_BASE64` secrets, and the live `/legal/*` URLs must serve the static legal
      pages (not the SPA shell) with no stale legal facts.

### 0.5 How to check the state, and what "done" looks like

```bash
cd burgonomics-foundation-core
npm run legal:facts -- --check    # the owner list is in step with the page content
npm run legal:html                # regenerate the published HTML
npm test -- tests/legal-pages.test.ts
```

Done means: `burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md` reports 0 facts missing, the one
release-blocking fact (C2 FSSAI per outlet) confirmed, the C1 support@ monitoring note recorded, zero
`[TO BE SUPPLIED:` marks on all four pages, no "not publishable yet" banner, and the §0.4 gates are
closed. **Until then the answer to "can we submit?" is no** — not because of engineering, but because
a page that promises an unmonitored mailbox or omits a required FSSAI licence is worse than a delayed
launch.

---

## 📁 1. Release Files Directory (`client-handover/`)

All required **binaries** are organized (the
current signed partner build is a locally signed production build from partner
HEAD `526730c` (not a CI lane output; versionCode 3), **rebuilt 2026-12-20** from
that source (the `2026-12-17/` folder label is historical); **provenance caveat
(2026-12-22): partner HEAD is now `6c4d0f7`, so rebuild the signed partner AAB
from current HEAD before treating this folder as the final production upload
candidate**; the 2026-12-16
customer artifact is staging-only, and older `.aab`/`.apk` files are
superseded and must not be uploaded). **Store graphics and screenshots are NOT
upload-ready** - see the `[NEEDS: ...]` notes in the tree:

```
client-handover/
├── release-builds/       (binaries are local-only; not in the git clone)
│   ├── 2026-12-17/                                             (current signed partner local build, rebuilt 2026-12-20; folder label historical)
│   │   ├── burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.aab  -> Partner Play upload (production config)
│   │   ├── burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.apk  -> internal POS device testing
│   │   └── README.md                                            (SHA-256 + config of each artifact)
│   ├── 2026-12-16/                                             (previous lane output)
│   │   ├── burgonomics-customer-ANDROID-STAGING-TEST-v1.0.1-code2.aab  -> STAGING TEST ONLY — do NOT upload to Play
│   │   ├── burgonomics-customer-ANDROID-STAGING-TEST-v1.0.1-code2.apk  -> staging internal testing only
│   │   ├── burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code2.aab  -> superseded by code3 (do not upload)
│   │   ├── burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code2.apk  -> superseded by code3
│   │   └── README.md                                            (SHA-256 + config of each artifact)
│   └── (older files here are superseded; keep for history only)
├── store-assets/                                              (PLACEHOLDER art only)
│   ├── customer-icon-512x512.png         -> placeholder, NOT an upload-ready Play icon
│   ├── partner-icon-512x512.png          -> placeholder (byte-identical to the customer icon)
│   ├── customer-feature-graphic-1024x500.png -> placeholder
│   └── partner-feature-graphic-1024x500.png  -> placeholder
│                                        [NEEDS: owner-approved real Burgonomics brand icons
│                                        + feature graphics before any store upload]
└── screens/                                                   (local-only; not in the git clone)
    ├── 01-customer-app-new/             -> [NEEDS: authenticated re-capture] old guest/login
    │                                       captures; unverified, one shows the retired loyalty chip
    └── 02-partner-app-new/              -> [NEEDS: authenticated re-capture] old captures; several
                                            are identical login screens
```

> **Customer production AAB: [NEEDS: lane build].** The 2026-12-16 customer
> artifact is built with the **staging** web/native config
> (`VITE_APP_ENV=staging`, project `burgonomics-7faa8`, Razorpay test key) because
> no live `VITE_RAZORPAY_KEY_ID` was available; it is for rehearsal only. Build
> the production Customer AAB through `.github/workflows/android-release-aab.yml`
> (`customer-release-aab` artifact) after the live Razorpay key exists, then
> upload that artifact. Partner's `code3` artifact (locally built from
> HEAD `526730c`, rebuilt 2026-12-20; the `2026-12-17/` folder label is
> historical; not a CI lane version bump) is a production build but its source
> `526730c` predates current partner HEAD `6c4d0f7` — rebuild the signed partner
> AAB from current HEAD before treating it as the final upload candidate; it
> supersedes the 2026-12-16 `code2` build.

---

## 🌐 2. Webhook URLs to Register in Partner Portals

Register these URLs in your third-party developer consoles to receive live updates:

| Provider | Portal Setting | Production webhook URL (project `burgonomics-prod`) | Subscribed Events |
| :--- | :--- | :--- | :--- |
| **Petpooja POS** | Webhook / Callback URL | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook` | Order status changes |
| **Petpooja POS** | Stock / 86-ing webhook | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/stockWebhook` | Out-of-Stock (86ing) updates |
| **Petpooja POS** | Menu Sync Endpoint | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/menu-sync` | Menu catalog updates |
| **Razorpay** | Webhook URL | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments/webhook` | `payment.captured`, `payment.failed`, `refund.processed`, `transfer.processed` |
| **Borzo Logistics** | Webhook Callback URL | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/borzo` | Delivery updates — cabinet registration and callback token completed 2026-12-21; route activation still waits for the full rollout (`PETPOOJA_ONLY=true`) |
| **Shadowfax** | Webhook Callback URL | `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/shadowfax` | Rider telemetry — **contract-gated**: requires `SHADOWFAX_CONTRACT_VERIFIED` and vendor confirmation first |

> **Deployment state (2026-12-18):** only the **Petpooja-only `api`** is deployed on
> `burgonomics-prod`, so only the three Petpooja rows can be activated now. The
> Borzo cabinet callback/token registration is already complete (2026-12-21);
> its route activation, plus the Razorpay/Borzo/Shadowfax registrations, is
> gated after the full API rollout and contract confirmation (see the notes above).

> These are the canonical Cloud Functions URLs for the live project
> `burgonomics-prod` (region `asia-south1`). The real `run.app` / Cloud Run host
> behind them is not a stable registration address, and the URL this section
> used to print was the **staging** deployment — never register a `run.app` host
> in a vendor portal. Staging equivalents use
> `https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api` + the same paths.
> Porter is retired as a dispatch partner (§6 of `PRODUCTION_RUNBOOK.md`) and has
> no production webhook row. Route spellings verified against the current
> `functions/src/index.ts` route table.

---

## 🤖 3. Google Play Console Submission Steps

> [!WARNING]
> Turn off TOR / VPN IP rotators before logging into Google Play Console to prevent automated fraud locks.

### Step 3.1: Customer App (`com.burgonomics`)
1. Log into [Google Play Console](https://play.google.com/console).
2. Create App:
   - **App name**: `BURGONOMICS`
   - **Default language**: `English (United States)` or `English (India)`
   - **App or game**: `App`
   - **Free or paid**: `Free`
3. Under **App Content**:
   - **Privacy Policy**: `https://burgonomics.web.app/legal/privacy` (production base reachable, HTTP 200 observed 2026-12-20;
     live legal content still stale as of 2026-12-20, redeploy pending owner `APPLE_TEAM_ID` + live Customer
     Razorpay key/deploy credentials; the staging twin `https://burgonomics-7faa8.web.app/legal/privacy` is
     rehearsal only). See §0; never `burgonomics.com`.
   - **App Access / Reviewer Credentials**: Select "All or some functionality is restricted" and add the
     credentials **only in the Play Console review notes** (never in this file, repository, docs or chat).
     The reviewer phone test number and app UI OTP sign-in are not yet verified — see §0.4:
     - Phone: `<from Play Console review notes only>`
     - OTP: `<fixed code from Play Console review notes only>`
     - Instructions: "Enter the phone number above and tap Continue, then the fixed code above; no SMS is
       sent. Use this note ONLY for the staging rehearsal build: it uses our rehearsal environment, so outlet
       and menu data may be limited. Payments run in the provider's test mode and no money moves. Do NOT use
       this note for a production build."
     - Instructions for the production build: "Enter the phone number above and tap Continue, then the fixed
       code above; no SMS is sent. This build is connected to our production environment; payments use the
       live gateway."
   - **Data Safety**: Consult Section 4 of `STORE_SUBMISSION_GUIDE.md` (Location, Name, Phone, Address, Purchase history collected for order fulfillment).
4. Under **Main Store Listing**:
   - **Short description**: `Order pure-veg burgers from your nearest Burgonomics branch.`
   - **Full description**: Paste full description from Section 3.A of `STORE_SUBMISSION_GUIDE.md`.
   - **App Icon**: `[NEEDS: owner-approved real Burgonomics brand icon (512x512 32-bit PNG for Play, 1024x1024 source)]` The current `client-handover/store-assets/customer-icon-512x512.png` is a generic placeholder (byte-identical to the Partner icon) and is NOT upload-ready.
   - **Feature Graphic**: `[NEEDS: owner-approved real Burgonomics brand feature graphic 1024x500]` The current `client-handover/store-assets/customer-feature-graphic-1024x500.png` is a placeholder, not upload-ready.
   - **Phone Screenshots**: `[NEEDS: authenticated re-capture of the current build (owner/test credentials)]` The existing local PNGs under `client-handover/screens/01-customer-app-new/` are unverified guest/login captures from the 2026-09 sessions (one shows the retired loyalty chip) and must NOT be uploaded. Re-capture after sign-in, then pick at least 4 verified screens.
5. Under **Releases**:
   - Create release in **Production** (or Closed Testing).
   - Upload the **production** Customer AAB from the signed release lane
     (`.github/workflows/android-release-aab.yml`, artifact `customer-release-aab`).
     **[NEEDS: lane build]** — the 2026-12-16 customer artifact is a STAGING test
     build (`client-handover/release-builds/2026-12-16/burgonomics-customer-ANDROID-STAGING-TEST-v1.0.1-code2.aab`)
     and must NOT be uploaded to Play.
   - Review and rollout.

### Step 3.2: Partner POS App (`com.burgonomics.partner`)
1. Create App:
   - **App name**: `Burgonomics Partner`
   - **Default language**: `English (India)`
   - **Category**: `Business`
2. Under **App Content**:
   - **Privacy Policy**: `https://burgonomics-partner-prod.web.app/privacy` (the Partner app's own policy for
     staff/operator accounts and order data visible to operators; the base is reachable 2026-12-20). The
     Customer policy `https://burgonomics.web.app/legal/privacy` is separate and its live content is stale as of
     2026-12-20 pending a redeploy. See §0; never `burgonomics.com`.
   - **Terms/EULA (Partner app)**: shipped inside the Partner app at `/terms` (owner decision 2026-12-16),
     publicly `https://burgonomics-partner-prod.web.app/terms`; legal review is recommended. Confirm the
     store field accepts that URL — do not paste the Customer `/legal/terms` or invent terms text (see §0.4).
   - **App Access / Reviewer Credentials**:
     - Email: `<from Play Console review notes only>`
     - Password: `<from Play Console review notes only>`
     - Instructions: "Internal operations app for store managers. Sign in with the email and password above
       to open the kitchen display, change item availability, and view tickets and reports."
3. Under **Main Store Listing**:
   - **Short description**: `Order console for Burgonomics branches: kitchen tickets, dispatch, refunds.`
   - **Full description**: Paste full description from Section 3.B of `STORE_SUBMISSION_GUIDE.md`.
   - **App Icon**: `[NEEDS: owner-approved real Burgonomics brand icon (512x512 32-bit PNG for Play, 1024x1024 source)]` The current `client-handover/store-assets/partner-icon-512x512.png` is a generic placeholder (byte-identical to the Customer icon) and is NOT upload-ready.
   - **Feature Graphic**: `[NEEDS: owner-approved real Burgonomics brand feature graphic 1024x500]` The current `client-handover/store-assets/partner-feature-graphic-1024x500.png` is a placeholder, not upload-ready.
   - **Phone Screenshots**: `[NEEDS: authenticated re-capture of the current build (owner/test credentials)]` The existing local PNGs under `client-handover/screens/02-partner-app-new/` are unverified 2026-09 captures (several are identical login screens) and must NOT be uploaded. Re-capture after sign-in, then pick verified screens.
4. Under **Releases**:
   - Upload `client-handover/release-builds/2026-12-17/burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.aab`
     (production build, signed, versionCode 3; SHA-256 in that folder's `README.md`) **only after rebuilding it from current partner HEAD `6c4d0f7`** — the 2026-12-20 artifact was built from older source `526730c` and is not the current production upload candidate without that rebuild.
     The older `2026-12-16/...-code2.aab` is superseded - do not upload it.
   - Review and rollout.

---

## 🍎 4. Apple App Store Submission Steps (GitHub Actions)

Neither app requires a local Mac, Xcode installation, or Transporter. Both release workflows run on
GitHub's hosted `macos-26` runner, so these steps work from Windows or Linux in a browser.

> **Cloud macOS status (2026-12-17):** the app repos have the manual `ios-distribution.yml`
> (signed archive/TestFlight) and credential-free `ios-unsigned-ipa.yml` (AltStore/Sideloadly) lanes on
> `macos-26`. `GOOGLE_SERVICE_INFO_PLIST_BASE64`,
> `GOOGLE_SERVICES_JSON_BASE64` and `RELEASE_CERT_SHA256` were populated in both app repos on
> 2026-12-17, and both cloud-macOS unsigned IPA builds succeeded (from the then-current GitHub main;
> the latest local changes were still unpushed as of that date). `MOBILE_PRODUCTION_ENV` placement: the root Android signed lane
> (`.github/workflows/android-release-aab.yml`) uses the root `android-release-customer` /
> `android-release-partner` environments; the partner repo itself stores no such secret; the iOS lanes
> depend on their own repo/environment secrets. **Still missing:
> Apple Developer Program signing material** (`APPLE_TEAM_ID`, `ASC_API_KEY_BASE64`, `ASC_KEY_ID`,
> `ASC_ISSUER_ID`, `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64`): the
> signed lane fails closed without it. The 2026-12-17 note that the latest local app changes still
> had to be pushed is historical — both app repos are now at clean pushed HEADs.

### Step 4.1: Owner configuration (once per app repository)

In both `burgonomics-foundation-core` and `burgonomics-partner`, open **Settings → Secrets and
variables → Actions**:

- [ ] Set the repository variable `IOS_DISTRIBUTION_ENABLED` to exactly `true`.
- [ ] Add these repository secrets:
  - `ASC_API_KEY_BASE64`, `ASC_KEY_ID`, `ASC_ISSUER_ID` — App Store Connect API key credentials.
  - `APPLE_TEAM_ID` — Apple Developer team identifier.
  - `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64` — distribution signing
    certificate and provisioning profile.
  - `MOBILE_PRODUCTION_ENV`, `GOOGLE_SERVICE_INFO_PLIST_BASE64` — production app configuration; the iOS
    lane reads them from this repo's `ios-distribution` environment.
- [ ] On the repository's **Settings → Environments → `ios-distribution`**, configure required reviewers
  manually. The workflow sets `environment: ios-distribution`, but GitHub environment protection rules
  are a repository setting and **cannot be verified from in-repo state**; the workflow only emits a
  warning and does not pretend a human approval happened. This is an owner/GitHub configuration gate, not
  something the checked-in YAML proves.
- [ ] For signed Android release lanes, pin `RELEASE_CERT_SHA256` (64-hex SHA-256 of the upload
  certificate) in each app's Android release environment (`android-release-customer` /
  `android-release-partner` for the root `android-release-aab.yml` lane, and the customer `android-release` environment for its per-app `android-build.yml` lane). The signed lanes verify the produced AAB/APK certificate SHA-256 against this pin before upload and fail closed on a missing, malformed or mismatched pin. The customer per-app lane also requires environment `android-release` and repository variable `ANDROID_RELEASE_ENABLED=true` (approved default-branch runs only).
- [ ] Confirm Play Console App Signing enrollment for the customer app: set secret
  `PLAY_APP_SIGNING_CERT_SHA256` when enrolled, or repository variable
  `PLAY_APP_SIGNING_NOT_ENROLLED=true` when not enrolled (in both the root and customer repos). The
  customer App Links lane fails closed when neither is configured.

**Version bump automation now exists:** both the Android release lanes and the iOS distribution lanes
call the app's `scripts/bump-release-version.mjs` (`android` or `ios`) with optional dispatch inputs
`version_code`, `version_name` and `version_offset`. The candidate is `committed + 1 + offset`, or an
explicit `version_code` that must strictly exceed the committed value; a duplicate/backwards code fails
closed before native config, sync or signing. Marketing name defaults to the committed value unless
`version_name` is supplied.

The distribution job fails closed if required configuration or signing material is missing. It accepts
only a manual dispatch from the repository's default branch. `mac-build.sh` in each app runs
`node scripts/configure-ios-firebase.mjs` after `cap sync ios` and fails closed when the gitignored
`ios/App/App/GoogleService-Info.plist` is absent (supply `GOOGLE_SERVICE_INFO_PLIST_BASE64` or place the
real plist before building).

**AASA / hosting:** publishing a real Apple App Site Association requires `TEAM_ID`/`APPLE_TEAM_ID`.
Use the root manual `.github/workflows/deploy-hosting.yml` lane with production-environment secrets
`FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID`, `MOBILE_PRODUCTION_ENV` and `GOOGLE_SERVICES_JSON_BASE64`;
it builds both publish dirs with `TEAM_ID` set (so `generate-aasa.mjs` emits the real team id), validates
AASA/assetlinks fail-closed, and only then runs `firebase deploy --only hosting` against `burgonomics-prod`.

> `.github/workflows/ios-build.yml` is the simulator-only lane. It intentionally has no distribution or
> signing credentials and cannot produce a TestFlight IPA; use `.github/workflows/ios-distribution.yml`
> for signed IPA creation and optional TestFlight uploads.

### Step 4.2: Customer App (`burgonomics-foundation-core`)

1. Open the repository's **Actions** tab and select **iOS Distribution (approved releases only)**.
2. Click **Run workflow**, choose the default branch, and tick `approve_distribution`.
3. Leave `upload_to_testflight` unticked for an IPA artifact only. Tick it to upload that same IPA to
   App Store Connect TestFlight after the build succeeds.
4. Optional version inputs: leave `version_code`/`version_name`/`version_offset` blank for the
   deterministic committed + 1 bump, or supply an explicit `version_code` strictly greater than committed.
   Duplicate/backwards values fail before signing.
5. Click **Run workflow** and wait for the signed IPA to be exported and attached to the run.

### Step 4.3: Partner App (`burgonomics-partner`)

Repeat Step 4.2 in `burgonomics-partner`. Each repository has its own approval input, enablement
variable, secrets and workflow run.

### Step 4.4: Download the IPA and handle TestFlight processing

- [ ] Open the successful **iOS Distribution (approved releases only)** run and download the IPA from
      **Artifacts**:

| App repository | IPA artifact |
|---|---|
| `burgonomics-foundation-core` | `customer-signed-ios-ipa` |
| `burgonomics-partner` | `partner-signed-ios-ipa` |

Each artifact contains the single exported IPA from `build/ipa/*.ipa` and is retained for 14 days.

- [ ] If `upload_to_testflight` was ticked, the final **Upload to App Store Connect (TestFlight)** step
      uploads exactly that IPA with `xcrun altool --upload-app --type ios`. The API key is written under
      `./private_keys` with `umask 077` and removed by a trap on exit, on success or failure.
- [ ] Apple processes the uploaded build before it is available in TestFlight. Monitor processing in
      App Store Connect, then assign the build to internal or external testers as needed. The workflow
      uploads to TestFlight only; it does **not** submit the app for review or release it.

### Step 4.5: Finish in App Store Connect

1. In [App Store Connect](https://appstoreconnect.apple.com):
   - Fill in Privacy Nutrition Labels from the app-specific tables in Section 4 of
     `STORE_SUBMISSION_GUIDE.md` (Customer and Partner forms are separate).
   - Add Reviewer Credentials **only in App Review Information / review notes** (customer phone number +
     fixed code, partner email + password). Nothing is written in this repository. The customer test
     number and app UI OTP sign-in are not yet verified — see §0.4.
   - For the Partner app, the Terms/EULA copy is shipped in the Partner app at `/terms` (owner
     decision 2026-12-16; legal review recommended), publicly
     `https://burgonomics-partner-prod.web.app/terms`. Do not paste the Customer terms or invent terms
     text; confirm the store field accepts that URL (see §0.4).
   - Manage TestFlight testers and tester access in App Store Connect.
   - Submit for Review manually when the legal items and §0.4 gates are closed and the processed TestFlight
     build is ready. The GitHub Actions workflow does not perform review submission.
