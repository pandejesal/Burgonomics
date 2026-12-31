# Accepted Residuals

Date: 2026-12-03

Short, honest register of KNOWN, ACCEPTED gaps found by audits in this session
that were deliberately NOT fixed. Each item records impact, why it was
deferred, and the owner / next step. Nothing here is a secret; no tokens.

## 1. Admin authorization — branch commercial terms readable by any branch role (FIXED 2026-12-03)

- **Status:** FIXED 2026-12-03; residual fallback REMOVED 2026-12-29.
- **What shipped:** Commercial terms (`monthlyFee`, `settlementFee`,
  `royaltyPercentage`, `brandRoyaltyPercent`) dual-read from `branch_secrets`
  with a fail-closed fallback; backfilled for all 28 prod branches (idempotent:
  re-plan 0 to copy); removed from every `branches` document after proving the
  secrets copy matched (28 cleared, re-plan 0 to remove). The partner app no
  longer writes them to `branches`, and no branch/regional role can see them in
  the badge, config modal or analytics statement (brand roles read
  `branch_secrets`).
- **Residual:** CLOSED 2026-12-29. The server `branches` fallback is removed:
  `branchCommercialTerms.ts` resolves commercial terms from `branch_secrets`
  only, and an unbacked legacy fee left on `branches` fails closed with 503
  `SETTLEMENT_COMMERCIAL_TERMS_MISSING` rather than silently applying. Rules
  still allow `isBrandOwner()` to write `monthlyFee`/`settlementFee` on
  `branches` (deliberate policy comment in `firestore.rules`), but the Partner
  app strips them from branch writes and routes them to `branch_secrets`.

## 2. Admin authorization — `admin_stores` key exposure (Low)

- **Severity:** Low
- **Impact:** `admin_stores` is anonymously readable and still publishes
  `petpoojaRestId` / `partnerBranchId`; the same `petpoojaRestId` is already
  public via `stores/{id}` for the guest menu.
- **Why deferred:** Low marginal exposure (key already public), and the fix
  touches public docs, the writer, and stored data.
- **Next step / owner:** Backend — drop the key from public docs + writer +
  backfill existing rows.

## 3. Notifications — receipt-store outage causes repeated customer-confirmation redeliveries

- **Status:** OPEN 2026-12-04.
- **Severity:** Operational (accepted trade-off)
- **Impact:** The snapshot path now fails closed: with no
  `SLACK_DEV_WEBHOOK_URL` / `DISCORD_DEV_WEBHOOK_URL` configured, a receipt-store
  outage causes repeated trigger redeliveries for customer confirmations
  (intended "noisy beats silent"). Configuring either dev webhook yields one
  alert per order instead of redelivery noise.
- **Why deferred:** Deliberate fail-loud choice: duplicate customer emails are
  preferred over silently dropping order confirmations.
- **Next step / owner:** Ops — configure one dev webhook to get a single
  alert per order instead of redelivery noise.

## 4. Notifications — staff TOPIC broadcasts write no inbox rows

- **Severity:** Gap (accepted pending design)
- **Impact:** Staff TOPIC broadcasts still write no inbox rows (only direct
  sends with a resolved recipient do), so branch broadcasts never appear in
  the staff tray.
- **Why deferred:** Putting branch broadcasts in the tray needs a fan-out
  design decision (one row per recipient vs. aggregate row vs. no tray).
- **Next step / owner:** Product / backend — decide the fan-out design, then
  implement.

## 5. Evidence erasure — divergent-uid ledger rows park forever (METRIC ADDED 2026-12-31)

- **Status:** METRIC IMPLEMENTED 2026-12-31 (code; deploys with full backend).
- **What shipped:** `erasureSweep.ts` now reports `divergentUidParked` in
  `ErasureResweepStats` (counts every diverged row seen that run, newly flagged
  or already parked) and emits a PII-free summary `console.warn` carrying
  SHA-256-hashed snapshot refs (capped at 10) whenever any diverged row is
  parked. Parking and rotation behaviour are unchanged.
- **Remaining:** Ops — correct any diverged row manually once flagged.

## 6. Branch create gating on the `active` flag (RESOLVED 2026-12-19)

- **Status:** RESOLVED 2026-12-19. The original finding is kept for history.
- **Original severity:** Process gap
- **Original impact:** Branch create was not gated — a brand client could create
  an outlet already `active:true`.
- **Current rule:** `firestore.rules` branch create requires `isBrandOwner()`
  plus `storeStatusMarkerAbsentOnCreate()` and `branchGateFieldsAbsentOnCreate()`
  (and the secret-key denylist), so a new outlet cannot be born open/active;
  activation goes through `POST /stores/setOperatingStatus`.
- **Next step / owner:** None open. Re-scope only if the onboarding flow changes.

## 7. Customer app has no self-serve refund request

- **Status:** COPY ALIGNED (re-verified 2026-12-26). `burgonomics-foundation-core/src/features/legal/content/legalContent.ts` (`REFUND_POLICY`) already describes the exact server behavior: owner 2026-11-18 stage-based self-serve cancel (before preparation ends and before a rider is assigned), unpaid-order cancel on Order Details, and human-reviewed refunds via support tickets (5–7 business days via Razorpay after store review; counter cash refunded at counter) — no unbuilt self-serve refund request is promised.
- **Severity:** Product decision (optional future UX)
- **Impact:** The customer app has no self-serve refund request button; refunds are handled via cancellation/support tickets, and the refund policy copy matches that flow.
- **Why deferred:** Refund path exists via support tickets; adding a customer-initiated refund-request button is a product decision, not a launch blocker.
- **Next step / owner:** None for launch; re-open only if Product wants a self-serve refund button.

## 8. `@grpc/grpc-js` < 1.13.6 via the Firebase SDK has no upstream fix (PARTIALLY RESOLVED 2026-12-22)

- **Status:** PARTIALLY RESOLVED 2026-12-22. `functions/package-lock.json`
  resolves `@grpc/grpc-js` 1.14.7, above the vulnerable < 1.13.6 range, so the
  Functions backend no longer carries it. The partner lockfile resolves
  top-level `@grpc/grpc-js` 1.9.16; the customer lockfile's top-level
  `@grpc/grpc-js` is 1.14.7, with 1.9.16 only nested under
  `@firebase/firestore`. Both app dependency guards
  (`scripts/customer-dependency-guards.test.mjs`,
  `scripts/partner-dependency-guards.test.mjs`) explicitly forbid npm overrides
  outside Firestore's `~1.9.0` pin and require Firebase's version untouched
  (an override was tried and reverted 2026-12-22). Continue treating the
  nested/Firestore copy as accepted for the WebView apps: grpc-js is the Node
  transport only and the browser/Capacitor bundle uses WebChannel (re-verify
  with a bundle grep on each release).
- **Original severity:** Dependency (accepted)
- **Original impact:** `@grpc/grpc-js` < 1.13.6 arrives via the Firebase SDK
  and has no upstream fix; it is not reachable in shipped browser bundles
  (verified by grepping dist).
- **Why deferred (historical):** No upstream fix existed, and the vulnerable
  path is not shipped to browsers. An override would need a live Firestore
  integration test to prove it is safe and the app dependency guards reject it.
- **Next step / owner:** Functions: none open (also pinned protobufjs 7.6.6
  and semver 7.8.6 on 2026-12-22). Apps: upgrade Firebase when an upstream
  release raises the grpc pin, then re-verify the browser bundles. Do not add
  an override outside the guarded parent range.

## 9. Test infra — partner dynamic `import('...tsx')` in tests

- **Status:** PARTIALLY ADDRESSED 2026-12-04.
- **Severity:** Test hygiene
- **Impact:** Partner has ~14 remaining dynamic `import('...tsx')` in tests;
  the 20s timeout budget covers them, but each dynamic component import keeps
  transform cost in the suite. The KOT test now imports the pure module.
- **Why deferred:** Suite is green within budget; converting each remaining
  import is mechanical follow-up work.
- **Next step / owner:** QA / frontend — convert each to a pure-module import.

## 10. firebase-admin 14 migration — DONE 2026-12-03 (shipped on main `dea4942`)

- **Status:** DONE 2026-12-03, shipped on main (`dea4942`).
- **What shipped:** Modular firebase-admin 14.5.1 across 364 files
  (`getFirestore`/`getAuth`/`getMessaging`/`getStorage`/`getAppCheck`, named
  `FieldValue`/`Timestamp`), test doubles projected onto subpath modules, and
  the backfill-script tsc project updated.
- **Verification:** tsc 0 · full suite 3821 passed / 6 skipped · build 0 ·
  `npm audit` 0 vulnerabilities · staging deploy verified live (`/health` 200,
  unauthenticated Petpooja callback 401, Get Store Status 200 with a real
  Firestore read).
- **Reopen trigger:** A build/type error or an SDK major that changes module
  entry points. Routine bumps are no longer a migration.

## 11. Rate limiting — per-instance budget multiplier (Partly addressed 2026-12-05)

- **Status:** The strict lanes are now global; the general limiter remains
  per-instance by design.
- **Impact:** The general 100/15-min limiter is still in-memory, so its effective
  budget is up to `maxInstances`× (documented). The four expensive/guessable
  lanes — `/orders/verifyDeliveryOtp` and the three quote routes — now also
  consume a Firestore counter (`rate_limits/{sha256(key)[:32]}`) inside one
  transaction, so their 20/15-min cap holds across instances. Raw IPs, uids and
  order ids are never persisted; the document id is a hash. A datastore failure
  falls back to the in-memory decision, logs the code, and pages once per lane
  per window, so availability does not depend on the counter store.
- **Cost:** 1 read + 1 write per admitted strict request; a denied request costs
  1 read.
- **TTL:** NOT registered on prod or staging (checked 2026-12-21:
  `gcloud firestore fields ttls list` returned no policies on either project).
  The earlier record claimed TTL was `Enabled` (`expiresAt`, ACTIVE) on prod
  and staging; that claim is superseded. Expired windows are deleted only once
  an owner enables TTL (`PRODUCTION_RUNBOOK.md` §10 records the exact commands).
- **Next step / owner:** Backend — move the general limiter to an external store
  only if a global cap on all traffic is required.

## 12. Typed gateway errors forwarded the provider message (Resolved 2026-12-05)

- **Status:** Resolved. Provider-origin errors now carry a `providerOrigin`
  marker while keeping the gateway `statusCode`/`gatewayStatus` for the refund
  claim classifier, so money decisions are unchanged.
- **What changed:** `respondRouteError` checks the marker first and answers the
  route's fixed provider surface (502 `REFUND_GATEWAY_FAILED`,
  503 `PAYMENT_ORDER_FAILED`, or 502 `PAYMENT_PROVIDER_ERROR`), logging the
  provider name, status and a bounded description server-side. Unmarked service
  refusals keep their own messages. The marker is set at the refund POST, the
  order-create SDK catch (including `status`/`response.status` shapes) and the
  auto-refund wrap.
- **Verified:** Marked 4xx still releases a refund claim and marked 409 still
  keeps it; provider text appears in no response body; both provider routes are
  covered by route tests.
- **Residual:** Porter/Shadowfax error text sanitisation was already separate
  and is unchanged.

## 13. Staging staff rules — legacy admins-doc holders would be DENIED (Blocked 2026-12-04)

- **Severity:** Deployment blocker (staging data, not rule logic)
- **Impact:** Staging (`burgonomics-7faa8`) has 4 legacy admins-doc holders who
  would be DENIED by the registry-only rules: 1 case-variant `Developer`,
  2 missing `users/{uid}`, and 1 without `users.active`. Do not deploy the new
  rules there until they are confirmed, backfilled, or deleted;
  `scripts/audit-staff-rule-access.mjs` is the mandatory preflight. Production
  (`burgonomics-prod`) had 0 staff on the 2026-12-04 snapshot; the 2026-12-08
  snapshot records 1 brand owner seeded, so nothing is locked out there.
  Re-verify read-only before acting:
  `node scripts/audit-staff-rule-access.mjs --project burgonomics-prod`.
- **Why deferred:** The rules are correct, but staging data is not yet
  conformant; deploying there would lock those holders out.
- **Next step / owner:** Ops / backend — run the audit preflight, reconcile the
  4 holders, then deploy the registry-only rules to staging.

## 14. iOS Universal Links — association files missing (Open 2026-12-04)

- **Severity:** Release blocker (iOS)
- **Impact:** `partner.burgonomics.com/.well-known/apple-app-site-association`
  is missing and `burgonomics.web.app` serves a 37-byte placeholder. Android
  assetlinks are present.
- **Why deferred:** Each host needs the real `TEAM_ID` before the association
  file can be published.
- **Next step / owner:** Mobile / ops — publish the association files with the
  real TEAM_ID per host before store submission.

## 15. Notification preferences cache outside the DPDP purge list (Resolved 2026-12-04)

- **Status:** Resolved. `burg.notifPrefs.v1` is in `USER_SCOPED_CACHE_KEYS`,
  and the purge sweeps the dot-scoped (`base.uid`), colon (`base::uid` /
  `base:uid`) and legacy unscoped variants.
- **Verified by:** `tests/local-cache-purge.test.ts` (dot-scoped key removed for
  the deleted uid, other uid untouched) and the static coverage test that
  discovers dot-scoped key templates so a future key cannot be forgotten.
- **Note:** The shared (guest) base key still survives an ordinary purge by
  design; only erasure/logout-with-purge removes per-account rows.

## 16. POS alert index regression class (Fixed 2026-12-04)

- **Status:** Fixed 2026-12-04.
- **Impact:** The read-cost change switched the POS pending-alerts scans to a
  DESCENDING composite that was not declared, so all five status scans failed
  with code 9 and staff alerts were silently dead until the DESC composite
  was added and deployed.
- **Residual:** Fixed for the current query;
  `scripts/verify-firestore-indexes.mjs` is the pre-deploy gate.
- **Why noted:** Unit tests cannot detect missing composite indexes; only the
  script or an emulator-integration test can.
- **Next step / owner:** Backend — run the verify script before every deploy
  that changes a Firestore query.

## 17. Production catalogue POS mapping gap (Open 2026-12-04; HL Road storefront scoped 2026-12-21)

- **Status:** Partly addressed 2026-12-21: HL Road is bound to `dzk8i3gy` and 47 of 1,568 products are POS-mapped under that single restId; 56 legacy `rest_navrangpura` products remain unmapped and are excluded from the storefront menu scope.
- **Current (2026-12-21):** `branch_secrets/hl-road.petpoojaStoreId` is `dzk8i3gy` (numeric alias `135148` retained in `petpoojaRestId` for reverse lookups). All 47 `products/prod_hl-road_*` documents carry `petpoojaItemId` and `restId: dzk8i3gy` with `petpoojaTaxInclusive:false`; the live 2026-12-21 menu sync updated 47, deleted 0 and reported `catalogueReady:true`. `stores/str_001` + `admin_stores_private/str_001` resolve to `hl-road`/`dzk8i3gy`, and the 56 legacy `rest_navrangpura` products are left untouched in Firestore but excluded from the customer menu scope. Dated snapshot 2026-12-15: products were split 40 under `135148` and 7 under `dzk8i3gy`; that split is superseded. Dated snapshot 2026-12-04: 0/1568 products had a POS identity.
- **Remaining for other outlets:** the other storefronts have no POS-mapped catalogue under their own live restIds yet; do not enable them for online ordering until each is mapped/synced. For HL Road, live `save_order` persistence, physical KOT printout and real 86ing remain to be verified on site.
- **Next step / owner:** Owner / ops - supply Petpooja item mappings for other outlets before enabling them; engineering / on-site team - run `node scripts/release/hl-road-readiness.mjs --live` and validate live KOT/86ing at HL Road. See `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md`.

## 18. DR posture — 7-day PITR/backups only (Open 2026-12-04)

- **Status:** Open 2026-12-04; the TTL share was corrected 2026-12-21.
- **Impact:** Both projects keep 7-day PITR/daily backups only, with no
  exports to Cloud Storage. Dated 2026-12-04 record: Firestore TTL is enabled only on `rate_limits`
  (§11) and `petpooja_webhook_replays`; there is no TTL on the
  audit/snapshot/quote collections. **Corrected 2026-12-21:** no TTL policy is
  registered on either project (checked with `gcloud firestore fields ttls
  list`), so expired documents accumulate until an owner enables TTL
  (`PRODUCTION_RUNBOOK.md` §10 records the commands). Spend budgets are
  unverified (billing budgets API disabled/403).
- **Why deferred:** Needs owner console action (budget, export bucket, TTL
  enablement) plus a retention decision.
- **Next step / owner:** Ops / owner — add a 90-day weekly backup schedule,
  enable TTL on the collections that carry `expiresAt` (see §11 and
  `PRODUCTION_RUNBOOK.md` §10), add an off-site export bucket, and a
  console-verified budget.

## 19. Ratings hardening — vocabulary duplication and store visibility (Partly addressed 2026-12-05)

- **Status:** The read path is shipped; the status-vocabulary refactor remains
  open.
- **What shipped:** `GET /admin/ratings` returns a branch-scoped, PII-free
  summary (count, average, 1–5 distribution, top tags, recent comments) from the
  server-only `order_ratings` collection, with the same branch ownership rule as
  settlements. The partner admin has a matching report page (branch selector,
  distribution bars, tags, recent list, accessible states). New composite index:
  `order_ratings (branchId ASC, createdAt DESC)`.
- **Vocabulary:** Resolved 2026-12-05. One canonical
  `COMPLETED_STATUS_CODES` lives in `orderStatus.ts`; ratings, cancels, capture,
  webhooks, Razorpay, order push, late-capture and 86ing all derive from it, and
  a contract test pins each pre-refactor membership plus novel-code propagation.
- **Residual:** The summary covers the newest `limit` ratings (default 50, max
  200), not a lifetime total, and the UI says so.

## 20. Admin dashboard store scoping relies on `store.id` (Addressed 2026-12-05)

- **Status:** Store-scoped dashboard reads now take the union of the linked
  branch and the store id, deduped by document id.
- **What changed:** A store resolves to `partnerBranchId` (legacy `branchId`
  fallback) through one shared rule; the dashboard then issues two single-field
  equality queries — `branchId == linkedBranch` and `store.id == storeId` — and
  merges them. Branch-only orders (26+ on staging) are now counted, and nothing
  previously counted disappears. Offsets are a single Firestore read, cached per
  dashboard service instance; a relink takes effect on reload. Unlinked stores
  keep the `store.id`-only path.
- **Residual:** Orders carrying only `storeId` (43 of 173 on staging, legacy
  shape; current writers stamp `store` and `branchId`) are still outside the
  union. Adding a third query was rejected as a 50% read increase for legacy
  staging rows; production starts empty and current writers are covered.
- **Verified:** The dead collection-group path stays removed; the union issue
  adds no composite index requirement.

## 21. Role-scope mismatches between the admin UI and Firestore rules (Resolved 2026-12-05)

- **Status:** Resolved. A cross-app audit
  (`references/audits/2026-12-05-client-vs-rules.md`) compared 77 rule blocks
  with 167 client Firestore call sites and reported 15 mismatches.
- **Rules:** tickets gained `support` (global) and `regional_manager`
  (branch-scoped, via the registry `branchIds`) read arms; chats gained
  `support_team` read/update/message arms, and branch staff gained access to
  their own branch channel (parent and messages); messages read is scoped to the
  room. All shipped with emulator suites (13 files / 96 tests) and deployed.
- **Client:** dashboard, payments and analytics reads are branch-scoped for
  non-global roles through the registry `branchIds` (not city guesses); empty
  scope fails closed with an honest state. Brand-only ledgers, settings save,
  branch create, Petpooja logs/webhooks, and the developer page are gated or
  read-free for non-brand roles. `/users` is brand-only; customer KPIs render
  "not available for your role" instead of fabricated zeros; the DEV roster
  fallback on a denied read is gone. Chat room creation no longer reads a
  missing (and therefore denied) doc, replies never merge membership fields,
  and support threads are queried by `participantIds`.
- **Provisioning:** `setUserCustomClaims` and staff invites now derive a
  regional manager's `branchIds` from `cityIds` server-side (claims, `users`,
  and the `admins` registry in lockstep), ignoring forged client branch lists;
  cities with no branches fail closed. A read-only/`--apply` backfill script
  reports drift (staging has no regional managers, so no backfill is needed).
- **Remaining, by design:** `ALLOWED-BUT-UNUSED` grants are left for a later
  tightening pass; Petpooja sync-log visibility for regional managers and
  regional chat oversight are product decisions (would need a scoped arm).
- **Next step / owner:** Backend + partner admin — land the lanes, re-run the
  audit, and keep the audit file as the regression checklist.

## 22. Provider onboarding and credentials state (Open 2026-12-21)

- **Status:** Open 2026-12-21.
- **Borzo:** production profile configured (`BORZO_ENABLED=true`, production
  token + webhook secret set, callback URL/token in the cabinet; read-only
  `GET /client` HTTP 200 and a production quote HTTP 200 with no booking).
  Borzo API Support (Igor) replied 2026-12-21: the account is registered for
  the Ahmedabad region, both order and delivery callbacks are enabled, and no
  IP whitelisting is needed (production calls allowed); commercial terms go
  through Sangita Bhatia. Pending: cabinet wallet ₹0 (a self-serve top-up path
  exists via the header balance → Add balance with Razorpay/PayTM/Invoice, but
  no payment was completed) and 0 bound bank cards
  (`GET /api/business/1.8/bank-cards`), company requisites (GST number needed
  for invoices; bank/IFSC/branch missing when the requisites save failed), and
  the full rollout (`PETPOOJA_ONLY=true` still blocks dispatch/webhook routes).
- **Shadowfax:** Hyperlocal request submitted 2026-12-21 (form + follow-up
  email referencing ticket #VJSF-1005282); the vendor has only
  auto-acknowledged, with no human reply, contract or credentials. Stays
  fail-closed (`SHADOWFAX_ENABLED=false`,
  `SHADOWFAX_CONTRACT_VERIFIED=false`, `SHADOWFAX_HMAC_CONFIRMED=false`).
  Production callback auth was hardened 2026-12-22: the static shared-header
  form is refused in declared production, so enabling Shadowfax live also
  requires vendor confirmation that callbacks sign the raw body with
  HMAC-SHA256 (or a future per-booking token contract) plus
  `SHADOWFAX_HMAC_CONFIRMED=true`.
- **Razorpay:** account in Test Mode, onboarding 10% complete, blocked at the
  Business PAN upload after the GST REG-06 certificate PDF was rejected by the
  OCR; the actual firm PAN card image/PDF is required (no substitute document
  was made, and the temporary upload is not stored in this repository).
  KYC/bank/current-account documents and live keys are still absent.
- **FSSAI:** deferred by the owner for now and still unverified. On 2026-12-21
  the owner accepted exactly this legal-fact risk for the full functions
  rollout only, recorded in `_config/owner-risk-acceptances.json` (factId
  `fssai-per-outlet`, scope `functions-full-rollout`, excluded
  `store-submission`, accepted 2026-12-21, expires 2027-01-20). The rollout
  preflight prints an OWNER-ACCEPTED warning instead of blocking on this fact;
  store submission stays blocked and the legal pages are unchanged until the
  real per-outlet licence is recorded.
- **FSSAI public candidate (2026-12-21; NOT a recorded legal fact):** an
  official FoSCoS read-only lookup found an active Registration
  `20726033001301` (14 digits, Registration category, refid `128226797`,
  `licenseactiveflag` true; validity dates not exposed by the public
  no-captcha response) at the HL Road premises (Shop-A/2, Neelamber Complex,
  St. Xavier's Corner, Navrangpura, Ahmedabad 380009) under the FBO name
  `YASHKUMAR SHARADBHAI KAKKAD C/O HIGHSPRIT CREATIONS LLP (BURGONOMICS)`.
  Older records at the same premises (`20725034002478`, `20724034001201`,
  `20723034001160`) are inactive. Panchtatva Foods has an active Motera
  registration `20726034000103` (Shop No. 07, Aditya Avenue, Motera 380005) and
  no record at the HL Road address. Owner/legal must confirm whether the
  franchise outlet registration can be used/displayed by the app legal entity
  before it is recorded in the legal facts or pages.
- **Why deferred:** vendor and owner inputs, not code.
- **Next step / owner:** arrange Borzo wallet funding (the self-serve top-up
  path exists but needs owner payment), company requisites and commercial terms
  (Sangita Bhatia); callbacks are confirmed enabled and no IP whitelist is
  required. Supply the actual firm PAN card,
  complete Razorpay KYC and supply live keys; await Shadowfax; have owner/legal
  confirm whether the HL Road FoSCoS registration may be used by the app legal
  entity, then supply the per-outlet FSSAI licence before store submission (the
  2026-12-21 owner acceptance covers only the functions rollout and expires
  2027-01-20).

## 23. Production hosting serves a staging bundle with stale legal content (Open 2026-12-21)

- **Severity:** Release blocker (hosting)
- **Impact:** `https://burgonomics.web.app` serves a `burgonomics-7faa8` bundle
  (env/firebase chunks; deployment files last modified 2026-12-02) with stale
  legal copy (placeholders, uncreated mailboxes, Terms that still state
  GST-inclusive prices — superseded by the 2026-12-16 exclusive-GST decision)
  and empty customer + partner AASA files. `node scripts/verify-live-hosting.mjs` fails 23 facts.
  The local `dist/mobile` and the Customer release AAB/APK are staging-targeted
  too; the Partner AAB is production-shaped.
- **Why deferred:** Rebuilding/redeploying needs owner `APPLE_TEAM_ID`,
  `FIREBASE_SERVICE_ACCOUNT` and `MOBILE_PRODUCTION_ENV` in the production
  GitHub environment, which are absent (2026-12-21).
- **Next step / owner:** Owner supplies the hosting secrets; operator runs
  `deploy-hosting.yml` (or the manual hosting deploy) and the live verifier. Do
  not upload the Customer AAB until it is rebuilt from production env.

## 24. Storage rules deployed one boundary behind the repo (Open 2026-12-21)

- **Severity:** Low (upload-size boundary)
- **Impact:** The active Storage ruleset (created 2026-12-02) allows attachments
  strictly `< 5 MB`, while the repo rule is `<= 5 MB`. A file exactly at the
  limit is refused live but accepted by the repo contract.
- **Why deferred:** Rules deploys are approval-gated and were not part of
  today's functions-only work.
- **Next step / owner:** Ops runs
  `firebase deploy --config firebase.json --project burgonomics-prod --only storage`
  after approval (the production lane supports `deploy_scope=storage`).

## 25. Deployed `api` lacks the VPC connector until the next functions deploy (Open 2026-12-21; fixed in source)

- **Severity:** Deployment gap (Petpooja static-egress whitelist)
- **Impact:** `serviceConfig.vpcConnector` is empty on the deployed `api`, so it
  does not egress through `burgonomics-conn` / Cloud NAT `34.180.60.7`. The
  source fix (`functions/src/config/vpcEgress.ts`, imported first by
  `index.ts`) exists in the repo but is not deployed.
- **Why deferred:** Production functions deploys are approval-gated.
- **Next step / owner:** The next approved production functions deploy applies
  it; verify with the `gcloud` command in
  `client-handover/HL_ROAD_LAUNCH_RUNBOOK.md` §3.

## 26. Android production origin needs physical-device verification (Open 2026-12-21)

- **Severity:** Release verification gap (Android auth)
- **Impact:** `burgonomics-foundation-core/scripts/apply-android-origin.mjs` sets the packaged WebView origin
  to `burgonomics.web.app` in the Customer release lanes (assets stay local;
  remote `server.url` is refused), addressing the reCAPTCHA `https://localhost`
  rejection. No physical-device run has verified it; iOS AASA/Team ID and the
  `WKAppBoundDomains`/localhost issue remain open.
- **Why deferred:** Needs a real device and the owner's production signing/env
  inputs.
- **Next step / owner:** Install the production build on a physical Android
  device; test the phone-auth test number + one real SMS, `location.origin`,
  app links, offline assets and Razorpay; expect a one-time storage scope change
  on upgrade. Track the iOS items separately.

## 27. Fresh-mount KDS first-snapshot alert behavior on a cached empty query (FIXED 2026-12-22)

- **Status:** FIXED 2026-12-22 (partner `90cf491`): the hook waits for a
  scope-owned snapshot (`datasetOwnedByScope`), primes it silently, and calls
  `syncKDSAlarmState(count, { silent: true })` so the repeating 10s loop arms
  without an immediate arrival cue. Regression tests cover the fresh-mount
  cached-empty query and the subsequent genuine new-ticket cue.
- **Original severity:** Low (KDS alert UX edge)
- **Original impact:** a fresh mount with a settled/cached empty one-shot query
  could prime an empty seen-set, treating pre-existing pending tickets in the
  first live snapshot as arrivals (false chime + alarm).
- **Next step / owner:** none.

## 28. Production-mode mobile boot-budget baseline is staging-calibrated (FIXED 2026-12-22)

- **Status:** FIXED 2026-12-22: `scripts/check-boot-budget.mjs` now has a
  separate production-mode ceiling `BOOT_GZIP_BUDGET_BYTES_PRODUCTION = 470_000`
  selected by `--profile=production`; the customer `test:budget:mobile` script
  and both signed-release/hosting lanes use that profile, while staging CI keeps
  the 459,000 B staging ceiling and per-chunk baseline. A production-shaped
  mobile build measured 459,277 B gzip on 2026-12-22 (43 chunks; +408 B over the
  staging shape due to inlined env literals). Exact owner mobile-env byte count
  can still be re-measured after production env is supplied, but releases no
  longer fail closed on the staging-only total ceiling.
- **Original severity:** Release verification gap (boot performance)
- **Original impact:** release lanes gated a production-mode build with a
  staging-calibrated 459,000 B total budget, which a realistic production bundle
  exceeded by ~277 B.
- **Next step / owner:** optional recalibration after owner supplies production
  mobile env; no launch blocker.

## 29. Wave C7 residual triage — P-79/P-82/P-83/P-84/P-85 (2026-12-27)

Records which items from the five residual ledger rows were fixed in code on
2026-12-27 and which stay deliberately accepted pending product, vendor, schema,
or live-deploy decisions (no invented vendor facts, no unapproved schema/index
changes, no authz weakening):

- **P-79 (Notifications):**
  - **Fixed in code:** direct staff sends no longer ship a phantom `unread+1`
    APNs/webpush badge when `persistInboxDoc` fails (`fcm.service.ts`);
    ownerless legacy `device_tokens` rows (no `userId`) now fail closed on
    promotional broadcasts (`broadcast.ts`, `ownerlessSuppressedCount`,
    `blockedReason: "ownerless_device"`).
  - **Accepted residuals:** staff topic broadcasts write no inbox rows (needs
    fan-out design, §4 above); no broadcast request `idempotencyKey` (needs
    idempotency ledger + TTL/replay policy); 25k-doc `device_tokens` ledger walk
    cap (`BROADCAST_MAX_PAGES = 50 * 500`, logs warning); `markNotificationsRead`
    helper has no HTTP route/caller; direct multicast triggers in `triggers.ts`
    omit APNs `badge` (would add extra `.count()` reads + mock churn across
    trigger tests).
- **P-82 (Petpooja webhook/stock):**
  - **Fixed in code:** `financials.paise()` now delegates to exported
    `taxAmountToPaise` (`taxAmounts.ts`) for exact decimal-string half-up
    conversion (`1.005` → `101` paise), preserving `BlockedConfigurationError`
    messages. (`payments/pricing.engine.ts` was left untouched to preserve its
    pinned checkout/snapshot parity test.)
  - **Accepted residuals:** no replay/ordering guard on stock/86ing (no vendor
    sequence field exists); permanent stock parks still answer 503 (deliberate
    test-pinned trade-off); crashed replay claims still hold 409 up to 30 min
    (vendor-visible lease semantics); missing-order callback still ACKs 200 with
    best-effort audit row. Verify live behavior on HL Road site day.
- **P-83 (Dispatch):**
  - **Accepted residuals:** legacy id-only `dispatch_order_map` is still written
    alongside `dispatch_order_map_provider/{provider}_{id}` for older readers
    (new readers prefer the qualified row); `branches.servicedRadiusKm` stays
    unused (`DEFAULT_SERVICED_RADIUS_KM = 8.0`, product decision); out-of-order
    events have no in-app recovery UI (feature decision); ready-signal DLQ
    alerts ops only, not branch FCM (policy/UX decision); Borzo weight cap and
    insurance field remain vendor-unconfirmed (`enabled: false`).
- **P-84 (App/backend low residuals):**
  - **Fixed in code:** `/admin/stores/resolveWrite` now writes a best-effort
    `store_write_resolved` row to `admin_audit_logs` (`actorUid`, `actorEmail`,
    `targetId`, `branchId`, `closurePreserved`), mirroring `store_status_changed`
    (`resolveStoreWrite.ts` / `resolveStoreWriteRoute.ts`).
  - **Fixed 2026-12-29 (partner `8f829b2c`):** regional manager `chats` thread
    loading no longer runs the rules-unprovable `where('branchId','in',...)`
    collection LIST; `subscribeToRegionalThreads` now subscribes per-branch
    document listeners on `chats/channel_<branchId>` (rules `get` provability;
    regional doc GET already covered in `rules.chat-regional.emulator.test.ts`).
  - **Accepted residuals:** Partner branch board
    reads `createdAt`-only (`placedAt`-only lane requires an owner-approved
    composite index deploy); KDS scope-switch arrival-cue race (deliberately
    primes first owned snapshot silently so scope switches never re-chime
    pre-existing tickets; alarm count still arms); 6 candidate unused composite
    indexes require owner console review; staging `str_001` `hours: null` is
    staging data, not code.
- **P-85 (Legacy Netlify & superseded docs):**
  - **Verified clean (doc updated):** `PRODUCTION_RUNBOOK.md:732` updated to
    reflect that 0 tracked `*netlify*` files exist in root,
    `burgonomics-foundation-core`, or `burgonomics-partner`; legacy code remains
    only in gitignored `_archive/netlify-legacy/` (not deployed). Both
    `CLIENT_HANDOVER_AND_KEYS.md` (gitignored, listed in `LOCAL_ONLY_DOCS`) and
    `client-handover/ANDROID_APK_HANDOVER.md` (tracked) already carry explicit
    do-not-send superseded headers.

## 30. Support evidence uses Firebase download-token URLs (accepted trade-off, 2026-12-29)

- **Severity:** Medium (privacy / bearer-link lifetime).
- **Impact:** Ticket evidence uploaded by customers is stored under
  `support-evidence/<uid>/<ticketRef>/<file>` with Storage rules restricting
  direct SDK reads to the uploading user. The customer app stores the
  `getDownloadURL()` token URL in `ticket.attachments`, and Partner renders it
  directly in `<img>` (`TicketEvidence.tsx`). Anyone holding that URL can fetch
  the photo without authenticating, even after the staff viewer's role is
  revoked; the token is revoked only by deleting the object (or its token).
- **Why accepted for launch:** `attachments` are validated server-side to be
  canonical `https` URLs inside OUR bucket and the caller's own folder
  (`evidenceUrls.ts`, `requireCallerBoundEvidence`), and Partner renders only
  the canonical `firebasestorage.googleapis.com/v0/b/<OUR_BUCKET>/o/support-evidence...`
  shape. `<img>` tags cannot send Firebase ID-token `Authorization` headers, so
  switching to short-lived authenticated URLs requires a backend media-proxy
  or cookie-authenticated viewer plus migration of legacy ticket URLs.
- **Related low residual:** exact-5-MiB boundary — repo `storage.rules` and
  client both accept `<= 5 MiB`; production Storage rules (2026-12-02) still
  enforce `< 5 MiB` until the owner-approved `storage` deploy runs. Storage
  upload count per ticket is client-capped at 3 (rules cannot count objects).
- **Next step / owner:** Owner + backend — decide post-launch whether to add an
  authenticated evidence proxy and strip download tokens (`revokeToken` /
  token rotation on upload via Admin SDK) for new uploads.

