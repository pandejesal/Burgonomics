# Burgonomics whole-code review sweep — 2026-12-07

Read-only sweep of all three repos:

- `burgonomics-foundation-core` (customer)
- `burgonomics-partner` (partner/admin/KDS)
- `functions` (Firebase Cloud Functions v2)
- plus `shared/`, `packages/`, `firestore.rules`, `storage.rules`, CI workflows

Reviewed at heads: root `e93edea`, customer `824ad2a`, partner `7a8c84c`.

No reviewer was allowed to edit, create, delete or format files, and none ran
tests, builds, shell or git. No code was changed during this sweep.

## Coverage

| Model | Passes completed | Status |
|---|---|---|
| Iceman Contributor (`opencode-go/iceman-contributor-free`) | 5/5 | Complete |
| Tinsel Alpha (`opencode/tinsel-alpha-free#max`) | 5/5 | Complete |
| SubQ Savant 1.4 (`opencode/subq-savant-1.4-free#max`) | 5/5 | Complete |
| Seaglass Alpha (`opencode/seaglass-alpha-free#max`) | 5/5 | Complete |
| Big Pickle (`opencode/big-pickle`) | 0/5 | Blocked: free usage limit |
| Nemotron (`opencode/nemotron-3-ultra-free#high`) | 0/5 | Blocked: model unavailable; Super-VL variant also hit free usage limit |
| DeepSeek Free (`opencode/deepseek-v4.1-flash-free#max`) | 0/5 | Blocked: free usage limit |
| Hy4 Flash Free (`opencode/hy4-flash-free#high`) | 0/5 | Blocked: free usage limit |
| MiMo V2.6 Flash Free (`opencode/mimo-v2.6-flash-free`) | 0/5 | Blocked: free usage limit |

Total completed: **20 independent whole-codebase reviews**. The five blocked
models can be retried when the free quota resets or an OpenCode Go subscription
is active.

## Highest-priority findings (deduplicated)

### 1. HIGH — `/staff/invite` can hand a password-reset link for any verified email
`functions/src/modules/auth/staffInvite.ts:62-77,149-158`; route
`functions/src/index.ts:1305-1309`.

`assertReusableExistingAccount` accepts every `emailVerified` account, then
revokes its refresh tokens and returns a `passwordResetLink` to the brand caller.
A brand owner/developer can invite any verified customer or staff email and use
the returned link to take over that account. The route is brand-only, but this
still converts brand authority into account ownership.

**Fix direction:** return reset credentials only for newly created or explicitly
brand-issued accounts; require account-owner consent for verified reuse; never
return a reset link for an already verified third-party account.

### 2. HIGH — Branch staff can self-mint loyalty value
`firestore.rules:527-540`; `functions/src/modules/customers/customerCoins.ts:54-64`.

`favoriteBranchId` is customer-writable and is used as the home-branch scope
proof for `/customers/adjustCoins`. Any branch staff member can create or edit
their own customer doc with `favoriteBranchId` set to their branch, then call the
adjust endpoint repeatedly with `delta: +5000`. The balance and ledger are
written atomically, so the ledger looks legitimate. Coin redemption is currently
feature-gated, which limits immediate money impact, not the authorization flaw.

**Fix direction:** make `favoriteBranchId` server-owned; derive scope from a
server-owned customer/order/branch relationship; deny self-adjustment and add
per-actor caps/approval.

### 3. HIGH — Walk-in create/quote routes bypass `requireRole` and suspension checks
`functions/src/index.ts:2070-2075`; `functions/src/modules/orders/walkInBill.ts:19-34`.

`/orders/createWalkIn` and `/orders/walkInQuote` are mounted with `requireAuth`
only. The service authorizes from `users/{uid}.role`/`branchIds`, not the
`admins/{uid}` registry, and does not check `users/{uid}.active`. A suspended
operator with a stale profile can keep creating/quoting counter orders.

**Fix direction:** add `requireRole([...staff roles])` to both routes and use the
registry/active source of truth for branch scope.

### 4. HIGH — Legacy Petpooja credentials remain on staff-readable branch docs
`firestore.rules:715-716`; `functions/src/modules/branches/branchSecrets.ts:108-113`;
`functions/src/modules/branches/secretsTrigger.ts:18-32`.

`branches` is readable by every staff role. The migration trigger strips POS
credentials only when a branch doc is written; untouched legacy docs still carry
`petpooja`/`petpoojaStoreId`. The legacy fallback keeps reading them, so the gap
is invisible until a write occurs. Data-dependent but high impact if any
production doc is unmigrated.

**Fix direction:** one-off backfill touching every branch, then remove the
legacy fallback and alert on legacy reads.

### 5. HIGH — Cross-branch ticket creation and stale-claim ticket messaging
`functions/src/index.ts:2608-2622`; `tickets.service.ts:430-469,581-633`.

`/tickets/create` is `requireAuth` only and does not check the caller's
`branchIds` against the requested branch. Staff can create tickets on another
branch, optionally attaching a known order. `/tickets/message` also trusts token
role/branchIds and does not re-read the registry or `users.active`.

**Fix direction:** registry/active caller resolution; assert branch scope on
ticket create, order attachment and message; preserve customer own-ticket access.

### 6. HIGH — Cash settlement counts `ready_to_serve` as paid, and late cash completion can fall out of the month
`functions/src/modules/settlements/settlementMath.ts:77-86`;
`createCashOrder.ts:707`; `deliveryHandover.service.ts:186`;
`settlementService.ts:277-280`.

`CASH_COMPLETED_STATUSES` includes `ready_to_serve`, which is explicitly
non-terminal; the full bill is treated as cash in hand and commissioned before
payment. Separately, cash orders are bucketed by the placement-time
`settlementEffectiveAtMs`, so a Jan-31 cash order completed Feb-1 has no
correction lane like online refunds do.

**Fix direction:** remove `ready_to_serve` from completed cash; require a
handover stamp; queue a cash-completion correction into the settlement sweep.

### 7. HIGH — Verify commits the coupon before confirming the payment
`functions/src/modules/payments/razorpay.service.ts:2451-2462` vs
`functions/src/modules/payments/webhookHandler.ts:1228-1247`.

The verify path calls `commitCouponRedemption` before `finishVerifiedPayment`
with no catch. The webhook path confirms first and records coupon faults
non-fatally. A coupon binding conflict on verify can throw after the gateway has
already captured the payment, leaving the order unconfirmed while money is held.

**Fix direction:** confirm first, then commit the coupon with the same non-fatal
wrapper as the webhook, or record a coupon-conflict review row without blocking
confirmation.

### 8. HIGH/MEDIUM — Dispatch webhook read→write races and event reordering
`functions/src/modules/dispatch/dispatch.webhooks.ts:1652-1874`;
`porter.service.ts:1274-1301,1497`; `shadowfax.reconcile.ts:291-328`.

Borzo/Shadowfax callbacks read the order, check binding/terminal state, then
plain `set(..., {merge:true})` with no transaction re-check. A rebook between
read and write can apply the old provider's `DELIVERED`/`RIDER_CANCELLED` to the
new booking. Porter's terminal guard does not treat `cancelled` as terminal, so a
late `STARTED_DELIVERY` can resurrect a cancelled order; `RIDER_CANCELLED` can
trigger an automatic rebook even for a customer cancel.

**Fix direction:** transact the final mutation and re-verify
provider/order binding and terminal state; store and enforce a monotonic
provider-event timestamp; classify cancel causes before rebooking.

## Other confirmed or likely findings

- **`optionalAuth` skips token revocation** (`middleware.ts:70-91`) on payment,
  coupon and dispatch quote routes. A revoked-but-unexpired token can still bind
  identity. Use revocation-checked verification for money/identity routes.
- **Stale token branch scope** (`middleware.ts:260-290`,
  `claimsManager.ts:218-275`): after registry demotion/reassignment, branch
  scope was then read from token `branchIds` and legacy `admins.branchId` (now superseded);
  the registry (`admins/{uid}.branchIds`, legacy singular `branchId` on that
  same row) is the sole scope authority in middleware and rules, and the
  ID-token `branchIds` claim is never consulted for scope. Revocation failures
  were swallowed; use registry scope everywhere.
- **App Check is monitor-only and partial** (`middleware.ts:410-440`,
  `index.ts:881-946`): `APP_CHECK_ENFORCEMENT` defaults false; sensitive routes
  are not enrolled. Keep webhooks excluded; flip enforcement after client
  coverage.
- **Raw error messages leak** on `/coupons/quote`, `/orders/bumpStatus`,
  `/orders/customerCancel`, `/tickets/resolve*`, `/stores/setOperatingStatus`,
  and dispatch quote failures. Unknown errors should return opaque 500s.
- **Legacy delivery OTP** (`deliveryHandover.service.ts:138-156`,
  `deliveryOtp.ts:157-185`): if `deliveryOtpHash` is absent, a plaintext
  `deliveryOtp` is accepted. Legacy records can expose the handover code to every
  order reader; backfill/scrub and remove the legacy arm.
- **Public catalog/store docs** (`firestore.rules:772-774,1089-1096`):
  `products` and `admin_stores` are world-readable whole documents; legacy
  `costPrice`, POS IDs, contacts/PII can leak. Move private fields to brand-only
  collections or a server projection.
- **`branch_monthly_fees` read** (`firestore.rules:1792-1797`) uses
  `ownsBranch`, which includes `branch_staff`; assigned staff can read monthly
  fee money. Use `ownsBranchAsOwner`.
- **Chat `senderName`/`imageUrl`** (`firestore.rules:1556-1647`,
  `chatService.ts:518-529`): caller-chosen display name and arbitrary HTTPS
  image URL. Chat can spoof staff names and make staff browsers request
  attacker-controlled images. Derive names server-side; allow only own-bucket
  evidence URLs.
- **False tracking state** (`usePorterLiveTracking.ts:187-203`): any status
  containing `READY` maps to “Out for Delivery” before a courier exists.
  `storesService.ts:93` uses `minPrepMinutes` as a delivery ETA.
- **Dietary filters are name guesses** (`search.tsx:196-222`): “Jain” and
  “High Protein” match name/description strings, not dietary metadata; unknown
  veg status is rendered as veg in some cards and non-veg elsewhere.
- **CSV formula injection bypass** (`settlementMath.ts:1184-1189`):
  `-1+cmd...` passes the negative-number exception. Only pure numeric values
  should be exempt.
- **Haversine distance floored at 1 km** (`functions/src/core/geo.ts:37`,
  `shared/src/geo/geo.utils.ts:30`): identical coordinates return 1.0 km,
  distorting fares/serviceability. Clamp at 0; keep minimum billable distance
  in the fare function.
- **Tests that never run:** chat-create-channel rules suite
  (`functions/vitest.config.ts:71`, `package.json:28`); real-customer checkout
  composition (`checkout.wire-real-client.route.test.ts:87,216` skipped without
  `CHECKOUT_CUSTOMER_SRC`); 166-item Petpooja census
  (`petpooja.menu-mapper.test.ts:112,173`, local path only). Browser
  Playwright/a11y suites are not in CI.
- **Dead/broken packages:** `packages/design-system/src/utils/index.ts:7,52`
  imports a non-existent `./tokens`; `@burgonomics/shared` is aliased but unused
  and duplicates geo/type logic.
- **KDS residuals:** freshness chip can show old-scope age after a scope switch;
  “Enable Audio” can succeed without an immediate cue for already-pending
  orders; acknowledge state is not reflected in the button.
- **Invoice title** (`InvoiceDownloadButton.tsx:32-37,62,122`): `<title>`
  interpolates `shortOrder` without escaping; body uses `esc`.
- **Branch/merchant uploads:** category writes are unmasked while item writes
  are masked; `app_settings` is world-readable; `admin_stores` exposes
  `petpoojaRestId`/`partnerBranchId` anonymously.
- **Account erasure** misses `coin_transactions`, `admin_audit_logs` and some
  staff/order identifiers; free-text ratings comments survive.
- **Retention:** replay/snapshot/quote/audit collections have no verified TTL
  or scheduled pruning; `expiresAt` is not physical retention.
- **CI action pins:** several workflows use mutable tags (`@v4`, `@v2`,
  `@v3`); pin full SHAs.

## What was verified as sound across the reports

- Razorpay HMAC over raw body, event-id idempotency, amount/currency/order
  binding, captured-payment claim, late-capture and refund caps.
- Server-authoritative pricing: catalog prices, coupon authority, delivery
  quote binding, GST-inclusive maths **[2026-12-07 snapshot only; superseded by the owner's 2026-12-16 GST model change to exclusive (`pricing.engine.ts`, taxModel `exclusive`) — never current pricing]**, single month-total rounding.
- Firestore default deny; server-only order creation and money/status fields;
  `branch_secrets`/`admin_stores_private`; storage owner-only raster evidence
  with no overwrite/delete.
- Petpooja per-outlet timing-safe bearer auth, replay guard and KOT idempotency;
  Borzo/Porter HMAC; Shadowfax shared-secret + freshness/park.
- Registry-backed `requireRole` + active checks; transactional customer cancel,
  delivery OTP, staff suspension; settlement mark-paid CAS and ledger.
- CI rules/storage emulator lanes, rules mirror parity, secret scan.

## Verification caveats

These are static, read-only reviews. No tests, builds, emulators, live provider
calls or production data were used. Data-dependent findings (legacy Petpooja
credentials, legacy OTPs, public-doc leakage) require checking production
documents before treating them as active incidents. The blocked models produced
no findings and are not represented in the list above.
