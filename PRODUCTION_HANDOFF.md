# Production Handoff & Operational Truth

## 1. Status Overview

The 13-commit ledger below is an earlier stabilization snapshot (8 root, 3 customer,
2 partner), alongside reconciliation record `91fd901`. Its counts are not the final
stress-sweep totals. All gates and reviews describe local code and fixtures, not
live provider connectivity, physical device execution, credential validity, or
store-submission readiness. Nothing in this handoff authorizes deployment.

### 2026-10-24 stress-sweep update

The root `stress-fixes-20261024` branch passed TypeScript, the full Functions suite
(98 files passed, one skipped; 1,101 tests passed, two skipped), and build at
`654dd48`. These tests include stubbed gateway HTTP and transaction interleavings;
they do not prove the deployed functions or vendor integrations work. Customer and
partner review-fix commits are recovered locally at `38a25d6` and `d2b6be3`, with
their updated full gates in progress. All three `no-mistakes` runs failed on a
provider quota before push/PR/CI; those pipeline gates are not passed.

Before any rollout, operators must coordinate these dependencies:

- **Refund API:** deploy the backend `refundRequestId` contract before or with the
  partner caller update. Old live callers without that ID are rejected by the new
  backend. Conversely, a new client talking to the old backend is not protected by
  the new request identity: the old schema strips the field. Do not claim that
  client-side validation detects the backend version.
- **Firestore:** the `support_tickets (customerId ASC, createdAt DESC)`
  composite is deployed and verified (2026-12-21:
  `node scripts/verify-firestore-indexes.mjs --project burgonomics-prod`
  reported 21/21 query shapes OK). The new
  `payment_refund_requests` and `dispatch_correlation_map` collections have explicit
  client-deny matches. These document the intended boundary; Firestore allows are
  additive, so a future overlapping allow rule must still be reviewed.
- **Partner scoped order queries:** the bounded-window fix shipped: board/KDS
  reads are `orderBy(createdAt DESC) + limit(500)` with an honest on-screen
  truncation notice (`burgonomics-partner/src/utils/orderWindow.ts`), so an
  unordered `limit(100)` no longer hides open tickets silently. The
  status-filtered read (the long-term shape) still needs new composites for
  `branchId + status.terminal + createdAt` and `status.terminal + placedAt`;
  they are currently absent from `firestore.indexes.json`, so deploying that
  filter now would fail `failed-precondition` and darken the KDS. Add the
  indexes first, then the filter. Verify a project's deployed set with
  `node scripts/verify-firestore-indexes.mjs --project <id>` before rollout.
- **KDS merge order (CLOSED — historical):** commit the existing `ui-sweep` delta in
  `useKDSRealtimeStream.ts` before merging the partner stress branch, which
  deliberately carries that delta. The original dirty worktree remains untouched.
  *Superseded 2026-12-18:* `ui-sweep` is a retired branch — the root lanes listen to
  `main` only (`functions-ci.yml`, pinned by `scripts/deploy-workflow-contracts.test.cjs`),
  so there is no live branch merge left to order. Current blockers are tracked in
  `references/accepted-residuals.md`.
- **Provider trust (SUPERSEDED — closed):** the uncredentialed-Petpooja-callback
  non-terminal status-spoofing exposure recorded here is closed. The vendor-confirmed
  static bearer-token contract (`verifyPetpoojaAuth`, timing-safe) gates
  `/petpooja/webhook`, `/petpooja/stockWebhook` and `/petpooja/menu-sync`, and an
  unauthenticated order callback can no longer apply a terminal status — it is
  parked (`references/petpooja_pos.md` §5; `references/known_issues.md` 2026-10-31
  update). Borzo/Shadowfax pending-binding recovery is tested against fixtures, not a live
  vendor callback contract. Porter cannot echo the token and remains fail-closed
  pending operator reconciliation. Read `references/accepted-residuals.md` for what
  is actually still open.

No live money, courier booking, POS order, index/rules rollout, hosting deployment,
or autonomous merge was performed by the stress sweep.

---

## 2. Local Commit Ledger

Every commit below was reviewed, gated, and committed locally to its target repository; working trees remain separated from uncommitted staging artifacts.

| Repo | SHA | Lane / Scope | Paths | Gate Result | Independent Review | Explicit Limit of Evidence |
|---|---|---|---|---|---|---|
| root | `636b90d` | Lane 07 FCM ownership | 4 | 952 passed / 2 skipped; build 0 | OpenCode GLM + Antigravity `gemini-3.8-flash-high` APPROVE | Local code only; no live FCM delivery proof; token read and send are non-atomic. |
| customer | `98c8dc4` | Lane 08 customer payments | 8 | 93 files / 695 tests; build 0 | DeepSeek APPROVE → GLM VERIFIED; manifest matched | Client hook/repo truth only; no live Razorpay keys, webhook receipt, or real money movement. |
| root | `20c4600` | Lane 04 dispatch teardown | 3 | 959 passed / 2 skipped; build 0 | 2× GLM + Antigravity `gemini-3.8-flash-high` APPROVE | Unit/fixture state only; no live provider callback or Firestore deployment; Porter lane lacks fence. |
| customer | `ea1bc3f` | Lane 01 customer addresses | 5 | 94 files / 721 tests; build 0 | GLM APPROVE_WITH_NOTES | Seed runs only on saved-addresses mount; tombstones not pruned; route loading/error tested at repo level. |
| partner | `6da19bc` | Lane 02 restaurant dispatch | 6 | 85 files / 574 passed / 1 skipped; build 0 | DeepSeek PASS + GLM VERIFIED | UI/hook choice logic only; backend atomic assignment hardening is separate; no live rider booking. |
| root | `81e20d1` | Lane 02 dispatch doc | 1 | Docs-only | Main read / verified | Orchestration evidence record only. |
| root | `2b3824d` | Lane 11 release infra | 7 | 22/22 focused tests; preflight red/green | GLM APPROVE + Antigravity `gemini-3.8-flash-high` APPROVE | `functions-ci.yml` inspected not executed; iOS blocked without Mac/Xcode/Team ID; AABs left untracked. |
| customer | `7affdf6` | Lane 03 customer menu/a11y | 15 | tsc 0; 12 files / 89 focused; build 0; full at `7affdf6`: 104 files / 820 | GLM APPROVE_WITH_NOTES (prettier-only notes) | Local component tests only; no real device, screen reader, or app-store review; kind tab click does not re-search. |
| partner | `7374d3e` | Lane 06 Petpooja zero-fab | 2 | Partner 11/11 focused, 649 passed / 3 skipped, build 0 | Antigravity `gemini-3.8-flash-low` APPROVE | Refuses demo catalog write outside DEV; no live Petpooja credentials or vendor round-trip. |
| root | `ed3bca0` | Lane 06 Petpooja docs | 2 | Functions 7/7 focused | Antigravity `gemini-3.8-flash-low` APPROVE | Provenance pin proves citation honesty, not vendor confirmation. |
| root | `870c548` | Lane 05b Porter quote guard | 2 | 36/36 focused, 6/6 e2e, 969 passed / 2 skipped, build 0 | `big-pickle` confirmed CLOSED | Local 409 throw before I/O only; does not prove deployed functions updated or keys removed. |
| root | `3f38a76` | Lane 05 Porter references | 10 | Docs-only (9 full files + 2 Porter hunks) | `big-pickle` APPROVE_WITH_CHANGES → findings closed | Reference documents only; excludes dirty UI spec tokens. |
| root | `b6c9269` | Lane 10 Shadowfax evidence | 1 | 90/90 focused, tsc 0 | Main read directly; read-only evidence packet | Read-only static analysis and test evidence; no vendor contract or live wire interaction. |

---

## 3. What is Actually Verified Locally (Code Behavior Only)

All findings reflect static guarantees and isolated test assertions. An HTTP 200, unit assertion, or mock handler is **never** treated as live integration success.

1. **Customer Menu & Touch Accessibility (`7affdf6`)**:
   - `MenuProductCard` tracks stock via boolean `inStock` (rendering `Sold out` / `unavailableReason` and disabling `ADD` when `inStock === false`; no remaining-serving counter is stored or displayed).
   - 44px touch targets enforced across `CategoryPills`, `QuantityStepper`, `FavoriteHeart` (44px target bounding a 36px disc), `CategoryGrid`, and `MenuProductCard` row & grid `ADD` buttons (`min-h-[44px]`).
   - `searchStore` enforces last-wins sequence counters for search, trending, and suggestions, preventing stale responses from overwriting active store states.
   - *Limit*: Local Vitest DOM harness only; no physical touch hardware or screen reader verified.
2. **Payment Error & Monetary Truth (`98c8dc4`)**:
   - `src/routes/payment.tsx`, `PaymentRepository.ts`, and `razorpayAdapter.ts` never downgrade monetary state on gateway errors, do not clear carts on unfinalized payments, and halt duplicate submission.
   - `PaymentRepository` hydrates order stores exclusively from server-confirmed records; client cache is untrusted.
   - *Limit*: Mocked Razorpay bridge and unit fixtures only; zero real money moved.
3. **Customer Address Persistence & Default Promotion (`ea1bc3f`)**:
   - `hydrate()` seeds signed-in user addresses from server truth; UID mismatch aborts; revision merge prevents overwriting fresher local writes; tombstones prevent resurrection.
   - Default address promotion is confirmed only after server response; failures leave no false default flag and return `DEFAULT_PROMOTION_FAILED`.
   - Accessible error states retained in `AddressForm` without fake success toasts.
   - *Limit*: Mount-time seed only; checkout cold start limited; tombstones not pruned.
4. **FCM Recipient Ownership (`636b90d`)**:
   - Batch verification checks `device_tokens/{token}.userId` before sending recipient-targeted pushes.
   - Unowned or foreign tokens are withheld from multicast sends; unowned tokens are pruned only from the caller's record.
   - *Limit*: In-memory emulator DB; token read and send are non-atomic; no live APNs/FCM delivery tested.
5. **Dispatch Teardown Binding (`20c4600`)**:
   - Atomic teardown moves active dispatch bindings into `dispatchReleasedBindings` (last 5 entries with ms timestamp) and nulls active tracking fields.
   - Late callbacks from dead/cancelled bookings park with high severity (`order_binding_released`) without mutating order state or firing false customer FCM.
   - *Limit*: Unit tests only; Porter lane lacks fence (retired anyway); no live webhook server.
6. **Restaurant Dispatch Choice (`6da19bc`)**:
   - Partner UI dispatch selection uses Borzo, Shadowfax, or in-house delivery (`POST /orders/manualDispatch`); active Porter booking/quote API calls are retired (`409 PORTER_RETIRED`), while historical read-only `porterOrderId` display is kept for legacy orders (residual legacy Porter fallback labels/callers tracked separately in audit M2).
   - In-house delivery explicitly treated as staff delivery, never conflated with takeaway/customer pickup.
   - *Limit*: Component mock states only; backend atomic race hardening is a separate packet; zero real riders dispatched.
7. **Petpooja Zero-Fabrication (`7374d3e`, `ed3bca0`)**:
   - `petpoojaSync.ts` strictly checks `!import.meta.env.DEV` before loading demo catalog data; throws fatal error in production before executing any Firestore `writeBatch`.
   - References pinned to surviving evidence and explicit notice that 0/5 past webhook cases had verified fulfillment.
   - *Limit*: No live Petpooja API key, no store mapping verified on vendor side, no physical KOT printout.
8. **Porter Retirement & Direct Quote Guard (`870c548`, `3f38a76`)**:
   - `PORTER_ENABLED` defaults to `false`. Requires exact `"true"` to enable full dispatch.
   - `getDeliveryQuote()` in `porter.service.ts` throws `PORTER_RETIRED` (HTTP 409) before GPS coordinate parsing or network I/O.
   - *Limit*: Code-level guard only; does not verify if production Cloud Functions have been redeployed.
9. **Shadowfax Fail-Closed Adapter (`b6c9269`)**:
   - Adapter refuses quote/book calls without trimmed `apiKey`, `clientCode`, and explicit `SHADOWFAX_CONTRACT_VERIFIED=true`; declared production also requires `SHADOWFAX_HMAC_CONFIRMED=true` plus the callback secret before it is eligible, because static shared-header callbacks are refused there.
   - Syntactic URL validation rejects non-root, non-HTTPS, or query-laden base URLs before network dispatch.
   - Production boot halts if `MOCK_SHADOWFAX_DISPATCH` is active.
   - *Limit*: Static analysis and unit tests only; no live vendor staging calls; signature contract unconfirmed.
10. **Release Preflight (`2b3824d`)**:
    - `validate-mobile-hosting.cjs` verifies `.well-known` configuration, catches unmodelled ignore globs, and checks bundle identifiers.
    - Explicitly halts with exit 1 if placeholder `TEAMID` is found in Apple App Site Association.
    - *Limit*: Script run locally; CI workflows not run on GitHub Actions; no mobile build created.

---

## 4. What is NOT Verified or BLOCKED

### Production Deployment & External Services
- **Firebase Deploy & Rules (current state, 2026-12-21)**: On production `burgonomics-prod` the old **Petpooja-only `api` is deployed**; **the full API is NOT deployed**. The deployed `api` (GEN2, `asia-south1`) has no VPC connector, no Razorpay server key id/secret (webhook secret present), and no Borzo/Shadowfax env or credentials even though the local production profile has Borzo configured. The 2026-12-21 source fix applies the VPC connector through `functions/src/config/vpcEgress.ts` (imported first by `index.ts`, because firebase-tools 15.34.2 ignores `firebase.json` `functions[].vpcConnector`) only after the next production functions deploy. Production hosting base `https://burgonomics.web.app` is reachable (target `burgonomics-app` → site `burgonomics`) but currently serves a STAGING bundle (`burgonomics-7faa8` in the env/firebase chunks; deployment files last modified 2026-12-02), with stale legal content (`TO BE SUPPLIED`, uncreated mailboxes, GST-inclusive Terms) and empty customer + partner AASA files; `node scripts/verify-live-hosting.mjs` fails 23 facts. A redeploy is pending owner-supplied `APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT` and `MOBILE_PRODUCTION_ENV`; AASA `TEAM_ID` publication remains separate. GitHub environments (2026-12-21): `production` exists with the owner as required reviewer and holds only `OTP_HMAC_SECRET` and `GOOGLE_SERVICES_JSON_BASE64`; `FIREBASE_SERVICE_ACCOUNT`, `APPLE_TEAM_ID` and `MOBILE_PRODUCTION_ENV` are still absent, and `android-release-customer` / `android-release-partner` were created empty. The production catalogue and branches exist per the dated 2026-12-01 migration snapshot in `PRODUCTION_LAUNCH_INPUTS.md` (28 branches, 16 stores, 1,568 products) — re-check live data rather than treating those as today's counts. `firestore.indexes.json` is the source of truth for the expected index set; on 2026-12-21 production had 47/47 composite indexes READY and `node scripts/verify-firestore-indexes.mjs --project burgonomics-prod` answered 21/21 query shapes OK; the preflight has since expanded to 26 shapes; the two `support_tickets` notice lookups were created live on 2026-12-23 and the preflight now reports 26/26 OK, so the index gate no longer blocks a functions/both deploy. Firestore rules deployed are the 2026-12-20 snapshot; repo rules have since advanced (`7a8b58ee`, `3211c31f`, `87e56cc5`, `63f0c4f5`, `18f8461`, `1a5795f`) and await an approved deploy (canonical and both app mirrors byte-identical SHA-256 `F4C384AB55CA27BF698F6711037B1F87B4E832EA202E780AA435528E2F5AD268`, `140,203 B`, still byte-identical across all three copies, updated 2026-12-26/27 through Waves A1/B1/B3/C4/C8: `users/{uid}` self-write privilege denylist, `franchise_leads` validation with ±5 min create timestamp window, `phone`/`phoneVerifiedAt` update lock + server-only `phone_change_requests`, and `costPrice` guard + `products_private` on top of the L2 caps — re-verify live before deploy); Storage rules are one boundary character behind (the active Storage ruleset, created 2026-12-02, has `< 5 MB` while the repo has `<= 5 MB`) and need an approved `--only storage` deploy. No TTL policy is registered on either project. Historical: staging was deployed 2026-11-30 with 26 functions and the rules/hosting of that date.
- **Readiness snapshot (2026-12-23, `hl-road-readiness --live --json`)**: Firestore 12/13 PASS (1 blocker: menu sync stale > 24h; 0 warnings); local profile 4 blockers (`PETPOOJA_ONLY=true`, non-live Razorpay key id, missing key secret, non-live customer publishable key) + 4 warnings (`VITE_PETPOOJA_ENABLED=false` both apps, stock push off, Shadowfax off, owner-accepted FSSAI); endpoints 3 blockers (`menu-scope` 503, `checkout-config` 503, stale legal terms); deployed runtime 3 blockers (`api`-only / 0 Cloud Scheduler jobs, `PETPOOJA_ONLY=true`, missing VPC connector `burgonomics-conn`/`ALL_TRAFFIC`) + 2 supporting warnings (Razorpay server keys, no courier env); OTP check PASS and deployed Petpooja config check PASS (enabled + credentials + live URLs); total 11 BLOCK / 6 WARN / 18 PASS (adds `firestore.menu_sync` stale > 24h while the api-only deployment has no scheduler job).
- **Petpooja Live Integration (updated 2026-12-21)**: HL Road is linked through `branch_secrets/hl-road` with `petpoojaStoreId: dzk8i3gy` (outbound menu/KOT source; numeric `petpoojaRestId: 135148` retained for reverse lookups), `branches/hl-road.phone` is set, and 47/1,568 products are POS-mapped with `petpoojaItemId` and `restId: dzk8i3gy` (`petpoojaTaxInclusive:false`); the 56 legacy `rest_navrangpura` products remain unmapped in Firestore but are excluded from the storefront menu scope. Live production credentials and endpoints (`PETPOOJA_APP_KEY`, `APP_SECRET`, `ACCESS_TOKEN`, `PETPOOJA_WEBHOOK_SECRET`, `PETPOOJA_MENU_URL`/`ORDER_URL`/`CANCEL_URL`) are configured, vendor callback traffic has been observed, and a live menu sync on 2026-12-21 completed with 47 updated, 0 deleted, `catalogueReady:true`. `stores/str_001` + `admin_stores_private/str_001` link `hl-road`/`dzk8i3gy`, and the HL Road free-delivery threshold is Rs.300. Dated snapshot 2026-12-04: no production merchant keys and no live branch ID mapping. Still UNVERIFIED: live `save_order` persistence, physical KOT printer round-trip, and inbound 86ing from a real POS toggle; `PETPOOJA_STOCK_PUSH_ENABLED=false` and `VITE_PETPOOJA_ENABLED=false` (Partner operations surface standby until vendor confirms `save_order` persists orders). No real order, KOT or store-control test has been run yet. See `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md` and `node scripts/release/hl-road-readiness.mjs --live`.
- **Razorpay Live Payments & Settlement**: Live keys (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`) unconfigured (webhook secret is set; key id/secret are empty). Live webhooks unregistered. Account onboarding 2026-12-21: the existing account is in Test Mode, 10% complete; the website `https://burgonomics.web.app`, channels (Website/Android App/iOS App) and business type (Registered / Partnership) are entered, and onboarding is blocked at "Upload your Business PAN" after the firm GST REG-06 certificate PDF was rejected by the OCR ("Provided image is not clear please re-upload clear image") — the actual firm PAN card image/PDF is required, no substitute document was made, and the temporary upload is not stored in this repository; KYC, bank and current-account documents remain incomplete. The settlement model is now 5% of pre-GST net food + 18% GST commission in the monthly statement; per-order Route transfers are retired. Zero real monetary movement tested.
- **Borzo & Shadowfax 3PL Contracts & Live Credentials (updated 2026-12-24, after a signed-in mailbox audit)**: Borzo production values are configured in `functions/.env.burgonomics-prod` (`BORZO_ENABLED=true`, production `BORZO_API_KEY` + `BORZO_WEBHOOK_SECRET` set, `BORZO_BASE_URL` unset so the default `https://robot-in.borzodelivery.com` applies; values never printed). The production token answered `GET /client` HTTP 200, and a read-only production quote from HL Road to the Burgonomics office returned HTTP 200 `is_successful:true`, `order_price` 69.49 (only the expected contact-phone warnings; no booking created). After the HL Road pin correction, a re-run read-only production calculate-order on 2026-12-21 with both contact phones supplied returned HTTP 200 `is_successful:true`, `payment_amount` 75.07, route distance 4,203 m and no warnings/errors; no booking was created (the 69.49 quote remains as history). The cabinet callback URL is the production `/api/dispatch/webhooks/borzo` with a callback token; Borzo API Support (Igor) replied 2026-12-21 confirming the account is registered for the Ahmedabad region, both order and delivery callbacks are enabled, and no IP whitelisting is needed (production API calls are allowed); commercial terms go through Sangita Bhatia (Borzo commercial contact, tagged in the thread; she has not replied as of 2026-12-24, and a 2026-12-24 chase asked her for the funding route, Ahmedabad 2-wheeler rate card, deposit/minimum, and the GST invoice requisites). Still pending: wallet funding (the cabinet shows ₹0; a self-serve top-up path exists via the header balance → Add balance with Razorpay/PayTM/Invoice, but no payment was completed), 0 bound bank cards (`GET /api/business/1.8/bank-cards`, read-only), and company requisites. Payments & bills asks for a GST number for invoices, and saving company requisites previously failed on missing bank/IFSC/branch. Dispatch routes are still blocked by the Petpooja-only deploy and `PETPOOJA_ONLY=true`. Shadowfax: four emails went out (2026-11-07, 2026-11-26, 2026-12-12, 2026-12-21) to `hello@shadowfax.in`, `website.queries@shadowfax.in` and `support@shadowfax.in`; a signed-in mailbox audit on 2026-12-24 found only three automated replies (the "fill out this quick form" autoresponder plus one auto ticket acknowledgement, ticket #VJSF-1005282), and no human reply at any point — including to the 2026-12-21 escalation, which received nothing. A 2026-12-24 chase repeating the five asks (named owner, contract/rate card, token+client_code, callback authentication, coverage) was sent in the same thread and is also unanswered. It remains contract-gated (`SHADOWFAX_ENABLED=false`, `SHADOWFAX_CONTRACT_VERIFIED=false`, `SHADOWFAX_HMAC_CONFIRMED=false`); callback auth, declared-value liability and one live payload per status remain unconfirmed. Delivery checkout fail-closes without a serviceable provider quote. See `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md` for the exact owner inputs.
- **Real FCM Device Delivery**: APNs authentication key and WebPush VAPID keys unconfigured (Customer `VITE_PUSH_VAPID_PUBLIC_KEY`; Partner `VITE_FCM_VAPID_KEY`). Token-to-device push delivery across Android/iOS is UNVERIFIED.
- **Android Physical Device & ADB**: ADB is installed, but no physical device is currently attached/authorized. Device smoke test unperformed.
- **iOS Toolchain & Credentials**: No local Mac is required; `ios-distribution.yml` runs on a macOS runner. It is BLOCKED on the owner's Apple Developer signing secrets and `IOS_DISTRIBUTION_ENABLED=true`. Both app repos are at clean pushed HEADs (checked 2026-12-22), so no app-code push is outstanding.
- **App Store & Play Store Submission (operator-reported)**: Play Console apps uncreated; release signing credentials must be backed up offline before any Play upload; store listing assets and review accounts unfinalized.
- **Production Monitoring, Backups & Alerting (operator-reported where not repo-verifiable)**: Daily Firestore backups with 7-day retention exist in both projects; no restore drill. Firestore TTL policies are **not registered** on either project (checked 2026-12-21: `gcloud firestore fields ttls list` returned none for `burgonomics-prod` and `burgonomics-7faa8`), so `expiresAt` fields do not self-delete; enabling TTL on `rate_limits` and `petpooja_webhook_replays` is an owner/launch action (commands in `PRODUCTION_RUNBOOK.md` §10). Google Cloud budget alerts and at least one alerting/paging channel are unconfigured. App Check enforcement is off (`APP_CHECK_ENFORCEMENT=false`).
- **Legal & Commercial Sign-off (operator-reported)**: Terms are still being finalized. The support contact is the owner-set temporary `tech@burgonomics.com` (owner instruction 2026-12-28, Aditya Dave; supersedes the 2026-12-16 `support@burgonomics.com` placeholder because no support mailbox exists yet; monitoring is an operational note in `client-handover/OWNER_INFO_NEEDED.md` §B1 and `KEYS_REQUEST_FOR_BURGONOMICS.md` §7). GSTIN entity details are recorded (PANCHTATVA FOODS, `24ABHFP6677N1ZG`). Per-outlet FSSAI remains release-blocking: a 2026-12-21 public FoSCoS lookup found an active Registration `20726033001301` at the HL Road premises under `HIGHSPRIT CREATIONS LLP (BURGONOMICS)` (older premises records inactive), while Panchtatva Foods has only its active Motera registration `20726034000103` and no HL Road record; owner/legal must confirm whether the franchise outlet registration may be used/displayed by the app legal entity before it is recorded (it is not in the legal facts or pages, and the owner risk acceptance for the functions rollout remains).

### Exact Shadowfax Vendor Questions (Verbatim from Lane 10)
1. Please provide the official Shadowfax Hyperlocal Marketplace API specification (production base URL, sandbox/staging base URL, authentication headers, serviceability/quote endpoint, create-order endpoint, and tracking/ETA endpoints) as a standalone document or public Postman collection.
2. For the order serviceability (`/api/v1/order-serviceability/`) endpoint: what is the complete request and response JSON schema? Does the quote response provide distance, pickup ETA, drop ETA, quote ID, and quote expiration? How are unserviceable areas or absence of riders indicated (HTTP 400 vs 200 with specific body flags)?
3. For the create-order (`/api/v2/orders/`) endpoint: what is the complete set of mandatory versus optional fields and data types? What are the maximum length constraints for address fields and item array length limits? What is the exact response schema and field name for the canonical provider order ID?
4. What is the declared value (`order_value`) policy? What value must be sent for prepaid versus cash-on-delivery (COD) orders? Does declared value affect transit insurance or liability, and does a value of 0 trigger rejection or penalty?
5. What are the official webhook/callback specifications for order status updates: endpoint registration method, authentication mechanism (custom header with shared secret versus HMAC-SHA256 signature), retry backoff schedule, and payload schema with all possible `order_status` enumeration values?
6. Do callbacks guarantee per-order FIFO delivery ordering, at-least-once delivery, and consistent order identifiers? What deduplication key should be used to prevent duplicate webhook processing?
7. Is a dedicated sandbox environment available, and does test booking in the sandbox guarantee that no real rider will be dispatched? We require written confirmation before performing end-to-end sandbox booking tests.
8. Does the create-order API support an idempotency key (e.g., `client_order_id`), and what is the behavior if a request with an existing key is received (HTTP 409, cached 200, or duplicate order creation)?
9. What are the cancellation rules and APIs for customer-initiated or branch-initiated cancellations? What cancellation charges apply at each order stage, and what callback events are triggered upon cancellation?
10. What are the official credentials provisioning channels, API key rotation procedures, and technical support SLAs for live operations?

---

## 5. Production Activation Checklist (Fail-Closed Sequence)

Follow this strict sequential order. Do not skip steps.

1. `[HUMAN-ONLY]` **State & Database Backup**: Export current Firestore data, indexes, and Cloud Functions configuration snapshot. Ensure rollback scripts are tested.
2. `[HUMAN-ONLY]` **Secret Provisioning Outside Repo**: Production keys (`BURGONOMICS_ENV=production`, `RAZORPAY_*`, `PETPOOJA_*`, `BORZO_*`, `SHADOWFAX_*`, `OTP_HMAC_SECRET`) live only in the gitignored `functions/.env` on the deploy workstation. The Firebase CLI reads that file at deploy time and injects each entry as a plain function environment variable; the runtime reads `process.env` (there is no `defineSecret`, no `runWith({ secrets })` and no Secret Manager binding in this bundle). Never commit secrets to git, and never upload the dotenv file: `functions.ignore` keeps `.env*` out of the bundle while the CLI still injects it. A deploy from a checkout without `functions/.env` ships zero variables — verify the CLI prints `Loaded environment variables from functions\.env`.
3. `[HUMAN-ONLY]` **Staging Target Deployment**: Deploy Firestore security rules (`firestore.rules`), composite indexes (`firestore.indexes.json`), and Cloud Functions v2 (`functions/src`) to an isolated staging Firebase project.
4. `[HUMAN-ONLY]` **Webhook Registration**: Register endpoint URLs in provider dashboards (Razorpay, Petpooja, Borzo, Shadowfax) with verified callback secrets.
5. `[HUMAN-ONLY]` **Staging End-to-End Test Order**: Execute one complete test order using Razorpay test mode: OTP login -> address selection -> test payment -> order creation -> verify Firestore documents.
6. `[HUMAN-ONLY]` **Petpooja POS & 86ing Validation**: Verify test order triggers real KOT printout on physical kitchen terminal; test 86ing an item in POS updates Firestore `inStock: false` in customer app.
7. `[HUMAN-ONLY]` **Dispatch Refusal & In-House Validation**: Test Borzo/Shadowfax sandbox booking under written no-rider guarantee; test failure fallback to in-house assignment (`POST /orders/manualDispatch`); verify Porter calls return 409.
8. `[HUMAN-ONLY]` **Android Build & Signing**: Verify release keystore offline backup; build signed AAB via `gradlew bundleRelease`; verify upload to the Play Console internal test track only (this is not production submission).
9. `[HUMAN-ONLY]` **iOS Release Prerequisite (BLOCKED; no local Mac needed)**: the app repos' `ios-distribution.yml` lanes run on GitHub's hosted macOS runner. They are blocked only on the owner's Apple Developer signing material (`APPLE_TEAM_ID`, `ASC_API_KEY_BASE64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64`) and `IOS_DISTRIBUTION_ENABLED=true`. Both app repos are at clean pushed HEADs (checked 2026-12-22), so no app-code push is outstanding. `APPLE_TEAM_ID` also replaces the `TEAMID` placeholder in the Apple App Site Association during the hosting deploy. Then archive and upload the TestFlight build.
10. `[HUMAN-ONLY]` **Store Submission & Legal Sign-off**: Finalize store listings, privacy policy, support email alignment, and terms; obtain executive business sign-off before production traffic switch.
11. `[HUMAN-ONLY]` **Monitoring, Budgets & Rollback**: Configure Google Cloud budget alerts, error reporting, and retain one-command rollback ready.

---

## 6. Business & Operational Facts

- **Firebase Blaze Plan**: Confirmed enabled by user. Do not re-request plan upgrade.
- **Android Debug Bridge (ADB)**: Version 37.0.0 installed at `%LOCALAPPDATA%/Android/Sdk/platform-tools/adb.exe`, but no physical device is currently attached/authorized.
- **Porter Retirement**: Porter is completely retired. `config.porter.enabled` in `functions/src/config/env.ts` defaults to `false`. It requires exact string `"true"` to enable full dispatch. There is no history-only mode; direct quotes/bookings return `409 PORTER_RETIRED`.
- **Dispatch Topology**: Active 3PL providers are Borzo and Shadowfax, plus restaurant-selected in-house delivery via `POST /orders/manualDispatch` (`dispatchType: "manual_branch_terminal"`, `deliveryStatus: "dispatched"`).
- **In-House Delivery vs Takeaway**: Restaurant-selected in-house delivery is handled by restaurant staff riders; it is NEVER customer pickup / takeaway. The Partner UI in-house control is gated by `VITE_INHOUSE_RIDERS_ENABLED` (default false); `burgonomics-partner/src/pages/DeliveryQueuePage.tsx:158` reads `appConfig.featureFlags.inHouseRidersEnabled`, parsed in `burgonomics-partner/src/core/config/env.ts:126`. Until enabled by configuration, `POST /orders/manualDispatch` is the only path.

---

## 7. Known Residuals & Technical Risks

- **Design System Tokens**: `references/ui_ux_spec.md` is tracked and clean (last commit `ee6fb45`, 2026-12-20); the earlier uncommitted-token note is resolved.
- **Dead Documentation**: `stages/10_branches/CONTEXT.md` §2 (Process step 2) still
  lists the branch-level `features.porterEnabled` toggle. It is labelled historical
  there and retained only for schema compatibility — no current code reads it (the
  only live Porter switch is the backend env opt-in `PORTER_ENABLED="true"`; see
  `references/firestore_schema.md`).
- **Untested Physical Accessibility**: Lane 03 menu/a11y improvements have only been verified in headless Vitest; physical screen reader and device touch sweeps remain unperformed.
- **Petpooja Cloud Storage Outage**: S3 bucket error reported in prior integration logs remains unexplained by vendor; 0/5 past webhook cases had confirmed fulfillment.
- **Shadowfax Commercial Contract**: Signature scheme, webhook verification header, and declared value zero policy remain unconfirmed. Repo hardening (2026-12-22) refuses the static shared-header form in declared production; live production use requires raw-body HMAC-SHA256 (or a future per-booking token contract) with `SHADOWFAX_HMAC_CONFIRMED=true` in addition to `SHADOWFAX_CONTRACT_VERIFIED=true`, and must stay disabled on a static-header-only contract. The deploy writer, local rollout preflight, readiness checks and runtime eligibility all enforce the flag.
- **Zero Live Dispatch Bookings**: No real-world 3PL courier has been booked. Borzo production credentials are configured and a read-only quote was verified 2026-12-21, but no booking was created and the dispatch routes remain blocked by the Petpooja-only deploy.
- **Zero Live Money Movement**: No real currency has moved through Razorpay gateway or Route transfers.

---

## 8. Reproduce Commands & Verified Gate Counts

Commands must be executed from clean working trees or isolated worktrees.

### Current HEAD state (post-remediation uncommitted worktrees, 2026-12-25)

- Base HEADs (2026-12-24/25, with uncommitted audit fixes from `references/agy_audit_fixes_2026-12-25.md` in the working trees — not committed or pushed): root `39c4b49a`, customer `15c11210`, partner `21518a3`.
- Verified 2026-12-25 post-fix gates (local, credential-free, sequential):
  - Root `npm test`: **675/675 passed**, 0 failed, 0 skipped (32.8s).
  - Functions `npm run build` (`tsc`): exit 0 (37s).
  - Functions `npm test -- --maxWorkers=3 --reporter=dot`: **604 files** (`602 passed / 1 skipped / 1 timeout`), **6,981 tests** (`6,974 passed / 6 skipped / 1 timeout`, 15m40s); lone 20s timeout `tests/appcheck.test.ts:68` passed **5/5** isolated (2.11s) → **603/603 runnable files, 6,979/6,979 tests passed**.
  - Partner `npm run typecheck` exit 0; `npm run lint` (`oxlint`) exit 0 (**0 errors, 362 warnings**); `npm test -- --maxWorkers=3 --reporter=dot`: **619/619 files, 4,742/4,742 tests passed**, 0 failed, 0 skipped (18m55s).
  - Customer `npx --prefix burgonomics-foundation-core tsc -p tsconfig.json --noEmit` exit 0; `npm run lint --prefix burgonomics-foundation-core` (`eslint`) exit 0 (**0 errors, 185 warnings**); `npm test --prefix burgonomics-foundation-core -- --maxWorkers=3 --reporter=dot`: **613/613 files, 4,663/4,663 tests passed**, 0 failed, 0 skipped (27m38s); `npm run build:mobile:staging --prefix burgonomics-foundation-core` exit 0 (17.86s).
  - Customer boot budget ceilings (`burgonomics-foundation-core/scripts/check-boot-budget.mjs`): staging `BOOT_GZIP_BUDGET_BYTES = 462_000` (enforced by `npm run test:budget` and `npm run test:budget:mobile`); production-mode `BOOT_GZIP_BUDGET_BYTES_PRODUCTION = 470_000` (enforced by `npm run test:budget:mobile:prod`). Measured 2026-12-25 after removing `notificationsService` from the boot closure (**L7**): `dist/` **457,585 B gzip** (4,415 B headroom) and `dist/mobile/` **457,611 B gzip** (4,389 B headroom; down from `461,623 B`, saving **4,012 B gzip**).
  - Rules parity (`node scripts/firestore-rules-drift.mjs --local-only`): **PASS**, all 3 `firestore.rules` byte-identical (`135,937 B`, SHA-256 `441B18A2865FA3E5938E6A3CE6DA5C914696B3DFAD9F6EE9F937A8B8D3CCBE47`; dated 2026-12-25 snapshot — current repo rules hash is in §4 above).
  - No commit, push, or live deploy was made.
- Historical 2026-12-23 snapshot (`root 3fd0db4c`, `customer ffbc8889`, `partner 2290b5e`; superseded by the 2026-12-25 run above):
  - Root `npm test`: 671/671 locally (`shared` 34/34); Root guards and Functions CI GREEN in CI at `a3b107f0` and `c12834ba` (historical).
  - Functions FULL suite: 6890 passed, 9 skipped across 601 files, `npm run build` (tsc) exit 0.
  - Customer CI GREEN at `5bdaad49` including the iOS Build lane; Partner CI GREEN on web/typecheck/lint/unit, Android debug, rules parity and gitleaks at `c7ab50a` (iOS simulator lane cancelled at runner level).
- **Ninth wave highlights:** logout, account deletion and demotion now release the FCM topics the token actually recorded at subscribe time (previously the ledger row was deleted while subscriptions survived, and the next account on that install inherited them); topic sends stop overwriting a real APNs badge with `1`, and support-reply pushes count the inbox row they write. Ticket-evidence erasure fails closed (`evidence_unbound`) when an attachment addresses our bucket but is not inside the customer's folder, while external URLs are treated as not ours to delete, so age retention neither reports a false erasure nor stalls. Legacy `CANCELED` orders run the cancellation path, and the delivery-mirror marker merges inside a transaction instead of regressing under concurrency. Resolution/escalation notices are cleared when the ticket is no longer in that state, and the escalator samples newest tickets so stuck markers cannot starve new ones. Guest migration refuses reserved display names; device registration stamps `role`/`isStaff` so broadcast audience splits are truthful. Customer `bd95c3b5`: the iOS distribution gate resolves `python3` (macOS runners have no `python`, so the gate failed closed on every signed release) and production config no longer overwrites the developer's `.env`.
- **Ninth wave follow-ups (same wave, later commits):** a foreign `payment.failed` can no longer destroy an order's `awaiting_capture` hold (the guard binds the awaiting payment id), a capture correction on an order with no stored total parks instead of confirming blind, and discrepancy resolution is transactional (a concurrent second decision gets 409). Petpooja answers "Do Not Track" stock payloads with 200 instead of an endless 503 retry, defers a POS cancel when a `pending_retry` row still carries a send claim (the POS may hold a live ticket), dedupes a bare `synced` row in the push path, judges push-claim freshness with the push-claim TTL and names an invalid `x-petpooja-token` as invalid. Guest relink protects a disagreeing identified `userId`, finishes a half-relinked guest row idempotently and converges on retry; evidence erasure skips a non-existent speculative bucket (failing only when none was reachable); a deleted staff account's topic scope is persisted on the erasure ledger so a retry after a failed unsubscribe can still release it. Customer: a resumed order no longer stamps the live cart as the paid basket, a dismissal record survives a session/cart change under the submitting uid, recovery records keep the payment id, and the paid-basket guard releases on an in-page cart change. Partner: the KDS board filters on its clamped read scope and the audio-unlock modal shows a refused resume; mute storage failures cannot crash the page. Release tooling refuses `#`/quote values dotenv would deform, detects entry points case-insensitively across separators, compares hosting `public` in parity, fails instead of skipping the partner-CSP guard, and reports a skipped YAML check instead of a false pass.
- **Payout/dispatch audit follow-ups:** the legacy payout probe reads `limit+1` (a 500-order month is no longer "truncated"), reconciliation pages past the first 500 non-terminal records, the stale-claim probe no longer overwrites another payout's duplicate-reference hold, and one UTR has ONE identity (all whitespace removed) for the per-branch ledger and the estate-wide claim; an un-stamped cash row with an unprovable amount now blocks statement completeness. Dispatch: the Porter booking write is transactional (a cancel during the create POST is never overwritten), a Shadowfax cancel is confirmed only without an explicit failure envelope, location callbacks bind by the vendor order id via `dispatch_order_map`, provider events use their own first parseable clock, the paste lane clears the previous rider identity and rejects same-id/alias-only active bookings, legacy alias bookings count as active and are retired, the stale-claim sweep pages past safe-to-retry rows, a no-patch Shadowfax poll no longer consumes the budget, whitespace-only webhook secrets deny with 401, and rider identity from providers is sanitized/capped.
- **Customer-offline / partner-OMS / scheduler wave:** store persistence can no longer throw (guarded storage, mirrored writes, isolated listener re-scoping), a guest boot after an unobserved identity exit clears the previous account's Firestore cache, the profile PII cache waits for auth, and the order cache is bounded at 100. Native printing reports `native-unsupported` honestly (no bridge exists yet), a failed refund can be retried after its cancel, `bumpOrderStatus` is single-shot, POS-push and KOT print are role-gated, the stepper cannot roll back a terminal order, `Accepted` has a chip and `Razorpay` its own label. Functions: the payout tick catches up two earlier months, Shadowfax dispatch-ready walks the pending set and dead-letters permanent 4xx rejections, the coupon drain cursor pins only on real faults, ticket numbers use the IST year, the age cutoff clamps leap day, and the ticket reminder declares a 540s timeout. The index preflight also probes the DESCENDING support-ticket composite; the index audit found no missing composite.
- **HTTP-RBAC / chat-analytics review wave:** status writes are attributed to the VERIFIED caller (a body `staffName` could impersonate a colleague; the server-stamped timeline actor is overridden too); a reused idempotency key with different content is a 409 on feedback/tickets/messages; untyped crashes in the two order-create routes are opaque 500s, not retryable 503s; the test-lane role list is canonical (no `superadmin`/`manager`); payout ids are validated before `doc(...)`; refund rows carry `requiresBrandDispose` and the console hides a branch Reject the server refuses. Partner: the chat feed discloses its newest-50 bound and a pending scope stops pretending to be empty; health says CHECKING before the probe; dismissed alerts survive refetch; `badge_clear` refreshes the inbox silently; the bell marks the list fallback degraded until the aggregate lands; analytics keys include the branch assignment; the courier margin verdict is suppressed when cost is unmeasured; product mix/offer redemptions follow the counted-sale rule; malformed dashboard ranges throw; the selected outlet narrows a scoped read when the store record carries `branchId`. Dispatch ready writes are fenced against a mid-flight rebook. Customer: the previous-account cache marker is now WRITTEN (the recovery was inert), the pending-cash migration keeps the legacy record until copied, and an evicted order clears the active pointer.
- **Eighth wave highlights:** the signed-AAB lane now refuses any app ref other than `main` (a feature branch could otherwise execute its own Gradle code with the production keystore decoded); production hosting likewise refuses non-`main` app refs; the rules-drift job that reads `RULES_SYNC_TOKEN` is now default-branch-only with a pre-checkout preflight; guard tests now prove the cert pin reaches the Gradle step (not only the earlier App Links step) and that both hosting builds receive `APPLE_TEAM_ID`. The pre-deploy validator now fails an AASA whose team id does not match that configured value. Functions admit markerless legacy captures to manual KOT retries and label them ONLINE, answer permanently malformed Petpooja callbacks with a 4xx and parked 86ing toggles with a retryable 503 instead of a false 200, reject over-length coupon codes instead of truncating them, keep escalated tickets escalated on replies, re-scan already-marked retention rows for residual PII, query pending notices newest-first, paginate staff channel cleanup with an honest truncation result, and preserve surviving chat participants' names when two display names collide. Customer clears route-local resume/gateway/reprice state on an account change (same-uid epoch changes stay fenced by the completion scope), binds the resume id only after the owner-scoped read, adds the cross-tab gateway lock on `/payment`, keeps uid-scoped pending cash/online drafts through sign-out, rejects expired/foreign quotes at order creation, stops carrying cold-start guest drafts into accounts, scrubs mixed/duplicate persisted cart lines, and clears the table number after a completed order. Partner quarantines server-accepted KDS bumps whose local retirement write failed and never auto-replays them; it retries local cleanup only.
- **Seventh wave highlights:** staff-only release/deploy workflows now prove `storage.rules` in the emulator for storage scopes, enforce default-branch and `--ignore-scripts`, validate real JKS `FEEDFEED` magic, extract harness gate scripts from the base commit, and align partner hosting CSP with Firebase Auth/reCAPTCHA (`*.firebaseapp.com`, `recaptcha.google.com`, `apis.google.com`). Functions add shared single-segment doc-id validation (ticket punctuation preserved, 512-char refund cursor, 500-char token/cursor caps, normalized coupon codes, store public-doc bounds, non-trim delivery OTP), typed route errors/limiters, strict-priority branch scope, ticket message clock-skew guard, inbox tri-state leases, delivery-mirror dedupe, chat nested anonymisation, promo consent fail-closed, age-retention evidence delete-before-commit, failed-only notice retry and tier-aware manual escalation alert retry. Customer fixes guest table/instruction handoff, cart sanitizer legacy shapes, and same-uid re-login PaymentRepository fencing via `currentIdentityEpoch()`. Partner fails closed on construction-time storage quota, clears memory fallback via the reset registry, merges concurrent outbox enqueues, and reports honest KDS acknowledged-retirement persistence failures. Low residuals: customer `.example` runtime fallbacks fail closed in production (staging warns) and the redacted browser-error beacon to `/api/error-report` has no deployed route (added in source in Wave B2, not yet deployed to production).
- Partner CI and the Secret history scan succeeded on `7466ff7`; partner CI succeeded on `1d3bdae`; customer CI succeeded on `b2345ac8` (historical).
- The commit-pinned counts below are historical gate evidence: re-run the commands at the current HEAD instead of treating them as today's totals.

### Functions (`functions/`) — the root has no tsconfig or build
```bash
npm run typecheck --prefix functions
npm test --prefix functions
npm run build --prefix functions
```
- Full Gate at `b6c9269` (docs-only `91fd901` follows; numbers hold): 81 files passed, 1 skipped (82 files); 969 passed, 2 skipped (971 tests); tsc 0; build exit 0.
- Focused suites:
  - Shadowfax gates: `npx vitest run tests/dispatch.shadowfax-contract-gates.test.ts tests/dispatch.provider-contract.test.ts tests/dispatch.readiness.test.ts` (3 files, 90 passed).
  - Porter quote guard: `npx vitest run tests/porter.service.test.ts` (36 focused, 6 e2e passed).
  - FCM recipient ownership: `npx vitest run tests/fcm.recipient-ownership.test.ts tests/tickets.notify.test.ts` (35 passed).
  - Teardown binding: `npx vitest run tests/dispatch.teardown-binding.test.ts` (7 passed; red: 6 failed / 1 passed).
  - Petpooja reference truth: `npx vitest run tests/petpooja.evidence-truth.test.ts` (7 passed).
  - Mobile hosting preflight: `node scripts/validate-mobile-hosting.test.cjs` (the suite is the authority on its count; it grows each wave).

### Customer App (`burgonomics-foundation-core/`)
```bash
npx tsc --noEmit
npm test
# A production build is fail-closed and needs live release env; the CI compile gate is staging.
npm run build -- --mode staging
# Mobile artifact + boot budget (the pairing the Android CI job runs).
npm run build:mobile:staging
npm run test:budget:mobile
```
- Full Gate at `7affdf6`: 104 files, 820 passed; tsc 0; build exit 0.
- Focused suites:
  - Payments truth: `npx vitest run tests/server-payment-truth-guards.test.ts tests/paid-order-finalization.test.ts tests/payment-response-wire.test.ts tests/order-service-auth-isolation.test.ts` (focused payment-truth set; the lane 08 full gate at `98c8dc4` was 93 files / 695 tests).
  - Address truth: `npx vitest run tests/address-persistence-failures.test.ts src/routes/profile.addresses.test.tsx` (56 focused passed).
  - Menu & touch a11y: `npx vitest run src/features/menu/components/MenuProductCard.test.tsx src/features/menu/components/CategoryNavRail.test.tsx src/features/menu/components/QuantityStepper.test.tsx src/features/favorites/components/FavoriteHeart.test.tsx src/features/menu/utils/categorySwipe.test.ts tests/search-state-races.test.ts` (6 files; a subset of the lane-03 focused run recorded at line 77).

### Partner App (`burgonomics-partner/`)

The partner repo's `web` job (`.github/workflows/ci.yml`) is the authority, and
`AGENTS.md` mirrors it. Run one command per line — PowerShell 5.1 cannot chain
with `&&` — and stop on the first non-zero exit:

```bash
# Native/release guards (workflow validators, AASA, native config, dependency, rules mirror)
node --test "scripts/*.test.cjs" "scripts/*.test.mjs" "tests/rules-mirror.workflow.test.mjs"
# Python archive/privacy guards (use `python` on Windows when `python3` is not on PATH)
python -m unittest discover -s scripts -p "test_*.py"
# Staging compile check (CI web job) + boot-weight guard over the dist/ it wrote
npm run build -- --mode staging
npm run check:budget
# TypeScript programs: app, configs/scripts, harness, named new tests
npm run typecheck
npm run typecheck:config
npm run typecheck:test-harness
npm run typecheck:new-tests
# Lint and unit/component suite
npm run lint
npm test
```
- Full Gate at `7374d3e` is historical (649 passed, 3 skipped; build exit 0; lane-02 baseline at `6da19bc` was 85 files / 574 passed / 1 skipped) — re-run the commands above at the current commit instead of quoting those counts.
- Focused suites:
  - Restaurant dispatch: `npx vitest run tests/restaurant-dispatch-choice.test.tsx` (30/30 passed; red: 22 failed / 4 passed).
  - Petpooja demo catalog refusal: `npx vitest run src/services/petpoojaSync.test.ts` (11/11 passed).

---

## 9. Prohibited Actions ("Do Not Do This Yet")

**Already live (current state, 2026-12-18/19; re-verified 2026-12-21):** the Petpooja-only `api` on
`burgonomics-prod`, the Firestore rules/indexes deployed with it, and the production hosting
base `https://burgonomics.web.app` (reachable, but serving a STAGING `burgonomics-7faa8` bundle
with stale legal content; it needs a rebuild/redeploy once the owner supplies the real
`APPLE_TEAM_ID`, `FIREBASE_SERVICE_ACCOUNT`, `MOBILE_PRODUCTION_ENV` and the live Customer
Razorpay key). The local Customer release AAB/APK are staging-targeted and must NOT be
uploaded; the Partner AAB is production-shaped. Pushing commits to `main` is normal work once the
package gate passes; the old blanket push prohibition was a pre-launch instruction and no
longer applies.

Until the remaining owner inputs and approvals in Section 5 are in place, do not:
- deploy further Cloud Functions changes, Firestore rules or hosting to production (the pending legal-content redeploy included);
- execute live payments or trigger live refunds with real bank accounts;
- attempt real 3PL rider bookings on Borzo, Shadowfax, or Porter;
- execute live catalog writes or syncs against Petpooja production APIs;
- export customer PII, phone numbers, or addresses from development databases;
- rotate production secrets or webhooks without staging validation and coordination;
- weaken Firestore security rules, client auth guards, or App Check monitors;
- submit an Android AAB or iOS bundle to production tracks or App Store review until all verification gates and business sign-offs are satisfied. A Play Console internal-test-track upload is allowed only after step 8 and is not production submission.
