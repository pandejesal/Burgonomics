# Stage 09: Revenue Analytics & Operational Reporting

> **Layer 2 Stage Contract**: Sales trends, top-selling items velocity, peak order hours,
> month-end settlement statements (`settlement_payments`) with delivery-provider margin
> tracking, and 3-way fulfillment breakdowns. The Razorpay Route royalty-split ledger
> (retired 2026-11-30) and Porter (retired 2026-10-22) are not current reporting sources.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../_config/design_system.md`
- **Layer 3 (Reference)**: `../../references/firestore_schema.md`
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../08_menu/output/stage_summary.md`

---

## 2. Process
1. Build comprehensive Analytics Dashboard with date range selectors (Today, 7D, 30D, Custom).
2. Implement visual analytics components:
   - Revenue & Order Volume chart over time
   - Top Selling Items velocity ranking
   - 3-Way Fulfillment breakdown (Delivery vs Takeaway vs Dine-In)
   - Settlement statement reconciliation (month-end `settlement_payments` ledger:
     brand royalty retained vs net branch revenue transferred, recorded from a manual
     bank transfer — not a Route split, which is retired)
   - Delivery-provider margin reconciliation (Borzo/Shadowfax/in-house courier cost vs
     customer delivery fee; Porter margin tracking is retired)
3. Ensure Brand Owners can compare metrics across all 16+ branches side-by-side with progressive loading skeletons.

---

## 3. Outputs
- `src/features/analytics/components/RevenueChart.tsx`
- `src/features/analytics/components/TopItems.tsx`
- `src/features/analytics/components/RoyaltyLedger.tsx`
- `output/stage_summary.md` -> Stage verification summary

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
- Assert chart components follow the 60-30-10 palette tokens and render smoothly without layout shifts.
