# Stage 04: Partner Operational Dashboard

> **Layer 2 Stage Contract**: Executive metrics, branch performance cards, live KOT stream widgets, looping audio alarms, open ticket alerts, and quick actions.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../_config/design_system.md`
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Layer 3 (Reference)**: `../../references/push_notifications.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../03_auth_roles/output/stage_summary.md`

---

## 2. Process
1. Build executive stat cards (Total Gross Revenue, Net Branch Revenue, Active Orders, SLA Breaches, Average Prep Time).
2. Create role-adaptive views:
   - **Brand Owner**: Aggregated multi-city performance + branch comparison list + the
     month-end settlement statement view (`settlement_payments` ledger). The Razorpay
     Route royalty split is retired (2026-11-30): there is no live royalty-split rail, the
     ledger records a manual bank payout and moves no money.
   - **Branch Manager**: Single branch real-time order queue + pending alerts + manual
     rider assignment (`POST /orders/manualDispatch`; dispatch runs through
     Borzo/Shadowfax/in-house, and the old "Book Porter Rider" action is retired with
     Porter).
   - **Kitchen Staff**: Fullscreen live KOT prep cards with state advance buttons.
3. Integrate live order counter badges, looping loud audio alarms (`new_order.wav` on `branch_<id>_orders`), and ticket inactivity indicators.
4. Style strictly according to 60-30-10 Dark Mode tokens (`#0A0A0A` canvas, `#1A1A1A` cards, `#0E4825` green, `#4ADE80` WCAG AAA text).

---

## 3. Outputs
- `src/features/dashboard/components/StatCards.tsx`
- `src/features/dashboard/components/LiveOrderStream.tsx`
- `src/features/dashboard/components/BranchOverview.tsx`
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
- Assert no hardcoded color tokens; verify contrast compliance.
- Confirm dashboard renders cleanly across desktop and mobile viewports.
