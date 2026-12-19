# Android signed artifacts — rebuilt 19 December 2026

Partner production rebuild (versionCode `3`) from partner HEAD `3955077` with the
production web/native config, rebuilt on **19 December 2026**. The folder label
`2026-12-17` is historical: this folder is reused across waves and versionCode `3`
has been rebuilt repeatedly, so the folder date is not the build date — the
SHA-256 hashes below identify the binaries. Partner `3955077` was committed on
2026-12-19, so a 17 December build date
would predate its own source commit.

Signed with the repository release keystore; the
APK signing certificate SHA-256 matches the `assetlinks.json` fingerprint
(`25:C9:63:BC:E4:6F:15:A4:0B:2D:D6:34:88:6F:83:25:BA:D4:34:32:8F:8C:CC:A7:83:68:73:62:8E:C3:CF:D7`).

## Partner app — production build

- `burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.aab`
  - SHA-256: `fbf3c41ce34506c39c4cb26857ec474583f839684b165d870b0c82d48577c239`
  - Size: 27,962,366 bytes
- `burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.apk`
  - SHA-256: `f99c7461fb3f137f03f60cc585cd8375f6e0777df39b108b9502dadddc5c8d99`
  - Size: 28,409,987 bytes
- Version: `1.0.1` (versionCode `3`), application ID `com.burgonomics.partner`.
- Web/JS config: production (`VITE_APP_ENV=production`,
  `VITE_FIREBASE_PROJECT_ID=burgonomics-prod`).
- Native Firebase config: production `google-services.json` (`burgonomics-prod`).
- Source/provenance: partner HEAD `3955077` on a clean checkout, built **locally**
  (not through the CI `android-release-aab.yml` lane) with the repository release
  keystore and the production env via `gradle bundleRelease` / `assembleRelease`.
  The committed `version.properties` was `VERSION_CODE=3`, so the artifacts are
  code `3`; the CI lane bumps the committed version (`scripts/bump-release-version.mjs`,
  committed + 1) and would have produced code `4`.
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
