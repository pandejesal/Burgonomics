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
```

`npm run build` is `tsc`, so a compile error fails the gate. The functions lane of
`functions-ci.yml` is the authority on the current suite counts.
