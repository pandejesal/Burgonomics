# SPEC: Deploy Cloud Functions Backend

> **HISTORICAL SPEC (superseded 2026-12-18).** This was written when
> `burgonomics-prod` had no Cloud Functions. Current state: the old
> **Petpooja-only `api` IS deployed**; the **full API is NOT**. The full-launch
> path is `scripts/release/production-rollout.mjs` with
> `functions/.env.burgonomics-prod` (see `PRODUCTION_LAUNCH_INPUTS.md`). The
> `deploy-production.yml` lane now also propagates Borzo/Shadowfax env
> (fail-closed, live-host gated, including Shadowfax's production HMAC
> confirmation), but the full rollout still ships through
> `production-rollout.mjs`. Keep the commands below as historical reference,
> not as the current rollout.

## Problem Statement
Two Firebase projects exist and are never interchangeable: **`burgonomics-prod`** is the production project this spec deploys Functions into, and **`burgonomics-7faa8`** is the staging/rehearsal twin (the `.firebaserc` default and the project the test customer build points at). Firestore is deployed and working on both (the delivery app reads/writes orders, menus and users), but at the time of writing **Cloud Functions were NOT deployed to `burgonomics-prod`** (its endpoints returned 404 across all regions). That is historical: today the old Petpooja-only `api` is deployed and the full API is not (see the banner above). Every command below names `--project burgonomics-prod` and `--config firebase.json` explicitly so a staging default can never receive a production deploy.

## Current State
- ✅ Firestore: Deployed, rules active, delivery app functional
- ✅ Firebase Auth: Deployed, users can sign in
- ❌ Cloud Functions: NOT deployed at the time of writing (historical; today the Petpooja-only `api` is deployed, the full API is not — see the banner)
- ❓ Firebase Hosting: Not verified

## Domains Affected
1. **Payments/Razorpay** - Payment order creation, verification, refunds, webhooks
2. **POS/Petpooja** - Menu sync, order push, KOT webhooks, stock webhooks
3. **Logistics/Dispatch** - Borzo and Shadowfax quote, booking, rebooking, cancellation, webhooks, plus an in-house rider fallback (Porter is retired; it participates only when explicitly re-armed, full dispatch, no history-only mode)
4. **Multi-provider Dispatch** - Borzo/Shadowfax routing (Porter retired), booking, webhooks
5. **Delivery OTP** - OTP verification for delivery handover
6. **Tickets** - Server-side ticket resolution with refund/credit handling (the loyalty ledger is retired)
7. **Notifications/FCM** - Topic management, device token registration
8. **Auth/Account** - Account deletion, staff invite, custom claims

## Deployment Prerequisites
- [ ] Firebase CLI signed in **as an account that can deploy to `burgonomics-prod`**: either `firebase login` (Application Default Credentials) on the operator machine, or `GOOGLE_APPLICATION_CREDENTIALS` pointing at a service-account key whose roles cover Cloud Functions, Firestore and Cloud Storage deploys (`firebase deploy --config firebase.json --project burgonomics-prod` fails closed without one).
- [ ] `functions/.env` filled with REAL keys (see `KEYS_REQUEST_FOR_BURGONOMICS.md`) — the bundle's `.env` is gitignored and CLI-injected at deploy time; `google-services.json` is not used by Functions and must not be added to `functions/`.
- [ ] Firestore rules/indexes deployed (or deploy first)

## Deployment Commands
```bash
# 1. Prepare environment (from the repository root)
cd functions
cp .env.example .env
# Edit .env with REAL keys from KEYS_REQUEST_FOR_BURGONOMICS.md

# 2. Deploy Firestore rules + indexes (explicit production project/config; never rely on .firebaserc default)
cd ..
firebase deploy --config firebase.json --project burgonomics-prod --only firestore

# 3. Deploy Functions (requires real keys - assertProductionKeys blocks mock)
firebase deploy --config firebase.json --project burgonomics-prod --only functions

# 4. Verify deployment (production API; staging uses burgonomics-7faa8)
curl https://asia-south1-burgonomics-prod.cloudfunctions.net/api/health
# Expected: {"status":"healthy","timestamp":"...","service":"burgonomics-api"}
```

## Success Criteria
- [ ] `GET /api/health` returns 200 with `{"status":"healthy",...}`
- [ ] `POST /api/payments/createPaymentOrder` accepts valid payload
- [ ] `POST /api/petpooja/syncMenu` works for staff
- [ ] `POST /api/porter/quote` fails closed with `409 PORTER_RETIRED` unless Porter is explicitly re-armed (no history-only mode; not a live dispatch lane)
- [ ] `POST /api/dispatch/quote` returns multi-provider quotes
- [ ] All webhook endpoints respond to provider callbacks
- [ ] No `assertProductionKeys` errors in Functions logs

## Risk Mitigation
- Functions `assertProductionKeys` will REFUSE to boot with mock/missing keys
- Must have REAL keys in `functions/.env` before deploy
- Deploy Firestore first (rules/indexes) since Functions depend on them
- Monitor Functions logs for `assertProductionKeys` failures post-deploy