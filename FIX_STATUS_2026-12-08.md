# Fix status — 2026-12-08

Handoff for the 20-review sweep (`CODE_REVIEW_SWEEP_2026-12-07.md`) plus the
follow-on work. Every fix was implemented by `opencode-go/hy4-flash`, reviewed
read-only by `opencode-go/muse-spark-1.3-contributor`, and merged only after the
gate passed. No production data was touched and no money was moved.

## Repo heads (all pushed, CI green)

| Repo | Head | CI |
|---|---|---|
| Root (`pandejesal/Burgonomics`) | `2205702` | Functions CI green; Web E2E green (28/28) |
| Customer (`pandejesal/Burgonomics-App`) | `7fadc99` | CI green; iOS simulator green |
| Partner (`pandejesal/Burgonomics-Partner`) | `f9fceb0` | CI green (all jobs); unsigned IPA green |

Canonical `firestore.rules` SHA-256, identical in all three repos:
`752BC5C52F78400528CBE1D039CE8F789B16B7D4C8615EE600C7C191A6400CCD`

## Merged fix loops

| Area | Commit |
|---|---|
| Staff-invite reset-link takeover, walk-in RBAC, loyalty self-mint, coupon verify ordering, `ready_to_serve`, revoked-token auth, CSV injection, monthly-fee read, Haversine | root `776251c` |
| Transactional dispatch callbacks, Porter cancel semantics, Shadowfax poll park, opaque route errors, quote success fields | root `5db3e20` |
| Customer tracking/ETA/dietary/veg/price/map/invoice truthfulness | customer `1a712b5`, `84fd3d4` |
| Partner KDS freshness/ack, invoice reconciliation, loyalty copy | partner `a29d945`, `9a8d2c2` |
| Chat-create rules suite in CI, real checkout composition, unified firebase-tools, orphan design-system removal, geo parity | root `7998c33` |
| Chat sender-name pinning, reserved profile names, legacy plaintext OTP fail-closed + dry-run backfill | root `8dc25da`; partner `f9c860a` |
| Registry-authoritative role/branch scope for staff callers and staff ticket/topic routes | root `9af7fcb`, `7d63eaa` |
| Cash settlements bucketed by completion month; idempotent first completion; late-completion audit | root `292bfe8` |
| Legacy branch secrets: throttled alert, `BRANCH_SECRETS_STRICT` fail-closed mode, npm backfill wiring | root `02bcfcb` |
| Scheduled retention pruning for operational collections (money/audit excluded) | root `9baabd7` |
| Complete account-erasure PII coverage with paginated completeness and retry-safe identifiers | root `68c3892` |
| CI actions pinned to reviewed 40-hex SHAs in all three repos; firebase-tools unified on 15.34.2 | root `81f0d08`; customer `76068dc`; partner `6043721` |
| Webview + a11y Playwright suites now run in CI, with a non-live boot fixture so the apps mount without secrets | root `e166388`, `199b85f` |
| Anonymous reads removed from `app_settings` (staff + id allowlist) and the dead `petpooja_*` collections | root `d79d6af`; customer `f3499e4`; partner `b777f97`, `aadea9f` |
| Counter-UPI recorded as paid at till entry (server facts, `counter_upi` evidence, terminal completion stamp, KOT, settlement bucket) | root `14060a9` |
| Counter-UPI tender selector, runtime guard, analytics separation, KDS visibility preserved | partner `308b781` |
| Customer receipt/track corroborates counter-UPI ("Paid at counter (UPI)"), including a ₹0 sale | customer `3f3b702` |
| Cancelled counter-UPI queues a human review row; staff-only `POST /refunds/markCounterReturn` closes it (state-based idempotency, no gateway id) | root `2205702` |
| Partner refunds console: manual counter-return action, no gateway payout, per-branch Counter-UPI analytics channel | partner `f9fceb0` |
| Customer cancel/refund copy for counter-UPI ("returned at the counter once the store confirms") | customer `7fadc99` |
| Loading skeletons announce via `role="status"` without the prohibited `aria-label` | customer `b60ffef`; partner `07765da` |
| Settlement confirmation (franchise payout bears gateway fee; cash/counter-UPI at month end) | root `e93edea`; partner `a860299` |

## iPhone test build (current)

Folder: `C:\Users\DELL\Desktop\Burgonomics-iPhone-Test`

| App | Bundle ID | SHA-256 |
|---|---|---|
| Customer | `com.burgonomics` | `0BEF985D194FC12F42F48F6A38E6B5C123524A33F4448E089DC76DF1BE02D008` |
| Partner | `com.burgonomics.partner` | `9B8F75F1E275A82A3CB8D871415C21044EDF8B646427F256980B83B15B91504D` |

Both are unsigned arm64 device builds from the latest `main` of each app
(includes counter-UPI, its refund/return flow and the a11y fixes), minimum
iOS 16, pointing at
`https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api`
(staging health returned 200). Install with AltStore or Sideloadly using a free
Apple ID; free signing expires after 7 days.

## Remaining blockers (need credentials or an owner decision)

1. **Production launch credentials**: Razorpay live/KYC and API enablement,
   Petpooja production token/IDs, FSSAI and grievance-officer details, Apple
   Developer Team/credentials and own-domain email, Borzo/Shadowfax contracts,
   franchise bank details, first production admin seeding.
2. **Data migrations to execute with credentials**:
   - `npm --prefix functions run backfill:branch-secrets` (plan, then apply with a
     receipt), then set `BRANCH_SECRETS_STRICT=true`.
   - `npm --prefix functions run backfill:delivery-otp` (dry-run, then apply).
   - Optional: native Firestore TTL for `rate_limits.expiresAt`; the scheduled
     worker is the backstop.
3. **App Check enforcement**: the client/server contract test is in place; the
   Firebase console enrollment and enforcement flip still need project access.
4. **Physical iPhone install**: IPAs are ready, but the laptop still needs an
   Apple ID sign-in, 2FA, a trusted USB device, and an admin UAC prompt for
   Apple Mobile Device Support.
5. **Counsel/owner decisions**: retaining `coin_transactions.reason` or audit
   actor email for legal reasons; staff-account erasure scope for staff/rider
   fields on customer orders.
6. **Accepted residual**: `admin_stores` / `stores` still publish
   `petpoojaRestId` / `partnerBranchId` anonymously
   (`references/accepted-residuals.md` §2); fixing it needs a data migration plus
   a replacement for anonymous/branch readers.
7. **Counter-UPI follow-ups**: refund/cancel of a paid counter-UPI walk-in now queues a
   human review row and staff can close it with `POST /refunds/markCounterReturn`
   (returns the money at the counter). Petpooja `payment_type` stays `CARD` because
   Petpooja documents only `COD` / `CARD` / `ONLINE`
   (`references/petpooja_save_order_api.md`); the real tender is recorded on the order.

## Verification notes

- Root `functions`: 413 files / 4460 tests passed (6 skipped) on the counter-UPI
  head; rules emulator `test:firestore-rules:all` 17 files / 195 tests.
- Customer: 410 files / 3269 tests passed; rules gate `146+ passed, 0 failed`.
- Partner: 367 files / 2982 tests passed; rules-mirror parity 10/10.
- Web E2E in CI: 28 Playwright tests passed against the non-live fixture.
- No `.env*`, keystore, or `google-services.json` was opened.
