# Petpooja DeepSeek V4.1 Flash Review — Addendum (2026-12-15)

**Model/provider:** `opendesign-go/deepseek-v4.1-flash` (OpenDesign Go Plan)
**Subagents:** 6 read-only reviews (2 architects, 4 reviewers), all completed.
**Scope:** verification and fix design for `PETPOOJA_SCOUT_WAVE_2026-12-15.md` findings, deploy/CI/test-runner gaps, and an independent second opinion on ranking.
**Changes made:** None. No code edits, no deploy, no vendor email, no secrets opened/printed.

---

## 1. Consensus verdict

The DeepSeek reviewers independently reproduced **almost all** of the consolidated findings at current HEAD and confirmed the overall ranking is sound, with several corrections and new defects:

- **Confirmed strong P0s:** #1 exclusive-GST fence, #4 outlet-identity split-brain, #6 KOT queue durability gaps, #11 delist/prune guard bypasses, #13 `includes()` status mis-mapping.
- **Confirmed conditional/severity-adjusted:** #2 strict-mode fallback is real but latent (P1); #3 global-secret/unscoped callback is real (P0 for unscoped legacy cancel/COD path; P1 for global token → unmapped outlet); #5 is a process/config P0 rather than a code defect; #9/#10/#12 are P1 operator-integrity risks; #25 belongs in P2.
- **#6 should rank higher than #3/#5** — it is the only P0 that strands paid orders with no queue and no operator surface, independent of credentials or legacy data.
- **Duplication to fix once, not separately:** #2/#4 share call sites; #7/#14/#20 terminate in the same unrecoverable `blocked_configuration` state; #8/#41 are the same ack-identity class; #11/#16 overlap the stock fence; #9/#25 overlap missing status-reader fields; #3/#26 are one attack chain.

### Corrections to the scout report

1. **#6 emphasis:** Verify lane *does* queue on an ordinary POS failure (`pushOrderToPetpooja` catch writes `pending_retry`). The true stranding paths are (a) crash/timeout between confirm commit and inline push, (b) disabled bridge (`PetpoojaDisabledError` thrown before any write) on verify/cash lanes, (c) push-claim transaction failure returning `false` with no write, and (d) cash/walk-in orders born with no `petpoojaStatus` and no trigger in production.
2. **#8 scope is worse than “majority”:** Vendor §16.3 evidence shows empty `orderID` under all 13 sandbox request shapes, so virtually every order has no stored `petpoojaOrderId`; the id-less `manual_required` path is the normal path. The cancel ack also lacks the `code >= 400` veto the KOT path has.
3. **#27 token-parse leak sub-claim refuted:** Node JSON parse errors do not echo input; the repo’s custom throws are constant strings. The rest of #27 is confirmed, and the `BURGONOMICS_ENV=dev` hole is worse than reported.
4. **#5:** Production runtime already boots and is tested in `PETPOOJA_ONLY=true`; the gap is CI workflow/profile/env propagation + scheduler/trigger gating. Staging only requires OTP, not live Razorpay keys.
5. **#30:** Partner UI button is now `import.meta.env.DEV`-gated, so no production bundle entry point; the server route remains registered, `branch_staff`-callable, and faulty.
6. **#20:** “Silent dead end” is overstated — alerts do fire at 2m/5m for `blocked_configuration`; recovery/auto-requeue is what is missing.
7. **#22:** Terminal-order paging is normally bounded by scheduler terminal retirement (unbounded only while workers are undeployed or for non-`pending_retry` states).
8. **#17:** Header-in-digest bypass is moot while vendor sends no headers; the sharper issue is legitimate identical stock re-toggle (OFF → relist → OFF within 30 min) receiving 409.

### New defects found by DeepSeek reviewers (not in original report)

1. **Customer-side 5% undercharge on ex-GST menus.** `pricing.engine.ts:742-787` never reads `petpoojaTaxInclusive`; the storefront sells POS ex-GST shelf prices as if GST-inclusive. Same root cause as #1, opposite money direction — fixing only the KOT fence can leave customers undercharged.
2. **`tax_inclusive: null`/undecodable treated as inclusive.** `menuSyncWebhook.ts:1161` records `null`; `orderPush.ts:1057-1063` falls through to `return true`, so an ex-GST item with unparseable flag gets no `item_tax` and no added tax, the total reconciles, and the #1 fence never fires (silent under-collection).
3. **`petpoojaTaxUnsupported` has no production consumer.** Set at `menuSyncWebhook.ts:1175-1179`, persisted at `:1299`, read only by `testRunner.ts:754`. Items the sync declares tax-unrepresentable stay orderable and are pushed with branch tax rows.
4. **Production topology makes cash/walk-in KOTs structurally impossible today.** With only `functions:api` deployed, the Firestore create/accept triggers never run; POS-originated cancels also leave coupon/courier cleanups undrained because the cancel worker isn't deployed.
5. **Sandbox evidence does not cover the production money path.** `testRunner.ts:477` allocates tax by captured rates; production `orderPush.ts:1172-1174` uses equal weights (`branchTaxes.map(() => 1)`); runner has no equivalent of the production total fence. This is why vendor PASS evidence can coexist with #1/#45.
6. **`orderID` is empty under all 13 request shapes** (vendor §16.3), so `petpoojaOrderId` is never stored and `resolveOrderByPosOrderId` / POS-binding mismatch / different-POS-id KOT branch are dead for effectively 100% of orders — relevant to #3/#8/#18/#29/#41 scoping.
7. **`BURGONOMICS_ENV=dev` on `burgonomics-prod` disables every production guard** — URL/dev-host/mock checks, `BRANCH_SECRETS_STRICT` requirement, and the testRunner production refusal. A project-identity check missing on the `dev` branch of `assertProductionKeys` allows a prod-project deploy to boot unguarded.
8. **`mirrorStoreOutletIds` lets a store document rewrite `branch_secrets` for its named branch with no uniqueness or ownership check.** Brand-only store rules apply no field mask to `partnerBranchId`/`petpoojaRestId`, and the Admin SDK trigger runs without rules; a store doc naming branch B while carrying branch A's rest code repoints B's inbound identity.
9. **Typed lookup failure missing everywhere (cross-cutting).** `branchSecrets`, `privateOutletIds`, and `findBranchIdByPetpoojaStoreId` collapse read errors into empty/null; callers map the same 5-second Firestore blip to five different outcomes (`p0_critical` 503, non-retryable cancel block, parked HTTP 200, `unlinkedOutlet`). Introduce a shared `LookupResult<T>` and default `503 + release replay claim`.

---

## 2. Safe fix sequencing (respecting dependencies)

### Phase 1 — money-neutral honesty and safety, no money-model behavior change
1. **Fix store-only mirror + canonicalisation (#4a) BEFORE removing legacy fallbacks (#2).** Otherwise strict mode + legacy fallback removal turns storefront-linked outlets into “no linked outlet” paid-order blackout. Config: write `petpoojaStoreId` alongside `petpoojaRestId`, add uniqueness/ownership check on mirror, coalesce with conflict refusal, backfill live bindings.
2. **#27 / F1 production guard hardening:** reject `burgonomics-prod` with any non-production declaration at top of `assertProductionKeys`; add project check in testRunner; URL `https:` + host allowlist + redirect refusal; trim secrets; require credential trio; exact boolean kill switch / throw on invalid in production; require stock URL iff enabled.
3. **#13 exact status table:** numeric codes first, then denylist (`NOT_*`, `WAITING*`, `*_PENDING`, `UNDELIVERED`, `UNKNOWN`) and exact positive tokens. Test `"WAITING FOR ACCEPTANCE"`, `"NOT_DELIVERED"`, `"DELIVERY_PENDING"` produce no COD settlement write.
4. **#9/#25 status truth:** typed `unlinked` vs `unavailable` (503 on all reads failed), expose `catalogueReady/availabilityWarning/prune` and staleness; manual sync returns readiness; badge amber degraded/stale; logs no fabricated `COMPLETED`/timestamps; per-store queries. Add first-ever status tests.
5. **#32/#25 ingestion truth (menu sync):** validate missing `itemname`, caps, dedupe raw item IDs, truthful created/updated/deleted, preserve partial counts, single log row, ingest faults → 503 not 400, undefined-rejection in test fake; replace per-item transactions with one `tx.getAll` per chunk.
6. **#24 packaging honesty-only:** partial keys merge instead of clobber, `NONE`+0 understood, multi-entry matched outlet, bounds/census; do NOT flip `understood` for tax-on-packing yet (money decision).
7. **#19/#41 ticket truth & ack data minimization:** catalog-derived printed names, full address composition, `fulfillmentInstructions`, delivery-only email/GPS, sanitize/cap fields; store whitelisted ack summary instead of raw vendor body on customer-readable order; normalize status case in contradiction checks; test describePetpoojaSyncOutcome.
8. **#30 testRunner fail-closed:** refuse/rename `cancel-refund-sync` so it never creates a live ticket unless explicitly implemented via cancel endpoint; remove `branch_staff` role; stable idempotency / retries 0; honest mock `simulated:true` / null id; audit; fix missing branchId wiring; add tests. (UI entry is DEV-gated already.)

### Phase 2 — state integrity (requires rules + workflow profile + worker deployment coordination)
9. **#5 workflow profile:** add `profile: full | petpooja_only`, gate Razorpay/OTP, write `PETPOOJA_ONLY`, `PETPOOJA_WEBHOOK_TOKENS`, `PETPOOJA_STOCK_PUSH_ENABLED`, `PETPOOJA_REQUIRE_REPLAY_HEADERS`, alert webhooks; deploy explicit function list; add `needs: test` job to both deploy lanes; non-Petpooja schedulers/triggers early-return when `petpoojaOnly` (wrapper, not conditional exports); boot assertion if petpoojaOnly + payouts enabled. `hourlyPetpoojaMenuSync` inclusion waits on pull-retirement decision.
10. **#6/#7/#20/#21 queue parity & admission:**
    - Share `webhookConfirmPosSyncFields` and stamp `pending_retry` inside verify confirm, cash create, and walk-in create (walk-in policy decision: create vs accept).
    - `orderPush.ts:2732` throw typed `PETPOOJA_CLAIM_UNAVAILABLE` rather than silent `false`; scheduler releases claims on non-busy `false` when still ours.
    - Admission gate inside push claim transaction (reuse `assertKitchenAdmissionPaid` predicates); unpaid refusal writes **nothing** so later payment queues normally.
    - Typed `PetpoojaFinancialError`/code for financial/tax/no-items/missing-config errors → immediate structural park instead of 75m retry burn; allow reconciled ₹0; block item-less KOT.
    - Scheduler: claim per-chunk or return never-sent stale `processing` rows to `pending_retry`; deadline guard; claim failure doesn't skip dead-letter/terminal lanes; snapshot scan/claim faults; fail closed without transactions; shared lease parser.
11. **#8/#28 cancel flow (safe half only now):**
    - `readPosCancelAck`: add `code >= 400` veto + case-insensitive contradiction check; missing/wrong status handling consistent; classify vetoed success as manual/terminal without retry loop; stop writing cancelled fields/POS id into `manual_required`.
    - Count cancel attempts at claim time so result-write failure cannot POST forever without dead-letter; typed lookup/config error classification; ordered due-cancels paging; retire outbound intent when POS cancels; alert delivery retry marker; thread correct reason classes; add mock/live context guard.
    - **Do NOT** accept echoed `clientorderID` + `status:"-1"` as closure proof without vendor confirmation — vendor echoes ids without validating them; doing so could mark cancellations complete while kitchen keeps cooking.
12. **#17/#18/#29/#40/#41 webhook & resolver integrity:**
    - Replay guard: owner-scoped awaited release via claim owner; separate in-flight lease vs completed record; remove timestamp/event headers from digest; align TTL; audit duplicate refusals; real-app mount test. Duplicate response 200-vs-409 needs vendor retry answer; for vendor pushes, do **not** return 409/503 blindly until retry semantics confirmed.
    - Order webhook: typed outcome enum audit (applied/parked/replay-ignored/terminal-conflict), include `orderID` aliases, 503 on transient lookup + release claim, rethrow on park-write failure, hash park doc with history, add review/drain surface.
    - Callback acceptance clears `petpoojaAmbiguousProcessing`, `kotSyncFailed`, `petpoojaAcceptedUnrecorded`, records covered resolution; ambiguous retry lane becomes transaction; outcome instead of `reused: !pushed`; page POS-id lookup.
    - Stock webhook: typed lookup unavailable → 503/no park; single fresh tx decision; legacy product fallback query; one addon→products scan per request, isolate matches; refuse delisted resurrection with alert; census unknown flags/dropped ids; quarantine resolution.
13. **#10/#11/#16 menu-sync state integrity:** per-branch lease (rule mask/explicit deny + kill switch); ack claim + bound honour check + transactional stamp; dedupe feed IDs; denominator pre-run owned catalogue; restores independent of refusal; all-skipped non-success; preserve partial counts; always one log row; divergence fence skipped in vendor-managed mode, want-aware fence, CAS resolve, timer/webhook ledger reconciliation; rules mask for guard fields + brand-only `POST /petpooja/delistBaselineAck` in same release; partner `retries:0`/longer timeout.
14. **#3 token/scope (staged rollout, not a flat 401):** outer flow: when token map configured, deny global fallback for unmapped/restID-less payloads only after all linked outlets have token entries (or park/alert transition); thread verified scope into handlers; require handler-visible scope for legacy `order_id`; audit scope. Avoid hard 401 on all outlet-less callbacks without rollout plan — can cause vendor retry exhaustion/webhook disable; prefer park + review during transition.
15. **#15 store status + #42:** GET mirrors UPDATE fail-closed discipline; clear legacy override on POS reopen; union private+public claimants and validate via `resolveStoreOutletIds`; in-tx linkage recheck; typed lookup errors → 503 not 404/409; alias-form search; event kind/outcome.
16. **#26 privacy/#38-#39 rules/audit:** remove public `menu-scope` or gate (no caller in repo); stop writing `restId` to products/stores; backfill/verify legacy branch credential map zero hits; explicit deny tripwires for stock_hints/webhook_replays/cancel obligations; deterministic snapshot IDs; cap/sanitize audit fields + unauth audit skip; retention policies/TTL backfill; trim log restId/vendor text.
17. **#27 config/docs:** per-operation URL requirements (`MENU_URL` only for enabled pull; default flag preserves behavior), pull identity check when identity present; `.env.example`/runbook/reference rewrite.

---

## 3. Items requiring owner or vendor decision before code

| Decision | Why it blocks |
|---|---|
| Ex-GST money model (#1) | Making the pricing engine add GST raises customer-facing prices ~5% and must clear/keep `petpoojaTaxInclusive` consistently; converting menu prices must clear the flag or contradict vendor billing. Need owner + vendor ruling on mixed inclusive/exclusive baskets. |
| Cancel of id-less ticket (#8) | Accept echoed client ref as proof? Vendor echoes ids without validating; wrong acceptance marks cancel complete while kitchen cooks. Need real ack capture + vendor confirmation. Safe ack-veto/copy fixes can ship independently. |
| `autoTurnOnTime` format (#12) | Timestamp format/timezone undocumented; mis-parse could relist a POS-86'd item (oversell). Capture real pushes + census first; do not set `disabledUntil` on assumed format. |
| Menu-sync busy response (#10) | Should a concurrent vendor push receive documented ACK, 503, or wait? Depends on vendor retry behavior (retry storm risk). Manual sync 409 is safe. |
| Pull retirement (#31) | In-tree evidence only shows S3/provisioning refusal, not withdrawal; docs/release guide still call pull the ingestion path. Keep `MENU_SYNC_PULL_ENABLED` default true; flip/retire after vendor answer. |
| Tax-on-packing / item-wise packaging (#24) | Marking `understood:false` on live outlets changes charged fee (₹20 → branch fee/₹15); GST-on-packaging needs vendor spec. Do honesty-only changes now. |
| Missing `itemname` policy (#32) | Skip + census (recommended) vs cap/keep; product catalogue truth decision. |
| Staleness threshold (#9) | 6h vs 24h before badge stops saying Live. |
| Walk-in cash KOT timing (#6) | Print at create vs staff acceptance; affects whether walk-ins stamp queue at create. |
| Legacy blocked rows / payout flag | One-off requeue tool vs auto-requeue after capture; whether petpooja_only boot should reject payout-enabled. |
| Token rollout (global fallback) | Requiring populated per-outlet token map/cutting global fallback may 401 not-yet-migrated outlets; needs ops rollout plan. |

---

## 4. New test gates recommended by reviewers

- Real-app HTTP tests: auth/replay guard actually mounted on all 3 routes; duplicates 409/200 per chosen contract; global token + omitted restID + legacy `order_id` → no mutation; branch lookup fault → 503 + claim release; unlinked vs unavailable status.
- Profile/deploy contract test: workflow inputs/profiles/env pass-throughs, explicit function list, test job `needs`, action SHA pins; scheduler manifest returns early under `petpoojaOnly`.
- Boot matrix: `burgonomics-prod` + `BURGONOMICS_ENV=dev` throws; `PETPOOJA_ENABLED=False` in prod throws or disables; invalid URL/empty creds; stock URL iff enabled.
- Money/tax: real pricing-engine ex-GST product through push → single POST, total equals grandTotal, per-row tax rate weights; mixed basket refusal; inclusive unchanged.
- Menu sync: 100/10/490 padding refused; duplicate feed IDs not inflate; ack worse-feed re-escalates; concurrent stamp refusal count not lost; stamp failure still one FAILED log row; missing itemname skip + census; one transaction per chunk; committed 166-item fixture unskipped.
- State: crash between CONFIRMED commit and push queues `pending_retry`; crash/disabled/claim-failure paths; walk-in policy; unpaid draft push refuses without park, later confirm queues; scheduler killed mid-batch never-sent rows return `pending_retry`; callback-accepted ambiguous order clears resolver (no duplicate retry POST); `WAITING FOR ACCEPTANCE` no cash settlement; cancel `success:"1"+code:500` manual not cancelled; cancel result-write failure still burns budget.
- Partner: pushMenu 500 not success toast; Health breaker single transition; logs labels for PACKAGING/RUNNING/PENDING and degraded status; testRunner scenarioId-only 403 / cancel scenario no `save_order` POST / `branch_staff` 403 / mock `simulated:true`.
- Test hygiene: restore env in `afterEach`; replace callback tautology; rename mislabelled `REAL_PUSH_BODY`; count fetch calls to prevent duplicate POST tests.

---

## 5. Reviewer verdicts on top findings (quick reference)

| Finding | DeepSeek verdict | Severity call |
|---|---|---|
| #1 Exclusive-GST fence | Confirmed; adds customer undercharge | P0 — owner/vendor money decision |
| #2 Strict-mode legacy fallback | Confirmed; three triggers incl. transient read failure | P0 conditional → P1 latent; fix after #4a |
| #3 Global token + unscoped legacy callback | Confirmed; tests pin hole | P0 unscoped path / P1 token fallback |
| #4 Outlet identity split-brain | Confirmed all 4 mechanisms; store-only link actively supported | P0 for outbound store-only failure; rest P1/P2 |
| #5 PETPOOJA_ONLY CI | Confirmed; runtime profile already tested; workflow gap | P0 process/config |
| #6 Queue durability | Confirmed; stranding set narrowed; under-ranked | P0 — move above #3/#5 |
| #7 Manual push admission | Confirmed; staff actor | P1; merge with #20/#14 state |
| #8 Cancel ack inversion | Confirmed; id-less is ~100% not majority | P0 false-cancelled half; P1 alert fatigue; vendor proof needed |
| #9 Green degraded sync | Confirmed | P1 observability/operator trust |
| #10 No menu lock | Confirmed | P1 (push-vs-manual only today) |
| #11 Delist/prune guard | Confirmed arithmetic | P0 |
| #12 autoTurnOnTime | Contract confirmed; format undocumented | P1; capture format first, don't guess |
| #13 includes() status mapping | Confirmed | P0 conditional on prose statuses |
| #14 Catalog drift / 86 on retry | Confirmed | P1; inStock gap near-P0 with storefront |
| #17 Replay guard | Confirmed | P1; legitimate-repeat 409 sharp issue |
| #19 Ticket truth/PII | Confirmed | P1 address/rider; P2 name/PII |
| #20 ₹0/classification/blocked | Partly; "silent" overstated | P1 classification; P2 ₹0 alone |
| #21 Retry scheduler | Confirmed | P1 |
| #25 Sync counters | Confirmed | P2 |
| #31 Pull gates KOT/cancel | Confirmed | P1; pull retirement needs vendor |

---

*This addendum records the completed DeepSeek V4.1 Flash (OpenDesign Go) read-only reviews. No code changes, deploys, or vendor emails were made. Production/data assertions marked "live" still require read-only production verification.*
