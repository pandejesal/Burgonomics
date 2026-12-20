# BURGONOMICS — Deployment Strategy & Native Mobile Builds (Layer 3 Constraint)

> **Factory Configuration**: Build pipelines, Capacitor iOS/Android configurations, Firebase Cloud Functions deployment, and environment variable management.

---

## 1. Native Mobile Builds (Capacitor iOS & Android)

Both Customer (`burgonomics-foundation-core`) and Partner (`burgonomics-partner`) applications target native mobile App Store and Play Store releases via Capacitor.

### Build Verification Commands (run from each app repo, or pin with `--prefix <app>`)
```bash
# 1. Web build in STAGING mode (a production build is fail-closed and needs live release env)
npm run build:staging --prefix burgonomics-partner

# 2. Mobile Capacitor bundle (staging) + boot budget
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core

# 3. Sync web assets to native projects (from the app repo directory, after its build)
npx cap sync
```

### Native Permissions & Plugins
Both apps use Capacitor, but they do not ship the same plugin set; each bullet names the app(s) that depend on it:
- `@capacitor/push-notifications`: FCM native push token registration (both apps).
- `@capacitor/geolocation`: Accurate GPS coordinates for delivery address verification (Customer app only, `burgonomics-foundation-core`).
- `@capacitor/haptics`: Tactile feedback (both apps): button presses and cart additions in the Customer app; kitchen-order urgency and notification feedback in the Partner app.
- Support-ticket photo evidence uses a plain web `<input type="file" accept="image/*" multiple>`
  in the customer ticket form (max 3 images), uploaded to Storage under
  `support-evidence/{uid}/{ticketRef}/{file}` — the only path `storage.rules`
  allows. Neither app depends on `@capacitor/camera`, so there
  is no native camera-permission surface for tickets.

---

## 2. Firebase Backend Deployment (`asia-south1`)

Cloud Functions v2, Firestore security rules and Cloud Storage rules are deployed via Firebase CLI. **Every command must name the config and the project explicitly**: `.firebaserc` defaults to the staging project (`burgonomics-7faa8`), so a bare `firebase deploy` ships production work to staging. Production uses `firebase.json` (production-only VPC connector); staging uses `firebase.staging.json` (no connector).

```bash
# PRODUCTION (burgonomics-prod) — run from the repository root
# Deploy Firestore rules & indexes
firebase deploy --config firebase.json --project burgonomics-prod --only firestore

# Deploy Cloud Functions v2
firebase deploy --config firebase.json --project burgonomics-prod --only functions

# Deploy Cloud Storage rules
firebase deploy --config firebase.json --project burgonomics-prod --only storage
```

```bash
# STAGING (burgonomics-7faa8) — run from the repository root
firebase deploy --config firebase.staging.json --project burgonomics-7faa8 --only firestore
firebase deploy --config firebase.staging.json --project burgonomics-7faa8 --only functions
firebase deploy --config firebase.staging.json --project burgonomics-7faa8 --only storage
```

The config split is pinned by `npm run test:deploy-config` (`scripts/firebase-deploy-config.test.mjs`).

---

## 3. Environment Variables & Secret Invariants

| Environment Variable | Target | Description |
|---|---|---|
| `VITE_FIREBASE_API_KEY` | Client App | Firebase Web Client API Key |
| `VITE_FIREBASE_PROJECT_ID` | Client App | Firebase Project ID (`burgonomics-prod` production, `burgonomics-7faa8` staging — never mix) |
| `RAZORPAY_KEY_ID` | Functions / Client | Razorpay Public Key |
| `RAZORPAY_KEY_SECRET` | `functions/.env` | Razorpay Secret Key for HMAC verification |
| `PETPOOJA_APP_KEY` | `functions/.env` | Petpooja API Key |
| `PETPOOJA_APP_SECRET` | `functions/.env` | Petpooja API Secret |
| `PORTER_API_KEY` | `functions/.env` | Porter Logistics API Key (retired; participates only when explicitly re-armed with `PORTER_ENABLED="true"` — full dispatch, no history-only mode) |
| `BORZO_API_KEY` | `functions/.env` | Borzo dispatch API key |
| `BORZO_WEBHOOK_SECRET` | `functions/.env` | Borzo webhook signature secret |
| `SHADOWFAX_API_KEY` | `functions/.env` | Shadowfax dispatch API key |
| `SHADOWFAX_WEBHOOK_SECRET` | `functions/.env` | Shadowfax webhook signature secret |

**How the values reach the runtime.** `functions/src/config/env.ts` reads plain
`process.env`; there is no `defineSecret`, no `runWith({ secrets })` and no
Firebase Secret Manager binding anywhere in the functions bundle. The values
live in `functions/.env` (gitignored and excluded from the upload bundle by
`functions.ignore`), and the Firebase CLI reads that file locally at deploy time
and injects the entries as function environment variables. A deploy from a
checkout without `functions/.env` therefore ships zero variables — copy the file
first and look for `Loaded environment variables from functions\.env` in the CLI
output. Never move these into Secret Manager without also adding `defineSecret`
wiring; the code would not read it.
