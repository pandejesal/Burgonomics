# Burgonomics — single source of truth: release status (2026-12-09)

> **Dated snapshot (2026-12-09) — superseded where it conflicts with current evidence.**
> Current truth: both iOS privacy manifests exist (Customer 11 / Partner 8 declared types);
> the committed legal source carries zero `[TO BE SUPPLIED]` marks, but the LIVE legal pages
> still serve the pre-2026-12-19 stale build as of 2026-12-20 (a redeploy is pending owner
> `APPLE_TEAM_ID` + live Razorpay key/deploy credentials); production has 1 test
> phone number configured (2026-12-17), the mailbox item is operational (temporary
> `support@burgonomics.com`, owner decision 2026-12-16), and a named Grievance
> Officer/phone is NOT required (owner decision 2026-12-10). See
> `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0 and `STORE_SUBMISSION_GUIDE.md` §2/§4.
> Lines below carrying `[superseded ...]` state the older asks; per-outlet FSSAI remains open.

Labels: **[VERIFIED]** = checked with a live/read-only action today. **[DOCUMENTED]** = stated in repo docs, not re-verified today. **[UNVERIFIED]** = claimed somewhere but no test behind it.

## 1. What was actually tested (all on staging / emulator / TEST mode)

| Item | Result | Scope / caveat |
|---|---|---|
| Android 29 Nov customer APK | Installs, boots, store list + menu load, no crash in logcat | Android 14 **emulator**, not a physical phone; build predates the 8 Dec fixes |
| Android 29 Nov partner APK | Installs, boots to Operator Auth login, no crash | Same caveats |
| OTP auth | A test number + fixed code (values intentionally not reproduced in the repo; they belong only in store review notes) established a valid Firebase session | Proven via Identity Toolkit API only. The app's own UI hit a reCAPTCHA timeout in the emulator (Play Services errors), so UI OTP is **not** verified; reviewer test phone number / app UI OTP sign-in on physical Android + iOS remain **blocking** |
| Checkout / payment / order | Razorpay **TEST** payment succeeded, `/payments/verifyPayment` 200, order `ord_1796704265481_ckWuaN` created (₹263), tracking page reached | Staging only; I temporarily widened DEMO store hours for the test and restored them afterwards |
| KOT | **Failed.** No request left the server: `PETPOOJA_ENABLED=false` in deployed staging functions. Order is `pending_retry`; retry worker and vendor QA relay also skipped (503) | Sandbox credentials do exist in `functions/.env`; this is a config gate, not missing keys |

## 2. Hard blockers for any store submission

1. **[VERIFIED 2026-12-09; SUPERSEDED 2026-12-18]** Production backend was not fully deployed at that date. `https://asia-south1-burgonomics-prod.cloudfunctions.net/api/health` → 404 platform HTML. Staging `/api/health` → 200. `burgonomics.web.app/api/health` returns SPA HTML with 200 — a false pass. **Current:** the old Petpooja-only `api` is deployed on production; the full API is not (`PRODUCTION_LAUNCH_INPUTS.md`, 2026-12-18).
2. **[VERIFIED 2026-12-09; superseded 2026-12-18] Legal pages are not publishable.** Five `[TO BE SUPPLIED]` marks + banner live on `burgonomics.web.app/legal/{privacy,terms,grievance}` (grievance officer name/phone, per-outlet FSSAI). Store submission must wait. **[superseded 2026-12-18: the five marks were removed from the committed source; per-outlet FSSAI remains the one open release-blocking owner item, and a named Grievance Officer/phone is NOT required (owner decision 2026-12-10) — see `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0. The LIVE pages still served the pre-2026-12-19 bundle with those marks when re-checked 2026-12-20, so the redeploy is still pending owner `APPLE_TEAM_ID` + live Razorpay key/deploy credentials.]**
3. **[VERIFIED] No signed iOS distribution build exists.** 0 runs of `ios-distribution.yml` in either repo. Available IPAs are unsigned, staging-configured, free-signed 7-day test builds with no push.
4. **[VERIFIED] Universal links are broken.** AASA is a 37-byte placeholder or missing/SPA HTML across the declared hosts; `partner.burgonomics.com` does not resolve from this host.
5. **[DOCUMENTED 2026-12-09; re-verify live]** Production admin counts are dated snapshots that conflict (0 `admins` rows on 2026-12-04; 1 brand owner seeded per 2026-12-08) — run a read-only check before seeding. `requireRole` needs a real `admins/{uid}` before functions/rules deploy. **[DOCUMENTED] 0 of 1568 prod products have `petpoojaItemId`**, so no KOT line can be emitted in production until mapped.
6. **[DOCUMENTED] Owner-only inputs still open:** Razorpay live keys/KYC, Petpooja live token + real outlet IDs + numeric item IDs, Apple signing/TestFlight, Google Play access/signing key, Borzo + Shadowfax production tokens/contracts, FSSAI per outlet, franchise bank details.

## 3. Verification gaps / stale claims (why another model disagrees)

- **[VERIFIED] Web E2E is not green at current head.** Only successful `web-e2e.yml` run is at an older commit; no run at current root/customer/partner heads. Functions CI is green at current heads.
- **[VERIFIED] Test counts in docs contradict each other** (703 / 602 / 4460 / etc.). Cite CI run IDs, not doc numbers.
- **[VERIFIED] Upload artifacts are stale.** Checklist names 15 Nov / 11 Oct files; the tested APKs are 29 Nov and still predate the 8 Dec fixes. Signed AABs must be rebuilt from current heads.
- **[VERIFIED] Release docs name the wrong project** (`burgonomics-7faa8` = staging) and enable `SHADOWFAX_CONTRACT_VERIFIED=true` / `BORZO_ENABLED=true` prematurely; checklist webhook URLs use a dead Cloud Run base (404).
- **[DOCUMENTED] Rules/indexes drift (dated 2026-12-09 snapshot; superseded):** the repo had 33 composites and newer rules at that date — do not quote that count. `firestore.indexes.json` is the source of truth for the expected set and `node scripts/verify-firestore-indexes.mjs --project <id>` checks a project's deployed state. Deployed prod state was unknown at that date.
- **[UNVERIFIED] No live Razorpay money/webhook, no live Petpooja KOT/86ing round-trip, no Borzo/Shadowfax booking/callback, no APNs/FCM delivery, no real OTP SMS, no physical-device install, no TestFlight/Play Console review.**

## 4. What to do next (no long timeline)

**Ours (no brand input):** seed first admin; deploy production functions/rules/indexes after preflights; rebuild signed AAB + APK from current heads with production config; re-run web E2E at current head; regenerate legal HTML once facts arrive; fix stale docs/webhook URLs; publish AASA with real TEAM_ID once Apple ID is supplied; enable Petpooja bridge in staging and re-test KOT; TTL/backups/data migrations.

**Brand (the WhatsApp list):** Razorpay live keys/KYC; Petpooja keys/restIDs/item IDs; Apple signing + TestFlight; Play Console + signing key; Borzo + Shadowfax tokens/contracts; FSSAI per outlet. Plus: grievance officer name/phone **[superseded 2026-12-18: NOT required, owner decision 2026-12-10]**, confirmation the support mailboxes are monitored **[operational via support@burgonomics.com, owner decision 2026-12-16]**, official support WhatsApp number, and a real test phone number for store review **[1 production test number configured 2026-12-17; physical-device app UI OTP sign-in still unverified]**.

## 5. Rule for future answers

Nothing is "done" unless it has a run ID, a live HTTP response, a device screenshot, or a production deploy record attached to it. Anything else is a documented claim.
