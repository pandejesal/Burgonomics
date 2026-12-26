# Stage 05: Orders Pipeline, POS Push & Delivery Dispatch

> **Layer 2 Stage Contract**: Order lifecycle management, 3-way fulfillment (Delivery, Takeaway, Dine-In), Petpooja POS bridge push, Borzo/Shadowfax/in-house rider dispatch (the Porter dispatch screen is retired), and manual delivery fallback.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/order_flow.md`
- **Layer 3 (Reference)**: `../../references/petpooja_pos.md`
- **Layer 3 (Reference)**: `../../references/delivery_routing.md` (`delivery_porter.md` is retired-Porter history only)
- **Layer 3 (Reference)**: `../../_config/design_system.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Authoritative UI/UX Spec**: `../../references/ui_ux_spec.md`
- **Layer 4 (Working)**: `../04_dashboard/output/stage_summary.md`

---

## 2. Process
1. Build interactive Order Management UI with status lanes:
   - `pending` -> `accepted` -> `preparing` -> `ready` -> `out_for_delivery` -> `delivered` / `cancelled`.
2. Connect Petpooja order push trigger on verified payment capture (`functions/src/modules/petpooja/orderPush.ts`).
3. Build dedicated Dispatch Choice panel in Partner POS for courier dispatch (Borzo / Shadowfax) or restaurant in-house delivery assignment (`POST /orders/manualDispatch`, `dispatchType: manual_branch_terminal`, `deliveryStatus: dispatched`). Note: in-house delivery is staff delivery, strictly distinct from counter pickup / takeaway.
4. Connect 4-digit security OTP verification for delivery handoff only (Takeaway and Dine-In counter collections are PIN-free).
5. Support in-house rider assignment fallback allowing branch operators to assign local rider name & phone number when third-party couriers are unserviceable.
6. Provide looping audible alert on incoming new `pending` orders.

---

## 3. Outputs
- `burgonomics-partner/src/pages/OrderDetailPage.tsx`
- `burgonomics-partner/src/features/kds/components/KDSOrderCard.tsx`
- `burgonomics-partner/src/features/delivery/components/RiderAssignmentModal.tsx`
- `functions/src/modules/petpooja/orderPush.ts`
- `functions/src/modules/dispatch/dispatch.router.ts`
- `output/stage_summary.md` -> Stage verification summary

---

## 4. Verify
Run the gate for every package you touched. The root has no `tsconfig.json` and no
build, so each package owns its commands: one command per line, never joined with
`&&` (PowerShell 5.1 cannot chain them) — stop on the first non-zero exit.
```bash
# Root: credential-free guard suites only
npm test
npm test --prefix shared
# Firebase Cloud Functions backend
npm test --prefix functions
npm run build --prefix functions
# Customer app (sibling checkout): the local gate is the staging build + boot budget
npm test --prefix burgonomics-foundation-core
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core
# Partner app (sibling checkout): the full web-job gate
npm run typecheck --prefix burgonomics-partner
npm run typecheck:config --prefix burgonomics-partner
npm run typecheck:test-harness --prefix burgonomics-partner
npm run typecheck:new-tests --prefix burgonomics-partner
npm run lint --prefix burgonomics-partner
npm test --prefix burgonomics-partner
npm run build:staging --prefix burgonomics-partner
npm run check:budget --prefix burgonomics-partner
```
- Assert status transitions strictly follow `references/order_flow.md`.
- Verify Petpooja payload mappings and idempotency keys; there is no Porter fallback
  logic to verify — Porter is retired and dispatch runs through Borzo/Shadowfax/in-house.

## 5. Launch/provider-contract overlay — 29 October 2026

The Process/Outputs above are historical path/workflow guidance, not proof that
those paths remain the current launch contract. Verify actual files; Porter is
retired, and the settled delivery-provider direction is Borzo/Shadowfax/in-house.

For Petpooja, the recorded contract facts (28 October vendor email, reviewed
through a credential/contact-redacted view) are: the pushed order `total` must
include `tax_total`, COD collection must equal that total, and restaurant GST
liability is this merchant's (including delivery/packing GST if actually
charged). Use the API's documented `collect_cash` wire key. Preserve an
authoritative grand total that already includes GST; do not add GST twice or
silently alter an already charged order. Unknown tax mappings/rates/price
semantics must not become guesses.

The vendor-email export itself (`ALL PETPOOJA EMAILS.txt`, 282 lines) is
**external evidence and is NOT in this repository** — it contains a sandbox
password, so it stays read-only outside the tree and no credential, sender
address or raw message is reproduced here. The in-repo record of those facts is
[`../08_menu/output/implementation-checks-20261028/README.md`](../08_menu/output/implementation-checks-20261028/README.md)
(see also the redacted intake note in
[`../08_menu/output/launch-plan-20261028/EIGHT-DAY-RECOVERY-20261029.md`](../08_menu/output/launch-plan-20261028/EIGHT-DAY-RECOVERY-20261029.md)).

The 26 October email's sample-payload attachment is not embedded in the supplied
text. Neither a sender-reported sandbox ACK nor “Waiting For Acceptance” proves
vendor approval, printing, callback authentication or production readiness. No
email instruction to resubmit test orders authorises a live action by this agent.

The exact intake, worktree ownership, current gates and native/provider limits
are recorded in
[`../08_menu/output/implementation-checks-20261028/README.md`](../08_menu/output/implementation-checks-20261028/README.md).
New email-driven code lives only in `.swarm-worktrees/backend-email-contract-20261029`
until reviewed and separately approved for integration/release. Preserve durable
send-intent/ambiguity fences and default-deny callbacks. Passing local tests is
not merchant sandbox/operator acceptance or deployment authorisation.
