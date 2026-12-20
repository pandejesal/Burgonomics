# Android APK handover — historical 29 Nov 2026 test build

> **HISTORICAL / SUPERSEDED — do not send these files as the current build.**
> This page records the 29 November 2026 emulator test run only. The current
> partner production artifact is
> `client-handover/release-builds/2026-12-17/burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.aab`
> (and its `.apk`), **rebuilt 20 December 2026** (the `2026-12-17/` folder label
> is historical; versionCode 3 is reused and the SHA-256 identifies the binary).
> There is still **no production
> customer build**: the newest customer artifact is the 2026-12-16
> `STAGING TEST ONLY` build in `release-builds/2026-12-16/`, which must NOT be
> uploaded to Google Play. See `STORE_SUBMISSION_CHECKLIST.md` for the current
> upload path and `release-builds/2026-12-17/README.md` for the hashes.

## Superseded test artifacts (29 Nov 2026, Android 14 emulator)

| App | File | SHA-256 |
|---|---|---|
| Customer | `client-handover/release-builds/burgonomics-customer-release-TESTED-20261129.apk` | `E73825600B0FFBA556F0083EC8EE8EE927165D117DE91D37FDFC7D6E66AE496F` |
| Partner (POS/KDS) | `client-handover/release-builds/burgonomics-partner-release-TESTED-20261129.apk` | `1D71E42CDE60F12B6DE0CFDCA64A89E7E4D5FB793A325CC203B0A47F8ECA9B3C` |

Do NOT send the files named `burgonomics-*-release.apk` (15 Nov build) — they are stale. See test results below.

## Test results (Android 14 emulator, 1080x2400)

**Stale 15 Nov build** (`burgonomics-customer-release.apk`):
- Installs and boots, both APKs are correctly signed by the Burgonomics key.
- Customer store screen shows **NO STORES FOUND**.
- Bundled config points at staging project `burgonomics-7faa8` with placeholder API base `https://api.dev.burgonomics.example`.

**Tested 29 Nov build** (files above):
- Customer: installs, boots, location prompt works; with location set to Ahmedabad the store list loads (DEMO, Navrangpura, Nehrunagar); selecting a store loads banners and menu categories with images. No crash/FATAL in logcat.
- Partner: installs, boots to the Operator Authentication login screen (RBAC V2.4). No crash/FATAL in logcat.
- Both `apksigner verify` pass, signed by `CN=Burgonomics, O=Burgonomics, L=Ahmedabad, ST=Gujarat, C=IN`.
- Screenshots: `client-handover/screens/apk-test-*.png` (local-only, not tracked in git; unverified old captures — see `client-handover/screens/README.md`).
- Not tested: OTP login, checkout/payment, order placement, KOT — these need live credentials.

## Historical message that was sent with the 29 Nov APK

> Kept for the record only. Do not resend: today's partner build is the
> `code3` production artifact (rebuilt 2026-12-20; `2026-12-17/` folder label
> historical), and the customer app has no
> production build yet (only the 2026-12-16 staging test build, which must not
> be uploaded).

```
Burgonomics test Android build (historical, 29 Nov 2026) 👇

File: burgonomics-customer-release-TESTED-20261129.apk

Install: download the APK, allow "Install unknown apps", install, then log in with your own test number.

Please check and report back:
• Install opens without crash
• OTP login works
• Store list and menu load
• Cart → checkout → order confirmation
• Order tracking screen
• Any crash / blank screen — screenshot it

Partner/POS APK is attached separately if you are testing the kitchen side.
```
