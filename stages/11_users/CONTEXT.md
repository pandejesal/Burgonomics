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
```bash
npx tsc --noEmit && npx vitest run
```
- Verify that role assignments sync correctly with Firebase custom claims and Firestore security rules.
