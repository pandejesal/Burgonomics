# BURGONOMICS — Master Agent Instructions & Workspace Entrypoint

This workspace follows the **Interpretable Context Methodology (ICM)** (arXiv:2603.16021v2).

- **Global Agent Identity & Rules**: See [GEMINI.md](GEMINI.md)
- **Task Router & Stage Index (Layer 1)**: See [CONTEXT.md](CONTEXT.md)
- **Global Factory Configuration (Layer 3)**: See [_config/](_config)
- **Domain Reference Specs (Layer 3)**: See [references/](references)
- **Stages & Working Artifacts (Layer 2 & 4)**: See [stages/](stages)

---

## 1. Directory Structure & Verified File Routing

> [!CAUTION]
> **Anti-Hallucination Rule**: Never guess relative paths or invoke `read` on unverified files.
> Always use `glob` or `grep` to confirm file presence before reading.

The project consists of three core codebases and supporting infrastructure:

```
Burgonomics/
├── burgonomics-foundation-core/   # Customer-facing delivery & ordering app (React + Vite + Capacitor; web + Android/iOS)
│   ├── src/                       # Components, screens, navigation, state hooks
│   └── package.json
├── burgonomics-partner/           # Restaurant partner / POS / franchise ops app (React + Vite + Capacitor; web + Android/iOS)
│   ├── src/                       # Live KOT stream, Borzo/Shadowfax/in-house dispatch, ticketing
│   └── package.json
├── functions/                     # Firebase Cloud Functions v2 backend (Node.js / TypeScript)
│   ├── src/                       # Webhooks (Petpooja, Razorpay, Borzo/Shadowfax), triggers
│   └── package.json
├── shared/                        # Shared TS types, geo/date/crypto utilities and pricing constants (workspace package; no Zod contracts; not yet imported at runtime)
│   ├── src/                       # Pricing constants/types pinned by shared/tests/pricing-parity; no runtime imports yet
│   └── package.json
├── firestore.rules                # Single Firestore backend security rules (asia-south1)
├── firestore.indexes.json         # Composite indexes
└── playwright.config.ts           # End-to-end integration and UI sweep tests
```

---

## 2. Multi-Agent Model Specialization

OpenCode and Nexus run with a specialized multi-provider agent fleet:

* **Main Master Orchestrator** (`openai/gpt-6.1-sol`):
  Top-level task planning, architectural contracts, final security review.
* **Complex Backend & Mobile Coder** (`opencode-go/deepseek-v4.1-flash`):
  Modifying Cloud Functions, Firestore transactions, React state hooks.
* **Precision Reviewer & Instruction-Follower** (`opencode/tinsel-alpha-free`, `max`):
  Exact-rule reviews, money/security diffs, and copy/authenticity checks where the brief must be followed literally.
* **Read-Only Large-Context Scout** (`opencode/subq-savant-1.4-free`, `max`):
  Whole-repo inventory, dependency tracing, and "find every remaining X" audits; read-only, never edits.
* **Fast Subagent & Explorer** (`google/antigravity-gemini-3.8-flash`):
  Rapid repository indexing, dependency tracing, subagent test execution, and symbol resolution.
* **Large Context Workhorse** (`minimax/minimax-m3.1-flash`):
  1M-token whole-repo context ingestion, Playwright test suite sweeps, and handover documentation.

---

## 3. Primary Production Mission: Live Petpooja POS & Real-Time KOT Bridge

> [!IMPORTANT]
> **Priority Target**: Transform the Petpooja POS integration from a prototype stub into a bulletproof live production bridge.

1. **Order Push to POS (`functions/src/modules/petpooja/orderPush.ts`; retry worker in `functions/src/modules/petpooja/petpooja.scheduler.ts`; wire client in `functions/src/modules/petpooja/client.ts`)**:
   - Ensure orders placed in the customer app generate structured KOT payloads adhering to Petpooja API specs.
   - Idempotent order tracking: duplicate webhook triggers must not duplicate KOT generation.
   - Retry queue & dead-letter handling: if Petpooja API fails or responds with non-200, orders must transition to `petpoojaStatus: "pending_retry"` with exponential backoff rather than silently dropping.
2. **Item Stock & 86ing Sync (`functions/src/modules/petpooja/item86ingSync.ts`)**:
   - Kitchen 86ing toggled in partner app or received from Petpooja webhooks must instantly update Firestore stock status (`inStock: false`) so customer app disables out-of-stock items in real time.
3. **Live KDS Stream (`burgonomics-partner`)**:
   - The Kitchen Display System (KDS) must stream live incoming orders via Firestore `onSnapshot` with acoustic alert fallback.

---

## 4. Strict Production Hardening: Purge All Mock-As-Live Paths

> [!WARNING]
> The app must function as real production software. Mocks are strictly prohibited in production bundles.

1. **Gate All Mocks Behind DEV**:
   - Any fixture data, mock stores (`MOCK_STORES`), simulated riders, or fake payment signatures must be wrapped strictly inside `if (import.meta.env.DEV) { ... }` or deleted if obsolete.
2. **Real Webhook Signatures & Auth**:
   - Enforce timing-safe HMAC validation on every signing provider's webhook (Razorpay; dispatch providers per their contracts) with `crypto.timingSafeEqual`.
   - Petpooja callbacks are **NOT HMAC-signed**: the vendor sends an unsigned static bearer token (`Authorization: Bearer <token>` or its `x-petpooja-token` header), compared timing-safely by `verifyPetpoojaAuth`. `PETPOOJA_WEBHOOK_TOKENS` (a `restID`→token map) is exclusive once configured; the global `PETPOOJA_WEBHOOK_SECRET` authenticates only while the map is empty. Never treat `PETPOOJA_APP_KEY`/`APP_SECRET` as inbound credentials.
   - All client writes to order states must be gated through server Cloud Functions; never trust client-asserted order totals.
3. **Fail-Closed on Missing Credentials**:
   - If a live API key (Petpooja, Razorpay, FCM) is missing or unconfigured, the service must throw a clear, fail-closed error instead of silently falling back to mock success.

---

## 5. Nexus Autonomous Self-Healing & Git Worktree Execution

Nexus operates autonomously with the following constraints:

1. **Isolated Worktrees**:
   - All feature fixes, refactors, and test repairs must run in `.swarm-worktrees` without creating unstaged collisions on `main` (`master` was renamed on 2026-11-28; `main` is the only long-lived branch).
2. **Self-Healing Loop (Up to 400 Retries)**:
   - When a test fails during a task run, Nexus transfers error context to `deepseek-v4.1-flash` and `gemini-3.8-flash` to diagnose, edit, and re-run until green.
3. **Mandatory Verification Gate**:
   - Before committing any branch or merging a PR, run the gate for the package(s) you touched. There is no root `tsconfig.json` and no root build, so the old single `npx tsc --noEmit ; npx vitest run ; npm run build` line could never run at the root — each package owns its gate. One command per line, never joined with `&&` (PowerShell 5.1 cannot chain them); stop on the first non-zero exit:
     ```bash
     # Root: credential-free guard suites only (no typecheck/build at the root)
     npm test
     npm test --prefix shared
     # Firebase Cloud Functions backend
     npm test --prefix functions
     npm run build --prefix functions
     # Customer app (sibling checkout with its own package) - local gate is the
     # staging build + boot budget, not a production build
     npm test --prefix burgonomics-foundation-core
     npm run build:mobile:staging --prefix burgonomics-foundation-core
     npm run test:budget:mobile --prefix burgonomics-foundation-core
     # Partner app (sibling checkout): full web job, not typecheck+build alone.
     # Native/release node tests and Python guards (same lanes as its AGENTS.md):
     # run these from burgonomics-partner/ - `python` on Windows if python3 is not on PATH.
     npm run typecheck --prefix burgonomics-partner
     npm run typecheck:config --prefix burgonomics-partner
     npm run typecheck:test-harness --prefix burgonomics-partner
     npm run typecheck:new-tests --prefix burgonomics-partner
     npm run lint --prefix burgonomics-partner
     npm test --prefix burgonomics-partner
     npm run build:staging --prefix burgonomics-partner
     npm run check:budget --prefix burgonomics-partner
     node --test "scripts/*.test.cjs" "scripts/*.test.mjs" "tests/rules-mirror.workflow.test.mjs"
     python3 -m unittest discover -s scripts -p "test_*.py"
     ```
   - Run only the package lanes the change touches; CI runs all of them (`functions-ci.yml`, `root-guards.yml`, and each app repo's own CI).
   - Must be approved by Reviewer (`opencode/tinsel-alpha-free`) before merge.
