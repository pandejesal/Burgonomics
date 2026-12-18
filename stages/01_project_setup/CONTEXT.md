# Stage 01: Project Setup & Core Infrastructure

> **Layer 2 Stage Contract**: Tooling, monorepo configurations, environment setup, Capacitor mobile initialization, and Firebase Functions v2 setup.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../_config/architecture_overview.md`
- **Layer 3 (Reference)**: `../../_config/deployment_strategy.md`
- **Layer 3 (Reference)**: `../../_config/coding_standards.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Authoritative UI/UX Spec**: `../../references/ui_ux_spec.md`

---

## 2. Process
1. Initialize/verify Vite + React + TypeScript configuration in both `burgonomics-foundation-core/` and `burgonomics-partner/`.
2. Configure path aliases (`@/*` -> `src/*`) in `tsconfig.json` and `vite.config.ts`.
3. Set up root `/functions` Firebase Cloud Functions v2 package (TypeScript, `firebase-admin`, `firebase-functions/v2`).
4. Set up Capacitor core (`@capacitor/core`, `@capacitor/android`, `@capacitor/ios`, `@capacitor/push-notifications`, `@capacitor/geolocation`, `@capacitor/haptics`) with the shipped, verified app IDs:
   - Customer App: `com.burgonomics`
   - Partner App: `com.burgonomics.partner`

   These are the only identifiers in use: they agree across
   `burgonomics-foundation-core/capacitor.config.ts` (`appId`), Android
   `applicationId` and the iOS `PRODUCT_BUNDLE_IDENTIFIER` (same for the partner
   app). `com.burgonomics.app` and `com.glassdoorsstudio.burgonomics*` are **stale**
   identifiers from older handover material (that is the only place they appear;
   never treat them as the current id). A store identifier is not a cosmetic
   rename, so do not "fix" the native configs to match that prose.

5. Establish environment variable templates (`.env.example`) for Firebase, Razorpay,
   Petpooja, Borzo/Shadowfax and in-house dispatch. Porter is retired (2026-10-22) — its
   variables stay unset and are not part of a new environment template.
6. Configure design token imports linked to `_config/design_system.md`.

---

## 3. Outputs
- `burgonomics-foundation-core/capacitor.config.ts`
- `burgonomics-partner/capacitor.config.ts`
- `functions/package.json` & `functions/tsconfig.json`
- `output/stage_summary.md` -> Stage completion summary and verification record

---

## 4. Verify
Run the gate for every package you touched. The root has no `tsconfig.json` and no
build, so each package owns its commands: one command per line, never joined with
`&&` (PowerShell 5.1 cannot chain them) — stop on the first non-zero exit.
```bash
# Root: credential-free guard suites only
npm test
npm test --prefix shared
# Firebase Cloud Functions backend
npm test --prefix functions
npm run build --prefix functions
# Customer app (sibling checkout): local gate is the staging build + boot budget, not a production build
npm test --prefix burgonomics-foundation-core
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core
# Partner app (sibling checkout): the full web-job gate + boot budget; native/release
# node tests and Python guards are listed in burgonomics-partner/AGENTS.md (run from that directory)
npm run typecheck --prefix burgonomics-partner
npm run typecheck:config --prefix burgonomics-partner
npm run typecheck:test-harness --prefix burgonomics-partner
npm run typecheck:new-tests --prefix burgonomics-partner
npm run lint --prefix burgonomics-partner
npm test --prefix burgonomics-partner
npm run build:staging --prefix burgonomics-partner
npm run check:budget --prefix burgonomics-partner
```
- Assert zero TypeScript compiler errors in the packages you touched.
- Assert a successful staging bundle for the app lane that changed
  (`dist/mobile` for the customer app, `dist` for the partner app); a
  production build is fail-closed and belongs to the release lanes, not a gate.
