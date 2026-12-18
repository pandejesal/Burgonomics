# Settlement & pricing assumptions (2026-11-30)

Owner decision 2026-11-30, confirmed 2026-12-06. All outlets are franchise-owned
and all online money is collected centrally by Panchtatva Foods. These are the
judgements that change money in `pricing.engine.ts` and
`settlements/settlementMath.ts`; confirm them before a public launch.

Items 10 and 11 were added on 2026-12-06 and revised the same day (r3): the
gateway fee is now charged on the net after refunds, and the counter commission
covers completed branch-UPI sales as well as cash.

Revised 2026-12-16 (`2026-12-16-exclusive-gst`): the customer menu moved to
EX-GST pricing. Item 1's commission base is now the pre-GST net food directly,
item 3's free-delivery threshold is measured on that same pre-GST menu subtotal,
and items 2/9/10/11 are arithmetically unchanged. Orders persisted before the
change carry no `pricing.taxModel` and keep the old GST-inclusive treatment.

1. **Brand commission** — 5% of the **pre-GST net food value**
   (`foodSubtotal - discount - loyaltyDiscount`; since 2026-12-16 menu prices
   are ex-GST, so that net food is already the pre-GST base directly — legacy
   GST-inclusive orders still extract `/ 1.05`), not the GST-inclusive total
   and not packaging/delivery. GST at 5% is added at checkout on net food and
   on packaging; delivery is untaxed.
2. **GST on the commission** — 18% of the 5% commission, retained by the brand.
   `brandCommissionPaise` and `brandCommissionGstPaise` are stored per order.
3. **Free delivery** — the customer pays Rs.0 delivery when the **pre-GST
   menu food subtotal** (before discounts, exactly as priced from the catalog
   under the 2026-12-16 exclusive model) is at least Rs.300 (30,000 paise).
   The server courier quote is still required; the brand absorbs it as
   `deliverySubsidyPaise` and the branch is not charged. Below Rs.300 the
   customer pays the quote and the brand keeps it to pay the courier. The
   pre-discount base is deliberate: a heavily discounted basket above Rs.300
   still gets free delivery, and the brand absorbs that courier cost. What the
   threshold is measured ON flipped with the tax model — legacy GST-inclusive
   orders measured the same pre-tax menu subtotal, so the Rs.300 rule itself
   is unchanged; only what the catalog numbers mean is now ex-GST.
4. **Branch share** — `total - customer-paid courier fee - commission - GST on
   commission - Razorpay gateway fee - cash commission`. The branch never
   receives the online customer-paid courier fee and is never charged the
   free-delivery subsidy. On a completed cash delivery the branch already
   collected that fee in cash, so it is recovered — item 6. The cash commission
   and the gateway fee are separate lines added 2026-12-06 (items 10 and 11).
5. **Refunds** — the commission and the customer-paid courier fee are pro-rated
   by the net-collected ratio and are zero on a full refund. Only refunds the
   gateway has processed count; a legacy order without the processed-refund map
   falls back to its cumulative `refundedTotalPaise`, clamped to the capture.
   Delivered-COD cash hand-backs recorded at the outlet follow the same rule:
   the cash commission base (and the recovered cash courier fee) is pro-rated
   by the recorded `refundedTotalPaise`, so commission is never charged on
   cash the branch handed back. Completed branch-UPI counter sales are
   unchanged — their returns ride cancelled orders, which contribute nothing.
6. **Cash and counter UPI** — counter money is what the branch already holds. The
   food money is reported in the statement but is not part of the online payable.
   Two counter amounts DO cross the statement: the customer-paid courier fee on a
   COMPLETED cash delivery or completed branch-UPI counter sale
   (`cashCourierFeePaise`), and — since 2026-12-06 — the 5% + GST commission on
   completed cash and branch-UPI counter sales (item 11). The brand holds the
   Borzo/Shadowfax courier account and pays the courier, while the customer paid
   that fee to the outlet in cash or counter UPI, so it is deducted from the net
   payable. Pending cash orders are noted and charged when the month is
   regenerated after completion; cancelled orders contribute nothing.
7. **Flat fee retired** — the flat monthly fee model is retired as of
   2026-11-30; no monthly fee is applied. The 5% + GST commission replaces it.
8. **Payout rail** — the brand retains the commission, its GST and the
   customer-paid courier fee; the remainder is the net payable to the franchise.
   The month-end statement is the payout instruction. `settlement_payments`
   records a payment reference and date when “mark as paid” is used, but moves
   no money itself; there is no automatic per-order Razorpay Route transfer
   (retired). The automated RazorpayX payout worker described below exists
   behind disabled-by-default flags (`RAZORPAYX_PAYOUTS_ENABLED` /
   `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED`, fail-closed) and is NOT live unless
   the owner explicitly configures and enables it; the default path remains the
   manual payout using the franchise's bank details. Route activation and
   linked-account KYC are retired.
9. **Rounding** — each order's courier-fee share and pre-GST commission base are
   summed exactly over the month and rounded **once** at the statement total
   (round-of-sum, not sum-of-rounded). The per-order `pricing.split` stays
   rounded for the customer receipt and is never added up into a statement.
   The cash commission follows the same rule on its own exact cash base, and the
   gateway fee is rounded once on the month's online net after refunds.
   Statement `assumptionsVersion`: `2026-12-16-exclusive-gst`.
10. **Razorpay gateway fee** — 2% + 18% GST on that 2% = **2.36%** of the online
    **net after refunds** (`onlineNetPaise`), charged to the **branch** (owner
    decision 2026-12-06, revised same day, confirmed by Aditya Dave 2026-12-07;
    it used to be absorbed by the brand).
    A refund returns goods money and reverses the fee on the refunded amount, so
    a full refund leaves a zero fee. `gatewayFeePaise` on the statement,
    `RAZORPAY_GATEWAY_FEE_RATE` in `payments/taxRates.ts`.
11. **Counter commission (2026-12-06)** — completed cash sales AND completed
    branch-UPI counter sales carry the SAME 5% of the pre-GST food base + 18% GST
    on that commission as online orders, summed over the month and settled as a
    SEPARATE statement line (`cashCommissionBasePaise`, `cashCommissionPaise`,
    `cashCommissionGstPaise`, `cashCommissionTotalPaise`). The `cashCommission*`
    field names are retained for compatibility; they cover both counter tenders.
    It is never folded into `platformFeePaise`, which stays the legacy ONLINE
    commission + GST. If it exceeds the online payable the branch owes the
    balance (`branchOwes`). Pending and cancelled orders are not commissioned.
    Confirmed by Aditya Dave 2026-12-07: the cash and counter-UPI commission is
    charged at month end.
12. **Settlement month completeness (2026-12-17)** — a statement buckets an
    order ONLY by its server-stamped `settlementEffectiveAtMs`. A row without
    that stamp (legacy/migrated data) is never guessed into a month from
    `createdAt`/`placedAt`: a cross-midnight capture must belong to the month the
    customer paid. `readLegacyUnstampedOrderCount` therefore probes the branch's
    rows created inside the month and counts the MONEY-BEARING ones that carry no
    stamp; any such row (or a truncated probe) makes the statement
    `complete: false` with a note and blocks "mark as paid". The reviewed staging
    backfill (`scripts/backfill/settlementEffectiveAt.ts`) is the only way to
    stamp such rows; a month is never silently under-reported in the meantime.

Both 2026-12-07 confirmations stand. The current version is
`2026-12-16-exclusive-gst` (owner decision 2026-12-16): menu prices are ex-GST,
GST at 5% is added at checkout on the net food and on the packaging fee (delivery
stays untaxed), the commission base became the pre-GST net food directly, the
free-delivery threshold is measured on the pre-GST menu subtotal, and legacy
GST-inclusive orders (no `pricing.taxModel`) keep the old `/ (1 + 5%)`
extraction. `SETTLEMENT_ASSUMPTIONS_VERSION` in
`settlements/settlementMath.ts` is the code authority.

---

## Automated RazorpayX Franchise Payouts (added behind disabled-by-default flags)

The RazorpayX Payouts rail (`functions/src/modules/payouts/*`) automates settlement
disbursement for closed monthly statements while keeping `POST /settlements/markPaid`
intact as the manual recording rail. **It is built so it cannot move money until
the owner explicitly configures and enables it.**

### Implemented Safety Guards

1. **Disabled by default & fail-closed configuration** (`config/env.ts`):
   - `RAZORPAYX_PAYOUTS_ENABLED` defaults to `false` (must be exact `"true"`).
   - `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED` defaults to `false` (must be exact `"true"`).
   - `assertPayoutsConfigured()` requires all four settings (`RAZORPAYX_KEY_ID`,
     `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_WEBHOOK_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER`),
     rejects `"mock"` values in production, and rejects `rzp_test_*` keys in
     declared production.
2. **Claim-then-pay ordering** (`payoutService.ts`):
   - A `settlement_payments/payout_*` record with `status: "claimed"` and an
     idempotency key (`X-Payout-Idempotency`) is committed inside a Firestore
     transaction **before** any HTTP `POST /v1/payouts` call, locking
     `activePayoutId` on `settlement_payments/{branchId}_{monthKey}`.
3. **Pay `outstandingPaise` only**:
   - Computes `residual = netPayablePaise - settledNetPaise` (matching
     `statement.outstandingPaise`) inside the claim transaction — never pays
     `netPayablePaise` when prior payments exist.
4. **Statement & refund gates**:
   - Refuses stale statement versions (`current === false` or `latestVersion > version`),
     incomplete statements (`complete === false`, `ordersTruncated`, `unresolvedTruncated`),
     pending capture regenerations, pending `settlement_corrections`, or any
     non-terminal refund request (`refunds` or in-month `orders` with in-flight refunds)
     for `(branchId, monthKey)`.
5. **Failure classification & reconciliation probe** (`payoutClient.ts`, `payoutService.ts`):
   - Definite rejections (4xx except 409, pre-request DNS/connect failures) release
     the active claim so a new attempt can be initiated.
   - Uncertain outcomes (5xx, 409 conflict, timeouts, socket resets, mangled 2xx)
     lock the record in `uncertain` and raise a high-severity alert; **never**
     retry with a new idempotency key. `probeSettlementPayout` /
     `reconcileUncertainPayouts` resolve uncertain records via read-only `GET /v1/payouts/:id`
     (or `reference_id` lookup if no id was returned).
6. **Beneficiary & fund account management** (`fundAccounts.ts`):
   - Reads bank details strictly from `branch_secrets/{branchId}` (`beneficiaryName`,
     `accountNumber`, `ifsc`, `fundAccountId`, `bankUpdatedAt`). Persists
     `fundAccountId` and `razorpayxContactId` back to `branch_secrets`, re-creates
     the fund account when IFSC or account number changes, and stores a masked
     beneficiary snapshot (`accountNumberMasked`, `accountNumberLast4`, `ifsc`,
     `beneficiaryName`, `fundAccountId`) onto the payout record.
7. **Separate webhook secret & timing-safe verification** (`payoutWebhook.ts`):
   - `POST /payouts/webhook` verifies `x-razorpay-signature` exclusively against
     `RAZORPAYX_WEBHOOK_SECRET` (never `RAZORPAY_WEBHOOK_SECRET`) using
     `crypto.timingSafeEqual`, deduplicates in `payment_audits`, and settles/fails/reverses
     payout records (reversing ledger credits if a settled payout is later `payout.reversed`).
8. **Negative outstanding protection**:
   - Negative `outstandingPaise` (`branchOwes`) is **never** auto-debited; it is
     surfaced as `manualRecoveryRequired` on `settlement_payments/{branchId}_{monthKey}`
     and `GET /settlements/payoutStatus` for manual recovery.

### Open Owner Decisions (Must Confirm Before Enabling)

1. **Payout Schedule**: `PAYOUT_SCHEDULER_CRON` (`RAZORPAYX_PAYOUT_CRON`, default
   placeholder `0 9 2 * *`, disabled by `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED=false`) —
   confirm the exact monthly day and IST time (e.g. 2nd of month at 09:00 IST,
   after the 1st-of-month `00:20` settlement statement run).
2. **Float Funding & Low-Balance Policy**: `queue_if_low_balance` is currently
   set to `false` (fail-closed if RazorpayX source account balance is insufficient) —
   confirm how the RazorpayX current/virtual float account will be pre-funded and
   whether low-balance queuing (`queue_if_low_balance: true`) is desired instead.
3. **Negative Balance Recovery**: negative `outstandingPaise` (e.g. counter cash/UPI
   commissions or post-payout refunds exceeding online net) is surfaced for manual
   recovery and never auto-debited — confirm whether negative balances should carry
   forward as an opening debit on the next month's statement or be collected offline.
4. **Minimum Payout Threshold**: currently any positive `outstandingPaise >= 1` paise
   is eligible (no minimum floor); confirm whether small balances (e.g. under ₹100 / ₹500)
   should be held and rolled into the following month.
5. **Transfer Mode & Contact Metadata**: payouts currently select `IMPS` up to
   ₹5,00,000 and `NEFT` above ₹5,00,000; `branch_secrets/{branchId}` does not yet
   include dedicated `contactEmail` / `contactPhone` fields (falls back to
   `branches/{branchId}.email` / `.phone` if present, omitted otherwise).
