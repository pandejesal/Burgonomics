# Pilot outlet-hours seed (2026-11-28)
Writes ONLY `hours:{open,close}` to an existing `stores/{storeId}` doc (Asia/Kolkata) via Firestore REST; `firebase-admin` is not resolvable from this script path, so no dependencies were added.
Default is dry run: no network, no writes; `--apply` needs `--project` + `--store` + explicit hours and refuses any project id containing "prod".
Exact dry-run command: `node scripts/pilot-20261128/seed-outlet-hours.mjs`
Targeted dry-run command: `node scripts/pilot-20261128/seed-outlet-hours.mjs --project burgonomics-7faa8 --store str_001`
Exact apply command (owner must replace placeholders): `node scripts/pilot-20261128/seed-outlet-hours.mjs --apply --project <PROJECT_ID> --store <STORE_ID> --hours-file <HOURS_JSON_PATH>`
Preflight / readback: `node scripts/pilot-20261128/seed-outlet-hours.mjs --check --project <PROJECT_ID> --store <STORE_ID>` then `--readback --project <PROJECT_ID> --store <STORE_ID> --hours-file <HOURS_JSON_PATH>`
`hours.json.example` covers str_001 Navrangpura, str_003 Mansi Circle, str_004 Science City at 11:00-23:00 as an UNCONFIRMED placeholder — owner must confirm real hours before any apply. (str_003 was applied on 28 Nov at the owner's instruction using the kitchen record's real 11:00-23:30, not this placeholder.)
8a. `--apply` now checks the PATCH response, then re-reads the document and prints `READBACK: hours PASS|FAIL` with the value it actually read; the exit code follows that readback, not the status code.
Verify afterwards: `--readback` must print PASS for "hours match expected", and `isOpen`, `partnerBranchId`, `petpoojaRestId` must be unchanged.
Output is redacted (no keys, tokens or credential paths); no cloud writes were made when this tool was delivered.
Read-only preflight: `node scripts/pilot-20261128/preflight-store.mjs --project <PROJECT_ID> --store <STORE_ID> [--branch <BRANCH_ID>]`
It GETs `stores/{id}`, `admin_stores/{id}` and (with an Admin token) `branches/{id}`; it never creates, updates or deletes a document.
Prints PASS/FAIL per required field per document plus a RESOLUTION verdict and an ORDER-CREATION VERDICT (STORE_NOT_LINKED vs BRANCH_UNAVAILABLE). The required set is split in two so the exit code means something precise: three fields are read by the deployed backend on the order path (`partnerBranchId`, `isOpen`, `petpoojaRestId`) and ten are the customer-visible contract (`hours`, `supports.*`, `deliveryRadiusKm`, `pricing.*`). Three further fields (`branchId`, `storeStatusOverride`, `acceptingOrdersStatus`) are printed as INFO and never scored, because no ordering path reads them: `stores.branchId` is not read anywhere, an absent `storeStatusOverride` is the documented "no staff close on record" default (`outletStatus.ts:244-246`), and `acceptingOrdersStatus` is an operator flag (`storeStatus.ts:10-11`).
`petpoojaRestId` is reported as presence only; no token, credential path, credential or client_email is printed.
Exits 0 when all required fields pass, 1 on any missing field or blocked resolution, 2 on usage or credential errors.
Its transport is GET-only for Firestore: `stores/{id}`, `admin_stores/{id}` and `branches/{id}` are all read with `GET`, and the sole `POST` in that file is the Google Identity OAuth token exchange. (This describes `preflight-store.mjs` only — see the link tool below, which additionally uses Firestore's `:runQuery` POST because a filtered query has no GET form.)

## Storefront-to-branch link (2026-11-28)
`link-pilot-store.mjs` sets ONLY `stores/{id}.partnerBranchId` (via `updateMask.fieldPaths=partnerBranchId`, with `currentDocument.exists=true` so it can never create a document) and only when the link is proven: every menu row for that store's `petpoojaRestId` must carry the target `branchId`, and the branch's Petpooja identity (checked in `branch_secrets/{id}` then `branches/{id}`, `petpoojaStoreId` and `restIDs`) must not contradict it. Default is dry run; `--apply` performs that single-field PATCH, then reads back to confirm the link landed and `name`/`isOpen`/`hours`/`petpoojaRestId`/`pricing` are identical to their pre-write values with map key order normalised. It refuses an existing *different* link, a missing branch (`BRANCH_UNAVAILABLE` at order time), a missing `petpoojaRestId`, an empty or non-unanimous menu, and any outlet-code mismatch; `admin_stores` is never touched. Exit 0 linked/no-op/dry-run, 1 refused, 2 usage/credential/transport/missing storefront. `node scripts/pilot-20261128/link-pilot-store.mjs --project <ID> --store <ID> --branch <BRANCH_ID> [--apply]`

**Why "normalised" and not "byte-identical".** Firestore's REST API returns map fields in a
different key order on every read of the *same unchanged* document. Measured 28 Nov 2026 on
`stores/str_003.pricing`: 8 consecutive reads at one fixed `updateTime` produced **8 distinct
JSON serialisations and 1 distinct value**. A raw `JSON.stringify` comparison therefore reports
a change that did not happen; the tool compares a canonical form with keys sorted at every depth.

**Transport, stated exactly (so nobody reads "read-only" too broadly).** This script issues **two** POSTs and **one** PATCH; every other request is a GET.
- `POST` `oauth2.googleapis.com/token` — the authentication handshake. Creates nothing.
- `POST` `.../documents:runQuery` — Firestore's structured-query endpoint. It is a POST **by API design**, and it is a **read**: `:runQuery` has no mutation capability. This is how the menu rows are fetched (`products` filtered by `restId`).
- `PATCH` `.../stores/{id}?updateMask.fieldPaths=partnerBranchId` — the **only** write in the file, reachable only with `--apply`, and it can carry one field name and nothing else.

The Firestore REST API has no GET form for a filtered query, so a "GET-only" claim for this script would be false. The correct claim is: **one write, one field, one document, behind `--apply`.**

