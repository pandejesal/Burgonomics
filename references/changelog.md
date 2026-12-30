# BURGONOMICS — Changelog (Layer 3 Reference)

> **All notable changes across Burgonomics applications and backend. Format: Keep a Changelog + SemVer.**

> **Retirement note (2026-10-22; code retirement in root `086b60d`, business sign-off date not recorded here).** Porter was later
> RETIRED as a dispatch partner: dispatch is Borzo / Shadowfax or the restaurant's own in-house rider via
> `POST /orders/manualDispatch` (`deliveryStatus: "dispatched"`, `dispatchType: "manual_branch_terminal"` — restaurant-driven delivery, never customer pickup), and Porter stays cold unless `PORTER_ENABLED="true"` (which
> re-arms FULL dispatch — no history-only mode). The historical entries below are annotated where
> relevant; original wording is preserved as evidence.
>
> **Settlement supersession (2026-11-30, confirmed 2026-12-06).** Entries below
> that describe flat monthly platform fees, Route transfers or split payouts are
> historical records, not the current model. The retired fee figure quoted in
> those entries is preserved as evidence; no monthly fee applies now. Current
> model: all online collections to Panchtatva Foods, 5% of pre-GST net food plus
> 18% GST on the commission and the customer-paid courier fee retained, the
> remainder paid to the franchise from the month-end statement. See
> `backend_upgrade_spec.md` §3.1.

---

## [Unreleased] — 2026-12-31 (Petpooja rider webhook, push-only menu policy, support contact update)

### Added
- **Petpooja `rider_status_update` (§06 Rider Info Webhook)** (`functions/src/modules/petpooja/riderStatusUpdate.ts`): pushes `rider-assigned` / `rider-arrived` / `pickedup` / `delivered` + `rider_data` to `PETPOOJA_RIDER_STATUS_URL` for POS-accepted `enable_delivery: 0` third-party-courier deliveries, with transactional monotonic rank, in-flight lease and dedupe. Configured prod URL (`https://pponlineordercb.petpooja.com/rider_status_update`); `GET /orders/whatsappOptIn` is not a route — `POST /orders/whatsappOptIn` stamps `whatsappOptInAt` + `consent_state` server-side.
- Petpooja QA `testRunner.ts` live relay rebinds scenarios to the branch's synced product customizations.

### Changed
- **Hourly menu pull is push-only by default**: `syncAllBranchesPetpoojaMenu` skips unless `PETPOOJA_MENU_PULL_ENABLED=true` and `PETPOOJA_MENU_URL` set. Manual staff pulls unchanged.
- **Support / privacy / grievance / nodal email** is now `tech@burgonomics.com` (owner instruction 2026-12-28, Aditya Dave; supersedes the 2026-12-16 `support@burgonomics.com` placeholder) on customer and partner legal pages.
- Branch `deliveryRadiusKm` honoured in server dispatch/checkout fee gating (HL Road 7 km); Netlify removed from runtime CORS/API fallbacks; customer rate-order route code-splits cleanly (~34 KB smaller pre-paint boot closure).

## [Unreleased] — 2026-11-30 (5% + GST commission and free delivery at Rs.300)

### Added
- **Brand commission** (GST-inclusive legacy formula; superseded 2026-12-16 by the exclusive model): 5% of the pre-GST net food value (`netFood / 1.05`) plus 18% GST on the commission, stored per order as `brandCommissionPaise` / `brandCommissionGstPaise`; the branch share is net of the customer-paid courier fee and the commission.
- **Free delivery at Rs.300**: when the gross food subtotal is at least Rs.300 the customer pays Rs.0 delivery and the brand absorbs the server courier quote (`deliverySubsidyPaise`). Below Rs.300 the customer pays the quote and the brand keeps it.
- **Settlement lines**: monthly statements and CSV now carry the courier, 5% commission, commission GST and free-delivery subsidy; the branch screen labels the line as the brand commission.
- **Checkout parity**: the customer pricing engine and the checkout fees request use the same gross Rs.300 threshold, so the cart total and the server charge agree.
- **Staging** was redeployed from the current heads: 26 functions (including the three previously missing), current Firestore/Storage rules, 45 indexes at that date (dated count — do not quote it; `firestore.indexes.json` is authoritative) and both hosting sites.

### Changed
- The old flat Rs.2,000 monthly platform fee is no longer applied to statements; the 5% + GST commission replaces it.
- Razorpay notes and the store copy now describe the net branch share and free delivery at Rs.300.

### Changed (2026-12-16 — GST-exclusive pricing model)
- **Menu prices are ex-GST.** Catalog prices exclude GST; checkout adds 5% GST on the discounted food + packaging subtotal, and delivery is untaxed. Orders store `taxModel: 'exclusive'`.
- **Commission input is already ex-GST.** The brand commission now reads the ex-GST food value directly; the GST-inclusive `netFood / 1.05` formula above is legacy.

### Changed (2026-12-17 — reviewer OTP config, cloud macOS and guarded rollout)
- **Production reviewer test phone configured and API-sign-in verified.** Through
  the Identity Platform Admin API, production `burgonomics-prod` now has **1 test
  phone number** configured (matching the owner staging test number) with a fixed
  six-digit code; the number and fixed code stay out of the repo and belong only
  in App Store Connect / Google Play review notes. An API-level
  `sendVerificationCode` + `signInWithPhoneNumber` check against production
  succeeded on 2026-12-17 (test Auth user created, no SMS sent). **Reviewer OTP
  app UI sign-in on physical Android/iOS remains NOT verified** and is still a
  blocking pre-submission item. See `client-handover/STORE_SUBMISSION_CHECKLIST.md`
  §0.4.
- **Support mailbox domain verified.** DNS MX/SPF confirms `burgonomics.com` uses
  Google Workspace (`smtp.google.com`); inbox monitoring remains an operational
  note (engineering tooling cannot read the mailbox). Partner Terms `/terms` and
  privacy pages received an internal consistency review on 2026-12-17; independent
  lawyer review remains recommended but is not a store gate.
- **Cloud macOS iOS lanes prepared.** GitHub Actions app repos retain the manual
  `ios-distribution.yml` (signed archive/TestFlight) and credential-free
  `ios-unsigned-ipa.yml` lanes on `macos-26`. `GOOGLE_SERVICE_INFO_PLIST_BASE64`,
  `GOOGLE_SERVICES_JSON_BASE64` and `RELEASE_CERT_SHA256` were populated for both
  app repos on 2026-12-17, and both unsigned cloud-macOS IPA builds succeeded.
  `MOBILE_PRODUCTION_ENV` placement: the root Android signed lane
  (`.github/workflows/android-release-aab.yml`) uses the root
  `android-release-customer` / `android-release-partner` environments; the
  partner repo itself stores no such secret; the iOS lanes depend on their own
  repo/environment secrets. Signed IPA/archive still requires
  Apple Developer Program signing secrets and a push of the latest local app code.
- **Guarded production rollout added.** `scripts/release/production-rollout.mjs`
  (`--check` / `--confirm burgonomics-prod`) fails closed on missing live Razorpay
  keys, `PETPOOJA_ONLY=true`, wrong native Firebase project, or unresolved
  FSSAI release blocker; the confirmed path swaps in the production Functions env,
  runs staff-rule/index preflights, deploys functions + Firestore using
  `firebase.json`, and checks production `/api/health`. No deploy was run on
  2026-12-17.

### Changed (2026-12-16 — store-submission docs aligned with current verified state)
- **Reviewer OTP / test-number claims corrected.** Reviewer phone test numbers and app UI OTP
  sign-in on physical Android and iOS are **NOT verified** and remain a **blocking pre-submission
  item**: the 2026-12-10 release timeline reports 0 test phone numbers in production, and
  `RELEASE_STATUS_2026-12-09.md` records that the app's own UI OTP flow was not verified on device
  (an API-level Identity Toolkit check does not prove the app UI; the emulator hit a reCAPTCHA
  timeout). The reviewer test number and fixed code must live **only in App Store Connect /
  Google Play review notes** — never in this repository, docs, chat or commits. Actual
  number/code values previously recorded in this changelog were removed; see
  `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.4.
- **Temporary legal contact (owner decision 2026-12-16).** The customer-facing privacy,
  grievance and nodal contact is now the monitored `support@burgonomics.com` mailbox. Dedicated
  privacy and nodal mailboxes do not exist yet, so those addresses are no longer printed on any
  customer legal page. `grievanceEmail` and `nodalEmail` both point at
  support@ in `src/core/constants/app.ts`; operational note: keep support@ monitored and answer
  within the printed timelines, then create the dedicated mailboxes later and regenerate the legal
  pages. This is an operational item, not a release blocker.
- **Legal-facts checklist mirrors generated `LEGAL-FACTS-NEEDED.md`:** 0 facts missing, 2 facts
  unverified (**1 release-blocking**) — (C1) the temporary support-mailbox monitoring note
  (operational, non-blocking), and (C2) per-outlet FSSAI licence (the source constant still
  holds the mask `1072XXXXXXXXXX`, which is not rendered on customer pages; **blocks release**). CIN is resolved (partnership firm, no CIN
  applies) and a named Grievance Officer/phone is not required (owner decision 2026-12-10); GSTIN
  and registered address are confirmed. The "do not submit either app" gate stays in force until
  the FSSAI fact is closed.
- **Store guide/privacy parity:** Partner-app Google Play Data Safety and Apple Privacy tables
  added separately from the Customer tables, grounded in
  `burgonomics-partner/ios/App/App/PrivacyInfo.xcprivacy` (9 declared types at the time;
  the Partner manifest dropped Precise Location on 2026-12-17 -> 8, see
  `STORE_SUBMISSION_GUIDE.md` §4; no analytics/ads/Photos),
  plus a root parity test.
- **Legal URLs / release lanes:** actual shipping paths recorded
  (`https://burgonomics-7faa8.web.app/legal/<slug>`; production base pending `deploy-hosting` with
  real `TEAM_ID`); `burgonomics.com` remains out of scope/unattached. **Play account-deletion web
  page shipped:** `/legal/delete-account` is generated into `public/legal/delete-account/index.html`
  (Customer in-app steps + email channel + Burgonomics Partner staff-account steps, linked from
  `/legal/`), staging URL `https://burgonomics-7faa8.web.app/legal/delete-account`; the live production
  URL must be confirmed after `deploy-hosting` and entered on both Play Console forms. Release notes now reflect
  `version_code`/`version_name`/`version_offset` bump automation, pinned `RELEASE_CERT_SHA256`
  certificate verification, fail-closed `configure-ios-firebase.mjs`, manual GitHub
  `ios-distribution` environment reviewers, and Partner Terms/EULA now being drafted/shipped inside the
  Partner app at `/terms` (owner decision 2026-12-16; legal review recommended, public store URL still to
  confirm).

### Fixed (2026-12-01 round 9 — phantom KOT and remaining fail-open paths)
- **Petpooja phantom KOT (critical)**: the partner gateway treated a 200 response without `success:true` as an acknowledged KOT and dropped it from the outbox. It now requires `success === true`; anything else is queued for replay, and `replayWebhook` keeps unproven entries. Addon mapping rejects missing id/name/price instead of inventing `mod_N`/`Addon`/0.
- **Server cash is fail-closed**: any delivery reaching `assertCashOnDeliveryAllowed` is refused (the server-verified zero-due lane bypasses it explicitly), and an unconfigured branch no longer defaults to cash with a ₹5,000 cap. Existing explicitly enabled counter-cash branches still work.
- **Customer fail-open edges**: missing/blank store hours show "Hours unavailable" instead of "Open Now"; unknown fulfillment and a capped branch with an unknown bill refuse COD; an unreadable cancellation timestamp no longer grants a 60-second grace.
- **CORS** now includes `https://www.burgonomics.com`, matching the Android/iOS universal-link hosts.
- **Reviewer OTP claims superseded (corrected 2026-12-16):** the test-phone entries previously here are **not verified** as reviewer access. As of 2026-12-10 the CEO release timeline reports **0 test phone numbers in production**, and `RELEASE_STATUS_2026-12-09.md` records that the app's own UI OTP sign-in on a physical Android/iOS device is **not verified** (the API-level Identity Toolkit check does not prove the app UI; the emulator hit a reCAPTCHA timeout). Reviewer phone test numbers / app UI OTP sign-in on physical Android and iOS remain a **blocking pre-submission item** (`client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.4). The reviewer test number and fixed code must live **only in App Store Connect / Google Play review notes** — never in this repository, docs, chat or commits. The actual number/code values formerly recorded here have been removed.

### Fixed (2026-12-01 production-readiness round 8)
- **Legal identity verified**: GST REG-06 confirms PANCHTATVA FOODS (partnership), GSTIN 24ABHFP6677N1ZG and the Satellite, Ahmedabad registered address. The GSTIN/address confirmations and the CIN placeholder were closed; CIN prints as “Not applicable (partnership firm)”. State at that time (superseded 2026-12-16; see above): generated `burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md` reported **0 facts missing, 2 facts unverified** — the then-proposed grievance/privacy mailboxes `privacy@burgonomics.com` and `nodal@burgonomics.com` (no proof either existed or was monitored), and FSSAI licence number per outlet (the source constant holds the mask `1072XXXXXXXXXX`, which is not rendered on customer pages). CIN is resolved (partnership firm, no CIN applies) and a named Grievance Officer/phone is not required (owner decision 2026-12-10); GSTIN and registered address are confirmed.
- **Counter cash is fail-closed**: requires a ready quote and the server's explicit `cashOnDelivery.enabled === true` within a valid ceiling. Missing fields, non-ready quotes and malformed caps can no longer open unlimited cash.
- **Outlet hours are fail-closed**: no configured schedule means CLOSED with “Outlet hours are not configured yet.”; the old 11:00–23:00 fallback is gone.
- **Petpooja KOT mapper is fail-closed**: missing order/store/customer/item/tax fields throw a typed error instead of fabricating a customer, phone, price or order id; `unitPrice` lines carry the real price; `preorder_date` uses IST.
- **Production hosting CORS**: `burgonomics.web.app`, `burgonomics.firebaseapp.com`, `burgonomics-partner-prod.web.app` and its alias are allowed.
- **Production boot**: credentials are required only for enabled integrations; Razorpay and the delivery OTP remain unconditional, so a launch with Petpooja/Borzo/Shadowfax explicitly disabled no longer demands unused keys.
- **Production Firebase started** (dated 2026-12-01 snapshot): rules, Storage rules and 45 indexes were deployed at that date (do not quote the count; `firestore.indexes.json` is authoritative); Phone Auth enabled with Blaze and authorized domains; FCM V1 enabled; Web Push key pair generated; release SHA-1/SHA-256 registered for both Android apps. Production Functions/Hosting remain blocked on the live Razorpay credentials and the owner data listed in `PRODUCTION_LAUNCH_INPUTS.md`.
- **Design**: added the franchise-deck lime `#c2d929` as `--brand-lime` for the awards field; forest green, mascot, MonstroSolid wordmark and Montserrat headings are unchanged.
- **Support WhatsApp**: the deck's verified +91 63576 80401 replaces the old hardcoded number.

### Fixed (2026-11-30 production-readiness review)
- **Legacy settlement refunds**: statements now fall back to `refundedTotalPaise` when the processed-refund map is absent, clamped to the capture, instead of treating the order as unrefunded and overpaying the branch.
- **Razorpay fail-closed**: a 200 payment-order response without a positive integer `amountPaise` is refused; zero-due orders never emit a synthetic gateway success; a success callback with no signature is a failure, not `unsigned_test`; test-runner simulation cannot run in a production bundle.
- **Checkout identity**: the reuse fingerprint now includes line customizations/modifiers/notes, order notes, fulfillment instructions, table number and WhatsApp consent, so changed order content cannot reuse a stale gateway draft. The fabricated client `chk_...` checkout token was removed; the backend never read it.
- **Release environment**: `isDev()` now requires a non-release bundle, so a production build with `VITE_APP_ENV` unset no longer exposes `window.useAuthStore`, debug logging or “Demo payments” copy.
- **Partner dev surfaces**: the Petpooja Test Lab button/modal and admin notification fixture rows are `import.meta.env.DEV` only; `PorterDispatchCard.allowInHouse` defaults closed.
- **Store lookup**: a Firestore read failure returns `STORES_UNAVAILABLE` instead of a false “store not found”; tip language was removed from terms/FAQ while tipping is pinned to zero.
- **Dependency audit**: the `@grpc/grpc-js` override was reverted because the customer dependency policy forbids overrides outside Firestore's own `~1.9.0` range. Customer (4 high) and partner (5 high) retain transitive grpc-js advisories in the Firebase SDKs, and Functions has 8 moderate `firebase-admin`/`uuid` advisories; none are in the shipped browser bundle, so they are accepted rather than forced.

---

## [Unreleased] — 2026-11-20 (Petpooja inbound callback replies matched to the docs)

### Fixed
- **Item On/Off webhook (`/petpooja/stockWebhook`)**: the documented `itemID` is an array; the handler read one scalar, so a multi-id callback failed the doc-id guard and every id was dropped. Both shapes now normalise to a bounded id list (≤200), each id is applied through the same identity/ownership/version-precondition rules, and the batch reports one outcome (all applied / retry when any failure is retryable / `partial: n/m applied` when a permanent park blocks the rest). A replay of an already-applied toggle no longer rewrites the product; the idempotence check runs on the fresh transaction read so a concurrent staff write stays a version conflict.
- **Stock webhook reply**: now the documented `{"code":200,"status":"success","message":"Stock status updated successfully"}` (failure body `{"code":400,"status":"failed","message":"Stock status not updated successfully"}`), replacing `{"status":"success"}`. A redelivery keeps its fail-closed 503.
- **Get Store Status (`/petpooja/webhook`)**: answers the documented `{"http_code":200,"status":"success","store_status":"1","message":"Store Delivery Status fetched successfully"}` with `store_status` derived from the branch's real state (`active:false` or `acceptingOrdersStatus:"closed"` → `"0"`).
- **Update Store Status (`/petpooja/webhook`)**: applies the documented `store_status` `0`/`1` encoding to `branches/{id}.acceptingOrdersStatus` (+ `turnOnAt`, `storeStatusReason`) and answers the documented body. Idempotent; the legacy `{restID, status}` ping is still recorded and never applied; an uncredentialed shape-admitted update is recorded and refused; an unlinked `restID` or undocumented value answers `http_code:400` / `store_status:""` and changes nothing.
- **Push Menu (`/petpooja/menu-sync`)**: an ingested push now answers the documented `{"success":"1","message":"Menu items are successfully listed."}` instead of `{"success":true,"itemCount":N}`. Menu processing is unchanged; a refused unlinked outlet keeps its diagnostic body.

### Verified
- Order callback: no change needed — the documented `{restID, orderID, status, …}` shape already resolves, maps and answers 200.
- Not ours, still open: Rider Information (`rider_status_update`) returns Petpooja's SQS passthrough instead of the documented 200 body.
- Regression suite `functions/tests/petpooja.callback-replies.test.ts` (24 tests) pins the documented bodies; full Petpooja set 575/575 and functions typecheck clean.

## [Unreleased] — 2026-11-20 (Petpooja callback follow-ups, r2)

### Fixed
- **Get Store Status reachable without a credential.** The documented request is a bare `{"restID"}`; the shape allowance required a status key, so genuine vendor calls 401'd at the middleware. `verifyPetpoojaAuth` now also admits exactly that shape on `/petpooja/webhook` (`looksLikePetpoojaStoreStatusRead`: a restID, no `status`/`store_status` key, no order reference). The GET path stays read-only, an unknown `restID` gets the documented failure, and `petpooja_store_status_events.trusted` now records the real verdict (`isTrustedPetpoojaAuth`) instead of `true`. `/petpooja/stockWebhook` and `/petpooja/menu-sync` still 401 a credential-less body; every write path remains credential-only.
- **Update Store Status now actually stops and restarts customer ordering.** r1 wrote only `branches/{id}.acceptingOrdersStatus`, which no ordering path reads. The update now writes the live gate `stores/{id}.isOpen` (the field `storesService.mapStoreDoc` surfaces and `PaymentRepository` refuses to open the gateway for), keeps the branch flag in step, and mirrors into an **existing** `admin_stores` doc only. Storefront resolution is `partnerBranchId`/`petpoojaRestId`, with the customer directory's `admin_stores` fallback honoured; an unlinked or ambiguous outlet is refused with the documented failure body and nothing written. Repeated identical updates are idempotent. Precedence on this branch: the POS owns open/closed while the outlet is linked (rule A); an operator override (rule C) is the documented target. Known gap deferred to the Partner app fix wave: the Partner toggle writes only `admin_stores` and never the customer gate.
- **Item On/Off no longer answers success after truncating at the 200-id cap.** `normalizeStockItemIds` reports `{ids,total,truncated}`; an over-cap batch is refused wholesale with the real total named (nothing applied), a permanent partial is `outcome: "partial"` with `n/m applied` and the documented failure body, and `pos_webhook_audits` records `partial` plus an explicit `partial: "n/m"` field. The audit `itemId` is a capped summary (`summariseStockItemRef`, ≤96 chars) rather than the raw unbounded `itemID` array.
- **Small corrections.** `storeStatusFailure(message, kind)` — GET failures now report `kind: "get"` (they were labelled `update`). `turn_on_time` is capped at `MAX_TURN_ON_TIME_CHARS` (64) by `normalizeTurnOnTime` before it is persisted. Get Store Status answers closed when either the storefront gate or the branch flags say closed.

### Verified
- RED-first suite `functions/tests/petpooja.callback-replies.r2.test.ts` (21 tests, 13 red against r1) plus the r1 suite (24 tests) pin the new behaviour. Full Petpooja set 596/596, functions typecheck and build clean.

## [Unreleased] — 2026-11-19 (Audit remediation deployed to staging)

### Fixed & Deployed (staging `burgonomics-7faa8`, production untouched)
- **F06 staff suspension**: `users/{uid}.active` now gates every privileged path — Firestore `staffActive()` as the last conjunct of both `hasRole` arms plus the Storage `privilegedAndActive()` single-read gate, the server `requireRole` gate (`403 ACCOUNT_SUSPENDED`), and `POST /auth/suspendStaff` (one transaction, denies self-suspension, audited, `revokeRefreshTokens` secondary). Clients can no longer write `active`/`suspendedAt`/`suspendedBy`. Missing field = suspended, so staff profiles were inventoried and backfilled on staging before enforcement.
- **F24 customer cancellation**: `POST /orders/customerCancel` (server-first, non-terminal and rank ≤ `PREPARING`, no rider assigned; 409 otherwise). Rules deny direct client cancellation in all mirrors; idempotent retries; durable provider-cancel intent on rider-bearing bookings.
- **F08 uncertain dispatch create**: transport classification from the cause chain (bounded, non-enumerable `cause`, no body/credential leakage); only proven pre-send codes fail over; 5xx and unreadable bodies park as `PROVIDER_BOOK_AMBIGUOUS` before the id guards, so an uncertain booking can no longer produce a second paid courier booking. Same error shape across Borzo, Shadowfax and Porter.
- **F17 private-key resend**: an unchanged legacy private key re-sent into the public `admin_stores` document is denied — the empty `affectedKeys()` diff can no longer satisfy the public-shape test (canonical `70e620ea…9713`, byte-identical in the customer mirror; Partner's own drift preserved with the blocks LF-equal).
- **F23 refund-gateway 409**: treated as reconciliation-required uncertainty, not a rejection.
- **F04 kitchen admission**: requires the server capture marker, not `method === 'online'`; legacy fixtures were moved to an explicit non-gateway lane rather than the gate being relaxed.
- **F10 dependency-setup test**: verified 19/19 inside the unchanged 5000 ms timeout (case 9 at 46 ms); test-only import hook, no timeout or threshold changed.

### Changed
- Deployment: functions (18), hosting (both sites), Firestore and Storage rules released to staging through the reviewed rollback-aware driver in six phases; pre-deploy rollback state recorded. No commit, push or production change.

## [Unreleased] — 2026-10-02 (Spec v2.1 — Multi-Provider Dispatch Requirements & Phase 7 Plan)

### Added
- **Spec Version 2.1** (.swarm/spec.md, 2026-10-02): multi-provider delivery dispatch requirements — FR-021 cheapest-serviceable-wins routing across Borzo/Shadowfax/Porter (parallel quote fan-out bounded by DISPATCH_QUOTE_TIMEOUT_MS default 6000 ms after the branch-radius gate, tie-break borzo > shadowfax > porter, bounded booking failover, fail-closed HTTP 503 when no provider is serviceable, ₹20/10% book-time fare-drift confirmation), FR-022 fail-closed per-provider webhook HMAC verification with unknown/stale/conflicting events parked as needs_review, FR-023 Porter manual-hybrid dispatch lane (POST /dispatch/porter-manual for food-vertical API refusal), FR-024 dispatch mock-flag ban rejecting MOCK_BORZO_DISPATCH/MOCK_SHADOWFAX_DISPATCH/MOCK_PORTER_DISPATCH at production boot, plus Scenario 9, Assumptions A-007/A-008, the In-Scope dispatch bullet, and Success Criteria amendments 1/10/13.
- **Plan Phase 7 (Multi-Provider Delivery Dispatch)**: tasks 7.1 dispatch router/adapter audit against references/delivery_routing.md, 7.2 fail-closed provider webhook verification and test gaps, 7.3 partner POS manual-hybrid dispatch UI, 7.4 dispatch environment keys and mock-flag ban; the full verification suite task's dependencies extended with 7.1-7.4. *(2026-10-22: Porter has since been retired — see `086b60d`; the opt-in rule now governs 7.1/7.4 and FR-023 records are historical.)*

## [2.6.2] — 2026-09-10 (Audit Loop 1-12 Complete, 606 Tests Gate)

### Fixed & Verified
- **12-Loop Audit Campaign Closed** (all checkboxes green): swallowed errors, rules/queries/indexes, money paths, webhooks, notifications, menu pipeline, auth/RBAC/session, mock-deadcode census (5 zero-ref deletions), perf/native parity (no-op, 12 queued), logging/PII/secrets (quote-log message-only, KDS phone masked), a11y/UX dead-ends (double-submit guards, refund label, dispatch confirm, deep-link routing), adversarial re-review (all Loop-3/Loop-7 attacks hold).
- **Monorepo Test Suite (606 Total Tests Passed, 91 Suites, 0 Failures)**: functions 234/234 (23 suites), partner 151/151 (30 suites), core 221/221 (38 suites), Firestore rules 20/20 green under emulator. All three builds clean.
- **Queued (product/server calls, carried in AUDIT_LOOP_REPORT.md)**: cash-order server pricing endpoint (P0), mock-as-live-path purge, server aggregation for dashboards, query limits, iOS entitlement + keystore verify, reconciliation role normalization.

## [2.6.1] — 2026-09-09 (Quality Loop 20/20 Complete, 602 Tests Gate & Full Sweep Verification)

### Fixed & Verified
- **Monorepo Test Suite Expansion (602 Total Tests Passed, 91 Suites)**:
  - **Functions Backend**: 230 / 230 tests across 23 test suites (`auth`, `porter`, `petpooja`, `payments`, `tickets` + ticket-authz + ticket-notify, `notifications`, `e2e.flow`, `pricing.parity`, `customerCoins`, `orderBackfill`, `paymentSignature`, `webhook.replay/reject`, `webhooks.idempotency`, `fcm.notifications`, `routeValidation`, `env.failclosed`, `batch4.bridge`).
  - **Partner POS App**: 151 / 151 tests across 30 test suites (`kds`, `thermal-kot`, `porter-logistics`, `rbac`, `analytics`, `orders`, `tickets`, `settings`, `dashboard`, `order-detail`, `delivery-queue`).
  - **Customer App**: 221 / 221 tests (+18 Firestore rules) across 38 test suites (`pricing`, `cart-fulfillment`, `bogo`, `coupons`, `geofencing`, `parity`, `reconcile`, `payments`, `auth`, `support`, `benchmarks`).
- **Upstream MOP-S1/B-Series Merged**: fail-closed env (no mock literals), B3-S1 authz model, B4-S1 bridge hardening, B5-S1 ticket honesty + spam guards, B6-S1 perf/hygiene — merged with doc counts and ticket guards, conflicts resolved keeping both sides.
- **Loop 57/58 Adversarial Findings Closed**: resolveTicket double-resolution guard (409) layered over autoRefund idempotency, addTicketMessage claims-derived authz with ticket visibility checks, pinned by tests.
- **Quality Loop 20/20 Campaign Completed** (Loops 1-20: swallowed errors, Firestore rules, money paths, notifications, menu pipeline, auth/RBAC, performance, UX dead-ends, test quality, docs/config drift, indexes, logging, accessibility, resilience, type safety, secrets, notification topics, dead code, Capacitor parity, final verification).
- **UI Sweep 10-Iteration Campaign Closed** (B1-B11 ban list, zero regressions verified across core/partner at mobile 390x844 and tablet 768x1024).
- **Repository Hygiene**: Stale Netlify legacy archived (`_archive/netlify-legacy`), Petpooja barrel consolidation, 4 dead files removed, old codebase improvement report archived.

---

## [2.6.0] — 2026-09-01 (Store Publication Readiness, 404 Tests Gate & Live Gateway Hardening)

### Added & Verified
- **Master Release & Integration Guide (`RELEASE_AND_INTEGRATION_GUIDE.md`)**:
  - Full end-to-end technical specifications for Petpooja POS (V2.1.0) and Porter Logistics v1 live vs. mock operations.
  - Complete App Store Connect (iOS) and Google Play Console (Android) publishing workflows, review credentials, graphics dimensions, and Data Safety declarations.
- **Monorepo Test Suite Expansion (404 Total Tests Passed)**:
  - **Functions Backend**: 86 / 86 tests passed across 13 test suites (`auth`, `porter`, `petpooja`, `payments`, `tickets`, `notifications`, `e2e.flow`).
  - **Partner POS App**: 118 / 118 tests passed across 22 test suites (`kds`, `thermal-kot`, `porter-logistics`, `rbac`, `analytics`, `orders`).
  - **Customer App**: 200 / 200 tests passed across 33 test suites (`pricing`, `cart-fulfillment`, `bogo`, `coupons`, `geofencing`, `parity`, `reconcile`).
- **Gateway & Security Gap Closures (R6–R22)**:
  - Implemented fail-closed Porter quote validation, strict JSON error handling, branch delivery radius geofencing pre-check, and cryptographic delivery OTP verification.
  - Aligned Petpooja order push to standard nested `orderinfo` schema with `clientOrderID` deduplication and per-branch `restId` resolution.
  - Hardened Razorpay authoritative webhook handling with idempotent Route transfer locks, captured pre-checks, and caller-distinct refund keys.
  - Locked Firestore `coupons` to server-only writes and auth-gated `petpooja_offers`.

---

## [2.5.3] — 2026-08-29 (Zero-Mock Audit, Partner POS Bridge & Client Handover Package)


### Fixed & Enhanced
- **Partner POS Backend Bridge (`partnerFunctionsApi.ts`)**:
  - Eliminated client-side random string generator (`PP-KOT-...`) in `useOrder.ts` by bridging `pushToPetpooja` mutation directly to authoritative Cloud Function `/petpooja/pushOrder`.
  - Eliminated client-side sample rider picker (`sampleRiders`) in `useOrder.ts` by bridging `autoDispatchPorter` mutation directly to authoritative Cloud Function `/porter/book`.
  - Replaced stub returns in `porterDelivery.ts` (`verifyDeliveryOtp`, `manualBranchDispatch`) with live calls to Cloud Functions `/orders/verifyDeliveryOtp` and `/orders/manualDispatch`.
  - Implemented automatic Firebase Auth ID token attachment (`Authorization: Bearer <idToken>`) for all partner cloud operations.
- **Verification & Store Packaging**:
  - Re-verified all test suites: 27 backend unit tests, 74 customer app unit tests (including 611k ops/sec cart stress test), 0 TypeScript errors across all 3 packages (`functions`, `burgonomics-foundation-core`, `burgonomics-partner`).
  - Synced Capacitor Android native projects for both apps with the latest compiled web bundles.
  - Published master client handover guide `CLIENT_HANDOVER_AND_KEYS.md` with copy-paste `.env` files, webhook URLs, and a 4-day handover timeline.

---

## [2.5.2] — 2026-08-28 (Integration Accuracy & Production Quality Remediation)

### Fixed & Hardened
- **Petpooja POS Integration**:
  - Resolved `isVeg` parsing bug in the Petpooja service (the historical `petpooja.service.ts` is gone; the live bridge is `functions/src/modules/petpooja/`) removing the `|| true` tautology.
  - Aligned `pushOrderToPetpooja` to send `app_key`, `app_secret`, and `access_token` in the JSON request body matching the Petpooja POS API standard.
  - Added bidirectional `normalizePetpoojaStatus` mapping numeric codes (`-1`, `1..3`, `4`, `5`, `10`) and string statuses.
  - Enforced `timingSafeEqual` in `verifyPetpoojaAuth` webhook middleware.
  - Parallelized branch menu sync in `petpooja.scheduler.ts` with chunked `Promise.allSettled` in batches of 4.
- **Porter 3PL Logistics Integration** *(historical — Porter has since been retired, see `086b60d`; these capabilities are dormant behind `PORTER_ENABLED="true"`)*:
  - Upgraded courier dispatch payload with structured nested address and contact details schemas.
  - Implemented `normalizePorterEvent` reconciling Porter standard events (`ASSIGNED`, `IN_TRANSIT`, `DELIVERED`, `CANCELLED`, `ARRIVED_AT_PICKUP`).
  - Added 10-minute quote fee lock TTL (`validForSeconds: 600`, `expiresAt`) in backend and partner app.
  - Centralized Haversine distance and Porter 2W rate card logic in `functions/src/core/geo.ts` (the `functions/src/core/utils/geo.utils.ts` path recorded by this entry no longer exists).
- **Customer App Payments**:
  - Implemented production `RazorpayAdapter` in `burgonomics-foundation-core/src/features/payments/adapters/razorpayAdapter.ts` (the `src/core/integrations/razorpay` path recorded by this entry no longer exists) delegating to `paymentsService` with simulation and live test support.
- **Testing & Verification**:
  - Added comprehensive `e2e.flow.test.ts` validating complete lifecycle: Authoritative Pricing → Razorpay Route Split → Petpooja KOT Ingestion → Kitchen State Transition → Porter Dispatch → Webhook Lifecycle → Post-Checkout Auto-Refund.

---

## [2.5.1] — 2026-08-25 (India Security Hardening & Zero-Vulnerability Gate)

### Security & Hardening
- **Cloud Functions v2 RBAC & Auth Middleware**: Created `requireAuth` enforcing ID token verification with `checkRevoked: true`, `requireRole` supporting the custom-claim role set (this entry originally recorded a 6-tier list; the canonical set is now 8 roles — `brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`, `branch_staff`, `driver`, `customer`), and `verifyPetpoojaAuth` webhook validation in `functions/src/core/middleware.ts`.
- **API Protection**: Hardened all 15 Cloud Function endpoints with Bearer token authentication and role checking.
- **Authoritative Server-Side Pricing Engine**: Hardened `pricing.engine.ts` with real-time Firestore `products` catalog price resolution to prevent client price tampering. Capped Grill Coins loyalty burn at 20% of subtotal.
- **Firestore Security Rules Hardening**: Blocked mass-assignment of `role`, `isStaff`, `isBrandAdmin`, `isSuperAdmin`, `grillCoins`, and `loyaltyPoints` in `users/{userId}`. Restricted global catalog writes to `isBrandOwner()`.
- **Token Revocation on Role Changes**: `setUserCustomClaims` now invokes `auth.revokeRefreshTokens(uid)` upon role assignment to immediately invalidate stale tokens.
- **CORS Whitelisting**: Replaced wildcard CORS with strict domain whitelist (`burgonomics.com`, `partner.burgonomics.com`, `burgonomics.netlify.app`, `capacitor://localhost`).
- **DPDP Act 2023 Compliance**: Customer identifiers, phone numbers, and addresses are masked in developer alerts and error snapshots.
- **Resource Constraints**: Configured Cloud Functions v2 resource bounds (`maxInstances: 20`, `timeoutSeconds: 60`, `concurrency: 80`, `memory: "512MiB"`).
- **Production Sourcemap Disablement**: Configured `sourcemap: false` in `burgonomics-partner/vite.config.ts`.
- **Hosting Security Headers**: Configured CSP, HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy` in `firebase.json`.

---

## [2.5.0-Gold] — 2026-08-25 (Gold Master Release & Production Binaries)

### Added
- **Production Android Release Binaries**: Compiled and verified Release APKs and Google Play App Bundles (`.aab`) for both `burgonomics-foundation-core` and `burgonomics-partner`.
- **Specialized Core Benchmarks & Stress Suite**: Sub-millisecond calculation benchmarks for Customer 3-way cart (`549,692 ops/sec`) and Partner 5% Route Brand Royalty reconciliation (`713,674 ops/sec`).
- **Physical Device Smoke Validation**: End-to-end photo-verified live smoke test on connected Android device (`RZCX51TXRKB`) covering all 12 modules across both apps.
- **Team & Staff RBAC System**: granular permissions by custom-claim role. The original entry counted "6 tiers"; roles are exact strings, not tiers, and the canonical set is 8: `brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`, `branch_staff`, `driver`, `customer` (see `references/rbac.md` and `firestore.rules`).
- **Franchise CRM Pipeline**: 4-tab Store Network Hub with 1-tap **"🚀 Convert to Store"** workflow.
- **Real-Time Staff Chat & Kitchen Audio**: Firestore-native direct DMs, branch rooms, 1-click order/ticket reference attachments, and Web Audio QSR chime synthesizer.

---

## [2.0.0] — 2026-08-24 (Production QSR Architecture & La Pino'z Experience)

### Added
- **Firebase Functions v2**: Root `/functions` package in `asia-south1` managing Razorpay Route marketplace splits, Petpooja POS bridge, Porter logistics dispatch (historical; Porter later retired via `086b60d`), and 3-tier ticketing escalator.
- **La Pino'z QSR Mobile Experience**: 3-Way Fulfillment header (Delivery, Takeaway, Dine-In), 1-Tap Quick Add, 3-column Explore Menu grid, Floating Mini-Cart bar, and Animated Order Tracker.
- **Partner Operations POS App**: Live KOT stream, manual rider booking (dispatch panel; historical "manual Porter rider booking" wording), 3-tier ticket resolution, and Dev Diagnostics console.
- **Strict 60-30-10 Design System**: Complete design tokens in `:root` and `.dark` with WCAG 2.2 AA / AAA contrast.

### Fixed
- **Store Cards**: Clean readable cards with `bg-surface` contrast in light and dark mode.
- **Category Tabs**: Added `overflow-hidden` and `rounded-full` to eliminate pill rendering overflow.
- **Dual-Axis Momentum Scrolling**: Resolved touch delegation across horizontal rails and vertical feed.

---

## [1.0.0] — 2026-08-21 (Phase 1 Baseline)

### Added
- Firestore security rules with custom claims (`brand_owner`, `branch_manager`, `cashier` — the last two are the legacy alias names; they map to `branch_owner` / `branch_staff`, and the canonical stored roles are the 8 listed in `references/rbac.md`).
- Server-side pricing engine with 5% GST and tamper-proof verification.
- Capacitor mobile initialization (`com.burgonomics` and `com.burgonomics.partner`; `com.burgonomics.app` in older handover prose is stale).
