# BURGONOMICS — Functions Backend Layer 0 Entrypoint

This service follows the **Interpretable Context Methodology (ICM)** (arXiv:2603.16021v2) anchored at the repository root.

- **Global Agent Identity & Rules**: See [GEMINI.md](../GEMINI.md)
- **Task Router & Stage Index (Layer 1)**: See [CONTEXT.md](../CONTEXT.md)
- **Global Factory Configuration (Layer 3)**: See [_config/](../_config)
- **Domain Reference Specs (Layer 3)**: See [references/](../references)
- **Stages & Working Artifacts (Layer 2 & 4)**: See [stages/](../stages)

---

## 🚦 Mandatory Verification Gate

Run from this `functions/` directory, one command per line (never joined with
`&&` — PowerShell 5.1 cannot chain commands); stop on the first non-zero exit:

```bash
npm test
npm run build
# Rules lanes: run when firestore.rules, storage.rules or their suites change.
# CI (functions-ci.yml) runs both emulator jobs on every push; they need JDK 21
# and the pinned firebase-tools CLI (15.34.2), with demo project ids only.
npm run test:firestore-rules:all
npm run test:storage-rules
```

CI-only: the rules-mirror drift job is scheduled/manual in `functions-ci.yml`
(it needs network access to the two app repositories). Run it from the
repository root when rules change: `node scripts/firestore-rules-drift.mjs`.

`npm run build` is `tsc`, so a compile error fails the gate. The functions lane of
`functions-ci.yml` is the authority on the current suite counts.
