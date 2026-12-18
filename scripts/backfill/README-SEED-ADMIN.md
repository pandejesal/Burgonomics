# Seed the first brand owner (`seedFirstAdmin.ts`)

One-off, reviewed ops tool. **Not deployed, not run by this change.** Production
(`burgonomics-prod`) has 28 `branches` per the dated 2026-12-01 migration
snapshot. Admin/user row counts are dated and conflicting snapshots (0 `admins`
rows on 2026-12-04; 1 brand owner seeded per 2026-12-08), so do not assume zero:
`requireRole` reads `admins/{uid}` as the sole role authority, and the plan mode
below prints the live count with zero writes. Run the plan first and stop if a
brand-owner row already exists.

The script writes **only** `admins/{uid}` and `users/{uid}` with the Admin SDK.
It never creates an Auth user, never creates a branch, never prints a
credential, and never overwrites an existing admin or staff profile.

## 1. Get the UID (do this first)

The brand owner must sign in to the app once so a Firebase Auth account exists:

1. Firebase console → **Authentication → Users**.
2. Find the owner's account (email and phone are held in the owner-controlled
   secure store and are not reproduced here).
3. Copy the **UID** column value. That string is `--uid`; it is not the email.

Do not paste the UID into a ticket, a commit or a log file. If the account is
absent, fix sign-in first — this script deliberately refuses to mint users.

## 2. Prepare the outlets file

A JSON array of existing branch document ids (no objects, no names):

```json
[
  "b_surat_adajan",
  "b_vadodara"
]
```

Every id is checked against `branches/{id}` before any write. Unknown ids are
reported as errors and the run stops; the script never creates branches.

## 3. Plan (read-only, the default)

Build + run from the repo root (any shell; the npm script calls the portable
`scripts/backfill/run.mjs` launcher):

```bash
npm --prefix functions run backfill:seed-admin -- \
  --uid "<firebaseAuthUid>" \
  --email "<operator email address>" \
  --phone "<E.164 phone number>" \
  --outlets ./outlets.json \
  --project burgonomics-prod
```

The npm script compiles `scripts/backfill/tsconfig.json`, then runs the compiled
tool through `scripts/backfill/run.mjs` (which sets `NODE_PATH` portably). The
plan prints the resolved project, the two target
paths and their exact field payloads, the validated branch list, and the number
of existing `admins` rows. It performs **zero writes**.

Manual equivalent:

```bash
# Run from the repository root; one command per line (PowerShell 5.1 has no &&).
cd functions
./node_modules/.bin/tsc -p ../scripts/backfill/tsconfig.json
node ../scripts/backfill/run.mjs seedFirstAdmin.js \
  --uid "<firebaseAuthUid>" --email "<operator email address>" \
  --phone "<E.164 phone number>" --outlets ./outlets.json --project burgonomics-prod
```

Auth: `GOOGLE_APPLICATION_CREDENTIALS=/path/to/serviceAccount.json` or
`gcloud auth application-default login`. `--project` is optional; without it
the default app's configured project is used (always check the printed plan).

Inputs may also come from the environment (CLI wins):
`SEED_ADMIN_UID`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PHONE`, `SEED_ADMIN_OUTLETS`,
`SEED_ADMIN_PROJECT`.

## 4. Apply (writes, both switches required)

```bash
SEED_ADMIN_CONFIRM=yes npm --prefix functions run backfill:seed-admin -- \
  --uid "<firebaseAuthUid>" --email "<owner email from secure store>" \
  --phone "<E.164 owner phone from secure store>" --outlets ./outlets.json \
  --project burgonomics-prod --apply
```

`--apply` alone is refused; `SEED_ADMIN_CONFIRM=yes` is the explicit receipt.
The run re-checks the admin count and every outlet against fresh state, then a
single batch `create()`s both documents (fails closed if either target exists).

If any `admins` document already exists, the run stops and reports the count.
`--force` is the only way past that check, and even then `admins/{uid}` and
`users/{uid}` are never overwritten — investigate the existing rows first.

Delete `scripts/backfill/dist/` when done.

## Documents written, and who reads each field

| Path | Field | Runtime reader / reason |
| --- | --- | --- |
| `admins/{uid}` | `role: "brand_owner"` | `readAdminRegistry` in `functions/src/core/middleware.ts` (`requireRole`); `hasRole()`/`isAdmin()` in `firestore.rules` |
| | `branchIds: [...all outlets]` | `readAdminRegistry`'s strict array normaliser (it wins over singular fallbacks); `regionalOrderRead`, `ownsBranchAsOwner`, `deliveryHandover.service.ts` |
| | `active: true` | `requireRole` denies an explicit `active === false` on the registry row |
| | `isBrandAdmin: true` | `deliveryHandover.service.ts` registry fallback reads `staffData.isBrandAdmin` |
| | `email`, `phone` | operator identity on the admin/session record |
| | `createdAt`, `updatedAt` | provisioning timestamps (`FieldValue.serverTimestamp()`) |
| `users/{uid}` | `active: true` | `isAccountActive` (`requireRole`) and `staffActive()` in `firestore.rules`; missing means suspended |
| | `role`, `branchIds` | `setUserCustomClaims` mirrors the same scope into the staff profile |
| | `isStaff`, `isBrandAdmin` | same canonical profile shape written by `setUserCustomClaims` for every invited operator |
| | `email`, `phone` | operator profile; phone normalised to E.164 (e.g. `+910000000000`) |
| | `createdAt`, `updatedAt` | provisioning timestamps |

Deliberately omitted: `cityIds` (only `regional_manager` scope), `branchId` /
`assignedStoreId` (legacy single-branch fallbacks that would shrink the full
scope), `suspendedAt`/`suspendedBy` (owned by `/auth/suspendStaff`), custom
claims (the registry is the authority; the script does not touch Auth).

After seeding, the owner should sign out and back in so the client re-reads its
fresh profile. `ALLOW_LEGACY_CLAIM_ADMIN` is a one-time bootstrap switch that
defaults off; it is not needed once this row exists.
