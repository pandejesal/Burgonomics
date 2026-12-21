# Burgonomics — App Launch Timeline & Remaining Work
### For CEO meeting — 10 Dec 2026 (plain-language status, verified today)

> **Dated snapshot (2026-12-10) — superseded where it conflicts with current evidence.**
> Current truth: both iOS privacy manifests exist (Customer 11 / Partner 8 declared types);
> the committed legal source carries zero `[TO BE SUPPLIED]` marks, but the LIVE legal pages
> still serve the pre-2026-12-19 stale build as of 2026-12-20 (a redeploy is pending owner
> `APPLE_TEAM_ID` + live Razorpay key/deploy credentials); production has 1 test
> phone number configured (2026-12-17), the mailbox item is operational (temporary
> `support@burgonomics.com`, owner decision 2026-12-16), and a named Grievance
> Officer/phone is NOT required (owner decision 2026-12-10). See
> `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0 and `STORE_SUBMISSION_GUIDE.md` §2/§4.
> Lines below carrying `[superseded ...]` state the older asks.

> How to read this: **[Verified today]** = I ran it / checked live today.
> **[Documented]** = in repo release docs, not re-checked today.
> Nothing below claims a store/vendor date that is not in our control.

## 1. Honest answer in 30 seconds

- The two apps (Customer + Partner/KDS) and the backend are **mostly built and compile today**.
  - [Verified today] TypeScript passes in all 3 codebases (customer, partner, functions).
  - [Verified today] Staging builds pass (customer mobile staging, partner staging).
  - [Verified today] Staging backend health = 200. Production backend health = **404 (not deployed)**.
- **Test mode works end-to-end on staging** (Razorpay TEST payment → order created → tracking), per
  `RELEASE_STATUS_2026-12-09.md`. KOT to Petpooja was **not** proven live (`PETPOOJA_ENABLED=false` on staging).
- **We cannot honestly guarantee a Play Store / App Store date today.** The remaining blockers are
  mostly things only the company/vendors/Apple/Google can grant: live Razorpay KYC, Petpooja live
  credentials + per-outlet numbers, Apple Developer account + signing, Google Play account,
  delivery-partner production contracts, and 3 legal facts (below). Engineering can deploy/test/
  rebuild/submit in days **once those arrive**; KYC/account/store-review time is outside our control.
- **No fake-money shortcut exists in production code.** Audit found simulated payment/rider/KOT
  only behind DEV/test gates; production boots refuse mocks and test keys. Good for safety,
  but it means we cannot "just switch it on" without real credentials.

## 2. What we have today (what to demo / say with confidence)

Customer app (`com.burgonomics`, Capacitor/React): store list, menu, cart, checkout,
Razorpay test payment, order tracking, addresses, profile, offers, support, legal pages.
Partner app (`com.burgonomics.partner`): live KDS order stream (Firestore `onSnapshot`),
sound alarm/haptics, accept/prepare/complete, 86ing (mark item out of stock), dispatch
quote/book UI (server-driven), refunds console, settlements, tickets/chat, analytics.
Backend (Firebase Functions, asia-south1): 1 API service + ~19 scheduled jobs (Petpooja
retry/menu sync, dispatch polling, ticket reminders, settlements, expiry/cleanup).
Security: server prices every order (client total is display-only), Razorpay/Petpooja/
dispatch webhooks verify signatures, Firestore rules are restrictive (public reads only
on catalog-type collections).

## 3. What is NOT live yet (the real gap)

1. **[Superseded 2026-12-18]** Production backend was not fully deployed on 2026-12-10 (health 404 verified that day). Staging is live. Current: the old Petpooja-only `api` is deployed on production; the full API is not (`PRODUCTION_LAUNCH_INPUTS.md`).
2. No live money: Razorpay live keys/KYC absent (prod env file has them empty); only TEST proven.
3. Kitchen POS (Petpooja) — **[superseded 2026-12-21]** Dated snapshot 2026-12-10: no live token/outlet IDs in prod; prod catalogue had 0/1568 products with a Petpooja item ID, so no KOT line could be emitted in production until mapped. Current: production live keys/endpoints are configured, HL Road is bound to `dzk8i3gy` (numeric alias `135148`), 47/1,568 products are POS-mapped under `dzk8i3gy`, the 2026-12-21 menu sync updated 47/deleted 0, and the 56 legacy `rest_navrangpura` products are excluded from storefront scope. Still unverified: live `save_order` persistence, physical KOT and real 86ing; other outlets remain unmapped. See `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md`. *(Dated snapshot 2026-12-18: 47 products under `restId: 135148`, keys/webhooks open; superseded.)*
4. Delivery partners not production-on: Borzo test-proven only (needs production enablement +
   callback secret/registration); Shadowfax code is contract-gated off (needs token/client_code/
   contract verification); Porter is retired/dormant in code unless deliberately re-armed.
5. iPhone app cannot be submitted yet: no Apple Developer signing/TestFlight build exists;
   available IPAs are unsigned/free-signed (7-day) staging builds. No `GoogleService-Info.plist`
   on disk for either app (CI must inject it), and no Apple `PrivacyInfo.xcprivacy` file in either app **[superseded 2026-12-18: both privacy manifests exist now (Customer 11 / Partner 8 declared types); the signing/TestFlight gap remains]**.
6. Legal pages are blocked: live pages still show `[TO BE SUPPLIED]` (verified today on
   privacy/terms/grievance; refund policy is clean).
7. Apple Universal Links (AASA) is a 37-byte placeholder (verified today); Android assetlinks is live.
8. Reviewer/demo access for store review is not set up in production (0 test phone numbers in prod **[superseded 2026-12-18: production has 1 test phone number configured 2026-12-17; physical-device app UI sign-in remains unverified]**;
   partner reviewer account existence unverified in docs).
9. Existing release binaries are stale (Nov builds, pre-date early-Dec fixes). Final AAB/IPA
   must be rebuilt from current heads after production config is set.

## 4. EVERYTHING that must be supplied / done before public launch

### A. Only the company can supply (blocking) — ask CEO to assign an owner + date for each
A1. Razorpay LIVE: business KYC (PAN/GSTIN/bank/FSSAI/website), live key ID + secret, webhook
    secret choice. Then register webhook URL (given after prod deploy) for payment.captured/
    payment.failed/refund.processed. [Doc says live keys ~1-3 days after KYC clears.]
A2. Petpooja (from existing POS account / account manager): LIVE app key, app secret, access
    token; numeric restID per outlet; numeric POS item ID + tax row per menu item (needed to
    map the 1568 prod products); confirm callback bearer token + whitelist server IP 34.180.60.7
    (already allocated) and that save_order persists + prints KOT in a real outlet test.
A3. Apple: Apple Developer Program (Organization, $99/yr, needs D-U-N-S + legal entity),
    App Store Connect access, distribution certificate/profile + API key + Team ID for CI/TestFlight,
    APNs .p8 key if iOS push is required at launch.
A4. Google: Play Console account ($25), production app creation/access, keep Android signing
    key backup safe (keystore already created locally/CI secrets — confirm backup location).
A5. Borzo production: company-owned billing account, production enablement email, callback
    secret + register callback URL + switch on order/delivery callbacks.
A6. Shadowfax (decision needed): account-manager token + client_code + custom callback secret,
    and a human contract check. Until verified, code deliberately keeps it OFF — do not promise
    Shadowfax at launch unless CEO wants to fund/chase this onboarding. Porter: only if CEO
    re-decides to use it (currently retired in code/specs).
A7. Legal facts **[superseded 2026-12-18: only per-outlet FSSAI remains open; see inline notes and `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0]** (3 missing + 1 to confirm, generated list in LEGAL-FACTS-NEEDED.md):
    (i) FSSAI licence number PER live outlet; (ii) Grievance Officer full name (a person, not a title) **[NOT required — owner decision 2026-12-10]**;
    (iii) Grievance Officer monitored phone **[NOT required]**; (iv) mailboxes **[superseded 2026-12-18: privacy@ / nodal@ do not exist; the mailbox item is operational via the monitored support@burgonomics.com (owner decision 2026-12-16)]**. Also confirm printed identity (PANCHTATVA FOODS
    partnership; GSTIN 24ABHFP6677N1ZG; Ahmedabad address) against certificates — docs say GST REG-06 sourced.
A8. People/ops confirmations: official support WhatsApp number (app currently uses a deck number
    +91 63576 80401 — confirm); one real test phone for live OTP SMS test + store-reviewer phone/code
    stored securely (never in chat/docs); support hours/helpline number.
A9. Franchise money decisions (from Dec 7-10 notes): bank details per outlet via secure channel
    (not chat), payout timing (monthly fixed day?), negative-balance carry-forward, two-person
    approval. Commercial terms already confirmed Dec 6-7 (2.36% gateway charged to branch;
    5% + GST commission on online/cash/counter-UPI) — CEO should re-confirm in meeting.
A10. Outlet truth: real outlet list (name/address/coords/hours) for the live 28 branches; owner
    was to send the real list. Seed `rest_*` IDs in prod are NOT live Petpooja codes.

### B. Engineering (us, no company input needed except A) — days, not weeks, once A lands
B1. Re-verify the first production admin read-only before deploy (snapshots conflict: 0 `admins` rows on 2026-12-04; 1 brand_owner seeded per 2026-12-08). Do not seed blind.
B2. Deploy production Functions + rules/indexes after preflight checks (staff-access audit script);
    create TTL policies (replays/audit/snapshots/quotes) + confirm backups/budget alert.
B3. Map Petpooja item IDs into prod catalogue (backfill script once A2 numbers arrive); enable
    bridge (`PETPOOJA_ENABLED=true`) only after a sandbox/staging KOT round-trip passes.
B4. Redeploy staging with current rules/code (staging still runs older build per Dec docs), then
    re-run: live-ish staging order → KOT alert → 86ing sync → dispatch callback, on a physical phone.
B5. Register all webhooks in vendor dashboards with the PRODUCTION URLs (docs list dead/stale
    URLs in old checklists — use cloudfunctions.net/api/... forms from PRODUCTION_LAUNCH_INPUTS.md).
B6. App Check: register reCAPTCHA v3 key in Firebase console (CLI cannot create it), run in
    monitor mode ~1 week, then enforce.
B7. Fix small code/store items found in audit: add PrivacyInfo.xcprivacy (both apps) **[done 2026-12-18: both manifests exist (Customer 11 / Partner 8 types)]**; partner
    in-app account deletion UI (currently email-only instruction); version.properties bump process
    is in place (both at 1.0.0/1) — bump for each store upload; partner Settings shows stale
    'v2.4.0' text vs 1.0.0 — cosmetic fix; KDS quick-86 lacks duration/reason (Menu page has it);
    decide PIN staff login (currently a deliberate dead stub — email login is the supported path)
    and in-house rider UI (currently flag-disabled).
B8. Rebuild final signed Android AABs + signed iOS IPAs from current heads with production config
    (fail-closed guards will refuse placeholder/test config — that is intentional).
B9. Publish real AASA with Apple Team ID on both hosts; verify Android assetlinks includes the
    shipped signing fingerprint(s).
B10. Physical-device QA: real OTP SMS, Razorpay live ₹1/small test + webhook + refund, Petpooja
    KOT print, Borzo booking+callback tracking, FCM/APNs push, KDS alarm with app killed/background.
B11. Full test pass for the record: ~1,280 test files exist; a full local sweep is ~3-6 hrs if
    green, web E2E is currently documented red at head (budget extra 0.5-2 days). Test-code
    typechecking and coverage are gaps (not store blockers, but say so honestly if asked).
B12. Backend facts for the meeting: 31 deployed functions = 1 API (~96 routes) + 21 scheduled
    jobs + 9 Firestore/Auth triggers (Petpooja retry 5/10/20/40 min then dead-letter, menu sync,
    ticket reminders, settlements, dispatch polling). Secrets are plain server env vars (not
    Secret Manager) — acceptable for launch, recommend vault before scale. Ops warnings:
    functions/.env.burgonomics-prod is NOT auto-loaded (only .env is) — don't copy the wrong
    file over at deploy; .env.example has a stale Petpooja-secret note (rotate the real
    PETPOOJA_WEBHOOK_SECRET, per-outlet tokens where available), not the app key.
B13. Data-layer fixes (from rules audit, small but do before/at deploy): Firestore rules are
    production-safe (no public writes; money ledgers server-only) and all shipped queries have
    indexes. Fix/test 3 medium items first: (i) orders read rule may error for a customer with
    no admin doc (test with a real customer account reading own order); (ii) regional_manager
    saving a store may be denied by the paired private-doc write (test that role or gate the UI);
    (iii) remove legacy costPrice fields from public product docs (migration was already planned).
    Also: shared/ package is currently unused by both apps (no Zod contracts there — contracts
    live in functions) and has likely type errors/duplicate types; either fix it later or stop
    claiming a shared contracts package. It does not block launch because apps don't consume it.
B14. Customer-app config reconciliation (must do before final prod build): Android
    google-services.json on disk is for the STAGING project while .env.production.local targets
    production, and the customer production build currently fails its own guard because the live
    Razorpay key is empty (intentional fail-closed). Download production Firebase configs
    (Android + iOS GoogleService-Info.plist), run cap sync (synced iOS config on disk is stale:
    old fullscreen splash/status-bar values), and remove the stale third-project applet config file.
B15. Customer features that are honest stubs/gaps (tell CEO plainly; none is fake, each either
    works locally or says so): favorites + theme/consent settings are device-local only (no
    server sync); profile photo upload MISSING saying unavailable; phone-number change =
    'Coming soon' (field read-only); invoice download = unavailable stub; language row is static
    'English (India)' with no control; some product descriptions say 'coming soon'; reorder
    service is a placeholder behind a real UI. Decide per item: hide the entry point or build it
    properly before marketing it as a feature. Partner equivalents: PIN staff login is a dead
    stub (email login is the supported path), in-house rider UI is flag-disabled, KDS quick-86
    has no duration/reason (Menu page does), admin System Settings tab has no backend.

### C. Store submission (Apple/Google control the clock after we submit)
C1. Play: create both listings, privacy/data-safety forms (copy prepared in STORE_SUBMISSION_GUIDE),
    reviewer access (customer phone test number **[1 production test number configured 2026-12-17; app UI OTP sign-in on a physical device still unverified]**; partner branch_owner login — existence to verify),
    upload AAB, closed testing if required, production rollout. Review time is Google's, not ours.
C2. Apple: App Store Connect listing, privacy labels (confirm with account holder), TestFlight
    build processing, then Submit for Review. Review time is Apple's, not ours.
C3. Neither store accepts the app while legal pages show placeholders or point at dead URLs.

### D. Launch-scope decision for CEO (pick one, affects date)
Option 1 — FULL: Razorpay live + Petpooja live KOT + Borzo (and/or Shadowfax) live delivery.
  Most complete, longest dependency chain (all of A).
Option 2 — SOFTWARE-FIRST: Razorpay live + KDS/counter/cash/UPI-at-till + manual/in-house
  delivery handoff, Petpooja/Borzo/Shadowfax enabled outlet-by-outlet as contracts land.
  Faster to a public app; restaurants must be told POS/delivery is staged, not instant.
Option 3 — CLOSED PILOT: Play closed track / TestFlight only, 1-2 outlets, paid test orders,
  while KYC/vendor contracts finish. De-risks the big-bang.

## 5. Timeline (scenarios, dependencies stated plainly)

Counts start when Section A items are handed over, not from today.

- **Engineering-only remainder (B+C prep): ~1 week of focused work** (deploy, map IDs once
  supplied, rebuild, device QA, listings prepared) — assuming no new red test surprises.
- **Best case (all A supplied this week, Option 2):** internal/prod backend live in ~3-5 working
  days after keys; Play submission within that week; public listing depends on Google review
  (plan on days to ~2 weeks, not hours). Apple adds TestFlight processing + review on top.
- **Full case (Option 1 incl. Shadowfax contract + Petpooja live mapping for 28 outlets):**
  plan **3-6 weeks from A-complete**, dominated by vendor onboarding/KYC and store reviews,
  not coding. Shadowfax/Petpooja account-manager timelines are the long poles.
- **If A items slip, the date slips 1:1.** Apple org enrollment (D-U-N-S) and Razorpay KYC
  are outside engineering control and are historically the slowest single items.

What I will NOT promise in the meeting: a fixed public-launch date, Shadowfax/Porter live
delivery at launch, or iPhone push on day 1 — until the named owner confirms each.

## 6. Questions to ask in the meeting (leave with names + dates)
1. Who owns Razorpay KYC this week? Petpooja account manager call — when?
2. Apple Developer org account: who is enrolling, D-U-N-S in hand?
3. Grievance Officer name + phone? FSSAI per outlet list? Mailboxes created/monitored? **[superseded 2026-12-18: Grievance Officer name/phone NOT required (owner decision 2026-12-10); mailbox item operational via support@burgonomics.com; FSSAI per outlet still open]**
4. Launch scope: Option 1, 2, or 3 above? Which outlets first?
5. Delivery at launch: Borzo production yes/no? Shadowfax chase yes/no? In-house riders staffed?
6. Confirm support WhatsApp/helpline numbers and reviewer test phone.
7. Confirm payout timing/approvals + franchise bank-detail collection method (secure, not chat).

## 7. Evidence index
- RELEASE_STATUS_2026-12-09.md (verified vs documented blockers), PRODUCTION_LAUNCH_INPUTS.md
  (prod env, webhook URLs, first-admin gate), FIX_STATUS_2026-12-08.md (Dec 10 update, open decisions),
  KEYS_REQUEST_FOR_BURGONOMICS.md (vendor asks), STORE_SUBMISSION_GUIDE.md + client-handover/
  STORE_SUBMISSION_CHECKLIST.md (listing copy, reviewer notes), LEGAL-FACTS-NEEDED.md (M1-M3 + C1).
- Live checks 10 Dec 2026 (dated snapshot; production backend status superseded 2026-12-18): staging /api/health 200; prod /api/health 404 at that date; legal pages contain
  [TO BE SUPPLIED]; AASA = 37-byte placeholder; assetlinks live; tsc PASS x3; staging builds PASS x2.
