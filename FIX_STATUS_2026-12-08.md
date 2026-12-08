# Fix status — 2026-12-08

This is the handoff for the 20-review sweep (`CODE_REVIEW_SWEEP_2026-12-07.md`).
Every fix below was implemented by `opencode-go/hy4-flash`, reviewed read-only by
`opencode-go/muse-spark-1.3-contributor`, and merged only after the gate passed.
No production data was touched and no money was moved.

## Repo heads (all pushed, CI green)

| Repo | Head | Last CI |
|---|---|---|
| Root (`pandejesal/Burgonomics`) | `81f0d08` | Functions CI: success |
| Customer (`pandejesal/Burgonomics-App`) | `b6928ec` | CI: success; unsigned IPA: success |
| Partner (`pandejesal/Burgonomics-Partner`) | `59fb509` | CI: success; unsigned IPA: success |

Canonical rules hash in all three repos:
`D00CEA371A7737AEDB32CB0CD87A0091BF87A0A561C4CB5BE5A7D2D4D67C2EBD`

## Merged fix loops

| Area | Root / app commit |
|---|---|
| Staff-invite reset-link takeover, walk-in RBAC, loyalty self-mint, coupon verify ordering, `ready_to_serve`, revoked-token auth, CSV injection, monthly-fee read, Haversine | `776251c` |
| Transactional dispatch callbacks, Porter cancel semantics, Shadowfax poll park, opaque route errors, quote success fields | `5db3e20` |
| Customer tracking/ETA/dietary/veg/price/map/invoice truthfulness | customer `1a712b5`, `84fd3d4` |
| Partner KDS freshness/ack, invoice reconciliation, loyalty copy | partner `a29d945`, `9a8d2c2` |
| Chat-create rules suite in CI, real checkout composition, unified firebase-tools, orphan design-system removal, geo parity | `7998c33` |
| Chat sender-name pinning, reserved profile names, legacy plaintext OTP fail-closed + dry-run backfill | root `8dc25da`; partner `f9c860a` |
| Registry-authoritative role/branch scope propagated to staff callers | `9af7fcb`, `7d63eaa` |
| Cash settlements bucketed by completion month; idempotent first completion; late-completion audit | `292bfe8` |
| Legacy branch secrets: loud throttled alert, `BRANCH_SECRETS_STRICT` fail-closed mode, npm backfill wiring | `02bcfcb` |
| Scheduled retention pruning for operational collections (money/audit excluded) | `9baabd7` |
| Complete account-erasure PII coverage (ratings comments, coin/audit PII, order cancellation text) with paginated completeness | `68c3892` |
| CI actions pinned to reviewed 40-hex SHAs + contract test | `81f0d08` |
| Settlement confirmation (franchise payout bears gateway fee; cash/counter-UPI at month end) | root `e93edea`; partner `a860299` |

## iPhone test build (current)

Folder: `C:\Users\DELL\Desktop\Burgonomics-iPhone-Test`

| App | Bundle ID | SHA-256 |
|---|---|---|
| Customer | `com.burgonomics` | `6B55B6FB432ED0649DD18D780FE6A6CC014C70366F84E8BE98D1EC6F6F00919D` |
| Partner | `com.burgonomics.partner` | `4943467A239EBB9D29ED9EAC9BD50814D5B596754AF46C7D289E2001C3414834` |

Both are unsigned arm64 device builds from the latest `main`, minimum iOS 16.0,
pointing at `https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api`
(staging health returned 200 on 2026-12-08).

Install with AltStore or Sideloadly using a free Apple ID. Free signing expires
after 7 days; re-sign to extend. See `README-iPhone.md` in the same folder.

## Remaining blockers (need credentials or an owner decision)

1. **Production launch credentials**: Razorpay live/KYC and API enablement,
   Petpooja production token/IDs, FSSAI and grievance-officer details, Apple
   Developer Team/credentials and own-domain email, Borzo/Shadowfax contracts,
   franchise bank details, first production admin seeding.
2. **Counter-UPI tender in the partner till**: settlement math already handles
   counter-UPI, but the till has no tender-selection UI/schema field. Needs a
   product decision before implementation.
3. **Data migrations to execute on staging/production**:
   - `npm --prefix functions run backfill:branch-secrets` (plan, then apply with a
     receipt) and then set `BRANCH_SECRETS_STRICT=true`.
   - `npm --prefix functions run backfill:delivery-otp` (dry-run, then apply).
   - Review the `admin_stores` public `petpoojaRestId`/`partnerBranchId` exposure;
     moving them requires a data migration and a partner-client replacement.
   - Optional: enable native Firestore TTL for `rate_limits.expiresAt`; the
     scheduled worker is the backstop.
4. **App Check enforcement**: the client/server contract test is in place; the
   Firebase console enrollment and enforcement flip still need project access.
5. **Physical iPhone install**: the IPAs are ready, but the laptop still needs an
   Apple ID sign-in, 2FA, a trusted USB device, and an admin UAC prompt for
   Apple Mobile Device Support.
6. **Counsel/owner decisions**: whether to retain `coin_transactions.reason` or
   audit actor email for legal reasons; staff-account erasure for staff/rider
   fields on customer orders.
7. **Browser suites in CI**: the root Playwright webview/a11y suites remain a
   local gate; adding them needs a workflow that builds both apps and installs
   Chromium.

## Verification notes

- Root `functions` suite on the final combined main: **4,445 passed, 6 skipped**
  (4,451 total), before the docs-only commit.
- Partner suite: **2,973 passed** at `f9c860a`; customer suite: **3,254 passed**
  at `84fd3d4`.
- Rules suites: **156 emulator tests** in the root; customer gate reports
  `RULES GATE GREEN: 146+ passed, 0 failed`; partner mirror parity 9/9.
- No `.env*`, keystore, or `google-services.json` was opened.
