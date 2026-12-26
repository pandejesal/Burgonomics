# Burgonomics — two-day autonomous program (2026-12-26 → 2026-12-28)

Owner instruction: keep working for two days using free models only — `agycli` (Gemini
Helium + Hydrogen subagents) for implementation and audits, `aistudio` (free Gemini) and
the `gemini` app for second opinions on diffs and docs. Do not spend money, do not deploy
to production, do not create orders/payments/bookings, do not invent a vendor fact.

## Hard rules
- Free models only. No paid model calls, no new subscriptions.
- Never touch production: no `firebase deploy`, no live orders/payments/KOT/86ing, no Borzo
  or Shadowfax booking, no Razorpay live calls that move money. Read-only live checks are
  allowed only where the repo already documents them.
- Owner-only items stay owner-only. If a promise needs a credential, console approval,
  vendor answer, device or money, mark it `BLOCKED-OWNER` with the exact ask; do not fake it.
- Never weaken authz, fail-closed behaviour, or a money guard to make a test pass.
- One logical change per commit, per repo done separately (root, partner, customer).
- Every commit must pass the touched package's gate before it is pushed.
- If CI goes red on our commit, fixing it is the top priority of the next cycle.

## State files
- `references/promise_ledger_2026-12-26.md` — the 102-promise ledger (source of truth).
- `references/promise_gap_fixes_2026-12-26.md` — what the first gap run closed (when it lands).
- `references/two_day_state.md` — cycle log: date, item, result, commit sha, gate counts.

## Queue (take the first item that is PENDING; skip BLOCKED-OWNER)
### Wave A — finish and land the promise-gap run
A1. Wait for the running agy job (promise ledger + gap fixes). Review its diff, run the
    gates myself, commit each repo, push, watch CI to green.
A2. Verify every claim in `promise_gap_fixes_2026-12-26.md` against the code; correct any
    overstatement in the ledger.

### Wave B — missing code promises (buildable)
B1. P-66 franchise-lead intake (customer form + schema + rules/rules test).
B2. P-67 `POST /api/error-report` redacted beacon route (rate-limited, PII-safe, tested).
B3. P-69 customer phone-change flow (server-verified OTP change, idempotent, tested).
B4. P-70 partner staff PIN sign-in exchange (hashed PIN, lockout, custom token; tested).
B5. P-74 server-side age gate where `dateOfBirth` exists (fail-closed, tested).

### Wave C — partial promises that are code-side
C1. P-17 stop the partner menu client from auto-running the POS sync on mount.
C2. P-51 finish Zod validation on the remaining mutating POST routes.
C3. P-55 device notification controls: implement the contract or correct the promise.
C4. P-57 drop `products.costPrice` and legacy private fields from public docs.
C5. P-71 admin system tabs: real reads or honest "not available" (no fake metrics).
C6. P-77 test-tooling residuals (emulator exclude completeness, markdown scan, hash pins).
C7. P-79/P-82/P-83/P-84/P-85 residuals: fix the ones that are code-side; document the rest.
C8. P-42 build hygiene: R8/minify decision per release lane, `.xcscheme`, AAB size work.

### Wave D — adversarial re-audit (agy hydrogen, plan first then accept-edits)
D1. Money paths: payments, refunds, coupons, settlements, payouts, GST.
D2. Authz: rules + staff scope + identity pin + App Check enrolment (keep enforcement off).
D3. Dispatch: Borzo/Shadowfax/in-house state machine, stale clocks, reconcilers.
D4. Customer/partner honesty: offline states, price drift, permission-denied, mock gates.
D5. Docs truth: every "verified/delivered" sentence must have evidence; fix or downgrade.

### Wave E — daily close-out (each day, last cycle)
E1. Refresh the ledger statuses; run all gates; push; watch CI.
E2. Write a 10-line daily report in `references/two_day_state.md` (done / blocked / next).

## Cycle protocol (each automation run)
1. Read this file and `references/two_day_state.md`.
2. If an agy job is still running, do not start a second one; check its progress, then stop.
3. Pick the first PENDING queue item. Delegate it to `agycli` (Helium, xhigh, accept-edits)
   with a self-contained prompt: files in scope, acceptance criteria, the exact gate
   commands, and "do not commit". Keep each task small enough to finish in one cycle.
4. Review the diff myself. For money/authz/rules diffs, get a second opinion from
   `aistudio` (free) before committing.
5. Run the touched gates. Commit. Push. Note the sha and counts in the state file.
6. If blocked on an owner input, mark `BLOCKED-OWNER` and move to the next item.
7. Never leave the tree dirty at the end of a cycle.

## Automation
- Recurring prompt every 2 hours to this session (id recorded in `two_day_state.md`).
- At +48 h a final cycle writes the summary and deletes the recurring automation.
