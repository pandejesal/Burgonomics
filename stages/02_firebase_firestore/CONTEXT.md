# Stage 02: Firebase & Firestore Data Layer

> **Layer 2 Stage Contract**: Firestore initialization, typed collections, security rules, indexes, and database service wrappers.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/firestore_schema.md`
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Layer 3 (Reference)**: `../../_config/coding_standards.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../01_project_setup/output/stage_summary.md`

---

## 2. Process
1. Configure Firebase client SDK instance in both client apps and Admin SDK in `/functions`.
2. Define TypeScript interfaces for all Firestore entities (`Branch`, `Product`, `UserProfile`, `Order`, `SupportTicket`, `FranchiseLead`, `Coupon`, `DevErrorSnapshot`).
3. Implement strongly typed CRUD and realtime subscription services.
4. Write and validate `firestore.rules` enforcing role-based isolation (Brand Owner, Branch Manager, Kitchen Staff, Support, Developer, Customer).
5. Generate `firestore.indexes.json` for compound queries (e.g. `branchId + status + createdAt`).

---

## 3. Outputs
- `src/core/firebase/config.ts`
- `src/types/firestore.ts`
- `firestore.rules`
- `firestore.indexes.json`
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
- Validate that all Firestore interfaces export without type conflicts.
- Ensure `firestore.rules` syntax passes Firebase CLI validation.
