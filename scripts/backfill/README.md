# Order Backfill (ops tooling — NOT deployed)

One-off backfill for pre-bridge `orders` docs missing the query-compatible
mirrors (`customerId` / `createdAt` / `updatedAt` / `branchId`).

These sources live here (not `functions/src/`) so they are **excluded from
the Cloud Functions deploy bundle** (B6-S1 deploy-path hygiene). Only fills
missing fields, never overwrites; dry-run by default.

`tsconfig.json` pins the project TypeScript 5.x toolchain and maps
`firebase-admin` to `functions/node_modules` (bare-specifier resolution
walks up from this dir, so the mapping + `NODE_PATH` below are required).

## Run

From repo root via npm (Windows/cmd):

```bash
npm --prefix functions run backfill:orders
```

Apply writes:

```bash
npm --prefix functions run backfill:orders -- --apply
```

POSIX shells (`set` is cmd-only) — same steps manually from repo root:

```bash
cd functions && ./node_modules/.bin/tsc -p ../scripts/backfill/tsconfig.json && NODE_PATH=node_modules node ../scripts/backfill/dist/backfillOrders.js [--apply]
```

Then delete `scripts/backfill/dist/`.

Auth: `GOOGLE_APPLICATION_CREDENTIALS=/path/to/serviceAccount.json` or
`gcloud auth application-default login`. Optional: `FIREBASE_PROJECT_ID`
(default `burgonomics-7faa8`).

## Legacy delivery OTP scrub (`deliveryOtpBackfill.ts`)

One-off migration for `deliveryOtp` plaintext on `orders/*`. Verification now
fails closed (403/`OTP_REQUIRED`) when an order has no `deliveryOtpHash`, so
this script hashes the legacy plaintext with the OTP HMAC secret and deletes
the plaintext field. It never invents a code. Consumed orders and orders that
already have a verifier are only scrubbed of the redundant plaintext.

Dry-run is the default and BOTH modes require `OTP_HMAC_SECRET`:

```bash
# Dry run: prints per-order decisions (no hashes, no writes).
OTP_HMAC_SECRET=... npm --prefix functions run backfill:delivery-otp

# Reviewed write pass (npm forwards --apply after --):
OTP_HMAC_SECRET=... npm --prefix functions run backfill:delivery-otp -- --apply
```

After a hash-only backfill the code cannot be reopened on the customer screen
(a hash is one-way), but staff verification with the code the customer already
has still works: the legacy unsalted payload is the one the verifier expects
when `deliveryOtpVersion` is absent. Do NOT run this script against production
without a reviewed maintenance window and a tested reissue path for those
outstanding handovers.

## Private outlet ids (`moveOutletIdsPrivate.ts`)

Moves `petpoojaRestId` / `partnerBranchId` off the anonymously-readable
`stores/*` and `admin_stores/*` docs into `admin_stores_private/{storeId}` and
`branch_secrets/{branchId}`. Phase 1 of the fix only ADDS the private copies and
switches every server reader to private-first reads with a public fallback, so
this migration is NOT run as part of that change.

Every write is ordered: full before-document saved to the receipt → private
copies merged → `FieldValue.delete()` of the two public fields. Plan output
contains document ids and field NAMES only; **the receipt contains the moved
values and must be stored as a secret file**.

```bash
# Dry run (default; zero writes)
npm --prefix functions run backfill:outlet-ids

# Reviewed apply (staging only; writes the receipt BEFORE the first delete)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=<staging project> \
  npm --prefix functions run backfill:outlet-ids -- --apply --receipt ./outlet-ids-rollback.json

# Rollback: restore the two fields from the full saved documents
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=<staging project> \
  npm --prefix functions run backfill:outlet-ids -- --rollback ./outlet-ids-rollback.json
```

`--apply` and `--rollback` refuse to run without the staging confirmation
(consistent with the other backfills). Rollback restores only the two moved
fields — other keys in the saved document are audit evidence, and replaying them
would overwrite later legitimate status/pricing edits. Private copies are left
in place; readers work in either state.
