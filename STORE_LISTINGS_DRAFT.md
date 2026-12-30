# STORE LISTINGS — launch copy (2026-11-20)

Owner of this file: the `customer-polish` package of fix wave 2026-11-20.
Supersedes `DRAFT 1 (2026-10-17)` — the draft archive is kept at the bottom
(§10) because it holds build/asset history that still matters.

**Who this is for:** the person filling the Google Play Console and App Store
Connect forms. Every sentence below is either (a) something the app does today
and a test or a run record backs, or (b) marked `[NEEDS: …]` because a human has
to supply it. Nothing in between. The owner is not a developer; a line of
listing copy that sounds good and is false is what triggers a rejection or, worse,
a refund fight after launch.

## 0. The owner's launch decisions this file obeys

| Decision (2026-11-20) | Consequence for listing copy |
|---|---|
| Launch on **web, Android and iPhone** | Both stores get a listing; iPhone is in scope, so the App Store section is not optional. |
| **Delivery prepaid online; cash at the counter (walk-in/takeaway)** | Delivery is prepaid only. Cash may be named only as payment at the counter for takeaway or dine-in. Nothing about wallets, EMI, Pay-Later, or "save a card". |
| **Offers (coupons) yes** | Coupons/offers may be named. |
| **Loyalty no — hide coins, tiers and points everywhere** | **No** "Grill Coins", no points, no tiers, no rewards, no "earn on every order" anywhere in either listing. The draft's coin line is deleted, not softened. |
| Franchise money: flat ₹2,000/branch/month (**retired 2026-11-30**) | Internal commercial term (historical). **Never** in a store listing; the current model is 5% commission + month-end statement, and no per-order split or Razorpay Route is promised. |
| `burgonomics.com` **out of scope** | No listing field points at `burgonomics.com`. Legal URLs use the Customer app's own hosting (§4). |
| Petpooja owns open/closed while an outlet is linked | No claim that the app is the source of truth for a store's opening state. |
| Unproven: courier coverage, live rider GPS, real-time stock, POS in production | Not claimed. See §7 for the exact list of removed claims. |

---

## 1. Customer app — `com.burgonomics` — "BURGONOMICS"

### 1.1 Google Play

- **App name:** `Burgonomics` (11/30)
- **Short description (≤80):**
  `Order pure-veg burgers from your nearest Burgonomics branch.` (60)

- **Full description (≤4000).** Copy this verbatim; each bold line is followed by
  the reason it is safe to say.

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

  **Why each claim holds**

  | Claim | Backed by |
  |---|---|
  | "live menu" of a branch | `src/features/stores/services/storesService.ts` reads the public `stores` directory; the menu reads the branch's catalogue. |
  | "coupon or offer at checkout" | Offers/coupons are in launch scope by owner decision; the offers feature and checkout promo field exist. |
  | delivery / takeaway / dine-in | `FulfillmentPanel` branches on `order.fulfillment`; `stores` service restricts pickup by distance. |
  | prepaid delivery / counter cash | Razorpay hosted checkout for prepaid delivery, and the counter cash path for takeaway/walk-in orders. No cash is promised to a delivery rider. |
  | "free delivery over Rs.300" | `pricing.engine.ts` waives the server courier quote when the gross food subtotal is at least Rs.300 and records it as a brand subsidy; the customer pricing engine uses the same rule. |
  | "track your order's status" | The tracker renders the order's own status code from Firestore. Deliberately says **status**, not "live GPS" — rider telemetry depends on webhook coverage that is unproven. |
  | "save addresses and reorder" | Address store + `useReorderItems`. |
  | "reach the store or support from the order screen" | `RiderContactCard` "Call store" and the support ticket path (this package fixed the dead Call-store button). |
  | cancellation window | Owner decision 2026-11-18, enforced by `functions/src/modules/orders/customerCancel.ts` and mirrored on the track screen (`src/routes/orders.$orderId.track.tsx`): cancel in the app while the order is being prepared or earlier and no rider is assigned. Legal pages and FAQs state this same rule. |
  | "refunded to the method you paid with" | `cancelRefundObligation.ts` queues one human-approved refund, then Razorpay returns to the original method. |
  | "5% GST added at checkout" | Pricing config + the terms page; 5% is **exclusive** (owner decision 2026-12-16) — CGST 2.5% + SGST 2.5% are added on food and packaging only, never on the delivery fee. The old "prices include GST" wording was wrong and must not return. |

- **Category:** Food & Drink. **Tags:** Food & Drink, Shopping.
- **Graphics:** placeholder PNGs exist in `client-handover/store-assets/` but are **not upload-ready** (the Customer and Partner icons are byte-identical generic art). `[NEEDS: owner-approved real Burgonomics brand app icon 512×512 + feature graphic 1024×500, and ≥4 authenticated phone screenshots of the current build]`
  Screenshot set to capture after signing in (must contain no fake numbers, no
  loyalty screen, no invented ETA): home → menu → item detail → cart → checkout
  (payment sheet, test-mode note removed) → order status → profile.
  **Do not** capture an offers screenshot unless a real coupon is active in the
  capture environment.
- **Content rating:** no user-generated content, no user-to-user chat, no
  gambling → complete the questionnaire as such. `[NEEDS: reviewer confirm]`
- **Data safety:** §5.

### 1.2 Apple App Store

- **Title:** `Burgonomics` (11/30)
- **Subtitle (≤30):** `Pure-veg burgers, direct` (24/30 — replaces the earlier
  32-character subtitle, which exceeded Apple's limit)
- **Keywords (≤100):**
  `burger,food,delivery,takeaway,pure veg,menu,order,track,coupon,offer` (68)
  (No `coins`, no `rewards`, no `points` — those features are not shipping.)
- **Promotional text (≤170):** `Order from your nearest Burgonomics branch —
  pure-veg burgers, coupons, delivery or pickup, and online or counter payment.`
  (122/170)
- **Description:** identical to §1.1 full description.
- **Screenshots:** 6.9" set required; capture on a 6.9-inch iPhone or a simulator
  at submit time. `[NEEDS: device capture]`
- **App Privacy labels:** §6.
- **Review notes:** a working reviewer account plus OTP instructions —
  `[NEEDS: verified test number + fixed code, entered only in App Store Connect review notes]`.
  **Status 2026-12-17:** production has 1 test phone number configured and API-level sign-in with
  the fixed code was verified; app UI OTP sign-in on physical Android/iOS is still NOT verified —
  do not claim it works until tested on a physical device. Test-mode payments must be disclosed in
  the notes; never claim live charging.
- **Export compliance:** standard HTTPS only → "no non-exempt encryption".

---

## 2. Partner app — `com.burgonomics.partner` — "Burgonomics Partner"

Internal operations app. The listing may describe what the console does; it may
**not** promise live courier coverage, live POS sync, or franchise billing.

- **Play name:** `Burgonomics Partner` (19/30)
- **Play short description (≤80):**
  `Order console for Burgonomics branches: kitchen tickets, dispatch, refunds.` (75)
- **Full description:**

  ```markdown
  Burgonomics Partner is the operations console our branches run the day on.
  It is for Burgonomics staff, not for customers.

  WHAT IT DOES
  • Live kitchen tickets (KDS) for orders placed in the customer app
  • Accept, prepare and complete an order, with the customer seeing the same
    status
  • Mark an item out of stock for the branch
  • Send a delivery to a courier integration or assign an in-house rider
  • Review and approve refunds for cancelled paid orders
  • Manage offers and combos for the branch
  • Ticket queue for customer issues, with escalation

  Access requires a Burgonomics staff account. Sign-in is role-based: branch,
  regional, support and brand-owner scopes see different screens.
  ```

  **Why each claim holds** — KDS/order state transitions, item 86ing, courier
  dispatch (`dispatch.router.ts`), the refunds console (`cancelRefundObligation`
  → partner approval), offers/combos, and the 3-tier ticket queue all exist in
  `burgonomics-partner`. **No claim** is made about Shadowfax as a backup
  carrier, about production POS parity, or about per-order franchise money.

- **Category:** Business. **Tags:** Business, Productivity.
- **Screenshots:** KDS, live orders, dispatch queue, refunds, tickets. Redact
  real customer names and phone numbers before upload — `[NEEDS: redacted captures]`
- **Reviewer access:** `[NEEDS: one working branch-manager account in a demo
  branch]`. A password-only demo account on a real branch is not acceptable; use
  a demo branch with fake data.
- **Data safety / App Privacy:** staff account identifiers, order data, no
  advertising, analytics, ads or crash-reporting SDKs (the partner app's
  `firebase-analytics` dependency was removed 2026-11-30; no Photos). Fill the
  Partner-app forms from the separate Partner tables in `STORE_SUBMISSION_GUIDE.md` §4 —
  not from the Customer-app rows.
- **Terms/EULA — shipped in the Partner app at `/terms`** (owner decision
  2026-12-16), publicly `https://burgonomics-partner-prod.web.app/terms`. Legal review is recommended
  before submission. Do not paste Customer `/legal/terms` or
  invent terms text; `[NEEDS: Partner Terms/EULA legal review; confirm the store field accepts the Partner /terms URL]`.

---

## 3. App identity and build facts

| Item | Value |
|---|---|
| Customer application id / bundle id | `com.burgonomics` |
| Partner application id / bundle id | `com.burgonomics.partner` |
| Customer display name | `BURGONOMICS` |
| Partner display name | `Burgonomics Partner` |
| Platforms shipping | Web (Customer app), Android, iPhone |
| Customer hosting target | `burgonomics-app` → `burgonomics-foundation-core/dist/mobile` |
| Partner hosting target | `burgonomics-partner` → `burgonomics-partner/dist` |
| versionCode / versionName | `android/version.properties` in each app (Android) and `CURRENT_PROJECT_VERSION`/`MARKETING_VERSION` in iOS `project.pbxproj` — signed lanes bump deterministically via `scripts/bump-release-version.mjs` using dispatch inputs `version_code`, `version_name`, `version_offset` (`committed + 1 + offset`, or explicit strictly-greater code; duplicates fail before signing). `[NEEDS: confirm the next value at submit time; never reuse an uploaded code]` |

Build candidates from 2026-10-17 are **not** the binaries to submit: the code
has changed since (privacy hardening, this wave's tracker/legal fixes). Rebuild
from the release branch before uploading, and record the SHA-256 of the artifact
you upload.

---

## 4. Legal and policy URLs — the Customer app's own hosting

`burgonomics.com` is out of scope for this wave, so **no store field points at it**.
The four documents ship as static HTML inside the Customer app bundle
(`public/legal/<slug>/index.html`) and are served ahead of the SPA catch-all, so
they work on both hosting targets and at the same path inside the iOS/Android
shells.

| Store field | Customer app | Partner app |
|---|---|---|
| Privacy policy URL | `/legal/privacy` | `https://burgonomics-partner-prod.web.app/privacy` |
| Terms of use / EULA | `/legal/terms` | `https://burgonomics-partner-prod.web.app/terms` |
| Refund & cancellation policy | `/legal/refund-policy` | `https://burgonomics-partner-prod.web.app/support` (no dedicated Partner refund route; support handles refund/account requests) |
| Grievance / support contact page | `/legal/grievance` | `https://burgonomics-partner-prod.web.app/support` |
| Index of the Customer legal pages | `/legal/` | — |

The Partner policy covers staff/operator accounts and the customer order data operators can see; the Customer
policy and Terms are separate documents, not a substitute. The Partner routes are served by the Partner app on
`https://burgonomics-partner-prod.web.app` (verified reachable 2026-12-20).

Hosting base: production is `https://burgonomics.web.app` (project
`burgonomics-prod`, target `burgonomics-app`, site `burgonomics`; the base is
reachable, HTTP 200 observed 2026-12-20), so the full production URLs are e.g.
`https://burgonomics.web.app/legal/privacy`. The live legal CONTENT is not
verified: as of 2026-12-20 the pages still serve the pre-2026-12-19 stale build
and `/legal/delete-account` returns the SPA shell; a redeploy is pending
owner-supplied `APPLE_TEAM_ID` and live Customer Razorpay key/deploy
credentials. The staging twin `https://burgonomics-7faa8.web.app` is for
rehearsal only. Do **not** paste the staging `burgonomics-7faa8.web.app` URL
into a production store form. `burgonomics.com` is not attached; whether the
brand custom domain should also serve these pages is a separate owner decision.

In-app, the same four documents are at `/privacy`, `/terms`, `/refund-policy`
and `/grievance`, linked from the sign-in screen (terms + privacy) and from
**Profile → More** for all four. The copy is one module
(`src/features/legal/content/legalContent.ts`), so the app and the public URLs
cannot drift.

> **Hard gate:** the generated `LEGAL-FACTS-NEEDED.md` reports **0 facts missing
> and 2 facts unverified (1 release-blocking)** — no page currently renders a
> `[TO BE SUPPLIED: …]` mark. The privacy/grievance/nodal contact is the temporary
> monitored `tech@burgonomics.com` address (owner instruction 2026-12-28, Aditya Dave;
> supersedes the 2026-12-16 `support@burgonomics.com` placeholder because that
> mailbox does not exist yet); dedicated support@/`privacy@`/`nodal@` mailboxes do
> not exist and are not printed. Keep tech@ monitored and create the dedicated
> mailboxes later — an operational note, not a blocker. The one open
> **release-blocking** fact is the per-outlet
> FSSAI licence (masked constant, not printed). CIN is resolved (partnership firm,
> no CIN applies) and a named Grievance Officer/phone is not required (owner
> decision 2026-12-10). **Do not submit either app while the FSSAI fact remains
> unverified.** Apple and Google both read the privacy URL, and Indian law reads
> the grievance page.
>
> **Play account-deletion web page shipped in source; live production URL pending legal-content redeploy:**
> `/legal/delete-account` is generated for Customer and Partner staff accounts
> (staging: `https://burgonomics-7faa8.web.app/legal/delete-account`); after the redeploy, confirm the
> production URL serves the static page (not the SPA shell) and enter it on both Play
> forms. **Partner Terms/EULA ships inside the Partner app at `/terms` (owner decision
> 2026-12-16), publicly at `https://burgonomics-partner-prod.web.app/terms`; legal review is
> recommended, and confirm the store field accepts that URL.**

---

## 5. Google Play — Data safety answers (Customer app)

> **Customer app (`com.burgonomics`) only.** The Partner app
> (`com.burgonomics.partner`) is a separate Play form: use
> `STORE_SUBMISSION_GUIDE.md` §4 Partner tables, never these answers.

- **Collects personal data?** Yes. Phone number (OTP sign-in), name, email
  address (if given), delivery addresses, order/purchase history, payment
  reference, device/push token, user ID, support messages and photos (if
  attached), plus optional date of birth and gender in Edit Profile.
- **Purpose:** app functionality (order fulfilment), fraud prevention, and
  customer support. **Not** advertising or tracking — no ad, analytics or
  tracking SDK is bundled in either app (partner `firebase-analytics` was
  removed 2026-11-30). No crash/error-report SDK ships either: do not declare
  Diagnostics.
- **Shared with third parties?** Yes, as processors: Razorpay (payments/refunds),
  Google Firebase (auth, database, notifications), Petpooja (kitchen ticket at
  the outlet), and the courier that accepts the delivery (drop address, hand-over
  contact, order value).
- **Data encrypted in transit?** Yes (HTTPS only).
- **Deletion:** in-app **Profile → Settings → Delete account**, plus the email
  route on the grievance page. Order invoices are retained for 8 years under our
  own retention policy (GST law requires at least 6 years from the due date for
  the annual return), then anonymised — say so, exactly as the privacy page does.
- **Location (Customer app only):** optional, only while using the app, for
  nearest-outlet and drop-off. The Customer Android manifest declares coarse
  and fine location; the Customer iOS Info.plist declares When-In-Use only (no
  Always) and its privacy manifest declares Precise Location. The Partner app
  has no location permission or API (Android permissions are stripped, no
  NSLocation key), and a customer's drop-off coordinates are backend order data
  already covered by the address/purchase-history rows of the Partner form.
  Typing an address works without it.

## 6. Apple — App privacy labels (Customer app)

> **Customer app (`com.burgonomics`) only.** The Partner app's App Privacy
> answers live in `STORE_SUBMISSION_GUIDE.md` §4 Partner tables; its manifest
> declares no location type.

Ground truth: `burgonomics-foundation-core/ios/App/App/PrivacyInfo.xcprivacy`.
`NSPrivacyTracking` is false and `NSPrivacyTrackingDomains` is empty. The
manifest declares exactly eleven data types — Device ID, Customer Support,
Email Address, Name, Phone Number, Physical Address, Precise Location, User ID,
Purchase History, Photos or Videos, and Other Data Types (optional date of
birth and gender entered in Edit Profile). Every one is **linked** to the user,
**not used for tracking**, with purpose **App Functionality**. Declare those
labels and no others: no Coarse Location, no Diagnostics/crash reports and no
Financial Info (payments run in Razorpay's hosted checkout; no card/UPI data is
stored). `NSCameraUsageDescription` is present for the support-ticket photo
upload; `NSPhotoLibraryUsageDescription` is deliberately absent.
**Not** used for advertising or tracking; no "data used to track you" category.
`[NEEDS: whoever holds the Apple account confirms these labels before submission]`

---

## 7. Claims removed from this listing, and why

| Draft-1 claim | Why it is gone |
|---|---|
| "Collect Grill-Coins on every order and redeem them" | Loyalty is out of launch scope by owner decision. |
| "Members-only offers, combos and coupons" | "Members-only" implied a loyalty tier. Coupons and offers are named plainly instead. |
| "real-time availability" (live menu stock) | 86ing → customer-visible stock is coded but unproven end to end; the listing says "live menu", which is a catalogue read. |
| Delivery-time cash payment | Product rule: delivery is prepaid. Cash is accepted only at the counter for takeaway/dine-in, so no cash-to-rider promise remains in customer copy. |
| "Track your order from kitchen to doorstep, with live status updates" | Replaced with status tracking. Live rider GPS depends on courier webhooks (`DISPATCH_REQUIRE_LIVE` gating, test-host Borzo) that have never run against a real rider. |
| Partner: "Porter dispatch" as a named capability | Porter is legacy-only in the order data; the live adapters are Borzo (test host) and Shadowfax (disabled). Copy says "a courier integration" without naming a brand as the working path. |
| Partner: "POS billing & Porter dispatch" in the short description | POS billing is not a claim this app can make; it is an operations console over the customer app's orders. |
| Any reference to `burgonomics.com/privacy` | Domain is out of scope and unattached (not the legal-docs host). All four URLs are on the Customer app's own hosting (§4; staging `https://burgonomics-7faa8.web.app/legal/<slug>`). |
| "New branches are added regularly" | No evidence of a branch pipeline; drop it rather than promise growth. |
| Screenshots of a coins wallet | Feature is not shipping. |

---

## 8. Submission sequence

1. **Owner closes the one release blocker** in `LEGAL-FACTS-NEEDED.md`: supply the
   real per-outlet FSSAI licence number(s). The privacy/grievance/nodal contact is
   already the temporary monitored `tech@burgonomics.com` address (owner
   instruction 2026-12-28, Aditya Dave; supersedes the 2026-12-16 placeholder);
   keep it monitored, note it as an operational item, and create dedicated
   privacy/nodal mailboxes later. CIN (partnership firm, no CIN
   applies), GSTIN/registered address and the named-officer/phone question are
   already resolved. Re-run `npm run legal:facts -- --check`, `npm run legal:html`,
   and `npm test -- tests/legal-pages.test.ts` in the Customer app; the generated
   file must report 0 missing and no unconfirmed release-blocking fact.
2. **Rebuild** both apps from the release branch (not the 2026-10-17 AABs) through
   the signed lanes (deterministic `version_code`/`version_name`/`version_offset`
   dispatch inputs via `bump-release-version.mjs`; Android lanes also pin and verify
   `RELEASE_CERT_SHA256`), verify signatures, record artifact SHA-256.
3. **Deploy hosting** for the Customer app so the `/legal/*` URLs resolve on the
   environment the store form points at. The production base URL is
   `https://burgonomics.web.app` (reachable, HTTP 200 observed 2026-12-20; project
   `burgonomics-prod`, target `burgonomics-app`, site `burgonomics`), but the live
   legal content is still the pre-2026-12-19 stale build as of 2026-12-20
   (`privacy@`/`nodal@`/Data Protection Officer/`[TO BE SUPPLIED]` copy;
   `/legal/delete-account` serves the SPA shell) and must be redeployed before the
   store legal URLs are treated as live. The redeploy is blocked on owner-supplied
   `APPLE_TEAM_ID` and the live Customer Razorpay key/deploy credentials. Staging
   remains `https://burgonomics-7faa8.web.app/legal/<slug>` for rehearsal only.
   After that redeploy, fetch each legal URL plus `/legal/` and
   `/legal/delete-account` and confirm HTTP 200 **and** that the body is the static
   legal page (not the SPA shell) with no `[TO BE SUPPLIED:`; then enter the live
   production `/legal/delete-account` URL in both Play account-deletion web request
   URL fields.
4. **Capture screenshots** per §1.1/§2, with no loyalty screen and no fabricated
   numbers.
5. **Fill the console forms** using §1/§2/§5/§6 and the separate Customer/Partner
   tables in `STORE_SUBMISSION_GUIDE.md` §4. Reviewer credentials are mandatory for
   both apps; the Customer test number + fixed code live only in store review notes.
   Production has 1 test number configured and API-level sign-in verified (2026-12-17),
   but app UI OTP on physical Android/iOS remains NOT verified (blocker). Partner Terms/EULA is
   shipped in the Partner app at `/terms` (owner decision 2026-12-16), publicly
   `https://burgonomics-partner-prod.web.app/terms`; internal consistency review
   completed 2026-12-17, independent lawyer review recommended, and confirm the store field
   accepts that URL.
6. **Internal/closed testing first**, then production. Do not describe test-mode
   payments as live charging.

## 9. Open items only a human can close

- [ ] The one release-blocking legal fact in `LEGAL-FACTS-NEEDED.md` (see §4): real per-outlet FSSAI licence number(s). Operational note: keep the temporary `tech@burgonomics.com` legal contact monitored, and create dedicated privacy/nodal mailboxes later.
- [x] Production hosting base URL for the legal pages: `https://burgonomics.web.app` (base reachable, HTTP 200 observed 2026-12-20; project `burgonomics-prod`, target `burgonomics-app`, site `burgonomics`). Staging remains `https://burgonomics-7faa8.web.app/legal/<slug>`; `burgonomics.com` is unattached and the brand-domain choice is the owner's.
- [ ] Legal CONTENT on that base: as of 2026-12-20 the live pages still serve the pre-2026-12-19 stale build and `/legal/delete-account` returns the SPA shell. Redeploy pending owner-supplied `APPLE_TEAM_ID` and live Customer Razorpay key/deploy credentials; do not treat the legal URLs as verified until then.
- [ ] Play account-deletion web URL — `/legal/delete-account` page shipped in source; after the legal-content redeploy, confirm `https://burgonomics.web.app/legal/delete-account` serves the static deletion page (not the SPA shell) and enter it on both Play forms.
- [ ] Partner app Terms/EULA — shipped inside the Partner app at `/terms` (owner decision 2026-12-16), publicly `https://burgonomics-partner-prod.web.app/terms`; internal consistency review completed 2026-12-17, independent lawyer review recommended, and confirm the store field accepts that URL. Do not invent text or reuse Customer terms.
- [ ] Reviewer access for the Customer app: production test phone number configured 2026-12-17 and API-level sign-in verified; test number + fixed code in store review notes only; app UI OTP sign-in still NOT verified on physical Android and iOS.
- [ ] Reviewer account for the Partner app (demo branch, fake data; existence/sign-in still unverified).
- [ ] `[NEEDS: owner-approved real Burgonomics brand art]` App icon 512 (Play) / 1024 (App Store), feature graphic 1024×500. The current `client-handover/store-assets/` PNGs are placeholders, not upload-ready.
- [ ] `[NEEDS: authenticated re-capture]` Screenshot sets for both apps at current required sizes. The current `client-handover/screens/` PNGs are unverified guest/login captures from the 2026-09 capture sessions (see that folder's README).
- [ ] Apple Team ID for the AASA association file (use `deploy-hosting` with production `APPLE_TEAM_ID`; pre-existing blocker, unchanged).
- [ ] `ios/App/App/GoogleService-Info.plist` for both apps (gitignored; `configure-ios-firebase.mjs` fails closed without it or `GOOGLE_SERVICE_INFO_PLIST_BASE64`).
- [ ] Confirmation of the separate Customer and Partner App Privacy / Data safety answers in §5/§6 and `STORE_SUBMISSION_GUIDE.md` §4.

---

## 10. Archive — draft 1 status, kept for build history

The 2026-10-17/18 status table is retained because it records artifact hashes and
what was verified then. **It is not a statement about the current code**: the
privacy-hardening work and this wave's tracker/legal fixes changed both apps
after it was written.

| Item | State as of 2026-10-18 ~01:00 |
|---|---|
| Signed AABs (v1.0.0, versionCode 1) | BUILT + signature-verified. `burgonomics-partner-v1.0.0-20261017.aab` SHA-256 `B86291AD4BF39AF5FA4DA886FCA0F4DC3199D0ADB168400C4CA26410AAA01120`; `burgonomics-customer-v1.0.0-20261017.aab` SHA-256 `60D1B11CA673B4D14439F6D06A38E5ABCB341CD9837864FBF17609CAEB01CE4B`. targetSdk 36. |
| Full-tree validation then | `vitest run`: 53 files passed / 1 skipped; 591 passed / 2 skipped / 0 failed; `tsc` exit 0. |
| assetlinks fingerprints | core `15:3F:30:0D:…CD54`, partner `25:C9:63:BC:…CF:D7`; propagated to publish dirs. |
| Root hosting preflight | PASS 25 / FAIL 2 — both FAILs were the `TEAMID.` App Store placeholder. |
| App identity | Exactly two Capacitor apps; `com.burgonomics` is the Customer app. |
| Play upload | No upload API in any workflow → uploads are manual console work. |
