# Burgonomics audit wave — interim report (2026-12-14)

> **Dated snapshot (2026-12-14) — superseded where it conflicts with current evidence.**
> Current truth: the review follow-ups below are resolved, the mailbox item is operational
> (temporary `support@burgonomics.com`, owner decision 2026-12-16; dedicated mailboxes are a
> follow-up), and a named Grievance Officer/phone is NOT required (owner decision 2026-12-10).
> The LIVE legal pages still serve the pre-2026-12-19 stale build as of 2026-12-20 (redeploy
> pending owner `APPLE_TEAM_ID` + live Razorpay key/deploy credentials), so no legal content is
> claimed verified here. See `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0 and
> `STORE_SUBMISSION_GUIDE.md` §2/§4. Lines below carrying a dated inline note state the older
> finding.

**Method:** 96 read-only scouts. 24 locations × 4 independent passes, alternating
`opencode-go/muse-ember-1.1-free` and `opencode-go/subq-savant-1.4-free`.
Every pass was read-only. No production or HL Road data was written.

This is an interim consolidation. More reports are still arriving; duplicate
findings are collapsed below and ranked by real-world impact.

---

## Fix first (P0/P1)

| # | Finding | Evidence | Why it matters |
|---|---|---|---|
| 1 | Partner "internal note" is sent to the customer and push-notified | `burgonomics-partner/src/pages/TicketDetailPage.tsx:917-918`; `functions/src/modules/tickets/tickets.service.ts:695-703,779-785`; customer reader `ticketReads.ts:104-125` | Staff-only text reaches real customers. There is no visibility flag, and the customer reader renders every `message_added` event. |
| 2 | Petpooja cancel ack is not bound to the ticket | `functions/src/modules/petpooja/cancelPayload.ts:84-112`; `orderCancel.ts:437-444` | A stale or crossed ack can mark the wrong ticket cancelled while the real kitchen ticket stays live. |
| 3 | Petpooja KOT ack ignores `code`, `status:"failed"` and echo identity | `functions/src/modules/petpooja/orderPush.ts:2977-3006` | A success-shaped body with `code:500` or a different order echo is recorded as `synced`; retries stop. |
| 4 | Checkout dismissal dead-ends PAY | `burgonomics-foundation-core/src/routes/checkout.tsx:2126-2188`; `ordersService`/`expireUnpaidOrders` | A plain modal dismissal persists `PAYMENT_SYNC_PENDING`; the release path requires `payment.status === "failed"`, which an unattempted dismissal never writes. |
| 5 | Checkout tab lock is basket-scoped and can be defeated | `checkout.tsx:1532-1538`; `gatewayTabLock.ts` | Two tabs with diverged carts derive different lock keys and can both open a payable modal. |
| 6 | Refund can settle on a non-`processed` status or missing amount | `functions/src/modules/payments/razorpay.service.ts:4823-4824,5180-5274` | The order is marked refunded while the gateway may not have processed it; the refund cap can be bypassed by a second request. |
| 7 | HTTP 429 releases the refund claim | `razorpay.service.ts:309-313` | A throttled response can hide a created refund and allow a second refund under a new key. |
| 8 | Auth demotion writes the registry last | `functions/src/modules/auth/claimsManager.ts:386-462` | A failed registry write leaves the demoted operator with brand authority in the rules' actual authority store. |
| 9 | Suspension does not release device tokens or topics | `functions/src/modules/auth/staffSuspension.ts:239-273` | A suspended operator's terminal keeps receiving branch KOT/ticket pushes. |
| 10 | Rules: branch-channel chat id is not bound to `branchId` | `firestore.rules:1834-1845` | One outlet can pre-create another outlet's `channel_<branch>` and receive its traffic. |
| 11 | Rules: top-level notifications brand update is unmasked | `firestore.rules:2034` | A brand client can rewrite another user's inbox row (`userId`, body, priority). |
| 12 | Abandoned online drafts with no payment intent never expire | `functions/src/modules/orders/expireUnpaidOrders.ts:577-582` | A crash before `createPaymentOrder` leaves a permanent PLACED order, a claimed delivery quote and KDS noise. |
| 13 | Unpaid-expiry blocked marker is permanent | `expireUnpaidOrders.ts:260-265,530-536` | A live-verify race stamps a marker that is never re-checked, so the order never expires after the payment fails. |
| 14 | Customer cannot reply in-thread; cached tickets strip the thread | `burgonomics-foundation-core/src/routes/support.tsx`; `useCustomerTickets.ts:153` | A staff reply is visible only until the next cold start; the customer's only reply path is a new ticket. |
| 15 | Retention and audit workers report success on partial failure | `functions/src/modules/ops/retention.ts:452-474`; `auditArchive.ts:234-290` | One failed policy is green; a failed archive copy can let TTL delete evidence while the scheduler logs success. |
| 16 | Production deploy guards have no tests | `functions/src/config/env.ts:762-803`; `functions/tests/env.*` | Petpooja missing/dev-host URL refusal and project/lane mismatch refusals can be deleted without a red test. |

---

## Next (P2)

| # | Finding | Evidence |
|---|---|---|
| 17 | Customer orders refresh is a no-op after the first read | `orders.index.tsx:275-294`; `ordersService.ts:887-890` |
| 18 | Order detail mixes stale order with fresh tracking | `orders.$orderId.index.tsx:94-100`; `ordersService.ts:1035,1185` |
| 19 | Track receipt rows bypass `resolveReceiptMoney` | `orders.$orderId.track.tsx:405,422-450` |
| 20 | Cross-account stale order/address after an in-place identity switch | `orders.$orderId.track.tsx:69-77,136-163`; `orders.$orderId.index.tsx:53-118` |
| 21 | Reorder into a closed outlet | `useReorderItems.ts:202-213,363-397` |
| 22 | Address deleted on another device resurrects | `AddressRepository.ts:181-184`; `addressStore.ts` |
| 23 | Petpooja addon 86 toggles are dropped | `item86ingSync.ts:537-553` |
| 24 | Petpooja menu mapper emits empty add-on groups | `menuMapper.ts:123-144`; `pricing.engine.ts:242-249` |
| 25 | Petpooja cancel retry window starves after 100 rows | `orderCancel.ts:918-945` |
| 26 | Shadowfax poller can resurrect a carrier-cancelled booking | `shadowfax.reconcile.ts:126-134,215-254` |
| 27 | Borzo has no recovery lane for a missed callback | `shadowfax.reconcile.ts:33-35`; `dispatch.webhooks.ts:1219-1238` |
| 28 | Porter manual lane can break the provider walk | `dispatch.router.ts:1435-1437`; `porter.adapter.ts:162-171` |
| 29 | Payout claim transaction reads entire branch history | `payouts/payoutService.ts:348-466,733-738` |
| 30 | Settlement publication reads every prior version | `settlements/settlementService.ts:691-720` |
| 31 | Age retention re-scans the anonymised prefix | `ops/ageRetention.ts:251-256,273-276` |
| 32 | Audit archive re-copies the same rows daily | `ops/auditArchive.ts:222-268` |
| 33 | `legalHold` cannot be set by any writer | `ops/auditArchive.ts:214,242-262`; rules deny writes |
| 34 | Consent banner is device-global and cannot be withdrawn | `ConsentBanner.tsx:12-38`; `consentService.ts:37,63-66` |
| 35 | Analytics/ads toggles are dead settings | `profile.settings.tsx:253-264`; no consumer |
| 36 | FSSAI row silently omitted from Terms | `app.ts:27`; `legalContent.ts:162,402` |
| 37 | Grievance mailboxes/SLA unverified (superseded 2026-12-16: temporary monitored `support@burgonomics.com`; dedicated mailboxes are a follow-up) | `legalContent.ts:95-105,311-318` |
| 38 | Partner branches query renders "No branches" on failure | `useBranches.ts:322,335-341`; `BranchesPage.tsx:46-54` |
| 39 | Partner admin analytics can render ₹0 on a scope failure | `useAnalytics.ts:208-247`; `AnalyticsPage.tsx` |
| 40 | Partner payment detail is fixture-only in production | `AdminPaymentDetailsPage.tsx:23,47,152-170` |

---

## Test integrity (green does not mean covered)

| # | Suite | Problem |
|---|---|---|
| 41 | `partner/tests/orders-filter.test.ts` | Defines and tests its own filter; production code untouched. |
| 42 | `foundation/src/routes/cart.test.tsx` | Tests local arithmetic, no app import. |
| 43 | `foundation/tests/offers-bogo.test.ts` | Entire money suite is `describe.skip` and its expectations contradict the shipped contract. |
| 44 | `foundation/tests/cart-validate-promo-server.test.ts` | All five server-promo cases skipped. |
| 45 | `functions/tests/pricing.parity.test.ts` | Expected values derived from the engine under test; one-sided caps. |
| 46 | `shared/tests/pricing-parity.test.mjs` | Regex over source text is the only cross-repo pricing guard. |
| 47 | `functions/tests/orders.shortcode.reservation.test.ts` | `indexOf` matches the import, not the call. |
| 48 | `functions/tests/dispatch.pickup-contact.test.ts:668-686` | Six concurrent bookings assert only `>0` calls, not one booking. |
| 49 | `functions/tests/schedulerLock.cas.stress.test.ts` | Never creates a transaction conflict; plain read-then-set would pass. |
| 50 | `functions/tests/schedulers.runtime-guard.test.ts` | Source-text schedule/guard assertions. |

---

## Late additions (second half of the wave)

| # | Finding | Evidence | Why it matters |
|---|---|---|---|
| 51 | Customer phone change is a dead end | `profileService.ts:85-89`; `ProfileRepository.ts:76-78`; `EditProfileForm.tsx:99-104` | No in-app path to change the login number; a lost SIM means account loss. |
| 52 | Consent is never read back from the server | `consentRoutes.ts:61-83`; `settingsStore.ts:207-212`; `ConsentBanner.tsx:12` | A second device shows the wrong consent state; a shared device leaks account A's opt-ins to account B. |
| 53 | Counter-UPI walk-ins are born “paid” on the till’s assertion | `createWalkIn.ts:251-318`; `paymentGate.ts:375`; `counterUpiCompletion.ts:54` | No UPI reference or settlement proof; a dishonest staff account can ring arbitrary “paid” sales. |
| 54 | Order ownership accepts either `customerId` or `userId` | `customerCancel.ts:193-200`; `orderRating.ts:290-296`; `deliveryHandover.service.ts:54-58` | After guest migration the old anonymous uid can still cancel/rate the order; the OTP path already treats disagreeing aliases as hostile. |
| 55 | Anonymous user can inject a spoofed DM room | `firestore.rules:1820-1846`; peer labels `:1756-1777` | A fake room with an attacker-chosen label and “System” preview appears in another user’s inbox. |
| 56 | `developer` is a full brand owner on money, bank and PII paths | `firestore.rules:50-52,81-94,869-871,1258-1260,1592-1602` | One compromised developer token can read branch bank/POS secrets and every customer profile. |
| 57 | Ticket `resolution` is client-writable on open tickets | `firestore.rules:1418-1447` | A branch client can plant an official-looking resolution the customer reads. |
| 58 | Storage evidence uploads are unbound and unbounded | `storage.rules:82-112` | Any authenticated/anonymous session can upload unlimited 5 MB objects; only the client enforces three per ticket. |
| 59 | Online draft pricing is coupon-usage-blind | `pricing.engine.ts:496-501,722-729`; `createOnlineDraft.ts:468-483` | An exhausted or already-used coupon still discounts the persisted draft and receipt until payment intent refuses it. |
| 60 | KOT repricing drops customer-scoped coupons | `orderPush.ts:865-896`; `couponAuthority.ts:366-404` | Legacy unpriced orders can print a POS total higher than the customer agreed; rider collects the higher cash. |
| 61 | Loyalty points are caller-trusted in the pure engine | `pricing.engine.ts:63,504,731-740` | Any future caller passing the field grants an unfunded 20% discount; today only the payment route refuses it. |
| 62 | Free-delivery threshold cannot be disabled | `checkoutFees.ts:107-121`; `pricing.engine.ts:756-761` | Setting `0` falls through to ₹300, so the brand keeps subsidising delivery. |
| 63 | Guest offers list per-customer coupons that checkout will refuse | `couponService.ts:789-795`; `index.ts:1237` | The offers screen promises a discount the guest can never use. |
| 64 | Support-reply notification category has no toggle | `profile.settings.tsx:204-222`; `models/index.ts:9-29` | A customer cannot opt out of support-reply pushes. |
| 65 | Settings hardcodes `pushUnavailable={false}` | `profile.settings.tsx:231-232`; `NotificationSyncNotice.tsx` | The UI says “Saved to your account” even when the device cannot display notifications. |
| 66 | Profile renders `+91 +91…` | `ProfileHeader.tsx:58`; `EditProfileForm.tsx:101`; `authService.ts:353` | The stored number is already E.164; the display doubles the prefix. |
| 67 | **Courier pickup pin is taken from client-writable order data** | `core/utils/pickupCoords.ts:54-63`; `dispatch.router.ts:1208`; `porter.service.ts:876`; `firestore.rules:310-331` | A customer can forge `branchCoordinates`/`store.lat,lng` on create; the rider is dispatched to an attacker-chosen pickup point. Resolve from `branches/{branchId}.coordinates` only. |
| 68 | Shadowfax compatibility header carries the webhook secret itself | `dispatch.webhooks.ts:447-453`; `index.ts:2382` | A captured header lets an attacker forge any callback body (DELIVERED, RIDER_CANCELLED, cancel). Require HMAC over the raw body. |
| 69 | Dispatch correlation token is guessable | `dispatch.router.ts:169-172,606-621`; `dispatch.webhooks.ts:1594-1613` | `cr_<sha256(orderId:generation)[0:16]>_<generation>` can be computed; a null `pending.provider` accepts any provider, so a forged callback can bind and complete an order. Add a random component and refuse null provider. |
| 70 | Manual Porter paste can rebind another order/branch booking id | `dispatch.router.ts:2399-2437,2476-2498`; `porter.service.ts:1538-1541` | The map is overwritten without checking the existing owner; the real order's callbacks then resolve to the wrong order. |

---

## Confirmed sound

- Payment intent binding, cross-order capture claim, refund cap ledger, payout
  claim-before-POST, and settlement completeness gates.
- Main Razorpay webhook CAS takeover and capture-amount parks.
- Customer ticket ownership read, evidence URL binding, and erasure receipt.
- Auth registry-based role checks, suspension transaction, and OTP fail-closed.
- Firestore rules default-deny, order create server-only, and money collections
  server-write.
- Dispatch ambiguous-create parking, COD settlement on the main paths, and
  Shadowfax/Porter pollers.
- Rules mirrors are byte-identical; 43 indexes were declared in this 2026-12-14 snapshot (dated count — do not quote it; `firestore.indexes.json` is the source of truth and `node scripts/verify-firestore-indexes.mjs --project <id>` checks deployed state).

---

## Next step

Fix order: **internal-note visibility**, **Petpooja ack identity**,
**checkout recovery**, **refund/429**, **auth demotion/token cleanup**,
**retention/audit alarm**, then the P2 list. Each fix should ship with a
behavioral test, not a source-text assertion.

## Wave status

The wave settled at **96 agents** (24 locations × 4 passes). The table above is
the deduplicated result: **70 findings**, with the P0/P1 list first.

**Fix order:** internal-note visibility → courier pickup coordinates → Petpooja
ack identity → checkout recovery → refund/429 → auth demotion/token cleanup →
retention/audit alarms → the P2 list.

No production or HL Road writes were made during scouting. The only production
change in this session remains the Petpooja-only `api` deploy and the HL Road
branch-secret mapping.

---

## Fix log

| Date | Item | Repos / commits | Status |
|---|---|---|---|
| 2026-12-14 | Internal-note visibility (UI + push + customer reader) | root `ed389f5`, partner `b0f73f0`, foundation `27ac649` | Shipped. Muse Spark review: **ship with follow-ups**. 187 functions / 39 partner / 14 foundation tests pass. |
| 2026-12-14 | Order-confirmation route auth guard | foundation `5415f15` | Shipped. 3 new guard tests + 70 existing route tests pass. |
| 2026-12-14 | Courier pickup coordinate forgery (audit P0) | root `e206dd9` | Shipped. Branch doc is the only authority; 26 new behavioural tests. |
| 2026-12-14 | Internal-note text moved to staff-only subcollection + rules + composer reset + sender role | root `d842ca5`, partner `397244a`, foundation `e328002`, partner `395c678` | Shipped. Rules mirrors hash-identical; 18 emulator rules cases pass. |
| 2026-12-14 | Petpooja KOT/cancel ack identity | root `b6671b1` (+ case fix `f65d098`) | Shipped and deployed to prod `api`. 815 Petpooja tests pass. |
| 2026-12-14 | Order-confirmation auth guard | foundation `5415f15` | Shipped. |
| 2026-12-14 | Support route cached-order auth gate | foundation `8f130a6` | Shipped. |
| 2026-12-14 | Checkout dismissal recovery | root `6b2132f`, foundation `70ef542` | Shipped. Expiry sweep marks unpaid cancels failed; client releases on proven non-capture; recovery panel retry action. |
| 2026-12-14 | Refund proof + 429 claim retention + release fencing | root `49a4644` | Shipped. Same-key retry pinned by test (`d2c6b97`). |
| 2026-12-14 | Account-switch order/tracking state clearing | foundation `377c81c` | Shipped. |
| 2026-12-14 | Ticket staff alerts on customer reply + manual escalation, terminal reopen | root `3157fef` (+ `f65d098`, `d2c6b97`) | Shipped. Retry marker + scheduler drain; no double-page. |
| 2026-12-14 | Partner aggregate `'all'` kept out of write paths | partner `fa48692` | Shipped. |
| 2026-12-14 | Partner payment detail fail-closed | partner `1394824` | Shipped. |
| 2026-12-14 | Partner branch read failures surfaced | partner `bc63c78` | Shipped. |
| 2026-12-14 | Partner admin money metric basis | partner `77c3a60` | Shipped. |
| 2026-12-14 | Partner delivery tracking/quote/rider truth | partner `6ae294a` | Shipped. |
| 2026-12-14 | Customer order refresh/detail/receipt truth | foundation `a396a92` | Shipped. |
| 2026-12-14 | Customer support cached thread + in-thread reply | foundation `837894d` | Shipped. |
| 2026-12-14 | Index-shape contract + missing Petpooja composite indexes | root `d2c6b97` | Shipped. Functions gate green: 5,488 passed / 6 skipped. |
| 2026-12-14 | Auth demotion/suspension authority + device topic cleanup + invite scope | root `257203e` | Shipped. Registry written first; suspension reads registry; tokens unsubscribed. |
| 2026-12-14 | Checkout locks account-scoped; cross-tab verify claim; no-Web-Locks fallback | foundation `a0be33f` | Shipped. |
| 2026-12-14 | Staff push routing, sign-in return target, inbox normalisation/freshness | partner `45092d3` | Shipped. |
| 2026-12-14 | Rules hardening: chat channel binding/DM spoofing/preview lock, notification mask, ticket resolution server-only | root `9b98b67`, partner `c9494ea`, foundation `9045c89` | Shipped. Emulator: 402 foundation rules tests pass; mirrors hash-identical. |
| 2026-12-14 | Partner test gate repair (mock drift + source pin -> render test) | partner `4acfb5f` | Shipped. Partner full suite green: 3,639 tests. |
| 2026-12-14 | Ops retention/audit alarms, legal-hold endpoint, archive legality, age-retention cursor + Storage deletion, scheduler timeouts/locks | root `e760faf` | Shipped. |
| 2026-12-14 | New emulator rules suites excluded from default functions test run | root `6da887b` | Shipped. |
| 2026-12-14 | Account erasure sweep, evidence retry, phone-less completion, chat message scrub | root `cffdcf6` | Shipped. Functions gate: 5,537 passed / 6 skipped. |
| 2026-12-14 | Partner dashboard/analytics money availability, bounds, basis, IST series, range windows | partner `0d6ce3a` | Shipped. Partner suite: 3,672 tests; build clean. |
| 2026-12-14 | Unstarted draft expiry, blocked-capture marker revalidation, deploy-guard tests | root `c97ba2b` | Shipped. Functions gate: 5,556 passed / 6 skipped. |
| 2026-12-14 | Petpooja addon 86 sync, empty addon groups, delist/restore recheck, KOT total/phone/zero guards | root `8de3d86` | Shipped and deployed to prod `api`. Functions gate: 5,566 passed / 6 skipped. |

### Production deploy state (2026-12-15)

- `functions:api` redeployed to `burgonomics-prod` with `PETPOOJA_ONLY=true`; Firestore composite indexes deployed.
- Verified live: health 200; non-Petpooja route 503; Petpooja stock/menu unauthenticated 401; production token accepted on menu-sync (400 empty body); store-status read 200.
- `firestore.rules` NOT deployed yet: production rules would reject older partner-app client shapes (chat/DM create, ticket workflow writes). Deploy rules together with the updated partner/foundation builds.
- Full function set still requires live Razorpay keys; schedulers and Firestore triggers are not deployed.

### Still open (next fixes)

- Petpooja scheduler/cancel lane: 100-row claim-all crash parking, cancel retry window starvation, cancel eligibility ignoring `petpoojaSyncStatus` mirror, no-transaction fallback pushing unclaimed.
- Payout/settlement scale: payout claim unbounded history read, settlement prior-version reads, capture-recovery backlog paging.
- Dispatch recovery: Shadowfax poller resurrection race, Borzo missed-callback lane, Porter manual-lane walk break.
- Consent scoping/withdrawal and counter-UPI walk-in proof are owner decisions.
- Legal/business inputs: FSSAI per outlet, grievance mailboxes (superseded 2026-12-16: the temporary monitored `support@burgonomics.com` covers privacy/grievance/nodal; dedicated mailboxes are a follow-up), GST/ECO/TCS.
- Remaining test-integrity conversions from the audit (source-text pins, skipped suites).

### Petpooja live status (2026-12-15)

- Petpooja triggered the online menu for `135148` / `dzk8i3gy`; production `petpooja_sync_logs` shows `COMPLETED`, catalogue ready, 47 items created, 5 add-on groups, 7 variation items, 2 taxes, 0 malformed/unpriced/conflicts.
- 47 `products/prod_hl-road_*` documents now carry `petpoojaItemId` and `restId: 135148` (numeric ID observed in the push; the bridge accepts both forms). 56 older `hl-road` products remain unmapped with `restId: rest_navrangpura` — review before enabling a storefront.
- Vendor instruction applied: our side must not call `https://pponlineordercb.petpooja.com/update_item_stock`. `PETPOOJA_STOCK_PUSH_ENABLED` defaults false, `PETPOOJA_STOCK_URL` cleared from production env, push route returns `posManaged`, partner app shows an online-only notice; inbound POS stock toggles via `/petpooja/stockWebhook` remain the active path. Root `5c4841d`, partner `dda5dc8`.
- Vendor ops notes: future menu updates must be triggered from the Petpooja admin portal for platform “Burgonomics”; new outlet onboarding goes to `integration@petpooja.com` with platform name + Petpooja outlet ID in the subject, coordinate API charges with Mahima Sali.
- `functions:api` redeployed and live probes verified after the stock change (health 200, non-Petpooja 503, store-status 200, unauth 401, prod token accepted).

### Review follow-ups from the wave (items 1-3 RESOLVED 2026-12-14)

1. **RESOLVED** (root `d842ca5`, partner `397244a`, foundation `e328002`, partner `395c678`) **Internal notes were UI-hidden, not customer-unreadable.** Staff-only text now lives in a staff-only subcollection with only a text-free marker on the parent timeline (see the fix log above).
2. **RESOLVED** (same commits) **Composer mode was sticky after send.** The composer resets to `customer` on success and is pinned by a test.
3. **RESOLVED** (same commits) **`senderRole` fell back to the request body** when a verified caller had no role. It is now derived from the caller and the body is never trusted.

### Other unguarded surface found

- **RESOLVED 2026-12-14** (foundation `8f130a6`; see the fix log row
  "Support route cached-order auth gate") `burgonomics-foundation-core/src/routes/support.tsx`
  now gates the support route on `selectIsAuthenticated`, so the ticket form can
  no longer list a previous session's cached orders.
