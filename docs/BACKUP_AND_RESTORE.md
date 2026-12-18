# Backup and restore runbook

## What exists today

Both projects (`burgonomics-7faa8`, `burgonomics-prod`) have:

- Point-in-time recovery (PITR): **7 days**.
- Daily backups: **7-day retention**, 7 READY snapshots.
- Delete protection: **on**.
- Single region: **asia-south1** (Mumbai).

This protects against a bad deploy or a document deleted this week. It does **not** protect against:

- A regional `asia-south1` outage.
- Deletion or ransomware older than 7 days.
- Loss of Firebase Auth users (not in a Firestore export).
- Loss of Cloud Storage objects (not in a Firestore export).
- The 8-year invoice retention promise.

## Target design

| Layer | Retention | Purpose |
|---|---|---|
| PITR | 7 days | Undo a bad write or deploy |
| Daily Firestore export | 90 days | Restore after a longer incident |
| Monthly Firestore export | 8 years | Financial/tax evidence |
| Auth user export | 90 days | Recover sign-in identities |
| Storage versioning | 90 days | Recover deleted invoice/receipt objects |

Exports go to a bucket in a **separate project** with:

- Object Lifecycle: delete after 90 days for daily exports; Nearline/Coldline after 30 days; keep monthly exports 8 years.
- Bucket Lock or Object Retention only if you accept that objects cannot be deleted early.
- IAM: only the backup service account can write; only two named operators can read/restore.
- A cross-region copy if the budget allows.

## Daily export

Run from an authenticated operator machine:

```powershell
.\scripts\backup-firestore.ps1 -Project burgonomics-prod -Bucket gs://burgonomics-prod-backups
```

Schedule it in Cloud Scheduler or your CI, not on a laptop. A failed export must alert; silence is the failure mode that matters.

## Restore drill (quarterly)

Never restore into production. Use a scratch project.

1. Pick a dated export under `gs://burgonomics-prod-backups/firestore/<stamp>`.
2. Create or select a scratch project, for example `burgonomics-restore-drill`.
3. Import:

   ```powershell
   gcloud firestore import gs://burgonomics-prod-backups/firestore/<stamp> `
     --project burgonomics-restore-drill
   ```

4. Check: order count, latest order timestamp, a known payment/refund pair, one branch, one customer, one audit row.
5. Run the app against the scratch project with a test build and place one test order end-to-end.
6. Record: start time, finish time, missing collections, errors, and the person who ran it.
7. Delete the scratch project after the drill.

**Target RTO:** 4 hours for a full restore. **Target RPO:** 24 hours for the export layer, 5 minutes for PITR.

## Auth users

Firestore exports do **not** include Firebase Auth identities. Export them separately with the Admin SDK:

```js
// Create scripts/export-auth-users.mjs with this content, then run it with
// GOOGLE_APPLICATION_CREDENTIALS set (the script is illustrative and is not
// shipped in this repository):
import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { writeFileSync } from "node:fs";

initializeApp({ credential: cert(process.env.GOOGLE_APPLICATION_CREDENTIALS) });
const auth = getAuth();
let pageToken;
const users = [];
do {
  const page = await auth.listUsers(1000, pageToken);
  users.push(...page.users.map((u) => ({
    uid: u.uid,
    email: u.email ?? null,
    phoneNumber: u.phoneNumber ?? null,
    displayName: u.displayName ?? null,
    disabled: u.disabled,
    metadata: u.metadata,
  })));
  pageToken = page.pageToken;
} while (pageToken);
writeFileSync(`auth-users-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(users, null, 2));
```

Store the output encrypted, restrict access, and never commit it.

## Storage

Enable Object Versioning on the Firebase Storage bucket. Confirm invoice/receipt PDFs and support evidence are covered. A Firestore restore does not bring back a deleted object.

## Decisions needed

- Budget for the export bucket and cross-region copy.
- Who owns the quarterly drill and signs the record.
- Whether monthly exports are kept 8 years for tax, or whether the accounting system is the system of record.
- Whether Bucket Lock is acceptable (it prevents early deletion, including a mistaken export).
