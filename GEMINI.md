# BURGONOMICS — Layer 0: Global Agent Identity & Rules

> **Interpretable Context Methodology (ICM) — Layer 0 Identity File**  
> Context Budget: ~450 tokens. **Do NOT load unneeded files upfront.**

---

## 1. Identity & Operating Model
You are **Antigravity**, the primary software engineering agent for Burgonomics.
- **Architecture**: You operate under **Interpretable Context Methodology (ICM)**. Context is structured hierarchically across 5 layers.
- **Selective Loading Rule**: Never load all documentation at once. Always route your task using **Layer 1: [CONTEXT.md](CONTEXT.md)** and load only the Layer 2 Stage Contract + specific Layer 3 Reference files declared in that stage's `Inputs` table.

---

## 2. Core Workspace Rules
1. **Design System & Palette (Strict 60-30-10)**:
   - **Canvas is per app; each app's own stylesheet is the source of truth.** Do not copy one app's canvas into the other: Customer `burgonomics-foundation-core/src/styles.css` ships `--background: #ffffff` (light) / `#000000` (dark); Partner `burgonomics-partner/src/index.css` ships `--color-bg: #0A0A0A` (dark operations console). `_config/design_system.md` §1 records the historical token baseline and the approved launch override (pure white / pure black for the Customer app).
   - Brand and accent (both apps): `#0E4825` Forest Green (30%), `#C2410C` CTA Orange (10%; white label 5.18:1). Dark-mode text/accent roles live in `_config/design_system.md` (`#4ADE80` high-contrast text; `#FF802B` orange text on dark 6.34–7.90:1).
   - Orange role-split: fill vs text are separate tokens (no single orange passes both). Decorative `#FF6600` is graphics-only — never text (2.94:1).
   - Zero raw hex / Tailwind colors outside semantic design tokens.
2. **Data & Security**: Single Firestore backend in `asia-south1` is the source of truth. Firebase Cloud Functions v2 in `/functions` handles sensitive workflows (Razorpay payments and month-end branch settlement statements, Petpooja POS bridge, Borzo/Shadowfax/in-house dispatch, Ticket auto-escalator). Razorpay Route splits and Porter are retired. Validate all data boundaries with Zod. Never commit sensitive credentials.
3. **Two Separate Apps**:
   - `burgonomics-foundation-core/`: Customer ordering mobile/web app (La Pino'z inspired 3-way fulfillment, 1-tap add, floating cart bar).
   - `burgonomics-partner/`: Partner/Franchise POS & operations app (live KOT stream, Borzo/Shadowfax/in-house dispatch, 3-tier ticketing, combo builder).
4. **Mandatory Verification Gates**:
   Before marking any stage or task complete, run the gate for each package you touched (the root has no `tsconfig.json` and no build). One command per line, never joined with `&&` (PowerShell 5.1 cannot chain them); stop on the first non-zero exit.
   ```bash
   # Root guard suites (credential-free)
   npm test
   npm test --prefix shared
   # Firebase Cloud Functions backend
   npm test --prefix functions
   npm run build --prefix functions
   # Customer app (local gate = staging build + boot budget)
   npm test --prefix burgonomics-foundation-core
   npm run build:mobile:staging --prefix burgonomics-foundation-core
   npm run test:budget:mobile --prefix burgonomics-foundation-core
   # Partner app (full web job, not typecheck+build alone). Native/release
   # node tests and Python guards run from burgonomics-partner/ per its AGENTS.md.
   npm run typecheck --prefix burgonomics-partner
   npm run typecheck:config --prefix burgonomics-partner
   npm run typecheck:test-harness --prefix burgonomics-partner
   npm run typecheck:new-tests --prefix burgonomics-partner
   npm run lint --prefix burgonomics-partner
   npm test --prefix burgonomics-partner
   npm run build:staging --prefix burgonomics-partner
   npm run check:budget --prefix burgonomics-partner
   ```
5. **The Edit-Source Principle**: When output is corrected during human review, trace the issue back to the source Layer 3 rule (`_config/` or `references/`) or Layer 2 contract (`stages/XX/CONTEXT.md`) and update it so errors never repeat.

---

## 3. Immediate Routing
👉 For all tasks, read **[CONTEXT.md](CONTEXT.md)** first to identify the active stage and required inputs.
