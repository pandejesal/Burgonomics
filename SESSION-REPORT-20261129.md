# Session report - release verification, Burgonomics customer + partner (rounds 1-4)

Brief: `prompts/TRIPLE-VERIFY-RELEASE-20261128.md`.
Orchestrator/area lead: Claude Opus 5.5 in OpenCode (`anthropic/claude-opus-5.5`). The brief named
`deepseek-v4.1-flash` as orchestrator; the three verifier roles were staffed as the brief specifies and none of
them was the orchestrator, so every verdict below is independent of it.

Evidence root: `.session-evidence/20261129/` (kept out of git with `.git/info/exclude`). Every test/build ran
through `_tools/slot-run.ps1`: heavy jobs hold the exclusive `CHECK-SLOT-R1.json` slot for their whole lifetime,
the real process exit code is recorded, and each run is appended to `runs.jsonl`.

**Merged and pushed â€” final state**

| Repo | `main` now | Round-1 head | Round-2/3 head | Round-4 head | Round-5 head | Round-6 head |
|---|---|---|---|---|---|---|
| Monorepo (backend, rules, store docs) | **`edfb4bf`** | `17e220d` | `ab7e71c` | `1468351` | `0c8f333` | `edfb4bf` |
| Customer (`pandejesal/Burgonomics-App`) | **`8fee20e`** | `1ec1015` | `b7e3dec` | `97edeef` | `3c579ca` | `8fee20e` |
| Partner (`pandejesal/Burgonomics-Partner`) | **`46db771`** | `3f8ce68` | `d8f6656` | `29a554c` | `f676b5c` | `46db771` |

Rounds 1-2 were fast-forward pushes of `integrate/session-20261129`; rounds 3-4
were merged `--no-ff` from per-fix branches. No history was rewritten and no
force-push was used.

---

## 1. Round 2 â€” who checked what

| Area | Verifiers | Result |
|---|---|---|
| **I Cross-cutting** (privacy, mocks, contrast, a11y, performance, dead code, honest copy) | Hy4 + HungerG (both, independently) | I2 clean on both. I1 privacy **contested** (Hy4 PASS, HungerG High) â€” resolved by reading the code: HungerG right. I3/I4/I7 FAIL on both â†’ fixed. I5/I6 FAIL (Low/Medium) â†’ recorded, not changed. |
| **D Partner native** (second pass) | HungerG | D1 PASS (contested vs round 1), D8 PASS, D10 FAIL, D14 FAIL High â†’ D10/D14 fixed; D1 arbitrated by APK evidence â†’ fixed; D8 accepted. |
| **H Release artifacts** (second pass) | HungerG | H1, H9 PASS; H2 BLOCKED; H3 NOT-VERIFIED; H4â€“H8 FAIL â†’ H8 icon fixed in-repo; the rest are store-console/data items. |
| **C customer logic** | round-1 third verifier (deepseek) | 6 confirmed Mediums/Highs â†’ all fixed this round. |
| **E partner logic** | round-1 second verifier | E9 fixed in round 1; E6, E10 fixed this round; E2/E3/E5 recorded. |

## 2. Round 2 defects confirmed and fixed

Each fix has a test that failed before it and passes after, plus a real exit code.

| id | Sev | Defect | Fix | Proof |
|---|---|---|---|---|
| **C6** | Med | The â‚¹149 delivery minimum lived only in `/payment`'s preflight; `/checkout` â†’ `createPaymentOrder` â†’ gateway never checked it, and the **server had no minimum at all** â€” a â‚¹99 delivery basket was charged. | Server: `deliveryMinimum.ts` + gate in `createPaymentOrder` before any stamp/coupon/gateway. Client: same `checkMinimumOrder` gate in `cartRepository.validateCart()`. | server 6 tests RED (â‚¹99 basket charged) â†’ 6/6; neighbours 51 files/501; client 4 tests RED 2/4 â†’ 12/12; typecheck 0 |
| **C2** | Med | The modal opens with the **server-supplied** `order.keyId`, but the only key gate inspected `VITE_RAZORPAY_KEY_ID`; a staging build accepted an `rzp_live_*` key. | `liveKeysAllowedForBuild()` mirrors the test-key rule; live keys refused in a staging bundle, production unchanged. | 7 tests, RED 1/7; typecheck 0 |
| **C5** | Med | Client mapped a missing `inStock` to sellable (test pinned it as "server parity"), while all three server money paths sell only `inStock === true` and never read `isAvailable` â€” item shown, added, refused at Pay. | Client answers exactly what the server prices. | 6 tests, RED 2/6; menu+cart 43 files/277; customer unit 353/2958 |
| **C8** | Med | `/offers` pre-validated a coupon with no cart lines; the quote refused locally with `CART_EMPTY`, so no manual code could ever apply on that screen. | Removed the redundant pre-validation; `applyPromo` sends the real lines. | 3 tests, RED 1/3 |
| **C10** | Med | No app-lifetime auth listener: a revoked token/disabled account left the store `authenticated` with protected routes rendering until reload. | `sessionWatch` (`onIdTokenChanged`) + `authStore.expireSession()` â€” local-only, idempotent, uid-guarded. | 5 tests, RED (module absent); auth suites 9 files/95; typecheck 0 |
| **I1** | High | `device_tokens` uses the raw FCM token as its document id, and the deletion cleanup logged `doc.id` on every failed delete â€” a live push credential in the logs. | Log names the uid only; the 8-char prefixes in register/unregister removed with the helper. | cleanup test RED (id printed) â†’ 6/6; neighbours 4 files/41 |
| **D14** | High | Partner `PrivacyInfo.xcprivacy` omitted PhysicalAddress, PreciseLocation and PurchaseHistory although the app renders all three. | Declared (linked, app functionality, not tracking); digest re-reviewed. | `scripts/test_ios_privacy.py` RED 3 failures â†’ 10/10 |
| **D10** | Med | Nothing held the KDS screen awake: tablet sleeps, page frozen, no chime. | `installKeepAwake` scoped to `KDSPage`; re-acquires on visibility; no-op when unsupported. | 5 lifecycle tests; KDS suites 33/33; typecheck 0 |
| **D1** | High | Merged APK carried AD_ID, ads-attribution, install-referrer, boot, wake-lock and exact-alarm permissions with no shipped use. | `tools:node="remove"` for all seven, like the existing location removals. | `aapt2 dump permissions` on the rebuilt signed APK: only INTERNET/NETWORK_STATE/VIBRATE/POST_NOTIFICATIONS/c2dm remain |
| **I3** | Med | `--color-error` #DC2626 = 4.10:1 on #0A0A0A (3.60:1 on #1A1A1A), under 4.5:1; the token suite never covered it. | #F87171 (6.77:1+). | token test RED 4.0995 â†’ 25/25 |
| **I4** | Med | Unnamed/dead controls in active surfaces. | `DeliveryOtpModal` close: `aria-label` + `type`; the webhooks "Eye" button had **no handler at all** â†’ removed. | 4 files/41; lint 0 |
| **I7** | Med | UI promised an "instant refund" (refunds are reviewed), unconditional cash-on-delivery (launch is prepaid), and WhatsApp status messages (no sender). | Copy corrected to what the system does; legal page regenerated. | 3 source pins; 11 files/133; typecheck 0 |
| **E6** | Med | Settlement rows rounded paise (â‚¹1,235) while the payment form on the same screen showed â‚¹1,234.56 â€” copying the row overstated the payment. | Paise kept when present, compact for whole rupees. | 10 tests, RED â‚¹1,235 â†’ exact; 26 tests across adjacent suites |
| **E10** | Med | A failed `petpooja_sync_logs` read returned `[]`, so an outage rendered as "No sync logs recorded yet". | Gateway rethrows; page shows a "could not load â€” not an empty ledger" state. | 2 tests, RED (resolved `[]`) â†’ green |
| **H8** | Med | Play listing icons were 1024Ã—1024 RGB; Play requires 512Ã—512 32-bit. | 512Ã—512 RGBA icons generated from the source art; checklist updated. | PNG header check: 512Ã—512, depth 8, colour type 6 |

## 3. The green bar â€” round 2 (final tree)

Full bar (`bar.ps1 -Phase round2`) over all three repos, then `-Phase round2b` for partner after E6/E10.
Exit codes are real; counts come from the vitest JSON/console summary.

| Gate | Result |
|---|---|
| backend `tsc --noEmit` | **0** |
| backend `npm test` | **0 â€” 324 files / 3,423 tests (3,417 pass, 6 skipped)** |
| backend `npm run build` | **0** |
| backend rules emulator, all 9 suites (`test:firestore-rules:all` + 4 single lanes) | **0** â€” 9 files / 51 tests |
| backend storage rules | **2** â€” 18/19; F06-b BLOCKED (pre-existing cross-service limitation) |
| customer `tsc --noEmit` | **0** |
| customer `npm run lint` | **0** (0 errors; 129 warnings) |
| customer `npm test` | **0 â€” 353 files / 2,958 tests** |
| customer rules gate | **0** â€” 332/332 on the deployed bytes |
| customer web + mobile staging builds, bundle scan | **0** â€” STAGING-OK (`burgonomics-7faa8` only) |
| customer `cap sync android` + `bundleRelease assembleRelease` | **0** â€” AAB 23,837,085 B `00b2afaaâ€¦`, APK 24,284,866 B `e7382560â€¦` |
| partner `typecheck` / `typecheck:test-harness` | **0 / 0** |
| partner `typecheck:new-tests` | 1 â€” pre-existing missing `@types/jsdom` (E11, unchanged) |
| partner `lint` | **0** (0 errors) |
| partner `npm test` | **0 â€” 273 files / 2,228 tests** |
| partner web + mobile staging builds, bundle scan | **0** â€” STAGING-OK |
| partner `cap sync android` + `bundleRelease assembleRelease` | **0** â€” AAB 28,525,792 B `5adc5d2eâ€¦`, APK 29,007,910 B `1d71e42câ€¦` |

The `customer-lint=1` in the first round-2 run was my own formatting (a JSX line wrap in the new consent
copy). `npx prettier` was not used blindly: the wrap was corrected by hand and lint re-run green (exit 0).

## 4. CI on GitHub after round 2

| Workflow | Result |
|---|---|
| Monorepo `Functions CI` | **success** on `99f1a91` (run 46270826889) and again on `f8cb1f6` after the pins were bumped to the round-2 app heads (run 46270945267) |
| Customer `CI` | **success** on `b7e3dec` (run 46270806349) |
| Customer `iOS Build (Capacitor)` | **success** on `b7e3dec` (run 46270806306) â€” simulator build job; the launch-smoke job was skipped in this run (it ran and passed in the round-1 run 46235200668) |
| Partner `CI` | **success** on `2cf6326` (run 46270817818) |

## 4b. Round 3 â€” continuous verification and the flaws found after the report

Started from the round-2 heads and asked "what is still wrong". Two gaps were
closed in code, a flaw hunt ran, and CI now proves the rules themselves.

**Run the rules in CI (the biggest latent gap).** The nine Firestore-rules
emulator suites existed but ran on one machine and in no CI. `functions-ci.yml`
now has a separate `firestore-rules-emulator` job: JDK 21, Node 22, a **pinned**
`firebase-tools@15.34.2` (the CLI is deliberately not a package dependency),
then `npm run test:firestore-rules:all` against demo project ids, with no
secrets. Two CI iterations were needed and the logs are the proof: the first
failed `firebase: not found` (the CLI was only ever installed globally), the
second `firebase-tools no longer supports Java before 21`. Green run
**46313443334**: emulator job **9 files / 51 tests**, build-and-test
**325 files / 3,425 tests (7 skipped)**. `tests/ci.functions-workflow.test.ts`
pins the job, the JDK 21, the pinned CLI and the absence of `secrets.`.

**Hosting was granting more than the apps use.** The partner console allowed
`checkout.razorpay.com` / `*.razorpay.com` as script and frame sources and
granted itself geolocation, although it never opens the checkout, has no external
script and uses no browser geolocation (its Android manifest strips location).
It is now `script-src 'self'`, no payment frame/connect, and an empty
Permissions-Policy (`camera=(), microphone=(), geolocation=()`); printing still
works through the default-src 'self' frame rule. The customer storefront granted
`camera=(self)` with no camera code at all (no `getUserMedia`, no capture input);
camera and microphone are now denied there, geolocation stays. New
`tests/ci.hosting-headers.test.ts` pins both; the existing
`deploy.config.test.ts` pin was re-reviewed with the intentional change.

**The rest of I4.** The round-2 fix named the two controls the verifier cited; a
scan found twenty-two more icon-only buttons with no accessible name (twenty-one
modal closes plus the dashboard refresh). All now carry `type` and an
`aria-label`, and `tests/icon-button-labels.test.ts` scans `src/` so a new one
fails in CI.

**E3 (Medium, was an owner item).** `/users` admits `support` and
`regional_manager`, but every staff mutation requires `brand_owner` or
`developer` (`/staff/invite`, `/auth/assignRole`, `/auth/revokeRole`,
`/auth/suspendStaff`). The page rendered invite/Edit/Suspend/Revoke for everyone,
so those roles got a 403 after tapping. The page now hides the invite button and
passes `canManage` to the table, which renders no action cell otherwise. RED 3/5
before.

**Dependency audit (recorded, not force-fixed).** `npm audit --omit=dev`:

| Repo | Finding | Evidence and decision |
|---|---|---|
| customer, partner | **high** `@grpc/grpc-js` â‰¤1.13.5 (GHSA-m9gg-hp2v-232j, GHSA-f596-whhp-79r4), via `@firebase/firestore`'s `~1.9.0` pin | Not in the shipped bundles: 0 of 79 customer JS files, 0 of 69 partner JS files contain `grpc-js`/`callCredentials` (browser Firestore uses WebChannel). Fix needs the SDK to move its pin (or an unsupported override), so it stays an owner item, not a release blocker. |
| backend | moderate `uuid` <11.1.1 (GHSA-w5hq-g745-h8pq) via google-gax/teeny-request | Only reachable by a caller that passes a `buf` to v3/v5/v6; none does. The audit's only fix is a `firebase-admin` major. Recorded. |

**Gates after round 3**: backend 325 files / 3,425 tests (7 skipped) + build 0 +
emulator 9/51 in CI; partner 275 files / 2,234 tests, typecheck 0, oxlint 0
errors; customer untouched (still `b7e3dec`, CI green). CI: Functions **success**
(46313443334), partner CI **success** on `d8f6656` (46312759814).

## 4c. Round 4 - the last open code and release gaps (2026-11-30)

Round 4 started from the round-3 heads and asked what was still genuinely open.
Four code defects, one privacy claim and two workflow gaps were fixed, and the
store docs and CI pins were brought back in line with the code.

### Customer (`pandejesal/Burgonomics-App`, `97edeef`)

- **I4 / a11y scanner.** The round-3 icon-button test stopped at the first `>`,
  including the one in `onClick={() => ...}`, so it read the rest of the tag as
  button text and missed unnamed buttons. Replaced it with a brace/quote-aware
  scanner plus regression cases for the scanner itself; it found the
  payment-abandonment close button, which now has an accessible name.
- **iOS release without a Mac.** `ios-distribution.yml` now has an opt-in
  `upload_to_testflight` input and a final step that uploads the single exported
  IPA with `xcrun altool --upload-app --type ios`. It is gated on the input,
  holds only the App Store Connect key, writes it under `./private_keys` with
  `umask 077`, and removes it by trap on exit. It does not submit for review.
  The distribution pins were narrowed to allow exactly that step; every other
  store/signing path stays forbidden.
- **`ios-build.yml` correction.** Round 1 had wired `APPLE_TEAM_ID` into the
  simulator lane, which is credential-free by contract and had failed
  `validate-ios-workflow` test 43 on `main` since then. The block is removed;
  the release lane still passes `TEAM_ID` for the AASA generator.
- **H5 camera.** `CreateTicketForm` ships `<input type="file" accept="image/*">`.
  WKWebView offers "Take Photo" and crashes without
  `NSCameraUsageDescription`; the string is added and the form/plist pair is
  pinned. No photo-library key is added (that option needs none).
- **H5 privacy manifest.** Edit Profile optionally stores date of birth and
  gender; `PrivacyInfo.xcprivacy` now declares
  `NSPrivacyCollectedDataTypeOtherDataTypes` (linked, not tracking, app
  functionality), and the reviewed digest/name pin in `test_ios_privacy.py`
  matches.
- **Privacy copy.** The policy names date of birth and gender instead of
  dietary preference; the static legal pages and `LEGAL-FACTS-NEEDED.md` were
  regenerated.
- **Flake.** `PaymentMethodList.offline.test.tsx` warms its module graph in
  `beforeAll` instead of raising the 5 s timeout; module state is still reset
  per test. Two consecutive runs of the reproducing command are green.
- **CI.** `ci.yml` now runs the native/release static guards
  (`scripts/*.test.{cjs,mjs}`), which previously ran in no CI, and the pinned
  web-step list is updated.

Gates: `tsc` 0; lint 0; **354 files / 2,967 tests**; scripts 162 pass / 1 skip;
`build --mode staging` 0; privacy 12 OK; `validate-ios-workflow` 49/49.
CI: **46339362875 success** (web, rules emulator, Android debug, gitleaks) and
**46339362872 success** (iOS simulator; launch smoke skipped).

### Partner (`pandejesal/Burgonomics-Partner`, `29a554c`)

- **E5 refund bounds.** The form only checked whole rupees and the 1,00,000 cap,
  so it accepted 400 against an order with 300 left; the server refused it with
  `REFUND_EXCEEDS_REMAINING` and the operator had never seen the 200 already
  returned. `refundableBalance()` mirrors `autoRefund` (gateway capture,
  `max(refundedTotalPaise, ledger)`), `useRefundableBalance()` reads the raw
  order doc, the ticket screen shows captured/refunded/remaining, and the
  validator refuses above the remainder with the numbers. The server remains
  authoritative. 5 files / 33 tests.
- **E2 status jumps.** Every stepper circle was a live button, so one tap moved
  a placed order straight to Picked Up/Served and the Dispatched circle skipped
  the rider check. Circles now act only on the adjacent step, the forward circle
  obeys `canAdvanceToDispatched`, and each has an aria-label. The server already
  enforced the money/handover rules; this closes the kitchen-sequence gap in the
  UI. 3 files / 16 tests.
- **I4.** The corrected scanner found 14 unnamed icon buttons; all are labelled.
  4/4.
- **I6.** Deleted unrouted `AdminMarketingDashboard.tsx` (nothing imports it).
- **E11.** Added exact `@types/jsdom@30.0.0` for the installed jsdom 30;
  `typecheck:new-tests` is 0.
- **H5 analytics.** Removed `firebase-analytics` from
  `android/app/build.gradle`; `MainActivity` needs only `FirebaseApp` from
  `firebase-common`. Release build succeeds; the APK permissions are only
  INTERNET, ACCESS_NETWORK_STATE, VIBRATE, POST_NOTIFICATIONS, C2DM RECEIVE and
  the app's dynamic-receiver permission; the dex has no `FirebaseAnalytics` or
  GMS measurement classes (only `firebase-common` connector references).
- **iOS/CI.** The same opt-in TestFlight step and narrowed pins; `ci.yml` runs
  the static guards.

Gates: typecheck 0; new-tests 0; oxlint 0; **278 files / 2,262 tests**; scripts
99 pass / 2 skip; `gradlew bundleRelease assembleRelease` **BUILD SUCCESSFUL**.
CI: **46340792944 success** (web, Android debug, gitleaks, iOS simulator; signed
AAB skipped because release signing is owner-gated).

### Monorepo (`1468351`)

- **H4.** Customer copy no longer promises delivery COD: delivery is prepaid,
  cash only at the counter for takeaway/dine-in. The 32-character iOS subtitle
  is replaced by `Pure-veg burgers, direct` (24/30), consistently in the draft
  and guide. The `store-listing-honesty` guard now requires "cash at the
  counter"/"prepaid" and forbids COD inside the paste-ready blocks.
- **H5 docs.** The data inventory matches the manifests/permissions: 11 Apple
  data types including OtherDataTypes, camera string for support photos, no
  analytics/Crashlytics SDK, partner permission set without AD_ID/ads-services/
  install-referrer, and no avatar-upload claim.
- **iOS handover.** `client-handover/STORE_SUBMISSION_CHECKLIST.md` replaces the
  Mac/Xcode/Transporter section with the GitHub Actions dispatch + optional
  TestFlight path, naming the real inputs, variable and secrets, and stating
  that review submission remains manual.
- **Pins.** `functions-ci.yml` points at customer `97edeef` and partner
  `29a554c`; `functions/tests/ci.functions-workflow.test.ts` 7/7.
- H8 was already fixed (both Play icons are 512x512, bit depth 8, colour type 6;
  feature graphics 1024x500). H9 release notes remain from round 2.

Gates: `store-listing-honesty` 6/6; functions pin test 7/7; `git diff --check`
clean.

## 4d. Round 4 independent review and follow-up

Muse Spark 1.3 Contributor reviewed the full round-4 diff and the two app
commits. It confirmed the shipped code paths but found two genuine blockers and
several should-fix gaps; all were fixed and re-verified.

**Blocking findings**

- The customer legal bundle still promised "Cash on delivery: pay the rider in
  cash" and a full COD refund section, even though checkout is delivery-prepaid
  only. Rewritten to prepaid delivery + counter cash; the static legal pages
  were regenerated; a bundle-wide guard now fails on COD in
  `src/features/legal`/`public/legal`. Customer `2059cea` / merge `f784b2b`.
- The partner refund form fabricated a balance for COD/unpaid orders by falling
  back to the priced total, while the server refuses them with
  `NO_CAPTURED_PAYMENT` before cap math. `refundableBalance` now requires a
  captured Razorpay payment id. Partner `95f13f6`.
- Follow-up: the prefill for a non-whole-rupee remainder produced "199.5",
  which the whole-rupee validator rejects. It now floors to whole rupees and
  discloses the sub-rupee remainder; the hook also treats `isRefetchError` as
  no balance. Customer `1fffb15` / merge `97edeef`; partner `34842a1` / merge
  `29a554c`.

**Should-fix findings (all fixed)**

- Legacy `refundId`/`refundAmount` rupee receipts are folded into the refunded
  total only when the ledger does not already represent them; the full-intent
  terminal shape consumes the capture; the capture fallback now matches the
  server's `pricing.grandTotal`-only rule.
- The stepper test now exercises the real `canAdvanceToDispatched` gate, not a
  `riderName` mock; `accepted` is mapped to the placed step and quarantine/
  unknown statuses are fail-closed with no current step and no controls.
- On a partially refunded order, the full-refund option is disabled, the form
  opens on the remainder, and a submit guard refuses a stale full selection.
- Both iOS distribution headers now describe the opt-in TestFlight upload, and
  `umask 077` runs before the key directory is created.

**Final gates after the follow-up**: customer 354 files / 2,967 tests, tsc 0,
lint 0, build 0, scripts 162/1, legal 57/57; partner 278 files / 2,262 tests,
typecheck 0, new-tests 0, oxlint 0, focused 31/31, scripts 99/2; monorepo
functions pin 7/7 and store-listing honesty 6/6.

**Final CI (2026-11-30):** customer CI **46347380258 success** and iOS Build
**46347380302 success** on `97edeef`; partner CI **46347390693 success** on
`29a554c` (signed AAB skipped because release signing is owner-gated); monorepo
Functions CI **46347455661 success** on `1468351` (build/test + rules emulator).
Gitleaks is green in both app runs.

## 4e. Round 5 - 5% + GST brand commission and free delivery at Rs.300

Owner decision 2026-11-30: the brand takes 5% commission on the pre-GST net
food plus 18% GST on the commission; delivery is free for the customer when the
gross food subtotal is at least Rs.300, and the brand absorbs the courier quote.

**Pricing (`functions/src/modules/payments`)**

- New `brandCommission.ts` (5% + 18% GST) and `taxRates.ts` (GST 5%, commission
  5%, commission GST 18%, threshold 30,000 paise).
- `pricing.engine.ts`: commission on `netFood / 1.05` (GST-inclusive legacy formula; superseded 2026-12-16 by the exclusive model); branch share = total -
  customer-paid courier - commission; free delivery at gross food â‰¥ Rs.300;
  `deliverySubsidyPaise` records the brand's courier cost; the customer pays
  Rs.0 delivery.
- `checkoutFees.ts`: accepts the gross cart value and returns Rs.0 delivery at
  the threshold for display; the persisted quote still stores the real courier
  fare and order creation re-prices from the catalog.
- Legacy orders without `freeDeliveryThresholdPaise` are re-priced with the
  waiver disabled, so an old agreed total does not flip to a mismatch.

**Settlement (`functions/src/modules/settlements`)**

- The flat monthly fee is no longer applied. `net payable = online net -
  customer-paid courier - 5% commission - 18% GST on the commission`.
- Commission and courier are pro-rated on partial refunds and zero on a full
  refund; a free-delivery courier cost is reported as a brand subsidy, never a
  branch debit.
- The statement/CSV carry `courierFeePaise`, `brandCommissionPaise`,
  `brandCommissionGstPaise`, `deliverySubsidyPaise`; the partner screen labels
  the line as the brand commission.

**Client**

- The customer pricing engine waives delivery at the same gross Rs.300
  threshold; the checkout fees request carries the gross cart value; the cart
  total and the payment amount stay in parity.
- The partner settlement type/screen show the commission instead of the flat
  fee.

Gates: functions 326 files / 3,435 tests; customer 354 / 2,969; partner 278 /
2,262; typecheck, lint and build 0 in all three.
CI: customer **46398181748** (CI) and **46398181625** (iOS Build) success on
`3c579ca`; partner **46398237419 success** on `f676b5c` (the feature-branch run
**46398227927** also finished green after re-running the Android job that hit a
transient Maven Central HTTP 429); monorepo Functions CI **46398549919 success**
on `6cd9bd2` and **46400483442 success** on `0c8f333`.

## 4f. Round 6 - staging refresh and launch cleanup (2026-11-30)

- **Staging redeployed from the current heads.** `firebase deploy` to
  `burgonomics-7faa8` now has **26 functions** (the three previously missing â€”
  `onAdminStoreDirectoryStatusGuard`, `onBranchWrittenSecretsMirror`,
  `sweepAwaitingCaptureOrdersJob` â€” were created), current Firestore/Storage
  rules, 45 indexes at that date (dated count — do not quote it; `firestore.indexes.json`
  is the source of truth and `scripts/verify-firestore-indexes.mjs` checks a project),
  and both hosting sites. `/health` returns 200.
- **Staging legal copy verified live:** privacy has **0** `cash on delivery`/COD
  hits, **1** `date of birth` hit, and no `dietary preference`. The
  â€œnot publishableâ€ banner remains until the owner supplies the missing FSSAI,
  CIN/GSTIN and grievance facts.
- **In-house rider path hidden in the live queue.** The pilot has only Borzo and
  Shadowfax, so `DeliveryQueuePage` passes `allowInHouse={false}` and does not
  render the assignment modal; the card still supports branches that later have
  riders. Rider-required copy now points only to the courier queue.
- **Production Firebase alias/targets added** (`.firebaserc`): `production` â†’
  `burgonomics-prod`, customer site `burgonomics`, partner site
  `burgonomics-partner-prod`. No production deploy was performed.
- **Runbooks/store copy aligned:** free delivery at Rs.300, 5% + GST commission,
  Porter retired, `branch_secrets/{branchId}.petpoojaStoreId`, staging deployed,
  iOS without a Mac, daily backups; changelog entry added.
- **Fresh signed Android artifacts** built from the current heads and verified:
  customer APK 24,285,150 B SHA-256 `b1b582daâ€¦4eaf0599`, AAB 23,837,395 B
  SHA-256 `4be3889bâ€¦c16f8ec`; partner APK 27,088,314 B SHA-256
  `c1b62079â€¦513aa3f0`, AAB 26,597,854 B. Both point at staging
  `burgonomics-7faa8`; signers match assetlinks (`153f300dâ€¦e5cd54` /
  `25c963bcâ€¦c3cfd7`). The customer APK still carries the
  `rzp_test_<redacted>`, so online payment remains blocked; counter cash, KDS
  and the free-delivery display are installable.
- **Android launch smoke:** the fresh customer APK installed on the
  `burgonomics_e2e` AVD (Android 14) and `com.burgonomics/.MainActivity`
  rendered the â€œChoose a storeâ€ screen with Delivery/Takeaway/Dine-in and the
  location prompt. No app FATAL. The headless emulatorâ€™s own System UI ANR is an
  emulator resource limit, not an app crash.
- **Native Network bug fixed:** the first launch logged
  `"Network.then()" is not implemented on android` because
  `loadNativeNetworkClient()` resolved with the Capacitor plugin proxy (which is
  thenable). It now returns a plain wrapper; the rebuilt APK launches with
  **0** occurrences and **0** fatal errors. A regression test uses a thenable
  plugin mock.

Gates: full suites remain green (functions 326 / 3,435; customer 354 / 2,970;
partner 278 / 2,263); partner typecheck/lint 0; store-listing honesty 6/6;
staging deploy exit 0; staging functions 26; staging privacy checks above.

Final CI on the round-6 heads: customer **46411098996** (CI) and
**46411099235** (iOS Build) success on `fcf1049`; partner **46405574537
success** on `6f0e412`; monorepo Functions CI **46411212708 success** on
`6357ab8`.

## 4g. Round 7 - production-readiness audit and fail-closed hardening (2026-11-30)

Three independent read-only audits ran in parallel: **HungerG Free** on the
customer app, **Hy4 Flash Free** on the partner app, and **Muse Spark 1.3
Contributor** as reviewer. They found 4 customer blockers, 1 partner blocker,
3 reviewer blockers, plus should-fixes. The owner-blocked legal placeholders
were confirmed and left as a launch gate; everything else that could be fixed
in code was fixed and tested.

### Fixed

- **Settlement legacy refunds** (reviewer blocker): `refundedPaiseOf` now falls
  back to the cumulative `refundedTotalPaise`, clamped to the capture, when the
  processed-refund map is absent. The old code returned 0 despite promising a
  fallback, overstating online net, courier and commission and overpaying the
  branch. Regression test: 50,000 collected / 12,500 refunded.
- **Payment fail-closed** (customer blocker + reviewer blocker): a 200 order
  response without a positive integer `amountPaise` is refused (missing and zero
  tested); zero-due orders no longer emit a synthetic `pay_zero_charge` success
  (the server's `createCashOrder({ zeroDueOnly: true })` owns that path); a
  gateway success without a signature fails; test-runner simulation is blocked
  in production builds; canonical paise decides zero-charge.
- **Checkout identity** (customer blocker): the reuse fingerprint includes line
  customizations/modifiers/notes, order notes, fulfillment instructions, table
  number and WhatsApp consent, so changed order content cannot reuse a stale
  gateway draft. Test: changing kitchen notes creates a second gateway order.
- **Fabricated checkout token** (customer should-fix): removed the client-minted
  `chk_<random>` token; the backend never read it. The cart still blocks an
  empty basket before navigation.
- **Release environment** (customer blocker): `isDev()` requires a non-release
  build; the auth-store window hook, demo-payment copy and payment diagnostics
  now use Vite's static `import.meta.env.DEV`, so the staging bundle contains
  **0** `window.useAuthStore`, **0** `Demo payments`, **0**
  `online payment will simulate`, **0** `pay_zero_charge`, **0**
  `unsigned_test` hits.
- **Gateway telemetry** (customer should-fix): payment failure logs carry only
  the bounded error code, never provider descriptions that can include card
  fragments.
- **Store lookup** (customer should-fix): reads that throw return
  `STORES_UNAVAILABLE`, not a false "store not found".
- **Tip copy** (customer should-fix): terms/FAQ no longer promise a rider tip
  while the transport pins it to 0; the honesty tests now assert the copy does
  not offer a line the checkout cannot charge.
- **Partner dev surfaces** (partner blocker + should-fix): the Petpooja Test Lab
  button/modal and admin notification fixture rows are DEV-only; a production
  build contains 0 `Petpooja Test Lab` hits. `PorterDispatchCard.allowInHouse`
  (a legacy component name; Porter dispatch itself is retired) defaults closed
  and a test proves the card without the prop shows no in-house controls.
- **Dependency audit**: the attempted `@grpc/grpc-js` override was reverted
  because the customer dependency policy forbids overrides outside Firestore's
  own `~1.9.0` range. The remaining advisories are transitive `grpc-js` paths in
  the Firebase SDKs (customer 4 high, partner 5 high) plus 8 moderate
  `firebase-admin`/`uuid` advisories in Functions; none are in the shipped
  browser bundle. They are recorded as accepted, not forced.

### Verified

- Customer: lint 0 errors; 355 files / 2,973 tests (final gate).
- Partner: lint 0; 278 files / 2,265 tests; typecheck 0.
- Functions: build 0; 326 files / 3,435 tests passed, with one unrelated 5s
  timeout that passed alone on rerun (45/45).
- Staging redeployed: Functions deploy exit 0, **26 functions**, `/health` 200;
  both hosting targets released; privacy COD=0, DOB=1, "not publishable"=1;
  terms `rider tip`=0, coupon=1.
- Staging bundle scan (customer): 0 dev-surface hits; all project refs point at
  `burgonomics-7faa8`. Partner bundle: 0 `Petpooja Test Lab`, 0
  `window.useAuthStore`, 0 `rzp_test_<redacted>`; refs point at staging.
- Fresh signed artifacts from the staging bundles:
  customer APK **24,284,758 B** SHA-256 `b46c3617â€¦6fa82ec`, AAB 23,836,975 B;
  partner APK **27,803,028 B** SHA-256 `f84cfc4aâ€¦fd8e0590`, AAB 27,314,756 B.
  Signers match assetlinks (`153f300dâ€¦e5cd54` / `25c963bcâ€¦c3cfd7`); both
  packages are `versionCode=1`, minSdk 24, targetSdk 36; APK scans show 0
  dev-surface strings and staging refs.
- Final CI: customer CI **46440770005 success** on `8fee20e`; customer iOS
  **46440770002 success**; partner CI **46423603948 success** on `46db771`;
  monorepo Functions CI **46442093375 success** on `edfb4bf`.

### Still owner-blocked

- Legal pages still carry `[TO BE SUPPLIED]` facts (FSSAI per outlet, grievance
  officer contact, CIN/applicability, verified GSTIN/address) and the "not
  publishable" banner. The app must not be publicly launched until the owner
  supplies and verifies them.
- Payment/partner audits also flagged COD default-open on missing fee data,
  default operating hours when no schedule is configured, a hardcoded WhatsApp
  support number, and latent Petpooja mapper defaults. These are documented
  below rather than changed without an owner decision.

## 5. Round 1 (recap, unchanged)

Round 1 fixed and pushed: Functions CI (trigger + pinned app sources + contract test), customer lint (93
prettier errors), gitleaks false positive, customer unit flake, rules-mirror drift + CI parity pin, G4
two-step store reopen, G5 hand-over fields, G10 mixed-case SVG, F8 deletion free text, F4 86'd relist, F1
forged promo, F5 zero-due OTP, C11 notification tray, E9 demo fixtures in production, B7 AASA `TEAM_ID`, B9
Google plist preflight, A10 FileProvider root, A9 channel meta-data, B1 Always-location string.

Round-1 verdicts and per-file evidence remain in `{F,G,C,E,A,B,D,H}-*/`.

## 6. Android artifacts and signatures (round 2 rebuilds)

| Artifact | SHA-256 |
|---|---|
| customer AAB | `00b2afaadefc8a487f86bdc54e11b7b068ae4a1bd03d32b36a75e6d922ac39bb` (23,837,085 B) |
| customer APK | `e73825600b0ffba556f0083ec8ee8ee927165d117de91d37fdfc7d6e66ae496f` (24,284,866 B) |
| partner AAB | `5adc5d2e85a0c7eaac2a9b2e6895600636d04e8b613547b97143153fdf19aa90` (28,525,792 B) |
| partner APK | `1d71e42cde60f12b6de0cfdca64a89e7e4d5fb793a325cc203b0a47f8eca9b3c` (29,007,910 B) |

Signers unchanged from round 1 (`CN=Burgonomics, O=Burgonomics, L=Ahmedabad, ST=Gujarat, C=IN`; customer
SHA-256 `15:3F:30:â€¦:E5:CD:54`, partner `25:C9:63:â€¦:C3:CF:D7`). The partner APK's permission set was verified
after the D1 change with `aapt2 dump permissions`.

**On-device install/launch: BLOCKED.** `RZCX51TXRKB` was attached at 13:46 and gone by 16:10; the install never
ran. The signed APKs and `_tools/device-install.ps1` are ready for when the phone is back.

## 7. Not verified, and why

- **On-device install/launch** â€” blocked: `adb devices` is empty (no phone attached).
- **iOS archive/signing** â€” no local Mac is needed: the workflow runs on a `macos-26` runner and can upload
  to TestFlight. No signed IPA has been produced because the owner's Apple credentials/secrets and
  `IOS_DISTRIBUTION_ENABLED=true` are not configured; simulator build/smoke are CI-green.
- **Play/App Store console state** â€” no console access: prior uploads (H2 BLOCKED), reviewer accounts (H6),
  the corrected data-safety forms (H4/H5 are fixed in the repo but must be pasted by the owner), screenshots
  (H7: the existing 780Ã—1688 sets are the wrong ratio; real captures need a device/simulator), release notes
  (H9 PASS â€” changelog exists).
- **Storage rules F06-b** â€” the rule calls `firestore.get` from Storage and this firebase-tools build stalls
  that cross-service call (5 s timeout with Firestore alongside, `ECONNRESET` without). 18/19; pre-existing.
- **Real payments, courier bookings, Petpooja calls, push sends, deploys** â€” forbidden by the brief.
- **`partner typecheck:new-tests` / E11** â€” resolved in round 4 with `@types/jsdom@30.0.0`; 0 errors.
- **Area I performance (I5)** â€” measured and recorded, not changed: a bundle budget is an owner call.
- **I6 dead code** â€” `AdminMarketingDashboard` deleted; `noopAnalyticsProvider` and `attemptRouteTransfer`
  are still imported/wired, so they stay.
- **E2/E3/E5** â€” resolved in rounds 3-4; see Â§8.

## 8. Open risks and owner decisions

1. **App Links / universal links** - hosting still serves the SPA HTML for `assetlinks.json` on
   `burgonomics.com`/`www`, and `burgonomics.netlify.app` advertises a different package. B7 fixed the AASA
   workflow wiring; the hosting deploy is an owner action. Partner universal links remain broken until the
   published AASA is real (D14 in round 1).
2. **iOS signing / TestFlight** - the release workflow is ready (opt-in `upload_to_testflight`), but it needs
   the owner's Apple Developer secrets (`ASC_API_KEY_BASE64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `APPLE_TEAM_ID`,
   `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64`) and the repo variable
   `IOS_DISTRIBUTION_ENABLED=true`. Until then no signed IPA can be archived.
3. **G2 (Med)** - `branches` readable by every staff role carries `monthlyFee`/`royaltyPercentage`; fix is a
   data move to `branch_secrets`.
4. **I5 (Med)** - customer boot chunk ~1 MB (gzip ~294 kB) and several >500 kB images; a bundle budget is the
   durable fix.
5. **Store-console items** - H2/H3 (prior uploads and store state), H6 (reviewer accounts and a production
   OTP test number) and H7 (real screenshots, including an iPad set) need the owner's consoles and a
   device/simulator. H4/H5 are fixed in the repo; the forms still need the owner to paste the corrected
   answers. H8 was already fixed (both Play icons are 512x512 RGBA); H9 release notes exist.
6. **versionCode 1** on both apps - confirm against Play before the next upload.
7. **Storage rules F06-b** - the rule calls `firestore.get` from Storage and this firebase-tools build stalls
   that cross-service call (5 s timeout with Firestore alongside, `ECONNRESET` without). 18/19; pre-existing.
8. **On-device install/launch** - blocked: `adb devices` is empty (no phone attached). The signed APKs and
   `_tools/device-install.ps1` are ready.
9. **D8** - accepted, not a defect: iOS notifications use the default sound by design; the bundled WAV is
   the Android channel sound.
10. **Backend emulator suites in CI** - round 3 added the Firestore-rules emulator job; the wider
    `test:firestore-rules:all` sweep is still local.
11. **Resolved in rounds 3-4** - E2 (stepper acts only on adjacent steps; the server already enforced the
    money/handover rules), E3 (staff controls hidden for `support`/`regional_manager`), E5 (refund balance and
    prior-refund visibility), E11 (`@types/jsdom@30.0.0`), I6 (`AdminMarketingDashboard` deleted;
    `noopAnalyticsProvider` and `attemptRouteTransfer` are still imported/wired and were intentionally kept).
12. **Dependency audit** - the high `@grpc/grpc-js` finding is not in the shipped bundles; the backend
    moderate `uuid` finding is unreachable. Both are recorded, not force-fixed.
13. **Payout rail** - the 5% + GST brand commission and the customer-paid courier fee are computed in the
    monthly statement, but "Mark as paid" still records a reference and moves no money. Per-order Razorpay
    Route transfers, linked accounts and royalty splits are retired (owner decision 2026-11-30); payout is
    the month-end manual statement, or the RazorpayX payout worker only when the owner explicitly enables it
    (`RAZORPAYX_PAYOUTS_ENABLED` / `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED`, both default `false`).
14. **Production deployment (dated snapshot 2026-11-30; superseded 2026-12-18)** - at that date production had no Functions, Hosting or data and only 33/45 indexes (do not quote index counts; `firestore.indexes.json` + `scripts/verify-firestore-indexes.mjs` are authoritative). Current: the old Petpooja-only `api` is deployed; the full API is not.
    `.firebaserc` now carries the `production` alias and the hosting targets, but the deploy itself is an
    owner action after the live credentials and production data are ready.

