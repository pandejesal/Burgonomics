# Android signed artifacts — 17 December 2026

Partner production rebuild (versionCode `3`) from partner HEAD `70f72ea` with the
production web/native config. Signed with the repository release keystore; the
APK signing certificate SHA-256 matches the `assetlinks.json` fingerprint
(`25:C9:63:BC:E4:6F:15:A4:0B:2D:D6:34:88:6F:83:25:BA:D4:34:32:8F:8C:CC:A7:83:68:73:62:8E:C3:CF:D7`).

## Partner app — production build

- `burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.aab`
  - SHA-256: `d13490d6138285e0cb3ee0dfc3e60b017668a630658b139bb9f57661cf20905b`
  - Size: 27,955,972 bytes
- `burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.apk`
  - SHA-256: `736481d331bde5656dd4a750286d1dabf9c53dbe1cfd554d882b7039fb5ac8d2`
  - Size: 28,403,575 bytes
- Version: `1.0.1` (versionCode `3`), application ID `com.burgonomics.partner`.
- Web/JS config: production (`VITE_APP_ENV=production`,
  `VITE_FIREBASE_PROJECT_ID=burgonomics-prod`).
- Native Firebase config: production `google-services.json` (`burgonomics-prod`).
- Source: partner HEAD `70f72ea`, built through the signed Android release lane.
- Signing certificate SHA-256:
  `25C963BCE46F15A40B2DD634886F8325BAD434328F8CCCA7836873628EC3CFD7`
  (matches the `assetlinks.json` fingerprint in both hosting targets).

## Customer app

No customer artifact was produced in this run; the reviewed customer build
remains the **STAGING TEST ONLY** `2026-12-16` artifact (do NOT upload it to
Play). A production customer AAB still needs the live Razorpay publishable key
and a lane build — see `client-handover/STORE_SUBMISSION_CHECKLIST.md` §1.

## Notes

- Binaries in this folder are gitignored build output; this README is the tracked
  record of what was built and its hashes.
- Play Console upload/submission is still blocked by the open per-outlet FSSAI
  licence requirement (`STORE_SUBMISSION_CHECKLIST.md` §0.2); no store upload was
  performed here.
