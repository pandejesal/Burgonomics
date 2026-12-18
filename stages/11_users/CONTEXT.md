# Stage 11: User & Staff Administration

> **Layer 2 Stage Contract**: Staff directory, role assignments (Brand Owner, Branch Owner, Branch Staff, Support, Regional Manager, Developer), branch access mapping, Firebase custom claims, and audit logging.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Layer 3 (Reference)**: `../../_config/coding_standards.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../10_branches/output/stage_summary.md`

---

## 2. Process
1. Build Staff User Directory table (filtered for Brand Owners).
2. Create "Invite Staff / Add User" modal:
   - Full Name, Email, Phone
   - Role selection dropdown using canonical claim values (`brand_owner`, `branch_owner`, `branch_staff`, `support`, `regional_manager`, `developer`; the full `users/{uid}.role` union also carries `driver` and `customer`); persona labels such as "Branch Manager", "Kitchen Staff" and "Support Agent" are display text only, never claim values
   - Branch mapping (Select assigned branch)
3. Call `setUserCustomClaims` (`functions/src/modules/auth/claimsManager.ts`) to update Firebase Auth tokens with custom claims.
4. Implement deactivate user / revoke access controls with audit logs.

---

## 3. Outputs
- `src/features/users/components/UserList.tsx`
- `src/features/users/components/AddUserModal.tsx`
- `functions/src/modules/auth/claimsManager.ts`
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
- Verify that role assignments sync correctly with Firebase custom claims and Firestore security rules.
