# BURGONOMICS — Role-Based Access Control & Claims (Layer 3 Constraint)

> **Reference Specification**: Role hierarchy, Firebase custom claims, Express auth middleware, and Firestore security rule helpers.

---

## 1. Role Hierarchy & Matrix

```
[ Developer ] ───────── [ Brand Owner ] (Global Super-Admin)
                             │
                      [ Regional Manager ]
                             │
                      [ Support Agent ]
                             │
                      [ Branch Owner / Manager ]
                             │
                      [ Branch Staff / Kitchen ]
                             │
                      [ Delivery Driver ] (reserved)
                             │
                      [ Customer ]
```

---

## 2. Firebase Custom Claims & Scoping

| Role Claim (`role`) | Target Application | Scope | Key Permissions & Capabilities |
|---|---|---|---|
| `brand_owner` | Partner App | Global (All Branches) | Global analytics, edit brand royalty %, manage branches, global combos, claims administration |
| `developer` | Partner App | Global (All Branches) | System diagnostics, error snapshot inspection, developer alert channels, claims administration |
| `regional_manager`| Partner App | Multi-Branch / City | Multi-branch analytics, regional menu synchronization, franchise oversight |
| `support` | Partner App | Global Tickets | Central dispute management, multi-branch customer support, goodwill coupon dispatch |
| `branch_owner` | Partner App | Assigned Branches (`branchIds`) | Live KOT stream, courier dispatch (Borzo / Shadowfax provider booking or the restaurant's own in-house rider via `POST /orders/manualDispatch` [`deliveryStatus: "dispatched"`, `dispatchType: "manual_branch_terminal"` — restaurant-driven delivery, never customer pickup]; the retired Porter adapter refuses bookings unless explicitly re-armed via `PORTER_ENABLED="true"`), branch combo creation, ticket resolution |
| `branch_staff` | Partner App | Assigned Branches (`branchIds`) | Live KOT cooking progression (`preparing` → `food_ready`), 86ing stock toggles, in-house rider assignment (`POST /orders/manualDispatch`) |
| `driver` | Partner App | Assigned deliveries | Canonical role string that is currently **reserved**: no Firestore rules helper or app surface consumes it yet (`staffRoles()` lists only the six operator roles). Intended scope is delivery handover only — assigned deliveries, no branch administration, no money/PII reads. Adding a capability to it requires a rules + server + app change, not just a claim. |
| `customer` | Foundation Core | Self (`uid`) | Place orders, track deliveries, raise tickets, manage addresses (loyalty/Grill Coins retired 2026-11-20; coupons only) |

**Client-read scope is narrower than the capability column.** On primary `orders`, support can read globally and regional managers can read assigned branches only, using `admins/{uid}` role and `branchIds` from the same document. This adds no write permission or other collection grants. Existing self-order, brand and branch arms remain unchanged; ticket and money/PII access is not expanded. A selection or city does not confer order authority.

**Walk-in replay metadata is server-only.** `walkInRequestHash` and `walkInReceipt` bind a retry to the original server-priced result. No client role, including brand/developer and assigned branch operators, may add, replace, remove or patch nested values in either field. Safe notes edits remain permitted; the Admin SDK retains the server write lane.

---

## 3. Server-Side Middleware Enforcement (`functions/src/core/middleware.ts`)

- **`requireAuth`**: Extracts Bearer JWT and executes `auth.verifyIdToken(token, true)` enforcing `checkRevoked: true` on every protected route.
- **`requireRole(allowedRoles)`**: Registry-first (`functions/src/core/middleware.ts`): `admins/{uid}` is the sole role and scope authority. A missing registry row denies (403) unless `ALLOW_LEGACY_CLAIM_ADMIN=true` (default false; a one-time bootstrap that logs every admission as UNVERIFIED token claims) admits a brand or whitelisted token claim. With a row present, its `role` decides (`allowedRoles` or a brand role), an explicit `active === false` mirrors suspension, and the request caller's `role`, `branchIds` and `isBrandAdmin` are overwritten from the registry before any service runs. Every admission passes `isAccountActive(uid)` (one `users/{uid}` read, fail closed; denials return `403 ACCOUNT_SUSPENDED`), and the token itself was verified upstream by `requireAuth` with `verifyIdToken(token, true)` (`checkRevoked: true`). Firestore rules use the same registry-only authority, so passing `requireRole` never implies a direct client write will pass rules. No branch/city scope is checked here beyond the registry-supplied scope — services do that from `caller.branchIds`.
- **`verifyPetpoojaAuth`**: unsigned bearer only — `Authorization: Bearer <token>` or the vendor's `x-petpooja-token` header (Bearer wins when both are present), compared with `timingSafeEqual`. When `PETPOOJA_WEBHOOK_TOKENS` (a `restID`→token map) is configured it is EXCLUSIVE: the payload's restID must map to the presented token and the global `PETPOOJA_WEBHOOK_SECRET` no longer authenticates unmapped/restID-less payloads; the global secret applies only while the map is empty. Unset expected token or a malformed map fails closed (401). No other inbound credential is accepted (no `content_key`/`body.app_key`, no outbound `access_token`/`app_secret`/`app_key`, no HMAC signature — the vendor does not sign callbacks). The one credential-less admission is the documented bare `{"restID"}` Get Store Status read on `/petpooja/webhook` only; it is read-only and marked untrusted.
- **Token Invalidation on Role Change**: `setUserCustomClaims` (`functions/src/modules/auth/claimsManager.ts`) calls `auth.setCustomUserClaims` then best-effort `auth.revokeRefreshTokens(uid)` (L181–188), and mirrors `role`/`branchIds`/`cityIds` into `users/{uid}` (L190–205); it mirrors them into `admins/{uid}` only for staff, and otherwise attempts to delete that admin document (L207–227).

---

## 4. Firestore Security Rules Helpers (`firestore.rules`)

The RBAC helpers live in one block at the top of the file (L20–L139) and are called from `allow` expressions throughout; path-specific helper families (order create masks, announcement bounds, ticket masks, chat authorship) are declared further down next to the collection they guard. Line numbers are against the deployed root `firestore.rules` (2026-12-19); cite helpers by name in prose where the file moves often.

- `isAuthenticated()`: `request.auth != null` (L20–22).
- `isUser(userId)`: `isAuthenticated() && request.auth.uid == userId` (L24–26).
- `getAdminDoc()`: `get(/databases/$(database)/documents/admins/$(request.auth.uid))` — an unconditional doc fetch with no existence guard of its own; every call site (`hasRole` L70, `ownsBranch` L116–119, `chatSenderRoleIsOwn` L1942–1945) guards it with an `exists(...)` check first (L28–30).
- `brandRoles()`: `['brand_owner', 'developer']` (L52–54).
- `staffRoles()`: `['brand_owner', 'developer', 'support', 'regional_manager', 'branch_owner', 'branch_staff']` (L56–58).
- `hasRole(roles)`: `isAuthenticated() && exists(admins/uid) && getAdminDoc().data.role in roles && staffActive()` — the `admins/{uid}` registry is the SOLE role authority in rules. Token claims (`request.auth.token.role`) grant nothing here: the old claim-or-doc fallback was removed (sec/rules-demotion-authority, deployed hash `778f28bd`) because rules cannot see refresh-token revocation, so a demoted operator kept direct client writes for up to ~1h until token refresh. Demotion/suspension now denies immediately at the rules layer. An `admins` doc with no `role` field fails closed (L60–74).
- `isAdmin()`: `hasRole(brandRoles())` — `brand_owner` / `developer` only. It no longer admits `support`, `regional_manager`, `branch_owner` or `branch_staff`; holding only an `admins/{uid}` doc (no matching `role`) does not pass (L83–85).
- `isStaff()`: `hasRole(staffRoles())` — all six operator roles. It has five call sites today: `branches/{branchId}` read (L700), `petpooja_categories` read (L1151), `petpooja_products` read (L1156), `petpooja_offers` read (L1161) and the `app_settings/partner_settings` read (L2072). Announcement writes use a separate `hasRole(['brand_owner', 'developer', 'support'])` helper (`globalAnnouncementWriter`, L1254–1256, called at L1260). Non-brand operators get no staff grant to user profiles (`users/{userId}` read is `isUser(userId) || isAdmin()`, L536–537) or to the money ledgers (`payments` L1531–1534, `refunds` L1536–1541, `payment_discrepancies` L1543–1548, all `isBrandOwner()` read / `false` write); self-profile access remains permitted through `isUser()` (L537).
- `isBrandOwner()`: `isAdmin()` — `brand_owner` / `developer` only, with no separate claim-or-doc test of its own (L94–96).
- `isBranchOwner()`: `hasRole(['branch_owner', 'branch_staff'])` — it does **not** include `isAdmin()`, so a brand owner is not `isBranchOwner()` (L98–100).
- `ownsBranch(branchId)`: `isBrandOwner() || (isBranchOwner() && (admins/{uid}.branchIds contains branchId || admins/{uid}.branchId == branchId))` — brand roles own every branch; a branch role must prove ownership from the REGISTRY row only. The ID-token `branchIds` claim is NEVER consulted: a token minted before a reassignment would carry stale scope, so the registry (`admins/{uid}.branchIds`, with the legacy singular `branchId` accepted on that same row) is the sole branch-scope authority. Both arms are reachable only through registry-backed `hasRole()`, so a demoted caller with no/ineligible `admins` doc is denied before scope is read (L112–122).
- `chatSenderRoleIsOwn()`: compares `request.resource.data.senderRole` against the REGISTRY role (`getAdminDoc().data.role`), never the token claim — a demoted operator posting with their old token role is denied immediately. An account with NO `admins/{uid}` doc may only post as `customer` (L1940–1950, called at L1955).

**Note — rules are not filters.** Regional order queries must constrain `branchId` to assigned values; split larger assignments into `in` chunks of at most 10. Unbounded, mixed-foreign and `store.id`-only queries fail. Missing/scalar/empty assignments deny. Firestore rules cannot generically type-check every member of an unbounded list: the emulator accepts a matching string in a mixed list such as `["a", 42]`. Only matching nonempty string branch IDs grant access; registry writes remain protected and the client resolver is stricter. Regional token claims never substitute for the registry in this new grant; existing independent self and branch/brand grants are unchanged.

## 5. Staff suspension (F06) — `users/{uid}.active` is an authorization input (deployed 2026-11-19)

A role is no longer sufficient on its own: an operator must also be **active**.

- `users/{uid}.active` is the suspension flag. Missing field means **not active** (fail closed); the F06 drawdown therefore requires a one-time inventory/backfill of staff profiles before the gate is enforced (staging: 4 staff profiles had no `active` and were set `true` by the deploy driver's P1, which only writes where the field is absent).
- Firestore: `staffProfile()` / `staffActive()` helpers; `active == true` is the LAST conjunct in `hasRole`, so a stale claim grants nothing and an `admins/{uid}` doc cannot bypass a suspended profile. `regionalOrderRead()` is gated the same way (privileged read). Brand `users/{uid}` update arm now denies `active`, `suspendedAt`, `suspendedBy`, `isDeleted`, `deletedAt` — clients cannot self-reactivate.
- Storage: `privilegedStaffToken()` (claim-only, zero reads) + `staffActive()` via exactly ONE `firestore.get`, combined as `privilegedAndActive() = !privilegedStaffToken() || staffActive()` on create and read. Customer tokens short-circuit before any read. A privileged token with **no** `users/{uid}` doc makes the read evaluate to null and the request is denied — the intended fail-closed path (it logs a rules evaluation error, accepted by the parent as intended behaviour).
- Server: `functions/src/core/middleware.ts` `isAccountActive(uid)` (one read, fail closed) plus a lazy `requireRole` gate on every admission arm; denials return `403 ACCOUNT_SUSPENDED`. `requireAuth` is untouched, so customer routes are unaffected.
- Suspension itself: `POST /auth/suspendStaff` (requireAuth + requireRole brand/developer + strict body, no `actorUid`) runs ONE transaction that re-reads the actor (`admins` role AND `users.active`), denies self-suspension, writes `active` + `suspendedAt`/`suspendedBy` + the `admin_audit_logs` row atomically, and no-ops on repeat; `revokeRefreshTokens` runs after commit and is secondary. `staffInvite` samples existence BEFORE `setUserCustomClaims`, so `active: true` is initialised only on first provision and a re-invite never reactivates.
- Partner client: `useUsers.toggleUserStatus` is server-first — no `updateDoc`/`setDoc` of `active`, no optimistic flip; a refusal reaches the existing error toast.
