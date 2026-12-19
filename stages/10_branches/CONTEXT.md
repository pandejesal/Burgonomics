# Stage 10: Dynamic Branch Provisioning, Franchise Leads & Upcoming Branches

> **Layer 2 Stage Contract**: Branch creation wizard, Brand Royalty %, Upcoming branch lifecycle (`active` | `upcoming` | `paused`), the canonical `branch_secrets/{branchId}` Petpooja outlet binding, FCM topic subscriptions, and Franchise Lead tracking. Razorpay Route linked accounts are retired (2026-11-30): there is no linked-account field or split rail, and franchise payouts are month-end settlement statements.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/firestore_schema.md`
- **Layer 3 (Reference)**: `../../references/push_notifications.md`
- **Layer 3 (Reference)**: `../../references/scaling_architecture.md`
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../09_analytics/output/stage_summary.md`

---

## 2. Process
1. Build Branch Management directory (visible to Brand Owner).
2. Create "Add New Branch" modal wizard with Brand Owner authorization guard (`isBrandOwner()`):
   - Branch Name, City, Address, Phone, Geocoordinates, Operating Hours.
   - **Royalty & Payments Config**: Brand Royalty % (e.g. `8.0%`). The Razorpay Route
     linked Account ID (`razorpayAccountId`) is retired — do not collect or write it;
     royalty is settled by the month-end statement flow (`POST /settlements/generate`,
     `settlement_payments`) from a manual bank transfer.
   - **Branch Status Selector**: `active` | `upcoming` | `paused`.
   - **Expected Opening Date**: e.g. `2026-09-15` (for `upcoming` status).
   - **Logistics Feature Toggle (Historical)**: `features.porterEnabled` (retained for schema compatibility only; the Porter dispatch path is retired and live routing runs through Borzo/Shadowfax/in-house).
   - **Petpooja POS Credentials**: the canonical binding is `branch_secrets/{branchId}`
     (`petpoojaStoreId` + `petpoojaRestId`), brand-role write only. The legacy
     `branches.petpooja` credential map (`appKey`, `appSecret`, `accessToken`, `restId`)
     is not a current build instruction: production runs `BRANCH_SECRETS_STRICT=true`,
     which suppresses that read. Backfill with `npm run backfill:branch-secrets`.
3. Implement Customer App "Notify Me" flow for upcoming branches through the in-app notification center; never subscribe to `upcoming_{branchId}` (not an allowed FCM topic).
4. Build **Franchise Leads Pipeline** in Partner POS for Brand Owners to review customer franchise inquiries.

---

## 3. Outputs
- `src/features/branches/components/BranchCard.tsx`
- `src/features/branches/components/AddBranchModal.tsx`
- `src/features/branches/components/FranchiseLeadPipeline.tsx`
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
- Assert that only `brand_owner` can create or modify branches and royalty percentages.
- Verify any FCM topic the flow uses is in the server allowlist (`branch_<id>_orders`, `branch_<id>_tickets`, `regional_managers`, `superadmins`, `tickets_escalated`); `upcoming_*` is not an allowed topic.
