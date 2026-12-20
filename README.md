# BURGONOMICS — 100% Pure Veg Gourmet Burgers QSR Ecosystem

> **Authoritative Monorepo for Burgonomics QSR: Customer Ordering Mobile App, Partner Operations POS, and Firebase Cloud Functions v2 Backend Engine.**  
> Built under the **Interpretable Context Methodology (ICM)**.  
> **Backend Region**: `asia-south1` (Mumbai) | **Firebase Projects**: production `burgonomics-prod` · staging `burgonomics-7faa8`

---

## 📱 Ecosystem Architecture

Burgonomics is architected as two dedicated applications backed by a single authoritative cloud engine:

```
                               ┌──────────────────────────────────────────────┐
                               │             BURGONOMICS ECOSYSTEM            │
                               └──────────────────────┬───────────────────────┘
                                                      │
                     ┌────────────────────────────────┴────────────────────────────────┐
                     ▼                                                                 ▼
      ┌─────────────────────────────┐                                   ┌─────────────────────────────┐
      │  CUSTOMER ORDERING APP      │                                   │    PARTNER POS & OPS APP    │
      │ `burgonomics-foundation-`   │                                   │    `burgonomics-partner/`   │
      │ `core/`                     │                                   │                             │
      │ ─────────────────────────── │                                   │ ─────────────────────────── │
      │ • 3-Way Fulfillment:        │                                   │ • Live KDS Kitchen Orders   │
      │   Delivery, Takeaway, DineIn│                                   │ • Loud Audio Alarm          │
      │ • 1-Tap Quick Add & MiniCart│                                   │ • 1-Tap Petpooja KOT Push   │
      │ • Razorpay / UPI / Cards    │                                   │ • Borzo/Shadowfax Dispatch  │
      │ • Offers & Coupons          │                                   │ • 3-Tier Support Tickets    │
      │ • Live Order Tracking       │                                   │ • Franchise Settlement     │
      └──────────────┬──────────────┘                                   └──────────────┬──────────────┘
                     │                                                                 │
                     └────────────────────────────────┬────────────────────────────────┘
                                                      │
                                                      ▼
                                       ┌─────────────────────────────┐
                                       │   FIREBASE CLOUD FUNCTIONS  │
                                       │   v2 ENGINE (`functions/`)  │
                                       │ ─────────────────────────── │
                                       │ • Server Pricing & 5% GST   │
                                       │ • Central Razorpay & 5%+GST │
                                       │ • Petpooja POS Menu/86ing   │
                                       │ • Borzo/Shadowfax Dispatch  │
                                       │ • 3-Tier Auto-Escalator     │
                                       │ • FCM Topic Push Alerts     │
                                       └──────────────┬──────────────┘
                                                      │
                                                      ▼
                                       ┌─────────────────────────────┐
                                       │     FIRESTORE DATABASE      │
                                       │        `asia-south1`        │
                                       │ ─────────────────────────── │
                                       │ • Single Source of Truth    │
                                       │ • Registry RBAC (8 Roles)   │
                                       │ • DPDP Act 2023 Compliant   │
                                       └─────────────────────────────┘
```

---

## 📚 Master Documentation & Operational Guides

| Document | Description | Link |
|---|---|---|
| **Release, Integration & Store Guide** | Authoritative guide for Petpooja delivery operations, App Store/Play Store publication, and production deployment. | [RELEASE_AND_INTEGRATION_GUIDE.md](RELEASE_AND_INTEGRATION_GUIDE.md) |
| **Production Runbook** | Deployment lanes, outlet linking, and post-deploy smoke commands. | [PRODUCTION_RUNBOOK.md](PRODUCTION_RUNBOOK.md) |
| **Production Handoff** | Go-live checklist, secret locations, and owner-owned launch inputs. | [PRODUCTION_HANDOFF.md](PRODUCTION_HANDOFF.md) |
| **Client Handover Pack** | Owner facts still to supply (legal, credentials, store inputs). | [client-handover/OWNER_INFO_NEEDED.md](client-handover/OWNER_INFO_NEEDED.md) |
| **Signed Release Builds** | Signed release-build artifacts and their SHA-256 hashes. | [client-handover/release-builds/2026-12-17/README.md](client-handover/release-builds/2026-12-17/README.md) |
| **Store Submission Guide** | Apple App Store & Google Play metadata, reviewer test credentials, and Xcode/Gradle build instructions. | [STORE_SUBMISSION_GUIDE.md](STORE_SUBMISSION_GUIDE.md) |
| **ICM Task Router (Layer 1)** | Workspace stage matrix and Layer 3 specifications index. | [CONTEXT.md](CONTEXT.md) |
| **Global Agent Rules (Layer 0)** | Strict 60-30-10 design system tokens and workspace protocols. | [GEMINI.md](GEMINI.md) |
| **Changelog & Release Notes** | Release history and the recorded legal/entity facts. | [references/changelog.md](references/changelog.md) |
| **Active Roadmap & Issues** | Resolved defects and active operational watchlist. | [references/known_issues.md](references/known_issues.md) |
| **Quality Loop Campaign Archive** | Closed 20/20-loop hardening record (loops 1-60) + UI sweep ban log. | [_archive/QUALITY_LOOP.md](_archive/QUALITY_LOOP.md) |

> The client handover/API-key worksheet is kept **outside git** on the release
> workstation (`_secrets/`) by design; this repository never links to it and no
> credential lives in a tracked file.

Access control is RBAC on the `admins/{uid}` registry (the sole role and scope
authority for Firestore rules and Express), and there are exactly **8 canonical roles**:
`brand_owner`, `developer`, `support`, `regional_manager`, `branch_owner`,
`branch_staff`, `driver`, `customer`. The same role strings are assigned as custom
claims, but claims are never consulted for Firestore or Express authorization. The
canonical list lives in `references/rbac.md` and in `firestore.rules`
(`brandRoles()` / `staffRoles()`); legacy names are aliases, never stored roles.

---

## 🧪 Verification & Health Matrix

| Subsystem | Directory | Typecheck | Test Suite Status | Build Status |
|---|---|---|---|---|
| **Backend Functions** | `functions/` | ✅ `tsc --noEmit` (0 errors) | ✅ CI suites: Petpooja, E2E flow, Pricing, Tickets + authz + notify, Razorpay, Auth, Payments, Webhooks, Notifications, Escalator, Env fail-closed; legacy Porter adapter (retired) | ✅ `dist/index.js` |
| **Customer App** | `burgonomics-foundation-core/` | ✅ `tsc --noEmit` (0 errors) | ✅ CI suites: Pricing, Cart 3-way, BOGO, Parity, Reconcile, Auth, Payments, Support, Benchmarks; legacy Porter (retired) | ✅ `dist/mobile/` |
| **Partner POS App** | `burgonomics-partner/` | ✅ `tsc --noEmit` (0 errors) | ✅ CI suites: KDS, Thermal KOT, RBAC, Analytics, Tickets, Orders, Settings; legacy Porter logistics (retired) | ✅ `dist/` |
| **Total Monorepo Suite** | **Monorepo** | ✅ **0 Type Errors** | ✅ **Each lane runs in its own CI** (counts and status live there, not in this file) | 🚧 **Not release-ready — external blockers open** |

> **Not "Release Ready".** Code gates and CI suites are green, but production
> launch is blocked on owner/external items that no local build can close —
> FSSAI licence numbers, live Petpooja merchant keys and vendor-side callback
> registration, live Razorpay keys/webhooks, Borzo/Shadowfax contracts and
> credentials, APNs/VAPID push credentials, Apple/Play signing and store
> submission, and the support-email/legal sign-off. The current list lives in
> [PRODUCTION_HANDOFF.md](PRODUCTION_HANDOFF.md) §4,
> [client-handover/OWNER_INFO_NEEDED.md](client-handover/OWNER_INFO_NEEDED.md) and
> [references/accepted-residuals.md](references/accepted-residuals.md). Do not
> describe the platform as release-ready until those are signed off.

---

## ⚡ Quick Start & Development

Every command below runs from the repository root and names its package with
`--prefix`; run **one command per line** (PowerShell 5.1 cannot chain with `&&`).

### 1. Install Dependencies
```bash
# Backend Functions
npm install --prefix functions

# Customer App
npm install --prefix burgonomics-foundation-core

# Partner POS App
npm ci --ignore-scripts --prefix burgonomics-partner
```

### 2. Run Local Development Servers
```bash
# Terminal 1: Customer App (Port 5173)
npm run dev --prefix burgonomics-foundation-core

# Terminal 2: Partner POS App (Port 5174)
npm run dev --prefix burgonomics-partner

# Terminal 3: Firebase Functions Local Shell / Emulators
npm run serve --prefix functions
```

### 3. Run Test Suites
```bash
# Credential-free root guard suites (deploy configs, scripts, docs contracts)
npm test

# Shared schemas + pricing contracts
npm test --prefix shared

# Run all backend unit suites
npm test --prefix functions

# Run all customer app suites
npm test --prefix burgonomics-foundation-core

# Run all partner POS suites
npm test --prefix burgonomics-partner
```

Test counts grow with every hardening lane, so this file states which suites run
and lets each lane's CI be the authority on its count — no stale total is
recorded here.

### 4. Deploy to Firebase — pick the config that matches the project

`.firebaserc` defaults to staging (`burgonomics-7faa8`), so **always name both the
config and the project**. The two configs are not interchangeable:

| Config | Project | VPC connector |
|---|---|---|
| `firebase.json` | production (`burgonomics-prod`, alias `production`) | yes — prod connector, `ALL_TRAFFIC` egress for Petpooja IP whitelisting |
| `firebase.staging.json` | staging (`burgonomics-7faa8`) | none — staging has no connector |

```bash
# Production (from the repo root). The predeploy hook builds functions.
npx firebase-tools deploy --config firebase.json -P production --only functions,firestore,storage
npx firebase-tools deploy --config firebase.json -P production --only hosting:burgonomics-app,hosting:burgonomics-partner

# Staging — NEVER use firebase.json here; it points at a production VPC resource.
npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 --only functions,firestore,storage
npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 --only hosting:burgonomics-app,hosting:burgonomics-partner
```

**Never drop `--only` on a production deploy.** Each scope is deployed by its own
lane, and hosting is never part of a functions/rules deploy: ship hosting only through
`.github/workflows/deploy-hosting.yml`, or by hand with `--only hosting` **after**
`node scripts/validate-mobile-hosting.cjs` passes (AASA + assetlinks + ignore globs) —
the lane also runs `scripts/verify-live-hosting.mjs` against the live sites afterwards.
**Rule: a staging deploy must never reference
a `burgonomics-prod` resource** — no connector, NAT, IP, or hardcoded project id.
Guard it with `npm run test:deploy-config` (`node --test scripts/firebase-deploy-config.test.mjs`).

The manual production lane (`deploy-production.yml`) exposes the same surface
through its `deploy_scope` input: `functions`, `firestore`, `storage` (rules
only) or `both`. Hosting is its own lane (`deploy-hosting.yml`), never part of
the functions deploy. The credential-free guard suites run with `npm test`
(root) and `npm test --prefix shared`.

---

## 🛡️ Store Reviewer Demo Credentials

- No reviewer phone number, fixed code or password is written in this repository. They live in the team's
  secure store (`_secrets\` on the release workstation and the Burgonomics password manager) and are entered
  directly into App Store Connect / Google Play Console.
- Current counts, dates and OTP verification state live in ONE place: `STORE_SUBMISSION_GUIDE.md` §2.
  This README deliberately states no test-number count — a live Firebase Auth fact copied here went
  stale once and contradicted the guide. Read the guide before every submission.

