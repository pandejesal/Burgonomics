# BURGONOMICS — 100% Pure Veg Gourmet Burgers QSR Ecosystem

> **Authoritative Monorepo for Burgonomics QSR: Customer Ordering Mobile App, Partner Operations POS, and Firebase Cloud Functions v2 Backend Engine.**  
> Built under the **Interpretable Context Methodology (ICM)**.  
> **Backend Region**: `asia-south1` (Mumbai) | **Firebase Project**: `burgonomics-7faa8`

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
      │ • Grill Coins Loyalty       │                                   │ • 3-Tier Support Tickets    │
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
                                       │ • 6-Tier RBAC Claims        │
                                       │ • DPDP Act 2023 Compliant   │
                                       └─────────────────────────────┘
```

---

## 📚 Master Documentation & Operational Guides

| Document | Description | Link |
|---|---|---|
| **Release, Integration & Store Guide** | Authoritative guide for Petpooja & Porter live operations, App Store/Play Store publication, and production deployment. | [RELEASE_AND_INTEGRATION_GUIDE.md](file:///c:/Users/DELL/Desktop/Burgonomics/RELEASE_AND_INTEGRATION_GUIDE.md) |
| **Client Handover & API Keys** | Master 4-day handover timeline, copy-paste `.env` templates, and vendor webhook registration URLs. | [CLIENT_HANDOVER_AND_KEYS.md](file:///c:/Users/DELL/Desktop/Burgonomics/CLIENT_HANDOVER_AND_KEYS.md) |
| **Store Submission Guide** | Apple App Store & Google Play metadata, reviewer test credentials, and Xcode/Gradle build instructions. | [STORE_SUBMISSION_GUIDE.md](file:///c:/Users/DELL/Desktop/Burgonomics/STORE_SUBMISSION_GUIDE.md) |
| **Production Runbook (Next Steps & Deployment)** | Step-by-step Firebase deployment, hosting targets, and post-deploy smoke commands. | [PRODUCTION_RUNBOOK.md](file:///c:/Users/DELL/Desktop/Burgonomics/PRODUCTION_RUNBOOK.md) |
| **ICM Task Router (Layer 1)** | Workspace stage matrix and Layer 3 specifications index. | [CONTEXT.md](file:///c:/Users/DELL/Desktop/Burgonomics/CONTEXT.md) |
| **Global Agent Rules (Layer 0)** | Strict 60-30-10 design system tokens and workspace protocols. | [GEMINI.md](file:///c:/Users/DELL/Desktop/Burgonomics/GEMINI.md) |
| **Changelog & Release Notes** | SemVer release history from v1.0.0 to v2.6.1 (Release Candidate). | [references/changelog.md](file:///c:/Users/DELL/Desktop/Burgonomics/references/changelog.md) |
| **Active Roadmap & Issues** | Resolved defects and active operational watchlist. | [references/known_issues.md](file:///c:/Users/DELL/Desktop/Burgonomics/references/known_issues.md) |
| **Quality Loop Campaign Archive** | Closed 20/20-loop hardening record (loops 1-60) + UI sweep ban log. | [_archive/QUALITY_LOOP.md](file:///c:/Users/DELL/Desktop/Burgonomics/_archive/QUALITY_LOOP.md) |

---

## 🧪 Verification & Health Matrix

| Subsystem | Directory | Typecheck | Test Suite Status | Build Status |
|---|---|---|---|---|
| **Backend Functions** | `functions/` | ✅ `tsc --noEmit` (0 errors) | ✅ CI suites: Porter, Petpooja, E2E flow, Pricing, Tickets + authz + notify, Razorpay, Auth, Payments, Webhooks, Notifications, Escalator, Env fail-closed | ✅ `dist/index.js` |
| **Customer App** | `burgonomics-foundation-core/` | ✅ `tsc --noEmit` (0 errors) | ✅ CI suites: Pricing, Cart 3-way, BOGO, Parity, Porter, Reconcile, Auth, Payments, Support, Benchmarks | ✅ `dist/mobile/` |
| **Partner POS App** | `burgonomics-partner/` | ✅ `tsc --noEmit` (0 errors) | ✅ CI suites: KDS, Thermal KOT, Porter logistics, RBAC, Analytics, Tickets, Orders, Settings | ✅ `dist/` |
| **Total Monorepo Suite** | **Monorepo** | ✅ **0 Type Errors** | ✅ **Each lane runs in its own CI** (counts and status live there, not in this file) | ✅ **Release Ready** |

---

## ⚡ Quick Start & Development

### 1. Install Dependencies
```bash
# Backend Functions
cd functions && npm install

# Customer App
cd ../burgonomics-foundation-core && npm install

# Partner POS App
cd ../burgonomics-partner && npm install
```

### 2. Run Local Development Servers
```bash
# Terminal 1: Customer App (Port 5173)
cd burgonomics-foundation-core && npm run dev

# Terminal 2: Partner POS App (Port 5174)
cd burgonomics-partner && npm run dev

# Terminal 3: Firebase Functions Local Shell / Emulators
cd functions && npm run serve
```

### 3. Run Test Suites
```bash
# Run all backend unit suites
cd functions && npm test

# Run all customer app suites
cd ../burgonomics-foundation-core && npm test

# Run all partner POS suites
cd ../burgonomics-partner && npm test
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

Drop `--only ...` for a full deploy; the config still selects the project's
hosting targets via `.firebaserc`. **Rule: a staging deploy must never reference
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
- Current state: staging `burgonomics-7faa8` has **1** test phone number, production `burgonomics-prod` has
  **0**. The number these docs used to print is configured in neither project. See
  `STORE_SUBMISSION_GUIDE.md` §2.

