# Android APK handover — send to the Burgonomics tester

## Send THIS file (tested on an Android 14 emulator)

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
- Screenshots: `client-handover/screens/apk-test-*.png`.
- Not tested: OTP login, checkout/payment, order placement, KOT — these need live credentials.

## Message to send with the APK

```
Burgonomics final Android build for your phone 👇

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
