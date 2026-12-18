# Stage 03: Authentication & Role-Based Access Control

> **Layer 2 Stage Contract**: Firebase Authentication, Phone OTP, Role Claims, Auth Guards, Guest Browsing policy, and Role Context.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Layer 3 (Reference)**: `../../references/firestore_schema.md`
- **Layer 3 (Reference)**: `../../_config/coding_standards.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Authoritative UI/UX Spec**: `../../references/ui_ux_spec.md`
- **Layer 4 (Working)**: `../02_firebase_firestore/output/stage_summary.md`

---

## 2. Process
1. Implement Firebase Auth state observer and token listener.
2. Support dual sign-in paradigms:
   - **Customer App**: Frictionless guest browsing across Home & Menu; Phone SMS OTP login triggered seamlessly at Checkout / Profile.
   - **Partner App**: Firebase Auth custom claims use the canonical role values `brand_owner`, `developer`, `regional_manager`, `support`, `branch_owner` and `branch_staff` (`driver` identifies dispatch riders in `users/{uid}`, and `customer` is the Customer App self role). Persona labels map to claims — "Branch Manager" is a UI label for `branch_owner`, "Kitchen Staff" for `branch_staff`, "Support Agent" for `support`; those aliases are display text only and are never stored as claim values.
3. Build route protection guards (`ProtectedRoute.tsx`, `RoleGuard.tsx`) filtering views based on user roles and branch scoping.
4. Implement `setUserCustomClaims` in `functions/src/modules/auth/claimsManager.ts` for administrative staff management.

---

## 3. Outputs
- `src/core/auth/AuthContext.tsx`
- `src/core/auth/ProtectedRoute.tsx`
- `src/features/auth/components/PhoneOtpModal.tsx`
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
- Assert route guards redirect unauthorized roles cleanly.
- Verify role permissions map strictly to `references/rbac.md`.
