# Fix status — updated 2026-12-10 (evening)

Handoff for the 20-review sweep plus the follow-on work: counter-UPI, refunds,
retention, erasure, public-read hardening, outlet-ID removal, payouts, CI and
the staging release.

Implementation: `opencode-go/hy4-flash`, `opencode-go/muse-ember-1.1-free`,
Gemini 4 Hydrogen (official `agy` CLI), `opencode-go/deepseek-v4.1-flash`.
Reviews: `opencode-go/muse-spark-1.3-contributor`, read-only. No fix merged
without its review gate.

## Repo heads (2026-12-10 snapshot — superseded)

Heads and CI states rot by design; the values below are the 2026-12-10 snapshot from that day's checkout. Read the current heads from each repo's `git log` and CI, not from this table.

| Repo | Head | CI |
|---|---|---|
| Root (`pandejesal/Burgonomics`) | `56c4a3c` | Functions CI green; Web E2E green |
| Customer (`pandejesal/Burgonomics-App`) | `5ea2362` | CI green; iOS build green |
| Partner (`pandejesal/Burgonomics-Partner`) | `66a2e10` | CI green |

Canonical `firestore.rules` SHA-256 (identical in all three):
`77E7D2351A7CA8D493187B3D16C79FFFB6488782C5FE61AC4AA3A720A9A72496`

## Live state

### Staging (`burgonomics-7faa8`) — released and smoke-tested

- **31 functions deployed** (was 27), from root `56c4a3c`: outlet-ID mirror
  triggers, refunds list/markCounterReturn/cashReturn, bank details, payouts
  (disabled by default), retention pruning, ticket reminders.
- **Rules deployed** (`77E7D235…`): order client-update allowlist, branch secret
  and bank-field denials, staff-only app_settings / legacy Petpooja reads.
- **Hosting redeployed** with the new apps: customer (mobile build) and partner.
- **Outlet-ID cleanup APPLIED**: 33 store/admin_store docs cleaned;
  `petpoojaRestId`/`partnerBranchId` removed from the public docs.
- Smoke: `/health` 200; `/stores/str_001/menu-scope` still returns
  `rest_navrangpura` from the private copy; staff routes correctly 401 anonymously.
- Rollback receipt: `outlet-ids-staging.json` in the owner-controlled ops-receipts directory (outside this repo, not tracked).

### Production (`burgonomics-prod`)

- **Dated snapshot 2026-12-08 (superseded 2026-12-18):** 0 functions were deployed at that date; the first deploy was to use then-current code. Current state: the old Petpooja-only `api` is deployed; the full API is not (see `PRODUCTION_LAUNCH_INPUTS.md`, 2026-12-18).
- Dated snapshot 2026-12-08: 28 branches, 28 `branch_secrets`, 1 admin (the owner), 1 user, 0 orders. Admin counts conflict across snapshots (0 on 2026-12-04) — re-verify read-only before seeding.
- Owner seeded: 1 brand-owner account (uid, email and phone are held in the
  owner-controlled secure store and are not reproduced here), 28 outlets, active.
- Branch-secrets cleanup APPLIED earlier (28/28); public store IDs still present
  and intentionally NOT removed until the launch deploy.
- Receipts: `branch-secrets-prod.json`, `branch-secrets-staging.json`.

## Landed today (new since the last update)

| Area | Commit |
|---|---|
| Saved-address authority for cash delivery + idempotent coin adjustments (per-customer key, scope before replay, order-proven branch) | root `ec62431` |
| RazorpayX payouts: claim-before-POST, refund/correction re-check inside the claim, probe amount park, bank fingerprint re-check after claim, disabled by default | root `896dda8` |
| Public outlet IDs phase 1: private copies, private-first reads, four endpoints, backfill, mirror triggers | root `733bd9f` |
| Outlet backfill CLI: named app init, production guard, fail-closed reuse | root `24fc03e` |
| COD cash refunds: `POST /refunds/recordCashReturn`, cumulative receipt fields, settlement commission base pro-rated, stateless-retry fail-closed | root `99cf082` |
| Staging deploy config separated from the production VPC connector | root `56c4a3c` |
| Customer: outlet links via server endpoints, quote-bound branch, honest unavailable states | customer `5ea2362` |
| Partner: store links via server, no raw ID reads/writes, paged `/admin/stores` | partner `66a2e10` |
| Partner refunds console via `POST /refunds/list`; return method (UPI/cash) required | partner `65a01ff` |
| Counter-UPI return method recorded (`POST /refunds/markCounterReturn` now requires `method`) | root `81f8bf4` |
| Branch rules/bank-field hardening + mirrors | root `57a515f`, `07797ec`; customer `256c078`, `71a06fd`; partner `9bb6b24` |

## Open / next

1. **App Check**: a reCAPTCHA v3 key now exists (site key in the owner-controlled ops-receipts file `appcheck-recaptcha-key.txt`, outside this repo;
   secret kept out of git). The two web apps still need the provider registered
   in the Firebase console; native apps need Play Integrity / App Attest. The
   App Check REST API returns 404 from this CLI, so finish in the console, then
   monitor ~1 week before enabling `APP_CHECK_ENFORCEMENT=true`.
2. **Production launch** (owner action): deploy functions + rules + hosting with
   `firebase.json`, then apply the outlet-ID cleanup
   (`BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes` with a receipt).
3. **Payout decisions**: funding (exact monthly transfer vs standing buffer),
   timing (fixed day), negative-balance carry-forward, two-person approval.
4. **Credentials**: Razorpay live + KYC, Petpooja production, FSSAI/grievance,
   Apple Developer (currently free signing), Borzo/Shadowfax contracts.
5. **Legal**: audit-retention decision (currently actor email + coin reason are
   retained per owner decision), staff-erasure scope.

## Verification notes

- The counts below are the 2026-12-10 snapshot, not a standing claim — the CI workflows are the authority for current numbers.
- Root functions suite: 4,681+ passed at that date; rules emulator 213 tests.
- Customer: 3,317 tests; Partner: 3,025 tests (full runs per lane at that date).
- Web E2E: 28/28 green against the app mains at that date.
