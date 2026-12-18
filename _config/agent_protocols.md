# BURGONOMICS — Agent Protocols & Quality Governance (Layer 3 Constraint)

> **Factory Configuration**: Interpretable Context Methodology (ICM) workflows, stage transition rules, and the Edit-Source principle.

---

## 1. Selective Loading Protocol
Antigravity must never load the entire documentation base into context upfront. Always:
1. Start at **Layer 1: [CONTEXT.md](../CONTEXT.md)**.
2. Identify the active stage and load only that stage's **Layer 2 Stage Contract** (`stages/XX/CONTEXT.md`).
3. Load only the specific **Layer 3 References** declared in the stage contract's `Inputs` table.

---

## 2. Mandatory Verification Gates

Before completing any task, ticket, or stage, run the gate for every package you
touched. There is no root `tsconfig.json` and no root build, so each package owns
its commands: **one command per line**, never joined with `&&` or `;`
(PowerShell 5.1 cannot chain them) — stop on the first non-zero exit.

```bash
# Root: credential-free guard suites only
npm test
npm test --prefix shared
# Firebase Cloud Functions backend
npm test --prefix functions
npm run build --prefix functions
# Customer app (sibling checkout): local gate = staging build + boot budget
npm test --prefix burgonomics-foundation-core
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core
# Partner app (sibling checkout): the full web-job gate; native/release node
# tests and Python guards run from burgonomics-partner/ per its AGENTS.md
npm run typecheck --prefix burgonomics-partner
npm run typecheck:config --prefix burgonomics-partner
npm run typecheck:test-harness --prefix burgonomics-partner
npm run typecheck:new-tests --prefix burgonomics-partner
npm run lint --prefix burgonomics-partner
npm test --prefix burgonomics-partner
npm run build:staging --prefix burgonomics-partner
npm run check:budget --prefix burgonomics-partner
```

Zero compiler errors and zero test failures are required before code is committed.
The same gate is enforced by CI (`.github/workflows/root-guards.yml` and
`functions-ci.yml`), and the app repos run their own lanes.

---

## 3. The Edit-Source Principle
When human review catches an error, ambiguity, or bug in generated code:
1. Trace the issue back to its source rule in Layer 3 (`_config/` or `references/`) or Layer 2 (`stages/XX/CONTEXT.md`).
2. Update the source rule immediately so that the same mistake can never recur.
