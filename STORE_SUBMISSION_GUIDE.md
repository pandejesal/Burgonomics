# BURGONOMICS — Master Store Submission & Review Package

> **Authoritative submission metadata, compliance declarations, review credentials, and build instructions for Apple App Store & Google Play Store.**

---

## 📱 1. Application Identifiers & Architecture

| Parameter | Customer App | Partner POS & Operations App |
|---|---|---|
| **App Name** | `BURGONOMICS` | `Burgonomics Partner` |
| **Subtitle (iOS)** | `Pure-veg burgers, direct` (24/30) | `Kitchen Display, POS & Ops` (26/30) |
| **Package / Bundle ID** | `com.burgonomics` | `com.burgonomics.partner` |
| **Primary Category** | Food & Drink (Food Delivery) | Business (Operations / POS) |
| **Content Rating** | 4+ (Apple) / Everyone (Google Play) | 4+ (Apple) / Everyone (Google Play) |
| **Default Language** | English (en-US / en-IN) | English (en-US / en-IN) |
| **Support URL** | `https://burgonomics.web.app/legal/grievance` | `https://burgonomics-partner-prod.web.app/support` (Partner support page) |
| **Privacy Policy URL** | `https://burgonomics.web.app/legal/privacy` | `https://burgonomics-partner-prod.web.app/privacy` (Partner staff/operator policy) |
| **Terms of Service URL** | `https://burgonomics.web.app/legal/terms` | `https://burgonomics-partner-prod.web.app/terms` (Partner Terms/EULA; legal review recommended) |
| **Refund & Cancellation URL** | `https://burgonomics.web.app/legal/refund-policy` | `https://burgonomics-partner-prod.web.app/support` (the Partner app has no dedicated refund route; support handles refund/account requests) |

> The Partner policy covers staff/operator accounts and customer order data visible to operators; the Customer
> policy and Terms are separate documents and are not a substitute for the Partner ones. The Partner
> routes (`/privacy`, `/terms`, `/support`) are served by the Partner app on
> `https://burgonomics-partner-prod.web.app` (verified reachable 2026-12-20).

**Actual shipping paths today:** the Customer app ships static legal HTML at
`burgonomics-foundation-core/public/legal/<slug>/index.html` and publishes it at `/legal/<slug>` on its
own Firebase Hosting target. The production hosting base is `https://burgonomics.web.app` (project
`burgonomics-prod`, hosting target `burgonomics-app` → site `burgonomics`; base reachable, HTTP 200
observed 2026-12-20), e.g. `https://burgonomics.web.app/legal/privacy`. **However, the live legal
CONTENT is not verified: as of 2026-12-20 the production legal pages still serve the pre-2026-12-19
stale build (`privacy@`/`nodal@`/Data Protection Officer/`[TO BE SUPPLIED]` copy; `/legal/delete-account`
returns the SPA shell)** and must be redeployed before any legal URL is treated as live. The redeploy is
blocked on owner-supplied real `APPLE_TEAM_ID` and the live Customer Razorpay key/deploy credentials.
The staging twin stays `https://burgonomics-7faa8.web.app/legal/<slug>` for rehearsal only: never paste
the staging `burgonomics-7faa8.web.app` host into a production store form. AASA `TEAM_ID` publication
is a separate deploy item and still needs the production `APPLE_TEAM_ID` secret.

> **`burgonomics.com` remains out of scope and unattached.** It is not the legal-docs host for this wave
> (`burgonomics.com` is not attached to Firebase; its old site is a separate unattached marketing MPA), so
> no store field points at it. Use the Customer-app hosting `/legal/<slug>` paths above. While
> `burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md` lists a release-blocking fact open (currently the
> per-outlet FSSAI licence; the file reports 2 unverified facts, **1 release-blocking**), **neither app
> may be submitted** — see `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0. The one open blocking
> owner item is the per-outlet FSSAI licence (the source constant still holds the
> mask `1072XXXXXXXXXX`; it is not rendered on customer pages). The privacy/grievance/nodal contact is the temporary
> monitored `tech@burgonomics.com` address (owner instruction 2026-12-28, Aditya Dave; supersedes the
> 2026-12-16 `support@burgonomics.com` placeholder because that mailbox does not exist yet); dedicated
> support@/`privacy@`/`nodal@` mailboxes are not printed, and the operational note is to keep tech@
> monitored and create those mailboxes later. CIN is resolved (partnership firm, no CIN applies) and
> a named Grievance Officer/phone is not required (owner decision 2026-12-10).

---

## 🔐 2. App Reviewer Demo Credentials (Mandatory for Store Approval)

> [!WARNING]
> **No reviewer phone number, fixed code or password is written in this repository.** The reviewer test
> phone number and fixed code must live **only in the App Store Connect / Google Play Console review
> notes** at submission time (never in this repo, docs, tickets, chat or commits). Partner reviewer email
> and password likewise are entered only in the store review notes; never paste credentials here.

### Customer App Reviewer Login — current state

Read from the live Firebase Auth config on 20 November 2026 (names and counts only) and refreshed on
2026-12-17 via the Identity Platform Admin API:

| Project | Phone sign-in | Test phone numbers | Authorized domains |
|---|---|---|---|
| Staging `burgonomics-7faa8` | enabled | **2** | 3 (`localhost`, `burgonomics-7faa8.firebaseapp.com`, `burgonomics-7faa8.web.app`) |
| Production `burgonomics-prod` | enabled | **1** (configured 2026-12-17) | 4 (the production hosts) |

**Reviewer phone test number / API sign-in: configured and verified at API level on 2026-12-17. App UI
OTP sign-in on physical Android and iOS is still NOT verified — this remains a blocking pre-submission
item.** The production project now has one test phone number configured, and a production Identity
Toolkit `sendVerificationCode` + `signInWithPhoneNumber` call with that number and its fixed code
succeeded on 2026-12-17 (test Auth user created, no SMS sent). An API-level check still does not prove
the app UI: the app's own UI OTP flow has not been verified on a physical Android or iOS device (the
emulator previously hit a reCAPTCHA timeout). Do not claim OTP reviewer sign-in works in either store
until it is verified end-to-end on a physical device against the production build; never print the test
number or fixed code in this repository or docs.

**All of these must be true before either store is submitted:**
1. Production has the test phone number configured (done 2026-12-17) and sign-in through the app's own UI
   is verified on physical Android and iOS (still pending).
2. That number and its fixed code are written **only in the App Store Connect / Play Console review
   notes** at submission time — never in this repository or any doc.
3. The reviewer note below has its two blanks filled from those review notes at submission time.

**Reviewer note to paste (fill the two blanks from the review notes — never store them in the repo):**
> "Enter phone number `<from store review notes only>` and tap Continue. When the code screen appears, enter
> `<fixed code from store review notes only>`. No SMS is sent to this number; the code is fixed for review.
> Use this note ONLY for the staging rehearsal build: it is connected to our rehearsal environment, so outlet
> and menu data may be limited. You can browse the menu, build a cart and reach checkout; payments run in the
> payment provider's test mode and no money moves. Do NOT use this note for a production build."
>
> "Production build variant: 'Enter phone number `<from store review notes only>` and tap Continue, then enter
> `<fixed code from store review notes only>`. No SMS is sent. This build is connected to our production
> environment; outlet and menu data are live and payments use the live gateway.'"

Do **not** claim a pre-selected sandbox address, a demo branch called "Ahmedabad Central", or an instant
sandbox payment: none of those exist in the app.

### Partner App Reviewer Login — current state

- **Authentication Method**: Email & Password, role `branch_owner`.
- **Email, password and assigned branch**: entered only in the store review notes at submission time,
  never in this repository or docs.
- **Not verified:** no successful sign-in with a `reviewer@...` account is recorded anywhere, so the account's
  existence must be confirmed by an Auth user lookup before submission. Do not describe it as working until
  that check is done.
- **Reviewer note to paste:**
  > "Burgonomics Partner is an internal operations app for authorised franchise store managers and kitchen
  > staff. Sign in with the email and password provided in App Review Information. The account is a branch
  > owner, so you can open the kitchen display, change item availability, and view tickets and reports."

---

## 📝 3. Store Listing Metadata & Copy

### A. Customer App (`BURGONOMICS`)

> Copy below matches `STORE_LISTINGS_DRAFT.md` §1 and the owner's 2026-11-20
> decisions: offers yes, **loyalty/coins/tiers/points retired (no)**, prepaid online for
> delivery with cash only at the counter for takeaway/dine-in, iPhone in scope.
> Do not reintroduce a removed claim without re-reading §7 of
> `STORE_LISTINGS_DRAFT.md`.

- **Title (both stores - 30 chars max)**: `Burgonomics` (11/30)
- **Subtitle (App Store - 30 chars max)**: `Pure-veg burgers, direct` (24/30)
- **Short Description (Google Play - 80 chars max)**:
  `Order pure-veg burgers from your nearest Burgonomics branch.` (60/80)
- **Promotional Text (App Store - 170 chars max)**:
  `Order from your nearest Burgonomics branch — pure-veg burgers, coupons, delivery or pickup, and online or counter payment.` (122/170)
- **Keywords (App Store - 100 chars max, comma-separated)**:
  `burger,food,delivery,takeaway,pure veg,menu,order,track,coupon,offer` (68/100)
- **Full Description (Google Play & App Store)**:
  ```markdown
  Burgonomics is the official ordering app for Burgonomics — a 100% pure
  vegetarian kitchen. Order from your nearest branch, pay online, and
  follow your order's status from the kitchen to your door.

  WHAT YOU CAN DO
  • Browse each branch's live menu and add items to your cart
  • Apply an available coupon or offer at checkout
  • Choose delivery, takeaway, or dine-in
  • Pay online for delivery; pay cash at the counter for takeaway and dine-in
  • Track your order's status as the kitchen and the rider update it
  • Save addresses and reorder what you had last time
  • Reach the store or our support team from the order screen

  PAYING
  Delivery orders are prepaid through Razorpay's secure checkout. Takeaway
  and dine-in orders can be paid in cash at the counter. Delivery is free on
  food orders of Rs.300 or more; below that the checkout shows the courier
  quote. Prices are in Indian Rupees; 5% GST (CGST 2.5% + SGST 2.5%) is added
  at checkout on food and packaging, not on delivery.

  CANCELLATIONS AND REFUNDS
  You can cancel from the app while your order is being prepared or earlier,
  and before a rider is assigned. Online payments are refunded to the method
  you paid with. The full policy is at the URL in the app's Privacy & Legal
  screens and in the store listing's policy fields.

  Questions? Use Help & Support inside the app.
  ```

---

### B. Partner App (`Burgonomics Partner`)
- **Title (both stores - 30 chars max)**: `Burgonomics Partner` (19/30)
- **Short Description (Google Play - 80 chars max)**:
  `Order console for Burgonomics branches: kitchen tickets, dispatch, refunds.` (75/80)
- **Promotional Text (App Store - 170 chars max)**:
  `The operations console Burgonomics branches run the day on: live kitchen tickets, dispatch, refunds and customer support.` (121/170)
- **Keywords (App Store - 100 chars max, comma-separated)**:
  `pos,kds,kitchen display,order management,kot,burgonomics,branch operations` (74/100)
- **Full Description (Google Play & App Store)**:
  ```markdown
  Burgonomics Partner is the operations console our branches run the day on.
  It is for Burgonomics staff, not for customers.

  WHAT IT DOES
  • Live kitchen tickets (KDS) for orders placed in the customer app
  • Accept, prepare and complete an order, with the customer seeing the same status
  • Mark an item out of stock for the branch
  • Send a delivery to a courier integration or assign an in-house rider
  • Review and approve refunds for cancelled paid orders
  • Manage offers and combos for the branch
  • Ticket queue for customer issues, with escalation

  Access requires a Burgonomics staff account. Sign-in is role-based: branch,
  regional, support and brand-owner scopes see different screens.
  ```

- **Terms/EULA (Partner app) — shipped in the Partner app `/terms` route** (owner
  decision 2026-12-16), publicly `https://burgonomics-partner-prod.web.app/terms`. Legal review is
  recommended before submission. Do not paste the Customer
  `/legal/terms` as Partner terms or invent terms text; confirm the store's terms field
  accepts that URL.

---

## 🛡️ 4. Google Play Data Safety & Apple Privacy Questionnaire

> **Both apps have separate forms.** Fill the Customer-app form from the Customer tables and the
> Partner-app form from the Partner tables below. Do not copy customer rows into the Partner form or
> vice versa.

### Google Play Data Safety Form Responses — Customer app (`com.burgonomics`)
> **Corrected 2026-10-08** after code-ground-truth audit (Phase 3 SME): dropped phantom Crashlytics row (no such SDK installed), widened shared parties to actual processors, declared email + DOB/gender (previously undeclared), fixed non-ephemeral identifiers. **Refreshed 2026-11-30 (H5):** the partner app's `firebase-analytics` dependency was removed and its manifest strips the advertising/attribution permissions; no analytics events are logged in either app, so the "no analytics" answer is now literally true. Customer-app listing only — see the separate Partner-app form below.

| Data Type | Collected? | Shared? | Purpose | Ephemeral / Optional? |
|---|---|---|---|---|
| **Approximate Location** | Yes | Yes (courier: Borzo/Shadowfax) | Delivery address detection & nearest branch routing | Optional (user can enter a manual address; the permission is never required) |
| **Precise Location** | Yes | Yes (courier: Borzo/Shadowfax) | Pinpoint doorstep delivery drop-off | Optional (User can enter manual address) |
| **Name** | Yes | Yes (Petpooja POS + couriers, in order payload only) | Account profile & order receipts | Required |
| **Email** | Yes | No | Account profile (customer) | Optional |
| **Phone Number** | Yes | Yes (courier rider + Petpooja order payload) | Phone OTP login & order contact | Required |
| **Address** | Yes | Yes (couriers + Petpooja order payload) | Delivery fulfillment | Required for delivery |
| **Purchase History** | Yes | No | Order history, receipts & support | Required |
| **Photos & Videos** | Yes | No | Support ticket attachments (up to 3) | Optional |
| **Date of Birth, Gender** | Yes | No | Account profile (user-entered) | Optional |
| **Device / App Identifiers** | Yes | No | FCM push routing + Google App Check (Play Integrity) fraud prevention | Persistent while signed in (NOT ephemeral) |
| **Payment identifiers** | Yes | Yes (Razorpay — processed in hosted checkout) | Order/payment reconciliation (no card/UPI data stored) | Required |

- **Crash Logs / Analytics**: **NOT collected** — neither app ships Crashlytics, an analytics SDK, or any analytics event logging. Verified in both `package.json` files and both `android/app/build.gradle` files; the partner app's `firebase-analytics` dependency was removed 2026-11-30. Do not declare on either form.
- **Partner release APK permissions (2026-11-30)**: `INTERNET`, `ACCESS_NETWORK_STATE`, `VIBRATE`, `POST_NOTIFICATIONS`, `C2DM.RECEIVE` and the app's own dynamic-receiver permission only. `AD_ID`, `ACCESS_ADSERVICES_*` and `BIND_GET_INSTALL_REFERRER_SERVICE` are absent (stripped in `burgonomics-partner/android/app/src/main/AndroidManifest.xml`). There is no advertising or install-attribution collection to declare.
- **Data Encryption in Transit**: Yes (HTTPS / TLS).
- **Account Deletion Mechanism (Customer)**: In-app **Profile → Settings → Delete Account** exists. A
  public web deletion page now ships at `/legal/delete-account` (generated into
  `public/legal/delete-account/index.html` by `render-legal-html.ts`, linked from `/legal/`); staging URL
  is `https://burgonomics-7faa8.web.app/legal/delete-account`. Confirm the production URL returns 200
  after `deploy-hosting` and enter it in the Google Play Console account-deletion web request URL field;
  do not use the staging URL in a production form.
- **Third-party processors (privacy-page parity)**: Google/Firebase, Razorpay, Petpooja, Borzo, Shadowfax.
- **Location permission is optional for both location rows**: the Android manifest declares coarse and
  fine location and the iOS Info.plist declares When-In-Use only, but typing an address works without
  any grant, so neither row is Required.

### Google Play Data Safety Form Responses — Partner app (`com.burgonomics.partner`)

Ground truth for processing: the Partner app is an internal staff operations console. It signs staff in
with Firebase Auth email/password and processes customer order/contact/delivery data received from the
backend to run the kitchen display, dispatch, refunds and support tickets. It has no
analytics/advertising/crash-reporting SDK and does not collect Photos, customer marketing profiles or
advertising identifiers.

| Data Type | Collected / processed? | Shared? | Purpose | Notes |
|---|---|---|---|---|
| **Email address** | Yes | No (processors: Google Firebase Auth/hosting only) | Staff account sign-in & account administration | Required for staff accounts |
| **Name** | Yes | Yes (backend/order payload only where shown on orders) | Staff account profile; customer name shown on orders/tickets for fulfilment | Required |
| **User ID / account identifiers** | Yes | No (Firebase processors) | Staff authentication, RBAC roles & audit attribution | Persistent while account exists |
| **Phone number** | Yes (customer order contact shown to staff) | Yes (as part of order processing/POS or courier only where needed) | Customer order contact / hand-over support | Staff do not register a customer profile; this is order data |
| **Physical address** | Yes (customer delivery address shown to staff) | Yes (courier/POS only as part of order fulfilment) | Delivery operations and dispatch | Order/delivery fulfilment |
| **Precise / approximate location** | No (the app has no location API; customer drop-off coordinates are backend order data already covered by the Physical address and Purchase history rows) | No | — | No device location is read or tracked |
| **Purchase / order history** | Yes (customer order history, items, payment references) | No (processors: Firebase backend; payment references from Razorpay) | Kitchen tickets, order operations, refunds and support | Order operations data |
| **Customer support messages** | Yes | No (processors: Firebase backend) | Support/ticket queue and escalation | Ticket content |
| **Device / app identifiers** | Yes | No | FCM push notification routing (KDS/new-order alerts) + Firebase App Check (Play Integrity) | Persistent while signed in (NOT ephemeral); no advertising ID |

- **Crash Logs / Analytics**: **NOT collected** on the Partner form either — no Crashlytics, analytics
  SDK or analytics event logging ships (`firebase-analytics` removed 2026-11-30). Do not declare
  Diagnostics/Analytics.
- **Advertising / install attribution**: none. `AD_ID`, `ACCESS_ADSERVICES_*` and
  `BIND_GET_INSTALL_REFERRER_SERVICE` are absent from the Partner release manifest; no ads or
  install-attribution collection to declare.
- **Photos / Videos**: **NOT collected by the Partner app** — it does not upload support photos (that is
  a Customer-app support-ticket feature). Do not add Photos & Videos to the Partner form.
- **Data Encryption in Transit**: Yes (HTTPS / TLS).
- **Account Deletion (Partner)**: in-app **Settings → Danger zone → Delete my account…** re-authenticates
  with the account password and calls the server deletion endpoint. The public
  `/legal/delete-account` page includes the Burgonomics Partner staff-account deletion steps and email
  channel; enter the live production URL after the legal-content redeploy (not yet verified) in the
  Partner Play Console account-deletion web request URL field.
- **Third-party processors**: Google/Firebase, Razorpay (payment references/refunds), and the
  POS/courier only as part of order processing. No advertising, analytics or tracking processors.

---

### Apple App Privacy Nutrition Labels — Customer app (`com.burgonomics`)

Ground truth: `burgonomics-foundation-core/ios/App/App/PrivacyInfo.xcprivacy`.
`NSPrivacyTracking` is false and `NSPrivacyTrackingDomains` is empty. The manifest
declares exactly eleven data types; every one is linked to the user, not used for
tracking, and has purpose App Functionality:

| Privacy label | Manifest data type |
|---|---|
| Identifiers — Device ID | `NSPrivacyCollectedDataTypeDeviceID` |
| Identifiers — User ID | `NSPrivacyCollectedDataTypeUserID` |
| Contact Info — Customer Support | `NSPrivacyCollectedDataTypeCustomerSupport` |
| Contact Info — Email Address | `NSPrivacyCollectedDataTypeEmailAddress` |
| Contact Info — Name | `NSPrivacyCollectedDataTypeName` |
| Contact Info — Phone Number | `NSPrivacyCollectedDataTypePhoneNumber` |
| Contact Info — Physical Address | `NSPrivacyCollectedDataTypePhysicalAddress` |
| Location — Precise Location (optional) | `NSPrivacyCollectedDataTypePreciseLocation` |
| Purchases — Purchase History | `NSPrivacyCollectedDataTypePurchaseHistory` |
| Photos or Videos | `NSPrivacyCollectedDataTypePhotosorVideos` |
| Other Data Types — optional date of birth and gender entered in Edit Profile | `NSPrivacyCollectedDataTypeOtherDataTypes` |

- **Data Used to Track You**: **None** — no advertising, analytics or tracking SDKs ship.
- **Not declared**: Coarse Location, Diagnostics/crash reports and Financial Info
  (payments run in Razorpay's hosted checkout; no card/UPI data is stored). Do not
  add these to the form.
- `NSCameraUsageDescription` is present for the support-ticket photo upload;
  `NSPhotoLibraryUsageDescription` is deliberately absent.
- `[NEEDS: whoever holds the Apple account confirms these labels before submission]`

---

### Apple App Privacy Nutrition Labels — Partner app (`com.burgonomics.partner`)

Ground truth: `burgonomics-partner/ios/App/App/PrivacyInfo.xcprivacy`.
`NSPrivacyTracking` is false and `NSPrivacyTrackingDomains` is empty. The manifest
declares exactly eight collected data types; every one is linked to the account/user,
not used for tracking, and has purpose App Functionality. The only required-reason API
declared is `NSPrivacyAccessedAPICategoryUserDefaults` with reason `CA92.1` (Capacitor
Preferences; no App Group entitlement).

| Privacy label | Manifest data type |
|---|---|
| Contact Info — Customer Support | `NSPrivacyCollectedDataTypeCustomerSupport` |
| Contact Info — Email Address | `NSPrivacyCollectedDataTypeEmailAddress` |
| Contact Info — Name | `NSPrivacyCollectedDataTypeName` |
| Contact Info — Phone Number | `NSPrivacyCollectedDataTypePhoneNumber` |
| Identifiers — User ID | `NSPrivacyCollectedDataTypeUserID` |
| Identifiers — Device ID | `NSPrivacyCollectedDataTypeDeviceID` |
| Contact Info — Physical Address (customer delivery address shown for operations) | `NSPrivacyCollectedDataTypePhysicalAddress` |
| Purchases — Purchase History (order history and payment references) | `NSPrivacyCollectedDataTypePurchaseHistory` |

- **No analytics, ads or tracking:** `NSPrivacyTracking` is false, tracking domains are
  empty, and no analytics/ad SDK is bundled (`firebase-analytics` removed 2026-11-30).
  Data Used to Track You: **None**.
- **Not declared for Partner:** Photos or Videos (support-ticket photo upload is
  Customer-only), Other Data Types (optional DOB/gender is Customer-only), Precise and
  Coarse Location (the app has no location API; order coordinates are backend order
  data already covered by Physical Address), Diagnostics/crash reports and Financial
  Info (payments stay in Razorpay's hosted checkout; no card/UPI data stored). Do not
  add these to the Partner form.
- **What the types cover in the Partner app:** staff account email, name and UID
  (Firebase Auth/RBAC); customer order/contact/delivery data processed for operations
  (address, order/phone identity, order history/payment references, support messages)
  shown to authorised staff and sent to fulfilment processors.
- `[NEEDS: whoever holds the Apple account confirms these labels before submission]`

---

## 📦 5. Native Release Compilation & Build Commands

> **Release lane reality (current):** signed Android and iOS lanes use deterministic version bump
> automation (`scripts/bump-release-version.mjs`), require a pinned upload certificate for Android, and
> fail closed on missing production/native configuration. Do not hand-bump `version.properties` or
> `project.pbxproj` for a lane build; the dispatch inputs below drive the bump.

### Step 1: Android Release App Bundle (`.aab`) Compilation (Windows / Mac)

**Preferred signed CI lanes:** dispatch the root `.github/workflows/android-release-aab.yml` (manual,
choose `customer`, `partner` or `both`) or each app repo's manual Android release lane. These lanes:
- accept optional dispatch inputs `version_code`, `version_name` and `version_offset` and call the app's
  `scripts/bump-release-version.mjs android` (candidate = `committed + 1 + offset`, or an explicit
  `version_code` that must strictly exceed committed; duplicate/backwards codes fail before signing);
- require the app's production secrets (`MOBILE_PRODUCTION_ENV`, `GOOGLE_SERVICES_JSON_BASE64`) and
  release keystore secrets (`RELEASE_KEYSTORE_BASE64`, `RELEASE_STORE_PASSWORD`,
  `RELEASE_KEY_PASSWORD`, `RELEASE_KEY_ALIAS`) - no debug/unsigned fallback; the customer repo
  `android-build.yml` lane additionally requires the `android-release` environment (required reviewers,
  default branch only) and repository variable `ANDROID_RELEASE_ENABLED=true`;
- require `RELEASE_CERT_SHA256` (64-hex SHA-256 of the upload certificate) pinned in the release
  environment and **verify the produced AAB/APK certificate SHA-256 against it** before upload; a
  missing, malformed or mismatched pin fails closed. Root lane environments are
  `android-release-customer` and `android-release-partner`.
- for the customer App Links check, require either `PLAY_APP_SIGNING_CERT_SHA256` (64-hex Play
  App Signing certificate fingerprint when enrolled) or the explicit repository variable
  `PLAY_APP_SIGNING_NOT_ENROLLED=true` when NOT enrolled; neither configured fails closed.

Local equivalent (for diagnosis only; production-signed artifacts should come from the pinned lane):
```bash
# 1. Build Customer App
cd burgonomics-foundation-core
npm run cap:sync:android

# Open in Android Studio or compile via CLI:
cd android
./gradlew bundleRelease

# 2. Build Partner App
cd ../../burgonomics-partner
npm run cap:sync:android

cd android
./gradlew bundleRelease
```
*Outputs located at: `android/app/build/outputs/bundle/release/app-release.aab`*

---

### Step 2: iOS Distribution Archive (`.ipa`) - GitHub Actions, no Mac required

Both apps archive and export the signed IPA on GitHub's `macos-26` runner. No
local Mac, Xcode or Transporter is needed.

1. In the app repository, open **Actions -> iOS Distribution (approved releases
   only) -> Run workflow**.
2. Tick `approve_distribution`; tick `upload_to_testflight` to send the same IPA
   to App Store Connect (TestFlight). The upload does not submit for review.
3. Optional dispatch inputs `version_code` (`CURRENT_PROJECT_VERSION`),
   `version_name` (`MARKETING_VERSION`, X.Y.Z) and `version_offset` feed
   `scripts/bump-release-version.mjs ios`: blank means `committed + 1 + offset`;
   an explicit code must strictly exceed committed; duplicate/backwards fails
   before signing.
4. Download the `customer-signed-ios-ipa` / `partner-signed-ios-ipa` artifact
   (14-day retention).
5. If uploaded, Apple processes the build before it appears in TestFlight.

Prerequisites: repo variable `IOS_DISTRIBUTION_ENABLED=true`, the secrets listed in
`client-handover/STORE_SUBMISSION_CHECKLIST.md` section 4.1, and **manual GitHub environment
configuration**: the workflow targets `environment: ios-distribution`, but required reviewers are a
GitHub repository setting and **cannot be verified in-repo** (the lane only emits a warning). The owner
must configure required reviewers on that environment in each repo before treating the approval gate as
real. The simulator lane (`.github/workflows/ios-build.yml`) is credential-free and cannot produce a
signed IPA.

**Local iOS script:** `mac-build.sh` in both apps runs `npx cap sync ios`, then
`node scripts/configure-ios-firebase.mjs` (Customer also runs `node scripts/patch-ios-spm.js`).
`configure-ios-firebase.mjs` **fails closed** when the gitignored
`ios/App/App/GoogleService-Info.plist` is absent unless `GOOGLE_SERVICE_INFO_PLIST_BASE64` is supplied.
The CI distribution lane runs `configure-ios-firebase.mjs` too.

**AASA / hosting:** `public/.well-known/apple-app-site-association` needs the real Apple team id.
Use the root manual `.github/workflows/deploy-hosting.yml` lane with production-environment secrets
`FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID`, `MOBILE_PRODUCTION_ENV` and
`GOOGLE_SERVICES_JSON_BASE64`: it builds both publish dirs with `TEAM_ID` set (from `APPLE_TEAM_ID`) so
`generate-aasa.mjs` emits the real team id, validates AASA/assetlinks fail-closed, and deploys hosting
only to `burgonomics-prod`.

---

## 🚀 6. 15-Day Submission Checklist & Sign-Off

- [x] iOS Native projects generated for both Customer and Partner apps.
- [ ] **Customer reviewer phone test number configured 2026-12-17 and API-level sign-in verified;
  app UI OTP sign-in on physical Android/iOS is NOT verified (blocker).** Production has one test phone
  number configured; an API-level Identity Toolkit sign-in with the fixed code succeeded on 2026-12-17.
  API-level sign-in does not verify the app UI, and physical Android + iOS UI OTP verification is still
  missing. Test number + fixed code live only in the App Store Connect / Play review notes — never in
  this repo. See §2 and checklist §0.4.
- [ ] **Partner app Terms/EULA — shipped in the Partner app `/terms` route (owner
  decision 2026-12-16), publicly `https://burgonomics-partner-prod.web.app/terms`; internal consistency
  review completed 2026-12-17, independent lawyer review
  recommended.** Do not invent terms text or reuse Customer terms without owner decision, and confirm the
  store field accepts that URL.
- [ ] **Play account-deletion web URL — page shipped in source; live production URL pending legal-content redeploy.** `/legal/delete-account`
  is generated for Customer and Partner staff accounts. The production base is
  `https://burgonomics.web.app` (reachable, HTTP 200 observed 2026-12-20), so the URL to enter on both Play Data Safety
  forms is `https://burgonomics.web.app/legal/delete-account` **only once that exact page serves the static deletion page (not the SPA shell) after the legal-content redeploy**
  (staging twin: `https://burgonomics-7faa8.web.app/legal/delete-account`). The redeploy is blocked on owner-supplied
  `APPLE_TEAM_ID` and live Customer Razorpay key/deploy credentials.
- [ ] **Production hosting base / legal-content redeploy** — the base is
  `https://burgonomics.web.app` (project `burgonomics-prod`, target `burgonomics-app`, site
  `burgonomics`; reachable, HTTP 200 observed 2026-12-20), e.g.
  `https://burgonomics.web.app/legal/privacy`. The live legal content is still the pre-2026-12-19
  stale build as of 2026-12-20 and is **not verified**; redeploy is pending the owner's real
  `APPLE_TEAM_ID` and live Customer Razorpay key/deploy credentials. Staging stays
  `https://burgonomics-7faa8.web.app/legal/<slug>` for rehearsal only. AASA `TEAM_ID` publication
  remains a separate deploy item.
- [ ] **[NEEDS: owner-approved real Burgonomics brand icons (512x512 RGBA for Play, 1024x1024 source artwork) + feature graphics (1024x500)]** The PNGs currently in `client-handover/store-assets/` are generic placeholders (the Customer and Partner 512/1024 icons are byte-identical), not upload-ready.
- [ ] **Data Safety / Privacy labels confirmed separately per app.** Customer and Partner tables in §4 are
  separate; account holder confirmations still pending.
- [x] GitHub Actions iOS distribution workflow configured and statically validated (signed IPA + optional TestFlight); the simulator lane is credential-free. Note: `ios-distribution` environment required reviewers are a manual GitHub setting not verifiable in-repo; Android signed lanes pin and verify `RELEASE_CERT_SHA256`.
- [x] **Cloud macOS production secrets populated (2026-12-17):** `GOOGLE_SERVICE_INFO_PLIST_BASE64`, `GOOGLE_SERVICES_JSON_BASE64`, `RELEASE_CERT_SHA256` set in both app repos; unsigned macOS-26 workflow smoke-tested successfully for both apps. `MOBILE_PRODUCTION_ENV` placement: the root Android signed lane (`.github/workflows/android-release-aab.yml`) uses the root `android-release-customer` / `android-release-partner` environments; the partner repo itself stores no such secret; the iOS lanes depend on their own repo/environment secrets. Still missing Apple Developer Program secrets (`APPLE_TEAM_ID`, `ASC_API_KEY_BASE64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64`) and `IOS_DISTRIBUTION_ENABLED=true` before a signed IPA can be produced. Both app repos are at clean pushed HEADs (checked 2026-12-20), so no app-code push is outstanding.

---

## 🔨 7. Phase 1 Execution Log — Identity & Signing (2026-10-07)

> Owner: store-submission readiness agent. **STATUS: GATE PASSED.** UI files untouched (domain split).

### 7.1 Bundle-ID rename → `com.burgonomics.*`
- **Customer app**: `com.glassdoorsstudio.burgonomics` → **`com.burgonomics`**
- **Partner app**: `com.glassdoorsstudio.burgonomics.partner` → **`com.burgonomics.partner`**
- 22 source files edited across both apps: `capacitor.config.ts`, `android/app/build.gradle` (namespace + applicationId), `proguard-rules.pro`, `res/values/strings.xml`, `google-services.json`, `project.pbxproj`, `Info.plist`, `capacitor.config.json`, `apple-app-site-association` (source + iOS/Android asset copies), `assetlinks.json`, `README.md`, `scripts/smoke.{sh,mjs}`
- `MainActivity.java` package declarations rewritten **and files moved** to `com/burgonomics/...`; old `com/glassdoorsstudio/...` package directories removed
- `GLASSDOORS.` team placeholder in AASA → `TEAMID.` (real Team ID pending Apple enrollment)
- `src/` + `tests/` confirmed **zero** old-ID occurrences (no UI/zone files touched — reported, not edited)
- Old IDs remain only in regenerated artifacts (`android/**/build/`, stale `dist/`) — refreshed by the verified builds below

### 7.2 Android signing (both apps)
- Old `release.keystore` passwords **unrecoverable** (repo holds no password; 6 candidates rejected) → archived as `android/release.keystore.old-20261007` (never deleted)
- Fresh keystores generated: RSA-2048, SHA384, validity 10000 days, alias `burgonomics`, CN=Burgonomics (no third-party names)
- Passwords live in `android/key.properties` (**gitignored** in both repos — `.gitignore += key.properties`)
- `signingConfigs.release` rewritten with precedence: **CI env vars → `android/key.properties` → debug fallback** (previously: env-only, silently debug-signed locally)

### 7.3 GitHub Actions secrets (5 × 2 repos, verified listed)
`RELEASE_KEYSTORE_BASE64`, `RELEASE_STORE_PASSWORD`, `RELEASE_KEY_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_STORE_FILE`
- `pandejesal/Burgonomics-Partner` ✅ · `pandejesal/Burgonomics-App` ✅

### 7.4 Verification (all green)
| Check | Partner | Customer |
|---|---|---|
| `npm run typecheck` / `npx tsc --noEmit` | ✅ RC=0 | ✅ RC=0 |
| `npm run build` (vite) | ✅ RC=0 (58s) | ✅ RC=0 (79s) |
| `gradlew assembleDebug` | ✅ BUILD SUCCESSFUL | ✅ BUILD SUCCESSFUL |
| Packaged `applicationId` | `com.burgonomics.partner` ✅ | `com.burgonomics` ✅ |
| Old-ID sweep (source, `-uu`) | ✅ clean | ✅ clean |

### 7.5 Carried to Phase 2
- Register **new** Android apps in Firebase project `burgonomics-7faa8` (`com.burgonomics`, `com.burgonomics.partner`) and re-download `google-services.json` — current files were re-keyed locally; FCM/App Check need server-side registration ✅ *(done in Phase 2, §8.3)*
- iOS bundle IDs renamed in `project.pbxproj`/`Info.plist`; Apple Team ID + signing certs blocked on developer-account registration (Phase 0)

## 🔌 8. Phase 2 Execution Log — Integrations & Secrets (2026-10-07)

> Owner: store-submission readiness agent. **STATUS: CODE+GATES GREEN — E2E PROOF PENDING on user credentials.** UI files untouched (domain split). Workflow: ANALYZE → SME ×3 (secrets / client-flags+mapping / E2E-path) → COLLATE → CODE → QA_REVIEW (APPROVED ×2) → TEST (PASS ×2).

### 8.1 Secrets & server env (`functions/.env`, gitignored)
- **`OTP_HMAC_SECRET` generated** — fresh 32-byte CSPRNG, 64-char lowercase hex, byte-level splice (file line-ending profile preserved). Unblocks OTP verify + payment `deliveryOtpHash` (was fail-closed HTTP 500).
- **`BURGONOMICS_ENV` stays `dev`** — production boot asserts ~7 required secrets (`config/env.ts:125-135`); flip to `production` only after §8.6 blockers are filled.
- **BLOCKED on user input (still empty):**
  | Key | Consequence while empty |
  |---|---|
  | `PETPOOJA_APP_KEY` / `PETPOOJA_APP_SECRET` / `PETPOOJA_ACCESS_TOKEN` | save_order 401 — E2E proof impossible (lines carry `# TODO: Get from Petpooja panel (sandbox)` — the trio was never pasted; sandbox *login* + mapping code `31z58ciw0h` ARE present) |
  | `RAZORPAY_WEBHOOK_SECRET` | webhook 401 deny — payments fail closed |
  | `PORTER_API_KEY` (+ `PORTER_CUSTOMER_ID`, `PORTER_WEBHOOK_SECRET`) | dispatch degrade |
  | `VITE_FCM_VAPID_KEY` (partner `.env`) | web-push only — Android device FCM does **not** need it |

### 8.2 Client integration flags (both apps' `.env`, gitignored) — historical Phase 2 log
- Historical Phase-2 state: Partner `VITE_PETPOOJA_ENABLED=true`, `VITE_FCM_ENABLED=true` (were `false`; `VITE_FCM_ENABLED` is legacy and read by NO code — it does not enable push); `VITE_FCM_VAPID_KEY` intentionally left empty (§8.1).
- Historical Phase-2 state: Customer file had **no** flag entries — added `VITE_PETPOOJA_ENABLED=true` + `VITE_PUSH_ENABLED=true` (customer has no FCM flag; sole push gate is `VITE_PUSH_ENABLED`, `core/config/env.ts:86`).
- Current production rule: keep `VITE_PETPOOJA_ENABLED=false` until Petpooja confirms `save_order` persists orders (see `PRODUCTION_LAUNCH_INPUTS.md` owner item 4 and `PRODUCTION_RUNBOOK.md` go-live step 5); flip to `true` only after that confirmation.
- Flag flips are **build-time**: gates below prove the flag-gated chunks compile & emit (Petpooja admin pages, push/firebase chunks).

### 8.3 Firebase Android registration (server-side) ✅
- Pre-state: project `burgonomics-7faa8` had **only a WEB app** — no Android apps at all (Phase 1 files were re-keyed locally).
- Created via CLI (logged in with an owner-controlled Google account; the address is held in the secure store and is not reproduced here): `com.burgonomics.partner` → appId `1:738930066637:android:18c3ed5fef4e83eadf9584`; `com.burgonomics` → `1:738930066637:android:0830b80479da19f3df9584`.
- Genuine `google-services.json` downloaded (`apps:sdkconfig`) into both `android/app/`; old files backed up as `google-services.json.pre-phase2`. Both configs are now project-level (2 Android clients each, byte-identical, 48 lines); plugin matches by `package_name`.
- No old-package (`com.glassdoors*`/`erowan*`) Firebase apps existed → nothing to delete.
- FCM + App Check (Play Integrity) now have real server-side app records for the new IDs.

### 8.4 SME findings shaping the E2E proof
- **`PETPOOJA_SANDBOX_MAPPING_CODE` is dead config in the Functions runtime** — no `functions/src` code reads it (the standalone dev probe scripts under `scripts/` may still accept it as a manual override). `31z58ciw0h` is the DEMO outlet's (restaurant 5439) real menu-sharing code, used as its `restID` through the linked `branch_secrets` binding (the sandbox save-order echo returns the same `restID`). The canonical outlet binding is Firestore `branch_secrets/{branchId}.petpoojaStoreId` (the KOT/cancel outlet address and outbound `restID`; fail-closed 503 if unset) together with `branch_secrets/{branchId}.petpoojaRestId` (the branch rest-code mirror), with the same value mirrored at `stores/{storeId}.petpoojaRestId` for the Delivery-menu join (`products.restId`). `branches/{id}.petpoojaStoreId` is the LEGACY staff-readable field and is not read under `BRANCH_SECRETS_STRICT=true` (production) — backfill it away, never trust it as a link. Payload `restID` is filled at `functions/src/modules/petpooja/orderPush.ts` (customer order push + partner POS converge here).
- Customer order flow while Petpooja flag off: order **persists**, `petpoojaStatus:"Failed"` (`ordersService.ts:242-251`) — not an order-loss bug.
- No script anywhere hits the real sandbox; shortest proof = direct POST (`references/petpooja_save_order_api.md:119-125`).
- Local run: `firebase emulators:start` — functions 5001 / firestore 8085 / auth 9099 / UI 4000; `functions/.env` loads at runtime; no host gating on Petpooja client; App Check monitor mode (`APP_CHECK_ENFORCEMENT=false`) so curl/device calls aren't blocked.
- Deploy: `npm --prefix functions run deploy` — runs `firebase deploy --config ../firebase.json --project burgonomics-prod --only functions` from `functions/` (equivalent from the repo root: `firebase deploy --config firebase.json --project burgonomics-prod --only functions`) so it can never hit the staging `.firebaserc` default; with `BURGONOMICS_ENV=dev` empty optional secrets don't block deploy/boot.

### 8.5 Verification (all green)
| Gate | Result |
|---|---|
| partner `typecheck` / `build` | ✅ RC=0 / RC=0 |
| customer `tsc --noEmit` / `build` | ✅ RC=0 / RC=0 |
| functions `tsc` build | ✅ RC=0 |
| functions `vitest` | ✅ 331 passed, 2 skipped |
| partner `gradlew assembleDebug` w/ new google-services.json | ✅ 7m21s, `processDebugGoogleServices` clean |
| customer `gradlew assembleDebug` w/ new google-services.json | ✅ 1m53s, `processDebugGoogleServices` clean |
| QA review (flags/secrets task) | ✅ APPROVED (5/5) |
| QA review (Firebase registration task) | ✅ APPROVED (5/5) |

### 8.6 Carried forward (Phase 2 remainder → Phase 3)
- **E2E proof sequence** (pending trio creds): direct-POST probe → functions+firestore+auth emulators → seed `branch_secrets/{branchId}.petpoojaStoreId` (canonical; `branches/{id}.petpoojaStoreId` is legacy) → auth-emulator ID token → `POST /petpooja/pushOrder` → then live deploy + live proof → evidence JSON at `references/verification/*-petpooja-save-order.json` (`{generatedAt, verdict, ...}` convention).
- Android SDK: `emulator` + `system-images;android-34;google_apis;x86_64` install in progress (sdkmanager requires `JAVA_HOME=Android Studio\jbr` — system Java 8 fails with UnsupportedClassVersionError).
- Blocked-on-user: Petpooja trio, `RAZORPAY_WEBHOOK_SECRET` (the old Porter triple is retired 2026-10-22 and no longer needed) — E2E + `BURGONOMICS_ENV=production` flip wait on these.

## 🌐 9. Phase 3 Execution Log — Legal/Support URLs (2026-10-08)

> [!WARNING]
> **Superseded by fix wave 2026-11-20.** The marketing-site legal URLs described in this section are
> historical and are **not** the URLs to put in a store form. `burgonomics.com` remains out of scope for
> this wave and is not attached to Firebase; its legal paths are not the docs host. The legal pages the
> apps actually need (privacy, terms, refund/cancellation, grievance) now ship **as static HTML inside the
> Customer app** and are published at `/legal/<slug>` on its own hosting target — staging twin
> `https://burgonomics-7faa8.web.app/legal/<slug>`, production base `https://burgonomics.web.app`
> (base reachable, HTTP 200 re-verified 2026-12-20; the legal content is still stale). See §1's URL table and
> `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0. Read this section as history only; do not re-run its
> custom-domain attach plan.

> Owner: store-submission readiness agent. **STATUS: DEPLOYED & LIVE on `burgonomics-site.web.app` — custom-domain attach is the only remaining user click.** Workflow: ANALYZE → SME ×2 (deploy-path / content-inventory) → COLLATE → CODE → QA_REVIEW (APPROVED 7/7) → TEST (PHASE3-GATES: PASS).

### 9.1 Hosting architecture discovered (answer to "wasn't it Firebase?")
- **Firebase Hosting was already the configured path**: `firebase.json` targets `burgonomics-app` → customer `dist/mobile` (site `burgonomics-7faa8` → burgonomics-7faa8.web.app) and `burgonomics-partner` → partner `dist` (site `burgonomics-partner.web.app`). Both pre-existed.
- `burgonomics.com` itself was **never attached to Firebase** — it resolves (NS1 DNS: `dns*.p06.nsone.net`) to an **old hand-written MPA on Netlify** whose source exists nowhere findable (not in any of the 21 GitHub repos, not on Desktop, no Netlify CLI login). It is out of scope for this wave and is not where the legal docs ship; use the Customer-app `/legal/<slug>` paths in §1.
- React marketing repo `pandejesal/burgonomics-website` also deploys to **Vercel** (`burgonomics-website.vercel.app`, team safe-sponsor-ai, no custom domains) — kept as secondary; pushed commits auto-sync it.

### 9.2 Shipped (commits `79066c5` + `ced540f` on `main`, pushed)
- 4 routes added to React SPA: `/privacy`, `/terms`, `/support`, `/partner/support` (`src/components/Legal/{Privacy,Terms,Support}.jsx` + CSS); footer dead `#privacy`/`#terms` anchors → router `<Link>` (+ Support link).
- Content: Burgonomics Foods Pvt Ltd, 4 contact emails, effective Oct 7 2026, code-grounded data inventory (matches corrected §4), processors list (Google/Firebase, Razorpay, Petpooja, Porter/Borzo/Shadowfax as published then; Porter is retired since 2026-10-22), deletion path, rights; Terms 13-section; Support channels + FAQ. **Zero** forbidden strings (Glassdoors/erowan/Netlify/Slack/creds) — swept source + dist + live. This is a historical record of that publication, not the current processor list.
- `index.html`: title `finale` → `Burgonomics | The Smart Choice` + description + theme-color.
- New `firebase.json` (site `burgonomics-site`, SPA rewrite, cache/security headers) + `.firebaserc` in the website repo — workspace `firebase.json` untouched.

### 9.3 Verification (all green)
| Check | Result |
|---|---|
| `npm run build` / `npm run lint` | ✅ RC=0 / RC=0 (3 pre-existing warnings) |
| Local preview `/`+4 routes | ✅ 5×200 |
| Forbidden strings (source, dist, live HTML+JS) | ✅ 0 hits |
| QA review (7 dimensions incl. workspace-config boundary) | ✅ APPROVED |
| Firebase hosting site create + deploy | ✅ RC=0, 294 files, release complete |
| **Live `https://burgonomics-site.web.app/{,privacy,terms,support,partner/support}`** | ✅ **5×200**, content verified in served JS |
| Existing app sites (`burgonomics-7faa8`, `burgonomics-partner`) | ✅ unchanged |

### 9.4 Remaining for user (Phase 3 close-out) — superseded
1. **Do not attach `burgonomics.com` for this wave** — the domain is out of scope and unattached; this old close-out step is obsolete. The legal docs ship on the Customer app's own hosting at `/legal/<slug>` (production base `https://burgonomics.web.app/legal/<slug>`, reachable with HTTP 200 observed 2026-12-20 but the legal content is stale as of 2026-12-20 and awaits a redeploy; staging `https://burgonomics-7faa8.web.app/legal/<slug>`). Whether the brand custom domain should also serve them remains an owner decision.

### 9.5 Carried forward
- **Phase 2 E2E save_order proof**: still blocked on Petpooja trio (user: "coming later"); direct-POST probe → emulator chain → live deploy sequence ready per §8.6.
- Partner-app Data Safety and Apple Privacy forms (own listing) to fill at submission using the separate Partner tables in §4; Partner Terms/EULA ships in the Partner app `/terms` route (owner decision 2026-12-16), publicly `https://burgonomics-partner-prod.web.app/terms`, with legal review recommended.
- ~~Open orchestrator defect (re-flagged): `Glassdoors Studio` in customer `privacy.tsx`/`terms.tsx` + address prefix~~ **RESOLVED 2026-12-19 (verified)**: customer `src/` has zero `Glassdoors` matches, and `privacy.tsx`/`terms.tsx` render `legalContent` (`src/features/legal/content/legalContent.ts`) — no cleanup remains before the customer app build ships.

## 🚀 10. Phase 4 Execution Log — Release Build Automation (2026-10-09)

> Owner: store-submission readiness agent. **STATUS: local gates ALL GREEN; GitHub push awaiting orchestrator approval (throwaway `release/ci-verify` branch).** Workflow: ANALYZE → SME ×2 (D1 Android CI / D2 iOS readiness) → COLLATE → CODE → QA_REVIEW (REVISION_NEEDED ×1, fixed) → TEST (local PASS).

### 10.1 SME findings (2 of 3 calls used)
- **D1 (Android CI)**: core `android-build.yml` release job generated an **ephemeral throwaway keystore** (DN `GlassdoorsStudio`) and never read `RELEASE_KEYSTORE_BASE64` → any AAB it produced was store-rejectable garbage; both `gradle.properties` hardcode Windows-only `org.gradle.java.home=C:\Program Files\...` (ubuntu landmine — new jobs carry a sed guard); gradle env reads `RELEASE_STORE_FILE/PASSWORD/KEY_ALIAS` + `RELEASE_KEYSTORE_BASE64` — secret names match; partner repo has **zero Actions runs ever** (remote trigger `push: [main]` never matched its default branch).
- **D2 (iOS)**: bundle IDs already `com.burgonomics*` ✓; no `DEVELOPMENT_TEAM` anywhere; core pbxproj forced `Manual + CODE_SIGNING_REQUIRED=NO`; **no Podfile** — SwiftPM (Capacitor 8), so jobs must use `-project App.xcodeproj` (no workspace / no pods); legacy `ios-build.yml` pins Xcode 15.4 and dies at SPM resolve (Capacitor 8 needs Xcode 16 — new jobs use macos-15 default); **no `GoogleService-Info.plist` for iOS** → push blocker until iOS apps are registered in Firebase (bundle IDs known; no Apple account needed for registration).

### 10.2 Shipped (5 files, uncommitted, review-approved after 1 revision)
| File | Change |
|---|---|
| partner `.github/workflows/ci.yml` | + `release-aab` (dispatch-only: web build → cap sync → sed-guard → keystore decode → **fail-closed secret guard** → `bundleRelease` → artifact `partner-release-aab`) + `ios-archive` (macos-15 unsigned `.xcarchive` scaffold) |
| core `.github/workflows/android-build.yml` | ephemeral keystore generation **removed** → `RELEASE_KEYSTORE_BASE64` decode + sed-guard; triggers/artifacts/other steps unchanged |
| core `.github/workflows/ios-build.yml` | + `ios-archive` job (same scaffold); legacy Xcode 15.4 simulator job untouched |
| both `ios/App/App/Info.plist` | + `ITSAppUsesNonExemptEncryption = false` (App Store export-compliance pre-answer) |

### 10.3 Verification (2026-10-09, all green)
| Check | Result |
|---|---|
| actionlint ×3 workflows | ✅ RC=0, zero findings |
| YAML parse ×3 | ✅ OK |
| Forbidden sweep ×5 files (`Glassdoors\|erowan\|Slack\|<reviewer OTP>\|<partner password>`) | ✅ 0 hits |
| QA review | 1 revision (fail-closed guard for partner `release-aab`) → applied + verified in place |
| partner `gradlew bundleRelease` | ✅ BUILD SUCCESSFUL (run with hash-verified temporary cruncher-disable — see 10.4 — `build.gradle` restored byte-exact afterward) |
| core `gradlew bundleRelease` | ✅ AAB 15,464,943 B |
| AAB signer vs release keystore (keytool) | ✅ fingerprints match both apps (`CN=Burgonomics`; partner `25:C9:63:BC...`, core `15:3F:30:0D...`) — no debug / Glassdoors identity |
| Temp-patch leak check | ✅ `cruncherEnabled` absent from `build.gradle`; byte-exact restore |

### 10.4 New defects found (relayed to orchestrator)
1. 🔴 **Corrupt `android/app/src/main/res/drawable/splash.png` (partner, 69 bytes, PIL-unparseable; core's is 14 KB)** — **RESOLVED (re-verified 2026-12-26):** both `burgonomics-partner` and `burgonomics-foundation-core` now ship valid **14,008-byte PNGs** (`89 50 4E 47 0D 0A 1A 0A`). Original 2026-10-09 finding retained for history.
2. 🟠 iOS `GoogleService-Info.plist` absent for both apps — iOS push is dead until iOS apps are registered in Firebase.
3. 🟡 Accepted/known: legacy core iOS simulator job fails on Xcode 15.4 (out of scope this phase); `|| 'ci_build_keystore_pass'` env fallbacks in core job are pre-existing and fail-closed against the real keystore. (Corrected 2026-12-22: customer `Info.plist` `WKAppBoundDomains` currently lists 8 production hosts and does not include `burgonomics.netlify.app`; see the app's `scripts/validate-release-pipeline.test.cjs`.)

### 10.5 Remaining
- **Awaiting orchestrator go** for throwaway `release/ci-verify` branch push (my 5 files only, committed in a worktree off the origin base — no local `ui-sweep` commits ride along) + core PR → real Actions run using the real secrets. Partner `release-aab` is `workflow_dispatch`-gated → GitHub dispatch proof only after the file lands on the default branch; local proof stands meanwhile.
- After CI proof: record run IDs here. Then Phase 2 E2E (blocked on Petpooja trio — re-verified 2026-10-09: still `# TODO`; sandbox panel email/password ARE in `functions/.env` but self-serve key minting NOT attempted, awaiting user), domain attach (user click), store accounts (user — critical path).
- **Emulator AVD parked (2026-10-09 retry #2)**: boot still FATAL — `need 7372.80 MB for userdata, available 4156 MB`. The requirement comes from a regen source that overwrites `~\.android\avd\burgonomics_e2e.avd\config.ini` at launch (edit `disk.dataPartition.size` 6 GB→2 GB was reverted within the same second; no `6442450944` found in system-image AVD templates). To unblock later: free **≥7.4 GB** on C: (or find the regen source — candidates: emulator AVD self-heal on `quickbootChoice.ini` parse failure). Not on the critical path — physical device `RZCX51TXRKB` remains the screenshot/E2E device (auto-lock: needs PIN for input-driven runs).

### 10.6 CI run evidence (2026-10-09, throwaway branches pushed with orchestrator approval)
- Branches: partner `release/ci-verify` `10f4feb` (base `origin/feat/partner-device-smoke` + my `ci.yml` only); core `release/ci-verify` `f0bb197` (base `origin/main` + my `android-build.yml`/`ios-build.yml`); **core PR #1** opened (`pandejesal/Burgonomics-App#1`). Worktrees `Temp\opencode\wt-{partner,core}-ci` kept for follow-ups. Local trees untouched. (Info.plists excluded from branches — zero CI effect; core's carries sibling edits.)
- ✅ **Core `Android Build (Capacitor)` = SUCCESS** (run `37866985230`, 3m46s): fixed signing job decoded `RELEASE_KEYSTORE_BASE64`, sed-guard passed, AAB+APK artifacts uploaded (249/249 MB). **Downloaded CI AAB → keytool signer SHA256 `15:3F:30:0D...` = exact Phase 1 core release-keystore cert** → full secret→runner→signed-AAB chain proven.
- Pre-existing reds (identical on `main` since Sep 20 — NOT mine, listed for orchestrator): core `CI` job (web typecheck, Firestore-rules suite, android-debug), core `iOS Build` (Xcode 15.4 vs Capacitor 8 SPM — documented in 10.1). Partner run `37866942131`: gitleaks ✅; web ❌ = **TS errors in `src/admin/*` on the remote base** (sibling domain — local ui-sweep likely has newer fixes); android-debug ❌ = `./gradlew: Permission denied` (exec bit lost in repo); iOS-sim ❌ = job runs `cap sync` without a web build. My new jobs already guard all three (chmod + build-before-sync) and correctly **SKIP on push** (dispatch-only) — they cannot run until the workflow files land on default branches (`workflow_dispatch` requires default-branch presence).
- 🟠 **Size defect (relay)**: AAB = 249 MB uncompressed 260 MB — dominated by `base/assets/public/images/menu/*.jpg` (single photos up to **14 MB**; menu images ≈ 210 MB total). Risks Play's base-AAB upload cap (~200 MB initial) and blows past Apple's 200 MB cellular threshold. Fix = squash menu JPGs (target <500 KB each → AAB ≈ 20-30 MB). Web assets = sibling/orchestrator content lane — reported, not edited. **(Re-measured 2026-12-27, Wave C8 — RESOLVED/STALE):** Customer built `app-release.aab` (2026-12-16) is **30,454,521 B (29.04 MiB)** (`menu/` originals 13.27 MB, 87 JPEGs all ≤1200×1200, max 596.5 KB; `menu/web/` 7.04 MB, 403 WebPs; `dex/` 3.62 MB compressed) and Partner built `app-release.aab` (2026-12-20) is **27,964,038 B (26.67 MiB)** (`menu/` originals 18.03 MB before lossless PNG optimization of `myob-banner.png`/`myob.png`, −414,596 B in Wave C8; `menu/thumbs/` 0.38 MB; `dex/` 3.45 MB compressed). Both repos now guard `public/images/menu` ≤ 25 MiB (per-file ≤ 700 KiB Customer, ≤ 1,100 KiB Partner) in `scripts/validate-release-pipeline.test.cjs`.
- **Historical (2026-10-09) Petpooja E2E prep (from the two PDFs)**: public IP to whitelist = **103.250.137.67** (laptop egress; dashboard + sandbox API IP-locked). ⚠️ Historical: that laptop IP was for sandbox dashboard access at the time, and the production server's static egress is **34.180.60.7** (Cloud NAT; whitelist that for live calls, see `client-handover/PETPOOJA_WHITELIST_EMAIL.md`). Tokens trio = sandbox dashboard **Configuration** tab (email-sent dashboard login = the creds already in `functions/.env`). `restID` comes from the linked outlet binding `branch_secrets/{branchId}.petpoojaStoreId` (the DEMO outlet's is its real menu-sharing code `31z58ciw0h`, echoed as `restID` by the sandbox save-order API), not the dead `PETPOOJA_SANDBOX_MAPPING_CODE` config (§8.4). **Sandbox save_order endpoint differs**: `https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/save_order` (guide) vs our current default `PETPOOJA_ORDER_URL=https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1/save_order` (`functions/src/config/env.ts`; this 2026-10-09 log recorded `developerapi.petpooja.com/V1/save_order` at the time) — probe both in §8.6 step 1. ⚠️ Open question for Petpooja: are API calls IP-locked too (only laptop whitelisted)? Live calls egress from **GCP Cloud Functions**, not this laptop — need GCP egress whitelisted (or Cloud NAT static IP) before live E2E passes.
