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

From repo root via npm (cross-platform — the `backfill:*` scripts call
`scripts/backfill/run.mjs`, which sets `NODE_PATH` portably):

```bash
npm --prefix functions run backfill:orders
```

Apply writes:

```bash
npm --prefix functions run backfill:orders -- --apply
```

Same steps manually from repo root (any shell):

```bash
cd functions
./node_modules/.bin/tsc -p ../scripts/backfill/tsconfig.json
node ../scripts/backfill/run.mjs backfillOrders.js [--apply]
```

Then delete `scripts/backfill/dist/`. It is generated output and is listed in
the root `.gitignore`; copies committed earlier are still tracked, so remove
them from the index once (`git rm -r --cached scripts/backfill/dist`) so a
build cannot dirty the tree. Recompile before every run.

Auth: `GOOGLE_APPLICATION_CREDENTIALS=/path/to/serviceAccount.json` or
`gcloud auth application-default login`. Optional: `FIREBASE_PROJECT_ID`
(default `burgonomics-7faa8`).

## Legacy delivery OTP scrub (`deliveryOtpBackfill.ts`)

One-off migration for `deliveryOtp` plaintext on `orders/*`. Verification now
fails closed (403/`OTP_REQUIRED`) when an order has no `deliveryOtpHash`, so
this script hashes the legacy plaintext with the OTP HMAC secret and deletes
the plaintext field. It never invents a code. Consumed orders and orders that
already have a verifier are only scrubbed of the redundant plaintext.

Dry-run is the default and BOTH modes require `OTP_HMAC_SECRET` AND an explicit
target project (`BACKFIRE_PROJECT` or `--project <id>`). The CLI initialises a
named Admin app bound to that `projectId` (`getFirestore(app)`), never an ambient
default project, and refuses if `GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT` points at
a different project. Apply additionally requires `BACKFILL_RECEIPT_PATH` (or
`--receipt <path>`). Production refuses unless `ALLOW_PROD_OTP_SCRUB=true` AND
`--project burgonomics-prod` are both supplied:

```bash
# Dry run: prints per-order decisions (no hashes, no writes).
OTP_HMAC_SECRET=... BACKFIRE_PROJECT=burgonomics-7faa8 \
  npm --prefix functions run backfill:delivery-otp

# Reviewed write pass (npm forwards flags after --):
OTP_HMAC_SECRET=... BACKFILL_RECEIPT_PATH=./otp-receipt.json \
  npm --prefix functions run backfill:delivery-otp -- --apply --project burgonomics-7faa8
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
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  npm --prefix functions run backfill:outlet-ids

# Reviewed apply (writes the receipt BEFORE the first delete)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  npm --prefix functions run backfill:outlet-ids -- --apply --receipt ./outlet-ids-rollback.json

# Rollback: restore the two fields from the full saved documents
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  npm --prefix functions run backfill:outlet-ids -- --rollback ./outlet-ids-rollback.json
```

Every mode (plan included) requires a reviewed target: staging needs
`STAGING_BACKFILL_CONFIRM=yes`; production needs `BACKFIRE_PROJECT=burgonomics-prod`
AND `BACKFILL_PROD_CONFIRM=yes`; any other project id is refused before a
Firebase app or client is created. The CLI uses the named app
`outlet-ids-backfill-<project>`, never the default app.

Rollback restores only the two moved fields — other keys in the saved document
are audit evidence, and replaying them would overwrite later legitimate
status/pricing edits. Private copies are left in place; readers work in either
state.

## Legacy PII out of `admin_stores` (`adminStoresPrivatePiiMigration.ts`)

One-off, reviewed move of the legacy private fields (kitchen roster `staff`,
manager contacts, compliance `documents`, webhook/queue metadata and private
analytics — exactly `PRIVATE_FIELDS`, mirroring the partner split's
`PRIVATE_STORE_KEYS`) off the anonymously-readable `admin_stores/*` documents
into the brand-only `admin_stores_private/*`, then `FieldValue.delete()` of
those keys. Public storefront keys and the `storeStatus*` staff-close markers
are never touched, so anonymous discovery reads are unchanged. Unknown
non-public keys are reported by name (plan only) and left alone.

Compile once from `functions/` (same flow as the order backfill above), then
run the compiled script through the portable wrapper:

```bash
# Dry run (default; zero writes, field NAMES only — never values)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=plan node ../scripts/backfill/run.mjs adminStoresPrivatePiiMigration.js

# Reviewed apply (receipt with removed VALUES written BEFORE the first write;
# store that file as a secret — it is the rollback source)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./admin-stores-pii-receipt.json \
  node ../scripts/backfill/run.mjs adminStoresPrivatePiiMigration.js

# Rollback: restores the removed values into admin_stores_private ONLY —
# never back onto the world-readable document
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./admin-stores-pii-receipt.json \
  node ../scripts/backfill/run.mjs adminStoresPrivatePiiMigration.js
```

Production is a separate opt-in in every mode: `BACKFIRE_PROJECT=burgonomics-prod`
AND `BACKFILL_PROD_CONFIRM=yes`; any other project id is refused before a
Firebase app or client is created. The CLI uses the named app
`admin-stores-pii-backfill-<project>`, never the default app. Also runnable via
`npm --prefix functions run backfill:admin-stores-pii`. Existing keys on
`admin_stores_private` (including explicit `[]`/`null`) are preserved and
never overwritten by stale legacy public values. Do NOT run this against
production without reviewing the plan output first.

## Product margin fields out of `products` (`productsCostPriceMigration.ts`)

One-off, reviewed move of `costPrice` off the anonymously-readable
`products/*` documents into the brand-only `products_private/*`, then
`FieldValue.delete()` of `costPrice` from `products`. Re-reads both public and
private docs at apply time so a newer value already stored on
`products_private` (including explicit `null`) is never overwritten, and
rollback restores into `products_private` ONLY — never back onto `products`.
Legacy `menu/{branchId}/items` and `menu_items` docs are rules-blocked from
new/modified `costPrice` writes, but are NOT migrated by this script (inspect
separately during rollout).

```bash
# Dry run (default; zero writes, field NAMES only — never values)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=plan npm --prefix functions run backfill:products-cost-price

# Reviewed apply (receipt with removed VALUES written BEFORE the first write)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./products-cost-price-receipt.json \
  npm --prefix functions run backfill:products-cost-price

# Rollback (restores copied fields into products_private ONLY)
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./products-cost-price-receipt.json \
  npm --prefix functions run backfill:products-cost-price
```

## Retired capture refunds: ops side (`retireRefundedCaptureOps.ts`)

One-off, reviewed pass for captured refunds made BEFORE W8-R6-F1. The live
`captureRecovery.retireRefundedCaptureOpsState` helper (called by the recovery
sweep AND by the automatic late-capture refund producer) settles a parked
`unmatched_payments/ump_gate_<payment>` case as `refunded_externally` (a
delivered alert is kept, a pending one is superseded) and clears the order's
`captureStall` counter. Rows written before that fix keep an open `needs_review`
case and/or a stall counter for money that is already back with the customer;
the sweep never re-reads them because their mirror is already `refunded`.

The tool scans `orders` where `captureFulfillmentState == "refunded"`, re-checks
that the NESTED gate is `refunded` (the live helper's fresh-read guard), and
performs exactly the same two writes. A case a human already settled
(`resolved`/`ignored`/...) is never rewritten, and nothing touches money, the
order lifecycle or the gateway.

Compile once from `functions/` (as above for the other TypeScript backfills),
then:

```bash
# Dry run (default): per-row receipt printed, zero writes.
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=plan npm --prefix functions run backfill:capture-ops

# Reviewed apply (the receipt - the rollback source - is a JOURNAL written
# BEFORE each transaction and updated after it; every write is on disk).
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./capture-ops-receipt.json \
  npm --prefix functions run backfill:capture-ops -- --apply

# Rollback: restores ONLY captureStall / the case fields from the receipt.
STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
  BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./capture-ops-receipt.json \
  npm --prefix functions run backfill:capture-ops
```

Review the dry-run `skipped` counts before an apply: a large `case_unreadable`
count means a permissions/rules problem, not an empty backlog.

## Settlement key backfill (`settlementEffectiveAt.ts`)

One-off, reviewed, STAGING-ONLY stamp of the canonical settlement fields
(`settlementEffectiveAtMs`, `settlementCaptureState`,
`settlementCaptureUnresolved`) from the recorded cash hand-over or
provider-confirmed capture instant. It never guesses a month: a row it cannot
resolve is stamped unresolved instead.

Dry-run is the DEFAULT (`BACKFILL_MODE=plan` or no mode flag): it reports what
would be stamped with zero Firestore writes and no receipt file. Writing requires
an explicit `--apply` flag (or `BACKFILL_MODE=apply`) AND a non-empty
`BACKFILL_RECEIPT_PATH`; apply without one refuses before any write.

On apply, the receipt is a JOURNAL: every entry is written to disk atomically as
`pending` BEFORE its transaction and updated to `applied`/`skipped` after it, so
a crash mid-apply still leaves every committed write rollback-able. Rollback
(`BACKFILL_ROLLBACK`) restores an entry only while the live document still holds
the values the run wrote, and never restores a `skipped` entry. The CLI binds a
named Admin app initialised with `BACKFIRE_PROJECT` (`burgonomics-7faa8` +
`STAGING_BACKFILL_CONFIRM=yes`) via `getFirestore(app)` and refuses a mismatched
`GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT`.
