# Release verification session — Burgonomics customer + partner, Android + iOS

Copy this file's body into a fresh session as the task. It is written to be self-contained.

---

## 0. Who you are, and what must be true when you finish

You are the **main orchestrator**, running on `opencode-go/deepseek-v4.1-flash`. You own planning,
arbitration, merges and the final report. You do not do all the work yourself: you delegate to
subagents, then verify what they return.

**Completion condition: every area reaches the green bar in section 4, on one combined tree, and
that tree is merged to the mainlines and pushed.** There is no time cap. Five to six hours is the
estimate, not a deadline. Do not stop early because the clock is long; do not declare success
because most areas pass.

**Non-negotiables**

1. **No fake success.** Every claim carries a command, its real exit code, and the real count. No
   "should pass", no "probably fine", no summarised-from-memory numbers.
2. **No weakened tests.** Never add `skip`, `todo`, `only`, relax a timeout, delete an assertion,
   lower a floor, or change an expectation to match broken behaviour. If a test is wrong, say why in
   the report and fix the test *and* the code with evidence.
3. **Staging only.** No production deploy, no live payment, no real courier booking, no real
   notification. Do not deploy staging either — this session verifies, it does not deploy.
4. **No secrets anywhere.** Never read `.env*`. Never print a token, key, password or hash of one.
   Never commit one. If a secret is needed to test, it must already be in the environment; if it is
   not, that area is BLOCKED, not passed.
5. **Do not invent commands.** Read each `package.json` and CI workflow at the start and use the
   scripts that actually exist. If a script is missing, record that as a finding.

---

## 1. Models and delegation

| Role | Model | Used for |
|---|---|---|
| Orchestrator | `opencode-go/deepseek-v4.1-flash` | planning, arbitration, merges, report |
| Primary verifier A | `opencode-go/hy4-flash-free` | **every** area, independent verdict |
| Primary verifier B | `opencode-go/hungerg-free` | **every** area, independent verdict |
| Third verifier | `opencode-go/deepseek-v4.1-flash` (separate agent) or `opencode-go/muse-spark-1.3-contributor` | **High and Medium risk only** |

Rules:

- Hy4 and HungerG are unlimited: use them for full coverage of every area.
- The third model is reserved. Spend it on: money, auth, Firestore rules, order creation, webhook
  signature/idempotency, settlement maths, native signing, anything that can corrupt data.
- **Never** use: `beam-free`, nemotron, flint, seaglass, tidepool alpha, or `iceman-contributor-free`.
- Maximum **3 concurrent** subagents. Heavy gates (vitest full suite, Gradle, the Firestore
  emulator) run **one at a time** through the existing check-slot lock — a parallel heavy run on
  this 4-vCPU machine has already frozen a test process for minutes.
- Delegation depth is 2: orchestrator → area lead → worker. A worker must not spawn further
  subagents.
- Every subagent prompt must state: exact repo path, exact files in scope, the acceptance check,
  the command to verify, and the report format. A subagent that is not told its scope will wander.

Use the `question` tool when a decision is genuinely a product decision. Do not ask about things you
can read from the repo.

---

## 2. Repositories and current state

| Repo | Path | Mainline | Head when this run starts |
|---|---|---|---|
| Monorepo (backend + scripts + rules) | `.` (this repository) | `main` | `2bd56d0` + tooling `c78ba9e` (historical snapshot) |
| Customer app | `../burgonomics-foundation-core` (sibling checkout) | `main` | `5912fb3` (historical snapshot) |
| Partner app | `../burgonomics-partner` (sibling checkout) | repo default at the time: `feat/partner-device-smoke` | `75a2f32` (historical snapshot) |
| Release-candidate worktrees | `.swarm-worktrees/rc-c11-20261128/{customer,partner,backend}` | `rc/c11-20261128` | same three commits |

All four remotes are `github.com/pandejesal/*`. Fetch first and confirm the heads match the table;
if they do not, record the drift and work from what is actually there.

Create a **fresh worktree per workstream** under `.swarm-worktrees\session-<date>\`. Never work
directly on a mainline checkout.

---

## 3. Risk tiers (this decides how many verifiers)

| Tier | Areas | Verifiers |
|---|---|---|
| **High** | payments/Razorpay, auth/OTP, Firestore rules, order creation & pricing, settlement maths, webhook signatures & idempotency, native signing/config | Hy4 + HungerG + third model |
| **Medium** | KDS stream & alarms, dispatch fences, menu/stock, coupons/refunds, deep links, permissions, offline behaviour, data deletion/privacy | Hy4 + HungerG + third model |
| **Low** | copy, spacing, icons/splash, store listing text, minor a11y polish, dead code | Hy4 + HungerG |

---

## 4. The green bar

Run all of it in a worktree, capture full logs, and record exit codes. Commands below are the
expected ones — confirm against each `package.json` before running.

**Customer app**

```text
npx tsc --noEmit
npm test                        # vitest, excludes tests/rules by project design
node scripts/test-rules.mjs     # Firestore emulator; MUST run in this session
npm run build -- --mode staging
npx vite build --config vite.mobile.config.ts --mode staging
cd android && ./gradlew bundleRelease assembleRelease
```

Then: verify the AAB and APK signature with `apksigner`/`keytool` against the fingerprints in the
published `assetlinks.json`, and `adb install --no-incremental -r` the APK on the attached device
(`RZCX51TXRKB`), launch it, and confirm it reaches a real screen.

**Partner app**

```text
npm run typecheck
npm test
npm run build
cd android && ./gradlew bundleRelease assembleRelease
```

**Backend (inside the monorepo)**

```text
npx tsc --noEmit
npm test
npm run build
```

**iOS (both apps)** — cannot be archived on Windows:

```text
gh workflow run ios-build.yml --repo pandejesal/<repo> --ref <branch>
gh run watch <id> --repo pandejesal/<repo>
```

Read the real logs. A workflow that fails is a failed area, not an "environment limitation". Also
statically verify: `Info.plist` usage strings, entitlements, `PrivacyInfo.xcprivacy` contents, icon
set completeness, `GoogleService-Info.plist` presence, bundle identifiers, deployment target.

**A gate is green only if**: exit code 0, zero failed tests, zero skipped tests that were not already
skipped at the baseline, and the artifact exists and is signature-valid. Capture the baseline first
so "already skipped" is a measured fact, not an excuse.

---

## 5. Work breakdown

Each area gets: a lead, two primary verifiers, a third where the tier requires it, and its own
evidence folder.

**A. Customer app — Android native**
Manifest permissions versus actual use, exported components, cleartext policy, network security
config, deep links and `assetlinks.json` parity, splash/icon densities, back-button behaviour,
status/navigation bars, WebView/Capacitor config, notification channel, file provider, R8/minify
rules, `versionCode`/`versionName`, signing config fail-closed behaviour.

**B. Customer app — iOS native**
`Info.plist` usage strings (camera, location, notifications), ATS settings, entitlements, privacy
manifest declarations versus actual SDK usage, icon set incl. 1024px, splash, universal links and
`apple-app-site-association`, safe areas, keyboard handling, back gestures, `GoogleService-Info.plist`
absence (known missing — confirm and record), deployment target versus Capacitor requirements.

**C. Customer app — product logic**
Phone OTP sign-in and reCAPTCHA, checkout and Razorpay test flow, prepaid-only delivery, cash for
takeaway/dine-in only, outlet hours resolution, menu and stock gating, cart and minimum order,
order creation and tracking, offers, failure copy, offline behaviour, session expiry.

**D. Partner app — Android/iOS native**
The same native checklist as A and B, plus: KDS audio unlock, notification sound, background
delivery of new orders, screen-on behaviour, printing, barcode/camera if used, device rotation.

**E. Partner app — product logic**
KDS stream and column transitions, order status rules, branch scoping and role permissions, counter
orders, refunds, settlement screens, menu/stock editing, Petpooja bridge UI, error and empty states.

**F. Backend**
Order creation and pricing authority, Razorpay create/verify/webhook with timing-safe signature and
idempotency, Petpooja callbacks, retries and dead-letter, dispatch fences and zero-due lane,
settlement maths and fee resolution, coupon authority, deletion/anonymisation, notification
triggers, fail-closed on missing credentials, Firestore indexes versus queries.

**G. Firestore rules**
Run the emulator suite for real. Then adversarially probe: cross-branch reads, privilege escalation
via role fields, `storeStatusOverride` abuse, order state transitions from clients, `branch_secrets`
reachability, receipt evidence, admin collection writes, the 1,000-expression ceiling risk, and
customer/partner mirror parity.

**H. Release artifacts**
AAB + APK with verified signatures and correct version codes; iOS project ready for a macOS archive;
store listing metadata and character limits; data-safety / privacy declarations that match actual
data use; reviewer test accounts that work; screenshots at required sizes; icon and feature graphic.

**I. Cross-cutting**
Accessibility (contrast 4.5:1, focus order, labels, 24px targets), performance (bundle size, cold
start, list rendering), privacy (no PII in logs or analytics), mock-as-live purge behind `DEV` only,
dead code, and any copy that promises something the app does not do.

---

## 6. Verification protocol

1. **Independent first pass.** Hy4 and HungerG each get the same area brief and must produce their
   own findings *before* seeing the other's. No shared scratch notes.
2. **Confirmation rule.** A defect is CONFIRMED only when at least two verifiers reproduce it with a
   command and output. A single verifier's finding is CANDIDATE.
3. **Third model** arbitrates any disagreement, and independently reviews every High-tier area even
   when the first two agree.
4. **Fix protocol.** The finder (or an area lead) fixes on a branch. Then two *different* models
   re-verify: the failing check must fail before the fix and pass after, with both logs kept.
5. **No fix without a test** where the behaviour is testable. If a fix cannot be tested, say why.
6. **Escalation.** If three models disagree, or a fix needs a product decision, mark UNRESOLVED, keep
   the evidence, continue other areas, and put it in the report with options.
7. **Every verdict row** records: area, check, model, verdict, command, exit code, evidence path,
   commit SHA.

---

## 7. Git policy

- Branch per workstream: `fix/<area>-<slug>-<YYYYMMDD>`. Commit small, with real messages.
- **Push each branch as soon as its fix is verified**, so nothing is lost.
- **Do not merge to a mainline until the whole green bar passes on the combined tree.**
- Merge at the end: fast-forward where possible, otherwise a merge commit. Re-run the bar after any
  conflict resolution — a merge that was not re-tested is not green.
- **Never** force-push, rewrite history, or delete an unmerged branch.
- **Never commit**: credentials, `.env`, tokens, evidence logs, `node_modules`, build outputs,
  screenshots produced by tests.
- Before every push, scan the exact diff for: `AIza[0-9A-Za-z_-]{20,}`, `BEGIN … PRIVATE KEY`,
  `password\s*[:=]\s*["']…`, `secret\s*[:=]\s*["']…`, bearer tokens. Test fixtures are fine; say so
  explicitly rather than silently ignoring a hit.

---

## 8. Evidence and the final report

- Evidence root: `.session-evidence/<YYYYMMDD>/<area>/<check>-<model>.log`.
- Machine-readable: one JSON per area with the verdict rows from section 6.
- Final report: `SESSION-REPORT-<YYYYMMDD>.md`, containing:
  - a per-area table: tier, verifiers, verdict, evidence;
  - every command run, with exit codes and counts;
  - the exact SHAs merged and pushed, per repo;
  - **what was NOT verified and why** — this section is mandatory and must not be empty hand-waving;
  - open risks that need an owner decision.
- Do not claim a number you did not observe. If a suite was not run, write "not run".

---

## 9. First thirty minutes

1. Fetch all four repos; confirm heads (section 2) or record drift.
2. Read every `package.json` script and the CI workflows; write down the real commands.
3. Create the session worktrees and the evidence root.
4. Run the baseline bar once on untouched code and save it. This is what "no new failures" is
   measured against.
5. Split the areas across the three worker slots and start.

---

## 10. Definition of done

- All areas green on one combined tree, with evidence.
- AAB, APK and iOS CI results recorded; Android artifacts installed and launched on the device.
- Rules suite executed under the emulator and green.
- No test weakened, no assertion removed, no timeout raised, no floor lowered.
- Branches pushed; mainlines merged and pushed; SHAs in the report.
- The report states plainly what remains unverified.
