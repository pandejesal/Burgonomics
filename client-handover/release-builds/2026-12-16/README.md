> [!WARNING]
> **SUPERSEDED** by `client-handover/release-builds/2026-12-17/README.md` (partner code3, rebuilt 2026-12-20). Do NOT upload the code2 partner AAB/APK from this folder; this folder is the historical record only.

# Android signed artifacts — 16 December 2026

All builds are signed with the repository release keystores and their APK signing
certificate SHA-256 matches the corresponding `assetlinks.json` fingerprint.

## Partner app — production build

- `burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code2.aab`
  - SHA-256: `c79ee19239a6323a03772f01532938210f764cecaf86ea74c7c70df4b3095105`
- `burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code2.apk`
  - SHA-256: `c14b61543af948024ccc3e9658bbda32b9d9c8ee846656c6b9bc69b8bd9a0ced`
- Version: `1.0.1` (versionCode `2`), application ID `com.burgonomics.partner`.
- Web/JS config: production (`VITE_APP_ENV=production`,
  `VITE_FIREBASE_PROJECT_ID=burgonomics-prod`).
- Native Firebase config: production `google-services.json` (`burgonomics-prod`).
- Note: Play Console upload/submission is still blocked by the open per-outlet
  FSSAI licence requirement in the legal release checklist; no store upload was
  performed here.

## Customer app — STAGING TEST ONLY (do not upload to Play)

- `burgonomics-customer-ANDROID-STAGING-TEST-v1.0.1-code2.aab`
  - SHA-256: `eec73cc28ca173a96140fe031419c52764a4ba43d24b26413755933719eb2a30`
- `burgonomics-customer-ANDROID-STAGING-TEST-v1.0.1-code2.apk`
  - SHA-256: `caaee4844fb8496cba2f60486c6b897bc2d91c0bfa1f272722944862332b1cc3`
- Version: `1.0.1` (versionCode `2`), application ID `com.burgonomics`.
- Web/JS config: **staging** (`VITE_APP_ENV=staging`, project `burgonomics-7faa8`,
  Razorpay test key), native Firebase config matches the staging project.
- Why staging: the production customer build fails closed because no live
  `VITE_RAZORPAY_KEY_ID` is available on this machine (the local production env
  has it blank, and the production Functions env also has no Razorpay key yet).
  Provide/configure the live Razorpay publishable key in the production secret
  store, then build through the signed Android release lane for a production
  Customer AAB. Do not upload this staging AAB/APK to Google Play.

## iOS

No iOS archive can be built on this Windows host (no macOS/Xcode). Production
`GoogleService-Info.plist` files were downloaded from Firebase for both bundle
IDs (`com.burgonomics`, `com.burgonomics.partner`), the SPM Firebase pin was
normalized, and `configure-ios-firebase.mjs` passes for both apps. A Mac/CI
runner with the signing certificate/profile and `APPLE_TEAM_ID` is still
required to archive and upload.

Cloud macOS setup (2026-12-17; `MOBILE_PRODUCTION_ENV` placement corrected
2026-12-19): the app repos contain manual `ios-distribution.yml` (signed
archive/TestFlight) and credential-free `ios-unsigned-ipa.yml` lanes on GitHub
Actions `macos-26`. `MOBILE_PRODUCTION_ENV` placement: the root Android signed lane
(`.github/workflows/android-release-aab.yml`) uses the root `android-release-customer` /
`android-release-partner` environments; the partner repo itself stores no such secret;
the iOS lanes depend on their own repo/environment secrets.
`GOOGLE_SERVICE_INFO_PLIST_BASE64`,
`GOOGLE_SERVICES_JSON_BASE64` and `RELEASE_CERT_SHA256` secrets were populated
for both app repos, and the unsigned cloud-macOS workflow succeeded for both
apps (built from the then-current GitHub main). The 2026-12-17 note that the
latest local app changes still needed pushing is historical: as of 2026-12-20
both app repos are at clean, pushed HEADs and no app-code push is outstanding.
Signed iOS builds still require Apple Developer Program
secrets (`APPLE_TEAM_ID`, `ASC_API_KEY_BASE64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`,
`IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64`) and
`IOS_DISTRIBUTION_ENABLED=true` on the repository; those gate the signed
`ios-distribution` lane, not a push.
