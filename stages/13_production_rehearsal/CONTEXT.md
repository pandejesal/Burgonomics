# Stage 13: Staging & Production Rehearsal Contract

> [!WARNING]
> **Historical rehearsal record — run 2026-10-23 (commit `85cb6e0`).** The branch names, commit SHAs and
> test counts below describe the rehearsal-day checkout only. They are not current, are not verifiable
> from today's tree, and must not be read as a live readiness claim. Current gate evidence is whatever CI
> reports (`.github/workflows/functions-ci.yml`, `root-guards.yml`, and each app repo's CI).

## Purpose & Scope
Final dry-run verification, environment validation, and operational sign-off before production cutover. Stage 13 local preparation may proceed; entrance to staging execution and live production deployment is STRICTLY BLOCKED.

## Strict Operational Boundaries
- **No Deployment / Push**: Remote git, Firebase hosting/functions deploy, and vendor writes are strictly prohibited.
- **No Live Mutation**: Live payments, live rider allocations, real customer notifications, and PII exports are blocked.
- **Remote State Unknown**: Remote Firebase, Secret Manager, third-party portals, and mobile device states are unknown until explicitly evidenced; absence cannot be inferred locally.
- **Role Isolation**: Documentation draft only. Applied exclusively after backend author, reviewer, and final verification gates pass.

## Branch & Base Alignment (at rehearsal time, 2026-10-23)
- Worktree branch at rehearsal: `production-readiness-20261023` (historical name; not a current branch).
- Base commits recorded at rehearsal: `31e82c3` + backend commit `4029dee` — unverifiable from this
  checkout and kept only so the rehearsal record is complete.

## Verified Verification Gates & Commands

> The command blocks below are the rehearsal-day record (2026-10-23), not a
> current gate. The current package gate is the Verify template in
> `stages/05_orders/CONTEXT.md`: production builds are fail-closed, so a gate
> uses the staging build + boot budget, never `build:mobile`/`build` in
> production mode.

Execute sequentially in Windows PowerShell 5.1 (no `&&` chaining; stop on error):

1. **Backend Service Gate (`functions/`)**:
   ```powershell
   Set-Location functions
   npx tsc --noEmit
   npx vitest run
   npm run build
   Set-Location ..
   ```
   *Gate Status: PASSED at rehearsal (2026-10-23). Counts are CI-owned now — run `npm test --prefix functions` and `npm run build --prefix functions`, or read `.github/workflows/functions-ci.yml`; do not restate a number here.*

2. **Customer App Baseline Gate (`burgonomics-foundation-core/`)**:
   ```powershell
   Set-Location burgonomics-foundation-core
   npx tsc --noEmit
   npm test
   npm run build:mobile
   Set-Location ..
   ```
   *Gate Status: PASSED at rehearsal (2026-10-23). Current test/build counts belong to the customer repo's CI; run `npm test --prefix burgonomics-foundation-core`, then `npm run build:mobile:staging --prefix burgonomics-foundation-core` and `npm run test:budget:mobile --prefix burgonomics-foundation-core`.*

3. **Partner App Baseline Gate (`burgonomics-partner/`)**:
   ```powershell
   Set-Location burgonomics-partner
   npm run typecheck
   npm test -- --maxWorkers=2
   npm run build
   Set-Location ..
   ```
   *Gate Status: PASSED at rehearsal (2026-10-23). Current test/build counts belong to the partner repo's CI; run the full partner gate from the repository root (`npm run typecheck --prefix burgonomics-partner` through `npm test --prefix burgonomics-partner`, then `npm run build:staging --prefix burgonomics-partner` and `npm run check:budget --prefix burgonomics-partner`; native node tests and Python guards are in `burgonomics-partner/AGENTS.md`).*

4. **Mobile Hosting & Security Validator (`scripts/validate-mobile-hosting.test.cjs`)**:
   ```powershell
   node --test scripts/validate-mobile-hosting.test.cjs
   ```
   *Status: PASSED at rehearsal (2026-10-23). The unit suite is re-run by `npm test` at the root; assembled-fixture results are not a standing claim.*

## Exit Criteria for Staging Entrance
1. Zero TypeScript diagnostics and clean Vitest run across all repositories.
2. Verified fail-closed error screens on physical Android device (Samsung SM-S921B).
3. Explicit production credential provisioning evidenced in target environment.
