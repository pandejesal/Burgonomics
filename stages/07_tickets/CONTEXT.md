# Stage 07: Unified Support Ticketing & 3-Tier Escalator

> **Layer 2 Stage Contract**: Unified support ticketing for customer issues, 3-tier escalation (Branch Manager -> Brand Owner / Central Support -> Developer Team), 60-minute inactivity reminders, Razorpay auto-refund actions, and developer diagnostics.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/ticketing.md`
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Layer 3 (Reference)**: `../../_config/design_system.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../06_customers/output/stage_summary.md`

---

## 2. Process
1. Build Support Ticketing queue in Partner App with the status lanes the backend actually writes: `open`, `in_progress` and `escalated` (the active queue) plus `resolved` and `closed` (terminal). `under_review` is not a status: no server writer emits it.
2. Implement **3-Tier Escalator** (`assignedTo.tier` = `branch` -> `brand_support` -> `developer_team`):
   - Tier 1 (Branch Manager, `branch`): Instant full/partial refund or compensation coupon code.
   - Tier 2 (Brand Owner & Support, `brand_support`): Goodwill vouchers and corporate mediation.
   - Tier 3 (Developer Team, `developer_team`): Captures `dev_error_snapshots` (payloads, stack traces, Razorpay/Petpooja IDs).
3. Connect 60-minute inactivity reminder cron (`functions/src/modules/tickets/ticketReminder.scheduler.ts`) pushing alerts to branch managers if tickets remain unattended.
4. Display photo attachments, linked order summary, and real-time resolution logs.

---

## 3. Outputs
- `burgonomics-partner/src/features/tickets/components/TicketQueueTable.tsx`
- `burgonomics-partner/src/features/tickets/components/TicketResolutionModal.tsx`
- `burgonomics-partner/src/features/tickets/components/EscalationTierBadge.tsx`
- `functions/src/modules/tickets/tickets.service.ts` (create / message / resolve / escalate)
- `functions/src/modules/tickets/ticketReminder.scheduler.ts` (inactivity escalation)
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
- Assert that tickets flow smoothly through all three escalation tiers.
- Confirm auto-refund actions call `autoRefund` Cloud Function with correct idempotency.
