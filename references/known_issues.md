# BURGONOMICS — Known Issues & System Roadmap (Layer 3 Reference)

> **Single source of truth for open items, deferred enhancements, and resolved bugs.**  
> Maintained across audit, security hardening, and sprint verification milestones.

---

## 🟢 Resolved Items (Reference)

> **Retired-provider note (2026-10-22; code retirement in root `086b60d`, business sign-off date not recorded here).** Porter has since been
> RETIRED as a dispatch partner (root `086b60d`): dispatch is Borzo / Shadowfax or the restaurant's
> own in-house rider via `POST /orders/manualDispatch` (`deliveryStatus: "dispatched"`,
> `dispatchType: "manual_branch_terminal"` — restaurant-driven delivery, never customer pickup).
> The Porter rows below are kept verbatim as historical resolution records — they describe work
> that was real at the time, not an active provider commitment to configure. Porter's code paths
> (quote, `bookPorterRider`, webhook HMAC, paste lane, reconciliation) remain real but cold:
> `PORTER_ENABLED="true"` must be explicitly set to re-arm full dispatch (no history-only mode).
>
> **Settlement note (2026-11-30, confirmed 2026-12-06).** Rows describing Route
> transfers / dedup below are historical resolution records, not a current
> payout model: per-order Route transfers and the flat monthly fee are retired.
> Current model: central collection by Panchtatva Foods, 5% of pre-GST net food
> plus 18% GST on the commission and the customer-paid courier fee retained,
> remainder paid to the franchise through the month-end statement.

| Issue | Resolution | Area |
|---|---|---|
| Petpooja `isVeg` boolean parsing | Removed `|| true` tautology in `petpooja.service.ts`, correctly differentiating Veg (`"1"`) vs NonVeg (`"2"`) | Integrations / Petpooja |
| Petpooja auth payload format | Aligned `save_order` to send `app_key`, `app_secret`, `access_token` in request body per POS API spec | Integrations / Petpooja |
| Petpooja webhook numeric enums | Added `normalizePetpoojaStatus` mapping numeric codes (`-1`, `1..3`, `4`, `5`, `10`) to standard statuses | Integrations / Petpooja |
| Porter address payload structure | Updated `bookPorterRider` to send structured nested address and contact details | Integrations / Porter |
| Porter webhook event names | Implemented `normalizePorterEvent` reconciling `ASSIGNED`, `IN_TRANSIT`, `DELIVERED`, `CANCELLED` | Integrations / Porter |
| Porter quote staleness TTL | Added 10-minute fee lock metadata (`validForSeconds: 600`, `expiresAt`) across backend and partner app | Integrations / Porter |
| Sequential branch menu sync timeout | Parallelized branch menu sync in `petpooja.scheduler.ts` with chunked `Promise.allSettled` | Integrations / Scalability |
| Razorpay client adapter stub | Implemented production `RazorpayAdapter` in `burgonomics-foundation-core/src/features/payments/adapters/razorpayAdapter.ts` | Customer App / Payments |
| Missing E2E integration test suite | Added comprehensive `e2e.flow.test.ts` covering price → Razorpay Route → Petpooja KOT → Porter delivery | Quality / Testing |
| Pricing asymmetry (client vs server) | Authoritative server `pricing.engine.ts` with 5% GST and catalog price validation · **loyalty cap retired 2026-11-20** (the programme is gone; no earn/redeem cap exists to enforce) | Backend / Functions |
| Missing endpoint authentication | Enforced `requireAuth` Bearer token verification with `checkRevoked: true` on all routes | Security / Cloud Functions |
| Missing server-side authorization (RBAC) | Implemented `requireRole` over the canonical 8 custom-claim roles (`brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`, `branch_staff`, `driver`, `customer`); the old "6-tier" count is superseded — roles are exact strings, not tiers | Security / RBAC |
| User doc mass assignment | Added key-diff constraints in `firestore.rules` preventing self-assigning roles or coins (**coins retired 2026-11-20**; the role constraint is what still guards writes) | Security / Firestore |
| Catalog manipulation risk | Restricted `products` collection write permissions strictly to `isBrandOwner()` | Security / Firestore |
| Stale JWT tokens after role change | `setUserCustomClaims` invokes `auth.revokeRefreshTokens(uid)` immediately | Security / Auth |
| Overly permissive CORS | Replaced wildcard CORS with strict domain whitelist in `functions/src/index.ts` | Security / Networking |
| DPDP Act PII exposure in error logs | Customer IDs, phone numbers, and addresses masked in webhooks & error snapshots | Privacy / DPDP Act |
| Public `.env` in partner repo | Added `.env` and `.env.*` to `burgonomics-partner/.gitignore` | Security / Repo |
| Leaked production sourcemaps | Set `build.sourcemap: false` in `burgonomics-partner/vite.config.ts` | Security / Build |
| Missing security headers | Configured HSTS, CSP (`frame-ancestors 'self'`), X-Frame-Options SAMEORIGIN, and nosniff in `firebase.json` and `firebase.staging.json` | Security / Hosting |
| Cloud Function concurrency runaway | Configured `maxInstances: 20`, `timeoutSeconds: 60`, `concurrency: 80` in v2 entrypoints | Infrastructure |
| Firestore `admin_stores` public read | Restricted write access via custom claims in `firestore.rules` | Security |
| Menu chip overflow defect | Added `overflow-hidden` + `rounded-full` to motion container in `CategoryTabs.tsx` | Customer App UI |
| Dark mode contrast drift | Enforced strict 60-30-10 tokens (`#0A0A0A` / `#0E4825` / `#4ADE80` / `#C2410C`). **`#CC5200` (and `#FF6600`) are superseded:** the shipped accent token is `#C2410C`, the only orange a white CTA label can sit on; the legacy hexes survive only as ring/gradient/graphics-only values | Design System |
| Horizontal rail touch latch | Implemented dual-axis delegate scroll hook `useDirectionalScroll.ts` | Mobile UX |
| Monorepo documentation drift | Consolidated all docs to ICM Layers 0-4 with single root source | Repository |
| Partner POS client mock bypasses | Eliminated client-side random IDs & sample riders in `useOrder.ts` and `porterDelivery.ts` by bridging to `partnerFunctionsApi.ts` calling Cloud Functions `/petpooja/pushOrder`, `/porter/book`, `/orders/verifyDeliveryOtp`, and `/orders/manualDispatch` | Partner POS / Backend Bridge |
| Missing Partner App Unit Test Gate | Configured Vitest + JSDOM runner with 28 automated tests covering RBAC, Porter quote calculations, 3-tier SLA escalation, KDS bump state machine, 86ing inventory, and POS order stream | Partner App / Testing |
| Ineffective dynamic import warning | Converted dynamic `adminPaymentsService` import in `AdminPaymentHealthPage.tsx` to static import with proper unmount listener cleanup | Partner App / Build |
| Partner Bundle Chunk Splitting | Optimized `manualChunks` in `vite.config.ts` separating `vendor-react`, `vendor-icons`, `admin-analytics`, eliminating all bundle size warnings | Partner App / Performance |
| Backend 3-Tier SLA Escalator Suite | Added comprehensive unit tests in `ticketReminder.escalator.test.ts` & `webhooks.idempotency.test.ts` expanding backend coverage to 40 tests | Backend / Testing |
| Customer BOGO & Geofence Deliverability Suite | Added unit tests for La Pino'z BOGO 1+1 engine and branch geofencing deliverability expanding customer coverage to 81 tests | Customer App / Testing |
| Porter Non-JSON Error Body Parsing (R7) | Added `!response.ok` pre-check before parsing JSON body with graceful fallback on gateway HTTP 502/504 errors | Integrations / Porter |
| Petpooja clientOrderID Deduplication (R11) | Populated `clientOrderID` and `client_order_id` in `pushOrderToPetpooja` to ensure idempotent KOT printing across retry attempts | Integrations / Petpooja |
| Petpooja Per-Branch restId Resolution (R13) | **SUPERSEDED:** the canonical outlet binding is `branch_secrets/{branchId}.petpoojaStoreId` (brand-only; see `functions/src/modules/branches/branchSecrets.ts`). `branches/{id}.petpooja.restId` is legacy, is stripped from `branches`, and is read only as a labelled legacy fallback. The historical R13 change resolved a stored restId instead of the bare Firestore doc ID. | Integrations / Petpooja |
| Razorpay Order Creation Notes orderId (R15) | Added `orderId` to Razorpay `notes` payload in `createPaymentOrder` enabling instant server webhook correlation on `payment.captured` | Payments / Razorpay |
| Firestore Rules Payment & Pricing Tamper Guard (R19) | Hardened `orders` update rule preventing client writes to `paymentStatus`, `payment`, `refundStatus`, and `routeTransferStatus` | Security / Firestore Rules |
| Firestore Rules Branch Secret Tamper Guard (R20) | Hardened `branches` update rule restricting `razorpayAccountId`, `petpooja`, and `servicedRadiusKm` strictly to `isBrandOwner()` | Security / Firestore Rules |
| Branch Delivery Serviceability Pre-check (R8/R9) | Added `checkBranchDeliveryServiceability` and delivery radius evaluations in `functions/src/core/geo.ts` and test suite | Logistics / Geofencing |
| Porter Fare Quote Fail-Closed Architecture (R6) | Refactored `getDeliveryQuote` to strictly evaluate live quote responses with structured TTL metadata (`validForSeconds: 600`) | Logistics / Porter |
| Razorpay Authoritative Webhook & Route Dedup (R16) | Guarded `attemptRouteTransfer` with idempotent state verification preventing duplicate transfers on re-opened browser sessions | Payments / Razorpay |
| Auto-Refund Captured Pre-Check & Idempotency (R17/R18) | Verified captured payment pre-condition and structured caller-distinct refund idempotency keys (`refund_{orderId}_{context}`) | Payments / Razorpay |
| Hybrid RBAC Security Gate (R21) | Enforced fresh Firestore `admins/{uid}` confirmation alongside token custom claims on sensitive money & credential writes. RESOLVED 2026-12-04: rules are now registry-only — `hasRole()` is `exists(admins/uid) && getAdminDoc().data.role in roles && staffActive()`, and the token-claim fallback was removed because rules cannot see refresh-token revocation (deployed hash `778f28bd`). Express `requireRole` is registry-first too: `admins/{uid}` is the sole role and scope authority, a missing row denies unless the one-time `ALLOW_LEGACY_CLAIM_ADMIN` bootstrap is enabled, and every admitting arm is gated by `checkRevoked: true` + `isAccountActive`. | Security / RBAC |
| Sensitive Catalog Rules Hardening (R22) | Locked `coupons` collection to server-only writes (`allow read, write: if false`) and auth-gated `petpooja_offers` | Security / Firestore Rules |

---

## 🟡 Operational Roadmap & Active Watchlist

| ID | Area | Item Description | Status / Next Step |
|---|---|---|---|
| **R1** | Logistics | ~~Live Porter API production credentials flip~~ **Porter is RETIRED (code retirement in root `086b60d`; business sign-off date not recorded here).** Re-arming is a deliberate operator decision: add `PORTER_ENABLED="true"` (this fully re-arms dispatch - new quotes, paid booking, rebooking; there is no history-only mode), then `PORTER_API_KEY` / `PORTER_CUSTOMER_ID` / `PORTER_WEBHOOK_SECRET`, and toggle `MOCK_PORTER_DISPATCH=false`. Do not arm without the business decision. |
| **R2** | POS Sync | Petpooja live branch binding and credentials | Updated 2026-12-21: HL Road uses `branch_secrets/hl-road.petpoojaStoreId: dzk8i3gy` (numeric alias `petpoojaRestId: 135148`); 47/1,568 products are POS-mapped with `petpoojaItemId` and `restId: dzk8i3gy`; 56 legacy `rest_navrangpura` products remain unmapped and are excluded from the storefront menu scope. Live credentials/endpoints are configured and the 2026-12-21 menu sync updated 47/deleted 0 (`catalogueReady:true`). Still unverified: live `save_order` persistence, physical KOT printout and inbound 86ing; other outlets remain unmapped. Dated snapshot 2026-12-04: credentials TODO - set in `functions/.env` and toggle `MOCK_PETPOOJA_POS=false` |
| **R3** | Payment | **Superseded 2026-11-30:** Razorpay Route linked-account onboarding for new franchise branches is retired; settlement is a month-end statement paid manually to the franchise. | Owner-supplied franchise bank details are required for the manual payout; `settlement_payments` records the payout reference and moves no money by default (the RazorpayX worker is behind disabled flags; see `backend_upgrade_spec.md` §3.1). |
| **R4** | Mobile | Native App Store Connect & Google Play Console app submission | Build `.aab` (Android) and Xcode Archive `.ipa` (iOS) via [RELEASE_AND_INTEGRATION_GUIDE.md](../RELEASE_AND_INTEGRATION_GUIDE.md) |
| **R5** | Backup | Daily GCP automated Firestore backup exports in `asia-south1` | Cloud Console automated export schedule |
| **R12** | POS Sync | Ingest extended Petpooja item modifiers (`AddonItem.details[]`, `variation_id`) | Pending Petpooja Account Manager confirmation of custom add-on schema |


## Review of 31 October 2026

Added by the full review; earlier entries are left as written. Each statement below was verified on the live staging project burgonomics-7faa8 unless marked. Full record: staging-review-20261030/11-final-report.md.

**Open, needs a decision or setup**
- Online ordering works end to end only on DEMO. 16 of 17 stores have no `partnerBranchId`; createPaymentOrder now returns 409 STORE_NOT_LINKED for them.
- All 166 DEMO products are `inStock:false`, written by one mapper run on 2026-10-17 from vendor value `in_stock:"2"`. 81 also have price 0. Do not bulk-flip. Fix the vendor menu first.
- Vendor menu fetch fails: `unable to fetch Object from s3 bucket`.
- GST: the client treats menu prices as inclusive, the server adds 5%, and the POS payload says `tax_inclusive:false`. Checkout shows a price-change prompt as a result. Needs an owner and accountant decision.
- Delivery: the real charge is a flat 35. The 499 and 40 rule survives only in a cart fallback and the terms copy.
- Cash order totals are client-written. A server order endpoint is the proper fix.
- ~~Firestore has no backups, no PITR, and no delete protection.~~ **Superseded
  2026-12-04:** both projects now run 7-day PITR, a daily backup schedule (7 READY
  snapshots, 7-day retention) and delete protection — see `docs/BACKUP_AND_RESTORE.md`
  and `references/accepted-residuals.md` §18 "DR posture — 7-day PITR/backups only
  (Open 2026-12-04)". What is still open is longer retention, off-site/cross-region
  exports, TTL policies and a console-verified budget — not the absence of backups.
- App Check is enabled in monitor mode (`APP_CHECK_ENFORCEMENT=false` in the
  production functions env). **Firebase Storage is enabled:** the
  `burgonomics-prod.firebasestorage.app` bucket exists and an active Storage
  ruleset has been deployed since 2026-12-02 (repo rules differ by one boundary
  character `<` vs `<=`; see accepted-residuals §24). Support photo upload runs
  through that bucket; production upload/device verification remains an owner/
  on-site check, not a "Storage disabled" failure.

**Changed behaviour worth knowing**
- Cash KOT is sent when staff first move an order out of PLACED, not at creation, because `payment.method` is client-written. It relies on the rule that clients cannot write `status`.
- A 200 from Petpooja with an empty order id is `accepted_unconfirmed`, not synced. It raises an operator alert and is not auto-retried, since a retry could print a duplicate KOT.
- An unauthenticated Petpooja callback can no longer apply a terminal status; it is parked.
- Rule mirrors in the customer and partner repos must stay byte-identical to the root file. `npm run test:rules` runs the customer copy.
- Any functions deploy needs `functions/.env` in the tree. Deployed env comes from that file.

### Update, night of 31 October 2026

Owner decided (updated 2026-12-16): menu prices EXCLUDE GST, 5% GST is added at checkout on the discounted net food AND on the packaging fee, and the delivery fee comes from Borzo and Shadowfax. The GST and delivery entries above are superseded by the following.

- Menu prices are pre-GST; 5% GST (CGST 2.5% + SGST 2.5%) is added at checkout on net food and on packaging, on client and server. Delivery is untaxed. Brand royalty is taken on the pre-GST net food value. Legacy orders saved before 2026-12-16 remain GST-inclusive and are detected by the absence of `pricing.taxModel === "exclusive"`.
- Petpooja KOTs for new orders send `tax_inclusive:false` + food `item_tax`, packaging GST in `pc_tax_amount`/`pc_tax_percentage`/`pc_gst_details`, and use the paid-price snapshot so menu price changes after payment do not block/alter the kitchen ticket. The manual menu-sync button and vendor push updates both remain active.
- The delivery fee is a live courier quote from POST /checkout/fees, stored in `delivery_fee_quotes` and bound to one order. No static fee exists. If no courier can quote, delivery is unavailable. Only Borzo is enabled until Shadowfax has credentials.
- `createPaymentOrder` prices the order document only. The branch comes from the order, and option prices come from the catalog.
- POS `total` and the tax shape now follow Petpooja's BINDING 2 Nov 2026 ruling
  (`references/petpooja_save_order_api.md` §23): the delivery/packing charges and
  any GST on them are INSIDE `total`, COD `collect_cash` equals `total`, and a
  tax-inclusive line omits `item_tax` with no food GST in the bottom `Tax` block.
  The earlier "total excludes a third-party courier fee" reading is dead, as is
  "`tax_inclusive:true` is unconfirmed" — the vendor now specifies the inclusive
  shape explicitly. The exclusive menu path (the approved sandbox runs) is
  unchanged. Still open: whether packing is order-wise or item-wise (merchant
  portal configuration, to confirm with Petpooja support after integration).
- Lines with unverified POS ids are parked, never sent with invented ids. Petpooja has rejected addon, variation, and group ids until they match the pushed menu.
- Borzo returns a fee plus a phone warning at quote time. The adapter accepts that warning for quotes only. Booking needs a real store phone, and 9 of 17 stores, including DEMO, do not have one.
- Windows Storage Sense on the dev machine deletes from Temp under low disk. Do not work from Temp.

### Update, audit remediation deployed to staging, 19 November 2026

Seven audit findings were fixed, validated and deployed to staging `burgonomics-7faa8`
(production untouched). Each entry replaces the behaviour described above where it
overlaps.

- **F06 staff suspension (live)**: `users/{uid}.active` is now an authorization input.
  A missing field means not-active, so staff without the field lose staff access. Rules
  (`staffActive()` as the last conjunct of both `hasRole` arms, plus the Storage
  `privilegedAndActive()` gate), the server `requireRole` gate and `POST /auth/suspendStaff`
  all enforce it; `active`/`suspendedAt`/`suspendedBy` are no longer client-writable.
  Staging was provisioned before enforcement: 4 staff profiles missing `active` were set
  `true` by the deploy driver, which writes only where the field is absent. The `admins`
  registry UIDs with a non-staff claim role (`0ziP…`, `4Kfv…`, `kY2B…`, `tmgV…`) stay
  unprovisioned by design — they were recorded as skips, not errors. Any future staff
  profile created outside `staffInvite` must set `active: true` explicitly.
- **F24 customer cancellation (live)**: cancellation is server-owned via
  `POST /orders/customerCancel`, allowed only up to `PREPARING` and only before a rider is
  assigned; direct client cancellation is denied by rules in every mirror.
- **F08 uncertain dispatch create (live)**: a book whose outcome is uncertain parks as
  `PROVIDER_BOOK_AMBIGUOUS` instead of failing over, so one order can no longer produce two
  paid courier bookings. Only proven pre-send codes (`ENOTFOUND`/`EAI_AGAIN`/`ECONNREFUSED`)
  and 4xx rejections fail over.
- **F17 private-key resend (live)**: a brand owner re-sending an unchanged legacy private
  key into the world-readable `admin_stores` document is now denied; the shape test requires
  the private key set to be affected before it can pass.
- **F23 refund-gateway 409 (live)**: a gateway HTTP 409 on refunds is treated as
  reconciliation-required uncertainty, not a rejection.
- **F04 kitchen admission (live)**: kitchen admission requires the server capture marker,
  not merely `method === 'online'`.
- **F10 dependency-setup test**: the diagnostic run is 19/19 inside the unchanged 5000 ms
  timeout (case 9 at 46 ms vs 2,419 ms); no timeout was raised.
- **App Check remains OFF** (`APP_CHECK_ENFORCEMENT=false`): the new routes follow that;
  `POST /orders/customerCancel` is deliberately outside the App Check allowlist. Route
  enrolment is a follow-up before enforcement is switched on.
- **Rollback**: pre-deploy state is recorded in
  `staging-deploy-r3/execute-r3-P0-20261118T233304305Z/ROLLBACK.json` (rulesets
  `5e09da7e…` Firestore / `b3e55f69…` Storage, hosting `8cefd8b74d254b40` Customer /
  `5025176a15ba88f1` Partner, 18 functions). Redeploy the previous source and re-release
  those version names; no data restore is needed.

### Update, Petpooja callback replies matched to the docs, 20 November 2026

Closed from the 2026-11-20 sandbox run (`Burgonomics-comms/petpooja-sandbox-20261120/RESULTS.md`):

- **Item On/Off `itemID` arrays**: a multi-id callback used to fail the doc-id guard and
  drop every id. Arrays (and a single scalar) are now normalised and applied per id,
  idempotently, with one aggregate outcome. Multi-id payloads are no longer silently lost.
- **Stock webhook reply**: `{"status":"success"}` → the documented
  `{"code":200,"status":"success","message":"Stock status updated successfully"}`; the
  failure body is the documented `{"code":400,"status":"failed",…}`. A redelivery keeps
  its fail-closed 503.
- **Get Store Status** now answers the documented body with `store_status` derived from
  the branch's real state (`"1"` open, `"0"` closed) instead of a bare `{"status":"success"}`.
- **Update Store Status** applies the documented 0/1 encoding to
  `branches/{id}.acceptingOrdersStatus` and answers the documented body. The legacy
  `{restID, status}` ping is still recorded, never applied, and an uncredentialed
  (shape-admitted) update is recorded and refused.
- **Menu push reply** is the documented `{"success":"1","message":"Menu items are
  successfully listed."}`. Menu processing is unchanged; a refused unlinked outlet keeps
  its diagnostic body.

Not closed, and not ours: Rider Information (`rider_status_update`) still returns the
vendor's SQS passthrough instead of the documented 200 body — that is Petpooja's own
outbound response, awaiting a vendor answer.

### Update, Petpooja callback follow-ups (r2), 20 November 2026

Four gaps the r1 reply fix left open, found in review because they break in real life:

- **Get Store Status was unreachable without a credential.** The documented request is a
  bare `{"restID"}`; the shape allowance required a status key, so genuine vendor calls
  401'd. **Closed**: `verifyPetpoojaAuth` now also admits exactly that shape on
  `/petpooja/webhook` (`looksLikePetpoojaStoreStatusRead` — no status key, no order
  reference), the read path is read-only, and `trusted` is now the real auth verdict
  instead of a hardcoded `true`. The sibling write routes (`/petpooja/stockWebhook`,
  `/petpooja/menu-sync`) still 401 a credential-less body; every write path stays
  credential-only. Safe because open/closed is already world-readable (`stores/*` public
  read; the customer app renders the same flag).
- **Update Store Status did not stop ordering.** It wrote only
  `branches/{id}.acceptingOrdersStatus`, which no ordering path reads; the live gate is
  `stores/{id}.isOpen` (PaymentRepository `closed_store`; cart/checkout disabled states).
  **Closed**: the update now writes that gate (plus the branch flag and a mirror into an
  existing `admin_stores` doc), is idempotent, and refuses an unlinked or ambiguous
  storefront with the documented failure body and no partial write — answering "success"
  while customers keep ordering was the bug.
  - **Rule in force (A)**: while an outlet is linked to Petpooja the POS owns open/closed;
    a POS "closed" stops ordering immediately and only a POS "open" restarts it.
  - **Target rule (C, not implemented)**: an explicit staff "closed" in the Partner app
    should win until staff reopen. Needs the Partner toggle to write the gate plus an
    override field.
  - **Known gap, deferred to the Partner app fix wave**: the Partner toggle
    (`AdminStoresPage.handleConfirmToggleStoreState` → `adminStoresService.bulkUpsert`)
    writes only `admin_stores` and never `stores/{id}.isOpen`, so an operator "closed"
    does not gate ordering where the directory is served from `stores`, and a later
    operator save can overwrite the mirrored copy. Both apps are gitignored here, so that
    fix is not in this branch.
- **Item On/Off answered success after truncating at the 200-id cap.** A 250-id batch
  applied 200 and replied success — 50 toggles silently lost. **Closed**: an over-cap
  batch is now refused wholesale (reason names the real total, nothing applied), a
  permanent partial is `outcome: "partial"` (never `applied`) with `n/m applied`, and
  `pos_webhook_audits` records `partial` with an explicit `partial: "n/m"` field.
- **Low items.** `storeStatusFailure` now carries the right `kind` (GET failures were
  labelled `update`), and `turn_on_time` is capped at 64 chars before it is persisted.
  The audit `itemId` is a capped summary instead of the raw unbounded `itemID` array.

### Update, provider credentials and vendor onboarding, 21 December 2026

- **Borzo (production):** `functions/.env.burgonomics-prod` now has
  `BORZO_ENABLED=true` plus a production `BORZO_API_KEY` and
  `BORZO_WEBHOOK_SECRET` (values never printed); `BORZO_BASE_URL` is unset, so
  the production default `https://robot-in.borzodelivery.com` applies. The
  production token answered `GET /client` HTTP 200
  (`allowed_payment_methods: balance,bank_card`), and a read-only production
  quote from HL Road (branch pin since corrected to 23.034362,72.5548094) to
  the Burgonomics office (approx
  23.0265,72.5230) returned HTTP 200 `is_successful:true`, `order_price` 69.49
  with only the expected contact-phone-required warnings. After the pin
  correction, a read-only production calculate-order with both contact phones
  returned HTTP 200 `is_successful:true`, `payment_amount` 75.07, route
  distance 4,203 m and no warnings/errors (the 69.49 quote remains as
  history); no booking was created. The cabinet callback
  URL is the production `/api/dispatch/webhooks/borzo` with a callback token.
  Borzo API Support (Igor) replied 2026-12-21: the account is registered for
  the Ahmedabad region, both order and delivery callbacks are enabled, and no
  IP whitelisting is needed (production calls allowed); commercial terms go
  through Sangita Bhatia. Still open: cabinet wallet ₹0 (a self-serve top-up
  path exists via the header balance → Add balance with Razorpay/PayTM/Invoice,
  but no payment was completed) and 0 bound bank cards
  (`GET /api/business/1.8/bank-cards`), company requisites (Payments & bills
  asks for a GST number for invoices; saving requisites previously failed on
  missing bank/IFSC/branch); dispatch/webhook routes also stay blocked while
  `PETPOOJA_ONLY=true`.
- **Shadowfax (Hyperlocal):** the "Get in touch" form was submitted on
  2026-12-21 with the Burgonomics/Panchtatva Foods details (Hyperlocal, Gujarat,
  Ahmedabad, city list, token/client_code/callback request, static egress
  `34.180.60.7`), and a follow-up email referencing ticket #VJSF-1005282 went to
  the vendor's published role mailboxes. The vendor has only
  auto-acknowledged; no human reply, contract, token, client_code or callback
  secret exists; `SHADOWFAX_ENABLED=false` and
  `SHADOWFAX_CONTRACT_VERIFIED=false` and `SHADOWFAX_HMAC_CONFIRMED=false` remain. Production requires raw-body HMAC-SHA256 callback confirmation before Shadowfax can be enabled there.
- **Razorpay:** the existing account is in Test Mode with onboarding 10%
  complete; the website `https://burgonomics.web.app`, channels
  (Website/Android App/iOS App) and business type (Registered / Partnership)
  are entered. The firm GST REG-06 certificate PDF was attempted in the Business
  PAN OCR slot and rejected ("Provided image is not clear please re-upload clear
  image"), so the actual firm PAN card image/PDF is required (no substitute
  document was made; the temporary upload is not stored in this repository).
  KYC/bank/current-account documents and live keys are still absent.
- **FSSAI:** the owner has deferred the per-outlet licence input for now; it
  remains the release-blocking legal fact and the release guard is unchanged.
  Public FoSCoS candidate 2026-12-21 (not recorded as a legal fact): active
  Registration `20726033001301` at the HL Road premises under
  `HIGHSPRIT CREATIONS LLP (BURGONOMICS)`; Panchtatva Foods has only its Motera
  registration `20726034000103` and no HL Road record. Owner/legal must
  confirm whether the franchise outlet registration may be used/displayed by
  the app legal entity; the owner risk acceptance for the functions rollout
  remains.
- **HL Road storefront data (2026-12-21):** `stores/str_001.hours` and
  `admin_stores/str_001.hours` were set to `{open:'11:00 AM', close:'11:30 PM'}`
  (matching `branches/hl-road.operatingHours`; their absence failed the
  Customer app closed with "Outlet hours are not configured yet"), and
  `branches/hl-road.coordinates` was corrected to 23.034362,72.5548094
  (Navrangpura) from the stale ~23.0371,72.5484 pin, resolving the 0.72 km pin
  advisory. All 47 POS-mapped products carry `branchId: hl-road`; live
  readiness reported 0 Firestore blockers/warnings at the 2026-12-21 snapshot; the 2026-12-23 run has one stale `firestore.menu_sync` blocker. `store.pricing.packingChargePerItem=5`
  exists while the branch's Petpooja packaging sync is understood as
  `applicableOn:NONE, charge:0` (unchanged).
- No real order, KOT or store-control test has been run yet.

### Update, release hardening and live-state verification, 21 December 2026 (evening)

- **Fifth hardening wave (2026-12-22, root `18f8461`, customer `21643186`, partner `633e292`):**
  Firestore rules (canonical + both mirrors, SHA-256 `974D197B…`) deny every client role
  writes to server-owned Petpooja branch state (`petpoojaTaxes*`, `petpoojaItemCount*`,
  `petpoojaDelist*`, `lastPetpoojaSync`, `packaging`), add Petpooja tax/sync keys to
  `products` branch create/update masks, extend the legacy `menu/{branchId}/items` mask to
  identity/dietary/image/combo/delist/tax/marketing fields, block deleting a branch with a
  close marker, and bind branch chat updates to `channel_<branchId>`. Functions treat legacy
  `CANCELED` as cancelled across payment confirmation/refund/verify/coupon paths, add
  `READY_FOR_PICKUP`/`READY_TO_SERVE`/`CANCELED` to `deriveConfirmedLaterStatuses`, extend the
  `payment.failed` no-downgrade guard to legacy captured/paid shapes, and validate Petpooja
  callback client refs with `isSafeDocId` (parking unsafe refs as `unsafe_order_id`). Root
  release tooling adds `orders (branchId, createdAt asc)` + Partner
  `pos_sync_divergences (branchId, updatedAt desc)` index shapes (23/23 OK live), fixes 404
  list false-PASS in the staff audit, adds deployed Petpooja config and non-ACTIVE worker
  checks to readiness, rejects `ALLOW_LEGACY_CLAIM_ADMIN=true` in rollout, validates
  PKCS#12/JKS structure in release secrets, and requires exact `<10-char Team ID>.<bundle>`
  AASA appIDs + JavaScript content types on `.js` assets. Partner pins the server-owned
  `isOpen` gate from the fresh read on `updateStore` and `bulkUpsert` open-store paths.
- **Readiness (`node scripts/release/hl-road-readiness.mjs --live --json`, 2026-12-23, re-run after eighth wave):**
  Firestore 12/13 PASS (1 blocker: menu sync 35h stale > 24h; 0 warnings). Local profile 4 blockers (`PETPOOJA_ONLY=true`,
  non-live `RAZORPAY_KEY_ID`, missing `RAZORPAY_KEY_SECRET`, non-live customer
  `VITE_RAZORPAY_KEY_ID`) and 4 warnings (`VITE_PETPOOJA_ENABLED=false` in both
  apps, stock push off, Shadowfax off, owner-accepted FSSAI). Endpoints: 3
  blockers (`menu-scope` 503, `checkout-config` 503, stale live legal terms);
  `/health` PASS. Deployed runtime: 3 blockers (`api`-only with 0 Cloud
  Scheduler jobs, `PETPOOJA_ONLY=true`, missing VPC connector `burgonomics-conn`/
  `ALL_TRAFFIC`), 2 supporting warnings (Razorpay server keys, no courier env),
  OTP PASS and deployed Petpooja config check PASS (enabled + credentials + live
  URLs). Total 11 BLOCK / 6 WARN / 18 PASS (the extra blocker is `firestore.menu_sync`: the latest sync is 35h old, max 24h, because the api-only deployment has no scheduler job).
- **Deployed runtime (2026-12-21):** only `api` (GEN2, `asia-south1`). No VPC
  connector, no Razorpay key id/secret (webhook secret present), no
  Borzo/Shadowfax env or credentials, 0 scheduler jobs. The local production
  profile has Borzo configured; the deployment does not.
- **VPC egress (fixed in source 2026-12-21, not deployed):**
  `functions/src/config/vpcEgress.ts` is imported first by `index.ts` and applies
  `burgonomics-conn` + `ALL_TRAFFIC` through `setGlobalOptions` on
  `burgonomics-prod`. firebase-tools 15.34.2 ignores the `firebase.json`
  `functions[].vpcConnector` stanza for 2nd-gen functions; the stanza stays as a
  declarative record and staging-parity assertion. Static egress is
  `34.180.60.7`. Verify after deploy with
  `gcloud functions describe api --region asia-south1 --gen2 --project burgonomics-prod --format="value(serviceConfig.vpcConnector)"`.
- **Hosting (2026-12-21):** `https://burgonomics.web.app` serves a
  `burgonomics-7faa8` bundle (env/firebase chunks; deployment files last
  modified 2026-12-02) with stale legal copy and empty customer + partner AASA
  files;
  `node scripts/verify-live-hosting.mjs` fails 23 facts. The verifier now
  asserts the served customer/partner bundles name `burgonomics-prod` and not
  `burgonomics-7faa8`. The local `dist/mobile` and the Customer release AAB/APK
  are staging-targeted (do not upload); the Partner release AAB is
  production-shaped.
- **Auth/CSP/App Check (2026-12-21):** the customer app shell and customer
  Hosting targets allow `https://recaptcha.google.com` in CSP; the QuickAuthSheet
  resend keeps `RecaptchaHost` mounted. App Check remains monitor/unenforced
  (`APP_CHECK_ENFORCEMENT=false`): `VITE_RECAPTCHA_SITE_KEY` is missing and the
  current reCAPTCHA key allows `burgonomics-prod.web.app`/firebaseapp domains but
  not `burgonomics.web.app`. The production phone provider is enabled (test
  number masked); authorized domains include the production customer/partner
  hosts and `burgonomics.web.app`, not localhost.
- **Android release origin (2026-12-21):** the production Android release lanes
  run `burgonomics-foundation-core/scripts/apply-android-origin.mjs` after
  `cap sync android` (customer only; run with the customer app as cwd) to set
  the packaged `server.hostname = "burgonomics.web.app"` while
  assets stay local; remote `server.url` mode is refused. Physical-device
  verification is still outstanding (test number + one real SMS,
  `location.origin`, app links, offline assets, Razorpay; one-time storage scope
  change on upgrade). iOS AASA/Team ID and the iOS `WKAppBoundDomains`/localhost
  issue remain open.
- **Release workflows/secrets (2026-12-21):** reserved `FIREBASE_*` env writes
  removed; both production and staging lanes propagate Borzo/Shadowfax from
  secrets/variables (production enforces fail-closed gating and live-host
  validation; staging allows staging hosts); `--check-otp`,
  `--check-legal`, `--check-provider-hosts` added. Root gitleaks history scan
  (8.30.1) + `.gitleaks.toml`; credential ignores hardened in all three repos.
  The customer `android-build.yml`, `ios-distribution.yml` and root
  `android-release-aab.yml` enforce the mobile boot budget; the root AAB lane
  checks customer App Links certificates; partner `prepare-native-config`
  refuses stale env files and the partner mobile preflight merges Vite env in
  order. Local Android release builds need JDK 21 (Android Studio bundled JBR).
- **Rules/indexes/data (2026-12-21, rules status refreshed 2026-12-22):** Firestore rules deployed are the
  2026-12-20 snapshot; repo rules have since advanced (`7a8b58ee`, `3211c31f`,
  `87e56cc5`, `63f0c4f5`, `18f8461`, `1a5795f`) and await an approved deploy (canonical and
  both app mirrors byte-identical SHA-256 `974D197B…`). Storage rules are one
  boundary character behind: the active
  Storage ruleset (created 2026-12-02) has `< 5 MB`, the repo has `<= 5 MB`;
  deploy `--only storage` after approval. 47/47 composite indexes are READY and
  all 23 preflight query shapes (22 backend + 1 Partner divergence) answered OK
  on 2026-12-22. No TTL policy is registered on either
  project. No orders or payments exist in production yet.
- **Code fixes landed (repo only until deployed):** root code `1a5795f` (rules/tooling/functions included; this docs snapshot follows on root `main`; `b2480b8` excludes the new emulator rules suite from the default unit run), customer `1f9c405c`, partner `fdb7e30`. Sixth hardening wave (2026-12-22): functions hardened account erasure (checked-empty Auth identity sanitizes `users/{uid}`, `identityChecked` marker; guest ticket relink uses `support_tickets`; staff scope changes strip unjustified branch-channel membership; age-retention anonymises `requestedBy`), settlements/payouts/refunds (fail-closed payout amount validation sync+probe, transactional stale-claim marker clear, reservationless `refund.failed` replay marker, duplicate-conflict resolution restores prior recovery marker, coupon `commitNow` revalidates live caps/eligibility), Petpooja sync (outcome-aware stock-webhook branch lookup with 503 retry + park, addon contract in fail-closed stock verdict, generation-stamped pending-alert leases), and dispatch/order lifecycle (Shadowfax poller/patch terminal & rider-cancelled guards + dead dispatch-ready cleanup with paging, `DELIVERED` forward-only timestamp handling, Porter terminal/cancel parsing and cancelled-order DELIVERED refusal, Porter manual paste reconciliation/correlation fences + fresh branch reauth, timestamped/recoverable Shadowfax cancel guard persisting `remoteCancelled`, customer cancel refusal on parked reconciliation/pending-correlation orders + cancel-side-effect alert, out-for-delivery requires live courier/in-house rider). Customer `1f9c405c`: cart ignores foreign-store ready quotes and uses unserviceable delivery packaging only for delivery; root untouched. Partner `fdb7e30`: delivery/ticket/KDS86/branch controls mirror exact server write-role matrices, support/regional read-only, and stale staff-closed branch settings reopen via `isStoreClosedByStaff` sends the server gate change. Fifth hardening wave (2026-12-22): root `18f8461` rules deny
  all client writes to server-owned Petpooja branch state and branch delete when
  a close marker is present, extend products branch masks with Petpooja
  tax/sync/ghost fields, extend the legacy menu item mask to
  identity/dietary/image/combo/delist/marketing keys, and bind branch chat
  updates to `channel_<branchId>`; functions treat legacy `CANCELED` as
  cancelled across payment confirmation/late-capture/verify/coupon paths, add
  `READY_FOR_PICKUP`/`READY_TO_SERVE`/`CANCELED` to
  `deriveConfirmedLaterStatuses`, extend the `payment.failed` no-downgrade guard
  to legacy captured/paid shapes and amounts, and validate Petpooja callback
  client refs with `isSafeDocId` (parking unsafe refs as `unsafe_order_id` and
  hashing unsafe park doc ids); root release tooling adds the orders
  `(branchId, createdAt asc)` and Partner pos_sync_divergences
  `(branchId, updatedAt desc)` index shapes (23/23 verified live), fails closed
  on 404 list responses in the staff audit, adds deployed Petpooja config +
  non-ACTIVE worker checks to readiness, rejects `ALLOW_LEGACY_CLAIM_ADMIN=true`
  in rollout, validates PKCS#12/JKS container structure, and requires exact
  `<10-char Team ID>.<bundle>` AASA IDs plus JavaScript content types on `.js`
  assets; partner `633e292` pins the server-owned `isOpen` gate from the fresh
  read on `updateStore`/`bulkUpsert` open-store paths; customer `21643186` syncs
  the rules mirror. Fourth hardening wave (2026-12-22): root `9eb694b5`
  replaces fail-open path-resolution main guards (`audit-staff-rule-access`,
  `verify-live-hosting`, `verify-firestore-indexes`) with suffix guards so
  symlink/case spellings cannot silently exit 0; sends `x-goog-user-project`
  only for user ADC (service-account deploy ADC would get USER_PROJECT_DENIED);
  refuses CSP with neither `script-src` nor `default-src`; pins production
  client `VITE_FIREBASE_MESSAGING_SENDER_ID`/`APP_ID`/real `API_KEY`; adds
  staging-aware `--check-petpooja-shapes` and invokes it in `deploy-staging.yml`
  before `.env` write; contract-tests Play App Signing env binding and Petpooja
  writer env propagation. Customer `6bbfc288`: malformed cert pins no longer
  echo raw values; `archive_ios.py` cleanup continues past BaseException
  cancellation without replacing a primary error and `write_claimed_profile`
  loops over short writes; generated-config tests bound source sections and
  check splash backgroundColor; `generate-assetlinks` tests clear
  `ANDROID_ASSETLINKS_PINS`; customer `android-build.yml` now requires
  environment `android-release`, repository variable `ANDROID_RELEASE_ENABLED`
  exact `true`, and the default branch (strict first-step preflight). Partner
  `be1f2ff7`: all 16 dev-harness PS1 scripts route adb calls through an
  `Invoke-Adb` wrapper that throws on non-zero `$LASTEXITCODE`; `archive_ios.py`
  rejects Unicode digits in version overrides and labels xcodebuild failures as
  archive; `.env.example`/`NATIVE-RELEASE.md` corrected for vendor-managed stock
  push, still-required webhook secret, x-petpooja-token header and dead push
  flags; admin store closure routing now mirrors `resolveStoreWrite`
  closure-in-force (POS-sourced override/branch close still routes through the
  server resolver); KDS tests assert `{ silent: true }` priming/arming and
  kdsAudio pins silent-arm behavior; adb wrapper uses automatic `$args` for PS 5.1.
  Partner commit `a938612` carries the PS 5.1 wrapper update. Third hardening wave: root `ed69c160`
  fixes the POSIX staff-access token path (`gcloud` direct, no `cmd.exe`),
  matches CSP keyword-sources case-insensitively, rejects duplicate normalized
  `PETPOOJA_WEBHOOK_TOKENS` outlet IDs in both preflight and deploy-env gates
  (matching runtime 401 behaviour), requires the complete production client
  Firebase web config (`AUTH_DOMAIN`, `STORAGE_BUCKET`, `API_KEY`,
  `MESSAGING_SENDER_ID`, `APP_ID`) and adds `check-live-keys` + workflow
  contract tests; root guards, Functions CI and Web E2E are green at
  `ed69c160`. Customer `092de3f8` (includes `f381611b`) limits BannerCarousel
  CTA targets through `sanitizeRedirectUrl` plus a `/menu`/`/offers` allowlist,
  strips signing/step secrets from every iOS archive child environment, moves
  password-bearing `security` commands to `security -q -i` stdin (no argv
  secret), accepts line-wrapped base64 secrets, extends generated
  capacitor-config drift coverage (local iOS artifact regenerated), restores
  the em-dash tracking copy, and fails the Android release App Links gate
  closed unless `PLAY_APP_SIGNING_CERT_SHA256` is set or the repository
  variable `PLAY_APP_SIGNING_NOT_ENROLLED=true` confirms non-enrollment;
  customer CI is green at `092de3f8` (iOS Build green at both `f381611b` and
  `092de3f8`). Partner `af886da4` (includes `73a20e2`) applies the same iOS archive
  argv/env hardening, corrects `.env.example` Petpooja server instructions to
  the backend contract and removes dead legacy `VITE_WORKSPACE_ID` /
  `VITE_PORTAL_MODE` from `.env.staging`, with updated KDS silent-prime and
  server close-marker tests; partner CI is green at `af886da4`. Second hardening wave (2026-12-22): admin-store close
  marker pinned on brand updates with marker echo in the Partner directory
  service; admin-store branch metadata arm scoped by the document's branch
  links; product catalogue marketing/diet/image aliases masked and forged `id`
  denied on combo create; Shadowfax ALLOTTED poll clears the accept-overdue
  marker and the timeout sweep is transactional + cursor-scanned with clears on
  Porter poll/manual paste/in-house assignment; late-capture refund stamps only
  owned payment keys instead of merging a stale whole map; Customer tracking
  handles a live rebooked rider, inconsistent cancelled-kind rider cancel and
  refunded payment truth, NO_RIDERS_FOUND timeline remap, hidden SVG filename
  rejection across form/hook/service, and the Android print bridge is attached
  only to popups opened by the app bridge (nested network popups never get it);
  Customer production-mode boot budget is calibrated (`--profile=production`,
  470,000 B ceiling) while staging CI keeps 459,000 B; Partner KDS primes the
  first owned snapshot silently and arms the repeat loop without a false arrival
  cue, bulk cancel re-checks fresh rows before cancelling, read-only roles lose
  the dispatch card, staging lanes use `build:mobile:staging`, signed-release
  concurrency uses `queue: max`, and release URL/preflight port checks are
  tightened. Deploy tooling: production/staging rules deploys run the staff
  access audit; production Petpooja URL/callback/token shapes are validated
  before writing `.env`; hosting deploy decodes the SA only at deploy time;
  root guards assert the partner guard tests actually ran; live CSP audit
  covers `script-src-elem`/`script-src-attr`; live-key regex matches the local
  preflight; client env preflight validates Firebase authDomain/storageBucket
  consistency when present. Earlier dispatch hardening: Shadowfax
  static shared-header refused in declared production (raw-body HMAC required);
  `SHADOWFAX_HMAC_CONFIRMED=true` required by deploy writer, rollout preflight,
  readiness and runtime eligibility; pending-correlation promotion requires
  exact token + provider evidence; dispatchBook stamps the attempted provider
  before POST; rider allocation clears `dispatchAcceptOverdue`. Customer
  `RIDER_CANCELLED` tracking/timeline stays non-terminal; SVG evidence rejected
  locally. Partner KDS page sync is mute->unmute only; parked rider-cancelled
  orders can cancel despite retained ids; OTP modal has synchronous re-entry
  latch; stale async selected-order patches re-check id; read-only order detail
  stepper hides write controls. Rules: combo product creation owner-only,
  dietary/catalog-sync fields masked, admin store pricing bounded,
  storeStatusSource pinned. Earlier fixes: stock
  field fail-closed/dedup, KOT prep time + reprice totals/receipt, Petpooja
  replay IST pin, legacy delivery-OTP eligibility, canonical ownership,
  refund-cancel obligation, counter-UPI settlement corrections, server-owned
  dispatch cancel fields in the rules mirrors, VPC; partner OMS cancel/role
  gates, dispatch+OTP modal, conflict classifier and CSP-safe
  print/notes/quote retries; customer CSP-safe receipt, quote-store binding,
  unrounded geofence and QuickAuth resend; rule mirrors updated. Grouped detail
  is in `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md` §7.

## Seventh hardening wave and launch-hardening verification (2026-12-22)

- **Reviewed HEADs:** root code `ff7a34d0` (docs commit follows on `main`), customer `899cf422`, partner `d0fee74`. Rules are unchanged from the sixth wave: canonical + both app mirrors stay byte-identical SHA-256 `974D197B…`; deployed Firestore rules remain the 2026-12-20 snapshot and deployed Storage rules remain one `<`/`<=` boundary behind. No production deploy, real order, payment, courier booking or KOT was performed.
- **Root release/workflows (`ff7a34d0`):** production/staging deploy `test` jobs now run the Storage rules emulator for `storage`/`both` scopes (JDK 21, pinned `firebase-tools@15.34.2 --ignore-scripts`, `npm run test:storage-rules`, timeout 20m) before the approval-gated deploy job; release/deploy concurrency uses `queue: max` with `cancel-in-progress: false`; the customer emulator harness gate extracts and executes validator/parity scripts from the PR base commit and rejects PRs editing `.github/workflows/scripts`; JKS magic is validated as real `FEEDFEED`; every global CLI install uses `--ignore-scripts`; secret-bearing release/deploy jobs enforce the default branch via job `if` plus pre-checkout ref preflight. Partner hosting CSP in both `firebase.json` and `firebase.staging.json` now matches the partner shell meta: `https://*.firebaseapp.com`, `https://recaptcha.google.com` and `https://apis.google.com` are allowed in `script-src`/`frame-src` as required by web `getAuth()`'s authDomain iframe, Firebase Auth's iframe loader and reCAPTCHA v3; exact allowlist/guard tests updated. Assetlinks fingerprints/packages and AASA generators were re-verified consistent with signing pins.
- **Functions (`ff7a34d0`):** shared `docIds` single-segment validation and token schemas now cover route/service boundaries (ticket ids keep legal legacy punctuation while rejecting path traversal/reserved ids; refund cursors match the 512-char service contract; dispatch/broadcast token/cursor bounds use the 500-char token schema; coupon schemas normalize spaced/legacy codes before doc-id validation; store public-doc projection bounds text/maps/arrays/coordinates; delivery OTP keeps its no-trim id contract). Routes preserve typed guest/token validation statuses and add uid/IP route limiters; token dispatch/broadcast data bounds, store resolve-write clean-id handling, strict-priority branch scope, ticket message skew guard, inbox tri-state lease retention, per-transition delivery-mirror dedupe, token retention when topic unsubscribe fails, chat nested-map anonymisation, legacy scope cleanup, promo consent fail-closed on unreadable reads, age-retention Storage delete-before-commit with idempotent retry, failed-only support-notice retry, and tier-aware ledger retry for manual escalation alerts are all regression-tested.
- **Customer (`899cf422`):** iOS IPA verification script/workflow now requires exact `build/ipa/App.ipa`, validates signatures/entitlements/profile/team/aps-environment and bundle-id counts; account-scoped state fixes preserve real guest notes/table/instructions across sign-in, sanitize persisted cart lines/modifiers/promo (omitted modifier delta = 0; `CartModifier[]` customizations accepted), scope location/tickets caches by uid, and fence PaymentRepository checkout caches/in-flight requests with auth uid + `currentIdentityEpoch()` including same-uid OTP re-login. Workflows use `queue: max`; customer CI/iOS rerun evidence is recorded in the runbook.
- **Partner (`d0fee74`):** sign-out/account-switch purge covers Petpooja outbox and per-outlet POS sync-pending ledgers plus registered admin in-memory stores; Petpooja outbox replay merges concurrent enqueues; constructor-time storage quota/denial now fails closed (no silent memory-only queue) and any non-DOM memory fallback is cleared via the user-data reset registry; KDS acknowledged-bump retirement reports `persistenceFailed` and warns instead of claiming sync when local cleanup fails; iOS IPA/AAB verification and exact AAB artifact path with retention are enforced; partner web CSP header/meta parity includes Firebase auth/reCAPTCHA origins. Partner CI green at `d0fee745`.
- **Low residuals:** customer runtime `.example` API fallback fails closed in production/release (staging warns); the best-effort browser-error beacon targets `/api/error-report`, which has no deployed route (SPA rewrite swallows it; payload is redacted and non-sensitive). A local ignored partner iOS generated AASA can hold a stale placeholder until regenerated with `APPLE_TEAM_ID`; no AASA is committed.
- **Owner/vendor blockers unchanged:** live Razorpay keys/KYC/bank docs, Borzo wallet funding/company requisites, confirmed FSSAI licence decision, Shadowfax contract/HMAC confirmation/credentials, GitHub production/mobile secrets (including Apple Team ID), Play App Signing pin/confirmation, physical device OTP/Razorpay/App Links verification, production hosting deploy, and on-site Petpooja save_order/KOT/86ing verification.

## Eighth hardening wave (2026-12-22)

- **Reviewed HEADs:** root code `3e27b770` (docs commit follows on `main`), customer `8033b527`, partner `6c4d0f7`. Rules are unchanged: canonical + both app mirrors stay byte-identical SHA-256 `974D197B…`; deployed Firestore rules remain the 2026-12-20 snapshot and deployed Storage rules remain one `<`/`<=` boundary behind. No production deploy, real order, payment, courier booking or KOT was performed.
- **Root release/workflows (`3e27b770`):** the signed-AAB lane rejects any app ref other than `main` before checkout, so a feature branch cannot execute its own Gradle code while the production keystore is decoded; production hosting rejects non-`main` customer/partner refs; the `RULES_SYNC_TOKEN`-bearing rules-drift job is now schedule/dispatch plus exact-default-branch only with a pre-checkout preflight; guard tests prove `RELEASE_CERT_SHA256` reaches the Gradle step itself and that both hosting build steps receive `APPLE_TEAM_ID`; the pre-deploy validator now fails an AASA team id that does not match `APPLE_TEAM_ID`.
- **Functions (`3e27b770`):** markerless legacy captures are admitted to manual KOT retries and classified ONLINE; permanently malformed Petpooja order callbacks return a typed 4xx, and parked 86ing toggles return a retryable 503 instead of a false 200; coupon codes over 64 characters are rejected rather than truncated; replies keep an escalated ticket in `escalated`; age retention re-examines already-marked rows so patch builders can repair residual PII; pending notice scans order newest-first so unresolved ledger rows cannot head-block newer notices; staff channel cleanup pages the token ledger and reports honest truncation; and chat title anonymisation no longer rewrites a surviving participant when two display names collide.
- **Customer (`8033b527`):** route-local resume/gateway/reprice/accepted-total state is cleared on an account change (same-uid epoch changes stay fenced by the completion scope); the resume internal id binds only after the owner-scoped read; `/payment` takes the cross-tab gateway lock; uid-scoped pending cash/online drafts survive sign-out for lost-response recovery; order creation ignores expired/foreign quotes; cold-start guest drafts no longer overwrite an account's saved fields; persisted cart lines are checked for outlet consistency and duplicate ids; the table number clears after a completed order, an open gateway still persists its submitting-uid proof across an account change, and an account draft saved at another outlet is not merged into a guest sign-in draft; order support links preserve `orderId`; an empty history bucket after a successful read no longer reports degraded cached rows; cancelling a delivered/failed order returns a typed refusal instead of a refund promise; REFUNDED copy now says the bank may take 5–7 business days; and the confirmation node is labelled `Order Confirmed`, not `Kitchen Accepted`.
- **Partner (`6c4d0f7`):** server-accepted/stale KDS bumps whose local retirement write failed are quarantined by exact queued tuple across page remounts, never auto-replayed; only the local cleanup is retried when storage recovers. Stale-retirement failures still show the stale notice and refresh, and an enqueue for the same already-applied target reports cleanup pending rather than a fresh queue.
- **Residuals:** the broadcast cursor can re-send a duplicate token row across waves; the hosting lane now pins the AASA team id to APPLE_TEAM_ID, while assetlinks fingerprints still await an owner-supplied Android signing pin; a same-repo PR can still edit the harness workflow itself (review-enforced); the `android-release-*` environments still need required-reviewer protection so a dispatched branch copy cannot receive the keystore secrets. CI evidence: root `3e27b770` Root guards, Functions CI and Web E2E green; customer `8033b527` CI + iOS green; partner `6c4d0f7` CI green. Owner/vendor blockers are unchanged.

## Ninth hardening wave (2026-12-23)

- **Reviewed HEADs:** root code `d078f5e8` (docs commit follows on `main`), customer `bd95c3b5`, partner `6c4d0f7` (unchanged this wave). Rules are unchanged from the eighth wave: canonical + both app mirrors stay byte-identical; deployed Firestore rules remain the 2026-12-20 snapshot and deployed Storage rules remain one `<`/`<=` boundary behind. No production deploy, real order, payment, courier booking, KOT or 86ing was performed.
- **Functions (`d078f5e8`, commits `2066fd9`, `30c54c8`, `20e14cf`, `ed7926a`, `a7db0ed`, `3c04ecb`, `d078f5e8`):**
  - **Auth:** guest migration refuses names that collide with the reserved/platform vocabulary (`MIGRATION_NAME_RESERVED`) instead of letting a migrated guest adopt a staff/external display name.
  - **Erasure (fail-closed):** ticket-evidence erasure now separates two cases that used to be treated the same. An attachment URL that addresses OUR bucket but cannot be bound to the ticket customer's own `support-evidence/<uid>/` folder returns `evidence_unbound` with nothing deleted and the references retained, so a photo can never stay readable behind a permanent download URL while the row reports success. A URL for another host, or a Storage URL that explicitly names a different bucket, is not ours to delete - the reference drop is the whole obligation - so age retention no longer stalls forever on legacy external links. `addressesOurStorage` treats an unreadable bucket segment on our own host as fail-closed.
  - **Erasure (ops honesty):** the age-retention ops snapshot now carries the evidence `errorCode` and says those rows were left un-anonymised (retryable transport failures clear next run; an `evidence_unbound` row needs a person), instead of claiming everything is retryable.
  - **Notification topics:** `/notifications/subscribe` records the granted topics on `device_tokens/{token}.topics` (FCM has no reverse lookup), `/notifications/unsubscribe` prunes them (best effort, so a ledger write can never turn a successful unsubscribe into a 500), and logout (`unregisterDeviceToken`) releases the recorded topics before the owner-gated delete. Account deletion releases the previous staff scope before deleting device tokens, and staff channel cleanup releases the tracked superset - a brand/support token can hold an arbitrary branch topic the scope diff cannot enumerate - and only removes the row once every topic released (`releaseTopics: false` there so FCM sees each topic once).
  - **Notification badges:** `pushToCustomer` counts the inbox row it is about to write (+1, capped 99), and topic sends no longer stamp a legacy `aps.badge = 1` over a device's real badge.
  - **Order notifications:** legacy US-spelled `CANCELED` now runs the cancellation path (refund-review obligation, staff alert, cancellation copy). The delivery-mirror marker and delivered-key list are committed inside a transaction that re-reads the order, so two transitions processed concurrently merge instead of the last writer regressing the marker and dropping the other's key.
  - **Tickets:** resolution/customer-escalation notice retries are dropped (marker cleared) when the ticket is no longer resolved/escalated, so a failed resolution push cannot tell a customer their reopened ticket is resolved. The escalator also samples the newest tickets every run, so long-lived pending markers can no longer consume the oldest-first window and starve new escalations.
  - **Broadcast audience:** device registration stamps `role`/`isStaff` from the authenticated caller, so the broadcast history's `staffDevices`/`customerEligible` split is no longer always `0`/`eligible`.
- **Customer (`bd95c3b5`):** the iOS distribution gate no longer spawns a bare `python` (macOS/ubuntu runner images ship `python3`, so the guard used to fail with `status: null` and block every signed release): `scripts/python-runner.cjs` resolves `python3` first, then `python`, and throws when neither exists instead of skipping. `scripts/prepare-native-config.mjs` stops writing the developer's `.env` (only `.env.production` and the native config are ours), which also removes the confusing staging build that saw live production values afterwards.
- **Gate evidence:** root `npm test` 669/669 at the `d078f5e8` tree. Functions full suite green at `a7db0ed6`: 6831 passed, 9 skipped (596 files: 594 passed, 2 skipped), `npm run build` (tsc) exit 0; the following two commits add three registration tests and an ops-message change, are covered by CI green at `d078f5e8`, and a local re-run is in progress. Customer node guards at `bd95c3b5`: 117 tests, 116 passed, 1 skipped (`validate-ios-workflow.test.cjs` + `prepare-native-config.test.mjs`). CI: root `8d62e630`, `a7db0ed6`, `3c04ecb` and `d078f5e8` Root guards + Functions CI green; customer `8033b527` CI + iOS green (previous HEAD) with `bd95c3b5` CI/iOS running; partner `6c4d0f7` CI green.
- **Residuals:** an urgent ticket page (born-urgent or raised-to-urgent) is still fire-once: a transport failure is snapshotted and acknowledged, with no durable retry marker (the 60-minute SLA ladder is the only recovery). Topic release at logout is best effort - an FCM outage during logout can leave a subscription, which the device's next owner re-subscribes under its own account on launch (the ledger row cannot survive the delete that is the point of logout). A `pending`/`unknown` dispatch record can still hold a notice marker forever; the newest-ticket sweep bounds the starvation, it does not remove the marker. Eighth-wave residuals are unchanged: cross-wave broadcast duplicate token, assetlinks pin awaiting an owner-supplied Android signing fingerprint, harness-workflow self-edit review-enforced, `android-release-*` required reviewers still needed. Owner/vendor blockers are unchanged.

## Ninth wave - final reconciliation (2026-12-23)

- **Reviewed HEADs (supersedes the wave line above):** root code `8b1e5b0f` (docs snapshot follows this section), customer `435e983d` (CI green), partner `e9809dd` (CI green). Firestore/Storage rules are unchanged from the eighth wave (canonical + both app mirrors byte-identical; deployed Firestore rules remain the 2026-12-20 snapshot; deployed Storage rules remain one `<`/`<=` boundary behind). `firestore.indexes.json` now declares 49 composites (the two new ordered pending-notice retry indexes); the live project still has the deployed 47 until an owner-approved `--only firestore` deploy creates them - until then the scheduler's ordered notice query falls back to its unordered read. No production deploy, real order, payment, courier booking, KOT or 86ing was performed.
- **Payments (`e4af045`):** a `payment.failed` for a DIFFERENT attempt can no longer fail an order that is holding an authorized-but-uncaptured payment - the monotonic guard now also binds `awaitingCapturePaymentId`, so the C11 sweep keeps seeing (and can release) the live hold instead of the order silently becoming re-payable. A capture "correction" for an order with no stored total now parks (`confirm_amount_unknown`, flagged `captureCorrection`) instead of confirming blind. `resolveDiscrepancy` reads the `needs_review` status and writes the decision in ONE transaction: a concurrent second resolver gets the documented 409 instead of overwriting the first decision.
- **Petpooja (`fc402c5`):** a payload that asserts nothing (`in_stock: 2` "Do Not Track", or an omitted/unknown flag) now answers HTTP 200 instead of the retryable 503 that invited endless vendor redelivery. A `pending_retry` row that still carries a send-claim timestamp defers the POS cancel instead of recording the terminal `not_pushed` (the POS may hold a live ticket). A bare `synced` row dedupes in the push path exactly like the retry lane (no duplicate KOT from a double-tapped button or an outbox replay). Push-claim freshness in the scheduler/cancel lanes uses the push-claim TTL constant. A wrong `x-petpooja-token` is reported as an invalid token instead of a "missing bearer header".
- **Auth / privacy (`6e1cf0a`, `6e0a98a`, `0b10f58`):** guest relink now reads BOTH ownership aliases together - `customerId: "guest"` + `userId: "customer_A"` is protected instead of rewriting customer_A's order - while a half-relinked guest row (userId already the target) is finished idempotently and a retry after a failed batch converges without re-migrating (counts no longer inflate). Evidence erasure skips an admitted bucket name that does not exist (a 404 bucket cannot hold an object) and fails closed only when NO admitted bucket was reachable, which stops every account deletion being permanently "evidence retry pending" for a speculative legacy name. The deleted-staff topic scope is persisted on the erasure ledger before the batch destroys `admins/{uid}`/`users.role`, so a retry after a failed unsubscribe can still release those topics; staff cleanup keeps tracked topics the reduced scope still justifies and only detaches a row when something stale was actually released. Age-retention evidence failures report their `errorCode` and say the rows were left un-anonymised.
- **Customer (`bd95c3b5` -> `ba4edb67`):** the iOS distribution gate resolves `python3` first (macOS/ubuntu runners ship no `python`, so the guard used to fail closed before any signing), and production config no longer overwrites the developer's `.env`. A resumed order's payment no longer stamps the live cart as "the paid basket" (an unrelated cart kept no false do-not-pay marker); a gateway-dismissal record survives a session/cart change by persisting under the SUBMITTING uid (with no basket hash bound when the live cart is not the charged basket); recovery records keep the gateway payment id; the finalized paid-basket guard releases on an in-page cart change so a coupon edit is not stuck until reload; a held online gateway order is no longer reopened after the customer switches to Pay at Store. Lint formatting for the new resolver was fixed in `ba4edb67`; the staging boot budget was calibrated 459,000 -> 460,500 B with the measured value, the narrative's headroom arithmetic and the pinned constant updated together (`ae465cd2`), and the release-pipeline/ boot-budget contract tests pass 98/98.
- **Partner (`3e702e4`, `5459754`):** the KDS board filters on the CLAMPED read scope, so a persisted selection outside the assignment no longer yields a silent empty board that still claims "Makeline Live" with no outlet picker; the audio-unlock modal receives the real unlock result (a refused resume shows the blocked notice); mute-preference storage failures can no longer crash the KDS render or the mute handler. Bump failures are classified by outcome (`classifyBumpFailure`): a 4xx refusal is shown and NOT queued, while transport loss/timeouts/AbortError/5xx/browser-offline are queued for a replay that carries `expectedStatus` (an old message regex queued a 500 mentioning "Firestore" as "offline" yet silently dropped the real timeout whose outcome was unknown). Recall's precondition is now the status the bump PRODUCED (`bumpedStatus`), so another terminal's later transition is refused as stale instead of being rolled back.
- **Release tooling (`3c00d33`, `0b10f58`, `8b1e5b0f`):** deploy writers refuse values containing `#` or a quote (dotenv would truncate/strip them while CI had validated the full secret); release entry-point detection is case-insensitive and separator-normalised (an odd spelling no longer runs a gate with the guard false); hosting parity compares `public`; the partner-CSP guard FAILS instead of skipping when the partner checkout is absent; the harness deep-YAML check now reports a visible skip and its subtest is properly attached. The owner-acceptance test now requires the REAL generated legal facts (a missing customer checkout fails instead of validating a synthetic fixture), and a `firestore`/`both` deploy now verifies the required composite index shapes AFTER the manifest ships (bounded 10-minute retry for a freshly built index) instead of leaving firestore-only dispatches unchecked. An addendum test pins the two pending-notice indexes.
- **Notifications (`89979c7`, `ceac9763`):** `/notifications/subscribe` and `/unsubscribe` use `allSettled`, so one rejected FCM call is a per-topic failure (reported in the body, ledger records only what landed) instead of a 500 that skipped the ledger; the direct-send ownership re-proof now fails CLOSED when the token ledger cannot be read (it previously sent anyway).
- **Gate evidence:** Functions full suite green locally at `0b10f58`: 6849 passed, 9 skipped (597 files: 595 passed, 2 skipped), `tsc` exit 0; the two later functions commits pass their targeted suites + `tsc` and a fresh full local run is in progress (Functions CI green at `89979c7`). Root guards: 670/670 locally, green in CI at `8b1e5b0f` and every earlier commit of the wave. Customer at `435e983d`: CI GREEN (web build/typecheck/lint/unit suite, Android debug, Firestore rules emulator, Playwright gates, gitleaks); iOS Build lane running; local tsc 0, lint 0 errors, staging boot budget PASS (460,068 B gzip against the calibrated 460,500 B ceiling; production profile stays 470,000). Partner `e9809dd`: CI GREEN including the iOS simulator lane after a rerun (earlier `c2ca540` lost only that lane to a runner cancellation; its web/Android/rules/gitleaks jobs were green).
- **Residuals (new, verified not fixed):** ~~an urgent ticket page is still fire-once~~ (FIXED in the follow-up section below: triggers write `urgentAlertPending` and the reminder scheduler re-sends it); topic release on logout is best effort; a `pending`/`unknown` dispatch record can still pin a notice marker (the newest-ticket sweep bounds starvation); root CI's `--check-legal` cannot see the app-repo legal facts file when the app checkout is absent (the owner's local `--confirm` gate covers it); `firestore`-scope deploys still skip the index preflight; `firestore-rules-drift --local-only` exits 0 when a checkout is missing; the rules defense-in-depth items (users self-write denylist for `isAdmin`/`isOwner`/`isBrandOwner` and suspension metadata, chat channel display-name pinning) are NOT changed because the rules emulator cannot run on this host (JDK 8) and is only proven in CI - they remain queued rather than claimed fixed.

## Payout and dispatch audit follow-ups (2026-12-23)

- **Reviewed HEADs:** root code `d9b96052` (docs commit follows), customer `435e983d` (CI + iOS green), partner `e9809dd` (CI green; the earlier `c2ca540` iOS-simulator cancellation went green on rerun). Rules unchanged; no production action.
- **Payouts (`86b4c27`, test `3608d1e8`):** the legacy un-stamped-order probe now requests `limit+1` so a FULL 500-row page is not read as truncation (a month with >=500 orders no longer blocks every payout forever). Reconciliation pages the non-terminal set by document id (<=2,000 per run) instead of re-probing the first 500 rows forever. The stale-claim probe no longer overwrites another payout's `duplicate_payment_reference` hold (which made the hold unresolvable by either payout). `normalisePaymentReference` now REMOVES all whitespace, so `"UTR 1234 5678"` and `"UTR12345678"` are one identity for the per-branch ledger and the estate-wide claim. An un-stamped completed cash row whose amount is unprovable (ambiguous) now counts as money-bearing, so the statement cannot be marked complete while its cash commission/GST is uncollected.
- **Dispatch (`9ce85e6`, `be55c69`, `9a7c3f0`, `d71252d`, `4ff8e8b`):** the Porter booking write is a fresh transaction - an order cancelled while the provider create-order POST is in flight is never flipped to `delivered/ dispatched` with a live Porter id (the router's cancelled branch then voids the booking). A Shadowfax cancel is NOT confirmed from a 2xx body that carries an explicit failure signal (`success:false`, a non-true `success`, or `status:failed/error`) - the pending-cancel two-riders block stays. Shadowfax location callbacks whose `order_id` is the VENDOR order id resolve through `dispatch_order_map` instead of 503-ing forever. Provider events are dated by their own first PARSEABLE clock (`cancel_time` before `allot_time`; a malformed `timestamp` no longer masks `event_datetime`). The paste lane clears the previous carrier's top-level rider identity (so the 8-minute accept-overdue prompt can fire) and treats a same-id other-provider - or an alias-only/missing-holder - active dispatch as a conflict. Legacy `borzoOrderId`/`shadowfaxOrderId`-only bookings count as active and are retired on release. The stale-claim sweep pages past safe-to-retry expired claims (<=400 rows/tick), so an evidence-backed claim beyond the old 25-row window is parked and alerted. A no-patch Shadowfax poll now counts its own `shadowfaxPolledAt` for staleness instead of consuming the whole provider budget every tick. Whitespace-only webhook secrets deny with 401 (boot already refused them). Provider-controlled rider identity is trimmed, control-char-stripped and capped at 80 chars before reaching the customer-visible mirror. Correlated promotion refuses a signed callback whose provider differs from the order's binding.
- **Gate evidence:** targeted functions suites green (payouts 37, settlements reference 35, dispatch paste 18, dispatch router 65, Shadowfax contract 44, Porter 62, dispatch safety 18, webhooks hardening 34, already-bound-clock 71 combined with router), `tsc` 0; the authoritative FULL local functions run on the latest tree is GREEN: 6864 passed, 9 skipped (597 files: 595 passed, 2 skipped), `npm run build` (tsc) exit 0. Functions CI green through `f106fa0f`; re-running at `d9b96052`. Root guards green in CI at `f106fa0f` and `d9b96052`.
- **Residuals:** the Shadowfax callback contract itself (cancel response body, location `order_id` semantics, pull-status/time vocabulary) still needs vendor confirmation; `dispatch_order_map` remains keyed by provider order id alone (a cross-provider id collision can orphan the first booking - schema decision); branch service radius is still the 8 km default (honouring `branches.servicedRadiusKm` is a product decision); out-of-order events now park with a HIGH alert + snapshot for the state-changing kinds (location-only drops stay low), but there is still no in-app staff recovery lane; the Porter `PORTER_ENABLED` exposure of the fence fix depends on that flag in a deployment.




## Customer offline/persistence, partner OMS/print, functions schedulers and index coverage (2026-12-23, later wave)

- **Reviewed HEADs:** root code `15a4e5db` (docs commit follows), customer `8bc87d15`, partner `168f72d`. Rules unchanged; no production action. These supersede the payout/dispatch snapshot above.
- **Customer offline/persistence (`f8a74f42`, test `8bc87d15`):** storage access is now NEVER allowed to throw out of a store action. `browserOrMemoryStorage()` guards the `window.localStorage` property access (SecurityError in locked-down WebViews/sandboxed frames) and wraps the backing store: writes are mirrored in memory, a quota/SecurityError leaves the value readable for the session, removals/clears keep tombstones, and a clean key still reads the BACKING store first (so direct/test writes are never hidden). Cart, address, profile and outlet stores all share it instead of four hand-rolled copies. `configureAuthUidSource` wraps each uid listener, so one store's re-scope failure can no longer leave the previous account's in-memory rows visible. A guest cold boot after an UNOBSERVED identity exit (revoked session, lost refresh token, crash) now clears the previous account's Firestore IndexedDB cache through a durable `burg.last_auth_uid` marker (the marker is removed after a successful clear so the reload cannot loop, and kept on failure so the next boot retries). The profile cache (name/phone/email/DOB) now hydrates only after auth settles instead of as a "device-level" store. `burg.orders` keeps the newest 100 orders per scope; older ids are evicted (detail/track hold their own copy, History reads the server) so the cache can no longer grow until every later write throws quota. Pending cash-order/online-draft helpers no longer throw out of the post-send completion path.
- **Partner OMS/print (`db77764`, test `168f72d`):** printing on the native app now reports `native-unsupported` with honest copy ("use Copy ASCII / a browser") instead of "allow popups for this site" (unfollowable inside a Capacitor WebView) - there is still NO native print bridge (owner/device decision, see residuals). ONE authored copy function maps every failure reason, so `print-failed` no longer claims the slip could not be written. The drawer's "Print Ticket" has a synchronous double-tap guard. A cancelled order whose refund leg failed can now be retried from the same modal (the cancel is skipped once this handler completed it) instead of answering 409 and toasting "no changes were made". `bumpOrderStatus` is single-shot (`retries: 0`): the route ignores `X-Idempotency-Key` and a replay either 409s a false failure or re-applies the bump's side effects. "Sync Petpooja" and row-level KOT print are role-gated to the same roles the server admits (support/regional got a guaranteed 403 / printed PII they may not export). The status stepper no longer offers Rollback from a terminal order (the server always refuses). The board has an `Accepted` chip, `orderType` is normalized (`DELIVERY`/`dine-in` no longer skip channel filters, OTP routing or the dispatch card), the payment method reads `Razorpay` (a gateway capture is not necessarily a card), and the coupon console releases only the coupon that finished and ignores a stale usage response.
- **Functions schedulers (`8b451a9a`, `15a4e5db`):** the monthly payout tick now also revisits the two previous months, so a skipped/failed 2nd-of-month tick or a late settlement no longer strands a month's payable statements until a human passes an explicit `monthKey` (branch-month ledgers still refuse a double pay). The Shadowfax dispatch-ready lane walks the pending set with the document cursor and re-passes after clearing dead markers, and a PERMANENT (4xx) rejection is dead-lettered at 3 attempts with a HIGH snapshot (transient 5xx/network faults never dead-letter, so an outage cannot strand live orders). The coupon drain cursor now pins only on REAL faults (a release failure or a drain exception) - live holds and gateway-bound rows deliberately advance, because pinning them starved the page. Ticket numbers use the IST year (Cloud Run is UTC, so 1 January 00:00-05:30 IST was stamped with the previous year). `yearsAgoCutoff` is computed in UTC and clamps 29 February to 28 February in a non-leap target year (the old code moved the cutoff one day later). `ticketInactivityReminder` declares `timeoutSeconds: 540` (it flushes FCM alerts only after a 100-ticket scan; the 60s default could kill it before the flush).
- **Index preflight:** `scripts/verify-firestore-indexes.mjs` now also probes the DESCENDING `support_tickets(status, createdAt)` composite the reminder worker uses. The index audit found NO missing composite across functions/partner/customer at HEAD (49 declared; 7 currently unused but harmless), and the remaining gap is coverage: partner/customer-only shapes (tickets, chats, products, `orders(branchId, createdAt DESC)`, `payment_discrepancies`) are covered by declared indexes but not preflighted, because the preflight contract only validates shapes against `functions/src`.
- **Gate evidence:** customer `tsc` 0, lint 0 errors, targeted store/payment suites green (20 + 73 tests), `__root.hydration-order` 4/4; partner `tsc` 0, lint 0 errors, targeted print/orders/coupons/api suites green (7 + 65 + 14 + 4); functions `npm run build` (tsc) 0, targeted suites green and the FULL local functions suite GREEN on this tree: 6870 passed, 9 skipped (598 files). Root `npm test` 671/671, `shared` 34/34. Functions CI was green at `f106fa0f`, failed at `8b451a9a` ONLY on the pre-existing `fr-checkout-r2.coupon` paging expectation (restored by `15a4e5db`), and is GREEN at `15a4e5db`/`cacce334`; Root guards green at both. Customer CI GREEN at `8bc87d15` (iOS lane running); partner CI GREEN at `168f72d`.
- **Residuals (verified not fixed):** the partner branch board still reads only the `createdAt` lane for branch/regional roles (a `placedAt`-only Delivery doc would be absent; adding that lane needs a NEW `orders(branchId, placedAt DESC)` composite deployed to the live project, so it is queued rather than risked); there is no native print bridge (KOT printing on Android/iOS needs a plugin + device testing); KOT print/POS-push gating reuses the order-write role matrix as a policy decision; a button-level retry of a refund whose outcome was `uncertain` is still blocked by design (reconcile first); a release fault that repeats is now flagged for a human at 5 consecutive sweeps (`9512091f`), but a drain EXCEPTION at the head of a full page still pins the cursor without a cap; `dispatch_order_map` remains keyed by provider order id alone; no new indexes were deployed and no production action was taken.

## Functions RBAC, partner chat/analytics and regression-review wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `f2f5a812` (docs commit follows), customer `5bdaad49`, partner `91c5412`. Rules unchanged; no production action. These supersede the offline-persistence snapshot above.
- **Functions HTTP/RBAC (audit + `f2f5a812`):** order-status attribution now comes ONLY from the verified caller (a body `staffName` used to win and could cancel an order in a colleague's name in the POS-cancel intent, rider-cancel record and timeline); the server-stamped timeline entry's `actor` is overridden with the verified caller. A reused idempotency key with DIFFERENT content is now a 409 `IDEMPOTENCY_CONFLICT` on feedback, ticket create and ticket message (it used to answer "already submitted" for content that was never stored). The two order-create routes map an untyped crash to an opaque 500 instead of a retryable 503; the coupon/route refusal floors that ARE authored (e.g. the KOT-reconcile conflict and the menu-sync mapping) keep their own 4xx, because masking them as 500 would turn a correct refusal into a crash. `/petpooja/testRunner` no longer admits non-canonical `superadmin`/`manager` roles (server and the partner mirror both narrowed). Settlement/payout record ids are validated before any `doc(...)` (a slash was a 500). Refund list rows now carry `requiresBrandDispose` (machine-cut cancellation refunds), so the partner console no longer offers branch roles a Reject that the server refuses.
- **Partner chat/notifications/analytics (`91c5412`):** a full 50-message thread now says "Showing the newest 50 messages" instead of calling the bounded feed the room; a pending/empty chat scope reports `scope_pending` instead of a verified empty hub; the refund console hides Reject for brand-only machine refunds; health widget shows CHECKING before the probe answers; dismissed global alerts survive the 60s refetch (and are forgotten once the condition clears); `badge_clear` refresh the inbox (server already marked it read) while staying silent; the bell marks the list fallback as degraded until the server aggregate lands; the analytics query key includes the branch assignment; the courier margin verdict is suppressed whenever courier cost is unmeasured (0); product mix and offer redemptions follow the counted-sale rule (cancelled/unpaid orders no longer rank); malformed dashboard date bounds throw instead of becoming epoch/now; the selected outlet now narrows a scoped read to its linked branch (client-side filter, no new index) when the store record carries `branchId`; the admin print latch is only taken once the slip text exists (a formatting throw cannot brick the button).
- **Customer (`5bdaad49`):** the previous-account Firestore-cache marker is now actually WRITTEN on every authenticated uid (it was only cleared, making the guest-boot recovery inert); the pending-cash legacy migration keeps the old record until the copy actually lands (a quota failure used to delete the only replay intent); an evicted order clears `activeOrderId` so no dangling pointer remains. (Other customer fixes from `f8a74f42`/`8bc87d15` above.)
- **Dispatch fence (same root commit):** the Shadowfax ready-success stamp and the retry-failure stamp are now transaction-fenced on `clientOrderId`/`timestamp` like the dead-letter park, so a rebook that replaces the marker mid-flight keeps its own pending signal (previously a stale success/failure write silently marked the NEW booking as signalled/dead).
- **Gate evidence:** functions `tsc` 0 and targeted suites green (ready 12, tickets idempotency, feedback route, payouts 39, bump 87 combined, coupon 25, create-route crash, lazy-import route 12); a fresh FULL functions run is in progress. Partner `tsc` 0, lint 0 errors, targeted suites green (refunds 43, chat 272, dashboard 58, push 146 combined, orderContract 71 combined, print/stepper 7). Customer `tsc` 0, lint 0 errors, marker/migration/cache-bound suites 4+2+3.
- **Residuals (verified not fixed):** no native print bridge (KOT printing on Android/iOS still needs a plugin + device testing); the partner branch board still reads only `createdAt` for branch/regional roles (a `placedAt`-only Delivery doc needs a NEW composite index deployed); chat lists branch channels only via `participantIds` (rules also allow branch staff to read `channels/channel_<branch>` - a product/rules decision); the dashboard outlet label is only narrowed when the store record carries `branchId` (a store linked solely through the staff-auth link endpoint stays whole-scope); `burg.profile` remains a device-global cache (isolation relies on every exit path clearing it); a refund retry after a reload re-runs the (now terminal) cancel before the refund (the completed-cancel marker is memory-only); the payout catch-up triples work inside a fixed 540s budget; a ready-signal dead-letter alerts ops only (no branch FCM); the auth-cache marker has a ONE-TIME migration gap on a device that already carried a stale cache before this update; `dispatch_order_map` remains keyed by provider order id alone; no new indexes were deployed and no production action was taken.

## Money math, release tooling and dispatch-map wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `3f057719` (docs commit follows), customer `5bdaad49`, partner `96a7c4c`. Rules unchanged; no production action. These supersede the HTTP-RBAC snapshot above.
- **Money math (`3f057719`):** coupon discounts are now PAISE-exact (₹194 × 10% = ₹19.40, not the rupee-rounded ₹19.00; a ₹10.50 flat coupon stays ₹10.50; a ₹99.50 `maxDiscount` is no longer floored to ₹99). A legacy order whose `pricing.freeDeliveryThresholdPaise` stamp is 0/null no longer re-prices as FREE delivery during verification (the engine used its ₹300 default, so a paid-delivery order was falsely refused); only a POSITIVE stamp counts. `autoRefund`'s local ceiling now uses `max(priced total, captured amount)` - the capture is the authority the transaction caps on, so a full-capture refund is no longer refused when the priced total sits below it.
- **Dispatch map (`3f057719`):** a provider-qualified sibling map (`dispatch_order_map_provider/{provider}_{id}`) is written alongside the legacy id-only map and read FIRST by webhook resolution (provider unknown falls back to legacy). Two carriers that mint the same id string now keep their own bindings; older readers still use the legacy row. Tests pin the collision and the pre-upgrade fallback.
- **Release tooling (`3f057719`):** the CI `.env` writer now accepts `PETPOOJA_WEBHOOK_TOKENS` (a JSON map REQUIRES quotes - the generic quote refusal made the exclusive per-outlet auth mode undeployable through CI) while still refusing newline/CR/`#` and requiring a flat non-empty string→string object. The index preflight also probes the two `support_tickets` pending-notice composites (`pendingCustomerEscalationNoticeOpen`/`pendingResolutionNoticeOpen` + `updatedAt DESC`), and the reminder worker spells those WHEREs as literals so the contract test can see the shapes. Partner print button carries an explicit accessible name (`96a7c4c`).
- **Gate evidence:** functions `tsc` 0 and targeted suites green (coupons 40+, pricing engine 32, refund service 93 combined, dispatch 130 + 2 map tests, ticket reminder 30, index contract 7); root targeted 65/65 (`deploy-workflow-contracts` + `verify-firestore-indexes`); partner `tsc` 0, icon a11y 4/4, full local partner suite green except the label fixed in `96a7c4c` (CI re-running). A fresh FULL functions run is in progress.
- **Residuals (verified not fixed):** coin redemption (disabled) still floors a fractional-rupee loyalty discount to a whole coin (an 80-paise shortfall on ₹19.80) - must be fixed before enabling redemption; the retired monthly-fee hold pro-rata divides by the priced total instead of the capture (nothing writes that field any more); the capture-recovery lane can stamp the priced total as the captured amount when no stamp exists (coins off); the CI deploy can still ship with the POS bridge and every courier disabled if the repo variables are unset (documented deliberate disable path, diverges from the local rollout preflight); the CI owner-acceptance gate cannot see the app-repo legal facts (no app checkout) so it validates dates/scope only; `/health` carries no revision marker, so a post-deploy probe can be served by the previous revision; a whitespace-only `OTP_HMAC_SECRET` passes the raw shell presence check; `hl-road-readiness` without `--live` prints READY and exits 0 while every live check was skipped; `firestore-rules-drift --local-only` prints PASS when a mirror checkout is absent (its entry guard is the last case-sensitive one); the rules-drift job is skipped on push to `main` (weekly cron/manual only); the index preflight still probes a subset (now ~26 of 49 declared composites); the readiness product read caps at 300 rows; a newest sync-log row with an unparseable `createdAt` can be masked by an older fresh row; a live list 404 is treated as an empty collection for advisory checks. The native print bridge, branch `placedAt` lane/index and branch-channel chat listing remain product/owner decisions recorded above.

## Petpooja fork + menu mapper and release-script honesty (2026-12-23, latest)

- **Reviewed HEADs:** root code `4266487d` (docs commit follows), customer `5bdaad49`, partner `96a7c4c`. Rules unchanged; no production action.
- **Petpooja (`4266487d`):** the vendor's single "5 Food Ready" callback now writes the DINE-IN fork (`READY_TO_SERVE`, "Ready to serve") for a dine-in/table order instead of `READY_FOR_PICKUP`; both rank 3, so the pickup fork made the later KDS serve bump rank-equal and therefore never applied. An add-on OPTION whose feed omits `active` is now available ("not marked inactive"), the same reading its GROUP already got; treating absent as unavailable made every option unselectable and a min-selection group forced the whole item unsellable. The `order_type` contract comment now states the truth (only the letter code is emitted; the numeric form is internal).
- **Release scripts (`5f07c81c`, docs `5eb8e8dd`):** `firestore-rules-drift` has a case-insensitive entry guard (lower-cased basename; `node scripts\FIRESTORE-RULES-DRIFT.MJS` no longer exits 0 silently) and its local-only run prints `RESULT: INCOMPLETE` when a mirror checkout is absent instead of `PASS`. A whitespace-only `OTP_HMAC_SECRET` is refused (the raw shell check passed it, then every OTP threw). The post-deploy index probe separates exit 2 ("could not run": credentials/permissions/network) from a missing index and fails immediately with that diagnosis instead of a 10-minute wait ending in "indexes are not READY". The readiness summary no longer says bare `READY` when every live check was skipped (it says `LOCAL PROFILE PASS (live checks skipped - NOT launch readiness)`).
- **Gate evidence:** functions `tsc` 0 and targeted suites green (coupons discount messages, delivery quote 17, Petpooja status ordering + menu mapper 84 combined, pricing 32, refund service 93); root targeted green (`deploy-workflow-contracts` 62, `production-rollout`, `firestore-rules-drift`, `hl-road-readiness` 40). A fresh FULL functions run is in progress (prior full runs found only the two expectations this wave corrected).
- **Residuals (verified not fixed):** the Petpooja `financials.paise()` helper still uses `Math.round(x*100)` rather than the decimal-string half-up its `taxAmounts` sibling documents (only sub-paise upstream values differ; real pricing is 2-dp); coin redemption floors a fractional-rupee discount (disabled); monthly-fee hold pro-rata and capture-recovery fallback reasoning recorded above; `dispatch_order_map`'s LEGACY id-only row is still written (older readers can still collide, new readers prefer the qualified row); the remaining release-script gaps recorded above (CI bridge/courier disable path, legal-facts visibility, no revision marker, partial index coverage, product-read cap, sync-log timestamp, 404-as-empty, rules-drift skipped on main push) stay owner/policy decisions.

## Settlement/payout UI, capture-issue listing and CSV honesty (2026-12-23, latest)

- **Reviewed HEADs:** root code `a3b107f0` (docs commit follows), customer `5bdaad49`, partner `c7ab50a`. Rules unchanged; no production action.
- **Partner settlements (`c7ab50a`):** the payout card now states BLOCKED money explicitly (its stored net is a floor, NOT included in the headline) and never counts a blocked row as paid; "Net payable" shows `payableToBranchesPaise` with collect-backs kept separate (a ₹10,000 payable + ₹9,000 collect-back no longer reads as a ₹1,000 headline); a legacy statement carrying only `platformFeePaise` shows "Legacy statement: combined platform fee" instead of ₹0 commission/GST cards. `/settlements/generate` is single-shot (`retries: 0`) - a timeout retry minted a second statement version. Mark-paid failures are split: an authored 4xx says "NOT recorded", a timeout/5xx/network outcome says "UNCONFIRMED - check before retrying". The month picker covers 24 closed months (a 13-month-old unpaid statement used to be unreachable) and says older statements are server-side only. A malformed 200 from `/settlements/list` throws instead of presenting an empty month that invites regeneration. The settlements query key includes the branch assignment. The capture-issue page ignores stale responses (only the newest load may set state) and discloses a saturated lane. Blocked amounts are amber in the table/details, not emerald. The refund release dialog acts on the CURRENT ledger row (a stale snapshot can no longer release a corrected-downward amount). A success closes only the form it belongs to; a newer form's typed reference/note/amount survive.
- **Functions (`a3b107f0`):** the settlement CSV gains `Complete`, `Current`, `Ledger Schema`, `Orders Scan Truncated`, `Unresolved Captures` columns, so a blocked statement's floor is visible in a spreadsheet. `listCaptureIssues` dedupes documents that match two lanes (open AND regeneration-pending) and returns `{issues, truncated, truncatedCount}` so the console can disclose the 200-per-lane bound.
- **Gate evidence:** partner `tsc` 0, lint 0 errors, targeted settlement card/page/hook/api suites green (44 + 51); functions `tsc` 0, settlements math/legacy-CSV/branch-owes 57, new capture-issue listing 2, and the FULL local functions suite is GREEN on this tree: 6890 passed / 9 skipped (601 files). Root Functions CI + Root guards are GREEN at `a3b107f0` and `c12834ba`; partner CI is green on web/typecheck/lint/unit, Android and rules parity at `c7ab50a` with only the iOS simulator lane failing to start (runner cancellation, not code).
- **Residuals (verified not fixed):** the CSV still exports the stored `netPayablePaise`/`outstandingPaise` for a blocked row (now flagged by the completeness columns, not blanked); a legacy cash-commission document normalized by `asStatement` can still show ₹0 split fields while the stored total is non-zero; payout status / release-stale-claim UI is absent at this HEAD (lives on an unmerged branch) so that face is unaudited; the refund `ConfirmDialog` still closes after any resolved confirm while a failed release is only reported by toast; the remaining Petpooja/release/owner residuals above stand.

## Customer tracking freshness and notification exactly-once wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `99354120` (docs commit follows), customer `281eca1c`, partner `c7ab50a`. Rules unchanged; no production action.
- **Customer tracking (`281eca1c`, audit Highs):** `getTracking` now uses the STRICT fresh read and marks the snapshot `refreshFailed` when that read fails - a failed poll is the last KNOWN state, not "live tracking" (the old best-effort refresh swallowed the error and `getDoc` can serve the local cache, so the stage/ETA/delivery code stayed on screen and the offline banner disappeared after one poll). The hook maps a failed snapshot to the offline state (terminal states keep their truth), so the banner no longer clears itself. The track page merge no longer lets an older snapshot overwrite a newer adopted order: null/undefined projection fields are dropped, and once this screen adopted a cancelled order a stale snapshot cannot resurrect it (no re-offered "Complete payment", no reset `cancelledAt`, no re-armed delivery code). Tests: new refresh-failure case plus the existing track/delivery-code suites (41).
- **Functions notifications (`99354120`):** the generic customer status push now has an exactly-once receipt (`customerStatusNotifiedKey`, read from the FRESH document because a redelivered event carries the old image and written only after a successful send) - a Firestore at-least-once redelivery no longer sends the same push twice or writes a second inbox row. `staffChannelCleanup` uses the ledger's authoritative `token` FIELD (falling back to the doc id) so legacy rows unsubscribe the real token; the topic-ledger write failure on subscribe is logged instead of silently swallowed; a SILENT push (empty title AND body, e.g. `badge_clear`) no longer ships a `webpush.notification` object (browsers rendered a blank notification); and the system badge-0 guard now also rejects a nonzero APNs `aps.badge` (it only read `data.badge`). Tests: send-gate 10 (incl. APNs + silent-web cases), cleanup, delivery-mirror, tickets notify.
- **Gate evidence:** functions `tsc` 0 and targeted suites green (send-gate 10, delivery-mirror/cleanup/tickets 51, earlier settlements 57); a fresh FULL functions run is in progress. Customer `tsc` 0, lint 0 errors, tracking suites 41 + 51 earlier. Root Functions CI/Root guards were GREEN at `a3b107f0`/`c12834ba`; customer CI green at `5bdaad49`; partner web/Android/rules/unit green at `c7ab50a` (iOS simulator runner cancellation recorded).
- **Residuals (verified not fixed):** broadcast has no request idempotency key (a retry after a lost response can re-send the wave); logout topic release still runs after the ledger row is deleted and its failures are only ignored (no retry); a process death between the notification-ledger claim and its outcome can strand `pending` forever; direct multicast customer pushes omit the APNs badge (the badge advances only on dispatch/pushToCustomer paths); a failed staff inbox write can leave a `unread+1` badge with no row; `markNotificationsRead` has no caller; urgent-ticket pages have no exactly-once receipt; a failed admission sent-marker write can re-chime the kitchen; ownerless legacy tokens bypass the marketing consent gate; broadcast ledger walk stops at 25,000 docs with only a warning. Customer: the inbox is a one-shot read with no pruning (a ref-less foreground row can never be marked read), `?ref=` navigation traps the back button, the order-confirmation live snapshot can be dropped by a slow initial read, the track stepper clamps ETA at 0 so it can only say "Due now" (never overdue), the delivery code is fetched once per mount (server enforces validity), the tracking listener is not resubscribed after an error, and the manual refresh bypasses the subscription's coalescing latch.

## Retention/privacy and native-release audit wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `a7f0c8b8`, customer `d5a12142`, partner `a1902e8`. Rules unchanged; no production action.
- **Retention/privacy (fixed):** a DRY RUN no longer advances the persistent age-retention cursor (`scheduler_locks/age-retention-cursors`) - it used to resume the next REAL run past rows it never anonymised, so a repeatedly truncated run could fall permanently behind; `scanned` now counts only documents the run examined instead of the whole fetched page; a crashed support-notice claim (`outcome: "pending"` older than 30 minutes, so the process died between claim and outcome) is now re-claimed transactionally instead of suppressing that notice forever (a fresh pending row and any resolved row still count as duplicates); a future `identifiersCapturedAt` stamp (clock skew) now expires instead of retaining the captured email/phone indefinitely; the evidence-retry completion clears `identityChecked` like the main path; and a divergent ledger row now rotates behind newer work (evidence-retry rows are handed to `requiresManualReconciliation`) instead of pinning the oldest-first window forever while the scheduler reported success. A TRUNCATED audit-archive run and a FAILED age-retention collection are now paged as stable ops snapshots instead of printed log lines.
- **Native release (fixed):** `WKAppBoundDomains` now includes `localhost` in BOTH apps - `capacitor.config.ts` sets `limitsNavigationsToAppBoundDomains: true` and `@capacitor/cli` states the shell's own origin must be listed, so bridge injection could fail without it (partner now uses Apple's 10-slot cap exactly and its guard says so); the AASA generators list their OWN repo's app first, because Apple walks `details` in order and the first match wins (the partner document previously put the customer app first, which made the partner `/orders/*` claim unreachable on the partner host when both apps are installed); `MAC_INSTRUCTIONS.txt` no longer hard-codes `CURRENT_PROJECT_VERSION 2` (it is an independent per-platform counter).
- **Native release (open, deploy-state):** every App Link / Universal Link host the partner app claims is non-functional TODAY. `burgonomics.com/.well-known/*` serves the SPA HTML, `burgonomics.netlify.app` publishes a DIFFERENT package's association files (`com.glassdoorsstudio.burgonomics`), and `partner.burgonomics.com` does not resolve. The in-repo hosting config is correct (explicit `.well-known` ignorelist, JSON MIME headers, committed `assetlinks.json`), so this is a deploy/domain blocker, not a code defect: it needs the owner-approved production hosting deploy plus the real Apple Team ID and the Play App Signing certificate SHA-256. Also open: release AAB ships `minifyEnabled false` (unshrunk/unobfuscated; Capacitor default, no R8 keep-rules reviewed yet), Android `VERSION_CODE=3` vs iOS `CURRENT_PROJECT_VERSION=2` are deliberately independent with no drift guard, no shared `.xcscheme` is committed, and the working tree holds `android/key.properties` + keystores in clear text (gitignored - never include this directory in a backup/zip).
- **Retention residuals (verified, not fixed):** account erasure has NO cross-run checkpoint, so a scope that hits the per-run page cap (50 pages x 200 rows, or 50 chat threads under the shared thread budget) restarts from the oldest rows every retry and can never reach the tail - a fix needs a per-scope resume cursor and a per-query completion model, which is an architectural change, not a patch; `admin_audit_logs_archive` is outside the erasure scopes and its copies live 100 years, so pre-erasure email/phone/actor identifiers survive a "complete" erasure; there is no legal-hold gate on age retention (a held dispute can lose its 3-year-old evidence) and the erasure redacts held audit rows; the retention worker has no cross-run cursor and parked webhook rows occupy the head of its range; age retention shares one update cap/deadline across both collections (tickets first); `sweepErasureLedger` only orders by `lastRunAt`, so a legacy ledger row missing that field is never swept; the archive worker decides from a page snapshot, so a concurrent legal hold can lose its case metadata. There is also NO age-verification gate anywhere in `functions/src` (no `dateOfBirth`/`adult`/`underage` check) - if the business needs one, it does not exist server-side.
- **Gate evidence:** functions `tsc` 0 and the FULL suite green at `873eb3e7` (6895 passed / 9 skipped, 602 files) with a fresh full run in progress at `a7f0c8b8`; targeted suites for this wave green (ageRetention/retention-dryrun/auditArchive/erasure 36, attempt-ledger + tickets 39, evidence-retry + hardening 28, tracking 41). Partner: `node --test scripts` 320 pass / 2 skipped, python guards 94 OK, native-config pins 16, `generate-aasa` ordering test green. Customer: `node --test scripts` 400 pass / 1 skipped, python guards 94 OK (incl. the new `localhost` App-Bound assertion).

## Payments, order-state, checkout-client and rules audit wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `a7005ecf`, customer `32c3350f`, partner `0d35b82`. Rules unchanged; no production action.
- **Payments backend (fixed):** a verify whose gateway fetch saw `authorized` can no longer overwrite a capture that landed in between - the parked `awaiting_capture` marker is written only inside a transaction that re-reads the order and refuses when it already proves capture (that state was sticky: the webhook redelivery is suppressed as `suppressed_later_state`, every later verify took the replay branch, and the awaiting-sweep escalated forever). The already-confirmed replay also REPAIRS a stale marker so the contradiction clears. The sweep's hold-gone release now deletes the TOP-LEVEL `awaitingCapturePaymentId`/`awaitingCaptureSince` too (leaving them made a later `payment.failed` look like a foreign attempt). A non-INR `refund.processed` entity is parked instead of being booked as paise (which inflated `refundedTotalPaise` and the statement deduction).
- **Order state machine (fixed):** a legacy `CANCELED` (US spelling) paid cancellation now queues the refund obligation - matching `CANCELLED` only left captured money attached to a cancelled order with NO refund row (and no retry path). Cash/walk-in KOT acceptance and its durable POS queue stamp now recognise the whole pre-acceptance family (`PLACED`, `ORDER_PLACED`, `PENDING`) instead of the literal `PLACED`, so a legacy order accepted in the KDS is no longer accepted with the kitchen blind. Delivery-OTP mint eligibility now honours the RESOLVED fulfilment (`orderType || fulfillmentType`), so a dine-in/takeaway doc carrying only `fulfillmentType` no longer gets a hand-over verifier minted.
- **Customer checkout client (fixed):** `/payment` no longer treats every gateway failure as a safe retry. Only a PROVEN decline (`PAYMENT_DECLINED`, `PAYMENT_NOT_AUTHORIZED`, `CARD_DECLINED`, `INVALID_CARD`) re-arms Retry; every uncertain outcome - including a gateway "success" with no signature (`SIGNATURE_MISSING`), the generic `PAYMENT_FAILED`, transport errors and unknown codes - now persists the durable uid-scoped do-not-pay guard, sets `PAYMENT_SYNC_PENDING` with `retryable:false`, and cannot mint a second gateway order (test pinned). Recovery rechecks in both `/payment` and `/checkout` now read the order SERVER-FRESH (`orderRepository.getOrderFresh` -> `refreshOrderStrict`) instead of the cache-first read, which could judge a captured order "proven uncaptured" from a stale cached doc and release the guard.
- **Partner chat (fixed):** the create-time caller participant label is now the caller's OWN rule-admitted role fallback (`Support` / `Administrator` / `Staff Member` / `Customer`) instead of the literal `'Staff'`, which no `firestore.rules` arm admits - a caller whose stored name resolved to a fallback could not create a branch channel or DM at all (the DM path swallowed the denial in a `console.warn`).
- **Rules audit (verified sound):** order ownership matches the server resolver; order create is denied to every client; the only client order write is `whatsappOptIn`; every scoped staff/regional query carries the matching `branchId` predicate; the only Storage write path is owner-only support evidence; all three rules files are still anchor-identical (drift is CI-enforced).
- **Residuals (verified, not fixed):** the regional-manager CHAT LIST query (`where('branchId','in',...)`) cannot be proven by the rules because the `{chatId}` wildcard is unknown for a collection list - the fix needs a `branch_channel`-shaped list arm, which can only be verified in the emulator (JDK 8 blocks it locally), so rules changes stay deferred; `customers/{id}` self-update/create is a denylist with no shape bound and no client writer (over-permissive surface); `menu_items`/`menu/**`/`petpooja_*` are world-or-staff readable with no reader left; top-level `notifications` and `app_settings` grants have no consumer; the `users` self-write denylist still omits `isAdmin`/`isOwner`/`isBrandOwner`/`suspendedAt`/`suspendedBy` (no reader today); a brand `admin_stores` full replacement can drop `petpoojaRestId`/`partnerBranchId` from the public doc (private mirror is the migration target); `bumpOrderStatus` still accepts `out_for_delivery` on a dine-in order and its `delivered` override does not stamp `deliveryStatus`/`deliveredAt`; abandoned unpaid orders whose `payment.method` is not literally `online` are never expired; a paid cancellation's refund obligation remains best-effort post-commit (`queue_failed`, no scheduled retry); `verifyDeliveryOtp` still closes legacy delivery-shaped docs as `DELIVERED`; `customerCancel` is not idempotent on `CANCELED` and stamps `completedAt`; two tabs can each place a cash order for the same basket; a failed pending-cash PROOF write is not detected; a verified no-write cash refusal renders "payment received"; a server receipt that disagrees with the client's expected total locks the attempt; `orderPaymentState` still trusts the client-writable nested `payment.status`; `/checkout` persists gateway proof only after acquiring the cross-tab claim. Payments: `payment.failed` with no `notes.orderId` is still 200-acked with no park row.
- **Gate evidence:** functions `tsc` 0, targeted suites green (razorpay service 28, awaiting-capture/webhook 41, orderBump/cash-kot/OTP 128, auditArchive 8, retention/erasure 36) and a fresh FULL functions run in progress at `a7005ecf`. Customer FULL unit suite green at `080a454f` (4587 passed, 603 files); `tsc` 0 and lint 0 errors after the payment fix. Partner `typecheck` 0, `lint` 0 errors, chat rules-compat 94.

## Coupons/loyalty and order-state follow-up wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `fe475057` (docs commit follows), customer `95df3697`, partner `0d35b82`.
- **Coupons (fixed):** a captured-then-REFUNDED gateway order no longer counts as a sale. `isCaptured` treated the `paymentChannel: "razorpay"` marker (stamped at confirmation and never cleared) as proof, which made the terminal/refund release branch unreachable for every gateway order: the drainer COMMITTED (burned) the coupon on a reversed sale, and the later refund settlement answered `noop`. `isTerminalWithoutSale` now also recognises `REFUNDED`, the US `CANCELED` spelling and a full `refundStatus: "refunded"` (a partial refund still counts as a sale). An intent supersede now EXTENDS the coupon slot to the replacement intent's lifetime - the slot kept the first mint's expiry, so a freshly minted payable intent could outlive its own hold, the slot stopped counting toward the cap (a competitor could take the last one) and the eventual capture was only flagged `commit_after_expiry` after the discount was granted. A `pending` commit pins the drainer cursor instead of being skipped behind a full page's cursor. `normalizeCoupon` now reads the legacy `max_discount` cap (it was silently UNCAPPED) and honours an explicit canonical `validToMs: null` (an admin can finally clear an end date; the old `??` fall-through resurrected the legacy `expiresAt`).
- **Order state (fixed):** a brand/trusted DELIVERED override now stamps the dispatch sidecar (`deliveryStatus: "delivered"`, `deliveredAt`, `deliveryVerifiedBy: "brand_override"`). Every other completion writer does, and the Porter/Shadowfax fences and cancel side-effects read the SIDECAR, so the override used to leave the delivery "live" for the pollers and let a late carrier event resurrect a terminal order. `out_for_delivery` is now refused (`STATUS_NOT_APPLICABLE`, 409) on an explicitly takeaway/dine-in order - the rider gate returned early for every non-delivery fulfilment, so a delivery-only stage was written onto a table order (the two tests that pinned the old behaviour now assert the refusal).
- **Residuals (verified, not fixed):** `settleCouponOnTerminalRefund` still answers `noop` for an already-COMMITTED redemption while its own doc comment promises the coupon is returned; the cancellation lane DOES return a committed slot, so the two refund-ish outcomes disagree and the choice needs a product decision. A guest coupon checkout would be refused AFTER minting because `checkout` compares the raw `"guest"` sentinel with the normalised slot customer (latent: an authenticated draft is required today). Coupon `validFromMs` had no symmetric explicit-null handling beyond the same canonical-key rule now applied.
- **Gate evidence:** functions `tsc` 0; targeted suites green (coupons worker 11 incl. the refunded-sale release, coupon p2 6 incl. null-clear + snake alias, coupon redemption 32, coupon mint durability 9 incl. the slot-extension assertion, orderBump 27 + out-for-delivery rider 6). FULL functions suite green at `a7005ecf` (6901 passed / 9 skipped, 602 files) with a fresh run at `fe475057` in progress.

## Authorization/tenancy follow-up wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `5cbf1307` (docs commit follows), customer `5e21dd3f`, partner `0d35b82`.
- **Dispatch tenancy (fixed):** the Porter manual-paste lane now refuses a pasted provider id that is already bound to a DIFFERENT order (`PORTER_ORDER_ALREADY_BOUND`, 409), checked inside the same transaction across all three maps (`dispatch_order_map_provider/porter_<id>`, `dispatch_order_map/<id>`, `porter_order_map/<id>`). Without it the unconditional `merge` write let staff at one outlet re-point another outlet's live booking id at their own order - the map is the RESOLUTION AUTHORITY for every Porter callback, so that outlet's rider events would have resolved to the attacker's order (foreign rider shown to their customer, the real order going silent). An unreadable map fails closed (`PORTER_ORDER_MAP_UNREADABLE`, 503) instead of assuming the id is free. Regression test binds one id to a victim order and asserts the refusal (map unchanged, attacker order not flipped).
- **Store audit trail (fixed):** `setStaffStoreStatus` - the single path that flips the customer-facing ordering gate and is open to `branch_staff` - now writes an `admin_audit_logs` row (`store_status_changed`: actor uid/email, branch, status/isOpen, override, reason, source) after the transaction, best-effort (an audit failure never fails the committed gate change). Sibling settings mutations (claims, suspension, bank details, settlements) already audited; this one had no attributable actor beyond mutable doc fields. The brand-only storefront rewrite (`/admin/stores/resolveWrite`) is still unaudited (next wave).
- **Residuals (verified, not fixed):** body-supplied `staffName` still outranks the verified caller in dispatch/Porter attribution (`index.ts` Porter book/rebook/cancel + dispatch book/rebook/paste/cancel routes pass `req.body.staffName || req.user?.email`), so a branch operator can falsify the human trail (`dispatchedBy`/`requestedBy`/`cancelledBy`). Order-status already ignores the body name; matching that here needs a route-wide change plus test updates. Minor RBAC observations (not exploitable at HEAD): an orphan parked discrepancy is unresolvable by brand staff (availability); `resolveStoreWriteRoute` admits `developer` via the brand bypass while the service refuses it (fail-closed inconsistency); four service-level active/role re-checks are incomplete but shielded by `requireRole`; `claimsManager` treats `isBrandAdmin === true` as brand where middleware vetoes the contradiction; `readAdminRegistry` does not honour a legacy string-shaped `branchIds` (empty scope, fail closed); `/auth/revokeRole` and `/auth/suspendStaff` have no dedicated rate limiter.
- **Gate evidence:** functions `tsc` 0; targeted suites green (dispatch paste/race/map 48 incl. the new binding refusal, store status gate 19 incl. the audit path's non-blocking behaviour). FULL functions suite green at `fe475057` (6905 passed / 9 skipped, 602 files); a fresh run at `5cbf1307` is in progress.
- **Attribution follow-up (fixed at `b3a8e2d6`):** the eight dispatch/Porter route call sites (`index.ts` Porter book/rebook/cancel, dispatch book/rebook/manual-paste/cancel/cancel-confirm, order bump rider-cancel attribution, delivery-OTP verify) now derive the acting staff identity from the VERIFIED token (`req.user.email || req.user.uid`), never `req.body.staffName`. The body-supplied name could stamp `dispatchedBy`/`requestedBy`/`cancelledBy`/`confirmedByName` with any colleague's name; the sibling order-status path already ignored it. Route regression updated to assert the token identity wins over a forged body name. FULL functions suite green at `fe475057` (6905/9) and a run at `b3a8e2d6` is in progress.

## KDS/Petpooja/identity audit wave (2026-12-23, latest)

- **Reviewed HEADs:** root code `3eb77955` (docs commit follows), customer `5e21dd3f`, partner `4942890`.
- **Petpooja (fixed):** a PERMANENT in-band refusal on a 4xx (other than 408/425/429) now dead-letters immediately (`petpoojaStatus: "failed"`, `kotSyncFailed`, no retry schedule, no budget burn) instead of re-POSTing the identical payload 5 times over ~75 minutes and delaying the only useful action (a token/mapping fix). Regression test drives a 400 `Item not found` through the scheduler and asserts `failed` + no retry.
- **Partner KDS (fixed):** the regional scoped order feed no longer stamps `updatedAt: Date.now()` on a CACHE-ONLY snapshot, so a frozen makeline can no longer advertise "Makeline Live / data 0s old" (the age chip was being reset by the very cache read that should raise suspicion); a 408/429 bump failure is now classified UNKNOWN (queued for replay with `expectedStatus`) instead of "rejected", because a gateway can answer 408 after the commit and discarding the row left an applied bump unreconciled; `printSlipDocument` guards `window.open` itself (a sandboxed WebView that throws used to escape the caller's latch and pin the button on "Sending to Printer…" forever) and reports `popup-blocked`.
- **Reverted decision (partner):** carrying `petpoojaRestId`/`partnerBranchId` into the full-replacement public store doc was reverted. Two existing guards pin that the console NEVER writes those server-owned link fields (the write-path scan and the `setOperatingStatus` capture test assert their absence), and the server resolver keeps the authoritative binding; the audit's "link-field drop" is therefore by design, not a defect. The earlier attempt was reverted verbatim before any commit.
- **Residuals (verified, not fixed):** account/profile/address identity is split between Firebase `auth.currentUser` and the app store - another tab's sign-in changes the SDK identity this tab's fences never observe, so an address read/write or profile edit (and the DELETE-ACCOUNT call) can target the other account (HIGH; needs a session-watch design: sync or hard-stop on an SDK uid that differs from the store uid). Also open: the regional scoped feed's cache page still reaches the branch-scoped KDS `ingest` without the server-fresh guard the global feed has; recall is offered for terminal bumps it can never undo (its 409 is reported as another terminal's race); the offline outbox enqueue is an unlocked cross-tab read-modify-write; permanently-refused queued bumps re-POST every 5s for up to ~10 min; KDS mute can sound after Mute when an AudioContext resume was in flight and does not hold if `localStorage` throws; a recalled ticket never re-alerts and the acknowledge latch can keep the kitchen silent; scope-independent checklist state resurrects fully ticked after a recall. Petpooja: the stock/86ing webhook has no replay/ordering guard (a redelivered older toggle can re-86 an item the kitchen re-listed); a partial stock batch always answers 503 (vendor redelivers an unrepairable payload forever); a row with canonical `pending_retry` + mirror `reconciliation_required` can be claimed into `processing` and stranded. `postMerch` unchanged: no vendor sequence field exists, so the stock replay fix needs a bounded per-item last-applied history (or a vendor field) and the partial-batch reply is a product decision.
- **Gate evidence:** functions `tsc` 0; FULL functions suite green at `b3a8e2d6` (6906 passed / 9 skipped, 602 files) and earlier at `fe475057`/`5cbf1307` (6905/6906); petpooja retry suites 14 incl. the new 4xx dead-letter. Partner `typecheck` 0, `lint` 0 errors, bumpFailure+print 19, KDS/outbox/regional 48. Customer CI green at `5e21dd3f`.
- **Customer split identity (FIXED at customer `66ca965b`):** one fence, `identityMismatch()` in `src/features/auth/utils/identityFence.ts`, compares the SDK account (`auth.currentUser.uid`) with THIS tab's scoped account (`currentScopedUid()` - the uid every local scope keys on). Address service list/create/update/remove/setDefault, profile update and `POST /auth/deleteAccount` now refuse with `AUTH_CHANGED` when they disagree, so another tab signing in can no longer pull B's addresses into A's scope, save A's address into B's collection, write A's profile onto B's `users/{uid}` document, or delete B's account while A looks at their own screen. Regression tests switch ONLY the SDK uid (the dangerous direction the old tests never modelled): address create/list/delete refuse and never touch Firestore; profile update and delete-account refuse and never call the API; a matching pair still writes. Customer `tsc` (src + test projects) 0, lint 0 errors.
- **Customer residuals (verified, not fixed):** `sessionWatch` still does not propagate a non-null SDK uid change into the store, so this tab keeps DISPLAYING the old account after another tab switches (writes/reads/deletion are now refused, but convergence needs a product decision: follow the SDK identity and let the existing re-scope machinery run, or force a re-auth screen). `burg.profile` is still persisted UNSCOPED (`burg.profile`, no `skipHydration`) and is not in `USER_SCOPED_CACHE_KEYS` - the deletion purge only sweeps `<base>::<uid>` keys, so the profile survives until logout clears it; the pending device-token unlink record (`burg.pendingUnlink.v1` + `SECURE_KEYS.PENDING_UNLINK_TOKEN`) is never replayed in production (no boot call site) and is outside the erasure list; profile update spreads every runtime patch key and stamps `updatedAt` from the device; a non-retryable `PROFILE_NOT_CONFIGURED` deletion error is shown as retryable copy; raw HTTP/exception text is embedded in returned deletion failures.
- **KDS board integrity (FIXED at partner `f6da1ac`):** the SCOPED path now has the same cache-vs-server-fresh guard the global feed had. A cache-sourced page arriving after a server-fresh scoped generation has displayed data is withheld (the board keeps its verified rows, readiness/verified stamps are cleared rather than advanced) instead of republishing a stale page - which used to resurrect bumped tickets, regress the pending count, re-arm the 10s alarm and prune checklists. The freshness ref is per auth SCOPE, not per resubscribe, so a Retry/resubscribe cannot bypass it. Recall is no longer offered after a terminal bump (`delivered`/`completed`/`picked_up`/`cancelled`/`refunded`/`failed`): the server freezes those orders before comparing `expectedStatus`, so the control could only ever produce a 409 that the UI mislabels "another terminal already moved this order". Partner `typecheck` 0, `lint` 0 errors, KDS lifecycle/outbox/recall suites 45.
- **Still open (triaged):** the offline KDS outbox enqueue is an unlocked cross-tab read-modify-write (one queued tap can be lost); a permanently-refused queued bump is re-POSTed every 5s (up to ~10 min); mute can sound after Mute while an AudioContext resume is in flight and does not hold when `localStorage` throws; a recalled ticket never re-alerts and the acknowledge latch can keep the kitchen silent; scope-independent checklist state resurrects fully ticked after a recall; `retireAcknowledged` can delete a different queued intent; the regional snapshot-age watchdog never resubscribes; `activeOrders` memo omits `effectiveSelectedBranchId`; the SLA fallback label reintroduces the shared `ord_17` prefix. Coupon: `settleCouponOnTerminalRefund` still `noop`s a committed redemption (product decision). Erasure: no cross-run checkpoint. Rules: the regional chat LIST query still cannot be proved (CI-only). Cash: saved-cash tender bypass and two-tab cash ordering.
- **KDS audio mute (FIXED at partner `26f3707`):** the mute choice is cached in memory, so a throwing/disabled storage read (a WebView this module explicitly supports) no longer re-arms the 10s alarm while the toolbar shows muted. A cue queued behind an in-flight `AudioContext.resume()` re-checks MUTE before sounding, and Mute now stops an already-scheduled cue (tracked oscillators), so no chime can sound after the operator silenced the board. Regression tests: throwing storage + `syncKDSAlarmState(3)` starts no interval; mute during a pending resume produces zero oscillators. Partner `typecheck` 0, `lint` 0 errors, kdsAudio 19.
- **KDS cross-tab outbox (FIXED at partner `c26fac1`):** the offline enqueue's read-modify-write now runs inside a Web Locks exclusive request (`withKdsOutboxLock`, name `kds-bump-outbox:v1`), so two same-origin documents (two tabs, or a WebView plus a browser tab) cannot each read `[]` and overwrite the other's queued tap. Without the Web Locks API the callback still runs (single-tab semantics unchanged), and a lock failure reports "bump not queued" instead of a false success. Two-writer regression: a serialising fake lock manager drives two concurrent read-modify-write enqueues and asserts BOTH rows survive; a no-locks case asserts the work still executes. Partner `typecheck` 0, `lint` 0 errors, kds-bump-outbox 11.
- **KDS permanent-refusal loop (FIXED at partner `74f9c2a`):** a queued bump the server refuses with a TYPED, permanent code (`ORDER_NOT_PAID`, `DISPATCH_RIDER_REQUIRED`, `DELIVERY_OTP_REQUIRED`, `DISPATCH_CANCEL_UNCONFIRMED`, `DISPATCH_CLAIM_STALE`, also matched from the message shape) is now TERMINAL for that queue row: it is retired from the outbox and reported once ("... cannot apply - dropped"), instead of being re-POSTed and re-toasted every 5s until the 10-minute TTL (~120 refused requests, duplicate warnings). `replayPendingKdsBumps` gained a `permanentDropped` counter, `describeDrainOutcome` a `permanentNotice` (and `retry` stays false for these), and the drain shows the notice once. Unknown/transient failures still stay queued and retry. Regression tests: pure replay with ORDER_NOT_PAID / DISPATCH_RIDER_REQUIRED / typed-message rejection drops the row, `failed: 0`, `retry: false`; a 503 stays queued with `retry: true`; a hook-level test advances past `KDS_DRAIN_RETRY_DELAY_MS` and asserts only ONE POST was made and the queue is empty. Partner `typecheck` 0, `lint` 0 errors, kdsOfflineReplay 22, kds-outbox-scope 19.
- **Customer session convergence (FIXED at customer `e15d437b`):** `sessionWatch` now propagates a NON-NULL SDK uid change. When Firebase (shared across tabs) reports a different live account than this tab's store holds, the tab's stale session is expired LOCALLY (`expireSession(previousUid)` - never `auth.signOut()`, which would end the device's live session), so the screen stops displaying the superseded account instead of only refusing its actions. Guards: only a real transition (a previous live uid exists and differs), only when the store is authenticated on that previous uid; a first boot emission and a same-account token refresh do nothing. Regression tests: A→B expiry, same-uid refresh no-op, boot emission no-op (the test helper now passes a Firebase-shaped `{uid}`, which is also what exposed the previous gap). Customer `tsc` (src + test) 0, eslint 0.
- **Test-infrastructure note (2026-12-23):** repeated full customer/partner unit runs stalled with no summary while ~11 orphaned vitest worker processes were still resident (4 GB of node processes). The workers were killed and the full suites are being re-run SEQUENTIALLY (not concurrently with each other or the functions suite); the earlier "no summary" logs were that resource stall, not a test failure.
- **Recall re-alert and checklist (FIXED at partner `188b91a` + `ac20242`):** a ticket that RETURNS to pending is now a real arrival again. `selectReturnedPendingIds` (pending now, not pending on the previous tick, seen before) feeds the arrival path, so `playKDSArrivalCue` chimes once, clears the acknowledge latch and re-arms the 10s reminder - previously the seen-set kept a recalled id forever and the count-based latch (released only when the count RISES) could leave the board silent indefinitely. `pendingIdsRef` is primed on initial load and reset on a scope change. The ticked preparation checklist no longer resurrects on a recall: the page tracks previous status codes (string and `{code}` shapes) and, when an order moves BACK into a pending code, deletes that order's `kds-checklist:v1` entries (other tickets' ticks untouched) so "Mark Food Ready" needs the items re-verified. Regression tests: helper cases (recall vs new vs still-pending vs first snapshot), kdsAudio "acknowledged 3 → 2 → recall re-alerts and re-arms without double-chiming", and a KDSPage test that seeds a fully ticked list, recalls the ticket and asserts the ticks are gone while another live order's survive. Partner `typecheck` 0, `lint` 0 errors, kdsRecallAlert 4, kdsAudio 20 (incl. the new case), KDSPage.recall-checklist 1.
- **Test-infrastructure note (updated):** the full partner unit suite is simply LONG on this Windows host (the verbose run was still executing hundreds of files at the 9-minute shell cap; earlier "no summary" logs were cut off mid-run, not failures). `partner-vitest-6` is running to completion in the background; CI remains the authoritative full-suite gate.
- **Saved-cash tender bypass (FIXED at customer `6fa2513b`):** the saved-cash recovery branch no longer submits a COD order the tender does not own. Before calling `finishCash` it now checks the LIVE state: when the customer selected Pay Online, or the live COD gate refuses (delivery/disabled/cap), it refuses instead of placing a cash order. A PROVEN NEVER-SENT (or settled-no-write) attempt is retired (`clearPendingCashOrder`) so the customer can pay online immediately; an outcome-unknown attempt is left intact (it may be a real order - never place a second COD order over it and never retire it on a guess) with copy directing to My Orders or back to cash. ZERO-due recovery is exempt (it is a server-verified order, not a tender). Regression: a saved attempt + Pay Online -> no `createCashOrder`/`createPaymentOrder`, "still unconfirmed" copy; a never-sent attempt + delivery (COD refused) -> the stored record is removed and no cash order is placed; the earlier reconciliation/exemption suites still pass (36 + 4). Customer `tsc` (src + test) 0, eslint 0.
- **Partner full-suite evidence (updated):** the full unit run at `ac20242` completed with **4689 passed / 2 failed (612 files)** - both failures were the two stale-policy replay tests (`DISPATCH_RIDER_REQUIRED` / `DELIVERY_OTP_REQUIRED` asserted as "still queued") that the permanent-refusal policy intentionally changed. They now assert `permanentDropped: 1` with the row retired (`kdsReplayConflict` 3 passed at `89687f7`); no other file failed. CI remains the authoritative full-suite gate.
- **Account-erasure gaps (FIXED at customer `0f858e58`):** `burg.profile` holds name/phone/email/DOB under a single key with NO uid in its name, so the `<base>::<uid>` sweep could never reach it and it survived a confirmed deletion until the later logout cleared it (a crash or a refused write in that window left the deleted account's profile on disk). `purgeScopedLocalCaches` / `retryPendingPurge` now remove `DEVICE_PII_CACHE_KEYS` (`burg.profile`) on every pass and the pending-purge marker is only cleared after that removal verifies (`hasRemainingScopedCaches` includes it), so a frozen removal keeps the retry. The deletion route also erases the DELETED ACCOUNT's pending device-token unlink record + its retry token copy (`readPendingUnlink().uid === uid -> clearPendingUnlink()`), leaving another account's record untouched. And the boot path finally replays one: `__root` calls `retryPendingUnlinkOnBoot(liveUid)` after bootstrap, so a logout whose unlink failed no longer leaves the old push binding on the device forever. Regression tests: profile removal + marker cleared, frozen `removeItem` keeps the marker, deletion clears the matching unlink record and NOT a foreign one, and a source pin that `__root` calls `retryPendingUnlinkOnBoot(useAuthStore.getState().user?.id…)`. Customer `tsc` (src + test) 0, eslint 0, touched suites 32 passed.
- **Loop status (honest):** this is an iterative review-and-fix programme rather than a single timed session; the evidence trail is a series of verified waves (audit -> fix -> targeted/`tsc`/lint gates -> commit+push, with full-suite runs recorded where they completed). It continues while new evidence-backed defects are found.
- **KDS outbox retirement identity (FIXED at partner `0e0910f`):** retirement now matches the FULL tuple (order, target, queuedAt, expectedStatus, scope) via a pure `selectKdsRetirementIndex`. Two edges are closed: the QUARANTINE retry (clearing a row the server already applied) passes `exactOnly` and can therefore never delete a DIFFERENT row (a newer replacement of the same order/target) while the row it was clearing cannot be found; and the ack path's refresh fallback (for a mid-flight repeat tap that rewrote queuedAt/expectedStatus) never deletes a row that is itself quarantined. Regression tests cover exact-tuple deletion, exactOnly refusing a replacement, the ack refresh fallback, the ack path skipping a quarantined row, and the full scenario (Q quarantined + R newer) where only Q is retired and R's intent stays queued. Partner `typecheck` 0, `lint` 0 errors, KDS suites (outbox-scope, offline-replay, retirement, replay-conflict, recall) 53 passed.
- **KDS watchdog + board memo (FIXED at partner `6919159`):** the snapshot-age watchdog now runs the SAME recovery as the Retry button (`refresh()` -> query invalidation + `refetchOrders()` on the regional path, listener-epoch bump otherwise). It previously only bumped `listenerEpoch`, which is a no-op for a regional makeline (its data comes from `useOrders` and there is no scoped listener to restart), so a silently stalled regional feed was never resubscribed. A new `shouldForceKdsRefresh(now, lastRefreshAt, lastAttemptAt)` throttle forces at most one refresh per watchdog window, so a dead feed no longer re-subscribes on every 15s tick. `activeOrders` memo now lists `effectiveSelectedBranchId` in its deps; the filter read it while the deps only named `selectedBranchId`, so a registry/branch-scope change that clamped the selection left the board filtering on the old branch until the next snapshot. Regression tests: fresh/stale/throttled watchdog decisions plus a source pin that the watchdog calls `refresh()` after stamping the attempt, and that the memo dependency list includes the clamped id. Partner `typecheck` 0, `lint` 0 errors, KDS lifecycle/feed-failure/recall/watchdog suites 47 passed.
