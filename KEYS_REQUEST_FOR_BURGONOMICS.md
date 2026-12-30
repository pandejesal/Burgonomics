# Burgonomics — Keys & Actions Required From Company

Hi Burgonomics team,

To test the app end-to-end and launch to production, please provide the items below. I have split it into **what only you can get (needs business KYC / outlet contract)** vs **what I will handle myself**.

> **Do not paste secret values into this document, email or WhatsApp.** It lists
> credential *names* only. Send each secret through a password-manager share (or
> enter it directly in the provider's own console/dashboard) and reply with
> non-secret status only.

> **Status (2026-12-18): open-asks list.** The checkmarks and "obtained" notes in the acquisition table date from **2 Oct 2026** and are historical; re-verify them before relying on them. Test-mode credentials are not production evidence.
>
> **Targets:** production project `burgonomics-prod` (customer hosting `burgonomics.web.app`, partner hosting `burgonomics-partner-prod.web.app`); staging rehearsal twin `burgonomics-7faa8`. Region `asia-south1`.
>
> **Commercial model:** payments are collected centrally. Razorpay Route, linked accounts and per-order royalty splits are retired (owner decision 2026-11-30) — the brand retains 5% of pre-GST net food plus 18% GST on the commission, and franchises are paid from the month-end statement. GST is exclusive (owner decision 2026-12-16): menu prices exclude GST and 5% is added at checkout.

**Acquisition status (historical, dated 2 Oct 2026):**

| Item | Route | Status |
|---|---|---|
| Razorpay TEST keys | Self-serve dashboard signup — no KYC, no website needed | ✅ obtained 2 Oct, verified against the test environment |
| Borzo TEST API token | Self-serve registration at `apitest.borzodelivery.com` | ✅ obtained 2 Oct, verified against the Borzo test host (quote + book) |
| Borzo Callback Secret Key + callback URL | Self-serve in the Borzo Personal cabinet | ⬜ I do this |
| Razorpay webhook secret | Self-serve — we choose the value when registering our webhook URL | ⬜ with the webhook step |
| Borzo PRODUCTION enablement | Email `api.in@borzodelivery.com` after successful testing; billing account should be company-owned | ⬜ company decision |
| Razorpay LIVE keys | KYC: PAN/GST/bank + OTP — company identity | ⬜ company |
| Petpooja keys | Only from the company's existing Petpooja POS account | ⬜ company |
| Porter API keys | **Closed** — Porter was retired on 2026-10-22 | ❌ do not onboard |
| Shadowfax token + `client_code` | No self-serve portal — assigned by their account team | ⬜ company |
| App stores / legal (§6–7) | D-U-N-S, legal entity, KYC | ⬜ company |

---

## 1. Razorpay — LIVE keys need company KYC (test keys historical)

You need a Razorpay business account. Please provide the LIVE credentials through a password-manager share or directly in the Razorpay dashboard (never in email or WhatsApp):

- [x] `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` — TEST: obtained 2 Oct (self-serve, no KYC) — historical
- [ ] `RAZORPAY_KEY_ID` — LIVE: `rzp_live_...`
- [ ] `RAZORPAY_KEY_SECRET` — LIVE secret (server-only)
- [ ] `RAZORPAY_WEBHOOK_SECRET` — LIVE webhook secret

What to ask Razorpay for:
1. Complete business KYC (PAN, GSTIN, FSSAI, current-account + IFSC, brand website).
2. Dashboard → Settings → API Keys (copy Test + Live).
3. Dashboard → Settings → Webhooks — I will give you the URL after backend deploy. Events to enable: `payment.captured`, `payment.failed`, `refund.processed`.

> Do **not** create Razorpay Route linked accounts or per-branch `razorpayAccountId`s: per-order splits are retired and settlement is a month-end manual statement.

Note: Test keys work immediately. Live keys take 1-3 days after KYC.

## 2. Petpooja — Please call your Petpooja Account Manager (Test + Live)

Please ask for one TEST outlet + all LIVE outlets:

- [ ] `PETPOOJA_APP_KEY` — TEST + LIVE
- [ ] `PETPOOJA_APP_SECRET` — TEST + LIVE
- [ ] `PETPOOJA_ACCESS_TOKEN` — TEST + LIVE
- [ ] `PETPOOJA_WEBHOOK_SECRET` (inbound callback bearer token; or a per-outlet token map)
- [ ] `restID` for each outlet (the outlet's Petpooja restaurant/menu-sharing code, stored in `branch_secrets/{branchId}.petpoojaStoreId` and sent as `restID`; ask Petpooja for live stores) — confirmed for Test: sandbox outlet `5439 Burgonomics DEMO` = `31z58ciw0h` (echoed as `restID` by the sandbox save-order API). `PETPOOJA_SANDBOX_MAPPING_CODE` is dead config in the Functions runtime (no `functions/src` code reads it; the standalone dev probe scripts under `scripts/` may still accept it as a manual override), never the restID source. Note: `31z58ciw0h` is this DEMO outlet's real menu-sharing code, not a placeholder.

What to ask Petpooja for:
1. Sandbox outlet credentials for testing + live credentials per outlet.
2. Confirm each outlet's `restID`.
3. The **live** Menu, Order and Cancel endpoint URLs issued for this merchant. Production refuses the dev gateway defaults, so I cannot keep using them.
4. Whitelist these webhook URLs (production; the `…-7faa8` host is the staging twin for rehearsal only):
   - `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/stockWebhook`
   - `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook`
   - `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/menu-sync`

## 3. Porter — Closed (retired 2026-10-22)

Porter was retired as a dispatch partner on 2026-10-22 and its adapter now refuses
direct quote/book calls (`409 PORTER_RETIRED`). Do not sign up, top up a wallet or
share Porter keys. Dispatch runs through **Borzo**, **Shadowfax** or the
restaurant's own in-house rider (`POST /orders/manualDispatch`).

## 4. Borzo — test token historical; production enablement remains

The cheapest-wins dispatch router (references/delivery_routing.md) quotes and
books Borzo first when it is serviceable. Built against the public **Business
API 1.8** doc (borzodelivery.com/in/business-api/doc). Status:

- [x] `BORZO_API_KEY` — **test token obtained 2 Oct** (self-registered at
      `apitest.borzodelivery.com`) and verified against
      `https://robotapitest-in.borzodelivery.com`: `GET /client` (auth),
      `calculate-order` (quote), and `create-order` (booked test order with
      tracking URL) all green. This is test-environment evidence, not a live booking.
- [ ] `BORZO_WEBHOOK_SECRET` — the **Callback Secret Key** from the Borzo
      Personal cabinet (⚠️ different from the API token). I pull this from our
      test cabinet myself — no action from you unless the cabinet login is
      company-owned. Our server signs nothing outbound; Borzo sends HMAC-SHA256
      of the callback body with this key in the `X-DV-Signature` header, which
      we verify fail-closed.
- [ ] Callback URL registered in the Personal cabinet — I register this myself
      (production host; the staging twin is the `…-7faa8` host):
  - `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/borzo`
- [ ] Confirm which callback types are switched on: **order callbacks**
      (`order_created` / `order_changed`) and **delivery callbacks**
      (`delivery_created` / `delivery_changed`) — we read the nested
      `order.status` / `delivery.status` from both
- [ ] **PRODUCTION enablement** — after integration sign-off, Borzo enables
      the live API by email (`api.in@borzodelivery.com`). Please run the
      production account / payment method as the company's, not mine.

What remains to ask Borzo for:
1. Production API access for food delivery, Ahmedabad pickup (2-wheeler;
   `vehicle_type_id` 8 — types 1/2/3/5 are not permitted for new orders)
2. Confirm the same endpoints are live on the production key (base
   `https://robot-in.borzodelivery.com`):
    - `POST {base}/api/business/1.8/calculate-order` (quote — fare at
      `order.payment_amount`)
    - `POST {base}/api/business/1.8/create-order` (book — result at
      `order.order_id`, tracking at `order.points[].tracking_url`)
3. Commercial terms / billing setup on a company-owned cabinet

## 5. Shadowfax — Please contact your Shadowfax account manager / partner desk

Built against the public **Hyperlocal Marketplace** doc
(developer.shadowfax.in/docs/hyperlocal/marketplace). Please share:

- [ ] `SHADOWFAX_API_KEY` — API token, sent as `Authorization: Token <token>`
      (the keys your team shares at onboarding; staging or live)
- [ ] `SHADOWFAX_CLIENT_CODE` — the merchant/client code your team assigns us;
      required in the place-order body (`client_code`) on `POST /api/v2/orders/`
- [ ] `SHADOWFAX_WEBHOOK_SECRET` - shared signing secret for our callback
      endpoint. Please ask the team to sign **each raw request body** with
      HMAC-SHA256 using this secret and send the hex/base64 digest in
      `x-shadowfax-signature` (or tell us your native signing scheme). This is
      required for production: the static shared-header form (sending the raw
      secret as `x-shadowfax-signature`) is accepted only in non-production
      rehearsal when `SHADOWFAX_CONTRACT_VERIFIED=true` and is refused in
      declared production, so one leaked header cannot forge callbacks. Empty
      or missing secret denies (401). Share the value through a password-manager
      share, never in email or chat.
- [ ] Webhook URL registered with the Shadowfax team (production; the
      `…-7faa8` host is the staging twin for rehearsal only):
  - `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/shadowfax`
- [ ] Confirm callback contract: which `order_status` values they post
      (we map `ALLOTTED / ARRIVED / DISPATCHED / ARRIVED_CUSTOMER_DOORSTEP /
      DELIVERED / CANCELLED / CANCELLED_BY_CUSTOMER / RETURNED_TO_SELLER`) and
      whether retries + dedup on `sfx_order_id` follow the documented 7×/5min

What to ask Shadowfax for:
1. Hyperlocal Marketplace API access for the outlets' serviceable areas
   (quote = `PUT /api/v1/order-serviceability/`, book =
   `POST /api/v2/orders/`; prod base `https://api.shadowfax.in`, staging
   `https://hlbackend.staging.shadowfax.in`)
2. Staging/sandbox token if available (else first live quote is the test)
3. `client_code` assignment, custom callback header setup, and webhook URL
   registration (checkboxes above)

## 6. App Stores — Company-owned (I will build, you publish)

- [ ] Apple Developer Program Organization ($99/yr, needs D-U-N-S + legal entity)
- [ ] Google Play Console ($25 one-time)
- Bundle IDs I will build for:
  - Customer: `com.burgonomics`
  - Partner: `com.burgonomics.partner`

## 7. Business / Legal — Required before Live payments

- [ ] GSTIN + FSSAI license + current-account details
- [ ] Live legal pages on the production hosting base `https://burgonomics.web.app`: the base is reachable (HTTP 200 observed 2026-12-20), but as of 2026-12-20 the live legal pages still serve the pre-2026-12-19 stale build (`privacy@`/`nodal@`/Data Protection Officer/`[TO BE SUPPLIED]` copy; `/legal/delete-account` returns the SPA shell), so **no legal page is verified live yet**. A redeploy needs the owner's real `APPLE_TEAM_ID` and the live Customer Razorpay key/deploy credentials. Paths to verify after redeploy: `/legal/`, `/legal/privacy`, `/legal/terms`, `/legal/refund-policy`, `/legal/grievance`, `/legal/delete-account` (whether the brand custom domain should also serve them is a separate owner decision; `burgonomics.com` is not attached). The in-app `/support` route is a support screen, not a legal page.
- [ ] Support contact stays `tech@burgonomics.com` (owner instruction 2026-12-28, Aditya Dave; until a dedicated support mailbox exists)
- [ ] Confirm the owner-approved branch settlement terms per branch (5% of pre-GST net food + 18% GST on the commission, month-end statement) before any payout

---

## What I will handle myself (no action needed from you)

- Firebase Hosting / Functions deploy to `burgonomics-prod` (production) and `burgonomics-7faa8` (staging twin), Firestore rules + indexes
- `OTP_HMAC_SECRET`, `BURGONOMICS_ENV`, `MOCK_*` flags, `google-services.json`, `GoogleService-Info.plist`, `VITE_FCM_VAPID_KEY`, `VITE_RECAPTCHA_SITE_KEY`, `VITE_MAPS_API_KEY`, `VITE_FIREBASE_*`
- Self-serve test keys already obtained: **Razorpay test** + **Borzo test token**
- Live-wire probe suite `functions/tests/dispatch.wire.test.ts` (Borzo test-env quote + book through the production adapter)
- Borzo cabinet items on our test login: Callback Secret Key, callback URL, callback types
- `RAZORPAY_WEBHOOK_SECRET` (I choose the value when registering the webhook)
- Reviewer logins for Apple/Google: **not in this document** — they are held in the secure store and entered
  straight into App Store Connect / Play Console. Live test-phone-number counts are not restated here:
  `STORE_SUBMISSION_GUIDE.md` §2 is the single source for them.
- Smoke test: test order → KOT print → menu sync → Borzo/Shadowfax dispatch → delivery OTP

## Where to send

**Do not paste secret values in this email thread or on WhatsApp.** Reply with non-secret status only (which item is ready); send each secret value via a password-manager share or the provider console:

1. Razorpay LIVE table (§1) status
2. Petpooja Test + Live table (§2) status
3. Borzo production decision (§4) + Shadowfax table (§5) status
4. Store account owner email + GSTIN/FSSAI

Razorpay test + Borzo test credentials are already in hand. Remaining:
Shadowfax / Petpooja (company onboarding) + all LIVE credentials.
