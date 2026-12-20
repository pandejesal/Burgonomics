# Burgonomics — Owner / Ops Info Needed

One file for everything the Burgonomics team must still supply before production.
Items below are limited to facts that are **not already recorded** in this
repository; the recorded legal identity is reproduced here so nobody re-asks for
it. Items marked **[BLOCKING]** hold up store submission or legal compliance.

> How to use: replace each `___` with the real value, tick the box, return.
> Nothing here is a secret — but production keys (section E) must be set in the
> hosting dashboard / `functions/.env`, NEVER pasted into chat or docs.

---

## A. Legal & company identity

Recorded from the GST REG-06 certificate (see `references/changelog.md` and
`client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.3). **No action needed** — do
not re-confirm or "correct" these:

- **Legal entity**: `PANCHTATVA FOODS`, a **partnership firm** (trading as
  Burgonomics). The legal pages and invoices read this from
  `src/core/constants/app.ts` (`legalEntity`).
- **GSTIN**: `24ABHFP6677N1ZG` (same constant, `gstin`).
- **Registered address**: `A-802, Unicus Shyamal, Shyamal Cross Road, Satellite,
  Ahmedabad, Gujarat 380015`.
- **Company identification number**: not applicable — a partnership firm has no
  CIN, and the pages print "Not applicable (partnership firm)".
- **Named Grievance Officer / officer phone**: not required (owner decision
  2026-12-10). Complaints route through the monitored mailbox.
- **Privacy / grievance / nodal contact**: the temporary, monitored
  `support@burgonomics.com` (owner decision 2026-12-16). Dedicated
  privacy/nodal mailboxes do not exist yet and are not printed.

### A1. FSSAI licence number for each outlet **[BLOCKING]**

One real 14-digit licence number **per live outlet**, not per brand. The app's
`fssaiLicense` constant still holds the masked `1072XXXXXXXXXX` value, so the
release gate blocks and the Terms page omits the row until supplied.
`src/core/constants/app.ts` (`fssaiLicense`), `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0.2.

Akshar Chowk: ___ | Motera: ___ | other outlets: ___

---

## B. Support & grievance operations

- [ ] **B1. Confirm `support@burgonomics.com` is monitored every day** and that
  privacy, grievance and nodal email is answered within the printed timelines
  (acknowledge 24 hours, resolve 15 days). Operational note, not a store gate.
  `src/core/constants/app.ts` (`grievanceEmail`, `nodalEmail`)
  Confirmed by / date: ___
- [ ] **B2. Support channel values** shown by the app. There is NO
  `GET /v1/support/channels` endpoint (it never existed; the old
  `src/features/support/services/supportService.ts` call was a dead path).
  Channels are built locally from `APP` constants. Confirm the support email,
  the WhatsApp URL (today labelled franchise enquiries, NOT order support),
  the privacy/grievance email and availability in
  `src/features/support/data/channels.ts` + `src/core/constants/app.ts`, and
  whether a call number should exist at all.
  Values: ___
- [ ] **B3. FAQs + ticket categories** (today the fallback is an honest "No FAQs").
  `src/features/support/services/supportService.ts`
  Values: ___
- [ ] **B4. Retention promises** — GST invoices 8 years, addresses until
  erasure, OTP logs 180 days, tickets 3 years, storage in Mumbai
  (`asia-south1`) only. Confirm the printed policy matches the owner's decision.
  `src/features/legal/content/legalContent.ts`
  Confirmed: ___
- [ ] **B5. About → restaurant wording** — `PANCHTATVA FOODS (trading as
  Burgonomics) / FSSAI-licensed & regularly audited kitchens`. Confirm.
  `src/routes/about.tsx`
  Confirmed: ___

## C. Social links

- [ ] **C1. Real URLs for Instagram, X, YouTube, LinkedIn** — the chips are
  currently inert and say "launching alongside our next store".
  `src/routes/about.tsx`
  URLs: ___

## D. Brand copy sign-off

- [ ] **D1. Our story** (two paragraphs, about page) `src/routes/about.tsx`
  Approved / edits: ___
- [ ] **D2. "100% Pure Veg" promise** + zero-cross-contamination claim
  `src/core/constants/app.ts`, `src/features/legal/content/legalContent.ts`
  Approved / edits: ___
- [ ] **D3. Home trust guarantees** ("Mascot Approved" etc.)
  `src/features/home/components/TrustSection.tsx`
  Approved / edits: ___
- [ ] **D4. Tagline + SEO** — "The House of DAMN GOOD BURGERS!!"
  `src/core/constants/app.ts`
  Approved / edits: ___

## E. Production integration keys **[BLOCKING]** (set in dashboards, never here)

- [ ] **E1. Firebase project** — production is `burgonomics-prod` (staging is
  `burgonomics-7faa8`). Confirm the seven `VITE_FIREBASE_*` values point at
  `burgonomics-prod` in the production secret store.
  `.env.example`
  Done: ___
- [ ] **E2. Razorpay live key** — `rzp_live_*` publishable key in the production
  web build; server key/secret/webhook secret in `functions/.env`. The API base
  is the Cloud Functions host, `https://asia-south1-burgonomics-prod.cloudfunctions.net/api`
  (there is no static-function proxy path).
  `.env.example`
  Done: ___
- [ ] **E3. Petpooja merchant keys** — app key/secret/access token (server
  `.env` only) + per-store `petpoojaRestId`; set `VITE_PETPOOJA_ENABLED=true`
  only after Petpooja confirms `save_order` persists orders (keep `false`
  until then; see `PRODUCTION_LAUNCH_INPUTS.md` owner item 4).
  `.env.example`
  Done: ___
- [ ] **E4. Push/FCM** — native push (APNs/FCM) is driven by the platform and
  device registration, not by an env switch: `VITE_FCM_ENABLED` is legacy and
  read by NO code (setting it cannot enable push). Web push (browser
  notifications) is the only consumer of a VAPID key
  (`VITE_PUSH_VAPID_PUBLIC_KEY` customer / `VITE_FCM_VAPID_KEY` partner) and is
  optional; supply the key only if web push is in scope.
  `.env.example`
  VAPID key / web-push decision: ___
- [ ] **E5. reCAPTCHA / App Check** — site key (web), Play Integrity / App Attest
  (native).
  `.env.example`
  Done: ___
- [ ] **E6. Maps key + API base confirmation**.
  `.env.example`
  Done: ___
- [ ] **E7. Server/admin misc** — OTP HMAC secret, Firebase service account,
  analytics key, seed RBAC admins (`brand_owner` Yash, branch operators).
  `functions/.env.example`
  Done: ___

## F. Stores & ops data **[BLOCKING for menu/orders]**

- [ ] **F1. Real outlet list** — name, address, city/state/pincode, phone,
  lat/lng, `petpoojaRestId`, hours, fulfillment modes, ETA, delivery fee/radius,
  pricing overrides.
  `functions/src/modules/stores/resolveStoreWrite.ts`, `scripts/backfill/store-hours.mjs`, `burgonomics-foundation-core/src/features/stores/models/Store.ts`
  Values: ___
- [ ] **F2. Confirm the production fallback values** (Ahmedabad defaults,
  support phone, 11:00–23:00, delivery fee, radius).
  `src/features/stores/services/storesService.ts`
  Confirmed: ___
- [ ] **F3. Confirm ops economics** — menu prices are **pre-GST**; 5% GST
  (CGST 2.5% + SGST 2.5%) is added at checkout on food and packaging only (never
  on delivery); packaging fee, delivery fee, free-delivery threshold, rider
  payout. GST exclusive is owner decision 2026-12-16.
  `functions/src/modules/payments/pricing.engine.ts` (with `branchPricing.ts`), `src/features/legal/content/legalContent.ts`
  Confirmed: ___
- [ ] **F4. Per-store FSSAI field** — Terms promises per-store display but the
  Store model has no licence field. Approve adding it, then supply per A1.
  `src/features/stores/models/Store.ts`
  Approved: ___
- [x] **F5. Demo leftovers removal** — verified in the current tree: no payment
  path defaults to a demo `str_ahmedabad_01` store id (it appears nowhere under
  `burgonomics-foundation-core/src`), and `src/routes/stores.tsx` has no
  mock-coordinate fallback — a blocked browser location shows an honest message
  and lets the customer browse. Nothing left to confirm; keep it that way.
  `burgonomics-foundation-core/src/features/payments/`, `burgonomics-foundation-core/src/routes/stores.tsx`

## G. Placeholders & inconsistencies to resolve

- [ ] **G1.** Confirm the synthetic profile email domain (`.in` vs `.com`).
  `src/features/profile/state/profileStore.ts`
  Decision: ___
- [ ] **G2.** Petpooja customer email + address in the pushed order — the live
  payload sends the order's real values (empty when absent; no fabricated
  fallback) from `functions/src/modules/petpooja/orderPush.ts`; the old
  customer-side Petpooja mapper fallback path no longer exists.
  Confirm empty-when-absent is acceptable to Petpooja, or require a real value.
  Decision: ___
- [ ] **G3.** Support email guard sample (`support@burgonomics.example`) — fine
  as-is?
  `src/shared/utils/urlSafety.ts`
  Confirmed: ___
