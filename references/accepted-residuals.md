# Accepted Residuals

Date: 2026-12-03

Short, honest register of KNOWN, ACCEPTED gaps found by audits in this session
that were deliberately NOT fixed. Each item records impact, why it was
deferred, and the owner / next step. Nothing here is a secret; no tokens.

## 1. Admin authorization — branch commercial terms readable by any branch role (Medium)

- **Severity:** Medium
- **Impact:** `branches` read is `isStaff()`, so any branch role can read every
  outlet's `settlementFee` / `monthlyFee` / royalty fields.
- **Why deferred:** Fix requires moving commercial terms to `branch_secrets`
  plus a backfill plus updating server readers (`settlementMath.ts`,
  `branchPricing.ts`) — a data migration, not a rule edit.
- **Next step / owner:** Settlements / brand admin — design the
  `branch_secrets` move, backfill existing outlets, then tighten the rule.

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

- **Severity:** Operational (accepted trade-off)
- **Impact:** With no `SLACK_DEV_WEBHOOK_URL` / `DISCORD_DEV_WEBHOOK_URL`
  configured, a receipt-store outage causes repeated trigger redeliveries for
  customer confirmations (intended "noisy beats silent").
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

## 5. Evidence erasure — divergent-uid ledger rows park forever with no metric

- **Severity:** Operational (by design)
- **Impact:** A ledger row whose `uid` field diverges from its doc id now
  parks forever (skipped each tick with a warning) by design; it has no
  dedicated metric and needs operator correction.
- **Why deferred:** Parking is the safe behavior (never delete ambiguous
  evidence); wiring a metric/alert is follow-up work.
- **Next step / owner:** Ops — correct the divergent row manually; add a
  dedicated parked-row metric/alert.

## 6. Branch create is not gated on `active` flag

- **Severity:** Process gap
- **Impact:** Branch create is not gated — a brand client can create an outlet
  already `active:true`.
- **Why deferred:** Documented in the rule comment; needs an onboarding
  decision (who may activate an outlet, and when).
- **Next step / owner:** Product / brand ops — decide the onboarding flow,
  then gate the rule.

## 7. Customer app has no self-serve refund request

- **Severity:** Product gap
- **Impact:** The customer app has no self-serve refund request; support-ticket
  resolution can refund, but the refund-policy page describes a flow the
  customer cannot start.
- **Why deferred:** Refund path exists via support tickets; adding a
  customer-initiated flow is a product decision, not a bug fix.
- **Next step / owner:** Product — either add the self-serve flow or align
  the refund-policy copy with the ticket path.

## 8. `@grpc/grpc-js` < 1.13.6 via the Firebase SDK has no upstream fix

- **Severity:** Dependency (accepted)
- **Impact:** `@grpc/grpc-js` < 1.13.6 arrives via the Firebase SDK and has no
  upstream fix; it is not reachable in shipped browser bundles (verified by
  grepping dist).
- **Why deferred:** No upstream fix exists, and the vulnerable path is not
  shipped to browsers. An override would need a live Firestore integration
  test to prove it is safe.
- **Next step / owner:** Backend — add the override plus a live Firestore
  integration test when ready.

## 9. Test infra — partner dynamic `import('...tsx')` in tests

- **Severity:** Test hygiene
- **Impact:** Partner has ~15 dynamic `import('...tsx')` in tests; the 20s
  budget covers them, but each dynamic component import keeps transform cost
  in the suite.
- **Why deferred:** Suite is green within budget; converting each import is
  mechanical follow-up work.
- **Next step / owner:** QA / frontend — convert each to a pure-module import.
