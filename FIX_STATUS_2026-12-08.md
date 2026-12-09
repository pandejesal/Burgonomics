# Fix status — updated 2026-12-10

Handoff for the 20-review sweep (`CODE_REVIEW_SWEEP_2026-12-07.md`) plus the
follow-on work: counter-UPI, retention, erasure, public-read hardening, CI and
the production bootstrap.

Implementation: `opencode-go/hy4-flash`, `opencode-go/muse-ember-1.1-free`,
Gemini 4 Hydrogen (via the official `agy` CLI), `opencode-go/deepseek-v4.1-flash`.
Reviews: `opencode-go/muse-spark-1.3-contributor` and `hy4-flash`, read-only.
No fix merged without its review gate.

## Repo heads

| Repo | Head | Notes |
|---|---|---|
| Root (`pandejesal/Burgonomics`) | `57a515f` | Functions CI green |
| Customer (`pandejesal/Burgonomics-App`) | `7fadc99` | CI + iOS simulator green |
| Partner (`pandejesal/Burgonomics-Partner`) | `f9fceb0` | CI green (all jobs) |

Canonical `firestore.rules` SHA-256: `19EDA58233A4973D566C35936AE6A94B8DF9EBC0CF07FFA2C9EBF0FE3E5ADE84`
The customer/partner mirrors are behind and need a re-sync before their CI
rules job will pass.

## Production state (`burgonomics-prod`) — verified read-only via the CLI

- **0 Cloud Functions deployed.** The first deploy will use current code.
- 28 branches, 28 `branch_secrets`, **0 admins before bootstrap, 1 now**,
  1 user, **0 orders**.
- **Brand owner seeded:** uid `IcgbxVsEYvUD6a2EpH3kTXUasC52`, role
  `brand_owner`, all 28 outlets, active. That Auth user already existed as a
  phone login (`+91 9106515036`); `pandejesal@gmail.com` was attached to it.
- **Branch-secrets cleanup APPLIED:** 28/28 outlets cleaned. No branch document
  carries `petpooja`, `petpoojaStoreId`, `petpoojaRestId`, `restIDs` or
  `razorpayAccountId` any more; all 28 private `branch_secrets` docs exist.
- Delivery-OTP cleanup: nothing to do (0 orders with a plaintext OTP).

## Staging state (`burgonomics-7faa8`)

- 27 Cloud Functions, all built 2026-12-05, API health 200.
- 27 branches, 9 admins, 176 orders.
- **Branch-secrets cleanup APPLIED:** 27/27 cleaned, 24 private docs (the other
  three branches only held the retired `razorpayAccountId`, which was dropped by
  design and is restorable from the receipt).
- **Important:** the deployed functions and deployed rules predate today's
  changes. Until staging is redeployed, the new mirror/strip safety net and the
  new rules are not in force there.

Rollback receipts (contain the removed values — treat as sensitive):
`C:\Users\DELL\Desktop\burgonomics-ops-receipts\branch-secrets-prod.json` and
`branch-secrets-staging.json`.

## Merged work

| Area | Commit |
|---|---|
| Review sweep loops 1-7 (invite takeover, walk-in RBAC, coupon ordering, dispatch races, truthfulness copy, CI proving suites, chat identity, registry scope, staff routes, cash completion) | root `776251c` … `292bfe8` |
| Customer / partner UI truthfulness, KDS, invoices, loyalty | customer `84fd3d4`; partner `9a8d2c2` |
| CI actions pinned, firebase-tools unified | root `81f0d08`; customer `76068dc`; partner `6043721` |
| Webview + a11y suites in CI with a non-live boot fixture | root `e166388`, `199b85f` |
| Anonymous reads narrowed (`app_settings`, legacy `petpooja_*`) | root `d79d6af`; customer `f3499e4`; partner `b777f97` |
| Counter-UPI paid at till entry, refund review row, `markCounterReturn` | root `14060a9`, `2205702` |
| Partner counter-UPI tender, refunds console, analytics channel | partner `308b781`, `f9fceb0` |
| Customer receipt + copy for counter-UPI | customer `3f3b702`, `7fadc99` |
| Loading skeleton ARIA fixes | customer `b60ffef`; partner `07765da` |
| Erasure PII completeness; owner decision to retain coin reason + audit actor email | root `68c3892`, `115cf40` |
| Retention pruning worker (money/audit excluded) | root `9baabd7` |
| Branch-secrets legacy alert/strict mode + migration fixes | root `02bcfcb`, `8660294` |
| Order client updates are now an allowlist | root `07797ec` |
| Refund authority: till can list its rows, support can release, machine rows brand/support-only | root `382f2c6` |
| Franchise bank details (brand-only, masked reads) | root `57a515f` |
| First-admin seed script | root `22c053d` |
| Dispatch guard test determinism (was the only red test) | root `50a0e76` |

## Open branches (implemented, not merged)

| Branch | State |
|---|---|
| `feat/private-outlet-ids` | Phase 1 of removing public outlet IDs: private copies, four replacement endpoints, backfill. Four review fixes applied; final gate running. |
| `fix/payouts-review` | RazorpayX payouts behind a disabled-by-default switch; all review fixes except a final claim→POST bank re-check. |
| `fix/cash-address-and-coin-idempotency` | Saved-address requirement (good) + coin idempotency (two Highs being fixed: per-customer key, scope before replay). |
| `fix/coin-adjust-idempotency` (partner) | Sends the required key; no live callers today (the coin UI was retired). |
| `fix/partner-refund-list` (partner) | Refunds console via `POST /refunds/list`; in progress. |
| `feat/counter-upi-return-method` | Records how the money went back (UPI vs cash), per the owner's "customer's choice" decision. |

## Still blocked or awaiting a decision

1. **Redeploy staging** so the new rules and safety nets are actually live there.
2. **App Check**: not registered on production. The apps already initialise it
   from `VITE_RECAPTCHA_SITE_KEY`; the console registration needs a reCAPTCHA v3
   key, which the CLI cannot create. Owner: "I try via browser" — the browser
   relay kept hanging, so this is still open. Enforce after ~1 week of monitoring.
3. **Payout decisions**: funding (exact monthly transfer vs standing buffer)
   explained; timing (monthly fixed day recommended vs per-order); negative
   balance carry-forward; two-person approval.
4. **Outlet list**: copied from the live 28; owner will send the real list later.
5. **Razorpay live keys/KYC** and **Petpooja production credentials**: test /
   sandbox only.
6. **Apple**: staying on free signing (7-day expiry); no TestFlight.
7. **Legal**: FSSAI, grievance officer, and the audit-retention question.
8. **Deploy**: nothing has been deployed to production yet.
