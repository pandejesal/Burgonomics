# Stage 06: Customer Relationship Management (CRM) & Retired Loyalty History

> **Layer 2 Stage Contract**: Customer profiles, lifetime value (LTV) metrics, saved
> address books, and ticket history. The Grill Coins loyalty programme is retired
> (2026-11-20) and is not part of the shipped surface, so no loyalty balance, earn
> promise or redemption control belongs in this stage (see the launch overlay in §6).

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/firestore_schema.md`
- **Layer 3 (Reference)**: `../../_config/design_system.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Authoritative UI/UX Spec**: `../../references/ui_ux_spec.md`
- **Layer 4 (Working)**: `../05_orders/output/stage_summary.md`

---

## 2. Process
1. Build Customer directory table with search, phone lookup, and order frequency sorting.
2. Build Customer 360 profile view displaying:
   - Order history timeline across all 16+ branches
   - Total spend and Average Order Value (AOV)
   - The retired Grill Coins balance: read-only history at most, never a current
     earn/redeem control (loyalty is retired; see §6)
   - Associated delivery addresses
   - Support ticket interaction history
3. Implement export to CSV functionality for marketing campaigns.

---

## 3. Outputs
- `src/features/customers/components/CustomerList.tsx`
- `src/features/customers/components/CustomerProfileModal.tsx`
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
- Verify customer search filter performance and responsive table rendering.

## 6. Launch overlay - 2026-10-28 (loyalty retired 2026-11-20)

Read this before executing the historical Process above. The launch decision set is recorded in
[launch-plan D31-D33](../../stages/08_menu/output/launch-plan-20261028/01-DECISIONS-AND-OWNERSHIP.md)
and [the Reelo feasibility note](../../stages/08_menu/output/launch-plan-20261028/07-REELO-FEASIBILITY.md).

- The Delivery app ships with **no loyalty balance or redemption UI**: the loyalty
  programme is retired. Do not add or expose a
  Reelo balance, points total, earn promise or redemption control in this release.
- Existing Firebase Grill Coins balances and coin_transactions history are legacy data:
  preserved unchanged. Do not migrate, zero, translate or display them as Reelo points.
- Reelo remains the CRM/marketing system and already receives Petpooja bills. The app must not
  post the same bill again; Petpooja is the single bill producer.
- Hiding UI is not a financial control. New earn/redeem behaviour must be set so a bill cannot
  credit the customer twice; that configuration is still to be confirmed by the owner.
- Customer CSV export and marketing sync are **not** authorised launch operations. Data
  minimisation, consent and retention approval remain outstanding.

This overlay does not rewrite historical Stage 06 verification and does not approve
loyalty code — loyalty is retired, so no stage-06 work may revive it.
