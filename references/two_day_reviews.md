# Two-day review log

## Review cycle 2

**Scope:** Root `26dd968f` (B4) plus working-tree B5; Partner `ef3102b` (B4); Customer `a1e6f111` (B3); traced B1/B2 diffs and current `promise_ledger_2026-12-26.md`. **No product code was modified.**

**Verdict:** B2 (`/api/error-report`) and B3 (`/auth/phoneChange/*`) appear fail-closed and their tests exercise the claimed branches; no real authz/idempotency defect found there. Real defects remain in the two-day batch: B1 writes leads to a collection/shape the Partner never reads, B5's age gate is bypassable via the documented optional/client-writable DOB, B4 left a contradictory PIN-unlock form, and the ledger's P-66/P-67 rows are now false. **No-new-defects is not asserted.**

### Findings

1. **Medium — Franchise leads are written where the Partner never reads.** `functions/src/modules/franchise/franchiseLeadRoute.ts:14,77` and `burgonomics-foundation-core/src/features/franchise/services/franchiseService.ts:161` submit to `franchise_leads` with `{name, phone, city, message}`, but `burgonomics-partner/src/hooks/useFranchiseLeads.ts:39,141` queries and updates `franchise_inquiries` and expects `{applicantName, email, investmentBudget, commercialSpace, notes}` (`:16-21`). Every customer lead is invisible/unmanageable in the Partner UI. **Smallest fix:** point `useFranchiseLeads` read/update at `franchise_leads`, map `name`/`message` to the displayed lead fields, and add a route→hook shape contract test (then mark P-66 `PARTIAL`).

2. **Medium — Age gate is trivially bypassed (acknowledged P-74 residual, still real).** `functions/src/modules/auth/ageGate.ts:13-14,142` allows absent/null/blank DOB, while `firestore.rules:505` keeps `dateOfBirth` client-writable on `customers/{uid}` and `:623` does not lock it on `users/{uid}`. A minor can clear/omit DOB from their own profile and order/pay. **Smallest fix:** make `dateOfBirth` server-owned (remove from `customerClientWritableKeys`; add to the `users` update denylist) and require a verified DOB before order/payment creation (owner policy decision required).

3. **Low — Locked terminal copy contradicts the live PIN form.** `burgonomics-partner/src/core/auth/ProtectedRoute.tsx:66` says “PIN unlock is disabled”, yet `:70-97` still renders an enabled 4-digit PIN input and “Unlock Terminal” button that always fails closed (`AuthContext.tsx:50-71`); `lockSession` has 0 callers so the path is currently dead. B4 tests only check `UsersPage`/`StaffMemberTable`, not this screen. **Smallest fix:** delete the PIN form/handler/state (keep only Sign out) and add a render test if the lock screen remains.

4. **Low — Promise ledger rows P-66/P-67 are stale/misleading.** `references/promise_ledger_2026-12-26.md:111` still says P-66 is `MISSING` with “Zero customer-app form and zero `/franchise` HTTP endpoint exist”, despite `FranchiseLeadForm.tsx`, `franchiseLeadRoute.ts:45`, and mount at `functions/src/index.ts:4577`; `:112` still says P-67 is `MISSING` with “no deployed route exists”, despite `errorReportRoute.ts:258`, mount at `index.ts:4585`, and hosting rewrites. Counts at `:13-14` (`PARTIAL 25 / MISSING 6`) are therefore wrong. **Smallest fix:** mark both `PARTIAL` (code/tests landed, live deploy/integration pending), correct their evidence text, and update counts to `PARTIAL 27 / MISSING 4`.

### MCP second-opinion attempts (cited verbatim)

- **aistudio MCP** (requested for the riskiest B3 phone-change diff): status returned `"browse relay/browser is not connected"`; `ask` failed with `"Command failed: ...browse.exe navigate https://aistudio.google.com/ --group=OpenCode Google Bridge --keepOpen --waitUntil=settle"`. No review content returned.
- **gemini MCP** (requested for one-paragraph sanity check of the above conclusions): status returned desktop `"Gemini desktop app is not running"`, fallback `relayConnected: false`; launch/ask failed with `"This command cannot be run due to the error: The system cannot find the file specified."`; web fallback failed on the same `browse.exe navigate https://gemini.google.com/app` command. No review content returned.
